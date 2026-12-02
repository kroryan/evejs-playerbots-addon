"use strict";

// Work that needs no game session between its steps, the way a player logs
// off while a build runs: a docked pilot whose job is simulated out of sight
// (patrol, mission site, mining trip, PI collection, the last hop in a
// system, a quiet trip between systems), waiting for a build to finish, or
// holding on something (stock, a sale) that it retries later.
//
// A docked pilot out of sight whose next step will really start at least
// 30 s from now (its delay plus how late steps are starting) also naps until
// the step runs, whatever the work (EVEJS_PLAYER_BOTS_NAP=0 turns naps off).
// A nap lasts until the step runs, however late the scheduler is (up to
// NAP_GRACE_MS past its expected time). After a restart, a docked pilot
// whose work has not stepped yet naps the same way until its first step.
//
// Such a pilot holds no registered session (it costs the server nothing
// between steps), its step job is scheduled for when the work wakes, and it
// is still shown online to players while it works. It connects for each
// step, and at once when a player comes within range of where it works.

const HOLD_WAKE_MS = 10 * 60_000;
const NAP_MIN_MS = 30_000;
// A step later than this past its nap's expected time is presumed lost: the
// pilot wakes and its work is driven live again.
const NAP_GRACE_MS = 30 * 60_000;
const naps = new Map(); // characterID -> wake time (ms)
// Pilots whose step has run since this process started. Until then a docked
// pilot with work naps until its first step (its step job is already queued).
const stepped = new Set();
const bootedAtMs = Date.now();
const NO_NAP_KINDS = new Set(["fleet-duty", "fleet-follow", "fleet-attack"]);
const FILETIME_EPOCH_MS = 11_644_473_600_000n;

const lazy = (file) => { let cached; return () => (cached ||= require(file)); };
const deps = {
  characters: lazy("../character/characterState"),
  tasks: lazy("./playerBotTaskRuntime"),
  industry: lazy("../industry/industryRuntimeState"),
  watched: () => require("./playerBotQuietTravelRuntime").watchedSystems(),
};

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function filetimeToMs(value) {
  try {
    const ticks = BigInt(String(value || "0"));
    return ticks > 0n ? Number(ticks / 10_000n - FILETIME_EPOCH_MS) : 0;
  } catch (_) {
    const parsed = Date.parse(String(value || ""));
    return Number.isFinite(parsed) ? parsed : 0;
  }
}

function quietTrip(work) {
  const taskID = work && work.routeTaskID;
  if (!taskID) return null;
  try {
    const task = deps.tasks().getTask(taskID);
    const quiet = task && task.progress && task.progress.quiet;
    return quiet && Number(quiet.arriveAtMs) > 0 ? quiet : null;
  } catch (_) { return null; }
}

// How a piece of work sleeps: { wakeAtMs, systemIDs } (wakeAtMs 0 = at its
// next scheduled step), or null when it needs a session now.
function sleepOf(work, systemID) {
  if (!work || work.pending) return null;
  if (work.status === "holding") return { wakeAtMs: 0, systemIDs: [systemID], hold: true };
  // A fleet pilot's paper share of its FC's simulated trip sleeps like a sim.
  const sim = work.simTrip || work.simSite || work.simCollect || work.paperShare;
  if (sim && Number(sim.endsAt) > 0) {
    return { wakeAtMs: Number(sim.endsAt), systemIDs: [positive(work.targetSystemID || work.missionSystemID) || systemID] };
  }
  if (work.simHop && Number(work.simHop.arriveAt) > 0) return { wakeAtMs: Number(work.simHop.arriveAt), systemIDs: [systemID] };
  if (work.stage === "manufacturing" && positive(work.jobID)) {
    let endMs = 0;
    try { endMs = filetimeToMs((deps.industry().getJobByID(positive(work.jobID)) || {}).endDate); } catch (_) { endMs = 0; }
    if (endMs > 0) return { wakeAtMs: endMs, systemIDs: [systemID] };
    return null;
  }
  const quiet = quietTrip(work);
  if (quiet) return { wakeAtMs: Number(quiet.arriveAtMs), systemIDs: [systemID, ...(quiet.path || []).map(positive)] };
  return null;
}

function napsEnabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_NAP || "1").trim() !== "0";
}

// The next step is expected to run `delayMs` from now (its own delay plus
// the scheduler's lateness): a long enough wait is a nap (check() decides
// whether the pilot may take it). The step clears the nap when it runs.
function nap(characterID, delayMs, now = Date.now()) {
  const id = positive(characterID);
  if (!id || !napsEnabled() || !(Number(delayMs) >= NAP_MIN_MS)) return false;
  naps.set(id, now + Number(delayMs));
  if (naps.size > 50_000) naps.delete(naps.keys().next().value);
  return true;
}

function clearNap(characterID) {
  const id = positive(characterID);
  naps.delete(id);
  if (id) stepped.add(id);
}

function napOf(id, work, systemID, now = Date.now()) {
  if (!napsEnabled() || !work || work.pending) return null;
  // Fleet pilots answer to their FC at once, not after a nap.
  if (NO_NAP_KINDS.has(String(work.kind || ""))) return null;
  const wakeAtMs = Number(naps.get(id)) || 0;
  if (!wakeAtMs) {
    // Since a restart: asleep until the first step, which the step job's
    // own time decides (wake 0).
    if (!stepped.has(id) && now - bootedAtMs < NAP_GRACE_MS) return { wakeAtMs: 0, systemIDs: [systemID], nap: true };
    return null;
  }
  // The step clears the nap when it runs; until then the pilot stays asleep,
  // even past the expected time (the scheduler is running late).
  if (wakeAtMs + NAP_GRACE_MS <= now) { naps.delete(id); return null; }
  return { wakeAtMs: wakeAtMs > now + 1_000 ? wakeAtMs : 0, systemIDs: [systemID], nap: true };
}

// Whether a pilot's current work can sleep now, and until when.
function check(characterID, { operation = null, cycle = null, record = null, watched = null } = {}) {
  const id = positive(characterID);
  if (!id || (!operation && !cycle)) return null;
  const chars = deps.characters();
  const readChar = chars && (chars.peekCharacterRecord || chars.readSharedCharacterRecord || chars.getCharacterRecord);
  const character = record || (typeof readChar === "function" ? readChar(id) : null) || {};
  // Only a docked pilot logs off; a ship in space stays.
  if (!positive(character.stationID || character.structureID)) return null;
  const systemID = positive(character.solarSystemID);
  const sleeps = [operation, cycle].filter(Boolean).map((work) => sleepOf(work, systemID) || napOf(id, work, systemID));
  // Every running piece must be able to sleep.
  if (!sleeps.length || sleeps.some((sleep) => !sleep)) return null;
  const seen = watched || deps.watched();
  const systemIDs = [...new Set(sleeps.flatMap((sleep) => sleep.systemIDs).filter(Boolean))];
  if (systemIDs.some((system) => seen.has(system))) return null;
  const timed = sleeps.filter((sleep) => sleep.wakeAtMs > 0).map((sleep) => sleep.wakeAtMs);
  const hold = sleeps.some((sleep) => sleep.hold);
  const napOnly = sleeps.every((sleep) => sleep.nap);
  return { wakeAtMs: timed.length ? Math.min(...timed) : 0, hold, napOnly, systemIDs };
}

// When the step job of a sleeping pilot should run next.
function nextStepAtMs(sleep, now = Date.now(), delayMs = 0) {
  if (!sleep) return now + Math.max(1_000, delayMs);
  if (sleep.wakeAtMs > 0) return Math.max(now + 1_000, sleep.wakeAtMs);
  return now + Math.max(HOLD_WAKE_MS, delayMs);
}

module.exports = { check, nextStepAtMs, nap, clearNap, HOLD_WAKE_MS, NAP_MIN_MS, NAP_GRACE_MS, _testing: { deps, sleepOf, filetimeToMs, naps, stepped } };
