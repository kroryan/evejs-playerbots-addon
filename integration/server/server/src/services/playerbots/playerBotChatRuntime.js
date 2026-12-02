"use strict";

// Bots talk. When a pilot attacks a bot or breaks up its work, the bot always
// says something in local: it calls its corpmates in, and it talks back to
// the attacker. Lines come from the brain add-on (a local Ollama model, see
// addons/playerbots/brain) when it is running and answers in time; the canned
// lines here are only the emergency fallback, so a bot is never silent.
//
// One line per bot per incident window keeps local readable.

const SPEAK_EVERY_MS = 45_000;
const said = new Map(); // characterID -> ms

const CANNED = Object.freeze({
  aid: [
    "{corp}, I'm tackled in {system}, need help now!",
    "Under attack by {attacker} in {system}, any {corp} in range?",
    "Hostile on me in {system}. Bring everything.",
  ],
  taunt: [
    "{attacker}, you picked the wrong miner.",
    "Bold move, {attacker}. My corp is already on the way.",
    "{attacker}, enjoy it while it lasts.",
    "That all you've got, {attacker}?",
  ],
  intruder: [
    "{attacker} is in our space. Engaging.",
    "Hostile {attacker} spotted in {system}. All hands, tackle on sight.",
    "You don't belong here, {attacker}.",
  ],
  reply: [
    "o7",
    "Busy, ask me later.",
    "Fly safe.",
    "Not now, {attacker}, I'm working.",
  ],
  pm: ["What do you want, {attacker}?", "Busy. Make it quick.", "o/"],
  mention: ["Yeah, {attacker}?", "Who's asking?", "What?"],
  gloat: ["gf {attacker}, not.", "Enjoy the pod ride, {attacker}.", "Should have stayed docked, {attacker}."],
  salt: ["Enjoy it while it lasts, {attacker}.", "This isn't over, {attacker}.", "Lucky shot. I'll be back."],
  mourn: ["Lost my ship to {attacker} in {system}. Who's up for revenge?", "{attacker} killed me in {system}. Hunt them."],
  warn: ["Hostile {attacker} in {system}. Heads up.", "{attacker} spotted in {system}, watch yourselves."],
});
const BRAIN_OFF_NOTICE = "Brain offline. Running on autopilot until it is back.";
const BRAIN_ON_NOTICE = "Brain back online.";

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  space: lazy("./playerBotSpaceRuntime"),
  chatHub: lazy("../chat/chatHub"),
  brain: lazy("./playerBotBrainBridge"),
  characters: lazy("../character/characterState"),
  corporations: lazy("../corporation/corporationState"),
  worldData: lazy("../../space/worldData"),
  xmpp: lazy("../chat/xmppStubServer"),
  channelRules: lazy("../chat/channelRules"),
};

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function context(bot, extra = {}) {
  const character = deps.characters().getCharacterRecord(positive(bot.characterID)) || {};
  const corporation = deps.corporations().getCorporationRecord(positive(character.corporationID)) || {};
  const system = deps.worldData().getSolarSystemByID(positive(extra.systemID || character.solarSystemID)) || {};
  const attacker = extra.attackerCharacterID || extra.intruderCharacterID
    ? deps.characters().getCharacterRecord(positive(extra.attackerCharacterID || extra.intruderCharacterID)) || {}
    : {};
  const playerID = positive(extra.attackerCharacterID || extra.intruderCharacterID);
  const allied = Boolean(playerID && ((positive(attacker.corporationID) && positive(attacker.corporationID) === positive(character.corporationID)) ||
    (positive(attacker.allianceID) && positive(attacker.allianceID) === positive(character.allianceID))));
  return {
    name: bot.characterName,
    corp: corporation.tickerName || corporation.corporationName || "corp",
    system: system.solarSystemName || system.name || "here",
    attacker: extra.attackerName || attacker.characterName || "pilot",
    playerID,
    allied,
    specialty: bot.specialty,
    job: extra.operationKind || null,
  };
}

function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ""));
}

function canned(kind, values, seed) {
  const lines = CANNED[kind] || CANNED.taunt;
  return fill(lines[Math.abs(Math.trunc(seed)) % lines.length], values);
}

// Local, a private conversation (options.room), and the corporation
// channel (options.corp, or options.corpOnly for corp chat alone).
// The last bot lines and their outcome, for /playerbots test diag.
const recent = [];
function remember(entry) {
  recent.push({ at: Date.now(), ...entry });
  if (recent.length > 40) recent.shift();
}

// Players read chat over the XMPP chat server. A player's own message is
// recorded by the chat runtime and then pushed to everyone in the room by the
// XMPP server; a bot has no XMPP connection, so after recording its line we
// push it to the room's players the same way. The message comes from the
// bot's own character (room/<characterID>, as a player's does), recorded on
// the bot's own session: never a system message (the admin "speak" with
// charid 1). Without this push a bot's line was only recorded, and no player
// ever saw it. Returns how many players got it.
function deliverToRoom(roomName, characterID, message) {
  if (!roomName || !positive(characterID) || !message) return 0;
  try {
    const xmpp = deps.xmpp();
    return typeof xmpp.broadcastPlayerBotLocalMessage === "function"
      ? Number(xmpp.broadcastPlayerBotLocalMessage(String(roomName), positive(characterID), message)) || 0
      : 0;
  } catch (_) { return 0; }
}

function localRoomName(session) {
  try {
    const live = deps.channelRules().getLocalChatRoomNameForSession(session);
    if (live) return live;
  } catch (_) {}
  return (session && session._playerBotLocalRoom) || "";
}

function speak(bot, text, options = {}) {
  const message = String(text || "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!message) return false;
  const session = deps.space().getActorSession(bot);
  const characterID = positive(bot.characterID || (session && (session.characterID || session.charid)));
  const chat = () => require("../../_secondary/chat/chatRuntime");
  let heardBy = 0;
  if (options.room) {
    try { chat().joinChannel(session, options.room); } catch (_) { /* already in it */ }
    chat().sendChannelMessage(session, options.room, message);
    heardBy += deliverToRoom(options.room, characterID, message);
    return { heardBy };
  }
  if (!options.corpOnly) {
    try { deps.chatHub().joinLocalChannel(session); } catch (_) { /* already a member */ }
    deps.chatHub().broadcastLocalMessage(session, message);
    heardBy += deliverToRoom(localRoomName(session), characterID, message);
  }
  if (options.corp || options.corpOnly) {
    try {
      const corporationID = positive(session.corporationID || session.corpid || bot.corporationID);
      if (corporationID) {
        chat().ensureCorpChannel(corporationID);
        try { chat().joinChannel(session, `corp_${corporationID}`); } catch (_) { /* already joined */ }
        chat().sendChannelMessage(session, `corp_${corporationID}`, message);
        heardBy += deliverToRoom(`corp_${corporationID}`, characterID, message);
      }
    } catch (_) { /* corp chat is a bonus */ }
  }
  return { heardBy };
}

// Ask the brain for the line; fall back to the canned one in an emergency.
async function say(bot, kind, values, options = {}) {
  const id = positive(bot.characterID);
  if (Date.now() - Number(said.get(id) || 0) < SPEAK_EVERY_MS) return null;
  said.set(id, Date.now());
  let text = kind === "brain" && values && values.text ? String(values.text) : null;
  // While the brain is paused (another model owns the GPU) bots use their
  // built-in lines without asking.
  if (!text && !deps.brain().paused()) {
    try { text = await deps.brain().requestLine(bot, kind, values); } catch (_) { text = null; }
  }
  if (!text) text = canned(kind, values, id + Date.now() / 60_000);
  try {
    const spoken = speak(bot, text, { corp: kind === "aid" || options.corp === true, corpOnly: options.corpOnly === true, room: options.room });
    remember({ ok: true, kind, name: bot.characterName, text, heardBy: spoken && spoken.heardBy || 0 });
  } catch (error) {
    remember({ ok: false, kind, name: bot.characterName, error: String(error && error.message || error).slice(0, 120) });
    return null;
  }
  return text;
}

// A line right now, ignoring the per-pilot limit (test command).
async function sayNow(bot, kind, values) {
  said.delete(positive(bot.characterID));
  const text = await say(bot, kind, values);
  const last = recent[recent.length - 1] || {};
  return text ? { ok: true, text } : { ok: false, error: last.error || "no session or nothing said" };
}

function onAttacked(bot, details = {}) {
  const values = context(bot, details);
  // Two things a player would say: a call for help, then a word for the attacker.
  return say(bot, "aid", values).then((first) => {
    if (!first) return first;
    said.delete(positive(bot.characterID));
    return say(bot, "taunt", values);
  });
}

function onIntruder(bot, details = {}) {
  return say(bot, "intruder", context(bot, details), { corp: true });
}

// A player spoke in local where this bot is.
function onPlayerLocal(bot, details = {}) {
  return say(bot, "reply", { ...context(bot, { attackerCharacterID: details.authorCharacterID }), heard: String(details.message || "").slice(0, 200),
    local: Array.isArray(details.local) ? details.local.slice(-8) : [] });
}

// A private conversation opened by a player.
function onPrivateMessage(bot, details = {}) {
  said.delete(positive(bot.characterID));
  return say(bot, "pm", { ...context(bot, { attackerCharacterID: details.authorCharacterID }), heard: String(details.message || "").slice(0, 200) }, { room: details.roomName });
}

// A player named this bot in local: it answers even outside the reply limit.
function onMentioned(bot, details = {}) {
  said.delete(positive(bot.characterID));
  return say(bot, "mention", { ...context(bot, { attackerCharacterID: details.authorCharacterID }), heard: String(details.message || "").slice(0, 200),
    local: Array.isArray(details.local) ? details.local.slice(-8) : [] });
}

// After a fight: gloat in local on a kill; salt in local and mourn in corp on a loss.
function onKill(bot, details = {}) {
  said.delete(positive(bot.characterID));
  return say(bot, "gloat", context(bot, { attackerCharacterID: details.victimCharacterID, systemID: details.systemID }));
}

function onLoss(bot, details = {}) {
  said.delete(positive(bot.characterID));
  const values = context(bot, { attackerCharacterID: details.killerCharacterID, systemID: details.systemID });
  return say(bot, "salt", values).then(() => {
    said.delete(positive(bot.characterID));
    return say(bot, "mourn", values, { corpOnly: true });
  });
}

// Corp chat warning about a hostile near corp space.
function onSighting(bot, details = {}) {
  return say(bot, "warn", context(bot, { attackerCharacterID: details.playerCharacterID, systemID: details.systemID }), { corpOnly: true });
}

// The brain went offline or came back: one bot per system with players says so.
function announceBrainState(online, bots) {
  for (const bot of bots || []) {
    try { speak(bot, online ? BRAIN_ON_NOTICE : BRAIN_OFF_NOTICE); } catch (_) { /* next system */ }
  }
}

module.exports = {
  CANNED,
  announceBrainState,
  onAttacked,
  onIntruder,
  onKill,
  onLoss,
  onMentioned,
  onPlayerLocal,
  onPrivateMessage,
  onSighting,
  say,
  deliverToRoom,
  _testing: { canned, fill, said, deps, recent, sayNow, speak },
};
