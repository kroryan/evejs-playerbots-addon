"use strict";

// Heap used as a share of its limit (V8), for the roster-growth guard.
const SEED_HEAP_LIMIT_PERCENT = () => Math.max(30, Math.min(95, Number(process.env.EVEJS_PLAYER_BOTS_SEED_HEAP_PERCENT) || 75));
function seedHeapPercent() {
  try {
    const stats = require("node:v8").getHeapStatistics();
    return Math.round((Number(stats.used_heap_size) / Math.max(1, Number(stats.heap_size_limit))) * 100);
  } catch (_) {
    return 0;
  }
}

const UPKEEP_SPECIALTIES = new Set(["industry", "trade", "planetary"]);
const UPKEEP_CHECK_IN_MS = 4 * 60 * 60_000;
const MAX_UPKEEP_ADMITS = 500;
const UPKEEP_GROUP_SIZE = 25;
const lastUpkeepAt = new Map(); // characterID -> last upkeep cycle it joined
const UPKEEP_SPREAD_MS = 15 * 60_000;

const crypto = require("node:crypto");
const http = require("node:http");
const { monitorEventLoopDelay, performance } = require("node:perf_hooks");

const MAX_BODY_BYTES = 16 * 1024;
// Six base64 PNGs of a corporation logo, 32 to 1024 pixels.
const MAX_LOGO_BODY_BYTES = 12 * 1024 * 1024;
const CYCLE_TTL_MS = 30 * 60 * 1000;
const ROSTER_SEED_RETRY_MS = 15_000;
const LOAD_SAMPLE_INTERVAL_MS = 5_000;
const REQUIRED_LOAD_SAMPLES_BEFORE_SEED = 2;

function sendJson(response, statusCode, body) {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(statusCode, {
    "cache-control": "no-store",
    "content-length": payload.length,
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  response.end(payload);
}

function createPlayerBotAddonApiRuntime(options = {}) {
  const host = String(options.host || process.env.EVEJS_PLAYER_BOTS_ADDON_API_HOST || "127.0.0.1").trim();
  const portValue = Number(options.port ?? process.env.EVEJS_PLAYER_BOTS_ADDON_API_PORT ?? 26004);
  const port = Number.isInteger(portValue) && portValue >= 0 && portValue <= 65_535
    ? portValue
    : 26_004;
  const token = String(options.token ?? process.env.EVEJS_PLAYER_BOTS_ADDON_TOKEN ?? "").trim();
  const playerBots = options.playerBots || require("./playerBotRuntime");
  const autonomy = options.autonomy || require("./playerBotAutonomyRuntime");
  const dashboard = options.dashboard || require("./playerBotDashboardRuntime").createPlayerBotDashboardRuntime({
    playerBots,
    autonomy,
  });
  const configuration = options.configuration || require("./playerBotConfigurationRuntime");
  const director = options.director || require("./playerBotDirectorRuntime");
  const corpCommands = options.corpCommands || require("./playerBotCorpCommands");
  const botCommands = options.botCommands || require("./playerBotDashboardCommands").createDashboardCommands();
  let restoreTimer = null;
  const getConnectedCharacterIDs = options.getConnectedCharacterIDs || (() =>
    require("./playerBotSpaceRuntime").getConnectedBotCharacterIDs());
  const logger = options.logger || require("../../utils/logger");
  const telemetry = options.telemetry || require("./playerBotPerformanceTelemetry").getTelemetry();
  const loadController = options.loadController || require("./playerBotLoadController").getPlayerBotLoadController();
  const corporationLogos = options.corporationLogos || require("./playerBotCorporationLogoStore").getCorporationLogoStore();
  const fleetCommand = options.fleetCommand || require("./playerBotFleetCommandRuntime");
  const grievances = options.grievances || require("./playerBotGrievanceRuntime");
  const alliances = options.alliances || require("./playerBotAllianceFormationRuntime");
  const eventLoopDelay = options.eventLoopDelayMonitor || monitorEventLoopDelay({ resolution: 20 });
  const getEventLoopDelayP95Ms = options.getEventLoopDelayP95Ms || (() => Number(eventLoopDelay.percentile(95)) / 1_000_000 || 0);
  eventLoopDelay.enable();
  let cpuSampleUsage = process.cpuUsage();
  let cpuSampleAtMs = performance.now();
  let processCpuPercent = 0;
  let highCpuSamples = 0;
  let sampledEventLoopP95Ms = 0;
  let loadSampleCount = 0;
  const isLoadTelemetryReady = options.isLoadTelemetryReady || (() => loadSampleCount >= REQUIRED_LOAD_SAMPLES_BEFORE_SEED);
  const seedSafetyLimits = configuration.ROSTER_SEED_SAFETY_LIMITS || {
    batchSize: 10,
    eventLoopP95Ms: 250,
    processCpuPercent: 900,
    maximumSingleBotMs: 1_000,
  };
  function effectiveSeedLimits(settings = configuration.getSettings()) {
    return {
      configuredBatchSize: Math.max(1, Math.trunc(Number(settings.rosterSeedBatchSize) || 5)),
      batchSize: Math.min(seedSafetyLimits.batchSize, Math.max(1, Math.trunc(Number(settings.rosterSeedBatchSize) || 5))),
      configuredEventLoopP95Ms: Math.max(25, Number(settings.rosterSeedMaxEventLoopP95Ms) || 100),
      eventLoopP95Ms: Math.min(seedSafetyLimits.eventLoopP95Ms, Math.max(25, Number(settings.rosterSeedMaxEventLoopP95Ms) || 100)),
      configuredProcessCpuPercent: Math.max(25, Number(settings.rosterSeedMaxProcessCpuPercent) || 85),
      processCpuPercent: Math.min(seedSafetyLimits.processCpuPercent, Math.max(25, Number(settings.rosterSeedMaxProcessCpuPercent) || 85)),
      configuredMaximumSingleBotMs: Math.max(25, Number(settings.rosterSeedMaximumSingleBotMs) || 1_000),
      maximumSingleBotMs: Math.min(seedSafetyLimits.maximumSingleBotMs, Math.max(25, Number(settings.rosterSeedMaximumSingleBotMs) || 1_000)),
    };
  }
  const loadSampleTimer = setInterval(() => {
    const now = performance.now();
    const elapsedMs = Math.max(1, now - cpuSampleAtMs);
    const delta = process.cpuUsage(cpuSampleUsage);
    cpuSampleUsage = process.cpuUsage();
    cpuSampleAtMs = now;
    processCpuPercent = Math.max(0, ((delta.user + delta.system) / 1_000) / elapsedMs * 100);
    const cpuLimit = effectiveSeedLimits().processCpuPercent;
    highCpuSamples = processCpuPercent > cpuLimit ? highCpuSamples + 1 : 0;
    sampledEventLoopP95Ms = Math.max(0, Number(getEventLoopDelayP95Ms()) || 0);
    loadSampleCount += 1;
    loadController.updateLoad({
      eventLoopP95Ms: currentEventLoopP95Ms(),
      processCpuPercent,
    });
    if (typeof eventLoopDelay.reset === "function") eventLoopDelay.reset();
  }, LOAD_SAMPLE_INTERVAL_MS);
  loadSampleTimer.unref();
  let server = null;
  let cycle = null;
  let rosterSeedRunning = false;
  let lastRosterSeedBatch = null;

  function tokenMatches(request) {
    const header = String(request.headers.authorization || "");
    const supplied = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const left = Buffer.from(token);
    const right = Buffer.from(supplied);
    return supplied.length === token.length && crypto.timingSafeEqual(left, right);
  }

  function cyclePayload() {
    const effectiveConcurrency = recommendedCycleConcurrency(cycle.settings);
    cycle.effectiveConcurrency = effectiveConcurrency;
    return {
      cycleID: cycle.cycleID,
      characterIDs: [...cycle.characterIDs],
      connectedCount: cycle.characterIDs.length,
      rosterCount: cycle.rosterCount,
      effectiveConcurrency,
      eventLoopP95Ms: Math.round(currentEventLoopP95Ms() * 10) / 10,
      processCpuPercent: Math.round(processCpuPercent * 10) / 10,
      completedCharacterIDs: [...cycle.results.keys()],
      startedAtMs: cycle.startedAtMs,
      spreadMs: Number(cycle.spreadMs) || 0,
    };
  }

  function expireCycle(nowMs = Date.now()) {
    if (cycle && cycle.running.size === 0 && nowMs - cycle.lastActivityAtMs >= CYCLE_TTL_MS) cycle = null;
  }

  function rosterSeedStatus() {
    const settings = configuration.getSettings();
    const limits = effectiveSeedLimits(settings);
    return {
      enabled: settings.rosterSeedEnabled === true,
      running: rosterSeedRunning,
      loadTelemetryReady: Boolean(isLoadTelemetryReady()),
      target: Number(settings.rosterTarget) || 0,
      configuredBatchSize: limits.configuredBatchSize,
      batchSize: limits.batchSize,
      intervalMs: Number(settings.rosterSeedIntervalMs) || 0,
      eventLoopP95Ms: Math.round(currentEventLoopP95Ms() * 10) / 10,
      configuredEventLoopSafetyLimitMs: limits.configuredEventLoopP95Ms,
      eventLoopSafetyLimitMs: limits.eventLoopP95Ms,
      processCpuPercent: Math.round(processCpuPercent * 10) / 10,
      configuredProcessCpuSafetyLimitPercent: limits.configuredProcessCpuPercent,
      processCpuSafetyLimitPercent: limits.processCpuPercent,
      maximumSingleBotMs: limits.maximumSingleBotMs,
      configuredStepConcurrency: Math.max(1, Math.min(100, Math.trunc(Number(settings.addonConcurrency) || 100))),
      effectiveStepConcurrency: cycle
        ? recommendedCycleConcurrency(cycle.settings)
        : recommendedCycleConcurrency(settings),
      lastBatch: lastRosterSeedBatch,
    };
  }

  function currentEventLoopP95Ms() {
    return Math.max(sampledEventLoopP95Ms, Math.max(0, Number(getEventLoopDelayP95Ms()) || 0));
  }

  function recommendedCycleConcurrency(settings = configuration.getSettings()) {
    const configured = Math.max(1, Math.min(100, Math.trunc(Number(settings.addonConcurrency) || 100)));
    const loopP95Ms = currentEventLoopP95Ms();
    if (loopP95Ms > 250 || processCpuPercent > 95) return 1;
    if (loopP95Ms > 100 || processCpuPercent > 85) return Math.min(2, configured);
    if (loopP95Ms > 50 || processCpuPercent > 70) return Math.min(4, configured);
    return configured;
  }

  async function reserveCycleCapacity(cycleID, characterID, timeoutMs = 120_000) {
    const deadline = Date.now() + timeoutMs;
    while (cycle && cycle.cycleID === cycleID) {
      if (cycle.results.has(characterID)) return "cached";
      if (cycle.running.has(characterID)) return "running";
      if (cycle.running.size < recommendedCycleConcurrency(cycle.settings)) {
        cycle.running.add(characterID);
        return "reserved";
      }
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  async function readBody(request, maxBytes = MAX_BODY_BYTES) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > maxBytes) {
        const error = new Error("request body exceeds the size limit");
        error.statusCode = 413;
        throw error;
      }
      chunks.push(chunk);
    }
    if (!size) return {};
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("object expected");
      return parsed;
    } catch {
      const error = new Error("request body must be a JSON object");
      error.statusCode = 400;
      throw error;
    }
  }

  async function route(request, response) {
    const url = new URL(request.url || "/", "http://playerbots-addon.local");
    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, { healthy: true, service: "evejs-playerbots-addon-api" });
      return;
    }
    if (!token || !tokenMatches(request)) {
      sendJson(response, 401, { error: "PLAYERBOTS_ADDON_UNAUTHORIZED" });
      return;
    }
    // A dashboard read can wait in the socket queue while the game loop is
    // busy. Once the dashboard has given up on it (its deadline header) or
    // closed the connection, building the answer only adds to the backlog.
    if (request.method === "GET" && url.pathname.startsWith("/v1/dashboard/")) {
      const deadline = Number(request.headers["x-playerbots-deadline"]);
      if (request.socket.destroyed || (Number.isFinite(deadline) && deadline > 0 && Date.now() > deadline)) {
        telemetry.recordWork("dashboard.expired", 0);
        if (!request.socket.destroyed) sendJson(response, 503, { error: "PLAYERBOTS_DASHBOARD_REQUEST_EXPIRED" });
        return;
      }
    }
    // Territory Map add-on: static starmap and live bots and sovereignty.
    if (request.method === "GET" && url.pathname === "/v1/map/static") {
      sendJson(response, 200, require("./playerBotMapApiRuntime").buildStaticMap());
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/map/live") {
      sendJson(response, 200, require("./playerBotMapApiRuntime").buildLiveMap());
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/map/intel") {
      sendJson(response, 200, require("./playerBotMapIntelRuntime").buildIntel(url.searchParams.get("corp")));
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/map/command") {
      const body = await readBody(request);
      const result = require("./playerBotMapIntelRuntime").commandBots(body.corporationID, body.systemID, body.action, body.count);
      logger.info(`[PlayerBotsAddon] Map order ${String(body.action).slice(0, 10)} corp=${Number(body.corporationID) || 0} system=${Number(body.systemID) || 0}: ${String(result.message || "").slice(0, 160)}`);
      sendJson(response, result.success ? 200 : Number(result.statusCode) || 400, result);
      return;
    }
    // Wormhole network charted by exploration pilots (playerBotExplorationRuntime).
    if (request.method === "GET" && url.pathname === "/v1/map/wormholes") {
      sendJson(response, 200, require("./playerBotExplorationRuntime").buildWormholeMap(url.searchParams.get("corp")));
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/map/corporations") {
      sendJson(response, 200, require("./playerBotMapApiRuntime").listMapCorporations(url.searchParams.get("q") || ""));
      return;
    }
    if (request.method === "POST" && (url.pathname === "/v1/map/claim" || url.pathname === "/v1/map/unclaim")) {
      const body = await readBody(request);
      const territory = require("./playerBotTerritoryClaimsRuntime");
      const result = url.pathname === "/v1/map/claim"
        ? territory.claim(body.corporationID, body.systemID)
        : territory.unclaim(body.corporationID, body.systemID);
      sendJson(response, result.success ? 200 : Number(result.statusCode) || 400, result);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/roster") {
      const bots = playerBots.listBots();
      sendJson(response, 200, {
        characterIDs: bots.map((bot) => Number(bot.characterID)).filter((id) => Number.isSafeInteger(id) && id > 0),
        count: bots.length,
      });
      return;
    }
    if (url.pathname === "/v1/dashboard/corporation-priorities" && request.method === "POST") {
      const body = await readBody(request);
      const result = dashboard.setCorporationPriorities(
        body.corporationID,
        body.priorityIDs,
      );
      sendJson(response, result.success ? 200 : Number(result.statusCode) || 400, result);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/summary") {
      const summaryStartedAt = performance.now();
      const summary = dashboard.getSnapshot();
      telemetry.recordWork("dashboard.snapshot", performance.now() - summaryStartedAt);
      if (cycle && summary && typeof summary === "object") {
        sendJson(response, 200, {
          ...summary,
          work: {
            ...(summary.work || {}),
            currentCycle: {
              cycleID: cycle.cycleID,
              startedAt: new Date(cycle.startedAtMs).toISOString(),
              elapsedMs: Math.max(0, Date.now() - cycle.startedAtMs),
              expectedBots: cycle.characterIDs.length,
              completedBots: cycle.results.size,
              inFlightBots: cycle.running.size,
            },
          },
        });
      } else {
        sendJson(response, 200, summary);
      }
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/industry-catalog") {
      sendJson(response, 200, require("./playerBotIndustryChainRuntime").buildCatalog());
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/war-economy") {
      const economy = require("./playerBotWarEconomyRuntime").overview();
      let gangs = [];
      let capitals = [];
      try { gangs = require("./playerBotGangRuntime").status(); } catch (_) { gangs = []; }
      try { capitals = require("./playerBotCapitalRuntime").status(); } catch (_) { capitals = []; }
      // Names, not IDs, for the dashboard.
      const nameOf = (kind, id) => {
        try {
          if (kind === "corp") { const record = require("../corporation/corporationState").getCorporationRecord(Number(id)) || {}; return String(record.corporationName || record.name || ""); }
          if (kind === "pilot") { const record = require("../character/characterState").getCharacterRecord(Number(id)) || {}; return String(record.characterName || record.name || ""); }
          if (kind === "system") { const record = require("../../space/worldData").getSolarSystemByID(Number(id)) || {}; return String(record.solarSystemName || record.name || ""); }
        } catch (_) { /* unnamed */ }
        return "";
      };
      gangs = (gangs || []).map((gang) => ({ ...gang, corporationName: nameOf("corp", gang.corporationID), systemName: nameOf("system", gang.system) }));
      capitals = (capitals || []).map((capital) => ({ ...capital, corporationName: nameOf("corp", capital.corporationID), pilotName: nameOf("pilot", capital.pilotID) }));
      sendJson(response, 200, { ...economy, gangs, capitals });
      return;
    }
    // Read-only market board: bot orders, wallet trades and one commodity.
    if (request.method === "GET" && url.pathname === "/v1/dashboard/market") {
      const startedAt = performance.now();
      const payload = require("./playerBotMarketDashboardRuntime").getMarketPage({
        view: url.searchParams.get("view"),
        search: url.searchParams.get("search"),
        station: url.searchParams.get("station"),
        corporation: url.searchParams.get("corporation"),
        item: url.searchParams.get("item"),
        typeID: url.searchParams.get("typeID"),
        offset: url.searchParams.get("offset"),
        limit: url.searchParams.get("limit"),
      });
      telemetry.recordWork("dashboard.market", performance.now() - startedAt);
      sendJson(response, 200, payload);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/market-commodity") {
      const startedAt = performance.now();
      const payload = require("./playerBotMarketDashboardRuntime").getCommodityDetail({
        typeID: url.searchParams.get("typeID"),
        item: url.searchParams.get("item"),
        station: url.searchParams.get("station"),
        corporation: url.searchParams.get("corporation"),
      });
      telemetry.recordWork("dashboard.market-commodity", performance.now() - startedAt);
      if (!payload) sendJson(response, 400, { error: "MARKET_COMMODITY_REQUIRED" });
      else sendJson(response, 200, payload);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/market-commodities") {
      const startedAt = performance.now();
      const payload = require("./playerBotMarketDashboardRuntime").getCommodityBrowser({
        search: url.searchParams.get("search"),
        category: url.searchParams.get("category"),
        noOrders: url.searchParams.get("noOrders"),
        orders: url.searchParams.get("orders"),
        offset: url.searchParams.get("offset"),
        limit: url.searchParams.get("limit"),
      });
      telemetry.recordWork("dashboard.market-commodities", performance.now() - startedAt);
      sendJson(response, 200, payload);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/market-overview") {
      const startedAt = performance.now();
      const payload = require("./playerBotMarketDashboardRuntime").getMarketOverview({
        limit: url.searchParams.get("limit"),
      });
      telemetry.recordWork("dashboard.market-overview", performance.now() - startedAt);
      sendJson(response, 200, payload);
      return;
    }
    // The last 24 hours, one sample a minute (playerBotHistoryRuntime).
    if (request.method === "GET" && url.pathname === "/v1/dashboard/history") {
      sendJson(response, 200, require("./playerBotHistoryRuntime").history(url.searchParams.get("since")));
      return;
    }
    // Goods on the move: pilots carrying cargo on a job, and convoys.
    if (request.method === "GET" && url.pathname === "/v1/dashboard/freight") {
      sendJson(response, 200, require("./playerBotCargoViewRuntime").freight());
      return;
    }
    // A corporation's office hangars, by division, and its deliveries.
    if (request.method === "GET" && url.pathname === "/v1/dashboard/corp-hangars") {
      sendJson(response, 200, require("./playerBotCargoViewRuntime").corpHangars(url.searchParams.get("corporationID")));
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/ship-roadmap") {
      const startedAt = performance.now();
      const corporationID = Math.trunc(Number(url.searchParams.get("corporationID")) || 0);
      const data = require("./playerBotShipRoadmapRuntime").getSnapshot({ corporationID });
      telemetry.recordWork("dashboard.ship-roadmap", performance.now() - startedAt);
      sendJson(response, 200, data);
      return;
    }
    // A corporation's own ship fits by role, and any brain suggestion waiting.
    if (request.method === "GET" && url.pathname === "/v1/dashboard/ship-fits") {
      sendJson(response, 200, require("./playerBotCorpDoctrineRuntime").describe(url.searchParams.get("corporationID")));
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/dashboard/ship-fits") {
      const body = await readBody(request);
      const result = require("./playerBotCorpDoctrineRuntime").command(body || {});
      try { require("./playerBotShipRoadmapRuntime").invalidate(); } catch (_) { /* roadmap not loaded yet */ }
      logger.info(`[PlayerBotsAddon] Dashboard ship fits ${String(body && body.action).slice(0, 12)} corp=${Number(body && body.corporationID) || 0} role=${String(body && body.role).slice(0, 16)}: ${String(result.message || "").slice(0, 160)}`);
      sendJson(response, result.success ? 200 : 400, result);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/processes") {
      sendJson(response, 200, await require("./playerBotProcessTreeRuntime").build());
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/projects") {
      const coordinator = require("./playerBotCoordinatorProcessRuntime").status();
      let projects = [];
      try { projects = require("./playerBotProjectStore").list(); } catch (_) { projects = []; }
      // Names, not IDs; every project is shown to Luna, private ones marked.
      const corpName = (id) => {
        try { const record = require("../corporation/corporationState").getCorporationRecord(Number(id)) || {}; return String(record.corporationName || record.name || ""); } catch (_) { return ""; }
      };
      const allianceName = (id) => {
        try {
          const corporations = require("../corporation/corporationState");
          const record = typeof corporations.getAllianceRecord === "function" ? corporations.getAllianceRecord(Number(id)) || {} : {};
          return String(record.allianceName || record.name || "");
        } catch (_) { return ""; }
      };
      const rows = projects.slice(0, 500).map((project) => ({
        ...project,
        ownerName: project.level === "alliance" ? allianceName(project.allianceID) : project.level === "corporation" ? corpName(project.ownerCorporationID) : `Fleet ${project.fleetID}`,
      }));
      sendJson(response, 200, { coordinator, caps: require("./playerBotCoordinatorPlanner").DEFAULT_CAPS, projects: rows });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/director") {
      sendJson(response, 200, require("./playerBotDirectorProcessRuntime").status());
      return;
    }
    if (url.pathname === "/v1/dashboard/recall") {
      const recall = require("./playerBotRecallRuntime");
      if (request.method === "POST") sendJson(response, 200, recall.start());
      else sendJson(response, 200, recall.status());
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/kills") {
      sendJson(response, 200, dashboard.getKillboardSnapshot());
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/bots") {
      sendJson(response, 200, dashboard.listBots({
        offset: url.searchParams.get("offset"),
        limit: url.searchParams.get("limit"),
        specialty: url.searchParams.get("specialty"),
        corporationID: url.searchParams.get("corporationID"),
        search: url.searchParams.get("search"),
        state: url.searchParams.get("state"),
        activity: url.searchParams.get("activity"),
        reason: url.searchParams.get("reason"),
        sort: url.searchParams.get("sort"),
      }));
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/activity") {
      sendJson(response, 200, dashboard.getActivity());
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/bot") {
      const detail = dashboard.getBotDetail(url.searchParams.get("characterID"));
      if (!detail) return sendJson(response, 404, { error: "PLAYERBOT_NOT_FOUND" });
      sendJson(response, 200, detail);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/corporation") {
      const detail = dashboard.getCorporationDetail(url.searchParams.get("corporationID"));
      if (!detail) return sendJson(response, 404, { error: "PLAYERBOT_CORPORATION_NOT_FOUND" });
      sendJson(response, 200, detail);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/corporation-logos") {
      sendJson(response, 200, corporationLogos.list());
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/corporation-logo") {
      const bytes = corporationLogos.read(url.searchParams.get("corporationID"), url.searchParams.get("size"));
      if (!bytes) return sendJson(response, 404, { error: "CORPORATION_LOGO_NOT_FOUND" });
      response.writeHead(200, {
        "cache-control": "no-store",
        "content-length": bytes.length,
        "content-type": "image/png",
        "x-content-type-options": "nosniff",
      });
      response.end(bytes);
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/dashboard/corporation-logo") {
      const body = await readBody(request, MAX_LOGO_BODY_BYTES);
      const result = body.remove === true
        ? corporationLogos.remove(body.corporationID)
        : corporationLogos.store(body.corporationID, body.images);
      if (result.success) {
        logger.info(`[PlayerBotsAddon] Dashboard ${body.remove === true ? "removed" : "saved"} the logo of corporation ${result.corporationID}.`);
      }
      sendJson(response, result.success ? 200 : Number(result.statusCode) || 400, result);
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/dashboard/corp-command") {
      const body = await readBody(request);
      const result = corpCommands.runCorporationCommand(body.corporationID, body.action, body.args || {});
      if (String(body.action || "").startsWith("industry-queue-") || body.action === "ships-set" || body.action === "ships-clear") {
        try { require("./playerBotShipRoadmapRuntime").invalidate(); } catch (_) { /* roadmap not loaded yet */ }
      }
      if (typeof dashboard.invalidate === "function") dashboard.invalidate();
      logger.info(`[PlayerBotsAddon] Dashboard corporation order ${String(body.action).slice(0, 20)} corp=${Number(body.corporationID) || 0}: ${String(result.message || "").slice(0, 160)}`);
      sendJson(response, result.success ? 200 : 400, result);
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/dashboard/bot-command") {
      const body = await readBody(request);
      const result = botCommands.runBotCommand(body.characterIDs, body.action, body.args || {});
      if (typeof dashboard.invalidate === "function") dashboard.invalidate();
      logger.info(`[PlayerBotsAddon] Dashboard pilot order ${String(body.action).slice(0, 20)} pilots=${Array.isArray(body.characterIDs) ? body.characterIDs.length : 1}: ${String(result.message || "").slice(0, 160)}`);
      sendJson(response, result.success ? 200 : 400, result);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/fleets") {
      const startedAt = performance.now();
      const overview = fleetCommand.getOverview();
      telemetry.recordWork("dashboard.fleets", performance.now() - startedAt);
      sendJson(response, 200, overview);
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/dashboard/fleet-command") {
      const body = await readBody(request);
      const result = fleetCommand.runCommand({
        commanderID: body.commanderID,
        action: body.action,
        args: body.args || {},
      });
      if (typeof dashboard.invalidate === "function") dashboard.invalidate();
      logger.info(`[PlayerBotsAddon] Dashboard fleet order ${String(body.action).slice(0, 20)} fc=${Number(body.commanderID) || 0}: ${String(result.message || "").slice(0, 160)}`);
      sendJson(response, result.success ? 200 : Number(result.statusCode) || 400, result);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/alliances") {
      sendJson(response, 200, alliances.getOverview());
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/dashboard/alliance-command") {
      const body = await readBody(request, MAX_LOGO_BODY_BYTES);
      const result = alliances.runCommand(body);
      logger.info(`[PlayerBotsAddon] Dashboard alliance order ${String(body.action).slice(0, 12)}: ${String(result.message || "").slice(0, 160)}`);
      sendJson(response, result.success ? 200 : 400, result);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/story") {
      // The living universe (docs/living-universe.md): the story so far and
      // what the pilots are up to.
      const story = require("./playerBotStoryRuntime");
      let life = null;
      let social = null;
      try { life = require("./playerBotLifeRuntime").status(); } catch (_) { life = null; }
      try { social = require("./playerBotSocialRuntime").status(); } catch (_) { social = null; }
      sendJson(response, 200, { ...story.brief(0), log: story.recent(200), status: story.status(), life, social });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/reputation") {
      sendJson(response, 200, grievances.getOverview());
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/dashboard/reputation-command") {
      const body = await readBody(request);
      const result = grievances.runCommand({
        corporationID: body.corporationID, targetCorporationID: body.targetCorporationID, action: body.action,
      });
      logger.info(`[PlayerBotsAddon] Dashboard reputation order ${String(body.action).slice(0, 12)} corp=${Number(body.corporationID) || 0} target=${Number(body.targetCorporationID) || 0}: ${String(result.message || "").slice(0, 160)}`);
      sendJson(response, result.success ? 200 : 400, result);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/operations") {
      const query = {
        offset: url.searchParams.get("offset"),
        limit: url.searchParams.get("limit"),
        status: url.searchParams.get("status"),
        kind: url.searchParams.get("kind"),
        search: url.searchParams.get("search"),
        sort: url.searchParams.get("sort"),
        dir: url.searchParams.get("dir"),
      };
      const payload = typeof dashboard.getOperationHistoryPage === "function"
        ? dashboard.getOperationHistoryPage(query)
        : dashboard.getOperations(query.limit);
      sendJson(response, 200, payload);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/operation") {
      const operationID = String(url.searchParams.get("operationID") || "").slice(0, 100);
      const operation = typeof dashboard.getOperationDetails === "function"
        ? dashboard.getOperationDetails(operationID)
        : null;
      if (!operation) {
        sendJson(response, 404, { error: "PLAYERBOT_OPERATION_NOT_FOUND" });
        return;
      }
      sendJson(response, 200, { operation });
      return;
    }
    if (url.pathname === "/v1/dashboard/name-library") {
      const names = options.nameLibrary || require("./playerBotNameLibraryRuntime").getRuntime();
      if (request.method === "GET") return sendJson(response, 200, names.getStatus());
      if (request.method === "POST") {
        const body = await readBody(request);
        return sendJson(response, 200, names.saveText(body.text));
      }
      return sendJson(response, 405, { error: "Method not allowed." });
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/settings") {
      const effectiveAutoworkEnabled = typeof director.isEnabled === "function" ? director.isEnabled() : null;
      sendJson(response, 200, {
        settings: { ...configuration.getSettings(), ...(typeof effectiveAutoworkEnabled === "boolean" ? { autoworkEnabled: effectiveAutoworkEnabled } : {}) },
        effectiveAutoworkEnabled,
      });
      return;
    }
    if (url.pathname === "/v1/dashboard/roster-reset") {
      const reset = require("./playerBotRosterResetRuntime");
      if (request.method === "GET") {
        sendJson(response, 200, { reset: reset.getStatus(), confirmation: reset.CONFIRMATION });
        return;
      }
      if (request.method === "POST") {
        const body = await readBody(request);
        const result = reset.startReset({
          confirmation: body && body.confirmation,
          seedAfterReset: body && body.seedAfterReset === true,
        });
        sendJson(response, result.success ? 202 : 400, result.success
          ? { reset: result.state, message: result.message }
          : { error: result.message });
        return;
      }
    }
    if (url.pathname === "/v1/dashboard/world-seed") {
      const worldSeed = require("./playerBotWorldSeedRuntime");
      if (request.method === "GET") {
        const only = String(url.searchParams.get("only") || "").split(",").map(Number).filter(Boolean);
        const wantPlan = url.searchParams.get("plan") === "1";
        const seedValue = url.searchParams.has("seed") ? Number(url.searchParams.get("seed")) : (wantPlan ? worldSeed.nextSeed() : undefined);
        const gapValue = url.searchParams.has("gap") ? Number(url.searchParams.get("gap")) : worldSeed.getStatus().minGapJumps;
        const plan = wantPlan ? worldSeed.buildPlan({ onlyCorporationIDs: only, seed: seedValue, minGapJumps: gapValue }) : null;
        sendJson(response, 200, { seed: worldSeed.getStatus(), plan, confirmation: worldSeed.CONFIRMATION });
        return;
      }
      if (request.method === "POST") {
        const body = await readBody(request);
        if (body && body.action === "reroll") {
          const rerolled = worldSeed.rerollSeed();
          sendJson(response, rerolled.success ? 200 : 409, rerolled.success
            ? { seed: worldSeed.getStatus(), message: rerolled.message }
            : { error: rerolled.message });
          return;
        }
        const result = worldSeed.startSeed({
          seed: body && body.seed !== undefined ? Number(body.seed) : undefined,
          refresh: Boolean(body && body.refresh === true),
          minGapJumps: body && body.minGapJumps !== undefined ? Number(body.minGapJumps) : undefined,
          confirmation: body && body.confirmation,
          sovereignty: body && body.sovereignty !== false,
          moveBots: body && body.moveBots !== false,
          ordersAndJobs: body && body.ordersAndJobs !== false,
          onlyCorporationIDs: Array.isArray(body && body.onlyCorporationIDs) ? body.onlyCorporationIDs.slice(0, 50) : [],
        });
        logger.info(`[PlayerBotsAddon] World seed requested: ${result.message}`);
        sendJson(response, result.success ? 202 : 400, result.success ? { seed: result.status, message: result.message } : { error: result.message });
        return;
      }
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/seed-status") {
      sendJson(response, 200, rosterSeedStatus());
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/dashboard/telemetry") {
      const snapshot = await telemetry.getSnapshot({
        scheduler: typeof autonomy.getBoundDurableScheduler === "function" ? autonomy.getBoundDurableScheduler() : null,
        playerBots,
      });
      const guardSettings = cycle ? cycle.settings : configuration.getSettings();
      sendJson(response, 200, {
        ...snapshot,
        loadGuard: {
          eventLoopP95Ms: Math.round(currentEventLoopP95Ms() * 10) / 10,
          processCpuPercent: Math.round(processCpuPercent * 10) / 10,
          configuredStepConcurrency: Math.max(1, Math.min(100, Math.trunc(Number(guardSettings.addonConcurrency) || 100))),
          effectiveStepConcurrency: recommendedCycleConcurrency(guardSettings),
        },
      });
      return;
    }
    if (request.method === "PATCH" && url.pathname === "/v1/dashboard/settings") {
      const body = await readBody(request);
      // The player override is a switch of its own, not a stored setting.
      if (Object.hasOwn(body, "playerOverride")) {
        const override = require("./playerBotOverrideRuntime").set(body.playerOverride === true);
        if (typeof dashboard.invalidate === "function") dashboard.invalidate();
        sendJson(response, 200, { settings: configuration.getSettings(), playerOverride: override.on, message: override.message });
        return;
      }
      const result = configuration.updateSettings(body);
      if (!result.success) {
        sendJson(response, 400, { error: result.message || "PLAYERBOT_SETTINGS_INVALID" });
        return;
      }
      if (Object.hasOwn(body, "autoworkEnabled") && typeof director.setEnabled === "function") {
        director.setEnabled(body.autoworkEnabled);
      }
      const effectiveAutoworkEnabled = typeof director.isEnabled === "function" ? director.isEnabled() : null;
      sendJson(response, 200, {
        settings: { ...configuration.getSettings(), ...(typeof effectiveAutoworkEnabled === "boolean" ? { autoworkEnabled: effectiveAutoworkEnabled } : {}) },
        effectiveAutoworkEnabled,
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/roster/seed-step") {
      const settings = configuration.getSettings();
      if (settings.rosterSeedEnabled !== true) {
        sendJson(response, 409, { error: "PLAYERBOT_ROSTER_SEED_PAUSED", seedStatus: rosterSeedStatus() });
        return;
      }
      if (rosterSeedRunning) {
        sendJson(response, 409, { error: "PLAYERBOT_ROSTER_SEED_STEP_IN_PROGRESS", retryAfterMs: 1_000, seedStatus: rosterSeedStatus() });
        return;
      }
      const currentRosterCount = typeof playerBots.getBotCount === "function"
        ? playerBots.getBotCount()
        : playerBots.listBots().length;
      const seedTarget = Number(settings.rosterTarget) || 0;
      if (currentRosterCount >= seedTarget) {
        lastRosterSeedBatch = {
          at: new Date().toISOString(),
          created: 0,
          rosterCount: currentRosterCount,
          target: seedTarget,
          complete: true,
          overTarget: currentRosterCount > seedTarget,
          backpressure: false,
          stopReason: currentRosterCount > seedTarget
            ? `existing roster has ${currentRosterCount} pilots, above target ${seedTarget}; no bots were removed`
            : "roster target already reached",
          retryAfterMs: 0,
        };
        sendJson(response, 200, { success: true, ...lastRosterSeedBatch });
        return;
      }
      // Growing the roster stops while the heap is past
      // EVEJS_PLAYER_BOTS_SEED_HEAP_PERCENT (75) of its limit: each pilot
      // adds skills, hangar and records the world holds in memory.
      const heapPercent = seedHeapPercent();
      if (heapPercent >= SEED_HEAP_LIMIT_PERCENT()) {
        const rosterCount = typeof playerBots.getBotCount === "function" ? playerBots.getBotCount() : 0;
        lastRosterSeedBatch = {
          at: new Date().toISOString(), created: 0, rosterCount, target: Number(settings.rosterTarget) || 0,
          backpressure: true, stopReason: `heap is ${heapPercent}% of its limit (growth stops at ${SEED_HEAP_LIMIT_PERCENT()}%)`,
          retryAfterMs: 10 * 60_000,
        };
        sendJson(response, 429, { error: "PLAYERBOT_ROSTER_SEED_HEAP", retryAfterMs: lastRosterSeedBatch.retryAfterMs, seedStatus: rosterSeedStatus() });
        return;
      }
      const currentLoopP95Ms = currentEventLoopP95Ms();
      const limits = effectiveSeedLimits(settings);
      const playerPriorityLoad = loadController.getStatus();
      const telemetryReady = Boolean(isLoadTelemetryReady());
      const loopLimit = limits.eventLoopP95Ms;
      const cpuLimit = limits.processCpuPercent;
      const cpuBackpressure = processCpuPercent > cpuLimit || highCpuSamples >= 2;
      if (playerPriorityLoad.pauseLowPriorityWork || !telemetryReady || currentLoopP95Ms > loopLimit || cpuBackpressure) {
        const rosterCount = typeof playerBots.getBotCount === "function" ? playerBots.getBotCount() : 0;
        const stopReason = playerPriorityLoad.pauseLowPriorityWork
          ? `player-priority load controller paused roster seeding: ${playerPriorityLoad.reason}`
          : !telemetryReady
          ? `waiting for ${REQUIRED_LOAD_SAMPLES_BEFORE_SEED} server load samples before seeding`
          : cpuBackpressure
            ? `EveJS process CPU is ${Math.round(processCpuPercent)}% (effective limit ${cpuLimit}%)`
            : `event-loop p95 is ${Math.round(currentLoopP95Ms)} ms (effective limit ${loopLimit} ms)`;
        lastRosterSeedBatch = {
          at: new Date().toISOString(),
          created: 0,
          rosterCount,
          target: Number(settings.rosterTarget) || 0,
          backpressure: true,
          warmingUp: !telemetryReady,
          stopReason,
          eventLoopP95Ms: Math.round(currentLoopP95Ms * 10) / 10,
          processCpuPercent: Math.round(processCpuPercent * 10) / 10,
          retryAfterMs: telemetryReady ? ROSTER_SEED_RETRY_MS : LOAD_SAMPLE_INTERVAL_MS * REQUIRED_LOAD_SAMPLES_BEFORE_SEED,
        };
        logger.warn(`[PlayerBotsAddon] Roster seed ${telemetryReady ? "paused by load guard" : "waiting for load samples"} p95=${Math.round(currentLoopP95Ms)}ms cpu=${Math.round(processCpuPercent)}%`);
        sendJson(response, 429, {
          error: telemetryReady ? "PLAYERBOT_ROSTER_SEED_BACKPRESSURE" : "PLAYERBOT_ROSTER_SEED_WARMING_UP",
          retryAfterMs: lastRosterSeedBatch.retryAfterMs,
          seedStatus: rosterSeedStatus(),
        });
        return;
      }
      rosterSeedRunning = true;
      try {
        const result = await playerBots.seedRosterBatch(
          Number(settings.rosterTarget),
          limits.batchSize,
          {
            maximumSingleBotMs: limits.maximumSingleBotMs,
            shouldContinue: () => {
              const currentSettings = configuration.getSettings();
              const currentLimits = effectiveSeedLimits(currentSettings);
              return currentSettings.rosterSeedEnabled === true && !loadController.shouldPauseLowPriorityWork() &&
                seedHeapPercent() < SEED_HEAP_LIMIT_PERCENT() &&
                Boolean(isLoadTelemetryReady()) && currentEventLoopP95Ms() <= currentLimits.eventLoopP95Ms &&
                processCpuPercent <= currentLimits.processCpuPercent;
            },
            getStopReason: () => {
              const currentSettings = configuration.getSettings();
              const currentLimits = effectiveSeedLimits(currentSettings);
              return currentSettings.rosterSeedEnabled !== true
                ? "roster seeding is paused"
                : loadController.shouldPauseLowPriorityWork()
                  ? `player-priority load controller paused roster seeding: ${loadController.getStatus().reason}`
                  : !isLoadTelemetryReady()
                  ? `waiting for ${REQUIRED_LOAD_SAMPLES_BEFORE_SEED} server load samples before seeding`
                  : processCpuPercent > currentLimits.processCpuPercent
                    ? `EveJS process CPU is ${Math.round(processCpuPercent)}% (effective limit ${currentLimits.processCpuPercent}%)`
                    : `event-loop p95 is ${Math.round(currentEventLoopP95Ms())} ms (effective limit ${currentLimits.eventLoopP95Ms} ms)`;
            },
          },
        );
        lastRosterSeedBatch = {
          at: new Date().toISOString(),
          created: Number(result && result.created) || 0,
          rosterCount: Number(result && result.rosterCount) || (typeof playerBots.getBotCount === "function" ? playerBots.getBotCount() : 0),
          target: Number(result && result.target) || Number(settings.rosterTarget) || 0,
          complete: result && result.complete === true,
          backpressure: result && result.backpressure === true,
          stopReason: String(result && (result.stopReason || result.error) || "").slice(0, 240),
          batchDurationMs: Number(result && result.batchDurationMs) || 0,
          contextBuildMs: Number(result && result.contextBuildMs) || 0,
          maxBotCreationMs: Number(result && result.maxBotCreationMs) || 0,
          eventLoopP95Ms: Math.round(currentEventLoopP95Ms() * 10) / 10,
          processCpuPercent: Math.round(processCpuPercent * 10) / 10,
          createdBySpecialty: result && result.createdBySpecialty || {},
          retryAfterMs: result && result.retryAfterMs || 0,
        };
        logger.info(`[PlayerBotsAddon] Roster seed batch created=${lastRosterSeedBatch.created} roster=${lastRosterSeedBatch.rosterCount}/${lastRosterSeedBatch.target} duration=${lastRosterSeedBatch.batchDurationMs}ms loopP95=${lastRosterSeedBatch.eventLoopP95Ms}ms backpressure=${lastRosterSeedBatch.backpressure}`);
        sendJson(response, result && result.success === false ? 500 : 200, { success: result && result.success !== false, ...lastRosterSeedBatch });
      } catch (error) {
        lastRosterSeedBatch = {
          at: new Date().toISOString(), created: 0, target: Number(settings.rosterTarget) || 0,
          backpressure: true, stopReason: String(error && error.message || error).slice(0, 240),
          eventLoopP95Ms: Math.round(currentEventLoopP95Ms() * 10) / 10,
          retryAfterMs: ROSTER_SEED_RETRY_MS,
        };
        logger.warn(`[PlayerBotsAddon] Roster seed batch failed: ${lastRosterSeedBatch.stopReason}`);
        sendJson(response, 500, { error: "PLAYERBOT_ROSTER_SEED_FAILED", seedStatus: rosterSeedStatus() });
      } finally {
        rosterSeedRunning = false;
      }
      return;
    }
    if (request.method === "POST" && (url.pathname === "/v1/cycles" || url.pathname === "/v1/roster/seed-step") &&
        require("./playerBotOverrideRuntime").isOn()) {
      sendJson(response, 429, { error: "PLAYERBOTS_PLAYER_OVERRIDE", retryAfterMs: 15_000 });
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/cycles") {
      const playerPriorityLoad = loadController.getStatus();
      if (playerPriorityLoad.pauseAddonCycles) {
        sendJson(response, 429, {
          error: "PLAYERBOTS_PAUSED_FOR_PLAYER_PRIORITY",
          retryAfterMs: 5_000,
          load: playerPriorityLoad,
        });
        return;
      }
      const snapshot = autonomy.getAutonomySnapshot();
      const lastCycleAtMs = Date.parse(snapshot && (snapshot.lastCycleAt || snapshot.completedAt) || "") || 0;
      const configuredIntervalMs = Number(configuration.getSettings().addonCycleIntervalMs) || 5 * 60 * 1000;
      const publishedAvailableAtMs = Date.parse(snapshot && snapshot.nextCycleAt || "") || 0;
      const availableAtMs = lastCycleAtMs > 0
        ? lastCycleAtMs + configuredIntervalMs
        : publishedAvailableAtMs;
      if (availableAtMs > Date.now()) {
        sendJson(response, 429, {
          error: "PLAYERBOTS_ADDON_CYCLE_NOT_DUE",
          retryAfterMs: Math.max(1_000, availableAtMs - Date.now()),
        });
        return;
      }
      expireCycle();
      if (cycle) {
        cycle.lastActivityAtMs = Date.now();
        sendJson(response, 200, cyclePayload());
        return;
      }
      const roster = playerBots.listBots();
      const connectedIDs = getConnectedCharacterIDs();
      const connectedSet = new Set(connectedIDs || []); // a copy: owners are added below
      // Upkeep (PI, market orders, industry tasks) only for pilots whose
      // specialty has any; the first pilot also carries the roster-wide
      // maintenance step. The add-on process spreads the steps over
      // UPKEEP_SPREAD_MS instead of running them back to back.
      const online = roster.filter((bot) => connectedSet.has(Math.trunc(Number(bot.characterID) || 0)));
      // Owners of queued upkeep (their own PI colonies) join whatever their
      // specialty, and are put online for it if they are not.
      let owners = new Set();
      try { owners = require("./playerBotTaskRuntime").listQueuedResourceOwners(); } catch (_) { owners = new Set(); }
      const offlineOwners = [...owners].filter((id) => !connectedSet.has(id) && playerBots.getBotByCharacterID(id));
      // Traders, builders and PI pilots logged off between job steps check
      // in about every 4 hours for their upkeep, like a player checking
      // orders a few times a day.
      const nowMs = Date.now();
      const dueOffline = roster
        .filter((bot) => UPKEEP_SPECIALTIES.has(String(bot.specialty || "")))
        .map((bot) => Math.trunc(Number(bot.characterID) || 0))
        .filter((id) => {
          if (!(id > 0) || connectedSet.has(id) || owners.has(id)) return false;
          // First seen (after a restart): spread the check-ins over 4 hours.
          if (!lastUpkeepAt.has(id)) lastUpkeepAt.set(id, nowMs - (id * 7919) % UPKEEP_CHECK_IN_MS);
          return nowMs - lastUpkeepAt.get(id) >= UPKEEP_CHECK_IN_MS;
        });
      const admit = [...offlineOwners, ...dueOffline].slice(0, MAX_UPKEEP_ADMITS);
      if (admit.length) {
        try { require("./playerBotSpaceRuntime").admitForWork(admit); } catch (_) { /* next cycle */ }
        for (const id of admit) connectedSet.add(id);
      }
      const upkeep = roster.filter((bot) => connectedSet.has(Math.trunc(Number(bot.characterID) || 0)) &&
        (UPKEEP_SPECIALTIES.has(String(bot.specialty || "")) || owners.has(Math.trunc(Number(bot.characterID) || 0))));
      for (const bot of upkeep) lastUpkeepAt.set(Math.trunc(Number(bot.characterID) || 0), nowMs);
      const carrier = upkeep[0] || online[0];
      const memberIDs = [...new Set([carrier, ...upkeep].filter(Boolean)
        .map((bot) => Math.trunc(Number(bot.characterID) || 0)))].filter((id) => id > 0);
      // One step runs a group of pilots, so the roster-wide scans in each
      // step (policies, task queue) run once per group. The first step (the
      // fleet-wide maintenance) keeps its pilot alone.
      const groups = new Map();
      if (memberIDs.length) groups.set(memberIDs[0], [memberIDs[0]]);
      for (let index = 1; index < memberIDs.length; index += UPKEEP_GROUP_SIZE) {
        const group = memberIDs.slice(index, index + UPKEEP_GROUP_SIZE);
        groups.set(group[0], group);
      }
      const characterIDs = [...groups.keys()];
      if (!characterIDs.length) {
        sendJson(response, 200, {
          cycleID: null,
          characterIDs: [],
          completedCharacterIDs: [],
          rosterCount: roster.length,
          connectedCount: 0,
        });
        return;
      }
      const now = Date.now();
      const cycleSettings = configuration.getSettings();
      cycle = {
        cycleID: `${now}-${crypto.randomBytes(8).toString("hex")}`,
        characterIDs,
        characterIDSet: new Set(characterIDs),
        groups,
        memberCount: memberIDs.length,
        roster,
        rosterCount: roster.length,
        results: new Map(),
        running: new Set(),
        settings: cycleSettings,
        effectiveConcurrency: recommendedCycleConcurrency(cycleSettings),
        spreadMs: UPKEEP_SPREAD_MS,
        globalMaintenanceStarted: false,
        startedAtMs: now,
        lastActivityAtMs: now,
      };
      sendJson(response, 201, cyclePayload());
      return;
    }
    const stepMatch = url.pathname.match(/^\/v1\/cycles\/([a-zA-Z0-9-]{1,80})\/steps\/(\d+)$/);
    if (request.method === "POST" && stepMatch) {
      if (!cycle || stepMatch[1] !== cycle.cycleID) {
        sendJson(response, 404, { error: "PLAYERBOTS_ADDON_CYCLE_NOT_FOUND" });
        return;
      }
      const characterID = Number(stepMatch[2]);
      const cycleIDSet = cycle.characterIDSet instanceof Set
        ? cycle.characterIDSet
        : (cycle.characterIDSet = new Set(cycle.characterIDs));
      if (!cycleIDSet.has(characterID)) {
        sendJson(response, 404, { error: "PLAYERBOT_NOT_IN_CYCLE" });
        return;
      }
      cycle.lastActivityAtMs = Date.now();
      if (cycle.results.has(characterID)) {
        sendJson(response, 200, { success: true, cached: true, characterID });
        return;
      }
      if (cycle.running.has(characterID)) {
        sendJson(response, 409, { error: "PLAYERBOT_CYCLE_STEP_IN_PROGRESS" });
        return;
      }
      const capacity = await reserveCycleCapacity(cycle.cycleID, characterID);
      if (capacity === "cached") {
        sendJson(response, 200, { success: true, cached: true, characterID });
        return;
      }
      if (capacity === "running") {
        sendJson(response, 409, { error: "PLAYERBOT_CYCLE_STEP_IN_PROGRESS" });
        return;
      }
      if (capacity !== "reserved") {
        sendJson(response, 503, { error: "PLAYERBOT_CYCLE_CAPACITY_WAIT_TIMEOUT", retryAfterMs: 1_000 });
        return;
      }
      // The add-on driver processes different pilots concurrently. Claim the
      // one-per-cycle fleet-wide passes synchronously before the first await.
      const includeGlobalMaintenance = !cycle.globalMaintenanceStarted;
      cycle.globalMaintenanceStarted = true;
      try {
        const snapshot = await autonomy.runAutonomyChunk(
          characterID,
          cycle.cycleID,
          includeGlobalMaintenance,
          cycle.roster,
          { memberIDs: cycle.groups && cycle.groups.get(characterID) },
        );
        if (snapshot && snapshot.skipped === true) {
          if (includeGlobalMaintenance) cycle.globalMaintenanceStarted = false;
          sendJson(response, 409, { error: "PLAYERBOT_AUTONOMY_BUSY", reason: snapshot.reason || "busy" });
          return;
        }
        cycle.results.set(characterID, snapshot);
        const effectiveConcurrency = recommendedCycleConcurrency(cycle.settings);
        cycle.effectiveConcurrency = effectiveConcurrency;
        sendJson(response, 200, {
          success: true,
          characterID,
          effectiveConcurrency,
          eventLoopP95Ms: Math.round(currentEventLoopP95Ms() * 10) / 10,
          processCpuPercent: Math.round(processCpuPercent * 10) / 10,
        });
      } catch (error) {
        if (includeGlobalMaintenance) cycle.globalMaintenanceStarted = false;
        logger.warn(`[PlayerBotsAddon] Bot step failed char=${characterID}: ${String(error && error.message || error).slice(0, 240)}`);
        sendJson(response, 500, { error: String(error && error.message || "PLAYERBOT_ADDON_STEP_FAILED").slice(0, 240) });
      } finally {
        cycle.running.delete(characterID);
        cycle.lastActivityAtMs = Date.now();
      }
      return;
    }
    const finishMatch = url.pathname.match(/^\/v1\/cycles\/([a-zA-Z0-9-]{1,80})\/finish$/);
    if (request.method === "POST" && finishMatch) {
      if (!cycle || finishMatch[1] !== cycle.cycleID) {
        sendJson(response, 404, { error: "PLAYERBOTS_ADDON_CYCLE_NOT_FOUND" });
        return;
      }
      const body = await readBody(request);
      const cycleIDSet = cycle.characterIDSet instanceof Set
        ? cycle.characterIDSet
        : (cycle.characterIDSet = new Set(cycle.characterIDs));
      const failedCharacterIDs = [...new Set((Array.isArray(body.failedCharacterIDs) ? body.failedCharacterIDs : [])
        .map((value) => Math.trunc(Number(value) || 0))
        .filter((id) => cycleIDSet.has(id) && !cycle.results.has(id)))];
      const failedIDSet = new Set(failedCharacterIDs);
      const failedStepsByID = new Map();
      for (const step of Array.isArray(body.failedSteps) ? body.failedSteps : []) {
        const characterID = Math.trunc(Number(step && step.characterID) || 0);
        if (!failedIDSet.has(characterID)) continue;
        failedStepsByID.set(characterID, {
          characterID,
          message: String(step && step.message || "Step failed; see the add-on log for details.")
            .replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 240),
        });
      }
      const completed = new Set([...cycle.results.keys(), ...failedCharacterIDs]);
      const missing = cycle.characterIDs.filter((id) => !completed.has(id));
      if (missing.length || cycle.running.size) {
        sendJson(response, 409, { error: "PLAYERBOTS_ADDON_CYCLE_INCOMPLETE", missingCharacterIDs: missing });
        return;
      }
      let snapshot = null;
      if (cycle.results.size) {
        snapshot = autonomy.aggregateAddonCycleSnapshots(
          [...cycle.results.values()],
          cycle.roster,
        );
      } else {
        snapshot = autonomy.getAutonomySnapshot();
      }
      const finishedAtMs = Date.now();
      const finishedAt = new Date(finishedAtMs).toISOString();
      const startedAt = new Date(cycle.startedAtMs).toISOString();
      const elapsedMs = Math.max(0, finishedAtMs - cycle.startedAtMs);
      snapshot = {
        ...(snapshot || {}),
        cycleStartedAt: startedAt,
        cycleFinishedAt: finishedAt,
        cycleElapsedMs: elapsedMs,
        cycleExpectedBots: cycle.characterIDs.length,
        cycleCompletedBots: cycle.results.size,
        cyclePilotWorkMs: Math.max(0, Number(snapshot && (snapshot.cyclePilotWorkMs ?? snapshot.cycleDurationMs)) || 0),
        addonFailedBots: failedCharacterIDs.length,
        addonFailedCharacterIDs: failedCharacterIDs,
        addonFailures: failedCharacterIDs.map((characterID) => failedStepsByID.get(characterID) || {
          characterID,
          message: "Step failed; see the add-on log for its error.",
        }),
      };
      autonomy.publishAutonomySnapshot(snapshot);
      const pilotsIn = (ids) => ids.reduce((sum, id) => sum + ((cycle.groups && cycle.groups.get(id)) || [id]).length, 0);
      const finished = { cycleID: cycle.cycleID, completedBots: pilotsIn([...cycle.results.keys()]),
        failedBots: pilotsIn(failedCharacterIDs), steps: cycle.results.size, elapsedMs };
      logger.info(`[PlayerBotsAddon] Cycle complete id=${finished.cycleID} bots=${finished.completedBots} failures=${finished.failedBots}`);
      cycle = null;
      sendJson(response, 200, { success: true, ...finished });
      return;
    }
    sendJson(response, 404, { error: "PLAYERBOTS_ADDON_ROUTE_NOT_FOUND" });
  }

  return Object.freeze({
    getDiagnostics() {
      return Object.freeze({
        enabled: token.length >= 32,
        activeCycle: cycle ? cycle.cycleID : null,
        completedSteps: cycle ? cycle.results.size : 0,
        expectedSteps: cycle ? cycle.characterIDs.length : 0,
        rosterSeedRunning,
        rosterSeedEnabled: configuration.getSettings().rosterSeedEnabled === true,
        eventLoopP95Ms: Math.round(currentEventLoopP95Ms() * 10) / 10,
        processCpuPercent: Math.round(processCpuPercent * 10) / 10,
        listening: Boolean(server && server.listening),
        port: server && server.address() && server.address().port || null,
      });
    },
    async start() {
      if (token.length < 32) {
        eventLoopDelay.disable();
        clearInterval(loadSampleTimer);
        throw new Error("EVEJS_PLAYER_BOTS_ADDON_TOKEN must contain at least 32 characters");
      }
      if (server && server.listening) return this.getDiagnostics();
      server = http.createServer((request, response) => {
        void route(request, response).catch((error) => {
          if (!response.headersSent) {
            sendJson(response, Number(error && error.statusCode) || 500, {
              error: String(error && error.message || "PLAYERBOTS_ADDON_API_ERROR").slice(0, 240),
            });
          } else response.destroy();
        });
      });
      server.requestTimeout = 30_000;
      server.headersTimeout = 10_000;
      server.keepAliveTimeout = 5_000;
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      logger.info(`[PlayerBotsAddon] Internal API listening on ${host}:${server.address().port}`);
      telemetry.start();
      // Re-issue saved corporation recall and work orders once the world has
      // settled after a restart.
      if (!restoreTimer && options.restoreStandingOrders !== false) {
        restoreTimer = setTimeout(() => {
          try {
            const restored = corpCommands.restoreStandingOrders();
            if (restored.length) logger.info(`[PlayerBotsAddon] Restored corporation orders for ${restored.join(", ")}`);
          } catch (error) {
            logger.warn(`[PlayerBotsAddon] Could not restore corporation orders: ${error.message}`);
          }
        }, Number(process.env.EVEJS_PLAYER_BOTS_ORDER_RESTORE_DELAY_MS) || 60_000);
        if (typeof restoreTimer.unref === "function") restoreTimer.unref();
      }
      return this.getDiagnostics();
    },
    async shutdown() {
      cycle = null;
      if (restoreTimer) clearTimeout(restoreTimer);
      restoreTimer = null;
      eventLoopDelay.disable();
      clearInterval(loadSampleTimer);
      telemetry.stop();
      if (!server || !server.listening) return;
      const current = server;
      server = null;
      await new Promise((resolve) => current.close(() => resolve()));
    },
  });
}

module.exports = { createPlayerBotAddonApiRuntime };
