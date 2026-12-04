"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const util = require("node:util");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const srcRoot = path.join(root, "integration/server/server/src");

function compileModule(relPath, mocks = {}, extraGlobals = {}) {
  const filename = path.join(srcRoot, relPath);
  const dirname = path.dirname(filename);
  const source = fs.readFileSync(filename, "utf8");
  const mod = { exports: {} };
  const customRequire = (spec) => {
    if (Object.prototype.hasOwnProperty.call(mocks, spec)) {
      return mocks[spec];
    }
    if (path.isAbsolute(spec)) {
      for (const [key, value] of Object.entries(mocks)) {
        if (key.startsWith(".") && path.resolve(dirname, key) === path.resolve(spec)) {
          return value;
        }
        if (spec.endsWith(key)) {
          return value;
        }
      }
    }
    if (spec.startsWith("node:") || ["path", "fs", "crypto", "util"].includes(spec)) {
      return require(spec);
    }
    throw new Error(`Unexpected require(${spec}) in ${relPath}`);
  };
  const extraNames = Object.keys(extraGlobals);
  const extraValues = extraNames.map((k) => extraGlobals[k]);
  const wrapper = `(function(exports, require, module, __filename, __dirname${extraNames.length ? `, ${extraNames.join(", ")}` : ""}) {\n${source}\n})`;
  const fn = vm.runInThisContext(wrapper, { filename });
  fn(mod.exports, customRequire, mod, filename, dirname, ...extraValues);
  return { exports: mod.exports };
}

function createFakeFrozenIntern() {
  function deepFreeze(value) {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    return Object.freeze(value);
  }
  function createFrozenIntern() {
    const byJson = new Map();
    const stats = { hits: 0, misses: 0, skipped: 0, lookups: 0, lookupHits: 0 };
    return {
      intern(value) {
        if (value === null || typeof value !== "object") {
          stats.skipped += 1;
          return value;
        }
        const key = JSON.stringify(value);
        if (byJson.has(key)) {
          stats.hits += 1;
          return byJson.get(key);
        }
        stats.misses += 1;
        const frozen = deepFreeze(value);
        byJson.set(key, frozen);
        return frozen;
      },
      lookup(value) {
        stats.lookups += 1;
        if (value === null || typeof value !== "object") return null;
        const hit = byJson.get(JSON.stringify(value)) || null;
        if (hit) stats.lookupHits += 1;
        return hit;
      },
      stats: () => ({ ...stats, entries: byJson.size, buckets: byJson.size }),
    };
  }
  return { createFrozenIntern, deepFreeze };
}

test("playerBotCombatProgressRuntime writes incrementally per bot and supports flushNow/removeProgress/forgetPilot", () => {
  const store = {};
  const writes = [];
  const removes = [];
  let timer = null;

  const repo = {
    ensureTable() {},
    read(_table, key) {
      assert.ok(key.startsWith("/_combatProgress/"), `expected per-bot path, got ${key}`);
      const id = key.slice("/_combatProgress/".length);
      return Object.prototype.hasOwnProperty.call(store, id)
        ? { success: true, data: store[id] }
        : { success: false, errorMsg: "ENTRY_NOT_FOUND" };
    },
    write(_table, key, value) {
      writes.push({ path: key, value });
      assert.ok(key.startsWith("/_combatProgress/"), `expected per-bot write path, got ${key}`);
      store[key.slice("/_combatProgress/".length)] = value;
      return { success: true };
    },
    remove(_table, key) {
      removes.push(key);
      assert.ok(key.startsWith("/_combatProgress/"), `expected per-bot remove path, got ${key}`);
      delete store[key.slice("/_combatProgress/".length)];
      return { success: true };
    },
  };

  const { exports: runtime } = compileModule(
    "services/playerbots/playerBotCombatProgressRuntime.js",
    {
      "../../gameStore/tableRepository": { createTableRepository: () => repo },
      "../../gameStore": { registerShutdownHook() {} },
    },
    {
      setTimeout(cb) {
        timer = cb;
        return { unref() {} };
      },
      clearTimeout() {
        timer = null;
      },
    },
  );

  runtime.recordSiteClear(101, 5001, 1);
  runtime.recordSiteClear(102, 5002, 2);
  assert.equal(writes.length, 0);
  assert.equal(runtime.getProgress(101).highestClearedTier, 1);
  assert.equal(runtime.getProgress(102).highestClearedTier, 2);

  runtime.flushNow();
  assert.deepEqual(
    writes.map((w) => w.path).sort(),
    ["/_combatProgress/101", "/_combatProgress/102"],
  );
  assert.equal(timer, null);

  // Calling flushNow when clean is a no-op
  runtime.flushNow();
  assert.equal(writes.length, 2);

  // Dirtying only bot 101 writes only /_combatProgress/101 (bot 102 is untouched)
  runtime.recordSiteClear(101, 5003, 2);
  runtime.flushNow();
  assert.equal(writes.length, 3);
  assert.equal(writes[2].path, "/_combatProgress/101");
  assert.equal(store["101"].completedSiteCount, 2);
  assert.equal(store["102"].completedSiteCount, 1);

  // forgetPilot discards unflushed in-memory state without touching repo
  runtime.recordSiteClear(103, 5004, 1);
  runtime.forgetPilot(103);
  runtime.flushNow();
  assert.equal(writes.length, 3);
  assert.equal(runtime.getProgress(103).highestClearedTier, 0);

  // removeProgress removes persisted record and clears pending entry
  runtime.recordSiteClear(101, 5005, 3);
  assert.equal(runtime.removeProgress(101), true);
  assert.deepEqual(removes, ["/_combatProgress/101"]);
  assert.equal(runtime.getProgress(101).highestClearedTier, 0);
  runtime.flushNow();
  assert.equal(writes.length, 3);
});

test("sqliteStore configures pragmas, caches statements, pushes down single-key reads, and clamps busy_timeout around WAL TRUNCATE", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-sqlite-unit-"));
  const dbFile = path.join(tmpDir, "gamestore.sqlite");
  const walFile = `${dbFile}-wal`;

  const createdDbs = [];
  let fakeSharedSchema = false;
  let throwOnTruncate = false;

  class FakeDatabase {
    constructor(filePath, options = {}) {
      this.filePath = filePath;
      this.options = options;
      this.open = true;
      this.inTransaction = false;
      this.pragmas = [];
      this.busyTimeout = 5000;
      this.prepareCounts = new Map();
      this.tables = new Map();
      this.views = new Set();
      this.legacyDungeonRows = new Map();
      this.legacyDungeonCollectionRows = new Map();
      createdDbs.push(this);
    }
    pragma(expr, opts = {}) {
      this.pragmas.push(expr);
      if (expr === "application_id") return fakeSharedSchema ? 0x4556454a : 0;
      if (expr === "user_version") return 36;
      if (expr === "busy_timeout" && opts.simple) return this.busyTimeout;
      const busyMatch = /^busy_timeout\s*=\s*(\d+)$/.exec(expr);
      if (busyMatch) {
        this.busyTimeout = Number(busyMatch[1]);
        return this.busyTimeout;
      }
      if (expr === "wal_checkpoint(TRUNCATE)") {
        if (throwOnTruncate) throw new Error("WAL_BUSY_SIMULATED");
        return [{ busy: 0, log: 10, checkpointed: 10 }];
      }
      if (expr === "wal_checkpoint(PASSIVE)") {
        return [{ busy: 0, log: 4, checkpointed: 4 }];
      }
      return 0;
    }
    exec(sql) {
      const m = /CREATE TABLE IF NOT EXISTS "([^"]+)"/.exec(sql);
      if (m && !this.tables.has(m[1])) {
        this.tables.set(m[1], new Map());
      }
    }
    transaction(fn) {
      const run = (...args) => {
        const prev = this.inTransaction;
        this.inTransaction = true;
        try {
          return fn(...args);
        } finally {
          this.inTransaction = prev;
        }
      };
      run.immediate = run;
      run.deferred = run;
      return run;
    }
    prepare(sql) {
      this.prepareCounts.set(sql, (this.prepareCounts.get(sql) || 0) + 1);
      const self = this;
      return {
        get(...args) {
          if (sql.includes("PRAGMA table_info")) return undefined;
          if (sql === "SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?") {
            const [type, name] = args;
            if (type === "view") return self.views.has(name) ? { 1: 1 } : undefined;
            return self.tables.has(name) ? { 1: 1 } : undefined;
          }
          if (sql.includes("FROM dungeon_instances_legacy_rows WHERE legacy_key = ?")) {
            const json = self.legacyDungeonRows.get(args[0]);
            return json !== undefined ? { json } : undefined;
          }
          if (sql.includes("FROM dungeon_instances_collection_legacy_rows WHERE legacy_key = ?")) {
            const json = self.legacyDungeonCollectionRows.get(args[0]);
            return json !== undefined ? { json } : undefined;
          }
          const singleMatch = /^SELECT json FROM "([^"]+)" WHERE key = \?$/.exec(sql);
          if (singleMatch) {
            const tbl = self.tables.get(singleMatch[1]);
            const json = tbl && tbl.get(args[0]);
            return json !== undefined ? { json } : undefined;
          }
          return undefined;
        },
        all(...args) {
          if (sql.startsWith("PRAGMA table_info('_persistence_owners')")) {
            return ["owner_role", "epoch", "instance_id", "active", "exclusive", "lease_expires_at", "acquired_at", "released_at"].map((name) => ({ name }));
          }
          if (sql.startsWith("PRAGMA table_info('_persistence_outbox')")) {
            return ["operation_id", "table_name", "owner_role", "owner_epoch", "owner_instance_id", "upserts_json", "deletes_json", "state", "created_at", "applied_at"].map((name) => ({ name }));
          }
          const allMatch = /^SELECT key, json FROM "([^"]+)"$/.exec(sql);
          if (allMatch) {
            const tbl = self.tables.get(allMatch[1]) || new Map();
            return [...tbl.entries()].map(([key, json]) => ({ key, json }));
          }
          const inMatch = /^SELECT key, json FROM "([^"]+)" WHERE key IN \(\?, \?\)$/.exec(sql);
          if (inMatch) {
            const tbl = self.tables.get(inMatch[1]) || new Map();
            const out = [];
            for (const k of args) {
              if (tbl.has(k)) out.push({ key: k, json: tbl.get(k) });
            }
            return out;
          }
          return [];
        },
        run() {
          return { changes: 1, lastInsertRowid: 1 };
        },
      };
    }
    close() {
      this.open = false;
    }
  }

  const savedRole = process.env.EVEJS_GAMESTORE_OWNER_ROLE;
  const savedCacheKb = process.env.EVEJS_SQLITE_CACHE_SIZE_KB;
  const savedStmtCache = process.env.EVEJS_SQLITE_STMT_CACHE;

  try {
    const { exports: sqliteStore } = compileModule("gameStore/sqliteStore.js", {
      "better-sqlite3": FakeDatabase,
      "./storeRoot": {
        assertOutsideSourceStore: (p) => path.resolve(p),
        resolveStoreRoot: () => tmpDir,
      },
      "./persistenceLeasePolicy": { DEFAULT_LEASE_MS: 30_000, MIN_LEASE_MS: 5_000 },
      "./shared-schema/version": {
        APPLICATION_ID: 0x4556454a,
        SCHEMA_VERSION: 36,
        TYPED_TABLES: new Set(["dungeonRuntimeState", "items", "playerBots"]),
      },
      "./shared-schema/subtreeDigests": {
        hasSubtreeDigests: () => false,
        subtreeDigests: () => "{}",
      },
      "./shared-schema/walletChargeSql": {
        tryWriteCorporationCharge: () => false,
      },
      "./shared-schema/upgrades": {
        applySharedSchemaUpgrades() {},
      },
    });

    // 1. ROW_GROUPS.playerBots includes _combatProgress and round-trips cleanly
    assert.deepEqual(sqliteStore.rowGroupsFor("playerBots"), ["_taskRecords", "_combatProgress"]);
    const exploded = sqliteStore.explodeToRows("playerBots", {
      _combatProgress: { "101": { highestClearedTier: 3 } },
    });
    assert.deepEqual(exploded._combatProgress, {});
    assert.deepEqual(exploded[`_combatProgress${sqliteStore.ROW_KEY_SEP}101`], { highestClearedTier: 3 });
    assert.deepEqual(sqliteStore.assembleFromRows("playerBots", exploded), {
      _combatProgress: { "101": { highestClearedTier: 3 } },
    });

    // 2. Role-scaled cache_size and temp_store = MEMORY
    delete process.env.EVEJS_GAMESTORE_OWNER_ROLE;
    delete process.env.EVEJS_SQLITE_CACHE_SIZE_KB;
    delete process.env.EVEJS_SQLITE_STMT_CACHE;
    const worldDb = sqliteStore.init(dbFile);
    assert.ok(worldDb.pragmas.includes("temp_store = MEMORY"));
    assert.ok(worldDb.pragmas.includes("cache_size = -65536"));

    // 3. Prepared statement cache + positive-only sqlite_master cache
    assert.throws(() => sqliteStore.loadExistingRows("items"), { code: "SQLITE_TABLE_NOT_FOUND" });
    worldDb.tables.set("items", new Map([["100", JSON.stringify({ itemID: 100, qty: 5 })]]));
    assert.equal(sqliteStore.loadExistingRows("items").length, 1);
    assert.equal(sqliteStore.loadExistingRows("items").length, 1);
    assert.equal(sqliteStore.loadExistingTablePath("items", ["100", "qty"]).value, 5);
    assert.equal(sqliteStore.loadExistingTablePath("items", ["100", "qty"]).value, 5);
    assert.equal(worldDb.prepareCounts.get("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?"), 1);
    assert.equal(worldDb.prepareCounts.get('SELECT key, json FROM "items"'), 1);
    assert.equal(worldDb.prepareCounts.get('SELECT json FROM "items" WHERE key = ?'), 1);

    // Kill switch disables statement caching
    process.env.EVEJS_SQLITE_STMT_CACHE = "0";
    assert.equal(sqliteStore.loadExistingTablePath("items", ["100", "qty"]).value, 5);
    assert.equal(worldDb.prepareCounts.get('SELECT json FROM "items" WHERE key = ?'), 2);
    delete process.env.EVEJS_SQLITE_STMT_CACHE;

    // 4. checkpointWal: no-op, PASSIVE, TRUNCATE busy_timeout clamp & restore (including on throw)
    fs.writeFileSync(walFile, Buffer.alloc(1024));
    assert.deepEqual(
      sqliteStore.checkpointWal({ passiveAboveBytes: 4096, truncateAboveBytes: 8192 }),
      { checkpointed: false, mode: null, walBytes: 1024 },
    );

    fs.writeFileSync(walFile, Buffer.alloc(6000));
    const passive = sqliteStore.checkpointWal({ passiveAboveBytes: 4096, truncateAboveBytes: 8192 });
    assert.equal(passive.checkpointed, true);
    assert.equal(passive.mode, "PASSIVE");

    fs.writeFileSync(walFile, Buffer.alloc(12000));
    worldDb.busyTimeout = 30000;
    worldDb.pragmas.length = 0;
    const trunc = sqliteStore.checkpointWal({ passiveAboveBytes: 4096, truncateAboveBytes: 8192 });
    assert.equal(trunc.checkpointed, true);
    assert.equal(trunc.mode, "TRUNCATE");
    assert.equal(worldDb.busyTimeout, 30000, "busy_timeout restored after TRUNCATE");
    const clampIdx = worldDb.pragmas.indexOf("busy_timeout = 1000");
    const cpIdx = worldDb.pragmas.indexOf("wal_checkpoint(TRUNCATE)");
    const restoreIdx = worldDb.pragmas.indexOf("busy_timeout = 30000");
    assert.ok(clampIdx >= 0 && cpIdx > clampIdx && restoreIdx > cpIdx, "clamped <= 1000ms before TRUNCATE and restored after");

    throwOnTruncate = true;
    worldDb.busyTimeout = 30000;
    assert.throws(() => sqliteStore.checkpointWal({ passiveAboveBytes: 4096, truncateAboveBytes: 8192 }), /WAL_BUSY_SIMULATED/);
    assert.equal(worldDb.busyTimeout, 30000, "busy_timeout restored in finally even when TRUNCATE throws");
    throwOnTruncate = false;

    sqliteStore.close();

    // 5. Wallet role (-16384), lease-keeper initialized:true (-4096), readOnly (-16384), and sharedSchema single-key pushdown
    process.env.EVEJS_GAMESTORE_OWNER_ROLE = "wallet";
    const walletDb = sqliteStore.init(dbFile);
    assert.ok(walletDb.pragmas.includes("cache_size = -16384"));
    sqliteStore.close();

    const leaseDb = sqliteStore.init(dbFile, { initialized: true });
    assert.ok(leaseDb.pragmas.includes("cache_size = -4096"));
    sqliteStore.close();

    fakeSharedSchema = true;
    const sharedDb = sqliteStore.init(dbFile, { readOnly: true });
    assert.ok(sharedDb.pragmas.includes("cache_size = -16384"));
    sharedDb.views.add("dungeonRuntimeState");
    sharedDb.views.add("playerBots");
    sharedDb.legacyDungeonRows.set(
      `instancesByID${sqliteStore.ROW_KEY_SEP}701`,
      JSON.stringify({ instanceID: 701, lifecycleState: "active" }),
    );
    sharedDb.tables.set(
      "playerBots",
      new Map([[`_combatProgress${sqliteStore.ROW_KEY_SEP}55`, JSON.stringify({ highestClearedTier: 4 })]]),
    );

    const dungeonRes = sqliteStore.loadExistingTablePath("dungeonRuntimeState", ["instancesByID", "701", "lifecycleState"]);
    assert.deepEqual(dungeonRes, { exists: true, value: "active" });
    assert.equal(
      sharedDb.prepareCounts.get("SELECT COALESCE(json -> '$.legacyScalar', json) AS json FROM dungeon_instances_legacy_rows WHERE legacy_key = ?"),
      1,
    );
    const botRes = sqliteStore.loadExistingTablePath("playerBots", ["_combatProgress", "55", "highestClearedTier"]);
    assert.deepEqual(botRes, { exists: true, value: 4 });
    assert.equal(sharedDb.prepareCounts.get('SELECT json FROM "playerBots" WHERE key = ?'), 1);

    sqliteStore.close();
  } finally {
    if (savedRole === undefined) delete process.env.EVEJS_GAMESTORE_OWNER_ROLE;
    else process.env.EVEJS_GAMESTORE_OWNER_ROLE = savedRole;
    if (savedCacheKb === undefined) delete process.env.EVEJS_SQLITE_CACHE_SIZE_KB;
    else process.env.EVEJS_SQLITE_CACHE_SIZE_KB = savedCacheKb;
    if (savedStmtCache === undefined) delete process.env.EVEJS_SQLITE_STMT_CACHE;
    else process.env.EVEJS_SQLITE_STMT_CACHE = savedStmtCache;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("gameStore supports lazy static preload, single-pass SHA-256 digest baselines, surgical flushRowsSync, and hardened deferSaveCall", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-gamestore-unit-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(path.join(dataDir, "celestials"), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "celestials", "data.json"),
    JSON.stringify({ celestials: { "40000001": { solarSystemID: 30000142 } } }),
  );
  fs.mkdirSync(path.join(dataDir, "customRuntimeJson"), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "customRuntimeJson", "data.json"),
    JSON.stringify({ hello: "world" }),
  );

  const attestationPath = path.join(tmpDir, ".evejs-test-store-attestation.json");
  fs.writeFileSync(
    attestationPath,
    JSON.stringify({
      schemaVersion: 1,
      kind: "evejs-test-store",
      createdBy: "server/tests/helpers/isolatedGameStore.js",
      storeRoot: tmpDir,
      dataDir,
    }),
  );

  function loadGameStoreWithRole({ role, ownerError = null, forbiddenTables = new Set(), preloadStatic = undefined }) {
    const warnings = [];
    const diskTables = new Map();
    const appliedBatches = [];
    let currentDbPath = null;
    let currentReadOnly = false;
    const ROW_KEY_SEP = "\u001f";
    const rowGroups = { items: ["__evejsInventoryGrantReceipts"], dungeonRuntimeState: ["instancesByID"] };
    let shaCalls = 0;

    const fakeCrypto = {
      ...crypto,
      hash(alg, data, enc) {
        if (alg === "sha256") shaCalls += 1;
        return typeof crypto.hash === "function"
          ? crypto.hash(alg, data, enc)
          : crypto.createHash(alg).update(data).digest(enc);
      },
      createHash(alg) {
        if (alg === "sha256") shaCalls += 1;
        return crypto.createHash(alg);
      },
      randomUUID: () => crypto.randomUUID(),
    };

    const fakeSqliteStore = {
      ROW_KEY_SEP,
      rowGroupsFor: (table) => rowGroups[table] || null,
      rowValueForKey(table, obj, rowKey) {
        const src = obj || {};
        const sepIdx = String(rowKey).indexOf(ROW_KEY_SEP);
        if (sepIdx >= 0) {
          const group = rowKey.slice(0, sepIdx);
          const entity = rowKey.slice(sepIdx + 1);
          return src[group] && Object.prototype.hasOwnProperty.call(src[group], entity)
            ? src[group][entity]
            : undefined;
        }
        if (!Object.prototype.hasOwnProperty.call(src, rowKey)) return undefined;
        const groups = rowGroups[table] || null;
        const value = src[rowKey];
        if (groups && groups.includes(rowKey) && value && typeof value === "object" && !Array.isArray(value)) {
          return {};
        }
        return value;
      },
      explodeToRows(table, obj = {}) {
        const groups = rowGroups[table] || null;
        const out = {};
        for (const k of Object.keys(obj || {})) {
          const val = obj[k];
          if (groups && groups.includes(k) && val && typeof val === "object" && !Array.isArray(val)) {
            out[k] = {};
            for (const ek of Object.keys(val)) {
              out[`${k}${ROW_KEY_SEP}${ek}`] = val[ek];
            }
          } else {
            out[k] = val;
          }
        }
        return out;
      },
      assembleFromRows(table, rows = {}) {
        const groups = new Set(rowGroups[table] || []);
        const out = {};
        for (const [k, v] of Object.entries(rows)) {
          const idx = k.indexOf(ROW_KEY_SEP);
          if (idx >= 0) {
            const g = k.slice(0, idx);
            const e = k.slice(idx + 1);
            out[g] = out[g] || {};
            out[g][e] = v;
          } else if (groups.has(k)) {
            out[k] = { ...(v && typeof v === "object" ? v : {}), ...(out[k] || {}) };
          } else {
            out[k] = v;
          }
        }
        return out;
      },
      init(p, opts = {}) {
        currentDbPath = p;
        currentReadOnly = Boolean(opts.readOnly);
      },
      getDatabasePath: () => currentDbPath,
      isReadOnly: () => currentReadOnly,
      disableWalAutoCheckpoint() {},
      readPageUsage: () => ({ pageSize: 4096, pageCount: 10, freePages: 0 }),
      freeSpaceWarning: () => null,
      isMigrated: () => true,
      markMigrated() {},
      loadExistingRows(table) {
        const map = diskTables.get(table) || new Map();
        return [...map.entries()].map(([key, json]) => ({ key, json }));
      },
      loadRows(table) {
        return fakeSqliteStore.loadExistingRows(table);
      },
      applyChanges(table, upserts, deletes) {
        appliedBatches.push({ table, upserts: [...upserts], deletes: [...deletes] });
        if (!diskTables.has(table)) diskTables.set(table, new Map());
        const map = diskTables.get(table);
        for (const [k, json] of upserts) map.set(k, json);
        for (const k of deletes) map.delete(k);
        return upserts.length + deletes.length;
      },
      commitSynchronousChanges(table, upserts, deletes) {
        return fakeSqliteStore.applyChanges(table, upserts, deletes);
      },
      enqueuePersistenceOperation(table, upserts, deletes) {
        return { operationId: 1, table, upserts, deletes };
      },
      reconcilePersistenceOperation(_id, table) {
        return { operationId: 1, table };
      },
      onRejectedRows() {},
      close() {
        currentDbPath = null;
      },
    };

    const origReconcile = fakeSqliteStore.reconcilePersistenceOperation;
    let lastOp = null;
    fakeSqliteStore.enqueuePersistenceOperation = (table, upserts, deletes) => {
      lastOp = { operationId: 1, table, upserts, deletes };
      return lastOp;
    };
    fakeSqliteStore.reconcilePersistenceOperation = (id, table) => {
      if (lastOp && lastOp.table === table) {
        fakeSqliteStore.applyChanges(table, lastOp.upserts, lastOp.deletes);
      }
      return origReconcile(id, table);
    };

    const fakeFence = { ownerRole: role, epoch: 1, instanceId: `${role}:1`, leaseExpiresAt: Date.now() + 60_000 };
    const fakePersistenceWorker = {
      configureOwner() {},
      isEnabled: () => false,
      isActive: () => false,
      acquireOwner: () => fakeFence,
      startOwnerLease: () => fakeFence,
      renewOwner: () => fakeFence,
      getOwnerFence: () => fakeFence,
      getOwnerError: () => ownerError,
      recover: () => [],
      onAcknowledged() {},
      onDeferredCleanup() {},
      onRecovered() {},
      onError() {},
      onOwnerError() {},
      shutdown: async () => ({ active: false }),
      releaseOwner: () => true,
    };

    const fakeEnv = {
      ...process.env,
      EVEJS_TEST_STORE_ISOLATED: "1",
      EVEJS_TEST_STORE_ROOT: tmpDir,
      EVEJS_GAMESTORE_DATA_DIR: dataDir,
      EVEJS_TEST_STORE_ATTESTATION: attestationPath,
      EVEJS_GAMESTORE_DIGEST_BASELINES: "1",
    };
    if (preloadStatic === undefined) delete fakeEnv.EVEJS_GAMESTORE_PRELOAD_STATIC;
    else fakeEnv.EVEJS_GAMESTORE_PRELOAD_STATIC = preloadStatic;

    const fakeProcess = new Proxy(process, {
      get(target, prop) {
        if (prop === "env") return fakeEnv;
        const val = target[prop];
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const tableOwnership = {
      getTableOwnership: (t) => (t === "celestials" ? { table: t, tier: "static" } : { table: t, tier: "runtime" }),
      isStaticTable: (t) => t === "celestials",
    };

    const { exports: store } = compileModule(
      "gameStore/index.js",
      {
        "node:crypto": fakeCrypto,
        util,
        picocolors: new Proxy({}, { get: () => (v) => String(v) }),
        "../utils/logger": {
          flushStack() {},
          print() {},
          printError() {},
          writeServerLog() {},
          warn(msg) { warnings.push(msg); },
          error() {},
        },
        "./sqliteStore": fakeSqliteStore,
        "./persistenceWorker": fakePersistenceWorker,
        "./persistenceFlushTiming": { FLUSH_INTERVAL_MS: 2000, nextFlushDelayMs: () => 2000 },
        "./persistenceLeasePolicy": {
          configuredLeaseMs: () => 30_000,
          configuredAcquisitionWaitMs: () => 0,
        },
        "./persistenceRoles": {
          ROLE: { WORLD: "world", WALLET: "wallet", SCHEDULER: "scheduler", READER: "reader", STANDALONE: "standalone" },
          configuredRole: () => role,
          roleMayMutateTable: (_r, t) => !forbiddenTables.has(t),
          assertRoleMayMutateTable(_r, t) {
            if (forbiddenTables.has(t)) {
              const err = new Error(`forbidden table: ${t}`);
              err.code = "GAMESTORE_PROCESS_OWNERSHIP_VIOLATION";
              throw err;
            }
          },
          tablesOwnedByRole: () => [],
        },
        "./storeRoot": {
          SOURCE_DATA_DIR: path.join(os.tmpdir(), "evejs-dummy-protected-src", "data"),
          LOCAL_DATABASE_ROOT: path.join(os.tmpdir(), "evejs-dummy-protected-local"),
          resolveDataDir: () => dataDir,
        },
        "./syncSaveStats": {
          measure: (_kind, _tbl, _fn, cb) => cb(),
          addRows() {},
        },
        "../services/_shared/atomicFilePublication": {
          stageFileAtomicSync: () => ({ publish() {}, discard() {} }),
          stageFileCopyAtomicSync: () => ({ publish() {}, discard() {} }),
        },
        "./tableOwnership": tableOwnership,
        "../common/frozenIntern": createFakeFrozenIntern(),
      },
      {
        process: fakeProcess,
        setTimeout(cb) {
          const handle = { cb, unref() {} };
          return handle;
        },
        clearTimeout() {},
        setInterval() {
          return { unref() {} };
        },
        clearInterval() {},
      },
    );

    return {
      store,
      warnings,
      diskTables,
      appliedBatches,
      getShaCalls: () => shaCalls,
      resetShaCalls: () => { shaCalls = 0; },
      setOwnerError: (err) => { ownerError = err; },
    };
  }

  try {
    // Part A: standalone — lazy static preload, digest baselines, single-pass SHA-256, surgical flushRowsSync
    const standalone = loadGameStoreWithRole({ role: "standalone" });
    standalone.store.preloadAll();
    assert.equal("celestials" in standalone.store._cacheForTests, false, "static table deferred during preloadAll");
    assert.equal("customRuntimeJson" in standalone.store._cacheForTests, true, "non-static JSON table preloaded");
    const celRead = standalone.store.read("celestials", "/celestials/40000001");
    assert.equal(celRead.success, true);
    assert.equal(celRead.data.solarSystemID, 30000142);
    assert.equal("celestials" in standalone.store._cacheForTests, true, "static table loads transparently on demand");

    // EVEJS_GAMESTORE_PRELOAD_STATIC=1 loads static table eagerly
    const eager = loadGameStoreWithRole({ role: "standalone", preloadStatic: "1" });
    eager.store.preloadAll();
    assert.equal("celestials" in eager.store._cacheForTests, true, "EVEJS_GAMESTORE_PRELOAD_STATIC=1 preloads static tables");

    // Digest baseline & single-pass SHA-256 on flushTableSync
    standalone.store.ensureTable("items");
    const itemsBaseline = standalone.store._flushBaselinesForTests.items;
    assert.equal(itemsBaseline.isDigestBaseline, true);
    standalone.resetShaCalls();
    standalone.store.write("items", "/1001", { itemID: 1001, qty: 10 });
    assert.equal(standalone.store.flushTableSync("items").flushed, true);
    assert.equal(standalone.getShaCalls(), 1, "single-pass SHA-256 hashes 1 dirty row once, not twice");
    assert.equal(itemsBaseline.pendingDigests.size, 0, "no serialized strings retained after flush");
    const digestEntry = itemsBaseline.get("1001");
    assert.ok(typeof digestEntry === "string" && digestEntry.startsWith("\u0000") && digestEntry.length < 80);

    // Surgical flushRowsSync flushes only target rows + group skeleton while leaving other dirty rows untouched
    standalone.store.write("items", "/1001", { itemID: 1001, qty: 99 });
    standalone.store.write("items", "/1002", { itemID: 1002, qty: 20 });
    standalone.store.write("items", "/__evejsInventoryGrantReceipts/r1", { receiptKey: "r1", qty: 20 });
    standalone.resetShaCalls();
    const batchesBefore = standalone.appliedBatches.length;
    const rowRes = standalone.store.flushRowsSync("items", ["1002", "__evejsInventoryGrantReceipts\u001fr1"]);
    assert.deepEqual(rowRes, { success: true, errorMsg: null, flushed: true });
    assert.equal(standalone.appliedBatches.length, batchesBefore + 1);
    const flushedKeys = standalone.appliedBatches.at(-1).upserts.map(([k]) => k).sort();
    assert.deepEqual(flushedKeys, [
      "1002",
      "__evejsInventoryGrantReceipts",
      "__evejsInventoryGrantReceipts\u001fr1",
    ]);
    assert.equal(standalone.getShaCalls(), 3, "each flushed row hashed once");
    assert.equal(itemsBaseline.pendingDigests.size, 0);
    assert.equal(standalone.store._isTableDirtyForTests("items"), true);
    assert.deepEqual([...standalone.store._dirtyRowKeysForTests("items")], ["1001"]);

    // Clean-key O(1) no-op
    const batchesBeforeNoop = standalone.appliedBatches.length;
    assert.deepEqual(standalone.store.flushRowsSync("items", ["1002", "999999"]), {
      success: true,
      errorMsg: null,
      flushed: false,
    });
    assert.equal(standalone.appliedBatches.length, batchesBeforeNoop);

    // Delete tombstone propagation via flushRowsSync
    assert.equal(standalone.store.remove("items", "/1002").success, true);
    const delRes = standalone.store.flushRowsSync("items", ["1002"]);
    assert.deepEqual(delRes, { success: true, errorMsg: null, flushed: true });
    assert.equal(standalone.diskTables.get("items").has("1002"), false);
    assert.deepEqual([...standalone.store._dirtyRowKeysForTests("items")], ["1001"]);

    // Hold blocks flushRowsSync
    const releaseHold = standalone.store.holdTableFlush("items");
    assert.deepEqual(standalone.store.flushRowsSync("items", ["1001"]), {
      success: false,
      errorMsg: "TABLE_FLUSH_HELD",
      flushed: false,
    });
    releaseHold();

    // Cold loadSqliteTable interns identical dungeon populationHints into one frozen reference
    const sharedHints = { encounters: [{ wave: 1, npcTypeIDs: [1001, 1002] }], difficulty: 4 };
    standalone.diskTables.set("dungeonRuntimeState", new Map([
      [`instancesByID\u001f701`, JSON.stringify({ instanceID: 701, spawnState: { populationHints: sharedHints } })],
      [`instancesByID\u001f702`, JSON.stringify({ instanceID: 702, spawnState: { populationHints: sharedHints } })],
    ]));
    delete standalone.store._cacheForTests.dungeonRuntimeState;
    delete standalone.store._flushBaselinesForTests.dungeonRuntimeState;
    const d701 = standalone.store.read("dungeonRuntimeState", "/instancesByID/701").data;
    const d702 = standalone.store.read("dungeonRuntimeState", "/instancesByID/702").data;
    assert.strictEqual(d701.spawnState.populationHints, d702.spawnState.populationHints);
    assert.equal(Object.isFrozen(d701.spawnState.populationHints), true);

    // Part B: productionOwner ("world") — hardened deferSaveCall & flushRowsSync zero-throw deferral
    const world = loadGameStoreWithRole({ role: "world", forbiddenTables: new Set(["walletAuthorityState"]) });
    assert.throws(
      () => world.store.flushRowsSync("walletAuthorityState", ["1"]),
      { code: "GAMESTORE_PROCESS_OWNERSHIP_VIOLATION" },
    );
    assert.equal(world.store.flushTableSync("nonExistentJsonTable").errorMsg, "TABLE_NOT_FOUND");

    world.store.write("playerBots", "/101", { characterID: 101 });
    const releaseWorldHold = world.store.holdTableFlush("playerBots");
    assert.deepEqual(world.store.flushRowsSync("playerBots", ["101"]), {
      success: false,
      errorMsg: "TABLE_FLUSH_HELD",
      flushed: false,
    });
    releaseWorldHold();

    const warningsBeforeDefer = world.warnings.length;
    const deferred = world.store.flushRowsSync("playerBots", ["101"]);
    assert.deepEqual(deferred, { success: true, errorMsg: null, flushed: false, deferred: true });
    assert.equal(world.warnings.length, warningsBeforeDefer + 1);
    assert.deepEqual(world.store.flushRowsSync("playerBots", ["101"]), {
      success: true,
      errorMsg: null,
      flushed: false,
      deferred: true,
    });
    assert.equal(world.warnings.length, warningsBeforeDefer + 1, "deferSaveCall warns once per name:table");

    const leaseLostError = new Error("lease expired");
    leaseLostError.code = "PERSISTENCE_OWNER_STALE";
    world.setOwnerError(leaseLostError);
    assert.throws(
      () => world.store.flushTableSync("playerBots"),
      { code: "PERSISTENCE_OWNER_STALE" },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("dungeonRuntimeState shares one frozen populationHints reference across instances and persisted writes", () => {
  const persisted = {
    version: 1,
    nextInstanceSequence: 10,
    instancesByID: {},
    universeReconcileMeta: {},
  };
  const writtenValues = new Map();
  const repo = {
    read(_table, pth) {
      if (pth === "/") return { success: true, data: persisted };
      return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
    },
    write(_table, pth, value) {
      writtenValues.set(pth, value);
      if (pth.startsWith("/instancesByID/")) {
        persisted.instancesByID[pth.slice("/instancesByID/".length)] = value;
      } else {
        persisted[pth.slice(1)] = value;
      }
      return { success: true };
    },
    remove(_table, pth) {
      if (pth.startsWith("/instancesByID/")) {
        delete persisted.instancesByID[pth.slice("/instancesByID/".length)];
      }
      return { success: true };
    },
  };

  const sharedGlobal = {};
  const { exports: dungeonState } = compileModule("services/dungeon/dungeonRuntimeState.js", {
    "../../common/clone": { cloneValue: (v) => structuredClone(v) },
    "../../common/frozenIntern": createFakeFrozenIntern(),
    "../../gameStore/tableRepository": { createTableRepository: () => repo },
    "../../config/productionMissionPolicy": { isRetiredMissionTemplateIdentifier: () => false },
    "../agent/missionAuthority": {
      isRetiredOrdinaryEncounterMissionForAgent: () => false,
      getRetirementGeneration: () => 1,
    },
    "./dungeonInstanceTable": {
      createInstanceTable: (src) => ({ ...src }),
      updateInstanceTable: (base, changes) => {
        const next = { ...base };
        for (const [k, v] of changes) {
          if (v === null) delete next[k];
          else next[k] = v;
        }
        return next;
      },
    },
    "./capturedSecurityLegacyScenes": { resolveSavedTemplateID: (id) => id },
    "./pirateInsurgencyArchetypes": { isNativeInsurgencyTemplate: () => false },
    "./dungeonRuntimeIndexes": {
      buildPendingSiteHazardEntry: () => null,
      listPendingSiteHazardEntries: () => [],
      initializeIncrementalIndexes() {},
      updateIncrementalIndexes(cacheObj, _changes, nextState) {
        cacheObj.state = nextState;
        cacheObj.instancesByID = new Map(
          Object.values(nextState.instancesByID).map((inst) => [inst.instanceID, inst]),
        );
      },
    },
  }, { globalThis: sharedGlobal });

  const templateHints = { encounters: [{ wave: 1, npcTypeIDs: [1001, 1002] }], difficulty: 3 };
  const makeInstance = (instanceID) => ({
    instanceID,
    templateID: "tpl_combat_shared",
    solarSystemID: 30000142,
    lifecycleState: "active",
    siteFamily: "combat",
    siteKind: "anomaly",
    spawnState: {
      populationHints: structuredClone(templateHints),
      waveIndex: 1,
    },
  });

  const res = dungeonState.mutateState((state) => {
    state.instancesByID["1"] = makeInstance(1);
    state.instancesByID["2"] = makeInstance(2);
    return state;
  });
  assert.equal(res.success, true);

  const inst1 = dungeonState.getInstanceRef(1);
  const inst2 = dungeonState.getInstanceRef(2);
  assert.equal(Object.isFrozen(inst1.spawnState.populationHints), true);
  assert.strictEqual(
    inst1.spawnState.populationHints,
    inst2.spawnState.populationHints,
    "identical populationHints share one frozen object reference across instances",
  );
  assert.strictEqual(
    writtenValues.get("/instancesByID/1").spawnState.populationHints,
    inst1.spawnState.populationHints,
    "applyPersistedDiff preserves shared frozen populationHints reference in store cache",
  );
  assert.strictEqual(
    writtenValues.get("/instancesByID/2").spawnState.populationHints,
    inst1.spawnState.populationHints,
  );
});

test("customsInspectionCaseStore prunes terminal cases by TTL and count cap while updating secondary indexes", () => {
  const nowMs = 1_800_000_000_000;
  const byCaseID = {
    "active-1": { caseID: "active-1", characterID: 101, state: "pending", arrivedAtMs: nowMs - 60 * 60_000 },
    "expired-clean": { caseID: "expired-clean", characterID: 101, state: "clean", resolvedAtMs: nowMs - 20 * 60_000 },
    "expired-unsel": { caseID: "expired-unsel", characterID: 102, state: "not-selected", arrivedAtMs: nowMs - 30 * 60_000 },
    "fresh-1": { caseID: "fresh-1", characterID: 101, state: "clean", resolvedAtMs: nowMs - 60_000 },
    "fresh-2": { caseID: "fresh-2", characterID: 102, state: "clean", resolvedAtMs: nowMs - 30_000 },
    "fresh-3": { caseID: "fresh-3", characterID: 103, state: "ineligible", resolvedAtMs: nowMs - 10_000 },
  };
  let generation = 1;
  let asyncFlushes = 0;

  const database = {
    _processRole: "standalone",
    ensureTable() {},
    getTableWriteGeneration: () => generation,
    flushTablesAsync() {
      asyncFlushes += 1;
    },
  };
  const repository = {
    read: () => ({ success: true, data: { version: 1, byCaseID } }),
    write(_table, pth, val) {
      if (pth.startsWith("/byCaseID/")) byCaseID[pth.slice("/byCaseID/".length)] = val;
      generation += 1;
      return { success: true };
    },
    remove(_table, pth) {
      if (pth.startsWith("/byCaseID/")) delete byCaseID[pth.slice("/byCaseID/".length)];
      generation += 1;
      return { success: true };
    },
  };

  const { exports: caseStore } = compileModule("services/security/customsInspectionCaseStore.js", {
    "../../common/clone": { cloneValue: (v) => structuredClone(v) },
    "../../gameStore": database,
    "../../gameStore/tableRepository": { createTableRepository: () => repository },
  });

  // Warm secondary indexes
  assert.equal(caseStore.listCases({ activeOnly: true }).length, 1);
  assert.equal(caseStore.listCases({ characterID: 101 }).length, 3);

  // Kill switch skips pruning
  const savedEnv = process.env.EVEJS_CUSTOMS_PRUNE_TERMINAL;
  process.env.EVEJS_CUSTOMS_PRUNE_TERMINAL = "0";
  try {
    assert.deepEqual(caseStore.pruneTerminalCases({ nowMs, maxAgeMs: 15 * 60_000, maxTerminal: 2 }), {
      success: true,
      removed: 0,
      skipped: true,
    });
  } finally {
    if (savedEnv === undefined) delete process.env.EVEJS_CUSTOMS_PRUNE_TERMINAL;
    else process.env.EVEJS_CUSTOMS_PRUNE_TERMINAL = savedEnv;
  }

  // Prune: 2 expired (expired-clean, expired-unsel) + 1 oldest overflow (fresh-1) = 3 removed
  const res = caseStore.pruneTerminalCases({ nowMs, maxAgeMs: 15 * 60_000, maxTerminal: 2 });
  assert.deepEqual(res, { success: true, removed: 3 });
  assert.equal(asyncFlushes, 1);
  assert.deepEqual(Object.keys(byCaseID).sort(), ["active-1", "fresh-2", "fresh-3"]);
  assert.deepEqual(
    caseStore.listCases({ characterID: 101 }).map((c) => c.caseID),
    ["active-1"],
  );
  assert.deepEqual(
    caseStore.listCases({ activeOnly: true }).map((c) => c.caseID),
    ["active-1"],
  );
});
