import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  SETUP_STEPS, setupPlan, automaticSteps, stepApplies, findNpm, runSetupStep, childEnv,
  toolsRoot, toolsBin, androidRoot,
} from "../mcp-server/src/machine-setup.js";
import { findBinary } from "../mcp-server/src/engines.js";

const bare = { platforms: { web: { available: false }, android: { adb: false }, ios: { xcode: "" }, macos: { accessibility: false } } };
const kitted = { platforms: { web: { available: true }, android: { adb: true }, ios: { xcode: "Xcode 26.4" }, macos: { accessibility: true } } };
const noEngines = [{ id: "claude", state: "missing" }, { id: "codex", state: "missing" }];

test("a bare Mac and a bare Windows machine each get a plan, and only the Apple steps are Apple-only", () => {
  const mac = setupPlan({ report: bare, engines: noEngines, platform: "darwin" });
  assert.deepEqual(mac.map((step) => step.id), ["chromium", "claude", "codex", "android", "xcode-clt", "xcode", "accessibility"]);
  // Everything tapp can do without asking anyone, and the three Apple will not let it finish.
  assert.deepEqual(automaticSteps(mac), ["chromium", "claude", "codex", "android"]);
  assert.deepEqual(mac.filter((step) => !step.automatic).map((step) => step.id), ["xcode-clt", "xcode", "accessibility"]);
  assert.ok(mac.filter((step) => !step.automatic).every((step) => step.state === "needs-you"));

  // Windows runs the Studio too: the web and Android steps are the same, and the Apple steps are
  // absent rather than failing — a Windows owner tests their website and their Android app.
  const windows = setupPlan({ report: bare, engines: noEngines, platform: "win32" });
  assert.deepEqual(windows.map((step) => step.id), ["chromium", "claude", "codex", "android"]);
  assert.deepEqual(automaticSteps(windows), ["chromium", "claude", "codex", "android"]);
  assert.equal(stepApplies(SETUP_STEPS.find((step) => step.id === "xcode"), "win32"), false);
  assert.equal(stepApplies(SETUP_STEPS.find((step) => step.id === "android"), "win32"), true);

  // A machine that has everything asks for nothing.
  const ready = setupPlan({ report: kitted, engines: [{ id: "claude", state: "ok" }, { id: "codex", state: "ok" }], platform: "darwin" });
  assert.deepEqual(automaticSteps(ready), []);
  assert.ok(ready.every((step) => step.state === "done"), JSON.stringify(ready));
  // Every step says what it is for, so a button is never a mystery.
  assert.ok(SETUP_STEPS.every((step) => step.why && step.label && step.target));
});

test("installs land inside TAPP_HOME, with npm's own prefix — no administrator, no PATH to edit", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-setup-"));
  try {
    const calls = [];
    const runImpl = async (command, args) => { calls.push({ command, args }); return { code: 0, tail: "" }; };
    const result = await runSetupStep("claude", { home, npm: "/usr/local/bin/npm", runImpl, platform: "darwin" });
    assert.deepEqual(result, { done: true, signIn: "claude" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "/usr/local/bin/npm");
    assert.deepEqual(calls[0].args, ["install", "--prefix", toolsRoot(home), "--cache", path.join(toolsRoot(home), ".npm-cache"),
      "--no-audit", "--no-fund", "--loglevel", "error", "@anthropic-ai/claude-code@latest"], "its own prefix and its own cache: no home directory is needed");
    assert.ok(toolsRoot(home).startsWith(home), "nothing is installed outside this machine's tapp folder");
    // A package.json makes the folder a plain npm prefix, and says it is disposable.
    const manifest = JSON.parse(fs.readFileSync(path.join(toolsRoot(home), "package.json"), "utf8"));
    assert.equal(manifest.private, true);
    assert.match(manifest.description, /Safe to delete/);

    // Codex is the same shape with the other package.
    const codex = await runSetupStep("codex", { home, npm: "npm", runImpl, platform: "win32" });
    assert.deepEqual(codex, { done: true, signIn: "codex" });
    assert.equal(calls[1].args.at(-1), "@openai/codex@latest");

    // And what tapp installed is what tapp finds, ahead of anything else on the machine.
    const binDir = toolsBin(home);
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    assert.equal(findBinary("claude", { env: { TAPP_HOME: home, PATH: "" }, home, platform: "darwin" }), path.join(binDir, "claude"));
    // On Windows the same package is a .cmd; a bare-name lookup would miss it.
    fs.writeFileSync(path.join(binDir, "codex.cmd"), "@echo off\n");
    assert.equal(findBinary("codex", { env: { TAPP_HOME: home, PATH: "" }, home, platform: "win32" }), path.join(binDir, "codex.cmd"));
    assert.equal(findBinary("codex", { env: { TAPP_HOME: home, PATH: "" }, home, platform: "darwin" }), "", "and a bare name is not invented on a Mac");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("Android is Google's platform-tools, fetched for this kind of machine and unpacked where the driver looks", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-setup-"));
  try {
    const asked = [];
    const fetchImpl = async (url) => {
      asked.push(url);
      return { ok: true, headers: { get: () => "2097152" }, body: (async function* () { yield Buffer.alloc(1024 * 1024, 1); yield Buffer.alloc(1024 * 1024, 2); })() };
    };
    const lines = [];
    // The real unpacker is `unzip`/`tar`; here it stands in and writes what Google's zip holds.
    const extractImpl = async (zip, destination) => {
      assert.ok(fs.existsSync(zip), "the download landed before anything unpacked it");
      assert.equal(fs.statSync(zip).size, 2 * 1024 * 1024);
      fs.mkdirSync(path.join(destination, "platform-tools"), { recursive: true });
      fs.writeFileSync(path.join(destination, "platform-tools", "adb"), "#!/bin/sh\n");
    };
    const result = await runSetupStep("android", { home, platform: "darwin", fetchImpl, extractImpl, onProgress: (text) => lines.push(text) });
    assert.deepEqual(result, { done: true });
    assert.deepEqual(asked, ["https://dl.google.com/android/repository/platform-tools-latest-darwin.zip"]);
    // Exactly where android-driver.js looks: <root>/platform-tools/adb.
    const adb = path.join(androidRoot(home), "platform-tools", "adb");
    assert.ok(fs.existsSync(adb));
    assert.equal(fs.statSync(adb).mode & 0o111, 0o111, "and it is runnable");
    assert.equal(fs.existsSync(path.join(androidRoot(home), "platform-tools.zip")), false, "the spent download is cleared away");
    assert.ok(lines.some((line) => /Downloading… 1 of 2 MB/.test(line)), lines.join(" | "));
    assert.ok(lines.some((line) => /adb is ready/.test(line)));

    // Windows gets Windows' build of the same thing.
    const windows = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-setup-win-"));
    await runSetupStep("android", { home: windows, platform: "win32", fetchImpl, extractImpl: async (zip, destination) => {
      fs.mkdirSync(path.join(destination, "platform-tools"), { recursive: true });
      fs.writeFileSync(path.join(destination, "platform-tools", "adb.exe"), "");
    } });
    assert.equal(asked.at(-1), "https://dl.google.com/android/repository/platform-tools-latest-windows.zip");
    fs.rmSync(windows, { recursive: true, force: true });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("the three Apple will not let a program finish open the right thing and say what to press", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-setup-"));
  try {
    const opened = [];
    const spawnImpl = (command, args) => { opened.push(`${command} ${args.join(" ")}`); return { unref() {} }; };
    const xcode = await runSetupStep("xcode", { home, platform: "darwin", spawnImpl });
    assert.match(xcode.waiting, /App Store is open at Xcode — press Get/);
    assert.match(opened[0], /^open macappstore:\/\/apps\.apple\.com\/app\/xcode\/id497799835$/);

    const access = await runSetupStep("accessibility", { home, platform: "darwin", spawnImpl });
    assert.match(access.waiting, /System Settings is open at Accessibility/);
    assert.match(opened[1], /x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_Accessibility/);

    // The command line tools have an installer of Apple's own; already-installed is simply done.
    const waiting = await runSetupStep("xcode-clt", { home, platform: "darwin", runImpl: async () => ({ code: 1, tail: "" }) });
    assert.match(waiting.waiting, /Apple's installer is open/);
    const already = await runSetupStep("xcode-clt", { home, platform: "darwin", runImpl: async () => ({ code: 1, tail: "xcode-select: error: command line tools are already installed" }) });
    assert.deepEqual(already, { done: true });

    // A step this machine has no business with is refused, not attempted.
    await assert.rejects(runSetupStep("xcode", { home, platform: "win32", spawnImpl }), /not something this kind of machine has/);
    await assert.rejects(runSetupStep("nonsense", { home }), /does not know how to set up/);
    await assert.rejects(runSetupStep("chromium", { home: "" }), /needs a TAPP_HOME/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("npm is found beside the node that is running, so a bundled runtime needs nothing on PATH", () => {
  // (Paths are this machine's flavour; what is under test is which name is looked for.)
  const exists = (file) => file === path.join("/opt/tapp/bin", "npm") || file === path.join("/opt/tapp/bin", "npm.cmd");
  assert.equal(findNpm({ execPath: "/opt/tapp/bin/node", platform: "darwin", exists }), path.join("/opt/tapp/bin", "npm"));
  assert.equal(findNpm({ execPath: "/opt/tapp/bin/node.exe", platform: "win32", exists }), path.join("/opt/tapp/bin", "npm.cmd"), "Windows wants npm.cmd, not npm");
  assert.equal(findNpm({ execPath: "/elsewhere/node", platform: "darwin", exists: () => false }), "npm", "else whatever PATH has");
});

test("a child install can find node, and has a working directory — the two things a bare PATH breaks", async () => {
  // npm is a script beginning `#!/usr/bin/env node`. On a machine driven by a bundled runtime
  // there is no `node` on PATH, and every install fails with "env: node: No such file or
  // directory" — which is exactly what happened the first time this ran for real (2026-12-06).
  const put = childEnv({ PATH: "/usr/bin:/bin" }, { execPath: "/opt/tapp/bin/node", delimiter: ":" });
  assert.equal(put.PATH, "/opt/tapp/bin:/usr/bin:/bin");
  const already = childEnv({ PATH: "/usr/bin:/opt/tapp/bin" }, { execPath: "/opt/tapp/bin/node", delimiter: ":" });
  assert.equal(already.PATH, "/usr/bin:/opt/tapp/bin", "and it is not added twice");
  assert.equal(childEnv({}, { execPath: "/opt/tapp/bin/node", delimiter: ":" }).PATH, "/opt/tapp/bin", "even when there was no PATH at all");
  assert.equal(childEnv({ PATH: "/usr/bin", TAPP_HOME: "/x" }, { execPath: "/opt/tapp/bin/node", delimiter: ":" }).TAPP_HOME, "/x", "the rest of the environment is untouched");

  // And the working directory a child is given has to exist, or the spawn itself fails.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-setup-"));
  try {
    const seen = [];
    await runSetupStep("claude", { home, npm: "npm", platform: "darwin", env: { PATH: "/usr/bin" }, execPath: "/opt/tapp/bin/node",
      runImpl: async (command, args, options) => { seen.push(options); return { code: 0, tail: "" }; } });
    assert.ok(fs.existsSync(seen[0].cwd), "the working directory exists before anything is spawned");
    assert.ok(seen[0].env.PATH.endsWith("/usr/bin") && seen[0].env.PATH !== "/usr/bin", "and node is on the child's PATH");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
