"use strict";

// The game server's side of the brain add-on (addons/playerbots/brain).
//
// The brain runs in its own container next to a local Ollama model, so the
// thinking happens outside the EveJS server. This bridge only:
//   - queues compact events (a bot was attacked, an intruder arrived, a line
//     of chat is wanted) and posts them in one batch about once a second,
//   - every 30 s posts a compact snapshot of the bots near real players
//     (where they are, what they fly, what they are doing, who is near),
//   - applies what comes back: chat lines for the events, and a short list of
//     whitelisted commands: engage a pilot, say a line (replies, banter),
//     go home, the next job for a bot near players ("assign"), and a bot
//     corporation's priorities ("corp-priorities").
//   - listens to local chat: a player speaking where bots are gets a reply.
//   - tracks whether the brain is online; when it goes quiet (another model
//     such as gemma4 owns the GPU) one bot per watched system says so, bots
//     use built-in lines, and they say so again when it is back.
// Nothing here blocks: a slow or missing brain means the deterministic game
// logic carries on and chat uses its emergency lines.
//
// EVEJS_PLAYER_BOTS_BRAIN_URL (e.g. http://playerbots-brain:26010) turns it
// on; unset, every call answers immediately with nothing.

const FLUSH_MS = 1_000;
const SNAPSHOT_MS = 30_000;
// A line may take the model a while: the server waits up to 30 s for it
// (polling the brain every POLL_MS) before a bot falls back to a built-in
// line. A request itself never times out before the brain's own budget.
const LINE_WAIT_MS = () => Math.max(250, Number(process.env.EVEJS_PLAYER_BOTS_BRAIN_CHAT_WAIT_MS) || 30_000);
const REQUEST_TIMEOUT_MS = 20_000;
const POLL_MS = 2_000;
const LOCAL_LOG = 8;
const MAX_BATCH = 64;

const state = {
  queue: [],
  waiting: new Map(), // eventID -> { resolve, timer }
  timer: null,
  inFlight: false,
  lastSnapshotAt: 0,
  nextID: 1,
  failures: 0,
  disabledUntil: 0,
  localLog: new Map(), // systemID -> [{ from, text }]
  stats: { sent: 0, lines: 0, commands: 0, errors: 0, heard: 0, rawLocal: 0, rawChannel: 0, pms: 0, lastLocal: "" },
  lastError: null,
  brainOnline: null, // null until the first answer
  preferredWork: new Map(), // characterID -> { kind, until }
  corpPriorities: new Map(), // corporationID -> { priorityIDs, until }
  listening: false,
  lastReplyBySystem: new Map(),
  lastKillID: null,
  lastKillPollAt: 0,
  lastPmByRoom: new Map(),
  lastLossByBot: new Map(),
  gangCalls: new Map(), // gangID -> { primaryID, retreat, until }
  capitalCalls: new Map(), // corporationID -> { commit, until }
};
const KILL_POLL_MS = 5_000;
const PM_EVERY_MS = 8_000;
const PREFERENCE_MS = 20 * 60_000;
const CORP_PRIORITY_MS = 30 * 60_000;
const REPLY_EVERY_MS = 30_000;
const WORK_KINDS = new Set(["mining", "industry", "trade", "planetary", "combat"]);

function url() {
  return String(process.env.EVEJS_PLAYER_BOTS_BRAIN_URL || "").trim().replace(/\/+$/, "");
}

function enabled() {
  listen();
  return Boolean(url()) && Date.now() >= state.disabledUntil && typeof fetch === "function";
}

// True while the brain says another model owns the GPU (or it is down).
function paused() {
  return !enabled() || state.brainOnline === false;
}

function setBrainOnline(online) {
  if (state.brainOnline === online) return;
  const first = state.brainOnline === null;
  state.brainOnline = online;
  if (first && online) return; // no notice for the normal start
  try { require("./playerBotChatRuntime").announceBrainState(online, oneBotPerWatchedSystem()); } catch (_) { /* best effort */ }
}

function oneBotPerWatchedSystem() {
  let watched = new Set();
  try { watched = require("./playerBotQuietTravelRuntime").playerSystems(); } catch (_) { return []; }
  const playerSystems = new Set();
  for (const session of require("../chat/sessionRegistry").getSessions()) {
    if (session && session._playerBotActor !== true) playerSystems.add(positive(session.solarsystemid2 || session.solarsystemid));
  }
  const bots = require("./playerBotRuntime");
  const space = require("./playerBotSpaceRuntime");
  const roster = typeof bots.getPlanningRoster === "function" ? bots.getPlanningRoster() : bots.listBots();
  const chosen = new Map();
  for (const bot of roster) {
    const presence = space.getBotPresenceInfo(bot);
    const systemID = positive(presence && presence.solarSystemID);
    if (!systemID || !playerSystems.has(systemID) || !watched.has(systemID) || chosen.has(systemID)) continue;
    chosen.set(systemID, bot);
  }
  return [...chosen.values()];
}

// Players talking in local where bots are get an answer now and then.
function listen() {
  if (state.listening) return;
  state.listening = true;
  try {
    const chat = require("../../_secondary/chat/chatRuntime");
    chat.on("local-message", (event) => {
      try { onLocalMessage(event); } catch (_) { /* chat never breaks chat */ }
    });
    chat.on("channel-message", (event) => {
      try { onChannelMessage(event); } catch (_) { /* chat never breaks chat */ }
    });
  } catch (_) { state.listening = false; }
}

function readCharacterRecord(characterID) {
  const chars = require("../character/characterState");
  const fn = chars.peekCharacterRecord || chars.readSharedCharacterRecord || chars.getCharacterRecord;
  return (typeof fn === "function" ? fn(characterID) : null) || {};
}

function onLocalMessage(event) {
  state.stats.rawLocal += 1;
  const authorID = positive(event && event.authorCharacterID || event && event.entry && event.entry.characterID);
  // Docked sessions can report no system: the room name (local_<id>) or the
  // author's character record still say where they are.
  const roomSystem = positive((/_(\d+)$/.exec(String(event && event.roomName || "")) || [])[1]);
  let systemID = positive(event && event.solarSystemID) || roomSystem;
  if (!systemID && authorID) {
    try { systemID = positive(readCharacterRecord(authorID).solarSystemID); } catch (_) { systemID = 0; }
  }
  state.stats.lastLocal = `${String(event && event.roomName || "?")} sys ${systemID} author ${authorID}`;
  if (!authorID || !systemID) return;
  // The system's recent local (players and bots), for the model's context.
  let authorName = String(event.entry && (event.entry.characterName || event.entry.name) || "");
  if (!authorName) { try { authorName = String(readCharacterRecord(authorID).characterName || authorID); } catch (_) { authorName = String(authorID); } }
  const log = state.localLog.get(systemID) || [];
  log.push({ from: authorName, text: String(event.message || "").slice(0, 200) });
  while (log.length > LOCAL_LOG) log.shift();
  state.localLog.set(systemID, log);
  if (state.localLog.size > 2_000) state.localLog.delete(state.localLog.keys().next().value);
  const bots = require("./playerBotRuntime");
  if (bots.getBotByCharacterID(authorID)) return; // bots do not answer bots here
  state.stats.heard += 1;
  const candidates = botsInSystem(systemID);
  if (!candidates.length) { state.stats.noBots = (state.stats.noBots || 0) + 1; return; }
  const local = log.slice(0, -1);
  // A bot named in the message answers, outside the per-system limit.
  const text = String(event.message || "").toLowerCase();
  // The full name, or a first or last name of 3+ letters as a whole word
  // (accents folded: "Bjornsson" matches "Bjørnsson").
  const fold = (value) => String(value || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/ø/g, "o").replace(/æ/g, "ae");
  const folded = fold(text);
  const words = new Set(folded.split(/[^a-z0-9]+/).filter(Boolean));
  const named = text.length >= 3 && (candidates.find((bot) => {
    const name = fold(bot.characterName);
    return name.length >= 3 && folded.includes(name);
  }) || candidates.find((bot) => fold(bot.characterName).split(/[^a-z0-9]+/).some((part) => part.length >= 3 && words.has(part))));
  if (named) {
    state.stats.named = (state.stats.named || 0) + 1;
    require("./playerBotChatRuntime").onMentioned(named, { authorCharacterID: authorID, message: event.message, local }).catch(() => {});
    return;
  }
  if (Date.now() - Number(state.lastReplyBySystem.get(systemID) || 0) < REPLY_EVERY_MS) { state.stats.throttled = (state.stats.throttled || 0) + 1; return; }
  state.stats.replies = (state.stats.replies || 0) + 1;
  state.lastReplyBySystem.set(systemID, Date.now());
  if (state.lastReplyBySystem.size > 5_000) state.lastReplyBySystem.delete(state.lastReplyBySystem.keys().next().value);
  const bot = candidates[Math.floor(Math.random() * candidates.length)];
  require("./playerBotChatRuntime")._testing.said.delete(positive(bot.characterID));
  require("./playerBotChatRuntime").onPlayerLocal(bot, { authorCharacterID: authorID, message: event.message, local }).catch(() => {});
}

// Bots in each system, docked or in space, rebuilt at most every 5 s instead
// of searching the whole roster on every local message.
const SYSTEM_INDEX_MS = 5_000;
let systemIndex = { at: 0, bySystem: new Map() };
function botsInSystem(systemID) {
  if (Date.now() - systemIndex.at > SYSTEM_INDEX_MS) {
    const bots = require("./playerBotRuntime");
    const characters = require("../character/characterState");
    const roster = typeof bots.getPlanningRoster === "function" ? bots.getPlanningRoster() : bots.listBots();
    const bySystem = new Map();
    const readChar = characters.peekCharacterRecord || characters.readSharedCharacterRecord || characters.getCharacterRecord;
    for (const bot of roster) {
      const where = positive(((typeof readChar === "function" ? readChar(positive(bot.characterID)) : null) || {}).solarSystemID);
      if (!where) continue;
      if (!bySystem.has(where)) bySystem.set(where, []);
      bySystem.get(where).push(bot);
    }
    systemIndex = { at: Date.now(), bySystem };
  }
  return systemIndex.bySystem.get(positive(systemID)) || [];
}

// A player wrote to a bot in a private conversation.
function onChannelMessage(event) {
  state.stats.rawChannel += 1;
  const roomName = String(event && event.roomName || "");
  const match = /^private_(\d+)_(\d+)$/i.exec(roomName);
  if (!match) return;
  const entry = event.entry || event.record || {};
  const authorID = positive(entry.characterID || entry.authorCharacterID || entry.senderID);
  const bots = require("./playerBotRuntime");
  if (!authorID || bots.getBotByCharacterID(authorID)) return;
  state.stats.pms += 1;
  const otherID = positive(match[1]) === authorID ? positive(match[2]) : positive(match[1]);
  const bot = bots.getBotByCharacterID(otherID);
  if (!bot) return;
  if (Date.now() - Number(state.lastPmByRoom.get(roomName) || 0) < PM_EVERY_MS) return;
  state.lastPmByRoom.set(roomName, Date.now());
  if (state.lastPmByRoom.size > 5_000) state.lastPmByRoom.delete(state.lastPmByRoom.keys().next().value);
  require("./playerBotChatRuntime").onPrivateMessage(bot, { authorCharacterID: authorID, message: entry.message, roomName }).catch(() => {});
}

// New killmails since the last look: bots gloat over kills, salt over losses,
// the brain remembers both, and a loss to a pilot starts a grudge hunt.
function pollKillmails(now = Date.now()) {
  if (now - state.lastKillPollAt < KILL_POLL_MS) return;
  state.lastKillPollAt = now;
  let killmails;
  try { killmails = require("../killmail/killmailState"); } catch (_) { return; }
  const highest = positive(killmails.getHighestKillmailID());
  if (state.lastKillID === null) { state.lastKillID = highest; return; } // no replay of old kills
  if (highest <= state.lastKillID) return;
  // Up to 500 new killmails a pass (paper losses out of sight add up at scale).
  const from = Math.max(state.lastKillID + 1, highest - 499);
  state.lastKillID = highest;
  const bots = require("./playerBotRuntime");
  const names = (id) => { try { return String(readCharacterRecord(id).characterName || ""); } catch (_) { return ""; } };
  for (let killID = from; killID <= highest; killID += 1) {
    let record;
    try { record = killmails.getKillmailRecord(killID); } catch (_) { record = null; }
    if (!record) continue;
    const victimID = positive(record.victimCharacterID);
    const killerID = positive(record.finalCharacterID);
    const systemID = positive(record.solarSystemID);
    const victimBot = victimID && bots.getBotByCharacterID(victimID);
    const killerBot = killerID && bots.getBotByCharacterID(killerID);
    const shipTypeID = positive(record.victimShipTypeID);
    // The cost of war, capital losses, and the corp replacing doctrine ships.
    try {
      const economy = require("./playerBotWarEconomyRuntime");
      let refundCap = null;
      try { refundCap = require("./playerBotSimJobRuntime").chargedFor(killID); } catch (_) { refundCap = null; }
      if (victimBot) economy.recordLoss(victimID, shipTypeID, killerID, Number(record.iskLost) || 0, refundCap);
      else if (killerBot) economy.recordKill(killerID, shipTypeID);
    } catch (_) { /* tracking is best effort */ }
    if (victimBot) { try { require("./playerBotCapitalRuntime").noteLoss(victimID, shipTypeID); } catch (_) { /* not a capital */ } }
    if (victimBot && killerID && !killerBot) {
      // A pod kill right after the ship loss is one loss, not two.
      const recent = now - Number(state.lastLossByBot.get(victimID) || 0) < 120_000;
      state.lastLossByBot.set(victimID, now);
      if (state.lastLossByBot.size > 5_000) state.lastLossByBot.delete(state.lastLossByBot.keys().next().value);
      try { require("./playerBotFightBackRuntime").noteLoss(victimBot, killerID); } catch (_) { /* hunts are optional */ }
      noteEvent("loss", { characterID: victimID, killerCharacterID: killerID, killerName: names(killerID), systemID });
      if (!recent) require("./playerBotChatRuntime").onLoss(victimBot, { killerCharacterID: killerID, systemID }).catch(() => {});
    }
    if (killerBot && victimID && !victimBot) {
      noteEvent("kill", { characterID: killerID, victimCharacterID: victimID, victimName: names(victimID), systemID });
      require("./playerBotChatRuntime").onKill(killerBot, { victimCharacterID: victimID, systemID }).catch(() => {});
    }
  }
}

// What the brain wants a bot near players to do next, if anything.
function preferredWork(characterID) {
  const entry = state.preferredWork.get(positive(characterID));
  if (!entry || entry.until < Date.now()) return null;
  return entry.kind;
}

// A bot corporation's priorities as the brain set them (dashboard ones win).
function corporationPriorities(corporationID) {
  const entry = state.corpPriorities.get(positive(corporationID));
  if (!entry || entry.until < Date.now()) return null;
  return entry.priorityIDs;
}

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function schedule() {
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    flush().catch(() => {});
  }, FLUSH_MS);
  if (state.timer.unref) state.timer.unref();
}

async function post(path, body) {
  const response = await fetch(`${url()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`brain ${response.status}`);
  return response.json();
}

async function flush() {
  try { pollKillmails(); } catch (_) { /* never blocks the batch */ }
  // A heartbeat keeps snapshots flowing even when nothing happens.
  if (!state.queue.length && Date.now() - state.lastSnapshotAt >= SNAPSHOT_MS && enabled()) {
    state.queue.push({ id: state.nextID++, type: "heartbeat", at: Date.now() });
  }
  if (state.inFlight || !state.queue.length) return;
  if (!enabled()) {
    for (const event of state.queue.splice(0)) settle(event.id, null);
    return;
  }
  state.inFlight = true;
  const batch = state.queue.splice(0, MAX_BATCH);
  try {
    const now = Date.now();
    const snapshot = now - state.lastSnapshotAt >= SNAPSHOT_MS ? buildSnapshot() : null;
    if (snapshot) state.lastSnapshotAt = now;
    const result = await post("/v1/events", { events: batch, snapshot });
    state.stats.sent += batch.length;
    state.failures = 0;
    if (result && result.brain && typeof result.brain.online === "boolean") setBrainOnline(result.brain.online);
    for (const line of (result && result.lines) || []) {
      state.stats.lines += 1;
      settle(line.eventID, String(line.text || ""));
    }
    applyCommands((result && result.commands) || []);
  } catch (error) {
    state.stats.errors += 1;
    state.lastError = String(error && error.message || error).slice(0, 160);
    state.failures += 1;
    // Back off after repeated failures; the game never waits on the brain.
    if (state.failures >= 3) {
      state.disabledUntil = Date.now() + 60_000;
      setBrainOnline(false);
    }
  } finally {
    // Lines still being written stay waiting (until LINE_WAIT_MS); the rest
    // of the batch is done.
    for (const event of batch) if (event.type !== "line" || state.brainOnline === false || state.failures) settle(event.id, null);
    state.inFlight = false;
    if (state.waiting.size && enabled()) {
      if (!state.queue.some((event) => event.type === "poll")) state.queue.push({ id: state.nextID++, type: "poll", at: Date.now() });
      if (!state.timer) { state.timer = setTimeout(() => { state.timer = null; flush().catch(() => {}); }, POLL_MS); if (state.timer.unref) state.timer.unref(); }
    }
    if (state.queue.length) schedule();
  }
}

function settle(eventID, text) {
  const waiter = state.waiting.get(eventID);
  if (!waiter) return;
  state.waiting.delete(eventID);
  clearTimeout(waiter.timer);
  waiter.resolve(text || null);
}

function enqueue(event) {
  const id = state.nextID++;
  state.queue.push({ id, at: Date.now(), ...event });
  if (state.queue.length > MAX_BATCH * 4) state.queue.splice(0, state.queue.length - MAX_BATCH * 4);
  schedule();
  return id;
}

// A line of chat for a bot; resolves to null when the brain cannot answer in time.
// A player who talks to a bot expects an answer in seconds: replies wait at
// most REPLY_WAIT_MS for the model, then the bot uses its own line.
const REPLY_WAIT_MS = () => Math.max(250, Number(process.env.EVEJS_PLAYER_BOTS_BRAIN_REPLY_WAIT_MS) || 10_000);
const REPLY_KINDS = new Set(["reply", "mention", "pm"]);
function requestLine(bot, kind, values = {}) {
  if (!enabled()) return Promise.resolve(null);
  const waitMs = REPLY_KINDS.has(String(kind)) ? Math.min(REPLY_WAIT_MS(), LINE_WAIT_MS()) : LINE_WAIT_MS();
  return new Promise((resolve) => {
    const id = enqueue({
      type: "line",
      kind,
      characterID: positive(bot.characterID),
      persona: { name: bot.characterName, specialty: bot.specialty, corporationID: positive(bot.corporationID) },
      context: values,
    });
    const timer = setTimeout(() => { state.stats.lineTimeouts = (state.stats.lineTimeouts || 0) + 1; settle(id, null); }, waitMs);
    if (timer.unref) timer.unref();
    state.waiting.set(id, { resolve, timer });
  });
}

// Fire-and-forget game events the brain may react to with commands.
function noteEvent(type, payload = {}) {
  if (!enabled()) return false;
  enqueue({ type, ...payload });
  return true;
}

// Bots near real players: the only ones whose behaviour a player can see.
function buildSnapshot() {
  const bots = require("./playerBotRuntime");
  const space = require("./playerBotSpaceRuntime");
  const operations = require("./playerBotOperationRuntime");
  let watched = new Set();
  try { watched = require("./playerBotQuietTravelRuntime").playerSystems(); } catch (_) { watched = new Set(); }
  const roster = typeof bots.getPlanningRoster === "function" ? bots.getPlanningRoster() : bots.listBots();
  const out = [];
  for (const bot of roster) {
    if (out.length >= 300) break;
    const presence = space.getBotPresenceInfo(bot);
    if (!presence || !watched.has(positive(presence.solarSystemID))) continue;
    const operation = typeof operations.peekOperation === "function" ? operations.peekOperation(bot.characterID) : operations.getOperation(bot.characterID);
    out.push({
      characterID: positive(bot.characterID),
      name: bot.characterName,
      corporationID: positive(bot.corporationID),
      specialty: bot.specialty,
      systemID: positive(presence.solarSystemID),
      inSpace: presence.inSpace === true,
      job: operation ? { kind: operation.kind, stage: operation.stage, status: operation.status } : null,
      idle: !operation || !["active", "holding"].includes(operation.status),
    });
  }
  // Bot corporations, compactly, for the brain's corp strategy.
  const corps = new Map();
  for (const bot of roster) {
    const id = positive(bot.corporationID);
    if (!id) continue;
    const row = corps.get(id) || { corporationID: id, members: 0, specialties: {} };
    row.members += 1;
    row.specialties[bot.specialty] = (row.specialties[bot.specialty] || 0) + 1;
    corps.set(id, row);
  }
  const corporations = [...corps.values()].filter((row) => row.members >= 3).slice(0, 400).map((row) => {
    let hostile = false;
    try { hostile = require("./playerBotGrievanceRuntime").hasActiveHostiles(row.corporationID); } catch (_) { hostile = false; }
    return { ...row, hostile };
  });
  const players = [];
  for (const session of require("../chat/sessionRegistry").getSessions()) {
    if (!session || session._playerBotActor === true) continue;
    const characterID = positive(session.characterID || session.charid);
    if (!characterID) continue;
    players.push({ characterID, corporationID: positive(session.corporationID || session.corpid), systemID: positive(session.solarsystemid2 || session.solarsystemid), inSpace: Boolean(session._space) });
  }
  // Gangs and capitals near players, for primary calls, retreats and commits.
  let gangs = [];
  try {
    const playerSystems = new Set(players.map((player) => player.systemID));
    gangs = require("./playerBotGangRuntime").status().filter((gang) => playerSystems.has(gang.system)).slice(0, 20);
  } catch (_) { gangs = []; }
  let capitals = [];
  try { capitals = require("./playerBotCapitalRuntime").status().slice(0, 40); } catch (_) { capitals = []; }
  return { at: Date.now(), bots: out, players, corporations, gangs, capitals };
}

// Calls the brain made for gangs and capitals near players (2 minutes).
const BRAIN_CALL_MS = 2 * 60_000;
function gangPrimary(gangID) {
  const call = state.gangCalls.get(positive(gangID));
  return call && call.until > Date.now() ? positive(call.primaryID) : 0;
}
function gangRetreat(gangID) {
  const call = state.gangCalls.get(positive(gangID));
  return Boolean(call && call.until > Date.now() && call.retreat);
}
function capitalCommit(corporationID) {
  const call = state.capitalCalls.get(positive(corporationID));
  return call && call.until > Date.now() ? call.commit : null;
}

// Whitelisted commands only; anything else is ignored.
function applyCommands(commands) {
  for (const command of commands.slice(0, 400)) {
    if (command && (command.type === "gang-primary" || command.type === "gang-retreat")) {
      const previous = state.gangCalls.get(positive(command.gangID)) || {};
      state.gangCalls.set(positive(command.gangID), { ...previous, until: Date.now() + BRAIN_CALL_MS,
        ...(command.type === "gang-primary" ? { primaryID: positive(command.targetEntityID) } : { retreat: command.retreat !== false }) });
      if (state.gangCalls.size > 2_000) state.gangCalls.delete(state.gangCalls.keys().next().value);
      state.stats.commands += 1;
      continue;
    }
    if (command && command.type === "capital-commit") {
      state.capitalCalls.set(positive(command.corporationID), { commit: command.commit === true, until: Date.now() + BRAIN_CALL_MS * 5 });
      if (state.capitalCalls.size > 2_000) state.capitalCalls.delete(state.capitalCalls.keys().next().value);
      state.stats.commands += 1;
      continue;
    }
    if (command && command.type === "declare-war") {
      try { require("./playerBotGrievanceRuntime").markRivalWar(positive(command.corporationID), positive(command.targetCorporationID), "brain"); } catch (_) { /* refused */ }
      state.stats.commands += 1;
      continue;
    }
    if (command && command.type === "corp-priorities" && Array.isArray(command.priorityIDs)) {
      state.corpPriorities.set(positive(command.corporationID), {
        priorityIDs: command.priorityIDs.map(String).slice(0, 8), until: Date.now() + CORP_PRIORITY_MS,
      });
      if (state.corpPriorities.size > 2_000) {
        const nowMs = Date.now();
        for (const [k, v] of state.corpPriorities) if (!v || v.until <= nowMs) state.corpPriorities.delete(k);
        if (state.corpPriorities.size > 2_000) state.corpPriorities.delete(state.corpPriorities.keys().next().value);
      }
      state.stats.commands += 1;
      continue;
    }
    try {
      const bots = require("./playerBotRuntime");
      const bot = bots.getBotByCharacterID(positive(command.characterID));
      if (!bot) continue;
      if (command.type === "engage") {
        const session = require("../chat/sessionRegistry").findSessionByCharacterID(positive(command.targetCharacterID));
        const scene = session && session._space && require("../../space/runtime").getSceneForSession(session);
        const ship = scene && scene.getShipEntityForSession(session);
        if (ship) {
          const sysSec = Number((require("../../space/worldData").getSolarSystemByID(positive(scene.systemID)) || {}).security);
          const targetID = positive(command.targetCharacterID);
          let legal = Number.isFinite(sysSec) && sysSec < 0.45;
          if (!legal && targetID) {
            try {
              const cw = require("../security/crimewatchState");
              legal = cw.isCharacterCriminal(targetID) === true || cw.isCharacterSuspect(targetID) === true;
            } catch (_) {}
            if (!legal) {
              try {
                legal = require("./playerBotGrievanceRuntime").atWar(positive(bot.corporationID), positive(session.corporationID || session.corpid)) === true;
              } catch (_) {}
            }
          }
          if (legal) require("./playerBotFightBackRuntime").engage(bot, ship.itemID);
        }
      } else if (command.type === "say" && command.text) {
        require("./playerBotChatRuntime")._testing.said.delete(positive(bot.characterID));
        require("./playerBotChatRuntime").say(bot, "brain", { text: String(command.text) }).catch(() => {});
      } else if (command.type === "assign" && WORK_KINDS.has(String(command.kind))) {
        state.preferredWork.set(positive(bot.characterID), { kind: String(command.kind), until: Date.now() + PREFERENCE_MS });
        if (state.preferredWork.size > 5_000) {
          const nowMs = Date.now();
          for (const [k, v] of state.preferredWork) if (!v || v.until <= nowMs) state.preferredWork.delete(k);
          if (state.preferredWork.size > 5_000) state.preferredWork.delete(state.preferredWork.keys().next().value);
        }
      } else if (command.type === "recall") {
        // Pull a bot out of danger: stop the job and dock at home.
        const operations = require("./playerBotOperationRuntime");
        const job = typeof operations.peekOperation === "function" ? operations.peekOperation(bot.characterID) : operations.getOperation(bot.characterID);
        if (job && ["mine", "haul", "sell", "pi-collect", "gather", "trade-run"].includes(job.kind)) {
          operations.requestThreatRetreat(bot.characterID, 0, String(command.reason || "corp recall").slice(0, 80));
        }
      } else if (command.type === "go-home") {
        const home = require("./playerBotEconomyRuntime").getHubStationIDForBot(bot);
        if (home) require("./playerBotOperationRuntime").startRelocation(bot.characterName, home);
      } else {
        continue;
      }
      state.stats.commands += 1;
    } catch (_) { /* a bad command never stops the batch */ }
  }
}

function status() {
  return { enabled: enabled(), online: state.brainOnline, paused: paused(), listening: state.listening, lastError: state.lastError,
    url: url() || null, queued: state.queue.length, ...state.stats,
    preferences: state.preferredWork.size, corpStrategies: state.corpPriorities.size, backingOffUntil: state.disabledUntil || null };
}

// Keep the heartbeat going while the brain is configured.
function start() {
  listen(); // mentions and private messages get canned answers without a brain
  if (!url() || state.heartbeat) return;
  state.heartbeat = setInterval(() => { if (!state.queue.length) flush().catch(() => {}); }, SNAPSHOT_MS);
  if (state.heartbeat.unref) state.heartbeat.unref();
  listen();
}

module.exports = {
  corporationPriorities,
  enabled,
  noteEvent,
  paused,
  capitalCommit,
  gangPrimary,
  gangRetreat,
  pollKillmails,
  preferredWork,
  requestLine,
  start,
  status,
  _testing: { state, flush, applyCommands, buildSnapshot, pollKillmails, onChannelMessage, onLocalMessage },
};
