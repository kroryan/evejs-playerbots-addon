"use strict";

// With GM assistance on, a pilot whose fit runs out of CPU or powergrid gets
// the fitting implants plugged in (granted into its hangar, then installed),
// so its modules can go online. A slot already holding an implant is left as
// it is. Each pilot is helped once per shortage kind.

const IMPLANTS = {
  cpu: [
    "Zainou 'Gypsy' CPU Management EE-605", "Zainou 'Gypsy' CPU Management EE-603",
    "Zainou 'Gnome' Weapon Upgrades WU-1005", "Zainou 'Gnome' Weapon Upgrades WU-1003",
  ],
  power: [
    "Inherent Implants 'Squire' Power Grid Management EG-605", "Inherent Implants 'Squire' Power Grid Management EG-603",
    "Inherent Implants 'Squire' Energy Grid Upgrades EU-705", "Inherent Implants 'Squire' Energy Grid Upgrades EU-703",
  ],
};

const helped = new Map(); // "characterID:kind" -> at

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function gmAssist() {
  try { return require("./playerBotConfigurationRuntime").getSettings().gmAssistEnabled === true; } catch (_) { return false; }
}

function typeIDByName(name) {
  try {
    const found = require("../inventory/itemTypeRegistry").resolveItemByName(name, { exactOnly: true });
    return found && found.success ? positive(found.match.typeID) : 0;
  } catch (_) { return 0; }
}

// "cpu", "power" or null, from a dogma error.
function shortageOf(error) {
  // Dogma refuses with a UserError whose name ("NotEnoughCpu") lives in the
  // macho error response, not in the message.
  let macho = "";
  try { macho = JSON.stringify(error && error.machoErrorResponse, (key, value) => (typeof value === "bigint" ? String(value) : value)) || ""; } catch (_) { macho = ""; }
  let detail = "";
  try { detail = JSON.stringify(error && (error.args || error.payload || "")) || ""; } catch (_) { detail = ""; }
  // The space runtime decodes the user error's name the way the hold message
  // shows it ("NotEnoughCpu"); the raw response may hold it only as bytes.
  let described = "";
  try { described = String(require("./playerBotSpaceRuntime").describeError(error) || ""); } catch (_) { described = ""; }
  const text = `${error && (error.message || error.errorMsg || error.name) || ""} ${detail} ${macho} ${described}`;
  if (/NotEnoughCpu|NOT_ENOUGH_CPU/i.test(text)) return "cpu";
  if (/NotEnoughPower|NOT_ENOUGH_POWER/i.test(text)) return "power";
  return null;
}

// Returns how many implants went in.
function fitImplants(bot, kind, stationID) {
  const id = positive(bot && bot.characterID);
  const key = `${id}:${kind}`;
  if (!id || !IMPLANTS[kind] || !gmAssist() || helped.has(key) || !positive(stationID)) return 0;
  helped.set(key, Date.now());
  if (helped.size > 5_000) helped.delete(helped.keys().next().value);
  const itemStore = require("../inventory/itemStore");
  const implants = require("../dogma/implants/implantRuntime");
  const usedSlots = new Set();
  try {
    const existing = typeof implants.getInstalledImplants === "function" ? implants.getInstalledImplants(id) : [];
    for (const row of existing || []) {
      const info = row && implants.getImplantTypeInfo(positive(row.typeID));
      if (info && info.slot) usedSlots.add(info.slot);
    }
  } catch (_) {}
  let installed = 0;
  for (const name of IMPLANTS[kind]) {
    const typeID = typeIDByName(name);
    const info = typeID && implants.getImplantTypeInfo(typeID);
    if (!info || usedSlots.has(info.slot)) continue;
    // The implant's own skill needs (Cybernetics and the like).
    try {
      const needs = require("./playerBotOperationRuntime").requiredSkillsForType(typeID) || [];
      if (needs.length) require("../skills/skillState").grantCharacterSkillLevels(id, needs.map(([typeID, level]) => ({ typeID, level })));
    } catch (_) { /* install reports a missing skill */ }
    const granted = itemStore.grantItemsToCharacterLocation(id, positive(stationID), itemStore.ITEM_FLAGS.HANGAR,
      [{ itemType: typeID, quantity: 1, options: { singleton: 1 } }]);
    const item = granted && (granted.items || granted.data || [])[0];
    const itemID = positive(item && (item.itemID || item.id)) || (() => {
      const found = itemStore.listCharacterItems(id, { locationID: positive(stationID) }).find((row) => positive(row.typeID) === typeID);
      return positive(found && found.itemID);
    })();
    if (!itemID) continue;
    const result = implants.installImplantItem(id, itemID);
    if (result && result.success) { installed += 1; usedSlots.add(info.slot); }
  }
  return installed;
}

module.exports = { fitImplants, shortageOf, _testing: { helped, IMPLANTS } };
