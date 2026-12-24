"use strict";

// Evaluate the actual modules with an in-memory dependency table. No default
// require fall-through: a new service must be explicitly modelled here.
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(path.join(__dirname, ".."));
const services = path.join(root, "integration/server/server/src/services/playerbots");
function source(file) {
  return fs.readFileSync(path.join(services, "playerBot" + file + ".js"), "utf8");
}
const worker = source("MarketSnapshot.worker");
const score = Function(worker.slice(worker.indexOf("function scoreSnapshotStationsForPackage("),
  worker.indexOf("function handleTask(")) + "\nreturn scoreSnapshotStationsForPackage;")();

// Synthetic corporation structures in a null-security system.
// Other pilots, items, prices, stocks and authorities are synthetic.
const HQ = 1000000099001, REFINERY = HQ + 1, HUB = 60014935, SYSTEM = 30000848;
const AMMO = 211, HULL = 628;
const ammo = quantity => ({ typeID: AMMO, quantity });
const offer = (stationID, quantity = 300, price = 1) => ({ stationID, quantity, price });
function fixture({ useActualBudget = false } = {}) {
  const bot = { characterID: 91000011, characterName: "Pilot", corporationID: 98000001,
    shipTypeID: HULL, solarSystemID: SYSTEM, connected: true };
  const character = { ...bot, shipID: 12345, structureID: HQ, allianceID: 0 };
  const rung = { name: "Refit", hullTypeID: HULL, replenishOnly: true, fitCargoPlan: [ammo(900)] };
  const structure = structureID => ({
    structureID, itemID: structureID, solarSystemID: SYSTEM, ownerCorpID: bot.corporationID,
    ownerID: bot.corporationID, typeID: 35834, dockable: true,
  });
  const f = {
    bot, character, rung, useActualBudget, now: 1000000, wallet: 1e9, required: 1e6,
    structures: new Map([[HQ, structure(HQ)], [REFINERY, structure(REFINERY)]]),
    security: -0.218329, home: HQ, registered: 0, limit: 6, human: false,
    onShip: [{ ...ammo(800), flagID: 5 }], hangars: {}, books: new Map([[AMMO, [offer(HQ)]]]),
    reference: 1, route: "queued", saved: [], cancel: 0, sessions: 0, checks: [],
    sync: 0, stocksSync: 0, inStocks: false, queries: [], refs: [], grants: 0, purchases: 0,
    quote: needs => score(needs, f.books),
  };
  const economy = {
    BOT_HUB_STATION_ID: HUB, getHubStationIDForBot: () => HUB,
    getUpgradePlanningCandidates: (needs, hubs) => {
      if (hubs) throw Error("restock query used for an upgrade");
      f.queries.push(needs);
      return f.cold ? null : f.quote(needs);
    },
    getPlanningReferencePrices: ids => {
      f.refs.push(ids);
      return f.refCold ? null : new Map(ids.map(id => [id, f.reference]));
    },
    findSellStationsForPackage: needs => {
      if (f.inStocks) f.stocksSync++;
      else f.sync++;
      return f.quote(needs);
    },
  };
  const worldData = {
    getStationByID: stationID => stationID >= 60000000 && stationID < 61000000
      ? { stationID, solarSystemID: 30000145 } : null,
    getStructureByID: id => f.structures.get(id),
    getSolarSystemByID: id => ({ solarSystemID: id, security: id === 30000145 ? 0.8 : f.security }),
  };
  const state = {
    getStructureByID: worldData.getStructureByID,
    isDockingServiceOnline: () => !f.offline,
    canCharacterDockAtStructure: (session, structure, options = {}) =>
      f.noDock || f.offline ? { success: false }
        : state.canShipTypeDockAtStructure(options.shipTypeID || session.shipTypeID, structure),
    hasStructureOneWayUndockRestriction: (_, typeID) => typeID === f.oneWay,
    canShipTypeDockAtStructure: typeID => ({ success: typeID !== f.noHull }),
  };
  const capacity = {
    getBotSystemID: actor => actor.solarSystemID, getMaxAutonomousBotsPerSystem: () => f.limit,
    getHumanControlledBotIDs: () => new Set(f.human ? [bot.characterID] : []),
  };
  const deps = {
    playerBotUnitBasePrice: require(path.join(services, "playerBotUnitBasePrice.js")),
    tableRepository: { createTableRepository: () => ({}) }, clone: { cloneValue: structuredClone },
    characterState: { peekCharacterRecord: id => f.noChar || id !== bot.characterID ? null : character },
    walletState: { getCharacterWallet: () => ({ balance: f.wallet }) },
    worldData, structureState: state,
    playerBotStructureRuntime: { isMissingCorporationHeadquarters: () => true,
      findStructurePackage: () => ({ itemID: 1 }), canCarryStructurePackage: () => false },
    playerBotCorpEconomyRuntime: { getCumulativeNetProfit: () => ({ reinvestableProfit: f.wallet }) },
    structureConstants: { STRUCTURE_SERVICE_ID: { MARKET: 5 } },
    structurePayloads: { characterHasStructureService: (...args) => {
      f.checks.push(args);
      return !f.noMarket;
    } },
    itemTypeRegistry: { resolveItemByTypeID: id => ({
      typeID: id, groupID: id === 670 ? 29 : id === 10001 ? 485 : id === 10002 ? 659 : 26, categoryID: 6,
    }) },
    itemStore: { ITEM_FLAGS: { CARGO_HOLD: 5, DRONE_BAY: 87, FIGHTER_BAY: 158 },
      listCharacterItems: () => f.onShip },
    liveFittingState: { isFittedModuleItem: item => item.flagID === 11 },
    playerBotCapacityRuntime: capacity,
    playerBotEconomyRuntime: economy,
    playerBotSpaceRuntime: { previewSystemRoute: () => ({
      success: true, hops: 9, risk: { nullsecSystemIDs: [SYSTEM], lowsecSystemIDs: [30001444, 30001443] },
    }), getActorSession: () => { f.sessions++; return {}; } },
    playerBotRuntime: { resolveBot: () => bot },
    playerBotInventoryRuntime: {
      unitsOf: item => item.quantity, countHangar: (_, id, type) => f.hangars[id]?.[type] || 0,
      countCargo: () => 0,
    },
    playerBotHomeBaseRuntime: { getHomeBase: () => ({
      stationID: f.home, systemID: f.structures.get(f.home)?.solarSystemID, kind: "structure",
    }) },
    playerBotInterruptRuntime: { isBusy: () => false, hasPending: () => false, isApplying: () => false },
    playerBotTaskRuntime: { getTask: taskID => ({ taskID, status: f.route }),
      cancelTask: () => { f.cancel++; return { success: true }; } },
    playerBotFitProgression: { MODULE_SUBSTITUTIONS: { 333: [222] } },
    playerBotWarMobilizationRuntime: { reconcileOrphanedUpgradeReservation() {} },
    playerBotIndustryCycleRuntime: { getCycle: () => null },
    playerBotTradeRuntime: {
      readQuote: () => ({ success: true, bestAsk: f.ask }),
      readBestAskOutsideJita: () => ({ success: true, bestAsk: null }),
      buy: () => { f.purchases++; return { success: false, message: "self trade rejected" }; },
    },
  };
  function load(file, hooks, extra = {}) {
    const mod = { exports: {} };
    function resolve(name) {
      const service = deps[path.basename(name)];
      if (!service) throw Error("Unmodelled service: " + name);
      return service;
    }
    const Clock = class extends Date { static now() { return f.now; } };
    Function("module", "require", "Date", "fixture", "__dirname", ...Object.keys(extra),
      source(file) + "\n" + hooks + "\n//# sourceURL=fixture-" + file + ".js")(
      mod, resolve, Clock, f, services, ...Object.values(extra));
    return mod.exports;
  }
  const corp = load("CorpMarketRuntime", "stationFor = () => fixture.registered;");
  deps.playerBotCorpMarketRuntime = {
    stationFor: () => f.registered,
    stocks: (...args) => {
      f.inStocks = true;
      try { return corp.stocks(...args); } finally { f.inStocks = false; }
    },
  };
  const ops = deps.playerBotOperationRuntime = load("OperationRuntime", `
    hasSkills = (_, type) => type !== 333;
    requiredSkillsForType = type => type;
    nextShipUpgrade = () => fixture.rung;
    if (!fixture.useActualBudget) {
      getRequiredUpgradeBalance = getPlanningUpgradeBalance = () => fixture.required;
    }
    corpShipAllowance = () => 0;
    issueCorpShipFunds = () => { fixture.grants++; return 0; };
    assertCanStart = () => null;
    boardSpareShip = () => ({ success: false });
    getOperation = () => fixture.operation;
    readOperationRecord = () => fixture.operation;
    writeOperationRecord = op => { fixture.saved.push(op); return op; };
    archiveOperation = () => false;
    saveOperationAsyncFlush = saveOperationDurable = saveOperation;
    Object.assign(module.exports, { travelToStation, stopOperation, startShipUpgrade, startCapsuleRecovery, startCombatReplenishment,
      findUpgradeMarketStation, getUpgradePackageNeeds, nextShipUpgrade, getOperation,
      getRequiredUpgradeBalance, getPlanningUpgradeBalance, corpShipAllowance, buyUnits,
      listActiveOperationRecords: () => fixture.operation ? [fixture.operation] : [],
      peekOperation: getOperation, queueUpgradeForMarketCapacity, retargetUnpurchasedUpgrade });
  `);
  deps.playerBotPiWorkPolicy = load("PiWorkPolicy", "");
  const director = deps.playerBotDirectorRuntime = load("DirectorRuntime", `
    chooseMiningEscortAssignment = () => null;
    if (typeof pendingLocalUpgrades !== "undefined") module.exports.pendingLocalUpgrades = pendingLocalUpgrades;
    Object.assign(module.exports, { explorationShipStep, chooseByWorkOrder, chooseAssignment, chooseFallbackAssignment, planDirectorUpgradeStation, planDirectorUpgradeAssignment,
      enforceUpgradeMarketArrivalLimit, chooseNakedShipRefitAssignment });
  `);
  return Object.assign(f, { deps, load, economy, ops, director,
    plan: (target = f.rung, options) => director.planDirectorUpgradeStation(bot, target, ops, options),
    upgrade: (fields = {}) => f.operation = { ...f.rung, characterID: bot.characterID,
      kind: "upgrade", status: "active", autonomous: true, stage: "to-market", spent: 0, history: [],
      maxSpend: f.required, operationID: "shopping", marketStationID: HUB, routeTaskID: "route", ...fields },
    pass: () => director.enforceUpgradeMarketArrivalLimit({ roster: [bot] }),
  });
}
module.exports = { fixture, HQ, HUB, REFINERY, SYSTEM, HULL, AMMO, ammo, offer, score, root };
