// Industry: one corporation's production at a glance, and its build queue.
// Pick a corporation; see its stock targets against physical stock at the
// industrial office, what it still needs mined, gathered or bought, and
// queue items to build. Queued items come before anything else: bots build
// the whole tree, miners and PI pilots deliver raw materials, the rest is
// bought with corp funds, and the finished items stay in the corporation
// hangar (Industry).
//
// The main screen is a compact icon-tile grid (Ship roadmap style), not
// tables: Stock targets show available / target, the build queue shows
// built / quantity, and raw materials show their shortfall only. Click a
// tile for its details (stock, matching queue item and factory jobs, and
// the queue actions). Jobs, the plan log and listed items stay below the grid in
// collapsible sections. A stock number the server does not know is null
// here and reads as unknown; it is never shown as zero.

import { getJSON, corpCommand } from "./api.js";
import { $, esc, icon, num, emptyState, devBlock, devToggle, toast, confirmDialog, when, corpLogo, replaceKeepingFocus } from "./ui.js";
import { prefs, setPref } from "./prefs.js";
import { closeDrawer } from "./drawer.js";

const STATUS = { queued: "waiting for a builder", claimed: "being prepared", running: "in the factory", done: "done", bought: "bought instead", building: "building", waiting: "waiting on purchases" };

// Names for categories the server labels only by number.
const CATEGORY_NAMES = { 2: "Containers", 3: "Stations", 5: "Accessories", 9: "Blueprints", 25: "Asteroids", 30: "Apparel", 34: "Ancient relics", 66: "Structure modules" };

let selected = 0;
let ctxRef = null;
let catalog = null; // { categories: [{ id, name, groups: [{ id, name, items: [{ typeID, name }] }] }] }
const pick = { category: 0, group: 0, typeID: 0 };
let corpFitList = [];

// Fits: ship class > hull > fit. The first class lists the fits on this
// corporation's ladders (flown rungs first); the rest is every hull with a
// community fit.
const fitPick = { group: "", hull: 0, key: "" };

// --------------------------------------------------------------------- state
// Everything the operator set on this page, kept across live refreshes: the
// active tab, search text, status filter, sort, the open detail tile, the
// add-item panel and the sections below the grid. A refresh re-renders from
// these, and replaceKeepingFocus keeps the cursor where it was.
const ui = { tab: "targets", search: "", filter: "all", sort: "default", category: 0 };
let corpList = [];
let currentCorp = null;
let currentIndustry = null;
let detailSelection = null; // { kind, key, corpID } of the tile open in the drawer
let addOpen = false;
const openSections = new Set(); // jobs / needs / history / sold
let addQty = "1";
let fitQty = "1";
let lastFocus = null;
let viewBound = false;
let loadSeq = 0; // bumped by every draw(); only the newest load may paint
let commandInFlight = false;
let catalogPromise = null;

async function loadCatalog() {
  if (catalog && catalog.categories && catalog.categories.length) return catalog;
  if (!catalogPromise) {
    catalogPromise = (async () => {
      try { catalog = await getJSON("/api/industry-catalog"); } catch (_) { catalog = { categories: [] }; }
      for (const category of (catalog && catalog.categories) || []) {
        if (/^Category \d+$/.test(String(category.name)) && CATEGORY_NAMES[category.id]) category.name = CATEGORY_NAMES[category.id];
      }
      if (catalog && catalog.categories) catalog.categories.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      return catalog;
    })();
  }
  try { return await catalogPromise; } finally {
    // A failed/empty load is retried next draw; concurrent draws share one.
    if (!catalog || !catalog.categories || !catalog.categories.length) catalogPromise = null;
  }
}

// typeID -> { id, name } of its catalog category, built once per catalog.
// Items the catalog does not list simply have no category (null), so a
// category filter never guesses one for them.
let categoryMapSource = null;
let categoryMapCache = new Map();
export function categoryMapFor(data) {
  if (categoryMapSource === data) return categoryMapCache;
  categoryMapSource = data;
  categoryMapCache = new Map();
  for (const category of (data && data.categories) || []) {
    for (const group of category.groups || []) {
      for (const item of group.items || []) {
        const typeID = intOrNull(item.typeID);
        if (typeID && typeID > 0 && !categoryMapCache.has(typeID)) {
          categoryMapCache.set(typeID, { id: intOrNull(category.id) ?? 0, name: String(category.name || "") });
        }
      }
    }
  }
  return categoryMapCache;
}

export function matchesCategory(vm, categoryID) {
  const id = intOrNull(categoryID);
  if (id === null || id === 0) return true;
  return Boolean(vm) && vm.categoryID === id;
}

function fitGroups() {
  const groups = [];
  if (corpFitList.length) {
    const hulls = new Map();
    for (const fit of corpFitList) {
      if (!hulls.has(fit.hullName)) hulls.set(fit.hullName, { typeID: fit.hullName, name: fit.hullName, fits: [] });
      hulls.get(fit.hullName).fits.push({ key: fit.key, name: `${fit.name} (${fit.role})` });
    }
    groups.push({ name: "This corporation's ladders", hulls: [...hulls.values()] });
  }
  return [...groups, ...((catalog && catalog.fits) || [])];
}
function fitPickerHtml() {
  const groups = fitGroups();
  const group = groups.find((entry) => entry.name === fitPick.group) || null;
  const hull = group ? group.hulls.find((entry) => String(entry.typeID) === String(fitPick.hull)) || null : null;
  const option = (value, label, current) => `<option value="${esc(value)}"${String(value) === String(current) ? " selected" : ""}>${esc(label)}</option>`;
  return `<select class="field" data-fit="group" aria-label="Ship class"><option value="">Ship class…</option>${groups.map((entry) => option(entry.name, entry.name, fitPick.group)).join("")}</select>
    <select class="field" data-fit="hull" aria-label="Ship"${group ? "" : " disabled"}><option value="0">Ship…</option>${group ? group.hulls.map((entry) => option(entry.typeID, entry.name, fitPick.hull)).join("") : ""}</select>
    <select class="field" data-fit="key" aria-label="Fit"${hull ? "" : " disabled"}><option value="">Fit…</option>${hull ? hull.fits.map((entry) => option(entry.key, entry.name, fitPick.key)).join("") : ""}</select>`;
}

function pickerHtml() {
  const categories = (catalog && catalog.categories) || [];
  const category = categories.find((entry) => entry.id === pick.category) || null;
  const group = category ? category.groups.find((entry) => entry.id === pick.group) || null : null;
  const option = (value, label, current) => `<option value="${value}"${value === current ? " selected" : ""}>${esc(label)}</option>`;
  return `<select class="field" data-pick="category" aria-label="Category"><option value="0">Category…</option>${categories.map((entry) => option(entry.id, entry.name, pick.category)).join("")}</select>
    <select class="field" data-pick="group" aria-label="Group"${category ? "" : " disabled"}><option value="0">Group…</option>${category ? category.groups.map((entry) => option(entry.id, entry.name, pick.group)).join("") : ""}</select>
    <select class="field" data-pick="item" aria-label="Item"${group ? "" : " disabled"}><option value="0">Item…</option>${group ? group.items.map((entry) => option(entry.typeID, entry.name, pick.typeID)).join("") : ""}</select>`;
}

function corporations(store) {
  const list = ((store.summary && store.summary.corporations) || []).filter((corp) => corp.botCount > 0);
  return list.sort((a, b) => String(a.corporationName || "").localeCompare(String(b.corporationName || "")));
}

// ------------------------------------------------------------- real numbers
// A count the server sends as null (or does not send) is unknown, not zero.
// targetStock respects an explicit null: a target with targetUnits: null
// has no known target even when the older `units` field is still present.
// The `units` fallback only covers servers from before targetUnits existed.
export function intOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

const hasField = (row, key) => Boolean(row) && Object.prototype.hasOwnProperty.call(row, key);

export function targetStock(row) {
  const entry = row || {};
  return {
    available: hasField(entry, "available") ? intOrNull(entry.available) : null,
    targetUnits: hasField(entry, "targetUnits")
      ? intOrNull(entry.targetUnits)
      : (intOrNull(entry.units) ?? intOrNull(entry.wanted)),
  };
}

export function shortfallBetween(available, targetUnits) {
  if (available === null || targetUnits === null) return null;
  return Math.max(0, targetUnits - available);
}

// Raw-material and buy rows carry only their shortfall: `shortfall` when the
// server sends it, otherwise the planned `quantity` (what is still needed).
export function shortfallOf(row) {
  const entry = row || {};
  if (hasField(entry, "shortfall")) return intOrNull(entry.shortfall);
  return intOrNull(entry.quantity) ?? intOrNull(entry.units);
}

export function queueProgress(entry) {
  const row = entry || {};
  // The server sends built as null when physical stock cannot be scanned;
  // that stays unknown. A missing built (a server from before the field)
  // reads as the 0 the queue table showed: nothing built by this entry yet.
  return { built: hasField(row, "built") ? intOrNull(row.built) : 0, quantity: intOrNull(row.quantity) };
}

export function progressPct(part, total) {
  const p = intOrNull(part);
  const t = intOrNull(total);
  if (p === null || t === null || t <= 0) return null;
  return Math.max(0, Math.min(100, (p * 100) / t));
}

export function initials(name) {
  const words = String(name || "").split(/[^a-zA-Z0-9]+/).filter(Boolean);
  if (!words.length) return "?";
  return words.slice(0, 2).map((word) => word.charAt(0).toUpperCase()).join("");
}

// A target is in production only when a matching factory job is actually
// running (`runningJobs`, counted from industry.jobs by status). `plannedJobs`
// (the old `jobs` argument, e.g. a target row's server-side graph size) is a
// separate count and never proves production. With a complete jobs list an
// unstarted target is labelled queued/planned; with a truncated list the
// absence of a running job here proves nothing, so no "not started" claim.
export function targetStatusFor({ available, targetUnits, runningJobs, queuedJobs, plannedJobs, jobs, jobsComplete, queueEntry } = {}) {
  if (available !== null && targetUnits !== null && available >= targetUnits) return { key: "atTarget", label: "At target", tone: "good" };
  if ((intOrNull(runningJobs) ?? 0) > 0) return { key: "production", label: "In production", tone: "accent" };
  const queued = intOrNull(queuedJobs) ?? 0;
  const planned = intOrNull(plannedJobs) ?? intOrNull(jobs) ?? 0;
  const complete = jobsComplete !== false;
  if (complete && queued > 0) return { key: "queued", label: "Queued — not started", tone: "violet" };
  if (queueEntry && queueEntry.status !== "done") return { key: "queued", label: "In build queue", tone: "violet" };
  if (complete && planned > 0) return { key: "planned", label: "Planned", tone: "violet" };
  if (available !== null && targetUnits !== null) return { key: "below", label: "Below target", tone: "warn" };
  return { key: "unknown", label: "Stock unknown", tone: "muted" };
}

export function queueStatusFor(status) {
  const key = String(status || "");
  const tone = key === "done" ? "good"
    : ["running", "building", "claimed"].includes(key) ? "accent"
    : ["queued", "waiting"].includes(key) ? "warn"
    : key === "bought" ? "violet" : "muted";
  return { label: STATUS[key] || key || "Unknown", tone };
}

// Matching industry.jobs to a tile is by the product the job makes
// (typeID, or productTypeID on older payloads). When the job also names the
// final target it serves (`target`) or the plan reason it came from
// (`reason`), a different value rules the match out; a missing value cannot
// rule it out. Jobs carry no queue-entry ID, so two queue entries for the
// same type and reason can share the same matching jobs — drawers say so.
export function jobMatchesCriteria(job, criteria) {
  const wanted = intOrNull(criteria && criteria.typeID);
  if (!job || wanted === null || wanted <= 0) return false;
  const product = intOrNull(job.typeID) ?? intOrNull(job.productTypeID);
  if (product !== wanted) return false;
  const wantedTarget = intOrNull(criteria.targetTypeID);
  if (wantedTarget !== null && wantedTarget > 0) {
    const served = intOrNull(job.target) ?? intOrNull(job.targetTypeID);
    if (served !== null && served > 0 && served !== wantedTarget) return false;
  }
  const wantedReason = String((criteria && criteria.reason) || "");
  if (wantedReason) {
    const reason = String(job.reason || "");
    if (reason && reason !== wantedReason) return false;
  }
  return true;
}

export function jobCountsFor(jobs, criteria) {
  const counts = { running: 0, queued: 0, claimed: 0, done: 0, other: 0, total: 0 };
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!jobMatchesCriteria(job, criteria)) continue;
    counts.total += 1;
    const status = String(job.status || "").trim().toLowerCase();
    if (status === "running") counts.running += 1;
    else if (status === "queued") counts.queued += 1;
    else if (status === "claimed") counts.claimed += 1;
    else if (status === "done") counts.done += 1;
    else counts.other += 1;
  }
  return counts;
}

// The server truncates the jobs list (totals.jobs) but counts statuses over
// the full plan (counts). Either can prove jobs beyond the slice sent here:
// then "no matching running job here" is unknown, never proof none is running.
export function industryJobsComplete(industry) {
  const ind = industry || {};
  if (!Array.isArray(ind.jobs)) return false;
  const total = intOrNull(ind.totals ? ind.totals.jobs : null);
  if (total !== null && total > ind.jobs.length) return false;
  const runningTotal = intOrNull(ind.counts ? ind.counts.running : null);
  if (runningTotal !== null) {
    const sentRunning = ind.jobs.filter((job) => String((job && job.status) || "").trim().toLowerCase() === "running").length;
    if (runningTotal > sentRunning) return false;
  }
  return true;
}

// "Running" is proven only by a matching factory job whose own status is
// running in industry.jobs (`runningJobs`). A target row's planned graph
// size and a queue entry's building/claimed status are separate states and
// never prove a factory job is running; planned and queued counts stay in
// their own fields. "Blocked" is only what the payload proves: a build-queue
// entry waiting on purchases. A shortage alone — raw, buy or below-target
// stock — is supply work ahead, not proof that anything is stuck.
export function isRunningVm(vm) {
  if (!vm) return false;
  return (intOrNull(vm.runningJobs) ?? 0) > 0;
}

export function isBlockedVm(vm) {
  if (!vm || vm.kind === "raw" || vm.kind === "buy") return false;
  if (vm.kind === "queue") return vm.statusKey === "waiting";
  if (vm.kind === "target") return [vm.queueEntry, vm.queueEntryAny].some((entry) => Boolean(entry && entry.status === "waiting"));
  return false;
}

export function targetFilterApplies(vm, filter) {
  if (filter === "running") return isRunningVm(vm);
  if (filter === "building") return Boolean(vm.queueEntry && ["building", "claimed", "running"].includes(String(vm.queueEntry.status || "")));
  if (filter === "blocked") return isBlockedVm(vm);
  if (filter === "below") return vm.shortfall !== null && vm.shortfall > 0;
  if (filter === "atTarget") return vm.statusKey === "atTarget";
  if (filter === "unknown") return vm.available === null || vm.targetUnits === null;
  // "In build queue" is only a linked, non-done queue entry. A queued plan
  // job (statusKey "queued" from queuedJobs alone) is not in the build queue.
  if (filter === "queued") return Boolean(vm.queueEntry && vm.queueEntry.status !== "done");
  return true;
}

export function rawFilterApplies(vm, filter) {
  if (filter === "raw") return vm.kind === "raw";
  if (filter === "buy") return vm.kind === "buy";
  return true;
}

export function queueFilterApplies(vm, filter) {
  const key = vm.statusKey || "";
  // Running is a proven factory job; building is the queue entry's own
  // building/being-prepared state. The two filters must not be conflated.
  if (filter === "running") return isRunningVm(vm);
  if (filter === "building") return ["building", "claimed", "running"].includes(key);
  if (filter === "blocked") return isBlockedVm(vm);
  if (filter === "queued") return key === "queued";
  if (filter === "waiting") return key === "queued" || key === "waiting";
  if (filter === "done") return key === "done";
  if (filter === "bought") return key === "bought";
  return true;
}

export function matchesIndustrySearch(vm, query) {
  const words = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const haystack = `${vm.name || ""} ${vm.typeID || ""} ${vm.reason || ""} ${vm.queueID || ""} ${vm.kindLabel || ""} ${vm.statusLabel || ""} ${vm.fit || ""} ${vm.categoryName || ""}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

// The server truncates some lists (200 jobs, 60 raw, 60 buy) but reports the
// true lengths as totals.{jobs,raw,buy}. A count shown from a truncated list
// uses the total; a list that was cut says so, with both numbers.
export function totalFor(industry, key, fallback) {
  const total = intOrNull(industry && industry.totals ? industry.totals[key] : null);
  const shown = intOrNull(fallback) ?? 0;
  return total === null ? shown : Math.max(total, shown);
}

export function truncationNote(label, shown, total) {
  const shownCount = intOrNull(shown) ?? 0;
  const totalCount = intOrNull(total);
  if (totalCount === null || shownCount >= totalCount) return "";
  return `${label}: showing ${num(shownCount)} of ${num(totalCount)}`;
}

function itemName(row, typeID) {
  const name = String((row && row.name) || "").trim();
  if (name) return name;
  return typeID > 0 ? `Type ${typeID}` : "Unknown item";
}

// One view model per tile, from the real industry payload only. The second
// argument is the loaded catalog (or a category map from categoryMapFor);
// without it every tile simply has no category.
//
// Job counts per tile: `runningJobs`/`queuedJobs`/`claimedJobs`/`doneJobs`
// count only matching industry.jobs (see jobMatchesCriteria) in the slice
// sent here, by that job's own status. `plannedJobs` is kept separate: for a
// target it is the row's server-side planned graph size (`row.jobs` — every
// node in that target's expansion, queued, done and components included),
// falling back to the matching slice count; the legacy `jobs` field mirrors
// plannedJobs for older callers and must not be read as production evidence.
// `jobsComplete`/`runningKnown` say whether the sent slice can prove the
// absence of a running job (see industryJobsComplete).
export function industryViewModels(industry, categories = null) {
  const ind = industry || {};
  const queueEntries = Array.isArray(ind.queue) ? ind.queue : [];
  const targetRows = Array.isArray(ind.targets) ? ind.targets : [];
  const sentJobs = Array.isArray(ind.jobs) ? ind.jobs : null;
  const jobs = sentJobs || [];
  const jobsComplete = industryJobsComplete(ind);
  const jobsSent = sentJobs ? sentJobs.length : null;
  const declaredJobsTotal = intOrNull(ind.totals ? ind.totals.jobs : null);
  const jobsTotal = declaredJobsTotal !== null ? Math.max(declaredJobsTotal, jobsSent ?? 0) : jobsSent;
  const cmap = categories instanceof Map ? categories : (categories ? categoryMapFor(categories) : null);
  const categoryOf = (typeID) => {
    const found = cmap && typeID > 0 ? cmap.get(typeID) : null;
    return found ? { categoryID: found.id, categoryName: found.name } : { categoryID: null, categoryName: "" };
  };
  const uniqueKey = (base, counts) => {
    const seen = (counts.get(base) || 0) + 1;
    counts.set(base, seen);
    return seen === 1 ? base : `${base}#${seen}`;
  };
  const countByType = (rows) => {
    const counts = new Map();
    for (const row of rows || []) {
      const typeID = intOrNull(row && row.typeID) ?? intOrNull(row && row.itemID) ?? 0;
      if (typeID > 0) counts.set(typeID, (counts.get(typeID) || 0) + 1);
    }
    return counts;
  };
  const queueCountByType = countByType(queueEntries);
  const targetCountByType = countByType(targetRows);
  const duplicateFields = (typeID) => ({
    sameTypeQueueCount: typeID > 0 ? (queueCountByType.get(typeID) || 0) : 0,
    sameTypeTargetCount: typeID > 0 ? (targetCountByType.get(typeID) || 0) : 0,
  });
  const jobFields = (counts, plannedJobs) => {
    const planned = plannedJobs ?? counts.total;
    return {
      runningJobs: counts.running, queuedJobs: counts.queued,
      claimedJobs: counts.claimed, doneJobs: counts.done, jobsInSlice: counts.total,
      plannedJobs: planned, jobs: planned,
      jobsComplete, jobsSent, jobsTotal,
      runningKnown: counts.running > 0 || jobsComplete,
    };
  };
  const openByType = new Map();
  const anyByType = new Map();
  const queueEntryById = new Map();
  for (const entry of queueEntries) {
    const typeID = intOrNull(entry.typeID);
    const entryID = intOrNull(entry.id);
    if (entryID !== null && entryID > 0 && !queueEntryById.has(entryID)) queueEntryById.set(entryID, entry);
    if (!typeID || typeID <= 0) continue;
    if (!anyByType.has(typeID)) anyByType.set(typeID, entry);
    if (entry.status !== "done" && !openByType.has(typeID)) openByType.set(typeID, entry);
  }
  // Queue view models first, so a target can link to the exact queue tile
  // (by queueID when the target carries one), not merely the first entry
  // of its type. Duplicate targets of one type keep distinct keys built
  // from type, reason and queueID.
  const queueKeyCounts = new Map();
  const queue = queueEntries.map((entry, index) => {
    const typeID = intOrNull(entry.typeID) ?? 0;
    const { built, quantity } = queueProgress(entry);
    const status = queueStatusFor(entry.status);
    const counts = jobCountsFor(jobs, { typeID, targetTypeID: typeID, reason: "queue" });
    const entryID = intOrNull(entry.id);
    return {
      kind: "queue", kindLabel: "Build queue", ...categoryOf(typeID),
      ...jobFields(counts, counts.total), ...duplicateFields(typeID),
      key: uniqueKey(entryID !== null && entryID > 0 ? `queue:${entryID}` : `queue:index:${index}`, queueKeyCounts),
      entryID, index,
      typeID, name: itemName(entry, typeID), reason: "",
      fit: String(entry.fit || ""), setBy: String(entry.setBy || ""), why: String(entry.why || ""),
      built, quantity, baseline: intOrNull(entry.baseline) ?? 0,
      inHangar: hasField(entry, "inHangar") ? intOrNull(entry.inHangar) : null,
      hasInHangar: hasField(entry, "inHangar"),
      shortfall: quantity !== null && built !== null ? Math.max(0, quantity - built) : null,
      ratio: quantity !== null && built !== null && quantity > 0 ? built / quantity : null,
      queueEntry: null, queueEntryAny: null, queueID: entryID,
      statusKey: String(entry.status || ""), statusLabel: status.label, tone: status.tone,
      addedAt: entry.addedAt || "", row: entry,
    };
  });
  const queueVmByEntry = new Map();
  queue.forEach((vm, index) => queueVmByEntry.set(queueEntries[index], vm));
  const targetKeyCounts = new Map();
  const targets = targetRows.map((row) => {
    const typeID = intOrNull(row.typeID) ?? intOrNull(row.itemID) ?? 0;
    const { available, targetUnits } = targetStock(row);
    const reason = String(row.reason || "");
    const queueID = intOrNull(row.queueID);
    const counts = jobCountsFor(jobs, { typeID, targetTypeID: typeID, reason: reason || null });
    // Planned graph size only — see the plannedJobs note above.
    const plannedJobs = intOrNull(row.jobs) ?? counts.total;
    let queueEntry = null;
    let queueEntryAny = null;
    if (queueID !== null && queueID > 0) {
      const linked = queueEntryById.get(queueID) || null;
      if (linked && intOrNull(linked.typeID) === typeID) {
        queueEntryAny = linked;
        if (linked.status !== "done") queueEntry = linked;
      }
    }
    if (!queueEntryAny && typeID > 0) {
      queueEntry = openByType.get(typeID) || null;
      queueEntryAny = anyByType.get(typeID) || null;
    }
    const linkedQueueVm = (queueEntry && queueVmByEntry.get(queueEntry)) || (queueEntryAny && queueVmByEntry.get(queueEntryAny)) || null;
    const status = targetStatusFor({
      available, targetUnits, runningJobs: counts.running, queuedJobs: counts.queued,
      plannedJobs, jobsComplete, queueEntry,
    });
    const baseKey = typeID > 0 ? `target:${typeID}` : `target-name:${row.name || ""}`;
    const key = uniqueKey(`${baseKey}:${reason || "no-reason"}:${queueID !== null && queueID > 0 ? `queue:${queueID}` : "no-queue"}`, targetKeyCounts);
    return {
      kind: "target", kindLabel: "Stock target", ...categoryOf(typeID),
      key, typeID, name: itemName(row, typeID), reason, queueID: queueID !== null && queueID > 0 ? queueID : null,
      ...jobFields(counts, plannedJobs), ...duplicateFields(typeID),
      available, targetUnits,
      shortfall: shortfallBetween(available, targetUnits),
      ratio: available !== null && targetUnits !== null && targetUnits > 0 ? available / targetUnits : null,
      queueEntry, queueEntryAny, queueKey: linkedQueueVm ? linkedQueueVm.key : null,
      statusKey: status.key, statusLabel: status.label, tone: status.tone, row,
    };
  });
  const shortfallKeyCounts = new Map();
  const shortfallRows = (rows, kind) => (Array.isArray(rows) ? rows : []).map((row) => {
    const typeID = intOrNull(row.typeID) ?? intOrNull(row.itemID) ?? 0;
    const shortfall = shortfallOf(row);
    const counts = jobCountsFor(jobs, { typeID, targetTypeID: null, reason: null });
    return {
      kind, kindLabel: kind === "raw" ? "Raw material" : "Bought instead", ...categoryOf(typeID),
      key: uniqueKey(`${kind}:${typeID > 0 ? typeID : (row.name || "")}`, shortfallKeyCounts),
      typeID, name: itemName(row, typeID), reason: "",
      ...jobFields(counts, counts.total), ...duplicateFields(typeID),
      available: null, targetUnits: null, shortfall, ratio: null,
      queueEntry: null, queueEntryAny: null,
      statusKey: shortfall === null ? "unknown" : shortfall > 0 ? "needed" : "covered",
      statusLabel: shortfall === null ? "Unknown" : shortfall > 0 ? (kind === "raw" ? "Needed" : "To buy") : "No shortfall",
      tone: shortfall === null ? "muted" : shortfall > 0 ? "warn" : "good", row,
    };
  });
  const raw = [...shortfallRows(ind.raw, "raw"), ...shortfallRows(ind.buy, "buy")];
  return { targets, raw, queue };
}

export function sortViewModels(list, sort, tab) {
  const copy = [...list];
  const byName = (a, b) => String(a.name).localeCompare(String(b.name)) || ((a.typeID || 0) - (b.typeID || 0));
  const byRatio = (a, b) => {
    if (a.ratio === null || a.ratio === undefined) return (b.ratio === null || b.ratio === undefined) ? 0 : 1;
    if (b.ratio === null || b.ratio === undefined) return -1;
    return a.ratio - b.ratio;
  };
  const byShortfall = (a, b) => {
    if (a.shortfall === null && b.shortfall === null) return 0;
    if (a.shortfall === null) return 1;
    if (b.shortfall === null) return -1;
    return b.shortfall - a.shortfall;
  };
  if (sort === "name") copy.sort(byName);
  else if (sort === "shortages") copy.sort((a, b) => byShortfall(a, b) || byRatio(a, b) || byName(a, b));
  else if (sort === "ratio") copy.sort((a, b) => byRatio(a, b) || byShortfall(a, b) || byName(a, b));
  else if (sort === "default") {
    // Stock targets only: blocked first, then known deficits (shortfall > 0)
    // by lowest available/target ratio, then everything else. Each group
    // keeps its original order (stable), so equal ratios never reshuffle.
    // The build queue keeps its priority order untouched.
    const isTargets = tab ? tab === "targets"
      : copy.every((vm) => !vm || vm.kind === "target" || vm.kind === undefined);
    if (isTargets) {
      const rank = (vm) => (isBlockedVm(vm) ? 0 : (vm.shortfall !== null && vm.shortfall !== undefined && vm.shortfall > 0 ? 1 : 2));
      return copy
        .map((vm, index) => ({ vm, index }))
        .sort((a, b) => {
          const rankDiff = rank(a.vm) - rank(b.vm);
          if (rankDiff) return rankDiff;
          if (rank(a.vm) === 1) {
            const ratioDiff = byRatio(a.vm, b.vm);
            if (ratioDiff) return ratioDiff;
          }
          return a.index - b.index;
        })
        .map((entry) => entry.vm);
    }
  }
  return copy;
}

const filterForTab = (tab) => (tab === "targets" ? targetFilterApplies : tab === "raw" ? rawFilterApplies : queueFilterApplies);

// Only filters whose label the tab's data can honestly carry are listed:
// raw materials have no Running/Blocked signal (see isBlockedVm), so those
// chips appear on the targets and queue tabs only. Running means a matching
// factory job with status running — planned or building is not running. The
// third entry explains a chip whose shorter label needs it.
export function filterList(tab) {
  if (tab === "targets") return [
    ["all", "All"], ["running", "Running", "A factory job for this item is actually running — planned jobs do not count"],
    ["blocked", "Blocked", "Linked build-queue entry is waiting on purchases"],
    ["below", "Below target"],
    ["atTarget", "At target"], ["unknown", "Stock unknown"], ["queued", "In build queue"],
  ];
  if (tab === "raw") return [["all", "All"], ["raw", "Raw materials"], ["buy", "Bought instead"]];
  return [
    ["all", "All"], ["running", "Running", "A factory job for this item is actually running"],
    ["building", "Building", "Build-queue state building or being prepared — not proof a factory job is running"],
    ["blocked", "Blocked", "Waiting on purchases"], ["queued", "Queued"],
    ["done", "Done"], ["bought", "Bought instead"],
  ];
}

// -------------------------------------------------------------------- icons
// Every product — hulls, modules, minerals, charges alike — uses the
// dashboard's type-icon proxy; the browser never calls an image service
// directly. A type with no icon (or a failed request) gets a local monogram
// instead, via the delegated error handler in bindViewEvents, so a missing
// image is a styled fallback, never a broken-image box.
function itemIconHtml(typeID, name, { size = 64, big = false, small = false } = {}) {
  const id = Math.trunc(Number(typeID) || 0);
  const wrap = `industry-icon-wrap${big ? " big" : ""}${small ? " sm" : ""}`;
  if (id > 0) {
    return `<span class="${wrap}"><img src="/api/type-icon?typeID=${id}&amp;size=${size}" alt="" loading="lazy" data-industry-img data-industry-name="${esc(name)}"></span>`;
  }
  return `<span class="${wrap}"><span class="industry-icon-fallback" aria-hidden="true">${esc(initials(name))}</span></span>`;
}

// --------------------------------------------------------------------- tiles
function stockBar(label, part, total) {
  const pct = progressPct(part, total);
  if (pct === null) return `<span class="industry-bar is-unknown" aria-hidden="true"><i></i></span>`;
  return `<span class="industry-bar" role="progressbar" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${Math.min(part, total)}"><i style="width:${pct.toFixed(1)}%"></i></span>`;
}

function tileHead(vm) {
  const sub = [vm.kindLabel, vm.reason, vm.queueID !== null && vm.queueID !== undefined ? `queue #${vm.queueID}` : ""].filter(Boolean).join(" · ");
  return `<span class="industry-tile-head">${itemIconHtml(vm.typeID, vm.name)}<span class="industry-tile-title"><strong title="${esc(vm.name)}">${esc(vm.name)}</strong><small title="${esc(sub)}">${esc(sub)}</small></span></span>`;
}

function stateLine(vm) {
  return `<span class="industry-state"><i class="industry-dot" aria-hidden="true"></i>${esc(vm.statusLabel)}</span>`;
}

function tileFoot(left, right) {
  return `<span class="industry-tile-foot"><span title="${esc(left)}">${esc(left)}</span><span title="${esc(right)}">${esc(right)}</span></span>`;
}

function isSelected(vm) {
  return Boolean(detailSelection && detailSelection.kind === vm.kind && detailSelection.key === vm.key);
}

function targetTile(vm) {
  let numbers;
  if (vm.available !== null && vm.targetUnits !== null) {
    const right = vm.shortfall > 0 ? `Short ${num(vm.shortfall)}` : (vm.available > vm.targetUnits ? `${num(vm.available - vm.targetUnits)} over` : "At target");
    numbers = `<span class="industry-nums"><span><b>${num(vm.available)}</b> / ${num(vm.targetUnits)}</span><small>${esc(right)}</small></span>${stockBar(`${vm.name}: available of target`, vm.available, vm.targetUnits)}`;
  } else if (vm.available !== null) {
    numbers = `<span class="industry-nums"><span><b>${num(vm.available)}</b> / —</span><small>Target unknown</small></span>${stockBar(vm.name, null, null)}`;
  } else if (vm.targetUnits !== null) {
    numbers = `<span class="industry-nums"><span><b>—</b> / ${num(vm.targetUnits)}</span><small>Stock unknown</small></span>${stockBar(vm.name, null, null)}`;
  } else {
    numbers = `<span class="industry-nums"><span><b>—</b> / —</span><small>Unknown</small></span>${stockBar(vm.name, null, null)}`;
  }
  const right = vm.runningJobs > 0 ? `${num(vm.runningJobs)} running` : (vm.plannedJobs > 0 ? `${num(vm.plannedJobs)} planned` : (vm.queueEntry ? "In build queue" : ""));
  const left = vm.typeID > 0 ? `TypeID ${num(vm.typeID)}` : "";
  return `<button type="button" class="industry-tile industry-tone-${vm.tone}${isSelected(vm) ? " is-selected" : ""}" data-industry-tile data-kind="${vm.kind}" data-key="${esc(vm.key)}" aria-label="${esc(vm.name)} details">
    ${tileHead(vm)}${stateLine(vm)}${numbers}${tileFoot(left, right)}
  </button>`;
}

function shortfallTile(vm) {
  const numbers = `<span class="industry-nums"><span><b>${vm.shortfall === null ? "—" : num(vm.shortfall)}</b></span><small>Shortfall</small></span>`;
  const left = vm.typeID > 0 ? `TypeID ${num(vm.typeID)}` : "";
  const right = vm.kind === "raw" ? "Deliver to HQ" : "Buy with corp funds";
  return `<button type="button" class="industry-tile industry-tone-${vm.tone}${isSelected(vm) ? " is-selected" : ""}" data-industry-tile data-kind="${vm.kind}" data-key="${esc(vm.key)}" aria-label="${esc(vm.name)} details">
    ${tileHead(vm)}${stateLine(vm)}${numbers}${tileFoot(left, right)}
  </button>`;
}

// Every queue button carries the corporation it was rendered for
// (data-corp): handleQueueAction refuses to run it against any other
// corporation, so a stale tile or drawer can never move another corp's queue.
function queueActionsHtml(vm) {
  const entry = vm.row || {};
  const queueLength = currentIndustry && Array.isArray(currentIndustry.queue) ? currentIndustry.queue.length : 0;
  const id = esc(vm.entryID ?? entry.id ?? "");
  const corp = esc(selected);
  return `<span class="industry-queue-actions">
    <button class="btn ghost small" type="button" data-queue="up" data-id="${id}" data-corp="${corp}"${vm.index === 0 ? " disabled" : ""} title="Earlier" aria-label="Move ${esc(vm.name)} earlier">↑</button>
    <button class="btn ghost small" type="button" data-queue="down" data-id="${id}" data-corp="${corp}"${vm.index >= queueLength - 1 ? " disabled" : ""} title="Later" aria-label="Move ${esc(vm.name)} later">↓</button>
    <button class="btn ghost small" type="button" data-queue="remove" data-id="${id}" data-corp="${corp}" title="Remove" aria-label="Remove ${esc(vm.name)} from the queue">${icon("trash")}<span>Remove</span></button>
  </span>`;
}

function queueTile(vm) {
  let numbers;
  if (vm.quantity !== null && vm.built !== null) {
    const right = vm.built >= vm.quantity ? "Done" : `Left ${num(vm.quantity - vm.built)}`;
    numbers = `<span class="industry-nums"><span><b>${num(vm.built)}</b> / ${num(vm.quantity)}</span><small>${esc(right)}</small></span>${stockBar(`${vm.name}: built of requested`, vm.built, vm.quantity)}`;
  } else if (vm.quantity !== null) {
    numbers = `<span class="industry-nums"><span><b>—</b> / ${num(vm.quantity)}</span><small>Built unknown</small></span>${stockBar(vm.name, null, null)}`;
  } else {
    numbers = `<span class="industry-nums"><span><b>${vm.built === null ? "—" : num(vm.built)}</b> / —</span><small>Requested unknown</small></span>${stockBar(vm.name, null, null)}`;
  }
  const left = `#${num(vm.index + 1)}${vm.runningJobs > 0 ? ` · ${num(vm.runningJobs)} running` : ""}${vm.baseline > 0 ? ` +${num(vm.baseline)} held` : ""}`;
  const leftTitle = `#${num(vm.index + 1)} · Build queue${vm.runningJobs > 0 ? ` · ${num(vm.runningJobs)} factory job${vm.runningJobs === 1 ? "" : "s"} running` : ""}${vm.baseline > 0 ? ` · +${num(vm.baseline)} held before` : ""}${vm.fit ? ` · ${vm.fit}` : ""}${vm.setBy === "brain" ? " · the brain" : ""}`;
  return `<article class="industry-tile industry-tone-${vm.tone}${isSelected(vm) ? " is-selected" : ""}">
    <button type="button" class="industry-tile-main" data-industry-tile data-kind="queue" data-key="${esc(vm.key)}" aria-label="${esc(vm.name)} details">
      ${tileHead(vm)}${stateLine(vm)}${numbers}
    </button>
    <span class="industry-tile-bottom"><span class="industry-tile-foot-text" title="${esc(leftTitle)}">${esc(left)}</span>${queueActionsHtml(vm)}</span>
  </article>`;
}

// -------------------------------------------------------------------- detail
function kpiBox(label, value, caption = "") {
  return `<div class="drawer-kpi"><small>${esc(label)}</small><b>${esc(value)}</b>${caption ? `<small>${esc(caption)}</small>` : ""}</div>`;
}

function detailRows(rows) {
  return `<div class="detail-grid">${rows.map(([label, value]) => `<div class="detail-row"><span>${esc(label)}</span><strong>${value}</strong></div>`).join("")}</div>`;
}

function jobsForVm(vm) {
  if (!vm || !(vm.typeID > 0) || !currentIndustry || !Array.isArray(currentIndustry.jobs)) return [];
  const criteria = vm.kind === "queue"
    ? { typeID: vm.typeID, targetTypeID: vm.typeID, reason: "queue" }
    : vm.kind === "target"
      ? { typeID: vm.typeID, targetTypeID: vm.typeID, reason: vm.reason || null }
      : { typeID: vm.typeID, targetTypeID: null, reason: null };
  return currentIndustry.jobs.filter((job) => jobMatchesCriteria(job, criteria));
}

function runningJobsText(vm) {
  if (vm.runningJobs > 0) return `${num(vm.runningJobs)} running`;
  if (vm.jobsComplete) return "None running in the jobs sent here";
  return "Unknown — the jobs list sent here is truncated";
}

function queuedJobsText(vm) {
  return vm.jobsComplete ? `${num(vm.queuedJobs)} queued` : `${num(vm.queuedJobs)} queued in the jobs sent here`;
}

function plannedJobsText(vm) {
  return vm.kind === "target"
    ? `${num(vm.plannedJobs)} planned (whole plan graph for this target)`
    : `${num(vm.plannedJobs)} planned for this item in the jobs sent here`;
}

function jobsUnknownNoteHtml(vm) {
  if (vm.jobsComplete) return "";
  const sent = vm.jobsSent === null ? "the jobs sent here" : `${num(vm.jobsSent)} of ${num(vm.jobsTotal)} jobs sent here`;
  return `<p class="muted small mt-10">Running is counted only from matching jobs with status running in ${esc(sent)}. That list is cut short, so no running job there is unknown here, not proof that none is running.</p>`;
}

function duplicateNoteHtml(vm) {
  const dupQueue = vm.sameTypeQueueCount > 1;
  const dupTarget = vm.sameTypeTargetCount > 1;
  if (!dupQueue && !dupTarget) return "";
  const identity = vm.kind === "queue"
    ? `queue entry #${vm.entryID === null || vm.entryID === undefined ? "—" : num(vm.entryID)} at position #${num(vm.index + 1)}`
    : `${vm.reason || "no plan reason"}${vm.queueID ? `, queue entry #${num(vm.queueID)}` : ""}`;
  const what = dupQueue && dupTarget ? "targets and queue entries" : dupQueue ? "queue entries" : "targets";
  return `<p class="muted small mt-10">More than one of the ${esc(what)} for this type is in this payload; this drawer is ${esc(identity)}. Factory jobs carry item, target and reason but no queue-entry ID, so the jobs below are matched by item/target/reason.</p>`;
}

function jobRowsHtml(jobs) {
  const sent = currentIndustry && Array.isArray(currentIndustry.jobs) ? currentIndustry.jobs.length : jobs.length;
  const note = truncationNote("Jobs list", sent, currentIndustry ? totalFor(currentIndustry, "jobs", sent) : null);
  const noteHtml = note ? `<p class="muted small mt-10">${esc(note)}; jobs beyond the ones sent here are not listed.</p>` : "";
  if (!jobs.length) return `<p class="muted">No factory jobs for this item in the jobs sent here.${noteHtml}</p>`;
  return jobs.map((job) => `<div class="industry-row">${itemIconHtml(job.typeID ?? job.productTypeID, job.name || "", { small: true })}<strong>${esc(job.name || "")}</strong><span>${esc(job.activity || "")}</span><span>${num(job.runs)} runs · ${num(job.units)} units</span><span>${esc(STATUS[job.status] || job.status || "")}</span>${job.targetName ? `<span class="muted">for ${esc(job.targetName)}${job.reason ? ` (${esc(job.reason)})` : ""}</span>` : ""}</div>`).join("") + noteHtml;
}

function detailHtml(vm) {
  const corpName = currentCorp ? currentCorp.corporationName : "";
  const sub = [vm.kindLabel, vm.reason || "", vm.queueID !== null && vm.queueID !== undefined ? `queue #${num(vm.queueID)}` : "", vm.categoryName || "", vm.typeID > 0 ? `TypeID ${num(vm.typeID)}` : "", corpName].filter(Boolean).join(" · ");
  const hero = `<div class="industry-hero">${itemIconHtml(vm.typeID, vm.name, { size: 128, big: true })}<div><h2>${esc(vm.name)}</h2><div class="handle">${esc(sub)}</div><span class="industry-state industry-tone-${vm.tone}"><i class="industry-dot" aria-hidden="true"></i>${esc(vm.statusLabel)}</span></div></div>`;
  let body = "";
  if (vm.kind === "target") {
    const available = vm.available === null ? "—" : num(vm.available);
    const target = vm.targetUnits === null ? "—" : num(vm.targetUnits);
    const shortfall = vm.shortfall === null ? "—" : num(vm.shortfall);
    const linkedQueue = vm.queueEntry || vm.queueEntryAny || null;
    const queueProgressFor = linkedQueue ? queueProgress(linkedQueue) : null;
    const queueText = linkedQueue
      ? `${esc(linkedQueue.name || vm.name)} (queue entry #${esc(linkedQueue.id ?? "—")}): ${queueProgressFor.built === null ? "—" : num(queueProgressFor.built)} / ${queueProgressFor.quantity === null ? "—" : num(queueProgressFor.quantity)} built · ${esc(STATUS[linkedQueue.status] || linkedQueue.status || "")}`
      : "Not in the build queue";
    body = `<section><h3>${icon("target", { size: 15 })}Stock</h3>
      <div class="drawer-kpi-grid">${kpiBox("Available", available, "Physical stock at the industrial office")}${kpiBox("Target", target)}${kpiBox("Shortfall", shortfall)}</div>
      ${vm.available !== null && vm.targetUnits !== null ? `<div class="mt-10">${stockBar(`${vm.name}: available of target`, vm.available, vm.targetUnits)}</div>` : `<p class="muted small mt-10">${vm.available === null ? "Physical stock at the industrial office is not known for this item yet." : "No target is set for this item yet."}</p>`}
      ${detailRows([
        ["Plan reason", esc(vm.reason || "—")],
        ["Queue entry", vm.queueID ? esc(`#${num(vm.queueID)}`) : (linkedQueue ? esc(`#${linkedQueue.id ?? "—"}`) : "—")],
        ["Running factory jobs", esc(runningJobsText(vm))],
        ["Queued factory jobs", esc(queuedJobsText(vm))],
        ["Planned jobs in plan", esc(plannedJobsText(vm))],
        ["Build queue", queueText],
      ])}
      ${jobsUnknownNoteHtml(vm)}${duplicateNoteHtml(vm)}
      ${linkedQueue ? `<div class="actions mt-12"><button class="btn" type="button" data-industry-open-queue="${esc(vm.queueKey || `queue:${linkedQueue.id}`)}">${icon("list")}<span>Open in build queue</span></button></div>` : ""}
    </section>
    <section><h3>${icon("briefcase", { size: 15 })}Factory jobs</h3>${jobRowsHtml(jobsForVm(vm))}</section>`;
  } else if (vm.kind === "raw" || vm.kind === "buy") {
    const text = vm.kind === "raw"
      ? "Miners and PI pilots deliver these to headquarters; builders buy any shortfall."
      : "What the corporation cannot build here; builders buy it with corp funds.";
    body = `<section><h3>${icon(vm.kind === "raw" ? "ore" : "cargo", { size: 15 })}${vm.kind === "raw" ? "Raw material" : "Bought instead"}</h3>
      <div class="drawer-kpi-grid">${kpiBox("Shortfall", vm.shortfall === null ? "—" : num(vm.shortfall))}</div>
      <p class="muted small mt-10">${esc(text)}</p>
      ${detailRows([
        ["Still needed", esc(vm.shortfall === null ? "Unknown" : num(vm.shortfall))],
        ["Running factory jobs", esc(runningJobsText(vm))],
        ["Queued factory jobs", esc(queuedJobsText(vm))],
        ["Planned jobs for this item", esc(plannedJobsText(vm))],
      ])}
      <p class="muted small mt-10">A shortfall by itself is not shown as running or blocked; running above is counted only from a matching job with status running.</p>
      ${jobsUnknownNoteHtml(vm)}
    </section>`;
  } else if (vm.kind === "queue") {
    const entry = vm.row || {};
    const remaining = vm.shortfall === null ? "—" : num(vm.shortfall);
    const bar = vm.quantity !== null ? `<div class="mt-10">${stockBar(`${vm.name}: built of requested`, vm.built, vm.quantity)}</div>` : "";
    body = `<section><h3>${icon("cargo", { size: 15 })}Build queue</h3>
      <div class="drawer-kpi-grid">${kpiBox("Built", vm.built === null ? "—" : num(vm.built))}${kpiBox("Requested", vm.quantity === null ? "—" : num(vm.quantity))}${kpiBox("Remaining", remaining)}</div>
      ${bar}
      ${detailRows([
        ["State", esc(vm.statusLabel)],
        ["Queue entry", esc(`entry #${vm.entryID === null || vm.entryID === undefined ? "—" : num(vm.entryID)} · position #${num(vm.index + 1)}`)],
        ["Running factory jobs", esc(runningJobsText(vm))],
        ["Queued factory jobs", esc(queuedJobsText(vm))],
        ["Planned jobs for this item", esc(plannedJobsText(vm))],
        ["Position", esc(`#${num(vm.index + 1)}${vm.fit ? ` · ${esc(vm.fit)}` : ""}`)],
        ["Set by", vm.setBy === "brain" ? `the brain${vm.why ? ` — ${esc(vm.why)}` : ""}` : esc(vm.setBy || "dashboard")],
        ["Held before queued", vm.baseline > 0 ? esc(`+${num(vm.baseline)} already in the hangar`) : "—"],
        ["Physical stock at the industrial office", vm.hasInHangar ? (vm.inHangar === null ? "Unknown" : num(vm.inHangar)) : "—"],
        ["Added", entry.addedAt ? when(entry.addedAt) : "—"],
      ])}
      <div class="actions mt-12">${queueActionsHtml(vm)}</div>
      <p class="muted small mt-10">Queued items come first, top to bottom. What the hangar already held when this was queued is not counted: the queue builds new ones. Factory running is separate from this entry's state: it is counted only from a matching job with status running, while building or being prepared here is the build queue's own state.</p>
      ${jobsUnknownNoteHtml(vm)}${duplicateNoteHtml(vm)}
    </section>
    <section><h3>${icon("briefcase", { size: 15 })}Factory jobs</h3>${jobRowsHtml(jobsForVm(vm))}</section>`;
  }
  return `<div class="drawer-head"><strong>Item details</strong><button class="close" type="button" data-industry-close aria-label="Close" title="Close (Esc)">${icon("close", { size: 18 })}</button></div>${hero}${body}`;
}

function resolveSelection(models) {
  if (!detailSelection) return null;
  // A detail opened for one corporation must never resolve against another
  // corporation's payload, even when a queue id or typeID collides.
  if (detailSelection.corpID && detailSelection.corpID !== selected) return null;
  const all = [...models.targets, ...models.raw, ...models.queue];
  return all.find((vm) => vm.kind === detailSelection.kind && vm.key === detailSelection.key) || null;
}

function renderDetail(focusDrawer = true) {
  const root = $("drawer-root");
  if (!root || !currentIndustry) return null;
  const models = industryViewModels(currentIndustry, categoryMapFor(catalog));
  const vm = resolveSelection(models);
  if (!vm) {
    detailSelection = null;
    root.innerHTML = "";
    return null;
  }
  const previousScroll = root.querySelector(".drawer") ? root.querySelector(".drawer").scrollTop : 0;
  root.innerHTML = `<div class="drawer-backdrop" data-industry-close></div><aside class="drawer" role="dialog" tabindex="-1" aria-label="${esc(vm.name)} details">${detailHtml(vm)}</aside>`;
  const drawer = root.querySelector(".drawer");
  if (drawer) {
    drawer.scrollTop = previousScroll;
    if (focusDrawer) drawer.focus({ preventScroll: true });
  }
  return vm;
}

function closeDetail(restoreFocus = true) {
  detailSelection = null;
  const root = $("drawer-root");
  if (root) root.innerHTML = "";
  document.querySelectorAll(".industry-tile.is-selected").forEach((el) => el.classList.remove("is-selected"));
  if (restoreFocus && lastFocus && document.contains(lastFocus)) lastFocus.focus({ preventScroll: true });
  lastFocus = null;
}

function openDetail(kind, key, sourceEl) {
  if (!kind || !key) return;
  lastFocus = sourceEl || document.activeElement;
  detailSelection = { kind, key, corpID: selected };
  closeDrawer();
  document.querySelectorAll(".industry-tile.is-selected").forEach((el) => el.classList.remove("is-selected"));
  if (sourceEl) sourceEl.classList.add("is-selected");
  renderDetail(true);
}

// --------------------------------------------------------------------- paint
// Only a real problem gets a banner line: industry switched off, a planning
// problem the server reported, or a corporation with no bots to build.
// Ordinary states (jobs under way, nothing to build, a plan still being
// worked out) are already in the summary line below, so they get no banner.
export function industryAlert(industry) {
  if (!industry || !industry.enabled) {
    return { tone: "bad", title: "Industry chains are off", text: "EVEJS_PLAYER_BOTS_INDUSTRY_CHAINS=0 on this server." };
  }
  if (industry.problem) return { tone: "warn", title: "Plan problem", text: String(industry.problem) };
  if (!industry.botRun && !industry.botMembers) {
    return { tone: "warn", title: "No bot members", text: "This corporation has no bots to build queued items; its queue is a list only." };
  }
  return null;
}

function alertHtml(industry) {
  const alert = industryAlert(industry);
  if (!alert) return "";
  return `<div class="industry-alert industry-alert-${alert.tone}" role="status">${icon(alert.tone === "bad" ? "alert" : "info", { size: 15 })}<span><strong>${esc(alert.title)}</strong> — ${esc(alert.text)}</span></div>`;
}

function corpPickerHtml() {
  return `<select class="field industry-corp-select" id="industry-corp" aria-label="Corporation">${corpList.map((entry) =>
    `<option value="${entry.corporationID}"${entry.corporationID === selected ? " selected" : ""}>${esc(entry.corporationName || entry.corporationID)} (${num(entry.botCount)})</option>`).join("")}</select>`;
}

function headHtml(withAdd = false) {
  return `<header class="industry-head">
    <span class="industry-head-title">${icon("briefcase", { size: 16 })}<h1>Industry</h1></span>
    <span class="industry-head-controls">
      ${withAdd ? `<button class="btn primary small" type="button" data-industry-add-open>${icon("plus")}<span>Add to queue</span></button>` : ""}
      ${corpPickerHtml()}
      ${devToggle(prefs().developer)}
    </span>
  </header>`;
}

// One horizontally scrolling row of corporation chips, however many there
// are: the strip never grows into a second row and pushes the grid down.
function corpChipsHtml() {
  if (corpList.length <= 1) return "";
  const chip = (corp) => {
    const active = corp.corporationID === selected;
    const name = corp.corporationName || String(corp.corporationID);
    const emblem = corpLogo(corp.corporationID, 20) || `<span class="industry-corp-emblem" aria-hidden="true">${esc(initials(name))}</span>`;
    return `<button type="button" class="industry-corp-chip${active ? " active" : ""}" data-industry-corp="${corp.corporationID}" aria-pressed="${active}" aria-label="${esc(name)} (${num(corp.botCount)} pilots)">${emblem}<span class="industry-corp-name" title="${esc(name)}">${esc(name)}</span><span class="industry-corp-count">${num(corp.botCount)} pilots</span></button>`;
  };
  return `<div class="industry-corps" role="group" aria-label="Corporation">${corpList.map(chip).join("")}</div>`;
}

// One slim line of counts. It scrolls sideways rather than wrapping, so the
// grid below it always starts at the same height.
function summaryHtml(industry, models) {
  const counts = industry.counts || {};
  const knownTargets = models.targets.filter((vm) => vm.available !== null && vm.targetUnits !== null);
  const atTarget = knownTargets.filter((vm) => vm.statusKey === "atTarget").length;
  const openQueue = (industry.queue || []).filter((entry) => entry.status !== "done").length;
  const doneQueue = (industry.queue || []).filter((entry) => entry.status === "done").length;
  const part = (label, value, title = "") => `<span class="industry-summary-part"${title ? ` title="${esc(title)}"` : ""}><span class="industry-summary-label">${esc(label)}</span> <b>${value}</b></span>`;
  return `<div class="industry-summary" aria-label="Industry summary">
    ${part("Targets", num(models.targets.length))}
    ${knownTargets.length ? part("At target", `${num(atTarget)} of ${num(knownTargets.length)}`, "With known stock and target") : part("At target", "—", "Stock not known yet")}
    ${part("Under way", num((counts.running || 0) + (counts.claimed || 0)), "Running or claimed factory jobs in the full plan counts")}
    ${part("Waiting", num(counts.queued || 0), "Jobs waiting for a builder")}
    ${part("Builders", num(industry.builders || 0), "Active in the last 10 minutes")}
    ${part("Queue", `${num(openQueue)} open · ${num(doneQueue)} done`)}
    ${industry.plannedAt ? part("Planned", when(industry.plannedAt)) : part("Plan", "not yet")}
  </div>`;
}

function toolbarHtml(industry, models) {
  const list = ui.tab === "targets" ? models.targets : ui.tab === "raw" ? models.raw : models.queue;
  const applies = filterForTab(ui.tab);
  // Chip counts describe the items left after search and category, so a
  // count never promises tiles the current view cannot show.
  const base = list.filter((vm) => matchesCategory(vm, ui.category) && matchesIndustrySearch(vm, ui.search));
  const chips = filterList(ui.tab).map(([id, label, title]) => {
    const count = base.filter((vm) => applies(vm, id)).length;
    return `<button type="button" class="chip${ui.filter === id ? " on" : ""}" data-industry-filter="${id}" aria-pressed="${ui.filter === id}"${title ? ` title="${esc(title)}"` : ""}>${esc(label)} ${num(count)}</button>`;
  }).join("");
  const sortOptions = [["default", "Default order"], ["shortages", "Shortages first"], ["ratio", "Lowest stock ratio"], ["name", "Name A–Z"]]
    .map(([value, label]) => `<option value="${value}"${ui.sort === value ? " selected" : ""}>${esc(label)}</option>`).join("");
  const categories = (catalog && catalog.categories) || [];
  const categoryOptions = `<option value="0"${ui.category === 0 ? " selected" : ""}>All categories</option>${categories.map((entry) =>
    `<option value="${entry.id}"${Number(entry.id) === ui.category ? " selected" : ""}>${esc(entry.name)}</option>`).join("")}`;
  const rawShown = models.raw.filter((vm) => vm.kind === "raw").length;
  const buyShown = models.raw.length - rawShown;
  const tabs = [
    ["targets", "Stock targets", "target", models.targets.length],
    ["raw", "Raw materials", "ore", totalFor(industry, "raw", rawShown) + totalFor(industry, "buy", buyShown)],
    ["queue", "Build queue", "cargo", models.queue.length],
  ];
  let queueTools = "";
  if (ui.tab === "queue" && (industry.queue || []).length) {
    const done = (industry.queue || []).some((entry) => entry.status === "done");
    queueTools = `<span class="industry-queue-tools">
      ${done ? `<button class="btn ghost small" type="button" data-queue="clear-done" data-corp="${esc(selected)}">${icon("check")}<span>Clear finished</span></button>` : ""}
      <button class="btn ghost small" type="button" data-queue="clear" data-corp="${esc(selected)}">${icon("trash")}<span>Clear queue</span></button>
    </span>`;
  }
  return `<div class="industry-toolbar">
    <nav class="tabs industry-tabs" role="tablist" aria-label="Industry sections">${tabs.map(([id, label, iconName, count]) => `<button type="button" role="tab" data-industry-tab="${id}" class="${ui.tab === id ? "active" : ""}" aria-selected="${ui.tab === id}">${icon(iconName, { size: 15 })}<span>${esc(label)}</span><span class="tab-count">${num(count)}</span></button>`).join("")}</nav>
    <input class="field industry-search" id="industry-search" type="search" placeholder="Search items / Type ID" aria-label="Search items" value="${esc(ui.search)}">
    <select class="field industry-category" id="industry-category" aria-label="Filter by category">${categoryOptions}</select>
    <div class="chips industry-chips" role="group" aria-label="Status filter">${chips}</div>
    ${queueTools}
    <span class="grow"></span>
    <select class="field industry-sort" id="industry-sort" aria-label="Sort by">${sortOptions}</select>
  </div>`;
}

function addPanelHtml(industry) {
  return `<details class="panel industry-section" id="industry-add-panel" data-industry-add ${addOpen ? "open" : ""}>
    <summary>${icon("chevron-right", { size: 16, cls: "industry-chev" })}${icon("plus", { size: 17 })}<span>Add item or whole fit</span><span class="muted small">At most ${num(industry.maxQueue || 20)} open items</span></summary>
    <div class="panel-body">
      <form class="subform" id="industry-add">
        <span id="industry-picker">${pickerHtml()}</span>
        <input class="field" id="industry-add-qty" name="quantity" type="number" min="1" max="100000" value="${esc(addQty)}" required style="max-width:8rem" aria-label="Quantity">
        <button class="btn primary" type="submit">${icon("plus")}<span>Add to queue</span></button>
      </form>
      <form class="subform" id="industry-fit">
        <span id="industry-fit-picker">${fitPickerHtml()}</span>
        <input class="field" id="industry-fit-qty" name="quantity" type="number" min="1" max="50" value="${esc(fitQty)}" required style="max-width:6rem" aria-label="Copies">
        <button class="btn ghost" type="submit">${icon("ship")}<span>Queue whole fit</span></button>
      </form>
      <p class="muted small mt-4">At most ${num(industry.maxQueue || 20)} open items. Queued items come first, top to bottom; finished items stay in the corporation hangar at headquarters (Industry) and are never sold. What the hangar already held when you queued an item is not counted: the queue builds new ones.</p>
    </div>
  </details>`;
}

function gridHtml(models, visible) {
  if (!visible.length) {
    return `<section class="industry-grid" aria-label="Items"><div class="empty-state industry-empty">${icon("search", { size: 34 })}<strong>No matching items</strong><span>Try another search or filter.</span><button class="btn small" type="button" data-industry-clear>Clear filters</button></div></section>`;
  }
  if (ui.tab === "raw") {
    const group = (kind, title, iconName) => {
      const items = visible.filter((vm) => vm.kind === kind);
      if (!items.length) return "";
      return `<h3 class="section-title industry-group-title">${icon(iconName, { size: 16 })}${esc(title)} <span class="muted small">${num(items.length)}</span></h3><div class="industry-grid">${items.map(shortfallTile).join("")}</div>`;
    };
    return `<section aria-label="Raw materials">${group("raw", "Raw materials needed", "ore")}${group("buy", "Bought instead", "cargo")}</section>`;
  }
  const renderTile = ui.tab === "targets" ? targetTile : queueTile;
  return `<section class="industry-grid" aria-label="Items">${visible.map(renderTile).join("")}</section>`;
}

function noteHtml(models, visible, industry) {
  const basis = ui.tab === "targets"
    ? "Available / Target · Physical stock at the industrial office"
    : ui.tab === "raw" ? "Shortfall only" : "Built / Requested";
  let total = ui.tab === "targets" ? models.targets.length : models.queue.length;
  const notes = [];
  if (ui.tab === "raw") {
    const rawShown = models.raw.filter((vm) => vm.kind === "raw").length;
    const buyShown = models.raw.length - rawShown;
    total = totalFor(industry, "raw", rawShown) + totalFor(industry, "buy", buyShown);
    notes.push(
      truncationNote("Raw materials list", rawShown, industry && industry.totals ? industry.totals.raw : null),
      truncationNote("Bought instead list", buyShown, industry && industry.totals ? industry.totals.buy : null),
    );
  }
  const extra = notes.filter(Boolean).join(" · ");
  return `<p class="muted small industry-note">Showing ${num(visible.length)} / ${num(total)} · ${esc(basis)} · Select an item for details${extra ? ` · ${esc(extra)}` : ""}</p>`;
}

function sectionPanel(id, iconName, title, countText, body) {
  return `<details class="panel industry-section" data-industry-section="${esc(id)}" ${openSections.has(id) ? "open" : ""}>
    <summary>${icon("chevron-right", { size: 16, cls: "industry-chev" })}${icon(iconName, { size: 17 })}<span>${esc(title)}</span>${countText ? `<span class="muted small">${esc(countText)}</span>` : ""}</summary>
    <div class="panel-body">${body}</div>
  </details>`;
}

function lowerSectionsHtml(industry) {
  const jobRows = (industry.jobs || []).filter((job) => job.status !== "done" || prefs().developer).slice(0, 80);
  const jobsBody = jobRows.length ? jobRows.map((job) => `<div class="industry-row">${itemIconHtml(job.typeID, job.name || "", { small: true })}<strong>${esc(job.name || "")}</strong><span>${esc(job.activity || "")}</span><span>${num(job.runs)} runs · ${num(job.units)} units</span><span>${esc(STATUS[job.status] || job.status || "")}</span>${job.targetName ? `<span class="muted">for ${esc(job.targetName)}${job.reason ? ` (${esc(job.reason)})` : ""}</span>` : ""}</div>`).join("") : `<p class="muted">No open jobs.</p>`;
  let needsHtml = "";
  if (industry.botRun) {
    const needs = (industry.needs || []).map((row) => `<div class="industry-row">${itemIconHtml(row.typeID, row.name || "", { small: true })}<strong>${esc(row.name)}</strong><span>${num(row.units)} units</span></div>`).join("") || `<p class="muted">Nothing needed.</p>`;
    const shortlist = (industry.shortlist || []).map((row) => `<div class="industry-row">${itemIconHtml(row.typeID, row.name || "", { small: true })}<strong>${esc(row.name)}</strong><span>${Math.round((row.margin || 0) * 100)}% margin</span><span>${num(row.unitCost)} unit cost</span></div>`).join("") || `<p class="muted">Not priced yet.</p>`;
    needsHtml = sectionPanel("needs", "users", "Needed & profitable products", "", `<div class="grid-2 top"><div><h3 class="section-title">${icon("users", { size: 15 })}Needed</h3><p class="muted small mb-8">Ships and modules on its pilots' ladders, still to build.</p>${needs}</div><div><h3 class="section-title">${icon("target", { size: 15 })}Profitable products</h3><p class="muted small mb-8">The brain picks from these when nothing is needed.</p>${shortlist}</div></div>`);
  }
  const historyBody = (industry.history || []).length
    ? `<ul>${industry.history.map((row) => `<li><span class="muted small">${when(row.at)}</span> ${esc(row.message)}</li>`).join("")}</ul>`
    : `<p class="muted">Nothing yet.</p>`;
  // industry.sold is the plan's listSellOrder successes: items listed for
  // sale, not confirmed sales or revenue, so the section reads "Listed".
  const listedBody = (industry.sold || []).length
    ? industry.sold.map((row) => `<div class="industry-row">${itemIconHtml(row.typeID, row.name || "", { small: true })}<strong>${esc(row.name)}</strong><span>${num(row.quantity)} listed</span><span>${typeof row.price === "number" && Number.isFinite(row.price) ? num(Math.round(row.price)) : "—"}</span></div>`).join("")
    : `<p class="muted">Nothing listed yet.</p>`;
  const sentJobs = (industry.jobs || []).length;
  const totalJobs = totalFor(industry, "jobs", sentJobs);
  const jobsCount = `${num(jobRows.length)} shown of ${num(totalJobs)} jobs${sentJobs < totalJobs ? ` (server sent first ${num(sentJobs)})` : ""} · deepest first: reactions and components, invention, then the product`;
  return `${sectionPanel("jobs", "briefcase", "Jobs", jobsCount, jobsBody)}
    ${needsHtml}
    <div class="grid-2 top">
      ${sectionPanel("history", "history", "Plan log", "", historyBody)}
      ${sectionPanel("sold", "list", "Listed", "Doctrine and profit items listed at headquarters.", listedBody)}
    </div>`;
}

function paint() {
  const industry = currentIndustry;
  if (!industry || !currentCorp) return;
  const models = industryViewModels(industry, categoryMapFor(catalog));
  const list = ui.tab === "targets" ? models.targets : ui.tab === "raw" ? models.raw : models.queue;
  const applies = filterForTab(ui.tab);
  const visible = sortViewModels(
    list.filter((vm) => applies(vm, ui.filter) && matchesCategory(vm, ui.category) && matchesIndustrySearch(vm, ui.search)),
    ui.sort,
    ui.tab,
  );
  const html = `<div class="industry-page">
    ${headHtml(true)}
    ${corpChipsHtml()}
    ${alertHtml(industry)}
    ${summaryHtml(industry, models)}
    ${toolbarHtml(industry, models)}
    ${ui.tab === "queue" ? addPanelHtml(industry) : ""}
    ${gridHtml(models, visible)}
    ${noteHtml(models, visible, industry)}
    ${lowerSectionsHtml(industry)}
    <p class="muted small">For the love of the Emperor, please open an issue on the linked GitHub if something is not working as intended, rather than reporting it in Discord.</p>
    ${prefs().developer ? devBlock("Raw industry overview", industry) : ""}
  </div>`;
  const view = $("view");
  // A live refresh must not move the reader: keep page scroll and the
  // corporation strip's sideways scroll where they were.
  const scrollY = typeof window !== "undefined" ? window.scrollY : 0;
  const strip = view ? view.querySelector(".industry-corps") : null;
  const stripScroll = strip ? strip.scrollLeft : 0;
  replaceKeepingFocus(view, html);
  const nextStrip = view ? view.querySelector(".industry-corps") : null;
  if (nextStrip && stripScroll) nextStrip.scrollLeft = stripScroll;
  if (typeof window !== "undefined" && window.scrollTo && Math.abs((window.scrollY || 0) - scrollY) > 1) window.scrollTo(0, scrollY);
  if (detailSelection) renderDetail(false);
}

function isIndustryRoute() {
  try {
    const hash = String((typeof location !== "undefined" && location.hash) || "");
    return !hash || hash === "#industry" || hash.startsWith("#industry/");
  } catch (_) { return true; }
}

async function draw() {
  const seq = ++loadSeq;
  const ctx = ctxRef;
  if (!ctx || !ctx.store) return;
  const current = () => seq === loadSeq && isIndustryRoute();
  // Opened straight from a link, the page can draw before the summary has
  // loaded: wait for it, or the corporation list is empty.
  if (!ctx.store.summary && typeof ctx.loadSummary === "function") {
    try { await ctx.loadSummary(); } catch (_) { /* shown as no corporations */ }
    if (!current()) return;
  }
  const list = corporations(ctx.store);
  corpList = list;
  if (!selected || !list.some((corp) => corp.corporationID === selected)) selected = Number(prefs().industryCorp) || (list[0] && list[0].corporationID) || 0;
  if (!list.some((corp) => corp.corporationID === selected) && list[0]) selected = list[0].corporationID;
  const corp = list.find((entry) => entry.corporationID === selected) || null;
  if (!corp) {
    if (!current()) return;
    currentCorp = null;
    currentIndustry = null;
    $("view").innerHTML = `<div class="industry-page">${headHtml()}${emptyState("briefcase", "No corporations yet", "Corporations appear once bots join them.")}</div>`;
    return;
  }
  const corpID = corp.corporationID;
  currentCorp = corp;
  const [detail] = await Promise.all([getJSON(`/api/corporation?corporationID=${corpID}`), loadCatalog()]);
  // A newer draw (quick corporation switch, refresh, or navigating away and
  // back) owns the page now: this older answer must not paint over it.
  if (!current() || selected !== corpID) return;
  const defaults = { enabled: false, queue: [], jobs: [], counts: {}, targets: [], raw: [], buy: [], history: [], sold: [], needs: [], shortlist: [], fits: [] };
  currentIndustry = { ...defaults, ...(detail.industry || {}) };
  corpFitList = currentIndustry.fits || [];
  paint();
}

async function run(action, args, confirmText, corpID = selected) {
  if (commandInFlight) {
    toast("Another industry action is already running.", "bad");
    return;
  }
  if (!corpID || corpID !== selected) {
    toast("Corporation changed — action cancelled.", "bad");
    return;
  }
  commandInFlight = true;
  try {
    if (confirmText && !(await confirmDialog("Confirm", confirmText, "Yes"))) return;
    if (corpID !== selected) {
      toast("Corporation changed — action cancelled.", "bad");
      return;
    }
    try {
      const result = await corpCommand(corpID, action, args);
      toast(result.message, result.success === false ? "bad" : "good");
    } catch (error) { toast(error.message, "bad"); }
    if (corpID === selected) await draw();
  } finally {
    commandInFlight = false;
  }
}

function handleQueueAction(button) {
  const kind = button.dataset.queue;
  const entryID = Number(button.dataset.id) || 0;
  const corpID = Number(button.dataset.corp) || 0;
  if (!corpID || corpID !== selected) {
    toast("Corporation changed — action cancelled.", "bad");
    return;
  }
  if (kind === "up" || kind === "down") return void run("industry-queue-move", { entryID, direction: kind }, undefined, corpID);
  if (kind === "remove") return void run("industry-queue-remove", { entryID }, undefined, corpID);
  if (kind === "clear-done") return void run("industry-queue-clear", { onlyDone: true }, undefined, corpID);
  if (kind === "clear") return void run("industry-queue-clear", {}, "Clear this corporation's whole build queue? Jobs already running finish.", corpID);
  return undefined;
}

function selectCorp(id) {
  selected = Number(id) || 0;
  pick.category = 0; pick.group = 0; pick.typeID = 0;
  fitPick.group = ""; fitPick.hull = 0; fitPick.key = "";
  addQty = "1"; fitQty = "1";
  ui.search = ""; ui.filter = "all"; ui.category = 0;
  detailSelection = null; lastFocus = null;
  const root = $("drawer-root");
  if (root) root.innerHTML = "";
  try { setPref("industryCorp", selected); } catch (_) { /* per-viewer only */ }
  const wanted = selected;
  void draw().then(() => {
    if (selected !== wanted) return;
    const card = document.querySelector(`[data-industry-corp="${wanted}"]`);
    if (card) card.focus({ preventScroll: true });
    else refocus("#industry-corp");
  });
}

function refocus(selector) {
  const el = document.querySelector(selector);
  if (el) el.focus({ preventScroll: true });
}

function onViewClick(event) {
  const target = event.target;
  if (!target.closest) return;
  const queueBtn = target.closest("[data-queue]");
  if (queueBtn) return void handleQueueAction(queueBtn);
  if (target.closest("[data-industry-add-open]")) {
    ui.tab = "queue"; ui.filter = "all"; addOpen = true;
    paint();
    refocus('#industry-add-panel select[data-pick="category"]');
    return;
  }
  if (target.closest("[data-industry-clear]")) {
    ui.search = ""; ui.filter = "all"; ui.sort = "default"; ui.category = 0;
    paint();
    refocus("#industry-search");
    return;
  }
  const tabBtn = target.closest("[data-industry-tab]");
  if (tabBtn) {
    ui.tab = tabBtn.dataset.industryTab;
    ui.filter = "all";
    paint();
    refocus(`[data-industry-tab="${ui.tab}"]`);
    return;
  }
  const filterBtn = target.closest("[data-industry-filter]");
  if (filterBtn) {
    ui.filter = filterBtn.dataset.industryFilter;
    paint();
    refocus(`[data-industry-filter="${ui.filter}"]`);
    return;
  }
  const corpBtn = target.closest("[data-industry-corp]");
  if (corpBtn) return void selectCorp(corpBtn.dataset.industryCorp);
  const tile = target.closest("[data-industry-tile]");
  if (tile) openDetail(tile.dataset.kind, tile.dataset.key, tile);
}

function onViewChange(event) {
  const target = event.target;
  if (target.id === "industry-corp") return void selectCorp(target.value);
  if (target.id === "industry-sort") {
    ui.sort = target.value;
    paint();
    refocus("#industry-sort");
    return;
  }
  if (target.id === "industry-category") {
    ui.category = Number(target.value) || 0;
    paint();
    refocus("#industry-category");
    return;
  }
  // Named apart from the module's item pick: a local "pick" here hid it, so
  // the category dropdown wrote onto this select and never moved on.
  const kind = target.dataset && target.dataset.pick;
  if (kind) {
    const value = Number(target.value) || 0;
    if (kind === "category") { pick.category = value; pick.group = 0; pick.typeID = 0; }
    if (kind === "group") { pick.group = value; pick.typeID = 0; }
    if (kind === "item") { pick.typeID = value; return; }
    const span = $("industry-picker");
    if (span) span.innerHTML = pickerHtml();
    return;
  }
  const fitKind = target.dataset && target.dataset.fit;
  if (fitKind) {
    if (fitKind === "group") { fitPick.group = target.value; fitPick.hull = 0; fitPick.key = ""; }
    if (fitKind === "hull") { fitPick.hull = target.value; fitPick.key = ""; }
    if (fitKind === "key") { fitPick.key = target.value; return; }
    const span = $("industry-fit-picker");
    if (span) span.innerHTML = fitPickerHtml();
  }
}

function onViewInput(event) {
  const target = event.target;
  if (target.id === "industry-search") { ui.search = target.value; paint(); }
  else if (target.id === "industry-add-qty") addQty = target.value;
  else if (target.id === "industry-fit-qty") fitQty = target.value;
}

function onViewSubmit(event) {
  const form = event.target;
  if (form.id === "industry-add") {
    event.preventDefault();
    if (!pick.typeID) return toast("Choose a category, a group and an item.", "bad");
    void run("industry-queue-add", { item: String(pick.typeID), quantity: Number(new FormData(form).get("quantity")) || 1 });
  } else if (form.id === "industry-fit") {
    event.preventDefault();
    if (!fitPick.key) return toast("Choose a ship class, a ship and a fit.", "bad");
    void run("industry-queue-fit", { fitKey: fitPick.key, quantity: Number(new FormData(form).get("quantity")) || 1 });
  }
}

function onDrawerClick(event) {
  const target = event.target;
  if (!target.closest) return;
  if (target.closest("[data-industry-close]")) return void closeDetail();
  const queueBtn = target.closest("[data-queue]");
  if (queueBtn) return void handleQueueAction(queueBtn);
  const openQueue = target.closest("[data-industry-open-queue]");
  if (openQueue) {
    // The button carries the linked queue tile's full key, so duplicate
    // entries of one type open their own drawer, not the first of that type.
    const queueKey = String(openQueue.dataset.industryOpenQueue || "");
    ui.tab = "queue"; ui.filter = "all";
    detailSelection = { kind: "queue", key: queueKey.startsWith("queue:") ? queueKey : `queue:${queueKey}`, corpID: selected };
    paint();
    const drawer = $("drawer-root") && $("drawer-root").querySelector(".drawer");
    if (drawer) drawer.focus({ preventScroll: true });
  }
}

function onViewToggle(event) {
  const el = event.target;
  if (!el || !el.dataset) return;
  if (el.id === "industry-add-panel") addOpen = Boolean(el.open);
  const section = el.dataset.industrySection;
  if (!section) return;
  if (el.open) openSections.add(section);
  else openSections.delete(section);
}

function onImageError(event) {
  const img = event.target;
  if (!img || img.tagName !== "IMG" || !img.hasAttribute("data-industry-img")) return;
  const span = document.createElement("span");
  span.className = "industry-icon-fallback";
  span.setAttribute("aria-hidden", "true");
  span.textContent = initials(img.dataset.industryName || "");
  img.replaceWith(span);
}

function bindViewEvents() {
  // Bound once on the persistent #view and drawer root, like the Ship
  // roadmap: re-renders replace the inside, never these elements. Every
  // listener for this page is registered here and nowhere else, so a
  // re-render can never stack a second copy.
  if (viewBound) return;
  const view = $("view");
  if (!view) return;
  viewBound = true;
  view.addEventListener("click", onViewClick);
  view.addEventListener("change", onViewChange);
  view.addEventListener("input", onViewInput);
  view.addEventListener("submit", onViewSubmit);
  view.addEventListener("toggle", onViewToggle, true);
  view.addEventListener("error", onImageError, true);
  const root = $("drawer-root");
  if (root) {
    root.addEventListener("click", onDrawerClick);
    root.addEventListener("error", onImageError, true);
  }
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !detailSelection) return;
    const dialog = $("dialog");
    if (dialog && dialog.open) return;
    if (document.querySelector(".palette")) return;
    closeDetail();
  });
}

export async function render(ctx) {
  ctxRef = ctx;
  bindViewEvents();
  ctx.setCrumbs([{ label: "Industry", href: "#industry" }]);
  const param = ctx.param && Number(ctx.param) ? Number(ctx.param) : 0;
  if (param && param !== selected) {
    detailSelection = null;
    const root = $("drawer-root");
    if (root) root.innerHTML = "";
  }
  if (param) selected = param;
  await draw();
}
