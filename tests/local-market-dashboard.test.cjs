"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { HQ, REFINERY, HUB, HULL, AMMO, offer, ammo } = require("./local-market-fixture.cjs");
const { dashboardFixture } = require("./local-market-dashboard-fixture.cjs");

function start(f, args) {
  const result = f.command(args);
  assert.equal(result.success, true, result.message);
  return f.get();
}

test("dashboard upgrade remains non-autonomous, including after reload and multiple arrival checks", () => {
  const f = dashboardFixture();
  const op = start(f, { role: "security" });
  assert.equal(op.marketStationID, HQ);
  assert.equal(op.autonomous, false);
  assert.equal(op.dashboardUpgrade, true);
  assert.equal(op.maxSpend, 120);
  assert.equal(op.spent, 0);
  assert.equal(f.seen.flush, 1);
  assert.deepEqual(f.seen.wakes, f.ids);
  assert.equal(f.seen.log.length, 1);
  const sync = f.sync;
  f.reload();
  assert.deepEqual(f.get(), op);
  f.cold = true;
  assert.equal(f.pass().retargeted, 0);
  f.cold = false;
  for (let i = 0; i < 3; i++) {
    assert.equal(f.pass().retargeted, 0);
    assert.equal(f.get().marketStationID, HQ);
    f.now += 610000;
  }
  assert.ok(f.queries.length >= 4);
  assert.equal(f.sync + f.stocksSync, sync, "no sync lookup on recheck");
  assert.deepEqual(f.seen.cancelled, []);
});

test("bulk request ignores unsupported options, resumes only accepted pilots and enforces per-pilot access", () => {
  const f = dashboardFixture(50);
  f.denied = new Set([f.ids[1]]);
  f.walletByID = new Map([[f.ids[2], 10]]);
  for (const n of [0, 2]) f.roster[n].status = "paused";
  const args = { role: "PIRACY", autonomous: true, marketPlan: { localCost: 1 },
    maxSpend: 10, rung: { hullTypeID: 123 }, force: "true" };
  const result = f.command(args, [...f.ids, f.ids[0]]);
  assert.equal(result.results.length, 50);
  assert.equal(result.results.filter(row => row.success).length, 49);
  assert.equal(f.get(f.ids[2]), null);
  assert.equal(f.get(f.ids[1]).marketStationID, HUB);
  assert.equal(f.ops.listActiveOperationRecords().filter(op => op.marketStationID === HQ).length, 48);
  assert.ok(f.ops.listActiveOperationRecords().every(op =>
    op.autonomous === false && op.dashboardUpgrade && op.role === "piracy" && op.maxSpend === 120));
  assert.deepEqual(f.seen.calls[0].options, { force: false, dashboardUpgrade: true });
  assert.equal(f.seen.wakes.length, 49);
  assert.deepEqual(f.seen.resumed, [f.ids[0]]);
  assert.deepEqual(f.seen.released, [f.ids[0]]);
  assert.equal(f.seen.log.length, 1);
  assert.equal(f.seen.log[0].success, false);
  assert.equal(f.sessions, 0);
});

test("51 pilots fail before dispatch and overlapping requests cannot create duplicate upgrades", async () => {
  const f = dashboardFixture(51);
  assert.equal(f.command().success, false);
  assert.equal(f.seen.calls.length, 0);
  const invoke = group => Promise.resolve().then(() => f.command({}, group));
  const [left, right] = await Promise.all([invoke(f.ids.slice(0, 30)), invoke(f.ids.slice(20))]);
  assert.equal(left.results.filter(row => row.success).length, 30);
  assert.equal(right.results.filter(row => row.success).length, 21);
  assert.equal(f.seen.flush, 51);
  assert.equal(new Set(f.seen.wakes).size, 51);
  assert.equal(f.seen.wakes.length, 51);
  assert.equal(f.ops.listActiveOperationRecords().length, 51);
});

test("former shortage retargets once only after the asynchronous quote becomes available", () => {
  const f = dashboardFixture();
  f.books.clear();
  assert.equal(start(f).marketStationID, HUB);
  f.edit({ routeTaskID: "queued-A" });
  const sync = f.sync;
  f.reload();
  f.books.set(AMMO, [offer(HQ)]);
  f.cold = true;
  assert.equal(f.pass().retargeted, 0);
  assert.equal(f.get().routeTaskID, "queued-A");
  f.cold = false;
  assert.equal(f.pass().retargeted, 1);
  assert.equal(f.sync + f.stocksSync, sync);
  f.reload();
  assert.equal(f.get().marketStationID, HQ);
  assert.equal(f.get().autonomous, false);
  assert.equal(f.get().dashboardUpgrade, true);
  assert.equal(f.pass().retargeted, 0);
  assert.deepEqual(f.seen.cancelled, ["queued-A"]);
});

test("cold reference uses real scalar seed inputs, rejects overprice and cannot borrow an inflated hub price", () => {
  for (const [price, expected] of [[1.2, HQ], [1.2001, HUB]]) {
    const f = dashboardFixture();
    f.refCold = true;
    f.books.set(AMMO, [offer(HQ, 100, price), offer(HUB, 100, 5)]);
    assert.equal(start(f).marketStationID, expected);
    assert.equal(f.get().maxSpend, 120);
  }
  const g = dashboardFixture();
  g.refCold = true;
  g.economy.getSeedReferencePrice = () => 0;
  g.economy.getJitaReferencePrice = () => 1;
  assert.equal(start(g).marketStationID, HQ);
  const h = dashboardFixture();
  h.refCold = true;
  h.economy.getSeedReferencePrice = () => 0;
  h.books.set(AMMO, [offer(HQ), offer(HUB, 100, 999)]);
  // No usable scalar price and no verified local quote: do not depart with a zero cap.
  assert.equal(h.command({}).success, false);
  assert.equal(h.get(), null);
});

test("force preserves the old command contract without granting money, bypassing access or accepting unaffordable local stock", () => {
  const f = dashboardFixture();
  f.wallet = 50;
  f.rung = { name: "Replacement", hullTypeID: 630, minBalance: 120, moduleTypeIDs: [] };
  f.books.set(630, [offer(HQ, 1, 100)]);
  f.reference = 100;
  assert.equal(f.command({ force: "true" }).success, false);
  const op = start(f, { force: true });
  assert.equal(op.marketStationID, HUB);
  assert.equal(op.maxSpend, 50);
  assert.equal(f.seen.calls[1].options.force, true);
  assert.equal(f.grants + f.purchases, 0);
  const g = dashboardFixture();
  g.noMarket = true;
  assert.equal(start(g, { force: true }).marketStationID, HUB);
  assert.equal(start(dashboardFixture(), { force: true }).marketStationID, HQ);
});

test("authorization, issuer identity, security, quantity and a prior internal market remain binding", () => {
  for (const edit of [
    f => f.offline = true, f => f.noDock = true, f => f.noMarket = true, f => f.human = true,
    f => f.structures.get(HQ).ownerCorpID++, f => f.character.corporationID++,
    f => f.security = .1, f => f.security = NaN, f => f.oneWay = HULL,
    f => f.books.set(AMMO, [offer(HQ, 99)]),
  ]) {
    const f = dashboardFixture();
    edit(f);
    assert.equal(start(f).marketStationID, HUB);
    assert.equal(f.sessions, 0);
  }
  const f = dashboardFixture();
  f.registered = 60005686;
  f.books.set(AMMO, [offer(HQ), offer(f.registered)]);
  assert.equal(start(f).marketStationID, f.registered);
  assert.equal(f.checks.length, 0);
  assert.equal(f.pass().retargeted, 0);
});

test("the current berth, HQ and local board path precede a remote market", () => {
  const f = dashboardFixture();
  f.character.structureID = REFINERY;
  f.books.set(AMMO, [offer(HQ), offer(REFINERY)]);
  assert.equal(start(f).marketStationID, REFINERY);
  f.reload();
  f.books.set(AMMO, [offer(HQ)]);
  assert.equal(f.pass().retargeted, 1);
  assert.equal(f.get().marketStationID, HQ);
  const g = dashboardFixture();
  g.hangars[HQ] = { [AMMO]: 100 };
  assert.equal(start(g).stage, "board");
  assert.equal(g.sync + g.purchases, 0);
});

test("known destination arguments never confer the dashboard selection marker or override the legacy command", () => {
  for (const key of ["station", "stationID", "marketStationID", "destinationStationID"]) {
    const f = dashboardFixture();
    const op = start(f, { [key]: String(REFINERY), dashboardUpgrade: true });
    assert.equal(op.marketStationID, HUB);
    assert.notEqual(op.dashboardUpgrade, true);
    assert.equal(f.checks.length, 0);
  }
});

test("ordinary manual, explicit destinations, supplied rungs, fleet orders and saved fittings stay separate", () => {
  for (const options of [{}, { dashboardUpgrade: true, marketStationID: REFINERY },
    { dashboardUpgrade: true, fleetDutyCommanderID: 5 }, { dashboardUpgrade: true, capsuleRecovery: true },
    { dashboardUpgrade: true, rung: { name: "fixed", hullTypeID: HULL, moduleTypeIDs: [] } }]) {
    const f = dashboardFixture();
    const result = f.ops.startShipUpgrade("Pilot0", "security", options);
    assert.equal(result.success, true, result.message);
    assert.equal(result.operation.marketStationID, options.marketStationID || HUB);
    assert.notEqual(result.operation.dashboardUpgrade, true);
    assert.equal(result.operation.autonomous, false);
    assert.equal(f.checks.length, 0);
  }
  const f = dashboardFixture();
  const fit = f.ops.startSavedFitting("Pilot0", 1, { characterID: f.ids[0] });
  assert.equal(fit.success, true, fit.message);
  assert.equal(fit.operation.kind, "fit");
  assert.notEqual(fit.operation.dashboardUpgrade, true);
  assert.equal(fit.operation.marketStationID, HUB);
  // Saved fits now check their own structure once at creation. The mock
  // lists no hull, so the original fallback still wins. No upgrade replan.
  assert.equal(f.checks.length, 1);
  assert.equal(f.pass().retargeted, 0);
  assert.equal(f.checks.length, 1);
});

test("legacy or inconsistent records cannot opt in based on role, name or station", () => {
  for (const change of [{ dashboardUpgrade: undefined }, { dashboardUpgrade: "true" },
    { autonomous: undefined }, { operationID: "" }, { fleetDutyCommanderID: 19 },
    { resumeCombat: { autonomous: true, characterID: 91000011 } }, { capsuleRecovery: true },
    { warMobilizationSupportID: 2 }]) {
    const f = dashboardFixture();
    start(f);
    const rows = JSON.parse(f.snapshot());
    Object.assign(Object.values(rows)[0].playerBotOperationRecord, { marketStationID: HUB, dashboardUpgrade: true, ...change });
    f.reload(JSON.stringify(rows));
    f.checks.length = 0;
    assert.equal(f.pass().retargeted, 0);
    assert.equal(f.checks.length, 0);
  }
});

test("retargeting respects payment, in-flight work, source, active navigation and human takeover", () => {
  for (const change of [{ spent: 1 }, { pending: { action: "buy" } }, { pendingBuyOrder: 1 },
    { newShipID: 5 }, { sourceStationID: HUB }, { modulesInTransit: true },
    { running: true }, { human: true }]) {
    const f = dashboardFixture();
    start(f);
    f.edit({ marketStationID: HUB, routeTaskID: "old", ...change });
    f.reload();
    if (change.running) f.route = "running";
    if (change.human) f.human = true;
    assert.equal(f.pass().retargeted, 0);
    assert.equal(f.get().marketStationID, HUB);
    assert.equal(f.seen.cancelled.length + f.purchases, 0);
  }
  const g = dashboardFixture();
  start(g);
  g.edit({ sourceStationID: 60005686, modulesInTransit: true });
  g.reload();
  assert.equal(g.pass().retargeted, 1);
  assert.equal(g.get().marketStationID, 60005686);
});

test("a cooperative retarget pass rereads operations changed while yielding to another command", async () => {
  const f = dashboardFixture(2);
  f.books.clear();
  start(f);
  f.books.set(AMMO, [offer(HQ)]);
  const second = f.get(f.ids[1]);
  const pass = await f.director._testing.enforceUpgradeMarketArrivalLimit({ roster: f.roster }, {
    async checkpoint() {
      if (f.get(f.ids[1]).dashboardUpgrade === true) f.ops.saveOperation({ ...second, dashboardUpgrade: false });
    },
  });
  assert.equal(pass.retargeted, 1);
  assert.equal(f.get().marketStationID, HQ);
  assert.equal(f.get(f.ids[1]).marketStationID, HUB);
});

test("autonomous callers keep their old identity and direct three-argument calls retain the old policy", () => {
  const f = dashboardFixture();
  const result = f.ops.startShipUpgrade("Pilot0", "security", { autonomous: true });
  assert.equal(result.operation.marketStationID, HQ);
  assert.equal(result.operation.autonomous, true);
  assert.notEqual(result.operation.dashboardUpgrade, true);
  const g = dashboardFixture();
  const manual = start(g);
  assert.equal(g.ops.findUpgradeMarketStation(g.roster[0], manual, g.quote([ammo(100)])), HUB);
});

test("a human takeover during a cooperative yield does not turn a local destination into a hub", async () => {
  const f = dashboardFixture(2);
  start(f);
  const second = f.get(f.ids[1]);
  assert.equal(second.marketStationID, HQ);
  const result = await f.director._testing.enforceUpgradeMarketArrivalLimit({ roster: f.roster }, {
    async checkpoint() { f.human = true; },
  });
  assert.equal(result.retargeted, 0);
  assert.deepEqual(f.get(f.ids[1]), second);
  assert.equal(f.seen.cancelled.length, 0);
});

test("dashboard orders retarget only to an affordable quoted hub without losing provenance", () => {
  for (const change of [f => f.noMarket = true, f => f.noDock = true,
    f => f.books.set(AMMO, [offer(HQ, 99)]), f => f.books.set(AMMO, [offer(HQ, 100, 1.2001)]),
    f => f.edit({ maxSpend: 99.99 }), f => f.edit({ maxSpend: 0 })]) {
    const f = dashboardFixture();
    assert.equal(start(f).marketStationID, HQ);
    change(f);
    f.reload();
    const before = f.sync;
    assert.equal(f.pass().retargeted, 0); // No evidence that the hub sells this package.
    assert.equal(f.get().marketStationID, HQ);
    f.books.get(AMMO).push(offer(HUB, 100, 1));
    f.reload();
    const affordable = f.get().maxSpend >= 100;
    assert.equal(f.pass().retargeted, Number(affordable));
    assert.equal(f.get().marketStationID, affordable ? HUB : HQ);
    assert.equal(f.get().dashboardUpgrade, true);
    assert.equal(f.get().autonomous, false);
    assert.equal(f.sync + f.stocksSync, before);
  }
});

test("role fallback and the ten-check retarget budget still apply to a mixed dashboard batch", () => {
  const f = dashboardFixture(12);
  f.roster[0].specialty = "industry";
  f.books.clear();
  start(f, { role: "bogus" });
  assert.equal(f.get().role, "mining");
  assert.equal(f.get(f.ids[1]).role, "security");
  f.reload();
  f.books.set(AMMO, [offer(HQ)]);
  assert.equal(f.pass().retargeted, 10);
  assert.equal(f.pass().retargeted, 2);
  assert.equal(f.pass().retargeted, 0);
  assert.ok(f.ids.every(id => f.get(id).marketStationID === HQ));
});

test("pending or acquired operations keep their destination even if a second command is forced", () => {
  for (const change of [{ pending: { action: "buy" } }, { newShipID: 123 }, { spent: 1 }]) {
    const f = dashboardFixture();
    start(f);
    f.edit(change);
    f.reload();
    const before = f.get();
    f.books.clear();
    assert.equal(f.command({ force: true }).success, false);
    assert.equal(f.pass().retargeted, 0);
    assert.deepEqual(f.get(), before);
    assert.equal(f.seen.wakes.length, 1);
  }
});

test("a stale human-control snapshot cannot trigger route cancellation through capacity queuing", () => {
  for (const uncertain of [false, true]) {
    const f = dashboardFixture();
    f.books.clear();
    start(f);
    f.edit({ routeTaskID: "retain" });
    f.reload();
    const unchanged = f.get();
    f.limit = 0;
    f.human = true;
    if (uncertain) f.deps.playerBotCapacityRuntime.getHumanControlledBotIDs = () => {
      throw Error("temporarily unavailable");
    };
    const result = f.director._testing.enforceUpgradeMarketArrivalLimit({
      roster: f.roster, skipRetarget: true, humanControlledBotIDs: new Set(),
    });
    assert.equal(result.queued, 0);
    assert.deepEqual(f.get(), unchanged);
    assert.deepEqual(f.seen.cancelled, []);
  }
});

test("dashboard orders do not transfer their marker to another operation between checkpoints", async () => {
  const f = dashboardFixture(2);
  f.books.clear();
  start(f);
  f.books.set(AMMO, [offer(HQ)]);
  const before = f.get(f.ids[1]);
  let replacement;
  const result = await f.director._testing.enforceUpgradeMarketArrivalLimit({ roster: f.roster }, {
    async checkpoint() {
      if (!replacement) {
        f.ops.saveOperation({ ...before, operationID: "replacement", dashboardUpgrade: false });
        replacement = f.get(before.characterID);
      }
    },
  });
  assert.equal(result.retargeted, 1);
  assert.equal(replacement.operationID, "replacement");
  assert.deepEqual(f.get(before.characterID), replacement);
});

test("light capacity passes cannot stop a replacement dashboard order using a stale remote station", async () => {
  for (const autonomous of [false, true]) {
    const f = dashboardFixture(2);
    f.limit = 0;
    f.denied = new Set([f.ids[1]]);
    start(f);
    const prior = f.get(f.ids[1]);
    assert.equal(prior.marketStationID, HUB);
    f.ops.saveOperation({ ...prior, autonomous, dashboardUpgrade: undefined });
    f.reload();
    let replacement;
    const result = await f.director._testing.enforceUpgradeMarketArrivalLimit({
      roster: f.roster, skipRetarget: true,
    }, {
      async checkpoint() {
        if (replacement) return;
        f.denied.clear();
        f.ops.saveOperation({ ...prior, status: "stopped", autonomous, dashboardUpgrade: undefined });
        f.now++;
        const result = f.command({}, [f.ids[1]]);
        assert.equal(result.success, true, result.message);
        replacement = f.get(f.ids[1]);
        assert.notEqual(replacement.operationID, prior.operationID);
        assert.equal(replacement.marketStationID, HQ);
        assert.equal(replacement.dashboardUpgrade, true);
      },
    });
    assert.equal(result.queued, 0);
    assert.deepEqual(f.get(f.ids[1]), replacement);
  }
});

test("confirmed source restoration waits for the operator to release a dashboard order", () => {
  const f = dashboardFixture();
  start(f);
  f.edit({ sourceStationID: 60005686, modulesInTransit: true, routeTaskID: "human-route" });
  f.reload();
  const prior = f.get();
  f.human = true;
  assert.equal(f.pass().retargeted, 0);
  assert.deepEqual(f.get(), prior);
  assert.deepEqual(f.seen.cancelled, []);
  f.human = false;
  assert.equal(f.pass().retargeted, 1);
  assert.equal(f.get().marketStationID, 60005686);
  assert.deepEqual(f.seen.cancelled, ["human-route"]);
});

test("pending buy order and confirmed source cannot be evicted for a full remote destination", () => {
  for (const lock of [{ pendingBuyOrder: { orderID: 12 } }, { sourceStationID: HUB }]) {
    for (const direct of [false, true]) {
      const f = dashboardFixture();
      f.limit = 0;
      f.books.clear();
      start(f);
      f.edit({ ...lock, routeTaskID: "protected" });
      f.reload();
      const before = f.get();
      assert.equal(before.marketStationID, HUB);
      if (direct) {
        assert.equal(f.ops.queueUpgradeForMarketCapacity(f.ids[0], "full").success, false);
      } else {
        assert.equal(f.pass().queued, 0);
      }
      assert.deepEqual(f.get(), before);
      assert.deepEqual(f.seen.cancelled, []);
    }
  }
});

test("a restored remote source stays active even when the same pass encounters a capacity limit", () => {
  const f = dashboardFixture();
  f.limit = 0;
  start(f);
  f.edit({ sourceStationID: 60005686, routeTaskID: "previous" });
  f.reload();
  const result = f.pass();
  assert.equal(result.retargeted, 1);
  assert.equal(result.queued, 0);
  assert.equal(f.get().status, "active");
  assert.equal(f.get().marketStationID, 60005686);
  assert.equal(f.pass().queued, 0);
  assert.deepEqual(f.seen.cancelled, ["previous"]);
});
