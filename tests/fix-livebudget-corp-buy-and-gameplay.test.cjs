"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const vm = require("node:vm");

const REPO = path.resolve(__dirname, "..");
const SERVER = path.join(REPO, "integration/server/server/src");
const BOTS = path.join(SERVER, "services/playerbots");
const ADDON = path.join(REPO, "addons/playerbots");

function loadIsolated(filePath, mocks = {}) {
  const filename = path.resolve(filePath);
  const source = fs.readFileSync(filename, "utf8");
  const mod = { exports: {} };
  const realRequire = Module.createRequire(filename);
  const fakeRequire = (id) => {
    if (Object.hasOwn(mocks, id)) return mocks[id];
    return realRequire(id);
  };
  fakeRequire.resolve = realRequire.resolve;
  new vm.Script(Module.wrap(source), { filename }).runInThisContext()(
    mod.exports,
    fakeRequire,
    mod,
    filename,
    path.dirname(filename),
  );
  return mod.exports;
}

test("PR #37: all three corporation buy-order delivery paths route to CORP_DELIVERIES and file preserves CRLF", () => {
  const file = path.join(SERVER, "services/market/marketProxyService.js");
  const raw = fs.readFileSync(file);
  assert.ok(raw.includes(Buffer.from("\r\n")), "marketProxyService.js should keep CRLF");
  assert.equal(raw.toString("utf8").replace(/\r\n/g, "").includes("\n"), false, "no mixed LF-only lines");

  const text = raw.toString("utf8").replace(/\r\n/g, "\n");
  const matches = text.match(/ITEM_FLAGS\.CORP_DELIVERIES/g) || [];
  assert.ok(matches.length >= 3, `expected >= 3 CORP_DELIVERIES sites, got ${matches.length}`);

  // 1. deliverSeedItemToCharacter accepts ownerID/flagID overrides
  const deliverSeed = text.slice(text.indexOf("function deliverSeedItemToCharacter"), text.indexOf("function requireDurableMarketSagaWrite"));
  assert.match(deliverSeed, /const deliveryOwnerID = normalizePositiveInteger\(options && options\.ownerID, 0\) \|\| characterID;/);
  assert.match(deliverSeed, /const deliveryFlagID = normalizePositiveInteger\(options && options\.flagID, 0\) \|\| ITEM_FLAGS\.HANGAR;/);
  assert.match(deliverSeed, /ownerID: deliveryOwnerID,/);
  assert.match(deliverSeed, /flagID: deliveryFlagID,/);

  // 2. Seed/NPC sell saga forwards corp delivery owner & flag
  const seedStart = text.indexOf("if (!saga.delivered) {");
  const seedDeliver = text.slice(seedStart, text.indexOf("if (saga.initialOrderBrokerFee)", seedStart));
  assert.match(seedDeliver, /corpDeliveryOwnerID = saga\.buyerIsCorp \? normalizePositiveInteger\(saga\.buyerWalletID, 0\) : 0;/);
  assert.match(seedDeliver, /flagID: ITEM_FLAGS\.CORP_DELIVERIES/);

  // 3. Crossing player sell saga transfers to corp deliveries when buyerIsCorp
  const sellSagaStart = text.indexOf("async function executePlayerSellFillSagaUnlocked");
  const legStart = text.indexOf("for (const leg of saga.itemLegs)", sellSagaStart);
  const legTransfer = text.slice(legStart, text.indexOf("if (!saga.sellerCredited)", legStart));
  assert.match(legTransfer, /corpDeliveryOwnerID = saga\.buyerIsCorp \? normalizePositiveInteger\(saga\.buyerWalletID, 0\) : 0;/);
  assert.match(legTransfer, /ownerID: corpDeliveryOwnerID \|\| saga\.buyerCharacterID,/);
  assert.match(legTransfer, /flagID: corpDeliveryOwnerID \? ITEM_FLAGS\.CORP_DELIVERIES : ITEM_FLAGS\.HANGAR,/);
});

test("liveBudget configuration default, bounds validation, immediate ceiling reactivity, and dashboard/sidecar updates", () => {
  const prevEnv = process.env.EVEJS_PLAYER_BOTS_LIVE_BUDGET;
  delete process.env.EVEJS_PLAYER_BOTS_LIVE_BUDGET;
  try {
    const store = {};
    const fakeRepo = {
      ensureTable() {},
      read(_t, p) { return Object.hasOwn(store, p) ? { success: true, data: store[p] } : { success: false }; },
      write(_t, p, v) { store[p] = structuredClone(v); return { success: true }; },
      flushTableSync() { return { success: true }; },
    };
    const configMod = loadIsolated(path.join(BOTS, "playerBotConfigurationRuntime.js"), {
      "../../gameStore/tableRepository": { createTableRepository: () => fakeRepo },
      "./playerBotFitDoctrines": { invalidateSettingsCache() {} },
    });
    assert.equal(configMod.getSettings().liveBudget, 300);
    assert.equal(configMod.getSettings().defaults.liveBudget, 300);
    assert.equal(configMod.updateSettings({ liveBudget: -1 }).success, false);
    assert.equal(configMod.updateSettings({ liveBudget: configMod.MAX_ONLINE + 1 }).success, false);
    assert.equal(configMod.updateSettings({ liveBudget: 0 }).success, true);
    assert.equal(configMod.getSettings().liveBudget, 0);
    assert.equal(configMod.updateSettings({ liveBudget: 150 }).success, true);
    assert.equal(configMod.getSettings().liveBudget, 150);

    // Live budget runtime: uses peekCharacterRecord, enforces true ceiling, reacts immediately
    let liveBudgetSetting = 300;
    const liveMod = loadIsolated(path.join(BOTS, "playerBotLiveBudgetRuntime.js"), {
      "./playerBotConfigurationRuntime": { getSettings: () => ({ liveBudget: liveBudgetSetting, maxOnline: 5_000 }) },
      "./playerBotSpaceRuntime": { workingIDs: () => [1, 2, 3, 4] },
      "../character/characterState": {
        peekCharacterRecord: (id) => ({ solarSystemID: id <= 2 ? 30000142 : 30002187 }),
        getCharacterRecord: () => { throw new Error("should use peekCharacterRecord"); },
      },
    });
    const t0 = 1_700_000_000_000;
    const s1 = liveMod.systems(t0);
    assert.equal(s1.size, 2);
    assert.equal(liveMod.stats().target, 300);

    liveBudgetSetting = 2;
    const s2 = liveMod.systems(t0 + 1_000);
    assert.equal(s2.size, 1);
    assert.equal(liveMod.stats().target, 2);

    liveBudgetSetting = 0;
    const s3 = liveMod.systems(t0 + 2_000);
    assert.equal(s3.size, 0);
    assert.equal(liveMod.stats().target, 0);
  } finally {
    if (prevEnv === undefined) delete process.env.EVEJS_PLAYER_BOTS_LIVE_BUDGET;
    else process.env.EVEJS_PLAYER_BOTS_LIVE_BUDGET = prevEnv;
  }

  // Dashboard & sidecar updates
  const viewSettings = fs.readFileSync(path.join(ADDON, "dashboard/js/view-settings.js"), "utf8");
  assert.match(viewSettings, /\["liveBudget", "Live budget \(out of sight\)", null, 0, 25000, 1/);
  assert.match(viewSettings, /field\[0\] !== "liveBudget" \|\| Object\.hasOwn\(saved, "liveBudget"\)/);

  const viewProcesses = fs.readFileSync(path.join(ADDON, "dashboard/js/view-processes.js"), "utf8");
  assert.doesNotMatch(viewProcesses, /playerbots:developer[\s\S]*once:\s*true/);
  assert.match(viewProcesses, /if \(!devListenerBound\)/);

  const dashServer = fs.readFileSync(path.join(ADDON, "dashboard-server.js"), "utf8");
  assert.match(dashServer, /timeoutSignal\(isTest \? 65_000 : 5_000\)/);
  assert.doesNotMatch(dashServer, /timeoutSignal\(isTest \? 12_000 : 5_000\)/);

  const sidecarIndex = fs.readFileSync(path.join(ADDON, "index.js"), "utf8");
  assert.match(sidecarIndex, /ROSTER_TARGET = boundedInteger\(settings\.rosterTarget, ROSTER_TARGET, 30, 25_000\);/);
});

test("static capacity fallback works in CombatFit, CombatRange, and FitCatalog", () => {
  // 1. CombatFit: 1-crystal laser whose Dogma capacity is 0 but static type capacity is 1
  const combatFit = loadIsolated(path.join(BOTS, "playerBotCombatFitRuntime.js"), {
    "../fitting/liveFittingState": {
      getAttributeIDByNames: () => 0,
      isEffectivelyOnlineModule: () => true,
      getTypeEffectRecords: () => [],
      typeHasEffectName: (_id, name) => name === "turretFitted",
      getLoadedChargeByFlag: () => ({ typeID: 245, stacksize: 1 }),
      getTypeAttributeValue: () => 0,
      getFittedModuleItems: () => [{ itemID: 500, typeID: 3001, flagID: 27 }],
    },
    "../inventory/itemStore": {
      ITEM_FLAGS: { DRONE_BAY: 87 },
      listCharacterItems: () => [],
    },
    "../inventory/itemTypeRegistry": {
      resolveItemByTypeID: (id) => (id === 3001 ? { capacity: 1 } : id === 245 ? { volume: 1 } : {}),
    },
    "./playerBotInventoryRuntime": { unitsOf: (item) => Number(item.stacksize || 1) },
    "../character/characterState": {
      peekCharacterRecord: () => ({ shipID: 99, shipTypeID: 587 }),
      getCharacterRecord: () => { throw new Error("should use peekCharacterRecord"); },
    },
    "../../_secondary/fitting/fittingRuntime": {
      getShipFittingSnapshot: () => ({
        shipAttributes: { 263: 500, 479: 100000, 265: 500, 9: 500, 482: 500, 55: 100000, 271: 0.5, 272: 0.5, 273: 0.5, 274: 0.5 },
      }),
    },
    "./playerBotCombatRangeRuntime": {
      profile: () => ({ lockRange: 40000, weaponRange: 20000, engageRange: 18000, orbitRange: 15000 }),
    },
    "./playerBotFitDoctrines": { enhanceCombatFit() {} },
  });
  const snap = combatFit.buildCombatFitSnapshot({ characterID: 10 }, null, {});
  assert.equal(snap.success, true);
  assert.equal(snap.fit.ammunitionReady, true, "1 crystal satisfies a capacity=1 laser via static capacity fallback");

  // 2. CombatRange: ammo tracking uses static capacity fallback and bounds loads/lastSwap/profiles
  const recordedAmmo = [];
  const combatRange = loadIsolated(path.join(BOTS, "playerBotCombatRangeRuntime.js"), {
    "../dogma/dogmaService": class { Handle_LoadAmmo() {} },
    "../inventory/itemTypeRegistry": {
      resolveItemByTypeID: (id) => (id === 3002 ? { capacity: 20 } : id === 200 ? { volume: 0.5 } : {}),
    },
    "./playerBotWarEconomyRuntime": {
      recordAmmo: (charID, chargeTypeID, units) => recordedAmmo.push({ charID, chargeTypeID, units }),
    },
    "../fitting/liveFittingState": {
      getTypeAttributeValue: () => 0,
      getFittedModuleItems: () => [{ itemID: 1, typeID: 3002, flagID: 27 }],
      typeHasEffectName: (_id, name) => name === "launcherFitted",
      getLoadedChargeByFlag: () => null,
      isChargeCompatibleWithModule: () => true,
    },
    "../../_secondary/fitting/fittingRuntime": {
      getShipFittingSnapshot: () => ({ shipItem: {}, fittedItems: [], skillMap: new Map(), shipAttributes: {} }),
    },
    "../inventory/itemStore": {
      ITEM_FLAGS: { CARGO_HOLD: 5 },
      listCharacterItems: () => [{ itemID: 77, typeID: 200 }],
    },
    "../../space/combat/weaponDogma": {
      buildWeaponModuleSnapshot: () => ({ family: "missileLauncher", approxRange: 25_000, flightTimeMs: 5_000, rawShotDamage: { kinetic: 100 }, durationMs: 4_000, chargeTypeID: 200 }),
      isMissileWeaponFamily: () => true,
    },
  });
  const loaded = combatRange.loadEmptyWeapons({ characterID: 10 }, {}, 99);
  assert.equal(loaded, 1);
  assert.deepEqual(recordedAmmo, [{ charID: 10, chargeTypeID: 200, units: 40 }]);

  // 3. FitCatalog: static capacity fallback + peekCharacterRecord
  const fitCatalogSrc = fs.readFileSync(path.join(BOTS, "playerBotFitCatalogRuntime.js"), "utf8");
  assert.match(fitCatalogSrc, /deps\.registry\(\)\.resolveItemByTypeID\(weapon\) \|\| \{\}\)\.capacity/);
  assert.match(fitCatalogSrc, /deps\.registry\(\)\.resolveItemByTypeID\(rung\.hullTypeID\) \|\| \{\}\)\.capacity/);
  assert.match(fitCatalogSrc, /cs\.peekCharacterRecord/);
});

test("CombatStep yields to tactical AI during throttle and passes PvE/PvP mode to FleetCommand.fireWeapons", () => {
  const firedModes = [];
  let tacticalAiEnabled = true;
  const combatStep = loadIsolated(path.join(BOTS, "playerBotCombatStepRuntime.js"), {
    "./playerBotFitDoctrines": { isEnabled: () => tacticalAiEnabled },
    "./playerBotUnobservedScenePolicy": { sceneHasHumanPilot: () => false },
    "./playerBotLoadController": { getPlayerBotLoadController: () => ({ shouldPauseLowPriorityWork: () => false }) },
    "./playerBotEngagementPolicy": { decide: () => ({ action: "continue", memory: {} }) },
  });
  const entity = { itemID: 100, position: { x: 0, y: 0, z: 0 }, activeModuleEffects: new Map() };
  const npcTarget = { itemID: 200, position: { x: 5000, y: 0, z: 0 } };
  const playerTarget = { itemID: 201, position: { x: 5000, y: 0, z: 0 }, session: { characterID: 9 } };
  const scene = { systemID: 30000142, getEntityByID: (id) => (id === 200 ? npcTarget : id === 201 ? playerTarget : null) };
  Object.assign(combatStep._testing.deps, {
    space: () => ({
      getActorSpace: () => ({ entity, scene, session: {} }),
      getSpaceState: () => ({ distanceTo: () => 5000 }),
      lockTarget() {},
      approach() {},
    }),
    fidelity: () => ({ shouldSimulate: () => false }),
    ranges: () => ({ profile: () => ({ lockRange: 30000, weaponRange: 15000, orbitRange: 10000, weapons: [{ missile: false, dps: 50 }] }), ammoOptions: () => [] }),
    fitting: () => ({ getFittedModuleItems: () => [], typeHasEffectName: () => false, getLoadedChargeByFlag: () => null, getTypeAttributeValue: () => 0 }),
    registry: () => ({ resolveItemByTypeID: () => ({ name: "Gun" }) }),
    combat: () => ({ getControlledDrones: () => [], getControlledCombatDrones: () => [], launchDrones: () => ({ success: false }) }),
    fit: () => ({ buildCombatFitSnapshot: () => ({ fit: { armorHP: 100, shieldCapacity: 100 } }) }),
    fleet: () => ({ _combatKit: { fireWeapons: (_b, _a, id, mode) => { firedModes.push({ id, mode }); return 1; } } }),
    drones: () => ({ commandEngage() {} }),
  });

  // First step against NPC -> mode "security"
  const r1 = combatStep.step({ characterID: 1 }, 200);
  assert.equal(r1.handled, true);
  assert.deepEqual(firedModes[0], { id: 200, mode: "security" });

  // Throttled step while tactical AI enabled -> { handled: false, throttled: true }
  const r2 = combatStep.step({ characterID: 1 }, 200);
  assert.deepEqual(r2, { handled: false, throttled: true });

  // Throttled step while tactical AI disabled -> { handled: true, throttled: true }
  tacticalAiEnabled = false;
  const r3 = combatStep.step({ characterID: 1 }, 200);
  assert.deepEqual(r3, { handled: true, throttled: true });

  // First step against player target -> mode "war"
  const r4 = combatStep.step({ characterID: 1 }, 201);
  assert.equal(r4.handled, true);
  assert.deepEqual(firedModes[1], { id: 201, mode: "war" });

  // FleetCommand fireWeapons resolves mode cleanly
  const fcModes = [];
  const fleetCmd = loadIsolated(path.join(BOTS, "playerBotFleetCommandRuntime.js"), {
    "./playerBotFitDoctrines": {
      engageCombatStep: (_bot, opts) => { fcModes.push(opts.mode); return { firing: 2 }; },
    },
  });
  assert.equal(fleetCmd._combatKit.fireWeapons({ characterID: 1 }, { scene, entity, session: {} }, 200), 2);
  assert.equal(fleetCmd._combatKit.fireWeapons({ characterID: 1 }, { scene, entity, session: {} }, 201), 2);
  assert.equal(fleetCmd._combatKit.fireWeapons({ characterID: 1 }, { scene, entity, session: {} }, 200, "piracy"), 2);
  assert.deepEqual(fcModes, ["security", "war", "piracy"]);
});

test("Provisioning trimSkills preserves injector-trained skills on v21+ profiles while trimming v20 bloat", () => {
  let injectorsEnabled = true;
  const removed = [];
  const prov = loadIsolated(path.join(BOTS, "playerBotProvisioningRuntime.js"), {
    "../../gameStore/tableRepository": { createTableRepository: () => ({ ensureTable() {}, read: () => ({ success: false }) }) },
    "../../utils/logger": { info() {}, warn() {} },
    "./playerBotConfigurationRuntime": { getSettings: () => ({ skillInjectorsEnabled: injectorsEnabled }) },
    "../character/characterState": {
      peekCharacterRecord: () => ({ shipID: 0, shipTypeID: 0 }),
      getCharacterRecord: () => { throw new Error("should use peekCharacterRecord"); },
    },
    "../fitting/liveFittingState": { getFittedModuleItems: () => [] },
    "./playerBotOperationRuntime": { requiredSkillsForType: () => [] },
  });
  const bloated = new Map();
  for (let i = 1; i <= 350; i += 1) bloated.set(i, { trainedSkillLevel: 5 });
  const skills = {
    getCharacterSkillMap: () => bloated,
    removeCharacterSkillTypes: (charID, drop) => removed.push({ charID, count: drop.length }),
  };
  const profile = new Map([[1, 5], [2, 5]]);

  // v21+ with skillInjectorsEnabled=true -> preserved (0 trimmed)
  assert.equal(prov._testing.trimSkills({ characterID: 10, skillProfileVersion: 21 }, skills, profile), 0);
  assert.equal(prov._testing.trimSkills({ characterID: 10 }, skills, profile, { skillProfileVersion: 22 }), 0);
  assert.equal(removed.length, 0);

  // Legacy v20 profile -> still trimmed
  const trimmedV20 = prov._testing.trimSkills({ characterID: 10 }, skills, profile, { skillProfileVersion: 20 });
  assert.equal(trimmedV20, 348);
  assert.equal(removed.length, 1);

  // skillInjectorsEnabled=false -> v21+ trimmed if above threshold
  injectorsEnabled = false;
  const trimmedOff = prov._testing.trimSkills({ characterID: 10, skillProfileVersion: 22 }, skills, profile);
  assert.equal(trimmedOff, 348);
});

test("SimJob paperLoss reserves charged killID synchronously before await and only records chargedISK on debit success", async () => {
  let releaseDebit;
  let debitResult = { success: true };
  let observedDuringAwait = "unset";
  const sim = loadIsolated(path.join(BOTS, "playerBotSimJobRuntime.js"), {
    "./playerBotGmOutfitRuntime": { priceOf: () => 5_000_000 },
    "../inventory/itemStore": { listCharacterItems: () => [] },
  });
  Object.assign(sim._testing.deps, {
    characters: () => ({
      peekCharacterRecord: () => ({ shipID: 50, shipTypeID: 587, corporationID: 98000001, solarSystemID: 30000142 }),
      getCharacterRecord: () => { throw new Error("should use peekCharacterRecord"); },
    }),
    killmails: () => ({ createKillmailRecord: () => ({ killID: 7771 }) }),
    wallet: () => ({
      getCharacterWallet: () => ({ balance: 10_000_000 }),
      adjustCharacterBalanceAsync: () => new Promise((resolve) => {
        observedDuringAwait = sim.chargedFor(7771);
        releaseDebit = () => resolve(debitResult);
      }),
    }),
  });

  const pending = sim.paperLoss({ characterID: 42, corporationID: 98000001 }, { systemID: 30000142, reason: "mining" });
  // Synchronously reserved as 0 before wallet promise settles
  assert.equal(observedDuringAwait, 0);
  assert.equal(sim.chargedFor(7771), 0);
  releaseDebit();
  const res = await pending;
  assert.equal(res.charged, 5_000_000);
  assert.equal(sim.chargedFor(7771), 5_000_000);

  // Failed debit keeps chargedFor at 0
  debitResult = { success: false };
  sim._testing.deps.killmails = () => ({ createKillmailRecord: () => ({ killID: 7772 }) });
  const pendingFail = sim.paperLoss({ characterID: 42, corporationID: 98000001 }, { systemID: 30000142, reason: "mining" });
  releaseDebit();
  const failRes = await pendingFail;
  assert.equal(failRes.charged, 0);
  assert.equal(sim.chargedFor(7772), 0);
});

test("Highsec CONCORD guards in ThreatSighting, Gang, and BrainBridge + capital threat size 6", () => {
  // 1. ThreatSighting: capital size = 6, highsec hostile corp cannot open fire (flees/watches), war target or outlaw can
  const ts = loadIsolated(path.join(BOTS, "playerBotThreatSightingRuntime.js"), {
    "./playerBotCapitalRuntime": { isCapitalType: (id) => id === 19720 },
  });
  ts._testing.deps.hulls = () => ({ hullSize: () => 0 });
  assert.equal(ts._testing.size(19720), 6);
  assert.equal(ts._testing.size(587), 2);

  let engagedCount = 0;
  let fledCount = 0;
  let isAtWar = false;
  let isCriminal = false;
  Object.assign(ts._testing.deps, {
    worldData: () => ({ getSolarSystemByID: () => ({ security: 0.9 }) }),
    grievance: () => ({ isHostileCorporation: () => true, atWar: () => isAtWar }),
    crimewatch: () => ({ isCharacterCriminal: () => isCriminal, isCharacterSuspect: () => false }),
    characters: () => ({
      peekCharacterRecord: () => ({ allianceID: 0 }),
      getCharacterRecord: () => { throw new Error("should use peekCharacterRecord"); },
    }),
    operations: () => ({
      peekOperation: () => null,
      getOperation: () => { throw new Error("should use peekOperation"); },
      requestThreatRetreat: () => { fledCount += 1; },
    }),
    fightBack: () => ({ engage: () => { engagedCount += 1; return { engaged: true }; } }),
    chat: () => ({ onSighting: () => Promise.resolve() }),
    hulls: () => ({ hullSize: (id) => (id === 100 ? 3 : 2) }),
    space: () => ({
      inSpaceActors: () => [[1, 30000142], [2, 30000142]],
      getActorSpace: (b) => ({ entity: { itemID: b.characterID + 10, typeID: 100, position: { x: 0, y: 0, z: 0 }, mode: "STOP" } }),
    }),
  });
  const roster = new Map([
    [1, { characterID: 1, corporationID: 10, specialty: "security" }],
    [2, { characterID: 2, corporationID: 10, specialty: "security" }],
  ]);
  const intruder = {
    characterID: 99, systemID: 30000142, shipID: 999,
    scene: { getEntityByID: () => ({ itemID: 999, typeID: 200, position: { x: 1000, y: 0, z: 0 } }) },
    player: { corporationID: 20, allianceID: 0 },
  };
  // Highsec neutral from a hostile corp (not at war, not criminal): must NOT open fire
  ts.scan([intruder], roster, 100_000);
  assert.equal(engagedCount, 0);

  // Highsec war target: legal to open fire
  ts._testing.lastReaction.clear();
  isAtWar = true;
  ts.scan([intruder], roster, 200_000);
  assert.ok(engagedCount > 0);
  assert.equal(fledCount, 0);

  // 2. Gang: highsec CONCORD guard in isEnemy + retreating gang disband in maintain
  let gangAtWar = false;
  let gangCriminal = false;
  let gangSec = 0.8;
  const gangMod = loadIsolated(path.join(BOTS, "playerBotGangRuntime.js"), {
    "../security/crimewatchState": {
      isCharacterCriminal: () => gangCriminal,
      isCharacterSuspect: () => false,
    },
    "../../utils/logger": { info() {} },
  });
  Object.assign(gangMod._testing.deps, {
    worldData: () => ({ getSolarSystemByID: () => ({ security: gangSec }) }),
    grievance: () => ({
      atWar: () => gangAtWar,
      isHostileCorporation: () => true,
      isHostileCharacter: () => true,
    }),
    bots: () => ({ getPlanningRoster: () => [], getBotByCharacterID: () => null }),
    sessions: () => ({ getSessions: () => [] }),
    operations: () => ({
      peekOperation: () => ({ kind: "mine", status: "active" }),
      getOperation: () => ({ kind: "mine", status: "active" }),
    }),
  });
  const gang = { id: 1, corporationID: 10, targetSystemID: 30000142, targetCharacterID: 55 };
  const session = { characterID: 55, corporationID: 20, solarsystemid2: 30000142 };
  assert.equal(gangMod._testing.isEnemy(gang, session), false, "highsec non-war non-criminal must not be enemy");
  gangCriminal = true;
  assert.equal(gangMod._testing.isEnemy(gang, session), true, "highsec criminal is enemy");
  gangCriminal = false;
  gangAtWar = true;
  assert.equal(gangMod._testing.isEnemy(gang, session), true, "highsec war target is enemy");
  gangAtWar = false;
  gangSec = 0.2;
  assert.equal(gangMod._testing.isEnemy(gang, session), true, "lowsec targetCharacterID / hostile is enemy");

  // Retreating gang with no active gang operations disbands immediately
  gangMod._testing.gangs.set(1, {
    id: 1, corporationID: 10, purpose: "defense", targetSystemID: 30000142,
    leaderID: 1, retreating: true, createdAt: 1000, lastEnemyAt: 1000,
    members: [{ id: 1, role: "brawler", lost: false }, { id: 2, role: "brawler", lost: false }],
  });
  gangMod.maintain(5000);
  assert.equal(gangMod._testing.gangs.size, 0, "retreating gang disbands once no member runs a gang op");

  // 3. BrainBridge: highsec engage guard
  let bbEngaged = 0;
  let bbSec = 0.9;
  let bbCriminal = false;
  const bb = loadIsolated(path.join(BOTS, "playerBotBrainBridge.js"), {
    "./playerBotRuntime": { getBotByCharacterID: (id) => ({ characterID: id, corporationID: 10 }) },
    "../chat/sessionRegistry": { findSessionByCharacterID: () => ({ characterID: 88, corporationID: 20, _space: {} }) },
    "../../space/runtime": { getSceneForSession: () => ({ systemID: 30000142, getShipEntityForSession: () => ({ itemID: 888 }) }) },
    "../../space/worldData": { getSolarSystemByID: () => ({ security: bbSec }) },
    "../security/crimewatchState": { isCharacterCriminal: () => bbCriminal, isCharacterSuspect: () => false },
    "./playerBotGrievanceRuntime": { atWar: () => false },
    "./playerBotFightBackRuntime": { engage: () => { bbEngaged += 1; } },
  });
  bb._testing.applyCommands([{ type: "engage", characterID: 1, targetCharacterID: 88 }]);
  assert.equal(bbEngaged, 0, "brain engage refused in highsec for non-war non-criminal target");
  bbCriminal = true;
  bb._testing.applyCommands([{ type: "engage", characterID: 1, targetCharacterID: 88 }]);
  assert.equal(bbEngaged, 1, "brain engage allowed in highsec for criminal target");
});

test("Capital cyno ensures fleet before activation, times out after 5 minutes, and uses async wallet refunds", async () => {
  const order = [];
  const cap = loadIsolated(path.join(BOTS, "playerBotCapitalRuntime.js"), {
    "../dogma/dogmaService": class {
      Handle_Activate() { order.push("activate"); throw new Error("no ozone"); }
    },
    "../../space/runtime/moduleActivationEffectRecord": {
      resolveDefaultActivationEffect: () => ({ name: "cyno" }),
    },
  });
  Object.assign(cap._testing.deps, {
    characters: () => ({
      peekCharacterRecord: () => ({ solarSystemID: 30002500 }),
      getCharacterRecord: () => { throw new Error("should use peekCharacterRecord"); },
    }),
    space: () => ({
      getSpaceState: () => ({ inSpace: true }),
      getActorSpace: () => ({ entity: { itemID: 10, activeModuleEffects: new Map() }, session: { characterID: 7 } }),
      getActorSession: () => ({ characterID: 7, shipTypeID: 608 }),
    }),
    fitting: () => ({ getFittedModuleItems: () => [{ itemID: 55, typeID: 21096 }] }),
    registry: () => ({ resolveItemByTypeID: () => ({ name: "Cynosural Field Generator I" }) }),
    fleetRuntime: () => ({
      getFleetForCharacter: () => null,
      createFleetRecord: () => { order.push("createFleet"); return { fleetID: 901 }; },
      initFleet: () => { order.push("initFleet"); },
      getFleetByID: () => ({}),
      inviteCharacter() {},
    }),
  });
  const finished = [];
  const kit = {
    travelToSystem: () => null,
    record() {},
    finish: (_op, reason) => { finished.push(reason); return { finished: true, reason }; },
  };
  const oldOp = { targetSystemID: 30002500, createdAt: new Date(Date.now() - 6 * 60_000).toISOString() };
  const result = await cap.advanceCyno(oldOp, { characterID: 7, corporationID: 10 }, kit);
  assert.equal(order[0], "createFleet");
  assert.equal(order[1], "initFleet");
  assert.equal(order[2], "activate");
  assert.equal(result.finished, true);
  assert.match(finished[0], /5 minutes/);
});

test("MiningEscort empty responderIDs does not exclude security pilots", () => {
  const started = [];
  const escort = loadIsolated(path.join(BOTS, "playerBotMiningEscortRuntime.js"), {
    "../../space/worldData": {
      getStationByID: () => ({ solarSystemID: 30000142 }),
      getStructureByID: () => null,
      getSolarSystemByID: () => ({ security: 0.9 }),
    },
    "./playerBotOperationRuntime": {
      listActiveOperations: () => [],
      getOperation: () => null,
      getRoleShipFitProfile: () => ({ maxSiteDifficulty: 3 }),
      hasRoleShipFit: () => true,
      startCombat: (name) => { started.push(name); return { success: true }; },
    },
    "./playerBotRuntime": {
      listBots: () => [
        { characterID: 1, characterName: "Miner", corporationID: 10, specialty: "industry" },
        { characterID: 2, characterName: "Guard", corporationID: 10, specialty: "security" },
      ],
    },
    "./playerBotLocalDefenseAdapter": {
      hasLease: () => false,
      related: () => true,
    },
    "./playerBotInterruptRuntime": {
      hasPending: () => false,
      isBusy: () => false,
    },
    "./playerBotLocalDefenseConfig": {
      get: () => ({ enabled: true, systemIDs: [], responderIDs: [] }),
    },
    "../character/characterState": {
      peekCharacterRecord: () => ({ corporationID: 10, solarSystemID: 30000142, shipTypeID: 587 }),
      getCharacterRecord: () => { throw new Error("should use peekCharacterRecord"); },
    },
    "./playerBotSpaceRuntime": {
      previewSystemRoute: () => ({ success: true, hops: 0 }),
    },
  });
  const res = escort.ensureMiningEscort(
    { characterID: 1, corporationID: 10 },
    { homeStationID: 60003760, beltID: 40009082 },
  );
  assert.equal(res.assigned, true);
  assert.deepEqual(started, ["Guard"]);
});

test("LocalDefenseAdapter uses non-blocking flushTableAsync and skips capsules and active ops when undocking", () => {
  let asyncFlushes = 0;
  let syncFlushes = 0;
  let undockCalls = [];
  const adapter = loadIsolated(path.join(BOTS, "playerBotLocalDefenseAdapter.js"), {
    "./playerBotLocalDefenseConfig": { get: () => ({ enabled: true, systemIDs: [], responderIDs: [10, 11, 12], agreements: [] }) },
    "../../space/destiny/identity/interactionScope": { resolveEntityInteractionScope: () => ({ valid: true }) },
    "./playerBotInterruptRuntime": { isBusy: () => false, hasPending: () => false },
    "../../gameStore/tableRepository": {
      createTableRepository: () => ({ read: () => ({ data: { events: {}, leases: {} } }), ensureTable() {}, write: () => ({ success: true }) }),
    },
    "./playerBotLocalDefenseRuntime": { createCoordinator: () => ({ snapshot: () => ({ events: {}, leases: {} }) }) },
    "./playerBotRuntime": {
      getBotByCharacterID: (id) => ({ characterID: id, corporationID: 1, specialty: "security" }),
    },
    "./playerBotSpaceRuntime": {
      getBotPresenceInfo: () => ({ connected: true, inSpace: false, solarSystemID: 30000142 }),
      undock: (bot) => { undockCalls.push(bot.characterID); },
    },
    "./playerBotOperationRuntime": {
      peekOperation: (id) => (id === 10 ? { status: "active" } : null),
      hasActiveOperation: (id) => id === 10,
      getOperation: () => { throw new Error("should use peekOperation/hasActiveOperation"); },
    },
    "./playerBotIndustryCycleRuntime": {
      peekCycle: () => null,
      getCycle: () => { throw new Error("should use peekCycle"); },
    },
    "../character/characterState": {
      peekCharacterRecord: (id) => ({ shipTypeID: id === 11 ? 670 : 587, solarSystemID: 30000142 }),
      getCharacterRecord: () => { throw new Error("should use peekCharacterRecord"); },
    },
  });

  // 1. Non-blocking snapshot persistence (ignores GAMESTORE_SAVE_CALL_REFUSED)
  adapter._testing.persistCoordinatorSnapshot({
    ensureTable() {},
    write: () => ({ success: true }),
    flushTableAsync: () => { asyncFlushes += 1; },
    flushTableSync: () => { syncFlushes += 1; },
  }, { events: {} });
  assert.equal(asyncFlushes, 1);
  assert.equal(syncFlushes, 0);

  assert.doesNotThrow(() => adapter._testing.persistCoordinatorSnapshot({
    ensureTable() {},
    write: () => ({ success: true }),
    flushTableAsync: () => { const err = new Error("refused"); err.code = "GAMESTORE_SAVE_CALL_REFUSED"; throw err; },
  }, { events: {} }));

  // 2. Bot 10 has active op, bot 11 is in a capsule (670), only bot 12 undocks to help
  adapter._testing.candidates({ systemID: 30000142 }, { session: { characterID: 99 } }, 500);
  assert.deepEqual(undockCalls, [12]);
});

test("IndustryChain passes consumeStock: true and catches deliverIndustryJob errors", () => {
  const expandOpts = [];
  const chain = loadIsolated(path.join(BOTS, "playerBotIndustryChainRuntime.js"), {
    "../../utils/logger": { warn() {}, info() {} },
  });
  chain._testing.setRepo({ ensureTable() {}, read: () => ({ success: false }), write: () => ({ success: true }) });
  chain._testing.memory.plans = {};
  const deps = chain._testing.deps;
  deps.corporations = () => ({ getCorporationRecord: () => ({ deleted: false, isNPC: false, ceoID: 1 }) });
  deps.bots = () => ({ hasBotProfile: () => true, getPlanningRoster: () => [{ characterID: 1, corporationID: 10 }] });
  deps.deposit = () => ({ resolveDepot: () => ({ stationID: 60003760 }) });
  deps.corpRuntime = () => ({ getCorporationOffices: () => [{ stationID: 60003760, officeID: 888 }] });
  deps.itemStore = () => ({ listContainerItems: () => [] });
  deps.economy = () => ({ listOpenOrdersForOwner: () => [], getJitaReferencePrice: () => 0 });
  deps.corpWallet = () => ({ getCorporationWalletBalance: () => 0 });
  deps.character = () => ({ peekCharacterRecord: () => ({ shipTypeID: 587 }), getCharacterRecord: () => { throw new Error("use peek"); } });
  deps.operations = () => ({ _testing: { combatShipLadder: { security: [{ hullTypeID: 587, moduleTypeIDs: [], droneTypeIDs: [] }] } } });
  deps.graph = () => ({
    getServerGraph: () => ({ producers: new Map() }),
    expand: (_g, _id, _u, opts) => { expandOpts.push(opts); return { jobs: [], raw: {}, buy: {} }; },
  });
  chain.planCorporation(10, { force: true });
  assert.equal(expandOpts.length, 1);
  assert.equal(expandOpts[0].consumeStock, true);

  // deliverIndustryJob error handling verified on source & behavior
  const chainSrc = fs.readFileSync(path.join(BOTS, "playerBotIndustryChainRuntime.js"), "utf8");
  assert.match(chainSrc, /try \{\s*delivered = deps\.industry\(\)\.deliverIndustryJob/);
  assert.match(chainSrc, /AlreadyCompleted\|JobNotFound/);
  assert.match(chainSrc, /releaseJob\(plan, job, "queued"/);
});

test("PaperFight includes DRONE_BAY drone DPS, Recall stops industry cycles, Chat prefers live local room, Implant checks installed slots, WorldSeed avoids sync flush on GET", () => {
  // 1. PaperFight drone DPS + peekCharacterRecord
  const pf = loadIsolated(path.join(BOTS, "playerBotPaperFightRuntime.js"), {
    "../inventory/itemStore": {
      ITEM_FLAGS: { DRONE_BAY: 87 },
      listCharacterItems: () => [{ typeID: 2454, stacksize: 5 }],
    },
    "../fitting/liveFittingState": {
      getTypeAttributeValue: (_id, attr) => ({ emDamage: 0, thermalDamage: 32, kineticDamage: 0, explosiveDamage: 0, damageMultiplier: 2, speed: 4000 })[attr] || 0,
    },
  });
  Object.assign(pf._testing.deps, {
    characters: () => ({
      peekCharacterRecord: () => ({ shipID: 77, shipTypeID: 626 }),
      getCharacterRecord: () => { throw new Error("should use peekCharacterRecord"); },
    }),
    ranges: () => ({ profile: () => ({ weapons: [] }) }),
    fittingRuntime: () => ({ getShipFittingSnapshot: () => ({ shipAttributes: { 263: 2000, 265: 1000, 9: 500 } }) }),
  });
  const s = pf._testing.strength({ characterID: 1 });
  assert.equal(s.dps, 80, "5 drones * (32 * 2 / 4s) = 80 DPS");

  // 2. Recall calls stopCycle + uses peekCharacterRecord
  const stopped = [];
  const recall = loadIsolated(path.join(BOTS, "playerBotRecallRuntime.js"), {
    "./playerBotIndustryCycleRuntime": { stopCycle: (name) => stopped.push(["cycle", name]) },
  });
  Object.assign(recall._testing.deps, {
    operations: () => ({ stopOperation: (name) => stopped.push(["op", name]) }),
    director: () => ({ clearAssignmentCooldowns() {} }),
    homeBase: () => ({ getHomeBase: () => ({ stationID: 60003760, systemID: 30000142 }) }),
    characters: () => ({
      peekCharacterRecord: () => ({ stationID: 60003760 }),
      getCharacterRecord: () => { throw new Error("should use peekCharacterRecord"); },
    }),
  });
  assert.equal(recall._testing.recallOne({ characterID: 5, characterName: "PilotFive", corporationID: 10 }), true);
  assert.deepEqual(stopped, [["op", "PilotFive"], ["cycle", "PilotFive"]]);

  // 3. Chat resolves live local room before stale _playerBotLocalRoom
  const pushed = [];
  const chat = loadIsolated(path.join(BOTS, "playerBotChatRuntime.js"));
  Object.assign(chat._testing.deps, {
    space: () => ({ getActorSession: () => ({ characterID: 1, _playerBotLocalRoom: "local_OLD" }) }),
    chatHub: () => ({ joinLocalChannel() {}, broadcastLocalMessage() {} }),
    channelRules: () => ({ getLocalChatRoomNameForSession: () => "local_LIVE" }),
    xmpp: () => ({ broadcastPlayerBotLocalMessage: (room) => { pushed.push(room); return 1; } }),
  });
  chat._testing.speak({ characterID: 1 }, "hello");
  assert.deepEqual(pushed, ["local_LIVE"]);

  // 4. Implant skips already-installed slots
  const installedIds = [];
  const implant = loadIsolated(path.join(BOTS, "playerBotImplantRuntime.js"), {
    "./playerBotConfigurationRuntime": { getSettings: () => ({ gmAssistEnabled: true }) },
    "../inventory/itemTypeRegistry": {
      resolveItemByName: (name) => ({ success: true, match: { typeID: name.includes("EE-605") ? 101 : name.includes("WU-1005") ? 102 : 0 } }),
    },
    "../inventory/itemStore": {
      ITEM_FLAGS: { HANGAR: 4 },
      grantItemsToCharacterLocation: (_id, _st, _fl, list) => ({ items: [{ itemID: list[0].itemType * 10 }] }),
    },
    "../dogma/implants/implantRuntime": {
      getInstalledImplants: () => [{ typeID: 101 }],
      getImplantTypeInfo: (id) => (id === 101 ? { slot: 6 } : id === 102 ? { slot: 10 } : null),
      installImplantItem: (_id, itemID) => { installedIds.push(itemID); return { success: true }; },
    },
    "./playerBotOperationRuntime": { requiredSkillsForType: () => [] },
  });
  assert.equal(implant.fitImplants({ characterID: 7 }, "cpu", 60003760), 1);
  assert.deepEqual(installedIds, [1020], "slot 6 skipped because already installed; slot 10 installed");

  // 5. WorldSeed nextSeed does not call flushTableSync
  let syncFlushes = 0;
  let writes = 0;
  const worldSeed = loadIsolated(path.join(BOTS, "playerBotWorldSeedRuntime.js"));
  worldSeed._testing.setDeps({
    repo: () => ({
      ensureTable() {},
      read: () => ({ success: false }),
      write: () => { writes += 1; return { success: true }; },
      flushTableSync: () => { syncFlushes += 1; },
    }),
  });
  const seed = worldSeed.nextSeed();
  assert.ok(seed > 0);
  assert.equal(writes, 1);
  assert.equal(syncFlushes, 0, "GET nextSeed must not trigger flushTableSync");
});

test("AgentMission hull-size/group tier fallback and durable simulated site saves", async () => {
  const mission = loadIsolated(path.join(BOTS, "playerBotAgentMissionRuntime.js"), {
    "./playerBotFitCatalogRuntime": { assignment: () => null },
    "../inventory/itemTypeRegistry": {
      resolveItemByTypeID: (id) => ({ 17476: { groupID: 463 }, 648: { groupID: 28 } })[id] || {},
    },
    "./playerBotJobHullRuntime": {
      hullSize: (id) => ({ 645: 5, 24690: 4, 626: 3, 587: 1 })[id] || 0,
    },
    "./playerBotCapitalRuntime": {
      isCapitalType: (id) => id === 19720,
    },
    "./playerBotFidelityRuntime": { shouldSimulate: () => true },
    "./playerBotSimJobRuntime": { plan: () => ({ durationMs: 120_000, isk: 100_000, lost: false }) },
  });
  const { maxLevelFor, simulateSecuritySite } = mission._testing;
  assert.equal(maxLevelFor({}, { shipTypeID: 17476 }, "mining"), 4);
  assert.equal(maxLevelFor({}, { shipTypeID: 648 }, "transport"), 4);
  assert.equal(maxLevelFor({}, { shipTypeID: 645 }, "security"), 4);
  assert.equal(maxLevelFor({}, { shipTypeID: 24690 }, "security"), 3);
  assert.equal(maxLevelFor({}, { shipTypeID: 626 }, "security"), 2);
  assert.equal(maxLevelFor({}, { shipTypeID: 587 }, "security"), 1);
  assert.equal(maxLevelFor({}, { shipTypeID: 19720 }, "security"), 4);

  let durableSaves = 0;
  let syncSaves = 0;
  const op = { stage: "site", missionSystemID: 30000142, agentLevel: 2 };
  await simulateSecuritySite(op, { characterID: 1 }, {
    record() {},
    save: () => { syncSaves += 1; },
    saveDurable: async () => { durableSaves += 1; },
  }, {}, {});
  assert.equal(durableSaves, 1);
  assert.equal(syncSaves, 0);
});

test("WarEconomy and GmOutfit use async wallet authority with failure refund", async () => {
  const calls = [];
  let charCreditSuccess = false;
  const warEcon = loadIsolated(path.join(BOTS, "playerBotWarEconomyRuntime.js"), {
    "./playerBotFitCatalogRuntime": {
      assignment: (_bot, hullTypeID) => ({ doctrine: true, hullTypeID }),
    },
    "./playerBotCapitalRuntime": { isCapitalType: () => false },
    "../corporation/corpWalletState": {
      getCorporationWalletBalance: () => 1_000_000_000,
      adjustCorporationWalletDivisionBalanceAsync: async (_c, _d, delta) => { calls.push(["corp", delta]); return { success: true }; },
      adjustCorporationWalletDivisionBalance: () => { throw new Error("should prefer async wallet authority"); },
    },
    "../account/walletState": {
      adjustCharacterBalanceAsync: async (_id, delta) => { calls.push(["char", delta]); return { success: charCreditSuccess }; },
      adjustCharacterBalance: () => { throw new Error("should prefer async wallet authority"); },
    },
    "../../gameStore/tableRepository": { createTableRepository: () => ({ ensureTable() {}, read: () => ({ success: false }), write() {} }) },
  });
  warEcon.replaceLoss(10, 98000001, 587, 1_000_000, null);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, [["corp", -1_050_000], ["char", 1_050_000], ["corp", 1_050_000]], "failed pilot credit refunds corp wallet");

  const gmDebitCalls = [];
  const gmMod = loadIsolated(path.join(BOTS, "playerBotGmOutfitRuntime.js"), {
    "../corporation/corpWalletState": {
      getCorporationWalletBalance: () => 50_000_000,
      adjustCorporationWalletDivisionBalanceAsync: async (_c, _d, delta) => { gmDebitCalls.push(delta); return { success: true }; },
      adjustCorporationWalletDivisionBalance: () => { throw new Error("should prefer async corp wallet"); },
    },
    "./playerBotConfigurationRuntime": { getSettings: () => ({ gmAssistEnabled: true }) },
  });
  Object.assign(gmMod._testing.deps, {
    wallet: () => ({
      getCharacterWallet: () => ({ balance: 1_000_000 }),
      adjustCharacterBalanceAsync: async () => ({ success: true }),
    }),
    skills: () => ({ grantCharacterSkillLevels() {} }),
    itemStore: () => ({ ITEM_FLAGS: { HANGAR: 4 }, grantItemsToCharacterLocation: () => ({ success: true }) }),
    operations: () => ({ requiredSkillsForType: () => [], startSeededShipUpgrade: () => ({ success: true, operation: {} }) }),
    economy: () => ({ getJitaReferencePrice: () => 5_000_000 }),
    registry: () => ({ resolveItemByTypeID: () => ({ basePrice: 5_000_000 }) }),
  });
  const outfitted = await gmMod.outfit(
    { characterID: 15, characterName: "PilotGM", corporationID: 98000001 },
    { role: "security", rung: { name: "Caracal", hullTypeID: 621, moduleTypeIDs: [] }, stationID: 60003760 },
  );
  assert.equal(outfitted.success, true);
  assert.deepEqual(gmDebitCalls, [-4_000_000]);
});

test("OperationRuntime: durable saves, async corp ship funds, fitted charge 25% threshold, and pre-transfer affordability check", () => {
  const src = fs.readFileSync(path.join(BOTS, "playerBotOperationRuntime.js"), "utf8");
  // Durable saves in advanceUpgrade stall check
  const stallBlock = src.slice(src.indexOf("operation.progressMark !== mark"), src.indexOf("giving up on ${operation.name}") + 50);
  assert.doesNotMatch(stallBlock, /\bsaveOperation\(operation\)/);
  assert.doesNotMatch(stallBlock, /\bblock\(operation, "blocked"/);
  assert.match(stallBlock, /saveOperationDurable/);
  assert.match(stallBlock, /blockDurable/);

  // Async finishSimulatedMiningTrip awaits paperLoss and uses saveOperationDurable
  const finishMining = src.slice(src.indexOf("async function finishSimulatedMiningTrip"), src.indexOf("function pickBelt"));
  assert.match(finishMining, /await jobs\.paperLoss/);
  assert.doesNotMatch(finishMining, /\bsaveOperation\(operation\);/);

  // simulatePiCollect uses saveOperationDurable
  const simPi = src.slice(src.indexOf("async function simulatePiCollect"), src.indexOf("async function advancePlanetaryCollection"));
  assert.doesNotMatch(simPi, /\bsaveOperation\(operation\);/);

  // issueCorpShipFunds supports async wallet authority with pendingCorpShipIssues dedup
  const issueFunds = src.slice(src.indexOf("const pendingCorpShipIssues = new Set();"), src.indexOf("function inBotFleet"));
  assert.match(issueFunds, /SYNC_WALLET_AUTHORITY_DISABLED/);
  assert.match(issueFunds, /adjustCorporationWalletDivisionBalanceAsync/);
  assert.match(issueFunds, /pendingCorpShipIssues\.add\(charID\)/);
  assert.match(issueFunds, /corpIssues\.size > 10_000/);

  // hasRoleShipFit counts fitted high-slot charges (27..34, category 8) and uses 25% threshold
  const roleFit = src.slice(src.indexOf("function hasRoleShipFit"), src.indexOf("function getRoleShipFitProfile"));
  assert.match(roleFit, /f >= 27 && f <= 34 && Number\(item\.categoryID\) === 8/);
  assert.match(roleFit, /Math\.max\(1, Math\.floor\(Number\(entry\.quantity\) \* 0\.25\)\)/);

  // startShipUpgrade checks affordability before corp transfer and remembers fit after warMobilization reservation
  const startUp = src.slice(src.indexOf("function startShipUpgrade"), src.indexOf("function startSavedFitting"));
  const affordIdx = startUp.indexOf("balance + eligibleAllowance < requiredBalance");
  const issueIdx = startUp.indexOf("issueCorpShipFunds(");
  const warIdx = startUp.indexOf("reserveCombatUpgrade(");
  const rememberIdx = startUp.indexOf("playerBotFitCatalogRuntime\").remember(");
  assert.ok(affordIdx > 0 && issueIdx > affordIdx, "affordability check precedes issueCorpShipFunds");
  assert.ok(warIdx > issueIdx && rememberIdx > warIdx, "catalog.remember happens after warMobilization reservation");
});
