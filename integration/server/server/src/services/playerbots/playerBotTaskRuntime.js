"use strict";

const { isDeepStrictEqual } = require("node:util");
const { createTableRepository } = require("../../gameStore/tableRepository");

const TABLE = "playerBots";
const STORAGE_PATH = "/_tasks";
const RECORDS_PATH = "/_taskRecords";
const MAX_ATTEMPTS = 3;
const LEASE_MS = 60_000;
const HISTORY_LIMIT = 500;
const repo = createTableRepository("service:playerbots", { strict: true });
const EMPTY_QUEUE_TASKS = Object.freeze({});
const MAX_PARSED_ISO_TIME_CACHE = 8192;
const MAX_INCREMENTAL_TASK_CHANGES = 64;
const parsedIsoTimeCache = new Map();
let taskQueueRevision = 0;
let activeTaskIndex = null;

function parseTaskTimeMs(iso) {
  if (typeof iso !== "string" || !iso) return NaN;
  let ms = parsedIsoTimeCache.get(iso);
  if (ms !== undefined) return ms;
  ms = Date.parse(iso);
  if (parsedIsoTimeCache.size >= MAX_PARSED_ISO_TIME_CACHE) {
    parsedIsoTimeCache.clear();
  }
  parsedIsoTimeCache.set(iso, ms);
  return ms;
}

function isArrayIndexTaskKey(key) {
  if (typeof key !== "string" || !key) return false;
  const num = Number(key);
  return Number.isInteger(num) && num >= 0 && num < 4294967295 && String(num) === key;
}

function isHistoryTaskStatus(status) {
  return status === "completed" || status === "failed" || status === "canceled";
}

function insertOrderedByTaskOrder(list, entry) {
  const targetOrder = entry.order;
  const len = list.length;
  if (len === 0 || list[len - 1].order <= targetOrder) {
    list.push(entry);
    return;
  }
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].order <= targetOrder) lo = mid + 1;
    else hi = mid;
  }
  list.splice(lo, 0, entry);
}

function removeByTaskKey(list, key) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].key === key) {
      list.splice(i, 1);
      return true;
    }
  }
  return false;
}

function indexAddTaskRecord(index, key, task, order) {
  if (!task || typeof task !== "object") return;
  index.indexedByKey.set(key, task);
  const status = task.status;
  if (status === "leased" || status === "queued") {
    if (status === "leased") {
      insertOrderedByTaskOrder(index.leased, { key, task, order });
    } else {
      let bucket = index.queuedByKind.get(task.kind);
      if (!bucket) {
        bucket = { entries: [], sorted: true };
        index.queuedByKind.set(task.kind, bucket);
      }
      bucket.entries.push({
        key,
        task,
        priority: Number(task.priority),
        createdAtMs: parseTaskTimeMs(task.createdAt),
        order,
      });
      if (bucket.entries.length > 1) bucket.sorted = false;
      index.queuedCountByKind.set(task.kind, bucket.entries.length);
    }
    const ownerKindKey = `${task.kind}:${Math.trunc(Number(task.resourceOwnerCharacterID) || 0)}`;
    let ownerBucket = index.activeByOwnerKind.get(ownerKindKey);
    if (!ownerBucket) {
      ownerBucket = [];
      index.activeByOwnerKind.set(ownerKindKey, ownerBucket);
    }
    ownerBucket.push({ key, task });
    if (task.dedupeKey) {
      let dedupeBucket = index.dedupeBuckets.get(task.dedupeKey);
      if (!dedupeBucket) {
        dedupeBucket = [];
        index.dedupeBuckets.set(task.dedupeKey, dedupeBucket);
      }
      insertOrderedByTaskOrder(dedupeBucket, { key, task, order });
      index.activeByDedupeKey.set(task.dedupeKey, dedupeBucket[0].task);
    }
  } else if (isHistoryTaskStatus(status)) {
    index.historyCount += 1;
  }
}

function indexRemoveTaskRecord(index, key, prevTask) {
  if (!prevTask || typeof prevTask !== "object") return;
  index.indexedByKey.delete(key);
  const status = prevTask.status;
  if (status === "leased" || status === "queued") {
    if (status === "leased") {
      removeByTaskKey(index.leased, key);
    } else {
      const bucket = index.queuedByKind.get(prevTask.kind);
      if (bucket) {
        removeByTaskKey(bucket.entries, key);
        if (bucket.entries.length === 0) {
          index.queuedByKind.delete(prevTask.kind);
          index.queuedCountByKind.delete(prevTask.kind);
        } else {
          index.queuedCountByKind.set(prevTask.kind, bucket.entries.length);
        }
      }
    }
    const ownerKindKey = `${prevTask.kind}:${Math.trunc(Number(prevTask.resourceOwnerCharacterID) || 0)}`;
    const ownerBucket = index.activeByOwnerKind.get(ownerKindKey);
    if (ownerBucket) {
      removeByTaskKey(ownerBucket, key);
      if (ownerBucket.length === 0) {
        index.activeByOwnerKind.delete(ownerKindKey);
      }
    }
    if (prevTask.dedupeKey) {
      const dedupeBucket = index.dedupeBuckets.get(prevTask.dedupeKey);
      if (dedupeBucket) {
        removeByTaskKey(dedupeBucket, key);
        if (dedupeBucket.length === 0) {
          index.dedupeBuckets.delete(prevTask.dedupeKey);
          index.activeByDedupeKey.delete(prevTask.dedupeKey);
        } else {
          index.activeByDedupeKey.set(prevTask.dedupeKey, dedupeBucket[0].task);
        }
      }
    }
  } else if (isHistoryTaskStatus(status)) {
    if (index.historyCount > 0) index.historyCount -= 1;
  }
}

function applyIncrementalTaskIndexUpdate(index, changedKeys, postWriteSourceTasks, nextRevision) {
  if (!postWriteSourceTasks || typeof postWriteSourceTasks !== "object") {
    return false;
  }
  for (const key of changedKeys) {
    const hasNext = Object.prototype.hasOwnProperty.call(postWriteSourceTasks, key);
    if (hasNext && !index.keyOrder.has(key) && index.keyOrder.size > 0 && isArrayIndexTaskKey(key)) {
      return false;
    }
  }
  for (const key of changedKeys) {
    const prevTask = index.indexedByKey.get(key);
    if (prevTask !== undefined) {
      indexRemoveTaskRecord(index, key, prevTask);
    }
    if (Object.prototype.hasOwnProperty.call(postWriteSourceTasks, key)) {
      let order = index.keyOrder.get(key);
      if (order === undefined) {
        order = index.nextOrder++;
        index.keyOrder.set(key, order);
      }
      const nextTask = postWriteSourceTasks[key];
      if (nextTask && typeof nextTask === "object") {
        indexAddTaskRecord(index, key, nextTask, order);
      }
    } else {
      index.keyOrder.delete(key);
    }
  }
  index.tasks = postWriteSourceTasks;
  index.revision = nextRevision;
  index.incrementalUpdates += 1;
  return true;
}

function getQueueOverlay(queue) {
  if (!queue.overlay) queue.overlay = new Map();
  return queue.overlay;
}

function readQueueTask(queue, taskID) {
  const key = String(taskID || "").trim().toUpperCase();
  if (!key) return null;
  if (queue.overlay && queue.overlay.has(key)) return queue.overlay.get(key);
  return Object.prototype.hasOwnProperty.call(queue.tasks, key) ? queue.tasks[key] : null;
}

function getActiveTaskIndex(queue) {
  const sourceTasks = queue.tasks;
  if (activeTaskIndex && activeTaskIndex.tasks === sourceTasks && activeTaskIndex.revision === taskQueueRevision) {
    return activeTaskIndex;
  }
  const index = {
    tasks: sourceTasks,
    revision: taskQueueRevision,
    leased: [],
    queuedByKind: new Map(),
    queuedCountByKind: new Map(),
    activeByOwnerKind: new Map(),
    activeByDedupeKey: new Map(),
    dedupeBuckets: new Map(),
    keyOrder: new Map(),
    indexedByKey: new Map(),
    historyCount: 0,
    nextOrder: 0,
    fullBuilds: (activeTaskIndex ? activeTaskIndex.fullBuilds : 0) + 1,
    incrementalUpdates: activeTaskIndex ? activeTaskIndex.incrementalUpdates : 0,
  };
  const keys = Object.keys(sourceTasks);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const order = index.nextOrder++;
    index.keyOrder.set(key, order);
    const task = sourceTasks[key];
    if (!task || typeof task !== "object") continue;
    indexAddTaskRecord(index, key, task, order);
  }
  activeTaskIndex = index;
  return activeTaskIndex;
}

function hasPendingTaskForOwner(kind, characterID, dedupeKey = "") {
  const normalizedKind = normalizeTaskKind(kind);
  const ownerID = Math.trunc(Number(characterID)) || 0;
  if (!normalizedKind || ownerID <= 0) return false;
  const normalizedDedupe = dedupeKey ? String(dedupeKey).trim() : "";
  const index = getActiveTaskIndex(readQueue());
  if (normalizedDedupe) {
    const hit = index.activeByDedupeKey.get(normalizedDedupe);
    if (hit && hit.kind === normalizedKind && Number(hit.resourceOwnerCharacterID) === ownerID) {
      return true;
    }
    const bucket = index.activeByOwnerKind.get(`${normalizedKind}:${ownerID}`);
    if (!bucket) return false;
    for (let i = 0; i < bucket.length; i += 1) {
      if (bucket[i].task.dedupeKey === normalizedDedupe) return true;
    }
    return false;
  }
  const bucket = index.activeByOwnerKind.get(`${normalizedKind}:${ownerID}`);
  return Boolean(bucket && bucket.length > 0);
}

function flushQueueTable() {
  const flush = repo.flushTableSync(TABLE);
  if (!flush || flush.success !== true) {
    throw new Error(flush && flush.errorMsg || "PLAYERBOT_TASK_QUEUE_FLUSH_FAILED");
  }
}

async function flushQueueTableDurable() {
  if (process.env.EVEJS_MOD_EVEJS_PLAYERBOTS_DURABLE_ASYNC_FLUSH === "0") {
    flushQueueTable();
    return;
  }
  let durableFlush = null;
  if (repo && typeof repo.flushTableDurable === "function") {
    durableFlush = (table) => repo.flushTableDurable(table);
  } else if (repo && repo.domain === "service:playerbots") {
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
        durableFlush = (table) => gameStore.flushTableDurable(table);
      }
    } catch (_) {
      durableFlush = null;
    }
  }
  if (!durableFlush) {
    flushQueueTable();
    return;
  }
  const flush = await durableFlush(TABLE);
  if (!flush || flush.success !== true) {
    throw new Error((flush && flush.errorMsg) || "PLAYERBOT_TASK_QUEUE_FLUSH_FAILED");
  }
}

function readQueue() {
  repo.ensureTable(TABLE);
  const result = repo.read(TABLE, STORAGE_PATH);
  const data = result.success && result.data && typeof result.data === "object"
    ? result.data
    : {};
  const legacy = data.tasks && typeof data.tasks === "object";
  const records = legacy ? data.tasks : repo.read(TABLE, RECORDS_PATH).data;
  const nextSequence = Math.max(1, Math.trunc(Number(data.nextSequence) || 1));
  return {
    nextSequence,
    initialSequence: nextSequence,
    tasks: records && typeof records === "object" ? records : EMPTY_QUEUE_TASKS,
    changed: new Set(),
    legacy,
  };
}

// Overlay writes avoid shallow-cloning the full task map.

function cloneTask(task) {
  return task && typeof task === "object"
    ? JSON.parse(JSON.stringify(task))
    : null;
}

function mutableTask(queue, taskID) {
  const key = String(taskID || "").trim().toUpperCase();
  const current = readQueueTask(queue, key);
  if (!current || typeof current !== "object") return null;
  const overlay = getQueueOverlay(queue);
  const task = overlay.has(key) ? current : { ...current };
  overlay.set(key, task);
  queue.changed.add(key);
  return task;
}

function insertTask(queue, taskID, task) {
  getQueueOverlay(queue).set(taskID, task);
  queue.changed.add(taskID);
}

function saveQueue(queue, options = {}) {
  const preWriteSourceTasks = queue.tasks;
  const canUpdateIncrementally = Boolean(
    !queue.legacy &&
    activeTaskIndex &&
    activeTaskIndex.tasks === preWriteSourceTasks &&
    activeTaskIndex.revision === taskQueueRevision &&
    queue.changed.size <= MAX_INCREMENTAL_TASK_CHANGES,
  );
  taskQueueRevision += 1;
  const nextRevision = taskQueueRevision;
  const check = (result) => {
    if (!result.success) throw new Error(result.errorMsg || "PLAYERBOT_TASK_QUEUE_WRITE_FAILED");
  };

  if (queue.legacy) {
    // The legacy row and all migrated records enter the same fenced commit.
    // Until metadata changes, reads continue to use the old representation.
    const merged = { ...queue.tasks };
    if (queue.overlay) {
      for (const [taskID, task] of queue.overlay) {
        if (task) merged[taskID] = task;
        else delete merged[taskID];
      }
    }
    check(repo.write(TABLE, RECORDS_PATH, merged));
    activeTaskIndex = null;
  } else {
    for (const taskID of queue.changed) {
      const path = `${RECORDS_PATH}/${taskID}`;
      const task = readQueueTask(queue, taskID);
      if (task) check(repo.write(TABLE, path, task));
      else {
        const result = repo.remove(TABLE, path);
        if (result.errorMsg !== "ENTRY_NOT_FOUND") check(result);
      }
    }
  }
  if (queue.legacy || queue.nextSequence !== queue.initialSequence) {
    check(repo.write(TABLE, STORAGE_PATH, { nextSequence: queue.nextSequence }));
  }
  if (canUpdateIncrementally && activeTaskIndex) {
    const postRead = repo.read(TABLE, RECORDS_PATH);
    const postWriteSourceTasks = postRead && postRead.success && postRead.data && typeof postRead.data === "object"
      ? postRead.data
      : (queue.changed.size === 0 ? preWriteSourceTasks : null);
    if (!applyIncrementalTaskIndexUpdate(activeTaskIndex, queue.changed, postWriteSourceTasks, nextRevision)) {
      activeTaskIndex = null;
    }
  } else {
    activeTaskIndex = null;
  }
  if (options && options.flush === false) return queue;
  flushQueueTable();
  return queue;
}

async function saveQueueDurable(queue) {
  saveQueue(queue, { flush: false });
  await flushQueueTableDurable();
  return queue;
}

function normalizeTaskKind(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9.-]/g, "");
}

function pruneHistory(queue) {
  const overlay = queue.overlay;
  if (!queue.legacy) {
    const index = getActiveTaskIndex(queue);
    let delta = 0;
    if (overlay) {
      for (const [key, task] of overlay) {
        const base = Object.prototype.hasOwnProperty.call(queue.tasks, key) ? queue.tasks[key] : null;
        const baseWasHistory = Boolean(base && (base.status === "completed" || base.status === "failed" || base.status === "canceled"));
        const nextIsHistory = Boolean(task && (task.status === "completed" || task.status === "failed" || task.status === "canceled"));
        if (nextIsHistory && !baseWasHistory) delta += 1;
        else if (!nextIsHistory && baseWasHistory) delta -= 1;
      }
    }
    if (index.historyCount + delta <= HISTORY_LIMIT) return;
  }
  const completed = [];
  const sourceTasks = queue.tasks;
  const keys = Object.keys(sourceTasks);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (overlay && overlay.has(key)) continue;
    const task = sourceTasks[key];
    if (task && (task.status === "completed" || task.status === "failed" || task.status === "canceled")) {
      completed.push(task);
    }
  }
  if (overlay) {
    for (const task of overlay.values()) {
      if (task && (task.status === "completed" || task.status === "failed" || task.status === "canceled")) {
        completed.push(task);
      }
    }
  }
  if (completed.length <= HISTORY_LIMIT) return;
  const timedCompleted = new Array(completed.length);
  for (let i = 0; i < completed.length; i += 1) {
    const task = completed[i];
    timedCompleted[i] = [task, parseTaskTimeMs(task.updatedAt || task.createdAt)];
  }
  timedCompleted.sort((left, right) => right[1] - left[1]);
  const targetOverlay = getQueueOverlay(queue);
  for (let i = HISTORY_LIMIT; i < timedCompleted.length; i += 1) {
    const task = timedCompleted[i][0];
    targetOverlay.set(task.taskID, null);
    queue.changed.add(task.taskID);
  }
}

function enqueueTasks(entries = [], enqueueOptions = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const queue = readQueue();
  const index = getActiveTaskIndex(queue);
  const overlayByDedupeKey = new Map();
  let changed = false;
  const results = [];
  for (const rawOptions of entries) {
    const options = rawOptions && typeof rawOptions === "object" ? rawOptions : {};
    const kind = normalizeTaskKind(options.kind);
    const capability = String(options.capability || "").trim().toLowerCase();
    if (!kind || !capability) throw new Error("PLAYERBOT_TASK_KIND_AND_CAPABILITY_REQUIRED");
    const resourceOwnerCharacterID = Math.trunc(Number(options.resourceOwnerCharacterID) || 0);
    const dedupeKey = String(options.dedupeKey || "").trim().slice(0, 180) || null;
    const duplicate = dedupeKey
      ? index.activeByDedupeKey.get(dedupeKey) || overlayByDedupeKey.get(dedupeKey) || null
      : null;
    if (duplicate) {
      results.push({ created: false, task: cloneTask(duplicate) });
      continue;
    }
    const now = new Date().toISOString();
    const sequence = queue.nextSequence++;
    const taskID = `PB${String(sequence).padStart(8, "0")}`;
    const task = {
      taskID,
      kind,
      capability,
      status: "queued",
      priority: Math.max(-100, Math.min(100, Math.trunc(Number(options.priority) || 0))),
      targetCharacterID: resourceOwnerCharacterID || null,
      resourceOwnerCharacterID: resourceOwnerCharacterID || null,
      requestedByCharacterID: Math.trunc(Number(options.requestedByCharacterID) || 0) || null,
      requestedBy: options.requestedBy === "system" ? "system" : "player",
      dedupeKey,
      payload: options.payload && typeof options.payload === "object" ? options.payload : {},
      providerCharacterID: null,
      leaseToken: null,
      leaseExpiresAtMs: null,
      attempts: 0,
      failureCount: 0,
      nextAttemptAtMs: null,
      result: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    insertTask(queue, taskID, task);
    if (dedupeKey && !overlayByDedupeKey.has(dedupeKey)) {
      overlayByDedupeKey.set(dedupeKey, task);
    }
    changed = true;
    results.push({ created: true, task: cloneTask(task) });
  }
  pruneHistory(queue);
  if (changed) saveQueue(queue, enqueueOptions && enqueueOptions.flush === false ? { flush: false } : undefined);
  return results;
}

function enqueueTask(options = {}, enqueueOptions = {}) {
  return enqueueTasks([options], enqueueOptions)[0];
}

async function enqueueTasksDurable(entries = []) {
  const results = enqueueTasks(entries, { flush: false });
  if (results.some((entry) => entry && entry.created === true)) {
    await flushQueueTableDurable();
  }
  return results;
}

async function enqueueTaskDurable(options = {}) {
  const results = await enqueueTasksDurable([options]);
  return results[0];
}

// Every queued task of one kind, without listTasks' 100-row page limit.
function listQueuedTasksOfKind(kind) {
  const normalized = normalizeTaskKind(kind);
  if (!normalized) return [];
  const queue = readQueue();
  const bucket = getActiveTaskIndex(queue).queuedByKind.get(normalized);
  if (!bucket || !bucket.entries.length) return [];
  const out = [];
  for (let i = 0; i < bucket.entries.length; i += 1) {
    const entry = bucket.entries[i];
    const task = readQueueTask(queue, entry.key) || entry.task;
    if (task && task.status === "queued" && task.kind === normalized) {
      out.push(cloneTask(task));
    }
  }
  return out;
}

// Pilots that alone can do a queued task (the owner of a PI colony, say).
function listQueuedResourceOwners() {
  const owners = new Set();
  const queue = readQueue();
  const index = getActiveTaskIndex(queue);
  for (const bucket of index.queuedByKind.values()) {
    for (let i = 0; i < bucket.entries.length; i += 1) {
      const entry = bucket.entries[i];
      const task = readQueueTask(queue, entry.key) || entry.task;
      if (task && task.status === "queued" && Number(task.resourceOwnerCharacterID) > 0) {
        owners.add(Number(task.resourceOwnerCharacterID));
      }
    }
  }
  return owners;
}

const routeTaskIndex = (() => {
  let cached = null;
  return {
    find(characterID, tasks, revision, build, clone) {
      let view;
      if (revision != null && cached && cached.tasks === tasks && cached.revision === revision) {
        view = cached;
      } else {
        const routes = new Map();
        for (const task of build()) {
          if (task.kind !== "playerbot.space.route" || !["queued", "leased"].includes(task.status)) continue;
          const owner = Number(task.resourceOwnerCharacterID);
          if (!Number.isNaN(owner) && !routes.has(owner)) routes.set(owner, task);
        }
        view = { tasks, revision, routes };
        cached = revision == null ? null : view;
      }
      const hit = view.routes.get(Number(characterID));
      return hit ? clone(hit) : null;
    },
  };
})();
function listTasks(options = {}) {
  return listTaskRecords(options).map(cloneTask);
}
function findActiveRouteTask(characterID) {
  const queue = readQueue();
  const revision = typeof taskQueueRevision === "number" ? taskQueueRevision : null;
  return routeTaskIndex.find(characterID, queue.tasks, revision, () => listTaskRecords({ limit: 100 }), cloneTask);
}
function listTaskRecords(options = {}) {
  const status = String(options.status || "").trim().toLowerCase();
  const limit = Math.max(1, Math.min(100, Math.trunc(Number(options.limit) || 25)));
  const tasks = readQueue().tasks;
  return Object.values(tasks)
    .filter((task) => task && (!status || task.status === status))
    .sort((left, right) => {
      const leftActive = ["queued", "leased"].includes(left.status);
      const rightActive = ["queued", "leased"].includes(right.status);
      if (leftActive !== rightActive) return leftActive ? -1 : 1;
      if (leftActive && Number(left.priority) !== Number(right.priority)) {
        return Number(right.priority) - Number(left.priority);
      }
      const parseTime = typeof parseTaskTimeMs === "function" ? parseTaskTimeMs : Date.parse;
      return parseTime(right.updatedAt || right.createdAt) - parseTime(left.updatedAt || left.createdAt);
    })
    .slice(0, limit);
}

// Compact all-queue projection for the operator dashboard. Unlike listTasks,
// this counts the complete queue without cloning its retained task history.
function getDashboardTaskSummary() {
  const queue = readQueue().tasks;
  const byStatus = {};
  const byKind = {};
  const byCharacter = {};
  let total = 0;
  for (const task of Object.values(queue)) {
    if (!task || typeof task !== "object") continue;
    total += 1;
    const status = String(task.status || "unknown");
    const kind = String(task.kind || "other");
    byStatus[status] = (byStatus[status] || 0) + 1;
    byKind[kind] = (byKind[kind] || 0) + 1;
    if (!(["queued", "leased"].includes(status))) continue;
    const characterIDs = new Set([
      Number(task.providerCharacterID) || 0,
      Number(task.resourceOwnerCharacterID) || 0,
      Number(task.targetCharacterID) || 0,
    ].filter((id) => Number.isSafeInteger(id) && id > 0));
    for (const characterID of characterIDs) {
      const rows = byCharacter[String(characterID)] || (byCharacter[String(characterID)] = []);
      if (rows.length >= 3) continue;
      rows.push({
        taskID: String(task.taskID || ""),
        kind,
        status,
        stage: String(task.progress && (task.progress.phase || task.progress.stage) || ""),
        updatedAt: String(task.updatedAt || task.createdAt || ""),
      });
    }
  }
  return { total, byStatus, byKind, byCharacter };
}

function getTask(taskID) {
  return cloneTask(readQueueTask(readQueue(), taskID));
}

function getAvailableProviders(task, bots) {
  let candidates = bots.filter((bot) =>
    bot && Number(bot.characterID) > 0 && bot.status !== "paused" &&
    bot.autonomyPaused !== true && !bot.currentTask,
  );
  if (task.resourceOwnerCharacterID) {
    candidates = candidates.filter((bot) =>
      Number(bot.characterID) === Number(task.resourceOwnerCharacterID),
    );
    return candidates;
  }

  const specialists = candidates.filter((bot) => bot.specialty === task.capability);
  const specialistCorps = specialists.filter((bot) =>
    Number(bot.corporationID) === Number(bot.specialtyCorporationID),
  );
  const preferred = specialistCorps.length ? specialistCorps : specialists;
  if (preferred.length) {
    const preferredIDs = new Set(preferred.map((bot) => Number(bot.characterID)));
    candidates = [
      ...preferred,
      ...candidates.filter((bot) => !preferredIDs.has(Number(bot.characterID))),
    ];
  }
  return candidates.sort((left, right) => {
    const leftSpecialist = left.specialty === task.capability ? 0 : 1;
    const rightSpecialist = right.specialty === task.capability ? 0 : 1;
    return leftSpecialist - rightSpecialist ||
      (Number(left.lastTaskAssignedAtMs) || 0) - (Number(right.lastTaskAssignedAtMs) || 0) ||
      Number(left.characterID) - Number(right.characterID);
  });
}

function reconcileLeases(options = {}) {
  const requestedNow = typeof options === "number" ? options : Number(options.nowMs);
  const nowMs = Number.isFinite(requestedNow)
    ? Math.max(0, Math.trunc(requestedNow))
    : Date.now();
  const forceRecovery = typeof options === "object" && options.force === true;
  const skipFlush = Boolean(options && typeof options === "object" && options.flush === false);
  const queue = readQueue();
  const index = getActiveTaskIndex(queue);
  if (!index.leased.length) return { recovered: 0 };
  const runtime = require("./playerBotRuntime");
  const hasDirectBotRead = typeof runtime.getBotByCharacterID === "function";
  const providerCache = hasDirectBotRead ? new Map() : null;
  let botByID = null;
  let recovered = 0;
  for (const { key: taskID, task: indexedTask } of index.leased) {
    const task = queue.tasks[taskID] || indexedTask;
    if (!task || task.status !== "leased") continue;
    const leaseExpired = forceRecovery || Number(task.leaseExpiresAtMs) <= nowMs;
    const inFlightPlanetaryExport = task.kind === "playerbot.planetary.autoexport" &&
      task.progress && task.progress.phase === "launching";
    // A live launch may still be inside the normal PI authority call. Keep its
    // lease until it expires; startup recovery can reconcile it immediately.
    if (inFlightPlanetaryExport && !leaseExpired) continue;
    const providerID = Math.trunc(Number(task.providerCharacterID) || 0);
    let provider = null;
    if (providerID > 0) {
      if (providerCache) {
        if (!providerCache.has(providerID)) {
          providerCache.set(providerID, runtime.getBotByCharacterID(providerID) || null);
        }
        provider = providerCache.get(providerID);
      } else {
        if (!botByID) {
          botByID = new Map(runtime.listBots().map((bot) => [Number(bot.characterID), bot]));
        }
        provider = botByID.get(providerID) || null;
      }
    }
    const providerUnavailable = !provider || provider.status === "paused" || provider.autonomyPaused === true;
    if (!leaseExpired && !providerUnavailable) continue;
    const changedTask = mutableTask(queue, taskID);
    changedTask.lastError = providerUnavailable ? "provider unavailable during reconciliation" : "task lease expired";
    changedTask.updatedAt = new Date(nowMs).toISOString();
    changedTask.providerCharacterID = null;
    changedTask.leaseToken = null;
    changedTask.leaseExpiresAtMs = null;
    changedTask.status = changedTask.kind === "playerbot.space.route" || inFlightPlanetaryExport
      ? "queued"
      : Number(changedTask.attempts) >= MAX_ATTEMPTS ? "failed" : "queued";
    if (provider && String(provider.currentTask || "") === String(changedTask.taskID)) {
      runtime.setBotAutonomyState(provider.characterID, {
        status: "idle",
        currentTask: null,
      }, { flush: false });
    }
    recovered += 1;
  }
  if (recovered) {
    pruneHistory(queue);
    saveQueue(queue, skipFlush ? { flush: false } : undefined);
  }
  return { recovered };
}

async function reconcileLeasesDurable(options = {}) {
  const baseOptions = typeof options === "number"
    ? { nowMs: options, flush: false }
    : { ...(options && typeof options === "object" ? options : {}), flush: false };
  const result = reconcileLeases(baseOptions);
  if (result.recovered > 0) {
    await flushQueueTableDurable();
  }
  return result;
}

function claimNextTask(options = {}) {
  const supportedKinds = new Set((options.supportedKinds || []).map(normalizeTaskKind));
  if (!supportedKinds.size) return null;
  const excludedTaskIDs = new Set((Array.isArray(options.excludeTaskIDs) ? options.excludeTaskIDs : [])
    .map((taskID) => String(taskID || "").trim().toUpperCase()));
  const allowedProviderIDs = options.providerCharacterIDSet instanceof Set ? options.providerCharacterIDSet : Array.isArray(options.providerCharacterIDs)
    ? new Set(options.providerCharacterIDs.map((characterID) => Math.trunc(Number(characterID) || 0)))
    : null;
  if (options.skipReconcile !== true) reconcileLeases();
  const queue = readQueue();
  const index = options.taskID ? null : getActiveTaskIndex(queue);
  if (index) {
    let hasQueued = false;
    for (const kind of supportedKinds) {
      if ((index.queuedCountByKind.get(kind) || 0) > 0) {
        hasQueued = true;
        break;
      }
    }
    if (!hasQueued) return null;
  }
  const nowMs = Date.now();
  let tasks = [];
  const targetTaskID = options.taskID ? String(options.taskID).trim().toUpperCase() : "";
  if (targetTaskID) {
    const direct = readQueueTask(queue, targetTaskID);
    if (
      direct &&
      direct.status === "queued" &&
      supportedKinds.has(direct.kind) &&
      !excludedTaskIDs.has(String(direct.taskID || "").toUpperCase()) &&
      direct.taskID === targetTaskID &&
      (!Number(direct.nextAttemptAtMs) || Number(direct.nextAttemptAtMs) <= nowMs)
    ) {
      tasks = [direct];
    }
  } else {
    if (supportedKinds.size === 1) {
      const onlyKind = supportedKinds.values().next().value;
      const bucket = index.queuedByKind.get(onlyKind);
      if (bucket && bucket.entries.length) {
        if (!bucket.sorted) {
          bucket.entries.sort((left, right) =>
            right.priority - left.priority || left.createdAtMs - right.createdAtMs || left.order - right.order,
          );
          bucket.sorted = true;
        }
        for (const entry of bucket.entries) {
          const task = queue.tasks[entry.key] || entry.task;
          if (!task || task.status !== "queued") continue;
          if (excludedTaskIDs.size && excludedTaskIDs.has(String(task.taskID || "").toUpperCase())) continue;
          if (Number(task.nextAttemptAtMs) && Number(task.nextAttemptAtMs) > nowMs) continue;
          tasks.push(task);
        }
      }
    } else {
      const collected = [];
      for (const kind of supportedKinds) {
        const bucket = index.queuedByKind.get(kind);
        if (!bucket) continue;
        for (const entry of bucket.entries) {
          const task = queue.tasks[entry.key] || entry.task;
          if (!task || task.status !== "queued") continue;
          if (excludedTaskIDs.size && excludedTaskIDs.has(String(task.taskID || "").toUpperCase())) continue;
          if (Number(task.nextAttemptAtMs) && Number(task.nextAttemptAtMs) > nowMs) continue;
          collected.push({ ...entry, task });
        }
      }
      if (collected.length) {
        collected.sort((left, right) =>
          right.priority - left.priority || left.createdAtMs - right.createdAtMs || left.order - right.order,
        );
        tasks = collected.map((entry) => entry.task);
      }
    }
  }
  if (!tasks.length) return null;
  const runtime = require("./playerBotRuntime");
  const hasDirectBotRead = typeof runtime.getBotByCharacterID === "function";
  const directBotCache = hasDirectBotRead ? new Map() : null;
  let bots = null;
  let interrupts = null;
  let defense = null;
  const isCandidateReady = (candidate) => {
    if (!interrupts) interrupts = require("./playerBotInterruptRuntime");
    if (!defense) defense = require("./playerBotLocalDefenseAdapter");
    return (
      (!allowedProviderIDs || allowedProviderIDs.has(Number(candidate.characterID))) &&
      !interrupts.hasPending(candidate.characterID) &&
      !defense.hasLease(candidate.characterID) &&
      !interrupts.isBusy(candidate.characterID)
    );
  };
  for (const task of tasks) {
    let provider = null;
    if (task.resourceOwnerCharacterID && hasDirectBotRead) {
      const ownerID = Number(task.resourceOwnerCharacterID);
      if (ownerID > 0 && (!allowedProviderIDs || allowedProviderIDs.has(ownerID))) {
        if (!directBotCache.has(ownerID)) {
          directBotCache.set(ownerID, runtime.getBotByCharacterID(ownerID) || null);
        }
        const candidate = directBotCache.get(ownerID);
        if (
          candidate &&
          Number(candidate.characterID) > 0 &&
          candidate.status !== "paused" &&
          candidate.autonomyPaused !== true &&
          !candidate.currentTask &&
          isCandidateReady(candidate)
        ) {
          provider = candidate;
        }
      }
    } else {
      if (!bots) {
        bots = allowedProviderIDs
          ? Array.from(allowedProviderIDs, (id) => runtime.getBotByCharacterID(id)).filter(Boolean)
          : runtime.listBots();
      }
      provider = getAvailableProviders(task, bots).find(isCandidateReady) || null;
    }
    if (!provider) continue;
    const leasedTask = mutableTask(queue, task.taskID);
    const claimNowMs = Date.now();
    const token = `${leasedTask.taskID}:${Number(leasedTask.attempts) + 1}:${claimNowMs}`;
    leasedTask.status = "leased";
    leasedTask.providerCharacterID = Number(provider.characterID);
    leasedTask.leaseToken = token;
    leasedTask.leaseExpiresAtMs = claimNowMs + LEASE_MS;
    leasedTask.attempts = Number(leasedTask.attempts) + 1;
    leasedTask.updatedAt = new Date(claimNowMs).toISOString();
    saveQueue(queue, { flush: false });
    runtime.setBotAutonomyState(provider.characterID, {
      status: "working",
      currentTask: leasedTask.taskID,
      lastTaskAssignedAtMs: Math.max(
        claimNowMs,
        (Number(provider.lastTaskAssignedAtMs) || 0) + 1,
      ),
      lastTaskID: leasedTask.taskID,
    }, { flush: false });
    if (!options || options.flush !== false) flushQueueTable();
    return { task: cloneTask(leasedTask), provider };
  }
  return null;
}

async function claimNextTaskDurable(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const supportedKinds = new Set((opts.supportedKinds || []).map(normalizeTaskKind));
  if (!supportedKinds.size) return null;
  let dirty = false;
  if (opts.skipReconcile !== true) {
    const rec = reconcileLeases({ flush: false });
    dirty = rec.recovered > 0;
  }
  const claimed = claimNextTask({ ...opts, skipReconcile: true, flush: false });
  if (claimed || dirty) {
    await flushQueueTableDurable();
  }
  return claimed;
}

function releaseProvider(task, options = {}) {
  if (!task || !task.providerCharacterID) return;
  const provider = require("./playerBotRuntime").getBotByCharacterID(task.providerCharacterID);
  if (!provider) return;
  if (String(provider.currentTask || "") === String(task.taskID)) {
    require("./playerBotRuntime").setBotAutonomyState(provider.characterID, {
      status: provider.autonomyPaused ? "paused" : "idle",
      currentTask: null,
    }, options && options.flush === false ? { flush: false } : undefined);
  }
}

function prepareCompleteTask(taskID, leaseToken, result = {}) {
  const queue = readQueue();
  const key = String(taskID || "").trim().toUpperCase();
  const current = readQueueTask(queue, key);
  if (!current || current.status !== "leased" || current.leaseToken !== leaseToken) {
    return { stale: true, outcome: { success: false, stale: true } };
  }
  const task = mutableTask(queue, key);
  task.status = "completed";
  task.result = result && typeof result === "object" ? result : { value: String(result) };
  task.lastError = null;
  task.updatedAt = new Date().toISOString();
  task.leaseToken = null;
  task.leaseExpiresAtMs = null;
  const completedTask = cloneTask(task);
  releaseProvider(task, { flush: false });
  task.providerCharacterID = null;
  pruneHistory(queue);
  saveQueue(queue, { flush: false });
  return { stale: false, completedTask, taskSnapshot: cloneTask(task) };
}

function completeTask(taskID, leaseToken, result = {}) {
  const prepared = prepareCompleteTask(taskID, leaseToken, result);
  if (prepared.stale) return prepared.outcome;
  flushQueueTable();
  try { require("./playerBotCorporationPriorities").recordCompletedTask(prepared.completedTask); } catch (error) {
    // Priority accounting must not prevent the underlying task from completing.
  }
  return { success: true, task: prepared.taskSnapshot };
}

async function completeTaskDurable(taskID, leaseToken, result = {}) {
  const prepared = prepareCompleteTask(taskID, leaseToken, result);
  if (prepared.stale) return prepared.outcome;
  await flushQueueTableDurable();
  try { require("./playerBotCorporationPriorities").recordCompletedTask(prepared.completedTask); } catch (error) {
    // Priority accounting must not prevent the underlying task from completing.
  }
  return { success: true, task: prepared.taskSnapshot };
}

function updateTaskProgress(taskID, leaseToken, progress = {}) {
  const queue = readQueue();
  const key = String(taskID || "").trim().toUpperCase();
  const current = readQueueTask(queue, key);
  if (!current || current.status !== "leased" || current.leaseToken !== leaseToken) {
    return { success: false, stale: true };
  }
  const nextProgress = {
    ...(current.progress && typeof current.progress === "object" ? current.progress : {}),
    ...(progress && typeof progress === "object" ? progress : {}),
  };
  if (isDeepStrictEqual(current.progress, nextProgress)) {
    // Retry a previous failed fence even when the requested state is identical.
    if (!repo.flushTableSync(TABLE)?.success) throw new Error("PLAYERBOT_TASK_QUEUE_FLUSH_FAILED");
    return { success: true, task: cloneTask(current) };
  }
  const task = mutableTask(queue, key);
  task.progress = nextProgress;
  task.updatedAt = new Date().toISOString();
  saveQueue(queue);
  return { success: true, task: cloneTask(task) };
}

function deferTask(taskID, leaseToken, options = {}) {
  const queue = readQueue();
  const key = String(taskID || "").trim().toUpperCase();
  const current = readQueueTask(queue, key);
  if (!current || current.status !== "leased" || current.leaseToken !== leaseToken) {
    return { success: false, stale: true };
  }
  const task = mutableTask(queue, key);
  const nowMs = Date.now();
  const delayMs = Math.max(1000, Math.min(10 * 60 * 1000, Math.trunc(Number(options.delayMs) || 15_000)));
  task.status = "queued";
  if (!Number.isFinite(Number(task.failureCount))) {
    task.failureCount = Math.max(0, Number(task.attempts || 0) - 1);
  }
  task.nextAttemptAtMs = nowMs + delayMs;
  task.progress = {
    ...(task.progress && typeof task.progress === "object" ? task.progress : {}),
    ...(options.progress && typeof options.progress === "object" ? options.progress : {}),
  };
  task.lastError = null;
  task.updatedAt = new Date(nowMs).toISOString();
  task.leaseToken = null;
  task.leaseExpiresAtMs = null;
  releaseProvider(task, { flush: false });
  task.providerCharacterID = null;
  saveQueue(queue, options && options.flush === false ? { flush: false } : undefined);
  return { success: true, task: cloneTask(task) };
}

async function deferTaskDurable(taskID, leaseToken, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const outcome = deferTask(taskID, leaseToken, { ...opts, flush: false });
  if (!outcome.success) return outcome;
  await flushQueueTableDurable();
  return outcome;
}

function failTask(taskID, leaseToken, error, options = {}) {
  const queue = readQueue();
  const key = String(taskID || "").trim().toUpperCase();
  const current = readQueueTask(queue, key);
  if (!current || current.status !== "leased" || current.leaseToken !== leaseToken) {
    return { success: false, stale: true };
  }
  const task = mutableTask(queue, key);
  const legacyFailureCount = Math.max(0, Number(task.attempts || 0) - 1);
  const previousFailureCount = Number(task.failureCount);
  task.failureCount = (Number.isFinite(previousFailureCount)
    ? Math.max(0, Math.trunc(previousFailureCount))
    : legacyFailureCount) + 1;
  task.status = task.failureCount >= MAX_ATTEMPTS ? "failed" : "queued";
  task.nextAttemptAtMs = null;
  task.lastError = String(error && error.message || error || "unknown error").slice(0, 300);
  task.updatedAt = new Date().toISOString();
  task.leaseToken = null;
  task.leaseExpiresAtMs = null;
  releaseProvider(task, { flush: false });
  task.providerCharacterID = null;
  pruneHistory(queue);
  saveQueue(queue, options && options.flush === false ? { flush: false } : undefined);
  return { success: true, task: cloneTask(task) };
}

async function failTaskDurable(taskID, leaseToken, error) {
  const outcome = failTask(taskID, leaseToken, error, { flush: false });
  if (!outcome.success) return outcome;
  await flushQueueTableDurable();
  return outcome;
}

function pauseBot(bot) {
  if (!bot || !Number(bot.characterID)) return { success: false, message: "PLAYERBOT_NOT_FOUND" };
  const runtime = require("./playerBotRuntime");
  const result = runtime.setBotAutonomyState(bot.characterID, {
    paused: true,
    status: "paused",
  }, { flush: false });
  if (!result.success) return result;
  const queue = readQueue();
  const index = getActiveTaskIndex(queue);
  let released = 0;
  let inFlightTaskID = null;
  for (const { key: taskID, task: indexedTask } of index.leased) {
    const task = queue.tasks[taskID] || indexedTask;
    if (!task || task.status !== "leased" || Number(task.providerCharacterID) !== Number(bot.characterID)) continue;
    if (
      task.kind === "playerbot.planetary.autoexport" &&
      task.progress && task.progress.phase === "launching"
    ) {
      inFlightTaskID = task.taskID;
      continue;
    }
    const changedTask = mutableTask(queue, taskID);
    changedTask.status = "queued";
    changedTask.providerCharacterID = null;
    changedTask.leaseToken = null;
    changedTask.leaseExpiresAtMs = null;
    changedTask.lastError = "provider paused by operator";
    changedTask.updatedAt = new Date().toISOString();
    released += 1;
  }
  if (released) {
    runtime.setBotAutonomyState(bot.characterID, {
      currentTask: inFlightTaskID,
    }, { flush: false });
    saveQueue(queue);
  } else {
    runtime.setBotAutonomyState(bot.characterID, {
      currentTask: inFlightTaskID,
    });
  }
  return { success: true, released };
}

function resumeBot(bot) {
  if (!bot || !Number(bot.characterID)) return { success: false, message: "PLAYERBOT_NOT_FOUND" };
  const result = require("./playerBotRuntime").setBotAutonomyState(bot.characterID, {
    paused: false,
    status: "idle",
    currentTask: null,
  });
  if (result.success) {
    Promise.resolve(require("./playerBotAutonomyRuntime").ensurePendingNavigationTasks())
      .catch((error) => require("../../utils/logger").warn(
        `[PlayerBots] Navigation wake failed after resume char=${bot.characterID}: ${error.message}`,
      ));
  }
  return result;
}

function pauseBotsInCorporation(corporationID) {
  const normalizedCorporationID = Math.trunc(Number(corporationID) || 0);
  if (!normalizedCorporationID) return { success: false, message: "PLAYERBOT_CORPORATION_ID_REQUIRED" };
  const bots = require("./playerBotRuntime").listBots().filter((bot) =>
    Number(bot.corporationID) === normalizedCorporationID,
  );
  if (!bots.length) return { success: true, affected: 0, releasedTasks: 0 };
  let affected = 0;
  let releasedTasks = 0;
  const errors = [];
  for (const bot of bots) {
    try {
      const result = pauseBot(bot);
      if (!result.success) {
        errors.push(`${bot.characterName}:${result.message || "pause failed"}`);
        continue;
      }
      affected += 1;
      releasedTasks += Number(result.released) || 0;
    } catch (error) {
      errors.push(`${bot.characterName}:${String(error && error.message || error).slice(0, 160)}`);
    }
  }
  return {
    success: errors.length === 0,
    affected,
    releasedTasks,
    errors,
  };
}

function resumeBotsInCorporation(corporationID) {
  const normalizedCorporationID = Math.trunc(Number(corporationID) || 0);
  if (!normalizedCorporationID) return { success: false, message: "PLAYERBOT_CORPORATION_ID_REQUIRED" };
  const bots = require("./playerBotRuntime").listBots().filter((bot) =>
    Number(bot.corporationID) === normalizedCorporationID,
  );
  if (!bots.length) return { success: true, affected: 0 };
  let affected = 0;
  const errors = [];
  for (const bot of bots) {
    try {
      const result = resumeBot(bot);
      if (!result.success) {
        errors.push(`${bot.characterName}:${result.message || "resume failed"}`);
        continue;
      }
      affected += 1;
    } catch (error) {
      errors.push(`${bot.characterName}:${String(error && error.message || error).slice(0, 160)}`);
    }
  }
  return { success: errors.length === 0, affected, errors };
}

function retryTask(taskID) {
  const queue = readQueue();
  const key = String(taskID || "").trim().toUpperCase();
  const current = readQueueTask(queue, key);
  if (!current) return { success: false, message: "Task not found." };
  if (current.status !== "failed") {
    return { success: false, message: `Only failed tasks can be retried; this task is ${current.status}.` };
  }
  if (
    current.kind === "playerbot.trade.autobuy" ||
    (current.progress && current.progress.phase === "buying") ||
    (current.result && current.result.outcomeUnknown === true &&
      current.kind !== "playerbot.planetary.autoexport")
  ) {
    return {
      success: false,
      message: "This operation will not be retried automatically. Check the wallet and inventory outcome before setting up a new policy.",
    };
  }
  if (
    current.kind === "playerbot.planetary.autoexport" &&
    ((current.result && current.result.outcomeUnknown === true) ||
      (current.progress && current.progress.result && current.progress.result.outcomeUnknown === true))
  ) {
    return {
      success: false,
      message: "This uncertain PI launch will not be retried. Reconcile the Command Center, launch containers, and bot wallet before setting up a new policy.",
    };
  }
  const task = mutableTask(queue, key);
  task.status = "queued";
  task.attempts = 0;
  task.failureCount = 0;
  task.nextAttemptAtMs = null;
  task.providerCharacterID = null;
  task.leaseToken = null;
  task.leaseExpiresAtMs = null;
  task.result = null;
  task.lastError = null;
  task.updatedAt = new Date().toISOString();
  saveQueue(queue);
  if (task.kind === "playerbot.space.route") {
    Promise.resolve(require("./playerBotAutonomyRuntime").ensureNavigationTask(task.taskID))
      .catch((error) => require("../../utils/logger").warn(
        `[PlayerBots] Navigation wake failed after retry task=${task.taskID}: ${error.message}`,
      ));
  }
  return { success: true, task: cloneTask(task) };
}

function cancelTask(taskID, options = {}) {
  const queue = readQueue();
  const key = String(taskID || "").trim().toUpperCase();
  const current = readQueueTask(queue, key);
  if (!current) return { success: false, message: "Task not found." };
  if (!["queued", "leased"].includes(current.status)) {
    return { success: false, message: `Task ${current.taskID} is already ${current.status}.` };
  }
  if (current.status === "leased" && String(current.kind || "").startsWith("playerbot.trade.")) {
    return {
      success: false,
      message: "The market operation is running or being reconciled. Disable its policy and let it finish before canceling queued tasks.",
    };
  }
  if (
    current.kind === "playerbot.planetary.autoexport" &&
    ((current.progress && current.progress.phase === "launching") ||
      (current.result && current.result.outcomeUnknown === true) ||
      (current.progress && current.progress.result && current.progress.result.outcomeUnknown === true))
  ) {
    return {
      success: false,
      message: "The PI launch has started and must finish or be reconciled before the task can be canceled.",
    };
  }
  if (
    String(current.kind || "") === "playerbot.trade.autobuy" &&
    current.progress && current.progress.phase === "buying"
  ) {
    return {
      success: false,
      message: "The purchase reached its execution point and must be reconciled; do not cancel this task until automatic review finishes.",
    };
  }
  const task = mutableTask(queue, key);
  releaseProvider(task, { flush: false });
  task.status = "canceled";
  task.nextAttemptAtMs = null;
  task.lastError = "canceled by operator";
  task.updatedAt = new Date().toISOString();
  task.providerCharacterID = null;
  task.leaseToken = null;
  task.leaseExpiresAtMs = null;
  pruneHistory(queue);
  saveQueue(queue, options && options.flush === false ? { flush: false } : undefined);
  return { success: true, task: cloneTask(task) };
}

async function cancelTaskDurable(taskID) {
  const outcome = cancelTask(taskID, { flush: false });
  if (!outcome.success) return outcome;
  await flushQueueTableDurable();
  return outcome;
}

function requestExtractorMaintenance(bot, requesterCharacterID = null) {
  if (!bot || !Number(bot.characterID)) throw new Error("PLAYERBOT_NOT_FOUND");
  const maintenance = require("../planet/planetRuntimeStore").getExtractorMaintenanceCandidatesForCharacter(bot.characterID);
  if (!maintenance.planetIDs.length) {
    return {
      created: false,
      task: null,
      message: `${bot.characterName} has no expired extractors that need maintenance.`,
    };
  }
  return enqueueTask({
    kind: "planetary.extractor-maintenance",
    capability: "planetary",
    resourceOwnerCharacterID: Number(bot.characterID),
    requestedBy: requesterCharacterID ? "player" : "system",
    requestedByCharacterID: requesterCharacterID,
    dedupeKey: `planetary.extractor-maintenance:${Number(bot.characterID)}`,
    payload: { characterID: Number(bot.characterID), planetIDs: maintenance.planetIDs },
  });
}

function requestExtractorMaintenanceBatch(bots = [], options = {}) {
  const planetRuntime = require("../planet/planetRuntimeStore");
  const work = [];
  const eligibleBots = (Array.isArray(bots) ? bots : []).filter((bot) =>
    bot && Number(bot.characterID) > 0,
  );
  const maintenance = planetRuntime.getExtractorMaintenanceCandidatesForCharacters(
    eligibleBots.map((bot) => bot.characterID),
  );
  const coloniesByCharacter = maintenance.coloniesByCharacter;
  const planetIDsByCharacter = maintenance.planetIDsByCharacter;
  const colonyCount = Object.values(coloniesByCharacter)
    .reduce((total, count) => total + (Number(count) || 0), 0);
  for (const bot of eligibleBots) {
    const characterID = Number(bot.characterID);
    const planetIDs = planetIDsByCharacter[characterID] || [];
    if (!planetIDs.length) continue;
    work.push({
      kind: "planetary.extractor-maintenance",
      capability: "planetary",
      resourceOwnerCharacterID: characterID,
      requestedBy: "system",
      dedupeKey: `planetary.extractor-maintenance:${characterID}`,
      payload: { characterID, planetIDs },
    });
  }
  return { colonyCount, coloniesByCharacter, tasks: enqueueTasks(work, options) };
}

async function requestExtractorMaintenanceBatchDurable(bots = []) {
  const batch = requestExtractorMaintenanceBatch(bots, { flush: false });
  if (batch.tasks.some((entry) => entry && entry.created === true)) {
    await flushQueueTableDurable();
  }
  return batch;
}

module.exports = {
  listQueuedTasksOfKind,
  listQueuedResourceOwners,
  hasBlockingLease(characterID) {
    const queue = readQueue();
    return getActiveTaskIndex(queue).leased.some(({ key, task: indexedTask }) => {
      const task = queue.tasks[key] || indexedTask;
      return task && task.status === "leased" &&
        Number(task.providerCharacterID) === Number(characterID) && task.kind !== "playerbot.space.route";
    });
  },
  MAX_ATTEMPTS,
  cancelTask,
  claimNextTask,
  completeTask,
  deferTask,
  enqueueTask,
  enqueueTasks,
  failTask,
  getTask,
  getDashboardTaskSummary,
  listTasks,
  findActiveRouteTask,
  hasPendingTaskForOwner,
  flushQueueTableDurable,
  saveQueueDurable,
  claimNextTaskDurable,
  completeTaskDurable,
  deferTaskDurable,
  failTaskDurable,
  cancelTaskDurable,
  enqueueTaskDurable,
  enqueueTasksDurable,
  reconcileLeasesDurable,
  requestExtractorMaintenanceBatchDurable,
  _testingTaskIndex: {
    parseTaskTimeMs,
    getStats: () => ({
      hasIndex: Boolean(activeTaskIndex),
      fullBuilds: activeTaskIndex ? activeTaskIndex.fullBuilds : 0,
      incrementalUpdates: activeTaskIndex ? activeTaskIndex.incrementalUpdates : 0,
      parsedTimeCacheSize: parsedIsoTimeCache.size,
    }),
    invalidate: () => { activeTaskIndex = null; },
    clearParsedTimeCache: () => { parsedIsoTimeCache.clear(); },
  },
  pauseBotsInCorporation,
  pauseBot,
  reconcileLeases,
  requestExtractorMaintenance,
  requestExtractorMaintenanceBatch,
  resumeBot,
  resumeBotsInCorporation,
  retryTask,
  updateTaskProgress,
};

