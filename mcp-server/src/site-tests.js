// A test the owner said yes to: proving it, running it, and saying what went wrong when it breaks.
//
// The one thing a test must never do is cry wolf. So it is switched on only after it has passed
// here several times; a failure is looked at again, with a pause, before anyone is told; a run that
// could not happen (no browser, no network, a bot check) is not a failure of the site; and what
// the owner is shown is the moment itself, beside the same moment when it last worked.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeFlowStep } from "./flow-runtime.js";
import { slugify } from "./journeys.js";

export const PROOF_RUNS = 3;
const RETRY_AFTER_MS = [20_000, 90_000];

const quoted = (value) => `“${String(value || "").replace(/\s+/g, " ").trim().slice(0, 90)}”`;

/** One step, the way a person would say it. */
export function stepInWords(raw) {
  const step = normalizeFlowStep(raw);
  switch (step.action) {
    case "tap": return `Press ${quoted(step.target)}`;
    case "type": return `Type ${quoted(step.value)} in ${quoted(step.target)}`;
    case "select": return `Choose ${quoted(step.value)} in ${quoted(step.target)}`;
    case "press": return `Press the ${step.params.key || step.target} key`;
    case "login": return "Sign in with the test account";
    case "open_url": { try { const to = new URL(step.target); return `Open ${to.pathname === "/" ? "the home page" : to.pathname}`; } catch { return `Open ${step.target}`; } }
    case "wait_for": case "assert_exists": return `See ${quoted(step.target)}`;
    case "assert_screen": return `Be on ${quoted(step.target)}`;
    case "assert_absent": return `Not see ${quoted(step.target)}`;
    case "assert_text": return `See ${quoted(step.value)} in ${quoted(step.target)}`;
    default: return step.action.replaceAll("_", " ");
  }
}

/** The first step that did not pass, from the runner's own log. */
export function failedStep(result) {
  for (const line of result?.lines || []) {
    const match = String(typeof line === "string" ? line : line?.text || "").match(/^OCQA_FLOW_STEP:(\{.*\})$/);
    if (!match) continue;
    try { const step = JSON.parse(match[1]); if (!["pass", "skip"].includes(step.status)) return step; } catch { /* a torn line */ }
  }
  return null;
}

function whatWentWrong(step, flow) {
  if (!step) return "It did not finish.";
  const target = quoted(step.target);
  const missing = /could not find|no field|not found|never appeared/i.test(step.detail || "");
  switch (step.action) {
    case "tap": return missing ? `${target} was not there to press.` : `${target} could not be pressed.`;
    case "type": case "select": return missing ? `The ${target} box was not there.` : `${target} could not be filled in.`;
    case "wait_for": case "assert_exists": return `${target} was not on the page.`;
    case "assert_absent": return `${target} was showing.`;
    case "assert_screen": return `It did not end up on ${target}.`;
    case "assert_text": { const raw = normalizeFlowStep(flow?.steps?.[step.index - 1]); return `${target} no longer says ${quoted(raw.value)}.`; }
    case "login": return "Signing in did not work.";
    default: return String(step.detail || "It did not finish.").split(" — visible:")[0].slice(0, 200);
  }
}

export function testSlug(flow) {
  const host = (() => { try { return new URL(flow.url).host.replace(/^www\./, ""); } catch { return ""; } })();
  const full = `${host} ${flow.name}`;
  // Two sites can want a test with the same name, and long names must not run into each other.
  return `${slugify(full).slice(0, 50).replace(/-$/, "")}-${crypto.createHash("sha256").update(full).digest("hex").slice(0, 6)}`;
}

const PAGE_DID_NOT_OPEN = /net::ERR|page\.goto|ERR_NAME|ERR_CONNECTION|navigation/i;

/**
 * Run a test once and keep the evidence. Outcome is "passed", "failed", "unknown" when the run says
 * nothing about the site, or "needs-yes" when tapp itself stopped before sending something for real.
 */
export async function runTestOnce({ flow, dir, allowSend = false, variables = {}, storageStatePath = "", online = async () => true, runFlow = null }) {
  const run = runFlow || (await import("./web-flow.js")).runWebFlow;
  fs.mkdirSync(dir, { recursive: true });
  const total = (flow.steps || []).length;
  try {
    const result = await run({ flow, variables, storageStatePath, guard: !allowSend, moments: true, logPath: path.join(dir, "flow.log"), screenshotDir: dir, recordVideoDir: dir });
    if (result.blocked) return { outcome: "unknown", result, note: result.blocked.message || "The site asked whether it was talking to a robot." };
    if (result.passed) return { outcome: "passed", result };
    const step = failedStep(result);
    const held = String(step?.detail || "").match(/^stopped before ‘(.*?)’: it would send/);
    if (held) return { outcome: "needs-yes", result, note: `It stops before ${quoted(held[1])}, which would send something for real. It needs your yes to do that.` };
    const moment = fs.existsSync(path.join(dir, "failed-moment.jpg")) ? "failed-moment.jpg" : "";
    return { outcome: "failed", result, failure: { step: step?.index || 0, doing: step ? stepInWords(flow.steps[step.index - 1]) : "", text: whatWentWrong(step, flow), detail: String(step?.detail || "").slice(0, 500), moment } };
  } catch (error) {
    const message = String(error?.message || error);
    const result = { passed: false, executed: 0, total, failed: 1, lines: [] };
    if (!PAGE_DID_NOT_OPEN.test(message)) return { outcome: "unknown", result, note: "tapp could not run this just now." };
    if (!await online().catch(() => false)) return { outcome: "unknown", result, note: "tapp was offline." };
    return { outcome: "failed", result, failure: { step: 0, doing: "Open the page", text: "The page did not open.", detail: message.split("\n")[0].slice(0, 300), moment: "" } };
  }
}

/** A failure counts only when it keeps happening. `newDir` gives each attempt its own evidence. */
export async function runTestCarefully({ newDir, dropDir = () => {}, retryAfterMs = RETRY_AFTER_MS, onRetry = () => {}, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), ...options }) {
  let evidence = newDir();
  let run = await runTestOnce({ ...options, dir: evidence.dir });
  let attempts = 1;
  // A test that really sends something is not repeated to make sure: that would send it again.
  for (const wait of options.allowSend ? [] : retryAfterMs) {
    if (["passed", "needs-yes"].includes(run.outcome)) break;
    onRetry(run, wait);
    await sleep(wait);
    const again = newDir();
    const next = await runTestOnce({ ...options, dir: again.dir });
    attempts += 1;
    dropDir(evidence);
    evidence = again;
    run = next;
  }
  return { ...run, attempts, evidence };
}

/** The same moment when it last worked, copied beside the failure so the two can be compared. */
export function keepWorkingMoment({ failure, flow, goodDir, dir }) {
  if (!failure?.step || !goodDir) return "";
  const action = normalizeFlowStep(flow.steps?.[failure.step - 1]).action;
  // For something to press, what matters is the screen just before; for something to see, the screen it was seen on.
  const index = ["tap", "type", "select", "login", "press"].includes(action) ? failure.step - 1 : failure.step;
  const source = path.join(goodDir, `moment-${index}.jpg`);
  if (!fs.existsSync(source)) return "";
  fs.copyFileSync(source, path.join(dir, "when-it-worked.jpg"));
  return "when-it-worked.jpg";
}
