"use strict";

let fitDoctrinesMod;
function fitDoctrines() {
  if (fitDoctrinesMod === undefined) {
    try { fitDoctrinesMod = require("./playerBotFitDoctrines") || null; }
    catch (_) { fitDoctrinesMod = null; }
  }
  return fitDoctrinesMod;
}

// Durable per-bot operations other than the industry production cycle:
// hauling between stations and mining (with optional reprocessing). Each
// operation is a small state machine advanced by the shared playerbot step
// job; every step goes through the route, docking, inventory, dogma, mining
// and reprocessing authorities. Progress is persisted before each action so a
// restart resumes instead of repeating it.

const { createTableRepository } = require("../../gameStore/tableRepository");
const { cloneValue } = require("../../common/clone"); // R16-P25: walk clone, identical JSON semantics to the round trips it replaces below
const characterState = require("../character/characterState");
const getCharacterRecord = (characterID) => {
  const reader = characterState.peekCharacterRecord || characterState.readSharedCharacterRecord || characterState.getCharacterRecord;
  return typeof reader === "function" ? reader(characterID) : null;
};
const worldData = require("../../space/worldData");

const TABLE = "playerBots";
const OPERATIONS_PATH = "/_operations";
const OPERATION_RECORD_PREFIX = "_playerBotOperation_";
const EMPTY_OPERATION_MAP = Object.freeze({});
const OPERATION_HISTORY_TABLE = "playerBotOperationHistory";
// Keep a short yield for human clients while avoiding long artificial pauses
// between durable actions across the 100-pilot roster.
const STEP_DELAY_MS = 5_000;
const TRAVEL_DELAY_MS = 5_000;
// Basic Miner I modules cycle every 15 seconds. Polling faster cannot finish
// that cycle sooner and multiplies overdue jobs across the active miner fleet.
const MINING_POLL_MS = 15_000;
const MINING_RAT_SCAN_PERSIST_MS = 15_000;
const WAIT_DELAY_MS = 5 * 60 * 1000;
const DOCK_WARP_RANGE_METERS = 50_000;
const MINING_APPROACH_METERS = 5_000;
const MAX_HISTORY = 25;
const MAX_TRIPS = 20;
const DEFAULT_MINING_TRIP_MS = 15 * 60 * 1000;
const UPGRADE_RETRY_COOLDOWN_MS = 60 * 60 * 1000;
const LEGACY_PI_EXPORT_RECOVERY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Bots sell at their own hub, never in Jita (see playerBotEconomyRuntime).
const DEFAULT_MARKET_STATION_ID = require("./playerBotEconomyRuntime").BOT_HUB_STATION_ID;
const LIST_UNDERCUT = 0.98;
const BELT_DANGER_MS = 30 * 60 * 1000;
const MINING_ESCORT_DISPATCH_RANGE_METERS = 250_000;
const MINING_ESCORT_MAX_RESPONSE_WAIT_MS = 45_000;
// How long a mining scene may stay unreadable under a hostile alert before
// the miner stops waiting on an unknown grid and withdraws. Matches the
// escort response window below: a scene that cannot be read for this long is
// a persistent failure, not a transient one.
const MINING_SCENE_READ_FAILURE_ESCALATE_MS = 20_000;
const SELL_TO_BID_RATIO = 0.9;
const ACTIVE_STATUSES = new Set(["active", "holding"]);
const repo = createTableRepository("service:playerbots", { strict: true });
const runningBots = new Set();
const interruptions = require("./playerBotInterruptRuntime");
const executionOwners = new Map();

function queueInterruption(characterID, intent) {
  if (interruptions.isApplying(characterID)) return false;
  interruptions.request(characterID, intent);
  // The independent intent is durable before stopping any existing lasers.
  const bot = resolveBotByID(characterID);
  if (bot && intent.kind === "mining") getSpace().stopMining(bot);
  drainInterruptions(characterID);
  wakeThreatenedBot(characterID, "durable-interruption");
  return true;
}

function applyPendingInterruption(characterID, intent) {
  const bot = resolveBotByID(characterID);
  if (!bot) return true; // Roster removal cannot leave an eternal mailbox.
  if (intent.kind === "engage") {
    const op = getOperation(characterID);
    if (op && ["gang", "hunt", "capital", "cyno", "fleet-attack", "fleet-duty"].includes(op.kind) &&
        ACTIVE_STATUSES.has(op.status)) {
      wakeThreatenedBot(characterID, intent.reason || "combat-interruption");
      return true;
    }
    // An older engage can outlive the step that decided to evacuate.
    // Acknowledge it without starting another retreat or changing the route.
    if (isEmergencyCombatRetreat(characterID, op)) return true;
    return setDefensiveCombatTarget(characterID, intent.attackerID, intent.reason) ||
      requestThreatRetreat(characterID, intent.attackerID, "defensive operation no longer available");
  }
  if (intent.kind === "mining") {
    return setMiningIncomingThreat(characterID, intent.attackerID, intent.details) ||
      requestThreatRetreat(characterID, intent.attackerID, "mining operation changed during interruption");
  }
  if (intent.kind === "stop") return stopOperation(bot.characterName);
  return requestThreatRetreat(characterID, intent.attackerID, intent.reason);
}

function drainInterruptions(characterID) {
  if (getTasks().hasBlockingLease(characterID)) return false;
  beginFlushBatch();
  try {
    return interruptions.drain(characterID, (intent) => applyPendingInterruption(characterID, intent));
  } finally {
    endFlushBatchBackground();
  }
}

async function drainInterruptionsDurable(characterID) {
  if (getTasks().hasBlockingLease(characterID)) return false;
  beginFlushBatch();
  try {
    return interruptions.drain(characterID, (intent) => applyPendingInterruption(characterID, intent));
  } finally {
    await endFlushBatchDurable();
  }
}
let operationMapCache = null;
let legacyOperationMapCache = null;
let operationHistoryCache = null;
let dashboardOperationPageIndex = null;

// The bot's own empire hub (see playerBotEconomyRuntime).
function hubStationFor(bot) {
  const economy = require("./playerBotEconomyRuntime");
  return typeof economy.getHubStationIDForBot === "function"
    ? economy.getHubStationIDForBot(bot)
    : DEFAULT_MARKET_STATION_ID;
}

function getPlayerBots() {
  return require("./playerBotRuntime");
}

function getSpace() {
  return require("./playerBotSpaceRuntime");
}

function getInventory() {
  return require("./playerBotInventoryRuntime");
}

function getTasks() {
  return require("./playerBotTaskRuntime");
}

function normalizePositiveInteger(value) {
  const numeric = Math.trunc(Number(value));
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : 0;
}

function readOperationMap() {
  repo.ensureTable(TABLE);
  const result = repo.read(TABLE, OPERATIONS_PATH);
  const legacy = result.success && result.data && typeof result.data === "object" ? result.data : EMPTY_OPERATION_MAP;
  // Keep one indexed in-memory view. New records live in their own flat
  // playerBots rows, so saving one pilot never copies/serializes the whole
  // operations map. The old grouped map remains a read-through migration path.
  if (!operationMapCache || legacyOperationMapCache !== legacy) {
    const root = repo.read(TABLE, "/");
    const all = root.success && root.data && typeof root.data === "object" ? root.data : {};
    operationMapCache = { ...legacy };
    for (const [rowKey, wrapper] of Object.entries(all)) {
      if (!rowKey.startsWith(OPERATION_RECORD_PREFIX) || !wrapper?.playerBotOperationRecord) continue;
      const characterID = rowKey.slice(OPERATION_RECORD_PREFIX.length);
      operationMapCache[characterID] = wrapper.playerBotOperationRecord;
    }
    legacyOperationMapCache = legacy;
  }
  return operationMapCache;
}

function readOperationRecord(characterID) {
  const key = String(normalizePositiveInteger(characterID));
  if (key === "0") return null;
  repo.ensureTable(TABLE);
  const current = repo.read(TABLE, `/${OPERATION_RECORD_PREFIX}${key}`);
  if (current.success && current.data?.playerBotOperationRecord) {
    const record = current.data.playerBotOperationRecord;
    if (operationMapCache) operationMapCache[key] = record;
    return record;
  }
  const legacy = repo.read(TABLE, `${OPERATIONS_PATH}/${key}`);
  return legacy.success && legacy.data && typeof legacy.data === "object" ? legacy.data : null;
}

let flushBatchDepth = 0;
let flushBatchDirty = false;
let flushBatchHistoryDirty = false;

function beginFlushBatch() {
  flushBatchDepth += 1;
}

function endFlushBatch() {
  if (flushBatchDepth > 0) flushBatchDepth -= 1;
  if (flushBatchDepth === 0) {
    if (flushBatchDirty) {
      flushBatchDirty = false;
      const flush = repo.flushTableSync(TABLE);
      if (!flush || flush.success !== true) {
        throw new Error(flush && flush.errorMsg || "PLAYERBOT_OPERATION_FLUSH_FAILED");
      }
    }
    if (flushBatchHistoryDirty) {
      flushBatchHistoryDirty = false;
      const hFlush = repo.flushTableSync(OPERATION_HISTORY_TABLE);
      if (!hFlush || hFlush.success !== true) {
        throw new Error(hFlush && hFlush.errorMsg || "PLAYERBOT_OPERATION_HISTORY_FLUSH_FAILED");
      }
    }
  }
}

function resolveOperationDurableFlush() {
  if (typeof process !== "undefined" && process.env && process.env.EVEJS_MOD_EVEJS_PLAYERBOTS_DURABLE_ASYNC_FLUSH === "0") return null;
  if (repo && typeof repo.flushTableDurable === "function") {
    return (table) => repo.flushTableDurable(table);
  }
  if (repo && repo.domain === "service:playerbots") {
    try {
      const persistenceWorker = require("../../gameStore/persistenceWorker");
      const gameStore = require("../../gameStore");
      if (
        persistenceWorker &&
        typeof persistenceWorker.isEnabled === "function" &&
        persistenceWorker.isEnabled() === true &&
        gameStore &&
        typeof gameStore.flushTableDurable === "function"
      ) {
        return (table) => gameStore.flushTableDurable(table);
      }
    } catch (_) {
      return null;
    }
  }
  return null;
}

function warnOperationFlushFailure(tableName, errorMsg) {
  try {
    const failCode = tableName === OPERATION_HISTORY_TABLE
      ? "PLAYERBOT_OPERATION_HISTORY_FLUSH_FAILED"
      : "PLAYERBOT_OPERATION_FLUSH_FAILED";
    require("../../utils/logger").warn(
      `[PlayerBots] Async operation flush failed (${tableName}): ${errorMsg || failCode}`,
    );
  } catch (_) {
    // Logging must never throw on async persistence callback.
  }
}

function scheduleOperationTableFlush(tableName = TABLE) {
  const failCode = tableName === OPERATION_HISTORY_TABLE
    ? "PLAYERBOT_OPERATION_HISTORY_FLUSH_FAILED"
    : "PLAYERBOT_OPERATION_FLUSH_FAILED";
  const durableFlush = resolveOperationDurableFlush();
  if (durableFlush) {
    try {
      Promise.resolve(durableFlush(tableName)).then(
        (flushed) => {
          if (!flushed || flushed.success !== true) {
            warnOperationFlushFailure(tableName, flushed && flushed.errorMsg);
          }
        },
        (error) => {
          warnOperationFlushFailure(tableName, (error && error.message) || error);
        },
      );
      return;
    } catch (error) {
      warnOperationFlushFailure(tableName, (error && error.message) || error);
      return;
    }
  }
  const flush = repo.flushTableSync(tableName);
  if (!flush || flush.success !== true) {
    throw new Error((flush && flush.errorMsg) || failCode);
  }
}

async function flushOperationTableDurable(tableName = TABLE) {
  const failCode = tableName === OPERATION_HISTORY_TABLE
    ? "PLAYERBOT_OPERATION_HISTORY_FLUSH_FAILED"
    : "PLAYERBOT_OPERATION_FLUSH_FAILED";
  const durableFlush = resolveOperationDurableFlush();
  if (durableFlush) {
    const flush = await durableFlush(tableName);
    if (!flush || flush.success !== true) {
      throw new Error((flush && flush.errorMsg) || failCode);
    }
    return;
  }
  const flush = repo.flushTableSync(tableName);
  if (!flush || flush.success !== true) {
    throw new Error((flush && flush.errorMsg) || failCode);
  }
}

async function endFlushBatchDurable() {
  if (flushBatchDepth > 0) flushBatchDepth -= 1;
  if (flushBatchDepth === 0) {
    const shouldFlushTable = flushBatchDirty;
    const shouldFlushHistory = flushBatchHistoryDirty;
    flushBatchDirty = false;
    flushBatchHistoryDirty = false;
    if (shouldFlushTable) await flushOperationTableDurable(TABLE);
    if (shouldFlushHistory) await flushOperationTableDurable(OPERATION_HISTORY_TABLE);
  }
}

function endFlushBatchBackground() {
  if (flushBatchDepth > 0) flushBatchDepth -= 1;
  if (flushBatchDepth === 0) {
    if (flushBatchDirty) {
      flushBatchDirty = false;
      scheduleOperationTableFlush(TABLE);
    }
    if (flushBatchHistoryDirty) {
      flushBatchHistoryDirty = false;
      scheduleOperationTableFlush(OPERATION_HISTORY_TABLE);
    }
  }
}

function listItemsAtLocation(itemStore, charID, locationID, flagID = null, typeID = null) {
  const loc = Number(locationID) || 0;
  if (!loc) return [];
  if (typeof itemStore.listContainerItems === "function" && typeof itemStore.getItemMutationVersion === "function") {
    return itemStore.listContainerItems(charID, loc, flagID ?? null, typeID ? [typeID] : null)
      .filter((item) => item && Number(item.ownerID) === Number(charID));
  }
  const options = { locationID: loc };
  if (flagID !== null && flagID !== undefined) options.flagID = flagID;
  if (typeID) options.typeID = typeID;
  return itemStore.listCharacterItems(charID, options);
}

// Filter against the existing location index before cloning item records.
// The predicate must be read-only; fallback providers retain their old path.
function listFitItemsMatching(itemStore, charID, locationID, predicate) {
  const loc = Number(locationID) || 0;
  if (!loc) return [];
  if (typeof itemStore.listContainerItems === "function" && typeof itemStore.getItemMutationVersion === "function") {
    return itemStore.listContainerItems(charID, loc, null, null, { where: predicate })
      .filter(item => item && Number(item.ownerID) === Number(charID));
  }
  return listItemsAtLocation(itemStore, charID, loc).filter(predicate);
}

function writeOperationRecord(operation, options = {}) {
  const key = String(operation.characterID);
  const record = cloneValue(operation);
  const result = repo.write(TABLE, `/${OPERATION_RECORD_PREFIX}${key}`, {
    playerBotOperationRecord: record,
  });
  if (!result.success) throw new Error(result.errorMsg || "PLAYERBOT_OPERATION_WRITE_FAILED");
  if (!operationMapCache) operationMapCache = {};
  operationMapCache[key] = record;
  upsertDashboardOperationPageIndex(record);
  const forceImmediate = Boolean(operation.pending) || operation.status === "review";
  if (options.flush !== false && (flushBatchDepth === 0 || forceImmediate)) {
    flushBatchDirty = false;
    const flush = repo.flushTableSync(TABLE);
    if (!flush || flush.success !== true) {
      throw new Error(flush && flush.errorMsg || "PLAYERBOT_OPERATION_FLUSH_FAILED");
    }
  } else if (options.flush !== false && flushBatchDepth > 0) {
    flushBatchDirty = true;
  }
  return record;
}

let operationHistoryRetention = undefined;
function getOperationHistoryRetention() {
  if (operationHistoryRetention === undefined) {
    try {
      operationHistoryRetention = require("./playerBotOperationHistory").createRetention({
        repo,
        readHistory: readOperationHistoryMap,
        invalidate() { operationHistoryCache = null; dashboardOperationPageIndex = null; },
        onError(error) { require("../../utils/logger").warn(`[PlayerBots] Operation history upkeep will retry: ${error.message}`); },
      });
    } catch (_) {
      operationHistoryRetention = null;
    }
  }
  return operationHistoryRetention;
}

function readOperationHistoryMap() {
  repo.ensureTable(OPERATION_HISTORY_TABLE);
  const result = repo.read(OPERATION_HISTORY_TABLE, "/");
  const data = result.success && result.data && typeof result.data === "object" ? result.data : {};
  if (operationHistoryCache !== data) operationHistoryCache = data;
  return operationHistoryCache;
}

function archiveOperation(operation, options = {}) {
  const operationID = String(operation && (operation.operationID || operation.cycleID) || "");
  if (!operation || !operationID || !operation.characterID) return false;
  const history = readOperationHistoryMap();
  if (history[operationID]) return false;
  const fields = [
    "operationID", "cycleID", "characterID", "characterName", "corporationID", "kind", "mode", "role",
    "status", "stage", "createdAt", "updatedAt", "completedAt", "lastAction", "lastError",
    "priorStatus", "supersededAt", "supersededByOperationID",
    "homeStationID", "marketStationID", "originStationID", "destinationStationID",
    "sourceSystemID", "targetSystemID", "destinationSystemID", "planetID", "beltID",
    "shipID", "shipTypeID", "hullTypeID", "trips", "kills", "unitsSold", "unitsListed",
    "proceeds", "spent", "oreMined", "productsProduced", "siteLabel", "siteCompleted",
    "siteIncomplete", "withdrawReason", "history", "productTypeID", "blueprintTypeID", "runs",
    "stationID", "solarSystemID", "assetOwner", "assetOwnerID", "hangarDivision", "walletDivision",
    "maxSpend", "startingBalance", "endingBalance", "jobID", "ledger", "planningOutcome",
  ];
  const entry = {};
  for (const key of fields) {
    if (operation[key] !== undefined) entry[key] = operation[key];
  }
  entry.operationID = operationID;
  if (entry.cycleID && !entry.kind) entry.kind = "industry";
  entry.archivedAt = new Date().toISOString();
  entry.history = Array.isArray(entry.history) ? entry.history.slice(-MAX_HISTORY) : [];
  const result = repo.write(OPERATION_HISTORY_TABLE, `/${operationID}`, entry);
  if (!result.success) throw new Error(result.errorMsg || "PLAYERBOT_OPERATION_HISTORY_WRITE_FAILED");
  if (!options || options.flush !== false) {
    if (flushBatchDepth > 0) {
      flushBatchHistoryDirty = true;
    } else {
      const flushed = repo.flushTableSync(OPERATION_HISTORY_TABLE);
      if (!flushed || flushed.success !== true) throw new Error(flushed && flushed.errorMsg || "PLAYERBOT_OPERATION_HISTORY_FLUSH_FAILED");
    }
  }
  operationHistoryCache = null;
  upsertDashboardOperationPageIndex(entry);
  getOperationHistoryRetention()?.request();
  return true;
}

function archiveSupersededOperation(operation, successorOperationID, kind = "", options = {}) {
  if (!operation || !operation.characterID) return false;
  const at = new Date().toISOString();
  const previousStatus = String(operation.status || "unknown");
  const operationID = String(operation.operationID || operation.cycleID ||
    `OP${operation.characterID}-${Date.now()}-superseded`);
  const successorID = String(successorOperationID || "unknown");
  const message = `Superseded by ${successorID}; previous status was ${previousStatus}.`;
  return archiveOperation({
    ...operation,
    operationID,
    ...(kind ? { kind } : {}),
    status: "superseded",
    priorStatus: previousStatus,
    updatedAt: at,
    supersededAt: at,
    supersededByOperationID: successorID,
    lastAction: message,
    history: [
      ...(Array.isArray(operation.history) ? operation.history : []),
      { at, stage: String(operation.stage || ""), message },
    ].slice(-MAX_HISTORY),
  }, options);
}

function prepareSaveOperation(operation, options = {}) {
  const key = String(operation.characterID);
  const previous = readOperationRecord(key);
  if (operation.kind === "upgrade") {
    delete operation.deferredUpgrade;
  } else {
    let deferredUpgrade = previous && previous.deferredUpgrade;
    if (!deferredUpgrade && previous && previous.kind === "upgrade" && previous.status === "blocked") {
      const retryAfterAtMs = Number(previous.retryAfterAtMs) ||
        (Date.parse(previous.updatedAt || "") || 0) + UPGRADE_RETRY_COOLDOWN_MS;
      if (retryAfterAtMs > Date.now()) {
        deferredUpgrade = {
          retryAfterAtMs,
          role: previous.role || "mining",
          name: previous.name || "ship upgrade",
          hullTypeID: Number(previous.hullTypeID) || 0,
          marketStationID: Number(previous.marketStationID) || 0,
          lastError: String(previous.lastError || "").slice(0, 240),
        };
      }
    }
    if (deferredUpgrade && Number(deferredUpgrade.retryAfterAtMs) > Date.now()) {
      operation.deferredUpgrade = deferredUpgrade;
    } else {
      delete operation.deferredUpgrade;
    }
  }
  operation.updatedAt = new Date().toISOString();
  const terminal = operation.status === "completed" || operation.status === "stopped" ||
    operation.status === "failed" || operation.status === "cancelled" ||
    operation.status === "canceled" || operation.status === "abandoned";
  // Preserve every prior operation when this bot starts different work. An
  // active operation used to be overwritten without entering the archive,
  // silently hiding it from the dashboard. Archive before replacing the live
  // row so a storage error cannot discard the only copy.
  const previousID = String(previous && (previous.operationID || previous.cycleID) || "");
  const nextID = String(operation.operationID || operation.cycleID || "");
  let historyDirty = false;
  if (previous && previousID !== nextID) {
    const terminalStatuses = ["completed", "stopped", "failed", "cancelled", "canceled", "abandoned"];
    if (terminalStatuses.includes(String(previous.status || "").toLowerCase())) {
      if (archiveOperation(previous, options)) historyDirty = true;
    } else {
      if (archiveSupersededOperation(previous, nextID, previous.kind, options)) historyDirty = true;
    }
  }
  const savedRecord = writeOperationRecord(operation, options);
  if (localUpgradeWaits.size && (terminal || previousID !== nextID)) {
    localUpgradeWaits.delete(Number(operation.characterID));
  }
  if (terminal) {
    try {
      if (archiveOperation(operation, options)) historyDirty = true;
    } catch (error) {
      require("../../utils/logger").warn(`[PlayerBots] Could not archive operation ${operation.operationID}: ${error.message}`);
    }
  }
  return { record: savedRecord, historyDirty };
}

function saveOperation(operation, options = {}) {
  prepareSaveOperation(operation, options);
  return operation;
}

function saveOperationAsyncFlush(operation, options = {}) {
  const { historyDirty } = prepareSaveOperation(operation, { ...options, flush: false });
  if (!options || options.flush !== false) {
    const forceImmediate = Boolean(operation.pending) || operation.status === "review";
    if (flushBatchDepth === 0 || forceImmediate) {
      flushBatchDirty = false;
      scheduleOperationTableFlush(TABLE);
    } else if (flushBatchDepth > 0) {
      flushBatchDirty = true;
    }
    if (historyDirty) {
      if (flushBatchDepth === 0 || forceImmediate) {
        flushBatchHistoryDirty = false;
        scheduleOperationTableFlush(OPERATION_HISTORY_TABLE);
      } else {
        flushBatchHistoryDirty = true;
      }
    }
  }
  return operation;
}

async function flushPreparedOperationDurable(flags = {}) {
  const op = flags && flags.operation ? flags.operation : null;
  const forceImmediate = Boolean(op && (op.pending || op.status === "review"));
  if (flags && flags.tableDirty) {
    if (flushBatchDepth === 0 || forceImmediate) {
      flushBatchDirty = false;
      await flushOperationTableDurable(TABLE);
    } else {
      flushBatchDirty = true;
    }
  }
  if (flags && flags.historyDirty) {
    if (flushBatchDepth === 0 || forceImmediate) {
      flushBatchHistoryDirty = false;
      await flushOperationTableDurable(OPERATION_HISTORY_TABLE);
    } else {
      flushBatchHistoryDirty = true;
    }
  }
}

async function saveOperationDurable(operation, options = {}) {
  const { record: savedRecord, historyDirty } = prepareSaveOperation(operation, { ...options, flush: false });
  if (options.flush !== false) {
    const forceImmediate = Boolean(operation.pending) || operation.status === "review";
    if (flushBatchDepth === 0 || forceImmediate) {
      flushBatchDirty = false;
      await flushOperationTableDurable(TABLE);
    } else if (flushBatchDepth > 0) {
      flushBatchDirty = true;
    }
    if (historyDirty) {
      if (flushBatchDepth === 0 || forceImmediate) {
        flushBatchHistoryDirty = false;
        await flushOperationTableDurable(OPERATION_HISTORY_TABLE);
      } else {
        flushBatchHistoryDirty = true;
      }
    }
  }
  return savedRecord;
}

function peekOperation(characterID) {
  return readOperationRecord(characterID);
}

function getOperation(characterID) {
  const operation = readOperationRecord(characterID);
  return operation ? cloneValue(operation) : null;
}


function listOperations() {
  return Object.values(readOperationMap())
    .filter((operation) => operation && operation.characterID)
    .map((operation) => cloneValue(operation));
}

function dashboardOperationFields(operation) {
  return {
    operationID: String(operation.operationID || operation.cycleID || ""),
    characterID: Number(operation.characterID) || 0,
    characterName: String(operation.characterName || ""),
    corporationID: Number(operation.corporationID) || 0,
    kind: String(operation.kind || "other"),
    status: String(operation.status || "unknown"),
    stage: String(operation.stage || ""),
    updatedAt: String(operation.updatedAt || ""),
    lastAction: String(operation.lastAction || "").slice(0, 240),
  };
}

function dashboardIndustryCycleRecord(cycle) {
  const ledger = cycle && cycle.ledger || {};
  const spent = Number(cycle && cycle.totalSpend) ||
    Number(ledger.blueprintSpend || 0) + Number(ledger.materialSpend || 0) +
    Number(ledger.industryFees || 0) + Number(ledger.brokerFees || 0);
  return {
    ...cycle,
    operationID: String(cycle && cycle.cycleID || ""),
    kind: "industry",
    mode: String(cycle && cycle.assetOwner || "personal"),
    systemID: Number(cycle && cycle.solarSystemID) || 0,
    spent,
    proceeds: Number(ledger.proceeds) || 0,
    unitsSold: Number(ledger.unitsSold) || 0,
    unitsListed: Number(ledger.unitsListed) || 0,
    productsProduced: Number(ledger.unitsProduced) || 0,
  };
}

function readDashboardOperationRecords() {
  const byID = new Map();
  for (const entry of Object.values(readOperationHistoryMap())) {
    if (entry && entry.operationID) byID.set(String(entry.operationID), entry);
  }
  for (const operation of Object.values(readOperationMap())) {
    if (operation && operation.characterID) {
      const row = { ...operation, operationID: String(operation.operationID || `legacy-${operation.characterID}`) };
      byID.set(row.operationID, row);
    }
  }
  // The history projection only reads scalar fields and history length.
  // Avoid cloning every industry cycle and its nested ledger/history.
  const industry = require("./playerBotIndustryCycleRuntime");
  for (const cycle of industry.listCycleRecords()) {
    if (!cycle || !cycle.cycleID) continue;
    byID.set(String(cycle.cycleID), dashboardIndustryCycleRecord(cycle));
  }
  return byID;
}

function dashboardOperationHistoryPageRow(operation) {
  const row = {
    ...dashboardOperationFields(operation),
    operationID: String(operation.operationID || ""),
    characterName: String(operation.characterName || ""),
    corporationID: Number(operation.corporationID) || 0,
    mode: String(operation.mode || ""),
    createdAt: String(operation.createdAt || ""),
    completedAt: String(operation.completedAt || ""),
    priorStatus: String(operation.priorStatus || ""),
    supersededAt: String(operation.supersededAt || ""),
    supersededByOperationID: String(operation.supersededByOperationID || ""),
    lastError: String(operation.lastError || "").slice(0, 240),
    systemID: Number(operation.systemID || operation.targetSystemID || operation.destinationSystemID || operation.sourceSystemID) || 0,
    planetID: Number(operation.planetID) || 0,
    shipTypeID: Number(operation.shipTypeID || operation.hullTypeID) || 0,
    trips: Number(operation.trips) || 0,
    kills: Number(operation.kills) || 0,
    unitsSold: Number(operation.unitsSold) || 0,
    unitsListed: Number(operation.unitsListed) || 0,
    proceeds: Number(operation.proceeds) || 0,
    spent: Number(operation.spent) || 0,
    historyCount: Array.isArray(operation.history) ? operation.history.length : 0,
  };
  // History lists the latest update first (kroryan#52: it was in creation
  // order, oldest first, under an "Updated" column).
  const updatedAt = Date.parse(row.updatedAt || operation.updatedAt || operation.completedAt || operation.archivedAt || operation.createdAt || "");
  row._createdAtValid = Number.isFinite(updatedAt);
  row._createdAtMs = row._createdAtValid ? updatedAt : 0;
  row._statusKey = row.status.toLowerCase();
  row._kindKey = row.kind.toLowerCase();
  row._searchText = [
    row.operationID,
    row.characterName,
    row.characterID,
    row.corporationID,
    row.lastAction,
    row.stage,
    row.supersededByOperationID,
    row.systemID,
  ].join(" ").toLowerCase();
  return row;
}

function compareDashboardOperationPageRows(left, right) {
  if (left._createdAtValid && right._createdAtValid && left._createdAtMs !== right._createdAtMs) {
    return right._createdAtMs - left._createdAtMs;
  }
  if (left._createdAtValid !== right._createdAtValid) return left._createdAtValid ? -1 : 1;
  return right.operationID.localeCompare(left.operationID);
}

// History sorted by a column (kroryan#52). "updated" newest first is the
// index's own order; the others sort the filtered rows on request.
let historySystemNames = null;
function historySystemName(systemID) {
  const id = Number(systemID) || 0;
  if (!id) return "";
  historySystemNames ||= new Map();
  if (!historySystemNames.has(id)) {
    let name = "";
    try { const system = require("../../space/worldData").getSolarSystemByID(id); name = String(system && (system.solarSystemName || system.name) || ""); } catch (_) { name = ""; }
    if (historySystemNames.size > 20_000) historySystemNames.clear();
    historySystemNames.set(id, name);
  }
  return historySystemNames.get(id);
}
const HISTORY_SORT_KEYS = Object.freeze({
  updated: (row) => row._createdAtMs,
  pilot: (row) => String(row.characterName || "").toLowerCase(),
  operation: (row) => `${row.kind} ${row.stage || ""}`.toLowerCase(),
  status: (row) => row._statusKey,
  where: (row) => historySystemName(row.systemID).toLowerCase(),
  step: (row) => String(row.lastAction || row.lastError || "").toLowerCase(),
  isk: (row) => (Number(row.proceeds) || 0) - (Number(row.spent) || 0),
});
function sortHistoryRows(rows, sort, dir) {
  const key = HISTORY_SORT_KEYS[sort];
  if (!key || (sort === "updated" && dir !== "asc")) return rows;
  if (sort === "updated") return rows.slice().reverse();
  const sign = dir === "asc" ? 1 : -1;
  return rows.map((row) => ({ row, value: key(row) })).sort((left, right) => {
    const order = typeof left.value === "number" ? left.value - right.value : String(left.value).localeCompare(String(right.value));
    return order ? order * sign : compareDashboardOperationPageRows(left.row, right.row);
  }).map((entry) => entry.row);
}

function adjustDashboardOperationCount(counts, key, delta) {
  const next = (Number(counts[key]) || 0) + delta;
  if (next > 0) counts[key] = next;
  else delete counts[key];
}

function getDashboardOperationPageIndex() {
  if (dashboardOperationPageIndex) return dashboardOperationPageIndex;
  const records = readDashboardOperationRecords();
  const rowsByID = new Map();
  for (const operation of records.values()) {
    const row = dashboardOperationHistoryPageRow(operation);
    if (row.operationID) rowsByID.set(row.operationID, row);
  }
  const rows = [...rowsByID.values()].sort(compareDashboardOperationPageRows);
  const counts = {};
  const kindCounts = {};
  for (const row of rows) {
    adjustDashboardOperationCount(counts, row.status, 1);
    adjustDashboardOperationCount(kindCounts, row.kind, 1);
  }
  dashboardOperationPageIndex = { rowsByID, rows, counts, kindCounts };
  return dashboardOperationPageIndex;
}

function upsertDashboardOperationPageIndex(operation) {
  const index = dashboardOperationPageIndex;
  if (!index || !operation) return;
  const row = dashboardOperationHistoryPageRow(operation);
  if (!row.operationID) return;
  const previous = index.rowsByID.get(row.operationID);
  if (previous) {
    const previousIndex = index.rows.indexOf(previous);
    if (previousIndex >= 0) index.rows.splice(previousIndex, 1);
    adjustDashboardOperationCount(index.counts, previous.status, -1);
    adjustDashboardOperationCount(index.kindCounts, previous.kind, -1);
  }
  index.rowsByID.set(row.operationID, row);
  adjustDashboardOperationCount(index.counts, row.status, 1);
  adjustDashboardOperationCount(index.kindCounts, row.kind, 1);
  let low = 0;
  let high = index.rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareDashboardOperationPageRows(row, index.rows[middle]) < 0) high = middle;
    else low = middle + 1;
  }
  index.rows.splice(low, 0, row);
}

// Bounded read-only summaries for the add-on dashboard. The ordinary
// listOperations API intentionally returns detached histories to its callers;
// the dashboard must not deep-clone every history just to count active work.
function getDashboardOperationSummary(limit = 20) {
  // The periodic overview stays bounded to one current record per bot. The
  // historical archive is loaded only when an operator opens the paginated
  // Operations view or asks for a specific record.
  const operations = readOperationMap();
  const recentLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 20)));
  const byStatus = {};
  const byKind = {};
  const recent = [];
  let total = 0;
  let active = 0;
  for (const operation of Object.values(operations)) {
    if (!operation || !operation.characterID) continue;
    total += 1;
    const status = String(operation.status || "unknown");
    byStatus[status] = (byStatus[status] || 0) + 1;
    if (!ACTIVE_STATUSES.has(status)) continue;
    active += 1;
    const kind = String(operation.kind || "other");
    byKind[kind] = (byKind[kind] || 0) + 1;
    const row = dashboardOperationFields(operation);
    let index = recent.findIndex((entry) => String(entry.updatedAt).localeCompare(row.updatedAt) < 0);
    if (index < 0) index = recent.length;
    if (index < recentLimit) recent.splice(index, 0, row);
    if (recent.length > recentLimit) recent.pop();
  }
  return { total, recordedBots: total, active, byStatus, byKind, recent };
}

function getDashboardOperationHistoryPage(query = {}) {
  const offset = Math.max(0, Math.min(10_000_000, Math.trunc(Number(query.offset) || 0)));
  const limit = Math.max(1, Math.min(100, Math.trunc(Number(query.limit) || 50)));
  const statusFilter = String(query.status || "").trim().toLowerCase();
  const kindFilter = String(query.kind || "").trim().toLowerCase();
  const search = String(query.search || "").trim().toLowerCase().slice(0, 80);
  const sort = Object.prototype.hasOwnProperty.call(HISTORY_SORT_KEYS, String(query.sort || "")) ? String(query.sort) : "updated";
  const dir = String(query.dir || "") === "asc" ? "asc" : "desc";
  const index = getDashboardOperationPageIndex();
  let rows = [];
  let total = 0;
  if (sort === "updated" && !statusFilter && !kindFilter && !search && dir !== "asc") {
    // The index is already newest-first. Do not allocate a copy of every row.
    total = index.rows.length;
    rows = index.rows.slice(offset, offset + limit);
  } else if (sort === "updated") {
    // Scan in the requested order, count all matches, retain only the page.
    const ascending = dir === "asc";
    for (let i = 0; i < index.rows.length; i++) {
      const row = index.rows[ascending ? index.rows.length - 1 - i : i];
      if (statusFilter && row._statusKey !== statusFilter) continue;
      if (kindFilter && row._kindKey !== kindFilter) continue;
      if (search && !row._searchText.includes(search)) continue;
      if (total >= offset && rows.length < limit) rows.push(row);
      total++;
    }
  } else {
    // Other column sorts retain the original full filtered sort semantics.
    for (const row of index.rows) {
      if (statusFilter && row._statusKey !== statusFilter) continue;
      if (kindFilter && row._kindKey !== kindFilter) continue;
      if (search && !row._searchText.includes(search)) continue;
      rows.push(row);
    }
    total = rows.length;
    rows = sortHistoryRows(rows, sort, dir).slice(offset, offset + limit);
  }
  return {
    total,
    offset,
    limit,
    sort,
    dir,
    counts: { ...index.counts },
    kindCounts: { ...index.kindCounts },
    rows: rows.map(({ _createdAtValid, _createdAtMs, _statusKey, _kindKey, _searchText, ...row }) => row),
  };
}

function refreshDashboardIndustryCyclePageIndex(cycle) {
  if (cycle && cycle.cycleID) {
    upsertDashboardOperationPageIndex(dashboardIndustryCycleRecord(cycle));
  }
}

function getDashboardOperationDetails(operationID) {
  const id = String(operationID || "").trim().slice(0, 100);
  if (!/^(?:OP|IC)[0-9]+-[0-9]+(?:-[a-z0-9-]+)?$/i.test(id)) return null;
  repo.ensureTable(OPERATION_HISTORY_TABLE);
  const archived = repo.read(OPERATION_HISTORY_TABLE, `/${id}`);
  if (archived.success && archived.data) return cloneValue(archived.data);
  const operation = Object.values(readOperationMap()).find((entry) => String(entry && entry.operationID) === id);
  if (operation) return cloneValue(operation);
  const cycle = require("./playerBotIndustryCycleRuntime").listCycles().find((entry) => String(entry && entry.cycleID) === id);
  return cycle ? cloneValue({ ...cycle, operationID: cycle.cycleID, kind: "industry" }) : null;
}

function getDashboardOperationsForCharacters(characterIDs = []) {
  const operations = readOperationMap();
  const result = {};
  for (const value of characterIDs) {
    const characterID = normalizePositiveInteger(value);
    const operation = characterID ? operations[String(characterID)] : null;
    if (operation && operation.characterID) result[String(characterID)] = dashboardOperationFields(operation);
  }
  return result;
}

function listActiveOperations() {
  return listOperations().filter((operation) => ACTIVE_STATUSES.has(operation.status));
}

// Shared operation records are a read-only view for hot planning and
// capacity-accounting paths. Mutations must go through saveOperation().
function listActiveOperationRecords() {
  return Object.values(readOperationMap())
    .filter((operation) => operation && operation.characterID && ACTIVE_STATUSES.has(operation.status));
}

function listOperationRecords() {
  return Object.values(readOperationMap()).filter((operation) => operation && operation.characterID);
}

function hasActiveOperation(characterID) {
  const operation = peekOperation(characterID);
  return Boolean(operation && ACTIVE_STATUSES.has(operation.status));
}

function record(operation, message) {
  operation.lastAction = String(message).slice(0, 300);
  operation.history = [
    ...(Array.isArray(operation.history) ? operation.history : []),
    { at: new Date().toISOString(), stage: operation.stage, message: operation.lastAction },
  ].slice(-MAX_HISTORY);
}

function prepareBlockOperation(operation, status, reason) {
  operation.status = status;
  if (operation.kind === "upgrade" && status === "blocked" && !Number(operation.retryAfterAtMs)) {
    operation.retryAfterAtMs = Date.now() + UPGRADE_RETRY_COOLDOWN_MS;
  }
  operation.lastError = String(reason).slice(0, 300);
  record(operation, reason);
}

function block(operation, status, reason) {
  prepareBlockOperation(operation, status, reason);
  saveOperation(operation);
  return { done: status !== "holding", delayMs: WAIT_DELAY_MS };
}

async function blockDurable(operation, status, reason) {
  prepareBlockOperation(operation, status, reason);
  await saveOperationDurable(operation);
  return { done: status !== "holding", delayMs: WAIT_DELAY_MS };
}

function deferUnavailableUpgradeWaiters() {
  const operations = readOperationMap();
  const now = Date.now();
  const retryAfterAtMs = now + UPGRADE_RETRY_COOLDOWN_MS;
  let deferred = 0;
  const updated = [];
  for (const operation of Object.values(operations)) {
    if (!operation || operation.kind !== "upgrade" || operation.status !== "holding" || operation.resumeCombat ||
        !["buy", "fetch-parts"].includes(operation.stage) || operation.pending ||
        !/market did not deliver/i.test(String(operation.lastError || ""))) continue;
    operation.status = "blocked";
    operation.retryAfterAtMs = retryAfterAtMs;
    operation.lastError = `${String(operation.lastError).slice(0, 190)}; upgrade paused for 60 minutes so this bot can do other work.`;
    operation.lastAction = operation.lastError;
    operation.history = [
      ...(Array.isArray(operation.history) ? operation.history : []),
      { at: new Date(now).toISOString(), stage: operation.stage, message: operation.lastError },
    ].slice(-MAX_HISTORY);
    operation.updatedAt = new Date(now).toISOString();
    updated.push(operation);
    deferred += 1;
  }
  if (!deferred) return 0;
  for (const operation of updated) writeOperationRecord(operation, { flush: false });
  const flush = repo.flushTableSync(TABLE);
  if (!flush || flush.success !== true) {
    throw new Error(flush && flush.errorMsg || "PLAYERBOT_OPERATION_FLUSH_FAILED");
  }
  return deferred;
}

function prepareFinishOperation(operation, message) {
  operation.status = "completed";
  operation.stage = "done";
  operation.loadSheddingPaused = false;
  delete operation.loadSheddingPausedAtMs;
  delete operation.loadSheddingPauseReason;
  delete operation.loadSheddingPauseRequested;
  delete operation.loadSheddingPauseRequestedReason;
  delete operation.completeBeforeStop;
  operation.completedAt = new Date().toISOString();
  record(operation, message);
}

function finish(operation, message) {
  prepareFinishOperation(operation, message);
  saveOperation(operation);
  return { done: true };
}

async function finishDurable(operation, message) {
  prepareFinishOperation(operation, message);
  await saveOperationDurable(operation);
  return { done: true };
}

function resolveBotByID(characterID) {
  const playerBots = getPlayerBots();
  if (typeof playerBots.getBotByCharacterID === "function") {
    return playerBots.getBotByCharacterID(characterID);
  }
  const id = normalizePositiveInteger(characterID);
  return id && typeof playerBots.listBots === "function"
    ? playerBots.listBots().find((bot) => Number(bot.characterID) === id) || null
    : null;
}

function stationSystemID(stationID) {
  const station = worldData.getStationByID(stationID) || worldData.getStructureByID(stationID);
  return station ? Number(station.solarSystemID) || 0 : 0;
}

function addCounts(target, counts) {
  for (const [typeID, units] of Object.entries(counts || {})) {
    target[typeID] = (Number(target[typeID]) || 0) + (Number(units) || 0);
  }
  return target;
}

function ensureRouteTask(operation, bot, destinationSystemID, routeOptions = {}) {
  const tasks = getTasks();
  const existing = typeof tasks.findActiveRouteTask === "function"
    ? tasks.findActiveRouteTask(bot.characterID)
    : tasks.listTasks({ limit: 100 }).find((task) =>
      task.kind === "playerbot.space.route" &&
      ["queued", "leased"].includes(task.status) &&
      Number(task.resourceOwnerCharacterID) === Number(bot.characterID),
    );
  if (existing) {
    if (Number(existing.payload && existing.payload.destinationSystemID) !== Number(destinationSystemID)) {
      return { error: `${bot.characterName} already has another route (${existing.taskID}); cancel it before continuing.` };
    }
    return { task: existing, risk: existing.payload && existing.payload.routeRisk || null };
  }
  if (operation.routeTaskID) {
    const previous = tasks.getTask(operation.routeTaskID);
    if (previous && previous.status === "failed" &&
        Number(previous.payload && previous.payload.destinationSystemID) === Number(destinationSystemID)) {
      return { error: `Route ${previous.taskID} failed: ${String(previous.lastError || "no details").slice(0, 200)}.` };
    }
  }
  const preview = getSpace().previewSystemRoute(bot, destinationSystemID);
  if (!preview.success) return { error: preview.message || "No stargate route is available." };
  const queued = tasks.enqueueTask({
    kind: "playerbot.space.route",
    capability: "navigation",
    resourceOwnerCharacterID: Number(bot.characterID),
    requestedBy: "system",
    dedupeKey: `playerbot.space.route:${Number(bot.characterID)}:${destinationSystemID}`,
    payload: {
      destinationSystemID: Number(destinationSystemID),
      plannedSystemIDs: preview.systemIDs,
      plannedHopCount: preview.hops,
      routeRisk: preview.risk,
      operationID: operation.operationID,
    },
  }, routeOptions && routeOptions.flush === false ? { flush: false } : undefined);
  operation.routeRisk = preview.risk;
  return { task: queued.task, created: queued.created !== false, hops: preview.hops, risk: preview.risk };
}

function clearRouteTask(operation, options = {}) {
  if (!operation || !operation.routeTaskID) return;
  const tasks = getTasks();
  const task = tasks.getTask(operation.routeTaskID);
  if (task && ["queued", "leased"].includes(task.status)) {
    tasks.cancelTask(task.taskID, options && options.flush === false ? { flush: false } : undefined);
  }
  operation.routeTaskID = null;
}

function travelToSystem(operation, bot, destinationSystemID, store = OPERATION_STORE) {
  const destinationID = normalizePositiveInteger(destinationSystemID);
  const currentSystemID = normalizePositiveInteger((getCharacterRecord(bot.characterID) || {}).solarSystemID);
  if (!destinationID || !worldData.getSolarSystemByID(destinationID)) {
    return store.block(operation, "blocked", `Destination system ${destinationID || "unknown"} does not exist.`);
  }
  if (currentSystemID === destinationID) return null;
  const useAsyncStore = Boolean(store && typeof store.saveAsync === "function" && typeof store.blockAsync === "function");
  const route = ensureRouteTask(operation, bot, destinationID, useAsyncStore ? { flush: false } : undefined);
  if (route.error) return useAsyncStore ? store.blockAsync(operation, "blocked", route.error) : store.block(operation, "blocked", route.error);
  const routeBoundChanged = String(operation.routeTaskID ?? "").trim().toUpperCase() !== String(route.task.taskID ?? "").trim().toUpperCase();
  if (routeBoundChanged) {
    operation.routeTaskID = route.task.taskID;
    record(operation, `Route ${route.task.taskID} to system ${destinationID} (${route.hops} jumps); risk ${route.risk.lowsecSystemIDs.length} low-sec and ${route.risk.nullsecSystemIDs.length} null-sec systems.`);
    if (useAsyncStore) store.saveAsync(operation);
    else store.save(operation);
  } else if (useAsyncStore && route.created && typeof scheduleOperationTableFlush === "function") {
    scheduleOperationTableFlush(TABLE);
  }
  const nowMs = Date.now();
  const quietArriveAtMs = Number(route.task && route.task.progress && route.task.progress.quiet && route.task.progress.quiet.arriveAtMs) || 0;
  const quietFuture = quietArriveAtMs > nowMs;
  const rawTaskTime = route.task && (route.task.updatedAt || route.task.createdAt);
  const taskTimestampMs = typeof rawTaskTime === "number"
    ? rawTaskTime
    : (rawTaskTime ? Date.parse(String(rawTaskTime)) : NaN);
  const routeTaskStale = !quietFuture && Number.isFinite(taskTimestampMs) && (nowMs - taskTimestampMs >= 60_000);
  if (route.created === true || routeBoundChanged || routeTaskStale) {
    require("./playerBotAutonomyRuntime").ensureNavigationTask(route.task.taskID).catch((error) =>
      require("../../utils/logger").warn(`[PlayerBots] Could not advance route ${route.task.taskID}: ${error.message}`));
  }
  const routeDelayMs = quietFuture
    ? Math.max(TRAVEL_DELAY_MS, Math.min(10 * 60_000, Math.trunc(quietArriveAtMs - nowMs) + 1_000))
    : (!route.created && !routeBoundChanged
      ? (operation && (
        operation.kind === "fleet-duty" ||
        operation.kind === "fleet-follow" ||
        operation.kind === "fleet-attack" ||
        operation.kind === "gang"
      ) ? 10_000 : 30_000)
      : TRAVEL_DELAY_MS);
  return { delayMs: routeDelayMs };
}

// Returns null once the bot is docked at stationID; otherwise the next step.
// `store` persists the travelling record: operations by default, or the
// industry cycle's own store when a cycle travels (e.g. a Jita buying run).
const OPERATION_STORE = Object.freeze({
  save: (entity) => saveOperation(entity),
  saveAsync: (entity) => saveOperationAsyncFlush(entity),
  saveDurable: (entity) => saveOperationDurable(entity),
  block: (entity, status, reason) => block(entity, status, reason),
  blockAsync: (entity, status, reason) => {
    prepareBlockOperation(entity, status, reason);
    saveOperationAsyncFlush(entity);
    return { done: status !== "holding", delayMs: WAIT_DELAY_MS };
  },
  blockDurable: (entity, status, reason) => blockDurable(entity, status, reason),
});

// Undock, warp and dock within one system, no player in range: the pilot
// stays docked for the hop's time and is then moved, docked, to the station.
// A player coming into range cancels it and the pilot flies.
const LOCAL_HOP_MS = 60_000;
function simulateLocalHop(operation, bot, stationID, systemID, store) {
  let simulate = false;
  try { simulate = require("./playerBotFidelityRuntime").shouldSimulate(systemID, { characterID: bot.characterID }); } catch (_) { simulate = false; }
  const persistHop = (op) => (typeof store.saveDurable === "function" ? void store.saveDurable(op).catch(() => {}) : store.save(op));
  if (!simulate) {
    if (operation.simHop) { delete operation.simHop; persistHop(operation); }
    return null;
  }
  const now = Date.now();
  const hop = operation.simHop;
  if (!hop || Number(hop.stationID) !== Number(stationID)) {
    operation.simHop = { stationID: Number(stationID), arriveAt: now + LOCAL_HOP_MS };
    record(operation, `Out of sight: travelling to ${stationID} on paper.`);
    persistHop(operation);
    return { delayMs: LOCAL_HOP_MS };
  }
  if (now < Number(hop.arriveAt)) return { delayMs: Number(hop.arriveAt) - now };
  delete operation.simHop;
  let moved = null;
  try {
    moved = require("../../space/transitions").jumpSessionToStation(getSpace().getActorSession(bot), Number(stationID));
  } catch (error) { moved = { success: false, errorMsg: error.message }; }
  persistHop(operation);
  if (moved && moved.success === false) return null; // fly it instead
  record(operation, `Arrived, docked, at ${stationID}.`);
  return { delayMs: 1_000 };
}

// The same hop for a ship already in space where no player can see it: it
// leaves space at once, docked at the station, instead of warping and docking
// for nobody. Not while warp disrupted or with drones out (they come home
// first, flown), and never when a player could see it.
function simulateLocalHopFromSpace(operation, bot, stationID, systemID, state, store) {
  if (process.env.EVEJS_PLAYER_BOTS_QUIET_FROM_SPACE === "0") return null;
  if (Number(state && state.warpScrambleStatus) > 0) return null;
  let simulate = false;
  try { simulate = require("./playerBotFidelityRuntime").shouldSimulate(systemID, { characterID: bot.characterID }); } catch (_) { simulate = false; }
  if (!simulate) return null;
  try {
    const attached = getSpace().getActorSpace(bot);
    // The quiet station jump skips acceptDocking and its Crimewatch gate.
    if (operation.kind === "combat" && operation.stage === "return" && operation.emergencyRetreat &&
        require("../security/crimewatchState").hasActiveWeaponTimer(
          bot.characterID, attached.scene.getCurrentSimTimeMs(),
        )) return null;
    if (attached && attached.scene && attached.entity &&
        require("./playerBotCombatRuntime").getControlledDrones(attached.scene, attached.entity.itemID).length > 0) return null;
  } catch (_) { return null; }
  let moved = null;
  try {
    moved = require("../../space/transitions").jumpSessionToStation(getSpace().getActorSession(bot), Number(stationID));
  } catch (error) { moved = { success: false, errorMsg: error.message }; }
  if (!moved || moved.success === false) return null; // fly it instead
  if (operation.simHop) delete operation.simHop;
  record(operation, `Out of sight: left space and docked at ${stationID}.`);
  if (typeof store.saveDurable === "function") void store.saveDurable(operation).catch(() => {});
  else store.save(operation);
  return { delayMs: Math.round(LOCAL_HOP_MS / 2) };
}

async function travelToStation(operation, bot, stationID, store = OPERATION_STORE) {
  const character = getCharacterRecord(bot.characterID) || {};
  const dockedStationID = normalizePositiveInteger(character.stationID || character.structureID);
  if (dockedStationID === Number(stationID)) return null;
  const destinationSystemID = stationSystemID(stationID);
  const currentSystemID = normalizePositiveInteger(character.solarSystemID);
  if (currentSystemID !== destinationSystemID) {
    const hasDurableStore = typeof store.saveDurable === "function";
    const route = ensureRouteTask(operation, bot, destinationSystemID, hasDurableStore ? { flush: false } : undefined);
    if (route.error) {
      return typeof store.blockDurable === "function"
        ? await store.blockDurable(operation, "blocked", route.error)
        : store.block(operation, "blocked", route.error);
    }
    const routeBoundChanged = String(operation.routeTaskID ?? "").trim().toUpperCase() !== String(route.task.taskID ?? "").trim().toUpperCase();
    let pendingRouteSave = null;
    if (routeBoundChanged) {
      operation.routeTaskID = route.task.taskID;
      const risk = route.risk;
      const riskSummary = risk
        ? `; risk ${risk.lowsecSystemIDs.length} low-sec, ${risk.nullsecSystemIDs.length} null-sec systems`
        : "; risk report unavailable";
      record(operation, `Route ${route.task.taskID} to system ${destinationSystemID}${route.hops !== undefined ? ` (${route.hops} jumps)` : ""}${riskSummary}.`);
      if (hasDurableStore) pendingRouteSave = store.saveDurable(operation);
      else store.save(operation);
    } else if (hasDurableStore && route.created) {
      pendingRouteSave = flushOperationTableDurable(TABLE);
    }
    const nowMs = Date.now();
    const quietArriveAtMs = Number(route.task && route.task.progress && route.task.progress.quiet && route.task.progress.quiet.arriveAtMs) || 0;
    const quietFuture = quietArriveAtMs > nowMs;
    const rawTaskTime = route.task && (route.task.updatedAt || route.task.createdAt);
    const taskTimestampMs = typeof rawTaskTime === "number"
      ? rawTaskTime
      : (rawTaskTime ? Date.parse(String(rawTaskTime)) : NaN);
    const routeTaskStale = !quietFuture && Number.isFinite(taskTimestampMs) && (nowMs - taskTimestampMs >= 60_000);
    const needsNavEnsure = route.created === true || routeBoundChanged || routeTaskStale;
    const pendingNav = needsNavEnsure
      ? require("./playerBotAutonomyRuntime").ensureNavigationTask(route.task.taskID)
      : null;
    if (pendingRouteSave && pendingNav) await Promise.all([pendingRouteSave, pendingNav]);
    else if (pendingRouteSave) await pendingRouteSave;
    else if (pendingNav) await pendingNav;
    const routeDelayMs = quietFuture
      ? Math.max(TRAVEL_DELAY_MS, Math.min(10 * 60_000, Math.trunc(quietArriveAtMs - nowMs) + 1_000))
      : (!route.created && !routeBoundChanged
        ? (operation && (
          operation.kind === "fleet-duty" ||
          operation.kind === "fleet-follow" ||
          operation.kind === "fleet-attack" ||
          operation.kind === "gang"
        ) ? 10_000 : 30_000)
        : TRAVEL_DELAY_MS);
    return { delayMs: routeDelayMs };
  }
  if (operation && operation.routeTaskID) {
    clearRouteTask(operation, { flush: false });
  }
  try {
    const tasks = getTasks();
    if (tasks && typeof tasks.cancelTask === "function") {
      if (typeof tasks.findActiveRouteTask === "function") {
        for (let guard = 0; guard < 4; guard += 1) {
          const stale = tasks.findActiveRouteTask(bot.characterID);
          if (!stale || !["queued", "leased"].includes(stale.status)) break;
          if (Number(stale.payload && stale.payload.destinationSystemID) === currentSystemID) break;
          tasks.cancelTask(stale.taskID, { flush: false });
        }
      } else if (typeof tasks.listTasks === "function") {
        for (const task of tasks.listTasks({ limit: 100 }) || []) {
          if (
            task &&
            task.kind === "playerbot.space.route" &&
            ["queued", "leased"].includes(task.status) &&
            Number(task.resourceOwnerCharacterID) === Number(bot.characterID) &&
            Number(task.payload && task.payload.destinationSystemID) !== currentSystemID
          ) {
            tasks.cancelTask(task.taskID, { flush: false });
          }
        }
      }
    }
  } catch (_) { /* task store unavailable in minimal mocks */ }
  const space = getSpace();
  if (dockedStationID) {
    // Out of sight the hop to a station in the same system is done on paper.
    const simulated = simulateLocalHop(operation, bot, stationID, currentSystemID, store);
    if (simulated) return simulated;
    // A bot fleet commander (a hauler and its escort, say) waits for its pilots.
    if (fleetCommanderShouldWait(bot.characterID, "undock")) return { delayMs: TRAVEL_DELAY_MS };
    const result = space.undock(bot, { allowOverCapacityDeparture: true });
    if (!result.success) return result.capacityQueued
      ? { delayMs: TRAVEL_DELAY_MS, capacityQueued: true, capacityReason: result.message }
      : (typeof store.blockDurable === "function"
          ? await store.blockDurable(operation, "blocked", result.message)
          : store.block(operation, "blocked", result.message));
    record(operation, `Undocking from ${dockedStationID} toward ${stationID}.`);
    if (typeof store.saveDurable === "function") await store.saveDurable(operation);
    else store.save(operation);
    return { delayMs: TRAVEL_DELAY_MS };
  }
  const state = space.getSpaceState(bot);
  if (!state.inSpace || state.busy) return { delayMs: TRAVEL_DELAY_MS };
  if (!operation.incomingThreat && !operation.threatRetreat) {
    const left = simulateLocalHopFromSpace(operation, bot, stationID, currentSystemID, state, store);
    if (left) return left;
  }
  if ((operation.incomingThreat || operation.threatRetreat) && Number(state.warpScrambleStatus) > 0) {
    if (!operation.escapeBlockedByTackle) {
      operation.escapeBlockedByTackle = true;
      record(operation, "Evacuation is blocked by active warp disruption; awaiting clearance while the rescue request remains active.");
      if (typeof store.saveDurable === "function") await store.saveDurable(operation);
      else store.save(operation);
    }
    return { delayMs: 1000, escapeBlocked: true };
  }
  let pendingTackleClearSave = null;
  if (operation.escapeBlockedByTackle) {
    delete operation.escapeBlockedByTackle;
    record(operation, "Warp disruption cleared; retrying the existing evacuation route.");
    if (typeof store.saveDurable === "function") pendingTackleClearSave = store.saveDurable(operation);
    else store.save(operation);
  }
  const distance = state.distanceTo(stationID);
  if (distance === null) {
    if (pendingTackleClearSave) await pendingTackleClearSave;
    return typeof store.blockDurable === "function"
      ? await store.blockDurable(operation, "blocked", `Station ${stationID} is not in the local scene.`)
      : store.block(operation, "blocked", `Station ${stationID} is not in the local scene.`);
  }
  const wouldWarp = distance > DOCK_WARP_RANGE_METERS;
  // Combat and mining have their own handlers even when reactivation left
  // a generic threatRetreat on the record. Only their return stage evacuates.
  const retreat = (operation.threatRetreat && operation.kind !== "combat" && operation.kind !== "mine") ||
    (operation.stage === "return" && (
      (operation.kind === "combat" && operation.emergencyRetreat) ||
      (operation.kind === "mine" && operation.incomingThreat?.action === "retreat")
    ));
  const evacuation = retreat && space.retreatStationAction?.(bot, stationID, wouldWarp);
  if (evacuation === "wait") {
    if (pendingTackleClearSave) await pendingTackleClearSave;
    return { delayMs: TRAVEL_DELAY_MS };
  }
  if (wouldWarp && evacuation !== "dock") {
    const result = space.warp(bot, stationID);
    if (!result.success && (operation.incomingThreat || operation.threatRetreat) && /WARP_SCRAMBLED/i.test(String(result.message))) {
      if (pendingTackleClearSave) await pendingTackleClearSave;
      return { delayMs: 1000, escapeBlocked: true };
    }
    if (!result.success) {
      if (pendingTackleClearSave) await pendingTackleClearSave;
      return typeof store.blockDurable === "function"
        ? await store.blockDurable(operation, "blocked", result.message)
        : store.block(operation, "blocked", result.message);
    }
    if (pendingTackleClearSave) await pendingTackleClearSave;
    return { delayMs: TRAVEL_DELAY_MS };
  }
  const result = space.dock(bot, stationID);
  if (!result.success) {
    if (pendingTackleClearSave) await pendingTackleClearSave;
    const dockErr = `${result.errorMsg || ""} ${result.message || ""}`;
    if (/SHIP_TOO_LARGE_FOR_STRUCTURE|SHIP_EXCLUDED_FROM_STRUCTURE/i.test(dockErr)) {
      const rerouted = await rerouteUndockableStation(
        operation,
        bot,
        stationID,
        result.errorMsg || "SHIP_TOO_LARGE_FOR_STRUCTURE",
        store,
      );
      if (rerouted) return rerouted;
    }
    return typeof store.blockDurable === "function"
      ? await store.blockDurable(operation, "blocked", result.message)
      : store.block(operation, "blocked", result.message);
  }
  if (pendingTackleClearSave) await pendingTackleClearSave;
  return { delayMs: STEP_DELAY_MS * 2 };
}

// Nearest high-sec system (by stargate hops) with an asteroid belt and a
// station to dock at; the bot's current system counts as zero hops.
function findNearestMiningStation(fromSystemID, minSecurity = 0.45, maxHops = 15, excludedSystemIDs = []) {
  const start = normalizePositiveInteger(fromSystemID);
  if (!start) return null;
  const excluded = new Set((Array.isArray(excludedSystemIDs) ? excludedSystemIDs : [])
    .map((systemID) => normalizePositiveInteger(systemID)).filter(Boolean));
  const visited = new Set([start]);
  let frontier = [start];
  for (let hops = 0; hops <= maxHops && frontier.length; hops += 1) {
    const candidates = [];
    for (const systemID of frontier) {
      if (excluded.has(systemID)) continue;
      const system = worldData.getSolarSystemByID(systemID);
      if (!system || Number(system.security) < minSecurity) continue;
      if (!(worldData.getAsteroidBeltsForSystem(systemID) || []).length) continue;
      const stations = (worldData.getStationsForSystem(systemID) || [])
        .map((station) => Number(station.stationID))
        .filter(Boolean)
        .sort((left, right) => left - right);
      if (stations.length) candidates.push({ systemID, stationID: stations[0], hops });
    }
    if (candidates.length) return candidates.sort((left, right) => left.systemID - right.systemID)[0];
    const next = [];
    for (const systemID of frontier) {
      for (const gate of worldData.getStargatesForSystem(systemID) || []) {
        const destination = worldData.getStargateByID(gate.destinationID);
        const nextSystemID = normalizePositiveInteger(gate.destinationSolarSystemID) ||
          normalizePositiveInteger(destination && destination.solarSystemID);
        const nextSystem = nextSystemID && worldData.getSolarSystemByID(nextSystemID);
        // Never path through low-sec to reach a mining spot.
        if (!nextSystem || visited.has(nextSystemID) || excluded.has(nextSystemID) || Number(nextSystem.security) < minSecurity) continue;
        visited.add(nextSystemID);
        next.push(nextSystemID);
      }
    }
    frontier = next;
  }
  return null;
}

// The nearest system with asteroid belts at or above minSecurity, within
// maxHops gates (never pathing below minSecurity): { systemID, hops } or null.
// Miners based at a structure headquarters work these belts and dock at home.
function findNearestBeltSystem(fromSystemID, minSecurity = 0.45, maxHops = 5, excludedSystemIDs = []) {
  const start = normalizePositiveInteger(fromSystemID);
  if (!start) return null;
  const excluded = new Set((Array.isArray(excludedSystemIDs) ? excludedSystemIDs : [])
    .map((systemID) => normalizePositiveInteger(systemID)).filter(Boolean));
  const visited = new Set([start]);
  let frontier = [start];
  for (let hops = 0; hops <= maxHops && frontier.length; hops += 1) {
    const found = frontier.filter((systemID) => !excluded.has(systemID) &&
      Number((worldData.getSolarSystemByID(systemID) || {}).security) >= minSecurity &&
      (worldData.getAsteroidBeltsForSystem(systemID) || []).length > 0).sort((left, right) => left - right);
    if (found.length) return { systemID: found[0], hops };
    const next = [];
    for (const systemID of frontier) {
      for (const gate of worldData.getStargatesForSystem(systemID) || []) {
        const destination = worldData.getStargateByID(gate.destinationID);
        const nextSystemID = normalizePositiveInteger(gate.destinationSolarSystemID) ||
          normalizePositiveInteger(destination && destination.solarSystemID);
        const nextSystem = nextSystemID && worldData.getSolarSystemByID(nextSystemID);
        if (!nextSystem || visited.has(nextSystemID) || Number(nextSystem.security) < minSecurity) continue;
        visited.add(nextSystemID);
        next.push(nextSystemID);
      }
    }
    frontier = next;
  }
  return null;
}

// The system a mining operation's belts are in: its own when the base is a
// headquarters without belts (homeMiningPlan), else the base's system.
function miningSystemOf(operation) {
  return normalizePositiveInteger(operation && operation.miningSystemID) ||
    stationSystemID(operation && operation.homeStationID);
}

// The system of the trip under way (a moon field is always at the base).
function miningTripSystemOf(operation) {
  return normalizePositiveInteger(operation && operation.tripSystemID) || miningSystemOf(operation);
}

// A miner working from its headquarters falls back home, never to a far
// repair station that would then become its mining base.
function minerEvacuationStation(operation, bot) {
  if (normalizePositiveInteger(operation && operation.miningSystemID) && normalizePositiveInteger(operation.homeStationID)) {
    return normalizePositiveInteger(operation.homeStationID);
  }
  return findThreatEvacuationStation(bot);
}

// Rough time one gate jump takes, each way, on a simulated trip to belts
// outside the base system.
const MINING_JUMP_TRAVEL_MS = 50_000;
// Empty returns in a row (rats, no escort, unsafe belts) before the job ends
// and the director finds other work (Luna, 2026-12-08).
const MAX_EMPTY_MINING_RETURNS = 3;

// ---------------------------------------------------------------- hauling

function findHaulStacks(operation, bot) {
  const inventory = getInventory();
  if (operation.itemID) {
    return inventory.listHangar(bot, operation.fromStationID).filter((item) => Number(item.itemID) === Number(operation.itemID));
  }
  return inventory.listHangar(bot, operation.fromStationID, operation.typeID);
}

async function advanceHaul(operation, bot) {
  const inventory = getInventory();
  if (operation.stage === "to-source") {
    const step = await travelToStation(operation, bot, operation.fromStationID);
    if (step) return step;
    operation.stage = "load";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (operation.stage === "load") {
    const remaining = operation.quantity ? operation.quantity - operation.moved : Infinity;
    let loaded = 0;
    for (const stack of findHaulStacks(operation, bot)) {
      if (remaining - loaded <= 0) break;
      const result = inventory.loadToCargo(bot, stack.itemID, Number.isFinite(remaining) ? remaining - loaded : null);
      loaded += Number(result.moved) || 0;
      if (!result.success) break;
    }
    if (!loaded && !inventory.listCargo(bot).length) {
      if (operation.moved > 0) return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Hauling complete: moved ${operation.moved} units to ${operation.toStationID}.`);
      return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `There is nothing to load at ${operation.fromStationID}, or it does not fit in the hold.`);
    }
    operation.trips += 1;
    operation.stage = "to-destination";
    record(operation, `Trip ${operation.trips}: loaded ${loaded} units at ${operation.fromStationID}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "to-destination") {
    const step = await travelToStation(operation, bot, operation.toStationID);
    if (step) return step;
    operation.stage = "unload";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (operation.stage === "unload") {
    const result = inventory.unloadCargo(bot);
    const units = Object.values(result.unloaded).reduce((total, value) => total + Number(value || 0), 0);
    operation.moved += units;
    addCounts(operation.delivered, result.unloaded);
    record(operation, `Unloaded ${units} units at ${operation.toStationID}.`);
    const remaining = operation.quantity ? operation.quantity - operation.moved : null;
    // The source hangar can be read from anywhere; skip the empty trip back.
    if ((remaining !== null && remaining <= 0) || operation.trips >= MAX_TRIPS ||
        !findHaulStacks(operation, bot).length) {
      return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Hauling complete: moved ${operation.moved} units in ${operation.trips} trip(s).`);
    }
    operation.stage = "to-source";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `Unknown hauling stage ${operation.stage}.`);
}

// ---------------------------------------------------------------- mining

function getMiningModules(bot) {
  const session = getSpace().getActorSession(bot);
  const shipID = Number(session.shipID) || 0;
  const itemStore = require("../inventory/itemStore");
  const miningDogma = require("../mining/miningDogma");
  return listItemsAtLocation(itemStore, bot.characterID, shipID)
    .filter((item) => Number(item.flagID) >= 27 && Number(item.flagID) <= 34 &&
      miningDogma.isMiningEffectRecord(null, item));
}

// Fleet command hulls (Orca, Rorqual) carry a fleet hangar and lead fleets.
function isMiningCommandShip(bot) {
  const typeID = Number((getCharacterRecord(bot.characterID) || {}).shipTypeID) || 0;
  if (!typeID) return false;
  return (Number(require("../fitting/liveFittingState").getTypeAttributeValue(typeID, "fleetHangarCapacity")) || 0) > 0;
}

function oreInCargo(bot) {
  const counts = {};
  const registry = require("../inventory/itemTypeRegistry");
  for (const item of getInventory().listCargo(bot)) {
    const type = registry.resolveItemByTypeID(Number(item.typeID));
    if (Number(type && type.categoryID) !== 25) continue;
    counts[String(item.typeID)] = (counts[String(item.typeID)] || 0) + getInventory().unitsOf(item);
  }
  return counts;
}

// Offline simulation (playerBotFidelityRuntime): where no real player can see
// the belt, the trip is resolved docked and rejoins the pipeline at "unload".
function oreVolume(typeID) {
  const type = require("../inventory/itemTypeRegistry").resolveItemByTypeID(Number(typeID));
  return Number(type && type.volume) || 0;
}

function observeLiveMiningTrip(bot, delivered, elapsedMs, systemID = 0) {
  try { if (systemID) require("./playerBotSimJobRuntime").observeLive("mining", systemID, { seconds: elapsedMs / 1000 }); } catch (_) { /* learning only */ }
  try {
    const m3 = Object.entries(delivered).reduce((sum, [typeID, units]) => sum + oreVolume(typeID) * Number(units), 0);
    const fidelity = require("./playerBotFidelityRuntime");
    fidelity.observeLiveMiningTrip({ m3, seconds: elapsedMs / 1000, estimatedRate: fidelity.estimateMiningRate(getMiningModules(bot)) });
  } catch (_) { /* calibration is best effort */ }
}

function startSimulatedMiningTrip(operation, bot, belt, moonField = null) {
  const fidelity = require("./playerBotFidelityRuntime");
  const systemID = moonField ? stationSystemID(operation.homeStationID) : miningSystemOf(operation);
  const homeSystemID = stationSystemID(operation.homeStationID);
  if (!fidelity.shouldSimulate(systemID, { characterID: bot.characterID })) return null;
  if (homeSystemID !== systemID && !fidelity.shouldSimulate(homeSystemID, { characterID: bot.characterID })) return null;
  const character = getCharacterRecord(bot.characterID) || {};
  if (Number(character.stationID || character.structureID) !== Number(operation.homeStationID)) return null;
  const plan = fidelity.planMiningTrip({
    ores: moonField ? moonField.ores : fidelity.oreCandidates(systemID),
    capacityM3: getInventory().getCargoCapacity(bot).free,
    rawRateM3s: fidelity.estimateMiningRate(getMiningModules(bot)),
    maxTripMs: operation.maxTripMs,
  });
  if (!plan) return null;
  const now = Date.now();
  operation.beltID = Number(belt.itemID);
  operation.tripSystemID = systemID;
  let lost = false;
  try { lost = require("./playerBotSimJobRuntime").plan("mining", systemID).lost; } catch (_) { lost = false; }
  const travelMs = systemID === homeSystemID ? 0 : 2 * MINING_JUMP_TRAVEL_MS * Math.max(1, Number(operation.miningJumps) || 1);
  operation.simTrip = { startedAt: now, endsAt: now + plan.durationMs + travelMs, ore: plan.ore, shipID: Number(character.shipID) || 0, lost };
  operation.stage = "sim-mining";
  if (moonField) { try { require("./playerBotMoonMiningRuntime").notePaperTrip(moonField.extractionID, plan.m3); } catch (_) { /* tally only */ } }
  record(operation, `Trip ${operation.trips + 1} to ${moonField ? `the moon ore field at refinery ${moonField.structureID}` : `asteroid belt ${operation.beltID}`} is simulated (no player nearby): about ${Math.round(plan.m3)} m³ over ${Math.round(plan.durationMs / 60_000)} min.`);
  if (typeof saveOperationDurable === "function") void saveOperationDurable(operation).catch(() => {});
  else saveOperation(operation);
  return { delayMs: Math.min(plan.durationMs, 60_000) };
}

// A pilot simulated at a work site (a belt, an anomaly) when a player
// arrives is put in space there, spread 8-30 km around it, instead of
// undocking a minute behind the player. Docked pilots only; false when the
// move is refused (the caller then flies it the normal way).
// EVEJS_PLAYER_BOTS_APPEAR_AT_SITE=0 turns it off.
function appearAtWorkSite(bot, systemID, siteID) {
  if (String(process.env.EVEJS_PLAYER_BOTS_APPEAR_AT_SITE || "1").trim() === "0") return false;
  const id = normalizePositiveInteger(siteID);
  if (!id || !systemID) return false;
  const character = getCharacterRecord(bot.characterID) || {};
  if (!normalizePositiveInteger(character.stationID || character.structureID)) return false;
  let site = null;
  try {
    site = worldData.getAsteroidBeltByID(id) ||
      (typeof worldData.getStargateByID === "function" ? worldData.getStargateByID(id) : null) ||
      (worldData.getCelestialsForSystem(systemID) || []).find((row) => Number(row.itemID) === id);
  } catch (_) { site = null; }
  const at = site && (site.position || (Number.isFinite(Number(site.x)) ? { x: Number(site.x), y: Number(site.y), z: Number(site.z) } : null));
  if (!at) return false;
  const angle = Math.random() * Math.PI * 2;
  const offset = 8_000 + Math.random() * 22_000;
  const direction = { x: Math.cos(angle), y: (Math.random() - 0.5) * 0.2, z: Math.sin(angle) };
  const spawnState = {
    anchorType: "asteroidBelt",
    anchorID: id,
    anchorName: String(site.itemName || site.name || `Belt ${id}`),
    position: { x: Number(at.x) + direction.x * offset, y: Number(at.y) + direction.y * offset, z: Number(at.z) + direction.z * offset },
    direction,
  };
  try {
    const moved = require("../../space/transitions").jumpSessionToSolarSystem(getSpace().getActorSession(bot), Number(systemID), { spawnStateOverride: spawnState, countsTowardJumpGoal: false });
    return Boolean(moved && moved.success !== false);
  } catch (_) {
    return false;
  }
}

async function finishSimulatedMiningTrip(operation, bot) {
  const fidelity = require("./playerBotFidelityRuntime");
  const sim = operation.simTrip;
  const now = Date.now();
  const systemID = miningTripSystemOf(operation);
  const promoted = !fidelity.shouldSimulate(systemID, { characterID: bot.characterID });
  if (sim && now < Number(sim.endsAt) && !promoted) {
    return { delayMs: Math.min(Number(sim.endsAt) - now, 60_000) };
  }
  delete operation.simTrip;
  const jobs = require("./playerBotSimJobRuntime");
  if (sim && sim.lost && !promoted) {
    jobs.noteSimulated("mining", systemID, { lost: true, durationMs: Number(sim.endsAt) - Number(sim.startedAt) });
    try { await jobs.paperLoss(bot, { systemID, reason: "mining" }); } catch (_) {}
    operation.stage = "undock";
    record(operation, "Lost the ship while mining (simulated); the replacement is in the hangar. Starting a new trip.");
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (sim) jobs.noteSimulated("mining", systemID, { durationMs: Number(sim.endsAt) - Number(sim.startedAt) });
  const span = Math.max(1, Number(sim && sim.endsAt) - Number(sim && sim.startedAt));
  const ore = sim ? fidelity.portion(sim.ore, (now - Number(sim.startedAt)) / span) : {};
  const character = getCharacterRecord(bot.characterID) || {};
  const shipID = Number(character.shipID) || 0;
  if (!Object.keys(ore).length || !shipID || shipID !== Number(sim.shipID)) {
    operation.stage = "undock";
    record(operation, promoted ? "A player came nearby; the next mining trip is flown live." : "Simulated trip ended without ore; starting a new trip.");
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  const itemStore = require("../inventory/itemStore");
  const hasOreHold = (Number(require("../fitting/liveFittingState")
    .getTypeAttributeValue(Number(character.shipTypeID), "generalMiningHoldCapacity", "specialOreHoldCapacity")) || 0) > 0;
  const flagID = hasOreHold ? 134 : getInventory().FLAG_CARGO;
  const grants = Object.entries(ore).map(([typeID, quantity]) => ({ itemType: Number(typeID), quantity }));
  const granted = itemStore.grantItemsToCharacterLocation(bot.characterID, shipID, flagID, grants);
  if (!granted || granted.success === false) {
    operation.stage = "undock";
    record(operation, `Simulated trip could not deliver ore (${granted && granted.errorMsg || "unknown"}); starting a new trip.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  operation.simulatedTrip = true;
  // A player came near mid-trip: the pilot carries on in space from where the
  // simulation was, hold part-full, instead of starting over docked.
  if (promoted && now < Number(sim.endsAt)) {
    operation.tripStartedAt = Number(sim.startedAt) || now;
    // Where the simulation says it is: on the belt, already mining.
    if (appearAtWorkSite(bot, systemID, operation.beltID)) {
      operation.stage = "mining";
      record(operation, `A player came nearby mid-trip; on belt ${operation.beltID} with ore ${JSON.stringify(ore)} already in the hold, mining on.`);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    operation.stage = "undock";
    record(operation, `A player came nearby mid-trip; undocking with ore ${JSON.stringify(ore)} already in the hold to finish the trip live.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  operation.stage = "unload";
  record(operation, `Simulated trip returned ore ${JSON.stringify(ore)}${promoted ? " (cut short: a player came nearby)" : ""}.`);
  await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  return { delayMs: STEP_DELAY_MS };
}

function pickBelt(operation, now = Date.now()) {
  const belts = worldData.getAsteroidBeltsForSystem(miningSystemOf(operation)) || [];
  if (!belts.length) return null;
  const danger = operation.dangerousBelts || {};
  const safe = belts.filter((belt) => now - Number(danger[String(belt.itemID)] || 0) > BELT_DANGER_MS);
  return safe.length ? safe[operation.trips % safe.length] : null;
}

function shouldWithdrawMinerWithoutEscort(state) {
  return Number(state && state.warpScrambleStatus) > 0 ||
    Number(state && state.hullDamage) > 0 || Number(state && state.armorDamage) > 0 ||
    Number(state && state.shield) <= 0.3;
}

// After a fight the miner stays on grid until its combat drones have flown
// home (bounded wait), instead of resuming at once and stranding them when
// the ship next warps. Returns true when there is nothing left to wait for.
async function recallCombatDronesAndWait(operation, bot, defense) {
  const recalled = defense.recallCombatDrones(bot);
  if (!recalled) { delete operation.droneRecallWaitStartedAtMs; return true; }
  const now = Date.now();
  if (!operation.droneRecallWaitStartedAtMs) operation.droneRecallWaitStartedAtMs = now;
  let stillOut = recalled;
  try {
    const attached = getSpace().getActorSpace(bot);
    stillOut = require("./playerBotCombatRuntime").getControlledCombatDrones(attached.scene, attached.entity.itemID).length;
  } catch (_) { stillOut = recalled; }
  if (!stillOut) { delete operation.droneRecallWaitStartedAtMs; return true; }
  if (!defense.shouldWaitForDroneRecall(operation.droneRecallWaitStartedAtMs, now, stillOut)) {
    delete operation.droneRecallWaitStartedAtMs;
    record(operation, `${stillOut} combat drone(s) still out after the recall window; resuming without them.`);
    return true;
  }
  return false;
}

// Escort-wait state is per trip: leaving the belt for any safety return must
// clear it, or a stale start time makes the next trip's escort response
// window expire instantly (or never, when the start time was lost).
function clearMiningEscortWait(operation) {
  operation.miningEscortWaiting = false;
  operation.miningEscortWaitStartedAtMs = 0;
  operation.miningEscortWaitLoggedAtMs = 0;
}

function clearMiningSceneReadFailure(operation) {
  const hadFailure = Number(operation.miningSceneReadFailureSinceMs) > 0 ||
    Boolean(operation.miningSceneReadFailureThreatKey);
  operation.miningSceneReadFailureSinceMs = 0;
  operation.miningSceneReadFailureThreatKey = "";
  return hadFailure;
}

// One scene read for both hostile-alert branches of advanceMining. A throw
// anywhere in the lookup (actor space or entity lookup) is a failed read:
// attached/attacker are discarded so no partial result can be mistaken for
// a clean one, and sceneRead stays false.
function readMiningThreatScene(space, bot, threatID) {
  let attached = null;
  let attacker = null;
  let sceneRead = false;
  try {
    attached = space.getActorSpace(bot);
    attacker = attached && attached.scene && attached.scene.getEntityByID(threatID);
    sceneRead = Boolean(attached && attached.scene);
  } catch (_) {
    attached = null;
    attacker = null;
  }
  return { attached, attacker, sceneRead };
}

// A failed scene lookup is not proof the attacker left: keep the threat and
// stay quiet (lasers stopped) until a clean read confirms the grid. The
// first failure for a threat is a short safe pause; if the scene stays
// unreadable past MINING_SCENE_READ_FAILURE_ESCALATE_MS the miner converts
// the alert to the existing emergency retreat (stage "return") instead of
// holding forever on a missing scene -- which would otherwise bypass the
// escort response timeout entirely. A successful read, or a new threat
// (different attacker/received stamp), resets the streak. A docked ship is
// safe either way and keeps the old clearance path. This never touches the
// interruption mailbox, and every return is a short step, so player
// instructions queued between polls are still drained by advanceOperation.
async function handleMiningSceneReadFailure(operation, bot, space, threat, sceneRead) {
  const now = Date.now();
  const dockedRecord = getCharacterRecord(bot.characterID) || {};
  const docked = Number(dockedRecord.stationID || dockedRecord.structureID) > 0;
  if (sceneRead || docked) {
    if (clearMiningSceneReadFailure(operation)) {
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    }
    return null;
  }
  space.stopMining(bot);
  const threatKey = `${Number(threat.attackerEntityID) || 0}:${Number(threat.receivedAtMs) || 0}`;
  let failureSinceMs = Number(operation.miningSceneReadFailureSinceMs) || 0;
  if (operation.miningSceneReadFailureThreatKey !== threatKey || !(failureSinceMs > 0) || failureSinceMs > now) {
    failureSinceMs = now;
    operation.miningSceneReadFailureThreatKey = threatKey;
    operation.miningSceneReadFailureSinceMs = failureSinceMs;
    record(operation, "The mining scene could not be read; lasers stopped and the hostile alert is kept until a clean read confirms the grid. Retrying shortly.");
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: 2_000 };
  }
  if (now - failureSinceMs < MINING_SCENE_READ_FAILURE_ESCALATE_MS) {
    return { delayMs: 2_000 };
  }
  clearMiningSceneReadFailure(operation);
  operation.incomingThreat.action = "retreat";
  operation.threatReturnStationID = minerEvacuationStation(operation, bot);
  operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: now };
  clearMiningEscortWait(operation);
  operation.stage = "return";
  record(operation, `The mining scene has been unreadable for ${Math.round((now - failureSinceMs) / 1_000)}s; lasers stopped and the miner is withdrawing instead of holding on an unknown grid.`);
  await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  return { delayMs: STEP_DELAY_MS };
}

function clearMiningRetreatFailure(operation) {
  operation.retreatRetryAtMs = 0;
  operation.retreatTravelAttempts = 0;
  operation.retreatFailureReason = "";
}

// An emergency mining retreat whose travel step failed (warp blocked by
// tackle, or a terminal travel block) must not end the operation on a
// hostile grid. Keep the threat/help latch and the belt danger marker,
// retain why travel failed, and retry on a bounded backoff (1s doubling to
// a 30s cap, like the generic threat-retreat retry) until the ship gets
// away. Returns the bounded retry delay.
function noteMiningRetreatTravelFailure(operation, bot, step, space) {
  const reason = String((step && step.escapeBlocked === true
    ? "Evacuation warp is blocked by warp disruption; retrying the existing evacuation route."
    : operation.lastError || (step && (step.message || step.capacityReason)) ||
      "Emergency retreat travel failed.")).slice(0, 300);
  if (operation.status === "blocked" || operation.status === "review") operation.status = "active";
  operation.retreatFailureReason = reason;
  const attempts = (Number(operation.retreatTravelAttempts) || 0) + 1;
  operation.retreatTravelAttempts = attempts;
  const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(attempts - 1, 5));
  operation.retreatRetryAtMs = Date.now() + delayMs;
  operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: Date.now() };
  clearMiningEscortWait(operation);
  record(operation, `Emergency retreat travel failed (${reason}); keeping the hostile alert and help request, lasers stopped, retrying the evacuation in ${Math.round(delayMs / 1_000)}s (attempt ${attempts}).`);
  try {
    const defense = require("./playerBotMinerDefenseRuntime");
    const threat = operation.incomingThreat || {};
    if (typeof defense.callForHelp === "function" && Number(threat.attackerEntityID) > 0) {
      const attached = space.getActorSpace(bot);
      const attacker = attached && attached.scene && attached.scene.getEntityByID(threat.attackerEntityID);
      if (attacker) defense.callForHelp(bot, attacker, attached.scene, operation);
    }
  } catch (_) { /* retaining the threat record keeps the rescue request alive */ }
  return delayMs;
}

async function advanceMining(operation, bot) {
  if (operation.stage === "corp-deposit") return require("./playerBotCorpDepositRuntime").advance(operation, bot, corpDepositKit());
  if (Number(operation.miningThreatPolicyVersion) !== 2) {
    // Previous builds marked whole belts dangerous from nearby NPC presence or
    // any persisted armor damage. Neither proves that the miner is under fire.
    operation.dangerousBelts = {};
    operation.miningThreatPolicyVersion = 2;
    record(operation, "Updated mining safety state; clearing legacy belt alarms that were not tied to a destroyed escort.");
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (operation.trips > 0 && !Object.values(operation.oreMined || {}).some(units => units > 0)) {
    operation.trips = 0;
    if (["next", "refine", "sell", "load-output", "corp-share"].includes(operation.stage)) {
      operation.stage = "to-home";
    }
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (operation.optimizeMarketDestination === undefined) operation.optimizeMarketDestination = true;
  if (operation.marketStationID === undefined ||
      require("./playerBotEconomyRuntime").isJitaStation(operation.marketStationID)) {
    operation.marketStationID = hubStationFor(bot);
  }
  const space = getSpace();
  const inventory = getInventory();
  if (operation.incomingThreat && Number(operation.incomingThreat.attackerEntityID) > 0) {
    const threat = operation.incomingThreat;
    const threatID = Number(threat.attackerEntityID);
    const now = Date.now();
    if (threat.action === "retreat") {
      space.stopMining(bot);
      if (operation.stage !== "return") {
        operation.stage = "return";
        clearMiningEscortWait(operation);
        operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: now };
        record(operation, `Hostile ${threat.attackerName || `pilot ${threat.attackerCharacterID || threatID}`} attacked the miner without a qualified escort able to respond; lasers stopped and the ship is withdrawing.`);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: STEP_DELAY_MS };
      }
    } else if (threat.action === "defend") {
      const defense = require("./playerBotMinerDefenseRuntime");
      const read = readMiningThreatScene(space, bot, threatID);
      const failedReadStep = await handleMiningSceneReadFailure(operation, bot, space, threat, read.sceneRead);
      if (failedReadStep) return failedReadStep;
      const attached = read.attached;
      const attacker = read.attacker;
      if (!attached || !attacker || attacker.destructionState === "destroying" || attacker.destroying === true) {
        const prevRecallWait = operation.droneRecallWaitStartedAtMs;
        if (!(await recallCombatDronesAndWait(operation, bot, defense))) {
          if (operation.droneRecallWaitStartedAtMs !== prevRecallWait) {
            await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          }
          return { delayMs: 2_000 };
        }
        delete operation._minerDefendZeroOffenseTicks;
        delete operation.incomingThreat;
        record(operation, "The attacker is gone; combat drones recalled and the miner goes back to its ore.");
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: 3_000 };
      }
      const fleeAt = typeof defense.fleeThreshold === "function"
        ? defense.fleeThreshold(bot.characterID) : defense.FLEE_TANK;
      if (defense.tankLeft(attached.entity) < fleeAt) {
        delete operation._minerDefendZeroOffenseTicks;
        operation.incomingThreat.action = "retreat";
        operation.threatReturnStationID = minerEvacuationStation(operation, bot);
        operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: now };
        clearMiningEscortWait(operation);
        operation.stage = "return";
        record(operation, "Tank below the miner's flee line; the miner pulls its drones and warps out.");
        defense.recallCombatDrones(bot);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: STEP_DELAY_MS };
      }
      space.stopMining(bot);
      delete operation.droneRecallWaitStartedAtMs;
      const eng = defense.engage(bot, threatID);
      let recallingMiningDrones = false;
      try {
        const combatRt = require("./playerBotCombatRuntime");
        if (typeof combatRt.getControlledDrones === "function" && typeof combatRt.isCombatDroneType === "function") {
          recallingMiningDrones = (combatRt.getControlledDrones(attached.scene, attached.entity.itemID) || [])
            .some((drone) => drone && !combatRt.isCombatDroneType(drone.typeID));
        }
      } catch (_) { recallingMiningDrones = false; }
      const engWeapons = Number(eng && eng.weapons) || 0;
      const engDrones = Number(eng && eng.drones) || 0;
      const engFighters = Number(eng && eng.fighters) || 0;
      const engThrottled = Boolean(eng && (eng.throttled === true || eng.refreshed === false));
      if (engWeapons > 0 || engDrones > 0 || engFighters > 0) {
        operation._minerDefendZeroOffenseTicks = 0;
      } else if (!recallingMiningDrones && !engThrottled) {
        operation._minerDefendZeroOffenseTicks = (Number(operation._minerDefendZeroOffenseTicks) || 0) + 1;
        if (operation._minerDefendZeroOffenseTicks >= 3) {
          delete operation._minerDefendZeroOffenseTicks;
          operation.incomingThreat.action = "retreat";
          operation.threatReturnStationID = minerEvacuationStation(operation, bot);
          operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: now };
          if (typeof clearMiningEscortWait === "function") clearMiningEscortWait(operation);
          operation.stage = "return";
          record(operation, "Miner could not deploy weapons or combat drones against the attacker; pulling drones and warping out.");
          defense.recallCombatDrones(bot);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
      }
      return { delayMs: 2_000 };
    } else {
      const read = readMiningThreatScene(space, bot, threatID);
      const failedReadStep = await handleMiningSceneReadFailure(operation, bot, space, threat, read.sceneRead);
      if (failedReadStep) return failedReadStep;
      const attacker = read.attacker;
      const minerEntity = read.attached && read.attached.entity;
      if (!attacker || attacker.destructionState === "destroying" || attacker.destroying === true) {
        const prevRecallWait = operation.droneRecallWaitStartedAtMs;
        if (!(await recallCombatDronesAndWait(operation, bot, require("./playerBotMinerDefenseRuntime")))) {
          if (operation.droneRecallWaitStartedAtMs !== prevRecallWait) {
            await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          }
          return { delayMs: 2_000 };
        }
        delete operation.incomingThreat;
        record(operation, "The hostile ship left the mining grid; the miner resumes its ore cycle.");
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      } else {
        space.stopMining(bot);
        const escort = require("./playerBotMiningEscortRuntime").getEscortState(operation);
        const escortOperation = escort.operation || getOperation(threat.escortCharacterID);
        if (escort.destroyed || !escort.assigned || !escortOperation ||
            !ACTIVE_STATUSES.has(escortOperation.status)) {
          operation.incomingThreat.action = "retreat";
          operation.threatReturnStationID = minerEvacuationStation(operation, bot);
          operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: now };
          clearMiningEscortWait(operation);
          operation.stage = "return";
          record(operation, `Mining escort ${escort.characterName || escort.characterID || "assigned"} cannot cover the hostile ship; lasers stopped and the miner is withdrawing.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
        // The escort fighting the attacker does not stop the attacker shooting
        // the miner: below its own flee line the miner withdraws anyway.
        const defense = require("./playerBotMinerDefenseRuntime");
        const fleeAt = typeof defense.fleeThreshold === "function"
          ? defense.fleeThreshold(bot.characterID) : defense.FLEE_TANK;
        if (minerEntity && defense.tankLeft(minerEntity) < fleeAt) {
          operation.incomingThreat.action = "retreat";
          operation.threatReturnStationID = minerEvacuationStation(operation, bot);
          operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: now };
          clearMiningEscortWait(operation);
          operation.stage = "return";
          record(operation, "Tank below the miner's flee line while its escort fights; lasers stopped and the miner is withdrawing.");
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
        // A missing or future response timestamp must not restart this window
        // on every poll: only a plausible, recent stamp counts as waiting.
        const receivedAtMs = Number(threat.receivedAtMs);
        const responseExpired = !(Number.isFinite(receivedAtMs) && receivedAtMs > 0 &&
          receivedAtMs <= now && now - receivedAtMs <= 20_000);
        if (responseExpired &&
            Number(escortOperation.targetID) !== threatID &&
            Number(escortOperation.defensiveTargetID) !== threatID) {
          operation.incomingThreat.action = "retreat";
          operation.threatReturnStationID = minerEvacuationStation(operation, bot);
          operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: now };
          clearMiningEscortWait(operation);
          operation.stage = "return";
          record(operation, "The security escort could not establish a legal response to the attacker; the miner is withdrawing.");
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
        // Keep the miner safe and quiet while its security escort resolves the
        // hostile target. It resumes mining as soon as that ship leaves grid.
        return { delayMs: 1_000 };
      }
    }
  }
  if (operation.stage === "sale-route") return advanceRegionalSaleRoute(operation, bot);
  if (operation.stage === "to-home") {
    const step = await travelToStation(operation, bot, operation.homeStationID);
    if (step) return step;
    operation.stage = operation.relocatingMiningBase || operation.trips === 0 ? "undock" : "unload";
    delete operation.relocatingMiningBase;
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "undock") {
    // A bot leading its own fleet waits for its pilots, as a person would.
    if (fleetCommanderShouldWait(bot.characterID, "undock")) return { delayMs: STEP_DELAY_MS };
    if (Number((getCharacterRecord(bot.characterID) || {}).shipTypeID) === 670 ||
        (!getMiningModules(bot).length && !isMiningCommandShip(bot))) {
      return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", "No mining ship is available (capsule or no fitted miner); the director must assign another ship.");
    }
    const belts = worldData.getAsteroidBeltsForSystem(miningSystemOf(operation)) || [];
    // A moon ore field of the pilot's corporation or alliance comes before any belt.
    let moonField = null;
    try { moonField = require("./playerBotMoonMiningRuntime").fieldFor(bot, stationSystemID(operation.homeStationID)); } catch (_) { moonField = null; }
    if (!belts.length && !moonField) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `The system for ${operation.homeStationID} has no asteroid belts.`);
    operation.moonFieldID = moonField ? moonField.extractionID : 0;
    const belt = moonField ? { itemID: moonField.rockID } : pickBelt(operation);
    if (!belt) {
      const now = Date.now();
      // A headquarters miner waits for its home belts to calm down.
      if (operation.autonomous === true && operation.territorialOperation !== true && !normalizePositiveInteger(operation.miningSystemID)) {
        const currentSystemID = stationSystemID(operation.homeStationID);
        operation.dangerousMiningSystems = Object.fromEntries(
          Object.entries(operation.dangerousMiningSystems || {}).filter(([, at]) => now - Number(at) < BELT_DANGER_MS),
        );
        operation.dangerousMiningSystems[currentSystemID] = now;
        const excludedSystems = [...Object.keys(operation.dangerousMiningSystems).map(Number), 30000142];
        const alternative = findNearestMiningStation(currentSystemID, 0.45, 15, excludedSystems);
        if (alternative) {
          clearRouteTask(operation);
          operation.homeStationID = alternative.stationID;
          operation.relocatingMiningBase = true;
          operation.stage = "to-home";
          record(operation, `All local belts are unsafe; moving the mining base from system ${currentSystemID} to station ${alternative.stationID} in system ${alternative.systemID} over ${alternative.hops} high-security jump(s).`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
      }
      const nextSafeAt = Math.min(...belts.map((entry) =>
        Number(operation.dangerousBelts && operation.dangerousBelts[String(entry.itemID)] || 0) + BELT_DANGER_MS + 1,
      ));
      const delayMs = Math.max(STEP_DELAY_MS, Math.min(WAIT_DELAY_MS, nextSafeAt - now));
      record(operation, `All ${belts.length} asteroid belts were recently marked dangerous; waiting before selecting another belt.`);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs };
    }
    const simulated = startSimulatedMiningTrip(operation, bot, belt, moonField);
    if (simulated) return simulated;
    const result = space.undock(bot, { allowOverCapacityDeparture: true });
    if (!result.success) return result.capacityQueued
      ? { delayMs: TRAVEL_DELAY_MS, capacityQueued: true, capacityReason: result.message }
      : await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", result.message);
    operation.beltID = Number(belt.itemID);
    operation.tripStartedAt = Date.now();
    operation.tripSystemID = moonField ? stationSystemID(operation.homeStationID) : miningSystemOf(operation);
    operation.miningEscortSystemID = operation.tripSystemID;
    operation.stage = "to-belt";
    record(operation, moonField
      ? `Undocked; trip ${operation.trips + 1} to the moon ore field at refinery ${moonField.structureID}.`
      : `Undocked; trip ${operation.trips + 1} to asteroid belt ${operation.beltID}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: TRAVEL_DELAY_MS };
  }
  if (operation.stage === "sim-mining") return await finishSimulatedMiningTrip(operation, bot);
  if (operation.stage === "mining" && Number(operation.beltID) > 0) {
    const state = space.getSpaceState(bot);
    if (state.inSpace && state.isCapsule) {
      space.stopMining(bot);
      operation.shipLost = true;
      operation.stage = "return";
      record(operation, `Mining ship was destroyed in asteroid belt ${operation.beltID}; returning in a capsule to recover.`);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    const escortRuntime = require("./playerBotMiningEscortRuntime");
    const escortState = escortRuntime.getEscortState(operation);
    if (escortState.destroyed) {
      space.stopMining(bot);
      operation.threatReturnStationID = minerEvacuationStation(operation, bot);
      operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: Date.now() };
      operation.miningEscortLost = true;
      // The dead assignment must not survive the trip: keeping it made every
      // later trip return at once and blocked a replacement escort.
      operation.escortCharacterID = 0;
      operation.escortCharacterName = "";
      operation.escortFitTier = 0;
      clearMiningEscortWait(operation);
      operation.stage = "return";
      record(operation, `Security escort ${escortState.characterName || operation.escortCharacterName || escortState.characterID} was destroyed; the miner is returning to station.`);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    const visiblePirateNpcCount = state.inSpace && typeof space.getNearbyPirateNpcCount === "function"
      ? Number(space.getNearbyPirateNpcCount(bot, MINING_ESCORT_DISPATCH_RANGE_METERS)) || 0
      : 0;
    const pirateScanAtMs = Date.now();
    let pirateScanChanged = false;
    if (state.inSpace && Number(operation.lastVisiblePirateNpcCount) !== visiblePirateNpcCount) {
      operation.lastVisiblePirateNpcCount = visiblePirateNpcCount;
      operation.lastPirateScanAt = new Date(pirateScanAtMs).toISOString();
      operation.lastPirateScanAtMs = pirateScanAtMs;
      operation.lastPirateScanPersistedAtMs = pirateScanAtMs;
      record(operation, visiblePirateNpcCount > 0
        ? `Belt scan detected ${visiblePirateNpcCount} visible pirate rat(s) within ${MINING_ESCORT_DISPATCH_RANGE_METERS / 1000} km; requesting a security escort while mining continues.`
        : `Belt scan found no visible pirate rats within ${MINING_ESCORT_DISPATCH_RANGE_METERS / 1000} km; mining continues without an escort.`);
      pirateScanChanged = true;
    } else if (state.inSpace && visiblePirateNpcCount > 0 &&
        pirateScanAtMs - Number(operation.lastPirateScanPersistedAtMs || 0) >= MINING_RAT_SCAN_PERSIST_MS) {
      // Keep a fresh durable escort request without writing the full operation
      // on every five-second mining poll. The director can pick up a guard
      // when its current safe-to-finish task completes.
      operation.lastPirateScanAt = new Date(pirateScanAtMs).toISOString();
      operation.lastPirateScanAtMs = pirateScanAtMs;
      operation.lastPirateScanPersistedAtMs = pirateScanAtMs;
      pirateScanChanged = true;
    }
    if (pirateScanChanged) await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    if (visiblePirateNpcCount > 0) {
      const escort = escortRuntime.ensureMiningEscort(bot, operation);
      if (escort.assigned && (escort.started || escort.characterID !== Number(operation.escortCharacterID))) {
        operation.escortCharacterID = Number(escort.characterID);
        operation.escortCharacterName = escort.characterName;
        operation.escortFitTier = Number(escort.fitTier) || 0;
        record(operation, `Security escort ${escort.characterName} (fit tier ${escort.fitTier}, required ${escort.requiredTier}) is covering belt ${operation.beltID}.`);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      } else if (escort.shouldLog) {
        record(operation, `Visible pirate NPCs=${visiblePirateNpcCount} on belt ${operation.beltID}; no validated security escort meets risk tier ${escort.requiredTier}: ${escort.reason} Mining continues while the escort is unavailable.`);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      } else if (escort.changed) {
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      }
      const coverage = escortRuntime.getEscortState(operation);
      if (!coverage.ready) {
        if (operation.miningEscortWaiting !== true) {
          space.stopMining(bot);
          operation.miningEscortWaiting = true;
          operation.miningEscortWaitStartedAtMs = Date.now();
          record(operation, `Mining lasers paused: ${visiblePirateNpcCount} pirate rat(s) are visible and no fitted security escort is on the belt and engaging yet.`);
        } else if (!Number(operation.miningEscortWaitStartedAtMs)) {
          // A persisted wait without its start time (older record) would
          // otherwise restart the response window on every poll forever.
          operation.miningEscortWaitStartedAtMs = Date.now();
          operation.miningEscortWaitLoggedAtMs = 0;
        }
        if (shouldWithdrawMinerWithoutEscort(state)) {
          operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: Date.now() };
          clearMiningEscortWait(operation);
          operation.stage = "return";
          record(operation, "The miner is taking damage or warp-disrupted before escort cover is established; withdrawing to protect the remaining hull.");
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
        // A belt with visible rats and no fit-qualified escort is not a safe
        // place to wait. Older behavior left miners idle on-grid until their
        // shield had already collapsed; the live killboard showed repeated
        // NPC losses in exactly that state. Leave immediately when no guard
        // can cover this risk tier, and give an assigned guard only a short,
        // bounded time to enter the grid and engage.
        const noQualifiedEscort = !coverage.assigned && escort.assigned !== true;
        const escortWaitStartedAtMs = Number(operation.miningEscortWaitStartedAtMs) || Date.now();
        const escortResponseExpired = coverage.assigned === true &&
          Date.now() - escortWaitStartedAtMs >= MINING_ESCORT_MAX_RESPONSE_WAIT_MS;
        if (noQualifiedEscort || escortResponseExpired) {
          operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: Date.now() };
          clearMiningEscortWait(operation);
          operation.stage = "return";
          operation.threatReturnStationID = minerEvacuationStation(operation, bot);
          record(operation, noQualifiedEscort
            ? `No validated security fit can cover risk tier ${Number(escort.requiredTier || operation.escortRequiredTier) || "unknown"}; leaving belt ${operation.beltID} with ${visiblePirateNpcCount} visible pirate rat(s).`
            : `Escort ${coverage.characterName || coverage.characterID || operation.escortCharacterName || "assigned"} did not engage within ${Math.round(MINING_ESCORT_MAX_RESPONSE_WAIT_MS / 1000)} seconds; leaving belt ${operation.beltID} with ${visiblePirateNpcCount} visible pirate rat(s).`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
        const lastWaitLogAtMs = Number(operation.miningEscortWaitLoggedAtMs) || 0;
        if (Date.now() - lastWaitLogAtMs >= 60_000) {
          operation.miningEscortWaitLoggedAtMs = Date.now();
          record(operation, coverage.assigned
            ? `Waiting for escort ${coverage.characterName || coverage.characterID} to reach belt ${operation.beltID} and engage a rat.`
            : `Waiting for a qualified security escort before resuming mining on belt ${operation.beltID}.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        }
        return { delayMs: MINING_POLL_MS };
      }
      if (operation.miningEscortWaiting === true) {
        operation.miningEscortWaiting = false;
        operation.miningEscortWaitLoggedAtMs = 0;
        operation.miningEscortWaitStartedAtMs = 0;
        record(operation, `Security escort ${coverage.characterName || coverage.characterID} is on belt ${operation.beltID} and engaging; mining may resume.`);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      }
    } else if (operation.miningEscortWaiting === true) {
      operation.miningEscortWaiting = false;
      operation.miningEscortWaitLoggedAtMs = 0;
      operation.miningEscortWaitStartedAtMs = 0;
      record(operation, `No pirate rats are visible on belt ${operation.beltID}; mining resumes without needing an escort.`);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    }
  }
  if (operation.stage === "to-belt") {
    const state = space.getSpaceState(bot);
    if (!state.inSpace || state.busy) return { delayMs: TRAVEL_DELAY_MS };
    // Belts outside the base system: fly the gates there first.
    const tripSystemID = miningTripSystemOf(operation);
    if (tripSystemID && tripSystemID !== normalizePositiveInteger((getCharacterRecord(bot.characterID) || {}).solarSystemID)) {
      const travel = travelToSystem(operation, bot, tripSystemID);
      if (travel) return travel;
    }
    let distance = state.distanceTo(operation.beltID);
    if (distance === null && Number(operation.moonFieldID) > 0) {
      // That rock is gone: another rock of the field, or a belt when the field is mined out.
      let rockID = 0;
      try { rockID = require("./playerBotMoonMiningRuntime").nextRock(operation.moonFieldID, (id) => state.distanceTo(id) !== null); } catch (_) { rockID = 0; }
      if (rockID) operation.beltID = rockID;
      else {
        operation.moonFieldID = 0;
        const belt = pickBelt(operation);
        if (!belt) {
          operation.stage = "return";
          record(operation, "The moon ore field is mined out and no belt is safe; returning to station.");
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
        operation.beltID = Number(belt.itemID);
        record(operation, `The moon ore field is mined out; going to asteroid belt ${operation.beltID} instead.`);
      }
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      distance = state.distanceTo(operation.beltID);
    }
    if (distance !== null && distance > DOCK_WARP_RANGE_METERS) {
      // A bot leading its own fleet waits for its pilots, as a person would.
      if (fleetCommanderShouldWait(bot.characterID, "warp")) return { delayMs: STEP_DELAY_MS };

      const result = space.warp(bot, operation.beltID);
      if (!result.success) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", result.message);
      return { delayMs: TRAVEL_DELAY_MS };
    }
    operation.stage = "mining";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "mining" && isMiningCommandShip(bot) && !getMiningModules(bot).length) {
    // A command ship stays until the belt or moon field is mined out (its
    // fleet's ore goes to its fleet hangar and the ore hauler), with a cap of
    // four trip lengths; a full hold or a full fleet hangar with no hauler
    // also sends the fleet home.
    let step = null;
    if (!operation.commandLeaving) {
      try { step = require("./playerBotFleetCommandRuntime").commandShipStep(bot); } catch (_) { step = null; }
    }
    operation.commandEmptyChecks = step && step.rocks === 0 ? (Number(operation.commandEmptyChecks) || 0) + 1 : 0;
    const cargo = inventory.getCargoCapacity(bot);
    const holdFull = cargo.capacity > 0 && cargo.free < cargo.capacity * 0.05;
    const capped = Date.now() - Number(operation.tripStartedAt || 0) > operation.maxTripMs * 4;
    const why = operation.commandEmptyChecks >= 3 ? "The belt is mined out"
      : holdFull ? "The hold is full"
        : step && step.hangarFull ? "The fleet hangar is full and no ore hauler empties it"
          : capped ? "The trip has run four times its usual length" : "";
    if (why || operation.commandLeaving) {
      // Drones home and the industrial core off before warping: an active
      // core holds the ship in place until its cycle ends (at most 5 minutes).
      if (!operation.commandLeaving) {
        operation.commandLeaving = why;
        operation.commandLeavingAt = Date.now();
        record(operation, `${why}; recalling drones and stopping the industrial core before taking the fleet home.`);
      }
      let ready = { ready: true };
      try { ready = require("./playerBotFleetCommandRuntime").standDownCommand(bot); } catch (_) { ready = { ready: true }; }
      if (!ready.ready && Date.now() - Number(operation.commandLeavingAt || 0) < 6 * 60_000) {
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: 10_000 };
      }
      space.stopMining(bot);
      operation.stage = "return";
      operation.commandEmptyChecks = 0;
      delete operation.commandLeaving;
      delete operation.commandLeavingAt;
      record(operation, "Taking the fleet home.");
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    const note = step ? `Commanding the fleet: ${step.bursts || 0} burst(s) running${step.compressing ? ", compressors on" : ""}${step.compressed ? `, compressed ${step.compressed} stack(s)` : ""}${step.fighting ? ", drones defending the fleet" : ""}.` : "";
    if (note && note !== operation.lastCommandNote) {
      operation.lastCommandNote = note;
      record(operation, note);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    }
    return { delayMs: MINING_POLL_MS };
  }
  if (operation.stage === "mining") {
    const cargo = inventory.getCargoCapacity(bot);
    const timedOut = Date.now() - Number(operation.tripStartedAt || 0) > operation.maxTripMs;
    if (cargo.capacity > 0 && cargo.free < cargo.capacity * 0.05 || timedOut) {
      space.stopMining(bot);
      operation.stage = "return";
      record(operation, `Hold ${cargo.used.toFixed(1)}/${cargo.capacity.toFixed(1)} m³${timedOut ? " (trip time limit reached)" : ""}; returning to station.`);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    const miningModules = getMiningModules(bot);
    // An Orca or Rorqual leads and boosts its fleet on the belt for the trip.
    if (!miningModules.length && isMiningCommandShip(bot)) return { delayMs: MINING_POLL_MS };
    if (!miningModules.length) {
      space.stopMining(bot);
      operation.stage = "return";
      record(operation, "No fitted online mining laser is available on the active ship; returning to station for a fit recovery instead of waiting in an empty belt.");
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    const cargoBeforeMining = oreInCargo(bot);
    if (!operation.miningCargoSnapshot) operation.miningCargoSnapshot = cargoBeforeMining;
    const owner = executionOwners.get(Number(bot.characterID));
    const startingShip = getCharacterRecord(bot.characterID) || {};
    const shipID = Number(startingShip.shipID);
    const systemID = Number(startingShip.solarSystemID);
    const isCurrent = () => {
      const liveBot = resolveBotByID(bot.characterID);
      const liveShip = getCharacterRecord(bot.characterID) || {};
      const latest = getOperation(bot.characterID);
      return (!owner || interruptions.current(owner)) && Boolean(liveBot) &&
        liveBot.status !== "paused" && liveBot.autonomyPaused !== true &&
        Number(liveShip.shipID) === shipID && Number(liveShip.solarSystemID) === systemID &&
        Number(liveShip.shipTypeID) !== 670 && !liveShip.stationID && !liveShip.structureID &&
        latest?.operationID === operation.operationID && latest.stage === "mining" &&
        ACTIVE_STATUSES.has(latest.status) && !latest.incomingThreat;
    };
    if (!isCurrent()) return { delayMs: 1000, interrupted: true };
    const miningRead = space.mineNearestAsteroid(bot, miningModules, MINING_APPROACH_METERS,
      operation.homeStationID, { isCurrent });
    const result = owner ? await interruptions.readUntilInterrupted(owner, miningRead) : await miningRead;
    // Do not write any stale mining snapshot, even if a dependency ignores cancellation.
    if (result.interrupted || !isCurrent()) return { delayMs: 1000, interrupted: true };
    if (result.noOre || result.needsRefit) {
      space.stopMining(bot);
      operation.stage = "return";
      record(operation, result.message);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    if (!result.success) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", result.message);
    operation.lockFailures = result.lockFailed ? (Number(operation.lockFailures) || 0) + 1 : 0;
    if (operation.lockFailures >= 3) {
      // Repeated lock failures (e.g. sensors not restored after a restart):
      // dock and start the next trip with a freshly undocked ship.
      operation.lockFailures = 0;
      space.stopMining(bot);
      operation.stage = "return";
      record(operation, `Could not lock asteroids (${result.message}); returning to dock and resetting sensors.`);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    const phaseKey = result.targetID && result.phase
      ? `${Number(result.targetID)}:${result.phase}`
      : null;
    if (phaseKey && phaseKey !== operation.miningPhaseKey) {
      operation.miningPhaseKey = phaseKey;
      const phaseMessage = result.phase === "approach"
        ? `Approaching ore asteroid ${result.targetID} before locking it.`
        : result.phase === "locking"
          ? `Locking ore asteroid ${result.targetID}; mining lasers have not fired yet.`
          : result.phase === "mining"
            ? `Locked ore asteroid ${result.targetID}; activated ${Number(result.moduleIDs && result.moduleIDs.length) || miningModules.length} mining laser(s) against that target.`
            : result.message;
      if (phaseMessage) record(operation, phaseMessage);
    } else if (result.message && result.message !== operation.lastAction) {
      record(operation, result.message);
    }
    const cargoAfterMining = oreInCargo(bot);
    const delivered = {};
    for (const [typeID, units] of Object.entries(cargoAfterMining)) {
      const delta = Number(units) - Number(operation.miningCargoSnapshot[typeID] || 0);
      if (delta > 0) delivered[typeID] = delta;
    }
    if (Object.keys(delivered).length) {
      operation.miningCycleYield ||= {};
      addCounts(operation.miningCycleYield, delivered);
      record(operation, `Mining cycle delivered ore ${JSON.stringify(delivered)} to the ship cargo hold.`);
      operation.miningCargoSnapshot = cargoAfterMining;
    }
    if (phaseKey || Object.keys(delivered).length) {
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    }
    return { delayMs: MINING_POLL_MS };
  }
  if (operation.stage === "return") {
    const threatReturnStationID = normalizePositiveInteger(operation.threatReturnStationID);
    const emergencyRetreat = Boolean(operation.incomingThreat && operation.incomingThreat.action === "retreat");
    if (emergencyRetreat && Number(operation.retreatRetryAtMs) > Date.now()) {
      return { delayMs: Math.min(30_000, Number(operation.retreatRetryAtMs) - Date.now()), retreatRetry: true };
    }
    const step = await travelToStation(operation, bot, threatReturnStationID || operation.homeStationID);
    if (step) {
      if (emergencyRetreat && operation.status !== "completed" &&
          (step.done === true || step.escapeBlocked === true)) {
        const delayMs = noteMiningRetreatTravelFailure(operation, bot, step, space);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs, retreatRetry: true, escapeBlocked: step.escapeBlocked === true };
      }
      if (emergencyRetreat && Number(operation.retreatTravelAttempts)) {
        clearMiningRetreatFailure(operation);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      }
      return step;
    }
    if (threatReturnStationID) {
      operation.homeStationID = threatReturnStationID;
      operation.marketStationID = threatReturnStationID;
      delete operation.threatReturnStationID;
    }
    if (operation.incomingThreat) {
      delete operation.incomingThreat;
      record(operation, "The ship reached its mining base after the threat response; clearing the alert before the next safe work cycle.");
    }
    clearMiningEscortWait(operation);
    clearMiningRetreatFailure(operation);
    operation.stage = "unload";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (operation.stage === "unload") {
    const before = oreInCargo(bot);
    const result = inventory.unloadCargo(bot);
    if (!result.success) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", result.message);
    // A command ship also empties its fleet hangar (the fleet's ore).
    if (typeof isMiningCommandShip === "function" && isMiningCommandShip(bot)) {
      let fleetOre = {};
      try { fleetOre = require("./playerBotFleetCommandRuntime").unloadFleetHangar(bot) || {}; } catch (_) { fleetOre = {}; }
      for (const [typeID, units] of Object.entries(fleetOre)) {
        before[typeID] = (Number(before[typeID]) || 0) + Number(units);
        result.unloaded[typeID] = (Number(result.unloaded[typeID]) || 0) + Number(units);
      }
    }
    const delivered = {};
    for (const [typeID, units] of Object.entries(before)) {
      const moved = Math.min(units, Number(result.unloaded[typeID]) || 0);
      if (moved > 0) delivered[typeID] = moved;
    }
    addCounts(operation.oreMined, delivered);
    if (!Object.keys(delivered).length) {
      if (operation.shipLost) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", "Mining ship lost before ore could be unloaded.");
      operation.dangerousBelts = { ...operation.dangerousBelts, [operation.beltID]: Date.now() };
      operation.emptyReturns = (Number(operation.emptyReturns) || 0) + 1;
      operation.miningCargoSnapshot = {};
      operation.miningPhaseKey = null;
      if (operation.emptyReturns >= MAX_EMPTY_MINING_RETURNS) {
        return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `${operation.emptyReturns} trips in a row came back empty (rats, no escort or unsafe belts); the job ends and the director finds other work.`);
      }
      operation.stage = "undock";
      record(operation, "Empty return; no productive trip counted. Selecting another belt after docking.");
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    if (operation.simulatedTrip) {
      delete operation.simulatedTrip;
    } else if (!operation.shipLost && Number(operation.tripStartedAt) > 0) {
      observeLiveMiningTrip(bot, delivered, Date.now() - Number(operation.tripStartedAt), miningTripSystemOf(operation));
    }
    operation.trips += 1;
    operation.emptyReturns = 0;
    operation.miningCargoSnapshot = {};
    operation.miningPhaseKey = null;
    record(operation, `Trip ${operation.trips}: unloaded ore ${JSON.stringify(result.unloaded)}.`);
    if (operation.shipLost) {
      return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Operation ended because the ship was lost; the director will assign another. Ore was saved at ${operation.homeStationID}.`);
    }
    operation.stage = operation.refine ? "refine" : operation.sell ? "sell" : "next";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "refine") {
    const refined = await refineOreInHangar(operation, bot);
    if (refined.error) record(operation, `Reprocessing did not complete: ${refined.error}`);
    operation.stage = operation.sell ? "sell" : "next";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "sell") {
    // Sell at the base only when it is the market station; otherwise the
    // output travels to the market after the last trip.
    if (!operation.marketStationID || operation.marketStationID === operation.homeStationID) {
      if (operation.trips >= operation.maxTrips) {
        const route = await maybeBeginRegionalSaleRoute(operation, bot, operation.homeStationID, "market-sell");
        if (route) return route;
      }
      const sale = await sellMiningOutput(operation, bot);
      if (sale.pending) {
        if (sale.changed) await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: 5_000 };
      }
    }
    operation.stage = "next";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "next") {
    if (operation.trips >= operation.maxTrips && operation.marketStationID &&
        operation.marketStationID !== operation.homeStationID && operation.sell) {
      operation.stage = "load-output";
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    if (operation.trips >= operation.maxTrips) {
      if (operation.sell) {
        operation.stage = "corp-share";
        operation.finalMessage = `Mining completed: ${operation.trips} trip(s); sold ${Number(operation.unitsSold || 0)} units for ${Number(operation.proceeds || 0).toFixed(2)} ISK; listed ${Number(operation.unitsListed || 0)} units.`;
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: STEP_DELAY_MS };
      }
      return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Mining completed: ${operation.trips} trip(s); ore ${JSON.stringify(operation.oreMined)}, refined minerals ${JSON.stringify(operation.mineralsRefined)}.`);
    }
    operation.stage = "undock";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "load-output") {
    const step = await travelToStation(operation, bot, operation.homeStationID);
    if (step) return step;
    const registry = require("../inventory/itemTypeRegistry");
    let loaded = 0;
    for (const stack of inventory.listHangar(bot, operation.homeStationID)) {
      const categoryID = Number((registry.resolveItemByTypeID(Number(stack.typeID)) || {}).categoryID);
      if (!SELLABLE_CATEGORIES.has(categoryID)) continue;
      const result = inventory.loadToCargo(bot, stack.itemID);
      loaded += Number(result.moved) || 0;
      if (!result.success) break;
    }
    operation.stage = loaded ? "to-market" : "done-check";
    record(operation, loaded ? `Loaded ${loaded} units for market station ${operation.marketStationID}.` : "Nothing to take to market.");
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    if (!loaded) return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Mining completed with no output to sell: ${operation.trips} trip(s).`);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "to-market") {
    const step = await travelToStation(operation, bot, operation.marketStationID);
    if (step) return step;
    inventory.unloadCargo(bot);
    operation.stage = "market-sell";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "market-sell") {
    const route = await maybeBeginRegionalSaleRoute(operation, bot, operation.marketStationID, "market-sell");
    if (route) return route;
    const sale = await sellMiningOutput(operation, bot, operation.marketStationID);
    if (sale.pending) {
      if (sale.changed) await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: 5_000 };
    }
    operation.stage = "corp-share";
    operation.finalMessage = `Mining completed: ${operation.trips} trip(s); sold ${Number(operation.unitsSold || 0)} units for ${Number(operation.proceeds || 0).toFixed(2)} ISK; listed ${Number(operation.unitsListed || 0)} units.`;
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "corp-share") {
    try {
      operation.corpShare = await require("./playerBotCorpEconomyRuntime").payCorpShare(
        bot,
        (Number(operation.proceeds) || 0) - (Number(operation.brokerFees) || 0),
        `mining operation ${operation.operationID}`,
        `mining:${operation.operationID}`,
      );
      operation.corpShareSettled = true;
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    } catch (error) {
      return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `Could not settle the corporation share: ${String(error && error.message || error).slice(0, 160)}`);
    }
    return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, operation.finalMessage || `Mining completed: ${operation.trips} trip(s); sold ${Number(operation.unitsSold || 0)} units for ${Number(operation.proceeds || 0).toFixed(2)} ISK; listed ${Number(operation.unitsListed || 0)} units.`);
  }
  return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `Unknown mining stage ${operation.stage}.`);
}

async function refineOreInHangar(operation, bot) {
  const reprocessing = require("../reprocessing");
  const registry = require("../inventory/itemTypeRegistry");
  const inventory = getInventory();
  const session = getSpace().getActorSession(bot);
  const oreStacks = inventory.listHangar(bot, operation.homeStationID)
    .filter((item) => Number((registry.resolveItemByTypeID(Number(item.typeID)) || {}).categoryID) === 25);
  if (!oreStacks.length) return { refined: {} };
  const mineralsBefore = {};
  for (const item of inventory.listHangar(bot, operation.homeStationID)) {
    mineralsBefore[String(item.typeID)] = (mineralsBefore[String(item.typeID)] || 0) + inventory.unitsOf(item);
  }
  let result;
  try {
    result = await reprocessing.reprocessItems(session, {
      itemIDs: oreStacks.map((item) => Number(item.itemID)),
      fromLocationID: operation.homeStationID,
    });
  } catch (error) {
    return { error: String(error && error.message || error).slice(0, 200) };
  }
  if (result && result.success === false) return { error: result.errorMsg || "REPROCESSING_FAILED" };
  const refined = {};
  for (const item of inventory.listHangar(bot, operation.homeStationID)) {
    const type = registry.resolveItemByTypeID(Number(item.typeID));
    if (Number(type && type.categoryID) !== 4) continue;
    refined[String(item.typeID)] = (refined[String(item.typeID)] || 0) + inventory.unitsOf(item);
  }
  for (const [typeID, units] of Object.entries(refined)) {
    refined[typeID] = Math.max(0, units - (Number(mineralsBefore[typeID]) || 0));
    if (!refined[typeID]) delete refined[typeID];
  }
  addCounts(operation.mineralsRefined, refined);
  record(operation, `Reprocessed ore at ${operation.homeStationID}; minerals ${JSON.stringify(refined)}.`);
  return { refined };
}

// Sell refined minerals (or unrefined ore) to existing local buy orders. A bid
// far below the local ask is treated as a dumping price and the stock is kept.

async function sellMiningOutput(operation, bot, stationID = operation.homeStationID, options = {}) {
  // options.typeIDs: sell exactly these types (exploration loot) instead of
  // everything sellable in the hangar.
  const priorHistory = operation.history;
  const priorSold = Number(operation.unitsSold) || 0;
  const priorProceeds = Number(operation.proceeds) || 0;
  const priorWait = Number(operation.listingPlanningWaitAtMs) || 0;
  const onlyTypes = Array.isArray(options.typeIDs) && options.typeIDs.length ? new Set(options.typeIDs.map(Number)) : null;
  // Industry bots waiting on these materials here get them first, by contract.
  if (!onlyTypes) try {
    const supplied = await require("./playerBotSupplyRuntime").supplyIndustryBots(bot, stationID);
    if (supplied.contracts) {
      operation.unitsSupplied = (Number(operation.unitsSupplied) || 0) + supplied.units;
      operation.proceeds = Math.round(((Number(operation.proceeds) || 0) + supplied.proceeds) * 100) / 100;
      record(operation, `Supplied ${supplied.units} units to industry in ${supplied.contracts} contract(s) for ${supplied.proceeds.toFixed(2)} ISK.`);
    }
  } catch (error) {
    record(operation, `Industry supply unavailable: ${String(error && error.message || error).slice(0, 160)}`);
  }
  const registry = require("../inventory/itemTypeRegistry");
  const trade = require("./playerBotTradeRuntime");
  const inventory = getInventory();
  if (typeof inventory.stackHangar === "function") {
    const stacked = inventory.stackHangar(bot, stationID);
    if (stacked.success && Number(stacked.mergedStacks) > 0) {
      record(operation, `Consolidated ${stacked.mergedStacks} duplicate hangar stack(s) through the inventory service before listing goods.`);
    } else if (!stacked.success) {
      record(operation, `Hangar stacking was unavailable; continuing with existing stacks: ${String(stacked.message || "unknown inventory error").slice(0, 160)}`);
    }
  }
  const stacks = inventory.listHangar(bot, stationID).filter((item) => {
    if (onlyTypes) return onlyTypes.has(Number(item.typeID));
    if (typeof isSellableHangarItem === "function") {
      return isSellableHangarItem(registry, item, bot && bot.characterID, stationID);
    }
    const categoryID = Number((registry.resolveItemByTypeID(Number(item.typeID)) || {}).categoryID);
    return SELLABLE_CATEGORIES.has(categoryID);
  });
  const kept = [];
  const saleReasons = [];
  let pricingPending = false;
  for (const stack of stacks) {
    let quote;
    try {
      quote = await trade.readQuote(bot.characterName, stack.typeID);
    } catch (error) {
      if (typeof markUnsellableStock === "function") markUnsellableStock(bot && bot.characterID, stationID, stack.typeID);
      const reason = `${stack.typeID}: local market unavailable (${String(error && error.message || error).slice(0, 120)}).`;
      kept.push(reason);
      saleReasons.push(reason);
      continue;
    }
    if (!quote.success) {
      if (typeof markUnsellableStock === "function") markUnsellableStock(bot && bot.characterID, stationID, stack.typeID);
      const reason = `${stack.typeID}: ${quote.message}`;
      kept.push(reason);
      saleReasons.push(reason);
      continue;
    }
    const bid = quote.bestBid;
    const ask = quote.bestAsk;
    let units = inventory.unitsOf(stack);
    let attemptedBid = false;
    let bidFailureReason = "";
    if (bid && (!ask || bid.price >= ask.price * SELL_TO_BID_RATIO)) {
      attemptedBid = true;
      const result = await trade.sell(bot.characterName, stack.itemID, Math.min(units, bid.quantity), bid.price);
      if (result.success && result.sold) {
        if (typeof clearUnsellableStock === "function") clearUnsellableStock(bot && bot.characterID, stationID, stack.typeID);
        operation.unitsSold = (Number(operation.unitsSold) || 0) + Number(result.sold);
        operation.proceeds = Math.round(((Number(operation.proceeds) || 0) + Number(result.credited || 0)) * 100) / 100;
        units = Math.max(0, units - Number(result.sold));
        if (units <= 0) continue;
      } else bidFailureReason = String(result.message || "the order did not fill");
    }
    const noBidReason = !bid
      ? `No local buy orders for ${stack.typeID} at station ${stationID}.`
      : attemptedBid
        ? `Could not fill the local buy order for ${stack.typeID}: ${bidFailureReason}.`
        : `Best local bid for ${stack.typeID} is ${Number(bid.price).toFixed(2)} ISK, below the ${Math.round(SELL_TO_BID_RATIO * 100)}% minimum of the local ask.`;
    const economy = require("./playerBotEconomyRuntime");
    const marketLocation = (typeof worldData.getStationByID === "function" && worldData.getStationByID(Number(stationID))) ||
      (typeof worldData.getStructureByID === "function" && worldData.getStructureByID(Number(stationID))) || {};
    const marketSystem = (typeof worldData.getSolarSystemByID === "function" &&
      worldData.getSolarSystemByID(Number(marketLocation.solarSystemID))) || {};
    const regionID = Number(marketLocation.regionID || marketSystem.regionID) || 0;
    const itemType = registry.resolveItemByTypeID(Number(stack.typeID)) || {};
    const listingOptions = {
      typeID: stack.typeID, stationID, regionID,
      botOwnerIDs: typeof economy.getBotOwnerIDs === "function" ? economy.getBotOwnerIDs() : new Set(),
      stationIsJita: economy.isJitaStation,
      fallbackBid: bid && bid.price,
      basePrice: require("./playerBotUnitBasePrice")(itemType),
    };
    const plan = economy.getListingPlanningPrice(listingOptions);
    if (!plan.ready) {
      // Keep the unsold stock and retry this stage; never treat a cold or
      // failed snapshot as an empty market or set the unsellable cooldown.
      if (priorWait && Date.now() - priorWait >= 300_000) {
        const reason = `${stack.typeID}: market planning unavailable after five minutes; stock retained for a later sale.`;
        kept.push(reason); saleReasons.push(reason);
      } else { pricingPending = true; }
      continue;
    }
    const pricing = plan.pricing;
    const reference = pricing
      ? pricing.side === "ask"
        ? pricing.price * LIST_UNDERCUT
        : pricing.price * 1.05
      : 0;
    if (!reference) {
      if (typeof markUnsellableStock === "function") markUnsellableStock(bot && bot.characterID, stationID, stack.typeID);
      const reason = `${noBidReason} No reference price is available, so the stock remains in the hangar.`;
      kept.push(reason);
      saleReasons.push(reason);
      continue;
    }
    const price = Math.max(bid ? bid.price * 1.01 : 0.01, Math.round(reference * 100) / 100);
    const listed = await trade.listSellOrder(bot.characterName, stack.itemID, units, price, 14);
    if (listed.success) {
      if (typeof clearUnsellableStock === "function" &&
          (Number(listed.sold || 0) > 0 || Number(listed.listed || 0) > 0)) {
        clearUnsellableStock(bot && bot.characterID, stationID, stack.typeID);
      } else if (typeof markUnsellableStock === "function") {
        markUnsellableStock(bot && bot.characterID, stationID, stack.typeID);
      }
      operation.unitsSold = (Number(operation.unitsSold) || 0) + Number(listed.sold || 0);
      operation.proceeds = Math.round(((Number(operation.proceeds) || 0) + Number(listed.credited || 0)) * 100) / 100;
      operation.unitsListed = (Number(operation.unitsListed) || 0) + Number(listed.listed || 0);
      operation.brokerFees = Math.round(((Number(operation.brokerFees) || 0) + Number(listed.fees || 0)) * 100) / 100;
      const jitaFillUnits = Math.max(0, Number(listed.jitaFillUnits) || 0);
      if (jitaFillUnits > 0) {
        operation.jitaPolicyViolationUnits = (Number(operation.jitaPolicyViolationUnits) || 0) + jitaFillUnits;
      }
      const referenceText = pricing
        ? ` Price reference: ${pricing.side} at station ${pricing.stationID}, excluding playerbot-owned orders.`
        : " Price reference: static item base price.";
      saleReasons.push(`${noBidReason}${referenceText} Sold ${Number(listed.sold || 0)} units and listed ${Number(listed.listed || 0)} units at ${price.toFixed(2)} ISK for ${require("./playerBotTradeRuntime").MAX_PLAYERBOT_SELL_ORDER_DAYS} days; bot listing fees were waived.${jitaFillUnits ? ` Legacy Jita-located fills: ${jitaFillUnits} units (reconciled once; new playerbot sales exclude Jita).` : ""}`);
    } else {
      if (typeof markUnsellableStock === "function") markUnsellableStock(bot && bot.characterID, stationID, stack.typeID);
      const reason = `${noBidReason} Listing failed: ${listed.message}`;
      kept.push(reason);
      saleReasons.push(reason);
    }
  }
  if (saleReasons.length || !pricingPending) operation.saleReason = saleReasons.join(" ").slice(0, 800);
  if (saleReasons.length || !pricingPending) record(operation, `Market ${stationID}: sold ${Number(operation.unitsSold || 0)} units for ${Number(operation.proceeds || 0).toFixed(2)} ISK; listed ${Number(operation.unitsListed || 0)} units${kept.length ? `; retained ${kept.slice(0, 3).join("; ")}` : ""}.`);
  if (pricingPending) operation.listingPlanningWaitAtMs = priorWait || Date.now();
  else delete operation.listingPlanningWaitAtMs;
  return { pending: pricingPending, changed: operation.history !== priorHistory ||
    (Number(operation.unitsSold) || 0) !== priorSold || (Number(operation.proceeds) || 0) !== priorProceeds || !priorWait };
}

// ---------------------------------------------------------------- ship upgrades

// Progression ladder: each rung is bought, assembled, boarded and fitted with
// the pilot's own ISK. The previous hull stays in the hangar.
const SHIP_LADDER = Object.freeze({
  // Explorers fly Sisters of EVE hulls with both analyzers and a probe
  // launcher: the Astero, then the Stratios with earnings. Rungs whose names
  // do not resolve in the static data are skipped.
  exploration: [
    { name: "Astero", hullTypeID: "Astero", moduleTypeIDs: ["Core Probe Launcher I", "Relic Analyzer I", "Data Analyzer I"], fitCargoPlan: [{ typeID: 30013, quantity: 16, ammunition: true }], minBalance: 90_000_000 },
    { name: "Stratios", hullTypeID: "Stratios", moduleTypeIDs: ["Core Probe Launcher I", "Relic Analyzer I", "Data Analyzer I"], fitCargoPlan: [{ typeID: 30013, quantity: 16, ammunition: true }], minBalance: 350_000_000, minEarnedProfit: 150_000_000 },
  ],
  mining: [
    { name: "Venture", hullTypeID: 32880, moduleTypeIDs: [483, 483], minBalance: 600_000 },
    // Only pilots trained in Mining Barge climb to the Procurer.
    { name: "Procurer", hullTypeID: 17480, moduleTypeIDs: [17482], minBalance: 60_000_000, requiredSkills: [[17940, 1]] },
    // Barges and exhumers: bought with earnings, or granted to simulated
    // pilots by GM outfitting (playerBotGmOutfitRuntime). Rungs whose names do
    // not resolve in the static data are skipped.
    { name: "Retriever", hullTypeID: "Retriever", moduleTypeIDs: ["Strip Miner I", "Strip Miner I", "Mining Laser Upgrade I"], minBalance: 90_000_000, minEarnedProfit: 60_000_000 },
    { name: "Covetor", hullTypeID: "Covetor", moduleTypeIDs: ["Strip Miner I", "Strip Miner I", "Mining Laser Upgrade I", "Mining Laser Upgrade I"], minBalance: 120_000_000, minEarnedProfit: 90_000_000 },
    { name: "Skiff", hullTypeID: "Skiff", moduleTypeIDs: ["Strip Miner I", "Mining Laser Upgrade I", "Damage Control I"], minBalance: 450_000_000, minEarnedProfit: 300_000_000 },
    { name: "Mackinaw", hullTypeID: "Mackinaw", moduleTypeIDs: ["Strip Miner I", "Strip Miner I", "Mining Laser Upgrade I"], minBalance: 450_000_000, minEarnedProfit: 300_000_000 },
    { name: "Hulk", hullTypeID: "Hulk", moduleTypeIDs: ["Strip Miner I", "Strip Miner I", "Mining Laser Upgrade I", "Mining Laser Upgrade I"], minBalance: 500_000_000, minEarnedProfit: 350_000_000 },
  ],
  // Mining fleet command ships: they lead mining fleets (the biggest hold
  // commands, playerBotFleetCommandRuntime), run Mining Foreman Bursts, run
  // an industrial core and ore compressors on Heavy Water, compress the
  // fleet's ore and defend it with drones; granted by GM outfitting.
  // Charges and fuel by type ID: Mining Laser Field Enhancement Charge
  // 42829, Mining Laser Optimization Charge 42830, Heavy Water 16272.
  "mining-command": [
    { name: "Orca", hullTypeID: "Orca",
      moduleTypeIDs: ["Large Industrial Core I", "Large Asteroid Ore Compressor I", "Large Moon Ore Compressor I", "Mining Foreman Burst I", "Mining Foreman Burst I",
        "Large Shield Extender I", "Large Shield Extender I", "Multispectrum Shield Hardener I", "Multispectrum Shield Hardener I", "Damage Control I", "Reinforced Bulkheads I"],
      droneTypeIDs: ["Mining Drone I", "Mining Drone I", "Mining Drone I", "Mining Drone I", "Mining Drone I", "Hobgoblin I", "Hobgoblin I", "Hobgoblin I", "Hobgoblin I", "Hobgoblin I"],
      fitCargoPlan: [{ typeID: 42829, quantity: 100 }, { typeID: 42830, quantity: 100 }, { typeID: 16272, quantity: 6_000 }],
      minBalance: 1_500_000_000, minEarnedProfit: 1_000_000_000 },
    { name: "Rorqual", hullTypeID: "Rorqual",
      moduleTypeIDs: ["Capital Industrial Core I", "Capital Asteroid Ore Compressor I", "Capital Moon Ore Compressor I", "Mining Foreman Burst I", "Mining Foreman Burst I",
        "Multispectrum Shield Hardener I", "Multispectrum Shield Hardener I", "Damage Control I"],
      droneTypeIDs: ["Mining Drone I", "Mining Drone I", "Mining Drone I", "Mining Drone I", "Mining Drone I", "Hobgoblin I", "Hobgoblin I", "Hobgoblin I", "Hobgoblin I", "Hobgoblin I"],
      fitCargoPlan: [{ typeID: 42829, quantity: 100 }, { typeID: 42830, quantity: 100 }, { typeID: 16272, quantity: 12_000 }],
      minBalance: 6_000_000_000, minEarnedProfit: 4_000_000_000 },
  ],
  // Salvage ships (playerBotSalvageRuntime): called to a cleared anomaly to
  // tractor and salvage its wrecks after a mobile tractor unit took the loot.
  salvage: [
    { name: "Catalyst (salvager)", hullTypeID: "Catalyst",
      moduleTypeIDs: ["Salvager I", "Salvager I", "Salvager I", "Salvager I", "Small Tractor Beam I", "Small Tractor Beam I", "1MN Afterburner I", "Damage Control I"],
      minBalance: 6_000_000 },
    { name: "Noctis (salvager)", hullTypeID: "Noctis",
      moduleTypeIDs: ["Salvager I", "Salvager I", "Salvager I", "Salvager I", "Salvager I", "Small Tractor Beam I", "Small Tractor Beam I", "Small Tractor Beam I", "1MN Afterburner I", "Damage Control I"],
      minBalance: 120_000_000 },
  ],
  // A mining fleet's ore hauler (playerBotFleetCommandRuntime "ore-hauling"):
  // takes the fleet's ore, compressed first, out of the command ship's fleet
  // hangar and carries it home. Its own fits in Settings > Ship fits.
  "ore-hauler": [
    { name: "Miasmos (ore hauler)", hullTypeID: "Miasmos",
      moduleTypeIDs: ["Medium Shield Extender I", "Medium Shield Extender I", "Multispectrum Shield Hardener I", "10MN Afterburner I", "Damage Control I", "Reinforced Bulkheads I", "Reinforced Bulkheads I", "Warp Core Stabilizer I"],
      minBalance: 12_000_000 },
  ],
  security: [
    {
      name: "Tristan combat fit (site tier 1)", hullTypeID: 593,
      moduleTypeIDs: ["Damage Control I", "Drone Damage Amplifier I", "Shield Power Relay I", "Small Shield Extender I", "Small Shield Extender I", "EM Shield Amplifier I"],
      droneTypeIDs: ["Acolyte I", "Hobgoblin I", "Hornet I", "Warrior I", "Hobgoblin I"],
      droneDamageByName: { "Acolyte I": "em", "Hobgoblin I": "thermal", "Hornet I": "kinetic", "Warrior I": "explosive" },
      maxSiteDifficulty: 1, maxWaveHostiles: 5, maxWaveThreatScore: 10, maxSiteWaves: 5, minBalance: 10_000_000,
    },
    {
      name: "Algos combat fit (site tier 2)", hullTypeID: 32872,
      moduleTypeIDs: ["Damage Control I", "Drone Damage Amplifier I", "Shield Power Relay I", "Small Shield Extender I", "EM Shield Amplifier I", "Thermal Shield Amplifier I"],
      droneTypeIDs: ["Acolyte I", "Hobgoblin I", "Hornet I", "Warrior I", "Hobgoblin I"],
      droneDamageByName: { "Acolyte I": "em", "Hobgoblin I": "thermal", "Hornet I": "kinetic", "Warrior I": "explosive" },
      maxSiteDifficulty: 2, maxWaveHostiles: 8, maxWaveThreatScore: 16, maxSiteWaves: 6,
      minBalance: 20_000_000, minEarnedProfit: 15_000_000, bootstrapStarter: true,
    },
    {
      name: "Vexor combat fit (site tier 3)", hullTypeID: 626,
      moduleTypeIDs: ["Damage Control I", "Drone Damage Amplifier I", "Drone Damage Amplifier I", "Shield Power Relay I", "Shield Power Relay I", "Medium Shield Extender I", "Medium Shield Extender I", "EM Shield Amplifier I", "Thermal Shield Amplifier I"],
      droneTypeIDs: ["Infiltrator I", "Hammerhead I", "Vespa I", "Valkyrie I", "Hammerhead I"],
      droneDamageByName: { "Infiltrator I": "em", "Hammerhead I": "thermal", "Vespa I": "kinetic", "Valkyrie I": "explosive" },
      maxSiteDifficulty: 3, maxWaveHostiles: 10, maxWaveThreatScore: 24, maxSiteWaves: 8, bootstrapStarter: true,
      minBalance: 60_000_000, minEarnedProfit: 50_000_000,
    },
    {
      name: "Myrmidon combat fit (site tier 4)", hullTypeID: 24700,
      moduleTypeIDs: ["Damage Control I", "Drone Damage Amplifier I", "Drone Damage Amplifier I", "Drone Damage Amplifier I", "Shield Power Relay I", "Shield Power Relay I", "Medium Shield Extender II", "Medium Shield Extender II", "Medium Shield Extender II", "EM Shield Amplifier II", "Thermal Shield Amplifier II"],
      droneTypeIDs: ["Infiltrator I", "Hammerhead I", "Vespa I", "Valkyrie I", "Hammerhead I"],
      droneDamageByName: { "Infiltrator I": "em", "Hammerhead I": "thermal", "Vespa I": "kinetic", "Valkyrie I": "explosive" },
      maxSiteDifficulty: 4, maxWaveHostiles: 14, maxWaveThreatScore: 36, maxSiteWaves: 10,
      minBalance: 250_000_000, minEarnedProfit: 150_000_000,
    },
    {
      name: "Dominix combat fit (site tier 5)", hullTypeID: 645,
      moduleTypeIDs: ["Damage Control I", "Drone Damage Amplifier I", "Drone Damage Amplifier I", "Drone Damage Amplifier I", "Shield Power Relay I", "Shield Power Relay I", "Shield Power Relay I", "Large Shield Extender I", "Large Shield Extender I", "Large Shield Extender I", "EM Shield Amplifier II", "Thermal Shield Amplifier II"],
      droneTypeIDs: ["Infiltrator I", "Hammerhead I", "Vespa I", "Valkyrie I", "Hammerhead I"],
      droneDamageByName: { "Infiltrator I": "em", "Hammerhead I": "thermal", "Vespa I": "kinetic", "Valkyrie I": "explosive" },
      maxSiteDifficulty: 5, maxWaveHostiles: 20, maxWaveThreatScore: 60, maxSiteWaves: 12,
      minBalance: 500_000_000, minEarnedProfit: 350_000_000,
    },
    {
      // Home defence: a T2 drone cruiser with a tank, for security pilots
      // that GM outfitting starts at the top of the ladder.
      name: "Ishtar combat fit (site tier 5)", hullTypeID: "Ishtar",
      moduleTypeIDs: ["Damage Control II", "Drone Damage Amplifier II", "Drone Damage Amplifier II", "Shield Power Relay II", "Medium Shield Extender II", "Medium Shield Extender II", "EM Shield Amplifier II", "Thermal Shield Amplifier II"],
      droneTypeIDs: ["Infiltrator I", "Hammerhead I", "Vespa I", "Valkyrie I", "Hammerhead I"],
      droneDamageByName: { "Infiltrator I": "em", "Hammerhead I": "thermal", "Vespa I": "kinetic", "Valkyrie I": "explosive" },
      maxSiteDifficulty: 5, maxWaveHostiles: 20, maxWaveThreatScore: 60, maxSiteWaves: 12,
      minBalance: 700_000_000, minEarnedProfit: 500_000_000,
    },
  ],
  piracy: [
    {
      name: "Tristan piracy fit", hullTypeID: 593,
      moduleTypeIDs: ["Damage Control I", "Drone Damage Amplifier I", "Shield Power Relay I", "Small Shield Extender I", "Small Shield Extender I", "EM Shield Amplifier I"],
      droneTypeIDs: ["Acolyte I", "Hobgoblin I", "Hornet I", "Warrior I", "Hobgoblin I"],
      droneDamageByName: { "Acolyte I": "em", "Hobgoblin I": "thermal", "Hornet I": "kinetic", "Warrior I": "explosive" },
      minBalance: 10_000_000,
    },
    {
      name: "Algos piracy fit", hullTypeID: 32872,
      moduleTypeIDs: ["Damage Control I", "Drone Damage Amplifier I", "Shield Power Relay I", "Small Shield Extender I", "EM Shield Amplifier I", "Thermal Shield Amplifier I"],
      droneTypeIDs: ["Acolyte I", "Hobgoblin I", "Hornet I", "Warrior I", "Hobgoblin I"],
      droneDamageByName: { "Acolyte I": "em", "Hobgoblin I": "thermal", "Hornet I": "kinetic", "Warrior I": "explosive" },
      minBalance: 20_000_000,
    },
  ],
  sovereignty: [
    { name: "Tristan sovereignty fit", hullTypeID: 593, moduleTypeIDs: [34593], droneTypeIDs: [], cargoTypeIDs: Array(24).fill(16275), minBalance: 10_000_000 },
  ],
  logistics: [
    // Upwell medium structure packages are 8,000 m³. The Tayra has a 7,300 m³
    // base hold, four low slots, and a trained hull bonus; the inventory broker
    // still verifies the live hold before the package is loaded.
    { name: "Tayra structure hauler", hullTypeID: 649, moduleTypeIDs: [1319, 1319, 1319, 1319], minBalance: 25_000_000 },
  ],
  // Traders climb their own race's hauler line to the end of the tree: the
  // biggest T1 industrial, a Deep Space Transport, a Freighter, then a Jump
  // Freighter. nextShipUpgrade keeps each trader on its own race's rungs.
  // Freighters and Jump Freighters fly with an escort fleet
  // (playerBotFleetCommandRuntime.js).
  trade: [
    { name: "Tayra trade hauler", raceID: 1, tier: 1, hullTypeID: 649, moduleTypeIDs: [1319, 1319, 1319, 1319], minBalance: 10_000_000 },
    { name: "Mammoth trade hauler", raceID: 2, tier: 1, hullTypeID: 652, moduleTypeIDs: [1319, 1319, 1319, 1319, 1319], minBalance: 10_000_000 },
    { name: "Bestower trade hauler", raceID: 4, tier: 1, hullTypeID: 1944, moduleTypeIDs: [1319, 1319, 1319, 1319, 1319, 1319], minBalance: 10_000_000 },
    { name: "Iteron Mark V trade hauler", raceID: 8, tier: 1, hullTypeID: 657, moduleTypeIDs: [1319, 1319, 1319, 1319, 1319], minBalance: 10_000_000 },
    { name: "Bustard deep space transport", raceID: 1, tier: 2, hullTypeID: 12731, moduleTypeIDs: [], minBalance: 250_000_000 },
    { name: "Mastodon deep space transport", raceID: 2, tier: 2, hullTypeID: 12747, moduleTypeIDs: [], minBalance: 250_000_000 },
    { name: "Impel deep space transport", raceID: 4, tier: 2, hullTypeID: 12753, moduleTypeIDs: [], minBalance: 250_000_000 },
    { name: "Occator deep space transport", raceID: 8, tier: 2, hullTypeID: 12745, moduleTypeIDs: [], minBalance: 250_000_000 },
    { name: "Charon freighter", raceID: 1, tier: 3, hullTypeID: 20185, moduleTypeIDs: [], minBalance: 2_500_000_000 },
    { name: "Fenrir freighter", raceID: 2, tier: 3, hullTypeID: 20189, moduleTypeIDs: [], minBalance: 2_500_000_000 },
    { name: "Providence freighter", raceID: 4, tier: 3, hullTypeID: 20183, moduleTypeIDs: [], minBalance: 2_500_000_000 },
    { name: "Obelisk freighter", raceID: 8, tier: 3, hullTypeID: 20187, moduleTypeIDs: [], minBalance: 2_500_000_000 },
    { name: "Rhea jump freighter", raceID: 1, tier: 4, hullTypeID: 28844, moduleTypeIDs: [], minBalance: 12_000_000_000 },
    { name: "Nomad jump freighter", raceID: 2, tier: 4, hullTypeID: 28846, moduleTypeIDs: [], minBalance: 13_000_000_000 },
    { name: "Ark jump freighter", raceID: 4, tier: 4, hullTypeID: 28850, moduleTypeIDs: [], minBalance: 14_000_000_000 },
    { name: "Anshar jump freighter", raceID: 8, tier: 4, hullTypeID: 28848, moduleTypeIDs: [], minBalance: 12_000_000_000 },
  ],
});

const TRADE_RACES = new Set([1, 2, 4, 8]);

// A trader's race picks its hauler line; anyone else, Caldari.
function botRaceID(bot) {
  const character = getCharacterRecord(bot && bot.characterID) || {};
  const raceID = normalizePositiveInteger(bot && bot.raceID) || normalizePositiveInteger(character.raceID);
  return TRADE_RACES.has(raceID) ? raceID : 1;
}

// The rungs a pilot climbs for a role: the trade line is one race's haulers.
function allRoleRungs(role) {
  const base = (SHIP_LADDER[role] || []).map(resolveShipLadderRung).filter(Boolean);
  if (typeof fitDoctrines === "function" && fitDoctrines()) {
    return fitDoctrines().mergeRoleRungs(base, role).map(resolveShipLadderRung).filter(Boolean);
  }
  return base;
}

const REFIT_NON_REFITTABLE_HULL_IDS = Object.freeze(new Set([670, 33328, 588, 596, 601, 606]));
const REFIT_NON_REFITTABLE_GROUPS = Object.freeze(new Set([29, 31, 237]));
const RESTRICTED_CAPITAL_GATE_GROUPS_FALLBACK = Object.freeze(new Set([30, 485, 547, 659, 883, 1538, 4594, 5120]));
const SUPER_CAPITAL_GROUPS_FALLBACK = Object.freeze(new Set([30, 659]));
const STANDARD_CAPITAL_DOCK_GROUPS_FALLBACK = Object.freeze(new Set([485, 547, 1538, 883, 4594, 5120]));
const XL_DOCKABLE_STRUCTURE_TYPES = Object.freeze(new Set([35834, 40340]));
const CAPITAL_DOCKABLE_STRUCTURE_TYPES = Object.freeze(new Set([35833, 35834, 35827, 40340, 47512, 47513, 47514, 47515, 47516]));
const REFIT_ROLE_COMPAT = Object.freeze({
  security: new Set(["security", "piracy", "sovereignty"]),
  piracy: new Set(["piracy", "security"]),
  sovereignty: new Set(["sovereignty", "security"]),
  mining: new Set(["mining", "mining-command", "ore-hauler", "salvage"]),
  "mining-command": new Set(["mining-command"]),
  "ore-hauler": new Set(["ore-hauler"]),
  salvage: new Set(["salvage"]),
  trade: new Set(["trade"]),
  exploration: new Set(["exploration"]),
  logistics: new Set(["logistics", "logistics-fleet", "trade"]),
});
const REFIT_FITALL_GROUPS_BY_ROLE = Object.freeze({
  security: new Set([
    "Frigate", "Assault Frigate", "Destroyer", "Tactical Destroyer", "Command Destroyer",
    "Cruiser", "Combat Recon Ship", "Force Recon Ship", "Heavy Assault Cruiser",
    "Heavy Interdiction Cruiser", "Strategic Cruiser", "Flag Cruiser",
    "Combat Battlecruiser", "Attack Battlecruiser", "Command Ship",
    "Battleship", "Black Ops", "Marauder", "Logistics", "Logistics Frigate",
  ]),
  piracy: new Set([
    "Frigate", "Assault Frigate", "Interceptor", "Covert Ops", "Electronic Attack Ship", "Stealth Bomber",
    "Destroyer", "Tactical Destroyer", "Command Destroyer", "Interdictor",
    "Cruiser", "Combat Recon Ship", "Force Recon Ship", "Heavy Assault Cruiser",
    "Heavy Interdiction Cruiser", "Strategic Cruiser", "Flag Cruiser",
    "Combat Battlecruiser", "Attack Battlecruiser", "Command Ship",
    "Battleship", "Black Ops", "Marauder",
  ]),
  sovereignty: new Set([
    "Frigate", "Assault Frigate", "Interceptor", "Destroyer", "Cruiser",
    "Combat Battlecruiser", "Attack Battlecruiser", "Heavy Assault Cruiser", "Battleship",
  ]),
  mining: new Set(["Mining Barge", "Exhumer", "Expedition Frigate", "Industrial Command Ship", "Capital Industrial Ship"]),
  "mining-command": new Set(["Industrial Command Ship", "Capital Industrial Ship"]),
  trade: new Set(["Hauler", "Deep Space Transport", "Blockade Runner", "Freighter", "Jump Freighter"]),
  exploration: new Set(["Frigate", "Covert Ops", "Cruiser", "Strategic Cruiser"]),
});
const REFIT_GROUP_TIER = Object.freeze({
  Frigate: 1, "Assault Frigate": 2, Interceptor: 2, "Covert Ops": 2, "Electronic Attack Ship": 2, "Stealth Bomber": 2,
  Destroyer: 2, "Tactical Destroyer": 3, "Command Destroyer": 3, Interdictor: 2,
  Cruiser: 3, "Combat Recon Ship": 3, "Force Recon Ship": 3, "Heavy Assault Cruiser": 4,
  "Heavy Interdiction Cruiser": 4, "Strategic Cruiser": 4, "Flag Cruiser": 4,
  "Combat Battlecruiser": 4, "Attack Battlecruiser": 3, "Command Ship": 4,
  Battleship: 5, "Black Ops": 5, Marauder: 5, Logistics: 3, "Logistics Frigate": 1,
});
const SPECIAL_REFIT_ITEM_RE = /^(Imperial Navy|Federation Navy|Republic Fleet|Caldari Navy|Ammatar Navy|Khanid Navy|Syndicate|Thukker|Sisters|Sentient|Shadow Serpentis|Dread Guristas|True Sansha|Dark Blood|Arch Angel|Guristas|Serpentis|Sansha|Blood|Angel|Domination|Shadow|Mordu|CONCORD|Corpii|Centii|Pithi|Gisti|Coreli|Corelum|Centum|Pithum|Gistum|Corpum|Centus|Pith|Gist|Corpus)\b|\b[A-EX]-Type\b|'s Modified\b|'Guise'|Abyssal|Mutated/;
const T2_CHARGE_NAME_RE = /\b(Fury|Precision|Javelin|Rage|Void|Null|Spike|Barrage|Hail|Tremor|Quake|Scorch|Conflagration|Gleam|Aurora)\b|\s+II$/;

const AMMO_SUBSTITUTION_GROUPS = Object.freeze([
  Object.freeze([2514, 2516, 266, 2512]),        // Rockets: Inferno, Nova, Scourge, Mjolnir
  Object.freeze([211, 213, 210, 212]),           // Light Missiles
  Object.freeze([208, 206, 209, 207]),           // Heavy Missiles
  Object.freeze([204, 205, 203, 202]),           // Cruise Missiles
  Object.freeze([32440, 32438, 32436, 32442]),   // XL Cruise Missiles
  Object.freeze([184, 185, 183, 182]),           // Projectile S: Phased Plasma, EMP, Fusion, Titanium Sabot
  Object.freeze([192, 193, 191, 190]),           // Projectile M
  Object.freeze([200, 201, 199, 198]),           // Projectile L
  Object.freeze([17674, 17668, 17670, 17678]),   // Projectile XL
  Object.freeze([222, 218, 221, 220]),           // Hybrid S: Antimatter, Lead, Plutonium, Uranium
  Object.freeze([230, 226, 229, 228]),           // Hybrid M
  Object.freeze([238, 234, 237, 236]),           // Hybrid L
  Object.freeze([17648, 17654, 17656, 17662]),   // Hybrid XL
  Object.freeze([246, 242, 239, 244]),           // Laser Crystal S: Multifrequency, Standard, Radio, Xray
  Object.freeze([254, 250, 247, 252]),           // Laser Crystal M
  Object.freeze([262, 258, 255, 260]),           // Laser Crystal L
  Object.freeze([17686, 17690, 17688, 17694]),   // Laser Crystal XL
]);
const AMMO_SUBSTITUTION_BY_TYPE = (() => {
  const index = new Map();
  for (const group of AMMO_SUBSTITUTION_GROUPS) {
    for (const typeID of group) {
      index.set(typeID, group.filter((candidate) => candidate !== typeID));
    }
  }
  return index;
})();

const refitRungCache = new Map(); // `${role}:${hullTypeID}` -> rung | null
const refitFailureCooldown = new Map(); // `${charID}:${hullTypeID}` -> { count, untilMs }
let refitT1GroupIndexCache = { registry: null, byGroup: null, charges: null };
const refitStats = {
  refitModulesUnfitted: 0,
  refitsCleaned: 0,
  ammoSubstitutions: 0,
};

function runInvBrokerAdd(session, bindMethod, containerID, itemID, sourceLocationID, kwargs) {
  const inventory = getInventory();
  if (inventory && typeof inventory.runInventoryOperation === "function") {
    return inventory.runInventoryOperation(
      session,
      { method: bindMethod, args: [Number(containerID)] },
      { method: "Add", args: [Number(itemID), Number(sourceLocationID)], kwargs },
    );
  }
  const broker = new (require("../inventory/invBrokerService"))();
  const previous = session.currentBoundObjectID;
  let boundID = null;
  try {
    const bound = broker[`Handle_${bindMethod}`]([Number(containerID)], session, null);
    boundID = bound && bound.value && Array.isArray(bound.value.value) ? bound.value.value[0] : null;
    session.currentBoundObjectID = boundID;
    return broker.Handle_Add([Number(itemID), Number(sourceLocationID)], session, kwargs);
  } finally {
    session.currentBoundObjectID = previous;
    if (boundID && typeof broker._unbindInventoryObject === "function") {
      try { broker._unbindInventoryObject(boundID, session); } catch (_) {}
    }
  }
}

function isRestrictedCapitalHull(shipTypeID) {
  const id = normalizePositiveInteger(shipTypeID);
  if (!id) return false;
  try {
    const space = getSpace();
    if (space && typeof space.isRestrictedCapitalShip === "function") {
      return space.isRestrictedCapitalShip(id) === true;
    }
  } catch (_) { /* fallback below */ }
  try {
    const item = require("../inventory/itemTypeRegistry").resolveItemByTypeID(id);
    return RESTRICTED_CAPITAL_GATE_GROUPS_FALLBACK.has(normalizePositiveInteger(item && item.groupID));
  } catch (_) {
    return false;
  }
}

function isSuperCapitalHull(shipTypeID) {
  const id = normalizePositiveInteger(shipTypeID);
  if (!id) return false;
  try {
    const item = require("../inventory/itemTypeRegistry").resolveItemByTypeID(id);
    return SUPER_CAPITAL_GROUPS_FALLBACK.has(normalizePositiveInteger(item && item.groupID));
  } catch (_) {
    return false;
  }
}

function stationSecurityOf(stationID) {
  const sid = normalizePositiveInteger(stationID);
  if (!sid) return 1;
  const sysID = stationSystemID(sid);
  if (!sysID) return 1;
  const sys = worldData.getSolarSystemByID(sysID);
  return sys && Number.isFinite(Number(sys.security)) ? Number(sys.security) : 1;
}

function canShipDockAtStationID(stationID, shipTypeID, bot = null) {
  const sid = normalizePositiveInteger(stationID);
  if (!sid) return false;
  const char = bot ? (getCharacterRecord(bot.characterID) || {}) : {};
  const hullID = normalizePositiveInteger(shipTypeID || char.shipTypeID || (bot && bot.shipTypeID));
  let groupID = 0;
  if (hullID) {
    try {
      groupID = normalizePositiveInteger((require("../inventory/itemTypeRegistry").resolveItemByTypeID(hullID) || {}).groupID);
    } catch (_) { groupID = 0; }
  }
  const isSuper = SUPER_CAPITAL_GROUPS_FALLBACK.has(groupID);
  const isStdCap = STANDARD_CAPITAL_DOCK_GROUPS_FALLBACK.has(groupID) || (!isSuper && isRestrictedCapitalHull(hullID));
  const isAnyCap = isSuper || isStdCap;

  if (sid >= 1_000_000_000) {
    let structureState = null;
    try { structureState = require("../structure/structureState"); } catch (_) { structureState = null; }
    let structure = null;
    try {
      if (structureState && typeof structureState.getStructureByID === "function") {
        structure = structureState.getStructureByID(sid, { refresh: false });
      }
    } catch (_) { structure = null; }
    if (!structure && typeof worldData.getStructureByID === "function") {
      try { structure = worldData.getStructureByID(sid); } catch (_) { structure = null; }
    }
    if (!structure || structure.destroyedAt || structure.unanchoring || structure.dockable === false) {
      return false;
    }
    const stSysID = normalizePositiveInteger(structure.solarSystemID || structure.systemID);
    if (isAnyCap && stSysID) {
      try {
        const sys = worldData.getSolarSystemByID(stSysID);
        if (sys && Number.isFinite(Number(sys.security)) && Number(sys.security) >= 0.45) return false;
      } catch (_) { /* ignore */ }
    }
    const stType = normalizePositiveInteger(structure.typeID);
    if (hullID > 0) {
      try {
        if (structureState && typeof structureState.hasStructureOneWayUndockRestriction === "function") {
          if (structureState.hasStructureOneWayUndockRestriction(structure, hullID) === true) return false;
        } else if (isAnyCap && (stType === 35825 || stType === 35826 || (isSuper && stType === 35827))) {
          return false;
        }
        if (structureState && typeof structureState.canShipTypeDockAtStructure === "function") {
          const verdict = structureState.canShipTypeDockAtStructure(hullID, structure);
          if (typeof verdict === "boolean") return verdict;
          if (verdict && typeof verdict === "object") {
            if (verdict.success !== true) return false;
            if (verdict.data && verdict.data.oneWayUndock === true) return false;
            return true;
          }
        }
      } catch (_) { /* fallback below */ }
    }
    if (isSuper) return XL_DOCKABLE_STRUCTURE_TYPES.has(stType);
    if (isAnyCap) {
      if (stType === 35836) return groupID === 883;
      return CAPITAL_DOCKABLE_STRUCTURE_TYPES.has(stType);
    }
    return true;
  }

  // NPC station (< 1_000_000_000)
  if (isSuper) return false;
  if (isStdCap) {
    if (stationSecurityOf(sid) >= 0.45) return false;
  }
  return true;
}

function capitalSafeFallbackStation(bot, shipTypeID = 0, excludeStationID = 0) {
  const char = getCharacterRecord(bot && bot.characterID) || {};
  const hullID = normalizePositiveInteger(shipTypeID || char.shipTypeID || (bot && bot.shipTypeID));
  const corpID = normalizePositiveInteger(char.corporationID || (bot && bot.corporationID));
  const isSuper = isSuperCapitalHull(hullID);
  const excludeID = normalizePositiveInteger(excludeStationID);
  // 1. Owned/allied capital staging structure (or low/null staging via capitalRuntime)
  if (corpID) {
    try {
      const capRt = require("./playerBotCapitalRuntime");
      if (capRt && typeof capRt.findCapitalStagingLocation === "function") {
        const staged = normalizePositiveInteger(capRt.findCapitalStagingLocation(corpID, hullID, isSuper ? "super" : "dread"));
        if (staged && staged !== excludeID && stationSecurityOf(staged) < 0.45 && canShipDockAtStationID(staged, hullID, bot)) return staged;
      }
    } catch (_) { /* next */ }
    try {
      const hb = require("./playerBotHomeBaseRuntime").getHomeBase(corpID);
      const hbStation = normalizePositiveInteger(hb && hb.stationID);
      if (hbStation && hbStation !== excludeID && stationSecurityOf(hbStation) < 0.45 && canShipDockAtStationID(hbStation, hullID, bot)) {
        return hbStation;
      }
    } catch (_) { /* next */ }
  }
  // 2. Current docked station/structure if in low/null and dockable for this hull
  const currentStation = normalizePositiveInteger(char.stationID || char.structureID);
  if (currentStation && currentStation !== excludeID && stationSecurityOf(currentStation) < 0.45 && canShipDockAtStationID(currentStation, hullID, bot)) {
    return currentStation;
  }
  // 3. Local low/null NPC station (standard capitals only, never supers/titans)
  const currentSystemID = normalizePositiveInteger(char.solarSystemID);
  if (!isSuper && currentSystemID) {
    const sys = worldData.getSolarSystemByID(currentSystemID);
    if (sys && Number(sys.security) < 0.45) {
      const stations = (typeof worldData.getStationsForSystem === "function" ? worldData.getStationsForSystem(currentSystemID) : []) || [];
      const first = stations
        .map((s) => normalizePositiveInteger(s && (s.stationID || s.itemID)))
        .filter((sid) => sid && sid !== excludeID && canShipDockAtStationID(sid, hullID, bot))
        .sort((a, b) => a - b)[0];
      if (first) return first;
    }
  }
  return 0;
}

async function rerouteUndockableStation(operation, bot, badStationID, reason = "SHIP_TOO_LARGE_FOR_STRUCTURE", store = OPERATION_STORE) {
  const badID = normalizePositiveInteger(badStationID);
  const char = getCharacterRecord(bot && bot.characterID) || {};
  const currentDockedStationID = normalizePositiveInteger(char.stationID || char.structureID);
  const fallbackID = normalizePositiveInteger(
    findThreatEvacuationStation(bot, { excludeStationID: badID }),
  );
  if (operation.routeTaskID) {
    try { clearRouteTask(operation, { flush: false }); } catch (_) { /* ignore */ }
  }
  operation.routeTaskID = null;
  if (operation.simHop) delete operation.simHop;
  const saveOp = async () => {
    if (store && typeof store.saveDurable === "function") await store.saveDurable(operation);
    else if (store && typeof store.save === "function") store.save(operation);
    else await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  };

  if (operation.threatRetreat && (!badID || normalizePositiveInteger(operation.threatRetreat.destinationStationID) === badID)) {
    if (fallbackID && fallbackID !== badID) {
      operation.threatRetreat.destinationStationID = fallbackID;
      delete operation.threatRetreat.retryAtMs;
      record(operation, `Rerouting evacuation from undockable structure ${badID} (${reason}) to ${fallbackID}.`);
      await saveOp();
      return { delayMs: STEP_DELAY_MS, rerouted: true, fallbackID };
    }
    operation.threatRetreat.destinationStationID = null;
    operation.threatRetreat.retryAtMs = Date.now() + 30_000;
    record(operation, `Destination ${badID} cannot dock this ship (${reason}) and no safe fallback station is available; holding 30s.`);
    await saveOp();
    return { delayMs: 30_000, rerouted: false, fallbackID: 0 };
  }

  if (operation.kind === "relocate") {
    if (fallbackID && fallbackID !== badID && fallbackID !== currentDockedStationID) {
      operation.destinationStationID = fallbackID;
      operation.homeStationID = fallbackID;
      operation.destinationSystemID = stationSystemID(fallbackID) || operation.destinationSystemID;
      record(operation, `Rerouting relocation from undockable structure ${badID} (${reason}) to ${fallbackID}.`);
      await saveOp();
      return { delayMs: STEP_DELAY_MS, rerouted: true, fallbackID };
    }
    const finishMsg = currentDockedStationID
      ? `Relocation complete: ship cannot dock at ${badID} (${reason}); staying safely docked at ${currentDockedStationID}.`
      : `Relocation complete: destination ${badID} cannot dock this ship (${reason}) and no alternate dockable station was found.`;
    return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, finishMsg);
  }

  if (badID && normalizePositiveInteger(operation.homeStationID) === badID && fallbackID && fallbackID !== badID) {
    operation.homeStationID = fallbackID;
    record(operation, `Updated homeStationID from undockable structure ${badID} (${reason}) to ${fallbackID}.`);
    await saveOp();
    return { delayMs: STEP_DELAY_MS, rerouted: true, fallbackID };
  }

  if (badID && normalizePositiveInteger(operation.marketStationID) === badID && fallbackID && fallbackID !== badID) {
    operation.marketStationID = fallbackID;
    record(operation, `Updated marketStationID from undockable structure ${badID} (${reason}) to ${fallbackID}.`);
    await saveOp();
    return { delayMs: STEP_DELAY_MS, rerouted: true, fallbackID };
  }

  return null;
}

function isRefittableActiveHull(hullTypeID) {
  const id = normalizePositiveInteger(hullTypeID);
  if (!id || REFIT_NON_REFITTABLE_HULL_IDS.has(id)) return false;
  try {
    const info = require("../inventory/itemTypeRegistry").resolveItemByTypeID(id) || {};
    if (Number(info.categoryID) && Number(info.categoryID) !== 6) return false;
    if (REFIT_NON_REFITTABLE_GROUPS.has(Number(info.groupID))) return false;
  } catch (_) {}
  return true;
}

function isMasterFitRoleCompatible(role, fitRole) {
  const allowed = REFIT_ROLE_COMPAT[String(role || "")];
  return Boolean(allowed && allowed.has(String(fitRole || "")));
}

function noteRefitFailure(characterID, hullTypeID, now = Date.now()) {
  const cid = normalizePositiveInteger(characterID);
  const hid = normalizePositiveInteger(hullTypeID);
  if (!cid || !hid) return;
  const key = `${cid}:${hid}`;
  const prev = refitFailureCooldown.get(key) || { count: 0, untilMs: 0 };
  const count = prev.count + 1;
  const delayMs = count === 1 ? 15 * 60_000 : count === 2 ? 60 * 60_000 : 4 * 60 * 60_000;
  refitFailureCooldown.set(key, { count, untilMs: now + delayMs });
  if (refitFailureCooldown.size > 4096) refitFailureCooldown.delete(refitFailureCooldown.keys().next().value);
}

function clearRefitFailure(characterID, hullTypeID) {
  const cid = normalizePositiveInteger(characterID);
  const hid = normalizePositiveInteger(hullTypeID);
  if (!cid || !hid) return;
  refitFailureCooldown.delete(`${cid}:${hid}`);
}

function isRefitBackedOff(characterID, hullTypeID, now = Date.now()) {
  const cid = normalizePositiveInteger(characterID);
  const hid = normalizePositiveInteger(hullTypeID);
  if (!cid || !hid) return false;
  const entry = refitFailureCooldown.get(`${cid}:${hid}`);
  if (entry && entry.untilMs > now) return true;
  try {
    if (typeof doctrineMissed === "function" && doctrineMissed(cid, hid)) return true;
  } catch (_) {}
  return false;
}

function refitJitaPriceOf(typeID) {
  try {
    const eco = require("./playerBotEconomyRuntime");
    if (eco && typeof eco.getJitaReferencePrice === "function") {
      const p = Number(eco.getJitaReferencePrice(normalizePositiveInteger(typeID)));
      return Number.isFinite(p) && p > 0 ? p : 0;
    }
  } catch (_) {}
  return 0;
}

function isPureRefitT1(typeID, registry, fitting) {
  const id = normalizePositiveInteger(typeID);
  if (!id) return false;
  const info = registry.resolveItemByTypeID(id) || {};
  const name = String(info.name || "");
  if (!name || SPECIAL_REFIT_ITEM_RE.test(name) || /^'(?:Augmented|Integrated|Dunk)'\s+/i.test(name) || /\s+II$/.test(name)) return false;
  let mg = Number(info.metaGroupID) || 0;
  try {
    const dmg = Number(fitting && fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(id, "metaGroupID"));
    if (Number.isFinite(dmg) && dmg > 0) mg = dmg;
  } catch (_) {}
  if (mg !== 0 && mg !== 1) return false;
  try {
    const tl = Number(fitting && fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(id, "techLevel"));
    if (Number.isFinite(tl) && tl > 1) return false;
  } catch (_) {}
  return true;
}

function getRefitT1Indexes(registry, fitting) {
  if (refitT1GroupIndexCache.registry === registry && refitT1GroupIndexCache.byGroup) {
    return refitT1GroupIndexCache;
  }
  const byGroup = new Map();
  const charges = [];
  try {
    const all = typeof registry.listItemTypes === "function" ? registry.listItemTypes() : [];
    for (const item of all || []) {
      if (!item || item.published === false) continue;
      const tid = normalizePositiveInteger(item.typeID);
      const gid = normalizePositiveInteger(item.groupID);
      if (!tid || !gid || !isPureRefitT1(tid, registry, fitting)) continue;
      if (!byGroup.has(gid)) byGroup.set(gid, []);
      byGroup.get(gid).push(item);
      if (Number(item.categoryID) === 8 && !T2_CHARGE_NAME_RE.test(String(item.name || ""))) {
        charges.push(item);
      }
    }
  } catch (_) {}
  refitT1GroupIndexCache = { registry, byGroup, charges };
  return refitT1GroupIndexCache;
}

function stripSpecialRefitPrefixes(rawName) {
  return String(rawName || "")
    .replace(/^[A-Z][\w-]*(?:\s+[\w-]+)*'s Modified\s+/, "")
    .replace(/^'(?:Augmented|Integrated|Dunk)'\s+/i, "")
    .replace(/^(Imperial Navy|Federation Navy|Republic Fleet|Caldari Navy|Ammatar Navy|Khanid Navy|Syndicate|Thukker|Sisters|Sentient|Shadow Serpentis|Dread Guristas|True Sansha|Dark Blood|Arch Angel|Guristas|Serpentis|Sansha|Blood|Angel|Domination|Shadow|Mordu's|CONCORD Modified|CONCORD|Corpii|Centii|Pithi|Gisti|Coreli|Corelum|Centum|Pithum|Gistum|Corpum|Centus|Pith|Gist|Corpus|Core)\s+/, "")
    .replace(/^[A-EX]-Type\s+/, "")
    .replace(/\s+'Guise'\s+/, " ")
    .replace(/\bAbyssal\s+/g, "")
    .replace(/\s+(I|II|III|IV)$/, "")
    .trim();
}

function toRefitT1Type(typeID, registry, fitting, catalog) {
  const originalID = normalizePositiveInteger(typeID);
  if (!originalID) return 0;
  let current = originalID;
  try {
    if (catalog && typeof catalog.plainTypeOf === "function") {
      const plain = normalizePositiveInteger(catalog.plainTypeOf(originalID));
      if (plain) current = plain;
    }
  } catch (_) {}
  if (isPureRefitT1(current, registry, fitting)) {
    const curPrice = refitJitaPriceOf(current);
    if (curPrice > 0 || refitJitaPriceOf(originalID) <= 0) return current;
  }
  const item = registry.resolveItemByTypeID(current) || registry.resolveItemByTypeID(originalID) || {};
  const groupID = normalizePositiveInteger(item.groupID);
  const isDrone = Number(item.categoryID) === 18;
  const base = stripSpecialRefitPrefixes(item.name || "");
  if (base && typeof registry.resolveItemByName === "function") {
    for (const candidateName of [`${base} I`, base]) {
      try {
        const hit = registry.resolveItemByName(candidateName, { exactOnly: true });
        const candID = hit && hit.success === true ? normalizePositiveInteger(hit.match && hit.match.typeID) : 0;
        if (!candID) continue;
        const candInfo = registry.resolveItemByTypeID(candID) || {};
        if (groupID && normalizePositiveInteger(candInfo.groupID) !== groupID) continue;
        if (isPureRefitT1(candID, registry, fitting)) return candID;
      } catch (_) {}
    }
  }
  if (groupID) {
    let groupCandidates = getRefitT1Indexes(registry, fitting).byGroup.get(groupID) || [];
    if (isDrone && groupCandidates.length) {
      const targetVol = Number(item.volume) || 0;
      const targetBw = Number(fitting && fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(originalID, "droneBandwidthUsed")) || 0;
      const sized = groupCandidates.filter((cand) => {
        const candVol = Number(cand.volume) || 0;
        const candBw = Number(fitting && fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(cand.typeID, "droneBandwidthUsed")) || 0;
        if (targetVol > 0 && candVol > targetVol) return false;
        if (targetBw > 0 && candBw > targetBw) return false;
        return true;
      });
      if (sized.length) groupCandidates = sized;
    }
    if (groupCandidates.length) {
      const words = base ? base.split(/\s+/) : [];
      const targetVol = isDrone ? (Number(item.volume) || 0) : 0;
      let best = null;
      for (const cand of groupCandidates) {
        const candID = normalizePositiveInteger(cand.typeID);
        const otherWords = String(cand.name || "").replace(/\s+I$/, "").split(/\s+/);
        let shared = 0;
        while (shared < words.length && shared < otherWords.length &&
          words[words.length - 1 - shared] === otherWords[otherWords.length - 1 - shared]) {
          shared += 1;
        }
        const leadMatch = words.length > 0 && otherWords.length > 0 && words[0] === otherWords[0] ? 6 : 0;
        const hasJita = refitJitaPriceOf(candID) > 0 ? 1 : 0;
        const volBonus = isDrone && targetVol > 0 && Number(cand.volume) === targetVol ? 8 : 0;
        const score = shared * 10 + leadMatch + volBonus + (shared === otherWords.length && shared > 0 ? 5 : 0) - Math.abs(otherWords.length - shared) + hasJita * 2;
        if ((shared > 0 || isDrone) && (!best || score > best.score)) best = { id: candID, score };
      }
      if (best) return best.id;
      const seededFirst = groupCandidates.find((c) => refitJitaPriceOf(c.typeID) > 0) || groupCandidates[0];
      if (seededFirst) return normalizePositiveInteger(seededFirst.typeID);
    }
  }
  return current;
}

function refitMetaLevelOf(typeID, fitting) {
  try {
    if (fitting && typeof fitting.getTypeAttributeValue === "function") {
      const ml = fitting.getTypeAttributeValue(normalizePositiveInteger(typeID), "metaLevelOld");
      if (ml !== null && ml !== undefined && Number.isFinite(Number(ml))) return Number(ml);
      const ml2 = fitting.getTypeAttributeValue(normalizePositiveInteger(typeID), "metaLevel");
      if (ml2 !== null && ml2 !== undefined && Number.isFinite(Number(ml2))) return Number(ml2);
    }
  } catch (_) {}
  return 0;
}

function isMetaOrHigherRefitModule(typeID, registry, fitting) {
  if (!isPureRefitT1(typeID, registry, fitting)) return true;
  return refitMetaLevelOf(typeID, fitting) > 0;
}

// Pure-T1 stocked module/drone normalizer used by substitutePurchasableUpgradeModule
// when MODULE_SUBSTITUTIONS / techOneVariant do not yield a stocked candidate.
function resolveSeededT1Module(bot, missingID, economy) {
  const id = normalizePositiveInteger(missingID);
  if (!id || !economy || (typeof economy.listSellOffers !== "function" && typeof economy.hasSellOffer !== "function")) return 0;
  let registry = null;
  let fitting = null;
  let catalog = null;
  try { registry = require("../inventory/itemTypeRegistry"); } catch (_) { return 0; }
  try { fitting = require("../fitting/liveFittingState"); } catch (_) { fitting = null; }
  try { catalog = require("./playerBotFitCatalogRuntime"); } catch (_) { catalog = null; }
  if (!registry || typeof registry.resolveItemByTypeID !== "function") return 0;
  const item = registry.resolveItemByTypeID(id);
  if (!item || !item.name || !isMetaOrHigherRefitModule(id, registry, fitting)) return 0;
  const groupID = normalizePositiveInteger(item.groupID);
  const isDrone = Number(item.categoryID) === 18;
  const base = stripSpecialRefitPrefixes(item.name);
  const candidates = [];
  const pushCand = (candID) => {
    const n = normalizePositiveInteger(candID);
    if (n > 0 && n !== id && !candidates.includes(n)) candidates.push(n);
  };
  if (base && typeof registry.resolveItemByName === "function") {
    for (const candidateName of [`${base} I`, base]) {
      try {
        const hit = registry.resolveItemByName(candidateName, { exactOnly: true });
        const candID = hit && hit.success === true ? normalizePositiveInteger(hit.match && hit.match.typeID) : 0;
        if (!candID) continue;
        const candInfo = registry.resolveItemByTypeID(candID) || {};
        if (groupID && normalizePositiveInteger(candInfo.groupID) !== groupID) continue;
        if (isPureRefitT1(candID, registry, fitting) && refitMetaLevelOf(candID, fitting) <= 0) pushCand(candID);
      } catch (_) {}
    }
  }
  const mapped = toRefitT1Type(id, registry, fitting, catalog);
  if (mapped && mapped !== id && isPureRefitT1(mapped, registry, fitting)) {
    const mappedInfo = registry.resolveItemByTypeID(mapped) || {};
    if (!groupID || normalizePositiveInteger(mappedInfo.groupID) === groupID) pushCand(mapped);
  }
  if (groupID) {
    const groupCandidates = getRefitT1Indexes(registry, fitting).byGroup.get(groupID) || [];
    if (groupCandidates.length) {
      const words = base ? base.split(/\s+/) : [];
      const targetVol = isDrone ? (Number(item.volume) || 0) : 0;
      const targetBw = isDrone ? (Number(fitting && fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(id, "droneBandwidthUsed")) || 0) : 0;
      const scored = [];
      for (const cand of groupCandidates) {
        const candID = normalizePositiveInteger(cand.typeID);
        if (!candID || candID === id) continue;
        if (isDrone) {
          const candVol = Number(cand.volume) || 0;
          const candBw = Number(fitting && fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(candID, "droneBandwidthUsed")) || 0;
          if (targetVol > 0 && candVol > targetVol) continue;
          if (targetBw > 0 && candBw > targetBw) continue;
        }
        const otherWords = String(cand.name || "").replace(/\s+I$/, "").split(/\s+/);
        let shared = 0;
        while (shared < words.length && shared < otherWords.length &&
          words[words.length - 1 - shared] === otherWords[otherWords.length - 1 - shared]) {
          shared += 1;
        }
        const leadMatch = words.length > 0 && otherWords.length > 0 && words[0] === otherWords[0] ? 6 : 0;
        const ml0Bonus = refitMetaLevelOf(candID, fitting) <= 0 ? 4 : 0;
        let droneSizeBonus = 0;
        if (isDrone) {
          const candVol = Number(cand.volume) || 0;
          const candBw = Number(fitting && fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(candID, "droneBandwidthUsed")) || 0;
          if (targetVol > 0 && candVol === targetVol) droneSizeBonus += 8;
          if (targetBw > 0 && candBw === targetBw) droneSizeBonus += 8;
        }
        const score = shared * 10 + leadMatch + ml0Bonus + droneSizeBonus + (shared === otherWords.length && shared > 0 ? 5 : 0) - Math.abs(otherWords.length - shared);
        if (shared > 0 || isDrone) scored.push({ id: candID, score });
      }
      scored.sort((a, b) => b.score - a.score || a.id - b.id);
      for (const entry of scored) pushCand(entry.id);
    }
  }
  for (const cand of candidates) {
    if (typeof hasSkills === "function" && typeof requiredSkillsForType === "function" &&
        !hasSkills(bot, requiredSkillsForType(cand))) {
      continue;
    }
    let stocked = false;
    try {
      stocked = typeof economy.hasSellOffer === "function"
        ? economy.hasSellOffer(cand)
        : (economy.listSellOffers(cand) || []).some((offer) => Number(offer && offer.quantity) > 0);
    } catch (_) { stocked = false; }
    if (stocked) {
      return cand;
    }
  }
  return 0;
}

const NAKED_TRADE_HULL_GROUPS = Object.freeze(new Set([28, 380, 513, 902, 1202]));
const NAKED_MINING_HULL_GROUPS = Object.freeze(new Set([463, 543, 883, 941, 1283]));

function isRoleNaturalForHull(role, hullTypeID) {
  const r = String(role || "");
  const hid = normalizePositiveInteger(hullTypeID);
  if (!hid) return false;
  let groupID = 0;
  try { groupID = normalizePositiveInteger((require("../inventory/itemTypeRegistry").resolveItemByTypeID(hid) || {}).groupID); } catch (_) { groupID = 0; }
  if (!groupID) return false;
  if (NAKED_TRADE_HULL_GROUPS.has(groupID)) return r === "trade" || r === "logistics";
  if (NAKED_MINING_HULL_GROUPS.has(groupID) || hid === 32880) return r === "mining" || r === "mining-command";
  return r === "security" || r === "piracy" || r === "sovereignty" || r === "exploration";
}

function isActiveHullCompletelyNaked(bot, character = null) {
  const char = character || (getCharacterRecord(bot && bot.characterID) || {});
  const shipID = normalizePositiveInteger(char.shipID);
  const hullID = normalizePositiveInteger(char.shipTypeID || (bot && bot.shipTypeID));
  if (!shipID || !hullID || !isRefittableActiveHull(hullID)) return false;
  try {
    const itemStore = require("../inventory/itemStore");
    const registry = require("../inventory/itemTypeRegistry");
    const items = typeof listItemsAtLocation === "function"
      ? listItemsAtLocation(itemStore, bot.characterID, shipID)
      : (itemStore.listCharacterItems(bot.characterID, { locationID: shipID }) || []);
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item) continue;
      const flagID = Number(item.flagID) || 0;
      if (flagID < 11 || flagID > 34) continue;
      const catID = item.categoryID !== undefined
        ? Number(item.categoryID)
        : Number((registry.resolveItemByTypeID(Number(item.typeID)) || {}).categoryID);
      if (catID !== 8) return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

function isAutoTargetingMissile(item) {
  if (!item) return false;
  const gid = normalizePositiveInteger(item.groupID);
  if (gid === 394 || gid === 395 || gid === 396) return true;
  return /\bAuto-Targeting\b|\bF\.O\.F\./i.test(String(item.name || ""));
}

function buildRefitT1WeaponAmmo(hullTypeID, moduleTypeIDs, registry, fitting) {
  const out = [];
  if (!fitting || typeof fitting.typeHasEffectName !== "function" || typeof fitting.isChargeCompatibleWithModule !== "function") {
    return out;
  }
  const weapons = [...new Set((moduleTypeIDs || []).filter((id) => {
    try { return fitting.typeHasEffectName(id, "turretFitted") || fitting.typeHasEffectName(id, "launcherFitted"); } catch (_) { return false; }
  }))];
  if (!weapons.length) return out;
  const allCharges = getRefitT1Indexes(registry, fitting).charges || [];
  if (!allCharges.length) return out;
  const hullCap = Number(fitting.getTypeAttributeValue && fitting.getTypeAttributeValue(hullTypeID, "capacity")) ||
    Number((registry.resolveItemByTypeID(hullTypeID) || {}).capacity) || 400;
  const budgetPerWeapon = Math.max(20, (hullCap * 0.45) / weapons.length);
  for (const weaponID of weapons) {
    let compat = allCharges.filter((c) => {
      try { return fitting.isChargeCompatibleWithModule(weaponID, normalizePositiveInteger(c.typeID)) === true; } catch (_) { return false; }
    });
    if (!compat.length) continue;
    const nonFof = compat.filter((c) => !isAutoTargetingMissile(c));
    if (nonFof.length) compat = nonFof;
    compat.sort((a, b) => {
      const aJita = refitJitaPriceOf(a.typeID) > 0 ? 1 : 0;
      const bJita = refitJitaPriceOf(b.typeID) > 0 ? 1 : 0;
      if (aJita !== bJita) return bJita - aJita;
      return String(a.name || "").localeCompare(String(b.name || ""));
    });
    const pick = compat[0];
    const isCrystal = Number(pick.groupID) === 86;
    const guns = (moduleTypeIDs || []).filter((id) => Number(id) === Number(weaponID)).length;
    const vol = Math.max(0.001, Number(pick.volume) || 0.01);
    const desired = isCrystal ? Math.max(4, guns + 2) : Math.max(200, Math.min(2_000, guns * 300));
    const maxByVol = Math.max(1, Math.floor(budgetPerWeapon / vol));
    const qty = Math.max(1, Math.min(desired, maxByVol));
    out.push({ typeID: normalizePositiveInteger(pick.typeID), quantity: qty, ammunition: true });
  }
  return out;
}

// Hull-agnostic cached refit rung resolver for off-ladder / cross-race /
// cross-branch / forgotten-catalog hulls.
function resolveRefitRungForHull(role, hullTypeID) {
  const hid = normalizePositiveInteger(hullTypeID);
  const roleKey = String(role || "security");
  if (!hid || !isRefittableActiveHull(hid)) return null;
  const cacheKey = `${roleKey}:${hid}`;
  if (refitRungCache.has(cacheKey)) return refitRungCache.get(cacheKey);
  let resolved = null;

  // Priority 1: playerBotFitResolver.getMasterFitForHull (race/branch-agnostic)
  try {
    const resolver = require("./playerBotFitResolver");
    if (resolver && typeof resolver.getMasterFitForHull === "function") {
      const master = resolver.getMasterFitForHull(roleKey, hid);
      if (master && normalizePositiveInteger(master.hullTypeID) === hid &&
          isMasterFitRoleCompatible(roleKey, master.role) &&
          Array.isArray(master.moduleTypeIDs) && master.moduleTypeIDs.length > 0) {
        resolved = Object.freeze({ ...master, minBalance: 0, refitResolved: true });
      }
    }
  } catch (_) { /* try fitall */ }

  // Priority 2: fitall.json via playerBotFitCatalogRuntime._testing.index()
  if (!resolved) {
    try {
      const catalog = require("./playerBotFitCatalogRuntime");
      const index = catalog && catalog._testing && typeof catalog._testing.index === "function"
        ? catalog._testing.index() : null;
      const rungForFn = catalog && catalog._testing && typeof catalog._testing.rungFor === "function"
        ? catalog._testing.rungFor : null;
      const allowedGroups = REFIT_FITALL_GROUPS_BY_ROLE[roleKey];
      if (index && rungForFn && allowedGroups) {
        const registry = require("../inventory/itemTypeRegistry");
        const fitting = require("../fitting/liveFittingState");
        const catalogRole = roleKey === "sovereignty" ? "security" : roleKey;
        outer: for (const groupName of allowedGroups) {
          const entries = (index.get(groupName) || []).filter((e) => normalizePositiveInteger(e && e.shipTypeID) === hid);
          if (!entries.length) continue;
          const tier = REFIT_GROUP_TIER[groupName] || 3;
          for (const entry of entries.slice(0, 6)) {
            const raw = rungForFn(entry.index, tier, catalogRole, { plain: true }) || rungForFn(entry.index, tier, catalogRole);
            if (!raw || !(raw.moduleTypeIDs && raw.moduleTypeIDs.length)) continue;
            let commandBurstsKept = 0;
            const keepMod = (tid) => {
              const gid = normalizePositiveInteger((registry.resolveItemByTypeID(tid) || {}).groupID);
              if (gid === 1770) {
                if (commandBurstsKept >= 1) return false;
                commandBurstsKept += 1;
              }
              return true;
            };
            const normSlotPlan = Array.isArray(raw.fitSlotPlan) && raw.fitSlotPlan.length
              ? raw.fitSlotPlan
                .map((slot) => ({ ...slot, typeID: toRefitT1Type(slot.typeID, registry, fitting, catalog) }))
                .filter((slot) => slot.typeID > 0 && keepMod(slot.typeID))
              : null;
            const normModuleTypeIDs = normSlotPlan
              ? normSlotPlan.map((slot) => slot.typeID)
              : (raw.moduleTypeIDs || []).map((id) => toRefitT1Type(id, registry, fitting, catalog)).filter((id) => id > 0 && keepMod(id));
            if (!normModuleTypeIDs.length) continue;
            const normDroneTypeIDs = (raw.droneTypeIDs || []).map((id) => toRefitT1Type(id, registry, fitting, catalog)).filter(Boolean);
            const normFighterTypeIDs = (raw.fighterTypeIDs || []).map((id) => toRefitT1Type(id, registry, fitting, catalog)).filter(Boolean);
            const weaponAmmo = buildRefitT1WeaponAmmo(hid, normModuleTypeIDs, registry, fitting);
            const hullInfo = registry.resolveItemByTypeID(hid) || {};
            resolved = Object.freeze({
              ...raw,
              name: `${hullInfo.name || raw.name || `Ship ${hid}`} (T1 refit)`,
              hullTypeID: hid,
              moduleTypeIDs: Object.freeze(normModuleTypeIDs),
              ...(normSlotPlan ? { fitSlotPlan: Object.freeze(normSlotPlan) } : {}),
              droneTypeIDs: Object.freeze(normDroneTypeIDs),
              fighterTypeIDs: Object.freeze(normFighterTypeIDs),
              cargoTypeIDs: Object.freeze([]),
              fitCargoPlan: Object.freeze(weaponAmmo),
              minBalance: 0,
              maxSiteDifficulty: Math.max(1, Number(raw.maxSiteDifficulty) || tier),
              tier,
              refitResolved: true,
              plain: true,
            });
            break outer;
          }
        }
      }
    } catch (_) { resolved = null; }
  }

  if (refitRungCache.size > 1024) refitRungCache.delete(refitRungCache.keys().next().value);
  refitRungCache.set(cacheKey, resolved);
  return resolved;
}

// A fitted utility charge (e.g. a script) is not spare cargo.
function isLoadedWeaponCharge(item, fitting) {
  const flag = Number(item.flagID);
  return flag >= 27 && flag <= 34 && fitting.isFittedChargeItem(item);
}

function upgradeCargoUnits(bot, shipID, typeID, savedAmmo = false) {
  if (!shipID) return 0;
  const store = require("../inventory/itemStore");
  const fitting = require("../fitting/liveFittingState");
  const inventory = getInventory();
  return listItemsAtLocation(store, bot.characterID, shipID, null, typeID)
    .filter(item => Number(item.typeID) === Number(typeID) && (item.flagID === store.ITEM_FLAGS.CARGO_HOLD ||
      (savedAmmo ? fitting.isFittedChargeItem(item) : isLoadedWeaponCharge(item, fitting))))
    .reduce((total, item) => total + inventory.unitsOf(item), 0);
}

function collectOnShipPartCounts(bot, rung, activeShip = null) {
  const counts = new Map();
  const char = activeShip || getCharacterRecord(bot && bot.characterID) || {};
  const shipID = normalizePositiveInteger(char.shipID);
  if (!shipID || normalizePositiveInteger(char.shipTypeID) !== normalizePositiveInteger(rung && rung.hullTypeID)) {
    return counts;
  }
  const itemStore = require("../inventory/itemStore");
  const fitting = require("../fitting/liveFittingState");
  const inventory = getInventory();
  const items = typeof listItemsAtLocation === "function"
    ? listItemsAtLocation(itemStore, bot.characterID, shipID)
    : (itemStore.listCharacterItems(bot.characterID, { locationID: shipID }) || []);
  const plannedMods = (rung.moduleTypeIDs || []).map(Number).filter(Boolean);
  const remainingPlanned = [...plannedMods];
  for (const item of items) {
    if (!item) continue;
    const typeID = Number(item.typeID) || 0;
    const flagID = Number(item.flagID) || 0;
    if (!typeID) continue;
    if (fitting.isFittedModuleItem(item)) {
      let idx = remainingPlanned.indexOf(typeID);
      if (idx < 0) idx = remainingPlanned.findIndex((base) => isFitVariantMatch(base, typeID));
      const credited = idx >= 0 ? remainingPlanned.splice(idx, 1)[0] : typeID;
      counts.set(credited, (counts.get(credited) || 0) + 1);
    } else if (flagID === itemStore.ITEM_FLAGS.DRONE_BAY ||
        flagID === itemStore.ITEM_FLAGS.FIGHTER_BAY ||
        flagID === itemStore.ITEM_FLAGS.CARGO_HOLD ||
        isLoadedWeaponCharge(item, fitting)) {
      counts.set(typeID, (counts.get(typeID) || 0) + inventory.unitsOf(item));
    }
  }
  return counts;
}

function computeReplenishLocalCoverage(bot, rung, stationID, shipCounts = null) {
  const needs = getUpgradePackageNeeds(rung);
  if (!needs.length) {
    return { totalMissingAfterShip: 0, totalMissingAfterHangar: 0, totalLocalHangarUsable: 0, allCoveredLocally: true, missingNeeds: [] };
  }
  const onShip = shipCounts || collectOnShipPartCounts(bot, rung);
  const inventory = getInventory();
  const sid = normalizePositiveInteger(stationID);
  let totalMissingAfterShip = 0;
  let totalMissingAfterHangar = 0;
  let totalLocalHangarUsable = 0;
  const missingNeeds = [];
  for (const { typeID, quantity } of needs) {
    const tid = normalizePositiveInteger(typeID);
    const qty = Math.max(1, Math.trunc(Number(quantity) || 1));
    const shipHave = Number(onShip.get(tid)) || 0;
    const afterShip = Math.max(0, qty - shipHave);
    totalMissingAfterShip += afterShip;
    const hangarHave = sid > 0 ? Math.max(0, Number(inventory.countHangar(bot, sid, tid)) || 0) : 0;
    const usableLocal = Math.min(afterShip, hangarHave);
    totalLocalHangarUsable += usableLocal;
    const remaining = Math.max(0, afterShip - usableLocal);
    totalMissingAfterHangar += remaining;
    if (remaining > 0) missingNeeds.push({ typeID: tid, quantity: remaining });
  }
  return {
    totalMissingAfterShip,
    totalMissingAfterHangar,
    totalLocalHangarUsable,
    allCoveredLocally: totalMissingAfterHangar === 0,
    missingNeeds,
  };
}

function fitLocalHangarPartsInPlace(operation, bot, stationID) {
  const sid = normalizePositiveInteger(stationID);
  if (!sid || !operation || operation.replenishOnly !== true) return 0;
  const char = getCharacterRecord(bot && bot.characterID) || {};
  const shipID = normalizePositiveInteger(char.shipID);
  if (!shipID || normalizePositiveInteger(char.shipTypeID) !== normalizePositiveInteger(operation.hullTypeID)) return 0;
  if (normalizePositiveInteger(char.stationID || char.structureID) !== sid) return 0;
  const session = getSpace().getActorSession(bot);
  if (!session || normalizePositiveInteger(session.shipID) !== shipID) return 0;
  const itemStore = require("../inventory/itemStore");
  const fitting = require("../fitting/liveFittingState");
  const registry = require("../inventory/itemTypeRegistry");
  const inventory = getInventory();
  let fittedCount = 0;
  const fitted = itemStore.listCharacterItems(bot.characterID, { locationID: shipID })
    .filter((item) => fitting.isFittedModuleItem(item));
  const shipItem = itemStore.findItemById(shipID) || {
    itemID: shipID,
    typeID: normalizePositiveInteger(operation.hullTypeID),
    categoryID: 6,
    ownerID: bot.characterID,
  };
  const plannedSlots = Array.isArray(operation.fitSlotPlan) && operation.fitSlotPlan.length
    ? [...operation.fitSlotPlan].sort((a, b) => Number(b.family === "subsystem") - Number(a.family === "subsystem"))
    : [...(operation.moduleTypeIDs || [])].map((typeID) => ({ typeID: Number(typeID), flagID: 0, family: fitting.getRequiredSlotFamily(Number(typeID)) }));
  const remainingFitted = [...fitted];
  for (const planned of plannedSlots) {
    const typeID = normalizePositiveInteger(planned && planned.typeID);
    if (!typeID) continue;
    let idx = remainingFitted.findIndex((i) => Number(i.typeID) === typeID && (!planned.flagID || Number(i.flagID) === Number(planned.flagID)));
    if (idx < 0) idx = remainingFitted.findIndex((i) => Number(i.typeID) === typeID || isFitVariantMatch(typeID, i.typeID));
    if (idx >= 0) {
      remainingFitted.splice(idx, 1);
      continue;
    }
    const stack = inventory.listHangar(bot, sid, typeID)[0];
    if (!stack) continue;
    const family = planned.family || fitting.getRequiredSlotFamily(typeID);
    const candidates = fitting.getSlotFlagsForFamily(family, normalizePositiveInteger(session.shipTypeID), fitted, shipID) || [];
    const occupied = new Set(fitted.map((i) => Number(i.flagID)));
    let flag = Number(planned.flagID) || 0;
    if (!flag || !candidates.includes(flag) || occupied.has(flag)) {
      flag = candidates.find((c) => !occupied.has(Number(c))) || 0;
    }
    if (!flag) continue;
    const itemType = registry.resolveItemByTypeID(typeID) || {};
    if (typeof fitting.validateFitForShip === "function") {
      const check = fitting.validateFitForShip(bot.characterID, shipItem, {
        ...itemType,
        itemID: Number(stack.itemID),
        typeID,
        ownerID: bot.characterID,
        locationID: shipID,
        flagID: flag,
        singleton: 1,
        stacksize: 1,
      }, flag, fitted);
      if (check && check.success === false) continue;
    }
    try {
      runInvBrokerAdd(session, "GetInventoryFromId", shipID, stack.itemID, sid, { flag, qty: 1 });
      const installed = itemStore.listCharacterItems(bot.characterID, { locationID: shipID })
        .find((i) => fitting.isFittedModuleItem(i) && Number(i.typeID) === typeID && Number(i.flagID) === flag);
      if (installed) {
        fitted.push(installed);
        fittedCount += 1;
      }
    } catch (_) { /* leave in hangar if rejected */ }
  }
  const droneNeed = new Map();
  for (const tid of operation.droneTypeIDs || []) {
    const id = normalizePositiveInteger(tid);
    if (id) droneNeed.set(id, (droneNeed.get(id) || 0) + 1);
  }
  for (const [tid, count] of droneNeed) {
    const have = itemStore.listCharacterItems(bot.characterID, { locationID: shipID, flagID: itemStore.ITEM_FLAGS.DRONE_BAY })
      .filter((i) => Number(i.typeID) === tid).reduce((s, i) => s + inventory.unitsOf(i), 0);
    let missing = Math.max(0, count - have);
    for (const stack of inventory.listHangar(bot, sid, tid)) {
      if (!missing) break;
      try {
        const res = inventory.loadToDroneBay(bot, stack.itemID, missing);
        if (res && res.success && Number(res.moved) > 0) { missing -= Number(res.moved); fittedCount += 1; }
      } catch (_) { break; }
    }
  }
  const cargoNeed = new Map();
  for (const tid of operation.cargoTypeIDs || []) {
    const id = normalizePositiveInteger(tid);
    if (id) cargoNeed.set(id, (cargoNeed.get(id) || 0) + 1);
  }
  for (const entry of operation.fitCargoPlan || []) {
    const id = normalizePositiveInteger(entry && entry.typeID);
    const q = Math.max(0, Math.trunc(Number(entry && entry.quantity) || 0));
    if (id && q > 0) cargoNeed.set(id, (cargoNeed.get(id) || 0) + q);
  }
  for (const [tid, count] of cargoNeed) {
    let missing = Math.max(0, count - upgradeCargoUnits(bot, shipID, tid));
    for (const stack of inventory.listHangar(bot, sid, tid)) {
      if (!missing) break;
      try {
        const res = inventory.loadToCargo(bot, stack.itemID, missing);
        if (res && res.success && Number(res.moved) > 0) { missing -= Number(res.moved); fittedCount += 1; }
      } catch (_) { break; }
    }
  }
  return fittedCount;
}

function isProtectedFittedSlot(item, fitting) {
  const flagID = Number(item && item.flagID) || 0;
  // Never strip rigs (92..99) or strategic cruiser subsystems (125..132).
  if ((flagID >= 92 && flagID <= 99) || (flagID >= 125 && flagID <= 132)) return true;
  if (fitting && typeof fitting.getRequiredSlotFamily === "function") {
    const family = fitting.getRequiredSlotFamily(Number(item && item.typeID) || 0);
    if (family === "rig" || family === "subsystem") return true;
  }
  return false;
}

// Before applying a doctrine upgrade fit onto an existing hull, strip any
// fitted high/med/low modules that are not part of the target doctrine fit so
// slot swaps (e.g. AB + Shield Extender -> MWD + Scram + Web on Algos/Tristan)
// never deadlock on occupied slots.
function reconcileIncompatibleFittedModules(operation, bot, session, itemStore, fitting) {
  if (!operation || operation.kind !== "upgrade") {
    return null;
  }
  const shipID = Number(session && session.shipID) || 0;
  const stationID = Number(session && (session.stationID || session.structureID)) || 0;
  if (!shipID || !stationID || stationID !== Number(operation.marketStationID)) return null;
  if (Number(operation.hullTypeID) > 0 && Number(session.shipTypeID) > 0 &&
      Number(session.shipTypeID) !== Number(operation.hullTypeID)) {
    return null;
  }
  const desired = new Map();
  for (const typeID of operation.moduleTypeIDs || []) {
    const id = Number(typeID) || 0;
    if (id > 0) desired.set(id, (desired.get(id) || 0) + 1);
  }
  if (!desired.size) return null;
  const fitted = itemStore.listCharacterItems(bot.characterID, { locationID: shipID })
    .filter((item) => fitting.isFittedModuleItem(item));
  const kept = new Map();
  const toUnfit = [];
  for (const item of fitted) {
    if (isProtectedFittedSlot(item, fitting)) continue;
    const typeID = Number(item.typeID) || 0;
    let matchedID = 0;
    if ((kept.get(typeID) || 0) < (desired.get(typeID) || 0)) {
      matchedID = typeID;
    } else if (typeof isFitVariantMatch === "function") {
      for (const [baseID, wantCount] of desired) {
        if ((kept.get(baseID) || 0) < wantCount && isFitVariantMatch(baseID, typeID)) {
          matchedID = baseID;
          break;
        }
      }
    }
    if (matchedID) {
      kept.set(matchedID, (kept.get(matchedID) || 0) + 1);
    } else {
      toUnfit.push(item);
    }
  }
  if (!toUnfit.length) return null;
  let unfitted = 0;
  for (const moduleItem of toUnfit) {
    try {
      runInvBrokerAdd(session, "GetInventory", stationID, moduleItem.itemID, shipID, { flag: itemStore.ITEM_FLAGS.HANGAR, qty: 1 });
      unfitted += 1;
    } catch (error) {
      return `Could not unfit incompatible module ${moduleItem.typeID} before fitting ${operation.name}: ${getSpace().describeError(error)}`;
    }
  }
  if (unfitted > 0) {
    refitStats.refitModulesUnfitted += unfitted;
    refitStats.refitsCleaned += 1;
    record(operation, `Unfitted ${unfitted} incompatible module(s) back to hangar before fitting ${operation.name}.`);
  }
  return null;
}

function substitutePurchasableUpgradeAmmo(bot, operation, unavailableTypeID) {
  if (!operation || operation.kind === "fit" || Boolean(operation.capital)) {
    return 0;
  }
  const missingID = Number(unavailableTypeID) || 0;
  const siblings = AMMO_SUBSTITUTION_BY_TYPE.get(missingID);
  if (!siblings || !siblings.length) return 0;
  const inCargoPlan = Array.isArray(operation.fitCargoPlan) &&
    operation.fitCargoPlan.some((entry) => Number(entry && entry.typeID) === missingID);
  const inCargoList = Array.isArray(operation.cargoTypeIDs) &&
    operation.cargoTypeIDs.some((id) => Number(id) === missingID);
  if (!inCargoPlan && !inCargoList) return 0;
  const economy = require("./playerBotEconomyRuntime");
  const marketStationID = Number(operation.marketStationID) || 0;
  const isJita = (stationID) => typeof economy.isJitaStation === "function"
    ? economy.isJitaStation(stationID)
    : Number(stationID) === Number(economy.JITA_BUY_STATION_ID || 60003760);
  let bestCandidate = 0;
  let bestRank = Infinity;
  for (const candidateID of siblings) {
    if (!hasSkills(bot, requiredSkillsForType(candidateID))) continue;
    if (typeof economy.hasSellOffer === "function" && !economy.hasSellOffer(candidateID)) continue;
    const offers = (economy.listSellOffers(candidateID) || []).filter((offer) => Number(offer && offer.quantity) > 0);
    if (!offers.length) continue;
    let rank = 3;
    if (marketStationID && offers.some((offer) => Number(offer.stationID) === marketStationID)) rank = 1;
    else if (offers.some((offer) => !isJita(offer.stationID))) rank = 2;
    if (rank < bestRank) {
      bestRank = rank;
      bestCandidate = candidateID;
      if (rank === 1) break;
    }
  }
  if (!bestCandidate) return 0;
  if (inCargoPlan) {
    operation.fitCargoPlan = operation.fitCargoPlan.map((entry) =>
      Number(entry && entry.typeID) === missingID ? { ...entry, typeID: bestCandidate } : entry);
  }
  if (inCargoList) {
    operation.cargoTypeIDs = operation.cargoTypeIDs.map((id) =>
      Number(id) === missingID ? bestCandidate : id);
  }
  refitStats.ammoSubstitutions += 1;
  return bestCandidate;
}

// Resolve only known module equivalents. Never waive hull, drone, fighter or
// ammunition prerequisites, mutate a cached ladder, or alter an exact saved fit.
function skillCompatibleUpgradeRung(bot, rung) {
  if (!rung || rung.kind === "fit" || (Array.isArray(rung.fitSlotPlan) && !rung.progressionFit) || !(rung.moduleTypeIDs && rung.moduleTypeIDs.length)) return rung;
  let substitutions = null;
  try { substitutions = require("./playerBotFitProgression").MODULE_SUBSTITUTIONS; } catch (_) { return rung; }
  if (!substitutions) return rung;
  let modules = null;
  let replacements = null;
  for (let index = 0; index < rung.moduleTypeIDs.length; index += 1) {
    const typeID = Number(rung.moduleTypeIDs[index]);
    if (hasSkills(bot, requiredSkillsForType(typeID))) continue;
    const replacement = (substitutions[typeID] || []).find((id) => hasSkills(bot, requiredSkillsForType(id)));
    if (!replacement) continue;
    if (!modules) modules = [...rung.moduleTypeIDs];
    modules[index] = replacement;
    if (!replacements) replacements = new Map();
    replacements.set(typeID, replacement);
  }
  if (!modules) return rung;
  if (Array.isArray(rung.fitSlotPlan)) {
    const nextSlotPlan = rung.fitSlotPlan.map((slot) => {
      const mapped = slot && replacements.get(Number(slot.typeID));
      return mapped ? { ...slot, typeID: mapped } : slot;
    });
    return { ...rung, moduleTypeIDs: modules, fitSlotPlan: nextSlotPlan };
  }
  return { ...rung, moduleTypeIDs: modules };
}

function substitutePurchasableUpgradeModule(bot, operation, unavailableTypeID) {
  if (!operation || operation.kind === "fit" || Boolean(operation.capital)) return 0;
  const missingID = Number(unavailableTypeID) || 0;
  const hasInModules = (Array.isArray(operation.moduleTypeIDs) &&
    operation.moduleTypeIDs.some((id) => Number(id) === missingID)) ||
    (Array.isArray(operation.fitSlotPlan) &&
      operation.fitSlotPlan.some((slot) => slot && Number(slot.typeID) === missingID));
  const hasInDrones = Array.isArray(operation.droneTypeIDs) &&
    operation.droneTypeIDs.some((id) => Number(id) === missingID);
  if (hasInModules || hasInDrones) {
    let progression = null;
    try { progression = require("./playerBotFitProgression"); } catch (_) { progression = null; }
    const substitutions = progression && progression.MODULE_SUBSTITUTIONS ? progression.MODULE_SUBSTITUTIONS : null;
    const economy = require("./playerBotEconomyRuntime");
    const candidates = [];
    if (hasInModules && substitutions && Array.isArray(substitutions[missingID])) {
      candidates.push(...substitutions[missingID]);
    }
    if (progression && typeof progression.techOneVariant === "function") {
      const t1 = Number(progression.techOneVariant(missingID)) || 0;
      if (t1 > 0 && t1 !== missingID && !candidates.includes(t1)) {
        candidates.push(t1);
      }
    }
    let replacement = candidates.find((id) =>
      hasSkills(bot, requiredSkillsForType(id)) &&
      (typeof economy.hasSellOffer === "function"
        ? economy.hasSellOffer(id)
        : economy.listSellOffers(id).some((offer) => Number(offer.quantity) > 0)));
    if (!replacement) {
      const t1Fallback = Number(resolveSeededT1Module(bot, missingID, economy)) || 0;
      if (t1Fallback > 0 && t1Fallback !== missingID) replacement = t1Fallback;
    }
    if (replacement) {
      if (hasInModules) {
        if (Array.isArray(operation.moduleTypeIDs)) {
          operation.moduleTypeIDs = operation.moduleTypeIDs.map((id) => Number(id) === missingID ? replacement : id);
        }
        if (Array.isArray(operation.fitSlotPlan)) {
          operation.fitSlotPlan = operation.fitSlotPlan.map((slot) =>
            slot && Number(slot.typeID) === missingID ? { ...slot, typeID: replacement } : slot);
        }
      }
      if (hasInDrones) {
        operation.droneTypeIDs = operation.droneTypeIDs.map((id) => Number(id) === missingID ? replacement : id);
      }
      return replacement;
    }
  }
  return substitutePurchasableUpgradeAmmo(bot, operation, unavailableTypeID);
}

function matchingRoleRungs(bot, role, hullTypeID) {
  const hullID = Number(hullTypeID) || 0;
  if (!hullID) return [];
  const fitResolver = require("./playerBotFitResolver");
  const candidates = [...(typeof corpLadder === "function" ? corpLadder(bot, role) : []),
    ...fitResolver.getRungs(role)]
    .filter((rung) => Number(rung.hullTypeID) === hullID);
  if (!candidates.some((rung) => Array.isArray(rung.moduleTypeIDs) && rung.moduleTypeIDs.length > 0)) {
    try {
      const master = typeof fitResolver.getMasterFitForHull === "function"
        ? fitResolver.getMasterFitForHull(role, hullID) : null;
      if (master && Number(master.hullTypeID) === hullID &&
          isMasterFitRoleCompatible(role, master.role) &&
          Array.isArray(master.moduleTypeIDs) && master.moduleTypeIDs.length > 0) {
        candidates.push(master);
      }
    } catch (_) { /* optional */ }
  }
  // Recognize a flown community fit alongside the reviewed progression fits.
  try {
    const catalog = require("./playerBotFitCatalogRuntime").ladderRungFor(bot, role, hullID);
    if (catalog) candidates.push(catalog);
  } catch (_) { /* the ladders still apply */ }
  const all = role === "exploration" ? roleLadder(role, bot)
    : typeof allRoleRungs === "function" ? allRoleRungs(role)
      : (SHIP_LADDER[role] || []).map(resolveShipLadderRung).filter(Boolean);
  if (typeof fitDoctrines === "function" && fitDoctrines()) {
    const pilotLine = fitDoctrines().selectPilotLadder(all, bot, role, hullID).map(resolveShipLadderRung).filter(Boolean);
    for (const rung of pilotLine) {
      if (Number(rung.hullTypeID) === hullID) candidates.push(rung);
    }
  }
  const hasNonEmptyAlready = candidates.some((rung) => Array.isArray(rung.moduleTypeIDs) && rung.moduleTypeIDs.length > 0);
  for (const rung of all) {
    if (Number(rung.hullTypeID) !== hullID || candidates.includes(rung)) continue;
    if (hasNonEmptyAlready && !(Array.isArray(rung.moduleTypeIDs) && rung.moduleTypeIDs.length > 0)) continue;
    candidates.push(rung);
  }
  if (!candidates.length) {
    const refit = resolveRefitRungForHull(role, hullID);
    if (refit) candidates.push(refit);
  }
  return candidates;
}

// The base ladders with every rung resolved to type IDs, for read-only
// dashboards (the ship roadmap): the same resolved objects the upgrade
// planner uses, so skill checks share their cache.
let cachedBaseShipLadders = null;
function getBaseShipLadders() {
  if (cachedBaseShipLadders) return cachedBaseShipLadders;
  const ladders = {};
  let resolver = null;
  try { resolver = require("./playerBotFitResolver"); } catch (_) { resolver = null; }
  let totalRungs = 0;
  for (const [role, rungs] of Object.entries(SHIP_LADDER)) {
    const resolved = rungs.map(resolveShipLadderRung).filter(Boolean).map((rung) => {
      const master = resolver?.getMasterFitForHull?.(role, rung.hullTypeID, {
        doctrine: rung.weaponDoctrine, branch: rung.miningBranch,
        capitalBranch: rung.capitalBranch, raceID: rung.raceID,
      });
      if (!master) return rung;
      return Object.freeze({
        ...rung,
        progressionFit: true,
        moduleTypeIDs: Object.freeze([...master.moduleTypeIDs]),
        droneTypeIDs: Object.freeze([...master.droneTypeIDs]),
        fighterTypeIDs: Object.freeze([...master.fighterTypeIDs]),
        fitSlotPlan: Object.freeze(master.fitSlotPlan.map((entry) => Object.freeze({ ...entry }))),
        fitCargoPlan: Object.freeze(master.fitCargoPlan.map((entry) => Object.freeze({ ...entry }))),
      });
    });
    totalRungs += resolved.length;
    ladders[role] = Object.freeze(resolved);
  }
  if (totalRungs > 0) cachedBaseShipLadders = Object.freeze(ladders);
  return cachedBaseShipLadders || ladders;
}

function roleLadder(role, bot) {
  if (role === "exploration") {
    return [require("./playerBotExplorationFits").starterForRace(botRaceID(bot)), ...SHIP_LADDER.exploration]
      .map(resolveShipLadderRung).filter(Boolean);
  }
  if (role === "mining-command") {
    const reviewed = require("./playerBotFitResolver").getRungs(role);
    if (reviewed.length) return reviewed;
  }
  if (role === "mining" || role === "security") {
    // Security pilots at war keep the doctrine ladder; off-war they climb
    // the reviewed progression fits like miners do.
    let atWar = false;
    if (role === "security") {
      try {
        atWar = require("../corporation/warRuntimeState").hasActiveWarForCharacter(bot && bot.characterID) === true;
      } catch (_) { atWar = false; }
    }
    if (!atWar) {
      const path = require("./playerBotFitResolver").getRungs(role, role === "security" ? botRaceID(bot) : 0);
      if (path.length) return path;
    }
  }
  const rungs = (SHIP_LADDER[role] || []).map(resolveShipLadderRung).filter(Boolean);
  if (role !== "trade") {
    return typeof allRoleRungs === "function" ? allRoleRungs(role) : rungs;
  }
  const raceID = botRaceID(bot);
  const reviewed = require("./playerBotFitResolver").getRungs(role, raceID);
  return [...reviewed, ...rungs.filter((rung) =>
    Number(rung.raceID) === raceID && !reviewed.some((fit) => fit.tier === rung.tier))]
    .sort((left, right) => left.tier - right.tier);
}

function resolveLadderTypeID(value) {
  const numeric = Number(value);
  if (Number.isSafeInteger(numeric) && numeric > 0) return numeric;
  const registry = require("../inventory/itemTypeRegistry");
  const resolved = registry.resolveItemByName(String(value || ""), { exactOnly: true });
  if (resolved && resolved.success === true) return Number(resolved.match.typeID) || 0;
  // A name several types share (a ship and NPC ships of the same name): the
  // published ship, module, charge or drone.
  if (resolved && resolved.errorMsg === "AMBIGUOUS_ITEM_NAME" && typeof registry.listExactItemMatchesByName === "function") {
    const usable = (registry.listExactItemMatchesByName(String(value || "")) || [])
      .filter((entry) => [6, 7, 8, 18, 87].includes(Number(entry.categoryID)));
    const pick = usable.find((entry) => entry.published !== false) || usable[0];
    if (pick) return Number(pick.typeID) || 0;
  }
  return 0;
}

const resolvedLadderRungs = new WeakMap();

function resolveShipLadderRung(rung) {
  if (!rung) return null;
  if (resolvedLadderRungs.has(rung)) return resolvedLadderRungs.get(rung);
  const hullTypeID = resolveLadderTypeID(rung.hullTypeID);
  const moduleTypeIDs = (rung.moduleTypeIDs || []).map(resolveLadderTypeID);
  const droneTypeIDs = (rung.droneTypeIDs || []).map(resolveLadderTypeID);
  const fighterTypeIDs = (rung.fighterTypeIDs || []).map(resolveLadderTypeID);
  const cargoTypeIDs = (rung.cargoTypeIDs || []).map(resolveLadderTypeID);
  if (!hullTypeID || moduleTypeIDs.includes(0) || droneTypeIDs.includes(0) || cargoTypeIDs.includes(0)) return null;
  const droneDamageTypeByID = {};
  for (const [name, damageType] of Object.entries(rung.droneDamageByName || {})) {
    const typeID = resolveLadderTypeID(name);
    if (typeID) droneDamageTypeByID[typeID] = damageType;
  }
  const resolved = { ...rung, hullTypeID, moduleTypeIDs, droneTypeIDs, fighterTypeIDs, cargoTypeIDs, droneDamageTypeByID };
  resolvedLadderRungs.set(rung, resolved);
  return resolved;
}

// The skills the static data requires to fly a hull or fit a module.
// A type's required skills are static data, but this ran 12 attribute
// lookups for every module of every candidate fit on every bot check.
const requiredSkillsByType = new Map();
function requiredSkillsForType(typeID) {
  const key = Number(typeID) || 0;
  const known = requiredSkillsByType.get(key);
  if (known) return known;
  const required = Object.freeze(readRequiredSkillsForType(key));
  if (requiredSkillsByType.size < 50_000) requiredSkillsByType.set(key, required);
  return required;
}

function readRequiredSkillsForType(typeID) {
  const fitting = require("../fitting/liveFittingState");
  const required = [];
  for (let index = 1; index <= 6; index += 1) {
    const skillTypeID = Number(fitting.getTypeAttributeValue(typeID, `requiredSkill${index}`)) || 0;
    const level = Number(fitting.getTypeAttributeValue(typeID, `requiredSkill${index}Level`)) || 0;
    if (skillTypeID > 0) required.push([skillTypeID, Math.max(1, level)]);
  }
  return required;
}

function getCombatShipSkillRequirements(role) {
  const requirements = new Map();
  const subcapitalExtras = typeof fitDoctrines === "function" && fitDoctrines()
    ? fitDoctrines().getSubcapitalCombatRungs(role).map(resolveShipLadderRung).filter(Boolean)
    : [];
  for (const rung of [...(SHIP_LADDER[role] || []).map(resolveShipLadderRung).filter(Boolean), ...subcapitalExtras]) {
    const ammoIDs = typeof fitDoctrines === "function" && fitDoctrines() ? fitDoctrines().ammunitionTypeIDs(rung) : [];
    for (const typeID of [rung.hullTypeID, ...(rung.moduleTypeIDs || []), ...(rung.droneTypeIDs || []), ...ammoIDs]) {
      for (const [skillTypeID, level] of requiredSkillsForType(typeID)) {
        requirements.set(skillTypeID, Math.max(requirements.get(skillTypeID) || 0, level));
      }
    }
  }
  return [...requirements.entries()];
}

function getShipRungSkillRequirements(role, hullTypeID) {
  const hullID = Number(hullTypeID) || 0;
  const pool = typeof allRoleRungs === "function"
    ? allRoleRungs(role)
    : (SHIP_LADDER[role] || []).map(resolveShipLadderRung).filter(Boolean);
  const rung = pool.find((entry) => Number(entry.hullTypeID) === hullID);
  if (!rung) return [];
  const requirements = new Map();
  const ammoIDs = typeof fitDoctrines === "function" && fitDoctrines() ? fitDoctrines().ammunitionTypeIDs(rung) : [];
  for (const typeID of [rung.hullTypeID, ...(rung.moduleTypeIDs || []),
    ...(rung.droneTypeIDs || []), ...(rung.fighterTypeIDs || []), ...ammoIDs]) {
    for (const [skillTypeID, level] of requiredSkillsForType(typeID)) {
      requirements.set(skillTypeID, Math.max(requirements.get(skillTypeID) || 0, level));
    }
  }
  return [...requirements.entries()];
}

// Every skill a trader needs to fly and fit its own race's whole hauler line,
// with each skill's own prerequisites, so the character sheet is consistent.
function getTradeLadderSkillRequirements(bot) {
  const requirements = new Map();
  const queue = [];
  const need = (skillTypeID, level) => {
    if ((requirements.get(skillTypeID) || 0) >= level) return;
    requirements.set(skillTypeID, level);
    queue.push(skillTypeID);
  };
  for (const rung of roleLadder("trade", bot)) {
    for (const typeID of [rung.hullTypeID, ...(rung.moduleTypeIDs || [])]) {
      for (const [skillTypeID, level] of requiredSkillsForType(typeID)) need(skillTypeID, level);
    }
  }
  for (let guard = 0; queue.length && guard < 500; guard += 1) {
    for (const [skillTypeID, level] of requiredSkillsForType(queue.shift())) need(skillTypeID, level);
  }
  return [...requirements.entries()];
}

// The modules, drones and cargo bot pilots buy for the ladder fits, with how
// many of each one fit uses. Ships are left out: hulls are not imported.
function listShipLadderItemDemand() {
  const demand = new Map();
  for (const [role, rungs] of Object.entries(SHIP_LADDER)) {
    const resolvedList = typeof allRoleRungs === "function"
      ? allRoleRungs(role)
      : rungs.map(resolveShipLadderRung).filter(Boolean);
    for (const rung of resolvedList) {
      const counts = new Map();
      for (const typeID of [...(rung.moduleTypeIDs || []), ...(rung.droneTypeIDs || []), ...(rung.fighterTypeIDs || []), ...(rung.cargoTypeIDs || [])]) {
        counts.set(Number(typeID), (counts.get(Number(typeID)) || 0) + 1);
      }
      for (const entry of rung.fitCargoPlan || []) {
        if (Number(entry && entry.typeID) > 0 && Number(entry && entry.quantity) > 0) {
          counts.set(Number(entry.typeID), (counts.get(Number(entry.typeID)) || 0) + Math.trunc(Number(entry.quantity)));
        }
      }
      for (const [typeID, count] of counts) demand.set(typeID, Math.max(demand.get(typeID) || 0, count));
    }
  }
  return [...demand].map(([typeID, perFit]) => ({ typeID, perFit }));
}

// Asked for every candidate fit of every pilot the director weighs: the
// answer is kept per fit and pilot until the pilot's skills change, which was
// 5 GB of garbage an hour. It keeps a fingerprint of the pilot's skills, not
// the skill map: the game replaces every pilot's map whenever anyone's skills
// change, and holding the old maps kept them all alive.
const rungUseCache = new WeakMap(); // rung -> Map(characterID -> { print, ok, at })
// The game's skill-map cache is keyed by one global version: any pilot's
// trained skill rebuilds every pilot's map, so reading a map just to check
// the fingerprint rebuilt a quarter MB per pilot per check (2026-12-08: 1.9 GB
// held and garbage collection 50-68% of the game thread). Skills only grow, so
// a "yes" stands; a "no" is trusted for RUNG_NO_RECHECK_MS before the map is
// read again (a pilot that just trained in waits at most that long). Checks
// right after skills were granted (ship readiness, an upgrade's own stage
// checks) pass { fresh: true } and always read the map.
const RUNG_NO_RECHECK_MS = 10 * 60_000;
function canUseRung(bot, rung, options = {}) {
  const cacheKey = rung;
  const id = Number(bot && bot.characterID) || 0;
  const now = Number(options && options.now) || Date.now();
  const known = cacheKey && typeof cacheKey === "object" ? rungUseCache.get(cacheKey) : null;
  const seen = !(options && options.fresh === true) && known && known.get(id);
  if (seen && (seen.ok === true || now - (Number(seen.at) || 0) < RUNG_NO_RECHECK_MS)) return seen.ok;
  let print = null;
  try {
    const skillState = require("../skills/skillState");
    const map = skillState.getCachedCharacterSkillMap ? skillState.getCachedCharacterSkillMap(id) : null;
    print = map ? require("./playerBotFitResources").skillPrint(map) : null;
  } catch (_) { print = null; }
  const perRung = print && cacheKey && typeof cacheKey === "object" ? rungUseCache.get(cacheKey) : null;
  const hit = perRung && perRung.get(id);
  if (hit && hit.print === print) return hit.ok;
  if (typeof skillCompatibleUpgradeRung === "function") rung = skillCompatibleUpgradeRung(bot, rung);
  const ammoIDs = typeof fitDoctrines === "function" && fitDoctrines() ? fitDoctrines().ammunitionTypeIDs(rung) : [];
  const ok = [rung.hullTypeID, ...(rung.moduleTypeIDs || []), ...(rung.droneTypeIDs || []), ...(rung.fighterTypeIDs || []), ...ammoIDs]
    .every((typeID) => hasSkills(bot, requiredSkillsForType(typeID))) && fitsResources(bot, rung);
  if (print && cacheKey && typeof cacheKey === "object") {
    let rows = perRung;
    if (!rows) { rows = new Map(); rungUseCache.set(cacheKey, rows); }
    if (rows.size > 8_000) rows.clear();
    rows.set(id, { print, ok, at: now });
  }
  return ok;
}

// Picking a ship (Luna, 2026-12-07): money and job decide, not the skills a
// pilot has now. With ship readiness on, any ship may be picked except one
// that could not be made to fit lately; the upgrade then brings the skills
// and implants (playerBotShipReadinessRuntime). Off, only ships it can fly.
function canPickRung(bot, rung) {
  let pickable = null;
  try { pickable = require("./playerBotShipReadinessRuntime").pickable(bot, rung); } catch (_) { pickable = null; }
  return pickable === null ? canUseRung(bot, rung) : pickable;
}
function readinessOn() {
  try { return require("./playerBotShipReadinessRuntime").enabled() === true; } catch (_) { return false; }
}

// Loaded on first use (tests load this runtime with a fixed set of modules).
function fitsResources(bot, rung) {
  return require("./playerBotFitResources").fitsResources(bot, rung);
}

function hasSkills(bot, requiredSkills = []) {
  if (!requiredSkills.length) return true;
  const skillState = require("../skills/skillState");
  // This is a read-only decision path. Reuse the shared versioned map so the
  // director does not deep-clone every trained skill on each upgrade check.
  const getSkillMap = skillState.getCachedCharacterSkillMap || skillState.getCharacterSkillMap;
  const map = getSkillMap(bot.characterID);
  return requiredSkills.every(([typeID, level]) => {
    const record = map && (map.get ? map.get(typeID) : map[typeID]);
    return (Number(record && (record.trainedSkillLevel ?? record.skillLevel)) || 0) >= level;
  });
}

const UPGRADE_PACKAGE_BUDGET_MARGIN = 1.2;

function getRequiredUpgradeBalance(rung, _bot = null, _preferredStationID = 0, planningOnly = false, estimate = null) {
  if (_bot && typeof skillCompatibleUpgradeRung === "function") rung = skillCompatibleUpgradeRung(_bot, rung);
  const isReplenish = Boolean(rung && rung.replenishOnly === true);
  const baseMin = isReplenish ? 0 : Math.max(0, Number(rung && rung.minBalance) || 0);
  if (!rung || rung.corpHangarCovered === true) return baseMin;
  const resolved = typeof rung.hullTypeID === "number" &&
    Array.isArray(rung.moduleTypeIDs) && rung.moduleTypeIDs.every((id) => typeof id === "number")
    ? rung
    : (resolveShipLadderRung(rung) || rung);
  const needs = getUpgradePackageNeeds(resolved);
  if (!needs.length) return baseMin;
  let missing = needs;
  if (isReplenish && _bot) {
    const char = getCharacterRecord(_bot.characterID) || {};
    // Until goods are actually loaded, a different hangar cannot fund this purchase.
    const station = normalizePositiveInteger(_preferredStationID) ||
      normalizePositiveInteger(char.stationID || char.structureID);
    missing = computeReplenishLocalCoverage(_bot, resolved, station, estimate?.onShip).missingNeeds;
  }
  if (estimate) estimate.missing = missing;
  if (!missing.length) return baseMin;
  let economy = null;
  let trade = null;
  let registry = null;
  try { economy = require("./playerBotEconomyRuntime"); } catch (_) { economy = null; }
  try { trade = require("./playerBotTradeRuntime"); } catch (_) { trade = null; }
  try { registry = require("../inventory/itemTypeRegistry"); } catch (_) { registry = null; }
  let planningPrices = null;
  if (planningOnly && economy && typeof economy.getPlanningReferencePrices === "function") {
    try { planningPrices = economy.getPlanningReferencePrices(needs.map(need => need.typeID)); } catch (_) { planningPrices = null; }
    if (!planningPrices) return Infinity; // never confuse pending with affordable
  }
  let totalFairCost = 0;
  for (const { typeID, quantity } of missing) {
    const numericTypeID = Number(typeID) || 0;
    const qty = Math.max(1, Math.trunc(Number(quantity) || 1));
    if (numericTypeID <= 0 || qty <= 0) continue;
    let unitFairPrice = 0;
    if (planningPrices) {
      unitFairPrice = Number(planningPrices.get(numericTypeID)) || 0;
    } else if (economy && typeof economy.getSeedReferencePrice === "function") {
      try { unitFairPrice = Number(economy.getSeedReferencePrice(numericTypeID)) || 0; } catch (_) { unitFairPrice = 0; }
    } else if (economy && typeof economy.listSellOffers === "function") {
      // Compatibility with alternate economy providers; production uses the scalar query.
      let best = Infinity;
      try {
        for (const offer of economy.listSellOffers(numericTypeID) || []) {
          if (Number(offer && offer.ownerID) === 0 && Number(offer.price) > 0 && Number(offer.quantity) > 0) best = Math.min(best, Number(offer.price));
        }
      } catch (_) { best = Infinity; }
      if (Number.isFinite(best)) unitFairPrice = best;
    }
    if (!planningPrices && !(unitFairPrice > 0) && economy && typeof economy.getJitaReferencePrice === "function") {
      try { unitFairPrice = Number(economy.getJitaReferencePrice(numericTypeID)) || 0; } catch (_) { unitFairPrice = 0; }
    }
    if (!(unitFairPrice > 0) && registry && typeof registry.resolveItemByTypeID === "function") {
      try {
        const itemType = registry.resolveItemByTypeID(numericTypeID);
        unitFairPrice = require("./playerBotUnitBasePrice")(itemType);
      } catch (_) {
        unitFairPrice = 0;
      }
    }
    if (Number.isFinite(unitFairPrice) && unitFairPrice > 0) {
      totalFairCost += unitFairPrice * qty * UPGRADE_PACKAGE_BUDGET_MARGIN;
    } else if (estimate) {
      estimate.unpriced = true;
    }
  }
  return Math.max(baseMin, Math.ceil(totalFairCost));
}

// Advisory only: never use a pending estimate as a transaction spend cap.
function getPlanningUpgradeBalance(rung, bot = null) {
  return getRequiredUpgradeBalance(rung, bot, 0, true);
}

function selectBootstrapRung(role, currentIndex, balance, ladder = SHIP_LADDER[role] || [], bot = null) {
  if (role !== "security" || currentIndex >= 0) return null;
  const starter = ladder
    .filter((rung) => rung.bootstrapStarter === true && Number(balance) >= (typeof getRequiredUpgradeBalance === "function" ? getRequiredUpgradeBalance(rung, bot) : Number(rung.minBalance)))
    .filter((rung) => {
      if (!bot) return true;
      const resolved = resolveShipLadderRung(rung);
      return Boolean(resolved && (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, resolved));
    })
    .sort((left, right) => Number(right.maxSiteDifficulty) - Number(left.maxSiteDifficulty))[0] || null;
  if (!starter) return null;
  return { ...starter, minEarnedProfit: 0 };
}

const catalogRestocks = new Map(); // characterID -> [ms]
const CORP_ISSUE_EVERY_MS = 24 * 3_600_000;
const corpIssues = new Map(); // characterID -> ms

function doctrineCost(rung) {
  try { return Number(require("./playerBotGmOutfitRuntime").costOf(rung)) || 0; } catch (_) { return 0; }
}

// What the corporation will put toward a security or piracy pilot's ship:
// up to a tenth of its master wallet, once a day per pilot.
function corpShipAllowance(bot) {
  if (Date.now() - Number(corpIssues.get(Number(bot.characterID)) || 0) < CORP_ISSUE_EVERY_MS) return 0;
  try {
    const balance = Number(require("../corporation/corpWalletState").getCorporationWalletBalance(Number(bot.corporationID) || 0, 1000)) || 0;
    // Up to a tenth of the master wallet, never below a 20% reserve.
    return Math.max(0, Math.min(Math.floor(balance * 0.1), Math.floor(balance * 0.8)));
  } catch (_) { return 0; }
}

// Pay the difference between the pilot's wallet and the ship from the corp.
const pendingCorpShipIssues = new Set();
function issueCorpShipFunds(bot, cost) {
  const charID = Number(bot.characterID) || 0;
  const corpID = Number(bot.corporationID) || 0;
  if (!charID || !corpID || pendingCorpShipIssues.has(charID)) return 0;
  const wallet = require("../account/walletState");
  const balance = Number(wallet.getCharacterWallet(charID)?.balance) || 0;
  const short = Math.ceil(cost * 1.05 - balance);
  if (short <= 0) return 0;
  const amount = Math.min(short, corpShipAllowance(bot));
  if (amount <= 0) return 0;
  const corp = require("../corporation/corpWalletState");
  try {
    const taken = corp.adjustCorporationWalletDivisionBalance(corpID, 1000, -amount, { description: `Ship issued to ${bot.characterName}`.slice(0, 100) });
    if (!taken || taken.success === false) return 0;
    const paid = wallet.adjustCharacterBalance(charID, amount, { description: "Corporation ship issue" });
    if (!paid || paid.success === false) {
      try { corp.adjustCorporationWalletDivisionBalance(corpID, 1000, amount, { description: "Ship issue refunded" }); } catch (_) {}
      return 0;
    }
    corpIssues.set(charID, Date.now());
    if (corpIssues.size > 10_000) corpIssues.delete(corpIssues.keys().next().value);
    try { require("./playerBotWarEconomyRuntime").recordIssue(corpID, amount); } catch (_) { /* tracking */ }
    // The pilot repays it from its job profit (playerBotCorpEconomyRuntime).
    try { require("./playerBotCorpEconomyRuntime").addPilotDebt(corpID, charID, amount, "Corporation ship issue"); } catch (_) { /* tracking */ }
    return amount;
  } catch (error) {
    if (error && error.code === "SYNC_WALLET_AUTHORITY_DISABLED" &&
        typeof corp.adjustCorporationWalletDivisionBalanceAsync === "function" &&
        typeof wallet.adjustCharacterBalanceAsync === "function") {
      pendingCorpShipIssues.add(charID);
      const keyBase = `playerbots.ship-issue:${corpID}:${charID}:${Date.now()}`;
      void (async () => {
        try {
          const taken = await corp.adjustCorporationWalletDivisionBalanceAsync(corpID, 1000, -amount, { description: `Ship issued to ${bot.characterName}`.slice(0, 100) }, { source: "playerbot-ship-issue", idempotencyKey: `${keyBase}:debit` });
          if (!taken || taken.success === false) return;
          const paid = await wallet.adjustCharacterBalanceAsync(charID, amount, { description: "Corporation ship issue" }, { source: "playerbot-ship-issue", idempotencyKey: `${keyBase}:credit` });
          if (!paid || paid.success === false) {
            await corp.adjustCorporationWalletDivisionBalanceAsync(corpID, 1000, amount, { description: "Ship issue refunded" }, { source: "playerbot-ship-issue", idempotencyKey: `${keyBase}:refund` }).catch(() => {});
            return;
          }
          corpIssues.set(charID, Date.now());
          if (corpIssues.size > 10_000) corpIssues.delete(corpIssues.keys().next().value);
          try { require("./playerBotWarEconomyRuntime").recordIssue(corpID, amount); } catch (_) {}
          try { require("./playerBotCorpEconomyRuntime").addPilotDebt(corpID, charID, amount, "Corporation ship issue"); } catch (_) {}
        } finally {
          pendingCorpShipIssues.delete(charID);
        }
      })().catch(() => {});
    }
    return 0;
  }
}

function inBotFleet(bot) {
  try { return Boolean(require("../fleets/fleetRuntime").getFleetForCharacter(Number(bot.characterID))); } catch (_) { return false; }
}

// The next doctrine ship: the highest tier above `fromTier` the pilot can fly
// and pay for (its wallet plus the corporation's issue). Security pilots in a
// bot fleet fly logistics one time in six.
const noteDoctrineMiss = (...args) => require("./playerBotDoctrineMissRuntime").noteDoctrineMiss(...args);
const doctrineMissed = (...args) => require("./playerBotDoctrineMissRuntime").doctrineMissed(...args);
const UPGRADE_STALL_MS = 60 * 60_000;

// Whether some high-security market stocks the doctrine hull (the parts can
// be gathered from several stations). Cached for 30 minutes per hull.
const doctrineStock = new Map(); // hull -> { at, ok }
function doctrineStocked(rung) {
  const hull = Number(rung && rung.hullTypeID) || 0;
  const cached = doctrineStock.get(hull);
  if (cached && Date.now() - cached.at < 30 * 60_000) return cached.ok;
  let ok = true;
  try {
    const economy = require("./playerBotEconomyRuntime");
    const needs = [{ typeID: hull, quantity: 1 }];
    const candidates = typeof economy.getUpgradePlanningCandidates === "function"
      ? economy.getUpgradePlanningCandidates(needs)
      : economy.findSellStationsForPackage(needs);
    // Pending is not out of stock: skip this candidate this pass, but do not
    // cache the negative verdict. The next director pass can reconsider it.
    if (candidates === null) return false;
    ok = candidates.some((candidate) => {
      const station = worldData.getStationByID(Number(candidate.stationID));
      const system = station && worldData.getSolarSystemByID(Number(station.solarSystemID));
      return candidate.complete && system && Number(system.security) >= 0.45;
    });
  } catch (_) { ok = true; }
  doctrineStock.set(hull, { at: Date.now(), ok });
  return ok;
}

function doctrineStep(bot, role, fromTier, inDoctrine, options = {}) {
  let catalog;
  try { catalog = require("./playerBotFitCatalogRuntime"); } catch (_) { return null; }
  const balance = Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
  const budget = balance + corpShipAllowance(bot);
  const logi = role === "security" && inBotFleet(bot) && (Number(bot.characterID) % 6 === 0);
  const doctrineRole = logi ? "logistics" : role;
  const top = Number(options.maxTier) > 0 ? Math.min(5, Number(options.maxTier))
    : inDoctrine ? Math.min(5, fromTier + 1) : Math.min(5, Math.max(2, fromTier + 1));
  // Job first: never climb past the hull size the pilot's jobs want.
  let jobs = null;
  try { jobs = require("./playerBotJobHullRuntime"); } catch (_) { jobs = null; }
  const sizeCap = jobs ? jobs.capFor(bot.characterID) : Infinity;
  for (let tier = top; tier > fromTier && tier >= 1; tier -= 1) {
    const rung = catalog.doctrineRung(bot, doctrineRole, tier, (candidate) => (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, candidate));
    if (!rung || !(typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, rung)) continue;
    // Leaving an off-style ship: only the corporation's style will do.
    if (options.styledOnly && !rung.styled) continue;
    if (jobs && jobs.hullSize(rung.hullTypeID) > sizeCap) continue;
    if (doctrineMissed(bot.characterID, rung.hullTypeID) || !doctrineStocked(rung)) continue;
    const cost = doctrineCost(rung);
    if (!(cost > 0) || cost > budget) continue;
    return { ...rung, minBalance: Math.ceil(cost * 1.05) };
  }
  return null;
}

// Job first: a pilot whose recent job wants a hull size it owns no fitted
// ship of buys that size's doctrine fit (the biggest it can fly and afford in
// the range), keeping its other ships.
function jobSizeStep(bot, role) {
  let jobs;
  let catalog;
  try { jobs = require("./playerBotJobHullRuntime"); catalog = require("./playerBotFitCatalogRuntime"); } catch (_) { return null; }
  const range = jobs.wantedRange(bot.characterID);
  if (!range || jobs.ownsWanted(bot)) return null;
  const balance = Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
  const budget = balance + corpShipAllowance(bot);
  let best = null;
  for (let tier = 5; tier >= 1; tier -= 1) {
    const rung = catalog.doctrineRung(bot, role, tier, (candidate) => (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, candidate) &&
      jobs.hullSize(candidate.hullTypeID) >= range[0] && jobs.hullSize(candidate.hullTypeID) <= range[1]);
    if (!rung || !(typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, rung)) continue;
    const size = jobs.hullSize(rung.hullTypeID);
    if (size < range[0] || size > range[1]) continue;
    if (doctrineMissed(bot.characterID, rung.hullTypeID) || !doctrineStocked(rung)) continue;
    const cost = doctrineCost(rung);
    if (!(cost > 0) || cost > budget) continue;
    if (!best || size > best.size) best = { size, rung: { ...rung, minBalance: Math.ceil(cost * 1.05) } };
  }
  return best ? best.rung : null;
}

// Whether a fighter may fly a hull under its corporation's ship style (the
// makers it names; any maker when it names none).
function styleAllowsHull(bot, role, typeID) {
  if (role !== "security" && role !== "piracy") return true;
  try { return require("./playerBotFitCatalogRuntime").hullAllowed(bot, role, typeID) !== false; } catch (_) { return true; }
}

// The switch to the corporation's makers is spread over a day
// (playerBotCorpShipStylesRuntime.switchDue).
function offMakerSwitchDue(bot) {
  try { return require("./playerBotCorpShipStylesRuntime").switchDue(bot.characterID) === true; } catch (_) { return true; }
}

function corpLadder(bot, role) {
  let rungs = [];
  try { rungs = require("./playerBotCorpDoctrineRuntime").ladderFor(bot, role) || []; } catch (_) { return []; }
  return typeof capitalHullAllowed === "function" ? rungs.filter((rung) => capitalHullAllowed(bot, rung.hullTypeID)) : rungs;
}

// Capital hulls (Rorqual, freighters, carriers...) climb only while the
// corporation may add one (playerBotCapitalRuntime gates and limit).
function capitalHullAllowed(bot, hullTypeID) {
  try { return require("./playerBotCapitalRuntime").hullAllowed(bot, hullTypeID); } catch (_) { return true; }
}

// On a corporation ladder: restock the flown fit, climb one rung, or, in a
// hull off the ladder, move to the best rung the pilot can fly and afford.
function corpLadderStep(bot, role, ladder, currentHull, options = {}) {
  const index = ladder.findIndex((rung) => rung.hullTypeID === currentHull);
  if (index >= 0) {
    const current = ladder[index];
    if (!hasRoleShipFit(bot, role, { allowPartialDrones: true, ignoreStyle: true }) && (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, current)) return { ...current, replenishOnly: true };
    const next = ladder[index + 1];
    return next && (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, next) ? next : null;
  }
  const balance = Number.isFinite(Number(options.balanceOverride))
    ? Math.max(0, Number(options.balanceOverride))
    : Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
  // The best ship for the job: never past the hull size the pilot's jobs want.
  let sizeCap = Infinity;
  let jobs = null;
  try { jobs = require("./playerBotJobHullRuntime"); sizeCap = jobs.capFor(bot.characterID); } catch (_) { jobs = null; }
  const usable = ladder.filter((rung) => (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, rung) && (!jobs || jobs.hullSize(rung.hullTypeID) <= sizeCap));
  const affordable = usable.filter((rung) => balance >= getRequiredUpgradeBalance(rung, bot));
  return affordable[affordable.length - 1] || usable[0] || null;
}

// The best ship for the pilot's job that it can fly now (skills, CPU and
// powergrid): the corporation's fits, else its doctrine (combat) and the
// role ladder, the biggest first within the job's hull size. For a fit that
// could not be made ready (playerBotShipReadinessRuntime.fallbackShip).
function bestFlyableRung(bot, role = "security", options = {}) {
  const except = Number(options.exceptHullTypeID) || 0;
  let sizeCap = Infinity;
  let jobs = null;
  try { jobs = require("./playerBotJobHullRuntime"); sizeCap = jobs.capFor(bot.characterID); } catch (_) { jobs = null; }
  const ok = (rung) => rung && Number(rung.hullTypeID) && Number(rung.hullTypeID) !== except &&
    (!jobs || jobs.hullSize(rung.hullTypeID) <= sizeCap) &&
    (typeof capitalHullAllowed !== "function" || capitalHullAllowed(bot, rung.hullTypeID)) && canUseRung(bot, rung);
  const corpRungs = typeof corpLadder === "function" ? corpLadder(bot, role) : [];
  if (corpRungs.length) return [...corpRungs].reverse().find(ok) || null;
  if (role === "security" || role === "piracy") {
    try {
      const catalog = require("./playerBotFitCatalogRuntime");
      for (let tier = 5; tier >= 1; tier -= 1) {
        const rung = catalog.doctrineRung(bot, role, tier, ok);
        if (ok(rung)) return rung;
      }
    } catch (_) { /* the role ladder */ }
  }
  return [...(roleLadder(role, bot) || [])].reverse().find(ok) || null;
}

function nextShipUpgrade(bot, role = "mining", options = {}) {
  const adapt = (candidate) => (typeof skillCompatibleUpgradeRung === "function" ? skillCompatibleUpgradeRung(bot, candidate) : candidate);
  const chosen = (() => {
    const character = getCharacterRecord(bot.characterID) || {};
    const flownHull = Number(character.shipTypeID) || 0;
    // A hull the pilot cannot fly (its skills were never trained, or were
    // trimmed) counts as no ship: the pilot takes the best rung it can use
    // instead of waiting for the one above, which it can fly even less
    // (Luna, 2026-12-07: 220 combat pilots sat docked in Enforcers,
    // Absolutions and Claymores, blocked for missing skills).
    // With ship readiness on, the upgrade brings the skills instead
    // (playerBotShipReadinessRuntime): the pilot restocks or climbs as usual.
    const readyByUpgrade = typeof readinessOn === "function" && readinessOn();
    const stranded = !readyByUpgrade && Boolean(flownHull) && typeof hasSkills === "function" && typeof requiredSkillsForType === "function" &&
      !hasSkills(bot, requiredSkillsForType(flownHull));
    const currentHull = stranded ? 0 : flownHull;
    if (options && options.nakedRefit === true) {
      if (!currentHull || typeof isRefittableActiveHull !== "function" || !isRefittableActiveHull(currentHull) ||
          (typeof isRefitBackedOff === "function" && isRefitBackedOff(bot.characterID, currentHull)) ||
          typeof resolveRefitRungForHull !== "function") {
        return null;
      }
      const refitCandidate = resolveRefitRungForHull(role, currentHull);
      if (!refitCandidate) return null;
      const compatRefit = adapt(refitCandidate);
      const usableRefit = compatRefit && (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, compatRefit);
      if (!usableRefit) return null;
      const refitPlan = { ...compatRefit, replenishOnly: true, minBalance: 0 };
      if (typeof computeReplenishLocalCoverage === "function" &&
          !(Number(computeReplenishLocalCoverage(bot, refitPlan, 0).totalMissingAfterShip) > 0)) {
        return null;
      }
      return refitPlan;
    }
    if (currentHull && typeof isRefittableActiveHull === "function" && isRefittableActiveHull(currentHull) &&
        !(typeof isRefitBackedOff === "function" && isRefitBackedOff(bot.characterID, currentHull)) &&
        typeof isRoleNaturalForHull === "function" && isRoleNaturalForHull(role, currentHull) &&
        typeof isActiveHullCompletelyNaked === "function" && isActiveHullCompletelyNaked(bot, character) &&
        typeof resolveRefitRungForHull === "function") {
      const refitCandidate = resolveRefitRungForHull(role, currentHull);
      if (refitCandidate) {
        const compatRefit = adapt(refitCandidate);
        const usableRefit = compatRefit && (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, compatRefit);
        if (usableRefit) {
          const refitPlan = { ...compatRefit, replenishOnly: true, minBalance: 0 };
          if (typeof computeReplenishLocalCoverage !== "function" ||
              Number(computeReplenishLocalCoverage(bot, refitPlan, 0).totalMissingAfterShip) > 0) {
            return refitPlan;
          }
        }
      }
    }
    // A corporation's own fits for the role (Settings > Ship fits) replace the
    // usual ladder, the style rules and community fits.
    const corpRungs = typeof corpLadder === "function" ? corpLadder(bot, role) : [];
    if (corpRungs.length) return corpLadderStep(bot, role, corpRungs, currentHull, options);
    if (stranded && (role === "security" || role === "piracy") && typeof doctrineStep === "function") {
      const usable = doctrineStep(bot, role, 0, false, { maxTier: 5 });
      if (usable) return usable;
    }
    // A fighter in another maker's hull buys its corporation's style: the
    // biggest styled fit it can fly and afford. It never restocks the old one.
    if ((role === "security" || role === "piracy") && currentHull && typeof styleAllowsHull === "function" && !styleAllowsHull(bot, role, currentHull)) {
      return doctrineStep(bot, role, 0, false, { maxTier: 5, styledOnly: true });
    }
    // A community fit from GM outfitting is kept: it is restocked, never traded
    // down for a ladder hull.
    let catalogRung = null;
    try { catalogRung = require("./playerBotFitCatalogRuntime").ladderRungFor(bot, role, currentHull); } catch (_) { catalogRung = null; }
    const combatRole = role === "security" || role === "piracy";
    if (catalogRung) {
      if (hasRoleShipFit(bot, role, { allowPartialDrones: true })) {
        catalogRestocks.delete(Number(bot.characterID));
        // Doctrine pilots climb a tier when the skills and money (with the
        // corporation's help) allow.
        if (combatRole && catalogRung.doctrine) {
          const forJob = jobSizeStep(bot, role);
          if (forJob) return forJob;
        }
        // A ship off the corporation's style is swapped for a styled one at the
        // same tier or above, when the pilot can fly and afford it.
        let offStyle = false;
        try { offStyle = combatRole && require("./playerBotFitCatalogRuntime").offStyle(bot, role, catalogRung); } catch (_) { offStyle = false; }
        if (offStyle) {
          const styled = doctrineStep(bot, role, 0, true, { styledOnly: true, maxTier: (Number(catalogRung.tier) || 1) + 1 });
          if (styled) return styled;
        }
        return combatRole && catalogRung.doctrine ? doctrineStep(bot, role, Number(catalogRung.tier) || 1, true) : null;
      }
      // Market restocks that keep failing (a faction part nobody sells) drop
      // the fit; GM outfitting gives the pilot a fresh one out of sight.
      const tries = (catalogRestocks.get(Number(bot.characterID)) || []).filter((at) => Date.now() - at < 6 * 3_600_000);
      if (tries.length >= 3) {
        try { require("./playerBotFitCatalogRuntime").forget(bot, currentHull); } catch (_) { /* retried */ }
        catalogRestocks.delete(Number(bot.characterID));
        return null;
      }
      return (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, catalogRung) ? { ...catalogRung, replenishOnly: true } : null;
    }
    const roleRungs = roleLadder(role, bot);
    const ladder = (typeof fitDoctrines === "function" && fitDoctrines()
      ? fitDoctrines().selectPilotLadder(roleRungs, bot, role, currentHull)
      : roleRungs).filter((rung) => typeof styleAllowsHull !== "function" || styleAllowsHull(bot, role, rung.hullTypeID))
      .filter((rung) => typeof capitalHullAllowed !== "function" || capitalHullAllowed(bot, rung.hullTypeID));
    let currentIndex = ladder.findIndex((rung) => rung.hullTypeID === currentHull);
    // Off-ladder / cross-race / cross-branch / forgotten-catalog naked or
    // under-fitted active hull: resolve a purchasable T1 refit target BEFORE
    // falling through to doctrineStep or buying a brand-new hull.
    if (currentIndex < 0 && typeof isRefittableActiveHull === "function" && isRefittableActiveHull(currentHull) &&
        !(typeof isRefitBackedOff === "function" && isRefitBackedOff(bot.characterID, currentHull)) &&
        typeof hasRoleShipFit === "function" && !hasRoleShipFit(bot, role, { allowPartialDrones: true, ignoreStyle: true }) &&
        typeof resolveRefitRungForHull === "function") {
      const refitCandidate = resolveRefitRungForHull(role, currentHull);
      if (refitCandidate) {
        const compatRefit = adapt(refitCandidate);
        const usableRefit = compatRefit && (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, compatRefit);
        if (usableRefit) {
          const refitPlan = { ...compatRefit, replenishOnly: true, minBalance: 0 };
          if (typeof computeReplenishLocalCoverage !== "function" ||
              Number(computeReplenishLocalCoverage(bot, refitPlan, 0).totalMissingAfterShip) > 0) {
            return refitPlan;
          }
        }
      }
    }
    // Combat pilots move onto the doctrine at a tier above their ladder hull.
    if (combatRole && options.skipDoctrine !== true) {
      const flownTier = currentIndex >= 0 ? Number(ladder[currentIndex].maxSiteDifficulty) || 0 : 0;
      const doctrine = doctrineStep(bot, role, flownTier, false);
      if (doctrine) return doctrine;
    }
    // A trader in another race's hauler climbs from that hauler's tier.
    if (role === "trade" && currentIndex < 0) {
      const flown = (SHIP_LADDER.trade || []).map(resolveShipLadderRung).filter(Boolean)
        .find((rung) => rung.hullTypeID === currentHull);
      if (flown) currentIndex = ladder.findIndex((rung) => rung.tier === flown.tier);
    }
    const currentRung = currentIndex >= 0 && ladder[currentIndex].hullTypeID === currentHull ? adapt(ladder[currentIndex]) : null;
    if (currentRung && ((currentRung.moduleTypeIDs || []).length || (currentRung.droneTypeIDs || []).length || (currentRung.fighterTypeIDs || []).length || (currentRung.cargoTypeIDs || []).length || (currentRung.fitCargoPlan || []).length)) {
      const itemStore = require("../inventory/itemStore");
      const liveFitting = require("../fitting/liveFittingState");
      const shipID = Number(character.shipID) || 0;
      const fitted = (typeof listItemsAtLocation === "function"
        ? listItemsAtLocation(itemStore, bot.characterID, shipID)
        : itemStore.listCharacterItems(bot.characterID, { locationID: shipID }))
        .filter((item) => (currentRung.starterExploration
          ? liveFitting.isFittedModuleItem(item)
          : (Number(item.flagID) >= 11 && Number(item.flagID) <= 34) ||
            // Reviewed fits carry rigs (flags 92-94); without them here every
            // progressionFit would read as missing a module forever.
            (currentRung.progressionFit && Number(item.flagID) >= 92 && Number(item.flagID) <= 94)));
      let missingModule = false;
      let offlineModule = false;
      if (currentRung.progressionFit && currentRung.fitSlotPlan?.length) {
        // Reviewed fits are slot plans: a compatible market variant fitted in
        // a slot satisfies it, which the per-type counts below cannot see.
        missingModule = !shipMatchesRungModules(fitted.filter(liveFitting.isFittedModuleItem), liveFitting, currentRung);
      } else {
        const fittedModuleCounts = new Map();
        for (const item of fitted) fittedModuleCounts.set(Number(item.typeID), (fittedModuleCounts.get(Number(item.typeID)) || 0) + 1);
        const requiredModuleCounts = new Map();
        for (const typeID of currentRung.moduleTypeIDs || []) requiredModuleCounts.set(Number(typeID), (requiredModuleCounts.get(Number(typeID)) || 0) + 1);
        missingModule = [...requiredModuleCounts].some(([typeID, count]) => (fittedModuleCounts.get(typeID) || 0) < count);
        offlineModule = [...requiredModuleCounts].some(([typeID, count]) =>
          fitted.filter((item) => Number(item.typeID) === typeID).slice(0, count)
            .some((item) => !liveFitting.isEffectivelyOnlineModule(item)));
      }
      const cargo = typeof listItemsAtLocation === "function"
        ? listItemsAtLocation(itemStore, bot.characterID, shipID, itemStore.ITEM_FLAGS.CARGO_HOLD)
        : itemStore.listCharacterItems(bot.characterID, { locationID: shipID, flagID: itemStore.ITEM_FLAGS.CARGO_HOLD });
      const cargoCounts = new Map();
      for (const item of cargo) cargoCounts.set(Number(item.typeID), (cargoCounts.get(Number(item.typeID)) || 0) + getInventory().unitsOf(item));
      const requiredCargo = new Map();
      for (const typeID of currentRung.cargoTypeIDs || []) requiredCargo.set(typeID, (requiredCargo.get(typeID) || 0) + 1);
      let missingCargo = [...requiredCargo].some(([typeID, count]) => (cargoCounts.get(typeID) || 0) < count);
      if (!missingCargo && typeof fitDoctrines === "function" && fitDoctrines()?.needsReplenishment(bot, currentRung, shipID)) {
        // A low reserve can be a full load in the high slots (Porpoise bursts).
        // Recheck only a triggered order. Missing fighters still require their own bay.
        for (const item of fitted) {
          if (!isLoadedWeaponCharge(item, liveFitting)) continue;
          const id = Number(item.typeID);
          cargoCounts.set(id, (cargoCounts.get(id) || 0) + getInventory().unitsOf(item));
        }
        const { cargoTypeIDs, fitCargoPlan, fighterTypeIDs } = currentRung;
        missingCargo = getUpgradePackageNeeds({ cargoTypeIDs, fitCargoPlan })
          .some(({ typeID, quantity }) => (cargoCounts.get(typeID) || 0) < quantity);
        if (!missingCargo && fighterTypeIDs?.length) {
          const bay = listItemsAtLocation(itemStore, bot.characterID, shipID, itemStore.ITEM_FLAGS.FIGHTER_BAY);
          missingCargo = getUpgradePackageNeeds({ fighterTypeIDs }).some(({ typeID, quantity }) =>
            bay.reduce((n, item) => n + (Number(item.typeID) === typeID ? getInventory().unitsOf(item) : 0), 0) < quantity);
        }
      }
      const bay = typeof listItemsAtLocation === "function"
        ? listItemsAtLocation(itemStore, bot.characterID, shipID, itemStore.ITEM_FLAGS.DRONE_BAY)
        : itemStore.listCharacterItems(bot.characterID, { locationID: shipID, flagID: itemStore.ITEM_FLAGS.DRONE_BAY });
      const counts = new Map();
      for (const item of bay) counts.set(Number(item.typeID), (counts.get(Number(item.typeID)) || 0) + getInventory().unitsOf(item));
      const required = new Map();
      for (const typeID of currentRung.droneTypeIDs || []) required.set(typeID, (required.get(typeID) || 0) + 1);
      const needsDrones = [...required].some(([typeID, count]) => (counts.get(typeID) || 0) < count);
      if ((needsDrones || missingModule || offlineModule || missingCargo) && (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, ladder[currentIndex])) return { ...currentRung, replenishOnly: true };
    }
    // The seeded capital exists so security pilots can start in a cruiser that
    // can hold a researched anomaly wave. Buying a Tristan first strands the
    // pilot behind profit gates before it can survive even a beginner site.
    if (role === "security" && currentIndex < 0) {
      const balance = Number.isFinite(Number(options.balanceOverride))
        ? Math.max(0, Number(options.balanceOverride))
        : Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
      const starter = selectBootstrapRung(role, currentIndex, balance, ladder, bot);
      if (starter && (readyByUpgrade || hasSkills(bot, starter.requiredSkills)) && (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, starter)) {
        return starter;
      }
    }
    const next = ladder[currentIndex + 1] || null;
    return next && (readyByUpgrade || hasSkills(bot, next.requiredSkills)) && (typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, next) ? next : null;
  })();
  return adapt(chosen);
}

function startCombatReplenishment(combatOperation, bot) {
  const role = combatOperation.mode === "piracy" ? "piracy" : "security";
  const rung = nextShipUpgrade(bot, role);
  if (!rung || rung.replenishOnly !== true) return null;

  const wallet = require("../account/walletState").getCharacterWallet(bot.characterID);
  const balance = Math.max(0, Number(wallet && wallet.balance) || 0);
  if (!balance) return null;

  const marketStationID = findUpgradeMarketStation(bot, rung, null, {
    autonomous: combatOperation.autonomous === true,
    sourceOperation: combatOperation,
    maxSpend: balance,
  });
  if (!marketStationID) return null;
  const upgrade = buildCombatReplenishmentOperation(combatOperation, bot, rung, marketStationID, balance);
  record(upgrade, `Replacing missing combat-fit parts for ${upgrade.resumeCombat.siteLabel || "the active anomaly"}; the original site will resume after fitting.`);
  (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(upgrade);
  return upgrade;
}

function buildCombatReplenishmentOperation(combatOperation, bot, rung, marketStationID, balance) {
  const role = combatOperation.mode === "piracy" ? "piracy" : "security";
  const resumeCombat = structuredClone(combatOperation);
  Object.assign(resumeCombat, {
    kind: "combat",
    status: "active",
    stage: "to-home",
    routeTaskID: null,
    tripStartedAt: null,
    targetID: null,
    pendingCombatAction: null,
    lastDestroyedTargetID: null,
    wreckMissingSinceAt: null,
    emergencyRetreat: false,
    siteAbandoned: false,
    siteIncomplete: true,
    siteFailureReason: "combat-fit-replenishment",
  });
  const upgrade = baseOperation("upgrade", bot, {
    stage: "to-market",
    role,
    name: rung.name,
    hullTypeID: rung.hullTypeID,
    moduleTypeIDs: [...(rung.moduleTypeIDs || [])],
    droneTypeIDs: [...(rung.droneTypeIDs || [])],
    fighterTypeIDs: [...(rung.fighterTypeIDs || [])],
    cargoTypeIDs: [...(rung.cargoTypeIDs || [])],
    fitCargoPlan: (rung.fitCargoPlan || []).map((entry) => ({ ...entry })),
    replenishOnly: true,
    marketStationID: normalizePositiveInteger(marketStationID),
    maxSpend: Math.round(balance * 100) / 100,
    spent: 0,
    pending: null,
    newShipID: null,
    autonomous: true,
    ...(rung.progressionFit ? { progressionFit: true, fitSlotPlan: rung.fitSlotPlan, fitCargoPlan: rung.fitCargoPlan } : {}),
    resumeCombat,
  });
  return upgrade;
}

function prepareResumedCombat(upgrade) {
  if (!upgrade || !upgrade.resumeCombat || upgrade.resumeCombat.kind !== "combat") return null;
  const resumed = upgrade.resumeCombat;
  resumed.status = "active";
  resumed.stage = "to-home";
  resumed.routeTaskID = null;
  resumed.spent = Math.round(((Number(resumed.spent) || 0) + (Number(upgrade.spent) || 0)) * 100) / 100;
  resumed.siteIncomplete = true;
  resumed.siteAbandoned = false;
  return resumed;
}

function getUpgradePackageNeeds(rung) {
  if (!rung) return [];
  const counts = new Map();
  if (rung.replenishOnly !== true && Number(rung.hullTypeID) > 0) counts.set(Number(rung.hullTypeID), 1);
  for (const typeID of [
    ...(rung.moduleTypeIDs || []),
    ...(rung.droneTypeIDs || []),
    ...(rung.fighterTypeIDs || []),
    ...(rung.cargoTypeIDs || []),
  ]) {
    const numericTypeID = Number(typeID) || 0;
    if (numericTypeID) counts.set(numericTypeID, (counts.get(numericTypeID) || 0) + 1);
  }
  for (const entry of Array.isArray(rung.fitCargoPlan) ? rung.fitCargoPlan : []) {
    const typeID = Number(entry && entry.typeID) || 0;
    const quantity = Math.max(0, Math.trunc(Number(entry && entry.quantity) || 0));
    if (typeID && quantity) counts.set(typeID, (counts.get(typeID) || 0) + quantity);
  }
  return [...counts].map(([typeID, quantity]) => ({ typeID, quantity }));
}

// Only the additional, station-specific snapshots have a deadline. The
// original market snapshot must still be ready before falling back.
const LOCAL_UPGRADE_WAIT_MS = 45_000;
// With a 30s director retry, 900 distinct quantities can require 23 waves
// of 40 admissions. Allow two more passes without flooding the shared queue.
const LOCAL_UPGRADE_ADMISSION_MS = 750_000;
const localUpgradeWaits = new Map();
// The economy queue also serves colony, pricing and other strategic work.
// Limit outstanding local packages (including the matching original quote)
// to 40 of its 64 slots. Abandoned requests age out without another timer.
const pendingLocalQuotes = new Map();
// An earlier pilot can finish a key and release its slot before another
// pilot in the same pass gets to read it. Let that pilot consult the shared
// cache even at capacity. Never cache prices or permissions here.
const readyLocalQuoteKeys = new Map();
function requestLocalUpgradeQuote(economy, key, needs) {
  const now = Date.now();
  while (pendingLocalQuotes.size) {
    const [oldest, since] = pendingLocalQuotes.entries().next().value;
    if (now - since < LOCAL_UPGRADE_WAIT_MS) break;
    pendingLocalQuotes.delete(oldest);
  }
  if (pendingLocalQuotes.size >= 40 && !pendingLocalQuotes.has(key) &&
      !(readyLocalQuoteKeys.get(key) > now)) return undefined;
  const rows = economy.getUpgradePlanningCandidates(needs);
  if (Array.isArray(rows)) {
    pendingLocalQuotes.delete(key);
    readyLocalQuoteKeys.delete(key);
    if (readyLocalQuoteKeys.size >= 128) readyLocalQuoteKeys.delete(readyLocalQuoteKeys.keys().next().value);
    // A quote may outlive its reference. Permit a cache lookup on later
    // director passes while that reference is warming again.
    readyLocalQuoteKeys.set(key, now + LOCAL_UPGRADE_WAIT_MS);
  } else if (!pendingLocalQuotes.has(key)) {
    readyLocalQuoteKeys.delete(key);
    pendingLocalQuotes.set(key, now);
  }
  return rows;
}

function localUpgradePending(characterID, target, submitted, now = Date.now()) {
  const prior = localUpgradeWaits.get(characterID);
  if (prior && prior.target === target) {
    if (submitted && prior.requestedAt == null) prior.requestedAt = now;
    return now - prior.since < LOCAL_UPGRADE_ADMISSION_MS &&
      (prior.requestedAt == null || now - prior.requestedAt < LOCAL_UPGRADE_WAIT_MS);
  }
  localUpgradeWaits.delete(characterID);
  while (localUpgradeWaits.size) {
    const [oldest, entry] = localUpgradeWaits.entries().next().value;
    if (localUpgradeWaits.size < 4096 && now - entry.since < 2 * LOCAL_UPGRADE_ADMISSION_MS) break;
    localUpgradeWaits.delete(oldest);
  }
  localUpgradeWaits.set(characterID, { target, since: now, requestedAt: submitted ? now : null });
  return true;
}

// Station selection is the only delegated part of a dashboard order.
// Replanning requires the explicit origin on the persisted operation.
function dashboardUpgradeSelection(rung, options) {
  if (!rung || options.dashboardUpgrade !== true || options.autonomous === true ||
      options.rung || options.marketStationID || options.sourceOperation || options.fleetDutyCommanderID ||
      options.capsuleRecovery || options.warMobilizationSupportID || rung.fleetDutyCommanderID ||
      rung.resumeCombat || rung.capsuleRecovery || rung.warMobilizationSupportID) return false;
  if (options.planning === true) {
    return options.autonomous === false && rung.kind === "upgrade" && Boolean(rung.operationID) &&
      rung.autonomous === false && rung.dashboardUpgrade === true;
  }
  return !rung.kind && !rung.operationID && !rung.marketStationID && rung.autonomous !== true;
}

// Private to the initial selection in startSavedFitting. Never put this
// permission on an operation or infer it from a fitting or a fleet ID.
const SAVED_FIT_MARKET = Symbol("saved-fit-market");

// Read-only planning identity. Do not create an actor session for market checks.
function upgradeAccessSession(characterID, corporationID, allianceID, shipTypeID) {
  return {
    characterID, charID: characterID, charid: characterID,
    corporationID, corpid: corporationID, allianceID, allianceid: allianceID,
    shipTypeID, isGM: false, role: 0n,
  };
}

function localUpgradeIdentity(bot, char, rung, options) {
  const dashboard = dashboardUpgradeSelection(rung, options);
  const savedFit = options.purpose === SAVED_FIT_MARKET;
  if (!rung || (!dashboard && !savedFit && (options.autonomous !== true || rung.autonomous === false || rung.dashboardUpgrade === true)) ||
      options.humanControlled || options.fleetDutyCommanderID || (rung.kind && rung.kind !== "upgrade") ||
      rung.fleetDutyCommanderID || rung.capital || rung.modulesInTransit || Number(rung.sourceStationID) > 0 ||
      rung.pending || rung.pendingBuyOrder || Number(rung.spent) > 0 || Number(rung.newShipID) > 0) return null;
  const characterID = normalizePositiveInteger(bot && bot.characterID);
  const corporationID = normalizePositiveInteger(char.corporationID);
  const allianceID = normalizePositiveInteger(char.allianceID);
  const systemID = normalizePositiveInteger(char.solarSystemID);
  const shipTypeID = normalizePositiveInteger(char.shipTypeID);
  const hullTypeID = normalizePositiveInteger(rung.hullTypeID);
  // peekCharacterRecord is indexed by characterID; raw records can omit it.
  if (!characterID || (char.characterID != null && Number(char.characterID) !== characterID) || !corporationID ||
      !systemID || !shipTypeID || !hullTypeID || !normalizePositiveInteger(char.shipID) ||
      (rung.replenishOnly && shipTypeID !== hullTypeID) ||
      (bot.corporationID && Number(bot.corporationID) !== corporationID)) return null;
  for (const source of [rung.kind || rung.operationID ? rung : null, options.sourceOperation, rung.resumeCombat]) {
    if (source && ((source.autonomous !== true && !(dashboard && source === rung)) || source.fleetDutyCommanderID ||
        Number(source.characterID) !== characterID ||
        (source.corporationID && Number(source.corporationID) !== corporationID))) return null;
  }
  try {
    const security = worldData.getSolarSystemByID(systemID)?.security;
    if (!Number.isFinite(security) || security > 0) return null;
    const registry = require("../inventory/itemTypeRegistry");
    const ships = [...new Set([shipTypeID, hullTypeID])];
    for (const id of ships) {
      const type = registry.resolveItemByTypeID(id);
      if (!normalizePositiveInteger(type?.groupID) || isRestrictedCapitalHull(id) ||
          SUPER_CAPITAL_GROUPS_FALLBACK.has(Number(type.groupID))) return null;
    }
    // A player may explicitly order this fit from the fleet itself. Fleet
    // membership still protects the pilot from automatic reassignment.
    if (!savedFit && require("./playerBotCapacityRuntime").getHumanControlledBotIDs([bot]).has(characterID)) return null;
    const session = upgradeAccessSession(characterID, corporationID, allianceID, shipTypeID);
    return { session, ships, systemID };
  } catch (_) { return null; }
}

function localUpgradeAccess(identity, stationID) {
  try {
    const { session, ships, systemID } = identity;
    const state = require("../structure/structureState");
    const structure = state.getStructureByID(stationID, { refresh: false });
    if (!structure || Number(structure.structureID || structure.itemID) !== stationID ||
        Number(structure.solarSystemID) !== systemID ||
        Number(structure.ownerCorpID || structure.ownerID) !== session.corporationID ||
        structure.destroyedAt || structure.unanchoring || structure.dockable !== true ||
        state.isDockingServiceOnline(structure) !== true) return false;
    for (const shipTypeID of ships) {
      if (state.hasStructureOneWayUndockRestriction(structure, shipTypeID) !== false) return false;
      const access = state.canCharacterDockAtStructure(session, structure, { shipTypeID, ignoreRestrictions: false });
      if (access?.success !== true || access.data?.oneWayUndock || access.data?.bypassed) return false;
    }
    const { STRUCTURE_SERVICE_ID } = require("../structure/structureConstants");
    return require("../structure/structurePayloads")
      .characterHasStructureService(session, structure, STRUCTURE_SERVICE_ID.MARKET) === true;
  } catch (_) { return false; }
}

// Distinguish a denied structure from one that merely lost local priority.
// A failed read must never authorize abandoning an existing route.
function refillBerthAccess(stationID, char, bot, needsMarket) {
  if (stationID < 1_000_000_000) return canShipDockAtStationID(stationID, char.shipTypeID, bot);
  const state = require("../structure/structureState");
  const structure = state.getStructureByID(stationID, { refresh: false });
  if (!structure || structure.destroyedAt || structure.unanchoring || structure.dockable === false ||
      state.isDockingServiceOnline(structure) === false) return false;
  const session = upgradeAccessSession(Number(bot.characterID), Number(char.corporationID),
    Number(char.allianceID) || 0, Number(char.shipTypeID));
  const dock = state.canCharacterDockAtStructure(session, structure, { shipTypeID: session.shipTypeID, ignoreRestrictions: false });
  if (dock?.success === false || dock?.data?.oneWayUndock) return false;
  if (dock?.success !== true || dock.data?.bypassed) return null;
  if (!needsMarket) return true;
  const { STRUCTURE_SERVICE_ID } = require("../structure/structureConstants");
  return require("../structure/structurePayloads").characterHasStructureService(session, structure, STRUCTURE_SERVICE_ID.MARKET);
}

function normalizedUpgradeNeeds(needs) {
  // getUpgradePackageNeeds already aggregates repeated modules and cargo.
  return needs.filter(({ typeID, quantity }) => Number.isSafeInteger(typeID) && typeID > 0 &&
    Number.isSafeInteger(quantity) && quantity > 0).sort((a, b) => a.typeID - b.typeID);
}

function prepareUpgradeMarketNeeds(bot, rung, options = {}) {
  const resolvedRung = skillCompatibleUpgradeRung(bot, rung);
  const char = getCharacterRecord(bot && bot.characterID) || {};
  const dockedAt = normalizePositiveInteger(char.stationID || char.structureID);
  const identity = localUpgradeIdentity(bot, char, resolvedRung, options);
  const fullNeeds = getUpgradePackageNeeds(resolvedRung);
  const replenish = resolvedRung?.replenishOnly === true;
  let onShip = replenish && (dockedAt || identity) ? collectOnShipPartCounts(bot, resolvedRung) : null;
  const coverage = onShip ? computeReplenishLocalCoverage(bot, resolvedRung, dockedAt, onShip) : null;
  // Other markets keep their previous policy (full package in space).
  const originalNeeds = dockedAt && coverage ? coverage.missingNeeds : fullNeeds;
  const effectiveNeeds = normalizedUpgradeNeeds(coverage ? coverage.missingNeeds : fullNeeds);
  const needsAt = (stationID) => {
    if (!replenish || stationID === dockedAt) return effectiveNeeds;
    // In space the old selector quotes a full package. For an actual route
    // change, credit the same ship at both berths without creating a session.
    onShip ??= collectOnShipPartCounts(bot, resolvedRung);
    try {
      return normalizedUpgradeNeeds(computeReplenishLocalCoverage(bot, resolvedRung, stationID, onShip).missingNeeds);
    } catch (_) {
      return normalizedUpgradeNeeds(computeReplenishLocalCoverage(bot, resolvedRung, 0, onShip).missingNeeds);
    }
  };
  return {
    char, resolvedRung, identity, dockedAt, fullNeeds, originalNeeds, effectiveNeeds, needsAt,
    precomputedNeedsKey: JSON.stringify(effectiveNeeds),
  };
}

function upgradeQuoteCents(row) {
  if (row?.complete !== true || !Number.isFinite(row.estimatedCost) || row.estimatedCost <= 0) return 0;
  const cents = Math.round(row.estimatedCost * 100);
  return Number.isSafeInteger(cents) ? cents : 0;
}

// An operator command must return synchronously. When the worker's reference
// is cold, use the same scalar seed/Jita prices as the upgrade budget. An
// unresolved scalar must not let an expensive hub set the local price ceiling.
function operatorUpgradePrices(economy, needs) {
  const prices = new Map();
  try {
    for (const { typeID } of needs) {
      const price = economy.getSeedReferencePrice(typeID) || economy.getJitaReferencePrice(typeID);
      if (!Number.isFinite(price) || price <= 0) return null;
      prices.set(typeID, price);
    }
  } catch (_) { return null; }
  return prices;
}

function localUpgradeReference(bot, prices, needs, candidates) {
  if (prices && needs.every(({ typeID }) => Number.isFinite(prices.get(typeID)) && prices.get(typeID) > 0)) {
    const sum = needs.reduce((total, { typeID, quantity }) => total + prices.get(typeID) * quantity, 0);
    if (Number.isSafeInteger(Math.round(sum * 100)) && sum >= 0.01) return Math.round(sum * 100);
  }
  const hub = Number(hubStationFor(bot));
  const quotes = new Map();
  for (const row of candidates) {
    const cents = upgradeQuoteCents(row);
    const id = Number(row.stationID);
    if (!id || !cents || quotes.has(id)) continue;
    if (id === hub) return cents;
    if (id >= 1_000_000_000) continue;
    const station = worldData.getStationByID(id);
    const security = station && worldData.getSolarSystemByID(station.solarSystemID)?.security;
    if (Number.isFinite(security) && security >= 0.45) quotes.set(id, cents);
  }
  const sorted = [...quotes.values()].sort((a, b) => a - b);
  if (sorted.length < 3) return prices === null ? null : 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function affordableLocalUpgrade(bot, rung, options, cost) {
  try {
    const balance = require("../account/walletState").getCharacterWallet(bot.characterID)?.balance;
    if (balance == null || !Number.isFinite(Number(balance)) || Math.round(Number(balance) * 100) < cost) return false;
    if (rung.kind === "upgrade" && rung.maxSpend == null) return false;
    for (const limit of [rung.maxSpend, options.maxSpend]) {
      if (limit === undefined) continue;
      const remaining = Number(limit) - Number(rung.spent ?? 0);
      if (!Number.isFinite(remaining) || Math.round(remaining * 100) < cost) return false;
    }
    return true;
  } catch (_) { return false; }
}

function* localUpgradeStations(identity, dockedAt) {
  if (dockedAt && localUpgradeAccess(identity, dockedAt)) yield dockedAt;
  let home;
  try { home = require("./playerBotHomeBaseRuntime").getHomeBase(identity.session.corporationID); }
  catch (_) { return; }
  const id = normalizePositiveInteger(home?.stationID);
  if (id && id !== dockedAt && Number(home.systemID) === identity.systemID && localUpgradeAccess(identity, id)) yield id;
}

// A pilot in a capsule takes the nearest market that sells the whole
// package, at any security: a pod has nothing to lose, and the high-sec-only
// rule sent pods from null-sec on 20-jump trips while the pilot sat idle.
const CAPSULE_MARKET_MAX_JUMPS = 15;
function findCapsuleRecoveryStation(bot, rung) {
  const needs = getUpgradePackageNeeds(rung);
  if (!needs.length) return 0;
  let candidates = [];
  try { candidates = require("./playerBotEconomyRuntime").findSellStationsForPackage(needs); } catch (_) { candidates = []; }
  const complete = candidates.filter((candidate) => candidate.complete && !candidate.isJita).slice(0, 60);
  let best = null;
  for (const candidate of complete) {
    const station = worldData.getStationByID(Number(candidate.stationID));
    const systemID = Number(station && station.solarSystemID) || 0;
    if (!systemID) continue;
    const route = require("./playerBotSpaceRuntime").previewSystemRoute(bot, systemID);
    if (!route || !route.success) continue;
    const hops = Number(route.hops) || 0;
    if (hops > CAPSULE_MARKET_MAX_JUMPS) continue;
    if (!best || hops < best.hops || (hops === best.hops && candidate.estimatedCost < best.estimatedCost)) {
      best = { stationID: Number(candidate.stationID), hops, estimatedCost: candidate.estimatedCost };
    }
  }
  return best ? best.stationID : 0;
}

function findUpgradeMarketStation(bot, rungOrOperation, precomputedCandidates = null, options = {}) {
  const characterID = Number(bot && bot.characterID);
  const target = String(rungOrOperation?.operationID || "") + "/" + Number(rungOrOperation?.hullTypeID);
  // Manual and unrelated synchronous selectors also run for this pilot.
  // They neither own nor reset the director's pending upgrade deadline.
  const ownsWait = options.planning === true && (options.autonomous === true || dashboardUpgradeSelection(rungOrOperation, options)) &&
    (!rungOrOperation?.kind || rungOrOperation.kind === "upgrade");
  const finish = (stationID) => {
    if (ownsWait) localUpgradeWaits.delete(characterID);
    return stationID;
  };
  const corpHangarStationID = Number(rungOrOperation && rungOrOperation.corpHangarStationID) || 0;
  if (corpHangarStationID && corpHangarStationID === Number(rungOrOperation.marketStationID)) return finish(corpHangarStationID);
  if (options.planning && options.humanControlled && rungOrOperation.kind === "upgrade" &&
      rungOrOperation.replenishOnly && rungOrOperation.marketStationID) {
    return finish(rungOrOperation.marketStationID);
  }
  const prepared = prepareUpgradeMarketNeeds(bot, rungOrOperation, options);
  const { resolvedRung, char, dockedAt, fullNeeds, originalNeeds: needs, identity } = prepared;
  // Ordinary changes need full coverage. If the old berth is unusable,
  // allow an affordable partial supply through the existing fallback path.
  const checkedDestination = (id, rows) => {
    const previous = Number(rungOrOperation.marketStationID);
    if (!options.planning || rungOrOperation.kind !== "upgrade" || !previous || previous === id ||
        !resolvedRung.replenishOnly || rungOrOperation.sourceStationID || rungOrOperation.modulesInTransit ||
        rungOrOperation.corporationKit || rungOrOperation.kitReturnStationID) return id;
    if (!char.shipID || Number(char.shipTypeID) !== targetHullTypeID) return previous;
    try {
      const missing = prepared.needsAt(id);
      if (!id || refillBerthAccess(id, char, bot, missing.length > 0) !== true) return previous;
      if (!missing.length) return id;
      const row = rows.find(candidate => Number(candidate.stationID) === id);
      const cost = Math.round(row?.estimatedCost * 100);
      if (!Number.isSafeInteger(cost) || cost <= 0 ||
          !affordableLocalUpgrade(bot, rungOrOperation, options, cost)) return previous;
      const quoted = new Map(needs.map(item => [Number(item.typeID), item.quantity]));
      if (row.complete && missing.every(item => quoted.get(item.typeID) >= item.quantity)) return id;
      if (previous < 1_000_000_000) return previous;
      // The worker reports aggregate units. Prove at least one offered unit
      // belongs to a type still missing after crediting the new hangar.
      for (const item of missing) quoted.delete(item.typeID);
      const alreadyCovered = [...quoted.values()].reduce((sum, qty) => sum + qty, 0);
      if (!(row.coverage > alreadyCovered)) return previous;
      const needsMarket = prepared.needsAt(previous).length > 0;
      return refillBerthAccess(previous, char, bot, needsMarket) === false ? id : previous;
    } catch (_) { return previous; }
  };
  const plan = options.marketPlan;
  if (plan && identity) {
    plan.identity = JSON.stringify([characterID, char.shipID, char.shipTypeID, char.corporationID,
      char.allianceID, char.solarSystemID, dockedAt, resolvedRung.hullTypeID,
      resolvedRung.replenishOnly === true, normalizedUpgradeNeeds(fullNeeds), prepared.effectiveNeeds]);
  }
  if (ownsWait && (!identity || localUpgradeWaits.get(characterID)?.target !== target)) localUpgradeWaits.delete(characterID);
  if (dockedAt && resolvedRung?.replenishOnly && !needs.length) return finish(dockedAt);
  const activeShipTypeID = normalizePositiveInteger(char.shipTypeID || (bot && bot.shipTypeID));
  const targetHullTypeID = normalizePositiveInteger(resolvedRung && resolvedRung.hullTypeID);
  const capitalRestricted = typeof isRestrictedCapitalHull === "function" && (
    isRestrictedCapitalHull(activeShipTypeID) ||
    Boolean(resolvedRung && resolvedRung.replenishOnly === true && isRestrictedCapitalHull(targetHullTypeID))
  );
  const fallbackHub = () => {
    if (capitalRestricted && typeof capitalSafeFallbackStation === "function") {
      return capitalSafeFallbackStation(bot, activeShipTypeID || targetHullTypeID);
    }
    return hubStationFor(bot);
  };
  const economy = require("./playerBotEconomyRuntime");
  const snapshots = new Map();
  if (Array.isArray(precomputedCandidates)) {
    if (options.precomputedNeedsKey) {
      if (options.precomputedNeedsKey === prepared.precomputedNeedsKey) {
        snapshots.set(options.precomputedNeedsKey, precomputedCandidates);
      } else if (options.planning && prepared.effectiveNeeds.length) {
        // Never commit a different request in a stale prefetch's turn.
        try { economy.getUpgradePlanningCandidates(prepared.effectiveNeeds); } catch (_) { /* retry */ }
        return null;
      }
    } else if (JSON.stringify(needs) === JSON.stringify(getUpgradePackageNeeds(rungOrOperation))) {
      snapshots.set(JSON.stringify(normalizedUpgradeNeeds(needs)), precomputedCandidates);
    }
  }
  const quote = (requested, local = false) => {
    const key = JSON.stringify(normalizedUpgradeNeeds(requested));
    if (!snapshots.has(key)) {
      let rows;
      if (options.planning === true) {
        try {
          rows = local
            ? requestLocalUpgradeQuote(economy, key, requested)
            : economy.getUpgradePlanningCandidates(requested);
        } catch (_) { rows = null; }
        // Admission was denied before consulting the economy. The original
        // planner must be able to request this same key after the deadline.
        if (local && rows === undefined) return undefined;
      } else {
        rows = economy.findSellStationsForPackage(requested);
      }
      snapshots.set(key, Array.isArray(rows) ? rows : null);
    }
    return snapshots.get(key);
  };
  const shipForDock = activeShipTypeID || targetHullTypeID;
  // Preserve registered corporation/alliance precedence. Without a registered
  // station there is no need to prefetch the full package just to test it.
  if (needs.length && (!identity || prepared.effectiveNeeds.length)) {
    try {
      const markets = require("./playerBotCorpMarketRuntime");
      if (!identity || typeof markets.stationFor !== "function" || markets.stationFor(bot)) {
        const rows = quote(needs);
        if (rows === null) return null;
        const home = markets.stocks(bot, needs, rows);
        if (home && canShipDockAtStationID(home, shipForDock, bot) &&
            (!capitalRestricted || stationSecurityOf(home) < 0.45)) return finish(checkedDestination(home, rows));
      }
    } catch (_) { /* unregistered or unavailable */ }
  }
  if (identity && !options.skipLocal) {
    let prices;
    for (const stationID of localUpgradeStations(identity, dockedAt)) {
      const missing = prepared.needsAt(stationID);
      if (!missing.length) return finish(stationID);
      if (prices === undefined) {
        try { prices = economy.getPlanningReferencePrices(fullNeeds.map(({ typeID }) => typeID)) || null; }
        catch (_) { prices = null; }
      }
      const rows = quote(missing, true);
      // A failed synchronous fit quote cannot be retried by the director.
      if (rows == null && options.purpose === SAVED_FIT_MARKET) return null;
      const cost = upgradeQuoteCents(rows?.find(row => Number(row.stationID) === stationID));
      if (rows && (!cost || !affordableLocalUpgrade(bot, resolvedRung, options, cost))) continue;
      // A cold reference is not a missing price. Otherwise a costly hub
      // could authorize an overpayment just before the real quote arrives.
      let referencePrices = prices;
      if (prices === null && !options.planning &&
          (options.dashboardUpgrade === true || options.purpose === SAVED_FIT_MARKET)) {
        referencePrices = operatorUpgradePrices(economy, missing);
        if (!referencePrices) continue;
        if (options.purpose === SAVED_FIT_MARKET) prices = referencePrices;
      }
      const reference = rows && (referencePrices === null && options.planning
        ? null : localUpgradeReference(bot, referencePrices, missing, rows));
      if (rows == null || (reference === null && options.planning)) {
        if (localUpgradePending(characterID, target, rows !== undefined)) return null;
        if (rungOrOperation.kind === "upgrade") return finish(rungOrOperation.marketStationID);
        if (plan) plan.timedOut = true;
        break;
      }
      if (cost * 5 > reference * 6) continue;
      if (plan) {
        plan.localCost = cost;
        plan.localNeedsKey = JSON.stringify(missing);
      }
      return finish(stationID);
    }
  }
  // No purchase is required. In space, wait for an eligible berth or the
  // existing recovery action instead of opening a zero-cost shopping trip.
  if (identity && !prepared.effectiveNeeds.length) return finish(Number(rungOrOperation.marketStationID) || 0);
  if (!needs.length) return finish(fallbackHub());
  const candidates = quote(needs);
  if (candidates === null) return null;
  if (ownsWait) localUpgradeWaits.delete(characterID);
  if (!candidates.length) return checkedDestination(fallbackHub(), candidates);
  // Partial regional supply must not hide a complete Jita package. Route
  // safety is checked before preferring a complete regional station or hub.
  const ownHub = capitalRestricted ? 0 : (Number(hubStationFor(bot)) || 0);
  const preferred = candidates;
  const stationCandidatesBySystem = new Map();
  for (const candidate of preferred) {
    const candStationID = Number(candidate.stationID) || 0;
    const station = worldData.getStationByID(candStationID) ||
      (typeof worldData.getStructureByID === "function" ? worldData.getStructureByID(candStationID) : null);
    if (!station) continue;
    const systemID = Number(station.solarSystemID) || 0;
    const system = worldData.getSolarSystemByID(systemID) || {};
    if (!systemID) continue;
    if (capitalRestricted) {
      if (!(Number(system.security) < 0.45)) continue;
      if (!canShipDockAtStationID(candStationID, shipForDock, bot)) continue;
    } else {
      if (!(Number(system.security) >= 0.45)) continue;
      if (candStationID >= 1_000_000_000 && !canShipDockAtStationID(candStationID, shipForDock, bot)) continue;
    }
    if (!stationCandidatesBySystem.has(systemID)) stationCandidatesBySystem.set(systemID, []);
    stationCandidatesBySystem.get(systemID).push({ ...candidate, systemID, security: Number(system.security) || 0 });
  }
  const routeCandidates = [];
  for (const [systemID, systemCandidates] of stationCandidatesBySystem) {
    systemCandidates.sort((left, right) =>
      Number(right.stationID === ownHub && right.complete) - Number(left.stationID === ownHub && left.complete) ||
      Number(right.complete) - Number(left.complete) ||
      right.coverage - left.coverage ||
      left.estimatedCost - right.estimatedCost ||
      left.stationID - right.stationID);
    const candidate = systemCandidates[0];
    const route = require("./playerBotSpaceRuntime").previewSystemRoute(bot, systemID);
    if (!route || !route.success) continue;
    if (!capitalRestricted && route.risk && (
      (Array.isArray(route.risk.lowsecSystemIDs) && route.risk.lowsecSystemIDs.length) ||
      (Array.isArray(route.risk.nullsecSystemIDs) && route.risk.nullsecSystemIDs.length)
    )) continue;
    routeCandidates.push({ ...candidate, hops: Number(route.hops) || 0 });
  }
  if (!capitalRestricted && routeCandidates.some((candidate) => candidate.stationID === ownHub && candidate.complete)) return checkedDestination(ownHub, candidates);
  routeCandidates.sort((left, right) =>
    Number(right.complete) - Number(left.complete) ||
    Number(left.isJita) - Number(right.isJita) ||
    right.coverage - left.coverage ||
    left.hops - right.hops ||
    right.security - left.security ||
    left.estimatedCost - right.estimatedCost ||
    left.stationID - right.stationID);
  return checkedDestination(Number(routeCandidates[0] && routeCandidates[0].stationID) || fallbackHub(), candidates);
}

function retargetUnpurchasedUpgrade(characterID, stationID) {
  const id = normalizePositiveInteger(characterID);
  const destinationID = normalizePositiveInteger(stationID);
  if (!id || !destinationID || runningBots.has(id) || interruptions.isBusy(id) ||
      interruptions.hasPending(id)) return { success: false, reason: "action-in-progress" };
  const operation = getOperation(id);
  if (!operation || operation.kind !== "upgrade" || !ACTIVE_STATUSES.has(operation.status) ||
      operation.pending || Number(operation.spent) > 0 || Number(operation.newShipID) > 0 ||
      !["to-market", "buy"].includes(operation.stage)) return { success: false, reason: "upgrade-not-retargetable" };
  if (Number(operation.marketStationID) === destinationID) return { success: true, unchanged: true, operation };
  const sourceStationID = normalizePositiveInteger(operation.sourceStationID);
  if ((operation.modulesInTransit || sourceStationID > 0) && destinationID !== sourceStationID) {
    return { success: false, reason: "upgrade-source-locked" };
  }
  if (operation.routeTaskID) {
    const task = getTasks().getTask(operation.routeTaskID);
    if (task && task.status === "running") return { success: false, reason: "route-in-progress" };
    if (task && ["queued", "leased"].includes(task.status)) {
      const canceled = getTasks().cancelTask(task.taskID, { flush: false });
      if (!canceled || !canceled.success) return { success: false, reason: "route-in-progress" };
    }
  }
  operation.marketStationID = destinationID;
  operation.stage = "to-market";
  operation.routeTaskID = null;
  record(operation, sourceStationID === destinationID
    ? `Restored confirmed hull source station ${destinationID}; the upgrade kit continues to its purchase destination.`
    : `Changed the unpurchased upgrade destination to station ${destinationID}, where market supply is available.`);
  (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
  return { success: true, operation };
}

function queueUpgradeForMarketCapacity(characterID, reason, retryAfterAtMs = Date.now() + 5 * 60 * 1000) {
  const id = normalizePositiveInteger(characterID);
  if (!id || runningBots.has(id)) return { success: false, reason: "action-in-progress" };
  const operation = getOperation(id);
  // A dashboard order may have committed a buy or locked a source before
  // the wallet projection catches up. Capacity must not cancel either one.
  if (operation?.dashboardUpgrade === true && operation.autonomous === false &&
      (operation.pendingBuyOrder || Number(operation.sourceStationID) > 0)) {
    return { success: false, reason: "upgrade-not-queueable" };
  }
  if (!operation || operation.kind !== "upgrade" || !ACTIVE_STATUSES.has(operation.status) ||
      operation.pending || Number(operation.spent) > 0 || Number(operation.newShipID) > 0 ||
      operation.modulesInTransit || !["to-market", "buy"].includes(operation.stage)) {
    return { success: false, reason: "upgrade-not-queueable" };
  }
  if (operation.routeTaskID) {
    const task = getTasks().getTask(operation.routeTaskID);
    if (task && task.status === "running") return { success: false, reason: "route-in-progress" };
    if (task && ["queued", "leased"].includes(task.status)) getTasks().cancelTask(task.taskID, { flush: false });
  }
  operation.status = "stopped";
  operation.loadSheddingPaused = false;
  delete operation.loadSheddingPausedAtMs;
  delete operation.loadSheddingPauseReason;
  operation.routeTaskID = null;
  operation.marketCapacityRetryAtMs = Math.max(Date.now() + 30_000, Number(retryAfterAtMs) || 0);
  record(operation, `${reason} The purchase has not started; the pilot can resume productive work while waiting for market capacity.`);
  (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
  return { success: true, operation };
}

async function queueUpgradeForMarketCapacityDurable(characterID, reason, retryAfterAtMs = Date.now() + 5 * 60 * 1000) {
  beginFlushBatch();
  try {
    return queueUpgradeForMarketCapacity(characterID, reason, retryAfterAtMs);
  } finally {
    await endFlushBatchDurable();
  }
}

// Market-variant groups from the reviewed-fit catalog: a fitted module
// counts for a planned slot when it is a compatible variant of the planned
// module. Built once; empty when the catalog is unavailable.
let fitVariantGroupsCache = null;
function fitVariantGroupByTypeID() {
  if (fitVariantGroupsCache) return fitVariantGroupsCache;
  const groups = new Map();
  try {
    const variants = require("./data/bot-progression-fits.json").variants || {};
    for (const [baseKey, list] of Object.entries(variants)) {
      const group = new Set([Number(baseKey), ...(Array.isArray(list) ? list.map(Number) : [])]
        .filter((id) => Number.isFinite(id) && id > 0));
      for (const id of group) groups.set(id, group);
    }
  } catch (_) { /* no catalog: exact matches only */ }
  fitVariantGroupsCache = groups;
  return groups;
}

function isFitVariantMatch(plannedTypeID, fittedTypeID) {
  const a = Number(plannedTypeID);
  const b = Number(fittedTypeID);
  if (a === b) return true;
  const group = fitVariantGroupByTypeID().get(a);
  return Boolean(group && group.has(b));
}

function shipMatchesRungModules(fitted, fitting, rung) {
  if (rung.progressionFit && rung.fitSlotPlan?.length) {
    return require("./playerBotFitResolver").onlineSlots(fitted, rung.fitSlotPlan, fitting.isEffectivelyOnlineModule)
      .every(Boolean);
  }
  const fittedCounts = new Map();
  for (const item of fitted) fittedCounts.set(Number(item.typeID), (fittedCounts.get(Number(item.typeID)) || 0) + 1);
  for (const typeID of rung.moduleTypeIDs || []) {
    const candidates = fitted.filter((item) => Number(item.typeID) === Number(typeID));
    let count = fittedCounts.get(Number(typeID)) || 0;
    if (count <= 0) {
      // Accept graceful T2->T1 substituted modules as well.
      const fallbacks = (typeof fitDoctrines === "function" && fitDoctrines()?.progression?.MODULE_SUBSTITUTIONS?.[Number(typeID)]) || [];
      let subID = fallbacks.find((altID) => (fittedCounts.get(Number(altID)) || 0) > 0);
      if (!subID && typeof isFitVariantMatch === "function") {
        for (const [fittedID, remaining] of fittedCounts) {
          if (remaining > 0 && isFitVariantMatch(typeID, fittedID)) {
            subID = fittedID;
            break;
          }
        }
      }
      if (!subID) return false;
      const subCandidates = fitted.filter((item) => Number(item.typeID) === Number(subID));
      count = fittedCounts.get(Number(subID)) || 0;
      fittedCounts.set(Number(subID), count - 1);
      const subMod = subCandidates[subCandidates.length - count];
      if (subMod && !fitting.isEffectivelyOnlineModule(subMod)) return false;
      continue;
    }
    fittedCounts.set(Number(typeID), count - 1);
    const module = candidates[candidates.length - count];
    if (module && !fitting.isEffectivelyOnlineModule(module)) return false;
  }
  return true;
}

// The pilot sits in a fitted ship of its job that only its skills keep it
// from flying (Luna, 2026-12-08: Shiro Pashanen in a full Enforcer, counted
// shipless and waiting for 25M ISK he did not have). Returns that rung, or
// null when the ship is not one of its job's fits, a module is missing, or a
// matching fit is already usable (the gap is not skills). Module types are
// matched without the online check: modules a pilot cannot use go offline.
function skillBlockedRung(bot, role) {
  const character = getCharacterRecord(bot && bot.characterID) || {};
  const hullID = Number(character.shipTypeID) || 0;
  const shipID = Number(character.shipID) || 0;
  if (!hullID || hullID === 670 || !shipID) return null;
  const rungs = typeof matchingRoleRungs === "function" ? matchingRoleRungs(bot, role, hullID) : [];
  if (!rungs.length) return null;
  const itemStore = require("../inventory/itemStore");
  const fitting = require("../fitting/liveFittingState");
  const fitted = listFitItemsMatching(itemStore, bot.characterID, shipID, item => fitting.isFittedModuleItem(item));
  const anyState = { isEffectivelyOnlineModule: () => true };
  const matching = rungs.filter((rung) => shipMatchesRungModules(fitted, anyState, rung));
  if (!matching.length || matching.some((rung) => canUseRung(bot, rung))) return null;
  return matching[0];
}

function hasRoleShipFit(bot, role, options = {}) {
  // A fleet command ship (Orca, Rorqual) is a mining ship for every purpose.
  if (role === "mining" && hasRoleShipFit(bot, "mining-command", options)) return true;
  const character = getCharacterRecord(bot && bot.characterID) || {};
  // A hull from the corporation's own fits is never off its style.
  if ((typeof corpLadder === "function" ? corpLadder(bot, role) : []).some((rung) => rung.hullTypeID === Number(character.shipTypeID))) options = { ...options, ignoreStyle: true };
  // Docked, a fighter in a hull its corporation's style does not name is not
  // fit: it rearms into the style. In space it fights with what it has.
  if (options.ignoreStyle !== true && Number(character.stationID || character.structureID) > 0 &&
      typeof styleAllowsHull === "function" && !styleAllowsHull(bot, role, character.shipTypeID) &&
      offMakerSwitchDue(bot)) return false;
  const rawCandidateRungs = typeof matchingRoleRungs === "function"
    ? matchingRoleRungs(bot, role, character.shipTypeID)
    : (SHIP_LADDER[role] || []).map(resolveShipLadderRung).filter((entry) => entry && Number(entry.hullTypeID) === Number(character.shipTypeID));
  const nonEmptyRaw = rawCandidateRungs.filter((entry) => Array.isArray(entry.moduleTypeIDs) && entry.moduleTypeIDs.length > 0);
  const candidateRungs = (nonEmptyRaw.length ? nonEmptyRaw : rawCandidateRungs)
    .filter((entry) => canUseRung(bot, entry));
  if (!candidateRungs.length) return false;
  const nonEmptyUsable = candidateRungs.filter((entry) => Array.isArray(entry.moduleTypeIDs) && entry.moduleTypeIDs.length > 0);
  const effectiveRungs = nonEmptyUsable.length ? nonEmptyUsable : candidateRungs;
  const itemStore = require("../inventory/itemStore");
  const fitting = require("../fitting/liveFittingState");
  const shipID = Number(character.shipID) || 0;
  const fitted = listFitItemsMatching(itemStore, bot.characterID, shipID, item => fitting.isFittedModuleItem(item));
  const rung = effectiveRungs.find((entry) => shipMatchesRungModules(fitted, fitting, entry));
  if (!rung) return false;
  const bay = listItemsAtLocation(
    itemStore,
    bot.characterID,
    shipID,
    itemStore.ITEM_FLAGS.DRONE_BAY,
  );
  // Launched drones belong to this fit too. Read the live scene rather than
  // treating a normal launch as a missing-drone casualty on the next hit.
  let entity = null;
  let deployedDrones = [];
  if (["security", "piracy"].includes(role)) {
    try {
      const space = require("./playerBotSpaceRuntime");
      if (space.getSpaceState(bot).inSpace) {
        const attached = space.getActorSpace(bot);
        entity = attached.entity;
        deployedDrones = require("./playerBotCombatRuntime").getControlledDrones(attached.scene, shipID);
      }
    } catch (_) {
      // A docked ship is checked from its persisted bay and Dogma attributes.
    }
  }
  const availableDrones = [...bay, ...deployedDrones.map((drone) => ({ ...drone, stacksize: 1, quantity: 1 }))];
  const droneCounts = new Map();
  for (const item of availableDrones) droneCounts.set(Number(item.typeID), (droneCounts.get(Number(item.typeID)) || 0) + getInventory().unitsOf(item));
  const requiredDrones = new Map();
  for (const typeID of rung.droneTypeIDs || []) requiredDrones.set(Number(typeID), (requiredDrones.get(Number(typeID)) || 0) + 1);
  if (options.allowPartialDrones === true && requiredDrones.size > 0) {
    if (![...requiredDrones].some(([typeID]) => (droneCounts.get(typeID) || 0) > 0)) return false;
  } else if ([...requiredDrones].some(([typeID, quantity]) => (droneCounts.get(typeID) || 0) < quantity)) return false;
  const cargo = listItemsAtLocation(
    itemStore,
    bot.characterID,
    shipID,
    itemStore.ITEM_FLAGS.CARGO_HOLD,
  );
  const cargoCounts = new Map();
  for (const item of cargo) cargoCounts.set(Number(item.typeID), (cargoCounts.get(Number(item.typeID)) || 0) + getInventory().unitsOf(item));
  const totalChargeCounts = new Map(cargoCounts);
  try {
    const shipItems = listFitItemsMatching(itemStore, bot.characterID, shipID, item => {
      const flag = Number(item && item.flagID) || 0;
      return flag >= 27 && flag <= 34 && Number(item.categoryID) === 8;
    });
    for (const item of shipItems) {
      const f = Number(item && item.flagID) || 0;
      if (f >= 27 && f <= 34 && Number(item.categoryID) === 8) {
        totalChargeCounts.set(Number(item.typeID), (totalChargeCounts.get(Number(item.typeID)) || 0) + getInventory().unitsOf(item));
      }
    }
  } catch (_) {}
  const requiredCargo = new Map();
  for (const typeID of rung.cargoTypeIDs || []) requiredCargo.set(Number(typeID), (requiredCargo.get(Number(typeID)) || 0) + 1);
  if ([...requiredCargo].some(([typeID, quantity]) => (cargoCounts.get(typeID) || 0) < quantity)) return false;
  // Community fits only need some of each charge left; guns empty it as they fire.
  // Never let utility cargo (Nanite Repair Paste, cap boosters, scripts) satisfy weapon ammo.
  const fitCharges = rung.fitCargoPlan || [];
  const ammoCharges = fitCharges.filter((entry) => entry && entry.ammunition === true);
  if (ammoCharges.length) {
    if (!ammoCharges.some((entry) => (totalChargeCounts.get(Number(entry.typeID)) || 0) > 0)) return false;
  } else if (fitCharges.length && !fitCharges.some((entry) => (totalChargeCounts.get(Number(entry.typeID)) || 0) > 0)) {
    return false;
  }
  // Align doctrine ammo restock check with the 25% partial-load acceptance in advanceUpgrade.
  const doctrineRequiredCharges = ammoCharges.length ? ammoCharges : fitCharges;
  if (rung.doctrine && doctrineRequiredCharges.some((entry) => (totalChargeCounts.get(Number(entry.typeID)) || 0) < Math.max(1, Math.floor(Number(entry.quantity) * 0.25)))) return false;
  // For combat roles with fitted turrets/launchers, verify weapons are not dry
  // (either loaded charge or compatible cargo charge).
  if (["security", "piracy", "sovereignty"].includes(role) &&
      typeof fitting.typeHasEffectName === "function" &&
      typeof fitting.isChargeCompatibleWithModule === "function") {
    const fittedWeapons = fitted.filter((item) => {
      try {
        return fitting.typeHasEffectName(Number(item.typeID), "turretFitted") ||
          fitting.typeHasEffectName(Number(item.typeID), "launcherFitted");
      } catch (_) { return false; }
    });
    if (fittedWeapons.length > 0) {
      let hasDry = false;
      try {
        const rearmRt = require("./playerBotRearmRuntime");
        if (rearmRt && typeof rearmRt.dryWeapons === "function") {
          hasDry = rearmRt.dryWeapons(bot, shipID).length > 0;
        } else {
          throw new Error("no dryWeapons");
        }
      } catch (_) {
        hasDry = fittedWeapons.some((weapon) => {
          let loaded = false;
          try {
            loaded = typeof fitting.getLoadedChargeByFlag === "function" &&
              Boolean(fitting.getLoadedChargeByFlag(Number(bot.characterID), shipID, weapon.flagID));
          } catch (_) { loaded = false; }
          if (loaded) return false;
          return !cargo.some((item) => {
            try { return fitting.isChargeCompatibleWithModule(Number(weapon.typeID), Number(item.typeID)) === true; } catch (_) { return false; }
          });
        });
      }
      if (hasDry) return false;
    }
  }
  if (["security", "piracy"].includes(role)) {
    const requiredDroneTypes = new Map();
    for (const typeID of rung.droneTypeIDs || []) requiredDroneTypes.set(Number(typeID), (requiredDroneTypes.get(Number(typeID)) || 0) + 1);
    if (options.allowPartialDrones === true) {
      for (const [typeID, quantity] of requiredDroneTypes) requiredDroneTypes.set(typeID, Math.min(quantity, droneCounts.get(typeID) || 0));
    }
    // Docked, the full fit check (a Dogma graph per call) is remembered for a
    // short while. The key holds the modules, drones and charges, so a
    // refit, a new ship or a restock asks again at once.
    const docked = !entity;
    const fitReadiness = docked ? fitReadinessCache() : null;
    const readinessKey = docked ? fitReadiness.key(bot, shipID, role, rung, fitted, requiredDroneTypes, totalChargeCounts) : "";
    const remembered = docked ? fitReadiness.remembered(readinessKey) : undefined;
    if (remembered !== undefined) return remembered;
    const shipItem = itemStore.findItemById(shipID) || {};
    entity ||= {
      itemID: shipID,
      typeID: Number(character.shipTypeID),
      capacitorChargeRatio: 1,
      conditionState: shipItem.conditionState || { shieldCharge: 1, armorDamage: 0, damage: 0 },
    };
    const fitResult = require("./playerBotCombatFitRuntime").buildCombatFitSnapshot(bot, entity, {
      maxSiteDifficulty: Number(rung.maxSiteDifficulty) || 0,
      requiredDroneTypes,
      droneDamageTypeByID: rung.droneDamageTypeByID,
      deployedDrones,
    });
    const ready = Boolean(fitResult.success && fitResult.fit.ready === true);
    if (docked) fitReadiness.remember(readinessKey, ready);
    if (!ready) return false;
  }
  return true;
}

// Docked fighters' fit verdicts (playerBotFitReadinessCache.js). The director
// asks several times per pilot per pass; after a restart that was the
// busiest thing on the game thread.
// Loaded on first use, like the other helpers hasRoleShipFit reaches.
function fitReadinessCache() {
  return require("./playerBotFitReadinessCache");
}
// New skills can make a docked fit ready: injectors and grants call this.
function forgetFitReadiness(characterID) {
  fitReadinessCache().forget(characterID);
}

function selectRoleShipFitRung(bot, role) {
  const character = getCharacterRecord(bot && bot.characterID) || {};
  const candidateRungs = typeof matchingRoleRungs === "function"
    ? matchingRoleRungs(bot, role, character.shipTypeID)
    : (SHIP_LADDER[role] || []).map(resolveShipLadderRung).filter((entry) => entry && Number(entry.hullTypeID) === Number(character.shipTypeID));
  if (!candidateRungs.length) return null;
  const itemStore = require("../inventory/itemStore");
  const fitting = require("../fitting/liveFittingState");
  const shipID = Number(character.shipID) || 0;
  const fitted = shipID
    ? listFitItemsMatching(itemStore, bot.characterID, shipID, item => fitting.isFittedModuleItem(item))
    : [];
  const rung = candidateRungs.find((entry) => shipMatchesRungModules(fitted, fitting, entry)) || candidateRungs[0];
  return { character, itemStore, shipID, rung };
}

// Tier-only consumers still select the exact same rung, without a Dogma graph.
// This does not validate a fit: callers must retain hasRoleShipFit checks.
function getRoleShipFitTier(bot, role) {
  return Number(selectRoleShipFitRung(bot, role)?.rung.maxSiteDifficulty) || 0;
}

function getRoleShipFitProfile(bot, role) {
  const selection = selectRoleShipFitRung(bot, role);
  if (!selection) return null;
  const { character, itemStore, shipID, rung } = selection;
  const shipItem = itemStore.findItemById(shipID) || {};
  const entity = {
    itemID: shipID,
    typeID: Number(character.shipTypeID),
    capacitorChargeRatio: 1,
    conditionState: shipItem.conditionState || { shieldCharge: 1, armorDamage: 0, damage: 0 },
  };
  const fitSnapshot = require("./playerBotCombatFitRuntime").buildCombatFitSnapshot(bot, entity, {
    maxSiteDifficulty: Number(rung.maxSiteDifficulty) || 0,
    requiredDroneTypes: (rung.droneTypeIDs || []).reduce((counts, typeID) => {
      counts.set(Number(typeID), (counts.get(Number(typeID)) || 0) + 1);
      return counts;
    }, new Map()),
    droneDamageTypeByID: rung.droneDamageTypeByID,
  });
  return {
    ...rung,
    ...(rung.progressionFit && { pveWeaponFit: fitSnapshot.success && fitSnapshot.fit.weaponRange > 0 }),
    droneControlRange: fitSnapshot.success ? fitSnapshot.fit.droneControlRange : null,
    shieldResistances: fitSnapshot.success ? fitSnapshot.fit.shieldResistances : {},
    tankResistances: fitSnapshot.success ? fitSnapshot.fit.tankResistances : {},
    requiredDroneTypes: (rung.droneTypeIDs || []).reduce((counts, typeID) => {
      counts.set(Number(typeID), (counts.get(Number(typeID)) || 0) + 1);
      return counts;
    }, new Map()),
  };
}

function maybeRaiseAutonomousUpgradeSpendCap(operation, bot, stationID, additionalNeededSpend, onShip) {
  if (!operation || operation.kind !== "upgrade" || operation.autonomous !== true ||
      operation.explicitMaxSpend === true || operation.warMobilizationSupportID) {
    return;
  }
  const walletBalance = Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
  if (!(walletBalance >= additionalNeededSpend)) return;
  const spent = Number(operation.spent) || 0;
  const refill = operation.replenishOnly === true && !operation.resumeCombat && !operation.capsuleRecovery;
  if (refill && Number(operation.maxSpend) - spent >= additionalNeededSpend) return;
  // A refill estimate excludes goods already bought. A new ship estimate already includes them.
  const estimate = { onShip };
  const fair = getRequiredUpgradeBalance(operation, bot, stationID, false, estimate);
  if (refill && estimate.unpriced) return;
  const verifiedCeiling = Math.max(Number(operation.maxSpend) || 0, fair + (refill ? spent : 0));
  const maxAffordable = (Number(operation.spent) || 0) + walletBalance;
  const targetCap = Math.round(Math.min(maxAffordable, verifiedCeiling) * 100) / 100;
  if (targetCap > (Number(operation.maxSpend) || 0)) {
    operation.maxSpend = targetCap;
  }
}

async function buyUnits(operation, bot, typeID, needed, stationID = operation.marketStationID, onShip = null) {
  const trade = require("./playerBotTradeRuntime");
  const economy = require("./playerBotEconomyRuntime");
  if (typeof economy.isJitaStation === "function" && economy.isJitaStation(stationID)) {
    const regional = await trade.readBestAskOutsideJita(bot.characterName, typeID, 1, Number(stationID));
    if (!regional.success) {
      return { error: regional.message || `Could not verify non-Jita supply for ${typeID} before buying at Jita.` };
    }
    if (regional.bestAsk) {
      return {
        unavailable: true,
        sourceAvailable: true,
        sourceStationID: Number(regional.bestAsk.stationID),
        error: `Type ${typeID} is available outside Jita at ${regional.bestAsk.stationID}; using that stock first.`,
      };
    }
  }
  const quote = await trade.readQuote(bot.characterName, typeID);
  if (!quote.success) return { error: quote.message || `Could not query the market for ${typeID} at ${stationID}.` };
  if (!quote.bestAsk) {
    const regional = await trade.readBestAskOutsideJita(bot.characterName, typeID, 1, Number(stationID));
    if (!regional.success) return { error: regional.message || `Could not verify regional supply for ${typeID}.` };
    const isJitaSource = typeof economy.isJitaStation === "function" && economy.isJitaStation(stationID);
    const jitaSeedStationID = typeof economy.findBestJitaSeedStation === "function"
      ? Number(economy.findBestJitaSeedStation([{ typeID, quantity: needed }], isJitaSource ? [stationID] : [])) || 0
      : 0;
    const verifiedSourceStationID = Number(regional.bestAsk && regional.bestAsk.stationID) || jitaSeedStationID || 0;
    return {
      unavailable: true,
      sourceAvailable: Boolean(verifiedSourceStationID),
      sourceStationID: verifiedSourceStationID,
      error: `No sell orders for ${typeID} at ${stationID}${jitaSeedStationID && isJitaSource ? `; trying stocked Jita station ${jitaSeedStationID}` : ""}.`,
    };
  }
  const price = quote.bestAsk.price;
  if (typeof maybeRaiseAutonomousUpgradeSpendCap === "function") maybeRaiseAutonomousUpgradeSpendCap(operation, bot, stationID, price * needed, onShip);
  const remaining = operation.maxSpend - operation.spent;
  const quantity = Math.min(needed, quote.bestAsk.quantity, Math.floor((remaining + 0.0001) / price));
  if (quantity <= 0) return { error: `The ${operation.maxSpend.toFixed(2)} ISK limit does not cover ${typeID} at ${price.toFixed(2)} ISK per unit.` };
  operation.pending = {
    action: "buy",
    typeID,
    quantity,
    stationID: Number(stationID),
    quotedPrice: Number(price),
    baselineUnits: getInventory().countHangar(bot, stationID, typeID) +
      getInventory().countCargo(bot, typeID),
    baselineBalance: Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0,
    startedAt: new Date().toISOString(),
  };
  await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  const result = await trade.buy(bot.characterName, typeID, quantity, price);
  if (!result.success && result.outcomeUnknown) return { review: result.message };
  const spent = Number(result.spent ?? result.observedSpent) || 0;
  operation.spent = Math.round((operation.spent + spent) * 100) / 100;
  const bought = Number(result.bought) || 0;
  if (result.success && bought <= 0 && spent > 0) {
    // The market reported a successful request and charged the wallet but no
    // matching item appeared in inventory. Preserve the pending marker for
    // operator reconciliation; never retry or release this uncertain spend.
    operation.pending = { ...operation.pending, outcomeUnknown: true };
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { review: `The market charged ${spent.toFixed(2)} ISK for ${typeID} but no units appeared in the hangar; verify the wallet and inventory before retrying.` };
  }
  operation.pending = null;
  if (!result.success && result.sourceAvailable) {
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { unavailable: true, sourceAvailable: true, sourceStationID: Number(result.sourceStationID), error: result.message };
  }
  if (!result.success) return { error: result.message };
  if (bought > 0) return { bought, spent };

  const regional = await trade.readBestAskOutsideJita(bot.characterName, typeID, 1, Number(stationID));
  if (!regional.success) {
    return {
      unavailable: true,
      error: `The market quote for ${typeID} at ${stationID} delivered no units, and non-Jita stock could not be checked: ${regional.message || "unknown market error"}`,
    };
  }
  const jita = require("./playerBotEconomyRuntime").JITA_BUY_STATION_ID;
  if (regional.bestAsk) {
    return {
      unavailable: true,
      sourceAvailable: true,
      sourceStationID: Number(regional.bestAsk.stationID),
      error: `The quote at ${stationID} delivered no units; use verified non-Jita stock at ${regional.bestAsk.stationID}.`,
    };
  }
  const fallbackJitaSeedStationID = typeof economy.findBestJitaSeedStation === "function"
    ? Number(economy.findBestJitaSeedStation([{ typeID, quantity: needed }],
      typeof economy.isJitaStation === "function" && economy.isJitaStation(stationID) ? [stationID] : [])) || 0
    : 0;
  return {
    unavailable: true,
    sourceAvailable: Boolean(fallbackJitaSeedStationID),
    sourceStationID: fallbackJitaSeedStationID,
    error: `The market quote for ${typeID} at ${stationID} was not executable and no other non-Jita sell order remains.`,
  };
}

// Assemble (if packaged) and board a hull in the current station's hangar
// through the ship service. Returns the boarded ship's itemID or an error.
function boardShip(bot, hullItem) {
  const session = getSpace().getActorSession(bot);
  const ShipService = require("../ship/shipService");
  const ships = new ShipService();
  try {
    if (!(Number(hullItem.singleton) > 0)) ships.Handle_AssembleShip([[Number(hullItem.itemID)]], session, {});
    ships.Handle_ActivateShip([Number(hullItem.itemID), Number(session.shipID) || null], session, {});
  } catch (error) {
    return { error: getSpace().describeError(error) };
  }
  const character = getCharacterRecord(bot.characterID) || {};
  if (Number(character.shipID) !== Number(hullItem.itemID)) {
    return { error: "the ship service did not change the active ship" };
  }
  return { shipID: Number(character.shipID) || Number(hullItem.itemID) };
}

// A combat pilot docked without a working combat ship boards one from its
// hangar here: fitted ships only, biggest hull first (a mining ship, hauler,
// shuttle or capsule never counts). Each tried ship is checked with the
// role's fit check; a ship that fails it is left and the pilot returns to the
// one it was in. Returns the boarded ship's item ID, or 0.
// A pilot whose hangar held no ship that passed the fit check is not tried
// again (each try boards up to four ships and back) until its hangar's ships
// change or HANGAR_BOARD_RETRY_MS passes.
const HANGAR_BOARD_RETRY_MS = 30 * 60_000;
const hangarBoardMisses = new Map(); // characterID -> { key, at }
function boardHangarCombatShip(bot, role, stationID, now = Date.now()) {
  const station = normalizePositiveInteger(stationID);
  if (!bot || !station) return 0;
  const missKey = (ships) => `${role}:${station}:${ships.map((item) => Number(item.itemID)).sort((a, b) => a - b).join(",")}`;
  const itemStore = require("../inventory/itemStore");
  const registry = require("../inventory/itemTypeRegistry");
  const jobHull = require("./playerBotJobHullRuntime");
  const character = getCharacterRecord(bot.characterID) || {};
  const previousID = normalizePositiveInteger(character.shipID);
  let hangar = [];
  try { hangar = getInventory().listHangar(bot, station); } catch (_) { hangar = []; }
  const candidates = hangar
    .filter((item) => Number(item.singleton) > 0 && normalizePositiveInteger(item.itemID) !== previousID)
    .filter((item) => Number((registry.resolveItemByTypeID(Number(item.typeID)) || {}).categoryID) === 6)
    .map((item) => ({ item, size: jobHull.hullSize(item.typeID) }))
    .filter(({ size }) => size > 0)
    .filter(({ item }) => styleAllowsHull(bot, role, item.typeID))
    .filter(({ item }) => itemStore.listCharacterItems(bot.characterID, { locationID: Number(item.itemID) })
      .some((part) => Number(part.flagID) >= 27 && Number(part.flagID) <= 34))
    .sort((a, b) => b.size - a.size || Number(b.item.itemID) - Number(a.item.itemID))
    .slice(0, 4);
  if (!candidates.length) return 0;
  const id = normalizePositiveInteger(bot.characterID);
  const key = missKey(candidates.map(({ item }) => item));
  const miss = hangarBoardMisses.get(id);
  if (miss && miss.key === key && now - miss.at < HANGAR_BOARD_RETRY_MS) return 0;
  for (const { item } of candidates) {
    const result = boardShip(bot, item);
    if (!result || result.error) continue;
    if (hasRoleShipFit(bot, role)) {
      require("../../utils/logger").info(`[PlayerBots] ${bot.characterName} boarded combat ship ${item.itemID} from the hangar at ${station}.`);
      return normalizePositiveInteger(item.itemID);
    }
    const back = previousID ? itemStore.findItemById(previousID) : null;
    if (back) boardShip(bot, back);
  }
  if (hangarBoardMisses.size > 20_000) hangarBoardMisses.clear();
  hangarBoardMisses.set(id, { key, at: now });
  return 0;
}

// Preserve a usable mining ship when an older upgrade lacks required skills.
function deferUpgradeForSkills(operation, bot) {
  const inventory = getInventory();
  const session = getSpace().getActorSession(bot);
  if (Number(session.shipTypeID) === Number(operation.hullTypeID)) {
    const itemStore = require("../inventory/itemStore");
    const previousID = Number(operation.previousShipID) || 0;
    const previousItem = previousID ? itemStore.findItemById(previousID) : null;
    const candidates = inventory.listHangar(bot, operation.marketStationID, 32880);
    const usable = candidates.filter((ship) => itemStore.listCharacterItems(bot.characterID, { locationID: Number(ship.itemID) })
      .some((item) => Number(item.typeID) === 483 && Number(item.flagID) >= 27 && Number(item.flagID) <= 34));
    const previous = previousItem && Number(previousItem.ownerID) === Number(bot.characterID)
      ? previousItem
      : usable[0];
    // No ship to go back to: the upgrade ends (it held the pilot for good
    // before); the upgrade cooldown keeps it from being picked straight again.
    if (!previous) {
      // The next upgrade picks a rung the pilot can fly (nextShipUpgrade), so
      // it need not wait the full hour.
      operation.retryAfterAtMs = Date.now() + 10 * 60 * 1000;
      return block(operation, "blocked", `Missing skills for ${operation.name}; no saved working ship is available to resume.`);
    }
    const boarded = boardShip(bot, previous);
    if (boarded.error) return block(operation, "holding", `Missing skills for ${operation.name}; could not return to the Venture: ${boarded.error}.`);
  }
  return block(operation, "blocked", `Required skills are missing to fly and fit ${operation.name}; the ship and modules remain at ${operation.marketStationID}.`);
}

function failSavedFitting(operation, bot, status, reason, itemStore) {
  if (operation.kind === "fit") {
    const session = getSpace().getActorSession(bot);
    const currentShipID = Number(session.shipID) || 0;
    const previousShipID = Number(operation.previousShipID) || 0;
    if (currentShipID && currentShipID === Number(operation.newShipID) && previousShipID && previousShipID !== currentShipID) {
      const previousShip = itemStore.findItemById(previousShipID);
      if (previousShip) {
        const restored = boardShip(bot, previousShip);
        if (!restored.error) {
          operation.stage = "board";
          return block(operation, "blocked", `${reason} Returned to the previous ship; the saved-fit hull remains in the hangar and can be retried.`);
        }
        reason = `${reason} Could not return to the previous ship: ${restored.error}.`;
      }
    }
  }
  return block(operation, status, reason);
}

function findReusableUpgradeHull(bot, operation) {
  const store = require("../inventory/itemStore");
  const docked = Number(getSpace().getActorSession(bot).stationID);
  const routes = new Map();
  const fitting = require("../fitting/liveFittingState");
  let best = null;
  for (const hull of store.listCharacterItems(bot.characterID, {
    typeID: operation.hullTypeID, flagID: store.ITEM_FLAGS.HANGAR,
  })) {
    const station = worldData.getStationByID(Number(hull.locationID));
    if (!station) continue;
    const systemID = Number(station.solarSystemID);
    let hops = 0;
    if (Number(hull.locationID) !== docked) {
      if (!routes.has(systemID)) routes.set(systemID, getSpace().previewSystemRoute(bot, systemID));
      const route = routes.get(systemID);
      if (!route.success || route.risk?.lowsecSystemIDs?.length || route.risk?.nullsecSystemIDs?.length) continue;
      hops = 1 + route.hops;
    }
    const missing = [...operation.moduleTypeIDs];
    for (const item of store.listCharacterItems(bot.characterID, { locationID: hull.itemID })) {
      if (!fitting.isFittedModuleItem(item)) continue;
      const index = missing.indexOf(Number(item.typeID));
      if (index >= 0) missing.splice(index, 1);
    }
    if (!best || missing.length < best.missing || (missing.length === best.missing && hops < best.hops)) {
      best = { missing: missing.length, hops, hull };
      if (!best.missing && !hops) break;
    }
  }
  return best && best.hull;
}

function upgradeSlotError(operation) {
  const fitting = require("../fitting/liveFittingState");
  const counts = new Map();
  for (const typeID of operation.moduleTypeIDs || []) {
    const family = fitting.getRequiredSlotFamily(typeID);
    if (!family) return `Module ${typeID} has no supported fitting slot.`;
    counts.set(family, (counts.get(family) || 0) + 1);
  }
  for (const [family, count] of counts) {
    const available = fitting.getSlotFlagsForFamily(family, operation.hullTypeID, []).length;
    if (count > available) return `${operation.name} requires ${count} ${family} slots, but the hull has ${available}.`;
  }
  return null;
}

function migrateLegacyDominixFit(operation) {
  if (operation.kind !== "upgrade" || operation.role !== "security" || Number(operation.hullTypeID) !== 645) return;
  const corrected = resolveShipLadderRung(SHIP_LADDER.security.find((rung) => rung.hullTypeID === 645));
  const extraType = resolveLadderTypeID("EM Shield Amplifier II");
  const sorted = (types) => [...types].map(Number).sort((a, b) => a - b).join(",");
  if (sorted(operation.moduleTypeIDs || []) !== sorted([...corrected.moduleTypeIDs, extraType])) return;
  operation.moduleTypeIDs = [...corrected.moduleTypeIDs];
  operation.lastError = null;
  record(operation, "Corrected the legacy Dominix fit to five mid slots; owned surplus modules will remain in the station hangar.");
  saveOperation(operation);
}

function reconcileDominixMidSlots(operation, bot, session) {
  if (operation.kind !== "upgrade" || operation.role !== "security" || Number(operation.hullTypeID) !== 645) return null;
  const itemStore = require("../inventory/itemStore");
  const fitting = require("../fitting/liveFittingState");
  const typeID = resolveLadderTypeID("EM Shield Amplifier II");
  const wanted = (operation.moduleTypeIDs || []).filter((id) => Number(id) === typeID).length;
  if (wanted !== 1) return null;
  const shipID = Number(session.shipID);
  const stationID = Number(session.stationID || session.structureID);
  if (!stationID || stationID !== Number(operation.marketStationID) || Number(session.shipTypeID) !== 645) {
    return "The Dominix must be docked at its fitting station before repairing its legacy fit.";
  }
  const surplus = itemStore.listCharacterItems(bot.characterID, { locationID: shipID, typeID })
    .filter((item) => fitting.isFittedModuleItem(item)).sort((a, b) => Number(a.flagID) - Number(b.flagID)).slice(wanted);
  for (const module of surplus) {
    const broker = new (require("../inventory/invBrokerService"))();
    const previous = session.currentBoundObjectID;
    let boundID = null;
    try {
      const bound = broker.Handle_GetInventory([stationID], session, null);
      boundID = bound && bound.value && Array.isArray(bound.value.value) ? bound.value.value[0] : null;
      session.currentBoundObjectID = boundID;
      broker.Handle_Add([Number(module.itemID), shipID], session, { flag: itemStore.ITEM_FLAGS.HANGAR, qty: 1 });
    } catch (error) {
      return `Could not return the surplus Dominix resistance module to the hangar: ${getSpace().describeError(error)}`;
    } finally {
      session.currentBoundObjectID = previous;
      if (boundID && typeof broker._unbindInventoryObject === "function") {
        try { broker._unbindInventoryObject(boundID, session); } catch (_) {}
      }
    }
    const moved = itemStore.findItemById(Number(module.itemID));
    if (!moved || Number(moved.locationID) !== stationID || Number(moved.flagID) !== itemStore.ITEM_FLAGS.HANGAR) {
      return "The inventory service did not return the surplus Dominix module to the station hangar.";
    }
    record(operation, `Returned surplus Dominix module ${module.itemID} to station ${stationID}; the ship and module are preserved.`);
    saveOperation(operation);
  }
  return null;
}

async function advanceUpgrade(operation, bot) {
  const inventory = getInventory();
  const itemStore = require("../inventory/itemStore");
  if (operation.pending && operation.pending.action === "buy") {
    return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "review", "A purchase was not confirmed after a restart; check the hangar and wallet before resuming the operation.");
  }
  migrateLegacyDominixFit(operation);
  const savedAmmoTypes = operation.kind === "fit"
    ? new Set((operation.fitCargoPlan || []).filter(entry => entry.ammunition === true).map(entry => Number(entry.typeID)))
    : null;
  // Before boarding, cargo in the previous hull cannot satisfy the order.
  // A retry after boarding must count charges in both the hold and the guns.
  const roundsOnTarget = typeID => upgradeCargoUnits(bot,
    normalizePositiveInteger(operation.newShipID || operation.targetShipID), typeID, true);
  if (operation.kind === "upgrade") {
    const target = Number(operation.newShipID || operation.targetShipID);
    if (target && operation.replenishOnly && ["to-market", "board"].includes(operation.stage) &&
        Number(getSpace().getActorSession(bot)?.shipID) !== target) {
      return await blockDurable(operation, "holding", "The replenishment ship is no longer active.");
    }
    const slotError = upgradeSlotError(operation);
    if (slotError) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", slotError);
    // A purchase trip that makes no progress (same stage, same system) for an
    // hour gives up; the hull is skipped for a while so the bot works instead.
    const here = getCharacterRecord(bot.characterID) || {};
    const mark = `${operation.stage}|${Number(here.solarSystemID) || 0}|${Number(here.stationID || here.structureID) || 0}`;
    if (operation.progressMark !== mark || !Number(operation.progressAtMs)) {
      operation.progressMark = mark;
      operation.progressAtMs = Date.now();
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    } else if (["to-market", "buy", "collect-hull"].includes(operation.stage) &&
        Date.now() - Number(operation.progressAtMs) > UPGRADE_STALL_MS) {
      // With GM assistance on, a docked pilot gets the ship where it is (paid
      // from its wallet at market prices) instead of giving up.
      const dockedAt = Number(here.stationID || here.structureID) || 0;
      let gm = null;
      try { gm = require("./playerBotGmOutfitRuntime"); } catch (_) { gm = null; }
      if (dockedAt && gm && typeof gm.enabled === "function" && gm.enabled()) {
        const rung = { ...operation, name: String(operation.name || "ship") };
        const role = operation.role || "security";
        const outcome = await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `No progress in the ${operation.stage} stage for an hour; GM assistance supplies ${rung.name} at ${dockedAt}.`);
        const later = setTimeout(() => { gm.outfit(bot, { role, rung, stationID: dockedAt, catalog: false }).catch(() => {}); }, 5_000);
        if (later.unref) later.unref();
        return outcome;
      }
      noteDoctrineMiss(bot.characterID, operation.hullTypeID);
      return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `No progress in the ${operation.stage} stage for an hour; giving up on ${operation.name} for now.`);
    }
  }
  // A capsule-recovery or security upgrade can already be active when the
  // corporation receives its first-war grant. Extend its existing spend cap
  // once, using the normal stipend reservation, so it can finish its fit.
  if (operation.role === "security" && !operation.warMobilizationSupportID && !operation.explicitMaxSpend) {
    const support = require("./playerBotWarMobilizationRuntime").getCombatUpgradeSupport(bot);
    const balance = Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
    const existingRemaining = Math.max(0, (Number(operation.maxSpend) || 0) - (Number(operation.spent) || 0));
    const additionalBudget = Math.min(Math.max(0, balance - existingRemaining), Number(support && support.availableBudget) || 0);
    if (support && additionalBudget >= 60_000_000) {
      const reservation = require("./playerBotWarMobilizationRuntime")
        .reserveCombatUpgrade(bot, operation, support.supportID, additionalBudget);
      if (reservation.success) {
        operation.warMobilizationSupportID = reservation.supportID;
        operation.warSupportReservedAmount = reservation.reservedAmount;
        operation.warSupportBaselineSpent = Number(operation.spent) || 0;
        operation.maxSpend = Math.round(((Number(operation.maxSpend) || 0) + reservation.reservedAmount) * 100) / 100;
        record(operation, `First-war ship stipend added ${reservation.reservedAmount.toFixed(2)} ISK to this existing combat fitting operation.`);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      }
    }
  }
  if (operation.stage === "to-market") {
    if (operation.replenishOnly === true) {
      const localChar = getCharacterRecord(bot.characterID) || {};
      const localDockedAt = normalizePositiveInteger(localChar.stationID || localChar.structureID);
      if (localDockedAt > 0 && localDockedAt !== Number(operation.marketStationID) &&
          Number(localChar.shipTypeID) === Number(operation.hullTypeID) &&
          Number(operation.localPartsFittedAtStationID || 0) !== localDockedAt) {
        operation.localPartsFittedAtStationID = localDockedAt;
        const localFitted = fitLocalHangarPartsInPlace(operation, bot, localDockedAt);
        const active = getSpace().getActorSession(bot);
        const sameStation = Number(active?.stationID || active?.structureID) === localDockedAt;
        if (sameStation && active.shipID && Number(active.shipTypeID) === Number(operation.hullTypeID) &&
            computeReplenishLocalCoverage(bot, operation, localDockedAt,
              collectOnShipPartCounts(bot, operation, active)).allCoveredLocally) {
          operation.marketStationID = localDockedAt;
          operation.stage = "board";
          record(operation, `Fitted ${localFitted} owned part(s) from local hangar at ${localDockedAt}; all parts covered locally with zero travel.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
        if (localFitted > 0) {
          record(operation, `Fitted ${localFitted} owned part(s) from local hangar at ${localDockedAt} before departing for market.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        }
      }
    }
    const step = await travelToStation(operation, bot, operation.marketStationID);
    if (step) return step;
    if (operation.modulesInTransit) {
      for (const { typeID } of getUpgradePackageNeeds({ ...operation, replenishOnly: true })) {
        inventory.unloadCargo(bot, typeID);
        if (inventory.countCargo(bot, typeID) > 0) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `Could not unload module ${typeID} for the upgrade.`);
      }
      operation.modulesInTransit = false;
    }
    operation.stage = "buy";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (operation.kind === "upgrade" && ["buy", "board", "fit", "fetch-parts"].includes(operation.stage)) {
    const compatible = skillCompatibleUpgradeRung(bot, operation);
    if (compatible !== operation) {
      operation.moduleTypeIDs = compatible.moduleTypeIDs;
      if (Array.isArray(compatible.fitSlotPlan)) operation.fitSlotPlan = compatible.fitSlotPlan;
      record(operation, "Using skill-compatible T1 module equivalents; all fitted types still require their real skills.");
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    }
  }
  // Before anything is bought or boarded, the pilot is made able to fly the
  // fit: skills (injectors, else free), then fitting implants; failing that,
  // the best ship for its job it can fly (playerBotShipReadinessRuntime).
  if (["buy", "board", "fit", "fetch-parts"].includes(operation.stage) && !canUseRung(bot, operation, { fresh: true }) &&
      typeof readinessOn === "function" && readinessOn() && !operation.readinessTried) {
    operation.readinessTried = true;
    const readiness = require("./playerBotShipReadinessRuntime");
    const here = getCharacterRecord(bot.characterID) || {};
    const stationID = Number(here.stationID || here.structureID) || Number(operation.marketStationID) || 0;
    let ready = null;
    try { ready = await readiness.prepare(bot, operation, { stationID }); } catch (error) { ready = { ready: false, why: getSpace().describeError(error) }; }
    if (ready && ready.ready) {
      record(operation, `Made ready for ${operation.name}: ${ready.levels} skill level(s) from ${ready.injectors} injector(s)${ready.paid && ready.paid.free > 0 ? " (part granted)" : ""}${ready.implants ? `, ${ready.implants} fitting implant(s)` : ""}.`);
      require("./playerBotFeatureLog").note("ship-readiness", "made-ready", `${bot.characterName} for ${operation.name}: ${ready.levels} level(s), ${ready.injectors} injector(s), ${ready.implants || 0} implant(s)`);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    } else if (operation.kind !== "fit" && stationID) {
      const role = operation.role || "security";
      const failedHull = Number(operation.hullTypeID) || 0;
      if (typeof noteDoctrineMiss === "function") noteDoctrineMiss(bot.characterID, failedHull);
      const outcome = await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `${operation.name} could not be made to fit (${ready && ready.why || "unknown"}); a ship the pilot can fly comes instead.`);
      require("./playerBotFeatureLog").note("ship-readiness", "fallback-ship", `${bot.characterName}: ${operation.name} (${ready && ready.why || "unknown"})`, "warn");
      const later = setTimeout(() => { readiness.fallbackShip(bot, role, failedHull, stationID).catch(() => {}); }, 5_000);
      if (later.unref) later.unref();
      return outcome;
    }
  }
  if (["buy", "board", "fit", "fetch-parts"].includes(operation.stage) && !canUseRung(bot, operation, { fresh: true })) {
    return operation.kind === "fit"
      ? await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `Required skills are missing to fly or fit the saved ${operation.name} fitting; the bot keeps its previous ship.`)
      : deferUpgradeForSkills(operation, bot);
  }
  if (operation.kind === "upgrade" && operation.stage === "buy" && !operation.replenishOnly) {
    const session = getSpace().getActorSession(bot);
    if (Number(session.shipTypeID) === Number(operation.hullTypeID)) {
      operation.replenishOnly = true;
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    } else {
      const hull = findReusableUpgradeHull(bot, operation);
      if (hull) {
        operation.reuseShipID = Number(hull.itemID);
        operation.reuseStationID = Number(hull.locationID);
        operation.stage = "collect-hull";
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      }
    }
  }
  if (operation.stage === "collect-hull") {
    const step = await travelToStation(operation, bot, operation.reuseStationID);
    if (step) return step;
    const session = getSpace().getActorSession(bot);
    if (Number(session.shipID) !== operation.reuseShipID) {
      const hull = inventory.listHangar(bot, operation.reuseStationID, operation.hullTypeID)
        .find(item => Number(item.itemID) === operation.reuseShipID);
      if (!hull) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", "Reserved hull is no longer in the owner's station hangar.");
      operation.previousShipID = Number(session.shipID);
      const boarded = boardShip(bot, hull);
      if (boarded.error) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", boarded.error);
    }
    operation.targetShipID = operation.reuseShipID;
    operation.replenishOnly = true;
    operation.stage = "to-market";
    record(operation, `Reusing owned ship ${operation.targetShipID} from station ${operation.reuseStationID}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "buy") {
    const station = operation.marketStationID;
    if (!operation.corporationKit && operation.progressionFit && !operation.progressionFitResolved && !operation.replenishOnly &&
        operation.progressionFitResolutionStationID !== station) {
      // Reviewed fits resolve against this station's market: each slot may
      // take a compatible variant (same slot family, skills met, charges
      // compatible) when that fits the budget and the ship's CPU/PG.
      const fit = require("./playerBotFitResolver").resolveAtStation(
        operation, bot, inventory, Math.max(0, operation.maxSpend - operation.spent),
      );
      operation.progressionFitResolutionStationID = station;
      if (fit) {
        const { slots, droneTypeIDs } = fit;
        operation.progressionFitResolved = true;
        const changed = slots.filter((slot, i) => slot.typeID !== operation.fitSlotPlan[i].typeID);
        operation.fitSlotPlan = slots;
        operation.moduleTypeIDs = slots.map(slot => slot.typeID);
        operation.droneTypeIDs = droneTypeIDs;
        if (changed.length) record(operation, `Resolved ${changed.length} fitting slots from compatible local market variants.`);
      }
      saveOperation(operation);
    }
    const kitNeeds = getUpgradePackageNeeds({ ...operation, replenishOnly: true });
    let onShipCounts = null;
    if (operation.replenishOnly) {
      const active = getSpace().getActorSession(bot);
      const expected = Number(operation.newShipID || operation.targetShipID);
      if (!active?.shipID || Number(active.shipTypeID) !== Number(operation.hullTypeID) ||
          (expected && expected !== Number(active.shipID))) {
        return await blockDurable(operation, "holding", "The replenishment ship is no longer active.");
      }
      const replenishedTypes = new Set([...(operation.moduleTypeIDs || []), ...(operation.droneTypeIDs || []), ...(operation.fighterTypeIDs || [])].map(Number));
      for (const typeID of replenishedTypes) {
        const unloaded = inventory.unloadCargo(bot, typeID);
        if (!unloaded.success || inventory.countCargo(bot, typeID) > 0) {
          return await blockDurable(operation, operation.kind === "upgrade" ? "blocked" : "holding",
            `Could not move carried replacement part ${typeID} into the station hangar.`);
        }
      }
      onShipCounts = collectOnShipPartCounts(bot, operation, active);
    }
    const needs = [
      ...(!operation.replenishOnly ? [[operation.hullTypeID, 1]] : []),
      ...(!operation.kitReturnStationID ? kitNeeds.map(({ typeID, quantity }) => [Number(typeID), quantity]) : []),
    ];
    for (const [typeID, count] of needs) {
      const aboard = savedAmmoTypes?.has(typeID) ? roundsOnTarget(typeID) : onShipCounts?.get(typeID) || 0;
      const have = inventory.countHangar(bot, station, typeID) + aboard;
      if (have >= count) continue;
      const result = await buyUnits(operation, bot, typeID, count - have, station, onShipCounts);
      if (result.review) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "review", result.review);
      if ((result.unavailable || result.sourceAvailable) && Number(result.sourceStationID) > 0) {
        const sourceStationID = Number(result.sourceStationID);
        if (Number(typeID) === Number(operation.hullTypeID)) {
          operation.sourceStationID = sourceStationID;
          operation.stage = "move-kit-to-source";
          record(operation, `Hull ${typeID} is unavailable at ${station}; moving the upgrade kit to source ${sourceStationID}.`);
        } else {
          operation.stage = "fetch-parts";
          operation.fetchParts = { typeID: Number(typeID), quantity: count - have, sourceStationID };
          record(operation, `Module ${typeID} is unavailable at ${station}; fetching ${count - have} from source ${sourceStationID}.`);
        }
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: STEP_DELAY_MS };
      }
      if (result.unavailable && Number(typeID) !== Number(operation.hullTypeID)) {
        const subID = substitutePurchasableUpgradeModule(bot, operation, typeID);
        if (subID > 0) {
          record(operation, `Module ${typeID} is out of stock; substituting compatible module ${subID}.`);
          require("./playerBotFeatureLog").note("fitting", "substitute", `${typeID} -> ${subID} for ${operation.name}`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
      }
      if (result.unavailable) {
        if (operation.replenishOnly === true) noteRefitFailure(bot.characterID, operation.hullTypeID);
        return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `${result.error} The upgrade is paused and the bot can do other work.`);
      }
      if (result.error) {
        if (operation.replenishOnly === true) noteRefitFailure(bot.characterID, operation.hullTypeID);
        return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `${result.error} The upgrade is paused and the bot can do other work.`);
      }
      if (!(result.bought > 0)) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `The market did not deliver ${typeID}; waiting before retrying.`);
      record(operation, `Bought ${result.bought}× ${typeID}; spent ${operation.spent.toFixed(2)} ISK.`);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    operation.stage = "board";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (operation.stage === "move-kit-to-jita") operation.sourceStationID = require("./playerBotEconomyRuntime").JITA_BUY_STATION_ID;
  if (["move-kit-to-jita", "move-kit-to-source"].includes(operation.stage)) {
    const origin = operation.marketStationID;
    const sourceStationID = Number(operation.sourceStationID) || require("./playerBotEconomyRuntime").JITA_BUY_STATION_ID;
    // Bring the hull back to its kit rather than stuffing a cruiser's fit
    // into a frigate (or a capsule). Leave every owned part in real custody.
    // Let quietTravel handle out-of-sight hops (still waits full jump time and
    // flies live whenever a real player is near the route).
    const originStep = await travelToStation(operation, bot, origin);
    if (originStep) return originStep;
    for (const { typeID } of getUpgradePackageNeeds({ ...operation, replenishOnly: true })) {
      if (inventory.countCargo(bot, typeID) <= 0) continue;
      const unloaded = inventory.unloadCargo(bot, typeID);
      if (!unloaded.success || inventory.countCargo(bot, typeID) > 0) {
        return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `Could not leave part ${typeID} in the hangar at ${origin}.`);
      }
    }
    operation.kitReturnStationID = Number(operation.kitReturnStationID) || Number(origin);
    operation.marketStationID = sourceStationID;
    operation.modulesInTransit = false;
    operation.stage = "to-market";
    record(operation, `Left the kit at ${operation.kitReturnStationID}; collecting the hull from ${sourceStationID}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "fetch-parts") {
    const jita = require("./playerBotEconomyRuntime").JITA_BUY_STATION_ID;
    const part = operation.fetchParts;
    if (!part || !Number(part.typeID) || !Number(part.quantity)) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", "Missing the type or quantity for the requested item.");
    const sourceStationID = Number(part.sourceStationID) || jita;
    // Keep the fitted hull with the pilot while sourcing a module from another
    // station. Capsule recovery can buy the hull at the hub, then discover
    // missing modules and route to a regional market before boarding it. A
    // capsule has no cargo capacity, so loadToCargo would retry forever there.
    const session = getSpace().getActorSession(bot);
    const activeShipID = Number(session.shipID) || 0;
    const targetShipID = Number(operation.targetShipID) || 0;
    const alreadyBoardedTarget = targetShipID
      ? activeShipID === targetShipID
      : Number(session.shipTypeID) === Number(operation.hullTypeID);
    if (!alreadyBoardedTarget && Number(operation.hullTypeID) > 0) {
      const hubHull = inventory.listHangar(bot, operation.marketStationID, operation.hullTypeID)[0];
      if (hubHull) {
        const hubStep = await travelToStation(operation, bot, operation.marketStationID);
        if (hubStep) return hubStep;
        const availableHull = inventory.listHangar(bot, operation.marketStationID, operation.hullTypeID)[0];
        if (!availableHull) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `The ${operation.name || "upgrade"} hull is no longer in the hangar at ${operation.marketStationID}.`);
        operation.previousShipID = activeShipID || null;
        operation.targetShipID = Number(availableHull.itemID);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        const boarded = boardShip(bot, availableHull);
        if (boarded.error) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `Could not board ${operation.name || "upgrade"} hull before fetching modules: ${boarded.error}.`);
        record(operation, `Boarded ${operation.name || "upgrade"} hull ${operation.targetShipID} before fetching modules from ${sourceStationID}.`);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: STEP_DELAY_MS };
      }
    }
    const step = await travelToStation(operation, bot, sourceStationID);
    if (step) return step;
    const owned = inventory.countHangar(bot, sourceStationID, part.typeID) + inventory.countCargo(bot, part.typeID);
    if (owned < part.quantity) {
      const result = await buyUnits(operation, bot, part.typeID, part.quantity - owned, sourceStationID);
      if (result.review) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "review", result.review);
      if (result.unavailable) {
        if (result.sourceStationID && Number(result.sourceStationID) !== sourceStationID) {
          part.sourceStationID = Number(result.sourceStationID);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
        const subID = !owned && Number(part.typeID) !== Number(operation.hullTypeID)
          ? substitutePurchasableUpgradeModule(bot, operation, part.typeID)
          : 0;
        if (subID > 0) {
          operation.fetchParts = null;
          operation.stage = "buy";
          record(operation, `Item ${part.typeID} is out of stock at ${sourceStationID}; substituting compatible ${subID}.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
        part.quantity = owned;
        part.deferAfterReturn = true;
        if (!owned) {
          operation.stage = "return-parts";
          record(operation, `No stock for ${part.typeID} at the selected source; returning to the hub and deferring the upgrade.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
      } else {
        if (result.sourceAvailable && result.sourceStationID) {
          part.sourceStationID = Number(result.sourceStationID);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
        if (result.error) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `${result.error} The upgrade is paused and the bot can do other work.`);
        if (!(result.bought > 0)) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `The market did not deliver ${part.typeID}; waiting before retrying.`);
        record(operation, `Bought ${result.bought}× ${part.typeID} at ${sourceStationID}; spent ${operation.spent.toFixed(2)} ISK.`);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: STEP_DELAY_MS };
      }
    }
    for (const stack of inventory.listHangar(bot, sourceStationID, part.typeID)) {
      const missing = Number(part.quantity) - inventory.countCargo(bot, part.typeID);
      if (missing <= 0) break;
      const loaded = inventory.loadToCargo(bot, stack.itemID, missing);
      if (!loaded.success) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `Could not load ${part.typeID}: ${loaded.message}`);
    }
    if (inventory.countCargo(bot, part.typeID) < part.quantity) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `Could not load all units of ${part.typeID}.`);
    operation.stage = "return-parts";
    record(operation, `Loaded ${part.typeID} for ${operation.marketStationID}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "return-parts") {
    const step = await travelToStation(operation, bot, operation.marketStationID);
    if (step) return step;
    const part = operation.fetchParts;
    if (!part || !Number(part.typeID)) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", "Missing the type for the delivered item.");
    inventory.unloadCargo(bot, part.typeID);
    if (inventory.countCargo(bot, part.typeID) > 0) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `Could not unload ${part.typeID} at ${operation.marketStationID}.`);
    operation.fetchParts = null;
    operation.stage = "buy";
    if (part.deferAfterReturn) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `Jita has no more units of ${part.typeID}; the upgrade is deferred and the bot can do other work.`);
    record(operation, `Delivered ${part.typeID} to ${operation.marketStationID}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "board") {
    const session = getSpace().getActorSession(bot);
    if (operation.replenishOnly && Number(session.shipTypeID) === Number(operation.hullTypeID)) {
      operation.newShipID = Number(session.shipID) || null;
      operation.stage = "fit";
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    if (operation.targetShipID && Number(session.shipID) === Number(operation.targetShipID)) {
      operation.newShipID = Number(operation.targetShipID);
      operation.stage = "fit";
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    const hull = inventory.listHangar(bot, operation.marketStationID, operation.hullTypeID)[0];
    if (!hull) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", "The purchased ship is not in the hangar.");
    operation.previousShipID = Number(session.shipID) || null;
    operation.targetShipID = Number(hull.itemID);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    const ShipService = require("../ship/shipService");
    const ships = new ShipService();
    try {
      if (!(Number(hull.singleton) > 0)) ships.Handle_AssembleShip([[Number(hull.itemID)]], session, {});
      const oldShipID = Number(session.shipID) || null;
      ships.Handle_ActivateShip([Number(hull.itemID), oldShipID], session, {});
    } catch (error) {
      const reason = getSpace().describeError(error);
      if (reason.includes("ShipHasSkillPrerequisites")) {
        return operation.kind === "fit"
          ? await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `Required ship skills are missing for ${operation.name}; the previous ship remains available.`)
          : deferUpgradeForSkills(operation, bot);
      }
      return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `The ship service could not assemble ${operation.name}: ${reason}.`);
    }
    const character = getCharacterRecord(bot.characterID) || {};
    if (Number(character.shipID) !== Number(hull.itemID)) {
      return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `${bot.characterName} did not board ${operation.name}.`);
    }
    operation.newShipID = Number(character.shipID) || Number(hull.itemID);
    operation.stage = "fit";
    record(operation, `Boarded the new ${operation.name} (${operation.newShipID}).`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "fit" && Number(operation.kitReturnStationID) > 0) {
    const destination = Number(operation.kitReturnStationID);
    const step = await travelToStation(operation, bot, destination);
    if (step) return step;
    operation.marketStationID = destination;
    operation.kitReturnStationID = null;
    operation.replenishOnly = true;
    operation.stage = "buy";
    record(operation, `Returned the new hull to its owned kit at ${destination}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "fit") {
    const session = getSpace().getActorSession(bot);
    const failFit = (status, reason) => failSavedFitting(operation, bot, status, reason, itemStore);
    if (savedAmmoTypes?.size && Number(session.shipID) !== Number(operation.newShipID || operation.targetShipID)) {
      return failFit("blocked", "The saved fitting's target ship is no longer active.");
    }
    const expected = Number(operation.newShipID || operation.targetShipID);
    if (operation.kind === "upgrade" && expected && Number(session.shipID) !== expected) {
      return failFit("holding", "The target ship is no longer active.");
    }
    const legacyFitError = reconcileDominixMidSlots(operation, bot, session);
    if (legacyFitError) return failFit("holding", legacyFitError);
    const shipID = Number(session.shipID) || 0;
    const fitting = require("../fitting/liveFittingState");
    const incompatibleFitError = reconcileIncompatibleFittedModules(operation, bot, session, itemStore, fitting);
    if (incompatibleFitError) return failFit("holding", incompatibleFitError);
    const fitted = itemStore.listCharacterItems(bot.characterID, { locationID: shipID })
      .filter((item) => fitting.isFittedModuleItem(item));
    let fittedNow = 0;
    // Where each saved slot's module really went: a saved slot that is taken
    // or not on this hull moves to a free slot of the same kind, or the module
    // is left out when there is none (the final check follows these).
    const placedFlag = new Map();
    const leftOut = new Set();
    // Modules an earlier attempt already fitted in a moved-to slot count for
    // their saved slot instead of needing a second copy from the hangar.
    const plannedKeys = new Set((Array.isArray(operation.fitSlotPlan) ? operation.fitSlotPlan : [])
      .map((entry) => `${Number(entry.typeID)}:${Number(entry.flagID)}`));
    const claimedFit = new Set();
    const plannedSlots = Array.isArray(operation.fitSlotPlan)
      ? [...operation.fitSlotPlan].sort((left, right) =>
        Number(right.family === "subsystem") - Number(left.family === "subsystem"))
      : null;
    // A fitted module counts for a planned slot when it is a compatible
    // market variant of the planned module (reviewed fits resolve slots
    // against the local market before buying).
    const isVariantMatch = isFitVariantMatch;
    let slotWork = plannedSlots || [...(operation.moduleTypeIDs || [])].map((typeID) => ({ typeID }));
    if (!plannedSlots) {
      for (const item of fitted) {
        let index = slotWork.findIndex((entry) => Number(entry.typeID) === Number(item.typeID));
        if (index < 0) index = slotWork.findIndex((entry) => isVariantMatch(entry.typeID, item.typeID));
        if (index >= 0) slotWork.splice(index, 1);
      }
    }
    const remainingFitted = [...fitted];
    for (const planned of slotWork) {
      const typeID = Number(planned.typeID) || 0;
      const family = planned.family || fitting.getRequiredSlotFamily(typeID);
      const itemType = require("../inventory/itemTypeRegistry").resolveItemByTypeID(typeID);
      if (plannedSlots) {
        let matchIndex = remainingFitted.findIndex(
          (item) => Number(item.typeID) === typeID && Number(item.flagID) === Number(planned.flagID),
        );
        if (matchIndex < 0 && operation.replenishOnly) {
          matchIndex = remainingFitted.findIndex((item) => Number(item.typeID) === typeID);
        }
        if (matchIndex < 0) {
          matchIndex = remainingFitted.findIndex(
            (item) => isFitVariantMatch(typeID, item.typeID) && Number(item.flagID) === Number(planned.flagID),
          );
        }
        if (matchIndex < 0 && operation.replenishOnly) {
          matchIndex = remainingFitted.findIndex((item) => isFitVariantMatch(typeID, item.typeID));
        }
        if (matchIndex >= 0) {
          remainingFitted.splice(matchIndex, 1);
          continue;
        }
      }
      const candidates = fitting.getSlotFlagsForFamily(family, Number(session.shipTypeID), fitted, shipID);
      const occupied = new Set(fitted.map((item) => Number(item.flagID)));
      const free = candidates.find((candidate) => !occupied.has(Number(candidate)));
      let flag = plannedSlots ? Number(planned.flagID) : free;
      // A saved slot that is taken or not on this hull: any free slot of the
      // same kind, as a pilot would.
      if (plannedSlots && (!candidates.includes(flag) || occupied.has(flag))) {
        const spare = fitted.find((item) => Number(item.typeID) === typeID && !claimedFit.has(Number(item.itemID)) &&
          !plannedKeys.has(`${typeID}:${Number(item.flagID)}`));
        if (spare) {
          claimedFit.add(Number(spare.itemID));
          placedFlag.set(planned, Number(spare.flagID));
          continue;
        }
        flag = free;
      }
      if (!Number.isSafeInteger(flag) || flag <= 0) {
        // More modules than the hull has slots (a fit written for another
        // hull or a slot layout change): the extra module stays in the
        // hangar and the pilot flies without it instead of waiting for good.
        const index = (operation.moduleTypeIDs || []).findIndex((id) => Number(id) === typeID);
        if (index >= 0) operation.moduleTypeIDs.splice(index, 1);
        leftOut.add(planned);
        record(operation, `No free ${family} slot for ${itemType && itemType.name || typeID} on ${operation.name}; flying without it.`);
        require("./playerBotFeatureLog").note("fitting", "no-slot-skip", `${itemType && itemType.name || typeID} on ${operation.name}`);
        continue;
      }
      if (inventory.countCargo(bot, typeID) > 0) {
        const unloaded = inventory.unloadCargo(bot, typeID);
        if (!unloaded.success || inventory.countCargo(bot, typeID) > 0) {
          return failFit("holding", `Could not unload carried fitting module ${typeID} into the station hangar.`);
        }
      }
      const stack = inventory.listHangar(bot, operation.marketStationID, typeID)[0];
      if (!stack) return failFit("holding", `Missing fitted module ${typeID} in the station hangar.`);
      if (plannedSlots) {
        const shipItem = itemStore.findItemById(shipID) || {
          itemID: shipID,
          typeID: Number(session.shipTypeID),
          categoryID: 6,
          ownerID: bot.characterID,
        };
        const candidate = {
          ...itemType,
          itemID: Number(stack.itemID),
          typeID,
          ownerID: bot.characterID,
          locationID: shipID,
          flagID: flag,
          singleton: 1,
          stacksize: 1,
        };
        const validation = fitting.validateFitForShip(bot.characterID, shipItem, candidate, flag, fitted);
        if (!validation.success) {
          return failFit("blocked", `Saved fitting cannot place ${itemType && itemType.name || typeID} in slot ${flag}: ${validation.errorMsg}.`);
        }
      }
      try {
        const broker = new (require("../inventory/invBrokerService"))();
        const previous = session.currentBoundObjectID;
        let boundID = null;
        try {
          const bound = broker.Handle_GetInventoryFromId([shipID], session, null);
          boundID = bound && bound.value && Array.isArray(bound.value.value) ? bound.value.value[0] : null;
          session.currentBoundObjectID = boundID;
          broker.Handle_Add([Number(stack.itemID), operation.marketStationID], session, { flag, qty: 1 });
        } finally {
          session.currentBoundObjectID = previous;
          if (boundID && typeof broker._unbindInventoryObject === "function") {
            try { broker._unbindInventoryObject(boundID, session); } catch (_) {}
          }
        }
        const installed = itemStore.listCharacterItems(bot.characterID, { locationID: shipID })
          .some((item) => fitting.isFittedModuleItem(item) && Number(item.typeID) === Number(typeID) && Number(item.flagID) === flag);
        if (!installed) return failFit("holding", `The inventory service did not fit module ${typeID} in slot ${flag}.`);
        const installedItem = itemStore.listCharacterItems(bot.characterID, { locationID: shipID })
          .find((item) => fitting.isFittedModuleItem(item) && Number(item.typeID) === Number(typeID) && Number(item.flagID) === flag);
        if (installedItem) fitted.push(installedItem);
        placedFlag.set(planned, flag);
        fittedNow += 1;
      } catch (error) {
        const reason = getSpace().describeError(error);
        if (reason.includes("FittingHasSkillPrerequisites")) {
          return operation.kind === "fit"
            ? await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `Required skills changed while fitting ${operation.name}; the previous ship remains available.`)
            : deferUpgradeForSkills(operation, bot);
        }
        return failFit("holding", `Fitting module ${typeID} was rejected: ${reason}.`);
      }
    }
    const finalModules = itemStore.listCharacterItems(bot.characterID, { locationID: shipID })
      .filter((item) => fitting.isFittedModuleItem(item))
      .map((item) => Number(item.typeID));
    for (const typeID of operation.moduleTypeIDs) {
      let index = finalModules.indexOf(Number(typeID));
      if (index < 0 && typeof isFitVariantMatch === "function") {
        index = finalModules.findIndex((fittedID) => isFitVariantMatch(typeID, fittedID));
      }
      if (index < 0) return failFit("holding", `Module ${typeID} is not fitted on ${operation.name}.`);
      finalModules.splice(index, 1);
    }
    if (plannedSlots) {
      const placed = itemStore.listCharacterItems(bot.characterID, { locationID: shipID })
        .filter((item) => fitting.isFittedModuleItem(item));
      // Each saved module must be fitted: in its saved slot, in the slot it
      // moved to, or (fitted by an earlier attempt) in any slot of its kind.
      const unclaimed = placed.slice();
      const claim = (planned, test) => {
        let index = unclaimed.findIndex((item) => Number(item.typeID) === Number(planned.typeID) && test(item));
        if (index < 0 && typeof isFitVariantMatch === "function") {
          index = unclaimed.findIndex((item) => isFitVariantMatch(planned.typeID, item.typeID) && test(item));
        }
        if (index < 0) return false;
        unclaimed.splice(index, 1);
        return true;
      };
      const pending = plannedSlots.filter((planned) => !leftOut.has(planned) &&
        !claim(planned, (item) => Number(item.flagID) === Number(planned.flagID)) &&
        !claim(planned, (item) => Number(item.flagID) === Number(placedFlag.get(planned) || 0)));
      for (const planned of pending) {
        if (!claim(planned, () => true)) {
          return failFit("holding", `Saved module ${planned.typeID} is not fitted in slot ${planned.flagID}.`);
        }
      }
    }
    const requiredDrones = new Map();
    for (const typeID of operation.droneTypeIDs || []) {
      requiredDrones.set(Number(typeID), (requiredDrones.get(Number(typeID)) || 0) + 1);
    }
    const droneBayReconcile = inventory.unloadExcessDroneBay(bot, requiredDrones);
    const refill = operation.kind === "upgrade" && operation.replenishOnly;
    const bayFailure = refill ? "blocked" : "holding";
    if (!droneBayReconcile.success) return failFit(bayFailure, droneBayReconcile.message);
    const requiredFighters = new Map();
    for (const typeID of operation.fighterTypeIDs || []) {
      requiredFighters.set(Number(typeID), (requiredFighters.get(Number(typeID)) || 0) + 1);
    }
    for (const [required, flagID, load, label] of [
      [requiredDrones, itemStore.ITEM_FLAGS.DRONE_BAY, inventory.loadToDroneBay, "combat drones"],
      [requiredFighters, itemStore.ITEM_FLAGS.FIGHTER_BAY, inventory.loadToFighterBay, "fighters"],
    ]) {
      for (const [typeID, count] of required) {
        const inBay = () => itemStore.listCharacterItems(bot.characterID, { locationID: shipID, flagID })
          .filter(item => Number(item.typeID) === typeID)
          .reduce((total, item) => total + inventory.unitsOf(item), 0);
        let missing = count - inBay();
        if (missing <= 0) continue;
        // A locally covered refill can go straight to board, skipping the buy-stage unload.
        if (refill && inventory.countCargo(bot, typeID) > 0) {
          const moved = inventory.unloadCargo(bot, typeID);
          if (!moved.success || inventory.countCargo(bot, typeID) > 0) {
            return failFit("blocked", `Could not unload ${label} of type ${typeID} for fitting.`);
          }
        }
        for (const stack of inventory.listHangar(bot, operation.marketStationID, typeID)) {
          if (missing <= 0) break;
          let loaded;
          try {
            loaded = load(bot, stack.itemID, missing);
          } catch (error) {
            // The native broker throws on bay capacity rejection instead of returning success:false.
            if (!refill || !operation.resumeCombat) throw error;
            const reason = getSpace().describeError(error);
            if (reason !== "NotEnoughDroneBaySpace" && reason !== "NotEnoughFighterBaySpace") throw error;
            return failFit("blocked", `Could not load ${label} of type ${typeID}: ${reason}`);
          }
          if (!loaded.success) return failFit(bayFailure, `Could not load ${label} of type ${typeID}: ${loaded.message}`);
          missing -= Number(loaded.moved) || 0;
        }
        const actual = inBay();
        if (actual < count) return failFit(bayFailure, `The ship has ${actual}/${count} ${label} of type ${typeID}.`);
      }
    }
    const requiredCargo = new Map();
    for (const typeID of operation.cargoTypeIDs || []) {
      requiredCargo.set(Number(typeID), (requiredCargo.get(Number(typeID)) || 0) + 1);
    }
    for (const entry of operation.fitCargoPlan || []) {
      requiredCargo.set(Number(entry.typeID), (requiredCargo.get(Number(entry.typeID)) || 0) + Math.max(0, Math.trunc(Number(entry.quantity) || 0)));
    }
    for (const [typeID, count] of requiredCargo) {
      const exactAmmo = savedAmmoTypes?.has(typeID);
      const aboard = () => exactAmmo ? roundsOnTarget(typeID) : upgradeCargoUnits(bot, shipID, typeID);
      let missing = Math.max(0, count - aboard());
      for (const stack of inventory.listHangar(bot, operation.marketStationID, typeID)) {
        if (!missing) break;
        const loaded = inventory.loadToCargo(bot, stack.itemID, missing);
        if (!loaded.success) {
          // A full hold (live 2026-12-06: 0 m³ free) held the pilot for good:
          // it flies with what it has; the charges stay in the hangar.
          if (!exactAmmo && inventory.getCargoBayFree(bot) < 1) {
            record(operation, `No room in the hold for cargo ${typeID}; flying without the rest.`);
            missing = 0;
            break;
          }
          return failFit("holding", `Could not load required cargo ${typeID}: ${loaded.message}`);
        }
        missing -= Number(loaded.moved) || 0;
      }
      const have = aboard();
      if (exactAmmo && have < count) {
        return failFit("holding", `The saved fit requires ${count} of ammunition ${typeID}; only ${have} aboard.`);
      }
      if (have < count && inventory.getCargoBayFree(bot) < 1) continue;
      if (have < count) {
        // Short of charges or spares: a pilot flies with a partial load
        // (a quarter of the plan or more) instead of waiting on the market
        // forever; below that it holds and the next step buys again.
        if (have >= Math.max(1, Math.ceil(count * 0.25))) {
          record(operation, `Flying with ${have}/${count} of cargo ${typeID}; the rest was not on the market.`);
          continue;
        }
        return failFit("holding", `The ship has ${have}/${count} units of required cargo ${typeID}.`);
      }
    }
    const finalFittedItems = itemStore.listCharacterItems(bot.characterID, { locationID: shipID })
      .filter((item) => fitting.isFittedModuleItem(item));
    const dogmaService = new (require("../dogma/dogmaService"))();
    for (const typeID of operation.moduleTypeIDs || []) {
      const modules = finalFittedItems.filter((item) => Number(item.typeID) === Number(typeID));
      for (const module of modules) {
        if (fitting.isEffectivelyOnlineModule(module)) continue;
        try {
          dogmaService.Handle_SetModuleOnline([shipID, Number(module.itemID)], session);
        } catch (error) {
          // Out of CPU or powergrid: with GM assistance, plug in the fitting
          // implants and try once more.
          const implants = require("./playerBotImplantRuntime");
          const shortage = implants.shortageOf(error);
          const here = getCharacterRecord(bot.characterID) || {};
          let retried = false;
          if (shortage && implants.fitImplants(bot, shortage, Number(here.stationID || here.structureID) || 0) > 0) {
            try {
              dogmaService.Handle_SetModuleOnline([shipID, Number(module.itemID)], session);
              retried = true;
              record(operation, `GM assistance plugged in ${shortage === "cpu" ? "CPU" : "powergrid"} implants; module ${typeID} is online.`);
            } catch (_) {
              // The implants may only count once the pilot's attributes are
              // read again: try on the next step before retiring the fit.
              return failFit("holding", `GM assistance plugged in ${shortage === "cpu" ? "CPU" : "powergrid"} implants; module ${typeID} is tried again next step.`);
            }
          }
          if (!retried && shortage) {
            // Too much for this pilot's skills: the same fit with plain
            // modules on the same hull (Luna, 2026-12-05: plain fits when the
            // original does not fit CPU/PG either).
            let twin = null;
            try { twin = require("./playerBotFitCatalogRuntime").usePlain(bot, operation.hullTypeID); } catch (_) { twin = null; }
            if (twin) return failFit("blocked", `Could not online required module ${typeID} (${shortage} short); the pilot refits with the plain-module twin.`);
          }
          if (!retried && shortage) {
            // Too much for the hull even with every skill (and implants with
            // GM assistance): this fit is never used again, and the pilot
            // picks another.
            try {
              const catalog = require("./playerBotFitCatalogRuntime");
              catalog.rejectFit(operation.hullTypeID, operation.moduleTypeIDs, `${shortage} short on module ${typeID}`);
              catalog.forget(bot, operation.hullTypeID);
            } catch (_) { /* not a catalog fit */ }
            return failFit("blocked", `Could not online required module ${typeID} (${shortage} short); this fit is retired and the pilot will pick another.`);
          }
          // Only so many of this kind may be online at once: unfit the extra
          // module back to hangar and strip it from the fit plan so the ship
          // does not carry a dead offline module that breaks hasRoleShipFit.
          if (!retried && /MaxGroupOnline/i.test(getSpace().describeError(error))) {
            const unfitStationID = normalizePositiveInteger(here.stationID || here.structureID || operation.marketStationID);
            let unfitted = false;
            if (unfitStationID > 0 && Number(module.itemID) > 0) {
              try {
                runInvBrokerAdd(session, "GetInventory", unfitStationID, module.itemID, shipID, { flag: itemStore.ITEM_FLAGS.HANGAR, qty: 1 });
                unfitted = true;
              } catch (_) {
                try {
                  if (typeof itemStore.moveItemToLocation === "function") {
                    itemStore.moveItemToLocation(Number(module.itemID), unfitStationID, itemStore.ITEM_FLAGS.HANGAR);
                    unfitted = true;
                  }
                } catch (_) { unfitted = false; }
              }
            }
            if (Array.isArray(operation.moduleTypeIDs)) {
              const modIdx = operation.moduleTypeIDs.lastIndexOf(Number(typeID));
              if (modIdx >= 0) operation.moduleTypeIDs.splice(modIdx, 1);
            }
            if (Array.isArray(operation.fitSlotPlan)) {
              let slotIdx = operation.fitSlotPlan.findIndex((s) => Number(s && s.typeID) === Number(typeID) && Number(s && s.flagID) === Number(module.flagID));
              if (slotIdx < 0) slotIdx = operation.fitSlotPlan.map((s) => Number(s && s.typeID)).lastIndexOf(Number(typeID));
              if (slotIdx >= 0) operation.fitSlotPlan.splice(slotIdx, 1);
            }
            if (!unfitted) {
              operation.offlineTypeIDs = [...new Set([...(operation.offlineTypeIDs || []), Number(typeID)])];
            }
            record(operation, unfitted
              ? `Unfitted extra module ${typeID} back to hangar: max group online limit reached.`
              : `Module ${typeID} stays offline: only so many of its kind can be online.`);
            require("./playerBotFeatureLog").note("fitting", "offline-group", `module ${typeID} on ${operation.name}`);
            continue;
          }
          if (!retried) return failFit("holding", `Could not online required module ${typeID}: ${getSpace().describeError(error)}.`);
        }
      }
    }
    const finalOnlineFailures = itemStore.listCharacterItems(bot.characterID, { locationID: shipID })
      .filter((item) => (operation.moduleTypeIDs || []).includes(Number(item.typeID)) &&
        !(operation.offlineTypeIDs || []).includes(Number(item.typeID)) &&
        fitting.isFittedModuleItem(item) && !fitting.isEffectivelyOnlineModule(item));
    if (finalOnlineFailures.length) {
      return failFit("holding", `${finalOnlineFailures.length} combat fit module(s) remain offline.`);
    }
    // Independent rearm can charge the pilot outside the order. When ammo
    // was explicitly requested, load only existing supplies below.
    if (!savedAmmoTypes?.size) {
      try {
        const rearmRt = require("./playerBotRearmRuntime");
        if (rearmRt && typeof rearmRt.dryWeapons === "function" && rearmRt.dryWeapons(bot, shipID).length > 0) {
          const rearmed = await rearmRt.rearm(bot);
          if (rearmed && rearmed.rearmed) record(operation, rearmed.message);
        }
      } catch (_) { /* best-effort post-fit rearm */ }
    }
    if (
      operation.replenishOnly === true &&
      fittedNow === 0 &&
      Number(operation.spent) === 0 &&
      typeof hasRoleShipFit === "function" &&
      !hasRoleShipFit(bot, operation.role, { allowPartialDrones: true, ignoreStyle: true })
    ) {
      noteRefitFailure(bot.characterID, operation.hullTypeID);
    } else {
      clearRefitFailure(bot.characterID, operation.hullTypeID);
    }
    // Load the guns and launchers from the cargo, as a pilot does before undocking.
    try { require("./playerBotCombatRangeRuntime").loadEmptyWeapons(bot, session, shipID); } catch (_) { /* loaded in space instead */ }
    try { if (typeof fitDoctrines === "function") fitDoctrines()?.prepareDockedAfterFit(bot, session, shipID); } catch (_) {}
    const resumed = prepareResumedCombat(operation);
    if (resumed) {
      record(resumed, `Combat fit replenished at ${operation.marketStationID}; returning to ${resumed.siteLabel || "the same anomaly"} to finish it.`);
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(resumed);
      return { delayMs: STEP_DELAY_MS, resumedCombat: true };
    }
    const droneCount = (operation.droneTypeIDs || []).length;
    if (operation.kind === "fit") {
      const fighterCount = (operation.fighterTypeIDs || []).length;
      return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Fit completed: ${bot.characterName} is flying ${operation.name} (${operation.hullTypeID}) with ${operation.moduleTypeIDs.length} fitted module(s), ${droneCount} drone(s), and ${fighterCount} fighter(s); spent ${operation.spent.toFixed(2)} ISK.`);
    }
    return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Upgrade completed: ${bot.characterName} is flying ${operation.name} with ${operation.moduleTypeIDs.length} module(s) and ${droneCount} drone(s) (${fittedNow} modules newly fitted); spent ${operation.spent.toFixed(2)} ISK.`);
  }
  return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `Unknown upgrade stage ${operation.stage}.`);
}

// World seed: the next ship on a role's ladder, with its parts already in the
// pilot's hangar at stationID, so nothing is bought. Returns the rung, or null.
function planSeededShipUpgrade(botQuery, role) {
  const bot = getPlayerBots().resolveBot(botQuery);
  if (!bot || !SHIP_LADDER[role]) return null;
  return nextShipUpgrade(bot, role) || null;
}

// Starts that upgrade at the boarding step: board the hull, fit the modules.
function startSeededShipUpgrade(botQuery, role, rung, stationID, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const operation = baseOperation("upgrade", bot, {
    stage: "board",
    role,
    name: rung.name,
    hullTypeID: rung.hullTypeID,
    moduleTypeIDs: [...(rung.moduleTypeIDs || [])],
    droneTypeIDs: [...(rung.droneTypeIDs || [])],
    fighterTypeIDs: [...(rung.fighterTypeIDs || [])],
    cargoTypeIDs: [...(rung.cargoTypeIDs || [])],
    ...(rung.progressionFit ? { progressionFit: true, reviewedFitID: rung.id } : {}),
    ...(rung.chargePlan ? { chargePlan: rung.chargePlan } : {}),
    ...(Array.isArray(rung.fitSlotPlan) ? { fitSlotPlan: rung.fitSlotPlan.map((entry) => ({ ...entry })) } : {}),
    ...(Array.isArray(rung.fitCargoPlan) ? { fitCargoPlan: rung.fitCargoPlan.map((entry) => ({ ...entry })) } : {}),
    ...(Array.isArray(rung.fighterTypeIDs) && rung.fighterTypeIDs.length ? { fighterTypeIDs: [...rung.fighterTypeIDs] } : {}),
    replenishOnly: options.replenishOnly === true,
    ...(options.corporationKit === true ? { corporationKit: true } : {}),
    marketStationID: normalizePositiveInteger(stationID),
    maxSpend: 0,
    spent: 0,
    pending: null,
    newShipID: null,
    autonomous: true,
    worldSeed: true,
  });
  if (rung.progressionFit && !(typeof canPickRung === "function" ? canPickRung(bot, rung) : canUseRung(bot, rung))) {
    return { success: false, message: `Required skills for ${rung.name} are unavailable.` };
  }
  record(operation, `World seed: ${rung.name} and its parts were placed in the hangar at ${operation.marketStationID}; boarding and fitting.`);
  saveOperation(operation);
  return { success: true, operation };
}

function startShipUpgrade(botQuery, role = "mining", options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot, {
    allowIndependentIndustryReview: options.autonomous === true && options.industryReviewFallback === true,
  });
  if (refusal) return { success: false, message: refusal };
  if (options.autonomous === true && options.capsuleRecovery !== true) {
    // A completed fleet-duty row can be waiting for its FC's refit. Guard
    // stale director plans and other autonomous callers before any funding.
    let fleets;
    try { fleets = require("./playerBotFleetCommandRuntime"); } catch (_) { /* optional fleet service */ }
    try {
      if (fleets?.hasAssignedFleetFit?.(bot.characterID)) {
        return { success: false, deferred: true, message: "The fleet commander assigned a saved fit." };
      }
    } catch (_) {
      return { success: false, deferred: true, message: "Could not verify fleet duty. Retrying later." };
    }
  }
  const rung = skillCompatibleUpgradeRung(bot, options.rung || nextShipUpgrade(bot, role));
  if (!rung) return { success: false, message: `${bot.characterName} already flies the best ship on the ${role} upgrade ladder.` };
  const walletMod = require("../account/walletState");
  let balance = Number(walletMod.getCharacterWallet(bot.characterID)?.balance) || 0;
  let initialStage = "to-market";
  let targetMarketStationID = normalizePositiveInteger(options.marketStationID) || 0;
  const dashboardUpgrade = dashboardUpgradeSelection(rung, options);
  if (rung.replenishOnly === true) {
    const startChar = getCharacterRecord(bot.characterID) || {};
    const dockedAt = normalizePositiveInteger(startChar.stationID || startChar.structureID);
    if (dockedAt > 0 && computeReplenishLocalCoverage(bot, rung, dockedAt).allCoveredLocally) {
      targetMarketStationID = dockedAt;
      initialStage = "board";
    }
  }
  const marketPlan = {};
  if (options.marketPlan?.identity && options.autonomous === true) {
    // The capacity reservation was made for one station. If the pilot, ship,
    // loadout, permissions or supply changed, reconsider next pass before
    // spending, transferring funds or installing a different destination.
    const checked = findUpgradeMarketStation(bot, rung, null, {
      ...options, planning: true, marketPlan, skipLocal: options.marketPlan.timedOut === true,
    });
    if (!checked || checked !== targetMarketStationID || marketPlan.identity !== options.marketPlan.identity ||
        marketPlan.localNeedsKey !== options.marketPlan.localNeedsKey) {
      return { success: false, deferred: true, deferredUpgradeMarket: true,
        message: "Upgrade market plan changed or is still warming. Retrying next pass." };
    }
  } else if (!targetMarketStationID) {
    targetMarketStationID = findUpgradeMarketStation(bot, rung, null, {
      autonomous: options.autonomous === true, fleetDutyCommanderID: options.fleetDutyCommanderID,
      dashboardUpgrade, maxSpend: options.maxSpend, marketPlan,
    });
    if (!targetMarketStationID) return { success: false, deferred: true, message: "No eligible upgrade berth." };
  }
  const estimate = {};
  let requiredBalance = initialStage === "board" ? 0 :
    getRequiredUpgradeBalance(rung, bot, targetMarketStationID, false, estimate);
  const explicitMaxSpend = options.maxSpend != null && options.capsuleRecovery !== true;
  if (explicitMaxSpend && (!Number.isFinite(Number(options.maxSpend)) || Number(options.maxSpend) < 0 ||
      (Number(options.maxSpend) === 0 && (requiredBalance > 0 || estimate.missing?.length)))) {
    return { success: false, message: "The specified limit does not permit a purchase." };
  }
  if (rung.replenishOnly && estimate.unpriced && !explicitMaxSpend) {
    // Only the freshly validated quote for this exact shortage can replace missing references.
    if (marketPlan.localCost && marketPlan.localNeedsKey === JSON.stringify(normalizedUpgradeNeeds(estimate.missing))) {
      requiredBalance = marketPlan.localCost / 100;
    } else if (!requiredBalance) {
      return { success: false, deferred: true, message: "No price for the missing supplies." };
    }
  }
  if (marketPlan.localCost && !explicitMaxSpend && Math.round(requiredBalance * 100) < marketPlan.localCost) {
    return { success: false, message: "Local upgrade quote exceeds the calculated purchase budget." };
  }
  // Do not borrow to cover a price buffer when this pilot can already pay
  // the verified local quote, or to fund more than an explicit refill cap.
  if (rung.replenishOnly && explicitMaxSpend) {
    requiredBalance = Math.min(requiredBalance, Number(options.maxSpend));
  } else if (rung.replenishOnly && marketPlan.localCost && Math.round(balance * 100) >= marketPlan.localCost) {
    requiredBalance = Math.min(requiredBalance, balance);
  }
  const eligibleAllowance = (rung.doctrine || rung.replenishOnly === true) ? corpShipAllowance(bot) : 0;
  if (balance + eligibleAllowance < requiredBalance && !options.force && !(explicitMaxSpend && balance >= Number(options.maxSpend))) {
    return { success: false, message: `${bot.characterName} needs ${requiredBalance.toLocaleString("en-US")} ISK for a ${rung.name}; current balance is ${balance.toFixed(2)} ISK.` };
  }
  if ((rung.doctrine || rung.replenishOnly === true) && balance < requiredBalance) {
    // Loading happens after the order is saved. Waiting here for departure
    // stock to move would prevent the pilot from ever loading it.
    const issueTarget = rung.replenishOnly === true ? requiredBalance : Math.max(Number(rung.minBalance) || 0, requiredBalance);
    const issued = issueCorpShipFunds(bot, issueTarget);
    if (rung.replenishOnly && pendingCorpShipIssues.has(Number(bot.characterID))) {
      return { success: false, deferred: true, message: "Waiting for the corporation's refill payment." };
    }
    if (issued) {
      balance = Number(walletMod.getCharacterWallet(bot.characterID)?.balance) || (balance + issued);
      require("../../utils/logger").info(`[PlayerBots] ${bot.characterName}'s corporation issued ${issued.toLocaleString("en-US")} ISK toward ${rung.name}.`);
    }
  }
  const requestedSpend = Number(options.maxSpend) > 0
    ? (options.capsuleRecovery === true ? Math.max(Number(options.maxSpend), requiredBalance) : Number(options.maxSpend))
    : requiredBalance;
  const maxSpend = Math.min(balance, requestedSpend);
  if (rung.replenishOnly && estimate.missing?.length && Math.round(maxSpend * 100) <= 0) {
    return { success: false, deferred: true, message: "Waiting for funds to buy missing supplies." };
  }
  if (balance < requiredBalance && !options.force && !(explicitMaxSpend && balance >= Number(options.maxSpend))) {
    return { success: false, message: `${bot.characterName} needs ${requiredBalance.toLocaleString("en-US")} ISK for a ${rung.name}; current balance is ${balance.toFixed(2)} ISK.` };
  }
  const operation = baseOperation("upgrade", bot, {
    stage: initialStage,
    role,
    name: rung.name,
    hullTypeID: rung.hullTypeID,
    moduleTypeIDs: [...(rung.moduleTypeIDs || [])],
    droneTypeIDs: [...(rung.droneTypeIDs || [])],
    fighterTypeIDs: [...(rung.fighterTypeIDs || [])],
    cargoTypeIDs: [...(rung.cargoTypeIDs || [])],
    ...(Array.isArray(rung.fitSlotPlan) ? { fitSlotPlan: rung.fitSlotPlan.map((entry) => ({ ...entry })) } : {}),
    ...(Array.isArray(rung.fitCargoPlan) ? { fitCargoPlan: rung.fitCargoPlan.map((entry) => ({ ...entry })) } : {}),
    ...(Array.isArray(rung.fighterTypeIDs) && rung.fighterTypeIDs.length ? { fighterTypeIDs: [...rung.fighterTypeIDs] } : {}),
    replenishOnly: rung.replenishOnly === true,
    marketStationID: targetMarketStationID,
    maxSpend: Math.round(maxSpend * 100) / 100,
    explicitMaxSpend,
    spent: 0,
    pending: null,
    newShipID: null,
    autonomous: options.autonomous === true,
    ...(dashboardUpgrade ? { dashboardUpgrade: true } : {}),
    ...(rung.progressionFit ? {
      progressionFit: true,
      reviewedFitID: rung.id,
      chargePlan: rung.chargePlan,
    } : {}),
    ...(normalizePositiveInteger(options.fleetDutyCommanderID)
      ? { fleetDutyCommanderID: normalizePositiveInteger(options.fleetDutyCommanderID) }
      : {}),
  });
  if (rung.progressionFit && !(typeof canPickRung === "function" ? canPickRung(bot, rung) : canUseRung(bot, rung))) {
    return { success: false, message: `Required skills for ${rung.name} are unavailable.` };
  }
  if (options.warMobilizationSupportID) {
    const reservation = require("./playerBotWarMobilizationRuntime")
      .reserveCombatUpgrade(bot, operation, options.warMobilizationSupportID, operation.maxSpend);
    if (!reservation.success) return { success: false, message: reservation.error };
    operation.warMobilizationSupportID = reservation.supportID;
    operation.warSupportReservedAmount = reservation.reservedAmount;
  }
  if (rung.doctrine && !rung.replenishOnly) {
    try { require("./playerBotFitCatalogRuntime").remember(bot, role, rung); } catch (_) { /* recognised after the next GM pass */ }
  }
  if (rung.catalogIndex !== undefined && rung.replenishOnly) {
    const id = Number(bot.characterID);
    catalogRestocks.set(id, [...(catalogRestocks.get(id) || []).filter((at) => Date.now() - at < 6 * 3_600_000), Date.now()]);
    if (catalogRestocks.size > 10_000) catalogRestocks.delete(catalogRestocks.keys().next().value);
  }
  record(operation, `Upgrading to ${rung.name} at ${operation.marketStationID}; spend limit ${operation.maxSpend.toFixed(2)} ISK.`);
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} will buy and fit a ${rung.name} at ${operation.marketStationID} (maximum spend ${operation.maxSpend.toFixed(2)} ISK).` };
}

function startSavedFitting(botQuery, fittingID, requesterSession, requestedMaxSpend = null, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const numericFittingID = normalizePositiveInteger(fittingID);
  if (!numericFittingID) return { success: false, message: "Send a saved fitting ID or fitting link." };

  const fittingStore = require("../../_secondary/fitting/fittingStore");
  // options.record: a fitting linked in chat (ship DNA), already checked by
  // the caller; it has no saved-fitting owner.
  const saved = options.record || fittingStore.findFittingByID(numericFittingID);
  if (!saved) return { success: false, message: `Saved fitting ${numericFittingID} was not found.` };
  const requesterID = Number(requesterSession && (requesterSession.characterID || requesterSession.charid)) || 0;
  const requesterCorpID = Number(requesterSession && (requesterSession.corporationID || requesterSession.corpid)) || 0;
  const requesterAllianceID = Number(requesterSession && (requesterSession.allianceID || requesterSession.allianceid)) || 0;
  const botCorp = require("../corporation/corporationState").getCorporationRecord(Number(bot.corporationID) || 0);
  const allowedOwnerIDs = new Set([
    requesterID,
    requesterCorpID,
    requesterAllianceID,
    Number(bot.characterID) || 0,
    Number(bot.corporationID) || 0,
    Number(botCorp && botCorp.allianceID) || 0,
    Number(fittingStore.COMMUNITY_FITTING_CORP) || 0,
  ].filter((id) => id > 0));
  if (!options.record && !allowedOwnerIDs.has(Number(saved.ownerID))) {
    return { success: false, message: "That fitting is not public and is not owned by you, your corporation, or your alliance." };
  }

  const planned = require("./playerBotFitPlanner").buildFitPlan(saved);
  if (!planned.success) return planned;
  const plan = planned.plan;
  // Keep the saved slots on the skill check and quote alike. The ladder's
  // fallback modules cannot satisfy the requirements of an exact fitting.
  const rung = {
    hullTypeID: plan.shipTypeID,
    fitSlotPlan: plan.fitSlotPlan,
    moduleTypeIDs: plan.moduleTypeIDs,
    droneTypeIDs: plan.droneTypeIDs,
    fighterTypeIDs: plan.fighterTypeIDs,
    fitCargoPlan: plan.cargoPlan,
  };
  if (!(typeof canPickRung === "function" ? canPickRung : canUseRung)(bot, rung)) {
    return { success: false, message: `${bot.characterName} is missing trained skills required by ${saved.name}; no items were bought or moved.` };
  }

  if (requestedMaxSpend != null && (!Number.isFinite(Number(requestedMaxSpend)) || !(Number(requestedMaxSpend) > 0))) {
    return { success: false, message: "A saved fitting purchase requires a positive spending limit." };
  }
  // A fleet commander's fit: the corporation helps pay, as for doctrine ships.
  if (options.corpHelp === true) {
    try {
      const protectedFloor = require("./playerBotProvisioningRuntime").DEFAULT_STARTING_CAPITAL;
      const cost = Number(require("./playerBotGmOutfitRuntime").costOf({ ...rung, name: saved.name })) || 0;
      if (cost > 0) issueCorpShipFunds(bot, cost + protectedFloor);
    } catch (_) { /* the pilot pays what it can */ }
  }
  const balance = Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
  const protectedCapital = require("./playerBotProvisioningRuntime").DEFAULT_STARTING_CAPITAL;
  const spendable = Math.max(0, balance - protectedCapital);
  const requestedCap = Number(requestedMaxSpend) > 0 ? Number(requestedMaxSpend) : spendable;
  const maxSpend = Math.min(spendable, requestedCap);
  // Chat and fleet callers checked control before dispatch. A fleet order
  // can lack a live session on retry. A contradictory identity gets no new
  // priority. Price the whole kit against the pilot's final spend ceiling.
  const commanderID = normalizePositiveInteger(options.fleetDutyCommanderID);
  const issuerID = normalizePositiveInteger(requesterID || requesterSession?.charID);
  const assigned = commanderID ? !requesterSession || issuerID === commanderID : issuerID > 0;
  const marketStationID = assigned
    ? findUpgradeMarketStation(bot, rung, null, { purpose: SAVED_FIT_MARKET, maxSpend })
    : findUpgradeMarketStation(bot, rung);
  if (assigned && marketStationID === null) return { success: false, message: "No market quote for the saved fitting." };
  const operation = baseOperation("fit", bot, {
    stage: "to-market",
    role: "saved-fitting",
    name: saved.name,
    fittingID: numericFittingID,
    fittingOwnerID: Number(saved.ownerID),
    fittingRequestedByCharacterID: requesterID || null,
    hullTypeID: plan.shipTypeID,
    moduleTypeIDs: [...plan.moduleTypeIDs],
    fitSlotPlan: plan.fitSlotPlan.map((entry) => ({ ...entry })),
    droneTypeIDs: [...plan.droneTypeIDs],
    fighterTypeIDs: [...plan.fighterTypeIDs],
    fitCargoPlan: plan.cargoPlan.map((entry) => ({ ...entry })),
    cargoTypeIDs: [],
    marketStationID,
    maxSpend: Math.round(maxSpend * 100) / 100,
    spent: 0,
    pending: null,
    newShipID: null,
    autonomous: false,
    ...(commanderID ? { fleetDutyCommanderID: commanderID } : {}),
  });
  record(operation, `Preparing saved fitting ${saved.name} (${numericFittingID}) at ${operation.marketStationID}; spend limit ${operation.maxSpend.toFixed(2)} ISK with ${protectedCapital.toFixed(2)} ISK starting capital protected.`);
  saveOperation(operation);
  return {
    success: true,
    operation,
    message: `${bot.characterName} will travel to ${operation.marketStationID}, buy missing items from the saved ${saved.name} fit, board the fitted hull, and preserve ${protectedCapital.toLocaleString("en-US")} ISK starting capital. Spend limit: ${operation.maxSpend.toFixed(2)} ISK.`,
  };
}

// ---------------------------------------------------------------- control

// Sell eligible mined, manufactured, and planetary goods through the market.
async function advanceSell(operation, bot) {
  if (operation.optimizeMarketDestination === undefined) operation.optimizeMarketDestination = true;
  // Goods the corporation's own market buys go there, not on a long sale
  // route (corporation markets, phase 2).
  if (!operation.homeMarketChecked && operation.kind === "sell" && operation.stage === "sell") {
    operation.homeMarketChecked = true;
    try {
      const origin = Number(operation.originStationID || operation.marketStationID) || 0;
      const typeIDs = [...getInventory().listHangar(bot, origin), ...getInventory().listCargo(bot)].map((stack) => Number(stack.typeID));
      const home = require("./playerBotCorpMarketRuntime").buysAt(bot, typeIDs);
      if (home && home !== Number(operation.marketStationID)) {
        operation.marketStationID = home;
        operation.optimizeMarketDestination = false;
        record(operation, `The corporation market at ${home} buys these goods; selling there.`);
        require("./playerBotFeatureLog").note("corp-market", "sell-at-home", `${bot.characterName} sells at ${home}`);
      }
    } catch (_) { /* the usual market */ }
  }
  if (operation.stage === "sale-route") return advanceRegionalSaleRoute(operation, bot);
  if (operation.stage === "sell" && operation.originStationID && operation.originStationID !== operation.marketStationID) {
    const step = await travelToStation(operation, bot, operation.originStationID);
    if (step) return step;
    const registry = require("../inventory/itemTypeRegistry");
    let loaded = 0;
    for (const stack of getInventory().listHangar(bot, operation.originStationID)) {
      if (!isSellableHangarItem(registry, stack, bot && bot.characterID, operation.originStationID)) continue;
      const result = getInventory().loadToCargo(bot, stack.itemID);
      loaded += Number(result.moved) || 0;
      if (!result.success) break;
    }
    operation.stage = "to-market";
    record(operation, `Loaded ${loaded} units at ${operation.originStationID} to sell at ${operation.marketStationID}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.depositOnly === true) {
    // Corporation deposit: deliver to the headquarters; the deposit stage files the goods.
    const delivery = await travelToStation(operation, bot, operation.marketStationID);
    if (delivery) return delivery;
    if (getInventory().listCargo(bot).length) getInventory().unloadCargo(bot);
    if (operation.kind === "pi-collect" && operation.collectAgain && operation.containerID) {
      operation.collectAgain = false;
      operation.stage = "return-to-source";
      record(operation, "PI cargo was delivered to the corporation headquarters; returning to the same launch container for the remaining stacks.");
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: TRAVEL_DELAY_MS };
    }
    return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, "PI cargo delivered to the corporation headquarters.");
  }
  const step = await travelToStation(operation, bot, operation.marketStationID);
  if (step) return step;
  if (getInventory().listCargo(bot).length) getInventory().unloadCargo(bot);
  const route = await maybeBeginRegionalSaleRoute(operation, bot, operation.marketStationID, "market-sell");
  if (route) return route;
  const sale = await sellMiningOutput(operation, bot, operation.marketStationID);
  if (sale.pending) {
    if (sale.changed) await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: 5_000 };
  }
  if (operation.kind === "pi-collect" && operation.collectAgain && operation.containerID) {
    operation.collectAgain = false;
    operation.stage = "return-to-source";
    record(operation, "PI cargo was delivered; returning to the same launch container for the remaining stacks.");
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: TRAVEL_DELAY_MS };
  }
  return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Sale completed: ${Number(operation.unitsSold || 0)} units for ${Number(operation.proceeds || 0).toFixed(2)} ISK; listed ${Number(operation.unitsListed || 0)} units.`);
}

// Ore, minerals, manufactured charges and planetary commodities a bot sells.
const SELLABLE_CATEGORIES = new Set([4, 7, 8, 25, 43]);
const UNSELLABLE_STOCK_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_UNSELLABLE_STOCK_KEYS = 8192;
const unsellableStockCooldownUntil = new Map();

function markUnsellableStock(characterID, stationID, typeID, now = Date.now()) {
  const cID = Math.trunc(Number(characterID) || 0);
  const sID = Math.trunc(Number(stationID) || 0);
  const tID = Math.trunc(Number(typeID) || 0);
  if (cID <= 0 || sID <= 0 || tID <= 0) return false;
  const key = `${cID}:${sID}:${tID}`;
  unsellableStockCooldownUntil.delete(key);
  if (unsellableStockCooldownUntil.size >= MAX_UNSELLABLE_STOCK_KEYS) {
    unsellableStockCooldownUntil.delete(unsellableStockCooldownUntil.keys().next().value);
  }
  unsellableStockCooldownUntil.set(key, now + UNSELLABLE_STOCK_COOLDOWN_MS);
  return true;
}

function clearUnsellableStock(characterID, stationID, typeID) {
  const cID = Math.trunc(Number(characterID) || 0);
  const sID = Math.trunc(Number(stationID) || 0);
  const tID = Math.trunc(Number(typeID) || 0);
  if (cID <= 0 || sID <= 0 || tID <= 0) return false;
  return unsellableStockCooldownUntil.delete(`${cID}:${sID}:${tID}`);
}

function isSellableHangarItem(registry, item, characterID = 0, stationID = 0, now = Date.now()) {
  const typeID = Number(item && item.typeID) || 0;
  if (typeID <= 0) return false;
  const itemType = registry.resolveItemByTypeID(typeID) || {};
  if (itemType.published === false) return false;
  if (!SELLABLE_CATEGORIES.has(Number(itemType.categoryID))) return false;
  if (Object.prototype.hasOwnProperty.call(itemType, "marketGroupID") &&
      !(Number(itemType.marketGroupID) > 0)) {
    return false;
  }
  const cID = Math.trunc(Number(characterID) || 0);
  const sID = Math.trunc(Number(stationID) || 0);
  if (cID > 0 && sID > 0) {
    const key = `${cID}:${sID}:${typeID}`;
    const until = unsellableStockCooldownUntil.get(key);
    if (until > now) return false;
    if (until !== undefined) unsellableStockCooldownUntil.delete(key);
  }
  return true;
}

function hasSellableGoods(bot, stationID) {
  const registry = require("../inventory/itemTypeRegistry");
  return getInventory().listHangar(bot, stationID).some((item) =>
    isSellableHangarItem(registry, item, bot && bot.characterID, stationID));
}

// Market orders return unfilled stock to the exact source hangar when they
// expire. Find that stock even when the bot has since undocked or moved to a
// different station, so the director can route it back to a non-Jita market
// and publish a fresh 90-day order at current prices.
function findSellableGoodsStation(bot) {
  const characterID = normalizePositiveInteger(bot && bot.characterID);
  if (!characterID) return 0;
  const itemStore = require("../inventory/itemStore");
  const registry = require("../inventory/itemTypeRegistry");
  const items = itemStore.listCharacterItems(characterID, {
    flagID: itemStore.ITEM_FLAGS.HANGAR,
  });
  const stockByStation = new Map();
  const systemByStation = new Map();
  for (const item of items) {
    const stationID = normalizePositiveInteger(item.locationID);
    if (!stationID) continue;
    if (!isSellableHangarItem(registry, item, characterID, stationID)) continue;
    let station = worldData.getStationByID(stationID);
    if (!station && typeof worldData.getStructureByID === "function") {
      try { station = worldData.getStructureByID(stationID); } catch (_) { station = null; }
    }
    const systemID = normalizePositiveInteger(station && (station.solarSystemID || station.solarSystemID2));
    if (!station || !systemID) continue;
    stockByStation.set(stationID, (stockByStation.get(stationID) || 0) + getInventory().unitsOf(item));
    systemByStation.set(stationID, systemID);
  }
  if (!stockByStation.size) return 0;

  const character = getCharacterRecord(characterID) || {};
  const currentStationID = normalizePositiveInteger(character.stationID || character.structureID);
  const currentSystemID = normalizePositiveInteger(character.solarSystemID);
  const space = getSpace();
  return [...stockByStation.entries()]
    .map(([stationID, units]) => {
      const systemID = systemByStation.get(stationID) || 0;
      const routeOpts = typeof space.routeOptionsFor === "function"
        ? space.routeOptionsFor(bot, character.corporationID)
        : undefined;
      const route = currentSystemID && systemID
        ? space.findStargateRoute(currentSystemID, systemID, routeOpts)
        : null;
      if (route && route.success !== true) return null;
      return {
        stationID,
        units,
        currentStation: stationID === currentStationID,
        sameSystem: Boolean(currentSystemID && systemID === currentSystemID),
        hops: route && route.success ? (Array.isArray(route.gates) ? route.gates.length : 0) : Number.MAX_SAFE_INTEGER,
      };
    })
    .filter(Boolean)
    .sort((left, right) => Number(right.currentStation) - Number(left.currentStation) ||
      Number(right.sameSystem) - Number(left.sameSystem) || left.hops - right.hops ||
      right.units - left.units || left.stationID - right.stationID)[0]?.stationID || 0;
}

async function findBestRegionalSaleStation(bot, stationID, options = {}) {
  const inventory = getInventory();
  const registry = require("../inventory/itemTypeRegistry");
  const economy = require("./playerBotEconomyRuntime");
  const onlyTypeID = normalizePositiveInteger(options.typeID);
  const minimumUnitPrice = Math.max(0, Number(options.minimumUnitPrice) || 0);
  const stacks = inventory.listHangar(bot, stationID).filter((item) => {
    if (onlyTypeID && Number(item.typeID) !== onlyTypeID) return false;
    return isSellableHangarItem(registry, item, bot && bot.characterID, stationID);
  });
  const expectedByStation = new Map();
  for (const stack of stacks) {
    const units = inventory.unitsOf(stack);
    const quote = await require("./playerBotTradeRuntime")
      .readRegionalMarketQuote(bot.characterName, Number(stack.typeID)).catch(() => ({ success: false }));
    const askByStation = new Map();
    for (const ask of quote.success && Array.isArray(quote.sellOrders) ? quote.sellOrders : []) {
      const key = Number(ask.stationID);
      const previous = askByStation.get(key);
      if (!previous || Number(ask.price) < Number(previous.price)) askByStation.set(key, ask);
    }
    const orders = economy.listPlayerBuyOrders(1000, Number(stack.typeID));
    const ordersByStation = new Map();
    for (const order of orders) {
      if (Number(order.price) < minimumUnitPrice || Number(order.min_volume) > units) continue;
      const key = Number(order.station_id);
      const localAsk = askByStation.get(key);
      if (localAsk && Number(order.price) < Number(localAsk.price) * SELL_TO_BID_RATIO) continue;
      const system = worldData.getSolarSystemByID(stationSystemID(key));
      if (!worldData.getStationByID(key) || !system || Number(system.security) < 0.45) continue;
      if (!ordersByStation.has(key)) ordersByStation.set(key, []);
      ordersByStation.get(key).push({ price: Number(order.price), quantity: Number(order.vol_remaining) || 0 });
    }
    for (const [buyerStationID, orders] of ordersByStation) {
      let remaining = units;
      let proceeds = 0;
      for (const order of orders) {
        const quantity = Math.min(remaining, Math.max(0, Number(order.quantity) || 0));
        proceeds += quantity * Number(order.price);
        remaining -= quantity;
        if (remaining <= 0) break;
      }
      if (proceeds > 0) {
        expectedByStation.set(buyerStationID, (expectedByStation.get(buyerStationID) || 0) + proceeds);
      }
    }
  }
  const best = [...expectedByStation.entries()]
    .map(([buyerStationID, expectedProceeds]) => ({ stationID: buyerStationID, expectedProceeds: Math.round(expectedProceeds * 100) / 100 }))
    .sort((left, right) => right.expectedProceeds - left.expectedProceeds || left.stationID - right.stationID)[0] || null;
  return best && best.expectedProceeds > 0 ? best : null;
}

async function maybeBeginRegionalSaleRoute(operation, bot, sourceStationID, returnStage) {
  if (operation.optimizeMarketDestination !== true || operation.saleRouteAttempted === true) return null;
  operation.saleRouteAttempted = true;
  const destination = await findBestRegionalSaleStation(bot, sourceStationID);
  if (!destination || Number(destination.stationID) === Number(sourceStationID)) {
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return null;
  }
  operation.saleRoute = {
    sourceStationID: Number(sourceStationID),
    destinationStationID: Number(destination.stationID),
    expectedProceeds: Number(destination.expectedProceeds) || 0,
    returnStage: String(returnStage || "market-sell"),
    phase: "load",
  };
  operation.stage = "sale-route";
  record(operation, `Regional buyer selected at ${destination.stationID} (${destination.expectedProceeds.toFixed(2)} ISK estimated); routing goods there instead of listing without a local bid.`);
  await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  return { delayMs: STEP_DELAY_MS };
}

async function advanceRegionalSaleRoute(operation, bot) {
  const route = operation.saleRoute || {};
  const destinationStationID = normalizePositiveInteger(route.destinationStationID);
  if (!destinationStationID || require("./playerBotEconomyRuntime").isJitaStation(destinationStationID)) {
    return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", "Regional sale route has no valid non-Jita destination.");
  }
  if (route.phase !== "travel") {
    const inventory = getInventory();
    const registry = require("../inventory/itemTypeRegistry");
    let loaded = 0;
    for (const stack of inventory.listHangar(bot, Number(route.sourceStationID))) {
      const type = registry.resolveItemByTypeID(Number(stack.typeID)) || {};
      if (!SELLABLE_CATEGORIES.has(Number(type.categoryID))) continue;
      const result = inventory.loadToCargo(bot, stack.itemID);
      loaded += Number(result.moved) || 0;
      if (!result.success) break;
    }
    const cargoHasSaleableGoods = inventory.listCargo(bot).some((item) => {
      const type = registry.resolveItemByTypeID(Number(item.typeID)) || {};
      return SELLABLE_CATEGORIES.has(Number(type.categoryID));
    });
    if (!loaded && !cargoHasSaleableGoods) {
      return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", "No saleable stock could be loaded for the selected regional buyer.");
    }
    operation.saleRoute.phase = "travel";
    record(operation, `Loaded ${loaded} units for regional buyer station ${destinationStationID}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  const step = await travelToStation(operation, bot, destinationStationID);
  if (step) return step;
  getInventory().unloadCargo(bot);
  operation.marketStationID = destinationStationID;
  operation.stage = String(route.returnStage || "market-sell");
  operation.saleRoute = null;
  record(operation, `Arrived at regional buyer station ${destinationStationID}; unloading goods for sale.`);
  await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  return { delayMs: STEP_DELAY_MS };
}

function startRelocation(botQuery, destinationStationID, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot, {
    allowIndependentIndustryReview: options.autonomous === true && options.industryReviewFallback === true,
  });
  if (refusal) return { success: false, message: refusal };
  const stationID = normalizePositiveInteger(destinationStationID);
  const home = options.home === true;
  // A relocation may end at an NPC station or a corporation-owned structure.
  const station = worldData.getStationByID(stationID) ||
    (typeof worldData.getStructureByID === "function" ? worldData.getStructureByID(stationID) : null);
  if (!station) return { success: false, message: "Relocation destination " + (stationID || "unknown") + " is not a supported station or structure." };
  const character = getCharacterRecord(bot.characterID) || {};
  const originSystemID = normalizePositiveInteger(character.solarSystemID);
  if (Number(character.solarSystemID) === Number(station.solarSystemID) &&
      Number(character.stationID || character.structureID) === stationID) {
    return { success: false, message: bot.characterName + " is already at station " + stationID + "." };
  }
  const operation = baseOperation("relocate", bot, {
    stage: "travel",
    destinationStationID: stationID,
    homeStationID: stationID,
    originSystemID,
    destinationSystemID: Number(station.solarSystemID) || 0,
    reason: home ? "return to headquarters" : "per-system autonomous work distribution",
    autonomous: true,
    ...(home ? { returningHome: true } : {}),
  });
  record(operation, home
    ? "Flying home to corporation headquarters " + stationID + " in system " + operation.destinationSystemID + "; the next job will be found around home."
    : "Leaving the crowded system for station " + stationID + " in system " + operation.destinationSystemID + "; regular work will resume there.");
  saveOperation(operation);
  return { success: true, operation, message: home
    ? bot.characterName + " is flying home to headquarters " + stationID + "."
    : bot.characterName + " will relocate to station " + stationID + " to continue work in a less crowded system." };
}

function startSell(botQuery, stationID = null, originStationID = null, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot, {
    allowIndependentIndustryReview: options.autonomous === true && options.industryReviewFallback === true,
  });
  if (refusal) return { success: false, message: refusal };
  const station = normalizePositiveInteger(stationID) ||
    normalizePositiveInteger((getCharacterRecord(bot.characterID) || {}).stationID);
  if (!station) return { success: false, message: `${bot.characterName} must be docked or a station must be specified.` };
  const operation = baseOperation("sell", bot, {
    stage: "sell",
    marketStationID: station,
    originStationID: normalizePositiveInteger(originStationID) || station,
    homeStationID: station,
    unitsSold: 0,
    proceeds: 0,
    unitsListed: 0,
    brokerFees: 0,
    optimizeMarketDestination: options.optimizeMarketDestination !== false,
  });
  record(operation, `Selling marketable goods at ${station}.`);
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} will sell eligible goods at ${station}.` };
}

// ---------------------------------------------------------------- player orders

// Courier a player's buy order: source the item from regional stock first,
// using the Jita seed market only when the region has no other sell order.
async function advanceFulfill(operation, bot) {
  const economy = require("./playerBotEconomyRuntime");
  const trade = require("./playerBotTradeRuntime");
  const inventory = getInventory();
  const order = economy.getOpenOrder(operation.orderID);
  if ((!order || order.state !== "open" || Number(order.vol_remaining) <= 0) && operation.stage !== "sell") {
    return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Order ${operation.orderID} is no longer open; delivery canceled.`);
  }
  if (operation.stage === "choose-source") {
    const previousSourceStationID = Number(operation.sourceStationID) || 0;
    const regional = await trade.readBestAskOutsideJita(bot.characterName, operation.typeID, 1, previousSourceStationID);
    if (!regional.success) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `Could not verify regional supply for type ${operation.typeID}; purchase paused safely.`);
    const jitaSourceStationID = !regional.bestAsk && typeof economy.findBestJitaSeedStation === "function"
      ? Number(economy.findBestJitaSeedStation([{ typeID: operation.typeID, quantity: 1 }],
        operation.checkedJitaStationIDs || [])) || 0
      : 0;
    operation.sourceStationID = Number(regional.bestAsk && regional.bestAsk.stationID) ||
      jitaSourceStationID || economy.JITA_BUY_STATION_ID;
    operation.stage = "to-source";
    record(operation, regional.bestAsk
      ? `Selected regional source ${operation.sourceStationID} for order ${operation.orderID}.`
      : `No non-Jita stock for order ${operation.orderID}; using seeded Jita station ${operation.sourceStationID}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (operation.stage === "to-jita") operation.stage = "to-source";
  const sourceStationID = Number(operation.sourceStationID) || economy.JITA_BUY_STATION_ID;
  if (operation.stage === "to-source") {
    const step = await travelToStation(operation, bot, sourceStationID);
    if (step) return step;
    operation.stage = "buy";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (operation.stage === "buy") {
    const have = inventory.countHangar(bot, sourceStationID, operation.typeID);
    const type = require("../inventory/itemTypeRegistry").resolveItemByTypeID(operation.typeID) || {};
    const unitVolume = Number(type.volume) || 0.01;
    const cargoFree = inventory.getCargoCapacity(bot).free || 0;
    const fits = Math.max(1, Math.floor(cargoFree / unitVolume));
    let wanted = Math.min(Number(order.vol_remaining), operation.quantity, fits) - have;
    if (wanted > 0) {
      const quote = await trade.readQuote(bot.characterName, operation.typeID);
      if (!quote.success) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", quote.message || `Could not query type ${operation.typeID} at ${sourceStationID}.`);
      if (!quote.bestAsk) {
        if (have > 0) {
          // Deliver what this station did supply rather than stranding a
          // partial purchase when the remaining stock has been exhausted.
          wanted = 0;
          record(operation, `Station ${sourceStationID} has no more type ${operation.typeID}; delivering the ${have} units already acquired.`);
        } else if (typeof economy.isJitaStation === "function" && economy.isJitaStation(sourceStationID)) {
          const regional = await trade.readBestAskOutsideJita(bot.characterName, operation.typeID, 1, sourceStationID);
          if (!regional.success) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `Could not verify non-Jita supply for type ${operation.typeID}; no Jita purchase was attempted.`);
          if (regional.bestAsk) {
            operation.sourceStationID = Number(regional.bestAsk.stationID);
            operation.stage = "to-source";
            record(operation, `Found non-Jita supply at ${operation.sourceStationID}; using it before another Jita station.`);
            await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
            return { delayMs: STEP_DELAY_MS };
          }
          const checked = [...new Set([...(operation.checkedJitaStationIDs || []).map(Number), sourceStationID])];
          const nextSeedStationID = typeof economy.findBestJitaSeedStation === "function"
            ? Number(economy.findBestJitaSeedStation([{ typeID: operation.typeID, quantity: 1 }], checked)) || 0
            : 0;
          operation.checkedJitaStationIDs = checked;
          if (nextSeedStationID) {
            operation.sourceStationID = nextSeedStationID;
            operation.stage = "to-source";
            record(operation, `Jita station ${sourceStationID} is out of type ${operation.typeID}; routing to stocked Jita station ${nextSeedStationID}.`);
            await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
            return { delayMs: STEP_DELAY_MS };
          }
          return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `No Jita seed station has a sell order for type ${operation.typeID}; the order will be retried later.`);
        } else {
          operation.stage = "choose-source";
          record(operation, `Selected source ${sourceStationID} has run out of type ${operation.typeID}; checking regional supply again.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
      }
      if (wanted > 0 && quote.bestAsk.price > Number(order.price)) {
        if (have > 0) {
          wanted = 0;
          record(operation, `Remaining stock at ${sourceStationID} is above the order price; delivering the ${have} affordable units already acquired.`);
        } else {
          return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Station ${sourceStationID} sells type ${operation.typeID} for ${quote.bestAsk.price.toFixed(2)} ISK, above the order price (${Number(order.price).toFixed(2)}); delivery is not worthwhile.`);
        }
      }
      if (wanted > 0) {
        const result = await trade.buy(bot.characterName, operation.typeID, Math.min(wanted, quote.bestAsk.quantity), quote.bestAsk.price);
        if (!result.success && result.sourceAvailable && Number(result.sourceStationID) > 0) {
          operation.sourceStationID = Number(result.sourceStationID);
          operation.stage = "to-source";
          record(operation, `Non-Jita supply appeared at ${operation.sourceStationID}; sourcing there instead of Jita.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: STEP_DELAY_MS };
        }
        if (!result.success) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, result.outcomeUnknown ? "review" : "holding", result.message);
        operation.spent = Math.round(((Number(operation.spent) || 0) + Number(result.spent || 0)) * 100) / 100;
        record(operation, `Bought at ${sourceStationID}: ${result.bought}× ${operation.typeID} for ${Number(result.spent || 0).toFixed(2)} ISK.`);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: STEP_DELAY_MS };
      }
    }
    for (const stack of inventory.listHangar(bot, sourceStationID, operation.typeID)) {
      const result = inventory.loadToCargo(bot, stack.itemID);
      if (!result.success) break;
    }
    operation.stage = "to-order";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "to-order") {
    const step = await travelToStation(operation, bot, operation.orderStationID);
    if (step) return step;
    inventory.unloadCargo(bot);
    operation.stage = "sell";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (operation.stage === "sell") {
    let sold = 0;
    let credited = 0;
    for (const stack of inventory.listHangar(bot, operation.orderStationID, operation.typeID)) {
      const result = await trade.sell(bot.characterName, stack.itemID, null, Math.max(0.01, Number(operation.price) * 0.999));
      if (!result.success) {
        record(operation, result.message);
        break;
      }
      sold += Number(result.sold) || 0;
      credited += Number(result.credited) || 0;
    }
    operation.unitsDelivered = (Number(operation.unitsDelivered) || 0) + sold;
    operation.proceeds = Math.round(((Number(operation.proceeds) || 0) + credited) * 100) / 100;
    return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Order ${operation.orderID}: delivered ${sold} units at ${operation.orderStationID} for ${credited.toFixed(2)} ISK (source cost ${Number(operation.spent || 0).toFixed(2)} ISK).`);
  }
  return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `Unknown delivery stage ${operation.stage}.`);
}

function startFulfill(botQuery, order) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const operation = baseOperation("fulfill", bot, {
    stage: "choose-source",
    orderID: Number(order.order_id),
    orderStationID: Number(order.station_id),
    typeID: Number(order.type_id),
    quantity: Number(order.vol_remaining),
    price: Number(order.price),
    spent: 0,
    proceeds: 0,
    unitsDelivered: 0,
  });
  record(operation, `Fulfilling order ${order.order_id}: ${order.vol_remaining}× ${order.type_id} at ${Number(order.price).toFixed(2)} ISK at ${order.station_id}.`);
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} will source ${order.vol_remaining}× type ${order.type_id} from a non-Jita market when available, then deliver to ${order.station_id} (order ${order.order_id}).` };
}

const COLONY_KIT = Object.freeze({
  travelToStation: (operation, bot, stationID) => travelToStation(operation, bot, stationID),
  save: (operation) => saveOperation(operation),
  record: (operation, message) => record(operation, message),
  block: (operation, status, reason) => block(operation, status, reason),
  finish: (operation, message) => finish(operation, message),
});

function startColony(botQuery, planned = null) {
  const bot = getPlayerBots().resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique playerbot found for: ${botQuery}.` };
  const existing = getOperation(bot.characterID);
  const planetRuntime = require("../planet/planetRuntimeStore");
  if (existing && existing.kind === "colony" && existing.status === "review" &&
      existing.stage === "planting" && !existing.pending &&
      Number(existing.automaticRecoveryCount || 0) < 1 &&
      String(existing.lastError || "").includes("CannotCreatePinWrongPlanetType") &&
      !planetRuntime.getColony(existing.planetID, bot.characterID)) {
    const colonyRuntime = require("./playerBotColonyRuntime");
    const plan = colonyRuntime._testing.planForOperation(existing);
    Object.assign(existing, plan);
    existing.stage = getInventory().countCargo(bot, plan.commandCenterTypeID) > 0 ? "plant" : "buy";
    existing.status = "active";
    existing.lastError = null;
    existing.routeTaskID = null;
    existing.automaticRecoveryCount = Number(existing.automaticRecoveryCount || 0) + 1;
    record(existing, "Resuming PI setup with planet-specific Command Center, extractor, and factory types.");
    saveOperation(existing);
    require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID).catch((error) =>
      require("../../utils/logger").warn(`[PlayerBots] Could not resume PI operation ${existing.operationID}: ${error.message}`));
    return { success: true, operation: existing, message: `${bot.characterName} is retrying its PI setup with corrected planet-specific structures.` };
  }
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const colonies = require("./playerBotColonyRuntime");
  if (!colonies.hasColonySkill(bot)) {
    return { success: false, message: `${bot.characterName} does not have the Command Center Upgrades skill required to establish a colony.` };
  }
  const operation = baseOperation("colony", bot, { stage: "to-jita", spent: 0, planetID: null, pins: 0 });
  if (planned) {
    Object.assign(operation, planned.piPlan, {
      stage: "planned-supply",
      planetID: planned.planetID,
      solarSystemID: planned.solarSystemID,
      colonyStationID: planned.colonyStationID,
      commandCenterUpgradeLevel: planned.commandCenterUpgradeLevel,
      piPlan: planned.piPlan,
      plannedSupply: planned.supply,
    });
  }
  record(operation, planned
    ? `PI colony planned for system ${planned.solarSystemID}; ${planned.supply.length} supply stop(s).`
    : "PI colony: buy a planet-specific Command Center in Jita and deploy the best supported P0-to-P1 or P0-to-P2 chain.");
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} will establish the best supported P0-to-P1 or P0-to-P2 PI chain, then return to other work.` };
}

// Collect an already launched PI container using normal movement and inventory services.
function nextPlanetaryLaunch(bot) {
  const items = require("../inventory/itemStore");
  const planetRuntime = require("../planet/planetRuntimeStore");
  // The director asks this for every candidate pilot. The planning view is
  // indexed by owner; the item checks below confirm each launch is still there.
  const list = typeof planetRuntime.listLaunchesForCharacterForPlanning === "function"
    ? planetRuntime.listLaunchesForCharacterForPlanning
    : planetRuntime.listLaunchesForCharacter;
  return list(bot.characterID)
    .filter((launch) => Number(launch.itemID) > 0 && Number(launch.itemID) !== Number(launch.launchID))
    .filter((launch) => items.findItemById(Number(launch.itemID)) &&
      items.listCharacterItems(bot.characterID, { locationID: Number(launch.itemID) }).length > 0)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0] || null;
}

function startPlanetaryCollection(botQuery, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const exportRequest = options.exportRequest && typeof options.exportRequest === "object"
    ? options.exportRequest
    : null;
  const planetRuntime = require("../planet/planetRuntimeStore");
  const launch = exportRequest ? null : nextPlanetaryLaunch(bot);
  if (!exportRequest && !launch) return { success: false, message: "There are no PI launch containers waiting to be collected." };
  const colony = exportRequest
    ? planetRuntime.getColony(Number(exportRequest.planetID), Number(bot.characterID))
    : null;
  if (exportRequest && !colony) return { success: false, message: bot.characterName + " no longer owns the PI colony on planet " + (Number(exportRequest.planetID) || "?") + "." };
  const systemID = Number(exportRequest ? colony.solarSystemID : launch.solarSystemID) || 0;
  const stations = worldData.getStationsForSystem(systemID) || [];
  const stationID = Number(stations[0] && stations[0].stationID) || 0;
  if (!stationID) return { success: false, message: "There is no station in the PI collection system." };
  let commandPinID = 0;
  let commodities = {};
  if (exportRequest) {
    const commandPin = (Array.isArray(colony.pins) ? colony.pins : []).find((pin) =>
      require("../planet/planetStaticData").getPinEntityType(pin && pin.typeID) === "command",
    );
    commandPinID = Number(commandPin && commandPin.pinID) || 0;
    commodities = Object.fromEntries(Object.entries(exportRequest.commodities || {})
      .map(([typeID, quantity]) => [String(Number(typeID) || 0), Math.max(0, Math.trunc(Number(quantity) || 0))])
      .filter(([typeID, quantity]) => Number(typeID) > 0 && quantity > 0));
    if (!commandPinID || !Object.keys(commodities).length) {
      return { success: false, message: "PI export plan for planet " + (Number(exportRequest.planetID) || "?") + " is empty or has no Command Center." };
    }
  }
  const operation = baseOperation("pi-collect", bot, {
    stage: "to-source", sourceStationID: stationID, containerID: launch ? Number(launch.itemID) : null,
    launchID: launch ? Number(launch.launchID) : null,
    exportRequest: exportRequest ? {
      policyVersion: Math.max(1, Math.trunc(Number(exportRequest.policyVersion) || 1)),
      planetID: Number(exportRequest.planetID),
      solarSystemID: systemID,
      commandPinID,
      maxUnitsPerCycle: Math.max(1, Math.trunc(Number(exportRequest.maxUnitsPerCycle) || 1)),
      maxTaxPerCycle: Math.max(0, Number(exportRequest.maxTaxPerCycle) || 0),
      commodities,
    } : null,
    marketStationID: hubStationFor(bot),
    homeStationID: hubStationFor(bot),
    unitsSold: 0, proceeds: 0, unitsListed: 0, brokerFees: 0,
    optimizeMarketDestination: true,
  });
  corpDepositDecorate(operation, bot);
  record(operation, exportRequest
    ? "Preparing PI export from planet " + operation.exportRequest.planetID + "; the bot will launch only after it reaches the collection system and has enough cargo capacity."
    : "Collecting PI from launch container " + operation.containerID + ".");
  saveOperation(operation);
  require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID).catch((error) =>
    require("../../utils/logger").warn(`[PlayerBots] Could not wake PI collection ${operation.operationID}: ${error.message}`));
  return {
    success: true,
    operation,
    message: exportRequest
      ? bot.characterName + " will travel to planet " + operation.exportRequest.planetID + "'s system, launch only the PI cargo it can collect, and bring it to market."
      : bot.characterName + " will collect PI launch " + operation.launchID + ".",
  };
}

function countCommodityUnits(contents = {}) {
  return Object.values(contents || {}).reduce((total, quantity) =>
    total + Math.max(0, Math.trunc(Number(quantity) || 0)), 0,
  );
}

async function reconcileLegacyPIExportAttempt(operation, dependencies = {}) {
  const attempt = operation && operation.exportAttempt;
  const request = operation && operation.exportRequest;
  const errorText = [operation && operation.lastError,
    ...(Array.isArray(operation && operation.history) ? operation.history.map((entry) => entry && entry.message) : [])]
    .filter(Boolean).join("\n");
  if (!operation || operation.kind !== "pi-collect" || operation.status !== "review" ||
      !attempt || attempt.operationKey || !request ||
      !errorText.includes("storedLaunchID is not defined")) {
    return { recovered: false, reason: "not-known-legacy-failure" };
  }

  const characterID = normalizePositiveInteger(operation.characterID);
  const planetID = normalizePositiveInteger(request.planetID);
  const startedAtMs = Number(attempt.startedAtMs);
  const expectedTax = Number(attempt.expectedTax);
  const commodities = attempt.commodities && typeof attempt.commodities === "object"
    ? attempt.commodities : {};
  const nowMs = Number(dependencies.nowMs) || Date.now();
  if (!characterID || !planetID || !Number.isFinite(startedAtMs) || startedAtMs <= 0 ||
      nowMs - startedAtMs < 0 || nowMs - startedAtMs > LEGACY_PI_EXPORT_RECOVERY_MAX_AGE_MS ||
      !Number.isFinite(expectedTax) || expectedTax <= 0 || !Object.keys(commodities).length ||
      !operation.operationID) {
    return { recovered: false, reason: "invalid-or-expired-attempt" };
  }

  const wallet = dependencies.wallet || require("../account/walletState");
  const planetRuntime = dependencies.planetRuntime || require("../planet/planetRuntimeStore");
  if (typeof planetRuntime.getLaunchOperationReplay !== "function" ||
      typeof planetRuntime.findLaunchesForCharacterOnPlanetSince !== "function" ||
      typeof wallet.getCharacterWalletJournal !== "function" ||
      typeof wallet.adjustCharacterBalanceAsync !== "function") {
    return { recovered: false, reason: "recovery-authorities-unavailable" };
  }

  const colony = planetRuntime.getColony(planetID, characterID);
  const operationKey = `${operation.operationID}:pi-export:${Math.max(1,
    Math.trunc(Number(attempt.sequence || operation.exportAttemptSequence) || 1))}`;
  const replay = planetRuntime.getLaunchOperationReplay({
    operationID: operationKey,
    ownerID: characterID,
    planetID,
    solarSystemID: Number(request.solarSystemID) || 0,
    planetTypeID: Number(colony && colony.planetTypeID) || 0,
    commandPinID: Number(request.commandPinID) || 0,
    commodities,
  });
  if (!replay || replay.status !== "none") {
    return { recovered: false, reason: `launch-receipt-${replay && replay.status || "unknown"}` };
  }

  const launchAudit = planetRuntime.findLaunchesForCharacterOnPlanetSince(
    characterID, planetID, startedAtMs,
  );
  if (!launchAudit || launchAudit.valid !== true || Number(launchAudit.unknownTimestampCount) !== 0 ||
      !Array.isArray(launchAudit.launches) || launchAudit.launches.length !== 0) {
    return { recovered: false, reason: "launch-history-is-not-empty-and-provable" };
  }

  const entryTypeID = Number(wallet.JOURNAL_ENTRY_TYPE && wallet.JOURNAL_ENTRY_TYPE.PLANETARY_EXPORT_TAX) || 97;
  const journal = wallet.getCharacterWalletJournal(characterID);
  const entries = (Array.isArray(journal) ? journal : []).filter((entry) =>
    Number(entry && entry.entryTypeID) === entryTypeID &&
    Number(entry && entry.referenceID) === planetID &&
    Number(entry && entry.ownerID1) === characterID &&
    fileTimeToMs(entry && entry.transactionDate) >= startedAtMs - 2_000 &&
    fileTimeToMs(entry && entry.transactionDate) <= startedAtMs + 120_000,
  );
  const debits = entries.filter((entry) => Number(entry.amount) < 0);
  if (debits.length !== 1 || Math.abs(Number(debits[0].amount) + expectedTax) >= 0.01) {
    return { recovered: false, reason: "wallet-debit-does-not-match-exactly" };
  }

  const refundKey = `playerbot:pi-export:${characterID}:${operationKey}:legacy-recovery-refund`;
  const refundDescription = `Recovered failed PI export tax for operation ${operation.operationID} on planet ${planetID}`;
  const priorReceipt = typeof wallet.getCharacterWalletOperationReceipt === "function"
    ? wallet.getCharacterWalletOperationReceipt(characterID, refundKey)
    : null;
  const receiptResult = priorReceipt && (priorReceipt.result || priorReceipt);
  const validRefundReceipt = Boolean(priorReceipt &&
    String(priorReceipt.idempotencyKey || refundKey) === refundKey &&
    Math.abs(Number(receiptResult && receiptResult.delta) - expectedTax) < 0.01 &&
    Number(receiptResult && receiptResult.journalEntry && receiptResult.journalEntry.entryTypeID) === entryTypeID &&
    Number(receiptResult && receiptResult.journalEntry && receiptResult.journalEntry.referenceID) === planetID);
  const priorCredits = (Array.isArray(journal) ? journal : []).filter((entry) =>
    Number(entry && entry.entryTypeID) === entryTypeID &&
    Number(entry && entry.referenceID) === planetID &&
    Number(entry && entry.ownerID1) === characterID &&
    Number(entry.amount) > 0 &&
    Math.abs(Number(entry.amount) - expectedTax) < 0.01 &&
    String(entry.description || "") === refundDescription);
  if (priorReceipt && !validRefundReceipt) {
    return { recovered: false, reason: "existing-refund-receipt-does-not-match" };
  }
  if (priorCredits.length > 1) {
    return { recovered: false, reason: "duplicate-recovery-credits-found" };
  }

  let refund = null;
  if (validRefundReceipt) {
    refund = { success: true, ...receiptResult };
  } else if (priorCredits.length === 1) {
    // A restart may occur after the wallet committed the keyed refund but
    // before the operation record was saved. The operation-specific journal
    // description is a second durable check if the bounded receipt aged out.
    refund = { success: true, delta: Number(priorCredits[0].amount), journalEntry: priorCredits[0] };
  } else {
    refund = await wallet.adjustCharacterBalanceAsync(characterID, expectedTax, {
      entryTypeID,
      referenceID: planetID,
      ownerID1: characterID,
      ownerID2: planetID,
      description: refundDescription,
      idempotencyKey: refundKey,
    }, {
      source: "playerbots-legacy-pi-recovery",
      idempotencyKey: refundKey,
    });
  }
  if (!refund || refund.success !== true || Math.abs(Number(refund.delta) - expectedTax) >= 0.01 ||
      Number(refund.journalEntry && refund.journalEntry.entryTypeID) !== entryTypeID ||
      Number(refund.journalEntry && refund.journalEntry.referenceID) !== planetID ||
      Number(refund.journalEntry && refund.journalEntry.ownerID1) !== characterID) {
    return { recovered: false, reason: "wallet-refund-not-confirmed", refundKey };
  }

  operation.exportAttemptSequence = Math.max(
    Number(operation.exportAttemptSequence) || 0,
    Number(attempt.sequence) || 1,
  );
  operation.exportAttempt = null;
  operation.status = "active";
  operation.lastError = null;
  operation.routeTaskID = null;
  record(operation, `Recovered ${expectedTax.toFixed(2)} ISK from a legacy PI export that charged tax without committing a launch; the exact debit and empty launch history were verified.`);
  return { recovered: true, amount: expectedTax, operationKey, refundKey };
}

async function reconcileLegacyPIExportReviews() {
  const summary = { checked: 0, recovered: 0, refundedISK: 0, skipped: 0 };
  const records = typeof listOperationRecords === "function" ? listOperationRecords() : listOperations();
  for (const record of records) {
    if (!record || record.kind !== "pi-collect" || record.status !== "review" ||
        !record.exportAttempt || record.exportAttempt.operationKey) continue;
    const historyText = [record.lastError,
      ...(Array.isArray(record.history) ? record.history.map((entry) => entry && entry.message) : [])]
      .filter(Boolean).join("\n");
    if (!historyText.includes("storedLaunchID is not defined")) continue;
    summary.checked += 1;
    if (runningBots.has(Number(record.characterID))) {
      summary.skipped += 1;
      continue;
    }
    const operation = getOperation(record.characterID) || record;
    const result = await reconcileLegacyPIExportAttempt(operation);
    if (!result.recovered) {
      summary.skipped += 1;
      continue;
    }
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    summary.recovered += 1;
    summary.refundedISK = Math.round((summary.refundedISK + result.amount) * 100) / 100;
    try {
      await require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(operation.characterID);
    } catch (error) {
      require("../../utils/logger").warn(`[PlayerBots] Could not wake recovered PI collection ${operation.operationID}: ${error.message}`);
    }
  }
  return summary;
}

async function advancePIExportLaunch(operation, bot, state, inventory) {
  const request = operation.exportRequest;
  const planetRuntime = require("../planet/planetRuntimeStore");
  const planetary = require("./playerBotPlanetaryRuntime");
  const itemStore = require("../inventory/itemStore");
  if (Number(state.systemID) !== Number(request.solarSystemID)) {
    // Out of the colony's system (moved, or a resumed trip): fly back first.
    require("./playerBotFeatureLog").note("pi", "back-to-colony", `${bot.characterName} from ${state.systemID} to ${request.solarSystemID}`);
    const step = Number(request.solarSystemID) > 0 ? await travelToSystem(operation, bot, Number(request.solarSystemID)) : null;
    if (step) return step;
    return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", "PI collection ship is in system " + (state.systemID || "?") +
      ", not colony system " + request.solarSystemID + ". No launch was created.");
  }

  const colony = planetRuntime.getColony(request.planetID, bot.characterID);
  let attempt = operation.exportAttempt || null;
  const currentState = planetary.currentCommandCenterContents(bot.characterID, request.planetID);
  const currentBalance = Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
  if (attempt) {
    const wallet = require("../account/walletState");
    const operationKey = String(attempt.operationKey || "");
    if (operationKey) {
      const replay = planetRuntime.getLaunchOperationReplay({
        operationID: operationKey,
        ownerID: bot.characterID,
        planetID: request.planetID,
        solarSystemID: request.solarSystemID,
        planetTypeID: Number(colony && colony.planetTypeID) || 0,
        commandPinID: request.commandPinID,
        commodities: attempt.commodities,
      });
      if (replay.status === "conflict" || replay.status === "missing-launch") {
        return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "review", `PI launch receipt for operation ${operationKey} is ${replay.status}; no second launch will be attempted.`);
      }
      if (replay.status === "replay") {
        const launch = replay.launch;
        if (launch.deleted === true) {
          const cargoHasLaunch = Object.entries(attempt.commodities || {}).every(([typeID, quantity]) =>
            inventory.countCargo(bot, Number(typeID)) -
              Number(attempt.baselineCargoUnitsByTypeID && attempt.baselineCargoUnitsByTypeID[typeID] || 0) >=
              Number(quantity),
          );
          if (!cargoHasLaunch) {
            return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "review", `PI launch ${launch.launchID} for operation ${operationKey} was already removed but its cargo is not aboard; the bot will not duplicate the export.`);
          }
          operation.launchID = null;
          operation.containerID = null;
          operation.exportAttempt = null;
          operation.stage = "to-market";
          record(operation, `Recovered PI launch ${launch.launchID} from its durable receipt; its cargo is already aboard and is going to market.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: TRAVEL_DELAY_MS };
        }

        let recoveredLaunch = launch;
        let container = Number(launch.itemID) > Number(launch.launchID)
          ? itemStore.findItemById(Number(launch.itemID))
          : null;
        if (!container && Number(launch.itemID) <= Number(launch.launchID)) {
          recoveredLaunch = require("../planet/planetMgrService").ensurePlayerbotLaunchContainer(
            launch, require("./playerBotSpaceRuntime").getActorSession(bot),
          ) || launch;
          container = Number(recoveredLaunch.itemID) > Number(recoveredLaunch.launchID)
            ? itemStore.findItemById(Number(recoveredLaunch.itemID))
            : null;
        }
        if (!container || Number(container.locationID) !== Number(request.solarSystemID)) {
          return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "review", `PI launch ${launch.launchID} for operation ${operationKey} is committed but its physical container is unavailable; no duplicate will be launched.`);
        }
        operation.launchID = Number(recoveredLaunch.launchID);
        operation.containerID = Number(recoveredLaunch.itemID);
        operation.unitsLaunched = countCommodityUnits(attempt.commodities);
        operation.taxSpent = Math.max(0, Number(attempt.expectedTax) || 0);
        operation.exportAttempt = null;
        operation.lastError = null;
        record(operation, `Recovered PI launch ${operation.launchID} from its durable operation receipt; collection will continue from container ${operation.containerID}.`);
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: TRAVEL_DELAY_MS, launched: true };
      }

      if (replay.status === "none") {
        const unchanged = currentState.commandPin && Object.keys(attempt.commodities || {}).every((typeID) =>
          Number(attempt.baselineContents && attempt.baselineContents[typeID] || 0) ===
          Number(currentState.contents[typeID] || 0),
        );
        const debit = wallet.getCharacterWalletOperationReceipt(bot.characterID, attempt.walletDebitKey);
        const refund = wallet.getCharacterWalletOperationReceipt(bot.characterID, attempt.walletRefundKey);
        const taxEntryTypeID = Number(wallet.JOURNAL_ENTRY_TYPE &&
          wallet.JOURNAL_ENTRY_TYPE.PLANETARY_EXPORT_TAX) || 97;
        const taxEntries = wallet.getCharacterWalletJournal(bot.characterID).filter((entry) =>
          Number(entry.entryTypeID) === taxEntryTypeID &&
          Number(entry.referenceID) === Number(request.planetID) &&
          Number(entry.transactionID) >= Number(attempt.startedAtMs || 0) * 1000 - 1_000_000,
        );
        const netTax = taxEntries.length
          ? taxEntries.reduce((total, entry) => total + (Number(entry.amount) || 0), 0)
          : (Number(debit && debit.result && debit.result.delta) || 0) +
            (Number(refund && refund.result && refund.result.delta) || 0);
        const paidTax = Number(attempt.expectedTax) || 0;
        if (!unchanged) {
          return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "review", `PI launch ${operationKey} has no durable launch receipt and its source stock changed; no second export will be attempted.`);
        }
        if (Math.abs(netTax) < 0.01) {
          operation.exportAttemptSequence = Math.max(
            Number(operation.exportAttemptSequence) || 0,
            Number(attempt.sequence) || 0,
          );
          operation.exportAttempt = null;
          record(operation, `PI launch ${operationKey} had no committed effect and its tax was fully refunded; preparing a fresh attempt.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          attempt = null;
        } else if (Math.abs(netTax + paidTax) < 0.01) {
          // The PI handler charged this attempt but did not commit a launch.
          // Retry the same key so the existing tax debit is not repeated.
        } else {
          return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "review", `PI launch ${operationKey} has no commit receipt and wallet tax delta ${netTax.toFixed(2)} ISK cannot be reconciled; no second export will be attempted.`);
        }
      }
    }

    if (operation.exportAttempt) attempt = operation.exportAttempt;
  }

  if (attempt && !attempt.operationKey) {
    const launch = planetRuntime.listLaunchesForCharacter(bot.characterID)
      .filter((entry) => Number(entry.planetID) === Number(request.planetID) &&
        Date.parse(entry.createdAt || "") >= Number(attempt.startedAtMs || 0) - 1000)
      .sort((left, right) => Date.parse(right.createdAt || "") - Date.parse(left.createdAt || ""))[0] || null;
    const container = launch && Number(launch.itemID) > Number(launch.launchID)
      ? itemStore.findItemById(Number(launch.itemID))
      : null;
    if (container && Number(container.locationID) === Number(request.solarSystemID)) {
      operation.launchID = Number(launch.launchID);
      operation.containerID = Number(launch.itemID);
      operation.unitsLaunched = countCommodityUnits(attempt.commodities);
      operation.taxSpent = Math.max(0, Number(attempt.baselineBalance) - currentBalance);
      operation.exportAttempt = null;
      operation.lastError = null;
      record(operation, "Recovered PI launch " + operation.launchID +
        "; this operation will collect container " + operation.containerID + ".");
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: TRAVEL_DELAY_MS, launched: true };
    }
    const unchanged = currentState.commandPin &&
      Object.keys(attempt.commodities || {}).every((typeID) =>
        Number(attempt.baselineContents && attempt.baselineContents[typeID] || 0) ===
        Number(currentState.contents[typeID] || 0),
      ) && Math.abs(Number(attempt.baselineBalance) - currentBalance) < 0.01;
    if (!unchanged) {
      return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "review", "PI launch result for planet " + request.planetID +
        " is ambiguous; no second launch will be attempted and the bot will not be assigned away.");
    }
    operation.exportAttempt = null;
    attempt = null;
  }

  const commandPin = (Array.isArray(colony && colony.pins) ? colony.pins : []).find((pin) =>
    require("../planet/planetStaticData").getPinEntityType(pin && pin.typeID) === "command",
  );
  const policyResult = planetary.getAutoExportPolicy(bot.characterName, request.planetID);
  if (!commandPin || !policyResult.success || !policyResult.policy ||
      Number(policyResult.policy.version) !== Number(request.policyVersion)) {
    return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, "PI export on planet " + request.planetID +
      " was disabled or changed before launch; no container was created.");
  }
  if (Number(commandPin.pinID) !== Number(request.commandPinID)) {
    return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, "PI Command Center changed on planet " + request.planetID +
      "; no container was created.");
  }
  const stock = Object.fromEntries(Object.keys(request.commodities || {}).map((typeID) =>
    [typeID, Number(currentState.contents[typeID]) || 0],
  ));
  const hasStock = Object.entries(request.commodities || {}).every(([typeID, quantity]) =>
    Number(stock[typeID]) >= Number(quantity),
  );
  if (!currentState.commandPin || !hasStock) {
    return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, "PI export stock on planet " + request.planetID +
      " changed before launch; no container was created.");
  }
  const preview = planetRuntime.previewLaunchCommodities({
    planetID: request.planetID,
    ownerID: bot.characterID,
    solarSystemID: request.solarSystemID,
    planetTypeID: Number(colony.planetTypeID) || 0,
    commandPinID: request.commandPinID,
    commodities: request.commodities,
  });
  if (!preview.success) {
    return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, "PI export preflight on planet " + request.planetID +
      " was rejected (" + preview.errorMsg + "); no container was created.");
  }
  const commodities = preview.commoditiesToLaunch || request.commodities;
  const volume = Object.entries(commodities).reduce((total, [typeID, quantity]) =>
    total + inventory.getUnitVolume({ typeID: Number(typeID) }) * Number(quantity), 0,
  );
  const freeCargo = inventory.getCargoBayFree(bot);
  if (!(volume > 0) || volume > freeCargo + 1e-6) {
    return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", "PI container not launched: the ship needs " +
      volume.toFixed(2) + " m³ of free cargo but has " + freeCargo.toFixed(2) + " m³.");
  }
  const planetCosts = require("../planet/planetCostCalculator");
  const tax = planetCosts.calculateExportTax(
    Number(preview.commandPin && preview.commandPin.typeID), commodities, planetCosts.DEFAULT_TAX_RATE,
  );
  const balance = Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
  if (tax > Number(request.maxTaxPerCycle) + 0.0001 || balance + 0.0001 < tax) {
    return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", "PI container not launched: export tax " +
      Number(tax).toFixed(2) + " ISK exceeds the current policy or wallet limit.");
  }

  operation.exportRequest.commodities = commodities;
  const attemptNumber = attempt
    ? Math.max(1, Number(attempt.sequence) || 1)
    : Math.max(0, Number(operation.exportAttemptSequence) || 0) + 1;
  const operationKey = attempt && attempt.operationKey
    ? String(attempt.operationKey)
    : `${operation.operationID}:pi-export:${attemptNumber}`;
  const walletDebitKey = attempt && attempt.walletDebitKey
    ? String(attempt.walletDebitKey)
    : `playerbot:pi-export:${bot.characterID}:${operationKey}`;
  const walletRefundKey = attempt && attempt.walletRefundKey
    ? String(attempt.walletRefundKey)
    : `${walletDebitKey}:refund`;
  operation.exportAttemptSequence = Math.max(Number(operation.exportAttemptSequence) || 0, attemptNumber);
  operation.exportAttempt = attempt || {
    operationKey,
    sequence: attemptNumber,
    walletDebitKey,
    walletRefundKey,
    startedAtMs: Date.now(),
    baselineContents: currentState.contents,
    baselineBalance: balance,
    baselineCargoUnitsByTypeID: Object.fromEntries(Object.keys(commodities).map((typeID) =>
      [typeID, inventory.countCargo(bot, Number(typeID))],
    )),
    commodities,
    expectedTax: Number(tax) || 0,
  };
  record(operation, "Launching " + countCommodityUnits(commodities) +
    " PI units from planet " + request.planetID + " after confirming " + volume.toFixed(2) + " m³ of free cargo.");
  await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  try {
    await planetary.invokeNormalPlanetLaunch(
      bot, request.planetID, request.commandPinID, commodities, operationKey,
    );
  } catch (error) {
    return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", "PI launch attempt will be reconciled before any retry: " +
      String(error && error.message || error).slice(0, 180) + ".");
  }
  return { delayMs: TRAVEL_DELAY_MS, launched: false };
}

// PI launch container out of sight: the pilot stays docked for the trip and
// the container's goods are moved into its cargo; the empty container is
// removed as on a live collection.
async function simulatePiCollect(operation, bot, inventory) {
  const containerID = Number(operation.containerID) || 0;
  if (!containerID) return null;
  const character = getCharacterRecord(bot.characterID) || {};
  if (!Number(character.stationID || character.structureID)) return null;
  const itemStore = require("../inventory/itemStore");
  const container = itemStore.findItemById(containerID);
  const systemID = Number(container && container.locationID) || 0;
  if (!container || systemID !== Number(character.solarSystemID)) return null;
  let simulate = false;
  try { simulate = require("./playerBotFidelityRuntime").shouldSimulate(systemID, { characterID: bot.characterID }); } catch (_) { simulate = false; }
  if (!simulate) {
    if (operation.simCollect) { delete operation.simCollect; await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation); }
    return null;
  }
  const sim = require("./playerBotSimJobRuntime");
  const now = Date.now();
  if (!operation.simCollect) {
    const trip = sim.plan("pi-collect", systemID);
    operation.simCollect = { startedAt: now, endsAt: now + trip.durationMs, lost: trip.lost, durationMs: trip.durationMs };
    record(operation, `Out of sight: collecting PI container ${containerID} on paper (${Math.round(trip.durationMs / 60_000)} min).`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: Math.min(trip.durationMs, 60_000) };
  }
  if (now < Number(operation.simCollect.endsAt)) return { delayMs: Math.min(Number(operation.simCollect.endsAt) - now, 60_000) };
  const trip = operation.simCollect;
  delete operation.simCollect;
  sim.noteSimulated("pi-collect", systemID, { durationMs: trip.durationMs, lost: trip.lost });
  if (trip.lost) {
    await sim.paperLoss(bot, { systemID, reason: "PI collection" });
    record(operation, "Lost the ship on the way to the PI container (simulated); the corporation's replacement is in the hangar. Trying again.");
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  const shipID = Number(character.shipID) || 0;
  let moved = 0;
  for (const stack of itemStore.listContainerItems(null, containerID)) {
    const volume = inventory.getUnitVolume(stack);
    const free = inventory.getCargoBayFree(bot);
    const units = Math.max(0, Number(stack.stacksize ?? stack.quantity) || 0);
    const quantity = Math.min(units, volume > 0 ? Math.floor((free + 1e-9) / volume) : units);
    if (quantity <= 0) break;
    const result = itemStore.moveItemToLocation(Number(stack.itemID), shipID, inventory.FLAG_CARGO, quantity);
    if (result && result.success === false) break;
    moved += quantity;
  }
  operation.unitsCollected = (Number(operation.unitsCollected) || 0) + moved;
  if (itemStore.listContainerItems(null, containerID).length) {
    operation.collectAgain = true;
    operation.stage = "to-market";
    record(operation, `Collected ${moved} PI units (simulated); more remain and the pilot returns for them after selling.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  let removed = null;
  try {
    removed = require("../../space/runtime").destroyDynamicInventoryEntity(systemID, containerID, {
      actor: Number(bot.characterID), idempotencyKey: `playerbot-pi-collection:${operation.launchID}:${containerID}`,
    });
  } catch (error) { removed = { success: false, errorMsg: error.message }; }
  if (!removed || removed.success === false) {
    try { itemStore.removeInventoryItem(containerID); } catch (_) { /* cleared on a live visit */ }
  }
  require("../planet/planetRuntimeStore").deleteLaunch(Number(operation.launchID), Number(bot.characterID));
  operation.containerID = null;
  operation.launchID = null;
  operation.exportAttempt = null;
  operation.collectAgain = false;
  operation.stage = "to-market";
  record(operation, `Collected all PI cargo (${moved} units, simulated) and removed the empty launch container.`);
  await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  return { delayMs: STEP_DELAY_MS };
}

async function advancePlanetaryCollection(operation, bot) {
  if (operation.stage === "corp-deposit") return require("./playerBotCorpDepositRuntime").advance(operation, bot, corpDepositKit());
  const inventory = getInventory();
  const space = getSpace();
  if (operation.stage === "to-source") {
    const step = await travelToStation(operation, bot, operation.sourceStationID);
    if (step) return step;
    operation.stage = "collect";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (operation.stage === "return-to-source") {
    const step = await travelToStation(operation, bot, operation.sourceStationID);
    if (step) return step;
    operation.stage = "collect";
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: STEP_DELAY_MS };
  }
  if (operation.stage === "collect") {
    const simulated = await simulatePiCollect(operation, bot, inventory);
    if (simulated) return simulated;
    const state = space.getSpaceState(bot);
    if (state.docked) {
      if (!operation.collectStartedAt) operation.collectStartedAt = Date.now();
      const result = space.undock(bot, { allowOverCapacityDeparture: true });
      if (!result.success) return result.capacityQueued
        ? { delayMs: TRAVEL_DELAY_MS, capacityQueued: true, capacityReason: result.message }
        : await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", result.message);
      return { delayMs: TRAVEL_DELAY_MS };
    }
    if (!state.inSpace || state.busy) return { delayMs: TRAVEL_DELAY_MS };
    if (operation.exportRequest && !operation.containerID) {
      return advancePIExportLaunch(operation, bot, state, inventory);
    }
    const hasPlanetaryCargo = () => inventory.listCargo(bot).some((item) =>
      require("../planet/planetStaticData").isPlanetaryCommodity(Number(item.typeID)));
    let distance = state.distanceTo(operation.containerID);
    if (distance === null) {
      const itemStore = require("../inventory/itemStore");
      const container = itemStore.findItemById(Number(operation.containerID));
      const contents = itemStore.listContainerItems(null, Number(operation.containerID));
      if (container && contents.length > 0) {
        if (Number(container.locationID) !== Number(state.systemID)) {
          const station = (worldData.getStationsForSystem(Number(container.locationID)) || [])[0];
          if (!station) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `PI container ${operation.containerID} still has cargo in system ${container.locationID}, which has no station for a safe collection route.`);
          clearRouteTask(operation);
          operation.sourceStationID = Number(station.stationID);
          operation.stage = "return-to-source";
          record(operation, `PI container ${operation.containerID} is in system ${container.locationID}; routing back to collect it.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: TRAVEL_DELAY_MS };
        }
        const spawned = require("../../space/runtime").spawnDynamicInventoryEntity(Number(state.systemID), Number(operation.containerID));
        if (!spawned || !spawned.success) {
          return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `PI container ${operation.containerID} still has cargo but could not be restored in space: ${(spawned && spawned.errorMsg) || "UNKNOWN"}.`);
        }
        return { delayMs: TRAVEL_DELAY_MS };
      }
      if (!container && !hasPlanetaryCargo()) {
        if (Number(operation.launchID) > 0) {
          require("../planet/planetRuntimeStore").deleteLaunch(
            Number(operation.launchID), Number(bot.characterID),
          );
        }
        operation.containerID = null;
        operation.launchID = null;
        operation.stage = "to-market";
        record(operation, "The PI launch container no longer exists and the ship has no PI cargo; cleared the stale launch record.");
        await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
        return { delayMs: STEP_DELAY_MS };
      }
      if (container && contents.length === 0) {
        if (Number(container.locationID) !== Number(state.systemID)) {
          const station = (worldData.getStationsForSystem(Number(container.locationID)) || [])[0];
          if (!station) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `Empty PI container ${operation.containerID} remains in system ${container.locationID}, which has no station for a safe cleanup route.`);
          clearRouteTask(operation);
          operation.sourceStationID = Number(station.stationID);
          operation.stage = "return-to-source";
          record(operation, `Empty PI container ${operation.containerID} is in system ${container.locationID}; routing back to remove it.`);
          await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
          return { delayMs: TRAVEL_DELAY_MS };
        }
        const runtime = require("../../space/runtime");
        const spawned = runtime.spawnDynamicInventoryEntity(Number(state.systemID), Number(operation.containerID));
        if (!spawned || !spawned.success) {
          return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", `Empty PI container ${operation.containerID} could not be restored for cleanup: ${(spawned && spawned.errorMsg) || "UNKNOWN"}.`);
        }
        return { delayMs: TRAVEL_DELAY_MS };
      }
      operation.stage = "to-market";
      operation.collectAgain = false;
      record(operation, "The container is no longer available; taking the existing PI cargo to market.");
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    if (distance > DOCK_WARP_RANGE_METERS) {
      const result = space.warp(bot, operation.containerID);
      if (!result.success) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", result.message);
      return { delayMs: TRAVEL_DELAY_MS };
    }
    if (distance > 2000) {
      const result = space.approach(bot, operation.containerID);
      if (!result.success) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", result.message);
      return { delayMs: TRAVEL_DELAY_MS };
    }
    const loaded = inventory.loadFromContainer(bot, operation.containerID);
    if (!loaded.moved && loaded.remaining > 0 && !hasPlanetaryCargo()) {
      return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", "Could not load the PI container; check cargo capacity and access.");
    }
    operation.unitsCollected = (Number(operation.unitsCollected) || 0) + Number(loaded.moved || 0);
    if (loaded.remaining > 0) {
      operation.collectAgain = true;
      operation.stage = "to-market";
      record(operation, "Collected " + loaded.moved + " PI units; " + loaded.remaining +
        " stack(s) remain. The bot will unload and return to this same container before ending the operation.");
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: STEP_DELAY_MS };
    }
    const destroyed = require("../../space/runtime").destroyDynamicInventoryEntity(
      Number(state.systemID), Number(operation.containerID), {
        actor: Number(bot.characterID),
        idempotencyKey: "playerbot-pi-collection:" + operation.launchID + ":" + operation.containerID,
      },
    );
    if (!destroyed || !destroyed.success) {
      return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "holding", "Collected PI but could not remove empty space container " +
        operation.containerID + ": " + (destroyed && destroyed.errorMsg || "UNKNOWN") + ".");
    }
    require("../planet/planetRuntimeStore").deleteLaunch(Number(operation.launchID), Number(bot.characterID));
    if (operation.collectStartedAt) {
      try { require("./playerBotSimJobRuntime").observeLive("pi-collect", Number(state.systemID), { seconds: (Date.now() - Number(operation.collectStartedAt)) / 1000 }); } catch (_) { /* learning only */ }
      delete operation.collectStartedAt;
    }
    operation.containerID = null;
    operation.launchID = null;
    operation.exportAttempt = null;
    operation.collectAgain = false;
    operation.stage = "to-market";
    record(operation, "Collected all PI cargo and removed its empty launch container; " +
      loaded.moved + " units are going to market.");
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  return advanceSell(operation, bot);
}

async function advanceRelocation(operation, bot) {
  const destID = normalizePositiveInteger(operation && operation.destinationStationID);
  if (destID >= 1_000_000_000) {
    const char = getCharacterRecord(bot && bot.characterID) || {};
    const shipTypeID = normalizePositiveInteger(char.shipTypeID || (bot && bot.shipTypeID));
    if (shipTypeID && !canShipDockAtStationID(destID, shipTypeID, bot)) {
      return await rerouteUndockableStation(operation, bot, destID, "SHIP_TOO_LARGE_FOR_STRUCTURE");
    }
  }
  const step = await travelToStation(operation, bot, Number(operation.destinationStationID));
  if (step) return step;
  return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, operation.returningHome
    ? "Home: docked at corporation headquarters " + operation.destinationStationID + "."
    : "Relocation complete: arrived at station " + operation.destinationStationID +
      " in system " + stationSystemID(operation.destinationStationID) +
      " to spread autonomous work across systems.");
}

async function advanceFleetFollow(operation, bot, dependencies = {}) {
  const fleetRuntime = dependencies.fleetRuntime || require("../fleets/fleetRuntime");
  const sessionRegistry = dependencies.sessionRegistry || require("../chat/sessionRegistry");
  const playerBots = dependencies.playerBots || getPlayerBots();
  const space = dependencies.space || getSpace();
  const mapData = dependencies.worldData || worldData;
  const readCharacter = dependencies.getCharacterRecord || getCharacterRecord;
  const save = dependencies.save || (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation);
  const recordAction = dependencies.record || record;
  const complete = dependencies.finish || (typeof finishDurable === "function" ? finishDurable : finish);
  const routeToSystem = dependencies.travelToSystem || travelToSystem;
  const routeToStation = dependencies.travelToStation || travelToStation;
  const clearRoute = dependencies.clearRouteTask || clearRouteTask;
  const pauseMs = 15_000;
  const positive = normalizePositiveInteger;
  const finishFollow = (message) => {
    if (operation && operation.routeTaskID) clearRoute(operation);
    return complete(operation, message);
  };
  const botID = positive(bot && bot.characterID);
  const targetID = positive(operation && operation.followTargetCharacterID);
  const fleetID = positive(operation && operation.fleetID);
  if (!botID || !targetID || !fleetID) {
    return await finishFollow("Fleet follow stopped because its target or fleet record is missing.");
  }

  const botFleet = fleetRuntime.getMemberFleetForCharacter(botID);
  const targetFleet = fleetRuntime.getMemberFleetForCharacter(targetID);
  if (!botFleet || !targetFleet || Number(botFleet.fleetID) !== fleetID ||
      Number(targetFleet.fleetID) !== fleetID || !botFleet.members.has(targetID)) {
    return await finishFollow("Fleet follow ended because the pilot and target are no longer together in the commanded fleet.");
  }

  // Check fleet members against the roster index instead of rebuilding the
  // whole roster on every follow step.
  const isBot = typeof playerBots.hasBotProfile === "function"
    ? (id) => playerBots.hasBotProfile(id)
    : ((ids) => (id) => ids.has(id))(new Set(playerBots.listBots()
      .map((entry) => positive(entry && entry.characterID)).filter(Boolean)));
  if (![...botFleet.members.keys()].some((memberID) => !isBot(positive(memberID)))) {
    return await finishFollow("Fleet follow ended because no human pilot remains in the fleet.");
  }

  const targetSession = sessionRegistry.findSessionByCharacterID(targetID);
  if (!targetSession) return { delayMs: 30_000 };
  const targetCharacter = readCharacter(targetID) || {};
  const targetSystemID = positive(targetSession.solarsystemid2 || targetSession.solarsystemid ||
    targetSession.solarSystemID || targetCharacter.solarSystemID);
  if (!targetSystemID || !mapData.getSolarSystemByID(targetSystemID)) return { delayMs: pauseMs };

  const botCharacter = readCharacter(botID) || {};
  const botSession = space.getActorSession ? space.getActorSession(bot) : null;
  const botSystemID = positive(botCharacter.solarSystemID || botCharacter.solarsystemid ||
    botSession && (botSession.solarsystemid || botSession.solarSystemID));
  if (botSystemID !== targetSystemID) {
    const destinationChanged = positive(operation.routeDestinationSystemID) !== targetSystemID;
    if (destinationChanged && operation.routeTaskID) {
      clearRouteTask(operation);
      operation.routeTaskID = null;
      recordAction(operation, `The fleet target moved to system ${targetSystemID}; replacing the previous follow route.`);
    }
    if (destinationChanged) {
      operation.routeDestinationSystemID = targetSystemID;
      await save(operation);
    }
    const step = await routeToSystem(operation, bot, targetSystemID);
    return step || { delayMs: pauseMs };
  }

  const targetStationID = positive(targetSession.stationID || targetSession.stationid ||
    targetSession.structureID || targetSession.structureid || targetCharacter.stationID ||
    targetCharacter.structureID);
  if (targetStationID) {
    const step = await routeToStation(operation, bot, targetStationID);
    return step || { delayMs: pauseMs };
  }

  const targetShipID = positive(targetSession.shipID || targetSession.shipid || targetCharacter.shipID);
  if (!targetShipID) return { delayMs: pauseMs };
  const state = space.getSpaceState(bot);
  if (!state.inSpace) {
    const undocked = space.undock(bot, { allowOverCapacityDeparture: true });
    if (!undocked.success) return { delayMs: undocked.capacityQueued ? pauseMs : 30_000 };
    recordAction(operation, `Undocked to follow fleet member ${targetID} in system ${targetSystemID}.`);
    await save(operation);
    return { delayMs: pauseMs };
  }
  if (state.busy) return { delayMs: pauseMs };

  const actor = space.getActorSpace(bot);
  const targetEntity = actor && actor.scene && actor.scene.getEntityByID(targetShipID);
  if (!targetEntity) return { delayMs: pauseMs };
  const range = operation.followMode === "escort" ? 2_500 : 5_000;
  const currentTargetID = positive(actor.entity && actor.entity.followTargetID);
  const currentRange = Math.max(0, Number(actor.entity && actor.entity.followRange) || 0);
  const distance = state.distanceTo(targetShipID);
  if (!Number.isFinite(distance)) return { delayMs: pauseMs };
  // Keep re-evaluating long-range separation. A local Follow command does not
  // make a ship enter warp when its target warps elsewhere in the same system.
  // The busy check above prevents reissuing warp while this ship is in warp.
  if (distance <= 150_000 && currentTargetID === targetShipID &&
      Math.abs(currentRange - range) < 1) {
    return { delayMs: pauseMs };
  }
  const command = distance > 150_000
    ? space.warp(bot, targetShipID)
    : space.approach(bot, targetShipID, range);
  if (!command || command.success !== true) {
    const reason = String(command && command.message || "Movement authority refused the fleet follow command.");
    if (operation.lastFollowError !== reason) {
      operation.lastFollowError = reason;
      recordAction(operation, reason);
      await save(operation);
    }
    return { delayMs: pauseMs };
  }
  delete operation.lastFollowError;
  operation.lastFollowTargetShipID = targetShipID;
  operation.lastFollowCommandAtMs = Date.now();
  recordAction(operation, distance > 150_000
    ? `Warping to fleet member ${targetID}'s ship ${targetShipID} in system ${targetSystemID}.`
    : `Following fleet member ${targetID}'s ship ${targetShipID} at ${range} m in system ${targetSystemID}.`);
  await save(operation);
  return { delayMs: pauseMs };
}

const HANDLERS = {
  "threat-retreat": advanceThreatRetreat,
  relocate: advanceRelocation,
  "fleet-attack": (operation, bot) => require("./playerBotFleetAttackRuntime").advance(operation, bot, {
    fleetRuntime: require("../fleets/fleetRuntime"),
    playerBots: getPlayerBots(),
    sessionRegistry: require("../chat/sessionRegistry"),
    space: getSpace(),
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    record,
    save: saveOperation,
    finish,
  }),
  "fleet-follow": (operation, bot) => advanceFleetFollow(operation, bot, {
    fleetRuntime: require("../fleets/fleetRuntime"),
    sessionRegistry: require("../chat/sessionRegistry"),
    playerBots: getPlayerBots(),
    space: getSpace(),
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    record,
    save: saveOperationDurable,
    block: blockDurable,
    finish: finishDurable,
  }),
  "fleet-duty": (operation, bot) => require("./playerBotFleetCommandRuntime").advanceFleetDuty(operation, bot, {
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    clearRouteTask: (current) => clearRouteTask(current, { flush: false }),
    record,
    save: saveOperation,
    saveDurable: saveOperationDurable,
    finish,
    finishDurable,
  }),
  "pi-collect": advancePlanetaryCollection,
  colony: (operation, bot) => require("./playerBotColonyRuntime").advanceColony(operation, bot, COLONY_KIT),
  fulfill: advanceFulfill,
  "industry-chain": (operation, bot) => require("./playerBotIndustryChainRuntime").advance(operation, bot, {
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    record,
    save: (op) => (typeof saveOperationDurable === "function" ? void saveOperationDurable(op).catch(() => {}) : saveOperation(op)),
    saveDurable: saveOperationDurable,
    block: (op, st, rsn) => (typeof blockDurable === "function" ? blockDurable(op, st, rsn) : block(op, st, rsn)),
    finish: (op, rsn) => (typeof finishDurable === "function" ? finishDurable(op, rsn) : finish(op, rsn)),
  }),
  capital: (operation, bot) => require("./playerBotCapitalRuntime").advanceCapital(operation, bot, {
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    record,
    save: (op) => (typeof saveOperationDurable === "function" ? void saveOperationDurable(op).catch(() => {}) : saveOperation(op)),
    saveDurable: saveOperationDurable,
    finish: (op, rsn) => (typeof finishDurable === "function" ? finishDurable(op, rsn) : finish(op, rsn)),
  }),
  salvage: (operation, bot) => require("./playerBotSalvageRuntime").advanceSalvage(operation, bot, {
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    record,
    save: (op) => (typeof saveOperationDurable === "function" ? void saveOperationDurable(op).catch(() => {}) : saveOperation(op)),
    finish: (op, rsn) => (typeof finishDurable === "function" ? finishDurable(op, rsn) : finish(op, rsn)),
  }),
  cyno: (operation, bot) => require("./playerBotCapitalRuntime").advanceCyno(operation, bot, {
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    record,
    save: (op) => (typeof saveOperationDurable === "function" ? void saveOperationDurable(op).catch(() => {}) : saveOperation(op)),
    saveDurable: saveOperationDurable,
    finish: (op, rsn) => (typeof finishDurable === "function" ? finishDurable(op, rsn) : finish(op, rsn)),
  }),
  gang: (operation, bot) => require("./playerBotGangRuntime").advance(operation, bot, {
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    record,
    save: (op) => (typeof saveOperationDurable === "function" ? void saveOperationDurable(op).catch(() => {}) : saveOperation(op)),
    saveDurable: saveOperationDurable,
    finish: (op, rsn) => (typeof finishDurable === "function" ? finishDurable(op, rsn) : finish(op, rsn)),
  }),
  hunt: (operation, bot) => require("./playerBotFightBackRuntime").advanceHunt(operation, bot, {
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    record,
    save: (op) => (typeof saveOperationDurable === "function" ? void saveOperationDurable(op).catch(() => {}) : saveOperation(op)),
    saveDurable: saveOperationDurable,
    finish: (op, rsn) => (typeof finishDurable === "function" ? finishDurable(op, rsn) : finish(op, rsn)),
  }),
  gather: (operation, bot) => require("./playerBotGatheringRuntime").advance(operation, bot, {
    space: getSpace(),
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    record,
    save: (op) => (typeof saveOperationDurable === "function" ? void saveOperationDurable(op).catch(() => {}) : saveOperation(op)),
    saveDurable: saveOperationDurable,
    block: (op, st, rsn) => (typeof blockDurable === "function" ? blockDurable(op, st, rsn) : block(op, st, rsn)),
    finish: (op, rsn) => (typeof finishDurable === "function" ? finishDurable(op, rsn) : finish(op, rsn)),
  }),
  explore: (operation, bot) => require("./playerBotExplorationRuntime").advance(operation, bot, {
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    record,
    save: (op) => (typeof saveOperationDurable === "function" ? void saveOperationDurable(op).catch(() => {}) : saveOperation(op)),
    saveDurable: saveOperationDurable,
    block: (op, st, rsn) => (typeof blockDurable === "function" ? blockDurable(op, st, rsn) : block(op, st, rsn)),
    finish: (op, rsn) => (typeof finishDurable === "function" ? finishDurable(op, rsn) : finish(op, rsn)),
    // The haul (datacores, decryptors, relic salvage) is not in the mining
    // sale's categories, so the sale is told which types to take.
    sellLoot: async (current, actor, stationID, typeIDs) => {
      const sale = await sellMiningOutput(current, actor, stationID, { typeIDs });
      if (sale.pending && sale.changed) await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(current);
      return { pending: sale.pending, proceeds: Number(current.proceeds) || 0, unitsSold: Number(current.unitsSold) || 0 };
    },
  }),
  "trade-run": (operation, bot) => require("./playerBotTradeRunRuntime").advance(operation, bot, {
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    record,
    save: (op) => (typeof saveOperationDurable === "function" ? void saveOperationDurable(op).catch(() => {}) : saveOperation(op)),
    saveDurable: saveOperationDurable,
    block: (op, st, rsn) => (typeof blockDurable === "function" ? blockDurable(op, st, rsn) : block(op, st, rsn)),
    finish: (op, rsn) => (typeof finishDurable === "function" ? finishDurable(op, rsn) : finish(op, rsn)),
  }),
  sell: advanceSell,
  haul: advanceHaul,
  mine: advanceMining,
  "agent-mission": (operation, bot) => {
    const missions = require("./playerBotAgentMissionRuntime");
    return missions.advance(operation, bot, {
      native: require("../agent/agentMissionRuntime"),
      agents: require("../agent/agentAuthority"),
      missionState: require("../agent/missionRuntimeState"),
      settlements: require("../agent/missionRewardSettlementState"),
      wallet: require("../account/walletState"),
      drone: require("../drone/droneRuntime"),
      combat: require("./playerBotCombatRuntime"),
      space: getSpace(), inventory: getInventory(), world: worldData,
      ownsSession: (id, session) => require("../chat/sessionRegistry").findSessionByCharacterID(id) === session,
      warpMission: missions.warpMission,
      payCorpShare: require("./playerBotCorpEconomyRuntime").payCorpShare,
      travelToStation, travelToSystem, getMiningModules, record,
      save: saveOperation, saveDurable: saveOperationDurable,
      block, blockDurable,
      finish, finishDurable,
    });
  },
  upgrade: advanceUpgrade,
  fit: advanceUpgrade,
  combat: (operation, bot) => require("./playerBotCombatRuntime").advanceCombat(operation, bot, {
    space: getSpace(),
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    travelToSystem: (current, actor, systemID, customStore) => travelToSystem(current, actor, systemID, customStore),
    maybeBeginRegionalSaleRoute,
    sellMiningOutput,
    record,
    save: saveOperation,
    saveDurable: saveOperationDurable,
    saveNoFlush: (entity) => prepareSaveOperation(entity, { flush: false }),
    blockNoFlush: (entity, status, reason) => {
      prepareBlockOperation(entity, status, reason);
      const saved = prepareSaveOperation(entity, { flush: false });
      return {
        result: { done: status !== "holding", delayMs: WAIT_DELAY_MS },
        historyDirty: Boolean(saved && saved.historyDirty),
      };
    },
    finishNoFlush: (entity, message) => {
      prepareFinishOperation(entity, message);
      const saved = prepareSaveOperation(entity, { flush: false });
      return {
        result: { done: true },
        historyDirty: Boolean(saved && saved.historyDirty),
      };
    },
    flushDurable: flushPreparedOperationDurable,
    block,
    blockDurable,
    finish,
    finishDurable,
    startCombatReplenishment: (current, actor) => startCombatReplenishment(current, actor),
  }),
  sovereignty: (operation, bot) => require("./playerBotSovereigntyRuntime").advanceSovereignty(operation, bot, {
    space: getSpace(),
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    record,
    save: saveOperation,
    block,
    finish,
  }),
  "alliance-courier": (operation, bot) => require("./playerBotAllianceLogisticsRuntime").advance(operation, bot, {
    space: getSpace(),
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    record,
    save: saveOperation,
    block,
    finish,
  }),
  "alliance-founding": (operation, bot) => require("./playerBotAllianceRuntime").advance(operation, bot, {
    record,
    save: saveOperation,
    block,
    finish,
  }),
  "structure-procurement": (operation, bot) => require("./playerBotStructureRuntime").advanceProcurement(operation, bot, {
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    buyMarketUnits: (current, actor, typeID, quantity, stationID) => buyUnits(current, actor, typeID, quantity, stationID),
    record,
    save: saveOperation,
    block,
    finish,
  }),
  "structure-core-install": (operation, bot) => require("./playerBotStructureRuntime").advanceCoreInstall(operation, bot, {
    space: getSpace(),
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    buyMarketUnits: (current, actor, typeID, quantity, stationID) => buyUnits(current, actor, typeID, quantity, stationID),
    boardShip: (actor, hullItem) => boardShip(actor, hullItem),
    record,
    save: saveOperation,
    block,
    finish,
  }),
  "structure-service-provision": (operation, bot) => require("./playerBotStructureRuntime").advanceStructureServiceProvision(operation, bot, {
    space: getSpace(),
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    record,
    save: saveOperation,
    block,
    finish,
  }),
  // A far-off corporation's market at its headquarters station
  // (playerBotCorpMarketRuntime).
  "corp-market": (operation, bot) => require("./playerBotCorpMarketRuntime").advance(operation, bot, {
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    buyMarketUnits: (current, actor, typeID, quantity, stationID) => buyUnits(current, actor, typeID, quantity, stationID),
    record,
    save: saveOperation,
    block,
    finish,
  }),
  // Sovereignty Hubs for claimed systems (playerBotSovHubRuntime).
  "sov-hub": (operation, bot) => require("./playerBotSovHubRuntime").advanceSupply(operation, bot, {
    space: getSpace(),
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    buyMarketUnits: (current, actor, typeID, quantity, stationID) => buyUnits(current, actor, typeID, quantity, stationID),
    record,
    save: saveOperation,
    block,
    finish,
  }),
  "sov-hub-delivery": (operation, bot) => require("./playerBotSovHubRuntime").advanceDelivery(operation, bot, {
    space: getSpace(),
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    record,
    save: saveOperation,
    block,
    finish,
  }),
  "structure-deployment": (operation, bot) => require("./playerBotStructureRuntime").advance(operation, bot, {
    space: getSpace(),
    inventory: getInventory(),
    travelToStation: (current, actor, stationID) => travelToStation(current, actor, stationID),
    travelToSystem: (current, actor, systemID) => travelToSystem(current, actor, systemID),
    record,
    save: saveOperation,
    block,
    finish,
  }),
};

function canRunIndependentWorkAlongsideIndustryReview(cycle, requested) {
  return requested === true && Boolean(cycle) &&
    ["review", "blocked"].includes(String(cycle.status || "").toLowerCase()) &&
    !cycle.pending && !Number(cycle.jobID);
}

function assertCanStart(bot, options = {}) {
  if (!bot) return "Playerbot not found.";
  if (interruptions.hasPending(bot.characterID) || interruptions.isBusy(bot.characterID) ||
      require("./playerBotLocalDefenseAdapter").hasLease(bot.characterID))
    return "The pilot is completing a step or emergency handoff.";
  const current = getOperation(bot.characterID);
  // A blocked refill no longer advances. Keep its resume data and cooldown,
  // but let the pilot take other work once all purchases are resolved.
  if (current && current.kind === "upgrade" && current.resumeCombat &&
      !["stopped", "completed"].includes(current.status) &&
      (current.status !== "blocked" || current.pendingBuyOrder)) {
    return `${bot.characterName} is replenishing its combat fit to resume ${current.resumeCombat.siteLabel || "the active anomaly"}; resolve or stop that operation first.`;
  }
  if (current && (["active", "holding", "review"].includes(current.status) || current.pending ||
      current.loadSheddingPaused === true)) {
    return `${bot.characterName} already has operation ${current.operationID} (${current.kind}/${current.stage}, ${current.status}). Resolve or stop it first.`;
  }
  const cycle = require("./playerBotIndustryCycleRuntime").getCycle(bot.characterID);
  const independentReviewWork = canRunIndependentWorkAlongsideIndustryReview(
    cycle,
    options.allowIndependentIndustryReview === true,
  );
  if (cycle && (["active", "holding"].includes(cycle.status) || cycle.pending ||
      cycle.status === "review" && !independentReviewWork)) {
    return `${bot.characterName} is in industry cycle ${cycle.cycleID}; stop it first.`;
  }
  return null;
}

// Corporation deposit (see playerBotCorpDepositRuntime.js): marks mining and PI jobs of
// deposit-enabled corporations, and supplies the helpers the deposit stage needs.
function corpDepositDecorate(operation, bot) {
  try {
    require("./playerBotCorpDepositRuntime").decorateOperation(operation, bot);
  } catch (error) {
    require("../../utils/logger").warn(`[PlayerBots] Corporation deposit setup skipped: ${error.message}`);
  }
}

function corpDepositKit() {
  return {
    inventory: getInventory(),
    record,
    save: saveOperation,
    saveDurable: saveOperationDurable,
    finish,
    finishDurable,
    block,
    blockDurable,
    travelToStation: (operation, bot, stationID) => travelToStation(operation, bot, stationID),
    getCharacterRecord,
    STEP_DELAY_MS,
  };
}

function baseOperation(kind, bot, fields) {
  const character = getCharacterRecord(bot.characterID) || {};
  return {
    operationID: `OP${bot.characterID}-${Date.now()}`,
    kind,
    characterID: Number(bot.characterID),
    characterName: bot.characterName,
    corporationID: Number(character.corporationID || bot.corporationID) || 0,
    status: "active",
    routeTaskID: null,
    trips: 0,
    lastError: null,
    createdAt: new Date().toISOString(),
    history: [],
    ...fields,
  };
}

function startFleetFollow(botQuery, targetCharacterID, followMode, requesterCharacterID, fleetID) {
  const bot = getPlayerBots().resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique playerbot found for ${botQuery}.` };
  if (bot.status === "paused" || bot.autonomyPaused === true) {
    return { success: false, message: `${bot.characterName} is paused and cannot take a fleet movement order.` };
  }
  const targetID = normalizePositiveInteger(targetCharacterID);
  const requesterID = normalizePositiveInteger(requesterCharacterID);
  const commandedFleetID = normalizePositiveInteger(fleetID);
  const mode = String(followMode || "follow").toLowerCase() === "escort" ? "escort" : "follow";
  const fleetRuntime = require("../fleets/fleetRuntime");
  const botFleet = fleetRuntime.getMemberFleetForCharacter(bot.characterID);
  const requesterFleet = fleetRuntime.getMemberFleetForCharacter(requesterID);
  const targetFleet = fleetRuntime.getMemberFleetForCharacter(targetID);
  if (!targetID || !requesterID || !commandedFleetID ||
      !botFleet || !requesterFleet || !targetFleet ||
      Number(botFleet.fleetID) !== commandedFleetID ||
      Number(requesterFleet.fleetID) !== commandedFleetID ||
      Number(targetFleet.fleetID) !== commandedFleetID) {
    return { success: false, message: `${bot.characterName} and the requested human target must still be members of the same fleet.` };
  }
  if (getPlayerBots().listBots().some((entry) => Number(entry.characterID) === targetID)) {
    return { success: false, message: "Fleet follow targets must be a human fleet member." };
  }
  if (!require("../chat/sessionRegistry").findSessionByCharacterID(targetID)) {
    return { success: false, message: "The selected fleet target is not online." };
  }
  if (mode === "escort" && (bot.specialty !== "security" || !hasRoleShipFit(bot, "security"))) {
    return { success: false, message: `${bot.characterName} needs a complete security combat fit to join the fleet as an escort.` };
  }

  const current = getOperation(bot.characterID);
  if (current && current.kind === "fleet-follow" && ACTIVE_STATUSES.has(current.status)) {
    current.followTargetCharacterID = targetID;
    current.requestedByCharacterID = requesterID;
    current.fleetID = commandedFleetID;
    current.followMode = mode;
    current.lastFollowError = null;
    record(current, `${bot.characterName} retargeted its ${mode} order to human fleet member ${targetID}.`);
    saveOperation(current);
    require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID).catch((error) =>
      require("../../utils/logger").warn(`[PlayerBots] Could not wake fleet-follow order char=${bot.characterID}: ${error.message}`));
    return { success: true, operation: current, message: `${bot.characterName} is following human fleet member ${targetID}.` };
  }

  const cycle = require("./playerBotIndustryCycleRuntime").getCycle(bot.characterID);
  if (cycle && (["active", "holding", "review"].includes(cycle.status) || cycle.pending)) {
    return { success: false, message: `${bot.characterName} is finishing industry cycle ${cycle.cycleID}; its production will not be interrupted for fleet movement.` };
  }
  if (current && (current.pending || current.status === "review" || current.loadSheddingPaused === true)) {
    return { success: false, message: `${bot.characterName}'s ${current.kind} operation has unresolved work; it must reconcile before taking a fleet movement order.` };
  }
  if (current && ACTIVE_STATUSES.has(current.status)) {
    if (current.kind !== "mine") {
      return { success: false, message: `${bot.characterName} is completing ${current.kind}/${current.stage}; it will keep that work and can follow after it reaches a safe checkpoint.` };
    }
    const stopped = stopOperation(bot.characterName);
    if (!stopped.success) return { success: false, message: stopped.message };
    const afterStop = getOperation(bot.characterID);
    if (afterStop && ACTIVE_STATUSES.has(afterStop.status)) {
      return { success: false, message: `${bot.characterName} is safely stopping its mining operation; send the fleet order again after it reaches a safe checkpoint.` };
    }
  }

  const operation = baseOperation("fleet-follow", bot, {
    stage: "following",
    followTargetCharacterID: targetID,
    requestedByCharacterID: requesterID,
    fleetID: commandedFleetID,
    followMode: mode,
    routeDestinationSystemID: 0,
    lastFollowTargetShipID: 0,
    lastFollowCommandAtMs: 0,
    userDirected: true,
  });
  record(operation, `${bot.characterName} accepted a ${mode} movement order from human fleet member ${requesterID}, targeting ${targetID}.`);
  saveOperation(operation);
  require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID).catch((error) =>
    require("../../utils/logger").warn(`[PlayerBots] Could not wake fleet-follow order char=${bot.characterID}: ${error.message}`));
  return { success: true, operation, message: `${bot.characterName} accepted the ${mode} order and will follow human fleet member ${targetID}.` };
}

// Fleet duty (see playerBotFleetCommandRuntime.js): the bot works for a human
// fleet commander until the FC stands the fleet down. Only the fleet command
// runtime starts it, once the pilot's other work is finished or stopped.
function startFleetDuty(botQuery, commanderCharacterID, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique playerbot found for ${botQuery}.` };
  if (bot.status === "paused" || bot.autonomyPaused === true) {
    return { success: false, message: `${bot.characterName} is paused and cannot join fleet duty.` };
  }
  const commanderID = normalizePositiveInteger(commanderCharacterID);
  if (!commanderID) return { success: false, message: "Fleet duty needs a fleet commander." };
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const operation = baseOperation("fleet-duty", bot, {
    stage: "muster",
    commanderID,
    fleetID: 0,
    fleetType: String(options.fleetType || ""),
    fitWaivedForType: String(options.fitWaivedForType || ""),
    fitCheckedAtMs: 0,
    routeDestinationSystemID: 0,
    userDirected: true,
    autonomous: false,
    stopRequested: false,
    stopReason: "",
  });
  record(operation, `${bot.characterName} reported for ${operation.fleetType || "fleet"} duty with fleet commander ${commanderID}.`);
  (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
  require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID).catch((error) =>
    require("../../utils/logger").warn(`[PlayerBots] Could not wake fleet duty char=${bot.characterID}: ${error.message}`));
  return { success: true, operation, message: `${bot.characterName} is on fleet duty.` };
}

async function startFleetDutyDurable(botQuery, commanderCharacterID, options = {}) {
  beginFlushBatch();
  try {
    return startFleetDuty(botQuery, commanderCharacterID, options);
  } finally {
    await endFlushBatchDurable();
  }
}

function startFleetAttack(botQuery, target = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique playerbot found for ${botQuery}.` };
  if (bot.status === "paused" || bot.autonomyPaused === true) {
    return { success: false, message: `${bot.characterName} is paused and cannot take a Fleet attack order.` };
  }
  const targetID = normalizePositiveInteger(target.targetID);
  const targetSystemID = normalizePositiveInteger(target.targetSystemID);
  const requesterID = normalizePositiveInteger(target.requesterCharacterID);
  const commandedFleetID = normalizePositiveInteger(target.fleetID);
  const role = ["security", "piracy"].includes(String(target.role || "").toLowerCase())
    ? String(target.role).toLowerCase()
    : "";
  if (!targetID || !targetSystemID || !requesterID || !commandedFleetID || !role) {
    return { success: false, message: "Fleet attack is missing its target, human commander, fleet, system, or validated combat role." };
  }
  const fleetRuntime = require("../fleets/fleetRuntime");
  const botFleet = fleetRuntime.getMemberFleetForCharacter(bot.characterID);
  const requesterFleet = fleetRuntime.getMemberFleetForCharacter(requesterID);
  const requesterSession = require("../chat/sessionRegistry").findSessionByCharacterID(requesterID);
  if (!botFleet || !requesterFleet || Number(botFleet.fleetID) !== commandedFleetID ||
      Number(requesterFleet.fleetID) !== commandedFleetID || !botFleet.members.has(requesterID) ||
      !requesterSession || getPlayerBots().listBots().some((entry) => Number(entry.characterID) === requesterID)) {
    return { success: false, message: `${bot.characterName} and an online human commander must remain in Fleet ${commandedFleetID}.` };
  }
  if (!hasRoleShipFit(bot, role)) {
    return { success: false, message: `${bot.characterName} no longer has a complete, online ${role} combat fit.` };
  }
  const existing = getOperation(bot.characterID);
  if (existing && existing.kind === "fleet-attack" && ACTIVE_STATUSES.has(existing.status) &&
      Number(existing.fleetID) === commandedFleetID &&
      Number(existing.requestedByCharacterID) === requesterID) {
    if (existing.stopRequested === true || existing.stage === "retreat") {
      return { success: false, message: `${bot.characterName} is already withdrawing from its previous attack; wait for it to reach base before assigning another target.` };
    }
    clearRouteTask(existing);
    Object.assign(existing, {
      targetID,
      targetCharacterID: normalizePositiveInteger(target.targetCharacterID),
      targetSystemID,
      targetTypeID: normalizePositiveInteger(target.targetTypeID),
      targetName: String(target.targetName || targetID).slice(0, 100),
      mode: String(target.mode || "security"),
      role,
      targetMissingSinceAtMs: 0,
      stopRequested: false,
      stopReason: "",
      stage: "engage",
      routeDestinationSystemID: 0,
      routeTaskID: null,
      lastMovementError: "",
    });
    record(existing, `${bot.characterName} retargeted the human fleet command to ship ${targetID}.`);
    saveOperation(existing);
    require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID).catch((error) =>
      require("../../utils/logger").warn(`[PlayerBots] Could not wake fleet attack char=${bot.characterID}: ${error.message}`));
    return { success: true, operation: existing, message: `${bot.characterName} is changing to the new locked Fleet target.` };
  }

  const character = getCharacterRecord(bot.characterID) || {};
  let homeStationID = normalizePositiveInteger(character.stationID || character.structureID);
  if (!homeStationID && existing && normalizePositiveInteger(existing.homeStationID)) {
    homeStationID = normalizePositiveInteger(existing.homeStationID);
  }
  const economy = require("./playerBotEconomyRuntime");
  if (!homeStationID || economy.isJitaStation(homeStationID)) {
    homeStationID = Number(hubStationFor(bot)) || 0;
  }
  if (!homeStationID) return { success: false, message: `No safe home station is configured for ${bot.characterName}.` };

  if (existing && (existing.pending || existing.status === "review" || existing.loadSheddingPaused === true)) {
    return { success: false, message: `${bot.characterName}'s ${existing.kind} operation has unresolved work; it must reconcile before a Fleet attack.` };
  }
  const cycle = require("./playerBotIndustryCycleRuntime").getCycle(bot.characterID);
  if (cycle && (["active", "holding", "review"].includes(cycle.status) || cycle.pending)) {
    return { success: false, message: `${bot.characterName} is finishing industry cycle ${cycle.cycleID}; it will not be interrupted for a Fleet attack.` };
  }
  if (existing && ACTIVE_STATUSES.has(existing.status)) {
    if (!["mine", "fleet-follow"].includes(existing.kind)) {
      return { success: false, message: `${bot.characterName} is completing ${existing.kind}/${existing.stage}; that operation will not be interrupted for combat.` };
    }
    const stopped = stopOperation(bot.characterName);
    if (!stopped.success) return { success: false, message: stopped.message };
    const stoppedOperation = getOperation(bot.characterID);
    if (stoppedOperation && ACTIVE_STATUSES.has(stoppedOperation.status)) {
      return { success: false, message: `${bot.characterName} is safely ending ${existing.kind}; repeat the attack order after its safe checkpoint.` };
    }
  }

  const fitProfile = getRoleShipFitProfile(bot, role);
  if (!fitProfile) return { success: false, message: `${bot.characterName}'s ${role} fit profile is unavailable.` };
  const operation = baseOperation("fleet-attack", bot, {
    stage: "engage",
    mode: String(target.mode || "security"),
    role,
    targetID,
    targetCharacterID: normalizePositiveInteger(target.targetCharacterID),
    targetSystemID,
    targetTypeID: normalizePositiveInteger(target.targetTypeID),
    targetName: String(target.targetName || targetID).slice(0, 100),
    requestedByCharacterID: requesterID,
    fleetID: commandedFleetID,
    homeStationID,
    routeDestinationSystemID: 0,
    maxSiteDifficulty: Number(fitProfile.maxSiteDifficulty) || 1,
    requiredDroneTypes: (fitProfile.droneTypeIDs || []).map(Number).filter(Boolean),
    droneDamageTypeByID: { ...(fitProfile.droneDamageTypeByID || {}) },
    requiredModuleTypes: (fitProfile.moduleTypeIDs || []).map(Number).filter(Boolean),
    userDirected: true,
    autonomous: false,
    stopRequested: false,
    stopReason: "",
  });
  record(operation, `${bot.characterName} accepted a human Fleet attack order for ${target.targetName || `ship ${targetID}`} (${targetID}); policy ${operation.mode}, fleet ${commandedFleetID}.`);
  saveOperation(operation);
  require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID).catch((error) =>
    require("../../utils/logger").warn(`[PlayerBots] Could not wake fleet attack char=${bot.characterID}: ${error.message}`));
  return { success: true, operation, message: `${bot.characterName} accepted the Fleet attack order for ${target.targetName || targetID}.` };
}

function requestFleetAttackStop(botQuery, requesterCharacterID = 0, fleetID = 0) {
  const bot = getPlayerBots().resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique playerbot found for ${botQuery}.` };
  const operation = getOperation(bot.characterID);
  if (!operation || operation.kind !== "fleet-attack" ||
      ![...ACTIVE_STATUSES, "blocked", "review"].includes(operation.status)) {
    return { success: true, message: `${bot.characterName} has no active Fleet attack order.` };
  }
  if ((requesterCharacterID && Number(operation.requestedByCharacterID) !== Number(requesterCharacterID)) ||
      (fleetID && Number(operation.fleetID) !== Number(fleetID))) {
    return { success: false, message: `${bot.characterName}'s Fleet attack belongs to another commander or fleet.` };
  }
  operation.stopRequested = true;
  operation.stopReason = "Fleet commander stopped the attack.";
  operation.stage = "retreat";
  operation.status = "active";
  operation.lastError = null;
  record(operation, `${operation.stopReason} Recalling drones and returning to station.`);
  saveOperation(operation);
  require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID).catch((error) =>
    require("../../utils/logger").warn(`[PlayerBots] Could not wake Fleet attack withdrawal char=${bot.characterID}: ${error.message}`));
  return { success: true, operation, graceful: true, message: `${bot.characterName} is recalling drones and returning to station.` };
}

function commandFleetFollow(session, followMode, targetQuery = "", dependencies = {}) {
  const requesterID = normalizePositiveInteger(session &&
    (session.characterID || session.charID || session.charid));
  const mode = String(followMode || "").trim().toLowerCase();
  if (!requesterID || !["follow", "escort"].includes(mode)) {
    return { success: false, message: "Fleet movement commands require a connected fleet member and a valid follow or escort mode." };
  }
  const fleetRuntime = dependencies.fleetRuntime || require("../fleets/fleetRuntime");
  const playerBots = dependencies.playerBots || getPlayerBots();
  const sessionRegistry = dependencies.sessionRegistry || require("../chat/sessionRegistry");
  const readOperation = dependencies.getOperation || getOperation;
  const stopBotOperation = dependencies.stopOperation || stopOperation;
  const startBotFollow = dependencies.startFleetFollow || startFleetFollow;
  const canEscort = dependencies.hasRoleShipFit || hasRoleShipFit;
  const fleet = fleetRuntime.getMemberFleetForCharacter(requesterID);
  if (!fleet || !fleet.members.has(requesterID)) {
    return { success: false, message: "Join a fleet before issuing /follow or /escort orders." };
  }
  const allBots = playerBots.listBots();
  const botIDs = new Set(allBots.map((bot) => Number(bot.characterID)));
  const humanIDs = [...fleet.members.keys()].map(Number).filter((id) => id > 0 && !botIDs.has(id));
  if (!humanIDs.length) return { success: false, message: "A human pilot must remain in the fleet to command playerbots." };
  const sessions = sessionRegistry.getSessions();
  const onlineHumans = sessions.filter((entry) => humanIDs.includes(Number(
    entry.characterID || entry.charID || entry.charid,
  )));
  const query = String(targetQuery || "").trim();
  const stop = /^stop$/i.test(query);
  const targetText = query.replace(/^to\s+/i, "");
  let targetID = requesterID;
  if (targetText && !/^(me|self)$/i.test(targetText) && !stop) {
    const numericTarget = normalizePositiveInteger(targetText);
    const matching = onlineHumans.filter((entry) =>
      numericTarget
        ? Number(entry.characterID || entry.charID || entry.charid) === numericTarget
        : String(entry.characterName || entry.charname || entry.name || "").trim().toLowerCase() === targetText.toLowerCase(),
    );
    if (matching.length !== 1) {
      return { success: false, message: `Target must be one unique online human member of fleet ${fleet.fleetID}; use /${mode} me or an exact fleet character name.` };
    }
    targetID = Number(matching[0].characterID || matching[0].charID || matching[0].charid);
  }

  const fleetBots = allBots.filter((bot) => fleet.members.has(Number(bot.characterID)));
  if (stop) {
    const stopped = [];
    for (const bot of fleetBots) {
      const operation = readOperation(bot.characterID);
      if (!operation || operation.kind !== "fleet-follow" ||
          ![...ACTIVE_STATUSES, "blocked", "review"].includes(operation.status) ||
          (mode === "escort" && operation.followMode !== "escort") ||
          (mode === "follow" && operation.followMode !== "follow")) continue;
      const result = stopBotOperation(bot.characterName);
      if (result.success) stopped.push(bot.characterName);
    }
    return {
      success: true,
      message: stopped.length
        ? `Stopped ${mode} orders for ${stopped.length} fleet bot(s): ${stopped.join(", ")}. They will return to director-assigned work.`
        : `No active fleet ${mode} orders were found to stop.`,
    };
  }

  if (!fleetBots.length) return { success: false, message: `No playerbots are currently in fleet ${fleet.fleetID}.` };
  const eligible = mode === "escort"
    ? fleetBots.filter((bot) => bot.specialty === "security" && canEscort(bot, "security"))
    : fleetBots;
  if (!eligible.length) {
    return { success: false, message: mode === "escort"
      ? "No security playerbot in this fleet has a complete validated combat fit for escort duty."
      : `No playerbots are currently in fleet ${fleet.fleetID}.` };
  }
  const results = eligible.map((bot) => startBotFollow(
    bot.characterName, targetID, mode, requesterID, Number(fleet.fleetID),
  ));
  const accepted = results.filter((result) => result.success).length;
  const refused = results.filter((result) => !result.success);
  const summary = `${accepted}/${eligible.length} fleet bot(s) accepted /${mode} for ${targetID}.`;
  return {
    success: accepted > 0,
    message: refused.length
      ? `${summary} ${refused.map((result) => result.message).slice(0, 3).join(" ")}`
      : summary,
  };
}

function startHaul(botQuery, itemOrTypeID, fromStationID, toStationID, quantity = null) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const from = normalizePositiveInteger(fromStationID);
  const to = normalizePositiveInteger(toStationID);
  if (!worldData.getStationByID(from) || !worldData.getStationByID(to) || from === to) {
    return { success: false, message: "Origin and destination must be two different existing stations." };
  }
  const reference = normalizePositiveInteger(itemOrTypeID);
  const itemStore = require("../inventory/itemStore");
  const item = itemStore.findItemById(reference);
  const isItem = item && Number(item.ownerID) === Number(bot.characterID);
  const operation = baseOperation("haul", bot, {
    stage: "to-source",
    fromStationID: from,
    toStationID: to,
    itemID: isItem ? reference : null,
    typeID: isItem ? Number(item.typeID) : reference,
    quantity: normalizePositiveInteger(quantity) || null,
    moved: 0,
    delivered: {},
  });
  record(operation, `Hauling ${isItem ? `item ${reference}` : `type ${reference}`} from ${from} to ${to}.`);
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} will haul ${isItem ? `item ${reference}` : `type ${reference}`}${operation.quantity ? ` (${operation.quantity} units)` : ""} from ${from} to ${to} (operation ${operation.operationID}).` };
}

// A trader's run from the seed market to its hub (playerBotTradeRunRuntime.js).
function startTradeRun(botQuery, plan = null) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const run = plan || require("./playerBotTradeRunRuntime").planTradeRun(bot);
  if (!run || !Array.isArray(run.items) || !run.items.length) {
    return { success: false, message: `${bot.characterName}'s hub needs nothing a trade run could bring.` };
  }
  const operation = baseOperation("trade-run", bot, {
    stage: "to-source",
    sourceStationID: normalizePositiveInteger(run.sourceStationID),
    hubStationID: normalizePositiveInteger(run.hubStationID),
    maxSpend: Math.round(Number(run.maxSpend) * 100) / 100,
    spent: 0,
    volume: 0,
    items: run.items.map((item) => ({
      typeID: normalizePositiveInteger(item.typeID),
      quantity: normalizePositiveInteger(item.quantity),
      referencePrice: Number(item.referencePrice) || 0,
      bought: 0,
      done: false,
    })),
    autonomous: true,
    ...(run.deal ? { deal: { ...run.deal } } : {}),
    ...(run.stock ? { stock: { ...run.stock } } : {}),
  });
  if (operation.stock) record(operation, `Corporation stock haul: fit ships and parts for corporation ${operation.stock.corporationID}'s headquarters ${operation.hubStationID}.`);
  if (operation.deal) record(operation, `Trade deal order ${operation.deal.orderID}: this run is a delivery to corporation ${operation.deal.buyer}'s headquarters, with an escort where one can be found.`);
  record(operation, `Trade run: buying ${operation.items.length} kind(s) of goods at ${operation.sourceStationID} for the hub ${operation.hubStationID}; spend limit ${operation.maxSpend.toFixed(2)} ISK.`);
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} will run goods from ${operation.sourceStationID} to its hub ${operation.hubStationID} (operation ${operation.operationID}).` };
}

// A builder shift on its corporation's industry plan (playerBotIndustryChainRuntime).
function startIndustryChain(botQuery) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const operation = baseOperation("industry-chain", bot, { stage: "to-hub", jobsDone: 0, autonomous: true });
  record(operation, "Industry shift: working the corporation's production plan at headquarters.");
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} is working its corporation's production plan (operation ${operation.operationID}).` };
}

// Gathering raw materials for the corporation's plan (playerBotGatheringRuntime).
function startGathering(botQuery, plan) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  if (!plan || !plan.kind) return { success: false, message: "No gathering plan." };
  const operation = baseOperation("gather", bot, { stage: "start", gatherKind: plan.kind, ...plan.fields, autonomous: true });
  record(operation, `Gathering ${plan.kind} for the corporation's industry plan.`);
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} is gathering ${plan.kind} (operation ${operation.operationID}).` };
}

// Exploration: scan, scout wormholes, hack sites (playerBotExplorationRuntime).
function startExploration(botQuery, plan, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  if (!plan || !Number(plan.targetSystemID) || !Number(plan.siteStationID) || !Number(plan.baseStationID)) {
    return { success: false, message: "No exploration plan." };
  }
  const operation = baseOperation("explore", bot, {
    stage: "start",
    targetSystemID: Number(plan.targetSystemID),
    siteStationID: Number(plan.siteStationID),
    baseStationID: Number(plan.baseStationID),
    officeID: Number(plan.officeID) || 0,
    expected: plan.expected || null,
    // An order from the dashboard or a corporation is the operator's; the
    // director takes the pilot back when it ends.
    autonomous: options.autonomous !== false,
  });
  record(operation, `Exploration trip to system ${operation.targetSystemID}` +
    (plan.expected ? ` (${Number(plan.expected.wormholes) || 0} uncharted wormhole(s), ${Number(plan.expected.sites) || 0} site(s) to hack).` : "."));
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} is exploring system ${operation.targetSystemID} (operation ${operation.operationID}).` };
}

// Capitals (playerBotCapitalRuntime): buy one with corp money, fly it to a
// fight, or light a cyno for it.
function startCapitalPurchase(botQuery, rung) {
  const cost = (() => { try { return Number(require("./playerBotGmOutfitRuntime").costOf(rung)) || 0; } catch (_) { return 0; } })();
  return startShipUpgrade(botQuery, "security", { rung: { ...rung, minBalance: Math.ceil(cost * 1.05) }, autonomous: true });
}

function startCapital(botQuery, systemID, purpose, capitalKind) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const operation = baseOperation("capital", bot, { stage: "capital", targetSystemID: normalizePositiveInteger(systemID),
    purpose: String(purpose || "defense"), capitalKind: String(capitalKind || ""), autonomous: true });
  record(operation, `Capital ${capitalKind} committed to ${purpose} in ${systemID}.`);
  saveOperation(operation);
  try { getSpace().admitForWork([bot.characterID]); } catch (_) { /* best effort */ }
  try { Promise.resolve(require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID, { immediate: true })).catch(() => {}); } catch (_) { /* best effort */ }
  return { success: true, operation };
}

// A trade pilot opens its far-off corporation's market at home
// (playerBotCorpMarketRuntime).
function startCorpMarket(botQuery, stationID, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const restock = options.restock === true;
  const operation = baseOperation("corp-market", bot, { stage: restock ? "check" : "to-home", marketStationID: normalizePositiveInteger(stationID),
    corporationID: Number(bot.corporationID) || 0, autonomous: true });
  record(operation, restock ? `Restocking the corporation's market at ${stationID}.` : `Opening the corporation's market at ${stationID}.`);
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} is opening the corporation market at ${stationID}.` };
}

// A sovereignty pilot gets a Sovereignty Hub for a claimed system
// (playerBotSovHubRuntime): bought, or queued with the corporation's builders.
function startSovHub(botQuery, systemID) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const target = normalizePositiveInteger(systemID);
  if (!target) return { success: false, message: "A claimed system is required." };
  const operation = baseOperation("sov-hub", bot, { stage: "source", targetSystemID: target,
    corporationID: Number(bot.corporationID) || 0, autonomous: true });
  record(operation, `Getting a Sovereignty Hub for claimed system ${target}.`);
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} is getting a Sovereignty Hub for ${target}.` };
}

// A corporation freighter takes a hub to its claimed system and launches it.
function startSovHubDelivery(botQuery, request = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const character = getCharacterRecord(bot.characterID) || {};
  const operation = baseOperation("sov-hub-delivery", bot, { stage: "to-source", recordID: normalizePositiveInteger(request.recordID),
    itemID: normalizePositiveInteger(request.itemID), sourceStationID: normalizePositiveInteger(request.stationID),
    targetSystemID: normalizePositiveInteger(request.systemID),
    homeStationID: normalizePositiveInteger(character.stationID || character.structureID) || normalizePositiveInteger(request.stationID),
    autonomous: true });
  record(operation, `Taking a Sovereignty Hub from ${request.stationID} to claimed system ${request.systemID}.`);
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} is delivering a Sovereignty Hub to ${request.systemID}.` };
}

// Salvage a cleared anomaly's wrecks (playerBotSalvageRuntime).
function startSalvage(botQuery, request = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const systemID = normalizePositiveInteger(request.systemID);
  if (!systemID) return { success: false, message: "Salvage needs a system." };
  const operation = baseOperation("salvage", bot, { stage: "salvage", targetSystemID: systemID, anchorID: normalizePositiveInteger(request.anchorID),
    siteInstanceID: normalizePositiveInteger(request.siteInstanceID), autonomous: true });
  record(operation, `Salvaging the wrecks of a cleared anomaly in ${systemID}.`);
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} is going to salvage in ${systemID}.` };
}

function startCyno(botQuery, systemID) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const operation = baseOperation("cyno", bot, { stage: "cyno", targetSystemID: normalizePositiveInteger(systemID), autonomous: true });
  record(operation, `Lighting a cyno in ${systemID}.`);
  saveOperation(operation);
  try { getSpace().admitForWork([bot.characterID]); } catch (_) { /* best effort */ }
  try { Promise.resolve(require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID, { immediate: true })).catch(() => {}); } catch (_) { /* best effort */ }
  return { success: true, operation };
}

// A corp gang member (playerBotGangRuntime).
function startGang(botQuery, gangID) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const operation = baseOperation("gang", bot, { stage: "gang", gangID: normalizePositiveInteger(gangID), autonomous: true });
  record(operation, `Joined corp gang ${gangID}.`);
  saveOperation(operation);
  try { getSpace().admitForWork([bot.characterID]); } catch (_) { /* best effort */ }
  try { Promise.resolve(require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID, { immediate: true })).catch(() => {}); } catch (_) { /* best effort */ }
  return { success: true, operation, message: `${bot.characterName} joined gang ${gangID}.` };
}

// Grudge hunt: fly after a pilot who killed one of the corporation's ships.
function startHunt(botQuery, targetCharacterID, targetSystemID) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const target = normalizePositiveInteger(targetCharacterID);
  const systemID = normalizePositiveInteger(targetSystemID);
  if (!target || !systemID) return { success: false, message: "Hunt needs a target and a system." };
  const operation = baseOperation("hunt", bot, { stage: "to-system", targetCharacterID: target, targetSystemID: systemID, follows: 0, autonomous: true });
  record(operation, `Hunting pilot ${target}, last seen in system ${systemID}.`);
  saveOperation(operation);
  try { getSpace().admitForWork([bot.characterID]); } catch (_) { /* best effort */ }
  try { Promise.resolve(require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID, { immediate: true })).catch(() => {}); } catch (_) { /* best effort */ }
  return { success: true, operation, message: `${bot.characterName} is hunting pilot ${target}.` };
}

function preemptOperationForQrf(characterID, reason = "QRF mobilization") {
  const id = normalizePositiveInteger(characterID);
  if (!id) return { preempted: false };
  const current = getOperation(id);
  if (!current || !ACTIVE_STATUSES.has(current.status) || current.pending) {
    return { preempted: false };
  }
  const kind = String(current.kind || "");
  if (!["combat", "fleet-duty", "upgrade", "relocate"].includes(kind)) {
    return { preempted: false };
  }
  if (kind === "combat" && (normalizePositiveInteger(current.defensiveTargetID) || isEmergencyCombatRetreat(id, current))) {
    return { preempted: false };
  }
  if (kind === "upgrade") {
    const isCapitalDelivery = Boolean(current.capital) || current.stage === "delivering" ||
      isRestrictedCapitalHull(current.hullTypeID);
    if (current.resumeCombat || isCapitalDelivery) {
      return { preempted: false };
    }
  }
  clearRouteTask(current, { flush: false });
  current.status = "stopped";
  current.completedAtMs = Date.now();
  current.completedAt = new Date(current.completedAtMs).toISOString();
  current.stopReason = String(reason || "QRF mobilization").slice(0, 200);
  current.loadSheddingPaused = false;
  delete current.pendingCombatAction;
  record(current, `Preempted for QRF: ${current.stopReason}.`);
  saveOperation(current);
  return { preempted: true, previousKind: kind, operationID: current.operationID };
}

function startAllianceCourier(botQuery, contractID, options = {}) {
  const numericContractID = normalizePositiveInteger(contractID);
  if (!numericContractID) return { success: false, message: "Contract ID must be a positive integer." };
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const logistics = require("./playerBotAllianceLogisticsRuntime");
  const selected = logistics.inspectAssignedCourier(bot, numericContractID);
  if (!selected) return { success: false, message: "No unexpired courier contract assigned to this bot, its corporation or its alliance is available." };
  const capacity = logistics.validateCourierCapacity(bot, selected.contract);
  if (!capacity.success) return capacity;
  const operation = baseOperation("alliance-courier", bot, {
    stage: "accept",
    contractID: Number(selected.contract.contractID),
    convoyValue: (() => { try { return require("./playerBotConvoyRuntime").valueOf(selected.contract.contractID); } catch (_) { return 0; } })(),
    startStationID: Number(selected.contract.startStationID),
    endStationID: Number(selected.contract.endStationID),
    wrapItemID: Number(selected.contract.plasticWrapItemID) || null,
    plannedRouteHops: selected.route.hops,
    routeRisk: selected.route.risk,
    packageVolume: capacity.volume,
    collateral: capacity.collateral,
    startingBalance: capacity.balance,
    pendingContractAction: null,
    autonomous: options.autonomous === true,
  });
  record(operation, `Prepared assigned alliance courier contract ${operation.contractID}: ${operation.startStationID} to ${operation.endStationID}, ${operation.packageVolume.toFixed(2)} m³, ${operation.collateral.toFixed(2)} ISK collateral.`);
  saveOperation(operation);
  return {
    success: true,
    operation,
    message: `${bot.characterName} will deliver assigned courier contract ${operation.contractID} across ${operation.plannedRouteHops} jump(s).`,
  };
}

function startAllianceFounding(botQuery, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const alliance = require("./playerBotAllianceRuntime");
  const plan = alliance.getAllianceFoundingPlan(bot);
  if (!plan) return { success: false, message: `${bot.characterName} needs persisted CEO or Director authority, Empire Control V, no existing alliance, and enough wallet funds to pay the 1,000,000,000 ISK founding fee while keeping the initial 1,000,000,000 ISK seed reserve intact.` };
  return alliance.start(bot, plan, {
    ...options,
    operationTools: { assertCanStart, baseOperation, record, saveOperation },
  });
}

function startAgentMission(botQuery, plan, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot, {
    allowIndependentIndustryReview: options.autonomous === true && options.industryReviewFallback === true,
  });
  if (refusal) return { success: false, message: refusal };
  if (!plan?.agentID || !plan.stationID || !["security", "mining", "transport"].includes(plan.kind)) {
    return { success: false, message: "No supported agent mission is available for this pilot." };
  }
  const fit = plan.kind === "security" ? getRoleShipFitProfile(bot, "security") : null;
  const operation = baseOperation("agent-mission", bot, {
    stage: "agent",
    agentID: plan.agentID,
    missionKind: plan.kind,
    agentLevel: Math.max(1, Math.min(4, Number(plan.level) || 1)),
    homeStationID: plan.stationID,
    controlRange: Number(fit?.droneControlRange),
    autonomous: true,
  });
  record(operation, `Preparing for a level ${operation.agentLevel} ${plan.kind} mission from agent ${plan.agentID}.`);
  saveOperation(operation);
  return { success: true, operation, message: operation.lastAction };
}

function startMining(botQuery, maxTrips = 1, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot, {
    allowIndependentIndustryReview: options.autonomous === true && options.industryReviewFallback === true,
  });
  if (refusal) return { success: false, message: refusal };
  const character = getCharacterRecord(bot.characterID) || {};
  let homeStationID = normalizePositiveInteger(options.stationID);
  if (homeStationID && !(worldData.getAsteroidBeltsForSystem(stationSystemID(homeStationID)) || []).length) {
    return { success: false, message: `The system for ${homeStationID} has no asteroid belts.` };
  }
  const marketStationWasConfigured = Boolean(normalizePositiveInteger(options.marketStationID));
  // Autonomous miners work from their corporation's headquarters, or the
  // nearest belt station to it (playerBotHomeBaseRuntime.js).
  let miningSystemID = 0;
  let miningJumps = 0;
  if (!homeStationID && options.autonomous === true) {
    try {
      const homeBase = require("./playerBotHomeBaseRuntime");
      const plan = typeof homeBase.homeMiningPlan === "function"
        ? homeBase.homeMiningPlan(bot)
        : { stationID: homeBase.homeMiningStation(bot) };
      homeStationID = normalizePositiveInteger(plan && plan.stationID);
      // Belts outside the base system (a null-sec headquarters without belts).
      const planSystemID = normalizePositiveInteger(plan && plan.miningSystemID);
      if (homeStationID && planSystemID && planSystemID !== stationSystemID(homeStationID)) {
        miningSystemID = planSystemID;
        miningJumps = Math.max(1, normalizePositiveInteger(plan.jumps) || 1);
      }
    } catch (_) { homeStationID = 0; }
  }
  if (!homeStationID) {
    const currentStationID = normalizePositiveInteger(character.stationID);
    const economy = require("./playerBotEconomyRuntime");
    const currentSystemID = normalizePositiveInteger(character.solarSystemID) || stationSystemID(currentStationID);
    const currentSystem = worldData.getSolarSystemByID(currentSystemID) || {};
    // Keep dispersed miners at their local base. Shipping every fresh mining
    // assignment back to the hub undoes the director's capacity relocation.
    const localBase = currentStationID && !economy.isJitaStation(currentStationID) &&
      Number(currentSystem.security) >= 0.45 &&
      (worldData.getAsteroidBeltsForSystem(currentSystemID) || []).length
      ? { systemID: currentSystemID, stationID: currentStationID }
      : null;
    // Jita is the seed market, not a mining home. Once a bot has bought its
    // starter hull there, send it to the nearest safe belt system outside Jita.
    const excludedSystems = [require("./playerBotEconomyRuntime").JITA_SYSTEM_ID];
    const nearest = localBase || findNearestMiningStation(currentSystemID, 0.45, 15, excludedSystems) ||
      findNearestMiningStation(stationSystemID(hubStationFor(bot)), 0.45, 15, excludedSystems);
    if (!nearest) return { success: false, message: "No high-security system with an asteroid belt and station was found within 15 jumps." };
    homeStationID = currentStationID && !economy.isJitaStation(currentStationID) &&
      stationSystemID(currentStationID) === nearest.systemID ? currentStationID : nearest.stationID;
  }
  const isOwnedStructureBase = !worldData.getStationByID(homeStationID) &&
    Number(worldData.getStructureByID(homeStationID)?.ownerCorpID || worldData.getStructureByID(homeStationID)?.ownerID) ===
      Number(character.corporationID || bot.corporationID) &&
    worldData.getStructureByID(homeStationID)?.hasQuantumCore === true;
  if (isOwnedStructureBase) {
    options.structureHeadquarters = true;
    options.sell = false;
  }
  if (!worldData.getStationByID(homeStationID)) {
    const structure = typeof worldData.getStructureByID === "function"
      ? worldData.getStructureByID(homeStationID)
      : null;
    const characterCorporationID = normalizePositiveInteger(character.corporationID || bot.corporationID);
    const structureCorporationID = normalizePositiveInteger(structure && (structure.ownerCorpID || structure.ownerID));
    if (!structure || structureCorporationID !== characterCorporationID || structure.hasQuantumCore !== true ||
        structure.destroyedAt || structure.unanchoring) {
      return { success: false, message: "Specify a valid station or an operational, core-powered corporation structure." };
    }
    try {
      const structureState = require("../structure/structureState");
      const session = require("./playerBotSpaceRuntime").getActorSession(bot);
      const docking = structureState.isDockingServiceOnline(structure) &&
        structureState.canCharacterDockAtStructure(session, structure, {
          shipTypeID: normalizePositiveInteger(session && session.shipTypeID) || undefined,
        });
      if (!docking || docking.success !== true) {
        return { success: false, message: `Corporation structure ${homeStationID} is not currently dockable by ${bot.characterName}.` };
      }
    } catch (error) {
      return { success: false, message: `Could not verify docking access to corporation structure ${homeStationID}: ${String(error && error.message || error).slice(0, 120)}.` };
    }
  }
  const marketStationID = options.marketStationID === null ? null
    : normalizePositiveInteger(options.marketStationID) ||
      (require("./playerBotEconomyRuntime").isJitaStation(homeStationID) ? hubStationFor(bot) : homeStationID);
  const trips = Math.min(MAX_TRIPS, Math.max(1, normalizePositiveInteger(maxTrips) || 1));
  const operation = baseOperation("mine", bot, {
    stage: "to-home",
    homeStationID,
    maxTrips: trips,
    maxTripMs: DEFAULT_MINING_TRIP_MS,
    refine: options.refine !== false,
    sell: options.sell !== false,
    marketStationID,
    ...(miningSystemID ? { miningSystemID, miningJumps } : {}),
    optimizeMarketDestination: options.optimizeMarketDestination === true || !marketStationWasConfigured,
    territorialOperation: options.territorialOperation === true,
    unitsListed: 0,
    brokerFees: 0,
    autonomous: options.autonomous === true,
    unitsSold: 0,
    proceeds: 0,
    beltID: null,
    tripStartedAt: null,
    oreMined: {},
    mineralsRefined: {},
    miningCycleYield: {},
    miningCargoSnapshot: null,
    miningPhaseKey: null,
  });
  corpDepositDecorate(operation, bot);
  if (options.structureHeadquarters === true) {
    require("./playerBotStructurePriorityRuntime").prepareCorporationDeposit(
      operation, bot, homeStationID, Number(bot.corporationID),
    );
  }
  record(operation, `Mining from ${homeStationID}${miningSystemID ? ` (belts in system ${miningSystemID}, ${miningJumps} jump(s) away)` : ""}: ${trips} trip(s)${operation.refine ? "; ore will be reprocessed" : ""}${operation.sell ? "; output will be sold or listed" : "; output will stay in the personal hangar"}.`);
  saveOperation(operation);
  return { success: true, operation, message: `${bot.characterName} will mine from ${homeStationID} for ${trips} trip(s)${operation.refine ? " and reprocess the ore" : ""}${operation.sell ? " and sell or list the output" : "; output will remain in the personal hangar"} (operation ${operation.operationID}).` };
}

function canStartCombatModeForPilot(bot, mode, hasCombatFit) {
  const normalizedMode = String(mode || "").trim().toLowerCase();
  const shipRole = ["war", "nullsec-conflict", "gate-camp"].includes(normalizedMode) ? "security" : normalizedMode;
  // A sovereignty pilot with nothing to take guards and patrols as security
  // in a security ship (Luna, 2026-12-08).
  return Boolean(bot && (bot.specialty === shipRole ||
    normalizedMode === "war" && hasCombatFit === true ||
    normalizedMode === "security" && bot.specialty === "sovereignty" && hasCombatFit === true));
}

function startCombat(botQuery, mode = "security", options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const normalizedMode = String(mode || "").trim().toLowerCase();
  if (!["security", "piracy", "war", "nullsec-conflict", "gate-camp"].includes(normalizedMode)) {
    return { success: false, message: "Combat mode must be security, war, piracy, nullsec-conflict or gate-camp." };
  }
  if (normalizedMode === "war" &&
      !require("../corporation/warRuntimeState").hasActiveWarForCharacter(bot.characterID)) {
    return { success: false, message: "War patrol requires an active war; declarations still in the waiting period only allow preparation." };
  }
  const shipRole = ["war", "nullsec-conflict", "gate-camp"].includes(normalizedMode) ? "security" : normalizedMode;
  // Job first: board a hangar hull of the size this job wants (a frigate to
  // camp a gate, a cruiser to roam) before checking the fit.
  if (!normalizePositiveInteger(options.miningEscortForCharacterID) && !normalizePositiveInteger(options.defensiveTargetID)) {
    try {
      const swapped = require("./playerBotJobHullRuntime").prepare(bot, normalizedMode, {
        board: (hullItem) => boardShip(bot, hullItem),
        usable: () => hasRoleShipFit(bot, shipRole),
      });
      if (swapped) {
        require("../../utils/logger").info(`[PlayerBots] ${bot.characterName} boarded ship ${swapped.to} for a ${normalizedMode} job (was ${swapped.from}).`);
      }
    } catch (_) { /* flies what it has */ }
  }
  const hasCombatFit = hasRoleShipFit(bot, shipRole);
  // The war director deliberately mobilizes any cross-trained pilot whose
  // security fit can participate. Keep specialty-specific patrols restricted
  // to their own role, but do not reject those valid war assignments.
  if (!canStartCombatModeForPilot(bot, normalizedMode, hasCombatFit)) {
    return { success: false, message: `${bot.characterName} needs the ${shipRole} specialty to start a ${normalizedMode} patrol.` };
  }
  if (!hasCombatFit) {
    return { success: false, message: `${bot.characterName} needs a complete, online ${shipRole} combat fit with sufficient drone capacity, Dogma range and capacitor stability before starting a ${normalizedMode} patrol.` };
  }
  const combat = require("./playerBotCombatRuntime");
  const hubStationID = hubStationFor(bot);
  const fitProfile = getRoleShipFitProfile(bot, shipRole);
  let miningEscortTarget = null;
  const miningEscortForCharacterID = normalizePositiveInteger(options.miningEscortForCharacterID);
  if (miningEscortForCharacterID) {
    if (normalizedMode !== "security") {
      return { success: false, message: "A mining escort must use the validated security combat fit." };
    }
    const miningOperation = getOperation(miningEscortForCharacterID);
    if (!miningOperation || miningOperation.kind !== "mine" ||
        !ACTIVE_STATUSES.has(miningOperation.status) ||
        !["to-belt", "mining"].includes(miningOperation.stage)) {
      return { success: false, message: "The mining operation is no longer active on an asteroid belt." };
    }
    const systemID = normalizePositiveInteger(miningOperation.miningEscortSystemID) || stationSystemID(miningOperation.homeStationID);
    const beltID = normalizePositiveInteger(miningOperation.beltID);
    const groupKey = require("./playerBotMiningEscortRuntime").getMiningEscortGroupKey(systemID, beltID);
    const requiredTier = require("./playerBotMiningEscortRuntime").getRequiredSecurityFitTier(systemID);
    if (!groupKey || !(worldData.getAsteroidBeltsForSystem(systemID) || []).some((entry) => Number(entry.itemID) === beltID)) {
      return { success: false, message: "The mining operation has no valid asteroid belt for its security escort." };
    }
    if (Number(fitProfile && fitProfile.maxSiteDifficulty) < requiredTier) {
      return { success: false, message: `The fitted security ship is tier ${Number(fitProfile && fitProfile.maxSiteDifficulty) || 0}; belt security ${Number((worldData.getSolarSystemByID(systemID) || {}).security).toFixed(3)} requires tier ${requiredTier}.` };
    }
    const route = getSpace().previewSystemRoute(bot, systemID);
    if (!route || route.success !== true) {
      return { success: false, message: route && route.message || `No route is available to mining belt system ${systemID}.` };
    }
    miningEscortTarget = {
      success: true,
      stationID: Number(miningOperation.homeStationID),
      systemID,
      beltID,
      groupKey,
      requiredTier,
      fitTier: Number(fitProfile.maxSiteDifficulty) || 0,
      hops: Number(route.hops) || 0,
      risk: route.risk || null,
    };
  }
  const priorOperation = getOperation(bot.characterID);
  const failedAnomalySites = (Array.isArray(priorOperation && priorOperation.failedAnomalySites)
    ? priorOperation.failedAnomalySites
    : []).filter((entry) => Number(entry && entry.failedAtMs) > Date.now() - 60 * 60 * 1000);
  const defensiveTargetID = normalizePositiveInteger(options.defensiveTargetID);
  // Territory Map dispatch: patrol a chosen system, based at a station there.
  const patrolSystemID = !defensiveTargetID && !miningEscortTarget ? normalizePositiveInteger(options.patrolSystemID) : 0;
  let patrolTarget = null;
  if (patrolSystemID) {
    const route = getSpace().previewSystemRoute(bot, patrolSystemID);
    if (!route || route.success !== true) {
      return { success: false, message: route && route.message || `No route is available to system ${patrolSystemID}.` };
    }
    patrolTarget = { success: true, stationID: normalizePositiveInteger(options.patrolStationID), systemID: patrolSystemID,
      hops: route.hops, risk: route.risk, mode: "belt",
      // Defending a structure: the patrol holds on its grid.
      ...(normalizePositiveInteger(options.patrolStructureID) ? { patrolEntityID: normalizePositiveInteger(options.patrolStructureID) } : {}) };
    if (normalizedMode === "gate-camp") {
      // Camp one of the system's stargates, spread across pilots.
      const gates = (worldData.getStargatesForSystem(patrolSystemID) || [])
        .map((gate) => normalizePositiveInteger(gate.itemID || gate.stargateID)).filter(Boolean).sort((a, b) => a - b);
      if (!gates.length) return { success: false, message: `System ${patrolSystemID} has no stargates to camp.` };
      patrolTarget = { ...patrolTarget, mode: "gate-camp", patrolEntityID: gates[Number(bot.characterID) % gates.length] };
    }
    if (!patrolTarget.stationID) return { success: false, message: "A station in the patrol system is required." };
  }
  const anomalyTarget = !defensiveTargetID && !miningEscortTarget && !patrolSystemID && normalizedMode === "security"
    ? combat.findNearestCombatAnomalyBase(bot, fitProfile, 20, {
      // Ratters look for sites around home first.
      originSystemID: homeCombatOrigin(bot),
      // Capitals rat outside high security space only.
      maxSecurity: (() => { try { return require("./playerBotCapitalRuntime").anyCapital(fitProfile && fitProfile.hullTypeID) ? 0.45 : 0; } catch (_) { return 0; } })(),
      excludedSiteInstanceIDs: failedAnomalySites.map((entry) => Number(entry.siteInstanceID)).filter(Boolean),
      targetDifficulty: require("./playerBotCombatProgressRuntime")
        .getNextSiteDifficulty(bot.characterID, fitProfile && fitProfile.maxSiteDifficulty),
    })
    : { success: false };
  const warTarget = !defensiveTargetID && !miningEscortTarget && normalizedMode === "war" ? combat.findNearestWarBase(bot) : { success: false };
  const conflictTarget = !defensiveTargetID && !miningEscortTarget && normalizedMode === "nullsec-conflict"
    ? combat.findNearestNullsecConflictBase(bot)
    : { success: false };
  let target;
  if (defensiveTargetID) {
    const currentSystemID = Number((getCharacterRecord(bot.characterID) || {}).solarSystemID) || 0;
    const stationID = findThreatEvacuationStation(bot);
    target = stationID && currentSystemID
      ? { success: true, stationID, systemID: currentSystemID, hops: 0, risk: null, mode: "defensive-response" }
      : { success: false, message: "Could not determine a safe station for the defensive response." };
  } else if (miningEscortTarget) target = miningEscortTarget;
  else if (patrolTarget) target = patrolTarget;
  else if (normalizedMode === "nullsec-conflict") target = conflictTarget;
  else if (normalizedMode === "piracy") target = combat.findNearestPirateBase(bot);
  else if (normalizedMode === "gate-camp") target = require("./playerBotHomeBaseRuntime").gateCampBase(bot);
  else if (normalizedMode === "war") target = warTarget;
  else if (anomalyTarget.success) target = anomalyTarget;
  else {
    const currentSystemID = Number((getCharacterRecord(bot.characterID) || {}).solarSystemID) || 0;
    const localStation = (worldData.getStationsForSystem(currentSystemID) || [])[0];
    target = localStation && (worldData.getAsteroidBeltsForSystem(currentSystemID) || []).length
      ? { success: true, stationID: Number(localStation.stationID), systemID: currentSystemID, hops: 0, risk: null, mode: "belt" }
      : { success: false, message: `${anomalyTarget.message || "No suitable local patrol site"}; no local asteroid belt is available.` };
  }
  if (!target.success) return { success: false, message: target.message };
  const operation = baseOperation("combat", bot, {
    stage: defensiveTargetID ? "engage" : "to-home",
    mode: normalizedMode,
    combatHullTypeID: Number(fitProfile && fitProfile.hullTypeID) || null,
    homeStationID: target.stationID,
    // Start combat salvage at the local base. Regional buyer routing can move
    // actual cargo; empty holds should not trigger a trip to a central hub.
    marketStationID: normalizePositiveInteger(target.stationID) || hubStationID,
    optimizeMarketDestination: true,
    targetSystemID: target.systemID,
    patrolEntityID: Number(target.patrolEntityID) || null,
    targetFactionKey: target.factionKey || null,
    siteFactionKey: target.siteFactionKey || null,
    siteInstanceID: Number(target.siteInstanceID) || null,
    siteID: Number(target.siteID) || null,
    siteDifficulty: Number(target.siteDifficulty) || null,
    siteLabel: target.siteLabel || null,
    siteMaxWaveHostiles: Number(target.encounterLoad && target.encounterLoad.maxWaveHostiles) || 0,
    siteMaxWaveThreatScore: Number(target.encounterLoad && target.encounterLoad.maxWaveThreatScore) || 0,
    siteWaveCount: Number(target.encounterLoad && target.encounterLoad.waveCount) || 0,
    failedAnomalySites: failedAnomalySites.slice(-32),
    maxSiteDifficulty: Number(fitProfile && fitProfile.maxSiteDifficulty) || 0,
    maxWaveHostiles: Number(fitProfile && fitProfile.maxWaveHostiles) || 0,
    maxSiteWaves: Number(fitProfile && fitProfile.maxSiteWaves) || 0,
    requiredDroneTypes: (fitProfile && fitProfile.droneTypeIDs || []).map(Number),
    droneDamageTypeByID: { ...(fitProfile && fitProfile.droneDamageTypeByID || {}) },
    combatDroneTypeID: Number(target.combatDroneTypeID) || null,
    combatDroneDamageType: target.combatDroneDamageType || null,
    combatDroneCount: Number(target.combatDroneCount) || null,
    requiredModuleTypes: (fitProfile && fitProfile.moduleTypeIDs || []).map(Number),
    siteCompleted: false,
    siteIncomplete: false,
    siteHandedOff: false,
    siteRetryCount: 0,
    plannedRouteHops: Number(target.hops) || 0,
    routeRisk: target.risk || null,
    beltID: miningEscortTarget ? miningEscortTarget.beltID : null,
    miningEscortForCharacterID: miningEscortForCharacterID || null,
    miningEscortGroupKey: miningEscortTarget && miningEscortTarget.groupKey || null,
    miningEscortSystemID: miningEscortTarget && miningEscortTarget.systemID || null,
    miningEscortBeltID: miningEscortTarget && miningEscortTarget.beltID || null,
    miningEscortRequiredTier: miningEscortTarget && miningEscortTarget.requiredTier || null,
    miningEscortFitTier: miningEscortTarget && miningEscortTarget.fitTier || null,
    targetID: null,
    defensiveTargetID: defensiveTargetID || null,
    defensiveThreatAtMs: defensiveTargetID ? Date.now() : null,
    emptySinceAt: defensiveTargetID ? Date.now() : 0,
    tripStartedAt: defensiveTargetID ? Date.now() : 0,
    targetLabel: null,
    lastDestroyedTargetID: null,
    kills: 0,
    unitsSold: 0,
    unitsListed: 0,
    proceeds: 0,
    brokerFees: 0,
    spent: 0,
    startingBalance: Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0,
    maxTripMs: 15 * 60 * 1000,
    autonomous: options.autonomous === true,
  });
  record(operation, defensiveTargetID
    ? `Responding immediately to legally engageable attacker ${defensiveTargetID}; the live combat fit and opponent strength are rechecked before drones launch.`
    : miningEscortTarget
    ? `Security escort for mining belt ${miningEscortTarget.beltID} in system ${miningEscortTarget.systemID}; fit tier ${miningEscortTarget.fitTier}, risk requires tier ${miningEscortTarget.requiredTier}.`
    : target.siteInstanceID
    ? `Preparing to clear combat anomaly ${target.siteLabel} (tier ${target.siteDifficulty}, ${target.siteFactionKey || "unknown NPC faction"}) in system ${operation.targetSystemID}.`
    : `${normalizedMode === "piracy" ? "Piracy" : normalizedMode === "war" ? "War" : normalizedMode === "nullsec-conflict" ? "Null-sec structure conflict" : "Security"} patrol preparing for system ${operation.targetSystemID}${operation.plannedRouteHops ? ` (${operation.plannedRouteHops} jumps)` : ""}.`);
  saveOperation(operation);
  if (normalizedMode === "piracy" && !defensiveTargetID) combat.recordPatrolDeployment(operation);
  if (defensiveTargetID) wakeThreatenedBot(bot.characterID, "immediate defensive combat");
  return { success: true, operation, message: target.siteInstanceID
    ? `${bot.characterName} will clear ${target.siteLabel} (tier ${target.siteDifficulty}) in system ${operation.targetSystemID}, recover the loot and sell it outside Jita.`
    : `${bot.characterName} will run a ${normalizedMode === "nullsec-conflict" ? "null-sec structure conflict" : normalizedMode} patrol in system ${operation.targetSystemID} (operation ${operation.operationID}).` };
}

function startSovereignty(botQuery, objective = null, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  if (!bot || bot.specialty !== "sovereignty") {
    return { success: false, message: `${bot ? bot.characterName : "The selected bot"} is not in the sovereignty specialty.` };
  }
  const sovereignty = require("./playerBotSovereigntyRuntime");
  const currentObjective = sovereignty.findSovereigntyObjective(bot);
  const objectiveID = (entry) => Number(entry && (entry.nodeID || entry.targetID)) || 0;
  const selected = objective && currentObjective && objectiveID(objective) === objectiveID(currentObjective)
    ? currentObjective
    : currentObjective;
  if (!selected) return { success: false, message: "No reachable sovereignty campaign or unclaimed neutral Hub is available to this alliance." };
  if (nextShipUpgrade(bot, "sovereignty") || !hasRoleShipFit(bot, "sovereignty")) {
    return { success: false, message: `${bot.characterName} needs the Entosis Link sovereignty fit before starting an Entosis operation.` };
  }
  if (selected.kind === "neutral-hub" && sovereignty.getNeutralHubState({
    targetID: selected.targetID,
    nodeID: selected.targetID,
    systemID: selected.systemID,
    allianceID: selected.allianceID,
  }).status !== "neutral") {
    return { success: false, message: `Neutral Sovereignty Hub ${selected.targetID} is no longer available.` };
  }
  const character = getCharacterRecord(bot.characterID) || {};
  const currentStationID = normalizePositiveInteger(character.stationID || character.structureID);
  const homeStationID = currentStationID ||
    Number((worldData.getStationsForSystem(Number(character.solarSystemID) || 0) || [])[0]?.itemID) ||
    hubStationFor(bot);
  const operation = baseOperation("sovereignty", bot, {
    stage: "to-system",
    mode: selected.kind === "neutral-hub" ? "initial-claim" : "campaign-support",
    objectiveKind: selected.kind === "neutral-hub" ? "neutral-hub" : "command-node",
    allianceID: selected.allianceID,
    systemID: selected.systemID,
    sourceSystemID: selected.sourceSystemID,
    nodeID: selected.nodeID || selected.targetID,
    targetID: selected.targetID || selected.nodeID,
    campaignTargetID: selected.campaignTargetID,
    campaignEpoch: selected.campaignEpoch,
    homeStationID,
    linkModuleID: null,
    startedAtMs: Date.now(),
    maxOperationMs: 60 * 60 * 1000,
    plannedRouteHops: Number(selected.hops) || 0,
    routeRisk: selected.routeRisk || null,
    autonomous: options.autonomous === true,
  });
  record(operation, selected.kind === "neutral-hub"
    ? `Queued an authority-backed Entosis attempt on neutral Sovereignty Hub ${selected.targetID} for alliance ${selected.allianceID}.`
    : `Queued Entosis participation in active campaign ${selected.campaignTargetID} at command node ${selected.nodeID}.`);
  saveOperation(operation);
  return { success: true, operation, message: selected.kind === "neutral-hub"
    ? `${bot.characterName} will attempt to claim neutral Sovereignty Hub ${selected.targetID} for alliance ${selected.allianceID}, subject to normal Entosis capture rules.`
    : `${bot.characterName} will join active sovereignty campaign ${selected.campaignTargetID} at command node ${selected.nodeID}.` };
}

function startStructureDeployment(botQuery, itemID, systemID = null, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  return require("./playerBotStructureRuntime").start(bot, itemID, systemID, {
    ...options,
    operationTools: { assertCanStart, baseOperation, record, saveOperation },
  });
}

function startStructureProcurement(botQuery, plan, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  return require("./playerBotStructureRuntime").startProcurement(bot, plan, {
    baseOperation,
    record,
    saveOperation,
  });
}

function startStructureCoreInstall(botQuery, plan, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  return require("./playerBotStructureRuntime").startCoreInstall(bot, plan, {
    baseOperation,
    record,
    saveOperation,
  });
}

function startStructureServiceProvision(botQuery, plan, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  const refusal = assertCanStart(bot);
  if (refusal) return { success: false, message: refusal };
  const result = require("./playerBotStructureRuntime").startStructureServiceProvision(bot, plan, {
    baseOperation,
    record,
    saveOperation,
  });
  if (result.success && options.autonomous === true) {
    result.operation.autonomous = true;
    saveOperation(result.operation);
  }
  return result;
}

function requestSafeOperationStop(operation, bot, reason, forCapacity = false) {
  if (!bot || !operation) return { success: false, reason: "bot-or-operation-missing" };
  if (operation.routeTaskID) {
    const task = getTasks().getTask(operation.routeTaskID);
    if (task && ["queued", "leased"].includes(task.status)) getTasks().cancelTask(task.taskID, { flush: false });
    operation.routeTaskID = null;
  }
  if (operation.kind === "combat") {
    require("./playerBotCombatRuntime").requestSafeRetreat(operation, bot, reason);
  } else if (operation.kind === "sovereignty") {
    operation.withdrawRequested = true;
    operation.withdrawReason = String(reason).slice(0, 240);
    operation.deactivationRequested = false;
    if (operation.stage !== "scoring") operation.stage = "return";
  } else if (operation.kind === "alliance-courier") {
    const contract = require("../contracts/contractRuntimeState").getContractRecord(Number(operation.contractID));
    const accepted = contract && Number(contract.status) === 1 && Number(contract.acceptorID) === Number(bot.characterID);
    if (!accepted && !operation.pendingContractAction) {
      operation.stage = "cancelled";
    } else {
      operation.completeBeforeStop = true;
    }
  } else if (operation.kind === "agent-mission") {
    if (!["share", "turn-in"].includes(operation.stage)) {
      operation.stage = "withdraw";
      operation.withdrawReason = String(reason).slice(0, 240);
    }
  }
  operation.status = "active";
  operation.loadSheddingPaused = false;
  delete operation.loadSheddingPausedAtMs;
  delete operation.loadSheddingPauseReason;
  operation.loadSheddingPauseRequested = forCapacity;
  if (forCapacity) {
    operation.loadSheddingPauseRequestedReason = String(reason).slice(0, 200);
    record(operation, `${reason} The ship is completing a safe withdrawal through the normal game authorities.`);
  } else {
    delete operation.loadSheddingPauseRequestedReason;
    operation.operatorStopRequested = true;
    record(operation, `${reason} The ship will return through the normal game authorities before the operation ends.`);
  }
  (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
  require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID).catch((error) =>
    require("../../utils/logger").warn(`[PlayerBots] Could not wake safe withdrawal for ${operation.operationID}: ${error.message}`));
  return { success: true, operation, graceful: true };
}

function findThreatEvacuationStation(bot, options = {}) {
  const character = getCharacterRecord(bot.characterID) || {};
  const economy = require("./playerBotEconomyRuntime");
  const currentSystemID = normalizePositiveInteger(character.solarSystemID);
  const shipTypeID = normalizePositiveInteger(character.shipTypeID || (bot && bot.shipTypeID));
  const capitalRestricted = isRestrictedCapitalHull(shipTypeID);
  const excludeID = normalizePositiveInteger(options && options.excludeStationID);
  const stationAllowedForShip = (sid) => {
    const id = normalizePositiveInteger(sid);
    if (!id || (excludeID && id === excludeID) || economy.isJitaStation(id)) return false;
    if (!canShipDockAtStationID(id, shipTypeID, bot)) return false;
    if (capitalRestricted && stationSecurityOf(id) >= 0.45) return false;
    return true;
  };
  try {
    const repair = require("./playerBotCombatRuntime").findNearestRepairStation(bot, 64, { excludeJita: true });
    if (repair && repair.success && stationAllowedForShip(repair.stationID)) return Number(repair.stationID);
  } catch (_) {
    // Fall through to a supported local NPC station.
  }
  const localStations = typeof worldData.getStationsForSystem === "function"
    ? worldData.getStationsForSystem(currentSystemID)
    : [];
  const localStation = (localStations || [])
    .map((station) => Number(station.stationID || station.itemID))
    .filter((stationID) => stationAllowedForShip(stationID))
    .sort((left, right) => left - right)[0];
  if (localStation) return localStation;
  const currentStation = normalizePositiveInteger(character.stationID || character.structureID);
  if (stationAllowedForShip(currentStation)) return currentStation;
  if (capitalRestricted) {
    const fallback = capitalSafeFallbackStation(bot, shipTypeID, excludeID);
    return fallback && (!excludeID || fallback !== excludeID) ? fallback : 0;
  }
  const hub = normalizePositiveInteger(hubStationFor(bot));
  return hub && (!excludeID || hub !== excludeID) ? hub : 0;
}

async function repairShipInStation(bot, stationID) {
  try {
    const session = getSpace().getActorSession(bot);
    const shipID = normalizePositiveInteger(session && session.shipID);
    if (!shipID) return { repaired: false };
    const repairRuntime = require("../station/repairRuntime");
    const quote = repairRuntime.buildRepairQuotesForSelection(session, [shipID]);
    if (!quote || !quote.success || !quote.data) return { repaired: false };
    const rows = (quote.data.groupedQuotes && quote.data.groupedQuotes.get(shipID)) || [];
    const hasDamage = rows.some((row) => Number(row && row.damage) > 0);
    const amount = Math.round(rows.reduce((total, row) =>
      total + Math.ceil(Number(row.damage) || 0) * (Number(row.costToRepairOneUnitOfDamage) || 0), 0) * 100) / 100;
    if (!hasDamage && !(amount > 0)) return { repaired: false };
    if (amount > 0) {
      const balance = Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
      if (amount > balance) return { repaired: false };
    }
    await new (require("../station/repairService"))().Handle_RepairItems([[shipID], amount], session);
    return { repaired: true, amount, stationID };
  } catch (_) {
    return { repaired: false };
  }
}

async function advanceThreatRetreat(operation, bot) {
  if (!operation.threatRetreat) return { delayMs: STEP_DELAY_MS };
  const character = getCharacterRecord(bot.characterID) || {};
  const dockedStationID = normalizePositiveInteger(character.stationID || character.structureID);
  if (dockedStationID) {
    const targetID = Number(operation.threatRetreat.attackerEntityID) || 0;
    const resumeStatus = operation.threatRetreat.resumeStatus;
    delete operation.threatRetreat;
    // A combat pilot that docked with empty guns takes on ammunition here.
    try {
      const rearmed = await require("./playerBotRearmRuntime").rearm(bot);
      if (rearmed.needed) record(operation, rearmed.message);
    } catch (_) { /* resumes with what it has */ }
    try {
      const repaired = await repairShipInStation(bot, dockedStationID);
      if (repaired && repaired.repaired) {
        record(operation, `Repaired ship at station ${dockedStationID}${repaired.amount > 0 ? ` for ${repaired.amount.toFixed(0)} ISK` : ""}.`);
      }
    } catch (_) { /* best effort station repair */ }
    if (operation.kind === "threat-retreat") {
      return await (typeof finishDurable === "function" ? finishDurable : finish)(operation, `Evacuated to station ${dockedStationID} after incoming aggression from ${targetID || "an unknown attacker"}.`);
    }
    operation.routeTaskID = null;
    if (resumeStatus) operation.status = resumeStatus;
    record(operation, `Reached station ${dockedStationID} to get clear of an incoming attacker; the interrupted operation is safely resuming.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
    return { delayMs: 1_000 };
  }
  const existingRetreatDestID = normalizePositiveInteger(operation.threatRetreat.destinationStationID);
  if (existingRetreatDestID >= 1_000_000_000) {
    const shipTypeID = normalizePositiveInteger(character.shipTypeID || (bot && bot.shipTypeID));
    if (shipTypeID && !canShipDockAtStationID(existingRetreatDestID, shipTypeID, bot)) {
      return await rerouteUndockableStation(operation, bot, existingRetreatDestID, "SHIP_TOO_LARGE_FOR_STRUCTURE");
    }
  }
  if (Number(operation.threatRetreat.retryAtMs) > Date.now()) {
    return { delayMs: Math.min(30_000, Number(operation.threatRetreat.retryAtMs) - Date.now()) };
  }
  if (!normalizePositiveInteger(operation.threatRetreat.destinationStationID)) {
    operation.threatRetreat.destinationStationID = findThreatEvacuationStation(bot);
    if (!operation.threatRetreat.destinationStationID) {
      operation.threatRetreat.retryAtMs = Date.now() + 5_000;
      record(operation, "Incoming aggression detected; no reachable station is available yet, retrying the evacuation route shortly.");
      await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
      return { delayMs: 5_000 };
    }
    operation.routeTaskID = null;
    record(operation, `Incoming aggression detected; abandoning the current route and evacuating to station ${operation.threatRetreat.destinationStationID}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  return await travelToStation(operation, bot, operation.threatRetreat.destinationStationID) || { delayMs: STEP_DELAY_MS };
}

function wakeThreatenedBot(characterID, reason) {
  require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(characterID, { immediate: true }).catch((error) =>
    require("../../utils/logger").warn(`[PlayerBots] Could not wake threat response char=${characterID} (${reason}): ${error.message}`));
}

// A retreat can still be waiting for its current execution owner to yield.
// Only consult that pilot's mailbox, and only for a live combat job.
function isEmergencyCombatRetreat(characterID, operation = peekOperation(characterID)) {
  return operation?.kind === "combat" && ACTIVE_STATUSES.has(operation.status) &&
    (Boolean(operation.emergencyRetreat) || interruptions.pending(characterID).pending?.kind === "retreat");
}

function setDefensiveCombatTarget(characterID, attackerEntityID, reason = "incoming aggression") {
  if (!interruptions.isApplying(characterID) && isEmergencyCombatRetreat(characterID)) return false;
  if (queueInterruption(characterID, { kind: "engage", attackerID: attackerEntityID, reason })) return true;
  const operation = getOperation(characterID);
  const id = normalizePositiveInteger(attackerEntityID);
  if (!operation || operation.kind !== "combat" || !ACTIVE_STATUSES.has(operation.status) || !id) return false;
  clearRouteTask(operation, { flush: false });
  operation.defensiveTargetID = id;
  operation.targetID = null;
  operation.pendingCombatAction = null;
  operation.defensiveThreatAtMs = Date.now();
  if (!operation.defensiveResumeStage && !["engage", "site-engage"].includes(operation.stage)) {
    operation.defensiveResumeStage = operation.stage;
    operation.stage = operation.siteInstanceID ? "site-engage" : "engage";
  }
  record(operation, `Incoming aggression from ${id}; checking live Crimewatch, fit strength, range and ship reserves for an immediate defensive response (${reason}).`);
  (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
  wakeThreatenedBot(characterID, "combat");
  return true;
}

async function setDefensiveCombatTargetDurable(characterID, attackerEntityID, reason = "incoming aggression") {
  beginFlushBatch();
  try {
    return setDefensiveCombatTarget(characterID, attackerEntityID, reason);
  } finally {
    await endFlushBatchDurable();
  }
}

function setMiningIncomingThreat(characterID, attackerEntityID, details = {}) {
  if (queueInterruption(characterID, { kind: "mining", attackerID: attackerEntityID, details })) return true;
  const operation = getOperation(characterID);
  const id = normalizePositiveInteger(attackerEntityID);
  if (!operation || operation.kind !== "mine" || !ACTIVE_STATUSES.has(operation.status) || !id) return false;
  clearRouteTask(operation, { flush: false });
  operation.incomingThreat = {
    attackerEntityID: id,
    attackerCharacterID: normalizePositiveInteger(details.attackerCharacterID) || null,
    attackerName: String(details.attackerName || "").slice(0, 80),
    escortCharacterID: normalizePositiveInteger(details.escortCharacterID) || null,
    receivedAtMs: Number(details.receivedAtMs) || Date.now(),
    action: ["escort", "defend"].includes(details.action) ? details.action : "retreat",
  };
  const bot = resolveBotByID(characterID);
  if (bot) getSpace().stopMining(bot);
  if (operation.incomingThreat.action === "retreat") {
    operation.stage = "return";
    operation.threatReturnStationID = minerEvacuationStation(operation, bot);
    operation.dangerousBelts = { ...(operation.dangerousBelts || {}), [String(operation.beltID)]: Date.now() };
  }
  record(operation, operation.incomingThreat.action === "escort"
    ? `Incoming hostile ship ${id}; mining lasers paused while security escort ${operation.incomingThreat.escortCharacterID} responds.`
    : operation.incomingThreat.action === "defend"
      ? `Attacked by ${operation.incomingThreat.attackerName || id}; lasers off, combat drones out, calling for help.`
      : `Incoming hostile ship ${id}; nothing to fight with or tank too low, so mining lasers stop and the ship returns to station.`);
  (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
  wakeThreatenedBot(characterID, "mining");
  return true;
}

function requestThreatRetreat(characterID, attackerEntityID, reason = "the ship cannot safely fight") {
  const id = normalizePositiveInteger(characterID);
  const bot = resolveBotByID(id);
  if (!bot) return { success: false, message: "Threatened bot is no longer in the roster." };
  // An explorer in wormhole space has no station to run to: a stranded one
  // filaments out at its next step, one working a chain heads home through it.
  const current = getOperation(id);
  if (current && current.kind === "explore" && ACTIVE_STATUSES.has(current.status) &&
      require("./playerBotExplorationRuntime").noteThreat(current, reason)) {
    record(current, `Hostile in wormhole space (${reason}); ${current.stage === "stranded" ? "using a filament if one is aboard" : "heading home"}.`);
    (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(current);
    return { success: true, queued: false, message: current.stage === "stranded" ? "Stranded explorer will filament out." : "Explorer heads home." };
  }
  // A duplicate must not cancel a running step or discard its destination.
  // New threats and pending mailbox priorities still need normal arbitration.
  const combatReason = `Incoming aggression from ${attackerEntityID || "an unknown attacker"}; ${reason}.`;
  if (current?.status === "active" && !interruptions.hasPending(id)) {
    const retreat = current.threatRetreat;
    const sameThreat = retreat && current.kind !== "combat" && current.kind !== "mine" &&
      Number(retreat.attackerEntityID) === Number(attackerEntityID) &&
      retreat.reason === String(reason).slice(0, 200);
    const sameCombatReturn = current.kind === "combat" && current.stage === "return" &&
      current.emergencyRetreat && current.withdrawRequested && normalizePositiveInteger(current.homeStationID) &&
      current.withdrawReason === combatReason.slice(0, 240);
    if (sameThreat || sameCombatReturn) {
      return { success: true, operation: current, message: `${bot.characterName} is already evacuating.` };
    }
  }
  if (queueInterruption(id, { kind: "retreat", attackerID: attackerEntityID, reason })) {
    return { success: true, queued: interruptions.hasPending(id), message: "Emergency intent recorded; settling the current step before navigation handoff." };
  }
  let operation = getOperation(id);
  if (operation && operation.kind === "combat" && ACTIVE_STATUSES.has(operation.status)) {
    clearRouteTask(operation, { flush: false });
    operation.emergencyRetreat = true;
    operation.emergencyDepartureOrderedAt = null;
    const safeStationID = findThreatEvacuationStation(bot);
    if (safeStationID) {
      operation.homeStationID = safeStationID;
      operation.marketStationID = safeStationID;
      operation.routeTaskID = null;
    }
    require("./playerBotCombatRuntime").requestSafeRetreat(operation, bot, combatReason);
    (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
  } else if (operation && operation.kind === "mine" && ACTIVE_STATUSES.has(operation.status)) {
    return setMiningIncomingThreat(id, attackerEntityID, { action: "retreat", receivedAtMs: Date.now() });
  } else {
    if (!operation || (!ACTIVE_STATUSES.has(operation.status) && !operation.pending &&
        !["review", "blocked"].includes(operation.status))) {
      operation = baseOperation("threat-retreat", bot, { stage: "retreat" });
    }
    if (operation.routeTaskID) {
      const task = getTasks().getTask(operation.routeTaskID);
      if (task && ["queued", "leased"].includes(task.status)) getTasks().cancelTask(task.taskID, { flush: false });
      operation.routeTaskID = null;
    }
    operation.threatRetreat = {
      resumeStatus: operation.threatRetreat?.resumeStatus ||
        (!ACTIVE_STATUSES.has(operation.status) ? operation.status : null),
      attackerEntityID: normalizePositiveInteger(attackerEntityID) || null,
      reason: String(reason).slice(0, 200),
      requestedAtMs: Date.now(),
      destinationStationID: null,
      retryAtMs: 0,
    };
    operation.status = "active";
    record(operation, `Incoming aggression from ${attackerEntityID || "an unknown attacker"}; ${reason}. Evacuating through normal navigation and docking authorities.`);
    (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
  }
  wakeThreatenedBot(id, "evacuation");
  return { success: true, operation, message: `${bot.characterName} is evacuating from the hostile grid.` };
}

async function requestThreatRetreatDurable(characterID, attackerEntityID, reason = "the ship cannot safely fight") {
  beginFlushBatch();
  try {
    return requestThreatRetreat(characterID, attackerEntityID, reason);
  } finally {
    await endFlushBatchDurable();
  }
}

function stopOperation(botQuery) {
  const bot = getPlayerBots().resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique playerbot found with that name: ${botQuery}.` };
  // A first plan can still be waiting before an operation exists.
  localUpgradeWaits.delete(Number(bot.characterID));
  if (!interruptions.isApplying(bot.characterID) && interruptions.isBusy(bot.characterID)) {
    queueInterruption(bot.characterID, { kind: "stop" });
    return { success: true, queued: true, message: "Stop recorded; the current committed action will settle before stopping." };
  }
  const operation = getOperation(bot.characterID);
  if (!operation || (!["active", "holding", "blocked", "review"].includes(operation.status) &&
      operation.loadSheddingPaused !== true)) {
    return { success: true, message: `${bot.characterName} has no active operation.` };
  }
  if (operation.kind === "pi-collect" &&
      (Number(operation.containerID) > 0 || operation.exportAttempt)) {
    return {
      success: false,
      operation,
      message: `PI collection ${operation.operationID} cannot be stopped while launch container ${operation.containerID || "result pending"} is outstanding. The bot will keep working until it collects the cargo or reconciles the launch.`,
    };
  }
  if (operation.kind === "structure-deployment" && operation.pendingDeployment) {
    return {
      success: false,
      operation,
      message: `Structure package ${operation.itemID} is being reconciled with the deployment authority; do not issue a second deployment or stop until this step resolves.`,
    };
  }
  if (operation.kind === "alliance-founding" && operation.pendingFounding &&
      require("../corporation/allianceFoundingState").getPendingAllianceFounding(Number(operation.corporationID))) {
    return {
      success: false,
      operation,
      message: `Alliance founding for corporation ${operation.corporationID} is being reconciled by the durable corporation authority; do not stop it or issue a second founding request until it resolves.`,
    };
  }
  if (operation.kind === "agent-mission" && operation.sequence) {
    const result = requestSafeOperationStop(operation, bot, "Agent work stopped by an operator.", false);
    return { success: result.success, operation, message: "The pilot will return safely or finish a turn-in already underway." };
  }
  if (["combat", "sovereignty", "alliance-courier"].includes(operation.kind)) {
    const result = requestSafeOperationStop(
      operation,
      bot,
      "Operation stopped by an operator.",
      false,
    );
    return {
      success: result.success,
      operation,
      message: operation.kind === "alliance-courier"
        ? `Operation ${operation.operationID} for ${bot.characterName} is stopping safely; an accepted courier package will be delivered before the operation ends.`
        : `Operation ${operation.operationID} for ${bot.characterName} is withdrawing safely; combat drones will return and an active Entosis cycle will finish before warp.`,
    };
  }
  if (operation.kind === "fleet-duty" && ACTIVE_STATUSES.has(operation.status)) {
    operation.stopRequested = true;
    operation.stopReason = operation.stopReason || "Stopped by an operator.";
    record(operation, `${operation.stopReason} Recalling drones before leaving the fleet's work.`);
    (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
    require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID).catch((error) =>
      require("../../utils/logger").warn(`[PlayerBots] Could not wake fleet duty stop char=${bot.characterID}: ${error.message}`));
    return {
      success: true,
      operation,
      graceful: true,
      message: `${bot.characterName} is recalling drones and leaving fleet duty.`,
    };
  }
  if (operation.kind === "fleet-attack") {
    const result = requestFleetAttackStop(bot.characterName);
    return {
      success: result.success,
      operation,
      graceful: true,
      message: `${bot.characterName} is recalling combat drones and returning to its home station before the attack ends.`,
    };
  }
  if (operation.routeTaskID) {
    const task = getTasks().getTask(operation.routeTaskID);
    if (task && (task.status === "queued" ||
        operation.kind === "fleet-follow" && task.status === "leased")) {
      getTasks().cancelTask(task.taskID, { flush: false });
    }
  }
  try {
    if (operation.kind === "mine") getSpace().stopMining(bot);
  } catch (error) {
    // The ship may already be docked; nothing to deactivate.
  }
  operation.status = "stopped";
  operation.loadSheddingPaused = false;
  delete operation.loadSheddingPausedAtMs;
  delete operation.loadSheddingPauseReason;
  record(operation, "Operation stopped by an operator. Cargo and inventory are preserved.");
  (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
  try {
    require("./playerBotAutonomyRuntime").wakeDirectorThinkStep(bot.characterID).catch((error) =>
      require("../../utils/logger").warn(
        `[PlayerBots] Could not wake ${bot.characterName}'s next independent decision: ${error.message}`,
      ));
  } catch (error) {
    // The operation runtime is also used before the durable scheduler starts.
  }
  return { success: true, message: `Operation ${operation.operationID} for ${bot.characterName} stopped at ${operation.stage}.` };
}

function startCapsuleRecovery(botQuery, options = {}) {
  const bot = getPlayerBots().resolveBot(botQuery);
  if (!bot) return { success: false, deferred: true, message: `No unique playerbot found with that name: ${botQuery}.` };
  const character = getCharacterRecord(bot.characterID) || {};
  if (Number(character.shipTypeID) !== 670) {
    return { success: false, skipped: true, message: `${bot.characterName} is not in a capsule.` };
  }

  // Capsule recovery may replace an earlier upgrade before its next scheduled
  // step. Reconcile any stipend reservation at that boundary so a lost hull
  // cannot strand the pilot's war budget between operation IDs.
  try {
    require("./playerBotWarMobilizationRuntime")
      .reconcileOrphanedUpgradeReservation(bot);
  } catch (error) {
    require("../../utils/logger").warn(
      `[PlayerBots] Could not reconcile ${bot.characterName}'s war ship reservation during capsule recovery: ${String(error && error.message || error).slice(0, 180)}.`,
    );
  }

  const current = getOperation(bot.characterID);
  if (current && current.kind === "upgrade" && ACTIVE_STATUSES.has(current.status)) {
    return { success: true, existing: true, operation: current,
      message: `${bot.characterName} is already recovering a ship through ${current.operationID}.` };
  }
  if (current && current.pending) {
    return { success: false, deferred: true,
      message: `${bot.characterName}'s ${current.kind} operation has an unresolved authority action; preserving it before ship recovery.` };
  }
  const cycle = require("./playerBotIndustryCycleRuntime").getCycle(bot.characterID);
  if (cycle && (["active", "holding", "review"].includes(cycle.status) || cycle.pending)) {
    return { success: false, deferred: true,
      message: `${bot.characterName}'s industry cycle is reconciling a job; capsule recovery will retry without interrupting production.` };
  }

  // A ship already in the hangar where it is docked comes first.
  if (!current || !ACTIVE_STATUSES.has(current.status)) {
    const spare = boardSpareShip(bot);
    if (spare.success) return { success: true, existing: true, boardedSpare: true, message: `${bot.characterName} boarded a spare ship (${spare.shipTypeID}) from its hangar.` };
  }
  const role = ["security", "piracy", "sovereignty"].includes(bot.specialty)
    ? bot.specialty
    : "mining";
  const rung = nextShipUpgrade(bot, role);
  if (!rung) {
    return { success: false, deferred: true,
      message: `${bot.characterName} has no skill-eligible replacement hull on the ${role} ladder.` };
  }
  const balance = Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
  const requiredRecoveryBalance = typeof getPlanningUpgradeBalance === "function"
    ? getPlanningUpgradeBalance(rung, bot)
    : getRequiredUpgradeBalance(rung, bot);
  if (!Number.isFinite(requiredRecoveryBalance)) {
    return { success: false, deferred: true,
      message: `${bot.characterName}'s capsule recovery pricing snapshot is warming; retrying next pass.` };
  }
  if (balance < requiredRecoveryBalance) {
    return { success: false, deferred: true,
      message: `${bot.characterName} needs ${requiredRecoveryBalance.toLocaleString("en-US")} ISK for capsule recovery; wallet has ${balance.toFixed(2)} ISK.` };
  }

  if (current && ["active", "holding", "review", "blocked"].includes(current.status)) {
    // Combat, sovereignty and accepted courier work must finish their existing
    // safe withdrawal/delivery protocol; replacing those operations would
    // discard a live site or a package controlled by another authority.
    if (["combat", "sovereignty", "alliance-courier", "structure-deployment",
      "structure-procurement", "structure-core-install", "structure-service-provision",
      "alliance-founding"].includes(current.kind)) {
      return { success: false, deferred: true,
        message: `${bot.characterName}'s ${current.kind} operation is reconciling a protected action; ship recovery will retry after it reaches a safe checkpoint.` };
    }
    const stopped = stopOperation(bot.characterName);
    if (!stopped.success) return { success: false, deferred: true, message: stopped.message };
    const afterStop = getOperation(bot.characterID);
    if (afterStop && ACTIVE_STATUSES.has(afterStop.status)) {
      return { success: false, deferred: true,
        message: `${bot.characterName}'s ${afterStop.kind} operation is completing a safe withdrawal before ship recovery.` };
    }
  }

  let marketStationID = 0;
  let plannedStation = undefined;
  const marketPlan = {};
  const planOptions = { autonomous: options.autonomous === true, maxSpend: requiredRecoveryBalance, marketPlan };
  if (options && typeof options.planMarketStation === "function") {
    plannedStation = options.planMarketStation(bot, rung, planOptions);
  } else {
    try {
      const director = require("./playerBotDirectorRuntime");
      if (director && typeof director.planDirectorUpgradeStation === "function") {
        plannedStation = director.planDirectorUpgradeStation(bot, rung, module.exports, planOptions);
      }
    } catch (_) { plannedStation = undefined; }
    if (plannedStation === undefined) {
      let economyForRecovery = null;
      try { economyForRecovery = require("./playerBotEconomyRuntime"); } catch (_) { economyForRecovery = null; }
      if (economyForRecovery && typeof economyForRecovery.getUpgradePlanningCandidates === "function") {
        plannedStation = findUpgradeMarketStation(bot, rung, null, { ...planOptions, planning: true });
      }
    }
  }
  if (plannedStation === null) {
    return { success: false, deferred: true,
      message: `${bot.characterName}'s capsule recovery market station snapshot is warming; retrying next pass.` };
  }
  marketStationID = normalizePositiveInteger(plannedStation) ||
    (planOptions.autonomous ? findUpgradeMarketStation(bot, rung, null, { ...planOptions, planning: true }) :
      findCapsuleRecoveryStation(bot, rung) || findUpgradeMarketStation(bot, rung));
  if (!normalizePositiveInteger(marketStationID)) {
    return { success: false, deferred: true,
      message: `${bot.characterName} has no reachable non-Jita market for the ${rung.name} recovery hull.` };
  }
  const recovery = startShipUpgrade(bot.characterName, role, {
    autonomous: options.autonomous === true,
    capsuleRecovery: true,
    marketStationID,
    marketPlan,
    maxSpend: requiredRecoveryBalance,
  });
  if (recovery.success) {
    recovery.operation.capsuleRecovery = true;
    recovery.operation.capsuleRecoveryReplacedOperationID = current && current.operationID || null;
    record(recovery.operation, `Capsule recovery replaces the lost hull with the skill-eligible ${rung.name}; the bot will resume normal director work after fitting.`);
    saveOperation(recovery.operation);
  }
  return recovery;
}

// A docked pilot in a capsule boards a ship it already owns in this hangar
// (an assembled hull first, the most valuable), before buying anything.
// Returns { success, shipTypeID } or { success: false }.
function boardSpareShip(bot) {
  const character = getCharacterRecord(bot && bot.characterID) || {};
  const stationID = normalizePositiveInteger(character.stationID || character.structureID);
  if (!stationID || Number(character.shipTypeID) !== 670) return { success: false };
  let hulls = [];
  try {
    const registry = require("../inventory/itemTypeRegistry");
    hulls = require("./playerBotInventoryRuntime").listHangar(bot, stationID)
      .map((item) => ({ item, type: registry.resolveItemByTypeID(Number(item.typeID)) || {} }))
      .filter(({ item, type }) => Number(type.categoryID) === 6 && ![29, 31, 237].includes(Number(type.groupID)) && Number(item.typeID) !== 670)
      .sort((left, right) => Number(right.item.singleton > 0) - Number(left.item.singleton > 0) ||
        (Number(right.type.basePrice) || 0) - (Number(left.type.basePrice) || 0));
  } catch (_) { hulls = []; }
  for (const { item } of hulls.slice(0, 3)) {
    const boarded = boardShip(bot, item);
    if (boarded && !boarded.error) return { success: true, shipTypeID: Number(item.typeID) };
  }
  return { success: false };
}

// A capsule in space whose ship recovery has to wait (funds, skills, a
// market) leaves the field: it drops unprotected work and docks at the
// nearest station (its home when the system has none). At most every five
// minutes a pilot. Combat, sovereignty and courier work run their own
// withdrawal and are left to it.
const capsuleShelterAt = new Map();
function shelterCapsule(bot) {
  const id = normalizePositiveInteger(bot && bot.characterID);
  const character = getCharacterRecord(id) || {};
  if (!id || Number(character.shipTypeID) !== 670 || normalizePositiveInteger(character.stationID || character.structureID)) return { success: false, reason: "not-a-capsule-in-space" };
  if (Date.now() - Number(capsuleShelterAt.get(id) || 0) < 5 * 60_000) return { success: false, reason: "tried-recently" };
  capsuleShelterAt.set(id, Date.now());
  if (capsuleShelterAt.size > 5_000) capsuleShelterAt.delete(capsuleShelterAt.keys().next().value);
  const current = getOperation(id);
  if (current && ACTIVE_STATUSES.has(current.status)) {
    if (current.kind === "relocate" || current.pending) return { success: false, reason: "already-moving" };
    if (["combat", "sovereignty", "alliance-courier", "structure-deployment", "structure-procurement",
      "structure-core-install", "structure-service-provision", "alliance-founding", "upgrade"].includes(current.kind)) {
      return { success: false, reason: "protected-work" };
    }
    const stopped = stopOperation(bot.characterName);
    if (!stopped.success) return { success: false, reason: "could-not-stop" };
  }
  const local = (worldData.getStationsForSystem(normalizePositiveInteger(character.solarSystemID)) || [])[0];
  let stationID = normalizePositiveInteger(local && (local.stationID || local.itemID));
  if (!stationID) {
    try { stationID = normalizePositiveInteger(require("./playerBotEconomyRuntime").getHubStationIDForBot(bot)); } catch (_) { stationID = 0; }
  }
  if (!stationID) return { success: false, reason: "no-station" };
  const result = startRelocation(bot.characterName, stationID);
  if (result && result.success) record(result.operation, "In a capsule: docking to get out of harm's way and into a ship.");
  return result || { success: false };
}

function pauseForCapacity(characterID, reason = "Playerbot work is queued to protect the game server.") {
  const id = normalizePositiveInteger(characterID);
  if (!id || runningBots.has(id)) return { success: false, reason: "action-in-progress" };
  const operation = getOperation(id);
  if (!operation || !ACTIVE_STATUSES.has(operation.status) || operation.pending) {
    return { success: false, reason: "operation-not-pausable" };
  }
  if (operation.kind === "pi-collect" &&
      (Number(operation.containerID) > 0 || operation.exportAttempt)) {
    return { success: false, reason: "pi-container-collection-must-finish" };
  }
  const bot = resolveBotByID(id);
  if (["combat", "sovereignty", "alliance-courier"].includes(operation.kind)) {
    return requestSafeOperationStop(operation, bot, String(reason), true);
  }
  if (operation.routeTaskID) {
    const task = getTasks().getTask(operation.routeTaskID);
    if (task && ["queued", "leased"].includes(task.status)) getTasks().cancelTask(task.taskID, { flush: false });
  }
  if (operation.kind === "mine" && bot) {
    try {
      getSpace().stopMining(bot);
    } catch (error) {
      // The bot may not have a live space actor while its durable operation is queued.
    }
  }
  operation.status = "stopped";
  operation.loadSheddingPaused = true;
  operation.loadSheddingPausedAtMs = Date.now();
  operation.loadSheddingPauseReason = String(reason).slice(0, 200);
  operation.routeTaskID = null;
  record(operation, `Paused for server capacity at ${operation.stage}; cargo and operation progress are preserved.`);
  (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
  return { success: true, operation };
}

async function pauseForCapacityDurable(characterID, reason = "Playerbot work is queued to protect the game server.") {
  beginFlushBatch();
  try {
    return pauseForCapacity(characterID, reason);
  } finally {
    await endFlushBatchDurable();
  }
}

function queueColonySetupForDirector(characterID, reason = "Planetary setup is waiting for a free setup slot.") {
  const id = normalizePositiveInteger(characterID);
  if (!id || runningBots.has(id)) return { success: false, reason: "action-in-progress" };
  const operation = getOperation(id);
  if (!operation || operation.kind !== "colony" || operation.pending ||
      !["active", "holding", "stopped"].includes(operation.status)) {
    return { success: false, reason: "colony-not-queueable" };
  }
  if (Number(operation.planetID) > 0 &&
      require("../planet/planetRuntimeStore").getColony(Number(operation.planetID), id)) {
    return { success: false, reason: "colony-already-established" };
  }
  if (operation.routeTaskID) {
    const task = getTasks().getTask(operation.routeTaskID);
    if (task && ["queued", "leased"].includes(task.status)) getTasks().cancelTask(task.taskID, { flush: false });
  }
  operation.status = "stopped";
  operation.loadSheddingPaused = false;
  delete operation.loadSheddingPausedAtMs;
  delete operation.loadSheddingPauseReason;
  operation.routeTaskID = null;
  operation.queuedForColonySetup = true;
  operation.queuedForColonySetupAtMs = Date.now();
  record(operation, `${reason} PI progress is preserved; this pilot can take other work until a setup slot opens.`);
  (typeof saveOperationAsyncFlush === "function" ? saveOperationAsyncFlush : saveOperation)(operation);
  return { success: true, operation };
}

function resumeOperation(botQuery) {
  const bot = getPlayerBots().resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique playerbot found with that name: ${botQuery}.` };
  const operation = getOperation(bot.characterID);
  if (runningBots.has(Number(bot.characterID))) return { success: false, message: `${bot.characterName} still has an action in progress; wait for it to finish.` };
  if (!operation || !["blocked", "stopped", "review"].includes(operation.status)) {
    return { success: false, message: `${bot.characterName} has no stopped or blocked operation.` };
  }
  const hadPendingPurchase = Boolean(operation.pending && operation.pending.action === "buy");
  operation.status = "active";
  operation.loadSheddingPaused = false;
  delete operation.loadSheddingPausedAtMs;
  delete operation.loadSheddingPauseReason;
  if (hadPendingPurchase) operation.pending = null;
  operation.lastError = null;
  operation.routeTaskID = null;
  record(operation, hadPendingPurchase
    ? "Operation resumed by an operator after reviewing the pending purchase."
    : "Operation resumed by an operator.");
  saveOperation(operation);
  require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(bot.characterID).catch((error) =>
    require("../../utils/logger").warn(`[PlayerBots] Could not advance operation ${operation.operationID}: ${error.message}`));
  return { success: true, operation, message: `Operation ${operation.operationID} for ${bot.characterName} resumed at ${operation.stage}.` };
}

function fileTimeToMs(value) {
  const ticks = Number(value);
  return Number.isFinite(ticks) ? (ticks - 116444736000000000) / 10_000 : 0;
}

function isWalletJournalChainConsistentSince(journal, baselineBalance, currentBalance, startedAtMs) {
  const baseline = Number(baselineBalance);
  const current = Number(currentBalance);
  if (!Number.isFinite(baseline) || !Number.isFinite(current)) return false;
  const entries = (Array.isArray(journal) ? journal : [])
    .filter((entry) => fileTimeToMs(entry && entry.transactionDate) >= startedAtMs - 1000 &&
      Number.isFinite(Number(entry && entry.amount)) && Number.isFinite(Number(entry && entry.balance)))
    .sort((left, right) => fileTimeToMs(left.transactionDate) - fileTimeToMs(right.transactionDate));
  if (!entries.length) return Math.abs(current - baseline) <= 0.02;

  let expectedBalance = baseline;
  for (const entry of entries) {
    const amount = Number(entry.amount);
    const recordedBalance = Number(entry.balance);
    if (Math.abs(expectedBalance + amount - recordedBalance) > 0.02) return false;
    expectedBalance = recordedBalance;
  }
  return Math.abs(expectedBalance - current) <= 0.02;
}

function wakeRecoveredUpgradeOperation(operation) {
  try {
    const wake = require("./playerBotAutonomyRuntime").wakeIndustryCycleStep;
    if (typeof wake !== "function") return;
    Promise.resolve(wake(operation.characterID)).catch((error) =>
      require("../../utils/logger").warn(
        `[PlayerBots] Could not resume recovered upgrade ${operation.operationID}: ${error.message}`,
      ));
  } catch (error) {
    require("../../utils/logger").warn(
      `[PlayerBots] Could not resume recovered upgrade ${operation.operationID}: ${error.message}`,
    );
  }
}

function reconcileUncertainUpgradePurchase(operation, bot) {
  const pending = operation.pending;
  const wallet = require("../account/walletState");
  const startedAtMs = Date.parse(pending.startedAt || "") || 0;
  const typeID = Number(pending.typeID) || 0;
  const expected = Math.max(1, Math.trunc(Number(pending.quantity) || 1));
  const stationID = Number(pending.stationID || operation.marketStationID) || 0;
  const transactions = wallet.getCharacterMarketTransactions(operation.characterID)
    .filter((entry) => Number(entry.typeID) === typeID &&
      Number(entry.buyerID) === Number(operation.characterID) &&
      (!stationID || Number(entry.stationID) === stationID) &&
      (!startedAtMs || fileTimeToMs(entry.transactionDate) >= startedAtMs - 1000));
  const bought = transactions.reduce((total, entry) => total + Math.max(0, Number(entry.quantity) || 0), 0);
  const baselineUnits = Math.max(0, Number(pending.baselineUnits) || 0);
  const presentUnits = getInventory().countHangar(bot, stationID, typeID) +
    getInventory().countCargo(bot, typeID);
  if (bought >= expected && presentUnits >= baselineUnits + expected) {
    const spent = transactions.reduce((total, entry) =>
      total + Math.max(0, Number(entry.quantity) || 0) * Math.max(0, Number(entry.price) || 0), 0);
    operation.spent = Math.round(((Number(operation.spent) || 0) + spent) * 100) / 100;
    operation.pending = null;
    operation.status = "active";
    operation.lastError = null;
    record(operation, `Recovered confirmed market purchase of ${expected}× ${typeID}; continuing the upgrade.`);
    saveOperation(operation);
    return "confirmed";
  }

  const walletJournal = wallet.getCharacterWalletJournal(operation.characterID);
  const journal = (Array.isArray(walletJournal) ? walletJournal : [])
    .filter((entry) => (!startedAtMs || fileTimeToMs(entry.transactionDate) >= startedAtMs - 1000) &&
      String(entry.description || "").includes(`(${typeID})`));
  const debits = journal.filter((entry) =>
    Number(entry.amount) < 0 && /market purchase of/i.test(String(entry.description || "")),
  ).reduce((total, entry) => total + Math.abs(Number(entry.amount) || 0), 0);
  const refunds = journal.filter((entry) =>
    Number(entry.amount) > 0 && /purchase refund/i.test(String(entry.description || "")),
  ).reduce((total, entry) => total + (Number(entry.amount) || 0), 0);
  const currentBalance = Number(wallet.getCharacterWallet(operation.characterID)?.balance);
  const baselineBalance = Number(pending.baselineBalance);
  const balanceDebit = Number.isFinite(currentBalance) && Number.isFinite(baselineBalance)
    ? baselineBalance - currentBalance
    : Number.NaN;
  const inventoryIncrease = presentUnits - baselineUnits;
  const expectedSpend = Math.max(0, Number(pending.quotedPrice) || 0) * expected;
  const debitTolerance = Math.max(0.02, debits * 1e-9);
  // Wallet-authority transaction rows may not have reached the projection when
  // restart recovery runs. A matching journal debit plus the exact inventory
  // increase and wallet delta is sufficient to confirm the purchase safely.
  if (bought === 0 && inventoryIncrease >= expected && debits > 0 && refunds === 0 &&
      debits <= expectedSpend + 0.02 && Math.abs(balanceDebit - debits) <= debitTolerance) {
    operation.spent = Math.round(((Number(operation.spent) || 0) + debits) * 100) / 100;
    operation.pending = null;
    operation.status = "active";
    operation.lastError = null;
    record(operation, `Recovered confirmed purchase of ${expected}× ${typeID} from wallet journal and inventory evidence; recorded ${debits.toFixed(2)} ISK spent.`);
    saveOperation(operation);
    return "confirmed";
  }
  const noNewInventory = presentUnits <= baselineUnits;
  if (debits > 0 && refunds + 0.01 >= debits && noNewInventory && bought === 0) {
    operation.pending = null;
    operation.status = "active";
    operation.lastError = null;
    record(operation, `Recovered refunded market purchase of ${typeID}; retrying it safely.`);
    saveOperation(operation);
    return "refunded";
  }
  const noPurchaseEffect = startedAtMs > 0 && Date.now() - startedAtMs >= 60_000 &&
    transactions.length === 0 && noNewInventory && bought === 0 && debits === 0 && refunds === 0 &&
    isWalletJournalChainConsistentSince(walletJournal, baselineBalance, currentBalance, startedAtMs);
  if (noPurchaseEffect) {
    operation.pending = null;
    operation.status = "active";
    operation.lastError = null;
    record(operation, `Confirmed no market purchase effect for ${expected}× ${typeID}; wallet journal, transactions, and inventory reconcile to the pre-purchase state, so the purchase can be retried safely.`);
    saveOperation(operation);
    return "not-executed";
  }
  return "unresolved";
}

function reconcilePendingUpgradePurchases() {
  const summary = { confirmedPurchases: 0, retriedRefundedPurchases: 0, retriedNoEffectPurchases: 0, unresolvedPurchases: 0 };
  const records = typeof listOperationRecords === "function" ? listOperationRecords() : listOperations();
  for (const record of records) {
    if (!record || record.status !== "review" || !record.pending || record.pending.action !== "buy") continue;
    const operation = getOperation(record.characterID) || record;
    const bot = resolveBotByID(operation.characterID);
    if (!bot) {
      summary.unresolvedPurchases += 1;
      continue;
    }
    const outcome = reconcileUncertainUpgradePurchase(operation, bot);
    if (outcome === "confirmed") {
      summary.confirmedPurchases += 1;
      wakeRecoveredUpgradeOperation(operation);
    } else if (outcome === "refunded") {
      summary.retriedRefundedPurchases += 1;
      wakeRecoveredUpgradeOperation(operation);
    } else if (outcome === "not-executed") {
      summary.retriedNoEffectPurchases += 1;
      wakeRecoveredUpgradeOperation(operation);
    } else summary.unresolvedPurchases += 1;
  }
  return summary;
}

function reconcileTransientOperations() {
  const summary = { resumedRouteConflicts: 0, resumedMiningWarps: 0, resumedCombatRepairRoutes: 0, confirmedPurchases: 0, retriedRefundedPurchases: 0, retriedNoEffectPurchases: 0, unresolvedPurchases: 0 };
  Object.assign(summary, reconcilePendingUpgradePurchases());
  const tasks = getTasks();
  for (const operation of listOperations()) {
    if (operation.status !== "blocked") continue;
    if (operation.kind === "combat" && operation.stage === "return" &&
        /REPAIR_OFFLINE/i.test(String(operation.lastError || ""))) {
      const bot = resolveBotByID(operation.characterID);
      if (bot) {
        const combat = require("./playerBotCombatRuntime");
        const repairStation = combat.findNearestRepairStation(bot);
        if (repairStation.success && combat.retargetCombatRepairBase(operation, repairStation)) {
          operation.status = "active";
          operation.lastError = null;
          record(operation,
            `Recovered combat return after restart: repair was offline at the old base, so rerouting to ${repairStation.stationName} (${repairStation.stationID}) in system ${repairStation.systemID}${repairStation.hops ? ` (${repairStation.hops} jumps)` : ""}.`);
          saveOperation(operation);
          summary.resumedCombatRepairRoutes += 1;
        }
      }
      continue;
    }
    const conflict = String(operation.lastError || "").match(/already has another route \((PB[A-Z0-9]+)\)/i);
    if (conflict) {
      const route = tasks.getTask(conflict[1]);
      if (!route || !["queued", "leased"].includes(route.status)) {
        operation.status = "active";
        operation.routeTaskID = null;
        operation.lastError = null;
        record(operation, "Recovered a stale route reference; the operation will request a fresh route.");
        saveOperation(operation);
        summary.resumedRouteConflicts += 1;
      }
      continue;
    }
    if (operation.kind === "mine" && operation.stage === "return" &&
        /CustomNotify/i.test(String(operation.lastError || ""))) {
      operation.status = "active";
      operation.routeTaskID = null;
      operation.lastError = null;
      record(operation, "Retrying the return warp after a transient space notification.");
      saveOperation(operation);
      summary.resumedMiningWarps += 1;
    }
  }
  return summary;
}

async function advanceOperation(characterID) {
  const id = normalizePositiveInteger(characterID);
  // The player override: no operation takes a step while it is on,
  // and pilots come back a few at a time after it is switched off.
  try { const held = require("./playerBotOverrideRuntime").holdMs(id); if (held > 0) return { delayMs: held, busy: true }; } catch (_) { /* no override */ }
  if (require("./playerBotLocalDefenseAdapter").hasLease(id)) return { delayMs: 1000, busy: true };
  if (runningBots.has(id) || interruptions.isBusy(id)) return { delayMs: 1000, busy: true };
  if (typeof drainInterruptionsDurable === "function") await drainInterruptionsDurable(id);
  else drainInterruptions(id);
  if (interruptions.hasPending(id)) return { delayMs: 1000, interrupted: true };
  const operation = getOperation(id);
  if (!operation || !ACTIVE_STATUSES.has(operation.status)) return { done: true };
  const bot = resolveBotByID(id);
  if (!bot) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", "The bot is no longer in the roster.");
  if (bot.status === "paused" || bot.autonomyPaused === true) return { delayMs: WAIT_DELAY_MS };
  const handler = operation.threatRetreat && operation.kind !== "combat" && operation.kind !== "mine"
    ? advanceThreatRetreat
    : HANDLERS[operation.kind];
  if (!handler) return await (typeof blockDurable === "function" ? blockDurable : block)(operation, "blocked", `Unknown operation type ${operation.kind}.`);
  if (operation.status === "holding") operation.status = "active";
  const owner = interruptions.acquire(id, "operation", operation.operationID);
  if (!owner) return { delayMs: 1000, busy: true };
  executionOwners.set(id, owner);
  runningBots.add(id);
  let result;
  let interrupted = false;
  let handlerFailed = false;
  let capacityReason = "";
  try {
    result = await handler(operation, bot);
    if (result && result.capacityQueued) capacityReason = String(result.capacityReason || "System actor capacity reached.");
  } catch (error) {
    if (error && error.code === "PLAYERBOT_SYSTEM_CAPACITY") {
      capacityReason = String(error.message || "System actor capacity reached.");
    } else {
      const latest = getOperation(id) || operation;
      handlerFailed = true;
      result = await (typeof blockDurable === "function" ? blockDurable : block)(latest, "holding", `Error during ${latest.stage}: ${String(error && error.message || error).slice(0, 200)}`);
    }
  } finally {
    runningBots.delete(id);
    executionOwners.delete(id);
    interruptions.release(owner);
    // Transaction handlers have completed their own durable result accounting.
    // No old handler may write after the mailbox is applied at this safe point.
    interrupted = typeof drainInterruptionsDurable === "function"
      ? await drainInterruptionsDurable(id)
      : drainInterruptions(id);
  }
  if (interrupted) return { delayMs: 1000, interrupted: true };
  if (handlerFailed) return result;
  if (result && result.done === true && operation.status === "completed") {
    try {
      const corpDeposit = require("./playerBotCorpDepositRuntime");
      if (corpDeposit.shouldDeposit(operation)) {
        return typeof corpDeposit.beginDurable === "function"
          ? await corpDeposit.beginDurable(operation, corpDepositKit())
          : corpDeposit.begin(operation, corpDepositKit());
      }
    } catch (error) {
      require("../../utils/logger").warn(`[PlayerBots] Corporation deposit could not start for ${operation.operationID}: ${error.message}`);
    }
    try {
      require("./playerBotCorporationPriorities").recordCompletedOperation(operation);
    } catch (error) {
      require("../../utils/logger").warn(`[PlayerBots] Corporation priority progress could not be recorded for ${operation.operationID}: ${error.message}`);
    }
  }
  if (["active", "completed"].includes(operation.status) && operation.lastError) {
    operation.lastError = null;
    record(operation, `Recovered from a transient error and continued at ${describeOperationStage(operation)}.`);
    await (typeof saveOperationDurable === "function" ? saveOperationDurable : saveOperation)(operation);
  }
  if (capacityReason) {
    const queued = typeof pauseForCapacityDurable === "function"
      ? await pauseForCapacityDurable(id, capacityReason)
      : pauseForCapacity(id, capacityReason);
    return queued.success
      ? { done: true, capacityQueued: true }
      : { delayMs: WAIT_DELAY_MS, capacityQueued: true };
  }
  return result || { delayMs: STEP_DELAY_MS };
}

function describeOperationStage(operation, stage = operation.stage) {
  const descriptions = {
    "agent-mission": {
      agent: "travelling to the mission agent",
      site: "travelling to the mission site",
      objective: "working on the agent objective",
      pickup: "collecting the courier package",
      "turn-in": "returning for the mission hand-in",
      share: "transferring the corporation's share",
      withdraw: "returning to a station",
      done: "agent mission completed",
    },
    "pi-collect": {
      collect: "travelling to or collecting from the PI launch container",
    "to-source": "travelling to the PI collection system",
    "return-to-source": "returning to the outstanding PI launch container",
      "to-market": "returning PI goods to market",
      sell: "selling or listing PI goods",
      done: "PI collection completed",
    },
    colony: {
      buy: "buying colony equipment",
      "to-planet": "travelling to the colony planet",
      setup: "installing the colony network",
      done: "colony setup completed",
    },
    upgrade: {
      "to-market": "travelling to the market station",
      buy: "buying the ship and required modules",
      "move-kit-to-jita": "moving owned modules to Jita",
      "fetch-parts": "fetching missing modules in Jita",
      "return-parts": "returning modules to the upgrade station",
      board: "boarding the upgraded ship",
      fit: "fitting the ship",
      done: "ship upgrade completed",
    },
    fit: {
      "to-market": "travelling to the selected safe-market fitting station",
      buy: "buying the missing hull, modules, bay items, and cargo from the saved fitting",
      "move-kit-to-jita": "moving owned fitting items to the selected source station",
      "move-kit-to-source": "moving owned fitting items to the selected source station",
      "fetch-parts": "fetching missing fitting items from verified market stock",
      "return-parts": "returning fitting items to the selected fitting station",
      board: "boarding the saved fitting's ship hull",
      fit: "installing the saved fitting and loading its bays",
      done: "saved ship fitting completed",
    },
    combat: {
      "to-home": "travelling to the patrol base",
      "to-system": "travelling to the combat or structure-conflict system",
      undock: "undocking for patrol",
      "to-belt": "travelling to the asteroid belt",
      "to-anomaly": "travelling to and entering the combat anomaly",
      engage: "engaging only legal combat targets",
      "site-engage": "clearing the current anomaly wave and checking its unlocked gate",
      loot: "checking wreck rights and recovering permitted loot",
      "site-loot": "recovering anomaly wrecks after an authority-confirmed clear",
      return: "returning, recalling drones, and repairing the ship",
      "to-market": "travelling to sell recovered loot",
      "market-sell": "selling or listing recovered loot",
      "corp-share": "settling the operation profit share",
      done: "combat patrol completed",
    },
    sovereignty: {
      "to-system": "travelling to a sovereignty objective",
      node: "approaching and locking the Hub or command node with Entosis fuel checks",
      scoring: "holding the Entosis Link through its warm-up and scoring cycles",
      return: "returning to the home station",
      done: "sovereignty participation completed",
    },
    "structure-deployment": {
      "to-source": "travelling to the structure package",
      load: "loading the packaged structure through inventory services",
      "to-system": "travelling to the selected null-sec system",
      deploy: "checking placement and corporation authority before anchoring",
      return: "returning after the structure authority confirms deployment",
      done: "structure deployment handed to the anchoring authority",
    },
    "fleet-follow": {
      following: "following a human fleet member",
      done: "fleet movement order completed",
    },
    "fleet-attack": {
      engage: "following and attacking the human commander's locked target when legally authorized",
      retreat: "recalling combat drones and returning to the home station",
      done: "Fleet attack order completed",
    },
    "structure-core-install": {
      "to-core": "collecting the structure's required Quantum Core through inventory services",
      "to-structure": "travelling to the owned structure after its anchor timer",
      "install-core": "installing and reconciling the core through the structure inventory authority",
      return: "returning after the structure confirms its Quantum Core",
      done: "structure core installation confirmed; service setup remains separate",
    },
    "structure-service-provision": {
      source: "checking regional service-module and fuel supply",
      "to-jita": "using Jita only after non-Jita service supply is exhausted",
      buy: "buying service modules and fuel while preserving the bot's protected working reserve",
      load: "loading verified service provisions into ship cargo",
      "to-structure": "travelling to the corporation structure",
      "install-fuel": "loading matching service fuel into the structure bay",
      "install-module": "fitting the service module through structure inventory",
      "online-service": "confirming structure power or manufacturing service and fuel state",
      return: "returning after structure maintenance or service provisioning",
      done: "structure full power or manufacturing service confirmed",
    },
    "structure-procurement": {
      "to-market": "travelling to safe market stock for an earned-profit structure purchase",
      "buy-package": "buying and reconciling the structure package through the market authority",
      done: "structure package purchased and ready for transport planning",
    },
    "alliance-founding": {
      found: "founding an alliance through the corporation authority and reconciling its fee",
      done: "alliance founding confirmed",
    },
    "alliance-courier": {
      accept: "accepting an assigned courier contract within the collateral limit",
      "to-source": "travelling to the courier pickup station",
      "load-package": "loading and verifying the contract package",
      "to-destination": "travelling to the courier destination with the package",
      "deliver-package": "delivering the intact package through the contract authority",
      "complete-contract": "confirming delivery and collateral settlement",
      "corp-share": "settling the corporation profit share",
      cancelled: "stopping before contract acceptance",
      done: "alliance courier contract completed",
    },
    mine: {
      "to-belt": "travelling to an asteroid belt",
      mining: "mining asteroids",
      "to-home": "returning to the home station",
      reprocess: "reprocessing ore",
      sell: "selling or listing materials",
      done: "mining operation completed",
    },
    haul: {
      "to-origin": "travelling to the pickup station",
      load: "loading cargo",
      "to-destination": "travelling to the delivery station",
      deliver: "delivering cargo",
      done: "haul completed",
    },
    sell: {
      "to-origin": "travelling to recover returned market stock",
      "to-market": "travelling to the market station",
      sell: "selling or listing goods",
      done: "sale operation completed",
    },
    fulfill: {
      "to-market": "travelling to fulfill the player order",
      buy: "acquiring the requested goods",
      deliver: "delivering the order",
      done: "player order completed",
    },
  };
  return descriptions[operation.kind]?.[stage] || `working on stage ${stage || "unknown"}`;
}

function formatOperationError(error) {
  const message = String(error || "");
  const lockError = message.match(/^Could not lock asteroid (\d+): (.+)\.$/i);
  if (lockError) return `Could not lock asteroid ${lockError[1]}: ${lockError[2]}.`;
  const legacyLockError = message.match(/^(?:No pude fijar el asteroide|Could not lock asteroid) (\d+): (.+)\.$/i);
  if (legacyLockError) return `Could not lock asteroid ${legacyLockError[1]}: ${legacyLockError[2]}.`;
  if (message === "La construcción supera el presupuesto PI." || message === "Colony construction exceeds the PI budget.") {
    return "Colony construction exceeds the PI budget.";
  }
  return message;
}

function formatOperation(operation, includeHistory = false) {
  if (!operation) return "";
  const bot = resolveBotByID(operation.characterID);
  const location = bot ? getSpace().getBotLocation(bot) : "unknown";
  const detail = operation.kind === "pi-collect"
    ? `planet ${operation.exportRequest && operation.exportRequest.planetID || "existing launch"}; launch ${operation.launchID || "pending"}; container ${operation.containerID || "pending"}; collected ${Number(operation.unitsCollected || 0)} units; sold ${Number(operation.unitsSold || 0)} for ${Number(operation.proceeds || 0).toFixed(2)} ISK; listed ${Number(operation.unitsListed || 0)} units; market ${operation.marketStationID || "pending"}`
    : operation.kind === "colony"
    ? `planet ${operation.planetID || "pending"} (type ${operation.planetTypeID || "pending"}); ${operation.pins || 0} structures; P0 ${(operation.resourceTypeIDs || [operation.resourceTypeID]).filter(Boolean).join("+") || "pending"} to P${operation.piTier || 1} ${operation.productTypeID || "pending"}; spent ${Number(operation.spent || 0).toFixed(2)} ISK`
    : operation.kind === "fulfill"
    ? `order ${operation.orderID}: ${operation.quantity}× ${operation.typeID} at ${operation.orderStationID}; cost ${Number(operation.spent || 0).toFixed(2)}, paid ${Number(operation.proceeds || 0).toFixed(2)} ISK`
    : operation.kind === "sell"
    ? `at ${operation.marketStationID}; sold ${Number(operation.unitsSold || 0)} units for ${Number(operation.proceeds || 0).toFixed(2)} ISK; listed ${Number(operation.unitsListed || 0)} units`
    : operation.kind === "upgrade"
    ? `${operation.name} (${operation.hullTypeID}) with modules ${operation.moduleTypeIDs.join(",")}; spent ${Number(operation.spent || 0).toFixed(2)}/${Number(operation.maxSpend || 0).toFixed(2)} ISK; ship ${operation.newShipID || "pending"}`
    : operation.kind === "fit"
    ? `${operation.name} (fitting ${operation.fittingID}, hull ${operation.hullTypeID}); modules ${operation.moduleTypeIDs.length}, drones ${(operation.droneTypeIDs || []).length}, fighters ${(operation.fighterTypeIDs || []).length}, cargo types ${(operation.fitCargoPlan || []).length}; spent ${Number(operation.spent || 0).toFixed(2)}/${Number(operation.maxSpend || 0).toFixed(2)} ISK; ship ${operation.newShipID || "pending"}`
    : operation.kind === "combat"
    ? `${operation.mode}; system ${operation.targetSystemID}; ${operation.siteInstanceID
      ? `anomaly ${operation.siteLabel} (instance ${operation.siteInstanceID}, tier ${operation.siteDifficulty}, ${operation.siteFactionKey || "unknown faction"}; ${operation.siteWaveCount || "?"} waves, up to ${operation.siteMaxWaveHostiles || "?"} entities/wave, threat ${operation.siteMaxWaveThreatScore || "?"}); hull ${operation.combatHullTypeID || "unknown"}; clear ${operation.siteCompleted === true ? "confirmed" : operation.siteAbandoned === true ? "abandoned incomplete" : "incomplete"}; site loot recovered ${Number(operation.unitsCollected || 0)} units`
      : `belt ${operation.beltID || "pending"}`}; kills ${Number(operation.kills || 0)}; loot sold ${Number(operation.unitsSold || 0)} for ${Number(operation.proceeds || 0).toFixed(2)} ISK; listed ${Number(operation.unitsListed || 0)}; spent ${Number(operation.spent || 0).toFixed(2)} ISK${operation.autonomous ? "; assigned by director" : ""}`
    : operation.kind === "sovereignty"
    ? `alliance ${operation.allianceID}; ${operation.objectiveKind === "neutral-hub"
      ? `neutral Hub ${operation.targetID || operation.nodeID}`
      : `campaign ${operation.campaignTargetID}; node ${operation.nodeID}`
    } in system ${operation.systemID}; Entosis module ${operation.linkModuleID || "pending"}; route ${operation.plannedRouteHops || 0} jumps${operation.autonomous ? "; assigned by director" : ""}`
    : operation.kind === "structure-deployment"
    ? `${operation.structureName} type ${operation.typeID}; package ${operation.itemID}; system ${operation.destinationSystemID}; structure ${operation.structureID || "pending"}; state ${operation.anchorState || "pending"}; route ${operation.plannedRouteHops || 0} jumps${operation.autonomous ? "; assigned by director" : ""}`
    : operation.kind === "structure-core-install"
    ? `structure ${operation.structureID}; core type ${operation.coreTypeID}; item ${operation.coreItemID}; source ${operation.sourceStationID}; transport ${operation.transportHullTypeID ? `${operation.transportHullTypeID} (${operation.transportShipItemID || "pending"})` : "current ship"}; transport spend ${Number(operation.spent || 0).toFixed(2)}/${Number(operation.maxSpend || 0).toFixed(2)} ISK; core ${operation.coreInstalled === true ? "installed" : "pending"}${operation.autonomous ? "; assigned by director" : ""}`
    : operation.kind === "structure-service-provision"
    ? `${operation.purpose === "maintenance" ? "maintenance" : `service ${operation.serviceID}`}; structure ${operation.structureID}; module ${operation.moduleTypeID}; fuel ${operation.fuelUnitsNeeded} ${operation.fuelTypeID || "pending"}; ${operation.serviceOnline === true ? "online" : "provisioning"}; spent ${Number(operation.spent || 0).toFixed(2)}/${Number(operation.maxSpend || 0).toFixed(2)} ISK; funding ${operation.fundingSource || "pending"}; protected reserve ${Number(operation.minimumWalletReserve || 0).toFixed(2)} ISK${operation.autonomous ? "; assigned by director" : ""}`
    : operation.kind === "structure-procurement"
    ? `${operation.structureName} type ${operation.typeID}; market ${operation.marketStationID}; package ${operation.itemID || "pending"}; cost ${Number(operation.spent || 0).toFixed(2)}/${Number(operation.maxSpend || 0).toFixed(2)} ISK; funding ${operation.fundingSource || "realized-profit"}; reserve ${Number(operation.minimumWalletReserve || 0).toFixed(2)} ISK${operation.autonomous ? "; assigned by director" : ""}`
    : operation.kind === "alliance-founding"
    ? `alliance ${operation.allianceName} [${operation.allianceShortName}]; alliance ${operation.allianceID || "pending"}; fee ${Number(operation.foundingFee || 0).toFixed(2)} ISK; protected seed reserve ${Number(operation.retainedSeedReserve || 0).toFixed(2)} ISK${operation.autonomous ? "; assigned by director" : ""}`
    : operation.kind === "alliance-courier"
    ? `contract ${operation.contractID}; ${operation.startStationID} to ${operation.endStationID}; package ${Number(operation.packageVolume || 0).toFixed(2)} m³; collateral ${Number(operation.collateral || 0).toFixed(2)} ISK; route ${operation.plannedRouteHops || 0} jumps; reward ${Number(operation.proceeds || 0).toFixed(2)} ISK${operation.autonomous ? "; assigned by director" : ""}`
    : operation.kind === "haul"
    ? `from ${operation.fromStationID} to ${operation.toStationID}; moved ${operation.moved || 0} units in ${operation.trips || 0} trip(s); delivered ${JSON.stringify(operation.delivered || {})}`
    : operation.kind === "relocate"
    ? `to station ${operation.destinationStationID} in system ${operation.destinationSystemID}; reason ${operation.reason || "system capacity"}`
    : operation.kind === "fleet-follow"
    ? `${operation.followMode || "follow"} target ${operation.followTargetCharacterID}; fleet ${operation.fleetID}; range ${operation.followMode === "escort" ? "2,500" : "5,000"} m; route ${operation.routeDestinationSystemID || "local"}; player-directed`
    : operation.kind === "fleet-attack"
    ? `target ${operation.targetName || operation.targetID} (${operation.targetID}); ${operation.mode}/${operation.role}; system ${operation.targetSystemID}; fleet ${operation.fleetID}; drones ${operation.lastEngagedTargetID === Number(operation.targetID) ? "engaged" : "preparing"}; player-directed`
    : `home ${operation.homeStationID}; trips ${operation.trips || 0}/${operation.maxTrips}; ore ${JSON.stringify(operation.oreMined || {})}; minerals ${JSON.stringify(operation.mineralsRefined || {})}; supplied ${Number(operation.unitsSupplied || 0)} units to industry; sold ${Number(operation.unitsSold || 0)} units for ${Number(operation.proceeds || 0).toFixed(2)} ISK; listed ${Number(operation.unitsListed || 0)} units; market ${operation.marketStationID || "home station"}${operation.autonomous ? "; assigned by director" : ""}`;
  const rows = [
    `${operation.characterName} — ${operation.kind} ${operation.operationID} — ${operation.status}/${operation.stage} — corp ${operation.corporationID}; ${location}.`,
    `${detail}.`,
    operation.lastError
      ? `Operation error: ${formatOperationError(operation.lastError)}`
      : `Current step: ${describeOperationStage(operation)}.`,
  ];
  if (operation.kind === "mine") {
    const ratCount = Number.isFinite(Number(operation.lastVisiblePirateNpcCount))
      ? Number(operation.lastVisiblePirateNpcCount)
      : null;
    rows.push(`Belt safety: ${ratCount === null ? "not scanned yet" : `${ratCount} visible pirate rat(s)`}; escort ${operation.escortCharacterName
      ? `${operation.escortCharacterName} (fit tier ${Number(operation.escortFitTier) || 0}, required ${Number(operation.escortRequiredTier) || 0})`
      : "none assigned"}; the miner withdraws if its ship or assigned escort is destroyed.`);
  }
  if (operation.saleReason) rows.push(`Sale outcome: ${operation.saleReason}`);
  if (operation.resumeCombat && operation.kind === "upgrade") {
    rows.push(`Combat site preserved: ${operation.resumeCombat.siteLabel || "unknown anomaly"} (${operation.resumeCombat.siteInstanceID || "unknown instance"}); the pilot will resume it after fitting.`);
  }
  if (operation.deferredUpgrade && Number(operation.deferredUpgrade.retryAfterAtMs) > Date.now()) {
    rows.push(`Ship upgrade deferred until ${new Date(Number(operation.deferredUpgrade.retryAfterAtMs)).toISOString()}: ${operation.deferredUpgrade.name} (${operation.deferredUpgrade.hullTypeID || "unknown hull"}) — ${operation.deferredUpgrade.lastError || "market stock unavailable"}.`);
  }
  if (operation.kind === "pi-collect" && operation.lastAction) rows.push(`Last action: ${operation.lastAction}`);
  if (includeHistory) {
    rows.push(...(operation.history || []).slice(-10).map((entry) =>
      `  ${entry.at} [${entry.stage}] ${describeOperationStage(operation, entry.stage)}.`,
    ));
  }
  return rows.join("\n");
}

function getOperationStatus(botQuery) {
  const bot = getPlayerBots().resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique bot found for: ${botQuery}.` };
  const operation = getOperation(bot.characterID);
  return { success: true, operation, message: operation ? formatOperation(operation, true) : `${bot.characterName} has no recorded operations.` };
}

function formatOperationsSummary() {
  const operations = listOperations().sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt))).slice(0, 5);
  if (!operations.length) return "Operations (mining, industry, PI, combat, sovereignty, alliances, structures, couriers, hauling): none.";
  return [`Operations (${listActiveOperations().length} active):`, ...operations.map((operation) => formatOperation(operation))].join("\n");
}

// Marks a removed pilot's operation stopped at once. Pending purchases and
// other unfinished actions are abandoned with the character.
function retireOperationForRemovedPilot(characterID, reason = "The pilot was removed from the roster.") {
  const current = readOperationRecord(characterID);
  if (!current || !ACTIVE_STATUSES.has(current.status) && current.status !== "review" && current.status !== "blocked") return false;
  const operation = cloneValue(current);
  operation.status = "stopped";
  operation.pending = null;
  operation.lastError = reason;
  record(operation, reason);
  saveOperation(operation);
  return true;
}

// The headquarters system a pilot's combat-site search starts from, or 0.
function homeCombatOrigin(bot) {
  try {
    return normalizePositiveInteger(require("./playerBotHomeBaseRuntime").searchOriginSystemID(bot));
  } catch (_) {
    return 0;
  }
}

// Bot-led fleets (playerBotFleetCommandRuntime.js): a commander waits for its pilots.
function fleetCommanderShouldWait(characterID, phase) {
  try {
    return require("./playerBotFleetCommandRuntime").commanderShouldWait(characterID, phase) === true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  retireOperationForRemovedPilot,
  forgetFitReadiness,
  _testingUnsellableStock: {
    markUnsellableStock,
    clearUnsellableStock,
    isSellableHangarItem,
    reset: () => unsellableStockCooldownUntil.clear(),
  },
  _testing: {
    localUpgradeWaits,
    LOCAL_UPGRADE_WAIT_MS,
    LOCAL_UPGRADE_ADMISSION_MS,
    startCombatReplenishment,
    canUseRung,
    canPickRung,
    fitsResources,
    advanceMining,
    sellMiningOutput,
    pickBelt,
    advancePlanetaryCollection,
    advanceUpgrade,
    hasSkills,
    combatShipLadder: SHIP_LADDER,
    selectBootstrapRung,
    getShipRungSkillRequirements,
    getUpgradePackageNeeds,
    canRunIndependentWorkAlongsideIndustryReview,
    assertCanStart,
    saveOperation,
    saveOperationDurable,
    deferUnavailableUpgradeWaiters,
    reconcilePendingUpgradePurchases,
    reconcileLegacyPIExportAttempt,
    buyUnits,
    advanceFulfill,
    buildCombatReplenishmentOperation,
    prepareResumedCombat,
    canStartCombatModeForPilot,
    startCapsuleRecovery,
    advanceFleetFollow,
    advanceThreatRetreat,
    applyPendingInterruption,
    repairShipInStation,
    advanceFleetAttack: (operation, bot, dependencies = {}) => require("./playerBotFleetAttackRuntime").advance(operation, bot, {
      ...dependencies,
      record: dependencies.record || record,
      save: dependencies.save || saveOperation,
      finish: dependencies.finish || finish,
    }),
  },
  advanceOperation,
  drainInterruptions,
  isEmergencyCombatRetreat,
  setDefensiveCombatTarget,
  setMiningIncomingThreat,
  appearAtWorkSite,
  requestThreatRetreat,
  travelToStation,
  travelToSystem,
  findNearestMiningStation,
  findNearestBeltSystem,
  findBestRegionalSaleStation,
  hasSellableGoods,
  findSellableGoodsStation,
  startColony,
  nextPlanetaryLaunch,
  startPlanetaryCollection,
  startFulfill,
  startSell,
  startRelocation,
  formatOperation,
  formatOperationsSummary,
  getOperation,
  peekOperation,
  describeOperationStage,
  saveOperation,
  getOperationStatus,
  hasActiveOperation,
  getRequiredUpgradeBalance,
  getPlanningUpgradeBalance,
  saveOperationAsyncFlush,
  saveOperationDurable,
  drainInterruptionsDurable,
  setDefensiveCombatTargetDurable,
  requestThreatRetreatDurable,
  queueUpgradeForMarketCapacityDurable,
  startFleetDutyDurable,
  pauseForCapacityDurable,
  beginFlushBatch,
  endFlushBatch,
  endFlushBatchDurable,
  endFlushBatchBackground,
  pauseForCapacity,
  queueColonySetupForDirector,
  listActiveOperations,
  listActiveOperationRecords,
  listOperationRecords,
  listOperations,
  getDashboardOperationSummary,
  getDashboardOperationHistoryPage,
  refreshDashboardIndustryCyclePageIndex,
  getDashboardOperationDetails,
  archiveOperationRecord: archiveOperation,
  pruneOperationHistory: () => {
    const retention = getOperationHistoryRetention();
    return retention ? retention.prune() : Promise.resolve({ removed: 0 });
  },
  archiveSupersededOperationRecord: archiveSupersededOperation,
  getDashboardOperationsForCharacters,
  boardShip,
  boardHangarCombatShip,
  corpShipAllowance,
  boardSpareShip,
  shelterCapsule,
  nextShipUpgrade,
  bestFlyableRung,
  canUseRung,
  findUpgradeMarketStation,
  prepareUpgradeMarketNeeds,
  queueUpgradeForMarketCapacity,
  retargetUnpurchasedUpgrade,
  hasRoleShipFit,
  skillBlockedRung,
  getRoleShipFitProfile,
  getRoleShipFitTier,
  requiredSkillsForType,
  simulateLocalHop,
  getCombatShipSkillRequirements,
  getShipRungSkillRequirements,
  getTradeLadderSkillRequirements,
  listShipLadderItemDemand,
  resumeOperation,
  reconcileLegacyPIExportReviews,
  startShipUpgrade,
  planSeededShipUpgrade,
  startSeededShipUpgrade,
  startCapsuleRecovery,
  startSavedFitting,
  startHaul,
  startTradeRun,
  startAllianceCourier,
  startAllianceFounding,
  startMining,
  getBaseShipLadders,
  roleLadder,
  // The corporation market stocks what a rung's package needs.
  getUpgradePackageNeeds,
  requiredSkillsForType,
  startIndustryChain,
  startCapital,
  startCapitalPurchase,
  startCyno,
  startSalvage,
  startCorpMarket,
  startSovHub,
  startSovHubDelivery,
  assertCanStart,
  startGang,
  startGathering,
  startExploration,
  startHunt,
  startAgentMission,
  startCombat,
  startSovereignty,
  startStructureDeployment,
  startStructureProcurement,
  startStructureCoreInstall,
  startStructureServiceProvision,
  startFleetFollow,
  commandFleetFollow,
  startFleetDuty,
  getMiningModules,
  startFleetAttack,
  requestFleetAttackStop,
  stopOperation,
  preemptOperationForQrf,
  reconcileTransientOperations,
  reconcilePendingUpgradePurchases,
  deferUnavailableUpgradeWaiters,
  substitutePurchasableUpgradeModule,
  substitutePurchasableUpgradeAmmo,
  reconcileIncompatibleFittedModules,
  resolveRefitRungForHull,
  resolveSeededT1Module,
  buildRefitT1WeaponAmmo,
  isActiveHullCompletelyNaked,
  computeReplenishLocalCoverage,
  fitLocalHangarPartsInPlace,
  canShipDockAtStationID,
  rerouteUndockableStation,
  advanceRelocation,
  findThreatEvacuationStation,
  refitFailureCooldown,
  refitRungCache,
};
