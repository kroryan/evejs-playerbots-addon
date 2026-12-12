"use strict";

// Running on the Industry page must mean a matching factory job whose own
// status is "running" in industry.jobs. A target row's `jobs` is the whole
// planned graph for that target (queued, done and component nodes), so a
// row.jobs of 24 showed "Running 24" while only a handful of jobs were
// actually running. These tests use a real running/queued/done jobs array
// mirroring the server overview payload, and keep planned counts separate.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const VIEW = path.join(__dirname, "../addons/playerbots/dashboard/js/view-industry.js");
const view = fs.readFileSync(VIEW, "utf8");
const loadView = () => import("../addons/playerbots/dashboard/js/view-industry.js");

// One overview-shaped factory job. `target` is the final target type it
// serves and `reason` the plan reason it came from, as the server sends.
function makeJob({ id, typeID, productTypeID, status, target, reason }) {
  const product = typeID ?? productTypeID;
  const served = target ?? product;
  const job = {
    id, status, activity: "manufacturing", name: `Type ${product}`,
    runs: 1, units: 1, target: served, targetName: `Type ${served}`, reason: reason || "",
  };
  if (typeID !== undefined) job.typeID = typeID;
  if (productTypeID !== undefined) job.productTypeID = productTypeID;
  return job;
}

// The actual jobs array: running, queued, claimed and done jobs, including
// jobs serving other targets/reasons and one older-style productTypeID job.
const JOBS = [
  makeJob({ id: 1, typeID: 1001, status: "running", reason: "doctrine" }),
  makeJob({ id: 2, typeID: 1001, status: "queued", reason: "doctrine" }),
  makeJob({ id: 3, typeID: 1001, status: "done", reason: "doctrine" }),
  makeJob({ id: 4, typeID: 1002, status: "queued", reason: "doctrine" }),
  makeJob({ id: 5, typeID: 1002, status: "done", reason: "doctrine" }),
  makeJob({ id: 6, typeID: 1003, status: "done", reason: "doctrine" }),
  makeJob({ id: 7, typeID: 1005, status: "running", reason: "doctrine" }),
  makeJob({ id: 8, typeID: 1005, status: "queued", reason: "queue" }),
  // Running, but serving a different final target: unrelated to every 1005 target.
  makeJob({ id: 9, typeID: 1005, status: "running", target: 9999, reason: "doctrine" }),
  // Running for 1005, but from a different plan reason.
  makeJob({ id: 10, typeID: 1005, status: "running", reason: "profit" }),
  // Older payload shape: productTypeID instead of typeID.
  makeJob({ id: 11, productTypeID: 1006, status: "running", reason: "queue" }),
  makeJob({ id: 12, typeID: 1008, status: "queued", reason: "doctrine" }),
  makeJob({ id: 13, typeID: 2001, status: "queued", target: 1001, reason: "doctrine" }),
  makeJob({ id: 14, typeID: 2003, status: "running", target: 1001, reason: "doctrine" }),
  makeJob({ id: 15, typeID: 2002, status: "done", target: 1001, reason: "doctrine" }),
  makeJob({ id: 16, typeID: 1007, status: "done", reason: "queue" }),
  makeJob({ id: 17, typeID: 1007, status: "queued", reason: "queue" }),
];

function countsOf(jobs) {
  const counts = {};
  for (const job of jobs) counts[job.status] = (counts[job.status] || 0) + 1;
  return counts;
}

function industryFixture({ jobs = JOBS, totals, counts } = {}) {
  return {
    enabled: true,
    targets: [
      { typeID: 1001, name: "Running target", available: 1, targetUnits: 5, jobs: 24, reason: "doctrine" },
      { typeID: 1002, name: "Queued only", available: 1, targetUnits: 5, jobs: 24, reason: "doctrine" },
      { typeID: 1003, name: "Done only", available: 0, targetUnits: 4, jobs: 24, reason: "doctrine" },
      { typeID: 1004, name: "Shortfall no jobs", available: 0, targetUnits: 3, jobs: 24, reason: "doctrine" },
      { typeID: 1009, name: "Shortfall nothing planned", available: 0, targetUnits: 2, jobs: 0, reason: "doctrine" },
      { typeID: 1005, name: "Duplicate", available: 0, targetUnits: 2, jobs: 7, reason: "queue", queueID: 41 },
      { typeID: 1005, name: "Duplicate", available: 0, targetUnits: 3, jobs: 7, reason: "queue", queueID: 42 },
      { typeID: 1005, name: "Duplicate", available: 1, targetUnits: 4, jobs: 9, reason: "doctrine" },
      { typeID: 1006, name: "Queued entry running job", available: 0, targetUnits: 1, jobs: 3, reason: "queue", queueID: 43 },
      { typeID: 1008, name: "Truncation probe", available: 1, targetUnits: 5, jobs: 24, reason: "doctrine" },
    ],
    raw: [
      { typeID: 2001, name: "Raw queued", shortfall: 100 },
      { typeID: 2003, name: "Raw being made", shortfall: 10 },
    ],
    buy: [{ typeID: 2002, name: "Buy done job", quantity: 50 }],
    queue: [
      { id: 41, typeID: 1005, name: "Duplicate", quantity: 2, built: 0, status: "building" },
      { id: 42, typeID: 1005, name: "Duplicate", quantity: 3, built: 0, status: "waiting" },
      { id: 43, typeID: 1006, name: "Queued entry running job", quantity: 1, built: 0, status: "building" },
      { id: 44, typeID: 1007, name: "Finished", quantity: 1, built: 1, status: "done" },
    ],
    jobs,
    totals: totals ?? { jobs: jobs.length, raw: 2, buy: 1 },
    counts: counts ?? countsOf(jobs),
  };
}

const targetOf = (models, typeID, reason) =>
  models.targets.find((vm) => vm.typeID === typeID && (reason === undefined || vm.reason === reason));

test("row.jobs is only the planned graph size; running comes from status running in industry.jobs", async () => {
  const mod = await loadView();
  const industry = industryFixture();
  assert.equal(industry.counts.running, 6, "fixture array really has six running jobs (incl. unrelated/other-target ones)");
  const models = mod.industryViewModels(industry);

  const runningTarget = targetOf(models, 1001);
  assert.equal(runningTarget.runningJobs, 1);
  assert.equal(runningTarget.queuedJobs, 1);
  assert.equal(runningTarget.doneJobs, 1);
  assert.equal(runningTarget.plannedJobs, 24, "the server graph size stays a separate planned count");
  assert.equal(runningTarget.jobs, 24, "legacy jobs mirrors plannedJobs, not running evidence");
  assert.equal(runningTarget.statusKey, "production");
  assert.equal(runningTarget.statusLabel, "In production");
  assert.equal(mod.isRunningVm(runningTarget), true);

  const queuedOnly = targetOf(models, 1002);
  assert.equal(queuedOnly.runningJobs, 0, "queued and done jobs are not running, whatever row.jobs says");
  assert.equal(queuedOnly.queuedJobs, 1);
  assert.equal(queuedOnly.plannedJobs, 24);
  assert.equal(queuedOnly.statusKey, "queued");
  assert.equal(queuedOnly.statusLabel, "Queued — not started");
  assert.equal(mod.isRunningVm(queuedOnly), false);
  assert.equal(mod.targetFilterApplies(queuedOnly, "running"), false);

  const doneOnly = targetOf(models, 1003);
  assert.equal(doneOnly.runningJobs, 0);
  assert.equal(doneOnly.doneJobs, 1);
  assert.equal(doneOnly.statusKey, "planned");
  assert.equal(doneOnly.statusLabel, "Planned");
  assert.equal(mod.isRunningVm(doneOnly), false);

  // The Running chip counts proven targets — not 24-job graphs.
  const runningTargets = models.targets.filter((vm) => mod.targetFilterApplies(vm, "running"));
  assert.deepEqual(runningTargets.map((vm) => vm.typeID).sort((a, b) => a - b), [1001, 1005, 1006]);
});

test("a shortage alone is not blocked, and unstarted work is queued/planned", async () => {
  const mod = await loadView();
  const models = mod.industryViewModels(industryFixture());

  const shortfallPlanned = targetOf(models, 1004);
  assert.ok(shortfallPlanned.shortfall > 0);
  assert.equal(mod.isBlockedVm(shortfallPlanned), false, "below target with a 24-node plan is planned, not blocked");
  assert.equal(shortfallPlanned.statusLabel, "Planned");

  const shortfallNothing = targetOf(models, 1009);
  assert.equal(shortfallNothing.statusKey, "below");
  assert.equal(mod.isBlockedVm(shortfallNothing), false, "a bare shortage proves nothing is stuck");

  const queuedOnly = targetOf(models, 1002);
  assert.equal(mod.isBlockedVm(queuedOnly), false);

  // Blocked only where the payload proves waiting on purchases.
  const waitingTarget = models.targets.find((vm) => vm.queueID === 42);
  assert.equal(mod.isBlockedVm(waitingTarget), true);
  assert.equal(mod.targetFilterApplies(waitingTarget, "blocked"), true);
  assert.equal(mod.targetFilterApplies(shortfallNothing, "blocked"), false);
  assert.equal(mod.isBlockedVm({ kind: "target", shortfall: 9, runningJobs: 0, plannedJobs: 24, queueEntry: null }), false);
  assert.equal(mod.isBlockedVm({ kind: "target", shortfall: 9, queueEntry: { status: "waiting" } }), true);
});

test("queue building is the queue's own state, separate from proven factory running", async () => {
  const mod = await loadView();
  const models = mod.industryViewModels(industryFixture());
  const byId = (id) => models.queue.find((vm) => vm.entryID === id);

  const buildingNotRunning = byId(41);
  assert.equal(buildingNotRunning.statusKey, "building");
  assert.equal(buildingNotRunning.runningJobs, 0);
  assert.equal(buildingNotRunning.queuedJobs, 1);
  assert.equal(mod.isRunningVm(buildingNotRunning), false, "building alone is not factory running");
  assert.equal(mod.queueFilterApplies(buildingNotRunning, "running"), false);
  assert.equal(mod.queueFilterApplies(buildingNotRunning, "building"), true);

  const buildingAndRunning = byId(43);
  assert.equal(buildingAndRunning.runningJobs, 1, "productTypeID jobs match too");
  assert.equal(mod.isRunningVm(buildingAndRunning), true);
  assert.equal(mod.queueFilterApplies(buildingAndRunning, "running"), true);
  assert.equal(mod.queueFilterApplies(buildingAndRunning, "building"), true);

  const waiting = byId(42);
  assert.equal(mod.isBlockedVm(waiting), true);
  assert.equal(mod.isRunningVm(waiting), false);

  const done = byId(44);
  assert.equal(mod.isRunningVm(done), false);
  assert.equal(mod.queueFilterApplies(done, "done"), true);
  assert.equal(mod.queueFilterApplies(done, "running"), false);

  // Hand-built rows without a proven running count are never running.
  assert.equal(mod.isRunningVm({ kind: "queue", statusKey: "building", jobs: 9 }), false);
  assert.equal(mod.isRunningVm({ kind: "queue", statusKey: "claimed", jobs: 9 }), false);
  assert.equal(mod.isRunningVm({ kind: "target", jobs: 24 }), false);
});

test("raw and buy shortages do not show running unless a matching job is running", async () => {
  const mod = await loadView();
  const models = mod.industryViewModels(industryFixture());
  const rawQueued = models.raw.find((vm) => vm.typeID === 2001);
  const rawRunning = models.raw.find((vm) => vm.typeID === 2003);
  const buyDone = models.raw.find((vm) => vm.typeID === 2002);

  assert.equal(rawQueued.runningJobs, 0);
  assert.equal(rawQueued.statusLabel, "Needed");
  assert.equal(mod.isRunningVm(rawQueued), false);
  assert.equal(mod.isBlockedVm(rawQueued), false);

  assert.equal(buyDone.runningJobs, 0);
  assert.equal(buyDone.statusLabel, "To buy");
  assert.equal(mod.isRunningVm(buyDone), false);
  assert.equal(mod.isBlockedVm(buyDone), false, "a buy shortage alone is not blocked");

  // Proven: a running job making this type exists in the array. The tile
  // still reads as a shortfall; only isRunningVm reports the proven job.
  assert.equal(rawRunning.runningJobs, 1);
  assert.equal(rawRunning.statusLabel, "Needed");
  assert.equal(mod.isRunningVm(rawRunning), true);
  assert.equal(mod.isBlockedVm(rawRunning), false);
});

test("duplicate targets of one type stay distinct by reason and queue ID, in keys and links", async () => {
  const mod = await loadView();
  const models = mod.industryViewModels(industryFixture());

  const keys = models.targets.map((vm) => vm.key);
  assert.equal(new Set(keys).size, keys.length, "every target key is unique");

  const dupes = models.targets.filter((vm) => vm.typeID === 1005);
  assert.equal(dupes.length, 3);
  assert.equal(new Set(dupes.map((vm) => vm.key)).size, 3);
  const queue41 = dupes.find((vm) => vm.queueID === 41);
  const queue42 = dupes.find((vm) => vm.queueID === 42);
  const doctrine = dupes.find((vm) => vm.reason === "doctrine");
  assert.ok(queue41.key.includes("queue") && queue41.key.includes("41"), queue41.key);
  assert.ok(queue42.key.includes("queue") && queue42.key.includes("42"), queue42.key);
  assert.ok(doctrine.key.includes("doctrine"), doctrine.key);
  assert.equal(doctrine.queueID, null);

  // Each queue-linked target links to its own queue entry and tile key.
  assert.equal(queue41.queueEntry.id, 41);
  assert.equal(queue42.queueEntry.id, 42);
  assert.equal(queue41.queueKey, "queue:41");
  assert.equal(queue42.queueKey, "queue:42");
  assert.equal(queue41.sameTypeQueueCount, 2);
  assert.equal(queue41.sameTypeTargetCount, 3);

  // Matching is by target and reason too: the doctrine duplicate is running
  // (job 7); the running jobs for another target (9) or another reason (10)
  // count for neither duplicate.
  assert.equal(doctrine.runningJobs, 1);
  assert.equal(doctrine.statusKey, "production");
  assert.equal(queue41.runningJobs, 0);
  assert.equal(queue42.runningJobs, 0);
  assert.equal(queue41.queuedJobs, 1);
  assert.equal(queue42.queuedJobs, 1, "queue jobs carry no queue-entry ID, so both entries share the item-level count");
});

test("a truncated jobs list makes only the absence of running unknown, never proof of none", async () => {
  const mod = await loadView();
  const complete = mod.industryViewModels(industryFixture());
  assert.equal(mod.industryJobsComplete(industryFixture()), true);
  assert.equal(targetOf(complete, 1008).statusLabel, "Queued — not started");
  assert.equal(targetOf(complete, 1008).runningKnown, true);

  const truncatedIndustry = industryFixture({
    totals: { jobs: JOBS.length + 40, raw: 2, buy: 1 },
    counts: { ...countsOf(JOBS), running: countsOf(JOBS).running + 5 },
  });
  assert.equal(mod.industryJobsComplete(truncatedIndustry), false);
  const truncated = mod.industryViewModels(truncatedIndustry);
  for (const vm of [...truncated.targets, ...truncated.raw, ...truncated.queue]) {
    assert.equal(vm.jobsComplete, false);
    assert.equal(vm.jobsSent, JOBS.length);
    assert.equal(vm.jobsTotal, JOBS.length + 40);
  }

  // A running job in the sent slice is still proven running.
  const stillRunning = targetOf(truncated, 1001);
  assert.equal(stillRunning.runningJobs, 1);
  assert.equal(stillRunning.runningKnown, true);
  assert.equal(stillRunning.statusKey, "production");
  assert.equal(mod.isRunningVm(stillRunning), true);

  // No running job in the slice now proves nothing: below target, and no
  // "not started" claim, no running claim, no blocked claim.
  for (const typeID of [1002, 1008]) {
    const vm = targetOf(truncated, typeID);
    assert.equal(vm.runningJobs, 0);
    assert.equal(vm.runningKnown, false);
    assert.equal(mod.isRunningVm(vm), false);
    assert.equal(vm.statusKey, "below");
    assert.ok(!vm.statusLabel.includes("not started"), vm.statusLabel);
    assert.equal(mod.isBlockedVm(vm), false);
  }

  // counts alone (no totals rows beyond the slice) also prove truncation.
  assert.equal(mod.industryJobsComplete(industryFixture({ counts: { running: 99 } })), false);
  assert.equal(mod.industryJobsComplete({}), false, "no jobs array at all is unknown, not complete");
});

test("no jobs array at all: row.jobs and building still prove no running", async () => {
  const mod = await loadView();
  const models = mod.industryViewModels({
    targets: [{ typeID: 1001, name: "No jobs sent", available: 1, targetUnits: 5, jobs: 24, reason: "doctrine" }],
    queue: [{ id: 41, typeID: 1001, name: "No jobs sent", quantity: 2, built: 0, status: "building" }],
    raw: [{ typeID: 2001, name: "Raw", shortfall: 10 }],
    buy: [],
    // no jobs, no totals, no counts
  });
  const target = models.targets[0];
  assert.equal(target.runningJobs, 0);
  assert.equal(target.plannedJobs, 24);
  assert.equal(target.jobsComplete, false);
  assert.equal(target.runningKnown, false);
  // Linked to the building queue entry of the same type, but with no jobs
  // sent at all that is only "in build queue" — never production.
  assert.equal(target.statusKey, "queued");
  assert.equal(target.statusLabel, "In build queue");
  assert.equal(mod.isRunningVm(target), false);

  const queueVm = models.queue[0];
  assert.equal(queueVm.jobsComplete, false);
  assert.equal(mod.queueFilterApplies(queueVm, "building"), true, "the entry's own building state still shows");
  assert.equal(mod.queueFilterApplies(queueVm, "running"), false);
});

test("job matching and targetStatusFor use explicit running/planned counts", async () => {
  const mod = await loadView();
  const jobs = [
    { typeID: 55, status: "running", target: 55, reason: "doctrine" },
    { typeID: 55, status: "queued", target: 55, reason: "doctrine" },
    { typeID: 55, status: "done", target: 99, reason: "doctrine" },
    { productTypeID: 55, status: "claimed", target: 55, reason: "doctrine" },
    { typeID: 55, status: "running", target: 55, reason: "profit" },
    { typeID: 56, status: "running", target: 56, reason: "doctrine" },
  ];
  assert.deepEqual(
    mod.jobCountsFor(jobs, { typeID: 55, targetTypeID: 55, reason: "doctrine" }),
    { running: 1, queued: 1, claimed: 1, done: 0, other: 0, total: 3 },
  );
  assert.equal(mod.jobMatchesCriteria({ typeID: 55, status: "running" }, { typeID: 55, targetTypeID: 55, reason: "doctrine" }), true, "missing target/reason cannot rule a job out");
  assert.equal(mod.jobMatchesCriteria({ typeID: 55, status: "running", target: 99 }, { typeID: 55, targetTypeID: 55 }), false);
  assert.equal(mod.jobMatchesCriteria({ typeID: 55, status: "running", reason: "profit" }, { typeID: 55, reason: "doctrine" }), false);

  const base = { available: 1, targetUnits: 5, queueEntry: null };
  assert.equal(mod.targetStatusFor({ ...base, runningJobs: 1, queuedJobs: 0, plannedJobs: 24 }).key, "production");
  assert.equal(mod.targetStatusFor({ ...base, runningJobs: 0, queuedJobs: 1, plannedJobs: 24, jobsComplete: true }).label, "Queued — not started");
  assert.equal(mod.targetStatusFor({ ...base, runningJobs: 0, queuedJobs: 1, plannedJobs: 24, jobsComplete: false }).key, "below", "truncated jobs: no not-started claim");
  assert.equal(mod.targetStatusFor({ ...base, runningJobs: 0, queuedJobs: 0, plannedJobs: 24, jobsComplete: true }).key, "planned");
  assert.equal(mod.targetStatusFor({ ...base, jobs: 24 }).key, "planned", "the legacy planned count alone is never production");
  assert.notEqual(mod.targetStatusFor({ ...base, jobs: 24 }).key, "production");
});

test("the page derives running solely from running Jobs counts and labels the rest honestly", () => {
  const runningSlice = view.slice(view.indexOf("export function isRunningVm"), view.indexOf("export function isBlockedVm"));
  assert.ok(runningSlice.includes("runningJobs"), "isRunningVm reads the proven running count");
  assert.ok(!/vm\.jobs/.test(runningSlice), "isRunningVm never reads the planned jobs count");
  assert.ok(!runningSlice.includes('"building"'), "building is not running");

  assert.ok(view.includes('if (status === "running") counts.running += 1;'), "counts come from each job's own status");
  assert.ok(view.includes("runningJobs: counts.running"), "target running counts are passed explicitly");
  assert.ok(view.includes("const plannedJobs = intOrNull(row.jobs) ?? counts.total;"), "row.jobs feeds plannedJobs only");
  assert.ok(!view.includes("jobsForType"), "drawer jobs are matched per view model, not by bare type");
  assert.ok(!view.includes("vm.jobs > 0"), "no tile or filter treats the planned count as running");

  assert.ok(view.includes("Running factory jobs"), "drawer shows running separately");
  assert.ok(view.includes("Queued factory jobs"), "drawer shows queued separately");
  assert.ok(view.includes("Planned jobs in plan"), "drawer shows planned separately");
  assert.ok(view.includes("whole plan graph for this target"), "planned target count is explained");
  assert.ok(view.includes("jobs list sent here is truncated"), "partial jobs data is called unknown");
  assert.ok(view.includes("not proof that none is running"), "truncation caveat is explicit");
  assert.ok(view.includes("A shortfall by itself is not shown as running or blocked"), "raw/buy honesty note");
  assert.ok(view.includes("building or being prepared here is the build queue's own state"), "queue drawer separates building from running");

  assert.ok(view.includes('["building", "Building"'), "queue tab has its own Building chip");
  assert.ok(view.includes("actually running — planned jobs do not count"), "targets Running chip says what it means");
  assert.ok(view.includes("Linked build-queue entry is waiting on purchases"), "Blocked chip title matches the narrowed meaning");
  assert.ok(!view.includes("Below target with no job running and nothing queued"), "old shortage-equals-blocked title is gone");

  assert.ok(view.includes("queue #${vm.queueID}"), "tiles distinguish queue-linked duplicates");
  assert.ok(view.includes("queue entry #${num(vm.queueID)}"), "drawer distinguishes the linked queue entry");
  assert.ok(view.includes("sameTypeQueueCount"), "duplicate queue entries are counted for the drawer note");
  assert.ok(view.includes("no queue-entry ID"), "drawer discloses job matching limits for duplicates");
});
