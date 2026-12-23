// Real iPhones: the same XCUITest harness the simulator runs, on a phone plugged into this Mac.
//
// What is different on a phone, and why each part of this file exists:
//
// - The harness must be code-signed by a developer team that has this phone registered. Apple
//   allows nothing else, and tapp cannot sign for anyone: it builds the runner on this Mac with
//   the person's own team (a free Apple ID works; Xcode re-signs it on every build, so its
//   seven-day expiry never reaches them). Bundle ids are made per team, because an app id one
//   team has registered is refused to every other team.
// - The runner cannot read this Mac's disk. Config travels in the environment
//   (TEST_RUNNER_OCQA_CONFIG_JSON); a file the host writes for the harness (a session command,
//   an answer to a question) is copied into the runner's own tmp/ under the same name with
//   `xcrun devicectl device copy`; small answers come back on stdout, which xcodebuild streams.
// - A few things only the person can do — sign in to Xcode, trust this computer, turn on
//   Developer Mode, trust their own developer certificate — so tapp names the one that is next,
//   checks it really is done, and never guesses. `iphoneSteps` is that list; the doctor, the
//   Studio's setup card and the agent's health tool all show it.
// - It is someone's real phone: the harness declines permission prompts instead of allowing
//   them and never presses a control that could spend money, message someone or change their
//   account (PHONE_REFUSED_CONTROL, mirrored in the harness).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

/** Keep in step with phoneRefusedPattern in Harness/OCQAHarnessUITests/ExplorerTests.swift. */
export const PHONE_REFUSED_CONTROL = /\b(buy|purchase|pay|checkout|check out|place order|order now|subscribe|start (free )?trial|donate|tip|send|post|publish|share|transfer|withdraw|deposit|call|dial|book|reserve|confirm|delete|remove|erase|wipe|reset|sign ?out|log ?out|deactivate|close account|unsubscribe|unfollow|block|report)\b/i;

/** Words that pick "the phone that is plugged in" rather than a simulator: `--device phone`. */
export const PHONE_KEYWORDS = Object.freeze(["phone", "real", "device"]);

const DEVICECTL_TIMEOUT_MS = 60_000;

/** A child process as a promise: never throws for a non-zero exit. */
export function runTool(command, args = [], { timeoutMs = DEVICECTL_TIMEOUT_MS, cwd, env } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    let child;
    try {
      child = spawn(command, args, { cwd, env: env || process.env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: 127, stdout: "", stderr: String(error.message || error) });
      return;
    }
    const timer = setTimeout(() => { if (!done) { try { child.kill("SIGKILL"); } catch { /* gone */ } } }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (error) => { if (done) return; done = true; clearTimeout(timer); resolve({ code: 127, stdout, stderr: stderr + String(error.message || error) }); });
    child.on("close", (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
  });
}

// devicectl prints its human table on stdout and writes JSON only to a file.
async function devicectlJson(args, { run = runTool, timeoutMs } = {}) {
  const file = path.join(os.tmpdir(), `tapp-devicectl-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.json`);
  const r = await run("xcrun", ["devicectl", ...args, "--json-output", file], { timeoutMs });
  let json = null;
  try { json = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* reported below */ }
  try { fs.rmSync(file, { force: true }); } catch { /* fine */ }
  if (!json) return { error: (r.stderr || r.stdout || "devicectl gave no answer").trim().split("\n").filter((l) => !/provisioning paramter|manage create/.test(l)).slice(-3).join(" ") || "devicectl gave no answer" };
  if (json.error) return { error: json.error.userInfo?.NSLocalizedDescription?.string || json.error.domain || "devicectl failed", json };
  return { json };
}

/** Phones (and iPads) devicectl knows about, as plain facts. Pure: the input is devicectl's JSON. */
export function parsePhones(json) {
  const devices = json?.result?.devices || [];
  return devices
    .filter((d) => d?.hardwareProperties?.reality === "physical" && d?.hardwareProperties?.platform === "iOS")
    .map((d) => {
      const conn = d.connectionProperties || {};
      const props = d.deviceProperties || {};
      const hw = d.hardwareProperties || {};
      // "unavailable": not reachable now. "connected"/"disconnected": reachable, the tunnel just
      // isn't open yet (devicectl opens it on first use) — over the cable or the same Wi-Fi.
      const reachable = conn.tunnelState === "connected" || conn.tunnelState === "disconnected";
      return {
        id: d.identifier,
        udid: hw.udid || "",
        name: props.name || hw.marketingName || "iPhone",
        model: hw.marketingName || hw.productType || "",
        kind: hw.deviceType || "iPhone",
        os: props.osVersionNumber || "",
        paired: conn.pairingState === "paired",
        reachable,
        transport: conn.transportType || "",
        developerMode: props.developerModeStatus === "enabled",
        lastSeen: conn.lastConnectionDate || "",
      };
    });
}

export async function listPhones({ run = runTool } = {}) {
  const r = await devicectlJson(["list", "devices"], { run });
  if (r.error) return { error: r.error, phones: [] };
  return { phones: parsePhones(r.json) };
}

/**
 * Which phone a `--device` value means. A phone's name, UDID or CoreDevice id picks it; one of
 * PHONE_KEYWORDS picks the one phone that is reachable now. `null` means "not a phone" — the
 * caller goes on to simulators.
 */
export function selectPhone(phones, wanted) {
  const w = String(wanted || "").trim().toLowerCase();
  if (!w) return null;
  const all = phones || [];
  const exact = all.find((p) => p.udid.toLowerCase() === w || String(p.id).toLowerCase() === w)
    || all.find((p) => p.name.toLowerCase() === w && p.reachable)
    || all.find((p) => p.name.toLowerCase() === w);
  if (exact) return { phone: exact };
  if (!PHONE_KEYWORDS.includes(w)) return null;
  const reachable = all.filter((p) => p.reachable && p.kind === "iPhone");
  if (reachable.length === 1) return { phone: reachable[0] };
  if (!reachable.length) return { error: "No iPhone is connected to this Mac. Plug it in with a cable and unlock it (after the first time, being on the same Wi-Fi is enough). `npx -y @aarwitz/tapp@latest doctor` lists every setup step." };
  return { error: `${reachable.length} iPhones are connected — ${reachable.map((p) => `${p.name} (${p.udid})`).join(", ")}. Pass the one you mean as --device.` };
}

// ---- Signing ------------------------------------------------------------------------------

/** "Apple Development" certificates in the login keychain → the teams this Mac can sign for. */
export function parseCertificateSubjects(entries) {
  const teams = new Map();
  for (const { subject = "", notAfter = "" } of entries) {
    const team = subject.match(/\bOU\s*=\s*([A-Z0-9]{10})\b/)?.[1];
    if (!team) continue;
    const expires = notAfter ? Date.parse(notAfter) : NaN;
    if (Number.isFinite(expires) && expires < Date.now()) continue;
    const name = subject.match(/\bO\s*=\s*([^,/]+?)\s*(?:,|\/|$)/)?.[1] || team;
    const person = subject.match(/CN\s*=\s*Apple Development:\s*([^,/]+?)\s*(?:\(|,|\/|$)/)?.[1] || "";
    if (!teams.has(team)) teams.set(team, { id: team, name, person });
  }
  return [...teams.values()];
}

export async function signingTeams({ run = runTool } = {}) {
  const found = await run("security", ["find-certificate", "-a", "-c", "Apple Development", "-p"], { timeoutMs: 15_000 });
  const pems = (found.stdout || "").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  const entries = [];
  for (const pem of pems) {
    const file = path.join(os.tmpdir(), `tapp-cert-${process.pid}-${entries.length}.pem`);
    fs.writeFileSync(file, pem);
    const r = await run("openssl", ["x509", "-in", file, "-noout", "-subject", "-enddate"], { timeoutMs: 10_000 });
    try { fs.rmSync(file, { force: true }); } catch { /* fine */ }
    const subject = (r.stdout.match(/^subject=\s*(.+)$/m) || [])[1] || "";
    const notAfter = (r.stdout.match(/^notAfter=\s*(.+)$/m) || [])[1] || "";
    entries.push({ subject, notAfter });
  }
  return parseCertificateSubjects(entries);
}

/** One harness bundle-id prefix per team: Apple refuses an app id another team registered. */
export function harnessBundlePrefix(team) {
  return `dev.tapp.${String(team || "").toLowerCase().replace(/[^a-z0-9]/g, "")}`;
}
export function runnerBundleId(team) { return `${harnessBundlePrefix(team)}.harness.uitests.xctrunner`; }

// ---- What tapp remembers about phones (TAPP_HOME/iphone.json) -----------------------------

function statePath(home) { return path.join(home, "iphone.json"); }
export function readPhoneState(home) {
  try { return JSON.parse(fs.readFileSync(statePath(home), "utf8")); } catch { return {}; }
}
export function writePhoneState(home, state) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(statePath(home), JSON.stringify(state, null, 2) + "\n");
}

/** The team to sign with: TAPP_IOS_TEAM, else the one the person chose, else the only one. */
export function chooseTeam(teams, { env = process.env, saved = {} } = {}) {
  const wanted = String(env.TAPP_IOS_TEAM || saved.team || "").trim().toUpperCase();
  if (wanted) {
    const match = teams.find((t) => t.id === wanted);
    return match ? { team: match } : { error: `The signing team ${wanted} has no Apple Development certificate on this Mac. Teams here: ${teams.map((t) => `${t.id} (${t.name})`).join(", ") || "none"}.` };
  }
  if (teams.length === 1) return { team: teams[0] };
  if (!teams.length) return { none: true };
  return { ambiguous: teams };
}

// ---- The steps, each checked ---------------------------------------------------------------

/**
 * Everything between "I have an iPhone" and "tapp runs on it", in order, each with what tapp
 * found and — when it is not done — exactly what to do. Pure, so the doctor, the setup card and
 * the agent all say the same thing and tests can pin it.
 */
export function iphoneSteps({ platform = process.platform, xcode = "", teams = [], team = null, teamChoice = null, phones = [], phone = null, check = null } = {}) {
  const steps = [];
  const add = (id, ok, text, fix = "", who = "you") => { steps.push({ id, ok: !!ok, text, fix: ok ? "" : fix, who: ok ? "" : who }); return !!ok; };
  if (!add("mac", platform === "darwin", platform === "darwin" ? "This is a Mac" : "A real iPhone needs a Mac", "Apple's tools for iPhones run only on a Mac. tapp cannot reach an iPhone from this machine.")) return steps;
  if (!add("xcode", !!xcode, xcode || "Xcode is not installed", "Install Xcode from the App Store (it is large, so give it a while), open it once and let it finish installing its components.")) return steps;
  const signedIn = add("apple-id", teams.length > 0,
    team ? `Signing with ${team.name} (${team.id})` : teams.length ? `Xcode can sign with ${teams.map((t) => `${t.name} (${t.id})`).join(", ")}` : "Xcode is not signed in to an Apple ID",
    "Open Xcode → Settings → Accounts, press +, choose Apple ID and sign in. A free Apple ID is enough. If you are already signed in, select your team there and press Manage Certificates → + → Apple Development.");
  if (signedIn && !team) {
    add("team", false, `More than one signing team: ${(teamChoice || teams).map((t) => `${t.name} (${t.id})`).join(", ")}`,
      "Tell tapp which team to sign its test runner with: `npx -y @aarwitz/tapp@latest doctor --ios-team TEAMID` (or set TAPP_IOS_TEAM).");
  }
  const target = phone || phones.find((p) => p.reachable && p.kind === "iPhone") || phones.find((p) => p.kind === "iPhone") || null;
  if (!target) {
    add("connect", false, "No iPhone has been connected to this Mac", "Plug your iPhone into this Mac with a cable and unlock it. When it asks whether to trust this computer, tap Trust and enter its passcode.");
    return steps;
  }
  const label = `${target.name}${target.model ? ` (${target.model}${target.os ? `, iOS ${target.os}` : ""})` : ""}`;
  if (!add("trust-computer", target.paired, target.paired ? `${label} trusts this Mac` : `${label} has not trusted this Mac yet`,
    "Unlock the iPhone with the cable plugged in. When it asks “Trust This Computer?”, tap Trust and enter its passcode.")) return steps;
  if (!add("connect", target.reachable, target.reachable ? `${label} is connected${target.transport === "localNetwork" ? " over Wi-Fi" : target.transport === "wired" ? " by cable" : ""}` : `${label} is not connected right now`,
    "Plug the iPhone in with a cable and unlock it. Once it has been set up, being on the same Wi-Fi as this Mac is enough.")) return steps;
  if (!add("developer-mode", target.developerMode, target.developerMode ? "Developer Mode is on" : "Developer Mode is off",
    "On the iPhone: Settings → Privacy & Security → Developer Mode (near the bottom), turn it on and tap Restart. After it restarts, unlock it and tap Turn On. (The switch only appears after the iPhone has been connected to this Mac.)")) return steps;
  if (!team) return steps;
  const forThis = check && check.udid === target.udid && check.team === team.id ? check : null;
  if (forThis?.ok) {
    add("runner", true, `tapp's test runner is signed and runs on ${target.name}`);
    return steps;
  }
  const failure = forThis?.failure || "";
  if (failure === "untrusted") {
    add("runner", true, "tapp's test runner is built, signed and installed");
    add("trust-developer", false, "The iPhone does not trust your developer certificate yet",
      "On the iPhone: Settings → General → VPN & Device Management. Under Developer App, tap your Apple ID, then Trust. Then ask tapp to check again.");
    return steps;
  }
  const fixes = {
    locked: "Unlock the iPhone and keep it unlocked (and awake) while tapp checks it.",
    "developer-mode": "Developer Mode is not on yet: on the iPhone, Settings → Privacy & Security → Developer Mode, turn it on and restart.",
    signing: `Xcode could not sign tapp's runner with ${team.name} (${team.id}). Open Xcode → Settings → Accounts, make sure you are signed in and the team is listed, then ask tapp to check again.${forThis?.detail ? ` Xcode said: ${forThis.detail}` : ""}`,
    "free-limit": "A free Apple ID may create only a few app ids a week, and that limit is used up. Wait for it to reset (up to seven days), or sign in with a paid Apple Developer account.",
    failed: `The check did not pass.${forThis?.detail ? ` Xcode said: ${forThis.detail}` : ""} Ask tapp to check again; if it repeats, the full log is in ${forThis?.log || "TAPP_HOME"}.`,
  };
  add("runner", false, forThis ? "tapp's test runner did not start on the iPhone" : "tapp has not set up its test runner on this iPhone yet",
    failure ? fixes[failure] || fixes.failed : "tapp builds its test runner, signs it with your team, installs it on the iPhone and starts it once (a minute or two the first time; keep the phone unlocked). In the Studio press Install iPhone test runner, or run `npx -y @aarwitz/tapp@latest doctor --fix`; the first run on the phone also does it.",
    failure ? "you" : "tapp");
  return steps;
}

/** What xcodebuild's failure means for the person, from its words. */
export function classifyRunnerFailure(text = "") {
  const t = String(text);
  if (/not been explicitly trusted|Untrusted Developer|invalid code signature|profile has not been explicitly trusted|could not be launched because .*trust/i.test(t)) return "untrusted";
  if (/Developer Mode (is )?(disabled|not enabled|off)|enable Developer Mode/i.test(t)) return "developer-mode";
  if (/device is locked|is passcode protected|Unlock .{1,40} to Continue|device was locked|while it is locked/i.test(t)) return "locked";
  if (/maximum number of|App ID limit|too many App IDs|limit (of|on) .*app/i.test(t)) return "free-limit";
  if (/No Account for Team|No signing certificate|requires a development team|No profiles for|Signing for .* requires|Provisioning profile|doesn't include the currently selected device|not registered/i.test(t)) return "signing";
  return "failed";
}

/**
 * Whether the phone is locked. A locked phone does not refuse a test — xcodebuild just waits,
 * silently and for ever (seen: ten minutes of nothing) — so tapp asks before every start.
 */
export async function phoneLocked(phone, { run = runTool } = {}) {
  const r = await devicectlJson(["device", "info", "lockState", "--device", phone.id], { run, timeoutMs: 30_000 });
  if (r.error) return { error: r.error };
  return { locked: r.json?.result?.passcodeRequired === true };
}

/** Ask for an unlock and wait a minute for it. `{ unlocked: false }` means say so and stop. */
export async function waitForUnlock(phone, { onProgress = () => {}, timeoutMs = 60_000, pollMs = 2_000, run = runTool, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let state = await phoneLocked(phone, { run });
  if (state.error || !state.locked) return { unlocked: true };
  onProgress(`Unlock ${phone.name} — tapp is waiting for it (and keep it unlocked while tapp runs).`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    state = await phoneLocked(phone, { run });
    if (state.error || !state.locked) return { unlocked: true };
  }
  return { unlocked: false };
}

export function lockedMessage(phone) {
  return `${phone.name} is locked. Unlock it and keep it unlocked while tapp runs (Settings → Display & Brightness → Auto-Lock → Never helps for long runs), then try again.`;
}

/**
 * When a run on the phone fails for a reason the person can fix, the sentence that says how;
 * "" when the failure is not one of those (the raw error then stands on its own).
 */
export function phoneFailureAdvice(text, phone) {
  const failure = classifyRunnerFailure(text);
  if (failure === "untrusted") return `${phone.name} does not trust your developer certificate. On the iPhone: Settings → General → VPN & Device Management → under Developer App tap your Apple ID → Trust. Then try again.`;
  if (failure === "locked") return lockedMessage(phone);
  if (failure === "developer-mode") return "Developer Mode is off on the iPhone: Settings → Privacy & Security → Developer Mode, turn it on and restart.";
  return "";
}

/** The environment the iOS scripts read to drive a phone instead of a simulator. */
export function phoneEnv(phone, team) {
  return {
    TAPP_PHONE: "1",
    TAPP_UDID: phone.udid,
    TAPP_PHONE_ID: phone.id,
    TAPP_PHONE_NAME: phone.name,
    TAPP_IOS_TEAM: team.id,
    TAPP_HARNESS_BUNDLE_PREFIX: harnessBundlePrefix(team.id),
  };
}

/**
 * Build, sign and start tapp's runner on the phone once, and remember the answer. This is the
 * only step tapp does on the person's behalf; it is also the proof that the ones before it —
 * signing, Developer Mode, trusting the developer — are truly done.
 */
export async function checkRunner({ phone, team, home, packageRoot, onProgress = () => {}, run = runTool }) {
  const env = { ...process.env, ...phoneEnv(phone, team), ...(home ? { TAPP_HOME: home } : {}) };
  const script = path.join(packageRoot, "scripts", "quick-capture.sh");
  const logDir = path.join(home, "iphone");
  fs.mkdirSync(logDir, { recursive: true });
  const log = path.join(logDir, `runner-check-${phone.udid}.log`);
  onProgress(`Building tapp's test runner and signing it with ${team.name} (${team.id})…`);
  const prepared = await run("bash", [script, "prepare-harness"], { env, cwd: packageRoot, timeoutMs: 20 * 60 * 1000 });
  let detail = "";
  let failure = "";
  let ok = false;
  let text = `${prepared.stdout}\n${prepared.stderr}`;
  const xctestrun = (prepared.stdout || "").trim().split("\n").pop() || "";
  if (prepared.code !== 0 || !xctestrun.endsWith(".xctestrun")) {
    failure = classifyRunnerFailure(text);
    if (failure === "failed") failure = "signing";
  } else {
    // Locked is not a property of the setup, so it is answered and never remembered as the check.
    if (!(await waitForUnlock(phone, { onProgress, run })).unlocked) return { udid: phone.udid, team: team.id, ok: false, failure: "locked", locked: true, detail: lockedMessage(phone) };
    onProgress(`Installing it on ${phone.name} and starting it once — keep the iPhone unlocked…`);
    const started = await run("xcodebuild", ["test-without-building", "-xctestrun", xctestrun, "-destination", `id=${phone.udid}`,
      "-only-testing:OCQAHarnessUITests/DeviceCheckTests/testRunnerStarts"], { env: { ...env, TEST_RUNNER_OCQA_ON_DEVICE: "1" }, cwd: packageRoot, timeoutMs: 5 * 60 * 1000 });
    text += `\n${started.stdout}\n${started.stderr}`;
    ok = /OCQA_DEVICE_CHECK:ok/.test(started.stdout);
    if (!ok) failure = classifyRunnerFailure(text);
  }
  if (!ok) detail = (text.split("\n").map((l) => l.trim()).filter((l) => /error|failed|trust|locked|signing|provision/i.test(l) && l.length < 400).slice(-2).join(" ")).slice(0, 300);
  try { fs.writeFileSync(log, text); } catch { /* the answer below still stands */ }
  const check = { udid: phone.udid, team: team.id, ok, failure: ok ? "" : failure, detail, log, at: new Date().toISOString() };
  const state = readPhoneState(home);
  writePhoneState(home, { ...state, checks: { ...(state.checks || {}), [phone.udid]: check } });
  onProgress(ok ? `tapp's runner works on ${phone.name}.` : `Not yet: ${failure}.`);
  return check;
}

/** Everything the doctor/setup card/agent need, gathered once. Cheap: no build, no app launch. */
export async function iphoneReadiness({ home, platform = process.platform, xcode = "", env = process.env, wanted = "", run = runTool } = {}) {
  if (platform !== "darwin" || !xcode) return { phones: [], teams: [], team: null, steps: iphoneSteps({ platform, xcode }) };
  const [{ phones, error }, teams] = await Promise.all([listPhones({ run }), signingTeams({ run })]);
  const saved = home ? readPhoneState(home) : {};
  const choice = chooseTeam(teams, { env, saved });
  const team = choice.team || null;
  const picked = wanted ? selectPhone(phones, wanted) : null;
  const phone = picked?.phone || phones.find((p) => p.reachable && p.kind === "iPhone") || phones.find((p) => p.kind === "iPhone") || null;
  const check = phone ? saved.checks?.[phone.udid] || null : null;
  const steps = iphoneSteps({ platform, xcode, teams, team, teamChoice: choice.ambiguous || null, phones, phone, check });
  return { phones, teams, team, phone, check, steps, ready: steps.every((s) => s.ok), ...(error ? { listError: error } : {}), ...(choice.error ? { teamError: choice.error } : {}) };
}

/** The next thing to do, as one sentence — what the agent says when someone asks for help. */
export function nextIphoneStep(steps) {
  const next = (steps || []).find((s) => !s.ok);
  return next ? { id: next.id, who: next.who, text: next.text, fix: next.fix } : null;
}

// ---- Moving files and apps ------------------------------------------------------------------

function containerArgs(phone, team) {
  return ["--device", phone.id, "--domain-type", "appDataContainer", "--domain-identifier", runnerBundleId(team)];
}

/** Copy a host file into the runner's tmp/ under its own name (see ocqaChannelPath). */
export async function copyToPhone(phone, team, localPath, { run = runTool } = {}) {
  const r = await run("xcrun", ["devicectl", "device", "copy", "to", ...containerArgs(phone, team), "--source", localPath, "--destination", `tmp/${path.basename(localPath)}`], { timeoutMs: 30_000 });
  return r.code === 0 ? { ok: true } : { error: (r.stderr || r.stdout).trim().split("\n").pop() || "copy failed" };
}

export async function copyFromPhone(phone, team, name, localPath, { run = runTool } = {}) {
  const r = await run("xcrun", ["devicectl", "device", "copy", "from", ...containerArgs(phone, team), "--source", `tmp/${name}`, "--destination", localPath], { timeoutMs: 30_000 });
  return r.code === 0 && fs.existsSync(localPath) ? { ok: true } : { error: (r.stderr || r.stdout).trim().split("\n").pop() || "copy failed" };
}

export function parsePhoneApps(json, { team = "" } = {}) {
  const prefix = team ? harnessBundlePrefix(team) : "";
  return (json?.result?.apps || [])
    .filter((a) => a.removable && !a.hidden && !a.appClip && !String(a.bundleIdentifier).endsWith(".xctrunner")
      && !(prefix && String(a.bundleIdentifier).startsWith(prefix)) && !String(a.bundleIdentifier).startsWith("io.github.aarwitz.tapp.harness"))
    .map((a) => ({ bundleId: a.bundleIdentifier, name: a.name || a.bundleIdentifier, fromDeveloper: !!a.builtByDeveloper }));
}

export async function phoneApps(phone, { team = "", run = runTool } = {}) {
  const r = await devicectlJson(["device", "info", "apps", "--device", phone.id, "--include-all-apps"], { run, timeoutMs: 90_000 });
  if (r.error) return { error: `Could not list the apps on ${phone.name}: ${r.error}` };
  return { apps: parsePhoneApps(r.json, { team }) };
}

export async function phoneHasApp(phone, bundleId, { run = runTool } = {}) {
  const r = await devicectlJson(["device", "info", "apps", "--device", phone.id, "--include-all-apps", "--bundle-id", bundleId], { run, timeoutMs: 90_000 });
  if (r.error) return { error: r.error };
  return { installed: (r.json?.result?.apps || []).some((a) => a.bundleIdentifier === bundleId) };
}

export async function installOnPhone(phone, appPath, { run = runTool } = {}) {
  const r = await run("xcrun", ["devicectl", "device", "install", "app", "--device", phone.id, appPath], { timeoutMs: 5 * 60 * 1000 });
  if (r.code !== 0) return { error: `Install on ${phone.name} failed: ${(r.stderr || r.stdout).trim().split("\n").filter((l) => !/provisioning paramter|manage create/.test(l)).pop() || "devicectl failed"}` };
  return { ok: true };
}

/**
 * Crash reports the phone wrote at or after `since` (ms), copied into `dest` so the simulator's
 * crash attribution reads them unchanged. Only `.ips` files: the rest are analytics.
 */
export async function pullPhoneCrashReports(phone, { since, dest, run = runTool } = {}) {
  const r = await devicectlJson(["device", "info", "files", "--device", phone.id, "--domain-type", "systemCrashLogs"], { run, timeoutMs: 90_000 });
  if (r.error) return { error: r.error, pulled: [] };
  const wanted = (r.json?.result?.files || []).filter((f) => !f.resources?.isDirectory && /\.ips$/.test(f.name) && !f.name.startsWith("ExcUserFault_")
    && (!Number.isFinite(since) || Date.parse(f.metadata?.lastModDate || 0) >= since));
  fs.mkdirSync(dest, { recursive: true });
  const pulled = [];
  for (const f of wanted.slice(0, 20)) {
    const out = path.join(dest, path.basename(f.relativePath));
    const c = await run("xcrun", ["devicectl", "device", "copy", "from", "--device", phone.id, "--domain-type", "systemCrashLogs", "--source", f.relativePath, "--destination", out], { timeoutMs: 60_000 });
    if (c.code === 0 && fs.existsSync(out)) pulled.push(out);
  }
  return { pulled };
}
