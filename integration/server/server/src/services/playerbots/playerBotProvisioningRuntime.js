"use strict";

// One-time provisioning of the managed roster, as an operator decision: a
// starting capital grant so bots can run their trades from day one, and a
// varied skill profile per specialty and per pilot instead of identical
// sheets. Each grant is recorded per bot and never repeated. Capital ships
// and their skills are deliberately absent, except the freighters at the top
// of a trader's hauler line.

const { createTableRepository } = require("../../gameStore/tableRepository");
const log = require("../../utils/logger");

const TABLE = "playerBots";
const PROVISIONING_PATH = "/_provisioning";
// v16 also trains bot corporation founders for 300 member slots per shard.
// v17 trains trade specialists to fly their race's hauler line up to the Jump
// Freighter. The v3 random profile roll stays stable and migrations only
// raise skills.
// 21: back to what each pilot's ships and jobs need (20 granted every skill
// at V in one pass and stalled the server).
// 22: pilots still holding that full set are trimmed back to their profile
// plus what their current ship and fit need; the bloated skills table made
// every startup too slow to keep the save lease.
const SKILL_PROFILE_VERSION = 22;
const TRIM_ABOVE_SKILLS = 300;
const PROVISION_SLICE_MS = 15;
const MAX_SKILL_GRANTS_PER_PASS = 200;
const SKILL_PROFILE_ROLL_VERSION = 3;
const DEFAULT_STARTING_CAPITAL = 1_000_000_000;
const DEFAULT_OPENING_WALLET_BALANCE = 100_000;
const repo = createTableRepository("service:playerbots", { strict: true });

function readState() {
  repo.ensureTable(TABLE);
  const result = repo.read(TABLE, PROVISIONING_PATH);
  const data = result.success && result.data && typeof result.data === "object" ? result.data : {};
  return { bots: {}, ...JSON.parse(JSON.stringify(data)) };
}

function getProvisioningRecord(characterID) {
  return readState().bots[String(Math.trunc(Number(characterID) || 0))] || null;
}

// Skill typeIDs by name (static SDE values).
const SKILL = Object.freeze({
  mining: 3386, astrogeology: 3410, miningFrigate: 32918, miningBarge: 17940,
  reprocessing: 3385, reprocessingEfficiency: 3389, scorditeProcessing: 12193,
  veldsparProcessing: 12195, simpleOreProcessing: 60377, miningUpgrades: 22578,
  industry: 3380, advancedIndustry: 3388, massProduction: 3387, advancedMassProduction: 24625,
  science: 3402, supplyChainManagement: 24268,
  trade: 3443, retail: 3444, wholesale: 16596, accounting: 16622, brokerRelations: 3446,
  marketing: 16598, daytrading: 16595, procurement: 16594,
  tycoon: 18580,
  spaceshipCommand: 3327, navigation: 3449, warpDriveOperation: 3455, evasiveManeuvering: 3453,
  mechanics: 3392, hullUpgrades: 3394, shieldOperation: 3416, cpuManagement: 3426,
  powerGridManagement: 3413, targetManagement: 3429, longRangeTargeting: 3428,
  gunnery: 3300, smallHybridTurret: 3301, smallProjectileTurret: 3302,
  missileLauncherOperation: 3319, lightMissiles: 3321, drones: 3436, lightDroneOperation: 24241,
  caldariFrigate: 3330, minmatarFrigate: 3329, gallenteFrigate: 3328, amarrFrigate: 3331,
  gallenteCruiser: 3335, gallenteDestroyer: 33093, mediumDroneOperation: 12484,
  caldariDestroyer: 33092,
  empireControl: 3732, megacorpManagement: 3731,
  commandCenterUpgrades: 2505, interplanetaryConsolidation: 2495, planetology: 2406, remoteSensing: 13279,
  caldariHauler: 3342,
  infomorphPsychology: 24242,
  leadership: 3348, corporationManagement: 3363, anchoring: 11584, social: 3355, connections: 3359,
});

// [skill, minLevel, maxLevel]; each pilot rolls its own level in that band.
const COMMON = [
  [SKILL.spaceshipCommand, 2, 4], [SKILL.navigation, 1, 4], [SKILL.warpDriveOperation, 1, 3],
  [SKILL.mechanics, 1, 3], [SKILL.hullUpgrades, 1, 3], [SKILL.shieldOperation, 1, 3],
  [SKILL.cpuManagement, 2, 4], [SKILL.powerGridManagement, 2, 4], [SKILL.targetManagement, 1, 3],
  [SKILL.mining, 1, 4], [SKILL.miningFrigate, 1, 3], [SKILL.caldariFrigate, 1, 3], [SKILL.astrogeology, 0, 3],
  [SKILL.reprocessing, 1, 3], [SKILL.scorditeProcessing, 0, 2], [SKILL.veldsparProcessing, 0, 2],
  [SKILL.commandCenterUpgrades, 1, 2], [SKILL.interplanetaryConsolidation, 1, 2],
  [SKILL.caldariHauler, 1, 2],
  [SKILL.planetology, 1, 2], [SKILL.remoteSensing, 1, 2],
  [SKILL.industry, 1, 3], [SKILL.massProduction, 1, 2], [SKILL.science, 1, 2],
  [SKILL.trade, 1, 3], [SKILL.accounting, 0, 3], [SKILL.brokerRelations, 0, 3],
];
const BY_SPECIALTY = Object.freeze({
  industry: [
    [SKILL.industry, 3, 5], [SKILL.advancedIndustry, 1, 4], [SKILL.massProduction, 1, 4],
    [SKILL.advancedMassProduction, 0, 2], [SKILL.science, 1, 4], [SKILL.supplyChainManagement, 0, 3],
    [SKILL.reprocessingEfficiency, 0, 3], [SKILL.miningBarge, 0, 2],
  ],
  trade: [
    [SKILL.trade, 3, 5], [SKILL.retail, 1, 4], [SKILL.wholesale, 0, 3], [SKILL.accounting, 2, 5],
    [SKILL.brokerRelations, 2, 5], [SKILL.marketing, 0, 3], [SKILL.daytrading, 0, 3], [SKILL.procurement, 0, 3],
  ],
  planetary: [
    [SKILL.commandCenterUpgrades, 1, 4], [SKILL.interplanetaryConsolidation, 1, 4],
    [SKILL.planetology, 0, 3], [SKILL.remoteSensing, 0, 3], [SKILL.miningBarge, 0, 1],
    [SKILL.caldariHauler, 1, 3],
  ],
  security: [
    [SKILL.gunnery, 2, 4], [SKILL.smallHybridTurret, 1, 4], [SKILL.drones, 1, 4], [SKILL.lightDroneOperation, 1, 3],
    [SKILL.gallenteFrigate, 3, 4], [SKILL.gallenteDestroyer, 1, 3], [SKILL.gallenteCruiser, 1, 3],
    [SKILL.mediumDroneOperation, 1, 3], [SKILL.longRangeTargeting, 0, 3],
  ],
  piracy: [
    [SKILL.gunnery, 2, 4], [SKILL.smallProjectileTurret, 1, 4], [SKILL.missileLauncherOperation, 1, 3],
    [SKILL.lightMissiles, 0, 3], [SKILL.gallenteFrigate, 3, 4], [SKILL.gallenteDestroyer, 1, 3],
    [SKILL.gallenteCruiser, 1, 3], [SKILL.mediumDroneOperation, 1, 3], [SKILL.evasiveManeuvering, 1, 4],
  ],
  sovereignty: [
    [SKILL.empireControl, 5, 5],
    [SKILL.leadership, 1, 4], [SKILL.corporationManagement, 1, 4], [SKILL.anchoring, 1, 3],
    [SKILL.social, 1, 3], [SKILL.connections, 0, 3], [SKILL.gallenteFrigate, 1, 3], [SKILL.amarrFrigate, 1, 3],
  ],
});

function saveState(state) {
  const result = repo.write(TABLE, PROVISIONING_PATH, state);
  if (!result.success) throw new Error(result.errorMsg || "PLAYERBOT_PROVISIONING_WRITE_FAILED");
  const flush = repo.flushTableSync(TABLE);
  if (!flush || flush.success !== true) throw new Error(flush && flush.errorMsg || "PLAYERBOT_PROVISIONING_FLUSH_FAILED");
  return state;
}

function seeded(characterID, salt) {
  let state = ((Number(characterID) * 2654435761) ^ (salt * 40503)) >>> 0 || 1;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state / 4294967296;
  };
}

// Range, ammo, targeting and drone support every combat pilot trains.
const SUPPORT_SKILLS = [
  "Gunnery", "Sharpshooter", "Motion Prediction", "Rapid Firing", "Surgical Strike", "Trajectory Analysis",
  "Missile Launcher Operation", "Missile Projection", "Missile Bombardment", "Warhead Upgrades", "Rapid Launch",
  "Drones", "Drone Avionics", "Drone Interfacing", "Drone Sharpshooting", "Drone Navigation",
  "Long Range Targeting", "Signature Analysis", "Target Management", "Navigation", "Evasive Maneuvering",
  "Acceleration Control", "Capacitor Management", "Capacitor Systems Operation", "Shield Management",
  "Mechanics", "Hull Upgrades", "Repair Systems", "Electronic Warfare", "Propulsion Jamming",
];
const skillIDCache = new Map();
function skillTypeIDByName(name) {
  if (skillIDCache.has(name)) return skillIDCache.get(name);
  let typeID = 0;
  try {
    const found = require("../inventory/itemTypeRegistry").resolveItemByName(name, { exactOnly: true });
    typeID = found && found.success ? Number(found.match.typeID) || 0 : 0;
  } catch (_) { typeID = 0; }
  skillIDCache.set(name, typeID);
  return typeID;
}

// Combat skills by experience, not by the fit catalog: what a pilot knows
// on day one depends on its weapon family (fixed per pilot, the same hash the
// catalog uses) and how far its experience reaches (tier 2 fresh, 3-4
// mid-career, 5 veteran). Adding or retiring a catalog fit never changes it;
// the catalog then picks from the fits the pilot can already fly.
const HULL_CLASSES = ["Frigate", "Destroyer", "Cruiser", "Battlecruiser", "Battleship"];
const FAMILY_SKILLS = Object.freeze({
  blaster: { races: ["Gallente", "Caldari"], sizes: [["Small Hybrid Turret"], ["Medium Hybrid Turret"], ["Large Hybrid Turret"]],
    specs: ["Small Blaster Specialization", "Medium Blaster Specialization", "Large Blaster Specialization"] },
  rail: { races: ["Caldari", "Gallente"], sizes: [["Small Hybrid Turret"], ["Medium Hybrid Turret"], ["Large Hybrid Turret"]],
    specs: ["Small Railgun Specialization", "Medium Railgun Specialization", "Large Railgun Specialization"] },
  autocannon: { races: ["Minmatar"], sizes: [["Small Projectile Turret"], ["Medium Projectile Turret"], ["Large Projectile Turret"]],
    specs: ["Small Autocannon Specialization", "Medium Autocannon Specialization", "Large Autocannon Specialization"] },
  artillery: { races: ["Minmatar"], sizes: [["Small Projectile Turret"], ["Medium Projectile Turret"], ["Large Projectile Turret"]],
    specs: ["Small Artillery Specialization", "Medium Artillery Specialization", "Large Artillery Specialization"] },
  pulse: { races: ["Amarr"], sizes: [["Small Energy Turret"], ["Medium Energy Turret"], ["Large Energy Turret"]],
    specs: ["Small Pulse Laser Specialization", "Medium Pulse Laser Specialization", "Large Pulse Laser Specialization"] },
  beam: { races: ["Amarr"], sizes: [["Small Energy Turret"], ["Medium Energy Turret"], ["Large Energy Turret"]],
    specs: ["Small Beam Laser Specialization", "Medium Beam Laser Specialization", "Large Beam Laser Specialization"] },
  missile: { races: ["Caldari", "Minmatar"], sizes: [["Light Missiles", "Rockets"], ["Heavy Missiles", "Heavy Assault Missiles"], ["Cruise Missiles", "Torpedoes"]],
    specs: ["Light Missile Specialization", "Heavy Missile Specialization", "Cruise Missile Specialization"] },
  drone: { races: ["Gallente", "Amarr"], sizes: [["Light Drone Operation"], ["Medium Drone Operation"], ["Heavy Drone Operation"]],
    specs: ["Drone Interfacing", "Drone Interfacing", "Drone Interfacing"] },
});
// Fitting, tank, propulsion and logistics skills every combat pilot trains.
const FIT_SUPPORT_SKILLS = [
  "Weapon Upgrades", "Shield Upgrades", "Tactical Shield Manipulation", "Afterburner", "High Speed Maneuvering",
  "Energy Grid Upgrades", "Electronics Upgrades", "Remote Armor Repair Systems", "Shield Emission Systems",
  "Capacitor Emission Systems",
];
function experienceCombatSkills(bot, experienceTier, low, random) {
  const operations = require("./playerBotOperationRuntime");
  const catalog = require("./playerBotFitCatalogRuntime");
  const family = FAMILY_SKILLS[catalog.familyFor(bot, "security")] || FAMILY_SKILLS.drone;
  const wanted = new Map();
  const want = (name, level) => {
    const typeID = skillTypeIDByName(name);
    if (typeID && level > 0) wanted.set(typeID, Math.max(Math.min(5, level), wanted.get(typeID) || 0));
  };
  const top = Math.max(1, Math.min(5, experienceTier));
  for (const race of family.races) {
    for (let tier = 1; tier <= top; tier += 1) {
      // Each hull class below the top is trained to III or more (the next
      // class needs it); the top class is new.
      want(`${race} ${HULL_CLASSES[tier - 1]}`, tier < top ? 3 + Math.floor(random() * 2) : 1 + Math.floor(random() * 2));
    }
  }
  const topSize = top >= 5 ? 2 : top >= 3 ? 1 : 0;
  for (let size = 0; size <= topSize; size += 1) {
    const level = size < topSize ? Math.max(3, low + 1) : low;
    for (const name of family.sizes[size]) want(name, level);
    // Veterans have their weapons at V and the specialisation started.
    if (low >= 4 && size < topSize) {
      for (const name of family.sizes[size]) want(name, 5);
      want(family.specs[size], 1 + Math.floor(random() * 2));
    }
  }
  for (const name of FIT_SUPPORT_SKILLS) want(name, Math.max(1, low - 1 + Math.floor(random() * 2)));
  // Every prerequisite at the level it asks for.
  const required = new Map(wanted);
  const visit = (typeID, depth) => {
    if (depth > 6) return;
    for (const [skillTypeID, level] of operations.requiredSkillsForType(typeID)) {
      if ((required.get(skillTypeID) || 0) >= level) continue;
      required.set(skillTypeID, level);
      visit(skillTypeID, depth + 1);
    }
  };
  for (const typeID of wanted.keys()) visit(typeID, 0);
  return required;
}

// The skills (with prerequisites) every doctrine fit of the pilot's family
// needs, up to a tier. No longer used for new pilots' skills (see
// experienceCombatSkills); kept for the capital and cyno rungs below.
function doctrineSkillRequirements(bot, maxTier, options = {}) {
  const catalog = require("./playerBotFitCatalogRuntime");
  const operations = require("./playerBotOperationRuntime");
  const roles = bot.specialty === "security" ? ["security", "logistics"] : [bot.specialty];
  const required = new Map();
  const visit = (typeID, depth) => {
    if (depth > 6) return;
    for (const [skillTypeID, level] of operations.requiredSkillsForType(typeID)) {
      if ((required.get(skillTypeID) || 0) >= level) continue;
      required.set(skillTypeID, level);
      visit(skillTypeID, depth + 1);
    }
  };
  if (options.includeDoctrine === true) {
    for (const role of roles) {
      for (let tier = 1; tier <= maxTier; tier += 1) {
        const rung = catalog.doctrineRung(bot, role, tier);
        if (!rung) continue;
        for (const typeID of [rung.hullTypeID, ...rung.moduleTypeIDs, ...rung.droneTypeIDs, ...rung.fitCargoPlan.map((entry) => entry.typeID)]) visit(Number(typeID), 0);
      }
    }
  }
  // v19: some veterans fly capitals (one in 15: carrier, force auxiliary or
  // dreadnought; one in 200: a titan), and one combat pilot in 8 can light a
  // cynosural field.
  const id = Math.trunc(Number(bot.characterID) || 0);
  try {
    const capitals = require("./playerBotCapitalRuntime");
    const kinds = [];
    if (maxTier >= 5 && id % 15 === 0) kinds.push(["carrier", "fax", "dread"][Math.floor(id / 15) % 3]);
    if (maxTier >= 5 && id % 200 === 0) kinds.push("titan");
    for (const kind of kinds) {
      const rung = capitals.capitalRung(kind);
      if (rung) for (const typeID of [rung.hullTypeID, ...rung.moduleTypeIDs, ...(rung.fighterTypeIDs || [])]) visit(Number(typeID), 0);
    }
    if (id % 8 === 0) {
      const cyno = capitals.cynoRung();
      if (cyno) for (const typeID of [cyno.hullTypeID, ...cyno.moduleTypeIDs]) visit(Number(typeID), 0);
    }
  } catch (_) { /* no capital data */ }
  return required;
}

function buildSkillProfile(bot) {
  const random = seeded(bot.characterID, SKILL_PROFILE_ROLL_VERSION);
  // Some pilots are veterans, most are mid-career, a few are fresh.
  const experience = random();
  const shift = experience > 0.85 ? 1 : experience < 0.2 ? -1 : 0;
  const levels = new Map();
  for (const [typeID, minLevel, maxLevel] of [...COMMON, ...(BY_SPECIALTY[bot.specialty] || [])]) {
    const span = maxLevel - minLevel + 1;
    const level = Math.max(minLevel, Math.min(5, minLevel + Math.floor(random() * span) + shift));
    if (level > (levels.get(typeID) || 0)) levels.set(typeID, level);
  }
  // Every pilot can fly the mining ladder's first rung and fit Miner I.
  levels.set(SKILL.mining, Math.max(1, levels.get(SKILL.mining) || 0));
  levels.set(SKILL.miningFrigate, Math.max(1, levels.get(SKILL.miningFrigate) || 0));
  levels.set(SKILL.caldariFrigate, Math.max(1, levels.get(SKILL.caldariFrigate) || 0));
  levels.set(SKILL.spaceshipCommand, Math.max(1, levels.get(SKILL.spaceshipCommand) || 0));
  levels.set(SKILL.caldariHauler, Math.max(1, levels.get(SKILL.caldariHauler) || 0));
  levels.set(SKILL.caldariHauler, Math.max(5, levels.get(SKILL.caldariHauler) || 0));
  levels.set(SKILL.hullUpgrades, Math.max(4, levels.get(SKILL.hullUpgrades) || 0));
  levels.set(SKILL.industry, Math.max(1, levels.get(SKILL.industry) || 0));
  levels.set(SKILL.commandCenterUpgrades, Math.max(1, levels.get(SKILL.commandCenterUpgrades) || 0));
  levels.set(SKILL.interplanetaryConsolidation, Math.max(1, levels.get(SKILL.interplanetaryConsolidation) || 0));
  levels.set(SKILL.planetology, Math.max(1, levels.get(SKILL.planetology) || 0));
  levels.set(SKILL.remoteSensing, Math.max(1, levels.get(SKILL.remoteSensing) || 0));
  levels.set(SKILL.massProduction, Math.max(1, levels.get(SKILL.massProduction) || 0));
  levels.set(SKILL.science, Math.max(1, levels.get(SKILL.science) || 0));
  // Market orders can remain open for 90 days when buyers are absent. Give
  // every producer the game's full 305-slot market limit so sustained mining,
  // PI and manufacturing do not stall on the smaller specialty-only profiles.
  levels.set(SKILL.trade, Math.max(5, levels.get(SKILL.trade) || 0));
  levels.set(SKILL.retail, Math.max(5, levels.get(SKILL.retail) || 0));
  levels.set(SKILL.wholesale, Math.max(5, levels.get(SKILL.wholesale) || 0));
  levels.set(SKILL.tycoon, Math.max(5, levels.get(SKILL.tycoon) || 0));
  if (["security", "piracy"].includes(bot.specialty)) {
    levels.set(SKILL.gallenteFrigate, Math.max(4, levels.get(SKILL.gallenteFrigate) || 0));
    levels.set(SKILL.gallenteDestroyer, Math.max(3, levels.get(SKILL.gallenteDestroyer) || 0));
    levels.set(SKILL.gallenteCruiser, Math.max(3, levels.get(SKILL.gallenteCruiser) || 0));
    levels.set(SKILL.drones, Math.max(5, levels.get(SKILL.drones) || 0));
    levels.set(SKILL.lightDroneOperation, Math.max(3, levels.get(SKILL.lightDroneOperation) || 0));
    levels.set(SKILL.mediumDroneOperation, Math.max(3, levels.get(SKILL.mediumDroneOperation) || 0));
    // By experience, not by the ship ladder or the fit catalog: the pilot's
    // weapon family up to the tier its experience allows (fresh 2,
    // mid-career 3-4, veteran 5), fitting, tank and logistics support, the
    // capital and cyno skills a few veterans have, and the range, ammo and
    // drone support skills at levels by experience.
    try {
      const maxTier = experience > 0.85 ? 5 : experience < 0.2 ? 2 : 3 + Math.floor(random() * 2);
      const low = experience > 0.85 ? 4 : experience < 0.2 ? 2 : 3;
      for (const [typeID, level] of experienceCombatSkills(bot, maxTier, low, random)) {
        levels.set(typeID, Math.max(level, levels.get(typeID) || 0));
      }
      for (const [typeID, level] of doctrineSkillRequirements(bot, maxTier)) {
        levels.set(typeID, Math.max(level, levels.get(typeID) || 0));
      }
      for (const name of SUPPORT_SKILLS) {
        const typeID = skillTypeIDByName(name);
        if (typeID) levels.set(typeID, Math.max(Math.min(5, low + Math.floor(random() * 2)), levels.get(typeID) || 0));
      }
    } catch (_) {
      // Without static data the doctrine audit still blocks unflyable fits.
    }
  }
  if (bot.specialty === "trade") {
    try {
      for (const [typeID, requiredLevel] of require("./playerBotOperationRuntime").getTradeLadderSkillRequirements(bot)) {
        levels.set(Number(typeID), Math.max(Number(requiredLevel) || 1, levels.get(Number(typeID)) || 0));
      }
    } catch (_) {
      // The upgrade path still checks skills before buying a hull.
    }
  }
  if (bot.specialty === "sovereignty") {
    levels.set(SKILL.gallenteFrigate, Math.max(1, levels.get(SKILL.gallenteFrigate) || 0));
    levels.set(SKILL.infomorphPsychology, Math.max(2, levels.get(SKILL.infomorphPsychology) || 0));
  }
  if (bot.founder && Number(bot.corporationID) === Number(bot.specialtyCorporationID)) {
    levels.set(SKILL.corporationManagement, 5);
    levels.set(SKILL.megacorpManagement, 2);
  }
  if (bot.specialty === "planetary") levels.set(SKILL.commandCenterUpgrades, 5);
  return levels;
}

// Drops skills the pilot does not need when it holds the full set from
// profile 20. Preserves injector-trained skills when skillInjectorsEnabled is
// active on modern (v21+) profiles. Returns how many were removed.
function trimSkills(bot, skills, profile, entry = null) {
  let injectorsOn = false;
  try { injectorsOn = require("./playerBotConfigurationRuntime").getSettings().skillInjectorsEnabled === true; } catch (_) { injectorsOn = false; }
  const profileVersion = Number((entry && entry.skillProfileVersion) ?? (bot && bot.skillProfileVersion)) || 0;
  if (injectorsOn && profileVersion >= 21) return 0;
  const current = skills.getCharacterSkillMap(bot.characterID);
  const size = current ? (typeof current.size === "number" ? current.size : Object.keys(current).length) : 0;
  if (size <= TRIM_ABOVE_SKILLS || typeof skills.removeCharacterSkillTypes !== "function") return 0;
  const keep = new Set([...profile.keys()].map(Number));
  const cs = require("../character/characterState");
  const readChar = cs.peekCharacterRecord || cs.readSharedCharacterRecord || cs.getCharacterRecord;
  const record = (typeof readChar === "function" ? readChar(bot.characterID) : null) || {};
  const types = [Number(record.shipTypeID) || 0];
  try {
    for (const item of require("../fitting/liveFittingState").getFittedModuleItems(bot.characterID, Number(record.shipID) || 0) || []) types.push(Number(item.typeID) || 0);
  } catch (_) { /* docked without a fit */ }
  const operations = require("./playerBotOperationRuntime");
  const visit = (typeID, depth) => {
    if (!typeID || depth > 6) return;
    let required = [];
    try { required = operations.requiredSkillsForType(typeID) || []; } catch (_) { required = []; }
    for (const [skillTypeID] of required) {
      if (keep.has(Number(skillTypeID))) continue;
      keep.add(Number(skillTypeID));
      visit(Number(skillTypeID), depth + 1);
    }
  };
  for (const typeID of types) visit(typeID, 0);
  for (const typeID of [...keep]) visit(typeID, 0); // prerequisites of the profile
  const ids = current.keys ? [...current.keys()] : Object.keys(current);
  const drop = ids.map(Number).filter((typeID) => typeID && !keep.has(typeID));
  if (drop.length) skills.removeCharacterSkillTypes(bot.characterID, drop);
  return drop.length;
}

function applySkillProfile(bot, entry = null) {
  const skills = require("../skills/skillState");
  const profile = buildSkillProfile(bot);
  try { trimSkills(bot, skills, profile, entry); } catch (_) { /* trimmed next pass */ }
  const current = skills.getCharacterSkillMap(bot.characterID);
  const grants = [];
  for (const [typeID, level] of profile) {
    const record = current && (current.get ? current.get(typeID) : current[typeID]);
    const currentLevel = Number(record && (record.trainedSkillLevel ?? record.skillLevel)) || 0;
    if (level > currentLevel) grants.push({ typeID, level });
  }
  if (grants.length) skills.grantCharacterSkillLevels(bot.characterID, grants);
  return grants.length;
}

function corporationMemberLimitFromSkills(skillMap) {
  const level = (typeID) => {
    const record = skillMap && (skillMap.get ? skillMap.get(typeID) : skillMap[typeID]);
    const value = record && typeof record === "object"
      ? record.trainedSkillLevel ?? record.skillLevel
      : record;
    return Math.max(0, Math.min(5, Math.trunc(Number(value) || 0)));
  };
  const corporationManagement = level(SKILL.corporationManagement);
  const megacorpManagement = level(SKILL.megacorpManagement);
  const empireControl = level(SKILL.empireControl);
  return corporationManagement * 20 +
    (corporationManagement >= 5 ? megacorpManagement * 100 : 0) +
    (megacorpManagement >= 5 ? empireControl * 400 : 0);
}

function reconcileManagedCorporationMemberLimits(bots) {
  const state = require("../corporation/corporationState");
  const skills = require("../skills/skillState");
  const corporationRuntime = require("../corporation/corporationRuntimeState");
  const reconciled = new Set();
  let updated = 0;
  for (const bot of bots) {
    const corporationID = Number(bot && bot.specialtyCorporationID) || 0;
    if (!corporationID || Number(bot.corporationID) !== corporationID || reconciled.has(corporationID)) continue;
    reconciled.add(corporationID);
    const corporation = state.getCorporationRecord(corporationID);
    if (!corporation || !String(corporation.foundingOperationID || "").startsWith("evejs-playerbots:")) continue;
    const ceo = bots.find((candidate) => Number(candidate.characterID) === Number(corporation.ceoID));
    if (!ceo || Number(ceo.corporationID) !== corporationID) continue;
    const currentSkills = skills.getCharacterSkillMap(ceo.characterID);
    const leaderGrants = [
      [SKILL.corporationManagement, 5],
      [SKILL.megacorpManagement, 2],
    ].filter(([typeID, requiredLevel]) => {
      const record = currentSkills && (currentSkills.get ? currentSkills.get(typeID) : currentSkills[typeID]);
      const currentLevel = Number(record && (record.trainedSkillLevel ?? record.skillLevel)) || 0;
      return currentLevel < requiredLevel;
    }).map(([typeID, level]) => ({ typeID, level }));
    if (leaderGrants.length) skills.grantCharacterSkillLevels(ceo.characterID, leaderGrants);
    const memberLimit = corporationMemberLimitFromSkills(skills.getCharacterSkillMap(ceo.characterID));
    if (memberLimit <= Number(corporation.memberLimit || 0)) continue;
    const result = corporationRuntime.updateCorporationRecord(corporationID, { memberLimit });
    if (result && result.success) updated += 1;
    else log.warn(`[PlayerBots] Corporation member limit update failed corp=${corporationID}: ${result && result.errorMsg || "unknown error"}.`);
  }
  return updated;
}

async function grantStartingCapital(bot, amount) {
  const wallet = require("../account/walletState");
  const result = await wallet.adjustCharacterBalanceAsync(
    bot.characterID,
    amount,
    { description: "Playerbot starting capital (operator grant)" },
    { source: "playerbot-starting-capital", idempotencyKey: `playerbots.starting-capital:${bot.characterID}` },
  );
  return Boolean(result && result.success);
}

// Traders fly Freighters and Jump Freighters, which cost up to about 11B ISK.
// A trader with less than this is topped up once, as an operator grant.
const DEFAULT_TRADER_CAPITAL = 20_000_000_000;

function getConfiguredTraderCapital() {
  const configured = Number(process.env.EVEJS_PLAYER_BOTS_TRADER_CAPITAL);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_TRADER_CAPITAL;
}

async function grantTraderCapital(bot, target) {
  const wallet = require("../account/walletState");
  const balance = Number(wallet.getCharacterWallet(bot.characterID)?.balance) || 0;
  const amount = Math.round((target - balance) * 100) / 100;
  if (amount <= 0) return { granted: 0 };
  const result = await wallet.adjustCharacterBalanceAsync(
    bot.characterID,
    amount,
    // ownerID2 = the pilot: the profit ledger counts it as outside capital,
    // so it is never shared with the corporation as profit.
    { description: "Playerbot trader hauler capital (operator grant)", ownerID2: Number(bot.characterID) },
    { source: "playerbot-trader-capital", idempotencyKey: `playerbots.trader-capital:${bot.characterID}` },
  );
  return result && result.success ? { granted: amount } : null;
}

function getConfiguredCapital() {
  const configured = Number(process.env.EVEJS_PLAYER_BOTS_STARTING_CAPITAL);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_STARTING_CAPITAL;
}

async function provisionRoster(bots = []) {
  const { yieldToEventLoop } = require("./playerBotWorkBudget");
  const state = readState();
  const capital = getConfiguredCapital();
  const summary = { capitalGrants: 0, traderCapitalGrants: 0, skillProfiles: 0, skillsRaised: 0, corporationLimitsRaised: 0 };
  const traderCapital = getConfiguredTraderCapital();
  let dirty = false;
  // Yield between pilots and raise skills for at most a few hundred per pass:
  // one pass over 5,000 pilots held the server past its save lease and it
  // crashed (database locked). The rest are done on later passes.
  let sliceAt = Date.now();
  let skillGrantsThisPass = 0;
  for (const bot of bots) {
    if (Date.now() - sliceAt > PROVISION_SLICE_MS) {
      await new Promise((resolve) => setImmediate(resolve));
      sliceAt = Date.now();
    }
    const key = String(bot.characterID);
    const entry = state.bots[key] || {};
    if (capital > 0 && !entry.startingCapitalAt) {
      const wallet = require("../account/walletState");
      const openingWalletBalance = Number(wallet.getCharacterWallet(bot.characterID)?.balance);
      try {
        if (await grantStartingCapital(bot, capital)) {
          entry.startingCapital = capital;
          entry.startingWalletBalance = Number.isFinite(openingWalletBalance)
            ? openingWalletBalance
            : DEFAULT_OPENING_WALLET_BALANCE;
          entry.startingCapitalAt = new Date().toISOString();
          summary.capitalGrants += 1;
          dirty = true;
        }
      } catch (error) {
        log.warn(`[PlayerBots] Starting capital failed char=${bot.characterID}: ${error.message}`);
      }
    }
    if (!Number.isFinite(Number(entry.startingWalletBalance))) {
      // Earlier provisioning versions stored the 1B grant but not the pilot's
      // ordinary opening wallet. The character's default wallet is 100,000 ISK.
      entry.startingWalletBalance = DEFAULT_OPENING_WALLET_BALANCE;
      dirty = true;
    }
    if (bot.specialty === "trade" && traderCapital > 0 && !entry.traderCapitalAt) {
      try {
        const grant = await grantTraderCapital(bot, traderCapital);
        if (grant) {
          entry.traderCapital = grant.granted;
          entry.traderCapitalAt = new Date().toISOString();
          summary.traderCapitalGrants += grant.granted > 0 ? 1 : 0;
          dirty = true;
        }
      } catch (error) {
        log.warn(`[PlayerBots] Trader capital failed char=${bot.characterID}: ${error.message}`);
      }
    }
    if (Number(entry.skillProfileVersion) !== SKILL_PROFILE_VERSION && skillGrantsThisPass < MAX_SKILL_GRANTS_PER_PASS) {
      try {
        const raised = applySkillProfile(bot, entry);
        skillGrantsThisPass += 1;
        summary.skillsRaised += raised;
        entry.skillProfileVersion = SKILL_PROFILE_VERSION;
        summary.skillProfiles += 1;
        dirty = true;
      } catch (error) {
        log.warn(`[PlayerBots] Skill profile failed char=${bot.characterID}: ${error.message}`);
      }
    }
    state.bots[key] = entry;
    if (++provisionedCount % 16 === 0) await yieldToEventLoop();
  }
  await yieldToEventLoop();
  try {
    summary.corporationLimitsRaised = reconcileManagedCorporationMemberLimits(bots);
  } catch (error) {
    log.warn(`[PlayerBots] Corporation member limit reconciliation failed: ${error.message}`);
  }
  if (dirty) {
    saveState(state);
    log.info(`[PlayerBots] Provisioning: capital grants=${summary.capitalGrants} (${capital} ISK each), trader top-ups=${summary.traderCapitalGrants}, skill profiles=${summary.skillProfiles}, skills raised=${summary.skillsRaised}, corporation limits raised=${summary.corporationLimitsRaised}.`);
  }
  return summary;
}

module.exports = {
  DEFAULT_OPENING_WALLET_BALANCE,
  DEFAULT_STARTING_CAPITAL,
  DEFAULT_TRADER_CAPITAL,
  SKILL,
  buildSkillProfile,
  corporationMemberLimitFromSkills,
  getProvisioningRecord,
  reconcileManagedCorporationMemberLimits,
  provisionRoster,
  _testing: { trimSkills, applySkillProfile },
};
