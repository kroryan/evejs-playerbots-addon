"use strict";

// Mining safety: a miner under fire must never wait forever for an escort
// that is dead, player-controlled or never engages; a destroyed escort is
// replaced; stale wait state must not poison the next trip. The last test
// drives one miner operation through help, escort engagement, the threat
// clearing and mining resuming, using the real MinerDefense runtime and a
// MiningEscort-shaped escort state. Emergency-retreat travel failures keep
// their reason and help latch on a bounded retry (never a terminal block on
// the hostile grid, never mining again until docked), and a failed scene
// lookup is unknown, not "attacker gone", so it cannot resume mining; a
// scene that stays unreadable past the bound escalates to the emergency
// retreat instead of stranding the miner on a missing scene forever.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const dir = path.resolve(__dirname, "../integration/server/server/src/services/playerbots");
const NOW = 1_700_000_000_000;
const BELT = 500;
const SYSTEM = 1000;
const GROUP = `${SYSTEM}:${BELT}`;
const ATTACKER = 777;

// ---------------------------------------------------------------- escort rig
function escortRig({ bots, records, activeOps = [], controlled = [] } = {}) {
  const started = [];
  const opsByChar = new Map();
  for (const op of activeOps) opsByChar.set(Number(op.characterID), op);
  const services = {
    "../../space/worldData": {
      getStationByID: () => ({ solarSystemID: SYSTEM }),
      getStructureByID: () => null,
      getSolarSystemByID: () => ({ security: 0.9 }),
    },
    "../character/characterState": {
      peekCharacterRecord: (id) => records[Number(id)] || {},
      getCharacterRecord: () => { throw new Error("should peek"); },
    },
    "./playerBotRuntime": {
      listBots: () => bots,
      getBotByCharacterID: (id) => bots.find((b) => Number(b.characterID) === Number(id)) || null,
    },
    "./playerBotOperationRuntime": {
      listActiveOperations: () => activeOps,
      listActiveOperationRecords: () => activeOps,
      getOperation: (id) => opsByChar.get(Number(id)) || null,
      getRoleShipFitProfile: () => ({ maxSiteDifficulty: 3 }),
      hasRoleShipFit: () => true,
      startCombat: (name, mode, opts = {}) => {
        const bot = bots.find((b) => b.characterName === name);
        if (!bot) return { success: false, message: "no such bot" };
        started.push(name);
        const op = {
          characterID: bot.characterID, kind: "combat", mode, status: "active", stage: "engage",
          miningEscortGroupKey: GROUP, miningEscortBeltID: BELT, miningEscortFitTier: 3,
          miningEscortForCharacterID: Number(opts.miningEscortForCharacterID) || 0, targetID: null,
        };
        opsByChar.set(bot.characterID, op);
        activeOps.push(op);
        return { success: true };
      },
    },
    "./playerBotSpaceRuntime": {
      previewSystemRoute: () => ({ success: true, hops: 0 }),
      getSpaceState: () => ({ inSpace: true, systemID: SYSTEM, distanceTo: () => 100 }),
    },
    "./playerBotLocalDefenseAdapter": { hasLease: () => false, related: () => true },
    "./playerBotLocalDefenseConfig": { get: () => ({ enabled: true, systemIDs: [], responderIDs: [], agreements: [] }) },
    "./playerBotInterruptRuntime": { hasPending: () => false, isBusy: () => false },
    "./playerBotCapacityRuntime": { getHumanControlledBotIDs: () => new Set(controlled) },
  };
  const filename = path.join(dir, "playerBotMiningEscortRuntime.js");
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module: mod, Map, Set, Date, performance, JSON, Math, process: { env: {} },
    require(id) {
      assert.ok(Object.hasOwn(services, id), "Unexpected dependency: " + id);
      return services[id];
    },
  }, { filename });
  return { escort: mod.exports, started, activeOps, opsByChar };
}

const rec = (shipTypeID = 587) => ({ corporationID: 10, solarSystemID: SYSTEM, shipTypeID });
const minerBot = { characterID: 1, characterName: "Miner", corporationID: 10, specialty: "industry" };
const guard2 = { characterID: 2, characterName: "Guard2", corporationID: 10, specialty: "security" };
const guard3 = { characterID: 3, characterName: "Guard3", corporationID: 10, specialty: "security" };

test("ensureMiningEscort replaces a destroyed escort instead of returning it forever", () => {
  const deadOp = {
    characterID: 2, kind: "combat", status: "active", stage: "engage", escortShipLost: true,
    miningEscortGroupKey: GROUP, miningEscortBeltID: BELT, miningEscortFitTier: 1, targetID: ATTACKER,
  };
  const rig = escortRig({
    bots: [minerBot, guard2, guard3],
    records: { 1: rec(), 2: rec(670), 3: rec() },
    activeOps: [deadOp],
  });
  const miningOp = {
    characterID: 1, escortCharacterID: 2, escortCharacterName: "Guard2", escortFitTier: 1,
    beltID: BELT, miningEscortSystemID: SYSTEM, homeStationID: 600,
  };
  const res = rig.escort.ensureMiningEscort(minerBot, miningOp);
  assert.equal(res.destroyed, undefined);
  assert.equal(res.assigned, true);
  assert.equal(res.characterID, 3);
  assert.deepEqual(rig.started, ["Guard3"]);
  assert.equal(miningOp.escortCharacterID, 3);
});

test("ensureMiningEscort never starts a combat job for a player-controlled pilot", () => {
  const rig = escortRig({
    bots: [minerBot, guard2, guard3],
    records: { 1: rec(), 2: rec(), 3: rec() },
    activeOps: [],
    controlled: [2],
  });
  const miningOp = { characterID: 1, beltID: BELT, miningEscortSystemID: SYSTEM, homeStationID: 600 };
  const res = rig.escort.ensureMiningEscort(minerBot, miningOp);
  assert.equal(res.assigned, true);
  assert.equal(res.characterID, 3);
  assert.deepEqual(rig.started, ["Guard3"]);
});

test("findPendingMiningEscortRequest: player-controlled, expired and destroyed-cover cases", () => {
  const miningOp = {
    characterID: 1, kind: "mine", status: "active", stage: "mining", beltID: BELT,
    miningEscortSystemID: SYSTEM, homeStationID: 600, lastVisiblePirateNpcCount: 1,
    lastPirateScanAtMs: NOW,
  };
  const rig = escortRig({
    bots: [minerBot, guard2, guard3],
    records: { 1: rec(), 2: rec(), 3: rec() },
    activeOps: [miningOp],
    controlled: [2],
  });
  // A pilot a player is directing must not be offered the escort job.
  assert.equal(rig.escort.findPendingMiningEscortRequest(guard2, { now: NOW }), null);
  // A free pilot sees the fresh request.
  const req = rig.escort.findPendingMiningEscortRequest(guard3, { now: NOW });
  assert.ok(req && req.characterID === 1 && req.groupKey === GROUP);
  // The same sighting 91 s old is expired evidence and pulls nobody.
  assert.equal(rig.escort.findPendingMiningEscortRequest(guard3, { now: NOW + 91_000 }), null);

  // A destroyed escort no longer covers the belt, so a replacement is offered.
  const deadOp = {
    characterID: 2, kind: "combat", status: "active", stage: "engage", escortShipLost: true,
    miningEscortGroupKey: GROUP, miningEscortBeltID: BELT, miningEscortFitTier: 3, targetID: ATTACKER,
  };
  const rig2 = escortRig({
    bots: [minerBot, guard2, guard3],
    records: { 1: rec(), 2: rec(670), 3: rec() },
    activeOps: [miningOp, deadOp],
  });
  const req2 = rig2.escort.findPendingMiningEscortRequest(guard3, { now: NOW });
  assert.ok(req2 && req2.characterID === 1, "destroyed escort must not count as cover");
});

test("findPendingMiningEscortTarget compat accessor stays exported and fit-gated", () => {
  const miningOp = {
    characterID: 1, kind: "mine", status: "active", stage: "mining", beltID: BELT,
    miningEscortSystemID: SYSTEM, homeStationID: 600, lastVisiblePirateNpcCount: 1,
    lastPirateScanAtMs: NOW,
  };
  const rig = escortRig({
    bots: [minerBot, guard2, guard3],
    records: { 1: rec(), 2: rec(), 3: rec() },
    activeOps: [miningOp],
    controlled: [2],
  });
  assert.equal(typeof rig.escort.findPendingMiningEscortTarget, "function",
    "public compatibility accessor must not be deleted");
  assert.equal(rig.escort.findPendingMiningEscortTarget(guard2, NOW), null,
    "player-controlled pilot is still excluded");
  const req = rig.escort.findPendingMiningEscortTarget(guard3, NOW);
  assert.ok(req && req.characterID === 1 && req.groupKey === GROUP,
    "fit-qualified free pilot still sees the request via the accessor");
});

test("ensureMiningEscort shares one live guard between miners and does not duplicate it", () => {
  const liveOp = {
    characterID: 3, kind: "combat", status: "active", stage: "engage",
    miningEscortGroupKey: GROUP, miningEscortBeltID: BELT, miningEscortFitTier: 3,
    miningEscortForCharacterID: 1, targetID: ATTACKER,
  };
  const rig = escortRig({
    bots: [minerBot, guard2, guard3],
    records: { 1: rec(), 2: rec(), 3: rec() },
    activeOps: [liveOp],
  });
  const miningOp = { characterID: 1, beltID: BELT, miningEscortSystemID: SYSTEM, homeStationID: 600 };
  const res = rig.escort.ensureMiningEscort(minerBot, miningOp);
  assert.equal(res.assigned, true);
  assert.equal(res.characterID, 3);
  assert.deepEqual(rig.started, []);
});

// ------------------------------------------------------------- miner defense
const defense = require(path.join(dir, "playerBotMinerDefenseRuntime.js"));
const minerEntity = { itemID: 9001, conditionState: { shieldCharge: 1, armorDamage: 0, damage: 0 } };
const sceneStub = {
  systemID: SYSTEM,
  present: true,
  getEntityByID: (id) => (sceneStub.present && Number(id) === ATTACKER ? { itemID: ATTACKER, itemName: "Angel Raider" } : null),
};
{
  const d = defense._testing.deps;
  d.space = () => ({ getActorSpace: () => ({ entity: minerEntity, scene: sceneStub, session: {} }) });
  d.combat = () => ({ isCombatDroneType: () => true, getControlledCombatDrones: () => [] });
  d.fleet = () => ({ liveGuardFor: () => 0, _combatKit: { weaponModules: () => [] } });
  d.fightBack = () => ({ engage: () => ({ engaged: true }) });
  d.chat = () => ({ onAttacked: () => Promise.resolve() });
  d.brain = () => ({ noteEvent: () => true });
  d.itemStore = () => ({ ITEM_FLAGS: { DRONE_BAY: 87 }, listCharacterItems: () => [{ flagID: 87, typeID: 2203 }] });
}
function setTank(tank) {
  minerEntity.conditionState = { shieldCharge: tank, armorDamage: 1 - tank, damage: 0 };
}

test("miner defense exposes one personality flee threshold and respond agrees with it", () => {
  assert.equal(typeof defense.fleeThreshold, "function");
  const bot = { characterID: 4242 };
  const threshold = defense.fleeThreshold(bot.characterID);
  assert.ok(Number.isFinite(threshold) && threshold >= 0.2 && threshold <= 0.6, `threshold ${threshold}`);
  setTank(threshold - 0.05);
  const calls = [];
  const action = defense.respond(bot, { itemID: ATTACKER, itemName: "Angel Raider" }, { systemID: SYSTEM },
    { kind: "mine" }, { setMiningIncomingThreat: (id, aid, details) => calls.push(details.action) });
  assert.equal(action, "retreat");
  assert.deepEqual(calls, ["retreat"]);
  setTank(1);
});

// ------------------------------------------------- operation advanceMining rig
function extractAdvanceMining() {
  const src = fs.readFileSync(path.join(dir, "playerBotOperationRuntime.js"), "utf8");
  const slice = (pattern) => {
    const m = pattern.exec(src);
    assert.ok(m, "function missing: " + pattern);
    const end = src.indexOf("\n}", m.index);
    assert.ok(end > m.index);
    return src.slice(m.index, end + 2);
  };
  return [
    slice(/^function clearMiningEscortWait\(/m),
    slice(/^function clearMiningSceneReadFailure\(/m),
    slice(/^function readMiningThreatScene\(/m),
    slice(/^async function handleMiningSceneReadFailure\(/m),
    slice(/^function clearMiningRetreatFailure\(/m),
    slice(/^function noteMiningRetreatTravelFailure\(/m),
    slice(/^async function advanceMining\(/m),
  ].join("\n");
}

function miningRig({ escortState, travelStep = null } = {}) {
  const bot = { characterID: 1, characterName: "Miner", specialty: "industry" };
  const events = [];
  const space = {
    getActorSpace: () => ({ entity: minerEntity, scene: sceneStub, session: {} }),
    getSpaceState: () => ({
      inSpace: true, isCapsule: false, busy: false, warpScrambleStatus: 0, shield: 1,
      distanceTo: () => 0,
    }),
    stopMining: () => events.push("stop"),
    getNearbyPirateNpcCount: () => 0,
    mineNearestAsteroid: async () => {
      events.push("mine");
      return { success: true, targetID: 55, phase: "mining", moduleIDs: [11] };
    },
  };
  const escortStub = {
    state: escortState,
    getEscortState: () => escortStub.state,
    ensureMiningEscort: () => ({ assigned: false, changed: false }),
  };
  const ctx = {
    Date,
    STEP_DELAY_MS: 5_000, TRAVEL_DELAY_MS: 5_000, MINING_POLL_MS: 15_000,
    MINING_RAT_SCAN_PERSIST_MS: 15_000, MINING_ESCORT_DISPATCH_RANGE_METERS: 250_000,
    MINING_ESCORT_MAX_RESPONSE_WAIT_MS: 45_000, MINING_SCENE_READ_FAILURE_ESCALATE_MS: 20_000,
    WAIT_DELAY_MS: 300_000, BELT_DANGER_MS: 1_800_000,
    MAX_EMPTY_MINING_RETURNS: 3, MINING_APPROACH_METERS: 5_000,
    ACTIVE_STATUSES: new Set(["active", "holding"]),
    record: (op, msg) => { op.lastAction = msg; },
    saveOperation: async () => {}, saveOperationDurable: async () => {},
    block: (op, status, msg) => { op.status = status; op.lastError = msg; return { delayMs: 1 }; },
    blockDurable: (op, status, msg) => { op.status = status; op.lastError = msg; return { delayMs: 1 }; },
    getSpace: () => space,
    getInventory: () => ({
      unloadCargo: () => ({ success: true, unloaded: {} }),
      getCargoCapacity: () => ({ capacity: 1000, free: 900, used: 100 }),
    }),
    oreInCargo: () => ({}),
    addCounts: () => {},
    hubStationFor: () => 600,
    minerEvacuationStation: () => 600,
    recallCombatDronesAndWait: async (op, b, def) => def.recallCombatDrones(b) === 0,
    getCharacterRecord: () => ({ shipID: 9001, shipTypeID: 587, solarSystemID: SYSTEM, stationID: 0 }),
    resolveBotByID: () => bot,
    getOperation: () => ctx.latest,
    executionOwners: new Map(),
    interruptions: { current: () => true, readUntilInterrupted: (o, p) => p },
    getMiningModules: () => [{ itemID: 11 }],
    isMiningCommandShip: () => false,
    fleetCommanderShouldWait: () => false,
    travelToStation: async (op, b, stationID) =>
      typeof travelStep === "function" ? travelStep(op, b, stationID) : travelStep,
    pickBelt: () => ({ itemID: BELT }),
    stationSystemID: () => SYSTEM,
    miningSystemOf: () => SYSTEM,
    miningTripSystemOf: () => SYSTEM,
    clearRouteTask: () => {},
    normalizePositiveInteger: (v) => { const n = Math.trunc(Number(v)); return Number.isSafeInteger(n) && n > 0 ? n : 0; },
    startSimulatedMiningTrip: () => null,
    finishSimulatedMiningTrip: async () => ({ delayMs: 1 }),
    observeLiveMiningTrip: () => {},
    latest: null,
    require(id) {
      if (id === "./playerBotMinerDefenseRuntime") return defense;
      if (id === "./playerBotMiningEscortRuntime") return escortStub;
      if (id === "./playerBotCombatRuntime") return { getControlledCombatDrones: () => [] };
      if (id === "./playerBotEconomyRuntime") return { isJitaStation: () => false };
      if (id === "./playerBotMoonMiningRuntime") return { fieldFor: () => null, nextRock: () => 0 };
      if (id === "./playerBotFleetCommandRuntime") return {};
      throw new Error("unexpected require " + id);
    },
  };
  vm.createContext(ctx);
  vm.runInContext(extractAdvanceMining(), ctx);
  const minerOp = (overrides = {}) => ({
    operationID: "mine-op", characterID: 1, kind: "mine", status: "active", stage: "mining",
    miningThreatPolicyVersion: 2, trips: 0, oreMined: {}, marketStationID: 12345,
    optimizeMarketDestination: true, homeStationID: 600, beltID: BELT, tripStartedAt: Date.now(),
    maxTripMs: 900_000, miningCargoSnapshot: {}, ...overrides,
  });
  const advance = async (op) => { ctx.latest = op; return ctx.advanceMining(op, bot); };
  return { bot, events, advance, minerOp, escortStub, space, ctx };
}

function escortThreat(overrides = {}) {
  return {
    attackerEntityID: ATTACKER, attackerCharacterID: null, attackerName: "Angel Raider",
    escortCharacterID: 12, receivedAtMs: Date.now(), action: "escort", ...overrides,
  };
}

test("escort fight: a miner whose tank collapses withdraws even while its escort is engaging", async () => {
  sceneStub.present = true;
  setTank(0.05);
  const rig = miningRig({
    escortState: {
      assigned: true, destroyed: false, onGrid: true, engaging: true, ready: true,
      characterID: 12, characterName: "Guard",
      operation: { status: "active", stage: "engage", targetID: ATTACKER, defensiveTargetID: ATTACKER },
    },
  });
  const op = rig.minerOp({ incomingThreat: escortThreat() });
  await rig.advance(op);
  assert.equal(op.incomingThreat.action, "retreat");
  assert.equal(op.stage, "return");
  assert.ok(op.dangerousBelts && op.dangerousBelts[BELT], "belt marked dangerous");
  setTank(1);
});

test("escort fight: missing or stale response timestamp cannot strand the miner indefinitely", async () => {
  sceneStub.present = true;
  setTank(1);
  const notEngaging = {
    assigned: true, destroyed: false, onGrid: true, engaging: false, ready: false,
    characterID: 12, characterName: "Guard",
    operation: { status: "active", stage: "engage", targetID: null, defensiveTargetID: null },
  };
  // No receivedAtMs at all (legacy/persisted record): waiting must still expire.
  const rig1 = miningRig({ escortState: notEngaging });
  const op1 = rig1.minerOp({ incomingThreat: escortThreat({ receivedAtMs: 0 }) });
  await rig1.advance(op1);
  assert.equal(op1.stage, "return", "miner retreats instead of waiting forever");
  assert.equal(op1.incomingThreat.action, "retreat");

  // A plainly expired response (escort never engaged within 20 s) also retreats.
  const rig2 = miningRig({ escortState: notEngaging });
  const op2 = rig2.minerOp({ incomingThreat: escortThreat({ receivedAtMs: Date.now() - 30_000 }) });
  await rig2.advance(op2);
  assert.equal(op2.stage, "return");
});

test("defend fight: operation honours the miner's personality flee threshold, not just 40%", async () => {
  sceneStub.present = true;
  setTank(0.5);
  const saved = defense.fleeThreshold;
  defense.fleeThreshold = () => 0.55;
  try {
    const rig = miningRig({ escortState: { assigned: false, destroyed: false } });
    const op = rig.minerOp({ incomingThreat: escortThreat({ action: "defend", escortCharacterID: null }) });
    await rig.advance(op);
    assert.equal(op.incomingThreat.action, "retreat");
    assert.equal(op.stage, "return");
  } finally {
    defense.fleeThreshold = saved;
    setTank(1);
  }
});

test("destroyed escort: miner leaves, the dead assignment and stale wait are cleared for the next trip", async () => {
  sceneStub.present = false;
  setTank(1);
  const rig = miningRig({
    escortState: { assigned: true, destroyed: true, characterID: 12, characterName: "Guard" },
  });
  const op = rig.minerOp({
    escortCharacterID: 12, escortCharacterName: "Guard", escortFitTier: 1,
    miningEscortWaiting: true, miningEscortWaitStartedAtMs: Date.now() - 3_600_000,
  });
  await rig.advance(op);
  assert.equal(op.stage, "return");
  assert.ok(!op.escortCharacterID, "dead escort assignment cleared");
  assert.ok(!op.miningEscortWaiting, "stale escort wait cleared");
  assert.ok(!op.miningEscortWaitStartedAtMs, "stale wait start cleared");
});

test("retreat arrival clears the escort wait so the next trip gets a full response window", async () => {
  sceneStub.present = false;
  setTank(1);
  const rig = miningRig({ escortState: { assigned: false, destroyed: false }, travelStep: null });
  const op = rig.minerOp({
    stage: "return",
    incomingThreat: escortThreat({ action: "retreat" }),
    miningEscortWaiting: true, miningEscortWaitStartedAtMs: Date.now() - 3_600_000,
    miningEscortWaitLoggedAtMs: Date.now() - 3_600_000,
  });
  await rig.advance(op);
  assert.equal(op.stage, "undock", "arrived, unloaded nothing and headed to the next trip");
  assert.ok(!op.miningEscortWaiting, "wait cleared on arrival");
  assert.ok(!op.miningEscortWaitStartedAtMs, "wait start cleared on arrival");
});

test("integration: help called, escort arrives and engages, threat clears, mining resumes", async () => {
  sceneStub.present = true;
  setTank(1);
  const rig = miningRig({
    escortState: {
      assigned: true, destroyed: false, onGrid: false, engaging: false, ready: false,
      characterID: 12, characterName: "Guard",
      operation: { status: "active", stage: "to-belt", targetID: null, defensiveTargetID: null },
    },
  });
  const op = rig.minerOp({
    incomingThreat: escortThreat(),
    escortCharacterID: 12,
    miningEscortWaiting: true, miningEscortWaitStartedAtMs: Date.now(),
  });

  // Escort assigned but not here yet: lasers stopped, miner holds briefly.
  const waiting = await rig.advance(op);
  assert.equal(waiting.delayMs, 1_000);
  assert.equal(op.stage, "mining");
  assert.ok(rig.events.includes("stop"), "lasers stopped while escort responds");
  assert.ok(!rig.events.includes("mine"), "no mining under threat");

  // Escort arrives and engages the attacker.
  rig.escortStub.state = {
    assigned: true, destroyed: false, onGrid: true, engaging: true, ready: true,
    characterID: 12, characterName: "Guard",
    operation: { status: "active", stage: "engage", targetID: ATTACKER, defensiveTargetID: ATTACKER },
  };
  await rig.advance(op);
  assert.equal(op.stage, "mining");
  assert.equal(op.incomingThreat.action, "escort", "still the escort's fight");

  // Threat cleared: the miner recalls (nothing out), drops the alert and mines.
  sceneStub.present = false;
  rig.events.length = 0;
  await rig.advance(op);
  assert.equal(op.incomingThreat, undefined);
  assert.equal(op.stage, "mining");
  assert.ok(rig.events.includes("mine"), "mining resumed after the threat cleared");
  assert.ok(!op.miningEscortWaiting, "escort wait cleared");
  sceneStub.present = true;
});

test("emergency retreat warp failure: reason and help retained, bounded retry, no premature resume, then recovery", async () => {
  sceneStub.present = true;
  setTank(1);
  const failReason = "simulated warp failure: destination unavailable";
  let travelCalls = 0;
  let travelMode = "fail"; // fail | progress | arrived
  const rig = miningRig({
    escortState: { assigned: false, destroyed: false },
    travelStep: async (op) => {
      travelCalls += 1;
      if (travelMode === "arrived") return null;
      if (travelMode === "progress") return { delayMs: 5_000 };
      // Mirror travelToStation: a failed warp terminal-blocks the operation.
      op.status = "blocked";
      op.lastError = failReason;
      return { done: true, delayMs: 300_000 };
    },
  });
  const helpCalls = [];
  const previousChat = defense._testing.deps.chat;
  defense._testing.deps.chat = () => ({ onAttacked: () => { helpCalls.push(1); return Promise.resolve(); } });
  defense._testing.lastCall.delete(rig.bot.characterID);
  try {
    const op = rig.minerOp({
      stage: "return",
      incomingThreat: escortThreat({ action: "retreat" }),
      threatReturnStationID: 600,
      miningEscortWaiting: true, miningEscortWaitStartedAtMs: Date.now() - 60_000,
    });

    const first = await rig.advance(op);
    assert.equal(travelCalls, 1);
    assert.equal(op.stage, "return", "failed warp must not bounce the miner back to a belt");
    assert.equal(op.status, "active", "terminal travel block becomes a bounded retry");
    assert.equal(op.incomingThreat && op.incomingThreat.action, "retreat", "help/threat latch retained");
    assert.equal(op.retreatFailureReason, failReason, "failure reason retained");
    assert.equal(op.lastError, failReason, "travel failure reason still in lastError");
    assert.equal(op.retreatTravelAttempts, 1);
    assert.ok(Number(op.retreatRetryAtMs) > Date.now() &&
      Number(op.retreatRetryAtMs) <= Date.now() + 30_000, "retry scheduled within a bounded window");
    assert.ok(first.delayMs >= 1_000 && first.delayMs <= 30_000, "bounded retry delay");
    assert.ok(op.dangerousBelts && op.dangerousBelts[BELT], "belt stays dangerous");
    assert.ok(helpCalls.length >= 1, "help called while the retreat is failing");
    assert.ok(!rig.events.includes("mine"), "no mining while the retreat is failing");
    assert.ok(!op.miningEscortWaiting, "escort wait cleared while withdrawing");

    // Immediate re-poll: the retry gate holds, travel is not re-attempted in a tight loop.
    await rig.advance(op);
    assert.equal(travelCalls, 1, "retry bounded by retreatRetryAtMs");
    assert.equal(op.stage, "return");
    assert.ok(op.incomingThreat, "alert retained while waiting to retry");
    assert.ok(!rig.events.includes("mine"));

    // Second failure after the gate: backoff grows but stays capped.
    op.retreatRetryAtMs = Date.now() - 1;
    const second = await rig.advance(op);
    assert.equal(travelCalls, 2);
    assert.equal(op.retreatTravelAttempts, 2);
    assert.ok(second.delayMs > first.delayMs && second.delayMs <= 30_000, "bounded backoff");
    assert.equal(op.retreatFailureReason, failReason);
    assert.ok(op.incomingThreat, "help latch still retained after second failure");

    // The warp finally issues: progress resets the failure streak, but the
    // alert stays latched until the ship actually docks.
    op.retreatRetryAtMs = Date.now() - 1;
    travelMode = "progress";
    await rig.advance(op);
    assert.equal(travelCalls, 3);
    assert.equal(op.stage, "return");
    assert.ok(op.incomingThreat, "still travelling; alert not cleared early");
    assert.ok(!op.retreatFailureReason && !Number(op.retreatTravelAttempts),
      "failure streak cleared on travel progress");

    // Arrival: the alert clears only now, and the danger marker stops an
    // immediate return to the same belt on the next trip.
    travelMode = "arrived";
    await rig.advance(op);
    assert.equal(op.incomingThreat, undefined, "threat cleared on arrival");
    assert.ok(!op.retreatFailureReason && !Number(op.retreatRetryAtMs), "retreat failure state cleared");
    assert.equal(op.stage, "undock", "empty return moves to next-trip selection, not mining");
    assert.ok(op.dangerousBelts && op.dangerousBelts[BELT], "danger retained after arrival");
    assert.ok(!rig.events.includes("mine"), "no mining on the hostile belt after contact");
  } finally {
    defense._testing.deps.chat = previousChat;
    sceneStub.present = true;
    setTank(1);
  }
});

test("defend: a failed scene lookup cannot clear the threat or resume mining", async () => {
  sceneStub.present = true;
  setTank(1);
  const rig = miningRig({ escortState: { assigned: false, destroyed: false } });
  const op = rig.minerOp({ incomingThreat: escortThreat({ action: "defend", escortCharacterID: null }) });
  const realGetActorSpace = rig.space.getActorSpace;
  rig.space.getActorSpace = () => { throw new Error("transient scene lookup failure"); };
  try {
    await rig.advance(op);
    assert.ok(op.incomingThreat, "unknown lookup keeps the threat");
    assert.equal(op.incomingThreat.action, "defend");
    assert.ok(!rig.events.includes("mine"), "mining must not resume on an unknown lookup");
  } finally {
    rig.space.getActorSpace = realGetActorSpace;
  }

  // Lookup works and the attacker is present: the miner fights on, still no mining.
  await rig.advance(op);
  assert.ok(op.incomingThreat, "threat retained while the attacker is present");
  assert.ok(!rig.events.includes("mine"));

  // Attacker confirmed gone: the existing recall-and-resume recovery still works.
  sceneStub.present = false;
  await rig.advance(op);
  assert.equal(op.incomingThreat, undefined, "confirmed absence clears the threat");
  rig.events.length = 0;
  await rig.advance(op);
  assert.ok(rig.events.includes("mine"), "mining resumes only after confirmed clearance");
  sceneStub.present = true;
});

test("escort: a failed scene lookup cannot clear the threat or resume mining", async () => {
  sceneStub.present = true;
  setTank(1);
  const rig = miningRig({
    escortState: {
      assigned: true, destroyed: false, onGrid: true, engaging: true, ready: true,
      characterID: 12, characterName: "Guard",
      operation: { status: "active", stage: "engage", targetID: ATTACKER, defensiveTargetID: ATTACKER },
    },
  });
  const op = rig.minerOp({ incomingThreat: escortThreat() });
  const realGetActorSpace = rig.space.getActorSpace;
  rig.space.getActorSpace = () => { throw new Error("transient scene lookup failure"); };
  try {
    await rig.advance(op);
    assert.ok(op.incomingThreat, "unknown lookup keeps the threat");
    assert.equal(op.incomingThreat.action, "escort");
    assert.ok(!rig.events.includes("mine"), "mining must not resume on an unknown lookup");
  } finally {
    rig.space.getActorSpace = realGetActorSpace;
  }

  // Lookup works, escort is engaging: miner keeps holding, no mining yet.
  await rig.advance(op);
  assert.ok(op.incomingThreat, "threat retained while the escort fights");
  assert.ok(!rig.events.includes("mine"));

  // Attacker confirmed gone: existing recovery resumes mining.
  sceneStub.present = false;
  rig.events.length = 0;
  await rig.advance(op);
  assert.equal(op.incomingThreat, undefined, "confirmed absence clears the threat");
  assert.ok(rig.events.includes("mine"), "mining resumes after confirmed clearance");
  sceneStub.present = true;
});

test("defend: transient scene-read failure pauses and resets on success; sustained failure escalates to retreat", async () => {
  sceneStub.present = true;
  setTank(1);
  const rig = miningRig({ escortState: { assigned: false, destroyed: false } });
  const op = rig.minerOp({ incomingThreat: escortThreat({ action: "defend", escortCharacterID: null }) });
  const realGetActorSpace = rig.space.getActorSpace;
  const failRead = () => { throw new Error("scene unavailable"); };
  try {
    // First failure: safe pause only -- threat kept, lasers stopped, no mining.
    rig.space.getActorSpace = failRead;
    const first = await rig.advance(op);
    assert.equal(first.delayMs, 2_000, "first failure is a short safe pause");
    assert.equal(op.incomingThreat.action, "defend", "unknown lookup keeps the threat");
    assert.equal(op.stage, "mining", "a transient failure does not withdraw the miner");
    assert.ok(Number(op.miningSceneReadFailureSinceMs) > 0, "failure streak started");
    assert.ok(rig.events.includes("stop") && !rig.events.includes("mine"));

    // Age the streak past the escalation bound, then read succeeds with the
    // attacker present: the streak must reset, not escalate on the next failure.
    op.miningSceneReadFailureSinceMs = Date.now() - 30_000;
    rig.space.getActorSpace = realGetActorSpace;
    await rig.advance(op);
    assert.equal(op.incomingThreat.action, "defend", "miner fights on after a clean read");
    assert.ok(!Number(op.miningSceneReadFailureSinceMs) && !op.miningSceneReadFailureThreatKey,
      "a successful read resets the failure streak");
    assert.ok(!rig.events.includes("mine"), "no mining while the attacker is present");

    // A fresh single failure after that success is a pause again, not a retreat.
    rig.space.getActorSpace = failRead;
    const afterReset = await rig.advance(op);
    assert.equal(afterReset.delayMs, 2_000);
    assert.equal(op.incomingThreat.action, "defend", "post-success failure starts a new streak");
    assert.equal(op.stage, "mining");

    // Sustained failure past the bound: escalate to the existing retreat.
    op.miningSceneReadFailureSinceMs = Date.now() - 30_000;
    rig.events.length = 0;
    const escalated = await rig.advance(op);
    assert.equal(escalated.delayMs, 5_000, "STEP_DELAY_MS stub: onward to the return step");
    assert.equal(op.incomingThreat.action, "retreat", "persistent failure converts to emergency retreat");
    assert.equal(op.stage, "return", "miner withdraws instead of holding on a missing scene");
    assert.equal(op.threatReturnStationID, 600, "existing evacuation station used");
    assert.ok(op.dangerousBelts && op.dangerousBelts[BELT], "belt marked dangerous");
    assert.ok(!Number(op.miningSceneReadFailureSinceMs) && !op.miningSceneReadFailureThreatKey,
      "failure streak cleared on escalation");
    assert.ok(!rig.events.includes("mine"), "no mining on an unknown grid");
  } finally {
    rig.space.getActorSpace = realGetActorSpace;
  }

  // Recovery: reads work again and the retreat travel arrives (stub returns
  // null), so the alert clears exactly as an ordinary retreat arrival does.
  rig.events.length = 0;
  await rig.advance(op);
  assert.equal(op.incomingThreat, undefined, "retreat arrival clears the alert");
  assert.equal(op.stage, "undock", "empty return moves to next-trip selection, not mining");
  assert.ok(!rig.events.includes("mine"));
  sceneStub.present = true;
});

test("escort: sustained scene-read failure escalates (no bypassed response timeout); a new threat resets the streak", async () => {
  sceneStub.present = true;
  setTank(1);
  const rig = miningRig({
    escortState: {
      assigned: true, destroyed: false, onGrid: true, engaging: true, ready: true,
      characterID: 12, characterName: "Guard",
      operation: { status: "active", stage: "engage", targetID: ATTACKER, defensiveTargetID: ATTACKER },
    },
  });
  const op = rig.minerOp({
    incomingThreat: escortThreat(),
    miningEscortWaiting: true, miningEscortWaitStartedAtMs: Date.now() - 60_000,
  });
  const realGetActorSpace = rig.space.getActorSpace;
  const failRead = () => { throw new Error("scene unavailable"); };
  rig.space.getActorSpace = failRead;
  try {
    // First failure: pause with the escort alert kept; lasers stopped.
    const first = await rig.advance(op);
    assert.equal(first.delayMs, 2_000);
    assert.equal(op.incomingThreat.action, "escort");
    assert.equal(op.stage, "mining");
    assert.ok(!rig.events.includes("mine"));

    // A new threat arrives between polls (application of a player-direction
    // interruption happens in advanceOperation between steps, replacing the
    // incoming threat). The stale streak from the old attacker must not
    // escalate over it: the new threat gets its own first-failure pause and
    // is left exactly as directed.
    op.miningSceneReadFailureSinceMs = Date.now() - 30_000;
    op.incomingThreat = escortThreat({ attackerEntityID: 888, receivedAtMs: Date.now() });
    const afterNewThreat = await rig.advance(op);
    assert.equal(afterNewThreat.delayMs, 2_000, "new threat starts a fresh pause");
    assert.equal(op.incomingThreat.attackerEntityID, 888, "new threat not overwritten");
    assert.equal(op.incomingThreat.action, "escort", "new threat action not suppressed");
    assert.equal(op.stage, "mining");
    assert.ok(Number(op.miningSceneReadFailureSinceMs) <= Date.now() &&
      Date.now() - Number(op.miningSceneReadFailureSinceMs) < 20_000, "streak restarted for the new threat");

    // Sustained failure for this threat past the bound: the miner withdraws
    // even though the (unreachable) escort-response check never ran.
    op.miningSceneReadFailureSinceMs = Date.now() - 30_000;
    rig.events.length = 0;
    await rig.advance(op);
    assert.equal(op.incomingThreat.action, "retreat", "persistent failure converts to emergency retreat");
    assert.equal(op.stage, "return");
    assert.equal(op.threatReturnStationID, 600);
    assert.ok(op.dangerousBelts && op.dangerousBelts[BELT], "belt marked dangerous");
    assert.ok(!op.miningEscortWaiting && !op.miningEscortWaitStartedAtMs, "stale escort wait cleared");
    assert.ok(!Number(op.miningSceneReadFailureSinceMs) && !op.miningSceneReadFailureThreatKey,
      "failure streak cleared on escalation");
    assert.ok(!rig.events.includes("mine"), "no mining on an unknown grid");
  } finally {
    rig.space.getActorSpace = realGetActorSpace;
  }

  // Recovery: reads work again; the retreat travel arrives (stub returns
  // null) and the alert clears as an ordinary retreat arrival.
  rig.events.length = 0;
  await rig.advance(op);
  assert.equal(op.incomingThreat, undefined, "retreat arrival clears the alert");
  assert.equal(op.stage, "undock", "empty return moves to next-trip selection, not mining");
  assert.ok(!rig.events.includes("mine"));
  sceneStub.present = true;
});
