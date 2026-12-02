"use strict";

// Performance record: once a minute, one JSON line with everything that
// explains the server's load, written to EVEJS_PLAYER_BOTS_PERF_DIR (bound to
// _local/playerbots-perf on the host, so it can be read without the logs
// tool). Kept 3 days.
//
// Each line: the telemetry snapshot (event loop lag and utilization, main
// thread and process CPU, memory, garbage collection, scheduler lateness and
// dispatch, measured passes, space ticks), plus sessions, work (live,
// sleeping, in space out of sight by job), the director (cap, pace, batches),
// job steps by kind and stage (count, total, slowest), add-on upkeep steps by
// part, and the slowest single steps of the minute.

const fs = require("fs");
const path = require("path");

const LINE_EVERY_MS = 60_000;
const KEEP_DAYS = 3;
const SLOW_STEP_MS = 2_000;
const MAX_SLOW = 20;

let timer = null;
let writing = false;
const steps = new Map(); // "kind/stage" -> { n, totalMs, maxMs, sleeps }
const upkeep = new Map(); // part -> { n, totalMs, maxMs }
let slow = [];
let lastTotals = null;

function dir() {
  return String(process.env.EVEJS_PLAYER_BOTS_PERF_DIR || "").trim();
}

function enabled() {
  return Boolean(dir()) && process.env.EVEJS_PLAYER_BOTS_PERF_LOG !== "0";
}

function bump(map, key, ms, extra = {}) {
  let row = map.get(key);
  if (!row) {
    if (map.size >= 400) key = "other";
    row = map.get(key) || { n: 0, totalMs: 0, maxMs: 0, sleeps: 0 };
    map.set(key, row);
  }
  row.n += 1;
  row.totalMs += ms;
  row.maxMs = Math.max(row.maxMs, ms);
  if (extra.sleeping) row.sleeps += 1;
}

// One job step (scheduler industry-cycle step) took `ms` of wall time.
// Steps finished in the last minute, in 10 s buckets (the process view).
const stepBuckets = new Map(); // bucket start ms -> count
function countStep(now = Date.now()) {
  const bucket = Math.floor(now / 10_000) * 10_000;
  stepBuckets.set(bucket, (stepBuckets.get(bucket) || 0) + 1);
  if (stepBuckets.size > 12) for (const key of stepBuckets.keys()) if (key < bucket - 60_000) stepBuckets.delete(key);
}
function stepsLastMinute(now = Date.now()) {
  let total = 0;
  for (const [bucket, count] of stepBuckets) if (bucket >= now - 60_000) total += count;
  return total;
}

function noteStep(kind, stage, ms, extra = {}) {
  countStep();
  const key = `${kind || "?"}/${stage || "?"}`;
  bump(steps, key, ms, extra);
  if (ms >= SLOW_STEP_MS) {
    slow.push({ key, ms: Math.round(ms), id: extra.characterID || 0, at: new Date().toISOString().slice(11, 19) });
    if (slow.length > MAX_SLOW * 3) slow = slow.sort((a, b) => b.ms - a.ms).slice(0, MAX_SLOW);
  }
}

// One part of an add-on upkeep step took `ms`.
function noteUpkeep(part, ms) {
  bump(upkeep, part, ms);
}

function table(map, top = 40) {
  return [...map].sort((a, b) => b[1].totalMs - a[1].totalMs).slice(0, top)
    .map(([key, row]) => ({ key, n: row.n, totalMs: Math.round(row.totalMs), avgMs: Math.round(row.totalMs / Math.max(1, row.n)),
      maxMs: Math.round(row.maxMs), ...(row.sleeps ? { sleeps: row.sleeps } : {}) }));
}

function safe(fn, fallback = null) {
  try { return fn(); } catch (error) { return fallback === null ? { error: String(error && error.message || error).slice(0, 160) } : fallback; }
}

function extras() {
  const space = require("./playerBotSpaceRuntime");
  const capacity = require("./playerBotCapacityRuntime");
  const sessions = safe(() => {
    let bots = 0;
    let humans = 0;
    for (const session of require("../chat/sessionRegistry").getSessions()) {
      if (!session) continue;
      if (capacity.isPlayerBotSession(session)) bots += 1; else humans += 1;
    }
    // Shown online to players: sessions, work, and idle pilots in their
    // play hours (the daily curve).
    let shownOnline = 0;
    try {
      const playerBots = require("./playerBotRuntime");
      const list = typeof playerBots.getPlanningRoster === "function" ? playerBots.getPlanningRoster() : playerBots.listBots();
      for (const bot of list) if (space.isShownOnline(bot.characterID)) shownOnline += 1;
    } catch (_) { shownOnline = -1; }
    return { bots, humans, shownOnline };
  });
  const split = safe(() => {
    const work = space.splitWork();
    return { working: work.all.size, live: work.live.size, sleeping: work.sleeping.size };
  });
  const director = safe(() => {
    const status = require("./playerBotDirectorProcessRuntime").status();
    const totals = status.totals || {};
    const delta = lastTotals ? Object.fromEntries(Object.keys(totals).map((key) => [key, (Number(totals[key]) || 0) - (Number(lastTotals[key]) || 0)])) : null;
    lastTotals = { ...totals };
    const worker = status.worker || {};
    const snapshot = status.snapshot || {};
    return {
      running: status.running, online: status.online, inSpace: status.inSpace,
      cap: worker.cap, perTick: worker.perTick, readyIdle: worker.readyIdle, backingOff: worker.backingOff,
      lastBatch: status.lastBatch, lastMinute: delta,
      roster: snapshot.roster, idle: snapshot.idle, workingAll: snapshot.working, simulated: snapshot.simulated,
      unseenTotal: snapshot.unseenTotal, unseenInSpace: snapshot.unseenInSpace,
      holding: snapshot.holding, holdReasons: snapshot.holdReasons, kinds: snapshot.kinds, released: snapshot.released,
    };
  });
  // What fills the heap: V8 spaces, loaded solar-system scenes and their
  // entities, sessions.
  const memory = safe(() => {
    const spaces = {};
    for (const space of require("v8").getHeapSpaceStatistics()) {
      spaces[String(space.space_name).replace(/_space$/, "")] = Math.round(space.space_used_size / 1048576);
    }
    let scenes = 0;
    let entities = 0;
    let emptyScenes = 0;
    try {
      for (const scene of require("../../space/runtime").scenes.values()) {
        scenes += 1;
        const dynamic = scene && scene.dynamicEntities;
        entities += dynamic && typeof dynamic.size === "number" ? dynamic.size : 0;
        if (!(scene && scene.sessions instanceof Map && scene.sessions.size > 0)) emptyScenes += 1;
      }
    } catch (_) { /* no space runtime */ }
    let sessionCount = 0;
    try { sessionCount = require("../chat/sessionRegistry").getSessions().length; } catch (_) { sessionCount = 0; }
    return { spacesMb: spaces, scenes, emptyScenes, dynamicEntities: entities, sessions: sessionCount };
  });
  const heap = safe(() => {
    const last = require("./playerBotProfilerRuntime").status().heap;
    return last ? { at: last.at, reason: last.reason, top: (last.owners || []).slice(0, 5) } : null;
  }, {});
  const profile = safe(() => {
    const last = require("./playerBotProfilerRuntime").status().last;
    return last ? { at: last.at, reason: last.reason, busyShare: last.busyShare } : null;
  }, {});
  let liveBudget = null;
  try { liveBudget = require("./playerBotLiveBudgetRuntime").stats(); } catch (_) { liveBudget = null; }
  return { sessions, work: split, liveBudget, director, memory, heap, profile };
}

function fileFor(date = new Date()) {
  return path.join(dir(), `perf-${date.toISOString().slice(0, 10)}.jsonl`);
}

function prune() {
  const targetDir = dir();
  if (!targetDir) return;
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
  fs.promises.readdir(targetDir).then(async (names) => {
    for (const name of names) {
      if (!/^(perf-.*\.jsonl|profile-.*\.(json|cpuprofile)|heap-.*\.(json|heapprofile))$/.test(name)) continue;
      const full = path.join(targetDir, name);
      try {
        const st = await fs.promises.stat(full);
        if (st.mtimeMs < cutoff) await fs.promises.unlink(full);
      } catch (_) { /* next time */ }
    }
  }).catch(() => {});
}

async function writeLine() {
  if (writing || !enabled()) return;
  writing = true;
  try {
    let telemetry = {};
    try { telemetry = await require("./playerBotPerformanceTelemetry").getTelemetry().getSnapshot({}); } catch (error) { telemetry = { error: error.message }; }
    const line = {
      at: new Date().toISOString(),
      uptimeS: Math.round(process.uptime()),
      ...extras(),
      steps: table(steps),
      upkeep: table(upkeep, 30),
      slowSteps: slow.sort((a, b) => b.ms - a.ms).slice(0, MAX_SLOW),
      telemetry,
    };
    steps.clear();
    upkeep.clear();
    slow = [];
    await fs.promises.mkdir(dir(), { recursive: true });
    await fs.promises.appendFile(fileFor(), `${JSON.stringify(line)}\n`, "utf8");
  } catch (error) {
    try { require("../../utils/logger").warn(`[PlayerBots] Perf record write failed: ${error.message}`); } catch (_) { /* no logger */ }
  } finally {
    writing = false;
  }
}

// Saves a profile (its summary, and the raw V8 profile for deeper reading).
function saveProfile(summary, rawProfile) {
  if (!enabled()) return null;
  const targetDir = dir();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const summaryJson = JSON.stringify(summary);
  const rawJson = rawProfile ? JSON.stringify(rawProfile) : null;
  fs.promises.mkdir(targetDir, { recursive: true })
    .then(() => Promise.all([
      fs.promises.writeFile(path.join(targetDir, `profile-${stamp}.json`), summaryJson),
      rawJson ? fs.promises.writeFile(path.join(targetDir, `profile-${stamp}.cpuprofile`), rawJson) : null,
    ]))
    .catch(() => {});
  return stamp;
}

// Saves a heap report (its summary, and the raw sampling profile, which
// Chrome DevTools opens as a .heapprofile).
function saveHeap(summary, rawProfile) {
  if (!enabled()) return null;
  const targetDir = dir();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const summaryJson = JSON.stringify(summary);
  const rawJson = rawProfile ? JSON.stringify(rawProfile) : null;
  fs.promises.mkdir(targetDir, { recursive: true })
    .then(() => Promise.all([
      fs.promises.writeFile(path.join(targetDir, `heap-${stamp}.json`), summaryJson),
      rawJson ? fs.promises.writeFile(path.join(targetDir, `heap-${stamp}.heapprofile`), rawJson) : null,
    ]))
    .catch(() => {});
  return stamp;
}

function start() {
  if (timer || !enabled()) return;
  prune();
  timer = setInterval(() => { writeLine(); prune(); }, LINE_EVERY_MS);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, noteStep, noteUpkeep, saveProfile, saveHeap, enabled, stepsLastMinute, _testing: { table, steps, upkeep, writeLine, stepBuckets } };
