"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { fixture, root } = require("./local-market-fixture.cjs");

// Smart AI picks the command branch for this pilot in high security space.
// Use the real mining ladder, slot checks and restock trigger. Only Porpoise
// is eligible so a legitimate promotion cannot mask a spurious resupply.
function commandMiner() {
  const f = fixture({ useActualBudget: true });
  const d = f.deps;
  f.security = 0.8;
  f.bot.characterID = f.character.characterID = 91000017;
  f.bot.specialty = "mining";
  f.character.shipTypeID = f.bot.shipTypeID = 42244;
  d["bot-progression-fits.json"] = require(path.join(root,
    "integration/server/server/src/services/playerbots/data/bot-progression-fits.json"));
  d.playerBotFitSkills = {};
  d.playerBotFitTactics = {};
  d.playerBotConfigurationRuntime = { getSettings: () => ({ smartAiEnabled: true }) };
  d.itemTypeRegistry.resolveItemByTypeID = typeID => ({
    typeID, categoryID: [42829, 42830, 42695].includes(typeID) ? 8 : [16272, 17888].includes(typeID) ? 4 : 6,
  });
  d.itemTypeRegistry.resolveItemByName = () => null;
  d.playerBotFitProgression = f.load("FitProgression", "");
  d.playerBotFitResolver = f.load("FitResolver", "");
  const doctrines = d.playerBotFitDoctrines = f.load("FitDoctrines", "");
  const rungs = d.playerBotFitResolver.getRungs("mining", 0);
  const rung = doctrines.selectPilotLadder(rungs, f.bot, "mining", 42244).find(r => r.hullTypeID === 42244);
  assert.equal(rung.miningBranch, "command");
  assert.deepEqual(rung.fitCargoPlan.map(e => [e.typeID, e.quantity]), [[42829, 300], [42830, 300], [16272, 1200]]);
  f.onShip = [
    ...rung.fitSlotPlan.map(({ typeID, flagID }) => ({ typeID, flagID, quantity: 1, module: true })),
    ...rung.droneTypeIDs.map(typeID => ({ typeID, flagID: 87, quantity: 1 })),
    ...rung.fitCargoPlan.map(e => ({ ...e, categoryID: e.ammunition ? 8 : 4,
      flagID: e.typeID === 42829 ? 28 : e.typeID === 42830 ? 29 : 5 })),
  ];
  d.itemStore.listCharacterItems = (_, opts) => f.onShip.filter(i => opts.flagID == null || opts.flagID === i.flagID);
  Object.assign(d.liveFittingState, {
    isFittedModuleItem: i => !!i.module,
    isEffectivelyOnlineModule: i => !i.offline,
    isFittedChargeItem: i => i.categoryID === 8 && i.flagID >= 11 && i.flagID <= 34,
    getLoadedChargeItems: () => f.onShip.filter(d.liveFittingState.isFittedChargeItem),
  });
  d.playerBotShipReadinessRuntime = { enabled: () => false, pickable: (_, r) => r.hullTypeID === 42244 && f.allow !== false };
  d.playerBotFitResources = { fitsResources: () => true };
  d.playerBotWarMobilizationRuntime.getActiveWarCombatAssignment = () => null;
  d.playerBotWorkPriorityRuntime = { workOrder: () => ["mine"], primaryKind: () => "mine" };
  const ops = d.playerBotOperationRuntime = f.load("OperationRuntime", `
    hasSkills = () => true;
    requiredSkillsForType = id => id;
    getOperation = () => fixture.operation;
    readOperationRecord = getOperation;
    corpShipAllowance = () => 0;
    Object.assign(module.exports, { nextShipUpgrade, computeReplenishLocalCoverage, peekOperation: getOperation });
  `);
  ops.nextPlanetaryLaunch = () => null;
  return { f, rung, ops, next: () => ops.nextShipUpgrade(f.bot, "mining") };
}

test("a fully loaded Porpoise keeps mining after the previous mining job", () => {
  const { f, rung, ops, next } = commandMiner();
  const order = { ...rung, replenishOnly: true };
  assert.equal(ops.computeReplenishLocalCoverage(f.bot, order, 0).totalMissingAfterShip, 0);
  assert.equal(ops.hasRoleShipFit(f.bot, "mining"), true);
  f.operation = { kind: "mine", status: "completed" };
  assert.equal(f.director.chooseAssignment(f.bot, {}).kind, "mine");
  assert.equal(next(), null);
});

test("low cargo still triggers real shortages, subject to readiness and the original half threshold", () => {
  const { f, next } = commandMiner();
  const charge = f.onShip.find(i => i.typeID === 42829);
  charge.quantity--;
  assert.equal(next()?.replenishOnly, true);
  f.allow = false;
  assert.equal(next(), null);
  f.allow = true;
  charge.flagID = 5;
  assert.equal(next()?.replenishOnly, true);
  f.onShip.find(i => i.typeID === 42830).quantity--;
  charge.quantity++;
  assert.equal(next(), null);
});

test("full burst charges do not hide fuel, drone bay, offline module or wrong-slot shortages", () => {
  const { f, next } = commandMiner();
  for (const [item, key, value] of [
    [f.onShip.find(i => i.typeID === 16272), "quantity", 1199],
    [f.onShip.find(i => i.flagID === 87), "flagID", 5],
    [f.onShip.find(i => i.module), "offline", true],
    [f.onShip.find(i => i.typeID === 42829), "flagID", 19],
  ]) {
    const saved = item[key];
    item[key] = value;
    assert.equal(next()?.replenishOnly, true, String(item.typeID));
    item[key] = saved;
  }
});

test("an empty fighter bay still triggers a carrier refill with a full shield burst", () => {
  const { f, ops } = commandMiner();
  const d = f.deps;
  // Isolate refill eligibility from racial ladder selection and promotions.
  const carrier = d.playerBotFitResolver.getMasterFitForHull("security", 23915);
  assert.ok(carrier.fighterTypeIDs.length);
  assert.ok(carrier.fitCargoPlan.some(e => e.typeID === 42695 && e.ammunition));
  d.playerBotFitDoctrines.selectPilotLadder = () => [carrier];
  d.playerBotShipReadinessRuntime.pickable = () => true;
  f.character.shipTypeID = f.bot.shipTypeID = carrier.hullTypeID;
  f.onShip = [
    ...carrier.fitSlotPlan.map(({ typeID, flagID }) => ({ typeID, flagID, quantity: 1, module: true })),
    ...carrier.fitCargoPlan.map(e => ({ ...e, categoryID: e.ammunition ? 8 : 4, flagID: e.ammunition ? 31 : 5 })),
  ];
  const refill = () => ops.nextShipUpgrade(f.bot, "security", { skipDoctrine: true });
  assert.equal(refill()?.replenishOnly, true);
  f.onShip.push(...carrier.fighterTypeIDs.map(typeID => ({ typeID, categoryID: 87, quantity: 1, flagID: 158 })));
  assert.equal(refill(), null);
  f.onShip.at(-1).flagID = 5;
  assert.equal(refill()?.replenishOnly, true);
});
