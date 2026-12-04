"use strict";

const { cloneValue } = require("../../common/clone");
const database = require("../../gameStore");
const { createTableRepository } = require("../../gameStore/tableRepository");
const repository = createTableRepository("service:security", { strict: true });
const TABLE_NAME = "customsInspectionCases";
const TERMINAL_STATES = new Set([
  "ineligible", "not-selected", "clean", "surrendered", "evaded", "destroyed", "expired",
]);
let caseIndexByID = null;
let caseIDsByCharacterID = null;
let activeCaseIDs = null;
let caseIndexRoot = null;
let caseIndexGeneration = null;

function caseGeneration() {
  return typeof database.getTableWriteGeneration === "function"
    ? database.getTableWriteGeneration(TABLE_NAME)
    : null;
}

function readCachedRoot() {
  database.ensureTable(TABLE_NAME);
  const result = repository.read(TABLE_NAME, "/");
  if (!result || !result.success) throw new Error("CUSTOMS_CASE_READ_FAILED");
  return result.data && result.data.byCaseID || {};
}

function getCase(caseID) {
  const record = readCachedRoot()[String(caseID)];
  return record ? cloneValue(record) : null;
}

function removeCaseIndexEntry(caseID) {
  const previous = caseIndexByID.get(caseID);
  if (!previous) return;
  const characterCases = caseIDsByCharacterID.get(previous.characterID);
  characterCases?.delete(caseID);
  if (characterCases?.size === 0) caseIDsByCharacterID.delete(previous.characterID);
  if (previous.active) activeCaseIDs.delete(caseID);
  caseIndexByID.delete(caseID);
}

function addCaseIndexEntry(caseID, record) {
  const characterID = Number.isSafeInteger(record?.characterID) ? record.characterID : 0;
  const active = !TERMINAL_STATES.has(record?.state);
  caseIndexByID.set(caseID, { characterID, active });
  let characterCases = caseIDsByCharacterID.get(characterID);
  if (!characterCases) caseIDsByCharacterID.set(characterID, characterCases = new Set());
  characterCases.add(caseID);
  if (active) activeCaseIDs.add(caseID);
}

function ensureCaseIndex(cases) {
  const generation = caseGeneration();
  if (
    caseIndexByID &&
    caseIndexRoot === cases &&
    (generation === null || generation === caseIndexGeneration)
  ) {
    return;
  }
  caseIndexRoot = cases;
  caseIndexGeneration = generation;
  caseIndexByID = new Map();
  caseIDsByCharacterID = new Map();
  activeCaseIDs = new Set();
  for (const [caseID, record] of Object.entries(cases)) addCaseIndexEntry(caseID, record);
}

function listCases({ characterID, activeOnly = false } = {}) {
  const cases = readCachedRoot();
  ensureCaseIndex(cases);
  const filterCharacter = Boolean(characterID);
  const characterKey = Number(characterID);
  const candidates = filterCharacter
    ? caseIDsByCharacterID.get(characterKey) || []
    : activeOnly ? activeCaseIDs : Object.keys(cases);
  const selected = [];
  for (const caseID of candidates) {
    if (activeOnly && !activeCaseIDs.has(caseID)) continue;
    const record = cases[caseID];
    if (record) selected.push(cloneValue(record));
  }
  return selected;
}

function saveCase(record) {
  if (!record || !record.caseID) throw new Error("CUSTOMS_CASE_ID_REQUIRED");
  const caseID = String(record.caseID);
  if (caseIndexByID) ensureCaseIndex(readCachedRoot());
  const snapshot = cloneValue(record);
  const written = repository.write(TABLE_NAME, `/byCaseID/${caseID}`, snapshot);
  if (!written || !written.success) throw new Error("CUSTOMS_CASE_WRITE_FAILED");
  if (caseIndexByID) {
    removeCaseIndexEntry(caseID);
    addCaseIndexEntry(caseID, snapshot);
    caseIndexRoot = readCachedRoot();
    caseIndexGeneration = caseGeneration();
  }
  return cloneValue(record);
}

const DEFAULT_TERMINAL_CASE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_TERMINAL_CASES = 250;
const DEFAULT_PRUNE_SLICE_LIMIT = 2000;

function resolveCaseTimestampMs(record) {
  if (!record || typeof record !== "object") return 0;
  const candidates = [
    record.resolvedAtMs,
    record.updatedAtMs,
    record.answeredAtMs,
    record.dueAtMs,
    record.arrivedAtMs,
  ];
  for (const raw of candidates) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return 0;
}

function pruneTerminalCases(options = {}) {
  if (process.env.EVEJS_CUSTOMS_PRUNE_TERMINAL === "0") {
    return { success: true, removed: 0, skipped: true };
  }
  if (typeof database.isShutdownInProgress === "function" && database.isShutdownInProgress()) {
    return { success: true, removed: 0, skipped: true };
  }
  database.ensureTable(TABLE_NAME);
  const res = repository.read(TABLE_NAME, "/");
  const cases = res && res.success && res.data && res.data.byCaseID;
  if (!cases || typeof cases !== "object") {
    return { success: true, removed: 0 };
  }
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const configuredTtl = Number(
    options.maxAgeMs ?? process.env.EVEJS_CUSTOMS_TERMINAL_TTL_MS,
  );
  const maxAgeMs =
    Number.isFinite(configuredTtl) && configuredTtl >= 60_000
      ? Math.trunc(configuredTtl)
      : DEFAULT_TERMINAL_CASE_TTL_MS;
  const configuredMaxTerminal = Number(
    options.maxTerminal ?? process.env.EVEJS_CUSTOMS_MAX_TERMINAL_CASES,
  );
  const maxTerminal =
    Number.isFinite(configuredMaxTerminal) && configuredMaxTerminal >= 0
      ? Math.trunc(configuredMaxTerminal)
      : DEFAULT_MAX_TERMINAL_CASES;
  const sliceLimit = Math.max(
    1,
    Math.trunc(Number(options.sliceLimit) || DEFAULT_PRUNE_SLICE_LIMIT),
  );
  const cutoffMs = nowMs - maxAgeMs;

  const doomedIDs = [];
  const retainedTerminals = [];
  for (const key in cases) {
    if (!Object.prototype.hasOwnProperty.call(cases, key)) continue;
    const record = cases[key];
    if (!record || !TERMINAL_STATES.has(record.state)) continue;
    const ts = resolveCaseTimestampMs(record);
    if (ts > 0 && ts <= cutoffMs) {
      doomedIDs.push(key);
    } else {
      retainedTerminals.push({ key, ts });
    }
  }
  if (retainedTerminals.length > maxTerminal) {
    retainedTerminals.sort((a, b) => a.ts - b.ts || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const overflow = retainedTerminals.length - maxTerminal;
    for (let i = 0; i < overflow; i += 1) {
      doomedIDs.push(retainedTerminals[i].key);
    }
  }
  if (doomedIDs.length === 0) {
    return { success: true, removed: 0 };
  }

  const batchIDs = doomedIDs.slice(0, sliceLimit);
  const batchPaths = batchIDs.map((id) => `/byCaseID/${id}`);
  let removedIDs = [];
  if (typeof database.removePaths === "function") {
    const rmRes = database.removePaths(TABLE_NAME, batchPaths);
    const removedPaths = Array.isArray(rmRes && rmRes.removedPaths) ? rmRes.removedPaths : [];
    removedIDs = removedPaths.map((p) => p.slice("/byCaseID/".length));
  } else if (typeof repository.remove === "function") {
    for (const id of batchIDs) {
      const rm = repository.remove(TABLE_NAME, `/byCaseID/${id}`);
      if (rm && rm.success) removedIDs.push(id);
    }
  } else {
    const nextCases = { ...cases };
    for (const id of batchIDs) {
      delete nextCases[id];
      removedIDs.push(id);
    }
    repository.write(
      TABLE_NAME,
      "/",
      { version: 1, byCaseID: nextCases },
      { knownChangedPaths: batchPaths },
    );
  }

  if (removedIDs.length > 0 && caseIndexByID) {
    for (const id of removedIDs) {
      removeCaseIndexEntry(id);
    }
    caseIndexRoot = readCachedRoot();
    caseIndexGeneration = caseGeneration();
  }

  if (removedIDs.length > 0) {
    const role = String(database && database._processRole || "");
    if (!["world", "wallet", "scheduler"].includes(role) && typeof database.flushTablesAsync === "function") {
      database.flushTablesAsync([TABLE_NAME]);
    }
  }
  return { success: true, removed: removedIDs.length };
}

if (
  database &&
  database._processRole === "world" &&
  !process.env.NODE_TEST_CONTEXT &&
  process.env.EVEJS_TEST_STORE_ISOLATED !== "1" &&
  process.env.EVEJS_CUSTOMS_PRUNE_TERMINAL !== "0"
) {
  const initialPruneTimer = setTimeout(() => {
    try { pruneTerminalCases(); } catch (_) {}
  }, 20_000);
  if (typeof initialPruneTimer.unref === "function") initialPruneTimer.unref();
  const periodicPruneTimer = setInterval(() => {
    try { pruneTerminalCases(); } catch (_) {}
  }, 60_000);
  if (typeof periodicPruneTimer.unref === "function") periodicPruneTimer.unref();
}

module.exports = {
  TABLE_NAME,
  TERMINAL_STATES,
  getCase,
  listCases,
  saveCase,
  pruneTerminalCases,
};
