"use strict";

// Capital ships for bot corporations: dreadnoughts, force auxiliaries,
// carriers and titans.
//
// Buying: a corporation buys a carrier, force auxiliary or dreadnought once
// its master wallet holds three times the price on top of its 20% reserve;
// the richest corporation of an alliance buys a titan the same way, at most 2
// titans per alliance and 1 of each kind per corporation. A veteran pilot
// trained for it flies it (the corporation pays, as for doctrine ships).
//
// Using: home defense (a hostile gang of 5+ or a hostile capital near home),
// structure fights, big corp gangs, and ratting high-tier anomalies at home.
// Near players the brain may say whether to commit. A lost capital makes the
// corporation cautious for a week (capitals commit only when clearly ahead).
//
// Rules in a fight:
//   dreadnought   siege only on a structure or hostile capital, with no
//                 hostile capital and no hostile gang bigger than its escort
//                 on grid, and never while the escort is losing
//   force aux.    triage when two or more friendlies are under 50% tank,
//                 repair the most valuable ships it can reach, leave triage
//                 when the fight is won or it would die
//   carrier       launch every squadron on the primary, recall a squadron
//                 under 30% before it dies, reload from the bay, pull all in
//                 before warping
//   titan         doomsday only at a hostile capital in range; bridges a gang
//                 for home defense and structure fights
//
// Moving: jump drive to a cyno lit by a corp cyno pilot (a cheap frigate with
// a cynosural field generator, fuel and ozone bought on the market); gates
// when a jump is not possible.

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  bots: lazy("./playerBotRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  catalog: lazy("./playerBotFitCatalogRuntime"),
  gm: lazy("./playerBotGmOutfitRuntime"),
  step: lazy("./playerBotCombatStepRuntime"),
  fitting: lazy("../fitting/liveFittingState"),
  registry: lazy("../inventory/itemTypeRegistry"),
  characters: lazy("../character/characterState"),
  corpWallet: lazy("../corporation/corpWalletState"),
  wallet: lazy("../account/walletState"),
  fleetRuntime: lazy("../fleets/fleetRuntime"),
  bridge: lazy("./playerBotBrainBridge"),
  fleet: lazy("./playerBotFleetCommandRuntime"),
  repo: () => require("../../gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true }),
};

const KINDS = {
  carrier: { groups: ["Carrier"], module: /Fighter Support Unit|Networked Sensor Array/ },
  fax: { groups: ["Force Auxiliary"], module: /Triage Module/ },
  dread: { groups: ["Dreadnought"], module: /Siege Module/ },
  titan: { groups: ["Titan"], module: /Doomsday|Superweapon/ },
};
const CAPITAL_GROUPS = new Set([485, 547, 1538, 30, 659, 4594]); // dread, carrier, fax, titan, supercarrier, lancer
const ROW = "/_playerBotCapitals";
const BUY_EVERY_MS = 60 * 60_000;
const CAUTIOUS_MS = 7 * 24 * 60 * 60_000;
const RESERVE = 0.2;
const CYNO_STAY_MS = 10 * 60_000;
const FUEL_BY_RACE = { 1: "Nitrogen Isotopes", 2: "Hydrogen Isotopes", 4: "Helium Isotopes", 8: "Oxygen Isotopes" };

let registry = null; // { corps: { corpID: { capitals: [{ pilotID, kind, hullTypeID, at }], cautiousUntil } }, lastBuyAt }
const commits = new Map(); // corpID -> { systemID, purpose, until }
const cynos = new Map(); // corpID -> { pilotID, systemID, litAt }

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function readCharacter(characterID) {
  const chars = deps.characters();
  const fn = chars.peekCharacterRecord || chars.readSharedCharacterRecord || chars.getCharacterRecord;
  return (typeof fn === "function" ? fn(positive(characterID)) : null) || {};
}

function typeName(typeID) {
  return String((deps.registry().resolveItemByTypeID(positive(typeID)) || {}).name || "");
}

function load() {
  if (registry) return registry;
  registry = { corps: {}, lastBuyAt: 0 };
  try {
    const repo = deps.repo();
    repo.ensureTable("playerBots");
    const result = repo.read("playerBots", ROW);
    if (result.success && result.data) registry = { corps: {}, lastBuyAt: 0, ...result.data };
  } catch (_) { /* fresh */ }
  return registry;
}

function save() {
  try { deps.repo().write("playerBots", ROW, registry); } catch (_) { /* kept in memory */ }
}

function corpEntry(corporationID) {
  const data = load();
  data.corps[String(corporationID)] ||= { capitals: [], cautiousUntil: 0 };
  return data.corps[String(corporationID)];
}

function isCapitalType(typeID) {
  return CAPITAL_GROUPS.has(positive((deps.registry().resolveItemByTypeID(positive(typeID)) || {}).groupID));
}

function kindOfHull(typeID) {
  const groupID = positive((deps.registry().resolveItemByTypeID(positive(typeID)) || {}).groupID);
  return { 485: "dread", 547: "carrier", 1538: "fax", 30: "titan" }[groupID] || null;
}

// --------------------------------------------------------------- the fits

// The best-scored catalog fit of a capital kind, with jump fuel added.
const fitCache = new Map();
function capitalRung(kind) {
  if (fitCache.has(kind)) return fitCache.get(kind);
  const catalog = deps.catalog();
  const index = catalog._testing.index();
  let found = null;
  for (const group of KINDS[kind].groups) {
    for (const entry of (index.get(group) || []).slice(0, 60)) {
      const rung = catalog._testing.rungFor(entry.index, 5, "trade");
      if (!rung) continue;
      const names = rung.moduleTypeIDs.map(typeName).join("|");
      if (kind !== "carrier" && !KINDS[kind].module.test(names)) continue;
      if (kind === "carrier" && !(rung.fighterTypeIDs || []).length) continue;
      found = rung;
      break;
    }
    if (found) break;
  }
  if (found) {
    const race = positive((deps.registry().resolveItemByTypeID(positive(found.hullTypeID)) || {}).raceID);
    const fuel = FUEL_BY_RACE[race];
    const fuelType = fuel && (() => { try { const hit = deps.registry().resolveItemByName(fuel, { exactOnly: true }); return hit && hit.success ? positive(hit.match.typeID) : 0; } catch (_) { return 0; } })();
    found = Object.freeze({ ...found, capital: kind, maxSiteDifficulty: 5, tier: 5,
      fitCargoPlan: [...found.fitCargoPlan, ...(fuelType ? [{ typeID: fuelType, quantity: 6_000 }] : [])],
      name: `${found.name.split(" (")[0]} (${kind}, corp capital)` });
  }
  fitCache.set(kind, found);
  return found;
}

// ----------------------------------------------------------------- buying

function corpBalance(corporationID) {
  try { return Number(deps.corpWallet().getCorporationWalletBalance(corporationID, 1000)) || 0; } catch (_) { return 0; }
}

function allianceOf(corporationID) {
  try { return positive((require("../corporation/corporationState").getCorporationRecord(corporationID) || {}).allianceID); } catch (_) { return 0; }
}

// Hourly: corporations rich enough buy what they lack.
function buyCapitals(roster, now = Date.now()) {
  const data = load();
  if (now - Number(data.lastBuyAt || 0) < BUY_EVERY_MS) return 0;
  data.lastBuyAt = now;
  save();
  const corps = new Map();
  for (const bot of roster) {
    const id = positive(bot.corporationID);
    if (!id || !["security", "piracy"].includes(bot.specialty)) continue;
    if (!corps.has(id)) corps.set(id, []);
    corps.get(id).push(bot);
  }
  // The richest corporation of each alliance may buy titans.
  const richest = new Map();
  for (const id of corps.keys()) {
    const alliance = allianceOf(id);
    if (!alliance) continue;
    if (!richest.has(alliance) || corpBalance(id) > corpBalance(richest.get(alliance))) richest.set(alliance, id);
  }
  const titansByAlliance = new Map();
  for (const [corp, entry] of Object.entries(data.corps)) {
    const alliance = allianceOf(positive(corp));
    const titans = entry.capitals.filter((cap) => cap.kind === "titan" && !cap.lostAt).length;
    if (alliance) titansByAlliance.set(alliance, (titansByAlliance.get(alliance) || 0) + titans);
  }
  let bought = 0;
  for (const [corporationID, pilots] of corps) {
    const entry = corpEntry(corporationID);
    const owned = new Set(entry.capitals.filter((cap) => !cap.lostAt).map((cap) => cap.kind));
    for (const kind of ["carrier", "fax", "dread", "titan"]) {
      if (owned.has(kind) || bought >= 2) continue;
      if (kind === "titan") {
        const alliance = allianceOf(corporationID);
        if (!alliance || richest.get(alliance) !== corporationID || (titansByAlliance.get(alliance) || 0) >= 2) continue;
      }
      const rung = capitalRung(kind);
      if (!rung) continue;
      const price = Number(deps.gm().costOf(rung)) || 0;
      const balance = corpBalance(corporationID);
      if (!(price > 0) || balance * (1 - RESERVE) < price * 3) continue;
      const pilot = pilots.find((bot) => {
        try {
          const ops = deps.operations();
          const busy = typeof ops.hasActiveOperation === "function" ? ops.hasActiveOperation(bot.characterID) : Boolean(ops.getOperation(bot.characterID));
          return !busy && ops._testing.canUseRung(bot, rung);
        } catch (_) { return false; }
      });
      if (!pilot) continue;
      const transferAmount = Math.ceil(price * 1.1);
      const corpWallet = deps.corpWallet();
      const charWallet = deps.wallet();
      if (typeof corpWallet.adjustCorporationWalletDivisionBalanceAsync === "function" && typeof charWallet.adjustCharacterBalanceAsync === "function") {
        const keyBase = `playerbots.capital:${corporationID}:${positive(pilot.characterID)}:${kind}:${now}`;
        void (async () => {
          const taken = await corpWallet.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, -transferAmount, { description: `Capital for ${pilot.characterName}`.slice(0, 100) }, { source: "playerbot-capital", idempotencyKey: `${keyBase}:debit` });
          if (!taken || taken.success === false) return;
          const credited = await charWallet.adjustCharacterBalanceAsync(pilot.characterID, transferAmount, { description: "Corporation capital purchase" }, { source: "playerbot-capital", idempotencyKey: `${keyBase}:credit` });
          if (!credited || credited.success === false) {
            await corpWallet.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, transferAmount, { description: "Capital purchase refunded" }, { source: "playerbot-capital", idempotencyKey: `${keyBase}:refund-corp` }).catch(() => {});
            return;
          }
          const started = deps.operations().startCapitalPurchase(pilot.characterName, rung);
          if (!started || !started.success) {
            await charWallet.adjustCharacterBalanceAsync(pilot.characterID, -transferAmount, { description: "Capital purchase cancelled" }, { source: "playerbot-capital", idempotencyKey: `${keyBase}:clawback` }).catch(() => {});
            await corpWallet.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, transferAmount, { description: "Capital purchase refunded" }, { source: "playerbot-capital", idempotencyKey: `${keyBase}:refund-fail` }).catch(() => {});
            return;
          }
          entry.capitals.push({ pilotID: positive(pilot.characterID), kind, hullTypeID: positive(rung.hullTypeID), at: now });
          try { deps.catalog().remember(pilot, "security", rung); } catch (_) { /* recognised later */ }
          save();
        })().catch(() => {});
        bought += 1;
        continue;
      }
      // The corporation pays the pilot for the ship; the pilot buys it.
      try {
        const taken = corpWallet.adjustCorporationWalletDivisionBalance(corporationID, 1000, -transferAmount, { description: `Capital for ${pilot.characterName}`.slice(0, 100) });
        if (!taken || taken.success === false) continue;
        const credited = charWallet.adjustCharacterBalance(pilot.characterID, transferAmount, { description: "Corporation capital purchase" });
        if (credited && credited.success === false) {
          try { corpWallet.adjustCorporationWalletDivisionBalance(corporationID, 1000, transferAmount, { description: "Capital purchase refunded" }); } catch (_) {}
          continue;
        }
      } catch (_) { continue; }
      const started = deps.operations().startCapitalPurchase(pilot.characterName, rung);
      if (!started || !started.success) {
        try { charWallet.adjustCharacterBalance(pilot.characterID, -transferAmount, { description: "Capital purchase cancelled" }); } catch (_) {}
        try { corpWallet.adjustCorporationWalletDivisionBalance(corporationID, 1000, transferAmount, { description: "Capital purchase refunded" }); } catch (_) {}
        continue;
      }
      entry.capitals.push({ pilotID: positive(pilot.characterID), kind, hullTypeID: positive(rung.hullTypeID), at: now });
      try { deps.catalog().remember(pilot, "security", rung); } catch (_) { /* recognised later */ }
      save();
      bought += 1;
      try { require("../../utils/logger").info(`[PlayerBots] Corporation ${corporationID} bought a ${kind} (${rung.name}) for ${pilot.characterName}.`); } catch (_) { /* log */ }
    }
  }
  return bought;
}

// A capital died: the corporation turns cautious until it is replaced.
function noteLoss(victimCharacterID, shipTypeID) {
  if (!isCapitalType(shipTypeID)) return false;
  const data = load();
  for (const entry of Object.values(data.corps)) {
    const cap = entry.capitals.find((row) => row.pilotID === positive(victimCharacterID) && !row.lostAt);
    if (!cap) continue;
    cap.lostAt = Date.now();
    entry.cautiousUntil = Date.now() + CAUTIOUS_MS;
    save();
    return true;
  }
  return false;
}

function cautious(corporationID) {
  return Number(corpEntry(positive(corporationID)).cautiousUntil || 0) > Date.now();
}

// ---------------------------------------------------------------- commits

// A corp sends its capitals to a fight (home defense, structures, gangs).
function commit(corporationID, systemID, purpose, strength = {}) {
  corporationID = positive(corporationID);
  const brainCall = (() => { try { return deps.bridge().capitalCommit(corporationID); } catch (_) { return null; } })();
  if (brainCall === false) return false;
  if (cautious(corporationID) && brainCall !== true && !(Number(strength.ours) > Number(strength.theirs) * 1.5)) return false;
  const entry = corpEntry(corporationID);
  const ready = entry.capitals.filter((cap) => !cap.lostAt);
  if (!ready.length) return false;
  const existing = commits.get(corporationID);
  if (existing && existing.until > Date.now() && existing.systemID === positive(systemID)) return true;
  commits.set(corporationID, { systemID: positive(systemID), purpose, until: Date.now() + 30 * 60_000 });
  let sent = 0;
  for (const cap of ready) {
    const bot = deps.bots().getBotByCharacterID(cap.pilotID);
    if (!bot) continue;
    const record = readCharacter(cap.pilotID);
    if (positive(record.shipTypeID) !== cap.hullTypeID) continue;
    const job = deps.operations().getOperation(cap.pilotID);
    if (job && job.kind === "capital" && ["active", "holding"].includes(job.status)) continue;
    try { if (job) deps.operations().stopOperation(bot.characterName); } catch (_) { /* idle */ }
    const started = deps.operations().startCapital(bot.characterName, positive(systemID), purpose, cap.kind);
    if (started && started.success) sent += 1;
  }
  if (sent) requestCyno(corporationID, positive(systemID));
  return sent > 0;
}

// A corp cyno pilot (any security or piracy pilot with a cyno fit) lights in
// the target system.
function requestCyno(corporationID, systemID) {
  const current = cynos.get(corporationID);
  if (current && current.systemID === systemID && Date.now() - current.litAt < CYNO_STAY_MS) return true;
  const roster = (() => { const runtime = deps.bots(); return typeof runtime.getPlanningRoster === "function" ? runtime.getPlanningRoster() : runtime.listBots(); })();
  const pilot = roster.find((bot) => positive(bot.corporationID) === corporationID && ["security", "piracy"].includes(bot.specialty) &&
    !deps.operations().getOperation(bot.characterID) && hasCynoFit(bot));
  if (!pilot) {
    // No cyno pilot yet: the corporation outfits one for next time.
    const candidate = roster.find((bot) => positive(bot.corporationID) === corporationID && ["security", "piracy"].includes(bot.specialty) &&
      !deps.operations().getOperation(bot.characterID));
    const rung = cynoRung();
    if (candidate && rung) {
      try { deps.operations().startShipUpgrade(candidate.characterName, "security", { rung: { ...rung, minBalance: 2_000_000 }, autonomous: true }); } catch (_) { /* next commit */ }
    }
    return false;
  }
  const started = deps.operations().startCyno(pilot.characterName, systemID);
  if (started && started.success) cynos.set(corporationID, { pilotID: positive(pilot.characterID), systemID, litAt: 0 });
  return Boolean(started && started.success);
}

let cynoFit = null;
function cynoRung() {
  if (cynoFit) return cynoFit;
  const id = (name) => { try { const hit = deps.registry().resolveItemByName(name, { exactOnly: true }); return hit && hit.success ? positive(hit.match.typeID) : 0; } catch (_) { return 0; } };
  const hull = id("Atron");
  const generator = id("Cynosural Field Generator I");
  const ozone = id("Liquid Ozone");
  if (!hull || !generator) return null;
  cynoFit = Object.freeze({ name: "Atron (cyno frigate)", hullTypeID: hull, moduleTypeIDs: [generator], droneTypeIDs: [],
    cargoTypeIDs: [], fitCargoPlan: ozone ? [{ typeID: ozone, quantity: 500 }] : [], maxSiteDifficulty: 1 });
  return cynoFit;
}

function hasCynoFit(bot) {
  const shipID = positive(readCharacter(bot.characterID).shipID);
  if (!shipID) return false;
  try {
    return (deps.fitting().getFittedModuleItems(positive(bot.characterID), shipID) || []).some((item) => /Cynosural Field Generator/.test(typeName(item.typeID)));
  } catch (_) { return false; }
}

// ------------------------------------------------------------- in a fight

function activateByName(bot, attached, pattern, targetID = null) {
  const modules = deps.fitting().getFittedModuleItems(positive(bot.characterID), positive(attached.entity.itemID)) || [];
  const item = modules.find((entry) => pattern.test(typeName(entry.typeID)));
  if (!item) return false;
  const active = attached.entity.activeModuleEffects instanceof Map ? attached.entity.activeModuleEffects : new Map();
  if (active.get(Number(item.itemID))) return true;
  try {
    const record = require("../../space/runtime/moduleActivationEffectRecord").resolveDefaultActivationEffect(positive(item.typeID));
    new (require("../dogma/dogmaService"))().Handle_Activate([Number(item.itemID), String(record && record.name || ""), targetID, null], attached.session);
    return true;
  } catch (_) { return false; }
}

function deactivateByName(bot, attached, pattern) {
  const modules = deps.fitting().getFittedModuleItems(positive(bot.characterID), positive(attached.entity.itemID)) || [];
  const item = modules.find((entry) => pattern.test(typeName(entry.typeID)));
  const active = attached.entity.activeModuleEffects instanceof Map ? attached.entity.activeModuleEffects : new Map();
  const effect = item && active.get(Number(item.itemID));
  if (!effect) return false;
  try { new (require("../dogma/dogmaService"))().Handle_Deactivate([Number(item.itemID), effect.effectName], attached.session); return true; } catch (_) { return false; }
}

function shipsOnGrid(attached) {
  const out = [];
  for (const ship of attached.scene.dynamicEntities ? attached.scene.dynamicEntities.values() : []) {
    if (ship && String(ship.kind || "").toLowerCase() === "ship" && ship.session) out.push(ship);
  }
  return out;
}

function tankOf(entity) {
  const state = entity && entity.conditionState || {};
  return Math.min(Number(state.shieldCharge ?? 1), 1 - Number(state.armorDamage || 0));
}

// One capital fight step for the kind; returns the target it fought.
function fight(bot, attached, kind, gangIsLosing = false) {
  const corporationID = positive(bot.corporationID);
  const ships = shipsOnGrid(attached);
  const friendly = ships.filter((ship) => positive(ship.session.corporationID || ship.session.corpid) === corporationID);
  const hostile = ships.filter((ship) => {
    const corp = positive(ship.session.corporationID || ship.session.corpid);
    if (!corp || corp === corporationID) return false;
    try { return require("./playerBotGrievanceRuntime").isHostileCorporation(corporationID, corp) || require("./playerBotGrievanceRuntime").atWar(corporationID, corp); } catch (_) { return false; }
  });
  const hostileCapitals = hostile.filter((ship) => isCapitalType(ship.typeID));
  const gang = (() => { try { return require("./playerBotGangRuntime").gangOf(bot.characterID); } catch (_) { return null; } })();
  let target = positive(gang && gang.primaryID) || positive((hostileCapitals[0] || hostile[0] || {}).itemID);
  if (kind === "titan") {
    // Doomsday only at a hostile capital.
    if (hostileCapitals.length) {
      target = positive(hostileCapitals[0].itemID);
      activateByName(bot, attached, KINDS.titan.module, target);
    }
  } else if (kind === "dread") {
    const structureTarget = (() => { const entity = target && attached.scene.getEntityByID(target); return Boolean(entity && /structure/i.test(String(entity.kind || ""))); })();
    const safe = !hostileCapitals.some((ship) => positive(ship.itemID) !== target) && hostile.length <= Math.max(1, friendly.length - 1) && !gangIsLosing;
    if ((structureTarget || hostileCapitals.some((ship) => positive(ship.itemID) === target)) && safe) activateByName(bot, attached, KINDS.dread.module);
    else deactivateByName(bot, attached, KINDS.dread.module);
  } else if (kind === "fax") {
    const hurt = friendly.filter((ship) => tankOf(ship) < 0.5 && positive(ship.itemID) !== positive(attached.entity.itemID));
    const ownTank = tankOf(attached.entity);
    if (hurt.length >= 2 && ownTank > 0.3 && hostile.length) activateByName(bot, attached, KINDS.fax.module);
    else if (!hostile.length || ownTank <= 0.3) deactivateByName(bot, attached, KINDS.fax.module);
    // Repair the most valuable hurt ship (the step's logistics routine picks among them).
  } else if (kind === "carrier") {
    try { deps.fleet()._combatKit.useFighters(bot, attached, target); } catch (_) { /* no fighters */ }
    try { recallHurtFighters(attached); } catch (_) { /* fighters fly on */ }
  }
  if (target) deps.step().step(bot, target);
  return target;
}

function recallHurtFighters(attached) {
  const fighterRuntime = require("../fighter/fighterRuntime");
  const hurt = [];
  for (const entity of attached.scene.dynamicEntities ? attached.scene.dynamicEntities.values() : []) {
    if (!entity || positive(entity.controllerID || entity.ownerShipID) !== positive(attached.entity.itemID)) continue;
    if (!/fighter/i.test(String(entity.kind || ""))) continue;
    const state = entity.conditionState || {};
    const health = 1 - Number(state.damage || state.structureDamage || 0);
    if (health < 0.3) hurt.push(positive(entity.itemID));
  }
  if (hurt.length) fighterRuntime.recallFightersToTubes(attached.session, hurt);
}

// ------------------------------------------------------- the operations

// Capital: get to the system (jump to the corp cyno, gates otherwise), then
// fight by the rules above until the commit ends.
async function advanceCapital(operation, bot, kit) {
  const corporationID = positive(bot.corporationID);
  const commitment = commits.get(corporationID);
  if (!commitment || commitment.until < Date.now()) return kit.finish(operation, "The capital commit is over.");
  const goal = positive(operation.targetSystemID);
  // Capitals never go into high security space.
  const security = Number(require("../../space/worldData").getSolarSystemByID(goal)?.security ?? 0);
  if (security >= 0.45) return kit.finish(operation, "Capitals do not enter high security space.");
  const here = positive(readCharacter(bot.characterID).solarSystemID);
  const state = deps.space().getSpaceState(bot);
  if (here !== goal) {
    const cyno = cynos.get(corporationID);
    if (cyno && cyno.systemID === goal && cyno.litAt && state.inSpace) {
      try {
        const session = deps.space().getActorSession(bot);
        const cynoBot = deps.bots().getBotByCharacterID(cyno.pilotID);
        if (cynoBot) ensureFleet(cynoBot, bot.characterID);
        else ensureFleet(bot, cyno.pilotID);
        getBeyonce().Handle_CmdJumpToFleetModuleBeacon([cyno.pilotID, 0, goal], session);
        kit.record(operation, `Jumped to the cyno in ${goal}.`);
        try {
          const fuel = (operation.fuelTypeID ||= positive((capitalRung(String(operation.capitalKind)) || { fitCargoPlan: [] }).fitCargoPlan.slice(-1)[0]?.typeID));
          if (fuel) require("./playerBotWarEconomyRuntime").recordFuel(positive(bot.characterID), fuel, 3_000);
        } catch (_) { /* tracking */ }
        return { delayMs: 15_000 };
      } catch (error) {
        kit.record(operation, `Jump refused (${String(error && error.message || error).slice(0, 80)}); taking the gates.`);
      }
    } else if (!state.inSpace && cyno && cyno.systemID === goal) {
      const undocked = deps.space().undock(bot, { allowOverCapacityDeparture: true });
      return { delayMs: undocked.success ? 10_000 : 20_000 };
    } else if (cyno && cyno.systemID === goal && !cyno.litAt && Date.now() - Date.parse(operation.createdAt || Date.now()) < 5 * 60_000) {
      return { delayMs: 15_000 }; // wait a few minutes for the cyno
    }
    const step = kit.travelToSystem(operation, bot, goal);
    if (step) return step;
  }
  if (!state.inSpace) {
    const undocked = deps.space().undock(bot, { allowOverCapacityDeparture: true });
    return { delayMs: undocked.success ? 5_000 : 15_000 };
  }
  const attached = deps.space().getActorSpace(bot);
  if (!attached || !attached.entity) return { delayMs: 5_000 };
  const gang = (() => { try { return require("./playerBotGangRuntime").gangOf(bot.characterID); } catch (_) { return null; } })();
  fight(bot, attached, String(operation.capitalKind || kindOfHull(attached.entity.typeID) || ""), Boolean(gang && gang.retreating));
  return { delayMs: 3_000 };
}

let cachedBeyonce = null;
function getBeyonce() {
  return (cachedBeyonce ||= new (require("../ship/beyonceService"))());
}

function ensureFleet(bot, otherID) {
  const fleets = deps.fleetRuntime();
  const session = deps.space().getActorSession(bot);
  const mine = fleets.getFleetForCharacter(positive(bot.characterID));
  const other = positive(otherID);
  if (mine && (!other || other === positive(bot.characterID) || (mine.members && mine.members.has(other)))) return mine.fleetID;
  try {
    let fleetID = positive(mine && mine.fleetID);
    if (!fleetID) {
      const created = fleets.createFleetRecord(session);
      fleets.initFleet(session, created.fleetID, { shipTypeID: positive(session.shipTypeID) || null });
      fleetID = positive(created.fleetID);
      const fleet = fleets.getFleetByID(fleetID);
      if (fleet) fleet.playerBotOwned = true;
    }
    if (other && other !== positive(bot.characterID)) {
      fleets.inviteCharacter(session, fleetID, other, null, null, null, { autoAccept: true });
    }
    return fleetID;
  } catch (_) { /* jump falls back to gates */ }
  return 0;
}

// Cyno: fly to the system, undock, light, hold until the capitals land.
async function advanceCyno(operation, bot, kit) {
  const corporationID = positive(bot.corporationID);
  const goal = positive(operation.targetSystemID);
  const here = positive(readCharacter(bot.characterID).solarSystemID);
  if (here !== goal) {
    const step = kit.travelToSystem(operation, bot, goal);
    if (step) return step;
  }
  const state = deps.space().getSpaceState(bot);
  if (!state.inSpace) {
    const undocked = deps.space().undock(bot, { allowOverCapacityDeparture: true });
    return { delayMs: undocked.success ? 8_000 : 15_000 };
  }
  const attached = deps.space().getActorSpace(bot);
  if (!attached || !attached.entity) return { delayMs: 5_000 };
  // Cyno pilot must be in a fleet before lighting so cynosuralField registers a fleet beacon.
  ensureFleet(bot, bot.characterID);
  if (activateByName(bot, attached, /Cynosural Field Generator/)) {
    const cyno = cynos.get(corporationID) || { pilotID: positive(bot.characterID), systemID: goal };
    if (!cyno.litAt) {
      cyno.litAt = Date.now();
      cynos.set(corporationID, cyno);
      kit.record(operation, `Cyno lit in ${goal}.`);
    }
  }
  const lit = cynos.get(corporationID);
  if (lit && lit.litAt && Date.now() - lit.litAt > CYNO_STAY_MS) {
    cynos.delete(corporationID);
    return kit.finish(operation, "The cyno is done.");
  }
  const createdAtMs = Date.parse(operation.createdAt || "") || Date.now();
  if ((!lit || !lit.litAt) && Date.now() - createdAtMs > 5 * 60_000) {
    cynos.delete(corporationID);
    return kit.finish(operation, "Cyno failed to light within 5 minutes.");
  }
  return { delayMs: 5_000 };
}

// Titan bridge: the titan opens a bridge to the corp cyno for its gang.
function bridgeGang(corporationID, gang) {
  const entry = corpEntry(positive(corporationID));
  const titan = entry.capitals.find((cap) => cap.kind === "titan" && !cap.lostAt);
  const cyno = cynos.get(positive(corporationID));
  if (!titan || !cyno || !cyno.litAt || !gang) return false;
  const bot = deps.bots().getBotByCharacterID(titan.pilotID);
  if (!bot) return false;
  try {
    const cynoBot = deps.bots().getBotByCharacterID(cyno.pilotID);
    if (cynoBot) {
      ensureFleet(cynoBot, bot.characterID);
      for (const member of gang.members) ensureFleet(cynoBot, member.id);
    } else {
      for (const member of gang.members) ensureFleet(bot, member.id);
      ensureFleet(bot, cyno.pilotID);
    }
    getBeyonce().Handle_CmdBridgeToFleetModuleBeacon([cyno.pilotID, 0, cyno.systemID], deps.space().getActorSession(bot));
    return true;
  } catch (_) { return false; }
}

function status() {
  const data = load();
  const out = [];
  for (const [corp, entry] of Object.entries(data.corps)) {
    for (const cap of entry.capitals) out.push({ corporationID: positive(corp), kind: cap.kind, pilotID: cap.pilotID, lost: Boolean(cap.lostAt), cautious: Number(entry.cautiousUntil || 0) > Date.now() });
  }
  return out;
}

module.exports = {
  advanceCapital,
  advanceCyno,
  bridgeGang,
  buyCapitals,
  capitalRung,
  cautious,
  cynoRung,
  commit,
  isCapitalType,
  noteLoss,
  status,
  _testing: { deps, commits, cynos, fight, kindOfHull, reset() { registry = { corps: {}, lastBuyAt: 0 }; commits.clear(); cynos.clear(); fitCache.clear(); } },
};
