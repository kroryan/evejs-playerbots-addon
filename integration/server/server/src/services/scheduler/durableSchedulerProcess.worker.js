"use strict";

process.env.EVEJS_GAMESTORE_OWNER_ROLE = "scheduler";

const crypto = require("node:crypto");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { isDeepStrictEqual } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");

const {
  installProcessLifecycleLogging,
} = require(path.join(__dirname, "../../utils/processLifecycle"));

installProcessLifecycleLogging({
  appName: "eve.js durable scheduler",
  signals: [],
});

const database = require(path.join(__dirname, "../../gameStore"));
const { shutdownAndExit } = require(path.join(__dirname, "../../gameStore/ownerProcessShutdown"))
  .installOwnerProcessShutdown(database);
const log = require(path.join(__dirname, "../../utils/logger"));
const { createOrderedProcessHost } = require(path.join(
  __dirname,
  "../_shared/orderedProcessHost",
));

const TABLE_NAME = "scheduledJobs";
const DEFAULT_LEASE_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
// A job that cannot succeed used to retry forever. With the backoff capped at
// 256s that is ~15 attempts/hour of invisible failure -- one settlement job
// reached attempt 297 over 20 hours without a single log line, while its
// pending record silently blocked every later operation for that character.
// Past this ceiling a job stops being rescheduled and parks in "dead-letter",
// where it keeps its payload and lastError for a recovery pass to inspect.
// Nothing revives a dead-lettered job automatically: re-`schedule` (which
// resets attempt) or `cancel` are the only ways out, so the ceiling cannot
// become a retry loop of its own.
// Overridable so a test can reach the ceiling without paying 25 durable
// round-trips; production never sets it.
const DEAD_LETTER_ATTEMPT_CEILING = Math.max(
  1,
  Math.trunc(Number(process.env.EVEJS_SCHEDULER_DEAD_LETTER_ATTEMPTS)) || 25,
);
// Shared with the owners that read this state back out of `list()`; see
// scheduledJobStates.js for why it cannot be spelled twice.
const { DEAD_LETTER_JOB_STATE: DEAD_LETTER_STATE } = require(path.join(
  __dirname,
  "./scheduledJobStates",
));
const FLUSH_ATTEMPTS = 3;
const FLUSH_RETRY_DELAY_MS = 100;
// Playerbots add-on: at most this many jobs hold a live lease at once (the
// parent dispatcher matches it), batch scheduling, pause/resume, early wakes,
// lease renewal for slow handlers, and filtered lists.
const DEFAULT_MAX_CONCURRENT_DISPATCH = 64;
const MAX_SCHEDULE_BATCH_SIZE = 1_000;
const MAX_CONCURRENT_DISPATCH = Math.max(
  1,
  Math.min(128, Math.trunc(Number(process.env.EVEJS_SCHEDULER_MAX_CONCURRENT_DISPATCH)) || DEFAULT_MAX_CONCURRENT_DISPATCH),
);
// Playerbots: steps of pilots a player can see (payload.urgent) go first and
// may use a few slots beyond the cap, so a bot under fire near a player is
// not stuck behind minutes of out-of-sight work.
const URGENT_EXTRA_SLOTS = (() => {
  const raw = process.env.EVEJS_SCHEDULER_URGENT_EXTRA_SLOTS;
  const parsed = raw === undefined || raw === null || String(raw).trim() === ""
    ? Number.NaN
    : Math.trunc(Number(raw));
  return Number.isFinite(parsed) ? Math.max(0, Math.min(64, parsed)) : 8;
})();
function isUrgentJob(job) {
  return Boolean(job && job.payload && job.payload.urgent === true);
}
const { listScheduledJobs } = require(path.join(__dirname, "./scheduledJobQuery"));
let dispatchPaused = process.env.EVEJS_SCHEDULER_START_PAUSED === "1";
let publishEvent = null;
let timer = null;
let closing = false;
let jobLane = Promise.resolve();

function runInJobLane(operation) {
  const result = jobLane.then(operation);
  jobLane = result.catch(() => {});
  return result;
}

function cloneValue(value) {
  return value === undefined || value === null
    ? value
    : typeof structuredClone === "function"
      ? structuredClone(value)
      : JSON.parse(JSON.stringify(value));
}

function normalizeJobID(value) {
  const jobID = String(value || "").trim();
  if (!jobID || jobID.length > 320) {
    const error = new Error("Scheduled job ID is invalid");
    error.code = "SCHEDULED_JOB_ID_INVALID";
    throw error;
  }
  return jobID;
}

function normalizeType(value) {
  const type = String(value || "").trim();
  if (!type || type.length > 160) {
    const error = new Error("Scheduled job type is invalid");
    error.code = "SCHEDULED_JOB_TYPE_INVALID";
    throw error;
  }
  return type;
}

function normalizeDueAtMs(value) {
  const dueAtMs = Math.trunc(Number(value));
  if (!Number.isSafeInteger(dueAtMs) || dueAtMs < 0) {
    const error = new Error("Scheduled job due time is invalid");
    error.code = "SCHEDULED_JOB_DUE_INVALID";
    throw error;
  }
  return dueAtMs;
}

function readJobs() {
  database.ensureTable(TABLE_NAME);
  const result = database.read(TABLE_NAME, "/");
  return result && result.success && result.data && typeof result.data === "object"
    ? result.data
    : {};
}

// One job's row, without reading the whole table.
function readJob(jobID) {
  database.ensureTable(TABLE_NAME);
  const result = database.read(TABLE_NAME, `/${normalizeJobID(jobID)}`);
  return result && result.success ? result.data : null;
}

function writeJob(jobID, job) {
  const result = database.write(TABLE_NAME, `/${jobID}`, cloneValue(job));
  if (!result || result.success !== true) {
    const error = new Error(result && result.errorMsg || "Scheduled job write failed");
    error.code = "SCHEDULED_JOB_WRITE_FAILED";
    throw error;
  }
}

async function commitJobs() {
  for (let attempt = 1; attempt <= FLUSH_ATTEMPTS; attempt += 1) {
    const flush = await database.flushTableDurable(TABLE_NAME, { includeSqliteCode: true });
    if (flush.success) return;
    const busy = /^SQLITE_BUSY(?:_|$)/.test(flush.sqliteCode || "");
    if (!busy || attempt === FLUSH_ATTEMPTS) {
      const error = new Error(flush.errorMsg || "Scheduled job flush failed");
      error.code = "SCHEDULED_JOB_COMMIT_AMBIGUOUS";
      throw error;
    }
    await delay(FLUSH_RETRY_DELAY_MS);
  }
}

async function removeJob(jobID) {
  const result = database.remove(TABLE_NAME, `/${jobID}`);
  if (result && result.success === false && result.errorMsg !== "ENTRY_NOT_FOUND") {
    const error = new Error(result.errorMsg || "Scheduled job remove failed");
    error.code = "SCHEDULED_JOB_REMOVE_FAILED";
    throw error;
  }
  return true;
}

function nextWakeAtMs(nowMs = Date.now()) {
  if (dispatchPaused) return null;
  const jobs = Object.values(readJobs()).filter(Boolean);
  const activeLeases = jobs.filter((job) =>
    job.state === "running" && Number(job.leaseUntilMs || 0) > nowMs,
  ).length;
  const availableSlots = Math.max(0, MAX_CONCURRENT_DISPATCH - activeLeases);
  const urgentSlots = Math.max(0, MAX_CONCURRENT_DISPATCH + URGENT_EXTRA_SLOTS - activeLeases);
  let next = Number.POSITIVE_INFINITY;
  for (const job of jobs) {
    if (job.state === DEAD_LETTER_STATE) continue;
    let candidate = Number.POSITIVE_INFINITY;
    const slots = isUrgentJob(job) ? urgentSlots : availableSlots;
    if (job.state === "running") {
      // A full dispatcher wakes when the first live lease runs out.
      const leaseUntilMs = Number(job.leaseUntilMs || 0);
      if (leaseUntilMs <= nowMs && slots > 0) candidate = nowMs;
      else if (leaseUntilMs > nowMs) candidate = leaseUntilMs;
    } else if (job.state === "scheduled" && slots > 0) {
      candidate = Number(job.dueAtMs || 0);
    }
    if (candidate >= 0 && candidate < next) next = candidate;
  }
  return Number.isFinite(next) ? Math.max(nowMs, next) : null;
}

let armedWakeAtMs = null;

function setWakeTimer(wakeAtMs) {
  if (timer) clearTimeout(timer);
  timer = null;
  armedWakeAtMs = null;
  if (closing || wakeAtMs === null) return;
  const delayMs = Math.max(1, Math.min(MAX_TIMER_DELAY_MS, wakeAtMs - Date.now()));
  armedWakeAtMs = Date.now() + delayMs;
  timer = setTimeout(() => {
    timer = null;
    armedWakeAtMs = null;
    void dispatchDueJobs().catch((error) => {
      setImmediate(() => {
        if (database.isPersistenceOwnerFailure(error)) return;
        if (error?.code !== "SCHEDULED_JOB_COMMIT_AMBIGUOUS") throw error;
        if (database.isShutdownInProgress()) return;
        log.error(`[DurableScheduler] Stopping after an unconfirmed job commit: ${error.message}`);
        void shutdownAndExit(error.code, 1);
      });
    });
  }, delayMs);
  if (typeof timer.unref === "function") timer.unref();
}

// Full scan: startup and after each dispatch pass.
function armTimer() {
  setWakeTimer(nextWakeAtMs());
}

// A new or changed job can only move the wake earlier. A removed or postponed
// job leaves the timer where it is; that wake finds nothing due and rescans.
function armTimerAt(wakeAtMs) {
  if (dispatchPaused) return;
  if (timer && armedWakeAtMs !== null && armedWakeAtMs <= wakeAtMs) return;
  setWakeTimer(Math.max(Date.now(), wakeAtMs));
}

// Dispatch passes whose leases are written but not yet saved and published. Shutdown waits for
// them as it waits for the job lane.
const pendingDispatches = new Set();

// The leases are written inside the job lane; the wait for their save is not. That wait is up to
// one 2 s group slot, and holding the lane through it made every other command wait too
// (EW-0627). Commands that run during the wait only change memory, and none of them can act on a
// new lease: its token reaches the game only through the publish below.
function dispatchDueJobs() {
  const pass = runInJobLane(leaseDueJobs).then(publishLeasedJobs);
  pendingDispatches.add(pass);
  const forget = () => pendingDispatches.delete(pass);
  pass.then(forget, forget);
  return pass;
}

async function leaseDueJobs() {
  if (closing || database.isShutdownInProgress() || dispatchPaused) return null;
  const leasedJobs = [];
  const nowMs = Date.now();
  const jobs = Object.values(readJobs())
    .filter(Boolean)
    .sort((left, right) => (Number(isUrgentJob(right)) - Number(isUrgentJob(left))) ||
      (Number(left.dueAtMs) - Number(right.dueAtMs)));
  const activeLeases = jobs.filter((job) =>
    job.state === "running" && Number(job.leaseUntilMs || 0) > nowMs,
  ).length;
  let availableSlots = Math.max(0, MAX_CONCURRENT_DISPATCH - activeLeases);
  // Urgent jobs sort first and may run up to URGENT_EXTRA_SLOTS past the cap.
  let urgentSlots = Math.max(0, MAX_CONCURRENT_DISPATCH + URGENT_EXTRA_SLOTS - activeLeases);
  for (const current of jobs) {
    const urgent = isUrgentJob(current);
    if (urgent ? urgentSlots <= 0 : availableSlots <= 0) {
      if (urgent) continue;
      break;
    }
    let job = current;
    if (job.state === DEAD_LETTER_STATE) continue;
    if (job.state === "running") {
      if (Number(job.leaseUntilMs || 0) > nowMs) continue;
      job = {
        ...job,
        state: "scheduled",
        dueAtMs: nowMs,
        leaseToken: null,
        leaseUntilMs: 0,
      };
    }
    if (job.state !== "scheduled" || Number(job.dueAtMs) > nowMs) continue;
    const leased = {
      ...job,
      state: "running",
      attempt: Math.max(0, Math.trunc(Number(job.attempt) || 0)) + 1,
      leaseToken: crypto.randomUUID(),
      leaseUntilMs: nowMs + DEFAULT_LEASE_MS,
      updatedAtMs: nowMs,
    };
    writeJob(leased.jobID, leased);
    leasedJobs.push(leased);
    availableSlots -= 1;
    urgentSlots -= 1;
  }
  return leasedJobs;
}

async function publishLeasedJobs(leasedJobs) {
  if (leasedJobs === null) return;
  // A lease reaches disk, with the store's next group, before the game hears of it: after a
  // crash a delivered job is never handed out again under a lease nobody saved.
  if (leasedJobs.length > 0) await commitJobs();
  // A cancel, schedule or retry during the wait may have replaced the lease. Only a lease still
  // held now is published: lease tokens are never reused, so one still held was held through the
  // save above and is on disk.
  const jobs = leasedJobs.length > 0 ? readJobs() : {};
  for (const leased of leasedJobs) {
    const current = jobs[leased.jobID];
    if (!current || current.state !== "running" || current.leaseToken !== leased.leaseToken) {
      continue;
    }
    if (publishEvent) publishEvent("scheduler.due", cloneValue(leased));
  }
  armTimer();
}

function requireLease(payload = {}) {
  const jobID = normalizeJobID(payload.jobID);
  const current = readJob(jobID);
  if (!current || current.state !== "running" || current.leaseToken !== payload.leaseToken) {
    const error = new Error("Scheduled job lease is stale");
    error.code = "SCHEDULED_JOB_LEASE_STALE";
    throw error;
  }
  return current;
}

function assertCommandHasTime(command, startByMs) {
  if (performance.timeOrigin + performance.now() >= startByMs) {
    const error = new Error(`Scheduler command ${command} expired before execution`);
    error.code = "AUTHORITY_REQUEST_TIMEOUT";
    throw error;
  }
}

function scheduleOne(payload = {}) {
  const jobID = normalizeJobID(payload.jobID);
  const type = normalizeType(payload.type);
  const dueAtMs = normalizeDueAtMs(payload.dueAtMs);
  const jobPayload = cloneValue(payload.payload || {});
  const current = readJob(jobID);
  // Owners reconcile persisted work after dispatch has already started.
  // Reasserting the same job must not revoke an active handler's lease:
  // its ack/retry still owns this execution. Do not extend the deadline;
  // changed work and expired leases must retain normal rescheduling.
  if (
    current && current.state === "running" && current.leaseToken &&
    Number(current.leaseUntilMs || 0) > Date.now() &&
    current.type === type && current.dueAtMs === dueAtMs &&
    isDeepStrictEqual(current.payload, jobPayload)
  ) {
    return cloneValue(current);
  }
  // Owner reconciliation reasserts every saved deadline at startup. An
  // identical scheduled job is already durable; rewriting it only to bump
  // updatedAtMs cost a committed SQLite write per job.
  if (
    current && current.state === "scheduled" &&
    current.type === type && current.dueAtMs === dueAtMs &&
    isDeepStrictEqual(current.payload, jobPayload)
  ) {
    return cloneValue(current);
  }
  // Scheduling a job that is parked in dead-letter is the deliberate act of
  // re-arming it -- a restart after the fix, or a recovery pass handing the
  // work back. Carrying the exhausted attempt count over would burn the new
  // budget on the first failure, so a dead-lettered job starts clean. This
  // cannot loop: nothing schedules on a timer, only on an explicit request.
  const revived = Boolean(current && current.state === DEAD_LETTER_STATE);
  const next = {
    jobID,
    type,
    dueAtMs,
    payload: jobPayload,
    state: "scheduled",
    attempt: current && current.type === type && !revived
      ? Number(current.attempt || 0)
      : 0,
    leaseToken: null,
    leaseUntilMs: 0,
    lastError: null,
    deadLetteredAtMs: 0,
    createdAtMs: current && current.createdAtMs || Date.now(),
    updatedAtMs: Date.now(),
  };
  writeJob(jobID, next);
  armTimerAt(dueAtMs);
  return cloneValue(next);
}

async function handleCommand(command, payload = {}, { metadata }) {
  assertCommandHasTime(command, metadata.startByMs);
  // Commands answer at once; the store's group save on the 2 s slot writes their changes. A hard
  // kill inside that gap loses them, which the owner accepts.
  if (command === "schedule") {
    return scheduleOne(payload);
  }
  if (command === "scheduleMany") {
    const entries = payload.jobs;
    if (!Array.isArray(entries) || entries.length > MAX_SCHEDULE_BATCH_SIZE) {
      const error = new Error(`Scheduled job batch must contain at most ${MAX_SCHEDULE_BATCH_SIZE} jobs`);
      error.code = "SCHEDULED_JOB_BATCH_INVALID";
      throw error;
    }
    // Validate every entry before writing any.
    for (const entry of entries) {
      normalizeJobID(entry && entry.jobID);
      normalizeType(entry && entry.type);
      normalizeDueAtMs(entry && entry.dueAtMs);
    }
    let scheduled = 0;
    const jobs = entries.map((entry) => {
      const before = readJob(entry.jobID);
      const after = scheduleOne(entry);
      if (!before || before.updatedAtMs !== after.updatedAtMs || before.state !== after.state) scheduled += 1;
      return after;
    });
    return { scheduled, jobs };
  }
  if (command === "pauseDispatch") {
    dispatchPaused = true;
    if (timer) clearTimeout(timer);
    timer = null;
    armedWakeAtMs = null;
    return true;
  }
  if (command === "resumeDispatch") {
    dispatchPaused = false;
    armTimer();
    return true;
  }
  if (command === "cancelMany") {
    const unique = [...new Set((Array.isArray(payload.jobIDs) ? payload.jobIDs : []).map(normalizeJobID))];
    let cancelled = 0;
    for (const jobID of unique) {
      if (readJob(jobID)) cancelled += 1;
      await removeJob(jobID);
    }
    if (cancelled > 0) armTimer();
    return { cancelled };
  }
  if (command === "wakeEarlier") {
    // Checked and changed inside the sole scheduler owner: a job claimed
    // between a caller's list and this command keeps its live lease.
    const jobID = normalizeJobID(payload.jobID);
    const dueAtMs = normalizeDueAtMs(payload.dueAtMs);
    const current = readJob(jobID);
    if (!current) return null;
    const markUrgent = payload.urgent === true && current.state === "scheduled" && !isUrgentJob(current);
    if (current.state !== "scheduled" || (current.dueAtMs <= dueAtMs && !markUrgent)) return cloneValue(current);
    const next = { ...current, dueAtMs: Math.min(current.dueAtMs, dueAtMs), updatedAtMs: Date.now(),
      ...(markUrgent ? { payload: { ...(current.payload || {}), urgent: true } } : {}) };
    writeJob(jobID, next);
    armTimerAt(next.dueAtMs);
    return cloneValue(next);
  }
  if (command === "renewLease") {
    // A slow but healthy handler keeps its lease instead of being handed out
    // again as a second copy.
    const current = requireLease(payload);
    const nowMs = Date.now();
    const next = { ...current, leaseUntilMs: nowMs + DEFAULT_LEASE_MS, updatedAtMs: nowMs };
    writeJob(current.jobID, next);
    return cloneValue(next);
  }
  if (command === "cancel") {
    await removeJob(normalizeJobID(payload.jobID));
    armTimer();
    return true;
  }
  if (command === "ack") {
    const current = requireLease(payload);
    await removeJob(current.jobID);
    armTimer();
    return true;
  }
  if (command === "validateLease") {
    requireLease(payload);
    return true;
  }
  if (command === "retry") {
    const current = requireLease(payload);
    const attempt = Math.max(0, Math.trunc(Number(current.attempt) || 0));
    const deadLettered = attempt >= DEAD_LETTER_ATTEMPT_CEILING;
    const next = {
      ...current,
      state: deadLettered ? DEAD_LETTER_STATE : "scheduled",
      dueAtMs: deadLettered
        ? Number(current.dueAtMs) || Date.now()
        : normalizeDueAtMs(payload.dueAtMs),
      leaseToken: null,
      leaseUntilMs: 0,
      lastError: String(payload.error || "").slice(0, 1000),
      deadLetteredAtMs: deadLettered
        ? Number(current.deadLetteredAtMs) || Date.now()
        : 0,
      updatedAtMs: Date.now(),
    };
    writeJob(current.jobID, next);
    armTimer();
    return cloneValue(next);
  }
  if (command === "get") {
    return cloneValue(readJob(payload.jobID) || null);
  }
  if (command === "list") {
    return listScheduledJobs(readJobs(), payload);
  }
  const error = new Error(`Unknown scheduler command: ${command}`);
  error.code = "SCHEDULER_COMMAND_UNKNOWN";
  throw error;
}

createOrderedProcessHost({
  authorityName: "scheduler",
  onStart({ publish }) {
    database.ensureTable(TABLE_NAME);
    publishEvent = publish;
    armTimer();
  },
  handleCommand(command, payload, context) {
    return runInJobLane(() => handleCommand(command, payload, context));
  },
  async onShutdown() {
    closing = true;
    if (timer) clearTimeout(timer);
    timer = null;
    await jobLane;
    await Promise.allSettled([...pendingDispatches]);
    return database.shutdown("scheduler-host");
  },
});
