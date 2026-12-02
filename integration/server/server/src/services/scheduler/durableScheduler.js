"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const log = require(path.join(__dirname, "../../utils/logger"));
const { createOrderedProcessClient } = require(path.join(
  __dirname,
  "../_shared/orderedProcessClient",
));
const {
  configuredLeaseMs,
  recommendedOuterStartupTimeoutMs,
} = require(path.join(__dirname, "../../gameStore/persistenceLeasePolicy"));

// A handler that keeps throwing produced no output at all: the retry path only
// records lastError into the job row, and a handler whose failure is a *thrown*
// error (rather than a failure-shaped result) never reaches the domain's own
// retry reporting. Failures below this are ordinary transient noise; at or
// above it every retry says so, at the backoff's pace rather than per tick.
const RETRY_WARN_ATTEMPT = 5;
const DEFAULT_RESTART_DELAY_MS = 250;
const DEFAULT_MAX_STARTUP_RESTART_ATTEMPTS = 3;
// Playerbots: a step spends most of its slot waiting (saves, round trips), so
// 64 slots run ~4x the steps of 16 at little CPU cost.
const DEFAULT_MAX_CONCURRENT_DISPATCH = 64;
const DEFAULT_MAX_PENDING = 2048;
const MIN_MAX_PENDING = 64;
const MAX_MAX_PENDING = 8192;
const DEFAULT_LEASE_RENEW_INTERVAL_MS = 10_000;
// Three flush attempts can each spend two SQLite busy-timeout windows
// journaling and applying the write. Reserve this much time for execution
// even if the request also has to wait behind another commit.
const DEFAULT_REQUEST_PHASE_TIMEOUT_MS = 40_000;
const MUTATING_COMMANDS = new Set(["schedule", "cancel", "ack", "retry",
  // Playerbots add-on commands that change jobs.
  "scheduleMany", "cancelMany", "wakeEarlier", "renewLease"]);
// A handler starts in the microtask drain after its validateLease reply, and
// the worker publishes every due job of a pass back to back, so a burst of due
// jobs used to run all of their handlers' synchronous parts as one block,
// ahead of timers, I/O and the scene tick. Handlers still start at once while
// the current event-loop turn has spent less than this on them; later ones
// wait in due order for the following turns (at least one per turn). A lone
// job is never delayed. Lease validation, the handler, ack and retry are
// unchanged; only the turn a validated handler starts in moves.
const HANDLER_ENTRY_BUDGET_MS = 25;

function positiveInteger(value, fallback) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : fallback;
}

// Playerbots: while no player is online the game thread has nobody to keep
// responsive, so bot steps may take more of each turn (set from the bots'
// arrival check; null = the normal budget).
let idleEntryBudgetMs = null;
function setIdleHandlerEntryBudgetMs(ms) {
  const value = Number(ms);
  idleEntryBudgetMs = Number.isFinite(value) && value >= 5 ? Math.min(200, value) : null;
}

function createDurableScheduler(options = {}) {
  const handlers = new Map();
  const retryBaseMs = Math.max(10, Math.trunc(Number(options.retryBaseMs) || 1_000));
  const schedulerLog = options.logger || log;
  const orderedProcessClientFactory =
    options.orderedProcessClientFactory || createOrderedProcessClient;
  const persistenceOwnerInstanceId = String(
    options.persistenceOwnerInstanceId ||
      `scheduler-supervisor:${process.pid}:${crypto.randomUUID()}`,
  ).trim();
  if (!persistenceOwnerInstanceId) {
    throw new TypeError("durable scheduler requires a persistence owner instance ID");
  }
  const maxConcurrentDispatch = Math.min(128, positiveInteger(
    options.maxConcurrentDispatch ?? process.env.EVEJS_SCHEDULER_MAX_CONCURRENT_DISPATCH,
    DEFAULT_MAX_CONCURRENT_DISPATCH,
  ));
  const leaseRenewIntervalMs = positiveInteger(
    options.leaseRenewIntervalMs,
    DEFAULT_LEASE_RENEW_INTERVAL_MS,
  );
  const childEnvironment = {
    ...(options.env && typeof options.env === "object" ? options.env : {}),
    EVEJS_GAMESTORE_OWNER_INSTANCE: persistenceOwnerInstanceId,
    EVEJS_SCHEDULER_MAX_CONCURRENT_DISPATCH: String(maxConcurrentDispatch),
    EVEJS_SCHEDULER_START_PAUSED: options.startPaused === true ? "1" : "0",
  };
  const configuredAcquireWait =
    childEnvironment.EVEJS_PERSISTENCE_OWNER_ACQUIRE_WAIT_MS === undefined
      ? process.env.EVEJS_PERSISTENCE_OWNER_ACQUIRE_WAIT_MS
      : childEnvironment.EVEJS_PERSISTENCE_OWNER_ACQUIRE_WAIT_MS;
  const defaultStartupTimeoutMs = recommendedOuterStartupTimeoutMs(
    configuredLeaseMs(
      childEnvironment.EVEJS_PERSISTENCE_OWNER_LEASE_MS === undefined
        ? process.env.EVEJS_PERSISTENCE_OWNER_LEASE_MS
        : childEnvironment.EVEJS_PERSISTENCE_OWNER_LEASE_MS,
    ),
    configuredAcquireWait,
  );
  const restartDelayMs = positiveInteger(
    options.restartDelayMs,
    DEFAULT_RESTART_DELAY_MS,
  );
  const maxStartupRestartAttempts = positiveInteger(
    options.maxStartupRestartAttempts,
    DEFAULT_MAX_STARTUP_RESTART_ATTEMPTS,
  );
  // Playerbots add-on: EVEJS_SCHEDULER_REQUEST_TIMEOUT_MS still overrides it.
  const configuredRequestTimeoutMs = positiveInteger(options.requestTimeoutMs, null) ??
    positiveInteger(process.env.EVEJS_SCHEDULER_REQUEST_TIMEOUT_MS, null);
  const requestTimeoutMs = configuredRequestTimeoutMs ?? 2 * DEFAULT_REQUEST_PHASE_TIMEOUT_MS;
  const requestStartTimeoutMs = configuredRequestTimeoutMs ?? DEFAULT_REQUEST_PHASE_TIMEOUT_MS;
  let closing = false;
  let desiredRunning = false;
  let state = "idle";
  let startPromise = null;
  let shutdownPromise = null;
  let restartTimer = null;
  let restartCount = 0;
  let startupRestartAttempts = 0;
  let lastExit = null;
  let lastRestartError = null;
  const staleLeaseInspectionLanes = new Map();
  const dispatchQueue = new Map();
  const activeDispatches = new Map();

  // Urgent jobs (playerbots near a player, payload.urgent) go first and may
  // use the worker's extra urgent slots beyond the cap.
  const urgentExtraSlots = (() => {
    const raw = process.env.EVEJS_SCHEDULER_URGENT_EXTRA_SLOTS;
    const parsed = raw === undefined || raw === null || String(raw).trim() === ""
      ? Number.NaN
      : Math.trunc(Number(raw));
    return Number.isFinite(parsed) ? Math.max(0, Math.min(64, parsed)) : 8;
  })();
  function drainDispatchQueue() {
    if (closing) return;
    while (!closing && activeDispatches.size < maxConcurrentDispatch + urgentExtraSlots && dispatchQueue.size > 0) {
      const room = activeDispatches.size < maxConcurrentDispatch;
      let next = null;
      let fallback = null;
      for (const [jobID, job] of dispatchQueue) {
        const activeLeaseToken = activeDispatches.get(jobID);
        if (activeLeaseToken && activeLeaseToken === job.leaseToken) {
          dispatchQueue.delete(jobID);
          continue;
        }
        if (activeLeaseToken) continue;
        if (job && job.payload && job.payload.urgent === true) { next = [jobID, job]; break; }
        if (!fallback && room) fallback = [jobID, job];
      }
      if (!next) next = fallback;
      if (!next) break;
      const [jobID, job] = next;
      dispatchQueue.delete(jobID);
      activeDispatches.set(jobID, job.leaseToken);
      void dispatch(job)
        .catch((error) => reportDispatchProtocolFailure(job, error))
        .finally(() => {
          if (activeDispatches.get(jobID) === job.leaseToken) activeDispatches.delete(jobID);
          drainDispatchQueue();
        });
    }
  }
  // Tests may pass a smaller budget. Playerbots: how many queued handlers
  // start per event-loop turn bounds bot steps per minute on a busy game
  // thread (25 ms ~ 1-2 starts a second there); EVEJS_SCHEDULER_HANDLER_ENTRY_BUDGET_MS
  // (5-200) trades a little player latency for more bot steps.
  const envBudget = Number(process.env.EVEJS_SCHEDULER_HANDLER_ENTRY_BUDGET_MS);
  const fixedBudget = Number.isFinite(options.handlerEntryBudgetMs) && options.handlerEntryBudgetMs >= 0;
  const baseBudgetMs = fixedBudget
    ? options.handlerEntryBudgetMs
    : Number.isFinite(envBudget) && envBudget >= 5 ? Math.min(200, envBudget) : HANDLER_ENTRY_BUDGET_MS;
  const entryBudget = () => (!fixedBudget && idleEntryBudgetMs !== null ? Math.max(baseBudgetMs, idleEntryBudgetMs) : baseBudgetMs);
  const entryQueue = []; // validated handler entries waiting for a turn, in order
  let entryPump = null; // the setImmediate that opens the next turn
  let entryTurnSpentMs = 0; // handler time spent in the current turn
  let deferredEntries = 0;

  // Runs one handler's synchronous part and returns what it returned. A
  // synchronous throw reaches the caller, as the inline `await handler()` did.
  function runEntry(invoke) {
    const startedAt = performance.now();
    try {
      return invoke();
    } finally {
      entryTurnSpentMs += performance.now() - startedAt;
    }
  }

  function runQueuedEntry() {
    const entry = entryQueue.shift();
    try {
      entry.resolve(runEntry(entry.invoke));
    } catch (error) {
      entry.reject(error);
    }
  }

  function pumpEntries() {
    entryPump = null;
    entryTurnSpentMs = 0;
    let ran = 0;
    const budgetMs = entryBudget();
    while (entryQueue.length > 0 && (ran === 0 || entryTurnSpentMs < budgetMs)) {
      runQueuedEntry();
      ran += 1;
    }
    // Reopen a turn while entries wait, or to forget this turn's spend before
    // the next inline entry is measured against it.
    if (entryQueue.length > 0 || entryTurnSpentMs > 0) armEntryPump();
  }

  function armEntryPump() {
    if (entryPump === null) entryPump = setImmediate(pumpEntries);
  }

  // Inline while nothing waits and the turn's budget lasts; otherwise in order
  // in a following turn. Urgent jobs jump ahead of non-urgent queued entries
  // while preserving FIFO order among urgent entries.
  function enterHandler(invoke, urgent = false) {
    if (entryQueue.length === 0 && entryTurnSpentMs < entryBudget()) {
      try {
        return runEntry(invoke);
      } finally {
        armEntryPump();
      }
    }
    deferredEntries += 1;
    return new Promise((resolve, reject) => {
      const item = { invoke, reject, resolve, urgent: urgent === true };
      if (item.urgent) {
        const insertAt = entryQueue.findIndex((queued) => !queued.urgent);
        if (insertAt === -1) entryQueue.push(item);
        else entryQueue.splice(insertAt, 0, item);
      } else {
        entryQueue.push(item);
      }
      armEntryPump();
    });
  }

  // Shutdown starts every waiting handler at once, as inline entry would
  // already have done, so none starts after the scheduler has closed.
  function drainEntries() {
    while (entryQueue.length > 0) runQueuedEntry();
  }

  function clearRestartTimer() {
    if (!restartTimer) return;
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  function snapshotHealth() {
    return Object.freeze({
      desiredRunning,
      lastExit,
      lastRestartError,
      persistenceOwnerInstanceId,
      restartCount,
      startupRestartAttempts,
      state,
    });
  }

  function scheduleRestart(exit) {
    if (
      !desiredRunning || closing || restartTimer ||
      state === "closing" || state === "closed"
    ) {
      return;
    }
    state = "restarting";
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (!desiredRunning || closing) return;
      restartCount += 1;
      void start().catch((error) => {
        lastRestartError = Object.freeze({
          code: String(error && error.code || "SCHEDULER_RESTART_FAILED"),
          message: String(error && error.message || error),
        });
        schedulerLog.error(
          `[DurableScheduler] process restart failed after unexpected exit ` +
            `(code=${exit.code == null ? "none" : exit.code} ` +
            `signal=${exit.signal || "none"}): ${lastRestartError.message}`,
        );
      });
    }, restartDelayMs);
    if (typeof restartTimer.unref === "function") restartTimer.unref();
  }

  const configuredMaxPending = Math.max(
    MIN_MAX_PENDING,
    Math.min(
      MAX_MAX_PENDING,
      positiveInteger(process.env.EVEJS_SCHEDULER_MAX_PENDING, DEFAULT_MAX_PENDING),
    ),
  );
  const maxPending = positiveInteger(options.maxPending, configuredMaxPending);

  const client = orderedProcessClientFactory({
    authorityName: "scheduler",
    workerPath: path.join(__dirname, "durableSchedulerProcess.worker.js"),
    env: childEnvironment,
    maxPending,
    requestTimeoutMs,
    startupTimeoutMs: positiveInteger(
      options.startupTimeoutMs,
      defaultStartupTimeoutMs,
    ),
    shutdownTimeoutMs: options.shutdownTimeoutMs || 10_000,
    onEvent(event) {
      if (event.topic !== "scheduler.due" || closing) return;
      const job = event.payload && typeof event.payload === "object" ? event.payload : null;
      const jobID = String(job && job.jobID || "").trim();
      if (!jobID) return;
      // Keep one newest lease event per job while the bounded dispatcher drains.
      dispatchQueue.set(jobID, job);
      drainDispatchQueue();
    },
    onExit(exit) {
      if (!exit || exit.unexpected !== true) return;
      lastExit = Object.freeze({ ...exit });
      const exitSummary =
        `[DurableScheduler] process exited unexpectedly ` +
        `(previousState=${exit.previousState || "unknown"} ` +
        `code=${exit.code == null ? "none" : exit.code} ` +
        `signal=${exit.signal || "none"})`;
      if (exit.previousState === "starting") {
        if (startupRestartAttempts >= maxStartupRestartAttempts) {
          state = "failed";
          schedulerLog.error(`${exitSummary}; startup restart limit reached`);
          return;
        }
        startupRestartAttempts += 1;
      } else if (exit.previousState === "ready") {
        startupRestartAttempts = 0;
      } else {
        state = "failed";
        schedulerLog.warn(`${exitSummary}; state is not restartable`);
        return;
      }
      schedulerLog.warn(`${exitSummary}; scheduling restart`);
      scheduleRestart(exit);
    },
  });

  function start() {
    desiredRunning = true;
    if (state === "started") return Promise.resolve(client.getStats());
    if (startPromise) return startPromise;
    if (closing || state === "closing" || state === "closed") {
      return Promise.reject(new Error("durable scheduler is shutting down"));
    }
    clearRestartTimer();
    state = "starting";
    startPromise = Promise.resolve()
      .then(() => client.start())
      .then((result) => {
        state = "started";
        startupRestartAttempts = 0;
        lastRestartError = null;
        return result;
      })
      .catch((error) => {
        state = desiredRunning && !closing
          ? (restartTimer ? "restarting" : "failed")
          : "closed";
        throw error;
      })
      .finally(() => {
        startPromise = null;
      });
    return startPromise;
  }

  function call(command, payload) {
    return start().then(async () => {
      const startByMs = performance.timeOrigin + performance.now() + requestStartTimeoutMs;
      try {
        return await client.call(command, payload, { startByMs });
      } catch (error) {
        if (
          MUTATING_COMMANDS.has(command) &&
          error?.code === "AUTHORITY_REQUEST_TIMEOUT" &&
          error.phase === "execution"
        ) {
          const ambiguous = new Error("Scheduler request timed out during execution. Commit outcome is unknown.", {
            cause: error,
          });
          ambiguous.code = "SCHEDULED_JOB_COMMIT_AMBIGUOUS";
          throw ambiguous;
        }
        throw error;
      }
    });
  }

  async function inspectStaleLeaseReplacement(job) {
    const jobID = String(job && job.jobID || "unknown");
    const jobType = String(job && job.type || "unknown");
    try {
      const replacement = await call("get", { jobID });
      const replacementState = String(replacement && replacement.state || "");
      if (
        replacement &&
        String(replacement.type || "") === jobType &&
        ["running", "scheduled"].includes(replacementState) &&
        replacement.leaseToken !== (job && job.leaseToken)
      ) {
        schedulerLog.info(
          `[DurableScheduler] Superseded stale lease job=${jobID} ` +
            `type=${jobType} replacementState=${replacementState}; ` +
            `durable work remains queued`,
        );
        return;
      }
    } catch (_) {
      // ignored: if recovery cannot be proven, retain the warning below.
    }
    schedulerLog.warn(
      `[DurableScheduler] dispatch protocol failed job=${jobID} ` +
        "code=SCHEDULED_JOB_LEASE_STALE: Scheduled job lease is stale",
    );
  }

  function reportDispatchProtocolFailure(job, error) {
    if (error && error.code === "SCHEDULED_JOB_LEASE_STALE") {
      const inspectionKey = [
        String(job && job.jobID || "unknown"),
        String(job && job.type || "unknown"),
      ].join("\u001f");
      const existing = staleLeaseInspectionLanes.get(inspectionKey);
      if (existing) {
        return existing;
      }
      const inspection = inspectStaleLeaseReplacement(job).finally(() => {
        if (staleLeaseInspectionLanes.get(inspectionKey) === inspection) {
          staleLeaseInspectionLanes.delete(inspectionKey);
        }
      });
      staleLeaseInspectionLanes.set(inspectionKey, inspection);
      return inspection;
    }
    const jobID = String(job && job.jobID || "unknown");
    schedulerLog.warn(
      `[DurableScheduler] dispatch protocol failed job=${jobID} ` +
        `code=${String(error && error.code || "UNKNOWN")}: ` +
        `${String(error && error.message || "Unknown scheduler failure")}`,
    );
    return Promise.resolve();
  }

  async function dispatch(job) {
    // The lease is extended while a handler runs, so slow but healthy work does
    // not get dispatched again as another copy when it crosses the old 30s
    // deadline. Worker-side concurrency is bounded to match this dispatcher.
    let heartbeat = null;
    let renewing = false;
    try {
      await call("validateLease", {
        jobID: job.jobID,
        leaseToken: job.leaseToken,
      });
      heartbeat = setInterval(() => {
        if (renewing || closing) return;
        renewing = true;
        void call("renewLease", {
          jobID: job.jobID,
          leaseToken: job.leaseToken,
        }).catch((error) => {
          if (error && error.code === "SCHEDULED_JOB_LEASE_STALE") return;
          schedulerLog.warn(
            `[DurableScheduler] lease renewal failed job=${job.jobID} ` +
              `code=${String(error && error.code || "UNKNOWN")}: ` +
              `${String(error && error.message || "Unknown scheduler failure")}`,
          );
        }).finally(() => { renewing = false; });
      }, leaseRenewIntervalMs);
      if (typeof heartbeat.unref === "function") heartbeat.unref();
      const handler = handlers.get(String(job && job.type || ""));
      if (!handler) {
        await call("retry", {
          jobID: job.jobID,
          leaseToken: job.leaseToken,
          dueAtMs: Date.now() + retryBaseMs,
          error: `No handler registered for ${job.type}`,
        });
        return;
      }
      try {
        await enterHandler(() => handler(Object.freeze({
          attempt: Number(job.attempt || 0),
          dueAtMs: Number(job.dueAtMs || 0),
          jobID: String(job.jobID),
          payload: job.payload,
          type: String(job.type),
        })), Boolean(job && job.payload && job.payload.urgent === true));
        await call("ack", {
          jobID: job.jobID,
          leaseToken: job.leaseToken,
        });
      } catch (error) {
        const attempt = Math.max(0, Number(job.attempt) || 0);
        const exponent = Math.min(8, Math.max(0, Number(job.attempt || 1) - 1));
        const errorMsg = error && error.message || "Scheduled handler failed";
        const retried = await call("retry", {
          jobID: job.jobID,
          leaseToken: job.leaseToken,
          dueAtMs: Date.now() + retryBaseMs * (2 ** exponent),
          error: errorMsg,
        });
        if (retried && retried.state === "dead-letter") {
          schedulerLog.error(
            `[DurableScheduler] Dead-lettered job=${job.jobID} type=${job.type} ` +
              `after ${attempt} attempts: ${errorMsg}. It will not run again until ` +
              `it is rescheduled or cancelled; its durable record still holds the ` +
              `work and needs operator or recovery-pass review`,
          );
          return;
        }
        if (attempt >= RETRY_WARN_ATTEMPT) {
          schedulerLog.warn(
            `[DurableScheduler] job=${job.jobID} type=${job.type} failed ` +
              `attempt=${attempt}: ${errorMsg}`,
          );
        }
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  }

  return Object.freeze({
    start,
    schedule: (job) => call("schedule", job),
    scheduleMany: (jobs = []) => {
      const normalized = Array.isArray(jobs) ? jobs : [];
      return normalized.length ? call("scheduleMany", { jobs: normalized }) :
        Promise.resolve({ scheduled: 0, jobs: [] });
    },
    cancel: (jobID) => call("cancel", { jobID }),
    wakeEarlier: (jobID, dueAtMs, options = {}) => call("wakeEarlier", { jobID, dueAtMs, urgent: options && options.urgent === true }),
    list: (query = {}) => call("list", query && typeof query === "object" ? query : {}),
    register(type, handler) {
      const normalizedType = String(type || "").trim();
      if (!normalizedType || typeof handler !== "function") {
        throw new TypeError("scheduler handlers require a type and function");
      }
      if (handlers.has(normalizedType)) {
        throw new Error(`scheduler handler already registered: ${normalizedType}`);
      }
      handlers.set(normalizedType, handler);
      return () => handlers.delete(normalizedType);
    },
    getHealth: snapshotHealth,
    getStats: () => Object.freeze({
      ...client.getStats(),
      // Handler entries waiting for a turn now, and entries ever deferred.
      entries: Object.freeze({
        queued: entryQueue.length,
        deferred: deferredEntries,
      }),
      supervisor: snapshotHealth(),
      dispatch: Object.freeze({
        active: activeDispatches.size,
        queued: dispatchQueue.size,
        maxConcurrent: maxConcurrentDispatch,
      }),
    }),
    cancelMany(jobIDs = []) {
      const normalized = [...new Set((Array.isArray(jobIDs) ? jobIDs : [])
        .map((jobID) => String(jobID || "").trim())
        .filter(Boolean))];
      return normalized.length
        ? call("cancelMany", { jobIDs: normalized })
        : Promise.resolve({ cancelled: 0 });
    },
    resumeDispatch() { return call("resumeDispatch", {}); },
    pauseDispatch() { return call("pauseDispatch", {}); },
    shutdown() {
      if (shutdownPromise) return shutdownPromise;
      closing = true;
      dispatchQueue.clear();
      drainEntries();
      desiredRunning = false;
      state = "closing";
      clearRestartTimer();
      shutdownPromise = (async () => {
        if (startPromise) await startPromise.catch(() => null);
        try {
          return await client.shutdown();
        } finally {
          state = "closed";
        }
      })();
      return shutdownPromise;
    },
  });
}

module.exports = { createDurableScheduler, setIdleHandlerEntryBudgetMs };
