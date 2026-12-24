"use strict";

// Exploration pilots: choosing a system worth a trip, walking a wormhole chain
// (scan every signature, run the data and relic sites, take the next hole,
// repeat), heading home once the haul is worth it, dropping it off by the
// corporation's rules, carrying filaments, being stranded behind a collapsed
// hole, and the corporation's wormhole map.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const root = path.join(__dirname, "../integration/server/server/src/services/playerbots");
const exploration = require(path.join(root, "playerBotExplorationRuntime.js"));
const orders = require(path.join(root, "playerBotCorpOrdersRuntime.js"));
const priorities = require(path.join(root, "playerBotWorkPriorityRuntime.js"));

const { deps } = exploration._testing;

// A small universe: 1 (base, high-sec) - 2 (low-sec) - 3 (null-sec, no
// station); 4 is null-sec with a station, off the gate map. Wormholes: pair 10
// from system 2 into C3 system 31000001, which has a static (pair 11) on to
// C5 system 31000002, which leads on to 31000003 (pair 12).
const SYSTEMS = {
  1: { solarSystemID: 1, solarSystemName: "Base", security: 0.9, regionID: 10000002, regionName: "The Forge" },
  2: { solarSystemID: 2, solarSystemName: "Lowton", security: 0.3, regionID: 10000002, regionName: "The Forge" },
  3: { solarSystemID: 3, solarSystemName: "Nullby", security: -0.2, regionID: 10000060, regionName: "Delve" },
  4: { solarSystemID: 4, solarSystemName: "Farnull", security: -0.5, regionID: 10000060, regionName: "Delve" },
  31000001: { solarSystemName: "J100001", security: -1 },
  31000002: { solarSystemName: "J100002", security: -1 },
  31000003: { solarSystemName: "J100003", security: -1 },
};
const GATES = { 1: [2], 2: [1, 3], 3: [2] };
const STATIONS = { 1: 60001, 2: 60002, 4: 60004 };
const STATION_SYSTEM = { 60001: 1, 60002: 2, 60004: 4 };
const FILAMENT = 53977;
const DATACORE = 20171;
const RELIC = 30018;
let pairs = [];
let instances = {};
let saved = null;
let granted = [];
let transfers = [];
let cargo = [];
let wallet = 0;
let jumps = [];
let watched = new Set();
let prices = {};
let now = 1_000_000_000;
let character = {};

function pair(pairID, source, destination, extra = {}) {
  return {
    pairID, kind: "static", sourceSystemID: source, destinationSystemID: destination,
    sourceCode: "D845", destinationCode: "K162",
    stabilityLabel: "Stable", ageLabel: "Fresh", maxShipJumpMassLabel: "Battleship",
    remainingMass: 5e9, totalMass: 5e9, expiresAtMs: now + 20 * 3_600_000,
    sourceEndpointID: pairID * 10 + 1, destinationEndpointID: pairID * 10 + 2, ...extra,
  };
}

function install(levels = { Astrometrics: 5, Hacking: 5, Archaeology: 5, Survey: 5 }) {
  exploration._testing.reset();
  saved = null;
  granted = [];
  transfers = [];
  cargo = [];
  wallet = 10_000_000;
  jumps = [];
  watched = new Set();
  prices = {};
  character = { shipID: 9001, corporationID: 77, stationID: 60001, solarSystemID: 1 };
  pairs = [pair(10, 2, 31000001), pair(11, 31000001, 31000002), pair(12, 31000002, 31000003)];
  instances = {
    2: [
      { instanceID: 501, siteKind: "signature", siteFamily: "data", difficulty: 1, metadata: { label: "Central Guristas Survey Site" } },
      { instanceID: 502, siteKind: "signature", siteFamily: "relic", difficulty: 3, metadata: { label: "Ruined Sansha Temple Site" } },
      { instanceID: 503, siteKind: "anomaly", siteFamily: "combat", difficulty: 2, metadata: { label: "Guristas Hideaway" } },
      { instanceID: 504, siteKind: "signature", siteFamily: "data", instanceScope: "private", metadata: { label: "Mission pocket" } },
    ],
    31000001: [{ instanceID: 601, siteKind: "anomaly", siteFamily: "combat", metadata: { label: "Sleeper Perimeter" } }],
    31000002: [{ instanceID: 701, siteKind: "signature", siteFamily: "data", difficulty: 2, metadata: { label: "Unsecured Frontier Database" } }],
  };
  const skillByName = { Astrometrics: 1, "Astrometric Rangefinding": 2, "Astrometric Pinpointing": 3, "Astrometric Acquisition": 4, Hacking: 5, Archaeology: 6, Survey: 7 };
  const skillMap = new Map(Object.entries(levels).map(([name, level]) => [skillByName[name], { trainedSkillLevel: level }]));
  Object.assign(deps, {
    worldData: () => ({
      getSolarSystemByID: (id) => SYSTEMS[id] || null,
      getSolarSystems: () => Object.values(SYSTEMS),
      getStationsForSystem: (id) => (STATIONS[id] ? [{ stationID: STATIONS[id] }] : []),
      getStationByID: (id) => (STATION_SYSTEM[id] ? { solarSystemID: STATION_SYSTEM[id] } : null),
      getCelestialsForSystem: (id) => (id > 31_000_000 ? [{ itemID: 40000001, groupID: 7, itemName: "J Planet I", position: { x: 1e11, y: 0, z: 0 } }] : []),
    }),
    quiet: () => ({ _testing: { neighbours: (id) => GATES[id] || [] } }),
    homeBase: () => ({ getHomeBase: () => null }),
    chain: () => ({ getPlan: () => ({ hubStationID: 60001, officeID: 7001 }) }),
    itemTypes: () => ({
      resolveItemByName: (name) => (name === "Noise-5 'Needlejack' Filament"
        ? { success: true, match: { typeID: FILAMENT, volume: 0.1 } }
        : { success: true, match: { typeID: skillByName[name] } }),
      resolveItemByTypeID: (typeID) => ({ typeID, basePrice: prices[typeID] || 0 }),
    }),
    skills: () => ({ getCharacterSkillMap: () => skillMap }),
    character: () => ({ getCharacterRecord: () => character }),
    economy: () => ({ getJitaReferencePrice: (typeID) => (typeID === FILAMENT ? 100_000 : 0) }),
    wallet: () => ({
      getCharacterWallet: () => ({ balance: wallet }),
      adjustCharacterBalanceAsync: async (characterID, amount) => { wallet += amount; return { success: true }; },
    }),
    space: () => ({ getActorSession: () => ({ characterID: 1 }) }),
    fidelity: () => ({ shouldSimulate: (systemID) => !watched.has(systemID) }),
    transitions: () => ({
      jumpSessionToStation: (session, stationID) => { jumps.push({ stationID }); character = { ...character, stationID, solarSystemID: STATION_SYSTEM[stationID] }; return { success: true }; },
      jumpSessionToSolarSystem: (session, systemID, options) => { jumps.push({ systemID, spawn: options.spawnStateOverride }); character = { ...character, stationID: 0, solarSystemID: systemID }; return { success: true }; },
    }),
    targetIds: () => ({ encodeTargetID: (family, systemID, seed) => `${family[0].toUpperCase()}${systemID}-${seed}` }),
    universe: () => ({ scheduleSystemUniversePersistentSitesReconcile: () => ({ success: true }), getSystemUniverseReconcileJob: () => null }),
    deposit: () => ({ isEnabled: () => false }),
    hangars: () => ({ prepareDeposit: async () => null }),
    dungeons: () => ({ listActiveInstancesBySystem: (id) => instances[id] || [] }),
    dungeonAuthority: () => ({ getTemplateByIDReadOnly: () => null }),
    loot: () => ({
      rollTieredContainerLoot: ({ profileKey }) => [{ itemType: { typeID: profileKey === "pirate_data_loot" ? DATACORE : RELIC }, quantity: 2, options: null }],
    }),
    wormholes: () => ({ listPairViews: () => pairs }),
    wormholeAuthority: () => ({
      getSystemClassID: (id) => (id === 31000002 ? 5 : id > 31_000_000 ? 3 : SYSTEMS[id] && SYSTEMS[id].security >= 0.45 ? 7 : SYSTEMS[id] && SYSTEMS[id].security > 0 ? 8 : 9),
      getCodeTypeRecord: (code) => (code === "D845" ? { code: "D845", targetClassID: 7, lifetimeMinutes: 1440, maxStableMass: 5e9, maxJumpMass: 375e6 } : null),
      listStaticSlotsForSystem: (id) => (id === 31000001 ? [{ code: "D845", targetClassID: 7, lifetimeMinutes: 1440, maxJumpMass: 375e6 }] : []),
      getSystemAuthority: (id) => (id === 31000001 ? { environmentName: "Pulsar" } : null),
    }),
    bots: () => ({ listBots: () => [{ characterID: 1, characterName: "Scout One", specialty: "exploration", corporationID: 77 }] }),
    itemStore: () => ({
      ITEM_FLAGS: { HANGAR: 4, CARGO_HOLD: 5 },
      grantItemsToCharacterLocation: (characterID, locationID, flag, grants) => { granted.push(...grants); return { success: true }; },
      grantItemsToOwnerLocation: (characterID, locationID, flag, grants) => {
        for (const grant of grants) cargo.push({ itemID: 7000 + cargo.length, typeID: grant.itemType, stacksize: grant.quantity });
        return { success: true };
      },
      consumeInventoryItemQuantity: (itemID, quantity) => {
        const stack = cargo.find((item) => item.itemID === itemID);
        if (!stack || stack.stacksize < quantity) return { success: false };
        stack.stacksize -= quantity;
        cargo = cargo.filter((item) => item.stacksize > 0);
        return { success: true };
      },
      listCharacterItems: (characterID, options = {}) => (options.flagID === 5 ? cargo.map((item) => ({ ...item }))
        : granted.map((grant, index) => ({ itemID: 8000 + index, typeID: grant.itemType }))),
      transferItemToOwnerLocationIdempotent: (itemID, owner, location, flag) => { transfers.push({ itemID, owner, location, flag }); return { success: true }; },
    }),
    repo: () => ({
      ensureTable() {},
      read: () => (saved ? { success: true, data: JSON.parse(JSON.stringify(saved)) } : { success: false }),
      write: (table, path, data) => { saved = JSON.parse(JSON.stringify(data)); return { success: true }; },
    }),
    random: () => 0.01,
    now: () => now,
  });
}

const scout = { characterID: 1, characterName: "Scout One", specialty: "exploration", corporationID: 77 };

function kit(log, extra = {}) {
  return {
    inventory: { FLAG_CARGO: 5, unloadCargo: () => { log.push("unload"); } },
    travelToStation: async (operation, bot, stationID) => {
      log.push(`travel:${stationID}`);
      character = { ...character, stationID, solarSystemID: STATION_SYSTEM[stationID] };
      return null;
    },
    record: (operation, text) => log.push(text),
    save: () => {},
    block: () => {},
    finish: (operation, text) => { operation.status = "completed"; log.push(text); return { done: true }; },
    ...extra,
  };
}

function newTrip(operationID) {
  const plan = exploration.chooseExploration(scout);
  return { operationID, corporationID: 77, characterID: 1, kind: "explore", status: "active", stage: "start", ...plan };
}

// Step the trip, moving the clock on by the delay each step asks for, until
// `until` holds.
async function run(operation, log, until, extra = {}) {
  for (let step = 0; step < 400; step += 1) {
    if (until(operation)) return operation;
    const result = await exploration.advance(operation, scout, kit(log, extra));
    now += Math.max(1_000, Number(result && result.delayMs) || 60_000);
  }
  assert.fail(`the trip never reached the expected point (stage ${operation.stage})`);
  return operation;
}

const done = (operation) => operation.status === "completed";
const strandingOff = () => { process.env.EVEJS_PLAYER_BOTS_EXPLORE_STRANDING = "0"; };
test.afterEach(() => {
  for (const name of ["EVEJS_PLAYER_BOTS_EXPLORE_STRANDING", "EVEJS_PLAYER_BOTS_EXPLORE_CHAIN_DEPTH", "EVEJS_PLAYER_BOTS_EXPLORE_FILAMENTS", "EVEJS_PLAYER_BOTS_EXPLORE_RETURN_ISK", "EVEJS_PLAYER_BOTS_EXPLORATION"]) delete process.env[name];
});

test("only explorers get exploration trips, and the switch turns them off", () => {
  install();
  assert.equal(exploration.chooseExploration({ ...scout, specialty: "trade" }), null);
  process.env.EVEJS_PLAYER_BOTS_EXPLORATION = "0";
  assert.equal(exploration.chooseExploration(scout), null);
});

test("a trip goes to the system with uncharted wormholes and sites to hack, based from a station", () => {
  install();
  const plan = exploration.chooseExploration(scout);
  assert.equal(plan.targetSystemID, 2);
  assert.equal(plan.siteStationID, 60002);
  assert.equal(plan.baseStationID, 60001);
  assert.equal(plan.officeID, 7001);
  assert.deepEqual(plan.expected, { wormholes: 1, sites: 2 });
  // Claimed for this pilot: another explorer goes elsewhere (or nowhere).
  const other = exploration.chooseExploration({ ...scout, characterID: 2 });
  assert.notEqual(other && other.targetSystemID, 2);
});

test("an explorer walks the chain: scans every signature, runs the data and relic sites, takes the next hole, repeats", async () => {
  install();
  strandingOff();
  const operation = newTrip("op-1");
  const log = [];
  await run(operation, log, done);
  assert.deepEqual(operation.walk.visited, [2, 31000001, 31000002, 31000003]);
  assert.deepEqual(operation.walk.path.map((hop) => [hop.from, hop.to]), [[2, 31000001], [31000001, 31000002], [31000002, 31000003]]);
  assert.deepEqual(operation.hacks.map((hack) => [hack.systemID, hack.label]), [
    [2, "Central Guristas Survey Site"], [2, "Ruined Sansha Temple Site"], [31000002, "Unsecured Frontier Database"],
  ], "every data and relic site on the way, never the private one");
  assert.ok(log.indexOf("Taking D845 to J100001 (C3).") > log.findIndex((line) => /^Ran 2 site\(s\) in Lowton/.test(line)), "sites first, then the next hole");
  assert.ok(log.some((line) => line === "Heading home: no further holes worth taking."));
  assert.ok(log.some((line) => /^Back in Lowton through D845/.test(line)));
  assert.equal(operation.found.systems, 4);
  assert.deepEqual(Object.keys(operation.haul).sort(), [String(DATACORE), String(RELIC)]);
  // No deposit rule: the industry chain's office takes it (division 3).
  assert.equal(operation.dropoff.mode, "industry");
  assert.ok(transfers.length > 0 && transfers.every((entry) => entry.owner === 77 && entry.location === 7001 && entry.flag === 117));
  // The hacked sites are left alone by the next trip.
  exploration._testing.claims.clear();
  const next = exploration.chooseExploration(scout);
  assert.ok(!next || next.expected.sites === 0);
});

test("the chain depth limits how far an explorer walks", async () => {
  install();
  strandingOff();
  process.env.EVEJS_PLAYER_BOTS_EXPLORE_CHAIN_DEPTH = "1";
  const operation = newTrip("op-2");
  await run(operation, [], done);
  assert.deepEqual(operation.walk.visited, [2, 31000001]);
});

test("the explorer turns home once the haul is worth the return value", async () => {
  install();
  strandingOff();
  prices[DATACORE] = 10_000_000; // 3 containers x 2 datacores = 60M
  const operation = newTrip("op-3");
  const log = [];
  await run(operation, log, done);
  assert.deepEqual(operation.walk.visited, [2], "no need to go further");
  assert.ok(log.some((line) => /^Heading home: the haul is worth about 60\.0M ISK\.$/.test(line)));
  assert.ok(operation.haulValue >= 25_000_000);
  install();
  strandingOff();
  process.env.EVEJS_PLAYER_BOTS_EXPLORE_RETURN_ISK = "100000000";
  prices[DATACORE] = 10_000_000;
  const longer = newTrip("op-3b");
  await run(longer, [], done);
  assert.ok(longer.walk.visited.length > 1, "a higher value keeps it out longer");
});

test("the haul is dropped off by the corporation's rules: deposit at headquarters, else industry, else the market", async () => {
  install();
  strandingOff();
  deps.deposit = () => ({
    isEnabled: () => true,
    resolveDepot: () => ({ stationID: 60001 }),
    getSettings: () => ({ target: "hangar" }),
    describeTarget: (corporationID, stationID, prepared) => ({ ...prepared, label: "corporation hangar 3 (Exploration)", fallback: null }),
  });
  deps.hangars = () => ({ prepareDeposit: async (bot, corporationID, stationID, kind) => ({ locationID: 9500, flagID: 117, kind }) });
  let operation = newTrip("op-d1");
  let log = [];
  await run(operation, log, done);
  assert.equal(operation.dropoff.mode, "deposit");
  assert.ok(transfers.length && transfers.every((entry) => entry.location === 9500 && entry.flag === 117));
  assert.ok(log.some((line) => /deposited \d+ stack\(s\) worth about .* in corporation hangar 3 \(Exploration\)/.test(line)));

  install();
  strandingOff();
  deps.chain = () => ({ getPlan: () => null }); // no industry office
  const sold = [];
  operation = newTrip("op-d2");
  log = [];
  await run(operation, log, done, { sellLoot: async (current, bot, stationID, typeIDs) => { sold.push({ stationID, typeIDs }); current.proceeds = 1_234_000; return { proceeds: 1_234_000 }; } });
  assert.equal(operation.dropoff.mode, "sell");
  assert.deepEqual(sold, [{ stationID: operation.baseStationID, typeIDs: [DATACORE, RELIC] }], "only the loot is sold");
  assert.equal(transfers.length, 0);
  assert.ok(log.some((line) => /put on the market at base \(1\.2M ISK sold so far\)/.test(line)));
});

test("explorers buy filaments before a trip, up to what they carry, paid from the wallet", async () => {
  install();
  const operation = newTrip("op-f1");
  const log = [];
  await exploration.advance(operation, scout, kit(log));
  assert.equal(exploration._testing.filamentCount(scout), 2);
  assert.equal(wallet, 10_000_000 - 2 * 100_000 * 1.2);
  assert.ok(log.some((line) => /Bought 2 Noise-5 'Needlejack' Filament/.test(line)));
  // Topped up, not doubled, on the next trip.
  assert.deepEqual(await exploration._testing.stockFilaments(scout), { have: 2, bought: 0, cost: 0, short: "" });
  process.env.EVEJS_PLAYER_BOTS_EXPLORE_FILAMENTS = "0";
  cargo = [];
  assert.equal((await exploration._testing.stockFilaments(scout)).bought, 0);
});

// Walk the chain until it turns home, then cut the way back.
async function strand(operationID, cut = [10]) {
  const operation = newTrip(operationID);
  const log = [];
  await run(operation, log, (current) => current.stage === "return");
  pairs = pairs.filter((entry) => !cut.includes(entry.pairID));
  await exploration.advance(operation, scout, kit(log));
  return { operation, log };
}

test("a hole collapsed on the way home strands the explorer on its side of the break, on the corporation's map", async () => {
  install();
  const { operation, log } = await strand("op-s1", [11]);
  assert.equal(operation.stage, "stranded");
  assert.equal(operation.stranded.systemID, 31000002, "J100003 -> J100002 is fine; J100002 -> J100001 is gone");
  assert.ok(log.some((line) => /collapsed behind Scout One: stranded in J100002 with 2 filament/.test(line)));
  const map = exploration.buildWormholeMap(77);
  assert.equal(map.stranded.length, 1);
  assert.equal(map.stranded[0].systemName, "J100002");
  assert.equal(map.stats.strandings, 1);
  assert.equal(exploration.buildWormholeMap(78).stranded.length, 0, "other corporations do not see it");
  const { wormholesHtml } = await import("../addons/playerbots/dashboard/js/view-world.js");
  assert.match(wormholesHtml(map), /1 explorer stranded/);
});

test("an explorer appears in space when a player comes near, and carries on in space through the chain", async () => {
  install();
  strandingOff();
  const operation = newTrip("op-p1");
  const log = [];
  await run(operation, log, (current) => current.walk && current.walk.current === 31000001);
  watched.add(31000001); // a player in J100001
  await run(operation, log, (current) => current.walk.inSpace === true);
  const appeared = jumps.find((jump) => jump.systemID === 31000001);
  assert.equal(appeared.spawn.anchorID, 40000001);
  const distance = Math.hypot(appeared.spawn.position.x - 1e11, appeared.spawn.position.y, appeared.spawn.position.z);
  assert.ok(distance >= 1_500_000 && distance <= 6_100_000, "a safe spot 1,500-6,000 km off the planet");
  await run(operation, log, done);
  assert.ok(jumps.some((jump) => jump.systemID === 31000002), "flown on to the next system in space");
  assert.ok(jumps.some((jump) => jump.stationID === 60002), "docked back in known space at the entry");
});

test("a stranded explorer leaves by a hole its corporation charted, even on a bad scan", async () => {
  install();
  const { operation, log } = await strand("op-s2");
  assert.equal(operation.stage, "stranded");
  assert.equal(operation.stranded.systemID, 31000001);
  pairs.push(pair(13, 31000001, 3)); // a new hole from J100001 to null-sec
  deps.random = () => 0.99; // unknown holes are not found
  now = operation.stranded.nextScanAt;
  await exploration.advance(operation, scout, kit(log));
  assert.equal(operation.stage, "stranded");
  assert.ok(log.some((line) => /Scan 1 of J100001: no way out yet/.test(line)));
  // A corporation mate charts it.
  exploration._testing.findExit({ corporationID: 77 }, { ...scout, characterID: 2, characterName: "Scout Two" }, 31000001, now, () => 0.01);
  now = operation.stranded.nextScanAt;
  await exploration.advance(operation, scout, kit(log));
  assert.equal(operation.stage, "to-base");
  assert.equal(jumps.at(-1).stationID, 60002, "docked at the nearest station to the hole's far side");
  assert.ok(log.some((line) => /Found a way out of J100001 on the corporation's map: D845 to Nullby, docked in Lowton/.test(line)));
  assert.equal(exploration.buildWormholeMap(77).stranded.length, 0);
  assert.equal(exploration._testing.filamentCount(scout), 2, "no filament spent");
  await run(operation, log, done);
  assert.ok(transfers.length > 0, "the haul still reaches the corporation");
});

test("with no way out after two scans, or a hostile in system, the explorer uses a filament to random null-sec", async () => {
  install();
  let { operation, log } = await strand("op-s3");
  deps.random = () => 0.9;
  for (let scan = 0; scan < 2; scan += 1) {
    now = operation.stranded ? operation.stranded.nextScanAt : now;
    await exploration.advance(operation, scout, kit(log));
  }
  assert.equal(operation.stage, "to-base");
  assert.equal(jumps.at(-1).stationID, 60004, "the only null-sec system with a station");
  assert.ok(log.some((line) => /No way out of J100001 after 2 scans\. Activated a Noise-5 'Needlejack' Filament: landed in Farnull \(null-sec\)/.test(line)));
  assert.equal(exploration._testing.filamentCount(scout), 1);
  assert.equal(exploration.buildWormholeMap(77).stats.filamentEscapes, 1);

  // A hostile: the filament goes at once, before any scan.
  install();
  ({ operation, log } = await strand("op-s4"));
  assert.equal(exploration.noteThreat(operation, "hostile pilot in system"), true);
  await exploration.advance(operation, scout, kit(log));
  assert.equal(operation.stage, "to-base");
  assert.ok(log.some((line) => /Hostile in J100001\. Activated a Noise-5/.test(line)));
});

test("a hostile in wormhole space sends a working explorer home", async () => {
  install();
  strandingOff();
  const operation = newTrip("op-t1");
  const log = [];
  await run(operation, log, (current) => current.walk && current.walk.current === 31000001 && current.stage === "scan");
  assert.equal(exploration.noteThreat(operation, "hostile pilot in system"), true);
  await run(operation, log, done);
  assert.deepEqual(operation.walk.visited, [2, 31000001]);
  assert.ok(log.some((line) => line === "Hostile in J100001: heading home."));
  assert.equal(exploration.noteThreat({ kind: "explore", stage: "to-site" }, "x"), false, "not before it is in wormhole space");
});

test("collapse risk rises with low mass and end of life, and stranding by chance can be turned off", async () => {
  const fresh = { totalMass: 2e9, remainingMass: 2e9, expiresAtMs: now + 20 * 3_600_000 };
  const critical = { totalMass: 2e9, remainingMass: 1e8, expiresAtMs: now + 2 * 3_600_000 };
  assert.ok(exploration._testing.collapseRisk(fresh, now) < exploration._testing.collapseRisk(critical, now));
  assert.ok(exploration._testing.collapseRisk(critical, now) <= 0.5);
  install();
  strandingOff();
  const operation = newTrip("op-s5");
  await run(operation, [], done);
  assert.equal(operation.wasStranded, undefined);
});

test("the next hole is chosen as a mapper would: closed holes and visited systems are skipped", () => {
  install();
  const operation = {
    corporationID: 77,
    walk: { current: 2, path: [], visited: [2], exits: [{ pairID: "10", systemID: 31000001, code: "D845" }] },
  };
  assert.equal(exploration._testing.chooseNextHole(operation, now).systemID, 31000001);
  operation.walk.visited.push(31000001);
  assert.equal(exploration._testing.chooseNextHole(operation, now), null, "visited systems are not taken again");
  operation.walk.visited.pop();
  pairs = pairs.filter((entry) => entry.pairID !== 10);
  assert.equal(exploration._testing.chooseNextHole(operation, now), null, "closed holes are not taken");
});

test("the wormhole map shows charted links, marks collapsed ones and drops stale ones", async () => {
  install();
  strandingOff();
  const operation = newTrip("op-m0");
  await run(operation, [], (current) => current.stage === "return");
  let map = exploration.buildWormholeMap(77);
  assert.deepEqual(map.links.map((link) => [link.from, link.to]), [[2, 31000001], [31000001, 31000002], [31000002, 31000003]]);
  assert.ok(map.links.every((link) => link.alive));
  assert.equal(map.systems.find((system) => system.systemID === 31000002).wormholeClassID, 5);
  assert.equal(map.explorers.length, 1);
  assert.ok(saved && saved.corporations && saved.corporations["77"], "the chart is persisted");
  pairs = pairs.filter((entry) => entry.pairID !== 12);
  map = exploration.buildWormholeMap(77);
  assert.equal(map.links.find((link) => link.pairID === 12).alive, false);
  now += 3 * 60 * 60_000;
  assert.equal(exploration.buildWormholeMap(77).links.some((link) => link.pairID === 12), false);
  now += 25 * 60 * 60_000;
  assert.equal(exploration.buildWormholeMap(77).links.length, 0, "nothing older than a day stays");
  assert.equal(exploration.buildWormholeMap(78).links.length, 0, "another corporation sees its own chart only");
});

test("each connection is recorded as a mapper would: signature IDs, type, where it leads, life and mass", async () => {
  install();
  strandingOff();
  const operation = newTrip("op-m1");
  pairs[0] = pair(10, 2, 31000001, { sourceCode: "K162", destinationCode: "D845", remainingMass: 2e9, totalMass: 5e9, expiresAtMs: now + 2.5 * 3_600_000 });
  await run(operation, [], (current) => current.stage === "hack");
  const map = exploration.buildWormholeMap(77);
  const link = map.links.find((entry) => entry.pairID === 10);
  assert.equal(link.from, 2);
  assert.equal(link.code, "K162");
  assert.equal(link.typeCode, "D845", "the K162 side is labelled with the hole's real type");
  assert.equal(link.leadsTo, "C3", "from known space it leads into the C3, whatever the far side's static says");
  assert.equal(link.sigID, "W2-101");
  assert.equal(link.farSigID, "W31000001-102");
  assert.equal(link.massStatus, "reduced");
  assert.equal(link.lifeStatus, "eol");
  assert.ok(link.eolSeenAt);
  assert.equal(link.lifetimeHours, 24);
  assert.equal(link.shipSize, "Large");
  const lowton = map.systems.find((entry) => entry.systemID === 2);
  assert.ok(lowton.signatures.some((sig) => sig.group === "Data site" && sig.sigID === "S2-501"), "sites carry the scanner's signature ID");
  assert.ok(lowton.signatures.some((sig) => sig.group === "Wormhole" && sig.sigID === "W2-101"));
  assert.equal(lowton.region, "The Forge");
  const j1 = map.systems.find((entry) => entry.systemID === 31000001);
  assert.deepEqual(j1.statics, [{ code: "D845", leadsTo: "High-sec", lifetimeHours: 24, shipSize: "Large" }]);
  assert.equal(j1.effect, "Pulsar");
});

test("explorers ask for the sites of each system they scan to be created", async () => {
  install();
  strandingOff();
  const asked = [];
  deps.universe = () => ({ scheduleSystemUniversePersistentSitesReconcile: (id) => { asked.push(id); return { success: true }; }, getSystemUniverseReconcileJob: () => null });
  await run(newTrip("op-w1"), [], done);
  assert.deepEqual([...new Set(asked)], [2, 31000001, 31000002, 31000003]);
});

test("untrained pilots resolve fewer signatures and open fewer containers", () => {
  const green = { astrometrics: 0, rangefinding: 0, pinpointing: 0, acquisition: 0, hacking: 0, archaeology: 0, survey: 0 };
  const veteran = { astrometrics: 5, rangefinding: 5, pinpointing: 5, acquisition: 5, hacking: 5, archaeology: 5, survey: 5 };
  assert.ok(exploration._testing.resolveChance(green) < exploration._testing.resolveChance(veteran));
  assert.ok(exploration._testing.scanMinutes(green) > exploration._testing.scanMinutes(veteran));
  assert.ok(exploration._testing.hackChance(green, "data", 1) < exploration._testing.hackChance(veteran, "data", 1));
  assert.ok(exploration._testing.hackChance(veteran, "relic", 4) < exploration._testing.hackChance(veteran, "relic", 1));
});

test("every corporation staffs exploration, and the explore order leans into it", () => {
  assert.ok(orders.JOBS.includes("exploration"));
  const base = orders.jobTargets(1, 60, { specialty: "trade", orders: [], priorityIDs: [] });
  assert.equal(Object.values(base).reduce((a, b) => a + b, 0), 60);
  assert.ok(base.exploration >= 1 && base.exploration < base.trade, "a small share by default");
  const leaning = orders.jobTargets(1, 60, { specialty: "trade", orders: [{ id: "explore" }], priorityIDs: [] });
  assert.ok(leaning.exploration > base.exploration);
  assert.equal(orders.classify("Scan down wormholes and hack relic sites"), "explore");
  assert.equal(priorities.primaryKind({ specialty: "exploration" }), "exploration");
});

test("the dashboard's Wormholes tab draws one corporation's chain map", async () => {
  install();
  strandingOff();
  await run(newTrip("op-4"), [], (current) => current.stage === "return");
  const { wormholesHtml, wormholePicker } = await import("../addons/playerbots/dashboard/js/view-world.js");
  const html = wormholesHtml(exploration.buildWormholeMap(77));
  assert.match(html, /<svg[^>]+aria-label="Wormhole network map"/);
  assert.equal((html.match(/class="wh-link[ "]/g) || []).length, 3);
  assert.equal((html.match(/class="wh-node /g) || []).length, 4);
  assert.match(html, /J100002<\/text><text class="sub"[^>]*>C5/);
  assert.match(html, /J100001<\/text><text class="sub"[^>]*>C3 · Pulsar · D845→High-sec/, "class, effect and statics on the node");
  assert.match(html, /<td class="mono">W2-101<span class="sub">far side W31000001-102/, "connections carry their signature IDs");
  const picker = wormholePicker([{ corporationID: 77, corporationName: "Scouts & Co", botCount: 5 }, { corporationID: 78, corporationName: "Empty", botCount: 0 }], 77);
  assert.match(picker, /Scouts &amp; Co/, "corporation names are escaped");
  assert.doesNotMatch(picker, /All corporations|Empty/, "one corporation at a time, only ones with pilots");
  assert.match(wormholesHtml({ stats: {}, links: [], systems: [], explorers: [] }), /No explorers in this corporation/);
});

test("exploration is a corporation priority: offered in the dashboard, weighting the job mix, ranking explorers first", () => {
  // The module opens the game store when loaded; stand one in for it.
  const Module = require("node:module");
  const load = Module._load;
  Module._load = function (request, ...rest) {
    if (request === "../../gameStore/tableRepository") {
      return { createTableRepository: () => ({ ensureTable() {}, read: () => ({ success: false }), write: () => ({ success: true }) }) };
    }
    return load.call(this, request, ...rest);
  };
  let corpPriorities;
  try { corpPriorities = require(path.join(root, "playerBotCorporationPriorities.js")); } finally { Module._load = load; }
  assert.ok(corpPriorities.listPriorityOptions().some((option) => option.id === "exploration" && /Exploration/.test(option.label)));
  const base = orders.jobTargets(1, 60, { specialty: "trade", orders: [], priorityIDs: [] });
  const prioritised = orders.jobTargets(1, 60, { specialty: "trade", orders: [], priorityIDs: ["exploration"] });
  assert.ok(prioritised.exploration > base.exploration, "the priority adds explorers to the mix");
  assert.equal(priorities.PRIORITY_KINDS.exploration[0], "exploration", "and puts exploration work first");
});

test("exploration: Sisters of EVE ships with analyzers, mostly Asteros", () => {
  const fs = require("node:fs");
  const dir = path.join(__dirname, "../integration/server/server/src/services/playerbots");
  const ops = fs.readFileSync(path.join(dir, "playerBotOperationRuntime.js"), "utf8");
  assert.match(ops, /exploration: \[\n[^\]]*name: "Astero", hullTypeID: "Astero", moduleTypeIDs: \["Core Probe Launcher I", "Relic Analyzer I", "Data Analyzer I"\]/);
  assert.match(ops, /name: "Stratios", hullTypeID: "Stratios"/);
  const gm = fs.readFileSync(path.join(dir, "playerBotGmOutfitRuntime.js"), "utf8");
  assert.match(gm, /if \(bot\.specialty === "exploration"\) return "exploration";/);
  assert.match(gm, /role === "exploration"\) \{\n[^\n]*\n\s*index = roll < 70 \? 0 : ladder\.length - 1;/);
  const director = fs.readFileSync(path.join(dir, "playerBotDirectorRuntime.js"), "utf8");
  assert.match(director, /const ship = explorationShipStep\(bot, context && context\.operations\);/);
  // Check the assignment itself even when station selection is delegated.
  const { fixture, HQ } = require("./local-market-fixture.cjs");
  const f = fixture();
  const operations = { ...f.ops, hasRoleShipFit: () => false };
  const assignment = f.director.explorationShipStep(f.bot, operations);
  assert.equal(assignment.kind, "upgrade");
  assert.equal(assignment.role, "exploration");
  assert.equal(assignment.rung, f.rung);
  assert.equal(assignment.marketStationID, HQ);
  operations.hasRoleShipFit = () => true;
  assert.equal(f.director.explorationShipStep(f.bot, operations), null);
});

test("exploration: the right tools open more containers", () => {
  const { hackChance } = require(path.join(__dirname, "../integration/server/server/src/services/playerbots/playerBotExplorationRuntime.js"))._testing;
  const levels = { hacking: 3, archaeology: 3, survey: 2 };
  assert.ok(hackChance(levels, "relic", 1, true) > hackChance(levels, "relic", 1, false));
  assert.ok(hackChance(levels, "data", 1, false) >= 0.1);
  assert.ok(hackChance(levels, "data", 1, true) <= 0.95);
});

test("a pilot given exploration as a made job flies further for a stale scan than an explorer by trade", () => {
  // Base 1 - 2 - 3 - 5 - 6 (station at 6, four jumps out); nothing to find
  // but stale scans, and 1 and 2 are taken by other explorers.
  Object.assign(GATES, { 3: [2, 5], 5: [3, 6], 6: [5] });
  Object.assign(STATIONS, { 6: 60006 });
  Object.assign(STATION_SYSTEM, { 60006: 6 });
  Object.assign(SYSTEMS, { 5: { solarSystemID: 5, security: 0.5, regionID: 10000002 }, 6: { solarSystemID: 6, security: 0.5, regionID: 10000002 } });
  try {
    install();
    pairs = [];
    instances = {};
    const { claims } = exploration._testing;
    claims.set(1, { characterID: 900, corporationID: 77, until: now + 3_600_000 });
    claims.set(2, { characterID: 901, corporationID: 77, until: now + 3_600_000 });
    assert.equal(exploration.chooseExploration(scout), null);
    const made = exploration.chooseExploration({ ...scout, characterID: 5, specialty: "trade" }, { ordered: true });
    assert.equal(made && made.targetSystemID, 6);
  } finally {
    GATES[3] = [2]; delete GATES[5]; delete GATES[6]; delete STATIONS[6]; delete STATION_SYSTEM[60006]; delete SYSTEMS[5]; delete SYSTEMS[6];
    exploration._testing.reset();
  }
});
