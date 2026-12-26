"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(path.resolve(__dirname, ".."),
  "integration/server/server/src/services/playerbots/playerBotCombatRangeRuntime.js"), "utf8");

function rig({ types = [3098, 3098], bank = [], loaded = {}, fail = false, ammo = [215, 222, 215] } = {}) {
  const modules = types.map((typeID, index) => ({ typeID, itemID: 101 + index, flagID: 27 + index }));
  const calls = [], usage = [];
  const stacks = ammo.map((typeID, i) => ({ typeID, itemID: 500 + i }));
  const bot = { characterID: 11 };
  const session = {};
  const shipID = 12;
  let snapshots = 0;
  const providers = {
    "../dogma/dogmaService": class {
      _expandGroupedModuleIDs(_shipID, ids) {
        return [...new Set(ids.flatMap(id => bank.includes(id) ? bank : [id]))];
      }
      Handle_LoadAmmo(args, owner) {
        assert.equal(owner, session);
        calls.push(args);
        if (fail) throw Error("load refused");
      }
    },
    "../inventory/itemStore": { ITEM_FLAGS: { CARGO_HOLD: 5 }, listCharacterItems: () => stacks },
    "../inventory/itemTypeRegistry": { resolveItemByTypeID: () => ({ capacity: 0.5, volume: 0.0025 }) },
    "../fitting/liveFittingState": {
      typeHasEffectName: (id, name) => name === (id === 900 ? "launcherFitted" : "turretFitted"),
      getFittedModuleItems: () => modules,
      getLoadedChargeByFlag: (_, __, flagID) => loaded[flagID],
      getTypeAttributeValue: () => null,
      getAttributeIDByNames: () => null,
      isChargeCompatibleWithModule: () => true,
    },
    "../../_secondary/fitting/fittingRuntime": { getShipFittingSnapshot: () => { snapshots++; return {}; } },
    "../../space/combat/weaponDogma": {
      isMissileWeaponFamily: () => false,
      buildWeaponModuleSnapshot: ({ chargeItem }) => ({
        family: "turret", chargeTypeID: chargeItem.typeID,
        optimalRange: chargeItem.typeID === 215 ? 20000 : 1000, durationMs: 1000, rawShotDamage: { kinetic: 20 },
      }),
    },
    "./playerBotWarEconomyRuntime": { recordAmmo: (...args) => usage.push(args) },
  };
  const mod = { exports: {} };
  new Function("require", "module", source)(id => {
    assert.ok(Object.hasOwn(providers, id), id);
    return providers[id];
  }, mod);
  const api = mod.exports;
  const state = api._testing;
  state.profiles.set("11:12", { at: 0 });
  return { state, calls, usage, loaded, snapshots: () => snapshots,
    reload: () => api.loadEmptyWeapons(bot, session, shipID),
    swap: () => api.pickAmmo(bot, { session, entity: { itemID: shipID } }, 15000) };
}

test("two empty guns share one request with every matching stack, tracked and estimated per weapon", () => {
  const f = rig();
  assert.equal(f.reload(), 2);
  assert.deepEqual(f.calls, [[12, [101, 102], [500, 502], 12]]);
  assert.deepEqual(f.usage, [[11, 215, 200], [11, 215, 200]]);
  assert.deepEqual([...f.state.loads.keys()], [101, 102]);
  assert.equal(f.state.profiles.size, 0);
  assert.equal(f.reload(), 0);
  assert.equal(f.calls.length, 1);
});

test("single weapon and partially loaded independent weapons keep the one-stack request", () => {
  for (const setup of [{ types: [3098] }, { loaded: { 28: { typeID: 222 } } }]) {
    const f = rig(setup);
    assert.equal(f.reload(), 1);
    assert.deepEqual(f.calls, [[12, [101], [500], 12]]);
    assert.equal(f.usage.length, 1);
  }
});

test("different weapons, including launchers, never share a reload even with one ammo type", () => {
  const f = rig({ types: [3098, 900, 3098] });
  assert.equal(f.reload(), 3);
  assert.deepEqual(f.calls, [[12, [101, 103], [500, 502], 12], [12, [102], [500], 12]]);
});

test("rejected ammunition is per module and never gets applied to a sibling", () => {
  for (const id of [101, 102]) {
    const f = rig();
    f.state.badCharges.set(`${id}:215`, Date.now() + 10000);
    assert.equal(f.reload(), 2);
    assert.equal(f.state.loads.get(id).chargeTypeID, 222);
    assert.equal(f.state.loads.get(203 - id).chargeTypeID, 215);
  }
});

test("load refusal has no pending jobs, accounting or profile invalidation", () => {
  const f = rig({ fail: true });
  assert.equal(f.reload(), 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.state.loads.size, 0);
  assert.equal(f.state.profiles.size, 1);
  assert.equal(f.usage.length, 0);
});

test("an empty weapon's short-range preview cannot trigger a swap after a rejected group load", () => {
  const f = rig({ ammo: [222, 215], fail: true });
  assert.equal(f.swap(), 0);
  assert.deepEqual(f.calls, [[12, [101, 102], [501], 12]]);
});

test("silent failure expires per module while a sibling that landed clears its own pending entry", () => {
  const f = rig();
  assert.equal(f.reload(), 2);
  f.loaded[27] = { typeID: 215 };
  f.state.loads.get(102).at -= 13000;
  assert.equal(f.reload(), 1);
  assert.deepEqual([...f.state.badCharges.keys()], ["102:215"]);
  assert.deepEqual([...f.state.loads.keys()], [102]);
  assert.deepEqual(f.calls.at(-1), [12, [102], [501], 12]);
});

test("a partially pending or loaded bank cannot pull its sibling into the call", () => {
  for (const pending of [true, false]) {
    const f = rig({ types: [3098, 3098, 3098], bank: [101, 102] });
    if (pending) f.state.loads.set(102, { characterID: 11, shipID: 12, flagID: 28, chargeTypeID: 215, at: Date.now() });
    else f.loaded[28] = { typeID: 222 };
    assert.equal(f.reload(), 1);
    assert.deepEqual(f.calls, [[12, [103], [500], 12]]);
  }
});

test("unreadable charge state keeps a bank untouched without blocking independent guns", () => {
  const f = rig({ types: [3098, 3098, 3098], bank: [101, 102],
    loaded: { get 28() { throw Error("unavailable"); } } });
  assert.equal(f.reload(), 1);
  assert.deepEqual(f.calls, [[12, [103], [500], 12]]);
});

test("already loaded turrets still swap individually and keep their throttle", () => {
  const f = rig({ loaded: { 27: { typeID: 222 }, 28: { typeID: 222 } } });
  assert.equal(f.swap(), 2);
  assert.deepEqual(f.calls, [[12, [101], [500], 12], [12, [102], [500], 12]]);
  assert.equal(f.swap(), 0);
  assert.equal(f.calls.length, 2);
});

test("a swap may not expand into an empty or pending bank member", () => {
  for (const pending of [false, true]) {
    const loaded = { 27: { typeID: 222 } };
    if (pending) loaded[28] = { typeID: 222 };
    const f = rig({ loaded, bank: [101, 102] });
    if (pending) f.state.loads.set(102, { characterID: 11, shipID: 12, flagID: 28, chargeTypeID: 215, at: Date.now() });
    assert.equal(f.swap(), 0);
    assert.deepEqual(f.calls, []);
    assert.equal(f.usage.length, 0);
    assert.equal(f.state.lastSwap.size, 0);
  }
});

test("an entirely loaded bank and a single loaded gun still accept a range swap", () => {
  for (const types of [[3098], [3098, 3098]]) {
    const f = rig({ types, bank: types.length === 2 ? [101, 102] : [], loaded: { 27: { typeID: 222 }, 28: { typeID: 222 } } });
    assert.ok(f.swap() > 0);
    assert.deepEqual(f.calls[0], [12, [101], [500], 12]);
    assert.equal(f.swap(), 0);
  }
});

test("loaded or pending guns skip fitting snapshots, multiple empty guns share one", () => {
  const full = rig({ loaded: { 27: { typeID: 215 }, 28: { typeID: 215 } } });
  assert.equal(full.reload(), 0);
  assert.equal(full.snapshots(), 0);
  const empty = rig();
  assert.equal(empty.reload(), 2);
  assert.equal(empty.snapshots(), 1);
  assert.equal(empty.reload(), 0);
  assert.equal(empty.snapshots(), 1);
});
