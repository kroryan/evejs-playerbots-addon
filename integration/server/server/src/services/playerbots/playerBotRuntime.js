"use strict";

const { performance } = require("node:perf_hooks");
const { createTableRepository } = require("../../gameStore/tableRepository");
const {
  getCharacterRecord,
} = require("../character/characterState");
const {
  getValidRandomName,
} = require("../character/characterNameRuntime");
const {
  createCustomCorporation,
  findCorporationByFoundingOperationID,
  findCorporationByName,
  getCorporationRecord,
  setCharacterAffiliation,
} = require("../corporation/corporationState");
const {
  ensureCharacterMemberState,
  getCorporationSessionRoleState,
} = require("../corporation/corporationRuntimeState");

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

function cascadeRemoveBotRecords(targetRepo, tableName, rawCharacterID) {
  const id = Math.trunc(Number(rawCharacterID) || 0);
  if (!Number.isSafeInteger(id) || id <= 0 || !targetRepo) return [];
  const perBotRowKeys = [
    `_playerBotDirectorBot_${id}`,
    `_playerBotInterrupt_${id}`,
    `_playerBotSkillEvo_${id}`,
    `_localDefenseDecision_${id}`,
  ];
  for (const key of perBotRowKeys) {
    try {
      targetRepo.remove(tableName, `/${key}`);
    } catch (_) {}
  }
  try {
    targetRepo.remove(tableName, `/_combatProgress/${id}`);
    const cp = targetRepo.read(tableName, "/_combatProgress");
    if (
      cp &&
      cp.success &&
      cp.data &&
      typeof cp.data === "object" &&
      Object.prototype.hasOwnProperty.call(cp.data, String(id))
    ) {
      const nextCp = { ...cp.data };
      delete nextCp[String(id)];
      targetRepo.write(tableName, "/_combatProgress", nextCp);
    }
  } catch (_) {}
  try {
    const histTable = "playerBotOperationHistory";
    if (typeof targetRepo.ensureTable === "function") targetRepo.ensureTable(histTable);
    const removedHistKeys = [String(id)];
    targetRepo.remove(histTable, `/${id}`);
    const allHist = targetRepo.read(histTable, "/");
    if (allHist && allHist.success && allHist.data && typeof allHist.data === "object") {
      for (const [hKey, hEntry] of Object.entries(allHist.data)) {
        if (hKey !== String(id) && hEntry && Number(hEntry.characterID) === id) {
          targetRepo.remove(histTable, `/${hKey}`);
          removedHistKeys.push(hKey);
        }
      }
    }
    flushRowsSyncOrTable(targetRepo, histTable, removedHistKeys);
  } catch (_) {}
  try { require("./playerBotInterruptRuntime").forgetPilot?.(id); } catch (_) {}
  try { require("./playerBotCombatProgressRuntime").forgetPilot?.(id); } catch (_) {}
  try { require("./playerBotDirectorRuntime").forgetRemovedPilotDirectorState?.(id); } catch (_) {}
  try { require("./playerBotOperationRuntime").forgetRemovedPilotOperationHistory?.(id); } catch (_) {}
  try {
    const fitSkills = require("./playerBotFitSkills");
    fitSkills._testing?.evoStateCache?.delete?.(id);
    fitSkills._testing?.lastCheckedAt?.delete?.(id);
  } catch (_) {}
  try { require("./playerBotFitCatalogRuntime").forget?.({ characterID: id }); } catch (_) {}
  const extraFlushedKeys = [];
  try {
    const cf = targetRepo.read(tableName, "/_playerBotCatalogFits");
    if (
      cf &&
      cf.success &&
      cf.data &&
      typeof cf.data === "object" &&
      Object.prototype.hasOwnProperty.call(cf.data, String(id))
    ) {
      const nextCf = { ...cf.data };
      delete nextCf[String(id)];
      targetRepo.write(tableName, "/_playerBotCatalogFits", nextCf);
      extraFlushedKeys.push("_playerBotCatalogFits");
    }
  } catch (_) {}
  return [
    ...perBotRowKeys,
    `_combatProgress\u001f${id}`,
    "_combatProgress",
    ...extraFlushedKeys,
  ];
}

const TABLE = "playerBots";
const repo = createTableRepository("service:playerbots", { strict: true });
const DEFAULT_TARGET = 500;
const HARD_MAX = 15_000;
const DEFAULT_ROSTER_CEILING = HARD_MAX;
const MIN_CORPORATIONS = 6;
const MIN_BOTS_PER_CORPORATION = 5;
const BOT_CORPORATION_TARGET_SIZE = 250;
const MAX_BOTS_PER_CORPORATION = 300;
// Player-owned corporations that accept bots and managed specialist shards
// Player corporation bot seats are independent of specialist shard sizes.
const configuredCorpLimit = Number(process.env.EVEJS_PLAYER_BOTS_PLAYER_CORPORATION_BOT_LIMIT || 1000);
const MAX_BOTS_PER_PLAYER_CORPORATION = Number.isInteger(configuredCorpLimit) && configuredCorpLimit >= 1 && configuredCorpLimit <= 15000
  ? configuredCorpLimit : 1000;
const DEFAULT_ROSTER_SEED_BATCH_SIZE = 5;
const MAX_ROSTER_SEED_BATCH_SIZE = 25;
const SPECIALTIES = Object.freeze([
  { id: "trade", name: "Trade", corpName: "Independent Traders" },
  { id: "industry", name: "Industry", corpName: "Industrial Union" },
  { id: "planetary", name: "Planetary", corpName: "Planetary Combine" },
  { id: "security", name: "Security", corpName: "Security Fleet" },
  { id: "piracy", name: "Piracy", corpName: "Freebooters" },
  { id: "sovereignty", name: "Sovereignty", corpName: "Frontier Compact" },
]);
const CORP_INVITED_BY_CORPORATION = 8;
const CORP_ACCEPTED_BY_CHARACTER = 2;
const CORP_ACCEPTED_BY_CORPORATION = 6;
const MAX_FUNDING_TRANSFER_ISK = 1_000_000_000;
let botProfilesCache = null;
let botProfilesByCharacterID = null;
let planningRosterCache = null;
let planningRosterCacheAt = 0;
const PLANNING_ROSTER_CACHE_TTL_MS = 1_000;
let rosterSeedContextCache = null;
let rosterSeedContextVersion = 0;
let creatingRosterSeedBot = false;

function getConfiguredTarget() {
  return require("./playerBotConfigurationRuntime").getSettings().rosterTarget;
}

function getOperationalCeiling() {
  return require("./playerBotConfigurationRuntime").getSettings().rosterCeiling;
}

function readBots() {
  repo.ensureTable(TABLE);
  const result = repo.read(TABLE, "/");
  return result.success && result.data && typeof result.data === "object"
    ? result.data
    : {};
}

let identityDirectoryCache = null;
function identityDirectory() {
  if (!botProfilesCache) loadBotProfiles();
  const store = require("../../gameStore");
  const generation = typeof store.getTableWriteGeneration === "function"
    ? store.getTableWriteGeneration("characters") : null;
  const characters = typeof store.readShared === "function"
    ? store.readShared("characters", "/")
    : store.read("characters", "/");
  const root = characters && characters.success ? characters.data : null;
  if (generation !== null && identityDirectoryCache &&
      identityDirectoryCache.profiles === botProfilesCache &&
      identityDirectoryCache.generation === generation && identityDirectoryCache.root === root) {
    return identityDirectoryCache;
  }
  const profiles = botProfilesCache;
  const bots = hydrateBotProfiles(profiles, true);
  const owners = new Set();
  const byExactName = new Map();
  for (const bot of bots) {
    const lowerName = typeof bot.characterName === "string" ? bot.characterName.toLocaleLowerCase() : "";
    if (lowerName) {
      byExactName.set(lowerName, byExactName.has(lowerName) ? null : bot);
    }
    for (const value of [bot.characterID, bot.specialtyCorporationID, bot.corporationID]) {
      const id = Number(value) || 0;
      if (id > 0) owners.add(id);
    }
  }
  // Capture before hydration: normalization writes must invalidate this snapshot.
  return (identityDirectoryCache = { profiles, generation, root, bots, owners, byExactName });
}
function getMarketBotOwnerIDs() { return new Set(identityDirectory().owners); }

function listBots() {
  if (!botProfilesCache) loadBotProfiles();
  return hydrateBotProfiles(botProfilesCache, false);
}

// Operator dashboards only need a read-only projection. Avoid normalizing all
// character records before the dashboard aggregates them.
function listBotProfiles() {
  if (!botProfilesCache) loadBotProfiles();
  return botProfilesCache.slice();
}

function loadBotProfiles() {
  ensureBotProfileIndex();
  botProfilesCache = [...botProfilesByCharacterID.values()]
    .sort((left, right) => Number(left.characterID) - Number(right.characterID));
}

function ensureBotProfileIndex() {
  if (!botProfilesByCharacterID) {
    botProfilesByCharacterID = new Map();
    for (const record of Object.values(readBots())) {
      if (record && Number(record.characterID) > 0) {
        botProfilesByCharacterID.set(Number(record.characterID), Object.freeze({ ...record }));
      }
    }
  }
}

function hasBotProfile(characterID) {
  ensureBotProfileIndex();
  return botProfilesByCharacterID.has(Number(characterID));
}

let planningRosterCacheProfiles = null;
let planningRosterCacheCharsGen = null;
let planningRosterCacheHasCharsRoot = false;
let planningRosterCacheCharsRoot = null;

function hydrateBotProfiles(profiles, freeze) {
  const charMod = require("../character/characterState");
  const readLite = charMod.peekCharacterRecord || charMod.readSharedCharacterRecord || charMod.getCharacterRecord;
  return profiles.map((record) => {
    const character = (typeof readLite === "function" ? readLite(record.characterID) : null) || {};
    const bot = {
      ...record,
      characterName: character.characterName || record.characterName || `Bot ${record.characterID}`,
      corporationID: Number(character.corporationID || record.corporationID) || null,
    };
    return freeze ? Object.freeze(bot) : bot;
  });
}

function getPlanningRoster() {
  let store = null;
  try { store = require("../../gameStore"); } catch (_) { store = null; }
  const hasGenFn = Boolean(store && typeof store.getTableWriteGeneration === "function");
  const charsGen = hasGenFn ? store.getTableWriteGeneration("characters") : null;
  const hasWriteGen = Number.isFinite(charsGen);
  const charsRead = hasWriteGen
    ? (typeof store.readShared === "function"
        ? store.readShared("characters", "/")
        : typeof store.read === "function"
          ? store.read("characters", "/")
          : null)
    : null;
  const hasCharsRoot = Boolean(charsRead && charsRead.success);
  const charsRoot = hasCharsRoot ? charsRead.data : null;
  const now = Date.now();
  if (planningRosterCache) {
    if (hasWriteGen) {
      if (!botProfilesCache) loadBotProfiles();
      // Metadata rows in "playerBots" bump the table write generation on every
      // director/economy write, while bot additions, updates, and removals
      // already invalidate botProfilesCache and planningRosterCache directly.
      // Keying on (botProfilesCache, charsGen, charsRoot) keeps the planning
      // roster valid across metadata writes.
      if (
        planningRosterCacheProfiles === botProfilesCache &&
        planningRosterCacheCharsGen === charsGen &&
        (!hasCharsRoot || (planningRosterCacheHasCharsRoot && planningRosterCacheCharsRoot === charsRoot))
      ) {
        return planningRosterCache;
      }
    } else if (now - planningRosterCacheAt < PLANNING_ROSTER_CACHE_TTL_MS) {
      return planningRosterCache;
    }
  }
  if (!botProfilesCache) loadBotProfiles();
  planningRosterCache = Object.freeze(hydrateBotProfiles(botProfilesCache, true));
  planningRosterCacheAt = now;
  planningRosterCacheProfiles = botProfilesCache;
  planningRosterCacheCharsGen = charsGen;
  planningRosterCacheHasCharsRoot = hasCharsRoot;
  planningRosterCacheCharsRoot = charsRoot;
  return planningRosterCache;
}

function getBotCount() {
  if (botProfilesByCharacterID) return botProfilesByCharacterID.size;
  return Object.values(readBots()).filter((record) => record && Number.isSafeInteger(Number(record.characterID)) && Number(record.characterID) > 0).length;
}

function getBotByCharacterID(characterID) {
  const id = Math.trunc(Number(characterID) || 0);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  ensureBotProfileIndex();
  const record = botProfilesByCharacterID && botProfilesByCharacterID.get(id);
  if (!record) return null;
  const charMod = require("../character/characterState");
  const readLite = charMod.peekCharacterRecord || charMod.readSharedCharacterRecord || charMod.getCharacterRecord;
  const character = (typeof readLite === "function" ? readLite(id) : null) || {};
  return {
    ...record,
    characterName: character.characterName || record.characterName || `Bot ${id}`,
    corporationID: Number(character.corporationID || record.corporationID) || null,
  };
}

const noFlushBotRepo = {
  write: (table, pth, data) => repo.write(table, pth, data),
  flushTableSync: () => ({ success: true, flushed: false }),
};
function saveBot(record, options = {}) {
  return saveBotWithRepo(record, options, options && options.flush === false ? noFlushBotRepo : repo);
}
function saveBotWithRepo(record, options = {}, repo) {
  const characterID = Number(record && record.characterID);
  if (!Number.isSafeInteger(characterID) || characterID <= 0) {
    throw new Error("PLAYERBOT_CHARACTER_ID_REQUIRED");
  }
  const result = repo.write(TABLE, `/${characterID}`, record);
  if (!result.success) {
    throw new Error(result.errorMsg || "PLAYERBOT_WRITE_FAILED");
  }
  botProfilesCache = null;
  botProfilesByCharacterID?.set(characterID, Object.freeze({ ...record }));
  planningRosterCache = null;
  planningRosterCacheAt = 0;
  if (options.rosterMembershipChanged === true && !creatingRosterSeedBot) {
    rosterSeedContextVersion += 1;
    rosterSeedContextCache = null;
  }
  flushRowsSyncOrTable(repo, TABLE, [String(characterID)]);
  return record;
}

function removeBotRecord(characterID) {
  const id = Number(characterID);
  if (!Number.isSafeInteger(id) || id <= 0) return { success: false, message: "PLAYERBOT_CHARACTER_ID_REQUIRED" };
  const result = repo.remove(TABLE, `/${id}`);
  botProfilesCache = null;
  if (result?.success !== false) botProfilesByCharacterID?.delete(id);
  planningRosterCache = null;
  planningRosterCacheAt = 0;
  rosterSeedContextVersion += 1;
  rosterSeedContextCache = null;
  forgetBotCorporationRoleState(id);
  const cascadedRows = cascadeRemoveBotRecords(repo, TABLE, id);
  flushRowsSyncOrTable(repo, TABLE, [String(id), ...cascadedRows]);
  return result && result.success === false ? result : { success: true };
}

function setBotAutonomyState(characterID, state = {}, options = {}) {
  const normalizedCharacterID = Number(characterID) || 0;
  if (!Number.isSafeInteger(normalizedCharacterID) || normalizedCharacterID <= 0) {
    return { success: false, message: "PLAYERBOT_CHARACTER_ID_REQUIRED" };
  }
  repo.ensureTable(TABLE);
  const row = repo.read(TABLE, `/${normalizedCharacterID}`);
  const current = row.success ? row.data : null;
  if (!current) return { success: false, message: "PLAYERBOT_NOT_FOUND" };
  const next = { ...current };
  if (typeof state.paused === "boolean") {
    next.autonomyPaused = state.paused;
    next.autonomyPausedAt = state.paused ? new Date().toISOString() : null;
  }
  if (typeof state.status === "string") next.status = state.status;
  if (Object.prototype.hasOwnProperty.call(state, "currentTask")) {
    next.currentTask = state.currentTask || null;
  }
  if (Number.isFinite(Number(state.lastTaskAssignedAtMs))) {
    next.lastTaskAssignedAtMs = Math.max(0, Math.trunc(Number(state.lastTaskAssignedAtMs)));
  }
  if (typeof state.lastTaskID === "string") next.lastTaskID = state.lastTaskID;
  const saveOptions = options && typeof options === "object" && Object.prototype.hasOwnProperty.call(options, "flush")
    ? options
    : typeof state.flush === "boolean"
      ? { ...(options && typeof options === "object" ? options : {}), flush: state.flush }
      : options;
  saveBot(next, saveOptions);
  return { success: true, bot: next };
}

async function fundBotFromPlayer(session, botQuery, amount) {
  const bot = resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique playerbot found with that name: ${botQuery}.` };
  const playerCharacterID = getSessionCharacterID(session);
  const normalizedAmount = Math.round(Number(amount) * 100) / 100;
  if (!playerCharacterID) return { success: false, message: "Select a character before transferring funds." };
  if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
    return { success: false, message: "Amount must be greater than zero." };
  }
  if (normalizedAmount > MAX_FUNDING_TRANSFER_ISK) {
    return { success: false, message: `The maximum playerbot funding transfer is ${MAX_FUNDING_TRANSFER_ISK.toLocaleString("en-US")} ISK.` };
  }
  const wallet = require("../account/walletState");
  const balance = wallet.getCharacterWallet(playerCharacterID)?.balance || 0;
  if (balance < normalizedAmount) {
    return { success: false, message: `Insufficient funds: you have ${Number(balance).toFixed(2)} ISK and requested ${normalizedAmount.toFixed(2)} ISK.` };
  }
  try {
    const result = await wallet.transferCharacterBalanceAsync(
      playerCharacterID,
      Number(bot.characterID),
      normalizedAmount,
      {
        description: `Funding playerbot ${bot.characterName} from character ${playerCharacterID}`,
      },
      {
        source: "playerbot-funding",
        idempotencyKey: `playerbots.funding:${playerCharacterID}:${bot.characterID}:${Date.now()}`,
      },
    );
    if (!result || result.success !== true) {
      const errorCode = String(result && result.errorMsg || "TRANSFER_FAILED");
      const message = errorCode === "INSUFFICIENT_FUNDS"
        ? "Transfer declined because your balance is no longer sufficient."
        : errorCode === "BALANCE_LIMIT_EXCEEDED"
          ? "The bot's wallet reached its balance limit."
          : `The wallet authority rejected the transfer (${errorCode}).`;
      return { success: false, message };
    }
    require("../../utils/logger").info(
      `[PlayerBots] Funding transfer from=${playerCharacterID} to=${bot.characterID} amount=${normalizedAmount.toFixed(2)} ISK.`,
    );
    return {
      success: true,
      amount: normalizedAmount,
      balance: Number(result.to && result.to.balance) || 0,
      message: `Transferred ${normalizedAmount.toFixed(2)} ISK to ${bot.characterName}.` +
        ` Wallet balance: ${Number(result.to && result.to.balance || 0).toFixed(2)} ISK.`,
    };
  } catch (error) {
    return { success: false, message: `Could not transfer funds to the bot: ${String(error && error.message || error).slice(0, 180)}.` };
  }
}

function balancedTargets(target) {
  const base = Math.floor(target / MIN_CORPORATIONS);
  const remainder = target % MIN_CORPORATIONS;
  return SPECIALTIES.map((specialty, index) => ({
    specialty,
    target: base + (index < remainder ? 1 : 0),
  }));
}

function balancedCorporationTargets(target, shardTarget = BOT_CORPORATION_TARGET_SIZE) {
  const numericTarget = Math.max(0, Math.trunc(Number(target) || 0));
  const numericShardTarget = Math.max(1, Math.trunc(Number(shardTarget) || BOT_CORPORATION_TARGET_SIZE));
  if (!numericTarget) return [];
  // Keep mature corps near the requested shard size while never planning a
  // shard over the trained CEO's 300-member ceiling. Rounding avoids creating
  // a third underfilled corp for a 501-pilot group when two 250-member corps
  // are sufficient.
  const count = Math.max(
    1,
    Math.ceil(numericTarget / MAX_BOTS_PER_CORPORATION),
    Math.round(numericTarget / numericShardTarget),
  );
  const base = Math.floor(numericTarget / count);
  const remainder = numericTarget % count;
  return Array.from({ length: count }, (_, index) => base + (index < remainder ? 1 : 0));
}

function botRecordsForCorporation(corporationID, records = listBots()) {
  return records.filter((bot) => Number(bot.corporationID) === Number(corporationID));
}

function foundingOperationIDForShard(specialtyID, shardIndex = 0) {
  return shardIndex === 0
    ? `evejs-playerbots:${specialtyID}`
    : `evejs-playerbots:${specialtyID}:shard:${shardIndex + 1}`;
}

function findTeamCorporationShard(specialtyID, shardIndex, records = listBots()) {
  const founded = findCorporationByFoundingOperationID(foundingOperationIDForShard(specialtyID, shardIndex));
  if (founded) return founded;
  const corporationIDs = [...new Set(records
    .filter((bot) => bot.specialty === specialtyID &&
      Number(bot.corporationID) === Number(bot.specialtyCorporationID))
    .map((bot) => Number(bot.specialtyCorporationID)))]
    .sort((left, right) => left - right);
  if (shardIndex === 0 && corporationIDs.length) return getCorporationRecord(corporationIDs[0]);
  return null;
}

function findTeamCorporations(specialtyID, records = listBots()) {
  const corporations = new Map();
  for (const bot of records) {
    if (bot.specialty !== specialtyID ||
        Number(bot.corporationID) !== Number(bot.specialtyCorporationID)) continue;
    const corporationID = Number(bot.specialtyCorporationID) || 0;
    if (corporationID && !corporations.has(corporationID)) {
      const corporation = getCorporationRecord(corporationID);
      if (corporation) corporations.set(corporationID, corporation);
    }
  }
  if (!corporations.size) {
    const first = findCorporationByFoundingOperationID(foundingOperationIDForShard(specialtyID, 0));
    if (first) corporations.set(Number(first.corporationID), first);
  }
  return [...corporations.values()].sort((left, right) => Number(left.corporationID) - Number(right.corporationID));
}

function findTeamCorporation(specialtyID, records = listBots()) {
  return findTeamCorporationShard(specialtyID, 0, records) || findTeamCorporations(specialtyID, records)[0] || null;
}

function createBotSession(bot, character = getCharacterRecord(bot.characterID)) {
  if (!character) throw new Error(`PLAYERBOT_CHARACTER_NOT_FOUND:${bot.characterID}`);
  const corporationID = Number(character.corporationID || bot.corporationID) || 0;
  const session = {
    userid: Number(character.accountId) || 0,
    characterID: Number(bot.characterID),
    charID: Number(bot.characterID),
    charid: Number(bot.characterID),
    corporationID,
    corpid: corporationID,
    allianceID: Number(character.allianceID) || 0,
    allianceid: Number(character.allianceID) || 0,
    structureID: Number(character.structureID) || null,
    structureid: Number(character.structureID) || null,
    stationID: Number(character.stationID) || null,
    stationid: Number(character.stationID) || null,
    stationid2: Number(character.stationID) || null,
    solarsystemid: Number(character.solarSystemID) || null,
    solarsystemid2: Number(character.solarSystemID) || null,
    regionID: Number(character.regionID) || null,
    regionid: Number(character.regionID) || null,
    shipID: Number(character.shipID) || null,
    shipid: Number(character.shipID) || null,
    shipTypeID: Number(character.shipTypeID) || null,
    shiptypeid: Number(character.shipTypeID) || null,
    raceID: Number(character.raceID) || null,
    raceid: Number(character.raceID) || null,
    sessionType: "playerbot",
  };
  syncBotCorporationSession(session, { ...bot, corporationID }, character);
  return session;
}

// The corporation authority copies the whole corporation runtime to resolve
// one member's role masks, and a director pass asks for the same pilot's
// session many times within a few milliseconds. Reuse the answer for a
// minute; a change of corporation or docking location always reads again.
// EveJS still checks persisted authority when a corporation action runs.
const BOT_ROLE_STATE_REUSE_MS = 60_000;
// Room for the largest roster: a full cache used to be cleared on the next
// insert, so with 5,000 bots online nearly every lookup missed.
const BOT_ROLE_STATE_MAX_ENTRIES = 20_000;
const botRoleStateCache = new Map();

function readBotCorporationRoleState(corporationID, characterID, record) {
  const locationKey = `${Number(record.stationID) || 0}:${Number(record.structureID) || 0}`;
  const now = Date.now();
  const cached = botRoleStateCache.get(characterID);
  if (cached && cached.corporationID === corporationID && cached.locationKey === locationKey &&
      now - cached.readAtMs < BOT_ROLE_STATE_REUSE_MS && now >= cached.readAtMs) {
    return cached.roleState;
  }
  const roleState = getCorporationSessionRoleState(corporationID, characterID);
  botRoleStateCache.delete(characterID);
  if (botRoleStateCache.size >= BOT_ROLE_STATE_MAX_ENTRIES) {
    botRoleStateCache.delete(botRoleStateCache.keys().next().value);
  }
  botRoleStateCache.set(characterID, { corporationID, locationKey, readAtMs: now, roleState });
  return roleState;
}

function forgetBotCorporationRoleState(characterID = 0) {
  if (Number(characterID) > 0) botRoleStateCache.delete(Number(characterID));
  else botRoleStateCache.clear();
}

function syncBotCorporationSession(session, bot, character = null) {
  if (!session || !bot || !Number(bot.characterID)) return session;
  const record = character || getCharacterRecord(bot.characterID) || {};
  const corporationID = Number(record.corporationID || bot.corporationID) || 0;
  const roleState = corporationID > 0
    ? readBotCorporationRoleState(corporationID, Number(bot.characterID), record)
    : null;
  Object.assign(session, roleState || {
    corprole: 0n,
    rolesAtAll: 0n,
    rolesAtBase: 0n,
    rolesAtHQ: 0n,
    rolesAtOther: 0n,
    hqID: null,
    baseID: null,
  });
  // A corporation with Upwell assets always has one NPC structure caretaker.
  // If none of its playerbot members already has CEO, Director, or Station
  // Manager authority, the deterministic caretaker receives only the
  // Station Manager bit in its playerbot actor session. The corporation's
  // persisted member roles remain untouched.
  require("./playerBotStructureRuntime").applyStructureCaretakerRoleToSession(
    session,
    { ...bot, corporationID },
  );
  return session;
}

function createCorporationForSpecialty(specialty, founderID, shardIndex = 0, selectedName = null) {
  const foundingOperationID = foundingOperationIDForShard(specialty.id, shardIndex);
  const existing = findCorporationByFoundingOperationID(
    foundingOperationID,
  );
  if (existing) return existing;
  let corporationName = selectedName ? selectedName.name : (shardIndex === 0 ? specialty.corpName : `${specialty.corpName} ${shardIndex + 1}`);
  for (let suffix = 2; !selectedName && findCorporationByName(corporationName); suffix += 1) {
    corporationName = `${specialty.corpName} ${suffix}`;
  }
  const result = createCustomCorporation(founderID, corporationName, {
    foundingOperationID,
  });
  if (!result.success) throw new Error(result.errorMsg || "PLAYERBOT_CORP_CREATE_FAILED");
  // New bot corporations get a random emblem from the client's logo library
  // unless EVEJS_PLAYER_BOTS_CORPORATION_EMBLEMS=0.
  const initialized = require("../corporation/corporationRuntimeState").updateCorporationRecord(
    result.data.corporationRecord.corporationID,
    {
      description: specialty.name,
      ...(selectedName ? { tickerName: selectedName.ticker } : {}),
      ...require("./playerBotCorporationEmblemRuntime").emblemForNewCorporation(),
    },
  );
  if (!initialized.success) throw new Error(initialized.errorMsg || "PLAYERBOT_CORP_INITIALIZATION_FAILED");
  return initialized.data?.corporationRecord || getCorporationRecord(result.data.corporationRecord.corporationID);
}

// Race, school and name for a new bot. Falls back to the original Caldari
// start if character-creation data is unavailable.
function chooseNewBotIdentity() {
  const roster = Object.values(readBots()).filter((record) => record && Number(record.characterID) > 0);
  let origin = null;
  try {
    const capacity = require("./playerBotCapacityRuntime");
    const botsPerSystem = new Map();
    for (const record of roster) {
      const systemID = capacity.getBotSystemID(record);
      if (systemID) botsPerSystem.set(systemID, (botsPerSystem.get(systemID) || 0) + 1);
    }
    origin = require("./playerBotOriginRuntime").chooseOrigin(botsPerSystem);
  } catch (_) {
    origin = null;
  }
  const raceID = origin ? origin.raceID : 1;
  let characterName;
  try {
    const { validateCharacterName, VALIDATION_CODE } = require("../character/characterNameRuntime");
    characterName = require("./playerBotNameRuntime").generateBotName(raceID, {
      existingNames: roster.map((record) => record.characterName),
      isValid: (candidate) => validateCharacterName(candidate) === VALIDATION_CODE.VALID,
    });
  } catch (_) {
    characterName = getValidRandomName(1);
  }
  return { origin, characterName };
}

// Wildfire Protocol: the Revenge Inc. corporation, founded by its first pilot.
function joinRevengeCorporation(characterID) {
  const wildfire = require("./playerBotWildfireRuntime");
  const existing = findCorporationByFoundingOperationID(wildfire.REVENGE_FOUNDING_OPERATION_ID);
  if (existing) {
    const affiliation = setCharacterAffiliation(characterID, existing.corporationID, existing.allianceID || null);
    if (!affiliation.success) throw new Error(affiliation.errorMsg || "PLAYERBOT_AFFILIATION_FAILED");
    ensureCharacterMemberState(existing.corporationID, characterID);
    return Number(existing.corporationID);
  }
  let corporationName = wildfire.REVENGE_CORPORATION_NAME;
  for (let suffix = 2; findCorporationByName(corporationName); suffix += 1) {
    corporationName = `${wildfire.REVENGE_CORPORATION_NAME} ${suffix}`;
  }
  const result = createCustomCorporation(characterID, corporationName, {
    foundingOperationID: wildfire.REVENGE_FOUNDING_OPERATION_ID,
  });
  if (!result.success) throw new Error(result.errorMsg || "PLAYERBOT_CORP_CREATE_FAILED");
  const emblem = require("./playerBotCorporationEmblemRuntime").emblemForNewCorporation();
  if (Object.keys(emblem).length) {
    require("../corporation/corporationRuntimeState").updateCorporationRecord(result.data.corporationRecord.corporationID, emblem);
  }
  ensureCharacterMemberState(Number(result.data.corporationRecord.corporationID), characterID);
  return Number(result.data.corporationRecord.corporationID);
}

function createBotInTeam(specialty, corporationID, founder = false, shardIndex = 0) {
  let revenge = false;
  try { revenge = require("./playerBotWildfireRuntime").shouldJoinRevenge(); } catch (_) { revenge = false; }
  if (revenge) {
    specialty = SPECIALTIES.find((entry) => entry.id === "piracy") || specialty;
    founder = false;
    corporationID = 0;
  }
  const { origin, characterName } = chooseNewBotIdentity();
  // Check the name library before creating a founder, so exhaustion cannot
  // create orphan pilots. Without library names for this empire, new
  // corporations take an unused famous sci-fi company name, and fall back to
  // the specialty name once those run out.
  const newCorporation = !revenge && (founder || !Number(corporationID)) &&
    !findCorporationByFoundingOperationID(foundingOperationIDForShard(specialty.id, shardIndex));
  const selectedName = newCorporation
    ? require("./playerBotNameLibraryRuntime").getRuntime().chooseName(origin?.raceID || 1, "corporations") ||
      require("./playerBotSciFiCorporationNames").chooseCorporationName() ||
      require("./playerBotSciFiCorporationNames").generateCorporationName(specialty.id)
    : null;
  const characterResult = require("../character/charService").createPlayerBotCharacter(
    characterName,
    specialty.id,
    origin ? {
      bloodlineID: origin.bloodlineID,
      schoolID: origin.schoolID,
      stationID: origin.stationID,
      gender: origin.gender,
    } : {},
  );
  if (!characterResult.success) {
    throw new Error(characterResult.errorMsg || "PLAYERBOT_CHARACTER_CREATE_FAILED");
  }
  const characterID = Number(characterResult.data.characterID);
  let actualCorporationID = Number(corporationID) || 0;
  if (revenge) {
    actualCorporationID = joinRevengeCorporation(characterID);
  } else if (founder || !actualCorporationID) {
    const corporation = createCorporationForSpecialty(specialty, characterID, shardIndex, selectedName);
    actualCorporationID = Number(corporation.corporationID);
    ensureCharacterMemberState(actualCorporationID, characterID);
  } else {
    const affiliation = setCharacterAffiliation(characterID, actualCorporationID, null);
    if (!affiliation.success) throw new Error(affiliation.errorMsg || "PLAYERBOT_AFFILIATION_FAILED");
    ensureCharacterMemberState(actualCorporationID, characterID);
  }
  const bot = {
    characterID,
    characterName: characterResult.data.characterName,
    specialty: specialty.id,
    specialtyCorporationID: actualCorporationID,
    corporationID: actualCorporationID,
    status: "idle",
    currentTask: null,
    createdAt: new Date().toISOString(),
    founder: Boolean(founder),
    ...(revenge ? { wildfire: true } : {}),
    ...(origin ? {
      raceID: origin.raceID,
      hubStationID: require("./playerBotEconomyRuntime").hubStationForRace(origin.raceID),
    } : {}),
  };
  saveBot(bot, { rosterMembershipChanged: true });
  require("./playerBotPortraitRuntime").queuePortrait(characterID, true);
  return bot;
}

function buildRosterSeedContext(target) {
  if (rosterSeedContextCache && rosterSeedContextCache.target === target &&
      rosterSeedContextCache.version === rosterSeedContextVersion) return rosterSeedContextCache;
  // Seeding only needs persisted bot fields. Avoid hydrating every character
  // record here; at a 15k roster that would turn each batch into 15k database
  // lookups on the EveJS request loop.
  const records = Object.values(readBots())
    .filter((record) => record && Number.isSafeInteger(Number(record.characterID)) && Number(record.characterID) > 0);
  const corporationBotCounts = new Map();
  const specialtyCorporationBotCounts = new Map();
  const corporationIDsBySpecialty = new Map(SPECIALTIES.map((specialty) => [specialty.id, new Set()]));
  const botByCharacterID = new Map();
  const specialtyBotCounts = new Map(SPECIALTIES.map((specialty) => [specialty.id, 0]));
  for (const bot of records) {
    const characterID = Number(bot.characterID) || 0;
    const corporationID = Number(bot.corporationID) || 0;
    if (characterID) botByCharacterID.set(characterID, bot);
    if (corporationID) corporationBotCounts.set(corporationID, (corporationBotCounts.get(corporationID) || 0) + 1);
    if (specialtyBotCounts.has(bot.specialty)) specialtyBotCounts.set(bot.specialty, specialtyBotCounts.get(bot.specialty) + 1);
    if (bot.specialty && corporationID && Number(bot.specialtyCorporationID) === corporationID) {
      corporationIDsBySpecialty.get(bot.specialty)?.add(corporationID);
      const countKey = `${bot.specialty}:${corporationID}`;
      specialtyCorporationBotCounts.set(countKey, (specialtyCorporationBotCounts.get(countKey) || 0) + 1);
    }
  }
  const specialtyPlans = balancedTargets(target).map(({ specialty, target: specialtyTarget }, specialtyIndex) => {
    const targetBots = specialtyBotCounts.get(specialty.id) || 0;
    const shards = balancedCorporationTargets(specialtyTarget).map((shardSize, shardIndex) => {
      let corporation = findCorporationByFoundingOperationID(foundingOperationIDForShard(specialty.id, shardIndex));
      if (!corporation && shardIndex === 0) {
        const corporationID = [...(corporationIDsBySpecialty.get(specialty.id) || [])]
          .sort((left, right) => left - right)[0];
        corporation = corporationID ? getCorporationRecord(corporationID) : null;
      }
      const corporationID = Number(corporation && corporation.corporationID) || 0;
      return {
        shardIndex,
        target: Math.min(MAX_BOTS_PER_CORPORATION, shardSize),
        corporationID,
        botCount: corporationID ? Number(specialtyCorporationBotCounts.get(`${specialty.id}:${corporationID}`) || 0) : 0,
        corporationBotCount: corporationID ? Number(corporationBotCounts.get(corporationID) || 0) : 0,
      };
    });
    return { specialty, specialtyIndex, target: specialtyTarget, botCount: targetBots, shards };
  });
  const context = {
    target,
    version: rosterSeedContextVersion,
    records,
    recordByCharacterID: botByCharacterID,
    corporationBotCounts,
    specialtyCorporationBotCounts,
    specialtyPlans,
    createdBySpecialty: Object.fromEntries(SPECIALTIES.map((specialty) => [specialty.id, 0])),
  };
  rosterSeedContextCache = context;
  return context;
}

function compareFillRatio(leftCount, leftTarget, rightCount, rightTarget, leftIndex, rightIndex) {
  const leftRatio = leftTarget > 0 ? leftCount / leftTarget : 1;
  const rightRatio = rightTarget > 0 ? rightCount / rightTarget : 1;
  return leftRatio - rightRatio || leftIndex - rightIndex;
}

function checkSeedCorporationCapacity(context, specialtyPlan, shard) {
  let corporation = getCorporationRecord(shard.corporationID);
  if (!corporation) throw new Error(`Corporation ${shard.corporationID} is missing for ${specialtyPlan.specialty.id} shard ${shard.shardIndex + 1}.`);
  const founderBot = context.recordByCharacterID.get(Number(corporation.ceoID));
  const managedSpecialtyCorporation = String(corporation.foundingOperationID || "").startsWith("evejs-playerbots:");
  const nonBotMembers = Math.max(0, Number(corporation.memberCount || 0) - shard.corporationBotCount);
  if (founderBot && Number(corporation.memberLimit) < shard.target) {
    require("./playerBotProvisioningRuntime").reconcileManagedCorporationMemberLimits([founderBot]);
    corporation = getCorporationRecord(shard.corporationID) || corporation;
  }
  // A human can become CEO of a playerbot specialty corporation. Keep that
  // managed shard usable by the roster seeder; its trained bot CEO no longer
  // exists to raise the member limit automatically. Preserve 300 bot seats,
  // adding capacity for the human CEO and any other non-bot members.
  const requiredMemberLimit = MAX_BOTS_PER_CORPORATION + nonBotMembers;
  if (managedSpecialtyCorporation && Number(corporation.memberLimit) < requiredMemberLimit) {
    const result = require("../corporation/corporationRuntimeState")
      .updateCorporationRecord(shard.corporationID, { memberLimit: requiredMemberLimit });
    if (result && result.success) corporation = getCorporationRecord(shard.corporationID) || corporation;
    else throw new Error(`Could not raise managed corporation ${shard.corporationID} to ${requiredMemberLimit} total members (${MAX_BOTS_PER_CORPORATION} bot seats): ${result && result.errorMsg || "unknown error"}.`);
  }
  const memberLimit = Number(corporation.memberLimit) || 0;
  if (memberLimit - nonBotMembers < shard.target) {
    throw new Error(`Corporation ${shard.corporationID} has room for ${Math.max(0, memberLimit - nonBotMembers)} playerbots; ${shard.target} are required for this shard.`);
  }
  return corporation;
}

function createNextRosterSeedBot(context) {
  const specialtyPlan = context.specialtyPlans
    .filter((plan) => plan.botCount < plan.target)
    .sort((left, right) => compareFillRatio(
      left.botCount, left.target, right.botCount, right.target, left.specialtyIndex, right.specialtyIndex,
    ))[0];
  if (!specialtyPlan || context.records.length >= context.target) return null;
  const shardCandidates = specialtyPlan.shards.filter((plan) => plan.botCount < plan.target);
  // Never found a new shard while an existing corporation still has planned
  // bot seats. If secondary shards already exist (as on a resumed seed), fill
  // them by ratio so the older corp is not left to grow alone and all existing
  // corps remain populated together.
  const existingShardCandidates = shardCandidates.filter((plan) => Number(plan.corporationID) > 0);
  const shard = (existingShardCandidates.length ? existingShardCandidates : shardCandidates)
    .sort((left, right) => compareFillRatio(
      left.botCount, left.target, right.botCount, right.target, left.shardIndex, right.shardIndex,
    ))[0];
  if (!shard) throw new Error(`No corporation shard has room for ${specialtyPlan.specialty.id}.`);

  let bot;
  if (!shard.corporationID) {
    if (shard.target < MIN_BOTS_PER_CORPORATION) return null;
    bot = createBotInTeam(specialtyPlan.specialty, null, true, shard.shardIndex);
    shard.corporationID = Number(bot.corporationID) || 0;
    shard.botCount += 1;
    shard.corporationBotCount = 1;
    specialtyPlan.botCount += 1;
    context.corporationBotCounts.set(shard.corporationID, 1);
    context.specialtyCorporationBotCounts.set(`${specialtyPlan.specialty.id}:${shard.corporationID}`, 1);
    context.records.push(bot);
    context.recordByCharacterID.set(Number(bot.characterID), bot);
    // Newly founded shards need their CEO's normal EVE corporation skills
    // before we can safely fill them past the default member limit.
    require("./playerBotProvisioningRuntime").reconcileManagedCorporationMemberLimits([bot]);
    checkSeedCorporationCapacity(context, specialtyPlan, shard);
  } else {
    const corporation = checkSeedCorporationCapacity(context, specialtyPlan, shard);
    bot = createBotInTeam(specialtyPlan.specialty, corporation.corporationID, false, shard.shardIndex);
    shard.botCount += 1;
    shard.corporationBotCount += 1;
    specialtyPlan.botCount += 1;
    context.corporationBotCounts.set(shard.corporationID, shard.corporationBotCount);
    context.specialtyCorporationBotCounts.set(
      `${specialtyPlan.specialty.id}:${shard.corporationID}`,
      shard.botCount,
    );
    context.records.push(bot);
    context.recordByCharacterID.set(Number(bot.characterID), bot);
  }
  context.createdBySpecialty[specialtyPlan.specialty.id] += 1;
  return bot;
}

function normalizeRosterSeedBatchLimit(value) {
  const numeric = Math.trunc(Number(value));
  return Number.isSafeInteger(numeric) && numeric > 0
    ? Math.min(MAX_ROSTER_SEED_BATCH_SIZE, numeric)
    : DEFAULT_ROSTER_SEED_BATCH_SIZE;
}

function validateRosterSeedTarget(requestedTarget) {
  const target = Math.trunc(Number(requestedTarget));
  const ceiling = getOperationalCeiling();
  if (!Number.isInteger(target) || target < MIN_CORPORATIONS * MIN_BOTS_PER_CORPORATION || target > ceiling) {
    return { success: false, target, message: `Roster target must be between ${MIN_CORPORATIONS * MIN_BOTS_PER_CORPORATION} and the configured ceiling of ${ceiling} bots (hard limit ${HARD_MAX}).` };
  }
  return { success: true, target };
}

function rosterSeedResult(context, created, extra = {}) {
  const complete = context.records.length >= context.target;
  const createdSummary = Object.entries(context.createdBySpecialty)
    .filter(([, count]) => count > 0)
    .map(([specialty, count]) => `${specialty} ${count}`)
    .join(", ");
  return {
    success: complete || !extra.error,
    complete,
    created,
    rosterCount: context.records.length,
    target: context.target,
    createdBySpecialty: { ...context.createdBySpecialty },
    message: complete
      ? `Roster ready: ${context.records.length}/${context.target} playerbots.`
      : `Roster seed batch created ${created} bot(s): ${context.records.length}/${context.target}${createdSummary ? ` (${createdSummary})` : ""}${extra.error ? `. ${extra.error}` : "."}`,
    ...extra,
  };
}

function resetSeedBatchCounts(context) {
  for (const specialty of SPECIALTIES) context.createdBySpecialty[specialty.id] = 0;
}

function seedRoster(requestedTarget = getConfiguredTarget(), maxNewBots = DEFAULT_ROSTER_SEED_BATCH_SIZE) {
  const validation = validateRosterSeedTarget(requestedTarget);
  if (!validation.success) return validation;
  const target = validation.target;
  const context = buildRosterSeedContext(target);
  if (context.records.length > target) {
    return { success: false, target, rosterCount: context.records.length, message: `There are already ${context.records.length} playerbots; the roster is never reduced automatically.` };
  }
  resetSeedBatchCounts(context);
  let created = 0;
  try {
    const limit = normalizeRosterSeedBatchLimit(maxNewBots);
    while (created < limit && context.records.length < target) {
      creatingRosterSeedBot = true;
      let bot;
      try { bot = createNextRosterSeedBot(context); } finally { creatingRosterSeedBot = false; }
      if (!bot) break;
      created += 1;
    }
  } catch (error) {
    return rosterSeedResult(context, created, { error: String(error && error.message || error).slice(0, 240) });
  }
  return rosterSeedResult(context, created);
}

async function seedRosterBatch(requestedTarget = getConfiguredTarget(), maxNewBots = DEFAULT_ROSTER_SEED_BATCH_SIZE, options = {}) {
  const validation = validateRosterSeedTarget(requestedTarget);
  if (!validation.success) return validation;
  const target = validation.target;
  const startedAt = performance.now();
  let context = null;
  let created = 0;
  let maxBotCreationMs = 0;
  let contextBuildMs = 0;
  const limit = normalizeRosterSeedBatchLimit(maxNewBots);
  const shouldContinue = typeof options.shouldContinue === "function" ? options.shouldContinue : () => true;
  const maximumSingleBotMs = Math.max(25, Math.min(10_000, Number(options.maximumSingleBotMs) || 1_000));
  let backpressure = false;
  let stopReason = "";
  try {
    const contextStartedAt = performance.now();
    context = buildRosterSeedContext(target);
    contextBuildMs = Math.max(0, performance.now() - contextStartedAt);
    if (context.records.length > target) {
      resetSeedBatchCounts(context);
      return {
        ...rosterSeedResult(context, 0),
        overTarget: true,
        message: `The roster already has ${context.records.length} pilots above target ${target}; no bots were removed.`,
      };
    }
    resetSeedBatchCounts(context);
    // Let EveJS process pending client/network work after building the plan,
    // then measure loop delay before writing the first new character.
    await new Promise((resolve) => setImmediate(resolve));
    while (created < limit && context.records.length < target) {
      if (!shouldContinue()) {
        stopReason = typeof options.getStopReason === "function"
          ? String(options.getStopReason() || "server load guard stopped the roster seed batch")
          : "server load guard stopped the roster seed batch";
        backpressure = stopReason !== "roster seeding is paused";
        break;
      }
      const createStartedAt = performance.now();
      creatingRosterSeedBot = true;
      let bot;
      try { bot = createNextRosterSeedBot(context); } finally { creatingRosterSeedBot = false; }
      const createDurationMs = Math.max(0, performance.now() - createStartedAt);
      maxBotCreationMs = Math.max(maxBotCreationMs, createDurationMs);
      if (!bot) break;
      created += 1;
      await new Promise((resolve) => setImmediate(resolve));
      if (rosterSeedContextCache !== context || context.version !== rosterSeedContextVersion) {
        backpressure = true;
        stopReason = "roster changed during this batch; refreshed the plan before continuing";
        break;
      }
      if (createDurationMs > maximumSingleBotMs) {
        backpressure = true;
        stopReason = `one bot creation took ${Math.round(createDurationMs)} ms; reducing seed pressure`;
        break;
      }
    }
  } catch (error) {
    if (context) created = Math.max(created, Object.values(context.createdBySpecialty).reduce((sum, count) => sum + count, 0));
    return rosterSeedResult(context || { records: [], target, createdBySpecialty: {} }, created, {
      error: String(error && error.message || error).slice(0, 240),
      batchDurationMs: Math.round(performance.now() - startedAt),
      contextBuildMs: Math.round(contextBuildMs),
      maxBotCreationMs: Math.round(maxBotCreationMs),
    });
  }
  const result = rosterSeedResult(context, created, {
    backpressure,
    stopReason,
    batchDurationMs: Math.round(performance.now() - startedAt),
    contextBuildMs: Math.round(contextBuildMs),
    maxBotCreationMs: Math.round(maxBotCreationMs),
    retryAfterMs: backpressure ? 15_000 : 0,
  });
  return result;
}

function getStatusMessage() {
  const records = listBots();
  const target = getConfiguredTarget();
  const pausedCount = records.filter((bot) =>
    bot.status === "paused" || bot.autonomyPaused === true,
  ).length;
  const rows = SPECIALTIES.map((specialty) => {
    const corps = findTeamCorporations(specialty.id, records);
    const sizes = corps.map((corporation) => botRecordsForCorporation(corporation.corporationID, records).length);
    const count = sizes.reduce((sum, size) => sum + size, 0);
    return `${specialty.name}: ${count} bots across ${corps.length} corps (${sizes.join(",") || "none"})`;
  });
  return [
    `Playerbots: ${records.length}/${target} target; operational ceiling ${getOperationalCeiling()}; hard maximum ${HARD_MAX}.`,
    `Specialist corporations: target shard ${BOT_CORPORATION_TARGET_SIZE}, maximum ${MAX_BOTS_PER_CORPORATION} bots per corporation.`,
    `Autonomy: ${pausedCount} bots paused; durable queue is available with /playerbots tasks.`,
    rows.join(" | "),
    "PI maintenance runs every 5 minutes; use /playerbots ops to view results.",
  ].join("\n");
}

function resolveBot(query) {
  const normalized = String(query || "").trim().toLocaleLowerCase();
  if (!normalized) return null;
  const directory = identityDirectory();
  const exactHit = directory.byExactName.get(normalized);
  if (exactHit) return { ...exactHit };
  const bots = directory.bots;
  if (exactHit === null) {
    const exactDup = bots.find((bot) => bot.characterName.toLocaleLowerCase() === normalized);
    if (exactDup) return { ...exactDup };
  }
  const matches = bots.filter((bot) => bot.characterName.toLocaleLowerCase().includes(normalized));
  return matches.length === 1 ? { ...matches[0] } : null;
}

function getSessionCharacterID(session) {
  return Math.trunc(Number(session && (
    session.characterID || session.charID || session.charid
  )) || 0);
}

function getCorpService() {
  const CorpRegistryRuntimeService = require("../corporation/corpRegistryRuntime");
  return new CorpRegistryRuntimeService();
}

function countBotsInCorporation(corporationID) {
  const { getCharacterIDsInCorporation } = require("../corporation/corporationState");
  let count = 0;
  for (const id of getCharacterIDsInCorporation(corporationID)) if (hasBotProfile(id)) count++;
  return count;
}

function inviteBotToPlayerCorporation(session, botQuery) {
  const bot = resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique bot found for: ${botQuery}.` };
  const playerCharacterID = getSessionCharacterID(session);
  const targetCorporationID = Number(session && (session.corporationID || session.corpid)) || 0;
  if (!playerCharacterID || !targetCorporationID) return { success: false, message: "Select a character in a corporation before inviting bots." };
  const currentCorporationID = Number(bot.corporationID) || 0;
  if (currentCorporationID === targetCorporationID) return { success: false, message: `${bot.characterName} is already in your corporation.` };
  const target = getCorporationRecord(targetCorporationID);
  const cap = hasBotProfile(target?.ceoID) ? MAX_BOTS_PER_CORPORATION : MAX_BOTS_PER_PLAYER_CORPORATION;
  if (countBotsInCorporation(targetCorporationID) >= cap) {
    return { success: false, message: `Your corporation already has the maximum of ${cap} playerbots.` };
  }
  if (currentCorporationID === Number(bot.specialtyCorporationID) &&
      countBotsInCorporation(currentCorporationID) <= MIN_BOTS_PER_CORPORATION) {
    return { success: false, message: `${bot.characterName} is needed to keep the specialist corporation at ${MIN_BOTS_PER_CORPORATION} bots.` };
  }
  if (bot.founder && currentCorporationID === Number(bot.specialtyCorporationID)) {
    return { success: false, message: `${bot.characterName} is the CEO of a specialist corporation and cannot leave it.` };
  }

  return acceptBotCorporationInvitation(getCorpService(), session, bot, targetCorporationID, true);
}

// Bot corporations founded before name generation existed were called
// "EVEJS <specialty> <n>" (and their seeded alliances "... Dominion"). Give
// each bot-run one a generated name and ticker; player corporations are left
// alone. Idempotent: nothing matches once renamed.
function renameLegacyBotCorporations() {
  const names = require("./playerBotSciFiCorporationNames");
  const runtimeState = require("../corporation/corporationRuntimeState");
  const corporationState = require("../corporation/corporationState");
  const { readSharedCharacterRecord } = require("../character/characterState");
  const ids = new Set();
  for (const profile of listBotProfiles()) {
    const character = readSharedCharacterRecord(Number(profile.characterID)) || {};
    const id = Number(character.corporationID || profile.corporationID) || 0;
    if (id && !corporationState.isNpcCorporationID(id)) ids.add(id);
  }
  const renamed = [];
  for (const corporationID of ids) {
    const record = getCorporationRecord(corporationID);
    if (!record || record.deleted || !names.isLegacyName(record.corporationName)) continue;
    if (!repo.read(TABLE, `/${Number(record.ceoID)}`).success) continue; // player-run
    const specialty = SPECIALTIES.find((entry) => String(record.corporationName).toLowerCase().includes(entry.corpName.toLowerCase()));
    const chosen = names.generateCorporationName(specialty ? specialty.id : "");
    if (!chosen) continue;
    const result = runtimeState.updateCorporationRecord(corporationID, { corporationName: chosen.name, tickerName: chosen.ticker });
    if (!result.success) continue;
    renamed.push([record.corporationName, chosen.name]);
    const allianceID = Number(record.allianceID) || 0;
    const alliance = allianceID ? corporationState.getAllianceRecord(allianceID) : null;
    if (alliance && names.isLegacyName(alliance.allianceName) &&
        Number(alliance.executorCorpID || alliance.executorCorporationID || corporationID) === corporationID) {
      const allianceName = `${chosen.name} Dominion`;
      const shortName = names.tickerCandidates(allianceName).find((candidate) =>
        !corporationState.findAllianceByShortName(candidate) && !corporationState.findCorporationByTickerName(candidate));
      if (!corporationState.findAllianceByExactName(allianceName)) {
        runtimeState.updateAllianceRecord(allianceID, { allianceName, ...(shortName ? { shortName } : {}) });
      }
    }
  }
  if (renamed.length) {
    require("../../utils/logger").info(`[PlayerBots] Renamed ${renamed.length} legacy bot corporations: ${renamed.map(([from, to]) => `${from} -> ${to}`).join(", ")}`);
  }
  return renamed;
}

// Bots never relinquish roles on their own (a player would before quitting), so a
// non-CEO bot in a bot-run corporation drops its roles and titles when it accepts
// an invitation elsewhere. Corporations run by players keep their role control.
function releaseBotCorporationRoles(corporationID, characterID) {
  const runtimeState = require("../corporation/corporationRuntimeState");
  const corporation = getCorporationRecord(corporationID);
  const ceoID = Number(corporation?.ceoID || 0);
  if (!ceoID || ceoID === characterID || !repo.read(TABLE, `/${ceoID}`).success) return false;
  const member = runtimeState.getCorporationMember(corporationID, characterID);
  if (!member) return false;
  const fields = ["roles", "grantableRoles", "rolesAtHQ", "grantableRolesAtHQ", "rolesAtBase",
    "grantableRolesAtBase", "rolesAtOther", "grantableRolesAtOther"];
  const held = fields.some((field) => String(member[field] ?? "0") !== "0") || Number(member.titleMask || 0) !== 0;
  if (!held) return false;
  runtimeState.updateCorporationRuntime(corporationID, (runtime) => {
    const row = runtime.members?.[String(characterID)];
    if (row) {
      for (const field of fields) row[field] = "0";
      row.titleMask = 0;
    }
    return runtime;
  });
  runtimeState.syncMemberStateToCharacterRecord(corporationID, characterID);
  return true;
}

function acceptBotCorporationInvitation(service, session, bot, targetCorporationID, resetTask = false) {
  const { isNpcCorporationID } = require("../corporation/corporationState");
  const { getCorporationRuntime } = require("../corporation/corporationRuntimeState");
  const { effectiveCorporationMemberLimit, hasRoomForAnotherMember } = require("../corporation/corporationMemberLimit");
  const characterID = Number(bot.characterID);
  try {
    const profile = repo.read(TABLE, `/${characterID}`);
    const character = getCharacterRecord(characterID);
    if (!profile.success || Number(profile.data?.characterID) !== characterID ||
        !character || character.isDeleted || character.deletedAt ||
        Number(character.corporationID) === targetCorporationID) {
      return { success: false, ineligible: true, message: "This bot is no longer eligible." };
    }
    if (!service.canManageRecruitment(targetCorporationID, session)) {
      return { success: false, message: "Corporation recruitment permission is required." };
    }
    const target = getCorporationRecord(targetCorporationID);
    if (target?.deleted || target?.isNPC !== false ||
        !hasRoomForAnotherMember(effectiveCorporationMemberLimit(target), target.memberCount)) {
      return { success: false, message: "The target corporation cannot accept another member." };
    }
    const botSession = createBotSession(bot);
    if (!isNpcCorporationID(character.corporationID)) {
      releaseBotCorporationRoles(Number(character.corporationID), characterID);
      const [canLeave, reason] = service.Handle_CanLeaveCurrentCorporation([], botSession);
      if (!canLeave) {
        const source = getCorporationRecord(Number(character.corporationID));
        const message = reason === "CrpCEOCanNotQuit"
          ? `${bot.characterName} is the CEO of ${source?.corporationName || "its corporation"} and cannot leave it.`
          : reason === "CrpCantQuitNotInStasis"
            ? `${bot.characterName} still holds roles in ${source?.corporationName || "its corporation"}, which is not bot-run, so the roles must be removed there first.`
            : reason || "The bot cannot leave its corporation.";
        return { success: false, ineligible: true, message };
      }
    }

    const runtime = getCorporationRuntime(targetCorporationID) || {};
    const pending = Object.values(runtime.applications || {}).find((application) =>
      !application.deleted && Number(application.characterID) === characterID &&
      [CORP_INVITED_BY_CORPORATION, CORP_ACCEPTED_BY_CORPORATION].includes(Number(application.status)));
    let applicationID = pending?.applicationID;
    if (!applicationID) {
      const invitationID = service.Handle_InsertInvitation([characterID], session);
      applicationID = getCorporationRuntime(targetCorporationID)?.invitations?.[String(invitationID)]?.applicationID;
    }
    if (!applicationID) throw new Error("INVITATION_NOT_RECORDED");
    service.Handle_UpdateApplicationOffer([
      applicationID, characterID, targetCorporationID, "", CORP_ACCEPTED_BY_CHARACTER, "",
    ], botSession);
    if (Number(getCharacterRecord(characterID)?.corporationID) !== targetCorporationID) {
      throw new Error("CORPORATION_MEMBERSHIP_NOT_RECORDED");
    }
    saveBot({
      ...profile.data,
      corporationID: targetCorporationID,
      ...(resetTask ? { status: "idle", currentTask: null } : {}),
      joinedPlayerCorporationAt: new Date().toISOString(),
    }, { rosterMembershipChanged: true });
    return { success: true, message: `${bot.characterName} accepted the invitation and joined ${target.corporationName}.` };
  } catch (error) {
    if (Number(getCharacterRecord(characterID)?.corporationID) === targetCorporationID) {
      require("../../utils/logger").warn(`[PlayerBots] Bot ${characterID} joined corporation ${targetCorporationID}, but follow-up failed: ${error.message}`);
      return { success: true, message: `${bot.characterName} joined. See the server log for a follow-up warning.` };
    }
    return { success: false, message: `Could not complete the corporation invitation: ${error.message}` };
  }
}

function invitePlayerToBotCorporation(session, botQuery) {
  const selectedBot = resolveBot(botQuery);
  if (!selectedBot) return { success: false, message: `No unique bot found for: ${botQuery}.` };
  const playerCharacterID = getSessionCharacterID(session);
  if (!playerCharacterID) return { success: false, message: "Select a character before requesting an invitation." };
  const corporationID = Number(selectedBot.specialtyCorporationID) || 0;
  const corporation = getCorporationRecord(corporationID);
  if (!corporation) return { success: false, message: "That bot’s specialist corporation no longer exists." };
  const records = listBots();
  const ceoBot = records.find((bot) => Number(bot.characterID) === Number(corporation.ceoID) &&
    Number(bot.corporationID) === corporationID);
  if (!ceoBot) return { success: false, message: `There is no active CEO bot in ${corporation.corporationName} to issue the invitation.` };
  const runtime = require("../corporation/corporationRuntimeState").getCorporationRuntime(corporationID) || {};
  const pending = Object.values(runtime.applications || {}).find((application) =>
    Number(application.characterID) === playerCharacterID &&
    Number(application.status) === CORP_INVITED_BY_CORPORATION,
  );
  if (pending) return { success: true, message: `${corporation.corporationName} already has a pending invitation for you; accept it in the client.` };
  try {
    const invitationID = getCorpService().Handle_InsertInvitation(
      [playerCharacterID],
      createBotSession(ceoBot),
    );
    return { success: true, message: `${corporation.corporationName} invited you (application ${invitationID}). Accept it from the corporation window in the client.` };
  } catch (error) {
    return { success: false, message: `Could not request the invitation: ${error.message}` };
  }
}

function addBotToPlayerFleet(session, botQuery) {
  const bot = resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique bot found for: ${botQuery}.` };
  const playerCharacterID = getSessionCharacterID(session);
  if (!playerCharacterID) return { success: false, message: "Select a character before forming a fleet." };
  const fleetRuntime = require("../fleets/fleetRuntime");
  if (fleetRuntime.getFleetForCharacter(bot.characterID)) {
    return { success: false, message: `${bot.characterName} is already in a fleet.` };
  }
  let fleet = fleetRuntime.getFleetForCharacter(playerCharacterID);
  try {
    if (!fleet) {
      const fleetRecord = fleetRuntime.createFleetRecord(session);
      const fleetID = fleetRecord.fleetID;
      fleetRuntime.initFleet(session, fleetID, {
        shipTypeID: Number(session && (session.shipTypeID || session.shiptypeid)) || null,
      });
      fleet = fleetRuntime.getFleetByID(fleetID);
    }
    fleetRuntime.inviteCharacter(session, fleet.fleetID, bot.characterID, null, null, null, { autoAccept: true });
    return { success: true, message: `${bot.characterName} joined your fleet ${fleet.fleetID}.` };
  } catch (error) {
    return { success: false, message: `Could not add the bot to the fleet: ${error.message}` };
  }
}

function invitePlayerToBotFleet(session, botQuery) {
  const bot = resolveBot(botQuery);
  if (!bot) return { success: false, message: `No unique bot found for: ${botQuery}.` };
  const playerCharacterID = getSessionCharacterID(session);
  if (!playerCharacterID) return { success: false, message: "Select a character before requesting a fleet invitation." };
  const fleetRuntime = require("../fleets/fleetRuntime");
  if (fleetRuntime.getFleetForCharacter(playerCharacterID)) return { success: false, message: "Leave your current fleet before receiving another invitation." };
  try {
    let fleet = fleetRuntime.getFleetForCharacter(bot.characterID);
    const botSession = createBotSession(bot);
    if (!fleet) {
      const fleetRecord = fleetRuntime.createFleetRecord(botSession);
      const fleetID = fleetRecord.fleetID;
      fleetRuntime.initFleet(botSession, fleetID, { shipTypeID: botSession.shipTypeID });
      fleet = fleetRuntime.getFleetByID(fleetID);
    }
    fleetRuntime.inviteCharacter(botSession, fleet.fleetID, playerCharacterID, null, null, null);
    return { success: true, message: `${bot.characterName} invited you to fleet ${fleet.fleetID}; accept the invitation in the client.` };
  } catch (error) {
    return { success: false, message: `Could not create the fleet invitation: ${error.message}` };
  }
}

module.exports = {
  renameLegacyBotCorporations,
  releaseBotCorporationRoles,
  removeBotRecord,
  DEFAULT_TARGET,
  getConfiguredTarget,
  getOperationalCeiling,
  DEFAULT_ROSTER_CEILING,
  HARD_MAX,
  MAX_BOTS_PER_CORPORATION,
  BOT_CORPORATION_TARGET_SIZE,
  MAX_BOTS_PER_PLAYER_CORPORATION,
  MAX_FUNDING_TRANSFER_ISK,
  MIN_BOTS_PER_CORPORATION,
  SPECIALTIES,
  createBotSession,
  getBotByCharacterID,
  getMarketBotOwnerIDs,
  getPlanningRoster,
  getBotCount,
  forgetBotCorporationRoleState,
  syncBotCorporationSession,
  addBotToPlayerFleet,
  getStatusMessage,
  fundBotFromPlayer,
  inviteBotToPlayerCorporation,
  acceptBotCorporationInvitation,
  hasBotProfile,
  countBotsInCorporation,
  invitePlayerToBotCorporation,
  invitePlayerToBotFleet,
  listBotProfiles,
  listBots,
  resolveBot,
  setBotAutonomyState,
  seedRoster,
  seedRosterBatch,
  DEFAULT_ROSTER_SEED_BATCH_SIZE,
  MAX_ROSTER_SEED_BATCH_SIZE,
  balancedTargets,
  balancedCorporationTargets,
  findTeamCorporations,
};

