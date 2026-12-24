"use strict";

// Keep the same controlled market, inventory and ACL providers as the
// local-market suite. Reload the full Operation module so that record I/O,
// assertCanStart, required balance and the complete upgrade path are real.
const { fixture, HUB, HULL } = require("./local-market-fixture.cjs");

function dashboardFixture(count = 1) {
  const f = fixture({ useActualBudget: true });
  f.rung.moduleTypeIDs = [];
  const roster = Array.from({ length: count }, (_, i) => ({
    ...f.bot, characterID: f.bot.characterID + i, characterName: "Pilot" + i, specialty: "security",
  }));
  const ids = roster.map(bot => bot.characterID);
  const byID = new Map(roster.map(bot => [bot.characterID, bot]));
  const seen = { wakes: [], log: [], cancelled: [], resumed: [], released: [], flush: 0, calls: [] };
  let table = {};
  const history = {};
  const repository = {
    ensureTable() {},
    read(name, key) {
      if (name === "playerBotOperationHistory") return { success: true, data: history };
      if (name !== "playerBots") return { success: false };
      const data = key === "/" ? table : table[key.slice(1)];
      return { success: data !== undefined, data };
    },
    write(name, key, row) {
      if (name === "playerBotOperationHistory") {
        history[key.slice(1)] = JSON.parse(JSON.stringify(row));
        return { success: true };
      }
      if (name !== "playerBots" || !key.startsWith("/_playerBotOperation_")) throw Error("unexpected write " + key);
      table[key.slice(1)] = JSON.parse(JSON.stringify(row));
      return { success: true };
    },
    flushTableSync() { seen.flush++; return { success: true }; },
    flushTable() { seen.flush++; return { success: true }; },
  };
  const playerBots = {
    getBotByCharacterID: id => byID.get(id),
    resolveBot: name => roster.find(bot => bot.characterName === name),
  };
  const tasks = f.deps.playerBotTaskRuntime;
  tasks.resumeBot = bot => { seen.resumed.push(bot.characterID); return { success: true }; };
  tasks.cancelTask = id => { seen.cancelled.push(id); return { success: true }; };
  Object.assign(f.deps, {
    tableRepository: { createTableRepository: () => repository },
    playerBotRuntime: playerBots,
    playerBotLocalDefenseAdapter: { hasLease: () => false },
    playerBotAutonomyRuntime: { ensureIndustryCycleStep: id => seen.wakes.push(id) },
    playerBotCorpCommands: {
      releasePilots: (_, group) => seen.released.push(...group),
      appendCommandLog: (corp, row) => seen.log.push({ corp, ...row }),
    },
    characterState: { peekCharacterRecord: id => byID.has(id) ? {
      ...f.character, characterID: id, shipID: f.character.shipID + id - ids[0],
    } : null },
    walletState: { getCharacterWallet: id => ({ balance: f.walletByID?.get(id) ?? f.wallet }) },
    corporationState: { getCorporationRecord: () => ({ allianceID: 0 }) },
    fittingStore: { findFittingByID: () => ({ name: "Saved", ownerID: ids[0] }) },
    playerBotFitPlanner: { buildFitPlan: () => ({ success: true, plan: {
      shipTypeID: HULL, moduleTypeIDs: [], droneTypeIDs: [], fighterTypeIDs: [], fitSlotPlan: [], cargoPlan: [],
    } }) },
    playerBotProvisioningRuntime: { DEFAULT_STARTING_CAPITAL: 0 },
  });
  f.economy.getHubStationIDForBot = () => f.hub || HUB;
  f.economy.getSeedReferencePrice = id => f.price?.(id) ?? f.reference;
  f.economy.getJitaReferencePrice = () => 0;
  f.economy.getPlanningReferencePrices = ids => {
    f.refs.push(ids);
    return f.refCold ? null : new Map(ids.map(id => [id, f.price?.(id) ?? f.reference]));
  };
  f.deps.playerBotCapacityRuntime.getHumanControlledBotIDs = () => new Set(f.human ? ids : []);
  f.deps.structurePayloads.characterHasStructureService = (session, station, service) => {
    f.checks.push([session, station, service]);
    return !f.noMarket && !f.denied?.has(session.characterID);
  };
  f.limit = count + 2;
  const dashboard = f.load("DashboardCommands", "").createDashboardCommands();
  function reload(bytes = JSON.stringify(table)) {
    table = JSON.parse(bytes);
    const operations = f.deps.playerBotOperationRuntime = f.load("OperationRuntime", `
      nextShipUpgrade = () => fixture.rung;
      requiredSkillsForType = id => id;
      hasSkills = () => true;
      canPickRung = () => true;
      corpShipAllowance = () => 0;
      issueCorpShipFunds = () => { fixture.grants++; return 0; };
    `);
    const original = operations.startShipUpgrade;
    operations.startShipUpgrade = (name, role, options) => {
      seen.calls.push({ name, role, options });
      return original(name, role, options);
    };
    f.ops = operations;
    f.director = f.deps.playerBotDirectorRuntime = f.load("DirectorRuntime", "");
  }
  reload();
  return Object.assign(f, {
    roster, ids, seen, reload,
    snapshot: () => JSON.stringify(table),
    command: (args = {}, group = ids) => dashboard.runBotCommand(group, "upgrade", args),
    get: (id = ids[0]) => f.ops.getOperation(id),
    edit: changes => f.ops.saveOperation({ ...f.get(), ...changes }),
    pass: () => f.director._testing.enforceUpgradeMarketArrivalLimit({ roster }),
  });
}
module.exports = { dashboardFixture };
