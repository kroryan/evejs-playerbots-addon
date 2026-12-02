"use strict";

// The production graph: what makes what, from the server's blueprint data.
//
// Every published blueprint and reaction formula is indexed by what it
// produces, and every T2 and T3 blueprint by the invention that yields it (a
// T1 blueprint copy plus datacores, or an ancient relic). expand() turns a
// target ("10 Hurricanes") into the jobs that build it, deepest first, and
// the raw materials nobody builds: ore minerals, planetary goods, moon
// materials, gas, salvage, datacores, relics, and anything else that only the
// market sells. Stock already held is netted out at every level, so a corp
// that has the components builds only the ship.
//
// Material use follows the blueprint's material efficiency (ME), so research
// pays off the way it does for a player. Invention plans enough attempts to
// expect the runs it needs at the invention's success chance.

const ACTIVITY = Object.freeze({
  manufacturing: 1,
  research_time: 3,
  research_material: 4,
  copying: 5,
  invention: 8,
  reaction: 9,
});

// Leaf kinds and who supplies them.
const LEAF = Object.freeze({
  MINERAL: "mineral", // miners (refined ore)
  ICE: "ice", // ice miners (refined ice)
  PLANETARY: "planetary", // PI colonies
  MOON: "moon", // moon drills
  GAS: "gas", // gas harvesters
  SALVAGE: "salvage", // salvaging after patrols
  DATACORE: "datacore", // exploration (data sites) and the market
  DECRYPTOR: "decryptor", // exploration (data sites) and the market
  RELIC: "relic", // exploration (relic sites)
  MARKET: "market", // anything else
});

const GROUP = Object.freeze({
  MINERAL: 18,
  ICE_PRODUCT: 423,
  MOON_MATERIAL: 427,
  HARVESTABLE_CLOUD: 711,
  SALVAGE: 754,
  ANCIENT_SALVAGE: 966,
  DATACORE: 333,
  DECRYPTOR: 1304,
});
const CATEGORY = Object.freeze({ PLANETARY_RESOURCE: 42, PLANETARY_COMMODITY: 43, ANCIENT_RELIC: 34, SHIP: 6 });

const DEFAULT_INVENTION_CHANCE = 0.34;
const MAX_DEPTH = 8;

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function classifyLeaf(type) {
  if (!type) return LEAF.MARKET;
  const groupID = Number(type.groupID) || 0;
  const categoryID = Number(type.categoryID) || 0;
  if (groupID === GROUP.MINERAL) return LEAF.MINERAL;
  if (groupID === GROUP.ICE_PRODUCT) return LEAF.ICE;
  if (groupID === GROUP.MOON_MATERIAL) return LEAF.MOON;
  if (groupID === GROUP.HARVESTABLE_CLOUD) return LEAF.GAS;
  if (groupID === GROUP.SALVAGE || groupID === GROUP.ANCIENT_SALVAGE) return LEAF.SALVAGE;
  if (groupID === GROUP.DATACORE) return LEAF.DATACORE;
  if (groupID === GROUP.DECRYPTOR) return LEAF.DECRYPTOR;
  if (categoryID === CATEGORY.ANCIENT_RELIC) return LEAF.RELIC;
  if (categoryID === CATEGORY.PLANETARY_RESOURCE || categoryID === CATEGORY.PLANETARY_COMMODITY) return LEAF.PLANETARY;
  return LEAF.MARKET;
}

function activityOf(definition, name) {
  const activity = definition && definition.activities && definition.activities[name];
  return activity && typeof activity === "object" ? activity : null;
}

function normalizeList(list) {
  return (Array.isArray(list) ? list : [])
    .map((entry) => ({
      typeID: positive(entry && entry.typeID),
      quantity: Math.max(0, Number(entry && entry.quantity) || 0),
      ...(entry && entry.probability != null ? { probability: Number(entry.probability) } : {}),
      ...(entry && entry.level != null ? { level: positive(entry.level) } : {}),
    }))
    .filter((entry) => entry.typeID > 0);
}

// Build the indexes once from the blueprint definitions.
function buildGraph(definitions, resolveType) {
  const producers = new Map(); // productTypeID -> producer
  const inventions = new Map(); // inventedBlueprintTypeID -> invention source
  const blueprints = new Map(); // blueprintTypeID -> definition summary
  for (const definition of definitions || []) {
    const blueprintTypeID = positive(definition && definition.blueprintTypeID);
    if (!blueprintTypeID || definition.published === false) continue;
    // Keep only the fields callers read so the graph does not retain raw SDE definitions.
    blueprints.set(blueprintTypeID, {
      blueprintTypeID,
      maxProductionLimit: Number(definition.maxProductionLimit) || 0,
    });
    for (const name of ["manufacturing", "reaction"]) {
      const activity = activityOf(definition, name);
      const product = activity && normalizeList(activity.products)[0];
      if (!product || !product.quantity) continue;
      const existing = producers.get(product.typeID);
      // Prefer manufacturing over a reaction, and the cheaper blueprint when two exist.
      if (existing && (existing.activity === "manufacturing" || name === "reaction")) continue;
      producers.set(product.typeID, {
        activity: name,
        activityID: ACTIVITY[name],
        blueprintTypeID,
        productTypeID: product.typeID,
        outputPerRun: product.quantity,
        materials: normalizeList(activity.materials),
        skills: normalizeList(activity.skills),
        timeSeconds: Math.max(1, Number(activity.time) || 1),
      });
    }
    const invention = activityOf(definition, "invention");
    if (invention) {
      for (const product of normalizeList(invention.products)) {
        if (inventions.has(product.typeID)) continue;
        inventions.set(product.typeID, {
          sourceTypeID: blueprintTypeID,
          sourceIsRelic: (resolveType(blueprintTypeID) || {}).categoryID === CATEGORY.ANCIENT_RELIC,
          inventedBlueprintTypeID: product.typeID,
          runsPerSuccess: Math.max(1, product.quantity || 1),
          probability: product.probability > 0 ? product.probability : DEFAULT_INVENTION_CHANCE,
          materials: normalizeList(invention.materials),
          skills: normalizeList(invention.skills),
          timeSeconds: Math.max(1, Number(invention.time) || 1),
        });
      }
    }
  }
  return { producers, inventions, blueprints, resolveType };
}

// Units of one material for `runs` runs at material efficiency `me` (0-10).
function materialUnits(perRun, runs, me = 0) {
  const base = Number(perRun) * runs;
  if (perRun <= 1) return Math.max(0, Math.ceil(base));
  return Math.max(runs, Math.ceil(Math.round(base * (1 - Math.min(10, Math.max(0, me)) / 100) * 100) / 100));
}

// How a blueprint is obtained: bought (T1 originals and formulas) or invented.
function blueprintSource(graph, blueprintTypeID) {
  const invention = graph.inventions.get(blueprintTypeID);
  if (invention) return { kind: "invention", invention };
  return { kind: "market" };
}

// Expand a target into jobs (deepest first) and raw leaves.
//   stock: { [typeID]: units } held already (consumed as it is used)
//   consumeStock: true to mutate options.stock in place across multiple targets
//   blueprintME: (blueprintTypeID) => ME of the copy/original that will be used
//   buildable: (producer) => false to buy that item instead of building it
function expand(graph, productTypeID, units, options = {}) {
  const stock = options.consumeStock === true && options.stock && typeof options.stock === "object"
    ? options.stock
    : { ...(options.stock || {}) };
  const blueprintME = options.blueprintME || (() => 0);
  const buildable = options.buildable || (() => true);
  const jobs = [];
  const raw = {};
  const buy = {};
  const blueprintsNeeded = new Map();

  const take = (typeID, wanted) => {
    const have = Math.max(0, Number(stock[typeID]) || 0);
    const used = Math.min(have, wanted);
    stock[typeID] = have - used;
    return wanted - used;
  };
  const addLeaf = (typeID, quantity) => {
    const kind = classifyLeaf(graph.resolveType(typeID));
    const bucket = kind === LEAF.MARKET ? buy : raw;
    bucket[typeID] = (bucket[typeID] || 0) + quantity;
  };

  const visit = (typeID, wanted, depth) => {
    const missing = take(typeID, wanted);
    if (missing <= 0) return;
    const producer = graph.producers.get(typeID);
    if (!producer || depth > MAX_DEPTH || !buildable(producer)) {
      addLeaf(typeID, missing);
      return;
    }
    const runs = Math.ceil(missing / producer.outputPerRun);
    const surplus = runs * producer.outputPerRun - missing;
    if (surplus > 0) stock[typeID] = (stock[typeID] || 0) + surplus;
    const me = producer.activity === "manufacturing" ? blueprintME(producer.blueprintTypeID) : 0;
    const materials = producer.materials.map((material) => ({
      typeID: material.typeID,
      quantity: materialUnits(material.quantity, runs, me),
    }));
    for (const material of materials) visit(material.typeID, material.quantity, depth + 1);
    const need = blueprintsNeeded.get(producer.blueprintTypeID) || { blueprintTypeID: producer.blueprintTypeID, runs: 0 };
    need.runs += runs;
    blueprintsNeeded.set(producer.blueprintTypeID, need);
    jobs.push({
      activity: producer.activity,
      activityID: producer.activityID,
      blueprintTypeID: producer.blueprintTypeID,
      productTypeID: typeID,
      runs,
      units: missing,
      outputPerRun: producer.outputPerRun,
      materials,
      depth,
      timeSeconds: producer.timeSeconds * runs,
    });
  };

  visit(positive(productTypeID), Math.max(0, Math.ceil(Number(units) || 0)), 0);
  jobs.sort((left, right) => right.depth - left.depth);

  // Blueprints that must be invented add their own inputs.
  const inventionJobs = [];
  for (const need of blueprintsNeeded.values()) {
    const source = blueprintSource(graph, need.blueprintTypeID);
    need.source = source.kind;
    if (source.kind !== "invention") continue;
    const invention = source.invention;
    const successes = Math.ceil(need.runs / invention.runsPerSuccess);
    const attempts = Math.ceil(successes / invention.probability);
    need.inventionAttempts = attempts;
    need.inventionSourceTypeID = invention.sourceTypeID;
    for (const material of invention.materials) addLeaf(material.typeID, material.quantity * attempts);
    if (invention.sourceIsRelic) addLeaf(invention.sourceTypeID, attempts);
    inventionJobs.push({
      activity: "invention",
      activityID: ACTIVITY.invention,
      blueprintTypeID: invention.sourceTypeID,
      productTypeID: need.blueprintTypeID,
      runs: attempts,
      materials: invention.materials.map((material) => ({ typeID: material.typeID, quantity: material.quantity * attempts })),
      sourceIsRelic: invention.sourceIsRelic,
      depth: MAX_DEPTH + 1,
      timeSeconds: invention.timeSeconds * attempts,
    });
  }

  return {
    jobs: [...inventionJobs, ...jobs],
    raw,
    buy,
    blueprints: [...blueprintsNeeded.values()],
  };
}

// Raw leaves grouped by who supplies them.
function groupLeaves(graph, leaves) {
  const grouped = {};
  for (const [typeID, quantity] of Object.entries(leaves || {})) {
    const kind = classifyLeaf(graph.resolveType(Number(typeID)));
    grouped[kind] ||= {};
    grouped[kind][typeID] = (grouped[kind][typeID] || 0) + quantity;
  }
  return grouped;
}

// The server's graph, built once per process.
let serverGraph = null;
function getServerGraph() {
  if (serverGraph) return serverGraph;
  const staticData = require("../industry/industryStaticData");
  const registry = require("../inventory/itemTypeRegistry");
  serverGraph = buildGraph(staticData.listBlueprintDefinitions(), (typeID) => registry.resolveItemByTypeID(Number(typeID)));
  return serverGraph;
}

module.exports = {
  ACTIVITY,
  LEAF,
  buildGraph,
  blueprintSource,
  classifyLeaf,
  expand,
  getServerGraph,
  groupLeaves,
  materialUnits,
  _testing: { reset: () => { serverGraph = null; } },
};
