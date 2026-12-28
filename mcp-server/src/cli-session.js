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

import { webSessionSnapshot, actOnWebPage, WEB_INSPECT_ACTIONS } from "./web-session.js";
import { withTapEffects } from "./web-tap-effects.js";
import { validateFlowSteps, flowVariables, normalizeFlowStep } from "./flow-runtime.js";
import { flowToYaml } from "./journeys.js";

export const SESSION_ACTIONS = Object.freeze(["start", "tap", "type", "select", "press", "open_url", "wait", "back", "swipe", "login", "tree", "text", "screenshot", "steps", "script", "source", "network", "request", "evaluate", "save_flow", "reset_recording", "end"]);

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
    session = { platform: "web", endpoint, port, pid: child.pid, url: target.href, startUrl: target.href, recording: [], startedAt: new Date().toISOString(), headed: !!headed };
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

function recordCliStep(recording, cmd, { typedInto = "", isSecure = false, currentUrl = "" } = {}) {
  if (!Array.isArray(recording)) return;
  switch (cmd.action) {
    case "tap": if (cmd.id || cmd.label) recording.push({ tap: cmd.id || cmd.label }); break;
    case "type": {
      const field = cmd.id || cmd.label || typedInto || "";
      const redacted = isSecure || /\b(password|passcode|pin|secret)\b/i.test(field) ? "$TEST_PASSWORD" : String(cmd.text ?? "");
      if (field) recording.push({ type: { field, value: redacted } });
      break;
    }
    case "wait": {
      const target = cmd.id || cmd.text || "";
      if (target) recording.push({ wait_for: target });
      break;
    }
    case "select": if (cmd.id || cmd.label) recording.push({ select: { field: cmd.id || cmd.label, value: String(cmd.text ?? "") } }); break;
    case "press": recording.push({ press: cmd.id || cmd.label ? { key: cmd.key || "Enter", target: cmd.id || cmd.label } : (cmd.key || "Enter") }); break;
    case "open_url": {
      if (cmd.url) {
        let abs = String(cmd.url);
        if (!/^https?:\/\//i.test(abs) && currentUrl && /^https?:\/\//i.test(currentUrl)) {
          try { abs = new URL(abs, currentUrl).href; } catch { /* keep raw */ }
        }
        recording.push({ open_url: abs });
      }
      break;
    }
    case "login": recording.push({ login: { email: "$TEST_EMAIL", password: "$TEST_PASSWORD" } }); break;
    case "swipe": recording.push({ swipe: cmd.direction || "up" }); break;
    case "back": recording.push({ back: true }); break;
    default: break;
  }
}

export function saveCliSessionFlow({ home, projectDir = process.cwd(), name, stepsOverride = null, replace = false, keepRecording = false, url = "" }) {
  const session = readSession(home);
  if (!session) throw new Error("No session is running. Start one with `tapp session start <url>`.");
  const flowName = String(name || "").trim();
  if (!flowName) throw new Error("Flow name is required");
  const root = path.resolve(projectDir);
  const slug = flowName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "flow";
  const dir = path.join(root, ".tapp", "flows");
  const outPath = path.join(dir, `${slug}.yml`);
  if (fs.existsSync(outPath) && !replace) throw new Error(`Flow '${path.relative(root, outPath)}' already exists (use --replace to overwrite).`);
  const steps = Array.isArray(stepsOverride) ? [...stepsOverride] : [...(session.recording || [])];
  if (!steps.length) throw new Error("Nothing recorded yet — perform some session actions first.");
  const resolvedUrl = String(url || session.startUrl || session.url || "").trim();
  const flow = { name: flowName, platform: "web", ...(resolvedUrl ? { url: resolvedUrl } : {}), steps };
  const errors = validateFlowSteps(flow, "web");
  if (errors.length) throw new Error(`Recorded flow has invalid steps: ${errors.join("; ")}`);
  const yaml = flowToYaml(flow);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outPath, `${yaml}\n`, { flag: replace ? "w" : "wx" });
  if (!keepRecording && !Array.isArray(stepsOverride)) {
    writeSession(home, { ...session, recording: [], startUrl: session.url || session.startUrl });
  }
  return { status: "ok", path: path.relative(root, outPath), flow, yaml };
}

/** One step against the running session. The browser is left running afterwards. */
export async function actInSession({ home, cmd, projectDir = process.cwd(), loadPlaywright = null }) {
  const session = readSession(home);
  if (!session) throw new Error("No session is running. Start one with `tapp session start <url>`.");
  if (!sessionAlive(session)) { clearSession(home); throw new Error("The session browser is gone. Start a new one with `tapp session start <url>`."); }
  if (cmd.action === "reset_recording") {
    const cleared = (session.recording || []).length;
    writeSession(home, { ...session, recording: [], startUrl: session.url || session.startUrl });
    return { status: "ok", data: `Cleared ${cleared} recorded step(s).`, cleared };
  }
  if (cmd.action === "save_flow") {
    const saved = saveCliSessionFlow({ home, projectDir, name: cmd.name, replace: cmd.replace === true, keepRecording: cmd.keepRecording === true, url: cmd.url || "" });
    return { ...saved, data: `Saved flow ${saved.path} (${saved.flow.steps.length} steps)` };
  }
  const recording = Array.isArray(session.recording) ? [...session.recording] : [];
  const { browser, page } = await attach(session, { loadPlaywright });
  try {
    let outcome;
    if (cmd.action === "steps") {
      const steps = Array.isArray(cmd.steps) ? cmd.steps : [];
      const errors = validateFlowSteps({ platform: "web", url: page.url(), steps });
      if (errors.length) outcome = { status: "usage", detail: errors.join("; "), data: null };
      else {
        const { executeWebFlowStep } = await import("./web-flow.js");
        const vars = flowVariables({}, {});
        const log = [];
        let status = "ok";
        for (const [i, step] of steps.entries()) {
          const before = page.url();
          const { result: res, note: effect } = await withTapEffects(page, () => executeWebFlowStep({ page, step, vars, defaultTimeout: 6000, flowDir: projectDir }), { tap: normalizeFlowStep(step).action === "tap" });
          const moved = page.url() !== before ? ` → ${page.url()}` : "";
          const name = normalizeFlowStep(step).action;
          log.push(`${i + 1}. ${res.status === "pass" ? "✅" : res.status === "skip" ? "⚪️" : "❌"} ${name} ${res.target || ""}${res.detail ? ` — ${res.detail}` : ""}${moved}${effect ? ` ↗️ ${effect}` : ""}`);
          if (res.status !== "fail") recording.push(step);
          else { status = "failed"; break; }
        }
        outcome = { status, detail: null, data: log.join("\n") };
      }
    } else if (cmd.action === "screenshot") {
      const shotsDir = path.join(home, "shots");
      fs.mkdirSync(shotsDir, { recursive: true });
      const shotPath = path.join(shotsDir, `session-${Date.now()}.jpg`);
      await page.screenshot({ path: shotPath, type: "jpeg", quality: 70 });
      outcome = { status: "ok", detail: null, data: `Screenshot saved: ${shotPath}`, screenshotPath: shotPath };
    } else if (cmd.action === "tree") {
      outcome = { status: "ok", detail: null, typedInto: null };
    } else {
      const scriptStartUrl = page.url() || session.startUrl || session.url || "";
      let clearedDuringScript = false;
      const runSteps = async (stepList) => {
        const steps = Array.isArray(stepList) ? stepList : [];
        const errors = validateFlowSteps({ platform: "web", url: page.url(), steps });
        if (errors.length) return { status: "usage", detail: errors.join("; "), data: null };
        const { executeWebFlowStep } = await import("./web-flow.js");
        const vars = flowVariables({}, {});
        const log = [];
        let status = "ok";
        for (const [i, step] of steps.entries()) {
          const before = page.url();
          const { result: res, note: effect } = await withTapEffects(page, () => executeWebFlowStep({ page, step, vars, defaultTimeout: 6000, flowDir: projectDir }), { tap: normalizeFlowStep(step).action === "tap" });
          const moved = page.url() !== before ? ` → ${page.url()}` : "";
          const name = normalizeFlowStep(step).action;
          log.push(`${i + 1}. ${res.status === "pass" ? "✅" : res.status === "skip" ? "⚪️" : "❌"} ${name} ${res.target || ""}${res.detail ? ` — ${res.detail}` : ""}${moved}${effect ? ` ↗️ ${effect}` : ""}`);
          if (res.status !== "fail") recording.push(step);
          else { status = "failed"; break; }
        }
        return { status, detail: null, data: log.join("\n"), recordedSteps: recording.length };
      };
      const scriptHelpers = {
        steps: runSteps,
        saveFlow: (name, stepList, opts = {}) => {
          // Persist in-memory steps recorded during this script before saving implicit recordings.
          if (!Array.isArray(stepList)) {
            writeSession(home, { ...session, url: page.url() || session.url, recording });
          }
          const saved = saveCliSessionFlow({
            home, projectDir, name,
            stepsOverride: Array.isArray(stepList) ? stepList : null,
            replace: opts.replace === true,
            keepRecording: opts.keepRecording === true,
            url: opts.url || (Array.isArray(stepList) ? scriptStartUrl : (session.startUrl || scriptStartUrl)),
          });
          if (!Array.isArray(stepList) && opts.keepRecording !== true) {
            recording.length = 0;
            clearedDuringScript = true;
          }
          return saved;
        },
        personas: async () => {
          const { derivePersonas } = await import("./personas.js");
          let actors = {};
          try {
            const { readProjectConfig } = await import("./project-config.js");
            actors = readProjectConfig(projectDir)?.config?.actors || {};
          } catch {}
          let uiMap = null;
          try {
            const mapPath = path.join(projectDir, ".tapp", "ui-map.json");
            if (fs.existsSync(mapPath)) uiMap = JSON.parse(fs.readFileSync(mapPath, "utf8"));
          } catch {}
          return derivePersonas({ actors, uiMap, surfaceKind: "web" });
        },
        checkpointFinding: async (item, opts = {}) => {
          const { appendFeedbackCheckpoint } = await import("./personas.js");
          const dir = opts.dir
            ? path.resolve(projectDir, String(opts.dir))
            : path.join(home, "checkpoints", (new URL(session.url).origin || "session").replace(/[^a-z0-9.-]/gi, "_"));
          return appendFeedbackCheckpoint(dir, item, { target: session.startUrl || page.url() || "" });
        },
      };
      const onRecord = (recCmd) => {
        recordCliStep(recording, recCmd, { isSecure: recCmd.isSecure === true, currentUrl: page.url() || session.url });
      };
      outcome = await actOnWebPage(page, cmd, { creds: {}, origin: new URL(session.url).origin, scriptHelpers, onRecord });
      if (outcome.status === "ok" && !WEB_INSPECT_ACTIONS.includes(cmd.action)) {
        recordCliStep(recording, cmd, { typedInto: outcome.typedInto, isSecure: outcome.isSecure === true, currentUrl: page.url() || session.url });
      }
      if (clearedDuringScript) {
        session.startUrl = page.url() || session.startUrl;
      }
    }
    const snapshot = await webSessionSnapshot(page);
    writeSession(home, { ...session, url: snapshot.url || session.url, screenTitle: snapshot.screenTitle, recording });
    return { ...outcome, ...snapshot, recordedSteps: recording.length };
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
