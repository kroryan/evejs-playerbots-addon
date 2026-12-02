"use strict";

// GM outfitting: simulated pilots start in the ship their job needs.
//
// A pilot no real player can see (outside the live range around players,
// playerBotFidelityRuntime) does not have to earn its way up from a
// frigate. When it is docked and not flying the ship picked for it, it gets,
// GM-style:
//   - the skills the hull, modules and drones need (with prerequisites),
//   - the hull and every part in its hangar where it is docked,
// and pays the parts' Jita value in ISK, from its own wallet first and its
// corporation's for the rest. The normal upgrade then boards and fits the
// ship. Near players none of this happens: pilots there buy and fly like
// anyone else.
//
// Which ship: security and piracy pilots start well up their ladder (most on
// the top two rungs) to defend home systems; miners spread across barges and
// exhumers, and about one in twelve takes an Orca or Rorqual and leads the
// mining fleets; traders get their race's hauler line. Each pilot is
// outfitted at most once every 6 hours.
//
// EVEJS_PLAYER_BOTS_GM_OUTFIT=0 turns it off.

const RETRY_MS = 6 * 60 * 60_000;
const tried = new Map(); // characterID -> ms

const lazy = (path) => { let cached; return () => (cached ||= require(path)); };
const deps = {
  operations: lazy("./playerBotOperationRuntime"),
  fidelity: lazy("./playerBotFidelityRuntime"),
  characters: lazy("../character/characterState"),
  skills: lazy("../skills/skillState"),
  itemStore: lazy("../inventory/itemStore"),
  economy: lazy("./playerBotEconomyRuntime"),
  wallet: lazy("../account/walletState"),
  registry: lazy("../inventory/itemTypeRegistry"),
  catalog: lazy("./playerBotFitCatalogRuntime"),
};

const CATALOG_CAPS = { security: 1_500_000_000, piracy: 600_000_000, mining: 600_000_000, "mining-command": 2_000_000_000, trade: 400_000_000 };

// The dashboard's "GM assistance" switch (off by default).
function gmAssist() {
  try { return require("./playerBotConfigurationRuntime").getSettings().gmAssistEnabled === true; } catch (_) { return false; }
}

function enabled() {
  return gmAssist() && String(process.env.EVEJS_PLAYER_BOTS_GM_OUTFIT || "1").trim() !== "0";
}

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function readCharacter(characterID) {
  const chars = deps.characters();
  const fn = chars.peekCharacterRecord || chars.readSharedCharacterRecord || chars.getCharacterRecord;
  return (typeof fn === "function" ? fn(positive(characterID)) : null) || {};
}

function hash(value) {
  let h = 2166136261;
  for (const char of String(value)) {
    h ^= char.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function roleFor(bot) {
  if (["security", "piracy", "sovereignty"].includes(bot.specialty)) return bot.specialty;
  if (bot.specialty === "trade") return "trade";
  // Everyone else mines when there is nothing better: a twelfth command fleets.
  return hash(`${bot.characterID}:command`) % 12 === 0 ? "mining-command" : "mining";
}

// The rung this pilot should fly for its role.
function targetRung(bot, role) {
  const ladder = deps.operations().roleLadder(role, bot) || [];
  if (!ladder.length) return null;
  const roll = hash(`${bot.characterID}:rung`) % 100;
  let index;
  if (role === "security" || role === "piracy") {
    // Tough ships for home defence: half on the top rung, most of the rest next.
    index = roll < 50 ? ladder.length - 1 : roll < 85 ? ladder.length - 2 : ladder.length - 3;
  } else if (role === "mining") {
    // Barges and exhumers, never the starter Venture.
    index = 1 + (roll % Math.max(1, ladder.length - 1));
  } else if (role === "mining-command") {
    index = roll < 75 ? 0 : ladder.length - 1;
  } else {
    // Haulers and the rest: the middle of the line.
    index = Math.floor(ladder.length / 2);
  }
  return ladder[Math.max(0, Math.min(ladder.length - 1, index))] || null;
}

// Every skill (and prerequisite) the hull and its parts need.
function skillsFor(rung) {
  const required = new Map();
  const visit = (typeID, depth) => {
    if (depth > 6) return;
    for (const [skillTypeID, level] of deps.operations().requiredSkillsForType(typeID)) {
      if ((required.get(skillTypeID) || 0) >= level) continue;
      required.set(skillTypeID, Math.max(required.get(skillTypeID) || 0, level));
      visit(skillTypeID, depth + 1);
    }
  };
  for (const typeID of [rung.hullTypeID, ...(rung.moduleTypeIDs || []), ...(rung.droneTypeIDs || []),
    ...(rung.fighterTypeIDs || []), ...(rung.fitCargoPlan || []).map((entry) => entry.typeID)]) visit(Number(typeID), 0);
  return [...required].map(([typeID, level]) => ({ typeID, level }));
}

function partCounts(rung) {
  const counts = new Map();
  for (const typeID of [...(rung.moduleTypeIDs || []), ...(rung.droneTypeIDs || []), ...(rung.fighterTypeIDs || []), ...(rung.cargoTypeIDs || [])]) {
    counts.set(Number(typeID), (counts.get(Number(typeID)) || 0) + 1);
  }
  for (const entry of rung.fitCargoPlan || []) {
    const typeID = Number(entry.typeID);
    counts.set(typeID, (counts.get(typeID) || 0) + Math.max(0, Math.trunc(Number(entry.quantity) || 0)));
  }
  return counts;
}

function priceOf(typeID) {
  let price = 0;
  try { price = Number(deps.economy().getJitaReferencePrice(typeID)) || 0; } catch (_) { price = 0; }
  if (!(price > 0)) price = Number((deps.registry().resolveItemByTypeID(Number(typeID)) || {}).basePrice) || 0;
  return price;
}

function costOf(rung) {
  let total = priceOf(rung.hullTypeID);
  for (const [typeID, count] of partCounts(rung)) total += priceOf(typeID) * count;
  return Math.round(total * 100) / 100;
}

// Should this pilot be outfitted now? Returns { role, rung } or null.
function plan(bot) {
  if (!enabled() || !bot) return null;
  const id = positive(bot.characterID);
  if (Date.now() - Number(tried.get(id) || 0) < RETRY_MS) return null;
  const character = readCharacter(id);
  const stationID = positive(character.stationID || character.structureID);
  if (!stationID) return null;
  // Near players pilots are "real": no GM help.
  if (!deps.fidelity().shouldSimulate(positive(character.solarSystemID), { characterID: id })) return null;
  const role = roleFor(bot);
  // Fighters fly real fits from the community catalog (guns, missiles or
  // drones, with their charges); the ladder is the fallback.
  if (CATALOG_CAPS[role]) {
    let fit = null;
    try {
      const current = deps.catalog().ladderRungFor(bot, role, character.shipTypeID);
      if (current) {
        // Already in one: restock what is missing straight into the hangar
        // (faction and officer parts are often not on the market).
        if (deps.operations().hasRoleShipFit(bot, role, { allowPartialDrones: true })) return null;
        // Nothing in the hangar to add (the gap is elsewhere): other work.
        if (!missingParts(bot, current, stationID).size) return null;
        return { role, rung: current, stationID, catalog: true, restock: true };
      }
      // Killmail fits can carry faction and officer modules: keep the bill sane.
      const accept = (rung) => Boolean(rung) && costOf(rung) <= CATALOG_CAPS[role];
      if (role === "security" || role === "piracy") {
        // The doctrine: tier 5 for half, 4 for a third, 3 for the rest.
        const roll = hash(`${bot.characterID}:rung`) % 100;
        for (const tier of roll < 50 ? [5, 4, 3] : roll < 85 ? [4, 3] : [3, 2]) {
          const rung = deps.catalog().doctrineRung(bot, role, tier);
          if (accept(rung)) { fit = rung; break; }
        }
      }
      if (!fit) fit = deps.catalog().pick(bot, role, { accept });
    } catch (_) { fit = null; }
    if (fit && positive(character.shipTypeID) !== positive(fit.hullTypeID)) return { role, rung: fit, stationID, catalog: true };
  }
  const rung = targetRung(bot, role);
  if (!rung || positive(character.shipTypeID) === positive(rung.hullTypeID)) return null;
  // Already flying something as good on the same ladder: leave it.
  const ladder = deps.operations().roleLadder(role, bot) || [];
  const currentIndex = ladder.findIndex((entry) => positive(entry.hullTypeID) === positive(character.shipTypeID));
  if (currentIndex >= ladder.indexOf(rung)) return null;
  return { role, rung, stationID };
}

async function charge(bot, amount, reason) {
  if (!(amount > 0)) return 0;
  const id = positive(bot.characterID);
  const balance = Number(deps.wallet().getCharacterWallet(id)?.balance) || 0;
  const personal = Math.min(balance, amount);
  let paid = 0;
  if (personal >= 1) {
    const result = await deps.wallet().adjustCharacterBalanceAsync(id, -personal, { description: reason.slice(0, 100) },
      { source: "playerbot-gm-outfit", idempotencyKey: `playerbots.gm-outfit:${id}:${Date.now()}` });
    if (result && result.success !== false) paid += personal;
  }
  const rest = Math.round((amount - paid) * 100) / 100;
  if (rest >= 1) {
    try {
      const corpWallet = require("../corporation/corpWalletState");
      const corporationID = positive(bot.corporationID);
      const available = Number(corpWallet.getCorporationWalletBalance(corporationID, 1000)) || 0;
      const take = Math.min(available, rest);
      if (take >= 1) {
        const debit = typeof corpWallet.adjustCorporationWalletDivisionBalanceAsync === "function"
          ? await corpWallet.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, -take, { description: reason.slice(0, 100) }, { source: "playerbot-gm-outfit", idempotencyKey: `playerbots.gm-outfit-corp:${corporationID}:${id}:${Date.now()}` })
          : typeof corpWallet.adjustCorporationWalletDivisionBalance === "function"
            ? corpWallet.adjustCorporationWalletDivisionBalance(corporationID, 1000, -take, { description: reason.slice(0, 100) })
            : null;
        if (debit && debit.success !== false) paid += take;
      }
    } catch (_) { /* the corp could not pay the rest; the ship still comes */ }
  }
  return Math.round(paid * 100) / 100;
}

// What a catalog fit lacks across the ship, its bays, cargo and the hangar.
function missingParts(bot, rung, stationID) {
  const store = deps.itemStore();
  const character = readCharacter(bot.characterID);
  const have = new Map();
  const count = (items) => {
    for (const item of items || []) {
      const units = Math.max(1, Number(item.stacksize ?? item.quantity) || 1);
      have.set(Number(item.typeID), (have.get(Number(item.typeID)) || 0) + units);
    }
  };
  try { count(store.listCharacterItems(positive(bot.characterID), { locationID: positive(character.shipID) })); } catch (_) { /* none */ }
  try { count(store.listCharacterItems(positive(bot.characterID), { locationID: positive(stationID), flagID: store.ITEM_FLAGS.HANGAR })); } catch (_) { /* none */ }
  const missing = new Map();
  for (const [typeID, needed] of partCounts(rung)) {
    const short = needed - (have.get(typeID) || 0);
    if (short > 0) missing.set(typeID, short);
  }
  return missing;
}

// Grant skills and the fitted kit, charge for it and start the boarding.
async function outfit(bot, planned) {
  const { role, rung, stationID } = planned;
  const id = positive(bot.characterID);
  tried.set(id, Date.now());
  const skills = skillsFor(rung);
  if (skills.length) deps.skills().grantCharacterSkillLevels(id, skills);
  const itemStore = deps.itemStore();
  const parts = planned.restock ? missingParts(bot, rung, stationID) : partCounts(rung);
  const grants = [...(planned.restock ? [] : [{ itemType: Number(rung.hullTypeID), quantity: 1, options: { singleton: 1 } }]),
    ...[...parts].map(([typeID, quantity]) => ({ itemType: typeID, quantity }))];
  if (!grants.length) return { success: false, message: "Nothing to restock." };
  const result = itemStore.grantItemsToCharacterLocation(id, stationID, itemStore.ITEM_FLAGS.HANGAR, grants);
  if (!result || result.success === false) {
    return { success: false, message: `GM outfitting could not place a ${rung.name} (${result && result.errorMsg || "grant refused"}).` };
  }
  const cost = planned.restock ? [...parts].reduce((total, [typeID, quantity]) => total + priceOf(typeID) * quantity, 0) : costOf(rung);
  const paid = await charge(bot, cost, `GM outfitting: ${rung.name}`);
  const started = deps.operations().startSeededShipUpgrade(bot.characterName, role === "mining-command" ? "mining-command" : role, rung, stationID,
    { replenishOnly: planned.restock === true });
  if (!started || !started.success) return started || { success: false, message: "The upgrade could not start." };
  if (planned.catalog) {
    try { deps.catalog().remember(bot, role, rung); } catch (_) { /* next plan retries */ }
  }
  return { success: true, operation: started.operation,
    message: `GM outfitting: ${rung.name} with ${skills.length} skill(s) at ${stationID}; charged ${paid.toLocaleString("en-US")} of ${cost.toLocaleString("en-US")} ISK.` };
}

module.exports = {
  costOf,
  priceOf,
  enabled,
  gmAssist,
  outfit,
  plan,
  _testing: { costOf, roleFor, skillsFor, targetRung, tried, deps },
};
