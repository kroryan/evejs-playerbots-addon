// Market: an overview (recent traded volume and value, items traded with
// no bot sell order open, the oldest unfilled buy orders), open buy and
// sell orders and completed wallet trades for the bot pilots and their
// corporations, a browser of all marketable SDE items (best bot bid/ask
// shown per item; "No open bot orders" is an optional filter), and one
// commodity's order-book depth. Read-only: nothing here places or changes
// an order. Trade price and volume figures are the bots' wallet fills;
// a listing alone is not a sale.

import { getJSON } from "./api.js";
import { $, coalesce, corpLogo, emptyState, esc, icon, num, pageHead, pager, skeleton, stat, when } from "./ui.js";

const tabs = { overview: "Overview", buy: "Buy orders", sell: "Sell orders", trades: "Trade history", commodities: "Commodities" };
const pageSize = 30;
const overviewSize = 10;
const state = {
  view: "buy", page: 0, search: "", station: "", corporation: "", item: "",
  commodityTypeID: 0,
  commoditySearch: "", commodityCategory: "", commodityPage: 0, commodityNoOrders: false,
};
const money = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const moneyCell = (value) => `${money.format(Number(value) || 0)} ISK`;
const hasFilters = () => Boolean(state.search || state.station || state.corporation || state.item);
const hasCommodityFilters = () => Boolean(state.commoditySearch || state.commodityCategory || state.commodityNoOrders);
const industryLink = (label = "Industry") => `<a href="#industry">${esc(label)}</a>`;
// Where a commodity's "Back" link returns to: the tab it was opened from,
// so the browser's search and page survive the round trip.
const backView = () => ["sell", "trades", "overview", "commodities"].includes(state.view) ? state.view : "buy";
const plainDate = (value) => { const at = Date.parse(value || ""); return Number.isFinite(at) ? new Date(at).toLocaleString() : ""; };

function tabsNav(view) {
  return `<nav class="tabs" aria-label="Market views">${Object.entries(tabs).map(([key, label]) =>
    `<a href="#market${key === "buy" ? "" : `/${key}`}"${key === view ? ' class="active" aria-current="page"' : ""}>${label}</a>`).join("")}</nav>`;
}

function partyCell(party) {
  if (!party) return "—";
  const parts = [];
  let logo = "";
  if (party.kind === "corporation") {
    logo = corpLogo(party.id, 14, "corp-logo inline");
    if (party.pilotName) parts.push(`via ${party.pilotName}`);
    parts.push("Corporation wallet");
  } else {
    logo = corpLogo(party.corporationID, 14, "corp-logo inline");
    if (party.corporationName) parts.push(`${party.corporationTicker ? `[${party.corporationTicker}] ` : ""}${party.corporationName}`);
    parts.push("Pilot");
  }
  if (party.bot) parts.push("Bot");
  return `<strong>${esc(party.name)}</strong><span class="sub">${logo}${esc(parts.filter(Boolean).join(" · "))}</span>`;
}

function itemCell(row) {
  return `<a href="#market/commodity/${row.typeID}"><strong>${esc(row.item)}</strong></a>`;
}

function tradesTable(rows) {
  return `<div class="table-wrap"><table>
    <thead><tr>
      <th scope="col">Traded</th><th scope="col">Item</th><th scope="col">Station</th>
      <th scope="col">Buyer</th><th scope="col">Seller</th>
      <th scope="col" class="num">Quantity</th><th scope="col" class="num">Unit price</th><th scope="col" class="num">Total</th>
    </tr></thead>
    <tbody>${rows.map((row) => `<tr>
      <td class="nowrap">${when(row.time) || "—"}</td>
      <td>${itemCell(row)}</td>
      <td>${esc(row.station)}</td>
      <td>${partyCell(row.buyer)}</td>
      <td>${partyCell(row.seller)}</td>
      <td class="num nowrap">${num(row.quantity)}</td>
      <td class="num nowrap">${moneyCell(row.price)}</td>
      <td class="num nowrap">${moneyCell(row.total ?? row.price * row.quantity)}</td>
    </tr>`).join("")}</tbody>
  </table></div>`;
}

function ordersTable(rows) {
  return `<div class="table-wrap"><table>
    <thead><tr>
      <th scope="col">Listed</th><th scope="col">Item</th><th scope="col">Station</th>
      <th scope="col">Placed by</th>
      <th scope="col" class="num">Remaining</th><th scope="col" class="num">Unit price</th>
    </tr></thead>
    <tbody>${rows.map((row) => `<tr>
      <td class="nowrap">${when(row.time) || "—"}</td>
      <td>${itemCell(row)}</td>
      <td>${esc(row.station)}</td>
      <td>${partyCell(row.owner)}</td>
      <td class="num nowrap">${num(row.quantity)}${row.enteredQuantity > row.quantity ? `<span class="sub">of ${num(row.enteredQuantity)} listed</span>` : ""}</td>
      <td class="num nowrap">${moneyCell(row.price)}</td>
    </tr>`).join("")}</tbody>
  </table></div>`;
}

function coverageLine(data) {
  const at = data.generatedAt ? new Date(data.generatedAt).toLocaleString() : "";
  if (data.view === "trades" && data.history) {
    const history = data.history;
    const span = `${new Date(history.from).toLocaleDateString()} to ${new Date(history.to).toLocaleDateString()}`;
    const seen = history.earliestAt
      ? `oldest trade shown ${new Date(history.earliestAt).toLocaleString()}`
      : "no trades in this period";
    return `<p class="muted panel-body">${esc(data.coverage?.scope || "Wallet trades")} · last ${num(history.windowDays)} days (${esc(span)}; ${esc(seen)}) · generated ${esc(at)}</p>`;
  }
  return `<p class="muted panel-body">${esc(data.coverage?.scope || "Open orders")} · generated ${esc(at)}</p>`;
}

function setFacetOptions(select, facets, current, allLabel) {
  if (!select) return;
  const options = [`<option value="">${esc(allLabel)}</option>`];
  for (const facet of facets || []) {
    const label = facet.ticker ? `[${facet.ticker}] ${facet.name}` : facet.name;
    options.push(`<option value="${esc(facet.name)}"${facet.name === current ? " selected" : ""}>${esc(label)}</option>`);
  }
  if (current && !(facets || []).some((facet) => facet.name === current)) {
    options.push(`<option value="${esc(current)}" selected>${esc(current)}</option>`);
  }
  select.innerHTML = options.join("");
  select.value = current || "";
}

const draw = coalesce(async () => {
  const panel = $("market-results");
  if (!panel) return;
  const { view, search, station, corporation, item, page } = state;
  const query = new URLSearchParams({ view, offset: page * pageSize, limit: pageSize });
  if (search) query.set("search", search);
  if (station) query.set("station", station);
  if (corporation) query.set("corporation", corporation);
  if (item) query.set("item", item);
  try {
    const data = await getJSON(`/api/market?${query}`);
    if (panel !== $("market-results") || view !== state.view || search !== state.search || page !== state.page) return;
    state.page = Math.floor((Number(data.offset) || 0) / pageSize);
    const form = $("market-search");
    if (form) {
      setFacetOptions(form.elements.station, data.facets?.stations, state.station, "All stations");
      setFacetOptions(form.elements.corporation, data.facets?.corporations, state.corporation, "All corporations");
    }
    let body;
    if (!data.rows.length) {
      const message = hasFilters()
        ? emptyState("briefcase", "No results match these filters", "Try clearing a filter.")
        : view === "trades"
          ? emptyState("briefcase", "No wallet trades in this period", "Completed fills by bot pilots and their corporations appear here; listings alone are not sales.")
          : emptyState("briefcase", `No open ${view} orders`, view === "buy" ? "Bot pilots and their corporations have no buy orders open right now." : "Bot pilots and their corporations have no sell orders open right now.");
      body = message;
    } else {
      body = view === "trades" ? tradesTable(data.rows) : ordersTable(data.rows);
    }
    panel.innerHTML = coverageLine(data) + body + (data.total > 0 ? pager(state.page, pageSize, data.total, "market") : "");
  } catch (error) {
    if (panel === $("market-results")) {
      panel.innerHTML = `<div class="panel-body"><div class="notice error" role="alert">${esc(error.message)}</div></div>`;
    }
  }
});

function tradedWithoutSellTable(rows) {
  return `<div class="table-wrap"><table>
    <thead><tr>
      <th scope="col">Item</th><th scope="col">Category</th><th scope="col">Last trade</th>
      <th scope="col" class="num">Trades</th><th scope="col" class="num">Volume</th>
      <th scope="col" class="num">Value</th><th scope="col" class="num">VWAP</th><th scope="col" class="num">Buy orders</th>
    </tr></thead>
    <tbody>${rows.map((row) => `<tr>
      <td>${itemCell(row)}</td>
      <td>${esc(row.categoryName || "Unknown category")}</td>
      <td class="nowrap">${when(row.lastAt) || "—"}</td>
      <td class="num nowrap">${num(row.count)}</td>
      <td class="num nowrap">${num(row.volume)}</td>
      <td class="num nowrap">${moneyCell(row.value)}</td>
      <td class="num nowrap">${row.vwap === null || row.vwap === undefined ? "—" : moneyCell(row.vwap)}</td>
      <td class="num nowrap">${num(row.buyOrderCount)}</td>
    </tr>`).join("")}</tbody>
  </table></div>`;
}

const drawOverview = coalesce(async () => {
  const panel = $("market-overview-results");
  if (!panel) return;
  try {
    const data = await getJSON(`/api/market-overview?limit=${overviewSize}`);
    if (panel !== $("market-overview-results") || state.view !== "overview") return;
    const recent = data.recentTrades || {};
    const last24 = data.last24Hours || {};
    const counts = data.counts || {};
    const windowDays = num(recent.windowDays);
    const tradedRows = data.tradedWithoutSellOrders || [];
    const oldestRows = data.oldestUnfilledBuyOrders || [];
    const unknownBuys = Number(counts.buyOrdersWithUnknownTime) || 0;
    const marketable = data.marketable || {};
    const marketableLine = marketable.available === false
      ? "Marketable SDE item count unknown (the SDE list is unavailable)"
      : `${num(marketable.noOrderMarketableTypes)} of ${num(marketable.marketableTypes)} marketable SDE items have no bot orders${Number(marketable.unknownMarketableTypes) ? ` · ${num(marketable.unknownMarketableTypes)} published types excluded as unknown` : ""}`;
    panel.innerHTML = `
      <div class="stats">
        ${stat("Traded value", moneyCell(recent.value), `${num(recent.count)} wallet trades in the last ${windowDays} days`)}
        ${stat("Traded volume", `${num(recent.volume)} units`, recent.latestAt ? `Last trade ${plainDate(recent.latestAt)}` : "No trades in this period")}
        ${stat("Last 24 hours", moneyCell(last24.value), `${num(last24.count)} trades · ${num(last24.volume)} units`)}
        ${stat("Traded with no sell order", num(counts.tradedItemsWithoutSellOrders), `of ${num(counts.tradedItems)} items traded in the window`)}
      </div>
      <div class="panel"><div class="panel-head"><h2>${icon("history")}Recently traded items with no bot sell order</h2>
        <p>Bot wallet trades in the last ${esc(windowDays)} days; a buy order may still be open. ${industryLink("Open Industry")}</p></div>
        ${tradedRows.length
          ? tradedWithoutSellTable(tradedRows)
          : emptyState("history", recent.count ? "Every traded item has a sell order" : "No wallet trades in this period",
            recent.count ? "Each item traded in this period has an open bot sell order." : "No completed fill was recorded in a bot or bot-corporation wallet in this period.")}
      </div>
      <div class="panel"><div class="panel-head"><h2>${icon("briefcase")}Oldest unfilled buy orders</h2>
        <p>Open bot buy orders with a known listing time, oldest first.</p></div>
        ${oldestRows.length
          ? ordersTable(oldestRows)
          : emptyState("briefcase", Number(counts.openBuyOrders) ? "No buy order has a known listing time" : "No open buy orders",
            Number(counts.openBuyOrders) ? "Open buy orders exist, but none carries a listing time to rank by." : "Bot pilots and their corporations have no buy orders open right now.")}
        ${unknownBuys ? `<p class="muted panel-body">${num(unknownBuys)} open buy order${unknownBuys === 1 ? "" : "s"} ha${unknownBuys === 1 ? "s" : "ve"} no known listing time and ${unknownBuys === 1 ? "is" : "are"} not ranked here (unknown, not newest).</p>` : ""}
      </div>
      <p class="muted panel-body">${esc(data.coverage?.orders?.scope || "Open bot orders")} · ${esc(data.coverage?.trades?.scope || "Bot wallet trades")} · ${esc(marketableLine)} · generated ${esc(data.generatedAt ? new Date(data.generatedAt).toLocaleString() : "")}</p>`;
  } catch (error) {
    if (panel === $("market-overview-results")) {
      panel.innerHTML = `<div class="panel-body"><div class="notice error" role="alert">${esc(error.message)}</div></div>`;
    }
  }
});

const quoteCell = (price, quantity, orders) => price === null || price === undefined
  ? "—"
  : `${moneyCell(price)}<span class="sub">${num(quantity)} units · ${num(orders)} order${orders === 1 ? "" : "s"}</span>`;

function commoditiesTable(rows, windowDays) {
  return `<div class="table-wrap"><table>
    <thead><tr>
      <th scope="col">Item</th><th scope="col">Category</th><th scope="col">Group</th>
      <th scope="col" class="num">Bot best bid</th><th scope="col" class="num">Bot best ask</th>
      <th scope="col">Trades, last ${esc(num(windowDays))}d</th>
      <th scope="col" class="num">Volume</th><th scope="col" class="num">Value</th>
    </tr></thead>
    <tbody>${rows.map((row) => {
      const trades = row.recentTrades || {};
      return `<tr>
        <td>${itemCell(row)}</td>
        <td>${esc(row.categoryName || "Unknown category")}</td>
        <td>${esc(row.groupName || "Unknown group")}</td>
        <td class="num nowrap">${quoteCell(row.bestBid, row.bidQuantity, row.bidOrders)}</td>
        <td class="num nowrap">${quoteCell(row.bestAsk, row.askQuantity, row.askOrders)}</td>
        <td class="nowrap">${trades.count ? `${num(trades.count)} · ${when(trades.lastAt) || "—"}` : "None"}</td>
        <td class="num nowrap">${num(trades.volume)}</td>
        <td class="num nowrap">${moneyCell(trades.value)}</td>
      </tr>`;
    }).join("")}</tbody>
  </table></div>`;
}

function setCategoryOptions(select, categories, current) {
  if (!select) return;
  const options = [`<option value="">All categories</option>`];
  for (const category of categories || []) {
    options.push(`<option value="${esc(category.id)}"${String(category.id) === String(current) && current !== "" ? " selected" : ""}>${esc(category.name)} (${num(category.count)})</option>`);
  }
  if (current !== "" && current !== null && current !== undefined
    && !(categories || []).some((category) => String(category.id) === String(current))) {
    options.push(`<option value="${esc(current)}" selected>Category ${esc(current)}</option>`);
  }
  select.innerHTML = options.join("");
  select.value = current || "";
}

function commoditiesCoverage(data) {
  const coverage = data.coverage || {};
  const checked = coverage.marketableTypes === null || coverage.marketableTypes === undefined
    ? "Marketable type count unknown"
    : `${num(coverage.marketableTypes)} marketable types checked`;
  const noOrders = coverage.noOrderMarketableTypes === null || coverage.noOrderMarketableTypes === undefined
    ? ""
    : ` · ${num(coverage.noOrderMarketableTypes)} of ${num(coverage.marketableTypes)} have no bot orders`;
  const unknown = Number(coverage.unknownMarketableTypes)
    ? ` · ${num(coverage.unknownMarketableTypes)} published types have no market group in the SDE record and are excluded as unknown`
    : "";
  return `<p class="muted panel-body">${esc(coverage.scope || "Published marketable SDE items")} · ${esc(checked)}${esc(noOrders)}${esc(unknown)} · generated ${esc(data.generatedAt ? new Date(data.generatedAt).toLocaleString() : "")}</p>`;
}

const drawBrowser = coalesce(async () => {
  const panel = $("market-commodities-results");
  if (!panel) return;
  const { commoditySearch, commodityCategory, commodityPage, commodityNoOrders } = state;
  const query = new URLSearchParams({ offset: commodityPage * pageSize, limit: pageSize });
  if (commoditySearch) query.set("search", commoditySearch);
  if (commodityCategory) query.set("category", commodityCategory);
  if (commodityNoOrders) query.set("noOrders", "1");
  try {
    const data = await getJSON(`/api/market-commodities?${query}`);
    if (panel !== $("market-commodities-results") || state.view !== "commodities"
      || commoditySearch !== state.commoditySearch || commodityCategory !== state.commodityCategory
      || commodityNoOrders !== state.commodityNoOrders
      || commodityPage !== state.commodityPage) return;
    state.commodityPage = Math.floor((Number(data.offset) || 0) / pageSize);
    const form = $("market-commodities-search");
    if (form) setCategoryOptions(form.elements.category, data.facets?.categories, state.commodityCategory);
    let body;
    if (!data.available) {
      body = emptyState("briefcase", "Marketable item list unavailable", "The local SDE item list could not be read, so marketable items cannot be listed. That is unknown, not an empty market.");
    } else if (!data.rows.length) {
      body = hasCommodityFilters()
        ? emptyState("briefcase", "No commodities match these filters", "Try clearing the search, category or No open bot orders filter.")
        : emptyState("briefcase", "No marketable items", "The local SDE item list has no published marketable types.");
    } else {
      body = commoditiesTable(data.rows, data.history?.windowDays);
    }
    panel.innerHTML = commoditiesCoverage(data) + body + (data.total > 0 ? pager(state.commodityPage, pageSize, data.total, "commodities") : "");
  } catch (error) {
    if (panel === $("market-commodities-results")) {
      panel.innerHTML = `<div class="panel-body"><div class="notice error" role="alert">${esc(error.message)}</div></div>`;
    }
  }
});

function depthTable(levels, emptyText) {
  if (!levels.length) return emptyState("briefcase", emptyText, "");
  return `<div class="table-wrap"><table>
    <thead><tr><th scope="col" class="num">Unit price</th><th scope="col" class="num">Quantity</th><th scope="col" class="num">Orders</th></tr></thead>
    <tbody>${levels.map((level) => `<tr>
      <td class="num nowrap">${moneyCell(level.price)}</td>
      <td class="num nowrap">${num(level.quantity)}</td>
      <td class="num nowrap">${num(level.orders)}</td>
    </tr>`).join("")}</tbody>
  </table></div>`;
}

async function drawCommodity(ctx, typeID) {
  // Station/corporation filters belong to the order and trade lists. From
  // the Commodities browser (or Overview) the detail shows every open bot
  // order, matching the row's bot best bid/ask, not a stale list filter.
  const useListFilters = !["commodities", "overview"].includes(state.view);
  const station = useListFilters ? state.station : "";
  const corporation = useListFilters ? state.corporation : "";
  const query = new URLSearchParams({ typeID: String(typeID) });
  if (station) query.set("station", station);
  if (corporation) query.set("corporation", corporation);
  try {
    const data = await getJSON(`/api/market-commodity?${query}`);
    if (state.commodityTypeID !== typeID) return;
    const trades = data.trades || {};
    const history = data.history || {};
    const scope = [
      data.coverage?.orders?.scope,
      data.coverage?.trades?.scope,
    ].filter(Boolean).join(" · ");
    const historyLine = history.from
      ? `Wallet trades: last ${num(history.windowDays)} days, ${new Date(history.from).toLocaleDateString()} to ${new Date(history.to).toLocaleDateString()}${history.earliestAt ? `; oldest trade shown ${new Date(history.earliestAt).toLocaleString()}` : "; no trades in this period"}.`
      : "";
    const filtered = station || corporation
      ? `<p class="muted">Filtered by ${[station && `station ${station}`, corporation && `corporation ${corporation}`].filter(Boolean).join(" · ")}. <button class="btn small" type="button" data-market-clear>Clear filters</button></p>`
      : "";
    const marketableNote = data.marketable === true
      ? "Marketable in the local SDE"
      : data.marketable === false
        ? "Not marketable in the local SDE"
        : "Marketability unknown in the local SDE record";
    const sdeLine = `<p class="muted">${esc(data.categoryName || "Unknown category")} · ${esc(data.groupName || "Unknown group")} · ${esc(marketableNote)}</p>`;
    $("view").innerHTML = `
      <p><a href="#market/${backView()}">${icon("arrow-left")} Back to Market</a></p>
      ${pageHead("briefcase", esc(data.item || "Commodity"), "Open bot orders and bot wallet trades for this item.", `<a class="btn ghost" href="#industry">Industry</a>`)}
      ${sdeLine}
      ${filtered}
      <div class="stats">
        ${stat("Best bid", data.bestBid === null || data.bestBid === undefined ? "No buy orders" : moneyCell(data.bestBid), `${num(data.bidOrders)} buy order${data.bidOrders === 1 ? "" : "s"}`)}
        ${stat("Best ask", data.bestAsk === null || data.bestAsk === undefined ? "No sell orders" : moneyCell(data.bestAsk), `${num(data.askOrders)} sell order${data.askOrders === 1 ? "" : "s"}`)}
        ${stat("Stock listed", `${num(data.askQuantity)} units`, "Total quantity on open sell orders")}
        ${stat("Bid quantity", `${num(data.bidQuantity)} units`, data.spread === null ? "No two-sided market" : `Spread ${moneyCell(data.spread)} (${num(data.spreadPercent)}%)`)}
        ${stat("Traded volume", `${num(trades.volume)} units`, `${num(trades.count)} wallet trades in the period${trades.vwap ? ` · VWAP ${moneyCell(trades.vwap)}` : ""}`)}
        ${stat("Last trade", trades.lastPrice ? moneyCell(trades.lastPrice) : "None in this period", trades.lastAt ? new Date(trades.lastAt).toLocaleString() : "Listings are not sales")}
      </div>
      <div class="panel"><div class="panel-head"><h2>${icon("briefcase")}Sell orders, lowest ask first</h2>
        <p>${num(data.askQuantity)} units listed.</p></div>
        ${depthTable(data.depth?.asks || [], "No sell orders")}
      </div>
      <div class="panel"><div class="panel-head"><h2>${icon("briefcase")}Buy orders, highest bid first</h2>
        <p>${num(data.bidQuantity)} units wanted.</p></div>
        ${depthTable(data.depth?.bids || [], "No buy orders")}
      </div>
      <div class="panel"><div class="panel-head"><h2>${icon("history")}Recent wallet trades</h2>
        <p>${esc(historyLine)}${scope ? ` ${esc(scope)}.` : ""}</p></div>
        ${(data.recentTrades || []).length
          ? tradesTable(data.recentTrades)
          : emptyState("history", "No wallet trades in this period", "No completed fill for this item was recorded in a bot or bot-corporation wallet. Open listings do not count as sales.")}
        <p class="muted panel-body">${num(trades.volume)} units for ${moneyCell(trades.value)} in the window${trades.high ? ` · high ${moneyCell(trades.high)} · low ${moneyCell(trades.low)}` : ""}.</p>
      </div>`;
    if (ctx?.setCrumbs) ctx.setCrumbs([{ label: "Market", href: "#market" }, { label: data.item || "Commodity" }]);
    const clear = $("view").querySelector("[data-market-clear]");
    if (clear) clear.addEventListener("click", () => {
      state.search = ""; state.station = ""; state.corporation = ""; state.item = ""; state.page = 0;
      location.hash = "#market";
    });
  } catch (error) {
    if (state.commodityTypeID !== typeID) return;
    $("view").innerHTML = `<div class="notice error" role="alert">${esc(error.message)}</div>`;
  }
}

export async function render(ctx) {
  const param = String(ctx.param || "");
  if (param.startsWith("commodity/")) {
    const typeID = Math.trunc(Number(param.slice("commodity/".length).split("/")[0]) || 0);
    if (typeID > 0) {
      state.commodityTypeID = typeID;
      await drawCommodity(ctx, typeID);
      return;
    }
  }
  state.commodityTypeID = 0;
  const view = ["sell", "trades", "overview", "commodities"].includes(param) ? param : "buy";
  const viewChanged = view !== state.view;
  if (viewChanged) state.page = 0;
  state.view = view;
  if (view === "overview") {
    if (ctx.fresh || !$("market-overview-results")) {
      $("view").innerHTML = `${pageHead("briefcase", "Market", "Recent traded volume and value, items traded with no bot sell order, and the oldest unfilled buy orders.")}
        ${tabsNav(view)}
        <div id="market-overview-results">${skeleton(3)}</div>`;
    }
    await drawOverview();
    return;
  }
  if (view === "commodities") {
    if (ctx.fresh || !$("market-commodities-results")) {
      $("view").innerHTML = `${pageHead("briefcase", "Market", "All marketable items from the local SDE list. Bot best bid and ask are from open orders of bot pilots and their corporations only.")}
        ${tabsNav(view)}
        <section class="panel" aria-label="Commodities">
          <div class="panel-head">
            <form class="toolbar" id="market-commodities-search">
              <input class="field" type="search" name="search" maxlength="80" aria-label="Search commodities by item, group, category or type ID"
                placeholder="Item, group, category or type ID" value="${esc(state.commoditySearch)}">
              <select class="field" name="category" aria-label="Filter by category"><option value="">All categories</option></select>
              <label class="check"><input type="checkbox" name="noOrders"${state.commodityNoOrders ? " checked" : ""}> No open bot orders</label>
              <button class="btn" type="submit">Search</button>
              <button class="btn ghost" type="button" data-commodities-reset>Reset</button>
            </form>
          </div>
          <div id="market-commodities-results">${skeleton(3)}</div>
        </section>`;
      const form = $("market-commodities-search");
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        state.commoditySearch = String(fields.get("search") || "").trim();
        state.commodityCategory = String(fields.get("category") || "").trim();
        state.commodityNoOrders = fields.get("noOrders") === "on";
        state.commodityPage = 0;
        void drawBrowser();
      });
      form.querySelector("[data-commodities-reset]").addEventListener("click", () => {
        state.commoditySearch = ""; state.commodityCategory = ""; state.commodityPage = 0; state.commodityNoOrders = false;
        // form.reset() restores the values the form was built with, which
        // may be a preserved search from before a detail round trip.
        form.elements.search.value = "";
        form.elements.category.value = "";
        form.elements.noOrders.checked = false;
        void drawBrowser();
      });
      $("market-commodities-results").addEventListener("click", (event) => {
        const button = event.target.closest("[data-page^='commodities:']");
        if (button && !button.disabled) {
          state.commodityPage = Math.max(0, state.commodityPage + (button.dataset.page === "commodities:prev" ? -1 : 1));
          void drawBrowser();
        }
      });
    }
    await drawBrowser();
    return;
  }
  if (ctx.fresh || !$("market-results")) {
    $("view").innerHTML = `${pageHead("briefcase", "Market", "Open orders and completed wallet trades for bot pilots and their corporations.")}
      ${tabsNav(view)}
      <section class="panel" aria-label="${tabs[view]}">
        <div class="panel-head">
          <form class="toolbar" id="market-search">
            <input class="field" type="search" name="search" maxlength="80" aria-label="Search by item, station, pilot or corporation"
              placeholder="Item, station, pilot or corporation" value="${esc(state.search)}">
            <input class="field" type="search" name="item" maxlength="80" aria-label="Filter by item"
              placeholder="Item" value="${esc(state.item)}">
            <select class="field" name="station" aria-label="Filter by station"><option value="">All stations</option></select>
            <select class="field" name="corporation" aria-label="Filter by corporation"><option value="">All corporations</option></select>
            <button class="btn" type="submit">Search</button>
            <button class="btn ghost" type="button" data-market-reset>Reset</button>
          </form>
        </div>
        <div id="market-results">${skeleton(3)}</div>
      </section>`;
    const form = $("market-search");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      state.search = String(fields.get("search") || "").trim();
      state.item = String(fields.get("item") || "").trim();
      state.station = String(fields.get("station") || "").trim();
      state.corporation = String(fields.get("corporation") || "").trim();
      state.page = 0;
      void draw();
    });
    form.querySelector("[data-market-reset]").addEventListener("click", () => {
      state.search = ""; state.item = ""; state.station = ""; state.corporation = ""; state.page = 0;
      // Clear explicitly: form.reset() would restore preserved values.
      form.elements.search.value = "";
      form.elements.item.value = "";
      form.elements.station.value = "";
      form.elements.corporation.value = "";
      void draw();
    });
    $("market-results").addEventListener("click", (event) => {
      const button = event.target.closest("[data-page^='market:']");
      if (button && !button.disabled) {
        state.page = Math.max(0, state.page + (button.dataset.page === "market:prev" ? -1 : 1));
        void draw();
      }
    });
  }
  await draw();
}
