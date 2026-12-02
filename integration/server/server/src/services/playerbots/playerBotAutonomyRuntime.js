"use strict";

const { createTableRepository } = require("../../gameStore/tableRepository");

const TABLE = "playerBots";
const JOB_TYPE = "playerbots.autonomy.cycle";
const NAVIGATION_JOB_TYPE = "playerbots.navigation.step";
const INDUSTRY_CYCLE_JOB_TYPE = "playerbots.industry.cycle-step";
const DIRECTOR_THINK_JOB_TYPE = "playerbots.director.think";
const MAX_SCHEDULER_BATCH_SIZE = 1_000;
const JOB_ID_PREFIX = "playerbots:autonomy:";
const CYCLE_INTERVAL_MS = 5 * 60 * 1000;
const NAVIGATION_RETRY_DELAY_MS = 15_000;
const repo = createTableRepository("service:playerbots", { strict: true });
const { formatAutonomyOverview } = require("./playerBotOpsSummary");
const ROLE_CAPABILITY_GAPS = Object.freeze({
  trade: "bounded local-market buying and selling; requires its own working capital",
  industry: "automatic manufacturing uses personal blueprints, materials, and wallet; configure /playerbots industry auto",
  planetary: "can maintain extractors and export PI; every specialty can also run passive colonies",
  security: "patrols asteroid belts for supported pirate NPCs with drones, repair, and retreat; does not run agent missions",
  piracy: "uses Crimewatch-legal targets and loot rights, avoids bubbles, and retreats; does not gate-camp or attack protected pilots",
  sovereignty: "joins eligible sovereignty campaigns with a fueled Entosis Link; qualifying bot CEOs or persisted playerbot Directors can found alliances while preserving the initial seed reserve",
});

let durableScheduler = null;
let activeAutonomyCycle = null;
const activeAutonomyChunks = new Map();
const activeDirectorThinkWakes = new Map();
let directorAssignmentBatchPromise = null;
let directorAssignmentBatchStartedAtMs = 0;
const DIRECTOR_ASSIGNMENT_BATCH_MIN_INTERVAL_MS = 15_000;

// How late step jobs start right now (moving average): a docked pilot whose
// step will really run 30 s or more from now naps until then.
let stepLatenessMs = 0;
function noteStepLateness(ms) {
  const value = Math.max(0, Math.min(3_600_000, Number(ms) || 0));
  stepLatenessMs = stepLatenessMs ? stepLatenessMs * 0.9 + value * 0.1 : value;
}

// Report handler duration and deadline lateness per job type. Telemetry must
// never change a job's outcome, so every probe is best effort.
function measuredJobHandler(handler) {
  return async function measuredPlayerBotJob(job = {}) {
    const { performance } = require("node:perf_hooks");
    const startedAt = performance.now();
    let telemetry = null;
    try {
      telemetry = require("./playerBotPerformanceTelemetry").getTelemetry();
      const dueAtMs = Number(job && job.dueAtMs) || 0;
      if (dueAtMs > 0 && job.type) telemetry.recordLateness(job.type, Date.now() - dueAtMs);
      if (dueAtMs > 0 && job.type === INDUSTRY_CYCLE_JOB_TYPE) noteStepLateness(Date.now() - dueAtMs);
    } catch (_) {
      telemetry = null;
    }
    try {
      return await handler(job);
    } finally {
      if (telemetry) {
        try {
          telemetry.recordWork(`scheduler.job.${String(job && job.type || "unknown")}`, performance.now() - startedAt);
        } catch (_) { /* best effort */ }
      }
    }
  };
}

function stableHash32(value) {
  let hash = 2166136261;
  for (const character of String(value)) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function directorThinkDelayMs(characterID, sequence = 0) {
  const settings = require("./playerBotConfigurationRuntime").getSettings();
  const normalizedID = Math.max(1, Math.trunc(Number(characterID) || 1));
  const normalizedSequence = Math.max(0, Math.trunc(Number(sequence) || 0));
  if (normalizedSequence === 0) {
    return 1_000 + (stableHash32(`${normalizedID}:first-think`) % settings.directorInitialSpreadMs);
  }
  const range = settings.directorThinkMaxMs - settings.directorThinkMinMs + 1;
  return settings.directorThinkMinMs + (stableHash32(`${normalizedID}:${normalizedSequence}`) % range);
}

function botStepJitterMs(characterID, delayMs) {
  const normalizedID = Math.max(1, Math.trunc(Number(characterID) || 1));
  const delay = Math.max(1_000, Math.trunc(Number(delayMs) || 1_000));
  const spread = Math.max(250, Math.min(4_000, Math.floor(delay * 0.2)));
  return stableHash32(`${normalizedID}:operation-step`) % (spread + 1);
}

function configuredCycleIntervalMs() {
  try {
    const configured = Number(require("./playerBotConfigurationRuntime").getSettings().addonCycleIntervalMs);
    return Number.isSafeInteger(configured) && configured >= 30_000
      ? Math.min(24 * 60 * 60 * 1000, configured)
      : CYCLE_INTERVAL_MS;
  } catch {
    return CYCLE_INTERVAL_MS;
  }
}

async function scheduleManyBounded(jobs) {
  if (!Array.isArray(jobs) || !jobs.length) return 0;
  let scheduled = 0;
  if (typeof durableScheduler.scheduleMany === "function") {
    for (let offset = 0; offset < jobs.length; offset += MAX_SCHEDULER_BATCH_SIZE) {
      const batch = jobs.slice(offset, offset + MAX_SCHEDULER_BATCH_SIZE);
      const result = await durableScheduler.scheduleMany(batch);
      scheduled += Number(result && result.scheduled) || 0;
    }
    return scheduled;
  }
  for (const job of jobs) {
    await durableScheduler.schedule(job);
    scheduled += 1;
  }
  return scheduled;
}

function createDirectorThinkJob(characterID, sequence, dueAtMs) {
  const id = Math.trunc(Number(characterID));
  const nextSequence = Math.max(0, Math.trunc(Number(sequence) || 0));
  return {
    jobID: `playerbots:director-think:${id}:${nextSequence}`,
    type: DIRECTOR_THINK_JOB_TYPE,
    dueAtMs: Math.max(Date.now() + 1, Math.trunc(Number(dueAtMs) || Date.now() + directorThinkDelayMs(id, nextSequence))),
    payload: { characterID: id, sequence: nextSequence },
  };
}

async function scheduleDirectorThinkStep(characterID, sequence, dueAtMs = null) {
  if (!durableScheduler) throw new Error("PLAYERBOT_SCHEDULER_NOT_BOUND");
  const id = Math.trunc(Number(characterID));
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("PLAYERBOT_DIRECTOR_THINK_BOT_REQUIRED");
  const nextSequence = Math.max(0, Math.trunc(Number(sequence) || 0));
  const due = Number(dueAtMs) > 0
    ? Number(dueAtMs)
    : Date.now() + directorThinkDelayMs(id, nextSequence);
  return durableScheduler.schedule(createDirectorThinkJob(id, nextSequence, due));
}

async function ensurePendingDirectorThinkJobs(bots = null) {
  if (!durableScheduler) throw new Error("PLAYERBOT_SCHEDULER_NOT_BOUND");
  const roster = Array.isArray(bots) ? bots : getPlayerBotRuntime().listBots();
  const space = require("./playerBotSpaceRuntime");
  // The director process gives out jobs: per-pilot think jobs are retired.
  const eligibleIDs = directorProcessOwnsWork() ? new Set() : new Set(space.getConnectionPlan(roster).characterIDs);
  const jobs = await durableScheduler.list({ type: DIRECTOR_THINK_JOB_TYPE, states: ["scheduled", "running"] });
  const pending = new Set();
  const sequences = new Map();
  const staleScheduled = [];
  for (const job of jobs) {
    if (!job || job.type !== DIRECTOR_THINK_JOB_TYPE) continue;
    const id = Math.trunc(Number(job.payload && job.payload.characterID) || 0);
    const sequence = Math.trunc(Number(job.payload && job.payload.sequence) || 0);
    if (id > 0) sequences.set(id, Math.max(sequences.get(id) ?? -1, sequence));
    if (id > 0 && job.state === "scheduled" && !eligibleIDs.has(id)) {
      staleScheduled.push(job.jobID);
      continue;
    }
    if (id > 0 && ["scheduled", "running"].includes(job.state)) pending.add(id);
  }
  if (staleScheduled.length) {
    if (typeof durableScheduler.cancelMany === "function") await durableScheduler.cancelMany(staleScheduled);
    else for (const jobID of staleScheduled) await durableScheduler.cancel(jobID);
  }
  const missing = [];
  for (const bot of roster) {
    const id = Math.trunc(Number(bot && bot.characterID) || 0);
    if (id <= 0 || !eligibleIDs.has(id) || pending.has(id)) continue;
    const sequence = (sequences.get(id) ?? -1) + 1;
    const dueAtMs = Date.now() + directorThinkDelayMs(id, sequence);
    missing.push(createDirectorThinkJob(id, sequence, dueAtMs));
    sequences.set(id, sequence);
    pending.add(id);
  }
  if (!missing.length) return { bots: eligibleIDs.size, roster: roster.length, scheduled: 0, pending: pending.size, cancelled: staleScheduled.length };
  const scheduled = await scheduleManyBounded(missing);
  return { bots: eligibleIDs.size, roster: roster.length, scheduled, pending: pending.size, cancelled: staleScheduled.length };
}

async function runIdleRosterDirectorBatch(roster, options = {}) {
  if (directorAssignmentBatchPromise) return directorAssignmentBatchPromise;
  const nowMs = Number(options.nowMs) || Date.now();
  const minimumIntervalMs = Math.max(0, Number(options.minimumIntervalMs ?? DIRECTOR_ASSIGNMENT_BATCH_MIN_INTERVAL_MS) || 0);
  if (nowMs - directorAssignmentBatchStartedAtMs < minimumIntervalMs) return null;

  const knownBots = Array.isArray(roster) ? roster : [];
  const isConnectedForWork = typeof options.isConnectedForWork === "function"
    ? options.isConnectedForWork
    : (characterID, bots) => require("./playerBotSpaceRuntime").isBotConnectedForWork(characterID, bots);
  const connectedBots = knownBots.filter((bot) => {
    const characterID = Math.trunc(Number(bot && bot.characterID) || 0);
    return characterID > 0 && isConnectedForWork(characterID, knownBots);
  });
  if (!connectedBots.length) return null;

  const director = options.director || require("./playerBotDirectorRuntime");
  // Intruders and hostile pilots near armed bots (playerBotFightBackRuntime).
  if (!options.director) {
    try { require("./playerBotFightBackRuntime").scanIntruders(nowMs); } catch (_) { /* never blocks the director */ }
    try { require("./playerBotBrainBridge").start(); } catch (_) { /* the brain is optional */ }
  }
  directorAssignmentBatchStartedAtMs = nowMs;
  const batch = Promise.resolve().then(() => director.runDirector(connectedBots, {
    allBots: knownBots,
    skipGlobalMaintenance: true,
  }));
  directorAssignmentBatchPromise = batch;
  try {
    return await batch;
  } finally {
    if (directorAssignmentBatchPromise === batch) directorAssignmentBatchPromise = null;
  }
}

async function wakeDirectorThinkStep(characterID) {
  const id = Math.trunc(Number(characterID) || 0);
  if (id <= 0 || !durableScheduler) return { scheduled: false, reason: "scheduler-unavailable" };
  if (activeDirectorThinkWakes.has(id)) return activeDirectorThinkWakes.get(id);
  const waking = (async () => {
    const jobs = await durableScheduler.list({
      type: DIRECTOR_THINK_JOB_TYPE,
      payload: { characterID: id },
    });
    const ownJobs = jobs.filter((job) => job && job.type === DIRECTOR_THINK_JOB_TYPE &&
      Number(job.payload && job.payload.characterID) === id);
    if (ownJobs.some((job) => job.state === "running")) {
      return { scheduled: false, reason: "think-already-running" };
    }
    for (const job of ownJobs) {
      if (job.state === "scheduled") await durableScheduler.cancel(job.jobID);
    }
    const sequence = ownJobs.reduce((maximum, job) =>
      Math.max(maximum, Math.trunc(Number(job.payload && job.payload.sequence) || 0)), -1) + 1;
    const job = await scheduleDirectorThinkStep(id, sequence, Date.now() + 1_000);
    return { scheduled: true, jobID: job.jobID };
  })();
  activeDirectorThinkWakes.set(id, waking);
  try {
    return await waking;
  } finally {
    if (activeDirectorThinkWakes.get(id) === waking) activeDirectorThinkWakes.delete(id);
  }
}

function getPlayerBotRuntime() {
  return require("./playerBotRuntime");
}

function getAutonomySnapshot() {
  repo.ensureTable(TABLE);
  const result = repo.read(TABLE, "/_autonomy");
  return result.success && result.data && typeof result.data === "object"
    ? result.data
    : null;
}

function flushRowsSyncOrTable(targetRepo, table, rowKeys) {
  if (Array.isArray(rowKeys) && rowKeys.length > 0) {
    if (targetRepo && typeof targetRepo.flushRowsSync === "function") {
      try {
        return targetRepo.flushRowsSync(table, rowKeys);
      } catch (err) {
        if (err && err.code === "GAMESTORE_SAVE_CALL_REFUSED") {
          return { success: true, flushed: false, deferredToGroupSave: true };
        }
        throw err;
      }
    }
    if (targetRepo && targetRepo.domain === "service:playerbots") {
      try {
        const gs = require("../../gameStore");
        if (
          gs &&
          typeof gs.flushRowsSync === "function" &&
          typeof gs.read === "function" &&
          targetRepo.read(table, "/").data === gs.read(table, "/").data
        ) {
          return gs.flushRowsSync(table, rowKeys);
        }
      } catch (err) {
        if (err && err.code === "GAMESTORE_SAVE_CALL_REFUSED") {
          return { success: true, flushed: false, deferredToGroupSave: true };
        }
      }
    }
  }
  try {
    return targetRepo.flushTableSync(table);
  } catch (err) {
    if (err && err.code === "GAMESTORE_SAVE_CALL_REFUSED") {
      return { success: true, flushed: false, deferredToGroupSave: true };
    }
    throw err;
  }
}

function readCharacterRecord(characterID, characterState = require("../character/characterState")) {
  const reader = characterState && (
    characterState.peekCharacterRecord ||
    characterState.readSharedCharacterRecord ||
    characterState.getCharacterRecord
  );
  return (typeof reader === "function" ? reader(characterID) : null) || {};
}

function saveAutonomySnapshot(snapshot) {
  const result = repo.write(TABLE, "/_autonomy", snapshot);
  if (!result.success) {
    throw new Error(result.errorMsg || "PLAYERBOT_AUTONOMY_WRITE_FAILED");
  }
  const flush = flushRowsSyncOrTable(repo, TABLE, ["_autonomy"]);
  if (!flush || flush.success !== true) {
    throw new Error(flush && flush.errorMsg || "PLAYERBOT_AUTONOMY_FLUSH_FAILED");
  }
  return snapshot;
}

function isExternalAddonMode() {
  const mode = String(process.env.EVEJS_PLAYER_BOTS_ADDON_MODE || "auto").trim().toLowerCase();
  const token = String(process.env.EVEJS_PLAYER_BOTS_ADDON_TOKEN || "").trim();
  return mode !== "disabled" && token.length >= 32;
}

function createCycleJob(cycleAtMs) {
  return {
    jobID: `${JOB_ID_PREFIX}${cycleAtMs}`,
    type: JOB_TYPE,
    dueAtMs: cycleAtMs,
    payload: { scheduledAtMs: cycleAtMs },
  };
}

async function scheduleNextCycle(dueAtMs = Date.now() + configuredCycleIntervalMs()) {
  if (!durableScheduler) throw new Error("PLAYERBOT_SCHEDULER_NOT_BOUND");
  const normalizedDueAtMs = Math.max(Date.now() + 1, Math.trunc(Number(dueAtMs)));
  return durableScheduler.schedule(createCycleJob(normalizedDueAtMs));
}

function setShortRouteAttemptAtMs(taskID, nextAttemptAtMs) {
  const key = String(taskID || "").trim().toUpperCase();
  if (!key || !repo || typeof repo.read !== "function" || typeof repo.write !== "function") return false;
  const recordPath = `/_taskRecords/${key}`;
  const existing = repo.read(TABLE, recordPath);
  if (existing && existing.success && existing.data && existing.data.status === "queued") {
    repo.write(TABLE, recordPath, { ...existing.data, nextAttemptAtMs });
    return true;
  }
  return false;
}

async function scheduleNavigationTask(taskID, dueAtMs = Date.now() + 1000) {
  if (!durableScheduler) throw new Error("PLAYERBOT_SCHEDULER_NOT_BOUND");
  const normalizedTaskID = String(taskID || "").trim().toUpperCase();
  if (!normalizedTaskID) throw new Error("PLAYERBOT_NAVIGATION_TASK_ID_REQUIRED");
  const normalizedDueAtMs = Math.max(Date.now() + 1, Math.trunc(Number(dueAtMs)));
  const payload = { taskID: normalizedTaskID };
  try {
    const task = require("./playerBotTaskRuntime").getTask(normalizedTaskID) || {};
    const pilotID = Math.trunc(Number(task.characterID || (task.payload && task.payload.characterID) || (task.provider && task.provider.characterID)) || 0);
    if (pilotID > 0 && urgentPilot(pilotID)) payload.urgent = true;
  } catch (_) { /* not urgent */ }
  return durableScheduler.schedule({
    jobID: `playerbots:navigation:${normalizedTaskID}:${normalizedDueAtMs}`,
    type: NAVIGATION_JOB_TYPE,
    dueAtMs: normalizedDueAtMs,
    payload,
  });
}

async function ensureNavigationTask(taskID, dueAtMs = null) {
  if (!durableScheduler) throw new Error("PLAYERBOT_SCHEDULER_NOT_BOUND");
  const normalizedTaskID = String(taskID || "").trim().toUpperCase();
  const taskRuntime = require("./playerBotTaskRuntime");
  const task = taskRuntime.getTask(normalizedTaskID);
  if (!task || task.kind !== "playerbot.space.route" || task.status !== "queued") {
    return { scheduled: false, reason: "task-not-queued" };
  }
  const jobs = await durableScheduler.list({
    type: NAVIGATION_JOB_TYPE,
    payload: { taskID: normalizedTaskID },
    states: ["scheduled", "running"],
  });
  const pending = jobs.find((job) =>
    job && job.type === NAVIGATION_JOB_TYPE &&
    String(job.payload && job.payload.taskID || "").toUpperCase() === normalizedTaskID &&
    ["scheduled", "running"].includes(job.state),
  );
  if (pending) return { scheduled: false, jobID: pending.jobID };
  const requestedDueAtMs = Number(dueAtMs);
  const nextAttemptAtMs = Number(task.nextAttemptAtMs) || 0;
  const minLeadMs = task.progress && task.progress.stage === "gate-traffic-control" ? 100 : 1000;
  const due = Math.max(Date.now() + minLeadMs, requestedDueAtMs > 0 ? requestedDueAtMs : 0, nextAttemptAtMs);
  const job = await scheduleNavigationTask(normalizedTaskID, due);
  return { scheduled: true, jobID: job.jobID };
}

async function ensurePendingNavigationTasks() {
  // All queued routes, not just the first 100: after a restart a route left
  // without a wake-up job would otherwise never move again.
  const taskRuntime = require("./playerBotTaskRuntime");
  const tasks = typeof taskRuntime.listQueuedTasksOfKind === "function"
    ? taskRuntime.listQueuedTasksOfKind("playerbot.space.route")
    : taskRuntime.listTasks({ status: "queued", limit: 100 }).filter((task) => task.kind === "playerbot.space.route");
  const jobs = await durableScheduler.list({ type: NAVIGATION_JOB_TYPE, states: ["scheduled", "running"] });
  const pending = new Set(jobs
    .filter((job) => job && job.type === NAVIGATION_JOB_TYPE && ["scheduled", "running"].includes(job.state))
    .map((job) => String(job.payload && job.payload.taskID || "").toUpperCase()));
  let scheduled = 0;
  for (const task of tasks) {
    const taskID = String(task.taskID || "").toUpperCase();
    if (!taskID || pending.has(taskID)) continue;
    const minLeadMs = task.progress && task.progress.stage === "gate-traffic-control" ? 100 : 1000;
    const dueAtMs = Math.max(Date.now() + minLeadMs, Number(task.nextAttemptAtMs) || 0);
    await scheduleNavigationTask(taskID, dueAtMs);
    pending.add(taskID);
    scheduled += 1;
  }
  return { pending: tasks.length, scheduled };
}

const FLEET_WAIT_RETRY_MS = 3_000;

function commanderWaitsForFleet(characterID) {
  try {
    const fleets = require("./playerBotFleetCommandRuntime");
    const character = readCharacterRecord(Number(characterID));
    const docked = Number(character.stationID || character.structureID) > 0;
    return fleets.commanderShouldWait(characterID, docked ? "undock" : "jump",
      docked ? "" : String(Number(character.solarSystemID) || 0)) === true;
  } catch (_) {
    return false;
  }
}

// A route whose task has not changed (no jump, no undock, no lease) for this
// long is stuck: the navigation step below re-queues itself silently whenever
// the pilot looks busy (a pending interruption, another task, a local-defense
// lease or no provider), and nothing else ever ends the route. Stop the
// pilot's operation, as the dashboard's Stop does, so the director can give
// it new work, and log why the route could not move.
const ROUTE_STALL_MS = 60 * 60 * 1000;

function routeStallBlockers(characterID) {
  const id = Number(characterID);
  const blockers = [];
  try {
    const interruptions = require("./playerBotInterruptRuntime");
    if (interruptions.hasPending(id)) blockers.push(`pending interruption ${interruptions.pending(id)?.pending?.kind || ""}`.trim());
    if (interruptions.isBusy(id)) blockers.push("interruption in progress");
  } catch (_) { /* unavailable */ }
  try { if (require("./playerBotLocalDefenseAdapter").hasLease(id)) blockers.push("local-defense lease"); } catch (_) { /* unavailable */ }
  try {
    const bot = getPlayerBotRuntime().getBotByCharacterID(id);
    if (!bot) blockers.push("pilot not in roster");
    else {
      if (bot.currentTask) blockers.push(`busy with task ${bot.currentTask}`);
      if (bot.status === "paused" || bot.autonomyPaused === true) blockers.push("paused");
    }
  } catch (_) { /* unavailable */ }
  return blockers.length ? blockers.join(", ") : "none found";
}

function releaseStalledRoute(task) {
  const updatedAtMs = Date.parse(task && (task.updatedAt || task.createdAt) || "");
  if (!task || task.kind !== "playerbot.space.route" || task.status !== "queued" ||
      !Number.isFinite(updatedAtMs) || Date.now() - updatedAtMs < ROUTE_STALL_MS) return null;
  const characterID = Number(task.resourceOwnerCharacterID) || 0;
  const minutes = Math.round((Date.now() - updatedAtMs) / 60000);
  const blockers = routeStallBlockers(characterID);
  const bot = characterID ? getPlayerBotRuntime().getBotByCharacterID(characterID) : null;
  let stopped = null;
  try {
    const operation = bot ? require("./playerBotOperationRuntime").getOperation(characterID) : null;
    if (operation && String(operation.routeTaskID || "").toUpperCase() === String(task.taskID).toUpperCase()) {
      stopped = require("./playerBotOperationRuntime").stopOperation(bot.characterName);
    }
  } catch (error) {
    stopped = { success: false, message: error.message };
  }
  const tasks = require("./playerBotTaskRuntime");
  if (tasks.getTask(task.taskID)?.status === "queued") tasks.cancelTask(task.taskID);
  require("../../utils/logger").warn(
    `[PlayerBots] Route ${task.taskID} char=${characterID} made no progress for ${minutes} min ` +
      `(stage ${task.progress && task.progress.stage || "none"}; blockers: ${blockers}); ` +
      `${stopped ? `stopped its operation: ${String(stopped.message || "").slice(0, 120)}` : "cancelled the route"}.`,
  );
  return { processed: true, stalled: true, taskID: task.taskID, blockers };
}

async function handleNavigationJob(job = {}) {
  const taskID = String(job && job.payload && job.payload.taskID || "").trim().toUpperCase();
  if (!taskID) return { processed: false, reason: "missing-task-id" };
  const tasks = require("./playerBotTaskRuntime");
  const queuedTask = tasks.getTask(taskID);
  const stalled = await releaseStalledRouteDurable(queuedTask);
  if (stalled) return stalled;
  const interruptions = require("./playerBotInterruptRuntime");
  if (queuedTask && (interruptions.isBusy(queuedTask.resourceOwnerCharacterID) || interruptions.hasPending(queuedTask.resourceOwnerCharacterID))) {
    await scheduleNavigationTask(taskID, Date.now() + 1000);
    return { processed: false, reason: "pilot-emergency-or-step-in-progress" };
  }
  if (!queuedTask || queuedTask.kind !== "playerbot.space.route" || queuedTask.status !== "queued") {
    return { processed: false, reason: "task-not-queued" };
  }
  // A bot fleet commander waits for its pilots before it undocks and in each
  // system before it moves on, so a hauler never outruns its escort.
  if (commanderWaitsForFleet(queuedTask.resourceOwnerCharacterID)) {
    await scheduleNavigationTask(taskID, Date.now() + FLEET_WAIT_RETRY_MS);
    return { processed: false, reason: "waiting-for-fleet" };
  }
  const claimOptions = {
    supportedKinds: ["playerbot.space.route"],
    taskID,
  };
  const assignment = typeof tasks.claimNextTaskDurable === "function"
    ? await tasks.claimNextTaskDurable(claimOptions)
    : tasks.claimNextTask(claimOptions);
  if (!assignment) {
    const owner = getPlayerBotRuntime().listBots().find((bot) =>
      Number(bot.characterID) === Number(queuedTask.resourceOwnerCharacterID),
    );
    if (owner && owner.status !== "paused" && owner.autonomyPaused !== true) {
      const retryDueAtMs = Number(queuedTask.nextAttemptAtMs) > Date.now()
        ? Math.min(Date.now() + NAVIGATION_RETRY_DELAY_MS, Number(queuedTask.nextAttemptAtMs))
        : Date.now() + NAVIGATION_RETRY_DELAY_MS;
      await scheduleNavigationTask(taskID, retryDueAtMs);
    }
    return { processed: false, reason: owner ? "provider-unavailable" : "provider-missing" };
  }

  const { task, provider } = assignment;
  try {
    if (Number(task.resourceOwnerCharacterID) !== Number(provider.characterID)) {
      throw new Error("PLAYERBOT_ROUTE_OWNER_MISMATCH");
    }
    // Quiet travel: no real player on or near the route, so the bot stays
    // docked for the trip time and is then moved, docked, near the destination.
    let result = null;
    try { result = require("./playerBotQuietTravelRuntime").step(provider, task); } catch (error) {
      require("../../utils/logger").warn(`[PlayerBots] Quiet travel skipped task=${taskID}: ${String(error && error.message || error).slice(0, 160)}`);
      result = null;
    }
    if (!result) {
      result = require("./playerBotSpaceRuntime").advanceSystemRoute(
        provider,
        task.payload && task.payload.destinationSystemID,
      );
    }
    if (!result || result.success !== true) throw new Error(result && result.message || "PLAYERBOT_ROUTE_STEP_FAILED");
    if (result.completed === true) {
      const completionPayload = {
        ...(result.result && typeof result.result === "object" ? result.result : {}),
        destinationSystemID: Number(task.payload.destinationSystemID),
        systemIDs: Array.isArray(task.payload.plannedSystemIDs)
          ? task.payload.plannedSystemIDs
          : result.result && result.result.systemIDs || [],
        hops: Number(task.payload.plannedHopCount) || Number(result.result && result.result.hops) || 0,
        routeRisk: task.payload.routeRisk || null,
      };
      const completion = typeof tasks.completeTaskDurable === "function"
        ? await tasks.completeTaskDurable(task.taskID, task.leaseToken, completionPayload)
        : tasks.completeTask(task.taskID, task.leaseToken, completionPayload);
      return { processed: completion.success, completed: completion.success, taskID };
    }
    const isGateTrafficControl = Boolean(result.progress && result.progress.stage === "gate-traffic-control");
    const requestedDelayMs = Math.trunc(Number(result.delayMs) || 0);
    const shortDelayMs = Math.max(150, Math.min(300, requestedDelayMs || 150));
    const deferOptions = {
      delayMs: isGateTrafficControl ? shortDelayMs : result.delayMs,
      progress: result.progress,
    };
    const shortDueAtMs = isGateTrafficControl ? Date.now() + shortDelayMs : 0;
    const deferPending = typeof tasks.deferTaskDurable === "function"
      ? tasks.deferTaskDurable(task.taskID, task.leaseToken, deferOptions)
      : tasks.deferTask(task.taskID, task.leaseToken, deferOptions);
    if (isGateTrafficControl && typeof setShortRouteAttemptAtMs === "function") {
      setShortRouteAttemptAtMs(task.taskID, shortDueAtMs);
    }
    const deferred = await deferPending;
    if (deferred.success) {
      if (isGateTrafficControl && typeof setShortRouteAttemptAtMs === "function") {
        setShortRouteAttemptAtMs(task.taskID, shortDueAtMs);
      }
      const nextDueAtMs = isGateTrafficControl
        ? shortDueAtMs
        : deferred.task.nextAttemptAtMs;
      await scheduleNavigationTask(task.taskID, nextDueAtMs);
    }
    return { processed: deferred.success, deferred: deferred.success, taskID, message: result.message };
  } catch (error) {
    const failure = typeof tasks.failTaskDurable === "function"
      ? await tasks.failTaskDurable(task.taskID, task.leaseToken, error)
      : tasks.failTask(task.taskID, task.leaseToken, error);
    if (failure.success && failure.task && failure.task.status === "queued") {
      await scheduleNavigationTask(taskID, Date.now() + NAVIGATION_RETRY_DELAY_MS);
    }
    const log = require("../../utils/logger");
    log.warn(
      `[PlayerBots] Route step failed task=${taskID} char=${provider.characterID} ` +
        `failureCount=${failure.task && failure.task.failureCount || 0}: ${error.message}`,
    );
    return { processed: failure.success, failed: true, taskID, message: error.message };
  }
}

// A pilot in a system a player can see: its steps jump the scheduler queue
// (payload.urgent), so it reacts in seconds, not behind out-of-sight work.
function urgentPilot(characterID) {
  try {
    const record = readCharacterRecord(characterID);
    const systemID = Math.trunc(Number(record.solarSystemID) || 0);
    if (!systemID) return false;
    const watched = require("./playerBotQuietTravelRuntime").playerSystems();
    return watched.has(systemID);
  } catch (_) {
    return false;
  }
}

function createIndustryCycleStepJob(characterID, dueAtMs = Date.now() + 1000) {
  const normalizedID = Math.trunc(Number(characterID));
  if (!Number.isSafeInteger(normalizedID) || normalizedID <= 0) throw new Error("PLAYERBOT_INDUSTRY_CYCLE_BOT_REQUIRED");
  const normalizedDueAtMs = Math.max(Date.now() + 1, Math.trunc(Number(dueAtMs)));
  const payload = { characterID: normalizedID };
  if (urgentPilot(normalizedID)) payload.urgent = true;
  return {
    jobID: `playerbots:industry-cycle:${normalizedID}:${normalizedDueAtMs}`,
    type: INDUSTRY_CYCLE_JOB_TYPE,
    dueAtMs: normalizedDueAtMs,
    payload,
  };
}

async function scheduleIndustryCycleStep(characterID, dueAtMs = Date.now() + 1000) {
  if (!durableScheduler) throw new Error("PLAYERBOT_SCHEDULER_NOT_BOUND");
  return durableScheduler.schedule(createIndustryCycleStepJob(characterID, dueAtMs));
}

async function ensureIndustryCycleStep(characterID, dueAtMs = null) {
  if (!durableScheduler) throw new Error("PLAYERBOT_SCHEDULER_NOT_BOUND");
  const normalizedID = Math.trunc(Number(characterID));
  const jobs = await durableScheduler.list({
    type: INDUSTRY_CYCLE_JOB_TYPE,
    payload: { characterID: normalizedID },
    states: ["scheduled", "running"],
  });
  const pending = jobs.find((job) =>
    job && job.type === INDUSTRY_CYCLE_JOB_TYPE &&
    Number(job.payload && job.payload.characterID) === normalizedID &&
    ["scheduled", "running"].includes(job.state),
  );
  if (pending) return { scheduled: false, jobID: pending.jobID };
  const job = await scheduleIndustryCycleStep(
    normalizedID,
    Number(dueAtMs) > 0
      ? dueAtMs
      : Date.now() + 1_000 + botStepJitterMs(normalizedID, 5_000),
  );
  return { scheduled: true, jobID: job.jobID };
}

const industryWakeLanes = new Map();
async function wakeIndustryCycleStep(characterID, options = {}) {
  if (!durableScheduler) return;
  const id=Number(characterID);
  if(industryWakeLanes.has(id))return industryWakeLanes.get(id);
  const wake=(async()=>{
    const dueAtMs=Date.now()+(options.immediate===true?250:1000);
    const jobs=await durableScheduler.list({type:INDUSTRY_CYCLE_JOB_TYPE,payload:{characterID:id},states:["scheduled","running"]});
    const current=jobs.filter(j=>j&&j.type===INDUSTRY_CYCLE_JOB_TYPE&&Number(j.payload?.characterID)===id&&
      ["scheduled","running"].includes(j.state)).sort((a,b)=>a.dueAtMs-b.dueAtMs)[0];
    if(current){
      const result=await durableScheduler.wakeEarlier(current.jobID,dueAtMs,{urgent:options.immediate===true||urgentPilot(id)});
      if(result&&["scheduled","running"].includes(result.state))return result;
    }
    return ensureIndustryCycleStep(id,dueAtMs);
  })();
  industryWakeLanes.set(id,wake);
  try{return await wake;}finally{if(industryWakeLanes.get(id)===wake)industryWakeLanes.delete(id);}
}

async function ensurePendingIndustryCycles() {
  require("./playerBotLocalDefenseAdapter").maintain();
  const operationRuntime = require("./playerBotOperationRuntime");
  const cycleRuntime = require("./playerBotIndustryCycleRuntime");
  // Recover accepted emergency intents before enumerating schedulable work.
  for (const id of require("./playerBotInterruptRuntime").pendingIDs()) operationRuntime.drainInterruptions(id);
  const cycles = [
    ...(typeof cycleRuntime.listActiveCycleRecords === "function"
      ? cycleRuntime.listActiveCycleRecords() : cycleRuntime.listActiveCycles()),
    ...(typeof operationRuntime.listActiveOperationRecords === "function"
      ? operationRuntime.listActiveOperationRecords() : operationRuntime.listActiveOperations()),
  ];
  const activeByCharacter = new Map();
  for (const id of Object.keys(require("./playerBotLocalDefenseAdapter").snapshot().leases)) activeByCharacter.set(Number(id), { characterID:Number(id) });
  for (const cycle of cycles) {
    const characterID = Math.trunc(Number(cycle && cycle.characterID) || 0);
    if (characterID > 0 && !activeByCharacter.has(characterID)) {
      activeByCharacter.set(characterID, cycle);
    }
  }
  const jobs = await durableScheduler.list({ type: INDUSTRY_CYCLE_JOB_TYPE, states: ["scheduled", "running"] });
  const pending = new Set(jobs
    .filter((job) => job && job.type === INDUSTRY_CYCLE_JOB_TYPE &&
      ["scheduled", "running"].includes(job.state))
    .map((job) => Math.trunc(Number(job.payload && job.payload.characterID) || 0)));
  const missing = [];
  for (const characterID of activeByCharacter.keys()) {
    if (pending.has(characterID)) continue;
    missing.push(createIndustryCycleStepJob(
      characterID,
      Date.now() + 1_000 + botStepJitterMs(characterID, 5_000),
    ));
    pending.add(characterID);
  }
  const scheduled = await scheduleManyBounded(missing);
  return { active: activeByCharacter.size, scheduled };
}

async function ensureActiveBotStep(characterID, options = {}) {
  const normalizedID = Math.trunc(Number(characterID) || 0);
  if (!normalizedID) return { scheduled: false, reason: "missing-character-id" };
  const operation = require("./playerBotOperationRuntime").getOperation(normalizedID);
  const cycle = require("./playerBotIndustryCycleRuntime").getCycle(normalizedID);
  const operationActive = operation && ["active", "holding"].includes(operation.status);
  const cycleActive = cycle && ["active", "holding"].includes(cycle.status);
  if (!operationActive && !cycleActive) return { scheduled: false, reason: "no-active-work" };
  if (!durableScheduler) throw new Error("PLAYERBOT_SCHEDULER_NOT_BOUND");
  const ignoreJobID = String(options.ignoreRunningJobID || "");
  const jobs = await durableScheduler.list({
    type: INDUSTRY_CYCLE_JOB_TYPE,
    payload: { characterID: normalizedID },
    states: ["scheduled", "running"],
  });
  const pending = jobs.find((job) =>
    job && job.type === INDUSTRY_CYCLE_JOB_TYPE &&
    Number(job.payload && job.payload.characterID) === normalizedID &&
    job.jobID !== ignoreJobID && ["scheduled", "running"].includes(job.state),
  );
  if (pending) return { scheduled: false, jobID: pending.jobID };
  const job = await scheduleIndustryCycleStep(
    normalizedID,
    Date.now() + 1_000 + botStepJitterMs(normalizedID, 5_000),
  );
  return { scheduled: true, jobID: job.jobID };
}

async function handleIndustryCycleJob(job = {}) {
  const characterID = Math.trunc(Number(job && job.payload && job.payload.characterID));
  if (!characterID) return { processed: false, reason: "missing-character-id" };
  const playerBots = getPlayerBotRuntime();
  const roster = typeof playerBots.getPlanningRoster === "function"
    ? playerBots.getPlanningRoster() : playerBots.listBots();
  const connectionSpace = require("./playerBotSpaceRuntime");
  // Cleanup must also run outside the connection window; otherwise a disconnected
  // responder retains its durable lease until its next scheduled login.
  // A nap lasts until the step runs, however late; a real sleep (sim trip,
  // build, hold) is checked below and still reschedules to its wake time.
  try { require("./playerBotDormancyRuntime").clearNap(characterID); } catch (_) { /* naps are optional */ }
  let connectedForWork = connectionSpace.isBotConnectedForWork(characterID, roster);
  if (!connectedForWork && directorProcessOwnsWork()) {
    // Work sleeping between steps (playerBotDormancyRuntime) waits offline
    // until it wakes; then the pilot connects for the step.
    const sleep = sleepingWork(characterID);
    if (sleep && sleep.wakeAtMs > Date.now() + 1_000) {
      const next = await scheduleIndustryCycleStep(characterID, sleep.wakeAtMs);
      return { processed: false, dormant: true, nextAttemptAtMs: next.dueAtMs };
    }
    if (hasRunningWork(characterID)) {
      connectionSpace.admitForWork([characterID]);
      connectedForWork = connectionSpace.isBotConnectedForWork(characterID, roster);
    }
  }
  const rescueStep = await require("./playerBotLocalDefenseAdapter").advance(characterID, { unavailable: !connectedForWork });
  if (!connectedForWork) {
    const dueAtMs = connectionSpace.nextBotConnectionAtMs(characterID, roster) || Date.now() + 60_000;
    const deferred = await scheduleIndustryCycleStep(characterID, Math.max(Date.now() + 5_000, dueAtMs));
    return { processed: false, deferred: true, reason: "outside-connection-window", nextAttemptAtMs: deferred.dueAtMs };
  }
  // One step job per bot drives whichever durable operation it is running:
  // a generic operation (haul, mining) or the industry production cycle.
  const operations = require("./playerBotOperationRuntime");
  // Timed by job kind and stage for the performance record.
  const stepStartedAt = require("node:perf_hooks").performance.now();
  const isOperation = !rescueStep && operations.hasActiveOperation(characterID);
  let stepLabel = rescueStep ? { kind: "local-defense", stage: "rescue" } : null;
  if (!stepLabel) {
    try {
      const peek = isOperation ? operations.peekOperation(characterID) : require("./playerBotIndustryCycleRuntime").peekCycle(characterID);
      stepLabel = { kind: isOperation ? (peek && peek.kind) : "industry", stage: peek && peek.stage };
    } catch (_) { stepLabel = { kind: "?", stage: "?" }; }
  }
  const result = rescueStep || (isOperation
    ? await operations.advanceOperation(characterID)
    : await require("./playerBotIndustryCycleRuntime").advanceCycle(characterID));
  try {
    require("./playerBotPerfLogRuntime").noteStep(stepLabel.kind, stepLabel.stage,
      require("node:perf_hooks").performance.now() - stepStartedAt, { characterID });
  } catch (_) { /* record only */ }
  if (result && result.done) {
    // Chain straight into the next job instead of idling until the next
    // five-minute autonomy cycle.
    try {
      const bot = playerBots.getBotByCharacterID(characterID);
      if (bot && directorProcessOwnsWork()) {
        require("./playerBotDirectorProcessRuntime").noteIdle(characterID);
      } else if (bot) {
        await require("./playerBotDirectorRuntime").runDirector([bot], {
          allBots: roster,
          skipGlobalMaintenance: true,
        });
      }
    } catch (error) {
      require("../../utils/logger").warn(`[PlayerBots] Follow-up assignment failed char=${characterID}: ${error.message}`);
    }
    try {
      await ensureActiveBotStep(characterID, { ignoreRunningJobID: job.jobID });
    } catch (error) {
      require("../../utils/logger").warn(
        `[PlayerBots] Could not schedule follow-up work after a completed step char=${characterID}: ${error.message}`,
      );
    }
    return { processed: true, done: true };
  }
  const delayMs = Math.max(1000, Math.trunc(Number(result && result.delayMs) || 5000));
  const staggerMs = botStepJitterMs(characterID, delayMs);
  // The work sleeps now: the pilot logs off until it wakes. A docked step
  // that will really start 30 s or more from now (its delay plus how late
  // steps start at the moment) is a nap (playerBotDormancyRuntime).
  if (directorProcessOwnsWork() && !rescueStep) {
    try { require("./playerBotDormancyRuntime").nap(characterID, delayMs + staggerMs + stepLatenessMs); } catch (_) { /* naps are optional */ }
  }
  const sleep = directorProcessOwnsWork() && !rescueStep ? sleepingWork(characterID) : null;
  if (sleep) {
    connectionSpace.releaseAdmission(characterID);
    // A nap keeps the step's own time (it runs when the scheduler gets to
    // it); a sleep moves the step to its wake time.
    const dueAtMs = sleep.napOnly
      ? Date.now() + delayMs + staggerMs
      : require("./playerBotDormancyRuntime").nextStepAtMs(sleep, Date.now(), delayMs) + staggerMs;
    await scheduleIndustryCycleStep(characterID, dueAtMs);
    return { processed: true, delayMs: dueAtMs - Date.now(), sleeping: true };
  }
  await scheduleIndustryCycleStep(characterID, Date.now() + delayMs + staggerMs);
  return { processed: true, delayMs, staggerMs };
}

// Work sleeping offline where a player just arrived: its next step runs now
// instead of at its wake time, so the job is flown live from where it is.
async function wakeStep(characterID) {
  const result = await wakeIndustryCycleStep(characterID);
  return Boolean(result);
}

function activeWorkOf(characterID) {
  const opMod = require("./playerBotOperationRuntime");
  const cycMod = require("./playerBotIndustryCycleRuntime");
  const operation = typeof opMod.peekOperation === "function" ? opMod.peekOperation(characterID) : opMod.getOperation(characterID);
  const cycle = typeof cycMod.peekCycle === "function" ? cycMod.peekCycle(characterID) : cycMod.getCycle(characterID);
  return {
    operation: operation && ["active", "holding"].includes(operation.status) ? operation : null,
    cycle: cycle && ["active", "holding"].includes(cycle.status) ? cycle : null,
  };
}

function hasRunningWork(characterID) {
  const work = activeWorkOf(characterID);
  return Boolean(work.operation || work.cycle);
}

// The pilot's work, if it can sleep offline until its next step.
function sleepingWork(characterID) {
  try {
    if (require("./playerBotLocalDefenseAdapter").hasLease(characterID)) return null;
    const work = activeWorkOf(characterID);
    if (!work.operation && !work.cycle) return null;
    return require("./playerBotDormancyRuntime").check(characterID, work);
  } catch (_) { return null; }
}

function directorProcessOwnsWork() {
  try { return require("./playerBotDirectorProcessRuntime").enabled(); } catch (_) { return false; }
}

async function handleDirectorThinkJob(job = {}) {
  if (directorProcessOwnsWork()) return { processed: true, skipped: true, reason: "director-process" };
  const characterID = Math.trunc(Number(job && job.payload && job.payload.characterID) || 0);
  const sequence = Math.max(0, Math.trunc(Number(job && job.payload && job.payload.sequence) || 0));
  if (!characterID) return { processed: false, reason: "missing-character-id" };
  const playerBots = getPlayerBotRuntime();
  const roster = typeof playerBots.getPlanningRoster === "function"
    ? playerBots.getPlanningRoster() : playerBots.listBots();
  const bot = playerBots.getBotByCharacterID(characterID);
  if (!bot) return { processed: false, reason: "bot-not-in-roster" };
  const connectionSpace = require("./playerBotSpaceRuntime");
  if (!connectionSpace.isBotConnectedForWork(characterID, roster)) {
    const dueAtMs = connectionSpace.nextBotConnectionAtMs(characterID, roster) || Date.now() + 60_000;
    const nextJob = await scheduleDirectorThinkStep(
      characterID,
      sequence + 1,
      Math.max(Date.now() + 5_000, dueAtMs),
    );
    return { processed: true, skipped: true, reason: "outside-connection-window", characterID, nextThinkAtMs: nextJob.dueAtMs };
  }
  let directorSummary = null;
  try {
    directorSummary = await runIdleRosterDirectorBatch(roster);
    if (Number(directorSummary && directorSummary.assigned) > 0) {
      require("../../utils/logger").info(
        `[PlayerBots] Idle-roster director batch assigned=${Number(directorSummary.assigned) || 0} ` +
        `failures=${Number(directorSummary.failures) || 0} active=${Number(directorSummary.active) || 0}/` +
        `${Number(directorSummary.capacityLimit) || 0}.`,
      );
    }
    await ensureActiveBotStep(characterID);
  } catch (error) {
    require("../../utils/logger").warn(
      `[PlayerBots] Independent director think failed char=${characterID} sequence=${sequence}: ` +
        `${String(error && error.message || error).slice(0, 220)}`,
    );
  }
  const nextSequence = sequence + 1;
  const nextJob = await scheduleDirectorThinkStep(
    characterID,
    nextSequence,
    Date.now() + directorThinkDelayMs(characterID, nextSequence),
  );
  return {
    processed: true,
    characterID,
    sequence,
    assigned: Number(directorSummary && directorSummary.assigned) || 0,
    nextThinkAtMs: nextJob.dueAtMs,
  };
}

function summarizeSpecialties(bots, piSummary, tradeSummary, industrySummary) {
  const summary = {};
  for (const specialty of getPlayerBotRuntime().SPECIALTIES) {
    const team = bots.filter((bot) => bot.specialty === specialty.id);
    summary[specialty.id] = {
      bots: team.length,
      capabilityGap: `${ROLE_CAPABILITY_GAPS[specialty.id] || "no activity adapter"}; basic mining, PI, and manufacturing are cross-trained for every pilot`,
      planetaryColonies: Number(piSummary.coloniesBySpecialty && piSummary.coloniesBySpecialty[specialty.id]) || 0,
      extractorsRestarted: Number(piSummary.extractorsRestartedBySpecialty && piSummary.extractorsRestartedBySpecialty[specialty.id]) || 0,
      activeAutoSellPolicies: specialty.id === "trade" ? tradeSummary.activeSellPolicies : null,
      activeAutoBuyPolicies: specialty.id === "trade" ? tradeSummary.activeBuyPolicies : null,
      activeManufacturingPolicies: specialty.id === "industry" ? industrySummary.activePolicies : null,
    };
  }
  return summary;
}

const PENDING_CYCLES_CHECK_MS = 30 * 60_000;
let lastPendingCyclesCheckAt = 0;


async function releaseStalledRouteDurable(task) {
  const updatedAtMs = Date.parse(task && (task.updatedAt || task.createdAt) || "");
  if (!task || task.kind !== "playerbot.space.route" || task.status !== "queued" ||
      !Number.isFinite(updatedAtMs) || Date.now() - updatedAtMs < ROUTE_STALL_MS) return null;
  const characterID = Number(task.resourceOwnerCharacterID) || 0;
  const minutes = Math.round((Date.now() - updatedAtMs) / 60000);
  const blockers = routeStallBlockers(characterID);
  const bot = characterID ? getPlayerBotRuntime().getBotByCharacterID(characterID) : null;
  let stopped = null;
  try {
    const opRuntime = require("./playerBotOperationRuntime");
    const operation = bot
      ? (typeof opRuntime.peekOperation === "function" ? opRuntime.peekOperation(characterID) : opRuntime.getOperation(characterID))
      : null;
    if (operation && String(operation.routeTaskID || "").toUpperCase() === String(task.taskID).toUpperCase()) {
      stopped = opRuntime.stopOperation(bot.characterName);
    }
  } catch (error) {
    stopped = { success: false, message: error.message };
  }
  const tasks = require("./playerBotTaskRuntime");
  if (tasks.getTask(task.taskID)?.status === "queued") {
    if (typeof tasks.cancelTaskDurable === "function") await tasks.cancelTaskDurable(task.taskID);
    else tasks.cancelTask(task.taskID);
  }
  require("../../utils/logger").warn(
    `[PlayerBots] Route ${task.taskID} char=${characterID} made no progress for ${minutes} min ` +
      `(stage ${task.progress && task.progress.stage || "none"}; blockers: ${blockers}); ` +
      `${stopped ? `stopped its operation: ${String(stopped.message || "").slice(0, 120)}` : "cancelled the route"}.`,
  );
  return { processed: true, stalled: true, taskID: task.taskID, blockers };
}
async function runAutonomyCycle(options = {}) {
  const { yieldToEventLoop } = require("./playerBotWorkBudget");
  const cycleStartedAt = process.hrtime.bigint();
  // Time each part of the step for the performance record.
  const perfLog = require("./playerBotPerfLogRuntime");
  const clock = require("node:perf_hooks").performance;
  let partStartedAt = clock.now();
  const partPrefix = options.addonChunk === true && options.includeGlobalMaintenance !== true ? "pilot" : "global";
  const mark = (part) => {
    const nowMs = clock.now();
    try { perfLog.noteUpkeep(`${partPrefix}.${part}`, nowMs - partStartedAt); } catch (_) { /* record only */ }
    partStartedAt = nowMs;
  };
  const roster = Array.isArray(options.roster)
    ? options.roster
    : getPlayerBotRuntime().listBots();
  const requestedCharacterIDs = Array.isArray(options.characterIDs)
    ? new Set(options.characterIDs.map((characterID) => Math.trunc(Number(characterID) || 0)))
    : null;
  const bots = requestedCharacterIDs
    ? roster.filter((bot) => requestedCharacterIDs.has(Number(bot.characterID)))
    : roster;
  const addonChunk = options.addonChunk === true;
  const providerCharacterIDSet = addonChunk ? new Set(bots.map(bot => Number(bot.characterID))) : null;
  const includeGlobalMaintenance = !addonChunk || options.includeGlobalMaintenance === true;
  // The first add-on request is a preflight for the whole roster. Keep shared
  // provisioning, corporation ledgers and PI policy writes out of the parallel
  // per-pilot steps so concurrent chunks cannot overwrite one another.
  const globalBots = includeGlobalMaintenance ? (addonChunk ? roster : bots) : [];
  const cycleID = String(options.cycleID || Date.now());
  const taskCycleID = addonChunk
    ? `${cycleID}:${Number(bots[0] && bots[0].characterID) || 0}`
    : cycleID;
  const tasks = require("./playerBotTaskRuntime");
  const piRuntime = require("../planet/planetRuntimeStore");
  const tradeRuntime = require("./playerBotTradeRuntime");
  const planetaryExportRuntime = require("./playerBotPlanetaryRuntime");
  const industryRuntime = require("./playerBotIndustryRuntime");
  const taskKind = "planetary.extractor-maintenance";
  const initialAutoSellPolicies = tradeRuntime.listActiveAutoSellPolicies();
  const initialAutoBuyPolicies = tradeRuntime.listActiveAutoBuyPolicies();
  const piSummary = {
    botsVisited: 0,
    colonyCount: 0,
    coloniesBySpecialty: {},
    restartedCount: 0,
    extractorsRestartedBySpecialty: {},
    failedCount: 0,
    tasksQueued: 0,
    tasksCompleted: 0,
    tasksDeferred: 0,
    leasesRecovered: 0,
  };
  const tradeSummary = {
    activePolicies: initialAutoSellPolicies.length + initialAutoBuyPolicies.length,
    activeSellPolicies: initialAutoSellPolicies.length,
    activeBuyPolicies: initialAutoBuyPolicies.length,
    tasksQueued: 0,
    autoSellTasksQueued: 0,
    autoBuyTasksQueued: 0,
    tasksCompleted: 0,
    tasksDeferred: 0,
    unitsSold: 0,
    unitsListed: 0,
    unitsBought: 0,
    netProceeds: 0,
    purchaseSpend: 0,
    uncertainSales: 0,
    uncertainPurchases: 0,
    failedCount: 0,
    quoteFailures: 0,
    skippedReplay: false,
  };
  const planetaryExportSummary = {
    activePolicies: planetaryExportRuntime.listActiveAutoExportPolicies().length,
    tasksQueued: 0,
    tasksCompleted: 0,
    tasksDeferred: 0,
    collectionOperationsQueued: 0,
    unitsQueuedForCollection: 0,
    unitsLaunched: 0,
    taxSpent: 0,
    uncertainLaunches: 0,
    failedCount: 0,
    skippedReplay: false,
  };
  const industrySummary = {
    activePolicies: industryRuntime.listActiveAutoManufacturingPolicies().length,
    manufactureTasksQueued: 0,
    deliveryTasksQueued: 0,
    tasksCompleted: 0,
    jobsStarted: 0,
    jobsDelivered: 0,
    unitsManufactured: 0,
    iskSpent: 0,
    tasksDeferred: 0,
    quoteFailures: 0,
    overBudget: 0,
    waitingJobs: 0,
    failedCount: 0,
    skippedReplay: false,
  };

  mark("setup");
  if (!addonChunk || options.includeGlobalMaintenance === true) {
    try {
      require("./playerBotRecruitmentRuntime").reconcileHumanCeos();
    } catch (error) {
      industrySummary.failedCount += 1;
      industrySummary.lastError = String(error && error.message || error).slice(0, 240);
    }
    await yieldToEventLoop();
  }
  mark("human-ceos");
  let corpEconomySummary = null;
  if (globalBots.length) {
    try {
      await require("./playerBotProvisioningRuntime").provisionRoster(globalBots);
    } catch (error) {
      industrySummary.failedCount += 1;
      industrySummary.lastError = String(error && error.message || error).slice(0, 240);
    }
  mark("provisioning");
    await yieldToEventLoop();
    try {
      corpEconomySummary = await require("./playerBotCorpEconomyRuntime").fundMembers(globalBots);
    } catch (error) {
      industrySummary.failedCount += 1;
      industrySummary.lastError = String(error && error.message || error).slice(0, 240);
    }
    await yieldToEventLoop();
  }
  mark("fund-members");
  let directorSummary = null;
  let directorError = null;
  let directorThinkSummary = null;
  if (globalBots.length) {
    try {
      // Keep corporation-wide capacity, war, and market reconciliation on the
      // slow roster pass. Assignment itself is handled by each pilot's own
      // staggered durable think job.
      directorSummary = await require("./playerBotDirectorRuntime").runDirector([], {
        allBots: roster,
      });
    } catch (error) {
      industrySummary.failedCount += 1;
      directorError = String(error && error.message || error).slice(0, 240);
      industrySummary.lastError = directorError;
      require("../../utils/logger").warn(
        `[PlayerBots] Director maintenance pass failed bots=${roster.length}: ${directorError}`,
      );
    }
    try {
      // The director process gives out the work: no per-pilot think jobs.
      directorThinkSummary = directorProcessOwnsWork() ? { skipped: "director-process" } : await ensurePendingDirectorThinkJobs(roster);
    } catch (error) {
      industrySummary.failedCount += 1;
      directorError = directorError || String(error && error.message || error).slice(0, 240);
      industrySummary.lastError = directorError;
      require("../../utils/logger").warn(
        `[PlayerBots] Could not schedule independent director thinks bots=${roster.length}: ${directorError}`,
      );
    }
  }
  mark("director-maintenance");
  // The check for running work with no step job lists every scheduled job
  // across processes: at most every 30 minutes (and on the first cycle).
  if ((!addonChunk || options.includeGlobalMaintenance === true) &&
      Date.now() - lastPendingCyclesCheckAt >= PENDING_CYCLES_CHECK_MS) {
    lastPendingCyclesCheckAt = Date.now();
    try {
      await ensurePendingIndustryCycles();
    } catch (error) {
      industrySummary.failedCount += 1;
      industrySummary.lastError = String(error && error.message || error).slice(0, 240);
    }
    await yieldToEventLoop();
  }

  mark("pending-industry-cycles");
  if (!addonChunk || options.includeGlobalMaintenance === true) {
    const reconciliation = typeof tasks.reconcileLeasesDurable === "function"
      ? await tasks.reconcileLeasesDurable()
      : tasks.reconcileLeases();
    piSummary.leasesRecovered = reconciliation.recovered;
  }
  mark("task-leases");
  const maintenanceBots = addonChunk ? globalBots : bots;
  const enqueued = typeof tasks.requestExtractorMaintenanceBatchDurable === "function"
    ? await tasks.requestExtractorMaintenanceBatchDurable(maintenanceBots)
    : tasks.requestExtractorMaintenanceBatch(maintenanceBots);
  piSummary.colonyCount = enqueued.colonyCount;
  piSummary.tasksQueued = enqueued.tasks.filter((entry) => entry.created).length;
  const botsByID = new Map((maintenanceBots.length ? maintenanceBots : bots)
    .map((bot) => [Number(bot.characterID), bot]));
  for (const bot of (maintenanceBots.length ? maintenanceBots : bots)) {
    const colonyCount = Number(enqueued.coloniesByCharacter[Number(bot.characterID)]) || 0;
    if (!colonyCount || !bot.specialty) continue;
    piSummary.coloniesBySpecialty[bot.specialty] =
      (Number(piSummary.coloniesBySpecialty[bot.specialty]) || 0) + colonyCount;
  }
  await yieldToEventLoop();

  mark("extractor-batch");
  for (let processed = 0; processed < bots.length; processed += 1) {
    const piClaimOptions = {
      supportedKinds: [taskKind],
      ...(addonChunk ? { providerCharacterIDSet } : {}),
      skipReconcile: true,
    };
    const assignment = typeof tasks.claimNextTaskDurable === "function"
      ? await tasks.claimNextTaskDurable(piClaimOptions)
      : tasks.claimNextTask(piClaimOptions);
    if (!assignment) break;
    const { task, provider } = assignment;
    piSummary.botsVisited += 1;
    try {
      const targetCharacterID = Number(task.resourceOwnerCharacterID || task.targetCharacterID);
      if (targetCharacterID !== Number(provider.characterID)) {
        throw new Error("PLAYERBOT_PI_TASK_OWNER_MISMATCH");
      }
      const candidatePlanetIDs = Array.isArray(task.payload && task.payload.planetIDs)
        ? task.payload.planetIDs
        : [];
      const result = piRuntime.restartExtractorsForCharacter(targetCharacterID, {
        planetIDs: candidatePlanetIDs,
      });
      piSummary.restartedCount += Number(result.restartedCount) || 0;
      const ownerBot = botsByID.get(targetCharacterID);
      if (ownerBot && ownerBot.specialty) {
        piSummary.extractorsRestartedBySpecialty[ownerBot.specialty] =
          (Number(piSummary.extractorsRestartedBySpecialty[ownerBot.specialty]) || 0) + (Number(result.restartedCount) || 0);
      }
      piSummary.failedCount += Number(result.failedCount) || 0;
      const piCompletionPayload = {
        colonyCount: Number(result.colonyCount) || 0,
        restartedCount: Number(result.restartedCount) || 0,
        failedCount: Number(result.failedCount) || 0,
      };
      const completion = typeof tasks.completeTaskDurable === "function"
        ? await tasks.completeTaskDurable(task.taskID, task.leaseToken, piCompletionPayload)
        : tasks.completeTask(task.taskID, task.leaseToken, piCompletionPayload);
      if (completion.success) piSummary.tasksCompleted += 1;
      else piSummary.failedCount += 1;
    } catch (error) {
      piSummary.failedCount += 1;
      piSummary.lastError = String(error && error.message || error).slice(0, 240);
      if (typeof tasks.failTaskDurable === "function") {
        await tasks.failTaskDurable(task.taskID, task.leaseToken, error);
      } else {
        tasks.failTask(task.taskID, task.leaseToken, error);
      }
    }
    // PI recovery may have dozens of expired colonies at once. The work is
    // durable per colony, so yield between owners and let Destiny ticks and
    // player RPCs run instead of holding the world loop for the whole batch.
    await new Promise((resolve) => setImmediate(resolve));
  }

  mark("extractor-restarts");
  try {
    if (globalBots.length) {
      const reconciliation = planetaryExportRuntime.reconcileAutoExportPolicies(globalBots);
      planetaryExportSummary.policiesReconciled = reconciliation.added;
    }
    const exportCycle = await planetaryExportRuntime.scheduleAutoExportTasks(
      bots,
      taskCycleID,
    );
    planetaryExportSummary.tasksQueued = exportCycle.scheduled;
    planetaryExportSummary.skippedReplay = exportCycle.skippedReplay;
  } catch (error) {
    planetaryExportSummary.failedCount += 1;
    planetaryExportSummary.lastError = String(error && error.message || error).slice(0, 240);
  }
  await yieldToEventLoop();

  mark("pi-export-schedule");
  try {
    const tradeCycle = await tradeRuntime.scheduleTradeTasks(
      bots,
      taskCycleID,
    );
    tradeSummary.tasksQueued = tradeCycle.scheduled;
    tradeSummary.autoSellTasksQueued = tradeCycle.autoSellScheduled;
    tradeSummary.autoBuyTasksQueued = tradeCycle.autoBuyScheduled;
    tradeSummary.quoteFailures = tradeCycle.quoteFailures;
    tradeSummary.skippedReplay = tradeCycle.skippedReplay;
  } catch (error) {
    tradeSummary.failedCount += 1;
    tradeSummary.lastError = String(error && error.message || error).slice(0, 240);
  }
  await yieldToEventLoop();

  mark("trade-schedule");
  try {
    const industryCycle = typeof industryRuntime.scheduleAutoManufacturingTasksDurable === "function"
      ? await industryRuntime.scheduleAutoManufacturingTasksDurable(bots, taskCycleID)
      : industryRuntime.scheduleAutoManufacturingTasks(bots, taskCycleID);
    industrySummary.activePolicies = industryCycle.activePolicies;
    industrySummary.manufactureTasksQueued = industryCycle.manufactureTasksQueued;
    industrySummary.deliveryTasksQueued = industryCycle.deliveryTasksQueued;
    industrySummary.quoteFailures = industryCycle.quoteFailures;
    industrySummary.overBudget = industryCycle.overBudget;
    industrySummary.waitingJobs = industryCycle.waitingJobs;
  } catch (error) {
    industrySummary.failedCount += 1;
    industrySummary.lastError = String(error && error.message || error).slice(0, 240);
  }
  await yieldToEventLoop();

  mark("industry-schedule");
  for (let processed = 0; processed < bots.length; processed += 1) {
    const sellClaimOptions = {
      supportedKinds: ["playerbot.trade.autosell"],
      ...(addonChunk ? { providerCharacterIDSet } : {}),
      skipReconcile: true,
    };
    const assignment = typeof tasks.claimNextTaskDurable === "function"
      ? await tasks.claimNextTaskDurable(sellClaimOptions)
      : tasks.claimNextTask(sellClaimOptions);
    if (!assignment) break;
    const { task, provider } = assignment;
    try {
      const result = await tradeRuntime.executeAutoSellTask(task, provider);
      tradeSummary.unitsSold += (Number(result && result.sold) || 0) + (Number(result && result.recoveredPriorSale) || 0);
      tradeSummary.unitsListed += Number(result && result.listed) || 0;
      tradeSummary.netProceeds += Number(result && result.netProceeds) || 0;
      if (result && result.requiresReview === true) tradeSummary.uncertainSales += 1;
      const completion = typeof tasks.completeTaskDurable === "function"
        ? await tasks.completeTaskDurable(task.taskID, task.leaseToken, result)
        : tasks.completeTask(task.taskID, task.leaseToken, result);
      if (completion.success) tradeSummary.tasksCompleted += 1;
      else tradeSummary.failedCount += 1;
    } catch (error) {
      tradeSummary.failedCount += 1;
      tradeSummary.lastError = String(error && error.message || error).slice(0, 240);
      if (typeof tasks.failTaskDurable === "function") {
        await tasks.failTaskDurable(task.taskID, task.leaseToken, error);
      } else {
        tasks.failTask(task.taskID, task.leaseToken, error);
      }
    }
    await yieldToEventLoop();
  }

  mark("autosell");
  for (let processed = 0; processed < bots.length; processed += 1) {
    const buyClaimOptions = {
      supportedKinds: ["playerbot.trade.autobuy"],
      ...(addonChunk ? { providerCharacterIDSet } : {}),
      skipReconcile: true,
    };
    const assignment = typeof tasks.claimNextTaskDurable === "function"
      ? await tasks.claimNextTaskDurable(buyClaimOptions)
      : tasks.claimNextTask(buyClaimOptions);
    if (!assignment) break;
    const { task, provider } = assignment;
    try {
      const result = await tradeRuntime.executeAutoBuyTask(task, provider);
      tradeSummary.unitsBought += Number(result && result.bought) || 0;
      tradeSummary.purchaseSpend += Number(result && result.spent) || 0;
      if (result && result.outcomeUnknown === true) tradeSummary.uncertainPurchases += 1;
      const completion = typeof tasks.completeTaskDurable === "function"
        ? await tasks.completeTaskDurable(task.taskID, task.leaseToken, result)
        : tasks.completeTask(task.taskID, task.leaseToken, result);
      if (completion.success) tradeSummary.tasksCompleted += 1;
      else tradeSummary.failedCount += 1;
    } catch (error) {
      tradeSummary.failedCount += 1;
      tradeSummary.lastError = String(error && error.message || error).slice(0, 240);
      if (typeof tasks.failTaskDurable === "function") {
        await tasks.failTaskDurable(task.taskID, task.leaseToken, error);
      } else {
        tasks.failTask(task.taskID, task.leaseToken, error);
      }
    }
    await yieldToEventLoop();
  }
  mark("autobuy");
  for (let processed = 0; processed < bots.length; processed += 1) {
    const exportClaimOptions = {
      supportedKinds: [planetaryExportRuntime.TASK_KIND],
      ...(addonChunk ? { providerCharacterIDSet } : {}),
      skipReconcile: true,
    };
    const assignment = typeof tasks.claimNextTaskDurable === "function"
      ? await tasks.claimNextTaskDurable(exportClaimOptions)
      : tasks.claimNextTask(exportClaimOptions);
    if (!assignment) break;
    const { task, provider } = assignment;
    try {
      const result = await planetaryExportRuntime.executeAutoExportTask(task, provider);
      planetaryExportSummary.unitsLaunched += Number(result && result.launchedUnits) || 0;
      planetaryExportSummary.unitsQueuedForCollection += Number(result && result.scheduledUnits) || 0;
      if (result && (result.collectionOperationQueued === true || result.recoveredLaunchQueued === true)) {
        planetaryExportSummary.collectionOperationsQueued += 1;
      }
      planetaryExportSummary.taxSpent += Number(result && result.taxSpent) || 0;
      if (result && result.outcomeUnknown === true) planetaryExportSummary.uncertainLaunches += 1;
      const completion = typeof tasks.completeTaskDurable === "function"
        ? await tasks.completeTaskDurable(task.taskID, task.leaseToken, result)
        : tasks.completeTask(task.taskID, task.leaseToken, result);
      if (completion.success) planetaryExportSummary.tasksCompleted += 1;
      else planetaryExportSummary.failedCount += 1;
    } catch (error) {
      planetaryExportSummary.failedCount += 1;
      planetaryExportSummary.lastError = String(error && error.message || error).slice(0, 240);
      if (typeof tasks.failTaskDurable === "function") {
        await tasks.failTaskDurable(task.taskID, task.leaseToken, error);
      } else {
        tasks.failTask(task.taskID, task.leaseToken, error);
      }
    }
    await yieldToEventLoop();
  }
  mark("pi-export-run");
  const industryTasksProcessed = new Set();
  for (let processed = 0; processed < bots.length; processed += 1) {
    const mfgClaimOptions = {
      supportedKinds: [industryRuntime.MANUFACTURE_TASK_KIND],
      excludeTaskIDs: [...industryTasksProcessed],
      ...(addonChunk ? { providerCharacterIDSet } : {}),
      skipReconcile: true,
    };
    const assignment = typeof tasks.claimNextTaskDurable === "function"
      ? await tasks.claimNextTaskDurable(mfgClaimOptions)
      : tasks.claimNextTask(mfgClaimOptions);
    if (!assignment) break;
    const { task, provider } = assignment;
    industryTasksProcessed.add(task.taskID);
    try {
      const result = await industryRuntime.executeManufacturingTask(task, provider);
      const completion = typeof tasks.completeTaskDurable === "function"
        ? await tasks.completeTaskDurable(task.taskID, task.leaseToken, result)
        : tasks.completeTask(task.taskID, task.leaseToken, result);
      if (completion.success) {
        industrySummary.tasksCompleted += 1;
        if (result && result.jobID && !result.recovered) {
          industrySummary.jobsStarted += 1;
          industrySummary.unitsManufactured += Number(result.runs) || 0;
          industrySummary.iskSpent += Number(result.totalCost) || 0;
        }
      } else {
        industrySummary.failedCount += 1;
      }
    } catch (error) {
      industrySummary.failedCount += 1;
      industrySummary.lastError = String(error && error.message || error).slice(0, 240);
      if (typeof tasks.failTaskDurable === "function") {
        await tasks.failTaskDurable(task.taskID, task.leaseToken, error);
      } else {
        tasks.failTask(task.taskID, task.leaseToken, error);
      }
    }
    await yieldToEventLoop();
  }
  mark("industry-manufacture");
  industryTasksProcessed.clear();
  for (let processed = 0; processed < bots.length; processed += 1) {
    const deliverClaimOptions = {
      supportedKinds: [industryRuntime.DELIVER_TASK_KIND],
      excludeTaskIDs: [...industryTasksProcessed],
      ...(addonChunk ? { providerCharacterIDSet } : {}),
      skipReconcile: true,
    };
    const assignment = typeof tasks.claimNextTaskDurable === "function"
      ? await tasks.claimNextTaskDurable(deliverClaimOptions)
      : tasks.claimNextTask(deliverClaimOptions);
    if (!assignment) break;
    const { task, provider } = assignment;
    industryTasksProcessed.add(task.taskID);
    try {
      const result = industryRuntime.executeDeliveryTask(task, provider);
      const completion = typeof tasks.completeTaskDurable === "function"
        ? await tasks.completeTaskDurable(task.taskID, task.leaseToken, result)
        : tasks.completeTask(task.taskID, task.leaseToken, result);
      if (completion.success) {
        industrySummary.tasksCompleted += 1;
        if (result && result.jobID && Number(result.status) >= 100 && !result.recovered) {
          industrySummary.jobsDelivered += 1;
        }
      } else {
        industrySummary.failedCount += 1;
      }
    } catch (error) {
      industrySummary.failedCount += 1;
      industrySummary.lastError = String(error && error.message || error).slice(0, 240);
      if (typeof tasks.failTaskDurable === "function") {
        await tasks.failTaskDurable(task.taskID, task.leaseToken, error);
      } else {
        tasks.failTask(task.taskID, task.leaseToken, error);
      }
    }
    await yieldToEventLoop();
  }
  mark("industry-deliver");
  const queuedTasks = !addonChunk || options.includeGlobalMaintenance === true
    ? tasks.listTasks({ status: "queued", limit: 100 })
    : null;
  tradeSummary.tasksDeferred = queuedTasks
    ? queuedTasks.filter((task) => ["playerbot.trade.autosell", "playerbot.trade.autobuy"].includes(task.kind)).length
    : 0;
  tradeSummary.activeSellPolicies = initialAutoSellPolicies.length;
  tradeSummary.activeBuyPolicies = initialAutoBuyPolicies.length;
  tradeSummary.activePolicies = tradeSummary.activeSellPolicies + tradeSummary.activeBuyPolicies;
  planetaryExportSummary.activePolicies = planetaryExportRuntime.listActiveAutoExportPolicies().length;
  industrySummary.activePolicies = industryRuntime.listActiveAutoManufacturingPolicies().length;
  industrySummary.tasksDeferred = queuedTasks
    ? queuedTasks.filter((task) => [industryRuntime.MANUFACTURE_TASK_KIND, industryRuntime.DELIVER_TASK_KIND].includes(task.kind)).length
    : 0;
  planetaryExportSummary.tasksDeferred = queuedTasks
    ? queuedTasks.filter((task) => task.kind === planetaryExportRuntime.TASK_KIND).length
    : 0;
  piSummary.tasksDeferred = queuedTasks
    ? queuedTasks.filter((task) => task.kind === taskKind).length
    : 0;

  let marketMakingSummary = { traders: 0, buyOrdersPlaced: 0, unitsListed: 0, failures: 0 };
  if (globalBots.length) {
    try {
      marketMakingSummary = await require("./playerBotMarketMakerRuntime").runMarketMakerPass(globalBots);
    } catch (error) {
      marketMakingSummary.failures += 1;
      marketMakingSummary.lastError = String(error && error.message || error).slice(0, 180);
    }
  }
  tradeSummary.marketMaking = marketMakingSummary;

  mark("market-making");
  let profitShareSummary = { eligibleBots: 0, contributions: 0, amount: 0, failures: 0 };
  if (globalBots.length) {
    try {
      profitShareSummary = await require("./playerBotCorpEconomyRuntime").settleProfitShares(globalBots);
    } catch (error) {
      profitShareSummary.failures += 1;
      profitShareSummary.lastError = String(error && error.message || error).slice(0, 180);
    }
  }
  corpEconomySummary = { ...(corpEconomySummary || {}), profitShare: profitShareSummary };

  const now = new Date().toISOString();
  mark("profit-share");
  const cycleDurationMs = Number(process.hrtime.bigint() - cycleStartedAt) / 1e6;
  const snapshot = {
    cycleID,
    lastCycleAt: now,
    nextCycleAt: new Date(Date.now() + configuredCycleIntervalMs()).toISOString(),
    cycleDurationMs: Math.round(cycleDurationMs * 10) / 10,
    cyclePilotWorkMs: Math.round(cycleDurationMs * 10) / 10,
    cycleElapsedMs: Math.round(cycleDurationMs * 10) / 10,
    botCount: bots.length,
    planetaryMaintenance: piSummary,
    planetaryExport: planetaryExportSummary,
    trade: tradeSummary,
    industry: industrySummary,
    director: directorSummary,
    directorError,
    corpEconomy: corpEconomySummary,
    specialties: summarizeSpecialties(bots, piSummary, tradeSummary, industrySummary),
  };
  if (!addonChunk) saveAutonomySnapshot(snapshot);
  const log = require("../../utils/logger");
  // Add-on steps run per pilot, hundreds a minute; log them only when slow.
  const level = addonChunk && cycleDurationMs < 250 ? "debug" : "info";
  log[level](
    `[PlayerBots] ${addonChunk ? "Addon step" : "Autonomy cycle"} bots=${bots.length} durationMs=${cycleDurationMs.toFixed(1)} ` +
      `PI colonies=${piSummary.colonyCount} extractorsRestarted=${piSummary.restartedCount} ` +
      `tasksCreated=${piSummary.tasksQueued} tasksCompleted=${piSummary.tasksCompleted} ` +
      `autoSellPolicies=${tradeSummary.activeSellPolicies} autoBuyPolicies=${tradeSummary.activeBuyPolicies} ` +
      `tradeTasks=${tradeSummary.tasksCompleted}/${tradeSummary.tasksQueued} ` +
      `unitsSold=${tradeSummary.unitsSold} unitsListed=${tradeSummary.unitsListed} unitsBought=${tradeSummary.unitsBought} ` +
      `purchaseSpend=${tradeSummary.purchaseSpend.toFixed(2)} uncertainSales=${tradeSummary.uncertainSales} uncertainPurchases=${tradeSummary.uncertainPurchases} ` +
      `piExportPolicies=${planetaryExportSummary.activePolicies} piExportTasks=${planetaryExportSummary.tasksCompleted}/${planetaryExportSummary.tasksQueued} ` +
      `piCollectionsQueued=${planetaryExportSummary.collectionOperationsQueued} piExportQueuedUnits=${planetaryExportSummary.unitsQueuedForCollection} ` +
      `piExportUnits=${planetaryExportSummary.unitsLaunched} piExportTax=${planetaryExportSummary.taxSpent.toFixed(2)} ` +
      `uncertainPIExports=${planetaryExportSummary.uncertainLaunches} ` +
      `industryPolicies=${industrySummary.activePolicies} industryJobs=${industrySummary.jobsStarted}/${industrySummary.jobsDelivered} ` +
      `industryTasks=${industrySummary.manufactureTasksQueued + industrySummary.deliveryTasksQueued} ` +
      `industryRuns=${industrySummary.unitsManufactured} industryISK=${industrySummary.iskSpent.toFixed(2)} ` +
      `industryQuoteFailures=${industrySummary.quoteFailures} industryOverBudget=${industrySummary.overBudget} ` +
      `autowork=${directorThinkSummary ? `independent-thinks=${directorThinkSummary.scheduled} scheduled; fleet-active=${directorSummary.active}` : addonChunk ? "per-pilot-think-scheduled" : directorSummary ? "per-pilot-think-scheduled" : "error"} ` +
      `autoworkError=${directorError || "none"} ` +
      `corpProfitShare=${profitShareSummary.contributions}/${profitShareSummary.eligibleBots} ` +
      `corpProfitShareISK=${profitShareSummary.amount.toFixed(2)} ` +
      `deferred=${piSummary.tasksDeferred} recoveredLeases=${piSummary.leasesRecovered} ` +
      `failures=${piSummary.failedCount + tradeSummary.failedCount + tradeSummary.quoteFailures + planetaryExportSummary.failedCount + industrySummary.failedCount + profitShareSummary.failures}.`,
  );
  return snapshot;
}

function aggregateAddonCycleSnapshots(snapshots, roster = []) {
  const entries = (Array.isArray(snapshots) ? snapshots : []).filter((entry) =>
    entry && typeof entry === "object",
  );
  if (!entries.length) throw new Error("PLAYERBOT_ADDON_CYCLE_EMPTY");
  const latest = entries[entries.length - 1];
  const sum = (section, keys) => {
    const rows = entries.map((entry) => entry[section] || {});
    const result = { ...(rows[rows.length - 1] || {}) };
    for (const key of keys) {
      result[key] = rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
    }
    return result;
  };
  const max = (section, keys) => {
    const rows = entries.map((entry) => entry[section] || {});
    const result = { ...(rows[rows.length - 1] || {}) };
    for (const key of keys) {
      result[key] = rows.reduce((value, row) => Math.max(value, Number(row[key]) || 0), 0);
    }
    return result;
  };
  const sumMaps = (section, key) => {
    const output = {};
    for (const entry of entries) {
      const values = entry[section] && entry[section][key];
      for (const [name, value] of Object.entries(values || {})) {
        output[name] = (Number(output[name]) || 0) + (Number(value) || 0);
      }
    }
    return output;
  };

  const planetaryMaintenance = sum("planetaryMaintenance", [
    "botsVisited", "colonyCount", "restartedCount", "failedCount", "tasksQueued",
    "tasksCompleted", "leasesRecovered",
  ]);
  planetaryMaintenance.tasksDeferred = max("planetaryMaintenance", ["tasksDeferred"]).tasksDeferred;
  planetaryMaintenance.coloniesBySpecialty = sumMaps("planetaryMaintenance", "coloniesBySpecialty");
  planetaryMaintenance.extractorsRestartedBySpecialty = sumMaps("planetaryMaintenance", "extractorsRestartedBySpecialty");
  const planetaryExport = sum("planetaryExport", [
    "tasksQueued", "tasksCompleted", "collectionOperationsQueued", "unitsQueuedForCollection",
    "unitsLaunched", "taxSpent",
    "uncertainLaunches", "failedCount",
  ]);
  planetaryExport.activePolicies = max("planetaryExport", ["activePolicies"]).activePolicies;
  planetaryExport.tasksDeferred = max("planetaryExport", ["tasksDeferred"]).tasksDeferred;
  const trade = sum("trade", [
    "tasksQueued", "autoSellTasksQueued", "autoBuyTasksQueued", "tasksCompleted",
    "unitsSold", "unitsListed", "unitsBought", "netProceeds", "purchaseSpend",
    "uncertainSales", "uncertainPurchases", "failedCount", "quoteFailures",
  ]);
  trade.tasksDeferred = max("trade", ["tasksDeferred"]).tasksDeferred;
  trade.activeSellPolicies = max("trade", ["activeSellPolicies"]).activeSellPolicies;
  trade.activeBuyPolicies = max("trade", ["activeBuyPolicies"]).activeBuyPolicies;
  trade.activePolicies = trade.activeSellPolicies + trade.activeBuyPolicies;
  const industry = sum("industry", [
    "manufactureTasksQueued", "deliveryTasksQueued", "tasksCompleted", "jobsStarted",
    "jobsDelivered", "unitsManufactured", "iskSpent", "quoteFailures", "overBudget",
    "failedCount",
  ]);
  industry.tasksDeferred = max("industry", ["tasksDeferred"]).tasksDeferred;
  industry.waitingJobs = max("industry", ["waitingJobs"]).waitingJobs;
  industry.activePolicies = max("industry", ["activePolicies"]).activePolicies;
  const director = sum("director", [
    "assigned", "mine", "industry", "upgrade", "sell", "colony", "relocate", "order-courier",
    "order-build", "recoveredColonyReviews", "failures", "resumedForCapacity",
    "jitaOrdersCancelled",
  ]);
  Object.assign(director, max("director", [
    "active", "capacityLimit", "perSystemCapacityLimit", "capacityQueued",
    "pausedForCapacity", "capacityReserveLimit", "activeRelocations",
  ]));
  const profitRows = entries.map((entry) => entry.corpEconomy && entry.corpEconomy.profitShare || {});
  const profitShare = { ...(profitRows[profitRows.length - 1] || {}) };
  for (const key of ["eligibleBots", "contributions", "amount", "failures"]) {
    profitShare[key] = profitRows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
  }
  const corpRows = entries.map((entry) => entry.corpEconomy || {});
  const corpEconomy = { ...(corpRows.find((row) => Object.keys(row).length) || {}) };
  for (const key of ["grants", "granted", "refused"]) {
    corpEconomy[key] = Math.max(0, ...corpRows.map((row) => Number(row[key]) || 0));
  }
  corpEconomy.profitShare = profitShare;
  const specialtyIDs = new Set(entries.flatMap((entry) => Object.keys(entry.specialties || {})));
  const specialties = {};
  for (const specialtyID of specialtyIDs) {
    const rows = entries.map((entry) => entry.specialties && entry.specialties[specialtyID] || {});
    specialties[specialtyID] = {
      ...rows[rows.length - 1],
      bots: rows.reduce((total, row) => total + (Number(row.bots) || 0), 0),
      planetaryColonies: rows.reduce((total, row) => total + (Number(row.planetaryColonies) || 0), 0),
      extractorsRestarted: rows.reduce((total, row) => total + (Number(row.extractorsRestarted) || 0), 0),
      activeAutoSellPolicies: Math.max(0, ...rows.map((row) => Number(row.activeAutoSellPolicies) || 0)),
      activeAutoBuyPolicies: Math.max(0, ...rows.map((row) => Number(row.activeAutoBuyPolicies) || 0)),
      activeManufacturingPolicies: Math.max(0, ...rows.map((row) => Number(row.activeManufacturingPolicies) || 0)),
    };
  }
  const snapshot = {
    ...latest,
    lastCycleAt: new Date().toISOString(),
    nextCycleAt: new Date(Date.now() + configuredCycleIntervalMs()).toISOString(),
    cycleDurationMs: Math.round(entries.reduce((total, entry) => total + (Number(entry.cycleDurationMs) || 0), 0) * 10) / 10,
    cyclePilotWorkMs: Math.round(entries.reduce((total, entry) => total + (Number(entry.cyclePilotWorkMs ?? entry.cycleDurationMs) || 0), 0) * 10) / 10,
    botCount: Array.isArray(roster) ? roster.length : entries.length,
    planetaryMaintenance,
    planetaryExport,
    trade,
    industry,
    director,
    directorError: entries.map((entry) => String(entry.directorError || "").trim()).find(Boolean) || null,
    corpEconomy,
    specialties,
    executionMode: "playerbots-addon-process",
    externalCycleID: latest.cycleID || null,
  };
  snapshot.cyclePilotWorkMs = snapshot.cycleDurationMs;
  return snapshot;
}

async function runAutonomyChunk(characterID, cycleID, includeGlobalMaintenance = false, roster = null, options = {}) {
  const normalizedID = Math.trunc(Number(characterID) || 0);
  const playerBots = getPlayerBotRuntime();
  const availableBots = Array.isArray(roster) ? roster :
    (typeof playerBots.getPlanningRoster === "function" ? playerBots.getPlanningRoster() : playerBots.listBots());
  const bot = playerBots.getBotByCharacterID(normalizedID);
  if (!bot) throw new Error("PLAYERBOT_NOT_FOUND");
  if (activeAutonomyChunks.has(normalizedID)) {
    return { skipped: true, reason: "this pilot's autonomy step is already running" };
  }
  const cycleRunner = typeof options._runCycle === "function" ? options._runCycle : runAutonomyCycle;
  // A step may run a group of pilots (the add-on cycle groups them); the
  // first is the one named in the request.
  const memberIDs = Array.isArray(options.memberIDs) && options.memberIDs.length
    ? [...new Set(options.memberIDs.map((id) => Math.trunc(Number(id) || 0)).filter((id) => id > 0))]
    : [normalizedID];
  const run = cycleRunner({
    addonChunk: true,
    characterIDs: memberIDs,
    cycleID,
    includeGlobalMaintenance: includeGlobalMaintenance === true,
    roster: availableBots,
  });
  activeAutonomyChunks.set(normalizedID, run);
  const chunkStartedAt = require("node:perf_hooks").performance.now();
  try {
    // A durable operation/industry step reschedules itself after every step.
    // Recovery of missing jobs is batched once per roster pass; querying the
    // scheduler once for each add-on pilot multiplied IPC and HTTP latency.
    return await run;
  } finally {
    if (activeAutonomyChunks.get(normalizedID) === run) activeAutonomyChunks.delete(normalizedID);
    try {
      require("./playerBotPerformanceTelemetry").getTelemetry().recordWork(
        includeGlobalMaintenance === true ? "autonomy.chunk.global" : "autonomy.chunk.pilot",
        require("node:perf_hooks").performance.now() - chunkStartedAt,
      );
    } catch (_) { /* telemetry is best effort */ }
  }
}

async function handleJob(job = {}) {
  if (isExternalAddonMode()) {
    return { skipped: true, reason: "periodic autonomy is owned by the playerbots add-on process" };
  }
  const scheduledAtMs = Math.trunc(Number(job && job.payload && job.payload.scheduledAtMs) || 0);
  const previous = getAutonomySnapshot();
  const lastCycleAtMs = Date.parse(previous && previous.lastCycleAt || "") || 0;
  if (scheduledAtMs > 0 && lastCycleAtMs >= scheduledAtMs) {
    return { skipped: true, reason: "cycle already completed" };
  }
  if (activeAutonomyCycle) {
    return { skipped: true, reason: "another autonomy cycle is running" };
  }
  const run = (async () => {
    await runAutonomyCycle({ cycleID: scheduledAtMs || Date.now() });
    await scheduleNextCycle();
  })();
  activeAutonomyCycle = run;
  try {
    await run;
    return { completed: true };
  } finally {
    if (activeAutonomyCycle === run) activeAutonomyCycle = null;
  }
}

async function reconcile() {
  if (!durableScheduler) throw new Error("PLAYERBOT_SCHEDULER_NOT_BOUND");
  const tasks = require("./playerBotTaskRuntime");
  const playerBotJobTypes = new Set([
    JOB_TYPE,
    NAVIGATION_JOB_TYPE,
    INDUSTRY_CYCLE_JOB_TYPE,
    DIRECTOR_THINK_JOB_TYPE,
  ]);
  const jobs = await durableScheduler.list({
    types: [...playerBotJobTypes],
    states: ["scheduled", "running"],
  });
  const recoveredLeases = (typeof tasks.reconcileLeasesDurable === "function"
    ? await tasks.reconcileLeasesDurable({ force: true })
    : tasks.reconcileLeases({ force: true })).recovered;
  const recoveredOperations = require("./playerBotOperationRuntime").reconcileTransientOperations();
  const stalePlayerBotJobs = jobs.filter((job) =>
    job && playerBotJobTypes.has(job.type) && ["scheduled", "running"].includes(job.state),
  );
  const staleIDs = stalePlayerBotJobs.map((job) => job.jobID);
  if (staleIDs.length) {
    if (typeof durableScheduler.cancelMany === "function") {
      await durableScheduler.cancelMany(staleIDs);
    } else {
      for (const jobID of staleIDs) await durableScheduler.cancel(jobID);
    }
  }
  // These state machines are durable in playerBots/_tasks, _operations and
  // _industryCycles. Rebuild one wake-up per live task/character rather than
  // replaying thousands of obsolete scheduler leases after restart.
  const navigation = await ensurePendingNavigationTasks();
  const industry = await ensurePendingIndustryCycles();
  lastPendingCyclesCheckAt = Date.now();
  const directorThink = directorProcessOwnsWork()
    ? { skipped: "director-process" } : await ensurePendingDirectorThinkJobs(getPlayerBotRuntime().listBots());
  const job = isExternalAddonMode()
    ? null
    : await scheduleNextCycle(Date.now() + 30_000);
  return {
    scheduled: Boolean(job),
    externalAddonMode: isExternalAddonMode(),
    jobID: job && job.jobID || null,
    recoveredLeases,
    recoveredOperations,
    compactedJobs: staleIDs.length,
    navigationJobs: navigation.scheduled,
    industryJobs: industry.scheduled,
    directorThinkJobs: directorThink.scheduled,
  };
}

function formatAutonomyStatus(options = {}) {
  const snapshot = getAutonomySnapshot();
  const requestedPage = Math.max(1, Math.trunc(Number(options.page) || 1));
  const pageRequested = Number(options.page) > 0;
  const filterSystemID = Math.max(0, Math.trunc(Number(options.systemID) || 0));
  const systemsPage = Math.max(0, Math.trunc(Number(options.systemsPage) || 0));
  if (!pageRequested && !filterSystemID && !systemsPage) {
    return formatAutonomyOverview(snapshot);
  }

  const pageSize = 10;
  const playerBots = getPlayerBotRuntime();
  const bots = playerBots.listBots();
  const characterState = require("../character/characterState");
  const worldData = require("../../space/worldData");
  const space = require("./playerBotSpaceRuntime");
  const walletState = require("../account/walletState");
  const corporations = require("../corporation/corporationState");
  const operations = require("./playerBotOperationRuntime").listOperations();
  const cycles = require("./playerBotIndustryCycleRuntime").listCycles()
    .filter((cycle) => ["active", "holding", "review", "blocked"].includes(String(cycle.status).toLowerCase()));
  const tasks = require("./playerBotTaskRuntime").listTasks({ limit: 100 });
  const corporationByID = new Map();
  const operationByBot = new Map(operations.map((operation) => [Number(operation.characterID), operation]));
  const cycleByBot = new Map(cycles.map((cycle) => [Number(cycle.characterID), cycle]));
  const taskByID = new Map(tasks.map((task) => [String(task.taskID || "").toUpperCase(), task]));
  const taskByBot = new Map();
  for (const task of tasks) {
    if (!task || !["queued", "leased"].includes(task.status)) continue;
    const characterID = Number(task.providerCharacterID || task.targetCharacterID || 0);
    if (characterID && !taskByBot.has(characterID)) taskByBot.set(characterID, task);
  }

  const allRoster = bots.map((bot) => {
    const characterID = Number(bot.characterID) || 0;
    const character = readCharacterRecord(characterID, characterState);
    const corporationID = Number(character.corporationID || bot.corporationID) || 0;
    if (!corporationByID.has(corporationID)) {
      corporationByID.set(corporationID, corporationID ? corporations.getCorporationRecord(corporationID) || {} : {});
    }
    const corporation = corporationByID.get(corporationID);
    const presence = space.getBotPresenceInfo(bot, character);
    let systemID = Number(presence.solarSystemID || character.solarSystemID) || 0;
    const stationID = Number(presence.stationID || character.stationID) || 0;
    const structureID = Number(presence.structureID || character.structureID) || 0;
    const station = stationID ? worldData.getStationByID(stationID) : null;
    const structure = structureID ? worldData.getStructureByID(structureID) : null;
    if (!systemID && station) systemID = Number(station.solarSystemID) || 0;
    if (!systemID && structure) systemID = Number(structure.solarSystemID) || 0;
    const system = systemID ? worldData.getSolarSystemByID(systemID) : null;
    const systemName = system && (system.solarSystemName || system.name) || "Unknown system";
    const location = presence.inSpace
      ? "in space"
      : stationID
        ? `docked at ${(station && station.stationName) || "station"} [${stationID}]`
        : structureID
          ? `docked at ${(structure && (structure.itemName || structure.name)) || "structure"} [${structureID}]`
          : "no active space actor";
    const operation = operationByBot.get(characterID);
    const cycle = cycleByBot.get(characterID);
    const recordedTask = taskByID.get(String(bot.currentTask || "").toUpperCase());
    const task = recordedTask && ["queued", "leased"].includes(recordedTask.status)
      ? recordedTask
      : taskByBot.get(characterID);
    let activity = bot.status === "paused" || bot.autonomyPaused === true
      ? "autonomy paused"
      : "idle; awaiting director assignment";
    if (operation && !["completed", "stopped", "canceled", "failed"].includes(String(operation.status).toLowerCase())) {
      activity = `${operation.kind} ${operation.status}/${operation.stage}`;
      if (operation.lastAction) activity += ` — ${String(operation.lastAction).replace(/[\r\n]+/g, " ").slice(0, 180)}`;
    } else if (cycle) {
      activity = `industry ${cycle.status}/${cycle.stage}`;
      if (cycle.lastAction) activity += ` — ${String(cycle.lastAction).replace(/[\r\n]+/g, " ").slice(0, 180)}`;
    } else if (task) {
      const phase = task.progress && (task.progress.phase || task.progress.stage);
      activity = `task ${task.taskID} ${task.kind} (${task.status}${phase ? `/${phase}` : ""})`;
      if (task.lastError) activity += ` — ${String(task.lastError).replace(/[\r\n]+/g, " ").slice(0, 90)}`;
    } else if (bot.currentTask) {
      activity = `task ${bot.currentTask}; task details unavailable`;
    }
    const wallet = walletState.getCharacterWallet(characterID);
    return {
      bot,
      characterID,
      corporationID,
      corporationName: corporation.corporationName || `Corporation ${corporationID || "?"}`,
      presence,
      systemID,
      systemName,
      location,
      shipID: Number(character.shipID) || 0,
      shipTypeID: Number(character.shipTypeID) || 0,
      wallet: Number(wallet && wallet.balance) || 0,
      activity,
      paused: bot.status === "paused" || bot.autonomyPaused === true,
    };
  });

  const groupedSystems = new Map();
  for (const entry of allRoster) {
    const key = entry.systemID || 0;
    if (!groupedSystems.has(key)) groupedSystems.set(key, { bots: 0, connected: 0, inSpace: 0, docked: 0, inactive: 0 });
    const group = groupedSystems.get(key);
    group.bots += 1;
    if (entry.presence.connected) group.connected += 1;
    if (entry.presence.inSpace) group.inSpace += 1;
    else if (entry.presence.stationID || entry.presence.structureID) group.docked += 1;
    else group.inactive += 1;
  }

  if (systemsPage) {
    const systems = [...groupedSystems.entries()].sort((left, right) =>
      right[1].bots - left[1].bots || Number(left[0]) - Number(right[0]),
    );
    const systemsPerPage = 6;
    const pageCount = Math.max(1, Math.ceil(systems.length / systemsPerPage));
    const page = Math.min(systemsPage, pageCount);
    const pageRows = systems.slice((page - 1) * systemsPerPage, page * systemsPerPage)
      .map(([systemID, group]) => {
        const system = Number(systemID) ? worldData.getSolarSystemByID(Number(systemID)) : null;
        const name = system && (system.solarSystemName || system.name) || "Unknown system";
        return `${name} [${systemID || "?"}]: ${group.bots} bots; ${group.connected} present; ${group.inSpace} in space; ${group.docked} docked; ${group.inactive} inactive.`;
      });
    if (page < pageCount) pageRows.push(`Next: /playerbots ops systems ${page + 1}.`);
    if (page > 1) pageRows.push(`Previous: /playerbots ops systems ${page - 1}.`);
    return [`Playerbot system distribution — page ${page}/${pageCount} (${systems.length} systems).`, ...pageRows].join("\n");
  }

  const connectedCount = allRoster.filter((entry) => entry.presence.connected).length;
  const inSpaceCount = allRoster.filter((entry) => entry.presence.inSpace).length;
  const dockedCount = allRoster.filter((entry) =>
    !entry.presence.inSpace && Boolean(entry.presence.stationID || entry.presence.structureID),
  ).length;
  const header = [
    `Playerbot live roster: ${bots.length} bots; ${connectedCount} present, ${inSpaceCount} in space, ${dockedCount} docked, ${bots.length - inSpaceCount - dockedCount} without an active space actor.`,
  ];

  if (filterSystemID) {
    const system = worldData.getSolarSystemByID(filterSystemID);
    header.push(`Filtered roster: ${(system && (system.solarSystemName || system.name)) || "Unknown system"} [${filterSystemID}].`);
  }
  const roster = allRoster.filter((entry) => !filterSystemID || entry.systemID === filterSystemID);
  if (!roster.length) {
    header.push(filterSystemID
      ? `No playerbots have a recorded location in solar system ${filterSystemID}.`
      : "No playerbots are registered.");
    return header.join("\n");
  }

  const pageCount = Math.max(1, Math.ceil(roster.length / pageSize));
  const page = Math.min(requestedPage, pageCount);
  const rows = roster.slice((page - 1) * pageSize, page * pageSize).flatMap((entry) => [
    `${entry.bot.characterName} [${entry.characterID}] — ${entry.corporationName} [${entry.corporationID || "?"}] — ${entry.bot.specialty} — ${entry.paused ? "paused" : entry.bot.status || "active"} — ${entry.presence.connected ? "present" : "not present"}.`,
    `  ${entry.systemName} [${entry.systemID || "?"}], ${entry.location}; ship ${entry.shipTypeID || "?"} [${entry.shipID || "?"}]; wallet ${entry.wallet.toLocaleString("en-US", { maximumFractionDigits: 2 })} ISK; work: ${entry.activity}.`,
  ]);
  header.push(`Bot details — page ${page}/${pageCount} (${roster.length} matching bots; 10 per page):`);
  header.push(...rows);
  if (page < pageCount) header.push(`Next page: /playerbots ops ${page + 1}${filterSystemID ? ` system ${filterSystemID}` : ""}.`);
  if (page > 1) header.push(`Previous page: /playerbots ops ${page - 1}${filterSystemID ? ` system ${filterSystemID}` : ""}.`);
  header.push("Use /playerbots op status <bot> for full operation history; locations and task state above are current runtime reads.");
  return header.join("\n");
}

module.exports = {
  stepLatenessMs: () => stepLatenessMs,
  ensureActiveBotStep,
  wakeStep,
  _testing: {
    ensureActiveBotStep,
    runIdleRosterDirectorBatch,
    directorThinkDelayMs,
    botStepJitterMs,
    configuredCycleIntervalMs,
    createDirectorThinkJob,
  },
  CYCLE_INTERVAL_MS,
  JOB_TYPE,
  INDUSTRY_CYCLE_JOB_TYPE,
  NAVIGATION_JOB_TYPE,
  DIRECTOR_THINK_JOB_TYPE,
  ensureIndustryCycleStep,
  ensurePendingDirectorThinkJobs,
  wakeIndustryCycleStep,
  wakeDirectorThinkStep,
  ensureNavigationTask,
  ensurePendingIndustryCycles,
  ensurePendingNavigationTasks,
  _routeStall: { releaseStalledRoute, ROUTE_STALL_MS },
  formatAutonomyStatus,
  handleIndustryCycleJob: measuredJobHandler(handleIndustryCycleJob),
  handleDirectorThinkJob: measuredJobHandler(handleDirectorThinkJob),
  handleNavigationJob: measuredJobHandler(handleNavigationJob),
  getAutonomySnapshot,
  isExternalAddonMode,
  aggregateAddonCycleSnapshots,
  runAutonomyChunk,
  publishAutonomySnapshot: saveAutonomySnapshot,
  handleJob: measuredJobHandler(handleJob),
  reconcile,
  runAutonomyCycle,
  bindDurableScheduler(scheduler) {
    if (!scheduler || typeof scheduler.schedule !== "function" || typeof scheduler.list !== "function") {
      throw new TypeError("playerbot autonomy requires a durable scheduler");
    }
    durableScheduler = scheduler;
  },
  getBoundDurableScheduler() {
    return durableScheduler;
  },
  unbindDurableScheduler(scheduler) {
    if (durableScheduler === scheduler) durableScheduler = null;
  },
};
