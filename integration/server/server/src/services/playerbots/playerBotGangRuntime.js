"use strict";

// Corp gangs: 3-6 security or piracy pilots of one corporation flying as one.
//
// Why a gang forms: a roaming patrol of home and nearby low/null space, home
// defense when a hostile shows up or a corpmate is attacked, a grudge hunt,
// or a war target near home. Who flies what: one tackle pilot, one logistics
// pilot per four, the rest damage, each by the ship it flies (the fit decides
// the role). The most experienced pilot in a damage ship leads and calls the
// primary in fleet chat; when it dies the next one leads.
//
// Targets: the biggest threat first (a hostile pulling a gang member under
// 40%), then logistics, then tackle, then the rest, nearest first. The brain
// may call a different primary for gangs near players. Once the damage on its
// way to the primary will finish it, the extra ships move to a secondary.
//
// Losing (tackle or logistics lost, or the gang's tank under 40%): call for
// help in corp chat; worse (under 25%, or two losses): cover whoever is
// tackled for a moment, then everyone leaves together. The brain may also
// call a retreat for gangs near players.

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  bots: lazy("./playerBotRuntime"),
  space: lazy("./playerBotSpaceRuntime"),
  operations: lazy("./playerBotOperationRuntime"),
  step: lazy("./playerBotCombatStepRuntime"),
  ranges: lazy("./playerBotCombatRangeRuntime"),
  fitting: lazy("../fitting/liveFittingState"),
  characters: lazy("../character/characterState"),
  fleetRuntime: lazy("../fleets/fleetRuntime"),
  sessions: lazy("../chat/sessionRegistry"),
  spaceRuntime: lazy("../../space/runtime"),
  grievance: lazy("./playerBotGrievanceRuntime"),
  chat: lazy("./playerBotChatRuntime"),
  bridge: lazy("./playerBotBrainBridge"),
  registry: lazy("../inventory/itemTypeRegistry"),
  quietTravel: lazy("./playerBotQuietTravelRuntime"),
  depot: lazy("./playerBotCorpDepositRuntime"),
  worldData: lazy("../../space/worldData"),
};

const MIN_SIZE = 3;
const MAX_SIZE = 6;
const MAX_GANGS_PER_CORP = 2;
const MAX_GANGS = 40;
const RECRUIT_JUMPS = 5;
const PATROL_JUMPS = 3;
const PATROL_EVERY_MS = 45 * 60_000;
const PATROL_LEG_MS = 8 * 60_000;
const IDLE_DISBAND_MS = 25 * 60_000;
const HELP_EVERY_MS = 5 * 60_000;
const COVER_MS = 20_000;

const gangs = new Map(); // gangID -> gang
const memberOf = new Map(); // botID -> gangID
const lastPatrol = new Map(); // corporationID -> ms
let nextID = 1;

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function record(id) {
  const chars = deps.characters();
  const readChar = chars.peekCharacterRecord || chars.readSharedCharacterRecord || chars.getCharacterRecord;
  return (typeof readChar === "function" ? readChar(positive(id)) : null) || {};
}

function systemOf(id) {
  return positive(record(id).solarSystemID);
}

function jumps(from, to, limit = 8) {
  if (from === to) return 0;
  const neighbours = deps.quietTravel()._testing.neighbours;
  let frontier = [from];
  const seen = new Set(frontier);
  for (let hop = 1; hop <= limit && frontier.length; hop += 1) {
    const next = [];
    for (const id of frontier) for (const other of neighbours(id)) {
      if (other === to) return hop;
      if (!seen.has(other)) { seen.add(other); next.push(other); }
    }
    frontier = next;
  }
  return Infinity;
}

function homeSystem(corporationID) {
  try {
    const depot = deps.depot().resolveDepot(corporationID);
    return positive(depot && deps.worldData().getStationByID(depot.stationID)?.solarSystemID);
  } catch (_) { return 0; }
}

function experience(id) {
  const character = record(id);
  return Number(character.skillPoints || character.totalSkillPoints || 0) || 0;
}

// The fit decides the role (playerBotCombatStepRuntime).
function roleOfDocked(bot) {
  const shipID = positive(record(bot.characterID).shipID);
  if (!shipID) return "brawler";
  try {
    const modules = deps.fitting().getFittedModuleItems(positive(bot.characterID), shipID) || [];
    const profile = deps.ranges().profile(bot, shipID);
    return deps.step()._testing.classify(modules, profile || { weapons: [] });
  } catch (_) { return "brawler"; }
}

function available(bot) {
  if (!bot || !["security", "piracy"].includes(bot.specialty) || bot.status === "paused" || bot.autonomyPaused === true) return false;
  if (memberOf.has(positive(bot.characterID))) return false;
  const ops = deps.operations();
  const job = typeof ops.peekOperation === "function" ? ops.peekOperation(bot.characterID) : ops.getOperation(bot.characterID);
  if (job && ["active", "holding"].includes(job.status) && !(job.kind === "combat" && !job.defensiveTargetID)) return false;
  try { return ops.hasRoleShipFit(bot, bot.specialty === "piracy" ? "piracy" : "security", { allowPartialDrones: true }); } catch (_) { return false; }
}

function online(bot, roster) {
  try { return require("./playerBotSpaceRuntime").isBotConnectedForWork(positive(bot.characterID), roster); } catch (_) { return false; }
}

// ------------------------------------------------------------- forming

function form(corporationID, purpose, systemID, extra = {}) {
  corporationID = positive(corporationID);
  if (!corporationID || gangs.size >= MAX_GANGS) return null;
  const own = [...gangs.values()].filter((gang) => gang.corporationID === corporationID);
  if (own.length >= MAX_GANGS_PER_CORP) return null;
  if (own.some((gang) => gang.purpose === purpose && gang.targetSystemID === positive(systemID))) return null;
  const runtime = deps.bots();
  const roster = typeof runtime.getPlanningRoster === "function" ? runtime.getPlanningRoster() : runtime.listBots();
  const pool = roster.filter((bot) => positive(bot.corporationID) === corporationID && available(bot))
    .map((bot) => ({ bot, role: roleOfDocked(bot), away: jumps(systemOf(bot.characterID), positive(systemID), RECRUIT_JUMPS) }))
    .filter((entry) => entry.away <= RECRUIT_JUMPS)
    .map((entry) => ({ ...entry, online: online(entry.bot, roster) }))
    // Online pilots first: they act at once, the rest wait to be connected.
    .sort((a, b) => Number(b.online) - Number(a.online) || a.away - b.away);
  const tackle = pool.filter((entry) => entry.role === "tackle");
  const logi = pool.filter((entry) => entry.role === "logistics");
  const damage = pool.filter((entry) => !["tackle", "logistics"].includes(entry.role));
  if (!damage.length) return null;
  const chosen = [];
  if (tackle.length) chosen.push(tackle[0]);
  for (const entry of damage) if (chosen.length < MAX_SIZE - 1) chosen.push(entry);
  const logiWanted = Math.max(0, Math.floor(chosen.length / 4));
  chosen.push(...logi.slice(0, Math.max(logiWanted, chosen.length >= 3 && logi.length ? 1 : 0)));
  const members = chosen.slice(0, MAX_SIZE);
  if (members.length < MIN_SIZE) return null;
  const leader = members.filter((entry) => !["tackle", "logistics"].includes(entry.role))
    .sort((a, b) => experience(b.bot.characterID) - experience(a.bot.characterID))[0];
  const gang = {
    id: nextID++,
    corporationID,
    purpose,
    targetSystemID: positive(systemID),
    targetCharacterID: positive(extra.targetCharacterID),
    leaderID: positive(leader.bot.characterID),
    members: members.map((entry) => ({ id: positive(entry.bot.characterID), role: entry.role, lost: false })),
    fleetID: 0,
    primaryID: 0,
    primaryName: "",
    secondaryID: 0,
    createdAt: Date.now(),
    lastEnemyAt: Date.now(),
    legStartedAt: Date.now(),
    helpCalledAt: 0,
    coverUntil: 0,
    retreating: false,
    losses: 0,
  };
  gangs.set(gang.id, gang);
  for (const member of gang.members) memberOf.set(member.id, gang.id);
  makeFleet(gang);
  for (const member of gang.members) {
    const bot = runtime.getBotByCharacterID(member.id);
    try { deps.operations().stopOperation(bot.characterName); } catch (_) { /* idle */ }
    try { deps.operations().startGang(bot.characterName, gang.id); } catch (_) { /* joins on the next pass */ }
  }
  try { require("../../utils/logger").info(`[PlayerBots] Gang ${gang.id} (${purpose}) of corporation ${corporationID}: ${gang.members.map((m) => m.role).join(", ")} for system ${gang.targetSystemID}.`); } catch (_) { /* log */ }
  return gang;
}

function makeFleet(gang) {
  const leaderBot = deps.bots().getBotByCharacterID(gang.leaderID);
  if (!leaderBot) return;
  try {
    const fleets = deps.fleetRuntime();
    const session = deps.space().getActorSession(leaderBot);
    const created = fleets.createFleetRecord(session);
    fleets.initFleet(session, created.fleetID, { shipTypeID: positive(session.shipTypeID) || null });
    const fleet = fleets.getFleetByID(created.fleetID);
    fleet.playerBotOwned = true;
    gang.fleetID = positive(created.fleetID);
    for (const member of gang.members) {
      if (member.id === gang.leaderID) continue;
      try { fleets.inviteCharacter(session, gang.fleetID, member.id, null, null, null, { autoAccept: true }); } catch (_) { /* flies along without a fleet */ }
    }
  } catch (_) { gang.fleetID = 0; }
}

function disband(gang, reason) {
  gangs.delete(gang.id);
  for (const member of gang.members) {
    memberOf.delete(member.id);
    const bot = deps.bots().getBotByCharacterID(member.id);
    const job = bot && deps.operations().getOperation(member.id);
    if (job && job.kind === "gang") { try { deps.operations().stopOperation(bot.characterName); } catch (_) { /* idle */ } }
  }
  if (gang.fleetID) {
    try {
      const leader = deps.bots().getBotByCharacterID(gang.leaderID);
      deps.fleetRuntime().disbandFleet(deps.space().getActorSession(leader || { characterID: gang.leaderID }), gang.fleetID);
    } catch (_) { /* fleet already gone */ }
  }
  try { require("../../utils/logger").info(`[PlayerBots] Gang ${gang.id} broke up: ${reason}.`); } catch (_) { /* log */ }
}

// ------------------------------------------------------------- triggers

// Called from the reaction loop: roaming patrols on a schedule.
function maintain(now = Date.now()) {
  for (const gang of [...gangs.values()]) {
    const alive = gang.members.filter((member) => !member.lost);
    if (alive.length < 2) { disband(gang, "too few pilots left"); continue; }
    if (gang.retreating) {
      const ops = deps.operations();
      const anyRunning = alive.some((m) => {
        const op = typeof ops.peekOperation === "function" ? ops.peekOperation(m.id) : ops.getOperation(m.id);
        return op && op.kind === "gang" && ["active", "holding"].includes(op.status);
      });
      if (!anyRunning || now - gang.lastEnemyAt > 90_000) disband(gang, "retreat finished");
    } else if (now - gang.lastEnemyAt > IDLE_DISBAND_MS && gang.purpose !== "patrol") disband(gang, "nothing to fight");
    else if (gang.purpose === "patrol" && now - gang.createdAt > 3 * IDLE_DISBAND_MS && now - gang.lastEnemyAt > IDLE_DISBAND_MS) disband(gang, "patrol over");
  }
  const runtime = deps.bots();
  const roster = typeof runtime.getPlanningRoster === "function" ? runtime.getPlanningRoster() : runtime.listBots();
  const corps = new Map();
  for (const bot of roster) if (["security", "piracy"].includes(bot.specialty)) corps.set(positive(bot.corporationID), (corps.get(positive(bot.corporationID)) || 0) + 1);
  let formed = 0;
  // War targets online near home get a war gang.
  try {
    for (const session of deps.sessions().getSessions()) {
      if (!session || session._playerBotActor === true || formed >= 2) continue;
      const enemyCorp = positive(session.corporationID || session.corpid);
      const where = positive(session.solarsystemid2 || session.solarsystemid);
      if (!enemyCorp || !where) continue;
      for (const corporationID of corps.keys()) {
        if (!deps.grievance().atWar(corporationID, enemyCorp)) continue;
        const home = homeSystem(corporationID);
        if (home && jumps(home, where, RECRUIT_JUMPS) <= RECRUIT_JUMPS && warTarget(corporationID, where, positive(session.characterID || session.charid))) formed += 1;
      }
    }
  } catch (_) { /* no war data */ }
  for (const [corporationID, count] of corps) {
    if (formed >= 2 || count < MIN_SIZE) continue;
    if (now - Number(lastPatrol.get(corporationID) || 0) < PATROL_EVERY_MS) continue;
    const home = homeSystem(corporationID);
    // A patrol nobody can see is not flown: patrols only form where a player
    // is within the live range of the corporation's home.
    let watched = new Set();
    try { watched = require("./playerBotQuietTravelRuntime").playerSystems(); } catch (_) { watched = new Set(); }
    if (!home || !watched.has(home)) continue;
    lastPatrol.set(corporationID, now);
    if (lastPatrol.size > 5_000) lastPatrol.delete(lastPatrol.keys().next().value);
    if (home && form(corporationID, "patrol", home)) formed += 1;
  }
}

function defend(corporationID, systemID, hostileCharacterID) {
  return form(corporationID, "defense", systemID, { targetCharacterID: hostileCharacterID });
}

function hunt(corporationID, systemID, targetCharacterID) {
  return form(corporationID, "hunt", systemID, { targetCharacterID });
}

function warTarget(corporationID, systemID, targetCharacterID) {
  return form(corporationID, "war", systemID, { targetCharacterID });
}

// ------------------------------------------------------------- the fight

function isEnemy(gang, session) {
  if (!session || !session.characterID && !session.charid) return false;
  const corp = positive(session.corporationID || session.corpid);
  if (!corp || corp === gang.corporationID) return false;
  const id = positive(session.characterID || session.charid);
  const sysID = positive(session.solarsystemid2 || session.solarsystemid || gang.targetSystemID || gang.systemID);
  let highsec = false;
  try {
    const sec = Number((deps.worldData().getSolarSystemByID(sysID) || {}).security);
    highsec = Number.isFinite(sec) && sec >= 0.45;
  } catch (_) { highsec = false; }
  let atWar = false;
  try { atWar = deps.grievance().atWar(gang.corporationID, corp) === true; } catch (_) { atWar = false; }
  if (atWar) return true;
  if (highsec) {
    try {
      const cw = require("../security/crimewatchState");
      return cw.isCharacterCriminal(id) === true || cw.isCharacterSuspect(id) === true;
    } catch (_) { return false; }
  }
  if (gang.targetCharacterID && id === gang.targetCharacterID) return true;
  try { if (deps.grievance().isHostileCorporation(gang.corporationID, corp)) return true; } catch (_) { /* not hostile */ }
  try { if (deps.grievance().isHostileCharacter(gang.corporationID, id)) return true; } catch (_) { /* not hostile */ }
  return false;
}

function enemiesOnGrid(gang, attached) {
  const out = [];
  for (const ship of attached.scene.dynamicEntities ? attached.scene.dynamicEntities.values() : []) {
    if (!ship || String(ship.kind || "").toLowerCase() !== "ship" || !ship.session) continue;
    if (!isEnemy(gang, ship.session)) continue;
    out.push(ship);
  }
  return out;
}

function tankOf(entity) {
  const state = entity && entity.conditionState || {};
  return Math.min(Number(state.shieldCharge ?? 1), 1 - Number(state.armorDamage || 0));
}

// Biggest threat, then logistics, then tackle, then the rest; nearest first.
function choosePrimary(gang, attached, enemies) {
  const brainCall = (() => { try { return deps.bridge().gangPrimary(gang.id); } catch (_) { return 0; } })();
  if (brainCall && enemies.some((ship) => positive(ship.itemID) === brainCall)) return brainCall;
  const memberShips = new Set(gang.members.map((member) => {
    const bot = deps.bots().getBotByCharacterID(member.id);
    try { return positive(deps.space().getActorSpace(bot).entity.itemID); } catch (_) { return 0; }
  }));
  const threat = enemies.find((ship) => {
    const targets = ship.targetedEntityIDs || ship.lockedTargets || [];
    const list = targets instanceof Set || targets instanceof Map ? [...targets.keys()] : Array.isArray(targets) ? targets : [];
    return list.some((id) => {
      if (!memberShips.has(positive(id))) return false;
      return tankOf(attached.scene.getEntityByID(positive(id))) < 0.4;
    });
  });
  if (threat) return positive(threat.itemID);
  const distanceTo = (ship) => {
    const a = attached.entity.position || {};
    const b = ship.position || {};
    return Math.hypot((b.x || 0) - (a.x || 0), (b.y || 0) - (a.y || 0), (b.z || 0) - (a.z || 0));
  };
  const ordered = deps.step().prioritize(enemies, distanceTo);
  return positive(ordered[0] && ordered[0].itemID);
}

function say(gang, botID, text, room) {
  const bot = deps.bots().getBotByCharacterID(botID);
  if (!bot) return;
  try {
    const chatRuntime = require("../../_secondary/chat/chatRuntime");
    const session = deps.space().getActorSession(bot);
    const target = room || (gang.fleetID ? `fleet_${gang.fleetID}` : `corp_${gang.corporationID}`);
    try { chatRuntime.joinChannel(session, target); } catch (_) { /* already in */ }
    const line = String(text).slice(0, 200);
    chatRuntime.sendChannelMessage(session, target, line);
    // Pushed to the players in the room, as a player's own line is.
    require("./playerBotChatRuntime").deliverToRoom(target, botID, line);
  } catch (_) { /* chat is a bonus */ }
}

// The leader's view of the fight, once per step: primary, secondary, losing.
function lead(gang, bot, attached) {
  const enemies = enemiesOnGrid(gang, attached);
  if (!enemies.length) return null;
  gang.lastEnemyAt = Date.now();
  for (const member of gang.members) member.fought = true;
  // A big fight brings the corporation's capitals.
  if (enemies.length >= 5 || enemies.some((ship) => { try { return require("./playerBotCapitalRuntime").isCapitalType(ship.typeID); } catch (_) { return false; } })) {
    try { require("./playerBotCapitalRuntime").commit(gang.corporationID, positive(attached.scene.systemID), "gang", { ours: gang.members.filter((m) => !m.lost).length, theirs: enemies.length }); } catch (_) { /* no capitals */ }
  }
  const primary = choosePrimary(gang, attached, enemies);
  if (primary && primary !== gang.primaryID) {
    gang.primaryID = primary;
    const ship = attached.scene.getEntityByID(primary);
    const name = String(ship && ship.session && ship.session.characterName || "target");
    const hull = String((deps.registry().resolveItemByTypeID(positive(ship && ship.typeID)) || {}).name || "ship");
    gang.primaryName = name;
    say(gang, gang.leaderID, `Primary: ${name} (${hull}). Lock and shoot.`);
  }
  gang.enemies = enemies.slice(0, 8).map((ship) => ({ entityID: positive(ship.itemID),
    name: String(ship.session && ship.session.characterName || ""), hull: String((deps.registry().resolveItemByTypeID(positive(ship.typeID)) || {}).name || "") }));
  const rest = enemies.filter((ship) => positive(ship.itemID) !== gang.primaryID);
  gang.secondaryID = positive(rest[0] && rest[0].itemID);
  // Losing?
  const alive = gang.members.filter((member) => !member.lost);
  const tanks = alive.map((member) => {
    const memberBot = deps.bots().getBotByCharacterID(member.id);
    try { return tankOf(deps.space().getActorSpace(memberBot).entity); } catch (_) { return 1; }
  });
  const average = tanks.length ? tanks.reduce((sum, value) => sum + value, 0) / tanks.length : 1;
  gang.tank = Math.round(average * 100);
  const keyLost = gang.members.some((member) => member.lost && ["tackle", "logistics"].includes(member.role));
  const brainRetreat = (() => { try { return deps.bridge().gangRetreat(gang.id); } catch (_) { return false; } })();
  if ((average < 0.4 || keyLost) && Date.now() - gang.helpCalledAt > HELP_EVERY_MS) {
    gang.helpCalledAt = Date.now();
    say(gang, gang.leaderID, `Need help in ${attached.scene.systemID}: fighting ${enemies.length}, tank ${Math.round(average * 100)}%.`, `corp_${gang.corporationID}`);
    try {
      defend(gang.corporationID, positive(attached.scene.systemID), positive(enemies[0].session && enemies[0].session.characterID));
    } catch (_) { /* reinforcements are best effort */ }
  }
  if (!gang.retreating && (average < 0.25 || gang.losses >= 2 || brainRetreat)) {
    gang.retreating = true;
    gang.coverUntil = Date.now() + COVER_MS;
    say(gang, gang.leaderID, "Getting out. Cover the tackled, then warp off together.");
  }
  return { primary: gang.primaryID, secondary: gang.secondaryID };
}

function fightRecord(bot, member, survived) {
  if (member.recorded || !member.fought) return;
  member.recorded = true;
  let family = "-";
  try { family = String((require("./playerBotFitCatalogRuntime").assignment(bot) || {}).family || "-"); } catch (_) { family = "-"; }
  try { require("./playerBotWarEconomyRuntime").recordFight(bot.characterID, member.role, family, survived); } catch (_) { /* tracking */ }
}

// The gang operation, run per member (playerBotOperationRuntime HANDLERS.gang).
async function advance(operation, bot, kit) {
  const gang = gangs.get(positive(operation.gangID));
  if (!gang) return kit.finish(operation, "The gang broke up.");
  const me = gang.members.find((member) => member.id === positive(bot.characterID));
  if (!me) return kit.finish(operation, "Not in the gang any more.");
  // A new leader when the old one is gone.
  if (gang.members.find((member) => member.id === gang.leaderID)?.lost) {
    const next = gang.members.filter((member) => !member.lost && !["tackle", "logistics"].includes(member.role))
      .sort((a, b) => experience(b.id) - experience(a.id))[0] || gang.members.find((member) => !member.lost);
    if (next) { gang.leaderID = next.id; say(gang, next.id, "I have the fleet. Stay on me."); }
  }
  const leaderBot = deps.bots().getBotByCharacterID(gang.leaderID);
  const leaderSystem = systemOf(gang.leaderID);
  const mySystem = systemOf(bot.characterID);
  const state = deps.space().getSpaceState(bot);
  // A capsule: the ship is lost.
  if (state.inSpace && state.isCapsule) {
    if (!me.lost) { me.lost = true; gang.losses += 1; }
    fightRecord(bot, me, false);
    return kit.finish(operation, "Ship lost in the gang fight.");
  }
  if (gang.retreating && Date.now() > gang.coverUntil) {
    fightRecord(bot, me, true);
    return kit.finish(operation, "The gang left together.");
  }
  // The leader moves the gang; the others follow it.
  if (me.id === gang.leaderID) {
    let goal = gang.targetSystemID;
    if (gang.targetCharacterID) {
      const target = deps.sessions().findSessionByCharacterID(gang.targetCharacterID);
      const there = positive(target && (target.solarsystemid2 || target.solarsystemid));
      if (there && jumps(gang.targetSystemID, there, RECRUIT_JUMPS) <= RECRUIT_JUMPS) goal = there;
    } else if (gang.purpose === "patrol" && mySystem === gang.targetSystemID && Date.now() - gang.legStartedAt > PATROL_LEG_MS) {
      const near = [...(deps.quietTravel()._testing.neighbours(mySystem) || [])];
      const security = (id) => Number(deps.worldData().getSolarSystemByID(id)?.security ?? 1);
      const options = near.filter((id) => security(id) < 0.45 || gang.purpose === "war");
      const pick = (options.length ? options : near)[Math.floor(Math.random() * Math.max(1, (options.length ? options : near).length))];
      if (pick && jumps(homeSystem(gang.corporationID) || pick, pick, PATROL_JUMPS) <= PATROL_JUMPS) {
        gang.targetSystemID = pick;
        gang.legStartedAt = Date.now();
      }
    }
    if (goal !== mySystem) {
      // Far defense or structure fights: a titan bridge when the corp has one.
      if (!gang.bridged && ["defense", "war"].includes(gang.purpose) && jumps(mySystem, goal, 8) > 3) {
        try { gang.bridged = require("./playerBotCapitalRuntime").bridgeGang(gang.corporationID, gang); } catch (_) { gang.bridged = false; }
        if (gang.bridged) return { delayMs: 15_000 };
      }
      const step = kit.travelToSystem(operation, bot, goal);
      if (step) return step;
    }
  } else if (leaderSystem && leaderSystem !== mySystem) {
    const step = kit.travelToSystem(operation, bot, leaderSystem);
    if (step) return step;
  }
  if (!state.inSpace) {
    const undocked = deps.space().undock(bot, { allowOverCapacityDeparture: true });
    return undocked.success ? { delayMs: 5_000 } : { delayMs: 15_000 };
  }
  const attached = deps.space().getActorSpace(bot);
  if (!attached || !attached.entity) return { delayMs: 5_000 };
  // Stay near the leader on grid.
  if (me.id !== gang.leaderID && leaderBot) {
    try {
      const leaderShip = positive(deps.space().getActorSpace(leaderBot).entity.itemID);
      const distance = state.distanceTo(leaderShip);
      if (Number.isFinite(distance) && distance > 150_000) { deps.space().warp(bot, leaderShip); return { delayMs: 8_000 }; }
    } catch (_) { /* leader docked or in warp */ }
  }
  const calls = me.id === gang.leaderID ? lead(gang, bot, attached) : null;
  const primary = calls ? calls.primary : gang.primaryID;
  if (gang.retreating) {
    // Cover a tackled gang member, then leave.
    const tackled = gang.members.some((member) => {
      const memberBot = deps.bots().getBotByCharacterID(member.id);
      try { return Number(deps.space().getSpaceState(memberBot).warpScrambleStatus) > 0; } catch (_) { return false; }
    });
    if (!tackled || Date.now() > gang.coverUntil) {
      try { deps.operations().requestThreatRetreat(positive(bot.characterID), primary, "gang retreat"); } catch (_) { /* finishing */ }
      return kit.finish(operation, "The gang left together.");
    }
  }
  if (!primary || !attached.scene.getEntityByID(primary)) return { delayMs: 4_000 };
  // Spread fire: once the primary is doomed, extra damage ships take the secondary.
  let target = primary;
  if (me.role !== "logistics" && me.role !== "tackle" && gang.secondaryID &&
      deps.step().isDoomed(attached.scene, attached.scene.getEntityByID(primary), positive(bot.characterID))) {
    target = gang.secondaryID;
  }
  deps.step().step(bot, target);
  return { delayMs: 2_000 };
}

function disbandAll(reason = "recall") {
  const all = [...gangs.values()];
  for (const gang of all) disband(gang, reason);
  return all.length;
}

function status() {
  return [...gangs.values()].map((gang) => ({ id: gang.id, corporationID: gang.corporationID, purpose: gang.purpose,
    system: gang.targetSystemID, leader: gang.leaderID, primary: gang.primaryName, primaryID: gang.primaryID, retreating: gang.retreating,
    tank: gang.tank ?? 100, losses: gang.losses, enemies: gang.enemies || [],
    members: gang.members.map((member) => `${member.role}${member.lost ? " (lost)" : ""}`) }));
}

module.exports = {
  advance,
  defend,
  disbandAll,
  form,
  gangOf: (botID) => gangs.get(memberOf.get(positive(botID))) || null,
  hunt,
  maintain,
  status,
  warTarget,
  _testing: { gangs, memberOf, choosePrimary, isEnemy, deps, reset() { gangs.clear(); memberOf.clear(); lastPatrol.clear(); nextID = 1; } },
};
