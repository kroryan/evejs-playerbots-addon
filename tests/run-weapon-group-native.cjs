"use strict";
// Exercise the native loader without starting the server or opening a database.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
// Run explicitly with EVEJS_ROOT set to a stock EveJS 261130.2 checkout.
// Uses real grouping, compatibility and Dogma code with an in-memory inventory.
const addon = path.resolve(__dirname, "..");
assert.ok(process.env.EVEJS_ROOT, "Set EVEJS_ROOT to the stock EveJS checkout");
function core(name) {
  return fs.readFileSync(path.join(process.env.EVEJS_ROOT, "server/src/services", name + ".js"), "utf8");
}
function evaluate(src, mocks) {
  const mod = { exports: {} };
  new Function("require", "module", "__dirname", src)(p => {
    if (p === "path") return path;
    return mocks[path.basename(p)] || {};
  }, mod, __dirname);
  return mod.exports;
}
const botJS = fs.readFileSync(path.join(addon, "integration/server/server/src/services/playerbots/playerBotCombatRangeRuntime.js"), "utf8");
const groupJS = core("moduleGrouping/moduleGroupingRuntime");
const serviceJS = core("dogma/dogmaService");
const operationJS = core("dogma/dogmaService/moduleOperation");
const policy = evaluate(core("fitting/chargeCompatibilityPolicy"), {});
const helperJS = core("_shared/serviceHelpers");
const extractList = new Function("return " + helperJS.match(/^function extractList\(value\) \{[\s\S]*?^\}/m)[0])();
const resolveJS = serviceJS.match(/^  resolveGroupedReloadLevel\([^\n]+\) \{[\s\S]*?^  \}/m)[0];
const gun = { typeID: 3098, capacity: 0.5 };
const ammo = { typeID: 215, volume: 0.0025 };
const pilot = { pilot: 11, ship: 12, slots: [[27, 3098], [28, 3098]] };
const cap = policy.calculateChargeCapacity({ moduleCapacity: gun.capacity, chargeVolume: ammo.volume }).maximumQuantity;
assert.equal(cap, 200);
function fixture(stacks, { banks = {}, space = false, held = 0, denied = 0, shortFirst = false } = {}) {
  const bot = { characterID: pilot.pilot };
  const ship = pilot.ship;
  const items = new Map();
  let serial = 1;
  function put(typeID, flagID, stacksize) {
    const item = { itemID: serial++, ownerID: pilot.pilot, locationID: ship, typeID, stacksize, flagID };
    items.set(item.itemID, item);
    return item;
  }
  const guns = pilot.slots.filter(([, type]) => type === 3098).map(([flag, type]) => put(type, flag, 1));
  if (held) put(215, 28, held);
  if (shortFirst) put(222, 5, 10);
  stacks.forEach(n => put(215, 5, n));
  const calls = [], queued = [], errors = [], accounting = [];
  const success = { success: true, data: { changes: [] } };
  function take(id, n) {
    const item = items.get(id);
    assert.ok(n > 0 && n <= item.stacksize);
    item.stacksize -= n;
    if (!item.stacksize) items.delete(id);
  }
  const store = {
    ITEM_FLAGS: { CARGO_HOLD: 5 },
    findItemById: id => items.get(id),
    listContainerItems: (owner, location, flag) => [...items.values()].filter(i =>
      i.ownerID === owner && i.locationID === location && i.flagID === flag),
    listCharacterItems: (id, query) => store.listContainerItems(id, query.locationID, query.flagID),
    moveItemToLocation(id, loc, flag, n) {
      assert.equal(loc, ship);
      if (flag === denied) return { success: false, errorMsg: "fixture refusal" };
      const source = items.get(id);
      if (source.stacksize === n) source.flagID = flag;
      else { take(id, n); put(source.typeID, flag, n); }
      return success;
    },
    mergeItemStacks(id, to, n) {
      assert.notEqual(id, to);
      const target = items.get(to);
      assert.equal(target.typeID, items.get(id).typeID);
      take(id, n);
      target.stacksize += n;
      return success;
    },
  };
  const fitting = {
    getFittedModuleItems: () => guns,
    getLoadedChargeByFlag: (owner, location, flag) =>
      store.listContainerItems(owner, location, flag).find(i => i.typeID === 215),
    typeHasEffectName: (_, effect) => effect === "turretFitted",
    isChargeCompatibleWithModule: (id, charge) => id === 3098 && [215, 222].includes(charge),
    isShipFittingFlag: flag => flag >= 11 && flag <= 34,
    getModuleChargeCapacity: () => cap,
    getAttributeIDByNames: () => null,
    getTypeAttributeValue: () => null,
  };
  const group = evaluate(groupJS, { moduleGroupingState: { getShipWeaponBanks: () => banks } });
  const operation = evaluate(operationJS, {
    moduleGroupingRuntime: group, liveFittingState: fitting, itemStore: store,
    serviceHelpers: { extractList }, machoErrors: { throwWrappedUserError: name => { throw Error(name); } },
    structureLocation: { isDockedSession: () => !space }, logger: { info() {}, warn() {} },
  });
  const reloadLevel = new Function("getLoadedChargeByFlag", "getModuleChargeCapacity",
    "return ({" + resolveJS + "}).resolveGroupedReloadLevel")(fitting.getLoadedChargeByFlag, fitting.getModuleChargeCapacity);
  class Dogma {
    constructor() {
      Object.assign(this, operation, {
        resolveGroupedReloadLevel: reloadLevel,
        Handle_LoadAmmo(args, session) {
          calls.push(args);
          try { return operation.Handle_LoadAmmo.call(this, args, session); }
          catch (error) { errors.push(error.message); throw error; }
        },
        _resolveAmmoCallShipID: args => args[0], _resolveAmmoLocationID: id => id,
        _getCharID: () => pilot.pilot, _getDogmaInventoryOwnerID: () => pilot.pilot,
        _assertAmmoPlaceInReach() {}, _captureChargeStateSnapshot() {}, _captureChargeItemSnapshot() {},
        _getModuleReloadTimeMs: () => 5000,
        _queuePendingModuleReload: (_, mod, req) => queued.push([mod.flagID, req.targetQuantity, req.sourceItemIDs]),
        _notifyChargeBeingLoadedToModule() {}, _syncInventoryChanges() {}, _notifyChargeQuantityTransition() {},
        _notifyWeaponModuleAttributeTransition() {}, _refreshScannerProbeLauncherClientState() {}, _refreshDockedFittingState() {},
      });
    }
  }
  const runtime = evaluate(botJS, {
    liveFittingState: fitting, itemStore: store, dogmaService: Dogma,
    fittingRuntime: { getShipFittingSnapshot: () => ({}) },
    itemTypeRegistry: { resolveItemByTypeID: id => id === 3098 ? gun : ammo },
    weaponDogma: { isMissileWeaponFamily: () => false, buildWeaponModuleSnapshot: ({ chargeItem }) =>
      ({ optimalRange: chargeItem.typeID === 215 ? 20000 : 1000, chargeTypeID: chargeItem.typeID }) },
    playerBotWarEconomyRuntime: { recordAmmo: (...args) => accounting.push(args) },
  });
  const reload = () => runtime.loadEmptyWeapons(bot, space ? { _space: {} } : {}, ship);
  const sum = flag => store.listContainerItems(bot.characterID, ship, flag)
    .reduce((n, item) => n + (item.typeID === 215 ? item.stacksize : 0), 0);
  const swap = () => runtime.pickAmmo(bot, { session: {}, entity: { itemID: ship } }, 15000);
  return { runtime, reload, swap, rounds: () => [sum(27), sum(28), sum(5)], calls, queued, errors, accounting };
}
function check(f, expected, requests = 2, error = []) {
  const count = f.reload();
  const actual = f.rounds();
  assert.deepEqual(f.errors, error);
  assert.deepEqual(actual, expected);
  assert.equal(count, requests);
  assert.equal(f.runtime._testing.loads.size, requests);
  assert.equal(f.accounting.length, requests);
  assert.equal(f.calls.length, 1);
}
test("100 rounds fill two empty guns equally", () => check(fixture([100]), [50, 50, 0]));
for (const [quantity, expected] of [
  [2, [1, 1, 0]], [101, [50, 50, 1]], [200, [100, 100, 0]],
  [300, [150, 150, 0]], [400, [200, 200, 0]], [487, [200, 200, 87]],
]) test("native shared level for " + quantity, () => check(fixture([quantity]), expected));
test("one round stays in cargo when a two-gun request is refused", () => {
  check(fixture([1]), [0, 0, 1], 0, ["CannotLoadNotEnoughCharges"]);
});
test("a short-range cargo preview cannot bypass native refusal through pickAmmo", () => {
  const f = fixture([1], { shortFirst: true });
  const count = f.swap();
  assert.deepEqual(f.errors, ["CannotLoadNotEnoughCharges"]);
  assert.deepEqual(f.rounds(), [0, 0, 1]);
  assert.equal(count, 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.accounting.length, 0);
  assert.equal(f.runtime._testing.loads.size, 0);
});
test("multiple stacks are named and merged even across the split point", () => check(fixture([1, 8, 50, 42]), [50, 50, 1]));
test("a full bank deduplicates both target IDs", () => check(fixture([100], { banks: { 1: [2] } }), [50, 50, 0]));
test("a mixed bank cannot touch a loaded sibling", () => {
  const f = fixture([100], { banks: { 1: [2] }, held: 20 });
  assert.equal(f.reload(), 0);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.rounds(), [0, 20, 100]);
});
test("independent second gun is never topped up or switched", () => check(fixture([100], { held: 20 }), [100, 20, 0], 1));
test("delayed reload uses native targets and suppresses duplicate calls", () => {
  const f = fixture([80, 20], { space: true });
  check(f, [0, 0, 100]);
  assert.deepEqual(f.queued, [[27, 50, [3, 4]], [28, 50, [3, 4]]]);
  assert.equal(f.reload(), 0);
  assert.equal(f.calls.length, 1);
});
test("a denied move is observed independently without reloading the successful weapon", () => {
  const f = fixture([100], { denied: 27 });
  check(f, [0, 50, 50]);
  f.runtime._testing.loads.get(1).at -= 13000;
  assert.equal(f.reload(), 0);
  assert.deepEqual([...f.runtime._testing.badCharges.keys()], ["1:215"]);
  assert.equal(f.calls.length, 1);
});
