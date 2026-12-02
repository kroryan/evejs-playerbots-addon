"use strict";

// Real fits for bots: the FitALL community fittings (assets/fittings/
// fitall.json, about 5,300 fits taken from killmails, ammunition included)
// grouped by ship class. GM outfitting gives security and piracy pilots one of
// these instead of a drone-only ladder fit, so bots fly gun, missile and drone
// ships that were actually flown, with the charges they flew with.
//
// A bot's catalog fit is remembered (row _playerBotCatalogFits) so the rest of
// the add-on recognises its hull as a fit for its role (ladderRungFor).

const STORE_ROW = "/_playerBotCatalogFits";

// Ship classes per role, best first, with the anomaly tier each can run.
const CLASSES = {
  security: [
    ["Marauder", 5], ["Battleship", 5], ["Command Ship", 4], ["Heavy Assault Cruiser", 4],
    ["Strategic Cruiser", 4], ["Combat Battlecruiser", 4], ["Heavy Interdiction Cruiser", 4],
    ["Combat Recon Ship", 3], ["Attack Battlecruiser", 3], ["Cruiser", 3],
  ],
  piracy: [
    ["Heavy Assault Cruiser", 4], ["Strategic Cruiser", 4], ["Combat Recon Ship", 3],
    ["Tactical Destroyer", 3], ["Command Destroyer", 3], ["Assault Frigate", 2],
    ["Interceptor", 2], ["Attack Battlecruiser", 3], ["Destroyer", 2], ["Frigate", 1],
  ],
  // Work ships: the tier is unused.
  mining: [["Exhumer", 0], ["Mining Barge", 0]],
  "mining-command": [["Industrial Command Ship", 0], ["Capital Industrial Ship", 0]],
  trade: [["Deep Space Transport", 0], ["Blockade Runner", 0], ["Hauler", 0]],
};
const WORK_ROLES = new Set(["mining", "mining-command", "trade"]);
const MIN_WEAPONS = 2;
const MIN_COMBAT_DRONES = 4;

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  fitall: () => require("../../../assets/fittings/fitall.json"),
  planner: lazy("./playerBotFitPlanner"),
  fitting: lazy("../fitting/liveFittingState"),
  registry: lazy("../inventory/itemTypeRegistry"),
  fittingRuntime: lazy("../../_secondary/fitting/fittingRuntime"),
  repo: () => require("../../gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true }),
};

let byClass = null; // class name -> [{ index, score, shipTypeID }]
let assignments = null; // characterID -> { index, hullTypeID, role }
const planCache = new Map(); // index -> rung | null

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function hash(value) {
  let h = 2166136261;
  for (const char of String(value)) {
    h ^= char.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function index() {
  if (byClass) return byClass;
  byClass = new Map();
  let list = [];
  try { list = deps.fitall() || []; } catch (_) { list = []; }
  list.forEach((record, position) => {
    const description = String(record && record.description || "");
    const group = (/group=(.+?) provider=/.exec(description) || [])[1];
    if (!group) return;
    const score = Number((/score=(\d+)/.exec(description) || [])[1]) || 0;
    if (!byClass.has(group)) byClass.set(group, []);
    byClass.get(group).push({ index: position, score, shipTypeID: positive(record.shipTypeID) });
  });
  for (const entries of byClass.values()) entries.sort((a, b) => b.score - a.score);
  return byClass;
}

function isWeapon(typeID) {
  const fitting = deps.fitting();
  return fitting.typeHasEffectName(typeID, "turretFitted") || fitting.typeHasEffectName(typeID, "launcherFitted");
}

function isCombatDrone(typeID) {
  const type = deps.registry().resolveItemByTypeID(typeID) || {};
  // Combat drones are category 18; mining, salvage and logistics drones are
  // excluded by their groups (101 mining, 1159 salvage, 640/639 logistics, EW 544/545/549).
  return Number(type.categoryID) === 18 && ![101, 1159, 640, 639, 544, 545, 549].includes(Number(type.groupID));
}

// Each combat drone's main damage type, as the anomaly picker wants it.
function droneDamageTypes(droneTypeIDs) {
  const fitting = deps.fitting();
  const out = {};
  for (const typeID of new Set(droneTypeIDs)) {
    if (!isCombatDrone(typeID)) continue;
    let best = null;
    let bestValue = 0;
    for (const kind of ["em", "thermal", "kinetic", "explosive"]) {
      const value = Number(fitting.getTypeAttributeValue(typeID, `${kind}Damage`)) || 0;
      if (value > bestValue) { best = kind; bestValue = value; }
    }
    if (best) out[typeID] = best;
  }
  return out;
}

// A catalog fit as an upgrade rung, or null when it is not a usable combat fit.
function isMiner(typeID) {
  return /Miner|Mining Laser|Ice Harvester|Gas Cloud/.test(String((deps.registry().resolveItemByTypeID(typeID) || {}).name || ""));
}

// Fits whose modules would not go online even with every skill and the
// fitting implants (CPU or powergrid short). Kept, and never picked again.
const REJECT_ROW = "_playerBotFitRejects";
let rejects = null;
function fitSignature(hullTypeID, moduleTypeIDs) {
  return `${positive(hullTypeID)}:${[...(moduleTypeIDs || [])].map(positive).sort((a, b) => a - b).join(",")}`;
}
function loadRejects() {
  if (rejects) return rejects;
  rejects = {};
  try {
    const repo = deps.repo();
    repo.ensureTable("playerBots");
    const result = repo.read("playerBots", REJECT_ROW);
    if (result.success && result.data && typeof result.data === "object") rejects = result.data;
  } catch (_) { rejects = {}; }
  return rejects;
}
function isRejected(rung) {
  return Boolean(rung && loadRejects()[fitSignature(rung.hullTypeID, rung.moduleTypeIDs)]);
}
function rejectFit(hullTypeID, moduleTypeIDs, reason = "") {
  const all = loadRejects();
  all[fitSignature(hullTypeID, moduleTypeIDs)] = { at: new Date().toISOString(), reason: String(reason).slice(0, 160) };
  try { deps.repo().write("playerBots", REJECT_ROW, all); } catch (_) { /* in memory */ }
  doctrineCache.clear();
}

function rungFor(position, tier, role = "security") {
  const cacheKey = `${position}:${role}`;
  if (planCache.has(cacheKey)) { const cached = planCache.get(cacheKey); return isRejected(cached) ? null : cached; }
  let rung = null;
  try {
    const record = deps.fitall()[position];
    const planned = record && deps.planner().buildFitPlan(record);
    if (planned && planned.success) {
      const plan = planned.plan;
      const weapons = plan.moduleTypeIDs.filter(isWeapon).length;
      const drones = plan.droneTypeIDs.filter(isCombatDrone).length;
      const charged = plan.cargoPlan.length > 0;
      const usable = role === "mining" ? plan.moduleTypeIDs.some(isMiner)
        : WORK_ROLES.has(role) ? true
          : (weapons >= MIN_WEAPONS && charged) || drones >= MIN_COMBAT_DRONES;
      if (usable) {
        rung = Object.freeze({
          name: `${plan.shipName} (${String(record.name || "").replace(/^FitALL \| /, "")}, community fit)`,
          hullTypeID: plan.shipTypeID,
          moduleTypeIDs: plan.moduleTypeIDs,
          droneTypeIDs: plan.droneTypeIDs,
          fighterTypeIDs: plan.fighterTypeIDs,
          fitSlotPlan: plan.fitSlotPlan,
          fitCargoPlan: plan.cargoPlan,
          cargoTypeIDs: [],
          droneDamageByName: {},
          droneDamageTypeByID: droneDamageTypes(plan.droneTypeIDs),
          maxSiteDifficulty: tier,
          maxWaveHostiles: tier * 4,
          maxWaveThreatScore: tier * 12,
          maxSiteWaves: 4 + tier * 2,
          catalogIndex: position,
          tier: 2,
          weapons: WORK_ROLES.has(role) ? 0 : weapons,
        });
      }
    }
  } catch (_) { rung = null; }
  planCache.set(cacheKey, rung);
  if (planCache.size > 4_000) planCache.delete(planCache.keys().next().value);
  return isRejected(rung) ? null : rung;
}

// A fit for a bot's role: the class is drawn by the bot's ID (best classes
// most often), the fit from the top-scored usable fits of that class.
function pick(bot, role, options = {}) {
  const accept = typeof options.accept === "function" ? options.accept : () => true;
  const classes = CLASSES[role];
  if (!bot || !classes) return null;
  const catalog = index();
  const roll = hash(`${bot.characterID}:catalog-class`) % 100;
  // Weighted toward the front of the list: half the first class, a quarter
  // the second, and so on.
  const start = Math.min(classes.length - 1, roll < 50 ? 0 : roll < 75 ? 1 : roll < 88 ? 2 : roll < 94 ? 3 : 4 + (roll % Math.max(1, classes.length - 4)));
  for (let offset = 0; offset < classes.length; offset += 1) {
    const [group, tier] = classes[(start + offset) % classes.length];
    const entries = (catalog.get(group) || []).slice(0, 40);
    if (!entries.length) continue;
    const first = hash(`${bot.characterID}:catalog-fit:${group}`) % entries.length;
    for (let tries = 0; tries < Math.min(entries.length, 12); tries += 1) {
      const entry = entries[(first + tries) % entries.length];
      const rung = rungFor(entry.index, tier, role);
      if (rung && accept(rung)) return rung;
    }
  }
  return null;
}

function load() {
  if (assignments) return assignments;
  assignments = {};
  try {
    const repo = deps.repo();
    repo.ensureTable("playerBots");
    const result = repo.read("playerBots", STORE_ROW);
    if (result.success && result.data && typeof result.data === "object") assignments = result.data;
  } catch (_) { assignments = {}; }
  return assignments;
}

// Each pilot remembers the catalog fit of every hull it owns (up to
// MAX_HULLS, newest first), so a ship kept in the hangar is still recognised
// when the pilot boards it again for a job that wants that size. The newest
// is the pilot's main fit.
const MAX_HULLS = 6;
function hullRecord(rung, role) {
  return { index: rung.catalogIndex, hullTypeID: positive(rung.hullTypeID), role, tier: rung.maxSiteDifficulty,
    ...(rung.doctrine ? { doctrine: rung.doctrine, family: rung.family } : {}) };
}

function hullsOf(entry) {
  const hulls = entry && entry.hulls && typeof entry.hulls === "object" ? { ...entry.hulls } : {};
  if (entry && positive(entry.hullTypeID) && !hulls[String(positive(entry.hullTypeID))]) {
    const { hulls: _ignored, ...main } = entry;
    hulls[String(positive(entry.hullTypeID))] = main;
  }
  return hulls;
}

function remember(bot, role, rung) {
  const all = load();
  const key = String(positive(bot.characterID));
  const record = hullRecord(rung, role);
  const previous = hullsOf(all[key]);
  delete previous[String(record.hullTypeID)];
  const kept = Object.entries(previous).slice(-(MAX_HULLS - 1));
  all[key] = { ...record, hulls: Object.fromEntries([...kept, [String(record.hullTypeID), record]]) };
  try { deps.repo().write("playerBots", STORE_ROW, all); } catch (_) { /* kept in memory until the next write */ }
}

// The catalog rung a bot was given: for the hull it flies now when that hull
// has one, else its main fit.
function assignment(bot, shipTypeID = 0) {
  const entry = load()[String(positive(bot && bot.characterID))] || null;
  if (!entry) return null;
  let hull = positive(shipTypeID);
  if (!hull) {
    try {
      const cs = require("../character/characterState");
      const readRec = cs.peekCharacterRecord || cs.readSharedCharacterRecord || cs.getCharacterRecord;
      hull = positive(((typeof readRec === "function" ? readRec(positive(bot.characterID)) : null) || {}).shipTypeID);
    } catch (_) { hull = 0; }
  }
  const forHull = hull ? hullsOf(entry)[String(hull)] : null;
  return forHull || entry;
}

function ladderRungFor(bot, role, shipTypeID) {
  const stored = load()[String(positive(bot && bot.characterID))];
  const entry = stored ? hullsOf(stored)[String(positive(shipTypeID))] : null;
  if (!entry || positive(entry.hullTypeID) !== positive(shipTypeID)) return null;
  // A logistics doctrine ship serves its security pilot's role.
  if (entry.role !== role && !(entry.doctrine === "logistics" && role === "security")) return null;
  if (entry.doctrine) {
    const row = doctrine(entry.doctrine)[Math.max(0, (Number(entry.tier) || 1) - 1)] || {};
    if (row[entry.family] && positive(row[entry.family].hullTypeID) === positive(shipTypeID)) return row[entry.family];
  }
  return rungFor(positive(entry.index), Number(entry.tier) || 0, role);
}

// Drop a pilot's catalog fit (it could not be restocked); the next GM pass
// picks a fresh one.
function forget(bot, shipTypeID = 0) {
  const all = load();
  const key = String(positive(bot && bot.characterID));
  const hull = positive(shipTypeID);
  if (hull && all[key]) {
    // Only that hull's fit: the pilot's other ships keep theirs.
    const hulls = hullsOf(all[key]);
    delete hulls[String(hull)];
    const rest = Object.values(hulls);
    if (rest.length) all[key] = { ...rest[rest.length - 1], hulls };
    else delete all[key];
  } else {
    delete all[key];
  }
  try { deps.repo().write("playerBots", STORE_ROW, all); } catch (_) { /* in memory */ }
}

// ---------------------------------------------------------------- doctrine
// A short doctrine per role: for each tier, the best-scored fit of each weapon
// family whose modules and drones are plain Tech I or Tech II (names ending
// " I" or " II", so the market sells them), carrying two charge types per
// weapon: one close-range, hard-hitting, and one long-range.
const DOCTRINE_TIERS = {
  security: [["Destroyer", "Frigate"], ["Cruiser"], ["Combat Battlecruiser", "Attack Battlecruiser"], ["Heavy Assault Cruiser", "Command Ship"], ["Battleship", "Marauder"]],
  piracy: [["Frigate"], ["Assault Frigate", "Destroyer"], ["Tactical Destroyer", "Cruiser", "Command Destroyer"], ["Heavy Assault Cruiser", "Combat Recon Ship"], ["Attack Battlecruiser", "Combat Battlecruiser"]],
  logistics: [["Logistics Frigate"], ["Logistics Frigate"], ["Logistics"], ["Logistics"], ["Logistics"]],
};
const FAMILIES = ["blaster", "rail", "autocannon", "artillery", "pulse", "beam", "missile", "drone"];
const doctrineCache = new Map(); // role -> [tier][family] -> rung

function typeName(typeID) {
  return String((deps.registry().resolveItemByTypeID(typeID) || {}).name || "");
}

// Doctrine fits may use tech 1, tech 2 and meta (compact, enduring...) items.
// Faction, storyline, officer, deadspace and abyssal items stay out: markets
// rarely stock them and their price breaks the corp's replacement budget.
const PLAIN_META_GROUPS = new Set([0, 1, 2, 14]);
const SPECIAL_NAME = /^(Imperial Navy|Federation Navy|Republic Fleet|Caldari Navy|Ammatar Navy|Khanid Navy|Syndicate|Thukker|Sisters|Guristas|Serpentis|Sansha|True Sansha|Blood|Dark Blood|Angel|Domination|Shadow|Dread Guristas|Mordu|CONCORD|Corpii|Centii|Pithi|Gisti|Coreli)\b|\b[A-Z]-Type\b|Abyssal|Mutated/;
function metaGroupOf(typeID) {
  try {
    const value = Number(deps.fittingRuntime().getTypeAttributeValue(positive(typeID), "metaGroupID"));
    if (Number.isFinite(value) && value > 0) return value;
  } catch (_) { /* no dogma */ }
  return Number((deps.registry().resolveItemByTypeID(typeID) || {}).metaGroupID) || 0;
}
function plainTech(typeID) {
  const name = typeName(typeID);
  if (!name || SPECIAL_NAME.test(name)) return false;
  return PLAIN_META_GROUPS.has(metaGroupOf(typeID));
}

function weaponFamily(rung) {
  const names = rung.moduleTypeIDs.filter(isWeapon).map(typeName).join("|");
  if (/Blaster/.test(names)) return "blaster";
  if (/Railgun|Rail Gun/.test(names)) return "rail";
  if (/AutoCannon|Autocannon/i.test(names)) return "autocannon";
  if (/Artillery/.test(names)) return "artillery";
  if (/Pulse Laser/.test(names)) return "pulse";
  if (/Beam Laser/.test(names)) return "beam";
  if (rung.weapons > 0) return "missile";
  return "drone";
}

function isRemoteRepair(typeID) {
  return /Remote (Armor Repairer|Shield Booster)|Remote Capacitor Transmitter/.test(typeName(typeID));
}

function chargeRange(typeID) {
  const fitting = deps.fitting();
  const multiplier = Number(fitting.getTypeAttributeValue(typeID, "weaponRangeMultiplier")) || 0;
  if (multiplier > 0) return multiplier;
  return (Number(fitting.getTypeAttributeValue(typeID, "maxVelocity")) || 0) * (Number(fitting.getTypeAttributeValue(typeID, "explosionDelay")) || 0);
}

let chargePool = null; // every charge type any catalog fit carried
function allCharges() {
  if (chargePool) return chargePool;
  chargePool = new Set();
  for (const record of deps.fitall() || []) {
    for (const row of record.fitData || []) {
      if (Number(row[1]) === 5 && Number((deps.registry().resolveItemByTypeID(Number(row[0])) || {}).categoryID) === 8) chargePool.add(Number(row[0]));
    }
  }
  return chargePool;
}

// Two charge types per weapon (close and long), splitting the fit's ammo.
function twoAmmo(rung) {
  const fitting = deps.fitting();
  const weaponTypes = [...new Set(rung.moduleTypeIDs.filter(isWeapon))];
  if (!weaponTypes.length) return rung.fitCargoPlan;
  const others = rung.fitCargoPlan.filter((entry) => !weaponTypes.some((w) => fitting.isChargeCompatibleWithModule(w, entry.typeID)));
  const out = [...others];
  for (const weapon of weaponTypes) {
    const carried = rung.fitCargoPlan.filter((entry) => fitting.isChargeCompatibleWithModule(weapon, entry.typeID));
    const total = carried.reduce((sum, entry) => sum + Number(entry.quantity || 0), 0) || 1000;
    let pool = carried.map((entry) => entry.typeID);
    if (pool.length < 2) pool = [...new Set([...pool, ...[...allCharges()].filter((typeID) => fitting.isChargeCompatibleWithModule(weapon, typeID) && plainCharge(typeID))])];
    if (!pool.length) continue;
    const sorted = [...pool].sort((a, b) => chargeRange(a) - chargeRange(b));
    const close = sorted[0];
    const long = sorted[sorted.length - 1];
    // Enough for three fights: what the fit carried plus three full reloads
    // of every gun of this type, kept inside 80% of the hold.
    const guns = rung.moduleTypeIDs.filter((typeID) => typeID === weapon).length;
    const perLoad = (() => {
      const capacity = Number(fitting.getTypeAttributeValue(weapon, "capacity")) || Number((deps.registry().resolveItemByTypeID(weapon) || {}).capacity) || 0;
      const volume = Number((deps.registry().resolveItemByTypeID(close) || {}).volume) || 0;
      return capacity > 0 && volume > 0 ? Math.floor(capacity / volume) : 0;
    })();
    let want = total + 3 * guns * perLoad;
    const hold = Number(fitting.getTypeAttributeValue(rung.hullTypeID, "capacity")) || Number((deps.registry().resolveItemByTypeID(rung.hullTypeID) || {}).capacity) || 0;
    const unitVolume = Number((deps.registry().resolveItemByTypeID(close) || {}).volume) || 0;
    if (hold > 0 && unitVolume > 0) want = Math.max(total, Math.min(want, Math.floor(hold * 0.8 / unitVolume / Math.max(1, weaponTypes.length))));
    if (close === long) out.push({ typeID: close, quantity: want });
    else out.push({ typeID: close, quantity: Math.ceil(want / 2) }, { typeID: long, quantity: Math.ceil(want / 2) });
  }
  // Merge duplicates (two weapon types sharing a charge).
  const merged = new Map();
  for (const entry of out) merged.set(entry.typeID, (merged.get(entry.typeID) || 0) + entry.quantity);
  return [...merged].map(([typeID, quantity]) => ({ typeID, quantity }));
}

function plainCharge(typeID) {
  // Faction and officer charges cost a fortune and few markets carry them.
  return !/Navy|Fleet|Guristas|Serpentis|Sansha|Blood|Domination|Shadow|Dread|True|Dark|Arch Angel|Imperial|Federation|Republic|Caldari/.test(typeName(typeID));
}

function doctrine(role) {
  if (doctrineCache.has(role)) return doctrineCache.get(role);
  const tiers = DOCTRINE_TIERS[role] || [];
  const catalog = index();
  const table = tiers.map((groups, tierIndex) => {
    const byFamily = {};
    for (const group of groups) {
      for (const entry of (catalog.get(group) || []).slice(0, 120)) {
        const rung = rungFor(entry.index, tierIndex + 1, role === "logistics" ? "trade" : role);
        if (!rung) continue;
        if (![rung.hullTypeID, ...rung.moduleTypeIDs, ...rung.droneTypeIDs].every(plainTech)) continue;
        if (role === "logistics" && !rung.moduleTypeIDs.some(isRemoteRepair)) continue;
        const family = role === "logistics" ? "logistics" : weaponFamily(rung);
        if (byFamily[family]) continue;
        byFamily[family] = Object.freeze({ ...rung, fitCargoPlan: twoAmmo(rung), doctrine: role, family,
          maxSiteDifficulty: tierIndex + 1, tier: tierIndex + 1, name: `${rung.name.split(" (")[0]} (${role} doctrine T${tierIndex + 1}, ${family})` });
      }
    }
    return byFamily;
  });
  doctrineCache.set(role, table);
  return table;
}

// A pilot's doctrine family: kept across tiers, drawn by its ID.
function familyFor(bot, role) {
  if (role === "logistics") return "logistics";
  return FAMILIES[hash(`${bot.characterID}:doctrine-family`) % FAMILIES.length];
}

// The doctrine rung for a tier, in the pilot's family when the tier has one.
// With `canUse` (the pilot's skills), a family fit the pilot cannot fly gives
// way to another family's fit at the same tier that it can: skills come from
// experience, and the catalog picks from what the pilot already flies.
function doctrineRung(bot, role, tier, canUse = null) {
  const table = doctrine(role);
  const row = table[Math.max(0, Math.min(table.length - 1, tier - 1))] || {};
  const family = familyFor(bot, role);
  const families = Object.keys(row).sort();
  const start = families.length ? hash(`${bot.characterID}:doctrine-alt:${tier}`) % families.length : 0;
  const ordered = [...(row[family] ? [family] : []),
    ...families.slice(start), ...families.slice(0, start)].filter((name, index, list) => list.indexOf(name) === index);
  if (typeof canUse === "function") {
    for (const name of ordered) {
      try { if (canUse(row[name])) return row[name]; } catch (_) { /* next family */ }
    }
  }
  return ordered.length ? row[ordered[0]] : null;
}

module.exports = {
  rejectFit,
  isRejected,
  CLASSES,
  DOCTRINE_TIERS,
  doctrine,
  doctrineRung,
  familyFor,
  assignment,
  forget,
  ladderRungFor,
  pick,
  remember,
  _testing: { deps, index, rungFor, plainTech, twoAmmo, weaponFamily, reset() { byClass = null; assignments = {}; planCache.clear(); doctrineCache.clear(); chargePool = null; } },
};
