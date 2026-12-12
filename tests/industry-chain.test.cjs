"use strict";

// Corporation industry chains: job ordering, doctrine demand, gathering hauls.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const chain = require("../integration/server/server/src/services/playerbots/playerBotIndustryChainRuntime");
const gathering = require("../integration/server/server/src/services/playerbots/playerBotGatheringRuntime");

const writes = [];
chain._testing.setRepo({ ensureTable() {}, read: () => ({ success: false }), write: (...args) => writes.push(args) });

test("jobs are claimed only once the jobs making their inputs are done", () => {
  chain._testing.memory.plans = {};
  const plan = { corporationID: 98000001, jobs: [
    { id: 1, activity: "reaction", productTypeID: 200, blueprintTypeID: 1200, materials: [{ typeID: 16634 }], status: "queued" },
    { id: 2, activity: "invention", productTypeID: 1400, blueprintTypeID: 1300, materials: [{ typeID: 20410 }], status: "queued" },
    { id: 3, activity: "manufacturing", productTypeID: 400, blueprintTypeID: 1400, materials: [{ typeID: 200 }], status: "queued" },
  ] };
  assert.equal(chain._testing.claimJob(plan, 7).id, 1);
  assert.equal(chain._testing.claimJob(plan, 8).id, 2);
  assert.equal(chain._testing.claimJob(plan, 9), null, "the T2 build waits for its reaction and its invention");
  plan.jobs[0].status = "done";
  plan.jobs[1].status = "done";
  assert.equal(chain._testing.claimJob(plan, 9).id, 3);
  assert.ok(writes.length >= 3);
});

test("industry job times convert from file time", () => {
  const ms = Date.UTC(2026, 10, 28);
  const filetime = (BigInt(ms) + 11_644_473_600_000n) * 10_000n;
  assert.equal(chain._testing.filetimeToMs(filetime.toString()), ms);
  assert.equal(chain.speed() >= 1, true);
});

test("a gathering haul is value-balanced across what the plan needs", () => {
  const prices = { 1: 1_000, 2: 100_000, 3: 50_000_000 };
  const haul = gathering._testing.planHaul({ 1: 5_000, 2: 100, 3: 2 }, 30, (id) => prices[id], () => 0.5);
  const value = Object.entries(haul).reduce((sum, [id, units]) => sum + prices[id] * units, 0);
  assert.ok(value <= 10_000_000 + 1, `value ${value}`);
  assert.equal(haul["1"], 5_000);
  assert.equal(haul["2"], 50);
  assert.equal(haul["3"], undefined);
  assert.deepEqual(gathering._testing.planHaul({}, 30, () => 1), {});
});

test("gathering bases from the nearest suitable system with a station", () => {
  const { deps } = gathering._testing;
  const world = {
    getStationByID: (id) => ({ 60000001: { solarSystemID: 1 } })[id],
    getStructureByID: () => null,
    getSolarSystemByID: (id) => ({ 1: { security: 0.9 }, 2: { security: 0.3 }, 3: { security: 0.1 } })[id],
    getStationsForSystem: (id) => (id === 3 ? [{ stationID: 60000003 }] : id === 1 ? [{ stationID: 60000001 }] : []),
  };
  deps.worldData = () => world;
  deps.quiet = () => ({ _testing: { neighbours: (id) => ({ 1: [2], 2: [1, 3], 3: [2] })[id] || [] } });
  const site = gathering._testing.findSiteSystem(60000001, { maxJumps: 4, security: (sec) => sec < 0.45 });
  assert.deepEqual({ ...site }, { systemID: 3, stationID: 60000003 });
});

test("delivery failures keep the original job and never make it claimable for installation", () => {
  const { deps, serviceRunningJobs, claimJob } = chain._testing;
  const priorIndustry = deps.industry;
  const priorSpace = deps.space;
  const job = { id: 8, industryJobID: 99, status: "running" };
  const plan = { corporationID: 98000001, jobs: [job] };
  const operation = { runningJobs: [8] };
  const records = [];
  const kit = { record: (_operation, msg) => records.push(msg), save() {} };
  let attempts = 0;
  let nativeStatus = 3;
  deps.industry = () => ({
    getJobByID: () => ({ status: nativeStatus }),
    deliverIndustryJob() {
      attempts += 1;
      if (attempts === 1) throw Error("IndustryJobNotFound");
      nativeStatus = 101;
      return { success: true };
    },
  });
  deps.space = () => ({ getActorSession: () => ({}) });
  try {
    serviceRunningJobs(operation, {}, kit, plan);
    assert.equal(job.status, "running");
    assert.equal(job.industryJobID, 99);
    assert.match(job.error, /IndustryJobNotFound/);
    assert.deepEqual(operation.runningJobs, [8]);
    assert.equal(claimJob(plan, 7), null);
    serviceRunningJobs(operation, {}, kit, plan);
    assert.equal(attempts, 1);
    job.deliveryRetryAt = 1;
    serviceRunningJobs(operation, {}, kit, plan);
    assert.equal(attempts, 2);
    assert.equal(job.status, "done");
    assert.deepEqual(operation.runningJobs, []);
    assert.match(records[0], /Delivered job 99/);
  } finally {
    deps.industry = priorIndustry;
    deps.space = priorSpace;
  }
});

// Overview display data: one scanned stock map feeds targets and the queue
// view without saving anything back.
const overviewCorpID = 98000123;
function overviewFixture({ plan, queueEntries = [], items = [], scanThrows = false } = {}) {
  const deps = chain._testing.deps;
  const saved = { corporations: deps.corporations, bots: deps.bots, itemStore: deps.itemStore, registry: deps.registry };
  const rows = new Map([[`/_playerBotIndustryQueue_${overviewCorpID}`, { playerBotIndustryQueue: { entries: queueEntries, nextID: 99 } }]]);
  let scans = 0;
  chain._testing.reset();
  delete chain._testing.memory.replanSoon;
  chain._testing.setRepo({
    ensureTable() {},
    read: (table, key) => (rows.has(key) ? { success: true, data: rows.get(key) } : { success: false }),
    write: (table, key, value) => { rows.set(key, value); writes.push([table, key, value]); return { success: true }; },
  });
  deps.corporations = () => ({ getCorporationRecord: () => ({ isNPC: false, deleted: false, ceoID: 1 }) });
  deps.bots = () => ({ hasBotProfile: () => true, getPlanningRoster: () => [], listBots: () => [] });
  deps.registry = () => ({
    resolveItemByTypeID: (typeID) => ({ typeID: Number(typeID), name: `Type ${typeID}`, categoryID: 7 }),
    resolveItemByName: () => ({ success: false }),
  });
  deps.itemStore = () => ({
    listContainerItems: () => {
      scans += 1;
      if (scanThrows) throw new Error("stock scan unavailable");
      return items;
    },
  });
  chain._testing.memory.plans = plan ? { [overviewCorpID]: plan } : {};
  return {
    rows,
    scans: () => scans,
    restore() {
      Object.assign(deps, saved);
      chain._testing.reset();
      delete chain._testing.memory.replanSoon;
      chain._testing.setRepo({ ensureTable() {}, read: () => ({ success: false }), write: (...args) => writes.push(args) });
      chain._testing.memory.plans = {};
    },
  };
}

function overviewPlan(overrides = {}) {
  return {
    corporationID: overviewCorpID, hubStationID: 60000001, officeID: 777,
    plannedAt: "2026-12-12T00:00:00.000Z", targets: [], jobs: [], raw: {}, buy: {},
    history: [], sold: [], needs: [], shortlist: [], ...overrides,
  };
}

function stockItem(typeID, quantity, itemID) {
  return { itemID, ownerID: overviewCorpID, locationID: 777, flagID: 115, typeID, stacksize: quantity, quantity, singleton: false };
}

test("overview stock is a scanned zero only when the scan succeeds", () => {
  const targets = [
    { typeID: 111, units: 5, reason: "doctrine", jobs: 1 },
    { typeID: 222, units: 9, reason: "profit", jobs: 1 },
    { typeID: 333, units: 12, wanted: 12, queueID: 44, reason: "queue", jobs: 1 },
    { typeID: 444, units: 3, reason: "stock", jobs: 1 },
  ];
  const queueEntries = [{ id: 44, typeID: 333, name: "Type 333", quantity: 5, baseline: 7, status: "building" }];
  let fixture = overviewFixture({ plan: overviewPlan({ targets }), queueEntries, items: [] });
  try {
    const view = chain.overview(overviewCorpID);
    assert.equal(fixture.scans(), 1, "one stock scan feeds every target and queue entry");
    assert.deepEqual(view.targets.map((target) => [target.available, target.targetUnits]), [[0, 5], [0, null], [0, 12], [0, 3]]);
    assert.deepEqual(view.queue.map((entry) => [entry.inHangar, entry.built]), [[0, 0]]);
  } finally { fixture.restore(); }

  fixture = overviewFixture({ plan: overviewPlan({ targets }), queueEntries, scanThrows: true });
  try {
    const view = chain.overview(overviewCorpID);
    assert.equal(fixture.scans(), 1);
    assert.deepEqual(view.targets.map((target) => [target.available, target.targetUnits]), [[null, 5], [null, null], [null, 12], [null, 3]],
      "a failed scan is unknown, not zero");
    assert.deepEqual(view.queue.map((entry) => [entry.inHangar, entry.built]), [[null, null]]);
  } finally { fixture.restore(); }

  fixture = overviewFixture({ plan: overviewPlan({ targets, officeID: 0 }), queueEntries, items: [stockItem(333, 12, 1)] });
  try {
    const view = chain.overview(overviewCorpID);
    assert.equal(fixture.scans(), 0, "no plan office means no scan to trust");
    assert.deepEqual(view.targets.map((target) => target.available), [null, null, null, null]);
  } finally { fixture.restore(); }
});

test("overview counts every job and totals the truncated lists", () => {
  const jobs = Array.from({ length: 205 }, (_, index) => ({
    id: index + 1, status: index < 201 ? "queued" : index < 204 ? "running" : "done",
    activity: "manufacturing", productTypeID: 500, runs: 1, units: 3, target: 500, reason: "doctrine",
  }));
  const raw = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [1000 + index, index + 1]));
  const buy = Object.fromEntries(Array.from({ length: 62 }, (_, index) => [2000 + index, index + 1]));
  const fixture = overviewFixture({ plan: overviewPlan({ jobs, raw, buy }) });
  try {
    const writesBefore = writes.length;
    const view = chain.overview(overviewCorpID);
    assert.equal(view.jobs.length, 200, "the job list itself stays truncated");
    assert.deepEqual(view.counts, { queued: 201, running: 3, done: 1 }, "counts use all jobs, not the slice");
    assert.deepEqual(view.totals, { jobs: 205, raw: 65, buy: 62 });
    assert.equal(view.raw.length, 60);
    assert.equal(view.buy.length, 60);
    assert.equal(writes.length, writesBefore, "overview persists nothing");
  } finally { fixture.restore(); }
});

test("overview queue built counts only stock past the baseline and keeps done entries done", () => {
  const queueEntries = [
    { id: 1, typeID: 111, name: "Type 111", quantity: 10, baseline: 3, status: "queued" },
    { id: 2, typeID: 222, name: "Type 222", quantity: 4, baseline: 10, status: "building" },
    { id: 3, typeID: 333, name: "Type 333", quantity: 5, baseline: 2, status: "done" },
    { id: 4, typeID: 444, name: "Type 444", quantity: 6, baseline: 0, status: "queued" },
  ];
  const items = [stockItem(111, 8, 1), stockItem(222, 6, 2), stockItem(333, 3, 3), stockItem(444, 99, 4)];
  const plan = overviewPlan({ targets: [{ typeID: 111, units: 13, wanted: 13, queueID: 1, reason: "queue", jobs: 1 }] });
  const fixture = overviewFixture({ plan, queueEntries, items });
  try {
    const writesBefore = writes.length;
    const view = chain.overview(overviewCorpID);
    assert.equal(fixture.scans(), 1);
    assert.deepEqual(view.queue.map((entry) => [entry.inHangar, entry.built, entry.status]), [
      [8, 5, "queued"], [6, 0, "building"], [3, 5, "done"], [99, 6, "queued"],
    ]);
    assert.deepEqual(view.targets.map((target) => [target.available, target.targetUnits]), [[8, 13]],
      "a queue target's absolute level is baseline plus quantity");
    assert.equal(writes.length, writesBefore, "the queue view is not saved back");
    assert.deepEqual(queueEntries.map((entry) => [entry.status, entry.inHangar, entry.built]), [
      ["queued", undefined, undefined], ["building", undefined, undefined],
      ["done", undefined, undefined], ["queued", undefined, undefined],
    ], "stored queue entries are untouched");
  } finally { fixture.restore(); }
});
