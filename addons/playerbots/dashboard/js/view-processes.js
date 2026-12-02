// Processes: what carries the bots, at a glance. Overview (the default) is a
// set of tiles that glow by state with one number each; Advanced lists every
// part line by line with all its numbers. Refreshes every 3 s while open.

import { getJSON } from "./api.js";
import { $, esc, icon, num, pageHead, notice, sparkline, rel, verdict, devBlock, devToggle } from "./ui.js";
import { prefs } from "./prefs.js";

const REFRESH_MS = 3_000;
const HISTORY = 40;
const history = new Map(); // node id -> [first metric value]
let timer = null;
let last = null;
let devListenerBound = false;
let mode = "overview";
try { mode = localStorage.getItem("playerbots.processes.mode") === "advanced" ? "advanced" : "overview"; } catch { mode = "overview"; }

const KIND_LABEL = { process: "process", thread: "thread", container: "container", module: "part" };
const STATE_LABEL = { ok: "running", busy: "busy", idle: "idle", down: "down" };
// What each tile shows: its icon, its headline number, and a short label.
const TILE = {
  server: { icon: "cpu", metric: "loop p95", label: "game loop delay" },
  director: { icon: "briefcase", metric: "working", label: "pilots working" },
  "director-planner": { icon: "list", metric: "ready", label: "idle pilots ready" },
  scheduler: { icon: "clock", metric: "steps/min", label: "steps a minute" },
  space: { icon: "ship", metric: "in space", label: "bots in space" },
  threats: { icon: "shield", metric: "sighted", label: "big ships sighted" },
  compute: { icon: "layers", metric: "threads", label: "threads" },
  saves: { icon: "inbox", metric: null, label: "saves every 2 s" },
  brain: { icon: "brain", metric: "replies", label: "replies in local" },
  addon: { icon: "bolt", metric: null, label: "dashboard and add-on cycle" },
  territory: { icon: "world", metric: null, label: "intel map" },
};

function flatten(nodes, out = []) {
  for (const item of nodes || []) { out.push(item); flatten(item.children, out); }
  return out;
}

function remember(nodes) {
  for (const item of flatten(nodes)) {
    const first = (item.metrics || []).find((m) => Number.isFinite(Number(m.value)));
    if (!first) continue;
    const list = history.get(item.id) || [];
    list.push(Number(first.value));
    while (list.length > HISTORY) list.shift();
    history.set(item.id, list);
  }
}

function metricValue(item, label) {
  const found = (item.metrics || []).find((m) => m.label === label);
  return found ? found : null;
}

function valueHtml(m) {
  const n = Number(m.value);
  return Number.isFinite(n) ? `${num(n)}${m.unit ? `<small>${esc(m.unit)}</small>` : ""}` : esc(m.value);
}

// ------------------------------------------------------------- overview
function tile(item, big = false) {
  const spec = TILE[item.id] || { icon: "activity", metric: null, label: "" };
  const headline = spec.metric ? metricValue(item, spec.metric) : null;
  return `<div class="ptile state-${esc(item.state)}${big ? " ptile-big" : ""}" title="${esc(item.why || "")}">
    <div class="ptile-top"><span class="ptile-icon">${icon(spec.icon, { size: 18 })}</span><span class="ptile-name">${esc(item.name)}</span><span class="ptile-dot" aria-label="${esc(STATE_LABEL[item.state] || item.state)}"></span></div>
    <div class="ptile-value">${headline ? valueHtml(headline) : `<span class="ptile-word">${esc(STATE_LABEL[item.state] || item.state)}</span>`}</div>
    <div class="ptile-label">${esc(headline ? spec.label : spec.label || "")}</div>
    <p class="ptile-why">${esc(item.why || "")}</p>
  </div>`;
}

function overviewHtml(data) {
  const all = flatten(data.tree);
  const server = data.tree.find((n) => n.id === "server");
  const inside = server ? flatten(server.children) : [];
  const outside = data.tree.filter((n) => n.id !== "server");
  const busy = all.filter((n) => n.state === "busy");
  const down = all.filter((n) => n.state === "down");
  const head = down.length
    ? verdict("bad", `${down.length} part${down.length === 1 ? " is" : "s are"} down`, down.map((n) => `${n.name}: ${n.why}`).join(" "))
    : busy.length
      ? verdict("warn", `Running; ${busy.length} part${busy.length === 1 ? " is" : "s are"} busy`, busy.map((n) => n.name).join(", ") + ".")
      : verdict("good", "Everything is running smoothly", server ? server.why : "");
  return `${head}
    <div class="pgroup"><div class="pgroup-head">${icon("cpu", { size: 16 })}EveJS server<span>one game thread, with these parts</span></div>
      <div class="ptiles">${server ? tile(server, true) : ""}${inside.map((n) => tile(n)).join("")}</div></div>
    <div class="pgroup"><div class="pgroup-head">${icon("layers", { size: 16 })}Containers<span>separate processes next to the server</span></div>
      <div class="ptiles">${outside.map((n) => tile(n)).join("")}</div></div>`;
}

// ------------------------------------------------------------- advanced
function box(item) {
  const spark = history.get(item.id) || [];
  const first = (item.metrics || []).find((m) => Number.isFinite(Number(m.value)));
  return `<li class="ptree-item">
    <div class="ptree-box state-${esc(item.state)}">
      <div class="ptree-head"><span class="ptree-dot" aria-hidden="true"></span><strong>${esc(item.name)}</strong>
        <span class="ptree-kind">${esc(KIND_LABEL[item.kind] || item.kind)}</span><span class="ptree-state">${esc(STATE_LABEL[item.state] || item.state)}</span></div>
      <p class="ptree-why">${esc(item.why || "")}</p>
      ${(item.metrics || []).length ? `<div class="ptree-metrics">${item.metrics.map((m) => `<span><em>${esc(m.label)}</em>${valueHtml(m)}</span>`).join("")}</div>` : ""}
      ${spark.length > 1 && first ? `<div class="ptree-spark" title="${esc(first.label)}, last ${spark.length} readings">${sparkline(spark, { width: 180, height: 22 })}</div>` : ""}
    </div>
    ${(item.children || []).length ? `<ul class="ptree">${item.children.map(box).join("")}</ul>` : ""}
  </li>`;
}

function draw(data) {
  const host = $("ptree-host");
  if (!host) return;
  if (!data || !Array.isArray(data.tree)) { host.innerHTML = notice("The server did not send the process view.", ""); return; }
  last = data;
  remember(data.tree);
  host.innerHTML = (mode === "advanced"
    ? `<ul class="ptree ptree-root">${data.tree.map(box).join("")}</ul>`
    : overviewHtml(data)) + (prefs().developer ? devBlock("Raw process data", data) : "");
  const stamp = $("ptree-stamp");
  if (stamp) stamp.textContent = `Updated ${rel(data.at)}`;
}

async function refresh() {
  if (!$("ptree-host")) { clearInterval(timer); timer = null; return; }
  if (document.hidden) return;
  try { draw(await getJSON("/api/processes")); } catch (error) {
    const host = $("ptree-host");
    if (host && !last) host.innerHTML = notice(`Could not load the process view: ${esc(error.message)}`, "");
  }
}

function setMode(next) {
  mode = next;
  try { localStorage.setItem("playerbots.processes.mode", mode); } catch { /* per-visit only */ }
  for (const button of document.querySelectorAll("[data-pmode]")) button.setAttribute("aria-pressed", String(button.dataset.pmode === mode));
  if (last) draw(last);
}

export async function render(ctx) {
  ctx.setCrumbs([{ label: "Processes", href: "#processes" }]);
  const actions = `<span class="head-actions"><span class="seg" role="group" aria-label="View">
      <button type="button" data-pmode="overview" aria-pressed="${mode === "overview"}">Overview</button>
      <button type="button" data-pmode="advanced" aria-pressed="${mode === "advanced"}">Advanced</button></span>
    ${devToggle(prefs().developer)}<span class="muted" id="ptree-stamp">${last ? `Updated ${esc(rel(last.at))}` : "Loading…"}</span></span>`;
  $("view").innerHTML = `${pageHead("cpu", "Processes", "What carries the bots, how busy each part is, and why. Updates every 3 seconds.", actions)}
    <div id="ptree-host">${icon("refresh")} Loading…</div>`;
  for (const button of document.querySelectorAll("[data-pmode]")) button.addEventListener("click", () => setMode(button.dataset.pmode));
  if (!devListenerBound) {
    devListenerBound = true;
    document.addEventListener("playerbots:developer", () => { if ($("ptree-host") && last) draw(last); });
  }
  if (last) draw(last);
  await refresh();
  if (!timer) timer = setInterval(refresh, REFRESH_MS);
}
