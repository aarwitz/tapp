#!/usr/bin/env node
// Tapp CLI — agent-driven app testing on real app surfaces.
//
//   Zero-config verbs (the same engine the MCP tools use, exported by mcp-server/src/index.js):
//   tapp explore <bundleId|appId|url> Autonomous exploration → findings + evidence (observation)
//   tapp open <bundleId>     Launch app → screen summary + screenshot file
//   tapp tree <bundleId>     Accessibility tree of the current screen
//   tapp shot                Screenshot the booted simulator
//   tapp report [captureId]  Open the HTML evidence page
//   tapp app [repo]          Open the browser release-contract workspace
//   tapp ci ...              Merge-blocking release gate (passthrough to ci-gate.sh)
//
//   tapp mcp        Start the MCP server on stdio (inline screenshots + interactive sessions)
//   tapp install    Prebuild the exploration harness for the booted simulator
//   tapp doctor     Check the toolchain (Xcode, simctl, node, harness cache)
//
// All writable output (captures, harness build cache) goes to ~/.tapp (override
// with TAPP_HOME). The package directory itself is never written to.

import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existingProjectArtifactPath, isProjectArtifactDirectory } from "../mcp-server/src/project-paths.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(__dirname, "..");

// How many same-origin pages a read-only audit reads when the caller does not say. One page
// of a multi-page site is a homepage audit wearing a site audit's name; ten covers an
// ordinary marketing site without turning a quick check into a crawl.
const DEFAULT_AUDIT_PAGES = 10;

// After a run has written its own evidence, remove evidence that is past the retention window
// (TM-630). Doing it in teardown needs no new command, and a tidy-up problem must never turn a
// good run bad — hence the swallow.
// Saving a report means the author is relying on that run, so it is marked to survive the
// retention window (TM-630). Honouring the mark was useless while nothing wrote it.
async function keepThisRun(structured, reason) {
  try {
    const { keepRunFor } = await import(path.join(packageRoot, "mcp-server", "src", "evidence-retention.js"));
    const kept = keepRunFor(structured, reason);
    if (kept.kept) console.log(`   This run is marked to keep, so clearing out old evidence will not remove it.`);
  } catch { /* marking is a courtesy, never a reason to fail a run */ }
}

async function pruneEvidenceQuietly() {
  try {
    const { pruneEvidence } = await import(path.join(packageRoot, "mcp-server", "src", "evidence-retention.js"));
    const pruned = pruneEvidence();
    if (pruned.removed.length) {
      const { formatStorage } = await import(path.join(packageRoot, "mcp-server", "src", "environment-preflight.js"));
      console.log(`Tidied up: removed ${pruned.removed.length} run${pruned.removed.length === 1 ? "" : "s"} older than ${pruned.keepDays} days, freeing ${formatStorage(pruned.freedBytes)}.`);
      // Tapp cannot know that a path was quoted in a note somewhere else, so say how to keep one.
      console.log(`   Keep a run for ever by putting a .tapp-keep file in it; saved reports are marked already.`);
    }
  } catch { /* never fail a run over housekeeping */ }
}

const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));

// Redirect all writable output away from the (possibly read-only) package dir. TAPP_HOME and
// ~/.tapp are the only current runtime locations; retired environment/path aliases are ignored.
const tappHome = (process.env.TAPP_HOME || path.join(os.homedir(), ".tapp")).trim();
process.env.TAPP_HOME = tappHome;
// TAPP_HOME is created lazily (just before the switch) so `--help`, `help`, and `version` never
// write anything — not even the home directory.

let [, , command = "help", ...rest] = process.argv;

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  return {
    code: result.status ?? 1,
    stdout: (result.stdout || "").trim(),
    stderr: (result.stderr || "").trim(),
  };
}

function ok(label, detail = "") {
  console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ""}`);
}
function bad(label, detail = "") {
  console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ""}`);
}

let lastProgressLine = "";
function writeProgress(line) {
  const text = String(line || "").trimEnd();
  if (process.stderr.isTTY) process.stderr.write(`\r${text}   `);
  else if (text && text !== lastProgressLine) console.error(text);
  lastProgressLine = text;
}

function finishProgress() {
  if (process.stderr.isTTY && lastProgressLine) process.stderr.write("\n");
  lastProgressLine = "";
}

function bootedSims() {
  const r = run("xcrun", ["simctl", "list", "devices", "booted", "-j"]);
  if (r.code !== 0) return [];
  try {
    const d = JSON.parse(r.stdout);
    return Object.values(d.devices || {})
      .flat()
      .filter((x) => x.state === "Booted");
  } catch {
    return [];
  }
}

function bootBestSimulator(preferredName = "iPhone 16 Pro") {
  const r = run("xcrun", ["simctl", "list", "devices", "available", "-j"]);
  if (r.code !== 0) return null;
  let candidates = [];
  try {
    const d = JSON.parse(r.stdout);
    // Newest runtime first, iPhones only, preferred name wins.
    candidates = Object.entries(d.devices || {})
      .sort(([a], [b]) => b.localeCompare(a))
      .flatMap(([, devices]) => devices)
      .filter((x) => (x.isAvailable ?? true) && x.name.startsWith("iPhone"));
  } catch {
    return null;
  }
  const pick = candidates.find((x) => x.name === preferredName) || candidates[0];
  if (!pick) return null;
  console.log(`Booting ${pick.name} (${pick.udid})…`);
  run("xcrun", ["simctl", "boot", pick.udid]);
  const status = run("xcrun", ["simctl", "bootstatus", pick.udid, "-b"]);
  return status.code === 0 ? pick : null;
}

function harnessXctestrun() {
  const result = run("bash", [path.join(packageRoot, "scripts/quick-capture.sh"), "harness-path"]);
  return result.code === 0 && result.stdout ? result.stdout : null;
}

// Flags/positionals for the zero-config verbs (qa/open/tree/shot). `--key value` or bare `--key`.
function parseVerbArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

// ADR-0007: twelve public verbs, one engine. The resolver maps the public surface onto the
// internal case labels below (which keep their original argument shapes), and keeps every older
// verb working as a hidden alias that names its new form once on stderr.
// Is this target a finished run rather than something to launch? A capture is a directory with
// the markers a run writes, addressed by id, by path, or as "latest". Deliberately narrow: a
// bundle id, a URL, a repo dir and an .apk must all still mean what they meant before.
// Ask on the terminal. Hidden input turns echo off (raw mode) so a password is never shown or
// left in a scrollback; a plain field uses the ordinary readline path.
async function promptOnTerminal(question, { hidden = false } = {}) {
  const { createInterface } = await import("node:readline");
  if (!hidden) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    return new Promise((resolve) => rl.question(question, (answer) => { rl.close(); resolve(String(answer || "").trim()); }));
  }
  process.stderr.write(question);
  return new Promise((resolve) => {
    const chars = [];
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding("utf8");
    const onData = (ch) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n") { stdin.setRawMode(!!wasRaw); stdin.pause(); stdin.removeListener("data", onData); process.stderr.write("\n"); resolve(chars.join("")); return; }
        if (c === "\u0003") { stdin.setRawMode(!!wasRaw); process.stderr.write("\n"); process.exit(130); }
        if (c === "\u007f" || c === "\b") { chars.pop(); continue; }
        chars.push(c);
      }
    };
    stdin.on("data", onData);
  });
}

function looksLikeCapture(value) {
  const raw = String(value || "").trim();
  if (!raw || raw.startsWith("-") || /^https?:\/\//i.test(raw)) return false;
  if (raw === "latest") return true;
  // Markers, or a recording: a replayed Flow writes video and no markers, and reading it back is
  // exactly what this is for.
  const RECORDINGS = ["exploration.webm", "replay.webm", "exploration.mp4", "replay.mp4", "exploration.mov"];
  const readable = (dir) => {
    try {
      if (fs.existsSync(path.join(dir, "ocqa-markers.txt"))) return true;
      return RECORDINGS.some((name) => fs.existsSync(path.join(dir, name)));
    } catch { return false; }
  };
  return readable(path.resolve(raw)) || readable(path.join(tappHome, "captures", raw));
}

function artifactKind(file) {
  if (!file) return "flow";
  if (/\.ts$/.test(file)) return "contract";
  try {
    const head = fs.readFileSync(path.resolve(file), "utf8").slice(0, 4000);
    const kind = head.match(/^kind:\s*"?([a-z]+)/m)?.[1] || head.match(/"kind"\s*:\s*"([a-z]+)"/)?.[1];
    if (kind === "task" || kind === "scenario" || kind === "contract") return kind;
    if (/^actors:/m.test(head) && /^lifecycle:|^services:/m.test(head)) return "scenario";
  } catch { /* missing file: the flow runner reports it */ }
  return "flow";
}

function resolveCommand(command, rest) {
  const without = (flag, count = 1) => { const i = rest.indexOf(flag); return i < 0 ? [...rest] : [...rest.slice(0, i), ...rest.slice(i + count)]; };
  const has = (flag) => rest.includes(flag);
  const legacy = (from, to) => `ℹ️  'tapp ${from}' is now 'tapp ${to}' — the old form still works for now.`;
  const sub = rest[0];
  switch (command) {
    // Public verbs → internal dispatch.
    case "explore": {
      if (has("--read-only")) return { command: "audit", rest: without("--read-only") };
      const goal = rest.indexOf("--goal");
      if (goal >= 0 && rest[goal + 1] !== undefined) return { command: "focus", rest: [rest[goal + 1], ...rest.slice(0, goal), ...rest.slice(goal + 2)] };
      return { command, rest };
    }
    case "look": {
      // A capture is a target like any other (`report [capture]` already takes one), so looking
      // at a finished run is the same verb as looking at a running app — only the screen is
      // recorded rather than live. See the 2026-10-21 amendment to ADR-0007.
      const subject = rest.find((a) => !a.startsWith("--"));
      if (looksLikeCapture(subject) || has("--frames") || has("--at")) return { command: "frames", rest };
      if (has("--sim")) return { command: "shot", rest: without("--sim") };
      if (has("--tree")) return { command: "tree", rest: without("--tree") };
      // "What does it say" — the third thing to ask about one screen, beside the picture and
      // the controls. Web only: on a device the a11y tree already carries its labels.
      if (has("--text")) return { command: "pagetext", rest: without("--text") };
      return { command: "open", rest };
    }
    case "run":
      return { command: artifactKind(rest.find((a) => !a.startsWith("--"))), rest: ["run", ...rest] };
    case "validate": {
      if (has("--example")) return { command: "flow", rest: ["example"] };
      const file = rest.find((a) => !a.startsWith("--"));
      const kind = artifactKind(file);
      const compile = has("--compile") && (kind === "task" || kind === "contract");
      return { command: kind, rest: [compile ? "compile" : "validate", ...without("--compile")] };
    }
    case "plan":
      if (sub === "pr") return { command: "pr", rest: ["plan", ...rest.slice(1)] };
      if (sub === "adopt") return { command: "pr", rest };
      if (sub === "map" || sub === "workflows" || sub === "actor") return { command: sub, rest: rest.slice(1) };
      return { command, rest };
    case "ci":
      if (sub === "baseline") return { command: "baseline", rest: ["create", ...rest.slice(1)] };
      return { command, rest };
    case "doctor":
      if (has("--install")) return { command: "install", rest: without("--install") };
      return { command, rest };
    // Hidden aliases → internal dispatch, with the note.
    case "qa": return { command: "explore", rest, note: legacy("qa", "explore") };
    case "audit": return { command, rest, note: legacy("audit <url>", "explore <url> --read-only") };
    case "focus": return { command, rest, note: legacy('focus "goal"', 'explore --goal "goal"') };
    case "open": return { command, rest, note: legacy("open", "look") };
    case "tree": return { command, rest, note: legacy("tree", "look --tree") };
    case "shot": case "screenshot": return { command: "shot", rest, note: legacy(command, "look --sim") };
    case "flow": case "task": case "contract": case "scenario": {
      const verb = sub || (command === "flow" || command === "scenario" ? "run" : "validate");
      const to = verb === "run" ? "run FILE" : verb === "example" ? "validate --example" : verb === "compile" ? "validate FILE --compile" : verb === "validate" ? "validate FILE" : "";
      return { command, rest, ...(to ? { note: legacy(`${command} ${verb}`, to) } : {}) };
    }
    case "pr": return { command, rest, note: legacy(`pr ${sub || "plan"}`, `plan ${sub || "pr"}`.replace("plan plan", "plan pr")) };
    case "map": case "workflows": case "actor": return { command, rest, note: legacy(command, `plan ${command}`) };
    case "baseline": return { command, rest, note: legacy("baseline create", "ci baseline") };
    case "install": return { command, rest, note: legacy("install", "doctor --install") };
    case "studio": return { command: "app", rest, note: legacy("studio", "app") };
    default: return { command, rest };
  }
}

function repeatedFlagValues(argv, name) {
  const values = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== `--${name}`) continue;
    const value = argv[index + 1];
    if (value !== undefined && !value.startsWith("--")) values.push(value);
  }
  return values;
}

// `--platform windows` used to be indistinguishable from `--platform wbe`: both got
// "must be ios|android|web". Windows desktop is not a target (owner decision, 2026-11-25), and
// somebody who asks for it deserves that sentence rather than "you typed it wrong".
const DRIVEN_PLATFORMS = ["ios", "android", "web", "macos"];
const DECLARED_WITHOUT_DRIVER = {
  windows: "Windows desktop applications (WPF, WinForms, WinUI)",
  desktop: "desktop applications",
};
function refusePlatform(platform) {
  const described = DECLARED_WITHOUT_DRIVER[String(platform || "").toLowerCase()];
  if (described) {
    console.error(`❌ tapp does not drive ${described}, so there is nothing to run here.`);
    console.error("   tapp drives: web (anywhere), iOS and macOS apps (on a Mac), Android (adb).");
  } else {
    console.error("❌ --platform must be ios|android|web|macos");
  }
  process.exit(2);
}

function iosLaunchOptions(flags, argv) {
  const appLaunchArgs = repeatedFlagValues(argv, "launch-arg");
  let appLaunchEnv;
  if (typeof flags["launch-env"] === "string") {
    try {
      const parsed = JSON.parse(flags["launch-env"]);
      if (!parsed || Array.isArray(parsed) || typeof parsed !== "object" || Object.values(parsed).some((value) => typeof value !== "string")) {
        throw new Error("expected a JSON object with string values");
      }
      appLaunchEnv = parsed;
    } catch (error) {
      console.error(`❌ --launch-env must be a JSON object with string values: ${error.message}`);
      process.exit(2);
    }
  }
  return {
    ...(appLaunchArgs.length ? { appLaunchArgs } : {}),
    ...(appLaunchEnv ? { appLaunchEnv } : {}),
  };
}

const engineImport = () => import(path.join(packageRoot, "mcp-server", "src", "index.js"));

function requireMacFor(what) {
  if (process.platform === "darwin") return;
  console.error(`❌ ${what} requires macOS (Xcode + iOS simulator). Web runs anywhere: npx -y @aarwitz/tapp@latest explore https://localhost:3000`);
  process.exit(1);
}

// A macOS application bundle and an iOS simulator build are both directories called
// Something.app. The difference is where the executable lives: a Mac bundle keeps it in
// Contents/MacOS, a simulator build keeps it at the top level.
function looksLikeMacosBundle(target) {
  try { return /\.app\/?$/.test(target) && fs.existsSync(path.join(target, "Contents", "MacOS")); }
  catch { return false; }
}

function requestedPlatform(flags, target = "") {
  if (typeof flags.platform === "string") return flags.platform.toLowerCase();
  if (/^https?:\/\//i.test(target)) return "web";
  if (/\.apk$/i.test(target)) return "android";
  if (looksLikeMacosBundle(target)) return "macos";
  return "ios";
}

function androidTarget(flags, target = "") {
  const targetIsApk = /\.apk$/i.test(target);
  const apkPath = targetIsApk ? path.resolve(target) : typeof flags.apk === "string" ? path.resolve(flags.apk) : "";
  const appId = typeof flags["app-id"] === "string" ? flags["app-id"] : targetIsApk ? "" : target;
  if (!appId) {
    console.error("❌ Android needs an application id: --app-id com.example.app (an APK alone does not reliably identify the launch target)");
    process.exit(2);
  }
  if (apkPath && !fs.existsSync(apkPath)) {
    console.error(`❌ APK not found: ${apkPath}`);
    process.exit(2);
  }
  return { appId, apkPath: apkPath || undefined, serial: typeof flags.serial === "string" ? flags.serial : undefined };
}

function saveShot(img, outFlag, name) {
  const out = outFlag || path.join(tappHome, "shots", name);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from(img.data, "base64"));
  return out;
}

function printEngineError(r) {
  console.error(`❌ ${r.error}`);
  if (r.details && Array.isArray(r.details.errors) && r.details.errors.length) {
    console.error(r.details.errors.map((e) => "  " + e.trim()).join("\n"));
  }
  const choices = Array.isArray(r.details?.choices) ? r.details.choices : Array.isArray(r.details?.targets) ? r.details.targets : [];
  if (choices.length) {
    console.error("  Available targets:");
    for (const choice of choices) {
      const selector = choice.name || choice.id || choice.sourcePath;
      console.error(`    ${choice.platform ? `${choice.platform} · ` : ""}${choice.name || choice.id}${choice.sourcePath ? ` (${choice.sourcePath})` : ""}${choice.command ? ` — ${choice.command}` : selector ? ` — use --target ${JSON.stringify(selector)}` : ""}`);
    }
  }
  if (r.details?.remediation) console.error(`  Next: ${r.details.remediation}`);
}

async function promptForInitTarget(details) {
  const choices = Array.isArray(details?.choices) ? details.choices : [];
  if (!choices.length || !process.stdin.isTTY || !process.stderr.isTTY || process.env.CI) return null;
  const { createInterface } = await import("node:readline/promises");
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  console.error("\nTapp found multiple application targets. Which one should it explore?");
  choices.forEach((choice, index) => console.error(`  ${index + 1}) ${choice.platform} · ${choice.name} (${choice.sourcePath})`));
  try {
    while (true) {
      const answer = String(await terminal.question(`Select 1-${choices.length} (or q to cancel): `)).trim();
      if (/^(?:q|quit|cancel)$/i.test(answer)) return null;
      const selected = Number(answer);
      if (Number.isInteger(selected) && selected >= 1 && selected <= choices.length) return choices[selected - 1];
      console.error(`Enter a number from 1 to ${choices.length}, or q to cancel.`);
    }
  } finally {
    terminal.close();
  }
}

// Turn whatever the user gave us (nothing / repo dir / .app / bundle id) into an installed
// bundle id, narrating build/install progress on stderr.
async function resolveTargetOrExit(engine, input, { inspect = false } = {}) {
  let resolved = inspect
    ? await engine.resolveInstalledAppTarget(input || "")
    : await engine.resolveAppTarget(input || "", { onStatus: (s) => console.error(`⏳ ${s}`) });
  if (inspect && resolved.details?.choices?.length && process.stdin.isTTY && process.stderr.isTTY && !process.env.CI) {
    const { createInterface } = await import("node:readline/promises");
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    const choices = resolved.details.choices;
    console.error(`\n${resolved.error}`);
    choices.forEach((choice, index) => console.error(`  ${index + 1}) ${choice.name} (${choice.bundleId})`));
    try {
      while (true) {
        const answer = String(await terminal.question(`Select 1-${choices.length} (or q to cancel): `)).trim();
        if (/^(q|quit|cancel)$/i.test(answer)) break;
        const selected = Number(answer);
        if (Number.isInteger(selected) && selected >= 1 && selected <= choices.length) {
          resolved = await engine.resolveInstalledAppTarget(choices[selected - 1].bundleId);
          break;
        }
      }
    } finally { terminal.close(); }
  }
  if (resolved.error) {
    printEngineError(resolved);
    process.exit(1);
  }
  if (resolved.via) console.error(`🎯 Target: ${resolved.bundleId} — ${resolved.via}`);
  return resolved.bundleId;
}

function safeCommandUsage(verb) {
  const usage = {
    workflows: "tapp plan workflows [repo] [--save FILE --confirm] [--workflow ID] [--json]",
    explore: "tapp explore [target] [--platform ios|android|web] [--actions N] [--timeout SEC] [--email VALUE] [--password VALUE] [--baseline FILE] [--json FILE]\n  Web: --interactive stops at a sign-in and asks on this terminal (--remember keeps it, encrypted, for next time); --actor NAME starts from that actor's saved session\n  --read-only <url>...: never clicks (dead controls, broken links/assets, failed requests, JS exceptions, mixed content, overflow) [--pages N] [--urls FILE] [--json [FILE]]\n  --goal \"SCREEN OR CONTROL\": source-locate a screen/control and take the shortest observed route [--project-dir REPO] [--target NAME|PATH] [--map FILE] [--out FILE]\n  Web: [--watch] opens Tapp's controlled browser and shows its actions; [--device \"iPhone 13\"] [--viewport 390x844] render at a device profile or explicit size\n  iOS: [--device \"iPhone 16\"|UDID] chooses the simulator (required when more than one is booted; TAPP_UDID is the default); --device phone (or the phone's name or UDID) runs on a real iPhone plugged into this Mac — `tapp doctor` lists its setup steps\n  iOS launch configuration: [--launch-arg VALUE ...] [--launch-env '{\"KEY\":\"VALUE\"}']\n  Android: [--app-id ID] [--apk FILE] [--serial ID] [--keep-data]",
    focus: "tapp explore --goal \"SCREEN OR CONTROL\" [target] [--platform ios|android|web] [--project-dir REPO] [--target NAME|PATH] [--map FILE] [--out FILE]",
    init: "tapp init [repo] [--explore] [--refresh] [--platform PLATFORM] [--target NAME] [--url URL] [--watch] [--dry-run]",
    open: "tapp look [target] [--platform ios|android|web] [--out FILE] [--tap TEXT] [--wait-for TEXT]\n  --tree: accessibility tree of the current screen — what you can ACT ON (--json for every element)\n  --text: what a web page SAYS — its visible text, and its headings with --json\n  --scroll: scroll a page that loads as you scroll until it stops growing, before reading it\n  <capture>|latest: the screens of a finished run — [--at N|\"screen\"] one frame, [--frames] contact sheets for scanning, [--json] the index\n  --sim: screenshot the booted simulator only (never builds or installs)\n  iOS: [--device \"iPhone 16\"|UDID] chooses the simulator (required when more than one is booted)\n  Web: [--device \"iPhone 13\"] [--viewport 390x844] [--full-page]",
    tree: "tapp look --tree [target] [--platform ios|android|web] [--json] [--tap TEXT] [--wait-for TEXT]\n  The things you can ACT ON (links, buttons, fields). For what the page SAYS, use --text.\n  iOS: inspects an installed app; never builds or installs.\n  Web: [--device \"iPhone 13\"] [--viewport 390x844]",
    pagetext: "tapp look --text <url> [--json] [--tap TEXT] [--wait-for TEXT] [--device NAME] [--viewport WxH]\n  What the page SAYS: its visible text and its headings, read from the rendered page (so JavaScript-rendered pages work).\n  The companion to --tree, which lists what you can act on. Web only.",
    shot: "tapp look --sim [--out FILE]",
    apps: "tapp apps",
    build: "tapp build [repo] [--scheme NAME] [--configuration NAME]",
    flow: "tapp run FLOW.yml [--var NAME=VALUE ...] [--actor NAME] [--email VALUE] [--password VALUE] [--device \"iPhone 13\"] [--viewport 390x844] [--no-relaunch]\n  --no-relaunch continues from the screen the app is on instead of restarting it (iOS)\n  iOS: [--device \"iPhone 16\"|UDID] chooses the simulator (required when more than one is booted; TAPP_UDID is the default) [--launch-arg ARG] [--launch-env JSON]\ntapp validate FLOW.yml [--platform PLATFORM] [--map FILE]\ntapp validate --example    print a complete starter Flow YAML\n  Exit codes: 0 replay passed · 1 replay failed · 2 infrastructure/usage error",
    task: "tapp validate TASK.yml [--platform PLATFORM] [--map FILE]\ntapp validate TASK.yml --compile --platform PLATFORM [--inputs JSON] [--out FILE]\ntapp run TASK.yml --platform PLATFORM [--url URL|--bundle-id ID|--app-id ID] [--inputs JSON]",
    contract: "tapp validate FILE.contract.ts [--platform PLATFORM] [--map FILE]\ntapp validate FILE.contract.ts --compile --platform PLATFORM [--out FILE]\ntapp run FILE.contract.ts --platform PLATFORM [--url URL|--bundle-id ID|--app-id ID]\n  Exit codes: 0 contract held · 1 contract failed · 2 infrastructure/usage error",
    scenario: "tapp validate SCENARIO.yml [--project-dir DIR]\ntapp run SCENARIO.yml --platform web --url URL [--project-dir DIR]\n  Exit codes: 0 scenario passed · 1 scenario failed · 2 infrastructure/usage error",
    map: "tapp plan map build MARKERS [--platform PLATFORM] [--out FILE] [--replace]\ntapp plan map inspect [FILE]\ntapp plan map diff BEFORE AFTER [--comparable]",
    pr: "tapp plan pr [--base REF|--changed-files FILE] [--head REF] [--platform PLATFORM] [--out FILE]\ntapp plan adopt PLAN --item ID [--project-dir DIR]",
    plan: "tapp plan show [FILE]\ntapp plan review [FILE] --approve NAME[,NAME] --reject NAME[,NAME] --defer NAME[,NAME]\ntapp plan generate|validate|promote [FILE] [options]\ntapp plan pr --base REF · tapp plan adopt PLAN --item ID · tapp plan workflows [repo] · tapp plan map inspect|diff|build · tapp plan actor set|list",
    baseline: "tapp ci baseline [repo] [--platform PLATFORM] [--target NAME] [--from GATE.json] [--replace]",
    ci: "tapp ci ...\ntapp ci install [repo] [--out FILE] [--manifest FILE] [--dry-run] [--replace]\ntapp ci baseline [repo] [--platform PLATFORM] [--target NAME] [--from GATE.json] [--replace]",
    actor: "tapp plan actor set NAME --email-env ENV --password-env ENV [--replace] [--project-dir DIR]\ntapp plan actor list [repo]",
    app: "tapp app [repo] [--no-open] [--port PORT] [--connect [https://app.runtapp.com]]\n  --connect: drive this machine from the hosted Studio in your browser; everything still runs here",
    report: "tapp report [captureId|latest]\n  --journeys: list the journeys you own and how each one's last check went (exit 1 if any is failing)\n    Add --studio https://app.runtapp.com (or $TAPP_STUDIO) with a token from the Studio's “Your coding agent” card ($TAPP_TOKEN) to ask your hosted Studio.",
    feedback: "tapp feedback \"short title\" [--body TEXT|--body-file FILE] [--type bug|idea|question] [--capture ID|latest|none] [--as human] [--submit] [--json]\n  Drafts a public GitHub issue on aarwitz/tapp about tapp itself; --submit files it with the authenticated gh CLI.\n  Exit codes: 0 drafted or filed · 1 gh submission failed · 2 usage error",
    audit: "tapp explore --read-only <url> [<url>...] [--urls FILE] [--pages N] [--delay MS] [--links N] [--json [FILE]] [--no-capture] [--device NAME] [--viewport WxH] [--review]\n  Read-only: renders each page and reads it, never clicks — safe to point at production or a site you do not own.\n  Finds dead controls, broken images/assets/links, 5xx/failed requests, JS exceptions, mixed content, horizontal overflow.\n  Also says, apart from defects, what a person would notice and what an assistant acting for a customer meets (robots.txt, a bot check, schema.org data, controls it cannot see).\n  --pages N crawls same-origin links (robots.txt honoured, --delay between pages); default 10, pass --pages 1 for the start page alone. Writes a capture with screenshots, evidence and report.html.\n  --review adds a model's advisory read of what the pages are for and whether they get it across (one call on your ANTHROPIC_API_KEY); never a finding, never in the exit code.\n  Exit codes: 0 nothing broken · 1 defects found · 2 usage/infrastructure",
    session: "tapp session <start URL|tap TEXT|type TEXT --into FIELD|select OPTION --in FIELD|press KEY [--on CONTROL]|open_url PATH|wait TEXT|back|swipe up|down|left|right|login|tree|screenshot|end> [--json]\n  The tap → inspect loop: the browser opens once on `start` and stays up, so the signed-in state, an open modal and the app's own route survive between commands.\n  Under the page: `text [WORDS]` the page's words · `source [REGEX] [--file F --from N --lines N]` the site's JavaScript · `network [TEXT] [--all]` · `request PATH [--method POST --body JSON]` (same site, session cookies) · `evaluate EXPR`.\n  `start [--headed]` opens it · one action per command · `end` closes it. Web today; iOS and Android sessions are `tapp_session` over MCP.\n  Exit codes: 0 the step did what it said · 1 it did not (not found, timed out)",
    doctor: "tapp doctor [--json] [--fix] [--install] [--ios-team TEAMID]\n  --fix installs what this machine is missing and tapp can install itself — the browser build the web needs, a coding agent, Android tools (adb) — into tapp's own folder, with no administrator and no PATH changes. Run it in a project and it also signs in to the services that project runs on (Railway, Firebase, Vercel), with each one's own login. Apple's own steps (Xcode, Accessibility) are named, not performed.\n  --install prebuilds the iOS exploration harness (~2 min; otherwise it builds on first use)\n  Real iPhone: doctor checks each step (Xcode signed in, the phone trusted and in Developer Mode, tapp's runner signed and started) and names the next one; --fix does the step tapp can do (sign and start its runner); --ios-team TEAMID chooses the signing team when this Mac has more than one\n  Exit codes: 0 environment healthy · 1 blocked (fix ❌ items)",
    install: "tapp doctor --install",
    mcp: "tapp mcp",
  };
  return usage[verb] || `tapp ${verb}`;
}

// Safe help: `--help`/`-h` on ANY verb prints the command reference and does NOTHING else — never
// builds, launches, writes, or opens (ADR-0005 manual-testing requirement). `ci` keeps its own
// richer `--help` (a safe usage print in ci-gate.sh); help/version don't need interception.
// A bare `tapp --help` puts the flag in `command`, not `rest`; normalize it before the
// per-verb interception so the root help path receives the same no-write guarantee.
if (["--help", "-h"].includes(command)) {
  command = "help";
  rest = [];
}
const knownCommands = new Set([
  "help", "version", "--version", "-v",
  // The thirteen public verbs (ADR-0007; `session` added 2026-12-06 for parity with tapp_session).
  "explore", "look", "run", "validate", "init", "plan", "ci", "app", "report", "doctor", "mcp", "feedback", "session",
  // Hidden aliases: still resolve, print their new form once.
  "qa", "focus", "audit", "open", "tree", "shot", "screenshot", "flow", "task", "contract", "scenario",
  "pr", "map", "workflows", "actor", "baseline", "install", "studio", "build", "apps",
]);
if (!knownCommands.has(command)) {
  console.error(`❌ Unknown command: ${command}`);
  console.error("Run `npx -y @aarwitz/tapp@latest --help` for the command reference.");
  process.exit(2);
}
// The verb the person actually typed, before aliasing rewrites it — `run` becomes `flow`, and a
// journey on a hosted Studio is not a file in this directory.
const typedCommand = command;
const typedRest = [...rest];
{
  const helpRequested = rest.includes("--help") || rest.includes("-h");
  const resolved = resolveCommand(command, rest);
  if (resolved.note && !helpRequested) console.error(resolved.note);
  command = resolved.command;
  // The resolver may rebuild the argument list; the safe-help guarantee must survive it.
  rest = helpRequested && !resolved.rest.includes("--help") && !resolved.rest.includes("-h") ? [...resolved.rest, "--help"] : resolved.rest;
}
const safeHelpRequested = (rest.includes("--help") || rest.includes("-h"))
  && !["help", "version", "--version", "-v"].includes(command)
  && (command !== "ci" || rest[0] === "install");
if (safeHelpRequested) {
  console.log(`Usage:\n  ${safeCommandUsage(command).replaceAll("\n", "\n  ")}\n\nℹ️  --help never builds, launches, writes, or opens. Run \`tapp --help\` for the full command reference.`);
  process.exit(0);
}

// Create TAPP_HOME only for commands that actually use it — never for help/version/--help.
if (!["help", "version", "--version", "-v"].includes(command)) {
  fs.mkdirSync(tappHome, { recursive: true });
}

// Journeys, locally or on a hosted Studio. This is how the owner's coding agent asks "is
// everything still passing?" and runs one — no new verb, just somewhere else to look (ADR-0007).
if (typedCommand === "report" && typedRest.includes("--journeys")) {
  const { flags } = parseVerbArgs(typedRest.filter((a) => a !== "--journeys"));
  const { studioConfig, listStudioJourneys, formatJourneyStatus } = await import(path.join(packageRoot, "mcp-server", "src", "studio-client.js"));
  let journeys = [];
  let where = "";
  try {
    const config = studioConfig({ studio: flags.studio, token: flags.token });
    if (config) {
      journeys = await listStudioJourneys(config);
      where = config.origin;
    } else {
      const { JourneyStore } = await import(path.join(packageRoot, "mcp-server", "src", "journeys.js"));
      const root = process.cwd();
      if (fs.existsSync(path.join(root, ".tapp", "flows"))) {
        // A repository's journeys are its committed Flows, subfolders and all — the same list the
        // Studio shows — with whatever the last Studio replay recorded beside each.
        const { readProductProject } = await import(path.join(packageRoot, "mcp-server", "src", "product-operations.js"));
        const store = JourneyStore.forRepository(root);
        journeys = (readProductProject({ projectDir: root }).flows || []).map((flow) => {
          const slug = flow.relativePath.replace(/^\.tapp\/flows\//, "").replace(/\.(?:ya?ml|json)$/i, "");
          return { name: flow.name, slug, platform: flow.platform, steps: flow.steps, source: "repo", status: store.status(slug) };
        });
        where = ".tapp/flows";
      } else {
        journeys = JourneyStore.forMachine().list();
        where = "this machine";
      }
    }
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exit(2);
  }
  if (flags.json) {
    console.log(JSON.stringify({ where, journeys }, null, 2));
  } else if (!journeys.length) {
    console.log(`No journeys yet (${where}). Explore an app — when a run gets somewhere, tapp offers to keep it.`);
  } else {
    console.log(`Journeys · ${where}`);
    for (const journey of journeys) console.log(`  ${formatJourneyStatus(journey)}`);
  }
  // A failing journey is the whole point of asking, so it is also the exit code.
  process.exit(journeys.some((j) => j.status && !j.status.passed) ? 1 : 0);
}
if (typedCommand === "run" && (typedRest.includes("--studio") || process.env.TAPP_STUDIO)) {
  const { flags, positionals } = parseVerbArgs(typedRest);
  const name = String(positionals[0] || "").replace(/\.ya?ml$/i, "");
  if (!name) {
    console.error("❌ tapp run <journey|flow.yml> --studio https://app.runtapp.com\n   a name replays the journey already there; a local Flow file is added as a journey and then replayed");
    process.exit(2);
  }
  const { studioConfig, runStudioJourney, pushStudioJourney } = await import(path.join(packageRoot, "mcp-server", "src", "studio-client.js"));
  try {
    const config = studioConfig({ studio: flags.studio, token: flags.token });
    // A local Flow file means "put this journey on my Studio and run it there"; a bare name means
    // "run the one already there". A repository's committed journey becomes a checked one this way.
    const localFlow = path.resolve(String(positionals[0] || ""));
    let journeyName = name;
    if (/\.(ya?ml|json)$/i.test(localFlow) && fs.existsSync(localFlow)) {
      const pushed = await pushStudioJourney(config, { yaml: fs.readFileSync(localFlow, "utf8"), name, replace: flags.replace === true });
      console.log(`↑ ${pushed.name} — ${pushed.steps} steps → ${config.origin}`);
      journeyName = pushed.slug;
    }
    console.log(`▶ ${journeyName} · ${config.origin}`);
    const result = await runStudioJourney(config, journeyName, { onProgress: (line) => console.log(`  ${line}`) });
    if (result.kind === "self-host") {
      console.log(`ℹ️  ${result.message}`);
      process.exit(2);
    }
    console.log(result.passed ? `✓ ${result.name} — ${result.executed}/${result.total} steps` : `✗ ${result.name} — ${result.executed}/${result.total} steps, ${result.failed} failed`);
    process.exit(result.passed ? 0 : 1);
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exit(2);
  }
}

// `--device phone` (or a phone's name or UDID) has to reach every iOS step of this one command —
// building the app, installing it, running it — and several of those never see the flags. The
// engine reads TAPP_DEVICE wherever it chooses between a simulator and a real iPhone.
{
  const at = rest.indexOf("--device");
  if (at >= 0 && typeof rest[at + 1] === "string" && !rest[at + 1].startsWith("--") && !process.env.TAPP_DEVICE) process.env.TAPP_DEVICE = rest[at + 1];
}

switch (command) {
  case "workflows": {
    const {flags,positionals}=parseVerbArgs(rest);
    const projectDir=path.resolve(positionals[0] || process.cwd());
    const {readBusinessWorkflowProject,saveBusinessWorkflowProject}=await import("../mcp-server/src/business-workflow-files.js");
    try {
      if(flags.save) {
        if(typeof flags.save!=="string")throw new Error("--save requires a workflow JSON file");
        const document=JSON.parse(fs.readFileSync(path.resolve(flags.save),"utf8"));
        console.log(JSON.stringify(saveBusinessWorkflowProject({projectDir,document,confirm:flags.confirm===true}),null,2));
      } else {
        const view=readBusinessWorkflowProject({projectDir});
        if(flags.workflow) {
          const plan=view.plans.find(plan=>plan.workflowId===flags.workflow);
          if(!plan)throw new Error("Workflow not found in the saved map");
          console.log(JSON.stringify(plan,null,2));
        } else console.log(JSON.stringify(view,null,2));
      }
    } catch(error) {console.error(error.message);process.exitCode=2;}
    break;
  }
  case "mcp": {
    // Agents spawn `tapp mcp`; the engine module is import-safe, so start explicitly.
    const { startMcpServer } = await engineImport();
    await startMcpServer();
    break;
  }

  case "init": {
    const { flags, positionals } = parseVerbArgs(rest);
    const projectDir = path.resolve(positionals[0] || process.cwd());
    if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
      console.error(`❌ Repository directory not found: ${projectDir}`);
      process.exit(2);
    }
    const maxContracts = flags["max-contracts"] === undefined ? 15 : Number(flags["max-contracts"]);
    if (!Number.isInteger(maxContracts) || maxContracts < 1 || maxContracts > 50) {
      console.error("❌ --max-contracts must be an integer from 1 to 50");
      process.exit(2);
    }
    const explore = flags.explore === true;
    if (explore && flags["dry-run"] === true) {
      console.error("❌ --explore writes grounded UI Map evidence and cannot be combined with --dry-run");
      process.exit(2);
    }
    const outDir = typeof flags["out-dir"] === "string" ? flags["out-dir"] : ".tapp";
    const artifactDir = path.resolve(projectDir, outDir);
    if (!artifactDir.startsWith(projectDir + path.sep) && artifactDir !== projectDir) {
      console.error("❌ --out-dir must remain inside the repository");
      process.exit(2);
    }
    const platform = typeof flags.platform === "string" ? flags.platform.toLowerCase()
      : typeof flags.url === "string" ? "web"
      : typeof flags["app-id"] === "string" || typeof flags.apk === "string" ? "android" : "";
    if (explore && platform === "ios") requireMacFor("iOS init exploration");
    const actions = flags.actions === undefined ? 40 : Number(flags.actions);
    const timeout = flags.timeout === undefined ? 600 : Number(flags.timeout);
    if (!Number.isInteger(actions) || actions < 1 || !Number.isInteger(timeout) || timeout < 1) {
      console.error("❌ --actions and --timeout must be positive integers");
      process.exit(2);
    }
    const engine = explore ? await engineImport() : null;
    const { initializeProductProject } = await import(path.join(packageRoot, "mcp-server", "src", "product-operations.js"));
    const initOptions = {
      projectDir,
      mode: flags["dry-run"] === true ? "inspect" : explore ? "explore" : flags.refresh === true ? "refresh" : "write",
      ownedUrl: typeof flags.url === "string" ? flags.url : "",
      platform: typeof flags.platform === "string" ? flags.platform.toLowerCase() : explore ? platform : "",
      target: typeof flags.target === "string" ? flags.target : "",
      bundleId: typeof flags["bundle-id"] === "string" ? flags["bundle-id"] : "",
      appId: typeof flags["app-id"] === "string" ? flags["app-id"] : "",
      apkPath: typeof flags.apk === "string" ? path.resolve(flags.apk) : undefined,
      serial: typeof flags.serial === "string" ? flags.serial : undefined,
      maxActions: actions,
      timeout,
      testEmail: typeof flags.email === "string" ? flags.email : undefined,
      testPassword: typeof flags.password === "string" ? flags.password : undefined,
      watch: flags.watch === true,
      runExploration: engine?.runInitExploration,
      onProgress: (progress) => {
        const activePlatform = progress.platform || platform;
        writeProgress(`🔍 Import exploration… ${progress.action}/${progress.max || actions} actions · ${progress.states} ${activePlatform === "web" ? "pages reached" : activePlatform === "ios" ? "structural states observed" : "screens reached"}`);
      },
      onStatus: (status) => console.error(`⏳ ${status}`),
      outDir,
      maxContracts,
    };
    let result;
    let failure = null;
    try {
      result = await initializeProductProject(initOptions);
    } catch (error) {
      failure = error;
      const choice = explore && error.details?.reason === "target-selection-required"
        ? await promptForInitTarget(error.details)
        : null;
      if (choice) {
        if (choice.platform === "ios") requireMacFor("iOS init exploration");
        console.error(`🎯 Exploring ${choice.platform}:${choice.name} (${choice.sourcePath})`);
        try {
          result = await initializeProductProject({ ...initOptions, platform: choice.platform, target: choice.selector });
          failure = null;
        } catch (retryError) {
          failure = retryError;
        }
      }
    }
    if (failure) {
      if (explore) finishProgress();
      printEngineError({ error: `Could not initialize repository: ${failure.message || String(failure)}`, details: failure.details || {} });
      process.exit(2);
    }
    if (explore) finishProgress();
    const built = { model: result.model, plan: result.plan };
    const written = result.written;
    const exploration = result.exploration;
    if (typeof flags["json-out"] === "string") {
      const out = path.resolve(flags["json-out"]);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify({
        model: built.model,
        plan: written?.plan || built.plan,
        ...(exploration ? { exploration } : {}),
        ...(result.selectedTarget ? { selectedTarget: result.selectedTarget } : {}),
        requirementScope: result.requirementScope,
      }, null, 2) + "\n");
    }
    const activeRequirements = result.requirementScope?.active || built.model.requirements;
    const deferredRequirements = result.requirementScope?.deferred || [];
    const blocking = activeRequirements.filter((item) => item.severity === "blocking");
    const deferredBlocking = deferredRequirements.filter((item) => item.severity === "blocking");
    const pending = (written?.plan || built.plan).items.filter((item) => item.decision === "pending");
    console.log(`🧭 Tapp init — ${built.model.application.name}`);
    console.log(`   targets: ${built.model.targets.length ? built.model.targets.map((target) => `${target.platform}:${target.name}`).join(", ") : "none"}`);
    console.log(`   UI Map: ${built.model.uiMap.status} · ${built.model.uiMap.nodeCount} states · ${built.model.uiMap.edgeCount} transitions`);
    if (exploration) console.log(`   Exploration: ${(exploration.findings || []).length} finding(s)${exploration.inconclusive ? " (inconclusive)" : ""} · ${exploration.uiMap.nodeCount} states · evidence: ${exploration.reportHtml || exploration.capture?.path || "capture recorded"}`);
    if (exploration?.managedRuntime) console.log(`   Managed web runtime: built/started ${exploration.target} for exploration and stopped it afterward · log: ${exploration.runtime.logPath}`);
    const selectedLabel = result.selectedTarget ? ` for ${result.selectedTarget.platform}:${result.selectedTarget.name}` : "";
    const deferredLabel = deferredBlocking.length ? ` · ${deferredBlocking.length} setup gap(s) on unselected target(s)` : "";
    console.log(`   release plan: ${(written?.plan || built.plan).items.length} item(s) · ${pending.length} pending review · ${blocking.length} blocking requirement(s)${selectedLabel}${deferredLabel}`);
    for (const requirement of activeRequirements) console.log(`   ${requirement.severity === "blocking" ? "❌" : "⚠️"} ${requirement.message} Next: ${requirement.remediation}`);
    for (const requirement of deferredRequirements) console.log(`   ℹ️ Unselected ${requirement.targetPlatform}:${requirement.targetName} setup gap: ${requirement.message} Next: ${requirement.remediation}`);
    if (written) console.log(`   model: ${written.modelPath}\n   plan: ${written.planPath}`);
    else console.log("   dry run: repository files were not changed");
    break;
  }

  case "plan": {
    const { flags, positionals } = parseVerbArgs(rest);
    const verb = positionals[0] || "show";
    const planPath = positionals[1] ? path.resolve(positionals[1]) : existingProjectArtifactPath(process.cwd(), "release-plan.json");
    if (!fs.existsSync(planPath)) {
      console.error(`❌ Release plan not found: ${planPath}`);
      process.exit(2);
    }
    let plan;
    try { plan = JSON.parse(fs.readFileSync(planPath, "utf8")); }
    catch (error) { console.error(`❌ Invalid release plan: ${error.message}`); process.exit(2); }
    if (verb === "show") {
      console.log(`📋 ${plan.application?.name || "Tapp"} release plan — ${plan.status}`);
      for (const item of plan.items || []) console.log(`   ${item.decision === "approved" || item.decision === "accepted" ? "✅" : item.decision === "rejected" ? "❌" : "⏳"} ${item.name} · ${item.criticality} · ${item.decision} · ${item.origin}`);
      break;
    }
    if (verb === "generate") {
      const projectDir = path.resolve(typeof flags["project-dir"] === "string" ? flags["project-dir"] : process.cwd());
      const { generateProductPlan } = await import(path.join(packageRoot, "mcp-server", "src", "product-operations.js"));
      let generated;
      try { generated = await generateProductPlan({ projectDir, planPath }); }
      catch (error) { console.error(`❌ Could not generate contract drafts: ${error.message || String(error)}`); process.exit(2); }
      console.log(`🧩 Contract drafts — ${generated.generated.length} compile-checked/untrusted · ${generated.blocked.length} blocked · ${generated.generatedTasks.length} grounded Task draft(s)`);
      for (const task of generated.generatedTasks) console.log(`   🧭 ${task.name} → ${task.path} (${task.platforms.join(", ")}); real replay still required`);
      for (const item of generated.generated) console.log(`   ✅ ${item.name} → ${item.path} (${item.staticValidation.map((entry) => `${entry.platform}:${entry.deterministicSteps}`).join(", ")}); real replay still required`);
      for (const item of generated.blocked) console.log(`   ⚠️ ${item.name}: ${item.reason}`);
      break;
    }
    if (verb === "validate") {
      const projectDir = path.resolve(typeof flags["project-dir"] === "string" ? flags["project-dir"] : process.cwd());
      const { validateProductPlan } = await import(path.join(packageRoot, "mcp-server", "src", "product-operations.js"));
      const engine = await engineImport();
      let validation;
      try {
        validation = await validateProductPlan({
          projectDir, planPath,
          items: typeof flags.item === "string" ? flags.item.split(",").map((item) => item.trim()).filter(Boolean) : [],
          platform: typeof flags.platform === "string" ? flags.platform.toLowerCase() : "",
          url: typeof flags.url === "string" ? flags.url : "",
          target: typeof flags.target === "string" ? flags.target : "",
          bundleId: typeof flags["bundle-id"] === "string" ? flags["bundle-id"] : "",
          appId: typeof flags["app-id"] === "string" ? flags["app-id"] : "",
          apkPath: typeof flags.apk === "string" ? path.resolve(flags.apk) : "",
          serial: typeof flags.serial === "string" ? flags.serial : "",
          timeout: flags.timeout,
          testEmail: typeof flags.email === "string" ? flags.email : undefined,
          testPassword: typeof flags.password === "string" ? flags.password : undefined,
          startWebTarget: engine.startManagedWebTarget,
          stopWebTarget: engine.stopManagedWebTarget,
          // Contract execution is emitted in full on stdout below. Keep build/runtime/replay
          // status live on stderr, but do not echo the execution transcript there as well — an
          // interactive terminal merges the streams and would otherwise show every result twice.
          onProgress: (entry) => { if (entry.text && entry.phase !== "execute") console.error(`⏳ ${entry.text}`); },
        });
      } catch (error) {
        console.error(`❌ Could not validate contract drafts: ${error.message || String(error)}`);
        process.exit(2);
      }
      for (const item of validation.results) {
        if (item.execution.stdout) process.stdout.write(item.execution.stdout + "\n");
        if (item.execution.stderr) process.stderr.write(item.execution.stderr + "\n");
      }
      const failed = validation.results.filter((item) => !item.passed).length;
      console.log(`🔎 Draft validation — ${validation.results.length - failed} passed · ${failed} failed on ${validation.platform}; trust requires every declared platform`);
      if (failed) process.exit(1);
      break;
    }
    if (verb === "promote") {
      const projectDir = path.resolve(typeof flags["project-dir"] === "string" ? flags["project-dir"] : process.cwd());
      const ids = typeof flags.item === "string" ? flags.item.split(",").map((item) => item.trim()).filter(Boolean) : [];
      const { promoteProductPlan } = await import(path.join(packageRoot, "mcp-server", "src", "product-operations.js"));
      let promoted;
      try { promoted = await promoteProductPlan({ projectDir, planPath, items: ids }); }
      catch (error) { console.error(`❌ Could not promote validated proposals: ${error.message || String(error)}`); process.exit(2); }
      console.log(`📦 Promoted validated proposals — ${promoted.promotedTasks.length} Task(s) · ${promoted.promotedContracts.length} release contract(s) · UI Map coverage updated`);
      for (const task of promoted.promotedTasks) console.log(`   🧭 ${task.name} → ${task.path}`);
      for (const contract of promoted.promotedContracts) console.log(`   ✅ ${contract.name} → ${contract.path}`);
      break;
    }
    if (verb !== "review") {
      console.error("usage: tapp plan show [.tapp/release-plan.json]\n       tapp plan review [.tapp/release-plan.json] --approve name[,name] --reject name[,name] --defer name[,name]\n       tapp plan generate [.tapp/release-plan.json] [--project-dir DIR]\n       tapp plan validate [.tapp/release-plan.json] --project-dir DIR --platform web [--url URL] [--target NAME|PATH]\n       tapp plan promote [.tapp/release-plan.json] --project-dir DIR [--item name[,name]]");
      process.exit(2);
    }
    const list = (value) => typeof value === "string" ? value.split(",").map((item) => item.trim()).filter(Boolean) : [];
    const decisions = { approve: list(flags.approve), reject: list(flags.reject), defer: list(flags.defer) };
    if (!Object.values(decisions).some((items) => items.length)) {
      console.error("❌ Provide at least one --approve, --reject, or --defer decision");
      process.exit(2);
    }
    const { reviewProductPlan } = await import(path.join(packageRoot, "mcp-server", "src", "product-operations.js"));
    const reviewProjectDir = typeof flags["project-dir"] === "string" ? path.resolve(flags["project-dir"])
      : isProjectArtifactDirectory(path.basename(path.dirname(planPath))) ? path.dirname(path.dirname(planPath)) : path.dirname(planPath);
    try { plan = reviewProductPlan({ projectDir: reviewProjectDir, planPath, ...decisions }).plan; }
    catch (error) { console.error(`❌ Could not review release plan: ${error.message || String(error)}`); process.exit(2); }
    console.log(`✅ Release plan updated — ${plan.items.filter((item) => ["approved", "accepted"].includes(item.decision)).length} accepted/approved · ${plan.items.filter((item) => item.decision === "rejected").length} rejected · ${plan.items.filter((item) => item.decision === "pending").length} pending`);
    break;
  }

  // ---- Zero-config verbs: the same engine the MCP tools use (exported by index.js),
  // invokable by any agent or human with no server setup at all.

  case "focus": {
    const { flags, positionals } = parseVerbArgs(rest);
    const query = positionals[0] || "";
    if (!query) {
      console.error('usage: tapp explore --goal "SCREEN OR CONTROL" [target] [--platform ios|android|web] [--project-dir REPO] [--target NAME|PATH] [--map FILE] [--out FILE]');
      process.exit(2);
    }
    let projectDir;
    try { projectDir = fs.realpathSync(path.resolve(typeof flags["project-dir"] === "string" ? flags["project-dir"] : process.cwd())); }
    catch { console.error("❌ --project-dir must be an existing repository directory"); process.exit(2); }
    const target = positionals[1] || (typeof flags.url === "string" ? flags.url : "");
    if (typeof flags["project-dir"] !== "string" && target && !/^https?:\/\//i.test(target)) {
      try {
        const targetPath = fs.realpathSync(path.resolve(target));
        if (fs.statSync(targetPath).isDirectory()) projectDir = targetPath;
      } catch { /* a bundle/application id is not a repository path */ }
    }
    let platform = requestedPlatform(flags, target);
    let modeledTarget = null;
    const directRuntimeTarget = /^https?:\/\//i.test(target) || /\.apk$/i.test(target)
      || (target && !fs.existsSync(path.resolve(target)));
    const modelPath = existingProjectArtifactPath(projectDir, "application-model.json");
    if (!directRuntimeTarget && fs.existsSync(modelPath)) {
      try {
        const model = JSON.parse(fs.readFileSync(modelPath, "utf8"));
        const { selectApplicationTarget } = await import(path.join(packageRoot, "mcp-server", "src", "ci-setup.js"));
        modeledTarget = selectApplicationTarget(model, {
          platform:typeof flags.platform === "string" ? flags.platform.toLowerCase() : "",
          target:typeof flags.target === "string" ? flags.target.trim() : "",
          useDefault:true,
        });
        platform = modeledTarget.platform;
      } catch (error) {
        let choices = [];
        try {
          const model = JSON.parse(fs.readFileSync(modelPath, "utf8"));
          choices = (model.targets || []).filter((item) => typeof flags.platform !== "string" || item.platform === flags.platform.toLowerCase());
        } catch { /* the primary parse/select error is printed below */ }
        printEngineError({ error:error.message || String(error), details:{ targets:choices } });
        process.exit(2);
      }
    }
    if (!DRIVEN_PLATFORMS.includes(platform)) refusePlatform(platform);
    const engine = await engineImport();
    let started = null;
    try {
      if (platform === "ios") {
        requireMacFor("iOS focused navigation");
        let bundleId;
        if (modeledTarget) {
          const resolved = await engine.resolveAppTarget(path.resolve(projectDir, modeledTarget.sourcePath || "."), {
            cwd:projectDir,
            scheme:modeledTarget.build?.scheme || modeledTarget.build?.proposedScheme || "",
            configuration:modeledTarget.build?.configuration || "Debug",
            onStatus:(status) => console.error(`⏳ ${status}`),
          });
          if (resolved.error) {
            printEngineError(resolved);
            process.exitCode = 1;
            break;
          }
          bundleId = resolved.bundleId;
          if (resolved.via) console.error(`🎯 Target: ${bundleId} — ${resolved.via}`);
        } else {
          const sim = await engine.ensureBootedSim({ autoBoot:true });
          if (sim.error) throw new Error(sim.error);
          bundleId = await resolveTargetOrExit(engine, target || projectDir);
        }
        const launch = iosLaunchOptions(flags, rest);
        started = await engine.startIosInteractiveSession(bundleId, engine.explorationEnvFromArgs({ testEmail:flags.email, testPassword:flags.password, ...launch }));
      } else if (platform === "android") {
        const explicitAndroid = typeof flags["app-id"] === "string" || /\.apk$/i.test(target)
          || (target && !fs.existsSync(path.resolve(target)));
        if (explicitAndroid) {
          const android = androidTarget(flags, target);
          started = await engine.startAndroidInteractiveSession(android.appId, { serial:android.serial, apkPath:android.apkPath, clearData:flags["keep-data"] !== true });
        } else {
          const prepared = await engine.prepareAndroidInteractiveTarget({
            projectDir,
            target:typeof flags.target === "string" ? flags.target : modeledTarget?.id || "",
            onStatus:(status) => console.error(`⏳ ${status}`),
          });
          if (prepared.error) {
            printEngineError(prepared);
            process.exitCode = 1;
            break;
          }
          console.error(`🎯 Target: ${prepared.appId} — built ${prepared.selectedTarget.name} → ${prepared.apkPath}`);
          started = await engine.startAndroidInteractiveSession(prepared.appId, {
            serial:typeof flags.serial === "string" ? flags.serial : undefined,
            apkPath:prepared.apkPath,
            clearData:flags["keep-data"] !== true,
          });
        }
      } else {
        started = /^https?:\/\//i.test(target)
          ? await engine.startWebInteractiveSession(target)
          : await engine.startManagedWebInteractiveSession({
              projectDir,
              requestedTarget:typeof flags.target === "string" ? flags.target : modeledTarget?.sourcePath || modeledTarget?.name || target,
              timeout:flags.timeout,
              testEmail:typeof flags.email === "string" ? flags.email : "",
              testPassword:typeof flags.password === "string" ? flags.password : "",
              onStatus:(status) => console.error(`⏳ ${status}`),
            });
      }
      if (started.error) {
        printEngineError(started);
        process.exitCode = 1;
        break;
      }
      const focused = await engine.focusInteractiveSession({ projectDir, query, platform, mapPath:typeof flags.map === "string" ? flags.map : "" });
      const { focusedTargetSummary } = await import(path.join(packageRoot, "mcp-server", "src", "focused-navigation.js"));
      console.log(focusedTargetSummary(focused));
      if (focused.execution?.status === "reached") {
        console.log(`\n⚡ Reached in ${(focused.execution.steps || []).length} route action(s).\n`);
        console.log(engine.formatScreen(focused.screenTitle, focused.elements));
        const frame = await engine.captureInteractiveSessionFrame(Number(flags.width) || 900);
        if (!frame.error) {
          const out = saveShot(frame, typeof flags.out === "string" ? path.resolve(flags.out) : null, `focus-${Date.now()}.${frame.mimeType === "image/png" ? "png" : "jpg"}`);
          console.log(`\n📸 Screenshot: ${out}`);
        }
      } else if (focused.execution?.status === "failed") {
        console.error(`\n❌ Observed route stopped: ${focused.execution.reason}`);
        process.exitCode = 1;
      } else {
        console.error("\nℹ️  Tapp located the source but did not drive an unobserved route. Ground the UI Map with `npx -y @aarwitz/tapp@latest init . --explore`.");
      }
    } catch (error) {
      console.error(`❌ ${error.message || String(error)}`);
      process.exitCode = 1;
    } finally {
      if (started) await engine.endInteractiveSession();
    }
    break;
  }

  case "explore": {
    const { flags, positionals } = parseVerbArgs(rest);
    const launchOptions = iosLaunchOptions(flags, rest);
    let target = positionals[0] || "";
    let baselineFindings;
    let baselineCaptureContext = null;
    if (flags.baseline) {
      try {
        const parsed = JSON.parse(fs.readFileSync(flags.baseline, "utf8"));
        baselineFindings = Array.isArray(parsed) ? parsed : parsed.findings;
        // Accept the 0.17.7 gate JSON's stamp-shaped `capture` too (explore JSON never
        // stamped that key — there it is the evidence-folder record).
        if (!Array.isArray(parsed)) baselineCaptureContext = parsed.captureContext || (parsed.capture?.viewport ? parsed.capture : null);
      } catch (e) {
        console.error(`❌ Could not read baseline ${flags.baseline}: ${e.message}`);
        process.exit(2);
      }
    }
    // The same honesty rule the CI gate applies: a baseline captured at another device/viewport
    // makes "resolved" a layout diff, not a fix — say so on the command the JSON hint points at.
    const applyCaptureMismatch = (structured) => {
      if (!structured?.regression || !baselineCaptureContext || !structured.captureContext) return;
      if (JSON.stringify(baselineCaptureContext) === JSON.stringify(structured.captureContext)) return;
      structured.regression.captureMismatch = { baseline: baselineCaptureContext, current: structured.captureContext };
      const describe = (c) => [c?.device, c?.viewport ? `${c.viewport.width}x${c.viewport.height}` : null, c?.deviceScaleFactor ? `@${c.deviceScaleFactor}x` : null].filter(Boolean).join(" ") || "unknown";
      console.error(`⚠️  Capture mismatch: the baseline was captured at ${describe(baselineCaptureContext)}, this run at ${describe(structured.captureContext)}. "Resolved" findings may reflect layout differences, not fixes — re-baseline at the same device/viewport to compare honestly.`);
    };
    const engine = await engineImport();
    // Source-preparing bare explore (ADR-0005 §5): no explicit target + a repo application model →
    // drive the model's default target end to end. Managed web is built/started/waited-for and
    // always stopped; iOS is built + installed on the simulator; Android is built to an APK +
    // installed. `--platform`/`--target` narrow which model target is chosen. With no model we fall
    // through to the ordinary target resolution below, so nothing regresses.
    if (!target && !flags["app-id"] && !flags.apk) {
      const modelPath = existingProjectArtifactPath(process.cwd(), "application-model.json");
      if (modelPath && fs.existsSync(modelPath)) {
        const modelPlatform = typeof flags.platform === "string" ? flags.platform.toLowerCase() : "";
        if (modelPlatform === "ios") requireMacFor("iOS testing");
        const onProgress = (p) =>
          writeProgress(`🔍 Exploring… ${p.action}/${p.max || flags.actions || 60} actions · ${p.states} states observed`);
        const r = await engine.runExploreTarget({
          projectDir: process.cwd(),
          platform: modelPlatform,
          target: typeof flags.target === "string" ? flags.target : "",
          maxActions: flags.actions,
          timeout: flags.timeout,
          testEmail: flags.email,
          testPassword: flags.password,
          ...launchOptions,
          baselineFindings,
          watch: flags.watch === true,
          surface: "cli",
          onProgress,
          onStatus: (t) => console.error(`ℹ️  ${t}`),
        });
        finishProgress();
        if (r.error) { printEngineError(r); process.exit(1); }
        applyCaptureMismatch(r.structured);
        console.log(r.text);
        if (flags.json && typeof flags.json === "string") {
          fs.writeFileSync(flags.json, JSON.stringify(r.structured, null, 2));
          console.log(`\n📄 Full report JSON: ${flags.json} (pass as --baseline next run to diff regressions)`);
          await keepThisRun(r.structured, `saved as ${flags.json}`);
        }
        break;
      }
    }
    const platform = requestedPlatform(flags, target);
    if (!DRIVEN_PLATFORMS.includes(platform)) refusePlatform(platform);
    if (platform === "ios") requireMacFor("iOS testing");
    if (platform === "macos") {
      requireMacFor("macOS application testing");
      if (!target) { console.error("❌ macOS exploration needs an application: tapp explore /Applications/Yours.app"); process.exit(2); }
    }
    if (flags.watch === true && platform !== "web") {
      console.error("❌ --watch is currently available for web exploration only");
      process.exit(2);
    }
    if (platform !== "ios" && Object.keys(launchOptions).length) {
      console.error("❌ --launch-arg and --launch-env apply only to iOS targets");
      process.exit(2);
    }
    if (platform === "web" && !/^https?:\/\//i.test(target)) {
      console.error("❌ Web exploration needs an http(s) URL");
      process.exit(2);
    }
    const bundleId = platform === "ios" ? await resolveTargetOrExit(engine, target) : null;
    const android = platform === "android" ? androidTarget(flags, target) : null;
    const progressMetric = platform === "web" ? "pages reached" : platform === "ios" ? "structural states observed" : platform === "macos" ? "window states observed" : "screens reached";
    const onProgress = (p) =>
      writeProgress(`🔍 Exploring… ${p.action}/${p.max || flags.actions || 60} actions · ${p.states} ${progressMetric}`);
    // --interactive: when the run meets a sign-in it has no credentials for, it stops and asks
    // here, on this terminal, the same way the desktop app asks in its chat. The answer goes to
    // the engine through a 0600 file it polls; --remember keeps it in the encrypted actor store
    // so the next run starts signed in. Nothing typed is echoed or logged.
    const interactive = flags.interactive === true && process.stdin.isTTY;
    if (flags.interactive === true && !process.stdin.isTTY) console.error("ℹ️  --interactive needs a terminal to ask on; running without it.");
    const inputResponsePath = interactive ? path.join(os.tmpdir(), `tapp-input-${process.pid}-${Date.now().toString(36)}.json`) : "";
    const actorName = typeof flags.actor === "string" && flags.actor ? flags.actor : (interactive ? "default" : "");
    const askOnTerminal = async (request) => {
      writeProgress("");
      process.stderr.write(`\n🔐 tapp found a sign-in on "${request.screen}". Go in? (press Enter on an empty field to skip)\n`);
      const values = {};
      for (const field of request.fields || []) {
        values[field.key] = await promptOnTerminal(`   ${field.label}${field.placeholder ? ` (${field.placeholder})` : ""}: `, { hidden: !!field.secure });
      }
      const filled = Object.values(values).some((v) => v);
      const action = filled ? "submit" : "skip";
      fs.writeFileSync(inputResponsePath, JSON.stringify({ requestId: request.requestId, action, values: filled ? values : {} }), { mode: 0o600 });
      if (action === "submit" && flags.remember === true) {
        const { ActorStore } = await import(path.join(packageRoot, "mcp-server", "src", "actor-store.js"));
        new ActorStore().write(target, actorName || "default", { credentials: { email: values.email || "", password: values.password || "" } });
        process.stderr.write(`   remembered for ${new URL(target).host} as actor "${actorName || "default"}"\n`);
      }
    };
    const onProgressWithAsk = (p) => { if (p.awaitInput && interactive) { askOnTerminal(p.awaitInput).catch(() => {}); return; } onProgress(p); };
    const r = platform === "web"
      ? await engine.runQaWeb({
          url: target,
          maxActions: flags.actions,
          timeout: flags.timeout,
          testEmail: flags.email,
          testPassword: flags.password,
          baselineFindings,
          watch: flags.watch === true,
          device: typeof flags.device === "string" ? flags.device : "",
          viewport: typeof flags.viewport === "string" ? flags.viewport : "",
          surface: "cli",
          onProgress: onProgressWithAsk,
          interactive,
          inputResponsePath,
          actor: actorName,
        })
      : platform === "android"
      ? await engine.runQaAndroid({
          ...android,
          maxActions: flags.actions,
          timeout: flags.timeout,
          testEmail: flags.email,
          testPassword: flags.password,
          baselineFindings,
          clearData: flags["keep-data"] !== true,
          surface: "cli",
          onProgress,
        })
      : platform === "macos"
      ? await engine.runQaMacos({
          appPath: target,
          maxActions: flags.actions,
          timeout: flags.timeout,
          testEmail: flags.email,
          testPassword: flags.password,
          baselineFindings,
          surface: "cli",
          onProgress,
        })
      : await engine.runQaIos({
          bundleId,
          maxActions: flags.actions,
          timeout: flags.timeout,
          args: { testEmail: flags.email, testPassword: flags.password, baselineFindings, ...launchOptions },
          device: typeof flags.device === "string" ? flags.device : "",
          surface: "cli",
          onProgress,
          onStatus: (text) => console.error(`⏳ ${text}`),
        });
    finishProgress();
    if (r.error) {
      printEngineError(r);
      process.exit(1);
    }
    applyCaptureMismatch(r.structured);
    console.log(r.text);
    if (flags.json && typeof flags.json === "string") {
      fs.writeFileSync(flags.json, JSON.stringify(r.structured, null, 2));
      console.log(`\n📄 Full report JSON: ${flags.json} (pass as --baseline next run to diff regressions)`);
      await keepThisRun(r.structured, `saved as ${flags.json}`);
    }
    break;
  }

  case "open": {
    const { flags, positionals } = parseVerbArgs(rest);
    const engine = await engineImport();
    const platform = requestedPlatform(flags, positionals[0] || "");
    if (platform === "web") {
      const url = positionals[0] || "";
      if (!/^https?:\/\//i.test(url)) {
        console.error("❌ Web open needs an http(s) URL");
        process.exit(2);
      }
      try {
        const { inspectWebPage } = await import(path.join(packageRoot, "mcp-server", "src", "web-explorer.js"));
        const snap = await inspectWebPage({
          url,
          timeoutMs: Number(flags.timeout) * 1000 || 15_000,
          tapText: typeof flags.tap === "string" ? flags.tap : "",
          waitForText: typeof flags["wait-for"] === "string" ? flags["wait-for"] : "",
          device: typeof flags.device === "string" ? flags.device : "",
          viewport: typeof flags.viewport === "string" ? flags.viewport : "",
          fullPage: flags["full-page"] === true,
        });
        const out = typeof flags.out === "string" ? path.resolve(flags.out) : path.join(tappHome, "shots", `web-${Date.now()}.png`);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, snap.image);
        console.log(`🌐 Opened \`${snap.url}\`\n`);
        if (typeof flags.tap === "string") console.log(`👆 Tapped \`${flags.tap}\`\n`);
        if (typeof flags["wait-for"] === "string") console.log(`⏳ Found \`${flags["wait-for"]}\`\n`);
        console.log(engine.formatScreen(snap.screenTitle, snap.elements));
        console.log(`\n📸 Screenshot: ${out}`);
        if (!snap.settled) console.error("⚠️ Page still showed a loading or changing state when the bounded wait ended.");
      } catch (error) {
        console.error(`❌ ${error.message || String(error)}`);
        const evidence = error.timeoutEvidence;
        if (evidence?.image) {
          const out = typeof flags.out === "string" ? path.resolve(flags.out) : path.join(tappHome, "shots", `web-timeout-${Date.now()}.png`);
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, evidence.image);
          console.error(`📸 Screenshot at timeout: ${out}`);
        }
        if (evidence?.visible?.length) console.error(`👀 Visible instead: ${evidence.visible.join(" · ")}`);
        process.exit(1);
      }
      break;
    }
    if (platform === "android") {
      const target = androidTarget(flags, positionals[0] || "");
      const { AndroidDriver } = await import(path.join(packageRoot, "mcp-server", "src", "android-driver.js"));
      const driver = new AndroidDriver(target);
      await driver.ensureDevice();
      if (target.apkPath) await driver.install(target.apkPath);
      const snap = await driver.launch({ clearData: flags["clear-data"] === true });
      const data = await driver.screenshot();
      console.log(`🚀 Launched \`${target.appId}\` (Android)\n`);
      console.log(engine.formatScreen(snap.screenTitle, snap.elements));
      const out = typeof flags.out === "string" ? flags.out : path.join(tappHome, "shots", `${target.appId}-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, data);
      console.log(`\n📸 Screenshot: ${out}`);
      break;
    }
    if (platform === "macos") {
      requireMacFor("Mac app testing");
      try {
        const { lookAtMacosApp, describeMacosScreen } = await import(path.join(packageRoot, "mcp-server", "src", "macos-driver.js"));
        const out = typeof flags.out === "string" ? path.resolve(flags.out) : path.join(tappHome, "shots", `macos-${Date.now()}.png`);
        const seen = lookAtMacosApp({ appPath: positionals[0], screenshotPath: out });
        console.log(describeMacosScreen(seen));
        if (seen.screenshot.status === "ok") console.log(`\n📸 Screenshot: ${out}`);
        else console.error(`⚠️ No picture: ${seen.screenshot.detail}`);
      } catch (error) {
        console.error(`❌ ${error.message || String(error)}`);
        process.exit(1);
      }
      break;
    }
    requireMacFor("tapp open");
    const sim = await engine.ensureBootedSim({ autoBoot: true });
    if (sim.error) {
      console.error(`❌ ${sim.error}`);
      process.exit(1);
    }
    if (sim.autoBooted) console.error(`📱 Booted ${sim.booted.name}`);
    const bundleId = await resolveTargetOrExit(engine, positionals[0]);
    const r = await engine.openApp(bundleId, {}, 1000, { device: typeof flags.device === "string" ? flags.device : "" });
    if (r.error) {
      console.error(`❌ ${r.error}`);
      process.exit(1);
    }
    console.log(`🚀 Launched \`${bundleId}\`\n`);
    console.log(engine.formatScreen(r.screenTitle, r.elements));
    if (r.img && !r.img.error) {
      const out = saveShot(r.img, typeof flags.out === "string" ? flags.out : null, `${bundleId}-${Date.now()}.jpg`);
      console.log(`\n📸 Screenshot: ${out}`);
    }
    break;
  }

  // `tapp session …` — the tap → inspect loop from a terminal. The browser outlives each
  // command (cli-session.js); what a step does to the page is shared with `tapp_session`
  // (web-session.js), so the two surfaces cannot drift apart again.
  case "session": {
    const { flags, positionals } = parseVerbArgs(rest);
    const action = (positionals[0] || "").toLowerCase();
    const value = positionals.slice(1).join(" ");
    const { SESSION_ACTIONS, startSession, actInSession, endSession, readSession, sessionAlive } =
      await import(path.join(packageRoot, "mcp-server", "src", "cli-session.js"));
    const engine = await engineImport();
    if (!action) {
      const running = readSession(tappHome);
      if (running && sessionAlive(running)) console.log(`A session is open on ${running.url}${running.screenTitle ? ` — ${running.screenTitle}` : ""}. Act on it, or \`tapp session end\`.`);
      else console.log(`No session is open. Start one: tapp session start <url>\n\n${safeCommandUsage("session")}`);
      break;
    }
    if (!SESSION_ACTIONS.includes(action)) {
      console.error(`❌ \`${action}\` is not a session action. One of: ${SESSION_ACTIONS.join(", ")}`);
      process.exit(2);
    }
    const show = (result) => {
      if (flags.json) { console.log(JSON.stringify(result, null, 2)); return; }
      if (typeof result.data === "string") { console.log(result.data); if (result.detail) console.error(`   ${result.detail}`); return; }
      if (result.screenTitle || result.elements) console.log(engine.formatScreen(result.screenTitle, result.elements || result.controls || []));
      if (result.effect) console.log(`↗️  ${result.effect}`);
      if (result.botProtection) console.log(`🛡️  ${result.botProtection.message}`);
      if (result.conversation) console.log(`💬 Chat${result.replyWait ? ` (reply after ${(result.replyWait.waitedMs / 1000).toFixed(1)} s${result.replyWait.timedOut ? ", still writing when tapp stopped waiting" : ""})` : ""}:\n${result.conversation.text.split("\n").map((line) => `   ${line}`).join("\n")}`);
      if (result.detail) console.error(`   ${result.detail}`);
    };
    try {
      if (action === "start") {
        const snapshot = await startSession({ home: tappHome, url: value, headed: flags.headed === true });
        if (!flags.json) console.log(`🧭 Session open on ${snapshot.url} (browser pid ${snapshot.pid}) — act on it, then \`tapp session end\`.`);
        show(snapshot);
        break;
      }
      if (action === "end") {
        const ended = await endSession({ home: tappHome });
        console.log(ended.ended ? "🧭 Session closed." : "No session was open.");
        break;
      }
      const cmd = { action };
      if (action === "tap" || action === "wait") { cmd.id = value; cmd.text = value; }
      if (action === "type") { cmd.text = value; cmd.id = typeof flags.into === "string" ? flags.into : ""; }
      if (action === "swipe") cmd.direction = value || "up";
      if (action === "select") { cmd.text = value; cmd.id = typeof flags.in === "string" ? flags.in : ""; }
      if (action === "press") { cmd.key = value || "Enter"; if (typeof flags.on === "string") cmd.id = flags.on; if (flags.times) cmd.times = Number(flags.times); }
      if (action === "open_url") cmd.url = value;
      if (action === "source") { cmd.query = value; if (typeof flags.file === "string") cmd.file = flags.file; if (flags.from) cmd.from = Number(flags.from); if (flags.lines) cmd.lines = Number(flags.lines); }
      if (action === "text") cmd.query = value;
      if (action === "network") { cmd.query = value; cmd.all = flags.all === true; }
      if (action === "request") { cmd.url = value; cmd.method = typeof flags.method === "string" ? flags.method : "GET"; if (typeof flags.body === "string") { try { cmd.body = JSON.parse(flags.body); } catch { cmd.body = flags.body; } } }
      if (action === "evaluate" || action === "script") {
        cmd.script = typeof flags.file === "string" ? fs.readFileSync(flags.file, "utf8") : value;
      }
      if (action === "steps") {
        const raw = typeof flags.file === "string" ? fs.readFileSync(flags.file, "utf8") : value;
        cmd.steps = JSON.parse(raw || "[]");
      }
      if (action === "save_flow") {
        cmd.name = value;
        cmd.replace = flags.replace === true;
        cmd.keepRecording = flags["keep-recording"] === true;
        if (typeof flags.url === "string") cmd.url = flags.url;
      }
      if (action === "login") { cmd.email = typeof flags.email === "string" ? flags.email : ""; cmd.password = typeof flags.password === "string" ? flags.password : ""; }
      const result = await actInSession({ home: tappHome, cmd, projectDir: process.cwd() });
      show(result);
      if (result.status !== "ok") { console.error(`❌ ${action}: ${result.status}${result.detail ? ` — ${result.detail}` : ""}`); process.exit(1); }
    } catch (error) {
      console.error(`❌ ${error.message || String(error)}`);
      process.exit(2);
    }
    break;
  }

  // `tapp look --text <url>` — the page's own words. The same read the flow runner's assert_text
  // and the read-only audit already take, offered where an agent asks for it.
  case "pagetext": {
    const { flags, positionals } = parseVerbArgs(rest);
    const url = positionals[0] || "";
    if (!/^https?:\/\//i.test(url)) {
      console.error("❌ `tapp look --text` needs an http(s) URL (it reads a rendered web page)");
      process.exit(2);
    }
    try {
      const { inspectWebPage } = await import(path.join(packageRoot, "mcp-server", "src", "web-explorer.js"));
      const snap = await inspectWebPage({
        url,
        timeoutMs: Number(flags.timeout) * 1000 || 15_000,
        screenshot: false,
        text: true,
        scroll: flags.scroll === true,
        tapText: typeof flags.tap === "string" ? flags.tap : "",
        waitForText: typeof flags["wait-for"] === "string" ? flags["wait-for"] : "",
        device: typeof flags.device === "string" ? flags.device : "",
        viewport: typeof flags.viewport === "string" ? flags.viewport : "",
      });
      if (flags.json) console.log(JSON.stringify({ platform: "web", url: snap.url, screenTitle: snap.screenTitle, settled: snap.settled, ...(snap.scrolled ? { scrolled: snap.scrolled } : {}), text: snap.text, textTruncated: snap.textTruncated, headings: snap.headings }, null, 2));
      else {
        console.log(snap.text || "(the page showed no text)");
        if (snap.textTruncated) console.error(`\n⚠️ Text was cut at ${snap.text.length} characters.`);
      }
      if (snap.scrolled && !snap.scrolled.complete) console.error(`⚠️ The page was still loading more after ${snap.scrolled.passes} scrolls — this is not the whole page.`);
      if (!snap.settled) console.error("⚠️ Page still showed a loading or changing state when the bounded wait ended.");
    } catch (error) {
      console.error(`❌ ${error.message || String(error)}`);
      process.exit(1);
    }
    break;
  }

  case "tree": {
    const { flags, positionals } = parseVerbArgs(rest);
    const engine = await engineImport();
    const platform = requestedPlatform(flags, positionals[0] || "");
    if (platform === "web") {
      const url = positionals[0] || "";
      if (!/^https?:\/\//i.test(url)) {
        console.error("❌ Web tree needs an http(s) URL");
        process.exit(2);
      }
      try {
        const { inspectWebPage } = await import(path.join(packageRoot, "mcp-server", "src", "web-explorer.js"));
        const snap = await inspectWebPage({
          url,
          timeoutMs: Number(flags.timeout) * 1000 || 15_000,
          screenshot: false,
          scroll: flags.scroll === true,
          tapText: typeof flags.tap === "string" ? flags.tap : "",
          waitForText: typeof flags["wait-for"] === "string" ? flags["wait-for"] : "",
          device: typeof flags.device === "string" ? flags.device : "",
          viewport: typeof flags.viewport === "string" ? flags.viewport : "",
        });
        if (flags.json) console.log(JSON.stringify({ platform: "web", url: snap.url, screenTitle: snap.screenTitle, settled: snap.settled, ...(snap.scrolled ? { scrolled: snap.scrolled } : {}), elements: snap.elements }, null, 2));
        else console.log(engine.formatScreen(snap.screenTitle, snap.elements));
        if (snap.scrolled && !snap.scrolled.complete) console.error(`⚠️ The page was still loading more after ${snap.scrolled.passes} scrolls — this is not the whole page.`);
        if (!snap.settled) console.error("⚠️ Page still showed a loading or changing state when the bounded wait ended.");
      } catch (error) {
        console.error(`❌ ${error.message || String(error)}`);
        process.exit(1);
      }
      break;
    }
    if (platform === "macos") {
      requireMacFor("Mac app testing");
      try {
        const { lookAtMacosApp, describeMacosScreen } = await import(path.join(packageRoot, "mcp-server", "src", "macos-driver.js"));
        const seen = lookAtMacosApp({ appPath: positionals[0] });
        if (flags.json) console.log(JSON.stringify({ platform: "macos", app: seen.app, screenTitle: seen.screenTitle, elements: seen.elements }, null, 2));
        else console.log(describeMacosScreen(seen));
      } catch (error) {
        console.error(`❌ ${error.message || String(error)}`);
        process.exit(1);
      }
      break;
    }
    if (platform === "android") {
      const input = positionals[0] || "";
      const hasTarget = !!(input || flags["app-id"] || flags.apk);
      const target = hasTarget
        ? androidTarget(flags, input)
        : { serial: typeof flags.serial === "string" ? flags.serial : undefined };
      const { AndroidDriver } = await import(path.join(packageRoot, "mcp-server", "src", "android-driver.js"));
      const driver = new AndroidDriver(target);
      await driver.ensureDevice();
      if (target.apkPath) await driver.install(target.apkPath);
      const snap = target.appId ? await driver.launch() : await driver.snapshot();
      if (flags.json) console.log(JSON.stringify({ platform: "android", appId: target.appId || null, activity: snap.activity, screenTitle: snap.screenTitle, elements: snap.elements }, null, 2));
      else console.log(engine.formatScreen(snap.screenTitle, snap.elements));
      break;
    }
    requireMacFor("tapp tree");
    const sim = await engine.ensureBootedSim({ autoBoot: true });
    if (sim.error) {
      console.error(`❌ ${sim.error}`);
      process.exit(1);
    }
    const bundleId = await resolveTargetOrExit(engine, positionals[0], { inspect: true });
    const r = await engine.captureUiTree(bundleId);
    if (r.error) {
      console.error(`❌ ${r.error}`);
      process.exit(1);
    }
    if (flags.json) {
      console.log(JSON.stringify({ screenTitle: r.screenTitle, elements: r.elements }, null, 2));
    } else {
      console.log(engine.formatScreen(r.screenTitle, r.elements));
      console.log("\n(full element list: tapp tree " + bundleId + " --json)");
    }
    break;
  }

  case "shot":
  case "screenshot": {
    requireMacFor("tapp shot");
    const { flags } = parseVerbArgs(rest);
    const engine = await engineImport();
    const img = await engine.captureScreenshotImage(flags.width ? Number(flags.width) : 1000);
    if (img.error) {
      console.error(`❌ ${img.error}`);
      process.exit(1);
    }
    const out = saveShot(img, typeof flags.out === "string" ? flags.out : null, `shot-${Date.now()}.jpg`);
    console.log(`📸 ${out} (${Math.round(img.bytes / 1024)}KB)`);
    break;
  }

  case "apps": {
    requireMacFor("tapp apps");
    const engine = await engineImport();
    const sim = await engine.ensureBootedSim({ autoBoot: true });
    if (sim.error) {
      console.error(`❌ ${sim.error}`);
      process.exit(1);
    }
    const la = await engine.listInstalledUserApps();
    if (la.error) {
      printEngineError(la);
      process.exit(1);
    }
    if (!la.apps.length) {
      console.log("No user apps installed on the booted simulator. Install one: tapp build (from your app repo), or xcrun simctl install booted path/to/App.app");
      break;
    }
    console.log("📱 Installed on the booted simulator:\n");
    for (const a of la.apps) console.log(`  ${a.bundleId}  (${a.name})`);
    console.log(`\nTest one: tapp explore <bundleId>`);
    break;
  }

  case "build": {
    requireMacFor("tapp build");
    const { flags, positionals } = parseVerbArgs(rest);
    const engine = await engineImport();
    const dir = positionals[0] ? path.resolve(positionals[0]) : process.cwd();
    console.error("⏳ Building for the simulator (a first build can take a few minutes)…");
    const built = await engine.buildAppForSim({
      dir,
      scheme: typeof flags.scheme === "string" ? flags.scheme : undefined,
      configuration: typeof flags.configuration === "string" ? flags.configuration : "Debug",
    });
    if (built.error) {
      printEngineError(built);
      process.exit(1);
    }
    const sim = await engine.ensureBootedSim({ autoBoot: true });
    if (sim.error) {
      console.error(`❌ ${sim.error}`);
      process.exit(1);
    }
    const inst = await engine.installAppOnBootedSim(built.appPath);
    if (inst.error) {
      printEngineError(inst);
      process.exit(1);
    }
    let modelRefresh = null;
    try {
      const { persistIosBuildValidation } = await import(path.join(packageRoot, "mcp-server", "src", "application-model.js"));
      modelRefresh = await persistIosBuildValidation({
        projectDir: dir,
        bundleId: inst.bundleId,
        container: built.container,
        scheme: built.scheme,
        configuration: built.configuration,
      });
    } catch (error) {
      console.error(`⚠️  Build succeeded, but Tapp could not refresh the existing application model: ${error.message || String(error)}`);
    }
    console.log(`🔨 Built ${path.basename(built.appPath)} (scheme ${built.scheme}) — installed as ${inst.bundleId}`);
    if (modelRefresh) console.log(`   application model refreshed: ${modelRefresh.modelPath}`);
    console.log(`\nNext: npx -y @aarwitz/tapp@latest explore ${inst.bundleId}`);
    break;
  }

  case "task": {
    const { flags, positionals } = parseVerbArgs(rest);
    const verb = positionals[0] || "validate";
    const taskPath = positionals[1] ? path.resolve(positionals[1]) : "";
    if (!["validate", "compile", "run"].includes(verb) || !taskPath) {
      console.error("usage: tapp validate <task.yml> [--platform ios|android|web] [--map .tapp/ui-map.json]\n       tapp validate <task.yml> --compile --platform PLATFORM [--inputs '{\"name\":\"value\"}'] [--out compiled.json]\n       tapp run <task.yml> --platform PLATFORM [--url URL|--bundle-id ID|--app-id ID] [--inputs JSON]");
      process.exit(2);
    }
    if (!fs.existsSync(taskPath)) { console.error(`❌ Task not found: ${taskPath}`); process.exit(2); }
    const { applyTaskCoverage, compileTaskSteps, loadTaskFile, loadTaskRegistry, validateTaskAgainstUiMap } = await import(path.join(packageRoot, "mcp-server", "src", "task-runtime.js"));
    let task;
    try { task = loadTaskFile(taskPath); }
    catch (error) { console.error(`❌ ${error.message}`); process.exit(2); }
    const platform = typeof flags.platform === "string" ? flags.platform.toLowerCase()
      : verb === "run" ? (typeof flags.url === "string" ? "web" : typeof flags["app-id"] === "string" || typeof flags.apk === "string" ? "android" : "ios") : "";
    if (platform && !DRIVEN_PLATFORMS.includes(platform)) refusePlatform(platform);
    let grounding = { errors: [], warnings: [] };
    let groundingMap = null;
    let groundingMapPath = null;
    if (typeof flags.map === "string") {
      groundingMapPath = path.resolve(flags.map);
      if (!fs.existsSync(groundingMapPath)) { console.error(`❌ UI Map not found: ${groundingMapPath}`); process.exit(2); }
      groundingMap = JSON.parse(fs.readFileSync(groundingMapPath, "utf8"));
      grounding = validateTaskAgainstUiMap(task, groundingMap, platform);
    }
    if (grounding.errors.length) { console.error(`❌ Task is not grounded: ${grounding.errors.join("; ")}`); process.exit(2); }
    if (flags["update-map"] === true) {
      if (!groundingMap || !groundingMapPath) { console.error("❌ --update-map requires --map <ui-map.json>"); process.exit(2); }
      fs.writeFileSync(groundingMapPath, JSON.stringify(applyTaskCoverage(groundingMap, task), null, 2) + "\n");
    }
    if (verb === "validate") {
      console.log(`✅ Valid Task — ${task.name} v${task.version}`);
      console.log(`   inputs: ${Object.keys(task.inputs || {}).join(", ") || "none"} · outputs: ${Object.keys(task.outputs || {}).join(", ") || "none"}`);
      console.log(`   coverage: ${(task.coverage?.nodes || []).length} states · ${(task.coverage?.edges || []).length} transitions`);
      for (const warning of grounding.warnings) console.log(`   ⚠️  ${warning}`);
      if (flags["update-map"] === true) console.log(`   map coverage updated: ${groundingMapPath}`);
      break;
    }
    let inputs = {};
    if (typeof flags.inputs === "string") {
      try { inputs = JSON.parse(flags.inputs); }
      catch { console.error("❌ --inputs must be a JSON object"); process.exit(2); }
      if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) { console.error("❌ --inputs must be a JSON object"); process.exit(2); }
    }
    let registry;
    try {
      registry = loadTaskRegistry({ sourcePath: taskPath });
      if (!registry.has(task.name)) registry.set(task.name, task);
    } catch (error) { console.error(`❌ ${error.message}`); process.exit(2); }
    const vars = {};
    const plan = [];
    let compiled;
    try { compiled = compileTaskSteps({ steps: [{ task: task.name, with: inputs }], registry, platform, flowVars: vars, plan }); }
    catch (error) { console.error(`❌ Could not compile Task: ${error.message}`); process.exit(2); }
    const flow = {
      name: `Task: ${task.name}`, kind: "flow", platform,
      app: typeof flags["bundle-id"] === "string" ? flags["bundle-id"] : typeof flags["app-id"] === "string" ? flags["app-id"] : task.app || "",
      url: typeof flags.url === "string" ? flags.url : task.url || "",
      reset: task.reset || "launch", vars: compiled.vars, steps: compiled.steps, taskPlan: compiled.plan,
    };
    const out = path.resolve(typeof flags.out === "string" ? flags.out : path.join(tappHome, "tasks", `${task.name}-${process.pid}-${Date.now()}.json`));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(flow, null, 2) + "\n");
    if (verb === "compile") {
      console.log(`✅ Compiled Task '${task.name}' → ${flow.steps.length} deterministic Flow steps\n${out}`);
      break;
    }
    const runArgs = [path.join(packageRoot, "bin", "tapp.js"), "flow", "run", out, "--platform", platform];
    for (const key of ["url", "bundle-id", "app-id", "apk", "serial", "email", "password"]) {
      if (typeof flags[key] === "string") runArgs.push(`--${key}`, flags[key]);
    }
    const result = spawnSync(process.execPath, runArgs, { stdio: "inherit", env: process.env });
    process.exit(result.status ?? 1);
  }

  case "flow": {
    const { flags, positionals } = parseVerbArgs(rest);
    const verb = positionals[0] || "run";
    const flowPath = positionals[1] || (verb === "run" || verb === "validate" ? "" : verb);
    if (verb === "example") {
      console.log(`# Tapp Flow — deterministic, keyless replay\nname: sign-in-smoke\nplatform: web\nurl: https://example.test/login\nsteps:\n  - login:\n      email: $TEST_EMAIL\n      password: $TEST_PASSWORD\n  - wait_for: Dashboard\n  - assert_screen: Dashboard\n`);
      break;
    }
    if (verb === "steps") {
      const { FLOW_ACTIONS } = await import(path.join(packageRoot, "mcp-server", "src", "flow-runtime.js"));
      if (flags.json === true) { console.log(JSON.stringify(FLOW_ACTIONS, null, 2)); break; }
      console.log("Flow step vocabulary — identical on ios, android, and web. Anything else fails `tapp flow validate`.\n");
      for (const a of FLOW_ACTIONS) console.log(`  ${a.action.padEnd(14)} target: ${a.target}\n  ${"".padEnd(14)} passes: ${a.passes}\n`);
      console.log("Targets are labels / accessibility ids / visible text, never coordinates. `assert_screen` checks the detected screen TITLE; use `assert_exists` for \"this text is on screen\".");
      break;
    }
    if (!["run", "validate"].includes(verb) || !flowPath) {
      console.error("usage: tapp validate --example\n       tapp flow steps [--json]\n       tapp run <flow.yml|glob> [...more] [--var NAME=VALUE ...] [--platform ios|android|web] [--actor NAME] [--email VALUE] [--password VALUE] [--url URL] [--app-id ID] [--apk FILE] [--serial ID] [--record out.mp4 [--hold 3s]] [--no-report]\n       tapp validate <flow.yml|glob> [...more]\n       Several Flows (or a glob) run in sequence and print one line per Flow; exit 1 if any failed.");
      process.exit(2);
    }
    // Several Flows in one command (field issue #9): the shell usually expands the glob, but a
    // quoted pattern arrives whole. Everyone writes this loop by hand otherwise.
    const expandFlowPattern = (pattern) => {
      if (!/[*?]/.test(pattern)) return [pattern];
      const dir = path.dirname(pattern);
      const rx = new RegExp(`^${path.basename(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
      try {
        return fs.readdirSync(dir).filter((name) => rx.test(name)).sort().map((name) => path.join(dir, name));
      } catch { return []; }
    };
    const flowPaths = positionals.slice(1).flatMap(expandFlowPattern);
    if (flowPaths.length > 1) {
      const passThrough = Object.entries(flags).flatMap(([key, value]) =>
        value === true ? [`--${key}`] : typeof value === "string" ? [`--${key}`, value] : []);
      const rows = [];
      for (const candidate of flowPaths) {
        const name = path.basename(candidate).replace(/\.(ya?ml|json)$/i, "");
        process.stderr.write(`▶️  ${name}\n`);
        const child = spawnSync(process.execPath, [path.join(packageRoot, "bin", "tapp.js"), "flow", verb, candidate, ...passThrough], { encoding: "utf8", env: process.env });
        const output = `${child.stdout || ""}\n${child.stderr || ""}`;
        // Prefer the cause tapp already distilled; never the last line of a boxed error (#23).
        const lines = output.split("\n");
        const errorAt = lines.findIndex((line) => line.trim().startsWith("❌"));
        // A validation error puts its reasons on the bullet lines under the ❌ headline; a
        // headline alone ("Invalid web Flow — b-bad:") names no cause.
        const headline = errorAt >= 0
          ? [lines[errorAt], ...(/[:：]\s*$/.test(lines[errorAt]) ? [lines[errorAt + 1] || ""] : [])].map((line) => line.trim()).filter(Boolean).join(" ")
          : "";
        const cause = (output.match(/^\s*(?:\*\*)?First failure:.*$/m)?.[0] || headline || "")
          .replace(/\*\*/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
        rows.push({ name, ok: (child.status ?? 1) === 0, cause });
      }
      const width = Math.max(...rows.map((row) => row.name.length));
      console.log("");
      for (const row of rows) console.log(`${row.name.padEnd(width)}  ${row.ok ? "PASS" : "FAIL"}${row.ok || !row.cause ? "" : `  ${row.cause}`}`);
      const failed = rows.filter((row) => !row.ok).length;
      console.log(`\n${rows.length - failed}/${rows.length} ${verb === "validate" ? "valid" : "passed"}`);
      process.exit(failed ? 1 : 0);
    }
    const absolute = path.resolve(flowPath);
    if (!fs.existsSync(absolute)) {
      console.error(`❌ Flow not found: ${absolute}`);
      process.exit(2);
    }
    const { loadFlowFile, validateFlowSteps } = await import(path.join(packageRoot, "mcp-server", "src", "flow-runtime.js"));
    let flow;
    try { flow = loadFlowFile(absolute); } catch (error) {
      console.error(`❌ Invalid Flow: ${error.message}`);
      process.exit(2);
    }
    if (!Array.isArray(flow.steps) || flow.steps.length === 0) {
      console.error("❌ Invalid Flow: steps must be a non-empty array");
      process.exit(2);
    }
    const platform = String(flags.platform || flow.platform || (flow.url || /^https?:\/\//i.test(flow.app || "") ? "web" : "ios")).toLowerCase();
    if (!DRIVEN_PLATFORMS.includes(platform)) {
      console.error(`❌ Unsupported Flow platform: ${platform}`);
      process.exit(2);
    }
    // Static step checks run before validate AND run: a Flow outside the vocabulary (or a
    // coordinate tap) can never replay, so it must not reach a simulator (feedback #2).
    const stepErrors = validateFlowSteps(flow, platform);
    if (stepErrors.length) {
      console.error(`❌ Invalid ${platform} Flow — ${flow.name || path.basename(absolute)}:\n${stepErrors.map((e) => `   • ${e}`).join("\n")}\n   Vocabulary: tapp flow steps`);
      process.exit(2);
    }
    if (verb === "validate") {
      const taskCount = Array.isArray(flow.taskPlan) ? flow.taskPlan.length : 0;
      console.log(`✅ Valid ${platform} Flow — ${flow.name} (${flow.steps.length} deterministic steps${taskCount ? ` compiled from ${taskCount} Task call${taskCount === 1 ? "" : "s"}` : ""})`);
      break;
    }
    const token = `${process.pid}-${Date.now()}`;
    const flowLog = path.join(tappHome, "flows", `${token}.log`);
    const evidenceDir = path.join(tappHome, "captures", `flow-${platform}-${token}`);
    fs.mkdirSync(path.dirname(flowLog), { recursive: true });
    {
      const { writeCaptureProvenance } = await import(path.join(packageRoot, "mcp-server", "src", "capture-provenance.js"));
      writeCaptureProvenance(evidenceDir, { kind: "flow", platform, target: path.relative(process.cwd(), absolute) || absolute });
    }
    const env = { ...process.env, FLOW_LOG: flowLog, TAPP_FLOW_EVIDENCE_DIR: evidenceDir };
    if (platform === "ios") {
      const launch = iosLaunchOptions(flags, rest);
      if (launch.appLaunchArgs) env.OCQA_APP_LAUNCH_ARGS_JSON = JSON.stringify(launch.appLaunchArgs);
      if (launch.appLaunchEnv) env.OCQA_APP_LAUNCH_ENV_JSON = JSON.stringify(launch.appLaunchEnv);
      // --device is a simulator name or UDID here (issue #31); the runner gets the UDID, and with
      // several simulators booted and none chosen the run refuses rather than guess.
      const sim = await (await engineImport()).ensureBootedSim({ device: typeof flags.device === "string" ? flags.device : "", onStatus: (text) => console.error(`⏳ ${text}`) });
      if (sim.error) { console.error(`❌ ${sim.error}`); process.exit(2); }
      // A real iPhone needs the whole phone environment (signing team, phone ids), not just a UDID.
      Object.assign(env, sim.env || { TAPP_UDID: sim.booted.udid });
    }
    if (typeof flags.email === "string") env.OCQA_TEST_EMAIL = flags.email;
    if (typeof flags.password === "string") env.OCQA_TEST_PASSWORD = flags.password;
    if (typeof flags.device === "string" && platform === "web") env.TAPP_WEB_DEVICE = flags.device;
    if (typeof flags.viewport === "string") env.TAPP_WEB_VIEWPORT = flags.viewport;
    if (typeof flags.actor === "string" && flags.actor) {
      const { readProjectConfig } = await import(path.join(packageRoot, "mcp-server", "src", "project-config.js"));
      const loaded = readProjectConfig(process.cwd());
      if (loaded.errors.length) { console.error(`❌ Invalid ${loaded.relativePath}: ${loaded.errors.join("; ")}`); process.exit(2); }
      const actor = loaded.config.actors?.[flags.actor];
      if (!actor) {
        console.error(`❌ Actor '${flags.actor}' is not configured in ${loaded.relativePath}. Run from the repository root, or configure it: tapp actor set ${flags.actor} --email-env ENV --password-env ENV`);
        process.exit(2);
      }
      // Actors store env-var NAMES only; resolve the values here. Explicit --email/--password win.
      for (const [credential, flagName, envKey] of [["email", "email", "OCQA_TEST_EMAIL"], ["password", "password", "OCQA_TEST_PASSWORD"]]) {
        if (typeof flags[flagName] === "string") continue;
        const binding = actor.credentials?.[credential];
        if (!binding) continue;
        const value = process.env[binding.env];
        if (!value) {
          console.error(`❌ Actor '${flags.actor}' binds ${credential} to $${binding.env}, but that environment variable is not set.`);
          process.exit(2);
        }
        env[envKey] = value;
      }
    }
    // Repeated --var NAME=VALUE. parseVerbArgs keeps only the last value for a repeated flag, so
    // read them off the argument list directly.
    const flowVars = {};
    for (let i = 0; i < rest.length - 1; i += 1) {
      if (rest[i] !== "--var") continue;
      const [name, ...value] = String(rest[i + 1]).split("=");
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !value.length) {
        console.error(`❌ --var expects NAME=VALUE (got '${rest[i + 1]}')`);
        process.exit(2);
      }
      flowVars[name] = value.join("=");
    }
    if (Object.keys(flowVars).length) env.TAPP_FLOW_VARS = JSON.stringify(flowVars);
    // Continue from the screen the app is already on. A demo told in several takes should not
    // restart and sign in again between them (TM-498). iOS today: the other drivers each have
    // their own notion of a session and are a separate decision.
    if (flags["no-relaunch"] === true) {
      if (platform !== "ios") {
        console.error(`❌ --no-relaunch applies to iOS flows today (this one is ${platform})`);
        process.exit(2);
      }
      env.TAPP_FLOW_CONTINUE = "1";
    }

    let invocation;
    if (platform === "web") {
      const url = typeof flags.url === "string" ? flags.url : flow.url || flow.app;
      if (!url) { console.error("❌ Web Flow needs `url:` or --url"); process.exit(2); }
      invocation = [process.execPath, [path.join(packageRoot, "scripts", "run-web-flow.js"), absolute, url]];
    } else if (platform === "android") {
      const target = androidTarget(flags, typeof flags["app-id"] === "string" ? flags["app-id"] : flow.app || "");
      invocation = [process.execPath, [path.join(packageRoot, "scripts", "run-android-flow.js"), absolute, target.appId, target.apkPath || "", target.serial || ""]];
    } else if (platform === "macos") {
      requireMacFor("macOS Flow replay");
      const app = typeof flags.app === "string" ? flags.app : flow.app || "";
      if (!app) { console.error("❌ A macOS Flow needs `app:` with the path to the application, or --app"); process.exit(2); }
      invocation = [process.execPath, [path.join(packageRoot, "scripts", "run-macos-flow.js"), absolute, app]];
    } else {
      requireMacFor("iOS Flow replay");
      invocation = ["bash", [path.join(packageRoot, "scripts", "run-flow.sh"), absolute, typeof flags["bundle-id"] === "string" ? flags["bundle-id"] : flow.app || ""]];
    }
    // --record / --hold (TM-497). tapp owns the recorder so the video and the step times come out
    // of the same run; before this the wrapper started simctl by hand and the two clocks drifted.
    const recordTo = typeof flags.record === "string" && flags.record ? path.resolve(flags.record) : "";
    let holdMs = 0;
    let recorder = null;
    if (recordTo || flags.hold !== undefined) {
      const { parseHold } = await import(path.join(packageRoot, "mcp-server", "src", "flow-recording.js"));
      try { holdMs = parseHold(flags.hold === true ? "" : flags.hold); }
      catch (error) { console.error(`❌ ${error.message}`); process.exit(2); }
    }
    if (recordTo) {
      if (platform !== "ios") { console.error(`❌ --record records an iOS simulator (this Flow is ${platform})`); process.exit(2); }
      if (env.TAPP_PHONE) { console.error("❌ --record records an iOS simulator; a real iPhone has no recorder tapp can drive (its screenshots are kept)."); process.exit(2); }
      const { prepareRecorder, recorderToolingError, startRecording } = await import(path.join(packageRoot, "mcp-server", "src", "sim-recorder.js"));
      const missing = recorderToolingError();
      if (missing) { console.error(`❌ ${missing}`); process.exit(2); }
      const ready = prepareRecorder(env.TAPP_UDID);
      if (!ready.ok) { console.error(`❌ ${ready.error}`); process.exit(2); }
      // One line, because a repair nobody is told about costs the same three re-records next time.
      for (const note of ready.repaired) console.log(`   recorder: ${note}`);
      recorder = startRecording({ udid: env.TAPP_UDID, out: recordTo, holdMs });
      // The recorder marks itself on a still screen; the flow must not start before that mark, or
      // the first change in the file is the app moving and the whole clock is wrong.
      await recorder.ready();
    }
    const flowStartedAtMs = Date.now();
    const result = spawnSync(invocation[0], invocation[1], { stdio: "inherit", env });
    if (recorder) {
      const stopped = await recorder.stop();
      if (!stopped.ok) {
        console.error(`\n⚠️ ${stopped.error}`);
      } else {
        const { flowStartedAtEpochMs, parseFlowSteps, writeStepsSidecar } = await import(path.join(packageRoot, "mcp-server", "src", "flow-recording.js"));
        const logText = fs.existsSync(flowLog) ? fs.readFileSync(flowLog, "utf8") : "";
        const steps = parseFlowSteps(logText);
        // The runner's own start, not this process's: on iOS most of a minute passes building and
        // launching the harness while the recorder is already rolling, and using the CLI's clock
        // puts every step that far too early in the video.
        const startedAt = flowStartedAtEpochMs(logText) ?? flowStartedAtMs;
        // The recorder writes a frame when the screen CHANGES, so a flow that ends on a still
        // screen leaves the file ending before the flow does and the last steps land past its end.
        // Cloning the final frame covers that gap; the hold comes on top of it. This happens
        // before the sidecar is written so the sidecar can be told the file's real length.
        const { padTail, tailMsFor } = await import(path.join(packageRoot, "mcp-server", "src", "sim-recorder.js"));
        const { stepsInVideoTime } = await import(path.join(packageRoot, "mcp-server", "src", "flow-recording.js"));
        const placed = stepsInVideoTime(steps, { flowStartedAtMs: startedAt, recordingStartedAtMs: stopped.startedAtMs });
        const lastStepEndMs = placed.length ? placed[placed.length - 1].end * 1000 : 0;
        // TAPP_RECORD_DEBUG keeps the capture exactly as simctl wrote it, before any tail is added,
        // and prints the two clocks. This is what a report of "the step times are wrong" needs:
        // every timing bug found while building this was invisible in the finished file.
        if (process.env.TAPP_RECORD_DEBUG === "1") {
          fs.copyFileSync(recordTo, `${recordTo}.raw.mp4`);
          console.error(`[record] capture ${(stopped.durationMs / 1000).toFixed(3)}s, ${stopped.frames} frames, first frame at ${stopped.startedAtMs}, flow started at ${startedAt} (+${((startedAt - stopped.startedAtMs) / 1000).toFixed(3)}s), last step ends ${(lastStepEndMs / 1000).toFixed(3)}s`);
          console.error(`[record] capture kept unpadded at ${recordTo}.raw.mp4`);
        }
        const held = padTail(recordTo, tailMsFor({ durationMs: stopped.durationMs, lastStepEndMs, holdMs }));
        if (held.error) console.error(`⚠️ ${held.error}`);
        const finalMs = held.durationMs ?? stopped.durationMs;
        // Say how much of the finished file is a held frame rather than captured picture. The
        // recorder stops writing when the screen stops changing, so the tail is always partly a
        // clone — a few seconds on a normal run. One take ended its capture 26 seconds before the
        // flow did and the rest was a single frozen frame, and the finished file gave no sign of
        // it; anyone editing that would have found out the hard way.
        const heldMs = Math.max(0, finalMs - stopped.durationMs);
        const sidecar = writeStepsSidecar(recordTo, steps, {
          flowStartedAtMs: startedAt, recordingStartedAtMs: stopped.startedAtMs, holdMs,
          name: flow.name || "", videoDurationMs: finalMs,
        });
        console.log(`\nRecording: ${recordTo} (${(finalMs / 1000).toFixed(1)}s — ${(stopped.durationMs / 1000).toFixed(1)}s captured${heldMs > 500 ? `, ${(heldMs / 1000).toFixed(1)}s holding the last screen` : ""})`);
        console.log(`Step times: ${sidecar.path} (${sidecar.steps.length} step${sidecar.steps.length === 1 ? "" : "s"} in the video's own seconds)`);
      }
    }
    const evidenceWritten = fs.existsSync(evidenceDir) && fs.readdirSync(evidenceDir).length > 0;
    if (evidenceWritten) console.log(`\nEvidence: ${evidenceDir}`);
    else console.error("\n⚠️ Evidence unavailable — the platform runner did not write any artifacts for this Flow run.");
    // A machine linked to an account reports how the journey went — the name and the result,
    // never the Flow, a credential or a screenshot (ADR-0011 §4). The same rule as the Studio on
    // this machine, so an iOS or Android journey run from a terminal shows on the account too.
    // `--no-report` keeps one run to itself; a Studio that cannot be reached never fails the run.
    if (flags["no-report"] !== true) {
      const { studioLinkFor, reportStudioJourney, flowResultFromLog } = await import(path.join(packageRoot, "mcp-server", "src", "studio-client.js"));
      const link = studioLinkFor();
      if (link) {
        const verdict = flowResultFromLog(fs.existsSync(flowLog) ? fs.readFileSync(flowLog, "utf8") : "") || {};
        try {
          await reportStudioJourney(link, { name: flow.name || path.basename(flowPath, path.extname(flowPath)), platform, url: flow.url || "", steps: (flow.steps || []).length, machine: os.hostname(), passed: verdict.passed ?? result.status === 0, executed: verdict.executed ?? 0, total: verdict.total ?? (flow.steps || []).length, failed: verdict.failed ?? 0 });
          console.log(`Reported to ${link.origin}${link.email ? ` as ${link.email}` : ""}`);
        } catch (error) { console.error(`⚠️ Could not report to ${link.origin}: ${error.message}`); }
      }
    }
    await pruneEvidenceQuietly();
    process.exit(result.status ?? 1);
  }

  case "contract": {
    const { flags, positionals } = parseVerbArgs(rest);
    const verb = positionals[0] || "validate";
    const contractPath = positionals[1] ? path.resolve(positionals[1]) : "";
    if (!["validate", "compile", "run"].includes(verb) || !contractPath) {
      console.error("usage: tapp validate <name.contract.ts> [--platform ios|android|web] [--map .tapp/ui-map.json]\n       tapp validate <name.contract.ts> --compile --platform PLATFORM [--out compiled.json]\n       tapp run <name.contract.ts> --platform PLATFORM [--url URL|--bundle-id ID|--app-id ID]");
      process.exit(2);
    }
    const {
      applyReleaseContractCoverage,
      compileReleaseContract,
      loadReleaseContractFile,
      validateReleaseContractAgainstUiMap,
    } = await import(path.join(packageRoot, "mcp-server", "src", "release-contract.js"));
    let contract;
    try { contract = await loadReleaseContractFile(contractPath); }
    catch (error) { console.error(`❌ ${error.message}`); process.exit(2); }
    const platform = String(flags.platform || (contract.platforms.length === 1 ? contract.platforms[0] : "")).toLowerCase();
    if (platform && !DRIVEN_PLATFORMS.includes(platform)) refusePlatform(platform);
    let grounding = { errors: [], warnings: [] };
    let groundingMap = null;
    let groundingMapPath = "";
    if (typeof flags.map === "string") {
      groundingMapPath = path.resolve(flags.map);
      if (!fs.existsSync(groundingMapPath)) { console.error(`❌ UI Map not found: ${groundingMapPath}`); process.exit(2); }
      groundingMap = JSON.parse(fs.readFileSync(groundingMapPath, "utf8"));
      grounding = validateReleaseContractAgainstUiMap(contract, groundingMap);
    }
    if (grounding.errors.length) { console.error(`❌ Release Contract is not grounded: ${grounding.errors.join("; ")}`); process.exit(2); }
    if (flags["update-map"] === true) {
      if (!groundingMapPath) { console.error("❌ --update-map requires --map <ui-map.json>"); process.exit(2); }
      fs.writeFileSync(groundingMapPath, JSON.stringify(applyReleaseContractCoverage(groundingMap, contract), null, 2) + "\n");
    }
    if (verb === "validate") {
      console.log(`✅ Valid Release Contract — ${contract.title} (${contract.criticality}, ${Object.keys(contract.actors).length} actor${Object.keys(contract.actors).length === 1 ? "" : "s"})`);
      console.log(`   platforms: ${contract.platforms.join(", ")} · ${contract.steps.length} business steps · ${contract.businessValue}`);
      for (const warning of grounding.warnings) console.log(`   ⚠️  ${warning}`);
      if (flags["update-map"] === true) console.log(`   map coverage updated: ${groundingMapPath}`);
      break;
    }
    let compiled;
    try { compiled = compileReleaseContract(contract, { platform, sourcePath: contractPath }); }
    catch (error) { console.error(`❌ Could not compile Release Contract: ${error.message}`); process.exit(2); }
    const out = path.resolve(typeof flags.out === "string" ? flags.out : path.join(tappHome, "contracts", `${contract.name}-${process.pid}-${Date.now()}.json`));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(compiled, null, 2) + "\n");
    if (verb === "compile") {
      console.log(`✅ Compiled Release Contract '${contract.name}' → ${compiled.steps.length} deterministic steps (${compiled.kind})\n${out}`);
      break;
    }
    const runArgs = [path.join(packageRoot, "bin", "tapp.js"), compiled.kind === "scenario" ? "scenario" : "flow", "run", out];
    for (const key of ["url", "bundle-id", "app-id", "apk", "serial", "email", "password"]) {
      if (typeof flags[key] === "string") runArgs.push(`--${key}`, flags[key]);
    }
    if (compiled.kind !== "scenario") runArgs.push("--platform", platform);
    const result = spawnSync(process.execPath, runArgs, { stdio: "inherit", env: process.env });
    process.exit(result.status ?? 1);
  }

  case "pr": {
    const { flags, positionals } = parseVerbArgs(rest);
    const verb = positionals[0] || "plan";
    if (!['plan', 'adopt'].includes(verb)) {
      console.error("usage: tapp plan pr --base BASE [--head HEAD] [--project-dir DIR] [--platform PLATFORM] [--map PATH] [--json-out PATH]\n       tapp plan pr --changed-files 'src/a.ts,src/b.ts' [options]\n       tapp plan pr --changed-files-file /path/to/files.json [options]\n       tapp plan adopt <executed-pr-plan.json> --item ID [--project-dir DIR]");
      process.exit(2);
    }
    const projectDir = path.resolve(typeof flags["project-dir"] === "string" ? flags["project-dir"] : process.cwd());
    if (verb === "adopt") {
      const prPlanPath = positionals[1];
      if (!prPlanPath || typeof flags.item !== "string") {
        console.error("usage: tapp plan adopt <executed-pr-plan.json> --item ID [--project-dir DIR] [--release-plan PATH]");
        process.exit(2);
      }
      const { adoptPrCoverageProposal } = await import(path.join(packageRoot, "mcp-server", "src", "pr-selection.js"));
      try {
        const adopted = adoptPrCoverageProposal({ projectDir, prPlanPath, item: flags.item, releasePlanPath: typeof flags["release-plan"] === "string" ? flags["release-plan"] : undefined });
        console.log(`📥 ${adopted.mode === "reconciled-existing" ? "Reconciled PR evidence into" : "Adopted"} ${adopted.item.name}${adopted.mode === "reconciled-existing" ? ` while preserving decision '${adopted.item.decision}'` : " as a pending release-plan item"}; no Task or contract was generated or trusted`);
        console.log(`   plan: ${adopted.path}\n   next: npx -y @aarwitz/tapp@latest plan review ${adopted.path} --approve ${adopted.item.id}`);
      } catch (error) { console.error(`❌ Could not adopt PR coverage proposal: ${error.message || String(error)}`); process.exit(2); }
      break;
    }
    const { buildPrContractPlan, changedFilesFromGit, changedSymbolEvidenceFromGit, parseChangedFiles, readChangedFilesFile } = await import(path.join(packageRoot, "mcp-server", "src", "pr-selection.js"));
    let changedFiles = [];
    let changedSymbolEvidence = [];
    if (typeof flags["changed-files"] === "string") {
      try { changedFiles = parseChangedFiles(flags["changed-files"]); }
      catch { console.error("❌ --changed-files must be a comma list or JSON string array"); process.exit(2); }
    } else if (typeof flags["changed-files-file"] === "string") {
      try { changedFiles = readChangedFilesFile(flags["changed-files-file"]); }
      catch (error) { console.error(`❌ ${error.message || String(error)}`); process.exit(2); }
    } else if (typeof flags.base === "string") {
      const head = typeof flags.head === "string" ? flags.head : "HEAD";
      try {
        changedFiles = changedFilesFromGit({ projectDir, base: flags.base, head });
        changedSymbolEvidence = changedSymbolEvidenceFromGit({ projectDir, base: flags.base, head });
      }
      catch (error) { console.error(`❌ ${error.message || String(error)}`); process.exit(2); }
    } else {
      console.error("❌ Provide --base <ref>, --changed-files <list>, or --changed-files-file <path>");
      process.exit(2);
    }
    if (!Array.isArray(changedFiles)) { console.error("❌ --changed-files JSON must be an array"); process.exit(2); }
    let plan;
    try {
      plan = await buildPrContractPlan({
        projectDir,
        changedFiles,
        changedSymbolEvidence,
        platform: typeof flags.platform === "string" ? flags.platform.toLowerCase() : "",
        mapPath: typeof flags.map === "string" ? flags.map : "",
      });
    } catch (error) { console.error(`❌ Could not build PR plan: ${error.message || String(error)}`); process.exit(2); }
    if (typeof flags["json-out"] === "string") fs.writeFileSync(path.resolve(flags["json-out"]), JSON.stringify(plan, null, 2) + "\n");
    console.log(`📋 PR contract plan — ${plan.selected.length} selected · ${plan.skipped.length} skipped · ${plan.explorationTargets.length} bounded exploration target(s) · ${plan.uncoveredChangedFiles.length} uncovered changed file(s)`);
    for (const contract of plan.selected) console.log(`   ✅ ${contract.name} (${contract.criticality}) — ${contract.reasons.map((reason) => reason.type).join(", ")}`);
    for (const target of plan.explorationTargets) {
      const navigation = target.navigation || {};
      const detail = navigation.route
        ? `${navigation.status} ${navigation.route}`
        : navigation.mode === "ui-map-path" && navigation.status === "replayable"
          ? `replayable via ${(navigation.steps || []).length} observed UI Map edge(s)`
          : `${navigation.status || "blocked"}: ${navigation.reason || "no replayable navigation reference"}`;
      console.log(`   🔎 ${target.node.name} — ${detail}`);
    }
    for (const file of plan.uncoveredChangedFiles) console.log(`   ⚠️  uncovered: ${file}`);
    break;
  }

  case "scenario": {
    const { flags, positionals } = parseVerbArgs(rest);
    const verb = positionals[0] || "run";
    const scenarioPath = positionals[1] || "";
    if (!["run", "validate"].includes(verb) || !scenarioPath) {
      console.error("usage: tapp run <scenario.yml> [--url URL]\n       tapp validate <scenario.yml>");
      process.exit(2);
    }
    const absolute = path.resolve(scenarioPath);
    if (!fs.existsSync(absolute)) {
      console.error(`❌ Scenario not found: ${absolute}`);
      process.exit(2);
    }
    const { loadScenarioFile, validateScenario } = await import(path.join(packageRoot, "mcp-server", "src", "scenario-runtime.js"));
    let scenario;
    try { scenario = loadScenarioFile(absolute); } catch (error) {
      console.error(`❌ Invalid Scenario: ${error.message}`);
      process.exit(2);
    }
    const errors = validateScenario(scenario);
    if (errors.length) {
      console.error(`❌ Invalid Scenario: ${errors.join("; ")}`);
      process.exit(2);
    }
    if (verb === "validate") {
      console.log(`✅ Valid web Scenario — ${scenario.name} (${Object.keys(scenario.actors).length} actors, ${scenario.steps.length} journey steps)`);
      break;
    }
    const token = `${process.pid}-${Date.now()}`;
    const flowLog = path.join(tappHome, "scenarios", `${token}.log`);
    const evidenceDir = path.join(tappHome, "captures", `scenario-web-${token}`);
    const env = { ...process.env, FLOW_LOG: flowLog, TAPP_FLOW_EVIDENCE_DIR: evidenceDir };
    const url = typeof flags.url === "string" ? flags.url : scenario.url || scenario.app || "";
    {
      const { writeCaptureProvenance } = await import(path.join(packageRoot, "mcp-server", "src", "capture-provenance.js"));
      writeCaptureProvenance(evidenceDir, { kind: "scenario", platform: "web", target: url || (path.relative(process.cwd(), absolute) || absolute) });
    }
    const result = spawnSync(process.execPath, [path.join(packageRoot, "scripts", "run-web-scenario.js"), absolute, url], { stdio: "inherit", env });
    if (fs.existsSync(flowLog)) spawnSync("python3", [path.join(packageRoot, "scripts", "flow_lib.py"), "report", flowLog], { stdio: "inherit" });
    console.log(`\nEvidence: ${evidenceDir}`);
    await pruneEvidenceQuietly();
    process.exit(result.status ?? 1);
  }

  case "map": {
    const { flags, positionals } = parseVerbArgs(rest);
    const verb = positionals[0] || "inspect";
    const { buildUiMapFromMarkers, diffUiMaps, mergeUiMaps, validateUiMap, writeUiMap } = await import(path.join(packageRoot, "mcp-server", "src", "ui-map.js"));
    if (verb === "build") {
      const markersPath = positionals[1] ? path.resolve(positionals[1]) : "";
      if (!markersPath || !fs.existsSync(markersPath)) {
        console.error(`❌ Markers not found: ${markersPath || "provide <ocqa-markers.txt>"}`);
        process.exit(2);
      }
      const platform = String(flags.platform || "ios").toLowerCase();
      if (!["ios", "android", "web"].includes(platform)) {
        refusePlatform(platform);
        process.exit(2);
      }
      const out = path.resolve(typeof flags.out === "string" ? flags.out : path.join(".tapp", "ui-map.json"));
      const observed = buildUiMapFromMarkers({
        markersPath,
        platform,
        target: typeof flags.target === "string" ? flags.target : "",
        runId: typeof flags["run-id"] === "string" ? flags["run-id"] : path.basename(path.dirname(markersPath)),
      });
      let map = observed;
      if (fs.existsSync(out) && flags.replace !== true) {
        try { map = mergeUiMaps(JSON.parse(fs.readFileSync(out, "utf8")), observed); }
        catch (error) { console.error(`❌ Could not merge existing UI Map: ${error.message}`); process.exit(2); }
      }
      writeUiMap(out, map);
      const controls = map.nodes.reduce((total, node) => total + node.controls.length, 0);
      console.log(`✅ UI Map updated — ${map.nodes.length} states · ${map.edges.length} transitions · ${controls} controls\n${out}`);
      break;
    }
    if (verb === "inspect") {
      const mapPath = positionals[1] ? path.resolve(positionals[1]) : existingProjectArtifactPath(process.cwd(), "ui-map.json");
      if (!fs.existsSync(mapPath)) { console.error(`❌ UI Map not found: ${mapPath}`); process.exit(2); }
      const map = JSON.parse(fs.readFileSync(mapPath, "utf8"));
      const errors = validateUiMap(map);
      if (errors.length) { console.error(`❌ Invalid UI Map: ${errors.join("; ")}`); process.exit(2); }
      const controls = map.nodes.reduce((total, node) => total + node.controls.length, 0);
      console.log(`🗺️  UI Map v${map.schemaVersion} — ${map.nodes.length} states · ${map.edges.length} transitions · ${controls} controls`);
      for (const node of map.nodes) console.log(`- ${node.name} · ${node.controls.length} controls · ${node.platforms.join("/")} · ${node.status}`);
      break;
    }
    if (verb === "diff") {
      const beforePath = positionals[1] ? path.resolve(positionals[1]) : "";
      const afterPath = positionals[2] ? path.resolve(positionals[2]) : "";
      if (!beforePath || !afterPath || !fs.existsSync(beforePath) || !fs.existsSync(afterPath)) {
        console.error("usage: tapp plan map diff <before.json> <after.json> [--comparable] [--json out.json]");
        process.exit(2);
      }
      const diff = diffUiMaps(JSON.parse(fs.readFileSync(beforePath, "utf8")), JSON.parse(fs.readFileSync(afterPath, "utf8")), { comparableFullSweep: flags.comparable === true });
      if (typeof flags.json === "string") fs.writeFileSync(path.resolve(flags.json), JSON.stringify(diff, null, 2) + "\n");
      console.log(`🗺️  UI Map diff — +${diff.addedNodes.length} states · ${diff.notObservedNodes.length} not observed · +${diff.addedEdges.length} transitions · ${diff.notObservedEdges.length} transitions not observed`);
      if (!diff.comparableFullSweep && (diff.notObservedNodes.length || diff.notObservedEdges.length)) console.log("ℹ️  Absence is not labeled a regression because the runs were not declared comparable full sweeps.");
      process.exit(diff.lostReachability.length || diff.lostTransitions.length ? 1 : 0);
    }
    console.error("usage: tapp plan map build <ocqa-markers.txt> [--platform ios|android|web] [--out .tapp/ui-map.json]\n       tapp plan map inspect [ui-map.json]\n       tapp plan map diff <before.json> <after.json> [--comparable]");
    process.exit(2);
  }

  case "audit": {
    const { flags, positionals } = parseVerbArgs(rest);
    const urls = [...positionals];
    // A bare switch before the URL (`--review https://…`) would otherwise eat the URL as its value.
    if (typeof flags.review === "string") { urls.unshift(flags.review); flags.review = true; }
    if (typeof flags.urls === "string") {
      try {
        for (const line of fs.readFileSync(flags.urls, "utf8").split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith("#")) urls.push(trimmed);
        }
      } catch (error) {
        console.error(`❌ Could not read --urls ${flags.urls}: ${error.message}`);
        process.exit(2);
      }
    }
    if (!urls.length || urls.some((u) => !/^https?:\/\//i.test(u))) {
      console.error(`usage: ${safeCommandUsage("audit")}`);
      process.exit(2);
    }
    const jsonMode = flags.json === true || typeof flags.json === "string";
    const say = (line) => { if (!jsonMode || typeof flags.json === "string") console.log(line); };
    try {
      const { auditWebSite } = await import(path.join(packageRoot, "mcp-server", "src", "web-explorer.js"));
      const { auditCaptureId } = await import(path.join(packageRoot, "mcp-server", "src", "web-audit.js"));
      const { splitObservations } = await import(path.join(packageRoot, "mcp-server", "src", "page-observations.js"));
      const capturesDir = flags["no-capture"] === true ? "" : path.join(tappHome, "captures");
      const common = {
        // A site audit that reads one page of an eight-page site and says nothing about the
        // other seven describes the homepage, not the site. Crawl by default; --pages still
        // sets it, including back down to 1.
        pages: Math.max(1, Number(flags.pages) || DEFAULT_AUDIT_PAGES),
        delayMs: flags.delay !== undefined ? Math.max(0, Number(flags.delay) || 0) : undefined,
        linkCheckLimit: flags.links !== undefined ? Math.max(0, Number(flags.links) || 0) : undefined,
        device: typeof flags.device === "string" ? flags.device : "",
        viewport: typeof flags.viewport === "string" ? flags.viewport : "",
        capturesDir,
      };
      const sites = [];
      for (const [index, url] of urls.entries()) {
        say(`🔎 Read-only audit — ${url}${common.pages > 1 ? ` (up to ${common.pages} pages)` : ""}`);
        let site;
        try {
          site = await auditWebSite({ ...common, url, captureId: capturesDir ? `${auditCaptureId()}${urls.length > 1 ? `-${index + 1}` : ""}` : "",
            onPage: (page, n) => say(`   ${n}. ${page.url} — ${page.controlsExamined} control(s), ${page.linksChecked.checked} link(s) checked, ${page.findings.length} finding(s)`) });
        } catch (error) {
          if (urls.length === 1) throw error;
          site = { kind: "tapp-structural-audit", readOnly: true, url, error: error.message || String(error), pagesAudited: 0, findingCounts: { critical: 0, high: 0, medium: 0, low: 0, total: 0 }, pages: [], capture: null };
          say(`   ❌ ${site.error}`);
        }
        // TM-1417: what the pages are for and whether they get it across. A model's opinion, so
        // it is asked for (--review), billed to the caller's own key, labelled advisory, and kept
        // out of the findings, the counts and the exit code.
        if (flags.review === true && !site.error) {
          const apiKey = String(process.env.ANTHROPIC_API_KEY || "").trim();
          if (!apiKey) say("   💬 --review needs ANTHROPIC_API_KEY; skipped");
          else {
            const { generateFirstImpressions } = await import(path.join(packageRoot, "mcp-server", "src", "personas.js"));
            const homeShot = site.pages?.[0]?.frame || site.pages?.[0]?.screenshot || "";
            site.firstImpressions = await generateFirstImpressions({ url, audit: site, screenshotPath: homeShot, apiKey });
            if (!site.firstImpressions.length) say("   💬 The review did not come back (model unavailable or unreadable answer); the audit above stands on its own");
            if (site.capture?.path) {
              try {
                fs.writeFileSync(path.join(site.capture.path, "audit.json"), JSON.stringify(site, null, 2));
                const reportPath = path.join(site.capture.path, "report.json");
                const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
                const enriched = { ...report, firstImpressions: site.firstImpressions };
                fs.writeFileSync(reportPath, JSON.stringify(enriched, null, 2));
                const { writeHtmlReport } = await import(path.join(packageRoot, "mcp-server", "src", "html-report.js"));
                writeHtmlReport(site.capture.path, { report: enriched, label: "Read-only audit" });
              } catch { /* the review is printed below either way */ }
            }
          }
        }
        sites.push(site);
        if (!jsonMode) {
          const findings = site.pages.flatMap((p) => p.findings);
          if (!site.error && !findings.length) console.log("   ✅ Nothing broken observed. Nothing was clicked — this is not a pass on behaviour.");
          for (const finding of findings) console.log(`   ${finding.severity === "high" || finding.severity === "critical" ? "🔴" : finding.severity === "medium" ? "🟠" : "🟡"} [${finding.type}] ${finding.title}`);
          // Not defects, and not in the exit code: what a person would notice, and what an
          // assistant acting for a customer meets. Two more counts the defect count never absorbs.
          // Unfinished copy and a sentence cut in half are worth a line each; thirty contrast
          // ratios are worth a number. Splitting them keeps the first kind readable.
          const { notable, lint } = splitObservations(site.observations || []);
          if (notable.length) {
            console.log(`   👀 ${notable.length} thing(s) a person would notice`);
            for (const o of notable) console.log(`      👀 [${o.type}] ${o.title}`);
          }
          if (lint.length) console.log(`   📏 ${lint.length} presentation detail(s) measured against a threshold (contrast, tap-target size, text size) — listed in report.html`);
          const forAssistants = site.forAssistants || [];
          if (forAssistants.length) {
            console.log(`   🤖 For assistants (not defects): ${forAssistants.length} thing(s) an assistant acting for a customer meets`);
            for (const item of forAssistants) console.log(`      🤖 [${item.type}] ${item.title}`);
          }
          const review = site.firstImpressions || [];
          if (review.length) {
            console.log(`   💬 What the pages are for — a model's advisory read (${review[0].source || "model"}), not a finding:`);
            for (const item of review) console.log(`      💬 ${item.page && item.page !== "/" ? `${item.page}: ` : ""}${item.title}${item.recommendation ? `\n         Try: ${item.recommendation}` : ""}`);
          } else if (flags.review !== true && process.env.ANTHROPIC_API_KEY && !site.error) {
            console.log("   💬 Add --review for an advisory read of what these pages are for (one model call on your ANTHROPIC_API_KEY)");
          }
          if (site.robotsBlocked?.length) console.log(`   robots.txt kept ${site.robotsBlocked.length} page(s) out of the crawl`);
          // Never let the page count go unsaid: an audit that stopped early described part of a site.
          if (site.pagesQueued) console.log(`   📄 ${site.pagesQueued} more same-origin page(s) were found and not audited — pass --pages ${site.pagesAudited + site.pagesQueued} to include them`);
          if (site.capture) console.log(`   📁 ${site.capture.path}\n   📄 ${site.capture.report}`);
        }
      }
      const totalFindings = sites.reduce((n, site) => n + site.findingCounts.total, 0);
      const payload = urls.length === 1 ? sites[0] : {
        kind: "tapp-structural-audit", readOnly: true, sites,
        totals: { sites: sites.length, pagesAudited: sites.reduce((n, site) => n + site.pagesAudited, 0), findings: totalFindings, failed: sites.filter((site) => site.error).length },
      };
      if (typeof flags.json === "string") {
        fs.writeFileSync(flags.json, JSON.stringify(payload, null, 2));
        console.log(`\n📄 Audit JSON: ${flags.json}`);
      } else if (flags.json === true) {
        console.log(JSON.stringify(payload, null, 2));
      } else if (urls.length > 1) {
        console.log(`\n${totalFindings} finding(s) across ${sites.length} site(s).`);
      }
      process.exit(totalFindings ? 1 : sites.some((site) => site.error) ? 2 : 0);
    } catch (error) {
      console.error(`❌ ${error.message || String(error)}`);
      process.exit(2);
    }
  }

  case "doctor": {
    const { flags: doctorFlags } = parseVerbArgs(rest);
    const jsonMode = doctorFlags.json === true;
    const report = { version: pkg.version, healthy: true, node: {}, python3: {}, disk: {},
      platforms: { ios: {}, macos: {}, android: {}, web: {} }, home: tappHome };
    const say = (line) => { if (!jsonMode) console.log(line); };
    const sayOk = (label, detail = "") => { if (!jsonMode) ok(label, detail); };
    const sayBad = (label, detail = "") => { if (!jsonMode) bad(label, detail); };
    say(`tapp v${pkg.version} — doctor\n`);
    let healthy = true;

    const major = Number(process.versions.node.split(".")[0]);
    report.node = { ok: major >= 20, version: process.versions.node };
    major >= 20 ? sayOk("Node", `v${process.versions.node}`) : (sayBad("Node", `v${process.versions.node} (need >= 20; Node 18 reached end of life in April 2025)`), (healthy = false));

    const python = run("python3", ["--version"]);
    report.python3 = { ok: python.code === 0, version: python.code === 0 ? python.stdout : null };
    python.code === 0 ? sayOk("python3", `${python.stdout} (used by Flows)`) : sayBad("python3", "not found — Flow replay needs python3 + pyyaml (everything else works)");
    // Hosted macOS runners ship python3 WITHOUT PyYAML (field issue #16) — check the module,
    // not just the interpreter, so `doctor` catches it before a Flow dies mid-CI.
    if (python.code === 0) {
      const pyyaml = run("python3", ["-c", "import yaml"]);
      report.pyyaml = { ok: pyyaml.code === 0 };
      pyyaml.code === 0 ? sayOk("PyYAML", "importable (YAML Flow replay)") : sayBad("PyYAML", "missing — `python3 -m pip install pyyaml` (YAML Flow replay needs it; JSON Flows work without)");
    }

    const { storagePreflight, formatStorage } = await import(path.join(packageRoot, "mcp-server", "src", "environment-preflight.js"));
    const storage = storagePreflight(tappHome);
    report.disk = { level: storage.level, message: storage.message || null };
    if (storage.level === "blocked") { sayBad("Disk space", storage.message); healthy = false; }
    else if (storage.level === "warning") say(`  ⚠️  Disk space — ${storage.message}`);
    else if (storage.level === "ok") sayOk("Disk space", storage.message);
    else say(`  ⬜ Disk space — ${storage.message || "could not be checked"}`);

    // What Tapp itself is holding, next to the machine's free space (TM-630): the disk line alone
    // let 3.4 GB of our own run evidence go unmentioned for three months.
    const { evidenceUsage, keepDays, DEFAULT_KEEP_DAYS, formatAge } =
      await import(path.join(packageRoot, "mcp-server", "src", "evidence-retention.js"));
    const usage = evidenceUsage();
    const days = keepDays();
    report.evidence = { runs: usage.runs, bytes: usage.bytes, keepDays: days };
    if (!usage.runs) sayOk("Evidence", `none kept yet (${days ? `removed after ${days} days` : "kept for ever"})`);
    else {
      const window = days
        ? `removed after ${days} days`
        : "kept for ever — TAPP_KEEP_EVIDENCE_DAYS is off";
      say(`  ${days ? "✅" : "⚠️ "} Evidence — ${formatStorage(usage.bytes)} in ${usage.runs} run${usage.runs === 1 ? "" : "s"}`
        + `${usage.oldestMs ? `, oldest ${formatAge(Date.now() - usage.oldestMs)}` : ""} · ${window}`);
    }

    // Evidence an older Tapp wrote into its own source checkout (TM-651): the clearing-out above
    // never looks there, so it stays until someone deletes it. Mentioned once it exists.
    const repoCaptures = path.join(packageRoot, "captures");
    const stray = evidenceUsage({ root: repoCaptures });
    report.strayEvidence = stray.runs ? { path: repoCaptures, runs: stray.runs, bytes: stray.bytes } : null;
    if (stray.runs) {
      say(`  ⚠️  Old evidence in the Tapp checkout — ${formatStorage(stray.bytes)} in ${stray.runs} run${stray.runs === 1 ? "" : "s"} at ${repoCaptures}`
        + ` · never cleared automatically; Tapp no longer writes there, so delete it once: rm -rf "${repoCaptures}"`);
    }

    say("\n  Platforms:");
    if (process.platform === "darwin") {
      const xcode = run("xcode-select", ["-p"]);
      const simctl = run("xcrun", ["simctl", "help"]);
      if (xcode.code === 0 && simctl.code === 0) {
        const ver = run("xcodebuild", ["-version"]).stdout.split("\n")[0];
        const booted = bootedSims();
        const xctestrun = harnessXctestrun();
        report.platforms.ios = { available: true, xcode: ver || "Xcode",
          bootedSimulator: booted.length ? booted[0].name : null, harnessCache: Boolean(xctestrun) };
        sayOk("iOS", `${ver || "Xcode"}; ${booted.length ? `${booted[0].name} booted` : "no simulator booted yet"}`);
        xctestrun ? sayOk("iOS harness cache", xctestrun) : say("  ⬜ iOS harness cache — builds on first use (or: npx -y @aarwitz/tapp@latest install)");
      } else {
        report.platforms.ios = { available: false, reason: "install Xcode + simulator runtime" };
        say("  ⬜ iOS — unavailable (install Xcode + simulator runtime)");
      }
    } else {
      report.platforms.ios = { available: false, reason: `requires macOS (this host: ${process.platform})` };
      say(`  ⬜ iOS — requires macOS (this host: ${process.platform})`);
    }

    // A real iPhone (ios-device.js): every step from "Xcode is signed in" to "tapp's runner starts
    // on the phone", each checked rather than assumed, with the one thing to do next. Optional:
    // a machine with no iPhone stays healthy.
    if (process.platform === "darwin" && report.platforms.ios.available) {
      const dev = await import(path.join(packageRoot, "mcp-server", "src", "ios-device.js"));
      if (typeof doctorFlags["ios-team"] === "string") {
        const wanted = doctorFlags["ios-team"].trim().toUpperCase();
        const teams = await dev.signingTeams();
        if (!teams.some((team) => team.id === wanted)) {
          sayBad("iPhone signing team", `${wanted} has no Apple Development certificate on this Mac. Teams here: ${teams.map((team) => `${team.id} (${team.name})`).join(", ") || "none"}`);
          healthy = false;
        } else {
          dev.writePhoneState(tappHome, { ...dev.readPhoneState(tappHome), team: wanted });
          sayOk("iPhone signing team", `${wanted} — tapp signs its test runner with it from now on`);
        }
      }
      let iphone = await dev.iphoneReadiness({ home: tappHome, xcode: report.platforms.ios.xcode });
      const pending = dev.nextIphoneStep(iphone.steps);
      if (doctorFlags.fix === true && pending?.id === "runner" && pending.who === "tapp") {
        const check = await dev.checkRunner({ phone: iphone.phone, team: iphone.team, home: tappHome, packageRoot, onProgress: (text) => say(`  iPhone: ${text}`) });
        if (check.locked) say(`  ⬜ ${dev.lockedMessage(iphone.phone)}`);
        iphone = await dev.iphoneReadiness({ home: tappHome, xcode: report.platforms.ios.xcode });
      }
      const next = dev.nextIphoneStep(iphone.steps);
      const phone = iphone.phone;
      report.platforms.iphone = {
        ready: !next,
        phone: phone ? { name: phone.name, model: phone.model, os: phone.os, udid: phone.udid, reachable: phone.reachable } : null,
        team: iphone.team ? iphone.team.id : null,
        steps: iphone.steps,
        next,
      };
      if (!next) sayOk("iPhone", `${phone.name} (${phone.model}) — run with --device phone`);
      else if (!iphone.phones.length && next.id === "connect") say("  ⬜ iPhone — optional: plug in an iPhone to test on a real phone, then run doctor again for its steps");
      else {
        say("  ⬜ iPhone — not ready yet:");
        for (const step of iphone.steps) say(`     ${step.ok ? "✅" : step === iphone.steps.find((s) => !s.ok) ? "👉" : "⬜"} ${step.text}`);
        say(`     Next${next.who === "tapp" ? " (tapp does this: `doctor --fix`)" : ""}: ${next.fix}`);
      }
    }

    // macOS desktop applications. The driver is the Accessibility API, which needs a one-time
    // permission nothing can grant for you — so report the permission, not just the platform.
    if (process.platform === "darwin") {
      try {
        const { macAccessibilityTrusted, ACCESSIBILITY_REMEDIATION } = await import(path.join(packageRoot, "mcp-server", "src", "macos-driver.js"));
        const trusted = macAccessibilityTrusted({ home: tappHome });
        report.platforms.macos = { available: trusted, accessibility: trusted, ...(trusted ? {} : { reason: "Accessibility permission not granted" }) };
        if (trusted) sayOk("macOS apps", "Accessibility permission granted");
        else say(`  ⬜ macOS apps — ${ACCESSIBILITY_REMEDIATION}`);
      } catch (error) {
        report.platforms.macos = { available: false, reason: String(error.message || error).slice(0, 160) };
        say(`  ⬜ macOS apps — ${String(error.message || error).slice(0, 120)}`);
      }
    } else {
      report.platforms.macos = { available: false, reason: `requires macOS (this host: ${process.platform})` };
      say(`  ⬜ macOS apps — requires macOS (this host: ${process.platform})`);
    }

    const { resolveAdbPath, resolveAndroidSdkRoot } = await import(path.join(packageRoot, "mcp-server", "src", "android-driver.js"));
    const adbPath = resolveAdbPath();
    const adb = adbPath ? run(adbPath, ["devices"]) : { code: 1, stdout: "" };
    if (adb.code === 0) {
      const devices = adb.stdout.split(/\r?\n/).slice(1).filter((line) => /\sdevice(?:\s|$)/.test(line));
      report.platforms.android = { adb: true, devicesConnected: devices.length };
      sayOk("Android", devices.length ? `${devices.length} connected emulator/device` : "adb available; no device connected");
    } else {
      report.platforms.android = { adb: false, devicesConnected: 0 };
      say("  ⬜ Android — adb not found (install Android SDK platform-tools)");
    }
    const { resolveJavaRuntime } = await import(path.join(packageRoot, "mcp-server", "src", "environment-preflight.js"));
    const java = resolveJavaRuntime();
    const androidSdkRoot = resolveAndroidSdkRoot();
    report.platforms.android.sourceBuilds = Boolean(java && androidSdkRoot);
    if (java && androidSdkRoot) sayOk("Android source builds", `${java.version || java.javaHome}; SDK ${androidSdkRoot}`);
    else {
      const missing = [!java ? "JDK 17" : "", !androidSdkRoot ? "Android SDK root" : ""].filter(Boolean).join(" and ");
      say(`  ⬜ Android source builds — install/configure ${missing} (prebuilt APK testing still works)`);
    }

    try {
      const { chromium } = await import("playwright");
      // Launch for real rather than stat the path executablePath() reports.
      // They are not the same question: web Flows launch headless, Playwright
      // may serve that from a separate binary, and executablePath() answers
      // for the full browser either way — so a stat can say Web is ready while
      // every launch fails on a binary nobody was asked to install. Whatever a
      // future Playwright resolves headless to, opening and closing one is the
      // only answer that stays true.
      let executable = "";
      try { executable = chromium.executablePath(); } catch { /* the launch below is the real check */ }
      let launchError = "";
      try {
        const probe = await chromium.launch({ headless: true });
        await probe.close();
      } catch (error) {
        launchError = String(error?.message || error).split("\n").find((line) => line.trim()) || "";
      }
      if (!launchError) {
        report.platforms.web = { available: true, chromium: executable };
        sayOk("Web", `Playwright + Chromium${executable ? ` (${executable})` : ""}`);
      } else {
        report.platforms.web = { available: false, reason: "Chromium browser missing for tapp's own Playwright (run: npx -y @aarwitz/tapp@latest doctor --fix)", detail: launchError };
        say("  ⬜ Web — Playwright installed; the browser build it needs is missing. Run: npx -y @aarwitz/tapp@latest doctor --fix");
        say(`     ${launchError}`);
      }
    } catch {
      report.platforms.web = { available: false, reason: "Playwright not installed" };
      say("  ⬜ Web — run: npx -y @aarwitz/tapp@latest doctor --fix (installs Playwright and the browser build tapp needs)");
    }

    report.healthy = healthy;

    // `--install`: do the missing work rather than printing a command for it (ADR-0015). The
    // same steps the Studio's "Set this machine up" runs, for a machine with no browser on it —
    // which is how an agent on a headless box meets tapp.
    if (doctorFlags.fix === true) {
      const { setupPlan, automaticSteps, runSetupStep, SETUP_STEPS } = await import(path.join(packageRoot, "mcp-server", "src", "machine-setup.js"));
      const engines = (await import(path.join(packageRoot, "mcp-server", "src", "engines.js"))).detectEngines();
      const plan = setupPlan({ report, engines });
      const todo = automaticSteps(plan);
      const installed = [];
      if (!todo.length) say("\nNothing to install: this machine already has what tapp can install for it.");
      else {
        say(`\nInstalling ${todo.length} thing(s) into ${tappHome}/tools — no administrator, nothing outside that folder.`);
        for (const id of todo) {
          const step = SETUP_STEPS.find((candidate) => candidate.id === id);
          try {
            await runSetupStep(id, { home: tappHome, packageRoot, onProgress: (text) => say(`  ${step.label}: ${text}`) });
            installed.push(id);
            sayOk(step.label, "installed");
          } catch (error) {
            healthy = false;
            sayBad(step.label, error.message || String(error));
          }
        }
      }
      // The services this project runs on, found from the project and signed in with each
      // vendor's own login (project-services.js) — the person is at this terminal to click.
      const { detectServices, signInService } = await import(path.join(packageRoot, "mcp-server", "src", "project-services.js"));
      for (const service of detectServices(process.cwd())) {
        try {
          const outcome = await signInService(service.id, { home: tappHome, say: (text) => say(`  👉 ${text}`), onProgress: () => {} });
          if (outcome.done) sayOk(service.label, outcome.already ? "already signed in" : "signed in");
          else if (outcome.waiting) say(`  ⬜ ${outcome.waiting}`);
          if (outcome.done && !outcome.already) installed.push(`service:${service.id}`);
        } catch (error) {
          healthy = false;
          sayBad(service.label, error.message || String(error));
        }
      }
      // What only a person may finish, named once, with no pretence that tapp could do it.
      for (const step of plan.filter((candidate) => !candidate.automatic && candidate.state === "needs-you")) {
        say(`  ⬜ ${step.label} — ${step.why}`);
      }
      report.fixed = installed;
      report.healthy = healthy;
      if (!jsonMode && installed.length) say("\nRe-run `npx -y @aarwitz/tapp@latest doctor` to see this machine as it is now.");
    }

    if (jsonMode) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`\n  Home: ${tappHome}`);
      console.log(healthy
        ? "\nReady. Start with:\n  npx -y @aarwitz/tapp@latest open [target]\n  npx -y @aarwitz/tapp@latest explore [target]"
        : "\nFix the ❌ items above, then re-run: npx -y @aarwitz/tapp@latest doctor");
    }
    process.exit(healthy ? 0 : 1);
  }

  case "install": {
    console.log("Preparing the iOS exploration harness…");
    let booted = bootedSims();
    if (!booted.length) {
      const sim = bootBestSimulator();
      if (!sim) {
        console.error("❌ No iOS simulator available. Install one via Xcode → Settings → Platforms.");
        process.exit(1);
      }
      booted = [sim];
    }
    const r = spawnSync("bash", [path.join(packageRoot, "scripts", "quick-capture.sh"), "build-harness"], {
      stdio: "inherit",
    });
    process.exit(r.status ?? 1);
  }

  case "actor": {
    const { flags, positionals } = parseVerbArgs(rest);
    const verb = positionals[0] || "list";
    if (!["list", "set"].includes(verb)) {
      console.error("usage: tapp plan actor list [repo] [--json]\n       tapp plan actor set NAME [repo] [--role ROLE] [--session default|isolated] [--provisioning existing|seeded|api|unknown] [--credential name=ENV_NAME] [--email-env ENV_NAME] [--password-env ENV_NAME] [--replace]");
      process.exit(2);
    }
    const projectValue = verb === "set" ? positionals[2] : positionals[1];
    let projectDir;
    try { projectDir = fs.realpathSync(path.resolve(projectValue || process.cwd())); }
    catch { console.error(`❌ Repository directory not found: ${projectValue || process.cwd()}`); process.exit(2); }
    const { configureActor, readProjectConfig } = await import(path.join(packageRoot, "mcp-server", "src", "project-config.js"));
    if (verb === "list") {
      const loaded = readProjectConfig(projectDir);
      if (loaded.errors.length) { console.error(`❌ Invalid ${loaded.relativePath}: ${loaded.errors.join("; ")}`); process.exit(2); }
      if (flags.json === true) console.log(JSON.stringify({ path: loaded.path, exists: loaded.exists, actors: loaded.config.actors || {} }, null, 2));
      else {
        const actors = Object.entries(loaded.config.actors || {});
        console.log(`👥 Tapp actors — ${actors.length} configured · ${loaded.relativePath}`);
        for (const [name, actor] of actors) console.log(`   ${name} · role ${actor.role || "unspecified"} · ${actor.session || "default"} session · ${actor.provisioning || "existing"} · credentials ${Object.entries(actor.credentials || {}).map(([key, binding]) => `${key}=$${binding.env}`).join(", ") || "none"}`);
      }
      break;
    }
    const name = positionals[1] || "";
    const allowed = new Set(["role", "session", "provisioning", "credential", "email-env", "password-env", "replace"]);
    const suppliedFlags = rest.filter((value) => value.startsWith("--")).map((value) => value.slice(2));
    const unsupported = suppliedFlags.filter((value) => !allowed.has(value));
    if (unsupported.length) {
      console.error(`❌ Unsupported actor flag(s): ${[...new Set(unsupported)].join(", ")}. Credential values are never accepted; bind names with --credential name=ENV_NAME.`);
      process.exit(2);
    }
    const credentials = {};
    const bindings = [
      ...repeatedFlagValues(rest, "credential"),
      ...(typeof flags["email-env"] === "string" ? [`email=${flags["email-env"]}`] : []),
      ...(typeof flags["password-env"] === "string" ? [`password=${flags["password-env"]}`] : []),
    ];
    for (const value of bindings) {
      const match = /^([a-z][A-Za-z0-9_-]{0,63})=([A-Z_][A-Z0-9_]{0,127})$/.exec(value);
      if (!match) { console.error(`❌ Invalid credential binding '${value}'; expected name=UPPERCASE_ENV_NAME`); process.exit(2); }
      credentials[match[1]] = { env: match[2] };
    }
    try {
      const result = configureActor(projectDir, {
        name,
        role: typeof flags.role === "string" ? flags.role : "",
        session: typeof flags.session === "string" ? flags.session : "default",
        provisioning: typeof flags.provisioning === "string" ? flags.provisioning : "existing",
        credentials,
        replace: flags.replace === true,
      });
      console.log(`✅ Actor '${name}' configured — ${result.actor.session} session · ${result.actor.provisioning} provisioning`);
      console.log(`   ${result.path}`);
      console.log(`   bindings: ${Object.entries(result.actor.credentials).map(([key, binding]) => `${key}=$${binding.env}`).join(", ") || "none"}`);
      const { refreshExistingInitArtifacts } = await import(path.join(packageRoot, "mcp-server", "src", "application-model.js"));
      let refreshed = null;
      let refreshWarning = "";
      try { refreshed = await refreshExistingInitArtifacts({ projectDir }); }
      catch (error) { refreshWarning = error.message || String(error); }
      console.log(`   No credential values were accepted or written.${refreshed ? ` Application model refreshed: ${refreshed.modelPath}` : " Run npx -y @aarwitz/tapp@latest init when you are ready to create the application model."}`);
      if (refreshWarning) console.error(`⚠️  Actor was saved, but Tapp could not refresh the existing application model: ${refreshWarning}`);
    } catch (error) { console.error(`❌ Actor not configured: ${error.message || String(error)}`); process.exit(2); }
    break;
  }

  case "baseline": {
    const { flags, positionals } = parseVerbArgs(rest);
    const verb = positionals[0] || "create";
    if (verb !== "create") {
      console.error("usage: tapp ci baseline [repo] [--platform ios|android|web] [--target ID|NAME|PATH] [--from gate-report.json] [--replace]\n       Without --from, Tapp builds/starts the selected target, runs the full portable gate, and saves only a successful conclusive report.");
      process.exit(2);
    }
    const projectDir = fs.realpathSync(path.resolve(positionals[1] || (typeof flags["project-dir"] === "string" ? flags["project-dir"] : process.cwd())));
    const modelPath = typeof flags.model === "string" ? path.resolve(projectDir, flags.model) : existingProjectArtifactPath(projectDir, "application-model.json");
    if (!modelPath.startsWith(projectDir + path.sep) || !fs.existsSync(modelPath)) {
      console.error(`❌ Application model not found inside the repository: ${modelPath}\n   Run npx -y @aarwitz/tapp@latest init --explore, review/generate/validate/promote the plan, then create the baseline.`);
      process.exit(2);
    }
    let model;
    try { model = JSON.parse(fs.readFileSync(modelPath, "utf8")); }
    catch (error) { console.error(`❌ Invalid application model: ${error.message}`); process.exit(2); }
    const { selectApplicationTarget } = await import(path.join(packageRoot, "mcp-server", "src", "ci-setup.js"));
    const { createProductBaseline, prepareProductTarget, runProductGate } = await import(path.join(packageRoot, "mcp-server", "src", "product-operations.js"));
    let selectedTarget;
    try {
      selectedTarget = selectApplicationTarget(model, {
        platform: typeof flags.platform === "string" ? flags.platform.toLowerCase() : "",
        target: typeof flags.target === "string" ? flags.target : "",
      });
    } catch (error) { console.error(`❌ ${error.message}`); process.exit(2); }

    let reportPath = typeof flags.from === "string" ? path.resolve(flags.from) : "";
    if (!reportPath) {
      const actions = flags.actions === undefined ? 40 : Number(flags.actions);
      const timeout = flags.timeout === undefined ? 600 : Number(flags.timeout);
      if (!Number.isInteger(actions) || actions < 1 || !Number.isInteger(timeout) || timeout < 1) {
        console.error("❌ --actions and --timeout must be positive integers");
        process.exit(2);
      }
      if (selectedTarget.platform === "ios") requireMacFor("iOS baseline creation");
      const engine = await engineImport();
      let prepared;
      try {
        prepared = await prepareProductTarget({
          projectDir, platform:selectedTarget.platform, target:selectedTarget.id,
          appPath:typeof flags.app === "string" ? path.resolve(flags.app) : "",
          apkPath:typeof flags.apk === "string" ? path.resolve(flags.apk) : "",
          bundleId:typeof flags["bundle-id"] === "string" ? flags["bundle-id"] : "",
          appId:typeof flags["app-id"] === "string" ? flags["app-id"] : "",
          scheme:typeof flags.scheme === "string" ? flags.scheme : "",
          configuration:typeof flags.configuration === "string" ? flags.configuration : "",
          buildIos:engine.buildAppForSim,
          buildAndroid:engine.buildAndroidApp,
          onProgress:(entry) => { if (entry.text) console.error(`⏳ ${entry.text}`); },
        });
      } catch (error) { console.error(`❌ ${error.message || String(error)}`); process.exit(2); }
      const { appPath = "", bundleId = "", appId = "", apkPath = "" } = prepared.runtime;
      console.error(`🧪 Establishing a conclusive ${selectedTarget.platform}:${selectedTarget.name} baseline through the ordinary release gate…`);
      let gate;
      try {
        gate = await runProductGate({
          projectDir,
          platform: selectedTarget.platform,
          target: selectedTarget.id,
          url: typeof flags.url === "string" ? flags.url : prepared.runtime.url || "",
          appPath,
          bundleId,
          appId,
          apkPath,
          serial: typeof flags.serial === "string" ? flags.serial : "",
          device: typeof flags.device === "string" ? flags.device : "",
          flows: typeof flags.flows === "string" ? flags.flows : "",
          scenarios: typeof flags.scenarios === "string" ? flags.scenarios : "",
          contracts: typeof flags.contracts === "string" ? flags.contracts : "",
          actions,
          timeout,
          testEmail: typeof flags.email === "string" ? flags.email : undefined,
          testPassword: typeof flags.password === "string" ? flags.password : undefined,
          onProgress: (entry) => { if (entry.text) console.error(`⏳ ${entry.text}`); },
        });
      } catch (error) {
        console.error(`❌ The release gate could not run; no baseline was written: ${error.message || String(error)}`);
        process.exit(2);
      }
      reportPath = gate.reportPath;
      if (!gate.passed) {
        console.error(`❌ The gate did not pass; no baseline was written.${fs.existsSync(reportPath) ? ` Review the retained report: ${reportPath}` : ""}`);
        process.exit(gate.code || 1);
      }
      if (typeof flags["report-out"] === "string") {
        const exported = path.resolve(flags["report-out"]);
        fs.mkdirSync(path.dirname(exported), { recursive: true });
        fs.copyFileSync(gate.reportPath, exported);
        if (gate.markdownPath && fs.existsSync(gate.markdownPath)) fs.copyFileSync(gate.markdownPath, exported.replace(/\.json$/i, "") + ".md");
        reportPath = exported;
      }
    }
    if (!fs.existsSync(reportPath)) { console.error(`❌ Gate report not found: ${reportPath}`); process.exit(2); }
    try {
      const written = createProductBaseline({
        projectDir,
        reportPath,
        platform: selectedTarget.platform,
        target: selectedTarget.id,
        baselinePath: typeof flags.out === "string" ? flags.out : "",
        replace: flags.replace === true,
      });
      console.log(`✅ Conclusive baseline established — ${selectedTarget.platform}:${selectedTarget.name}`);
      console.log(`   ${written.validation.screensExplored} states · ${written.validation.actionsPerformed} actions · ${written.validation.suite.contracts} contracts · outcome ${written.validation.outcome}`);
      console.log(`   baseline: ${written.path}\n   source gate report: ${reportPath}`);
    } catch (error) { console.error(`❌ Baseline not written: ${error.message}`); process.exit(2); }
    break;
  }

  case "ci": {
    if (rest[0] === "install") {
      const { flags, positionals } = parseVerbArgs(rest.slice(1));
      let projectDir;
      try { projectDir = fs.realpathSync(path.resolve(positionals[0] || (typeof flags["project-dir"] === "string" ? flags["project-dir"] : process.cwd()))); }
      catch { console.error(`❌ Repository directory not found: ${positionals[0] || flags["project-dir"] || process.cwd()}`); process.exit(2); }
      const modelPath = typeof flags.model === "string" ? path.resolve(projectDir, flags.model) : existingProjectArtifactPath(projectDir, "application-model.json");
      if (!modelPath.startsWith(projectDir + path.sep) || !fs.existsSync(modelPath)) {
        console.error(`❌ Application model not found inside the repository: ${modelPath}\n   Run npx -y @aarwitz/tapp@latest init --explore first.`);
        process.exit(2);
      }
      const actionRef = typeof flags["action-ref"] === "string" ? flags["action-ref"] : `aarwitz/tapp@v${pkg.version}`;
      const { installProductCi, prepareProductCi } = await import(path.join(packageRoot, "mcp-server", "src", "product-operations.js"));
      let rendered;
      try {
        rendered = prepareProductCi({
          projectDir,
          modelPath,
          actionRef,
          defaultBranch: typeof flags["default-branch"] === "string" ? flags["default-branch"] : "main",
        });
      } catch (error) { console.error(`❌ Could not generate CI installation: ${error.message}`); process.exit(2); }
      if (typeof flags["json-out"] === "string") {
        const output = path.resolve(flags["json-out"]);
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, JSON.stringify(rendered.manifest, null, 2) + "\n");
      }
      if (rendered.manifest.unresolved.length && flags["allow-unresolved"] !== true) {
        console.error("❌ CI workflow was not installed because target configuration remains unresolved:");
        for (const item of rendered.manifest.unresolved) console.error(`   - ${item.platform}:${item.targetId} — ${item.message}`);
        console.error("   Resolve these in the application model and rerun init, or use --allow-unresolved only to inspect a non-working draft.");
        process.exit(2);
      }
      if (flags["dry-run"] === true) {
        console.log(rendered.workflow);
        console.error(`🧩 CI dry run — ${rendered.manifest.targets.length} target job(s) · ${rendered.manifest.unresolved.length} unresolved · no files written`);
        break;
      }
      try {
        const written = installProductCi({
          projectDir,
          modelPath,
          actionRef,
          defaultBranch: typeof flags["default-branch"] === "string" ? flags["default-branch"] : "main",
          workflowPath: typeof flags.out === "string" ? flags.out : ".github/workflows/tapp.yml",
          manifestPath: typeof flags.manifest === "string" ? flags.manifest : ".tapp/ci.json",
          replace: flags.replace === true,
          allowUnresolved: flags["allow-unresolved"] === true,
        });
        console.log(`✅ Reviewable CI gate installed — ${written.manifest.targets.length} target job(s)`);
        for (const target of written.manifest.targets) console.log(`   ${target.platform}:${target.name} · ${target.contracts.length} contract(s) · baseline ${target.baseline || "automatic after first conclusive default-branch run"}`);
        console.log(`   workflow: ${written.workflowPath}\n   manifest: ${written.manifestPath}`);
        if (!written.manifest.actionRefImmutable) console.log(`   ⚠️ Action ref ${written.manifest.actionRef} is a release tag, not a commit SHA; resolve and pin that tag's 40-character SHA before production.`);
        console.log("   Tapp did not commit, push, enable branch protection, or create GitHub resources.");
      } catch (error) { console.error(`❌ CI installation not written: ${error.message}`); process.exit(2); }
      break;
    }
    const r = spawnSync("bash", [path.join(packageRoot, "scripts", "ci-gate.sh"), ...rest], {
      stdio: "inherit",
    });
    process.exit(r.status ?? 1);
  }

  case "app":
  case "studio": {
    const { flags, positionals } = parseVerbArgs(rest);
    let projectDir;
    if (positionals[0]) {
      try { projectDir = fs.realpathSync(path.resolve(positionals[0])); }
      catch { console.error(`❌ Repository directory not found: ${positionals[0]}`); process.exit(2); }
    }
    const port = flags.port === undefined ? 0 : Number(flags.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error("❌ --port must be 0..65535"); process.exit(2); }
    // --public serves the Studio to anyone who can reach it: no account, a read-only website
    // audit each, evidence scoped per visitor, and every browser connection forced through the
    // public-egress proxy. Repositories, live sessions and the gate stay unavailable, because
    // there is no way to offer them safely to an anonymous visitor on a shared machine.
    const publicAccess = flags.public === true;
    const publicOrigin = typeof flags.origin === "string" ? flags.origin : "";
    // --connect: this runtime is driven from runtapp.com (or another hosted Studio) in the
    // browser, instead of from its own page. The hosted page is opened with this runtime's
    // address and launch secret in the URL fragment, which never reaches the hosted server.
    const connectOrigin = flags.connect === true ? "https://runtapp.com" : typeof flags.connect === "string" ? flags.connect.replace(/\/$/, "") : "";
    if (connectOrigin && publicAccess) { console.error("❌ --connect is for a Studio on your own machine, not a --public one"); process.exit(2); }
    if (connectOrigin && !/^https?:\/\/[^\s/]+$/.test(connectOrigin)) { console.error("❌ --connect needs a Studio origin like https://runtapp.com"); process.exit(2); }
    // https for anything real (comma-separated allowlist, first entry canonical); plain http on
    // loopback so the public mode can be dry-run locally before a tunnel or TLS terminator is in front of it.
    const originList = publicOrigin.split(",").map((v) => v.trim().replace(/\/$/, "")).filter(Boolean);
    const localOrigin = originList.length === 1 && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(originList[0]);
    const validHttpsOrigins = originList.length > 0 && originList.every((o) => /^https:\/\/[^\s,/]+$/.test(o));
    if (publicAccess && !localOrigin && !validHttpsOrigins) {
      console.error("❌ --public needs --origin https://your.domain (or comma-separated https origins, or http://127.0.0.1:PORT locally)");
      process.exit(2);
    }
    if (publicAccess && flags.port === undefined) { console.error("❌ --public needs an explicit --port"); process.exit(2); }
    const { startBrowserProduct } = await import(path.join(packageRoot, "mcp-server", "src", "browser-product.js"));
    const product = await startBrowserProduct({
      projectDir, port,
      launch: !publicAccess && !connectOrigin && flags.open !== false && flags["no-open"] !== true,
      // A loopback origin is a trial of the public Studio on your own machine; pinning its
      // browser to public addresses would stop it reaching the very thing you are trying.
      ...(publicAccess ? { publicAccess: true, publicOrigin, publicEgressOnly: !localOrigin } : {}),
      ...(connectOrigin ? { connectOrigin } : {}),
    });
    if (publicAccess) {
      console.log(`Tapp · public Studio for ${publicOrigin}`);
      console.log(`Listening on ${product.origin} — put a TLS terminator or tunnel in front of it.`);
      console.log("Anonymous visitors may audit a public website read-only. Repositories, live");
      console.log("sessions and the release gate require an authenticated local session.");
      console.log(localOrigin ? "Local trial: browser egress is not pinned, so this can reach services on this machine." : "Browser egress is pinned to public addresses; private ranges are refused.");
    } else if (connectOrigin) {
      console.log(`Tapp · this machine, driven from ${connectOrigin}`);
      console.log(`Open: ${product.connectUrl}`);
      console.log(`If that page cannot reach this machine (some browsers refuse), open it directly: ${product.launchUrl}`);
      console.log("Everything still runs here; press Ctrl-C to stop.");
      if (flags.open !== false && flags["no-open"] !== true) product.openConnect();
    } else {
      console.log(`Tapp · ${product.root || "choose a local folder or GitHub repository in the browser"}`);
      console.log(`Open: ${product.launchUrl}`);
      console.log("Local-only session; press Ctrl-C to stop.");
    }
    const shutdown = async () => { try { await product.close(); } finally { process.exit(0); } };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    await new Promise(() => {});
    break;
  }

  // `tapp look <capture>` — the screens of a finished run. Same verb as looking at a live app;
  // the screen is recorded rather than in front of us (ADR-0007, amended 2026-10-21).
  case "frames": {
    const { flags, positionals } = parseVerbArgs(rest);
    const { resolveCapture, captureIndex, selectState, extractFrame, contactSheets, writePlayableCopy } =
      await import(path.join(packageRoot, "mcp-server", "src", "capture-frames.js"));

    const dir = resolveCapture(positionals[0] || "latest");
    if (!dir) { console.error(`❌ No capture found for ${positionals[0] || "latest"}`); process.exit(2); }
    const index = captureIndex(dir);

    if (flags.json !== undefined) {
      const out = typeof flags.json === "string" ? flags.json : "";
      const payload = JSON.stringify(index, null, 2);
      if (out) { fs.writeFileSync(out, payload); console.log(`Wrote ${out}`); } else console.log(payload);
      break;
    }

    console.log(`📼 ${index.capture} — ${index.states.length} screen(s), ${index.actions} action(s), ${index.findings} finding(s)`);
    if (index.recording) {
      console.log(`   recording: ${index.recording.file}${index.recording.indexed ? "" : "  (no frame index — re-run to seek by screen)"}`);
      const playable = await writePlayableCopy(index.recording.path).catch(() => null);
      if (playable) console.log(`   playable:  ${path.basename(playable)}`);
    } else {
      console.log("   recording: none — screenshots only");
    }

    if (flags.at !== undefined) {
      const state = selectState(index, flags.at);
      if (!state) { console.error(`❌ No screen matching '${flags.at}'. Screens: ${index.states.map((x) => `${x.index}:${x.screen}`).join(", ")}`); process.exit(2); }
      const out = typeof flags.out === "string" ? flags.out : path.join(dir, `frame_${state.index}.png`);
      const got = await extractFrame(index, state, out);
      if (!got) { console.error("❌ No frame or screenshot exists for that screen"); process.exit(1); }
      console.log(`\n${state.index}. ${state.screen}${state.url ? `  ${state.url}` : ""}`);
      console.log(`   ${got.from === "recording" ? `frame at ${(got.atMs / 1000).toFixed(1)}s` : "screenshot"} → ${got.file}`);
      if (state.findings.length) for (const f of state.findings) console.log(`   • ${f.severity} ${f.title}`);
      break;
    }

    if (flags.frames) {
      const out = typeof flags.frames === "string" ? flags.frames : path.join(dir, "frames");
      const sheets = await contactSheets(index, out);
      if (!sheets.length) { console.error("❌ Nothing to tile — the run recorded no video and no screenshots"); process.exit(1); }
      console.log(`\n${sheets.length} contact sheet(s) — many frames per image, for scanning:`);
      for (const sheet of sheets) console.log(`   ${sheet}`);
      break;
    }

    // Default: the screens, with where each one is in the recording.
    console.log("");
    for (const state of index.states) {
      const when = state.videoAtMs != null ? `${(state.videoAtMs / 1000).toFixed(1)}s` : state.t != null ? `${(state.t / 1000).toFixed(1)}s` : "—";
      console.log(`${String(state.index).padStart(2)}. ${when.padStart(7)}  ${state.screen}${state.url ? `  ${state.url}` : ""}`);
      if (state.screenshot) console.log(`              ${state.screenshot}`);
      for (const f of state.findings) console.log(`              • ${f.severity} ${f.title}`);
    }
    console.log(`\nOne screen: tapp look ${index.capture} --at <n|"screen">`);
    console.log(`Scan them:  tapp look ${index.capture} --frames`);
    break;
  }

  case "report": {
    // Regenerate + open the HTML evidence page for a capture (default: the latest).
    const capturesDir = path.join(tappHome, "captures");
    const repoCaptures = path.join(packageRoot, "captures");
    const roots = [capturesDir, repoCaptures].filter((d) => fs.existsSync(d));
    const runs = roots
      .flatMap((root) => fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(root, e.name)))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    const hasMarkers = (dir) => fs.existsSync(path.join(dir, "ocqa-markers.txt"));
    // `latest` (default) resolves to the newest *exploration* capture — the captures directory is
    // also full of flow-*/scenario-* evidence dirs with no ocqa-markers.txt, and picking the newest
    // of those made `tapp report` fail even though valid exploration captures existed. An explicitly
    // named capture is honored as-is so a non-exploration capture still gets a clear "no markers".
    const explicit = rest[0] && rest[0] !== "latest";
    // `latest` means this project's latest: the directory holds every project's captures, and
    // opening another project's evidence from here is exactly the mix-up issue #29 describes.
    // Falls back to any exploration capture only when none carries this project's provenance.
    const { readCaptureProvenance, captureBelongsToProject } = await import(path.join(packageRoot, "mcp-server", "src", "capture-provenance.js"));
    const ours = (dir) => captureBelongsToProject(readCaptureProvenance(dir), process.cwd());
    const wanted = explicit ? runs.find((r) => path.basename(r) === rest[0]) : (runs.find((r) => hasMarkers(r) && ours(r)) || runs.find(hasMarkers));
    if (!explicit && wanted && !ours(wanted)) console.log("ℹ️  No exploration capture carries this project's provenance; showing the newest capture on this machine — it may belong to another project.");
    if (!wanted) {
      bad("No captures found", explicit ? `no capture named "${rest[0]}"` : "run an exploration first (no capture with exploration markers was found)");
      process.exit(1);
    }
    const { writeHtmlReport } = await import(path.join(packageRoot, "mcp-server", "src", "html-report.js"));
    const out = writeHtmlReport(wanted, { label: path.basename(wanted) });
    if (!out) {
      bad("Capture has no markers", wanted);
      process.exit(1);
    }
    ok("Evidence report", out);
    // Only launch a browser from an interactive terminal — agents, scripts, and tests that invoke
    // `tapp report` non-interactively get the path without a surprise GUI window.
    if (process.stdout.isTTY) spawnSync("open", [out], { stdio: "ignore" });
    break;
  }

  case "feedback": {
    const { flags, positionals } = parseVerbArgs(rest);
    const usage = 'Usage: tapp feedback "short title" [--body TEXT|--body-file FILE] [--type bug|idea|question] [--capture ID|latest|none] [--as human] [--submit] [--json]';
    const title = positionals.join(" ").trim();
    if (!title) { console.error(`❌ ${usage}`); process.exit(2); }
    const fb = await import(path.join(packageRoot, "mcp-server", "src", "feedback.js"));
    const type = typeof flags.type === "string" ? flags.type : "bug";
    if (!fb.FEEDBACK_TYPES.includes(type)) { console.error(`❌ --type must be one of ${fb.FEEDBACK_TYPES.join(", ")}\n${usage}`); process.exit(2); }
    let body = typeof flags.body === "string" ? flags.body : "";
    if (typeof flags["body-file"] === "string") {
      try { body = fs.readFileSync(flags["body-file"], "utf8"); } catch (error) { console.error(`❌ Could not read --body-file: ${error.message}`); process.exit(2); }
    }
    const captureFlag = typeof flags.capture === "string" ? flags.capture : "latest";
    const captureId = captureFlag === "none" ? null : captureFlag === "latest" ? fb.latestCaptureId(tappHome) : captureFlag;
    // Platform availability comes from doctor --json so the issue carries facts, not guesses.
    let doctor = null;
    try {
      const d = run(process.execPath, [path.join(packageRoot, "bin", "tapp.js"), "doctor", "--json"], { env: { ...process.env, TAPP_HOME: tappHome } });
      doctor = JSON.parse(d.stdout);
    } catch { /* feedback still works without the environment summary */ }
    let issue;
    try {
      issue = fb.composeFeedback({ title, body, type, version: pkg.version, doctor, captureId, filedBy: flags.as === "human" ? "human" : "agent" });
    } catch (error) { console.error(`❌ ${error.message}\n${usage}`); process.exit(2); }
    const url = fb.feedbackIssueUrl(issue);
    let submitted = false, issueUrl = null, labelsApplied = false;
    if (flags.submit === true) {
      const status = fb.ghStatus();
      if (!status.available) {
        if (flags.json === true) console.log(JSON.stringify({ ...issue, url, submitted: false, error: "gh not authenticated" }, null, 2));
        else console.error(`❌ The GitHub CLI is not authenticated on this machine, so nothing was filed.\n   Open this prefilled issue instead (it is public):\n   ${url}`);
        process.exit(1);
      }
      const result = fb.submitFeedbackViaGh(issue);
      if (!result.ok) {
        if (flags.json === true) console.log(JSON.stringify({ ...issue, url, submitted: false, error: result.detail }, null, 2));
        else console.error(`❌ gh issue create failed: ${result.detail}\n   Prefilled issue link: ${url}`);
        process.exit(1);
      }
      submitted = true; issueUrl = result.url; labelsApplied = result.labelsApplied;
    }
    if (flags.json === true) {
      console.log(JSON.stringify({ ...issue, url, submitted, issueUrl, labelsApplied }, null, 2));
      break;
    }
    if (submitted) {
      ok("Filed feedback", issueUrl);
      // Setting labels needs triage rights on the repository, which almost nobody filing has.
      // Say what happened rather than leaving it to be noticed: the repository labels it on
      // arrival (.github/workflows/label-feedback.yml).
      if (!labelsApplied) console.log(`   Filed without labels — that needs triage rights. The repository adds ${issue.labels.join(", ")} on arrival.`);
      break;
    }
    console.log(`📝 Feedback draft (not filed — issues on ${fb.FEEDBACK_REPO} are public; confirm with the user first):\n`);
    console.log(`Title:  ${issue.title}\nLabels: ${issue.labels.join(", ")}\n\n${issue.body}`);
    console.log(`File it:  tapp feedback ${JSON.stringify(issue.title)} … --submit   (uses your authenticated gh)\nOr open:  ${url}`);
    break;
  }

  case "version":
  case "--version":
  case "-v": {
    console.log(pkg.version);
    break;
  }

  default: {
    console.log(`tapp v${pkg.version} — agent-driven app testing for iOS, Android, and web.

Observe — look at the real app (no Tapp account or server required):
  tapp explore [target]    Autonomous exploration → findings, UI map, evidence. An observation, NOT a
                           release decision — 'tapp ci' gates a merge.
                           (--read-only <url>: never clicks, safe on production · --goal "screen": go
                           straight to a named screen · web: --watch · --platform ios|android|web|macos · --actions N)
  tapp look [target]       One screen: summary + screenshot (--tree adds the accessibility tree,
                           --sim screenshots the booted simulator · web: --tap TEXT · --wait-for TEXT)
                           A capture id, a capture path, or 'latest' reads a finished run instead:
                           its screens with the moment each was reached (--at N|"screen" pulls one
                           frame · --frames tiles many frames per image for scanning · --json)

Replay — deterministic, keyless:
  tapp run FILE            Replay a committed Flow, Task, release contract, or Scenario
                           (the kind comes from the file; exit 1 when it fails)
  tapp validate FILE       Check a Flow/Task/contract/Scenario without launching anything
                           (--compile shows the executor form · --example prints a starter Flow)

Release — from model to merge gate:
  tapp init [repo]         Detect targets and write the application model + a reviewable release plan
                           (--explore grounds it on the real app)
  tapp plan …              The release-plan lifecycle: show · review · generate · validate · promote ·
                           pr --base REF · adopt PLAN --item ID · workflows · map inspect|diff · actor set|list
  tapp ci …                Merge-blocking gate: explore + suites + baseline → pass/fail/inconclusive
                           (ci install writes the GitHub workflow · ci baseline saves a conclusive run · see: tapp ci --help)
  tapp report [capture]    Open the HTML evidence page for a run (default: latest)

Workspace:
  tapp app [repo]          The local Studio: connect a repo, watch it explore, review, gate (loopback-only)
  tapp doctor              Check Xcode / simulators / toolchain (--install prebuilds the iOS harness)
  tapp mcp                 Start the MCP server on stdio (inline screenshots + interactive sessions)
  tapp feedback "title"    Send a bug, idea, or question to the tapp maintainers as a GitHub issue

  [target] is whatever you have — nothing (in an initialized repo, bare 'tapp explore' drives the
  application model's default target from source: managed web is built/started/stopped, iOS is
  built + installed, Android is built to an APK + installed; otherwise it finds + builds the Xcode
  project in the current dir, or falls back to the app on the simulator), a repo dir, a
  path/to/App.app (iOS build or Mac app), a bundle id, an Android app id/APK (--platform android --app-id ...), or an
  http(s) URL. For iOS you never need to know a bundle id up front.

Agent Skill (recommended — so a short “Use Tapp to test this app” prompt is enough):
  Any supported agent: npx -y skills add aarwitz/tapp --skill tapp
  Claude skill + MCP:  claude plugin marketplace add aarwitz/tapp
                       claude plugin install tapp@tapp

MCP hookup (optional — for inline screenshots and the tap/type/inspect session loop):
  Claude Code:   claude mcp add tapp -- npx -y @aarwitz/tapp@latest mcp
  Cursor/VS Code (mcp.json):
    { "servers": { "tapp": { "type": "stdio", "command": "npx", "args": ["-y", "@aarwitz/tapp@latest", "mcp"] } } }

Then ask your agent things like:
  "Explore com.mycompany.app and show me what breaks"
  "Open the settings screen and show me the screenshot"
  "Drive the login flow and record it as a replayable test"

Older verbs (audit, focus, open, tree, flow, task, contract, scenario, pr, map, baseline,
workflows, actor, install, shot, build, apps) still work and print their new form.

Docs: ${pkg.homepage}`);
    break;
  }
}
