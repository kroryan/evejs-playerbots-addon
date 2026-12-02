"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const serverRoot = path.join(repoRoot, "integration/server/server");
const schedulerDir = path.join(serverRoot, "src/services/scheduler");
const botsDir = path.join(serverRoot, "src/services/playerbots");
const sceneDir = path.join(serverRoot, "src/space/runtime/scene");

function cloneJson(value) {
  return value === undefined || value === null ? value : JSON.parse(JSON.stringify(value));
}

function loadSchedulerWorker({ env = {}, nowMs = 1_000_000, initialJobs = {} } = {}) {
  const filename = path.join(schedulerDir, "durableSchedulerProcess.worker.js");
  const source = fs.readFileSync(filename, "utf8");
  const rows = cloneJson(initialJobs);
  const timers = [];
  let nextTimerId = 1;
  let currentNow = nowMs;
  let host = null;
  const published = [];

  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(currentNow);
      else super(...args);
    }
    static now() {
      return currentNow;
    }
  }

  const db = {
    ensureTable() {},
    read(_table, key) {
      if (key === "/") return { success: true, data: cloneJson(rows) };
      const id = key.slice(1);
      if (Object.prototype.hasOwnProperty.call(rows, id)) {
        return { success: true, data: cloneJson(rows[id]) };
      }
      return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
    },
    write(_table, key, value) {
      rows[key.slice(1)] = cloneJson(value);
      return { success: true };
    },
    remove(_table, key) {
      const id = key.slice(1);
      if (!Object.prototype.hasOwnProperty.call(rows, id)) {
        return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
      }
      delete rows[id];
      return { success: true };
    },
    async flushTableDurable() {
      return { success: true };
    },
    isShutdownInProgress: () => false,
    isPersistenceOwnerFailure: () => false,
    shutdown: async () => ({ success: true }),
  };

  const sandbox = {
    __dirname: schedulerDir,
    __filename: filename,
    process: { env: { ...env } },
    Date: FakeDate,
    structuredClone,
    console,
    Math,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Map,
    Set,
    Promise,
    Error,
    TypeError,
    setImmediate,
    setTimeout(fn, delayMs) {
      const handle = { id: nextTimerId++, fn, delayMs, cleared: false, unref() {} };
      timers.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.cleared = true;
    },
    require(spec) {
      if (spec.startsWith("node:")) return require(spec);
      if (spec.endsWith("processLifecycle")) return { installProcessLifecycleLogging() {} };
      if (spec.endsWith("ownerProcessShutdown")) {
        return { installOwnerProcessShutdown: () => ({ shutdownAndExit() {} }) };
      }
      if (spec.endsWith("orderedProcessHost")) {
        return { createOrderedProcessHost: (cfg) => { host = cfg; } };
      }
      if (spec.endsWith("gameStore")) return db;
      if (spec.endsWith("utils/logger")) return { info() {}, warn() {}, error() {}, debug() {} };
      if (spec.endsWith("scheduledJobStates")) return { DEAD_LETTER_JOB_STATE: "dead-letter" };
      if (spec.endsWith("scheduledJobQuery")) return { listScheduledJobs: (all) => Object.values(all) };
      return require(spec);
    },
  };

  new vm.Script(source, { filename }).runInNewContext(sandbox);
  host.onStart({ publish: (topic, payload) => published.push({ topic, payload }) });

  return {
    rows,
    timers,
    published,
    setNow(next) { currentNow = next; },
    activeTimer() {
      for (let i = timers.length - 1; i >= 0; i -= 1) {
        if (!timers[i].cleared) return timers[i];
      }
      return null;
    },
    command(name, payload = {}) {
      return host.handleCommand(name, payload, {
        metadata: { startByMs: Number.POSITIVE_INFINITY },
      });
    },
  };
}

function loadDurableScheduler({ env = {} } = {}) {
  const filename = path.join(schedulerDir, "durableScheduler.js");
  const source = fs.readFileSync(filename, "utf8");
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    __dirname: schedulerDir,
    __filename: filename,
    process: { pid: 4242, env: { ...env } },
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Map,
    Set,
    Promise,
    Error,
    TypeError,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    require(spec) {
      if (spec.startsWith("node:")) return require(spec);
      if (spec.endsWith("utils/logger")) return { info() {}, warn() {}, error() {}, debug() {} };
      if (spec.endsWith("orderedProcessClient")) {
        return { createOrderedProcessClient: () => { throw new Error("unexpected default client"); } };
      }
      if (spec.endsWith("persistenceLeasePolicy")) {
        return { configuredLeaseMs: () => 15_000, recommendedOuterStartupTimeoutMs: () => 20_000 };
      }
      return require(spec);
    },
  };
  new vm.Script(source, { filename }).runInNewContext(sandbox);
  return mod.exports;
}

function compileBotModule(name, mocks = {}, env = {}) {
  const filename = path.join(botsDir, name);
  const source = fs.readFileSync(filename, "utf8");
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    __filename: filename,
    __dirname: botsDir,
    process: { env: { ...env }, pid: 4242 },
    Buffer,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    Promise,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Symbol,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Reflect,
    Error,
    TypeError,
    JSON,
    require(spec) {
      if (Object.prototype.hasOwnProperty.call(mocks, spec)) return mocks[spec];
      if (spec.startsWith("node:") || spec === "path" || spec === "fs" || spec === "crypto") return require(spec);
      if (spec.startsWith("./")) return require(path.join(botsDir, spec));
      throw new Error(`Unexpected require(${spec}) in ${name}`);
    },
  };
  sandbox.globalThis = sandbox;
  new vm.Script(source, { filename }).runInNewContext(sandbox);
  return mod.exports;
}

// ============================================================================
// 1. durableSchedulerProcess.worker.js
// ============================================================================

test("scheduler worker: URGENT_EXTRA_SLOTS=0 disables extra slots while unset defaults to 8", () => {
  const now = 1_000_000;
  const initialJobs = {
    running1: {
      jobID: "running1",
      type: "test.job",
      state: "running",
      dueAtMs: now - 5_000,
      leaseToken: "lease-1",
      leaseUntilMs: now + 30_000,
      payload: {},
    },
    urgent1: {
      jobID: "urgent1",
      type: "test.job",
      state: "scheduled",
      dueAtMs: now - 1_000,
      leaseToken: null,
      leaseUntilMs: 0,
      payload: { urgent: true },
    },
  };

  const zeroExtra = loadSchedulerWorker({
    env: {
      EVEJS_SCHEDULER_MAX_CONCURRENT_DISPATCH: "1",
      EVEJS_SCHEDULER_URGENT_EXTRA_SLOTS: "0",
    },
    nowMs: now,
    initialJobs,
  });
  assert.equal(
    zeroExtra.activeTimer().delayMs,
    30_000,
    "URGENT_EXTRA_SLOTS=0 must wait for the running lease to expire rather than falling back to 8",
  );

  const defaultExtra = loadSchedulerWorker({
    env: {
      EVEJS_SCHEDULER_MAX_CONCURRENT_DISPATCH: "1",
    },
    nowMs: now,
    initialJobs,
  });
  assert.equal(
    defaultExtra.activeTimer().delayMs,
    1,
    "unset URGENT_EXTRA_SLOTS must still grant extra slots to urgent due jobs",
  );
});

test("scheduler worker: ack, cancel, cancelMany, and retry immediately re-arm timer for waiting due jobs", async () => {
  const now = 2_000_000;
  const baseEnv = {
    EVEJS_SCHEDULER_MAX_CONCURRENT_DISPATCH: "1",
    EVEJS_SCHEDULER_URGENT_EXTRA_SLOTS: "0",
    EVEJS_SCHEDULER_DEAD_LETTER_ATTEMPTS: "2",
  };
  const makeJobs = (attempt = 1) => ({
    busy: {
      jobID: "busy",
      type: "test.job",
      state: "running",
      attempt,
      dueAtMs: now - 5_000,
      leaseToken: "lease-busy",
      leaseUntilMs: now + 30_000,
      payload: {},
    },
    waiting: {
      jobID: "waiting",
      type: "test.job",
      state: "scheduled",
      attempt: 0,
      dueAtMs: now - 500,
      leaseToken: null,
      leaseUntilMs: 0,
      payload: {},
    },
  });

  // ack frees the slot -> immediate wake (1 ms) instead of 30 s lease wait
  const ackWorker = loadSchedulerWorker({ env: baseEnv, nowMs: now, initialJobs: makeJobs() });
  assert.equal(ackWorker.activeTimer().delayMs, 30_000);
  await ackWorker.command("ack", { jobID: "busy", leaseToken: "lease-busy" });
  assert.equal(ackWorker.activeTimer().delayMs, 1);

  // cancel frees the slot -> immediate wake
  const cancelWorker = loadSchedulerWorker({ env: baseEnv, nowMs: now, initialJobs: makeJobs() });
  assert.equal(cancelWorker.activeTimer().delayMs, 30_000);
  await cancelWorker.command("cancel", { jobID: "busy" });
  assert.equal(cancelWorker.activeTimer().delayMs, 1);

  // cancelMany with 0 matches does not churn timer; with >0 matches re-arms immediately
  const cancelManyWorker = loadSchedulerWorker({ env: baseEnv, nowMs: now, initialJobs: makeJobs() });
  const timerCountBefore = cancelManyWorker.timers.length;
  const noopRes = await cancelManyWorker.command("cancelMany", { jobIDs: ["nonexistent"] });
  assert.equal(noopRes.cancelled, 0);
  assert.equal(cancelManyWorker.timers.length, timerCountBefore);
  const cancelRes = await cancelManyWorker.command("cancelMany", { jobIDs: ["busy"] });
  assert.equal(cancelRes.cancelled, 1);
  assert.equal(cancelManyWorker.activeTimer().delayMs, 1);

  // retry to future backoff frees the slot -> immediate wake for waiting due job
  const retryWorker = loadSchedulerWorker({ env: baseEnv, nowMs: now, initialJobs: makeJobs(1) });
  assert.equal(retryWorker.activeTimer().delayMs, 30_000);
  const retried = await retryWorker.command("retry", {
    jobID: "busy",
    leaseToken: "lease-busy",
    dueAtMs: now + 60_000,
    error: "transient",
  });
  assert.equal(retried.state, "scheduled");
  assert.equal(retryWorker.activeTimer().delayMs, 1);

  // dead-lettered retry also frees the slot -> immediate wake for waiting due job
  const dlWorker = loadSchedulerWorker({ env: baseEnv, nowMs: now, initialJobs: makeJobs(2) });
  assert.equal(dlWorker.activeTimer().delayMs, 30_000);
  const dead = await dlWorker.command("retry", {
    jobID: "busy",
    leaseToken: "lease-busy",
    dueAtMs: now + 60_000,
    error: "permanent",
  });
  assert.equal(dead.state, "dead-letter");
  assert.equal(dlWorker.activeTimer().delayMs, 1);
});

test("scheduler worker: armTimerAt honors dispatchPaused and wakeEarlier arms at next.dueAtMs", async () => {
  const now = 3_000_000;
  const pausedWorker = loadSchedulerWorker({
    env: { EVEJS_SCHEDULER_START_PAUSED: "1" },
    nowMs: now,
  });
  assert.equal(pausedWorker.timers.length, 0);
  await pausedWorker.command("schedule", {
    jobID: "job-1",
    type: "test.job",
    dueAtMs: now + 5_000,
    payload: {},
  });
  assert.equal(pausedWorker.timers.length, 0, "schedule while paused must not arm a timer");
  await pausedWorker.command("wakeEarlier", {
    jobID: "job-1",
    dueAtMs: now + 1_000,
    urgent: true,
  });
  assert.equal(pausedWorker.timers.length, 0, "wakeEarlier while paused must not arm a timer");

  await pausedWorker.command("resumeDispatch", {});
  assert.equal(pausedWorker.activeTimer().delayMs, 1_000);

  // wakeEarlier with urgent: true and a later payload.dueAtMs must arm at next.dueAtMs (min)
  const wakeWorker = loadSchedulerWorker({
    env: { EVEJS_SCHEDULER_MAX_CONCURRENT_DISPATCH: "1" },
    nowMs: now,
    initialJobs: {
      busy: {
        jobID: "busy",
        type: "test.job",
        state: "running",
        dueAtMs: now - 1_000,
        leaseToken: "lease-busy",
        leaseUntilMs: now + 20_000,
        payload: {},
      },
      target: {
        jobID: "target",
        type: "test.job",
        state: "scheduled",
        dueAtMs: now + 5_000,
        leaseToken: null,
        leaseUntilMs: 0,
        payload: {},
      },
    },
  });
  // Before urgent promotion, normal slots are full so timer waits for lease expiry (20 s).
  assert.equal(wakeWorker.activeTimer().delayMs, 20_000);
  const updated = await wakeWorker.command("wakeEarlier", {
    jobID: "target",
    dueAtMs: now + 15_000,
    urgent: true,
  });
  assert.equal(updated.dueAtMs, now + 5_000);
  assert.equal(updated.payload.urgent, true);
  assert.equal(
    wakeWorker.activeTimer().delayMs,
    5_000,
    "wakeEarlier must arm using next.dueAtMs (5000 ms), not payload.dueAtMs (15000 ms)",
  );
});

// ============================================================================
// 2. durableScheduler.js
// ============================================================================

test("durableScheduler: maxPending defaults to 2048 and honors clamped EVEJS_SCHEDULER_MAX_PENDING", () => {
  const captureMaxPending = (env, options = {}) => {
    let seen = null;
    const { createDurableScheduler } = loadDurableScheduler({ env });
    createDurableScheduler({
      ...options,
      orderedProcessClientFactory(cfg) {
        seen = cfg.maxPending;
        return { start: async () => ({}), call: async () => true, shutdown: async () => ({}), getStats: () => ({}) };
      },
    });
    return seen;
  };

  assert.equal(captureMaxPending({}), 2048);
  assert.equal(captureMaxPending({ EVEJS_SCHEDULER_MAX_PENDING: "512" }), 512);
  assert.equal(captureMaxPending({ EVEJS_SCHEDULER_MAX_PENDING: "10" }), 64);
  assert.equal(captureMaxPending({ EVEJS_SCHEDULER_MAX_PENDING: "99999" }), 8192);
  assert.equal(captureMaxPending({ EVEJS_SCHEDULER_MAX_PENDING: "512" }, { maxPending: 300 }), 300);
});

test("durableScheduler: URGENT_EXTRA_SLOTS=0, shutdown clears dispatchQueue, and urgent entryQueue preserves FIFO", async () => {
  // Part A: URGENT_EXTRA_SLOTS=0 prevents urgent job from exceeding maxConcurrentDispatch,
  // and shutdown sets closing + clears dispatchQueue before draining entries.
  const calls = [];
  let emitEvent = null;
  let releaseFirstHandler = null;
  const firstStarted = new Promise((resolve) => {
    const { createDurableScheduler } = loadDurableScheduler({
      env: { EVEJS_SCHEDULER_URGENT_EXTRA_SLOTS: "0" },
    });
    const scheduler = createDurableScheduler({
      maxConcurrentDispatch: 1,
      handlerEntryBudgetMs: 100,
      orderedProcessClientFactory(cfg) {
        emitEvent = cfg.onEvent;
        return {
          start: async () => ({}),
          call: async (cmd, payload) => {
            calls.push({ cmd, jobID: payload && payload.jobID });
            return true;
          },
          shutdown: async () => ({}),
          getStats: () => ({}),
        };
      },
    });
    scheduler.register("work", async (job) => {
      if (job.jobID === "job-1") {
        resolve(scheduler);
        await new Promise((r) => { releaseFirstHandler = r; });
      }
    });
    emitEvent({ topic: "scheduler.due", payload: { jobID: "job-1", type: "work", leaseToken: "l1", payload: {} } });
    emitEvent({ topic: "scheduler.due", payload: { jobID: "job-urgent", type: "work", leaseToken: "l2", payload: { urgent: true } } });
  });

  const scheduler = await firstStarted;
  assert.equal(scheduler.getStats().dispatch.active, 1);
  assert.equal(
    scheduler.getStats().dispatch.queued,
    1,
    "URGENT_EXTRA_SLOTS=0 must keep urgent job queued while the single dispatch slot is occupied",
  );

  const shutdownPromise = scheduler.shutdown();
  assert.equal(scheduler.getStats().dispatch.queued, 0, "shutdown must clear dispatchQueue immediately");
  releaseFirstHandler();
  await shutdownPromise;
  assert.equal(
    calls.some((entry) => entry.jobID === "job-urgent"),
    false,
    "queued jobs must never be dispatched after shutdown begins",
  );

  // Part B: Urgent FIFO ordering in entryQueue ahead of non-urgent deferred entries.
  let emitOrderEvent = null;
  const startedOrder = [];
  const { createDurableScheduler } = loadDurableScheduler({});
  const orderScheduler = createDurableScheduler({
    maxConcurrentDispatch: 16,
    handlerEntryBudgetMs: 0,
    orderedProcessClientFactory(cfg) {
      emitOrderEvent = cfg.onEvent;
      return {
        start: async () => ({}),
        call: async () => true,
        shutdown: async () => ({}),
        getStats: () => ({}),
      };
    },
  });
  let completedCount = 0;
  let allDoneResolve = null;
  const allDone = new Promise((resolve) => { allDoneResolve = resolve; });
  orderScheduler.register("ordered", async (job) => {
    startedOrder.push(job.jobID);
    completedCount += 1;
    if (completedCount === 6) allDoneResolve();
  });

  // First event runs inline (or defers when budget is 0); all queued entries then pump in priority FIFO order.
  for (const [jobID, urgent] of [
    ["first-normal", false],
    ["normal-1", false],
    ["normal-2", false],
    ["urgent-1", true],
    ["normal-3", false],
    ["urgent-2", true],
  ]) {
    emitOrderEvent({
      topic: "scheduler.due",
      payload: { jobID, type: "ordered", leaseToken: `tok-${jobID}`, payload: urgent ? { urgent: true } : {} },
    });
  }
  await allDone;
  await orderScheduler.shutdown();

  // With handlerEntryBudgetMs=0, entryTurnSpentMs(0) < entryBudget(0) is false, so all 6 enter entryQueue:
  // urgent-1, urgent-2 preserve FIFO ahead of first-normal, normal-1, normal-2, normal-3.
  assert.deepEqual(startedOrder, [
    "urgent-1",
    "urgent-2",
    "first-normal",
    "normal-1",
    "normal-2",
    "normal-3",
  ]);
});

// ============================================================================
// 3. bootstrap.js, playerBotReactionLoop.js, playerBotDirectorProcessRuntime.js
// ============================================================================

test("bootstrap: guards reaction loop install on AUTOSTART and stops background runtimes before space shutdown", async () => {
  const filename = path.join(serverRoot, "bootstrap.js");
  const source = fs.readFileSync(filename, "utf8");

  async function bootWithEnv(env) {
    const events = [];
    const hooks = new Map();
    const mod = { exports: {} };
    const mocks = {
      "./src/config/dataRoot": { resolveDataRootPath: () => "/tmp" },
      "./src/config": {
        initializeConfigFiles: () => ({ createdFiles: [], hydratedFiles: [], migratedFromLegacy: false, version: {} }),
        logRetentionHours: 24,
        logArchiveMaxMegabytes: 10,
      },
      "./src/network/protocolProfile": { CLIENT_COMPATIBILITY_PROFILE: {} },
      "./src/utils/rotatingLog": { pruneLogArchivesSync: () => ({ deletedFiles: 0, orphanedLockOwnerFiles: 0, failedPaths: [], skippedLockedPaths: [] }) },
      "./src/utils/logger": { info() {}, warn() {}, err() {}, error() {}, debug() {}, success() {}, line() {}, spacer() {}, logAsciiLogo() {} },
      "./src/contentPacks/contentPackManager": { initializeContentPacks: () => [] },
      "./src/gameStore/staticDataBuild": { validateInstalledStaticData() {} },
      "./src/gameStore/storeRoot": { resolveDataDir: () => "/tmp", resolveStoreRoot: () => "/tmp" },
      "./src/contentPacks/autoInstallContentPacks": { autoInstallContentPacks: () => ({}), describeAutoInstall: () => [] },
      "./src/services/dungeon/dungeonAuthority": { initializeDungeonAuthority() {} },
      "./src/utils/processLifecycle": { installProcessLifecycleLogging() {} },
      "./src/services/overview/overviewMotdBootstrap": { installSharedOverviewMotd() {} },
      "./src/services/_shared/presenceReconciler": { start() {} },
      "./src/services/serviceManager": class ServiceManager { constructor() { this.count = 0; } lookup() { return null; } },
      "./src/runtimeContext": { createRuntimeContext: (ctx) => ctx },
      "./src/_secondary/express/evejsWebGatewayRuntime": { createEvejsWebGatewayRuntime: () => ({}) },
      "./src/secondaryServiceLoader": { loadSecondaryServices() {} },
      "./src/network/tcp": async () => ({}),
      "./src/services/baseService": class BaseService {},
      "./src/gameStore": {
        registerShutdownHook(name, fn) {
          hooks.set(name, fn);
          return () => hooks.delete(name);
        },
        shutdown: async () => ({ success: true }),
      },
      "./src/services/scheduler/productionSchedulerRuntime": {
        createProductionSchedulerRuntime: () => ({
          start: async () => ({}),
          shutdown: async () => { events.push("scheduler.shutdown"); },
        }),
      },
      "./src/services/account/productionWalletAuthorityRuntime": {
        createProductionWalletAuthorityRuntime: () => ({
          start: async () => ({}),
          shutdown: async () => { events.push("wallet.shutdown"); },
        }),
      },
      "./src/services/seasons/installEventRuntime": { install() {} },
      "./src/services/homefront/installHomefront": { installHomefront() {} },
      "./src/services/incursion/installIncursions": { installIncursions() {} },
      "./src/services/observatoryFlashpoint/installObservatoryFlashpoints": { installObservatoryFlashpoints() {} },
      "./src/services/homefront/homefrontHooks": { rewards: { flushOperations() {} } },
      "./src/space/runtime": { stopTicking() {} },
      "./src/services/playerbots/playerBotStructureReadThrottle": { install() {} },
      "./src/services/playerbots/playerBotReactionLoop": {
        install() { events.push("reactionLoop.install"); },
        stop() { events.push("reactionLoop.stop"); },
      },
      "./src/services/playerbots/playerBotDirectorProcessRuntime": {
        stop() { events.push("directorProcess.stop"); },
      },
      "./src/services/playerbots/playerBotSpaceRuntime": {
        shutdown() { events.push("spaceRuntime.shutdown"); },
      },
      "./src/services/account/walletMarketTransactionRetention": { pruneLegacyMarketTransactions: () => 0 },
      "./src/services/account/walletState": { lowerCharacterBalancesToWalletLimitAsync: async () => ({ lowered: 0, failed: [] }) },
      "./src/services/agent/agentMissionRuntime": {
        reconcileUnavailableContentPackMissions: () => ({ retired: 0, dungeonInstancesRemoved: 0, skippedPendingSettlements: 0 }),
      },
      "./src/services/playerbots/playerBotAutonomyRuntime": { isExternalAddonMode: () => false },
    };

    const normalizeSpec = (spec) => {
      if (spec.startsWith(serverRoot)) {
        const rel = "./" + path.relative(serverRoot, spec).replace(/\\/g, "/");
        return rel;
      }
      return spec;
    };

    const sandbox = {
      module: mod,
      exports: mod.exports,
      __dirname: serverRoot,
      __filename: filename,
      process: { env: { ...env } },
      console,
      Promise,
      Date,
      Math,
      Number,
      String,
      Boolean,
      Object,
      Array,
      Map,
      Set,
      Error,
      setInterval,
      clearInterval,
      require(spec) {
        if (spec === "path") return path;
        if (spec === "fs") return { existsSync: () => false, readdirSync: () => [] };
        const normalized = normalizeSpec(spec);
        if (Object.prototype.hasOwnProperty.call(mocks, normalized)) return mocks[normalized];
        throw new Error(`Unexpected require(${spec}) -> ${normalized} in bootstrap.js`);
      },
    };
    new vm.Script(source, { filename }).runInNewContext(sandbox);
    const world = await mod.exports.bootWorld({
      installLifecycleLogging: false,
      logBanner: false,
      validateStaticTables: false,
      installContentPacks: false,
      preloadDatabase: false,
      ensureCoreFixtures: false,
      resetAsteroidBelts: false,
      registerServices: false,
      startSecondaryServices: false,
      installOverviewMotd: false,
      startPresenceReconciler: false,
      startLogArchivePruning: false,
      seedPlayerBots: false,
      startTCP: false,
      startDurableOwners: true,
    });
    return { world, events, hooks };
  }

  const disabled = await bootWithEnv({ EVEJS_PLAYER_BOTS_AUTOSTART: "0" });
  assert.equal(disabled.events.includes("reactionLoop.install"), false);
  await disabled.world.shutdown();
  assert.deepEqual(disabled.events.slice(0, 3), [
    "reactionLoop.stop",
    "directorProcess.stop",
    "spaceRuntime.shutdown",
  ]);

  const enabled = await bootWithEnv({});
  assert.equal(enabled.events[0], "reactionLoop.install");
  enabled.events.length = 0;
  const hook = enabled.hooks.get("playerbot-space-actors");
  assert.equal(typeof hook, "function");
  hook();
  assert.deepEqual(enabled.events, [
    "reactionLoop.stop",
    "directorProcess.stop",
    "spaceRuntime.shutdown",
  ]);
  await enabled.world.shutdown();
});

test("playerBotReactionLoop: stop() clears timers/director and beat() auto-stops during shutdown", () => {
  let shuttingDown = false;
  let directorStops = 0;
  let bridgeStarts = 0;
  let scans = 0;
  const loop = compileBotModule("playerBotReactionLoop.js", {
    "../../gameStore": { isShutdownInProgress: () => shuttingDown },
    "./playerBotDirectorProcessRuntime": { start() {}, stop() { directorStops += 1; } },
    "./playerBotBrainBridge": { start() { bridgeStarts += 1; }, pollKillmails() {} },
    "./playerBotFightBackRuntime": { scanIntruders() { scans += 1; } },
  });

  loop.install();
  assert.ok(loop._testing.state.timer, "install() arms kick timer");
  loop._testing.state.running = true;

  loop._testing.beat();
  assert.equal(loop.status().ticks, 1);
  assert.equal(bridgeStarts, 1);
  assert.equal(scans, 1);

  shuttingDown = true;
  loop._testing.beat();
  assert.equal(loop.status().ticks, 1, "beat() must return early when shutdown is in progress");
  assert.equal(loop.status().running, false, "beat() must stop loop when shutdown is in progress");
  assert.equal(loop._testing.state.timer, null);
  assert.equal(directorStops, 1);

  // Explicit stop() is safe and idempotent.
  loop.install();
  assert.ok(loop._testing.state.timer);
  loop.stop();
  assert.equal(loop._testing.state.timer, null);
  assert.equal(loop.status().running, false);
  assert.equal(directorStops, 2);
});

test("playerBotDirectorProcessRuntime: awaitingSeq guard, 128 MB child heap cap, and peekCharacterRecord", async () => {
  const forkCalls = [];
  const sent = [];
  let fakeChild = null;
  let peekCalls = 0;
  let getCalls = 0;
  let runDirectorCalls = 0;
  let releaseExecute = null;

  const runtime = compileBotModule(
    "playerBotDirectorProcessRuntime.js",
    {
      child_process: {
        fork(workerFile, args, opts) {
          forkCalls.push({ workerFile, args, opts });
          fakeChild = Object.assign(new EventEmitter(), {
            connected: true,
            killed: false,
            send(msg) { sent.push(msg); },
            kill() { this.killed = true; },
          });
          return fakeChild;
        },
      },
      "../../utils/logger": { info() {}, warn() {}, error() {} },
      "../character/characterState": {
        peekCharacterRecord(id) {
          peekCalls += 1;
          return id === 77 ? { shipTypeID: 670 } : { solarSystemID: 30000142 };
        },
        getCharacterRecord() {
          getCalls += 1;
          return { shipTypeID: 670 };
        },
      },
      "./playerBotRuntime": {
        getPlanningRoster: () => [{ characterID: 101, characterName: "Pilot 101", specialty: "mining", corporationID: 1 }],
      },
      "./playerBotDirectorRuntime": {
        listActiveWorkEntries: () => [],
        isEnabled: () => true,
        isBusy: () => false,
        getBotDirectorAssignment: () => ({}),
        runDirector: async () => {
          runDirectorCalls += 1;
          await new Promise((resolve) => { releaseExecute = resolve; });
          return { passWallMs: 5 };
        },
      },
      "./playerBotSpaceRuntime": {
        inSpaceActors: () => [],
        splitWork: () => ({ sleeping: new Set() }),
        getConnectedBotCharacterIDs: () => new Set(),
        admitForWork() {},
      },
      "./playerBotCapacityRuntime": { getHumanControlledBotIDs: () => new Set() },
      "./playerBotConfigurationRuntime": { getSettings: () => ({ directorProcessEnabled: true }) },
      "./playerBotLoadController": { getPlayerBotLoadController: () => ({ getStatus: () => ({}) }) },
      "./playerBotQuietTravelRuntime": { watchedSystems: () => new Set() },
    },
    { NODE_OPTIONS: "--max-old-space-size=8192" },
  );

  // 1. Default 128 MB heap cap and NODE_OPTIONS scrubbed from child env
  runtime._testing.spawn();
  assert.equal(forkCalls.length, 1);
  assert.deepEqual([...forkCalls[0].opts.execArgv], ["--max-old-space-size=128"]);
  assert.equal(forkCalls[0].opts.env.NODE_OPTIONS, undefined);

  // 2. awaitingSeq prevents duplicate snapshots while a plan is in flight
  runtime._testing.onMessage({ type: "ready", pid: 9001 });
  runtime._testing.tick();
  assert.equal(sent.filter((m) => m.type === "snapshot").length, 1);
  assert.equal(runtime._testing.state.awaitingSeq, 1);

  runtime._testing.tick();
  assert.equal(sent.filter((m) => m.type === "snapshot").length, 1, "in-flight awaitingSeq blocks overlapping snapshot");

  // Stale plan with wrong seq is ignored and leaves awaitingSeq intact
  runtime._testing.onMessage({ type: "plan", seq: 0, characterIDs: [101] });
  assert.equal(runtime._testing.state.awaitingSeq, 1);
  assert.equal(runDirectorCalls, 0);

  // Matching plan clears awaitingSeq and starts execute(); second plan while executing is ignored
  runtime._testing.onMessage({ type: "plan", seq: 1, characterIDs: [101] });
  assert.equal(runtime._testing.state.awaitingSeq, 0);
  assert.equal(runtime._testing.state.executing, true);
  assert.equal(runDirectorCalls, 1);

  runtime._testing.onMessage({ type: "plan", seq: 1, characterIDs: [101] });
  assert.equal(runDirectorCalls, 1, "overlapping plan while executing must be ignored");

  releaseExecute();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtime._testing.state.executing, false);

  // 3. 30 s stale awaitingSince guard unblocks tick()
  runtime._testing.tick();
  assert.equal(runtime._testing.state.awaitingSeq, 2);
  runtime._testing.state.awaitingSince = Date.now() - 31_000;
  runtime._testing.tick();
  assert.equal(runtime._testing.state.awaitingSeq, 3, "stale awaitingSeq (>30 s) must allow a fresh snapshot");

  // 4. Child exit clears awaitingSeq and awaitingSince
  fakeChild.emit("exit", 1, null);
  assert.equal(runtime._testing.state.awaitingSeq, 0);
  assert.equal(runtime._testing.state.awaitingSince, 0);
  runtime.stop();

  // 5. Env override EVEJS_PLAYER_BOTS_DIRECTOR_MAX_OLD_SPACE_MB (and 64 MB floor)
  const customRuntime = compileBotModule(
    "playerBotDirectorProcessRuntime.js",
    {
      child_process: {
        fork(_workerFile, _args, opts) {
          forkCalls.push({ opts });
          return Object.assign(new EventEmitter(), { connected: true, send() {}, kill() {} });
        },
      },
      "./playerBotConfigurationRuntime": { getSettings: () => ({ directorProcessEnabled: true }) },
    },
    { EVEJS_PLAYER_BOTS_DIRECTOR_MAX_OLD_SPACE_MB: "256" },
  );
  customRuntime._testing.spawn();
  assert.deepEqual([...forkCalls[1].opts.execArgv], ["--max-old-space-size=256"]);
  customRuntime._testing.state.awaitingSeq = 9;
  customRuntime._testing.state.awaitingSince = Date.now();
  customRuntime.stop();
  assert.equal(customRuntime._testing.state.awaitingSeq, 0);
  assert.equal(customRuntime._testing.state.awaitingSince, 0);

  const clampedRuntime = compileBotModule(
    "playerBotDirectorProcessRuntime.js",
    {
      child_process: {
        fork(_workerFile, _args, opts) {
          forkCalls.push({ opts });
          return Object.assign(new EventEmitter(), { connected: true, send() {}, kill() {} });
        },
      },
      "./playerBotConfigurationRuntime": { getSettings: () => ({ directorProcessEnabled: true }) },
    },
    { EVEJS_PLAYER_BOTS_DIRECTOR_MAX_OLD_SPACE_MB: "32" },
  );
  clampedRuntime._testing.spawn();
  assert.deepEqual([...forkCalls[2].opts.execArgv], ["--max-old-space-size=64"]);
  clampedRuntime.stop();

  // 6. skipReason prefers zero-clone peekCharacterRecord over getCharacterRecord
  const peekCallsBefore = peekCalls;
  assert.equal(runtime._testing.skipReason(77, {}), "in a capsule");
  assert.equal(peekCalls, peekCallsBefore + 1);
  assert.equal(getCalls, 0);
});

// ============================================================================
// 4. space/runtime/scene/tick.js
// ============================================================================

test("scene/tick: hoists lazy requires, caches scene callbacks in WeakMap, and fast-skips absent subsystems and full shields", () => {
  const filename = path.join(sceneDir, "tick.js");
  const source = fs.readFileSync(filename, "utf8");
  const mod = { exports: {} };

  const lazyRequireCounts = new Map();
  const directRequireCounts = new Map();
  const callCounts = {
    drone: 0,
    surveyProbe: 0,
    superweapon: 0,
    superTitanShow: 0,
    remoteRepair: 0,
    tractorBeam: 0,
    mtu: 0,
    ordinaryLogoff: 0,
    safeLogoff: 0,
    normalizeCondition: 0,
    buildSuperweaponCallbacks: 0,
    buildTractorBeamCallbacks: 0,
  };
  const seenSuperweaponCallbacks = [];
  const seenTractorBeamCallbacks = [];
  let controlledStaticHosts = [];

  const lazyModules = {
    "../services/incursion/incursionSystemEffects": { refreshScene() {} },
    "../services/dungeon/siteHazardOutcomes": { recoverForScene() {} },
    "../services/seasons/eventWorldRuntime": { tickScene() {} },
    "../services/seasons/eventHooks": { trail: { tickScene() {} } },
    "../services/security/crimewatchState": { tickScene() {}, evaluateRemoteAssistance: () => ({ success: true }) },
    "./npc": { tickScene() {} },
    "../services/bounty/bountyRuntime": { tickScene() {} },
    "../services/mining/miningRuntime": { tickScene() {} },
    "../services/drone/droneRuntime": { tickScene() { callCounts.drone += 1; } },
    "../services/fighter/fighterRuntime": { tickScene() {} },
    "../services/exploration/hackingMgrService": { tickScene() {} },
    "../services/exploration/wormholes/wormholeRuntime": { tickScene() {} },
    "./combat/breacherPods": { tickScene() {} },
    "../services/dynamic/essFieldRuntime": { enforceEntity() {} },
    "../services/starbase/starbaseRepairRuntime": { canRechargeStarbaseShield: () => false },
    "./transitions": { dockSession: () => ({ success: true }) },
    "../services/spaceComponents/towGameObjectiveRuntime": { tickScene() {} },
    "../services/activity/pvpFilamentQueueRuntime": { tickScene() {} },
    "../services/activity/voidReplayRuntime": { tickScene() {} },
    "./npc/beltRatRuntime": { tickScene() {} },
    "../services/ship/safeLogoffRuntime": { processScene() { callCounts.safeLogoff += 1; } },
  };

  const sandbox = {
    module: mod,
    exports: mod.exports,
    __dirname: sceneDir,
    __filename: filename,
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Map,
    Set,
    WeakMap,
    Error,
    require(spec) {
      if (spec === "path") return path;
      const key = String(spec).replace(/\\/g, "/");
      directRequireCounts.set(key, (directRequireCounts.get(key) || 0) + 1);
      if (key.endsWith("spatialTrace")) return { recordSimulationState() {} };
      if (key.endsWith("tickProfiler")) return { section: (_n, fn) => fn(), now: () => 0, add() {} };
      if (key.endsWith("starbaseDefenseRuntime")) return { isStarbaseBattery: () => false };
      if (key.endsWith("/config")) return { miningEnabled: true, wormholesEnabled: true };
      if (key.endsWith("utils/logger")) return { info() {}, warn() {}, error() {}, debug() {} };
      if (key.endsWith("itemStore")) {
        return {
          normalizeShipConditionState(cs) {
            callCounts.normalizeCondition += 1;
            return { shieldCharge: 1, armorDamage: 0, damage: 0, charge: 1, ...(cs || {}) };
          },
        };
      }
      if (key.endsWith("mobileTractorUnitRuntime")) return { tickScene() { callCounts.mtu += 1; } };
      if (key.endsWith("surveyProbeRuntime")) {
        return {
          isSurveyProbeType: (entity) => Boolean(entity && entity.isProbe === true),
          tickScene() { callCounts.surveyProbe += 1; },
        };
      }
      if (key.endsWith("npcAnchorRelevance")) {
        return { isAnchorRelevanceEnabled: () => false, hasStartupAnchorRelevanceContext: () => false };
      }
      if (key.endsWith("commandBurstRuntime")) return { discardTimedCommandBurstHistoryBefore() {} };
      if (key.endsWith("entosisLinkRuntime")) {
        return { tickSovereigntyCaptureForScene: () => ({ success: true }) };
      }
      if (key.endsWith("tractorBeamRuntime")) {
        return {
          tickScene(_scene, _now, cb) {
            callCounts.tractorBeam += 1;
            seenTractorBeamCallbacks.push(cb);
          },
        };
      }
      if (key.endsWith("remoteRepairShowRuntime")) return { tickScene() { callCounts.remoteRepair += 1; } };
      if (key.endsWith("missileReloads")) return { flushDogmaReloadsAtSimTime() {} };
      if (key.endsWith("superweaponRuntime")) {
        return {
          tickScene(_scene, _now, cb) {
            callCounts.superweapon += 1;
            seenSuperweaponCallbacks.push(cb);
          },
          tickSuperTitanShowScene(_scene, _now, cb) {
            callCounts.superTitanShow += 1;
            seenSuperweaponCallbacks.push(cb);
          },
        };
      }
      if (key === "../state") return { passiveShieldRechargeEnabled: true };
      if (key === "../destinyDeliveryEligibility") return { isReadyForDestiny: () => false };
      if (key === "../destinyTick") return { runDueDestinyTicks: () => [] };
      if (key === "../visionsEwarNotice") return { retryPendingVisionsModuleCycles() {} };
      if (key === "../entityCapacitor") {
        return {
          getEntityCapacitorRatio: () => 1,
          setEntityCapacitorRatio() {},
          persistEntityCapacitorRatio() {},
        };
      }
      if (key === "../entityOwnerSession") return { getOwningSessionForEntity: () => null };
      if (key === "../entitySpacePersistence") return { persistDynamicEntity() {} };
      if (key === "../entosisCapture") return { sovereigntyCaptureTickRequiresStructureSync: () => false };
      if (key === "../hudIconStates") return { tickHudIconStateExpiries() {} };
      if (key === "../inventorySpaceEntity") return { CATEGORY_STARBASE: 23 };
      if (key === "../moduleCycleSchedule") {
        return { getEffectCycleBoundaryMs: (effectState) => effectState.nextCycleAtMs || Number.MAX_SAFE_INTEGER };
      }
      if (key === "../moduleHeat") return { advanceEntityRackHeat() {} };
      if (key === "../moduleRuntimeCallbacks") {
        return {
          buildSuperweaponRuntimeCallbacks(scene) {
            callCounts.buildSuperweaponCallbacks += 1;
            return { kind: "superweapon", scene };
          },
          buildTractorBeamRuntimeCallbacks(scene) {
            callCounts.buildTractorBeamCallbacks += 1;
            return { kind: "tractorBeam", scene };
          },
        };
      }
      if (key === "../../../common/numbers") {
        return {
          clamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v)),
          roundNumber: (v) => v,
          toFiniteNumber: (v, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb),
          toInt: (v, fb = 0) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : fb),
        };
      }
      if (key === "../passiveDerivedState") {
        return {
          advancePassiveRechargeRatio: (ratio, dt) => Math.min(1, ratio + dt * 0.1),
          settlePassiveRechargeRatio: (ratio) => ratio,
        };
      }
      if (key === "../runtimeModuleBoundary") {
        return {
          lazyRequire(id) {
            lazyRequireCounts.set(id, (lazyRequireCounts.get(id) || 0) + 1);
            return lazyModules[id];
          },
        };
      }
      if (key === "../shipHealthState") {
        return {
          buildShipHealthTransitionResult: () => ({}),
          notifyShipHealthAttributesToSession() {},
        };
      }
      if (key === "../starbaseDefenseTick") return { tickStarbaseDefenseForScene() {} };
      if (key === "../structureSessionHost") return { getControlledStaticStructureDogmaHosts: () => controlledStaticHosts };
      if (key === "../structureTether") return { tickSceneStructureTethers() {} };
      if (key === "../ordinaryLogoff") return { processScene() { callCounts.ordinaryLogoff += 1; } };
      if (key.endsWith("playerBotUnobservedScenePolicy")) return { shouldRefreshSystemEffects: () => true };
      return {};
    },
  };

  new vm.Script(source, { filename }).runInNewContext(sandbox);
  const tickMixin = mod.exports;

  function makeScene(systemID) {
    let simNowMs = 10_000;
    return Object.assign(
      {
        systemID,
        sceneKey: `solar-system:${systemID}`,
        _nextTickSequence: 1,
        sessions: new Map(),
        droneEntityIDs: new Set(),
        dynamicEntities: new Map(),
        remoteRepairShowController: null,
        superTitanShowController: null,
        advanceClock(wallclockNow) {
          simNowMs += 100;
          return { simNowMs, simDeltaMs: 100, wallclockNowMs: wallclockNow };
        },
        refreshSessionClockSnapshot() {},
        bringOutTheDeads() {},
        checkForceFieldBoundaries() {},
        sweepStrandedDestinySessions() {},
        settleTransientStargateActivationStates: () => [],
        pruneExpiredCommandBurstBuffs() {},
        validateAllTargetLocks() {},
        processStargateJumpCloakExpirations() {},
        processCloakProximityDecloaks() {},
      },
      tickMixin,
    );
  }

  // 1. Plain ship with full shield (shieldCharge === 1) and no optional subsystems:
  // every absent subsystem and full-shield normalization must be skipped across ticks.
  const sceneA = makeScene(30000142);
  const ship = {
    itemID: 1,
    kind: "ship",
    capacitorCapacity: 100,
    capacitorRechargeRate: 10_000,
    shieldCapacity: 500,
    shieldRechargeRate: 10_000,
    conditionState: { shieldCharge: 1, armorDamage: 0, damage: 0, charge: 1 },
    activeModuleEffects: new Map(),
  };
  sceneA.dynamicEntities.set(ship.itemID, ship);

  sceneA.tick(10_100);
  sceneA.tick(10_200);
  sceneA.tick(10_300);

  assert.equal(callCounts.drone, 0);
  assert.equal(callCounts.surveyProbe, 0);
  assert.equal(callCounts.superweapon, 0);
  assert.equal(callCounts.superTitanShow, 0);
  assert.equal(callCounts.remoteRepair, 0);
  assert.equal(callCounts.tractorBeam, 0);
  assert.equal(callCounts.mtu, 0);
  assert.equal(callCounts.ordinaryLogoff, 0);
  assert.equal(callCounts.safeLogoff, 0);
  assert.equal(callCounts.normalizeCondition, 0, "full shield ship must skip normalizeShipConditionState");

  // Every hoisted lazy module was resolved at most once across 3 ticks.
  for (const [id, count] of lazyRequireCounts) {
    assert.equal(count, 1, `lazyRequire(${id}) should only run once, saw ${count}`);
  }
  assert.equal(
    directRequireCounts.get("../../../services/playerbots/playerBotUnobservedScenePolicy"),
    1,
    "playerBotUnobservedScenePolicy should be hoisted after first lookup",
  );

  // 2. Enabling each subsystem triggers only the active ones and reuses WeakMap-cached callbacks.
  ship.conditionState.shieldCharge = 0.5;
  ship.activeModuleEffects.set(10, { superweaponEffect: true, nextCycleAtMs: Number.MAX_SAFE_INTEGER });
  ship.activeModuleEffects.set(11, { tractorBeamEffect: true, nextCycleAtMs: Number.MAX_SAFE_INTEGER });
  sceneA.dynamicEntities.set(2, { itemID: 2, kind: "deployable" });
  sceneA.dynamicEntities.set(3, { itemID: 3, kind: "probe", isProbe: true });
  sceneA.droneEntityIDs.add(99);
  sceneA.sessions.set(1, { clientID: 1 });
  sceneA.remoteRepairShowController = { active: true };
  sceneA.superTitanShowController = { active: true };

  sceneA.tick(10_400);
  sceneA.tick(10_500);

  assert.equal(callCounts.drone, 2);
  assert.equal(callCounts.surveyProbe, 2);
  assert.equal(callCounts.superweapon, 2);
  assert.equal(callCounts.superTitanShow, 2);
  assert.equal(callCounts.remoteRepair, 2);
  assert.equal(callCounts.tractorBeam, 2);
  assert.equal(callCounts.mtu, 2);
  assert.equal(callCounts.ordinaryLogoff, 2);
  assert.equal(callCounts.safeLogoff, 2);
  assert.ok(callCounts.normalizeCondition >= 2, "damaged shield must run passive shield recharge");
  assert.ok(ship.conditionState.shieldCharge > 0.5, "damaged shield must recharge");

  // WeakMap caching: 1 builder call per scene despite 4 superweapon/show uses and 2 tractor beam uses.
  assert.equal(callCounts.buildSuperweaponCallbacks, 1);
  assert.equal(callCounts.buildTractorBeamCallbacks, 1);
  assert.equal(seenSuperweaponCallbacks[0], seenSuperweaponCallbacks[1]);
  assert.equal(seenSuperweaponCallbacks[0], seenSuperweaponCallbacks[2]);
  assert.equal(seenTractorBeamCallbacks[0], seenTractorBeamCallbacks[1]);
  assert.equal(directRequireCounts.get("../ordinaryLogoff"), 1, "ordinaryLogoff must be hoisted after first lookup");

  // 3. Controlled static structure superweapon triggers superweapon tick on a second scene with its own cached callback.
  const sceneB = makeScene(30000144);
  controlledStaticHosts = [{
    itemID: 500,
    kind: "structure",
    activeModuleEffects: new Map([[50, { superweaponEffect: true, nextCycleAtMs: Number.MAX_SAFE_INTEGER }]]),
  }];
  sceneB.tick(10_600);
  assert.equal(callCounts.superweapon, 3);
  assert.equal(callCounts.buildSuperweaponCallbacks, 2);
  assert.notEqual(seenSuperweaponCallbacks[0], seenSuperweaponCallbacks[seenSuperweaponCallbacks.length - 1]);
});
