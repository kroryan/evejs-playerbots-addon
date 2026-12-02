"use strict";

// Corporation industry chains: bot corporations plan and build the full
// production tree, T1 to capitals, the way a player industrial corp does.
//
// Planning (per bot-run corporation with a headquarters office):
//   - Demand comes from the corp's own pilots first: the hulls, modules and
//     drones of the ship ladder rungs its members fly, kept stocked so losses
//     can be replaced. Then profit: a rotating sample of everything buildable
//     is priced (product value against the cost of its whole input tree) and
//     the best margin is added.
//   - Each target is expanded by playerBotIndustryGraph into jobs, deepest
//     first (reactions, components, invention, then the product), netted
//     against what the corporation already holds at headquarters.
//   - What the tree needs but nobody builds (minerals, planetary goods, moon
//     materials, gas, salvage, datacores, relics) is the corp's raw demand.
//     Miners and PI pilots deliver to headquarters while there is demand
//     (playerBotCorpDepositRuntime), gatherers fill the rest, and builders buy
//     any shortfall on the market.
//
// Building (industry pilots, operation kind "industry-chain"):
//   - The builder works docked at headquarters, from corporation hangar
//     division 3 (Industry), with corporation-owned blueprints, paying job
//     fees from the master wallet. It gets the Factory Manager role and that
//     wallet's take role.
//   - Full science: originals are bought and researched (material efficiency
//     first), copied for invention, and T2/T3 copies are invented from
//     datacores or ancient relics.
//   - Inputs come from the corp's hangars first; the rest is bought with a
//     corp advance (or the builder's own ISK) and filed in division 3.
//   - Jobs run through the server's normal industry authority. Bot jobs are
//     finished early by EVEJS_PLAYER_BOTS_INDUSTRY_SPEED (default 10x), so the
//     chains keep moving; player jobs are untouched.
//   - Finished targets are listed for sale at headquarters from the corp
//     hangar: doctrine items near cost (members buy their replacements
//     there), profit items at market value.
//
// Anything the corp cannot build where it is (a reaction or capital with no
// suitable facility, a blueprint nobody sells) is remembered for a day and
// bought instead.

const TABLE = "playerBots";
const ROW_PREFIX = "_playerBotIndustryChain_";
const INDUSTRY_DIVISION = 3;
const WALLET_DIVISION = 1;
const FLAG_CORP_HANGAR_1 = 115;
const REPLAN_MS = 30 * 60_000;
const IDLE_REPLAN_MS = 10 * 60_000;
const UNBUILDABLE_MS = 24 * 60 * 60_000;
const MAX_JOBS_PER_PLAN = 60;
const MAX_TARGETS = 6;
const DOCTRINE_SHARE = 0.2;
const PROFIT_SAMPLE = 20;
const MIN_MARGIN = 0.12;
const CORP_BUDGET_SHARE = 0.3;
const JOBS_PER_OPERATION = 6;
const STEP_MS = 5_000;
const WAIT_MS = 60_000;
const PRICE_CACHE_MS = 15 * 60_000;
const TARGET_ME = 10;
const RESEARCH_LEVELS_PER_JOB = 5;
const BUILDER_ROLES = 1024n | 134217728n; // Factory Manager | Account take (master wallet)

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  graph: lazy("./playerBotIndustryGraph"),
  industry: lazy("../industry/industryRuntimeState"),
  itemStore: lazy("../inventory/itemStore"),
  registry: lazy("../inventory/itemTypeRegistry"),
  economy: lazy("./playerBotEconomyRuntime"),
  trade: lazy("./playerBotTradeRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  bots: lazy("./playerBotRuntime"),
  corporations: lazy("../corporation/corporationState"),
  corpRuntime: lazy("../corporation/corporationRuntimeState"),
  corpWallet: lazy("../corporation/corpWalletState"),
  hangars: lazy("./playerBotCorpHangarRuntime"),
  deposit: lazy("./playerBotCorpDepositRuntime"),
  character: lazy("../character/characterState"),
  operations: lazy("./playerBotOperationRuntime"),
  account: (() => {
    let service = null;
    return () => {
      if (!service) {
        const AccountService = require("../account/accountService");
        service = new AccountService();
      }
      return service;
    };
  })(),
};

let repo = null;
const memory = { plans: null, prices: new Map(), profitCursor: 0, demand: new Map(), noPlan: new Map(), builders: new Map() };

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function speed() {
  // Faster jobs for bots need GM assistance (dashboard switch, off by default).
  let gm = false;
  try { gm = require("./playerBotConfigurationRuntime").getSettings().gmAssistEnabled === true; } catch (_) { gm = false; }
  if (!gm) return 1;
  const value = Number(process.env.EVEJS_PLAYER_BOTS_INDUSTRY_SPEED);
  return Number.isFinite(value) && value >= 1 ? Math.min(1000, value) : 10;
}

function enabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_INDUSTRY_CHAINS || "1").trim() !== "0";
}

// ---------------------------------------------------------------- storage

function store() {
  if (!repo) {
    repo = require("../../gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true });
    repo.ensureTable(TABLE);
  }
  return repo;
}

// One row per corporation, the same layout as industry cycle records.
function readPlans() {
  memory.plans ||= {};
  return memory.plans;
}

function savePlan(plan) {
  readPlans()[String(plan.corporationID)] = plan;
  const result = store().write(TABLE, `/${ROW_PREFIX}${plan.corporationID}`, { playerBotIndustryChain: plan });
  if (result && result.success === false) {
    require("../../utils/logger").warn(`[PlayerBots] Industry plan for ${plan.corporationID} was not saved: ${result.errorMsg || "write failed"}`);
  }
}

function getPlan(corporationID) {
  const key = String(positive(corporationID));
  const plans = readPlans();
  if (!(key in plans)) {
    const result = store().read(TABLE, `/${ROW_PREFIX}${key}`);
    plans[key] = result && result.success && result.data && result.data.playerBotIndustryChain || null;
  }
  return plans[key];
}

function note(plan, message) {
  plan.history = [...(plan.history || []), { at: new Date().toISOString(), message: String(message).slice(0, 300) }].slice(-40);
}

// ---------------------------------------------------------------- prices

function priceOf(typeID) {
  const id = positive(typeID);
  const cached = memory.prices.get(id);
  if (cached && Date.now() - cached.at < PRICE_CACHE_MS) return cached.price;
  let price = 0;
  try { price = Number(deps.economy().getJitaReferencePrice(id)) || 0; } catch (_) { price = 0; }
  if (!(price > 0)) price = Number((deps.registry().resolveItemByTypeID(id) || {}).basePrice) || 0;
  memory.prices.set(id, { at: Date.now(), price });
  return price;
}

function costOf(leaves) {
  return Object.entries(leaves || {}).reduce((sum, [typeID, units]) => sum + priceOf(typeID) * Number(units), 0);
}

// ---------------------------------------------------------------- corporation context

function isBotRun(corporationID) {
  const corporation = deps.corporations().getCorporationRecord(positive(corporationID));
  return Boolean(corporation && !corporation.deleted && corporation.isNPC === false &&
    deps.bots().hasBotProfile(corporation.ceoID));
}

function headquarters(corporationID) {
  try {
    const depot = deps.deposit().resolveDepot(corporationID);
    return depot ? positive(depot.stationID) : 0;
  } catch (_) {
    return 0;
  }
}

function officeLocationID(corporationID, stationID) {
  const offices = deps.corpRuntime().getCorporationOffices(positive(corporationID)) || [];
  const list = Array.isArray(offices) ? offices : Object.values(offices);
  const office = list.find((entry) => entry && positive(entry.stationID) === positive(stationID) && !entry.impounded);
  return office ? positive(office.officeID) || positive(office.officeFolderID) || positive(office.itemID) : 0;
}

function corpItems(corporationID, officeID, flagID = null) {
  if (!officeID) return [];
  return deps.itemStore().listContainerItems(null, officeID, flagID)
    .filter((item) => positive(item.ownerID) === positive(corporationID) &&
      (flagID ? true : Number(item.flagID) >= FLAG_CORP_HANGAR_1 && Number(item.flagID) <= FLAG_CORP_HANGAR_1 + 6));
}

function units(item) {
  return Math.max(1, Number(item && (item.stacksize ?? item.quantity)) || 1);
}

function corpStock(corporationID, officeID) {
  const stock = {};
  for (const item of corpItems(corporationID, officeID)) {
    if (item.singleton && isBlueprintItem(item)) continue;
    stock[String(item.typeID)] = (stock[String(item.typeID)] || 0) + units(item);
  }
  return stock;
}

function isBlueprintItem(item) {
  const type = deps.registry().resolveItemByTypeID(Number(item && item.typeID)) || {};
  return Number(type.categoryID) === 9 || Number(type.categoryID) === 34;
}

function roster() {
  const bots = deps.bots();
  return typeof bots.getPlanningRoster === "function" ? bots.getPlanningRoster() : bots.listBots();
}

function corpMembers(corporationID) {
  return roster().filter((bot) => positive(bot.corporationID) === positive(corporationID));
}

function ceoBot(corporationID) {
  const corporation = deps.corporations().getCorporationRecord(positive(corporationID)) || {};
  return deps.bots().getBotByCharacterID ? deps.bots().getBotByCharacterID(corporation.ceoID) : roster().find((bot) => positive(bot.characterID) === positive(corporation.ceoID)) || null;
}

function corpBalance(corporationID) {
  const balance = Number(deps.corpWallet().getCorporationWalletBalance(positive(corporationID), 999 + WALLET_DIVISION));
  return Number.isFinite(balance) ? balance : 0;
}

// Factory Manager and master-wallet take for an industry pilot, persisted and
// applied to its live session so the industry authority sees them now.
function ensureBuilderRoles(bot) {
  const corporationID = positive(bot.corporationID);
  const characterID = positive(bot.characterID);
  if (!corporationID || !characterID || !isBotRun(corporationID)) return false;
  try { deps.hangars().grantHangarRoles(corporationID, characterID); } catch (_) { /* next pass */ }
  const runtime = deps.corpRuntime();
  const member = runtime.getCorporationMember(corporationID, characterID);
  if (!member) return false;
  const fields = ["roles", "rolesAtHQ", "rolesAtBase", "rolesAtOther"];
  const mask = (value) => { try { return BigInt(String(value ?? "0")); } catch (_) { return 0n; } };
  if (fields.some((field) => (mask(member[field]) & BUILDER_ROLES) !== BUILDER_ROLES)) {
    runtime.updateCorporationRuntime(corporationID, (corporation) => {
      const row = corporation.members && corporation.members[String(characterID)];
      if (row) for (const field of fields) row[field] = (mask(row[field]) | BUILDER_ROLES).toString();
      return corporation;
    });
    try { runtime.syncMemberStateToCharacterRecord(corporationID, characterID); } catch (_) { /* runtime record wins */ }
  }
  const session = deps.space().getActorSession(bot);
  for (const field of ["corprole", "rolesAtAll", "rolesAtHQ", "rolesAtBase", "rolesAtOther"]) {
    if (session[field] === undefined) continue;
    const merged = mask(session[field]) | BUILDER_ROLES;
    session[field] = typeof session[field] === "bigint" ? merged : merged.toString();
  }
  return true;
}

// ---------------------------------------------------------------- demand

function readCharacter(characterID) {
  const cs = deps.character();
  const fn = cs.peekCharacterRecord || cs.readSharedCharacterRecord || cs.getCharacterRecord;
  return (typeof fn === "function" ? fn(characterID) : null) || {};
}

// The ship ladder rungs a corp's members fly, kept stocked for replacements.
function doctrineTargets(corporationID, members) {
  const ladder = deps.operations()._testing.combatShipLadder || {};
  const counts = new Map();
  for (const bot of members) {
    const character = readCharacter(bot.characterID);
    for (const rungs of Object.values(ladder)) {
      const rung = (rungs || []).find((entry) => positive(entry.hullTypeID) === positive(character.shipTypeID));
      if (!rung) continue;
      counts.set(rung, (counts.get(rung) || 0) + 1);
      break;
    }
  }
  const targets = new Map();
  const add = (typeID, quantity) => {
    const id = positive(typeID);
    if (id) targets.set(id, (targets.get(id) || 0) + quantity);
  };
  for (const [rung, pilots] of counts) {
    const hulls = Math.max(1, Math.ceil(pilots * DOCTRINE_SHARE));
    add(rung.hullTypeID, hulls);
    for (const moduleTypeID of rung.moduleTypeIDs || []) add(moduleTypeID, hulls);
    for (const droneTypeID of rung.droneTypeIDs || []) add(droneTypeID, hulls);
  }
  return [...targets].map(([typeID, quantity]) => ({ typeID, units: quantity, reason: "doctrine" }));
}

// The most profitable of a rotating sample of buildable products.
function profitCandidates(graph) {
  if (memory.candidates && memory.candidatesGraph === graph) return memory.candidates;
  const candidates = [];
  for (const producer of graph.producers.values()) {
    if (producer.activity !== "manufacturing") continue;
    const type = deps.registry().resolveItemByTypeID(producer.productTypeID) || {};
    if (![6, 7, 8, 18, 87].includes(Number(type.categoryID)) || type.published === false) continue;
    candidates.push(producer);
  }
  memory.candidates = candidates;
  memory.candidatesGraph = graph;
  return candidates;
}

function profitTarget(graph, budget, isBuildable) {
  const candidates = profitCandidates(graph);
  if (!candidates.length) return null;
  let best = null;
  for (let index = 0; index < Math.min(PROFIT_SAMPLE, candidates.length); index += 1) {
    const producer = candidates[(memory.profitCursor + index) % candidates.length];
    const value = priceOf(producer.productTypeID);
    if (!(value > 0)) continue;
    const plan = deps.graph().expand(graph, producer.productTypeID, producer.outputPerRun, { buildable: isBuildable });
    const cost = costOf(plan.raw) + costOf(plan.buy) +
      plan.blueprints.filter((bp) => bp.source === "market").reduce((sum, bp) => sum + priceOf(bp.blueprintTypeID) * 0.05, 0);
    const margin = cost > 0 ? (value * producer.outputPerRun * 0.95 - cost) / cost : 0;
    if (margin < MIN_MARGIN || cost <= 0) continue;
    const batches = Math.max(1, Math.min(20, Math.floor(budget / cost)));
    if (!best || margin > best.margin) {
      best = { typeID: producer.productTypeID, units: batches * producer.outputPerRun, reason: "profit", margin, unitCost: cost / producer.outputPerRun };
    }
  }
  memory.profitCursor = (memory.profitCursor + PROFIT_SAMPLE) % Math.max(1, candidates.length);
  return best;
}

function buildableFor(plan) {
  const now = Date.now();
  return (producer) => !(Number(plan.unbuildable && plan.unbuildable[String(producer.productTypeID)]) > now);
}

// (Re)plan a corporation. Keeps jobs in progress; rebuilds the queue.
function planCorporation(corporationID, options = {}) {
  const corp = positive(corporationID);
  if (!enabled() || !corp) return null;
  // Corporations without a headquarters office are rechecked every 10 minutes.
  if (!options.force && Number(memory.noPlan.get(corp) || 0) > Date.now()) return null;
  const hubStationID = isBotRun(corp) ? headquarters(corp) : 0;
  const officeID = hubStationID ? officeLocationID(corp, hubStationID) : 0;
  if (!hubStationID || !officeID) {
    memory.noPlan.set(corp, Date.now() + IDLE_REPLAN_MS);
    return null;
  }
  const previous = getPlan(corp);
  if (previous && !options.force) {
    const age = Date.now() - (Date.parse(previous.plannedAt || 0) || 0);
    const queued = (previous.jobs || []).some((job) => job.status === "queued");
    if (age < (queued ? REPLAN_MS : IDLE_REPLAN_MS)) return previous;
  }
  const graph = deps.graph().getServerGraph();
  const plan = {
    corporationID: corp,
    hubStationID,
    officeID,
    plannedAt: new Date().toISOString(),
    unbuildable: Object.fromEntries(Object.entries((previous && previous.unbuildable) || {})
      .filter(([, until]) => Number(until) > Date.now())),
    dropped: Object.fromEntries(Object.entries((previous && previous.dropped) || {})
      .filter(([, until]) => Number(until) > Date.now())),
    jobs: ((previous && previous.jobs) || []).filter((job) => ["claimed", "running"].includes(job.status)),
    targets: [],
    raw: {},
    buy: {},
    history: (previous && previous.history) || [],
    sold: (previous && previous.sold) || [],
    nextJobID: Number(previous && previous.nextJobID) || 1,
  };
  const isBuildable = buildableFor(plan);
  const stock = corpStock(corp, officeID);
  try {
    for (const order of deps.economy().listOpenOrdersForOwner(corp)) {
      if (order.bid || positive(order.station_id) !== hubStationID) continue;
      stock[String(order.type_id)] = (stock[String(order.type_id)] || 0) + Number(order.vol_remaining || 0);
    }
  } catch (_) { /* market unavailable: plan from hangar stock */ }
  const members = options.members || corpMembers(corp);
  const targets = doctrineTargets(corp, members);
  const budget = corpBalance(corp) * CORP_BUDGET_SHARE;
  const profit = profitTarget(graph, budget, isBuildable);
  if (profit) targets.push(profit);
  const meByType = blueprintMEs(corp, officeID);
  for (const target of targets.filter((entry) => !(Number(plan.dropped[String(entry.typeID)]) > Date.now())).slice(0, MAX_TARGETS)) {
    const expanded = deps.graph().expand(graph, target.typeID, target.units, {
      stock,
      consumeStock: true,
      buildable: isBuildable,
      blueprintME: (blueprintTypeID) => meByType.get(positive(blueprintTypeID)) || 0,
    });
    if (!expanded.jobs.length) continue;
    // Expansion consumed stock; carry the remainder to the next target.
    plan.targets.push({ ...target, jobs: expanded.jobs.length });
    for (const job of expanded.jobs) {
      if (plan.jobs.length >= MAX_JOBS_PER_PLAN) break;
      plan.jobs.push({ ...job, id: plan.nextJobID++, target: target.typeID, reason: target.reason, status: "queued" });
    }
    for (const [typeID, quantity] of Object.entries(expanded.raw)) plan.raw[typeID] = (plan.raw[typeID] || 0) + quantity;
    for (const [typeID, quantity] of Object.entries(expanded.buy)) plan.buy[typeID] = (plan.buy[typeID] || 0) + quantity;
  }
  memory.demand.delete(corp);
  if (memory.prices.size > 10_000) memory.prices.clear();
  if (memory.noPlan.size > 2_000) memory.noPlan.clear();
  if (memory.demand.size > 2_000) memory.demand.clear();
  note(plan, `Planned ${plan.targets.length} target(s), ${plan.jobs.length} job(s): ${plan.targets.map((t) => `${t.units}x${t.typeID} (${t.reason})`).join(", ") || "nothing needed"}.`);
  savePlan(plan);
  return plan;
}

// Best material efficiency the corp holds per blueprint type.
function blueprintMEs(corporationID, officeID) {
  const best = new Map();
  for (const item of corpItems(corporationID, officeID)) {
    if (!isBlueprintItem(item)) continue;
    const state = deps.industry().getBlueprintState(item.itemID, item);
    const me = Number(state && state.materialEfficiency) || 0;
    best.set(positive(item.typeID), Math.max(best.get(positive(item.typeID)) || 0, me));
  }
  return best;
}

// What the corporation's plan still needs of each raw kind, after stock.
// Cached for a minute: the director asks for every miner and patroller.
function rawDemand(corporationID) {
  const key = positive(corporationID);
  const cached = memory.demand.get(key);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  const value = computeRawDemand(key);
  memory.demand.set(key, { at: Date.now(), value });
  return value;
}

function computeRawDemand(corporationID) {
  const plan = getPlan(corporationID);
  if (!plan || !(plan.jobs || []).some((job) => job.status !== "done" && job.status !== "bought")) return {};
  const stock = corpStock(plan.corporationID, plan.officeID);
  const grouped = deps.graph().groupLeaves(deps.graph().getServerGraph(), plan.raw);
  const out = {};
  for (const [kind, leaves] of Object.entries(grouped)) {
    for (const [typeID, quantity] of Object.entries(leaves)) {
      const missing = quantity - (Number(stock[typeID]) || 0);
      if (missing > 0) {
        out[kind] ||= {};
        out[kind][typeID] = missing;
      }
    }
  }
  return out;
}

// True when a corp's plan wants what this kind of work delivers.
function wantsDelivery(corporationID, operationKind) {
  const demand = rawDemand(corporationID);
  const LEAF = deps.graph().LEAF;
  if (operationKind === "mine") return Boolean(demand[LEAF.MINERAL] || demand[LEAF.ICE]);
  if (operationKind === "pi-collect") return Boolean(demand[LEAF.PLANETARY]);
  return false;
}

function hasWork(corporationID) {
  if (!enabled()) return false;
  const plan = planCorporation(corporationID);
  return Boolean(plan && plan.jobs.some((job) => job.status === "queued"));
}

// ---------------------------------------------------------------- job queue

function claimJob(plan, characterID) {
  const closed = (job) => ["done", "bought", "failed"].includes(job.status);
  const pending = new Set(plan.jobs.filter((job) => !closed(job))
    .map((job) => job.productTypeID));
  for (const job of plan.jobs) {
    if (job.status !== "queued") continue;
    // Inputs another open job makes must be finished first.
    const blocked = (job.materials || []).some((material) => pending.has(material.typeID) &&
      plan.jobs.some((other) => other !== job && other.productTypeID === material.typeID && !closed(other)));
    if (blocked) continue;
    if (job.activity === "manufacturing" && plan.jobs.some((other) => !closed(other) &&
        other.activity === "invention" && other.productTypeID === job.blueprintTypeID)) continue;
    job.status = "claimed";
    job.claimedBy = positive(characterID);
    job.claimedAt = Date.now();
    savePlan(plan);
    return job;
  }
  return null;
}

function releaseJob(plan, job, status, message) {
  job.status = status;
  job.error = message ? String(message).slice(0, 240) : null;
  if (status === "queued") job.claimedBy = null;
  note(plan, `Job ${job.id} (${job.activity} ${job.productTypeID}x${job.runs}) ${status}${message ? `: ${message}` : ""}.`);
  savePlan(plan);
}

// Give up building an item for a day; the plan buys it instead.
function markUnbuildable(plan, job, reason) {
  plan.unbuildable ||= {};
  const until = Date.now() + UNBUILDABLE_MS;
  // Research and copies are optional: skip them and build unresearched.
  if (job.science) {
    releaseJob(plan, job, "done", `skipped (${reason})`);
    return;
  }
  // A blueprint that cannot be invented makes what it builds unbuildable.
  if (job.activity === "invention") {
    for (const other of plan.jobs) {
      if (other.blueprintTypeID !== job.productTypeID || other.status !== "queued") continue;
      plan.unbuildable[String(other.productTypeID)] = until;
      other.buyInstead = true;
    }
    releaseJob(plan, job, "done", `cannot invent here (${reason}); buying the product instead`);
    return;
  }
  plan.unbuildable[String(job.productTypeID)] = until;
  job.buyInstead = true;
  releaseJob(plan, job, "queued", `cannot be built here (${reason}); buying it instead`);
}

// ---------------------------------------------------------------- inventory helpers

function moveToIndustry(plan, item, quantity, receipt) {
  const flagID = FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1;
  if (positive(item.ownerID) === plan.corporationID && positive(item.locationID) === plan.officeID &&
      Number(item.flagID) === flagID) return true;
  const result = deps.itemStore().transferItemToOwnerLocationIdempotent(
    Number(item.itemID), plan.corporationID, plan.officeID, flagID,
    quantity && quantity < units(item) ? quantity : null,
    { receiptKey: `playerbot-industry:${receipt}:${item.itemID}`, fingerprint: { itemID: Number(item.itemID), corporationID: plan.corporationID, locationID: plan.officeID, flagID } },
  );
  return Boolean(result && result.success);
}

function industryUnits(plan, typeID) {
  return corpItems(plan.corporationID, plan.officeID, FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1)
    .filter((item) => positive(item.typeID) === positive(typeID) && !(item.singleton && isBlueprintItem(item)))
    .reduce((sum, item) => sum + units(item), 0);
}

// Pull a material into division 3 from the corp's other divisions and the
// builder's own hangar at headquarters. Returns units still missing.
function gather(plan, bot, typeID, wanted, receipt) {
  let missing = wanted - industryUnits(plan, typeID);
  if (missing <= 0) return 0;
  const sources = [
    ...corpItems(plan.corporationID, plan.officeID).filter((item) => Number(item.flagID) !== FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1),
    ...deps.itemStore().listCharacterItems(bot.characterID, { locationID: plan.hubStationID, flagID: deps.itemStore().ITEM_FLAGS.HANGAR }),
  ].filter((item) => positive(item.typeID) === positive(typeID) && !(item.singleton && isBlueprintItem(item)));
  for (const item of sources) {
    if (missing <= 0) break;
    const take = Math.min(missing, units(item));
    if (moveToIndustry(plan, item, take, `${receipt}:${typeID}`)) missing -= take;
  }
  return Math.max(0, missing);
}

// Blueprints the builder bought land in its own hangar: file them with the corp.
function adoptPersonalBlueprints(plan, bot, blueprintTypeID, receipt) {
  const items = deps.itemStore().listCharacterItems(bot.characterID, { locationID: plan.hubStationID, flagID: deps.itemStore().ITEM_FLAGS.HANGAR })
    .filter((item) => positive(item.typeID) === positive(blueprintTypeID));
  for (const item of items) moveToIndustry(plan, item, null, `adopt:${receipt}`);
}

// Corporation blueprints of a type at headquarters, best first.
function corpBlueprints(plan, blueprintTypeID) {
  return corpItems(plan.corporationID, plan.officeID)
    .filter((item) => positive(item.typeID) === positive(blueprintTypeID))
    .map((item) => ({ item, state: deps.industry().getBlueprintState(item.itemID, item) || {} }))
    .filter((entry) => !entry.state.jobID && (entry.state.original === true || Number(entry.state.runsRemaining) > 0 || entry.state.relic === true))
    .sort((left, right) => (Number(right.state.materialEfficiency) || 0) - (Number(left.state.materialEfficiency) || 0) ||
      Number(right.state.original === true) - Number(left.state.original === true));
}

// ---------------------------------------------------------------- funding and buying

async function advanceFunds(plan, bot, amount, kit, operation) {
  const needed = Math.ceil(amount - personalBalance(bot));
  if (needed <= 0) return true;
  const ceo = ceoBot(plan.corporationID);
  if (!ceo || positive(ceo.characterID) === positive(bot.characterID)) return false;
  if (corpBalance(plan.corporationID) < needed * 1.1) return false;
  try {
    await deps.account().Handle_GiveCashFromCorpAccount(
      [Number(bot.characterID), needed, 999 + WALLET_DIVISION],
      deps.space().getActorSession(ceo),
      { reason: `Industry advance for job ${operation.chainJobID || ""}`.slice(0, 100) },
    );
    kit.record(operation, `Corp advanced ${needed.toLocaleString("en-US")} ISK for industry inputs.`);
    return true;
  } catch (error) {
    kit.record(operation, `Corp advance refused: ${String(error && error.message || error).slice(0, 160)}.`);
    return false;
  }
}

function personalBalance(bot) {
  return Number(require("../account/walletState").getCharacterWallet(bot.characterID)?.balance) || 0;
}

// Buy at the bot's current station, up to the market limits per call.
async function buyHere(bot, typeID, quantity) {
  const trade = deps.trade();
  let bought = 0;
  let spent = 0;
  let remaining = quantity;
  for (let attempt = 0; attempt < 5 && remaining > 0; attempt += 1) {
    const quote = await trade.readQuote(bot.characterName, typeID).catch(() => ({ success: false }));
    const ask = quote && quote.success && quote.bestAsk;
    if (!ask) break;
    const price = Number(ask.price);
    const batch = Math.max(1, Math.min(remaining, Number(ask.quantity) || remaining, 100_000,
      Math.floor(900_000_000 / Math.max(0.01, price))));
    const result = await trade.buy(bot.characterName, typeID, batch, Math.round(price * 1.02 * 100) / 100);
    if (!result || !result.success || !result.bought) break;
    bought += result.bought;
    spent += Number(result.spent) || 0;
    remaining -= result.bought;
  }
  return { bought, spent };
}

// ---------------------------------------------------------------- industry jobs

function filetimeToMs(value) {
  try { return Number(BigInt(String(value)) / 10_000n) - 11_644_473_600_000; } catch (_) { return 0; }
}

function buildRequest(plan, bot, job, blueprint) {
  const industry = deps.industry();
  const session = deps.space().getActorSession(bot);
  const flagID = FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1;
  const locations = industry.resolveFacilityLocations(plan.hubStationID, plan.corporationID, blueprint, session) || [];
  const location = locations.find((entry) => Number(entry && entry.flagID) === flagID &&
    positive(entry && entry.ownerID) === plan.corporationID && entry.canTake !== false);
  if (!location) return { success: false, message: `no access to corporation hangar ${INDUSTRY_DIVISION} at ${plan.hubStationID}` };
  const request = {
    blueprintID: Number(blueprint.itemID),
    blueprintTypeID: Number(blueprint.typeID),
    activityID: job.activityID,
    facilityID: plan.hubStationID,
    solarSystemID: Number(session.solarsystemid2 || session.solarsystemid) || 0,
    characterID: Number(bot.characterID),
    corporationID: plan.corporationID,
    account: [plan.corporationID, 999 + WALLET_DIVISION],
    runs: Math.max(1, Math.trunc(job.runs)),
    cost: 0,
    tax: 0,
    time: 0,
    materials: {},
    inputLocation: location,
    outputLocation: location,
    licensedRuns: job.licensedRuns || 1,
    productTypeID: Number(job.productTypeID) || 0,
  };
  const quote = industry.quoteIndustryJob(session, request);
  if (!quote || quote.success !== true) {
    const errors = (quote && (quote.errors || quote.data && quote.data.errors)) || [];
    const codes = errors.map((error) => Number(error && (error.code ?? (Array.isArray(error) ? error[0] : error))) || 0);
    return { success: false, codes, message: `quote refused${codes.length ? ` (codes ${codes.join(", ")})` : quote && quote.errorMsg ? ` (${quote.errorMsg})` : ""}` };
  }
  return { success: true, session, request, quote: quote.quote || quote.data };
}

// Science jobs the plan inserts ahead of a job that needs them.
function scienceJob(plan, base, fields) {
  const job = { ...base, ...fields, id: plan.nextJobID++, status: "queued", materials: [], science: true };
  const index = plan.jobs.indexOf(base);
  plan.jobs.splice(Math.max(0, index), 0, job);
  return job;
}

// Make sure the blueprint this job runs on is in division 3. Returns
// { blueprint } or a step result (buying, waiting for science).
async function prepareBlueprint(plan, bot, job, operation, kit) {
  const graph = deps.graph();
  const industry = deps.industry();
  if (job.activity === "invention" && job.sourceIsRelic) {
    const relics = corpBlueprints(plan, job.blueprintTypeID);
    if (relics.length) return { blueprint: industry.getBlueprintByItemID(relics[0].item.itemID) || relics[0].item };
    return { missing: [{ typeID: job.blueprintTypeID, quantity: job.runs }] };
  }
  const blueprintTypeID = job.blueprintTypeID;
  adoptPersonalBlueprints(plan, bot, blueprintTypeID, job.id);
  const owned = corpBlueprints(plan, blueprintTypeID);
  const source = graph.blueprintSource(graph.getServerGraph(), blueprintTypeID);
  if (job.activity === "invention") {
    // Invention runs on a copy; copy the original first.
    const copy = owned.find((entry) => entry.state.original !== true && Number(entry.state.runsRemaining) > 0);
    if (copy) {
      for (const entry of [copy]) moveToIndustry(plan, entry.item, null, `bpc:${job.id}`);
      return { blueprint: industry.getBlueprintByItemID(copy.item.itemID) || copy.item };
    }
    if (owned.some((entry) => entry.state.original === true) && !job.copyQueued) {
      job.copyQueued = true;
      const definition = graph.getServerGraph().blueprints.get(blueprintTypeID) || {};
      const limit = Math.max(1, Number(definition.maxProductionLimit) || job.runs);
      scienceJob(plan, job, { activity: "copying", activityID: 5, productTypeID: blueprintTypeID, runs: 1, licensedRuns: Math.min(job.runs, limit) });
      job.status = "queued";
      job.claimedBy = null;
      savePlan(plan);
      return { requeued: "copy the original for invention" };
    }
    if (!owned.length) return { missing: [{ typeID: blueprintTypeID, quantity: 1, blueprint: true }] };
    const copyOpen = plan.jobs.some((other) => other.activity === "copying" && other.productTypeID === blueprintTypeID &&
      ["queued", "claimed", "running"].includes(other.status));
    if (!copyOpen) {
      markUnbuildable(plan, job, "no copy could be made for invention");
      return { requeued: "no copy for invention" };
    }
    return { requeued: "waiting for the copy" };
  }
  if (job.science) {
    const original = owned.find((entry) => entry.state.original === true);
    if (original) {
      moveToIndustry(plan, original.item, null, `bpo:${job.id}`);
      return { blueprint: industry.getBlueprintByItemID(original.item.itemID) || original.item };
    }
    return { missing: [{ typeID: blueprintTypeID, quantity: 1, blueprint: true }] };
  }
  if (owned.length) {
    const best = owned[0];
    // Full science: research an original before building with it.
    if (job.activity === "manufacturing" && best.state.original === true &&
        (Number(best.state.materialEfficiency) || 0) < TARGET_ME && !job.researchQueued && source.kind === "market") {
      job.researchQueued = true;
      const levels = Math.min(RESEARCH_LEVELS_PER_JOB, TARGET_ME - (Number(best.state.materialEfficiency) || 0));
      scienceJob(plan, job, { activity: "research_material", activityID: 4, productTypeID: blueprintTypeID, runs: levels });
      job.status = "queued";
      job.claimedBy = null;
      savePlan(plan);
      return { requeued: "research the original first" };
    }
    moveToIndustry(plan, best.item, null, `bp:${job.id}`);
    return { blueprint: industry.getBlueprintByItemID(best.item.itemID) || best.item };
  }
  if (source.kind === "invention") return { requeued: "waiting for invention" };
  return { missing: [{ typeID: blueprintTypeID, quantity: 1, blueprint: true }] };
}

// ---------------------------------------------------------------- the operation
//
// A builder keeps up to SLOTS jobs running at once, the way a player fills
// their job slots: claim, prepare and install until the slots are full, then
// look after the running jobs, delivering each as it finishes.

const SLOTS = 5;
const UNBUILDABLE_CODES = new Set([10, 12, 15, 21, 30, 33, 34, 41, 48]);
const ROLE_CODES = new Set([13, 20, 22, 43]);

async function advance(operation, bot, kit) {
  if (!enabled()) return kit.finish(operation, "Industry chains are turned off.");
  const plan = planCorporation(operation.corporationID);
  if (!plan) return kit.finish(operation, "The corporation has no industry plan (no headquarters office).");
  operation.hubStationID = plan.hubStationID;
  operation.runningJobs = Array.isArray(operation.runningJobs) ? operation.runningJobs : [];
  noteBuilder(plan.corporationID, bot.characterID);

  if (operation.stage === "procure") return procure(operation, bot, kit, plan);

  if (operation.stage === "to-hub") {
    const step = await kit.travelToStation(operation, bot, plan.hubStationID);
    if (step) return step;
    ensureBuilderRoles(bot);
    operation.stage = "claim";
    kit.save(operation);
  }

  const job = operation.chainJobID ? plan.jobs.find((entry) => entry.id === operation.chainJobID) : null;
  if (operation.stage !== "claim" && !job) {
    operation.stage = "claim";
    operation.chainJobID = null;
  }

  if (operation.stage === "claim") {
    adoptOrphanedJobs(operation, plan, bot);
    const soonest = serviceRunningJobs(operation, bot, kit, plan);
    const shiftOver = Number(operation.jobsDone || 0) >= JOBS_PER_OPERATION;
    const slotsFull = operation.runningJobs.length >= SLOTS || Number(operation.slotsFullUntil || 0) > Date.now();
    const next = shiftOver || slotsFull ? null : claimJob(plan, bot.characterID);
    if (!next) {
      if (operation.runningJobs.length) return { delayMs: Math.min(WAIT_MS * 5, Math.max(STEP_MS, soonest - Date.now())) };
      return sellFinished(operation, bot, kit, plan);
    }
    operation.chainJobID = next.id;
    operation.stage = next.buyInstead ? "buy-instead" : "prepare";
    kit.record(operation, `Claimed job ${next.id}: ${next.activity} ${next.productTypeID} x${next.runs} for ${next.reason}.`);
    kit.save(operation);
    return { delayMs: STEP_MS };
  }

  if (operation.stage === "buy-instead") {
    const missing = gather(plan, bot, job.productTypeID, Math.max(1, Number(job.units) || job.runs * (Number(job.outputPerRun) || 1)), `buy:${job.id}`);
    if (missing > 0) return startProcure(operation, kit, [{ typeID: job.productTypeID, quantity: missing }]);
    releaseJob(plan, job, "bought", "bought instead of built");
    return nextJob(operation, kit);
  }

  if (operation.stage === "prepare") {
    const prepared = await prepareBlueprint(plan, bot, job, operation, kit);
    if (prepared.requeued) {
      kit.record(operation, `Job ${job.id}: ${prepared.requeued}.`);
      return nextJob(operation, kit, false);
    }
    const missing = [...(prepared.missing || [])];
    for (const material of job.materials || []) {
      const short = gather(plan, bot, material.typeID, material.quantity, `mat:${job.id}`);
      if (short > 0) missing.push({ typeID: material.typeID, quantity: short });
    }
    if (missing.length) return startProcure(operation, kit, missing);
    return install(operation, bot, kit, plan, job, prepared.blueprint);
  }

  return nextJob(operation, kit);
}

async function install(operation, bot, kit, plan, job, blueprint) {
  const state = deps.industry().getBlueprintState(blueprint.itemID, blueprint) || {};
  // Invention runs on a copy: no more runs than the copy has.
  if (job.activity === "invention" && !job.sourceIsRelic && Number(state.runsRemaining) > 0) {
    job.runs = Math.max(1, Math.min(job.runs, Number(state.runsRemaining)));
  }
  const built = buildRequest(plan, bot, job, blueprint);
  if (!built.success) {
    const codes = built.codes || [];
    kit.record(operation, `Job ${job.id} could not be quoted: ${built.message}.`);
    if (codes.includes(31)) {
      operation.slotsFullUntil = Date.now() + WAIT_MS * 5;
      releaseJob(plan, job, "queued", "job slots are full");
    } else if (codes.includes(38) && job.runs > 1) {
      // Too long for one job: split it.
      const half = Math.ceil(job.runs / 2);
      const rest = { ...job, id: plan.nextJobID++, runs: job.runs - half, status: "queued", claimedBy: null,
        materials: (job.materials || []).map((material) => ({ ...material, quantity: Math.ceil(material.quantity * (job.runs - half) / job.runs) })) };
      job.materials = (job.materials || []).map((material) => ({ ...material, quantity: Math.ceil(material.quantity * half / job.runs) }));
      job.runs = half;
      plan.jobs.splice(plan.jobs.indexOf(job) + 1, 0, rest);
      releaseJob(plan, job, "queued", "split into shorter jobs");
    } else if (codes.some((code) => ROLE_CODES.has(code)) && !job.roleRetry) {
      job.roleRetry = true;
      ensureBuilderRoles(bot);
      releaseJob(plan, job, "queued", built.message);
    } else if (codes.includes(19)) {
      releaseJob(plan, job, "queued", "the corporation wallet cannot cover the job fee");
      operation.slotsFullUntil = Date.now() + WAIT_MS * 10;
    } else {
      job.failures = Number(job.failures || 0) + 1;
      if (job.failures >= 3 || codes.some((code) => UNBUILDABLE_CODES.has(code) || code === 39 || code === 5)) {
        markUnbuildable(plan, job, built.message);
      } else {
        releaseJob(plan, job, "queued", built.message);
      }
    }
    return nextJob(operation, kit, false);
  }
  let installed;
  try {
    installed = await deps.industry().installIndustryJob(built.session, built.request);
  } catch (error) {
    releaseJob(plan, job, "queued", `install refused: ${String(error && error.message || error).slice(0, 160)}`);
    return nextJob(operation, kit, false);
  }
  const jobID = positive(installed && installed.data && installed.data.jobID);
  if (!jobID) {
    releaseJob(plan, job, "queued", "install returned no job");
    return nextJob(operation, kit, false);
  }
  job.status = "running";
  job.industryJobID = jobID;
  savePlan(plan);
  operation.runningJobs = [...operation.runningJobs.filter((id) => id !== job.id), job.id];
  kit.record(operation, `Installed ${job.activity} job ${jobID} (${job.productTypeID} x${job.runs}).`);
  operation.chainJobID = null;
  operation.stage = "claim";
  kit.save(operation);
  return { delayMs: STEP_MS };
}

// Finish and deliver running jobs that are due; returns when the next is due.
function serviceRunningJobs(operation, bot, kit, plan) {
  let soonest = Date.now() + WAIT_MS * 5;
  const keep = [];
  for (const planJobID of operation.runningJobs) {
    const job = plan.jobs.find((entry) => entry.id === planJobID);
    const industryJob = job && job.industryJobID ? deps.industry().getJobByID(job.industryJobID) : null;
    if (!job || !industryJob) {
      if (job) releaseJob(plan, job, "queued", "industry job disappeared");
      continue;
    }
    const status = Number(industryJob.status);
    if (status === 102 || status === 103) {
      releaseJob(plan, job, "queued", "industry job was cancelled");
      continue;
    }
    if (status >= 100) {
      finishJob(operation, kit, plan, job);
      continue;
    }
    if (status === 1) {
      const start = filetimeToMs(industryJob.startDate);
      const end = filetimeToMs(industryJob.endDate);
      const fastEnd = start + Math.max(0, end - start) / speed();
      if (Date.now() < fastEnd) {
        soonest = Math.min(soonest, fastEnd);
        keep.push(planJobID);
        continue;
      }
      deps.industry().markIndustryJobReady(job.industryJobID);
    }
    if (status === 2) {
      keep.push(planJobID);
      continue;
    }
    let delivered = null;
    try {
      delivered = deps.industry().deliverIndustryJob(deps.space().getActorSession(bot), job.industryJobID);
    } catch (error) {
      const msg = String(error && (error.message || error.errorMsg) || error);
      if (/AlreadyCompleted|JobNotFound/i.test(msg)) {
        finishJob(operation, kit, plan, job);
        continue;
      }
      releaseJob(plan, job, "queued", `deliver failed: ${msg.slice(0, 120)}`);
      continue;
    }
    if (delivered && delivered.success === true) finishJob(operation, kit, plan, job);
    else keep.push(planJobID);
  }
  if (keep.length !== operation.runningJobs.length) {
    operation.runningJobs = keep;
    kit.save(operation);
  }
  return soonest;
}

// Jobs left behind by a builder whose shift ended: running ones are looked
// after by whoever comes next; stale claims go back to the queue.
function adoptOrphanedJobs(operation, plan, bot) {
  const now = Date.now();
  let changed = false;
  for (const job of plan.jobs) {
    if (operation.runningJobs.includes(job.id)) continue;
    const mine = positive(job.claimedBy) === positive(bot.characterID);
    const stale = now - Number(job.claimedAt || 0) > 2 * 60 * 60_000;
    if (job.status === "running" && (mine || stale)) {
      job.claimedBy = positive(bot.characterID);
      job.claimedAt = now;
      operation.runningJobs.push(job.id);
      changed = true;
    } else if (job.status === "claimed" && job.id !== operation.chainJobID && (mine || stale)) {
      job.status = "queued";
      job.claimedBy = null;
      changed = true;
    }
  }
  if (changed) savePlan(plan);
}

function finishJob(operation, kit, plan, job) {
  releaseJob(plan, job, "done");
  memory.demand.delete(plan.corporationID);
  operation.jobsDone = Number(operation.jobsDone || 0) + 1;
  kit.record(operation, `Delivered job ${job.industryJobID}: ${job.activity} ${job.productTypeID} x${job.runs}.`);
}

function nextJob(operation, kit, done = true) {
  operation.chainJobID = null;
  operation.stage = "claim";
  if (!done) operation.idlePasses = Number(operation.idlePasses || 0) + 1;
  kit.save(operation);
  return { delayMs: STEP_MS };
}

// ---------------------------------------------------------------- procurement

function startProcure(operation, kit, items) {
  operation.procure = items.map((item) => ({ typeID: positive(item.typeID), quantity: Math.ceil(item.quantity), blueprint: item.blueprint === true }));
  operation.stage = "procure";
  operation.procureStationID = null;
  kit.record(operation, `Buying ${operation.procure.map((item) => `${item.quantity}x${item.typeID}`).join(", ")}.`);
  kit.save(operation);
  return { delayMs: STEP_MS };
}

async function procure(operation, bot, kit, plan) {
  const items = (operation.procure || []).filter((item) => item.quantity > 0);
  const job = plan.jobs.find((entry) => entry.id === operation.chainJobID);
  const character = readCharacter(bot.characterID);
  const dockedAt = positive(character.stationID || character.structureID);
  const inventory = require("./playerBotInventoryRuntime");

  // Back at headquarters with goods: file them and resume the job. Goods
  // that did not fit the hold are fetched in further trips.
  if (!items.length) {
    const stranded = positive(operation.strandedStationID);
    if (stranded && dockedAt === stranded) {
      for (const stack of inventory.listHangar(bot, stranded)) {
        if ((operation.strandedTypeIDs || []).includes(positive(stack.typeID))) inventory.loadToCargo(bot, stack.itemID);
      }
      const left = inventory.listHangar(bot, stranded).some((stack) => (operation.strandedTypeIDs || []).includes(positive(stack.typeID)));
      if (!left || Number(operation.strandedTrips || 0) >= 10) operation.strandedStationID = null;
      operation.strandedTrips = Number(operation.strandedTrips || 0) + 1;
      kit.save(operation);
    }
    if (dockedAt !== plan.hubStationID) {
      const step = await kit.travelToStation(operation, bot, plan.hubStationID);
      if (step) return step;
    }
    inventory.unloadCargo(bot);
    if (positive(operation.strandedStationID)) {
      const step = await kit.travelToStation(operation, bot, operation.strandedStationID);
      if (step) return step;
      return { delayMs: STEP_MS };
    }
    operation.strandedTrips = 0;
    operation.stage = job ? (job.buyInstead ? "buy-instead" : "prepare") : "claim";
    kit.save(operation);
    return { delayMs: STEP_MS };
  }

  // Where to buy: here, the nearest non-Jita seller, or the Jita seed market.
  if (!operation.procureStationID) {
    const first = items[0];
    let stationID = plan.hubStationID;
    const local = await deps.trade().readQuote(bot.characterName, first.typeID).catch(() => null);
    if (!(dockedAt === plan.hubStationID && local && local.success && local.bestAsk)) {
      const regional = await deps.trade().readBestAskOutsideJita(bot.characterName, first.typeID).catch(() => null);
      stationID = regional && regional.success && regional.bestAsk ? positive(regional.bestAsk.stationID)
        : positive(deps.economy().findBestJitaSeedStation([{ typeID: first.typeID, units: first.quantity }])) ||
          deps.economy().JITA_BUY_STATION_ID;
    }
    operation.procureStationID = stationID;
    kit.save(operation);
  }
  if (dockedAt !== operation.procureStationID) {
    const step = await kit.travelToStation(operation, bot, operation.procureStationID);
    if (step) return step;
  }

  const estimate = items.reduce((sum, item) => sum + priceOf(item.typeID) * item.quantity, 0) * 1.1;
  if (personalBalance(bot) < estimate) await advanceFunds(plan, bot, estimate, kit, operation);
  let progress = false;
  for (const item of items) {
    const { bought } = await buyHere(bot, item.typeID, item.quantity);
    if (bought > 0) progress = true;
    item.quantity -= bought;
  }
  // Goods bought away from headquarters ride home in the cargo hold.
  if (operation.procureStationID !== plan.hubStationID) {
    for (const stack of inventory.listHangar(bot, operation.procureStationID)) {
      if (items.some((item) => item.typeID === positive(stack.typeID)) || operation.procure.some((item) => item.typeID === positive(stack.typeID))) {
        inventory.loadToCargo(bot, stack.itemID);
      }
    }
  }
  if (operation.procureStationID !== plan.hubStationID) {
    const typeIDs = operation.procure.map((item) => item.typeID);
    if (inventory.listHangar(bot, operation.procureStationID).some((stack) => typeIDs.includes(positive(stack.typeID)))) {
      operation.strandedStationID = operation.procureStationID;
      operation.strandedTypeIDs = typeIDs;
    }
  }
  const unbought = items.filter((item) => item.quantity > 0);
  if (unbought.length && !progress) {
    operation.procureFailures = Number(operation.procureFailures || 0) + 1;
    if (operation.procureFailures >= 3 || operation.procureStationID === deps.economy().JITA_BUY_STATION_ID) {
      operation.procureFailures = 0;
      if (job) {
        if (job.buyInstead) {
          // Neither buildable nor for sale: drop the whole target for a day.
          plan.dropped = { ...(plan.dropped || {}), [String(job.target)]: Date.now() + UNBUILDABLE_MS };
          for (const other of plan.jobs) if (other.target === job.target && other.status === "queued") other.status = "failed";
          releaseJob(plan, job, "failed", `nobody sells ${job.productTypeID}; target ${job.target} dropped for a day`);
        } else if (unbought.some((item) => item.blueprint)) {
          markUnbuildable(plan, job, `no seller for blueprint ${unbought.find((item) => item.blueprint).typeID}`);
        } else {
          releaseJob(plan, job, "queued", `no seller for ${unbought.map((item) => item.typeID).join(", ")}`);
        }
      }
      operation.procure = [];
      operation.chainJobID = null;
      kit.record(operation, `Could not buy ${unbought.map((item) => `${item.quantity}x${item.typeID}`).join(", ")}; leaving the job for later.`);
      kit.save(operation);
      return { delayMs: STEP_MS };
    }
    operation.procureStationID = null; // try the next source
  }
  operation.procure = unbought;
  kit.save(operation);
  if (!unbought.length || operation.procureStationID !== plan.hubStationID) {
    // Head home (or finish) with what was bought; any remainder is bought next pass.
    operation.procure = unbought.length && operation.procureStationID === plan.hubStationID ? unbought : [];
    const step = await kit.travelToStation(operation, bot, plan.hubStationID);
    if (step) return step;
  }
  return { delayMs: STEP_MS };
}

// ---------------------------------------------------------------- sales

async function sellFinished(operation, bot, kit, plan) {
  const character = readCharacter(bot.characterID);
  if (positive(character.stationID || character.structureID) === plan.hubStationID && isBotRun(plan.corporationID)) {
    const done = new Map();
    for (const target of plan.targets || []) {
      const open = plan.jobs.some((job) => job.target === target.typeID && job.status !== "done" && job.status !== "bought");
      if (!open) done.set(target.typeID, target);
    }
    let listed = 0;
    for (const [typeID, target] of done) {
      if (target.reason === "doctrine" && (target.listed || 0) >= 1) continue;
      const stacks = corpItems(plan.corporationID, plan.officeID, FLAG_CORP_HANGAR_1 + INDUSTRY_DIVISION - 1)
        .filter((item) => positive(item.typeID) === positive(typeID) && !(item.singleton && isBlueprintItem(item)));
      for (const stack of stacks) {
        const reference = priceOf(typeID);
        const unitCost = Number(target.unitCost) || reference * 0.8;
        const price = target.reason === "doctrine"
          ? Math.max(0.01, Math.round(Math.max(unitCost * 1.05, reference * 0.85) * 100) / 100)
          : Math.max(0.01, Math.round(Math.max(unitCost * 1.1, reference * 0.97) * 100) / 100);
        const quantity = target.reason === "doctrine" ? units(stack) : units(stack);
        const result = await deps.trade().listSellOrder(bot.characterName, stack.itemID, quantity, price, 90, {
          corporationID: plan.corporationID, hangarDivision: INDUSTRY_DIVISION, walletDivision: WALLET_DIVISION,
        }).catch((error) => ({ success: false, message: String(error && error.message || error) }));
        if (result && result.success) {
          listed += 1;
          target.listed = (target.listed || 0) + 1;
          plan.sold = [...(plan.sold || []), { at: new Date().toISOString(), typeID, quantity, price }].slice(-50);
        }
      }
    }
    if (listed) {
      note(plan, `Listed ${listed} finished stack(s) for sale at headquarters.`);
      savePlan(plan);
    }
  }
  return kit.finish(operation, `Industry shift done: ${Number(operation.jobsDone || 0)} job(s) delivered.`);
}

// ---------------------------------------------------------------- director hooks

// Industry pilots build whenever their corp has work; other pilots help when
// there is more queued work than builders (about one per three open jobs).
function shouldAssign(bot, options = {}) {
  if (!enabled() || !bot) return false;
  if (bot.specialty !== "industry" && options.anySpecialty !== true) return false;
  const corporationID = positive(bot.corporationID);
  if (!(corporationID > 0 && isBotRun(corporationID) && hasWork(corporationID))) return false;
  if (bot.specialty === "industry") return true;
  const plan = getPlan(corporationID);
  const queued = (plan && plan.jobs || []).filter((job) => job.status === "queued").length;
  return activeBuilders(corporationID) < Math.ceil(queued / 3);
}

function noteBuilder(corporationID, characterID) {
  const corp = positive(corporationID);
  if (!memory.builders.has(corp)) memory.builders.set(corp, new Map());
  memory.builders.get(corp).set(positive(characterID), Date.now());
}

function activeBuilders(corporationID) {
  const builders = memory.builders.get(positive(corporationID));
  if (!builders) return 0;
  let count = 0;
  for (const [characterID, seenAt] of builders) {
    if (Date.now() - seenAt < 10 * 60_000) count += 1;
    else builders.delete(characterID);
  }
  return count;
}

function describe(corporationID) {
  const plan = getPlan(corporationID);
  if (!plan) return "No industry plan.";
  const counts = {};
  for (const job of plan.jobs || []) counts[job.status] = (counts[job.status] || 0) + 1;
  return `Industry plan for ${plan.corporationID} at ${plan.hubStationID}: ${plan.targets.length} target(s); jobs ${JSON.stringify(counts)}; planned ${plan.plannedAt}.`;
}

module.exports = {
  INDUSTRY_DIVISION,
  advance,
  describe,
  ensureBuilderRoles,
  getPlan,
  hasWork,
  planCorporation,
  rawDemand,
  shouldAssign,
  speed,
  wantsDelivery,
  _testing: {
    claimJob,
    priceOf,
    doctrineTargets,
    filetimeToMs,
    memory,
    deps,
    setRepo(value) { repo = value; },
    reset() { memory.plans = null; memory.prices.clear(); memory.demand.clear(); memory.noPlan.clear(); memory.profitCursor = 0; memory.candidates = null; repo = null; },
  },
};
