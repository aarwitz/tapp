import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  SESSION_ACTIONS, sessionFile, readSession, writeSession, clearSession, sessionAlive,
  startSession, actInSession, endSession,
} from "../mcp-server/src/cli-session.js";

const browserTest = { skip: process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1", timeout: 120_000 };

test("a session file is only a session while its browser is alive", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-cli-session-"));
  try {
    assert.equal(readSession(home), null);
    assert.equal(sessionAlive(null), false);
    writeSession(home, { platform: "web", pid: process.pid, endpoint: "http://127.0.0.1:1" });
    assert.equal(sessionAlive(readSession(home)), true);
    assert.equal(fs.statSync(sessionFile(home)).mode & 0o777, 0o600);
    // A pid nothing is running under is a ghost, not a session.
    writeSession(home, { platform: "web", pid: 2 ** 22, endpoint: "http://127.0.0.1:1" });
    assert.equal(sessionAlive(readSession(home)), false);
    clearSession(home);
    assert.equal(readSession(home), null);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("the actions the CLI offers are the ones a session can do", () => {
  for (const action of ["start", "tap", "type", "wait", "back", "tree", "end"]) assert.ok(SESSION_ACTIONS.includes(action), action);
});

// The point of a session, and the thing a saved storage state can never give: the page keeps
// what happened to it — an opened modal, a changed heading, a typed field — between commands
// that are separate processes. ADR-0007 parity, 2026-12-06.
test("the page keeps its own state between commands, and end stops the browser", browserTest, async (t) => {
  try { await import("playwright"); } catch { return t.skip("playwright not installed"); }
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>Shop</title><body>
      <h1 id="h">Shop</h1>
      <button id="open">Open cart</button>
      <div id="modal" style="display:none"><input id="qty" name="qty"><button id="pay">Pay now</button></div>
      <script>document.getElementById('open').addEventListener('click', () => {
        document.getElementById('modal').style.display = 'block';
        document.getElementById('h').textContent = 'Shop (cart open)';
      });</script></body>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-cli-session-"));
  let pid = 0;
  try {
    const started = await startSession({ home, url });
    pid = readSession(home).pid;
    assert.equal(started.screenTitle, "Shop");
    assert.ok(sessionAlive(readSession(home)), "the browser is left running");

    // A second start would orphan the first browser.
    await assert.rejects(startSession({ home, url }), /already running/);

    // Each call attaches afresh, exactly as a separate `tapp session …` process does.
    const tapped = await actInSession({ home, cmd: { action: "tap", id: "Open cart" } });
    assert.equal(tapped.status, "ok");
    assert.equal(tapped.screenTitle, "Shop (cart open)", "the page changed and stayed changed");

    const seen = await actInSession({ home, cmd: { action: "tree" } });
    assert.equal(seen.screenTitle, "Shop (cart open)", "a later command sees the modal a fresh launch would never show");
    assert.ok(seen.elements.some((element) => element.id === "qty"), JSON.stringify(seen.elements?.map((e) => e.id)));

    const typed = await actInSession({ home, cmd: { action: "type", id: "qty", text: "3" } });
    assert.equal(typed.status, "ok");
    assert.equal(typed.typedInto, "qty");

    // A target that is not there is said plainly, and does not end the session.
    const missing = await actInSession({ home, cmd: { action: "tap", id: "Nowhere" } });
    assert.equal(missing.status, "not_found");
    assert.ok(sessionAlive(readSession(home)), "a failed step leaves the session open");

    const ended = await endSession({ home });
    assert.equal(ended.ended, true);
    assert.equal(readSession(home), null);
    // The browser really stops; a session that leaked one would leave Chromium behind for ever.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(sessionAlive({ pid }), false, "the browser it left running is stopped");
    pid = 0;

    await assert.rejects(actInSession({ home, cmd: { action: "tap", id: "x" } }), /No session is running/);
    assert.deepEqual(await endSession({ home }), { ended: false, reason: "no session was running" });
  } finally {
    if (pid) { try { process.kill(pid); } catch { /* already gone */ } }
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a session whose browser died is cleared rather than pretended about", browserTest, async (t) => {
  try { await import("playwright"); } catch { return t.skip("playwright not installed"); }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-cli-session-"));
  try {
    writeSession(home, { platform: "web", pid: 2 ** 22, endpoint: "http://127.0.0.1:1", url: "http://127.0.0.1:1/" });
    await assert.rejects(actInSession({ home, cmd: { action: "tree" } }), /session browser is gone/);
    assert.equal(readSession(home), null, "and the ghost file is cleared, so the next start works");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
