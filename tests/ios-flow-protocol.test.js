import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const source = fs.readFileSync("Harness/OCQAHarnessUITests/ExplorerTests.swift", "utf8");
const cliSource = fs.readFileSync("bin/tapp.js", "utf8");
const engineSource = fs.readFileSync("mcp-server/src/index.js", "utf8");
const productOperationsSource = fs.readFileSync("mcp-server/src/product-operations.js", "utf8");
const demoSettingsPath = "DemoApp/Sources/SettingsView.swift";
const hasDemoSettingsSource = fs.existsSync(demoSettingsPath);
const demoSettingsSource = hasDemoSettingsSource ? fs.readFileSync(demoSettingsPath, "utf8") : "";
const runFlowSource = fs.readFileSync("scripts/run-flow.sh", "utf8");
const quickCaptureSource = fs.readFileSync("scripts/quick-capture.sh", "utf8");

test("SDK/runtime mismatch uses one validated descriptor and preserves pre-step XCTest diagnostics", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-harness-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const writeTool = (name, code) => fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env node\n${code}`, { mode: 0o755 });
  writeTool("xcode-select", 'console.log("/Fake/Xcode.app/Contents/Developer")');
  writeTool("xcrun", `
const args = process.argv.slice(2);
if (args.includes('--show-sdk-version')) console.log('27.0');
else if (args[0] === 'xcresulttool') console.log(JSON.stringify({ testFailures:[{ failureText:'Failed to launch: fixture executable is missing' }] }));
else console.log(JSON.stringify({devices:{'com.apple.CoreSimulator.SimRuntime.iOS-26-5':[{udid:'FIXTURE-SIM',name:'iPhone fixture',state:'Booted'}]}}));
`);
  writeTool("xcodebuild", `
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '-version') { console.log('Xcode 27.0\\nBuild version ' + (process.env.FAKE_XCODE_BUILD || 'A')); process.exit(0); }
fs.appendFileSync(path.join(process.env.TAPP_HOME,'calls.jsonl'), JSON.stringify(args)+'\\n');
if (args[0] === 'build-for-testing') {
  if (process.env.FAKE_BUILD_FAIL) process.exit(65);
  fs.writeFileSync(path.join(process.env.TAPP_HOME,'harness-derived/Build/Products/Harness_iphonesimulator27.0.xctestrun'),'built with SDK 27.0');
} else {
  fs.mkdirSync(args[args.indexOf('-resultBundlePath')+1], {recursive:true});
  console.log("Test Case '-[ExplorerTests testReplayFlow]' failed (7.397 seconds)");
  console.log('error: Concrete launch failure from raw XCTest output');
  process.exit(65);
}
`);
  const products = path.join(dir, "harness-derived/Build/Products");
  fs.mkdirSync(products, { recursive: true });
  fs.writeFileSync(path.join(products, "Old_iphonesimulator26.5.xctestrun"), "stale");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TAPP_HOME: dir };
  const capture = (mode, extra = {}) => spawnSync("bash", ["scripts/quick-capture.sh", mode], { encoding: "utf8", env: { ...env, ...extra } });
  const ready = capture("prepare-harness");
  assert.equal(ready.status, 0, ready.stderr);
  const selected = path.join(products, "Harness_iphonesimulator27.0.xctestrun");
  assert.equal(ready.stdout.trim(), selected);
  assert.deepEqual(fs.readdirSync(products), [path.basename(selected)]);
  assert.equal(capture("harness-path").stdout.trim(), selected, "doctor and runner select the same SDK descriptor on OS 26.5");
  assert.equal(capture("prepare-harness").stdout.trim(), selected);
  const calls = () => fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(calls().length, 1, "warm compatible cache avoids a rebuild");
  assert.equal(capture("harness-path", { FAKE_XCODE_BUILD: "B" }).status, 1, "Xcode upgrade invalidates cache");
  assert.equal(capture("prepare-harness", { FAKE_XCODE_BUILD: "B" }).status, 0);
  assert.equal(calls().length, 2);

  const flow = path.join(dir, "startup.json");
  fs.writeFileSync(flow, JSON.stringify({ name: "startup", platform: "ios", app: "test.app", steps: Array.from({ length: 15 }, () => ({ wait_for: "Email" })) }));
  const evidence = path.join(dir, "evidence");
  const log = path.join(dir, "flow.log");
  const replay = spawnSync("bash", ["scripts/run-flow.sh", flow], { encoding: "utf8", env: { ...env, FAKE_XCODE_BUILD: "B", FLOW_LOG: log, TAPP_FLOW_EVIDENCE_DIR: evidence } });
  assert.equal(replay.status, 1, replay.stderr);
  assert.match(replay.stdout, /0\/15 executed/);
  assert.match(replay.stdout, /fixture executable is missing/);
  const command = calls().at(-1);
  assert.equal(command[command.indexOf("-xctestrun") + 1], selected);
  const report = JSON.parse(fs.readFileSync(path.join(evidence, "flow-report.json"), "utf8"));
  assert.equal(report.total, 15);
  assert.equal(report.executed, 0);
  assert.match(report.abortReason, /fixture executable is missing/);
  fs.rmSync(log + ".xctest-summary.json");
  const fallback = spawnSync("python3", ["scripts/flow_lib.py", "report", "--json", log], { encoding: "utf8" });
  assert.match(JSON.parse(fallback.stdout).abortReason, /Concrete launch failure/, "generic Test Case failed never masks a specific log error");
  assert.notEqual(capture("prepare-harness", { FAKE_XCODE_BUILD: "C", FAKE_BUILD_FAIL: "1" }).status, 0);
  assert.equal(capture("harness-path", { FAKE_XCODE_BUILD: "C" }).status, 1, "failed rebuild cannot reuse a stale descriptor");
});

test("iOS Flow normalization ignores compiler metadata instead of executing it", () => {
  const normalizer = source.match(/private func normalizeFlowStep[\s\S]*?\n    }\n\n    private func pollUntil/)?.[0] || "";
  assert.match(normalizer, /k\.hasPrefix\("__"\)/);
});

test("iOS Flow evidence preserves reusable Task provenance", () => {
  assert.match(source, /let taskName = \(raw\["__tappTask"\]/);
  assert.match(source, /let taskEvidence = taskName\.isEmpty/);
  assert.match(source, /escapeJSON\(taskName\)/);
});

test("iOS Flow replay refreshes a stale harness cache before execution", () => {
  assert.match(runFlowSource, /quick-capture\.sh" prepare-harness/);
});

test("iOS session and Flow login share one cold-launch-tolerant field finder", () => {
  const login = source.match(/private func sessionLogin[\s\S]*?\n    }\n\n    private func sessionBack/)?.[0] || "";
  assert.match(login, /fieldsDeadline = Date\(\)\.addingTimeInterval\(8\.0\)/);
  assert.match(login, /passwordField = secureFields\.first/);
  assert.match(login, /passwordField != nil && \(plainPasswordIndex\.map \{ index != \$0 \} \?\? true\)/);
  assert.match(source, /case "login":[\s\S]*?sessionLogin\(email: email, password: password\)/);
  assert.match(source, /func testReplayFlow[\s\S]*?case "login":[\s\S]*?sessionLogin\(email: email, password: password\)/);
});

test("iOS Flow replay retains an inspectable result bundle, log, source, and JSON report", () => {
  assert.match(runFlowSource, /TAPP_FLOW_EVIDENCE_DIR/);
  assert.match(runFlowSource, /-resultBundlePath "\$RESULT_BUNDLE"/);
  assert.match(runFlowSource, /cp "\$LOG" "\$EVIDENCE_DIR\/flow\.log"/);
  assert.match(runFlowSource, /flow-report\.json/);
});

test("iOS evidence preserves compiled release-contract identity and criticality", () => {
  assert.match(source, /flow\["releaseContract"\]/);
  assert.match(source, /"release-contract"/);
  assert.match(source, /contractCriticality/);
});

test("iOS PR exploration honors bounded UI Map waits and emits stable target evidence", () => {
  assert.match(source, /routeTimeouts: \[TimeInterval\]/);
  assert.match(source, /tapControlByLabel\(label, timeoutSeconds: directedTimeout\)/);
  assert.match(source, /OCQA_PR_TARGET:/);
  assert.match(source, /OCQA_NAVIGATION_ROOT:/);
});

test("iOS semantic taps try every exact-label match when duplicate SwiftUI controls exist", () => {
  assert.match(source, /let exactMatches = .*allElementsBoundByIndex/);
  assert.match(source, /for match in exactMatches where tryTap\(match\)/);
  assert.match(source, /let containsMatches = .*allElementsBoundByIndex/);
  assert.match(source, /if existedButNotHittable \{/);
  assert.match(source, /for _ in 0\.\.<3/);
});

test("iOS root normalization emits the real launch-sheet transition for map grounding", () => {
  const normalization = source.match(/private func navigateToRootScreen[\s\S]*?OCQA_STATE:navigated_to_root/)?.[0] || "";
  assert.match(normalization, /reason\\":\\"launch_sheet_dismiss/);
  assert.match(normalization, /OCQA_TRANSITION_RESOLVED:/);
  assert.match(normalization, /from\\":\\".*preTitle/);
  assert.match(normalization, /to\\":\\".*postTitle/);
});

test("iOS exploration attaches the true launch surface before root normalization", () => {
  const launchEvidence = source.match(/Record the TRUE initial screen[\s\S]*?navigateToRootScreen\(actionCount:/)?.[0] || "";
  assert.match(launchEvidence, /XCTAttachment\(screenshot: initialScreenshot\)/);
  assert.match(launchEvidence, /state_0_/);
  assert.match(launchEvidence, /add\(initialAttachment\)/);
});

test("iOS exploration opens video and preview only at the settled foreground boundary", () => {
  assert.match(source, /private func signalSettledVisualReady/);
  assert.match(source, /OCQA_STATE:visual_ready/);
  assert.match(source, /addingTimeInterval\(5\.0\)/);
  const launchBoundary = source.match(/waitForUIStability\(timeout: 2\.0\)[\s\S]*?OCQA_STATE:exploration_started/)?.[0] || "";
  assert.match(launchBoundary, /signalSettledVisualReady\(\)/);
  const exploreScript = quickCaptureSource.match(/  explore\)[\s\S]*?  tree\)/)?.[0] || "";
  assert.match(exploreScript, /run_harness_test .* &/);
  assert.match(exploreScript, /-f "\$VISUAL_READY_PATH"/);
  assert.match(exploreScript, /recordVideo --codec=h264/);
  assert.ok(exploreScript.indexOf('-f "$VISUAL_READY_PATH"') < exploreScript.indexOf('recordVideo --codec=h264'));
  assert.doesNotMatch(exploreScript, /Start video recording in background/);
});

test("native progress calls structural states what they are", () => {
  assert.match(cliSource, /structural states observed/);
  assert.match(engineSource, /structural states observed/);
});

test("init carries successful Xcode build evidence into both CLI and MCP application models", () => {
  assert.match(engineSource, /kind: "xcode-build-installed"/);
  assert.match(engineSource, /targetValidation: \{/);
  assert.match(productOperationsSource, /targetValidation: exploration\?\.targetValidation \|\| null/);
  assert.match(cliSource, /initializeProductProject/);
  assert.match(engineSource, /initializeProductProject/);
});

test("the native benchmark fault is explicit and disabled in ordinary DemoApp runs", { skip: !hasDemoSettingsSource }, () => {
  assert.match(demoSettingsSource, /environment\["TAPP_SEEDED_FAULT"\] == "hide-update-profile"/);
  assert.match(demoSettingsSource, /if !hidesUpdateProfileForSeededBenchmark/);
});

test("iOS deterministic Flow replay receives the same bounded launch arguments and environment as QA", () => {
  assert.match(runFlowSource, /os\.environ\.get\("OCQA_APP_LAUNCH_ARGS_JSON"/);
  assert.match(runFlowSource, /d\["OCQA_APP_LAUNCH_ARGS"\] = value/);
  assert.match(runFlowSource, /os\.environ\.get\("OCQA_APP_LAUNCH_ENV_JSON"/);
  assert.match(runFlowSource, /d\["OCQA_APP_LAUNCH_ENV"\] = value/);
  assert.match(runFlowSource, /JSON object with string values/);
});

test("iOS exploration maps a terminal tab sweep instead of leaving its destination disconnected", () => {
  assert.match(source, /pendingTransitionFrom = \(title: titleStr, actionKey: key, hash: stateHash\)\s+target\.tap\(\)/);
  assert.match(source, /Resolve exactly one outstanding terminal transition/);
  assert.match(source, /if let pending = pendingTransitionFrom, app\.state == \.runningForeground/);
  assert.match(source, /knownTransitions\["\\\(pending\.title\)\|\\\(pending\.actionKey\)"\] = terminalTitle/);
  assert.match(source, /OCQA_STATE:.*terminalTitle.*terminalControlsJSON/);
});

test("directed iOS PR exploration keeps its bounded budget on the selected surface", () => {
  assert.match(source, /if targetScreen\.isEmpty && !tabSweepDone && app\.state == \.runningForeground/);
  assert.match(source, /Directed PR exploration has already spent a reviewed map path/);
});

test("autonomous iOS QA starts from a fresh launch with the configured environment", () => {
  const autonomous = source.match(/func testAutonomousExploration\(\) \{[\s\S]*?let maxActions = self\.maxActions/)?.[0] || "";
  assert.match(autonomous, /app\.terminate\(\)/);
  assert.match(autonomous, /app\.launchArguments = appLaunchArgs/);
  assert.match(autonomous, /app\.launchEnvironment = appLaunchEnv/);
  assert.match(autonomous, /app\.launch\(\)/);
  assert.match(autonomous, /controlled-state run/);
});

test("iOS exploration records structural transitions even when the visible title is unchanged", () => {
  assert.match(source, /pendingTransitionFrom: \(title: String, actionKey: String, hash: String\)\?/);
  assert.match(source, /if pending\.hash != stateHash/);
  assert.match(source, /fromHash.*pending\.hash.*toHash.*stateHash/);
  assert.match(source, /if pending\.hash != terminalHash/);
});

test("iOS loop detection requires a cycle across distinct structural states", () => {
  assert.match(source, /Set\(recent\.suffix\(2\)\)\.count == 2/);
  assert.match(source, /Set\(recent\.suffix\(3\)\)\.count == 3/);
  assert.match(source, /Set\(recentScreenTitles\.suffix\(2\)\)\.count == 2/);
  assert.match(source, /Set\(recentScreenTitles\.suffix\(3\)\)\.count == 3/);
});

test("iOS unresponsive findings come from confirmed control taps, not recovery streaks", () => {
  assert.doesNotMatch(source, /title\":\"Unresponsive UI\".*repeated_state_count/);
  assert.match(source, /Control may be unresponsive/);
  assert.match(source, /observeControlResponse\(previousContent: preContentSig\)/);
});

test("iOS recovery does not spend a second action after exhausting the requested budget", () => {
  const exhaustedBackRecovery = source.match(/Back didn't change screens[\s\S]*?Stuck on this screen/)?.[0] || "";
  assert.match(exhaustedBackRecovery, /if actionCount >= maxActions \{ break \}/);
  const deadEndRecovery = source.match(/tryGoBack does swipe-down[\s\S]*?Swipe right \(back gesture\)/)?.[0] || "";
  assert.match(deadEndRecovery, /if actionCount >= maxActions \{ break \}/);
});

test("iOS exploration ends a successful sign-in/sign-out cycle without false persistence or trap findings", () => {
  const authCycle = source.match(/Signing out after a successful login[\s\S]*?Persistence probe/)?.[0] || "";
  assert.match(authCycle, /authSucceeded && detectedInputs\.contains\(where: \{ \$0\.secure \}\)/);
  assert.match(authCycle, /OCQA_STATE:auth_cycle_complete/);
  assert.match(authCycle, /break/);
});

test("iOS hang detection excludes determinate progress bars", () => {
  const loadingDetector = source.match(/private func hasIndeterminateLoadingIndicator[\s\S]*?\n    \}/)?.[0] || "";
  assert.match(loadingDetector, /activityIndicators\.allElementsBoundByIndex/);
  assert.match(loadingDetector, /indicator\.value as\? String/);
  assert.match(loadingDetector, /value\.isEmpty.*value == "in progress".*value == "loading"/);
  assert.match(source, /if screenVisitCount\[titleStr\].*hasIndeterminateLoadingIndicator\(\)/s);
});

test("iOS exploration does not call an exhausted internal candidate pool a user-visible dead end", () => {
  assert.doesNotMatch(source, /issues\.append\(\(type: "dead_end"/);
  assert.match(source, /only the stronger navigation-trap path below emits a finding/);
});

test("iOS unconditional launch crashes are classified before the outer watchdog timeout", () => {
  assert.match(quickCaptureSource, /simctl launch.*APP_BUNDLE/);
  assert.match(quickCaptureSource, /kill -0.*PREFLIGHT_PID/);
  assert.match(quickCaptureSource, /OCQA_ISSUE:.*App crashed during launch preflight/);
  assert.match(quickCaptureSource, /severity.*critical/);
  assert.match(quickCaptureSource, /configured launch args\/env skip this probe/i);
});

test("iOS caller time-budget exhaustion is partial evidence, not an app defect", () => {
  assert.match(quickCaptureSource, /time budget; evidence is partial/);
  assert.match(quickCaptureSource, /\\\"timedOut\\\":true/);
  assert.doesNotMatch(quickCaptureSource, /OCQA_ISSUE:.*explore_timeout/);
});

test("iOS blank detection uses semantic content rather than raw container count", () => {
  assert.match(source, /let visibleTextInventory = visionTextInventory\(elements\)/);
  assert.match(source, /let contentInteractables = interactable\.filter/);
  assert.match(source, /!isNavBackButton\(\$0\)/);
  assert.match(source, /if visibleTextInventory\.isEmpty && contentInteractables\.isEmpty/);
  assert.doesNotMatch(source, /if elements\.count < 5 && interactable\.count == 0/);
});

test("iOS in-run crash detection records a terminated process even when relaunch succeeds", () => {
  const earlyCrashCheck = source.match(/Early crash check[\s\S]*?After a submit\/login tap/)?.[0] || "";
  assert.match(earlyCrashCheck, /let stateAfterAction = app\.state/);
  assert.match(earlyCrashCheck, /stateAfterAction == \.notRunning/);
  assert.match(earlyCrashCheck, /issues\.append\(\(type: "crash", severity: "critical"/);
  assert.match(earlyCrashCheck, /app\.activate\(\)/);
  assert.ok(
    earlyCrashCheck.indexOf("stateAfterAction == .notRunning") < earlyCrashCheck.indexOf("app.activate()"),
    "the original process termination must be recorded before recovery can mask it",
  );
});

test("iOS field-persistence findings agree with the completed issue count", () => {
  const persistenceDetector = source.match(/for \(memKey, typed\) in typedFieldMemory[\s\S]*?Keyboard occlusion/)?.[0] || "";
  assert.match(persistenceDetector, /issues\.append\(\(type: "state_persistence", severity: "medium"/);
  assert.match(persistenceDetector, /OCQA_ISSUE:.*state_persistence/);
  assert.ok(
    persistenceDetector.indexOf('issues.append((type: "state_persistence"') < persistenceDetector.indexOf("OCQA_ISSUE:"),
    "the completion counter must be updated before the public issue marker is emitted",
  );
});

test("TM-922: a name shared with a box hidden behind the screen resolves to the visible one", () => {
  // Subscripting a query by identifier aborts the run with "Multiple matching elements found"
  // when a sign-in screen sits under a full-screen cover; the tap path must enumerate instead.
  const tap = source.slice(source.indexOf("private func sessionTapById"), source.indexOf("private func resolveFieldByHint"));
  assert.doesNotMatch(tap, /tryTap\(query\[identifier\]\)/, "tap must not subscript by identifier");
  assert.match(tap, /matching\(identifier: identifier\)\.allElementsBoundByIndex/);
  assert.match(source, /private func preferVisible\(/);
  const prefer = source.slice(source.indexOf("private func preferVisible"), source.indexOf("private func resolveFieldByHint"));
  assert.match(prefer, /filter \{ \$0\.isHittable \}/, "the visible (hittable) match wins");
  assert.match(prefer, /boxes that are all on screen/, "two visible matches are named in plain words");
  // type resolves through the same preference, and reports the ambiguity instead of guessing
  const resolve = source.slice(source.indexOf("private func resolveFieldByHint"), source.indexOf("private func fieldDesc"));
  assert.match(resolve, /preferVisible\(hits, name: hint\)/);
  assert.match(source, /if !lastAmbiguity\.isEmpty \{ lastTypeFailure = lastAmbiguity; return false \}/);
  assert.match(source, /case "ambiguous":\s+detail = lastAmbiguity/);
});

test("iOS harness never subscripts a query with free text longer than 128 characters (TM-899)", () => {
  assert.match(source, /func byText\(_ text: String\) -> XCUIElement \{\s*if text\.count <= 128 \{ return self\[text\] \}/);
  assert.match(source, /label == %@ OR value == %@ OR title == %@ OR identifier == %@/);
  // flow targets, taps and waits all go through the guarded lookup
  assert.doesNotMatch(source, /\bq\[target\]/);
  assert.doesNotMatch(source, /\bquery\[(identifier|trimmed)\]/);
  assert.doesNotMatch(source, /app\.(buttons|staticTexts|textFields|secureTextFields|textViews)\[(label|id|identifier|target)\]/);
});

test("TM-897: a tap whose centre is under the tab bar scrolls, and fails as covered rather than passing", () => {
  const tap = source.slice(source.indexOf("private func sessionTapById"), source.indexOf("private func resolveFieldByHint"));
  assert.match(tap, /coveredByTabBar\(el\)[\s\S]*existedButNotHittable = true/, "a partly covered element must be treated as not reachable, so the swipe-up retry runs");
  assert.ok(tap.indexOf("coveredByTabBar(el)") < tap.indexOf("el.tap()"), "the cover check must come before the first tap");
  assert.match(tap, /existedButCovered \{ return "covered" \}/);
  assert.match(source, /case "covered":[^\n]*under the tab bar/);
  assert.match(source, /private func coveredByTabBar[\s\S]*barFrame\.contains\(CGPoint\(x: elFrame\.midX, y: elFrame\.midY\)\)/);
  assert.match(source, /isTabItem/, "tapping a tab bar item itself must stay allowed");
});

test("TM-1464: a late iOS 'Save Password?' offer is declined before it can fail the steps after sign-in", () => {
  const body = source.slice(source.indexOf("private func dismissPasswordSaveOffer"));
  const helper = body.slice(0, body.indexOf("private func sessionBack"));
  assert.match(helper, /com\.apple\.springboard/, "the sheet is SpringBoard's, so it is looked for there");
  assert.match(helper, /label CONTAINS\[c\] 'password'/, "only an offer about a password is declined in SpringBoard");
  assert.match(helper, /label BEGINSWITH\[c\] 'Save Password'/, "inside the app only beside the offer's own text, never an app's own Not Now");
  const flow = source.slice(source.indexOf("var lastLoginAt: Date? = nil"));
  assert.match(flow, /handleSystemAlert\(mode: "dismiss"\) \?\? dismissPasswordSaveOffer\(within: 1\.5\)/, "sign-in waits briefly for the offer");
  assert.match(flow, /if status == "pass" \{ lastLoginAt = Date\(\) \}/, "a successful sign-in starts the watch");
  assert.match(flow, /Date\(\)\.timeIntervalSince\(at\) < 20, let pressed = dismissPasswordSaveOffer\(\)/, "each step of the next 20 seconds checks first");
  assert.match(flow, /if tapStatus != "ok", let pressed = dismissPasswordSaveOffer\(\) \{[\s\S]{0,400}tapStatus = sessionTapById\(target\)/, "a covered tap declines the offer and taps again");
});

test("TM-1464: iOS honours optional: true like web, Android and macOS (a failed optional step is a skip)", () => {
  assert.match(source, /if status == "fail" && isOptionalFlowStep\(step\) \{\s*status = "skip"\s*detail = "optional — \\\(detail\)"/);
  const appDeath = source.indexOf("// App-death is a hard failure for any step");
  assert.ok(source.indexOf("isOptionalFlowStep(step) {") < appDeath, "an app crash is never turned into a skip");
});

test("any id the tree lists can be tapped, waited for and typed into, whatever control carries it", () => {
  // Apple Maps' search box is a search field: the tree listed its id and every tap said not_found.
  const tap = source.slice(source.indexOf("private func sessionTapById"), source.indexOf("private func preferVisible"));
  assert.match(tap, /app\.searchFields/);
  assert.match(tap, /tryTapNamed\(app\.descendants\(matching: \.any\)\)/);
  const field = source.slice(source.indexOf("private func resolveFieldByHint"), source.indexOf("private func fieldDesc"));
  assert.match(field, /app\.searchFields\.allElementsBoundByIndex/);
  assert.equal(source.match(/identifier == %@ OR label == %@ OR label CONTAINS\[c\] %@/g)?.length, 2, "wait and presence checks match ids too");
  assert.match(source, /rawValue: 45\)"\) \{ return "searchField" \}/);
});
