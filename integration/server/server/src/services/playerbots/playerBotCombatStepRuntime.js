"use strict";

// One combat step for every fight a bot is in (fight back, intruders, hunts,
// anomalies, patrols, local defense, fleet attacks). The fit decides the role:
//
//   logistics  remote repairs: repairs the most hurt friendly on grid
//   tackle     scrambler/disruptor/web: holds the target, orbits close
//   sniper     guns that reach 30 km or more: sits at the guns' optimal
//   kiter      falloff guns or missiles with a microwarpdrive: sits at optimal
//              plus half falloff (missiles: most of their flight) and stays fast
//   drone      no guns: sits at about half its drone control range
//   brawler    everything else: orbits at the guns' optimal
//
// Each step: lock, load the ammo that reaches, fire guns and launchers,
// launch and send drones, run tackle and propulsion modules, move for the
// role. A fight between two bots no player can see (no player within 3
// jumps) is decided from damage and tank instead, with a real kill at the end.
// The older drone-only routines stay as the fallback: they only act when this
// step could not.

const STEP_EVERY_MS = 4_000;
const ROLE_CACHE_MS = 60_000;
const TACKLE_SCRAM_ORBIT = 7_500;
const TACKLE_POINT_ORBIT = 18_000;
const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  space: lazy("./playerBotSpaceRuntime"),
  spaceRuntime: lazy("../../space/runtime"),
  ranges: lazy("./playerBotCombatRangeRuntime"),
  fleet: lazy("./playerBotFleetCommandRuntime"),
  combat: lazy("./playerBotCombatRuntime"),
  drones: lazy("../drone/droneRuntime"),
  fitting: lazy("../fitting/liveFittingState"),
  itemStore: lazy("../inventory/itemStore"),
  registry: lazy("../inventory/itemTypeRegistry"),
  bots: lazy("./playerBotRuntime"),
  fidelity: lazy("./playerBotFidelityRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  fit: lazy("./playerBotCombatFitRuntime"),
};

const lastStep = new Map(); // `${botID}:${targetID}` -> ms
const stayMemory = new Map(); // botID -> policy memory
const LOADED_STEP_MS = 15_000; // a bot nobody watches steps slower when the server is busy
let shipService = null;

// Movement, as the engagement runtime does it: follow while the target is
// clearly beyond the orbit (1.5x), orbit once clearly inside (1.2x), keep the
// current order in between, and never resend an order the ship already flies
// (a resend right after the call is throttled; the ship's mode updates a
// moment later). Distances are hull to hull (state.distanceTo).
function maneuver(bot, attached, targetID, meters, distance) {
  const { scene, entity, session } = attached;
  if (!Number.isFinite(distance) || scene.hasQueuedMovementChange?.(entity)) return null;
  const orbit = Math.max(1_000, Math.trunc(meters));
  const mode = distance > orbit * 1.5 ? "FOLLOW" : distance <= orbit * 1.2 ? "ORBIT" : null;
  if (!mode) return null;
  const current = mode === "FOLLOW" ? entity.followRange : entity.orbitDistance;
  if (entity.mode === mode && Number(entity.targetEntityID) === targetID && Math.abs(Number(current) - orbit) <= 1) return null;
  try {
    if (mode === "FOLLOW") {
      deps.space().approach(bot, targetID, orbit);
    } else {
      if (!shipService) shipService = new (require("../ship/beyonceService"))();
      shipService.Handle_CmdOrbit([targetID, orbit], session);
    }
  } catch (error) {
    if (![error && error.message, error && error.code, error && error.msg].includes("ThrottleGeneric")) return null;
  }
  return mode;
}

// Weapons cycling on an old target are told to stop; the next step fires
// them at the new one.
function retargetWeapons(bot, attached, modules, targetID) {
  const active = attached.entity.activeModuleEffects instanceof Map ? attached.entity.activeModuleEffects : new Map();
  const fitting = deps.fitting();
  let stopped = 0;
  for (const item of modules) {
    const effect = active.get(Number(item.itemID));
    if (!effect || !Number(effect.targetID) || Number(effect.targetID) === targetID) continue;
    if (!(fitting.typeHasEffectName(positive(item.typeID), "turretFitted") || fitting.typeHasEffectName(positive(item.typeID), "launcherFitted"))) continue;
    try {
      if (!dogma) dogma = new (require("../dogma/dogmaService"))();
      dogma.Handle_Deactivate([Number(item.itemID), effect.effectName || activationEffect(item.typeID)], attached.session);
      stopped += 1;
    } catch (_) { /* stops at the end of its cycle anyway */ }
  }
  return stopped;
}

// Out of ammunition: nothing loaded, nothing in the hold for the guns, no
// drones. Reloading (a charge in the hold) is only a pause.
function isDry(bot, attached, profile, modules) {
  if (!profile || !profile.weapons.length && !modules.length) return false;
  const weapons = modules.filter((item) => deps.fitting().typeHasEffectName(positive(item.typeID), "turretFitted") ||
    deps.fitting().typeHasEffectName(positive(item.typeID), "launcherFitted"));
  if (!weapons.length) return false;
  const loaded = weapons.some((item) => {
    try { return Boolean(deps.fitting().getLoadedChargeByFlag(positive(bot.characterID), positive(attached.entity.itemID), item.flagID)); } catch (_) { return true; }
  });
  if (loaded) return false;
  const inHold = weapons.some((item) => deps.ranges().ammoOptions(bot, positive(attached.entity.itemID), item).length > 0);
  if (inHold) return false;
  return deps.combat().getControlledDrones(attached.scene, attached.entity.itemID).length === 0;
}

// One rule for staying, whether the bot started the fight or was shot at:
// the engagement policy (tank under 35% for 3 s or under 20%, hull damage,
// capacitor) with guns counting as weapons.
function stayVerdict(bot, attached) {
  try {
    const state = deps.space().getSpaceState(bot);
    const fit = deps.fit().buildCombatFitSnapshot(bot, attached.entity).fit || {};
    const tankLayer = Number(fit.armorHP) > Number(fit.shieldCapacity) * 1.2 ? "armor" : "shield";
    const drones = deps.combat().getControlledDrones(attached.scene, attached.entity.itemID);
    const id = positive(bot.characterID);
    const verdict = require("./playerBotEngagementPolicy").decide({ state, fit, tankLayer, engaged: true, deployed: drones.length },
      stayMemory.get(id), Date.now());
    stayMemory.set(id, verdict.memory);
    if (stayMemory.size > 10_000) stayMemory.delete(stayMemory.keys().next().value);
    return verdict;
  } catch (_) { return { action: "continue" }; }
}

function busyServer(scene) {
  try {
    const human = require("./playerBotUnobservedScenePolicy").sceneHasHumanPilot(scene);
    if (human) return false;
    return require("./playerBotLoadController").getPlayerBotLoadController().shouldPauseLowPriorityWork() === true;
  } catch (_) { return false; }
}
const roles = new Map(); // `${botID}:${shipID}` -> { at, signature, role }
const oosFights = new Map(); // `${low}:${high}` -> { endsAt, winner, loser }
let dogma = null;

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function typeName(typeID) {
  return String((deps.registry().resolveItemByTypeID(positive(typeID)) || {}).name || "");
}

function fittedModules(bot, shipID) {
  try { return deps.fitting().getFittedModuleItems(positive(bot.characterID), positive(shipID)) || []; } catch (_) { return []; }
}

function classify(modules, profile) {
  const names = modules.map((item) => typeName(item.typeID));
  const has = (pattern) => names.some((name) => pattern.test(name));
  if (has(/Remote (Armor Repairer|Shield Booster)/)) return "logistics";
  const weapons = profile ? profile.weapons : [];
  if (has(/Warp Scrambler|Warp Disruptor|Stasis Webifier/) && (!weapons.length || (profile.weaponOptimal || 0) < 15_000)) return "tackle";
  if (!weapons.length) {
    // No range could be read (no charges anywhere): judge by the module names.
    if (!has(/Launcher|Blaster|Railgun|Rail Gun|AutoCannon|Autocannon|Artillery|Pulse Laser|Beam Laser|Disintegrator|Entropic/)) return "drone";
    return has(/Microwarpdrive|MicroWarpdrive/) ? "kiter" : "brawler";
  }
  if ((profile.weaponOptimal || 0) >= 30_000) return "sniper";
  const falloffGuns = weapons.some((weapon) => !weapon.missile && weapon.falloff > weapon.optimal);
  if (has(/Microwarpdrive|MicroWarpdrive/) && (profile.hasMissiles || falloffGuns)) return "kiter";
  return "brawler";
}

function roleOf(bot, shipID, profile) {
  const key = `${positive(bot.characterID)}:${positive(shipID)}`;
  const modules = fittedModules(bot, shipID);
  const signature = modules.map((item) => item.typeID).sort().join(",");
  const cached = roles.get(key);
  if (cached && cached.signature === signature && Date.now() - cached.at < ROLE_CACHE_MS) return cached.role;
  const role = classify(modules, profile);
  roles.set(key, { at: Date.now(), signature, role });
  if (roles.size > 10_000) roles.delete(roles.keys().next().value);
  return role;
}

// Where to sit for the role.
function orbitFor(role, profile, modules) {
  if (!profile) return 9_000;
  const lockCap = profile.lockRange ? profile.lockRange * 0.9 : Infinity;
  if (role === "tackle") {
    const scram = modules.some((item) => /Warp Scrambler/.test(typeName(item.typeID)));
    return scram ? TACKLE_SCRAM_ORBIT : Math.min(TACKLE_POINT_ORBIT, lockCap);
  }
  if (role === "kiter") return Math.max(1_000, Math.min(lockCap, profile.weaponRange || profile.orbitRange));
  return Math.max(1_000, profile.orbitRange || 9_000);
}

function activationEffect(typeID) {
  try {
    const record = require("../../space/runtime/moduleActivationEffectRecord").resolveDefaultActivationEffect(positive(typeID));
    return String(record && record.name || "");
  } catch (_) { return ""; }
}

function activate(attached, item, targetID = null) {
  const active = attached.entity.activeModuleEffects instanceof Map ? attached.entity.activeModuleEffects : new Map();
  if (active.get(Number(item.itemID))) return true;
  const effect = activationEffect(item.typeID);
  if (!effect) return false;
  try {
    if (!dogma) dogma = new (require("../dogma/dogmaService"))();
    dogma.Handle_Activate([Number(item.itemID), effect, targetID, null], attached.session);
    return true;
  } catch (_) { return false; }
}

// Tackle and propulsion: points and webs on the target inside their range,
// the prop module when the role moves fast or the target is far.
function runModules(attached, modules, role, targetID, distance, orbit) {
  const fitting = deps.fitting();
  for (const item of modules) {
    const name = typeName(item.typeID);
    if (/Warp Scrambler|Warp Disruptor|Stasis Webifier/.test(name)) {
      const reach = Number(fitting.getTypeAttributeValue(positive(item.typeID), "maxRange")) || 0;
      if (Number.isFinite(distance) && reach > 0 && distance <= reach) activate(attached, item, targetID);
    } else if (/Afterburner|Microwarpdrive|MicroWarpdrive/.test(name)) {
      if (role === "kiter" || role === "tackle" || (Number.isFinite(distance) && distance > orbit * 1.4)) activate(attached, item, null);
    }
  }
}

// Logistics: lock and repair the most hurt friendly (same corporation or
// fleet) on grid, orbiting it inside repair range.
function repairStep(bot, attached, modules) {
  const scene = attached.scene;
  const corporationID = positive(bot.corporationID);
  let fleetID = 0;
  try { fleetID = positive((require("../fleets/fleetRuntime").getFleetForCharacter(positive(bot.characterID)) || {}).fleetID); } catch (_) { fleetID = 0; }
  const reps = modules.filter((item) => /Remote (Armor Repairer|Shield Booster)/.test(typeName(item.typeID)));
  if (!reps.length || !scene || typeof scene.getShipEntities !== "function" && !scene.dynamicEntities) return 0;
  const reach = Math.max(1_000, ...reps.map((item) => Number(deps.fitting().getTypeAttributeValue(positive(item.typeID), "maxRange")) || 0));
  const ships = typeof scene.getShipEntities === "function" ? scene.getShipEntities() : [...scene.dynamicEntities.values()];
  let best = null;
  let worst = 1;
  for (const ship of ships) {
    if (!ship || String(ship.kind || "").toLowerCase() !== "ship" || positive(ship.itemID) === positive(attached.entity.itemID) || !ship.session) continue;
    const friendly = positive(ship.session.corporationID || ship.session.corpid) === corporationID ||
      (fleetID && positive(ship.session.fleetid || ship.session.fleetID) === fleetID);
    if (!friendly) continue;
    const state = ship.conditionState || {};
    const health = Math.min(Number(state.shieldCharge ?? 1), 1 - Number(state.armorDamage || 0));
    if (health < worst) { worst = health; best = ship; }
  }
  if (!best || worst > 0.85) return 0;
  const targetID = positive(best.itemID);
  try { deps.space().lockTarget(bot, targetID); } catch (_) { /* locking */ }
  let repaired = 0;
  for (const item of reps) if (activate(attached, item, targetID)) repaired += 1;
  let distance = null;
  try { distance = deps.space().getSpaceState(bot).distanceTo(targetID); } catch (_) { distance = null; }
  maneuver(bot, attached, targetID, Math.max(1_000, reach * 0.7), distance);
  return repaired;
}

// ------------------------------------------------- out of sight: the math
// A fight between bots with no player within 3 jumps runs as 10-second damage
// rounds instead of live steps: each bot's damage per second (guns, missiles,
// drones) times the round goes onto its target through the game's own damage
// path (resists, destruction, wreck, killmail). Friendly logistics on grid
// soak part of it. Because the damage is real, a player who arrives finds the
// survivors carrying what they took, and a finished fight keeps its kill.
const OOS_ROUND_MS = 10_000;
const lastRound = new Map(); // `${botID}:${targetID}` -> ms

function dpsOf(bot, attached) {
  const profile = deps.ranges().profile(bot, attached.entity.itemID, attached.entity) || { weapons: [] };
  return profile.weapons.reduce((sum, weapon) => sum + (Number(weapon.dps) || 0), 0) +
    deps.combat().getControlledDrones(attached.scene, attached.entity.itemID).length * 25;
}

function logiOnGrid(scene, corporationID) {
  let count = 0;
  for (const ship of scene.dynamicEntities ? scene.dynamicEntities.values() : []) {
    if (!ship || String(ship.kind || "").toLowerCase() !== "ship" || !ship.session) continue;
    if (positive(ship.session.corporationID || ship.session.corpid) !== corporationID) continue;
    const groupID = positive((deps.registry().resolveItemByTypeID(positive(ship.typeID)) || {}).groupID);
    if (LOGI_GROUPS.has(groupID)) count += 1;
  }
  return count;
}

function outOfSight(bot, attached, target) {
  const session = target.session;
  const targetIsBot = Boolean(session && session._playerBotActor === true);
  if (!targetIsBot) return false; // a player in the fight means it is live
  const systemID = positive(attached.scene && attached.scene.systemID);
  let simulate = false;
  try { simulate = deps.fidelity().shouldSimulate(systemID, { characterID: positive(bot.characterID) }); } catch (_) { simulate = false; }
  if (!simulate) return false;
  const key = `${positive(bot.characterID)}:${positive(target.itemID)}`;
  const now = Date.now();
  const last = Number(lastRound.get(key) || 0);
  if (last && now - last < OOS_ROUND_MS) return true;
  lastRound.set(key, now);
  if (lastRound.size > 20_000) lastRound.clear();
  if (!last) return true; // the first round starts the clock
  const seconds = Math.min(30, (now - last) / 1000);
  const soak = 1 + Math.min(1, 0.25 * logiOnGrid(attached.scene, positive(session.corporationID || session.corpid)));
  const damage = dpsOf(bot, attached) * seconds / soak;
  if (damage <= 0) return true;
  try {
    require("../../space/runtime/targetDamageApplication").applyWeaponDamageToTarget(attached.scene, attached.entity, target,
      { em: damage * 0.25, thermal: damage * 0.25, kinetic: damage * 0.25, explosive: damage * 0.25 }, now);
  } catch (_) { /* the next round */ }
  return true;
}

// Damage on its way to each target, so a gang can stop piling onto a ship
// that is already going to die.
const incoming = new Map(); // targetID -> Map(botID -> { dps, until })
function noteIncoming(targetID, botID, dps) {
  if (!incoming.has(targetID)) incoming.set(targetID, new Map());
  incoming.get(targetID).set(botID, { dps, until: Date.now() + 10_000 });
  if (incoming.size > 5_000) incoming.delete(incoming.keys().next().value);
}

function incomingDps(targetID, exceptBotID = 0) {
  const entries = incoming.get(positive(targetID));
  if (!entries) return 0;
  let total = 0;
  for (const [botID, entry] of entries) {
    if (entry.until < Date.now()) { entries.delete(botID); continue; }
    if (botID !== exceptBotID) total += entry.dps;
  }
  return total;
}

// A target is doomed when the damage already heading at it over the next
// 6 seconds is at least 120% of what it has left.
function isDoomed(scene, target, exceptBotID = 0) {
  if (!target) return false;
  let ehp = 0;
  try { ehp = Number(deps.combat().estimateEffectiveHitPoints(positive(target.typeID), target)) || 0; } catch (_) { ehp = 0; }
  return ehp > 0 && incomingDps(positive(target.itemID), exceptBotID) * 6 >= ehp * 1.2;
}

// Missiles: fire only if the target will still be in reach when the volley
// gets there (radial speed times flight time added to the distance).
function missileWillReach(attached, target, profile, distance) {
  const missiles = (profile && profile.weapons || []).filter((weapon) => weapon.missile);
  if (!missiles.length || !Number.isFinite(distance)) return true;
  const reach = Math.min(...missiles.map((weapon) => weapon.range));
  const a = attached.entity.position || {};
  const b = target.position || {};
  const va = attached.entity.velocity || {};
  const vb = target.velocity || {};
  const dx = (b.x || 0) - (a.x || 0), dy = (b.y || 0) - (a.y || 0), dz = (b.z || 0) - (a.z || 0);
  const span = Math.hypot(dx, dy, dz) || 1;
  const closing = ((vb.x || 0) - (va.x || 0)) * dx / span + ((vb.y || 0) - (va.y || 0)) * dy / span + ((vb.z || 0) - (va.z || 0)) * dz / span;
  const speed = Math.max(1, reach / 0.9 / Math.max(1, Math.min(...missiles.map((weapon) => Number(weapon.flightSeconds) || 10))));
  const flight = distance / speed;
  return distance + Math.max(0, closing) * flight <= reach;
}

// Fast steps (2 s) only where a player can see, for at most 12 bots at once,
// and only while the server is not overloaded.
const FAST_STEP_MS = 2_000;
const FAST_SLOTS = Math.max(1, Number(process.env.EVEJS_PLAYER_BOTS_ENGAGEMENT_FAST_SLOTS) || 12);
const fastSlots = new Map(); // botID -> last ms
function stepInterval(bot, scene) {
  const id = positive(bot.characterID);
  for (const [other, at] of fastSlots) if (Date.now() - at > 10_000) fastSlots.delete(other);
  let human = false;
  try { human = require("./playerBotUnobservedScenePolicy").sceneHasHumanPilot(scene) === true; } catch (_) { human = false; }
  if (human && !busyServer(scene) && (fastSlots.has(id) || fastSlots.size < FAST_SLOTS)) {
    fastSlots.set(id, Date.now());
    return FAST_STEP_MS;
  }
  fastSlots.delete(id);
  return busyServer(scene) ? LOADED_STEP_MS : STEP_EVERY_MS;
}

// ---------------------------------------------------------------- the step

// Returns { handled, role } — handled false means the caller's own (drone)
// routine should act.
function step(bot, targetEntityID, options = {}) {
  const targetID = positive(targetEntityID);
  if (!bot || !targetID) return { handled: false };
  const key = `${bot.characterID}:${targetID}`;
  let attached;
  try { attached = deps.space().getActorSpace(bot); } catch (_) { return { handled: false }; }
  if (!attached || !attached.entity || !attached.session || !attached.scene) return { handled: false };
  const every = stepInterval(bot, attached.scene);
  if (!options.force && Date.now() - Number(lastStep.get(key) || 0) < every) {
    let tacticalAiOn = false;
    try { tacticalAiOn = require("./playerBotFitDoctrines").isEnabled() === true; } catch (_) { tacticalAiOn = false; }
    if (tacticalAiOn) return { handled: false, throttled: true };
    return { handled: true, throttled: true };
  }
  lastStep.set(key, Date.now());
  if (lastStep.size > 20_000) lastStep.clear();
  const target = attached.scene.getEntityByID(targetID);
  if (!target) return { handled: false };
  try {
    if (outOfSight(bot, attached, target)) return { handled: true, outOfSight: true };
    let profile = deps.ranges().profile(bot, attached.entity.itemID, attached.entity);
    const modules = fittedModules(bot, attached.entity.itemID);
    const role = roleOf(bot, attached.entity.itemID, profile);
    const verdict = stayVerdict(bot, attached);
    if (verdict.action !== "continue") {
      try { deps.operations().requestThreatRetreat(positive(bot.characterID), targetID, `combat: ${verdict.reason}`); } catch (_) { /* no job to retreat */ }
      return { handled: true, role, withdraw: verdict.reason };
    }
    if (isDry(bot, attached, profile, modules)) {
      try { deps.operations().requestThreatRetreat(positive(bot.characterID), targetID, "combat: out of ammunition"); } catch (_) { /* no job */ }
      return { handled: true, role, withdraw: "out-of-ammunition" };
    }
    retargetWeapons(bot, attached, modules, targetID);
    if (role === "logistics" && repairStep(bot, attached, modules) > 0) return { handled: true, role };
    let distance = null;
    try { distance = deps.space().getSpaceState(bot).distanceTo(targetID); } catch (_) { distance = null; }
    if (!Number.isFinite(distance) || !profile || !profile.lockRange || distance <= profile.lockRange) {
      try { deps.space().lockTarget(bot, targetID); } catch (_) { /* locking */ }
    }
    // With the tactical AI on, firing goes through it (fleet kit fireWeapons)
    // and it picks charges by range and damage type; picking here too would
    // swap charges back and forth.
    let tacticalAi = false;
    try { tacticalAi = require("./playerBotFitDoctrines").isEnabled() === true; } catch (_) { tacticalAi = false; }
    if (profile && profile.weapons.length && !tacticalAi) {
      try {
        if (deps.ranges().pickAmmo(bot, attached, Number.isFinite(distance) ? distance : 0)) {
          profile = deps.ranges().profile(bot, attached.entity.itemID, attached.entity) || profile;
        }
      } catch (_) { /* keeps the loaded charge */ }
    }
    // Beyond 150 km: bring the drones home first, then warp after the target
    // (an emergency retreat leaves them; that is the retreat's call).
    if (Number.isFinite(distance) && distance > 150_000) {
      const out = deps.combat().getControlledDrones(attached.scene, attached.entity.itemID);
      if (out.length) {
        try { deps.drones().commandReturnBay(attached.session, out.map((drone) => Number(drone.itemID))); } catch (_) { /* retried */ }
        return { handled: true, role, pursuit: "recalling-drones" };
      }
      try { deps.space().warp(bot, targetID); } catch (_) { /* retried */ }
      return { handled: true, role, pursuit: "warping" };
    }
    const orbit = orbitFor(role, profile, modules);
    runModules(attached, modules, role, targetID, distance, orbit);
    let fired = 0;
    const onlyMissiles = profile && profile.weapons.length && profile.weapons.every((weapon) => weapon.missile);
    if (!onlyMissiles || missileWillReach(attached, target, profile, distance)) {
      const combatMode = options.mode || (target && target.session ? "war" : "security");
      try { fired = deps.fleet()._combatKit.fireWeapons(bot, attached, targetID, combatMode); } catch (_) { fired = 0; }
    }
    if (fired && profile) noteIncoming(targetID, positive(bot.characterID), profile.weapons.reduce((sum, weapon) => sum + (Number(weapon.dps) || 0), 0));
    let drones = deps.combat().getControlledCombatDrones(attached.scene, attached.entity.itemID);
    const controlRange = (profile && profile.droneControlRange) || 20_000;
    if (!drones.length && (!Number.isFinite(distance) || distance <= controlRange)) {
      try {
        const launched = deps.combat().launchDrones(bot, attached.session, attached.scene, attached.entity.itemID);
        if (launched && launched.success) drones = launched.drones || [];
      } catch (_) { /* bay empty */ }
    }
    const idle = drones.filter((drone) => positive(drone.targetID) !== targetID);
    if (idle.length) {
      try { deps.drones().commandEngage(attached.session, idle.map((drone) => Number(drone.itemID)), targetID); } catch (_) { /* retried */ }
    }
    const movement = maneuver(bot, attached, targetID, orbit, distance);
    return { handled: fired > 0 || drones.length > 0 || role === "tackle", role, orbit, movement, fired, drones: drones.length };
  } catch (_) {
    return { handled: false };
  }
}

// Target order for a group of hostiles: logistics first, then tackle, then
// the rest, nearest first within each.
const LOGI_GROUPS = new Set([832, 1527]);
const TACKLE_GROUPS = new Set([831, 541, 894, 324, 25, 893]);
function priority(entity) {
  const groupID = positive((deps.registry().resolveItemByTypeID(positive(entity && entity.typeID)) || {}).groupID);
  return LOGI_GROUPS.has(groupID) ? 0 : TACKLE_GROUPS.has(groupID) ? 1 : 2;
}

function prioritize(entities, distanceOf = () => 0) {
  return [...entities].sort((a, b) => priority(a) - priority(b) || distanceOf(a) - distanceOf(b));
}

module.exports = {
  prioritize,
  roleOf,
  step,
  incomingDps,
  isDoomed,
  maneuver,
  _testing: { missileWillReach, stepInterval, fastSlots, incoming, classify, orbitFor, priority, deps, oosFights, isDry, maneuver, reset() { lastStep.clear(); roles.clear(); oosFights.clear(); stayMemory.clear(); } },
};
