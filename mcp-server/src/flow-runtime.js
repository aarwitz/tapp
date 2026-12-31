// Platform-neutral pieces of Tapp's committed Flow runtime. Drivers own how an
// action reaches a real surface; normalization, variable substitution, marker
// output, and fail-fast semantics stay identical on every platform.
import { isMacosAppBundle } from "./macos-driver.js";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compileFlowTasksFromRepository } from "./task-runtime.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(__dirname, "../..");

export function normalizeFlowStep(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { action: "noop", target: "", value: "", params: {} };
  if (typeof raw.action === "string") {
    return {
      action: raw.action.toLowerCase(),
      target: String(raw.target ?? raw.field ?? ""),
      value: String(raw.value ?? ""),
      params: raw,
      ...(raw.__tappTask?.name ? { task: raw.__tappTask.name } : {}),
    };
  }
  const entry = Object.entries(raw)[0];
  if (!entry) return { action: "noop", target: "", value: "", params: {} };
  const [key, body] = entry;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    return {
      action: key.toLowerCase(),
      target: String(body.target ?? body.field ?? body.of ?? ""),
      value: String(body.value ?? body.contains ?? ""),
      params: body,
      ...(raw.__tappTask?.name ? { task: raw.__tappTask.name } : {}),
    };
  }
  return { action: key.toLowerCase(), target: body === true ? "" : String(body ?? ""), value: body === true ? "" : String(body ?? ""), params: {}, ...(raw.__tappTask?.name ? { task: raw.__tappTask.name } : {}) };
}

// The committed Flow step vocabulary. Every driver (XCUITest, Android, browser) implements exactly
// this table; `tapp flow steps` prints it and `tapp flow validate` rejects anything outside it, so
// a Flow that validates can actually replay (feedback #2: coordinate taps and `click:` used to
// validate and then fail at runtime).
export const FLOW_ACTIONS = Object.freeze([
  { action: "tap", target: "a visible label / accessibility id", passes: "the control was found and tapped; coordinates are not accepted — use the session's tap-by-point to learn the label. On web every acting step waits for its target (up to the step timeout; 2 s for an optional step), so a slow page needs no wait_for first" },
  { action: "type", target: "{field, value}", passes: "the field was found and now holds the value ($TEST_EMAIL/$TEST_PASSWORD substitute)" },
  { action: "select", target: "{field, value} — value is the option's visible text (or its value)", passes: "that option is now chosen in the dropdown; web only (`type` into a dropdown does the same)" },
  { action: "login", target: "{email, password} (defaults to $TEST_EMAIL/$TEST_PASSWORD)", passes: "credentials were entered and submitted and the login form went away" },
  { action: "swipe", target: "up | down | left | right (web: + {within} to scroll a drawer or modal)", passes: "the gesture was performed, and on web the thing actually moved" },
  { action: "press", target: "a key (`press: ArrowRight`), or {key, target} to focus a control first (+ {times}); not `on:`, which YAML reads as true", passes: "the key was pressed; web only — this is what drives a slider or a shortcut" },
  { action: "drag", target: "{from, by: [dx, dy]} or {from, to}", passes: "the control was dragged in steps, so listeners watching movement fire; web only — typing into a range input sets its value without the handle moving. This says the gesture was made, not that the page reacted: assert after it" },
  { action: "screenshot", target: "a name for the picture", passes: "a viewport-sized picture was saved beside the run's evidence; web only" },
  { action: "back", target: "(none)", passes: "the platform back navigation was performed" },
  { action: "open_url", target: "a URL or deep link (myapp://claim?t=$TOKEN; $NAME substitutes like any other step)", passes: "the link was opened and the app under test came to the front (iOS/Android); on web, the page navigated there. Not supported on macOS" },
  { action: "upload", target: "{field, file} — file is a local path, resolved relative to the Flow file", passes: "the file was chosen for that <input type=file>, including one hidden behind a styled label, and the page's change handler ran; web only" },
  { action: "wait", target: "milliseconds (fixed pause; prefer wait_for)", passes: "always" },
  { action: "wait_for", target: "label / text (+ per-step timeoutMs/timeout; flow-level timeoutMs sets the default)", passes: "the element appeared before the timeout" },
  { action: "assert_screen", target: "the detected SCREEN TITLE (navigation bar / heading), not arbitrary text", passes: "the current screen's title equals the target" },
  { action: "assert_exists", target: "label / text", passes: "an element with that text or id is present" },
  { action: "assert_absent", target: "label / text", passes: "no element with that text or id is present" },
  { action: "assert_text", target: "{of, contains}", passes: "the element's text contains the substring (a text box: what it currently holds)" },
  { action: "remember", target: "{as: NAME, of?: label/text, pattern?: regex} — no `of` reads the whole page", passes: "the text (or the pattern's first group) was read and later steps can use $NAME; web only" },
  { action: "assert_number", target: "{of?: label/text, pattern?: regex, equals: arithmetic over numbers and $NAMEs, e.g. \"$SUBTOTAL * 0.9\"}", passes: "the number read there equals the expression to the cent; web only — this is how a journey guards a total, a discount or a count" },
  { action: "assert_ai", target: "a natural-language expectation", passes: "the vision judge agrees (needs ANTHROPIC_API_KEY; advisory)" },
]);
const FLOW_ACTION_NAMES = new Set(FLOW_ACTIONS.map((a) => a.action));
const ALIASES = { choose: "select", dropdown: "select", click: "tap", press: "tap", fill: "type", input: "type", sleep: "wait", wait_for_text: "wait_for", assert_visible: "assert_exists", expect: "assert_exists" };

// Static checks a Flow must pass before any runtime is launched. Returns human-readable errors;
// an empty array means every step is in the vocabulary and shaped so a driver can execute it.
/**
 * A step marked `optional: true` passes whether or not its target is there.
 *
 * Some screens only appear sometimes. The iOS "Save Password?" sheet shows up after a sign-in on
 * some runs and not others, with the same account and the same flow, so a flow that taps it
 * fails on the runs without it and a flow that ignores it fails on the runs with it. There was
 * no way to write one that passed both times, which means the journey could not be kept and
 * re-checked at all (TM-497, public issue 33).
 *
 * An optional step that fails is reported as skipped, with the reason, rather than passing
 * silently — a run should still say what it did not find.
 */
export function isOptionalStep(step) {
  return Boolean(step?.params?.optional === true || step?.params?.optional === "true");
}

/** What `alerts:` may say. Anything else is a typo that would silently do nothing (TM-497). */
export const ALERT_MODES = Object.freeze(["allow", "dismiss"]);

export function validateFlowSteps(flow, platform = inferFlowPlatform(flow)) {
  const errors = [];
  const alerts = String(flow?.alerts ?? "").trim();
  if (alerts && !ALERT_MODES.includes(alerts.toLowerCase())) {
    errors.push(`alerts: '${alerts}' is not a setting — use ${ALERT_MODES.map((m) => `alerts: ${m}`).join(" or ")}`);
  }
  if (alerts && platform !== "ios") {
    errors.push(`alerts: applies to iOS flows, where a system alert belongs to the operating system rather than the app (this flow is ${platform})`);
  }
  const steps = Array.isArray(flow?.steps) ? flow.steps : [];
  steps.forEach((raw, i) => {
    const step = normalizeFlowStep(raw);
    const n = i + 1;
    if (step.action === "noop") { errors.push(`step ${n}: empty step`); return; }
    if (!FLOW_ACTION_NAMES.has(step.action)) {
      const alias = ALIASES[step.action];
      errors.push(`step ${n}: unknown action '${step.action}'${alias ? ` — did you mean '${alias}'? (web flows use tap:, not click:)` : ""}; run \`tapp flow steps\` for the vocabulary`);
      return;
    }
    if (step.action === "tap" && /^\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/.test(step.target)) {
      errors.push(`step ${n}: tap target '${step.target.trim()}' is a coordinate; Flow taps are label-only on ${platform} (use tapp_session_act tap {x,y} to learn the label, then record it)`);
    }
    if (["tap", "wait_for", "assert_screen", "assert_exists", "assert_absent", "open_url"].includes(step.action) && !step.target.trim()) {
      errors.push(`step ${n}: ${step.action} needs a target`);
    }
    if (step.action === "type" && (!step.target.trim() || !("value" in (step.params || {})))) {
      errors.push(`step ${n}: type needs {field, value}`);
    }
    if (step.action === "select" && (!step.target.trim() || !("value" in (step.params || {})))) {
      errors.push(`step ${n}: select needs {field, value}`);
    }
    // Only when the flow says it is native: a web flow may leave its url to the gate, and then
    // inferFlowPlatform guesses ios.
    if (step.action === "select" && platform !== "web" && (flow?.platform || flow?.app)) {
      errors.push(`step ${n}: select is web only (this flow is ${platform})`);
    }
    if (step.action === "upload" && (!step.target.trim() || !String(step.params.file ?? "").trim())) {
      errors.push(`step ${n}: upload needs {field, file}`);
    }
    if (step.action === "assert_text" && (!step.target.trim() || !step.value)) {
      errors.push(`step ${n}: assert_text needs {of, contains}`);
    }
    if (step.action === "remember" && !/^[A-Z_][A-Z0-9_]*$/i.test(String(step.params?.as ?? ""))) {
      errors.push(`step ${n}: remember needs {as: NAME} (letters, digits, _)`);
    }
    if (step.action === "assert_number" && !String(step.params?.equals ?? "").trim()) {
      errors.push(`step ${n}: assert_number needs {equals: <number or expression>}`);
    }
    if (["remember", "assert_number"].includes(step.action) && platform !== "web" && (flow?.platform || flow?.app)) {
      errors.push(`step ${n}: ${step.action} is web only (this flow is ${platform})`);
    }
    if (step.action === "swipe" && step.target && !["up", "down", "left", "right"].includes(step.target.trim().toLowerCase())) {
      errors.push(`step ${n}: swipe direction must be up|down|left|right`);
    }
  });
  return errors;
}

/**
 * The variables a Flow's `$NAME` placeholders resolve against, weakest source first:
 * built-in credentials, the Flow's own `vars:` defaults, `tapp run --var NAME=VALUE`, and
 * finally whatever the caller passes explicitly.
 *
 * `--var` arrives as TAPP_FLOW_VARS. It used to be read by the web runner alone, so the same
 * Flow substituted on web and silently did not on iOS, Android or macOS — the flag was accepted,
 * nothing was printed, and the step ran with an unresolved placeholder (field issue #35).
 */
export function flowVariables(flow, overrides = {}) {
  let fromCommandLine = {};
  try { fromCommandLine = process.env.TAPP_FLOW_VARS ? JSON.parse(process.env.TAPP_FLOW_VARS) : {}; }
  catch { fromCommandLine = {}; }
  return {
    TEST_EMAIL: process.env.OCQA_TEST_EMAIL || "test@example.com",
    TEST_PASSWORD: process.env.OCQA_TEST_PASSWORD || "TestPass123!",
    ...(flow?.vars || {}),
    ...fromCommandLine,
    ...overrides,
  };
}

// Flows created before cross-platform support did not carry `platform`; those
// repository-native files drove XCUITest and remain iOS-only. Treating an
// absent platform as "all" can execute an iOS recording against an unrelated
// web/Android target in a monorepo. Browser URLs are the only safe legacy
// exception because they identify their runtime unambiguously.
export function inferFlowPlatform(flow = {}) {
  const explicit = String(flow.platform || "").trim().toLowerCase();
  if (explicit) return explicit;
  const target = String(flow.url || flow.app || "").trim();
  if (/^https?:\/\//i.test(target)) return "web";
  // A Mac bundle is as unambiguous as a URL: a simulator build has no Contents/MacOS.
  return isMacosAppBundle(target) ? "macos" : "ios";
}

export function substituteFlowValue(value, vars) {
  let out = String(value ?? "");
  // Task outputs can intentionally point at another variable (for example an
  // authenticated email output sourced from $TEST_EMAIL). Resolve a small,
  // bounded chain while preserving unknown placeholders.
  for (let pass = 0; pass < 5; pass += 1) {
    const before = out;
    for (const [key, replacement] of Object.entries(vars || {})) {
      out = out.replaceAll(`$${key}`, String(replacement));
    }
    if (out === before) break;
  }
  return out;
}

export function loadFlowFile(flowPath, options = {}) {
  const helper = path.join(packageRoot, "scripts", "flow_lib.py");
  const parsed = spawnSync("python3", [helper, "to-json", flowPath], { encoding: "utf8" });
  if (parsed.status !== 0) {
    throw new Error((parsed.stderr || parsed.stdout || "Could not parse Flow").trim());
  }
  const compiled = compileFlowTasksFromRepository({ flow: JSON.parse(parsed.stdout), sourcePath: flowPath, ...options });
  // TM-1077: an `upload:` step's file path is relative to the Flow file, not the
  // process's cwd — carried on the flow object itself so every runner (web today;
  // the vocabulary is shared) can resolve it without its own sourcePath parameter.
  return { ...compiled, sourcePath: flowPath };
}

export class FlowLog {
  constructor({ logPath, flow, now = () => Date.now() }) {
    this.logPath = logPath;
    this.flow = flow;
    this.lines = [];
    this.failed = 0;
    this.executed = 0;
    // When each step happened, so a recording of the run can be cut by step name instead of by
    // eye. A step is reported once it has finished, so its start is the moment the previous one
    // ended — which is what you want for cutting: the segment carries the step's own settling
    // and waiting, not just the instant it acted (TM-497).
    this.now = now;
    this.startedAtMs = now();
    this.cursorMs = this.startedAtMs;
    this.contract = flow.releaseContract?.name || "";
    this.criticality = flow.releaseContract?.criticality || "";
    this.kind = this.contract ? "release-contract" : flow.kind || "flow";
    this.emit(`OCQA_FLOW_RESULT:started total=${flow.steps.length} name=${flow.name || "flow"} kind=${this.kind}${this.contract ? ` contract=${this.contract}` : ""}`);
    // When the steps actually began, on the wall clock (TM-497). Step times are relative to this,
    // and a recorder started by the CLI knows nothing else about it: on iOS the CLI's own "now" is
    // most of a minute earlier, because building and launching the harness happens in between.
    this.emit(`OCQA_FLOW_CLOCK:${JSON.stringify({ startedAtEpochMs: Date.now() })}`);
  }

  emit(line) {
    this.lines.push(line);
    if (this.logPath) {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
      fs.appendFileSync(this.logPath, line + "\n");
    }
  }

  step({ index, action, target, status, detail = "", actor = "", task = "" }) {
    this.executed += 1;
    if (status === "fail") this.failed += 1;
    // TM-1487: a step a bot check stopped is neither a pass nor a fault in the app.
    if (status === "blocked") this.blocked = true;
    const startMs = this.cursorMs - this.startedAtMs;
    const endMs = this.now() - this.startedAtMs;
    this.cursorMs = this.startedAtMs + endMs;
    this.emit(`OCQA_FLOW_STEP:${JSON.stringify({ index, action, target, assert: action.startsWith("assert_"), status, detail, startMs, endMs, ...(actor ? { actor } : {}), ...(task ? { task } : {}), ...(this.contract ? { contract: this.contract } : {}) })}`);
    if (status === "fail") {
      this.emit(`OCQA_ISSUE:${JSON.stringify({
        type: "flow_assertion_failed",
        severity: "high",
        title: `Step ${index} (${action}) failed: ${detail}`,
        screen: actor ? `Scenario actor: ${actor}` : "Flow",
        ...(actor ? { actor } : {}),
        step: index,
      })}`);
    }
  }

  finish(extra = {}) {
    const passed = this.failed === 0 && this.executed > 0 && !this.blocked;
    extra = { startedAt: new Date(this.startedAtMs).toISOString(), durationMs: this.now() - this.startedAtMs, ...extra };
    // Keep `passed` first for marker consumers that stream-match the payload. `extra` carries
    // run context worth diagnosing from the log alone (e.g. the URL the flow actually opened —
    // field issue #15 was six flows silently replayed against the wrong page).
    this.emit(`OCQA_FLOW_RESULT:${JSON.stringify({ passed, name: this.flow.name || "flow", kind: this.kind, ...(this.contract ? { contract: this.contract, criticality: this.criticality } : {}), total: this.flow.steps.length, executed: this.executed, failed: this.failed, ...extra })}`);
    return { passed, name: this.flow.name || "flow", kind: this.kind, ...(this.contract ? { contract: this.contract, criticality: this.criticality } : {}), total: this.flow.steps.length, executed: this.executed, failed: this.failed, ...extra, logPath: this.logPath, lines: this.lines };
  }
}
