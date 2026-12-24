"use strict";

let fitDoctrinesMod;
function fitDoctrines() {
  if (fitDoctrinesMod === undefined) {
    try { fitDoctrinesMod = require("./playerBotFitDoctrines") || null; }
    catch (_) { fitDoctrinesMod = null; }
  }
  return fitDoctrinesMod;
}

// Fleet duty: a human fleet commander (FC) tells the bots in the fleet what
// kind of fleet it is, from the dashboard's Fleet page. Every bot then
//   1. checks it flies a ship fitted for the job, and fetches one if not
//      (the FC's saved fitting for that job when one is set, otherwise the
//      built-in Playerbots fit);
//   2. meets the FC: it docks where the FC is docked and undocks when the FC
//      undocks;
//   3. follows the FC through warp;
//   4. works the grid the FC is on: mines and unloads into the FC's fleet
//      hangar (or a jet can), kills every rat, hauls the fleet's jet cans to
//      the FC, or guards the FC.
// The choices are kept per FC, so they survive a restart and apply to any
// fleet that FC forms with bots.

const TABLE = "playerBots";
const DOCTRINE_PREFIX = "_playerBotFleetDoctrine_";

const FLEET_TYPES = Object.freeze({
  mining: Object.freeze({
    label: "Mining",
    role: "mining",
    summary: "Mine the asteroids on the FC's grid with lasers and mining drones. Full holds go into the FC's fleet hangar, or into a jet can when there is no room.",
  }),
  combat: Object.freeze({
    label: "Combat",
    role: "security",
    summary: "Kill every rat on the FC's grid with drones, fighters and guns, starting with the FC's own target.",
  }),
  hauling: Object.freeze({
    label: "Hauling",
    role: "logistics",
    summary: "Pick up the fleet's jet cans and deliver the cargo to the FC's fleet hangar.",
  }),
  escort: Object.freeze({
    label: "Escort",
    role: "security",
    summary: "Stay close to the FC and fight the rats that come near.",
  }),
});
const TYPE_KEYS = Object.freeze(Object.keys(FLEET_TYPES));
const TYPE_ALIASES = Object.freeze({ logi: "combat", logistics: "combat" });

const STEP_MS = 4_000;
const DOCKED_WATCH_MS = 3_000;
const WARP_WAIT_MS = 2_000;
const FC_OFFLINE_MS = 15_000;
const FC_OFFLINE_GIVE_UP_MS = 15 * 60 * 1000;
const WARP_RANGE_METERS = 150_000;
const TRANSFER_RANGE_METERS = 2_000;
const CAN_PICKUP_RANGE_METERS = 2_000;
const DRONE_RECALL_WAIT_MS = 25_000;
const FIT_CHECK_MS = 60_000;
const UNLOAD_AT_FILL = 0.9;
const MAX_REFIT_ATTEMPTS = 2;
const RECONCILE_MS = 5_000;
const RESTART_BACKOFF_MS = 20_000;
const STALE_STEP_MS = 30_000;
const MAX_LAUNCHED_DRONES = 5;
const THREAT_MEMORY_MS = 60_000;
const FOLLOW_RANGE = Object.freeze({ mining: 5_000, combat: 5_000, hauling: 2_500, escort: 2_500, "ore-hauling": 2_500 });
// Duties bot fleets give out that a person's fleet does not choose.
const INTERNAL_TYPES = Object.freeze({
  "ore-hauling": Object.freeze({ label: "Ore hauling", role: "ore-hauler" }),
});
function typeDef(type) {
  return FLEET_TYPES[type] || INTERNAL_TYPES[type] || null;
}
const ESCORT_GUARD_RADIUS_METERS = 30_000;
const DRONE_CONTROL_RANGE_METERS = 20_000;

// Drone groups that do not fight: mining, salvage and repair drones.
const MINING_DRONE_GROUP = 101;
const NON_COMBAT_DRONE_GROUPS = new Set([101, 1159, 640]);
const DRONE_CATEGORY = 18;
const ASTEROID_CATEGORY = 25;
const HIGH_SLOT_FLAGS = [27, 28, 29, 30, 31, 32, 33, 34];
const FIGHTER_TUBE_FLAGS = [159, 160, 161, 162, 163];
const FLEET_HANGAR_FLAG = 155;
const WEAPON_EFFECTS = new Set(["targetattack", "projectilefired", "usemissiles", "targetdisintegratorattack"]);
// Work a bot may drop the moment its FC calls it: it is idle or easily resumed.
const PREEMPTIBLE_KINDS = new Set(["mine", "fleet-follow", "fleet-attack"]);

function positive(value) {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function lazy(path) {
  let cached;
  return () => (cached ||= require(path));
}

const deps = {
  fleetRuntime: lazy("../fleets/fleetRuntime"),
  playerBots: lazy("./playerBotRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  sessionRegistry: lazy("../chat/sessionRegistry"),
  characters: lazy("../character/characterState"),
  itemStore: lazy("../inventory/itemStore"),
  registry: lazy("../inventory/itemTypeRegistry"),
  fitting: lazy("../fitting/liveFittingState"),
  inventory: lazy("./playerBotInventoryRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  combatPolicy: lazy("./playerBotCombatPolicy"),
  combatRuntime: lazy("./playerBotCombatRuntime"),
  droneRuntime: lazy("../drone/droneRuntime"),
  worldData: lazy("../../space/worldData"),
  logger: lazy("../../utils/logger"),
};

function warn(message) {
  try { deps.logger().warn(`[PlayerBots] Fleet duty: ${message}`); } catch { /* logging is best effort */ }
}

function readCharacter(characterID) {
  const chars = deps.characters();
  const fn = chars.peekCharacterRecord || chars.readSharedCharacterRecord || chars.getCharacterRecord;
  return (typeof fn === "function" ? fn(characterID) : null) || {};
}

// ------------------------------------------------------------- doctrine store

let repository = null;
const doctrines = new Map();
// Derived from persisted player directives, never a timer or a pilot lock.
// The first roster reconciliation can be later than the duty's first step.
const savedFitCommanders = new Map(); // FC -> last confirmed selection if membership reads fail
function rememberDoctrine(doctrine) {
  doctrines.set(doctrine.commanderID, doctrine);
  if (doctrine.active && !doctrine.autonomous && positive(doctrine.fits[doctrine.fleetType])) {
    currentFitMembers(doctrine);
  } else {
    savedFitCommanders.delete(doctrine.commanderID);
  }
}
let doctrinesLoaded = false;
let storeOverride = null;

function getRepo() {
  if (storeOverride) return storeOverride;
  if (!repository) {
    repository = require("../../gameStore/tableRepository")
      .createTableRepository("service:playerbots", { strict: true });
  }
  return repository;
}

function blankFits() {
  return Object.fromEntries(TYPE_KEYS.map((key) => [key, 0]));
}

function blankFitSpend() {
  return Object.fromEntries(TYPE_KEYS.map((key) => [key, null]));
}

function spendCap(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number * 100) / 100 : null;
}

function normalizeDoctrine(raw) {
  const commanderID = positive(raw && raw.commanderID);
  if (!commanderID) return null;
  const fits = blankFits();
  for (const key of TYPE_KEYS) fits[key] = positive(raw.fits && raw.fits[key]);
  const selected = Array.isArray(raw.botIDs) ? [...new Set(raw.botIDs.map(positive).filter(Boolean))].slice(0, 500) : null;
  return {
    commanderID,
    fleetType: TYPE_KEYS.includes(raw.fleetType) ? raw.fleetType : "",
    fits,
    fitSpend: Object.fromEntries(TYPE_KEYS.map((key) => [key, spendCap(raw.fitSpend && raw.fitSpend[key])])),
    active: raw.active === true && TYPE_KEYS.includes(raw.fleetType),
    cap: positive(raw.cap) || null,
    botIDs: selected && selected.length ? selected : null,
    updatedAt: String(raw.updatedAt || ""),
  };
}

function loadDoctrines() {
  if (doctrinesLoaded) return;
  doctrinesLoaded = true;
  try {
    const repo = getRepo();
    repo.ensureTable(TABLE);
    const root = repo.read(TABLE, "/");
    const rows = root && root.success && root.data && typeof root.data === "object" ? root.data : {};
    for (const [key, wrapper] of Object.entries(rows)) {
      if (!key.startsWith(DOCTRINE_PREFIX) || !wrapper || !wrapper.playerBotFleetDoctrine) continue;
      const doctrine = normalizeDoctrine(wrapper.playerBotFleetDoctrine);
      if (doctrine) rememberDoctrine(doctrine);
    }
  } catch (error) {
    warn(`could not read saved fleet settings: ${error.message}`);
  }
}

function saveDoctrine(doctrine) {
  doctrine.updatedAt = new Date().toISOString();
  // Fleets the bots formed live only as long as the fleet; never stored.
  if (doctrine.autonomous) {
    rememberDoctrine(doctrine);
    return doctrine;
  }
  const repo = getRepo();
  const result = repo.write(TABLE, `/${DOCTRINE_PREFIX}${doctrine.commanderID}`, {
    playerBotFleetDoctrine: { ...doctrine, fits: { ...doctrine.fits }, fitSpend: { ...doctrine.fitSpend }, botIDs: doctrine.botIDs ? [...doctrine.botIDs] : null },
  });
  if (result && result.success === false) throw new Error(result.errorMsg || "PLAYERBOT_FLEET_SETTINGS_WRITE_FAILED");
  flushFleetDoctrineTable(repo);
  rememberDoctrine(doctrine);
  return doctrine;
}

function flushFleetDoctrineTable(repo) {
  if (typeof process === "undefined" || !process.env || process.env.EVEJS_MOD_EVEJS_PLAYERBOTS_DURABLE_ASYNC_FLUSH !== "0") {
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
      } catch {
        durableFlush = null;
      }
    }
    if (durableFlush) {
      Promise.resolve(durableFlush(TABLE)).catch((error) => {
        warn(`async fleet doctrine flush failed: ${error && error.message || error}`);
      });
      return;
    }
  }
  if (typeof repo.flushTableSync === "function") repo.flushTableSync(TABLE);
}

function getDoctrine(commanderID) {
  loadDoctrines();
  const id = positive(commanderID);
  return id ? doctrines.get(id) || null : null;
}

function doctrineFor(commanderID) {
  return getDoctrine(commanderID) || normalizeDoctrine({ commanderID, fits: blankFits() });
}

// ------------------------------------------------------------ fleet helpers

function isBotID(characterID) {
  const playerBots = deps.playerBots();
  if (typeof playerBots.hasBotProfile === "function") return playerBots.hasBotProfile(positive(characterID));
  return playerBots.listBots().some((bot) => positive(bot.characterID) === positive(characterID));
}

function getBot(characterID) {
  const playerBots = deps.playerBots();
  if (typeof playerBots.getBotByCharacterID === "function") return playerBots.getBotByCharacterID(positive(characterID));
  return playerBots.listBots().find((bot) => positive(bot.characterID) === positive(characterID)) || null;
}

function memberIDs(fleet) {
  return fleet && fleet.members && typeof fleet.members.keys === "function"
    ? [...fleet.members.keys()].map(positive).filter(Boolean)
    : [];
}

// The FC is the fleet boss when that is a person; otherwise the first person
// who joined. Bots never command a fleet.
function commanderOfFleet(fleet) {
  if (!fleet) return 0;
  const bossID = bossOf(fleet);
  if (bossID && !isBotID(bossID)) return bossID;
  const person = memberIDs(fleet).find((id) => !isBotID(id));
  if (person) return person;
  // A fleet the bots formed themselves is led by the bot that formed it.
  const entry = botFleets.get(Number(fleet.fleetID));
  return entry && fleet.members.has(entry.commanderID) ? entry.commanderID : 0;
}

// The fleet's boss: the member holding the creator job (the engine does not
// export its own lookup).
function bossOf(fleet) {
  const fleetRuntime = deps.fleetRuntime();
  if (typeof fleetRuntime.getBossCharacterID === "function") return positive(fleetRuntime.getBossCharacterID(fleet));
  const creatorJob = Number(fleetRuntime.FLEET && fleetRuntime.FLEET.FLEET_JOB_CREATOR) || 0;
  for (const member of fleet && fleet.members ? fleet.members.values() : []) {
    if (creatorJob && (Number(member && member.job) & creatorJob) !== 0) return positive(member.charID);
  }
  return positive(fleet && fleet.creatorCharID);
}

function fleetOfCommander(commanderID) {
  const fleet = deps.fleetRuntime().getMemberFleetForCharacter(positive(commanderID));
  return fleet && commanderOfFleet(fleet) === positive(commanderID) ? fleet : null;
}

function selectedBots(doctrine, fleet) {
  const bots = memberIDs(fleet).filter((id) => id !== doctrine.commanderID && isBotID(id));
  const chosen = doctrine.botIDs ? new Set(doctrine.botIDs) : null;
  const list = chosen ? bots.filter((id) => chosen.has(id)) : bots;
  return doctrine.cap > 0 ? list.slice(0, positive(doctrine.cap)) : list;
}

function readCommander(commanderID) {
  const id = positive(commanderID);
  const session = id ? deps.sessionRegistry().findSessionByCharacterID(id) : null;
  if (!session) return { online: false, characterID: id };
  const character = readCharacter(id);
  const isBot = isBotID(id);
  // A bot's character record is kept current by its own pilot; a person's
  // session is.
  const stationID = isBot
    ? positive(character.stationID || character.structureID)
    : positive(session.stationID || session.stationid || session.structureID || session.structureid);
  const systemID = isBot
    ? positive(character.solarSystemID || session.solarsystemid2 || session.solarsystemid)
    : positive(session.solarsystemid2 || session.solarsystemid || session.solarSystemID || character.solarSystemID);
  const shipID = positive(session.shipID || session.shipid || character.shipID);
  const shipTypeID = positive(session.shipTypeID || session.shiptypeid || character.shipTypeID);
  return {
    online: true,
    characterID: id,
    isBot,
    session,
    stationID,
    systemID,
    shipID,
    shipTypeID,
    inSpace: !stationID && (isBot || Boolean(session._space)),
  };
}

// The FC ship's fleet hangar: its size, what is in it, and whether fleet
// members may put things in.
function fleetHangarInfo(shipID, shipTypeID) {
  const capacity = Number(deps.fitting().getTypeAttributeValue(positive(shipTypeID), "fleetHangarCapacity")) || 0;
  if (!positive(shipID) || capacity <= 0) return { capacity: 0, used: 0, free: 0, fleetAccess: false };
  const itemStore = deps.itemStore();
  const inventory = deps.inventory();
  const used = itemStore.listContainerItems(null, positive(shipID), FLEET_HANGAR_FLAG)
    .reduce((total, item) => total + inventory.getUnitVolume(item) * inventory.unitsOf(item), 0);
  const shipItem = itemStore.findItemById(positive(shipID)) || {};
  let fleetAccess = false;
  try {
    const config = require("../ship/shipServiceAccess").normalizeShipConfiguration(shipItem.shipConfiguration || {});
    fleetAccess = config.FleetHangar_AllowFleetAccess === true;
  } catch { fleetAccess = false; }
  return { capacity, used, free: Math.max(0, capacity - used), fleetAccess };
}

// ------------------------------------------------------------- fit checks

function typeInfo(typeID) {
  try { return deps.registry().resolveItemByTypeID(positive(typeID)) || null; } catch { return null; }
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

function shipItems(bot) {
  const character = readCharacter(bot.characterID);
  const shipID = positive(character.shipID);
  return { character, shipID, items: shipID ? listItemsAtLocation(deps.itemStore(), bot.characterID, shipID) : [] };
}

function droneStacks(bot, shipID, wantMining) {
  const itemStore = deps.itemStore();
  return listItemsAtLocation(itemStore, bot.characterID, shipID, itemStore.ITEM_FLAGS.DRONE_BAY)
    .filter((item) => {
      const type = typeInfo(item.typeID);
      if (!type || positive(type.categoryID) !== DRONE_CATEGORY) return false;
      const groupID = positive(type.groupID);
      return wantMining ? groupID === MINING_DRONE_GROUP : !NON_COMBAT_DRONE_GROUPS.has(groupID);
    });
}

function weaponModules(items) {
  const fitting = deps.fitting();
  // Offline weapons cannot fire (the server refuses them); the combat step
  // brings them online first (playerBotModuleOnlineRuntime).
  return items.filter((item) => HIGH_SLOT_FLAGS.includes(Number(item.flagID)) && fitting.isFittedModuleItem(item) &&
    fitting.isEffectivelyOnlineModule(item))
    .map((item) => ({ item, effect: weaponEffectName(item.typeID, item) }))
    .filter((entry) => entry.effect);
}

function weaponEffectName(typeID, item = null) {
  try {
    const record = require("../../space/runtime/moduleActivationEffectRecord").resolveDefaultActivationEffect(positive(typeID));
    const name = String(record && record.name || "");
    if (WEAPON_EFFECTS.has(name.toLowerCase())) return name;
    // Vorton projectors and any other turret or launcher the weapon rules
    // know: their own activation effect.
    if (!name) return "";
    const family = require("./playerBotModuleUseRuntime").kindOf(item || { typeID: positive(typeID) });
    return family && family.kind === "weapon" ? name : "";
  } catch {
    return "";
  }
}

function fighterStacks(bot, shipID) {
  const itemStore = deps.itemStore();
  return listItemsAtLocation(itemStore, bot.characterID, shipID)
    .filter((item) => Number(item.flagID) === Number(itemStore.ITEM_FLAGS.FIGHTER_BAY) || FIGHTER_TUBE_FLAGS.includes(Number(item.flagID)));
}

// Does the active ship carry the FC's saved fitting for this job? The hull
// must match and every fitted module of the saved fit must be on it.
function matchesSavedFit(bot, fittingID) {
  const saved = require("../../_secondary/fitting/fittingStore").findFittingByID(positive(fittingID));
  if (!saved) return { ok: false, reason: `Saved fitting ${fittingID} no longer exists.` };
  const planned = require("./playerBotFitPlanner").buildFitPlan(saved);
  if (!planned || !planned.success) return { ok: false, reason: `Saved fitting ${fittingID} cannot be used: ${planned && planned.message || "unknown problem"}` };
  const { character, items } = shipItems(bot);
  if (positive(character.shipTypeID) !== positive(planned.plan.shipTypeID)) {
    return { ok: false, reason: `Not flying the ${saved.name} hull.` };
  }
  const fitting = deps.fitting();
  const fitted = new Map();
  for (const item of items) {
    if (fitting.isFittedModuleItem(item)) fitted.set(positive(item.typeID), (fitted.get(positive(item.typeID)) || 0) + 1);
  }
  const needed = new Map();
  for (const typeID of planned.plan.moduleTypeIDs || []) needed.set(positive(typeID), (needed.get(positive(typeID)) || 0) + 1);
  for (const [typeID, count] of needed) {
    if ((fitted.get(typeID) || 0) < count) return { ok: false, reason: `Missing modules from ${saved.name}.` };
  }
  return { ok: true, reason: `Flying ${saved.name}.` };
}

// A ship "works for the job" when it can do the job at all; the built-in
// ladder fits always qualify, and so do sensible ships of the pilot's own.
function shipFitsJob(bot, fleetType, fittingID = 0) {
  if (positive(fittingID)) return matchesSavedFit(bot, fittingID);
  const operations = deps.operations();
  const { character, shipID, items } = shipItems(bot);
  if (!shipID || positive(character.shipTypeID) === 670) return { ok: false, reason: "In a capsule." };
  if (fleetType === "mining") {
    if (typeof operations.getMiningModules === "function" && operations.getMiningModules(bot).length) return { ok: true, reason: "Mining lasers fitted." };
    if (droneStacks(bot, shipID, true).length) return { ok: true, reason: "Mining drones aboard." };
    return { ok: false, reason: "No mining lasers or mining drones." };
  }
  if (fleetType === "ore-hauling") {
    if (isOreHaulerHull(character.shipTypeID)) return { ok: true, reason: "Ore hauler." };
    if (isBulkFreighterHull(character.shipTypeID)) return { ok: true, reason: "Freighter for compressed ore." };
    return { ok: false, reason: "Not an ore hauler." };
  }
  if (fleetType === "hauling") {
    if (operations.hasRoleShipFit(bot, "logistics")) return { ok: true, reason: "Hauler fit." };
    const capacity = Number(deps.inventory().getCargoBayCapacity(bot)) || 0;
    return capacity >= 2_500
      ? { ok: true, reason: `Cargo hold ${Math.round(capacity).toLocaleString("en-US")} m³.` }
      : { ok: false, reason: "The cargo hold is too small for hauling." };
  }
  // combat and escort
  if (operations.hasRoleShipFit(bot, "security") || operations.hasRoleShipFit(bot, "piracy")) {
    return { ok: true, reason: "Combat fit." };
  }
  const drones = droneStacks(bot, shipID, false).reduce((total, item) => total + deps.inventory().unitsOf(item), 0);
  if (drones >= 2) return { ok: true, reason: "Combat drones aboard." };
  if (weaponModules(items).length) return { ok: true, reason: "Weapons fitted." };
  if (fighterStacks(bot, shipID).length) return { ok: true, reason: "Fighters aboard." };
  return { ok: false, reason: "No weapons, combat drones or fighters." };
}

// --------------------------------------------------------- member status

// In memory only: why a bot is waiting, how many refits it has tried, and
// when it was last started. The dashboard reads this.
const members = new Map();
const threats = new Map();
let enrolled = new Map();

function memberState(characterID) {
  const id = positive(characterID);
  if (!members.has(id)) members.set(id, { note: "", refitAttempts: 0, refitType: "", refitForOperationID: "", lastStartAtMs: 0, refitError: "" });
  return members.get(id);
}

function noteIncomingThreat(characterID, attackerEntityID) {
  const id = positive(characterID);
  const attacker = positive(attackerEntityID);
  if (!id || !attacker) return;
  threats.set(id, { attackerEntityID: attacker, atMs: Date.now() });
  // The fleet's guard comes at once.
  try {
    const commanderID = enrolled.get(id) || (botFleetForCommander(id) ? id : 0);
    const entry = commanderID ? botFleetForCommander(commanderID) : null;
    for (const guardID of (entry && entry.guardIDs) || []) if (guardID !== id) wake(guardID);
  } catch { /* the guard sees it on its next step */ }
}

// A guard of this pilot's bot mining fleet that is out in its ship on the
// same grid (within 250 km, not docked, not in a capsule), or 0. A guard at
// another belt of the system does not count: the miner calls for help.
const GUARD_GRID_METERS = 250_000;
function onSameGrid(leftID, rightID) {
  try {
    const left = deps.space().getActorSpace(getBot(leftID));
    const right = deps.space().getActorSpace(getBot(rightID));
    if (!left || !right || !left.entity || !right.entity || left.scene !== right.scene) return false;
    const a = left.entity.position || {};
    const b = right.entity.position || {};
    const distance = Math.hypot((a.x || 0) - (b.x || 0), (a.y || 0) - (b.y || 0), (a.z || 0) - (b.z || 0));
    return Number.isFinite(distance) && distance <= GUARD_GRID_METERS;
  } catch { return false; }
}

function liveGuardFor(characterID) {
  const id = positive(characterID);
  try {
    const commanderID = enrolled.get(id) || (botFleetForCommander(id) ? id : 0);
    const entry = commanderID ? botFleetForCommander(commanderID) : null;
    if (!entry) return 0;
    const here = readCharacter(id);
    for (const guardID of entry.guardIDs || []) {
      if (guardID === id) continue;
      const guard = readCharacter(guardID);
      if (positive(guard.solarSystemID) !== positive(here.solarSystemID)) continue;
      if (positive(guard.stationID || guard.structureID) || positive(guard.shipTypeID) === 670) continue;
      if (!onSameGrid(id, guardID)) continue;
      return guardID;
    }
  } catch { /* no fleet */ }
  return 0;
}

function recentThreat(characterID) {
  const entry = threats.get(positive(characterID));
  if (!entry) return 0;
  if (Date.now() - entry.atMs > THREAT_MEMORY_MS) {
    threats.delete(positive(characterID));
    return 0;
  }
  return entry.attackerEntityID;
}

// Only a selected member of the current FC's fleet can be reserved. A
// persisted doctrine alone must never hold a pilot after leaving or swapping
// fleets. This check neither schedules work nor reads an operation record.
function hasAssignedFleetFit(characterID) {
  loadDoctrines();
  if (!savedFitCommanders.size) return false;
  const id = positive(characterID);
  try {
    const fleet = id && deps.fleetRuntime().getMemberFleetForCharacter(id);
    if (!fleet) return false;
    const commanderID = commanderOfFleet(fleet);
    if (id === commanderID || !savedFitCommanders.has(commanderID) ||
        !fleet.members.has(commanderID)) return false;
    const doctrine = doctrines.get(commanderID);
    if (!doctrine.cap) return (!doctrine.botIDs || doctrine.botIDs.includes(id)) && isBotID(id);
    return selectedBots(doctrine, fleet).includes(id);
  } catch (_) {
    for (const members of savedFitCommanders.values()) if (members.has(id)) return true;
    return false;
  }
}

function currentFitMembers(doctrine) {
  const id = doctrine.commanderID;
  try {
    const fleet = fleetOfCommander(id);
    savedFitCommanders.set(id, new Set(fleet ? selectedBots(doctrine, fleet) : []));
  } catch (_) {
    if (!savedFitCommanders.has(id)) savedFitCommanders.set(id, new Set());
  }
  return savedFitCommanders.get(id);
}

// Take one bounded roster snapshot for a batch, not a full scan per pilot.
function assignedFleetFitIDs() {
  loadDoctrines();
  const ids = new Set();
  for (const commanderID of savedFitCommanders.keys()) {
    for (const id of currentFitMembers(doctrines.get(commanderID))) ids.add(id);
  }
  return ids;
}

// Bots on fleet duty, for the connection plan: they stay online with their FC.
function enrolledIDs() {
  loadDoctrines();
  if (!timer && ([...doctrines.values()].some((doctrine) => doctrine.active) || botFleetSettings().enabled)) ensureTimer();
  if (!savedFitCommanders.size) return [...enrolled.keys()];
  const ids = assignedFleetFitIDs();
  for (const [id, commanderID] of enrolled) if (!savedFitCommanders.has(commanderID)) ids.add(id);
  return [...ids];
}

function isEnrolled(characterID) {
  loadDoctrines();
  if (!timer && ([...doctrines.values()].some((doctrine) => doctrine.active) || botFleetSettings().enabled)) ensureTimer();
  const id = positive(characterID);
  const previous = enrolled.get(id);
  return Boolean(previous && !savedFitCommanders.has(previous)) || hasAssignedFleetFit(id);
}

// On duty in a fleet a person leads (always flown live); a bot-led fleet's
// pilots work on paper out of sight like anyone else.
function isEnrolledInPersonFleet(characterID) {
  if (!isEnrolled(characterID)) return false;
  const doctrine = doctrines.get(positive(enrolled.get(positive(characterID))));
  return !(doctrine && doctrine.autonomous === true) || hasAssignedFleetFit(characterID);
}

// -------------------------------------------------------- bot-led fleets
//
// Like corporations of real players, bot corporations fly together. Every
// minute or so, a bot already mining or ratting for its corporation becomes
// a fleet commander and pulls in corpmates working the same patch: other
// miners from the same station, or combat pilots in the same system. The
// corpmates then fly fleet duty behind it exactly as they would for a
// person. These fleets belong to the bots: the dashboard shows them but
// cannot change them, and they break up when the commander's job ends.

const BOT_FLEET_FORM_MS = 60_000;
const BOT_FLEET_IDLE_END_MS = 2 * 60 * 1000;
const BOT_FLEET_OFFLINE_END_MS = 5 * 60 * 1000;
const BOT_FLEET_MAX_AGE_MS = 3 * 60 * 60 * 1000;
// Out of sight (no real player within the quiet-travel buffer) a bot-led
// fleet keeps flying together on paper: the FC's own trip is simulated as a
// solo pilot's is, and each pilot docked with the FC gets its share of that
// trip on paper (its own ore for a mining fleet, its bounty for a combat
// fleet). Escort fleets do not form out of sight (the haul goes on paper).
function envFlag(name) {
  const env = (typeof process === "object" && process && process.env) || {};
  return String(env[name] || "1").trim() !== "0";
}
function unseenSystem(systemID) {
  if (!envFlag("EVEJS_PLAYER_BOTS_FLEETS_ON_PAPER") || !envFlag("EVEJS_PLAYER_BOTS_OFFLINE_SIM") || !positive(systemID)) return false;
  try {
    return !require("./playerBotQuietTravelRuntime").watchedSystems().has(positive(systemID));
  } catch {
    return false;
  }
}
const BOT_FLEET_COMMANDER_WORK = Object.freeze({
  mining: new Set(["mine"]),
  combat: new Set(["combat"]),
  // A trader in a Freighter or Jump Freighter takes an escort on any haul.
  escort: new Set(["trade-run", "fulfill", "sell", "haul", "alliance-courier"]),
});
const MINING_STAGES_TO_JOIN = new Set(["to-home", "undock", "to-belt", "mining"]);
const COMBAT_STAGES_TO_JOIN = new Set(["to-home", "to-system", "undock"]);
// Escorts come from corpmates up to this many jumps from the hauler.
const ESCORT_RECRUIT_JUMPS = 3;
const botFleets = new Map(); // fleetID -> { fleetID, commanderID, fleetType, name, corporationID, formedAtMs, ... }
let lastBotFleetFormAtMs = 0;

function botFleetSettings() {
  try {
    const settings = require("./playerBotConfigurationRuntime").getSettings();
    return {
      enabled: settings.botFleetsEnabled !== false,
      // New bot fleets are autonomous work: none form while it is switched off.
      autowork: settings.autoworkEnabled !== false,
      maxFleets: Math.max(0, Math.trunc(Number(settings.maxBotFleets ?? 20))),
      size: Math.max(2, Math.trunc(Number(settings.botFleetSize ?? 5))),
    };
  } catch {
    return { enabled: false, maxFleets: 0, size: 2 };
  }
}

function botFleetForCommander(commanderID) {
  for (const entry of botFleets.values()) if (entry.commanderID === positive(commanderID)) return entry;
  return null;
}

function isConnected(characterID) {
  try {
    return deps.space().isBotConnectedForWork(positive(characterID));
  } catch {
    return false;
  }
}

function availableForFleet(bot) {
  const id = positive(bot && bot.characterID);
  if (!id || bot.status === "paused" || bot.autonomyPaused === true) return false;
  if (enrolled.has(id) || botFleetForCommander(id)) return false;
  if (deps.fleetRuntime().getFleetForCharacter(id)) return false;
  return isConnected(id);
}

function corpTicker(corporationID) {
  try {
    const corporation = require("../corporation/corporationState").getCorporationRecord(positive(corporationID));
    return String(corporation && (corporation.tickerName || corporation.ticker) || "").slice(0, 8);
  } catch {
    return "";
  }
}

// A bot with no job, docked in that system and flying a ship for this work.
function idleRecruits(fleetType, corporationID, systemID, taken) {
  const operations = deps.operations();
  const cycles = (() => { try { return require("./playerBotIndustryCycleRuntime"); } catch { return null; } })();
  const result = [];
  for (const bot of deps.playerBots().listBots()) {
    const id = positive(bot.characterID);
    if (taken.has(id) || positive(bot.corporationID) !== positive(corporationID) || !availableForFleet(bot)) continue;
    const character = readCharacter(id);
    if (positive(character.solarSystemID) !== positive(systemID) || !positive(character.stationID || character.structureID)) continue;
    const current = operations.getOperation(id);
    if (current && (["active", "holding", "review"].includes(current.status) || current.pending)) continue;
    const cycle = cycles && cycles.getCycle ? cycles.getCycle(id) : null;
    if (cycle && (["active", "holding"].includes(cycle.status) || cycle.pending)) continue;
    if (!shipFitsJob(bot, fleetType).ok) continue;
    result.push({ bot, stop: false });
  }
  return result;
}

function isSuperHauler(characterID) {
  const character = readCharacter(positive(characterID));
  try {
    return require("./playerBotTransportHulls").isSuperHauler(character.shipTypeID);
  } catch {
    return false;
  }
}

function jumpsBetween(fromSystemID, toSystemID) {
  try {
    return require("./playerBotHomeBaseRuntime").jumpsBetween(fromSystemID, toSystemID);
  } catch {
    return positive(fromSystemID) && positive(fromSystemID) === positive(toSystemID) ? 0 : Infinity;
  }
}

// Combat corpmates for a hauler's escort: pilots with no job docked within
// range, and security pilots on their way to a patrol, who drop it.
function escortRecruits(corporationID, systemID, taken) {
  const operations = deps.operations();
  const cycles = (() => { try { return require("./playerBotIndustryCycleRuntime"); } catch { return null; } })();
  const idle = [];
  const patrolling = [];
  for (const bot of deps.playerBots().listBots()) {
    const id = positive(bot.characterID);
    if (taken.has(id) || positive(bot.corporationID) !== positive(corporationID) || !availableForFleet(bot)) continue;
    if (!shipFitsJob(bot, "escort").ok) continue;
    const character = readCharacter(id);
    const hops = jumpsBetween(character.solarSystemID, systemID);
    if (!Number.isFinite(hops) || hops > ESCORT_RECRUIT_JUMPS) continue;
    const current = operations.getOperation(id);
    const busy = current && (["active", "holding", "review"].includes(current.status) || current.pending);
    if (busy) {
      if (current.kind === "combat" && current.mode === "security" && current.status === "active" &&
          !current.miningEscortForCharacterID && !current.defensiveTargetID && COMBAT_STAGES_TO_JOIN.has(current.stage)) {
        patrolling.push({ bot, stop: true, hops });
      }
      continue;
    }
    const cycle = cycles && cycles.getCycle ? cycles.getCycle(id) : null;
    if (cycle && (["active", "holding"].includes(cycle.status) || cycle.pending)) continue;
    if (!positive(character.stationID || character.structureID)) continue;
    idle.push({ bot, stop: false, hops });
  }
  const nearest = (left, right) => left.hops - right.hops;
  return [...idle.sort(nearest), ...patrolling.sort(nearest)].map(({ bot, stop }) => ({ bot, stop }));
}

// Every bot mining fleet takes one guard: a security pilot in a combat fit
// (the hull its system's risk calls for) who stays with the FC and fights
// whatever comes at the miners. A corpmate first, then an alliance mate, then
// any security pilot nearby; mining corporations often have none of their own.
const GUARD_RECRUIT_JUMPS = 5;
const GUARD_RETRY_MS = 60_000;
// Looking for a guard means checking every security pilot's ship, which is
// slow on a big roster: at most a few fleets look per pass, the pilots
// list is built once per pass, and a fleet that found nobody waits longer.
const GUARD_SEARCHES_PER_PASS = 3;
const GUARD_NONE_RETRY_MS = 5 * 60_000;
let guardPool = null;
function corporationAlliance(corporationID) {
  try {
    const corporation = require("../corporation/corporationState").getCorporationRecord(positive(corporationID)) || {};
    return positive(corporation.allianceID);
  } catch {
    return 0;
  }
}

function requiredGuardTier(systemID) {
  try { return Number(require("./playerBotMiningEscortRuntime").getRequiredSecurityFitTier(systemID)) || 1; } catch { return 1; }
}

function guardRecruit(corporationID, systemID, taken) {
  const operations = deps.operations();
  const cycles = (() => { try { return require("./playerBotIndustryCycleRuntime"); } catch { return null; } })();
  const allianceID = corporationAlliance(corporationID);
  const tier = requiredGuardTier(systemID);
  const candidates = [];
  if (!guardPool) {
    guardPool = [];
    for (const bot of deps.playerBots().listBots()) {
      if (bot.specialty === "security" && positive(bot.characterID)) guardPool.push(bot);
    }
  }
  for (const bot of guardPool) {
    const id = positive(bot.characterID);
    if (taken.has(id)) continue;
    // Cheap checks first (where it is, what it is doing), the ship last.
    const character = readCharacter(id);
    const hops = jumpsBetween(character.solarSystemID, systemID);
    if (!Number.isFinite(hops) || hops > GUARD_RECRUIT_JUMPS) continue;
    if (!availableForFleet(bot)) continue;
    const current = operations.getOperation(id);
    const busy = current && (["active", "holding", "review"].includes(current.status) || current.pending);
    let stop = false;
    if (busy) {
      // A security pilot on its way to a patrol drops it to guard the miners.
      if (!(current.kind === "combat" && current.mode === "security" && current.status === "active" &&
          !current.miningEscortForCharacterID && !current.defensiveTargetID && COMBAT_STAGES_TO_JOIN.has(current.stage))) continue;
      stop = true;
    } else {
      const cycle = cycles && cycles.getCycle ? cycles.getCycle(id) : null;
      if (cycle && (["active", "holding"].includes(cycle.status) || cycle.pending)) continue;
      if (!positive(character.stationID || character.structureID)) continue;
    }
    if (!shipFitsJob(bot, "escort").ok) continue;
    let fitTier = 0;
    try { fitTier = Number(operations.getRoleShipFitProfile(bot, "security")?.maxSiteDifficulty) || 0; } catch { fitTier = 0; }
    const corp = positive(bot.corporationID);
    const kinship = corp === positive(corporationID) ? 0 : allianceID && corporationAlliance(corp) === allianceID ? 1 : 2;
    candidates.push({ bot, stop, kinship, hops, strongEnough: fitTier >= tier ? 0 : 1, fitTier });
  }
  candidates.sort((left, right) => left.strongEnough - right.strongEnough || left.kinship - right.kinship ||
    left.hops - right.hops || right.fitTier - left.fitTier || positive(left.bot.characterID) - positive(right.bot.characterID));
  const best = candidates[0];
  return best ? { bot: best.bot, stop: best.stop, guard: true } : null;
}

// A mining fleet whose guard left (or never had one) asks again, once a minute.
function ensureFleetGuard(entry, fleet, budget = null) {
  if (!entry || entry.fleetType !== "mining") return false;
  // A guard that lost its ship (in a capsule) stops counting: another pilot
  // takes its place at once while it fetches a new ship.
  const before = (entry.guardIDs || []).length;
  entry.guardIDs = (entry.guardIDs || []).filter((id) => fleet.members.has(id) &&
    positive(readCharacter(id).shipTypeID) !== 670);
  if (entry.guardIDs.length < before) {
    const lost = new Set(entry.lostGuardIDs || []);
    for (const id of entry._lastGuardIDs || []) if (!entry.guardIDs.includes(id) && fleet.members.has(id)) lost.add(id);
    entry.lostGuardIDs = [...lost].slice(-4);
    entry.guardTriedAtMs = 0; entry.guardFoundNone = false;
  }
  entry._lastGuardIDs = [...entry.guardIDs];
  const wait = entry.guardFoundNone ? GUARD_NONE_RETRY_MS : GUARD_RETRY_MS;
  if (entry.guardIDs.length || Date.now() - (Number(entry.guardTriedAtMs) || 0) < wait) return false;
  if (budget) { if (budget.left <= 0) return false; budget.left -= 1; }
  entry.guardTriedAtMs = Date.now();
  const commander = readCharacter(entry.commanderID);
  const systemID = positive(commander.solarSystemID);
  if (!systemID) return false;
  const taken = new Set(memberIDs(fleet));
  for (const other of botFleets.values()) for (const id of other.guardIDs || []) taken.add(id);
  const guard = guardRecruit(entry.corporationID, systemID, taken);
  entry.guardFoundNone = !guard;
  if (!guard) return false;
  const leader = getBot(entry.commanderID);
  if (!leader) return false;
  return inviteGuard(entry, fleet, leader, guard);
}

function inviteGuard(entry, fleet, leader, guard) {
  try {
    const session = deps.space().getActorSession(leader);
    deps.fleetRuntime().inviteCharacter(session, entry.fleetID, positive(guard.bot.characterID), null, null, null, { autoAccept: true });
    if (!fleet.members.has(positive(guard.bot.characterID))) return false;
    if (guard.stop) deps.operations().stopOperation(guard.bot.characterName);
    const id = positive(guard.bot.characterID);
    entry.guardIDs = [...new Set([...(entry.guardIDs || []), id])];
    const state = memberState(id);
    state.refitAttempts = 0;
    state.lastStartAtMs = 0;
    state.note = "Guarding the mining fleet.";
    enrolled.set(id, entry.commanderID);
    deps.logger().info(`[PlayerBots] ${guard.bot.characterName} guards ${entry.name}.`);
    return true;
  } catch (error) {
    warn(`${guard.bot.characterName} could not guard ${entry.name}: ${error.message}`);
    return false;
  }
}

// What a member does in its fleet: the fleet's job, or guard duty for a
// mining fleet's guard.
function memberRole(doctrine, botID) {
  const fleetType = doctrine && doctrine.fleetType;
  if (fleetType !== "mining") return fleetType;
  const entry = botFleetForCommander(doctrine.commanderID);
  // A guard that lost its ship stays a guard: it refits for combat and comes
  // back alongside its replacement.
  if (entry && (entry.haulerIDs || []).includes(positive(botID))) return "ore-hauling";
  return entry && ((entry.guardIDs || []).includes(positive(botID)) || (entry.lostGuardIDs || []).includes(positive(botID))) ? "escort" : fleetType;
}

// A docked trader in a super hauler, setting off on a haul, leads an escort.
function formEscortFleets(active, taken, settings) {
  for (const operation of active) {
    if (botFleets.size >= settings.maxFleets) return;
    if (!operation || operation.status !== "active" || !BOT_FLEET_COMMANDER_WORK.escort.has(operation.kind)) continue;
    const corporationID = positive(operation.corporationID);
    const commanderID = positive(operation.characterID);
    // Super haulers always; any hauler on a trade deal delivery. Freight
    // convoys fly escorted too, at a size set by the cargo's value
    // (Luna, 2026-12-06).
    const convoy = Number(operation.convoyValue) > 0;
    if (!corporationID || taken.has(commanderID)) continue;
    if (!isSuperHauler(commanderID) && !operation.deal) {
      if (!convoy) continue;
    }
    const character = readCharacter(commanderID);
    if (!positive(character.stationID || character.structureID)) continue;
    // Unseen, the haul goes on paper (quiet travel); an escort would keep it live.
    if (unseenSystem(character.solarSystemID)) continue;
    const bot = getBot(commanderID);
    if (!bot || !availableForFleet(bot)) continue;
    taken.add(commanderID);
    // Freight convoys: the escort grows with the cargo's value; cheap runs
    // fly alone (Luna, 2026-12-06).
    const value = Number(operation.convoyValue) || 0;
    const wanted = operation.kind === "alliance-courier" && value > 0
      ? (() => {
        // Settings > Freight: no escort, 2, 4, then a full fleet as the cargo's value rises.
        let set = (key, fallback) => fallback;
        try { set = require("./playerBotConfigurationRuntime").setting; } catch (_) { /* defaults */ }
        const m = 1_000_000;
        return value < set("escortSmallMillions", 300) * m ? 0 : value < set("escortMediumMillions", 1_000) * m ? 2 : value < set("escortLargeMillions", 3_000) * m ? 4 : settings.size - 1;
      })()
      : settings.size - 1;
    if (wanted <= 0) { taken.delete(commanderID); continue; }
    const chosen = escortRecruits(corporationID, positive(character.solarSystemID), taken).slice(0, Math.min(wanted, settings.size - 1));
    if (!chosen.length) continue;
    for (const entry of chosen) taken.add(positive(entry.bot.characterID));
    formBotFleet({ fleetType: "escort", corporationID, place: positive(character.solarSystemID) }, bot, chosen);
  }
}

function formBotFleets() {
  const settings = botFleetSettings();
  if (!settings.enabled || !settings.autowork || botFleets.size >= settings.maxFleets) return;
  guardPool = null;
  const operations = deps.operations();
  const active = typeof operations.listActiveOperationRecords === "function"
    ? operations.listActiveOperationRecords()
    : operations.listActiveOperations();
  const taken = new Set();
  const groups = new Map();
  for (const operation of active) {
    if (!operation || operation.userDirected === true || operation.status !== "active") continue;
    let fleetType = "";
    let place = 0;
    if (operation.kind === "mine" && MINING_STAGES_TO_JOIN.has(operation.stage)) {
      fleetType = "mining";
      place = positive(operation.homeStationID);
    } else if (operation.kind === "combat" && operation.mode === "security" && !operation.miningEscortForCharacterID &&
        !operation.defensiveTargetID && COMBAT_STAGES_TO_JOIN.has(operation.stage)) {
      fleetType = "combat";
      place = positive(operation.targetSystemID);
    }
    if (!fleetType || !place || !positive(operation.corporationID)) continue;
    const bot = getBot(operation.characterID);
    if (!bot || !availableForFleet(bot)) continue;
    const key = `${fleetType}:${positive(operation.corporationID)}:${place}`;
    if (!groups.has(key)) groups.set(key, { fleetType, corporationID: positive(operation.corporationID), place, pilots: [] });
    groups.get(key).pilots.push({ bot, operation });
  }
  formEscortFleets(active, taken, settings);
  for (const group of groups.values()) {
    if (botFleets.size >= settings.maxFleets) break;
    // The pilot with the biggest hold leads a mining fleet; the longest at
    // work leads a combat fleet.
    const ranked = group.pilots.slice().sort((left, right) => group.fleetType === "mining"
      ? commanderScore(right.bot) - commanderScore(left.bot)
      : (Date.parse(left.operation.createdAt || "") || 0) - (Date.parse(right.operation.createdAt || "") || 0));
    const leader = ranked[0];
    const commanderCharacter = readCharacter(leader.bot.characterID);
    const systemID = group.fleetType === "mining"
      ? positive(deps.worldData().getStationByID(group.place)?.solarSystemID) || positive(commanderCharacter.solarSystemID)
      : group.place;
    taken.add(positive(leader.bot.characterID));
    const recruits = ranked.slice(1).map((entry) => ({ bot: entry.bot, stop: true }));
    for (const entry of recruits) taken.add(positive(entry.bot.characterID));
    recruits.push(...idleRecruits(group.fleetType, group.corporationID, systemID, taken));
    const chosen = recruits.slice(0, settings.size - 1);
    if (!chosen.length) continue;
    for (const entry of chosen) taken.add(positive(entry.bot.characterID));
    // A command ship's fleet gets an ore hauler: a pilot who flies one, or
    // the last miner (it fetches the hauler fit) when the fleet has three.
    const haulerIDs = [];
    if (group.fleetType === "mining" && fleetHangarInfo(commanderCharacter.shipID, commanderCharacter.shipTypeID).capacity > 0) {
      const haulers = oreHaulerRecruits(group.corporationID, systemID, taken, hasCompressor(leader.bot.characterID));
      for (const entry of haulers) { chosen.push(entry); taken.add(positive(entry.bot.characterID)); }
      if (!haulers.some((entry) => isOreHaulerHull(readCharacter(entry.bot.characterID).shipTypeID)) && chosen.filter((entry) => !entry.hauler).length >= 3) {
        const pick = chosen.filter((entry) => !entry.hauler).slice(-1)[0];
        pick.hauler = true;
      }
      for (const entry of chosen) if (entry.hauler) haulerIDs.push(positive(entry.bot.characterID));
    }
    group.haulerIDs = haulerIDs;
    if (group.fleetType === "mining") {
      const guard = guardRecruit(group.corporationID, systemID, taken);
      if (guard) {
        chosen.push(guard);
        taken.add(positive(guard.bot.characterID));
      }
    }
    formBotFleet(group, leader.bot, chosen);
  }
}

function commanderScore(bot) {
  const character = readCharacter(bot.characterID);
  const typeID = positive(character.shipTypeID);
  const fitting = deps.fitting();
  return (Number(fitting.getTypeAttributeValue(typeID, "fleetHangarCapacity")) || 0) * 10 +
    (Number(fitting.getTypeAttributeValue(typeID, "generalMiningHoldCapacity", "specialOreHoldCapacity")) || 0);
}

function formBotFleet(group, leader, recruits) {
  const fleetRuntime = deps.fleetRuntime();
  const session = deps.space().getActorSession(leader);
  let fleet;
  try {
    const record = fleetRuntime.createFleetRecord(session);
    fleetRuntime.initFleet(session, record.fleetID, { shipTypeID: positive(session.shipTypeID) || null });
    fleet = fleetRuntime.getFleetByID(record.fleetID);
  } catch (error) {
    warn(`${leader.characterName} could not form a fleet: ${error.message}`);
    return null;
  }
  const fleetID = Number(fleet.fleetID);
  const ticker = corpTicker(group.corporationID);
  const entry = {
    fleetID,
    commanderID: positive(leader.characterID),
    commanderName: String(leader.characterName || ""),
    fleetType: group.fleetType,
    haulerIDs: Array.isArray(group.haulerIDs) ? group.haulerIDs.slice() : [],
    name: `${ticker ? `[${ticker}] ` : ""}${leader.characterName}'s ${group.fleetType} fleet`,
    corporationID: group.corporationID,
    formedAtMs: Date.now(),
    workMissingSinceMs: 0,
    offlineSinceMs: 0,
  };
  // Mark it before anyone joins, so the engine does not break up a fleet
  // with no person in it the moment it forms.
  botFleets.set(fleetID, entry);
  fleet.playerBotOwned = true;
  // A commander flying an Orca or Porpoise opens its fleet hangar to the fleet.
  if (group.fleetType === "mining" && fleetHangarInfo(session.shipID, session.shipTypeID).capacity > 0) {
    try {
      new (require("../ship/shipService"))().Handle_ConfigureShip([{ FleetHangar_AllowFleetAccess: true }], session, null);
    } catch (error) {
      warn(`${leader.characterName} could not open its fleet hangar: ${error.message}`);
    }
  }
  const joined = [];
  entry.guardIDs = [];
  entry.guardTriedAtMs = Date.now();
  entry.guardFoundNone = entry.fleetType === "mining" && !recruits.some((recruit) => recruit.guard);
  for (const { bot, stop, guard } of recruits) {
    try {
      fleetRuntime.inviteCharacter(session, fleetID, positive(bot.characterID), null, null, null, { autoAccept: true });
      if (!fleet.members.has(positive(bot.characterID))) continue;
      joined.push(positive(bot.characterID));
      if (guard) entry.guardIDs.push(positive(bot.characterID));
      if (stop) deps.operations().stopOperation(bot.characterName);
    } catch (error) {
      warn(`${bot.characterName} could not join ${entry.name}: ${error.message}`);
    }
  }
  if (!joined.length) {
    disbandBotFleet(entry, "nobody joined");
    return null;
  }
  doctrines.set(entry.commanderID, {
    commanderID: entry.commanderID,
    fleetType: group.fleetType,
    fits: blankFits(),
    active: true,
    autonomous: true,
    botIDs: null,
    updatedAt: new Date().toISOString(),
  });
  for (const id of joined) {
    const state = memberState(id);
    state.refitAttempts = 0;
    state.lastStartAtMs = 0;
    enrolled.set(id, entry.commanderID);
  }
  deps.logger().info(`[PlayerBots] ${entry.name} formed with ${joined.length} pilot(s) in fleet ${fleetID}.`);
  return entry;
}

function disbandBotFleet(entry, reason) {
  botFleets.delete(entry.fleetID);
  const doctrine = doctrines.get(entry.commanderID);
  if (doctrine && doctrine.autonomous) doctrines.delete(entry.commanderID);
  const fleetRuntime = deps.fleetRuntime();
  const fleet = fleetRuntime.getFleetByID(entry.fleetID);
  if (fleet) {
    const members = memberIDs(fleet);
    try {
      const session = deps.space().getActorSession(getBot(entry.commanderID) || { characterID: entry.commanderID });
      fleetRuntime.disbandFleet(session, entry.fleetID);
    } catch (error) {
      warn(`could not disband ${entry.name}: ${error.message}`);
    }
    for (const id of members) {
      if (id !== entry.commanderID) wake(id);
    }
  }
  try { deps.logger().info(`[PlayerBots] ${entry.name} broke up: ${reason}.`); } catch { /* logging only */ }
}

// Recall all bots: every fleet the bots formed themselves breaks up.
function disbandAllBotFleets(reason = "recall") {
  const entries = [...botFleets.values()];
  for (const entry of entries) disbandBotFleet(entry, reason);
  return entries.length;
}

// Ends bot fleets whose commander stopped the job, went offline, lost its
// pilots or has flown long enough, then forms new ones.
function maintainBotFleets() {
  const now = Date.now();
  const fleetRuntime = deps.fleetRuntime();
  const operations = deps.operations();
  const guardBudget = { left: GUARD_SEARCHES_PER_PASS };
  guardPool = null;
  for (const entry of [...botFleets.values()]) {
    const fleet = fleetRuntime.getFleetByID(entry.fleetID);
    if (!fleet || !fleet.members || !fleet.members.has(entry.commanderID)) {
      botFleets.delete(entry.fleetID);
      if (doctrines.get(entry.commanderID)?.autonomous) doctrines.delete(entry.commanderID);
      continue;
    }
    if (memberIDs(fleet).length < 2) {
      disbandBotFleet(entry, "no pilots left");
      continue;
    }
    if (memberIDs(fleet).some((id) => !isBotID(id))) {
      // A person joined: it is a person's fleet from now on.
      botFleets.delete(entry.fleetID);
      fleet.playerBotOwned = false;
      if (doctrines.get(entry.commanderID)?.autonomous) doctrines.delete(entry.commanderID);
      continue;
    }
    try { ensureFleetGuard(entry, fleet, guardBudget); } catch (error) { warn(`guard check for ${entry.name} failed: ${error.message}`); }
    const work = operations.getOperation(entry.commanderID);
    const working = work && BOT_FLEET_COMMANDER_WORK[entry.fleetType]?.has(work.kind) && ["active", "holding"].includes(work.status);
    entry.workMissingSinceMs = working ? 0 : entry.workMissingSinceMs || now;
    const online = isConnected(entry.commanderID);
    entry.offlineSinceMs = online ? 0 : entry.offlineSinceMs || now;
    if (entry.workMissingSinceMs && now - entry.workMissingSinceMs > BOT_FLEET_IDLE_END_MS) {
      disbandBotFleet(entry, "the commander's job ended");
    } else if (entry.offlineSinceMs && now - entry.offlineSinceMs > BOT_FLEET_OFFLINE_END_MS) {
      disbandBotFleet(entry, "the commander went offline");
    } else if (now - entry.formedAtMs > BOT_FLEET_MAX_AGE_MS &&
        (!work || work.stage === "to-home" || work.stage === "unload" || entry.fleetType === "escort")) {
      disbandBotFleet(entry, "the fleet has flown for three hours");
    }
  }
  if (now - lastBotFleetFormAtMs >= BOT_FLEET_FORM_MS) {
    lastBotFleetFormAtMs = now;
    formBotFleets();
  }
}

// A bot commander about to undock, warp off or take the next gate waits a
// short while for its pilots: until they are docked with it, or undocked in
// its system. It does not wait twice for the same move; key tells moves of the
// same phase apart (the system a jump is taken from). A hauler waits longer
// for its escort to come in from nearby systems before it undocks.
const COMMANDER_WAIT_MS = Object.freeze({ undock: 2 * 60 * 1000, warp: 60 * 1000, jump: 60 * 1000 });
const ESCORT_WAIT_MS = Object.freeze({ undock: 5 * 60 * 1000, warp: 60 * 1000, jump: 90 * 1000 });
function commanderShouldWait(commanderID, phase, key = "") {
  const entry = botFleetForCommander(commanderID);
  const limits = entry && entry.fleetType === "escort" ? ESCORT_WAIT_MS : COMMANDER_WAIT_MS;
  if (!entry || !limits[phase]) return false;
  const fleet = deps.fleetRuntime().getFleetByID(entry.fleetID);
  if (!fleet) return false;
  const commander = readCharacter(positive(commanderID));
  const commanderStationID = positive(commander.stationID || commander.structureID);
  const commanderSystemID = positive(commander.solarSystemID);
  const operations = deps.operations();
  const pending = memberIDs(fleet).filter((id) => {
    if (id === positive(commanderID)) return false;
    const duty = operations.getOperation(id);
    if (!duty || duty.kind !== "fleet-duty" || !["active", "holding"].includes(duty.status) || duty.withdrawing) return false;
    const pilot = readCharacter(id);
    const pilotStationID = positive(pilot.stationID || pilot.structureID);
    return phase === "undock"
      ? !commanderStationID || pilotStationID !== commanderStationID
      : positive(pilot.solarSystemID) !== commanderSystemID || pilotStationID > 0;
  });
  const now = Date.now();
  if (!pending.length) {
    entry.waiting = null;
    return false;
  }
  const move = `${phase}:${key}`;
  if (!entry.waiting || entry.waiting.move !== move) entry.waiting = { phase, move, sinceMs: now };
  return now - entry.waiting.sinceMs <= limits[phase];
}

function leaveBotFleet(entry, characterID, reason) {
  try {
    const session = deps.space().getActorSession(getBot(entry.commanderID) || { characterID: entry.commanderID });
    deps.fleetRuntime().kickMember(session, entry.fleetID, positive(characterID));
  } catch (error) {
    warn(`could not release ${characterID} from ${entry.name}: ${error.message}`);
  }
  memberState(characterID).note = reason;
}

// ------------------------------------------------------------ reconcile tick

let timer = null;
let reconciling = false;

function ensureTimer() {
  if (timer) return;
  timer = setInterval(() => { if (require("./playerBotOverrideRuntime").isOn()) return; reconcile(); }, RECONCILE_MS);
  if (typeof timer.unref === "function") timer.unref();
  setImmediate(() => reconcile());
}

function stopTimer() {
  if (timer) clearInterval(timer);
  timer = null;
}

function reconcile() {
  if (reconciling) return;
  reconciling = true;
  let batchOps = null;
  try { batchOps = deps.operations(); } catch { batchOps = null; }
  if (batchOps && typeof batchOps.beginFlushBatch === "function") batchOps.beginFlushBatch();
  try {
    loadDoctrines();
    try {
      maintainBotFleets();
    } catch (error) {
      warn(`bot fleet upkeep failed: ${error.stack || error.message}`);
    }
    const next = new Map();
    let anyActive = false;
    for (const doctrine of doctrines.values()) {
      if (!doctrine.active) continue;
      anyActive = true;
      const fleet = fleetOfCommander(doctrine.commanderID);
      const selected = fleet ? selectedBots(doctrine, fleet) : [];
      if (savedFitCommanders.has(doctrine.commanderID)) {
        savedFitCommanders.set(doctrine.commanderID, new Set(selected));
      }
      for (const botID of selected) next.set(botID, doctrine.commanderID);
    }
    enrolled = next;
    for (const [botID, commanderID] of next) {
      try {
        reconcileBot(botID, getDoctrine(commanderID));
      } catch (error) {
        memberState(botID).note = `Could not start fleet duty: ${String(error.message).slice(0, 160)}`;
        warn(`char=${botID}: ${error.message}`);
      }
    }
    if (!anyActive && !botFleetSettings().enabled) stopTimer();
  } catch (error) {
    warn(`reconcile failed: ${error.stack || error.message}`);
  } finally {
    reconciling = false;
    if (batchOps) {
      try {
        if (typeof batchOps.endFlushBatchBackground === "function") batchOps.endFlushBatchBackground();
        else if (typeof batchOps.endFlushBatch === "function") batchOps.endFlushBatch();
      } catch (error) {
        warn(`reconcile flush failed: ${error && error.message || error}`);
      }
    }
  }
}

async function reconcileDurable() {
  let batchOps = null;
  try { batchOps = deps.operations(); } catch { batchOps = null; }
  if (batchOps && typeof batchOps.beginFlushBatch === "function") batchOps.beginFlushBatch();
  try {
    reconcile();
  } finally {
    if (batchOps) {
      if (typeof batchOps.endFlushBatchDurable === "function") await batchOps.endFlushBatchDurable();
      else if (typeof batchOps.endFlushBatch === "function") batchOps.endFlushBatch();
    }
  }
}

function refitFor(doctrine, bot, state, previous) {
  const operations = deps.operations();
  const fleetType = memberRole(doctrine, bot.characterID);
  const fittingID = positive(doctrine.fits[fleetType]);
  if (state.refitType !== `${fleetType}:${fittingID}`) {
    state.refitType = `${fleetType}:${fittingID}`;
    state.refitAttempts = 0;
    state.refitError = "";
  }
  state.refitForOperationID = String(previous.operationID || "");
  if (state.refitAttempts >= MAX_REFIT_ATTEMPTS) return null;
  state.refitAttempts += 1;
  let result;
  if (fittingID) {
    const character = readCharacter(doctrine.commanderID);
    const requester = {
      characterID: doctrine.commanderID,
      corporationID: positive(character.corporationID),
      allianceID: positive(character.allianceID),
    };
    result = operations.startSavedFitting(bot.characterName, fittingID, requester, (doctrine.fitSpend && doctrine.fitSpend[fleetType]) || null, {
      fleetDutyCommanderID: doctrine.commanderID,
    });
  } else {
    // The ore hauler buys the first fit of its ladder (Settings > Ship fits,
    // mining command: ore hauler), or reboards one it owns.
    const role = typeDef(fleetType).role;
    const rung = fleetType === "ore-hauling" ? oreHaulerRung(bot) : null;
    result = operations.startShipUpgrade(bot.characterName, role, {
      fleetDutyCommanderID: doctrine.commanderID,
      ...(rung ? { rung } : {}),
    });
  }
  if (result && result.success) {
    state.note = `Fetching a ${typeDef(fleetType).label.toLowerCase()} ship: ${String(result.message || "").slice(0, 160)}`;
    state.refitError = "";
    return result;
  }
  state.refitError = String(result && result.message || "The refit could not start.").slice(0, 200);
  return null;
}

function reconcileBot(botID, doctrine) {
  if (!doctrine || !doctrine.active) return;
  const operations = deps.operations();
  const bot = getBot(botID);
  if (!bot) return;
  const state = memberState(botID);
  if (bot.status === "paused" || bot.autonomyPaused === true) {
    state.note = "Paused on the dashboard; resume the pilot to join the fleet's work.";
    return;
  }
  const current = operations.getOperation(botID);
  const active = current && ["active", "holding"].includes(current.status);
  if (active && current.kind === "fleet-duty") {
    if (positive(current.commanderID) === doctrine.commanderID) state.note = "";
    // A pilot that was offline when it joined has its next step parked until
    // its next login; once it is online, bring that step forward.
    const lastStepAtMs = Date.parse(current.updatedAt || "") || 0;
    if (Date.now() - lastStepAtMs > STALE_STEP_MS && Date.now() - (state.wokeAtMs || 0) > STALE_STEP_MS) {
      state.wokeAtMs = Date.now();
      wake(botID);
    }
    return;
  }
  const role = memberRole(doctrine, botID);
  if (active && ["fit", "upgrade"].includes(current.kind) && positive(current.fleetDutyCommanderID) === doctrine.commanderID) {
    state.note = `Fetching a ${typeDef(role).label.toLowerCase()} ship (${current.stage}).`;
    return;
  }
  if (current && (current.pending || current.loadSheddingPaused === true)) {
    state.note = `Settling ${current.kind} before joining the fleet.`;
    return;
  }
  if (active) {
    if (PREEMPTIBLE_KINDS.has(current.kind)) {
      const stopped = operations.stopOperation(bot.characterName);
      state.note = stopped && stopped.success ? `Stopping ${current.kind} to join the fleet.` : `Could not stop ${current.kind}: ${stopped && stopped.message || "unknown"}`;
    } else {
      state.note = `Finishing its own ${current.kind} work (${current.stage}) first. "Call in busy bots" brings it now.`;
    }
    return;
  }
  const now = Date.now();
  if (now - state.lastStartAtMs < RESTART_BACKOFF_MS) return;
  state.lastStartAtMs = now;

  let fitWaived = "";
  if (doctrine.autonomous && current && current.kind === "fleet-duty" && current.status === "completed" &&
      current.refitNeeded && positive(current.commanderID) === doctrine.commanderID) {
    // In a bot fleet a pilot without the right ship simply leaves it.
    const entry = botFleetForCommander(doctrine.commanderID);
    if (entry) leaveBotFleet(entry, botID, "Left the bot fleet: no ship for the job.");
    return;
  }
  if (current && current.kind === "fleet-duty" && current.status === "completed" && current.refitNeeded &&
      positive(current.commanderID) === doctrine.commanderID &&
      state.refitForOperationID !== String(current.operationID || "")) {
    if (refitFor(doctrine, bot, state, current)) return;
    fitWaived = role;
    state.note = `No ${typeDef(role).label.toLowerCase()} ship: ${state.refitError || "the refit did not work"} It follows the FC without working.`;
  }
  const started = operations.startFleetDuty(bot.characterName, doctrine.commanderID, {
    fleetType: role,
    fitWaivedForType: fitWaived || (state.refitAttempts >= MAX_REFIT_ATTEMPTS ? role : ""),
  });
  if (!started.success) state.note = String(started.message || "Could not start fleet duty.").slice(0, 200);
}

// ------------------------------------------------------- in-space helpers

function controlledDrones(scene, shipID) {
  const entities = scene && scene.dynamicEntities instanceof Map ? scene.dynamicEntities.values() : [];
  return [...entities].filter((entity) => entity && entity.kind === "drone" && Number(entity.controllerID) === Number(shipID));
}

function droneGroup(entity) {
  return positive(typeInfo(entity && entity.typeID)?.groupID);
}

function fightersInSpace(scene, shipID) {
  try {
    return require("../fighter/fighterRuntime").buildFightersInSpaceRowsForShip(scene, shipID)
      .map((row) => ({ tubeFlagID: positive(row[0]), itemID: positive(row[1]) }))
      .filter((row) => row.itemID);
  } catch {
    return [];
  }
}

// Calls every drone and fighter back. Returns true while any are still out.
function recallEverything(operation, attached, kit) {
  const pilotID = positive(operation && operation.characterID) || positive(attached && attached.session && attached.session.characterID);
  if (pilotID) { try { fitDoctrines()?.disengageCombat({ characterID: pilotID }, attached); } catch {} }
  const { scene, entity, session } = attached;
  const drones = controlledDrones(scene, entity.itemID);
  const fighters = fightersInSpace(scene, entity.itemID);
  if (!drones.length && !fighters.length) {
    if (operation.recallStartedAtMs) {
      delete operation.recallStartedAtMs;
      kit.save(operation);
    }
    return false;
  }
  if (!operation.recallStartedAtMs) {
    operation.recallStartedAtMs = Date.now();
    kit.save(operation);
  }
  if (Date.now() - operation.recallStartedAtMs > DRONE_RECALL_WAIT_MS) {
    kit.record(operation, `Left ${drones.length} drone(s) and ${fighters.length} fighter squadron(s) behind to keep up with the FC.`);
    delete operation.recallStartedAtMs;
    kit.save(operation);
    return false;
  }
  try {
    const returning = drones.filter((drone) => String(drone.activityState || drone.state || "").toLowerCase() !== "returning");
    if (returning.length) deps.droneRuntime().commandReturnBay(session, drones.map((drone) => Number(drone.itemID)));
  } catch { /* the next step asks again */ }
  try {
    if (fighters.length) require("../fighter/fighterRuntime").recallFightersToTubes(session, fighters.map((row) => row.itemID));
  } catch { /* the next step asks again */ }
  return true;
}

function stopLasers(bot) {
  try { deps.space().stopMining(bot); } catch { /* docked or already stopped */ }
}

// Puts ore (or, for haulers, any cargo) into the FC's fleet hangar. Both
// ships must be docked in the same station or within reach in space.
function deliverToCommander(bot, commander, cargoFilter) {
  const inventory = deps.inventory();
  const hangar = fleetHangarInfo(commander.shipID, commander.shipTypeID);
  if (!hangar.capacity) return { moved: 0, reason: "no-hangar" };
  if (!hangar.fleetAccess) return { moved: 0, reason: "no-access" };
  const session = deps.space().getActorSession(bot);
  const botShipID = positive(session.shipID);
  let free = hangar.free;
  let moved = 0;
  let error = "";
  for (const item of inventory.listCargo(bot).filter(cargoFilter)) {
    const volume = inventory.getUnitVolume(item);
    const units = inventory.unitsOf(item);
    const quantity = volume > 0 ? Math.min(units, Math.floor((free + 1e-9) / volume)) : units;
    if (quantity <= 0) break;
    try {
      withBoundShip(session, commander.shipID, (broker) =>
        broker.Handle_Add([Number(item.itemID), botShipID], session, { flag: FLEET_HANGAR_FLAG, qty: quantity }));
      moved += quantity;
      free -= quantity * volume;
    } catch (cause) {
      error = String(cause && cause.message || cause).slice(0, 160);
      break;
    }
  }
  return { moved, reason: moved ? "" : error || "full", error };
}

let invBroker = null;
function withBoundShip(session, shipID, action) {
  if (!invBroker) invBroker = new (require("../inventory/invBrokerService"))();
  const previous = session.currentBoundObjectID;
  let boundID = null;
  try {
    const bound = invBroker.Handle_GetInventoryFromId([positive(shipID)], session, null);
    boundID = bound && bound.value && Array.isArray(bound.value.value) ? bound.value.value[0] : null;
    if (!boundID) throw new Error("FLEET_HANGAR_BIND_FAILED");
    session.currentBoundObjectID = boundID;
    return action(invBroker);
  } finally {
    session.currentBoundObjectID = previous;
    if (boundID && typeof invBroker._unbindInventoryObject === "function") {
      try { invBroker._unbindInventoryObject(boundID, session); } catch {}
    }
  }
}

function isOre(item) {
  return positive(typeInfo(item && item.typeID)?.categoryID) === ASTEROID_CATEGORY;
}

function visibleEntities(attached) {
  const { scene, session } = attached;
  try {
    return typeof scene.getVisibleEntitiesForSession === "function" ? scene.getVisibleEntitiesForSession(session) || [] : [];
  } catch {
    return [];
  }
}

function distanceBetween(left, right) {
  if (!left || !right || !left.position || !right.position) return Infinity;
  const dx = Number(left.position.x) - Number(right.position.x);
  const dy = Number(left.position.y) - Number(right.position.y);
  const dz = Number(left.position.z) - Number(right.position.z);
  const centre = Math.hypot(dx, dy, dz);
  return Number.isFinite(centre)
    ? Math.max(0, centre - Math.max(0, Number(left.radius) || 0) - Math.max(0, Number(right.radius) || 0))
    : Infinity;
}

function isAlive(entity) {
  return Boolean(entity) && entity.destructionState !== "destroying" && entity.destroying !== true && entity.destroyed !== true;
}

function keepNear(bot, attached, targetID, range) {
  const { entity } = attached;
  if (positive(entity.followTargetID) === positive(targetID) && Math.abs((Number(entity.followRange) || 0) - range) < 1) return;
  deps.space().approach(bot, targetID, range);
}

// ------------------------------------------------------------- the duty

function describe(type) {
  return typeDef(type) ? typeDef(type).label.toLowerCase() : "fleet";
}

// Records what the pilot is doing. Within one stage the note is refreshed at
// most every 30 seconds, so a busy grid does not write every few seconds.
const STAGE_NOTE_MS = 30_000;
function saveFleetKit(kit, operation) {
  return typeof kit.saveDurable === "function" ? kit.saveDurable(operation) : kit.save(operation);
}

function finishFleetKit(kit, operation, message) {
  return typeof kit.finishDurable === "function"
    ? kit.finishDurable(operation, message)
    : kit.finish(operation, message);
}

async function setStageDurable(operation, stage, message, kit) {
  if (operation.stage === stage && operation.lastAction === message) return;
  const now = Date.now();
  if (operation.stage === stage && now - (Number(operation.stageNotedAtMs) || 0) < STAGE_NOTE_MS) return;
  operation.stage = stage;
  operation.stageNotedAtMs = now;
  kit.record(operation, message);
  await saveFleetKit(kit, operation);
}

async function runRecallEverything(operation, attached, kit) {
  if (typeof kit.saveDurable !== "function") {
    return recallEverything(operation, attached, kit);
  }
  let dirty = false;
  const proxyKit = {
    ...kit,
    save() {
      dirty = true;
    },
  };
  const stillOut = recallEverything(operation, attached, proxyKit);
  if (dirty) await kit.saveDurable(operation);
  return stillOut;
}

function setStage(operation, stage, message, kit) {
  if (operation.stage === stage && operation.lastAction === message) return;
  const now = Date.now();
  if (operation.stage === stage && now - (Number(operation.stageNotedAtMs) || 0) < STAGE_NOTE_MS) return;
  operation.stage = stage;
  operation.stageNotedAtMs = now;
  kit.record(operation, message);
  kit.save(operation);
}

async function windDown(operation, bot, reason, kit) {
  let attached = null;
  try { if (deps.space().getSpaceState(bot).inSpace) attached = deps.space().getActorSpace(bot); } catch { attached = null; }
  if (attached) {
    stopLasers(bot);
    if (await runRecallEverything(operation, attached, kit)) {
      await setStageDurable(operation, "leaving", `${reason} Recalling drones first.`, kit);
      return { delayMs: STEP_MS };
    }
  }
  if (operation.routeTaskID && kit.clearRouteTask) kit.clearRouteTask(operation);
  return await finishFleetKit(kit, operation, `${reason} Fleet duty ended; normal work resumes.`);
}

async function advanceFleetDuty(operation, bot, kit) {
  const commanderID = positive(operation.commanderID);
  const doctrine = getDoctrine(commanderID);
  if (operation.stopRequested === true) return await windDown(operation, bot, operation.stopReason || "The FC stood the fleet down.", kit);
  if (!doctrine || !doctrine.active) return await windDown(operation, bot, "The FC stood the fleet down.", kit);
  const fleet = fleetOfCommander(commanderID);
  const botFleet = deps.fleetRuntime().getMemberFleetForCharacter(positive(bot.characterID));
  if (!fleet || !botFleet || Number(fleet.fleetID) !== Number(botFleet.fleetID)) {
    return await windDown(operation, bot, "The pilot is no longer in the FC's fleet.", kit);
  }
  if (doctrine.botIDs && !doctrine.botIDs.includes(positive(bot.characterID))) {
    return await windDown(operation, bot, "The FC took this pilot off fleet duty.", kit);
  }
  operation.fleetID = Number(fleet.fleetID);
  const commander = readCommander(commanderID);
  if (!commander.online) {
    operation.commanderOfflineSinceMs ||= Date.now();
    if (Date.now() - operation.commanderOfflineSinceMs > FC_OFFLINE_GIVE_UP_MS) {
      return await windDown(operation, bot, "The FC has been offline for 15 minutes.", kit);
    }
    await setStageDurable(operation, "waiting", "Waiting for the FC to come back online.", kit);
    return { delayMs: FC_OFFLINE_MS };
  }
  if (operation.commanderOfflineSinceMs) {
    delete operation.commanderOfflineSinceMs;
    await saveFleetKit(kit, operation);
  }

  // Reading a pilot's space state attaches its ship to the scene it is in.
  // In the middle of a gate jump that would pull it back into the old
  // system, so a pilot already on a route to the FC is left to the route.
  const character = readCharacter(bot.characterID);
  const botSession = deps.space().getActorSession(bot);
  const botSystemID = positive(character.solarSystemID || botSession && (botSession.solarsystemid2 || botSession.solarsystemid));
  const onRoute = botSystemID !== commander.systemID && Boolean(operation.routeTaskID) &&
    positive(operation.routeDestinationSystemID) === commander.systemID;
  let stateCache = null;
  const spaceState = () => (stateCache ||= deps.space().getSpaceState(bot));

  // 1. The right ship (a mining fleet's guard flies a combat fit).
  const fleetType = memberRole(doctrine, bot.characterID);
  if (operation.fleetType !== fleetType) {
    operation.fleetType = fleetType;
    operation.fitCheckedAtMs = 0;
  }
  const fittingID = positive(doctrine.fits[fleetType]);
  if (!onRoute && operation.fitWaivedForType !== fleetType &&
      (!operation.fitCheckedAtMs || Date.now() - operation.fitCheckedAtMs > FIT_CHECK_MS)) {
    const fit = shipFitsJob(bot, fleetType, fittingID);
    operation.fitCheckedAtMs = Date.now();
    operation.fitNote = fit.reason;
    if (!fit.ok) {
      if (spaceState().inSpace && !spaceState().busy) {
        const attached = deps.space().getActorSpace(bot);
        stopLasers(bot);
        if (await runRecallEverything(operation, attached, kit)) return { delayMs: STEP_MS };
      }
      operation.refitNeeded = { fleetType, fittingID };
      return await finishFleetKit(kit, operation, `${fit.reason} Fetching a ${describe(fleetType)} ship${fittingID ? ` (saved fitting ${fittingID})` : ""}, then rejoining the FC.`);
    }
    memberState(bot.characterID).refitAttempts = 0;
    await saveFleetKit(kit, operation);
  }

  // 2. Same system as the FC.
  if (botSystemID !== commander.systemID) {
    // Before setting off: lasers off and drones home. Never mid-route.
    if (!onRoute && spaceState().inSpace && !spaceState().busy) {
      const attached = deps.space().getActorSpace(bot);
      stopLasers(bot);
      if (await runRecallEverything(operation, attached, kit)) return { delayMs: STEP_MS };
    }
    if (positive(operation.routeDestinationSystemID) !== commander.systemID) {
      if (operation.routeTaskID && kit.clearRouteTask) kit.clearRouteTask(operation);
      operation.routeTaskID = null;
      operation.routeDestinationSystemID = commander.systemID;
    }
    await setStageDurable(operation, "travel", `Travelling to the FC in system ${commander.systemID}.`, kit);
    const step = await kit.travelToSystem(operation, bot, commander.systemID);
    return step || { delayMs: STEP_MS };
  }
  if (operation.routeTaskID || positive(operation.routeDestinationSystemID)) {
    if (operation.routeTaskID && kit.clearRouteTask) kit.clearRouteTask(operation);
    operation.routeTaskID = null;
    operation.routeDestinationSystemID = 0;
    await saveFleetKit(kit, operation);
  }
  const state = spaceState();

  // 3. Dock and undock with the FC.
  const dockedStationID = positive(character.stationID || character.structureID);
  // The ore hauler unloads at home, then goes back to the FC.
  if (operation.haulingHome) {
    const home = positive(operation.haulHomeStationID) || (operation.haulHomeStationID = oreHaulerHome(commanderID, bot));
    if (dockedStationID && dockedStationID === home) {
      let units = 0;
      try { units = Object.values(deps.inventory().unloadCargo(bot).unloaded || {}).reduce((total, value) => total + (Number(value) || 0), 0); } catch (error) { warn(`char=${bot.characterID} could not unload ore: ${error.message}`); }
      operation.haulingHome = false;
      operation.haulHomeStationID = 0;
      operation.oreHauled = (Number(operation.oreHauled) || 0) + units;
      kit.record(operation, `Unloaded ${units.toLocaleString("en-US")} unit(s) of the fleet's ore at home; going back to the FC.`);
      await saveFleetKit(kit, operation);
      return { delayMs: 1_000 };
    }
    if (home) {
      if (spaceState().inSpace && !spaceState().busy) {
        const attachedNow = deps.space().getActorSpace(bot);
        if (await runRecallEverything(operation, attachedNow, kit)) return { delayMs: WARP_WAIT_MS };
      }
      await setStageDurable(operation, "hauling-home", `Taking the fleet's ore home to ${home}.`, kit);
      const step = await kit.travelToStation(operation, bot, home);
      return step || { delayMs: WARP_WAIT_MS };
    }
    operation.haulingHome = false;
  }
  if (dockedStationID && operation.withdrawing) {
    await finishWithdrawal(operation, bot, kit);
    return { delayMs: 1_000 };
  }
  if (commander.stationID) {
    if (dockedStationID === commander.stationID) {
      delete operation.recallStartedAtMs;
      // A combat pilot docked with its FC checks its ammunition before the fleet undocks.
      if ((fleetType === "escort" || fleetType === "combat") && Date.now() - Number(operation.rearmCheckedAtMs || 0) > 10 * 60_000) {
        operation.rearmCheckedAtMs = Date.now();
        await saveFleetKit(kit, operation);
        try {
          const rearmed = await require("./playerBotRearmRuntime").rearm(bot);
          if (rearmed.needed) kit.record(operation, rearmed.message);
        } catch (_) { /* undocks with what it has */ }
      }
      const paper = await paperShare(operation, bot, commanderID, fleetType, kit);
      if (paper) return paper;
      await handOverWhileDocked(operation, bot, commander, kit);
      await setStageDurable(operation, "docked", "Docked with the FC; undocks when the FC does.", kit);
      return { delayMs: DOCKED_WATCH_MS };
    }
    if (operation.paperShare) await settlePaperShare(operation, bot, kit, true);
    if (state.inSpace) {
      const attached = deps.space().getActorSpace(bot);
      stopLasers(bot);
      if (await runRecallEverything(operation, attached, kit)) return { delayMs: WARP_WAIT_MS };
      if (state.busy) return { delayMs: WARP_WAIT_MS };
    }
    await setStageDurable(operation, "to-station", `Docking at ${commander.stationID}, where the FC is.`, kit);
    const step = await kit.travelToStation(operation, bot, commander.stationID);
    return step || { delayMs: WARP_WAIT_MS };
  }
  if (!state.inSpace) {
    const undocked = deps.space().undock(bot, { allowOverCapacityDeparture: true });
    if (!undocked.success) {
      await setStageDurable(operation, "undocking", `Waiting to undock: ${String(undocked.message || "the station is busy").slice(0, 160)}`, kit);
      return { delayMs: undocked.capacityQueued ? STEP_MS : 15_000 };
    }
    await setStageDurable(operation, "undocking", "Undocked with the FC.", kit);
    return { delayMs: WARP_WAIT_MS };
  }
  if (state.busy) return { delayMs: WARP_WAIT_MS };

  const attached = deps.space().getActorSpace(bot);
  // A pilot about to lose its ship docks and repairs, then rejoins the FC.
  if (!operation.withdrawing && inDanger(state) && !(Number(operation.flyDamagedUntilMs) > Date.now())) {
    operation.withdrawing = true;
    operation.withdrawStationID = 0;
    kit.record(operation, `Badly damaged (shield ${Math.round(state.shield * 100)}%, armor ${Math.round((1 - state.armorDamage) * 100)}%, hull ${Math.round((1 - state.hullDamage) * 100)}%); withdrawing to repair.`);
    await saveFleetKit(kit, operation);
  }
  if (operation.withdrawing) return await withdraw(operation, bot, attached, kit);

  // 4. Follow the FC in warp.
  const fcEntity = attached.scene.getEntityByID(commander.shipID);
  if (!fcEntity) return { delayMs: WARP_WAIT_MS };
  if (fcEntity.mode === "WARP" || fcEntity.pendingWarp) {
    stopLasers(bot);
    await runRecallEverything(operation, attached, kit);
    await setStageDurable(operation, "warping", "The FC is in warp; recalling drones to follow.", kit);
    return { delayMs: WARP_WAIT_MS };
  }
  const distance = state.distanceTo(commander.shipID);
  if (!Number.isFinite(distance)) return { delayMs: WARP_WAIT_MS };
  if (distance > WARP_RANGE_METERS) {
    stopLasers(bot);
    if (await runRecallEverything(operation, attached, kit)) {
      await setStageDurable(operation, "warping", "Recalling drones to warp to the FC.", kit);
      return { delayMs: WARP_WAIT_MS };
    }
    const warp = deps.space().warp(bot, commander.shipID);
    if (!warp.success) {
      await setStageDurable(operation, "warping", `Cannot warp to the FC yet: ${String(warp.message || "warp refused").slice(0, 160)}`, kit);
      return { delayMs: warp.blocked ? 30_000 : STEP_MS };
    }
    await setStageDurable(operation, "warping", `Warping to the FC (${Math.round(distance / 1000).toLocaleString("en-US")} km).`, kit);
    return { delayMs: WARP_WAIT_MS };
  }

  // 5. Work the grid.
  const context = { operation, bot, kit, attached, state, commander, fcEntity, distance, fleet };
  if (operation.fitWaivedForType === fleetType) {
    keepNear(bot, attached, commander.shipID, FOLLOW_RANGE[fleetType]);
    await setStageDurable(operation, "following", `Following the FC without a ${describe(fleetType)} ship.`, kit);
    return { delayMs: STEP_MS };
  }
  if (fleetType === "mining") return await workMining(context);
  if (fleetType === "hauling") return await workHauling(context);
  if (fleetType === "ore-hauling") return await workOreHauling(context);
  return await workCombat(context, fleetType === "escort");
}

// Losing the ship helps nobody: a pilot this badly hurt docks, repairs and
// then rejoins the FC.
function inDanger(state) {
  if (!state || !state.inSpace || state.isCapsule) return false;
  const shield = Number.isFinite(Number(state.shield)) ? Number(state.shield) : 1;
  const armorDamage = Number(state.armorDamage) || 0;
  const hullDamage = Number(state.hullDamage) || 0;
  return hullDamage > 0.2 || armorDamage > 0.6 || (shield < 0.15 && armorDamage > 0.25);
}

function nearestStation(bot) {
  try {
    const found = deps.combatRuntime().findNearestRepairStation(bot, 5, { excludeJita: true });
    if (found && found.success && positive(found.stationID)) return positive(found.stationID);
  } catch { /* local stations below */ }
  const character = readCharacter(bot.characterID);
  const world = deps.worldData();
  const stations = typeof world.getStationsForSystem === "function" ? world.getStationsForSystem(positive(character.solarSystemID)) || [] : [];
  return positive(stations[0] && (stations[0].stationID || stations[0].itemID));
}

async function withdraw(operation, bot, attached, kit) {
  stopLasers(bot);
  if (attached && await runRecallEverything(operation, attached, kit)) {
    const shipID = positive(attached.entity.itemID);
    const out = controlledDrones(attached.scene, shipID).length + fightersInSpace(attached.scene, shipID).length;
    // Drones are worth less than the ship: wait a little, not the full recall time.
    if (out && Date.now() - (Number(operation.recallStartedAtMs) || Date.now()) < 8_000) return { delayMs: WARP_WAIT_MS };
  }
  if (!positive(operation.withdrawStationID)) {
    operation.withdrawStationID = nearestStation(bot);
    await saveFleetKit(kit, operation);
  }
  if (!positive(operation.withdrawStationID)) {
    await setStageDurable(operation, "withdrawing", "Badly damaged and no station is in reach; staying with the FC.", kit);
    operation.withdrawing = false;
    await saveFleetKit(kit, operation);
    return { delayMs: STEP_MS };
  }
  await setStageDurable(operation, "withdrawing", `Badly damaged; docking at ${operation.withdrawStationID} to repair.`, kit);
  const step = await kit.travelToStation(operation, bot, operation.withdrawStationID);
  if (step) return step;
  await finishWithdrawal(operation, bot, kit);
  return { delayMs: STEP_MS };
}

// Docked after withdrawing: repair, then rejoin. A ship that could not be
// repaired flies on damaged for ten minutes rather than bouncing in and out.
async function finishWithdrawal(operation, bot, kit) {
  const repaired = await repairDocked(bot);
  operation.withdrawing = false;
  operation.withdrawStationID = 0;
  if (!repaired.repaired) operation.flyDamagedUntilMs = Date.now() + 10 * 60 * 1000;
  else delete operation.flyDamagedUntilMs;
  kit.record(operation, repaired.message);
  // Empty guns and an empty hold: take on ammunition before going back.
  try {
    const rearmed = await require("./playerBotRearmRuntime").rearm(bot);
    if (rearmed.needed) kit.record(operation, rearmed.message);
  } catch (_) { /* rejoins with what it has */ }
  await saveFleetKit(kit, operation);
}

async function repairDocked(bot) {
  try {
    const session = deps.space().getActorSession(bot);
    const shipID = positive(session.shipID);
    const quote = require("../station/repairRuntime").buildRepairQuotesForSelection(session, [shipID]);
    if (!quote || !quote.success || !quote.data) return { repaired: false, message: "Docked; the station could not price repairs. Rejoining the FC." };
    const rows = quote.data.groupedQuotes.get(shipID) || [];
    const amount = Math.round(rows.reduce((total, row) =>
      total + Math.ceil(Number(row.damage) || 0) * (Number(row.costToRepairOneUnitOfDamage) || 0), 0) * 100) / 100;
    if (!(amount > 0)) return { repaired: false, message: "Docked; nothing to repair. Rejoining the FC." };
    const balance = Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
    if (amount > balance) return { repaired: false, message: `Repairs cost ${amount.toFixed(0)} ISK, more than the pilot has. Rejoining the FC damaged.` };
    await new (require("../station/repairService"))().Handle_RepairItems([[shipID], amount], session);
    return { repaired: true, message: `Repaired for ${amount.toFixed(0)} ISK. Rejoining the FC.` };
  } catch (error) {
    return { repaired: false, message: `Repair failed (${String(error && error.message || error).slice(0, 120)}). Rejoining the FC.` };
  }
}

// Cargo a miner or hauler hands over while docked with the FC.
// ------------------------------------------------------------ paper share
//
// A pilot docked with its FC while the FC's trip is simulated (no player
// near) works the same trip on paper: a mining pilot fills its own hold at
// its own lasers' rate, a combat pilot earns the FC's per-pilot bounty, for
// the time it overlaps the FC's trip. It ends with the FC's trip, or early
// (with its share so far) when a player comes near or the pilot leaves.
function fcPaperTrip(commanderID, fleetType) {
  const ops = deps.operations();
  const work = typeof ops.peekOperation === "function" ? ops.peekOperation(positive(commanderID)) : ops.getOperation(positive(commanderID));
  if (!work || !["active", "holding"].includes(work.status) || !work.simTrip) return null;
  if (fleetType === "mining" && work.kind === "mine" && work.stage === "sim-mining") return { work, sim: work.simTrip, kind: "mining" };
  if ((fleetType === "combat" || fleetType === "escort") && work.kind === "combat" && work.stage === "sim-patrol") return { work, sim: work.simTrip, kind: "combat" };
  return null;
}

async function paperShare(operation, bot, commanderID, fleetType, kit) {
  const now = Date.now();
  const share = operation.paperShare;
  const character = readCharacter(bot.characterID);
  const seenHere = !unseenSystem(character.solarSystemID);
  if (share) {
    if (now < Number(share.endsAt) && !seenHere && fcPaperTrip(commanderID, fleetType)) {
      return { delayMs: Math.min(Number(share.endsAt) - now, 60_000) };
    }
    await settlePaperShare(operation, bot, kit, false);
    return null;
  }
  if (seenHere || !envFlag("EVEJS_PLAYER_BOTS_FLEETS_ON_PAPER")) return null;
  const trip = fcPaperTrip(commanderID, fleetType);
  if (!trip || !(Number(trip.sim.endsAt) - now > 30_000)) return null;
  const endsAt = Number(trip.sim.endsAt);
  const shipID = positive(character.shipID);
  if (!shipID) return null;
  if (trip.kind === "mining") {
    const fidelity = require("./playerBotFidelityRuntime");
    const operations = deps.operations();
    const lasers = typeof operations.getMiningModules === "function" ? operations.getMiningModules(bot) : [];
    if (!lasers.length) return null;
    const plan = fidelity.planMiningTrip({
      ores: fidelity.oreCandidates(positive(character.solarSystemID)),
      capacityM3: deps.inventory().getCargoCapacity(bot).free,
      rawRateM3s: fidelity.estimateMiningRate(lasers),
      maxTripMs: endsAt - now,
    });
    if (!plan) return null;
    operation.paperShare = { kind: "mining", startedAt: now, endsAt: Math.min(endsAt, now + plan.durationMs), ore: plan.ore, shipID };
    await setStageDurable(operation, "paper-mining", `Mining with the FC on paper (no player near): about ${Math.round(plan.m3)} m³.`, kit);
  } else {
    const spanMs = Math.max(1, Number(trip.sim.endsAt) - Number(trip.sim.startedAt));
    const isk = Math.floor(Number(trip.sim.isk || 0) * ((endsAt - now) / spanMs));
    operation.paperShare = { kind: "combat", startedAt: now, endsAt, isk, shipID };
    await setStageDurable(operation, "paper-patrol", `Patrolling with the FC on paper (no player near): about ${isk.toLocaleString("en-US")} ISK.`, kit);
  }
  return { delayMs: Math.min(Number(operation.paperShare.endsAt) - now, 60_000) };
}

// Pays out the share earned so far: ore into the hold (handed to the FC
// while docked), or bounty into the wallet.
async function settlePaperShare(operation, bot, kit, cutShort) {
  const share = operation.paperShare;
  delete operation.paperShare;
  if (!share) return;
  const now = Date.now();
  const span = Math.max(1, Number(share.endsAt) - Number(share.startedAt));
  const fraction = Math.min(1, Math.max(0, (now - Number(share.startedAt)) / span));
  const character = readCharacter(bot.characterID);
  if (positive(character.shipID) !== positive(share.shipID)) {
    kit.record(operation, "The paper share ended without a payout: the pilot changed ships.");
    await saveFleetKit(kit, operation);
    return;
  }
  if (share.kind === "mining") {
    const ore = require("./playerBotFidelityRuntime").portion(share.ore || {}, fraction);
    const grants = Object.entries(ore).map(([typeID, quantity]) => ({ itemType: Number(typeID), quantity }));
    if (grants.length) {
      const hasOreHold = (Number(deps.fitting().getTypeAttributeValue(Number(character.shipTypeID), "generalMiningHoldCapacity", "specialOreHoldCapacity")) || 0) > 0;
      const granted = deps.itemStore().grantItemsToCharacterLocation(bot.characterID, positive(share.shipID), hasOreHold ? 134 : deps.inventory().FLAG_CARGO, grants);
      kit.record(operation, granted && granted.success !== false
        ? `Paper mining with the FC returned ore ${JSON.stringify(ore)}${cutShort ? " (cut short)" : ""}.`
        : `Paper mining ore could not be delivered (${granted && granted.errorMsg || "unknown"}).`);
    }
  } else {
    const isk = Math.floor(Number(share.isk || 0) * fraction);
    if (isk > 0) {
      try {
        await require("./playerBotSimJobRuntime").pay(bot, isk, `Bounty prizes with the fleet (simulated, system ${positive(character.solarSystemID)})`,
          `playerbots.fleet-paper:${positive(bot.characterID)}:${share.startedAt}`);
        kit.record(operation, `Paper patrol with the FC earned ${isk.toLocaleString("en-US")} ISK${cutShort ? " (cut short)" : ""}.`);
      } catch (error) {
        kit.record(operation, `Paper patrol bounty could not be paid (${error.message}).`);
      }
    }
  }
  await saveFleetKit(kit, operation);
}

async function handOverWhileDocked(operation, bot, commander, kit) {
  // The ore hauler keeps what it carries in its own hangar here.
  if (operation.fleetType === "ore-hauling") {
    try {
      const unloaded = deps.inventory().unloadCargo(bot);
      const units = Object.values(unloaded && unloaded.unloaded || {}).reduce((total, value) => total + (Number(value) || 0), 0);
      if (units > 0) {
        kit.record(operation, `Unloaded ${units.toLocaleString("en-US")} unit(s) of the fleet's ore into its own hangar.`);
        await saveFleetKit(kit, operation);
      }
    } catch (error) { warn(`char=${bot.characterID} could not unload ore while docked: ${error.message}`); }
    return;
  }
  const filter = operation.fleetType === "hauling" ? () => true : operation.fleetType === "mining" ? isOre : null;
  if (!filter) return;
  if (!deps.inventory().listCargo(bot).some(filter)) return;
  const result = deliverToCommander(bot, commander, filter);
  if (result.moved) {
    kit.record(operation, `Put ${result.moved.toLocaleString("en-US")} unit(s) into the FC's fleet hangar.`);
    await saveFleetKit(kit, operation);
    return;
  }
  // No fleet hangar to fill: empty the hold into the pilot's own hangar here,
  // ready for the next trip.
  try {
    const unloaded = deps.inventory().unloadCargo(bot);
    const units = Object.values(unloaded && unloaded.unloaded || {}).reduce((total, value) => total + (Number(value) || 0), 0);
    if (units > 0) {
      if (operation.unloading) delete operation.unloading;
      kit.record(operation, `Unloaded ${units.toLocaleString("en-US")} unit(s) into its own hangar while docked with the FC.`);
      await saveFleetKit(kit, operation);
    }
  } catch (error) {
    warn(`char=${bot.characterID} could not unload while docked: ${error.message}`);
  }
}

// ------------------------------------------------------------ mining

async function workMining(context) {
  const { operation, bot, kit, attached, commander } = context;
  const inventory = deps.inventory();
  const cargo = inventory.getCargoCapacity(bot);
  const full = cargo.capacity > 0 && cargo.used >= cargo.capacity * UNLOAD_AT_FILL;
  if (full || operation.unloading) return await unloadOre(context, cargo);

  const { scene, entity, session } = attached;
  const operations = deps.operations();
  const lasers = typeof operations.getMiningModules === "function" ? operations.getMiningModules(bot) : [];
  let rockID = 0;
  if (lasers.length) {
    const isCurrent = () => {
      const latest = deps.operations().getOperation(bot.characterID);
      return Boolean(latest) && latest.operationID === operation.operationID && ["active", "holding"].includes(latest.status);
    };
    const result = await deps.space().mineNearestAsteroid(bot, lasers, 5_000, 0, { isCurrent });
    if (result && result.interrupted) return { delayMs: 1_000 };
    if (result && result.noOre) {
      keepNear(bot, attached, commander.shipID, FOLLOW_RANGE.mining);
      await setStageDurable(operation, "following", "No asteroids on this grid; staying with the FC.", kit);
      return { delayMs: STEP_MS };
    }
    rockID = positive(result && result.targetID) || activeLaserTarget(entity, lasers);
    if (result && result.success === false) {
      await setStageDurable(operation, "mining", `Mining is retrying: ${String(result.message || "").slice(0, 160)}`, kit);
      return { delayMs: STEP_MS };
    }
  }
  const miningDrones = droneStacks(bot, positive(entity.itemID), true);
  const outMiners = controlledDrones(scene, entity.itemID).filter((drone) => droneGroup(drone) === MINING_DRONE_GROUP);
  if (miningDrones.length || outMiners.length) {
    if (!rockID) rockID = nearestRock(attached);
    if (!rockID) {
      if (!lasers.length) {
        keepNear(bot, attached, commander.shipID, FOLLOW_RANGE.mining);
        await setStageDurable(operation, "following", "No asteroids on this grid; staying with the FC.", kit);
      }
      return { delayMs: STEP_MS };
    }
    if (!lasers.length) {
      const rock = scene.getEntityByID(rockID);
      if (distanceBetween(entity, rock) > 8_000) keepNear(bot, attached, rockID, 5_000);
    }
    let drones = outMiners;
    if (!drones.length || drones.length < MAX_LAUNCHED_DRONES && miningDrones.length) {
      launchDrones(session, miningDrones, MAX_LAUNCHED_DRONES - drones.length);
      drones = controlledDrones(scene, entity.itemID).filter((drone) => droneGroup(drone) === MINING_DRONE_GROUP);
    }
    const idle = drones.filter((drone) => positive(drone.targetID) !== rockID);
    if (idle.length) {
      try { deps.droneRuntime().commandMineRepeatedly(session, idle.map((drone) => Number(drone.itemID)), rockID); } catch { /* retried next step */ }
    }
  }
  await setStageDurable(operation, "mining", `Mining on the FC's grid; hold ${Math.round(cargo.used).toLocaleString("en-US")}/${Math.round(cargo.capacity).toLocaleString("en-US")} m³.`, kit);
  return { delayMs: STEP_MS };
}

function activeLaserTarget(entity, lasers) {
  const active = entity.activeModuleEffects instanceof Map ? entity.activeModuleEffects : new Map();
  for (const module of lasers) {
    const effect = active.get(Number(module.itemID));
    if (effect && positive(effect.targetID)) return positive(effect.targetID);
  }
  return 0;
}

function nearestRock(attached) {
  const { scene, entity } = attached;
  try {
    const entries = require("../mining/miningNpcOperations")
      .resolveAvailableMineableTargetEntries(scene, null, entity, { localGridOnly: true })
      .filter((entry) => entry && entry.state && entry.state.yieldKind === "ore" && Number(entry.state.remainingQuantity) > 0);
    let best = null;
    let bestDistance = Infinity;
    for (const entry of entries) {
      const distance = distanceBetween(entity, entry.entity);
      if (distance < bestDistance) {
        best = entry;
        bestDistance = distance;
      }
    }
    return best ? positive(best.entity.itemID) : 0;
  } catch {
    return 0;
  }
}

function launchDrones(session, stacks, limit) {
  const requests = [];
  let remaining = Math.max(0, limit);
  for (const stack of stacks) {
    if (remaining <= 0) break;
    const amount = Math.min(remaining, deps.inventory().unitsOf(stack));
    if (amount > 0) {
      requests.push([Number(stack.itemID), amount]);
      remaining -= amount;
    }
  }
  if (!requests.length) return;
  try { deps.droneRuntime().launchDronesForSession(session, requests); } catch { /* bandwidth or bay limits; retried next step */ }
}

// Full hold: the FC's fleet hangar first, a jet can next to the FC second.
async function unloadOre(context, cargo) {
  const { operation, bot, kit, attached, commander, distance } = context;
  if (!operation.unloading) {
    operation.unloading = true;
    await saveFleetKit(kit, operation);
  }
  stopLasers(bot);
  const ore = deps.inventory().listCargo(bot).filter(isOre);
  if (!ore.length) {
    delete operation.unloading;
    await saveFleetKit(kit, operation);
    return { delayMs: 1_000 };
  }
  if (distance > TRANSFER_RANGE_METERS) {
    keepNear(bot, attached, commander.shipID, 1_000);
    await setStageDurable(operation, "unloading", `Hold ${Math.round(cargo.used)}/${Math.round(cargo.capacity)} m³; flying to the FC to unload.`, kit);
    return { delayMs: STEP_MS };
  }
  // Ore compresses at the command ship first, when its compressors run.
  if (commander.isBot && commanderCompresses(commander.characterID || operation.commanderID)) {
    const compressed = compressAboard(bot, commander.shipID, [ORE_HOLD_FLAG, CARGO_FLAG]);
    if (compressed) kit.record(operation, `Compressed ${compressed} ore stack(s) at the FC.`);
  }
  const delivered = deliverToCommander(bot, commander, isOre);
  if (delivered.moved) {
    delete operation.unloading;
    kit.record(operation, `Unloaded ${delivered.moved.toLocaleString("en-US")} unit(s) of ore into the FC's fleet hangar.`);
    await saveFleetKit(kit, operation);
    return { delayMs: 1_000 };
  }
  if (commander.isBot) {
    // Bot fleets carry their ore home together when the commander docks.
    keepNear(bot, attached, commander.shipID, FOLLOW_RANGE.mining);
    await setStageDurable(operation, "unloading", "Hold full; staying with the commander until the fleet docks to unload.", kit);
    return { delayMs: STEP_MS * 2 };
  }
  const why = {
    "no-hangar": "the FC's ship has no fleet hangar",
    "no-access": "the FC's fleet hangar does not allow fleet access",
    full: "the FC's fleet hangar is full",
  }[delivered.reason] || `the fleet hangar refused it (${delivered.error || delivered.reason})`;
  let result;
  try {
    result = require("../ship/jettisonRuntime").jettisonItemsForSession(attached.session, ore.map((item) => Number(item.itemID)));
  } catch (error) {
    result = { success: false, errorMsg: error.message };
  }
  if (result && result.success) {
    delete operation.unloading;
    kit.record(operation, `Jettisoned the ore into a jet can by the FC because ${why}.`);
    await saveFleetKit(kit, operation);
    return { delayMs: 1_000 };
  }
  if (result && result.errorMsg === "JETTISON_COOLDOWN") {
    await setStageDurable(operation, "unloading", `Waiting to jettison (${why}).`, kit);
    return { delayMs: Math.min(30_000, Math.max(2_000, Number(result.retryAfterMs) || 5_000)) };
  }
  await setStageDurable(operation, "unloading", `Could not unload: ${why}; jettison failed (${String(result && result.errorMsg || "unknown").slice(0, 80)}).`, kit);
  return { delayMs: 15_000 };
}

// ------------------------------------------------------ mining command
//
// Luna, 2026-12-07: a mining command ship (Orca, Rorqual) runs its Mining
// Foreman Bursts, turns on its industrial core and ore compressors, compresses
// the ore its fleet puts in the fleet hangar, mines with drones and sends
// combat drones at rats that attack the fleet. Miners compress their holds
// before unloading. The fleet's ore hauler (a Miasmos) takes the ore out of
// the fleet hangar, compressed first, carries it home when its hold is full
// and comes back; a freighter in the fleet carries compressed ore only. The
// fleet stays until the belt or moon field is mined out.

const ORE_HOLD_FLAG = 134;
const CARGO_FLAG = 5;
const BURST = /Mining Foreman Burst/i;
const BURST_CHARGE = /Mining Foreman Burst Charges/i;
const INDUSTRIAL_CORE = /Industrial Core/i;
const COMPRESSOR = /Compressor/i;
const HEAVY_WATER = 16272;
const HAULER_GROUP = 28;
const FREIGHTER_GROUP = 513;
const MIN_FREIGHTER_CARGO = 100_000; // not the Bowhead, which carries ships

function oreHoldCapacity(typeID) {
  try { return Number(deps.fitting().getTypeAttributeValue(positive(typeID), "specialOreHoldCapacity", "generalMiningHoldCapacity")) || 0; } catch { return 0; }
}

// A Miasmos and its editions: a hauler with an ore hold.
function isOreHaulerHull(typeID) {
  const info = typeInfo(typeID);
  return positive(info && info.groupID) === HAULER_GROUP && oreHoldCapacity(typeID) > 0;
}

function isBulkFreighterHull(typeID) {
  const info = typeInfo(typeID);
  return positive(info && info.groupID) === FREIGHTER_GROUP && Number(info.capacity || 0) >= MIN_FREIGHTER_CARGO;
}

function isCompressed(item) {
  return /^Compressed /i.test(String(typeInfo(item && item.typeID)?.name || ""));
}

function fittedModules(characterID, shipID) {
  try { return deps.fitting().getFittedModuleItems(positive(characterID), positive(shipID)) || []; } catch { return []; }
}

function moduleActive(entity, item) {
  const active = entity && entity.activeModuleEffects instanceof Map ? entity.activeModuleEffects : null;
  const state = active && active.get(Number(item.itemID));
  return Boolean(state && !(Number(state.deactivatedAtMs) > 0));
}

function activateModule(session, item, targetID = null) {
  try {
    const record = require("../../space/runtime/moduleActivationEffectRecord").resolveDefaultActivationEffect(positive(item.typeID));
    new (require("../dogma/dogmaService"))().Handle_Activate([Number(item.itemID), String(record && record.name || ""), targetID, null], session);
    return true;
  } catch { return false; }
}

function nameOf(item) {
  return String(typeInfo(item && item.typeID)?.name || "");
}

// Each burst gets a charge, a different kind per burst where the hold has
// several, then runs.
function runBursts(bot, attached) {
  const session = attached.session;
  const shipID = positive(attached.entity.itemID);
  const bursts = fittedModules(bot.characterID, shipID).filter((item) => BURST.test(nameOf(item)));
  if (!bursts.length) return 0;
  const charges = listItemsAtLocation(deps.itemStore(), bot.characterID, shipID, CARGO_FLAG)
    .filter((item) => BURST_CHARGE.test(String(typeInfo(item.typeID)?.groupName || "")) || /Field Enhancement|Optimization|Preservation/.test(nameOf(item)));
  const used = new Set();
  let running = 0;
  for (const burst of bursts) {
    let loaded = null;
    try { loaded = deps.fitting().getLoadedChargeByFlag(positive(bot.characterID), shipID, burst.flagID); } catch { loaded = null; }
    if (loaded) used.add(positive(loaded.typeID));
    if (!loaded && charges.length) {
      const stack = charges.find((item) => !used.has(positive(item.typeID))) || charges[0];
      used.add(positive(stack.typeID));
      try { new (require("../dogma/dogmaService"))().Handle_LoadAmmo([shipID, [Number(burst.itemID)], [Number(stack.itemID)], shipID], session); } catch { /* next step */ }
      continue; // reloading takes a moment
    }
    if (!loaded) continue;
    if (moduleActive(attached.entity, burst) || activateModule(session, burst)) running += 1;
  }
  return running;
}

// The industrial core (with Heavy Water aboard) and then the compressors.
function runCompression(bot, attached) {
  const session = attached.session;
  const shipID = positive(attached.entity.itemID);
  const modules = fittedModules(bot.characterID, shipID);
  const core = modules.find((item) => INDUSTRIAL_CORE.test(nameOf(item)));
  const compressors = modules.filter((item) => COMPRESSOR.test(nameOf(item)));
  if (!core || !compressors.length) return false;
  if (!moduleActive(attached.entity, core)) {
    const fuel = listItemsAtLocation(deps.itemStore(), bot.characterID, shipID, CARGO_FLAG, HEAVY_WATER).length;
    if (!fuel) return false;
    activateModule(session, core);
    return false; // the compressors come on next step, with the core running
  }
  for (const compressor of compressors) if (!moduleActive(attached.entity, compressor)) activateModule(session, compressor);
  return compressors.some((compressor) => moduleActive(attached.entity, compressor));
}

// Compresses ore stacks this pilot owns aboard its ship (its holds, or the
// fleet hangar for a command ship) at a compressing ship in range.
function compressAboard(bot, facilityShipID, flags) {
  const session = deps.space().getActorSession(bot);
  const shipID = positive(session && session.shipID);
  if (!shipID || !positive(facilityShipID)) return 0;
  let service;
  try { service = new (require("../mining/inSpaceCompressionMgrService"))(); } catch { return 0; }
  let compressed = 0;
  for (const flagID of flags) {
    for (const item of listItemsAtLocation(deps.itemStore(), bot.characterID, shipID, flagID)) {
      if (!isOre(item) || isCompressed(item)) continue;
      try { if (service.Handle_CompressItemInSpace([Number(item.itemID), positive(facilityShipID)], session)) compressed += 1; } catch { /* not compressible here */ }
    }
  }
  return compressed;
}

// The command ship's fleet hangar holds compressing ships' fleets' ore.
function commanderCompresses(commanderID) {
  try {
    const attached = deps.space().getActorSpace(getBot(commanderID));
    if (!attached || !attached.entity) return false;
    return fittedModules(commanderID, attached.entity.itemID).some((item) => COMPRESSOR.test(nameOf(item)) && moduleActive(attached.entity, item));
  } catch { return false; }
}

function hasCompressor(characterID) {
  const character = readCharacter(characterID);
  return fittedModules(characterID, character.shipID).some((item) => COMPRESSOR.test(nameOf(item)));
}

// Asteroids with ore left on the grid, or null when it cannot tell.
function rocksLeft(attached) {
  try {
    return require("../mining/miningNpcOperations")
      .resolveAvailableMineableTargetEntries(attached.scene, null, attached.entity, { localGridOnly: true })
      .filter((entry) => entry && entry.state && entry.state.yieldKind === "ore" && Number(entry.state.remainingQuantity) > 0).length;
  } catch { return null; }
}

// One step of a command ship on its belt (called by the mining operation).
// Returns { rocks } (null when unknown) so the operation knows when the belt
// is mined out, and hangarFull when its fleet hangar is full and no hauler
// empties it.
function commandShipStep(bot) {
  const attached = deps.space().getActorSpace(bot);
  if (!attached || !attached.entity || !attached.scene) return { rocks: null };
  const shipID = positive(attached.entity.itemID);
  // Its tank (hardeners, boosters) by the tactical engine's rules.
  try {
    const tactics = require("./playerBotFitTactics");
    tactics.manageActiveDefense(attached.session, attached.entity, tactics.getShipCapabilities(positive(bot.characterID), shipID));
  } catch { /* next step */ }
  const bursts = runBursts(bot, attached);
  const compressing = runCompression(bot, attached);
  const compressed = compressing ? compressAboard(bot, shipID, [FLEET_HANGAR_FLAG, ORE_HOLD_FLAG, CARGO_FLAG]) : 0;
  // Defend the fleet: combat drones at whatever attacked a pilot of it.
  const fleet = fleetOfCommander(positive(bot.characterID));
  const policy = deps.combatPolicy();
  const threat = [recentThreat(bot.characterID), ...memberThreats(fleet)]
    .map((id) => attached.scene.getEntityByID(id)).find((entity) => isAlive(entity) && distanceBetween(attached.entity, entity) <= DRONE_CONTROL_RANGE_METERS * 2);
  const session = attached.session;
  const out = controlledDrones(attached.scene, shipID);
  let fighting = false;
  if (threat && (policy.isPirateNpc(threat) || (() => { const allowed = deps.combatRuntime().authorizeFleetAttackTarget(bot, threat, attached.scene); return allowed && allowed.success; })())) {
    const miners = out.filter((drone) => droneGroup(drone) === MINING_DRONE_GROUP);
    if (miners.length) { try { deps.droneRuntime().commandReturnBay(session, miners.map((drone) => Number(drone.itemID))); } catch { /* recalled later */ } }
    const fighters = out.filter((drone) => droneGroup(drone) !== MINING_DRONE_GROUP);
    if (fighters.length < MAX_LAUNCHED_DRONES) launchDrones(session, droneStacks(bot, shipID, false), MAX_LAUNCHED_DRONES - fighters.length - miners.length);
    const idle = controlledDrones(attached.scene, shipID).filter((drone) => droneGroup(drone) !== MINING_DRONE_GROUP && positive(drone.targetID) !== positive(threat.itemID));
    if (idle.length) { try { deps.space().lockTarget(bot, positive(threat.itemID)); deps.droneRuntime().commandEngage(session, idle.map((drone) => Number(drone.itemID)), positive(threat.itemID)); } catch { /* retried */ } }
    fighting = true;
  }
  // Mine with drones while nothing attacks.
  const rockID = nearestRock(attached);
  if (!fighting && rockID) {
    let miners = out.filter((drone) => droneGroup(drone) === MINING_DRONE_GROUP);
    const bay = droneStacks(bot, shipID, true);
    if (miners.length < MAX_LAUNCHED_DRONES && bay.length && out.length < MAX_LAUNCHED_DRONES) {
      launchDrones(session, bay, MAX_LAUNCHED_DRONES - out.length);
      miners = controlledDrones(attached.scene, shipID).filter((drone) => droneGroup(drone) === MINING_DRONE_GROUP);
    }
    const idle = miners.filter((drone) => positive(drone.targetID) !== rockID);
    if (idle.length) { try { deps.droneRuntime().commandMineRepeatedly(session, idle.map((drone) => Number(drone.itemID)), rockID); } catch { /* retried */ } }
  }
  const hangar = fleetHangarInfo(shipID, attached.entity.typeID);
  const entry = botFleetForCommander(positive(bot.characterID));
  const hangarFull = hangar.capacity > 0 && hangar.free < hangar.capacity * 0.05 && !((entry && entry.haulerIDs) || []).length;
  return { rocks: rocksLeft(attached), bursts, compressing, compressed, fighting, hangarFull };
}

// Leaving the belt: drones home, then bursts, compressors and the industrial
// core off. An active core holds the ship in place until its cycle ends, so
// the caller waits while this returns { ready: false }.
function standDownCommand(bot) {
  const attached = deps.space().getActorSpace(bot);
  if (!attached || !attached.entity || !attached.scene) return { ready: true };
  const shipID = positive(attached.entity.itemID);
  const out = controlledDrones(attached.scene, shipID);
  if (out.length) {
    try { deps.droneRuntime().commandReturnBay(attached.session, out.map((drone) => Number(drone.itemID))); } catch { /* retried */ }
  }
  let coreRunning = false;
  for (const item of fittedModules(bot.characterID, shipID)) {
    const name = nameOf(item);
    if (!(BURST.test(name) || COMPRESSOR.test(name) || INDUSTRIAL_CORE.test(name))) continue;
    const active = attached.entity.activeModuleEffects instanceof Map ? attached.entity.activeModuleEffects.get(Number(item.itemID)) : null;
    if (!active || Number(active.deactivatedAtMs) > 0) continue;
    if (INDUSTRIAL_CORE.test(name)) coreRunning = true;
    try { new (require("../dogma/dogmaService"))().Handle_Deactivate([Number(item.itemID), active.effectName], attached.session); } catch { /* ends with its cycle */ }
  }
  return { ready: !out.length && !coreRunning, drones: out.length, coreRunning };
}

// Docked at home: the command ship's fleet hangar goes into its hangar.
function unloadFleetHangar(bot) {
  const session = deps.space().getActorSession(bot);
  const character = readCharacter(bot.characterID);
  const stationID = positive(character.stationID);
  const shipID = positive(session && session.shipID) || positive(character.shipID);
  const unloaded = {};
  if (!stationID || !shipID) return unloaded;
  const inventory = deps.inventory();
  for (const item of listItemsAtLocation(deps.itemStore(), bot.characterID, shipID, FLEET_HANGAR_FLAG).filter(isOre)) {
    const before = inventory.countHangar(bot, stationID, item.typeID);
    try {
      if (!invBroker) invBroker = new (require("../inventory/invBrokerService"))();
      const previous = session.currentBoundObjectID;
      const bound = invBroker.Handle_GetInventory([stationID], session, null);
      const boundID = bound && bound.value && Array.isArray(bound.value.value) ? bound.value.value[0] : null;
      try {
        session.currentBoundObjectID = boundID;
        invBroker.Handle_Add([Number(item.itemID), shipID], session, { flag: deps.itemStore().ITEM_FLAGS.HANGAR, qty: inventory.unitsOf(item) });
      } finally {
        session.currentBoundObjectID = previous;
        if (boundID && typeof invBroker._unbindInventoryObject === "function") { try { invBroker._unbindInventoryObject(boundID, session); } catch {} }
      }
    } catch (error) { warn(`char=${bot.characterID} could not unload the fleet hangar: ${error.message}`); break; }
    const moved = Math.max(0, inventory.countHangar(bot, stationID, item.typeID) - before);
    if (moved) unloaded[String(item.typeID)] = (unloaded[String(item.typeID)] || 0) + moved;
  }
  return unloaded;
}

// The fleet's ore hauler: empties the command ship's fleet hangar (compressed
// ore first; a freighter takes compressed ore only), goes home to unload when
// its holds are 90% full, then comes back.
async function workOreHauling(context) {
  const { operation, bot, kit, attached, commander, distance } = context;
  const inventory = deps.inventory();
  const cargo = inventory.getCargoCapacity(bot);
  const freighter = isBulkFreighterHull(attached.entity.typeID);
  const hangar = fleetHangarInfo(commander.shipID, commander.shipTypeID);
  if (cargo.capacity > 0 && cargo.used >= cargo.capacity * UNLOAD_AT_FILL) {
    operation.haulingHome = true;
    kit.record(operation, `Holds ${Math.round(cargo.used).toLocaleString("en-US")}/${Math.round(cargo.capacity).toLocaleString("en-US")} m³; taking the fleet's ore home.`);
    await saveFleetKit(kit, operation);
    return { delayMs: 1_000 };
  }
  const waiting = hangar.capacity > 0
    ? deps.itemStore().listContainerItems(null, positive(commander.shipID), FLEET_HANGAR_FLAG).filter(isOre).filter((item) => !freighter || isCompressed(item))
      .sort((left, right) => Number(isCompressed(right)) - Number(isCompressed(left)))
    : [];
  if (!waiting.length) {
    keepNear(bot, attached, commander.shipID, FOLLOW_RANGE["ore-hauling"]);
    await setStageDurable(operation, "following", `Waiting by the FC for ore (holds ${Math.round(cargo.used).toLocaleString("en-US")}/${Math.round(cargo.capacity).toLocaleString("en-US")} m³).`, kit);
    return { delayMs: STEP_MS * 2 };
  }
  if (distance > TRANSFER_RANGE_METERS) {
    keepNear(bot, attached, commander.shipID, 1_000);
    await setStageDurable(operation, "collecting", "Flying to the FC to take on ore.", kit);
    return { delayMs: STEP_MS };
  }
  const session = attached.session;
  const shipID = positive(attached.entity.itemID);
  const flag = oreHoldCapacity(attached.entity.typeID) > 0 && !freighter ? ORE_HOLD_FLAG : CARGO_FLAG;
  let free = cargo.free;
  let moved = 0;
  let error = "";
  for (const item of waiting) {
    const volume = inventory.getUnitVolume(item);
    const quantity = volume > 0 ? Math.min(inventory.unitsOf(item), Math.floor((free + 1e-9) / volume)) : inventory.unitsOf(item);
    if (quantity <= 0) break;
    try {
      withBoundShip(session, shipID, (broker) => broker.Handle_Add([Number(item.itemID), positive(commander.shipID)], session, { flag, qty: quantity }));
      moved += quantity;
      free -= quantity * volume;
    } catch (cause) { error = String(cause && cause.message || cause).slice(0, 140); break; }
  }
  if (moved) kit.record(operation, `Took ${moved.toLocaleString("en-US")} unit(s) of ore from the FC's fleet hangar.`);
  await setStageDurable(operation, "collecting", moved ? "Taking on the fleet's ore." : `Could not take ore from the fleet hangar: ${error || "no room"}.`, kit);
  return { delayMs: moved ? 1_500 : STEP_MS * 2 };
}

// Ore hauling: home is where the fleet mines from.
function oreHaulerHome(commanderID, bot) {
  try {
    const job = deps.operations().getOperation(positive(commanderID));
    if (job && positive(job.homeStationID)) return positive(job.homeStationID);
  } catch { /* nearest */ }
  return nearestStation(bot);
}

function oreHaulerRung(bot) {
  const operations = deps.operations();
  let ladder = [];
  try { ladder = require("./playerBotCorpDoctrineRuntime").ladderFor(bot, "ore-hauler") || []; } catch { ladder = []; }
  if (!ladder.length) { try { ladder = operations.roleLadder("ore-hauler", bot) || []; } catch { ladder = []; } }
  const usable = ladder.filter((rung) => { try { return operations._testing.canUseRung(bot, rung); } catch { return true; } });
  return usable[0] || ladder[0] || null;
}

// Idle corporation pilots docked in the system who fly an ore hauler (or, for
// a compressing commander, a freighter): at most one of each.
function oreHaulerRecruits(corporationID, systemID, taken, compressing) {
  const out = [];
  let miasmos = false;
  let freighter = false;
  for (const bot of deps.playerBots().listBots()) {
    if (miasmos && (freighter || !compressing)) break;
    const id = positive(bot.characterID);
    if (taken.has(id) || positive(bot.corporationID) !== positive(corporationID) || !availableForFleet(bot)) continue;
    const character = readCharacter(id);
    if (positive(character.solarSystemID) !== positive(systemID) || !positive(character.stationID || character.structureID)) continue;
    const current = deps.operations().getOperation(id);
    if (current && (["active", "holding", "review"].includes(current.status) || current.pending)) continue;
    if (!miasmos && isOreHaulerHull(character.shipTypeID)) { miasmos = true; out.push({ bot, stop: false, hauler: true }); continue; }
    if (compressing && !freighter && isBulkFreighterHull(character.shipTypeID)) { freighter = true; out.push({ bot, stop: false, hauler: true }); }
  }
  return out;
}

// ------------------------------------------------------------ hauling

function fleetCansOnGrid(context) {
  const { attached, fleet } = context;
  const itemStore = deps.itemStore();
  const owners = new Set(memberIDs(fleet));
  return visibleEntities(attached)
    .filter((entity) => entity && entity.kind === "container" && isAlive(entity))
    .filter((entity) => {
      const item = itemStore.findItemById(positive(entity.itemID));
      return item && owners.has(positive(item.ownerID));
    })
    .sort((left, right) => distanceBetween(attached.entity, left) - distanceBetween(attached.entity, right));
}

async function workHauling(context) {
  const { operation, bot, kit, attached, commander, distance } = context;
  const inventory = deps.inventory();
  const cargo = inventory.getCargoCapacity(bot);
  const hasCargo = inventory.listCargo(bot).length > 0;
  const hangar = fleetHangarInfo(commander.shipID, commander.shipTypeID);
  const canDeliver = hangar.capacity > 0 && hangar.fleetAccess && hangar.free > 1;
  const cans = cargo.free > cargo.capacity * (1 - UNLOAD_AT_FILL) ? fleetCansOnGrid(context) : [];

  if (cans.length) {
    const can = cans[0];
    const canDistance = distanceBetween(attached.entity, can);
    if (canDistance > CAN_PICKUP_RANGE_METERS) {
      keepNear(bot, attached, positive(can.itemID), 1_000);
      await setStageDurable(operation, "collecting", `Flying to a fleet jet can (${Math.round(canDistance / 1000)} km).`, kit);
      return { delayMs: STEP_MS };
    }
    const loaded = inventory.loadFromContainer(bot, positive(can.itemID));
    await setStageDurable(operation, "collecting", loaded.moved
      ? `Picked up ${loaded.moved.toLocaleString("en-US")} unit(s) from a fleet jet can.`
      : `Could not empty the jet can: ${String(loaded.error || "nothing moved").slice(0, 140)}`, kit);
    return { delayMs: 1_500 };
  }
  if (hasCargo && canDeliver) {
    if (distance > TRANSFER_RANGE_METERS) {
      keepNear(bot, attached, commander.shipID, 1_000);
      await setStageDurable(operation, "delivering", "Bringing the cargo to the FC.", kit);
      return { delayMs: STEP_MS };
    }
    const delivered = deliverToCommander(bot, commander, () => true);
    if (delivered.moved) {
      kit.record(operation, `Delivered ${delivered.moved.toLocaleString("en-US")} unit(s) to the FC's fleet hangar.`);
      await saveFleetKit(kit, operation);
      return { delayMs: 1_000 };
    }
  }
  keepNear(bot, attached, commander.shipID, FOLLOW_RANGE.hauling);
  await setStageDurable(operation, "following", hasCargo
    ? `Holding ${Math.round(cargo.used).toLocaleString("en-US")} m³ for the FC${canDeliver ? "" : " until the FC's fleet hangar has room or the FC docks"}.`
    : "Staying with the FC and watching for fleet jet cans.", kit);
  return { delayMs: STEP_MS };
}

// ------------------------------------------------------------ combat

function commanderLockedTarget(commander) {
  try {
    const scene = require("../../space/runtime").getSceneForSession(commander.session);
    const ship = scene && scene.getShipEntityForSession(commander.session);
    if (!scene || !ship || typeof scene.getTargetsForEntity !== "function") return 0;
    const targets = scene.getTargetsForEntity(ship);
    return positive(Array.isArray(targets) && targets[targets.length - 1]);
  } catch {
    return 0;
  }
}

// FC's target first, then whoever is shooting this pilot, then the rat
// nearest the FC. Escorts only take rats close to the FC.
function memberThreats(fleet) {
  if (!fleet || !fleet.members) return [];
  const ids = [];
  for (const id of memberIDs(fleet)) {
    const threat = recentThreat(id);
    if (threat && !ids.includes(threat)) ids.push(threat);
  }
  return ids;
}

function chooseTarget(context, escort) {
  const { bot, attached, fcEntity } = context;
  const policy = deps.combatPolicy();
  const combat = deps.combatRuntime();
  // A guard answers an attack on any pilot of its fleet, not only on itself.
  const fleetThreats = escort ? memberThreats(context.fleet) : [];
  const candidates = [commanderLockedTarget(context.commander), recentThreat(bot.characterID), ...fleetThreats].filter(Boolean);
  for (const id of candidates) {
    const entity = attached.scene.getEntityByID(id);
    if (!isAlive(entity) || distanceBetween(fcEntity, entity) > WARP_RANGE_METERS) continue;
    if (escort && distanceBetween(fcEntity, entity) > ESCORT_GUARD_RADIUS_METERS && id !== recentThreat(bot.characterID) &&
        !fleetThreats.includes(id)) continue;
    if (policy.isPirateNpc(entity)) return entity;
    const allowed = combat.authorizeFleetAttackTarget(bot, entity, attached.scene);
    if (allowed && allowed.success) return entity;
  }
  const rats = visibleEntities(attached)
    .filter((entity) => isAlive(entity) && policy.isPirateNpc(entity))
    .filter((entity) => distanceBetween(fcEntity, entity) <= (escort ? ESCORT_GUARD_RADIUS_METERS : WARP_RANGE_METERS))
    .sort((left, right) => distanceBetween(fcEntity, left) - distanceBetween(fcEntity, right));
  return rats[0] || null;
}

// Drones need a pilot within their control range: 20 km before skills,
// more with Drone Avionics (Dogma, playerBotCombatRangeRuntime).
function rangeProfile(bot, shipID, entity) {
  try { return require("./playerBotCombatRangeRuntime").profile(bot, shipID, entity); } catch (_) { return null; }
}

function droneControlRange(ranges = null) {
  return (ranges && ranges.droneControlRange) || DRONE_CONTROL_RANGE_METERS;
}

async function workCombat(context, escort) {
  const { operation, bot, kit, attached, commander, state } = context;
  const { scene, entity, session } = attached;
  const shipID = positive(entity.itemID);
  const target = chooseTarget(context, escort);
  const combatDrones = () => controlledDrones(scene, shipID).filter((drone) => !NON_COMBAT_DRONE_GROUPS.has(droneGroup(drone)));
  if (!target) {
    const out = combatDrones();
    if (out.length) {
      if (!operation.idleSinceMs) {
        operation.idleSinceMs = Date.now();
        await saveFleetKit(kit, operation);
      }
      if (Date.now() - operation.idleSinceMs > 20_000) {
        try { deps.droneRuntime().commandReturnBay(session, out.map((drone) => Number(drone.itemID))); } catch { /* next step */ }
      }
    }
    keepNear(bot, attached, commander.shipID, FOLLOW_RANGE[escort ? "escort" : "combat"]);
    await setStageDurable(operation, "following", escort ? "Guarding the FC; no rats close by." : "No rats on the FC's grid; staying with the FC.", kit);
    return { delayMs: STEP_MS };
  }
  if (operation.idleSinceMs) {
    delete operation.idleSinceMs;
    await saveFleetKit(kit, operation);
  }
  const targetID = positive(target.itemID);
  // The shared combat step leads, as on patrols: it locks, loads the charge
  // that reaches, brings offline guns online, fires guns and launchers, runs
  // tackle and propulsion, launches drones and flies the fit's role. A guard
  // leaves the FC's side for a threat inside its guard radius and comes back
  // once it is gone. The older drone-first routine below is the fallback when
  // the step cannot act (no weapons it can read).
  let stepped = null;
  try { stepped = require("./playerBotCombatStepRuntime").step(bot, targetID, { force: !operation.lastCombatStepAtMs || Date.now() - operation.lastCombatStepAtMs > 2_000 }); } catch { stepped = null; }
  // The step says leave (tank low, hull hit, capacitor, out of ammunition):
  // the pilot withdraws to dock, repair and rearm, then rejoins the FC. Only
  // a ship whose weapons the step could not read falls back to drones.
  if (stepped && stepped.withdraw && stepped.withdraw !== "no-combat-drones") {
    stopLasers(bot);
    operation.withdrawing = true;
    operation.withdrawStationID = 0;
    kit.record(operation, `Leaving the fight (${stepped.withdraw}); docking to repair and rearm, then rejoining the FC.`);
    await saveFleetKit(kit, operation);
    return await withdraw(operation, bot, attached, kit);
  }
  if (stepped && stepped.handled && !stepped.withdraw) {
    operation.lastCombatStepAtMs = Date.now();
    await setStageDurable(operation, "engaging", `Engaging ${String(target.itemName || target.name || "hostile").slice(0, 60)} (${targetID})` +
      `${stepped.role ? ` as ${stepped.role}` : ""}${stepped.fired ? `, ${stepped.fired} weapon(s) firing` : ""}${stepped.drones ? `, ${stepped.drones} drone(s)` : ""}.`, kit);
    return { delayMs: 2_000 };
  }
  const targetDistance = distanceBetween(entity, target);
  const ranges = rangeProfile(bot, shipID, entity);
  const lockRange = Math.max(5_000, (ranges && ranges.lockRange) || Number(entity.maxTargetRange) || 30_000);
  // Guns and launchers set how close to fly; drones alone fight from further out.
  const gunRange = weaponReach(bot, shipID);
  const reach = gunRange
    ? Math.max(1_000, Math.min(lockRange * 0.85, gunRange))
    : Math.max(5_000, Math.min(lockRange * 0.85, droneControlRange(ranges) * 0.85));
  if (targetDistance > reach) {
    keepNear(bot, attached, targetID, Math.max(1_000, Math.round(gunRange && ranges && ranges.orbitRange ? ranges.orbitRange : reach * (gunRange ? 0.8 : 0.6))));
  }
  if (targetDistance > lockRange) {
    await setStageDurable(operation, "engaging", `Closing on rat ${targetID} (${Math.round(targetDistance / 1000)} km).`, kit);
    return { delayMs: STEP_MS };
  }
  const locked = typeof scene.getTargetsForEntity === "function" &&
    scene.getTargetsForEntity(entity).map(Number).includes(targetID);
  if (!locked) {
    const result = deps.space().lockTarget(bot, targetID);
    await setStageDurable(operation, "engaging", result && result.success === false
      ? `Locking ${targetID} is retrying: ${String(result.errorMsg || result.message || "").slice(0, 120)}`
      : `Locking target ${targetID}.`, kit);
    return { delayMs: 2_000 };
  }

  // Drones.
  let drones = combatDrones();
  const bay = droneStacks(bot, shipID, false);
  if (drones.length < MAX_LAUNCHED_DRONES && bay.length && targetDistance <= droneControlRange(ranges)) {
    launchDrones(session, bay, MAX_LAUNCHED_DRONES - drones.length);
    drones = combatDrones();
  }
  const idle = drones.filter((drone) => positive(drone.targetID) !== targetID);
  if (idle.length) {
    try { deps.droneRuntime().commandEngage(session, idle.map((drone) => Number(drone.itemID)), targetID); } catch { /* retried */ }
  }
  // Fighters.
  const fighters = useFighters(bot, attached, targetID);
  // Guns and launchers, with the charge that reaches.
  try { require("./playerBotCombatRangeRuntime").pickAmmo(bot, attached, targetDistance); } catch (_) { /* keeps the loaded charge */ }
  const weapons = fireWeapons(bot, attached, targetID);
  await setStageDurable(operation, "engaging", `Engaging ${String(target.itemName || target.name || "rat").slice(0, 60)} (${targetID}) with ${drones.length} drone(s)${fighters ? `, ${fighters} fighter squadron(s)` : ""}${weapons ? `, ${weapons} weapon(s)` : ""}.`, kit);
  void state;
  return { delayMs: 3_000 };
}

// The shortest useful range of the fitted guns and launchers (optimal plus
// half the falloff), or 0 when the ship has none.
function weaponReach(bot, shipID) {
  // Dogma's numbers (skills, hull bonuses, charges; missiles included).
  try {
    const ranges = require("./playerBotCombatRangeRuntime").profile(bot, shipID);
    if (ranges && ranges.weapons.length) return ranges.weaponRange;
  } catch (_) { /* fall back to the module's base numbers */ }
  const fitting = deps.fitting();
  const items = listItemsAtLocation(deps.itemStore(), bot.characterID, shipID);
  let best = 0;
  for (const { item } of weaponModules(items)) {
    const optimal = Number(fitting.getTypeAttributeValue(positive(item.typeID), "maxRange")) || 0;
    const falloff = Number(fitting.getTypeAttributeValue(positive(item.typeID), "falloff")) || 0;
    const range = optimal + falloff / 2;
    if (range > 0) best = best ? Math.min(best, range) : range;
  }
  return best;
}

const DRY_WEAPON_RETRY_MS = 60_000;
const RELOAD_WAIT_MS = 12_000;
const dryWeaponsUntil = new Map(); // weapon itemID -> ms
function loadedChargeOf(bot, shipID, item) {
  try { return Boolean(deps.fitting().getLoadedChargeByFlag(positive(bot.characterID), shipID, item.flagID)); } catch (_) { return true; }
}

let dogma = null;
function fireWeapons(bot, attached, targetID, mode = null) {
  const target = attached && attached.scene ? attached.scene.getEntityByID(targetID) : null;
  // The tactical AI may lock (never move: the caller flies the ship). It used
  // to get no way to lock at all, so an unlocked target meant no volley.
  const lockOnly = { lockTarget: (who, id) => deps.space().lockTarget(who, id) };
  const resolvedMode = mode || (target && target.session ? "war" : "security");
  const volley = target ? fitDoctrines()?.engageCombatStep(bot, { session: attached.session, scene: attached.scene, entity: attached.entity, target, space: lockOnly, noManeuver: true, mode: resolvedMode }) : null;
  if (volley && (volley.firing > 0 || volley.locked === false)) return volley.firing;
  const { entity, session } = attached;
  const shipID = positive(entity.itemID);
  const items = listItemsAtLocation(deps.itemStore(), bot.characterID, shipID);
  const weapons = weaponModules(items);
  if (!weapons.length) return 0;
  const active = entity.activeModuleEffects instanceof Map ? entity.activeModuleEffects : new Map();
  if (!dogma) dogma = new (require("../dogma/dogmaService"))();
  let firing = 0;
  let reloadTried = false;
  let reloading = 0;
  for (const { item, effect } of weapons) {
    const running = active.get(Number(item.itemID));
    if (running) {
      firing += 1;
      continue;
    }
    // Guns and launchers fire charges: an empty one is loaded from the hold
    // first; with nothing to load it is left alone for a minute instead of
    // being triggered dry every step (the drones fight on).
    if (Number(dryWeaponsUntil.get(Number(item.itemID)) || 0) > Date.now()) continue;
    if (!loadedChargeOf(bot, shipID, item)) {
      if (!reloadTried) {
        reloadTried = true;
        try { reloading = Number(require("./playerBotCombatRangeRuntime").loadEmptyWeapons(bot, session, shipID)) || 0; } catch (_) { reloading = 0; }
      }
      if (!loadedChargeOf(bot, shipID, item)) {
        // Loading takes a reload cycle; with nothing in the hold, a minute.
        dryWeaponsUntil.set(Number(item.itemID), Date.now() + (reloading > 0 ? RELOAD_WAIT_MS : DRY_WEAPON_RETRY_MS));
        if (dryWeaponsUntil.size > 20_000) dryWeaponsUntil.clear();
        continue;
      }
    }
    try {
      dogma.Handle_Activate([Number(item.itemID), effect, targetID, null], session);
      firing += 1;
    } catch { /* no ammo, out of range or cycling; retried next step */ }
  }
  return firing;
}

let fighterService = null;
function useFighters(bot, attached, targetID) {
  const { scene, entity, session } = attached;
  const shipID = positive(entity.itemID);
  const tubeCount = Math.min(FIGHTER_TUBE_FLAGS.length, Math.max(0, Math.trunc(Number(deps.fitting().getTypeAttributeValue(positive(entity.typeID), "fighterTubes")) || 0)));
  if (!tubeCount) return 0;
  const fighterRuntime = require("../fighter/fighterRuntime");
  const itemStore = deps.itemStore();
  const all = listItemsAtLocation(itemStore, bot.characterID, shipID);
  const tubes = FIGHTER_TUBE_FLAGS.slice(0, tubeCount);
  const inSpace = fightersInSpace(scene, shipID);
  const busyTubes = new Set([
    ...inSpace.map((row) => row.tubeFlagID),
    ...all.filter((item) => tubes.includes(Number(item.flagID))).map((item) => Number(item.flagID)),
  ]);
  const bay = all.filter((item) => Number(item.flagID) === Number(itemStore.ITEM_FLAGS.FIGHTER_BAY));
  if (!fighterService) fighterService = new (require("../fighter/fighterMgrService"))();
  for (const tube of tubes) {
    if (busyTubes.has(tube) || !bay.length) continue;
    const stack = bay.shift();
    try {
      if (fighterService.Handle_LoadFightersToTube([Number(stack.itemID), tube], session, null)) busyTubes.add(tube);
    } catch { /* retried next step */ }
  }
  const launchedTubes = new Set(inSpace.map((row) => row.tubeFlagID));
  const ready = listItemsAtLocation(itemStore, bot.characterID, shipID)
    .filter((item) => tubes.includes(Number(item.flagID)) && !launchedTubes.has(Number(item.flagID)))
    .map((item) => Number(item.flagID));
  if (ready.length) {
    try { fighterRuntime.launchFightersFromTubes(session, ready); } catch { /* retried */ }
  }
  const out = fightersInSpace(scene, shipID);
  if (out.length) {
    try { fighterRuntime.activateAbilitySlots(session, out.map((row) => row.itemID), 0, targetID); } catch { /* retried */ }
  }
  return out.length;
}

// ------------------------------------------------------- commands and view

function wake(characterID) {
  try {
    const result = require("./playerBotAutonomyRuntime").wakeIndustryCycleStep(positive(characterID));
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch { /* the duty's own timer picks the change up */ }
}

function fail(message, statusCode = 400) {
  return { success: false, message, statusCode };
}

function resolveCommanderFleet(commanderID) {
  const id = positive(commanderID);
  if (!id) return { error: fail("Choose a fleet commander.") };
  if (isBotID(id)) return { error: fail("Bots cannot command a fleet.") };
  return { id, fleet: fleetOfCommander(id) };
}

function toBotIDs(value) {
  if (!Array.isArray(value)) return null;
  const ids = [...new Set(value.map(positive).filter(Boolean))].slice(0, 500);
  return ids.length ? ids : null;
}

function runCommand(body = {}) {
  const { id, fleet, error } = resolveCommanderFleet(body.commanderID);
  if (error) return error;
  const action = String(body.action || "").toLowerCase();
  const args = body.args && typeof body.args === "object" ? body.args : {};
  const doctrine = { ...doctrineFor(id), fits: { ...doctrineFor(id).fits }, fitSpend: { ...doctrineFor(id).fitSpend } };
  if (action === "set-type") {
    const type = String(args.fleetType || "").toLowerCase();
    if (!TYPE_KEYS.includes(type)) return fail("Choose mining, combat, hauling or escort.");
    doctrine.fleetType = type;
    saveDoctrine(doctrine);
    for (const botID of fleet ? selectedBots(doctrine, fleet) : []) memberState(botID).refitAttempts = 0;
    if (doctrine.active) ensureTimer();
    return { success: true, message: `This is now a ${FLEET_TYPES[type].label.toLowerCase()} fleet.${doctrine.active ? " The bots are switching over." : ""}`, doctrine };
  }
  if (action === "set-fit") {
    const type = String(args.fleetType || "").toLowerCase();
    if (!TYPE_KEYS.includes(type)) return fail("Choose which kind of fleet the fitting is for.");
    const fittingID = positive(args.fittingID);
    if (fittingID) {
      const saved = require("../../_secondary/fitting/fittingStore").findFittingByID(fittingID);
      if (!saved) return fail(`Saved fitting ${fittingID} was not found.`);
      const planned = require("./playerBotFitPlanner").buildFitPlan(saved);
      if (!planned || !planned.success) return fail(`That fitting cannot be used: ${planned && planned.message || "unknown problem"}`);
    }
    doctrine.fits[type] = fittingID;
    doctrine.fitSpend[type] = spendCap(args.maxSpend);
    saveDoctrine(doctrine);
    for (const botID of fleet ? selectedBots(doctrine, fleet) : []) memberState(botID).refitAttempts = 0;
    return { success: true, message: fittingID ? `${FLEET_TYPES[type].label} fleets use saved fitting ${fittingID}.` : `${FLEET_TYPES[type].label} fleets use the built-in fit.`, doctrine };
  }
  if (action === "start") {
    if (!doctrine.fleetType) return fail("Choose what kind of fleet this is first.");
    if (!fleet) return fail("The commander is not leading a fleet right now.");
    doctrine.active = true;
    doctrine.botIDs = toBotIDs(args.botIDs);
    doctrine.cap = positive(args.cap) || null;
    saveDoctrine(doctrine);
    for (const botID of selectedBots(doctrine, fleet)) {
      const state = memberState(botID);
      state.refitAttempts = 0;
      state.lastStartAtMs = 0;
    }
    ensureTimer();
    const count = selectedBots(doctrine, fleet).length;
    return { success: true, message: `${count} bot(s) are on ${describe(doctrine.fleetType)} duty with this FC.`, doctrine };
  }
  if (action === "stop") {
    const only = toBotIDs(args.botIDs);
    if (only && doctrine.active && fleet) {
      const remaining = selectedBots(doctrine, fleet).filter((botID) => !only.includes(botID));
      doctrine.botIDs = remaining.length ? remaining : null;
      doctrine.active = remaining.length > 0;
    } else {
      doctrine.active = false;
    }
    saveDoctrine(doctrine);
    const stopping = [];
    for (const operation of deps.operations().listActiveOperations ? deps.operations().listActiveOperations() : []) {
      if (operation.kind !== "fleet-duty" || positive(operation.commanderID) !== id) continue;
      if (only && !only.includes(positive(operation.characterID))) continue;
      // The duty sees the change on its next step; wake it so that is now.
      wake(operation.characterID);
      stopping.push(positive(operation.characterID));
    }
    reconcile();
    return { success: true, message: stopping.length ? `${stopping.length} bot(s) are recalling drones and going back to their own work.` : "Fleet duty is off.", doctrine };
  }
  if (action === "release-work") {
    // Stops whatever other work the fleet's bots are doing so they join now.
    if (!fleet) return fail("The commander is not leading a fleet right now.");
    let stopped = 0;
    for (const botID of selectedBots(doctrine, fleet)) {
      const current = deps.operations().getOperation(botID);
      if (!current || !["active", "holding"].includes(current.status) || current.kind === "fleet-duty") continue;
      if (["fit", "upgrade"].includes(current.kind) && positive(current.fleetDutyCommanderID) === id) continue;
      const result = deps.operations().stopOperation(current.characterName || String(botID));
      if (result && result.success) stopped += 1;
    }
    reconcile();
    return { success: true, message: stopped ? `Asked ${stopped} bot(s) to stop their own work and join the fleet.` : "No bot had other work to stop." };
  }
  return fail("Unknown fleet command.");
}

function advertiseFromChat(commanderID, options = {}) {
  const { id, error } = resolveCommanderFleet(commanderID);
  if (error) return error;
  let fleetType = "";
  let cap = positive(options.cap) || 0;
  for (const word of String(options.types || "").toLowerCase().split(/[\s,+]+/).filter(Boolean)) {
    const type = TYPE_KEYS.includes(word) ? word : TYPE_ALIASES[word] || "";
    if (type) {
      if (!fleetType) fleetType = type;
      continue;
    }
    if (!cap && /^\d+$/.test(word)) {
      cap = positive(word);
      continue;
    }
    return fail("Choose mining, combat, hauling or escort.");
  }
  if (!fleetType) return fail("Choose mining, combat, hauling or escort.");
  const set = runCommand({ commanderID: id, action: "set-type", args: { fleetType } });
  if (!set.success) return set;
  return runCommand({ commanderID: id, action: "start", args: cap ? { cap } : {} });
}

function fitFromChat(commanderID, options = {}) {
  const { id, error } = resolveCommanderFleet(commanderID);
  if (error) return error;
  const doctrine = doctrineFor(id);
  return runCommand({
    commanderID: id,
    action: "set-fit",
    args: { fleetType: doctrine.fleetType, fittingID: options.fittingID, maxSpend: options.maxSpend },
  });
}

function listCommanderFittings(commanderID) {
  const rows = [];
  try {
    const store = require("../../_secondary/fitting/fittingStore");
    const character = readCharacter(commanderID);
    const owners = [positive(commanderID), positive(character.corporationID), positive(character.allianceID)].filter(Boolean);
    for (const ownerID of owners) {
      for (const fit of Object.values(store.getOwnerFittings(ownerID) || {})) {
        rows.push({
          fittingID: positive(fit.fittingID),
          name: String(fit.name || `Fitting ${fit.fittingID}`).slice(0, 80),
          shipTypeID: positive(fit.shipTypeID),
          shipTypeName: String(typeInfo(fit.shipTypeID)?.name || ""),
          owner: ownerID === positive(commanderID) ? "personal" : ownerID === positive(character.corporationID) ? "corporation" : "alliance",
        });
      }
    }
  } catch (error) {
    warn(`could not list fittings for ${commanderID}: ${error.message}`);
  }
  return rows.filter((row) => row.fittingID).sort((left, right) => left.name.localeCompare(right.name)).slice(0, 300);
}

function locationOf(characterID, names) {
  const character = readCharacter(characterID);
  const session = deps.sessionRegistry().findSessionByCharacterID(characterID);
  const stationID = positive(session && (session.stationID || session.stationid || session.structureID || session.structureid) ||
    character.stationID || character.structureID);
  const systemID = positive(session && (session.solarsystemid2 || session.solarsystemid) || character.solarSystemID);
  const shipTypeID = positive(session && (session.shipTypeID || session.shiptypeid) || character.shipTypeID);
  return {
    online: Boolean(session),
    systemID,
    systemName: names.system(systemID),
    stationID,
    stationName: stationID ? names.station(stationID) : "",
    docked: Boolean(stationID),
    shipTypeID,
    shipTypeName: String(typeInfo(shipTypeID)?.name || ""),
    shipID: positive(session && (session.shipID || session.shipid) || character.shipID),
  };
}

function defaultNames() {
  const world = deps.worldData();
  return {
    system(systemID) {
      const system = positive(systemID) ? world.getSolarSystemByID(positive(systemID)) : null;
      return String(system && (system.solarSystemName || system.name) || "");
    },
    station(stationID) {
      let station = null;
      try { station = world.getStationByID(positive(stationID)); } catch { station = null; }
      return String(station && (station.stationName || station.itemName || station.name) || `Structure ${stationID}`);
    },
  };
}

// Every fleet with a person in it, its FC, the FC's settings and what each
// bot in it is doing.
function getOverview(options = {}) {
  loadDoctrines();
  const names = options.names || defaultNames();
  const fleetRuntime = deps.fleetRuntime();
  const fleetMap = fleetRuntime.runtimeState && fleetRuntime.runtimeState.fleets;
  const fleets = [];
  const operations = deps.operations();
  for (const fleet of fleetMap && typeof fleetMap.values === "function" ? fleetMap.values() : []) {
    const ids = memberIDs(fleet);
    if (!ids.length) continue;
    const commanderID = commanderOfFleet(fleet);
    if (!commanderID) continue;
    const doctrine = doctrineFor(commanderID);
    const commanderCharacter = readCharacter(commanderID);
    const commanderLocation = locationOf(commanderID, names);
    const hangar = fleetHangarInfo(commanderLocation.shipID, commanderLocation.shipTypeID);
    const chosen = doctrine.botIDs ? new Set(doctrine.botIDs) : null;
    const memberRows = ids.map((characterID) => {
      const bot = isBotID(characterID) ? getBot(characterID) : null;
      const location = locationOf(characterID, names);
      const row = {
        characterID,
        name: String(bot && bot.characterName || readCharacter(characterID).characterName || `Pilot ${characterID}`),
        isBot: Boolean(bot),
        isCommander: characterID === commanderID,
        specialty: bot ? String(bot.specialty || "") : "",
        ...location,
      };
      if (bot) {
        const operation = operations.getOperation(characterID);
        const onDuty = Boolean(operation) && operation.kind === "fleet-duty" && positive(operation.commanderID) === commanderID &&
          ["active", "holding"].includes(operation.status);
        const state = members.get(characterID) || {};
        const refitting = Boolean(operation) && ["fit", "upgrade"].includes(operation.kind) &&
          positive(operation.fleetDutyCommanderID) === commanderID && ["active", "holding"].includes(operation.status);
        row.selected = !chosen || chosen.has(characterID);
        row.duty = {
          onDuty,
          stage: onDuty ? String(operation.stage || "") : "",
          lastAction: onDuty ? String(operation.lastAction || "") : "",
          fitNote: onDuty ? String(operation.fitNote || "") : "",
          withoutFit: Boolean(onDuty && operation.fitWaivedForType && operation.fitWaivedForType === operation.fleetType),
          refitting,
          currentWork: operation && ["active", "holding"].includes(operation.status) && !onDuty
            ? `${operation.kind} (${operation.stage || operation.status})` : "",
          note: String(state.note || ""),
          refitError: String(state.refitError || ""),
        };
      }
      return row;
    });
    const botFleet = botFleets.get(Number(fleet.fleetID)) || null;
    fleets.push({
      fleetID: Number(fleet.fleetID) || 0,
      name: String(botFleet ? botFleet.name : fleet.advert && fleet.advert.fleetName || `Fleet ${fleet.fleetID}`),
      botLed: Boolean(botFleet),
      formedAt: botFleet ? new Date(botFleet.formedAtMs).toISOString() : "",
      commander: {
        characterID: commanderID,
        name: String(commanderCharacter.characterName || `Pilot ${commanderID}`),
        ...commanderLocation,
        fleetHangar: hangar,
      },
      doctrine: { ...doctrine, fits: { ...doctrine.fits } },
      botCount: memberRows.filter((row) => row.isBot).length,
      humanCount: memberRows.filter((row) => !row.isBot).length,
      members: memberRows.sort((left, right) => Number(right.isCommander) - Number(left.isCommander) ||
        Number(left.isBot) - Number(right.isBot) || left.name.localeCompare(right.name)),
      fittings: botFleet ? [] : listCommanderFittings(commanderID),
    });
  }
  // People's fleets first, then the bots' own.
  fleets.sort((left, right) => Number(left.botLed) - Number(right.botLed) ||
    right.botCount - left.botCount || left.fleetID - right.fleetID);
  return {
    generatedAt: new Date().toISOString(),
    fleetTypes: TYPE_KEYS.map((key) => ({ key, label: FLEET_TYPES[key].label, summary: FLEET_TYPES[key].summary })),
    fleets,
  };
}

module.exports = {
  isEnrolledInPersonFleet,
  // Shared with playerBotFightBackRuntime: the same guns, launchers and reach.
  _combatKit: { fireWeapons, weaponModules, weaponReach, useFighters },
  disbandAllBotFleets,
  FLEET_TYPES,
  advanceFleetDuty,
  commanderShouldWait,
  getDoctrine,
  enrolledIDs,
  hasAssignedFleetFit,
  assignedFleetFitIDs,
  getOverview,
  isEnrolled,
  noteIncomingThreat,
  liveGuardFor,
  reconcile,
  reconcileDurable,
  runCommand,
  advertiseFromChat,
  fitFromChat,
  shipFitsJob,
  commandShipStep,
  standDownCommand,
  unloadFleetHangar,
  isOreHaulerHull,
  isBulkFreighterHull,
  _testing: {
    botFleets,
    memberRole,
    workOreHauling,
    oreHaulerRecruits,
    runBursts,
    runCompression,
    compressAboard,
    INTERNAL_TYPES,
    escortRecruits,
    formBotFleets,
    maintainBotFleets,
    chooseTarget,
    commanderOfFleet,
    deliverToCommander,
    fleetHangarInfo,
    matchesSavedFit,
    memberState,
    normalizeDoctrine,
    readCommander,
    reconcileBot,
    deps,
    reset() {
      botFleets.clear();
      lastBotFleetFormAtMs = 0;
      doctrines.clear();
      savedFitCommanders.clear();
      doctrinesLoaded = false;
      members.clear();
      threats.clear();
      enrolled = new Map();
      stopTimer();
    },
    setStore(store) {
      storeOverride = store;
    },
    stopTimer,
  },
};
