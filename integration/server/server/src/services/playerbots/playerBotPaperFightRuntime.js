"use strict";

// Bot corporations at war that roam the same system where no player can see
// fight on paper: each pilot's DPS from its fit (weapons and drones as the
// combat range profile reads them) against each enemy's hit points (shield,
// armour, hull), in 10-second rounds, both sides focusing their first live
// target, until one side is gone or pulls out (a third of its strength lost,
// or outgunned two to one). Pilots that lose a ship go home. Losses are reported as real ones: a killmail naming the enemy pilot
// (grudges, chat and the war economy see it), and the loser pays for the
// replacement that stays in its hangar. A pair of corporations fights at
// most once per system every FIGHT_COOLDOWN_MS.

const ROUND_SECONDS = 10;
const MAX_ROUNDS = 60;
const FIGHT_COOLDOWN_MS = 30 * 60_000;
const WAR_MODES = new Set(["war", "nullsec-conflict"]);

const lazy = (file) => { let cached; return () => (cached ||= require(file)); };
const deps = {
  director: lazy("./playerBotDirectorRuntime"),
  bots: lazy("./playerBotRuntime"),
  grievance: lazy("./playerBotGrievanceRuntime"),
  ranges: lazy("./playerBotCombatRangeRuntime"),
  fittingRuntime: lazy("../../_secondary/fitting/fittingRuntime"),
  characters: lazy("../character/characterState"),
  sim: lazy("./playerBotSimJobRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
};
const fought = new Map(); // "systemID:corpA:corpB" -> at
function pruneFought(now = Date.now()) {
  if (fought.size <= 5_000) return;
  for (const [key, at] of fought) {
    if (now - at > FIGHT_COOLDOWN_MS) fought.delete(key);
  }
  while (fought.size > 5_000) fought.delete(fought.keys().next().value);
}

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

// What one pilot brings: DPS and hit points of its current ship.
function strength(bot) {
  const chars = deps.characters();
  const readChar = chars.peekCharacterRecord || chars.readSharedCharacterRecord || chars.getCharacterRecord;
  const record = (typeof readChar === "function" ? readChar(positive(bot.characterID)) : null) || {};
  const shipID = positive(record.shipID);
  let dps = 0;
  let hp = 0;
  try {
    const profile = deps.ranges().profile(bot, shipID) || {};
    dps = (profile.weapons || []).reduce((sum, weapon) => sum + (Number(weapon.dps) || 0), 0);
  } catch (_) { dps = 0; }
  if (shipID) {
    try {
      const store = require("../inventory/itemStore");
      const fitting = require("../fitting/liveFittingState");
      const drones = store.listCharacterItems(positive(bot.characterID), { locationID: shipID, flagID: store.ITEM_FLAGS.DRONE_BAY }) || [];
      let droneUnits = 0;
      let weightedDps = 0;
      for (const d of drones) {
        const units = Math.max(1, Number(d.stacksize ?? d.quantity) || 1);
        const dmg = (Number(fitting.getTypeAttributeValue(positive(d.typeID), "emDamage")) || 0) +
          (Number(fitting.getTypeAttributeValue(positive(d.typeID), "thermalDamage")) || 0) +
          (Number(fitting.getTypeAttributeValue(positive(d.typeID), "kineticDamage")) || 0) +
          (Number(fitting.getTypeAttributeValue(positive(d.typeID), "explosiveDamage")) || 0);
        const mult = Number(fitting.getTypeAttributeValue(positive(d.typeID), "damageMultiplier")) || 1;
        const speedMs = Math.max(1_000, Number(fitting.getTypeAttributeValue(positive(d.typeID), "speed")) || 4_000);
        if (dmg > 0) {
          const capped = Math.min(units, 5);
          weightedDps += (dmg * mult / (speedMs / 1000)) * capped;
          droneUnits += capped;
        }
      }
      if (droneUnits > 0) dps += (weightedDps / droneUnits) * Math.min(5, droneUnits);
    } catch (_) {}
  }
  try {
    const snapshot = deps.fittingRuntime().getShipFittingSnapshot(positive(bot.characterID), shipID, { assumeActiveShipModules: true, reason: "playerbot.paper-fight" }) || {};
    const attributes = snapshot.shipAttributes || {};
    hp = (Number(attributes[263]) || 0) + (Number(attributes[265]) || 0) + (Number(attributes[9]) || 0);
  } catch (_) { hp = 0; }
  return { bot, dps: Math.max(0, dps), hp: Math.max(1, hp || 1_000), shipTypeID: positive(record.shipTypeID), alive: true };
}

// A side pulls out once it has lost a third of its strength (DPS and hit
// points alike), or after the first exchange when the enemy brings more than
// twice its strength. Strength = DPS × hit points.
const RETREAT_SHARE = 2 / 3;
const OUTGUNNED = 2;

function power(pilots) {
  const alive = pilots.filter((pilot) => pilot.alive);
  return alive.reduce((sum, pilot) => sum + pilot.dps, 0) * alive.reduce((sum, pilot) => sum + Math.max(0, pilot.hp), 0);
}

function share(pilots) {
  const alive = pilots.filter((pilot) => pilot.alive);
  const dps = pilots.reduce((sum, pilot) => sum + pilot.startDps, 0);
  const hp = pilots.reduce((sum, pilot) => sum + pilot.startHp, 0);
  const aliveDps = alive.reduce((sum, pilot) => sum + pilot.dps, 0);
  const aliveHp = alive.reduce((sum, pilot) => sum + Math.max(0, pilot.hp), 0);
  return ((dps > 0 ? aliveDps / dps : 1) + (hp > 0 ? aliveHp / hp : 1)) / 2;
}

// Pure: rounds until a side is gone, pulls out, or MAX_ROUNDS. Returns the
// losses with their killers, and who retreated ("A", "B" or null).
function resolve(sideA, sideB) {
  const losses = [];
  for (const pilot of [...sideA, ...sideB]) { pilot.startDps = pilot.dps; pilot.startHp = pilot.hp; }
  let retreated = null;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const aliveA = sideA.filter((pilot) => pilot.alive);
    const aliveB = sideB.filter((pilot) => pilot.alive);
    if (!aliveA.length || !aliveB.length) break;
    // Both sides fire at once, from the pilots alive when the round began.
    const hit = (attackers, defenders) => {
      let damage = attackers.reduce((sum, pilot) => sum + pilot.dps * ROUND_SECONDS, 0);
      for (const target of defenders.filter((pilot) => pilot.alive)) {
        if (damage <= 0) break;
        const dealt = Math.min(target.hp, damage);
        target.hp -= dealt;
        damage -= dealt;
        if (target.hp <= 0) {
          target.alive = false;
          const killer = attackers.slice().sort((a, b) => b.dps - a.dps)[0];
          losses.push({ victim: target, killer });
        }
      }
    };
    hit(aliveA, aliveB);
    hit(aliveB, aliveA);
    if (!sideA.some((pilot) => pilot.alive) || !sideB.some((pilot) => pilot.alive)) break;
    const pa = power(sideA);
    const pb = power(sideB);
    const outA = share(sideA) <= RETREAT_SHARE || pb > pa * OUTGUNNED;
    const outB = share(sideB) <= RETREAT_SHARE || pa > pb * OUTGUNNED;
    if (outA || outB) {
      retreated = outA && outB ? (pa <= pb ? "A" : "B") : outA ? "A" : "B";
      break;
    }
  }
  losses.retreated = retreated;
  return losses;
}

// Called when a war roam starts on paper in `systemID`: fights any enemy war
// roams already there on paper. Returns how many ships were lost.
async function engage(bot, operation) {
  if (!WAR_MODES.has(operation.mode)) return 0;
  const systemID = positive(operation.targetSystemID);
  const corporationID = positive(bot.corporationID);
  if (!systemID || !corporationID) return 0;
  const runtime = deps.bots();
  const ours = [bot];
  const enemies = new Map(); // corporationID -> [bot]
  for (const entry of deps.director().listActiveWorkEntries()) {
    const work = entry.work || {};
    if (entry.kind !== "combat" || work.stage !== "sim-patrol" || !WAR_MODES.has(work.mode) || positive(work.targetSystemID) !== systemID) continue;
    const other = runtime.getBotByCharacterID(positive(entry.characterID));
    if (!other || positive(other.characterID) === positive(bot.characterID)) continue;
    const otherCorp = positive(other.corporationID);
    if (otherCorp === corporationID) ours.push(other);
    else if (deps.grievance().atWar(corporationID, otherCorp)) {
      if (!enemies.has(otherCorp)) enemies.set(otherCorp, []);
      enemies.get(otherCorp).push(other);
    }
  }
  // Every fight is resolved and every lost ship marked before the first
  // await, so the caller saves its own pilot's loss and a pilot lost in one
  // fight does not fight the next.
  const dead = new Set();
  const results = [];
  for (const [enemyCorp, theirs] of enemies) {
    const key = `${systemID}:${Math.min(corporationID, enemyCorp)}:${Math.max(corporationID, enemyCorp)}`;
    if (Date.now() - Number(fought.get(key) || 0) < FIGHT_COOLDOWN_MS) continue;
    const alive = (list) => list.filter((pilot) => !dead.has(positive(pilot.characterID)));
    const sideA = alive(ours);
    const sideB = alive(theirs);
    if (!sideA.length || !sideB.length) continue;
    const now = Date.now();
    fought.set(key, now);
    pruneFought(now);
    const losses = resolve(sideA.map(strength), sideB.map(strength));
    for (const { victim } of losses) {
      dead.add(positive(victim.bot.characterID));
      markLost(victim.bot, bot, operation);
    }
    results.push(...losses);
  }
  let lost = 0;
  for (const { victim, killer } of results) {
    lost += 1;
    await deps.sim().paperLoss(victim.bot, {
      systemID, reason: "war roam",
      attackerCharacterID: positive(killer && killer.bot.characterID),
      attackerCorporationID: positive(killer && killer.bot.corporationID),
      attackerShipTypeID: positive(killer && killer.shipTypeID),
    });
  }
  return lost;
}

// The pilot's simulated patrol ends now as a loss already charged here.
function markLost(victim, caller, callerOperation) {
  const id = positive(victim && victim.characterID);
  if (!id) return;
  if (id === positive(caller.characterID)) {
    if (callerOperation.simTrip) Object.assign(callerOperation.simTrip, { lost: true, charged: true, endsAt: Date.now() });
    return;
  }
  try {
    const operations = deps.operations();
    const work = operations.getOperation(id);
    if (!work || work.stage !== "sim-patrol" || !work.simTrip) return;
    Object.assign(work.simTrip, { lost: true, charged: true, endsAt: Date.now() });
    operations.saveOperation(work);
  } catch (_) { /* its patrol ends on its own timer */ }
}

module.exports = { engage, _testing: { resolve, strength, deps, fought, pruneFought } };
