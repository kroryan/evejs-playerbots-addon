"use strict";

// Out of sight, the busiest systems stay live as far as the server's load
// allows; only a player's own area counts for the urgent lane and the brain.
// The brain runs one model for everything, so the GPU never swaps.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const BOTS = path.join(__dirname, "../integration/server/server/src/services/playerbots");
const { _testing: budget } = require(path.join(BOTS, "playerBotLiveBudgetRuntime.js"));

test("live budget: treats configured start as a true ceiling, backs off under load, recovers up to the cap, and 0 disables", () => {
  const limits = { start: 1500, maxP95: 600, maxHeap: 78, maxOnline: 5000 };
  assert.equal(budget.nextTarget(null, { p95: 0, heapPercent: 40 }, limits), 1500);
  assert.equal(budget.nextTarget(1500, { p95: 50, heapPercent: 40 }, limits), 1500);
  assert.equal(budget.nextTarget(1500, { p95: 900, heapPercent: 40 }, limits), 1050);
  assert.equal(budget.nextTarget(1500, { p95: 100, heapPercent: 85 }, limits), 1050);
  assert.equal(budget.nextTarget(1050, { p95: 50, heapPercent: 40 }, limits), 1218);
  assert.equal(budget.nextTarget(1450, { p95: 10, heapPercent: 10 }, limits), 1500);
  assert.equal(budget.nextTarget(1500, { p95: 300, heapPercent: 60 }, limits), 1500);
  assert.equal(budget.nextTarget(60, { p95: 5000, heapPercent: 99 }, limits), 50);
  assert.equal(budget.nextTarget(null, { p95: 10, heapPercent: 20 }, { ...limits, maxOnline: 400 }), 400);
  assert.equal(budget.nextTarget(100, { p95: 10, heapPercent: 20 }, { ...limits, start: 0 }), 0);
});

test("live budget: the busiest systems first until covered, and live systems stay put", () => {
  const counts = new Map([[1, 100], [2, 80], [3, 60], [4, 5]]);
  assert.deepEqual([...budget.chooseSystems(counts, 150).chosen], [1, 2]);
  // System 3 is already live: 60 * 1.25 = 75 still ranks below 80, above 5.
  assert.deepEqual([...budget.chooseSystems(counts, 150, new Set([3])).chosen].sort(), [1, 2]);
  assert.deepEqual([...budget.chooseSystems(new Map([[1, 100], [2, 70], [3, 60]]), 150, new Set([3])).chosen], [1, 3]);
  assert.equal(budget.chooseSystems(counts, 0).chosen.size, 0);
});

test("live budget: watched systems include it; the urgent lane, gangs and the brain use the player's area only", () => {
  const quiet = fs.readFileSync(path.join(BOTS, "playerBotQuietTravelRuntime.js"), "utf8");
  assert.match(quiet, /function playerSystems\(/);
  assert.match(quiet, /playerBotLiveBudgetRuntime"\)\.systems\(\)/);
  for (const file of ["playerBotAutonomyRuntime.js", "playerBotGangRuntime.js", "playerBotBrainBridge.js"]) {
    const text = fs.readFileSync(path.join(BOTS, file), "utf8");
    assert.doesNotMatch(text, /QuietTravelRuntime"\)\.watchedSystems\(\)/, file);
    assert.match(text, /QuietTravelRuntime"\)\.playerSystems\(\)/, file);
  }
});

test("scheduler: bot steps get a bigger share of each turn while no player is online", () => {
  const text = fs.readFileSync(path.join(__dirname, "../integration/server/server/src/services/scheduler/durableScheduler.js"), "utf8");
  assert.match(text, /function setIdleHandlerEntryBudgetMs\(ms\)/);
  assert.match(text, /module\.exports = \{ createDurableScheduler, setIdleHandlerEntryBudgetMs \}/);
  const space = fs.readFileSync(path.join(BOTS, "playerBotSpaceRuntime.js"), "utf8");
  assert.match(space, /setIdleHandlerEntryBudgetMs\(systems\.size \|\| !\(idleBudget > 0\) \? null : idleBudget\)/);
});

test("brain: one model for chat and decisions, the smaller until Test times them", () => {
  const text = fs.readFileSync(path.join(__dirname, "../addons/playerbots/brain/index.js"), "utf8");
  assert.match(text, /const chatModel = activeModel;/);
  assert.match(text, /model: activeModel\(\), prompt: promptText/);
  assert.match(text, /pickActive\(present\.length > 1 \? "the smaller model" : "the only model", smallest\)/);
  assert.match(text, /pickActive\("the fastest on Test connection", fastest\.model\)/);
});
