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

function settings() {
  try { return deps.config().getSettings(); } catch (_) { return {}; }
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

function buildSnapshot(now = Date.now()) {
  const bots = roster();
  const entries = deps.director().listActiveWorkEntries();
  const working = new Set(entries.map((entry) => positive(entry.characterID)));
  let humanControlled = new Set();
  try { humanControlled = deps.capacity().getHumanControlledBotIDs(bots); } catch (_) { humanControlled = new Set(); }
  const idle = [];
  const rosterBySpecialty = {};
  const workingBySpecialty = {};
  // Corporations too: work is spread so each corp has a like share of its
  // pilots working.
  const rosterByCorp = {};
  const workingByCorp = {};
  for (const bot of bots) {
    const id = positive(bot.characterID);
    if (!id) continue;
    const specialty = String(bot.specialty || "other");
    const corp = String(positive(bot.corporationID) || 0);
    rosterBySpecialty[specialty] = (rosterBySpecialty[specialty] || 0) + 1;
    rosterByCorp[corp] = (rosterByCorp[corp] || 0) + 1;
    if (working.has(id)) {
      workingBySpecialty[specialty] = (workingBySpecialty[specialty] || 0) + 1;
      workingByCorp[corp] = (workingByCorp[corp] || 0) + 1;
      continue;
    }
    if (bot.status === "paused" || bot.autonomyPaused === true || humanControlled.has(id)) continue;
    idle.push({ id, specialty, corporationID: positive(bot.corporationID) });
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
    else if (now - row.since > HOLD_LIMIT_MS && release.length < RELEASE_PER_TICK) {
      // An installed build is left to finish: stopping it would strand the job.
      const building = entry.source === "cycle" && positive(work.jobID) && ["manufacturing", "deliver"].includes(String(work.stage || ""));
      if (building) row.since = now;
      else release.push({ id, source: entry.source });
    }
  }
  for (const id of holding.keys()) if (!seen.has(id)) holding.delete(id);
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
  for (const entry of entries) {
    kinds[entry.kind] = (kinds[entry.kind] || 0) + 1;
    if (String(entry.stage || "").startsWith("sim-")) simulated += 1;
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
    idle: autowork ? idle : [],
    rosterBySpecialty,
    workingBySpecialty,
    rosterByCorp,
    workingByCorp,
    _summary: { roster: bots.length, idle: idle.length, working: working.size, simulated, sleeping, kinds, autowork,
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
  const all = roster();
  const byID = new Map(all.map((bot) => [positive(bot.characterID), bot]));
  const bots = ids.map((id) => byID.get(id)).filter(Boolean);
  const reasons = new Map();
  let pass = null;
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
  const results = ids.map((id) => (byID.has(id) ? classify(id, startedAt, reasons) : { id, outcome: "skipped", reason: "left the roster" }));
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
  state.timer = setInterval(tick, TICK_MS);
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

module.exports = { start, stop, enabled, noteIdle, status, _testing: { state, deps, buildSnapshot, classify, execute, onMessage, skipReason, spawn, tick } };
