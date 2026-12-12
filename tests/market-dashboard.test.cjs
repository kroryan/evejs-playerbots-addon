"use strict";

// The read-only Market dashboard board: orders from the market reader,
// trades only from wallet fills. Covers partial fills, counterpart
// duplicates, distinct identical fills in the same second, empty states,
// pagination, filtering and both HTTP routes.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(__dirname, "../integration/server/server/src/services/playerbots");
const market = require(path.join(dir, "playerBotMarketDashboardRuntime.js"));

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;
const filetime = (ms) => String(BigInt(ms) * 10_000n + 116444736000000000n);

const BOTS = [
  { characterID: 1001, characterName: "Ana Trader", corporationID: 980001 },
  { characterID: 1002, characterName: "Ben Miner", corporationID: 980001 },
  { characterID: 1003, characterName: "Cora Hauler", corporationID: 980002 },
];
const PILOT_NAMES = { 1001: "Ana Trader", 1002: "Ben Miner", 1003: "Cora Hauler" };
const PILOT_CORPS = { 1001: 980001, 1002: 980001, 1003: 980002 };
const CORPS = {
  980001: { corporationName: "Alpha Corp", tickerName: "ALP" },
  980002: { corporationName: "Beta Corp", tickerName: "BET" },
};
const STATIONS = { 6001: "Alpha Station", 6002: "Beta Station" };
const ITEMS = { 34: "Tritanium", 35: "Pyerite", 44992: "PLEX" };
// The local SDE as the registry lists it: published marketable types, an
// unpublished type, a known unmarketable type (market group null), a type
// whose record has no market-group field at all (marketability unknown),
// and a duplicate row for Tritanium that the index must ignore.
const SDE_TYPES = [
  { typeID: 34, name: "Tritanium", categoryID: 4, groupID: 18, groupName: "Minerals", marketGroupID: 1136, published: true },
  { typeID: 35, name: "Pyerite", categoryID: 4, groupID: 18, groupName: "Minerals", marketGroupID: 1136, published: true },
  { typeID: 36, name: "Mexallon", categoryID: 4, groupID: 18, groupName: "Minerals", marketGroupID: 1136, published: true },
  { typeID: 44992, name: "PLEX", categoryID: 17, groupID: 1710, groupName: "Commodities", marketGroupID: 1711, published: true },
  { typeID: 587, name: "Rifter", categoryID: 6, groupID: 25, groupName: "Frigates", marketGroupID: 136, published: true },
  { typeID: 999991, name: "Unpublished Thing", categoryID: 4, groupID: 18, groupName: "Minerals", marketGroupID: 1136, published: false },
  { typeID: 999992, name: "No Market Group", categoryID: 4, groupID: 18, groupName: "Minerals", marketGroupID: null, published: true },
  { typeID: 999993, name: "Unknown Marketability", categoryID: 4, groupID: 18, groupName: "Minerals", published: true },
  { typeID: 34, name: "Tritanium Duplicate", categoryID: 4, groupID: 18, groupName: "Minerals", marketGroupID: 1136, published: true },
];

let data;
function setup() {
  data = {
    orders: new Map(), charTx: new Map(), corpTx: new Map(), escrow: new Map(),
    sdeTypes: SDE_TYPES, sdeCalls: 0, walletCalls: 0, economyCalls: 0,
  };
  const registry = {
    resolveItemByTypeID: (id) => (ITEMS[id] ? { name: ITEMS[id] } : null),
    listItemTypes: () => { data.sdeCalls += 1; return data.sdeTypes; },
  };
  const d = market._testing.deps;
  d.playerBots = () => ({ listBots: () => BOTS });
  d.characters = () => ({
    peekCharacterRecord: (id) => (PILOT_NAMES[id]
      ? { characterID: id, characterName: PILOT_NAMES[id], corporationID: PILOT_CORPS[id] }
      : null),
  });
  d.corporations = () => ({ getCorporationRecord: (id) => CORPS[id] || null });
  d.world = () => ({
    getStationByID: (id) => (STATIONS[id] ? { stationName: STATIONS[id] } : null),
    getStructureByID: () => null,
  });
  d.structures = () => ({ getStructureByID: () => null });
  d.registry = () => registry;
  d.economy = () => ({
    listOpenOrdersForOwnerDetailed: (owner) => { data.economyCalls += 1; return data.orders.get(owner) || []; },
  });
  d.wallet = () => ({
    getCharacterMarketTransactions: (id) => { data.walletCalls += 1; return data.charTx.get(id) || []; },
  });
  d.corpWallet = () => ({ getCorporationMarketTransactions: (id) => data.corpTx.get(id) || [] });
  d.escrow = () => ({ getEscrowRecord: (id) => data.escrow.get(String(id)) || null });
  d.now = () => NOW;
  market._testing.reset();
}

function order(owner, fields) {
  const rows = data.orders.get(owner) || [];
  rows.push({
    order_id: fields.id, bid: fields.bid ? 1 : 0, station_id: fields.station || 6001,
    type_id: fields.typeID || 34, price: fields.price,
    vol_entered: fields.entered, vol_remaining: fields.remaining,
    issued_at: new Date(NOW - (fields.ageMs || DAY_MS)).toISOString(),
  });
  data.orders.set(owner, rows);
}

function tx(owner, fields) {
  const rows = data.charTx.get(owner) || [];
  rows.push({
    transactionID: fields.id,
    transactionDate: filetime(NOW + (fields.atOffsetMs ?? -60_000)),
    typeID: fields.typeID || 34, quantity: fields.quantity, price: fields.price,
    stationID: fields.station || 6001,
    buyerID: fields.buyer, sellerID: fields.seller,
    accountID: 1000, buyerAccountID: 1000, sellerAccountID: 1000,
  });
  data.charTx.set(owner, rows);
}

test("partial fills: a partly filled listing is one order, and each wallet fill is a trade", () => {
  setup();
  order(1001, { id: "S1", bid: false, entered: 100, remaining: 30, price: 5 });
  order(1002, { id: "S2", bid: false, entered: 10, remaining: 10, price: 5 });
  order(1002, { id: "B1", bid: true, entered: 50, remaining: 50, price: 4 });
  tx(1001, { id: 501, buyer: 9001, seller: 1001, quantity: 40, price: 5, atOffsetMs: -120_000 });
  tx(1001, { id: 502, buyer: 9001, seller: 1001, quantity: 30, price: 5, atOffsetMs: -60_000 });

  const sells = market.getMarketPage({ view: "sell", limit: 10 });
  const first = sells.rows.find((row) => row.orderID === "S1");
  assert.equal(first.quantity, 30);
  assert.equal(first.enteredQuantity, 100);
  assert.equal(first.filledQuantity, 70);

  const commodity = market.getCommodityDetail({ typeID: 34 });
  assert.equal(commodity.bestAsk, 5);
  assert.equal(commodity.bestBid, 4);
  assert.equal(commodity.spread, 1);
  assert.equal(commodity.askQuantity, 40);
  assert.equal(commodity.bidQuantity, 50);
  assert.deepEqual(commodity.depth.asks, [{ price: 5, quantity: 40, orders: 2 }]);
  assert.deepEqual(commodity.depth.bids, [{ price: 4, quantity: 50, orders: 1 }]);
  assert.equal(commodity.trades.count, 2, "two fills, not the 100 units originally listed");
  assert.equal(commodity.trades.volume, 70);
  assert.equal(commodity.trades.value, 350);
  assert.equal(commodity.trades.vwap, 5);
  assert.equal(commodity.trades.lastAt, new Date(NOW - 60_000).toISOString());
});

test("a listing with no fills is stock, never a sale", () => {
  setup();
  order(1001, { id: "S9", bid: false, entered: 25, remaining: 25, price: 9, typeID: 35 });
  const commodity = market.getCommodityDetail({ typeID: 35 });
  assert.equal(commodity.askQuantity, 25);
  assert.equal(commodity.trades.count, 0);
  assert.equal(commodity.trades.volume, 0);
  assert.equal(commodity.trades.vwap, null);
  assert.equal(commodity.trades.lastPrice, null);
});

test("counterpart copies of one fill count once, including a repeated wallet entry", () => {
  setup();
  const fill = { buyer: 1001, seller: 1002, quantity: 10, price: 7, atOffsetMs: -30_000 };
  tx(1001, { id: 601, ...fill });
  tx(1001, { id: 601, ...fill }); // the same entry read twice
  tx(1002, { id: 602, ...fill });
  const page = market.getMarketPage({ view: "trades" });
  assert.equal(page.total, 1);
  assert.deepEqual([...page.rows[0].transactionIDs].sort((a, b) => a - b), [601, 602]);
  assert.equal(page.rows[0].buyer.name, "Ana Trader");
  assert.equal(page.rows[0].seller.name, "Ben Miner");
  assert.equal(page.rows[0].total, 70);
});

test("identical fills in the same second stay distinct trades", () => {
  setup();
  const fill = { buyer: 1001, seller: 1002, quantity: 10, price: 7, atOffsetMs: -30_000 };
  tx(1001, { id: 701, ...fill });
  tx(1001, { id: 702, ...fill });
  tx(1002, { id: 703, ...fill });
  tx(1002, { id: 704, ...fill });
  let page = market.getMarketPage({ view: "trades" });
  assert.equal(page.total, 2);
  assert.equal(market.getCommodityDetail({ typeID: 34 }).trades.volume, 20);

  // A third buy copy whose sell copy is outside the scanned wallets is a
  // third trade, not merged into either of the identical fills.
  setup();
  tx(1001, { id: 701, ...fill });
  tx(1001, { id: 702, ...fill });
  tx(1001, { id: 705, ...fill });
  tx(1002, { id: 703, ...fill });
  tx(1002, { id: 704, ...fill });
  page = market.getMarketPage({ view: "trades" });
  assert.equal(page.total, 3);
});

test("corporation wallets and pilots are distinguished, and filters match each", () => {
  setup();
  order(980001, { id: "C1", bid: false, entered: 200, remaining: 200, price: 9, typeID: 35, station: 6002 });
  data.escrow.set("C1", { ownerId: 1003, walletOwnerId: 980001 });
  order(1001, { id: "P1", bid: true, entered: 5, remaining: 5, price: 8, typeID: 35, station: 6002 });
  data.corpTx.set(980001, [{
    transactionID: 801, transactionDate: filetime(NOW - 30_000), typeID: 35,
    quantity: 5, price: 11, stationID: 6002,
    buyerID: 1003, sellerID: 9002,
    accountID: 980001 * 16 + 1, buyerAccountID: 980001 * 16 + 1, sellerAccountID: 9002 * 16,
  }]);

  const sells = market.getMarketPage({ view: "sell", item: "pyerite" });
  assert.equal(sells.total, 1);
  assert.equal(sells.rows[0].owner.kind, "corporation");
  assert.equal(sells.rows[0].owner.name, "Alpha Corp");
  assert.equal(sells.rows[0].owner.pilotName, "Cora Hauler");

  const buys = market.getMarketPage({ view: "buy", corporation: "Alpha" });
  assert.equal(buys.total, 1);
  assert.equal(buys.rows[0].owner.kind, "pilot");
  assert.equal(buys.rows[0].owner.corporationName, "Alpha Corp");

  const trades = market.getMarketPage({ view: "trades", station: "Beta Station", corporation: "980001" });
  assert.equal(trades.total, 1);
  assert.equal(trades.rows[0].buyer.kind, "corporation");
  assert.equal(trades.rows[0].buyer.pilotName, "Cora Hauler");
  assert.equal(trades.rows[0].seller.kind, "pilot");

  const searched = market.getMarketPage({ view: "sell", search: "Cora" });
  assert.equal(searched.total, 1, "search finds the pilot acting for the corporation");
  assert.equal(market.getMarketPage({ view: "sell", station: "6001" }).total, 0);
});

test("a corporation fill paired with a personal copy keeps the acting pilot", () => {
  setup();
  tx(1002, { id: 811, buyer: 980001, seller: 1002, quantity: 6, price: 12, atOffsetMs: -30_000 });
  data.corpTx.set(980001, [{
    transactionID: 812, transactionDate: filetime(NOW - 30_000), typeID: 34,
    quantity: 6, price: 12, stationID: 6001,
    buyerID: 1003, sellerID: 1002,
    accountID: 980001 * 16 + 1, buyerAccountID: 980001 * 16 + 1, sellerAccountID: 1002 * 16,
  }]);
  const page = market.getMarketPage({ view: "trades" });
  assert.equal(page.total, 1);
  assert.equal(page.rows[0].buyer.kind, "corporation");
  assert.equal(page.rows[0].buyer.pilotName, "Cora Hauler");
  assert.equal(page.rows[0].seller.name, "Ben Miner");
});

test("pagination is stable and an out-of-range offset clamps to the last page", () => {
  setup();
  for (let index = 0; index < 7; index += 1) {
    order(1001, { id: `S${index}`, bid: false, entered: 1, remaining: 1, price: 10 + index, ageMs: (index + 1) * 1000 });
  }
  const first = market.getMarketPage({ view: "sell", limit: 3, offset: 0 });
  assert.deepEqual(first.rows.map((row) => row.price), [10, 11, 12]);
  assert.equal(first.total, 7);
  const second = market.getMarketPage({ view: "sell", limit: 3, offset: 3 });
  assert.deepEqual(second.rows.map((row) => row.price), [13, 14, 15]);
  const last = market.getMarketPage({ view: "sell", limit: 3, offset: 999 });
  assert.equal(last.offset, 6);
  assert.deepEqual(last.rows.map((row) => row.price), [16]);
  assert.deepEqual(last.facets.stations, [{ id: 6001, name: "Alpha Station" }]);
});

test("empty board: no orders, no trades, truthful history", () => {
  setup();
  const buys = market.getMarketPage({ view: "buy" });
  assert.equal(buys.total, 0);
  assert.deepEqual(buys.rows, []);
  const trades = market.getMarketPage({ view: "trades" });
  assert.equal(trades.total, 0);
  assert.equal(trades.history.earliestAt, null);
  assert.equal(trades.history.latestAt, null);
  assert.equal(trades.history.walletsScanned, 5, "three pilots and two corporations");
  const commodity = market.getCommodityDetail({ typeID: 34 });
  assert.equal(commodity.found, true);
  assert.equal(commodity.bestBid, null);
  assert.equal(commodity.trades.count, 0);
});

test("history is the stated seven-day window and says what it scanned", () => {
  setup();
  tx(1001, { id: 901, buyer: 9001, seller: 1001, quantity: 1, price: 2, atOffsetMs: -8 * DAY_MS });
  tx(1001, { id: 902, buyer: 9001, seller: 1001, quantity: 3, price: 2, atOffsetMs: -DAY_MS });
  const page = market.getMarketPage({ view: "trades" });
  assert.equal(page.total, 1, "the eight-day-old fill is outside the window");
  assert.equal(page.history.windowDays, 7);
  assert.equal(page.history.from, new Date(NOW - 7 * DAY_MS).toISOString());
  assert.equal(page.history.to, new Date(NOW).toISOString());
  assert.equal(page.history.earliestAt, new Date(NOW - DAY_MS).toISOString());
  assert.equal(page.history.entriesScanned, 2);
  assert.equal(page.history.entriesKept, 1);
  assert.match(page.coverage.scope, /bot pilots/);
});

test("the commodity browser lists all marketable SDE items by default with bot quotes, and no-orders is an explicit filter", () => {
  setup();
  order(1001, { id: "S1", bid: false, entered: 10, remaining: 10, price: 5, typeID: 34 });
  order(1002, { id: "S2", bid: false, entered: 20, remaining: 6, price: 6, typeID: 34 });
  order(1001, { id: "B-trit", bid: true, entered: 9, remaining: 7, price: 4.5, typeID: 34 });
  order(1002, { id: "B1", bid: true, entered: 10, remaining: 10, price: 4, typeID: 35 });
  tx(1001, { id: 1001, typeID: 36, buyer: 9001, seller: 1001, quantity: 10, price: 3, atOffsetMs: -3_600_000 });

  const firstPage = market.getCommodityBrowser({ limit: 2, offset: 0 });
  assert.equal(firstPage.available, true);
  assert.equal(firstPage.filters.noOrders, false, "the zero-order view is not the default");
  assert.equal(firstPage.total, 5, "all five marketable types, with and without bot orders");
  assert.deepEqual(firstPage.rows.map((row) => row.typeID), [36, 44992]);
  assert.deepEqual(market.getCommodityBrowser({ limit: 2, offset: 2 }).rows.map((row) => row.typeID), [35, 587]);
  assert.deepEqual(market.getCommodityBrowser({ limit: 2, offset: 4 }).rows.map((row) => row.typeID), [34]);
  const clamped = market.getCommodityBrowser({ limit: 2, offset: 999 });
  assert.equal(clamped.offset, 4, "an out-of-range offset clamps to the last page");
  assert.deepEqual(clamped.rows.map((row) => row.typeID), [34]);

  const allRows = market.getCommodityBrowser({ limit: 100 }).rows;
  assert.equal(new Set(allRows.map((row) => row.typeID)).size, 5, "no duplicate items across the browser");
  assert.ok(!allRows.some((row) => row.typeID >= 999991), "unpublished, unmarketable and unknown types stay out");

  const mexallon = firstPage.rows.find((row) => row.typeID === 36);
  assert.equal(mexallon.item, "Mexallon");
  assert.equal(mexallon.categoryName, "Materials");
  assert.equal(mexallon.groupName, "Minerals");
  assert.equal(mexallon.marketGroupID, 1136);
  assert.equal(mexallon.hasOrders, false);
  assert.deepEqual(
    [mexallon.bestBid, mexallon.bidQuantity, mexallon.bidOrders, mexallon.bestAsk, mexallon.askQuantity, mexallon.askOrders],
    [null, 0, 0, null, 0, 0],
  );
  assert.deepEqual(
    [mexallon.recentTrades.count, mexallon.recentTrades.volume, mexallon.recentTrades.value, mexallon.recentTrades.vwap],
    [1, 10, 30, 3],
  );
  assert.equal(mexallon.recentTrades.lastAt, new Date(NOW - 3_600_000).toISOString());

  const trit = allRows.find((row) => row.typeID === 34);
  assert.equal(trit.hasOrders, true);
  assert.equal(trit.hasBuyOrders, true);
  assert.equal(trit.hasSellOrders, true);
  assert.deepEqual(
    [trit.bestBid, trit.bidQuantity, trit.bidOrders, trit.bestAsk, trit.askQuantity, trit.askOrders],
    [4.5, 7, 1, 5, 16, 2],
    "best bid is the highest bot bid and best ask the lowest bot ask, quantities are what remains open",
  );
  const pyerite = allRows.find((row) => row.typeID === 35);
  assert.deepEqual([pyerite.bestBid, pyerite.bidQuantity, pyerite.bestAsk, pyerite.askQuantity], [4, 10, null, 0]);

  const rifter = market.getCommodityBrowser({ search: "Rifter" }).rows[0];
  assert.equal(rifter.recentTrades.count, 0, "no fill in the window is a known zero, with null price fields");
  assert.equal(rifter.recentTrades.vwap, null);
  assert.equal(rifter.recentTrades.lastAt, null);

  assert.equal(firstPage.coverage.marketableTypes, 5);
  assert.equal(firstPage.coverage.noOrderMarketableTypes, 3);
  assert.equal(firstPage.coverage.withOrderMarketableTypes, 2);
  assert.equal(firstPage.coverage.publishedTypes, 7, "duplicate SDE rows and unpublished types are not double-counted");
  assert.equal(firstPage.coverage.unknownMarketableTypes, 1, "the type with no market-group field is unknown, not marketable");
  assert.match(firstPage.coverage.scope, /best bid, best ask and open quantities are from open orders of bot pilots/);
  assert.deepEqual(Object.fromEntries(firstPage.facets.categories.map((category) => [category.name, category.count])),
    { "Commodities and components": 1, Materials: 3, Ships: 1 });

  assert.deepEqual(market.getCommodityBrowser({ search: "mex" }).rows.map((row) => row.typeID), [36]);
  assert.deepEqual(market.getCommodityBrowser({ search: "36" }).rows.map((row) => row.typeID), [36], "a numeric search is an exact type ID");
  assert.deepEqual(market.getCommodityBrowser({ search: "Tritanium" }).rows.map((row) => row.typeID), [34],
    "an item with bot orders is still found by default");
  assert.deepEqual(market.getCommodityBrowser({ category: "4" }).rows.map((row) => row.typeID), [36, 35, 34]);
  assert.deepEqual(market.getCommodityBrowser({ category: "Ships" }).rows.map((row) => row.typeID), [587]);
  assert.equal(market.getCommodityBrowser({ search: "no such item" }).total, 0);

  // The zero-order feature as an explicit filter only.
  const noOrders = market.getCommodityBrowser({ noOrders: "1", limit: 100 });
  assert.equal(noOrders.filters.noOrders, true);
  assert.equal(noOrders.total, 3);
  assert.deepEqual(noOrders.rows.map((row) => row.typeID), [36, 44992, 587]);
  assert.match(noOrders.coverage.scope, /with no open buy or sell orders/);
  assert.deepEqual(Object.fromEntries(noOrders.facets.categories.map((category) => [category.name, category.count])),
    { "Commodities and components": 1, Materials: 1, Ships: 1 },
    "facet counts follow the explicit filter in the same snapshot, not a stale default");
  assert.deepEqual(market.getCommodityBrowser({ noOrders: "1", category: "4" }).rows.map((row) => row.typeID), [36]);
  assert.equal(market.getCommodityBrowser({ noOrders: "1", search: "Tritanium" }).total, 0);
  assert.equal(market.getCommodityBrowser({ orders: "none" }).total, 3, "orders=none is the same explicit filter");
  assert.equal(market.getCommodityBrowser({ noOrders: "0" }).total, 5, "a false flag keeps the all-items default");

  // Searching and paging again reuses the cached snapshots and the cached
  // SDE index: no per-item wallet or order reads, and no SDE rescan.
  const walletCalls = data.walletCalls;
  const economyCalls = data.economyCalls;
  assert.equal(walletCalls, 3, "one pass over the three pilot wallets built the trades snapshot");
  assert.equal(economyCalls, 5, "one pass over the bot and corporation owners built the orders snapshot");
  market.getCommodityBrowser({ search: "plex", limit: 5 });
  market.getMarketOverview({});
  market.getCommodityBrowser({ category: "Materials", noOrders: "1" });
  // A new bot order added after the snapshot was built must not leak into
  // the cached quotes until the orders snapshot refreshes.
  order(1001, { id: "S-late", bid: false, entered: 3, remaining: 3, price: 2, typeID: 36 });
  assert.equal(market.getCommodityBrowser({ search: "Mexallon" }).rows[0].bestAsk, null,
    "quotes come from the cached orders snapshot, not a live per-item read");
  assert.equal(data.walletCalls, walletCalls);
  assert.equal(data.economyCalls, economyCalls);
  assert.equal(data.sdeCalls, 1, "the SDE list was read once");
});

test("the overview totals recent trades, finds traded items with no sell order, and ranks only timed buy orders", () => {
  setup();
  order(1001, { id: "S-trit", bid: false, entered: 10, remaining: 10, price: 5, typeID: 34, ageMs: 2 * DAY_MS });
  order(1002, { id: "B-old", bid: true, entered: 10, remaining: 5, price: 4, typeID: 35, ageMs: 5 * DAY_MS });
  order(1002, { id: "B-new", bid: true, entered: 10, remaining: 10, price: 6, typeID: 35, ageMs: DAY_MS });
  order(1003, { id: "B-plex", bid: true, entered: 2, remaining: 2, price: 90, typeID: 44992, ageMs: 3 * DAY_MS });
  const untimed = data.orders.get(1001) || [];
  untimed.push({
    order_id: "B-unknown", bid: 1, station_id: 6001, type_id: 35, price: 3,
    vol_entered: 9, vol_remaining: 9, issued_at: "",
  });
  data.orders.set(1001, untimed);
  tx(1001, { id: 1101, typeID: 34, buyer: 9001, seller: 1001, quantity: 10, price: 5, atOffsetMs: -2 * 3_600_000 });
  tx(1001, { id: 1102, typeID: 34, buyer: 9001, seller: 1001, quantity: 5, price: 4, atOffsetMs: -2 * DAY_MS });
  tx(1002, { id: 1103, typeID: 36, buyer: 9001, seller: 1002, quantity: 7, price: 3, atOffsetMs: -3_600_000 });
  tx(1003, { id: 1104, typeID: 44992, buyer: 9001, seller: 1003, quantity: 2, price: 100, atOffsetMs: -3 * 3_600_000 });

  const overview = market.getMarketOverview({});
  assert.deepEqual(
    [overview.recentTrades.count, overview.recentTrades.volume, overview.recentTrades.value],
    [4, 24, 291],
  );
  assert.equal(overview.recentTrades.windowDays, 7);
  assert.deepEqual(
    [overview.last24Hours.count, overview.last24Hours.volume, overview.last24Hours.value],
    [3, 19, 271],
    "the two-day-old fill is in the window but not in the last 24 hours",
  );

  assert.deepEqual(overview.tradedWithoutSellOrders.map((row) => row.typeID), [36, 44992],
    "Tritanium traded too, but it has an open bot sell order");
  const [mexallon, plex] = overview.tradedWithoutSellOrders;
  assert.deepEqual([mexallon.volume, mexallon.value, mexallon.vwap, mexallon.buyOrderCount, mexallon.sellOrderCount],
    [7, 21, 3, 0, 0]);
  assert.equal(mexallon.categoryName, "Materials");
  assert.deepEqual([plex.volume, plex.value, plex.buyOrderCount], [2, 200, 1],
    "a PLEX buy order may be open even though no sell order is");
  assert.equal(plex.hasSellOrders, false);

  assert.deepEqual(overview.oldestUnfilledBuyOrders.map((row) => row.orderID), ["B-old", "B-plex", "B-new"]);
  assert.deepEqual(overview.oldestUnfilledBuyOrders.map((row) => row.ageMs), [5 * DAY_MS, 3 * DAY_MS, DAY_MS]);
  assert.equal(overview.oldestUnfilledBuyOrders[0].quantity, 5, "the partly filled buy still shows what remains");
  assert.equal(overview.counts.buyOrdersWithUnknownTime, 1);
  assert.equal(overview.counts.buyOrdersWithKnownTime, 3);
  assert.equal(overview.counts.openBuyOrders, 4, "the untimed buy is counted, just not ranked");
  assert.ok(!overview.oldestUnfilledBuyOrders.some((row) => row.orderID === "B-unknown"));
  assert.equal(overview.counts.openSellOrders, 1);
  assert.equal(overview.counts.tradedItems, 3);
  assert.equal(overview.counts.tradedItemsWithoutSellOrders, 2);
  assert.equal(overview.marketable.noOrderMarketableTypes, 2, "only Mexallon and the Rifter have no bot order");
  assert.equal(overview.marketable.unknownMarketableTypes, 1);

  const one = market.getMarketOverview({ limit: 1 });
  assert.equal(one.tradedWithoutSellOrders.length, 1);
  assert.deepEqual(one.oldestUnfilledBuyOrders.map((row) => row.orderID), ["B-old"]);
});

test("commodity detail reports SDE category and marketability, with unknown kept unknown", () => {
  setup();
  order(1001, { id: "S1", bid: false, entered: 10, remaining: 10, price: 5, typeID: 34 });
  const mexallon = market.getCommodityDetail({ typeID: 36 });
  assert.equal(mexallon.found, true);
  assert.equal(mexallon.item, "Mexallon", "named from the SDE, though no bot has traded or listed it");
  assert.equal(mexallon.categoryName, "Materials");
  assert.equal(mexallon.groupName, "Minerals");
  assert.equal(mexallon.marketGroupID, 1136);
  assert.equal(mexallon.marketable, true);
  assert.equal(mexallon.hasSellOrders, false);
  assert.equal(mexallon.hasBuyOrders, false);

  assert.equal(market.getCommodityDetail({ typeID: 999992 }).marketable, false, "a null market group is known unmarketable");
  assert.equal(market.getCommodityDetail({ typeID: 999993 }).marketable, null, "no market-group field is unknown");
  assert.equal(market.getCommodityDetail({ typeID: 999991 }).marketable, false, "unpublished is not marketable");

  const byName = market.getCommodityDetail({ item: "Mexallon" });
  assert.equal(byName.found, true, "the SDE index finds items no bot order or trade names");
  assert.equal(byName.typeID, 36);

  // Without a readable SDE list the browser and overview say unknown
  // (null counts) instead of reporting an empty market, and detail falls
  // back to the registry lookup.
  setup();
  data.sdeTypes = null;
  const browser = market.getCommodityBrowser({});
  assert.equal(browser.available, false);
  assert.deepEqual(browser.rows, []);
  assert.equal(browser.total, 0);
  assert.equal(browser.coverage.marketableTypes, null);
  assert.equal(browser.coverage.unknownMarketableTypes, null);
  const overview = market.getMarketOverview({});
  assert.equal(overview.marketable.available, false);
  assert.equal(overview.marketable.noOrderMarketableTypes, null);
  const detail = market.getCommodityDetail({ typeID: 34 });
  assert.equal(detail.found, true);
  assert.equal(detail.marketable, null, "the lookup record carries no market group, so this stays unknown");
  assert.equal(detail.categoryName, "Unknown category");
});

test("the board is served through the token-protected dashboard routes and stays read-only", async (t) => {
  setup();
  order(1001, { id: "S1", bid: false, entered: 10, remaining: 10, price: 5 });

  const { createPlayerBotAddonApiRuntime } = require(path.join(dir, "playerBotAddonApiRuntime.js"));
  const TOKEN = "market-dashboard-test-token-000000";
  const api = createPlayerBotAddonApiRuntime({
    host: "127.0.0.1", port: 0, token: TOKEN,
    playerBots: {}, autonomy: {}, configuration: { getSettings: () => ({}) }, director: {},
    dashboard: { getSnapshot: () => ({ generatedAt: "now" }) },
    logger: { info() {}, warn() {} },
    telemetry: { recordWork() {}, start() {}, stop() {} },
  });
  t.after(() => api.shutdown());
  await api.start();
  const base = `http://127.0.0.1:${api.getDiagnostics().port}`;
  assert.equal((await fetch(`${base}/v1/dashboard/market?view=sell`)).status, 401, "no token, no board");
  const listed = await fetch(`${base}/v1/dashboard/market?view=sell&limit=5`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(listed.status, 200);
  const listedBody = await listed.json();
  assert.equal(listedBody.total, 1);
  assert.equal(listedBody.rows[0].orderID, "S1");
  const commodity = await fetch(`${base}/v1/dashboard/market-commodity?typeID=34`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(commodity.status, 200);
  assert.equal((await commodity.json()).item, "Tritanium");
  const missing = await fetch(`${base}/v1/dashboard/market-commodity`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(missing.status, 400);
  assert.equal((await fetch(`${base}/v1/dashboard/market-commodities`)).status, 401, "the browser is token-protected too");
  assert.equal((await fetch(`${base}/v1/dashboard/market-overview`)).status, 401);
  const browser = await fetch(`${base}/v1/dashboard/market-commodities?search=mex&limit=5`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(browser.status, 200);
  const browserBody = await browser.json();
  assert.equal(browserBody.available, true);
  assert.deepEqual(browserBody.rows.map((row) => row.typeID), [36], "Mexallon is the search match");
  const tritBrowser = await fetch(`${base}/v1/dashboard/market-commodities?search=Tritanium`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const tritBody = await tritBrowser.json();
  assert.deepEqual(tritBody.rows.map((row) => row.typeID), [34], "items with bot orders are listed by default");
  assert.deepEqual([tritBody.rows[0].bestAsk, tritBody.rows[0].askQuantity, tritBody.rows[0].hasOrders], [5, 10, true]);
  const noOrdersBrowser = await fetch(`${base}/v1/dashboard/market-commodities?noOrders=1&limit=100`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const noOrdersBody = await noOrdersBrowser.json();
  assert.equal(noOrdersBody.filters.noOrders, true);
  assert.ok(!noOrdersBody.rows.some((row) => row.typeID === 34), "the explicit filter drops Tritanium, which has an order");
  const overviewResponse = await fetch(`${base}/v1/dashboard/market-overview?limit=3`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(overviewResponse.status, 200);
  const overviewBody = await overviewResponse.json();
  assert.equal(overviewBody.limit, 3);
  assert.equal(overviewBody.counts.openSellOrders, 1);
  assert.equal(overviewBody.recentTrades.count, 0);

  const { createDashboardServer } = require("../addons/playerbots/dashboard-server");
  const calls = [];
  const dashboard = createDashboardServer({
    host: "127.0.0.1", port: 0, token: TOKEN, apiURL: "http://evejs.invalid",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  await dashboard.start();
  t.after(() => dashboard.shutdown());
  const dashBase = `http://127.0.0.1:${dashboard.getDiagnostics().port}`;
  const proxied = await fetch(`${dashBase}/api/market?view=trades&station=Alpha&offset=30&limit=10`);
  assert.equal(proxied.status, 200);
  assert.match(calls[0].url, /^http:\/\/evejs\.invalid\/v1\/dashboard\/market\?/);
  assert.match(calls[0].url, /view=trades/);
  assert.match(calls[0].url, /station=Alpha/);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  const proxiedCommodity = await fetch(`${dashBase}/api/market-commodity?typeID=34`);
  assert.equal(proxiedCommodity.status, 200);
  assert.match(calls[1].url, /\/v1\/dashboard\/market-commodity\?typeID=34/);
  const proxiedBrowser = await fetch(`${dashBase}/api/market-commodities?search=mex&category=4&noOrders=1&offset=30&limit=10`);
  assert.equal(proxiedBrowser.status, 200);
  const browserCall = calls[calls.length - 1];
  assert.match(browserCall.url, /\/v1\/dashboard\/market-commodities\?/);
  assert.match(browserCall.url, /search=mex/);
  assert.match(browserCall.url, /category=4/);
  assert.match(browserCall.url, /noOrders=1/);
  assert.match(browserCall.url, /offset=30/);
  assert.equal(browserCall.init.headers.authorization, `Bearer ${TOKEN}`);
  const proxiedOverview = await fetch(`${dashBase}/api/market-overview?limit=5`);
  assert.equal(proxiedOverview.status, 200);
  assert.match(calls[calls.length - 1].url, /\/v1\/dashboard\/market-overview\?limit=5/);
  assert.equal((await fetch(`${dashBase}/api/market`, { method: "POST" })).status, 405, "the board has no writes");
  assert.equal((await fetch(`${dashBase}/api/market-commodity`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${dashBase}/api/market-commodities`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${dashBase}/api/market-overview`, { method: "POST" })).status, 405);

  const app = fs.readFileSync(path.join(__dirname, "../addons/playerbots/dashboard/js/app.js"), "utf8");
  assert.match(app, /view: "market"/);
  assert.match(app, /import \* as market from "\.\/view-market\.js"/);
  const view = fs.readFileSync(path.join(__dirname, "../addons/playerbots/dashboard/js/view-market.js"), "utf8");
  assert.match(view, /\/api\/market\?/);
  assert.match(view, /\/api\/market-commodity\?/);
  assert.match(view, /\/api\/market-commodities\?/);
  assert.match(view, /\/api\/market-overview\?/);
  assert.doesNotMatch(view, /postJSON|method:\s*"POST"/, "the Market page never writes");
  assert.match(view, /No open \$\{view\} orders/);
  assert.match(view, /commodity\//);
  assert.match(view, /"commodities"/, "the browser has its own tab");
  assert.match(view, /#industry/, "the detail and overview link on to Industry");
  assert.match(view, /backView\(\)/, "a commodity returns to the tab it was opened from");
  assert.match(view, /No open bot orders/, "the zero-order view is an explicit filter");
  assert.match(view, /commodityNoOrders/, "search, category, the no-orders filter and page are kept in state across a detail round trip");
  assert.match(view, /Bot best bid/);
  assert.match(view, /Bot best ask/);
  assert.doesNotMatch(view, /industryLink\(\)/, "no generic Industry link repeated on every browser row");
  assert.doesNotMatch(view, /Commodities with no bot orders|Every marketable item has an order|that no bot pilot or corporation is currently/, "no label still describes the browser as zero-order only");
});
