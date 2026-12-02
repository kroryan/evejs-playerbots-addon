"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const botsDir = path.join(root, "integration/server/server/src/services/playerbots");

function compileBotModule(name, mocks = {}) {
  const filename = path.join(botsDir, name);
  const source = fs.readFileSync(filename, "utf8");
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    __filename: filename,
    __dirname: botsDir,
    process,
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
    URL,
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
    BigInt,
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

test("planningRosterCache ignores playerBots metadata writes and removeBotRecord cascades per-bot rows", () => {
  const tables = {
    playerBots: {
      101: { characterID: 101, characterName: "Pilot One", specialty: "mining", corporationID: 2001 },
      _playerBotDirectorBot_101: { playerBotDirectorState: { lastWork: "mine" } },
      _playerBotInterrupt_101: { generation: 2, pending: { kind: "retreat" } },
      _playerBotSkillEvo_101: { level: 3 },
      _localDefenseDecision_101: { action: "engage" },
      _combatProgress: { 101: { highestClearedTier: 2 }, 202: { highestClearedTier: 1 } },
      _playerBotCatalogFits: { 101: { main: 587 }, 202: { main: 626 } },
    },
    playerBotOperationHistory: {
      101: { characterID: 101, operationID: "OP-101" },
      "OP-EXTRA": { characterID: 101, operationID: "OP-EXTRA" },
      "OP-OTHER": { characterID: 202, operationID: "OP-OTHER" },
    },
  };
  let botsGen = 1;
  let charsGen = 1;
  let peekCalls = 0;
  const flushedRowBatches = [];
  let fullTableFlushes = 0;
  const forgotten = { interrupt: [], combatProgress: [], director: [], opHistory: [], catalog: [] };
  const fitSkillEvoCache = new Map([[101, { step: 1 }], [202, { step: 2 }]]);
  const fitSkillCheckedAt = new Map([[101, 1000], [202, 2000]]);
  const charsRoot = { 101: { characterID: 101, characterName: "Pilot One", corporationID: 2001 } };

  const repo = {
    domain: "service:playerbots",
    ensureTable(table) {
      tables[table] = tables[table] || {};
    },
    read(table, key) {
      const tbl = tables[table] || {};
      if (key === "/") return { success: true, data: tbl };
      const parts = key.split("/").filter(Boolean);
      let node = tbl;
      for (const part of parts) {
        if (!node || typeof node !== "object" || !(part in node)) {
          return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
        }
        node = node[part];
      }
      return { success: true, data: node };
    },
    write(table, key, value) {
      tables[table] = tables[table] || {};
      const parts = key.split("/").filter(Boolean);
      let node = tables[table];
      for (const part of parts.slice(0, -1)) {
        node[part] = node[part] || {};
        node = node[part];
      }
      node[parts[parts.length - 1]] = value;
      if (table === "playerBots") botsGen += 1;
      return { success: true };
    },
    remove(table, key) {
      const tbl = tables[table];
      if (!tbl) return { success: false, errorMsg: "TABLE_NOT_FOUND" };
      const parts = key.split("/").filter(Boolean);
      let node = tbl;
      for (const part of parts.slice(0, -1)) {
        if (!node || typeof node !== "object" || !(part in node)) return { success: false };
        node = node[part];
      }
      if (!node || !(parts[parts.length - 1] in node)) return { success: false };
      delete node[parts[parts.length - 1]];
      if (table === "playerBots") botsGen += 1;
      return { success: true };
    },
    flushRowsSync(table, rowKeys) {
      flushedRowBatches.push({ table, rowKeys: [...rowKeys] });
      return { success: true };
    },
    flushTableSync() {
      fullTableFlushes += 1;
      return { success: true };
    },
  };

  const runtime = compileBotModule("playerBotRuntime.js", {
    "../../gameStore/tableRepository": { createTableRepository: () => repo },
    "../../gameStore": {
      getTableWriteGeneration: (table) => (table === "playerBots" ? botsGen : charsGen),
      readShared: () => ({ success: true, data: charsRoot }),
      read: () => ({ success: true, data: charsRoot }),
    },
    "../character/characterState": {
      peekCharacterRecord(id) {
        peekCalls += 1;
        return charsRoot[id] || null;
      },
      getCharacterRecord: () => null,
    },
    "../character/characterNameRuntime": { getValidRandomName: () => "Bot" },
    "../corporation/corporationState": {},
    "../corporation/corporationRuntimeState": {},
    "./playerBotInterruptRuntime": { forgetPilot: (id) => forgotten.interrupt.push(id) },
    "./playerBotCombatProgressRuntime": { forgetPilot: (id) => forgotten.combatProgress.push(id) },
    "./playerBotDirectorRuntime": { forgetRemovedPilotDirectorState: (id) => forgotten.director.push(id) },
    "./playerBotOperationRuntime": { forgetRemovedPilotOperationHistory: (id) => forgotten.opHistory.push(id) },
    "./playerBotFitSkills": { _testing: { evoStateCache: fitSkillEvoCache, lastCheckedAt: fitSkillCheckedAt } },
    "./playerBotFitCatalogRuntime": { forget: (bot) => forgotten.catalog.push(bot.characterID) },
  });

  const roster1 = runtime.getPlanningRoster();
  assert.equal(roster1.length, 1);
  assert.equal(peekCalls, 1);

  // Metadata writes to playerBots bump botsGen, but planningRosterCache must stay valid.
  repo.write("playerBots", "/_director", { enabled: true });
  repo.write("playerBots", "/_warEconomy", { updatedAt: 123 });
  assert.ok(botsGen > 1);
  const roster2 = runtime.getPlanningRoster();
  assert.equal(roster2, roster1, "metadata writes in playerBots must not thrash planningRosterCache");
  assert.equal(peekCalls, 1);

  // Character table write invalidates planningRosterCache.
  charsGen += 1;
  const roster3 = runtime.getPlanningRoster();
  assert.notEqual(roster3, roster1);
  assert.equal(peekCalls, 2);

  // Removing a bot cascades orphaned per-bot rows and invokes forget hooks with row-scoped flush.
  const removed = runtime.removeBotRecord(101);
  assert.equal(removed.success, true);
  assert.equal(fullTableFlushes, 0, "removeBotRecord must prefer flushRowsSync over full-table flush");
  assert.equal("101" in tables.playerBots, false);
  assert.equal("_playerBotDirectorBot_101" in tables.playerBots, false);
  assert.equal("_playerBotInterrupt_101" in tables.playerBots, false);
  assert.equal("_playerBotSkillEvo_101" in tables.playerBots, false);
  assert.equal("_localDefenseDecision_101" in tables.playerBots, false);
  assert.deepEqual(JSON.parse(JSON.stringify(tables.playerBots._combatProgress)), { 202: { highestClearedTier: 1 } });
  assert.deepEqual(JSON.parse(JSON.stringify(tables.playerBots._playerBotCatalogFits)), { 202: { main: 626 } });
  assert.deepEqual(Object.keys(tables.playerBotOperationHistory), ["OP-OTHER"]);
  assert.deepEqual(forgotten, {
    interrupt: [101],
    combatProgress: [101],
    director: [101],
    opHistory: [101],
    catalog: [101],
  });
  assert.equal(fitSkillEvoCache.has(101), false);
  assert.equal(fitSkillEvoCache.has(202), true);
  assert.equal(fitSkillCheckedAt.has(101), false);
  assert.ok(flushedRowBatches.some((b) => b.table === "playerBots" && b.rowKeys.includes("_playerBotDirectorBot_101")));
  assert.ok(flushedRowBatches.some((b) => b.table === "playerBotOperationHistory" && b.rowKeys.includes("OP-EXTRA")));
});

test("playerBotInterruptRuntime maintains O(1) pendingSet, row-scoped flush, clear, and forgetPilot", async () => {
  const rows = {
    _playerBotInterrupt_10: { generation: 1, pending: { kind: "retreat", generation: 1 } },
  };
  let rootReads = 0;
  const flushedRows = [];
  const repo = {
    ensureTable() {},
    read(_table, key) {
      if (key === "/") {
        rootReads += 1;
        return { success: true, data: rows };
      }
      const k = key.slice(1);
      return k in rows ? { success: true, data: rows[k] } : { success: false };
    },
    write(_table, key, value) {
      rows[key.slice(1)] = value;
      return { success: true };
    },
    remove(_table, key) {
      delete rows[key.slice(1)];
      return { success: true };
    },
    flushRowsSync(table, keys) {
      flushedRows.push({ table, keys: [...keys] });
      return { success: true };
    },
    flushTableSync() {
      throw new Error("should not full-table flush when flushRowsSync is available");
    },
  };

  const interruptMod = compileBotModule("playerBotInterruptRuntime.js", {});
  const rt = interruptMod.createRuntime(repo);

  assert.deepEqual([...rt.pendingIDs()], [10]);
  assert.equal(rootReads, 1);
  // Subsequent pendingIDs() calls must not re-scan the table root.
  assert.deepEqual([...rt.pendingIDs()], [10]);
  assert.equal(rootReads, 1);

  rt.request(20, { kind: "engage", targetID: 999 });
  assert.deepEqual([...rt.pendingIDs()].sort((a, b) => a - b), [10, 20]);
  assert.equal(rootReads, 1);
  assert.deepEqual(flushedRows.at(-1), { table: "playerBots", keys: ["_playerBotInterrupt_20"] });

  await rt.requestDurable(30, { kind: "stop" });
  assert.deepEqual([...rt.pendingIDs()].sort((a, b) => a - b), [10, 20, 30]);
  assert.equal(rootReads, 1);

  assert.equal(rt.clear(20), true);
  assert.equal(rt.hasPending(20), false);
  assert.deepEqual([...rt.pendingIDs()].sort((a, b) => a - b), [10, 30]);
  assert.equal(rt.clear(20), false, "clearing an already-cleared pilot returns false");

  assert.equal(rt.clear(30, { removeRow: true }), true);
  assert.equal("_playerBotInterrupt_30" in rows, false);
  assert.deepEqual([...rt.pendingIDs()], [10]);

  const owner = rt.acquire(10, "mine", "OP-1");
  assert.ok(owner);
  assert.equal(rt.isBusy(10), true);
  rt.forgetPilot(10);
  assert.equal(rt.isBusy(10), false);
  assert.deepEqual([...rt.pendingIDs()], []);
});

test("playerBotIndustryCycleRuntime.peekCycle returns full uncloned cycle fields including cycleID, jobID, and pending", () => {
  const cycleRow = {
    playerBotIndustryCycleRecord: {
      characterID: 777,
      cycleID: "CYC-777",
      jobID: 4201,
      stage: "manufacturing",
      status: "active",
      pending: { action: "install", idempotencyKey: "k1" },
    },
  };
  let peekCharCalls = 0;
  const repo = {
    ensureTable() {},
    read(_table, key) {
      if (key === "/_playerBotIndustryCycle_777") return { success: true, data: cycleRow };
      return { success: false };
    },
    write: () => ({ success: true }),
    flushTableSync: () => ({ success: true }),
  };

  const cycles = compileBotModule("playerBotIndustryCycleRuntime.js", {
    "../../gameStore/tableRepository": { createTableRepository: () => repo },
    "../character/characterState": {
      peekCharacterRecord: () => {
        peekCharCalls += 1;
        return { characterID: 777, corporationID: 98000010 };
      },
      getCharacterRecord: () => {
        throw new Error("should not call cloning getCharacterRecord when peekCharacterRecord exists");
      },
    },
    "../account/walletState": {},
    "../inventory/itemStore": {},
    "../../space/worldData": {},
    "../industry/industryStaticData": {},
    "../industry/industryConstants": { INDUSTRY_STATUS: {} },
    "./playerBotEconomyRuntime": { BOT_HUB_STATION_ID: 60014935, getOpenOrder: () => null },
  });

  const peeked = cycles.peekCycle(777);
  assert.ok(peeked);
  assert.equal(peeked, cycleRow.playerBotIndustryCycleRecord, "peekCycle must return uncloned record");
  assert.equal(peeked.cycleID, "CYC-777");
  assert.equal(peeked.jobID, 4201);
  assert.deepEqual(peeked.pending, { action: "install", idempotencyKey: "k1" });
  assert.equal(peeked.stage, "manufacturing");
  assert.equal(peeked.status, "active");
  assert.equal(cycles.peekCycle(999), null);
  assert.equal(cycles.findExpiredCorporateOutput({ characterID: 777 }), null);
  assert.equal(peekCharCalls, 1);
});

test("playerBotEconomyRuntime.listPlayerBuyOrders indexes byTypeRegion correctly", () => {
  const openOrders = [
    { order_id: 1, owner_id: 5001, is_corp: 0, station_id: 6001, solar_system_id: 30002187, region_id: 10000043, type_id: 34, price: 10, vol_remaining: 500, min_volume: 1 },
    { order_id: 2, owner_id: 5002, is_corp: 0, station_id: 6002, solar_system_id: 30002510, region_id: 10000030, type_id: 34, price: 9, vol_remaining: 200, min_volume: 1 },
    { order_id: 3, owner_id: 9001, is_corp: 0, station_id: 6001, solar_system_id: 30002187, region_id: 10000043, type_id: 34, price: 12, vol_remaining: 100, min_volume: 1 }, // bot owner
    { order_id: 4, owner_id: 5003, is_corp: 0, station_id: 6001, solar_system_id: 30002187, region_id: 10000043, type_id: 35, price: 20, vol_remaining: 50, min_volume: 1 },
  ];
  const fakeDb = {
    isRealSqlite: true,
    prepare(sql) {
      if (sql === "PRAGMA data_version") return { get: () => ({ data_version: 7 }) };
      return { all: () => openOrders };
    },
  };

  const economy = compileBotModule("playerBotEconomyRuntime.js", {
    "./playerBotMarketDatabase": { createMarketReader: () => ({ open: () => fakeDb }) },
    "./playerBotRuntime": { getMarketBotOwnerIDs: () => new Set([9001]) },
    "../../utils/logger": { warn() {} },
  });

  const trOrders = economy.listPlayerBuyOrders(10, 34, 10000043);
  assert.equal(trOrders.length, 1, "byTypeRegion lookup must return matching player buy order");
  assert.equal(trOrders[0].order_id, 1);

  const otherRegion = economy.listPlayerBuyOrders(10, 34, 10000030);
  assert.equal(otherRegion.length, 1);
  assert.equal(otherRegion[0].order_id, 2);

  const byType = economy.listPlayerBuyOrders(10, 34, null);
  assert.deepEqual([...byType].map((row) => row.order_id), [1, 2]);
});

test("playerBotIndustryGraph slims blueprint definitions and supports opt-in consumeStock", () => {
  const graphMod = require(path.join(botsDir, "playerBotIndustryGraph.js"));
  const types = { 34: { groupID: 18 }, 100: { groupID: 1 } };
  const defs = [
    {
      blueprintTypeID: 1100,
      maxProductionLimit: 25,
      hugeUnusedSdePayload: { nested: [1, 2, 3, 4, 5] },
      activities: {
        manufacturing: {
          time: 60,
          products: [{ typeID: 100, quantity: 1 }],
          materials: [{ typeID: 34, quantity: 10 }],
        },
      },
    },
  ];

  const graph = graphMod.buildGraph(defs, (id) => types[id]);
  const bpSummary = graph.blueprints.get(1100);
  assert.deepEqual(bpSummary, { blueprintTypeID: 1100, maxProductionLimit: 25 });
  assert.equal("activities" in bpSummary, false);
  assert.equal("hugeUnusedSdePayload" in bpSummary, false);

  // Default (consumeStock omitted / false): caller stock is not mutated.
  const sharedImmutable = { 34: 15 };
  const p1 = graphMod.expand(graph, 100, 1, { stock: sharedImmutable });
  assert.equal(p1.raw[34], undefined);
  assert.equal(sharedImmutable[34], 15, "default expand must not mutate caller stock");

  // Opt-in consumeStock: true nets shared stock across consecutive targets without double-counting.
  const sharedMutable = { 34: 15 };
  const first = graphMod.expand(graph, 100, 1, { stock: sharedMutable, consumeStock: true });
  assert.equal(first.raw[34], undefined);
  assert.equal(sharedMutable[34], 5);
  const second = graphMod.expand(graph, 100, 1, { stock: sharedMutable, consumeStock: true });
  assert.equal(second.raw[34], 5, "second target should only get the remaining 5 units of stock");
  assert.equal(sharedMutable[34], 0);
});

test("playerBotGrievanceRuntime prunes expired non-hostile pairs and runs getOverview in one roster pass", () => {
  const grievance = compileBotModule("playerBotGrievanceRuntime.js", {});
  const { deps } = grievance._testing;
  const now = Date.parse("2026-12-01T12:00:00Z");
  const day = 86_400_000;
  let stored = {
    pairs: {
      // Expired automatic pair: must be pruned.
      "98000010:98000020": {
        victimCorporationID: 98000010,
        aggressorCorporationID: 98000020,
        total: 1,
        incidents: [{ atMs: now - 10 * day, victimCharacterID: 1, attackerCharacterID: 2 }],
        hostileUntilMs: now - 3 * day,
        manual: "",
      },
      // Active hostile pair: must be kept.
      "98000010:98000021": {
        victimCorporationID: 98000010,
        aggressorCorporationID: 98000021,
        total: 1,
        incidents: [{ atMs: now - 2 * day, victimCharacterID: 1, attackerCharacterID: 3 }],
        hostileUntilMs: now + 5 * day,
        manual: "",
      },
      // Manually forgiven ("clear") pair: must be kept so forgiveness persists.
      "98000010:98000022": {
        victimCorporationID: 98000010,
        aggressorCorporationID: 98000022,
        total: 2,
        incidents: [],
        hostileUntilMs: 0,
        manual: "clear",
      },
    },
    lastWarAttemptAtMs: 0,
  };
  let rosterCalls = 0;
  let listBotsCalls = 0;
  let peekCharCalls = 0;
  let writes = 0;
  deps.store = () => ({
    read: () => stored,
    write: (val) => {
      writes += 1;
      stored = JSON.parse(JSON.stringify(val));
    },
  });
  deps.characters = () => ({
    peekCharacterRecord: (id) => {
      peekCharCalls += 1;
      return id === 1 ? { corporationID: 98000010, securityStatus: -2.5 } : { corporationID: 98000010, securityStatus: 1.5 };
    },
    getCharacterRecord: () => {
      throw new Error("getOverview should prefer peekCharacterRecord");
    },
  });
  deps.corporations = () => ({ getCorporationRecord: (id) => ({ corporationName: `Corp ${id}`, tickerName: "C" }) });
  deps.wars = () => ({ listAllWars: () => [] });
  deps.playerBots = () => ({
    getPlanningRoster: () => {
      rosterCalls += 1;
      return [
        { characterID: 1, characterName: "Outlaw", corporationID: 98000010 },
        { characterID: 2, characterName: "Paragon", corporationID: 98000010 },
      ];
    },
    listBots: () => {
      listBotsCalls += 1;
      return [];
    },
  });
  deps.logger = () => ({ info() {}, warn() {} });
  grievance._testing.reset();

  const prunedOnLoad = grievance.pruneExpiredGrievances(now);
  assert.equal(prunedOnLoad, 1);
  assert.equal(writes, 1);
  assert.deepEqual(Object.keys(stored.pairs).sort(), ["98000010:98000021", "98000010:98000022"]);

  // Advance clock past 98000021's hostility expiry and prune again.
  const prunedLater = grievance.pruneExpiredGrievances(now + 6 * day);
  assert.equal(prunedLater, 1);
  assert.deepEqual(Object.keys(stored.pairs), ["98000010:98000022"]);

  const overview = grievance.getOverview();
  assert.equal(rosterCalls, 1, "getOverview must scan getPlanningRoster in a single pass");
  assert.equal(listBotsCalls, 0);
  assert.equal(peekCharCalls, 2);
  assert.equal(overview.outlaws.length, 1);
  assert.equal(overview.paragons.length, 1);
  assert.equal(overview.botCorporations.length, 1);
});

test("playerBotFightBackRuntime uses inSpaceActors fast path and peekOperation in scanIntruders", () => {
  const fightBack = compileBotModule("playerBotFightBackRuntime.js", {
    "../../space/worldData": { getSolarSystemByID: () => ({ security: -0.5 }) },
    "./playerBotBrainBridge": { pollKillmails() {}, noteEvent() {} },
    "./playerBotThreatSightingRuntime": { scan() {} },
    "./playerBotCombatStepRuntime": { step: () => ({ handled: true, role: "brawler", drones: 0, fired: 1, orbit: 5000 }) },
  });
  const { deps } = fightBack._testing;
  let rosterCalls = 0;
  let inSpaceCalls = 0;
  let peekOpCalls = 0;
  const bot = { characterID: 501, characterName: "Miner Guard", specialty: "industry", corporationID: 98000010 };
  const intruderShip = { itemID: 8801, typeID: 587 };
  const scene = { systemID: 30004759, getShipEntityForSession: () => intruderShip, getEntityByID: (id) => (id === 8801 ? intruderShip : null) };
  const playerSession = { characterID: 90001, solarsystemid2: 30004759, _space: {} };

  deps.claims = () => ({ getClaims: () => ({ 98000010: [30004759] }), systemsNearTerritory: () => new Set() });
  deps.sessions = () => ({ getSessions: () => [playerSession] });
  deps.spaceRuntime = () => ({ getSceneForSession: () => scene });
  deps.characters = () => ({ peekCharacterRecord: () => ({ corporationID: 98000099 }) });
  deps.bots = () => ({
    getPlanningRoster: () => {
      rosterCalls += 1;
      return [bot];
    },
    getBotByCharacterID: (id) => (id === 501 ? bot : null),
  });
  deps.space = () => ({
    inSpaceActors: () => {
      inSpaceCalls += 1;
      return new Map([[501, 30004759], [502, 30000001]]);
    },
    getBotPresenceInfo: () => ({ inSpace: true, solarSystemID: 30004759 }),
    getActorSpace: () => ({ scene, entity: { itemID: 7701, typeID: 32880 }, session: { characterID: 501 } }),
  });
  deps.operations = () => ({
    peekOperation: () => {
      peekOpCalls += 1;
      return { kind: "mine", status: "active" };
    },
    getOperation: () => {
      throw new Error("scanIntruders should use peekOperation instead of cloning getOperation");
    },
    setDefensiveCombatTarget() {},
  });
  deps.itemStore = () => ({ ITEM_FLAGS: { DRONE_BAY: 87 }, listCharacterItems: () => [{ itemID: 1, flagID: 87, typeID: 2454 }] });
  deps.fleet = () => ({ _combatKit: { weaponModules: () => [] } });
  deps.combat = () => ({ getControlledCombatDrones: () => [], isCombatDroneType: () => true });
  deps.chat = () => ({ onIntruder() {}, onSighting() {} });
  deps.grievance = () => ({ isHostileCorporation: () => false });
  fightBack._testing.reset();

  const engaged = fightBack.scanIntruders(100_000);
  assert.equal(engaged, 1);
  assert.equal(inSpaceCalls, 1, "scanIntruders must use inSpaceActors fast path");
  assert.equal(peekOpCalls, 1, "scanIntruders must use peekOperation");
  // Roster is still used for warnAndDispatch and threat sighting, not for the inSpace engage loop.
  assert.ok(rosterCalls <= 2);
});

test("playerBotTaskRuntime.listQueuedResourceOwners uses active task index", () => {
  const storeData = {
    _tasks: { nextSequence: 4 },
    _taskRecords: {
      PB00000001: { taskID: "PB00000001", kind: "haul", capability: "trade", status: "queued", resourceOwnerCharacterID: 101, priority: 0, createdAt: "2026-12-01T00:00:00.000Z" },
      PB00000002: { taskID: "PB00000002", kind: "pi", capability: "planetary", status: "queued", resourceOwnerCharacterID: 202, priority: 0, createdAt: "2026-12-01T00:00:01.000Z" },
      PB00000003: { taskID: "PB00000003", kind: "haul", capability: "trade", status: "completed", resourceOwnerCharacterID: 303, priority: 0, createdAt: "2026-12-01T00:00:02.000Z" },
    },
  };
  const repo = {
    ensureTable() {},
    read(_table, key) {
      if (key === "/_tasks") return { success: true, data: storeData._tasks };
      if (key === "/_taskRecords") return { success: true, data: storeData._taskRecords };
      const id = key.replace(/^\/_taskRecords\//, "");
      return id in storeData._taskRecords ? { success: true, data: storeData._taskRecords[id] } : { success: false };
    },
    write(_table, key, value) {
      if (key === "/_tasks") storeData._tasks = { ...value };
      else if (key === "/_taskRecords") storeData._taskRecords = { ...value };
      else storeData._taskRecords[key.replace(/^\/_taskRecords\//, "")] = { ...value };
      return { success: true };
    },
    flushTableSync: () => ({ success: true }),
  };

  const tasks = compileBotModule("playerBotTaskRuntime.js", {
    "../../gameStore/tableRepository": { createTableRepository: () => repo },
  });

  const owners1 = tasks.listQueuedResourceOwners();
  assert.deepEqual([...owners1].sort((a, b) => a - b), [101, 202]);
  const buildsAfterFirst = tasks._testingTaskIndex.getStats().fullBuilds;
  assert.equal(buildsAfterFirst, 1);

  // Repeated calls reuse the cached active index without rebuilding.
  const owners2 = tasks.listQueuedResourceOwners();
  assert.deepEqual([...owners2].sort((a, b) => a - b), [101, 202]);
  assert.equal(tasks._testingTaskIndex.getStats().fullBuilds, buildsAfterFirst);
});

test("playerBotDirectorPlanner uses Fisher-Yates tie-breaking and evicts stale tracked bot entries", () => {
  const { createPlanner } = require(path.join(botsDir, "playerBotDirectorPlanner.js"));
  let seed = 1234567;
  const seededRandom = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  const planner = createPlanner({ random: seededRandom });

  // Populate > 30,000 stale non-idle bot rows and > 30,000 urgent IDs.
  const baseNow = 10_000_000;
  for (let id = 1; id <= 30_050; id += 1) {
    planner._state.bots.set(id, { failures: 2, nextTryAt: baseNow - 1_000, lastTriedAt: baseNow - 700_000, idleSince: 0 });
    planner._state.urgent.add(id);
  }
  const activeIdle = [
    { id: 40_001, specialty: "security" },
    { id: 40_002, specialty: "security" },
    { id: 40_003, specialty: "security" },
    { id: 40_004, specialty: "security" },
    { id: 40_005, specialty: "security" },
  ];
  const chosen = planner.plan({
    now: baseNow,
    tickSeconds: 5,
    maxOnline: 500,
    working: 0,
    idle: activeIdle,
    rosterBySpecialty: { security: 5 },
    workingBySpecialty: { security: 0 },
  });

  assert.equal(chosen.length, 5);
  assert.deepEqual([...chosen].sort((a, b) => a - b), [40_001, 40_002, 40_003, 40_004, 40_005]);
  assert.ok(planner._state.bots.size <= 30_005, `stale entries must be evicted (got ${planner._state.bots.size})`);
  assert.ok(planner._state.urgent.size <= 30_000, `urgent entries must stay bounded (got ${planner._state.urgent.size})`);

  // Oversized urgent set with no stale bots triggers hard clear.
  for (let id = 50_001; id <= 80_010; id += 1) planner._state.urgent.add(id);
  planner.plan({
    now: baseNow + 5_000,
    tickSeconds: 5,
    maxOnline: 500,
    working: 0,
    idle: [],
  });
  assert.equal(planner._state.urgent.size, 0, "oversized urgent set must be cleared");
});

test("playerBotDoctrineMissRuntime bounds cache size and playerBotCapacityRuntime caches characterState", () => {
  const miss = compileBotModule("playerBotDoctrineMissRuntime.js", {});
  for (let i = 1; i <= 5_200; i += 1) {
    miss.noteDoctrineMiss(i, 10_000 + i);
  }
  assert.equal(miss.doctrineMissed(5_200, 15_200), true, "most recent miss stays tracked");
  assert.equal(miss.doctrineMissed(1, 10_001), false, "oldest miss evicted once cache exceeds cap");

  let requireCount = 0;
  let peekCalls = 0;
  const capacity = compileBotModule("playerBotCapacityRuntime.js", {});
  // Verify via fresh compile with custom require counter.
  const filename = path.join(botsDir, "playerBotCapacityRuntime.js");
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    Math,
    Number,
    Set,
    Array,
    require(spec) {
      if (spec === "../character/characterState") {
        requireCount += 1;
        return {
          peekCharacterRecord(id) {
            peekCalls += 1;
            return { solarSystemID: 30000142 + id };
          },
        };
      }
      throw new Error(`Unexpected require(${spec})`);
    },
  };
  new vm.Script(fs.readFileSync(filename, "utf8"), { filename }).runInNewContext(sandbox);
  assert.equal(mod.exports.getBotSystemID({ characterID: 0 }), 0);
  assert.equal(requireCount, 0, "invalid ID must not load characterState");
  assert.equal(mod.exports.getBotSystemID({ characterID: 1 }), 30000143);
  assert.equal(mod.exports.getBotSystemID({ characterID: 2 }), 30000144);
  assert.equal(requireCount, 1, "characterState require must be cached after first lookup");
  assert.equal(peekCalls, 2);
  assert.ok(capacity);
});

test("playerBotWarMobilizationRuntime coalesces flushes and uses row-scoped flushRowsSync", async () => {
  const rows = {
    _warMobilization: {
      version: 1,
      corporations: {
        98000010: {
          corporationID: 98000010,
          firstWarGrant: {
            status: "armed",
            corporationID: 98000010,
            opponentCorporationID: 98000020,
            amount: 5_000_000_000,
            idempotencyKey: "k-grant-1",
          },
        },
      },
    },
  };
  const flushedRows = [];
  const repo = {
    ensureTable() {},
    read(_table, key) {
      return key === "/_warMobilization" ? { success: true, data: rows._warMobilization } : { success: false };
    },
    write(_table, key, value) {
      rows[key.slice(1)] = value;
      return { success: true };
    },
    flushRowsSync(table, keys) {
      flushedRows.push({ table, keys: [...keys] });
      return { success: true };
    },
    flushTableSync() {
      throw new Error("should use flushRowsSync");
    },
  };

  const warMob = compileBotModule("playerBotWarMobilizationRuntime.js", {
    "../../gameStore/tableRepository": { createTableRepository: () => repo },
    "../../utils/logger": { info() {}, warn() {} },
    "../corporation/warRuntimeState": {
      listWarsForOwner: () => [{ warID: 99, declaredByID: 98000010, againstID: 98000020, timeFinished: null }],
    },
    "../corporation/corpWalletState": {
      CORPORATION_WALLET_KEY_START: 1000,
      adjustCorporationWalletDivisionBalanceAsync: async () => ({ success: true }),
    },
    "../account/walletState": { JOURNAL_ENTRY_TYPE: { GM_CASH_TRANSFER: 37 } },
  });

  const results = await warMob.processFirstWarGrants();
  assert.equal(results.length, 1);
  assert.equal(results[0].success, true);
  // creditFirstWarGrant calls saveState twice ("crediting" then "granted"), coalesced into 1 row-scoped flush.
  assert.equal(flushedRows.length, 1, "processFirstWarGrants must coalesce flushes within batch");
  assert.deepEqual(flushedRows[0], { table: "playerBots", keys: ["_warMobilization"] });
});
