import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SERVICES, detectServices, serviceSignedIn, signInService, readyServices } from "../mcp-server/src/project-services.js";
import { toolsBin, toolsPath } from "../mcp-server/src/machine-setup.js";

// A stand-in vendor CLI: `status` answers the way the real one does (Railway/Vercel exit 1 when
// signed out; Firebase exits 0 and says "No authorized accounts"), and `login` prints a sign-in
// link the way Railway's link form does, then "completes" by writing a token file.
function standIn(home, bin, { firebase = false, loginNeverEnds = false } = {}) {
  const dir = toolsBin(home);
  fs.mkdirSync(dir, { recursive: true });
  const token = path.join(home, `${bin}.signed-in`);
  fs.writeFileSync(path.join(dir, bin), `#!${process.execPath}
const fs = require("fs");
const a = process.argv.slice(2);
const signed = fs.existsSync(${JSON.stringify(token)});
if (a[0] === "whoami" || a[0] === "login:list") {
  ${firebase
    ? 'console.log(signed ? "Logged in as owner@example.test" : "⚠  No authorized accounts, run \\"firebase login\\""); process.exit(0);'
    : 'if (signed) { console.log("owner@example.test"); process.exit(0); } console.error("Unauthorized. Please login"); process.exit(1);'}
}
if (a[0] === "login") {
  console.log("Sign in with one click:\\n  https://vendor.example/activate?user_code=ABCD-EFGH");
  ${loginNeverEnds ? "setInterval(() => {}, 1000);" : `setTimeout(() => { fs.writeFileSync(${JSON.stringify(token)}, "yes"); process.exit(0); }, 150);`}
}
`, { mode: 0o755 });
  return token;
}

test("a project says what it runs on — its root and one level down, never node_modules", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-services-"));
  try {
    fs.writeFileSync(path.join(root, "firebase.json"), "{}");
    fs.mkdirSync(path.join(root, "api"));
    fs.writeFileSync(path.join(root, "api", "railway.toml"), "");
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "vercel.json"), "{}");
    const found = detectServices(root);
    assert.deepEqual(found.map((service) => service.id), ["railway", "firebase"], "a dependency's files say nothing about this app");
    assert.deepEqual(found.find((service) => service.id === "railway").seenIn, [path.join("api", "railway.toml")]);
    assert.ok(found.every((service) => service.does), "each says what it is for, in an owner's words");
    assert.deepEqual(detectServices(""), []);
    assert.deepEqual(detectServices(path.join(root, "nope")), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("signed in or not is read the way each CLI actually reports it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-services-"));
  try {
    assert.equal(await serviceSignedIn("railway", { home, env: { PATH: "" } }), null, "no CLI yet is not 'signed out'");
    const railway = standIn(home, "railway");
    assert.equal(await serviceSignedIn("railway", { home, env: { PATH: "" } }), false);
    fs.writeFileSync(railway, "yes");
    assert.equal(await serviceSignedIn("railway", { home, env: { PATH: "" } }), true);

    // Firebase exits 0 either way; only its words say whether anyone is signed in.
    const firebase = standIn(home, "firebase", { firebase: true });
    assert.equal(await serviceSignedIn("firebase", { home, env: { PATH: "" } }), false);
    fs.writeFileSync(firebase, "yes");
    assert.equal(await serviceSignedIn("firebase", { home, env: { PATH: "" } }), true);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("signing in installs the vendor's CLI if it is missing, runs its own login, and tells the person one thing", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-services-"));
  try {
    const installs = [];
    const opened = [];
    const said = [];
    // The install stands in for npm: it puts the CLI where tapp's own tools go.
    const install = async (spec) => { installs.push(spec); standIn(home, "railway"); };
    const outcome = await signInService("railway", { home, env: { PATH: "" }, install, open: (link) => opened.push(link), say: (text) => said.push(text) });
    assert.deepEqual(outcome, { done: true });
    assert.deepEqual(installs, ["@railway/cli@latest"], "the vendor's own CLI, into tapp's folder");
    // Railway's link form opens nothing by itself, so tapp opens it: one click either way.
    assert.deepEqual(opened, ["https://vendor.example/activate?user_code=ABCD-EFGH"]);
    assert.equal(said.length, 1, "one line for the person, not a stream of CLI output");
    assert.match(said[0], /^Railway opened in your browser — click Authorize so tapp can look after where your app's server runs\./);

    // Signed in already: nothing is run, nothing is said.
    const again = [];
    assert.deepEqual(await signInService("railway", { home, env: { PATH: "" }, say: (text) => again.push(text) }), { done: true, already: true });
    assert.deepEqual(again, []);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("a sign-in nobody finishes is said to be waiting, not reported as done", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-services-"));
  try {
    standIn(home, "railway", { loginNeverEnds: true });
    const outcome = await signInService("railway", { home, env: { PATH: "" }, timeoutMs: 600, open: () => {} });
    assert.match(outcome.waiting, /still waiting for you to click Authorize/);
    assert.equal(outcome.done, undefined);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// Found live: an npm-installed CLI is a wrapper that starts the real binary, and stopping the
// wrapper left the binary running for ever, holding tapp's pipes open.
test("a sign-in that is given up on leaves nothing running behind it", { skip: process.platform === "win32" }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-services-"));
  try {
    const dir = toolsBin(home);
    fs.mkdirSync(dir, { recursive: true });
    const pidFile = path.join(home, "real-binary.pid");
    // A wrapper, the way npm installs a vendor CLI: it starts the "real binary" as its own child,
    // which inherits the pipes and never ends.
    fs.writeFileSync(path.join(dir, "railway"), `#!${process.execPath}
const { spawn } = require("child_process");
const a = process.argv.slice(2);
if (a[0] === "whoami") { process.exit(1); }
const real = spawn(process.execPath, ["-e", "console.log('https://vendor.example/activate?user_code=WXYZ'); setInterval(() => {}, 1000);"], { stdio: "inherit" });
require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(real.pid));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
    const started = Date.now();
    const outcome = await signInService("railway", { home, env: { PATH: "" }, timeoutMs: 800, open: () => {} });
    assert.match(outcome.waiting, /still waiting/);
    assert.ok(Date.now() - started < 10_000, "and tapp itself was not held waiting on it");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    assert.equal(alive, false, "the real binary behind the wrapper was stopped too");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("what tapp installs is on the agent's PATH, first", () => {
  const home = "/h/.tapp";
  const PATH = toolsPath(home, { PATH: "/usr/bin:/bin" }, { delimiter: ":" });
  assert.ok(PATH.startsWith(`${toolsBin(home)}:`), PATH);
  assert.match(PATH, /\/h\/\.tapp\/tools\/android\/platform-tools/);
  assert.match(PATH, /\/usr\/bin:\/bin$/);
  assert.ok(SERVICES.every((service) => service.package && service.login.length && service.status.length));
});

// Found in a real first-time run (2026-12-08): the Studio's agent met a signed-out Railway, then told
// the owner to "run railway login in your terminal". The services are now got ready before the
// turn, and the turn never waits on the owner's click.
test("readyServices: signed in says nothing; signed out asks once and the turn goes on", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-ready-"));
  fs.writeFileSync(path.join(root, "railway.json"), "{}");
  fs.writeFileSync(path.join(root, "firebase.json"), "{}");
  const said = [];
  const calls = [];
  let click;
  const clicked = new Promise((resolve) => { click = resolve; });
  const signIn = async (id, { say }) => {
    calls.push(id);
    if (id === "railway") return { done: true, already: true };
    say("Firebase opened in your browser — click Authorize.");
    await clicked; // the owner has not clicked yet
    return { done: true };
  };
  const state = new Map();
  const waiting = await readyServices(root, { home: root, say: (text) => said.push(text), state, signIn });
  assert.deepEqual(waiting, ["Firebase"]);
  assert.deepEqual(said, ["Firebase opened in your browser — click Authorize."]);
  assert.equal(state.get("railway"), "ready");
  assert.equal(state.get("firebase"), "waiting");
  // The next turn neither re-checks Railway nor starts a second Firebase sign-in.
  assert.deepEqual(await readyServices(root, { home: root, say: (text) => said.push(text), state, signIn }), ["Firebase"]);
  assert.deepEqual(calls, ["railway", "firebase"]);
  click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.get("firebase"), "ready");
  assert.deepEqual(await readyServices(root, { home: root, state, signIn }), []);
  assert.equal(said.length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test("readyServices: a service that cannot be got ready does not stop the turn", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-ready-"));
  fs.writeFileSync(path.join(root, "vercel.json"), "{}");
  const state = new Map();
  const waiting = await readyServices(root, { home: root, state, signIn: async () => { throw new Error("npm is offline"); } });
  assert.deepEqual(waiting, []);
  assert.equal(state.has("vercel"), false); // tried again next turn
  fs.rmSync(root, { recursive: true, force: true });
});
