import { spawn } from "node:child_process";
import fs from "node:fs";
import { FLOW_ACTIONS, inferFlowPlatform, validateFlowSteps, flowVariables, normalizeFlowStep } from "./flow-runtime.js";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { parseOcqaMarkers, buildQaReport, computeRegression, observationBadge, observationSummary } from "./report.js";
import { existingProjectArtifactPath, projectArtifactDirectory } from "./project-paths.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// `repoRoot` is the installed Tapp package root: scripts and bundled harness assets live here.
// Repository-facing MCP operations must use `workspaceRoot` instead. In an npm/Claude-plugin
// installation those are different directories, even though source-repo tests historically made
// them look identical.
const repoRoot = path.resolve(__dirname, "../..");
const workspaceRoot = (() => {
  try { return fs.realpathSync(process.cwd()); }
  catch { return path.resolve(process.cwd()); }
})();
const scriptsDir = path.join(repoRoot, "scripts");
import { writeCaptureProvenance, readCaptureProvenance, captureBelongsToProject, provenanceLabel } from "./capture-provenance.js";
import { chooseSignInSubmit, findSignInSubmit } from "./sign-in.js";
import { webSessionSnapshot, firstVisibleWebLocator, actOnWebPage, WEB_INSPECT_ACTIONS } from "./web-session.js";
import { attachNetworkLog, attachSessionDiagnostics, drainSessionDiagnostics } from "./web-inspect.js";
import { withTapEffects } from "./web-tap-effects.js";
import { derivePersonas, appendFeedbackCheckpoint } from "./personas.js";
import { ChatGPTPlan } from "./chatgpt-plan.js";
// TAPP_HOME (set by the `tapp` CLI when installed) redirects writable output to a user directory.
// Unset (a source checkout), evidence still goes to ~/.tapp/captures (TM-651): never into the
// repository, where the evidence clearing-out never looks.
const tappHome = (process.env.TAPP_HOME || "").trim();
const capturesDir = path.join(tappHome || path.join(os.homedir(), ".tapp"), "captures");
const MAX_OUTPUT_CHARS = 60_000;
const requiredAuthToken = (process.env.TAPP_MCP_TOKEN || "").trim();

function clampOutput(value, maxChars = MAX_OUTPUT_CHARS) {
  if (typeof value !== "string") {
    return "";
  }

  if (value.length <= maxChars) {
    return value;
  }

  // Compiler/build diagnostics are normally emitted at the end. Preserve both ends so a long
  // dependency build cannot truncate away the one actionable error the user needs.
  const marker = "\n...[output truncated]...\n";
  const retained = Math.max(0, maxChars - marker.length);
  const head = Math.ceil(retained / 2);
  const tail = Math.floor(retained / 2);
  return `${value.slice(0, head)}${marker}${value.slice(value.length - tail)}`;
}

function asBoolean(value, fallback = false) {
  return typeof value === "boolean" ? value : fallback;
}

function asInteger(value, fallback) {
  if (Number.isInteger(value)) {
    return value;
  }

  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return Number.parseInt(value, 10);
  }

  return fallback;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeCapturePath(inputPath) {
  const resolved = path.resolve(inputPath);
  const normalizedCapturesRoot = path.resolve(capturesDir);
  const insideCaptures =
    resolved === normalizedCapturesRoot || resolved.startsWith(`${normalizedCapturesRoot}${path.sep}`);

  if (!insideCaptures) {
    return null;
  }

  return resolved;
}

function isAuthRequired() {
  return requiredAuthToken.length > 0;
}

function ensureAuthorized(args = {}) {
  if (!isAuthRequired()) {
    return null;
  }

  const provided = typeof args.authToken === "string" ? args.authToken.trim() : "";
  if (provided !== requiredAuthToken) {
    return errorResult("Unauthorized", {
      reason: "Provide valid authToken when TAPP_MCP_TOKEN is set",
    });
  }

  return null;
}

function runCommand(command, args = [], options = {}) {
  return new Promise((resolve) => {
    const timeoutMs = Number.isInteger(options.timeoutMs) ? options.timeoutMs : 10 * 60 * 1000;
    const child = spawn(command, args, {
      cwd: options.cwd || repoRoot,
      env: { ...process.env, ...(options.env || {}) },
      shell: false,
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });

    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      const timeoutMessage = timedOut ? `\nProcess timed out after ${timeoutMs}ms` : "";
      resolve({
        code: timedOut ? 124 : (code ?? 1),
        // Structured inventories are parsed internally; diagnostic truncation would corrupt
        // their JSON/plist before the caller sees it (large hosted simulator inventories).
        stdout: options.rawStdout ? stdout : clampOutput(stdout),
        stderr: clampOutput(`${stderr}${timeoutMessage}`.trim()),
        timedOut,
      });
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        code: 1,
        stdout: options.rawStdout ? stdout : clampOutput(stdout),
        stderr: clampOutput(`${stderr}\n${error.message}`.trim()),
        timedOut: false,
      });
    });
  });
}

function listCaptureRuns(limit = 10) {
  if (!fs.existsSync(capturesDir)) {
    return [];
  }

  const entries = fs
    .readdirSync(capturesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const full = path.join(capturesDir, d.name);
      const stat = fs.statSync(full);
      const provenance = readCaptureProvenance(full);
      return {
        id: d.name,
        path: full,
        relativePath: path.relative(repoRoot, full),
        modifiedAt: stat.mtime.toISOString(),
        provenance,
        thisProject: captureBelongsToProject(provenance, workspaceRoot),
      };
    })
    .sort((a, b) => (a.modifiedAt < b.modifiedAt ? 1 : -1));

  return entries.slice(0, Math.max(1, limit));
}

// The captures directory is shared by every project on the machine. The agent-facing listing
// shows this project's captures only; other projects' captures and captures made before
// provenance existed are counted, not shown, so an agent never mistakes another project's
// history for evidence of this one (issue #29). Internal callers that diff "before/after" to find
// a capture a command just created keep the unfiltered list above.
function listProjectCaptures(limit = 10, { allProjects = false } = {}) {
  const all = listCaptureRuns(1000);
  const hiddenUnknown = allProjects ? 0 : all.filter((e) => !e.provenance).length;
  const hiddenOtherProjects = allProjects ? 0 : all.filter((e) => e.provenance && !e.thisProject).length;
  const visible = allProjects ? all : all.filter((e) => e.thisProject);
  return { captures: visible.slice(0, Math.max(1, limit)), hiddenOtherProjects, hiddenUnknown };
}

function summarizeCapture(runPath) {
  if (!fs.existsSync(runPath)) {
    return null;
  }

  const files = fs.readdirSync(runPath);
  const screenshotsDir = files.includes("screenshots") ? path.join(runPath, "screenshots") : null;
  const screenshotCount = screenshotsDir && fs.existsSync(screenshotsDir)
    ? fs.readdirSync(screenshotsDir).filter((f) => f.endsWith(".png") || f.endsWith(".jpg") || f.endsWith(".jpeg")).length
    : 0;

  const provenance = readCaptureProvenance(runPath);
  return {
    path: runPath,
    relativePath: path.relative(repoRoot, runPath),
    provenance,
    thisProject: captureBelongsToProject(provenance, workspaceRoot),
    hasMarkers: files.includes("ocqa-markers.txt"),
    hasFullOutput: files.includes("full-output.txt"),
    hasUITree: files.includes("uitree.json"),
    videos: files.filter((f) => f.endsWith(".mov") || f.endsWith(".webm") || f.endsWith(".mp4")),
    screenshotsDir,
    screenshotCount,
    files,
  };
}



async function listSimulators() {
  const res = await runCommand("xcrun", ["simctl", "list", "devices", "-j"], { rawStdout: true });
  if (res.code !== 0) return { error: res.stderr || "simctl failed", simulators: [] };
  let data;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    return { error: "could not parse simctl JSON", simulators: [] };
  }
  const sims = [];
  for (const [runtime, devices] of Object.entries(data.devices || {})) {
    for (const d of devices || []) {
      if (d.isAvailable === false) continue;
      sims.push({
        name: d.name,
        udid: d.udid,
        state: d.state,
        booted: d.state === "Booted",
        runtime: runtime.replace("com.apple.CoreSimulator.SimRuntime.", ""),
      });
    }
  }
  return { simulators: sims, booted: sims.filter((s) => s.booted) };
}

// Which simulator a run drives. Public issue #31: with two simulators booted, `--device` was
// honoured for web only and every iOS path took whichever simulator simctl listed first — a
// production build instead of the sandbox one, then another agent session's simulator. A
// device is a name or UDID (`TAPP_UDID` is the environment default); with several booted and
// none chosen the answer is the list, not a guess.
export function selectSimulator(sims, device = "") {
  const wanted = String(device || process.env.TAPP_UDID || "").trim();
  const all = sims.simulators || [];
  const booted = sims.booted || all.filter((s) => s.booted);
  const describe = (list) => list.map((s) => `${s.name} (${s.udid})`).join(", ");
  if (wanted) {
    const lower = wanted.toLowerCase();
    const match = all.find((s) => s.udid.toLowerCase() === lower)
      || all.find((s) => s.name.toLowerCase() === lower)
      || (() => { const p = booted.filter((s) => s.name.toLowerCase().startsWith(lower)); return p.length === 1 ? p[0] : null; })();
    if (!match) return { error: `No simulator matches "${wanted}". Booted: ${booted.length ? describe(booted) : "none"}.` };
    if (!match.booted) return { notBooted: match };
    return { booted: match };
  }
  if (booted.length === 1) return { booted: booted[0] };
  if (booted.length === 0) return { none: true };
  return { error: `simulator-selection-required: ${booted.length} simulators are booted — ${describe(booted)}. Pass device (a name or UDID) or set TAPP_UDID so the run does not drive someone else's simulator.`, ambiguous: booted };
}

// The simulator the current engine process has chosen. Every simctl call and every spawned
// harness script must address it by UDID: the `booted` alias means "whichever is first".
let selectedSimUdid = null;
// …or a real iPhone (ios-device.js): { phone, team, env }. `env` is what the iOS scripts read to
// build a signed runner and address the phone instead of a simulator.
let selectedPhone = null;
function simTarget() { return selectedSimUdid || "booted"; }
function simEnv() { return selectedPhone ? selectedPhone.env : selectedSimUdid ? { TAPP_UDID: selectedSimUdid } : {}; }
/** The real iPhone the current run drives, or null when it is a simulator. */
export function selectedIphone() { return selectedPhone ? { ...selectedPhone.phone, team: selectedPhone.team.id } : null; }
function phoneHome() { return tappHome || path.join(os.homedir(), ".tapp"); }

// `--device phone`, or a phone's name or UDID, picks a real iPhone. It must be ready — every step
// in `tapp doctor`'s iPhone list done — except the one tapp does itself (sign and start its
// runner), which it does here, once, rather than send the person off to do it. `null`: not a phone.
async function selectPhoneTarget(device = "", { onStatus = () => {} } = {}) {
  const wanted = String(device || process.env.TAPP_DEVICE || process.env.TAPP_UDID || "").trim();
  if (!wanted || process.platform !== "darwin") return null;
  const dev = await import("./ios-device.js");
  const { phones } = await dev.listPhones();
  const pick = dev.selectPhone(phones, wanted);
  if (!pick) return null;
  if (pick.error) return { error: pick.error };
  let readiness = await dev.iphoneReadiness({ home: phoneHome(), xcode: "Xcode", wanted: pick.phone.udid });
  let next = dev.nextIphoneStep(readiness.steps);
  if (next && next.id === "runner" && next.who === "tapp") {
    onStatus(`Setting up tapp's test runner on ${pick.phone.name} (once; a minute or two)…`);
    const check = await dev.checkRunner({ phone: readiness.phone, team: readiness.team, home: phoneHome(), packageRoot: repoRoot, onProgress: onStatus });
    if (check.locked) return { error: dev.lockedMessage(pick.phone) };
    readiness = await dev.iphoneReadiness({ home: phoneHome(), xcode: "Xcode", wanted: pick.phone.udid });
    next = dev.nextIphoneStep(readiness.steps);
  }
  if (next) {
    return {
      error: `${pick.phone.name} is not ready for tapp yet. Next step: ${next.fix || next.text} (\`npx -y @aarwitz/tapp@latest doctor\` lists every iPhone step and checks each one.)`,
      steps: readiness.steps,
    };
  }
  if (!(await dev.waitForUnlock(readiness.phone, { onProgress: onStatus })).unlocked) return { error: dev.lockedMessage(readiness.phone) };
  selectedSimUdid = null;
  selectedPhone = { phone: readiness.phone, team: readiness.team, env: dev.phoneEnv(readiness.phone, readiness.team) };
  return { phone: readiness.phone };
}

// Pre-flight for every iOS entry point: the #1 first-session failure is "no simulator
// booted", and the harness's raw failure text is unactionable. Long-running tools
// (run_qa) auto-boot the first available iPhone; fast tools return an instructive error
// the agent can act on instead of a shrug.
export async function ensureBootedSim({ autoBoot = false, device = "", onStatus = () => {} } = {}) {
  const phonePick = await selectPhoneTarget(device, { onStatus });
  if (phonePick?.error) { selectedPhone = null; return { error: phonePick.error, ...(phonePick.steps ? { details: { iphone: phonePick.steps } } : {}) }; }
  if (phonePick) return { booted: { name: phonePick.phone.name, udid: phonePick.phone.udid, physical: true }, phone: phonePick.phone, env: simEnv() };
  selectedPhone = null;
  const sims = await listSimulators();
  const choice = sims.error ? { none: true } : selectSimulator(sims, device);
  if (choice.booted) { selectedSimUdid = choice.booted.udid; return { booted: choice.booted }; }
  if (choice.error) return { error: choice.error };
  if (choice.notBooted) {
    if (!autoBoot) return { error: `${choice.notBooted.name} (${choice.notBooted.udid}) is not booted. Boot it with tapp_build (action boot) and retry.` };
    await runCommand("xcrun", ["simctl", "boot", choice.notBooted.udid], { timeoutMs: 2 * 60 * 1000 });
    const st = await runCommand("xcrun", ["simctl", "bootstatus", choice.notBooted.udid, "-b"], { timeoutMs: 3 * 60 * 1000 });
    if (st.code !== 0) return { error: `Boot of ${choice.notBooted.name} failed — boot it manually with tapp_build (action boot).` };
    selectedSimUdid = choice.notBooted.udid;
    return { booted: { ...choice.notBooted, booted: true }, autoBooted: true };
  }
  // A failed listing is NOT "no simulators" — surface the real reason (was silently
  // misdiagnosed as "No iOS simulators exist" when simctl errored in odd environments).
  if (sims.error) {
    return {
      error:
        `Could not query iOS simulators — xcrun simctl failed: ${String(sims.error).slice(0, 300)}. ` +
        `Is Xcode installed and healthy? Try in a terminal: xcrun simctl list devices`,
    };
  }
  const candidate = (sims.simulators || []).find((s) => s.name.startsWith("iPhone")) || (sims.simulators || [])[0];
  if (!candidate) {
    return { error: "No iOS simulators exist on this Mac. Install a simulator runtime in Xcode (Settings → Platforms), then retry." };
  }
  if (!autoBoot) {
    return { error: `No simulator is booted. Call tapp_build (action boot) (e.g. udid "${candidate.udid}" — ${candidate.name}) and retry.` };
  }
  await runCommand("xcrun", ["simctl", "boot", candidate.udid], { timeoutMs: 2 * 60 * 1000 });
  const st = await runCommand("xcrun", ["simctl", "bootstatus", candidate.udid, "-b"], { timeoutMs: 3 * 60 * 1000 });
  if (st.code !== 0) return { error: `Auto-boot of ${candidate.name} failed — boot one manually with tapp_build (action boot).` };
  selectedSimUdid = candidate.udid;
  return { booted: candidate, autoBooted: true };
}

// The #1 real first-run failure: the bundle id isn't installed on the sim (typo, or the app was
// never installed). Without this pre-flight the harness reports a misleading "crashed at launch"
// and sessions die with an unactionable error — check cheaply up front instead.
async function appInstalledOnBootedSim(bundleId) {
  if (selectedPhone) {
    const { phoneHasApp } = await import("./ios-device.js");
    const r = await phoneHasApp(selectedPhone.phone, bundleId);
    return !!r.installed;
  }
  const r = await runCommand("xcrun", ["simctl", "get_app_container", simTarget(), bundleId, "app"], { timeoutMs: 15_000 });
  return r.code === 0;
}

function notInstalledError(bundleId, booted) {
  if (selectedPhone) {
    return `\`${bundleId}\` is not installed on ${selectedPhone.phone.name}. Install it from the App Store, or build it onto the phone from its Xcode project (explore from the app's repository with --device phone and tapp builds and installs it). \`npx -y @aarwitz/tapp@latest tree --device phone\` lists the apps on the phone.`;
  }
  const name = booted && booted.name ? booted.name : "the booted simulator";
  return (
    `\`${bundleId}\` is not installed on ${name}. Install a simulator build first — ` +
    `tapp_build (action install) with the .app path (CLI: xcrun simctl install booted path/to/App.app) — ` +
    `or double-check the bundle id (xcrun simctl listapps booted).`
  );
}

// ---- App target resolution: users have a repo, a built .app, or nothing — not a bundle id.
// The ladder turns whatever they have into an installed bundle id. Shared by the CLI verbs
// and the tapp_build MCP tool.

export async function listInstalledUserApps() {
  if (selectedPhone) {
    const { phoneApps } = await import("./ios-device.js");
    return phoneApps(selectedPhone.phone, { team: selectedPhone.team.id });
  }
  const r = await runCommand("xcrun", ["simctl", "listapps", simTarget()], { timeoutMs: 30_000, rawStdout: true });
  if (r.code !== 0) return { error: "Could not list installed apps", details: { stderr: r.stderr } };
  // simctl emits an old-style plist; plutil converts it.
  const tmp = path.join(os.tmpdir(), `tapp-apps-${Date.now().toString(36)}.plist`);
  fs.writeFileSync(tmp, r.stdout);
  const conv = await runCommand("plutil", ["-convert", "json", "-o", "-", tmp], { timeoutMs: 30_000, rawStdout: true });
  try { fs.rmSync(tmp, { force: true }); } catch {}
  let data;
  try {
    data = JSON.parse(conv.stdout);
  } catch {
    return { error: "Could not parse the installed-app list", details: { stderr: conv.stderr } };
  }
  const apps = Object.entries(data)
    .filter(([bundleId, a]) => a && a.ApplicationType === "User" && !bundleId.endsWith(".xctrunner"))
    .map(([bundleId, a]) => ({ bundleId, name: a.CFBundleDisplayName || a.CFBundleName || bundleId }));
  return { apps };
}

// Prefer a real .xcworkspace (CocoaPods layout) over a bare .xcodeproj; ignore the
// project.xcworkspace every .xcodeproj contains. Shallow search, dependency dirs skipped.
export function findXcodeContainer(startDir) {
  // The target may BE the container ("build MyApp.xcodeproj" — agents do this).
  if (/\.(xcworkspace|xcodeproj)$/.test(startDir) && fs.existsSync(startDir)) return startDir;
  const skip = new Set(["node_modules", "Pods", "DerivedData", "build", "Carthage", ".build", ".git"]);
  const workspaces = [];
  const projects = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      if (e.name.endsWith(".xcworkspace")) {
        if (!dir.endsWith(".xcodeproj")) workspaces.push(p);
        continue;
      }
      if (e.name.endsWith(".xcodeproj")) {
        projects.push(p);
        continue;
      }
      if (skip.has(e.name) || e.name.startsWith(".")) continue;
      if (depth < 3) walk(p, depth + 1);
    }
  };
  walk(startDir, 0);
  const shallowest = (arr) => arr.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length)[0];
  return workspaces.length ? shallowest(workspaces) : projects.length ? shallowest(projects) : null;
}

export async function buildAppForSim({ dir, container, scheme, configuration = "Debug", phone = false } = {}) {
  const { storagePreflight } = await import("./environment-preflight.js");
  const storage = storagePreflight(path.join(tappHome || os.tmpdir(), "app-builds"));
  if (!storage.ok) return { error: storage.message, details: { environment: "storage", storage } };
  const target = container || findXcodeContainer(dir || process.cwd());
  if (!target) return { error: `No Xcode project or workspace found under ${dir || process.cwd()}` };
  const isWorkspace = target.endsWith(".xcworkspace");
  let schemeName = isNonEmptyString(scheme) ? scheme.trim() : "";
  if (!schemeName) {
    const list = await runCommand("xcodebuild", ["-list", "-json", isWorkspace ? "-workspace" : "-project", target], { timeoutMs: 120_000 });
    try {
      const j = JSON.parse(list.stdout);
      const schemes = (isWorkspace ? j.workspace && j.workspace.schemes : j.project && j.project.schemes) || [];
      const base = path.basename(target).replace(/\.(xcworkspace|xcodeproj)$/, "");
      schemeName = schemes.find((s) => s === base) || schemes.find((s) => !/tests?$/i.test(s)) || schemes[0];
    } catch { /* fall through to the error below */ }
    if (!schemeName) {
      return {
        error:
          `Could not detect a scheme in ${path.basename(target)}. Pass one explicitly, and make sure it is ` +
          `shared (Xcode: Product → Scheme → Manage Schemes → check Shared).`,
      };
    }
  }
  const derived = path.join(tappHome || os.tmpdir(), "app-builds", schemeName.replace(/[^a-zA-Z0-9]/g, "_"));
  const build = await runCommand(
    "xcodebuild",
    [
      "build",
      isWorkspace ? "-workspace" : "-project", target,
      "-scheme", schemeName,
      "-configuration", configuration,
      // A real iPhone takes a device build, signed by the project's own team; Xcode may create
      // the profile and register the phone (it asks nothing when the team is already set).
      "-destination", phone ? "generic/platform=iOS" : "generic/platform=iOS Simulator",
      "-derivedDataPath", phone ? `${derived}-iphoneos` : derived,
      ...(phone ? ["-allowProvisioningUpdates"] : []),
    ],
    { cwd: path.dirname(target), timeoutMs: 25 * 60 * 1000 }
  );
  if (build.code !== 0) {
    const errors = (build.stdout + "\n" + build.stderr).split("\n").filter((l) => /error:/i.test(l)).slice(0, 8);
    const signing = phone && errors.some((l) => /sign|provision|development team/i.test(l));
    return {
      error: `Build failed (scheme ${schemeName})${build.timedOut ? " — timed out" : ""}${signing ? ". Building for a real iPhone needs the app's signing set up: open the project in Xcode → the app target → Signing & Capabilities → choose your Team." : ""}`,
      details: { errors, tail: (build.stderr || build.stdout || "").slice(-1500) },
    };
  }
  const productsDir = path.join(phone ? `${derived}-iphoneos` : derived, "Build/Products", `${configuration}-${phone ? "iphoneos" : "iphonesimulator"}`);
  let apps = [];
  try {
    // Exclude UI-test Runner bundles — the classic wrong pick when a repo has test targets.
    apps = fs.readdirSync(productsDir).filter((f) => f.endsWith(".app") && !f.endsWith("-Runner.app"));
  } catch { /* handled below */ }
  const appName = apps.find((f) => f.replace(/\.app$/, "") === schemeName) || apps[0];
  if (!appName) return { error: "Built .app not found after the build", details: { productsDir } };
  return { appPath: path.join(productsDir, appName), scheme: schemeName, container: target, configuration };
}

function androidApkCandidates(moduleDir) {
  const output = path.join(moduleDir, "build", "outputs", "apk");
  const candidates = [];
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && entry.name.endsWith(".apk") && !/androidTest|test/i.test(absolute)) candidates.push(absolute);
    }
  };
  visit(output);
  return candidates.sort((left, right) => {
    const leftDebug = /debug/i.test(left) ? 1 : 0;
    const rightDebug = /debug/i.test(right) ? 1 : 0;
    if (leftDebug !== rightDebug) return rightDebug - leftDebug;
    return fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs;
  });
}

export async function buildAndroidApp({ projectDir, gradleProjectDir, moduleDir, task = "assembleDebug" } = {}) {
  const root = fs.realpathSync(path.resolve(projectDir || process.cwd()));
  const gradleRoot = path.resolve(gradleProjectDir || root);
  const moduleRoot = path.resolve(moduleDir || root);
  if (!isInsideDir(root, gradleRoot) || !isInsideDir(root, moduleRoot)) return { error: "Android build paths must remain inside the repository" };
  const wrapper = path.join(gradleRoot, process.platform === "win32" ? "gradlew.bat" : "gradlew");
  const command = fs.existsSync(wrapper) ? (process.platform === "win32" ? wrapper : "bash") : "gradle";
  const args = fs.existsSync(wrapper) && process.platform !== "win32" ? [wrapper, task, "--no-daemon"] : [task, "--no-daemon"];
  const { resolveJavaRuntime } = await import("./environment-preflight.js");
  const java = resolveJavaRuntime();
  if (!java) return { error:"Android source builds need a working Java runtime. Install JDK 17 or set JAVA_HOME; an already-built APK can still be tested directly." };
  const { resolveAndroidSdkRoot } = await import("./android-driver.js");
  const androidSdkRoot = resolveAndroidSdkRoot();
  if (!androidSdkRoot) return { error:"Android source builds need an Android SDK root. Install SDK platform-tools or set ANDROID_SDK_ROOT/ANDROID_HOME; an already-built APK can still be tested directly." };
  const build = await runCommand(command, args, {
    cwd:gradleRoot,
    timeoutMs:25 * 60 * 1000,
    env:{
      JAVA_HOME:java.javaHome,
      ANDROID_HOME:androidSdkRoot,
      ANDROID_SDK_ROOT:androidSdkRoot,
      PATH:`${path.dirname(java.javaPath)}${path.delimiter}${process.env.PATH || ""}`,
    },
  });
  if (build.code !== 0) {
    const errors = `${build.stdout}\n${build.stderr}`.split("\n").filter((line) => /(?:error|failure|exception|sdk location|could not|not found)/i.test(line)).slice(-10);
    return { error: `Android build failed (${task})${build.timedOut ? " — timed out" : ""}`, details: { errors, tail: (build.stderr || build.stdout || "").slice(-1800) } };
  }
  const apkPath = androidApkCandidates(moduleRoot)[0];
  if (!apkPath) return { error: `Android build completed but no application APK was found under ${path.relative(root, moduleRoot) || "."}/build/outputs/apk` };
  return { apkPath, task, gradleProjectDir: gradleRoot, moduleDir: moduleRoot };
}

/** Resolve one reviewed Android target from the repository model and build its installable APK. */
export async function prepareAndroidInteractiveTarget({ projectDir = process.cwd(), target = "", onStatus = () => {}, build = buildAndroidApp } = {}) {
  let root;
  try { root = fs.realpathSync(path.resolve(projectDir)); }
  catch { return { error:`Repository directory not found: ${projectDir}` }; }
  const modelPath = existingProjectArtifactPath(root, "application-model.json");
  if (!fs.existsSync(modelPath)) return { error:"No application model found — run `npx -y @aarwitz/tapp@latest init . --explore --platform android` first." };
  let model;
  try { model = JSON.parse(fs.readFileSync(modelPath, "utf8")); }
  catch (error) { return { error:`Application model is unreadable: ${error.message || String(error)}` }; }
  const { selectApplicationTarget } = await import("./ci-setup.js");
  let selected;
  try { selected = selectApplicationTarget(model, { platform:"android", target, useDefault:true }); }
  catch (error) { return { error:error.message || String(error), details:error.details || {} }; }
  const appId = String(selected.runtime?.applicationId || "").trim();
  if (!appId) return { error:`The Android target '${selected.name}' has no confirmed application id — rerun init or provide --app-id.` };
  const task = selected.build?.task || "assembleDebug";
  onStatus(`Building the Android APK for ${selected.name} (${task})…`);
  const built = await build({
    projectDir:root,
    gradleProjectDir:path.resolve(root, selected.build?.projectDir || "."),
    moduleDir:path.resolve(root, selected.sourcePath || "."),
    task,
  });
  if (built.error) return built;
  return { ...built, appId, selectedTarget:selected };
}

// Said before a build overwrites whatever is on the simulator. The clean install
// below wipes the old app's data with it, so a build someone deliberately
// configured — pointed at a local server, a staging key, a test account —
// disappears without being mentioned. Naming it is the difference between "my run
// is slow" and "my run is now testing something else entirely". Passing a bundle
// id instead of a project path uses what is installed and never builds.
export function replacingInstalledBuildNotice(bundleId) {
  const id = String(bundleId || "").trim();
  if (!id) return "";
  return `Replacing the installed build of ${id} (its data is wiped too). To use what is already installed instead of building, pass the bundle id: ${id}`;
}

export async function installAppOnBootedSim(appPath, { cleanInstall = true, onStatus = () => {} } = {}) {
  const bid = await runCommand("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleIdentifier", path.join(appPath, "Info.plist")], { timeoutMs: 30_000 });
  const bundleId = (bid.stdout || "").trim();
  if (!bundleId) return { error: `Could not read CFBundleIdentifier from ${appPath}/Info.plist — is this a ${selectedPhone ? "device" : "simulator"} .app build?` };
  if (selectedPhone) {
    // Never uninstall on someone's phone: that deletes their data in the app. Install over it.
    const { installOnPhone } = await import("./ios-device.js");
    onStatus(`Installing ${path.basename(appPath)} on ${selectedPhone.phone.name}…`);
    const inst = await installOnPhone(selectedPhone.phone, appPath);
    return inst.error ? inst : { bundleId };
  }
  if (cleanInstall) {
    const existing = await runCommand("xcrun", ["simctl", "get_app_container", simTarget(), bundleId, "app"], { timeoutMs: 15_000 });
    if (existing.code === 0 && (existing.stdout || "").trim()) onStatus(replacingInstalledBuildNotice(bundleId));
  }
  if (cleanInstall) {
    // Clean install: stale keychain items from a previous install leave apps half-signed-in
    // (Firebase Auth's "error accessing the keychain") — uninstall first for a fresh state.
    await runCommand("xcrun", ["simctl", "terminate", simTarget(), bundleId], { timeoutMs: 30_000 });
    await runCommand("xcrun", ["simctl", "uninstall", simTarget(), bundleId], { timeoutMs: 60_000 });
  }
  const inst = await runCommand("xcrun", ["simctl", "install", simTarget(), appPath], { timeoutMs: 3 * 60 * 1000 });
  if (inst.code !== 0) return { error: `Install failed: ${(inst.stderr || "").trim().slice(0, 300)}` };
  return { bundleId };
}

// Inspection must never enter the build/install resolver. Even a clean install of the same
// bundle id can replace a staging binary and destroy its data (public issue #25).
export async function resolveInstalledAppTarget(input, { cwd = process.cwd(), listApps = listInstalledUserApps, isInstalled = appInstalledOnBootedSim } = {}) {
  const target = String(input || "").trim();
  let bundleId = "";
  let dir = cwd;
  if (target) {
    const candidate = path.resolve(cwd, target);
    if (!target.includes("/") && target.includes(".") && !fs.existsSync(candidate)) {
      // Explicit ids may name system apps too; the user-app picker intentionally omits them.
      if (!await isInstalled(target)) return { error: `${target} is not installed on the booted simulator. Install the intended build first; tree will not replace it.` };
      return { bundleId: target, via: "using the installed app", targetResolution: { kind: "installed-application", bundleId: target } };
    }
    else if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory() && !/\.(app|xcodeproj|xcworkspace)$/.test(candidate)) dir = candidate;
    else return { error: "tree inspects an installed app. Pass its bundle id, or run npx -y @aarwitz/tapp@latest build explicitly before inspecting it." };
  }
  const listed = await listApps();
  if (listed.error) return listed;
  const apps = listed.apps;
  if (!bundleId) {
    const modelPath = existingProjectArtifactPath(dir, "application-model.json");
    if (fs.existsSync(modelPath)) {
      let model;
      try {
        model = JSON.parse(fs.readFileSync(modelPath, "utf8"));
        if (model.kind !== "tapp-application-model" || !Array.isArray(model.targets)) throw new Error("invalid application model");
      } catch (error) {
        return { error: `Cannot read ${modelPath}: ${error.message}. Pass an installed bundle id explicitly.` };
      }
      const targets = model.targets.filter((item) => item.platform === "ios");
      const selected = targets.find((item) => item.id === model.application?.defaultTargetId)
        || (targets.length === 1 ? targets[0] : null);
      bundleId = String(selected?.runtime?.bundleId || "").trim();
      // A repository with multiple/unconfirmed targets must not silently fall back to an
      // unrelated app just because it is the only one installed on this simulator.
      if (!bundleId) return installedAppChoices(apps, "The repository has no unambiguous installed iOS target. Pass the app's bundle id.");
    } else if (target) {
      return installedAppChoices(apps, "This repository has no recorded iOS bundle id. Pass the installed app's bundle id; tree does not build it.");
    } else if (apps.length === 1) {
      bundleId = apps[0].bundleId;
    }
  }
  if (bundleId) {
    if (!apps.some((item) => item.bundleId === bundleId)) return { error: `${bundleId} is not installed on the booted simulator. Install the intended build first; tree will not replace it.` };
    return { bundleId, via: "using the installed app", targetResolution: { kind: "installed-application", bundleId } };
  }
  return installedAppChoices(apps, apps.length ? "Choose the installed app to inspect." : "No user app is installed. Install the intended build first; tree does not build or install apps.");
}

function installedAppChoices(apps, error) {
  return {
    error,
    details: {
      reason: apps.length ? "target-selection-required" : "app-not-installed",
      choices: apps.map((app) => ({ platform: "ios", name: app.name, bundleId: app.bundleId, selector: app.bundleId, command: `npx -y @aarwitz/tapp@latest tree ${app.bundleId}` })),
    },
  };
}

export async function resolveAppTarget(input, { cwd = process.cwd(), onStatus = () => {}, scheme = "", configuration = "Debug", device = "" } = {}) {
  const t = (input || "").trim();

  // A built .app bundle → install it, read the bundle id from Info.plist.
  // Reverse-DNS bundle IDs can also end in `.app` (e.g. `com.acme.app`, `com.sockbot.app`):
  // treat those as bundle IDs unless they include a path separator or exist on disk.
  const looksLikeBundleIdEndingInApp = !t.includes("/") && !t.startsWith("~") && /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9-]+){2,}$/.test(t) && !fs.existsSync(path.resolve(cwd, t));
  if (t.endsWith(".app") && !looksLikeBundleIdEndingInApp) {
    const appPath = path.resolve(cwd, t);
    if (!fs.existsSync(appPath)) return { error: `.app not found: ${appPath}` };
    const sim = await ensureBootedSim({ autoBoot: true, device, onStatus });
    if (sim.error) return { error: sim.error };
    onStatus(`Installing ${path.basename(appPath)}…`);
    const inst = await installAppOnBootedSim(appPath, { onStatus });
    if (inst.error) return inst;
    return {
      bundleId: inst.bundleId,
      via: `installed ${path.basename(appPath)}`,
      targetResolution: { kind: "prebuilt-artifact-installed", bundleId: inst.bundleId },
    };
  }

  // Looks like a bundle id (dots, not a path, not a local file) → use as-is; the
  // is-it-installed pre-flight downstream catches typos with an actionable message.
  if (t && !t.includes("/") && t.includes(".") && !fs.existsSync(path.resolve(cwd, t))) {
    return { bundleId: t, targetResolution: { kind: "application-id", bundleId: t } };
  }

  // A directory (or no argument at all) → find the Xcode project, build, install.
  const dir = t ? path.resolve(cwd, t) : cwd;
  if (t && !fs.existsSync(dir)) return { error: `Not a bundle id, .app path, or directory: ${t}` };
  const container = findXcodeContainer(dir);
  if (container) {
    const sim = await ensureBootedSim({ autoBoot: true, device, onStatus });
    if (sim.error) return { error: sim.error };
    onStatus(`Found ${path.basename(container)} — building for ${sim.phone ? sim.phone.name : "the simulator"} (a first build can take a few minutes)…`);
    const built = await buildAppForSim({ container, scheme, configuration, phone: !!sim.phone });
    if (built.error) return built;
    onStatus(`Built ${path.basename(built.appPath)} (scheme ${built.scheme}) — installing…`);
    const inst = await installAppOnBootedSim(built.appPath, { onStatus });
    if (inst.error) return inst;
    return {
      bundleId: inst.bundleId,
      via: `built ${path.basename(container)} → installed ${path.basename(built.appPath)}`,
      targetResolution: {
        kind: "xcode-build-installed",
        bundleId: inst.bundleId,
        build: {
          container: built.container,
          scheme: built.scheme,
          configuration: built.configuration,
        },
      },
    };
  }

  // Nothing to build → fall back to what's already on the simulator.
  const sim = await ensureBootedSim({ autoBoot: true, device, onStatus });
  if (sim.error) return { error: sim.error };
  const la = await listInstalledUserApps();
  if (la.error) return la;
  if (la.apps.length === 1) {
    return {
      bundleId: la.apps[0].bundleId,
      via: `the only app installed on the simulator (${la.apps[0].name})`,
      targetResolution: { kind: "installed-application", bundleId: la.apps[0].bundleId },
    };
  }
  if (la.apps.length > 1) {
    return {
      error:
        `No Xcode project found under ${dir}, and ${la.apps.length} apps are installed on the simulator — say which one:\n` +
        la.apps.map((a) => `  ${a.bundleId}  (${a.name})`).join("\n"),
    };
  }
  return {
    error:
      `Nothing to test: no Xcode project/workspace under ${dir} and no app installed on the simulator. ` +
      `Run from your app repo, or pass a bundle id or a path to a simulator .app build.`,
  };
}

// ---- Persistent interactive session (Playwright-style tap/type/inspect loop) ----
// The harness `testInteractiveSession` launches the app ONCE and services commands from a file,
// emitting the fresh UI tree after each. The MCP server is a long-lived process, so it can hold the
// running session across tool calls.
// Multi-actor session registry: keyed by actor name ("default" when omitted), allowing concurrent
// isolated browser contexts (e.g., admin + customer) without tearing down the first session.
const activeSessions = new Map();
let activeSession = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolveActorSession(actor) {
  if (!isNonEmptyString(actor)) return activeSession;
  const found = activeSessions.get(actor.trim());
  return found && !found.ended ? found : null;
}

function selectActorSession(actor) {
  if (!isNonEmptyString(actor)) return activeSession;
  const found = activeSessions.get(actor.trim());
  if (found && !found.ended) activeSession = found;
  return found || null;
}

export function sessionFailureReason(log = "", credentials = {}) {
  for (const pattern of [/Failed to get matching snapshot:[^\n]*/, /Failed to synthesize event:[^\n]*/, /error:\s*[^\n]+/, /Error Domain=[^\n]+/, /Test Case '[^']*' failed[^\n]*/]) {
    const match = String(log).match(pattern);
    if (match) {
      let message = match[0].trim();
      for (const secret of Object.values(credentials).filter((value) => typeof value === "string" && value)) message = message.split(secret).join("[redacted]");
      return message.slice(0, 1200);
    }
  }
  return "The XCTest session process exited; reopen the app to start a new session.";
}

function consumeSessionStdout(chunk) {
  if (!activeSession) return;
  activeSession.buffer += chunk;
  const START = "OCQA_UITREE_START";
  const END = "OCQA_UITREE_END";
  let s;
  while ((s = activeSession.buffer.indexOf(START)) >= 0) {
    const e = activeSession.buffer.indexOf(END, s);
    if (e < 0) break;
    const json = activeSession.buffer.slice(s + START.length, e).trim();
    activeSession.buffer = activeSession.buffer.slice(e + END.length);
    try {
      activeSession.latestTree = JSON.parse(json);
      activeSession.treeVersion += 1;
    } catch {
      /* partial/garbled tree — ignore */
    }
  }
  // A real iPhone acks on stdout (it cannot write this Mac's files): land each ack where the
  // simulator path would have put it, so everything after reads one place.
  if (activeSession.resultPath && activeSession.buffer.includes("OCQA_SESSION_ACK:")) {
    activeSession.buffer = activeSession.buffer.replace(/OCQA_SESSION_ACK:(\{[^\n]*\})\r?\n/g, (_, ack) => {
      try { fs.writeFileSync(activeSession.resultPath, ack); } catch { /* the poll times out and says so */ }
      return "";
    });
  }
  if (activeSession.buffer.includes("OCQA_SESSION:ready")) activeSession.ready = true;
  if (activeSession.buffer.length > 200_000) activeSession.buffer = activeSession.buffer.slice(-50_000);
}

function treeSnapshot(session = activeSession) {
  const t = session && session.latestTree;
  return {
    screenTitle: t ? t.screenTitle ?? null : null,
    elementCount: t ? (t.elements || []).length : 0,
    elements: t ? t.elements || [] : [],
    ...(t?.url ? { url:t.url } : {}),
    ...(t?.botProtection ? { botProtection:t.botProtection } : {}),
    ...(t?.conversation ? { conversation:t.conversation } : {}),
  };
}

/** Keep the semantic/actionable accessibility surface an agent needs, without sending hundreds
 * of empty native hierarchy containers on every turn. The complete tree remains in the active
 * session for selector resolution; this is only the public MCP projection. */
export function agentFacingElements(elements, limit = 160) {
  const result = [];
  const seen = new Set();
  for (const element of elements || []) {
    const semanticValues = [
      element?.id, element?.identifier, element?.label, element?.text,
      element?.description, element?.placeholder, element?.value,
    ].map((value) => String(value ?? "").trim()).filter(Boolean);
    const roleAndType = `${element?.role || ""} ${element?.type || ""}`.toLowerCase();
    // Unlabelled input/button controls are still actionable by coordinate. Empty windows,
    // applications, groups, images and generic containers are implementation noise.
    const actionableWithoutText = /button|link|textfield|searchfield|securetext|textarea|edittext|switch|checkbox/.test(roleAndType);
    if (!semanticValues.length && !actionableWithoutText) continue;
    const frame = element?.frame || {};
    const key = JSON.stringify([
      roleAndType, ...semanticValues,
      element?.x ?? frame.x ?? null, element?.y ?? frame.y ?? null,
      element?.w ?? frame.width ?? null, element?.h ?? frame.height ?? null,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(element);
    if (result.length >= Math.max(1, limit)) break;
  }
  return result;
}

// TM-1495 batch 8: Claude Code hands the model a tool's structuredContent, not its text, so
// every tap returned ~14 KB of JSON (each element's frame and six flags) that stayed in the
// conversation and was re-read on every later turn — twice the cost of a scripting agent, and
// runs that stopped early. The default projection now carries what an agent acts on; coordinates
// stay in the session (tap-by-point still works) and come back with `full: true`.
function compactElement(element) {
  const label = String(element?.label ?? element?.text ?? "").trim();
  const id = String(element?.id ?? element?.identifier ?? "").trim();
  const value = typeof element?.value === "string" ? element.value.trim() : "";
  return {
    ...(label ? { label } : {}),
    role: element?.role || element?.type || "",
    ...(id && id !== label ? { id } : {}),
    ...(value && value !== label ? { value } : {}),
    ...(element?.checked !== undefined ? { checked: Boolean(element.checked) } : {}),
    ...(element?.selected === true ? { selected: true } : {}),
    ...(element?.expanded !== undefined ? { expanded: Boolean(element.expanded) } : {}),
    ...(element?.validation ? { validation: element.validation } : {}),
    ...(element?.enabled === false || element?.isEnabled === false ? { disabled: true } : {}),
    ...(element?.secure ? { secure: true } : {}),
    ...(!label && element?.frame ? { at: [Math.round(element.frame.x + element.frame.width / 2), Math.round(element.frame.y + element.frame.height / 2)] } : {}),
  };
}

function agentScreenProjection(screen, { full = false } = {}) {
  const all = screen?.elements || [];
  const elements = full ? all : agentFacingElements(all).map(compactElement);
  return {
    screenTitle:screen?.screenTitle ?? null,
    elementCount:elements.length,
    totalElementCount:all.length,
    elementsOmitted:Math.max(0, all.length - elements.length),
    elements,
    ...(screen?.url ? { url:screen.url } : {}),
  };
}

/**
 * On same-screen actions (same URL + screenTitle), return only elements that were added or whose
 * state/value changed since the previous turn, avoiding re-transmitting 100+ unchanged controls.
 * `start`, `tree`, `full: true`, or any screen/URL navigation always returns the full projection.
 */
function projectSessionScreen(session, screen, { full = false, forceFull = false } = {}) {
  const projected = agentScreenProjection(screen, { full });
  const toMap = (els) => {
    const map = new Map();
    for (const el of els) map.set(JSON.stringify(el), el);
    return map;
  };
  if (!session || full) {
    if (session) {
      session.lastProjectedKey = `${projected.url || ""}\u0000${projected.screenTitle || ""}`;
      session.lastProjectedMap = toMap(agentFacingElements(screen?.elements || []).map(compactElement));
    }
    return projected;
  }
  const key = `${projected.url || ""}\u0000${projected.screenTitle || ""}`;
  const serialized = projected.elements.map((e) => JSON.stringify(e));
  const nextMap = toMap(projected.elements);
  const canDelta = !forceFull && session.lastProjectedKey === key && session.lastProjectedMap instanceof Map;
  const prevMap = session.lastProjectedMap;
  session.lastProjectedKey = key;
  session.lastProjectedMap = nextMap;
  if (!canDelta) return projected;
  const changed = projected.elements.filter((_, i) => !prevMap.has(serialized[i]));
  const nextKeys = new Set(projected.elements.map((e) => `${e.role || ""}\u0000${e.id || e.label || ""}`));
  const removed = [];
  for (const [raw, el] of prevMap.entries()) {
    if (nextMap.has(raw)) continue;
    const identity = `${el.role || ""}\u0000${el.id || el.label || ""}`;
    if (nextKeys.has(identity)) continue; // state/value changed in-place, already reported in `changed`
    const name = el.label || el.id || el.role;
    if (name) removed.push(name);
  }
  return {
    screenTitle: projected.screenTitle,
    elementCount: changed.length,
    totalElementCount: projected.totalElementCount,
    unchangedCount: Math.max(0, projected.elements.length - changed.length),
    ...(removed.length ? { removedCount: removed.length, removed: removed.slice(0, 40) } : {}),
    delta: true,
    elements: changed,
    ...(projected.url ? { url: projected.url } : {}),
  };
}

function focusMetadata(result) {
  if (!result) return null;
  const { elements:_elements, elementCount:_elementCount, screenTitle:_screenTitle, url:_url, ...metadata } = result;
  return metadata;
}

async function startSession(bundleId, extraEnv = {}, { device = "" } = {}) {
  if (activeSession && !activeSession.ended) {
    return { error: "A session is already active; call tapp_session (action end) first.", screen: treeSnapshot() };
  }
  const sim = await ensureBootedSim({ device });
  if (sim.error) return { error: sim.error };
  if (!(await appInstalledOnBootedSim(bundleId))) return { error: notInstalledError(bundleId, sim.booted) };
  const phone = selectedPhone;
  const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const cmdPath = `/tmp/ocqa-session-${token}-cmd.json`;
  const resultPath = `/tmp/ocqa-session-${token}-res.json`;
  for (const p of [cmdPath, resultPath]) { try { fs.rmSync(p, { force: true }); } catch {} }

  const captureScript = path.join(scriptsDir, "quick-capture.sh");
  const proc = spawn("bash", [captureScript, "session", bundleId], {
    cwd: repoRoot,
    env: { ...process.env, ...simEnv(), ...extraEnv, OCQA_SESSION_CMD_PATH: cmdPath, OCQA_SESSION_RESULT_PATH: resultPath, OCQA_SESSION_TIMEOUT: "7200" },
  });
  activeSession = {
    platform:"ios", proc, bundleId, seq: 0, cmdPath, resultPath, latestTree: null, treeVersion: 0, buffer: "", ready: false, ended: false,
    // A real iPhone: commands are copied onto it, frames copied off (ios-device.js).
    phone,
    // Always-on recorder: each act appends a Flow step; tapp_session (action save_flow) snapshots it to a file.
    recording: [],
    creds: { email: extraEnv.OCQA_TEST_EMAIL || "", password: extraEnv.OCQA_TEST_PASSWORD || "" },
    lastScreen: null,
  };
  proc.stdout.on("data", (d) => consumeSessionStdout(String(d)));
  // quick-capture writes harness build diagnostics to stderr. Preserve the bounded tail in the
  // same session buffer so a remote/managed caller receives the actual Xcode failure instead of
  // the generic "process exited" fallback.
  proc.stderr.on("data", (d) => consumeSessionStdout(String(d)));
  proc.on("close", () => { if (activeSession && activeSession.proc === proc) activeSession.ended = true; });

  const deadline = Date.now() + 240_000; // build + launch can take a few minutes on first run
  while (!activeSession.ready && Date.now() < deadline && !activeSession.ended) await sleep(300);
  if (activeSession.ended) {
    // Surface the real failure from the harness output instead of a shrug.
    const errLine = sessionFailureReason(activeSession.buffer, activeSession.creds);
    const advice = phone ? (await import("./ios-device.js")).phoneFailureAdvice(activeSession.buffer, phone.phone) : "";
    activeSession = null;
    return { error: `Session process exited before it became ready — ${errLine}${advice ? `\n${advice}` : ""}` };
  }
  if (!activeSession.ready) { return { error: "Session did not become ready within the time limit." }; }

  const td = Date.now() + 10_000;
  while (!activeSession.latestTree && Date.now() < td) await sleep(200);
  activeSession.lastScreen = treeSnapshot().screenTitle;
  return { ok: true, ...treeSnapshot() };
}

async function startAndroidSession(appId, { serial, apkPath, clearData = true, testEmail = "", testPassword = "" } = {}) {
  if (activeSession && !activeSession.ended) {
    return { error: "A session is already active; call tapp_session (action end) first.", screen: treeSnapshot() };
  }
  try {
    const { AndroidDriver } = await import("./android-driver.js");
    const driver = new AndroidDriver({ appId, serial });
    await driver.ensureDevice();
    if (apkPath) await driver.install(path.resolve(apkPath));
    const snap = await driver.launch({ clearData });
    activeSession = {
      platform: "android", driver, appId, bundleId: appId, latestTree: snap, treeVersion: 1,
      recording: [], creds: { email: testEmail, password: testPassword }, lastScreen: snap.screenTitle,
      ended: false,
    };
    return { ok: true, ...treeSnapshot() };
  } catch (error) {
    activeSession = null;
    return { error: error.message || String(error) };
  }
}


async function startWebSession(url, { testEmail = "", testPassword = "", device = "", viewport = "", recordVideoDir = "", actor = "default" } = {}) {
  const actorName = String(actor || "default").trim() || "default";
  const existingForActor = activeSessions.get(actorName);
  if (existingForActor && !existingForActor.ended) {
    return { error: `A session for actor '${actorName}' is already active; call tapp_session (action end) first.`, screen: treeSnapshot() };
  }
  let browser = null;
  let ownsBrowser = false;
  try {
    const parsed = new URL(String(url || ""));
    if (!/^https?:$/.test(parsed.protocol)) return { error: "Web session URL must be http(s)" };
    const { loadPlaywright, webContextOptions, webBrowserLaunchOptions, launchWebBrowser } = await import("./web-explorer.js");
    const { chromium, devices } = await loadPlaywright();
    // Reuse an already-running web browser across concurrent actors (each actor gets an isolated BrowserContext).
    const sharedWeb = [...activeSessions.values()].find((s) => s && !s.ended && s.platform === "web" && s.browser);
    if (sharedWeb) {
      browser = sharedWeb.browser;
    } else {
      browser = await launchWebBrowser(chromium, webBrowserLaunchOptions());
      ownsBrowser = true;
    }
    let stored = null;
    try {
      const { ActorStore } = await import("./actor-store.js");
      stored = new ActorStore().read(parsed.href, actorName);
    } catch { /* ActorStore unavailable or unreadable — proceed fresh */ }
    const email = testEmail || stored?.credentials?.email || "";
    const password = testPassword || stored?.credentials?.password || "";
    const context = await browser.newContext({
      ...webContextOptions({ device, viewport, devices }),
      ...(stored?.session ? { storageState: stored.session } : {}),
      ...(recordVideoDir ? { recordVideo: { dir: recordVideoDir } } : {}),
    });
    // TM-1495: record what the page asks the server from the first request, for `network`.
    const networkLog = attachNetworkLog(context);
    const page = await context.newPage();
    const diagnostics = attachSessionDiagnostics(context, page, parsed.origin);
    await page.goto(parsed.href, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
    const snapshot = await webSessionSnapshot(page);
    const created = {
      platform: "web", actor: actorName, browser, context, page, latestTree: snapshot, treeVersion: 1, recording: [],
      networkLog, diagnostics, sourceCache: new Map(), startUrl: parsed.href,
      creds: { email, password }, credentialOrigin: parsed.origin,
      restoredSession: Boolean(stored?.session),
      lastScreen: snapshot.screenTitle, ended: false,
    };
    activeSessions.set(actorName, created);
    activeSession = created;
    return { ok: true, actor: actorName, ...(stored?.session ? { restoredSession: true } : {}), ...treeSnapshot(), url: snapshot.url };
  } catch (error) {
    if (ownsBrowser) await browser?.close().catch(() => {});
    if (activeSessions.get(actorName) === activeSession) activeSession = null;
    return { error: error.message || String(error) };
  }
}

/**
 * Start a persistent web session from an owned repository target. The managed runtime belongs to
 * the session and is stopped by endSession(), so MCP/CLI callers cannot strand a development
 * server when focus succeeds, fails, or the client explicitly ends the session.
 */
export async function startManagedWebInteractiveSession({
  projectDir = process.cwd(), requestedTarget = "", timeout,
  testEmail = "", testPassword = "", onStatus = () => {},
} = {}) {
  let root;
  try { root = fs.realpathSync(path.resolve(projectDir)); }
  catch { return { error:`Repository directory not found: ${projectDir}` }; }
  const runtime = await startManagedWebTarget({ root, requestedTarget, timeout, onStatus });
  if (runtime.error) return runtime;
  const session = await startWebSession(runtime.url, { testEmail, testPassword });
  if (session.error) {
    await stopManagedWebTarget(runtime);
    return session;
  }
  if (activeSession?.platform === "web") activeSession.managedRuntime = runtime;
  return {
    ...session,
    managedRuntime:{ url:runtime.url, logPath:runtime.logPath, start:runtime.start },
  };
}

/** Turn a typed value into a shareable token: known creds or password-field inputs become $TEST_EMAIL / $TEST_PASSWORD. */
function templateValue(text, session = activeSession, { isSecure = false, field = "" } = {}) {
  const c = (session && session.creds) || {};
  if (c.email && text === c.email) return "$TEST_EMAIL";
  if (c.password && text === c.password) return "$TEST_PASSWORD";
  if (isSecure || /\b(password|passcode|pin|secret)\b/i.test(String(field || ""))) return "$TEST_PASSWORD";
  return text;
}

export function isStableFlowCheckpoint(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text || /^(loading|fetching|please wait|preparing|connecting|syncing|signing in)(?:[.…!]*|\s.*)$/i.test(text)) return false;
  if (/^(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\b/i.test(text)) return false;
  // Single dates ("Aug 16, 2026") and date ranges ("AUG 16 - AUG 22, 2026") both roll over on
  // the calendar, so neither is a stable replay checkpoint.
  const monthDay = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\s+\\d{1,2}";
  if (new RegExp(`^${monthDay}(?:,\\s+\\d{4})?(?:\\s*[-–—]\\s*(?:${monthDay}|\\d{1,2})(?:,\\s+\\d{4})?)?$`, "i").test(text)) return false;
  if (/^\d{4}-\d{2}-\d{2}(?:[ T].*)?$/.test(text)) return false;
  return true;
}

export function semanticTargetAtPoint(elements, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return "";
  const containing = (elements || [])
    .filter((element) => {
      const frame = element.frame || {};
      return Number.isFinite(frame.x) && Number.isFinite(frame.y) && Number.isFinite(frame.width) && Number.isFinite(frame.height)
        && x >= frame.x && y >= frame.y && x <= frame.x + frame.width && y <= frame.y + frame.height
        && String(element.id || element.identifier || element.label || "").trim();
    })
    .sort((a, b) => (a.frame.width * a.frame.height) - (b.frame.width * b.frame.height));
  // Prefer a hittable match. A labelled control that reports hittable=false at its own
  // tree-reported center (custom tab bars over safe-area insets do this) still responds to an
  // element tap, which retries in the harness — so fall back to it rather than firing a raw
  // coordinate tap that lands on nothing. Containers stay excluded: redirecting a coordinate
  // tap to the center of a large labelled group would change where the tap lands.
  const best = containing.find((element) => element.hittable !== false)
    || containing.find((element) => /button|link|cell|tab|switch|checkbox|toggle|textfield|securetext|textarea|edittext|segmented|menuitem/i.test(`${element.role || ""} ${element.type || ""}`));
  return best ? String(best.id || best.identifier || best.label || "").trim() : "";
}

/** Append a Flow step for an act (record-by-doing). Inserts wait_for on screen change for
 *  deterministic replay. Records explicit `wait` acts as `wait_for` assertions. */
function recordStep(cmd, result, session = activeSession) {
  if (!session || !session.recording) return;
  const newScreen = result && result.screenTitle;
  const changed = newScreen && newScreen !== session.lastScreen;
  switch (cmd.action) {
    case "tap": {
      const target = cmd.id || cmd.label || (typeof cmd.x === "number" ? `${cmd.x},${cmd.y}` : "");
      if (target) session.recording.push({ tap: target });
      if (changed && isStableFlowCheckpoint(newScreen)) session.recording.push({ wait_for: newScreen });
      break;
    }
    case "type": {
      const field = cmd.id || cmd.label || result?.typedInto || "";
      const secureFromTree = (session.latestTree?.elements || []).some((el) =>
        el?.secure === true && [el.id, el.identifier, el.label, el.text, el.placeholder].some((v) => v && String(v).toLowerCase() === String(field).toLowerCase())
      );
      const step = { value: templateValue(cmd.text ?? "", session, { isSecure: Boolean(cmd.isSecure || result?.isSecure || secureFromTree), field }) };
      if (field) step.field = field;
      if (step.field) session.recording.push({ type: step });
      break;
    }
    case "wait": {
      const target = cmd.id || cmd.text || "";
      if (target) session.recording.push({ wait_for: target });
      break;
    }
    case "login":
      session.recording.push({ login: { email: "$TEST_EMAIL", password: "$TEST_PASSWORD" } });
      if (changed && isStableFlowCheckpoint(newScreen)) session.recording.push({ wait_for: newScreen });
      break;
    case "swipe":
      session.recording.push({ swipe: cmd.direction || "up" });
      break;
    case "open_url": {
      let resolved = String(cmd.url || "");
      const base = result?.url || session.latestTree?.url || session.startUrl || "";
      if (resolved && !/^https?:\/\//i.test(resolved) && base && /^https?:\/\//i.test(base)) {
        try { resolved = new URL(resolved, base).href; } catch { /* keep raw */ }
      }
      if (resolved) session.recording.push({ open_url: resolved });
      if (changed && isStableFlowCheckpoint(newScreen)) session.recording.push({ wait_for: newScreen });
      break;
    }
    case "select":
      session.recording.push({ select: { field: cmd.id || cmd.label, value: cmd.text } });
      break;
    case "press": {
      const target = cmd.id || cmd.label;
      const times = Number(cmd.times) > 1 ? Number(cmd.times) : 0;
      session.recording.push({ press: target || times ? { key: cmd.key || "Enter", ...(target ? { target } : {}), ...(times ? { times } : {}) } : (cmd.key || "Enter") });
      break;
    }
    case "back":
      session.recording.push({ back: true });
      if (changed && isStableFlowCheckpoint(newScreen)) session.recording.push({ wait_for: newScreen });
      break;
    default:
      break; // tree / screenshot are inspection, not test steps
  }
  if (newScreen) session.lastScreen = newScreen;
}

// Argument shapes tapp_session accepts, per action. A malformed call is answered here with
// the accepted shape and never reaches the driver, so it can neither time out nor disturb the
// session (feedback #7: `{action:"wait", seconds:3}` used to wait on an empty target).
const SESSION_ACT_ARGS = Object.freeze({
  tap: "{id: <label|accessibility id>} or {x, y} (points)",
  type: "{id|label: <field>, text: <value>}",
  wait: "{text|id: <label to wait for>, timeoutMs?: <default 5000, max 60000>} — there is no fixed sleep; wait for something",
  login: "{email?, password?} (defaults to the session's credentials)",
  swipe: "{direction: up|down|left|right}",
  back: "{}",
  tree: "{verbose?: true} — verbose returns every element and the complete control list",
  screenshot: "{label?}",
  open_url: "{url: <path or URL>} — go straight to a page (web)",
  select: "{id|label: <dropdown>, text: <option>} (web)",
  press: "{key: Enter|ArrowDown|Tab…, id?: <control to focus first>, times?} (web)",
  text: "{query?} — the page's visible words (prices, totals, table cells the control list omits); query keeps matching lines (web)",
  source: "{} lists the page's script files · {query: <regex>} searches them · {file, from?, lines?} reads lines (web)",
  network: "{all?: true, query?} — what the page asked the server and got back, since the last call (web)",
  request: "{method?: GET|POST|PUT|PATCH|DELETE, url: <path on this site>, body?: <object|string>} — with the session's cookies (web, same site only)",
  steps: "{steps: [{tap: X}, {type: {field, value}}, {remember: {of, as}}, {assert_number: {of, equals}}, …]} — run many journey steps in this live session in one call; each is recorded (web)",
  script: "{script: <async body using page, context, log()>} — a Playwright script against the live session, many screens in one call (web; experimental, TAPP_SESSION_SCRIPT=1)",
  evaluate: "{script: <expression, or a body with return>} — run JavaScript in the page and see the result (web)",
});
const WEB_ONLY_SESSION_ACTIONS = new Set(["open_url", "select", "press", "steps", ...WEB_INSPECT_ACTIONS]);
export function sessionActUsageError(cmd = {}) {
  const action = String(cmd.action || "");
  if (!SESSION_ACT_ARGS[action]) return `Unknown action '${action || "(none)"}'. Accepted: ${Object.keys(SESSION_ACT_ARGS).join(", ")}.`;
  const has = (k) => cmd[k] !== undefined && cmd[k] !== null && String(cmd[k]).trim() !== "";
  const bad = (why) => `${why}. ${action} takes ${SESSION_ACT_ARGS[action]}.`;
  if (action === "wait" && !has("text") && !has("id")) return bad(`wait needs a target${cmd.seconds !== undefined || cmd.ms !== undefined ? " (seconds/ms are not arguments)" : ""}`);
  if (action === "wait" && cmd.timeoutMs !== undefined && !(Number.isFinite(Number(cmd.timeoutMs)) && Number(cmd.timeoutMs) > 0)) return bad("timeoutMs must be a positive number of milliseconds");
  if (action === "tap" && !has("id") && !has("label") && !(Number.isFinite(cmd.x) && Number.isFinite(cmd.y))) return bad("tap needs an id/label or both x and y");
  if (action === "type" && cmd.text === undefined) return bad("type needs text");
  if (action === "open_url" && !has("url")) return bad("open_url needs a url");
  if (action === "select" && ((!has("id") && !has("label")) || cmd.text === undefined)) return bad("select needs the dropdown's id/label and the option as text");
  if (action === "request" && !has("url")) return bad("request needs a url (a path on this site)");
  if ((action === "evaluate" || action === "script") && !has("script")) return bad(`${action} needs a script`);
  if (action === "steps" && !(Array.isArray(cmd.steps) && cmd.steps.length)) return bad("steps needs a non-empty list of journey steps");
  if (action === "steps" && cmd.steps.length > 60) return bad("at most 60 steps per call");
  if (action === "source" && has("from") && !has("file")) return bad("from reads lines of a file; name the file");
  if (action === "swipe" && cmd.direction !== undefined && !["up", "down", "left", "right"].includes(String(cmd.direction))) return bad("direction must be up|down|left|right");
  return null;
}

/**
 * TM-1495 batch 5: an agent with a shell ran ~100 turns, each a script that clicked through
 * several screens and printed what it saw; tapp agents ran ~200 turns of one tap each, re-reading
 * their whole context every time, at twice the cost and half the coverage. `steps` runs a list
 * of journey steps (the Flow vocabulary, including remember/assert_number) in the live session —
 * signed in, mid-checkout — in one call, records them for save_flow, and stops at the first
 * failure that is not optional.
 */
async function runStepsInSession(session, steps) {
  const errors = validateFlowSteps({ platform: "web", url: session.page.url(), steps });
  if (errors.length) return { status: "usage", detail: errors.join("; "), ...treeSnapshot(session), recordedSteps: session.recording.length };
  const { executeWebFlowStep } = await import("./web-flow.js");
  session.vars ||= flowVariables({}, { ...(session.creds?.email ? { TEST_EMAIL: session.creds.email } : {}), ...(session.creds?.password ? { TEST_PASSWORD: session.creds.password } : {}) });
  const log = [];
  let status = "ok";
  for (const [i, step] of steps.entries()) {
    const before = session.page.url();
    const { result: outcome, note: effect } = await withTapEffects(session.page, () => executeWebFlowStep({ page: session.page, step, vars: session.vars, defaultTimeout: 6000, flowDir: workspaceRoot }), { tap: normalizeFlowStep(step).action === "tap" });
    const moved = session.page.url() !== before ? ` → ${session.page.url()}` : "";
    const name = normalizeFlowStep(step).action;
    log.push(`${i + 1}. ${outcome.status === "pass" ? "✅" : outcome.status === "skip" ? "⚪️" : "❌"} ${name} ${name === "login" ? "" : outcome.target || ""}${outcome.detail ? ` — ${outcome.detail}` : ""}${moved}${effect ? ` ↗️ ${effect}` : ""}`);
    if (outcome.status !== "fail") session.recording.push(step);
    else { status = "failed"; break; }
  }
  session.latestTree = await webSessionSnapshot(session.page).catch(() => session.latestTree);
  if (session.latestTree?.screenTitle) session.lastScreen = session.latestTree.screenTitle;
  session.treeVersion += 1;
  const remembered = Object.entries(session.vars).filter(([k]) => !/^TEST_(EMAIL|PASSWORD)$/.test(k)).map(([k, v]) => `$${k} = ${String(v).slice(0, 120)}`);
  return { status, data: log.join("\n") + (remembered.length ? `\n\nRemembered: ${remembered.join(" · ")}` : ""), ...treeSnapshot(session), recordedSteps: session.recording.length, url: session.latestTree?.url || "" };
}

async function sessionAct(cmd, targetSession = null) {
  const startedAt = Date.now();
  const done = (result) => ({ ...result, durationMs: Date.now() - startedAt });
  const session = targetSession || activeSession;
  if (!session) return done({ error: "No active session. Call tapp_session (action start) first." });
  if (session.ended) return done({ error: sessionFailureReason(session.buffer, session.creds) });
  const usage = sessionActUsageError(cmd);
  if (usage) return done({ status: "usage", detail: usage, ...treeSnapshot(session), recordedSteps: session.recording.length });
  if (WEB_ONLY_SESSION_ACTIONS.has(cmd.action) && session.platform !== "web") return done({ status: "usage", detail: `${cmd.action} is for web sessions`, ...treeSnapshot(session), recordedSteps: session.recording.length });
  if (cmd.action === "login") {
    if (session.platform === "web" && process.env.TAPP_ENFORCE_PUBLIC_EGRESS === "1" && new URL(session.page.url()).origin !== session.credentialOrigin) {
      return done({status:"blocked",detail:"The sign-in page is on another origin. Configure that authentication path before sending saved credentials.",...treeSnapshot(session)});
    }
    if (cmd.email) session.creds.email = cmd.email;
    if (cmd.password) session.creds.password = cmd.password;
  }
  let coordinateResolvedTarget = "";
  if (cmd.action === "tap" && !cmd.id && Number.isFinite(cmd.x) && Number.isFinite(cmd.y)) {
    coordinateResolvedTarget = semanticTargetAtPoint(session.latestTree?.elements, cmd.x, cmd.y);
    if (coordinateResolvedTarget) {
      // On web keep the point: if the label cannot be found (a control in a frame, a label shared
      // by two controls), the session presses the point the agent asked for instead.
      if (session.platform === "web") cmd = { ...cmd, id: coordinateResolvedTarget };
      else { const { x: _x, y: _y, ...semanticCommand } = cmd; cmd = { ...semanticCommand, id: coordinateResolvedTarget }; }
    }
  }
  if (session.platform === "web" && cmd.action === "steps") return done(await runStepsInSession(session, cmd.steps));
  if (session.platform === "web") {
    const scriptStartUrl = session.page.url() || session.startUrl || session.latestTree?.url || "";
    // One implementation of what a session does to a page, shared with the CLI's `tapp session`
    // (web-session.js). The bookkeeping below is this server's own, because it is long-lived.
    const scriptHelpers = {
      steps: (stepList) => runStepsInSession(session, stepList),
      saveFlow: async (name, stepList, opts = {}) => {
        if (!Array.isArray(stepList)) {
          const snap = await webSessionSnapshot(session.page).catch(() => null);
          if (snap) {
            session.latestTree = snap;
            if (snap.screenTitle) session.lastScreen = snap.screenTitle;
          }
        }
        return saveInteractiveSessionFlow({
          session,
          projectDir: workspaceRoot,
          name,
          stepsOverride: Array.isArray(stepList) ? stepList : null,
          url: opts.url || (Array.isArray(stepList) ? scriptStartUrl : (session.startUrl || scriptStartUrl)),
          replace: opts.replace === true,
          addFinalAssertion: opts.addFinalAssertion !== false,
          clearRecording: opts.keepRecording !== true && !Array.isArray(stepList),
        });
      },
      personas: async () => {
        let actors = {};
        try {
          const { readProjectConfig } = await import("./project-config.js");
          actors = readProjectConfig(workspaceRoot)?.config?.actors || {};
        } catch {}
        let uiMap = null;
        try {
          const mapPath = existingProjectArtifactPath(workspaceRoot, "ui-map.json");
          if (fs.existsSync(mapPath)) uiMap = JSON.parse(fs.readFileSync(mapPath, "utf8"));
        } catch {}
        return derivePersonas({ actors, uiMap, surfaceKind: "web" });
      },
      checkpointFinding: (item, opts = {}) => {
        const dir = opts.dir
          ? path.resolve(workspaceRoot, String(opts.dir))
          : path.join(tappHome || path.join(os.homedir(), ".tapp"), "checkpoints", (session.credentialOrigin || "session").replace(/[^a-z0-9.-]/gi, "_"));
        return appendFeedbackCheckpoint(dir, item, { target: session.startUrl || session.latestTree?.url || "" });
      },
    };
    const onRecord = async (recCmd) => {
      const snap = await webSessionSnapshot(session.page).catch(() => session.latestTree);
      if (snap) session.latestTree = snap;
      recordStep(recCmd, { ...treeSnapshot(session), isSecure: recCmd.isSecure === true }, session);
    };
    const { status, detail, typedInto, isSecure, replyWait, data, effect } = await actOnWebPage(session.page, cmd, { creds: session.creds, networkLog: session.networkLog, sourceCache: session.sourceCache, origin: session.credentialOrigin, scriptHelpers, onRecord });
    session.latestTree = await webSessionSnapshot(session.page).catch(() => session.latestTree);
    session.treeVersion += 1;
    const snapshot = treeSnapshot(session);
    if (status === "ok" && !WEB_INSPECT_ACTIONS.includes(cmd.action)) recordStep(cmd, { ...snapshot, typedInto, isSecure: isSecure === true }, session);
    else if (snapshot.screenTitle) session.lastScreen = snapshot.screenTitle;
    if (status === "ok" && cmd.action === "login" && session.context && session.startUrl) {
      try {
        const storageState = await session.context.storageState();
        const { ActorStore } = await import("./actor-store.js");
        new ActorStore().saveSession(session.startUrl, session.actor || "default", storageState);
      } catch { /* best-effort session persistence */ }
    }
    return done({ status, typedInto, detail, ...(data !== undefined ? { data } : {}), ...(replyWait ? { replyWait } : {}), ...(effect ? { effect } : {}), ...snapshot, recordedSteps:session.recording.length, url:session.latestTree?.url || "", ...(coordinateResolvedTarget ? { coordinateResolvedTarget } : {}) });
  }
  if (session.platform === "android") {
    const s = session;
    const beforeAction = s.latestTree;
    let status = "ok";
    let detail = null;
    let typedInto = null;
    try {
      if (cmd.action === "tap") {
        if (typeof cmd.x === "number" && typeof cmd.y === "number") {
          const r = await s.driver.adb(["shell", "input", "tap", String(Math.round(cmd.x)), String(Math.round(cmd.y))]);
          status = r.code === 0 ? "ok" : "not_hittable";
        } else {
          const r = await s.driver.tap(cmd.id || cmd.label || "", s.latestTree);
          status = r.status; detail = r.detail || null;
        }
      } else if (cmd.action === "type") {
        const r = await s.driver.type(cmd.id || "", cmd.text || "", s.latestTree);
        status = r.status; detail = r.detail || null; typedInto = cmd.id || r.element?.label || null;
      } else if (cmd.action === "swipe") {
        await s.driver.swipe(cmd.direction || "up");
      } else if (cmd.action === "back") {
        await s.driver.back();
      } else if (cmd.action === "wait") {
        const waited = await s.driver.waitFor(cmd.id || cmd.text || "", cmd.timeoutMs || 5000);
        status = waited ? "ok" : "timeout";
        if (waited) s.latestTree = waited;
      } else if (cmd.action === "login") {
        const fields = s.latestTree.elements.filter((e) => /EditText/i.test(e.type));
        const emailField = fields.find((e) => /email|user/i.test(`${e.id} ${e.label}`)) || fields.find((e) => !e.secure);
        const passwordField = fields.find((e) => e.secure || /password|passcode/i.test(`${e.id} ${e.label}`));
        if (!emailField || !passwordField) {
          status = "not_found"; detail = "Could not identify email and password fields";
        } else {
          const er = await s.driver.type(emailField.id || emailField.label, cmd.email || s.creds.email || "", s.latestTree);
          s.latestTree = await s.driver.settle(2200, s.latestTree);
          const pr = await s.driver.type(passwordField.id || passwordField.label, cmd.password || s.creds.password || "", s.latestTree);
          s.latestTree = await s.driver.settle(2200, s.latestTree);
          // One rule for choosing the control that signs you in (TM-618). This used to be its own
          // `/sign in|log in|login|continue/i` with no exclusion list, so "Continue with Google"
          // matched — handing a third-party identity provider a session, which a machine must
          // never do on someone's behalf — and it took whichever such button came first in the
          // tree. chooseSignInSubmit is the same rule the flow runners use.
          const passwordNow = s.latestTree.elements.find((e) => (e.id && passwordField.id && e.id === passwordField.id)
            || (e.label && passwordField.label && e.label === passwordField.label)) || passwordField;
          const passwordIndex = s.latestTree.elements.indexOf(passwordNow);
          const choice = chooseSignInSubmit(s.latestTree.elements.map((e, index) => ({
            index,
            name: `${e.text || ""} ${e.label || ""}`.replace(/\s+/g, " ").trim() || String(e.id || ""),
            visible: Boolean(e.clickable) && !/EditText/i.test(e.type || ""),
            disabled: e.enabled === false,
            after: passwordIndex >= 0 && index > passwordIndex,
          })));
          const submit = choice ? s.latestTree.elements[choice.index] : null;
          if (er.status !== "ok" || pr.status !== "ok" || !submit) {
            status = "not_found"; detail = "Could not fill or submit the login form";
          } else {
            await s.driver.tap(submit.id || submit.description || submit.text, s.latestTree);
            s.latestTree = await s.driver.settle(2200, s.latestTree);
            // Judge by the form, not the title: an app whose sign-in and landing screens share a
            // title reported a sign-in that never happened (TM-618).
            const stillOnForm = s.latestTree.elements.some((e) => (e.id && passwordNow.id && e.id === passwordNow.id)
              || (e.secure && /EditText/i.test(e.type || "")));
            if (stillOnForm) { status = "still_on_login"; detail = "Submit left the app on the login screen"; }
          }
        }
      }
      if (!["wait", "tree", "screenshot", "login"].includes(cmd.action)) s.latestTree = await s.driver.settle(2200, beforeAction);
    } catch (error) {
      status = "error"; detail = error.message || String(error);
    }
    s.treeVersion += 1;
    const snap = treeSnapshot(s);
    if (status === "ok") recordStep(cmd, snap, s);
    const { androidForeignApp } = await import("./android-driver.js");
    const foreign = cmd.action === "tap" && status === "ok" ? androidForeignApp(s.latestTree, s.driver.appId) : "";
    const effect = foreign ? `It opened something outside the app (${foreign}). The control works. Use back to return to the app under test.` : "";
    return done({ status, typedInto, detail, ...(effect ? { effect } : {}), ...snap, recordedSteps: s.recording.length, ...(coordinateResolvedTarget ? { coordinateResolvedTarget } : {}) });
  }
  session.seq += 1;
  const seq = session.seq;
  const beforeVer = session.treeVersion;
  const tmp = session.cmdPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ seq, ...cmd }));
  fs.renameSync(tmp, session.cmdPath); // atomic so the harness never reads a partial command
  if (session.phone) {
    const { copyToPhone } = await import("./ios-device.js");
    const sent = await copyToPhone(session.phone.phone, session.phone.team.id, session.cmdPath);
    if (sent.error) return done({ status: "harness_failed", detail: `Could not reach ${session.phone.phone.name}: ${sent.error}`, ...treeSnapshot(session), recordedSteps: session.recording.length });
  }

  // A `wait` can block in the harness up to its own timeout — give the ack poll enough headroom.
  let status = "timeout";
  let typedInto = null;
  let detail = null;
  // login runs a full fill+submit+verify sequence in the harness; wait can block up to its
  // own timeout — both need more ack headroom than a single tap.
  const ackBudget = cmd.action === "wait" ? (cmd.timeoutMs || 5000) + 10_000 : cmd.action === "login" ? 180_000 : 60_000;
  const deadline = Date.now() + ackBudget;
  while (Date.now() < deadline && !session.ended) {
    await sleep(150);
    try {
      const res = JSON.parse(fs.readFileSync(session.resultPath, "utf8"));
      if (res.seq === seq) { status = res.status; typedInto = res.typedInto || null; detail = res.detail || null; break; }
    } catch {}
  }
  // Give the post-action tree a moment to arrive.
  const td = Date.now() + 5_000;
  while (session.treeVersion === beforeVer && Date.now() < td && !session.ended) await sleep(150);
  const snap = treeSnapshot(session);
  if (status === "timeout" && session.ended) {
    status = "harness_failed";
    detail = sessionFailureReason(session.buffer, session.creds);
  }
  if (status === "ok") recordStep(cmd, snap, session); // record only successful acts
  return done({ status, typedInto, detail, ...snap, recordedSteps: session ? session.recording.length : 0, ...(coordinateResolvedTarget ? { coordinateResolvedTarget } : {}) });
}

async function endSession(actor = "") {
  const targetActor = isNonEmptyString(actor) ? actor.trim() : "";
  if (targetActor && activeSessions.has(targetActor)) {
    const s = activeSessions.get(targetActor);
    activeSessions.delete(targetActor);
    if (activeSession === s) activeSession = [...activeSessions.values()].find((x) => x && !x.ended) || null;
    if (s.platform === "web") {
      await s.context?.close().catch(() => {});
      const stillUsingBrowser = [...activeSessions.values()].some((x) => x && !x.ended && x.browser === s.browser);
      if (!stillUsingBrowser) await s.browser?.close().catch(() => {});
      if (s.managedRuntime) await stopManagedWebTarget(s.managedRuntime).catch(() => {});
      return { ok: true, actor: targetActor };
    }
  }
  if (!activeSession && activeSessions.size === 0) return { ok: true, note: "no session" };
  const all = new Set([...activeSessions.values(), ...(activeSession ? [activeSession] : [])]);
  activeSessions.clear();
  activeSession = null;
  const closedBrowsers = new Set();
  for (const s of all) {
    if (!s) continue;
    if (s.platform === "web") {
      await s.context?.close().catch(() => {});
      if (s.browser && !closedBrowsers.has(s.browser)) {
        closedBrowsers.add(s.browser);
        await s.browser.close().catch(() => {});
      }
      if (s.managedRuntime) await stopManagedWebTarget(s.managedRuntime).catch(() => {});
    } else if (s.platform === "android") {
      await s.driver.forceStop().catch(() => {});
    } else if (!s.ended) {
      try {
        s.seq += 1;
        fs.writeFileSync(s.cmdPath, JSON.stringify({ seq: s.seq, action: "quit" }));
        if (s.phone) {
          const { copyToPhone } = await import("./ios-device.js");
          await copyToPhone(s.phone.phone, s.phone.team.id, s.cmdPath);
        }
      } catch {}
      await sleep(800);
      try { s.proc.kill("SIGTERM"); } catch {}
    }
  }
  return { ok: true };
}

/**
 * Persist the recording owned by the shared interactive-session engine.
 *
 * The caller supplies the repository root deliberately: MCP uses the checkout
 * that hosts this package, while browser/managed adapters use the customer's
 * isolated workspace. Interface layers must not reproduce recorder or YAML
 * semantics, and an existing human-authored Flow is never overwritten unless
 * replacement was explicitly requested.
 */
export async function saveInteractiveSessionFlow({ projectDir, name, addFinalAssertion = true, replace = false, url = "", clearRecording = false, stepsOverride = null, session = null, actor = "" } = {}) {
  const targetSession = session || (isNonEmptyString(actor) ? resolveActorSession(actor) : activeSession);
  if (!targetSession || targetSession.ended) throw new Error(isNonEmptyString(actor) ? `No active session for actor '${actor.trim()}' to save.` : "No active session to save. Start one and drive it first.");
  const flowName = String(name || "").trim();
  if (!flowName) throw new Error("Flow name is required");
  const root = path.resolve(String(projectDir || ""));
  if (!projectDir || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error("A valid repository root is required to save a Flow");
  const slug = flowName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "flow";
  const dir = path.join(root, ".tapp", "flows");
  const outPath = path.join(dir, `${slug}.yml`);
  if (fs.existsSync(outPath) && !replace) {
    const error = new Error(`Flow '${path.relative(root, outPath)}' already exists. Choose another name or explicitly replace it.`);
    error.code = "TAPP_FLOW_EXISTS";
    throw error;
  }
  const steps = Array.isArray(stepsOverride) ? [...stepsOverride] : [...(targetSession.recording || [])];
  if (steps.length === 0) throw new Error("Nothing recorded yet — perform some live-session actions first (or pass steps to tapp.saveFlow).");
  if (addFinalAssertion && !Array.isArray(stepsOverride) && targetSession.lastScreen && isStableFlowCheckpoint(targetSession.lastScreen)) {
    const last = steps[steps.length - 1] || {};
    if (!("assert_screen" in last)) steps.push({ assert_screen: targetSession.lastScreen });
  }
  const platform = targetSession.platform || "ios";
  const resolvedUrl = platform === "web"
    ? String(url || targetSession.startUrl || targetSession.latestTree?.url || "").trim()
    : "";
  const flow = {
    name: flowName,
    ...(platform !== "ios" ? { platform } : {}),
    ...(platform === "web"
      ? (resolvedUrl ? { url: resolvedUrl } : {})
      : { app: targetSession.bundleId }),
    ...(platform === "android" ? { reset: "clear" } : {}),
    ...(targetSession.actor && targetSession.actor !== "default" ? { actor: targetSession.actor } : {}),
    steps,
  };
  const validationErrors = validateFlowSteps(flow, platform);
  if (validationErrors.length) throw new Error(`Recorded flow has invalid steps: ${validationErrors.join("; ")}`);
  const yamlResult = await runCommand("python3", [path.join(scriptsDir, "flow_lib.py"), "to-yaml", JSON.stringify(flow)], { cwd: root });
  const yaml = String(yamlResult.stdout || "").trim();
  if (!yaml || yamlResult.code !== 0) throw new Error(String(yamlResult.stderr || "Failed to render Flow YAML").trim());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outPath, `${yaml}\n`, { flag: replace ? "w" : "wx" });
  if (clearRecording && Array.isArray(targetSession.recording)) {
    targetSession.recording.length = 0;
    if (platform === "web" && targetSession.page) {
      try { targetSession.startUrl = targetSession.page.url(); } catch {}
    }
  }
  return { path: path.relative(root, outPath), flow, yaml, replaced: replace };
}

// Structured interactive-session primitives for trusted local adapters such as the
// managed cloud runner. They preserve the same persistent harness, semantic selectors,
// action recording, and post-action UI tree used by MCP instead of reimplementing
// simulator control in an interface layer.
export {
  startSession as startIosInteractiveSession,
  startAndroidSession as startAndroidInteractiveSession,
  startWebSession as startWebInteractiveSession,
  sessionAct as actInteractiveSession,
  endSession as endInteractiveSession,
};

function elementMatchesSemanticTarget(element, value) {
  const target = String(value || "").trim().toLowerCase();
  if (!target) return false;
  return [element?.id, element?.identifier, element?.label, element?.text, element?.description]
    .map((item) => String(item || "").trim().toLowerCase())
    .some((item) => item === target || item.includes(target) || target.includes(item));
}

/** Locate a requested surface from owned source, reconcile it with the runtime-observed UI Map,
 * and execute the shortest replayable route in the active session. Source may identify intent but
 * never authorizes a tap: only observed/validated map edges are executed. */
export async function focusInteractiveSession({ projectDir = process.cwd(), query, platform = "", mapPath = "" } = {}) {
  const { locateFocusedTarget } = await import("./focused-navigation.js");
  const sessionPlatform = activeSession?.platform || platform || "";
  const location = locateFocusedTarget({
    projectDir, query, platform:sessionPlatform || platform, mapPath,
    currentScreen:activeSession?.latestTree?.screenTitle || "",
  });
  if (!activeSession || activeSession.ended) return { ...location, executed:false, execution:{ status:"not-started", reason:"No active session; start the target app, then focus it." } };
  if (location.navigation?.status !== "replayable") return { ...location, executed:false, execution:{ status:"blocked", reason:location.navigation?.reason || "No observed route" }, ...treeSnapshot() };

  const executedSteps = [];
  if (location.navigation.mode === "direct-web-route") {
    if (activeSession.platform !== "web") return { ...location, executed:false, execution:{ status:"blocked", reason:"A web route cannot be used in a native session" }, ...treeSnapshot() };
    try {
      const current = new URL(activeSession.page.url());
      const destination = new URL(location.navigation.route, current.origin);
      if (destination.origin !== current.origin) throw new Error("Observed route left the active app origin");
      await activeSession.page.goto(destination.href, { waitUntil:"domcontentloaded", timeout:15_000 });
      await activeSession.page.waitForLoadState("networkidle", { timeout:3_000 }).catch(() => {});
      activeSession.latestTree = await webSessionSnapshot(activeSession.page);
      activeSession.treeVersion += 1;
      executedSteps.push({ action:"open", target:location.navigation.route, status:"ok", screenTitle:activeSession.latestTree.screenTitle });
    } catch (error) {
      return { ...location, executed:true, execution:{ status:"failed", steps:executedSteps, reason:error.message || String(error) }, ...treeSnapshot() };
    }
  } else {
    for (const step of location.navigation.steps || []) {
      const action = step.action?.type === "back" ? "back" : "tap";
      const candidates = [
        ...(step.action?.selectors || [])
          .sort((left, right) => {
            const order = ["testId", "accessibilityId", "resourceId", "cssId", "label"];
            const rank = (kind) => { const index = order.indexOf(kind); return index < 0 ? order.length : index; };
            return rank(left.kind) - rank(right.kind);
          })
          .map((selector) => selector.value),
        step.action?.target,
      ].filter(Boolean);
      const target = candidates.find((candidate) => (activeSession.latestTree?.elements || []).some((element) => elementMatchesSemanticTarget(element, candidate))) || candidates[0] || "";
      const result = await sessionAct(action === "back" ? { action } : { action, id:target });
      executedSteps.push({ action, target, status:result.status, screenTitle:result.screenTitle, durationMs:result.durationMs });
      if (result.error || result.status !== "ok") return {
        ...location, executed:true,
        execution:{ status:"failed", steps:executedSteps, reason:result.error || result.detail || `Observed route step '${target}' did not succeed` },
        ...treeSnapshot(),
      };
    }
  }
  const targetControls = location.target?.matchedControls || [];
  const reachedByTitle = location.target?.name && String(treeSnapshot().screenTitle || "").toLowerCase() === String(location.target.name).toLowerCase();
  const reachedByControl = targetControls.some((control) => (activeSession.latestTree?.elements || []).some((element) =>
    [control.id, control.label, control.semanticKey, ...(control.selectors || []).map((selector) => selector.value)].some((value) => elementMatchesSemanticTarget(element, value))
  ));
  const reached = reachedByTitle || reachedByControl;
  return {
    ...location, executed:true,
    execution:{ status:reached ? "reached" : "route-completed-unconfirmed", steps:executedSteps,
      ...(!reached ? { reason:"The observed route completed, but the requested title/control was not visible in the final tree." } : {}) },
    ...treeSnapshot(),
  };
}

export async function captureInteractiveSessionFrame(maxWidth = 700, session = activeSession) {
  if (!session || session.ended) return { error:"No active interactive session" };
  if (session.platform === "android") {
    try {
      const data = await session.driver.screenshot();
      return { data:data.toString("base64"), mimeType:"image/png", bytes:data.length };
    } catch (error) { return { error:error.message || String(error) }; }
  }
  if (session.platform === "web") {
    try {
      const data = await session.page.screenshot({ type:"jpeg", quality:72, fullPage:false });
      return { data:data.toString("base64"), mimeType:"image/jpeg", bytes:data.length };
    } catch (error) { return { error:error.message || String(error) }; }
  }
  if (session.phone) return capturePhoneFrame(session.phone);
  return captureScreenshotImage(maxWidth);
}

// The harness leaves a JPEG of the phone's screen after every session step (writeDeviceFrame);
// copy the latest off. There is no simctl for a phone.
async function capturePhoneFrame(phone) {
  const { copyFromPhone } = await import("./ios-device.js");
  const local = path.join(os.tmpdir(), `tapp-phone-frame-${Date.now().toString(36)}.jpg`);
  const got = await copyFromPhone(phone.phone, phone.team.id, "ocqa-frame.jpg", local);
  if (got.error) return { error: `No picture from ${phone.phone.name} yet: ${got.error}` };
  const data = fs.readFileSync(local);
  try { fs.rmSync(local, { force: true }); } catch {}
  return { data: data.toString("base64"), mimeType: "image/jpeg", bytes: data.length };
}

// Fast "just show me a screen": launch the app fresh (optionally bypassing login), grab a screenshot
// while it's on screen, return the tree too, then close it. No exploration. Uses the session
// machinery only to keep the app alive long enough to photograph it.
export async function openApp(bundleId, extraEnv, maxWidth, { device = "" } = {}) {
  const start = await startSession(bundleId, extraEnv, { device });
  if (start.error) return { error: start.error };
  const img = activeSession?.phone ? await capturePhoneFrame(activeSession.phone) : await captureScreenshotImage(maxWidth);
  const result = { screenTitle: start.screenTitle ?? null, elements: start.elements ?? [], img };
  await endSession();
  return result;
}

// Run an autonomous exploration and stream OCQA_PROGRESS live by tailing the capture's
// harness-output.txt (which the explore mode writes to as the harness runs). onProgress is called
// with each {action,max,states} as it arrives. Resolves with the created capture once done.
async function runExploreStreaming(bundleId, actions, timeout, env, onProgress) {
  const captureScript = path.join(scriptsDir, "quick-capture.sh");
  const cmdArgs = [captureScript, "explore", bundleId, "--actions", String(actions), "--timeout", String(timeout)];
  const before = new Set(listCaptureRuns(80).map((r) => r.id));
  const proc = spawn("bash", cmdArgs, { cwd: repoRoot, env: { ...process.env, ...simEnv(), ...env } });
  proc.stdout.on("data", () => {});
  let captureStderr = "";
  proc.stderr.on("data", (chunk) => {
    captureStderr = (captureStderr + chunk.toString("utf8")).slice(-8_000);
  });
  const closed = new Promise((res) => proc.on("close", (code) => res(code ?? 1)));

  let captureDir = null;
  let pos = 0;
  let timedOut = false;
  let lastProgress = { action: 0, max: actions, states: 0 };
  // Interactive runs pause for a human — time spent waiting is excluded from the harness's own
  // budget, so give the watchdog matching headroom.
  const interactiveGrace = env.OCQA_INTERACTIVE_INPUT === "1" ? 900 : 0;
  const hardDeadline = Date.now() + (timeout + 240 + interactiveGrace) * 1000;
  const requestSidecar = env.OCQA_INPUT_RESPONSE_PATH ? env.OCQA_INPUT_RESPONSE_PATH + ".request" : null;
  // A real iPhone cannot read the answer file on this Mac: copy each new answer onto it.
  const phone = selectedPhone;
  let pushedAnswerAt = 0;

  while (true) {
    const which = await Promise.race([closed.then(() => "closed"), sleep(1200).then(() => "tick")]);
    if (!captureDir) {
      const c = listCaptureRuns(80).find((r) => !before.has(r.id));
      if (c) captureDir = c.path;
    }
    if (captureDir) {
      const hp = path.join(captureDir, "harness-output.txt");
      try {
        const size = fs.statSync(hp).size;
        if (size > pos) {
          const fd = fs.openSync(hp, "r");
          const buf = Buffer.alloc(size - pos);
          fs.readSync(fd, buf, 0, buf.length, pos);
          fs.closeSync(fd);
          pos = size;
          for (const line of buf.toString("utf8").split("\n")) {
            if (line.startsWith("OCQA_PROGRESS:")) {
              try { lastProgress = JSON.parse(line.slice("OCQA_PROGRESS:".length)); onProgress(lastProgress); } catch {}
            }
            // Per-action narration for transcript hosts; the harness does not always write a
            // narrative, so one is synthesized from the action itself.
            if (line.startsWith("OCQA_ACTION:")) {
              try {
                const action = JSON.parse(line.slice("OCQA_ACTION:".length));
                const target = action.identifier || action.label || action.target || (action.x !== undefined ? `(${action.x}, ${action.y})` : "");
                const narrative = action.narrative || `${String(action.type || "action").replace(/^\w/, (c) => c.toUpperCase())} ${target}${action.status === "disabled" ? " (disabled)" : ""}`.trim();
                onProgress({ ...lastProgress, narrative, ...(action.screen ? { screen: action.screen } : {}) });
              } catch {}
            }
            // Surface harness pause requests to the host as a sidecar file next to the response
            // path — prompting hosts (VS Code extension) poll it, answer the human, and write
            // the response file the harness itself is polling.
            if (requestSidecar && line.startsWith("OCQA_AWAIT_INPUT:")) {
              try { fs.writeFileSync(requestSidecar, line.slice("OCQA_AWAIT_INPUT:".length), { mode: 0o600 }); } catch {}
            }
            if (requestSidecar && line.startsWith("OCQA_INPUT_RESOLVED:")) {
              try { fs.rmSync(requestSidecar, { force: true }); } catch {}
            }
          }
        }
      } catch {
        /* file not there yet */
      }
    }
    if (phone && env.OCQA_INPUT_RESPONSE_PATH) {
      try {
        const at = fs.statSync(env.OCQA_INPUT_RESPONSE_PATH).mtimeMs;
        if (at > pushedAnswerAt) {
          const { copyToPhone } = await import("./ios-device.js");
          if (!(await copyToPhone(phone.phone, phone.team.id, env.OCQA_INPUT_RESPONSE_PATH)).error) pushedAnswerAt = at;
        }
      } catch { /* no answer yet */ }
    }
    if (which === "closed") break;
    if (Date.now() > hardDeadline) { try { proc.kill("SIGTERM"); } catch {} timedOut = true; break; }
  }
  // 'close' needs every stdio pipe released; a grandchild (the simulator recorder) that survives
  // the script holds them open, and waiting on it unconditionally turned a finished exploration
  // into a hang. Give the script a bounded grace period, then carry on with what it wrote.
  const closedInTime = await Promise.race([closed.then(() => true), sleep(20_000).then(() => false)]);
  if (!closedInTime) { try { proc.kill("SIGKILL"); } catch {} }
  const created = listCaptureRuns(80).find((r) => !before.has(r.id))
    || (captureDir ? { id: path.basename(captureDir), path: captureDir, relativePath: path.relative(repoRoot, captureDir) } : null);
  return { created, timedOut, captureStderr };
}

export function recordingUnavailableReason(stderr = "") {
  const text = String(stderr);
  if (/No video on a real iPhone/i.test(text)) return "a real iPhone is not recorded (tapp's recorder is simulator-only)";
  if (/resource busy|host recording is already in progress/i.test(text)) {
    return "the simulator recorder is busy with another host recording";
  }
  if (/could not start simulator video recording/i.test(text)) {
    return "the simulator could not start video recording";
  }
  return "the simulator did not produce a recording";
}

// Grab the booted simulator's current screen and return it downscaled + JPEG-compressed so the
// payload stays small enough for an MCP client to render inline. Works standalone or mid-session
// (it just photographs whatever is on the booted sim).
export async function captureScreenshotImage(maxWidth) {
  if (activeSession?.phone && !activeSession.ended) return capturePhoneFrame(activeSession.phone);
  if (selectedPhone) return { error: `A real iPhone shows its screen only while tapp drives it (a session or a run); ${selectedPhone.phone.name} has neither open.` };
  const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const png = `/tmp/tapp-shot-${stamp}.png`;
  const jpg = `/tmp/tapp-shot-${stamp}.jpg`;
  const r = await runCommand("xcrun", ["simctl", "io", simTarget(), "screenshot", png], { timeoutMs: 30_000 });
  if (!fs.existsSync(png)) return { error: "Screenshot failed (is a simulator booted?)", stderr: r.stderr };
  const probe = await runCommand("sips", ["-g", "pixelWidth", png], { timeoutMs: 10_000 }).catch(() => ({ stdout: "" }));
  const nativeWidth = Number(String(probe.stdout || "").match(/pixelWidth:\s*(\d+)/)?.[1] || 0);
  const targetWidth = nativeWidth > 0 ? Math.min(Number(maxWidth) || 700, nativeWidth) : (Number(maxWidth) || 700);
  await runCommand("sips", ["--resampleWidth", String(targetWidth), "-s", "format", "jpeg", "-s", "formatOptions", "60", png, "--out", jpg], { timeoutMs: 30_000 });
  const file = fs.existsSync(jpg) ? jpg : png;
  const data = fs.readFileSync(file).toString("base64");
  const mimeType = file === jpg ? "image/jpeg" : "image/png";
  const bytes = fs.statSync(file).size;
  for (const p of [png, jpg]) { try { fs.rmSync(p, { force: true }); } catch {} }
  return { data, mimeType, bytes };
}

// ---- Model backend (subscription proxy / BYO key) — mirrors Tapp/Services/ModelBackend.swift.
// Used by AI-generate (tapp_session (action draft_flow)). Resolution: Tapp subscription token → proxy;
// else ANTHROPIC_API_KEY → api.anthropic.com; else null (feature disabled).
// Remote-AI opt-in for IMPLICIT model calls (post-run finding enrichment). A bare
// ANTHROPIC_API_KEY is often ambient in dev shells — its mere presence must never silently
// change data-handling behavior. A subscription token is an explicit tapp choice, and
// explicitly-invoked AI tools (tapp_session (action draft_flow), assert_ai) carry their own consent.
export function remoteAiOptedIn(env = process.env) {
  if ((env.TAPP_SUBSCRIPTION_TOKEN || "").trim()) return true;
  // Signing in with ChatGPT in the Studio is the same explicit choice: the person asked for
  // their plan to power tapp's own calls (ADR-0012 §6).
  if (chatgptPlan(env).status().signedIn) return true;
  return ["1", "true", "yes"].includes(String(env.TAPP_ENABLE_REMOTE_AI || "").trim().toLowerCase());
}

// The person's ChatGPT sign-in lives beside the machine's other agent state, under TAPP_HOME.
export function chatgptPlan(env = process.env) {
  const home = (env.TAPP_HOME || "").trim() || path.join(os.homedir(), ".tapp");
  return new ChatGPTPlan({ root: path.join(home, "agent") });
}

// Robust "is p inside root" — a plain startsWith(root) accepts sibling dirs that share a
// prefix (/repos/tapp vs /repos/tapp-malicious).
export function isInsideDir(root, p) {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

function resolveModelBackend() {
  const token = (process.env.TAPP_SUBSCRIPTION_TOKEN || "").trim();
  if (token) {
    const base = (process.env.TAPP_PROXY_URL || "http://localhost:8787").replace(/\/$/, "");
    const url = base.endsWith("/v1/messages") ? base : base + "/v1/messages";
    return { url, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } };
  }
  // A ChatGPT sign-in made in the Studio outranks a key that happens to be in the shell: the
  // person chose their plan on purpose, and a key bills per use.
  const plan = chatgptPlan();
  if (plan.status().signedIn) return { kind: "chatgpt", plan, url: plan.endpoints.api, headers: {} };
  const key = (process.env.ANTHROPIC_API_KEY || "").trim();
  if (key) {
    return { url: "https://api.anthropic.com/v1/messages", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" } };
  }
  return null;
}

async function callModel(backend, { system, userText, model, maxTokens = 1500 }) {
  if (backend?.kind === "chatgpt") {
    try { return await backend.plan.respond({ system, userText, model: model || process.env.TAPP_CHATGPT_MODEL || "" }); }
    catch (error) { return { error: `ChatGPT plan: ${error.message}` }; }
  }
  const body = JSON.stringify({ model: model || process.env.TAPP_FLOW_MODEL || "claude-sonnet-4-6", max_tokens: maxTokens, system, messages: [{ role: "user", content: userText }] });
  const res = await fetch(backend.url, { method: "POST", headers: backend.headers, body });
  if (!res.ok) return { error: `model HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` };
  const data = await res.json();
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  return { text };
}

// Build a compact grounding map of the app from a harness markers file: the distinct screens with
// their controls (from the OCQA_STATE `summary`) and the observed transitions. The model authors a
// Flow using ONLY what appears here, so it can't invent screens/buttons.
function buildAppGrounding(markersText) {
  const screens = new Map(); // title -> { role, summary }
  const transitions = [];
  let startScreen = null; // the first observed screen = the app's launch/entry point
  for (const line of markersText.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("OCQA_STATE:{")) {
      try {
        const s = JSON.parse(t.slice("OCQA_STATE:".length));
        const title = (s.screen || "").trim();
        if (title && title !== "Unknown") {
          if (!startScreen) startScreen = title;
          if (!screens.has(title)) screens.set(title, { role: s.role || "", summary: s.summary || "" });
        }
      } catch {}
    } else if (t.startsWith("OCQA_TRANSITION_RESOLVED:{")) {
      try {
        const o = JSON.parse(t.slice("OCQA_TRANSITION_RESOLVED:".length));
        if (o.from && o.to) transitions.push({ from: o.from, to: o.to, via: o.action || "" });
      } catch {}
    }
  }
  return { startScreen, screens: Array.from(screens.entries()).map(([title, v]) => ({ title, ...v })), transitions };
}

// Pull the clean, short control labels out of a describeScreen summary
// ("… Fields: Email, Password. Actions: Sign In, Sign Up.") — these are the exact strings the
// selector resolves, unlike the screen's long descriptive text.
function controlsFromSummary(summary) {
  const grab = (label) => {
    const m = new RegExp(`${label}:\\s*([^.]+)\\.`).exec(summary || "");
    return m ? m[1].split(",").map((s) => s.trim()).filter((s) => s && s.length <= 40) : [];
  };
  return { actions: grab("Actions"), fields: grab("Fields") };
}

function renderGroundingForPrompt(g) {
  // Per screen: the exact short control labels the flow may tap/type into.
  const L = [];
  if (g.startScreen) L.push(`ENTRY POINT: the app launches on screen "${g.startScreen}". Your FIRST step acts on that screen.`, "");
  L.push("OBSERVED SCREENS — tap targets MUST be an exact control listed for the screen you are on; screen names (wait_for/assert_screen) MUST be an exact title below:");
  for (const s of g.screens.slice(0, 40)) {
    const { actions, fields } = controlsFromSummary(s.summary);
    const parts = [];
    if (actions.length) parts.push(`tap: ${actions.map((a) => `"${a}"`).join(", ")}`);
    if (fields.length) parts.push(`fields: ${fields.map((f) => `"${f}"`).join(", ")}`);
    L.push(`- screen "${s.title}"${s.role ? ` [${s.role}]` : ""}${parts.length ? " — " + parts.join("; ") : ""}`);
  }
  if (g.transitions.length) {
    L.push("", "KNOWN NAVIGATIONS (tapping the control moved between screens — prefer these for navigation):");
    const seen = new Set();
    for (const tr of g.transitions) {
      const via = tr.via.replace(/^label:|^id:/, "");
      const k = `${tr.from}|${tr.to}|${via}`;
      if (seen.has(k) || via.length > 40) continue; seen.add(k);
      L.push(`- on "${tr.from}", tap "${via}" → "${tr.to}"`);
      if (seen.size >= 40) break;
    }
  }
  return L.join("\n");
}

const FLOW_AUTHOR_SYSTEM =
  "You author DETERMINISTIC end-to-end test Flows for an iOS app that Tapp will replay exactly. " +
  "You are given the app's REAL observed screens with the exact short control labels tappable on each, " +
  "the exact input field names, and the known navigations, plus a goal. Emit the SHORTEST Flow that " +
  "achieves the goal. HARD RULES: (1) a `tap` target must be VERBATIM one of the short control labels " +
  "listed for the screen you are currently on — NEVER a screen's descriptive sentence or a made-up " +
  "label; (2) `wait_for` and `assert_screen` must be a VERBATIM screen title from the list; (3) after " +
  "any tap that navigates, add `wait_for: <destination>`; (4) `type` only into a listed field; use " +
  "`$TEST_EMAIL`/`$TEST_PASSWORD` for credentials. If the goal cannot be reached with the observed " +
  "controls, produce the closest partial flow and stop — do not invent. Respond with ONLY JSON: " +
  '{"name":"<short name>","steps":[ {"tap":"X"}, {"wait_for":"Y"}, {"type":{"field":"F","value":"V"}}, {"assert_screen":"Z"}, {"assert_exists":"W"} ]}. ' +
  "No prose, no code fences.";

/** Parse the model's Flow JSON (tolerant of fences/prose). Returns { name, steps } or null. */
function parseGeneratedFlow(text) {
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  let obj;
  try { obj = JSON.parse(text.slice(s, e + 1)); } catch { return null; }
  if (!Array.isArray(obj.steps) || obj.steps.length === 0) return null;
  return { name: typeof obj.name === "string" ? obj.name : "Generated flow", steps: obj.steps };
}

/** Flag steps that reference screens or tap targets not present in the grounding (hallucination
 *  guard — screen names must be observed titles; tap targets must be observed short controls). */
function ungroundedScreens(steps, grounding) {
  const knownScreens = new Set(grounding.screens.map((s) => s.title.toLowerCase()));
  const knownControls = new Set();
  for (const s of grounding.screens) {
    const { actions, fields } = controlsFromSummary(s.summary);
    for (const a of [...actions, ...fields]) knownControls.add(a.toLowerCase());
  }
  for (const tr of grounding.transitions) knownControls.add(tr.via.replace(/^label:|^id:/, "").toLowerCase());
  const bad = [];
  for (const step of steps) {
    const screen = step.wait_for || step.assert_screen;
    if (typeof screen === "string" && screen && !knownScreens.has(screen.toLowerCase())) bad.push(screen);
    const tapT = step.tap;
    if (typeof tapT === "string" && tapT && knownControls.size && !knownControls.has(tapT.toLowerCase())) bad.push(`tap:${tapT}`);
  }
  return Array.from(new Set(bad));
}

// Build the harness environment shared by run_qa and session_start: test credentials, app launch
// arguments / environment (e.g. UI_TEST_BACKEND, --uitesting / login bypass), and deterministic
// field overrides. quick-capture.sh folds the *_JSON vars into the run config.
export function explorationEnvFromArgs(args) {
  const env = {};
  if (isNonEmptyString(args.testEmail)) env.OCQA_TEST_EMAIL = args.testEmail;
  if (isNonEmptyString(args.testPassword)) env.OCQA_TEST_PASSWORD = args.testPassword;
  if (isNonEmptyString(args.testEmail) || isNonEmptyString(args.testPassword)) env.OCQA_CREDENTIALS_EXPLICIT = "1";
  if (Array.isArray(args.appLaunchArgs)) {
    const a = args.appLaunchArgs.filter((s) => typeof s === "string" && s.length > 0);
    if (a.length) env.OCQA_APP_LAUNCH_ARGS_JSON = JSON.stringify(a);
  }
  if (args.appLaunchEnv && typeof args.appLaunchEnv === "object" && !Array.isArray(args.appLaunchEnv)) {
    const e = Object.fromEntries(Object.entries(args.appLaunchEnv).filter(([k, v]) => typeof k === "string" && typeof v === "string"));
    if (Object.keys(e).length) env.OCQA_APP_LAUNCH_ENV_JSON = JSON.stringify(e);
  }
  // Interactive mid-run input: the harness pauses at input screens (OCQA_AWAIT_INPUT) and
  // polls the response path — only when the host can actually prompt a human.
  if (args.interactive === true && isNonEmptyString(args.interactiveResponsePath)) {
    env.OCQA_INTERACTIVE_INPUT = "1";
    env.OCQA_INPUT_RESPONSE_PATH = args.interactiveResponsePath.trim();
  }
  if (args.inputOverrides && typeof args.inputOverrides === "object" && !Array.isArray(args.inputOverrides)) {
    const entries = Object.entries(args.inputOverrides).filter(
      ([k, v]) => typeof k === "string" && typeof v === "string" && k.trim() && v.length > 0
    );
    if (entries.length) env.OCQA_INPUT_OVERRIDES_JSON = JSON.stringify(Object.fromEntries(entries.map(([k, v]) => [k.trim(), v])));
  }
  if (args.prExplorationTarget && typeof args.prExplorationTarget === "object" && !Array.isArray(args.prExplorationTarget)) {
    env.OCQA_PR_TARGET_JSON = JSON.stringify(args.prExplorationTarget);
  }
  // Local visual clients can reveal their preview at the same foreground/settled boundary used by
  // native recording. Keep this host handshake in the OS temp directory; it is not app evidence or
  // a caller-directed repository write.
  if (isNonEmptyString(args.visualReadyPath)) {
    const readyPath = path.resolve(args.visualReadyPath.trim());
    const tempRoot = path.resolve(os.tmpdir());
    if (readyPath.startsWith(`${tempRoot}${path.sep}`)) env.OCQA_VISUAL_READY_PATH = readyPath;
  }
  // Explicit login replay: a recorded sequence run before exploration, for custom login UIs the
  // heuristic preamble can't parse — the #1 reason a real app stays invisible. Steps are
  // {action: type|tap|wait, target, value?, timeoutMs?}; $TEST_EMAIL/$TEST_PASSWORD substituted
  // harness-side. Accepts step objects, or "action:target[:value]" strings for convenience.
  if (Array.isArray(args.loginSteps)) {
    const steps = args.loginSteps
      .map((s) => {
        if (s && typeof s === "object" && isNonEmptyString(s.action) && isNonEmptyString(s.target)) {
          const step = { action: String(s.action).toLowerCase(), target: String(s.target) };
          if (s.action === "wait" && Number.isInteger(s.timeoutMs)) step.timeoutMs = s.timeoutMs;
          else if (isNonEmptyString(s.value)) step.value = s.value;
          return step;
        }
        if (typeof s === "string") {
          const [action, target, ...rest] = s.split(":");
          if (!action || !target) return null;
          const third = rest.join(":");
          const step = { action: action.trim().toLowerCase(), target: target.trim() };
          if (step.action === "wait" && /^\d+$/.test(third)) step.timeoutMs = parseInt(third, 10);
          else if (third) step.value = third;
          return step;
        }
        return null;
      })
      .filter(Boolean);
    if (steps.length) env.OCQA_LOGIN_STEPS_JSON = JSON.stringify(steps);
  }
  return env;
}

function toolResult(value) {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  };
}

// TM-1502/1504: the Flow step vocabulary, said where an agent writing a Flow actually looks. In the
// realistic benchmark 12 of 18 runs read tapp's installed source to learn which steps exist, and
// three told the site's owner tapp "can't choose a file" — upload existed, nothing said so.
function flowVocabularyText() {
  return FLOW_ACTIONS.map((a) => `- ${a.action}: ${a.target} → passes when ${a.passes}`).join("\n") +
    "\nAny step takes optional: true (a popup that only sometimes appears) and timeoutMs.";
}
const FLOW_STEP_NAMES = FLOW_ACTIONS.map((a) => a.action).join(", ");

function errorResult(message, details = {}) {
  return {
    isError: true,
    content: [{ type: "text", text: `❌ ${message}` }],
    structuredContent: { error: message, ...details },
  };
}

// ---- Modern, scannable tool output -------------------------------------------------------------
// Copilot / Cursor / Claude render the text of a tool result in-chat. Lead every result with a
// one-line ACTION headline + a compact, human-scannable body (severity icons, action words, next
// steps) instead of a raw JSON dump, and attach the full data via `structuredContent` for
// programmatic use. This is what makes Tapp feel like a modern dev harness
// ("Explored 14 screens · 3 issues · ship: caution") rather than a wall of JSON.
const SEV = { critical: "🔴", high: "🟠", medium: "🟡", low: "⚪️" };

/** Result with a human-readable text block first and structured data attached for the agent. */
function richResult(text, structured) {
  const out = { content: [{ type: "text", text: String(text).trimEnd() }] };
  if (structured !== undefined) out.structuredContent = structured;
  return out;
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Format a QA report as a scannable release readout with next-step suggestions. */
export function qaNextSteps(report, surface = "mcp") {
  if (surface === "cli") {
    const next = [];
    if (report?.findings?.length) next.push("inspect the evidence with `npx -y @aarwitz/tapp@latest report latest`");
    next.push("save this run with `--json <report.json>`, then re-run with `--baseline <report.json>` to compare a fix (`tapp ci` gates it)");
    next.push("replay a committed journey with `npx -y @aarwitz/tapp@latest run <file>`");
    return next;
  }
  const next = [];
  // An inconclusive run's only useful next step is the one that unblocks coverage; everything
  // else below assumes there was a real exploration to build on.
  if (report?.inconclusive) {
    const reason = String(report.stopReason || "");
    if (reason.startsWith("login-wall")) next.push("re-run with `testEmail`/`testPassword` (or an `actor` from .tapp/project.json) — the sign-in wall was not exercised");
    else if (reason === "time-budget-exhausted") next.push("re-run with a larger `timeoutSeconds` or a smaller `maxActions` — the time budget ran out, not the app");
    else next.push("check the app launches: `tapp_look` first (add `appLaunchArgs`/`appLaunchEnv` if it needs a test bypass), then re-run");
  }
  if (report?.findings?.length) next.push("open a flagged screen with `tapp_look`");
  next.push("re-run with `baselineFindings` to gate a fix");
  next.push("drive it step-by-step via `tapp_session (action start)`");
  return next;
}

function formatQaReport(report, { regression, inputHint, timedOut, bundleId, aiConfigured, reportHtml, recording, recordingWarning, uiMap, surface = "mcp" } = {}) {
  const c = report.findingCounts || {};
  const badge = observationBadge(report);
  const sevBits = ["critical", "high", "medium", "low"]
    .map((k) => (c[k] ? `${SEV[k]} ${c[k]} ${k}` : null))
    .filter(Boolean)
    .join(", ");
  const L = [];
  // Exploration observes; it does not render a ship verdict. The release decision lives in the gate.
  L.push(`### 🔭 Exploration complete — ${badge} · ${observationSummary(report)}${bundleId ? `\n\`${bundleId}\`` : ""}`);
  L.push("");
  L.push(report.headline);
  if (report.credentialWarning) L.push("", `> ⚠️ ${report.credentialWarning}`);
  L.push("");
  L.push(`**Coverage** — ${report.screensExplored} screens · ${report.actionsPerformed} actions${timedOut ? " · ⏱️ hit time limit" : ""}`);
  if (report.platform === "web") {
    L.push(`**Deterministic basis** — ${report.deterministicFindingCounts?.total || 0} deterministic finding(s); ${report.sampledFindingCounts?.total || 0} sampled probe finding(s) are advisory`);
  }
  if (uiMap) L.push(`**UI Map** — ${uiMap.nodeCount} states · ${uiMap.edgeCount} transitions · ${uiMap.controlCount} semantic controls · ${uiMap.path}`);
  if (reportHtml) L.push(`**Evidence** — 📄 ${reportHtml} (screenshots of every screen + findings, shareable)`);
  if (recording) L.push(`**Recording** — 🎬 ${recording} (full exploration, embedded in the evidence page)`);
  else if (recordingWarning) L.push(`**Recording** — ⚠️ unavailable: ${recordingWarning}; screenshots were still captured`);
  L.push(`**Issues** — ${c.total ? `${c.total}${sevBits ? ` (${sevBits})` : ""}` : "none found ✨"}`);
  if (Array.isArray(report.findings) && report.findings.length) {
    L.push("");
    L.push("**Findings**");
    for (const f of report.findings.slice(0, 12)) {
      L.push(`- ${SEV[f.severity] || "•"} \`${f.severity}\` ${f.title}${f.screen ? ` — on *${f.screen}*` : ""}${f.url ? ` — ${f.url}` : ""}`);
      if (f.aiAnalysis) L.push(`  - why: ${String(f.aiAnalysis).slice(0, 200)}`);
      if (f.suggestedFix) L.push(`  - fix: ${String(f.suggestedFix).slice(0, 200)}`);
    }
    if (report.findings.length > 12) L.push(`- …and ${report.findings.length - 12} more`);
    // The "why?" itch is the AI-value moment — say it exactly here, only when it's real
    // (a key genuinely unlocks root causes + fixes), and never on a clean run.
    if (!aiConfigured) {
      L.push("");
      L.push("> 💡 Want a root cause + suggested fix for each finding? Set `ANTHROPIC_API_KEY` + `TAPP_ENABLE_REMOTE_AI=1` and re-run — analysis appears inline (sends finding metadata to the model provider; see SECURITY.md).");
    }
  }
  if (regression && regression.counts) {
    // Exploration reports the comparison (new/persisting/resolved) only — never a gate pass/fail.
    // The merge decision is the gate's job (tapp ci), not exploration's (ADR-0005).
    L.push("");
    L.push(
      `**Since last run** — +${regression.counts.new} new · ${regression.counts.persisting} persisting · ${regression.counts.resolved} resolved (comparison only — run \`npx -y @aarwitz/tapp@latest ci\` to gate)`
    );
  }
  if (inputHint) {
    L.push("");
    L.push(`> ℹ️ ${inputHint}`);
  }
  // The observation's scope: enumerate exactly what ran and what remains unchecked.
  if (Array.isArray(report.checkedFor) && report.checkedFor.length) {
    L.push("");
    L.push(`> ✅ Checked: ${report.checkedFor.join(" · ")}`);
    if (Array.isArray(report.notChecked) && report.notChecked.length) {
      L.push(`> ⬜ Not checked this run: ${report.notChecked.join(" · ")}`);
      if (Array.isArray(report.conditionsNotReached) && report.conditionsNotReached.length) {
        L.push(`> ◻️ Conditions never reached: ${report.conditionsNotReached.join(" · ")}`);
      }
    }
  }
  const next = qaNextSteps(report, surface);
  L.push("");
  L.push(`**Next** — ${next.join(" · ")}`);
  // The gate hook belongs at the moment the user thinks "I want these checks on every PR".
  if ((report.findings && report.findings.length) || regression) {
    L.push("");
    L.push("> 🚦 Teams: run these checks plus reviewed release contracts as a merge gate on every PR — https://github.com/aarwitz/tapp#ci-gate");
  }
  return L.join("\n");
}

async function writeRunUiMap({ markersPath, platform, target, runId, outDir }) {
  try {
    const { buildUiMapFromMarkers, writeUiMap } = await import("./ui-map.js");
    const map = buildUiMapFromMarkers({ markersPath, platform, target, runId });
    const mapPath = writeUiMap(path.join(outDir, "ui-map.json"), map);
    return {
      schemaVersion: map.schemaVersion,
      path: mapPath,
      relativePath: path.relative(repoRoot, mapPath),
      nodeCount: map.nodes.length,
      edgeCount: map.edges.length,
      controlCount: map.nodes.reduce((total, node) => total + node.controls.length, 0),
    };
  } catch (error) {
    return { error: error.message || String(error) };
  }
}

/** One-line "3 buttons · 2 fields · 8 text" breakdown of an accessibility element list. */
function elementBreakdown(elements) {
  const kindOf = (e) => `${e?.role || ""} ${e?.type || ""}`.toLowerCase();
  const has = (k, ...pats) => pats.some((p) => k.includes(p));
  let buttons = 0, links = 0, fields = 0, texts = 0, cells = 0, other = 0;
  for (const e of elements || []) {
    const k = kindOf(e);
    if (has(k, "link", "rawvalue: 39") || k.trim() === "a") links++;
    else if (has(k, "button", "rawvalue: 9", "tab", "menuitem", "switch", "checkbox", "radio", "option")) buttons++;
    else if (has(k, "textfield", "securetextfield", "edittext", "input", "textarea", "select", "combobox", "searchfield", "rawvalue: 45", "rawvalue: 49", "rawvalue: 50")) fields++;
    else if (has(k, "statictext", "rawvalue: 48", "text")) texts++;
    else if (has(k, "cell", "rawvalue: 75", "td", "th")) cells++;
    else other++;
  }
  return [
    buttons && `${buttons} button${buttons > 1 ? "s" : ""}`,
    links && `${links} link${links > 1 ? "s" : ""}`,
    fields && `${fields} field${fields > 1 ? "s" : ""}`,
    cells && `${cells} cell${cells > 1 ? "s" : ""}`,
    texts && `${texts} text`,
  ].filter(Boolean).join(" · ") || `${(elements || []).length} elements`;
}

/** Scannable "Read screen X — N elements (...)" readout, plus the tappable/typeable controls. */
export function formatScreen(screenTitle, elements, { full = false } = {}) {
  const els = elements || [];
  const isInteractive = (e) => {
    const k = `${e?.role || ""} ${e?.type || ""}`.toLowerCase();
    return Boolean(
      e?.hittable || e?.clickable ||
      /button|link|textfield|searchfield|securetext|edittext|input|textarea|select|combobox|checkbox|switch|tab|menuitem|option|radio|cell|rawvalue: (9|39|45|49|50|75)/.test(k) ||
      k.trim() === "a"
    );
  };
  const interactable = els.filter(isInteractive);
  const allLabels = interactable
    .map((e) => {
      const base = String(e.label || e.identifier || e.id || "").trim();
      if (!base || base.length > 60) return "";
      const bits = [];
      if (e.value && e.value !== base) bits.push(`="${String(e.value).slice(0, 30)}"`);
      if (e.checked === true) bits.push("(checked)");
      if (e.enabled === false || e.isEnabled === false || e.disabled === true) bits.push("(disabled)");
      return bits.length ? `${base} ${bits.join(" ")}` : base;
    })
    .filter(Boolean);
  const labels = full ? allLabels : allLabels.slice(0, 24);
  const L = [`🌳 Read screen **${screenTitle || "Unknown"}** — ${els.length} elements (${elementBreakdown(els)})`];
  if (labels.length) L.push("", "**Controls:** " + labels.map((l) => `\`${l}\``).join(" · ")
    + (allLabels.length > labels.length ? ` · … and ${allLabels.length - labels.length} more` : ""));
  return L.join("\n");
}

// ---- Shared QA engine (one implementation, two consumers: the MCP tools below and the
// `tapp` CLI verbs in bin/tapp.js — same pattern as report.js. Keep orchestration HERE so
// the surfaces can't drift.)

export async function runQaWeb({ url, maxActions, timeout, testEmail, testPassword, baselineFindings, seedRoutes = [], seedTargets = [], watch = false, surface = "mcp", onProgress = () => {}, device = "", viewport = "", interactive = false, inputResponsePath = "", inputWaitSec = 120, actor = "", actorRoot = "" }) {
  const { storagePreflight } = await import("./environment-preflight.js");
  const storage = storagePreflight(capturesDir);
  if (!storage.ok) return { error: storage.message, details: { environment: "storage", storage } };
  const actions = Math.max(1, Math.min(1000, asInteger(maxActions, 60)));
  const timeoutSec = Math.max(30, Math.min(3600, asInteger(timeout, 600)));
  const id = "web-" + new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14).replace(/^(\d{8})/, "$1-");
  const outDir = path.join(capturesDir, id);
  const provenance = writeCaptureProvenance(outDir, { kind: "explore", platform: "web", target: url.trim(), projectDir: workspaceRoot });
  // A named actor is an identity tapp remembers for this application: credentials it was told
  // once, and the signed-in session it built with them. With one, the run starts inside the
  // application; without one, and with a person to ask, it asks at the door.
  let store = null;
  let storageStatePath = "";
  let actorName = isNonEmptyString(actor) ? actor.trim() : "";
  let storedEmail = "";
  let storedPassword = "";
  if (actorName || interactive) {
    const { ActorStore } = await import("./actor-store.js");
    // A hosted Studio keeps each account's test accounts apart by giving the run its own root.
    store = new ActorStore(isNonEmptyString(actorRoot) ? { root: actorRoot.trim() } : {});
    actorName = actorName || "default";
    const record = store.read(url.trim(), actorName);
    storageStatePath = store.sessionFile(url.trim(), actorName) || "";
    storedEmail = record?.credentials?.email || "";
    storedPassword = record?.credentials?.password || "";
  }
  let webResult;
  try {
    const { exploreWeb } = await import("./web-explorer.js");
    webResult = await exploreWeb({
      url: url.trim(),
      maxActions: actions,
      timeoutSec,
      outDir,
      testEmail: isNonEmptyString(testEmail) ? testEmail.trim() : storedEmail,
      testPassword: isNonEmptyString(testPassword) ? testPassword.trim() : storedPassword,
      interactive: interactive === true,
      inputResponsePath: isNonEmptyString(inputResponsePath) ? inputResponsePath.trim() : "",
      inputWaitSec: Math.max(10, Math.min(900, asInteger(inputWaitSec, 120))),
      storageStatePath,
      onSessionSaved: store ? (session) => { store.write(url.trim(), actorName, { session }); } : null,
      seedRoutes,
      seedTargets,
      watch: watch === true,
      onProgress,
      device: isNonEmptyString(device) ? device.trim() : "",
      viewport: isNonEmptyString(viewport) ? viewport.trim() : "",
    });
  } catch (err) {
    return { error: String(err.message || err) };
  }
  const report = buildQaReport(webResult.markersPath, { platform: "web", target: url.trim() });
  if (!report) return { error: "Web exploration produced no markers", details: { capture: { id, path: outDir } } };
  const backend = remoteAiOptedIn() ? resolveModelBackend() : null;
  if (backend && report.findings.length) {
    const { enrichFindings } = await import("./enrich.js");
    await enrichFindings(report.findings, { backend, callModel, screens: report.screens, appLabel: url.trim() });
  }
  const regression = computeRegression(report.findings, baselineFindings);
  const uiMap = await writeRunUiMap({ markersPath: webResult.markersPath, platform: "web", target: url.trim(), runId: id, outDir });
  let reportHtml = null;
  try {
    const { writeHtmlReport } = await import("./html-report.js");
    reportHtml = writeHtmlReport(outDir, { report, label: url.trim() });
  } catch { /* evidence page is best-effort */ }
  const structured = { ...report, regression, platform: "web", uiMap, reportHtml, exploration: { seedRoutes: webResult.seedRoutes || [], targets: webResult.seedTargets || [] }, capture: { id, path: outDir, relativePath: path.relative(repoRoot, outDir), provenance } };
  const text = formatQaReport(report, { regression, bundleId: url.trim(), aiConfigured: !!backend, reportHtml, uiMap: uiMap.error ? null : uiMap, surface });
  return { structured, text };
}

export async function runQaAndroid({ appId, apkPath, serial, maxActions, timeout, testEmail, testPassword, baselineFindings, clearData = true, seedTargets = [], surface = "mcp", onProgress = () => {} }) {
  const { storagePreflight } = await import("./environment-preflight.js");
  const storage = storagePreflight(capturesDir);
  if (!storage.ok) return { error: storage.message, details: { environment: "storage", storage } };
  const actions = Math.max(1, Math.min(1000, asInteger(maxActions, 60)));
  const timeoutSec = Math.max(30, Math.min(3600, asInteger(timeout, 600)));
  const id = "android-" + new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14).replace(/^(\d{8})/, "$1-");
  const outDir = path.join(capturesDir, id);
  const provenance = writeCaptureProvenance(outDir, { kind: "explore", platform: "android", target: appId.trim(), projectDir: workspaceRoot });
  let androidResult;
  try {
    const { exploreAndroid } = await import("./android-explorer.js");
    androidResult = await exploreAndroid({
      appId: appId.trim(),
      apkPath: isNonEmptyString(apkPath) ? path.resolve(apkPath) : undefined,
      serial: isNonEmptyString(serial) ? serial.trim() : undefined,
      maxActions: actions,
      timeoutSec,
      outDir,
      testEmail: isNonEmptyString(testEmail) ? testEmail.trim() : "",
      testPassword: isNonEmptyString(testPassword) ? testPassword : "",
      clearData,
      seedTargets,
      onProgress,
    });
  } catch (error) {
    return { error: error.message || String(error), details: { capture: { id, path: outDir } } };
  }
  const report = buildQaReport(androidResult.markersPath, { platform: "android", target: appId.trim() });
  if (!report) return { error: "Android exploration produced no markers", details: { capture: { id, path: outDir } } };
  const backend = remoteAiOptedIn() ? resolveModelBackend() : null;
  if (backend && report.findings.length) {
    const { enrichFindings } = await import("./enrich.js");
    await enrichFindings(report.findings, { backend, callModel, screens: report.screens, appLabel: appId.trim() });
  }
  const regression = computeRegression(report.findings, baselineFindings);
  const uiMap = await writeRunUiMap({ markersPath: androidResult.markersPath, platform: "android", target: appId.trim(), runId: id, outDir });
  let reportHtml = null;
  try {
    const { writeHtmlReport } = await import("./html-report.js");
    reportHtml = writeHtmlReport(outDir, { report, label: appId.trim() });
  } catch {}
  const structured = { ...report, regression, platform: "android", uiMap, reportHtml, exploration: { targets: androidResult.seedTargets || [] }, capture: { id, path: outDir, relativePath: path.relative(repoRoot, outDir), provenance } };
  const text = formatQaReport(report, { regression, bundleId: appId.trim(), aiConfigured: !!backend, reportHtml, uiMap: uiMap.error ? null : uiMap, surface });
  return { structured, text };
}

/**
 * Explore a macOS desktop application. The shape mirrors runQaAndroid exactly, because the
 * marker contract is the same and everything downstream — report.js, the UI Map, the HTML
 * report, journeys, the gate — is platform-agnostic by design.
 */
export async function runQaMacos({ appPath, maxActions, timeout, testEmail, testPassword, baselineFindings, surface = "mcp", onProgress = () => {} }) {
  if (process.platform !== "darwin") {
    return { error: "macOS applications can only be driven on macOS. Use a Mac, or have tapp run it for you." };
  }
  const { storagePreflight } = await import("./environment-preflight.js");
  const storage = storagePreflight(capturesDir);
  if (!storage.ok) return { error: storage.message, details: { environment: "storage", storage } };
  const resolved = path.resolve(String(appPath || "").trim());
  if (!fs.existsSync(resolved)) return { error: `No application at ${resolved}` };
  const label = path.basename(resolved, ".app");
  const actions = Math.max(1, Math.min(1000, asInteger(maxActions, 40)));
  const timeoutSec = Math.max(30, Math.min(3600, asInteger(timeout, 600)));
  const id = "macos-" + new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14).replace(/^(\d{8})/, "$1-");
  const outDir = path.join(capturesDir, id);
  const provenance = writeCaptureProvenance(outDir, { kind: "explore", platform: "macos", target: resolved, projectDir: workspaceRoot });
  let macResult;
  try {
    const { exploreMacos } = await import("./macos-explorer.js");
    macResult = await exploreMacos({
      appPath: resolved,
      maxActions: actions,
      timeoutSec,
      outDir,
      testEmail: isNonEmptyString(testEmail) ? testEmail.trim() : "",
      testPassword: isNonEmptyString(testPassword) ? testPassword : "",
      onProgress,
    });
  } catch (error) {
    return { error: error.message || String(error), details: { capture: { id, path: outDir } } };
  }
  const report = buildQaReport(macResult.markersPath, { platform: "macos", target: resolved });
  if (!report) return { error: "macOS exploration produced no markers", details: { capture: { id, path: outDir } } };
  const backend = remoteAiOptedIn() ? resolveModelBackend() : null;
  if (backend && report.findings.length) {
    const { enrichFindings } = await import("./enrich.js");
    await enrichFindings(report.findings, { backend, callModel, screens: report.screens, appLabel: label });
  }
  const regression = computeRegression(report.findings, baselineFindings);
  const uiMap = await writeRunUiMap({ markersPath: macResult.markersPath, platform: "macos", target: resolved, runId: id, outDir });
  let reportHtml = null;
  try {
    const { writeHtmlReport } = await import("./html-report.js");
    reportHtml = writeHtmlReport(outDir, { report, label });
  } catch {}
  const structured = { ...report, regression, platform: "macos", uiMap, reportHtml, capture: { id, path: outDir, relativePath: path.relative(repoRoot, outDir), provenance } };
  const text = formatQaReport(report, { regression, bundleId: label, aiConfigured: !!backend, reportHtml, uiMap: uiMap.error ? null : uiMap, surface });
  return { structured, text };
}

export async function runQaIos({ bundleId, maxActions, timeout, args = {}, device = "", surface = "mcp", onProgress = () => {}, onStatus = () => {} }) {
  const { storagePreflight } = await import("./environment-preflight.js");
  const storage = storagePreflight(capturesDir);
  if (!storage.ok) return { error: storage.message, details: { environment: "storage", storage } };
  const captureScript = path.join(scriptsDir, "quick-capture.sh");
  if (!fs.existsSync(captureScript)) return { error: "Capture script not found", details: { captureScript } };

  // run_qa runs for minutes anyway — auto-boot rather than bounce the user.
  const sim = await ensureBootedSim({ autoBoot: true, device, onStatus });
  if (sim.error) return { error: sim.error, ...(sim.details ? { details: sim.details } : {}) };
  if (!(await appInstalledOnBootedSim(bundleId))) return { error: notInstalledError(bundleId, sim.booted) };

  const actions = Math.max(1, Math.min(1000, asInteger(maxActions, 60)));
  const timeoutSec = Math.max(30, Math.min(3600, asInteger(timeout, 600)));
  const env = explorationEnvFromArgs(args);

  const { created, timedOut, captureStderr } = await runExploreStreaming(bundleId, actions, timeoutSec, env, onProgress);
  if (!created) return { error: "Exploration produced no capture run", details: { timedOut } };
  const provenance = writeCaptureProvenance(created.path, { kind: "explore", platform: "ios", target: bundleId, projectDir: workspaceRoot });

  const report = buildQaReport(path.join(created.path, "ocqa-markers.txt"), { platform: "ios", target: bundleId });
  if (!report) {
    let advice = "";
    if (selectedPhone) {
      let output = captureStderr;
      try { output += fs.readFileSync(path.join(created.path, "harness-output.txt"), "utf8"); } catch { /* stderr alone */ }
      advice = (await import("./ios-device.js")).phoneFailureAdvice(output, selectedPhone.phone);
    }
    return {
      error: `No markers parsed from exploration (the app may not have launched)${advice ? `. ${advice}` : ""}`,
      details: { capture: { id: created.id, relativePath: created.relativePath } },
    };
  }
  // If the app showed input fields and the caller didn't supply values, tell the agent to ask the
  // user — Tapp fills with safe defaults autonomously and does NOT pause to prompt (that's the
  // standalone app's behavior; here the agent does the asking).
  const gaveValues = isNonEmptyString(args.testEmail) || isNonEmptyString(args.testPassword) || (args.inputOverrides && Object.keys(args.inputOverrides).length > 0);
  let inputHint;
  if (report.inputFieldsEncountered.length > 0 && !gaveValues) {
    const screensList = report.inputFieldsEncountered.map((s) => s.screen).slice(0, 5).join(", ");
    inputHint =
      `This app showed input fields${report.loginEncountered ? " including a login" : ""} on: ${screensList}. ` +
      `I explored autonomously and filled them with safe placeholder values — I did NOT pause to ask. ` +
      `If you want me to test with real values, tell me what to enter for these fields (or say "use defaults" / "skip"), ` +
      `and I'll re-run with testEmail/testPassword or inputOverrides — or I can drive it step-by-step in an interactive session so you can supply values as we go.`;
  }
  // Post-run AI enrichment (additive, never changes the verdict) — requires explicit
  // remote-AI opt-in; an ambient API key alone is not consent.
  const backend = remoteAiOptedIn() ? resolveModelBackend() : null;
  if (backend && report.findings.length) {
    const { enrichFindings } = await import("./enrich.js");
    await enrichFindings(report.findings, { backend, callModel, screens: report.screens, appLabel: bundleId });
  }
  // Cross-run regression vs. a caller-supplied baseline (the CI gate).
  const regression = computeRegression(report.findings, args.baselineFindings);
  const uiMap = await writeRunUiMap({ markersPath: path.join(created.path, "ocqa-markers.txt"), platform: "ios", target: bundleId, runId: created.id, outDir: created.path });
  const recording =
    ["exploration.webm", "exploration.mov"].map((f) => path.join(created.path, f)).find((p) => fs.existsSync(p)) || null;
  const recordingWarning = recording ? null : recordingUnavailableReason(captureStderr);
  let reportHtml = null;
  try {
    const { writeHtmlReport } = await import("./html-report.js");
    reportHtml = writeHtmlReport(created.path, { report, label: bundleId, recordingWarning });
  } catch { /* evidence page is best-effort */ }
  const structured = {
    ...report,
    regression,
    uiMap,
    inputHint,
    reportHtml,
    recording,
    recordingWarning,
    capture: { id: created.id, path: created.path, relativePath: created.relativePath, provenance },
    timedOut,
    autoBooted: sim.autoBooted || false,
  };
  const text = formatQaReport(report, { regression, inputHint, timedOut, bundleId, aiConfigured: !!backend, reportHtml, recording, recordingWarning, uiMap: uiMap.error ? null : uiMap, surface });
  return { structured, text };
}

/**
 * First-run import bridge: exercise one real target through the ordinary QA
 * engine, then merge that run's capture-local UI Map into the repository map.
 * This is shared by CLI and MCP so `tapp init --explore` is not a second
 * crawler. It never invokes AI implicitly and never interprets a shallow-map
 * absence as a regression.
 */
export async function runInitExploration({
  projectDir,
  platform,
  outDir = ".tapp",
  url = "",
  target = "",
  bundleId = "",
  appId = "",
  apkPath,
  serial,
  scheme,
  configuration,
  maxActions,
  timeout,
  testEmail,
  testPassword,
  watch = false,
  onProgress = () => {},
  onStatus = () => {},
} = {}) {
  let root;
  try { root = fs.realpathSync(path.resolve(projectDir || process.cwd())); }
  catch { return { error: `Repository directory not found: ${projectDir || process.cwd()}` }; }
  const selected = String(platform || (url ? "web" : appId || apkPath ? "android" : "ios")).toLowerCase();
  if (!["ios", "android", "web"].includes(selected)) return { error: "platform must be ios|android|web" };
  const mapPath = path.resolve(root, projectArtifactDirectory(root, outDir), "ui-map.json");
  if (!isInsideDir(root, mapPath)) return { error: "UI Map output must remain inside the repository" };

  let resolvedTarget = "";
  let targetResolution = null;
  let qa;
  let managedRuntime = null;
  if (watch && selected !== "web") return { error: "Watch mode is currently available for web exploration only." };
  if (selected === "web") {
    if (/^https?:\/\//i.test(String(url))) {
      resolvedTarget = String(url).trim();
      qa = await runQaWeb({ url: resolvedTarget, maxActions, timeout, testEmail, testPassword, watch, onProgress });
    } else {
      const started = await startManagedWebTarget({ root, requestedTarget: target, timeout, onStatus });
      if (started.error) return started;
      managedRuntime = started;
      resolvedTarget = started.url;
      try {
        qa = await runQaWeb({ url: resolvedTarget, maxActions, timeout, testEmail, testPassword, watch, onProgress });
      } finally {
        await stopManagedWebTarget(started);
      }
    }
  } else if (selected === "android") {
    if (!String(appId || "").trim()) return { error: "Android init exploration requires --app-id" };
    resolvedTarget = String(appId).trim();
    qa = await runQaAndroid({ appId: resolvedTarget, apkPath, serial, maxActions, timeout, testEmail, testPassword, onProgress });
  } else {
    resolvedTarget = String(bundleId || "").trim();
    if (!resolvedTarget) {
      const resolved = await resolveAppTarget(String(target || root), { cwd: root, onStatus, scheme, configuration });
      if (resolved.error) return resolved;
      resolvedTarget = resolved.bundleId;
      targetResolution = resolved.targetResolution || null;
      if (resolved.via) onStatus(`Target ${resolvedTarget} — ${resolved.via}`);
    }
    qa = await runQaIos({
      bundleId: resolvedTarget,
      maxActions,
      timeout,
      args: { testEmail, testPassword },
      onProgress,
    });
  }
  if (qa?.error) return qa;
  const observedPath = qa?.structured?.uiMap?.path;
  if (!observedPath || !fs.existsSync(observedPath)) {
    return { error: "Exploration completed without a readable UI Map", details: { capture: qa?.structured?.capture } };
  }

  try {
    const { diffUiMaps, mergeUiMaps, validateUiMap, writeUiMap } = await import("./ui-map.js");
    const observed = JSON.parse(fs.readFileSync(observedPath, "utf8"));
    const observedErrors = validateUiMap(observed);
    if (observedErrors.length) return { error: `Exploration UI Map is invalid: ${observedErrors.join("; ")}` };
    let previous = null;
    if (fs.existsSync(mapPath)) {
      previous = JSON.parse(fs.readFileSync(mapPath, "utf8"));
      const previousErrors = validateUiMap(previous);
      if (previousErrors.length) return { error: `Existing repository UI Map is invalid: ${previousErrors.join("; ")}` };
    }
    const merged = previous ? mergeUiMaps(previous, observed) : observed;
    merged.provenance ||= {};
    merged.provenance.lastRun = {
      id: qa.structured.capture?.id || observed.provenance?.runIds?.at(-1) || "",
      platform: selected,
      inconclusive: qa.structured.inconclusive === true,
      findingCount: qa.structured.findingCounts?.total ?? 0,
      statesExplored: Number(qa.structured.screensExplored || merged.nodes.length),
      actionsPerformed: Number(qa.structured.actionsPerformed || 0),
      observedAt: observed.provenance?.lastObservedAt || new Date().toISOString(),
    };
    writeUiMap(mapPath, merged);
    return {
      platform: selected,
      target: resolvedTarget,
      ...(targetResolution ? {
        targetValidation: {
          platform: selected,
          target: resolvedTarget,
          resolution: targetResolution,
          evidence: {
            captureId: qa.structured.capture?.id || "",
            inconclusive: qa.structured.inconclusive === true,
            findingCount: qa.structured.findingCounts?.total ?? 0,
            observedAt: observed.provenance?.lastObservedAt || new Date().toISOString(),
          },
        },
      } : {}),
      uiMapPath: mapPath,
      uiMap: {
        schemaVersion: merged.schemaVersion,
        nodeCount: merged.nodes.length,
        edgeCount: merged.edges.length,
        controlCount: merged.nodes.reduce((total, node) => total + node.controls.length, 0),
      },
      mapDiff: previous ? diffUiMaps(previous, observed, { comparableFullSweep: false }) : null,
      inconclusive: qa.structured.inconclusive === true,
      headline: qa.structured.headline || "",
      screensExplored: qa.structured.screensExplored ?? 0,
      actionsPerformed: qa.structured.actionsPerformed ?? 0,
      findingCounts: qa.structured.findingCounts || null,
      findings: qa.structured.findings || [],
      capture: qa.structured.capture,
      reportHtml: qa.structured.reportHtml || null,
      managedRuntime: !!managedRuntime,
      ...(managedRuntime ? { runtime: { logPath: managedRuntime.logPath, install: managedRuntime.install, build: managedRuntime.build, start: managedRuntime.start } } : {}),
      qa: qa.structured,
    };
  } catch (error) {
    return { error: `Could not ground repository UI Map: ${error.message || String(error)}` };
  }
}

/**
 * Source-preparing bare explore (ADR-0005 §5): a `tapp explore` with no explicit target in a
 * repository with an application model. Selects the model's default target and prepares it from
 * source before exploring — managed web is built/started/waited-for and always stopped again,
 * iOS is built + installed on the simulator, Android is built to an APK + installed — then runs
 * the ordinary exploration engine. Returns the same `{ text, structured, error }` shape as the
 * direct runQa* entrypoints, so the CLI/MCP surfaces print it unchanged. This is an OBSERVATION:
 * no verdict, no UI-map write (that is `runInitExploration`'s job); the gate still judges.
 */
export async function runExploreTarget({
  projectDir,
  platform = "",
  target = "",
  maxActions,
  timeout,
  testEmail,
  testPassword,
  appLaunchArgs,
  appLaunchEnv,
  baselineFindings,
  watch = false,
  surface = "cli",
  onProgress = () => {},
  onStatus = () => {},
  device = "",
} = {}) {
  let root;
  try { root = fs.realpathSync(path.resolve(projectDir || process.cwd())); }
  catch { return { error: `Repository directory not found: ${projectDir || process.cwd()}` }; }

  const modelPath = existingProjectArtifactPath(root, "application-model.json");
  if (!fs.existsSync(modelPath)) {
    return { error: "No application model found — call `tapp_init` or run `npx -y @aarwitz/tapp@latest init` first, or pass an explicit target (a bundle id, a path/to/App.app, a repo dir, --app-id/--apk, or an http(s) URL)." };
  }
  let model;
  try { model = JSON.parse(fs.readFileSync(modelPath, "utf8")); }
  catch (error) { return { error: `Application model is unreadable: ${error.message || String(error)}` }; }

  const { selectApplicationTarget } = await import("./ci-setup.js");
  let selected;
  try { selected = selectApplicationTarget(model, { platform, target, useDefault: true }); }
  catch (error) { return { error: error.message || String(error) }; }
  const selectedPlatform = selected.platform;

  if (watch && selectedPlatform !== "web") return { error: "Watch mode is currently available for web exploration only." };

  if (selectedPlatform !== "ios" && ((Array.isArray(appLaunchArgs) && appLaunchArgs.length) || (appLaunchEnv && Object.keys(appLaunchEnv).length))) {
    return { error: "appLaunchArgs/appLaunchEnv apply only to iOS targets." };
  }

  if (selectedPlatform === "web") {
    const ownedUrl = String(selected.runtime?.ownedUrl || "").trim();
    if (/^https?:\/\//i.test(ownedUrl)) {
      onStatus(`Exploring the owned URL from the application model: ${ownedUrl}`);
      return runQaWeb({ url: ownedUrl, maxActions, timeout, testEmail, testPassword, baselineFindings, watch, surface, onProgress });
    }
    // Tapp-managed: build/start the repo's web target, wait for readiness, and ALWAYS stop it.
    onStatus(`Preparing the managed web runtime for ${selected.name}…`);
    const started = await startManagedWebTarget({ root, requestedTarget: selected.sourcePath || selected.name || "", timeout, onStatus });
    if (started.error) return started;
    try {
      return await runQaWeb({ url: started.url, maxActions, timeout, testEmail, testPassword, baselineFindings, watch, surface, onProgress });
    } finally {
      await stopManagedWebTarget(started);
      onStatus("Stopped the managed web runtime.");
    }
  }

  if (selectedPlatform === "android") {
    const appId = String(selected.runtime?.applicationId || "").trim();
    if (!appId) return { error: `The Android target '${selected.name}' has no confirmed application id — confirm it and call \`tapp_init\` or rerun \`npx -y @aarwitz/tapp@latest init\`, or pass --app-id.` };
    const task = selected.build?.task || "assembleDebug";
    onStatus(`Building the Android APK (${task})…`);
    const built = await buildAndroidApp({
      projectDir: root,
      gradleProjectDir: path.resolve(root, selected.build?.projectDir || "."),
      moduleDir: path.resolve(root, selected.sourcePath || "."),
      task,
    });
    if (built.error) return built;
    onStatus(`Installing and exploring ${appId}…`);
    return runQaAndroid({ appId, apkPath: built.apkPath, maxActions, timeout, testEmail, testPassword, baselineFindings, surface, onProgress });
  }

  // iOS
  if (process.platform !== "darwin") return { error: "iOS exploration requires macOS with Xcode." };
  const scheme = selected.build?.scheme || selected.build?.proposedScheme || "";
  const configuration = selected.build?.configuration || "Debug";
  onStatus(`Building and installing the iOS app${scheme ? ` (scheme ${scheme})` : ""}…`);
  const resolved = await resolveAppTarget(root, { cwd: root, onStatus, scheme, configuration, device });
  if (resolved.error) return resolved;
  if (resolved.via) onStatus(`Target ${resolved.bundleId} — ${resolved.via}`);
  return runQaIos({ bundleId: resolved.bundleId, maxActions, timeout, args: { testEmail, testPassword, baselineFindings, appLaunchArgs, appLaunchEnv }, device, surface, onProgress, onStatus });
}

function openLocalPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function localPortAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

export function managedWebDefaultPort(dependencies = {}) {
  if (dependencies.vite) return 5173;
  if (dependencies.next) return 3000;
  if (dependencies["react-scripts"]) return 3000;
  return 0;
}

function managedInstallSpec(command) {
  const known = {
    "npm ci": ["npm", ["ci"]],
    "corepack pnpm install --frozen-lockfile": ["corepack", ["pnpm", "install", "--frozen-lockfile"]],
    "corepack yarn install --immutable": ["corepack", ["yarn", "install", "--immutable"]],
    "bun install --frozen-lockfile": ["bun", ["install", "--frozen-lockfile"]],
  };
  return known[command] || null;
}

function declaredPortFromStartScript(script) {
  const source = String(script || "");
  const matches = [
    /(?:^|[\s;&|])PORT\s*=\s*([0-9]{1,5})(?=\s|$)/i,
    /(?:--port|-p)(?:\s+|=)([0-9]{1,5})(?=\s|$)/i,
    /(?:^|\s)(?:python3?|python)\s+-m\s+http\.server\s+([0-9]{1,5})(?=\s|$)/i,
  ];
  for (const pattern of matches) {
    const value = Number(pattern.exec(source)?.[1] || 0);
    if (Number.isInteger(value) && value > 0 && value <= 65535) return value;
  }
  return 0;
}

async function runManagedBuildStep(label, command, args, cwd, timeoutMs, onStatus) {
  onStatus(`${label}: ${command} ${args.join(" ")}`);
  const result = await runCommand(command, args, { cwd, timeoutMs });
  if (result.code !== 0) return { error: `${label} failed`, details: { command, args, cwd, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut } };
  return { label, command, args, cwd };
}

async function waitForOwnedUrl(url, child, timeoutMs, logPath) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return { error: `Managed web runtime exited before becoming ready`, details: { exitCode: child.exitCode, logPath } };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1000);
    try {
      const response = await fetch(url, { redirect: "manual", signal: controller.signal });
      if (response.status < 500) return { ready: true };
      lastError = `HTTP ${response.status}`;
    } catch (error) { lastError = error.message || String(error); }
    finally { clearTimeout(timer); }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return { error: `Managed web runtime did not become ready within ${Math.round(timeoutMs / 1000)}s`, details: { url, logPath, lastError } };
}

export async function startManagedWebTarget({ root, requestedTarget = "", timeout, onStatus = () => {} } = {}) {
  const { inspectApplicationRepository } = await import("./application-model.js");
  const inspected = await inspectApplicationRepository({ projectDir: root, platform: "web" });
  let targets = inspected.model.targets.filter((item) => item.platform === "web");
  const requested = String(requestedTarget || "").trim();
  let requestedPath = "";
  if (requested) {
    try { requestedPath = fs.realpathSync(path.resolve(root, requested)); }
    catch { requestedPath = path.resolve(root, requested); }
  }
  if (requested && requestedPath !== root) {
    targets = targets.filter((item) => item.name === requested || item.id === requested || path.resolve(root, item.sourcePath) === requestedPath);
  }
  if (targets.length !== 1) return { error: targets.length ? "Multiple browser targets were detected; select one with --target <name-or-path>" : "No runnable browser target was detected", details: { targets: inspected.model.targets.map((item) => ({ id: item.id, name: item.name, sourcePath: item.sourcePath })) } };
  const target = targets[0];
  if (target.build.dependencyStatus === "missing-lockfile") return { error: `${target.name} cannot be built reproducibly because its dependency lockfile is missing`, details: { remediation: "Commit the lockfile or provide an already-running owned --url." } };
  const projectDir = path.resolve(root, target.build.projectDir || target.sourcePath || ".");
  const budgetMs = Math.max(30, Math.min(3600, Number(timeout) || 600)) * 1000;
  let install = null;
  if (target.build.install) {
    const spec = managedInstallSpec(target.build.install);
    if (!spec) return { error: `Unsupported deterministic install command: ${target.build.install}` };
    const installDir = path.resolve(root, target.build.installProjectDir || target.build.projectDir || ".");
    install = await runManagedBuildStep("Install browser dependencies", spec[0], spec[1], installDir, budgetMs, onStatus);
    if (install.error) return install;
  }
  let build = null;
  if (target.build.build) {
    build = await runManagedBuildStep("Build browser target", "npm", ["run", "build"], projectDir, budgetMs, onStatus);
    if (build.error) return build;
  }
  const startMatch = String(target.build.start || "").match(/^npm run ([A-Za-z0-9:_-]+)$/);
  const pkg = (() => { try { return JSON.parse(fs.readFileSync(path.join(projectDir, "package.json"), "utf8")); } catch { return {}; } })();
  const dependencies = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const declaredPort = startMatch ? declaredPortFromStartScript(pkg.scripts?.[startMatch[1]]) : 0;
  const frameworkPort = declaredPort ? 0 : managedWebDefaultPort(dependencies);
  // An explicit `.tapp/project.json` web.port pin outranks everything: backends with a CORS
  // allowlist need the managed origin to be exact, so a busy pinned port is a hard error, never
  // a silent ephemeral fallback that would resurface as fetch/CORS findings.
  const { readProjectConfig } = await import("./project-config.js");
  const projectConfig = readProjectConfig(root);
  if (projectConfig.exists && projectConfig.errors.length) return { error: `Invalid ${projectConfig.relativePath}: ${projectConfig.errors.join("; ")}` };
  const pinnedPort = Number(projectConfig.config?.web?.port) || 0;
  if (pinnedPort && declaredPort && pinnedPort !== declaredPort) {
    return { error: `${projectConfig.relativePath} pins the managed web port to ${pinnedPort}, but the repository start script declares port ${declaredPort}`, details: { remediation: "Align web.port with the start script (or remove one of them) so the managed origin is unambiguous." } };
  }
  if (pinnedPort && !(await localPortAvailable(pinnedPort))) {
    return { error: `${projectConfig.relativePath} pins the managed web port to ${pinnedPort}, but that port is already in use`, details: { remediation: "Stop the process holding the port, change web.port, or provide an already-running owned --url." } };
  }
  const port = pinnedPort || declaredPort || (frameworkPort && await localPortAvailable(frameworkPort) ? frameworkPort : await openLocalPort());
  const portBasis = pinnedPort ? "project-pinned" : declaredPort ? "repository-declared" : port === frameworkPort ? "framework-default" : "available-ephemeral";
  let command = "npm";
  let startArgs;
  let startDir = projectDir;
  if (startMatch) {
    startArgs = ["run", startMatch[1]];
    if (dependencies.vite) startArgs.push("--", "--host", "127.0.0.1", "--port", String(port));
    else if (dependencies.next) startArgs.push("--", "--hostname", "127.0.0.1", "--port", String(port));
  } else {
    const candidates = build ? ["dist", "build", "out"].map((name) => path.join(projectDir, name)) : [];
    startDir = candidates.find((candidate) => fs.existsSync(path.join(candidate, "index.html"))) || projectDir;
    if (!fs.existsSync(path.join(startDir, "index.html"))) return { error: `${target.name} has no safely detected start script or static index`, details: { remediation: "Add a package start/dev/serve/preview script or provide an already-running owned --url." } };
    command = process.execPath;
    startArgs = [path.join(__dirname, "static-server.js"), startDir, String(port)];
  }
  const logDir = path.join(tappHome || os.tmpdir(), "init-runtime");
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, `web-${process.pid}-${Date.now()}.log`);
  const child = spawn(command, startArgs, {
    cwd: startDir,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", BROWSER: "none", CI: "1" },
    shell: false,
    detached: process.platform !== "win32",
  });
  const append = (chunk) => fs.appendFileSync(logPath, String(chunk));
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  onStatus(`Managed web runtime: ${command === process.execPath ? "Tapp static server" : `npm ${startArgs.join(" ")}`} → http://127.0.0.1:${port} (${portBasis} port)`);
  const ready = await waitForOwnedUrl(`http://127.0.0.1:${port}`, child, Math.min(budgetMs, 60_000), logPath);
  if (ready.error) {
    await stopManagedWebTarget({ child, detached: process.platform !== "win32" });
    return ready;
  }
  return { child, detached: process.platform !== "win32", url: `http://127.0.0.1:${port}`, logPath, install, build, start: { command, args: startArgs, cwd: startDir, portBasis } };
}

export async function stopManagedWebTarget(runtime) {
  const child = runtime?.child;
  if (!child) return;
  const signal = (value) => {
    try {
      if (runtime.detached && child.pid) process.kill(-child.pid, value);
      else if (child.exitCode === null) child.kill(value);
    } catch { /* already stopped */ }
  };
  const closed = new Promise((resolve) => child.once("close", resolve));
  signal("SIGTERM");
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
  signal("SIGKILL");
}

export async function captureUiTree(bundleId) {
  const captureScript = path.join(scriptsDir, "quick-capture.sh");
  const before = new Set(listCaptureRuns(50).map((r) => r.id));
  const result = await runCommand("bash", [captureScript, "tree", bundleId], {
    cwd: repoRoot,
    timeoutMs: 5 * 60 * 1000,
  });
  const created = listCaptureRuns(50).find((r) => !before.has(r.id));
  if (!created) return { error: "UI tree produced no capture", details: { stderr: result.stderr } };

  const treePath = path.join(created.path, "uitree.json");
  if (!fs.existsSync(treePath) || fs.statSync(treePath).size === 0) {
    return {
      error: "No accessibility tree was produced (is the app installed + foregrounded?)",
      details: { capture: { id: created.id, relativePath: created.relativePath }, stderr: result.stderr },
    };
  }
  let tree;
  try {
    tree = JSON.parse(fs.readFileSync(treePath, "utf8"));
  } catch {
    return { error: "uitree.json was not valid JSON", details: { treePath } };
  }
  return { screenTitle: tree.screenTitle ?? null, elements: tree.elements || [], capture: { id: created.id, relativePath: created.relativePath } };
}

const pkgVersion = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

const server = new Server(
  {
    name: "tapp",
    version: pkgVersion,
  },
  {
    capabilities: {
      prompts: {},
      tools: {},
    },
    // Shown to the model by MCP clients at connect time: the routing rules that keep an agent from
    // reaching for the wrong tool, in the order the mistakes actually happen.
    instructions: [
      "Tapp gives you hands and eyes on real iOS, Android, web and macOS app surfaces. Pick the smallest operation:",
      "- see or screenshot one screen → tapp_look; what is on screen now → tapp_look / tapp_look (tree: true);",
      "- reach a named screen or drive a journey → tapp_session (action start) (+ focus) then session_act;",
      "- find bugs in an app or environment you own → tapp_explore (it clicks, types and submits; minutes);",
      "- check production or a site you do not own → tapp_explore (readOnly: true) only (read-only: never clicks);",
      "- a Mac app → tapp_look (appPath, tree: true) for its control names, then tapp_run with an inline flow ({platform:\"macos\", app, steps:[{tap:…}]}) to press them, or tapp_explore (appPath) to find bugs; tapp_session does not drive Mac apps;",
      "- a merge decision → the CI gate (tapp ci / GitHub Action), never exploration.",
      "Results are observations with findings, coverage and evidence paths — never a score or ship verdict.",
      "inconclusive:true is not a pass; say what blocked coverage. A clean audit says the page is served without structural defects, not that the product works.",
      "Open returned screenshot paths with your image tool before describing a screen. Never claim a flow works that you did not drive or see.",
    ].join("\n"),
  }
);

const testAppPrompt = {
  name: "test-app",
  title: "Test this app with Tapp",
  description: "Use Tapp's real app surfaces to inspect, drive, or explore this repository and report evidence honestly.",
  arguments: [
    {
      name: "goal",
      description: "What to verify, such as finding bugs or exercising checkout",
      required: false,
    },
    {
      name: "target",
      description: "Optional repo target, bundle/app id, APK path, or owned URL",
      required: false,
    },
  ],
};

server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [testAppPrompt] }));

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  if (request.params.name !== testAppPrompt.name) {
    throw new Error(`Unknown prompt: ${request.params.name}`);
  }
  const goal = isNonEmptyString(request.params.arguments?.goal)
    ? request.params.arguments.goal.trim()
    : "Test the app and find important bugs";
  const target = isNonEmptyString(request.params.arguments?.target)
    ? ` Use this target: ${request.params.arguments.target.trim()}.`
    : "";
  return {
    description: testAppPrompt.description,
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `${goal}.${target} Use the connected Tapp tools on the real UI surface. ` +
            "Use the smallest operation that satisfies the request; initialize/explore the source repo only for a general repository test. " +
            "For a named screen/control, pass the exact request as session focus or call tapp_explore (goal) so Tapp uses source + its observed UI Map instead of wandering. " +
            "If Tapp returns multiple target choices, ask me to select one instead of guessing. " +
            "Read visual evidence before describing it. Report findings, coverage, authority, inconclusive state, and checked/not-checked scope; " +
            "never turn exploration into a score or ship verdict. Do not edit the app unless I ask for a fix.",
        },
      },
    ],
  };
});

// ADR-0007: one command surface. Thirteen public tools; the engine handlers below keep their
// original internal names and are reached through dispatchTool(). Every pre-0.18 tool name still
// answers (see LEGACY_TOOLS) with a `deprecated` pointer to its replacement.
const AUTH = { authToken: { type: "string", description: "Required when TAPP_MCP_TOKEN is set" } };
const PLATFORM = { type: "string", enum: ["ios", "android", "web"] };
const MAC_APP = { type: "string", description: "Mac: a macOS app by path or name, e.g. \"/Applications/Yours.app\" or \"Chess\". Runs on the person's real Mac, so use only the app they asked for" };
const TARGET_PROPS = {
  appBundleId: { type: "string", description: "iOS: bundle id of the installed app" },
  androidAppId: { type: "string", description: "Android: application id on a connected emulator/device" },
  apkPath: { type: "string", description: "Android: optional APK to install first" },
  androidSerial: { type: "string", description: "Android: optional adb device serial" },
  url: { type: "string", description: "Web: http(s) URL of an app or environment you own" },
};
const INPUT_OVERRIDES = {
  type: "object", additionalProperties: { type: "string" },
  description: "Deterministic field values typed during exploration: {'id:<identifier>'|'label:<label>'|'screen:<title>|id:<identifier>': value}",
};

export const TOOLS = [
  {
    name: "tapp_explore",
    title: "Explore the real app (observe — never a verdict)",
    description:
      "Autonomously explore an iOS app (appBundleId), Android app (androidAppId), web app (url) or Mac app (appPath) like a tester — taps, types, " +
      "navigates — and return findings, coverage and evidence. It OBSERVES: no score, no ship verdict; the deterministic gate " +
      "(`npx -y @aarwitz/tapp@latest ci`) judges. Runs for minutes; for one screen use tapp_look, for a journey use tapp_session. " +
      "readOnly:true turns it into the read-only audit (renders and reads, never clicks, crawls `pages` same-origin pages) — the only " +
      "mode safe against production or a site you do not own; it reports defects, what a person would notice, and what an assistant " +
      "acting for a customer meets (robots.txt, a bot check, schema.org data, controls it cannot see) as three separate lists. goal:\"…\" locates a named screen/control from source + the observed " +
      "UI Map and, inside an active session, takes the shortest observed route there. If the app barely explored (sign-in wall, crash) " +
      "the result is `inconclusive` — absence of findings is never a pass. When fields were encountered and you have no values, ASK the user.",
    inputSchema: {
      type: "object",
      properties: {
        ...AUTH, ...TARGET_PROPS, appPath: MAC_APP,
        readOnly: { type: "boolean", default: false, description: "Read-only audit of `url`: never clicks, types, submits or hovers" },
        goal: { type: "string", description: "A named screen, control or focused task to locate (source-connected) instead of exploring everything" },
        pages: { type: "integer", default: 1, minimum: 1, maximum: 200, description: "readOnly: same-origin pages to audit at most" },
        delayMs: { type: "integer", default: 1000, minimum: 0, description: "readOnly: pause between crawled pages" },
        linkCheckLimit: { type: "integer", default: 30, minimum: 0, description: "readOnly: same-origin links to check per page" },
        capture: { type: "boolean", default: true, description: "readOnly: write a capture (screenshots, evidence, report.html)" },
        projectDir: { type: "string", description: "goal: repository root; defaults to the MCP workspace" },
        mapPath: { type: "string", description: "goal: repository-relative UI Map; defaults to .tapp/ui-map.json" },
        platform: { ...PLATFORM, description: "goal: optional when no session is active" },
        clearData: { type: "boolean", default: true, description: "Android: clear app data before launch" },
        watch: { type: "boolean", default: false, description: "Web: show Tapp's controlled Chromium window and a cursor/HUD" },
        device: { type: "string", description: "Web: Playwright device profile, e.g. \"iPhone 13\". iOS: simulator name or UDID — required when more than one simulator is booted (TAPP_UDID is the environment default) — or \"phone\" (or the phone's name/UDID) for a real iPhone connected to this Mac; tapp_doctor lists its setup steps" },
        viewport: { type: "string", description: "Web: viewport WIDTHxHEIGHT, e.g. \"390x844\"" },
        maxActions: { type: "integer", minimum: 1, maximum: 1000, default: 60, description: "Exploration action budget" },
        timeout: { type: "integer", minimum: 30, maximum: 3600, default: 600, description: "Max wall-clock seconds" },
        testEmail: { type: "string", description: "Email for the sign-in preamble" },
        testPassword: { type: "string", description: "Password for the sign-in preamble" },
        interactive: { type: "boolean", description: "Host-with-a-human only: pause at input screens and wait for values via interactiveResponsePath" },
        interactiveResponsePath: { type: "string", description: "File path the prompting host answers on" },
        visualReadyPath: { type: "string", description: "Local-client temp path written once the iOS target is foregrounded" },
        inputOverrides: INPUT_OVERRIDES,
        appLaunchArgs: { type: "array", items: { type: "string" }, description: "Launch arguments, e.g. [\"--uitesting\"]" },
        appLaunchEnv: { type: "object", additionalProperties: { type: "string" }, description: "Launch environment, e.g. {\"UI_TEST_BACKEND\": \"staging\"}" },
        loginSteps: { type: "array", items: {}, description: "Explicit login replay before exploring: [{action:'type'|'tap'|'wait', target, value?, timeoutMs?}] or 'action:target[:value]' strings; $TEST_EMAIL/$TEST_PASSWORD substituted" },
        baselineFindings: { type: "array", items: { type: "object" }, description: "Findings from a previous run; adds a `regression` comparison (an observation, not a gate)" },
      },
    },
  },
  {
    name: "tapp_look",
    title: "See one screen",
    description:
      "The fast way (seconds) to SEE the app: with appBundleId/androidAppId it launches the installed app fresh and returns a screenshot " +
      "plus the accessibility tree of the screen it lands on; with url it looks at one web page; with appPath it opens a Mac app and returns its window and controls; with none of these it photographs whatever is on the booted simulator right now " +
      "(tree:true returns the accessibility tree instead). No exploration, no findings. Use appLaunchArgs/appLaunchEnv for a login bypass " +
      "or backend override. For a screen reached by signing in or several taps, use tapp_session. " +
      "Pass `capture` (an id, a path, or \"latest\") to read a finished run instead of a live app: its screens with the moment each " +
      "was reached, `at` for one screen's frame, `frames:true` for contact sheets that make a recording cheap to scan.",
    inputSchema: {
      type: "object",
      properties: {
        ...AUTH,
        appBundleId: TARGET_PROPS.appBundleId, androidAppId: TARGET_PROPS.androidAppId, apkPath: TARGET_PROPS.apkPath, androidSerial: TARGET_PROPS.androidSerial,
        appPath: MAC_APP,
        url: { type: "string", description: "Web: look at ONE page — a screenshot by default, `tree:true` for what you can act on, `text:true` for what it says. No exploration, nothing clicked." },
        text: { type: "boolean", default: false, description: "Web: return the page's visible text and its headings — what it SAYS. `tree` lists what you can ACT ON and carries no prose." },
        scroll: { type: "boolean", default: false, description: "Web: scroll a page that loads as you scroll until it stops growing, before reading it. Says if it was still growing when the bound was reached." },
        tree: { type: "boolean", default: false, description: "No target: return the accessibility tree of the current screen instead of a screenshot" },
        clearData: { type: "boolean", default: false, description: "Android: clear app data before launch" },
        appLaunchArgs: { type: "array", items: { type: "string" }, description: "Launch args, e.g. [\"--uitesting\"]" },
        appLaunchEnv: { type: "object", additionalProperties: { type: "string" }, description: "Launch env, e.g. {\"UI_TEST_BACKEND\": \"staging\"}" },
        maxWidth: { type: "integer", minimum: 200, maximum: 1400, default: 700, description: "Max screenshot width in px" },
        capture: { type: "string", description: "Read a FINISHED run instead of a live app: a capture id, a capture directory, or \"latest\". Returns the screens it observed with the moment each was reached." },
        at: { type: "string", description: "With capture: pull the frame for one screen, by index (\"3\") or screen name (\"Checkout\")" },
        frames: { type: "boolean", default: false, description: "With capture: contact sheets — many frames per image, for scanning a recording cheaply instead of one frame at a time" },
      },
    },
  },
  {
    name: "tapp_run",
    title: "Replay a Flow, Task, contract, or Scenario",
    description:
      "Replay a committed deterministic test exactly, the same way every time — keyless, no model. Pass ONE of: flowPath or an inline " +
      "`flow` ({name, app|url, steps:[{tap:X},{type:{field,value}},{wait_for:S},{assert_screen:S},{assert_exists:X},…]}), taskPath " +
      "(.tapp/tasks/*.yml, compiled then replayed), contractPath (.tapp/contracts/*.contract.ts), or scenarioPath / inline `scenario` " +
      "(multi-actor, web). A failed assertion fails the run and is reported like a finding. $TEST_EMAIL/$TEST_PASSWORD come from " +
      "testEmail/testPassword or a configured `actor`. Use tapp_explore to find bugs; use this to prove a fix or guard a regression. " +
      "Mac apps: {platform:\"macos\", app:\"/Applications/Yours.app\", steps} — take the control names from tapp_look {appPath, tree:true}. " +
      `Steps: ${FLOW_STEP_NAMES} (e.g. {select:{field,value}} for a dropdown, {upload:{field,file}} to choose a local file, ` +
      "{login:{}} for a sign-in form, any step + optional:true). On web every acting step waits for its target, so a slow page needs " +
      "no wait_for first. tapp_validate on a bad Flow lists every step with what it proves.",
    inputSchema: {
      type: "object",
      properties: {
        ...AUTH,
        flowPath: { type: "string", description: "Repo-relative Flow (.yml/.json), e.g. .tapp/flows/login.yml" },
        journey: { type: "string", description: "Name of a journey on a hosted Studio to replay there (with `studio` + `token`, or $TAPP_STUDIO/$TAPP_TOKEN)" },
        studio: { type: "string", description: "Hosted Studio origin for `journey`, e.g. https://app.runtapp.com (default $TAPP_STUDIO)" },
        token: { type: "string", description: "Personal access token for `journey` (default $TAPP_TOKEN)" },
        flow: { type: "object", description: "Inline Flow instead of flowPath" },
        taskPath: { type: "string", description: "Repo-relative .tapp/tasks/*.yml Task" },
        inputs: { type: "object", additionalProperties: { type: "string" }, description: "Task inputs; secrets as $ENV placeholders, never plaintext" },
        contractPath: { type: "string", description: "Repo-relative .tapp/contracts/*.contract.ts" },
        scenarioPath: { type: "string", description: "Repo-relative Scenario (.yml/.json)" },
        scenario: { type: "object", description: "Inline Scenario instead of scenarioPath" },
        variables: { type: "object", additionalProperties: { type: "string" }, description: "Scenario: non-secret shared variable overrides" },
        platform: { type: "string", enum: [...PLATFORM.enum, "macos"], description: "Overrides platform detection" },
        ...TARGET_PROPS, appPath: MAC_APP,
        testEmail: { type: "string", description: "Value for $TEST_EMAIL" },
        testPassword: { type: "string", description: "Value for $TEST_PASSWORD" },
        actor: { type: "string", description: "Configured actor; resolves $TEST_EMAIL/$TEST_PASSWORD from its env-var bindings" },
        device: { type: "string", description: "Web: Playwright device profile. iOS: simulator name or UDID — required when more than one simulator is booted — or \"phone\" for a real iPhone connected to this Mac" },
        viewport: { type: "string", description: "Web: viewport WIDTHxHEIGHT" },
      },
    },
  },
  {
    name: "tapp_validate",
    title: "Check a Flow, Task, contract, or Scenario without launching",
    description:
      "Deterministically validate a committed artifact — pass ONE of flowPath/flow, taskPath, contractPath, scenarioPath/scenario. " +
      "Tasks and contracts can be grounded against the UI Map (mapPath; updateMap:true records their coverage). compile:true returns the " +
      "expanded keyless Flow a Task or contract executes as (Tasks only need a `platform`). Nothing is launched and no model is used.",
    inputSchema: {
      type: "object",
      properties: {
        ...AUTH,
        flowPath: { type: "string" }, flow: { type: "object" },
        taskPath: { type: "string" }, contractPath: { type: "string" },
        scenarioPath: { type: "string" }, scenario: { type: "object" },
        compile: { type: "boolean", default: false, description: "Task/contract: return the compiled deterministic executor form" },
        platform: { ...PLATFORM, description: "Implementation to validate/compile" },
        inputs: { type: "object", additionalProperties: { type: "string" }, description: "Task compile inputs" },
        mapPath: { type: "string", description: "Optional repo-relative UI Map for grounding" },
        updateMap: { type: "boolean", default: false, description: "Record the validated artifact's coverage in mapPath" },
        outPath: { type: "string", description: "compile: optional repo-relative JSON output" },
      },
    },
  },
  {
    name: "tapp_init",
    title: "Inspect a repository: application model + release plan",
    description:
      "Deterministically inspect repository targets, reviewed Tasks/contracts, actors, capabilities and the persistent UI Map, and return the " +
      "application model plus a compact grounded release-contract plan. `inspect` is read-only; `write` creates .tapp artifacts without " +
      "overwriting; `refresh` updates source evidence; `explore` builds/starts a detected target, runs the real-surface exploration, " +
      "merges its UI Map, then refreshes the plan. Keyless; no AI unless remote AI was explicitly enabled.",
    inputSchema: {
      type: "object",
      properties: {
        ...AUTH,
        operation: { type: "string", enum: ["inspect", "write", "refresh", "explore"], default: "inspect" },
        projectDir: { type: "string", description: "Repo-relative project root; defaults to the MCP workspace root" },
        platform: { ...PLATFORM, description: "Optional target filter" },
        url: { type: "string", description: "Owned web runtime URL when already running; omit during web explore to build/start the detected target" },
        target: { type: "string", description: "Explore target selector: web target name/path, or iOS repo dir, Xcode container, .app, or bundle id" },
        appBundleId: TARGET_PROPS.appBundleId, androidAppId: TARGET_PROPS.androidAppId, apkPath: TARGET_PROPS.apkPath, androidSerial: TARGET_PROPS.androidSerial,
        maxActions: { type: "integer", minimum: 1, maximum: 1000, default: 40 },
        timeout: { type: "integer", minimum: 30, maximum: 3600, default: 600 },
        testEmail: { type: "string", description: "Explore: actor/login email; never persisted" },
        testPassword: { type: "string", description: "Explore: actor/login password; never persisted" },
        watch: { type: "boolean", default: false, description: "Web explore: show the controlled browser" },
        maxContracts: { type: "integer", minimum: 1, maximum: 50, default: 15 },
        outDir: { type: "string", description: "Repo-relative artifact directory; default .tapp" },
      },
    },
  },
  {
    name: "tapp_plan",
    title: "The release-plan lifecycle",
    description:
      "One tool for the reviewed release plan in .tapp/release-plan.json. action: `read` (default) · `review` (approve/reject/defer items — " +
      "decision metadata only) · `generate` (grounded Task/contract DRAFTS under .tapp/proposals; untrusted, no AI) · `validate` (replay drafts " +
      "on a real target) · `promote` (move fully validated drafts into reviewed artifacts) · `pr` (deterministic PR coverage plan from " +
      "changedFiles) · `adopt` (append one observed PR coverage proposal) · `actor_read` / `actor_set` (named test actors; env-var NAMES only, " +
      "never credential values). Nothing is trusted until real deterministic replay passes and promotion is explicit.",
    inputSchema: {
      type: "object",
      properties: {
        ...AUTH,
        action: { type: "string", enum: ["read", "review", "generate", "validate", "promote", "pr", "adopt", "actor_read", "actor_set"], default: "read" },
        planPath: { type: "string", description: "Repo-relative plan path; default .tapp/release-plan.json" },
        projectDir: { type: "string", description: "Repo-relative project root; defaults to the MCP workspace root" },
        approve: { type: "array", items: { type: "string" }, description: "review: item ids/names to approve" },
        reject: { type: "array", items: { type: "string" }, description: "review: item ids/names to reject" },
        defer: { type: "array", items: { type: "string" }, description: "review: item ids/names to defer" },
        items: { type: "array", items: { type: "string" }, description: "validate/promote: only these items" },
        platform: { ...PLATFORM, description: "validate/pr: target platform" },
        url: { type: "string", description: "validate web: already-running owned URL" },
        target: { type: "string", description: "validate managed web: target id/name/path" },
        appBundleId: TARGET_PROPS.appBundleId, androidAppId: TARGET_PROPS.androidAppId, apkPath: TARGET_PROPS.apkPath, androidSerial: TARGET_PROPS.androidSerial,
        timeout: { type: "integer", minimum: 30, maximum: 3600, default: 600 },
        changedFiles: { type: "array", minItems: 1, items: { anyOf: [{ type: "string" }, { type: "object", required: ["filename"], additionalProperties: false, properties: { filename: { type: "string" }, previous_filename: { type: "string" }, patch: { type: "string" } } }] }, description: "pr: repository-relative changed paths or provider change objects" },
        mapPath: { type: "string", description: "pr: project-relative UI Map; default .tapp/ui-map.json" },
        prPlanPath: { type: "string", description: "adopt: executed PR plan with conclusive exploration evidence" },
        item: { type: "string", description: "adopt: exploration target id to append" },
        releasePlanPath: { type: "string", description: "adopt: target plan; default .tapp/release-plan.json" },
        name: { type: "string", description: "actor_set: stable actor name" },
        role: { type: "string", description: "actor_set: product role" },
        session: { type: "string", enum: ["default", "isolated"], default: "default" },
        provisioning: { type: "string", enum: ["existing", "seeded", "api", "unknown"], default: "existing" },
        credentialBindings: { type: "object", additionalProperties: { type: "string", pattern: "^[A-Z_][A-Z0-9_]{0,127}$" }, description: "actor_set: credential names → environment-variable NAMES" },
        replace: { type: "boolean", default: false, description: "actor_set: replace an existing actor's non-secret configuration" },
      },
    },
  },
  {
    name: "tapp_map",
    title: "The UI Map: read, build, or diff",
    description:
      "Tapp's platform-neutral UI Map: observed screen states, semantic controls, transitions, provenance and Task/contract coverage. " +
      "action `read` returns one (repo .tapp/ui-map.json or a capture's); `build` merges a map from OCQA evidence; `diff` reports additions " +
      "and absences, calling absence a lost state only when comparableFullSweep is true. No AI.",
    inputSchema: {
      type: "object",
      properties: {
        ...AUTH,
        action: { type: "string", enum: ["read", "build", "diff"], default: "read" },
        captureId: { type: "string", description: "Read/build from this capture" },
        mapPath: { type: "string", description: "Repo-relative map path (default .tapp/ui-map.json)" },
        markersPath: { type: "string", description: "build: repo-relative OCQA markers when captureId is not supplied" },
        beforePath: { type: "string", description: "diff: baseline map" },
        afterPath: { type: "string", description: "diff: current map" },
        platform: { ...PLATFORM, default: "ios" },
        target: { type: "string", description: "Bundle id, app id, or owned URL recorded as provenance" },
        replace: { type: "boolean", default: false, description: "build: replace rather than merge" },
        comparableFullSweep: { type: "boolean", default: false, description: "diff: both runs had comparable budget; permits lost-reachability classification" },
      },
    },
  },
  {
    name: "tapp_ci",
    title: "The merge gate in CI: preview, install, baseline",
    description:
      "Set up the deterministic release gate from the application model. action `inspect` (default) renders the target-aware GitHub " +
      "workflow and CI manifest without writing; `install` writes both with collision protection; `baseline` imports a successful conclusive " +
      "gate report as the target's baseline. The gate itself runs with `npx -y @aarwitz/tapp@latest ci`. No network, commits, or AI.",
    inputSchema: {
      type: "object",
      properties: {
        ...AUTH,
        action: { type: "string", enum: ["inspect", "install", "baseline"], default: "inspect" },
        projectDir: { type: "string", description: "Repo-relative project root; defaults to the MCP workspace root" },
        modelPath: { type: "string", description: "Repo-relative application model; default <projectDir>/.tapp/application-model.json" },
        actionRef: { type: "string", description: "GitHub Action reference owner/repo@tag; defaults to this release" },
        defaultBranch: { type: "string", default: "main" },
        workflowPath: { type: "string", description: "install: default .github/workflows/tapp.yml" },
        manifestPath: { type: "string", description: "install: default .tapp/ci.json" },
        allowUnresolved: { type: "boolean", default: false },
        replace: { type: "boolean", default: false, description: "Replace an existing workflow/manifest or baseline" },
        reportPath: { type: "string", description: "baseline: repo-relative successful conclusive gate JSON report" },
        platform: { ...PLATFORM, description: "baseline: target platform" },
        target: { type: "string", description: "baseline: application-model target id, name, or source path" },
        baselinePath: { type: "string", description: "baseline: optional project-relative output" },
      },
    },
  },
  {
    name: "tapp_report",
    title: "Evidence: recent runs, or one run's summary",
    description:
      "Without captureId: list recent capture runs for THIS project (other projects' captures are counted but hidden unless allProjects). " +
      "With captureId: that run's summary metadata. Cite only the capture a command just returned as evidence. " +
      "With journeys:true: the journeys you own and how each one's last check went — this repository's committed Flows, or, with " +
      "`studio` + `token` (or $TAPP_STUDIO/$TAPP_TOKEN), the ones on your hosted Studio. That is how to answer \"is everything still working?\".",
    inputSchema: {
      type: "object",
      properties: {
        captureId: { type: "string", description: "Capture run id to summarise; omit to list" },
        runPath: { type: "string", description: "Absolute capture path override (must stay under captures/)" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
        allProjects: { type: "boolean", default: false, description: "Include other projects' and pre-provenance captures" },
        journeys: { type: "boolean", default: false, description: "List journeys and their last result instead of captures" },
        studio: { type: "string", description: "journeys: a hosted Studio origin, e.g. https://app.runtapp.com (default $TAPP_STUDIO)" },
        token: { type: "string", description: "journeys: personal access token from the Studio's “Your coding agent” card (default $TAPP_TOKEN)" },
      },
    },
  },
  {
    name: "tapp_session",
    title: "Drive the app step by step (persistent session)",
    description:
      "A persistent interactive session for an iOS/Android app, an owned web URL, or a managed web target (not Mac apps: use tapp_look + tapp_run): launches once and stays up across turns. Supports concurrent multi-actor web contexts via `actor` (default 'default', reusing saved ActorStore sessions). " +
      "Actions: `start`, `login`, `steps` (batch Flow steps in 1 call, recorded), `script` (async Playwright body `(page, context, log, tapp)` with `tapp.locate/tap/type/steps/saveFlow/request`; local only), " +
      "`tap`, `type`, `select`, `press`, `swipe`, `back`, `open_url`, `wait`, `tree` (`full:true` for raw elements), `text`, `screenshot`, `source`, `network`, `request`, `evaluate`, " +
      "`save_flow` (writes replayable Flow with `url:` and resets recording unless `keepRecording:true`), `reset_recording`, `draft_flow`, `end`. Same-screen acts return compact deltas plus any console/4xx/5xx anomalies.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        ...AUTH,
        action: { type: "string", enum: ["start", "login", "tap", "type", "select", "press", "swipe", "back", "open_url", "wait", "tree", "text", "screenshot", "steps", "script", "source", "network", "request", "evaluate", "save_flow", "reset_recording", "draft_flow", "end"] },
        ...TARGET_PROPS,
        target: { type: "string", description: "start: managed-web target name/path when the workspace has several" },
        device: { type: "string", description: "start: web Playwright device profile, or iOS simulator name/UDID (required when more than one simulator is booted), or \"phone\" for a real iPhone connected to this Mac" },
        viewport: { type: "string", description: "start (web): viewport WIDTHxHEIGHT" },
        clearData: { type: "boolean", default: true, description: "start (Android): clear app data" },
        testEmail: { type: "string" }, testPassword: { type: "string" },
        appLaunchArgs: { type: "array", items: { type: "string" } },
        appLaunchEnv: { type: "object", additionalProperties: { type: "string" } },
        focus: { type: "string", description: "start: a named screen/control to reach (source + shortest observed route) before returning" },
        projectDir: { type: "string", description: "start: repository root for source-connected focus" },
        mapPath: { type: "string", description: "start: repository-relative UI Map; default .tapp/ui-map.json" },
        email: { type: "string", description: "login: email/username" },
        password: { type: "string", description: "login: password" },
        actor: { type: "string", description: "actor name for login or concurrent multi-actor web sessions (default 'default')" },
        id: { type: "string", description: "tap/type/wait: accessibility id or visible/partial label" },
        x: { type: "number" }, y: { type: "number" },
        text: { type: "string", description: "type: text to type · wait: text to wait for" },
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        timeoutMs: { type: "integer", minimum: 500, maximum: 60000, default: 5000 },
        key: { type: "string", description: "press: key name (Enter, Tab, ArrowDown, Escape…)" },
        times: { type: "integer", minimum: 1, maximum: 50, description: "press: repeat count" },
        query: { type: "string", description: "text: keep lines containing this · source: regex to search the site's scripts · network: filter text" },
        file: { type: "string", description: "source: file to read (name or end of its path, from the listing)" },
        from: { type: "integer", minimum: 1, description: "source: first line to read" },
        lines: { type: "integer", minimum: 1, maximum: 300, description: "source: how many lines" },
        all: { type: "boolean", description: "network: every recorded request, not only new ones" },
        method: { type: "string", description: "request: HTTP method (default GET)" },
        body: { description: "request: JSON object or raw string body" },
        headers: { type: "object", additionalProperties: { type: "string" }, description: "request: extra headers" },
        script: { type: "string", description: "evaluate: JS expression/body · script: async Playwright body using (page, context, log, tapp) — tapp provides locate/tap/type/steps/saveFlow/snapshot/text/request" },
        steps: { type: "array", items: { type: "object" }, description: "steps: journey steps in the Flow vocabulary (tapp_run's), run in this session in one call" },
        full: { type: "boolean", default: false, description: "tree: complete raw element list with frames" },
        label: { type: "string", description: "screenshot: optional label" },
        name: { type: "string", description: "save_flow: human name for the Flow" },
        addFinalAssertion: { type: "boolean", default: true, description: "save_flow: append assert_screen for the final screen" },
        replace: { type: "boolean", default: false, description: "save_flow: replace a Flow with the same filename" },
        goal: { type: "string", description: "draft_flow: what the test should do, in plain English" },
        captureId: { type: "string", description: "draft_flow: reuse this capture's grounding instead of exploring" },
        maxActions: { type: "integer", minimum: 5, maximum: 200, default: 35, description: "draft_flow: exploration budget for grounding" },
        run: { type: "boolean", default: false, description: "draft_flow: also replay the draft" },
      },
    },
  },
  {
    name: "tapp_build",
    title: "iOS simulator: build, install, boot",
    description:
      "action `build` (default): build the iOS app under projectDir for the simulator (auto-detects container and scheme) and install it, " +
      "returning the bundle id — use before tapp_explore/tapp_look when the app is not installed; `install`: build a given project/workspace + " +
      "scheme and install it; `simulators`: list available simulators; `boot`: boot one by udid or name.",
    inputSchema: {
      type: "object",
      properties: {
        ...AUTH,
        action: { type: "string", enum: ["build", "install", "simulators", "boot"], default: "build" },
        projectDir: { type: "string", description: "build: dir to search for the .xcworkspace/.xcodeproj (default cwd)" },
        scheme: { type: "string", description: "Scheme (build: auto-detected; install: required)" },
        configuration: { type: "string", default: "Debug" },
        install: { type: "boolean", default: true, description: "build: install on the booted simulator afterwards" },
        project: { type: "string", description: "install: absolute .xcodeproj path" },
        workspace: { type: "string", description: "install: absolute .xcworkspace path" },
        cleanInstall: { type: "boolean", default: true, description: "install: uninstall first" },
        udid: { type: "string", description: "boot: simulator UDID" },
        name: { type: "string", description: "boot: simulator name, e.g. 'iPhone 16 Pro'" },
      },
    },
  },
  {
    name: "tapp_doctor",
    title: "Check Tapp readiness",
    description: "Check the workspace and toolchain: Xcode, simulators, adb, Playwright, and what each platform can run right now.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tapp_feedback",
    title: "Send feedback to the tapp maintainers",
    description:
      "Draft a public GitHub issue on aarwitz/tapp about tapp itself — a bug in tapp, an idea, or a question (not a finding about the app " +
      "under test). Adds the tapp version, platform availability and the latest capture id, and redacts home paths and tokens. Default is a " +
      "DRAFT with a prefilled github.com URL; pass submit:true only after the user agreed to file a public issue (uses this machine's gh).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short, specific title" },
        body: { type: "string", description: "What happened, what you expected, the exact call. No secrets or private source." },
        type: { type: "string", enum: ["bug", "idea", "question"], description: "Default bug" },
        capture: { type: "string", description: "Capture id to reference, 'latest' (default) or 'none'" },
        submit: { type: "boolean", description: "File the issue now with gh (needs the user's consent). Default false." },
      },
      required: ["title"],
    },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));


// The in-flight MCP request (progress tokens); routed and legacy calls share it.
let currentRequest = null;

// Reading a finished run: the same question `tapp_look` always answered ("what was on screen"),
// asked of a recording instead of a live app. The engine indexed the states while the run
// happened, so a screen's frame is a seek rather than a scan of the whole video.
async function lookAtCapture(args = {}) {
  const frames = await import("./capture-frames.js");
  const dir = frames.resolveCapture(args.capture);
  if (!dir) return errorResult(`No capture found for '${args.capture}'`, { hint: "Pass a capture id, a capture directory, or \"latest\"." });
  const index = frames.captureIndex(dir);

  if (isNonEmptyString(args.at)) {
    const state = frames.selectState(index, args.at);
    if (!state) {
      return errorResult(`No screen matching '${args.at}' in ${index.capture}`, { screens: index.states.map((s) => ({ index: s.index, screen: s.screen })) });
    }
    const out = path.join(dir, `frame_${state.index}.png`);
    const got = await frames.extractFrame(index, state, out).catch((error) => ({ error }));
    if (!got || got.error) return errorResult(`No frame or screenshot for screen ${state.index}`, { detail: got?.error?.message });
    const summary = `📼 ${index.capture} · screen ${state.index}/${index.states.length}: ${state.screen}${state.url ? ` (${state.url})` : ""}` +
      `\n${got.from === "recording" ? `frame at ${(got.atMs / 1000).toFixed(1)}s of ${index.recording.file}` : "screenshot written during the run"}` +
      (state.findings.length ? `\nfindings here: ${state.findings.map((f) => `${f.severity} ${f.title}`).join("; ")}` : "");
    return {
      content: [
        { type: "text", text: summary },
        { type: "image", data: fs.readFileSync(out).toString("base64"), mimeType: "image/png" },
      ],
      structuredContent: { capture: index.capture, state },
    };
  }

  if (args.frames === true) {
    const sheets = await frames.contactSheets(index, path.join(dir, "frames")).catch((error) => ({ error }));
    if (!sheets || sheets.error || !sheets.length) {
      return errorResult("Could not build contact sheets", { detail: sheets?.error?.message || "the run recorded no video and no screenshots" });
    }
    return {
      content: [
        { type: "text", text: `📼 ${index.capture} · ${sheets.length} contact sheet(s), many frames per image.` +
          `\nSheets: ${sheets.map((sheet) => path.basename(sheet)).join(", ")} in ${path.join(dir, "frames")}` +
          `\nShowing the first; read the rest from disk, or ask for one screen with at:"<n|screen>".` },
        { type: "image", data: fs.readFileSync(sheets[0]).toString("base64"), mimeType: "image/png" },
      ],
      structuredContent: { capture: index.capture, sheets },
    };
  }

  const screens = index.states.map((state) => `${String(state.index).padStart(2)}. ${state.videoAtMs != null ? `${(state.videoAtMs / 1000).toFixed(1)}s` : "—"}  ${state.screen}${state.url ? `  ${state.url}` : ""}`).join("\n");
  return {
    content: [{ type: "text", text: `📼 ${index.capture} — ${index.states.length} screen(s), ${index.actions} action(s), ${index.findings} finding(s)\n${index.recording ? `recording: ${index.recording.file}${index.recording.indexed ? "" : " (no frame index)"}` : "recording: none"}\n\n${screens}` }],
    structuredContent: {
    capture: index.capture,
    recording: index.recording ? { file: index.recording.file, indexed: index.recording.indexed } : null,
    screens: index.states.map((s) => ({ index: s.index, screen: s.screen, url: s.url, atMs: s.videoAtMs ?? s.t, screenshot: s.screenshot, findings: s.findings })),
    actions: index.actions,
    findings: index.findings,
    next: index.recording?.indexed
      ? 'Ask for one screen with at:"<n|screen>", or frames:true to scan the recording.'
      : 'This run predates frame indexing, so screens have no video timestamp; at:"<n>" falls back to the screenshot.',
    },
  };
}

async function handleTool(name, args = {}) {
  const request = currentRequest || { params: { name, arguments: args, _meta: {} } };

  if (name === "tapp_feedback") {
    const fb = await import("./feedback.js");
    const { fileURLToPath } = await import("node:url");
    const packageRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const title = String(args.title || "").trim();
    if (!title) return errorResult("tapp_feedback needs a short title", {});
    const type = typeof args.type === "string" ? args.type : "bug";
    if (!fb.FEEDBACK_TYPES.includes(type)) return errorResult(`type must be one of ${fb.FEEDBACK_TYPES.join(", ")}`, {});
    const tappHomeDir = (process.env.TAPP_HOME || path.join(os.homedir(), ".tapp")).trim();
    const captureArg = typeof args.capture === "string" ? args.capture : "latest";
    const captureId = captureArg === "none" ? null : captureArg === "latest" ? fb.latestCaptureId(tappHomeDir) : captureArg;
    let doctor = null;
    try {
      const d = await runCommand(process.execPath, [path.join(packageRootDir, "bin", "tapp.js"), "doctor", "--json"], { timeoutMs: 60_000, env: { TAPP_HOME: tappHomeDir } });
      doctor = JSON.parse(d.stdout);
    } catch { /* optional context */ }
    const version = JSON.parse(fs.readFileSync(path.join(packageRootDir, "package.json"), "utf8")).version;
    let issue;
    try { issue = fb.composeFeedback({ title, body: String(args.body || ""), type, version, doctor, captureId, filedBy: "agent" }); }
    catch (error) { return errorResult(error.message, {}); }
    const url = fb.feedbackIssueUrl(issue);
    if (args.submit === true) {
      const status = fb.ghStatus();
      if (!status.available) return errorResult("The GitHub CLI is not authenticated on this machine, so nothing was filed. Give the user the prefilled link instead.", { url, ...issue, submitted: false });
      const result = fb.submitFeedbackViaGh(issue);
      if (!result.ok) return errorResult(`gh issue create failed: ${result.detail}`, { url, ...issue, submitted: false });
      // Labels need triage rights, which almost no filer has; the repository applies them on
      // arrival instead (.github/workflows/label-feedback.yml). Say which happened.
      const labelNote = result.labelsApplied ? "" : `\nFiled without labels — that needs triage rights. The repository adds ${issue.labels.join(", ")} on arrival.`;
      return richResult(`✅ Filed feedback: ${result.url}${labelNote}`, { submitted: true, issueUrl: result.url, labelsApplied: result.labelsApplied, ...issue });
    }
    return richResult(
      `📝 Feedback drafted, not filed. Issues on ${fb.FEEDBACK_REPO} are public — confirm with the user, then call tapp_feedback again with submit: true, or give them this prefilled link:\n${url}\n\nTitle: ${issue.title}\nLabels: ${issue.labels.join(", ")}\n\n${issue.body}`,
      { submitted: false, url, ...issue },
    );
  }

  if (name === "tapp_health") {
    const coreChecks = [];
    coreChecks.push({
      check: "workspace",
      ok: fs.existsSync(workspaceRoot) && fs.statSync(workspaceRoot).isDirectory(),
      value: workspaceRoot,
      required: true,
    });

    const nodeVersion = await runCommand("node", ["-v"]);
    coreChecks.push({
      check: "node",
      ok: nodeVersion.code === 0,
      value: nodeVersion.stdout.trim() || nodeVersion.stderr.trim(),
      required: true,
    });

    const xcodebuildVersion = await runCommand("xcodebuild", ["-version"]);
    const simctl = xcodebuildVersion.code === 0
      ? await runCommand("xcrun", ["simctl", "list", "devices", "booted"])
      : { code: 1, stdout: "", stderr: "Xcode not found" };
    const bootedLine = (simctl.stdout || "").split("\n").find((l) => /\(Booted\)/.test(l));
    const bootedName = bootedLine ? bootedLine.trim().replace(/\s*\(.*$/, "") : null;
    // The SDK is commonly an unlinked Homebrew cask with ANDROID_HOME unset, so a bare `adb`
    // reports "not found" on machines where `tapp explore --platform android` works. Use the
    // driver's own resolver, which is what the run will use (resolveAdbPath).
    const { resolveAdbPath } = await import("./android-driver.js");
    const adb = await runCommand(resolveAdbPath() || "adb", ["devices"]);
    const androidDevice = adb.code === 0
      ? (adb.stdout || "").split("\n").find((line) => /\tdevice\s*$/.test(line))
      : null;
    let web = { ok: false, value: "Playwright or Chromium not installed" };
    try {
      const { chromium } = await import("playwright");
      const executable = chromium.executablePath();
      web = { ok: fs.existsSync(executable), value: fs.existsSync(executable) ? executable : "Chromium not installed" };
    } catch { /* optional dependency may be intentionally absent */ }
    const platformChecks = [
      {
        check: "iOS",
        ok: xcodebuildVersion.code === 0 && !!bootedName,
        value: bootedName ? `${bootedName} booted` : xcodebuildVersion.code === 0 ? "Xcode available; no simulator booted" : "Xcode not found",
        required: false,
      },
      {
        check: "Android",
        ok: !!androidDevice,
        value: androidDevice ? `${androidDevice.split("\t")[0]} connected` : adb.code === 0 ? "adb available; no authorized device" : "adb not found",
        required: false,
      },
      { check: "web", ok: web.ok, value: web.value, required: false },
    ];
    // A real iPhone: the same checked step list `tapp doctor` prints, so an agent asked "how do I
    // test on my phone?" answers with the step this machine is actually on, not a generic list.
    let iphone = null;
    if (process.platform === "darwin" && xcodebuildVersion.code === 0) {
      const dev = await import("./ios-device.js");
      const readiness = await dev.iphoneReadiness({ home: phoneHome(), xcode: (xcodebuildVersion.stdout || "").split("\n")[0] || "Xcode" });
      const next = dev.nextIphoneStep(readiness.steps);
      iphone = { ready: !next, phone: readiness.phone ? { name: readiness.phone.name, model: readiness.phone.model, os: readiness.phone.os } : null, team: readiness.team?.id || null, steps: readiness.steps, next };
      platformChecks.push({
        check: "iPhone",
        ok: !next,
        value: !next ? `${readiness.phone.name} ready — pass device "phone"` : `${next.text}. Next${next.who === "tapp" ? " (tapp does it: `npx -y @aarwitz/tapp@latest doctor --fix`, or start a run with device \"phone\")" : ""}: ${next.fix}`,
        required: false,
      });
    }
    const checks = [...coreChecks, ...platformChecks];
    const ready = coreChecks.every((check) => check.ok) && platformChecks.some((check) => check.ok);
    const L = [`### ${ready ? "🩺 Tapp ready" : "⚠️ Tapp needs a platform runtime"}`, ""];
    for (const c of checks) {
      const icon = c.ok ? "✅" : c.required ? "❌" : "⚪️";
      L.push(`- ${icon} **${c.check}** — ${String(c.value).split("\n")[0] || "—"}`);
    }
    if (!ready) L.push("", "Run `npx -y @aarwitz/tapp@latest doctor` in the application repository for exact remediation.");
    if (iphone && !iphone.ready && iphone.phone) {
      L.push("", "**iPhone steps** (each checked on this machine):");
      for (const step of iphone.steps) L.push(`- ${step.ok ? "✅" : "⬜"} ${step.text}${step.ok ? "" : ` — ${step.fix}`}`);
    }
    return richResult(L.join("\n"), { ok: ready, workspaceRoot, checks, platforms: Object.fromEntries(platformChecks.map((check) => [check.check.toLowerCase(), check.ok])), ...(iphone ? { iphone } : {}) });
  }

  if (name === "tapp_build") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;

    const dir = isNonEmptyString(args.projectDir) ? path.resolve(args.projectDir.trim()) : process.cwd();
    const startedAt = Date.now();
    const built = await buildAppForSim({ dir, scheme: args.scheme, configuration: isNonEmptyString(args.configuration) ? args.configuration.trim() : "Debug" });
    if (built.error) return errorResult(built.error, built.details || {});
    let bundleId;
    if (args.install !== false) {
      const sim = await ensureBootedSim({ autoBoot: true });
      if (sim.error) return errorResult(sim.error);
      const inst = await installAppOnBootedSim(built.appPath);
      if (inst.error) return errorResult(inst.error);
      bundleId = inst.bundleId;
    }
    let modelRefresh = null;
    let modelRefreshWarning = "";
    if (bundleId) {
      try {
        const { persistIosBuildValidation } = await import("./application-model.js");
        modelRefresh = await persistIosBuildValidation({ projectDir: dir, bundleId, container: built.container, scheme: built.scheme, configuration: built.configuration });
      } catch (error) {
        modelRefreshWarning = error.message || String(error);
      }
    }
    const text =
      `🔨 Built **${path.basename(built.appPath)}** (scheme \`${built.scheme}\`) in ${fmtDuration(Date.now() - startedAt)}` +
      (bundleId ? ` — installed on the simulator as \`${bundleId}\`` : "") +
      `\n\nNext: \`tapp_explore\` with \`appBundleId: "${bundleId || "<install it first>"}"\`.`;
    return richResult(text + (modelRefresh ? `\nApplication model refreshed: \`${modelRefresh.modelPath}\`.` : modelRefreshWarning ? `\n⚠️ Application model refresh failed: ${modelRefreshWarning}` : ""), { ok: true, appPath: built.appPath, scheme: built.scheme, container: built.container, bundleId, modelRefreshed: !!modelRefresh, ...(modelRefreshWarning ? { modelRefreshWarning } : {}) });
  }

  if (name === "tapp_capture") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;

    const mode = typeof args.mode === "string" ? args.mode.trim() : "";
    const allowedModes = new Set(["screenshot", "record", "explore", "tree"]);
    if (!allowedModes.has(mode)) {
      return errorResult("Invalid mode", { allowedModes: Array.from(allowedModes), received: args.mode ?? null });
    }

    if ((mode === "explore" || mode === "tree") && !isNonEmptyString(args.appBundleId)) {
      return errorResult("appBundleId is required for explore/tree mode");
    }

    const captureScript = path.join(scriptsDir, "quick-capture.sh");
    if (!fs.existsSync(captureScript)) {
      return errorResult("Capture script not found", { captureScript });
    }

    const cmdArgs = [captureScript, mode];

    if (mode === "explore" || mode === "tree") {
      cmdArgs.push(String(args.appBundleId).trim());
    }

    const actions = asInteger(args.actions, null);
    if (mode === "explore" && actions !== null) {
      if (actions < 1 || actions > 1000) {
        return errorResult("actions must be between 1 and 1000", { received: actions });
      }
      cmdArgs.push("--actions", String(actions));
    }

    const duration = asInteger(args.duration, null);
    if (mode === "record" && duration !== null) {
      if (duration < 1 || duration > 3600) {
        return errorResult("duration must be between 1 and 3600 seconds", { received: duration });
      }
      cmdArgs.push("--duration", String(duration));
    }

    const env = {};
    if (typeof args.testEmail === "string" && args.testEmail) {
      env.OCQA_TEST_EMAIL = args.testEmail;
    }
    if (typeof args.testPassword === "string" && args.testPassword) {
      env.OCQA_TEST_PASSWORD = args.testPassword;
    }
    if (args.inputOverrides && typeof args.inputOverrides === "object" && !Array.isArray(args.inputOverrides)) {
      const entries = Object.entries(args.inputOverrides).filter(
        ([k, v]) => typeof k === "string" && typeof v === "string" && k.trim() && v.length > 0
      );
      if (entries.length > 0) {
        const sanitized = Object.fromEntries(entries.map(([k, v]) => [k.trim(), v]));
        env.OCQA_INPUT_OVERRIDES_JSON = JSON.stringify(sanitized);
      }
    }

    const before = new Set(listCaptureRuns(50).map((r) => r.id));
    const result = await runCommand("bash", cmdArgs, {
      cwd: repoRoot,
      env,
      timeoutMs: mode === "explore" ? 30 * 60 * 1000 : 10 * 60 * 1000,
    });
    const after = listCaptureRuns(50);
    const created = after.find((r) => !before.has(r.id));

    const ok = result.code === 0;
    const title = ok ? "📦 Capture complete" : `❌ Capture failed${result.timedOut ? " (timed out)" : ""}`;
    const out = [title];
    if (created) out.push(`\nRun: \`${created.relativePath}\``);
    if (!ok) {
      const tail = (result.stderr || result.stdout || "").trim();
      if (tail) out.push("\n```", tail.slice(-1200), "```");
    }
    return richResult(out.join("\n"), {
      code: result.code,
      ok,
      createdCapture: created || null,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
    });
  }

  if (name === "tapp_parse_markers") {
    let runPath = null;
    if (isNonEmptyString(args.runPath)) {
      runPath = normalizeCapturePath(args.runPath.trim());
      if (!runPath) {
        return errorResult("runPath must be inside captures/", { capturesDir });
      }
    } else if (isNonEmptyString(args.runId)) {
      runPath = normalizeCapturePath(path.join(capturesDir, args.runId.trim()));
    }

    if (!runPath) {
      return errorResult("Provide runId or runPath");
    }

    const markersFilePath = path.join(runPath, "ocqa-markers.txt");
    const parsed = parseOcqaMarkers(markersFilePath);
    if (!parsed) {
      return errorResult("Markers file not found", { markersFilePath });
    }

    const c = parsed.counts || {};
    const screens = Array.isArray(parsed.uniqueScreens) ? parsed.uniqueScreens : [];
    const L = [
      `🧾 Parsed markers from \`${parsed.relativeMarkersFilePath || "ocqa-markers.txt"}\``,
      "",
      `States: **${c.STATE || 0}** · Actions: **${c.ACTION || 0}** · Issues: **${c.ISSUE || 0}** · Transitions: **${c.TRANSITION || 0}**`,
      `Screens: ${screens.length ? screens.slice(0, 8).join(", ") : "none"}${screens.length > 8 ? ` (+${screens.length - 8} more)` : ""}`,
    ];
    return richResult(L.join("\n"), parsed);
  }

  // The journeys this agent's owner owns, and how each one's last check went. Locally that is
  // the repository's committed Flows; with a hosted Studio and a token it is the account's.
  if (name === "tapp_journeys") {
    const { studioConfig, listStudioJourneys, formatJourneyStatus } = await import("./studio-client.js");
    let config = null;
    try { config = studioConfig({ studio: args.studio, token: args.token }); }
    catch (error) { return errorResult(error.message); }
    let journeys = [];
    let where = "";
    if (config) {
      try { journeys = await listStudioJourneys(config); } catch (error) { return errorResult(error.message); }
      where = config.origin;
    } else {
      const { JourneyStore } = await import("./journeys.js");
      const root = workspaceRoot;
      if (fs.existsSync(path.join(root, ".tapp", "flows"))) {
        const { readProductProject } = await import("./product-operations.js");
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
    const failing = journeys.filter((j) => j.status && !j.status.passed);
    const header = journeys.length
      ? `${journeys.length} journey(s) · ${where}${failing.length ? ` — ${failing.length} FAILING` : ""}`
      : `No journeys yet (${where}). Explore an app; when a run gets somewhere, tapp offers to keep it.`;
    return richResult([header, ...journeys.map((j) => `  ${formatJourneyStatus(j)}`)].join("\n"), { where, journeys, failing: failing.length });
  }

  // Replay one journey on a hosted Studio, as the owner, and report the verdict.
  if (name === "tapp_journey_run") {
    const { studioConfig, runStudioJourney } = await import("./studio-client.js");
    let config = null;
    try { config = studioConfig({ studio: args.studio, token: args.token }); }
    catch (error) { return errorResult(error.message); }
    if (!config) return errorResult("`journey` replays on a hosted Studio: pass `studio` + `token` (or set $TAPP_STUDIO/$TAPP_TOKEN). To replay a committed Flow here, use flowPath.");
    const lines = [];
    let result;
    try { result = await runStudioJourney(config, String(args.journey).replace(/\.ya?ml$/i, ""), { onProgress: (line) => lines.push(line) }); }
    catch (error) { return errorResult(error.message); }
    if (result.kind === "self-host") return richResult(`${result.message}`, result);
    const headline = result.passed
      ? `✓ ${result.name} — ${result.executed}/${result.total} steps on ${config.origin}`
      : `✗ ${result.name} — ${result.executed}/${result.total} steps, ${result.failed} failed, on ${config.origin}`;
    return richResult([headline, ...lines.map((line) => `  ${line}`)].join("\n"), result);
  }

  if (name === "tapp_list_captures") {
    const limit = asInteger(args.limit, 10);
    if (limit < 1 || limit > 100) {
      return errorResult("limit must be between 1 and 100", { received: limit });
    }
    const allProjects = args.allProjects === true;
    const { captures, hiddenOtherProjects, hiddenUnknown } = listProjectCaptures(limit, { allProjects });
    const L = [`🗂️ Found **${captures.length}** capture run${captures.length === 1 ? "" : "s"}${allProjects ? " across all projects" : ` for this project (${path.basename(workspaceRoot)})`}`];
    if (captures.length) {
      L.push("");
      for (const c of captures.slice(0, 12)) {
        L.push(`- \`${c.id}\` · ${provenanceLabel(c.provenance)}`);
      }
      if (captures.length > 12) L.push(`- …and ${captures.length - 12} more`);
    }
    if (hiddenOtherProjects || hiddenUnknown) {
      L.push("", `Not shown: ${hiddenOtherProjects} capture(s) from other projects${hiddenUnknown ? ` and ${hiddenUnknown} with no provenance (made before tapp 0.17.25)` : ""}. They are not evidence of this project; pass allProjects:true only when the user asks for historical captures.`);
    }
    return richResult(L.join("\n"), { captures, hiddenOtherProjects, hiddenUnknown, project: path.basename(workspaceRoot) });
  }

  if (name === "tapp_capture_summary") {
    let runPath = null;
    if (isNonEmptyString(args.runPath)) {
      runPath = normalizeCapturePath(args.runPath.trim());
      if (!runPath) {
        return errorResult("runPath must be inside captures/", { capturesDir });
      }
    } else if (isNonEmptyString(args.runId)) {
      runPath = normalizeCapturePath(path.join(capturesDir, args.runId.trim()));
    }

    if (!runPath) {
      return errorResult("Provide runId or runPath");
    }

    const summary = summarizeCapture(runPath);
    if (!summary) {
      return errorResult("Capture not found", { runPath });
    }
    const L = [
      `📁 Capture summary — \`${summary.relativePath}\``,
      "",
      `Screenshots: **${summary.screenshotCount}** · Videos: **${summary.videos.length}** · Markers: **${summary.hasMarkers ? "yes" : "no"}**`,
    ];
    if (summary.videos.length) L.push(`Videos: ${summary.videos.join(", ")}`);
    return richResult(L.join("\n"), summary);
  }

  if (name === "tapp_audit") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    if (!isNonEmptyString(args.url)) return errorResult("url is required");
    try {
      const { auditWebSite } = await import("./web-audit.js");
      const site = await auditWebSite({
        url: args.url,
        pages: asInteger(args.pages, 1),
        delayMs: asInteger(args.delayMs, 1000),
        linkCheckLimit: asInteger(args.linkCheckLimit, 30),
        device: isNonEmptyString(args.device) ? args.device : "",
        viewport: isNonEmptyString(args.viewport) ? args.viewport : "",
        capturesDir: args.capture === false ? "" : capturesDir,
      });
      const findings = site.pages.flatMap((p) => p.findings);
      const c = site.findingCounts;
      const lines = [
        `🔎 Read-only audit of ${site.url} — ${site.pagesAudited} page(s), nothing clicked`,
        findings.length
          ? `${findings.length} defect(s): ${c.critical} critical · ${c.high} high · ${c.medium} medium · ${c.low} low`
          : "✅ Nothing broken observed. Not a pass on behaviour — nothing was exercised.",
        ...findings.slice(0, 25).map((f) => `  ${SEV[f.severity] || "·"} [${f.type}] ${f.title}${f.screen ? ` — on ${f.screen}` : ""}`),
        ...(findings.length > 25 ? [`  … ${findings.length - 25} more in structuredContent`] : []),
        // Not defects: what a person would notice, and what an assistant acting for a customer meets.
        ...(site.observationCount ? [`👀 ${site.observationCount} thing(s) a person would notice — in structuredContent.observations`] : []),
        ...(site.forAssistants?.length ? [`🤖 For assistants (not defects): ${site.forAssistants.length} thing(s) an assistant acting for a customer meets`,
          ...site.forAssistants.slice(0, 10).map((f) => `  🤖 [${f.type}] ${f.title}`)] : []),
        ...(site.robotsBlocked?.length ? [`robots.txt kept ${site.robotsBlocked.length} page(s) out of the crawl`] : []),
        ...(site.capture ? [`📁 ${site.capture.path}`, `📄 ${site.capture.report}`] : []),
        "Next: to exercise the controls (clicks, forms) run tapp_explore — only on an environment you own.",
      ];
      return richResult(lines.join("\n"), site);
    } catch (error) {
      return errorResult(error.message || String(error));
    }
  }

  if (name === "tapp_explore" || name === "tapp_run_qa") { // tapp_run_qa: deprecated alias
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const wantsWeb = isNonEmptyString(args.url);
    const wantsAndroid = isNonEmptyString(args.androidAppId);
    const wantsMac = isNonEmptyString(args.appPath);
    const targets = [wantsWeb, wantsAndroid, wantsMac, isNonEmptyString(args.appBundleId)].filter(Boolean).length;
    if (targets !== 1) {
      return errorResult("Provide exactly one of appBundleId (iOS), androidAppId (Android), url (web), or appPath (Mac app)");
    }
    if (args.watch === true && !wantsWeb) return errorResult("watch is currently available for web exploration only");

    // Both branches call the shared engine (runQaWeb/runQaIos) — the handler only adds
    // MCP concerns: auth, arg validation, and progress notifications.
    const progressToken = request.params && request.params._meta ? request.params._meta.progressToken : undefined;
    const budget = Math.max(1, Math.min(1000, asInteger(args.maxActions, 60)));
    const notifyProgress = (metric) => (p) => {
      if (progressToken === undefined) return;
      const total = p.max || budget;
      server.notification({
        method: "notifications/progress",
        params: { progressToken, progress: p.action || 0, total, message: `🔍 Exploring… ${p.action}/${total} actions · ${p.states} ${metric}` },
      }).catch(() => {});
    };
    if (wantsWeb) {
      const r = await runQaWeb({
        url: args.url,
        maxActions: args.maxActions,
        timeout: args.timeout,
        testEmail: args.testEmail,
        testPassword: args.testPassword,
        baselineFindings: args.baselineFindings,
        watch: args.watch === true,
        device: isNonEmptyString(args.device) ? args.device.trim() : "",
        viewport: isNonEmptyString(args.viewport) ? args.viewport.trim() : "",
        onProgress: notifyProgress("pages reached"),
      });
      if (r.error) return errorResult(r.error, r.details || {});
      return richResult(r.text, r.structured);
    }

    if (wantsAndroid) {
      const r = await runQaAndroid({
        appId: args.androidAppId,
        apkPath: args.apkPath,
        serial: args.androidSerial,
        maxActions: args.maxActions,
        timeout: args.timeout,
        testEmail: args.testEmail,
        testPassword: args.testPassword,
        baselineFindings: args.baselineFindings,
        clearData: args.clearData !== false,
        onProgress: notifyProgress("screens reached"),
      });
      if (r.error) return errorResult(r.error, r.details || {});
      return richResult(r.text, r.structured);
    }

    if (wantsMac) {
      const { resolveMacosApp } = await import("./macos-driver.js");
      const appPath = resolveMacosApp(args.appPath);
      if (process.platform === "darwin" && !appPath) return errorResult(`No Mac app at or named '${args.appPath}'`);
      const r = await runQaMacos({
        appPath: appPath || args.appPath,
        maxActions: args.maxActions,
        timeout: args.timeout,
        testEmail: args.testEmail,
        testPassword: args.testPassword,
        baselineFindings: args.baselineFindings,
        onProgress: notifyProgress("windows reached"),
      });
      if (r.error) return errorResult(r.error, r.details || {});
      return richResult(r.text, r.structured);
    }

    let lastProgress = null;
    const iosProgress = notifyProgress("structural states observed");
    const r = await runQaIos({
      bundleId: String(args.appBundleId).trim(),
      maxActions: args.maxActions,
      timeout: args.timeout,
      args,
      device: isNonEmptyString(args.device) ? args.device.trim() : "",
      onProgress: (p) => {
        lastProgress = p;
        iosProgress(p);
      },
    });
    if (r.error) return errorResult(r.error, { ...(r.details || {}), lastProgress });
    return richResult(r.text, r.structured);
  }

  if (name === "tapp_init") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const operation = String(args.operation || "inspect").toLowerCase();
    if (!["inspect", "write", "refresh", "explore"].includes(operation)) return errorResult("operation must be inspect|write|refresh|explore");
    const projectDir = isNonEmptyString(args.projectDir) ? path.resolve(workspaceRoot, args.projectDir.trim()) : workspaceRoot;
    if (!isInsideDir(workspaceRoot, projectDir) || !fs.existsSync(projectDir)) return errorResult("projectDir must be an existing directory inside the workspace");
    const maxContracts = asInteger(args.maxContracts, 15);
    if (maxContracts < 1 || maxContracts > 50) return errorResult("maxContracts must be between 1 and 50");
    const { initializeProductProject } = await import("./product-operations.js");
    try {
      const outDir = isNonEmptyString(args.outDir) ? args.outDir.trim() : ".tapp";
      const resolvedOut = path.resolve(projectDir, outDir);
      if (!isInsideDir(projectDir, resolvedOut)) return errorResult("outDir must be inside projectDir");
      const selectedPlatform = isNonEmptyString(args.platform) ? args.platform.trim().toLowerCase()
        : isNonEmptyString(args.url) ? "web"
        : isNonEmptyString(args.androidAppId) || isNonEmptyString(args.apkPath) ? "android" : "";
      const progressToken = request.params && request.params._meta ? request.params._meta.progressToken : undefined;
      const budget = Math.max(1, Math.min(1000, asInteger(args.maxActions, 40)));
      const result = await initializeProductProject({
        projectDir, mode: operation, outDir,
        ownedUrl: isNonEmptyString(args.url) ? args.url.trim() : "",
        platform: isNonEmptyString(args.platform) ? args.platform.trim().toLowerCase() : operation === "explore" ? selectedPlatform : "",
        target: isNonEmptyString(args.target) ? args.target.trim() : "",
        bundleId: isNonEmptyString(args.appBundleId) ? args.appBundleId.trim() : "",
        appId: isNonEmptyString(args.androidAppId) ? args.androidAppId.trim() : "",
        apkPath: isNonEmptyString(args.apkPath) ? path.resolve(projectDir, args.apkPath.trim()) : undefined,
        serial: isNonEmptyString(args.androidSerial) ? args.androidSerial.trim() : undefined,
        maxActions: args.maxActions, timeout: args.timeout, maxContracts,
        testEmail: args.testEmail, testPassword: args.testPassword,
        watch: args.watch === true,
        runExploration: runInitExploration,
        onProgress: (progress) => {
          if (progressToken === undefined) return;
          server.notification({ method: "notifications/progress", params: { progressToken, progress: progress.action || 0, total: progress.max || budget, message: `Import exploration · ${progress.states} state(s) reached` } }).catch(() => {});
        },
      });
      const { model, plan, written, exploration, selectedTarget, requirementScope } = result;
      const blocking = (requirementScope?.active || model.requirements).filter((item) => item.severity === "blocking");
      const deferredBlocking = (requirementScope?.deferred || []).filter((item) => item.severity === "blocking");
      const pending = plan.items.filter((item) => item.decision === "pending");
      const selectedLabel = selectedTarget ? ` for ${selectedTarget.platform}:${selectedTarget.name}` : "";
      const deferredLabel = deferredBlocking.length ? ` · ${deferredBlocking.length} setup gap(s) on unselected target(s)` : "";
      const summary = `🧭 Tapp init — ${model.application.name} · ${model.targets.length} target(s) · UI Map ${model.uiMap.status} (${model.uiMap.nodeCount} states/${model.uiMap.edgeCount} transitions) · ${plan.items.length} plan item(s), ${pending.length} pending · ${blocking.length} blocking requirement(s)${selectedLabel}${deferredLabel}${exploration ? ` · real ${exploration.platform} exploration: ${(exploration.findings || []).length} finding(s)${exploration.inconclusive ? " (inconclusive)" : ""}` : ""}`;
      return richResult(summary, { model, plan, selectedTarget, requirementScope, written: written ? { modelPath: written.modelPath, planPath: written.planPath } : null, exploration });
    } catch (error) {
      const detail = error.message || String(error);
      const message = error.details?.reason === "target-selection-required"
        ? detail
        : "Could not initialize Tapp repository artifacts";
      return errorResult(message, { detail, ...(error.details || {}) });
    }
  }

  if (name === "tapp_actor_config") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const operation = String(args.operation || "read").toLowerCase();
    if (!["read", "set"].includes(operation)) return errorResult("operation must be read|set");
    const allowedArguments = new Set(["authToken", "operation", "projectDir", "name", "role", "session", "provisioning", "credentialBindings", "replace"]);
    const unexpectedArguments = Object.keys(args).filter((key) => !allowedArguments.has(key));
    if (unexpectedArguments.length) return errorResult("Unsupported actor configuration fields; credential values are never accepted", { fields: unexpectedArguments });
    const projectDir = isNonEmptyString(args.projectDir) ? path.resolve(workspaceRoot, args.projectDir.trim()) : workspaceRoot;
    if (!isInsideDir(workspaceRoot, projectDir) || !fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) return errorResult("projectDir must be an existing directory inside the workspace");
    const { configureActor, readProjectConfig } = await import("./project-config.js");
    if (operation === "read") {
      const loaded = readProjectConfig(projectDir);
      if (loaded.errors.length) return errorResult("Project actor configuration is invalid", { path: loaded.path, errors: loaded.errors });
      return richResult(`👥 Tapp actors — ${Object.keys(loaded.config.actors || {}).length} configured · credential values are never returned`, { path: loaded.path, exists: loaded.exists, actors: loaded.config.actors || {}, lifecycle: loaded.config.lifecycle || {} });
    }
    if (!isNonEmptyString(args.name)) return errorResult("set requires name");
    const supplied = args.credentialBindings === undefined ? {} : args.credentialBindings;
    if (!supplied || typeof supplied !== "object" || Array.isArray(supplied)) return errorResult("credentialBindings must map credential names to environment-variable names");
    const credentials = Object.fromEntries(Object.entries(supplied).map(([key, env]) => [key, { env }]));
    try {
      const result = configureActor(projectDir, {
        name: args.name.trim(),
        role: isNonEmptyString(args.role) ? args.role.trim() : "",
        session: isNonEmptyString(args.session) ? args.session.trim() : "default",
        provisioning: isNonEmptyString(args.provisioning) ? args.provisioning.trim() : "existing",
        credentials,
        replace: asBoolean(args.replace),
      });
      const { refreshExistingInitArtifacts } = await import("./application-model.js");
      let refreshed = null;
      let refreshWarning = "";
      try { refreshed = await refreshExistingInitArtifacts({ projectDir }); }
      catch (error) { refreshWarning = error.message || String(error); }
      return richResult(
        `✅ Actor '${args.name.trim()}' configured with ${Object.keys(result.actor.credentials).length} environment binding(s); no credential values were accepted or written${refreshed ? " · application model refreshed" : ""}${refreshWarning ? `\n⚠️ Application model refresh failed: ${refreshWarning}` : ""}`,
        { path: result.path, actor: result.actor, modelRefreshed: !!refreshed, ...(refreshed ? { modelPath: refreshed.modelPath, planPath: refreshed.planPath } : {}), ...(refreshWarning ? { refreshWarning } : {}) },
      );
    } catch (error) { return errorResult("Actor not configured", { detail: error.message || String(error) }); }
  }

  if (name === "tapp_release_plan") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const operation = String(args.operation || "read").toLowerCase();
    if (!["read", "review", "generate", "validate", "promote"].includes(operation)) return errorResult("operation must be read|review|generate|validate|promote");
    const planPath = isNonEmptyString(args.planPath) ? path.resolve(workspaceRoot, args.planPath.trim()) : existingProjectArtifactPath(workspaceRoot, "release-plan.json");
    if (!isInsideDir(workspaceRoot, planPath)) return errorResult("planPath must be inside the workspace");
    if (!fs.existsSync(planPath)) return errorResult("Release plan not found", { planPath });
    let plan;
    try { plan = JSON.parse(fs.readFileSync(planPath, "utf8")); }
    catch (error) { return errorResult("Release plan is invalid JSON", { detail: error.message || String(error) }); }
    if (operation === "review") {
      const decisions = { approve: args.approve || [], reject: args.reject || [], defer: args.defer || [] };
      if (![...decisions.approve, ...decisions.reject, ...decisions.defer].length) return errorResult("review requires at least one approve, reject, or defer item");
      const { reviewProductPlan } = await import("./product-operations.js");
      try {
        plan = reviewProductPlan({ projectDir: workspaceRoot, planPath, ...decisions }).plan;
      } catch (error) { return errorResult("Could not review release plan", { detail: error.message || String(error) }); }
    } else if (operation === "generate") {
      const projectDir = isNonEmptyString(args.projectDir) ? path.resolve(workspaceRoot, args.projectDir.trim()) : workspaceRoot;
      if (!isInsideDir(workspaceRoot, projectDir) || !fs.existsSync(projectDir)) return errorResult("projectDir must be an existing directory inside the workspace");
      const { generateProductPlan } = await import("./product-operations.js");
      try {
        const result = await generateProductPlan({ projectDir, planPath });
        plan = result.plan;
        return richResult(`🧩 Proposal drafts — ${result.generatedTasks.length} UI-Map-grounded Task(s) · ${result.generated.length} compile-checked/untrusted contract(s) · ${result.blocked.length} blocked; deterministic real-surface replay remains required`, { plan, planPath, generatedTasks: result.generatedTasks, generated: result.generated, blocked: result.blocked });
      } catch (error) { return errorResult("Could not generate contract drafts", { detail: error.message || String(error) }); }
    } else if (operation === "validate") {
      const projectDir = isNonEmptyString(args.projectDir) ? path.resolve(workspaceRoot, args.projectDir.trim()) : workspaceRoot;
      if (!isInsideDir(workspaceRoot, projectDir) || !fs.existsSync(projectDir)) return errorResult("projectDir must be an existing directory inside the workspace");
      let apkPath = "";
      if (isNonEmptyString(args.apkPath)) {
        apkPath = path.resolve(projectDir, args.apkPath.trim());
        if (!isInsideDir(projectDir, apkPath)) return errorResult("apkPath must remain inside projectDir");
      }
      const { validateProductPlan } = await import("./product-operations.js");
      const progressToken = request.params && request.params._meta ? request.params._meta.progressToken : undefined;
      try {
        const result = await validateProductPlan({
          projectDir, planPath,
          items: Array.isArray(args.items) ? args.items : [],
          platform: isNonEmptyString(args.platform) ? args.platform.trim() : "",
          url: isNonEmptyString(args.url) ? args.url.trim() : "",
          target: isNonEmptyString(args.target) ? args.target.trim() : "",
          bundleId: isNonEmptyString(args.appBundleId) ? args.appBundleId.trim() : "",
          appId: isNonEmptyString(args.androidAppId) ? args.androidAppId.trim() : "",
          apkPath,
          serial: isNonEmptyString(args.androidSerial) ? args.androidSerial.trim() : "",
          timeout: asInteger(args.timeout, 600),
          startWebTarget: startManagedWebTarget,
          stopWebTarget: stopManagedWebTarget,
          onProgress: (entry) => {
            if (progressToken === undefined) return;
            server.notification({ method: "notifications/progress", params: { progressToken, progress: entry.current || 0, total: entry.total || 1, message: entry.text || entry.phase || "Validating release contract" } }).catch(() => {});
          },
        });
        plan = result.plan;
        if (!result.passed) return errorResult("Generated contract validation failed", { result, plan, planPath });
        return richResult(`🔎 Generated contract validation passed — ${result.results.length}/${result.results.length} on ${result.platform}`, { ...result, planPath });
      } catch (error) { return errorResult("Generated contract validation failed", { detail: error.message || String(error), plan, planPath }); }
    } else if (operation === "promote") {
      const projectDir = isNonEmptyString(args.projectDir) ? path.resolve(workspaceRoot, args.projectDir.trim()) : workspaceRoot;
      if (!isInsideDir(workspaceRoot, projectDir) || !fs.existsSync(projectDir)) return errorResult("projectDir must be an existing directory inside the workspace");
      const { promoteProductPlan } = await import("./product-operations.js");
      try {
        const result = await promoteProductPlan({ projectDir, planPath, items: Array.isArray(args.items) ? args.items : [] });
        plan = result.plan;
        return richResult(`📦 Promoted ${result.promotedTasks.length} validated Task(s) and ${result.promotedContracts.length} release contract(s); canonical UI Map coverage updated`, { ...result, planPath });
      } catch (error) { return errorResult("Could not promote validated proposals", { detail: error.message || String(error) }); }
    }
    return richResult(`📋 ${plan.application?.name || "Tapp"} release plan — ${plan.status} · ${(plan.items || []).length} item(s)`, { plan, planPath });
  }

  if (name === "tapp_ci_setup") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const operation = String(args.operation || "inspect").toLowerCase();
    if (!["inspect", "install", "baseline"].includes(operation)) return errorResult("operation must be inspect|install|baseline");
    const projectDir = isNonEmptyString(args.projectDir) ? path.resolve(workspaceRoot, args.projectDir.trim()) : workspaceRoot;
    if (!isInsideDir(workspaceRoot, projectDir) || !fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) return errorResult("projectDir must be an existing directory inside the workspace");
    const modelPath = isNonEmptyString(args.modelPath) ? path.resolve(workspaceRoot, args.modelPath.trim()) : existingProjectArtifactPath(projectDir, "application-model.json");
    if (!isInsideDir(projectDir, modelPath) || !fs.existsSync(modelPath)) return errorResult("Application model not found inside projectDir; run tapp_init first", { modelPath });
    let model;
    try { model = JSON.parse(fs.readFileSync(modelPath, "utf8")); }
    catch (error) { return errorResult("Application model is invalid JSON", { detail: error.message || String(error) }); }
    const { createProductBaseline, installProductCi, prepareProductCi } = await import("./product-operations.js");
    if (operation === "baseline") {
      if (!isNonEmptyString(args.reportPath)) return errorResult("baseline requires reportPath from a successful portable gate");
      const reportPath = path.resolve(workspaceRoot, args.reportPath.trim());
      if (!isInsideDir(workspaceRoot, reportPath) || !fs.existsSync(reportPath)) return errorResult("reportPath must be an existing JSON file inside the workspace");
      let report;
      try { report = JSON.parse(fs.readFileSync(reportPath, "utf8")); }
      catch (error) { return errorResult("Gate report is invalid JSON", { detail: error.message || String(error) }); }
      try {
        const result = createProductBaseline({ projectDir, reportPath, platform: args.platform || "", target: args.target || "", baselinePath: isNonEmptyString(args.baselinePath) ? args.baselinePath.trim() : "", replace: asBoolean(args.replace) });
        return richResult(`✅ Conclusive baseline established — ${result.selectedTarget.platform}:${result.selectedTarget.name} · ${result.validation.screensExplored} states · ${result.validation.suite.contracts} contract(s)`, result);
      } catch (error) { return errorResult("Baseline not written", { detail: error.message || String(error) }); }
    }
    try {
      const actionRef = isNonEmptyString(args.actionRef) ? args.actionRef.trim() : `aarwitz/tapp@v${pkgVersion}`;
      const defaultBranch = isNonEmptyString(args.defaultBranch) ? args.defaultBranch.trim() : "main";
      const rendered = prepareProductCi({ projectDir, modelPath, actionRef, defaultBranch });
      if (operation === "inspect") return richResult(`🧩 CI plan — ${rendered.manifest.targets.length} target job(s) · ${rendered.manifest.unresolved.length} unresolved · read-only`, rendered);
      if (rendered.manifest.unresolved.length && !asBoolean(args.allowUnresolved)) return errorResult("CI workflow not installed because target configuration remains unresolved", { unresolved: rendered.manifest.unresolved, next: "Resolve the application model requirements or explicitly allow an inspect-only draft." });
      const result = installProductCi({ projectDir, modelPath, actionRef, defaultBranch, workflowPath: isNonEmptyString(args.workflowPath) ? args.workflowPath.trim() : ".github/workflows/tapp.yml", manifestPath: isNonEmptyString(args.manifestPath) ? args.manifestPath.trim() : ".tapp/ci.json", replace: asBoolean(args.replace), allowUnresolved: asBoolean(args.allowUnresolved) });
      return richResult(`✅ Reviewable CI gate installed — ${result.manifest.targets.length} target job(s); no commit, push, branch protection, or GitHub resource was created`, result);
    } catch (error) { return errorResult("Could not prepare CI installation", { detail: error.message || String(error) }); }
  }

  if (name === "tapp_ui_map") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const operation = String(args.operation || "read").toLowerCase();
    const resolveRepoFile = (value, fallback = "") => {
      const resolved = path.resolve(workspaceRoot, isNonEmptyString(value) ? value.trim() : fallback);
      return isInsideDir(workspaceRoot, resolved) ? resolved : null;
    };
    const capture = isNonEmptyString(args.captureId) ? listCaptureRuns(200).find((run) => run.id === args.captureId.trim()) : null;
    if (isNonEmptyString(args.captureId) && !capture) return errorResult("Capture not found", { captureId: args.captureId });
    const { buildUiMapFromMarkers, diffUiMaps, mergeUiMaps, validateUiMap, writeUiMap } = await import("./ui-map.js");
    if (operation === "diff") {
      const beforePath = resolveRepoFile(args.beforePath);
      const afterPath = resolveRepoFile(args.afterPath);
      if (!beforePath || !afterPath) return errorResult("beforePath and afterPath must be inside the repo");
      if (!fs.existsSync(beforePath) || !fs.existsSync(afterPath)) return errorResult("UI Map diff input not found", { beforePath, afterPath });
      try {
        const diff = diffUiMaps(JSON.parse(fs.readFileSync(beforePath, "utf8")), JSON.parse(fs.readFileSync(afterPath, "utf8")), { comparableFullSweep: args.comparableFullSweep === true });
        const text = `🗺️ UI Map diff — +${diff.addedNodes.length} states · ${diff.notObservedNodes.length} not observed · +${diff.addedEdges.length} transitions · ${diff.notObservedEdges.length} transitions not observed${diff.comparableFullSweep ? ` · ${diff.lostReachability.length} lost` : "\nAbsence is not classified as lost reachability because comparableFullSweep was not enabled."}`;
        return richResult(text, diff);
      } catch (error) { return errorResult("Could not diff UI Maps", { detail: error.message || String(error) }); }
    }
    if (operation === "build") {
      const markersPath = capture ? path.join(capture.path, "ocqa-markers.txt") : resolveRepoFile(args.markersPath);
      if (!markersPath) return errorResult("markersPath must be inside the repo, or provide captureId");
      if (!fs.existsSync(markersPath)) return errorResult("OCQA markers not found", { markersPath });
      const outPath = isNonEmptyString(args.mapPath) ? resolveRepoFile(args.mapPath) : existingProjectArtifactPath(workspaceRoot, "ui-map.json");
      if (!outPath) return errorResult("mapPath must be inside the repo");
      try {
        const observed = buildUiMapFromMarkers({ markersPath, platform: args.platform || "ios", target: args.target || "", runId: capture?.id || "" });
        const map = fs.existsSync(outPath) && args.replace !== true ? mergeUiMaps(JSON.parse(fs.readFileSync(outPath, "utf8")), observed) : observed;
        writeUiMap(outPath, map);
        const controls = map.nodes.reduce((total, node) => total + node.controls.length, 0);
        return richResult(`🗺️ UI Map updated — ${map.nodes.length} states · ${map.edges.length} transitions · ${controls} semantic controls\n${path.relative(workspaceRoot, outPath)}`, { map, path: outPath });
      } catch (error) { return errorResult("Could not build UI Map", { detail: error.message || String(error) }); }
    }
    if (operation !== "read") return errorResult("operation must be read|build|diff");
    const mapPath = capture ? path.join(capture.path, "ui-map.json") : isNonEmptyString(args.mapPath) ? resolveRepoFile(args.mapPath) : existingProjectArtifactPath(workspaceRoot, "ui-map.json");
    if (!mapPath) return errorResult("mapPath must be inside the repo");
    if (!fs.existsSync(mapPath)) return errorResult("UI Map not found; run QA or operation=build first", { mapPath });
    try {
      const map = JSON.parse(fs.readFileSync(mapPath, "utf8"));
      const errors = validateUiMap(map);
      if (errors.length) return errorResult("Invalid UI Map", { errors, mapPath });
      const controls = map.nodes.reduce((total, node) => total + node.controls.length, 0);
      return richResult(`🗺️ UI Map v${map.schemaVersion} — ${map.nodes.length} states · ${map.edges.length} transitions · ${controls} semantic controls`, { map, path: mapPath });
    } catch (error) { return errorResult("Could not read UI Map", { detail: error.message || String(error) }); }
  }

  if (name === "tapp_task") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const operation = String(args.operation || "validate").toLowerCase();
    if (!["read", "validate", "compile"].includes(operation)) return errorResult("operation must be read|validate|compile");
    const taskPath = isNonEmptyString(args.taskPath) ? path.resolve(workspaceRoot, args.taskPath.trim()) : null;
    if (!taskPath || !isInsideDir(workspaceRoot, taskPath)) return errorResult("taskPath must be inside the workspace");
    if (!fs.existsSync(taskPath)) return errorResult("Task file not found", { taskPath: args.taskPath });
    const { applyTaskCoverage, compileTaskSteps, loadTaskFile, loadTaskRegistry, validateTaskAgainstUiMap } = await import("./task-runtime.js");
    let task;
    try { task = loadTaskFile(taskPath); }
    catch (error) { return errorResult("Invalid Task", { detail: error.message || String(error) }); }
    if (operation === "read") return richResult(`🧩 Task ${task.name} v${task.version}`, { task, path: taskPath });
    let grounding = { errors: [], warnings: [] };
    let groundingMap = null;
    let groundingMapPath = null;
    if (isNonEmptyString(args.mapPath)) {
      const mapPath = path.resolve(workspaceRoot, args.mapPath.trim());
      if (!isInsideDir(workspaceRoot, mapPath)) return errorResult("mapPath must be inside the workspace");
      if (!fs.existsSync(mapPath)) return errorResult("UI Map not found", { mapPath: args.mapPath });
      groundingMapPath = mapPath;
      try {
        groundingMap = JSON.parse(fs.readFileSync(mapPath, "utf8"));
        grounding = validateTaskAgainstUiMap(task, groundingMap, args.platform || "");
      }
      catch (error) { return errorResult("Could not ground Task", { detail: error.message || String(error) }); }
    }
    if (grounding.errors.length) return errorResult("Task is not grounded", grounding);
    if (args.updateMap === true) {
      if (!groundingMap || !groundingMapPath) return errorResult("updateMap requires mapPath");
      fs.writeFileSync(groundingMapPath, JSON.stringify(applyTaskCoverage(groundingMap, task), null, 2) + "\n");
    }
    if (operation === "validate") {
      return richResult(`🧩 Valid Task — ${task.name} v${task.version} · ${(task.coverage?.nodes || []).length} states · ${(task.coverage?.edges || []).length} transitions${grounding.warnings.length ? `\n${grounding.warnings.map((warning) => `⚠️ ${warning}`).join("\n")}` : ""}`, { task, grounding, path: taskPath });
    }
    let registry;
    try {
      registry = loadTaskRegistry({ sourcePath: taskPath });
      if (!registry.has(task.name)) registry.set(task.name, task);
    } catch (error) { return errorResult("Could not load Task registry", { detail: error.message || String(error) }); }
    const vars = {};
    const plan = [];
    let compiled;
    try { compiled = compileTaskSteps({ steps: [{ task: task.name, with: args.inputs || {} }], registry, platform: args.platform || "", flowVars: vars, plan }); }
    catch (error) { return errorResult("Could not compile Task", { detail: error.message || String(error) }); }
    const flow = { name: `Task: ${task.name}`, kind: "flow", platform: args.platform || "", vars: compiled.vars, steps: compiled.steps, taskPlan: compiled.plan };
    let outPath = null;
    if (isNonEmptyString(args.outPath)) {
      outPath = path.resolve(workspaceRoot, args.outPath.trim());
      if (!isInsideDir(workspaceRoot, outPath)) return errorResult("outPath must be inside the workspace");
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(flow, null, 2) + "\n");
    }
    return richResult(`🧩 Compiled ${task.name} into ${flow.steps.length} deterministic Flow steps${outPath ? `\n${path.relative(workspaceRoot, outPath)}` : ""}`, { flow, grounding, path: outPath });
  }

  if (name === "tapp_release_contract") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const operation = String(args.operation || "validate").toLowerCase();
    if (!["read", "validate", "compile", "run"].includes(operation)) return errorResult("operation must be read|validate|compile|run");
    const contractPath = isNonEmptyString(args.contractPath) ? path.resolve(workspaceRoot, args.contractPath.trim()) : null;
    if (!contractPath || !isInsideDir(workspaceRoot, contractPath)) return errorResult("contractPath must be inside the workspace");
    const {
      applyReleaseContractCoverage,
      compileReleaseContract,
      loadReleaseContractFile,
      validateReleaseContractAgainstUiMap,
    } = await import("./release-contract.js");
    let contract;
    try { contract = await loadReleaseContractFile(contractPath); }
    catch (error) { return errorResult("Invalid Release Contract", { detail: error.message || String(error) }); }
    if (operation === "read") return richResult(`📜 ${contract.title} — ${contract.criticality}`, { contract, path: contractPath });
    let grounding = { errors: [], warnings: [] };
    let groundingMap = null;
    let groundingMapPath = null;
    if (isNonEmptyString(args.mapPath)) {
      groundingMapPath = path.resolve(workspaceRoot, args.mapPath.trim());
      if (!isInsideDir(workspaceRoot, groundingMapPath)) return errorResult("mapPath must be inside the workspace");
      if (!fs.existsSync(groundingMapPath)) return errorResult("UI Map not found", { mapPath: args.mapPath });
      try {
        groundingMap = JSON.parse(fs.readFileSync(groundingMapPath, "utf8"));
        grounding = validateReleaseContractAgainstUiMap(contract, groundingMap);
      } catch (error) { return errorResult("Could not ground Release Contract", { detail: error.message || String(error) }); }
    }
    if (grounding.errors.length) return errorResult("Release Contract is not grounded", grounding);
    if (args.updateMap === true) {
      if (!groundingMapPath) return errorResult("updateMap requires mapPath");
      fs.writeFileSync(groundingMapPath, JSON.stringify(applyReleaseContractCoverage(groundingMap, contract), null, 2) + "\n");
    }
    if (operation === "validate") {
      return richResult(`📜 Valid Release Contract — ${contract.title} · ${contract.criticality} · ${Object.keys(contract.actors).length} actor(s) · ${contract.steps.length} business steps${grounding.warnings.length ? `\n${grounding.warnings.map((warning) => `⚠️ ${warning}`).join("\n")}` : ""}`, { contract, grounding, path: contractPath });
    }
    const platform = String(args.platform || (contract.platforms.length === 1 ? contract.platforms[0] : "")).toLowerCase();
    let execution;
    try { execution = compileReleaseContract(contract, { platform, sourcePath: contractPath }); }
    catch (error) { return errorResult("Could not compile Release Contract", { detail: error.message || String(error) }); }
    let outPath = null;
    if (isNonEmptyString(args.outPath)) {
      outPath = path.resolve(workspaceRoot, args.outPath.trim());
      if (!isInsideDir(workspaceRoot, outPath)) return errorResult("outPath must be inside the workspace");
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(execution, null, 2) + "\n");
    }
    if (operation === "compile") {
      return richResult(`📜 Compiled ${contract.name} into ${execution.steps.length} deterministic ${execution.kind === "scenario" ? "Scenario" : "Flow"} steps`, { contract, execution, grounding, path: outPath });
    }
    const flowLog = path.join(os.tmpdir(), `mcp-contract-${Date.now()}.log`);
    const evidenceDir = path.join(capturesDir, `contract-${platform}-${Date.now()}`);
    try {
      if (execution.kind === "scenario") {
        const { runWebScenario } = await import("./scenario-runtime.js");
        await runWebScenario({ scenario: execution, url: isNonEmptyString(args.url) ? args.url.trim() : undefined, logPath: flowLog, screenshotDir: evidenceDir });
      } else if (platform === "web") {
        const { runWebFlow } = await import("./web-flow.js");
        await runWebFlow({ flow: execution, url: isNonEmptyString(args.url) ? args.url.trim() : undefined, logPath: flowLog, screenshotDir: evidenceDir });
      } else if (platform === "android") {
        const { runAndroidFlow } = await import("./android-flow.js");
        await runAndroidFlow({
          flow: execution,
          appId: isNonEmptyString(args.androidAppId) ? args.androidAppId.trim() : execution.app,
          apkPath: isNonEmptyString(args.apkPath) ? path.resolve(args.apkPath) : undefined,
          serial: isNonEmptyString(args.androidSerial) ? args.androidSerial.trim() : undefined,
          logPath: flowLog,
          screenshotDir: evidenceDir,
        });
      } else {
        const prepared = await runCommand("bash", [path.join(scriptsDir, "quick-capture.sh"), "build-harness"], { cwd: repoRoot, timeoutMs: 10 * 60 * 1000 });
        if (prepared.code !== 0) return errorResult("Could not prepare iOS harness", { stderr: prepared.stderr, stdout: prepared.stdout });
        const compiledPath = path.join(os.tmpdir(), `mcp-contract-${Date.now()}.json`);
        fs.writeFileSync(compiledPath, JSON.stringify({ ...execution, app: isNonEmptyString(args.appBundleId) ? args.appBundleId.trim() : execution.app }));
        const run = await runCommand("bash", [path.join(scriptsDir, "run-flow.sh"), compiledPath, isNonEmptyString(args.appBundleId) ? args.appBundleId.trim() : execution.app || ""], { cwd: repoRoot, timeoutMs: 10 * 60 * 1000, env: { ...process.env, FLOW_LOG: flowLog } });
        if (!fs.existsSync(flowLog)) return errorResult("iOS Release Contract produced no evidence", { stderr: run.stderr, stdout: run.stdout });
      }
    } catch (error) { return errorResult("Release Contract failed to start", { detail: error.message || String(error) }); }
    const jsonRes = await runCommand("python3", [path.join(scriptsDir, "flow_lib.py"), "report", "--json", flowLog], { cwd: repoRoot });
    const textRes = await runCommand("python3", [path.join(scriptsDir, "flow_lib.py"), "report", flowLog], { cwd: repoRoot });
    let structured = null;
    try { structured = JSON.parse(jsonRes.stdout.trim()); } catch {}
    return richResult((textRes.stdout || "").trim(), { ...(structured || {}), contract: contract.name, criticality: contract.criticality, platform, evidenceDir });
  }

  if (name === "tapp_pr_plan") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const operation = isNonEmptyString(args.operation) ? args.operation.trim().toLowerCase() : "plan";
    if (!['plan', 'adopt'].includes(operation)) return errorResult("operation must be plan|adopt");
    const projectDir = isNonEmptyString(args.projectDir) ? path.resolve(workspaceRoot, args.projectDir.trim()) : workspaceRoot;
    if (!isInsideDir(workspaceRoot, projectDir)) return errorResult("projectDir must be inside the workspace");
    if (operation === "adopt") {
      if (!isNonEmptyString(args.prPlanPath) || !isNonEmptyString(args.item)) return errorResult("adopt requires prPlanPath and item");
      const prPlanPath = path.resolve(projectDir, args.prPlanPath.trim());
      if (!isInsideDir(workspaceRoot, prPlanPath)) return errorResult("prPlanPath must be inside the workspace");
      const { adoptPrCoverageProposal } = await import("./pr-selection.js");
      try {
        const adopted = adoptPrCoverageProposal({
          projectDir,
          prPlanPath,
          item: args.item.trim(),
          releasePlanPath: isNonEmptyString(args.releasePlanPath) ? args.releasePlanPath.trim() : undefined,
        });
        return richResult(`📥 ${adopted.mode === "reconciled-existing" ? "Reconciled PR evidence into" : "Adopted"} ${adopted.item.name}${adopted.mode === "reconciled-existing" ? ` while preserving decision '${adopted.item.decision}'` : " as a pending release-plan item"}; no Task or contract was generated or trusted`, { path: adopted.path, item: adopted.item, plan: adopted.plan, mode: adopted.mode });
      } catch (error) { return errorResult("Could not adopt PR coverage proposal", { detail: error.message || String(error) }); }
    }
    const validChange = (item) => isNonEmptyString(item) || (item && typeof item === "object" && !Array.isArray(item) && isNonEmptyString(item.filename) &&
      (item.previous_filename === undefined || isNonEmptyString(item.previous_filename)) && (item.patch === undefined || typeof item.patch === "string"));
    if (!Array.isArray(args.changedFiles) || !args.changedFiles.length || args.changedFiles.some((item) => !validChange(item))) {
      return errorResult("changedFiles must be a non-empty array of repository-relative paths or change objects");
    }
    const { buildPrContractPlan } = await import("./pr-selection.js");
    try {
      const plan = await buildPrContractPlan({
        projectDir,
        changedFiles: args.changedFiles,
        platform: isNonEmptyString(args.platform) ? args.platform.trim().toLowerCase() : "",
        mapPath: isNonEmptyString(args.mapPath) ? args.mapPath.trim() : "",
      });
      const summary = `📋 PR contract plan — ${plan.selected.length} selected · ${plan.skipped.length} skipped · ${plan.explorationTargets.length} bounded exploration target(s) · ${plan.uncoveredChangedFiles.length} uncovered changed file(s)` +
        (plan.selected.length ? `\n${plan.selected.map((item) => `✅ ${item.name} (${item.criticality}) — ${item.reasons.map((reason) => reason.type).join(", ")}`).join("\n")}` : "") +
        (plan.uncoveredChangedFiles.length ? `\n${plan.uncoveredChangedFiles.map((file) => `⚠️ uncovered: ${file}`).join("\n")}` : "");
      return richResult(summary, { plan });
    } catch (error) { return errorResult("Could not build PR contract plan", { detail: error.message || String(error) }); }
  }

  if (name === "tapp_flow_run") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;

    // Resolve the flow file: inline `flow` object → temp .json, else repo-relative `flowPath`.
    let flowFile;
    let parsedFlow;
    if (args.flow && typeof args.flow === "object") {
      flowFile = path.join(os.tmpdir(), `mcp-flow-${Date.now()}.json`);
      fs.writeFileSync(flowFile, JSON.stringify(args.flow));
      parsedFlow = args.flow;
    } else if (isNonEmptyString(args.flowPath)) {
      const p = path.resolve(workspaceRoot, args.flowPath.trim());
      if (!isInsideDir(workspaceRoot, p)) return errorResult("flowPath must be inside the workspace");
      if (!fs.existsSync(p)) return errorResult("Flow file not found", { flowPath: args.flowPath });
      flowFile = p;
    } else {
      return errorResult("Provide `flow` (inline) or `flowPath`");
    }

    if (!parsedFlow) {
      const parsed = await runCommand("python3", [path.join(scriptsDir, "flow_lib.py"), "to-json", flowFile], { cwd: repoRoot });
      if (parsed.code !== 0) return errorResult("Could not parse Flow", { stderr: parsed.stderr });
      try { parsedFlow = JSON.parse(parsed.stdout); } catch { return errorResult("Flow parser returned invalid JSON"); }
    }

    const platform = String(
      args.platform || parsedFlow.platform ||
      (args.androidAppId ? "android" : args.appPath ? "macos" : args.url ? "web" : inferFlowPlatform(parsedFlow))
    ).toLowerCase();

    const flowToken = Date.now();
    const flowLog = path.join(os.tmpdir(), `mcp-flow-${flowToken}.log`);
    const evidenceDir = path.join(capturesDir, `flow-${platform}-${flowToken}`);
    const runEnv = { ...process.env, FLOW_LOG: flowLog, TAPP_FLOW_EVIDENCE_DIR: evidenceDir };
    if (isNonEmptyString(args.testEmail)) runEnv.OCQA_TEST_EMAIL = args.testEmail.trim();
    if (isNonEmptyString(args.testPassword)) runEnv.OCQA_TEST_PASSWORD = args.testPassword.trim();
    let storageStatePath = "";
    const resolvedActorName = isNonEmptyString(args.actor) ? args.actor.trim() : isNonEmptyString(parsedFlow.actor) ? parsedFlow.actor.trim() : "";
    if (resolvedActorName) {
      const { readProjectConfig } = await import("./project-config.js");
      const loaded = readProjectConfig(workspaceRoot);
      if (loaded.errors.length) return errorResult(`Invalid ${loaded.relativePath}: ${loaded.errors.join("; ")}`);
      const actor = loaded.config.actors?.[resolvedActorName];
      if (actor) {
        // Actors store env-var NAMES only; resolve values here. Explicit testEmail/testPassword win.
        for (const [credential, argName, envKey] of [["email", "testEmail", "OCQA_TEST_EMAIL"], ["password", "testPassword", "OCQA_TEST_PASSWORD"]]) {
          if (isNonEmptyString(args[argName])) continue;
          const binding = actor.credentials?.[credential];
          if (!binding) continue;
          const value = process.env[binding.env];
          if (!value) return errorResult(`Actor '${resolvedActorName}' binds ${credential} to $${binding.env}, but that environment variable is not set in the MCP server's environment.`);
          runEnv[envKey] = value;
        }
      }
      // Fall back to encrypted ActorStore (storageState + saved credentials) on web when not configured in project.json or to reuse a signed-in session.
      const flowTargetUrl = isNonEmptyString(args.url) ? args.url.trim() : (parsedFlow.url || "");
      let stored = null;
      if (platform === "web" && flowTargetUrl) {
        try {
          const { ActorStore } = await import("./actor-store.js");
          stored = new ActorStore().read(flowTargetUrl, resolvedActorName);
        } catch {}
      }
      if (!actor && !stored && isNonEmptyString(args.actor)) {
        return errorResult(`Actor '${resolvedActorName}' is not configured in ${loaded.relativePath}`, { hint: "Configure it with tapp_plan (action actor_set) / tapp actor set first" });
      }
      if (stored?.credentials?.email && !runEnv.OCQA_TEST_EMAIL) runEnv.OCQA_TEST_EMAIL = stored.credentials.email;
      if (stored?.credentials?.password && !runEnv.OCQA_TEST_PASSWORD) runEnv.OCQA_TEST_PASSWORD = stored.credentials.password;
      if (stored?.session) {
        storageStatePath = path.join(os.tmpdir(), `tapp-flow-state-${flowToken}.json`);
        fs.writeFileSync(storageStatePath, JSON.stringify(stored.session), { mode: 0o600 });
      }
    }
    let run = { stdout: "", stderr: "", code: 0 };
    if (platform === "web") {
      try {
        const { runWebFlow } = await import("./web-flow.js");
        const result = await runWebFlow({
          flow: parsedFlow,
          url: isNonEmptyString(args.url) ? args.url.trim() : undefined,
          logPath: flowLog,
          screenshotDir: evidenceDir,
          ...(storageStatePath ? { storageStatePath } : {}),
          variables: {
            ...(runEnv.OCQA_TEST_EMAIL ? { TEST_EMAIL: runEnv.OCQA_TEST_EMAIL } : {}),
            ...(runEnv.OCQA_TEST_PASSWORD ? { TEST_PASSWORD: runEnv.OCQA_TEST_PASSWORD } : {}),
          },
          // Opt-in, matching scripts/run-web-flow.js rather than inventing a second convention.
          ...(process.env.TAPP_FLOW_RECORD_VIDEO === "1" ? { recordVideoDir: evidenceDir } : {}),
          device: isNonEmptyString(args.device) ? args.device.trim() : "",
          viewport: isNonEmptyString(args.viewport) ? args.viewport.trim() : "",
        });
        run = { ...run, code: result.blocked ? 3 : result.passed ? 0 : 1, evidenceDir };
      } catch (error) {
        return errorResult("Web Flow failed to start", { detail: error.message || String(error) });
      } finally {
        if (storageStatePath) { try { fs.rmSync(storageStatePath, { force: true }); } catch {} }
      }
    } else if (platform === "ios") {
      const cmdArgs = [path.join(scriptsDir, "run-flow.sh"), flowFile];
      if (isNonEmptyString(args.appBundleId)) cmdArgs.push(args.appBundleId.trim());
      run = await runCommand("bash", cmdArgs, { cwd: repoRoot, timeoutMs: 10 * 60 * 1000, env: runEnv });
      if (fs.existsSync(evidenceDir) && fs.readdirSync(evidenceDir).length > 0) run.evidenceDir = evidenceDir;
    } else if (platform === "android") {
      try {
        const { runAndroidFlow } = await import("./android-flow.js");
        const result = await runAndroidFlow({
          flow: parsedFlow,
          appId: isNonEmptyString(args.androidAppId)
            ? args.androidAppId.trim()
            : isNonEmptyString(args.appBundleId) ? args.appBundleId.trim() : undefined,
          apkPath: isNonEmptyString(args.apkPath) ? path.resolve(args.apkPath) : undefined,
          serial: isNonEmptyString(args.androidSerial) ? args.androidSerial.trim() : undefined,
          logPath: flowLog,
          screenshotDir: evidenceDir,
        });
        run = { ...run, code: result.passed ? 0 : 1, evidenceDir };
      } catch (error) {
        return errorResult("Android Flow failed to start", { detail: error.message || String(error) });
      }
    } else if (platform === "macos") {
      if (process.platform !== "darwin") return errorResult("Mac apps can only be driven on a Mac.");
      try {
        const { runMacosFlow } = await import("./macos-flow.js");
        const { resolveMacosApp } = await import("./macos-driver.js");
        const wanted = isNonEmptyString(args.appPath) ? args.appPath : parsedFlow.app;
        const appPath = resolveMacosApp(wanted);
        if (!appPath) return errorResult(wanted ? `No Mac app at or named '${wanted}'` : "A Mac Flow needs `app:` or appPath with the application");
        fs.mkdirSync(evidenceDir, { recursive: true });
        const result = await runMacosFlow({ flow: parsedFlow, appPath, logPath: flowLog, screenshotDir: evidenceDir });
        run = { ...run, code: result.passed ? 0 : 1, evidenceDir };
      } catch (error) {
        return errorResult("Mac Flow failed to start", { detail: error.message || String(error) });
      }
    } else {
      return errorResult("Unsupported Flow platform", { platform });
    }
    if (!fs.existsSync(flowLog)) {
      return errorResult("Flow run produced no log (harness build / launch failure?)", { stderr: run.stderr, stdout: run.stdout });
    }
    // Structured report from the harness markers, plus the scannable text the runner already renders.
    const jsonRes = await runCommand("python3", [path.join(scriptsDir, "flow_lib.py"), "report", "--json", flowLog], { cwd: repoRoot });
    let structured = null;
    try { structured = JSON.parse(jsonRes.stdout.trim()); } catch { /* fall through */ }
    const textRes = await runCommand("python3", [path.join(scriptsDir, "flow_lib.py"), "report", flowLog], { cwd: repoRoot });
    const text = (textRes.stdout || "").trim() || run.stdout;
    const retainedEvidence = run.evidenceDir && fs.existsSync(run.evidenceDir) && fs.readdirSync(run.evidenceDir).length > 0
      ? run.evidenceDir
      : undefined;
    const evidenceText = retainedEvidence
      ? `\n\nEvidence: \`${retainedEvidence}\``
      : "\n\n⚠️ Evidence unavailable — the platform runner did not write any artifacts for this Flow run.";
    return richResult(text + evidenceText, { ...(structured || { raw: run.stdout }), platform, ...(retainedEvidence ? { evidenceDir: retainedEvidence } : {}) });
  }

  if (name === "tapp_scenario_run") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    let scenario;
    if (args.scenario && typeof args.scenario === "object") {
      scenario = args.scenario;
    } else if (isNonEmptyString(args.scenarioPath)) {
      const scenarioFile = path.resolve(workspaceRoot, args.scenarioPath.trim());
      if (!isInsideDir(workspaceRoot, scenarioFile)) return errorResult("scenarioPath must be inside the workspace");
      if (!fs.existsSync(scenarioFile)) return errorResult("Scenario file not found", { scenarioPath: args.scenarioPath });
      try {
        const { loadScenarioFile } = await import("./scenario-runtime.js");
        scenario = loadScenarioFile(scenarioFile);
      } catch (error) {
        return errorResult("Could not parse Scenario", { detail: error.message || String(error) });
      }
    } else {
      return errorResult("Provide `scenario` (inline) or `scenarioPath`");
    }
    const flowLog = path.join(os.tmpdir(), `mcp-scenario-${Date.now()}.log`);
    const evidenceDir = path.join(capturesDir, `scenario-web-${Date.now()}`);
    try {
      const { runWebScenario } = await import("./scenario-runtime.js");
      await runWebScenario({
        scenario,
        url: isNonEmptyString(args.url) ? args.url.trim() : undefined,
        variables: args.variables && typeof args.variables === "object" ? args.variables : {},
        logPath: flowLog,
        screenshotDir: evidenceDir,
      });
    } catch (error) {
      return errorResult("Scenario failed to start", { detail: error.message || String(error) });
    }
    const jsonRes = await runCommand("python3", [path.join(scriptsDir, "flow_lib.py"), "report", "--json", flowLog], { cwd: repoRoot });
    const textRes = await runCommand("python3", [path.join(scriptsDir, "flow_lib.py"), "report", flowLog], { cwd: repoRoot });
    let structured = null;
    try { structured = JSON.parse(jsonRes.stdout.trim()); } catch { /* raw evidence remains available */ }
    return richResult((textRes.stdout || "").trim(), { ...(structured || {}), platform: "web", evidenceDir });
  }

  if (name === "tapp_flow_generate") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    if (!isNonEmptyString(args.goal)) return errorResult("goal is required");
    if (!isNonEmptyString(args.appBundleId)) return errorResult("appBundleId is required");
    const backend = resolveModelBackend();
    if (!backend) return errorResult("AI-generate needs a model backend — sign in with ChatGPT in the Studio (tapp app), or set TAPP_SUBSCRIPTION_TOKEN or ANTHROPIC_API_KEY.");
    const bundleId = args.appBundleId.trim();

    // 1) Grounding: reuse a capture's markers, else explore the app to build a screen/control map.
    let markersText = "";
    if (isNonEmptyString(args.captureId)) {
      const p = normalizeCapturePath(path.join(capturesDir, args.captureId.trim()));
      const mf = p && path.join(p, "ocqa-markers.txt");
      if (mf && fs.existsSync(mf)) markersText = fs.readFileSync(mf, "utf8");
      else return errorResult("captureId has no markers", { captureId: args.captureId });
    } else {
      const actions = Math.max(5, Math.min(200, asInteger(args.maxActions, 35)));
      const { created } = await runExploreStreaming(bundleId, actions, 400, explorationEnvFromArgs(args), () => {});
      if (!created) return errorResult("Could not explore the app to build grounding (is it installed on a booted sim?)");
      markersText = fs.readFileSync(path.join(created.path, "ocqa-markers.txt"), "utf8");
    }
    const grounding = buildAppGrounding(markersText);
    if (grounding.screens.length === 0) return errorResult("No screens observed — the app may not have launched or is behind a wall. Try running QA/login first.");

    // 2) Author the flow from the goal, grounded in the observed screens.
    const userText = `${renderGroundingForPrompt(grounding)}\n\nGOAL: ${args.goal.trim()}\n\nEmit the Flow as JSON now.`;
    const mres = await callModel(backend, { system: FLOW_AUTHOR_SYSTEM, userText, maxTokens: 1500 });
    if (mres.error) return errorResult("Model call failed", { detail: mres.error });
    const parsed = parseGeneratedFlow(mres.text);
    if (!parsed) return errorResult("Model did not return a valid Flow", { raw: mres.text.slice(0, 500) });

    // 3) Ground-check + write as an UNTRUSTED PROPOSAL (ADR-0005 decision 8: AI-generated work lands
    //    as a draft under .tapp/proposals/, requires real-target replay + explicit human promotion,
    //    and only then enters .tapp/flows/ where CI depends on it — never a direct write).
    const ungrounded = ungroundedScreens(parsed.steps, grounding);
    const flow = { name: args.name || parsed.name, app: bundleId, steps: parsed.steps };
    const slug = flow.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "generated-flow";
    const dir = path.join(workspaceRoot, ".tapp", "proposals", "flows");
    fs.mkdirSync(dir, { recursive: true });
    const outPath = path.join(dir, `${slug}.yml`);
    const promotedPath = path.join(".tapp", "flows", `${slug}.yml`);
    const yamlRes = await runCommand("python3", [path.join(scriptsDir, "flow_lib.py"), "to-yaml", JSON.stringify(flow)], { cwd: repoRoot });
    const yaml = (yamlRes.stdout || "").trim();
    if (!yaml) return errorResult("Failed to render flow YAML", { stderr: yamlRes.stderr });
    fs.writeFileSync(outPath, yaml + "\n");
    const rel = path.relative(workspaceRoot, outPath);

    const L = [`🤖 Generated a flow **proposal** **${flow.name}** from your goal → \`${rel}\``];
    L.push(`⚠️ This is an **untrusted draft**, not a committed test. Grounded in ${grounding.screens.length} observed screen(s). ${ungrounded.length ? `⚠️ references unobserved: ${ungrounded.join(", ")} — review before relying on it.` : "All referenced screens were observed."}`);
    L.push(`**Review → replay → promote:** review it, replay it against the real app, and only then promote it (move to \`${promotedPath}\`) so CI can depend on it.`);
    L.push("", "```yaml", yaml, "```");

    // 4) Optionally replay it now.
    if (args.run === true) {
      const flowLog = path.join(os.tmpdir(), `mcp-gen-${Date.now()}.log`);
      const runEnv = { ...process.env, FLOW_LOG: flowLog };
      if (isNonEmptyString(args.testEmail)) runEnv.OCQA_TEST_EMAIL = args.testEmail.trim();
      if (isNonEmptyString(args.testPassword)) runEnv.OCQA_TEST_PASSWORD = args.testPassword.trim();
      await runCommand("bash", [path.join(scriptsDir, "run-flow.sh"), outPath, bundleId], { cwd: repoRoot, timeoutMs: 10 * 60 * 1000, env: runEnv });
      if (fs.existsSync(flowLog)) {
        const rep = await runCommand("python3", [path.join(scriptsDir, "flow_lib.py"), "report", flowLog], { cwd: repoRoot });
        L.push("", "---", "", (rep.stdout || "").trim());
      }
    } else {
      L.push("", `Replay the proposal: \`tapp_run\` with \`flowPath: "${rel}"\`. After it passes, promote it to \`.tapp/flows/\`.`);
    }
    return richResult(L.join("\n"), { path: rel, proposal: true, promotePath: promotedPath, flow, groundedScreens: grounding.screens.length, ungrounded });
  }

  if (name === "tapp_ui_tree") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const wantsAndroid = isNonEmptyString(args.androidAppId);
    const wantsIos = isNonEmptyString(args.appBundleId);
    if (wantsAndroid && wantsIos) return errorResult("Provide appBundleId or androidAppId, not both");
    if (wantsAndroid) {
      try {
        const { AndroidDriver } = await import("./android-driver.js");
        const driver = new AndroidDriver({ appId: args.androidAppId.trim(), serial: args.androidSerial });
        await driver.ensureDevice();
        const snap = await driver.snapshot();
        return richResult(formatScreen(snap.screenTitle, snap.elements), { screenTitle: snap.screenTitle, elementCount: snap.elements.length, elements: snap.elements, platform: "android" });
      } catch (error) { return errorResult(error.message || String(error)); }
    }
    if (!isNonEmptyString(args.appBundleId)) return errorResult("appBundleId or androidAppId is required");

    const r = await captureUiTree(String(args.appBundleId).trim());
    if (r.error) return errorResult(r.error, r.details || {});
    return richResult(formatScreen(r.screenTitle, r.elements), {
      screenTitle: r.screenTitle,
      elementCount: r.elements.length,
      elements: r.elements,
      capture: r.capture,
    });
  }

  if (name === "tapp_screenshot") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    if (activeSession?.platform === "android") {
      try {
        const data = await activeSession.driver.screenshot();
        return { content: [
          { type: "text", text: `📸 Captured current Android screen — image/png, ~${Math.round(data.length / 1024)}KB` },
          { type: "image", data: data.toString("base64"), mimeType: "image/png" },
        ] };
      } catch (error) { return errorResult(error.message || String(error)); }
    }
    const maxWidth = Math.max(200, Math.min(1400, asInteger(args.maxWidth, 700)));
    const img = await captureScreenshotImage(maxWidth);
    if (img.error) return errorResult(img.error, { stderr: img.stderr });
    return {
      content: [
        { type: "text", text: `📸 Captured current screen — ${img.mimeType}, ~${Math.round(img.bytes / 1024)}KB` },
        { type: "image", data: img.data, mimeType: img.mimeType },
      ],
    };
  }

  if (name === "tapp_open_app") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const wantsAndroid = isNonEmptyString(args.androidAppId);
    const wantsIos = isNonEmptyString(args.appBundleId);
    if (wantsAndroid === wantsIos) return errorResult("Provide exactly one of appBundleId or androidAppId");
    if (wantsAndroid) {
      try {
        const { AndroidDriver } = await import("./android-driver.js");
        const appId = args.androidAppId.trim();
        const driver = new AndroidDriver({ appId, serial: args.androidSerial });
        await driver.ensureDevice();
        if (isNonEmptyString(args.apkPath)) await driver.install(path.resolve(args.apkPath));
        const snap = await driver.launch({ clearData: args.clearData === true });
        const data = await driver.screenshot();
        return {
          content: [
            { type: "text", text: `🚀 Launched \`${appId}\` (Android)\n\n` + formatScreen(snap.screenTitle, snap.elements) },
            { type: "image", data: data.toString("base64"), mimeType: "image/png" },
          ],
          structuredContent: { platform: "android", screenTitle: snap.screenTitle, elementCount: snap.elements.length, elements: snap.elements },
        };
      } catch (error) {
        return errorResult(error.message || String(error));
      }
    }
    const maxWidth = Math.max(200, Math.min(1400, asInteger(args.maxWidth, 700)));
    const r = await openApp(String(args.appBundleId).trim(), explorationEnvFromArgs(args), maxWidth, { device: isNonEmptyString(args.device) ? args.device.trim() : "" });
    if (r.error) return errorResult(r.error, r.details || {});
    const content = [];
    content.push({ type: "text", text: `🚀 Launched \`${String(args.appBundleId).trim()}\`\n\n` + formatScreen(r.screenTitle, r.elements) });
    if (r.img && !r.img.error) content.push({ type: "image", data: r.img.data, mimeType: r.img.mimeType });
    return { content, structuredContent: { screenTitle: r.screenTitle, elementCount: r.elements.length, elements: r.elements } };
  }

  if (name === "tapp_list_simulators") {
    const sims = await listSimulators();
    const list = sims.simulators || [];
    const booted = (sims.booted || []).map((s) => s.name);
    const L = [`### 📱 ${list.length} simulator${list.length === 1 ? "" : "s"}${booted.length ? ` · ${booted.length} booted` : ""}`, ""];
    for (const s of list.slice(0, 20)) {
      L.push(`- ${s.booted ? "🟢" : "⚪️"} **${s.name}** — ${s.runtime || "?"}${s.booted ? " · **booted**" : ""}  \`${s.udid}\``);
    }
    if (!booted.length) L.push("", "No simulator booted — `tapp_build (action boot)` to start one before QA.");
    return richResult(L.join("\n"), sims);
  }

  if (name === "tapp_boot_simulator") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;

    const target = isNonEmptyString(args.udid) ? args.udid.trim() : isNonEmptyString(args.name) ? args.name.trim() : "";
    if (!target) return errorResult("Provide udid or name");

    const res = await runCommand("xcrun", ["simctl", "boot", target], { timeoutMs: 2 * 60 * 1000 });
    const alreadyBooted = (res.stderr || "").includes("current state: Booted");
    const ok = res.code === 0 || alreadyBooted;
    if (ok) {
      await runCommand("xcrun", ["simctl", "bootstatus", target], { timeoutMs: 2 * 60 * 1000 });
    }
    if (ok) {
      const t = alreadyBooted ? "already booted" : "booted";
      return richResult(`📱 Simulator ${t}: \`${target}\``, { ok, target, alreadyBooted, code: res.code });
    }
    return richResult(`❌ Could not boot simulator \`${target}\``, { ok, target, alreadyBooted, code: res.code, stderr: res.stderr });
  }

  if (name === "tapp_install_app") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const scheme = isNonEmptyString(args.scheme) ? args.scheme.trim() : "";
    if (!scheme) return errorResult("scheme is required");
    const project = isNonEmptyString(args.project) ? args.project.trim() : "";
    const workspace = isNonEmptyString(args.workspace) ? args.workspace.trim() : "";
    if (!project && !workspace) return errorResult("Provide project or workspace");
    const configuration = isNonEmptyString(args.configuration) ? args.configuration.trim() : "Debug";
    const sims = await listSimulators();
    const booted = (sims.booted || [])[0];
    if (!booted) return errorResult("No booted simulator. Call tapp_build (action boot) first.");
    const target = workspace || project;
    if (!fs.existsSync(target)) return errorResult("Project/workspace path not found", { target });

    const derived = `/tmp/tapp-target-${scheme.replace(/[^a-zA-Z0-9]/g, "")}`;
    const buildArgs = [
      "build",
      workspace ? "-workspace" : "-project", target,
      "-scheme", scheme,
      "-configuration", configuration,
      "-destination", `platform=iOS Simulator,id=${booted.udid}`,
      "-derivedDataPath", derived,
      "-sdk", "iphonesimulator",
    ];
    const build = await runCommand("xcodebuild", buildArgs, { cwd: path.dirname(target), timeoutMs: 25 * 60 * 1000 });
    if (build.code !== 0) return errorResult("Build failed", { stderr: (build.stderr || build.stdout || "").slice(-3000) });

    const productsDir = path.join(derived, "Build/Products", `${configuration}-iphonesimulator`);
    const app = fs.existsSync(productsDir) ? fs.readdirSync(productsDir).find((f) => f.endsWith(".app")) : null;
    if (!app) return errorResult("Built .app not found after build", { productsDir });
    const appPath = path.join(productsDir, app);
    // Clean install by default: uninstall first so the app's data + keychain-backed session are
    // cleared. Installing OVER an existing app leaves stale keychain items that Firebase Auth (etc.)
    // can't access ("An error occurred when accessing the keychain") and starts in a half-signed-in
    // state — a clean uninstall gives a fresh signed-out app. Opt out with cleanInstall:false.
    const cleanInstall = args.cleanInstall !== false;
    const bidRes = await runCommand("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleIdentifier", path.join(appPath, "Info.plist")]);
    const bundleId = (bidRes.stdout || "").trim();
    if (cleanInstall && bundleId) {
      await runCommand("xcrun", ["simctl", "terminate", booted.udid, bundleId], { timeoutMs: 30_000 });
      await runCommand("xcrun", ["simctl", "uninstall", booted.udid, bundleId], { timeoutMs: 60_000 });
    }
    const inst = await runCommand("xcrun", ["simctl", "install", booted.udid, appPath], { timeoutMs: 3 * 60 * 1000 });
    if (inst.code !== 0) return errorResult("Install failed", { stderr: inst.stderr });
    const L = [
      `✅ Installed app on **${booted.name}**`,
      "",
      `Bundle: \`${bundleId || "(unknown)"}\``,
      `App: \`${appPath}\``,
      `DerivedData: \`${derived}\``,
    ];
    if (cleanInstall) L.push("Mode: clean install");
    return richResult(L.join("\n"), { ok: true, installed: appPath, bundleId: bundleId || undefined, cleanInstall, simulator: booted.name, derivedDataPath: derived });
  }

  if (name === "tapp_session_start") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const ios = isNonEmptyString(args.appBundleId);
    const android = isNonEmptyString(args.androidAppId);
    const web = isNonEmptyString(args.url);
    if ([ios, android, web].filter(Boolean).length > 1) return errorResult("Provide at most one of appBundleId, androidAppId, or url");
    const managedWeb = !ios && !android && !web;
    let target = ios ? args.appBundleId.trim() : android ? args.androidAppId.trim() : web ? args.url.trim() : "managed web target";
    let focusProjectDir = workspaceRoot;
    if (isNonEmptyString(args.focus) || managedWeb) {
      try { focusProjectDir = fs.realpathSync(path.resolve(workspaceRoot, isNonEmptyString(args.projectDir) ? args.projectDir.trim() : ".")); }
      catch { return errorResult("projectDir must be an existing directory inside the workspace"); }
      if (!isInsideDir(workspaceRoot, focusProjectDir) || !fs.statSync(focusProjectDir).isDirectory()) return errorResult("projectDir must be an existing directory inside the workspace");
    }
    const r = ios
      ? await startSession(target, explorationEnvFromArgs(args), { device: isNonEmptyString(args.device) ? args.device.trim() : "" })
      : android
        ? await startAndroidSession(target, { serial: args.androidSerial, apkPath: args.apkPath, clearData: args.clearData !== false, testEmail: args.testEmail, testPassword: args.testPassword })
        : web
          ? await startWebSession(target, { testEmail:args.testEmail, testPassword:args.testPassword, device:isNonEmptyString(args.device) ? args.device.trim() : "", viewport:isNonEmptyString(args.viewport) ? args.viewport.trim() : "", actor: isNonEmptyString(args.actor) ? args.actor.trim() : "default" })
          : await startManagedWebInteractiveSession({
              projectDir:focusProjectDir,
              requestedTarget:isNonEmptyString(args.target) ? args.target.trim() : "",
              testEmail:args.testEmail,
              testPassword:args.testPassword,
            });
    if (r.error) return errorResult(r.error, r.details || {});
function sessionMapBriefing({ projectDir, platform, target = "" } = {}) {
  const candidates = [];
  if (projectDir) {
    const repoMap = existingProjectArtifactPath(projectDir, "ui-map.json");
    if (fs.existsSync(repoMap)) candidates.push(repoMap);
  }
  try {
    const recent = listProjectCaptures(projectDir || workspaceRoot, 10);
    for (const run of recent) {
      const captureMap = path.join(run.path, "ui-map.json");
      if (fs.existsSync(captureMap)) { candidates.push(captureMap); break; }
    }
  } catch {}
  for (const mapFile of candidates) {
    try {
      const map = JSON.parse(fs.readFileSync(mapFile, "utf8"));
      const nodes = (map?.nodes || []).filter((n) => !platform || !(n.platforms || []).length || n.platforms.includes(platform));
      if (!nodes.length) continue;
      const routes = nodes.slice(0, 16).map((n) => {
        const route = (n.routes || []).find((r) => r.platform === "web")?.path || "";
        return route ? `${n.name} (${route})` : n.name;
      });
      const more = nodes.length > routes.length ? ` …+${nodes.length - routes.length} more` : "";
      const text = `🗺️ Known UI Map (${nodes.length} screens, ${(map.edges || []).length} transitions): ${routes.join(" · ")}${more}`;
      return { text, mapPath: mapFile, nodeCount: nodes.length, knownScreens: routes };
    } catch {}
  }
  return null;
}

    if (managedWeb) target = r.url || r.managedRuntime?.url || target;
    let focused = null;
    if (isNonEmptyString(args.focus)) {
      try {
        // Authenticate before focusing when credentials were supplied and the app opened on a login wall.
        if (activeSession?.platform === "web" && activeSession.creds?.email && activeSession.creds?.password) {
          const hasPw = await activeSession.page?.locator("input[type=password]:visible").count().catch(() => 0);
          if (hasPw > 0) await sessionAct({ action: "login" });
        }
        const briefing = sessionMapBriefing({ projectDir: focusProjectDir, platform: ios ? "ios" : android ? "android" : "web", target });
        focused = await focusInteractiveSession({
          projectDir: focusProjectDir,
          query: args.focus.trim(),
          platform: ios ? "ios" : android ? "android" : "web",
          mapPath: isNonEmptyString(args.mapPath) ? args.mapPath.trim() : (briefing?.mapPath || ""),
        });
      } catch (error) {
        await endSession();
        return errorResult("Could not focus the requested UI surface", { detail:error.message || String(error) });
      }
    }
    const platformLabel = ios ? "iOS" : android ? "Android" : "web";
    const mapBrief = sessionMapBriefing({ projectDir: focusProjectDir, platform: ios ? "ios" : android ? "android" : "web", target });
    const screen = projectSessionScreen(activeSession, focused || r, { forceFull: true });
    const briefLine = mapBrief ? `\n\n${mapBrief.text}` : "";
    const text = focused
      ? `🎬 Session started — \`${target}\` (${platformLabel})\n\n${(await import("./focused-navigation.js")).focusedTargetSummary(focused)}\n\n${formatScreen(screen.screenTitle, screen.elements)}${briefLine}`
      : `🎬 Session started — \`${target}\` (${platformLabel})\n\n${formatScreen(screen.screenTitle, screen.elements)}${briefLine}\n\nDrive it with \`tapp_session\` (\`steps\`, \`script\`, or individual acts) or \`tapp_explore (goal)\`.`;
    // Return the final focused screen once. Previously this duplicated the complete native tree
    // inside `focus` and at top level, and retained the pre-focus web URL at top level.
    const { elements: _rawStartEls, ...rMeta } = r;
    const structured = focused
      ? { ok:true, platform:ios ? "ios" : android ? "android" : "web", ...screen, focus:focusMetadata(focused), ...(mapBrief ? { knownScreens: mapBrief.knownScreens } : {}) }
      : { ...rMeta, ...screen, ...(mapBrief ? { knownScreens: mapBrief.knownScreens } : {}) };
    const result = richResult(text, structured);
    if (focused?.execution?.status === "failed") result.isError = true;
    return result;
  }

  if (name === "tapp_focus") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    if (!isNonEmptyString(args.query)) return errorResult("query is required");
    let projectDir;
    try { projectDir = fs.realpathSync(path.resolve(workspaceRoot, isNonEmptyString(args.projectDir) ? args.projectDir.trim() : ".")); }
    catch { return errorResult("projectDir must be an existing directory inside the workspace"); }
    if (!isInsideDir(workspaceRoot, projectDir) || !fs.statSync(projectDir).isDirectory()) return errorResult("projectDir must be an existing directory inside the workspace");
    try {
      const result = await focusInteractiveSession({
        projectDir, query:args.query.trim(), platform:isNonEmptyString(args.platform) ? args.platform.trim() : "",
        mapPath:isNonEmptyString(args.mapPath) ? args.mapPath.trim() : "",
      });
      const { focusedTargetSummary } = await import("./focused-navigation.js");
      const execution = result.execution?.status === "reached"
        ? `\n\n⚡ Reached in ${(result.execution.steps || []).length} route action(s).\n\n${formatScreen(result.screenTitle, agentFacingElements(result.elements))}`
        : result.execution?.status === "failed" ? `\n\n⚠️ Route execution stopped: ${result.execution.reason}` : "";
      const response = richResult(focusedTargetSummary(result) + execution, { ...result, ...agentScreenProjection(result) });
      if (result.execution?.status === "failed") response.isError = true;
      return response;
    } catch (error) { return errorResult("Could not focus the requested UI surface", { detail:error.message || String(error) }); }
  }

  if (name === "tapp_session_act") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const action = isNonEmptyString(args.action) ? args.action.trim().toLowerCase() : "";
    const allowed = new Set(["tap", "type", "swipe", "back", "wait", "tree", "screenshot", "login", "open_url", "select", "press", "steps", ...WEB_INSPECT_ACTIONS]);
    if (!allowed.has(action)) return errorResult("Invalid action", { allowed: Array.from(allowed), received: args.action ?? null });
    const cmd = { action };
    if (isNonEmptyString(args.id)) cmd.id = args.id.trim();
    if (typeof args.x === "number") cmd.x = args.x;
    if (typeof args.y === "number") cmd.y = args.y;
    if (typeof args.text === "string") cmd.text = args.text;
    if (isNonEmptyString(args.direction)) cmd.direction = args.direction.trim();
    if (isNonEmptyString(args.label)) cmd.label = args.label.trim();
    for (const key of ["url", "query", "file", "method", "script", "key"]) if (isNonEmptyString(args[key])) cmd[key] = args[key].trim();
    for (const key of ["from", "lines", "times"]) if (args[key] !== undefined && args[key] !== null && args[key] !== "" && Number.isFinite(Number(args[key]))) cmd[key] = Number(args[key]);
    if (args.all === true) cmd.all = true;
    if (args.body !== undefined) cmd.body = args.body;
    if (Array.isArray(args.steps)) cmd.steps = args.steps;
    if (args.headers && typeof args.headers === "object") cmd.headers = args.headers;
    if (action === "login") {
      if (isNonEmptyString(args.email)) cmd.email = args.email.trim();
      if (isNonEmptyString(args.password)) cmd.password = args.password;
      if (isNonEmptyString(args.actor)) {
        try {
          const { resolveActorCredentials } = await import("./project-config.js");
          Object.assign(cmd, resolveActorCredentials(workspaceRoot, { actor: args.actor.trim(), email: cmd.email, password: cmd.password }));
        } catch (error) { return errorResult(error.message); }
      }
    }
    if (action === "wait") cmd.timeoutMs = Math.max(500, Math.min(60_000, asInteger(args.timeoutMs, 5000)));
    let reqSession = activeSession;
    if (isNonEmptyString(args.actor)) {
      const resolved = resolveActorSession(args.actor);
      if (resolved) reqSession = resolved;
      else if (action !== "login") return errorResult(`No active session for actor '${args.actor.trim()}'. Start it with tapp_session { action: "start", actor: "${args.actor.trim()}", url: "..." }.`);
    }
    const r = await sessionAct(cmd, reqSession);
    if (r.error) return errorResult(r.error);
    const actorTag = reqSession?.actor && reqSession.actor !== "default" ? reqSession.actor : undefined;
    const anomalies = drainSessionDiagnostics(reqSession?.diagnostics);
    const anomalyNote = anomalies.length ? `\n\n⚠️ Since last act: ${anomalies.join(" · ")}` : "";
    // Action-word recap: what was done → where we are now.
    if (WEB_INSPECT_ACTIONS.includes(action)) {
      const what = { source: cmd.file ? `📜 Read \`${cmd.file}\`` : cmd.query ? `📜 Searched the site's code for \`${cmd.query}\`` : "📜 The site's code", network: "📡 Network", text: cmd.query ? `📄 Page text with \`${cmd.query}\`` : "📄 Page text", request: `📨 ${String(cmd.method || "GET").toUpperCase()} \`${cmd.url}\``, script: "🎭 Ran a script", evaluate: "🧪 Evaluated in the page" }[action];
      const body = r.status === "ok" ? String(r.data ?? "") : `⚠️ ${r.status}${r.detail ? ` — ${r.detail}` : ""}${r.data ? `\n\nBefore it stopped:\n${r.data}` : ""}`;
      // Return inspect output once in content[0].text (no duplicate structuredContent.data).
      const out = { content: [{ type: "text", text: `${what}${actorTag ? ` [${actorTag}]` : ""}\n\n${body}${anomalyNote}\n\n(on **${r.screenTitle || "Unknown"}** · ${r.url || ""})` }] };
      if (r.status !== "ok") out.isError = true;
      return out;
    }
    if (action === "steps") {
      const okRun = r.status === "ok";
      const screen = projectSessionScreen(reqSession, r);
      const removedNote = screen.removedCount ? `, ${screen.removedCount} removed` : "";
      const screenSummary = screen.delta
        ? `🌳 On **${screen.screenTitle || "Unknown"}** — ${screen.elements.length} changed${removedNote} (${screen.unchangedCount} unchanged)` + (screen.elements.length ? `\n\n${formatScreen(screen.screenTitle, screen.elements)}` : "")
        : formatScreen(screen.screenTitle, screen.elements);
      const out = richResult(
        `🧩 Ran ${cmd.steps.length} step(s)${actorTag ? ` [${actorTag}]` : ""} — ${okRun ? "all passed" : r.status === "usage" ? `⚠️ ${r.detail}` : "⚠️ stopped at the first failure"}\n\n${r.data || ""}${anomalyNote}\n\nNow on **${r.screenTitle || "Unknown"}** · ${r.url || ""}\n\n${screenSummary}` + (typeof r.recordedSteps === "number" ? `\n\n🔴 Recording — ${r.recordedSteps} step(s).` : ""),
        { status: r.status, detail: r.detail, data: r.data, recordedSteps: r.recordedSteps, ...(actorTag ? { actor: actorTag } : {}), ...screen, ...(anomalies.length ? { anomalies } : {}) },
      );
      if (!okRun) out.isError = true;
      return out;
    }
    const tgt = cmd.id || cmd.label || cmd.url || cmd.key || cmd.text || cmd.direction || "";
    const verb = { tap: "👆 Tapped", type: "⌨️ Typed", swipe: "↔️ Swiped", back: "◀️ Went back", open_url: "🔗 Opened", select: "🔽 Chose in", press: "⌨️ Pressed", wait: "⏳ Waited for", tree: "🌳 Inspected", screenshot: "📸 Captured", login: "🔐 Signed in" }[action] || action;
    const ok = r.status === "ok";
    // For `type`, say WHERE the text landed and never echo the text itself (it may be a password).
    const did = r.status === "refused"
      ? `🚫 Did not press \`${tgt || "that control"}\``
      : action === "type"
      ? ok ? `⌨️ Typed into \`${r.typedInto || cmd.id || "focused field"}\`` : `⌨️ Type \`${cmd.id || "?"}\``
      : action === "login"
      ? ok ? "🔐 Signed in" : "🔐 Sign-in"
      : tgt ? `${verb} \`${tgt}\`` : verb;
    const detailNote = !ok && r.detail ? ` — ${r.detail}` : "";
    const head = `${did}${actorTag ? ` [${actorTag}]` : ""} — ${ok ? "ok" : `⚠️ ${r.status}${detailNote}`} → now on **${r.screenTitle || "Unknown"}**${r.effect ? `\n\n↗️ ${r.effect}` : ""}`;
    const rec = typeof r.recordedSteps === "number" ? `\n\n🔴 Recording — ${r.recordedSteps} step(s). \`tapp_session (action save_flow)\` to keep it as a test.` : "";
    if (action === "screenshot") {
      const result = richResult(`${head}${anomalyNote}${rec}`, { status: r.status, detail: r.detail, screenTitle: r.screenTitle, url: r.url || "", recordedSteps: r.recordedSteps, ...(actorTag ? { actor: actorTag } : {}), ...(anomalies.length ? { anomalies } : {}) });
      if (reqSession?.platform === "web" && reqSession.page) {
        const image = await reqSession.page.screenshot({ type: "jpeg", quality: 70 }).catch(() => null);
        if (image) result.content.push({ type: "image", data: image.toString("base64"), mimeType: "image/jpeg" });
      } else {
        const frame = await captureInteractiveSessionFrame(700, reqSession).catch(() => null);
        if (frame?.data) result.content.push({ type: "image", data: frame.data, mimeType: frame.mimeType || "image/jpeg" });
      }
      if (!ok) result.isError = true;
      return result;
    }
    // `verbose` is the documented spelling (SESSION_ACT_ARGS.tree); `full` is the original.
    // Accepting only `full` meant the documented flag silently did nothing (field issue #9).
    const fullTree = action === "tree" && (args.full === true || args.verbose === true || cmd.verbose === true || cmd.full === true);
    const screen = projectSessionScreen(reqSession, r, { full: fullTree, forceFull: action === "tree" });
    const removedNote = screen.removedCount ? `, ${screen.removedCount} removed (${(screen.removed || []).slice(0, 6).join(", ")})` : "";
    const screenText = screen.delta
      ? `🌳 On **${screen.screenTitle || "Unknown"}** — ${screen.elements.length} changed${removedNote} (${screen.unchangedCount} unchanged)` + (screen.elements.length ? `\n\n${formatScreen(screen.screenTitle, screen.elements, { full: fullTree })}` : "")
      : formatScreen(screen.screenTitle, screen.elements, { full: fullTree });
    const { elements: _rawElements, ...meta } = r;
    const result = richResult(head + anomalyNote + "\n\n" + screenText + rec, { ...meta, ...(actorTag ? { actor: actorTag } : {}), ...screen, ...(anomalies.length ? { anomalies } : {}) });
    if (!ok) result.isError = true;
    return result;
  }

  if (name === "tapp_flow_save") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    try {
      const saved = await saveInteractiveSessionFlow({
        projectDir: workspaceRoot,
        name: args.name,
        actor: isNonEmptyString(args.actor) ? args.actor.trim() : "",
        url: isNonEmptyString(args.url) ? args.url.trim() : "",
        addFinalAssertion: args.addFinalAssertion !== false,
        replace: args.replace === true,
        clearRecording: args.keepRecording !== true,
      });
      const text = `💾 Saved flow **${saved.flow.name}** → \`${saved.path}\` (${saved.flow.steps.length} steps; recording cleared for next journey)\n\n\`\`\`yaml\n${saved.yaml}\n\`\`\`\n\nReplay it anytime: \`tapp_run\` with \`flowPath: "${saved.path}"\`.`;
      return richResult(text, { path:saved.path, flow:saved.flow });
    } catch (error) {
      return errorResult(error.message || String(error), error.code ? { code:error.code } : {});
    }
  }

  if (name === "tapp_session_end") {
    const unauthorized = ensureAuthorized(args);
    if (unauthorized) return unauthorized;
    const targetActor = isNonEmptyString(args.actor) ? args.actor.trim() : "";
    let recorded = 0;
    if (targetActor) {
      const s = resolveActorSession(targetActor);
      recorded = s && s.recording ? s.recording.length : 0;
    } else {
      const all = new Set([...activeSessions.values(), ...(activeSession ? [activeSession] : [])]);
      for (const s of all) if (s?.recording) recorded += s.recording.length;
    }
    await endSession(targetActor);
    const hint = recorded > 0 ? ` (${recorded} recorded step(s) discarded — use tapp_session (action save_flow) before ending to keep them)` : "";
    return richResult(`🏁 Session ended.${hint}`, { ok: true, recordedStepsDiscarded: recorded, ...(targetActor ? { actor: targetActor } : {}) });
  }

  return errorResult(`Unknown tool: ${name}`);
}

// Public tool → engine handler routing (ADR-0007). Handlers keep their original names so the
// engine does not change; only the surface does.
const PUBLIC_TOOL_NAMES = new Set(TOOLS.map((tool) => tool.name));

// Every pre-0.18 tool name still answers through its original handler, plus a pointer to the
// public tool that replaced it. ListTools no longer advertises these.
export const LEGACY_TOOLS = Object.freeze({
  tapp_run_qa: { tool: "tapp_explore" },
  tapp_audit: { tool: "tapp_explore", hint: "readOnly: true" },
  tapp_focus: { tool: "tapp_explore", hint: "goal: <query>" },
  tapp_open_app: { tool: "tapp_look" },
  tapp_ui_tree: { tool: "tapp_look", hint: "tree: true" },
  tapp_screenshot: { tool: "tapp_look" },
  tapp_flow_run: { tool: "tapp_run" },
  tapp_scenario_run: { tool: "tapp_run" },
  tapp_task: { tool: "tapp_validate", hint: "taskPath (tapp_run replays it)" },
  tapp_release_contract: { tool: "tapp_validate", hint: "contractPath (tapp_run replays it)" },
  tapp_flow_generate: { tool: "tapp_session", hint: 'action: "draft_flow"' },
  tapp_flow_save: { tool: "tapp_session", hint: 'action: "save_flow"' },
  tapp_session_start: { tool: "tapp_session", hint: 'action: "start"' },
  tapp_session_act: { tool: "tapp_session" },
  tapp_session_end: { tool: "tapp_session", hint: 'action: "end"' },
  tapp_list_simulators: { tool: "tapp_build", hint: 'action: "simulators"' },
  tapp_boot_simulator: { tool: "tapp_build", hint: 'action: "boot"' },
  tapp_install_app: { tool: "tapp_build", hint: 'action: "install"' },
  tapp_health: { tool: "tapp_doctor" },
  tapp_release_plan: { tool: "tapp_plan" },
  tapp_pr_plan: { tool: "tapp_plan", hint: 'action: "pr" | "adopt"' },
  tapp_actor_config: { tool: "tapp_plan", hint: 'action: "actor_read" | "actor_set"' },
  tapp_ui_map: { tool: "tapp_map" },
  tapp_ci_setup: { tool: "tapp_ci" },
  tapp_list_captures: { tool: "tapp_report" },
  tapp_capture_summary: { tool: "tapp_report", hint: "captureId" },
  tapp_capture: { tool: "tapp_explore", hint: "(harness-era capture; explore writes the same evidence)" },
  tapp_parse_markers: { tool: "tapp_report", hint: "captureId" },
});

async function validateArtifactTool(args) {
  const { compile, ...v } = args;
  const operation = compile === true ? "compile" : "validate";
  if (isNonEmptyString(v.taskPath)) return handleTool("tapp_task", { ...v, operation });
  if (isNonEmptyString(v.contractPath)) return handleTool("tapp_release_contract", { ...v, operation });
  if (v.flow || isNonEmptyString(v.flowPath)) {
    const { loadFlowFile, validateFlowSteps } = await import("./flow-runtime.js");
    let flow = v.flow;
    if (!flow) {
      const flowFile = path.resolve(workspaceRoot, v.flowPath.trim());
      if (!isInsideDir(workspaceRoot, flowFile)) return errorResult("flowPath must be inside the workspace");
      if (!fs.existsSync(flowFile)) return errorResult("Flow file not found", { flowPath: v.flowPath });
      try { flow = loadFlowFile(flowFile); } catch (error) { return errorResult("Could not load Flow", { detail: error.message || String(error) }); }
    }
    const errors = validateFlowSteps(flow, v.platform || undefined);
    if (errors.length) {
      const result = errorResult(`Flow has ${errors.length} invalid step(s)`, { errors, flow: flow.name, steps: FLOW_ACTIONS });
      result.content[0].text += `\n${errors.map((e) => `- ${e}`).join("\n")}\n\nValid steps:\n${flowVocabularyText()}`;
      return result;
    }
    return richResult(`✅ Valid Flow — ${flow.name || "unnamed"} · ${(flow.steps || []).length} steps`, { ok: true, flow: flow.name, steps: (flow.steps || []).length });
  }
  if (v.scenario || isNonEmptyString(v.scenarioPath)) {
    const { loadScenarioFile, validateScenario } = await import("./scenario-runtime.js");
    let scenario = v.scenario;
    if (!scenario) {
      const scenarioFile = path.resolve(workspaceRoot, v.scenarioPath.trim());
      if (!isInsideDir(workspaceRoot, scenarioFile)) return errorResult("scenarioPath must be inside the workspace");
      if (!fs.existsSync(scenarioFile)) return errorResult("Scenario file not found", { scenarioPath: v.scenarioPath });
      try { scenario = loadScenarioFile(scenarioFile); } catch (error) { return errorResult("Could not load Scenario", { detail: error.message || String(error) }); }
    }
    const errors = validateScenario(scenario);
    if (errors.length) return errorResult(`Scenario has ${errors.length} problem(s)`, { errors });
    return richResult(`✅ Valid Scenario — ${scenario.name || "unnamed"} · ${Object.keys(scenario.actors || {}).length} actors · ${(scenario.steps || []).length} steps`, { ok: true, scenario: scenario.name });
  }
  return errorResult("tapp_validate needs one of taskPath, contractPath, flowPath|flow, or scenarioPath|scenario");
}

/**
 * One web page, looked at: the picture, the things you can act on (`tree`), or what it says
 * (`text`) — the same three answers `tapp look` gives, so neither surface can do what the other
 * cannot. Nothing is clicked (2026-12-06: MCP had no web target at all).
 */
async function lookAtWebPage({ url, tree = false, text = false, scroll = false, device = "", viewport = "", fullPage = false, maxWidth = 700 }) {
  const unauthorized = ensureAuthorized({});
  if (unauthorized) return unauthorized;
  try {
    const { inspectWebPage } = await import("./web-explorer.js");
    const wantsPicture = !tree && !text;
    const snap = await inspectWebPage({
      url: String(url), screenshot: wantsPicture, text: !!text, scroll: !!scroll,
      device: String(device || ""), viewport: String(viewport || ""), fullPage: !!fullPage,
    });
    const partial = snap.scrolled && !snap.scrolled.complete
      ? ` ⚠️ Still loading more after ${snap.scrolled.passes} scrolls — this is not the whole page.` : "";
    const lines = [`🔎 ${snap.url} — ${snap.screenTitle || "untitled"}${snap.settled ? "" : " (still changing)"}${partial}`];
    if (text) lines.push("", String(snap.text || "(no visible text)").slice(0, 8000));
    if (tree) lines.push("", ...(snap.elements || []).slice(0, 120).map((element) => `  ${element.type}: ${element.label || element.identifier}`));
    const structured = { url: snap.url, screenTitle: snap.screenTitle, settled: snap.settled,
      ...(snap.scrolled ? { scrolled: snap.scrolled } : {}),
      ...(tree ? { elements: snap.elements } : {}),
      ...(text ? { text: snap.text, textTruncated: snap.textTruncated, headings: snap.headings } : {}) };
    const out = richResult(lines.join("\n"), structured);
    if (snap.image) out.content.push({ type: "image", data: snap.image.toString("base64"), mimeType: "image/png" });
    return out;
  } catch (error) {
    return errorResult(error.message || String(error));
  }
}

/** One Mac app window: its control names (what a Flow's `tap:` takes) and its picture. */
async function lookAtMac({ appPath, tree = false, maxWidth = 700, authToken }) {
  const unauthorized = ensureAuthorized({ authToken });
  if (unauthorized) return unauthorized;
  try {
    const { lookAtMacosApp, describeMacosScreen } = await import("./macos-driver.js");
    const file = path.join(os.tmpdir(), `tapp-mac-${Date.now()}.jpg`);
    const seen = lookAtMacosApp({ appPath, screenshotPath: tree ? "" : file });
    const elements = seen.elements.map(({ kind, id, label, value, enabled, secure }) => ({ kind, id, label, enabled, ...(secure ? { secure } : value ? { value } : {}) }));
    const note = seen.screenshot && seen.screenshot.status !== "ok" ? `\n\n⚠️ No picture: ${seen.screenshot.detail}` : "";
    const out = richResult(`${describeMacosScreen(seen)}${note}\n\nPress these with tapp_run {flow:{platform:"macos", app:"${seen.appPath}", steps:[{tap:"<name>"}]}}.`,
      { platform: "macos", app: seen.app, appPath: seen.appPath, screenTitle: seen.screenTitle, elements });
    if (seen.screenshot?.status === "ok") {
      await runCommand("sips", ["--resampleWidth", String(Math.max(200, Math.min(1400, asInteger(maxWidth, 700)))), "-s", "format", "jpeg", "-s", "formatOptions", "70", file, "--out", file], { timeoutMs: 30_000 });
      out.content.push({ type: "image", data: fs.readFileSync(file).toString("base64"), mimeType: "image/jpeg" });
      fs.rmSync(file, { force: true });
    }
    return out;
  } catch (error) { return errorResult(error.message || String(error)); }
}

export async function routePublicTool(name, args = {}) {
  const { readOnly, goal, tree, action, ...rest } = args;
  switch (name) {
    case "tapp_explore":
      if (readOnly === true) return handleTool("tapp_audit", rest);
      if (isNonEmptyString(goal)) return handleTool("tapp_focus", { query: goal, projectDir: rest.projectDir, platform: rest.platform, mapPath: rest.mapPath, authToken: rest.authToken });
      return handleTool("tapp_explore", rest);
    case "tapp_look": {
      // A capture is a target like any other; the screen is recorded rather than live.
      if (isNonEmptyString(rest.capture)) return lookAtCapture(rest);
      if (isNonEmptyString(rest.url)) return lookAtWebPage({ ...rest, tree: tree === true });
      if (isNonEmptyString(rest.appPath)) return lookAtMac({ ...rest, tree: tree === true });
      // An address in a field tapp_look does not have must not fall through to "photograph the
      // booted simulator": an agent once passed the live site as `target` and got an unrelated
      // iOS app back. Say which field it meant instead of answering a different question.
      const stray = Object.entries(rest).find(([key, value]) => !["url", "capture"].includes(key) && typeof value === "string" && /^https?:\/\//i.test(value));
      if (stray) return errorResult(`tapp_look takes a web page as \`url\`, not \`${stray[0]}\`: { "url": "${stray[1]}" }`);
      if (isNonEmptyString(rest.appBundleId) || isNonEmptyString(rest.androidAppId)) {
        return handleTool(tree === true ? "tapp_ui_tree" : "tapp_open_app", rest);
      }
      if (tree === true && activeSession && !activeSession.ended) {
        return handleTool("tapp_session_act", { ...rest, action: "tree" });
      }
      return handleTool(tree === true ? "tapp_ui_tree" : "tapp_screenshot", rest);
    }
    case "tapp_run": {
      if (isNonEmptyString(rest.journey)) return handleTool("tapp_journey_run", rest);
      if (rest.flow || isNonEmptyString(rest.flowPath) || isNonEmptyString(rest.path)) {
        const { path: aliasPath, ...flowRest } = rest;
        return handleTool("tapp_flow_run", { ...flowRest, ...(flowRest.flowPath ? {} : aliasPath ? { flowPath: aliasPath } : {}) });
      }
      if (rest.scenario || isNonEmptyString(rest.scenarioPath)) return handleTool("tapp_scenario_run", rest);
      if (isNonEmptyString(rest.contractPath)) return handleTool("tapp_release_contract", { ...rest, operation: "run" });
      if (isNonEmptyString(rest.taskPath)) {
        const compiled = await handleTool("tapp_task", { operation: "compile", taskPath: rest.taskPath, platform: rest.platform, inputs: rest.inputs, authToken: rest.authToken });
        if (compiled.isError || !compiled.structuredContent?.flow) return compiled;
        const { taskPath, inputs, ...replay } = rest;
        return handleTool("tapp_flow_run", { ...replay, flow: compiled.structuredContent.flow });
      }
      return errorResult("tapp_run needs one of flowPath|flow, taskPath, contractPath, or scenarioPath|scenario");
    }
    case "tapp_validate":
      return validateArtifactTool(rest);
    case "tapp_plan": {
      const op = action === "show" ? "read" : action === "actor" ? "actor_read" : (action || "read");
      if (op === "pr" || op === "adopt") return handleTool("tapp_pr_plan", { ...rest, operation: op === "pr" ? "plan" : "adopt" });
      if (op === "actor_read" || op === "actor_set") return handleTool("tapp_actor_config", { ...rest, operation: op === "actor_set" ? "set" : "read" });
      return handleTool("tapp_release_plan", { ...rest, operation: op });
    }
    case "tapp_map":
      return handleTool("tapp_ui_map", { ...rest, operation: action || rest.operation || "read" });
    case "tapp_ci":
      return handleTool("tapp_ci_setup", { ...rest, operation: action || rest.operation || "inspect" });
    case "tapp_report":
      if (rest.journeys === true) return handleTool("tapp_journeys", rest);
      if (isNonEmptyString(rest.captureId) || isNonEmptyString(rest.runPath)) return handleTool("tapp_capture_summary", { runId: rest.captureId, runPath: rest.runPath });
      return handleTool("tapp_list_captures", rest);
    case "tapp_session": {
      if (action === "start" && isNonEmptyString(rest.appPath)) return errorResult("tapp_session does not drive Mac apps. Use tapp_look {appPath, tree:true} for the control names, then tapp_run with an inline macos flow.");
      if (action === "start") return handleTool("tapp_session_start", rest);
      if (action === "end") return handleTool("tapp_session_end", rest);
      if (action === "save_flow") return handleTool("tapp_flow_save", rest);
      if (action === "reset_recording") {
        const targetSession = isNonEmptyString(rest.actor) ? resolveActorSession(rest.actor) : activeSession;
        if (!targetSession || targetSession.ended) return errorResult("No active session.");
        const dropped = targetSession.recording?.length || 0;
        targetSession.recording = [];
        if (targetSession.platform === "web" && targetSession.page) {
          try { targetSession.startUrl = targetSession.page.url(); } catch {}
        }
        return richResult(`🧹 Cleared ${dropped} recorded step(s). Ready to record a fresh journey.`, { ok: true, cleared: dropped, ...(targetSession.actor && targetSession.actor !== "default" ? { actor: targetSession.actor } : {}) });
      }
      if (action === "draft_flow") return handleTool("tapp_flow_generate", { ...rest, goal });
      return handleTool("tapp_session_act", { ...rest, action: action || "tree" });
    }
    case "tapp_build": {
      if (action === "simulators" || action === "list_simulators") return handleTool("tapp_list_simulators", rest);
      if (action === "boot") return handleTool("tapp_boot_simulator", rest);
      if (action === "install") return handleTool("tapp_install_app", rest);
      if (!action || action === "build") return handleTool("tapp_build", rest);
      return errorResult(`Unknown tapp_build action '${action}'. Accepted: build, install, simulators, boot.`);
    }
    case "tapp_doctor":
      return handleTool("tapp_health", rest);
    default:
      return handleTool(name, args);
  }
}

export async function dispatchTool(name, args = {}) {
  if (PUBLIC_TOOL_NAMES.has(name)) return routePublicTool(name, args);
  const legacy = LEGACY_TOOLS[name];
  if (!legacy) return errorResult(`Unknown tool: ${name}`);
  const result = await handleTool(name, args);
  const deprecated = `${name} is deprecated; use ${legacy.tool}${legacy.hint ? ` with ${legacy.hint}` : ""}.`;
  result.structuredContent = { ...(result.structuredContent || {}), deprecated };
  if (result.content?.[0]?.type === "text") result.content[0].text = `${result.content[0].text}\n\nℹ️ ${deprecated}`;
  return result;
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  currentRequest = request;
  try { return await dispatchTool(request.params.name, request.params.arguments || {}); }
  finally { currentRequest = null; }
});


export async function startMcpServer() {
  const cleanup = () => { endSession().catch(() => {}); };
  process.once("SIGINT", () => { endSession().finally(() => process.exit(0)); });
  process.once("SIGTERM", () => { endSession().finally(() => process.exit(0)); });
  process.stdin.once("end", cleanup);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Self-start only when executed directly (`node src/index.js`, `npm run start`/`dev`).
// bin/tapp.js imports this module — for `tapp mcp` it calls startMcpServer() explicitly,
// while the CLI verbs (qa/open/tree/shot) use the exported engine without starting a server.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await startMcpServer();
}
