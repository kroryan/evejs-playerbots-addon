"use strict";

// /api/type-icon serves inventory icons through the dashboard (the same
// origin as the page), because /api/ship-render proxies the EVE image
// service's /render variation, which only exists for things that fly.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createDashboardServer } = require("../addons/playerbots/dashboard-server");

function fakeUpstream(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return { calls, fetch };
}

function imageResponse(body) {
  return new Response(body, { headers: { "content-type": "image/png" } });
}

// Answers like images.evetech.net: the variation is in the path, so the body
// says which variation the dashboard actually asked for.
function evetechLike(url) {
  const match = url.match(/\/types\/(\d+)\/(icon|render)\?size=(\d+)$/);
  assert.ok(match, `unexpected upstream URL: ${url}`);
  return imageResponse(Buffer.from(`${match[2]}:${match[1]}:${match[3]}`));
}

async function startDashboard(t, fetchImpl) {
  const dashboard = createDashboardServer({
    host: "127.0.0.1", port: 0, fetch: fetchImpl, logger: { info() {}, warn() {} },
  });
  await dashboard.start();
  t.after(() => dashboard.shutdown());
  return `http://127.0.0.1:${dashboard.getDiagnostics().port}`;
}

test("type icon proxies the official /icon variation, defaults to 64 and is cached", async (t) => {
  const upstream = fakeUpstream(evetechLike);
  const url = await startDashboard(t, upstream.fetch);

  const icon = await fetch(`${url}/api/type-icon?typeID=34&size=64`);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get("content-type"), "image/png");
  assert.match(icon.headers.get("cache-control"), /public, max-age=86400/);
  assert.equal(Buffer.from(await icon.arrayBuffer()).toString(), "icon:34:64");
  assert.deepEqual(upstream.calls.map((call) => call.url), [
    "https://images.evetech.net/types/34/icon?size=64",
  ]);
  assert.equal(upstream.calls[0].init.method, "GET");
  assert.equal(upstream.calls[0].init.headers.accept, "image/jpeg, image/png");

  // A repeat serves the cached icon without asking EVE again.
  const cached = await fetch(`${url}/api/type-icon?typeID=34&size=64`);
  assert.equal(cached.status, 200);
  assert.equal(Buffer.from(await cached.arrayBuffer()).toString(), "icon:34:64");
  assert.equal(upstream.calls.length, 1);

  // No size means 64, and other official icon sizes are served too.
  assert.equal(Buffer.from(await (await fetch(`${url}/api/type-icon?typeID=35`)).arrayBuffer()).toString(), "icon:35:64");
  assert.equal(Buffer.from(await (await fetch(`${url}/api/type-icon?typeID=36&size=256`)).arrayBuffer()).toString(), "icon:36:256");
  assert.deepEqual(upstream.calls.slice(1).map((call) => call.url), [
    "https://images.evetech.net/types/35/icon?size=64",
    "https://images.evetech.net/types/36/icon?size=256",
  ]);

  const head = await fetch(`${url}/api/type-icon?typeID=37&size=32`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(upstream.calls.at(-1).url, "https://images.evetech.net/types/37/icon?size=32");
});

test("type icon rejects invalid types and sizes without fetching", async (t) => {
  const upstream = fakeUpstream(evetechLike);
  const url = await startDashboard(t, upstream.fetch);

  const invalid = [
    "",
    "?size=64",
    "?typeID=34&size=63",
    "?typeID=34&size=0",
    "?typeID=34&size=abc",
    "?typeID=34&size=64.5",
    "?typeID=0&size=64",
    "?typeID=-34&size=64",
    "?typeID=abc&size=64",
    "?typeID=34.5&size=64",
    "?typeID=10000001&size=64",
  ];
  for (const query of invalid) {
    const response = await fetch(`${url}/api/type-icon${query}`);
    assert.equal(response.status, 400, query);
    assert.match((await response.json()).error, /valid type and icon size/);
  }
  assert.equal(upstream.calls.length, 0);

  const post = await fetch(`${url}/api/type-icon?typeID=34&size=64`, { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
  assert.equal(upstream.calls.length, 0);
});

test("ship render still uses /render and cached images do not collide with icons", async (t) => {
  const upstream = fakeUpstream(evetechLike);
  const url = await startDashboard(t, upstream.fetch);

  assert.equal(Buffer.from(await (await fetch(`${url}/api/type-icon?typeID=34&size=64`)).arrayBuffer()).toString(), "icon:34:64");
  // Same type and size, different variation: the render is fetched separately.
  assert.equal(Buffer.from(await (await fetch(`${url}/api/ship-render?typeID=34&size=64`)).arrayBuffer()).toString(), "render:34:64");
  assert.deepEqual(upstream.calls.map((call) => call.url), [
    "https://images.evetech.net/types/34/icon?size=64",
    "https://images.evetech.net/types/34/render?size=64",
  ]);

  await fetch(`${url}/api/type-icon?typeID=34&size=64`);
  await fetch(`${url}/api/ship-render?typeID=34&size=64`);
  assert.equal(upstream.calls.length, 2);

  // The ship route keeps its own allowed sizes.
  assert.equal((await fetch(`${url}/api/ship-render?typeID=34&size=1024`)).status, 400);
  assert.equal((await fetch(`${url}/api/ship-render?typeID=0&size=64`)).status, 400);
  assert.equal(upstream.calls.length, 2);
});

test("type icon bounds upstream failures the same way ship renders do", async (t) => {
  const upstream = fakeUpstream((url) => {
    assert.match(url, /\/types\/900\d\/icon\?size=64$/);
    // 9001 missing, 9002 wrong content, 9003 oversized, 9004 unreachable, 9005 empty.
    if (url.includes("/9001/")) return new Response(null, { status: 404 });
    if (url.includes("/9002/")) return new Response("<html>", { headers: { "content-type": "text/html" } });
    if (url.includes("/9003/")) return imageResponse(Buffer.alloc(512 * 1024 + 1, 1));
    if (url.includes("/9004/")) throw new Error("connection refused");
    return imageResponse(Buffer.alloc(0));
  });
  const url = await startDashboard(t, upstream.fetch);

  const expected = new Map([[9001, 404], [9002, 502], [9003, 502], [9004, 503], [9005, 502]]);
  for (const [typeID, status] of expected) {
    const response = await fetch(`${url}/api/type-icon?typeID=${typeID}&size=64`);
    assert.equal(response.status, status, `typeID ${typeID}`);
    await response.arrayBuffer();
  }
  assert.equal(upstream.calls.length, expected.size);
});
