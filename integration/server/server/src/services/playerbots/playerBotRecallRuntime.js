"use strict";

// Recall all bots (dashboard Settings, or /playerbots recall): a one-time
// clean start for testing. Every bot's job stops, failure cooldowns and
// "no work" waits are forgotten, the bots' own fleets and gangs break up, and
// every bot is teleported, docked, to its corporation's headquarters (or its
// own home station when the corporation has none). Ships, cargo (it travels
// in the ship), skills, wallets, standings, grudges, hunts, wars, industry
// jobs, market orders and planetary colonies are kept. The director then
// assigns work fresh, so fleets and gangs form from headquarters.

const BATCH = 40;
const BATCH_MS = 1_000;
const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  bots: lazy("./playerBotRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  director: lazy("./playerBotDirectorRuntime"),
  fleets: lazy("./playerBotFleetCommandRuntime"),
  gangs: lazy("./playerBotGangRuntime"),
  homeBase: lazy("./playerBotHomeBaseRuntime"),
  characters: lazy("../character/characterState"),
  transitions: lazy("../../space/transitions"),
  world: lazy("../../space/worldData"),
};

const state = { plan: null, running: false, total: 0, done: 0, moved: 0, failed: 0, startedAt: 0, finishedAt: 0, lastError: null, timer: null };

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function roster() {
  const runtime = deps.bots();
  return typeof runtime.getPlanningRoster === "function" ? runtime.getPlanningRoster() : runtime.listBots();
}

function systemOfStation(stationID) {
  try { return positive((deps.world().getStationByID(positive(stationID)) || {}).solarSystemID); } catch (_) { return 0; }
}

function readCharacter(characterID) {
  const chars = deps.characters();
  const fn = chars.peekCharacterRecord || chars.readSharedCharacterRecord || chars.getCharacterRecord;
  return (typeof fn === "function" ? fn(positive(characterID)) : null) || {};
}

// Where the bot would like to go: its corporation headquarters, else its home.
function preferred(bot) {
  try {
    const home = deps.homeBase().getHomeBase(positive(bot.corporationID));
    if (home && positive(home.stationID)) return { stationID: positive(home.stationID), systemID: positive(home.systemID) || systemOfStation(home.stationID) };
  } catch (_) { /* no headquarters */ }
  const record = readCharacter(bot.characterID);
  const stationID = positive(record.homeStationID || record.cloneStationID || record.stationID || record.structureID);
  return stationID ? { stationID, systemID: systemOfStation(stationID) || positive(record.solarSystemID) } : null;
}

// NPC stations near a system, nearest first (breadth-first over the gates).
const nearbyCache = new Map();
function stationsNear(systemID, maxHops = 12) {
  if (nearbyCache.has(systemID)) return nearbyCache.get(systemID);
  const world = deps.world();
  const start = world.getSolarSystemByID(systemID) || {};
  const highsecStart = Number(start.security) >= 0.45;
  const found = [];
  const queue = [{ systemID, hops: 0 }];
  const seen = new Set([systemID]);
  for (let cursor = 0; cursor < queue.length && found.length < 400; cursor += 1) {
    const current = queue[cursor];
    const system = world.getSolarSystemByID(current.systemID) || {};
    // From a high-security home the overflow stays in high security.
    if (current.hops > 0 && (!highsecStart || Number(system.security) >= 0.45)) {
      for (const station of world.getStationsForSystem(current.systemID) || []) {
        const stationID = positive(station.stationID || station.itemID);
        if (stationID) found.push({ stationID, systemID: current.systemID, hops: current.hops });
      }
    }
    if (current.hops >= maxHops) continue;
    for (const gate of world.getStargatesForSystem(current.systemID) || []) {
      const far = world.getStargateByID(gate.destinationID);
      const next = positive(gate.destinationSolarSystemID || far && far.solarSystemID);
      if (!next || seen.has(next)) continue;
      seen.add(next);
      queue.push({ systemID: next, hops: current.hops + 1 });
    }
  }
  nearbyCache.set(systemID, found);
  return found;
}

// Spread the recall: each system takes at most the per-system bot limit (less
// a margin for arrivals). A full home sends the rest to the nearest stations
// with room, so the director never finds one system over its limit and holds
// every pilot back. Returns characterID -> stationID.
function plan(bots) {
  let limit = 30;
  try { limit = Number(require("./playerBotCapacityRuntime").getMaxAutonomousBotsPerSystem()) || 30; } catch (_) { limit = 30; }
  const room = Math.max(3, Math.floor(limit * 0.8));
  const counts = new Map();
  const out = new Map();
  const take = (systemID) => counts.set(systemID, (counts.get(systemID) || 0) + 1);
  for (const bot of bots) {
    const want = preferred(bot);
    if (!want) continue;
    if (!want.systemID || (counts.get(want.systemID) || 0) < room) {
      out.set(positive(bot.characterID), want.stationID);
      if (want.systemID) take(want.systemID);
      continue;
    }
    let spot = null;
    try { spot = stationsNear(want.systemID).find((entry) => (counts.get(entry.systemID) || 0) < room); } catch (_) { spot = null; }
    const chosen = spot || want;
    out.set(positive(bot.characterID), chosen.stationID);
    take(chosen.systemID || want.systemID);
  }
  return out;
}

function destination(bot) {
  return (state.plan && state.plan.get(positive(bot.characterID))) || (preferred(bot) || {}).stationID || 0;
}

function recallOne(bot) {
  const id = positive(bot.characterID);
  try { deps.operations().stopOperation(bot.characterName); } catch (_) { /* idle */ }
  try { require("./playerBotIndustryCycleRuntime").stopCycle(bot.characterName); } catch (_) { /* no cycle */ }
  try { deps.director().clearAssignmentCooldowns(id); } catch (_) { /* nothing to clear */ }
  const stationID = destination(bot);
  if (!stationID) return false;
  const record = readCharacter(id);
  if (positive(record.stationID || record.structureID) === stationID) return true;
  const session = deps.space().getActorSession(bot);
  const result = deps.transitions().jumpSessionToStation(session, stationID);
  if (result && result.success === false) throw new Error(String(result.errorMsg || "dock refused"));
  return true;
}

function start() {
  if (state.running) return status();
  const bots = roster();
  Object.assign(state, { running: true, total: bots.length, done: 0, moved: 0, failed: 0, startedAt: Date.now(), finishedAt: 0, lastError: null });
  try { state.plan = plan(bots); } catch (error) { state.plan = null; state.lastError = `plan: ${error.message}`; }
  state.systems = state.plan ? new Set([...state.plan.values()].map(systemOfStation).filter(Boolean)).size : 0;
  try { deps.fleets().disbandAllBotFleets("recall"); } catch (error) { state.lastError = `fleets: ${error.message}`; }
  try { deps.gangs().disbandAll("recall"); } catch (_) { /* no gangs */ }
  let index = 0;
  state.timer = setInterval(() => {
    const slice = bots.slice(index, index + BATCH);
    index += BATCH;
    for (const bot of slice) {
      try { if (recallOne(bot)) state.moved += 1; } catch (error) { state.failed += 1; state.lastError = String(error && error.message || error).slice(0, 160); }
      state.done += 1;
    }
    if (index >= bots.length) {
      clearInterval(state.timer);
      state.timer = null;
      state.running = false;
      state.finishedAt = Date.now();
      try { require("../../utils/logger").info(`[PlayerBots] Recall finished: ${state.moved} of ${state.total} bots home across ${state.systems || 0} systems, ${state.failed} failed.`); } catch (_) { /* log */ }
    }
  }, BATCH_MS);
  if (state.timer.unref) state.timer.unref();
  return status();
}

function status() {
  return { running: state.running, total: state.total || roster().length, done: state.done, moved: state.moved, failed: state.failed,
    systems: state.systems || 0, startedAt: state.startedAt || null, finishedAt: state.finishedAt || null, lastError: state.lastError };
}

module.exports = { start, status, _testing: { destination, plan, stationsNear, recallOne, state, deps } };
