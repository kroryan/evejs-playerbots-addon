"use strict";

// Industry priorities: the "Below target" chip exists on Stock targets
// (targetFilterApplies already handled "below"), the targets default order
// surfaces blocked items and then known deficits by lowest stock ratio, and
// plan.sold reads as Listed (listSellOrder successes) rather than Sold.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const VIEW = path.join(__dirname, "../addons/playerbots/dashboard/js/view-industry.js");
const view = fs.readFileSync(VIEW, "utf8");

async function loadMod() {
  return import("../addons/playerbots/dashboard/js/view-industry.js");
}

function sampleModels(mod) {
  return mod.industryViewModels({
    targets: [
      { typeID: 10, name: "AtTarget", available: 10, targetUnits: 10, jobs: 0, reason: "doctrine" },
      { typeID: 11, name: "HalfA", available: 5, targetUnits: 10, jobs: 0, reason: "doctrine" },
      { typeID: 12, name: "Blocked", available: 9, targetUnits: 10, jobs: 0, reason: "queue" },
      { typeID: 13, name: "Tenth", available: 1, targetUnits: 10, jobs: 0, reason: "doctrine" },
      { typeID: 14, name: "HalfB", available: 5, targetUnits: 10, jobs: 0, reason: "doctrine" },
      { typeID: 15, name: "Unknown", available: null, targetUnits: 10, jobs: 0, reason: "doctrine" },
    ],
    raw: [{ typeID: 34, name: "Tritanium", shortfall: 1 }],
    buy: [{ typeID: 35, name: "Pyerite", quantity: 99 }],
    queue: [
      { id: 21, typeID: 21, name: "QFirst", quantity: 10, built: 9, status: "queued" },
      { id: 22, typeID: 22, name: "QSecond", quantity: 10, built: 0, status: "queued" },
      { id: 31, typeID: 12, name: "Blocked", quantity: 10, built: 1, status: "waiting" },
    ],
    jobs: [],
  });
}

test("Stock targets expose a Below target filter; queue and raw do not", async () => {
  const mod = await loadMod();
  const models = sampleModels(mod);
  const chips = mod.filterList("targets");
  assert.deepEqual(chips.find(([id]) => id === "below"), ["below", "Below target"]);
  assert.ok(!mod.filterList("queue").some(([id]) => id === "below"), "queue has no below filter");
  assert.ok(!mod.filterList("raw").some(([id]) => id === "below"), "raw has no below filter");

  const byName = Object.fromEntries(models.targets.map((vm) => [vm.name, vm]));
  assert.equal(mod.targetFilterApplies(byName.Tenth, "below"), true, "a known deficit is below target");
  assert.equal(mod.targetFilterApplies(byName.AtTarget, "below"), false);
  assert.equal(mod.targetFilterApplies(byName.Unknown, "below"), false, "unknown stock is not below target");
});

test("targets default order: blocked first, then known deficits by lowest ratio, then the rest, stable", async () => {
  const mod = await loadMod();
  const models = sampleModels(mod);
  assert.equal(mod.isBlockedVm(models.targets.find((vm) => vm.name === "Blocked")), true);

  const expected = ["Blocked", "Tenth", "HalfA", "HalfB", "AtTarget", "Unknown"];
  assert.deepEqual(mod.sortViewModels(models.targets, "default").map((vm) => vm.name), expected);
  assert.deepEqual(mod.sortViewModels(models.targets, "default", "targets").map((vm) => vm.name), expected);

  // The input list and its order are left alone.
  assert.deepEqual(models.targets.map((vm) => vm.name), ["AtTarget", "HalfA", "Blocked", "Tenth", "HalfB", "Unknown"]);
});

test("queue default order keeps priority order, and raw is untouched", async () => {
  const mod = await loadMod();
  const models = sampleModels(mod);
  const queueOrder = ["QFirst", "QSecond", "Blocked"];
  assert.deepEqual(mod.sortViewModels(models.queue, "default").map((vm) => vm.name), queueOrder);
  assert.deepEqual(mod.sortViewModels(models.queue, "default", "queue").map((vm) => vm.name), queueOrder);
  assert.deepEqual(mod.sortViewModels(models.raw, "default").map((vm) => vm.name), ["Tritanium", "Pyerite"]);

  // Named sorts still behave as before on targets.
  assert.deepEqual(
    mod.sortViewModels(models.targets, "name").map((vm) => vm.name),
    ["AtTarget", "Blocked", "HalfA", "HalfB", "Tenth", "Unknown"],
  );
});

test("plan.sold reads as Listed, not Sold, while still reading the sold payload field", () => {
  assert.ok(view.includes('sectionPanel("sold", "list", "Listed"'), "section title is Listed");
  assert.ok(view.includes("} listed</span>"), "rows say listed");
  assert.ok(view.includes("Nothing listed yet."), "empty text says listed");
  assert.ok(view.includes("industry.sold"), "the payload field is unchanged");
  assert.ok(!view.includes('"Sold"'), "no Sold section title");
  assert.ok(!view.includes("Nothing sold yet."), "no sold empty text");
  assert.ok(!view.includes("} sold</span>"), "no sold row label");
});
