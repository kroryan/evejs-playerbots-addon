"use strict";

// Fighting back, the way a player does.
//
// When a pilot attacks a bot, the bot:
//   - marks the attacker's corporation hostile (playerBotGrievanceRuntime:
//     one incident is enough now),
//   - speaks up in local: calls its corpmates for help and talks back
//     (playerBotChatRuntime, model-written lines when the brain add-on runs),
//   - fights with everything it has when it is a security or piracy pilot, or
//     an armed miner (the rest still run): locks the attacker,
//     launches and engages its drones, fires every gun and launcher, and
//     orbits at its weapons' range (or drone range) instead of sitting still,
//   - and its corporation's security pilots in the system come to help
//     (playerBotLocalDefenseAdapter, now on everywhere).
// An unarmed or badly damaged ship still runs, as before.
//
// Intruders: every few seconds the director's pass checks where real players
// are. A player in a system a bot corporation claims, or a pilot of a
// corporation a bot corporation holds hostile, is engaged by the armed bots
// of that corporation in the system; the security pilots among them hunt.
//
// EVEJS_PLAYER_BOTS_FIGHT_BACK=0 turns all of this off.

const SCAN_MS = 8_000;
const ENGAGE_REFRESH_MS = 6_000;
const DEFAULT_ORBIT_METERS = 9_000;
const MAX_HUNTERS_PER_INTRUDER = 6;

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  space: lazy("./playerBotSpaceRuntime"),
  spaceRuntime: lazy("../../space/runtime"),
  combat: lazy("./playerBotCombatRuntime"),
  fleet: lazy("./playerBotFleetCommandRuntime"),
  drones: lazy("../drone/droneRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  bots: lazy("./playerBotRuntime"),
  grievance: lazy("./playerBotGrievanceRuntime"),
  claims: lazy("./playerBotTerritoryClaimsRuntime"),
  sessions: lazy("../chat/sessionRegistry"),
  characters: lazy("../character/characterState"),
  chat: lazy("./playerBotChatRuntime"),
  itemStore: lazy("../inventory/itemStore"),
  fitting: lazy("../fitting/liveFittingState"),
  ranges: lazy("./playerBotCombatRangeRuntime"),
};

const lastEngage = new Map(); // `${botID}:${targetID}` -> ms
let lastScanAt = 0;

// Grudge hunts: a pilot who destroys a bot's ship is hunted by that
// corporation's fighters while within HUNT_JUMPS of its home, for HUNT_MS.
const HUNT_MS = 3 * 24 * 60 * 60_000;
const HUNT_JUMPS = 5;
const WARN_JUMPS = 3;
const MAX_HUNT_DISPATCH = 4;
const HUNT_OPERATION_MS = 30 * 60_000;
const WARN_EVERY_MS = 10 * 60_000;
const HUNTS_ROW = "/_playerBotHunts";
let hunts = null; // playerCharacterID -> { corporations: { corpID: untilMs } }
const lastWarn = new Map(); // `${corp}:${player}` -> ms
const lastRecall = new Map(); // botID -> ms
const RECALL_EVERY_MS = 60_000;

function huntStore() {
  return require("../../gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true });
}

function loadHunts() {
  if (hunts) return hunts;
  hunts = {};
  try {
    const repo = huntStore();
    repo.ensureTable("playerBots");
    const result = repo.read("playerBots", HUNTS_ROW);
    if (result.success && result.data && typeof result.data === "object") hunts = result.data;
  } catch (_) { hunts = {}; }
  return hunts;
}

function saveHunts() {
  try { huntStore().write("playerBots", HUNTS_ROW, hunts || {}); } catch (_) { /* in memory until next save */ }
}

// A bot lost its ship to this pilot: its corporation hunts them.
function noteLoss(bot, killerCharacterID) {
  const killer = positive(killerCharacterID);
  const corporationID = positive(bot && bot.corporationID);
  if (!killer || !corporationID || deps.bots().getBotByCharacterID(killer)) return false;
  const all = loadHunts();
  all[String(killer)] ||= { corporations: {} };
  all[String(killer)].corporations[String(corporationID)] = Date.now() + HUNT_MS;
  saveHunts();
  return true;
}

function huntingCorporations(playerCharacterID, now = Date.now()) {
  const entry = loadHunts()[String(positive(playerCharacterID))];
  if (!entry) return [];
  return Object.entries(entry.corporations || {}).filter(([, until]) => Number(until) > now).map(([id]) => positive(id));
}

const MAX_COOLDOWN_CACHE_ENTRIES = 5_000;
const MAX_REACH_CACHE_ENTRIES = 2_000;

function trimMap(map, max = MAX_COOLDOWN_CACHE_ENTRIES) {
  while (map && map.size > max) {
    map.delete(map.keys().next().value);
  }
}

function readCharacterRecord(characterID) {
  const chars = deps.characters();
  const reader = chars && (chars.peekCharacterRecord || chars.readSharedCharacterRecord || chars.getCharacterRecord);
  return (typeof reader === "function" ? reader(characterID) : null) || {};
}

function peekBotOperation(characterID) {
  const ops = deps.operations();
  return typeof ops.peekOperation === "function" ? ops.peekOperation(characterID) : ops.getOperation(characterID);
}

// Systems within `hops` jumps of a corporation's territory or, failing that,
// its home station. Cached for a minute per corporation.
const reachCache = new Map();
function homeReach(corporationID, hops) {
  const key = `${corporationID}:${hops}`;
  const cached = reachCache.get(key);
  if (cached && Date.now() - cached.at < 60_000) return cached.systems;
  let systems = null;
  try { systems = deps.claims().systemsNearTerritory(corporationID, hops); } catch (_) { systems = null; }
  if (!systems || !systems.size) {
    try {
      const depot = require("./playerBotCorpDepositRuntime").resolveDepot(corporationID);
      const station = depot && require("../../space/worldData").getStationByID(depot.stationID);
      const home = positive(station && station.solarSystemID);
      if (home) {
        const neighbours = require("./playerBotQuietTravelRuntime")._testing.neighbours;
        systems = new Set([home]);
        let frontier = [home];
        for (let hop = 0; hop < hops && frontier.length; hop += 1) {
          const next = [];
          for (const id of frontier) for (const other of neighbours(id)) if (!systems.has(other)) { systems.add(other); next.push(other); }
          frontier = next;
        }
      }
    } catch (_) { systems = null; }
  }
  reachCache.set(key, { at: Date.now(), systems: systems || new Set() });
  trimMap(reachCache, MAX_REACH_CACHE_ENTRIES);
  return systems || new Set();
}

function nearHome(corporationID, systemID, hops) {
  return homeReach(positive(corporationID), hops).has(positive(systemID));
}

function enabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_FIGHT_BACK || "1").trim() !== "0";
}

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function roster() {
  const runtime = deps.bots();
  return typeof runtime.getPlanningRoster === "function" ? runtime.getPlanningRoster() : runtime.listBots();
}

// Shield or armor left: a ship this healthy stands and fights.
function healthy(entity) {
  const condition = (entity && entity.conditionState) || {};
  const shield = Number(condition.shieldCharge ?? 1);
  const armorLeft = 1 - Number(condition.armorDamage ?? 0);
  return shield > 0.25 || armorLeft > 0.5;
}

function armament(bot, attached) {
  const shipID = positive(attached.entity.itemID);
  const items = deps.itemStore().listCharacterItems(bot.characterID, { locationID: shipID });
  const weapons = deps.fleet()._combatKit.weaponModules(items).length;
  const dronesInSpace = deps.combat().getControlledCombatDrones(attached.scene, shipID).length;
  const dronesInBay = items.filter((item) => Number(item.flagID) === Number(deps.itemStore().ITEM_FLAGS.DRONE_BAY) &&
    deps.combat().isCombatDroneType(item.typeID)).length;
  return { weapons, drones: dronesInSpace + dronesInBay, armed: weapons + dronesInSpace + dronesInBay > 0 };
}

// Lock, drones, guns and an orbit at fighting range. Returns what was used.
function engage(bot, targetEntityID, options = {}) {
  const targetID = positive(targetEntityID);
  if (!enabled() || !bot || !targetID) return { engaged: false, reason: "disabled-or-no-target" };
  const key = `${bot.characterID}:${targetID}`;
  if (!options.force && Date.now() - Number(lastEngage.get(key) || 0) < ENGAGE_REFRESH_MS) return { engaged: true, refreshed: false };
  let attached;
  try { attached = deps.space().getActorSpace(bot); } catch (_) { return { engaged: false, reason: "not-in-space" }; }
  if (!attached || !attached.scene || !attached.entity) return { engaged: false, reason: "not-in-space" };
  const target = attached.scene.getEntityByID(targetID);
  if (!target) return { engaged: false, reason: "target-not-in-system" };
  const kit = armament(bot, attached);
  if (!kit.armed) return { engaged: false, reason: "unarmed" };
  lastEngage.set(key, Date.now());
  trimMap(lastEngage, MAX_COOLDOWN_CACHE_ENTRIES);
  const session = attached.session;
  try {
    const result = require("./playerBotCombatStepRuntime").step(bot, targetID, { force: true });
    if (result.handled) return { engaged: true, role: result.role, drones: result.drones || 0, weapons: result.fired || 0, orbitMeters: result.orbit };
  } catch (_) { /* the routine below is the fallback */ }
  // Ranges from Dogma: skills, hull, modules and loaded charges.
  let ranges = null;
  try { ranges = deps.ranges().profile(bot, attached.entity.itemID, attached.entity); } catch (_) { ranges = null; }
  let distance = null;
  try { distance = deps.space().getSpaceState(bot).distanceTo(targetID); } catch (_) { distance = null; }
  const far = (limit) => Number.isFinite(distance) && limit > 0 && distance > limit;
  if (!far(ranges && ranges.lockRange)) {
    try { deps.space().lockTarget(bot, targetID); } catch (_) { /* a lock may already be running */ }
  }
  // Ammo that reaches the target where it is now; the orbit then follows that ammo's optimal.
  try { if (deps.ranges().pickAmmo(bot, attached, Number.isFinite(distance) ? distance : 0)) ranges = deps.ranges().profile(bot, attached.entity.itemID, attached.entity) || ranges; } catch (_) { /* keeps the loaded charge */ }
  let drones = deps.combat().getControlledCombatDrones(attached.scene, attached.entity.itemID);
  if (!drones.length && kit.drones && !far(ranges && ranges.droneControlRange)) {
    try {
      const launched = deps.combat().launchDrones(bot, session, attached.scene, attached.entity.itemID);
      if (launched && launched.success) drones = launched.drones;
    } catch (_) { /* bay empty or out of bandwidth */ }
  }
  if (drones.length) {
    try { deps.drones().commandEngage(session, drones.map((drone) => Number(drone.itemID)), targetID); } catch (_) { /* retried */ }
  }
  let weapons = 0;
  try { weapons = deps.fleet()._combatKit.fireWeapons(bot, attached, targetID); } catch (_) { weapons = 0; }
  // Evasive: orbit at weapons range (or drone control range) rather than sit.
  const reach = ranges ? 0 : Number(deps.fleet()._combatKit.weaponReach(bot, attached.entity.itemID)) || 0;
  const range = ranges
    ? Math.max(2_500, Math.min(60_000, ranges.orbitRange))
    : Math.max(2_500, Math.min(60_000, reach ? reach * 0.8 : DEFAULT_ORBIT_METERS));
  try {
    require("./playerBotCombatStepRuntime").maneuver(bot, attached, targetID, range, deps.space().getSpaceState(bot).distanceTo(targetID));
  } catch (_) { /* movement is best effort */ }
  return { engaged: true, drones: drones.length, weapons, orbitMeters: Math.round(range) };
}

function corporationOf(characterID) {
  const record = readCharacterRecord(positive(characterID));
  return { corporationID: positive(record.corporationID), allianceID: positive(record.allianceID) };
}

// A bot was hit by a pilot. Returns true when it stands and fights (the
// caller then does not send it home).
function respond(bot, attacker, scene, operation) {
  if (!enabled() || !bot || !attacker) return false;
  const attackerCharacterID = positive(attacker.session && (attacker.session.characterID || attacker.session.charid));
  try {
    deps.chat().onAttacked(bot, {
      attackerCharacterID,
      attackerName: String(attacker.session && attacker.session.characterName || attacker.itemName || "").slice(0, 80),
      systemID: positive(scene && scene.systemID),
      operationKind: operation && operation.kind,
    });
  } catch (_) { /* chat never blocks combat */ }
  try {
    require("./playerBotBrainBridge").noteEvent("attacked", {
      characterID: positive(bot.characterID), attackerCharacterID, systemID: positive(scene && scene.systemID),
      attackerName: String(attacker.session && attacker.session.characterName || "").slice(0, 80),
      job: operation ? operation.kind : null,
    });
  } catch (_) { /* the brain is optional for decisions */ }
  const fighter = ["security", "piracy"].includes(bot.specialty) ||
    (operation && (operation.kind === "combat" || operation.kind === "mine"));
  if (!fighter) return false;
  let attached;
  try { attached = deps.space().getActorSpace(bot); } catch (_) { return false; }
  if (!attached || !attached.entity || !healthy(attached.entity)) return false;
  const result = engage(bot, positive(attacker.itemID), { force: true });
  return result.engaged === true;
}

// ---------------------------------------------------------------- intruders

function systemOwners() {
  const owners = new Map();
  try {
    const claims = deps.claims().getClaims() || {};
    for (const [corporationID, systems] of Object.entries(claims)) {
      for (const systemID of systems || []) {
        const id = positive(systemID);
        if (!owners.has(id)) owners.set(id, new Set());
        owners.get(id).add(positive(corporationID));
      }
    }
  } catch (_) { /* no claims */ }
  return owners;
}

function security(systemID) {
  const system = require("../../space/worldData").getSolarSystemByID(systemID) || {};
  return Number(system.security);
}

function isNullsec(systemID) {
  return security(systemID) <= 0;
}

// Bots open fire first only in low and null security; highsec attacks are
// still answered (respond) but never started.
function isLowOrNull(systemID) {
  return security(systemID) < 0.45;
}

// Real players bots should go after, with the corporations that want them.
function findIntruders() {
  const owners = systemOwners();
  const out = [];
  for (const session of deps.sessions().getSessions()) {
    if (!session || session._playerBotActor === true || !session._space) continue;
    const characterID = positive(session.characterID || session.charid);
    const systemID = positive(session.solarsystemid2 || session.solarsystemid);
    if (!characterID || !systemID) continue;
    const scene = deps.spaceRuntime().getSceneForSession(session);
    const ship = scene && scene.getShipEntityForSession(session);
    if (!ship) continue;
    const player = corporationOf(characterID);
    const hunters = new Set();
    // Claimed nullsec: the owners hunt anyone not their own.
    if (isNullsec(systemID)) {
      for (const corporationID of owners.get(systemID) || []) {
        if (corporationID !== player.corporationID) hunters.add(corporationID);
      }
    }
    // Grudge hunts open fire only where bots may start fights (low and null).
    const hunting = !isLowOrNull(systemID) ? [] : huntingCorporations(characterID).filter((corporationID) =>
      corporationID !== player.corporationID && nearHome(corporationID, systemID, HUNT_JUMPS));
    out.push({ characterID, systemID, scene, shipID: positive(ship.itemID), player, ownerCorporations: hunters,
      huntingCorporations: new Set(hunting), openFire: isLowOrNull(systemID) });
  }
  return out;
}

function scanIntruders(now = Date.now()) {
  if (!enabled() || now - lastScanAt < SCAN_MS) return 0;
  lastScanAt = now;
  // Kills and losses drive chat and grudge hunts with or without the brain.
  try { require("./playerBotBrainBridge").pollKillmails(now); } catch (_) { /* optional */ }
  const intruders = findIntruders();
  if (!intruders.length) return 0;
  try { warnAndDispatch(intruders, now); } catch (_) { /* warnings and hunts are best effort */ }
  // Bigger hostile ships within 100 km: flee or engage on the odds.
  try { require("./playerBotThreatSightingRuntime").scan(intruders, roster(), now); } catch (_) { /* sighting is best effort */ }
  const bySystem = new Map();
  for (const intruder of intruders) {
    if (!bySystem.has(intruder.systemID)) bySystem.set(intruder.systemID, []);
    bySystem.get(intruder.systemID).push(intruder);
  }
  trimMap(lastEngage, MAX_COOLDOWN_CACHE_ENTRIES);
  trimMap(lastWarn, MAX_COOLDOWN_CACHE_ENTRIES);
  trimMap(lastRecall, MAX_COOLDOWN_CACHE_ENTRIES);
  trimMap(reachCache, MAX_REACH_CACHE_ENTRIES);
  let engaged = 0;
  const activeSpace = typeof deps.space().inSpaceActors === "function" ? [...deps.space().inSpaceActors()] : null;
  const candidateBots = activeSpace
    ? activeSpace
      .filter(([, sysID]) => bySystem.has(positive(sysID)))
      .map(([id]) => deps.bots().getBotByCharacterID(positive(id)))
      .filter(Boolean)
    : roster();
  for (const bot of candidateBots) {
    if (!bot || bot.status === "paused" || bot.autonomyPaused === true) continue;
    const presence = deps.space().getBotPresenceInfo(bot);
    if (!presence || !presence.inSpace) continue;
    const here = bySystem.get(positive(presence.solarSystemID));
    if (!here) continue;
    const corporationID = positive(bot.corporationID);
    for (const intruder of here) {
      const owner = intruder.ownerCorporations.has(corporationID) || intruder.huntingCorporations.has(corporationID);
      let hostile = false;
      if (intruder.openFire) {
        try { hostile = deps.grievance().isHostileCorporation(corporationID, intruder.player.corporationID); } catch (_) { hostile = false; }
      }
      if (!owner && !hostile) continue;
      intruder.hunters = Number(intruder.hunters || 0);
      if (intruder.hunters >= MAX_HUNTERS_PER_INTRUDER) continue;
      // Only fighting pilots go hunting: security, piracy and armed miners.
      if (!["security", "piracy"].includes(bot.specialty)) {
        const job = peekBotOperation(bot.characterID);
        if (!job || job.kind !== "mine") continue;
      }
      const result = engage(bot, intruder.shipID);
      if (!result.engaged) continue;
      intruder.hunters += 1;
      engaged += 1;
      try { deps.operations().setDefensiveCombatTarget(bot.characterID, intruder.shipID, owner ? "intruder in claimed space" : "hostile pilot"); } catch (_) { /* non-combat jobs keep working */ }
      if (intruder.hunters === 1) {
        try { deps.chat().onIntruder(bot, { intruderCharacterID: intruder.characterID, systemID: intruder.systemID, claimed: owner }); } catch (_) { /* chat is best effort */ }
      }
      break;
    }
  }
  return engaged;
}

// Corp chat warnings for hostiles near home, miners pulled out of their way,
// and hunting parties sent after grudge targets.
function warnAndDispatch(intruders, now) {
  const roster = deps.bots() && (typeof deps.bots().getPlanningRoster === "function" ? deps.bots().getPlanningRoster() : deps.bots().listBots());
  const byCorp = new Map();
  for (const bot of roster) {
    const id = positive(bot.corporationID);
    if (!id) continue;
    if (!byCorp.has(id)) byCorp.set(id, []);
    byCorp.get(id).push(bot);
  }
  for (const intruder of intruders) {
    const concerned = new Set([...intruder.huntingCorporations, ...intruder.ownerCorporations]);
    for (const [corporationID, members] of byCorp) {
      if (corporationID === intruder.player.corporationID) continue;
      let hostile = concerned.has(corporationID);
      if (!hostile) {
        try { hostile = deps.grievance().isHostileCorporation(corporationID, intruder.player.corporationID); } catch (_) { hostile = false; }
      }
      if (!hostile || !nearHome(corporationID, intruder.systemID, WARN_JUMPS)) continue;
      const key = `${corporationID}:${intruder.characterID}`;
      if (now - Number(lastWarn.get(key) || 0) >= WARN_EVERY_MS) {
        lastWarn.set(key, now);
        trimMap(lastWarn, MAX_COOLDOWN_CACHE_ENTRIES);
        const speaker = members[0];
        try { deps.chat().onSighting(speaker, { playerCharacterID: intruder.characterID, systemID: intruder.systemID }); } catch (_) { /* chat is best effort */ }
        try { require("./playerBotBrainBridge").noteEvent("sighting", { corporationID, playerCharacterID: intruder.characterID, systemID: intruder.systemID }); } catch (_) { /* optional */ }
      }
      recallMiners(members, intruder);
      try {
        const hostilesHere = intruders.filter((other) => other.systemID === intruder.systemID).length;
        const capitalHere = intruders.some((other) => other.systemID === intruder.systemID &&
          require("./playerBotCapitalRuntime").isCapitalType(positive((other.scene && other.scene.getEntityByID(other.shipID) || {}).typeID)));
        if (hostilesHere >= 5 || capitalHere) require("./playerBotCapitalRuntime").commit(corporationID, intruder.systemID, "defense", { ours: members.length, theirs: hostilesHere });
      } catch (_) { /* no capitals */ }
      // A gang goes after a grudge target or a hostile near home; single
      // hunters only when no gang can form.
      let gang = null;
      try {
        const gangs = require("./playerBotGangRuntime");
        gang = intruder.huntingCorporations.has(corporationID)
          ? gangs.hunt(corporationID, intruder.systemID, intruder.characterID)
          : gangs.defend(corporationID, intruder.systemID, intruder.characterID);
      } catch (_) { gang = null; }
      if (!gang && intruder.huntingCorporations.has(corporationID)) dispatchHunters(members, intruder);
    }
  }
}

// Unarmed miners and haulers in the hostile's system leave, as players do.
function recallMiners(members, intruder) {
  for (const bot of members) {
    const presence = deps.space().getBotPresenceInfo(bot);
    if (!presence || !presence.inSpace || positive(presence.solarSystemID) !== intruder.systemID) continue;
    const job = peekBotOperation(bot.characterID);
    if (!job || !["active", "holding"].includes(job.status) || !["mine", "haul", "sell", "pi-collect", "gather"].includes(job.kind)) continue;
    let armed = false;
    try { armed = armament(bot, deps.space().getActorSpace(bot)).armed; } catch (_) { armed = false; }
    if (armed && job.kind === "mine") continue; // armed miners stand their ground
    const id = positive(bot.characterID);
    if (Date.now() - Number(lastRecall.get(id) || 0) < RECALL_EVERY_MS) continue;
    lastRecall.set(id, Date.now());
    trimMap(lastRecall, MAX_COOLDOWN_CACHE_ENTRIES);
    try {
      if (job.kind === "mine") deps.operations().setMiningIncomingThreat(bot.characterID, intruder.shipID, { action: "retreat", attackerCharacterID: intruder.characterID, receivedAtMs: Date.now() });
      else deps.operations().requestThreatRetreat(bot.characterID, intruder.shipID, "hostile pilot in system");
    } catch (_) { /* next scan */ }
  }
}

// Send fighters from elsewhere in range after a grudge target.
function dispatchHunters(members, intruder) {
  let sent = 0;
  for (const bot of members) {
    if (sent >= MAX_HUNT_DISPATCH) break;
    if (!["security", "piracy"].includes(bot.specialty) || bot.status === "paused" || bot.autonomyPaused === true) continue;
    const job = peekBotOperation(bot.characterID);
    if (job && job.kind === "hunt" && ["active", "holding"].includes(job.status)) { sent += 1; continue; }
    if (job && ["active", "holding"].includes(job.status) && !(job.kind === "combat" && !job.siteInstanceID)) continue;
    const presence = deps.space().getBotPresenceInfo(bot);
    const systemID = positive(presence && presence.solarSystemID);
    if (!systemID || !nearHome(positive(bot.corporationID), systemID, HUNT_JUMPS)) continue;
    try {
      if (job && job.kind === "combat") deps.operations().stopOperation(bot.characterName);
      const started = deps.operations().startHunt(bot.characterName, intruder.characterID, intruder.systemID);
      if (started && started.success) sent += 1;
    } catch (_) { /* next scan */ }
  }
}

// The hunt operation: fly to the target's system, find and engage them,
// follow them a few systems, give up after 30 minutes.
async function advanceHunt(operation, bot, kit) {
  const target = positive(operation.targetCharacterID);
  const session = deps.sessions().findSessionByCharacterID(target);
  const now = Date.now();
  if (!session || !session._space || now - Date.parse(operation.createdAt || now) > HUNT_OPERATION_MS) {
    return kit.finish(operation, session ? "Hunt called off: time is up." : "Hunt called off: the target logged off or docked.");
  }
  const targetSystemID = positive(session.solarsystemid2 || session.solarsystemid);
  if (!isLowOrNull(targetSystemID)) return kit.finish(operation, "Hunt called off: the target fled to high security space.");
  if (targetSystemID !== positive(operation.targetSystemID)) {
    if (!nearHome(positive(bot.corporationID), targetSystemID, HUNT_JUMPS + 1) || Number(operation.follows || 0) >= 3) {
      return kit.finish(operation, "Hunt called off: the target left our space.");
    }
    operation.follows = Number(operation.follows || 0) + 1;
    operation.targetSystemID = targetSystemID;
    operation.stage = "to-system";
    kit.record(operation, `Target moved to system ${targetSystemID}; following.`);
    kit.save(operation);
  }
  if (operation.stage === "to-system") {
    const step = kit.travelToSystem(operation, bot, targetSystemID);
    if (step) return step;
    operation.stage = "engage";
    kit.save(operation);
  }
  const state = deps.space().getSpaceState(bot);
  if (!state.inSpace) {
    const undocked = deps.space().undock(bot, { allowOverCapacityDeparture: true });
    if (!undocked.success) return { delayMs: 10_000 };
    return { delayMs: 5_000 };
  }
  const scene = deps.spaceRuntime().getSceneForSession(session);
  const ship = scene && scene.getShipEntityForSession(session);
  if (!ship) return { delayMs: 5_000 };
  const distance = state.distanceTo(positive(ship.itemID));
  if (distance !== null && distance > 150_000) {
    try { deps.space().warp(bot, positive(ship.itemID)); } catch (_) { /* retried */ }
    return { delayMs: 10_000 };
  }
  engage(bot, positive(ship.itemID), { force: true });
  return { delayMs: 4_000 };
}

// Every fight path calls this: the unified combat step (roles, ammo, guns,
// drones, tackle, movement). The caller's drone routine is the fallback.
function gunSupport(bot, targetEntityID) {
  try { return require("./playerBotCombatStepRuntime").step(bot, targetEntityID).handled === true; } catch (_) { return false; }
}

module.exports = {
  advanceHunt,
  gunSupport,
  engage,
  noteLoss,
  respond,
  scanIntruders,
  _testing: { healthy, findIntruders, systemOwners, huntingCorporations, nearHome, reset() { lastEngage.clear(); lastScanAt = 0; hunts = {}; lastWarn.clear(); lastRecall.clear(); reachCache.clear(); }, deps },
};
