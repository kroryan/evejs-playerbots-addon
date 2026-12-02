"use strict";

// The cost of combat, per day and per corporation: ships and ISK lost and
// destroyed, ammunition and capital fuel spent, what corporations spent on
// replacing ships and issuing doctrine ships, and how often each role and
// doctrine family survived its fights. Shown on the dashboard's War economy
// page. Losses of doctrine and capital ships are replaced by the corporation
// (within its 20% reserve); pilots pay for their own work ships.

const ROW = "/_playerBotWarEconomy";
const KEEP_DAYS = 14;
const SAVE_EVERY_MS = 60_000;
const RESERVE = 0.2;

let data = null; // { days: { "YYYY-MM-DD": { corps: { corpID: bucket }, total: bucket } } }
let lastSaveAt = 0;

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function repo() {
  return require("../../gameStore/tableRepository").createTableRepository("service:playerbots", { strict: true });
}

function load() {
  if (data) return data;
  data = { days: {} };
  try {
    const store = repo();
    store.ensureTable("playerBots");
    const result = store.read("playerBots", ROW);
    if (result.success && result.data && result.data.days) data = result.data;
  } catch (_) { /* fresh */ }
  return data;
}

function saveSoon(force = false) {
  if (!force && Date.now() - lastSaveAt < SAVE_EVERY_MS) return;
  lastSaveAt = Date.now();
  const days = Object.keys(data.days).sort();
  while (days.length > KEEP_DAYS) delete data.days[days.shift()];
  try { repo().write("playerBots", ROW, data); } catch (_) { /* in memory */ }
}

function blank() {
  return { shipsLost: 0, iskLost: 0, kills: 0, iskDestroyed: 0, ammoUnits: 0, ammoIsk: 0, fuelUnits: 0, fuelIsk: 0,
    replacementIsk: 0, issuedIsk: 0, fights: {} };
}

function bucket(corporationID) {
  const day = new Date().toISOString().slice(0, 10);
  const all = load();
  all.days[day] ||= { corps: {}, total: blank() };
  const entry = all.days[day];
  const key = String(positive(corporationID) || 0);
  entry.corps[key] ||= blank();
  return [entry.corps[key], entry.total];
}

function add(corporationID, field, amount) {
  for (const row of bucket(corporationID)) row[field] = (Number(row[field]) || 0) + (Number(amount) || 0);
  saveSoon();
}

function price(typeID) {
  try { return Number(require("./playerBotGmOutfitRuntime").priceOf(positive(typeID))) || 0; } catch (_) { return 0; }
}

function corpOf(characterID) {
  const cs = require("../character/characterState");
  const fn = cs.peekCharacterRecord || cs.readSharedCharacterRecord || cs.getCharacterRecord;
  return positive(((typeof fn === "function" ? fn(positive(characterID)) : null) || {}).corporationID);
}

// A bot lost a ship: count it, and the corporation replaces doctrine and
// capital ships (within its reserve).
// `totalValue`: the killmail's whole loss (hull, fit, cargo) when known; the
// corporation still replaces the hull only.
function recordLoss(victimCharacterID, shipTypeID, killerCharacterID, totalValue = 0, refundCap = null) {
  const corporationID = corpOf(victimCharacterID);
  const value = price(shipTypeID);
  const lost = Math.max(value, Number(totalValue) || 0);
  add(corporationID, "shipsLost", 1);
  add(corporationID, "iskLost", lost);
  const killerCorp = corpOf(killerCharacterID);
  if (killerCorp) { add(killerCorp, "kills", 1); add(killerCorp, "iskDestroyed", lost); }
  replaceLoss(victimCharacterID, corporationID, shipTypeID, value, refundCap);
}

function recordKill(killerCharacterID, shipTypeID) {
  const corporationID = corpOf(killerCharacterID);
  add(corporationID, "kills", 1);
  add(corporationID, "iskDestroyed", price(shipTypeID));
}

// `refundCap`: what a simulated loss actually charged the pilot (never
// refund more than it paid); null for a real loss.
function replaceLoss(victimCharacterID, corporationID, shipTypeID, value, refundCap = null) {
  if (!corporationID || !(value > 0)) return 0;
  let doctrine = false;
  try {
    const entry = require("./playerBotFitCatalogRuntime").assignment({ characterID: victimCharacterID }, positive(shipTypeID));
    doctrine = Boolean(entry && entry.doctrine && positive(entry.hullTypeID) === positive(shipTypeID));
  } catch (_) { doctrine = false; }
  let capital = false;
  try { capital = require("./playerBotCapitalRuntime").isCapitalType(shipTypeID); } catch (_) { capital = false; }
  if (!doctrine && !capital) return 0; // work ships: the pilot pays
  const corp = require("../corporation/corpWalletState");
  const balance = Number(corp.getCorporationWalletBalance(corporationID, 1000)) || 0;
  let amount = Math.min(Math.ceil(value * 1.05), Math.floor(balance * (1 - RESERVE)));
  if (refundCap !== null && refundCap !== undefined) amount = Math.min(amount, Math.max(0, Math.floor(Number(refundCap) || 0)));
  if (!(amount > 0)) return 0;
  const walletState = require("../account/walletState");
  if (typeof corp.adjustCorporationWalletDivisionBalanceAsync === "function" && typeof walletState.adjustCharacterBalanceAsync === "function") {
    void (async () => {
      const keyBase = `playerbots.srp:${corporationID}:${positive(victimCharacterID)}:${Date.now()}`;
      const taken = await corp.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, -amount, { description: "Ship loss replaced" }, { source: "playerbot-srp", idempotencyKey: `${keyBase}:debit` });
      if (!taken || taken.success === false) return;
      const credited = await walletState.adjustCharacterBalanceAsync(positive(victimCharacterID), amount, { description: "Corporation replaced a lost ship" }, { source: "playerbot-srp", idempotencyKey: `${keyBase}:credit` });
      if (!credited || credited.success === false) {
        await corp.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, amount, { description: "Ship loss replacement refunded" }, { source: "playerbot-srp", idempotencyKey: `${keyBase}:refund` }).catch(() => {});
        return;
      }
      add(corporationID, "replacementIsk", amount);
    })().catch(() => {});
    return amount;
  }
  try {
    const taken = corp.adjustCorporationWalletDivisionBalance(corporationID, 1000, -amount, { description: "Ship loss replaced" });
    if (!taken || taken.success === false) return 0;
    const credited = walletState.adjustCharacterBalance(positive(victimCharacterID), amount, { description: "Corporation replaced a lost ship" });
    if (credited && credited.success === false) {
      try { corp.adjustCorporationWalletDivisionBalance(corporationID, 1000, amount, { description: "Ship loss replacement refunded" }); } catch (_) {}
      return 0;
    }
    add(corporationID, "replacementIsk", amount);
    return amount;
  } catch (_) { return 0; }
}

function recordAmmo(characterID, chargeTypeID, units) {
  const corporationID = corpOf(characterID);
  add(corporationID, "ammoUnits", units);
  add(corporationID, "ammoIsk", price(chargeTypeID) * units);
}

function recordFuel(characterID, fuelTypeID, units) {
  const corporationID = corpOf(characterID);
  add(corporationID, "fuelUnits", units);
  add(corporationID, "fuelIsk", price(fuelTypeID) * units);
}

function recordIssue(corporationID, amount) {
  add(corporationID, "issuedIsk", amount);
}

// One pilot's fight: role (from the fit) and doctrine family, survived or not.
function recordFight(characterID, role, family, survived) {
  for (const row of bucket(corpOf(characterID))) {
    const key = `${role || "unknown"}/${family || "-"}`;
    row.fights[key] ||= { fights: 0, survived: 0 };
    row.fights[key].fights += 1;
    if (survived) row.fights[key].survived += 1;
  }
  saveSoon();
}

function overview() {
  const all = load();
  const days = Object.keys(all.days).sort().reverse();
  const corpName = (id) => {
    try { return String((require("../corporation/corporationState").getCorporationRecord(positive(id)) || {}).corporationName || id); } catch (_) { return String(id); }
  };
  const today = all.days[days[0]] || { corps: {}, total: blank() };
  const topCorps = Object.entries(today.corps).filter(([id]) => id !== "0")
    .sort((a, b) => (b[1].iskLost + b[1].iskDestroyed) - (a[1].iskLost + a[1].iskDestroyed)).slice(0, 25)
    .map(([id, row]) => ({ corporationID: positive(id), name: corpName(id), ...row }));
  return { days: days.map((day) => ({ day, ...all.days[day].total })), today: today.total, corporations: topCorps };
}

module.exports = { overview, recordAmmo, recordFight, recordFuel, recordIssue, recordKill, recordLoss, replaceLoss,
  _testing: { load, reset() { data = { days: {} }; }, blank } };
