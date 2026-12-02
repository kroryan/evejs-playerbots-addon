"use strict";

// Seeing a threat before it shoots, the way a player watches the overview.
//
// Every intruder scan (playerBotFightBackRuntime, every 8 s) passes the real
// players in space here. A bot within SIGHT_METERS of a player ship that is a
// battlecruiser or bigger, or bigger than the bot's own hull, judges the odds:
//   - its side on grid (armed corpmates and fleet mates within GRID_METERS of
//     the threat, by hull size) against the players' ships there;
//   - outgunned, or not a fighter: it aligns and warps off now (a miner pulls
//     its drones and leaves through normal navigation);
//   - its fighters clearly outgun the threat (FIGHT_ODDS): they lock up and
//     engage, where bots may open fire (low and null, or a hostile corp).
// Allies (same corporation or alliance as the bot) are ignored. Highsec
// neutrals are watched but not fled from unless they are criminals/suspects
// or a corporation the bot holds hostile.
// EVEJS_PLAYER_BOTS_THREAT_SIGHTING=0 turns it off.

const SIGHT_METERS = 100_000;
const GRID_METERS = 150_000;
const FIGHT_ODDS = 1.5;
const BIG_HULL = 4; // battlecruiser and up
const REACT_EVERY_MS = 60_000;
const MAX_REACTIONS_PER_SCAN = 40;

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  space: lazy("./playerBotSpaceRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  hulls: lazy("./playerBotJobHullRuntime"),
  fightBack: lazy("./playerBotFightBackRuntime"),
  grievance: lazy("./playerBotGrievanceRuntime"),
  characters: lazy("../character/characterState"),
  worldData: lazy("../../space/worldData"),
  crimewatch: lazy("../security/crimewatchState"),
  chat: lazy("./playerBotChatRuntime"),
};
const lastReaction = new Map(); // `${botID}:${threatShipID}` -> ms
const stats = { scans: 0, sighted: 0, fled: 0, engaged: 0, lastAt: null, last: null };

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function enabled() {
  return String(process.env.EVEJS_PLAYER_BOTS_THREAT_SIGHTING || "1").trim() !== "0";
}

function distance(a, b) {
  if (!a || !b) return Infinity;
  const dx = Number(a.x) - Number(b.x);
  const dy = Number(a.y) - Number(b.y);
  const dz = Number(a.z) - Number(b.z);
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  return Number.isFinite(d) ? d : Infinity;
}

function size(typeID) {
  try {
    const s = deps.hulls().hullSize(typeID);
    if (s > 0) return s;
    if (require("./playerBotCapitalRuntime").isCapitalType(positive(typeID))) return 6;
  } catch (_) {}
  return 2;
}

function security(systemID) {
  const system = deps.worldData().getSolarSystemByID(positive(systemID)) || {};
  return Number(system.security);
}

function outlaw(characterID) {
  try {
    const cw = deps.crimewatch();
    return cw.isCharacterCriminal(characterID) === true || cw.isCharacterSuspect(characterID) === true;
  } catch (_) {
    return false;
  }
}

function allied(bot, player) {
  const corporationID = positive(bot.corporationID);
  const chars = deps.characters();
  const readChar = chars.peekCharacterRecord || chars.readSharedCharacterRecord || chars.getCharacterRecord;
  const record = (typeof readChar === "function" ? readChar(positive(bot.characterID)) : null) || {};
  const allianceID = positive(record.allianceID);
  return (corporationID && corporationID === player.corporationID) || (allianceID && allianceID === player.allianceID);
}

function hostileCorp(bot, player) {
  try { return deps.grievance().isHostileCorporation(positive(bot.corporationID), player.corporationID) === true; } catch (_) { return false; }
}

function fighter(bot, operation) {
  return ["security", "piracy"].includes(bot.specialty) || Boolean(operation && ["combat", "fleet-duty"].includes(operation.kind));
}

// What a bot does about one sighted threat. Pure decision, for tests.
function decide({ botSize, threatSize, friendlyStrength, threatStrength, isFighter, mayOpenFire, dangerous }) {
  if (!dangerous) return "watch";
  const outclassed = threatSize >= BIG_HULL || threatSize > botSize;
  if (!outclassed) return isFighter && mayOpenFire ? "engage" : "watch";
  if (isFighter && mayOpenFire && friendlyStrength >= threatStrength * FIGHT_ODDS) return "engage";
  return "flee";
}

// intruders: [{ characterID, systemID, scene, shipID, player: { corporationID, allianceID }, openFire }]
function scan(intruders, roster, now = Date.now()) {
  if (!enabled() || !Array.isArray(intruders) || !intruders.length) return 0;
  stats.scans += 1;
  const bySystem = new Map();
  for (const intruder of intruders) {
    const ship = intruder.scene && intruder.scene.getEntityByID && intruder.scene.getEntityByID(intruder.shipID);
    if (!ship || !ship.position) continue;
    const entry = { ...intruder, ship, size: size(ship.typeID) };
    if (!bySystem.has(intruder.systemID)) bySystem.set(intruder.systemID, []);
    bySystem.get(intruder.systemID).push(entry);
  }
  if (!bySystem.size) return 0;
  // Bots in space in those systems, with their ships.
  // Only bots in space in those systems (not the whole roster).
  const local = [];
  let inSpace = [];
  try { inSpace = [...deps.space().inSpaceActors()]; } catch (_) { inSpace = []; }
  const byID = roster && typeof roster.get === "function" ? roster : null;
  for (const [id, systemID] of inSpace) {
    if (!bySystem.has(positive(systemID))) continue;
    let bot = byID ? byID.get(positive(id)) : null;
    if (!bot) { try { bot = require("./playerBotRuntime").getBotByCharacterID(positive(id)); } catch (_) { bot = null; } }
    if (!bot || bot.status === "paused" || bot.autonomyPaused === true) continue;
    let attached = null;
    try { attached = deps.space().getActorSpace(bot); } catch (_) { attached = null; }
    if (!attached || !attached.entity || !attached.entity.position) continue;
    if (attached.entity.mode === "WARP") continue;
    local.push({ bot, entity: attached.entity, systemID: positive(systemID) });
  }
  let reactions = 0;
  for (const mine of local) {
    if (reactions >= MAX_REACTIONS_PER_SCAN) break;
    const threats = bySystem.get(mine.systemID) || [];
    const near = threats.filter((threat) => distance(threat.ship.position, mine.entity.position) <= SIGHT_METERS && !allied(mine.bot, threat.player));
    if (!near.length) continue;
    const biggest = near.reduce((a, b) => (b.size > a.size ? b : a));
    const key = `${mine.bot.characterID}:${biggest.shipID}`;
    if (now - Number(lastReaction.get(key) || 0) < REACT_EVERY_MS) continue;
    const sec = security(mine.systemID);
    const lowOrNull = sec < 0.45;
    const isOutlaw = outlaw(biggest.characterID);
    let isAtWar = false;
    try { isAtWar = deps.grievance().atWar(positive(mine.bot.corporationID), biggest.player.corporationID) === true; } catch (_) { isAtWar = false; }
    const hostile = hostileCorp(mine.bot, biggest.player) || isOutlaw || isAtWar;
    const dangerous = lowOrNull || hostile;
    const legalOpenFire = lowOrNull || isOutlaw || isAtWar;
    let operation = null;
    try {
      const ops = deps.operations();
      operation = typeof ops.peekOperation === "function" ? ops.peekOperation(mine.bot.characterID) : ops.getOperation(mine.bot.characterID);
    } catch (_) { operation = null; }
    const isFighter = fighter(mine.bot, operation);
    // Strength on grid: hull sizes of armed friends near the threat vs the players' ships there.
    const corporationID = positive(mine.bot.corporationID);
    const friendlyStrength = local.filter((other) => positive(other.bot.corporationID) === corporationID &&
      fighter(other.bot, null) && distance(other.entity.position, biggest.ship.position) <= GRID_METERS)
      .reduce((sum, other) => sum + size(other.entity.typeID), 0) + (isFighter ? 0 : size(mine.entity.typeID) * 0.25);
    const threatStrength = threats.filter((threat) => distance(threat.ship.position, biggest.ship.position) <= GRID_METERS)
      .reduce((sum, threat) => sum + threat.size, 0);
    const action = decide({ botSize: size(mine.entity.typeID), threatSize: biggest.size, friendlyStrength, threatStrength,
      isFighter, mayOpenFire: legalOpenFire, dangerous });
    if (action === "watch") continue;
    lastReaction.set(key, now);
    stats.sighted += 1;
    reactions += 1;
    stats.last = { at: new Date(now).toISOString(), botID: positive(mine.bot.characterID), threat: biggest.shipID, action, friendlyStrength, threatStrength };
    if (action === "engage") {
      try {
        const result = deps.fightBack().engage(mine.bot, biggest.shipID, { force: true });
        if (result && result.engaged) {
          stats.engaged += 1;
          try { deps.operations().setDefensiveCombatTarget(mine.bot.characterID, biggest.shipID, "outguns a hostile on grid"); } catch (_) { /* non-combat job */ }
        }
      } catch (_) { /* next scan */ }
      continue;
    }
    stats.fled += 1;
    try {
      if (operation && operation.kind === "mine") {
        deps.operations().setMiningIncomingThreat(mine.bot.characterID, biggest.shipID, {
          action: "retreat", attackerCharacterID: biggest.characterID, receivedAtMs: now });
      } else {
        deps.operations().requestThreatRetreat(mine.bot.characterID, biggest.shipID, "a bigger hostile ship landed on grid");
      }
    } catch (_) { /* next scan */ }
    try {
      deps.chat().onSighting(mine.bot, { playerCharacterID: biggest.characterID, systemID: mine.systemID })?.catch?.(() => {});
    } catch (_) { /* chat is a bonus */ }
  }
  if (lastReaction.size > 8_192) for (const [key, at] of lastReaction) if (now - at > REACT_EVERY_MS * 5) lastReaction.delete(key);
  stats.lastAt = new Date(now).toISOString();
  return reactions;
}

module.exports = { scan, decide, enabled, stats, SIGHT_METERS, _testing: { deps, lastReaction, distance, size } };
