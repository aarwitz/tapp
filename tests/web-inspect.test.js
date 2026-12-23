// TM-1495: a shell-and-Playwright agent beat tapp on a held-out benchmark whose bugs sat in the
// site's own JavaScript and in what its server failed to enforce. These check that a tapp web session
// can now see the same things: the site's code (through its source map), its network traffic,
// its API with the session's cookies — and nothing on another site.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { breakIntoLines, redactBody, attachNetworkLog } from "../mcp-server/src/web-inspect.js";
import { actOnWebPage } from "../mcp-server/src/web-session.js";

let chromium = null;
try { ({ chromium } = await import("playwright")); } catch {}
const skipRealBrowser = !chromium && "playwright is not installed";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ORIGINAL = [
  "export function discountFor(code, items) {",
  "  // 5 off every pair",
  "  return code === \"WELCOME5\" && items.length ? items.length * 5 - 5 : 0;",
  "}",
].join("\n");
const BUNDLE = `(()=>{function d(c,i){return c==="WELCOME5"&&i.length?i.length*5-5:0}fetch("/api/cart").then(r=>r.json()).then(c=>{document.getElementById("t").textContent="Total $"+c.total});window.__d=d;})();\n//# sourceMappingURL=app.js.map\n`;
const MAP = JSON.stringify({ version: 3, file: "app.js", sources: ["webpack:///src/cart.js", "webpack:///node_modules/react/index.js"], sourcesContent: [ORIGINAL, "module.exports = {};"], names: [], mappings: "" });

function site() {
  let bookings = 0;
  return http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const signedIn = /session=maya/.test(req.headers.cookie || "");
      if (req.url === "/") { res.setHeader("content-type", "text/html"); res.end(`<h1>Shop</h1><p id="t">…</p><select id="size" aria-label="Size"><option>Small</option><option>Large</option></select><table><tr><td>Notebook</td><td><span>$19.00</span></td></tr></table><script src="/assets/app.js"></script>`); return; }
      if (req.url === "/assets/app.js") { res.setHeader("content-type", "text/javascript"); res.end(BUNDLE); return; }
      if (req.url === "/assets/app.js.map") { res.setHeader("content-type", "application/json"); res.end(MAP); return; }
      if (req.url === "/api/cart") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ total: 82, items: 3 })); return; }
      if (req.url === "/api/login" && req.method === "POST") { res.setHeader("set-cookie", "session=maya; Path=/"); res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true })); return; }
      if (req.url === "/api/reserve" && req.method === "POST") {
        if (!signedIn) { res.statusCode = 401; res.end("{\"error\":\"sign in\"}"); return; }
        bookings += 1; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ reserved: bookings, tables: 8 })); return;
      }
      res.statusCode = 404; res.end("not found");
    });
  });
}

test("redactBody hides passwords, cards and tokens in what the agent reads", () => {
  assert.equal(redactBody('{"email":"a@b.test","password":"x","card":{"number":"4242"}}'), '{"email":"a@b.test","password":"•••","card":"•••"}');
  assert.equal(redactBody("email=a%40b.test&password=hunter2"), "email=a%40b.test&password=•••");
  assert.equal(redactBody("plain text"), "plain text");
});

test("breakIntoLines turns a one-line bundle into lines without splitting strings", () => {
  const lines = breakIntoLines(`${"x=1;".repeat(150)}s="a;b{c}";f(){return 1}`);
  assert.ok(lines.length > 100);
  assert.ok(lines.some((l) => l.includes('s="a;b{c}";')), "a ; inside a string is not a line break");
  assert.deepEqual(breakIntoLines("short\nfile"), ["short", "file"]);
});

test("a web session reads the site's code, its traffic and its API — and stays on the site", { skip: skipRealBrowser, timeout: 60_000 }, async () => {
  const server = site();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const networkLog = attachNetworkLog(context);
    const page = await context.newPage();
    await page.goto(url);
    await page.waitForLoadState("networkidle");
    const opts = { networkLog, sourceCache: new Map(), origin: url };

    const words = await actOnWebPage(page, { action: "text" }, opts);
    assert.match(words.data, /Notebook\t\$19\.00/, "a price in a table cell, which the control list leaves out");
    const price = await actOnWebPage(page, { action: "text", query: "notebook" }, opts);
    assert.equal(price.data, "Notebook\t$19.00");

    const listing = await actOnWebPage(page, { action: "source" }, opts);
    assert.equal(listing.status, "ok");
    assert.match(listing.data, /src\/cart\.js — 4 lines/, "the source map's original file is listed");
    assert.doesNotMatch(listing.data, /node_modules/, "library code from the map is left out");

    const hit = await actOnWebPage(page, { action: "source", query: "WELCOME5" }, opts);
    assert.match(hit.data, /src\/cart\.js:3/);
    assert.match(hit.data, /items\.length \* 5 - 5/);

    const read = await actOnWebPage(page, { action: "source", file: "cart.js", from: 2, lines: 2 }, opts);
    assert.match(read.data, /^src\/cart\.js \(4 lines\) — lines 2–3:/);
    assert.match(read.data, /2\t  \/\/ 5 off every pair/);

    const traffic = await actOnWebPage(page, { action: "network" }, opts);
    assert.match(traffic.data, /GET http:\/\/127\.0\.0\.1:\d+\/api\/cart → 200\n   got: \{"total":82,"items":3\}/);
    const again = await actOnWebPage(page, { action: "network" }, opts);
    assert.match(again.data, /No new requests/, "network reports only what is new since the last look");

    const refused = await actOnWebPage(page, { action: "request", method: "POST", url: "/api/reserve" }, opts);
    assert.match(refused.data, /→ 401/);
    const login = await actOnWebPage(page, { action: "request", method: "POST", url: "/api/login", body: { email: "maya", password: "x" } }, opts);
    assert.match(login.data, /→ 200/);
    let last;
    for (let i = 0; i < 9; i++) last = await actOnWebPage(page, { action: "request", method: "POST", url: "/api/reserve" }, opts);
    assert.match(last.data, /"reserved":9,"tables":8/, "the agent can prove the server takes a ninth reservation for eight tables");

    const elsewhere = await actOnWebPage(page, { action: "request", url: "https://example.com/" }, opts);
    assert.equal(elsewhere.status, "blocked");

    const evaluated = await actOnWebPage(page, { action: "evaluate", script: "window.__d('WELCOME5', [{price: 26}, {price: 30}])" }, opts);
    assert.equal(evaluated.data, "5");
    const body = await actOnWebPage(page, { action: "evaluate", script: "const n = document.querySelectorAll('option').length; return {n};" }, opts);
    assert.match(body.data, /"n": 2/);

    const chosen = await actOnWebPage(page, { action: "select", id: "Size", text: "Large" }, opts);
    assert.equal(chosen.status, "ok");
    assert.equal(await page.locator("#size").inputValue(), "Large");
    const missing = await actOnWebPage(page, { action: "select", id: "Size", text: "Huge" }, opts);
    assert.match(missing.detail, /choices: Small, Large/);

    const opened = await actOnWebPage(page, { action: "open_url", url: "/api/cart" }, opts);
    assert.equal(opened.status, "ok");
    assert.match(page.url(), /\/api\/cart$/);
  } finally {
    await browser.close();
    server.close();
  }
});

test("tapp_session offers the new actions over MCP", { timeout: 30_000 }, async () => {
  const child = spawn(process.execPath, [path.join(root, "bin", "tapp.js"), "mcp"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, TAPP_HOME: path.join(os.tmpdir(), `tapp-inspect-${process.pid}`) } });
  let buffer = "";
  const waiting = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      try { const msg = JSON.parse(line); waiting.get(msg.id)?.(msg); } catch {}
    }
  });
  const call = (id, method, params) => new Promise((resolve) => { waiting.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  try {
    await call(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    const tools = await call(2, "tools/list", {});
    const session = tools.result.tools.find((t) => t.name === "tapp_session");
    for (const action of ["text", "source", "network", "request", "evaluate", "open_url", "select", "press"]) assert.ok(session.inputSchema.properties.action.enum.includes(action), action);
    assert.match(session.description, /`source`/);
    const none = await call(3, "tools/call", { name: "tapp_session", arguments: { action: "source" } });
    assert.equal(none.result.isError, true);
    assert.match(none.result.content[0].text, /No active session/);
  } finally { child.kill(); }
});

// A kept journey that can carry a value from one screen and check arithmetic over it — the only
// check before was "this text contains that text", which cannot guard a total.
import { parseNumber, evaluateArithmetic, executeWebFlowStep } from "../mcp-server/src/web-flow.js";
import { validateFlowSteps } from "../mcp-server/src/flow-runtime.js";

test("parseNumber and evaluateArithmetic read money and refuse anything but arithmetic", () => {
  assert.equal(parseNumber("Subtotal: $1,234.50"), 1234.5);
  assert.equal(parseNumber("Discount −$3.00"), -3);
  assert.equal(parseNumber("no digits"), null);
  assert.ok(Math.abs(evaluateArithmetic("82.00 * 0.1") - 8.2) < 1e-9);
  assert.equal(evaluateArithmetic("$1,000 - (2 * 3)"), 994);
  assert.throws(() => evaluateArithmetic("$SUBTOTAL * 0.1"), /not arithmetic/);
  assert.throws(() => evaluateArithmetic("process.exit(1)"), /not arithmetic/);
});

test("remember and assert_number validate their shape", () => {
  const errors = validateFlowSteps({ url: "http://x.test", steps: [{ remember: { of: "Total" } }, { assert_number: { of: "Total" } }, { remember: { as: "TOTAL" } }, { assert_number: { equals: "$TOTAL" } }] });
  assert.equal(errors.length, 2);
  assert.match(errors[0], /remember needs \{as: NAME\}/);
  assert.match(errors[1], /assert_number needs \{equals/);
});

test("a journey remembers a subtotal and catches a discount that is not 10%", { skip: skipRealBrowser, timeout: 30_000 }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`<h1>Checkout</h1><p id="sub" aria-label="Subtotal">Subtotal $82.00</p><p id="disc">Discount −$2.60</p><p>Order #A-1042 placed</p>`);
    const vars = {};
    const run = (step) => executeWebFlowStep({ page, step, vars, defaultTimeout: 2000 });
    const remembered = await run({ remember: { of: "Subtotal", as: "SUBTOTAL" } });
    assert.equal(remembered.status, "pass", remembered.detail);
    assert.equal(vars.SUBTOTAL, "Subtotal $82.00");
    const order = await run({ remember: { pattern: "Order #([A-Z0-9-]+)", as: "ORDER" } });
    assert.equal(order.status, "pass", order.detail);
    assert.equal(vars.ORDER, "A-1042");
    const good = await run({ assert_number: { of: "Subtotal", equals: "82" } });
    assert.equal(good.status, "pass", good.detail);
    const wrong = await run({ assert_number: { of: "disc", equals: "-($SUBTOTAL * 0.10)" } });
    assert.equal(wrong.status, "fail");
    assert.match(wrong.detail, /read -2\.6 from ‘disc’, expected -8\.2/);
  } finally { await browser.close(); }
});

test("tapp_session steps runs many journey steps in one call, stops at a wrong total, and records what passed", { skip: skipRealBrowser, timeout: 60_000 }, async () => {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/checkout") res.end(`<h1>Checkout</h1><p aria-label="Subtotal">Subtotal $82.00</p><p aria-label="Discount">Discount −$2.60</p>`);
    else res.end(`<h1>Bag</h1><a href="/checkout">Checkout</a>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-steps-"));
  const child = spawn(process.execPath, [path.join(root, "bin", "tapp.js"), "mcp"], { cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, TAPP_HOME: path.join(cwd, "home") } });
  let buffer = "";
  const waiting = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      try { const msg = JSON.parse(line); waiting.get(msg.id)?.(msg); } catch {}
    }
  });
  let id = 0;
  const call = (args) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name: "tapp_session", arguments: args } }) + "\n"); });
  try {
    await new Promise((resolve) => { waiting.set(0, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n"); });
    const started = await call({ action: "start", url });
    assert.notEqual(started.result.isError, true, started.result.content?.[0]?.text);
    // Claude Code shows the model structuredContent, so it must carry what an agent acts on and
    // not every element's frame and flags (14 KB per tap on a real shop).
    const shape = JSON.stringify(started.result.structuredContent.elements);
    assert.doesNotMatch(shape, /"frame"|"hittable"|"clickable"/);
    assert.match(shape, /\{"label":"Checkout","role":"link"\}/);
    const bad = await call({ action: "steps", steps: [{ tap: "Checkout" }, { remember: { of: "Subtotal" } }] });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /remember needs \{as: NAME\}/);
    const ran = await call({ action: "steps", steps: [
      { tap: "Checkout" },
      { remember: { of: "Subtotal", as: "SUB" } },
      { assert_number: { of: "Discount", equals: "-($SUB * 0.10)" } },
      { tap: "Never reached" },
    ] });
    const text = ran.result.content[0].text;
    assert.equal(ran.result.isError, true);
    assert.match(text, /Ran 4 step\(s\) — ⚠️ stopped at the first failure/);
    assert.match(text, /1\. ✅ tap Checkout → http:\/\/127\.0\.0\.1:\d+\/checkout/);
    assert.match(text, /3\. ❌ assert_number .*read -2\.6 from ‘Discount’, expected -8\.2/);
    assert.doesNotMatch(text, /Never reached/);
    assert.match(text, /Remembered: \$SUB = Subtotal \$82\.00/);
    assert.match(text, /Recording — 2 step\(s\)/, "the two steps that passed are kept for save_flow");
    assert.doesNotMatch(JSON.stringify(ran.result.structuredContent), /"frame"/, "steps answers are compact too");
    await call({ action: "end" });
  } finally { child.kill(); server.closeAllConnections(); server.close(); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("script runs a Playwright body with tapp helpers locally, and is refused in hosted mode or when TAPP_SESSION_SCRIPT=0", { skip: skipRealBrowser, timeout: 30_000 }, async () => {
  const browser = await chromium.launch();
  const beforeScript = process.env.TAPP_SESSION_SCRIPT;
  const beforeEgress = process.env.TAPP_ENFORCE_PUBLIC_EGRESS;
  try {
    const page = await browser.newPage();
    await page.setContent(`<h1>Shop</h1><label>Promo <input name="promo" value="SAVE10"></label><ul><li>Pen $3</li><li>Ink $9</li></ul>`);
    process.env.TAPP_SESSION_SCRIPT = "0";
    const offExplicit = await actOnWebPage(page, { action: "script", script: "log(1)" });
    assert.equal(offExplicit.status, "unavailable");
    delete process.env.TAPP_SESSION_SCRIPT;
    process.env.TAPP_ENFORCE_PUBLIC_EGRESS = "1";
    const offHosted = await actOnWebPage(page, { action: "script", script: "log(1)" });
    assert.equal(offHosted.status, "unavailable");
    delete process.env.TAPP_ENFORCE_PUBLIC_EGRESS;
    const ran = await actOnWebPage(page, { action: "script", script: "const items = await page.locator('li').allInnerTexts(); const loc = await tapp.locate('promo', { input: true }); log('items', items, 'val', await loc.inputValue()); return items.length;" });
    assert.equal(ran.status, "ok");
    assert.equal(ran.data, 'items ["Pen $3","Ink $9"] val SAVE10\n→ 2');
    const broke = await actOnWebPage(page, { action: "script", script: "log('got here'); await page.locator('#nope').click({ timeout: 300 });" });
    assert.equal(broke.status, "error");
    assert.match(broke.data, /got here/);
  } finally {
    if (beforeScript === undefined) delete process.env.TAPP_SESSION_SCRIPT; else process.env.TAPP_SESSION_SCRIPT = beforeScript;
    if (beforeEgress === undefined) delete process.env.TAPP_ENFORCE_PUBLIC_EGRESS; else process.env.TAPP_ENFORCE_PUBLIC_EGRESS = beforeEgress;
    await browser.close();
  }
});

test("same-screen acts return compact deltas, surface live console/HTTP anomalies, and script can saveFlow + hold concurrent actors", { skip: skipRealBrowser, timeout: 60_000 }, async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/fail") { res.writeHead(500, { "content-type": "application/json" }); res.end('{"error":"boom"}'); return; }
    res.setHeader("content-type", "text/html; charset=utf-8");
    const buttons = Array.from({ length: 25 }, (_, i) => `<button id="b${i}">Item ${i}</button>`).join("");
    res.end(`<h1>Store</h1><label>Promo <input name="promo" placeholder="Enter code"></label><button id="boom" onclick="console.error('bad total'); fetch('/api/fail', {method:'POST'}); document.querySelector('#msg').textContent='Applied';">Apply</button><p id="msg"></p>${buttons}`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-delta-"));
  const child = spawn(process.execPath, [path.join(root, "bin", "tapp.js"), "mcp"], { cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, TAPP_HOME: path.join(cwd, "home") } });
  let buffer = "";
  const waiting = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      try { const msg = JSON.parse(line); waiting.get(msg.id)?.(msg); } catch {}
    }
  });
  let id = 0;
  const call = (args) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name: "tapp_session", arguments: args } }) + "\n"); });
  try {
    await new Promise((resolve) => { waiting.set(0, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n"); });
    const started = await call({ action: "start", url, actor: "customer" });
    assert.notEqual(started.result.isError, true, started.result.content?.[0]?.text);
    // formatScreen now renders web lowercase controls in text output.
    assert.match(started.result.content[0].text, /\*\*Controls:\*\*.*`Apply`/);

    // Same-screen type returns compact delta (not all 25 unchanged buttons).
    const typed = await call({ action: "type", id: "promo", text: "SAVE10", actor: "customer" });
    assert.equal(typed.result.structuredContent.delta, true);
    assert.ok(typed.result.structuredContent.unchangedCount >= 20, "unchanged buttons omitted on same-screen delta");
    assert.ok(typed.result.structuredContent.elements.some((el) => el.value === "SAVE10"), "updated input value surfaced");

    // Live console.error + 500 anomaly surfaced automatically on tap.
    const tapped = await call({ action: "tap", id: "Apply", actor: "customer" });
    assert.match(tapped.result.content[0].text, /Since last act:.*bad total|POST \/api\/fail → 500/);

    // Concurrent second actor opens an isolated context without closing customer.
    const adminStarted = await call({ action: "start", url, actor: "admin" });
    assert.notEqual(adminStarted.result.isError, true, adminStarted.result.content?.[0]?.text);

    // Script saves a valid Flow directly with url: stamped and no double-work.
    const saved = await call({
      action: "script",
      actor: "admin",
      script: "const out = await tapp.saveFlow('Apply promo', [{ type: { field: 'promo', value: 'SAVE10' } }, { tap: 'Apply' }]); log(out.path);",
    });
    assert.notEqual(saved.result.isError, true, saved.result.content?.[0]?.text);
    assert.equal(saved.result.structuredContent, undefined, "inspect/script actions do not duplicate data in structuredContent");
    const flowYaml = fs.readFileSync(path.join(cwd, ".tapp", "flows", "apply-promo.yml"), "utf8");
    assert.match(flowYaml, /platform: web/);
    assert.match(flowYaml, /url: http:\/\/127\.0\.0\.1:\d+\//);

    await call({ action: "end" });
  } finally { child.kill(); server.closeAllConnections(); server.close(); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("parallel multi-actor MCP calls stay isolated, script tapp.tap/type records & redacts passwords, and deltas report removed elements", { skip: skipRealBrowser, timeout: 60_000 }, async () => {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/cart") {
      res.end(`<h1>Cart</h1><p>In bag</p><a href="/">Shop</a>`);
    } else if (req.url === "/orders") {
      res.end(`<h1>Orders</h1><a href="/admin-done">Finish Admin</a>`);
    } else if (req.url === "/admin-done") {
      res.end(`<h1>Admin Done</h1><p>Completed</p>`);
    } else if (req.url === "/login") {
      res.end(`<h1>Sign in</h1><label>Email <input name="email" type="email"></label><label>Password <input name="password" type="password"></label><button id="go" onclick="document.querySelector('#status').textContent='Signed in'; document.querySelector('#vanish')?.remove();">Submit</button><button id="vanish">Temporary Banner</button><p id="status"></p>`);
    } else {
      res.end(`<h1>Shop</h1><a href="/cart">Buy Plan</a><a href="/login">Login</a>`);
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-race-"));
  const child = spawn(process.execPath, [path.join(root, "bin", "tapp.js"), "mcp"], { cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, TAPP_HOME: path.join(cwd, "home") } });
  let buffer = "";
  const waiting = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      try { const msg = JSON.parse(line); waiting.get(msg.id)?.(msg); } catch {}
    }
  });
  let id = 0;
  const call = (args) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name: "tapp_session", arguments: args } }) + "\n"); });
  try {
    await new Promise((resolve) => { waiting.set(0, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n"); });

    // Start buyer on / and admin on /orders, then fire parallel acts + parallel save_flow.
    await call({ action: "start", url: `${base}/`, actor: "buyer" });
    await call({ action: "start", url: `${base}/orders`, actor: "admin" });
    const [buyerTap, adminTap] = await Promise.all([
      call({ action: "tap", id: "Buy Plan", actor: "buyer" }),
      call({ action: "tap", id: "Finish Admin", actor: "admin" }),
    ]);
    assert.equal(buyerTap.result.structuredContent.actor, "buyer");
    assert.equal(buyerTap.result.structuredContent.screenTitle, "Cart");
    assert.equal(adminTap.result.structuredContent.actor, "admin");
    assert.equal(adminTap.result.structuredContent.screenTitle, "Admin Done");

    const [buyerSave, adminSave] = await Promise.all([
      call({ action: "save_flow", name: "race-buyer", actor: "buyer" }),
      call({ action: "save_flow", name: "race-admin", actor: "admin" }),
    ]);
    assert.notEqual(buyerSave.result.isError, true, buyerSave.result.content?.[0]?.text);
    assert.notEqual(adminSave.result.isError, true, adminSave.result.content?.[0]?.text);
    const buyerYaml = fs.readFileSync(path.join(cwd, ".tapp", "flows", "race-buyer.yml"), "utf8");
    const adminYaml = fs.readFileSync(path.join(cwd, ".tapp", "flows", "race-admin.yml"), "utf8");
    assert.match(buyerYaml, /actor: buyer/);
    assert.match(buyerYaml, /tap: Buy Plan/);
    assert.match(adminYaml, /actor: admin/);
    assert.match(adminYaml, /tap: Finish Admin/);

    // Verify script tapp.tap + tapp.type records steps, redacts password fields, and updates lastScreen.
    await call({ action: "start", url: `${base}/login`, actor: "auth" });
    await call({
      action: "script",
      actor: "auth",
      script: `await tapp.type('email', 'qa@example.test'); await tapp.type('password', 'super-secret-99'); await tapp.tap('Submit'); await tapp.saveFlow('script-login');`,
    });
    const loginYaml = fs.readFileSync(path.join(cwd, ".tapp", "flows", "script-login.yml"), "utf8");
    assert.doesNotMatch(loginYaml, /super-secret-99/, "password must never be written in plaintext");
    assert.match(loginYaml, /\$TEST_PASSWORD/);
    assert.match(loginYaml, /tap: Submit/);

    // Verify delta reports removed element + multi-statement evaluate works without explicit return.
    await call({ action: "start", url: `${base}/login`, actor: "delta" });
    const ev = await call({ action: "evaluate", actor: "delta", script: "const x = 1; document.querySelector('#vanish').remove();" });
    assert.notEqual(ev.result.isError, true, ev.result.content?.[0]?.text);
    const waited = await call({ action: "wait", text: "Submit", actor: "delta" });
    assert.equal(waited.result.structuredContent.delta, true);
    assert.ok((waited.result.structuredContent.removed || []).includes("Temporary Banner"), "removed element must appear in delta");

    await call({ action: "end" });
  } finally { child.kill(); server.closeAllConnections(); server.close(); fs.rmSync(cwd, { recursive: true, force: true }); }
});
