"use strict";

// The server side of the director process (playerBotDirectorProcess.worker.js).
// Every TICK_MS it sends the worker a small snapshot (idle bots, how many work,
// server load); the worker answers with the bots to try now. The server then
// runs the normal job choice for just those bots and reports what happened.
// So the server never scans the whole roster for work, and the pace, the mix
// and the retries are decided outside it.
//
// While the process is down (crashed, restarting) no new jobs are given out;
// running jobs carry on. Turning the setting off brings back the old
// in-server director.

const path = require("path");

const TICK_MS = 5_000;
// A job holding (waiting on something) this long with the same reason is
// stopped so the pilot can take other work; at most RELEASE_PER_TICK a tick.
const HOLD_LIMIT_MS = 20 * 60_000;
const RELEASE_PER_TICK = 25;
const holding = new Map(); // characterID -> { since, reason }
const RESTART_MS = 5_000;
const AWAITING_PLAN_TIMEOUT_MS = 30_000;
const DEFAULT_DIRECTOR_MAX_OLD_SPACE_MB = 128;
const WORKER = path.join(__dirname, "playerBotDirectorProcess.worker.js");

const lazy = (file) => { let cached; return () => (cached ||= require(file)); };
const deps = {
  bots: lazy("./playerBotRuntime"),
  director: lazy("./playerBotDirectorRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  capacity: lazy("./playerBotCapacityRuntime"),
  config: lazy("./playerBotConfigurationRuntime"),
  load: lazy("./playerBotLoadController"),
  fork: () => require("child_process").fork,
};

const state = {
  child: null, ready: false, pid: 0, startedAt: 0, restarts: 0, lastExit: null, lastError: null,
  timer: null, restartTimer: null, seq: 0, awaitingSeq: 0, awaitingSince: 0, executing: false, worker: null, snapshot: null,
  lastBatch: null, totals: { batches: 0, tried: 0, assigned: 0, nothing: 0, failed: 0, skipped: 0 },
};

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

// Autoscale (Luna, 2026-12-05): as many pilots work as the server keeps up
// with: player lag (event loop p95) under EVEJS_PLAYER_BOTS_AUTOSCALE_LAG_MS
// (100) and bot jobs starting within EVEJS_PLAYER_BOTS_AUTOSCALE_LATENESS_MS
// (60 s) of when they are due. The planner moves the working cap; when work
// stays over the cap, pilots take turns: the one that has been at its job
// longest stops (as a player logs off) and rests for REST_MS, and the
// longest-idle pilots come back first when there is room again. Pilots a
// player can see, or works with, are never cut. EVEJS_PLAYER_BOTS_AUTOSCALE=0
// turns it off (the old lag-only cap).
const REST_MS = 30 * 60_000;
const CUT_PER_TICK = 10;
const CUT_AFTER_TICKS = 3;
const resting = new Map(); // characterID -> until (ms)
let overCapTicks = 0;
// The living floor: half the roster works at all times (Luna, 2026-12-06:
// 500 is nowhere near enough). Half is about the share of pilots inside
// their play hours at any moment (54% measured with 5,028 pilots), so every
// pilot awake works and each corporation keeps about half its pilots busy.
// Docked pilots are data, so working pilots cost little: 1,000 working took
// 22% of the main thread with 17 real sessions (perf log, 6 Dec). Set
// the dashboard setting (Settings > Work), EVEJS_PLAYER_BOTS_LIVING_SHARE (0
// to 1) for its default, or a fixed number with
// EVEJS_PLAYER_BOTS_AUTOSCALE_FLOOR / EVEJS_PLAYER_BOTS_MIN_WORKING.
const LIVING_SHARE_DEFAULT = 0.5;
let lastRoster = 0;
// Pilots inside their play hours at the last snapshot: every one of them
// should be working (Luna, 2026-12-06: "all pilots online should be
// assigned work"), so the living floor covers them all.
let lastInHours = 0;
// The share comes from the dashboard setting "Living floor (% of roster)"
// (livingSharePercent); EVEJS_PLAYER_BOTS_LIVING_SHARE sets its default.
function livingShare() {
  let percent = NaN;
  try { percent = Number(settings().livingSharePercent); } catch (_) { percent = NaN; }
  if (Number.isFinite(percent) && percent >= 0 && percent <= 100) return percent / 100;
  const raw = Number(process.env.EVEJS_PLAYER_BOTS_LIVING_SHARE);
  return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : LIVING_SHARE_DEFAULT;
}
function livingFloor(roster = lastRoster) {
  const total = Math.max(0, Number(roster) || 0);
  return Math.min(total, Math.max(Math.ceil(total * livingShare()), lastInHours));
}
function autoscale(roster = lastRoster) {
  const env = process.env;
  const number = (name, fallback) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    enabled: String(env.EVEJS_PLAYER_BOTS_AUTOSCALE || "1").trim() !== "0",
    lagMs: number("EVEJS_PLAYER_BOTS_AUTOSCALE_LAG_MS", 100),
    latenessMs: number("EVEJS_PLAYER_BOTS_AUTOSCALE_LATENESS_MS", 60_000),
    floor: number("EVEJS_PLAYER_BOTS_AUTOSCALE_FLOOR", Math.max(500, livingFloor(roster))),
    // Settings > Population: below the floor, fill it within this long.
    floorFillSeconds: 60 * (Number(settings().floorFillMinutes) || 10),
    // Settings > Advanced (director pace).
    maxPerTick: Number(settings().directorMaxPerTick) || 120,
    lagHalveFactor: Number(settings().directorLagHalveFactor) || 3,
  };
}
function minWorking(roster = lastRoster) {
  const value = Number(process.env.EVEJS_PLAYER_BOTS_MIN_WORKING);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : Math.max(500, livingFloor(roster));
}

function isResting(id, now = Date.now()) {
  const until = Number(resting.get(id)) || 0;
  if (until && until <= now) resting.delete(id);
  return until > now;
}
// Who stops when work is over the cap: the longest at their job first.
function pickCuts(entries, { cap, humanControlled, protectedIDs, now }) {
  const working = new Set(entries.map((entry) => positive(entry.characterID)));
  if (!cap || working.size <= cap * 1.05) { overCapTicks = 0; return []; }
  overCapTicks += 1;
  if (overCapTicks < CUT_AFTER_TICKS) return [];
  const started = (entry) => {
    const at = Date.parse(String(entry.work && (entry.work.createdAt || entry.work.startedAt) || ""));
    return Number.isFinite(at) ? at : now;
  };
  const candidates = entries.filter((entry) => {
    const id = positive(entry.characterID);
    // Already told to stop (its stop waits for its next step): not again.
    if (!id || humanControlled.has(id) || protectedIDs.has(id) || isResting(id, now)) return false;
    const work = entry.work || {};
    // An installed build or a fleet duty finishes first.
    if (entry.source === "cycle" && positive(work.jobID)) return false;
    if (["fleet-duty", "fleet-follow", "fleet-attack", "gang", "hunt", "capital", "cyno", "local-defense"].includes(String(entry.kind))) return false;
    if (String(entry.kind) === "combat" && positive(work.defensiveTargetID)) return false;
    return !nearPlayer(id);
  }).sort((a, b) => started(a) - started(b));
  // Pilots already told to stop still count as working until their stop
  // lands (at their next step): do not cut others for them.
  const pending = entries.filter((entry) => isResting(positive(entry.characterID), now)).length;
  const count = Math.min(CUT_PER_TICK, working.size - pending - cap, candidates.length);
  const out = [];
  for (const entry of candidates.slice(0, Math.max(0, count))) {
    const id = positive(entry.characterID);
    resting.set(id, now + REST_MS);
    out.push({ id, source: entry.source, cut: true });
  }
  if (resting.size > 30_000) resting.delete(resting.keys().next().value);
  return out;
}

// Read on every work split: the 5-second cached copy, never a fresh parse.
function settings() {
  try {
    const config = deps.config();
    return typeof config.cachedSettings === "function" ? config.cachedSettings() : config.getSettings();
  } catch (_) { return {}; }
}

// The process owns job assignment unless the setting turns it off.
function enabled() {
  return settings().directorProcessEnabled !== false;
}

function roster() {
  const runtime = deps.bots();
  return typeof runtime.getPlanningRoster === "function" ? runtime.getPlanningRoster() : runtime.listBots();
}

function log(level, message) {
  try { require("../../utils/logger")[level](`[PlayerBots] ${message}`); } catch (_) { /* no logger */ }
}

function directorHeapLimitMb() {
  const parsed = Math.trunc(Number(process.env.EVEJS_PLAYER_BOTS_DIRECTOR_MAX_OLD_SPACE_MB));
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(64, parsed) : DEFAULT_DIRECTOR_MAX_OLD_SPACE_MB;
}

function spawn() {
  if (state.child || !enabled()) return;
  let child;
  try {
    const childEnv = { ...process.env };
    delete childEnv.NODE_OPTIONS;
    child = deps.fork()(WORKER, [], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      execArgv: [`--max-old-space-size=${directorHeapLimitMb()}`],
      env: childEnv,
    });
  } catch (error) {
    state.lastError = `fork: ${error.message}`;
    scheduleRestart();
    return;
  }
  state.child = child;
  state.ready = false;
  state.startedAt = Date.now();
  child.on("message", onMessage);
  child.on("error", (error) => { state.lastError = String(error && error.message || error).slice(0, 200); });
  child.on("exit", (code, signal) => {
    if (state.child !== child) return;
    state.child = null;
    state.ready = false;
    state.executing = false;
    state.awaitingSeq = 0;
    state.awaitingSince = 0;
    state.lastExit = { at: new Date().toISOString(), code, signal };
    log("warn", `Director process exited (code ${code}, signal ${signal || "none"}); new jobs wait until it restarts.`);
    scheduleRestart();
  });
}

function scheduleRestart() {
  if (state.restartTimer || !enabled()) return;
  state.restartTimer = setTimeout(() => {
    state.restartTimer = null;
    state.restarts += 1;
    spawn();
  }, RESTART_MS);
  if (state.restartTimer.unref) state.restartTimer.unref();
}

function send(message) {
  if (!state.child || !state.child.connected) return false;
  try { state.child.send(message); return true; } catch (error) { state.lastError = `send: ${error.message}`; return false; }
}

// Jobs a fighter (security, piracy) or sovereignty pilot keeps; anything
// else it holds is off its job. EVEJS_PLAYER_BOTS_COMBAT_JOBS_ONLY=0 keeps
// every job.
const FIGHTER_JOBS = new Set(["combat", "fleet-duty", "fleet-attack", "fleet-follow", "upgrade", "relocate", "gm-outfit",
  "agent-mission", "hunt", "capital", "local-defense", "gang", "escort", "salvage"]);
const SOVEREIGNTY_JOBS = new Set(["sovereignty", "sov-hub", "alliance-founding", "upgrade", "relocate", "gm-outfit", "fleet-duty", "fleet-attack", "fleet-follow"]);
function offJobForFighter(specialty, entry) {
  if (String(process.env.EVEJS_PLAYER_BOTS_COMBAT_JOBS_ONLY || "1").trim() === "0") return false;
  const kind = String(entry && entry.kind || "");
  if (specialty === "security" || specialty === "piracy") return !FIGHTER_JOBS.has(kind);
  if (specialty === "sovereignty") return !SOVEREIGNTY_JOBS.has(kind);
  return false;
}

// The last pass's counts per corporation and job (the coordinator reads
// these instead of walking the roster again).
let lastAggregates = null;
function aggregates() {
  return lastAggregates;
}

// Both checkpoints run in the game process. Worker plans can outlive the
// fleet selection they were computed against.
function assignedFleetFitIDs() {
  try { return require("./playerBotFleetCommandRuntime").assignedFleetFitIDs(); }
  catch (_) { return new Set(); }
}

function buildSnapshot(now = Date.now()) {
  const bots = roster();
  const assignedFits = assignedFleetFitIDs();
  const entries = deps.director().listActiveWorkEntries();
  const working = new Set(entries.map((entry) => positive(entry.characterID)));
  let humanControlled = new Set();
  try { humanControlled = deps.capacity().getHumanControlledBotIDs(bots); } catch (_) { humanControlled = new Set(); }
  const idle = [];
  const reserve = [];
  let offHours = 0;
  let restingCount = 0;
  const inHours = (id) => {
    try { const curve = require("./playerBotOnlineCurveRuntime"); return !curve.enabled() || curve.inPlayHours(id); } catch (_) { return true; }
  };
  const rosterBySpecialty = {};
  const workingBySpecialty = {};
  // Corporations too: work is spread so each corp has a like share of its
  // pilots working.
  const rosterByCorp = {};
  const workingByCorp = {};
  // Per corporation and job, for the coordinator's snapshot (aggregates()).
  const jobsByCorp = {};
  const workingJobsByCorp = {};
  for (const bot of bots) {
    const id = positive(bot.characterID);
    if (!id) continue;
    const specialty = String(bot.specialty || "other");
    const corp = String(positive(bot.corporationID) || 0);
    rosterBySpecialty[specialty] = (rosterBySpecialty[specialty] || 0) + 1;
    rosterByCorp[corp] = (rosterByCorp[corp] || 0) + 1;
    const jobs = (jobsByCorp[corp] ||= {});
    jobs[specialty] = (jobs[specialty] || 0) + 1;
    if (working.has(id)) {
      workingBySpecialty[specialty] = (workingBySpecialty[specialty] || 0) + 1;
      workingByCorp[corp] = (workingByCorp[corp] || 0) + 1;
      const busy = (workingJobsByCorp[corp] ||= {});
      busy[specialty] = (busy[specialty] || 0) + 1;
      continue;
    }
    if (bot.status === "paused" || bot.autonomyPaused === true || humanControlled.has(id) || assignedFits.has(id)) continue;
    const near = nearPlayer(id);
    // Pilots keep human hours (playerBotOnlineCurveRuntime): outside its
    // play hours an idle pilot starts nothing new, unless a player is near.
    if (!near && !inHours(id)) { offHours += 1; reserve.push({ id, specialty, corporationID: positive(bot.corporationID) }); continue; }
    if (!near && isResting(id, now)) { restingCount += 1; reserve.push({ id, specialty, corporationID: positive(bot.corporationID) }); continue; }
    idle.push({ id, specialty, corporationID: positive(bot.corporationID), ...(near ? { near: true } : {}) });
  }
  // At least the living floor works at all times (half the roster; Luna,
  // 2026-12-05/06: corporations populated and working when no player is on).
  // Short of that, pilots outside their play hours or resting from a cut
  // are called in, from the corporations with the smallest share of their
  // pilots working first.
  lastRoster = bots.length;
  lastInHours = Math.max(0, bots.length - offHours);
  lastAggregates = { at: now, rosterByCorp, workingByCorp, jobsByCorp, workingJobsByCorp };
  // Counted against working only, not idle pilots too: most idle pilots try
  // and find nothing (live 2026-12-06: ~2,200 idle, 450 working, none called
  // in), so the reserve is offered to the director as well, after them.
  const shortfall = minWorking(bots.length) - working.size;
  let calledIn = 0;
  if (shortfall > 0 && reserve.length) {
    const share = (corp) => (workingByCorp[String(corp)] || 0) / Math.max(1, rosterByCorp[String(corp)] || 1);
    reserve.sort((a, b) => share(a.corporationID) - share(b.corporationID) || a.id - b.id);
    for (const pilot of reserve.slice(0, shortfall)) {
      idle.push({ ...pilot, reserve: true });
      workingByCorp[String(pilot.corporationID)] = (workingByCorp[String(pilot.corporationID)] || 0) + 1;
      calledIn += 1;
    }
  }
  const kinds = {};
  let simulated = 0;
  const holdReasons = {};
  const seen = new Set();
  const release = [];
  for (const entry of entries) {
    const work = entry.work || {};
    if (work.status !== "holding") continue;
    const id = positive(entry.characterID);
    const reason = String(work.lastError || work.lastAction || "no reason").replace(/\d{3,}/g, "#").slice(0, 110);
    seen.add(id);
    const key = `${entry.kind}: ${reason}`;
    holdReasons[key] = (holdReasons[key] || 0) + 1;
    const row = holding.get(id);
    if (!row || row.reason !== reason) holding.set(id, { since: now, reason });
    else if (now - row.since > (60_000 * (Number(settings().directorHoldLimitMinutes) || 20)) && release.length < RELEASE_PER_TICK) {
      // An installed build is left to finish: stopping it would strand the job.
      const building = entry.source === "cycle" && positive(work.jobID) && ["manufacturing", "deliver"].includes(String(work.stage || ""));
      if (building) row.since = now;
      else release.push({ id, source: entry.source });
    }
  }
  for (const id of holding.keys()) if (!seen.has(id)) holding.delete(id);
  // Over the autoscale cap for long enough: pilots take turns (pickCuts).
  const scale = autoscale(bots.length);
  let cuts = [];
  if (scale.enabled) {
    let protectedIDs = new Set();
    try { protectedIDs = new Set(require("./playerBotSightRuntime").pinnedIDs()); } catch (_) { protectedIDs = new Set(); }
    try { for (const id of require("./playerBotFleetCommandRuntime").enrolledIDs()) protectedIDs.add(positive(id)); } catch (_) { /* no fleet duty */ }
    cuts = pickCuts(entries.filter((entry) => !release.some((row) => row.id === positive(entry.characterID))),
      { cap: positive(state.worker && state.worker.cap), humanControlled, protectedIDs, now });
    release.push(...cuts);
  }
  // Security and piracy pilots fly combat jobs only, sovereignty pilots
  // sovereignty work only: a mining, hauling, trade or industry job they still
  // hold (from before) is stopped at once, so the director gives them their
  // own work (combat pilots without a combat ship go back to headquarters).
  const specialtyOf = new Map(bots.map((bot) => [positive(bot.characterID), String(bot.specialty || "")]));
  for (const entry of entries) {
    if (release.length >= RELEASE_PER_TICK) break;
    const id = positive(entry.characterID);
    if (humanControlled.has(id) || (assignedFits.has(id) && entry.kind === "fit") ||
        !offJobForFighter(specialtyOf.get(id), entry)) continue;
    if (release.some((row) => row.id === id)) continue;
    const work = entry.work || {};
    // An installed build or a cargo already bought finishes first.
    if (entry.source === "cycle" && positive(work.jobID)) continue;
    release.push({ id, source: entry.source, offJob: true });
  }
  // Pilots in space where no player can see them, by job kind: they should
  // be simulated, so these show what still flies for real.
  const unseenInSpace = {};
  let unseenTotal = 0;
  try {
    const inSpace = deps.space().inSpaceActors();
    const watched = require("./playerBotQuietTravelRuntime").watchedSystems();
    const kindOf = new Map(entries.map((entry) => [positive(entry.characterID), `${entry.kind}/${entry.stage || "?"}`]));
    for (const [id, systemID] of inSpace) {
      if (watched.has(systemID)) continue;
      const key = kindOf.get(id) || "no job";
      unseenInSpace[key] = (unseenInSpace[key] || 0) + 1;
      unseenTotal += 1;
    }
  } catch (_) { /* counted next tick */ }
  // Kind and stage, so the perf record shows where working pilots sit
  // (e.g. a thousand upgrades all waiting at the same stage).
  const stages = {};
  for (const entry of entries) {
    kinds[entry.kind] = (kinds[entry.kind] || 0) + 1;
    if (String(entry.stage || "").startsWith("sim-")) simulated += 1;
    const stageKey = `${entry.kind}/${entry.stage || "?"}/${(entry.work && entry.work.status) || "?"}`;
    stages[stageKey] = (stages[stageKey] || 0) + 1;
  }
  let sleeping = 0;
  try { sleeping = deps.space().splitWork().sleeping.size; } catch (_) { sleeping = 0; }
  let load = {};
  try { load = deps.load().getPlayerBotLoadController().getStatus(); } catch (_) { load = {}; }
  const config = settings();
  const autowork = (() => { try { return deps.director().isEnabled(); } catch (_) { return true; } })();
  return {
    now,
    tickSeconds: TICK_MS / 1000,
    // The working cap's ceiling: Work slots. Working pilots out of sight
    // hold no session between steps, so work is not bounded by Max online.
    maxOnline: positive(config.maxConcurrentWork) || positive(config.maxOnline) || 300,
    lagLimitMs: positive(config.directorLagLimitMs) || 1000,
    capFloor: positive(config.directorCapFloor) || 1000,
    load: { eventLoopP95Ms: Number(load.eventLoopP95Ms) || 0, processCpuPercent: Number(load.processCpuPercent) || 0, pauseLowPriorityWork: load.pauseLowPriorityWork === true },
    working: working.size,
    online: (() => { try { return deps.space().getConnectedBotCharacterIDs().size; } catch (_) { return 0; } })(),
    lastBatchMs: state.lastBatch ? Number(state.lastBatch.ms) || 0 : 0,
    latenessMs: (() => { try { return Number(require("./playerBotAutonomyRuntime").stepLatenessMs()) || 0; } catch (_) { return 0; } })(),
    autoscale: scale,
    idle: autowork ? idle : [],
    rosterBySpecialty,
    workingBySpecialty,
    rosterByCorp,
    workingByCorp,
    _summary: { roster: bots.length, idle: idle.length, offHours, resting: restingCount, cutNow: cuts.length, calledIn, minWorking: minWorking(bots.length), working: working.size, simulated, sleeping, kinds, autowork,
      stages: Object.fromEntries(Object.entries(stages).sort((a, b) => b[1] - a[1]).slice(0, 20)),
      unseenTotal, unseenInSpace: Object.fromEntries(Object.entries(unseenInSpace).sort((a, b) => b[1] - a[1]).slice(0, 10)),
      holding: seen.size, holdReasons: Object.fromEntries(Object.entries(holdReasons).sort((a, b) => b[1] - a[1]).slice(0, 8)) },
    _release: release,
  };
}

function tick() {
  if (!enabled()) { stopChild(); return; }
  if (!state.child) { spawn(); return; }
  if (
    !state.ready ||
    state.executing ||
    (state.awaitingSeq && Date.now() - Number(state.awaitingSince || 0) < AWAITING_PLAN_TIMEOUT_MS)
  ) return;
  let snapshot;
  try { snapshot = buildSnapshot(); } catch (error) { state.lastError = `snapshot: ${error.message}`; return; }
  const { _summary, _release, ...payload } = snapshot;
  state.snapshot = { at: snapshot.now, ..._summary, released: (state.snapshot && state.snapshot.released) || 0 };
  // Jobs stuck holding on one reason for 20 minutes are stopped.
  if (_release.length) {
    const byID = new Map(roster().map((bot) => [positive(bot.characterID), bot]));
    const operations = require("./playerBotOperationRuntime");
    const cycles = require("./playerBotIndustryCycleRuntime");
    for (const { id, source } of _release) {
      const bot = byID.get(id);
      if (!bot) continue;
      let result = null;
      try {
        // Industry runs have their own stop; the operation stop would answer
        // "no active operation" and leave the run holding.
        result = source === "cycle" ? cycles.stopCycle(bot.characterName) : operations.stopOperation(bot.characterName);
      } catch (_) { result = null; }
      if (result && result.success) {
        state.snapshot.released += 1;
        holding.delete(id);
        if (!result.queued) noteIdleLocal(id);
      } else {
        // A job that refuses to stop (a PI launch underway) waits another
        // 20 minutes instead of taking a release slot every tick.
        const row = holding.get(id);
        if (row) row.since = Date.now();
      }
    }
  }
  state.seq += 1;
  state.awaitingSeq = state.seq;
  state.awaitingSince = Date.now();
  if (!send({ type: "snapshot", seq: state.seq, snapshot: payload })) {
    state.awaitingSeq = 0;
    state.awaitingSince = 0;
  }
}

function onMessage(message) {
  if (!message || typeof message !== "object") return;
  if (message.type === "ready") { state.ready = true; state.pid = positive(message.pid); log("info", `Director process ready (pid ${state.pid}).`); return; }
  if (message.type === "status") { state.worker = message.status || null; return; }
  if (message.type === "error") {
    state.awaitingSeq = 0;
    state.awaitingSince = 0;
    state.lastError = String(message.message || "").slice(0, 300);
    return;
  }
  if (message.type === "plan") {
    state.worker = message.status || state.worker;
    if (message.seq != null && Number(message.seq) !== Number(state.seq)) return;
    state.awaitingSeq = 0;
    state.awaitingSince = 0;
    if (state.executing) return;
    const ids = (Array.isArray(message.characterIDs) ? message.characterIDs : []).map(positive).filter(Boolean);
    if (!ids.length) return;
    state.executing = true;
    execute(ids).catch((error) => { state.lastError = `execute: ${error.message}`; })
      .finally(() => { state.executing = false; });
  }
}

// A pilot in a player's area (its system or the few jumps around it), where
// a player can see whether it works.
let nearCache = { at: 0, systems: new Set() };
function nearPlayer(characterID) {
  const now = Date.now();
  if (now - nearCache.at > 5_000) {
    let systems = new Set();
    try { systems = require("./playerBotQuietTravelRuntime").playerSystems(); } catch (_) { systems = new Set(); }
    nearCache = { at: now, systems };
  }
  if (!nearCache.systems.size) return false;
  try {
    const chars = require("../character/characterState");
    const read = chars.peekCharacterRecord || chars.getCharacterRecord;
    const record = read(characterID) || {};
    return nearCache.systems.has(positive(record.solarSystemID));
  } catch (_) { return false; }
}

// What the director made of each planned bot, read from its saved assignment.
function classify(id, startedAt, reasons = new Map()) {
  const director = deps.director();
  let entry = {};
  try { entry = director.getBotDirectorAssignment(id) || {}; } catch (_) { entry = {}; }
  const message = String(entry.lastMessage || "");
  if (Number(entry.lastAssignedAt) >= startedAt) {
    return Number(entry.cooldownUntil) > Date.now()
      ? { id, outcome: "failed", kind: entry.lastAssignment || "", reason: message }
      : { id, outcome: "assigned", kind: entry.lastAssignment || "" };
  }
  if (Number(entry.noWorkUntil) > startedAt + 60_000) return { id, outcome: "nothing", reason: message || "nothing fits" };
  return { id, outcome: "skipped", reason: reasons.get(id) || skipReason(id, entry) };
}

// Why the director passed over a planned bot, for the dashboard.
function skipReason(id, entry) {
  const now = Date.now();
  if (Number(entry.cooldownUntil) > now) return `cooling down: ${String(entry.lastMessage || "").slice(0, 80) || "recent failure"}`;
  if (Number(entry.noWorkUntil) > now) return "rechecked recently, nothing fit";
  try { if (deps.director().isBusy(id)) return "busy (interrupt, fleet duty, review or defense)"; } catch (_) { /* unknown */ }
  let record = {};
  try {
    const characters = require("../character/characterState");
    const readCharacter = characters.peekCharacterRecord || characters.readSharedCharacterRecord || characters.getCharacterRecord;
    record = (typeof readCharacter === "function" ? readCharacter(id) : null) || {};
  } catch (_) { record = {}; }
  if (Number(record.shipTypeID) === 670) return "in a capsule";
  if (!Number(record.stationID || record.structureID) && !Number(record.solarSystemID)) return "no known location";
  return "passed over before a job was chosen";
}

async function execute(ids) {
  const startedAt = Date.now();
  const results = [];
  let pass = null;
  try {
    const all = roster();
    const byID = new Map(all.map((bot) => [positive(bot.characterID), bot]));
    const reasons = new Map();
    const assignedFits = assignedFleetFitIDs();
    const bots = ids.filter((id) => {
      if (!assignedFits.has(id)) return true;
      reasons.set(id, "fleet commander assigned a saved fit");
      return false;
    }).map((id) => byID.get(id)).filter(Boolean);
    if (bots.length) {
      pass = await deps.director().runDirector(bots, {
        allBots: all,
        skipGlobalMaintenance: true,
        plannedByProcess: true,
        fallback: true,
        maxAttempts: bots.length,
        skipReasons: reasons,
      });
    }
    for (const id of ids) {
      results.push(byID.has(id) ? classify(id, startedAt, reasons) : { id, outcome: "skipped", reason: "left the roster" });
    }
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    state.lastError = `execute: ${message}`;
    const reason = `execute error: ${message}`.slice(0, 140);
    for (const id of ids.slice(results.length)) results.push({ id, outcome: "failed", reason });
  }
  const assigned = results.filter((result) => result.outcome === "assigned").map((result) => result.id);
  if (assigned.length) {
    try { deps.space().admitForWork(assigned); } catch (error) { state.lastError = `admit: ${error.message}`; }
  }
  send({ type: "results", now: Date.now(), results });
  const counts = { assigned: 0, nothing: 0, failed: 0, skipped: 0 };
  for (const result of results) counts[result.outcome] = (counts[result.outcome] || 0) + 1;
  // The batch's own main-thread time (wall time minus waiting behind other
  // work): the next batch shrinks only when the director itself is heavy;
  // tick lag from elsewhere is the working cap's business.
  const wallMs = Date.now() - startedAt;
  const ownMs = pass && Number.isFinite(Number(pass.passWallMs))
    ? Math.max(0, Number(pass.passWallMs) - (Number(pass.passParkedMs) || 0) - (Number(pass.passExternalWaitMs) || 0))
    : wallMs;
  state.lastBatch = { at: new Date(startedAt).toISOString(), size: ids.length, ms: Math.round(ownMs), wallMs, ...counts };
  state.totals.batches += 1;
  state.totals.tried += ids.length;
  for (const key of Object.keys(counts)) state.totals[key] += counts[key];
}

function noteIdleLocal(id) { send({ type: "idle", characterIDs: [id] }); }

// A bot that just finished a job is tried first in the next plan.
function noteIdle(characterID) {
  const id = positive(characterID);
  if (id) send({ type: "idle", characterIDs: [id] });
}

function stopChild() {
  if (state.restartTimer) { clearTimeout(state.restartTimer); state.restartTimer = null; }
  const child = state.child;
  state.child = null;
  state.ready = false;
  state.awaitingSeq = 0;
  state.awaitingSince = 0;
  if (child) { try { child.kill(); } catch (_) { /* gone */ } }
}

function start() {
  if (state.timer) return;
  if (enabled()) spawn();
  state.timer = setInterval(() => { if (!require("./playerBotOverrideRuntime").isOn()) tick(); }, TICK_MS);
  if (state.timer.unref) state.timer.unref();
}

function stop() {
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  stopChild();
}

function status() {
  let online = 0;
  let inSpace = 0;
  try { online = deps.space().getConnectedBotCharacterIDs().size; } catch (_) { online = 0; }
  try { inSpace = Number(deps.space().getStatusSummary().activeActors) || 0; } catch (_) { inSpace = 0; }
  return {
    enabled: enabled(),
    running: Boolean(state.child && state.ready),
    pid: state.pid || null,
    startedAt: state.startedAt ? new Date(state.startedAt).toISOString() : null,
    restarts: state.restarts,
    lastExit: state.lastExit,
    lastError: state.lastError,
    tickSeconds: TICK_MS / 1000,
    online,
    inSpace,
    snapshot: state.snapshot,
    worker: state.worker,
    lastBatch: state.lastBatch,
    totals: state.totals,
    calibration: (() => { try { return require("./playerBotSimJobRuntime").status().slice(0, 40); } catch (_) { return []; } })(),
  };
}

module.exports = { start, stop, enabled, noteIdle, status, aggregates, _testing: { offJobForFighter, pickCuts, resting, autoscale, livingFloor, minWorking, isResting, resetCuts: () => { overCapTicks = 0; resting.clear(); }, state, deps, buildSnapshot, classify, execute, onMessage, skipReason, spawn, tick } };
