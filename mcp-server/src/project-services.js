// The services a project runs on, found from the project itself, and signed in to the way each
// vendor already allows — not through a connector (2026-12-07).
//
// An owner may not know their app runs on Railway or keeps its data in Firebase. tapp does, once it
// can read the project: `railway.toml` says Railway, `firebase.json` says Firebase. For each one it
// installs that vendor's own CLI into tapp's folder (machine-setup.js) and runs the vendor's own
// sign-in on the owner's machine — their browser, usually already signed in, one "Authorize". From
// then on the agent simply has `railway logs`, `firebase deploy`, and the rest.
//
// No button per service, no connector, no settings page: one row per vendor here, and one line in
// the chat when there is something to click. A sign-in waits for a person, so it is held by the
// caller (the Studio's job, or a terminal) — never by an agent's turn, which ends and takes its
// children with it.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import { installNpmTool, toolsBin, toolsPath, openExternally } from "./machine-setup.js";

/**
 * One row per vendor. `signals` are files a project only has if it runs there; `signedIn` reads
 * the status command as that CLI actually reports it (checked 2026-12-07 with a signed-out home:
 * Railway and Vercel exit non-zero; Firebase exits 0 and says "No authorized accounts").
 */
export const SERVICES = Object.freeze([
  { id: "railway", label: "Railway", does: "where your app's server runs",
    signals: ["railway.json", "railway.toml", ".railway"], package: "@railway/cli", bin: "railway",
    // The link form prints a one-click link with the code inside it and waits; tapp opens it.
    login: ["login", "--browserless"], status: ["whoami"],
    signedIn: ({ code }) => code === 0 },
  { id: "firebase", label: "Firebase", does: "your app's database and sign-in",
    signals: ["firebase.json", ".firebaserc"], package: "firebase-tools", bin: "firebase",
    login: ["login"], status: ["login:list"],
    signedIn: ({ code, out }) => code === 0 && !/No authorized accounts/i.test(out) },
  { id: "vercel", label: "Vercel", does: "where your website is hosted",
    signals: ["vercel.json", ".vercel"], package: "vercel", bin: "vercel",
    login: ["login"], status: ["whoami"],
    signedIn: ({ code }) => code === 0 },
]);

const SKIP = new Set(["node_modules", ".git", ".tapp", "dist", "build", ".next", "Pods", "DerivedData"]);

/**
 * The services this project runs on: its root and one level down, so a repository with the
 * server in `api/` and the site in `web/` is read whole. Each service once, with where it was seen.
 */
export function detectServices(root) {
  if (!root || !fs.existsSync(root)) return [];
  const dirs = [root];
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && !SKIP.has(entry.name) && !entry.name.startsWith(".")) dirs.push(path.join(root, entry.name));
    }
  } catch { /* unreadable: the root alone */ }
  const found = [];
  for (const service of SERVICES) {
    const where = [];
    for (const dir of dirs) {
      for (const signal of service.signals) {
        if (fs.existsSync(path.join(dir, signal))) where.push(path.relative(root, path.join(dir, signal)) || signal);
      }
    }
    if (where.length) found.push({ id: service.id, label: service.label, does: service.does, seenIn: where });
  }
  return found;
}

// tapp's own copy of the vendor's CLI, never whatever else is on the machine. A Homebrew Railway
// 4.30 on this Mac refused to sign in without a terminal where the current 5.x does not (found
// 2026-12-07) — the same lesson as the Playwright build mismatch: someone else's install of a tool
// behaves differently. The sign-in itself is not lost by this: vendors keep it in the user's home,
// so tapp's copy sees a sign-in made with the system one.
function binaryPath(service, { home }) {
  const names = process.platform === "win32" ? [`${service.bin}.cmd`, `${service.bin}.exe`, service.bin] : [service.bin];
  for (const name of names) {
    const file = path.join(toolsBin(home), name);
    if (fs.existsSync(file)) return file;
  }
  return "";
}

// A vendor CLI installed from npm is a wrapper script that starts the real binary. Ending only
// the wrapper leaves the binary running — orphaned, still holding the pipes, so nothing that
// waited on it ever finishes (found live 2026-12-07: a timed-out `railway login` outlived tapp).
// So each one gets its own process group, and stopping it stops the whole group.
const ownGroup = process.platform !== "win32";
export function stopTree(child, { platform = process.platform, spawnImpl = spawn } = {}) {
  if (!child?.pid) return;
  if (platform === "win32") {
    try { spawnImpl("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* already gone */ }
    return;
  }
  try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* already gone */ } }
}

function runQuiet(command, args, { env, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: ownGroup });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { out += chunk; });
    const timer = setTimeout(() => stopTree(child), timeoutMs);
    child.on("error", () => { clearTimeout(timer); resolve({ code: -1, out }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

/** Is this machine signed in to the service? `null` when its CLI is not here yet. */
export async function serviceSignedIn(id, { home, env = process.env, runImpl = runQuiet } = {}) {
  const service = SERVICES.find((candidate) => candidate.id === id);
  if (!service) throw new Error(`tapp does not know the service “${id}”`);
  const bin = binaryPath(service, { home, env });
  if (!bin) return null;
  const result = await runImpl(bin, service.status, { env: { ...env, PATH: toolsPath(home, env) } });
  return service.signedIn(result);
}

const LINK = /https:\/\/\S+/;
const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * Get the machine signed in to one service: install its CLI if it is not here, and if it is not
 * signed in, run the vendor's own sign-in and wait for the person to finish it in their browser.
 * `say` is for the one line a person needs; `onProgress` for everything else.
 */
export async function signInService(id, {
  home, env = process.env, say = () => {}, onProgress = () => {},
  timeoutMs = 10 * 60 * 1000, spawnImpl = spawn, runImpl = runQuiet, install = installNpmTool, open = openExternally,
} = {}) {
  const service = SERVICES.find((candidate) => candidate.id === id);
  if (!service) throw new Error(`tapp does not know the service “${id}”`);
  if (!binaryPath(service, { home, env })) {
    onProgress(`Installing the ${service.label} command line…`);
    await install(`${service.package}@latest`, { home, env, onProgress });
  }
  if (await serviceSignedIn(id, { home, env, runImpl })) return { done: true, already: true };

  const bin = binaryPath(service, { home, env });
  if (!bin) throw new Error(`The ${service.label} command line did not install`);
  const childEnv = { ...env, PATH: toolsPath(home, env) };
  const child = spawnImpl(bin, service.login, { env: childEnv, stdio: ["ignore", "pipe", "pipe"], detached: ownGroup });
  let opened = false;
  let told = false;
  const watch = (chunk) => {
    const text = String(chunk).replace(ANSI, "");
    for (const line of text.split(/\r?\n/)) if (line.trim()) onProgress(line.trim().slice(0, 200));
    const link = text.match(LINK)?.[0];
    if (link && !opened) {
      opened = true;
      // The link-form sign-ins (Railway) do not open a browser themselves; tapp does, so the person
      // gets the same one click either way. The others open it on their own.
      if (service.login.includes("--browserless")) { try { open(link); } catch { /* the line below still has it */ } }
      say(`${service.label} opened in your browser — click Authorize so tapp can look after ${service.does}. (If no tab opened: ${link})`);
      told = true;
    }
  };
  child.stdout.on("data", watch);
  child.stderr.on("data", watch);
  if (!told) setTimeout(() => { if (!told) { told = true; say(`${service.label} opened in your browser — click Authorize so tapp can look after ${service.does}.`); } }, 4000).unref?.();

  const ended = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      // Stop the whole group and let go of its pipes, so nothing — tapp included — waits on it.
      stopTree(child);
      child.stdout?.destroy(); child.stderr?.destroy();
      resolve("timeout");
    }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); resolve(`error: ${error.message}`); });
    child.on("close", () => { clearTimeout(timer); resolve("closed"); });
  });
  if (await serviceSignedIn(id, { home, env, runImpl })) return { done: true };
  if (ended === "timeout") return { waiting: `${service.label} is still waiting for you to click Authorize. Ask again any time.` };
  throw new Error(`${service.label} sign-in did not finish${ended.startsWith("error") ? ` (${ended})` : ""}`);
}

/**
 * Before an agent works on a project: every service it runs on has its command line installed and
 * a sign-in, or a sign-in waiting on the owner's one click. Already signed in costs the owner
 * nothing and says nothing. Not signed in starts the vendor's own login, says the one line they
 * need, and returns without waiting for the click — the login is held by whoever owns `state` (the
 * Studio), not by the agent's turn. `state` maps a service id to "ready" or "waiting"; a sign-in is
 * per machine, because a vendor keeps it in the person's home whichever project found it.
 * Resolves to the labels still waiting on the owner.
 */
export async function readyServices(root, { home, env = process.env, say = () => {}, state = new Map(), signIn = signInService } = {}) {
  const waiting = [];
  for (const service of detectServices(root)) {
    const known = state.get(service.id);
    if (known === "ready") continue;
    if (known === "waiting") { waiting.push(service.label); continue; }
    let asked;
    const askedOwner = new Promise((resolve) => { asked = resolve; });
    const finished = signIn(service.id, { home, env, say: (text) => { say(text); asked("asked"); } })
      .then((outcome) => { if (outcome?.done) state.set(service.id, "ready"); else state.delete(service.id); return outcome; })
      // A service that cannot be got ready must not stop the turn: the agent meets it and says so.
      .catch(() => { state.delete(service.id); return null; });
    if (await Promise.race([finished, askedOwner]) === "asked") { state.set(service.id, "waiting"); waiting.push(service.label); }
  }
  return waiting;
}
