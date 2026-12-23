// Setting this machine up, by doing it — not by telling someone a command (ADR-0015).
//
// A person who wants tapp to test their app should not have to open a terminal. Once any tapp
// process is running, it starts child processes like any program does, so everything tapp needs
// can simply be installed: Chromium for the web, the coding agent that drives the chat, adb for
// Android. Each goes inside TAPP_HOME, owned by this user — nothing to /usr/local, no
// administrator, no PATH to edit, and `rm -rf ~/.tapp/tools` undoes all of it.
//
// Four things cannot be done for someone, and all four are somebody else's rule, not ours:
// Xcode is an App Store download Apple will not let a program click; the Accessibility
// permission is a switch only a human may flip; signing in to a Claude or ChatGPT plan is the
// person's own OAuth; and opening a downloaded installer is Gatekeeper (or SmartScreen). tapp
// opens the right page or dialog for each and waits, and asks for nothing else.
//
// macOS, Windows and Linux all run this: the Studio runs wherever Node does, and a Windows
// machine gets the web and Android steps — the Apple-only ones say so instead of appearing.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

/** Where tapp keeps what it installed for you. One folder, inside TAPP_HOME. */
export function toolsRoot(home) { return path.join(home, "tools"); }
/** The binaries of packages tapp installed (`claude`, `codex`): a plain npm prefix. */
export function toolsBin(home) { return path.join(toolsRoot(home), "node_modules", ".bin"); }
/** Google's platform-tools unpack here, so `<root>/platform-tools/adb` is where adb is looked for. */
export function androidRoot(home) { return path.join(toolsRoot(home), "android"); }

// Google publishes adb on its own, as a plain zip, with no Java and no Android Studio. That is
// all the Android driver needs to reach a connected phone or a running emulator; *creating* an
// emulator needs the full SDK, which is a different and much larger thing.
const PLATFORM_TOOLS = {
  darwin: "https://dl.google.com/android/repository/platform-tools-latest-darwin.zip",
  win32: "https://dl.google.com/android/repository/platform-tools-latest-windows.zip",
  linux: "https://dl.google.com/android/repository/platform-tools-latest-linux.zip",
};

const XCODE_APP_STORE = "macappstore://apps.apple.com/app/xcode/id497799835";
const ACCESSIBILITY_PANE = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

/**
 * Everything tapp can put on a machine, and what each is for. `automatic` means tapp does it
 * with no prompt at all; the rest open somebody else's dialog and wait for the person.
 */
export const SETUP_STEPS = Object.freeze([
  { id: "chromium", label: "Chromium", automatic: true, platforms: ["darwin", "win32", "linux"], target: "web",
    why: "The browser tapp drives for websites." },
  { id: "claude", label: "Claude Code", automatic: true, platforms: ["darwin", "win32", "linux"], target: "agent",
    why: "The agent that drives the chat, on your own Claude plan. You sign in to it afterwards." },
  { id: "codex", label: "Codex", automatic: true, platforms: ["darwin", "win32", "linux"], target: "agent",
    why: "The agent that drives the chat, on your own ChatGPT plan. You sign in to it afterwards." },
  { id: "android", label: "Android tools (adb)", automatic: true, platforms: ["darwin", "win32", "linux"], target: "android",
    why: "How tapp reaches an Android phone or a running emulator. Google's platform-tools, nothing else." },
  { id: "xcode-clt", label: "Xcode command line tools", automatic: false, platforms: ["darwin"], target: "ios",
    why: "Apple's compilers. tapp opens Apple's installer; you press Install." },
  { id: "xcode", label: "Xcode", automatic: false, platforms: ["darwin"], target: "ios",
    why: "iOS simulators live inside Xcode. Apple allows no program to install it: tapp opens the App Store page and you press Get." },
  { id: "accessibility", label: "Accessibility permission", automatic: false, platforms: ["darwin"], target: "macos",
    why: "How tapp drives a Mac app. Only a person may grant it: tapp opens the pane and you turn tapp on." },
  { id: "iphone", label: "iPhone test runner", automatic: true, platforms: ["darwin"], target: "iphone",
    why: "tapp builds its test runner, signs it with your Apple ID's team, installs it on your iPhone and starts it once — the proof that the phone's own steps are done." },
]);

/** Is this step meaningful on this kind of machine? */
export function stepApplies(step, platform) { return step.platforms.includes(platform); }

/**
 * What each step's state is on this machine, from what the doctor and the engine probes already
 * found. `done` needs nothing; `ready` tapp will do by itself; `needs-you` opens somebody else's
 * dialog; `blocked` is a step whose own prerequisite is missing.
 */
export function setupPlan({ report = null, engines = [], platform = process.platform } = {}) {
  const p = report?.platforms || {};
  const engine = (id) => engines.find((e) => e.id === id) || null;
  const state = (id) => {
    switch (id) {
      case "chromium": return p.web?.available ? "done" : "ready";
      case "claude": return engine("claude") && engine("claude").state !== "missing" ? "done" : "ready";
      case "codex": return engine("codex") && engine("codex").state !== "missing" ? "done" : "ready";
      case "android": return p.android?.adb ? "done" : "ready";
      case "xcode-clt": return p.ios?.xcode ? "done" : "needs-you";
      case "xcode": return p.ios?.xcode ? "done" : "needs-you";
      case "accessibility": return p.macos?.accessibility ? "done" : "needs-you";
      // Ready only when everything before it is done (the phone's own steps are the person's,
      // and the card lists them under the iPhone target); otherwise there is nothing to press.
      case "iphone": return p.iphone?.ready ? "done" : p.iphone?.next?.id === "runner" && p.iphone.next.who === "tapp" ? "ready" : "blocked";
      default: return "ready";
    }
  };
  return SETUP_STEPS.filter((step) => stepApplies(step, platform) && !(step.id === "iphone" && state(step.id) === "blocked")).map((step) => ({
    id: step.id, label: step.label, why: step.why, target: step.target, automatic: step.automatic, state: state(step.id),
  }));
}

/** The steps a "Set this machine up" press should run, in order, with nothing to click. */
export function automaticSteps(plan) { return plan.filter((step) => step.automatic && step.state === "ready").map((step) => step.id); }

// A child process whose output is forwarded line by line, so an install reads like an install
// and not like a frozen button. Resolves with the exit code; never throws for a non-zero one.
function run(command, args, { cwd, env, onProgress = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], shell: false });
    let tail = "";
    const take = (chunk) => {
      tail = (tail + chunk).slice(-4000);
      for (const line of String(chunk).split(/\r?\n/)) {
        const text = line.trim();
        // npm's own chatter about itself is not news about this install.
        if (text && !/^npm (notice|warn deprecated)/.test(text)) onProgress(text.slice(0, 200));
      }
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (error) => reject(new Error(`${command}: ${error.message}`)));
    child.on("close", (code) => resolve({ code, tail: tail.trim() }));
  });
}

/**
 * The environment a child install runs in: the node running tapp is put on PATH, because npm is
 * a script whose first line is `#!/usr/bin/env node` and a machine driven by a bundled runtime
 * has no `node` on its PATH at all. Found live on 2026-12-06: with a bare PATH every npm step
 * failed with "env: node: No such file or directory".
 */
export function childEnv(env = process.env, { execPath = process.execPath, delimiter = path.delimiter } = {}) {
  const nodeDir = path.dirname(execPath);
  const current = String(env.PATH || env.Path || "");
  const already = current.split(delimiter).some((entry) => entry && path.resolve(entry) === path.resolve(nodeDir));
  return { ...env, PATH: already || !nodeDir ? current : `${nodeDir}${current ? delimiter + current : ""}` };
}

/**
 * Install one npm package into tapp's own folder (TAPP_HOME/tools): no administrator, nothing
 * outside that folder, npm's cache inside it too. Used for tapp's own tools and for the CLIs of
 * the services a project runs on (project-services.js).
 */
export async function installNpmTool(spec, { home, env = process.env, onProgress = () => {}, npm = null, platform = process.platform, execPath = process.execPath, runImpl = run } = {}) {
  const root = toolsRoot(home);
  fs.mkdirSync(root, { recursive: true });
  const packageJson = path.join(root, "package.json");
  if (!fs.existsSync(packageJson)) fs.writeFileSync(packageJson, JSON.stringify({ name: "tapp-tools", private: true, description: "What tapp installed for you. Safe to delete." }, null, 2));
  // `--cache` inside TAPP_HOME too: npm otherwise writes to $HOME/.npm, and an install must
  // not depend on a home directory tapp does not own being writable (found live 2026-12-06).
  const result = await runImpl(npm || findNpm({ platform, execPath }), ["install", "--prefix", root, "--cache", path.join(root, ".npm-cache"),
    "--no-audit", "--no-fund", "--loglevel", "error", spec], { cwd: root, env: childEnv(env, { execPath }), onProgress });
  if (result.code !== 0) throw new Error(`npm could not install ${spec}${result.tail ? `: ${result.tail}` : ""}`);
}

/**
 * The PATH a child of tapp should see: what tapp installed comes first (the agents, a project's
 * service CLIs, adb), then node, then whatever the machine had. Without this an agent with hands
 * could not run the `railway` tapp just installed for it.
 */
export function toolsPath(home, env = process.env, { delimiter = path.delimiter, platform = process.platform } = {}) {
  const extra = [toolsBin(home), path.join(androidRoot(home), "platform-tools")];
  const current = String(childEnv(env, { delimiter }).PATH || "");
  const have = new Set(current.split(delimiter).filter(Boolean));
  return [...extra.filter((dir) => !have.has(dir)), current].filter(Boolean).join(delimiter);
}

/** npm, found beside the node running this — a bundled runtime has its own and no PATH entry. */
export function findNpm({ execPath = process.execPath, platform = process.platform, exists = fs.existsSync } = {}) {
  const dir = path.dirname(execPath);
  const names = platform === "win32" ? ["npm.cmd", "npm.exe"] : ["npm"];
  for (const name of names) {
    const beside = path.join(dir, name);
    if (exists(beside)) return beside;
  }
  return names[0];
}

// macOS and Windows both ship something that unpacks a zip; Linux has `unzip` essentially always
// and bsdtar sometimes. Try the one most likely to be there first, then the other.
async function extractZip(zipPath, destination, { platform = process.platform, onProgress } = {}) {
  fs.mkdirSync(destination, { recursive: true });
  const attempts = platform === "win32"
    ? [["tar", ["-xf", zipPath, "-C", destination]]]
    : [["unzip", ["-q", "-o", zipPath, "-d", destination]], ["tar", ["-xf", zipPath, "-C", destination]]];
  let last = null;
  for (const [command, args] of attempts) {
    try {
      const result = await run(command, args, { onProgress });
      if (result.code === 0) return;
      last = new Error(`${command} exited ${result.code}${result.tail ? `: ${result.tail}` : ""}`);
    } catch (error) { last = error; }
  }
  throw new Error(`Could not unpack the download: ${last?.message || "no unpacker on this machine"}`);
}

/** Fetch a URL to a file, reporting progress as whole megabytes so the line does not flicker. */
async function download(url, destination, { fetchImpl = globalThis.fetch, onProgress = () => {} } = {}) {
  const response = await fetchImpl(url);
  if (!response?.ok) throw new Error(`${url} answered HTTP ${response?.status}`);
  const total = Number(response.headers?.get?.("content-length")) || 0;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const handle = fs.createWriteStream(destination);
  let seen = 0;
  let announced = 0;
  for await (const chunk of response.body) {
    seen += chunk.length;
    const mb = Math.floor(seen / (1024 * 1024));
    if (mb > announced) { announced = mb; onProgress(total ? `Downloading… ${mb} of ${Math.round(total / (1024 * 1024))} MB` : `Downloading… ${mb} MB`); }
    if (!handle.write(chunk)) await new Promise((resolve) => handle.once("drain", resolve));
  }
  await new Promise((resolve, reject) => { handle.end(); handle.on("finish", resolve); handle.on("error", reject); });
}

// Open a URL, a file, or a system pane with whatever this desktop uses. Detached: tapp does not
// wait on a window the person may leave open.
export function openExternally(target, { platform = process.platform, spawnImpl = spawn } = {}) {
  const invocation = platform === "darwin" ? ["open", [target]]
    : platform === "win32" ? ["cmd", ["/c", "start", "", target]]
    : ["xdg-open", [target]];
  const child = spawnImpl(invocation[0], invocation[1], { detached: true, stdio: "ignore", shell: false });
  child.unref?.();
}

/**
 * Do one step. Resolves with what happened — `{ done: true }` when the machine now has the
 * thing, or `{ waiting: "…" }` when somebody else's dialog is open and the person must act.
 * Throws with the reason when it could not be done at all.
 */
export async function runSetupStep(id, {
  home, packageRoot, platform = process.platform, env = process.env, onProgress = () => {},
  npm = null, execPath = process.execPath, fetchImpl = globalThis.fetch, spawnImpl = spawn, runImpl = run, extractImpl = extractZip,
} = {}) {
  const step = SETUP_STEPS.find((candidate) => candidate.id === id);
  if (!step) throw new Error(`tapp does not know how to set up “${id}”`);
  if (!stepApplies(step, platform)) throw new Error(`${step.label} is not something this kind of machine has.`);
  if (!home) throw new Error("Setting up needs a TAPP_HOME");
  const root = toolsRoot(home);
  // Every child runs with this as its working directory, so it has to exist before any of them.
  fs.mkdirSync(root, { recursive: true });
  const npmPath = npm || findNpm({ platform, execPath });
  const childEnvironment = childEnv(env, { execPath });
  // Installs land in TAPP_HOME, so nothing here needs an administrator and nothing escapes it.
  const npmInstall = (spec) => installNpmTool(spec, { home, env, onProgress, npm: npmPath, platform, execPath, runImpl });

  if (id === "claude" || id === "codex") {
    const spec = id === "claude" ? "@anthropic-ai/claude-code@latest" : "@openai/codex@latest";
    onProgress(`Installing ${step.label}…`);
    await npmInstall(spec);
    onProgress(`${step.label} is installed. Sign in to it with your own ${id === "claude" ? "Claude" : "ChatGPT"} account — tapp never sees that sign-in.`);
    return { done: true, signIn: id };
  }

  if (id === "chromium") {
    // Playwright is tapp's own optional dependency; when the install skipped it, fetch it the
    // same way as anything else, then let its CLI bring the browser down.
    let cli = "";
    for (const base of [packageRoot, root].filter(Boolean)) {
      const candidate = path.join(base, "node_modules", "playwright", "cli.js");
      if (fs.existsSync(candidate)) { cli = candidate; break; }
    }
    if (!cli) {
      onProgress("Installing Playwright…");
      await npmInstall("playwright@1.64.0");
      cli = path.join(root, "node_modules", "playwright", "cli.js");
    }
    if (!fs.existsSync(cli)) throw new Error("Playwright installed but its command line is missing");
    onProgress("Downloading Chromium…");
    const result = await runImpl(process.execPath, [cli, "install", "chromium"], { cwd: root, env: childEnvironment, onProgress });
    if (result.code !== 0) throw new Error(`Chromium did not install${result.tail ? `: ${result.tail}` : ""}`);
    onProgress("Chromium is ready.");
    return { done: true };
  }

  if (id === "android") {
    const url = PLATFORM_TOOLS[platform];
    if (!url) throw new Error("Google publishes no Android tools for this kind of machine.");
    const destination = androidRoot(home);
    const zip = path.join(destination, "platform-tools.zip");
    onProgress("Fetching Google's Android platform-tools…");
    await download(url, zip, { fetchImpl, onProgress });
    onProgress("Unpacking…");
    await extractImpl(zip, destination, { platform, onProgress });
    try { fs.rmSync(zip, { force: true }); } catch { /* the zip is spent either way */ }
    const adb = path.join(destination, "platform-tools", platform === "win32" ? "adb.exe" : "adb");
    if (!fs.existsSync(adb)) throw new Error("The download unpacked without adb in it");
    if (platform !== "win32") { try { fs.chmodSync(adb, 0o755); } catch { /* already executable */ } }
    onProgress("adb is ready. Plug in a phone with USB debugging on, or start an emulator.");
    return { done: true };
  }

  if (id === "iphone") {
    const dev = await import("./ios-device.js");
    const xcodeVersion = await runImpl("xcodebuild", ["-version"], { env: childEnvironment, onProgress: () => {} });
    let readiness = await dev.iphoneReadiness({ home, platform, xcode: xcodeVersion.code === 0 ? (String(xcodeVersion.tail || "").split("\n")[0] || "Xcode") : "", env });
    let next = dev.nextIphoneStep(readiness.steps);
    if (!next) return { done: true };
    if (next.id !== "runner" || next.who !== "tapp") return { waiting: `${next.text}. ${next.fix}` };
    const check = await dev.checkRunner({ phone: readiness.phone, team: readiness.team, home, packageRoot, onProgress });
    if (check.locked) return { waiting: dev.lockedMessage(readiness.phone) };
    readiness = await dev.iphoneReadiness({ home, platform, xcode: "Xcode", env });
    next = dev.nextIphoneStep(readiness.steps);
    return next ? { waiting: `${next.text}. ${next.fix}` } : { done: true };
  }

  // The three Apple will not let a program finish. tapp opens the right thing and says what to
  // press; the card polls the machine and ticks the step off when the person has done it.
  if (id === "xcode-clt") {
    const result = await runImpl("xcode-select", ["--install"], { env: childEnvironment, onProgress });
    if (result.code !== 0 && /already installed/i.test(result.tail || "")) return { done: true };
    return { waiting: "Apple's installer is open — press Install, then come back." };
  }
  if (id === "xcode") {
    openExternally(XCODE_APP_STORE, { platform, spawnImpl });
    return { waiting: "The App Store is open at Xcode — press Get. It is a large download; tapp will see it when it lands." };
  }
  if (id === "accessibility") {
    openExternally(ACCESSIBILITY_PANE, { platform, spawnImpl });
    return { waiting: "System Settings is open at Accessibility — turn on the app running tapp, then come back." };
  }
  throw new Error(`tapp does not know how to set up “${id}”`);
}
