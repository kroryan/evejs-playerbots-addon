"use strict";

// Read-only market board for the dashboard: open buy and sell orders, wallet
// trades and one commodity's depth. Nothing here places, modifies or prices
// an order, and nothing is saved.
//
// Coverage is deliberately narrow and stated on every answer: the orders are
// the standing orders of the bot pilots and their corporations, and the
// trades are the market transactions recorded in those pilots' wallets and
// in their corporations' wallets. Trades are the game's wallet entries for
// completed fills only; a listing is never counted as a sale, and price or
// volume figures come from those entries alone.
//
// Both wallets of a bot-to-bot fill record the same fill (once as the buyer,
// once as the seller, each with its own transaction ID), so copies are
// paired one-to-one: a buy copy consumes at most one sell copy and vice
// versa. Identical fills that really happened twice stay two trades, a
// partially filled order stays one order showing what remains, and each
// partial fill in a wallet is its own trade.
//
// Snapshots are built only when the dashboard asks, and each is reused for a
// while (orders 30 s, trades 60 s), so polling the page cannot turn this
// into a refresh scan of every bot wallet. The overview and the commodity
// browser read those same snapshots, and the marketable-item list is a
// static SDE index built once from the local item registry, so searching
// or paging the browser never rescans a wallet either.

const ORDERS_CACHE_MS = 30_000;
const TRADES_CACHE_MS = 60_000;
// Wallet history shown is the last seven days. The window is reported back
// with every answer, together with the first and last trade actually seen,
// so the page never claims a longer history than it read.
const HISTORY_MS = 7 * 24 * 60 * 60 * 1_000;
// The buyer's and seller's journal entries for one fill are written by
// sequential steps of the same fill, so their dates can differ a little.
// Counterparts further apart than this are two different fills.
const COUNTERPART_WINDOW_MS = 15_000;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 30;
const MAX_DEPTH_LEVELS = 10;
const MAX_FACETS = 200;
const DEFAULT_OVERVIEW_ROWS = 10;
const HISTORY_WINDOW_DAYS = Math.round(HISTORY_MS / (24 * 60 * 60 * 1_000));
const DAY_MS = 24 * 60 * 60 * 1_000;
// SDE category names for the browser's category filter, as the Industry
// catalog labels them. A category outside this map is shown by number.
const CATEGORY_NAMES = Object.freeze({
  2: "Containers", 3: "Stations", 4: "Materials", 5: "Accessories", 6: "Ships",
  7: "Modules", 8: "Charges", 9: "Blueprints", 17: "Commodities and components",
  18: "Drones", 20: "Implants", 22: "Deployables", 23: "Starbase", 24: "Reactions",
  25: "Asteroids", 30: "Apparel", 32: "Subsystems", 34: "Ancient relics",
  35: "Decryptors", 39: "Infrastructure upgrades", 40: "Sovereignty structures",
  41: "Planetary industry", 43: "Planetary commodities", 46: "Orbitals",
  63: "Special edition", 65: "Structures", 66: "Structure modules", 87: "Fighters",
  91: "SKINs",
});

function lazy(path) {
  let value = null;
  return () => value || (value = require(path));
}

const deps = {
  playerBots: lazy("./playerBotRuntime"),
  characters: lazy("../character/characterState"),
  corporations: lazy("../corporation/corporationState"),
  world: lazy("../../space/worldData"),
  structures: lazy("../structure/structureState"),
  registry: lazy("../inventory/itemTypeRegistry"),
  economy: lazy("./playerBotEconomyRuntime"),
  wallet: lazy("../account/walletState"),
  corpWallet: lazy("../corporation/corpWalletState"),
  escrow: lazy("../market/marketEscrowState"),
  now: () => Date.now(),
};

function safe(fn, fallback = null) {
  try { return fn(); } catch (_) { return fallback; }
}

function positive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

function text(value, max = 80) {
  return String(value ?? "").trim().slice(0, max);
}

// Wallet entries carry Windows filetime (100-ns ticks since 1601) as a
// string; tolerate the ISO strings and millisecond numbers other callers
// produce so one odd entry does not drop a whole wallet.
function toUnixMs(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "string" && /[Tt /\-]/.test(value) && !/^\d+$/.test(value.trim())) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  try {
    const ticks = BigInt(typeof value === "number" ? Math.trunc(value) : String(value).trim());
    if (ticks > 116444736000000000n) return Number((ticks - 116444736000000000n) / 10000n);
    const number = Number(ticks);
    return number > 0 ? number : 0;
  } catch (_) {
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : 0;
  }
}

function iso(ms) {
  return ms > 0 ? new Date(ms).toISOString() : "";
}

function timeText(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return iso(value > 1e12 ? value : value * 1_000);
  }
  const ms = toUnixMs(value);
  return ms ? iso(ms) : String(value || "");
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

// --------------------------------------------------------------------- names
// Names are resolved once per snapshot build and cached there, never across
// builds: pilots join and leave corporations between refreshes.

function makeNames(bots, corporationIDs) {
  const parties = new Map();
  const stations = new Map();
  const items = new Map();
  const corporations = new Map();

  function corporation(id) {
    const corporationID = positive(id);
    if (!corporationID) return { id: 0, name: "", ticker: "" };
    if (!corporations.has(corporationID)) {
      const record = safe(() => deps.corporations().getCorporationRecord(corporationID), null) || {};
      corporations.set(corporationID, {
        id: corporationID,
        name: String(record.corporationName || record.name || `Corporation ${corporationID}`),
        ticker: String(record.tickerName || ""),
      });
    }
    return corporations.get(corporationID);
  }

  function pilot(id) {
    const pilotID = positive(id);
    if (!pilotID) return { id: 0, name: "", corporationID: 0 };
    const bot = bots.get(pilotID);
    const record = safe(() => {
      const characters = deps.characters();
      return typeof characters.peekCharacterRecord === "function"
        ? characters.peekCharacterRecord(pilotID)
        : typeof characters.getCharacterRecord === "function"
          ? characters.getCharacterRecord(pilotID)
          : null;
    }, null) || {};
    return {
      id: pilotID,
      name: String(bot?.characterName || record.characterName || record.name || `Pilot ${pilotID}`),
      corporationID: positive(record.corporationID || bot?.corporationID || bot?.specialtyCorporationID),
      ticker: String(record.corporationTicker || bot?.corporationTicker || ""),
    };
  }

  // One side of an order or trade. kind is "pilot" for a personal wallet and
  // "corporation" for a corporation wallet; pilotID names the pilot who
  // acted for a corporation wallet when the record says who that was.
  function party(walletID, pilotID, kindHint) {
    const wallet = positive(walletID);
    const acting = positive(pilotID);
    const key = `${kindHint || ""}:${wallet}:${acting}`;
    if (parties.has(key)) return parties.get(key);
    let kind = kindHint;
    if (!kind) {
      if (corporationIDs.has(wallet) && !bots.has(wallet)) kind = "corporation";
      else if (bots.has(wallet)) kind = "pilot";
      else if (acting && acting !== wallet) kind = "corporation";
      else {
        const corp = safe(() => deps.corporations().getCorporationRecord(wallet), null);
        const knownPilot = acting === wallet
          ? safe(() => deps.characters().peekCharacterRecord?.(wallet), null)
          : null;
        kind = corp && (corp.corporationName || corp.name) && !knownPilot ? "corporation" : "pilot";
      }
    }
    let row;
    if (kind === "corporation") {
      const corp = corporation(wallet);
      const who = acting && acting !== wallet ? pilot(acting) : null;
      row = {
        kind,
        id: wallet,
        name: corp.name,
        bot: corporationIDs.has(wallet),
        corporationID: wallet,
        corporationName: corp.name,
        corporationTicker: corp.ticker,
        pilotID: who ? who.id : 0,
        pilotName: who ? who.name : "",
      };
    } else {
      const who = pilot(wallet);
      const corp = corporation(who.corporationID);
      row = {
        kind: "pilot",
        id: who.id,
        name: who.name,
        bot: bots.has(who.id),
        corporationID: who.corporationID,
        corporationName: who.corporationID ? corp.name : "",
        corporationTicker: who.ticker || (who.corporationID ? corp.ticker : ""),
        pilotID: who.id,
        pilotName: who.name,
      };
    }
    parties.set(key, row);
    return row;
  }

  function station(id) {
    const stationID = positive(id);
    if (!stationID) return "";
    if (!stations.has(stationID)) {
      let name = "";
      const place = safe(() => deps.world().getStationByID(stationID), null);
      name = place && String(place.stationName || place.itemName || place.name || "");
      if (!name) {
        const structure = safe(() => deps.structures().getStructureByID(stationID, { refresh: false }), null)
          || safe(() => deps.world().getStructureByID(stationID), null);
        name = structure && String(structure.itemName || structure.name || structure.structureName || "");
      }
      stations.set(stationID, name || `Station ${stationID}`);
    }
    return stations.get(stationID);
  }

  function item(id) {
    const typeID = positive(id);
    if (!typeID) return "";
    if (!items.has(typeID)) {
      const type = safe(() => deps.registry().resolveItemByTypeID(typeID), null) || {};
      items.set(typeID, String(type.name || type.typeName || `Type ${typeID}`));
    }
    return items.get(typeID);
  }

  return { party, station, item };
}

// -------------------------------------------------------------------- orders

function buildOrders(bots, corporationIDs, names) {
  const owners = [];
  for (const characterID of bots.keys()) owners.push({ id: characterID, corporation: false });
  for (const corporationID of corporationIDs) {
    if (!bots.has(corporationID)) owners.push({ id: corporationID, corporation: true });
  }
  const seen = new Set();
  const rows = [];
  for (const owner of owners) {
    const listed = safe(() => deps.economy().listOpenOrdersForOwnerDetailed(owner.id), []) || [];
    for (const order of listed) {
      const orderID = String((order && (order.order_id ?? order.orderID)) ?? "");
      if (!orderID || seen.has(orderID)) continue;
      seen.add(orderID);
      const remaining = positive(order.vol_remaining ?? order.quantity);
      const entered = positive(order.vol_entered) || remaining;
      const price = Number(order.price) || 0;
      const typeID = positive(order.type_id ?? order.typeID);
      if (remaining <= 0 || price <= 0 || !typeID) continue;
      let pilotID = 0;
      if (owner.corporation) {
        // A corporation order names the pilot who placed it only in its
        // escrow record, and only while that record is kept.
        const escrow = safe(() => deps.escrow().getEscrowRecord(orderID), null);
        if (escrow && positive(escrow.walletOwnerId) && positive(escrow.walletOwnerId) !== owner.id) continue;
        pilotID = positive(escrow?.ownerId ?? escrow?.ownerID ?? escrow?.issuedByID);
      }
      const stationID = positive(order.station_id ?? order.stationID);
      rows.push({
        side: Number(order.bid) === 1 || order.bid === true ? "buy" : "sell",
        time: timeText(order.issued_at ?? order.issuedAt ?? order.updated_at ?? ""),
        orderID,
        typeID,
        item: names.item(typeID),
        stationID,
        station: names.station(stationID),
        owner: names.party(owner.id, owner.corporation ? pilotID : owner.id, owner.corporation ? "corporation" : "pilot"),
        quantity: remaining,
        enteredQuantity: entered,
        filledQuantity: Math.max(0, entered - remaining),
        price,
      });
    }
  }
  return rows;
}

// -------------------------------------------------------------------- trades

function corporationWalletID(accountID) {
  const number = Math.trunc(Number(accountID) || 0);
  return number > 0 ? Math.floor(number / 16) : 0;
}

// One wallet's copy of a fill. buyerID/sellerID in a personal entry are the
// wallet owners; in a corporation entry they are the pilots who acted, and
// the wallets are in the account IDs (owner * 16 + division, with the
// seller's account nudged by 8 when both sides share one division).
function normalizeCopy(entry, walletOwnerID, corporate, cutoff) {
  const at = toUnixMs(entry && entry.transactionDate);
  const quantity = Math.trunc(Number(entry && entry.quantity) || 0);
  const price = Number(entry && entry.price) || 0;
  const typeID = positive(entry && entry.typeID);
  if (!at || at < cutoff || quantity <= 0 || !(price > 0) || !typeID) return null;
  const buyerID = positive(entry.buyerID);
  const sellerID = positive(entry.sellerID);
  let buyerWallet; let sellerWallet; let buyerPilot; let sellerPilot; let buy;
  if (corporate) {
    buyerWallet = corporationWalletID(entry.buyerAccountID) || buyerID;
    sellerWallet = corporationWalletID(entry.sellerAccountID) || sellerID;
    buyerPilot = buyerID;
    sellerPilot = sellerID;
    const accountID = Math.trunc(Number(entry.accountID) || 0);
    buy = accountID && accountID === Math.trunc(Number(entry.buyerAccountID) || 0)
      ? true
      : accountID && accountID === Math.trunc(Number(entry.sellerAccountID) || 0)
        ? false
        : walletOwnerID === buyerWallet && walletOwnerID !== sellerWallet;
  } else {
    buyerWallet = buyerID;
    sellerWallet = sellerID;
    buyerPilot = buyerWallet;
    sellerPilot = sellerWallet;
    buy = walletOwnerID === buyerWallet && walletOwnerID !== sellerWallet;
  }
  if (!buyerWallet || !sellerWallet) return null;
  return {
    at,
    buy,
    corporate,
    walletOwnerID,
    transactionID: positive(entry.transactionID),
    buyerWallet,
    sellerWallet,
    buyerPilot,
    sellerPilot,
    typeID,
    stationID: positive(entry.stationID ?? entry.locationID),
    quantity,
    price,
  };
}

function copyKey(copy) {
  return [
    copy.buyerWallet, copy.sellerWallet, copy.typeID, copy.stationID,
    copy.quantity, Math.round(copy.price * 100),
  ].join(":");
}

// The same wallet entry handed back twice (the same transaction ID from the
// same wallet) is one copy, however often it is read. Distinct entries keep
// distinct IDs, so identical fills are never collapsed here.
function dedupeCopies(copies) {
  const seen = new Set();
  const kept = [];
  for (const copy of copies) {
    if (copy.transactionID > 0) {
      const key = `${copy.corporate ? "c" : "p"}:${copy.walletOwnerID}:${copy.transactionID}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    kept.push(copy);
  }
  return kept;
}

// Pair buy and sell copies of the same fill, one to one. Copies that match
// on the reliable shared transaction ID pair however far apart their
// journal dates are; otherwise copies pair only with the same wallets,
// item, station, quantity and price and within the counterpart window.
// Every copy ends up in exactly one trade: paired copies share a trade,
// unpaired copies (the other side is outside the scanned wallets) are
// trades of their own. The number of trades is therefore
// copies - pairs, never less, so two identical fills stay two trades.
function pairCopies(copies) {
  const sorted = [...copies].sort((a, b) => a.at - b.at || a.transactionID - b.transactionID);
  const queues = new Map();
  const trades = [];
  const queueFor = (key) => {
    if (!queues.has(key)) queues.set(key, { buy: [], sell: [] });
    return queues.get(key);
  };
  const flushStale = (queue, side, now) => {
    const waiting = queue[side];
    while (waiting.length && now - waiting[0].at > COUNTERPART_WINDOW_MS) {
      const stale = waiting.shift();
      trades.push({ buyCopy: side === "buy" ? stale : null, sellCopy: side === "sell" ? stale : null, paired: false });
    }
  };
  for (const copy of sorted) {
    const queue = queueFor(copyKey(copy));
    const oppositeSide = copy.buy ? "sell" : "buy";
    const opposite = queue[oppositeSide];
    let counterpart = null;
    if (copy.transactionID > 0) {
      const index = opposite.findIndex((candidate) => candidate.transactionID === copy.transactionID);
      if (index >= 0) counterpart = opposite.splice(index, 1)[0];
    }
    if (!counterpart) {
      flushStale(queue, oppositeSide, copy.at);
      counterpart = opposite.shift() || null;
    }
    if (counterpart) {
      trades.push(copy.buy
        ? { buyCopy: copy, sellCopy: counterpart, paired: true }
        : { buyCopy: counterpart, sellCopy: copy, paired: true });
    } else {
      queue[copy.buy ? "buy" : "sell"].push(copy);
    }
  }
  for (const queue of queues.values()) {
    for (const copy of queue.buy) trades.push({ buyCopy: copy, sellCopy: null, paired: false });
    for (const copy of queue.sell) trades.push({ buyCopy: null, sellCopy: copy, paired: false });
  }
  return trades;
}

function tradeRow(pair, names) {
  const copy = pair.buyCopy || pair.sellCopy;
  const buyerSource = pair.buyCopy;
  const sellerSource = pair.sellCopy;
  // A personal copy names a corporation wallet by its ID, a corporation
  // copy names the pilot who acted: prefer a pilot who is not the wallet.
  const actingPilot = (first, second, walletID) =>
    [first, second].map(positive).find((id) => id && id !== walletID) || positive(first);
  const buyerPilot = actingPilot(buyerSource?.buyerPilot, sellerSource?.buyerPilot, copy.buyerWallet);
  const sellerPilot = actingPilot(sellerSource?.sellerPilot, buyerSource?.sellerPilot, copy.sellerWallet);
  const at = Math.min(
    pair.buyCopy ? pair.buyCopy.at : Infinity,
    pair.sellCopy ? pair.sellCopy.at : Infinity,
  );
  return {
    time: iso(at),
    typeID: copy.typeID,
    item: names.item(copy.typeID),
    stationID: copy.stationID,
    station: names.station(copy.stationID),
    buyer: names.party(copy.buyerWallet, buyerPilot),
    seller: names.party(copy.sellerWallet, sellerPilot),
    quantity: copy.quantity,
    price: copy.price,
    total: round2(copy.price * copy.quantity),
    transactionIDs: [pair.buyCopy?.transactionID, pair.sellCopy?.transactionID].filter((id) => id > 0),
  };
}

function buildTrades(bots, corporationIDs, names, now) {
  const cutoff = now - HISTORY_MS;
  const copies = [];
  let walletsScanned = 0;
  let entriesScanned = 0;
  const scan = (ownerID, corporate) => {
    const entries = corporate
      // A null account key reads every wallet division, as the market
      // service's own corporation transaction read does.
      ? safe(() => deps.corpWallet().getCorporationMarketTransactions(ownerID, { accountKey: null }), []) || []
      : safe(() => deps.wallet().getCharacterMarketTransactions(ownerID), []) || [];
    walletsScanned += 1;
    for (const entry of entries) {
      entriesScanned += 1;
      const copy = normalizeCopy(entry, ownerID, corporate, cutoff);
      if (copy) copies.push(copy);
    }
  };
  for (const characterID of bots.keys()) scan(characterID, false);
  for (const corporationID of corporationIDs) scan(corporationID, true);
  const rows = pairCopies(dedupeCopies(copies)).map((pair) => tradeRow(pair, names));
  rows.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  return {
    rows,
    history: {
      windowDays: HISTORY_WINDOW_DAYS,
      from: iso(cutoff),
      to: iso(now),
      earliestAt: rows.length ? rows[rows.length - 1].time : null,
      latestAt: rows.length ? rows[0].time : null,
      pilotsScanned: bots.size,
      corporationsScanned: corporationIDs.size,
      walletsScanned,
      entriesScanned,
      entriesKept: copies.length,
    },
  };
}

// ------------------------------------------------------------------ snapshots

let ordersSnapshot = null;
let tradesSnapshot = null;

function roster() {
  const list = safe(() => {
    const bots = deps.playerBots();
    return (typeof bots.listBotProfiles === "function" ? bots.listBotProfiles() : bots.listBots()) || [];
  }, []) || [];
  const bots = new Map();
  const corporationIDs = new Set();
  for (const bot of list) {
    const characterID = positive(bot && bot.characterID);
    if (!characterID) continue;
    bots.set(characterID, bot);
    const corporationID = positive(bot.corporationID || bot.specialtyCorporationID);
    if (corporationID) corporationIDs.add(corporationID);
    const specialty = positive(bot.specialtyCorporationID);
    if (specialty) corporationIDs.add(specialty);
  }
  return { bots, corporationIDs };
}

function getOrdersSnapshot(now) {
  if (ordersSnapshot && now - ordersSnapshot.at < ORDERS_CACHE_MS) return ordersSnapshot;
  const { bots, corporationIDs } = roster();
  const names = makeNames(bots, corporationIDs);
  const rows = buildOrders(bots, corporationIDs, names);
  ordersSnapshot = {
    at: now,
    rows,
    coverage: {
      scope: "Open orders of bot pilots and their corporations",
      pilotsScanned: bots.size,
      corporationsScanned: corporationIDs.size,
      generatedAt: iso(now),
    },
  };
  return ordersSnapshot;
}

function getTradesSnapshot(now) {
  if (tradesSnapshot && now - tradesSnapshot.at < TRADES_CACHE_MS) return tradesSnapshot;
  const { bots, corporationIDs } = roster();
  const names = makeNames(bots, corporationIDs);
  const built = buildTrades(bots, corporationIDs, names, now);
  tradesSnapshot = {
    at: now,
    rows: built.rows,
    history: built.history,
    coverage: {
      scope: "Wallet trades of bot pilots and their corporations in the window below",
      ...built.history,
      generatedAt: iso(now),
    },
  };
  return tradesSnapshot;
}

// ------------------------------------------------------- SDE commodity index
// The browser's item list comes from the local SDE through the item type
// registry, never from order or wallet names: an item nobody has traded yet
// is listed here, and an item bots merely traded is not. A type counts as
// marketable when it is published and its SDE record lists a market group
// (marketGroupID > 0). Published types whose record carries no market-group
// field at all have unknown marketability: they are counted and reported as
// unknown, and kept out of the browser, rather than passed off as known
// marketable or known unmarketable. The index is built once per registry
// and reused, so a browser search is a scan of this list, not of the SDE.

let marketableIndex = null;

function normalizeSdeType(type) {
  const typeID = positive(type && type.typeID);
  if (!typeID) return null;
  const categoryID = positive(type.categoryID);
  const categoryName = String(type.categoryName || "").trim()
    || (categoryID ? (CATEGORY_NAMES[categoryID] || `Category ${categoryID}`) : "Unknown category");
  const groupID = positive(type.groupID);
  const groupName = String(type.groupName || "").trim()
    || (groupID ? `Group ${groupID}` : "Unknown group");
  const hasMarketGroup = type.marketGroupID !== undefined;
  const marketGroupID = positive(type.marketGroupID);
  const published = type.published !== false;
  return {
    typeID,
    item: String(type.name || type.typeName || `Type ${typeID}`),
    categoryID,
    categoryName,
    groupID,
    groupName,
    marketGroupID,
    marketable: !published || hasMarketGroup ? published && marketGroupID > 0 : null,
    published,
  };
}

function getMarketableIndex() {
  const registry = safe(() => deps.registry(), null);
  if (marketableIndex && marketableIndex.registry === registry) return marketableIndex;
  const index = {
    registry,
    available: false,
    items: [],
    byTypeID: new Map(),
    publishedTypes: 0,
    marketableTypes: 0,
    unknownMarketableTypes: 0,
  };
  let listed = null;
  try {
    listed = registry && typeof registry.listItemTypes === "function" ? registry.listItemTypes() : null;
  } catch (_) {
    listed = null;
  }
  // An unreadable list is not cached: the next ask retries the registry
  // instead of reporting the market as unknown for the rest of the run.
  if (!Array.isArray(listed)) return index;
  for (const type of listed) {
    const row = normalizeSdeType(type);
    if (!row || index.byTypeID.has(row.typeID)) continue;
    index.byTypeID.set(row.typeID, row);
    if (!row.published) continue;
    index.publishedTypes += 1;
    if (row.marketable === true) index.items.push(row);
    else if (row.marketable === null) index.unknownMarketableTypes += 1;
  }
  index.items.sort((a, b) => a.categoryName.localeCompare(b.categoryName)
    || a.groupName.localeCompare(b.groupName)
    || a.item.localeCompare(b.item)
    || a.typeID - b.typeID);
  index.marketableTypes = index.items.length;
  index.available = true;
  marketableIndex = index;
  return index;
}

// One SDE type by ID: from the cached index when it was built, else a single
// registry lookup. Null means the type is not in the local SDE at all, which
// callers report as unknown rather than as unmarketable.
function sdeTypeFor(typeID) {
  const id = positive(typeID);
  if (!id) return null;
  const index = getMarketableIndex();
  if (index.available) return index.byTypeID.get(id) || null;
  const type = safe(() => deps.registry().resolveItemByTypeID(id), null);
  return type ? normalizeSdeType(type) : null;
}

function emptyTradeAggregate(typeID, item) {
  return {
    typeID, item, count: 0, volume: 0, value: 0, vwap: null,
    lastAt: null, lastPrice: null, firstAt: null,
  };
}

// Per-item trade totals over the cached snapshot rows (already newest
// first), so the first row seen for an item is its latest trade.
function tradeAggregates(rows) {
  const byType = new Map();
  for (const row of rows) {
    let aggregate = byType.get(row.typeID);
    if (!aggregate) {
      aggregate = emptyTradeAggregate(row.typeID, row.item);
      aggregate.lastAt = row.time;
      aggregate.lastPrice = row.price;
      byType.set(row.typeID, aggregate);
    }
    aggregate.count += 1;
    aggregate.volume += row.quantity;
    aggregate.value = round2(aggregate.value + row.total);
    aggregate.firstAt = row.time;
  }
  for (const aggregate of byType.values()) {
    aggregate.vwap = aggregate.volume > 0 ? round2(aggregate.value / aggregate.volume) : null;
  }
  return byType;
}

function knownTimeMs(value) {
  const at = Date.parse(value || "");
  return Number.isFinite(at) && at > 0 ? at : 0;
}

function overviewRowLimit(limit) {
  const requested = Math.trunc(Number(limit) || 0);
  return requested > 0 ? Math.min(MAX_PAGE_SIZE, requested) : DEFAULT_OVERVIEW_ROWS;
}

// -------------------------------------------------------------------- filters

function partiesOf(row) {
  return row.owner ? [row.owner] : [row.buyer, row.seller];
}

function matchesSearch(row, words) {
  if (!words.length) return true;
  const haystack = [
    row.typeID, row.orderID, row.item, row.station, row.stationID,
    ...(row.transactionIDs || []),
    ...partiesOf(row).flatMap((party) => [party.name, party.pilotName, party.corporationName, party.corporationTicker, party.id, party.pilotID]),
  ].join(" ").toLowerCase();
  return words.every((word) => haystack.includes(word));
}

function matchesTextOrID(value, numericValue, filter) {
  if (!filter) return true;
  const needle = filter.toLowerCase();
  if (/^\d+$/.test(filter)) return Number(filter) === numericValue || String(value || "").toLowerCase().includes(needle);
  return String(value || "").toLowerCase().includes(needle);
}

function matchesStation(row, filter) {
  return matchesTextOrID(row.station, row.stationID, filter);
}

function matchesCorporation(row, filter) {
  if (!filter) return true;
  return partiesOf(row).some((party) => matchesTextOrID(
    `${party.corporationName || ""} ${party.corporationTicker || ""}`.trim(),
    party.corporationID || (party.kind === "corporation" ? party.id : 0),
    filter,
  ) || matchesTextOrID(party.name, party.kind === "corporation" ? party.id : 0, filter));
}

function matchesItem(row, filter) {
  if (!filter) return true;
  if (/^\d+$/.test(filter)) return row.typeID === Number(filter);
  return String(row.item || "").toLowerCase().includes(filter.toLowerCase());
}

function facetsOf(rows) {
  const stations = new Map();
  const corporations = new Map();
  for (const row of rows) {
    if (row.stationID && !stations.has(row.stationID)) stations.set(row.stationID, { id: row.stationID, name: row.station });
    for (const party of partiesOf(row)) {
      if (party.corporationID && !corporations.has(party.corporationID)) {
        corporations.set(party.corporationID, {
          id: party.corporationID,
          name: party.corporationName || party.name,
          ticker: party.corporationTicker || "",
        });
      }
    }
  }
  const byName = (a, b) => String(a.name).localeCompare(String(b.name));
  return {
    stations: [...stations.values()].sort(byName).slice(0, MAX_FACETS),
    corporations: [...corporations.values()].sort(byName).slice(0, MAX_FACETS),
  };
}

function page(rows, offset, limit, sort) {
  const sorted = [...rows].sort(sort);
  const size = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(Number(limit) || 0) || DEFAULT_PAGE_SIZE));
  const requested = Math.max(0, Math.trunc(Number(offset) || 0));
  const lastStart = sorted.length ? (Math.ceil(sorted.length / size) - 1) * size : 0;
  const start = Math.min(requested, lastStart);
  return { rows: sorted.slice(start, start + size), total: sorted.length, offset: start, limit: size };
}

// ------------------------------------------------------------------ public API

function getMarketPage(query = {}) {
  const view = query.view === "sell" || query.view === "trades" ? query.view : "buy";
  const now = deps.now();
  const filters = {
    search: text(query.search),
    station: text(query.station),
    corporation: text(query.corporation),
    item: text(query.item ?? query.typeID),
  };
  const words = filters.search ? filters.search.toLowerCase().split(/\s+/) : [];
  let snapshot; let rows; let sort;
  if (view === "trades") {
    snapshot = getTradesSnapshot(now);
    rows = snapshot.rows;
    sort = (a, b) => Date.parse(b.time) - Date.parse(a.time);
  } else {
    snapshot = getOrdersSnapshot(now);
    rows = snapshot.rows.filter((row) => row.side === view);
    sort = view === "buy"
      ? (a, b) => b.price - a.price || Date.parse(b.time) - Date.parse(a.time) || String(a.orderID).localeCompare(String(b.orderID))
      : (a, b) => a.price - b.price || Date.parse(b.time) - Date.parse(a.time) || String(a.orderID).localeCompare(String(b.orderID));
  }
  const searched = rows.filter((row) => matchesSearch(row, words) && matchesItem(row, filters.item));
  const facets = facetsOf(searched);
  const matching = searched.filter((row) => matchesStation(row, filters.station) && matchesCorporation(row, filters.corporation));
  const paged = page(matching, query.offset, query.limit, sort);
  return {
    view,
    generatedAt: iso(snapshot.at),
    ...paged,
    filters,
    facets,
    coverage: snapshot.coverage,
    ...(view === "trades" ? { history: snapshot.history } : {}),
  };
}

// Best bot bid/ask and open quantities per item, aggregated once from the
// cached orders snapshot (bot pilots and their corporations only, as built
// by buildOrders). No wallet or per-item order read happens here: paging
// or searching the browser reuses this map and the trades snapshot.
function botQuotesByType(orderRows) {
  const byType = new Map();
  for (const row of orderRows) {
    let quote = byType.get(row.typeID);
    if (!quote) {
      quote = {
        hasOrders: true, hasBuyOrders: false, hasSellOrders: false,
        bestBid: null, bidQuantity: 0, bidOrders: 0,
        bestAsk: null, askQuantity: 0, askOrders: 0,
      };
      byType.set(row.typeID, quote);
    }
    if (row.side === "buy") {
      quote.hasBuyOrders = true;
      quote.bestBid = quote.bestBid === null ? row.price : Math.max(quote.bestBid, row.price);
      quote.bidQuantity += row.quantity;
      quote.bidOrders += 1;
    } else if (row.side === "sell") {
      quote.hasSellOrders = true;
      quote.bestAsk = quote.bestAsk === null ? row.price : Math.min(quote.bestAsk, row.price);
      quote.askQuantity += row.quantity;
      quote.askOrders += 1;
    }
  }
  return byType;
}

const EMPTY_QUOTE = Object.freeze({
  hasOrders: false, hasBuyOrders: false, hasSellOrders: false,
  bestBid: null, bidQuantity: 0, bidOrders: 0,
  bestAsk: null, askQuantity: 0, askOrders: 0,
});

function noOrdersFilter(query) {
  const flag = (value) => ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
  if (flag(query.noOrders) || flag(query.noBotOrders) || flag(query.withoutOrders)) return true;
  const orders = String(query.orders ?? "").trim().toLowerCase();
  return orders === "none" || orders === "no" || orders === "noorders" || orders === "no-orders";
}

// The commodity browser: ALL published marketable SDE items by default,
// whether or not a bot order is open. The zero-order view is an explicit
// filter (noOrders=1, or orders=none), never the default. Each row shows
// that item's best bid/ask and open quantities from the cached bot orders
// snapshot, plus recent trade figures from the cached wallet-trade
// snapshot; an item with no fill there traded zero times in the window.
// When the SDE list itself cannot be read, the browser says so
// (available: false, counts null) instead of claiming an empty market.
function getCommodityBrowser(query = {}) {
  const now = deps.now();
  const orders = getOrdersSnapshot(now);
  const trades = getTradesSnapshot(now);
  const index = getMarketableIndex();
  const search = text(query.search ?? query.item);
  const category = text(query.category ?? query.categoryID);
  const noOrders = noOrdersFilter(query);
  const quotesByType = botQuotesByType(orders.rows);
  const words = search && !/^\d+$/.test(search) ? search.toLowerCase().split(/\s+/) : [];
  const searched = index.items.filter((item) => {
    if (noOrders && quotesByType.has(item.typeID)) return false;
    if (/^\d+$/.test(search)) return item.typeID === Number(search);
    if (!words.length) return true;
    const haystack = `${item.item} ${item.categoryName} ${item.groupName} ${item.typeID}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
  const categoryCounts = new Map();
  for (const item of searched) {
    const facet = categoryCounts.get(item.categoryID)
      || { id: item.categoryID, name: item.categoryName, count: 0 };
    facet.count += 1;
    categoryCounts.set(item.categoryID, facet);
  }
  const categories = [...categoryCounts.values()]
    .sort((a, b) => (a.id === 0 ? 1 : 0) - (b.id === 0 ? 1 : 0) || a.name.localeCompare(b.name));
  const matching = searched.filter((item) => {
    if (!category) return true;
    return /^\d+$/.test(category)
      ? item.categoryID === Number(category)
      : item.categoryName.toLowerCase().includes(category.toLowerCase());
  });
  const aggregates = tradeAggregates(trades.rows);
  const paged = page(matching, query.offset, query.limit,
    (a, b) => a.item.localeCompare(b.item) || a.typeID - b.typeID);
  return {
    view: "commodities",
    generatedAt: iso(now),
    available: index.available,
    rows: paged.rows.map((item) => ({
      ...item,
      name: item.item,
      ...(quotesByType.get(item.typeID) || EMPTY_QUOTE),
      recentTrades: aggregates.get(item.typeID) || emptyTradeAggregate(item.typeID, item.item),
    })),
    total: paged.total,
    offset: paged.offset,
    limit: paged.limit,
    filters: { search, category, noOrders },
    facets: { categories },
    history: trades.history,
    coverage: {
      scope: noOrders
        ? "Published marketable SDE items with no open buy or sell orders from bot pilots or their corporations"
        : "Published marketable SDE items; best bid, best ask and open quantities are from open orders of bot pilots and their corporations only",
      orders: orders.coverage,
      trades: trades.coverage,
      sdeAvailable: index.available,
      marketableTypes: index.available ? index.marketableTypes : null,
      publishedTypes: index.available ? index.publishedTypes : null,
      unknownMarketableTypes: index.available ? index.unknownMarketableTypes : null,
      noOrderMarketableTypes: index.available
        ? index.items.filter((item) => !quotesByType.has(item.typeID)).length
        : null,
      withOrderMarketableTypes: index.available
        ? index.items.filter((item) => quotesByType.has(item.typeID)).length
        : null,
      generatedAt: iso(now),
    },
  };
}

// The overview: recent traded volume and value over the whole bot-wallet
// window (and trailing 24 hours), the items traded in that window that have
// no bot sell order open, and the oldest unfilled buy orders. Buy orders
// whose listing time is unknown are counted and named as excluded; they are
// never guessed at or ranked by something else.
function getMarketOverview(query = {}) {
  const now = deps.now();
  const orders = getOrdersSnapshot(now);
  const trades = getTradesSnapshot(now);
  const index = getMarketableIndex();
  const rowLimit = overviewRowLimit(query.limit);
  const aggregates = tradeAggregates(trades.rows);
  const sellTypes = new Set();
  const buyCounts = new Map();
  for (const row of orders.rows) {
    if (row.side === "sell") sellTypes.add(row.typeID);
    else buyCounts.set(row.typeID, (buyCounts.get(row.typeID) || 0) + 1);
  }
  const tradedWithoutSell = [...aggregates.values()]
    .filter((aggregate) => !sellTypes.has(aggregate.typeID))
    .sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt)
      || b.value - a.value
      || String(a.item).localeCompare(String(b.item)));
  const tradedRows = tradedWithoutSell.slice(0, rowLimit).map((aggregate) => {
    const sde = sdeTypeFor(aggregate.typeID);
    return {
      ...aggregate,
      categoryID: sde ? sde.categoryID : 0,
      categoryName: sde ? sde.categoryName : "Unknown category",
      groupID: sde ? sde.groupID : 0,
      groupName: sde ? sde.groupName : "Unknown group",
      buyOrderCount: buyCounts.get(aggregate.typeID) || 0,
      sellOrderCount: 0,
      hasSellOrders: false,
    };
  });
  let unknownTimestampBuyOrders = 0;
  const timedBuys = [];
  for (const row of orders.rows) {
    if (row.side !== "buy") continue;
    const issuedAtMs = knownTimeMs(row.time);
    if (!issuedAtMs) {
      unknownTimestampBuyOrders += 1;
      continue;
    }
    timedBuys.push({ ...row, issuedAtMs, ageMs: Math.max(0, orders.at - issuedAtMs) });
  }
  timedBuys.sort((a, b) => a.issuedAtMs - b.issuedAtMs
    || b.price - a.price
    || String(a.orderID).localeCompare(String(b.orderID)));
  const dayAgo = trades.at - DAY_MS;
  const last24 = { count: 0, volume: 0, value: 0 };
  for (const row of trades.rows) {
    if (knownTimeMs(row.time) < dayAgo) continue;
    last24.count += 1;
    last24.volume += row.quantity;
    last24.value = round2(last24.value + row.total);
  }
  const orderedTypes = new Set(orders.rows.map((row) => row.typeID));
  return {
    view: "overview",
    generatedAt: iso(now),
    limit: rowLimit,
    recentTrades: {
      windowDays: trades.history.windowDays,
      from: trades.history.from,
      to: trades.history.to,
      count: trades.rows.length,
      volume: trades.rows.reduce((sum, row) => sum + row.quantity, 0),
      value: round2(trades.rows.reduce((sum, row) => sum + row.total, 0)),
      earliestAt: trades.history.earliestAt,
      latestAt: trades.history.latestAt,
    },
    last24Hours: last24,
    tradedWithoutSellOrders: tradedRows,
    oldestUnfilledBuyOrders: timedBuys.slice(0, rowLimit),
    counts: {
      openBuyOrders: timedBuys.length + unknownTimestampBuyOrders,
      openSellOrders: orders.rows.filter((row) => row.side === "sell").length,
      buyOrdersWithKnownTime: timedBuys.length,
      buyOrdersWithUnknownTime: unknownTimestampBuyOrders,
      tradedItems: aggregates.size,
      tradedItemsWithoutSellOrders: tradedWithoutSell.length,
    },
    marketable: {
      available: index.available,
      marketableTypes: index.available ? index.marketableTypes : null,
      unknownMarketableTypes: index.available ? index.unknownMarketableTypes : null,
      noOrderMarketableTypes: index.available
        ? index.items.filter((item) => !orderedTypes.has(item.typeID)).length
        : null,
    },
    history: trades.history,
    coverage: {
      scope: "Open orders of bot pilots and their corporations, and their wallet trades in the window below",
      orders: orders.coverage,
      trades: trades.coverage,
    },
  };
}

function depthLevels(orders, direction) {
  const byPrice = new Map();
  for (const order of orders) {
    const level = byPrice.get(order.price) || { price: order.price, quantity: 0, orders: 0 };
    level.quantity += order.quantity;
    level.orders += 1;
    byPrice.set(order.price, level);
  }
  const levels = [...byPrice.values()];
  levels.sort((a, b) => direction === "buy" ? b.price - a.price : a.price - b.price);
  return levels.slice(0, MAX_DEPTH_LEVELS);
}

function getCommodityDetail(query = {}) {
  let typeID = positive(query.typeID);
  const itemText = text(query.item ?? query.search);
  if (!typeID && !itemText) return null;
  const now = deps.now();
  const orders = getOrdersSnapshot(now);
  const trades = getTradesSnapshot(now);
  const names = makeNames(new Map(), new Set());
  if (!typeID) {
    const needle = itemText.toLowerCase();
    // The SDE index first, so an item with no bot order or trade can still
    // be opened by name; the order/trade names are the fallback for when
    // the SDE list is unavailable.
    const index = getMarketableIndex();
    if (index.available) {
      const hit = index.items
        .filter((item) => item.item.toLowerCase() === needle || item.item.toLowerCase().includes(needle))
        .sort((a, b) => (a.item.toLowerCase() === needle ? -1 : 0) - (b.item.toLowerCase() === needle ? -1 : 0)
          || a.item.localeCompare(b.item))[0];
      if (hit) typeID = hit.typeID;
    }
  }
  if (!typeID) {
    const known = new Map();
    for (const row of [...orders.rows, ...trades.rows]) {
      if (!known.has(row.typeID)) known.set(row.typeID, row.item);
    }
    const needle = itemText.toLowerCase();
    const candidates = [...known.entries()]
      .map(([id, name]) => ({ id, name }))
      .filter((entry) => entry.name.toLowerCase() === needle || entry.name.toLowerCase().includes(needle))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    if (!candidates.length) {
      return {
        found: false, typeID: 0, item: itemText,
        categoryID: 0, categoryName: "Unknown category", groupID: 0, groupName: "Unknown group",
        marketGroupID: 0, marketable: null,
        hasBuyOrders: false, hasSellOrders: false,
        bestBid: null, bestAsk: null, spread: null, spreadPercent: null,
        bidQuantity: 0, askQuantity: 0, bidOrders: 0, askOrders: 0,
        depth: { bids: [], asks: [] },
        trades: { count: 0, volume: 0, value: 0, vwap: null, lastPrice: null, lastAt: null, firstAt: null, high: null, low: null },
        recentTrades: [],
        history: trades.history,
        coverage: trades.coverage,
        generatedAt: iso(now),
      };
    }
    typeID = candidates[0].id;
  }
  const filters = { station: text(query.station), corporation: text(query.corporation) };
  const keep = (row) => row.typeID === typeID && matchesStation(row, filters.station) && matchesCorporation(row, filters.corporation);
  const buyOrders = orders.rows.filter((row) => row.typeID === typeID && row.side === "buy" && matchesStation(row, filters.station) && matchesCorporation(row, filters.corporation));
  const sellOrders = orders.rows.filter((row) => row.typeID === typeID && row.side === "sell" && matchesStation(row, filters.station) && matchesCorporation(row, filters.corporation));
  const itemTrades = trades.rows.filter(keep);
  const depth = { bids: depthLevels(buyOrders, "buy"), asks: depthLevels(sellOrders, "sell") };
  const bestBid = depth.bids.length ? depth.bids[0].price : null;
  const bestAsk = depth.asks.length ? depth.asks[0].price : null;
  const volume = itemTrades.reduce((sum, row) => sum + row.quantity, 0);
  const value = round2(itemTrades.reduce((sum, row) => sum + row.total, 0));
  const newest = itemTrades[0] || null;
  const sde = sdeTypeFor(typeID);
  return {
    found: true,
    typeID,
    item: (itemTrades[0]?.item) || (buyOrders[0]?.item) || (sellOrders[0]?.item) || sde?.item || names.item(typeID) || `Type ${typeID}`,
    categoryID: sde ? sde.categoryID : 0,
    categoryName: sde ? sde.categoryName : "Unknown category",
    groupID: sde ? sde.groupID : 0,
    groupName: sde ? sde.groupName : "Unknown group",
    marketGroupID: sde ? sde.marketGroupID : 0,
    // True/false when the SDE record says, null when it does not say or the
    // type is not in the local SDE: unknown is shown as unknown.
    marketable: sde ? sde.marketable : null,
    hasBuyOrders: buyOrders.length > 0,
    hasSellOrders: sellOrders.length > 0,
    bestBid,
    bestAsk,
    spread: bestBid !== null && bestAsk !== null ? round2(bestAsk - bestBid) : null,
    spreadPercent: bestBid !== null && bestAsk !== null && bestBid > 0 ? Math.round((bestAsk - bestBid) / bestBid * 10000) / 100 : null,
    bidQuantity: buyOrders.reduce((sum, row) => sum + row.quantity, 0),
    askQuantity: sellOrders.reduce((sum, row) => sum + row.quantity, 0),
    bidOrders: buyOrders.length,
    askOrders: sellOrders.length,
    depth,
    // Price and volume here are wallet trades only: listings contribute
    // depth and stock above, never a sale.
    trades: {
      count: itemTrades.length,
      volume,
      value,
      vwap: volume > 0 ? round2(value / volume) : null,
      lastPrice: newest ? newest.price : null,
      lastAt: newest ? newest.time : null,
      firstAt: itemTrades.length ? itemTrades[itemTrades.length - 1].time : null,
      high: itemTrades.length ? Math.max(...itemTrades.map((row) => row.price)) : null,
      low: itemTrades.length ? Math.min(...itemTrades.map((row) => row.price)) : null,
    },
    recentTrades: itemTrades.slice(0, DEFAULT_PAGE_SIZE),
    filters,
    history: trades.history,
    coverage: { orders: orders.coverage, trades: trades.coverage },
    generatedAt: iso(now),
  };
}

module.exports = {
  getMarketPage,
  getCommodityDetail,
  getCommodityBrowser,
  getMarketOverview,
  ORDERS_CACHE_MS,
  TRADES_CACHE_MS,
  HISTORY_MS,
  COUNTERPART_WINDOW_MS,
  _testing: {
    deps,
    reset() {
      ordersSnapshot = null;
      tradesSnapshot = null;
      marketableIndex = null;
    },
    normalizeCopy,
    dedupeCopies,
    pairCopies,
  },
};
