"use strict";

// A miner under fire does what a player in a barge does:
//   - calls for help: corp chat and local (playerBotChatRuntime), the brain
//     hears of it, and the system's corp security is already told by the
//     damage hook (playerBotLocalDefenseAdapter.reportThreat),
//   - stops its lasers, pulls its mining drones in and puts its combat drones
//     on the attacker, locking it (playerBotFightBackRuntime.engage),
//   - and when its tank falls below FLEE_TANK (shield and armour left, or any
//     hull damage), aligns and warps off through normal navigation.
// An unarmed miner (no combat drones, no guns) calls for help and leaves.
// EVEJS_PLAYER_BOTS_MINER_DEFENSE=0 restores the old "retreat at once".

const FLEE_TANK = 0.4;
const CALL_EVERY_MS = 60_000;

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  space: lazy("./playerBotSpaceRuntime"),
  combat: lazy("./playerBotCombatRuntime"),
  fightBack: lazy("./playerBotFightBackRuntime"),
  chat: lazy("./playerBotChatRuntime"),
  brain: lazy("./playerBotBrainBridge"),
  itemStore: lazy("../inventory/itemStore"),
  fleet: lazy("./playerBotFleetCommandRuntime"),
};
const lastCall = new Map(); // characterID -> ms

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function enabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_MINER_DEFENSE || "1").trim() !== "0";
}

function fraction(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(1, number));
}

// Shield and armour left, averaged; any hull damage caps it below the
// flee line.
function tankLeft(entity) {
  const condition = (entity && entity.conditionState) || {};
  const shield = fraction(condition.shieldCharge, 1);
  const armor = 1 - fraction(condition.armorDamage, 0);
  const hull = 1 - fraction(condition.damage, 0);
  const tank = (shield + armor) / 2;
  return hull < 0.999 ? Math.min(tank, FLEE_TANK - 0.01) : tank;
}

// Combat drones (in space or in the bay) or a gun or launcher.
function armed(bot, attached) {
  try {
    const shipID = positive(attached.entity.itemID);
    const items = deps.itemStore().listCharacterItems(bot.characterID, { locationID: shipID });
    const bayFlag = Number(deps.itemStore().ITEM_FLAGS.DRONE_BAY);
    const combat = deps.combat();
    const drones = items.filter((item) => Number(item.flagID) === bayFlag && combat.isCombatDroneType(item.typeID)).length +
      combat.getControlledCombatDrones(attached.scene, shipID).length;
    let weapons = 0;
    try { weapons = deps.fleet()._combatKit.weaponModules(items).length; } catch (_) { weapons = 0; }
    return drones + weapons > 0;
  } catch (_) {
    return false;
  }
}

function attackerName(attacker) {
  return String(attacker && (attacker.session && attacker.session.characterName || attacker.itemName || attacker.name) || "a hostile").slice(0, 80);
}

function callForHelp(bot, attacker, scene, operation, now = Date.now()) {
  const id = positive(bot.characterID);
  if (now - Number(lastCall.get(id) || 0) < CALL_EVERY_MS) return false;
  lastCall.set(id, now);
  if (lastCall.size > 4_096) for (const [key, at] of lastCall) if (now - at > CALL_EVERY_MS * 4) lastCall.delete(key);
  const attackerCharacterID = positive(attacker && attacker.session && (attacker.session.characterID || attacker.session.charid));
  try {
    deps.chat().onAttacked(bot, { attackerCharacterID, attackerName: attackerName(attacker), systemID: positive(scene && scene.systemID), operationKind: "mine" })
      .catch(() => {});
  } catch (_) { /* chat never blocks the fight */ }
  try {
    deps.brain().noteEvent("attacked", { characterID: id, attackerCharacterID, systemID: positive(scene && scene.systemID),
      attackerName: attackerName(attacker), job: operation ? operation.kind : "mine" });
  } catch (_) { /* optional */ }
  return true;
}

function guarded(bot, details = {}) {
  try {
    if (deps.fleet().liveGuardFor(positive(bot && bot.characterID))) return true;
    const escortID = positive(details && details.escortCharacterID);
    if (!escortID) return false;
    const characters = require("../character/characterState");
    const here = characters.getCharacterRecord(positive(bot.characterID)) || {};
    const escort = characters.getCharacterRecord(escortID) || {};
    return positive(escort.solarSystemID) === positive(here.solarSystemID) &&
      !positive(escort.stationID || escort.structureID) && positive(escort.shipTypeID) !== 670;
  } catch (_) { return false; }
}

// The tank fraction at which this pilot turns and leaves. Careful miners
// leave earlier, bold ones hold longer; respond() and the mining operation
// share this so the two never disagree about fleeing.
function fleeThreshold(characterID) {
  try { return FLEE_TANK * (1.4 - 0.8 * require("./playerBotLifeRuntime").traits(characterID).risk); }
  catch (_) { return FLEE_TANK; }
}

// The first hit: decide to fight or leave, and say so. Returns the action
// recorded on the mining operation ("defend" or "retreat").
function respond(bot, attacker, scene, operation, operationRuntime, details = {}) {
  const attackerEntityID = positive(attacker && attacker.itemID);
  // An escort or fleet guard out in the system answers without being asked;
  // a miner on its own calls for help.
  if (!guarded(bot, details)) callForHelp(bot, attacker, scene, operation);
  let attached = null;
  try { attached = deps.space().getActorSpace(bot); } catch (_) { attached = null; }
  // Rats get the drones; a pilot (a person or another bot) is not fought:
  // the miner warps off, as a player in a barge would.
  const byPilot = Boolean(attacker && (attacker.session || positive(attacker.pilotCharacterID)));
  const fleeAt = fleeThreshold(bot.characterID);
  const fight = Boolean(!byPilot && attached && attached.entity && tankLeft(attached.entity) >= fleeAt && armed(bot, attached));
  const action = fight ? "defend" : "retreat";
  // Hits keep coming every few seconds: record a new attacker or a change of
  // plan once, not every hit.
  const current = operation && operation.incomingThreat;
  if (!current || Number(current.attackerEntityID) !== attackerEntityID || current.action !== action) {
    operationRuntime.setMiningIncomingThreat(bot.characterID, attackerEntityID, { ...details, attackerName: attackerName(attacker), action });
  }
  if (fight) engage(bot, attackerEntityID);
  return action;
}

function engage(bot, attackerEntityID) {
  try { return deps.fightBack().engage(bot, attackerEntityID, { force: true }); } catch (_) { return { engaged: false }; }
}

const DRONE_RECALL_WAIT_MS = 45_000;

// Whether to keep waiting on grid for combat drones to dock after a fight.
// Only while drones are still out and the wait window has not expired;
// sorting this into a pure check keeps the mining loop's wait resumable
// across polls without holding the ship hostage to a stuck drone.
function shouldWaitForDroneRecall(startedAtMs, nowMs, stillOut, timeoutMs = DRONE_RECALL_WAIT_MS) {
  const started = Number(startedAtMs) || 0;
  return stillOut > 0 && started > 0 && Number.isFinite(nowMs) && nowMs - started < timeoutMs;
}

// Combat drones home before mining drones go back out.
function recallCombatDrones(bot) {
  try {
    const attached = deps.space().getActorSpace(bot);
    const drones = deps.combat().getControlledCombatDrones(attached.scene, attached.entity.itemID);
    if (drones.length) require("../drone/droneRuntime").commandReturnBay(attached.session, drones.map((drone) => Number(drone.itemID)));
    return drones.length;
  } catch (_) {
    return 0;
  }
}

module.exports = { FLEE_TANK, DRONE_RECALL_WAIT_MS, enabled, tankLeft, fleeThreshold, armed, respond, engage, recallCombatDrones, shouldWaitForDroneRecall, callForHelp, guarded, _testing: { lastCall, deps } };
