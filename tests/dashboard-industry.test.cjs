"use strict";

// The Industry dashboard redesign: real numbers only (null stock stays
// unknown, never zero), stock targets as available / target, the build
// queue as built / quantity, raw materials as shortfall only, and every
// existing command, picker and section still wired. The tile grid is six
// across at laptop widths in styles.css.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const VIEW = path.join(__dirname, "../addons/playerbots/dashboard/js/view-industry.js");
const CSS = path.join(__dirname, "../addons/playerbots/dashboard/styles.css");
const view = fs.readFileSync(VIEW, "utf8");
const css = fs.readFileSync(CSS, "utf8");

test("unknown counts stay unknown; real zeroes stay zero", async () => {
  const { intOrNull } = await import("../addons/playerbots/dashboard/js/view-industry.js");
  assert.equal(intOrNull(null), null);
  assert.equal(intOrNull(undefined), null);
  assert.equal(intOrNull(""), null);
  assert.equal(intOrNull("many"), null);
  assert.equal(intOrNull(0), 0);
  assert.equal(intOrNull(3.9), 3);
  assert.equal(intOrNull("12"), 12);
});

test("targets read available and targetUnits, respecting an explicit null", async () => {
  const { targetStock, shortfallBetween } = await import("../addons/playerbots/dashboard/js/view-industry.js");
  assert.deepEqual(targetStock({ available: 4, targetUnits: 10 }), { available: 4, targetUnits: 10 });
  assert.deepEqual(targetStock({ available: null, targetUnits: 10 }), { available: null, targetUnits: 10 });
  // An explicit null target is unknown even if the older units field exists.
  assert.deepEqual(targetStock({ available: 4, targetUnits: null, units: 10 }), { available: 4, targetUnits: null });
  // Servers from before targetUnits still show their planned units.
  assert.deepEqual(targetStock({ units: 9 }), { available: null, targetUnits: 9 });
  assert.deepEqual(targetStock({ available: 0, targetUnits: 0 }), { available: 0, targetUnits: 0 }, "a real zero is not unknown");
  assert.equal(shortfallBetween(4, 10), 6);
  assert.equal(shortfallBetween(12, 10), 0, "over target has no shortfall");
  assert.equal(shortfallBetween(null, 10), null);
  assert.equal(shortfallBetween(4, null), null);
});

test("raw and buy rows show their shortfall only", async () => {
  const { shortfallOf } = await import("../addons/playerbots/dashboard/js/view-industry.js");
  assert.equal(shortfallOf({ shortfall: 7, quantity: 99 }), 7, "the shortfall field wins");
  assert.equal(shortfallOf({ quantity: 42 }), 42, "the planned quantity is the shortfall on older servers");
  assert.equal(shortfallOf({ shortfall: null, quantity: 42 }), null, "an explicit null shortfall stays unknown");
  assert.equal(shortfallOf({}), null);
});

test("the build queue reads built / quantity and progress clamps", async () => {
  const { queueProgress, progressPct } = await import("../addons/playerbots/dashboard/js/view-industry.js");
  assert.deepEqual(queueProgress({ built: 3, quantity: 10 }), { built: 3, quantity: 10 });
  assert.deepEqual(queueProgress({ quantity: 10 }), { built: 0, quantity: 10 }, "nothing built yet before the first plan");
  assert.deepEqual(queueProgress({ built: null, quantity: 10 }), { built: null, quantity: 10 }, "an explicit null built count stays unknown");
  assert.deepEqual(queueProgress({ built: 2 }), { built: 2, quantity: null });
  assert.equal(progressPct(1, 4), 25);
  assert.equal(progressPct(15, 10), 100, "over-complete clamps to a full bar");
  assert.equal(progressPct(0, 10), 0);
  assert.equal(progressPct(5, 0), null, "no target, no percentage");
  assert.equal(progressPct(null, 10), null, "unknown stock has no percentage");
});

test("tile status and filters come from the real signals", async () => {
  const mod = await import("../addons/playerbots/dashboard/js/view-industry.js");
  const atTarget = mod.targetStatusFor({ available: 10, targetUnits: 10, jobs: 0, queueEntry: null });
  assert.equal(atTarget.key, "atTarget");
  assert.equal(atTarget.label, "At target");
  assert.equal(mod.targetStatusFor({ available: 2, targetUnits: 9, jobs: 0, queueEntry: null }).key, "below");
  // Running is a proven running factory job; the planned graph size is not.
  assert.equal(mod.targetStatusFor({ available: null, targetUnits: 9, runningJobs: 2, queuedJobs: 0, plannedJobs: 2, queueEntry: null }).label, "In production");
  assert.equal(mod.targetStatusFor({ available: null, targetUnits: 9, runningJobs: 0, queuedJobs: 0, plannedJobs: 2, jobs: 2, queueEntry: null }).label, "Planned", "planned jobs alone never prove production");
  assert.equal(mod.targetStatusFor({ available: null, targetUnits: 9, runningJobs: 0, queuedJobs: 1, plannedJobs: 2, queueEntry: null }).label, "Queued — not started", "queued plan jobs are not a build-queue entry");
  assert.equal(mod.targetStatusFor({ available: null, targetUnits: null, jobs: 0, queueEntry: { status: "queued" } }).label, "In build queue");
  assert.equal(mod.targetStatusFor({ available: null, targetUnits: null, jobs: 0, queueEntry: null }).label, "Stock unknown");

  const models = mod.industryViewModels({
    targets: [
      { typeID: 1, name: "Venture", available: 1, targetUnits: 2, jobs: 1, reason: "doctrine" },
      { typeID: 2, name: "Procurer", available: 5, targetUnits: 5, jobs: 0, reason: "queue" },
      { typeID: 3, name: "Hulk", available: null, targetUnits: 4, jobs: 0, reason: "profit" },
    ],
    raw: [{ typeID: 34, name: "Tritanium", shortfall: 100 }],
    buy: [{ typeID: 35, name: "Pyerite", quantity: 50 }],
    queue: [{ id: 9, typeID: 1, name: "Venture", quantity: 2, built: 1, status: "building" }],
    jobs: [],
  });
  // Venture has no running job (jobs: []); row.jobs 1 is only the planned
  // graph. Its linked building queue entry makes it queued, not production.
  assert.deepEqual(models.targets.map((vm) => vm.statusKey), ["queued", "atTarget", "unknown"]);
  assert.equal(models.targets[0].statusLabel, "In build queue");
  assert.equal(models.targets[0].runningJobs, 0);
  assert.equal(models.targets[0].plannedJobs, 1);
  assert.equal(mod.isRunningVm(models.targets[0]), false);
  assert.equal(mod.targetFilterApplies(models.targets[0], "queued"), true, "a linked non-done queue entry is in the build queue");
  assert.equal(models.targets[0].shortfall, 1);
  assert.equal(models.targets[2].shortfall, null, "unknown stock has no shortfall number");
  assert.equal(mod.targetFilterApplies(models.targets[0], "below"), true);
  assert.equal(mod.targetFilterApplies(models.targets[1], "atTarget"), true);
  assert.equal(mod.targetFilterApplies(models.targets[2], "unknown"), true);
  assert.equal(mod.targetFilterApplies(models.targets[0], "unknown"), false);
  assert.deepEqual(models.raw.map((vm) => [vm.kind, vm.shortfall]), [["raw", 100], ["buy", 50]]);
  assert.equal(mod.rawFilterApplies(models.raw[1], "buy"), true);
  assert.equal(mod.rawFilterApplies(models.raw[1], "raw"), false);
  assert.equal(models.queue[0].built, 1);
  assert.equal(models.queue[0].quantity, 2);
  assert.equal(models.queue[0].shortfall, 1);
  assert.equal(models.queue[0].statusLabel, "building");
  assert.equal(mod.queueFilterApplies(models.queue[0], "building"), true);
  assert.equal(mod.queueFilterApplies(models.queue[0], "done"), false);

  const unknownBuilt = mod.industryViewModels({
    targets: [], raw: [], buy: [], jobs: [],
    queue: [{ id: 10, typeID: 9, name: "Hulk", quantity: 4, built: null, inHangar: null, status: "queued" }],
  }).queue[0];
  assert.equal(unknownBuilt.built, null, "built is unknown when the stock scan is unknown");
  assert.equal(unknownBuilt.shortfall, null, "no remaining count is invented from unknown built");
  assert.equal(unknownBuilt.ratio, null);
  assert.equal(unknownBuilt.hasInHangar, true);
  assert.equal(unknownBuilt.inHangar, null);
});

test("search matches names, type IDs and every word", async () => {
  const { matchesIndustrySearch, initials } = await import("../addons/playerbots/dashboard/js/view-industry.js");
  const vm = { name: "Strip Miner I", typeID: 17482, kindLabel: "Stock target", reason: "doctrine", statusLabel: "Below target", fit: "" };
  assert.equal(matchesIndustrySearch(vm, "strip miner"), true);
  assert.equal(matchesIndustrySearch(vm, "17482"), true);
  assert.equal(matchesIndustrySearch(vm, "STRIP"), true);
  assert.equal(matchesIndustrySearch(vm, "strip venture"), false);
  assert.equal(matchesIndustrySearch(vm, ""), true);
  assert.equal(initials("Venture"), "V");
  assert.equal(initials("Strip Miner I"), "SM");
  assert.equal(initials("1MN Afterburner I"), "1A");
  assert.equal(initials(""), "?");
});

test("the redesigned page keeps every command, picker and section", () => {
  for (const label of ["Stock targets", "Raw materials", "Build queue"]) assert.ok(view.includes(`"${label}"`), label);
  assert.ok(view.includes('placeholder="Search items / Type ID"'));
  assert.ok(view.includes('id="industry-corp"'), "corporation selection");
  assert.ok(view.includes('id="industry-add"') && view.includes('id="industry-fit"'), "add item and whole-fit forms");
  assert.ok(view.includes('data-pick="category"') && view.includes('data-pick="group"') && view.includes('data-pick="item"'), "item picker");
  assert.ok(view.includes('data-fit="group"') && view.includes('data-fit="hull"') && view.includes('data-fit="key"'), "fit picker");
  assert.ok(view.includes('id="industry-add-panel"'), "collapsible add actions");
  assert.ok(view.includes('id="industry-search"') && view.includes('id="industry-sort"'));
  for (const action of ["industry-queue-add", "industry-queue-fit", "industry-queue-move", "industry-queue-remove", "industry-queue-clear"]) {
    assert.ok(view.includes(`"${action}"`), action);
  }
  assert.ok(view.includes("Clear this corporation's whole build queue? Jobs already running finish."), "clear-queue confirmation kept");
  assert.ok(view.includes("confirmDialog"), "confirmations go through the shared dialog");
  for (const text of ["Jobs", "Plan log", "Listed", "Needed", "Profitable products", "Raw industry overview"]) {
    assert.ok(view.includes(text), text);
  }
  assert.ok(view.includes("Physical stock at the industrial office"), "available is labelled as office stock");
});

test("no long tables, no external images, no inline handlers on the page", () => {
  assert.ok(!view.includes("<table"), "tiles replace the long tables");
  assert.ok(!view.includes("table(["));
  assert.ok(!view.includes("images.evetech.net"), "icons go through the dashboard proxy");
  assert.ok(!view.includes("onerror="), "no inline handlers (CSP script-src 'self')");
  assert.ok(view.includes("/api/type-icon?typeID="), "every product uses the type-icon proxy");
  assert.ok(view.includes("{ size = 64"), "tile icons request size 64 by default");
  assert.ok(!view.includes("ship-render"), "no ship-only render route on this page");
  assert.ok(!view.includes("shipTypeSet"), "no ship-type lookup gates the icons");
  assert.ok(view.includes("data-industry-img"), "failed icons fall back locally");
  assert.ok(view.includes("industry-icon-fallback"), "the fallback is the initials monogram");
  assert.ok(view.includes("replaceKeepingFocus"), "refreshes keep the operator's place");
  assert.ok(view.includes("role=\"progressbar\""), "stock bars are labelled progress");
  assert.ok(view.includes("aria-selected"), "tabs expose their state");
});

test("state survives a refresh: tab, search, filter, sort and open detail re-render from module state", () => {
  assert.match(view, /const ui = \{ tab: "targets", search: "", filter: "all", sort: "default", category: 0 \}/);
  assert.ok(view.includes('value="${esc(ui.search)}"'), "search box re-renders with its text");
  assert.ok(view.includes("ui.search = target.value; paint();"), "typing filters without a refetch");
  assert.ok(view.includes("if (detailSelection) renderDetail(false);"), "an open detail survives a refresh");
  assert.ok(view.includes("openSections"), "collapsed sections keep their state");
  assert.ok(view.includes("addOpen"), "the add panel keeps its state");
});

test("category comes from the loaded catalog, and unknown types stay uncategorized", async () => {
  const mod = await import("../addons/playerbots/dashboard/js/view-industry.js");
  const catalog = {
    categories: [
      { id: 6, name: "Ships", groups: [{ id: 25, name: "Frigates", items: [{ typeID: 32985, name: "Procurer" }] }] },
      { id: 4, name: "Minerals", groups: [{ id: 18, name: "Minerals", items: [{ typeID: 34, name: "Tritanium" }] }] },
    ],
  };
  const cmap = mod.categoryMapFor(catalog);
  assert.deepEqual(cmap.get(32985), { id: 6, name: "Ships" });
  assert.equal(cmap.get(999999), undefined, "an unlisted type has no category");
  const models = mod.industryViewModels({
    targets: [{ typeID: 32985, name: "Procurer", available: 0, targetUnits: 2 }],
    raw: [{ typeID: 34, name: "Tritanium", shortfall: 10 }],
    buy: [{ typeID: 999999, name: "Mystery Part", shortfall: 1 }],
    queue: [{ id: 3, typeID: 32985, name: "Procurer", quantity: 2, built: 0, status: "queued" }],
    jobs: [{ typeID: 32985, status: "running" }],
  }, cmap);
  assert.equal(models.targets[0].categoryName, "Ships");
  assert.equal(models.targets[0].categoryID, 6);
  assert.equal(models.raw[0].categoryName, "Minerals");
  assert.equal(models.raw[1].categoryID, null, "unknown type is not filed under a guessed category");
  assert.equal(models.queue[0].categoryName, "Ships");
  assert.equal(models.targets[0].jobs, 1, "target job count falls back to plan jobs by type");
  assert.equal(mod.matchesCategory(models.targets[0], 6), true);
  assert.equal(mod.matchesCategory(models.targets[0], 4), false);
  assert.equal(mod.matchesCategory(models.raw[1], 4), false);
  assert.equal(mod.matchesCategory(models.raw[1], 0), true, "all categories matches everything");
  assert.equal(mod.matchesIndustrySearch(models.targets[0], "ships"), true, "search sees the category name");
  assert.ok(view.includes('id="industry-category"'), "category filter is in the toolbar");
  assert.ok(view.includes("matchesCategory(vm, ui.category)"), "the grid applies the category filter");
});

test("Running and Blocked mean only what each tab's payload proves", async () => {
  const mod = await import("../addons/playerbots/dashboard/js/view-industry.js");
  const base = { available: 1, targetUnits: 5, jobs: 0, runningJobs: 0, queuedJobs: 0, plannedJobs: 0, queueEntry: null };
  const shortageTarget = { kind: "target", ...base, shortfall: 4, statusKey: "below" };
  const blockedTarget = { ...shortageTarget, queueEntry: { status: "waiting" } };
  assert.equal(mod.isBlockedVm(blockedTarget), true, "explicit waiting queue evidence is blocked");
  assert.equal(mod.targetFilterApplies(blockedTarget, "blocked"), true);
  assert.equal(mod.targetFilterApplies(blockedTarget, "running"), false, "waiting on purchases is not a running factory job");
  assert.equal(mod.isBlockedVm({ ...shortageTarget, queueEntryAny: { status: "waiting" } }), true, "waiting evidence on the linked entry counts");
  assert.equal(mod.isBlockedVm(shortageTarget), false, "below target alone is a shortage, not blocked");
  assert.equal(mod.isBlockedVm({ ...shortageTarget, jobs: 2, plannedJobs: 2 }), false, "planned jobs alone are not blocked evidence");
  assert.equal(mod.isBlockedVm({ ...shortageTarget, queueEntry: { status: "queued" } }), false, "queued to fix it means not blocked — only waiting is");
  assert.equal(mod.isBlockedVm({ ...shortageTarget, queueEntry: { status: "building" } }), false);
  assert.equal(mod.isBlockedVm({ ...shortageTarget, shortfall: 0 }), false);
  assert.equal(mod.isBlockedVm({ ...shortageTarget, shortfall: null }), false, "unknown stock is not called blocked");

  // Running is only runningJobs; planned/legacy jobs never prove it.
  assert.equal(mod.isRunningVm({ kind: "target", jobs: 1, runningJobs: 0 }), false, "planned jobs alone are not running");
  assert.equal(mod.isRunningVm({ kind: "target", jobs: 0, runningJobs: 0 }), false);
  assert.equal(mod.isRunningVm({ kind: "target", jobs: 24, runningJobs: 1 }), true, "a proven running factory job is running");
  assert.equal(mod.targetFilterApplies(shortageTarget, "running"), false);
  assert.equal(mod.targetFilterApplies({ ...shortageTarget, runningJobs: 1 }, "running"), true);
  assert.equal(mod.targetFilterApplies(shortageTarget, "blocked"), false);

  // "In build queue" needs an actual linked non-done queue entry — a queued
  // plan job (statusKey queued from queuedJobs) alone does not count.
  assert.equal(mod.targetFilterApplies({ kind: "target", statusKey: "queued", queuedJobs: 3, runningJobs: 0, queueEntry: null }, "queued"), false, "queued plan jobs alone are not in the build queue");
  assert.equal(mod.targetFilterApplies({ kind: "target", statusKey: "queued", queueEntry: { status: "queued" } }, "queued"), true);
  assert.equal(mod.targetFilterApplies({ kind: "target", statusKey: "queued", queueEntry: { status: "building" } }, "queued"), true);
  assert.equal(mod.targetFilterApplies({ kind: "target", statusKey: "queued", queueEntry: { status: "waiting" } }, "queued"), true, "waiting is still a linked non-done entry");
  assert.equal(mod.targetFilterApplies({ kind: "target", statusKey: "queued", queueEntry: { status: "done" } }, "queued"), false, "a done linked entry is not in the build queue");

  const queueVm = (statusKey, runningJobs = 0) => ({ kind: "queue", statusKey, jobs: 0, runningJobs });
  assert.equal(mod.isRunningVm(queueVm("building")), false, "building queue state alone is not factory running");
  assert.equal(mod.isRunningVm(queueVm("claimed")), false);
  assert.equal(mod.isRunningVm(queueVm("running")), false, "queue statusKey alone does not prove a running factory job");
  assert.equal(mod.isRunningVm(queueVm("queued")), false);
  assert.equal(mod.isRunningVm(queueVm("building", 1)), true, "a proven running job is running whatever the queue state");
  assert.equal(mod.isRunningVm(queueVm("running", 1)), true);
  assert.equal(mod.isBlockedVm(queueVm("waiting")), true, "queue waiting means waiting on purchases");
  assert.equal(mod.isBlockedVm(queueVm("queued")), false);
  assert.equal(mod.queueFilterApplies(queueVm("waiting"), "blocked"), true);
  assert.equal(mod.queueFilterApplies(queueVm("building"), "running"), false);
  assert.equal(mod.queueFilterApplies(queueVm("building", 1), "running"), true);
  assert.equal(mod.queueFilterApplies(queueVm("building", 1), "building"), true, "building chip is the queue's own state");

  const rawVm = { kind: "raw", shortfall: 50, jobs: 0, runningJobs: 0 };
  assert.equal(mod.isBlockedVm(rawVm), false, "a raw shortfall alone is normal supply work, not blocked");
  assert.equal(mod.isRunningVm({ ...rawVm, jobs: 1 }), false, "planned jobs for the type do not prove running");
  assert.equal(mod.isRunningVm({ ...rawVm, runningJobs: 1 }), true, "a matching job with status running is running");

  // The raw tab offers no Running/Blocked chip: its data cannot carry them.
  const filters = view.slice(view.indexOf("function filterList"), view.indexOf("// -------------------------------------------------------------------- icons"));
  const rawLine = filters.split("\n").find((line) => line.includes('tab === "raw"'));
  assert.ok(rawLine && !rawLine.includes("running") && !rawLine.includes("blocked"), "raw tab has no Running/Blocked filter");
  assert.ok(filters.includes('["running", "Running"'), "targets/queue tabs offer Running");
  assert.ok(filters.includes('["blocked", "Blocked"'), "targets/queue tabs offer Blocked");
});

test("server totals replace truncated counts and truncation is disclosed", async () => {
  const mod = await import("../addons/playerbots/dashboard/js/view-industry.js");
  const industry = { totals: { jobs: 450, raw: 85, buy: 70 } };
  assert.equal(mod.totalFor(industry, "raw", 60), 85);
  assert.equal(mod.totalFor(industry, "buy", 60), 70);
  assert.equal(mod.totalFor(industry, "jobs", 200), 450);
  assert.equal(mod.totalFor({}, "raw", 12), 12, "older servers without totals keep the shown count");
  assert.equal(mod.totalFor(null, "raw", 12), 12);
  assert.equal(mod.truncationNote("Raw materials list", 60, 85), "Raw materials list: showing 60 of 85");
  assert.equal(mod.truncationNote("Raw materials list", 60, 60), "", "nothing cut, nothing said");
  assert.equal(mod.truncationNote("Raw materials list", 60, null), "", "no total, no claim");
  assert.ok(view.includes('totalFor(industry, "raw", rawShown)'), "tab count uses the true raw total");
  assert.ok(view.includes('truncationNote("Raw materials list"'), "raw truncation is disclosed under the grid");
  assert.ok(view.includes('truncationNote("Bought instead list"'), "buy truncation is disclosed under the grid");
  assert.ok(view.includes("(server sent first"), "jobs section says when the server list itself was cut");
});

test("only a real problem gets a banner; ordinary states stay in the summary line", async () => {
  const mod = await import("../addons/playerbots/dashboard/js/view-industry.js");
  const ok = { enabled: true, botRun: true, botMembers: 4, plannedAt: "2026-01-01T00:00:00Z", problem: "", counts: { running: 1 } };
  assert.equal(mod.industryAlert(ok), null, "a running corporation gets no banner");
  assert.equal(mod.industryAlert({ ...ok, counts: {}, problem: "" }), null, "nothing to build is ordinary, no banner");
  assert.equal(mod.industryAlert({ ...ok, plannedAt: null, problem: "" }), null, "a plan still being worked out is not a banner");
  assert.equal(mod.industryAlert({ ...ok, enabled: false }).title, "Industry chains are off");
  assert.equal(mod.industryAlert({ ...ok, problem: "Planning failed: boom" }).text, "Planning failed: boom");
  assert.equal(mod.industryAlert({ ...ok, botRun: false, botMembers: 0 }).title, "No bot members");
  assert.ok(!view.includes("verdictFor"), "the always-on verdict banner is gone");
  assert.ok(view.includes("industryAlert(industry)"), "paint renders the alert helper");
});

test("stale loads and stale queue actions cannot act on the wrong corporation or page", () => {
  assert.ok(view.includes("let loadSeq = 0"), "each draw takes a sequence number");
  assert.ok(view.includes("const current = () => seq === loadSeq && isIndustryRoute();"), "only the newest industry load may paint");
  assert.ok(view.includes("if (!current() || selected !== corpID) return;"), "an older corporation answer is dropped");
  assert.ok(view.includes('hash === "#industry"'), "navigating away invalidates an in-flight industry load");
  assert.ok(view.includes("detailSelection.corpID !== selected"), "an open detail never resolves against another corporation");
  assert.ok(view.includes("corpID: selected"), "details remember the corporation they opened for");
  assert.ok(view.includes('data-corp="${corp}"'), "queue buttons carry the corporation they were rendered for");
  assert.ok(view.includes("if (!corpID || corpID !== selected)"), "a queue action for another corporation is refused");
  assert.ok(view.includes("Corporation changed — action cancelled."), "the refusal is explained");
  assert.ok(view.includes("commandInFlight"), "one corp command at a time");
  assert.ok(view.includes("Another industry action is already running."), "a second click while one runs is refused, not queued blindly");
  assert.ok(view.includes("if (corpID === selected) await draw();"), "after switching corporations the old command does not redraw");
});

test("events bind once: paint and re-renders register no listeners", () => {
  assert.ok(view.includes("if (viewBound) return;"), "bindViewEvents is guarded");
  assert.ok(view.includes("if (!view) return;"), "the guard only latches once #view exists");
  assert.ok(!view.includes("bindSectionToggles"), "section toggles are delegated, not rebound per paint");
  assert.ok(!view.includes("bindImageFallback"), "image fallback is delegated, not rebound per paint");
  const paintBody = view.slice(view.indexOf("function paint()"), view.indexOf("function isIndustryRoute"));
  assert.ok(!paintBody.includes("addEventListener"), "paint registers no listeners");
  const bindBody = view.slice(view.indexOf("function bindViewEvents"), view.indexOf("export async function render"));
  for (const evt of ["click", "change", "input", "submit", "toggle", "error", "keydown"]) {
    assert.ok(bindBody.includes(`"${evt}"`), `${evt} is bound in bindViewEvents`);
  }
  assert.equal((view.match(/\.addEventListener\(/g) || []).length, 9, "exactly the bindViewEvents registrations exist");
});

test("compact chrome: inline header, one-row corp strip, one-line summary, slim toolbar", () => {
  assert.ok(view.includes("industry-head"), "compact header exists");
  assert.ok(view.includes("industry-corps"), "corporation strip is the one-row chip strip");
  assert.ok(!view.includes("corp-strip"), "the old multi-row corp cards are not used here");
  assert.ok(view.includes("industry-toolbar"), "tabs and tools share one toolbar");
  assert.ok(!view.includes("pageHead"), "the tall page head is gone");
  assert.ok(view.includes("window.scrollTo(0, scrollY)"), "live refreshes restore page scroll");
  assert.ok(view.includes("nextStrip.scrollLeft = stripScroll"), "live refreshes restore the corp strip scroll");
  const corpsCss = css.slice(css.indexOf(".industry-corps"), css.indexOf(".industry-corp-chip"));
  assert.ok(corpsCss.includes("flex-wrap: nowrap") && corpsCss.includes("overflow-x: auto"), "corp strip is one horizontally scrolling row");
  const summaryCss = css.slice(css.indexOf(".industry-summary {"), css.indexOf(".industry-summary-part"));
  assert.ok(summaryCss.includes("flex-wrap: nowrap") && summaryCss.includes("overflow-x: auto"), "summary is one slim scrolling line");
});

test("queue actions stay labelled and reachable at tile size", () => {
  assert.ok(view.includes('aria-label="Move ${esc(vm.name)} earlier"'), "move-earlier is named");
  assert.ok(view.includes('aria-label="Move ${esc(vm.name)} later"'), "move-later is named");
  assert.ok(view.includes('aria-label="Remove ${esc(vm.name)} from the queue"'), "remove is named in grid and drawer alike");
  assert.ok(view.includes('data-queue="remove"'), "remove action kept");
  assert.ok(view.includes('aria-label="${esc(vm.name)} details"'), "tiles open accessible details");
  assert.ok(css.includes(".industry-tile-bottom"), "queue actions share the tile foot row");
});

test("the tile grid is six across at laptop widths and two across on a phone", () => {
  assert.ok(css.includes(".industry-grid"), "industry grid styles exist");
  assert.match(css, /repeat\(auto-fill, minmax\(201px, 1fr\)\)/, "wide screens auto-fill");
  const laptop = css.indexOf("@media (min-width: 1350px) and (max-width: 1540px)");
  assert.ok(laptop >= 0, "a laptop-width breakpoint exists");
  assert.ok(css.slice(laptop, laptop + 160).includes("repeat(6, minmax(0, 1fr))"), "six columns at 1440px widths");
  const container = css.indexOf("@container (min-width: 790px)");
  assert.ok(container >= 0, "six columns keyed to content width exist (both sidebars open at 1440px leaves ~850px)");
  assert.ok(css.slice(container, container + 160).includes("repeat(6, minmax(0, 1fr))"), "six columns whenever the content column fits them");
  assert.ok(css.includes("container-type: inline-size"), "the view is the grid's container");
  assert.ok(css.includes("max-height: 130px"), "cards are capped at 130px tall");
  const phone = css.indexOf("@media (max-width: 680px)", css.indexOf(".industry-grid"));
  assert.ok(phone >= 0 && css.slice(phone, phone + 1200).includes("repeat(2, minmax(0, 1fr))"), "two columns on a phone");
  assert.ok(css.includes(".industry-tile"), "tile styles exist");
  assert.ok(css.includes(".industry-bar"), "stock bar styles exist");
});
