// `tapp session` — the tap → inspect loop from a terminal (ADR-0007 parity, 2026-12-06).
//
// The MCP server can hold a browser in memory because it is one long-lived process. A CLI is a
// new process every command, so the browser has to outlive it: `session start` leaves a Chromium
// running with a debugging port open, writes where to find it, and every later command connects
// to that same browser, acts on the same page, and disconnects without closing it. The page keeps
// everything an in-memory session would — cookies, the signed-in state, an open modal, the SPA's
// own route — which is the whole point of a session and the reason restoring a saved storage
// state per command is not good enough.
//
// What a command DOES to the page is not implemented here: that is web-session.js, shared with
// `tapp_session`, so the two surfaces cannot drift.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

import { webSessionSnapshot, actOnWebPage } from "./web-session.js";

export const SESSION_ACTIONS = Object.freeze(["start", "tap", "type", "wait", "back", "swipe", "login", "tree", "screenshot", "end"]);

export function sessionFile(home) { return path.join(home, "session.json"); }
function profileDir(home) { return path.join(home, "session-profile"); }

export function readSession(home) {
  try { return JSON.parse(fs.readFileSync(sessionFile(home), "utf8")); } catch { return null; }
}
export function writeSession(home, session) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(sessionFile(home), JSON.stringify(session, null, 2), { mode: 0o600 });
}
export function clearSession(home) {
  try { fs.rmSync(sessionFile(home), { force: true }); } catch { /* already gone */ }
}

/** Is the browser this session named still running? A stale file must not look like a session. */
export function sessionAlive(session) {
  if (!session?.pid) return false;
  try { process.kill(session.pid, 0); return true; } catch { return false; }
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// Chromium writes its debugging endpoint as soon as it is ready to be driven; poll for it rather
// than guessing a sleep, so a slow machine is not a failure.
async function waitForEndpoint(port, { timeoutMs = 20_000, fetchImpl = globalThis.fetch } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return `http://127.0.0.1:${port}`;
      last = `HTTP ${response.status}`;
    } catch (error) { last = error.message || String(error); }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`The session browser did not open a debugging port in time${last ? ` (${last})` : ""}`);
}

/** Connect to the browser this session left running, and hand back its page. */
export async function attach(session, { loadPlaywright } = {}) {
  const { chromium } = await (loadPlaywright ? loadPlaywright() : import("./web-explorer.js").then((m) => m.loadPlaywright()));
  const browser = await chromium.connectOverCDP(session.endpoint, { timeout: 15_000 });
  const context = browser.contexts()[0];
  const page = context?.pages()?.[0];
  if (!page) { await browser.close().catch(() => {}); throw new Error("The session browser has no page open; run `session end` and start again"); }
  return { browser, page };
}

/**
 * Start a session: leave a browser running on this machine, open the page, and remember where it
 * is. One at a time — a second start would orphan the first browser.
 */
export async function startSession({ home, url, headed = false, loadPlaywright = null, spawnImpl = spawn }) {
  const existing = readSession(home);
  if (existing && sessionAlive(existing)) throw new Error("A session is already running. Use `tapp session end` first.");
  if (existing) clearSession(home); // the browser died; the file is a ghost
  let target;
  try { target = new URL(String(url || "")); } catch { throw new Error("`tapp session start` needs an http(s) URL"); }
  if (!/^https?:$/.test(target.protocol)) throw new Error("`tapp session start` needs an http(s) URL");

  const { chromium } = await (loadPlaywright ? loadPlaywright() : import("./web-explorer.js").then((m) => m.loadPlaywright()));
  const executable = chromium.executablePath();
  const port = await freePort();
  fs.mkdirSync(profileDir(home), { recursive: true });
  // Detached, with its own profile: it outlives this command and touches nobody's real browser.
  const child = spawnImpl(executable, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir(home)}`,
    ...(headed ? [] : ["--headless=new"]),
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "about:blank",
  ], { detached: true, stdio: "ignore" });
  child.unref();

  let session;
  try {
    const endpoint = await waitForEndpoint(port);
    session = { platform: "web", endpoint, port, pid: child.pid, url: target.href, startedAt: new Date().toISOString(), headed: !!headed };
    const { browser, page } = await attach(session, { loadPlaywright });
    try {
      await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
      const snapshot = await webSessionSnapshot(page);
      writeSession(home, { ...session, screenTitle: snapshot.screenTitle });
      return { ...snapshot, pid: child.pid };
    } finally { await browser.close().catch(() => {}); } // closes the connection, not the browser
  } catch (error) {
    try { process.kill(child.pid); } catch { /* already gone */ }
    clearSession(home);
    throw error;
  }
}

/** One step against the running session. The browser is left running afterwards. */
export async function actInSession({ home, cmd, loadPlaywright = null }) {
  const session = readSession(home);
  if (!session) throw new Error("No session is running. Start one with `tapp session start <url>`.");
  if (!sessionAlive(session)) { clearSession(home); throw new Error("The session browser is gone. Start a new one with `tapp session start <url>`."); }
  const { browser, page } = await attach(session, { loadPlaywright });
  try {
    const outcome = cmd.action === "tree" || cmd.action === "screenshot"
      ? { status: "ok", detail: null, typedInto: null }
      : await actOnWebPage(page, cmd, { creds: {} });
    const snapshot = await webSessionSnapshot(page);
    writeSession(home, { ...session, url: snapshot.url || session.url, screenTitle: snapshot.screenTitle });
    return { ...outcome, ...snapshot };
  } finally { await browser.close().catch(() => {}); }
}

/** End the session and stop the browser it left running. Safe to call when none is running. */
export async function endSession({ home }) {
  const session = readSession(home);
  if (!session) return { ended: false, reason: "no session was running" };
  if (sessionAlive(session)) { try { process.kill(session.pid); } catch { /* raced us */ } }
  clearSession(home);
  return { ended: true, pid: session.pid };
}
