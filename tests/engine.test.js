// The engine module contract: importable without side effects (no server start), with the
// exports both surfaces (CLI verbs, MCP tools) build on — plus target-resolution behavior.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAndroidSdkRoot } from "../mcp-server/src/android-driver.js";
import { resolveJavaRuntime, storagePreflight } from "../mcp-server/src/environment-preflight.js";

const engine = await import("../mcp-server/src/index.js");

test("an ended native session surfaces its XCTest cause instead of a missing-session or timeout summary", () => {
  const log = "error: Failed to get matching snapshot: No matches found for NavigationBar\nTest Case '-[ExplorerTests testInteractiveSession]' failed (7.397 seconds)";
  assert.equal(engine.sessionFailureReason(log), "Failed to get matching snapshot: No matches found for NavigationBar");
  assert.match(engine.sessionFailureReason(""), /process exited/);
  assert.equal(engine.sessionFailureReason("error: Snapshot contained qa@example.test", { email: "qa@example.test" }), "error: Snapshot contained [redacted]");
});

test("large simulator and installed-app inventories remain parseable", { skip: process.platform === "win32" }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-large-inventory-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Hosted macOS runners have enough runtimes/devices to exceed the diagnostic output cap.
  const devices = Array.from({ length: 1200 }, (_, index) => ({
    name: `iPhone fixture ${index}`, udid: `device-${index}`, state: index === 1199 ? "Booted" : "Shutdown", isAvailable: true,
  }));
  const apps = Object.fromEntries(Array.from({ length: 1200 }, (_, index) => [
    `com.example.app${index}`, { ApplicationType: "User", CFBundleDisplayName: `App ${index}` },
  ]));
  fs.writeFileSync(path.join(dir, "devices.json"), JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-26-4": devices } }));
  fs.writeFileSync(path.join(dir, "apps.json"), JSON.stringify(apps));
  fs.writeFileSync(path.join(dir, "xcrun"), `#!/usr/bin/env node\nconst fs = require('fs'); process.stdout.write(fs.readFileSync(process.env.TAPP_INVENTORY_FIXTURE + (process.argv.includes('listapps') ? '/apps.json' : '/devices.json')));\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "plutil"), `#!/usr/bin/env node\nprocess.stdout.write(require('fs').readFileSync(process.argv.at(-1)));\n`, { mode: 0o755 });
  const script = `const e = await import(${JSON.stringify(new URL("../mcp-server/src/index.js", import.meta.url).href)}); console.log(JSON.stringify({ sim: await e.ensureBootedSim(), apps: await e.listInstalledUserApps() }));`;
  const result = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, TAPP_INVENTORY_FIXTURE: dir },
  }));
  assert.equal(result.sim.error, undefined);
  assert.equal(result.sim.booted.udid, "device-1199");
  assert.equal(result.apps.error, undefined);
  assert.equal(result.apps.apps.length, 1200);
  assert.equal(result.apps.apps.at(-1).bundleId, "com.example.app1199");
});

test("storage preflight blocks a full evidence volume before it can become a false app crash", () => {
  const result = storagePreflight(process.cwd(), { statfs: () => ({ bavail: 10, bsize: 4096 }) });
  assert.equal(result.ok, false);
  assert.equal(result.level, "blocked");
  assert.match(result.message, /run was not started.*no app-crash finding/i);
});

test("storage preflight warns while preserving a usable volume", () => {
  const result = storagePreflight(process.cwd(), { statfs: () => ({ bavail: 500_000, bsize: 4096 }) });
  assert.equal(result.ok, true);
  assert.equal(result.level, "warning");
  assert.match(result.message, /iOS builds can require several GiB/);
});

test("Android source builds can use an explicitly installed but unlinked JDK", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-java-home-"));
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, process.platform === "win32" ? "java.exe" : "java"), "fixture");
  const runtime = resolveJavaRuntime({ JAVA_HOME:home, PATH:"" }, { probe:() => ({ status:0, stderr:'openjdk version "17.0.1"' }) });
  assert.equal(runtime.javaHome, home);
  assert.equal(runtime.major, 17);
  assert.match(runtime.version, /17\.0\.1/);
});

test("Android source builds reject Java versions older than the documented minimum", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-java-old-"));
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, process.platform === "win32" ? "java.exe" : "java"), "fixture");
  assert.equal(resolveJavaRuntime({ JAVA_HOME:home, PATH:"" }, { probe:() => ({ status:0, stderr:'java version "1.8.0_402"' }) }), null);
});

test("Android source builds derive the SDK root from the same adb discovery path as device testing", () => {
  const sdk = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-android-sdk-"));
  const platformTools = path.join(sdk, "platform-tools");
  fs.mkdirSync(platformTools);
  fs.writeFileSync(path.join(platformTools, process.platform === "win32" ? "adb.exe" : "adb"), "fixture");
  assert.equal(resolveAndroidSdkRoot({ ANDROID_SDK_ROOT:sdk, PATH:"" }), sdk);
});

test("coordinate session taps resolve to the smallest semantic element under the point", () => {
  const target = engine.semanticTargetAtPoint([
    { id:"container", hittable:true, frame:{ x:0, y:0, width:300, height:300 } },
    { id:"settings-tab", label:"Settings", hittable:true, frame:{ x:220, y:250, width:70, height:40 } },
  ], 250, 270);
  assert.equal(target, "settings-tab");
});

test("coordinate session taps fall back to a labelled non-hittable control, never a container", () => {
  const elements = [
    { id:"root", label:"Feed", hittable:false, type:"Group", frame:{ x:0, y:0, width:400, height:800 } },
    { id:"Message", label:"Message", hittable:false, type:"Button", frame:{ x:320, y:740, width:70, height:50 } },
  ];
  // A custom tab button can report hittable=false at its own center yet respond to an element
  // tap; resolve it so the harness retry path takes over instead of a dead raw coordinate tap.
  assert.equal(engine.semanticTargetAtPoint(elements, 355, 765), "Message");
  // But a labelled non-hittable container must not hijack a tap aimed at empty space inside it.
  assert.equal(engine.semanticTargetAtPoint(elements, 200, 300), "");
});

test("engine is import-safe and exports the shared surface", () => {
  for (const name of [
    "startMcpServer",
    "runQaIos",
    "runQaWeb",
    "runQaAndroid",
    "runExploreTarget",
    "startManagedWebTarget",
    "stopManagedWebTarget",
    "startManagedWebInteractiveSession",
    "buildAndroidApp",
    "prepareAndroidInteractiveTarget",
    "captureUiTree",
    "openApp",
    "ensureBootedSim",
    "captureScreenshotImage",
    "resolveAppTarget",
    "resolveInstalledAppTarget",
    "buildAppForSim",
    "installAppOnBootedSim",
    "replacingInstalledBuildNotice",
    "listInstalledUserApps",
    "findXcodeContainer",
    "explorationEnvFromArgs",
    "formatScreen",
    "qaNextSteps",
    "recordingUnavailableReason",
    "focusInteractiveSession",
    "agentFacingElements",
  ]) {
    assert.equal(typeof engine[name], "function", `${name} exported`);
  }
});

test("a build that overwrites an installed app says so, and names the way to avoid it", async () => {
  const engine = await import("../mcp-server/src/index.js");
  // Reported from the field: `tapp open` with no target took the directory path,
  // built, and replaced a simulator build that had been deliberately pointed at a
  // local backend — silently, and the clean install wiped its data too. The run
  // then tested a different configuration than the operator believed.
  const notice = engine.replacingInstalledBuildNotice("com.example.app");
  assert.match(notice, /Replacing the installed build of com\.example\.app/);
  assert.match(notice, /data is wiped/, "the clean install destroys the old app's state — say it");
  assert.match(notice, /pass the bundle id: com\.example\.app/, "name the non-destructive alternative");
  // Nothing to say when there is no id to name.
  assert.equal(engine.replacingInstalledBuildNotice(""), "");
  assert.equal(engine.replacingInstalledBuildNotice(undefined), "");
});

test("tree resolves an installed app without building the Xcode repository beside it", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-inspect-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, "App.xcodeproj"));
  const apps = [{ bundleId: "com.example.sandbox", name: "Sandbox" }];
  const result = await engine.resolveInstalledAppTarget("", { cwd, listApps: async () => ({ apps }) });
  assert.equal(result.bundleId, "com.example.sandbox");
  assert.equal(result.targetResolution.kind, "installed-application");
  assert.deepEqual(fs.readdirSync(cwd), ["App.xcodeproj"]);
});

test("tree preserves model intent and reports ambiguous or missing installed targets", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-inspect-model-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".tapp"));
  const apps = [{ bundleId: "com.example.staging", name: "Staging" }, { bundleId: "com.example.other", name: "Other" }];
  const opts = { cwd, listApps: async () => ({ apps }) };
  const ambiguous = await engine.resolveInstalledAppTarget("", opts);
  assert.equal(ambiguous.details.reason, "target-selection-required");
  assert.deepEqual(ambiguous.details.choices.map((choice) => choice.command), ["npx -y @aarwitz/tapp@latest tree com.example.staging", "npx -y @aarwitz/tapp@latest tree com.example.other"]);
  const model = { kind: "tapp-application-model", application: { defaultTargetId: "staging" }, targets: [
    { id: "staging", platform: "ios", runtime: { bundleId: "com.example.staging" } },
    { id: "other", platform: "ios", runtime: { bundleId: "com.example.other" } },
  ] };
  const writeModel = () => fs.writeFileSync(path.join(cwd, ".tapp/application-model.json"), JSON.stringify(model));
  writeModel();
  assert.equal((await engine.resolveInstalledAppTarget("", opts)).bundleId, "com.example.staging");
  assert.equal((await engine.resolveInstalledAppTarget(cwd, opts)).bundleId, "com.example.staging");
  model.targets[0].runtime.bundleId = "com.example.missing";
  writeModel();
  assert.match((await engine.resolveInstalledAppTarget("", opts)).error, /not installed/);
  delete model.application.defaultTargetId;
  writeModel();
  assert.equal((await engine.resolveInstalledAppTarget("", { ...opts, listApps: async () => ({ apps: [apps[1]] }) })).details.reason, "target-selection-required");
  fs.writeFileSync(path.join(cwd, ".tapp/application-model.json"), "broken");
  assert.match((await engine.resolveInstalledAppTarget("", opts)).error, /Cannot read/);
});

test("tree never installs an artifact or falls back from a mistyped explicit target", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-inspect-artifact-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, "Sandbox.app"));
  const opts = { cwd, listApps: async () => ({ apps: [] }), isInstalled: async () => false };
  assert.match((await engine.resolveInstalledAppTarget("Sandbox.app", opts)).error, /installed app/);
  assert.match((await engine.resolveInstalledAppTarget("com.example.missing", opts)).error, /not installed/);
  assert.equal((await engine.resolveInstalledAppTarget("", opts)).details.reason, "app-not-installed");
  assert.equal((await engine.resolveInstalledAppTarget("com.apple.Preferences", { ...opts, isInstalled: async () => true })).bundleId, "com.apple.Preferences");
});

test("agent-facing trees omit empty native hierarchy containers but retain actionable controls", () => {
  const elements = engine.agentFacingElements([
    { type:"XCUIElementTypeApplication", role:"other", label:"", id:"", frame:{ x:0, y:0, width:390, height:844 } },
    { type:"XCUIElementTypeOther", role:"other", label:"", id:"", frame:{ x:0, y:0, width:390, height:844 } },
    { type:"XCUIElementTypeStaticText", role:"text", label:"Update Profile", frame:{ x:20, y:80, width:160, height:30 } },
    { type:"XCUIElementTypeButton", role:"button", label:"Save Changes", id:"save-profile", frame:{ x:20, y:500, width:350, height:44 } },
    { type:"XCUIElementTypeTextField", role:"textField", label:"", id:"", frame:{ x:20, y:200, width:350, height:44 } },
  ]);
  assert.deepEqual(elements.map((element) => element.role), ["text", "button", "textField"]);
});

test("native recording failures become concise actionable evidence warnings", () => {
  assert.match(engine.recordingUnavailableReason("Host recording is already in progress — Resource busy"), /recorder is busy/);
  assert.match(engine.recordingUnavailableReason("WARNING: Could not start simulator video recording"), /could not start/);
  assert.match(engine.recordingUnavailableReason("WARNING: No video on a real iPhone (simulator-only recorder); screenshots are kept."), /real iPhone is not recorded/);
  assert.match(engine.recordingUnavailableReason(""), /did not produce/);
});

test("runExploreTarget refuses to guess without an application model", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-explore-nomodel-"));
  const r = await engine.runExploreTarget({ projectDir: dir });
  assert.ok(r.error && /application model/i.test(r.error), r.error);
});

test("runExploreTarget surfaces an unreadable application model instead of falling back", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-explore-badmodel-"));
  fs.mkdirSync(path.join(dir, ".tapp"));
  fs.writeFileSync(path.join(dir, ".tapp", "application-model.json"), "{ not json");
  const r = await engine.runExploreTarget({ projectDir: dir });
  assert.ok(r.error && /unreadable/i.test(r.error), r.error);
});

test("runExploreTarget stops (does not silently pick) when the model target is ambiguous", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-explore-ambiguous-"));
  fs.mkdirSync(path.join(dir, ".tapp"));
  fs.writeFileSync(path.join(dir, ".tapp", "application-model.json"), JSON.stringify({
    kind: "tapp-application-model",
    application: { name: "multi", platforms: ["web"], targetIds: ["a", "b"] },
    targets: [
      { id: "a", platform: "web", name: "A", sourcePath: "a", runtime: { ownedUrl: null } },
      { id: "b", platform: "web", name: "B", sourcePath: "b", runtime: { ownedUrl: null } },
    ],
    requirements: [],
  }));
  const r = await engine.runExploreTarget({ projectDir: dir });
  assert.ok(r.error && /select one with --target/i.test(r.error), r.error);
});

test("runExploreTarget requires a confirmed Android application id before building", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-explore-android-"));
  fs.mkdirSync(path.join(dir, ".tapp"));
  fs.writeFileSync(path.join(dir, ".tapp", "application-model.json"), JSON.stringify({
    kind: "tapp-application-model",
    application: { name: "droid", platforms: ["android"], targetIds: ["app"] },
    targets: [
      { id: "app", platform: "android", name: "app", sourcePath: "app",
        build: { tool: "gradle-wrapper", projectDir: ".", task: ":app:assembleDebug" },
        runtime: { applicationId: null } },
    ],
    requirements: [],
  }));
  const r = await engine.runExploreTarget({ projectDir: dir });
  assert.ok(r.error && /application id/i.test(r.error), r.error);
});

test("source-focused Android preparation selects one modeled target and builds its APK", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-focus-android-source-"));
  fs.mkdirSync(path.join(dir, ".tapp"));
  fs.mkdirSync(path.join(dir, "demoapp"), { recursive:true });
  fs.writeFileSync(path.join(dir, ".tapp", "application-model.json"), JSON.stringify({
    kind:"tapp-application-model",
    application:{ name:"android-corpus", platforms:["android"], targetIds:["demo", "shop"] },
    targets:[
      { id:"demo", platform:"android", name:"demoapp", sourcePath:"demoapp", build:{ projectDir:".", task:":demoapp:assembleDebug" }, runtime:{ applicationId:"io.tapp.demo" } },
      { id:"shop", platform:"android", name:"shopdemo", sourcePath:"shopdemo", build:{ projectDir:".", task:":shopdemo:assembleDebug" }, runtime:{ applicationId:"io.tapp.shop" } },
    ],
    requirements:[],
  }));
  const realDir = fs.realpathSync(dir);
  const apkPath = path.join(realDir, "demoapp", "build", "outputs", "apk", "debug", "demoapp-debug.apk");
  const prepared = await engine.prepareAndroidInteractiveTarget({
    projectDir:dir,
    target:"demoapp",
    build:async (options) => {
      assert.equal(options.task, ":demoapp:assembleDebug");
      assert.equal(options.moduleDir, path.join(realDir, "demoapp"));
      fs.mkdirSync(path.dirname(apkPath), { recursive:true });
      fs.writeFileSync(apkPath, "apk");
      return { apkPath, task:options.task, gradleProjectDir:options.gradleProjectDir, moduleDir:options.moduleDir };
    },
  });
  assert.equal(prepared.appId, "io.tapp.demo");
  assert.equal(prepared.selectedTarget.name, "demoapp");
  assert.equal(path.basename(prepared.apkPath), "demoapp-debug.apk");
});

test("QA next steps match the package-only surface without leaking MCP calls", () => {
  const next = engine.qaNextSteps({ findings: [{ type: "missing_asset" }] }, "cli");
  assert.match(next.join(" "), /npx -y @aarwitz\/tapp@latest report latest/);
  assert.match(next.join(" "), /--baseline <report\.json>/);
  assert.match(next.join(" "), /npx -y @aarwitz\/tapp@latest run <file>/);
  assert.doesNotMatch(next.join(" "), /tapp_look|baselineFindings|tapp_session/);
});

test("an inconclusive exploration leads with the one step that unblocks coverage", () => {
  const login = engine.qaNextSteps({ inconclusive: true, stopReason: "login-wall-no-credentials", findings: [] });
  assert.match(login[0], /testEmail.*testPassword/);
  const budget = engine.qaNextSteps({ inconclusive: true, stopReason: "time-budget-exhausted", findings: [] });
  assert.match(budget[0], /timeoutSeconds/);
  const launch = engine.qaNextSteps({ inconclusive: true, stopReason: "coverage-floor-not-met", findings: [] });
  assert.match(launch[0], /tapp_look/);
  const conclusive = engine.qaNextSteps({ inconclusive: false, findings: [] });
  assert.doesNotMatch(conclusive.join(" "), /testEmail|timeoutSeconds|check the app launches/);
});

test("long Xcode output retains the final actionable compiler error", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-xcode-tail-"));
  const bin = path.join(dir, "bin");
  const project = path.join(dir, "Product.xcodeproj");
  fs.mkdirSync(bin);
  fs.mkdirSync(project);
  const fakeXcodebuild = path.join(bin, "xcodebuild");
  fs.writeFileSync(fakeXcodebuild, `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeSync(1, "build noise\\n".repeat(8000));
fs.writeSync(1, "/fixture/Product.swift:1:1: error: The file update.sample could not be opened\\n");
process.exit(65);
`);
  fs.chmodSync(fakeXcodebuild, 0o755);
  const moduleUrl = new URL("../mcp-server/src/index.js", import.meta.url).href;
  const script = `
    const engine = await import(${JSON.stringify(moduleUrl)});
    const result = await engine.buildAppForSim({ container:${JSON.stringify(project)}, scheme:"Product" });
    process.stdout.write(JSON.stringify(result));
  `;
  const result = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH || ""}`, TAPP_HOME: path.join(dir, "home") },
  }));
  assert.match(result.error, /Build failed \(scheme Product\)/);
  assert.match(result.details.errors.join("\n"), /update\.sample/);
});

test("findXcodeContainer prefers a workspace, skips Pods, accepts a container path directly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-xc-"));
  fs.mkdirSync(path.join(dir, "App", "MyApp.xcodeproj"), { recursive: true });
  fs.mkdirSync(path.join(dir, "App", "MyApp.xcworkspace"), { recursive: true });
  fs.mkdirSync(path.join(dir, "Pods", "Decoy.xcodeproj"), { recursive: true });

  const picked = engine.findXcodeContainer(dir);
  assert.ok(picked.endsWith("MyApp.xcworkspace"), `workspace preferred, got ${picked}`);

  const direct = engine.findXcodeContainer(path.join(dir, "App", "MyApp.xcodeproj"));
  assert.ok(direct.endsWith("MyApp.xcodeproj"), "a container path resolves to itself");

  fs.rmSync(path.join(dir, "App", "MyApp.xcworkspace"), { recursive: true });
  const projOnly = engine.findXcodeContainer(dir);
  assert.ok(projOnly.endsWith("MyApp.xcodeproj"), "falls back to the project");
  assert.ok(!projOnly.includes("Pods"), "Pods decoys are skipped");
});

test("explorationEnvFromArgs maps creds, overrides, and the interactive channel", () => {
  const env = engine.explorationEnvFromArgs({
    testEmail: "qa@example.com",
    testPassword: "secret",
    inputOverrides: { "id:email_field": "qa@example.com", "  ": "dropped", empty: "" },
    interactive: true,
    interactiveResponsePath: "/tmp/resp.json",
  });
  assert.equal(env.OCQA_TEST_EMAIL, "qa@example.com");
  assert.equal(env.OCQA_TEST_PASSWORD, "secret");
  assert.equal(env.OCQA_CREDENTIALS_EXPLICIT, "1");
  assert.equal(env.OCQA_INTERACTIVE_INPUT, "1");
  assert.equal(env.OCQA_INPUT_RESPONSE_PATH, "/tmp/resp.json");
  const overrides = JSON.parse(env.OCQA_INPUT_OVERRIDES_JSON);
  assert.deepEqual(overrides, { "id:email_field": "qa@example.com" }, "blank keys/values dropped");
});

test("interactive channel is NOT enabled without a response path", () => {
  const env = engine.explorationEnvFromArgs({ interactive: true });
  assert.equal(env.OCQA_INTERACTIVE_INPUT, undefined);
});

test("remote AI requires explicit opt-in — an ambient API key is not consent", () => {
  assert.equal(engine.remoteAiOptedIn({ ANTHROPIC_API_KEY: "sk-ant-ambient" }), false);
  assert.equal(engine.remoteAiOptedIn({ ANTHROPIC_API_KEY: "sk", TAPP_ENABLE_REMOTE_AI: "1" }), true);
  assert.equal(engine.remoteAiOptedIn({ TAPP_ENABLE_REMOTE_AI: "true" }), true);
  assert.equal(engine.remoteAiOptedIn({ TAPP_SUBSCRIPTION_TOKEN: "tok" }), true, "Tapp subscription token is explicit");
  assert.equal(engine.remoteAiOptedIn({ AUTOTAP_SUBSCRIPTION_TOKEN: "tok" }), false, "the retired AUTOTAP_ token is no longer honored");
  assert.equal(engine.remoteAiOptedIn({}), false);
});

test("isInsideDir rejects sibling directories sharing a path prefix", () => {
  assert.equal(engine.isInsideDir("/repos/tapp", "/repos/tapp/flows/x.yml"), true);
  assert.equal(engine.isInsideDir("/repos/tapp", "/repos/tapp"), true);
  assert.equal(engine.isInsideDir("/repos/tapp", "/repos/tapp-malicious/x.yml"), false);
  assert.equal(engine.isInsideDir("/repos/tapp", "/repos/tapp/../evil"), false);
});

test("formatScreen counts Link controls as links, not buttons", () => {
  const out = engine.formatScreen("Landing", [
    { type: "Link", role: "button", label: "Docs", frame: { x: 0, y: 0, width: 80, height: 20 } },
    { type: "Link", role: "button", label: "Pricing", frame: { x: 0, y: 30, width: 80, height: 20 } },
    { type: "Button", role: "button", label: "Sign up", frame: { x: 0, y: 60, width: 80, height: 30 } },
  ]);
  assert.match(out, /2 links/);
  assert.match(out, /1 button\b/);
  assert.doesNotMatch(out, /3 buttons/);
});

test("quick-capture writes NO default credentials — the credential lock depends on their absence", () => {
  // Field report № 8: baked-in qa@example.com/Tapp123! defaults meant testEmail was never
  // empty inside the harness, so the credential-surface lock (catalogue-and-stop) never
  // engaged and a signed-out run submitted a login against production. The config must carry
  // the caller's value or an EMPTY string — never an invented account.
  const script = fs.readFileSync(new URL("../scripts/quick-capture.sh", import.meta.url), "utf8");
  assert.doesNotMatch(script, /qa@example\.com|Tapp123!/, "no invented default credentials");
  const emailLines = script.match(/"OCQA_TEST_EMAIL": "\$\{OCQA_TEST_EMAIL:-\}"/g) || [];
  const passwordLines = script.match(/"OCQA_TEST_PASSWORD": "\$\{OCQA_TEST_PASSWORD:-\}"/g) || [];
  assert.equal(emailLines.length, 2, "both config writers pass the email through empty-default");
  assert.equal(passwordLines.length, 2, "both config writers pass the password through empty-default");
});

test("a verbose/full screen readout lists every control, not just the default cap", () => {
  const elements = Array.from({ length: 28 }, (_, i) => ({
    type: "Button", role: "button", label: `Tab ${i + 1}`, isEnabled: true,
    frame: { x: 0, y: i * 30, width: 80, height: 28 },
  }));
  // Field issue #9: the Controls line is capped by default (24), while full:true lists every control.
  const capped = engine.formatScreen("Home", elements);
  assert.match(capped, /… and 4 more/);
  assert.doesNotMatch(capped, /Tab 28/);

  const full = engine.formatScreen("Home", elements, { full: true });
  assert.match(full, /Tab 28/);
  assert.doesNotMatch(full, /… and \d+ more/);
});

test("evidence from a source checkout goes to ~/.tapp, never into the repository (TM-651)", () => {
  // The clearing-out (evidence-retention.js) only walks TAPP_HOME/captures; anything written
  // into the repository was never cleared. Every writer now defaults to ~/.tapp.
  const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const capture = read("scripts/quick-capture.sh");
  assert.match(capture, /TAPP_RUNTIME_HOME="\$\{TAPP_HOME:-\$HOME\/\.tapp\}"/);
  assert.doesNotMatch(capture, /\$PROJECT_ROOT\/captures/);
  assert.doesNotMatch(read("mcp-server/src/index.js"), /path\.join\(repoRoot, "captures"\)/);
  for (const p of ["scripts/ci-gate.sh", "scripts/corpus-sweep.sh", "scripts/coverage-eval.sh"]) {
    // corpus-sweep and coverage-eval are private-only (not in the public allowlist), so in the
    // published tree there is nothing to read — and a shipped test must not fail on that.
    if (!fs.existsSync(new URL(`../${p}`, import.meta.url))) continue;
    assert.doesNotMatch(read(p), /"\$ROOT"?\/captures|\$\{TAPP_HOME:-\$ROOT\}/, p);
  }
});
