"use strict";

// World seed (optional, operator-run): gives every corporation a near-equal
// start in null-sec without simulating the travel, purchases and timers.
// Each corporation gets its own null-sec region, an Astrahus (headquarters),
// a Raitaru and an Athanor anchored, cored, fuelled and online with service
// modules, three claimed systems with sovereignty, ISK in its wallet, its bots
// docked in its structures with the next ship for their role, and a few
// market orders and manufacturing jobs.
// Everything is written through EveJS's own state modules so caches, indexes
// and notifications stay right. A dry run returns the plan without changes.
// Progress is saved per corporation and step, so a run can be repeated: done
// steps are skipped.

const STORE_PATH = "/_worldSeed";
const KSPACE_MAX_SYSTEM_ID = 31_000_000;
const CORP_ISK = 2_000_000_000;
const CLAIMS = 3;
const MOVE_BATCH = 8;
const BATCH_DELAY_MS = 150;
const FUEL_BLOCKS = 15_000;
const STRUCTURES = Object.freeze([
  { role: "headquarters", type: "astrahus", typeID: 35832, modules: ["Standup Market Hub I", "Standup Cloning Center I"] },
  { role: "industry", type: "raitaru", typeID: 35825, modules: ["Standup Manufacturing Plant I"] },
  { role: "refinery", type: "athanor", typeID: 35835, modules: ["Standup Reprocessing Facility I"] },
]);
const STRUCTURE_FOR_SPECIALTY = { mining: "refinery", planetary: "refinery", industry: "industry" };
const MINERALS = [["Tritanium", 150_000], ["Pyerite", 60_000], ["Mexallon", 20_000], ["Isogen", 6_000], ["Nocxium", 1_500], ["Zydrine", 600], ["Megacyte", 250]];
const ORDER_TRADERS = 2;
const JOB_BUILDERS = 2;

let state = null;
let deps = defaultDeps();

function defaultDeps() {
  return {
    repo: () => require("../../gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true }),
    schedule: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      if (timer && typeof timer.unref === "function") timer.unref();
    },
    log: () => require("../../utils/logger"),
  };
}

const positiveID = (value) => {
  const id = Math.trunc(Number(value));
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
};

// A seed (1..2^32-1) makes the plan random but repeatable: the preview and
// the run use the same seed, so the run does what the preview showed.
// Re-rolling picks a new one. Seed 0 is the old fixed plan (farthest region,
// best home), kept for tests and callers that pass none.
function normalizeSeed(value) {
  const seed = Math.trunc(Number(value));
  return Number.isSafeInteger(seed) && seed > 0 && seed <= 0xffffffff ? seed : 0;
}

// Minimum jumps between two corporations' homes in a seeded plan (0-30).
const DEFAULT_MIN_GAP_JUMPS = 8;
function normalizeGap(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_MIN_GAP_JUMPS;
  const gap = Math.trunc(Number(value));
  return Number.isFinite(gap) ? Math.max(0, Math.min(30, gap)) : DEFAULT_MIN_GAP_JUMPS;
}

function randomSeed() {
  return 1 + Math.floor(Math.random() * 0xfffffffe);
}

// mulberry32: small, fast, good enough to shuffle a plan.
function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextSeed() {
  const current = load();
  if (!normalizeSeed(current.nextSeed)) {
    current.nextSeed = randomSeed();
    try { writeSeedState(deps.repo()); } catch (_) { /* kept in memory until the next save */ }
  }
  return current.nextSeed;
}

// A new seed for the next preview and run.
function rerollSeed() {
  const current = load();
  if (isRunning()) return { success: false, message: "A world seed is running; re-roll after it finishes." };
  let seed = randomSeed();
  if (seed === current.nextSeed) seed = (seed % 0xfffffffe) + 1;
  current.nextSeed = seed;
  save();
  return { success: true, seed, message: `New world seed ${seed}.` };
}

function load() {
  if (state) return state;
  const stored = deps.repo().read("playerBots", STORE_PATH);
  state = (stored.success && stored.data) || { status: "idle", corporations: {} };
  if (state.status === "running") state.status = "interrupted"; // the server restarted mid-run
  return state;
}

function writeSeedState(repo) {
  repo.ensureTable("playerBots");
  repo.write("playerBots", STORE_PATH, JSON.parse(JSON.stringify({ ...state, queue: undefined })));
}

function save() {
  const repo = deps.repo();
  writeSeedState(repo);
  repo.flushTableSync("playerBots");
}

async function saveDurable() {
  const repo = deps.repo();
  writeSeedState(repo);
  if (process.env.EVEJS_MOD_EVEJS_PLAYERBOTS_DURABLE_ASYNC_FLUSH !== "0") {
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
    if (durableFlush) {
      await durableFlush("playerBots");
      return;
    }
  }
  repo.flushTableSync("playerBots");
}

function isRunning() {
  return Boolean(state && state.status === "running");
}

function getStatus() {
  const current = load();
  const corporations = Object.values(current.corporations || {});
  return {
    status: current.status,
    seed: normalizeSeed(current.seed),
    nextSeed: normalizeSeed(current.nextSeed),
    minGapJumps: normalizeGap(current.minGapJumps),
    refresh: current.options && current.options.refresh === true,
    startedAt: current.startedAt || null,
    finishedAt: current.finishedAt || null,
    step: current.step || "",
    moved: current.moved || 0,
    outfitted: current.outfitted || 0,
    toMove: current.toMove || 0,
    errors: (current.errors || []).slice(-20),
    corporations: corporations.map((entry) => ({
      corporationID: entry.corporationID, name: entry.name, regionName: entry.regionName,
      homeSystemID: entry.homeSystemID, claims: entry.claims, done: entry.done || {},
    })),
  };
}

// ------------------------------------------------------------ planning

function typeID(name) {
  try {
    const result = require("../inventory/itemTypeRegistry").resolveItemByName(name);
    const match = result && result.success && result.match;
    return match && String(match.name).toLowerCase() === name.toLowerCase() ? positiveID(match.typeID) : 0;
  } catch (_) { return 0; }
}

function claimable(systemID) {
  try { return Boolean(require("../sovereignty/sovSystemRules").isSovereigntyClaimableSolarSystem(systemID)); } catch (_) { return false; }
}

function corporationsToSeed(options) {
  const corporationState = require("../corporation/corporationState");
  const { readSharedCharacterRecord } = require("../character/characterState");
  const ids = new Set((options.corporationIDs || []).map(positiveID).filter(Boolean));
  const playerBotRuntime = require("./playerBotRuntime");
  const bots = typeof playerBotRuntime.listBotProfiles === "function"
    ? playerBotRuntime.listBotProfiles()
    : playerBotRuntime.listBots();
  for (const bot of bots) {
    const character = readSharedCharacterRecord(Number(bot.characterID)) || {};
    const id = positiveID(character.corporationID ?? bot.corporationID);
    if (id) ids.add(id);
  }
  try {
    for (const session of require("../chat/sessionRegistry").getSessions()) {
      if (session && !session._playerBotActor) ids.add(positiveID(session.corporationID || session.corpid));
    }
  } catch (_) { /* sessions unavailable */ }
  return [...ids].filter((id) => id && !(corporationState.isNpcCorporationID && corporationState.isNpcCorporationID(id)) &&
    corporationState.getCorporationRecord(id)).sort((a, b) => a - b);
}

function existingNullAnchor(corporationID, structures) {
  const structureState = require("../structure/structureState");
  const world = require("../../space/worldData");
  return structures.find((entry) => positiveID(entry.ownerCorpID || entry.ownerID) === corporationID && !entry.unanchoring &&
    Number(entry.state) >= 100 && Number((world.getSolarSystemByID(entry.solarSystemID) || {}).security) <= 0 &&
    structureState.getStructureTypeByID(positiveID(entry.typeID))?.dockable);
}

function buildPlan(options = {}) {
  const map = require("./playerBotMapApiRuntime").buildStaticMap();
  const world = require("../../space/worldData");
  const corporationState = require("../corporation/corporationState");
  const structureState = require("../structure/structureState");
  const structures = (typeof structureState.peekStructures === "function" ? structureState.peekStructures() : structureState.listStructures())
    .filter((entry) => entry && !entry.destroyedAt);
  const adjacency = new Map();
  for (const [a, b] of map.links || []) {
    for (const [x, y] of [[a, b], [b, a]]) {
      if (!adjacency.has(x)) adjacency.set(x, new Set());
      adjacency.get(x).add(y);
    }
  }
  // Regions that are claimable null-sec and not held by anyone yet.
  const sovHeld = new Set();
  try {
    for (const entry of require("../sovereignty/sovState").listAllSovereigntySystemStates() || []) {
      if (positiveID(entry.allianceID) || positiveID(entry.corporationID)) sovHeld.add(positiveID(entry.solarSystemID || entry.systemID));
    }
  } catch (_) { /* no sovereignty yet */ }
  const regions = new Map();
  const systems = new Map();
  for (const [id, name, x, y, z, sec, regionID] of map.systems || []) {
    systems.set(id, { id, name, x, y, z, sec, regionID });
    if (id >= KSPACE_MAX_SYSTEM_ID) continue;
    const region = regions.get(regionID) || { regionID, name: (map.names || {})[regionID] || `Region ${regionID}`, ids: [], claimable: 0, held: 0, x: 0, y: 0, z: 0 };
    region.ids.push(id);
    region.x += x; region.y += y; region.z += z;
    if (sec <= 0 && claimable(id)) region.claimable += 1;
    if (sovHeld.has(id)) region.held += 1;
    regions.set(regionID, region);
  }
  for (const region of regions.values()) {
    region.x /= region.ids.length; region.y /= region.ids.length; region.z /= region.ids.length;
  }
  const candidateRegions = [...regions.values()].filter((region) => region.ids.length >= 15 && region.claimable / region.ids.length >= 0.8);

  const seed = normalizeSeed(options.seed);
  const random = seed ? seededRandom(seed) : null;
  const minGapJumps = normalizeGap(options.minGapJumps);
  const only = new Set((options.onlyCorporationIDs || []).map(positiveID).filter(Boolean));
  const corporations = corporationsToSeed(options).filter((id) => !only.size || only.has(id));
  const plan = [];
  const usedRegions = new Set();
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const homeScore = (region, id) => {
    const system = systems.get(id);
    if (!system || system.sec > 0 || !claimable(id)) return -1;
    const near = [...(adjacency.get(id) || [])].filter((n) => systems.get(n)?.regionID === region.regionID && systems.get(n).sec <= 0 && claimable(n));
    if (near.length < CLAIMS - 1) return -1;
    const belts = (world.getAsteroidBeltsForSystem(id) || []).length;
    return Math.min(belts, 6) * 3 + near.length * 2 + (sovHeld.has(id) ? -50 : 0);
  };
  const homeIn = (region, preferredSystemID = 0) => {
    // A corporation's own station system stays its home, sovereignty or not.
    if (preferredSystemID && systems.get(preferredSystemID)?.sec <= 0) return preferredSystemID;
    if (preferredSystemID && homeScore(region, preferredSystemID) >= 0) return preferredSystemID;
    const ranked = region.ids.map((id) => [id, homeScore(region, id)]).filter(([, s]) => s >= 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    return ranked.length ? ranked[0][0] : 0;
  };
  // Systems within the minimum gap (in jumps) of a home already planned.
  const tooClose = new Set();
  const markGap = (home) => {
    if (!minGapJumps || !home) return;
    let frontier = [home];
    tooClose.add(home);
    for (let hop = 1; hop < minGapJumps && frontier.length; hop += 1) {
      const next = [];
      for (const id of frontier) {
        for (const other of adjacency.get(id) || []) {
          if (!tooClose.has(other)) { tooClose.add(other); next.push(other); }
        }
      }
      frontier = next;
    }
  };
  const claimsAround = (home, region) => {
    const belts = (id) => (world.getAsteroidBeltsForSystem(id) || []).length + (random ? random() * 2 : 0);
    const near = [...(adjacency.get(home) || [])].filter((n) => systems.get(n)?.regionID === region.regionID && systems.get(n).sec <= 0 && claimable(n))
      .map((id) => [id, belts(id)]).sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([id]) => id);
    return [home, ...near.slice(0, CLAIMS - 1)];
  };

  // Corporations that already have a null-sec station keep that region.
  const pending = [];
  for (const corporationID of corporations) {
    const record = corporationState.getCorporationRecord(corporationID) || {};
    const entry = { corporationID, name: record.corporationName || `Corporation ${corporationID}`, allianceID: positiveID(record.allianceID), ceoID: positiveID(record.ceoID) };
    const anchor = existingNullAnchor(corporationID, structures);
    const region = anchor && regions.get(systems.get(positiveID(anchor.solarSystemID))?.regionID);
    if (region) {
      usedRegions.add(region.regionID);
      const home = homeIn(region, positiveID(anchor.solarSystemID)) || positiveID(anchor.solarSystemID);
      markGap(home);
      plan.push({ ...entry, regionID: region.regionID, regionName: region.name, homeSystemID: home, claims: claimsAround(home, region), existingRegion: true });
    } else pending.push(entry);
  }
  const free = candidateRegions.filter((region) => !usedRegions.has(region.regionID) && region.held / region.ids.length < 0.2);
  const shuffle = (list) => {
    for (let index = list.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(random() * (index + 1));
      [list[index], list[swap]] = [list[swap], list[index]];
    }
    return list;
  };
  if (random) {
    // Seeded: corporations in random order, each in a random free region at
    // a random valid home, never within the minimum gap of another home.
    shuffle(pending);
    for (const entry of pending) {
      let placed = null;
      for (const region of shuffle(free.filter((candidate) => !usedRegions.has(candidate.regionID)))) {
        const homes = region.ids.filter((id) => !tooClose.has(id) && homeScore(region, id) >= 0);
        if (!homes.length) continue;
        placed = { region, home: homes[Math.floor(random() * homes.length)] };
        break;
      }
      if (!placed) {
        plan.push({ ...entry, error: minGapJumps
          ? `No free null-sec region has a home at least ${minGapJumps} jumps from the others.`
          : "No free null-sec region is left." });
        continue;
      }
      usedRegions.add(placed.region.regionID);
      markGap(placed.home);
      plan.push({ ...entry, regionID: placed.region.regionID, regionName: placed.region.name, homeSystemID: placed.home, claims: claimsAround(placed.home, placed.region) });
    }
  } else {
    // No seed: each next region is the one farthest from those taken.
    for (const entry of pending) {
      const taken = plan.map((p) => regions.get(p.regionID)).filter(Boolean);
      const choice = free.filter((region) => !usedRegions.has(region.regionID))
        .map((region) => [region, taken.length ? Math.min(...taken.map((t) => distance(region, t))) : -region.held])
        .sort((a, b) => b[1] - a[1] || a[0].regionID - b[0].regionID)[0];
      if (!choice) { plan.push({ ...entry, error: "No free null-sec region is left." }); continue; }
      const region = choice[0];
      usedRegions.add(region.regionID);
      const home = homeIn(region);
      if (!home) { plan.push({ ...entry, regionID: region.regionID, regionName: region.name, error: "No suitable home system in the region." }); continue; }
      plan.push({ ...entry, regionID: region.regionID, regionName: region.name, homeSystemID: home, claims: claimsAround(home, region) });
    }
  }
  const names = (id) => systems.get(id)?.name || String(id);
  const missingTypes = [...new Set(STRUCTURES.flatMap((s) => s.modules).concat(["Nitrogen Fuel Block", "Rifter Blueprint"], MINERALS.map((m) => m[0])))]
    .filter((name) => !typeID(name));
  const botCounts = new Map();
  const { readSharedCharacterRecord } = require("../character/characterState");
  const planBotRuntime = require("./playerBotRuntime");
  const planBots = typeof planBotRuntime.listBotProfiles === "function"
    ? planBotRuntime.listBotProfiles()
    : planBotRuntime.listBots();
  for (const bot of planBots) {
    const id = positiveID((readSharedCharacterRecord(Number(bot.characterID)) || {}).corporationID ?? bot.corporationID);
    botCounts.set(id, (botCounts.get(id) || 0) + 1);
  }
  return {
    corporations: plan.map((entry) => ({
      ...entry,
      homeSystemName: entry.homeSystemID ? names(entry.homeSystemID) : "",
      claimNames: (entry.claims || []).map(names),
      bots: botCounts.get(entry.corporationID) || 0,
      needsAlliance: !entry.allianceID,
    })),
    package: { structures: STRUCTURES.map((s) => s.type), claims: CLAIMS, isk: CORP_ISK, fuelBlocks: FUEL_BLOCKS },
    missingTypes,
    seed,
    minGapJumps,
  };
}

// ------------------------------------------------------------ steps

function findSeeded(corporationID, role) {
  const structureState = require("../structure/structureState");
  const rows = typeof structureState.peekStructures === "function" ? structureState.peekStructures() : structureState.listStructures();
  return rows.find((entry) => entry && !entry.destroyedAt && entry.devFlags && entry.devFlags.playerBotWorldSeed &&
    positiveID(entry.devFlags.playerBotWorldSeed.corporationID) === corporationID && entry.devFlags.playerBotWorldSeed.role === role) || null;
}

async function deploymentPosition(systemID, typeIDValue, index) {
  const world = require("../../space/worldData");
  const placement = require("../structure/structureDeploymentPlacement");
  const celestials = (world.getCelestialsForSystem(systemID) || []).filter((c) => Number(c.groupID) === 7);
  const anchors = celestials.length ? celestials : (world.getCelestialsForSystem(systemID) || []);
  // Out from a planet's surface, clear of it and of everything else. There
  // is no deploying ship, so no deployment-distance offset is checked.
  // Each check rebuilds the system's obstacles, so tries are few and the
  // server gets a breather between them.
  for (let attempt = 0; attempt < Math.min(4, Math.max(1, anchors.length)); attempt += 1) {
    const pick = anchors[(index + attempt) % Math.max(1, anchors.length)] || {};
    const base = pick.position || { x: Number(pick.x) || 0, y: Number(pick.y) || 0, z: Number(pick.z) || 0 };
    const surface = Math.max(0, Number(pick.radius) || 0);
    for (const clearance of [8_000_000, 25_000_000]) {
      for (let step = 0; step < 6; step += 1) {
        await new Promise((resolve) => deps.schedule(resolve, 15));
        const angle = Math.PI * 2 * (step + index * 2) / 6;
        const distance = surface + clearance;
        const position = { x: Number(base.x || 0) + Math.round(Math.cos(angle) * distance), y: Number(base.y || 0),
          z: Number(base.z || 0) + Math.round(Math.sin(angle) * distance) };
        try {
          if (placement.validateDeploymentPlacement({ solarSystemID: systemID, typeID: typeIDValue, position }).success) return position;
        } catch (_) { /* try the next spot */ }
      }
    }
  }
  return null;
}

// Mirrors EveJS's own online automation (structureAutoState), without the
// waiting: anchor, fast-forward the timers, install the core, dock online.
// Like that automation, each action is followed by a structure tick (which
// applies the timer transitions) and a scene sync.
async function bringOnline(structureID) {
  const structureState = require("../structure/structureState");
  const { STRUCTURE_STATE, STRUCTURE_SERVICE_ID, STRUCTURE_SERVICE_STATE } = require("../structure/structureConstants");
  const settle = async (structure) => {
    if (typeof structureState.tickStructures === "function") structureState.tickStructures(Date.now());
    try {
      const space = require("../../space/runtime");
      if (structure && typeof space.syncStructureSceneState === "function") space.syncStructureSceneState(Number(structure.solarSystemID));
    } catch (_) { /* no scene loaded */ }
    await new Promise((resolve) => deps.schedule(resolve, 25));
  };
  for (let step = 0; step < 24; step += 1) {
    const structure = structureState.getStructureByID(structureID, { refresh: false });
    if (!structure || structure.destroyedAt) throw new Error("structure vanished while coming online");
    const current = Number(structure.state) || 0;
    const docking = Number(structure.serviceStates && structure.serviceStates[String(STRUCTURE_SERVICE_ID.DOCKING)]);
    if (current === STRUCTURE_STATE.SHIELD_VULNERABLE && docking === STRUCTURE_SERVICE_STATE.ONLINE) return structure;
    let result;
    if (current === STRUCTURE_STATE.UNANCHORED) result = structureState.startAnchoring(structureID);
    else if (current === STRUCTURE_STATE.ANCHOR_VULNERABLE) result = structureState.fastForwardStructure(structureID, 7 * 24 * 3600);
    else if (current === STRUCTURE_STATE.ANCHORING || current === STRUCTURE_STATE.ONLINING_VULNERABLE) {
      if (structure.hasQuantumCore !== true) result = structureState.setStructureQuantumCoreInstalled(structureID, true);
      else if (current === STRUCTURE_STATE.ONLINING_VULNERABLE && docking !== STRUCTURE_SERVICE_STATE.ONLINE) {
        result = structureState.setStructureServiceState(structureID, STRUCTURE_SERVICE_ID.DOCKING, STRUCTURE_SERVICE_STATE.ONLINE);
      } else result = structureState.fastForwardStructure(structureID, 7 * 24 * 3600);
    } else if (current === STRUCTURE_STATE.SHIELD_VULNERABLE) {
      result = structureState.setStructureServiceState(structureID, STRUCTURE_SERVICE_ID.DOCKING, STRUCTURE_SERVICE_STATE.ONLINE);
    } else throw new Error(`structure is in state ${current}, which the seed cannot advance`);
    if (result && result.success === false) throw new Error(result.errorMsg || "structure state change refused");
    await settle(structure);
  }
  const last = structureState.getStructureByID(structureID, { refresh: false }) || {};
  throw new Error(`structure did not come online (state ${last.state}, core ${last.hasQuantumCore === true})`);
}

function grant(ownerID, locationID, flagID, entries, receiptKey) {
  const itemStore = require("../inventory/itemStore");
  const grants = entries.map(([itemType, quantity, options]) => ({ itemType, quantity, options: options || {} }));
  const result = typeof itemStore.grantItemsToOwnerLocationIdempotent === "function"
    ? itemStore.grantItemsToOwnerLocationIdempotent(ownerID, locationID, flagID, grants, { receiptKey })
    : itemStore.grantItemsToOwnerLocation(ownerID, locationID, flagID, grants);
  if (!result || result.success === false) throw new Error(result && result.errorMsg || "item grant refused");
  return result;
}

function fitAndFuel(entry, spec, structureID) {
  const modules = require("../structure/structureServiceModules");
  const itemStore = require("../inventory/itemStore");
  const fuel = typeID("Nitrogen Fuel Block");
  if (fuel) grant(entry.corporationID, structureID, modules.STRUCTURE_FUEL_BAY_FLAG, [[fuel, FUEL_BLOCKS]], `world-seed:fuel:${structureID}`);
  spec.modules.forEach((name, index) => {
    const moduleTypeID = typeID(name);
    if (!moduleTypeID) return;
    const flag = modules.STRUCTURE_SERVICE_SLOT_FLAGS[index];
    grant(entry.corporationID, structureID, flag, [[moduleTypeID, 1, { singleton: 1 }]], `world-seed:module:${structureID}:${flag}`);
  });
  for (const module of modules.listFittedStructureServiceModules(structureID) || []) {
    const item = itemStore.findItemById(Number(module.itemID)) || module;
    try { modules.tryAutoOnlineFittedStructureServiceModule(structureID, item); } catch (error) { note(`${entry.name}: ${name(item)} did not online (${error.message})`); }
  }
  function name(item) { return String(item.itemName || item.typeName || item.typeID); }
}

async function seedStructures(entry) {
  const structureState = require("../structure/structureState");
  entry.structures = entry.structures || {};
  for (const [index, spec] of STRUCTURES.entries()) {
    let structure = findSeeded(entry.corporationID, spec.role);
    if (!structure) {
      const placedAt = Date.now();
      const position = await deploymentPosition(entry.homeSystemID, spec.typeID, index);
      timing(`${entry.name}: placing the ${spec.type}`, placedAt);
      if (!position) throw new Error(`no legal spot for the ${spec.type} in ${entry.homeSystemName}`);
      const result = structureState.seedStructureForSession(null, spec.type, {
        ownerCorpID: entry.corporationID,
        allianceID: entry.allianceID || null,
        solarSystemID: entry.homeSystemID,
        position,
        name: `${entry.homeSystemName} - ${entry.name.slice(0, 24)} ${spec.role === "headquarters" ? "HQ" : spec.role === "industry" ? "Works" : "Refinery"}`,
        devFlags: { playerBotWorldSeed: { corporationID: entry.corporationID, role: spec.role } },
      });
      if (!result || result.success === false) throw new Error(result && result.errorMsg || "structure creation refused");
      structure = result.data;
    }
    const structureID = positiveID(structure.structureID || structure.itemID);
    await bringOnline(structureID);
    fitAndFuel(entry, spec, structureID);
    entry.structures[spec.role] = structureID;
  }
  // The Astrahus is the corporation's headquarters for its bots.
  const hq = entry.structures.headquarters;
  const { headquartersStructureDevFlags } = require("./playerBotPiWorkPolicy");
  structureState.updateStructureRecord(hq, (current) => ({ ...current, devFlags: headquartersStructureDevFlags(current.devFlags, entry.corporationID) }));
  try { require("./playerBotCorpCommands").runCorporationCommand(entry.corporationID, "hq-set", { target: hq }); } catch (error) { note(`${entry.name}: HQ not saved (${error.message})`); }
}

function seedAlliance(entry) {
  if (entry.allianceID) return;
  const corporationState = require("../corporation/corporationState");
  const base = entry.name.replace(/[^A-Za-z0-9 ]/g, "").trim().slice(0, 40) || `Corporation ${entry.corporationID}`;
  // Short names must be unique: try initials, then letters with a number.
  const letters = base.replace(/[^A-Z]/gi, "").toUpperCase() || "SEED";
  const initials = base.split(/\s+/).map((word) => word[0] || "").join("").toUpperCase();
  const candidates = [initials.slice(0, 5), `${letters.slice(0, 3)}D`, ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${letters.slice(0, 3)}${n}`)]
    .filter((name, i, list) => name.length >= 2 && list.indexOf(name) === i);
  let result = null;
  for (const shortName of candidates) {
    result = corporationState.createCustomAllianceForCorporation(entry.ceoID, entry.corporationID, `${base} Dominion`, { shortName });
    if (!result || result.errorMsg !== "ALLIANCE_SHORT_NAME_TAKEN") break;
  }
  if (!result || result.success === false) throw new Error(result && result.errorMsg || "alliance creation refused");
  entry.allianceID = positiveID(corporationState.getCorporationRecord(entry.corporationID)?.allianceID) ||
    positiveID(result.data && (result.data.allianceID || result.data));
  if (!entry.allianceID) throw new Error("alliance was not recorded on the corporation");
}

function seedSovereignty(entry) {
  const sov = require("../sovereignty/sovGmState");
  const held = new Map();
  try {
    for (const row of require("../sovereignty/sovState").listAllSovereigntySystemStates() || []) {
      held.set(positiveID(row.solarSystemID || row.systemID), [positiveID(row.allianceID), positiveID(row.corporationID)]);
    }
  } catch (_) { /* none yet */ }
  for (const systemID of entry.claims) {
    const owner = held.get(systemID);
    if (owner && (owner[0] === entry.allianceID || owner[1] === entry.corporationID)) continue; // already ours
    if (owner && (owner[0] || owner[1])) { note(`${entry.name}: ${systemID} already has sovereignty; left alone`); continue; }
    const result = sov.captureSystemForOwner(systemID, entry.allianceID, entry.corporationID);
    if (!result || result.success === false) note(`${entry.name}: sovereignty in ${systemID} refused (${result && result.errorMsg})`);
  }
}

function seedClaims(entry) {
  const territory = require("./playerBotTerritoryClaimsRuntime");
  const held = territory.getClaims()[entry.corporationID] || [];
  const owned = new Set(territory.ownedSystems(entry.corporationID));
  for (const systemID of entry.claims) {
    if (held.includes(systemID) || owned.has(systemID)) continue; // held by sovereignty already counts as taken
    const result = territory.claim(entry.corporationID, systemID);
    if (!result.success) note(`${entry.name}: claim ${systemID} refused (${result.message})`);
  }
}

async function seedWallet(entry) {
  const wallet = require("../corporation/corpWalletState");
  const result = await wallet.adjustCorporationWalletDivisionBalanceAsync(entry.corporationID, 1000, CORP_ISK, {
    description: "World seed starting funds", idempotencyKey: `world-seed:isk:${entry.corporationID}`,
  });
  if (result && result.success === false) throw new Error(result.errorMsg || "wallet credit refused");
}

function queueMoves(entry) {
  const { readSharedCharacterRecord } = require("../character/characterState");
  let controlled = new Set();
  try { controlled = new Set([...require("./playerBotCapacityRuntime").getHumanControlledBotIDs()].map(Number)); } catch (_) { controlled = new Set(); }
  const moveBotRuntime = require("./playerBotRuntime");
  const moveBots = typeof moveBotRuntime.listBotProfiles === "function"
    ? moveBotRuntime.listBotProfiles()
    : moveBotRuntime.listBots();
  for (const bot of moveBots) {
    const characterID = Number(bot.characterID);
    const character = readSharedCharacterRecord(characterID) || {};
    if (positiveID(character.corporationID ?? bot.corporationID) !== entry.corporationID || controlled.has(characterID)) continue;
    const role = STRUCTURE_FOR_SPECIALTY[bot.specialty] || "headquarters";
    const target = entry.structures[role] || entry.structures.headquarters;
    state.queue.push({
      characterID,
      characterName: character.characterName || bot.characterName || `Bot ${characterID}`,
      target,
      corporationID: entry.corporationID,
    });
  }
}

// Each pilot gets the next ship on its role's ladder: the hull and parts go
// into its hangar where it now docks, and an upgrade boards and fits them.
const SHIP_ROLE_FOR_SPECIALTY = { mining: "mining", security: "security", piracy: "piracy", sovereignty: "sovereignty", trade: "trade" };

function outfitBot(job) {
  const botRuntime = require("./playerBotRuntime");
  const bot = typeof botRuntime.getBotByCharacterID === "function"
    ? botRuntime.getBotByCharacterID(job.characterID)
    : botRuntime.listBots().find((entry) => Number(entry.characterID) === job.characterID);
  const role = bot && SHIP_ROLE_FOR_SPECIALTY[bot.specialty];
  if (!role) return false;
  const operations = require("./playerBotOperationRuntime");
  const current = typeof operations.peekOperation === "function"
    ? operations.peekOperation(job.characterID)
    : operations.getOperation(job.characterID);
  if (current && current.worldSeed === true && ["active", "holding"].includes(current.status)) {
    scheduleStep(job.characterID); // an earlier run's upgrade: just make sure it is stepped
    return false;
  }
  if (operations.hasActiveOperation(job.characterID)) {
    try { operations.stopOperation(job.characterName); } catch (_) { /* the upgrade start reports it */ }
  }
  if (typeof operations.planSeededShipUpgrade !== "function") return false;
  const rung = operations.planSeededShipUpgrade(bot.characterName, role);
  if (!rung) return false;
  const itemStore = require("../inventory/itemStore");
  const hangar = itemStore.ITEM_FLAGS ? itemStore.ITEM_FLAGS.HANGAR : 4;
  const counts = new Map();
  for (const typeID of [...(rung.moduleTypeIDs || []), ...(rung.droneTypeIDs || []), ...(rung.cargoTypeIDs || [])]) {
    counts.set(Number(typeID), (counts.get(Number(typeID)) || 0) + 1);
  }
  grant(job.characterID, job.target, hangar, [[rung.hullTypeID, 1, { singleton: 1 }], ...[...counts].map(([typeID, n]) => [typeID, n])],
    `world-seed:ship:${job.characterID}:${rung.hullTypeID}`);
  const result = operations.startSeededShipUpgrade(bot.characterName, role, rung, job.target);
  if (!result.success) throw new Error(result.message);
  scheduleStep(job.characterID);
  return true;
}

// Operations advance through one step job per pilot; a new operation needs one.
function scheduleStep(characterID) {
  try {
    const autonomy = require("./playerBotAutonomyRuntime");
    const ensure = autonomy.ensureActiveBotStep || (autonomy._testing && autonomy._testing.ensureActiveBotStep);
    if (typeof ensure === "function") Promise.resolve(ensure(characterID)).catch(() => {});
  } catch (_) { /* the pilot's next think schedules it */ }
}

function moveBot(job) {
  const botRuntime = require("./playerBotRuntime");
  const bot = typeof botRuntime.getBotByCharacterID === "function"
    ? botRuntime.getBotByCharacterID(job.characterID)
    : botRuntime.listBots().find((entry) => Number(entry.characterID) === job.characterID);
  if (!bot) return;
  const { readSharedCharacterRecord } = require("../character/characterState");
  if (positiveID((readSharedCharacterRecord(job.characterID) || {}).structureID) === job.target) return; // already home
  const operations = require("./playerBotOperationRuntime");
  if (operations.hasActiveOperation(job.characterID)) {
    try { operations.stopOperation(job.characterName); } catch (_) { /* moved anyway */ }
  }
  const session = require("./playerBotSpaceRuntime").getActorSession(bot);
  const result = require("../../space/transitions").jumpSessionToDockableLocation(session, job.target);
  if (result && result.success === false) throw new Error(result.errorMsg || "move refused");
}

async function seedOrdersAndJobs(entry) {
  const { readSharedCharacterRecord } = require("../character/characterState");
  const itemStore = require("../inventory/itemStore");
  const hangar = itemStore.ITEM_FLAGS ? itemStore.ITEM_FLAGS.HANGAR : 4;
  const orderBotRuntime = require("./playerBotRuntime");
  const members = typeof orderBotRuntime.listBotProfiles === "function"
    ? orderBotRuntime.listBotProfiles().reduce((acc, profile) => {
        const characterID = Number(profile.characterID);
        const character = readSharedCharacterRecord(characterID) || {};
        if (positiveID(character.corporationID ?? profile.corporationID) === entry.corporationID) {
          acc.push({
            ...profile,
            characterName: character.characterName || profile.characterName || `Bot ${characterID}`,
            corporationID: entry.corporationID,
          });
        }
        return acc;
      }, [])
    : orderBotRuntime.listBots().filter((bot) =>
        positiveID((readSharedCharacterRecord(Number(bot.characterID)) || {}).corporationID ?? bot.corporationID) === entry.corporationID);
  const at = (bot, structureID) => positiveID((readSharedCharacterRecord(Number(bot.characterID)) || {}).structureID) === structureID;
  const trade = require("./playerBotTradeRuntime");
  const economy = require("./playerBotEconomyRuntime");
  const price = (id, fallback) => Number(economy.getJitaReferencePrice?.(id)) || fallback;
  // Market: traders list minerals for sale and keep bids at the headquarters.
  const traders = members.filter((bot) => at(bot, entry.structures.headquarters))
    .sort((a, b) => Number(b.specialty === "trade") - Number(a.specialty === "trade")).slice(0, ORDER_TRADERS);
  for (const bot of traders) {
    const tritanium = typeID("Tritanium");
    const pyerite = typeID("Pyerite");
    try {
      grant(bot.characterID, entry.structures.headquarters, hangar, [[tritanium, 200_000], [pyerite, 80_000]], `world-seed:stock:${bot.characterID}`);
      const stacks = require("./playerBotInventoryRuntime").listHangar(bot, entry.structures.headquarters) || [];
      for (const stack of stacks.filter((s) => [tritanium, pyerite].includes(Number(s.typeID)))) {
        await trade.listSellOrder(bot.characterName, stack.itemID, null, Math.round(price(Number(stack.typeID), 6) * 1.05 * 100) / 100, 30);
      }
      for (const [name, units, fallback] of [["Isogen", 20_000, 60], ["Nocxium", 5_000, 400]]) {
        await trade.placeBuyOrder(bot.characterName, typeID(name), units, Math.round(price(typeID(name), fallback) * 0.9 * 100) / 100, 30);
      }
    } catch (error) { note(`${entry.name}: market orders for ${bot.characterName} failed (${error.message})`); }
  }
  // Industry: builders get a Rifter blueprint and minerals at the Raitaru.
  const builders = members.filter((bot) => at(bot, entry.structures.industry))
    .sort((a, b) => Number(b.specialty === "industry") - Number(a.specialty === "industry")).slice(0, JOB_BUILDERS);
  for (const bot of builders) {
    try {
      grant(bot.characterID, entry.structures.industry, hangar,
        [[typeID("Rifter Blueprint"), 1, { singleton: 1 }], ...MINERALS.map(([name, quantity]) => [typeID(name), quantity])],
        `world-seed:industry:${bot.characterID}`);
      const blueprint = (require("./playerBotInventoryRuntime").listHangar(bot, entry.structures.industry) || [])
        .find((s) => Number(s.typeID) === typeID("Rifter Blueprint"));
      if (blueprint) require("./playerBotIndustryRuntime").setAutoManufacturingPolicy(bot.characterName, blueprint.itemID, 5, 50_000_000);
    } catch (error) { note(`${entry.name}: manufacturing for ${bot.characterName} failed (${error.message})`); }
  }
}

// ------------------------------------------------------------ the run

function timing(label, startedAt) {
  const ms = Date.now() - startedAt;
  if (ms > 2000) try { deps.log().info(`[PlayerBots] World seed: ${label} took ${ms} ms.`); } catch (_) { /* best effort */ }
}

function note(message) {
  state.errors = [...(state.errors || []), String(message).slice(0, 240)].slice(-200);
  try { deps.log().warn(`[PlayerBots] World seed: ${message}`); } catch (_) { /* logging is best effort */ }
}

const STEPS = ["alliance", "structures", "sovereignty", "claims", "wallet"];

async function runCorporationSteps() {
  for (const entry of Object.values(state.corporations)) {
    if (entry.error) continue;
    for (const step of STEPS) {
      if (entry.done[step]) continue;
      state.step = `${entry.name}: ${step}`;
      const stepStartedAt = Date.now();
      try {
        if (step === "alliance") { if (state.options.sovereignty) seedAlliance(entry); }
        else if (step === "structures") await seedStructures(entry);
        else if (step === "sovereignty") { if (state.options.sovereignty && entry.allianceID) seedSovereignty(entry); }
        else if (step === "claims") seedClaims(entry);
        else if (step === "wallet") await seedWallet(entry);
        entry.done[step] = true;
        timing(`${entry.name}: ${step}`, stepStartedAt);
      } catch (error) {
        note(`${entry.name}: ${step} failed (${error.message})`);
        if (step === "structures") { entry.error = error.message; break; }
      }
      await saveDurable();
      await new Promise((resolve) => deps.schedule(resolve, 20)); // let the server breathe between steps
    }
  }
}

async function runMoves() {
  state.queue = [];
  for (const entry of Object.values(state.corporations)) if (!entry.error && entry.structures) queueMoves(entry);
  state.toMove = state.queue.length;
  state.moved = 0;
  while (state.queue.length) {
    state.step = `Moving bots into their structures (${state.moved} of ${state.toMove})`;
    let batchOps = null;
    if (state.options.ships) {
      try { batchOps = require("./playerBotOperationRuntime"); } catch (_) { batchOps = null; }
      if (batchOps && typeof batchOps.beginFlushBatch === "function") batchOps.beginFlushBatch();
    }
    try {
      for (const job of state.queue.splice(0, MOVE_BATCH)) {
        try {
          moveBot(job);
          if (state.options.ships && outfitBot(job)) state.outfitted = (state.outfitted || 0) + 1;
        } catch (error) { if ((state.errors || []).length < 150) note(`${job.characterName}: ${error.message}`); }
        state.moved += 1;
      }
    } finally {
      if (batchOps) {
        if (typeof batchOps.endFlushBatchDurable === "function") await batchOps.endFlushBatchDurable();
        else if (typeof batchOps.endFlushBatch === "function") batchOps.endFlushBatch();
      }
    }
    if (state.moved % 200 < MOVE_BATCH) await saveDurable();
    await new Promise((resolve) => deps.schedule(resolve, BATCH_DELAY_MS));
  }
}

async function run() {
  try {
    await runCorporationSteps();
    if (state.options.moveBots) await runMoves();
    if (state.options.ordersAndJobs) {
      for (const entry of Object.values(state.corporations)) {
        if (entry.error || entry.done.market || !entry.structures) continue;
        state.step = `${entry.name}: market orders and jobs`;
        await seedOrdersAndJobs(entry);
        entry.done.market = true;
        await saveDurable();
      }
    }
    try {
      const configuration = require("./playerBotConfigurationRuntime");
      if (Number(configuration.getSettings().riskTolerance) < 2) configuration.updateSettings({ riskTolerance: 2 });
    } catch (error) { note(`risk tolerance not raised (${error.message})`); }
    state.status = "finished";
  } catch (error) {
    note(`run stopped (${error.message})`);
    state.status = "failed";
  }
  state.finishedAt = new Date().toISOString();
  state.step = "";
  await saveDurable();
  try { deps.log().info(`[PlayerBots] World seed ${state.status}: ${Object.keys(state.corporations).length} corporations, ${state.moved || 0} bots moved, ${(state.errors || []).length} notes.`); } catch (_) { /* best effort */ }
}

function startSeed(options = {}) {
  load();
  if (isRunning()) return { success: false, message: "A world seed is already running." };
  if (options.confirmation !== "SEED NEW EDEN") return { success: false, message: "Type SEED NEW EDEN to confirm." };
  // The seed the preview showed (passed back by the dashboard), else the
  // stored next seed. Seed 0 keeps the fixed plan.
  const seed = options.seed === 0 ? 0 : normalizeSeed(options.seed) || nextSeed();
  const refresh = options.refresh === true;
  const minGapJumps = normalizeGap(options.minGapJumps ?? state.minGapJumps);
  const plan = buildPlan({ ...options, seed, minGapJumps });
  if (plan.missingTypes.length) return { success: false, message: `These item types are missing from the static data: ${plan.missingTypes.join(", ")}.` };
  const previous = state.corporations || {};
  const trial = (options.onlyCorporationIDs || []).length > 0;
  const keptNextSeed = normalizeSeed(state.nextSeed) || seed || randomSeed();
  state = {
    status: "running",
    startedAt: new Date().toISOString(),
    seed,
    nextSeed: keptNextSeed,
    minGapJumps,
    options: { sovereignty: options.sovereignty !== false, moveBots: options.moveBots !== false,
      ships: options.ships === undefined ? options.moveBots !== false : options.ships !== false,
      ordersAndJobs: options.ordersAndJobs !== false, refresh },
    // A trial run for some corporations keeps the others' earlier results.
    corporations: trial ? { ...previous } : {},
    errors: [],
    queue: [],
  };
  let replanned = 0;
  for (const entry of plan.corporations) {
    const before = previous[entry.corporationID];
    // A repeated run keeps what an earlier run finished for the corporation.
    // A refresh plans again (with this seed) every corporation that has no
    // seeded structures yet, including ones that failed or were planned but
    // never built; what exists in the game (structures, claims, ISK paid)
    // is never undone or paid twice.
    const keep = before && !before.error && (!refresh || (before.done && before.done.structures));
    if (before && !keep) replanned += 1;
    state.corporations[entry.corporationID] = keep
      ? { ...before, done: before.done || {} }
      : { ...entry, done: {} };
  }
  save();
  deps.schedule(() => { run().catch((error) => note(`run crashed (${error.message})`)); }, 50);
  return { success: true,
    message: `Seeding ${plan.corporations.length} corporations${seed ? ` with seed ${seed}` : ""}${refresh ? `; ${replanned} planned again` : ""}.`,
    status: getStatus() };
}

module.exports = {
  CONFIRMATION: "SEED NEW EDEN",
  buildPlan,
  startSeed,
  getStatus,
  isRunning,
  nextSeed,
  rerollSeed,
  _testing: { setDeps: (next) => { deps = { ...defaultDeps(), ...next }; state = null; }, bringOnline, STRUCTURES, seededRandom, normalizeSeed, normalizeGap },
};
