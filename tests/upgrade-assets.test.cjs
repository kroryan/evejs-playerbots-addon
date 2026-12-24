"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { dashboardFixture } = require("./local-market-dashboard-fixture.cjs");
const { HQ: A, HUB: B, HULL, AMMO, ammo, offer } = require("./local-market-fixture.cjs");

const GUN = 3098, VARIANT = 3099, LOW = 2048, OLD_LOW = 2049, OTHER = 222;
const HANGAR = 4, HOLD = 5;

// Resume a saved upgrade or start a fresh one. Store, wallet and market
// providers are in memory. Re-read each saved transition.
function trip({ same = true, amount = 900, market = B, from = market, modules = [], fresh = false, ...changes } = {}) {
  const f = dashboardFixture();
  const { deps, character: char, roster: [bot] } = f;
  function dock(actor, loc) {
    actor.stationID = loc === B ? B : 0;
    actor.structureID = loc === A ? A : 0;
  }
  dock(char, from);
  char.shipTypeID = same ? HULL : 587;
  bot.shipTypeID = char.shipTypeID;
  const session = { ...char };
  const here = () => session.stationID || session.structureID;
  const stacks = [], trades = [], departures = [];
  const at = (locationID, flagID, typeID) => stacks.filter(i => i.quantity > 0 &&
    (!locationID || i.locationID === locationID) && (!flagID || i.flagID === flagID) &&
    (!typeID || i.typeID === typeID));
  const count = (loc, flag, type = AMMO) => at(loc, flag, type).reduce((n, i) => n + i.quantity, 0);
  function add(locationID, flagID, quantity, typeID = AMMO) {
    const categoryID = typeID === DRONE ? 18 : typeID === FIGHTER ? 87 :
      typeID === HULL ? 6 : [AMMO, OTHER].includes(typeID) ? 8 : 7;
    const row = { locationID, flagID, quantity, typeID, categoryID, ownerID: bot.characterID,
      itemID: stacks.length + 50000, singleton: categoryID === 6 ? 1 : 0 };
    stacks.push(row);
    return row.itemID;
  }
  const find = id => stacks.find(i => i.itemID === id && i.quantity > 0);
  function move(id, qty, loc, flag) {
    const item = find(id);
    const moved = Math.min(item.quantity, qty);
    if (!moved) return { success: false, message: "full" };
    item.quantity -= moved;
    add(loc, flag, moved, item.typeID);
    return { success: true, moved };
  }
  const cargo = (id = AMMO) => count(session.shipID, HOLD, id);
  deps.itemStore.ITEM_FLAGS.HANGAR = HANGAR;
  Object.assign(deps.itemStore, {
    findItemById: find,
    listCharacterItems: (_, opts) => at(opts.locationID, opts.flagID, opts.typeID),
  });
  Object.assign(deps.playerBotInventoryRuntime, {
    countHangar: (_, loc, type) => count(loc, HANGAR, type),
    listHangar: (_, loc, type) => at(loc, HANGAR, type),
    countCargo: (_, type) => cargo(type),
    unloadCargo: (_, type) => {
      for (const i of at(session.shipID, HOLD, type)) move(i.itemID, i.quantity, here(), HANGAR);
      return { success: true };
    },
    loadToCargo: (_, id, qty) => move(id, Math.min(qty, f.room[here()] ?? qty), session.shipID, HOLD),
    getCargoBayFree: () => f.room[here()] ?? 1000,
    unloadExcessDroneBay: () => ({ success: true }),
    loadToDroneBay: (_, id, qty) => move(id, qty, session.shipID, 87),
    loadToFighterBay: (_, id, qty) => move(id, qty, session.shipID, 158),
  });
  f.room = {};
  deps["bot-progression-fits.json"] = { variants: { [GUN]: [VARIANT] } };
  Object.assign(deps.liveFittingState, {
    isFittedModuleItem: i => i.categoryID === 7 && i.flagID >= 11,
    isFittedChargeItem: i => i.categoryID === 8 && i.flagID >= 11,
    getRequiredSlotFamily: id => [LOW, OLD_LOW].includes(id) ? "low" : "high",
    getSlotFlagsForFamily: family => family === "low" ? [11] : [27, 28],
    validateFitForShip: () => ({ success: true }),
    isEffectivelyOnlineModule: () => true,
  });
  deps.playerBotSpaceRuntime.getActorSession = () => session;
  deps.playerBotSpaceRuntime.describeError = e => e.message;
  deps.dogmaService = class {};
  deps.invBrokerService = class {
    Handle_GetInventory() {}
    Handle_GetInventoryFromId() {}
    Handle_Add([id], _, { flag }) { move(id, 1, flag === HANGAR ? here() : session.shipID, flag); }
  };
  deps.shipService = class {
    Handle_ActivateShip([id]) {
      for (const actor of [char, session]) Object.assign(actor, { shipID: id, shipTypeID: find(id).typeID });
    }
  };
  f.ask = offer(market, 10000, 1);
  deps.playerBotTradeRuntime.buy = (_, type, n, price) => {
    trades.push([type, n]);
    add(here(), HANGAR, n, type);
    f.wallet -= price * n;
    return { success: true, bought: n, spent: price * n };
  };
  f.travel = async (_, __, station) => {
    if (here() !== station) departures.push(cargo());
    dock(char, station);
    dock(session, station);
    return null;
  };
  const ops = f.ops = deps.playerBotOperationRuntime = f.load("OperationRuntime", `
    travelToStation = fixture.travel;
    hasSkills = canUseRung = hasRoleShipFit = () => true;
    requiredSkillsForType = id => id;
  `);
  const rung = { ...f.rung, replenishOnly: same, fitCargoPlan: amount ? [ammo(amount)] : [],
    moduleTypeIDs: modules, ...changes };
  const start = () => ops.startShipUpgrade(bot.characterName, "mining", {
    autonomous: true, marketStationID: market, rung,
  });
  if (!fresh) ops.saveOperation({ ...rung, characterID: bot.characterID, kind: "upgrade",
    stage: "to-market", status: "active", marketStationID: market, maxSpend: 5000, spent: 0,
    ...changes });
  async function run() {
    for (let i = 0; i < 12; i++) {
      const op = f.get();
      if (op.status !== "active") return op;
      await ops._testing.advanceUpgrade(op, bot);
    }
    assert.fail("upgrade did not terminate");
  }
  return Object.assign(f, { session, add, count, cargo, trades, departures, start, run });
}

const DRONE = 2456, FIGHTER = 23055;
for (const [type, bay, key] of [[DRONE, 87, "droneTypeIDs"], [FIGHTER, 158, "fighterTypeIDs"]]) {
  test(`zero-cost board transfers hold stock into ${key} alongside existing units`, async () => {
    const t = trip({ fresh: true, amount: 0, [key]: [type, type, type] });
    t.wallet = 0;
    t.add(t.session.shipID, HOLD, 1, type);
    t.add(t.session.shipID, bay, 1, type);
    t.add(B, HANGAR, 1, type);
    const result = t.start();
    assert.ok(result.success, result.message);
    assert.equal(result.operation.stage, "board");
    const op = await t.run();
    assert.equal(op.status, "completed", op.lastError);
    assert.deepEqual([op.maxSpend, op.spent, t.cargo(type), t.count(B, HANGAR, type)], [0, 0, 0, 0]);
    assert.equal(t.count(t.session.shipID, bay, type), 3);
    assert.deepEqual(t.trades, []);
  });
}

for (const failure of ["unload", "unload-no-movement", "capacity"]) {
  test(`${failure} failure preserves both drones and stops without buying`, async () => {
    const t = trip({ fresh: true, amount: 0, droneTypeIDs: [DRONE, DRONE] });
    t.add(t.session.shipID, HOLD, 1, DRONE);
    t.add(t.session.shipID, 87, 1, DRONE);
    t.deps.playerBotInventoryRuntime[failure === "capacity" ? "loadToDroneBay" : "unloadCargo"] =
      () => ({ success: failure === "unload-no-movement", message: failure });
    assert.ok(t.start().success);
    const op = await t.run();
    assert.equal(op.status, "blocked", op.lastError);
    assert.ok(op.lastError);
    assert.equal(t.cargo(DRONE) + t.count(B, HANGAR, DRONE), 1);
    assert.equal(t.count(t.session.shipID, 87, DRONE), 1);
    assert.deepEqual(t.trades, []);
  });
}

test("a failed buy-stage unload blocks before trading and can be resumed", async () => {
  const t = trip({ fresh: true, amount: 1, droneTypeIDs: [DRONE] });
  t.add(t.session.shipID, HOLD, 1, DRONE);
  const inv = t.deps.playerBotInventoryRuntime;
  const unload = inv.unloadCargo;
  inv.unloadCargo = () => ({ success: true, unloaded: {} });
  assert.ok(t.start().success);
  const blocked = await t.run();
  assert.equal(blocked.status, "blocked", blocked.lastError);
  assert.equal(blocked.stage, "buy");
  assert.equal(t.cargo(DRONE), 1);
  assert.deepEqual(t.trades, []);
  inv.unloadCargo = unload;
  t.deps.playerBotAutonomyRuntime.wakeIndustryCycleStep = async () => {};
  assert.ok(t.ops.resumeOperation(t.roster[0].characterName).success);
  const op = await t.run();
  assert.equal(op.status, "completed", op.lastError);
  assert.deepEqual(t.trades, [[AMMO, 1]]);
  assert.equal(t.count(t.session.shipID, 87, DRONE), 1);
});

test("failure to unload excess drones blocks with the inventory reason", async () => {
  const t = trip({ fresh: true, amount: 0, droneTypeIDs: [DRONE] });
  t.add(t.session.shipID, 87, 2, DRONE);
  t.deps.playerBotInventoryRuntime.unloadExcessDroneBay = () => ({ success: false, message: "surplus drones" });
  assert.ok(t.start().success);
  const op = await t.run();
  assert.equal(op.status, "blocked", op.lastError);
  assert.match(op.lastError, /surplus drones/);
  assert.equal(t.count(t.session.shipID, 87, DRONE), 2);
  assert.deepEqual(t.trades, []);
});

test("a partial fighter transfer cannot strand the fit in holding", async () => {
  const t = trip({ fresh: true, amount: 0, fighterTypeIDs: [FIGHTER, FIGHTER] });
  t.add(t.session.shipID, HOLD, 2, FIGHTER);
  const inv = t.deps.playerBotInventoryRuntime;
  const load = inv.loadToFighterBay;
  inv.loadToFighterBay = (bot, id) => load(bot, id, 1);
  assert.ok(t.start().success);
  const op = await t.run();
  assert.equal(op.status, "blocked", op.lastError);
  assert.ok(op.lastError);
  assert.equal(t.count(t.session.shipID, 158, FIGHTER), 1);
  assert.equal(t.count(B, HANGAR, FIGHTER), 1);
  assert.deepEqual(t.trades, []);
});

function fund(t, asyncOnly) {
  t.now = 1e9;
  t.wallet = 0;
  t.deps.logger = { info() {} };
  const ledger = { treasury: 100000, credits: [], debt: 0 };
  const debit = (_, division, delta) => {
    ledger.treasury += delta;
    return { success: true };
  };
  const pay = (_, delta) => {
    t.wallet += delta;
    ledger.credits.push(delta);
    return { success: true };
  };
  t.deps.corpWalletState = {
    getCorporationWalletBalance: () => ledger.treasury,
    adjustCorporationWalletDivisionBalance(...args) {
      if (asyncOnly) throw Object.assign(Error(), { code: "SYNC_WALLET_AUTHORITY_DISABLED" });
      return debit(...args);
    },
    adjustCorporationWalletDivisionBalanceAsync: async (...args) => debit(...args),
  };
  Object.assign(t.deps.walletState, { adjustCharacterBalance: pay, adjustCharacterBalanceAsync: async (...args) => pay(...args) });
  t.deps.playerBotCorpEconomyRuntime.addPilotDebt = (_, id, amount) => { ledger.debt += amount; };
  return ledger;
}

async function fundedStart(t, asyncOnly) {
  const initial = t.wallet;
  let result = t.start();
  if (asyncOnly) {
    assert.equal(result.deferred, true);
    assert.equal(t.start().success, false);
    assert.equal(t.wallet, initial);
    assert.ok(!t.get());
    await new Promise(resolve => setImmediate(resolve));
    result = t.start();
  }
  assert.ok(result.success, result.message);
  return result.operation;
}

for (const asyncOnly of [false, true]) {
  test(`${asyncOnly ? "async" : "sync"} funding survives one overlapping round and delivers the missing module`, async () => {
    const t = trip({ fresh: true, from: A, modules: [LOW], amount: 1 });
    t.add(A, HANGAR, 1);
    const ledger = fund(t, asyncOnly);
    t.price = type => type === LOW ? 1000 : 1;
    t.deps.playerBotTradeRuntime.readQuote = (_, type) => ({ success: true, bestAsk: offer(B, 1, t.price(type)) });
    const order = await fundedStart(t, asyncOnly);
    const cap = Math.ceil(1001 * 1.2);
    const credit = Math.ceil(cap * 1.05);
    assert.equal(order.maxSpend, cap);
    const op = await t.run();
    assert.equal(op.status, "completed", op.lastError);
    assert.deepEqual(ledger, { treasury: 100000 - credit, credits: [credit], debt: credit });
    assert.deepEqual(t.trades, [[LOW, 1]]);
    assert.deepEqual([op.spent, t.wallet, t.cargo(), t.count(t.session.shipID, 11, LOW)], [1000, credit - 1000, 1, 1]);
    assert.equal(t.ops.computeReplenishLocalCoverage(t.roster[0], op, 0).totalMissingAfterShip, 0);
  });

  test(`${asyncOnly ? "async" : "sync"} funding remains a single debt when departure stock eliminates all purchases`, async () => {
    const t = trip({ fresh: true, from: A });
    const ledger = fund(t, asyncOnly);
    t.wallet = 120;
    t.add(t.session.shipID, HOLD, 500);
    t.add(A, HANGAR, 300);
    t.add(B, HANGAR, 100);
    const order = await fundedStart(t, asyncOnly);
    assert.equal(order.maxSpend, 360);
    const op = await t.run();
    assert.equal(op.status, "completed", op.lastError);
    assert.deepEqual(t.departures, [800]);
    assert.deepEqual(t.trades, []);
    assert.deepEqual([t.cargo(), op.spent, t.wallet], [900, 0, 378]);
    assert.deepEqual(ledger, { treasury: 99742, credits: [258], debt: 258 });
    assert.equal(t.ops.computeReplenishLocalCoverage(t.roster[0], op, 0).totalMissingAfterShip, 0);
  });
}

test("a zero-cost collection at B completes with no wallet or corporation debit", async () => {
  const t = trip({ fresh: true, from: A });
  const ledger = fund(t, false);
  t.add(B, HANGAR, 900);
  const result = t.start();
  assert.ok(result.success, result.message);
  const op = await t.run();
  assert.equal(op.status, "completed", op.lastError);
  assert.deepEqual(t.departures, [0]);
  assert.deepEqual(t.trades, []);
  assert.deepEqual([t.cargo(), op.maxSpend, op.spent, t.wallet], [900, 0, 0, 0]);
  assert.deepEqual(ledger, { treasury: 100000, credits: [], debt: 0 });
});

test("a partial fill raises the cap only by the remaining active ship shortage", async () => {
  const t = trip({ fresh: true, amount: 3 });
  t.price = () => 100;
  t.add(t.session.shipID, HOLD, 1);
  const result = t.start();
  assert.ok(result.success, result.message);
  assert.equal(result.operation.maxSpend, 240);
  t.character.shipID = 777; // A stale snapshot would overstate the remaining need.
  t.deps.playerBotTradeRuntime.readQuote = () => ({ success: true, bestAsk: offer(B, 1, t.trades.length ? 110 : 140) });
  const op = await t.run();
  assert.equal(op.status, "completed", op.lastError);
  assert.deepEqual(t.trades, [[AMMO, 1], [AMMO, 1]]);
  assert.deepEqual([op.maxSpend, op.spent, t.cargo()], [260, 250, 3]);
});

for (const loaded of [0, 200, 300, 400]) {
  test(`carry ${loaded} from A before buying or collecting at B`, async () => {
    const t = trip({ from: A });
    t.add(t.session.shipID, HOLD, 500);
    t.add(A, HANGAR, loaded === 400 ? 400 : 300);
    t.add(B, HANGAR, 100);
    t.room[A] = loaded;
    const op = await t.run();
    assert.equal(op.status, "completed", op.lastError);
    assert.deepEqual(t.departures, loaded === 400 ? [] : [500 + loaded]);
    assert.deepEqual(t.trades, loaded < 300 ? [[AMMO, 300 - loaded]] : []);
    assert.equal(t.cargo(), 900);
    assert.equal(t.count(A, HANGAR), Math.max(0, 300 - loaded));
    assert.equal(t.count(B, HANGAR), loaded === 400 ? 100 : 0);
  });
}

for (const [hold, slots, type, buy] of [
  [800, [27], AMMO, 0], [700, [27, 28], AMMO, 100],
  [800, [27], OTHER, 100], [800, [19], AMMO, 100],
]) {
  test(`${hold} in hold, type ${type} in slots ${slots}, buy ${buy}`, async () => {
    const guns = slots.filter(flag => flag >= 27);
    const t = trip({ modules: [...guns.map(() => GUN), LOW] });
    t.add(t.session.shipID, HOLD, hold);
    for (const flag of slots) {
      if (flag >= 27) t.add(t.session.shipID, flag, 1, GUN);
      t.add(t.session.shipID, flag, 100 / slots.length, type);
    }
    const op = await t.run();
    assert.deepEqual(t.trades, [[LOW, 1], ...(buy ? [[AMMO, buy]] : [])]);
    assert.equal(op.status, "completed", op.lastError);
    assert.equal(t.cargo(), hold + buy);
    assert.equal(t.count(t.session.shipID, 11, LOW), 1);
    assert.ok(!op.history.some(row => /Flying with/.test(row.message)));
  });
}

test("departure and final loading stop at 900 including gun rounds", async () => {
  const t = trip({ from: A, modules: [GUN, LOW] });
  t.add(t.session.shipID, HOLD, 700);
  t.add(t.session.shipID, 27, 1, GUN);
  t.add(t.session.shipID, 27, 100);
  t.add(A, HANGAR, 200);
  t.add(B, HANGAR, 100);
  const op = await t.run();
  assert.deepEqual(t.departures, [800]);
  assert.deepEqual(t.trades, [[LOW, 1]]);
  assert.equal(op.status, "completed", op.lastError);
  assert.equal(t.cargo(), 800);
  assert.equal(t.count(A, HANGAR), 100);
  assert.equal(t.count(B, HANGAR), 100);
});

test("fitted base and compatible variant cover exactly two slots", async () => {
  const t = trip({ modules: [GUN, GUN, LOW], amount: 0 });
  t.add(t.session.shipID, 27, 1, VARIANT);
  t.add(t.session.shipID, 28, 1, GUN);
  const op = await t.run();
  assert.deepEqual(t.trades, [[LOW, 1]]);
  assert.equal(op.status, "completed", op.lastError);
});

test("100 gun rounds alone satisfy a 100-round order in final fitting", async () => {
  const t = trip({ stage: "fit", amount: 100, modules: [GUN] });
  t.add(t.session.shipID, 27, 1, GUN);
  t.add(t.session.shipID, 27, 100);
  const op = await t.run();
  assert.equal(op.status, "completed", op.lastError);
  assert.equal(t.cargo(), 0);
  assert.equal(t.count(t.session.shipID, 27), 100);
});

test("a full hold leaves the ordinary cargo shortfall in the hangar", async () => {
  const t = trip();
  t.room[B] = 0;
  t.add(t.session.shipID, HOLD, 800);
  t.add(B, HANGAR, 100);
  const op = await t.run();
  assert.equal(op.status, "completed", op.lastError);
  assert.equal(t.cargo(), 800);
  assert.equal(t.count(B, HANGAR), 100);
  assert.match(JSON.stringify(op.history), /No room/);
});

test("local coverage reaches final fitting despite an occupied slot", async () => {
  const t = trip({ from: A, modules: [LOW], amount: 0 });
  t.add(t.session.shipID, 11, 1, OLD_LOW);
  t.add(A, HANGAR, 1, LOW);
  const op = await t.run();
  assert.equal(op.status, "completed", op.lastError);
  assert.deepEqual(t.departures, []);
  assert.deepEqual(t.trades, []);
  assert.equal(t.count(A, HANGAR, OLD_LOW), 1);
  assert.equal(t.count(t.session.shipID, 11, LOW), 1);
});

// NPC stations rediscover the new hull as reusable before purchasing the kit.
// At a structure there is no station row and the pilot is still in the old hull.
for (const market of [A, B]) {
  test(`a new hull receives its own 100 rounds at ${market}; the old hull retains its cargo`, async () => {
    const t = trip({ same: false, amount: 100, market });
    const old = t.session.shipID;
    t.add(old, HOLD, 100);
    const op = await t.run();
    assert.deepEqual(t.trades, [[HULL, 1], [AMMO, 100]]);
    assert.equal(op.status, "completed", op.lastError);
    assert.notEqual(t.session.shipID, old);
    assert.equal(t.count(old, HOLD), 100);
    assert.equal(t.cargo(), 100);
    assert.equal(op.reuseShipID === t.session.shipID, market === B);
  });
}

test("same hull converts to replenishment; transit unload is credited once", async () => {
  const t = trip({ replenishOnly: false, modulesInTransit: true, amount: 100 });
  t.add(t.session.shipID, HOLD, 60);
  const op = await t.run();
  assert.equal(op.replenishOnly, true);
  assert.equal(op.modulesInTransit, false);
  assert.deepEqual(t.trades, [[AMMO, 40]]);
  assert.equal(op.status, "completed", op.lastError);
  assert.equal(t.cargo(), 100);
});

test("a lost reserved hull blocks before any replacement purchase", async () => {
  const t = trip({ same: false, stage: "collect-hull", reuseShipID: 777, reuseStationID: B });
  const op = await t.run();
  assert.equal(op.status, "blocked");
  assert.match(op.lastError, /Reserved hull/);
  assert.deepEqual(t.trades, []);
});

test("reusing a second hull credits only its own supplies", async () => {
  const t = trip({ same: false, amount: 100 });
  const old = t.session.shipID;
  const target = t.add(B, HANGAR, 1, HULL);
  t.add(old, HOLD, 100);
  t.add(target, HOLD, 60);
  const op = await t.run();
  assert.equal(op.reuseShipID, target);
  assert.equal(t.session.shipID, target);
  assert.deepEqual(t.trades, [[AMMO, 40]]);
  assert.equal(op.status, "completed", op.lastError);
  assert.equal(t.count(old, HOLD), 100);
  assert.equal(t.cargo(), 100);
});

test("the old ship's 900 rounds cannot cancel departure for B after boarding at A", async () => {
  const t = trip({ from: A });
  t.add(t.character.shipID, HOLD, 900);
  t.session.shipID = 888;
  const op = await t.run();
  assert.deepEqual(t.departures, [0]);
  assert.equal(op.marketStationID, B);
  assert.deepEqual(t.trades, [[AMMO, 900]]);
  assert.equal(t.cargo(), 900);
  assert.equal(t.count(t.character.shipID, HOLD), 900);
  assert.equal(op.status, "completed", op.lastError);
});

test("buy uses the active session when the character record lags behind boarding", async () => {
  const t = trip({ stage: "buy", amount: 100 });
  t.add(t.character.shipID, HOLD, 100);
  t.session.shipID = 888;
  t.add(t.session.shipID, HOLD, 60);
  const op = await t.run();
  assert.deepEqual(t.trades, [[AMMO, 40]]);
  assert.equal(op.status, "completed", op.lastError);
  assert.equal(t.cargo(), 100);
});

test("a first-war stipend cannot raise an explicit zero cap during security resupply", async () => {
  const t = trip({ role: "security", maxSpend: 0, explicitMaxSpend: true, autonomous: true });
  let reservations = 0;
  Object.assign(t.deps.playerBotWarMobilizationRuntime, {
    getCombatUpgradeSupport: () => ({ supportID: 42, availableBudget: 60000000 }),
    reserveCombatUpgrade: () => {
      reservations++;
      return { success: true, supportID: 42, reservedAmount: 60000000 };
    },
  });
  const op = await t.run();
  assert.equal(reservations, 0);
  assert.equal(op.maxSpend, 0);
  assert.deepEqual(t.trades, []);
  assert.notEqual(op.status, "completed");
});

for (const stage of ["to-market", "board", "fit"]) {
  test(`a target conflict at ${stage} must leave local supplies untouched`, async () => {
    const from = stage === "to-market" ? A : B;
    const t = trip({ stage, from, targetShipID: 777 });
    t.add(from, HANGAR, 900);
    const op = await t.run();
    assert.equal(t.cargo(), 0);
    assert.equal(t.count(from, HANGAR), 900);
    assert.notEqual(op.status, "completed");
  });
}

for (const change of [{ targetShipID: 777 }, { pending: { action: "buy" } }]) {
  test(`${Object.keys(change)[0]} conflict prevents buying`, async () => {
    const t = trip(change);
    const op = await t.run();
    assert.deepEqual(t.trades, []);
    assert.notEqual(op.status, "completed");
    if (change.pending) assert.equal(op.status, "review");
  });
}

// Combat refills keep a return ticket to the site. A terminal failure must
// free the pilot at both gates without discarding the diagnostic record.
function combatTrip() {
  const t = trip({ fresh: true, amount: 0 });
  const bot = t.roster[0];
  t.deps.playerBotWarMobilizationRuntime.getCombatUpgradeSupport = () => null;
  const order = t.ops._testing.buildCombatReplenishmentOperation(
    { kind: "combat", mode: "security", characterID: bot.characterID, autonomous: true,
      siteID: 42, siteLabel: "Site A", operationID: "combat-original", spent: 7 },
    bot, { ...t.rung, moduleTypeIDs: [], fitCargoPlan: [], droneTypeIDs: [DRONE] }, B, 100);
  t.ops.saveOperation(order);
  return { t, bot, order };
}

for (const cause of ["bay", "unload", "price"]) {
  test(`blocked combat refill (${cause}) permits other work and retains upgrade cooldown`, async () => {
    const { t, bot } = combatTrip();
    const inv = t.deps.playerBotInventoryRuntime;
    if (cause === "bay") {
      inv.loadToDroneBay = () => ({ success: false, message: "no room" });
    } else if (cause === "unload") {
      t.add(t.session.shipID, HOLD, 1, DRONE);
      inv.unloadCargo = () => ({ success: false });
    } else {
      t.wallet = 100;
      t.ask = offer(B, 1, 101);
    }
    const op = await t.run();
    assert.equal(op.status, "blocked", op.lastError);
    assert.match(op.lastError, { bay: /no room/, unload: /replacement part/, price: /limit/ }[cause]);
    assert.equal(op.resumeCombat.siteID, 42);
    assert.equal(op.spent, cause === "bay" ? 1 : 0);
    assert.equal(t.trades.length, cause === "bay" ? 1 : 0);
    if (cause === "bay") assert.equal(t.count(B, HANGAR, DRONE), 1);
    if (cause === "unload") assert.equal(t.cargo(DRONE), 1);
    const retry = op.retryAfterAtMs;
    assert.ok(retry > t.now);
    for (const elapsed of [0, 180 * 60000]) {
      t.now = 1000000 + elapsed;
      assert.equal(t.ops.hasActiveOperation(bot.characterID), false);
      assert.equal(t.director.isBusy(bot.characterID), false);
      assert.equal(t.ops._testing.assertCanStart(bot), null);
      assert.equal(t.director._testing.upgradeCoolingDown(t.get(), t.now), elapsed === 0);
    }
    t.now = retry - 1;
    const next = t.ops.startRelocation(bot.characterName, A);
    assert.ok(next.success, next.message);
    assert.equal(t.get().kind, "relocate");
    assert.equal(t.get().deferredUpgrade.retryAfterAtMs, retry);
    assert.equal(t.get().deferredUpgrade.lastError, op.lastError);
  });
}

test("live, review, unresolved and capacity-paused combat refills remain protected", () => {
  for (const extra of [
    { status: "active" }, { status: "holding" }, { status: "review" },
    { pending: { action: "buy", outcomeUnknown: true } }, { pendingBuyOrder: 42 }, { loadSheddingPaused: true },
  ]) {
    const { t, bot, order } = combatTrip();
    t.ops.saveOperation({ ...order, status: "blocked", ...extra });
    assert.equal(t.director.isBusy(bot.characterID), true);
    assert.ok(t.ops._testing.assertCanStart(bot));
    assert.equal(t.ops.startRelocation(bot.characterName, A).success, false);
    assert.equal(t.get().resumeCombat.siteID, 42);
    assert.equal(t.trades.length, 0);
  }
});

test("a successful refill resumes the same site and counts the purchase once", async () => {
  const { t, bot } = combatTrip();
  for (let i = 0; i < 8 && t.get().kind === "upgrade"; i++) {
    await t.ops._testing.advanceUpgrade(t.get(), bot);
  }
  const op = t.get();
  assert.deepEqual([op.kind, op.status, op.stage, op.operationID, op.siteID, op.spent],
    ["combat", "active", "to-home", "combat-original", 42, 8]);
  assert.deepEqual(t.trades, [[DRONE, 1]]);
  assert.equal(t.director.isBusy(bot.characterID), true);
});

test("native bay capacity rejection releases only the failed combat refill", async () => {
  for (const [type, field, method, reason] of [
    [DRONE, "droneTypeIDs", "loadToDroneBay", "NotEnoughDroneBaySpace"],
    [FIGHTER, "fighterTypeIDs", "loadToFighterBay", "NotEnoughFighterBaySpace"],
  ]) {
    const { t, bot, order } = combatTrip();
    t.add(B, HANGAR, 1, type);
    t.ops.saveOperation({ ...order, droneTypeIDs: [], [field]: [type], stage: "fit" });
    const error = new Error("Wrapped remote exception");
    t.deps.playerBotInventoryRuntime[method] = () => { throw error; };
    t.deps.playerBotSpaceRuntime.describeError = e => e === error ? reason : "unknown";
    const out = await t.run();
    assert.equal(out.status, "blocked");
    assert.match(out.lastError, new RegExp(reason));
    assert.equal(t.count(B, HANGAR, type), 1);
    assert.equal(t.director.isBusy(bot.characterID), false);
    assert.equal(t.ops._testing.assertCanStart(bot), null);
    assert.deepEqual(t.trades, []);
  }
});

test("unrelated errors and noncombat refills retain the original exception path", async () => {
  for (const combat of [true, false]) {
    const { t, order } = combatTrip();
    t.add(B, HANGAR, 1, DRONE);
    t.ops.saveOperation({ ...order, stage: "fit", resumeCombat: combat ? order.resumeCombat : null });
    const error = new Error("Wrapped remote exception");
    t.deps.playerBotInventoryRuntime.loadToDroneBay = () => { throw error; };
    t.deps.playerBotSpaceRuntime.describeError = () => combat ? "unknown" : "NotEnoughDroneBaySpace";
    await assert.rejects(t.run(), e => e === error);
  }
});
