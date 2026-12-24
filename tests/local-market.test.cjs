"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { fixture, HQ, HUB, REFINERY, AMMO, HULL, ammo, offer } = require("./local-market-fixture.cjs");
const start = (f, options = {}) => f.ops.startShipUpgrade(f.bot.characterName, "security", options);
const autonomous = { autonomous: true };
const noSync = f => assert.deepEqual([f.sync, f.stocksSync], [0, 0]);

test("A01 replenishment uses the last 100 rounds, not 900; 99 is insufficient", () => {
  const f = fixture();
  assert.equal(f.plan(), HQ);
  assert.deepEqual(f.queries, [[ammo(100)]]);
  f.books.set(AMMO, [offer(HQ, 99)]);
  assert.equal(f.plan(), HUB);
  noSync(f);
});

test("A02 compare the shortage to both budget and reference prices", () => {
  const f = fixture();
  f.rung.moduleTypeIDs = [444];
  f.onShip.push({ typeID: 444, flagID: 11 });
  f.books.set(444, [offer(HUB, 1, 99100000)]);
  f.books.set(AMMO, [offer(HQ, 100, 1000), offer(HUB, 900, 1000)]);
  f.reference = 1000;
  f.wallet = 120000;
  assert.equal(f.plan(f.rung, { maxSpend: 120000 }), HQ);
  assert.deepEqual(f.queries, [[ammo(100)]]);
  assert.ok(f.refs.some(ids => ids.includes(444) && ids.includes(AMMO)));
});

test("A03 ship-only counts in space, first plan and retarget; owned fit goes to board", () => {
  const f = fixture();
  f.character.structureID = 0;
  f.rung.moduleTypeIDs = Array.from({ length: 17 }, (_, i) => 500 + i);
  f.onShip.push(...f.rung.moduleTypeIDs.map(typeID => ({ typeID, flagID: 11 })));
  assert.equal(f.plan(), HQ);
  f.upgrade();
  assert.equal(f.pass().retargeted, 1);
  assert.equal(f.operation.marketStationID, HQ);
  assert.deepEqual(f.queries, [[ammo(100)], [ammo(100)]]);
  f.character.structureID = HQ;
  f.hangars[HQ] = { [AMMO]: 100 };
  assert.equal(start(f, autonomous).operation.stage, "board");
  assert.equal(f.queries.length, 2);
  assert.equal(f.purchases, 0);
  noSync(f);
});

test("A04 departure hangar stays there until loaded; HQ can consume its own inventory", () => {
  const f = fixture();
  f.character.structureID = REFINERY;
  f.onShip[0].quantity = 500;
  f.hangars[REFINERY] = { [AMMO]: 300 };
  f.books.set(AMMO, [offer(HQ, 100)]);
  assert.equal(f.plan(), HUB);
  assert.deepEqual(f.queries, [[ammo(100)], [ammo(400)]]);
  f.hangars[HQ] = { [AMMO]: 100 };
  assert.equal(f.plan(), HUB);
  assert.deepEqual(f.queries.at(-1), [ammo(300)]);
  f.hangars[HQ][AMMO] = 400;
  assert.equal(f.plan(), HQ);
  f.hangars = {};
  f.onShip[0].quantity += 300;
  assert.equal(f.plan(), HQ);
  assert.deepEqual(f.queries.at(-1), [ammo(100)]);
  noSync(f);
});

test("A05 stable key, repeated modules, skill substitution, replacement hull and stale snapshot", () => {
  const f = fixture();
  const source = Object.freeze({ ...f.rung, moduleTypeIDs: Object.freeze([333, 111, 333]) });
  const prepare = target => f.ops.prepareUpgradeMarketNeeds(f.bot, target, autonomous);
  const p = prepare(source);
  assert.deepEqual(p.effectiveNeeds, [{ typeID: 111, quantity: 1 }, ammo(100), { typeID: 222, quantity: 2 }]);
  assert.equal(p.precomputedNeedsKey, prepare({ ...source, moduleTypeIDs: [222, 222, 111] }).precomputedNeedsKey);
  f.character.shipTypeID = 630;
  const newHull = { ...f.rung, replenishOnly: false };
  assert.deepEqual(prepare(newHull).effectiveNeeds, [ammo(900), { typeID: HULL, quantity: 1 }]);
  f.cold = true;
  assert.equal(f.ops.findUpgradeMarketStation(f.bot, newHull, f.quote([ammo(100)]), {
    ...autonomous, planning: true, precomputedNeedsKey: p.precomputedNeedsKey,
  }), null);
  noSync(f);
});

test("A06 real worker scorer handles 21 types and consumes both price levels", () => {
  const f = fixture();
  f.rung.moduleTypeIDs = Array.from({ length: 20 }, (_, i) => 400 + i);
  for (const id of f.rung.moduleTypeIDs) f.books.set(id, [offer(HQ, 1)]);
  f.books.set(AMMO, [offer(HQ, 50, 2), offer(HQ, 50, 1)]);
  assert.equal(f.plan(), HUB);
  assert.equal(f.queries[0].length, 21);
  assert.equal(f.quote(f.queries[0])[0].estimatedCost, 170);
  f.books.get(AMMO)[0].price = 1.4;
  assert.equal(f.plan(), HQ);
  noSync(f);
});

test("B01 current station before HQ, deduplicated and then original fallback", () => {
  const f = fixture();
  f.character.structureID = REFINERY;
  f.books.set(AMMO, [offer(HQ), offer(REFINERY)]);
  assert.equal(f.plan(), REFINERY);
  assert.equal(f.checks.length, 1);
  f.books.set(AMMO, [offer(HQ)]);
  assert.equal(f.plan(), HQ);
  f.character.structureID = HQ;
  f.checks = [];
  f.books.clear();
  assert.equal(f.plan(), HUB);
  assert.equal(f.checks.length, 1);
});

test("B02 registered external market wins; positive, absent or invalid security disables priority", () => {
  const f = fixture();
  f.registered = 60005686;
  f.books.get(AMMO).push(offer(f.registered));
  assert.equal(f.plan(), f.registered);
  assert.equal(f.checks.length, 0);
  f.registered = 0;
  for (const security of [1, .01, null, undefined, NaN, -Infinity, ""]) {
    f.security = security;
    assert.equal(f.plan(), HUB, String(security));
  }
  f.security = 0;
  assert.equal(f.plan(), HQ);
  f.character.structureID = 0;
  f.structures.get(HQ).solarSystemID++;
  assert.equal(f.plan(), HUB);
  f.structures.get(HQ).solarSystemID--;
  f.structures.get(HQ).ownerCorpID++;
  assert.equal(f.plan(), HUB);
  noSync(f);
});

test("B03 access, online service, hull checks and non-GM session", () => {
  const f = fixture();
  assert.equal(f.plan(), HQ);
  const [session, structure, service] = f.checks[0];
  assert.equal(session.characterID, f.bot.characterID);
  assert.equal(session.isGM, false);
  assert.equal(structure.structureID, HQ);
  assert.equal(service, f.deps.structureConstants.STRUCTURE_SERVICE_ID.MARKET);
  for (const key of ["offline", "noDock", "noMarket", "noChar"]) {
    f[key] = true;
    assert.equal(f.plan(), HUB, key);
    f[key] = false;
  }
  for (const change of [{ unanchoring: true }, { destroyedAt: 123 }, { dockable: false }]) {
    const original = f.structures.get(HQ);
    f.structures.set(HQ, { ...original, ...change });
    assert.equal(f.plan(), HUB);
    f.structures.set(HQ, original);
  }
  for (const id of [HULL, 630]) {
    f.books.set(630, [offer(HQ)]);
    const target = { replenishOnly: false, hullTypeID: 630 };
    f.oneWay = id;
    assert.equal(f.plan(target), HUB);
    f.oneWay = null;
    f.noHull = id;
    assert.equal(f.plan(target), HUB);
    f.noHull = null;
  }
  const checked = f.checks.length;
  for (const id of [10001, 10002]) {
    f.books.set(id, [offer(HQ)]);
    f.character.shipTypeID = HULL;
    f.plan({ hullTypeID: id });
    f.character.shipTypeID = id;
    f.plan({ hullTypeID: HULL });
    assert.equal(f.checks.length, checked, "capital still uses old path");
  }
  assert.equal(f.sessions, 0);
});

test("B03 character records keyed by ID may omit the field, never contradict it", () => {
  const f = fixture();
  delete f.character.characterID;
  assert.equal(f.plan(), HQ);
  f.character.characterID = f.bot.characterID + 1;
  assert.equal(f.plan(), HUB);
  assert.equal(f.sessions, 0);
});

test("B04 cent boundary, reference precedence, full personal hub or distinct high-sec median", () => {
  const f = fixture();
  const row = (stationID, estimatedCost, complete = true) => ({ stationID, estimatedCost, complete });
  let price = 120, other = [row(HUB, 9999)];
  f.quote = () => [row(HQ, price), ...other];
  assert.equal(f.plan(), HQ);
  price = 120.01;
  assert.equal(f.plan(), HUB);
  f.reference = 0;
  assert.equal(f.plan(), HQ);
  other = [row(HUB, 9999, false), row(60000001, 1), row(60000002, 100), row(60000002, 500)];
  price = 120;
  assert.equal(f.plan(), HUB);
  other.push(row(60000003, 200));
  assert.equal(f.plan(), HQ);
  other.push(row(60000004, 1000));
  price = 180;
  assert.equal(f.plan(), HQ);
  for (price of [180.01, 1e12, Infinity, 0, NaN]) assert.equal(f.plan(), HUB);
  noSync(f);
});

test("B05 absent funds, zero budget, partial spend and failed final trade do not grant funds", async () => {
  const f = fixture();
  for (const wallet of [null, NaN, 0, 99.99]) {
    f.wallet = wallet;
    assert.equal(f.plan(), HUB);
  }
  f.wallet = 1000;
  assert.equal(f.plan(f.rung, { maxSpend: 0 }), HUB);
  assert.equal(f.plan(f.upgrade({ maxSpend: 0 })), HUB);
  assert.equal(f.plan(f.upgrade({ maxSpend: 120, spent: 21 })), HUB);
  const op = f.upgrade({ marketStationID: HQ, explicitMaxSpend: true, maxSpend: 120 });
  assert.ok((await f.ops.buyUnits(op, f.bot, AMMO, 100)).unavailable);
  assert.equal(f.purchases, 0);
  // The mocked authority refuses a self trade. This checks propagation only.
  f.ask = { price: 1, quantity: 100, ownerID: f.bot.characterID };
  assert.match((await f.ops.buyUnits(op, f.bot, AMMO, 100)).error, /self trade/);
  assert.deepEqual([op.spent, op.pending, f.grants, f.purchases], [0, null, 0, 1]);
});

test("C01 cold assignment/retarget neither cancels nor spends the cooldown", () => {
  const f = fixture();
  f.cold = true;
  assert.equal(f.director.planDirectorUpgradeAssignment(f.bot, f.rung, f.ops, "security"), null);
  f.upgrade();
  assert.equal(f.pass().retargeted, 0);
  assert.equal(f.cancel, 0);
  assert.equal(f.operation.routeTaskID, "route");
  assert.equal(f.operation.marketStationID, HUB);
  assert.equal(f.saved.length, 0);
  f.cold = false;
  assert.equal(f.pass().retargeted, 1);
  assert.equal(f.operation.marketStationID, HQ);
  assert.equal(f.cancel, 1);
  assert.equal(f.pass().retargeted, 0);
  assert.equal(f.cancel, 1);
  noSync(f);
});

test("C02 matching precomputed candidates survive, changed quantity waits without either sync path", () => {
  const f = fixture();
  f.registered = 60005686;
  const p = f.ops.prepareUpgradeMarketNeeds(f.bot, f.rung, autonomous);
  const choose = () => f.ops.findUpgradeMarketStation(f.bot, f.rung, f.quote([ammo(100)]), {
    ...autonomous, planning: true, precomputedNeedsKey: p.precomputedNeedsKey,
  });
  f.cold = true;
  assert.equal(choose(), HQ);
  assert.equal(f.queries.length, 0);
  f.onShip[0].quantity--;
  assert.equal(choose(), null);
  assert.deepEqual(f.queries, [[ammo(101)]]);
  noSync(f);
});

test("C03 timeout survives quantity drift; empty result and reference cold are different", () => {
  const f = fixture();
  f.character.structureID = 0;
  const query = f.economy.getUpgradePlanningCandidates;
  f.economy.getUpgradePlanningCandidates = needs => needs[0].quantity === 900 ? [] : null;
  assert.equal(f.plan(), null);
  const limit = f.ops._testing.LOCAL_UPGRADE_WAIT_MS;
  f.now += limit - 1;
  f.onShip[0].quantity--;
  assert.equal(f.plan(), null);
  f.now++;
  assert.equal(f.plan(), HUB);
  assert.equal(f.ops._testing.localUpgradeWaits.size, 0);
  f.economy.getUpgradePlanningCandidates = query;
  f.refCold = true;
  assert.equal(f.plan(), null);
  f.refCold = false;
  assert.equal(f.plan(), HQ);
  f.books.clear();
  assert.equal(f.plan(), HUB);
  noSync(f);
});

test("C03 timeout of an existing operation keeps its old destination and route", () => {
  const f = fixture();
  f.cold = true;
  f.upgrade();
  f.pass();
  f.now += f.ops._testing.LOCAL_UPGRADE_WAIT_MS;
  assert.equal(f.pass().retargeted, 0);
  assert.equal(f.ops._testing.localUpgradeWaits.size, 0);
  assert.equal(f.operation.marketStationID, HUB);
  assert.equal(f.cancel, 0);
  noSync(f);
});

test("C04 naked, fallback and headquarters logistics use the asynchronous planner", () => {
  for (const choose of [
    f => f.director.chooseNakedShipRefitAssignment(f.bot, f.ops),
    f => f.director.chooseFallbackAssignment(f.bot, f.ops),
    f => f.director.chooseAssignment(f.bot, { prioritizeHeadquarters: true }),
  ]) {
    const f = fixture();
    f.ops.hasRoleShipFit = () => false;
    f.rung.minBalance = 1;
    f.cold = true;
    assert.equal(choose(f), null);
    f.cold = false;
    // Mirror the per-pass reset at the start of the normal director loop.
    f.director.pendingLocalUpgrades.delete(f.bot);
    const plan = choose(f);
    assert.equal(plan.marketStationID, HQ);
    assert.ok(plan.marketPlan.identity);
    assert.equal(start(f, { ...plan, ...autonomous }).operation.marketStationID, HQ);
    noSync(f);
  }
});

test("C04 capsule automatic callback, default and backup wait and then choose the local ship", () => {
  for (const mode of ["callback", "default", "backup"]) {
    const f = fixture();
    f.character.shipTypeID = 670;
    f.rung = { name: "Replacement", hullTypeID: HULL };
    f.books.set(HULL, [offer(HQ, 1)]);
    const options = { ...autonomous };
    if (mode === "backup") delete f.director.planDirectorUpgradeStation;
    if (mode === "callback") options.planMarketStation = (bot, rung, planOptions) =>
      f.director.planDirectorUpgradeStation(bot, rung, f.ops, planOptions);
    f.cold = true;
    assert.equal(f.ops.startCapsuleRecovery("", options).deferred, true, mode);
    assert.equal(f.saved.length, 0);
    f.cold = false;
    const recovery = f.ops.startCapsuleRecovery("", options);
    assert.equal(recovery.operation.marketStationID, HQ, mode);
    assert.equal(recovery.operation.capsuleRecovery, true);
    noSync(f);
  }
});

test("C04 automatic synchronous and combat entries retain explicit stations and resume target", () => {
  const f = fixture();
  assert.equal(start(f, autonomous).operation.marketStationID, HQ);
  assert.equal(start(f, { ...autonomous, marketStationID: 60005686 }).operation.marketStationID, 60005686);
  const combat = { ...f.bot, kind: "combat", siteLabel: "Site A", siteID: 42 };
  for (const auto of [undefined, false, true]) {
    const upgrade = f.ops.startCombatReplenishment({ ...combat, autonomous: auto }, f.bot);
    assert.equal(upgrade.marketStationID, auto ? HQ : HUB);
    assert.equal(upgrade.resumeCombat.siteID, 42);
    assert.equal(upgrade.resumeCombat.siteLabel, "Site A");
  }
});

test("C05 manual, fleet, historical and human-controlled work stays outside local priority", () => {
  const f = fixture();
  assert.equal(start(f).operation.marketStationID, HUB);
  assert.equal(start(f, { ...autonomous, fleetDutyCommanderID: 5 }).operation.marketStationID, HUB);
  assert.equal(f.ops.findUpgradeMarketStation(f.bot, f.rung), HUB);
  for (const kind of ["fit", "structure-procurement", "sovereignty", "fleet-duty"]) {
    assert.equal(f.plan({ ...f.rung, ...f.bot, kind, autonomous: true }), HUB);
  }
  for (const extra of [{ autonomous: false }, { autonomous: undefined }, { fleetDutyCommanderID: 5 },
    { resumeCombat: { ...f.bot, kind: "combat" } }, { human: true }]) {
    const g = fixture();
    g.human = Boolean(extra.human);
    const op = g.upgrade(extra);
    assert.equal(g.ops.findUpgradeMarketStation(g.bot, op, null, autonomous), HUB);
    assert.equal(g.pass().retargeted, 0);
    assert.equal(g.checks.length, 0);
    assert.equal(g.cancel, 0);
  }
  assert.equal(f.checks.length, 0);
});

test("C06 existing locks, running route, source restoration and arrival capacity", () => {
  for (const change of [{ spent: 5 }, { pending: { action: "buy" } }, { pendingBuyOrder: 1 },
    { newShipID: 77 }, { modulesInTransit: true }, { sourceStationID: HUB }, { route: "running" }]) {
    const f = fixture();
    f.upgrade(change);
    if (change.route) f.route = change.route;
    assert.equal(f.pass().retargeted, 0);
    assert.equal(f.cancel, 0);
    assert.equal(f.operation.marketStationID, HUB);
  }
  const f = fixture();
  f.upgrade({ sourceStationID: 60005686, modulesInTransit: true });
  assert.equal(f.pass().retargeted, 1);
  assert.equal(f.operation.marketStationID, 60005686);
  assert.equal(f.checks.length, 0);
  const g = fixture();
  g.noMarket = true;
  g.limit = 0;
  g.upgrade();
  assert.equal(g.pass().queued, 1);
  assert.equal(g.operation.status, "stopped");
  assert.equal(g.cancel, 1);
});

test("C06 assignment rechecks changing identity, access, demand and supply before saving", () => {
  for (const edit of [f => f.character.shipID++, f => f.character.corporationID++,
    f => f.noMarket = true, f => f.human = true, f => f.onShip[0].quantity--, f => f.books.clear()]) {
    const f = fixture();
    const plan = f.director.planDirectorUpgradeAssignment(f.bot, f.rung, f.ops, "security");
    edit(f);
    assert.equal(start(f, { ...plan, ...autonomous }).deferred, true);
    assert.equal(f.saved.length + f.grants + f.purchases, 0);
    noSync(f);
  }
});

test("C03 a 41st local package waits at most 750s for admission and 45s once requested", () => {
  for (const admitAt of [null, 90000, 720000]) {
    const f = fixture();
    const policy = f.ops._testing;
    assert.equal(policy.LOCAL_UPGRADE_ADMISSION_MS, 750000);
    assert.equal(policy.LOCAL_UPGRADE_WAIT_MS, 45000);
    f.character.structureID = 0;
    f.economy.getUpgradePlanningCandidates = needs => {
      f.queries.push(needs);
      return needs[0].quantity === 900 ? [] : null;
    };
    const attempt = i => {
      f.character.characterID = f.bot.characterID = 91000011 + i;
      f.onShip[0].quantity = i;
      return f.plan();
    };
    const deadline = Math.min(policy.LOCAL_UPGRADE_ADMISSION_MS,
      (admitAt ?? policy.LOCAL_UPGRADE_ADMISSION_MS) + policy.LOCAL_UPGRADE_WAIT_MS);
    for (let ms = 0; ms < deadline; ms += 5000) {
      if (admitAt === null || ms < admitAt) {
        for (let i = 1; i <= 40; i++) attempt(i);
      }
      const before = f.queries.length;
      assert.equal(attempt(41), null);
      assert.equal(f.queries.length - before, admitAt !== null && ms >= admitAt ? 1 : 0);
      f.now += 5000;
    }
    assert.equal(attempt(41), HUB);
    assert.deepEqual(f.queries.at(-1), [ammo(900)]);
    assert.equal(policy.localUpgradeWaits.has(f.bot.characterID), false);
    noSync(f);
  }
});

test("A03 complete fit in space never requires a new distant purchase", () => {
  const f = fixture();
  f.character.structureID = 0;
  f.onShip[0].quantity = 900;
  assert.equal(f.plan(), HQ);
  f.noDock = true;
  assert.equal(f.director.planDirectorUpgradeAssignment(f.bot, f.rung, f.ops, "security"), null);
  assert.equal(f.saved.length + f.purchases + f.queries.length, 0);
  noSync(f);
});

test("B03 missing service authorities and bypass verdicts fail closed", () => {
  const f = fixture();
  f.deps.structureState.canCharacterDockAtStructure = () => ({ success: true, data: { bypassed: true } });
  assert.equal(f.plan(), HUB);
  f.deps.structureState.canCharacterDockAtStructure = () => ({ success: true });
  delete f.deps.structurePayloads.characterHasStructureService;
  assert.equal(f.plan(), HUB);
  assert.equal(f.sessions, 0);
});

test("C04 manual capsule recovery and an unrelated structure purchase keep their own origins", () => {
  const f = fixture();
  f.character.shipTypeID = 670;
  f.rung = { name: "Replacement", hullTypeID: HULL };
  f.books.set(HULL, [offer(HQ, 1)]);
  assert.equal(f.ops.startCapsuleRecovery("").operation.marketStationID, HUB);
  f.deps.playerBotStructureRuntime.findStructurePackage = () => null;
  f.deps.playerBotStructureRuntime.findAutonomousPurchasePlan = () => ({ marketStationID: 60005686 });
  const assignment = f.director.chooseAssignment(f.bot, { prioritizeHeadquarters: true });
  assert.equal(assignment.kind, "structure-procurement");
  assert.equal(assignment.plan.marketStationID, 60005686);
  assert.equal(f.checks.length, 0);
});

test("A04 actual budget uses the chosen station without crediting the departure hangar", () => {
  const f = fixture({ useActualBudget: true });
  f.character.structureID = REFINERY;
  f.onShip[0].quantity = 500;
  f.hangars[REFINERY] = { [AMMO]: 300 };
  f.hangars[HQ] = { [AMMO]: 100 };
  f.rung.moduleTypeIDs = [];
  f.economy.getSeedReferencePrice = () => 1;
  assert.equal(f.ops.getRequiredUpgradeBalance(f.rung, f.bot, HQ), 360);
  assert.equal(f.ops.getPlanningUpgradeBalance(f.rung, f.bot), 120);
  const p = f.director.planDirectorUpgradeAssignment(f.bot, f.rung, f.ops, "security");
  assert.equal(p.marketStationID, HQ);
  assert.deepEqual(f.queries.at(-1), [ammo(300)]);
  const result = start(f, { ...autonomous, ...p });
  assert.ok(result.success, result.message);
  assert.equal(result.operation.maxSpend, 360);
  assert.equal(f.grants + f.purchases + f.sessions, 0);
  noSync(f);
});

test("B04 wait for a cold reference before considering a higher personal hub fallback", () => {
  const f = fixture();
  f.books.set(AMMO, [offer(HQ, 100, 1.5), offer(HUB, 100, 2)]);
  f.refCold = true;
  assert.equal(f.plan(), null);
  f.refCold = false;
  assert.equal(f.plan(), HUB);
  f.reference = 0;
  assert.equal(f.plan(), HQ);
  noSync(f);
});

test("C04 first cold trade upgrade keeps its turn even if a mining upgrade is already hot", () => {
  const f = fixture();
  f.bot.specialty = "trade";
  f.ops.hasRoleShipFit = () => false;
  const roles = [];
  f.ops.nextShipUpgrade = (_, role) => {
    roles.push(role);
    return role === "trade" ? f.rung : { ...f.rung, fitCargoPlan: [ammo(850)] };
  };
  f.economy.getUpgradePlanningCandidates = needs => needs[0].quantity === 100 ? null : f.quote(needs);
  const choose = kinds => f.director.chooseByWorkOrder(kinds, [], f.bot, {},
    { operations: f.ops, balance: f.wallet });
  assert.equal(choose(["trade", "mining"]), null);
  assert.deepEqual(roles, ["trade"]);
  assert.ok(f.director.pendingLocalUpgrades.has(f.bot));
  f.director.pendingLocalUpgrades.delete(f.bot);
  assert.equal(choose(["mining"]).marketStationID, HQ);
  noSync(f);
});

test("C04 real cold naked-ship budget marks pending before return-home or a different upgrade", () => {
  const f = fixture({ useActualBudget: true });
  f.rung.moduleTypeIDs = [];
  f.refCold = true;
  assert.equal(f.ops.getPlanningUpgradeBalance(f.rung, f.bot), Infinity);
  assert.equal(f.director.chooseNakedShipRefitAssignment(f.bot, f.ops), null);
  assert.ok(f.director.pendingLocalUpgrades.has(f.bot));
  f.refCold = false;
  f.director.pendingLocalUpgrades.delete(f.bot);
  assert.equal(f.director.chooseNakedShipRefitAssignment(f.bot, f.ops).marketStationID, HQ);
  noSync(f);
});

test("C03 a legacy three-argument procurement quote cannot restart an unrelated automatic wait", () => {
  const f = fixture();
  f.character.structureID = 0;
  f.economy.getUpgradePlanningCandidates = needs => needs[0].quantity === 900 ? [] : null;
  assert.equal(f.plan(), null);
  f.now += 30000;
  const procurement = { hullTypeID: 35834, kind: "structure-procurement" };
  assert.equal(f.ops.findUpgradeMarketStation(f.bot, procurement, []), HUB);
  f.now += 15000;
  assert.equal(f.plan(), HUB);
  assert.equal(f.ops._testing.localUpgradeWaits.size, 0);
});
