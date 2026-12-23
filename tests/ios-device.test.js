import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parsePhones, selectPhone, parseCertificateSubjects, chooseTeam, iphoneSteps, nextIphoneStep,
  classifyRunnerFailure, harnessBundlePrefix, runnerBundleId, phoneEnv, parsePhoneApps,
  PHONE_REFUSED_CONTROL, waitForUnlock, readPhoneState, writePhoneState, phoneFailureAdvice,
} from "../mcp-server/src/ios-device.js";
import { setupPlan, automaticSteps } from "../mcp-server/src/machine-setup.js";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

// The shape `xcrun devicectl list devices --json-output` wrote on a real Mac (Xcode 26.4), trimmed.
const device = ({ id, udid, name, tunnel, transport, pairing = "paired", devMode = "enabled", type = "iPhone", reality = "physical" }) => ({
  identifier: id,
  connectionProperties: { pairingState: pairing, tunnelState: tunnel, ...(transport ? { transportType: transport } : {}) },
  deviceProperties: { name, developerModeStatus: devMode, osVersionNumber: "26.6" },
  hardwareProperties: { udid, platform: "iOS", reality, deviceType: type, marketingName: "iPhone 17 Pro Max" },
});
const listing = { result: { devices: [
  device({ id: "F3F35E15", udid: "00008150-001460262E05401C", name: "MyiPhone", tunnel: "disconnected", transport: "localNetwork" }),
  device({ id: "D43E17B1", udid: "00008110-001275603C43801E", name: "MyiPhone", tunnel: "unavailable" }),
  device({ id: "CE1B33EA", udid: "00008027-000D48A9223A402E", name: "Aaron’s iPad", tunnel: "unavailable", type: "iPad" }),
  device({ id: "SIM", udid: "SIMULATOR", name: "iPhone 16 Pro", tunnel: "connected", reality: "virtual" }),
] } };

test("devicectl's listing becomes phones: reachable means the tunnel is up or can be opened", () => {
  const phones = parsePhones(listing);
  assert.equal(phones.length, 3, "simulators are not phones");
  const [wifi, away] = phones;
  assert.equal(wifi.reachable, true);
  assert.equal(wifi.transport, "localNetwork");
  assert.equal(wifi.developerMode, true);
  assert.equal(away.reachable, false);
  assert.equal(parsePhones({}).length, 0);
});

test("--device phone picks the one reachable iPhone; a name or UDID picks that phone; anything else is not a phone", () => {
  const phones = parsePhones(listing);
  assert.equal(selectPhone(phones, "phone").phone.udid, "00008150-001460262E05401C");
  // Two phones share a name: the reachable one wins.
  assert.equal(selectPhone(phones, "MyiPhone").phone.udid, "00008150-001460262E05401C");
  assert.equal(selectPhone(phones, "00008110-001275603C43801E").phone.name, "MyiPhone");
  assert.equal(selectPhone(phones, "iPhone 16 Pro"), null, "a simulator name stays a simulator");
  assert.equal(selectPhone(phones, ""), null);
  assert.match(selectPhone([], "phone").error, /No iPhone is connected/);
  const two = [phones[0], { ...phones[1], reachable: true }];
  assert.match(selectPhone(two, "phone").error, /2 iPhones are connected/);
});

test("signing teams come from Apple Development certificates; expired ones and duplicates drop out", () => {
  const teams = parseCertificateSubjects([
    { subject: "UID=X, CN=Apple Development: someone@example.com (9TJPW6UQZ7), OU=L8S9YW5W2P, O=Aaron Horwin, C=US", notAfter: "Dec  8 21:30:21 2099 GMT" },
    { subject: "UID=Y, CN=Apple Development: Other Person (26XX3XZ7NM), OU=X29HP9D526, O=Some Company LLC, C=US", notAfter: "Jan  1 00:00:00 2099 GMT" },
    { subject: "UID=Z, CN=Apple Development: someone@example.com (AAAA), OU=L8S9YW5W2P, O=Aaron Horwin, C=US", notAfter: "Jan  1 00:00:00 2099 GMT" },
    { subject: "UID=W, CN=Apple Development: Old (BBBB), OU=OLDTEAM123, O=Gone, C=US", notAfter: "Jan  1 00:00:00 2001 GMT" },
    { subject: "CN=Developer ID Application: no team here" },
  ]);
  assert.deepEqual(teams.map((t) => t.id), ["L8S9YW5W2P", "X29HP9D526"]);
  assert.equal(teams[0].name, "Aaron Horwin");
  assert.equal(teams[1].name, "Some Company LLC");
});

test("the team is chosen by TAPP_IOS_TEAM, then the saved choice, then being the only one — never guessed", () => {
  const teams = [{ id: "AAAAAAAAAA", name: "Mine" }, { id: "BBBBBBBBBB", name: "Work" }];
  assert.equal(chooseTeam(teams, { env: { TAPP_IOS_TEAM: "bbbbbbbbbb" } }).team.id, "BBBBBBBBBB");
  assert.equal(chooseTeam(teams, { env: {}, saved: { team: "AAAAAAAAAA" } }).team.id, "AAAAAAAAAA");
  assert.equal(chooseTeam(teams, { env: {} }).ambiguous.length, 2);
  assert.equal(chooseTeam([teams[0]], { env: {} }).team.id, "AAAAAAAAAA");
  assert.equal(chooseTeam([], { env: {} }).none, true);
  assert.match(chooseTeam(teams, { env: { TAPP_IOS_TEAM: "CCCCCCCCCC" } }).error, /no Apple Development certificate/);
});

test("the steps stop at the first thing the person must do, and say exactly what it is", () => {
  const phone = parsePhones(listing)[0];
  const team = { id: "L8S9YW5W2P", name: "Aaron Horwin" };
  const at = (args) => nextIphoneStep(iphoneSteps({ platform: "darwin", xcode: "Xcode 26.4", ...args }));

  assert.equal(nextIphoneStep(iphoneSteps({ platform: "linux" })).id, "mac");
  assert.equal(at({ xcode: "" }).id, "xcode");
  assert.match(at({}).fix, /Settings → Accounts/);
  assert.equal(at({ teams: [team, { id: "X", name: "Y" }] }).id, "team");
  assert.match(at({ teams: [team], team }).fix, /Plug your iPhone/);
  assert.match(at({ teams: [team], team, phones: [{ ...phone, paired: false }] }).fix, /Trust This Computer/);
  assert.equal(at({ teams: [team], team, phones: [{ ...phone, reachable: false }] }).id, "connect");
  assert.match(at({ teams: [team], team, phones: [{ ...phone, developerMode: false }] }).fix, /Privacy & Security → Developer Mode/);

  const runner = at({ teams: [team], team, phones: [phone] });
  assert.equal(runner.id, "runner");
  assert.equal(runner.who, "tapp", "tapp's own step is labelled as tapp's, not handed to the person");

  const untrusted = { udid: phone.udid, team: team.id, ok: false, failure: "untrusted" };
  const trust = at({ teams: [team], team, phones: [phone], check: untrusted });
  assert.equal(trust.id, "trust-developer");
  assert.match(trust.fix, /VPN & Device Management/);

  // A check for another team, or another phone, does not count.
  assert.equal(at({ teams: [team], team, phones: [phone], check: { ...untrusted, team: "OTHER" } }).who, "tapp");
  const done = iphoneSteps({ platform: "darwin", xcode: "Xcode", teams: [team], team, phones: [phone], check: { udid: phone.udid, team: team.id, ok: true } });
  assert.equal(nextIphoneStep(done), null);
  assert.ok(done.every((step) => step.ok && step.text));
});

test("xcodebuild's failures become the one thing to do", () => {
  assert.equal(classifyRunnerFailure("The application could not be launched because the Developer App Certificate is not trusted. … has not been explicitly trusted by the user"), "untrusted");
  assert.equal(classifyRunnerFailure("Unable to launch: device is locked"), "locked");
  assert.equal(classifyRunnerFailure("error: No Account for Team \"L8S9YW5W2P\". Add a new account in Accounts settings"), "signing");
  assert.equal(classifyRunnerFailure("To use this device, enable Developer Mode in Settings"), "developer-mode");
  assert.equal(classifyRunnerFailure("something else entirely"), "failed");
});

test("each team gets its own harness bundle ids, because Apple refuses an app id another team registered", () => {
  assert.equal(harnessBundlePrefix("L8S9YW5W2P"), "dev.tapp.l8s9yw5w2p");
  assert.equal(runnerBundleId("L8S9YW5W2P"), "dev.tapp.l8s9yw5w2p.harness.uitests.xctrunner");
  const env = phoneEnv({ udid: "U", id: "C", name: "MyiPhone" }, { id: "L8S9YW5W2P" });
  assert.deepEqual(env, { TAPP_PHONE: "1", TAPP_UDID: "U", TAPP_PHONE_ID: "C", TAPP_PHONE_NAME: "MyiPhone", TAPP_IOS_TEAM: "L8S9YW5W2P", TAPP_HARNESS_BUNDLE_PREFIX: "dev.tapp.l8s9yw5w2p" });
  const pbx = fs.readFileSync(path.join(repo, "Harness/OCQAHarness.xcodeproj/project.pbxproj"), "utf8");
  assert.match(pbx, /PRODUCT_BUNDLE_IDENTIFIER = "\$\(TAPP_HARNESS_BUNDLE_PREFIX\)\.harness\.uitests";/);
  assert.match(pbx, /TAPP_HARNESS_BUNDLE_PREFIX = io\.github\.aarwitz\.tapp;/, "a simulator build keeps its old ids");
});

test("the phone's app list is the person's apps: not tapp's own runner, not hidden system apps", () => {
  const apps = parsePhoneApps({ result: { apps: [
    { bundleIdentifier: "com.chipotle.Chipotle", name: "Chipotle", removable: true },
    { bundleIdentifier: "com.sockbot.app", name: "Sockbot", removable: true, builtByDeveloper: true },
    { bundleIdentifier: "dev.tapp.l8s9yw5w2p.harness", name: "OCQAHarness", removable: true },
    { bundleIdentifier: "dev.tapp.l8s9yw5w2p.harness.uitests.xctrunner", name: "Runner", removable: true },
    { bundleIdentifier: "com.apple.mobilesafari", name: "Safari", removable: false },
    { bundleIdentifier: "com.example.clip", name: "Clip", removable: true, appClip: true },
  ] } }, { team: "L8S9YW5W2P" });
  assert.deepEqual(apps.map((a) => a.bundleId), ["com.chipotle.Chipotle", "com.sockbot.app"]);
  assert.equal(apps[1].fromDeveloper, true);
});

test("on a phone, controls that spend money, message someone or change the account are refused; ordinary ones are not", () => {
  for (const label of ["Place Order", "Buy now", "Send", "Delete account", "Sign Out", "Log out", "Subscribe", "Pay $4.99", "Start free trial", "Confirm", "Call"]) {
    assert.ok(PHONE_REFUSED_CONTROL.test(label), label);
  }
  for (const label of ["Menu", "Continue as guest", "Sign In", "Settings", "Posts", "Bookings", "Next", "Back", "Calendar"]) {
    assert.ok(!PHONE_REFUSED_CONTROL.test(label), label);
  }
  // The harness enforces the same words: keep the two lists one list.
  const swift = fs.readFileSync(path.join(repo, "Harness/OCQAHarnessUITests/ExplorerTests.swift"), "utf8");
  const pattern = swift.match(/let phoneRefusedPattern = #"(.+)"#/)?.[1];
  assert.equal(pattern, PHONE_REFUSED_CONTROL.source);
});

test("a locked phone is waited for briefly, then named — never a silent hang", async () => {
  // devicectl answers in the file named after --json-output; a fake writes it.
  const answers = [true, true, false];
  const run = async (command, args) => {
    const file = args[args.indexOf("--json-output") + 1];
    fs.writeFileSync(file, JSON.stringify({ result: { passcodeRequired: answers.shift() ?? false } }));
    return { code: 0, stdout: "", stderr: "" };
  };
  const said = [];
  const phone = { id: "C", name: "MyiPhone" };
  assert.deepEqual(await waitForUnlock(phone, { run, onProgress: (t) => said.push(t), pollMs: 1, sleep: async () => {} }), { unlocked: true });
  assert.match(said[0], /Unlock MyiPhone/);
  const stuck = async (command, args) => {
    fs.writeFileSync(args[args.indexOf("--json-output") + 1], JSON.stringify({ result: { passcodeRequired: true } }));
    return { code: 0, stdout: "", stderr: "" };
  };
  assert.deepEqual(await waitForUnlock(phone, { run: stuck, timeoutMs: 5, pollMs: 1, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }), { unlocked: false });
});

test("the runner check is remembered per phone in TAPP_HOME/iphone.json", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-iphone-"));
  try {
    assert.deepEqual(readPhoneState(home), {});
    writePhoneState(home, { team: "L8S9YW5W2P", checks: { U: { ok: true } } });
    assert.equal(readPhoneState(home).checks.U.ok, true);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("the setup card offers tapp's iPhone step only when it is the next thing to do", () => {
  const base = { platforms: { web: { available: true }, android: { adb: true }, ios: { xcode: "Xcode" }, macos: { accessibility: true } } };
  const engines = [{ id: "claude", state: "ok" }, { id: "codex", state: "ok" }];
  const ids = (report) => setupPlan({ report, engines, platform: "darwin" }).map((step) => step.id);
  assert.ok(!ids(base).includes("iphone"), "no iPhone report, nothing to press");
  const blocked = { ...base, platforms: { ...base.platforms, iphone: { ready: false, next: { id: "developer-mode", who: "you" } } } };
  assert.ok(!ids(blocked).includes("iphone"), "the person's step comes first");
  const ready = { ...base, platforms: { ...base.platforms, iphone: { ready: false, next: { id: "runner", who: "tapp" } } } };
  assert.deepEqual(automaticSteps(setupPlan({ report: ready, engines, platform: "darwin" })), ["iphone"]);
  const done = { ...base, platforms: { ...base.platforms, iphone: { ready: true, next: null } } };
  assert.equal(setupPlan({ report: done, engines, platform: "darwin" }).find((step) => step.id === "iphone").state, "done");
});

test("a run that fails for a reason the person can fix says how to fix it", () => {
  const phone = { name: "MyiPhone" };
  assert.match(phoneFailureAdvice("error: The application could not be launched because the Developer App Certificate is not trusted.", phone), /VPN & Device Management/);
  assert.match(phoneFailureAdvice("Unable to launch: device is locked", phone), /MyiPhone is locked/);
  assert.equal(phoneFailureAdvice("Test crashed with signal kill", phone), "");
});
