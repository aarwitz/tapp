#!/usr/bin/env node
// Called by quick-capture.sh after an iOS run whose markers contain a crash: decide from the real
// crash reports whether the app under test crashed or a simulator system process took it down,
// write crash-attribution.json into the capture, and print one line for the terminal.
//
//   node scripts/attribute-ios-crash.js <capture-dir> <bundle-id> <simulator-udid> <run-start-epoch-seconds>
import path from "path";
import { fileURLToPath } from "url";
import { attributeRunCrash, writeAttribution } from "../mcp-server/src/ios-crash-attribution.js";

const [captureDir, bundleId, simulatorUdid, startSeconds] = process.argv.slice(2);
if (!captureDir || !bundleId) {
  console.error(`usage: ${path.basename(fileURLToPath(import.meta.url))} <capture-dir> <bundle-id> [simulator-udid] [run-start-epoch-seconds]`);
  process.exit(2);
}
// Reports can be written a few seconds after the process dies; look back a little before the run
// started so a crash at launch is not missed, and never miss one written after we checked.
const since = Number(startSeconds) > 0 ? Number(startSeconds) * 1000 - 15_000 : Date.now() - 3_600_000;
// A real iPhone keeps its crash reports on the phone: copy this run's off first, then read them
// exactly as the Mac's own (TAPP_PHONE, from ios-device.js).
let dir;
if (process.env.TAPP_PHONE === "1" && process.env.TAPP_PHONE_ID) {
  const { pullPhoneCrashReports } = await import("../mcp-server/src/ios-device.js");
  dir = path.join(path.resolve(captureDir), "phone-crash-reports");
  const pulled = await pullPhoneCrashReports({ id: process.env.TAPP_PHONE_ID, name: process.env.TAPP_PHONE_NAME || "iPhone" }, { since, dest: dir });
  if (pulled.error) console.log(`Crash attribution: could not read the iPhone's crash reports (${pulled.error})`);
}
const attribution = attributeRunCrash({ since, bundleId, simulatorUdid: process.env.TAPP_PHONE === "1" ? undefined : (simulatorUdid || undefined), dir });
writeAttribution(path.resolve(captureDir), attribution);
const r = attribution.reports;
const line = attribution.verdict === "app"
  ? `Crash attribution: ${bundleId} crashed (${r.app[0].exceptionType || "see report"}) — ${r.app[0].path}`
  : attribution.verdict === "simulator-system"
    ? `Crash attribution: simulator system process ${r.simulatorSystem[0].procName} crashed (${r.simulatorSystem[0].exceptionType || "see report"}) and took the app with it — NOT attributed to ${bundleId}; ${r.simulatorSystem[0].path}`
    : attribution.verdict === "test-runner"
      ? `Crash attribution: the XCUITest runner died (instrumentation failure, not ${bundleId})`
      : `Crash attribution: no crash report found for this run window; the harness observation stands unverified`;
console.log(line);
