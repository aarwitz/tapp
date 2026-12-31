// Deterministic committed Flow replay for browser apps. Playwright is only the
// driver; Tapp owns the shared Flow semantics and OCQA evidence protocol.
import fs from "node:fs";
import path from "node:path";
import { FlowLog, flowVariables, normalizeFlowStep, substituteFlowValue, isOptionalStep } from "./flow-runtime.js";
import { loadPlaywright, webContextOptions } from "./web-explorer.js";
import { dismissBlockingOverlay } from "./web-popups.js";
import { findSignInSubmit } from "./sign-in.js";
import { botProtectionOn } from "./bot-protection.js";
import { keyWouldCommit, wouldCommit } from "./live-guard.js";

const DEFAULT_TIMEOUT = 6000;

// What WAS visible when a wait missed — points a failure report at the fix (renamed label,
// error state, wrong page) without a separate `tapp tree` run (field issue #20).
async function visibleLabelsHint(page, limit = 8) {
  const collect = async (scope) => {
    try { return String(await scope.locator("body").innerText({ timeout: 1000 })); } catch { return ""; }
  };
  try {
    // Include same-origin frames: the text a reader can see may live inside an embedded modal.
    const texts = [await collect(page), ...(await Promise.all(sameOriginFrames(page).map(collect)))];
    const labels = [...new Set(texts.join("\n").split(/\n+/).map((l) => l.trim()).filter((l) => l.length >= 2 && l.length <= 60))].slice(0, limit);
    return labels.length ? ` — visible: ${labels.join(" · ")}` : "";
  } catch { return ""; }
}

// Sites often ship the same control twice (a desktop and a mobile copy) with the hidden one
// first in the document; taking only the first match called a visible "Accept all" missing
// (real-web probe, 2026-12-20). Look at the first few matches for one that is visible.
const MATCHES_TO_TRY = 5;
async function firstVisible(candidates) {
  for (const locator of candidates) {
    try {
      if (typeof locator.nth !== "function") {
        const first = locator.first();
        if ((await first.count()) > 0 && (await first.isVisible())) return first;
        continue;
      }
      const n = Math.min(await locator.count(), MATCHES_TO_TRY);
      for (let i = 0; i < n; i += 1) {
        const el = locator.nth(i);
        if (await el.isVisible()) return el;
      }
    } catch { /* try the next semantic locator */ }
  }
  return null;
}

// Click the way a person would when the plain click is refused. Real sites put a decorative
// image over the edge of a link, keep a submenu item under its menu bar until the menu is
// hovered, or animate a control into place; Playwright's click then waits out its timeout.
// A person clicks an uncovered part of the control, or opens the menu first.
// WP Rocket, Perfmatters, LiteSpeed and similar plugins hold every script until the visitor's
// first mouse move, scroll or key. A person moves the mouse long before clicking, so the page is
// awake by then; an automated click arrives cold, wakes the scripts, and the click itself is
// often lost (a WP Rocket site navigated on 2 of 6 plain clicks — real-web probe, 2026-12-20).
const DELAYED_SCRIPTS = "script[type=rocketlazyloadscript],script[type=pmdelayedscript],script[type='litespeed/javascript'],script[data-no-optimize][type=lazyload],script[type='text/lazyload']";
export async function wakeDelayedScripts(page, { waitMs = 4000 } = {}) {
  const frame = typeof page.mainFrame === "function" ? page.mainFrame() : page;
  if (typeof frame?.evaluate !== "function") return false; // not a Playwright page (tests, fakes)
  const pending = await frame.evaluate((sel) => document.querySelectorAll(sel).length, DELAYED_SCRIPTS).catch(() => 0);
  if (!pending) return false;
  await page.mouse?.move(5, 5).catch?.(() => {});
  await page.mouse?.move(40, 40).catch?.(() => {});
  await page.mouse?.wheel(0, 1).catch?.(() => {});
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await page.waitForTimeout(200);
    const left = await frame.evaluate((sel) => document.querySelectorAll(sel).length, DELAYED_SCRIPTS).catch(() => 0);
    if (!left) break;
  }
  await page.waitForLoadState?.("load", { timeout: 2000 }).catch(() => {});
  return true;
}

export async function humanClick(page, locator, { timeout = 10_000 } = {}) {
  await wakeDelayedScripts(page);
  const first = Math.min(timeout, 4000);
  try { await locator.click({ timeout: first }); return; }
  catch (error) {
    const message = String(error?.message || error);
    if (!/intercepts pointer events|not stable|Timeout/i.test(message)) throw error;
    // A disabled control stays unclickable: a dead button must fail, not be pressed by force.
    if (/not enabled/i.test(message) || !(await locator.isEnabled().catch(() => true))) throw error;
    // 1. A sticky header or footer over the control: Playwright scrolls it just into view, which is
    //    under a fixed bar (WordPress.com's marketing bar, a sticky nav). A person scrolls it to
    //    the middle of the screen first.
    if (/intercepts pointer events/i.test(message)) {
      await locator.evaluate((el) => el.scrollIntoView({ block: "center", inline: "center" })).catch(() => {});
      await page.waitForTimeout(300);
      try { await locator.click({ timeout: 2000 }); return; } catch { /* keep trying */ }
    }
    // 2. An uncovered point inside the control.
    const box = await locator.boundingBox().catch(() => null);
    const spot = await locator.evaluate((el) => {
      const r = el.getBoundingClientRect();
      for (const fy of [0.5, 0.25, 0.75, 0.1, 0.9]) for (const fx of [0.5, 0.25, 0.75, 0.1, 0.9]) {
        const hit = document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy);
        if (hit && (hit === el || el.contains(hit))) return { fx, fy };
      }
      return null;
    }).catch(() => null);
    if (box && spot) { await page.mouse.click(box.x + box.width * spot.fx, box.y + box.height * spot.fy); return; }
    // 3. A submenu item: hover the menu item that owns it, then click.
    const owner = await locator.evaluateHandle((el) => el.closest("ul,[role=menu]")?.closest("li,[role=menuitem]") || null).catch(() => null);
    const ownerEl = owner?.asElement?.();
    if (ownerEl) {
      await ownerEl.hover({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(400);
      try { await locator.click({ timeout: 3000 }); return; } catch { /* fall through */ }
    }
    // 4. A blocking overlay in front of everything.
    if (await dismissBlockingOverlay(page, { orHide: true }).catch(() => null)) { await locator.click({ timeout: 3000 }); return; }
    throw error;
  }
}

// A field a person can type into or choose in. A typing step whose target names both a link and
// a field (a header "Search" icon link and the shop's "Search paper goods" box) took the link and
// failed with "Element is not an <input>" — 2026-12-19 benchmark. Typing prefers a real field.
export const EDITABLE_SELECTOR = "input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]),textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=searchbox],[role=combobox]";

async function firstVisibleEditable(candidates) {
  for (const locator of candidates) {
    try {
      const all = locator;
      const n = Math.min(await all.count(), 5);
      for (let i = 0; i < n; i += 1) {
        const el = all.nth(i);
        if (!(await el.isVisible())) continue;
        if (await el.evaluate((node, sel) => node.matches(sel), EDITABLE_SELECTOR)) return el;
      }
    } catch { /* try the next semantic locator */ }
  }
  return null;
}

function cssId(value) {
  return "#" + String(value).replace(/([^a-zA-Z0-9_-])/g, "\\$1");
}

// A frame whose content the page's own origin may script. An `about:blank`/`srcdoc` frame
// inherits its parent's origin. Cross-origin frames (third-party widgets) stay out of scope:
// a Flow should not assert on content the page itself cannot read.
function sameOriginFrames(page) {
  if (typeof page.frames !== "function") return []; // non-Playwright page (tests, fakes)
  let origin;
  try { origin = new URL(page.url()).origin; } catch { return []; }
  const main = typeof page.mainFrame === "function" ? page.mainFrame() : null;
  return page.frames().filter((frame) => {
    if (frame === main) return false;
    const url = frame.url() || "";
    if (!url || url === "about:blank" || url.startsWith("about:srcdoc")) return true;
    try { return new URL(url).origin === origin; } catch { return false; }
  });
}

function cssAttr(attribute, value) {
  return `[${attribute}="${String(value || "").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"]`;
}

function targetCandidates(scope, target) {
  const exact = { exact: true };
  const hasPlaceholder = typeof scope.getByPlaceholder === "function";
  return [
    scope.getByTestId(target),
    scope.locator(cssId(target)),
    scope.locator(cssAttr("name", target)),
    scope.locator(cssAttr("aria-label", target)),
    scope.getByLabel(target, exact),
    ...(hasPlaceholder ? [scope.getByPlaceholder(target, exact)] : []),
    scope.getByRole("button", { name: target, exact: true }),
    scope.getByRole("link", { name: target, exact: true }),
    scope.getByText(target, exact),
    scope.getByLabel(target),
    ...(hasPlaceholder ? [scope.getByPlaceholder(target)] : []),
    scope.getByText(target),
  ];
}

// TM-1077: a file input for `upload:`. Visibility-agnostic on purpose — a file
// picker is routinely a real <input type=file> hidden behind a styled label or
// button (opacity/position, never display:none, which browsers refuse to let
// choose a file at all), and Playwright's setInputFiles works on it either way.
// locateWebElement's firstVisible() would skip it, so this never calls it.
async function locateFileInput(page, target) {
  const candidates = [
    page.getByTestId(target),
    page.locator(cssId(target)),
    page.getByLabel(target, { exact: true }),
    page.getByLabel(target),
  ];
  for (const locator of candidates) {
    try {
      const first = locator.first();
      if ((await first.count()) === 0) continue;
      const tag = await first.evaluate((el) => el.tagName).catch(() => "");
      if (tag === "INPUT") {
        const type = (await first.getAttribute("type").catch(() => "")) || "";
        if (!type || type.toLowerCase() === "file") return first;
        continue;
      }
      // A styled label/button that wraps the real input rather than being it.
      const inner = first.locator("input[type=file]").first();
      if ((await inner.count()) > 0) return inner;
    } catch { /* try the next candidate */ }
  }
  // Last resort: the page's one file input, when the target names it (id, name,
  // aria-label, nearby text) in a way none of the semantic locators matched.
  const only = page.locator("input[type=file]");
  if ((await only.count().catch(() => 0)) === 1) return only.first();
  return null;
}

// TM-1299: what a reader sees in an element. A text box's innerText is always empty (its
// contents are its value, not child text), so `assert_text {of: email, contains: …}` failed on
// a box the screenshot plainly showed filled. Text boxes and text areas read their current
// value, a dropdown its chosen option; everything else (and a page without evaluate) keeps
// reading innerText.
export async function elementText(el) {
  try {
    const held = await el.evaluate((node) => {
      const tag = node.tagName;
      if (tag === "TEXTAREA") return node.value;
      if (tag === "INPUT") {
        const type = (node.getAttribute("type") || "text").toLowerCase();
        return ["checkbox", "radio", "file", "hidden"].includes(type) ? null : node.value;
      }
      if (tag === "SELECT") {
        const chosen = node.selectedOptions && node.selectedOptions[0];
        return chosen ? [chosen.textContent.trim(), node.value].filter(Boolean).join(" ") : node.value;
      }
      return null;
    });
    if (typeof held === "string") return held;
  } catch { /* not an element we can script (fakes, a detached frame): read its text */ }
  return String(await el.innerText());
}

// Choose a dropdown option the way a person reads it: by its visible text first, then its value,
// then a case-insensitive match on the text, so `select: {field: Project, value: website launch}`
// works without the author knowing the option's internal value.
async function chooseOption(el, wanted) {
  const want = String(wanted ?? "");
  for (const option of [{ label: want }, { value: want }]) {
    try { await el.selectOption(option, { timeout: 1000 }); return; } catch { /* try the next form */ }
  }
  const match = await el.evaluate((node, w) => {
    const lower = w.trim().toLowerCase();
    const opt = [...node.options].find((o) => o.textContent.trim().toLowerCase() === lower)
      || [...node.options].find((o) => o.textContent.trim().toLowerCase().includes(lower));
    return opt ? opt.value : null;
  }, want);
  if (match === null) {
    const choices = await el.evaluate((node) => [...node.options].map((o) => o.textContent.trim()).filter(Boolean).slice(0, 8));
    throw new Error(`no option ‘${want}’ — choices: ${choices.join(", ")}`);
  }
  await el.selectOption({ value: match });
}

// TM-1504: the sign-in forms real sites actually have. `login` used to find an email field and a
// password field in the top document at the moment the step began, and press the first sign-in
// button. A probe of nine ordinary patterns found it signed in on four. It now also handles:
//   - a form drawn late by a slow single-page app (it waits);
//   - a "Log in" button that opens the form in a modal (it presses it, once);
//   - a cookie wall or promo pop-up in front of the form (it presses the overlay's own way out,
//     never "Accept all" — dismissBlockingOverlay's rule — and retries a click it intercepted);
//   - email first, password on the next screen (it fills the email, continues, then waits);
//   - the form inside a same-origin iframe;
//   - fields named only by placeholder or autocomplete.
const EMAIL_FIELD = [
  "input[type=email]", "input[autocomplete=username]", "input[autocomplete=email]",
  "input[name*=mail i]", "input[name*=user i]", "input[name*=login i]", "input[id*=mail i]", "input[id*=user i]",
  "input[placeholder*=mail i]", "input[placeholder*=user i]", "input[placeholder*=phone i]",
];
const SIGN_IN_OPENER = /^\s*(sign ?in|log ?in|login|my account|account)\s*$/i;

async function signInFields(scope) {
  const email = await firstVisible([...EMAIL_FIELD.map((css) => scope.locator(css)), scope.getByLabel(/e-?mail|user ?name|username|login/i)]);
  const password = await firstVisible([scope.locator("input[type=password]"), scope.getByLabel(/password|passcode/i)]);
  return { email, password };
}

async function clickPastOverlay(page, locator) {
  try { await locator.click({ timeout: 3000 }); return; }
  catch (error) {
    if (!/intercept|timeout/i.test(String(error?.message || error))) throw error;
    if (!await dismissBlockingOverlay(page, { orHide: true })) throw error;
    await locator.click({ timeout: 3000 });
  }
}

export async function signInOnPage(page, emailValue, passwordValue, budget = DEFAULT_TIMEOUT) {
  const deadline = Date.now() + Math.max(budget, 0);
  let openerPressed = false;
  let emailSent = false;
  let overlaysCleared = 0;
  const scopes = () => [page, ...sameOriginFrames(page)];
  for (;;) {
    for (const scope of scopes()) {
      let fields;
      try { fields = await signInFields(scope); } catch { continue; }
      const { email, password } = fields;
      if (password && (email || emailSent)) {
        if (email && !emailSent) await email.fill(emailValue);
        await password.fill(passwordValue);
        const submit = await findSignInSubmit(scope);
        if (!submit) throw new Error("could not identify a sign-in control");
        await clickPastOverlay(page, submit.locator);
        await page.waitForTimeout(400);
        if (await password.isVisible().catch(() => false)) {
          // A slow server: give the form a moment to go away before calling it a failure.
          const gone = await pollFor(page, async () => !(await password.isVisible().catch(() => false)), 2500);
          if (!gone) throw new Error("submit left the app on the login screen");
        }
        return;
      }
      if (email && !password && !emailSent) {
        // Email first, password on the next screen.
        await email.fill(emailValue);
        const next = await findSignInSubmit(scope);
        if (next) { await clickPastOverlay(page, next.locator); emailSent = true; break; }
      }
    }
    if (overlaysCleared < 2) {
      if (await dismissBlockingOverlay(page).catch(() => null)) { overlaysCleared += 1; continue; }
    }
    if (!openerPressed && !emailSent) {
      const opener = await firstVisible([page.getByRole("button", { name: SIGN_IN_OPENER }), page.getByRole("link", { name: SIGN_IN_OPENER })]);
      if (opener) { openerPressed = true; await clickPastOverlay(page, opener).catch(() => {}); continue; }
    }
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(150);
  }
  throw new Error(`could not identify ${emailSent ? "the password field after entering the email" : "email and password fields"}${await visibleLabelsHint(page)}`);
}

// Third-party frames (a cookie panel, a booking widget): a person can press their controls, so a
// replayed journey can too, but only for acting steps and only after the page's own frames.
// Assertions never read them (see sameOriginFrames).
function crossOriginFrames(page) {
  if (typeof page.frames !== "function") return [];
  const same = new Set(sameOriginFrames(page));
  const main = typeof page.mainFrame === "function" ? page.mainFrame() : null;
  return page.frames().filter((frame) => frame !== main && !same.has(frame));
}

export async function locateWebElement(page, target, { act = false, field = false } = {}) {
  if (field) {
    for (const scope of [page, ...sameOriginFrames(page), ...(act ? crossOriginFrames(page) : [])]) {
      try {
        const editable = await firstVisibleEditable(targetCandidates(scope, target));
        if (editable) return editable;
      } catch { /* detached */ }
    }
  }
  const top = await firstVisible(targetCandidates(page, target));
  if (top) return top;
  // A modal rendered into a same-origin <iframe> is visibly on screen but invisible to a
  // top-document-only search, so `wait_for` timed out on text the screenshot plainly showed
  // (field issue #14). Top document first, then each same-origin frame in document order.
  for (const frame of sameOriginFrames(page)) {
    try {
      const inFrame = await firstVisible(targetCandidates(frame, target));
      if (inFrame) return inFrame;
    } catch { /* a frame can detach mid-search — keep looking */ }
  }
  if (act) {
    for (const frame of crossOriginFrames(page)) {
      try {
        const inFrame = await firstVisible(targetCandidates(frame, target));
        if (inFrame) return inFrame;
      } catch { /* detached */ }
    }
  }
  return null;
}

async function screenCandidates(page) {
  const values = [];
  try { values.push(await page.title()); } catch {}
  try {
    const h1 = page.getByRole("heading", { level: 1 }).first();
    if ((await h1.count()) > 0 && (await h1.isVisible())) values.push(await h1.innerText());
  } catch {}
  try {
    const url = new URL(page.url());
    values.push(url.pathname, url.pathname.split("/").filter(Boolean).at(-1) || "Home");
  } catch {}
  return values.map(normalizeScreenName).filter(Boolean);
}

// Compare screen names with their whitespace collapsed on both sides: a journey kept before
// tapp normalized headings holds "Find the right coach.\n        Any goal." where the browser
// now reports "Find the right coach. Any goal." Those are the same screen.
export function normalizeScreenName(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

async function waitForScreen(page, target, timeout) {
  const deadline = Date.now() + timeout;
  const wanted = normalizeScreenName(target).toLowerCase();
  while (Date.now() < deadline) {
    if ((await screenCandidates(page)).some((v) => v.toLowerCase() === wanted)) return true;
    const el = await locateWebElement(page, target);
    if (el) return true;
    await page.waitForTimeout(150);
  }
  return false;
}

async function waitForExactScreen(page, target, timeout) {
  const deadline = Date.now() + timeout;
  const wanted = normalizeScreenName(target).toLowerCase();
  while (Date.now() < deadline) {
    if ((await screenCandidates(page)).some((v) => v.toLowerCase() === wanted)) return true;
    await page.waitForTimeout(150);
  }
  return false;
}

async function waitForElement(page, target, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const element = await locateWebElement(page, target);
    if (element) return element;
    await page.waitForTimeout(150);
  }
  return null;
}

// TM-1504: an acting step looks for its target until the step's timeout, the way wait_for always
// has. tap/type/login used to look exactly once, so a sign-in form a slow single-page app drew a
// moment after load failed with "no field ‘Email’ to type into" — 24 of the failed flows in the
// realistic benchmark, every one at step 1 on a perfectly ordinary form — and a cookie panel or
// modal that slid in a second late could not be tapped. Playwright's own auto-wait never applied,
// because tapp resolves the locator itself before acting on it.
async function pollFor(page, find, timeout) {
  const deadline = Date.now() + Math.max(0, timeout);
  for (;;) {
    const found = await find();
    if (found) return found;
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(150);
  }
}

function refuseToCommit(commit) {
  if (commit) throw new Error(`stopped before ‘${commit.label}’: it would send something for real, and this test is not allowed to`);
}

async function settle(page) {
  try { await page.waitForLoadState("domcontentloaded", { timeout: 3000 }); } catch {}
  await page.waitForTimeout(150);
}

function substituteStructure(value, vars) {
  if (typeof value === "string") return substituteFlowValue(value, vars);
  if (Array.isArray(value)) return value.map((item) => substituteStructure(item, vars));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substituteStructure(item, vars)]));
  }
  return value;
}

export async function runWebRequestStep({ step, startUrl, vars = {}, timeout = DEFAULT_TIMEOUT }) {
  const request = step?.request;
  if (!request || typeof request !== "object") throw new Error("request lifecycle step is invalid");
  const targetUrl = new URL(substituteFlowValue(request.path, vars), startUrl);
  const origin = new URL(startUrl).origin;
  if (targetUrl.origin !== origin) throw new Error(`request must stay on the target origin (${origin})`);
  const method = String(request.method || "POST").toUpperCase();
  const headers = substituteStructure(request.headers || {}, vars);
  const init = { method, headers, signal: AbortSignal.timeout(Number(request.timeoutMs) || timeout) };
  if (request.body !== undefined) {
    init.body = JSON.stringify(substituteStructure(request.body, vars));
    if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
  }
  if (process.env.TAPP_ENFORCE_PUBLIC_EGRESS === "1") {
    const { publicRequest } = await import("./public-network.js");
    const response = await publicRequest(targetUrl, {method,headers,body:init.body,timeout:Number(request.timeoutMs) || timeout});
    if (response.status !== Number(request.status ?? 200)) throw new Error(`${method} ${targetUrl.pathname} did not return the expected status`);
    return { action:"request",target:`${method} ${targetUrl.pathname}`,status:"pass",detail:"" };
  }
  const response = await fetch(targetUrl, init);
  const expected = Number(request.status ?? 200);
  if (response.status !== expected) throw new Error(`${method} ${targetUrl.pathname} returned ${response.status}; expected ${expected}`);
  return { action: "request", target: `${method} ${targetUrl.pathname}`, status: "pass", detail: "" };
}

// Playwright (and its install prompt) wrap guidance in box-drawing art spanning many lines.
// Consumers that keep ONE line of an error — a scoreboard row, a CI table — kept the box's
// bottom border `╚═══╝` and threw the cause away (field issue #23). Put the cause first and
// carry any actionable instruction with it, so the first AND last line are both useful.
export function distillErrorMessage(message) {
  const lines = String(message || "").split("\n")
    .map((line) => line.replace(/[╔╗╚╝═║│┌┐└┘─]/g, " ").trim())
    .filter(Boolean);
  if (!lines.length) return String(message || "").trim();
  const headline = lines[0];
  // A boxed Playwright prompt carries the fix as a bare command line inside the art.
  const fix = lines.slice(1).find((line) => /^(npx|npm|pip3?|python3|yarn|pnpm) /.test(line));
  return fix && !headline.includes(fix) ? `${headline} — fix: ${fix}` : headline;
}

// Playwright's timeout errors bury the actual cause ("<div id=…> intercepts pointer events",
// "element is not visible") in a multi-line retry log; single-line consumers kept only
// "Timeout 6000ms exceeded" and the report read like the element did not exist (field issue
// #17). Keep the first line AND name the diagnosable cause on it.
export function distillPlaywrightFailure(message) {
  const text = String(message || "");
  const firstLine = text.split("\n", 1)[0].trim();
  const cause = text.match(/(<[^>\n]{1,120}>[^\n]{0,80}intercepts pointer events)/)
    || text.match(/element is (?:not visible|outside of the viewport|not enabled|not stable)[^\n]*/)
    || text.match(/waiting for element to be visible, enabled and stable[^\n]*/);
  if (!cause || firstLine.includes(cause[0])) return firstLine;
  const reason = cause[0].includes("intercepts pointer events") ? `click intercepted by ${cause[0].replace(/\s*intercepts pointer events.*/, "").trim()}` : cause[0].trim();
  return `${firstLine} — ${reason}`;
}

/** The first number in a piece of text: "$1,234.50" → 1234.5, "−$3" → -3; null when none. */
export function parseNumber(text) {
  const m = String(text ?? "").replace(/\u2212/g, "-").match(/-?\s*[$€£¥]?\s*-?\d[\d,]*(\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0].replace(/[\s$€£¥,]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** Arithmetic only — numbers (money signs and commas allowed), + - * / ( ) and spaces. */
export function evaluateArithmetic(expression) {
  const cleaned = String(expression).replace(/[$€£¥,]/g, "");
  if (!/^[\d\s.+\-*/()]+$/.test(cleaned)) throw new Error(`‘${expression}’ is not arithmetic (an unknown $NAME, or words)`);
  const value = Function(`"use strict"; return (${cleaned});`)();
  if (!Number.isFinite(value)) throw new Error(`‘${expression}’ is not a number`);
  return value;
}

async function readPageValue(page, of, pattern, budget) {
  let text;
  if (of) {
    const el = await pollFor(page, () => locateWebElement(page, of), budget);
    if (!el) throw new Error(`could not find ‘${of}’${await visibleLabelsHint(page)}`);
    text = await elementText(el);
  } else text = await page.evaluate(() => document.body?.innerText || "");
  text = String(text ?? "").trim();
  if (!pattern) return text;
  const m = text.match(new RegExp(pattern, "i"));
  if (!m) throw new Error(`/${pattern}/ matched nothing in ${of ? `‘${of}’` : "the page"}`);
  return (m[1] ?? m[0]).trim();
}

// `guard` is on when tapp replays a test against somebody's live site: a step that would pay, book
// or send a form stops there unless the owner allowed it (live-guard.js).
export async function executeWebFlowStep({ page, step, vars = {}, defaultTimeout = DEFAULT_TIMEOUT, stepScreenshotDir = "", flowDir = "", guard = false }) {
  const raw = normalizeFlowStep(step);
  const action = raw.action;
  const target = substituteFlowValue(raw.target, vars);
  const value = substituteFlowValue(raw.value, vars);
  const timeout = Number(raw.params.timeoutMs ?? raw.params.timeout) || defaultTimeout;
  // How long an acting step keeps looking for its target. An optional step (a popup that only
  // sometimes appears) gives up sooner, so a journey does not stall six seconds every time the
  // popup is simply not there; an explicit per-step timeout always wins.
  const explicit = raw.params.timeoutMs ?? raw.params.timeout;
  const findBudget = isOptionalStep(raw) && explicit === undefined ? Math.min(timeout, 2000) : timeout;
  const find = (t) => pollFor(page, () => locateWebElement(page, t, { act: true }), findBudget);
  let status = "pass";
  let detail = "";
  try {
    if (action === "tap") {
      const el = await find(target);
      if (!el) throw new Error(`could not find ‘${target}’${await visibleLabelsHint(page)}`);
      if (guard) refuseToCommit(await wouldCommit(el));
      await humanClick(page, el, { timeout });
    } else if (action === "type" || action === "select") {
      const el = await pollFor(page, () => locateWebElement(page, target, { act: true, field: true }), findBudget);
      if (!el) throw new Error(`no field ‘${target}’ to ${action === "select" ? "choose in" : "type into"}${await visibleLabelsHint(page)}`);
      // TM-1504: a dropdown cannot be typed into — fill() throws on a <select> — and there was no
      // way to choose an option at all, so journeys through an import page or a filter reported
      // the control as untestable. `select: {field, value}` chooses by visible text or value, and
      // `type` into a dropdown does the same rather than failing.
      let tag = "";
      try { tag = await el.evaluate((node) => node.tagName); } catch { /* not scriptable: treat as a text field */ }
      if (tag === "SELECT") await chooseOption(el, value);
      else if (action === "select") throw new Error(`‘${target}’ is not a dropdown`);
      else await el.fill(value);
    } else if (action === "login") {
      const emailValue = substituteFlowValue(raw.params.email || "$TEST_EMAIL", vars);
      const passwordValue = substituteFlowValue(raw.params.password || "$TEST_PASSWORD", vars);
      await signInOnPage(page, emailValue, passwordValue, findBudget);
    } else if (action === "press") {
      // TM-593: a journey could not press a key, so anything a keyboard drives — a slider, a
      // shortcut, a combobox — was unreachable. `press: ArrowRight` or
      // `press: { key: ArrowRight, on: <target>, times: 5 }`.
      const key = String(raw.params.key ?? value ?? target ?? "").trim();
      if (!key) throw new Error("press needs a key, e.g. `press: ArrowRight`");
      // `on:` is unusable as a key here: YAML 1.1 reads a bare `on` as the boolean true, so
      // `on: price-max` arrives as {"true": "price-max"} and the target silently vanishes. Say so
      // rather than pressing into the void and passing, which is what this step did first.
      if (raw.params.true !== undefined) {
        throw new Error("press takes `target:`, not `on:` — YAML reads a bare `on` as true, so the target is lost");
      }
      // Only the object form can name a control to focus. In the string form — `press: ArrowRight`,
      // which is the form the story and the reporter both asked for — normalizeFlowStep puts the
      // key in `target` as well, so reading a focus target from there looked for a control called
      // "ArrowRight" and the step failed (Linux's check of 6d8d531). A bare key presses wherever
      // the focus already is, which is what a shortcut means.
      const onTarget = "key" in raw.params
        ? substituteFlowValue(String(raw.target || raw.params.onTarget || ""), vars)
        : "";
      const times = Math.max(1, Math.min(50, Number(raw.params.times) || 1));
      const el = onTarget ? await find(onTarget) : null;
      if (onTarget && !el) throw new Error(`could not find ‘${onTarget}’ to press ${key} on`);
      if (el) await el.focus();
      if (guard) refuseToCommit(await keyWouldCommit(page, key));
      for (let i = 0; i < times; i += 1) {
        if (el) await el.press(key);
        else await page.keyboard.press(key);
      }
    } else if (action === "drag") {
      // TM-593: `type` on a range input calls fill(), which sets the value without the handle
      // ever moving, so nothing the page listens for fires and the step proves nothing. A drag
      // moves it the way a person does. `drag: { from: <target>, by: [dx, dy] }` or `{ from, to }`.
      const from = substituteFlowValue(String(raw.params.from ?? target ?? ""), vars);
      if (!from) throw new Error("drag needs `from`, e.g. `drag: { from: price-min, by: [60, 0] }`");
      const handle = await find(from);
      if (!handle) throw new Error(`could not find ‘${from}’ to drag`);
      // Playwright's own click() scrolls a control into view first; raw mouse moves do not, so a
      // handle below the fold would be "dragged" at coordinates pointing somewhere else entirely —
      // passing, and moving nothing.
      await handle.scrollIntoViewIfNeeded().catch(() => {});
      const start = await handle.boundingBox();
      if (!start) throw new Error(`‘${from}’ is not on screen, so it cannot be dragged`);
      const startX = start.x + start.width / 2;
      const startY = start.y + start.height / 2;
      let endX;
      let endY;
      const to = substituteFlowValue(String(raw.params.to ?? ""), vars);
      if (to) {
        const dest = await find(to);
        if (dest) await dest.scrollIntoViewIfNeeded().catch(() => {});
        const box = dest && await dest.boundingBox();
        if (!box) throw new Error(`could not find ‘${to}’ to drag onto`);
        endX = box.x + box.width / 2;
        endY = box.y + box.height / 2;
      } else {
        const by = Array.isArray(raw.params.by) ? raw.params.by : [Number(raw.params.by) || 0, 0];
        endX = startX + (Number(by[0]) || 0);
        endY = startY + (Number(by[1]) || 0);
      }
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      // In steps, because a single jump is not a drag to a listener watching movement.
      const steps = 12;
      for (let i = 1; i <= steps; i += 1) {
        await page.mouse.move(startX + ((endX - startX) * i) / steps, startY + ((endY - startY) * i) / steps);
      }
      await page.mouse.up();
    } else if (action === "swipe") {
      // TM-593: this only ever scrolled the window, so content inside a drawer or modal could not
      // be brought into view and the step passed having moved nothing. With a target it scrolls
      // that container, and either way it fails when nothing actually moved.
      const dy = target.toLowerCase() === "down" ? -600 : 600;
      const within = substituteFlowValue(String(raw.params.within ?? raw.params.in ?? ""), vars);
      if (within) {
        const box = await find(within);
        if (!box) throw new Error(`could not find ‘${within}’ to scroll`);
        const moved = await box.evaluate((node, y) => {
          const before = node.scrollTop;
          node.scrollBy({ top: y, behavior: "instant" });
          return { before, after: node.scrollTop, canScroll: node.scrollHeight > node.clientHeight };
        }, dy);
        if (!moved.canScroll) throw new Error(`‘${within}’ has nothing to scroll`);
        if (moved.before === moved.after) {
          throw new Error(`‘${within}’ did not move: it is already at the ${dy > 0 ? "bottom" : "top"}`);
        }
      } else {
        const moved = await page.evaluate((y) => {
          const before = window.scrollY;
          window.scrollBy({ top: y, behavior: "instant" });
          return { before, after: window.scrollY };
        }, dy);
        if (moved.before === moved.after) {
          throw new Error(`the page did not scroll: it is already at the ${dy > 0 ? "bottom" : "top"}`);
        }
      }
    } else if (action === "screenshot") {
      // TM-593: evidence was one full-page shot at the end, in which a fixed overlay cannot be
      // located at all — the reporter could not find an open drawer in a 1170x18972 capture. A
      // named shot at the moment that matters, viewport-sized, so it shows what a person sees.
      const name = String(raw.params.name ?? target ?? value ?? "").trim() || "step";
      const safe = name.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 60);
      if (stepScreenshotDir) {
        fs.mkdirSync(stepScreenshotDir, { recursive: true });
        await page.screenshot({ path: path.join(stepScreenshotDir, `flow-${safe}.png`) });
        detail = `saved flow-${safe}.png`;
      } else {
        // The step's promise is a picture. Passing green with nothing written is the same empty
        // success this story exists to remove, so say which it was (Linux's check of 6d8d531).
        status = "skip";
        detail = "not saved: this run has no evidence folder";
      }
    } else if (action === "back") {
      await page.goBack({ waitUntil: "domcontentloaded" });
    } else if (action === "open_url") {
      // A journey starting from an email link ("tap the sign-in link in your receipt") is just a
      // navigation on web — the one-time part of the link substitutes like any other target.
      let resolvedTarget = target;
      if (target && !/^https?:\/\//i.test(target)) {
        const baseUrl = typeof page.url === "function" ? page.url() : "";
        if (baseUrl && /^https?:\/\//i.test(baseUrl)) {
          try { resolvedTarget = new URL(target, baseUrl).href; } catch { /* fall through */ }
        }
      }
      await page.goto(resolvedTarget, { waitUntil: "domcontentloaded" });
    } else if (action === "upload") {
      // TM-1077: an admin "Import contacts" page (and certificate/newsletter uploads) starts
      // with choosing a local file — the only way to replay that journey as a committed Flow
      // from the start. The path is relative to the Flow file, not wherever `tapp run` happened
      // to be invoked from, so a Flow stays correct wherever it's checked out.
      const filePath = substituteFlowValue(String(raw.params.file ?? ""), vars);
      if (!filePath) throw new Error("upload needs {field, file}");
      const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(flowDir || process.cwd(), filePath);
      if (!fs.existsSync(resolved)) throw new Error(`upload file not found: ${resolved}`);
      const input = await pollFor(page, () => locateFileInput(page, target), findBudget);
      if (!input) throw new Error(`could not find a file picker for ‘${target}’`);
      await input.setInputFiles(resolved);
    } else if (action === "wait_for") {
      if (!await waitForScreen(page, target, timeout)) throw new Error(`‘${target}’ never appeared within ${timeout}ms${await visibleLabelsHint(page)}`);
    } else if (action === "wait") {
      await page.waitForTimeout(timeout);
    } else if (action === "assert_screen") {
      const wanted = value || target;
      if (!await waitForExactScreen(page, wanted, timeout)) {
        const candidates = await screenCandidates(page);
        throw new Error(`expected screen ‘${wanted}’, saw ‘${candidates[0] || page.url()}’`);
      }
    } else if (action === "assert_exists") {
      if (!await waitForElement(page, target, timeout)) throw new Error(`‘${target}’ not found`);
    } else if (action === "assert_absent") {
      if (await locateWebElement(page, target)) throw new Error(`‘${target}’ was present but should be absent`);
    } else if (action === "assert_text") {
      const of = substituteFlowValue(raw.params.of || target, vars);
      const needle = substituteFlowValue(raw.params.contains || value, vars);
      const deadline = Date.now() + timeout;
      let matched = false;
      while (Date.now() < deadline && !matched) {
        const el = await locateWebElement(page, of);
        matched = !!el && (await elementText(el)).toLowerCase().includes(needle.toLowerCase());
        if (!matched) await page.waitForTimeout(150);
      }
      if (!matched) throw new Error(`‘${of}’ did not contain ‘${needle}’`);
    } else if (action === "remember" || action === "assert_number") {
      // TM-1495: a kept journey could only check that some text contained other text, so it
      // could not guard a total, a discount or an order number carried from one screen to the
      // next. `remember` reads a value into $NAME; `assert_number` checks arithmetic over them.
      const ofTarget = raw.params.of !== undefined ? substituteFlowValue(raw.params.of, vars) : "";
      const read = await readPageValue(page, ofTarget, raw.params.pattern, findBudget);
      if (action === "remember") {
        vars[String(raw.params.as)] = read;
        detail = `$${raw.params.as} = ${read}`;
      } else {
        const actual = parseNumber(read);
        // A remembered "Subtotal $82.00" takes part in arithmetic as 82.
        const numeric = Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, parseNumber(v) ?? v]));
        const expected = evaluateArithmetic(substituteFlowValue(String(raw.params.equals), numeric));
        if (actual === null) throw new Error(`no number in ‘${read}’${ofTarget ? ` (from ‘${ofTarget}’)` : ""}`);
        if (Math.abs(actual - expected) > 0.005) throw new Error(`read ${actual}${ofTarget ? ` from ‘${ofTarget}’` : ""}, expected ${Math.round(expected * 100) / 100} (${raw.params.equals})`);
        detail = `${actual} = ${raw.params.equals}`;
      }
    } else if (action === "assert_ai") {
      status = "skip";
      detail = "AI assertions are advisory and are not part of deterministic browser replay";
    } else {
      throw new Error(`unknown action ‘${action}’`);
    }
    await settle(page);
  } catch (error) {
    // A step the author marked optional reports what it did not find, and the run carries on.
    if (isOptionalStep(raw)) {
      status = "skip";
      detail = `optional — ${distillPlaywrightFailure(error.message || String(error))}`;
    } else {
      status = "fail";
      detail = distillPlaywrightFailure(error.message || String(error));
    }
  }
  return { action, target: action === "login" ? "sign-in form" : target || value, status, detail, task: raw.task };
}

// The gate targets ONE deployment; a Flow's `url:` names a PAGE of the app, not a deployment.
// Under a gate url, keep the Flow's path/query/hash but rebase a differing origin onto the
// gate's: committed Flows carry the origin they were recorded against (a dev port, the prod
// domain) while the gate may run an ephemeral server — and six flows replaying the gate
// homepage instead of their own pages was field issue #15.
export function resolveGateFlowUrl(declared, gateUrl) {
  if (!declared) return gateUrl || "";
  if (!gateUrl) return declared;
  try {
    const page = new URL(declared);
    const gate = new URL(gateUrl);
    if (page.origin === gate.origin) return declared;
    return new URL(page.pathname + page.search + page.hash, gate.origin).href;
  } catch {
    return declared;
  }
}

export async function runWebFlow({ flow, url, logPath, screenshotDir, recordVideoDir, variables = {}, strictOrigin = false, playwright, device = "", viewport = "", urlIsFallback = false, storageStatePath = "", guard = false, moments = false }) {
  // urlIsFallback = the caller is a gate: the Flow's own page wins, rebased onto the gate's
  // deployment (see resolveGateFlowUrl). An explicit caller url (CLI positional) still overrides.
  const declaredUrl = flow.url || (/^https?:\/\//i.test(flow.app || "") ? flow.app : "");
  const startUrl = urlIsFallback ? resolveGateFlowUrl(declaredUrl, url) : (url || declaredUrl);
  if (!startUrl) throw new Error("Web Flow needs `url:` (or an http(s) `app:` value)");
  // TM-1077: an `upload:` step's file path is relative to the Flow file (stamped
  // on it by loadFlowFile), not the directory `tapp run` happened to be invoked from.
  const flowDir = flow.sourcePath ? path.dirname(flow.sourcePath) : process.cwd();
  if (logPath) fs.rmSync(logPath, { force: true });
  const setup = flow.setup || [];
  const teardown = flow.teardown || [];
  const loggedFlow = { ...flow, steps: [...setup, ...flow.steps, ...teardown] };
  const log = new FlowLog({ logPath, flow: loggedFlow });
  const pw = playwright || await loadPlaywright();
  const { webBrowserLaunchOptions, launchWebBrowser } = await import("./web-explorer.js");
  const browser = await launchWebBrowser(pw.chromium, webBrowserLaunchOptions());
  const resolvedDevice = String(device || flow.device || "").trim();
  const resolvedViewport = String(viewport || flow.viewport || "").trim();
  const contextOptions = webContextOptions({ device: resolvedDevice, viewport: resolvedViewport, devices: pw.devices });
  // Without an explicit size Playwright fits the recording into 800px, so a replay filmed at a
  // desktop viewport came out small and soft however large the window was. Film at the size the
  // run is actually rendered at, which is what exploration already does.
  const context = await browser.newContext({
    ...contextOptions,
    ...(recordVideoDir ? { recordVideo: { dir: recordVideoDir, ...(contextOptions.viewport ? { size: contextOptions.viewport } : {}) } } : {}),
    // A journey kept from a run that started signed in replays from the same saved session.
    ...(storageStatePath ? { storageState: storageStatePath } : {}),
  });
  const page = await context.newPage();
  const timeout = Number(flow.timeoutMs ?? flow.timeout) || DEFAULT_TIMEOUT;
  page.setDefaultTimeout(timeout);
  const vars = flowVariables(flow, variables);
  let index = 0;
  let failed = false;
  let blockedBy = null;
  // TM-1487: whether the journey has been filling in a form on the page it is on now. A bot check
  // explains a failure only there; a reCAPTCHA badge on every page must not excuse a dead link.
  let fillingPage = "";

  const emit = (outcome) => {
    index += 1;
    log.step({ index, ...outcome });
    if (outcome.status === "fail") failed = true;
  };

  // What each step looked like when it worked, to set beside the picture if it ever fails.
  const keepMoment = async (n, outcome = null) => {
    if (!moments || !screenshotDir) return;
    fs.mkdirSync(screenshotDir, { recursive: true });
    if (outcome && ["assert_exists", "wait_for", "assert_text"].includes(outcome.action)) {
      const seen = await locateWebElement(page, outcome.target).catch(() => null);
      await seen?.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
    }
    await page.screenshot({ path: path.join(screenshotDir, `moment-${n}.jpg`), type: "jpeg", quality: 70 }).catch(() => {});
  };

  const requestPhase = async (steps) => {
    for (const step of steps) {
      try {
        emit(await runWebRequestStep({ step, startUrl, vars, timeout }));
      } catch (error) {
        emit({ action: "request", target: String(step?.request?.path || "request"), status: "fail", detail: error.message || String(error) });
        break;
      }
    }
  };

  try {
    await requestPhase(setup);
    if (!failed) {
      await page.goto(startUrl, { waitUntil: "domcontentloaded" });
      await settle(page);
      await keepMoment(0);
      for (const step of flow.steps) {
        if (strictOrigin && new URL(page.url()).origin !== new URL(startUrl).origin) {
          emit({action:"origin",target:"connected app",status:"fail",detail:"The workflow left the connected app origin. Authorize a supported sign-in route before continuing."});
          break;
        }
        const outcome = await executeWebFlowStep({ page, step, vars, defaultTimeout: timeout, stepScreenshotDir: screenshotDir, flowDir, guard });
        const here = pageKey(page);
        if (outcome.status === "pass" && ["type", "select", "upload"].includes(outcome.action)) fillingPage = here;
        if (outcome.status === "fail") {
          const protection = await botProtectionOn(page);
          if (protection && (protection.where === "page" || fillingPage === here)) {
            // Not the site's fault and not a pass: the journey cannot be finished by a robot here.
            blockedBy = protection;
            outcome.status = "blocked";
            outcome.detail = `${protection.message} (The step was: ${outcome.detail})`;
          }
        }
        emit(outcome);
        if (outcome.status === "pass") await keepMoment(index, outcome);
        if (outcome.status === "blocked") {
          if (screenshotDir) {
            fs.mkdirSync(screenshotDir, { recursive: true });
            await page.screenshot({ path: path.join(screenshotDir, `flow-blocked-${index}.png`), fullPage: true }).catch(() => {});
          }
          break;
        }
        if (outcome.status === "fail" && screenshotDir) {
          fs.mkdirSync(screenshotDir, { recursive: true });
          await page.screenshot({ path: path.join(screenshotDir, `flow-failure-${index}.png`), fullPage: true }).catch(() => {});
          // What was on the screen at that moment, which is the part a person recognises.
          await page.screenshot({ path: path.join(screenshotDir, "failed-moment.jpg"), type: "jpeg", quality: 78 }).catch(() => {});
        }
        if (outcome.status === "fail" && !flow.continueOnFailure) break;
      }
    }
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, "flow-final.png"), fullPage: true }).catch(() => {});
      // Beside it, what the person actually sees: a fixed header, an open drawer or a toast is
      // placeable here and invisible in a full-page capture (TM-593).
      await page.screenshot({ path: path.join(screenshotDir, "flow-final-screen.png") }).catch(() => {});
    }
  } finally {
    await requestPhase(teardown);
    // Playwright only finalizes a recording when its context closes, and names the file by an
    // internal id. Capture the handle first, then give it the name the evidence page expects —
    // the same convention exploration already uses.
    const video = recordVideoDir && typeof page.video === "function" ? page.video() : null;
    // Test doubles for playwright may not model a context; a real one always closes.
    if (typeof context.close === "function") await context.close().catch(() => {});
    await browser.close().catch(() => {});
    if (video) {
      try {
        const produced = await video.path();
        if (produced && fs.existsSync(produced)) {
          const finalPath = path.join(recordVideoDir, "replay.webm");
          fs.renameSync(produced, finalPath);
          // VP9 is unopenable in QuickTime and Preview; ship an H.264 sibling beside it.
          const { writePlayableCopy } = await import("./capture-frames.js");
          await writePlayableCopy(finalPath).catch(() => {});
        }
      } catch { /* the replay result matters more than its recording */ }
    }
  }
  return log.finish({ url: startUrl, ...(blockedBy ? { blocked: { vendor: blockedBy.vendor, where: blockedBy.where, forms: blockedBy.forms, message: blockedBy.message } } : {}) });
}

// The page a step happened on, without the fragment: scrolling to #book is the same page.
function pageKey(page) {
  try { const url = new URL(page.url()); return url.origin + url.pathname + url.search; } catch { return ""; }
}
