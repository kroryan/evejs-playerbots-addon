"use strict";

// Combat ranges and ammunition for a bot's ship, worked out by the server's
// own Dogma (skills, hull bonuses, fitted modules, loaded charges) instead of
// fixed numbers, so bots can fly gun and missile fits, not only drone boats:
//
//   lockRange          the ship's targeting range (Long Range Targeting etc.)
//   droneControlRange  how far the pilot can send drones (Drone Avionics etc.)
//   weaponRange        the shortest reach of the fitted guns and launchers
//                      with their loaded charges: turret optimal plus half the
//                      falloff, 90% of a missile's flight distance
//   engageRange        where the ship should sit to use everything it has
//
// Results are cached per ship and fit for 30 seconds. pickAmmo() swaps a
// weapon's charge for the hardest-hitting one in the cargo that still reaches
// the target, the way a pilot swaps to long-range ammo when kiting.

const CACHE_MS = 30_000;
const SWAP_EVERY_MS = 20_000;
const MISSILE_REACH = 0.9;
const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  fitting: lazy("../fitting/liveFittingState"),
  fittingRuntime: lazy("../../_secondary/fitting/fittingRuntime"),
  itemStore: lazy("../inventory/itemStore"),
  weaponDogma: lazy("../../space/combat/weaponDogma"),
};

const profiles = new Map(); // `${characterID}:${shipID}` -> { at, signature, profile }
// Loads are checked afterwards: a refused load often only logs a warning.
const LOAD_CHECK_MS = 12_000;
const BAD_CHARGE_MS = 5 * 60_000;
const loads = new Map(); // moduleID -> { chargeTypeID, at, characterID, shipID, flagID }
const badCharges = new Map(); // `${moduleID}:${chargeTypeID}` -> until ms

const MAX_CACHE_ENTRIES = 2_000;

function trimByAgeAndSize(map, maxAgeMs, now = Date.now(), maxSize = MAX_CACHE_ENTRIES) {
  if (map.size <= maxSize) return;
  const cutoff = now - maxAgeMs;
  for (const [k, v] of map) {
    const at = typeof v === "number" ? v : Number(v && v.at);
    if (!Number.isFinite(at) || at < cutoff) map.delete(k);
  }
  while (map.size > maxSize) map.delete(map.keys().next().value);
}

function dogmaService() {
  return dogma ||= new (require("../dogma/dogmaService"))();
}

function weaponBank(shipID, moduleID) {
  return dogmaService()._expandGroupedModuleIDs?.(shipID, [moduleID]) || [moduleID];
}

function requestLoad(bot, session, shipID, modules, option, stacks = null) {
  if (stacks) {
    // Dogma expands a bank even when given only one of its guns. Leave a
    // mixed bank alone if loading it would touch a loaded or pending gun.
    const eligible = new Set(modules.map((item) => positive(item.itemID)));
    modules = modules.filter((item) => weaponBank(shipID, positive(item.itemID)).every((id) => eligible.has(id)));
    if (!modules.length) return 0;
  }
  const sources = modules.length > 1 ? stacks : [option.chargeItemID];
  dogmaService().Handle_LoadAmmo([shipID, modules.map((item) => positive(item.itemID)), sources, shipID], session);
  for (const module of modules) trackLoad(bot, shipID, module, option);
  return modules.length;
}

function trackLoad(bot, shipID, module, option) {
  const now = Date.now();
  loads.set(positive(module.itemID), { chargeTypeID: option.chargeTypeID, at: now, characterID: positive(bot.characterID), shipID, flagID: module.flagID });
  trimByAgeAndSize(loads, LOAD_CHECK_MS * 2, now);
  // Ammunition spent (a full load per reload) for the War economy page.
  try {
    const registry = require("../inventory/itemTypeRegistry");
    const capacity = Number(deps.fitting().getTypeAttributeValue(positive(module.typeID), "capacity")) || Number((registry.resolveItemByTypeID(positive(module.typeID)) || {}).capacity) || 0;
    const volume = Number((registry.resolveItemByTypeID(option.chargeTypeID) || {}).volume) || 0;
    const units = capacity > 0 && volume > 0 ? Math.floor(capacity / volume) : 1;
    require("./playerBotWarEconomyRuntime").recordAmmo(positive(bot.characterID), option.chargeTypeID, units);
  } catch (_) { /* tracking is best effort */ }
}

// Loads that did not land within the check window mark that charge as bad
// for that weapon for a while; returns the modules still waiting on a load.
function checkLoads(bot) {
  const waiting = new Set();
  for (const [moduleID, load] of loads) {
    if (load.characterID !== positive(bot.characterID)) continue;
    const charge = loadedCharge(bot, load.shipID, { flagID: load.flagID });
    if (charge && positive(charge.typeID) === load.chargeTypeID) { loads.delete(moduleID); continue; }
    if (Date.now() - load.at < LOAD_CHECK_MS) { waiting.add(moduleID); continue; }
    badCharges.set(`${moduleID}:${load.chargeTypeID}`, Date.now() + BAD_CHARGE_MS);
    loads.delete(moduleID);
  }
  if (badCharges.size > 5_000) badCharges.clear();
  return waiting;
}

function isBadCharge(moduleID, chargeTypeID) {
  return Number(badCharges.get(`${positive(moduleID)}:${positive(chargeTypeID)}`) || 0) > Date.now();
}
const lastSwap = new Map(); // characterID -> ms
let dogma = null;

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function attr(attributes, name, id) {
  const resolved = deps.fitting().getAttributeIDByNames(name) || id;
  const value = Number(attributes && attributes[String(resolved)]);
  return Number.isFinite(value) ? value : 0;
}

function isWeapon(typeID) {
  const fitting = deps.fitting();
  return fitting.typeHasEffectName(typeID, "turretFitted") || fitting.typeHasEffectName(typeID, "launcherFitted");
}

function snapshotFor(bot, shipID) {
  try {
    return deps.fittingRuntime().getShipFittingSnapshot(positive(bot.characterID), shipID, {
      assumeActiveShipModules: true,
      reason: "playerbot.combat-range",
    });
  } catch (_) { return null; }
}

// Reach of one weapon with one charge (or its loaded charge).
function weaponStats(bot, ship, moduleItem, chargeItem) {
  let stats = null;
  try {
    stats = deps.weaponDogma().buildWeaponModuleSnapshot({
      characterID: positive(bot.characterID),
      shipItem: ship.shipItem,
      moduleItem,
      chargeItem: chargeItem || null,
      fittedItems: ship.fittedItems,
      skillMap: ship.skillMap,
    });
  } catch (_) { stats = null; }
  if (!stats) return null;
  const weaponDogma = deps.weaponDogma();
  const missile = weaponDogma.isMissileWeaponFamily(stats.family) || stats.family === "bombLauncher";
  const range = missile
    ? Math.max(0, Number(stats.approxRange) || (Number(stats.maxVelocity) || 0) * ((Number(stats.flightTimeMs) || 0) / 1000)) * MISSILE_REACH
    : Math.max(0, Number(stats.optimalRange) || 0) + Math.max(0, Number(stats.falloff) || 0) / 2;
  const raw = stats.rawShotDamage || {};
  const shot = (Number(raw.em) || 0) + (Number(raw.thermal) || 0) + (Number(raw.kinetic) || 0) + (Number(raw.explosive) || 0);
  const optimal = Number(stats.optimalRange) || 0;
  return {
    family: stats.family,
    missile,
    range,
    // Where to sit: a turret's optimal, or most of a missile's flight.
    reach: missile ? range : optimal > 0 ? optimal : range,
    flightSeconds: missile ? (Number(stats.flightTimeMs) || 0) / 1000 : 0,
    optimal: Number(stats.optimalRange) || 0,
    falloff: Number(stats.falloff) || 0,
    dps: shot > 0 ? shot / (Math.max(1, Number(stats.durationMs) || 1000) / 1000) : 0,
    chargeTypeID: positive(stats.chargeTypeID),
  };
}

function loadedCharge(bot, shipID, module) {
  try { return deps.fitting().getLoadedChargeByFlag(positive(bot.characterID), shipID, module.flagID) || null; } catch (_) { return null; }
}

// The ranges for a bot's active ship (entity optional, for live fallbacks).
function profile(bot, shipID, entity = null) {
  const id = positive(shipID || (entity && entity.itemID));
  if (!bot || !id) return null;
  const key = `${positive(bot.characterID)}:${id}`;
  const fitting = deps.fitting();
  let modules = [];
  try { modules = fitting.getFittedModuleItems(positive(bot.characterID), id) || []; } catch (_) { modules = []; }
  const weapons = modules.filter((module) => isWeapon(positive(module.typeID)));
  const signature = weapons.map((module) => {
    const charge = loadedCharge(bot, id, module);
    return `${module.itemID}:${module.typeID}:${charge ? charge.typeID : 0}`;
  }).sort().join(",") + `|${modules.length}`;
  const cached = profiles.get(key);
  if (cached && cached.signature === signature && Date.now() - cached.at < CACHE_MS) return cached.profile;

  const ship = snapshotFor(bot, id);
  const attributes = (ship && ship.shipAttributes) || {};
  const lockRange = attr(attributes, "maxTargetRange", 76) || Number(entity && entity.maxTargetRange) || 0;
  const droneControlRange = attr(attributes, "droneControlDistance", 458) || 20_000;
  const stats = [];
  if (ship) {
    let cargo = null;
    for (const module of weapons) {
      // Docked or freshly fitted weapons may be empty: read the range with a
      // compatible charge from the cargo, as the bot loads one before a fight.
      let charge = loadedCharge(bot, id, module);
      if (!charge) {
        try {
          const store = deps.itemStore();
          cargo ||= store.listCharacterItems(positive(bot.characterID), { locationID: id, flagID: store.ITEM_FLAGS.CARGO_HOLD }) || [];
        } catch (_) { cargo = []; }
        charge = cargo.find((item) => {
          try { return fitting.isChargeCompatibleWithModule(positive(module.typeID), positive(item.typeID)) && !isBadCharge(module.itemID, positive(item.typeID)); } catch (_) { return false; }
        }) || null;
      }
      const result = weaponStats(bot, ship, module, charge);
      if (result && result.range > 0) stats.push({ moduleID: positive(module.itemID), typeID: positive(module.typeID), flagID: module.flagID, ...result });
    }
  }
  const weaponRange = stats.length ? Math.min(...stats.map((entry) => entry.range)) : 0;
  const weaponOptimal = stats.length ? Math.min(...stats.map((entry) => entry.reach)) : 0;
  const reach = weaponRange || droneControlRange * 0.85;
  const engageRange = Math.max(1_000, lockRange ? Math.min(lockRange * 0.9, reach) : reach);
  const result = Object.freeze({
    shipID: id,
    lockRange,
    droneControlRange,
    weaponRange,
    engageRange,
    weaponOptimal,
    // Orbit at the guns' optimal (inside lock range); drone boats sit back
    // at about half their control range.
    orbitRange: Math.round(weaponOptimal
      ? Math.max(1_000, Math.min(weaponOptimal * 0.95, lockRange ? lockRange * 0.9 : Infinity))
      : Math.min(engageRange * 0.6, 20_000)),
    weapons: Object.freeze(stats),
    hasTurrets: stats.some((entry) => !entry.missile),
    hasMissiles: stats.some((entry) => entry.missile),
  });
  const now = Date.now();
  profiles.set(key, { at: now, signature, profile: result });
  trimByAgeAndSize(profiles, CACHE_MS, now);
  return result;
}

// Charges in the cargo a weapon can load, with their reach and damage.
function ammoOptions(bot, shipID, module, ship = null, stacks = null) {
  const store = deps.itemStore();
  const fitting = deps.fitting();
  const snapshot = ship || snapshotFor(bot, shipID);
  if (!snapshot) return [];
  let cargo = [];
  try {
    cargo = store.listCharacterItems(positive(bot.characterID), { locationID: shipID, flagID: store.ITEM_FLAGS.CARGO_HOLD }) || [];
  } catch (_) { cargo = []; }
  const seen = new Set();
  const options = [];
  for (const charge of cargo) {
    const typeID = positive(charge && charge.typeID);
    if (stacks && typeID) {
      if (!stacks.has(typeID)) stacks.set(typeID, []);
      stacks.get(typeID).push(positive(charge.itemID));
    }
    if (!typeID || seen.has(typeID)) continue;
    let compatible = false;
    try { compatible = fitting.isChargeCompatibleWithModule(positive(module.typeID), typeID); } catch (_) { compatible = false; }
    if (!compatible) continue;
    seen.add(typeID);
    if (!stacks && isBadCharge(module.itemID, typeID)) continue;
    const stats = weaponStats(bot, snapshot, module, charge);
    if (stats && stats.reach > 0) options.push({ chargeItemID: positive(charge.itemID), chargeTypeID: typeID, range: stats.reach, dps: stats.dps });
  }
  return options;
}

// The best charge for a fight at `distance`: the most damage that still
// reaches, or the longest reach when nothing does.
function chooseCharge(options, distance) {
  if (!options.length) return null;
  const reaching = options.filter((option) => option.range >= distance);
  if (reaching.length) return reaching.sort((a, b) => b.dps - a.dps)[0];
  return [...options].sort((a, b) => b.range - a.range)[0];
}

// Swap charges so the guns reach `distance`. Returns the number of weapons
// told to reload. Missiles are left alone (their charge sets damage type,
// and every missile of a size flies about as far).
function pickAmmo(bot, attached, distance) {
  if (!bot || !attached || !attached.entity || !attached.session) return 0;
  const characterID = positive(bot.characterID);
  if (Date.now() - Number(lastSwap.get(characterID) || 0) < SWAP_EVERY_MS) return 0;
  const shipID = positive(attached.entity.itemID);
  // Empty guns first (a reload after the cargo ran dry, or a fresh fit).
  const refilled = loadEmptyWeapons(bot, attached.session, shipID, Math.max(1_000, Number(distance) || 15_000));
  if (refilled) {
    const now = Date.now();
    lastSwap.set(characterID, now);
    trimByAgeAndSize(lastSwap, SWAP_EVERY_MS, now);
    return refilled;
  }
  const current = profile(bot, shipID, attached.entity);
  if (!current || !current.hasTurrets) return 0;
  const ship = snapshotFor(bot, shipID);
  if (!ship) return 0;
  const want = Math.max(0, Number(distance) || 0);
  const modules = deps.fitting().getFittedModuleItems(characterID, shipID) || [];
  let swapped = 0;
  for (const weapon of current.weapons) {
    if (weapon.missile) continue;
    const module = modules.find((item) => positive(item.itemID) === weapon.moduleID);
    // A profile can preview cargo ammunition for an empty gun. That
    // preview must never turn a refused group load into a single-gun swap.
    if (!module || !loadedCharge(bot, shipID, module)) continue;
    const best = chooseCharge(ammoOptions(bot, shipID, module, ship), want);
    if (!best || best.chargeTypeID === weapon.chargeTypeID) continue;
    // Swap only for a real gain: it reaches when the loaded one does not,
    // or it hits clearly harder at this range.
    const loadedReaches = weapon.reach >= want;
    if (loadedReaches && best.dps < weapon.dps * 1.15) continue;
    if (!loadedReaches && best.range <= weapon.reach) continue;
    const waiting = checkLoads(bot);
    if (waiting.has(weapon.moduleID)) continue;
    try {
      // A range swap also expands to the whole bank, including siblings
      // that were just excluded from the empty-weapon pass.
      const bank = weaponBank(shipID, weapon.moduleID);
      if (bank.length > 1 && bank.some((id) => {
        if (id === weapon.moduleID) return false;
        const member = modules.find((item) => positive(item.itemID) === id);
        return !member || waiting.has(id) || !loadedCharge(bot, shipID, member);
      })) continue;
      requestLoad(bot, attached.session, shipID, [module], best);
      swapped += 1;
    } catch (_) { /* the next pass retries */ }
  }
  if (swapped) {
    const now = Date.now();
    lastSwap.set(characterID, now);
    trimByAgeAndSize(lastSwap, SWAP_EVERY_MS, now);
    profiles.delete(`${characterID}:${shipID}`);
  }
  return swapped;
}

// Load every gun and launcher that has nothing in it with the cargo charge
// best at middling range (or, for missiles, the one that hits hardest).
function loadEmptyWeapons(bot, session, shipID, distance = 15_000) {
  if (!bot || !session || !positive(shipID)) return 0;
  const characterID = positive(bot.characterID);
  const modules = (deps.fitting().getFittedModuleItems(characterID, positive(shipID)) || [])
    .filter((module) => isWeapon(positive(module.typeID)));
  let loaded = 0;
  const waiting = checkLoads(bot);
  const groups = new Map();
  for (const module of modules) {
    if (waiting.has(positive(module.itemID))) continue;
    try {
      if (deps.fitting().getLoadedChargeByFlag(characterID, positive(shipID), module.flagID)) continue;
    } catch (_) { continue; } // Unknown is not empty.
    const key = positive(module.typeID);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(module);
  }
  // Preserve the no-snapshot fast path for loaded and pending weapons.
  if (!groups.size) return 0;
  const ship = snapshotFor(bot, positive(shipID));
  if (!ship) return 0;
  // Let Dogma share the reserve in one call. Refresh the cargo between
  // weapon types, and apply charge failures to the affected gun only.
  for (const weapons of groups.values()) {
    const stacks = new Map();
    const options = ammoOptions(bot, positive(shipID), weapons[0], ship, stacks);
    const batches = new Map();
    for (const module of weapons) {
      const best = chooseCharge(options.filter((option) => !isBadCharge(module.itemID, option.chargeTypeID)), distance);
      if (!best) continue;
      if (!batches.has(best)) batches.set(best, []);
      batches.get(best).push(module);
    }
    for (const [best, batch] of batches) {
      try {
        loaded += requestLoad(bot, session, positive(shipID), batch, best, stacks.get(best.chargeTypeID));
      } catch (_) { /* tried again next time */ }
    }
  }
  if (loaded) profiles.delete(`${characterID}:${positive(shipID)}`);
  return loaded;
}

module.exports = {
  loadEmptyWeapons,
  ammoOptions,
  chooseCharge,
  pickAmmo,
  profile,
  _testing: { deps, profiles, lastSwap, weaponStats, loads, badCharges, checkLoads, reset() { profiles.clear(); lastSwap.clear(); loads.clear(); badCharges.clear(); } },
};
