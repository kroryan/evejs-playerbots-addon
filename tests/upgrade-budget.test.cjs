"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { fixture, HQ, HUB, REFINERY, AMMO, HULL, ammo, offer } = require("./local-market-fixture.cjs");
const actual = () => fixture({ useActualBudget: true });
const start = (f, options = {}) => f.ops.startShipUpgrade(f.bot.characterName, "security", { autonomous: true, ...options });

test("partial purchases never add the hull to the remaining refill allowance", async () => {
  for (const [cap, price, expected, flags] of [
    [240000,130000,240000], [200000,110000,220000], [200000,130000,220000],
    [200000,110000,200000,{ explicitMaxSpend: true }],
    [200000,110000,200000,{ autonomous: false }],
    [200000,110000,200000,{ warMobilizationSupportID: 1 }],
  ]) {
    const f = actual();
    f.onShip[0].quantity = 899;
    f.economy.getSeedReferencePrice = id => id === HULL ? 1e8 : 100000;
    const op = f.upgrade({ maxSpend: cap, spent: 100000, marketStationID: HQ, ...flags });
    f.ask = { price, quantity: 1 };
    await f.ops.buyUnits(op, f.bot, AMMO, 1);
    assert.equal(op.maxSpend, expected);
    assert.equal(f.purchases, Number(price <= expected - op.spent));
    assert.equal(op.spent, 100000);
  }
});

test("corporation issues are credited only after payment, including async retry", async () => {
  for (const [asyncOnly, force, refund, departure, initial = 0] of [
    [false,false,false,0], [true,false,false,0], [true,true,false,0], [true,true,false,0,1], [true,false,true,0],
    [false,false,false,300], [true,false,false,300],
  ]) {
    const f = actual();
    f.deps.logger = { info() {} };
    f.now = 1e9;
    f.wallet = initial;
    f.economy.getSeedReferencePrice = () => 1;
    if (departure) {
      f.character.structureID = REFINERY;
      f.onShip[0].quantity = 500;
      f.hangars[REFINERY] = { [AMMO]:departure };
      f.hangars[HQ] = { [AMMO]:100 };
      f.wallet = 120;
    }
    let treasury = 5000, issues = 0, debts = 0;
    const debit = (_, division, delta) => { treasury += delta; issues++; return { success: true }; };
    const pay = (_, delta) => {
      if (refund) return { success: false };
      f.wallet += delta;
      return { success: true };
    };
    f.deps.corpWalletState = {
      getCorporationWalletBalance: () => treasury,
      adjustCorporationWalletDivisionBalance(...args) {
        if (asyncOnly) throw Object.assign(Error(), { code: "SYNC_WALLET_AUTHORITY_DISABLED" });
        return debit(...args);
      },
      adjustCorporationWalletDivisionBalanceAsync: async (...args) => debit(...args),
    };
    Object.assign(f.deps.walletState, { adjustCharacterBalance: pay, adjustCharacterBalanceAsync: async (...args) => pay(...args) });
    f.deps.playerBotCorpEconomyRuntime.addPilotDebt = (_, id, amount) => { debts += amount; };
    const ops = f.load("OperationRuntime", `
      assertCanStart = () => null;
      nextShipUpgrade = () => fixture.rung;
      saveOperation = op => fixture.saved.push(op);
      module.exports = { startShipUpgrade };
    `);
    if (force) f.noMarket = true;
    const begin = () => ops.startShipUpgrade("Pilot", "security", force
      ? { dashboardUpgrade: true, force }
      : { marketStationID: HQ, rung: f.rung });
    let result = begin();
    if (asyncOnly) {
      assert.equal(result.success, false);
      assert.equal(begin().success, false);
      assert.equal(f.saved.length, 0);
      await new Promise(resolve => setImmediate(resolve));
      if (refund) {
        assert.deepEqual([issues, treasury, f.wallet, debts, f.saved.length], [2,5000,0,0,0]);
        continue;
      }
      result = begin();
    }
    assert.ok(result.success, result.message);
    assert.equal(f.saved.length, 1);
    assert.deepEqual([issues, treasury, f.wallet, debts, result.operation.maxSpend],
      departure ? [1,4742,378,258,360] : [1,4874 + initial,126,126 - initial,120]);
  }
});

test("zero cap, zero cost and unpriced shortages stay distinct", () => {
  const f = actual();
  f.economy.getSeedReferencePrice = () => 1;
  for (const force of [false,true]) assert.equal(start(f,{ maxSpend: 0, force }).success,false);
  f.economy.getSeedReferencePrice = () => 0;
  assert.equal(start(f,{ marketStationID: HUB }).success,false);
  assert.equal(f.grants + f.saved.length,0);
  f.hangars[HQ] = { [AMMO]:100 };
  f.refCold = true;
  assert.equal(f.ops.getPlanningUpgradeBalance(f.rung,f.bot),0);
  assert.equal(start(f,{ maxSpend: 0 }).operation.stage,"board");
});

test("only a verified full local quote can replace missing prices, in ISK once", () => {
  const f = actual();
  f.rung.moduleTypeIDs = [444];
  f.books.set(444,[offer(HQ,1,200),offer(HUB,1,200)]);
  f.books.get(AMMO).push(offer(HUB,100));
  f.reference = 0;
  f.economy.getSeedReferencePrice = id => id === AMMO ? 1 : 0;
  const p = f.director.planDirectorUpgradeAssignment(f.bot,f.rung,f.ops,"security");
  assert.equal(p.marketPlan.localCost,30000);
  const result = start(f,p);
  assert.ok(result.success,result.message);
  assert.equal(result.operation.maxSpend,300);
  assert.equal(f.grants,0);
  assert.equal(start(f,{ ...p, maxSpend: 299 }).success,false);
  f.economy.getSeedReferencePrice = () => 1;
  assert.equal(start(f,p).success,false);
});

test("non-local retarget requires existing complete affordable evidence covering each type", () => {
  for (const [here,there,quantity,cap,change] of [
    [90,70,30,100,false], [70,70,30,12,false], [70,70,30,60,true],
    [70,70,30,40,false], [70,80,30,60,true], [70,100,30,0,true], [70,70,10,100,false],
  ]) {
    const f = actual();
    f.security = 0.8; // Both structures remain usable, without local priority.
    f.hangars[HQ] = { [AMMO]:here };
    f.hangars[HUB] = { [AMMO]:there };
    f.books.set(AMMO,[offer(HUB,quantity,2)]);
    f.upgrade({ marketStationID: REFINERY, maxSpend:cap });
    assert.equal(f.pass().retargeted,Number(change),JSON.stringify({here,there,quantity,cap}));
    assert.equal(f.operation.marketStationID,change ? HUB : REFINERY);
    assert.equal(f.cancel,Number(change));
    assert.deepEqual(f.queries,[[ammo(100-here)]]);
    assert.equal(f.sync + f.stocksSync + f.sessions + f.refs.length,0);
  }
});

test("paying the complete local quote does not require a corporate loan for the margin", () => {
  const f = actual();
  f.character.structureID = REFINERY;
  f.onShip[0].quantity = 500;
  f.hangars[REFINERY] = { [AMMO]:300 };
  f.hangars[HQ] = { [AMMO]:100 };
  f.wallet = 300;
  f.economy.getSeedReferencePrice = () => 1;
  const result = start(f);
  assert.ok(result.success, result.message);
  assert.equal(result.operation.maxSpend,300);
  assert.equal(f.grants,0);
  f.wallet = 120;
  assert.equal(f.plan(),HUB);
  assert.equal(start(f,{ marketStationID: HQ, maxSpend: 120 }).operation.maxSpend,120);
  assert.equal(f.grants,0);
});

test("in space an existing complete fallback quote covers a smaller shortage without a new request", () => {
  const f = actual();
  f.character.structureID = 0;
  f.security = 0.8;
  f.hangars[HUB] = { [AMMO]:100 };
  f.upgrade({ marketStationID: HQ, maxSpend:0 });
  assert.equal(f.pass().retargeted,1);
  assert.equal(f.operation.marketStationID,HUB);
  assert.deepEqual(f.queries,[[ammo(900)]]);
  assert.equal(f.sync + f.stocksSync + f.sessions,0);
});

test("a registered market quote missing a type cannot displace the current route", () => {
  const f = actual();
  f.registered = HUB;
  f.rung.moduleTypeIDs = [444];
  f.hangars[HQ] = { 444:1 };
  f.hangars[HUB] = { [AMMO]:100 };
  f.books.set(AMMO,[offer(HUB,100)]);
  f.upgrade({ marketStationID: REFINERY });
  assert.equal(f.pass().retargeted,0);
  assert.equal(f.cancel,0);
  assert.deepEqual(f.queries,[[ammo(100)]]);
  assert.equal(f.sync + f.stocksSync + f.sessions,0);
});

test("only a confirmed loss of access permits an affordable partial fallback", () => {
  for (const [condition, supply, price, cap, change, route] of [
    ["valid",99,1,120,false], ["noDock",99,1,120,true], ["offline",99,1,120,true],
    ["removed",99,1,120,true], ["lowWallet",99,1,120,false],
    ["destroyed",99,1,120,true], ["noMarket",99,1,120,true], ["noDock",0,1,120,false],
    ["noDock",99,2,120,false], ["noDock",99,1,0,false], ["unknown",99,1,120,false],
    ["noDock",99,1,120,false,"running"],
  ]) {
    const f = actual();
    f.character.structureID = REFINERY;
    if (condition === "removed") f.structures.delete(HQ);
    else if (condition === "lowWallet") { f.wallet = 50; f.noDock = true; }
    else if (condition === "destroyed") f.structures.get(HQ).destroyedAt = 1;
    else if (condition === "unknown") f.deps.structureState.canCharacterDockAtStructure = () => { throw Error("unknown"); };
    else f[condition] = true;
    f.books.set(AMMO,[offer(HUB,supply,price)]);
    if (route) f.route = route;
    f.upgrade({marketStationID:HQ, maxSpend:cap});
    assert.equal(f.pass().retargeted,Number(change),condition);
    assert.equal(f.cancel,Number(change));
    assert.equal(f.operation.marketStationID,change ? HUB : HQ);
    assert.deepEqual(f.queries,[[ammo(100)]]);
    assert.equal(f.sync + f.stocksSync + f.sessions,0);
  }
});

test("a lost structure can fall back despite a smaller departure quote", () => {
  const f = actual();
  f.noDock = true;
  f.character.structureID = REFINERY;
  f.onShip[0].quantity = 870;
  f.hangars[REFINERY] = { [AMMO]:20 };
  f.books.set(AMMO,[offer(HUB,100)]);
  f.upgrade({ marketStationID: HQ, maxSpend: 30 });
  assert.equal(f.pass().retargeted,1);
  assert.equal(f.operation.marketStationID,HUB);
  assert.deepEqual(f.queries,[[ammo(10)]]);
  assert.equal(f.sync + f.stocksSync + f.sessions,0);
});

test("stock entirely covered by the new hangar is not a useful escape offer", () => {
  for (const modules of [0, 1]) {
    const f = actual();
    f.noDock = true;
    f.character.structureID = REFINERY;
    f.rung.moduleTypeIDs = [444, 444];
    f.hangars[HUB] = { [AMMO]: 100 };
    f.books.set(AMMO, [offer(HUB, 100)]);
    f.books.set(444, modules ? [offer(HUB, modules)] : []);
    f.upgrade({ marketStationID: HQ, maxSpend: 200 });
    assert.equal(f.pass().retargeted, modules);
    assert.equal(f.cancel, modules);
    assert.equal(f.queries.length, 1);
    assert.equal(f.sync + f.stocksSync + f.sessions, 0);
  }
});

test("an in-space pilot can collect all stock at the old berth without its market", () => {
  const f = actual();
  f.noMarket = true;
  f.security = 0.8;
  f.character.structureID = 0;
  f.hangars[HQ] = { [AMMO]: 100 };
  f.books.set(AMMO, [offer(HUB, 99)]);
  f.upgrade({ marketStationID: HQ, maxSpend: 200 });
  assert.equal(f.pass().retargeted, 0);
  assert.equal(f.cancel, 0);
  assert.deepEqual(f.queries, [[ammo(900)]]);
  assert.equal(f.sessions + f.sync + f.stocksSync, 0);
});

test("a player takeover keeps the autonomous refill route even with an affordable replacement", () => {
  const f = actual();
  f.human = f.noMarket = true;
  f.books.set(AMMO,[offer(HUB,100)]);
  f.upgrade({ marketStationID: REFINERY, maxSpend: 200 });
  assert.equal(f.pass().retargeted,0);
  assert.equal(f.cancel,0);
});

test("fallback budget uses the unit price for items priced in batches", () => {
  const f = actual();
  f.economy.getSeedReferencePrice = () => 0;
  f.economy.getJitaReferencePrice = () => 0;
  f.deps.itemTypeRegistry.resolveItemByTypeID = () => ({ basePrice: 500, portionSize: 100 });
  const estimate = {};
  const cap = f.ops.getRequiredUpgradeBalance(f.rung, f.bot, HQ, false, estimate);
  assert.ok(estimate.missing.length > 0);
  assert.equal(cap, Math.ceil(estimate.missing.reduce((n, row) => n + row.quantity, 0) * 5 * 1.2));
});
