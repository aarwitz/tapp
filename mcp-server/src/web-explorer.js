// Web exploration driver — the second platform behind the OCQA marker protocol.
//
// Drives a real browser via Playwright and emits the SAME OCQA_* marker lines the iOS
// XCUITest harness emits, into the same captures/<id>/ocqa-markers.txt layout — so the
// entire judgment layer (report.js verdict/dedup/regression, the CI gate, baselines,
// capture tooling) works on web runs unchanged. This file is the platform seam made
// concrete: a driver's whole contract is "emit honest markers".
//
// Deterministic by design, like the iOS harness: BFS over same-origin pages, a bounded
// button pass per page, deterministic issue detectors (uncaught JS exceptions, failed/5xx
// same-origin requests, broken links, dead buttons, visible error surfaces, blank pages,
// load timeouts). No LLM anywhere in the loop.
//
// Playwright is deliberately NOT a required dependency of Tapp (it would bloat every npx
// install with a browser download). It's resolved dynamically; exploreWeb() throws a
// clear install hint when it's missing.

import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { execFileSync } from "child_process";
import { submitSignIn } from "./sign-in.js";
import { acquireBrowserSlot } from "./browser-slots.js";
import { tapReachedOutside, watchTapEffects } from "./web-tap-effects.js";

const CLICK_SETTLE_MS = 700;
export const NAV_TIMEOUT_MS = 15_000;
// How many of a page's buttons get the dead-control probe. Four was a flat cap regardless of the
// budget asked for, so `--actions 60` still examined four buttons on a page with fifteen and
// returned having barely looked. The probe is the expensive part of a run — each click has to be
// observed and any navigation undone — so it still has a ceiling, but a larger budget now buys a
// deeper look instead of being left on the table.
const BUTTONS_PER_PAGE_MIN = 4;
const BUTTONS_PER_PAGE_MAX = 12;
export function webButtonsPerPage(maxActions = 40) {
  const budgeted = Math.ceil(Number(maxActions) / 6);
  return Math.max(BUTTONS_PER_PAGE_MIN, Math.min(BUTTONS_PER_PAGE_MAX, budgeted));
}
const OUTBOUND_LINK_LIMIT = 10;
const WATCH_ACTION_DELAY_MS = 350;
// A page's visible signature (waitForWebStability's basis) can go quiet before an async-injected
// widget (a third-party tour scheduler, a chat launcher, ...) has actually finished mounting its
// target element — nothing about that wait shows a spinner. One snapshot cannot tell "genuinely
// dead" from "hasn't finished loading"; give a real anchor-missing candidate a second look before
// treating it as a confirmed defect.
const ANCHOR_RECHECK_MS = 4_000;
const ANCHOR_RECHECK_INTERVAL_MS = 400;
const ERROR_TEXT_RE = /\b(something went wrong|internal server error|an error occurred|failed to load|unhandled exception)\b/i;
const STANDALONE_ERROR_TEXT_RE = /^(something went wrong|internal server error|an error occurred|failed to load|unhandled exception)(?:[.!:]|\s|$)/i;

export function webErrorSurfaceText({ alertText = "", candidateTexts = [] } = {}) {
  const alert = String(alertText || "").trim();
  if (alert && ERROR_TEXT_RE.test(alert)) return alert;
  return (candidateTexts || [])
    .map((text) => String(text || "").trim())
    .find((text) => STANDALONE_ERROR_TEXT_RE.test(text)) || "";
}

export function webControlLabel({ text = "", value = "", ariaLabel = "", title = "", id = "" } = {}) {
  return [text, value, ariaLabel, title, id]
    .map((part) => String(part || "").trim())
    .find(Boolean) || "button";
}

export function webPlaceholderLinkFindings(links = []) {
  const findings = [];
  const seen = new Set();
  for (const link of links || []) {
    const rawHref = String(link?.rawHref || "").trim().toLowerCase();
    const placeholder = rawHref === "" || rawHref === "#" || /^javascript:(?:void\(0\);?|;?)$/.test(rawHref);
    if (!placeholder || link?.handlerHint) continue;
    const label = String(link?.label || "").replace(/\s+/g, " ").trim().slice(0, 100);
    const fingerprint = String(link?.fingerprint || "link").replace(/\s+/g, " ").trim().slice(0, 100) || "link";
    const target = label || `unlabeled:${fingerprint}`;
    if (seen.has(target)) continue;
    seen.add(target);
    findings.push({
      type: "placeholder_link",
      severity: label ? "medium" : "low",
      title: label
        ? `Link "${label}" has no destination (${rawHref === "#" ? 'href="#"' : `href="${rawHref}"`})`
        : `Unlabeled link has no destination (${rawHref === "#" ? 'href="#"' : `href="${rawHref}"`})`,
      target,
    });
  }
  return findings;
}

export function webControlHadEffect({ wired = false, before = {}, after = {}, otherEffect = false } = {}) {
  if (wired || otherEffect) return true;
  return ["url", "title", "heading", "dialogs", "local"]
    .some((key) => String(before?.[key] ?? "") !== String(after?.[key] ?? ""));
}

export function shouldReportWebRequestFailure(errorText = "") {
  // Chromium emits ERR_ABORTED when Tapp deliberately leaves a page while images/video are
  // still loading. That is navigation lifecycle noise, not evidence that the resource is broken.
  return !/\bnet::ERR_ABORTED\b/i.test(String(errorText));
}

export function webPageAppearsBlank({ textLen = 0, controlCount = 0, visualContentCount = 0 } = {}) {
  return Number(textLen) === 0 && Number(controlCount) === 0 && Number(visualContentCount) === 0;
}

function webAnchorIdMissing(rawId) {
  try {
    const esc = window.CSS && CSS.escape ? CSS.escape(rawId) : rawId;
    return !document.getElementById(rawId) && !document.querySelector(`a[name="${esc}"]`);
  } catch {
    return !document.getElementById(rawId);
  }
}

// A single DOM snapshot cannot distinguish "this anchor target will never exist" from "the
// script that creates it hasn't run yet". Poll for up to timeoutMs before accepting the miss —
// cheap when the target is genuinely absent (every poll agrees), and it only spends the extra
// time on pages that actually have a candidate anchor_missing finding.
export async function webAnchorStillMissing(page, anchor, { timeoutMs = ANCHOR_RECHECK_MS, intervalMs = ANCHOR_RECHECK_INTERVAL_MS } = {}) {
  const id = decodeURIComponent(String(anchor || "").slice(1));
  if (!id) return true;
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  for (;;) {
    const missing = await page.evaluate(webAnchorIdMissing, id).catch(() => true);
    if (!missing) return false;
    if (Date.now() >= deadline) return true;
    await page.waitForTimeout(intervalMs);
  }
}

// Evidence for a finding that names a specific control is worthless if the screenshot never
// actually shows that control — a generic per-screen shot proves nothing about where the element
// is on the page. Scroll it into view and shoot it directly; fall back to a viewport shot (still
// scrolled to the element) if the element itself can't be screenshotted (zero-size, clipped).
export async function captureElementEvidence(page, locator, outDir, name) {
  try {
    const target = locator.first();
    if ((await target.count()) === 0) return null;
    await target.scrollIntoViewIfNeeded({ timeout: 2_000 });
    await page.waitForTimeout(120);
    const evidencePath = path.join(outDir, name);
    await target.screenshot({ path: evidencePath }).catch(() => page.screenshot({ path: evidencePath }));
    return path.basename(evidencePath);
  } catch {
    return null;
  }
}

function cssAttrEscape(value) {
  return String(value).replace(/["\\]/g, (c) => "\\" + c);
}

export async function installWebListenerTracking(context) {
  await context.addInitScript(() => {
    const key = Symbol.for("tapp.clickListeners");
    // Delegated handlers live on document/window, not on the control, so an
    // element-only record says "nothing is listening" for a page where every
    // button works. Keep their source text: it is the only way to tell which
    // controls such a handler actually claims.
    const delegatedKey = Symbol.for("tapp.delegatedClickHandlers");
    // How many click handlers the page attached anywhere: zero means its scripts have not run
    // (deferred hydration), and "nothing is listening on this button" says nothing about the button.
    const countKey = Symbol.for("tapp.clickListenerCount");
    window[countKey] = 0;
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function tappTrackedAdd(type, listener, options) {
      if (type === "click" && listener) window[countKey] += 1;
      if (type === "click" && this instanceof Element && listener) {
        if (!this[key]) Object.defineProperty(this, key, { value: new Set(), configurable: true });
        this[key].add(listener);
      }
      // Delegation targets: document, window, and the two elements a site-wide handler sits on.
      const global = this === document || this === window || (document.body && this === document.body) || this === document.documentElement;
      if (type === "click" && listener && global) {
        const target = this === window ? window : this === document ? document : this;
        if (!target[delegatedKey]) Object.defineProperty(target, delegatedKey, { value: new Set(), configurable: true });
        try { target[delegatedKey].add(String(listener).slice(0, 4000)); } catch { /* exotic handler */ }
      }
      return add.call(this, type, listener, options);
    };
    EventTarget.prototype.removeEventListener = function tappTrackedRemove(type, listener, options) {
      if (type === "click" && this instanceof Element && this[key]) this[key].delete(listener);
      return remove.call(this, type, listener, options);
    };
  });
}

async function captureWebControlState(page, locator) {
  const global = await page.evaluate(() => {
    const visible = (element) => {
      const style = window.getComputedStyle(element);
      return style.visibility !== "hidden" && style.display !== "none" && element.getClientRects().length > 0;
    };
    const dialogs = [...document.querySelectorAll("dialog[open], [role=dialog], [aria-modal=true]")]
      .filter(visible)
      .map((element) => (element.getAttribute("aria-label") || element.textContent || "dialog").replace(/\s+/g, " ").trim().slice(0, 160))
      .sort();
    return {
      title: document.title,
      heading: (() => {
        // The same definition the flow runner uses when it checks a screen: the first h1 a
        // person can actually see. A sign-in headline left hidden in the DOM used to go on
        // naming every later screen, and the replay could never agree.
        const shown = (el) => {
          if (!el.getClientRects().length) return false;
          const style = getComputedStyle(el);
          return style.visibility !== "hidden" && style.display !== "none";
        };
        const h1 = Array.from(document.querySelectorAll("h1")).find(shown);
        return (h1 ? h1.innerText || h1.textContent || "" : "").replace(/\s+/g, " ").trim();
      })(),
      dialogs: JSON.stringify(dialogs),
    };
  }).catch(() => ({ title: "", heading: "", dialogs: "" }));

  const local = await locator.evaluate((element) => {
    const key = Symbol.for("tapp.clickListeners");
    const visible = (candidate) => {
      const style = window.getComputedStyle(candidate);
      return style.visibility !== "hidden" && style.display !== "none" && candidate.getClientRects().length > 0;
    };
    let wired = false;
    // Stop before framework root containers (#root, #__next, #app, or direct children of <body>):
    // React 17/18 attaches delegated click listeners to #root, which otherwise marks every dead
    // button in a React/Next.js SPA as "wired" and skips before-vs-after state comparison.
    for (let candidate = element; candidate && candidate !== document.body && candidate.parentElement !== document.body; candidate = candidate.parentElement) {
      if (candidate.matches && candidate.matches("#root,#__next,#app,[data-reactroot]")) break;
      if ((candidate[key] && candidate[key].size > 0) || typeof candidate.onclick === "function" || candidate.hasAttribute("onclick")) {
        wired = true;
        break;
      }
    }
    if (!wired && element.matches("button[type=submit], input[type=submit]") && element.closest("form")) wired = true;
    const describe = (root) => ({
      tag: root.tagName,
      className: typeof root.className === "string" ? root.className : "",
      hidden: root.hidden,
      open: root.hasAttribute("open"),
      ariaExpanded: root.getAttribute("aria-expanded"),
      ariaPressed: root.getAttribute("aria-pressed"),
      ariaSelected: root.getAttribute("aria-selected"),
      text: (root.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300),
      controls: [...root.querySelectorAll("button, a[href], input, textarea, select, [role=button]")]
        .slice(0, 40)
        .map((control) => ({
          tag: control.tagName,
          visible: visible(control),
          disabled: !!control.disabled || control.getAttribute("aria-disabled") === "true",
          checked: "checked" in control ? !!control.checked : null,
          expanded: control.getAttribute("aria-expanded"),
          pressed: control.getAttribute("aria-pressed"),
          selected: control.getAttribute("aria-selected"),
          label: (control.getAttribute("aria-label") || control.textContent || control.getAttribute("value") || "").replace(/\s+/g, " ").trim().slice(0, 80),
        })),
    });
    const region = element.parentElement || element;
    const controlledId = element.getAttribute("aria-controls");
    const controlled = controlledId ? document.getElementById(controlledId) : null;
    return { wired, signature: JSON.stringify([describe(region), controlled ? describe(controlled) : null]) };
  }).catch(() => ({ wired: false, signature: "detached" }));

  return { url: page.url(), ...global, local: local.signature, wired: local.wired };
}

// Wait for a page to stop presenting an explicit loading state and for its semantic
// surface to remain unchanged across a couple of samples. This is intentionally bounded:
// live counters and animation-heavy pages still return evidence, marked unsettled.
export async function waitForWebStability(page, { timeoutMs = 5_000, intervalMs = 250, stableSamples = 3 } = {}) {
  const boundedTimeout = Math.max(250, Math.min(15_000, Number(timeoutMs) || 5_000));
  const boundedInterval = Math.max(100, Math.min(1_000, Number(intervalMs) || 250));
  const requiredSamples = Math.max(1, Math.min(5, Number(stableSamples) || 2));
  const started = Date.now();
  let previousSignature = "";
  let matchingSamples = 0;
  let latest = { busy: false, signature: "" };

  while (Date.now() - started < boundedTimeout) {
    latest = await page.evaluate(() => {
      const visible = (element) => {
        const style = window.getComputedStyle(element);
        return style.visibility !== "hidden" && style.display !== "none" && element.getClientRects().length > 0;
      };
      const busySelector = "[aria-busy=true], [role=progressbar], .loading, .spinner, [class*=loading i], [class*=spinner i]";
      const busyElement = [...document.querySelectorAll(busySelector)].some(visible);
      const busyText = [...document.querySelectorAll("h1, h2, h3, p, [role=status]")]
        .filter(visible)
        .map((element) => (element.textContent || "").trim())
        .some((text) => /^(loading|fetching|please wait|preparing|connecting)(?:[.…!]*|\s.*)$/i.test(text));
      const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 2_000);
      const signature = JSON.stringify([
        location.href,
        document.querySelector("h1")?.textContent?.trim() || "",
        document.title,
        document.querySelectorAll("button, a[href], input, textarea, select, [role=button]").length,
        bodyText,
      ]);
      return { busy: busyElement || busyText, signature };
    }).catch(() => latest);

    if (!latest.busy && latest.signature === previousSignature) matchingSamples += 1;
    else matchingSamples = !latest.busy ? 1 : 0;
    previousSignature = latest.signature;
    if (!latest.busy && matchingSamples >= requiredSamples) {
      return { settled: true, busy: false, elapsedMs: Date.now() - started };
    }
    await page.waitForTimeout(boundedInterval);
  }
  return { settled: false, busy: !!latest.busy, elapsedMs: Date.now() - started };
}

async function tapWebText(page, text, timeoutMs) {
  const requested = String(text || "").trim();
  if (!requested) return false;
  const candidates = [
    page.getByRole("button", { name: requested, exact: true }).first(),
    page.getByRole("link", { name: requested, exact: true }).first(),
    page.getByText(requested, { exact: true }).first(),
  ];
  for (const candidate of candidates) {
    if (!(await candidate.isVisible().catch(() => false))) continue;
    try {
      await candidate.click({ timeout: Math.min(timeoutMs, 5_000) });
      return true;
    } catch {}
  }
  // TM-593: a journey's `tap` takes an id, so `tapp look --tap open-filters` failed on a target a
  // flow presses happily — two ways to name the same control, one of which only looked at visible
  // text. Fall back to the flow's own matcher, which also knows ids, test ids, labels and
  // same-origin frames. Imported lazily because web-flow.js imports this module.
  try {
    const { locateWebElement } = await import("./web-flow.js");
    const el = await locateWebElement(page, requested);
    if (el) {
      await el.click({ timeout: Math.min(timeoutMs, 5_000) });
      return true;
    }
  } catch { /* fall through to the honest error below */ }
  throw new Error(`Could not tap “${requested}”: no visible text, id or label matched`);
}

// npx installs Tapp into its own cache, so a plain import("playwright") only resolves
// for repo-dev checkouts. Probe, in order: our own node_modules; the user's project
// (process.cwd()); the global npm root. ESM ignores NODE_PATH, so cwd/global need explicit
// resolution + import-by-absolute-path.
export async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {}
  const probes = [path.join(process.cwd(), "noop.js")];
  try {
    probes.push(path.join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "noop.js"));
  } catch {}
  for (const from of probes) {
    try {
      return await import(createRequire(from).resolve("playwright"));
    } catch {}
  }
  throw new Error(
    "Web exploration needs Playwright (not bundled, to keep Tapp installs small). " +
      "One-time setup: npx -y @aarwitz/tapp@latest doctor --fix — which installs the build tapp's own " +
      "Playwright needs. (Installing a global Playwright yourself can pin a different browser build.)"
  );
}

export async function submitWebLogin(page, beforeClick = null) {
  // One implementation, shared with the flow runner and the MCP login command, so a page that can
  // be signed into by one of them can be signed into by all three. See mcp-server/src/sign-in.js
  // for why a name-only rule was not enough.
  return Boolean(await submitSignIn(page, beforeClick).catch(() => null));
}

// How many distinct in-page states one URL may contribute before we stop splitting it. A
// carousel, a live counter or a shuffling feed would otherwise mint states forever; past the cap
// the route collapses to its heading, which is the behaviour this replaced.
export const MAX_STATES_PER_ROUTE = 8;

/**
 * What is on screen right now, as a stable digest.
 *
 * A screen used to be identified by its heading, else its title, else its URL — so opening a
 * modal, a drawer, a tab or an accordion, none of which change the heading, left tapp looking at
 * "the same screen". The frontier gained nothing, exploration drained early, coverage undercounted,
 * and the recording showed one near-identical frame for the whole run.
 *
 * The digest is over the *identities of visible controls and fields*, sorted and deduped, so it
 * does not move when text reflows, a counter ticks, or the same controls are painted in a
 * different order. Content that is merely text is deliberately ignored: it changes constantly on
 * real sites and says nothing about what can be done here.
 */
export function webStateSignature(info) {
  const parts = [];
  for (const control of info?.controls || []) {
    const label = String(control?.label || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 60);
    const id = String(control?.id || control?.cssId || control?.testId || "").trim().toLowerCase().slice(0, 60);
    if (label || id) parts.push(`${control?.kind || "control"}:${id || label}`);
  }
  for (const field of info?.inputs || []) {
    const name = String(field?.id || field?.name || field?.label || field?.placeholder || "").trim().toLowerCase().slice(0, 60);
    if (name) parts.push(`field:${name}`);
  }
  if (!parts.length) return "";
  const unique = [...new Set(parts)].sort();
  // Short, stable, and not a language runtime's hash — those differ across versions.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const text = unique.join("|");
  for (let i = 0; i < text.length; i += 1) {
    h1 = Math.imul(h1 ^ text.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + text.charCodeAt(i) + 1, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(36)}${h2.toString(36)}`.slice(0, 12);
}

// What a dismissal looks like, in the order we would rather press it.
//
// Consent first, and declining: a crawler must not grant permissions or accept tracking on
// someone's behalf, so "reject" beats "accept" and "Allow Device Location" is never a candidate
// however prominent it is. Then the ordinary ways out of an intake modal. A bare "no" or "close"
// is last because it is the most likely to mean something else on a page.
// Ordered best-first: the way out that grants the least. Each is matched against the whole
// label and against its opening words, because real buttons say "Not now, thanks" and
// "Reject all cookies" as often as the bare phrase.
const OVERLAY_DISMISSALS = [
  /^(reject|decline|deny|block)\b( all| cookies| non-essential)?/i,
  /^(necessary|essential|required) (cookies )?only\b/i,
  /^(continue without|use without|browse without|no thanks?|not now|maybe later|later|skip|dismiss)\b/i,
  /^(don'?t ask( me)?( again)?|never|not interested)\b/i,
  /^(manage |cookie )?(preferences|settings)\b/i,
  /^(close|got it|okay|ok|dismiss|understood|no)\b/i,
  /^(×|✕|✖|⨯|x)$/i,
];
// Never press these to get past an overlay: each one grants something on the person's behalf.
const OVERLAY_NEVER = /allow|accept|enable|agree|subscribe|sign ?up|turn on|share (my )?location|grant/i;
// Narrow consent filter for general app buttons: avoids granting cookie/location/notification
// permissions without skipping real product flows like "Sign up", "Accept invite", or "Subscribe".
const CONSENT_BUTTON_NEVER = /accept (all )?cookies|allow (device )?location|share (my )?location|(enable|turn on) notifications|subscribe to (our )?newsletter/i;

// TM-1500: a link that signs you out — by its path (/logout, /signout, ?action=logout) or its words.
// A field is typed into once per screen, and a field that belongs to the site's chrome (a header
// search box, a project switcher in the nav) once per run: re-filling those on every page spent 42
// of 150 actions on a project-board app after TM-1500 stopped the sign-out loop. A field seen on
// three screens is chrome by repetition, whatever the markup says.
export function shouldTypeField(typed, { screen = "", name = "", chrome = false } = {}) {
  if (!name) return true;
  const screens = typed.get(name) || new Set();
  if (screens.has(screen)) return false;
  if ((chrome && screens.size >= 1) || screens.size >= 3) return false;
  screens.add(screen);
  typed.set(name, screens);
  return true;
}

export function isSignOutLink(url, label = "") {
  const where = `${url.pathname} ${url.search}`.toLowerCase();
  return /log[-_ ]?out|sign[-_ ]?out|log[-_ ]?off/.test(where) || /^\s*(log ?out|sign ?out|log ?off)\b/i.test(String(label));
}

// The same screen with a different sort, order, direction or page: drop those parameters.
const LIST_VIEW_PARAMS = /^(sort|sort_?by|order|order_?by|direction|dir|asc|desc|page|p|limit|offset|per_?page|start)$/i;
export function linkVariantBase(url) {
  const kept = [...url.searchParams].filter(([name]) => !LIST_VIEW_PARAMS.test(name));
  const search = kept.length ? `?${new URLSearchParams(kept).toString()}` : "";
  return (url.pathname.replace(/\/+$/, "") || "/") + search;
}

export function chooseOverlayDismissal(labels = []) {
  const cleaned = labels.map((label) => String(label || "").replace(/\s+/g, " ").trim()).filter(Boolean);
  for (const pattern of OVERLAY_DISMISSALS) {
    // A label that grants something is never a way out, however much it looks like one
    // ("Accept all", "Allow Device Location") — see OVERLAY_NEVER.
    const match = cleaned.find((label) => pattern.test(label) && !OVERLAY_NEVER.test(label));
    if (match) return match;
  }
  return null;
}

/**
 * Clear whatever is covering the page, by pressing its own way out.
 *
 * Cookie banners and intake modals sit in front of a large share of real sites, and a crawler
 * that cannot get past them never sees the application at all — on one real site this left every
 * control on the home page unreachable and the coach search, sign-in and booking flows entirely
 * undiscovered. Escape closes a well-built dialog and nothing else, so find the dismissal the
 * overlay itself offers.
 */
/**
 * Find what is standing in front of the page, without touching it.
 *
 * The read-only audit must not press anything — that is the whole promise — but it can still say
 * a pop-up is there, name it, and name the way out it offers. A visitor meets that pop-up too.
 */
export async function detectBlockingOverlay(page) {
  // Overlays come in shapes, not one shape. A measured probe of the common ones found that a
  // size-and-position rule written for a big centred modal misses a native <dialog> (absolute by
  // default), a small bottom sheet, a short cookie bar and a corner toast — four of the five
  // things that actually sit in front of real sites. Recognise the KIND of thing instead: a
  // dialog by role, or anything lifted above the page on its own layer.
  const found = await page.evaluate(() => {
    const seen = document.querySelectorAll("[data-tapp-overlay]");
    for (const old of seen) old.removeAttribute("data-tapp-overlay");
    const viewport = { w: window.innerWidth, h: window.innerHeight };
    const visible = (element) => {
      const style = window.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      const rect = element.getBoundingClientRect();
      return rect.width >= 80 && rect.height >= 40 && rect.bottom > 0 && rect.right > 0 && rect.top < viewport.h && rect.left < viewport.w;
    };
    const candidates = [];
    for (const element of document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"],div,section,aside,form')) {
      if (!visible(element)) continue;
      const style = window.getComputedStyle(element);
      const dialogish = element.matches('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]');
      // Fixed and sticky are overlay layers on their own; absolute only counts when it has been
      // deliberately lifted, or every absolutely-placed card on the page would qualify.
      const lifted = style.position === "fixed" || style.position === "sticky" || (style.position === "absolute" && (Number(style.zIndex) || 0) >= 5);
      if (!dialogish && !lifted) continue;
      // The thing that holds the page is not an overlay, however it is positioned.
      if (element.contains(document.querySelector("main")) && !dialogish) continue;
      const rect = element.getBoundingClientRect();
      const buttons = [...element.querySelectorAll("button,a,[role=button],input[type=button],input[type=submit]")]
        .map((control) => (control.innerText || control.getAttribute("aria-label") || control.value || "").replace(/\s+/g, " ").trim())
        .filter(Boolean);
      if (!buttons.length) continue;
      candidates.push({ element, dialogish, z: Number(style.zIndex) || 0, area: rect.width * rect.height, buttons: buttons.slice(0, 20) });
    }
    if (!candidates.length) return null;
    // Innermost first: a backdrop and the card inside it are both candidates, and the card is the
    // one carrying the way out. Then the highest layer, then the smallest — a toast beats the
    // page-sized thing it sits on.
    candidates.sort((a, b) => {
      const nested = a.element.contains(b.element) ? 1 : b.element.contains(a.element) ? -1 : 0;
      return nested || b.z - a.z || a.area - b.area;
    });
    const chosen = candidates[0];
    chosen.element.setAttribute("data-tapp-overlay", "1");
    const heading = (chosen.element.querySelector("h1,h2,h3,h4,p,span")?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 90);
    return { buttons: chosen.buttons, heading };
  }, undefined, { timeout: 2_000 }).catch(() => null);
  return found?.buttons?.length ? found : null;
}

/** Find it, then press its own way out — never a way out that grants something. */
export async function dismissBlockingOverlay(page) {
  const found = await detectBlockingOverlay(page);
  if (!found) return null;
  const label = chooseOverlayDismissal(found.buttons);
  if (!label) return null;
  const overlay = page.locator('[data-tapp-overlay="1"]');
  // Press it inside the overlay: a page-wide match can find the same words in the page behind.
  for (const candidate of [overlay.getByRole("button", { name: label, exact: true }), overlay.getByText(label, { exact: true }), overlay.getByRole("button", { name: label })]) {
    try {
      await candidate.first().click({ timeout: 2000 });
      await page.waitForTimeout(250);
      return { label, heading: found.heading, asked: found.buttons };
    } catch { /* try the next way of naming it */ }
  }
  return null;
}

export function webScreenTitle(info, fallback) {
  return String(info?.heading || info?.title || fallback || "").trim();
}

export function webActionScreen(activeObservation, fallback = "Unknown") {
  return activeObservation?.screen || fallback;
}

export function webNavigationAction(linkLabel, route) {
  return String(linkLabel || "").trim() || String(route || "transition");
}

export function webTransitionOrigin(pendingNavigation, currentScreen) {
  return pendingNavigation?.fromScreen || currentScreen || null;
}

// Playwright reports a browser that dies at startup as "Target page, context or browser has been
// closed" and keeps the real reason in its debug log (DEBUG=pw:browser). Capture the browser's own
// stderr through a logger so the reason reaches the ordinary error, without launch arguments
// ("<launching>"), env, or unrelated protocol chatter.
export function browserStartupReason(lines) {
  const reasons = [];
  for (const raw of lines) {
    for (const part of String(raw).split("\n")) {
      const line = part.replace(/^\[\d+:\d+:\d+\/\d+\.\d+:/, "[").trim();
      if (!line || /^<(launching|launched|gracefully|kill)/i.test(line) || /^<\w+ pid=/.test(line)) continue;
      if (/\b(error|fail(ed)?|denied|fatal|cannot|can't|unable|sandbox|missing|not found|no such)\b/i.test(line) && !reasons.includes(line)) reasons.push(line.slice(0, 300));
    }
  }
  return reasons.slice(0, 5);
}

// An approved browser environment for runs where the browser tapp would start itself is not allowed
// to start (a restricted macOS runner kills Chromium with SIGTRAP at its Mach-port check-in).
//   TAPP_BROWSER_ENDPOINT    http(s)/ws URL on this machine of a Chromium that something outside the
//                            restriction already started with --remote-debugging-port; tapp attaches.
//   TAPP_BROWSER_EXECUTABLE  path of an approved Chromium/Chrome binary tapp starts instead of its own.
export function approvedBrowserEndpoint(environment = process.env) {
  const raw = String(environment.TAPP_BROWSER_ENDPOINT || "").trim();
  if (!raw) return null;
  let url;
  try { url = new URL(raw); } catch { throw new Error("TAPP_BROWSER_ENDPOINT is not a URL"); }
  if (!/^(https?|wss?):$/.test(url.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("TAPP_BROWSER_ENDPOINT must be a http or ws URL on this machine (127.0.0.1 or localhost)");
  }
  if (environment.TAPP_ENFORCE_PUBLIC_EGRESS === "1") {
    throw new Error("TAPP_BROWSER_ENDPOINT cannot be used under the public egress policy: tapp cannot enforce the proxy on a browser it did not start");
  }
  return raw;
}

// Playwright pins a browser build to its own version, so a Playwright installed some other way
// — a global one, or Python's — downloads a build tapp's bundled Playwright will not accept, and
// Playwright's own advice ("run `npx playwright install`") installs the wrong one again. Say what
// actually fixes it. Reported from a first run on a Jetson, 2026-12-06.
export const MISSING_BROWSER = /Executable doesn't exist|Please run the following command to download new browsers|browserType\.launch.*ENOENT/i;
export function missingBrowserMessage(message = "") {
  const build = String(message).match(/(chromium[a-z_-]*-\d+)/i)?.[1] || "";
  return [
    `Chromium is not installed for tapp's own Playwright${build ? ` (it wants ${build})` : ""}.`,
    "Fix it with: npx -y @aarwitz/tapp@latest doctor --fix — or press “Set this machine up” in the Studio.",
    "A Playwright installed another way (globally, or Python's) pins a different build, so `npx playwright install` can install the wrong one.",
  ].join(" ");
}

export async function launchWebBrowser(chromium, options, environment = process.env, { onWait } = {}) {
  const endpoint = approvedBrowserEndpoint(environment);
  if (endpoint) return await chromium.connectOverCDP(endpoint);
  // TM-1553: a hosted Studio caps how many Chromiums run at once; see browser-slots.js.
  const release = await acquireBrowserSlot(environment, { onWait });
  try {
    const browser = await startChromium(chromium, options);
    // A browser that cannot say when it closed cannot hold a slot; let it go rather than leak it.
    if (typeof browser?.once === "function") browser.once("disconnected", release); else release();
    return browser;
  } catch (error) {
    release();
    throw error;
  }
}

async function startChromium(chromium, options) {
  const lines = [];
  const logger = {
    isEnabled: (name) => name === "browser",
    log: (name, _severity, message) => { if (name === "browser") lines.push(String(message)); },
  };
  try {
    return await chromium.launch({ ...options, logger });
  } catch (error) {
    // The build-mismatch case has one right answer, and it is not Playwright's generic one.
    if (MISSING_BROWSER.test(String(error?.message || error))) {
      const wrapped = new Error(missingBrowserMessage(String(error?.message || error)));
      wrapped.cause = error;
      throw wrapped;
    }
    const reasons = browserStartupReason(lines);
    if (reasons.length) {
      const first = String(error?.message || error).split("\n")[0];
      const wrapped = new Error(`${first}\nBrowser startup reason: ${reasons.join(" | ")}`);
      wrapped.cause = error;
      throw wrapped;
    }
    throw error;
  }
}

export function webBrowserLaunchOptions(environment = process.env, { watch = false } = {}) {
  const browserProxy = String(environment.TAPP_BROWSER_PROXY_SERVER || "").trim();
  if (environment.TAPP_ENFORCE_PUBLIC_EGRESS === "1" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(browserProxy)) {
    throw new Error("public egress policy proxy is required");
  }
  const executable = String(environment.TAPP_BROWSER_EXECUTABLE || "").trim();
  // Chromium's own sandbox puts each renderer — where a visited site's JavaScript runs — in Linux
  // namespaces (no filesystem, no network of its own) under a seccomp filter. Playwright turns it
  // off unless asked. A hosted Studio (the one that enforces public egress) opens pages strangers
  // choose, so it must have it on; a person's own machine keeps Playwright's default, because the
  // sandbox needs kernel support some Linux CI hosts and containers lack (TM-1553 follow-up).
  const sandbox = environment.TAPP_ENFORCE_PUBLIC_EGRESS === "1" || environment.TAPP_CHROMIUM_SANDBOX === "1";
  return {
    headless: !watch,
    ...(sandbox ? { chromiumSandbox: true } : {}),
    ...(executable ? { executablePath: executable } : {}),
    ...(watch ? { slowMo: 200 } : {}),
    ...(browserProxy ? { proxy: { server: browserProxy, bypass: "<-loopback>" } } : {}),
    args: browserProxy ? [
      "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--proxy-bypass-list=<-loopback>",
    ] : [],
  };
}

export function parseWebViewport(value) {
  if (!value) return null;
  const match = /^(\d{2,5})[xX](\d{2,5})$/.exec(String(value).trim());
  if (!match) throw new Error(`Invalid viewport '${value}'; expected WIDTHxHEIGHT, e.g. 390x844`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

// The one seam for every web browser context: an optional Playwright device profile (viewport,
// user agent, touch, scale factor) with an explicit WIDTHxHEIGHT override on top; the historical
// 1280×900 desktop default otherwise. `defaultBrowserType` is stripped because newContext
// rejects it — we always drive the profile through chromium.
export function webContextOptions({ device = "", viewport = "", devices = null } = {}) {
  const name = String(device || "").trim();
  let base = {};
  if (name) {
    const profile = devices ? devices[name] : null;
    if (!profile) {
      const head = name.toLowerCase().split(" ")[0];
      const close = devices ? Object.keys(devices).filter((d) => d.toLowerCase().includes(head)).slice(0, 5) : [];
      throw new Error(`Unknown Playwright device '${name}'${close.length ? `; close matches: ${close.join(", ")}` : ""}`);
    }
    const { defaultBrowserType: _ignored, ...rest } = profile;
    base = rest;
  }
  const parsed = parseWebViewport(viewport);
  return { ...base, viewport: parsed || base.viewport || { width: 1280, height: 900 } };
}

// Conservative "the page answered 200 but is an unavailable shell" phrases (outbound links to
// social platforms that never 404). Precision over recall: only unmistakable copy matches.
export function webUnavailableShellPhrase(html) {
  const text = String(html || "").slice(0, 120_000);
  const match = /(this content isn'?t available|content (?:is )?(?:currently )?unavailable|this page isn'?t available|page (?:can'?t|cannot) be found|page not found|isn'?t available right now)/i.exec(text);
  return match ? match[1] : null;
}

const DEFAULT_CUSTOMER_AVATAR_SVG = "data:image/svg+xml;utf8," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#3b82f6"/><stop offset="100%" stop-color="#1d4ed8"/></linearGradient></defs><rect width="96" height="96" rx="48" fill="url(#bg)"/><circle cx="48" cy="37" r="17" fill="#fde6d2"/><path d="M22 86c3-17 14-26 26-26s23 9 26 26" fill="#0f172a"/><path d="M31 35c1-12 8-18 17-18 10 0 17 7 18 19-4-6-10-8-18-8-7 0-13 2-17 7z" fill="#1e293b"/></svg>`
);

// A headed Playwright browser does not move the host OS pointer when locator.click() runs. In
// explicit watch mode (or live customer-visit recordings), draw a crisp pointer with the
// visiting customer's profile picture hovering above it and a tap ripple on every click.
// The UI lives in a closed shadow root, ignores pointer events, and is hidden from evidence
// screenshots; it therefore cannot become an app control or alter detector input.
export async function installWebWatchUi(context, { customer = null } = {}) {
  const initialCustomer = customer ? {
    name: String(customer.name || "Tapp"),
    role: String(customer.role || ""),
    avatarUrl: String(customer.avatarUrl || DEFAULT_CUSTOMER_AVATAR_SVG),
    accent: String(customer.accent || "#3b82f6"),
  } : {
    name: "Tapp",
    role: "",
    avatarUrl: DEFAULT_CUSTOMER_AVATAR_SVG,
    accent: "#3b82f6",
  };
  await context.addInitScript((initCustomer) => {
    const stateKey = Symbol.for("tapp.watchUi");
    const ensure = () => {
      if (window[stateKey]?.host?.isConnected) return window[stateKey];
      const host = document.createElement("div");
      host.setAttribute("data-tapp-watch-ui", "");
      host.setAttribute("aria-hidden", "true");
      Object.assign(host.style, {
        position: "fixed",
        inset: "0",
        zIndex: "2147483647",
        pointerEvents: "none",
      });
      const shadow = host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = `
        .rig { position: fixed; left: 60px; top: 90px; pointer-events: none;
          transition: left 420ms cubic-bezier(.22,1,.36,1), top 420ms cubic-bezier(.22,1,.36,1); }
        .cursor { position: relative; width: 28px; height: 34px;
          filter: drop-shadow(0 4px 6px rgba(0,0,0,.45));
          transform: rotate(-6deg); transform-origin: 2px 2px;
          transition: transform 110ms ease; }
        .rig.clicking .cursor { transform: rotate(-6deg) scale(0.84); }
        .cursor::before { content: ""; display: block; width: 100%; height: 100%; background: #0b1120;
          clip-path: polygon(0 0, 0 88%, 25% 67%, 39% 100%, 53% 93%, 39% 61%, 70% 61%); }
        .cursor::after { content: ""; position: absolute; inset: 2.5px 3.5px 4.5px 2.5px; background: #ffffff;
          clip-path: polygon(0 0, 0 79%, 25% 59%, 40% 91%, 46% 88%, 32% 55%, 60% 55%); }
        .avatar-wrap { position: absolute; left: 18px; top: -54px; display: flex; align-items: center; gap: 9px;
          padding: 4px 12px 4px 4px; border-radius: 999px;
          background: rgba(15, 23, 42, .94); color: #f8fafc;
          border: 2px solid var(--accent, #3b82f6);
          box-shadow: 0 10px 26px rgba(0,0,0,.38);
          white-space: nowrap;
          font: 600 13px/1.25 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
        .avatar-img { width: 42px; height: 42px; border-radius: 50%; object-fit: cover; flex: none;
          border: 2px solid rgba(255,255,255,.92); background: #1e293b; }
        .avatar-meta { display: flex; flex-direction: column; gap: 1px; }
        .avatar-name { font-size: 13px; font-weight: 700; color: #fff; }
        .avatar-act { font-size: 11.5px; font-weight: 500; color: #93c5fd; max-width: 220px;
          overflow: hidden; text-overflow: ellipsis; }
        .ripple { position: fixed; width: 22px; height: 22px; margin-left: -11px; margin-top: -11px;
          border-radius: 50%; border: 3px solid var(--accent, #3b82f6);
          background: rgba(59, 130, 246, .24);
          pointer-events: none; animation: tappRipple 520ms cubic-bezier(.16,1,.3,1) forwards; }
        @keyframes tappRipple {
          0% { transform: scale(0.45); opacity: 1; }
          100% { transform: scale(3.1); opacity: 0; }
        }
        .hud { position: fixed; top: 14px; right: 14px; max-width: min(420px, calc(100vw - 28px));
          box-sizing: border-box; padding: 8px 13px; border-radius: 999px; color: white;
          background: rgba(15,23,42,.9); border: 1px solid rgba(255,255,255,.14);
          box-shadow: 0 5px 18px rgba(0,0,0,.24); display: flex; align-items: center; gap: 8px;
          font: 600 12.5px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: #34d399; flex: none; }
        .brand { color: #93c5fd; }
      `;
      const rig = document.createElement("div");
      rig.className = "rig";
      rig.style.setProperty("--accent", initCustomer.accent || "#3b82f6");
      const cursor = document.createElement("div");
      cursor.className = "cursor";
      const avatarWrap = document.createElement("div");
      avatarWrap.className = "avatar-wrap";
      const avatarImg = document.createElement("img");
      avatarImg.className = "avatar-img";
      avatarImg.src = initCustomer.avatarUrl;
      avatarImg.alt = initCustomer.name;
      const avatarMeta = document.createElement("div");
      avatarMeta.className = "avatar-meta";
      const avatarName = document.createElement("span");
      avatarName.className = "avatar-name";
      avatarName.textContent = initCustomer.role ? `${initCustomer.name} · ${initCustomer.role}` : initCustomer.name;
      const avatarAct = document.createElement("span");
      avatarAct.className = "avatar-act";
      avatarAct.textContent = "Browsing…";
      avatarMeta.append(avatarName, avatarAct);
      avatarWrap.append(avatarImg, avatarMeta);
      rig.append(avatarWrap, cursor);

      const hud = document.createElement("div");
      hud.className = "hud";
      const dot = document.createElement("span");
      dot.className = "dot";
      const hudText = document.createElement("span");
      hud.append(dot, hudText);

      shadow.append(style, rig, hud);
      (document.documentElement || document).appendChild(host);
      const state = { host, shadow, rig, cursor, avatarWrap, avatarImg, avatarName, avatarAct, hud, hudText, customer: { ...initCustomer } };
      Object.defineProperty(window, stateKey, { value: state, configurable: true });
      return state;
    };
    Object.defineProperty(window, "__tappShowWatchAction", {
      configurable: true,
      value: ({ x, y, action, target, click = false, customer = null }) => {
        const state = ensure();
        state.host.style.display = "block";
        if (customer) {
          state.customer = { ...state.customer, ...customer };
          if (customer.avatarUrl) state.avatarImg.src = customer.avatarUrl;
          if (customer.accent) state.rig.style.setProperty("--accent", customer.accent);
          state.avatarName.textContent = state.customer.role ? `${state.customer.name} · ${state.customer.role}` : state.customer.name;
        }
        let cx = null;
        let cy = null;
        if (Number.isFinite(x) && Number.isFinite(y)) {
          cx = Math.max(8, Math.min(window.innerWidth - 28, x));
          cy = Math.max(64, Math.min(window.innerHeight - 34, y));
          state.rig.style.left = `${cx}px`;
          state.rig.style.top = `${cy}px`;
          // Keep the floating avatar pill inside the viewport near the right/top edges
          state.avatarWrap.style.left = cx > window.innerWidth - 310 ? "-250px" : "18px";
          state.avatarWrap.style.top = cy < 90 ? "32px" : "-54px";
        }
        const summary = `${action}${target ? ` · ${target}` : ""}`;
        state.avatarAct.textContent = summary;
        state.hudText.replaceChildren();
        const brand = document.createElement("span");
        brand.className = "brand";
        brand.textContent = `${state.customer.name} `;
        state.hudText.append(brand, document.createTextNode(summary));
        if (click && cx !== null && cy !== null) {
          state.rig.classList.add("clicking");
          setTimeout(() => state.rig.classList.remove("clicking"), 200);
          const rip = document.createElement("div");
          rip.className = "ripple";
          rip.style.left = `${cx}px`;
          rip.style.top = `${cy}px`;
          rip.style.setProperty("--accent", state.customer.accent || "#3b82f6");
          state.shadow.appendChild(rip);
          setTimeout(() => rip.remove(), 560);
        }
      },
    });
    Object.defineProperty(window, "__tappSetWatchUiVisible", {
      configurable: true,
      value: (visible) => {
        if (window[stateKey]?.host) window[stateKey].host.style.display = visible ? "block" : "none";
      },
    });
  }, initialCustomer);
}

export async function showWebWatchAction(page, { locator = null, x: explicitX = null, y: explicitY = null, action = "Exploring", target = "", click = false, customer = null, moveMs = 440, clickMs = 240 } = {}) {
  let x = Number.isFinite(explicitX) ? explicitX : 64;
  let y = Number.isFinite(explicitY) ? explicitY : 96;
  if (locator) {
    await locator.scrollIntoViewIfNeeded().catch(() => {});
    const box = await locator.boundingBox().catch(() => null);
    if (box) {
      x = box.x + box.width / 2;
      y = box.y + box.height / 2;
    }
  }
  await page.evaluate(({ x, y, action, target, customer }) => {
    window.__tappShowWatchAction?.({ x, y, action, target, click: false, customer });
  }, { x, y, action, target, customer }).catch(() => {});
  await page.waitForTimeout(moveMs).catch(() => {});
  if (click || /^(tap|click)$/i.test(action)) {
    await page.evaluate(({ x, y, action, target, customer }) => {
      window.__tappShowWatchAction?.({ x, y, action, target, click: true, customer });
    }, { x, y, action, target, customer }).catch(() => {});
    await page.waitForTimeout(clickMs).catch(() => {});
  }
}

async function screenshotWithoutWebWatchUi(page, options, watch) {
  if (!watch) return page.screenshot(options);
  await page.evaluate(() => window.__tappSetWatchUiVisible?.(false)).catch(() => {});
  try {
    return await page.screenshot(options);
  } finally {
    await page.evaluate(() => window.__tappSetWatchUiVisible?.(true)).catch(() => {});
  }
}

// Focused one-screen inspection for the agent-facing `tapp open <url>` and `tapp tree <url>`
// commands. This deliberately does no exploration or judgment; it opens exactly one page,
// captures the visible semantic controls, and optionally takes one screenshot.
export const PAGE_TEXT_LIMIT = 12_000;

/**
 * Scroll a page that loads as you go until it stops growing, so a snapshot sees more than the
 * first screen. The page's own scrolling container is used, not the window: an app that scrolls
 * an inner div (Notion, most dashboards) ignores window scrolling entirely.
 *
 * Bounded twice over — a number of passes and a deadline — because an infinite feed never stops
 * growing. It says which bound ended it, so a caller never claims to have seen the whole page.
 */
export async function scrollUntilSettled(page, { maxScrolls = 25, timeoutMs = 20_000, settleMs = 350 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let passes = 0;
  let lastHeight = -1;
  while (passes < maxScrolls && Date.now() < deadline) {
    const height = await page.evaluate(() => {
      // The tallest thing that actually scrolls — the window, or an inner container.
      const scrollers = [document.scrollingElement, ...document.querySelectorAll("div, main, section, [role=main]")]
        .filter((element) => element && element.scrollHeight > element.clientHeight + 40);
      const target = scrollers.sort((left, right) => right.scrollHeight - left.scrollHeight)[0];
      if (!target) return 0;
      target.scrollTop = target.scrollHeight;
      return target.scrollHeight;
    }).catch(() => 0);
    passes += 1;
    if (!height || height === lastHeight) return { passes, complete: true, stoppedBy: "settled" };
    lastHeight = height;
    await page.waitForTimeout(settleMs);
    await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});
  }
  // Still growing when the bound was reached: say so rather than imply the page ended.
  return { passes, complete: false, stoppedBy: passes >= maxScrolls ? "max-scrolls" : "timeout" };
}

export async function inspectWebPage({ url, timeoutMs = NAV_TIMEOUT_MS, screenshot = true, tapText = "", waitForText = "", device = "", viewport = "", fullPage = false, text = false, scroll = false }) {
  let target;
  try { target = new URL(url); }
  catch { throw new Error("Web inspection needs a valid http(s) URL"); }
  if (!/^https?:$/.test(target.protocol)) throw new Error("Web inspection needs a valid http(s) URL");

  const { chromium, devices } = await loadPlaywright();
  const browser = await launchWebBrowser(chromium, webBrowserLaunchOptions());
  try {
    const context = await browser.newContext(webContextOptions({ device, viewport, devices }));
    const page = await context.newPage();
    const boundedTimeout = Math.max(1000, Math.min(60_000, Number(timeoutMs) || NAV_TIMEOUT_MS));
    page.setDefaultTimeout(boundedTimeout);
    const response = await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: boundedTimeout });
    if (response && response.status() >= 400) throw new Error(`Could not open ${target.href}: HTTP ${response.status()}`);
    let stability = await waitForWebStability(page, { timeoutMs: Math.min(5_000, boundedTimeout) });
    if (tapText) {
      await tapWebText(page, tapText, boundedTimeout);
      stability = await waitForWebStability(page, { timeoutMs: Math.min(5_000, boundedTimeout) });
    }
    if (waitForText) {
      const requested = String(waitForText).trim();
      try {
        await page.getByText(requested, { exact: false }).first().waitFor({ state: "visible", timeout: boundedTimeout });
      } catch {
        // The timeout is exactly when the screenshot matters most (field issue #22): the page
        // may have rendered an error state. Capture what IS there and hand it to the caller.
        const error = new Error(`Timed out waiting for visible text “${requested}”`);
        error.timeoutEvidence = {
          image: screenshot ? await page.screenshot({ type: "png", fullPage: !!fullPage }).catch(() => null) : null,
          visible: await page.locator("body").innerText({ timeout: 1000 })
            .then((text) => [...new Set(String(text).split(/\n+/).map((l) => l.trim()).filter((l) => l.length >= 2 && l.length <= 60))].slice(0, 8))
            .catch(() => []),
          url: page.url(),
        };
        throw error;
      }
      stability = await waitForWebStability(page, { timeoutMs: Math.min(5_000, boundedTimeout) });
    }
    // A page that loads as you scroll shows one screen's worth until something scrolls it
    // (reported 2026-12-06). Do that first, so the controls and the text below see all of it.
    const scrolled = scroll ? await scrollUntilSettled(page) : null;
    const observed = await page.evaluate(() => {
      const visible = (element) => element.offsetParent !== null;
      // A control's name is what a screen reader would read: ALL descendant text, shadow roots
      // included, with spaces between the pieces. Custom card buttons render their title/price
      // inside nested divs (or a shadow root) — plain textContent ran the pieces together and
      // came back empty for shadow DOM, so `assert_exists: "$2,000"` had nothing to match
      // (field issue #19).
      const accessibleText = (node) => {
        let out = "";
        for (const child of (node.shadowRoot || node).childNodes) {
          if (child.nodeType === Node.TEXT_NODE) out += child.textContent + " ";
          else if (child.nodeType === Node.ELEMENT_NODE) out += accessibleText(child) + " ";
        }
        return out;
      };
      const controls = [...document.querySelectorAll("button, a[href], input, textarea, select, summary, [role=button], [role=tab], [role=checkbox], [role=switch]")]
        .filter((element) => element.type !== "hidden" && visible(element))
        .slice(0, 80)
        .map((element) => {
          const tag = element.tagName.toLowerCase();
          const field = ["input", "textarea", "select"].includes(tag);
          const secure = element.type === "password";
          const role = element.getAttribute("role") || (tag === "a" ? "link" : tag === "button" || tag === "summary" ? "button" : "");
          const label = (element.labels?.[0]?.textContent || element.getAttribute("aria-label") || accessibleText(element).replace(/\s+/g, " ").trim() || element.placeholder || element.name || element.id || "").trim().slice(0, 120);
          const box = element.getBoundingClientRect();
          return {
            // `type` stays faithful so an agent follows links and presses buttons, not vice versa.
            type: field ? (secure ? "SecureTextField" : "TextField") : tag === "a" ? "Link" : "Button",
            role,
            label,
            identifier: element.id || element.getAttribute("data-testid") || element.getAttribute("aria-label") || "",
            isEnabled: !element.disabled && element.getAttribute("aria-disabled") !== "true",
            hittable: true,
            secure,
            rect: { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) },
          };
        })
        .filter((control) => control.label || control.identifier);
      return {
        heading: (() => {
        // The same definition the flow runner uses when it checks a screen: the first h1 a
        // person can actually see. A sign-in headline left hidden in the DOM used to go on
        // naming every later screen, and the replay could never agree.
        const shown = (el) => {
          if (!el.getClientRects().length) return false;
          const style = getComputedStyle(el);
          return style.visibility !== "hidden" && style.display !== "none";
        };
        const h1 = Array.from(document.querySelectorAll("h1")).find(shown);
        return (h1 ? h1.innerText || h1.textContent || "" : "").replace(/\s+/g, " ").trim();
      })(),
        title: document.title.trim(),
        controls,
      };
    });
    const image = screenshot ? await page.screenshot({ type: "png", fullPage: !!fullPage }) : null;
    // What the page SAYS, when that is what was asked for. `elements` stays what it has always
    // been — the things you can act on — because flows, the UI map and the Studio read it that
    // way; prose would change its meaning. This is the same `body.innerText` the flow runner's
    // assert_text and the read-only audit already take, offered at the altitude an agent asks:
    // "see it" (screenshot), "what can I act on" (--tree), "what does it say" (--text).
    const pageText = text ? await readPageText(page) : null;
    return {
      url: page.url(),
      screenTitle: webScreenTitle(observed, target.pathname || target.href),
      elements: observed.controls,
      ...(pageText ? { text: pageText.text, textTruncated: pageText.truncated, headings: pageText.headings } : {}),
      ...(scrolled ? { scrolled } : {}),
      image,
      settled: stability.settled,
      busy: stability.busy,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * The visible text of a page, plus its headings with their levels so an agent can see the shape
 * of what it is reading. Hidden nodes are excluded by `innerText`, which is the point: this is
 * what a person sees, not what the DOM holds.
 */
export async function readPageText(page, { limit = PAGE_TEXT_LIMIT } = {}) {
  const read = await page.evaluate(() => {
    const shown = (el) => {
      if (!el.getClientRects().length) return false;
      const style = getComputedStyle(el);
      return style.visibility !== "hidden" && style.display !== "none";
    };
    const headings = Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6"))
      .filter(shown)
      .map((el) => ({ level: Number(el.tagName.slice(1)), text: (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim() }))
      .filter((heading) => heading.text)
      .slice(0, 200);
    return { text: (document.body?.innerText || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim(), headings };
  }).catch(() => ({ text: "", headings: [] }));
  return { text: read.text.slice(0, limit), truncated: read.text.length > limit, headings: read.headings };
}

export function normalizeWebSeedRoutes(url, routes, limit = 5) {
  const origin = new URL(url);
  const boundedLimit = Math.max(0, Math.min(10, Number(limit) || 0));
  if (boundedLimit === 0) return [];
  const startKey = origin.pathname.replace(/\/+$/, "") + origin.search || "/";
  const normalized = [];
  for (const raw of routes || []) {
    const value = typeof raw === "string" ? raw : raw?.path;
    if (!value) continue;
    let route;
    try { route = new URL(value, origin); } catch { continue; }
    if (route.origin !== origin.origin || !/^https?:$/.test(route.protocol)) continue;
    const key = route.pathname.replace(/\/+$/, "") + route.search || "/";
    if (!normalized.includes(key) && key !== startKey) normalized.push(key);
    if (normalized.length >= boundedLimit) break;
  }
  return normalized;
}

export function webScreenRole(screen, inputs = []) {
  const name = String(screen || "").toLowerCase();
  if (inputs.some((input) => input.secure) || /sign ?in|log ?in/.test(name)) return "login";
  if (/checkout|payment|purchase/.test(name)) return "checkout";
  if (/message|chat|conversation/.test(name)) return "messaging";
  if (/settings|preference/.test(name)) return "settings";
  if (/feed|list|catalog|search|home/.test(name)) return "list";
  if (inputs.length) return "form";
  return "screen";
}

export function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "page";
}

export function normalizeWebSeedTargets(seedTargets = [], limit = 5) {
  const maximum = Math.max(0, Math.min(5, Number(limit) || 0));
  if (!maximum || !Array.isArray(seedTargets)) return [];
  const result = [];
  const ids = new Set();
  for (const target of seedTargets) {
    if (target?.platform !== "web" || target?.status !== "planned" || target?.navigation?.status !== "replayable" || typeof target.id !== "string" || !target.id || ids.has(target.id)) continue;
    const navigation = target.navigation;
    if (navigation.mode === "route") {
      if (typeof navigation.route !== "string" || !navigation.route.startsWith("/")) continue;
    } else if (navigation.mode === "ui-map-path") {
      if (!Array.isArray(navigation.steps) || navigation.steps.length > 8 || navigation.steps.some((step) =>
        !["tap", "back"].includes(step?.action?.type) || typeof step?.action?.target !== "string" || !step.action.target)) continue;
    } else continue;
    ids.add(target.id);
    result.push(structuredClone(target));
    if (result.length >= maximum) break;
  }
  return result;
}

export async function exploreWeb({ url, maxActions = 40, timeoutSec = 300, outDir, testEmail = "", testPassword = "", seedRoutes = [], seedTargets = [], watch = false, onProgress, device = "", viewport = "", interactive = false, inputResponsePath = "", inputWaitSec = 120, storageStatePath = "", onSessionSaved = null }) {
  const start = new URL(url);
  if (!/^https?:$/.test(start.protocol)) throw new Error("url must be http(s)");
  fs.mkdirSync(outDir, { recursive: true });
  const markersPath = path.join(outDir, "ocqa-markers.txt");
  const markersFd = fs.openSync(markersPath, "w");
  const emit = (kind, payload) => fs.writeSync(markersFd, `OCQA_${kind}:${JSON.stringify(payload)}\n`);
  const startedAtMs = Date.now();
  const emitAction = (payload) => {
    emit("ACTION", { t: Date.now() - startedAtMs, ...payload });
    narrate(payload.narrative || `${payload.type} ${payload.target}`, { screen: payload.screen });
  };
  // Live narration for hosts that render a transcript (Studio chat). Counts stay on the
  // regular progress tick; this carries what the action was and, on a new state, its screenshot.
  const narrate = (narrative, extra = {}) => {
    if (!onProgress) return;
    try { onProgress({ action: actions, max: maxActions, states: screenCount, narrative, ...extra }); } catch {}
  };

  const { chromium, devices } = await loadPlaywright();
  const browser = await launchWebBrowser(chromium, webBrowserLaunchOptions(process.env, { watch }));
  const captureProfile = webContextOptions({ device, viewport, devices });
  // Evidence is only comparable when the capture conditions are on record: a desktop run and a
  // phone run legitimately disagree about which nav links exist, and a baseline diff across
  // them must be able to say so instead of reporting "resolved".
  emit("CONTEXT", { ...(String(device || "").trim() ? { device: String(device).trim() } : {}), viewport: captureProfile.viewport, deviceScaleFactor: captureProfile.deviceScaleFactor ?? 1 });
  // Playwright records natively (no ffmpeg transcode needed, unlike simctl's .mov output) —
  // written to a Playwright-chosen filename in outDir, finalized only on context.close().
  // The video and the markers have to share a clock, or a state's frame cannot be found without
  // searching the whole recording. Record where the capture begins relative to the marker
  // timebase; every STATE below carries the same `t`, so a frame is a seek.
  const recordingStartedMs = Date.now() - startedAtMs;
  // A stored session means the run starts inside the application instead of at its door. The
  // file is a temp copy written by the actor store; remove it as soon as the context has it.
  const storageState = storageStatePath && fs.existsSync(storageStatePath) ? storageStatePath : undefined;
  const context = await browser.newContext({ ...captureProfile, ...(storageState ? { storageState } : {}), recordVideo: { dir: outDir, size: captureProfile.viewport } });
  const startedSignedIn = !!storageState;
  if (storageState) { try { fs.rmSync(storageState, { force: true }); } catch { /* best effort */ } }
  // After a sign-in works, hand the session back so it can be kept for next time.
  const keepSession = async (why) => {
    if (!onSessionSaved) return;
    try { await onSessionSaved(await context.storageState(), why); } catch { /* keeping the session is never allowed to fail the run */ }
  };
  emit("RECORDING", { file: "exploration.webm", startsAtMs: recordingStartedMs, fps: 25 });
  await installWebListenerTracking(context);
  if (watch) await installWebWatchUi(context);
  const page = await context.newPage();
  page.setDefaultTimeout(NAV_TIMEOUT_MS);
  const tapEffects = watchTapEffects(page);

  const deadline = Date.now() + timeoutSec * 1000;
  const issues = []; // emitted immediately; kept for counting only
  // Things a person would notice and not like, asked once per route (page-observations.js). They
  // carry category "polish" so a reader can tell them from defects.
  const observedRoutes = new Set();
  const observation = (o, screen) => {
    issues.push(o.type);
    emit("ISSUE", { t: Date.now() - startedAtMs, type: o.type, severity: o.severity, category: "polish", title: o.title, screen, ...(o.target ? { target: o.target } : {}), url: page.url() });
  };
  const issue = (type, severity, title, screen, target, sourceUrl, evidence) => {
    issues.push(type);
    // Findings belong to the page that CARRIED the defect. Async detectors default to the
    // current page; the post-crawl outbound audit passes the link's source page explicitly so
    // a bad footer link is never attributed to whatever page happened to be visited last.
    const pageUrl = sourceUrl || page.url();
    emit("ISSUE", { t: Date.now() - startedAtMs, type, severity, title, screen, ...(target ? { target } : {}), ...(pageUrl && pageUrl !== "about:blank" ? { url: pageUrl } : {}), ...(evidence ? { evidence } : {}) });
  };

  // Async defect listeners: attribute to whatever screen is current when they fire.
  let currentScreen = start.pathname;
  let lastActionTarget = "";
  page.on("pageerror", (err) => issue("js_exception", "high", `Uncaught JS exception: ${String(err.message || err).slice(0, 120)}`, currentScreen));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const txt = String(msg.text() || "").replace(/\s+/g, " ").trim().slice(0, 120);
      if (txt && !/Failed to load resource|status of 4\d\d|status of 5\d\d/i.test(txt)) {
        issue("console_error", "medium", `Console error: ${txt}`, currentScreen);
      }
    }
  });
  page.on("response", (res) => {
    try {
      const u = new URL(res.url());
      if (u.origin !== start.origin) return;
      const method = res.request().method();
      if (res.status() >= 500) issue("network_error", "high", `${res.status()} from ${u.pathname.slice(0, 80)}`, currentScreen);
      else if (res.status() === 404 && res.request().resourceType() !== "document") {
        issue("missing_asset", "medium", `404 asset: ${u.pathname.slice(0, 80)}`, currentScreen, u.pathname);
      } else if (res.status() >= 400 && res.status() < 500 && !["GET", "HEAD", "OPTIONS"].includes(method)) {
        issue("api_error", "medium", `${method} ${u.pathname.slice(0, 80)} → ${res.status()}`, currentScreen, u.pathname);
      }
    } catch {}
  });
  page.on("requestfailed", (req) => {
    try {
      const u = new URL(req.url());
      if (u.origin !== start.origin) return;
      const errorText = req.failure()?.errorText || "?";
      if (!shouldReportWebRequestFailure(errorText)) return;
      issue("network_error", "medium", `Request failed: ${u.pathname.slice(0, 80)} (${errorText})`, currentScreen, u.pathname);
    } catch {}
  });

  const visited = new Set(); // screen keys (pathname+search)
  const normalizedSeeds = normalizeWebSeedRoutes(url, seedRoutes);
  const normalizedTargets = normalizeWebSeedTargets(seedTargets);
  const targetRoutes = new Set(normalizedTargets.filter((target) => target.navigation.mode === "route").map((target) => target.navigation.route));
  const frontier = [
    { target: start.pathname + start.search, action: start.pathname + start.search, fromScreen: null },
    ...normalizedTargets.map((target) => target.navigation.mode === "route"
      ? { target: target.navigation.route, action: `PR target ${target.navigation.route}`, fromScreen: null, prTarget: true, targetId: target.id }
      : { target: start.pathname + start.search, visitKey: `pr-path:${target.id}`, action: `PR target ${target.node.name}`, fromScreen: null, prTarget: true, targetId: target.id, pathTarget: target }),
    ...normalizedSeeds.filter((target) => !targetRoutes.has(target)).map((target) => ({ target, action: `PR target ${target}`, fromScreen: null, prTarget: true })),
  ];
  const screenshotFor = new Map();
  const placeholderLinksSeen = new Set();
  const missingAnchorsSeen = new Set();
  const outboundLinks = new Map(); // href → { label, screen }
  const mailtoLinks = new Map(); // address → { screen }
  const outbound = { total: 0, checked: 0, mailtos: 0 };
  let probeCapHit = false;
  let actions = 0;
  let screenCount = 0;
  // A marker as well as a line, so a journey kept from this run knows it began inside and
  // replays from the same saved session rather than at a sign-in it never saw.
  if (startedSignedIn) emitAction({ type: "session", target: "saved session", narrative: "Starting signed in from the saved session" });
  // Which distinct on-screen states each route has produced, so one route cannot mint states
  // without limit when something on it never settles.
  const signaturesByRoute = new Map();
  let lastScreen = null;
  let pendingNavigation = null;
  let loginTried = false;
  // TM-1500: sign back in when the session is lost mid-run, a few times at most. A crawler that
  // followed /logout (or met a session timeout) used to spend the rest of its budget on the empty
  // login form: 71 presses of "Sign in", 6 screens in 150 actions, on a project-board app.
  let signedInOnce = false;
  let reSignIns = 0;
  const MAX_RE_SIGN_INS = 3;
  // A control already pressed on a screen with this name. Many URLs that all redirect to the same
  // login page are one screen, not seventy.
  const pressedOnScreen = new Set();
  // Field name -> screens it was typed on (shouldTypeField).
  const typedFields = new Map();
  // How many links differing only in sort/order/page parameters have been queued per base URL.
  const variantsQueued = new Map();

  const screenKey = () => {
    const u = new URL(page.url());
    return u.pathname.replace(/\/+$/, "") + u.search || "/";
  };

  // Read the page's state and emit OCQA_STATE — the web analog of the a11y snapshot.
  async function observe() {
    const info = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll("input, textarea, select")]
        .filter((el) => el.type !== "hidden" && el.offsetParent !== null)
        .slice(0, 12)
        .map((el) => ({
          label: (el.labels?.[0]?.textContent || el.placeholder || el.name || el.id || "").trim().slice(0, 60),
          secure: el.type === "password",
        }))
        .filter((f) => f.label);
      const controls = [...document.querySelectorAll("button, a[href], input, textarea, select, summary, [role=button], [role=tab], [role=checkbox], [role=switch]")]
        .filter((el) => el.type !== "hidden" && el.offsetParent !== null)
        .slice(0, 60)
        .map((el) => {
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute("role") || (tag === "a" ? "link" : tag === "button" || tag === "summary" ? "button" : "");
          const field = ["input", "textarea", "select"].includes(tag);
          const secure = el.type === "password";
          const label = (el.labels?.[0]?.textContent || el.getAttribute("aria-label") || el.textContent || el.placeholder || el.name || el.id || "").trim().slice(0, 120);
          return {
            kind: field ? (secure ? "secureField" : "field") : role || "control",
            role,
            label,
            id: el.id || "",
            cssId: el.id || "",
            testId: el.getAttribute("data-testid") || "",
            accessibilityId: el.getAttribute("aria-label") || "",
            secure,
            enabled: !el.disabled && el.getAttribute("aria-disabled") !== "true",
            hittable: true,
          };
        })
        .filter((control) => control.label || control.id || control.testId);
      return {
        heading: (() => {
        // The same definition the flow runner uses when it checks a screen: the first h1 a
        // person can actually see. A sign-in headline left hidden in the DOM used to go on
        // naming every later screen, and the replay could never agree.
        const shown = (el) => {
          if (!el.getClientRects().length) return false;
          const style = getComputedStyle(el);
          return style.visibility !== "hidden" && style.display !== "none";
        };
        const h1 = Array.from(document.querySelectorAll("h1")).find(shown);
        return (h1 ? h1.innerText || h1.textContent || "" : "").replace(/\s+/g, " ").trim();
      })(),
        title: document.title.trim(),
        controlCount: document.querySelectorAll("a[href], button, [role=button], input, select, textarea").length,
        textLen: (document.body?.innerText || "").trim().length,
        visualContentCount: [...document.querySelectorAll("img, picture, video, canvas, svg, iframe, object, embed")]
          .filter((el) => {
            const style = window.getComputedStyle(el);
            return style.visibility !== "hidden" && style.display !== "none" && el.getClientRects().length > 0;
          }).length,
        alertText: [...document.querySelectorAll("[role=alert], [aria-live=assertive]")]
          .map((el) => el.textContent.trim()).filter(Boolean).join(" ").slice(0, 120),
        errorCandidateTexts: [...document.querySelectorAll("h1, h2, h3, p, [data-error], [data-testid*=error i]")]
          .filter((el) => el.offsetParent !== null)
          .map((el) => (el.textContent || "").trim().slice(0, 240))
          .filter(Boolean)
          .slice(0, 40),
        busy: [...document.querySelectorAll("[aria-busy=true], [role=progressbar], .loading, .spinner, [class*=loading i], [class*=spinner i]")]
          .some((el) => {
            const style = window.getComputedStyle(el);
            return style.visibility !== "hidden" && style.display !== "none" && el.getClientRects().length > 0;
          }) || [...document.querySelectorAll("h1, h2, h3, p, [role=status]")]
          .filter((el) => el.offsetParent !== null)
          .map((el) => (el.textContent || "").trim())
          .some((text) => /^(loading|fetching|please wait|preparing|connecting)(?:[.…!]*|\s.*)$/i.test(text)),
        placeholderLinks: [...document.querySelectorAll("a[href]")]
          .filter((el) => el.offsetParent !== null)
          .map((el, index) => {
            const listenerKey = Symbol.for("tapp.clickListeners");
            const dataHandler = [...el.attributes]
              .some((attribute) => /^data-(action|toggle|target|modal|waitlist)(?:-|$)/i.test(attribute.name));
            const svgPath = el.querySelector("svg path")?.getAttribute("d") || "";
            return {
              rawHref: el.getAttribute("href") || "",
              label: (el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 100),
              handlerHint: el.getAttribute("role") === "button"
                || el.hasAttribute("onclick")
                || typeof el.onclick === "function"
                || !!el[listenerKey]?.size
                || el.hasAttribute("aria-controls")
                || dataHandler,
              fingerprint: el.id || el.getAttribute("data-testid") || svgPath.slice(0, 80) || `link-${index + 1}`,
            };
          }),
        missingAnchors: [...document.querySelectorAll('a[href^="#"]')]
          .filter((el) => el.offsetParent !== null)
          .map((el) => el.getAttribute("href") || "")
          .filter((href) => href.length > 1)
          .filter((href) => {
            const id = decodeURIComponent(href.slice(1));
            try {
              const esc = window.CSS && CSS.escape ? CSS.escape(id) : id;
              return !document.getElementById(id) && !document.querySelector(`a[name="${esc}"]`);
            } catch { return !document.getElementById(id); }
          })
          .slice(0, 20),
        inputs,
        controls,
      };
    }).catch(() => null);
    if (!info) return null;

    const key = screenKey();
    const screen = webScreenTitle(info, key);
    // A modal, drawer, tab or wizard step rarely changes the heading, so identity also carries
    // what is on screen. Past MAX_STATES_PER_ROUTE distinct signatures a route stops splitting:
    // something on it is non-deterministic and would otherwise mint states forever.
    const signature = webStateSignature(info);
    const seenHere = signaturesByRoute.get(key) || new Set();
    if (signature && seenHere.size < MAX_STATES_PER_ROUTE) {
      seenHere.add(signature);
      signaturesByRoute.set(key, seenHere);
    }
    const splitting = signature && (seenHere.has(signature) || seenHere.size < MAX_STATES_PER_ROUTE);
    const evidenceKey = splitting ? `${key}::${screen}::${signature}` : `${key}::${screen}`;
    currentScreen = screen;
    emit("STATE", { t: Date.now() - startedAtMs, screen, url: key, ...(signature ? { signature } : {}), elements: info.controlCount, role: webScreenRole(screen, info.inputs), controls: info.controls, inputs: info.inputs, settled: !info.busy });
    if (!observedRoutes.has(key) && observedRoutes.size < 8) {
      observedRoutes.add(key);
      const { collectPageObservations, observationFindings } = await import("./page-observations.js");
      for (const found of observationFindings(await collectPageObservations(page, { phone: null }))) observation(found, screen);
    }
    const completedNavigation = pendingNavigation;
    const transitionFrom = webTransitionOrigin(completedNavigation, lastScreen);
    const transitionAction = completedNavigation?.action || lastActionTarget;
    if (transitionFrom && transitionFrom !== screen) emit("TRANSITION", { from: transitionFrom, to: screen, ...(transitionAction ? { action: transitionAction } : {}) });
    pendingNavigation = null;
    if (lastScreen !== screen) lastActionTarget = "";
    lastScreen = screen;
    if (completedNavigation?.prTarget) emit("PR_TARGET", { ...(completedNavigation.targetId ? { targetId: completedNavigation.targetId } : {}), route: completedNavigation.target, status: "observed", screen });

    const busyRouteEntry = !info.busy
      ? [...screenshotFor.entries()].find(([, value]) => value.route === key && value.busy)
      : null;
    const existingKey = screenshotFor.has(evidenceKey) ? evidenceKey : busyRouteEntry?.[0];
    const existingScreenshot = existingKey ? screenshotFor.get(existingKey) : null;
    const shouldCapture = !existingScreenshot || (existingScreenshot.busy && !info.busy);
    if (shouldCapture) {
      const screenshotPath = existingScreenshot?.path || path.join(outDir, `state_${screenshotFor.size + 1}_${slug(screen)}.png`);
      if (existingKey && existingKey !== evidenceKey) screenshotFor.delete(existingKey);
      screenshotFor.set(evidenceKey, { path: screenshotPath, busy: info.busy, route: key });
      screenCount = screenshotFor.size;
      await screenshotWithoutWebWatchUi(page, { path: screenshotPath }, watch).catch(() => {});
      narrate(existingScreenshot ? `Settled on ${screen}` : `Reached ${screen}`, { screen, screenshot: screenshotPath });
      // Deterministic per-page detectors run once per distinct screen.
      if (webPageAppearsBlank(info)) issue("blank_screen", "high", "Page rendered no visible content", screen);
      else {
        const errorText = webErrorSurfaceText({ alertText: info.alertText, candidateTexts: info.errorCandidateTexts });
        if (errorText) issue("error_surface", "high", `Error shown: ${errorText.slice(0, 80)}`, screen);
      }
      for (const finding of webPlaceholderLinkFindings(info.placeholderLinks)) {
        if (placeholderLinksSeen.has(finding.target)) continue;
        placeholderLinksSeen.add(finding.target);
        // Only a labeled link's evidence can be located with any confidence — an unlabeled
        // link's `target` is a synthetic fingerprint, not text a locator can find on the page.
        const evidence = finding.target.startsWith("unlabeled:")
          ? null
          : await captureElementEvidence(
              page,
              page.locator("a[href]").filter({ hasText: finding.target }),
              outDir,
              `evidence_${screenshotFor.size}_${slug(screen)}_${slug(finding.target)}.png`
            );
        issue(finding.type, finding.severity, finding.title, screen, finding.target, null, evidence);
      }
      // Anchor links pointing at ids that do not exist are deterministic dead navigation — but
      // one snapshot can't tell "genuinely dead" from "the script that creates the target hasn't
      // finished running yet" (an async-mounted widget shows no spinner while it loads).
      for (const anchor of info.missingAnchors || []) {
        const anchorTarget = `${key}${anchor}`;
        if (missingAnchorsSeen.has(anchorTarget)) continue;
        missingAnchorsSeen.add(anchorTarget);
        if (!(await webAnchorStillMissing(page, anchor))) continue;
        const evidence = await captureElementEvidence(
          page,
          page.locator(`a[href="${cssAttrEscape(anchor)}"]`),
          outDir,
          `evidence_${screenshotFor.size}_${slug(screen)}_${slug(anchor)}.png`
        );
        issue("anchor_missing", "medium", `Anchor link "${anchor}" has no matching element on the page`, screen, anchorTarget, null, evidence);
      }
    }
    return { key, screen, info };
  }

  // Login preamble parity with iOS: if creds were given and a password field is present,
  // fill + submit once, and flag auth_failed if we clearly bounced.
  // The same protocol the iOS harness and the desktop app speak: emit OCQA_AWAIT_INPUT with the
  // fields, poll the response path, honour only a response for this request, and say how it was
  // resolved. Secure fields never carry a default over stdout. A host that never answers turns
  // interactivity off for the rest of the run rather than freezing it.
  let interactiveEnabled = interactive && !!inputResponsePath;
  async function askForInput(screen, fields) {
    if (!interactiveEnabled) return null;
    const requestId = `in-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const request = { requestId, screen, fields: fields.map((f) => ({ key: f.key, label: f.label, secure: !!f.secure, placeholder: f.placeholder || "", default: f.secure ? "" : (f.default || "") })) };
    emit("AWAIT_INPUT", request);
    narrate(`Waiting for ${fields.map((f) => f.label).join(" and ")}`, { screen, awaitInput: request });
    const started = Date.now();
    let resolved = { action: "timeout", values: {} };
    try { fs.rmSync(inputResponsePath, { force: true }); } catch {}
    while (Date.now() - started < inputWaitSec * 1000) {
      await page.waitForTimeout(500);
      let reply;
      try { reply = JSON.parse(fs.readFileSync(inputResponsePath, "utf8")); } catch { continue; }
      if (reply?.requestId !== requestId) { try { fs.rmSync(inputResponsePath, { force: true }); } catch {} continue; }
      resolved = { action: String(reply.action || "defaults"), values: reply.action === "submit" && reply.values && typeof reply.values === "object" ? reply.values : {} };
      try { fs.rmSync(inputResponsePath, { force: true }); } catch {}
      break;
    }
    if (resolved.action === "timeout") interactiveEnabled = false;
    if (resolved.action === "dont_ask") interactiveEnabled = false;
    emit("INPUT_RESOLVED", { requestId, action: resolved.action });
    narrate(resolved.action === "submit" ? "Received the sign-in details" : `Sign-in request ${resolved.action === "timeout" ? "went unanswered" : resolved.action.replace("_", " ")}`, { screen, inputResolved: { requestId, action: resolved.action } });
    return resolved;
  }

  async function tryLogin(screen) {
    if (loginTried && !(signedInOnce && testPassword && reSignIns < MAX_RE_SIGN_INS)) return null;
    const pw = page.locator("input[type=password]").first();
    if (!(await pw.isVisible().catch(() => false))) return null;
    if (loginTried) {
      reSignIns += 1;
      narrate("The session was lost — signing back in with the test account", { screen });
    }
    if (!testPassword) {
      // No credentials. Ask, if someone is there to answer; otherwise this is where the run ends
      // its view of the application, and the report says so.
      const answer = await askForInput(screen, [
        { key: "email", label: "Email", placeholder: "you@example.com" },
        { key: "password", label: "Password", secure: true },
      ]);
      if (!answer || answer.action !== "submit") return null;
      testEmail = String(answer.values.email || testEmail || "");
      testPassword = String(answer.values.password || "");
      if (!testPassword) return null;
    }
    loginTried = true;
    const emailSel = "input[type=email], input[name*=mail i], input[name*=user i], input[id*=mail i], input[id*=user i]";
    if (testEmail) {
      const email = page.locator(emailSel).first();
      if (watch) await showWebWatchAction(page, { locator: email, action: "Type", target: "Email" });
      await email.fill(testEmail).catch(() => {});
    }
    if (watch) await showWebWatchAction(page, { locator: pw, action: "Type", target: "Password" });
    await pw.fill(testPassword).catch(() => {});
    lastActionTarget = "Sign in";
    emitAction({ type: "login", target: "Sign in", screen, narrative: "Filled and submitted the sign-in form with the provided test credentials" });
    actions += 1;
    await submitWebLogin(page, watch
      ? (locator) => showWebWatchAction(page, { locator, action: "Click", target: "Sign in" })
      : null).catch(() => false);
    await waitForWebStability(page, { timeoutMs: Math.min(5_000, CLICK_SETTLE_MS * 6) });
    // Still on the login form after a submit = the sign-in failed — full stop. (A quiet
    // credential rejection often shows NO other symptom, so this must not be coupled to
    // whether some other detector happened to fire during the attempt.)
    const stillLogin = await page.locator("input[type=password]").first().isVisible().catch(() => false);
    if (stillLogin) {
      const errText = await page
        .locator("[role=alert], .error, [class*=error i]")
        .first()
        .textContent({ timeout: 500 })
        .catch(() => "");
      issue(
        "auth_failed",
        "high",
        `Sign-in attempt did not leave the login form${errText ? ` — “${errText.trim().slice(0, 80)}”` : ""}`,
        currentScreen,
        "login form"
      );
    } else {
      signedInOnce = true;
      await keepSession("signed-in");
      // SPAs commonly replace the login view without changing URL. Capture the
      // authenticated state immediately so coverage does not remain stuck at 1.
      return await observe();
    }
    return null;
  }

  const progress = () => {
    emit("PROGRESS", { action: actions, max: maxActions, states: screenCount });
    if (onProgress) try { onProgress({ action: actions, max: maxActions, states: screenCount }); } catch {}
  };

  try {
    while (frontier.length && actions < maxActions && Date.now() < deadline) {
      const entry = frontier.shift();
      const target = entry.target;
      const visitKey = entry.visitKey || target;
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);

      actions += 1;
      lastActionTarget = webNavigationAction(entry.action, target);
      pendingNavigation = entry.pathTarget ? { ...entry, prTarget: false } : entry;
      emitAction({ type: "open", target, via: lastActionTarget, narrative: `Opened ${target}` });
      // Attribute load-time events (pageerror, 404s) to the page being loaded, not the one
      // we just left; observe() refines this to the page title once it settles.
      currentScreen = target;
      const nav = await page.goto(start.origin + target, { waitUntil: "domcontentloaded" }).catch((err) => ({ navError: String(err.message || err) }));
      if (nav && nav.navError) {
        if (entry.prTarget) emit("PR_TARGET", { ...(entry.targetId ? { targetId: entry.targetId } : {}), ...(entry.pathTarget ? {} : { route: target }), status: "failed", error: nav.navError.slice(0, 160) });
        pendingNavigation = null;
        issue(/Timeout/i.test(nav.navError) ? "performance_timeout" : "network_error", "high", `Could not load ${target}: ${nav.navError.slice(0, 80)}`, target);
        progress();
        continue;
      }
      if (watch) await showWebWatchAction(page, { action: "Open", target });
      await waitForWebStability(page);
      // Clear whatever greets a first visit before looking at the page, rather than discovering
      // it control by control. A cookie banner or intake modal covering the viewport otherwise
      // makes every control on the page unreachable and the application behind it invisible.
      const greeting = await dismissBlockingOverlay(page).catch(() => null);
      if (greeting) {
        narrate(`Got past ${greeting.heading ? `“${greeting.heading}”` : "an overlay"} with "${greeting.label}"`, { screen: target });
        // A thing that stands in front of the application is worth telling the owner about: it is
        // the first thing their visitor meets, too.
        observation({ type: "blocking_overlay", severity: "low", category: "polish",
          title: `A pop-up stands in front of the page${greeting.heading ? `: “${greeting.heading}”` : ""} — tapp got past it with “${greeting.label}”`,
          target: greeting.label }, target);
        await waitForWebStability(page);
      }
      if (nav && typeof nav.status === "function" && nav.status() === 404) {
        issue("broken_link", "medium", `Broken link: ${target} → 404`, target);
      }

      let ob = await observe();
      if (!ob) { progress(); continue; }
      ob = await tryLogin(ob.screen) || ob;

      if (entry.pathTarget) {
        let pathError = "";
        for (const step of entry.pathTarget.navigation.steps) {
          if (actions >= maxActions || Date.now() >= deadline) { pathError = "Target path exceeded the exploration budget"; break; }
          const action = step.action;
          const beforeScreen = ob.screen;
          actions += 1;
          lastActionTarget = action.target;
          emitAction({ type: action.type, target: action.target, screen: beforeScreen, reason: "pr_ui_map_path", narrative: `Following observed UI Map path: ${action.type} ${action.target}` });
          let acted = false;
          if (action.type === "back") {
            if (watch) await showWebWatchAction(page, { action: "Back", target: beforeScreen });
            await page.goBack({ waitUntil: "domcontentloaded", timeout: step.wait?.timeoutMs || NAV_TIMEOUT_MS }).catch(() => {});
            acted = true;
          } else {
            const selectors = [...(action.selectors || []), { kind: "label", value: action.target }];
            for (const selector of selectors) {
              let locator;
              if (selector.kind === "testId") locator = page.locator(`[data-testid=${JSON.stringify(selector.value)}]`).first();
              else if (selector.kind === "cssId") locator = page.locator(`[id=${JSON.stringify(selector.value)}]`).first();
              else if (selector.kind === "accessibilityId") locator = page.locator(`[aria-label=${JSON.stringify(selector.value)}]`).first();
              else if (selector.kind === "label") locator = page.getByText(selector.value, { exact: true }).first();
              else continue;
              if (await locator.isVisible().catch(() => false)) {
                try {
                  if (watch) await showWebWatchAction(page, { locator, action: "Click", target: action.target });
                  await locator.click({ timeout: Math.min(step.wait?.timeoutMs || NAV_TIMEOUT_MS, NAV_TIMEOUT_MS) });
                  acted = true;
                  break;
                } catch {}
              }
            }
          }
          if (!acted) { pathError = `Observed control was not found: ${action.target}`; break; }
          pendingNavigation = { action: action.target, fromScreen: beforeScreen };
          await waitForWebStability(page);
          ob = await observe() || ob;
          progress();
        }
        const expected = String(entry.pathTarget.node.semanticKey || "").toLowerCase();
        const actual = slug(ob.screen);
        if (!pathError && expected && actual !== expected) pathError = `Reached ${ob.screen}, expected ${entry.pathTarget.node.name}`;
        if (pathError) {
          emit("PR_TARGET", { targetId: entry.targetId, status: "failed", screen: ob.screen, error: pathError.slice(0, 160) });
          issue("pr_target_unreachable", "high", pathError, ob.screen);
          progress();
          continue;
        }
        emit("PR_TARGET", { targetId: entry.targetId, status: "observed", screen: ob.screen });
      }

      // Enqueue unvisited same-origin links (BFS keeps exploration order deterministic);
      // collect outbound http(s) links and mailto addresses for the post-crawl audit.
      const links = await page.$$eval("a[href]", (as) => as.map((a) => ({
        href: a.href,
        raw: a.getAttribute("href") || "",
        label: (a.getAttribute("aria-label") || a.textContent || "").trim(),
      }))).catch(() => []);
      for (const link of links) {
        try {
          if (/^mailto:/i.test(link.raw)) {
            const address = link.raw.replace(/^mailto:/i, "").split("?")[0].trim();
            if (address.includes("@") && !mailtoLinks.has(address)) mailtoLinks.set(address, { screen: ob.screen, sourceUrl: start.origin + ob.key });
            continue;
          }
          const u = new URL(link.href);
          if (!/^https?:$/.test(u.protocol)) continue;
          if (u.origin !== start.origin) {
            // Keep the query: for a great many links the query *is* the resource
            // (`/items?itemName=…`, `/search?q=…`, store and marketplace pages), and checking
            // the path alone reports a confident 404 for a link that works. Only the fragment
            // is dropped, since it names a place within an already-fetched page.
            const clean = u.origin + u.pathname + u.search;
            if (!outboundLinks.has(clean)) outboundLinks.set(clean, { label: link.label, screen: ob.screen, sourceUrl: start.origin + ob.key });
            continue;
          }
          const key = u.pathname.replace(/\/+$/, "") + u.search || "/";
          // TM-1500: never follow a sign-out link. It ends the session the run is exploring with,
          // and every later page is the login form.
          if (isSignOutLink(u, link.label)) continue;
          if (visited.has(key) || frontier.some((item) => item.target === key)) continue;
          // Links that differ only in how a list is sorted or paged are one screen; a dashboard
          // offered 31 of them and the crawl took every one. Keep two per base.
          const base = linkVariantBase(u);
          if (base !== key) {
            const seen = variantsQueued.get(base) || 0;
            if (seen >= 2) continue;
            variantsQueued.set(base, seen + 1);
          }
          {
            frontier.push({ target: key, action: webNavigationAction(link.label, key), fromScreen: ob.screen });
          }
        } catch {}
      }

/**
 * Safely populate visible, empty, non-authentication form fields before probing buttons on a page.
 * Strictly skips any form containing a password field or payment/secret inputs so credential walls
 * remain catalogue-only when no credentials are supplied.
 */
async function fillSafeNonAuthForms(page, { maxFields = 6, typed = null, screen = "" } = {}) {
  const filled = [];
  const fields = page.locator("input:visible, textarea:visible, select:visible");
  const total = Math.min(await fields.count().catch(() => 0), 24);
  const SENSITIVE = /pass(word|code)?|otp|2fa|token|secret|card|cvc|cvv|expir|ssn|social.?sec|routing|iban/i;
  for (let i = 0; i < total && filled.length < maxFields; i++) {
    const el = fields.nth(i);
    const meta = await el.evaluate((node) => {
      if (node.disabled || node.readOnly) return null;
      const form = node.closest("form");
      if (form && form.querySelector("input[type=password]")) return null;
      const tag = node.tagName.toLowerCase();
      const type = tag === "input" ? String(node.type || "text").toLowerCase() : tag;
      if (["hidden", "submit", "button", "reset", "image", "file", "password", "checkbox", "radio"].includes(type)) return null;
      const current = String(node.value || "").trim();
      const name = String(node.getAttribute("name") || node.id || node.getAttribute("aria-label") || node.getAttribute("placeholder") || "").trim();
      const autocomplete = String(node.getAttribute("autocomplete") || "").trim();
      const chrome = Boolean(node.closest("header, nav, [role=banner], [role=navigation], [role=search]"));
      if (tag === "select") {
        const opts = [...(node.options || [])].filter((o) => !o.disabled && String(o.value || "").trim());
        const needsChoice = !current || node.selectedIndex <= 0;
        return needsChoice && opts.length ? { tag, type, name, autocomplete, chrome, optionValue: opts[0].value, optionLabel: opts[0].textContent.trim() } : null;
      }
      if (current) return null;
      return { tag, type, name, autocomplete, chrome, min: node.min || "", max: node.max || "" };
    }).catch(() => null);
    if (!meta) continue;
    if (SENSITIVE.test(`${meta.name} ${meta.autocomplete}`)) continue;
    if (typed && !shouldTypeField(typed, { screen, name: meta.name, chrome: meta.chrome })) continue;
    try {
      if (meta.tag === "select") {
        await el.selectOption(meta.optionValue, { timeout: 1_000 });
        filled.push({ action: "select", target: meta.name || "select", value: meta.optionLabel || meta.optionValue });
      } else {
        let value = "Sample test input";
        if (meta.type === "email" || /email/i.test(meta.name)) value = "tester@example.test";
        else if (meta.type === "search" || /search|query|filter/i.test(meta.name)) value = "test";
        else if (meta.type === "number" || /qty|quantity|count|price|amount/i.test(meta.name)) {
          const min = Number(meta.min);
          const max = Number(meta.max);
          let n = Number.isFinite(min) && min > 0 ? min : 2;
          if (Number.isFinite(max) && max > 0 && n > max) n = max;
          value = String(n);
        } else if (meta.type === "tel" || /phone|tel/i.test(meta.name)) value = "5550100";
        else if (meta.type === "url") value = "https://example.test";
        else if (meta.type === "date") value = "2026-06-15";
        await el.fill(value, { timeout: 1_000 });
        filled.push({ action: "type", target: meta.name || meta.type, value });
      }
    } catch { /* non-fillable or detached input — skip safely */ }
  }
  return filled;
}

      // Populate safe non-auth form inputs before probing buttons so submit/search/filter
      // controls actually exercise backend mutations instead of bouncing off empty validation.
      const hasPasswordInput = (await page.locator("input[type=password]:visible").count().catch(() => 0)) > 0;
      if (!hasPasswordInput && actions < maxActions && Date.now() < deadline) {
        const filled = await fillSafeNonAuthForms(page, { maxFields: 6, typed: typedFields, screen: webActionScreen(ob) });
        for (const item of filled) {
          actions += 1;
          emitAction({ type: item.action, target: item.target, value: item.value, screen: webActionScreen(ob), narrative: `${item.action === "select" ? "Selected" : "Typed into"} "${item.target}"` });
        }
      }

      // Bounded button pass: click, watch for effect, flag dead controls (the web analog
      // of the iOS dead-button detector). Navigations are undone so BFS order holds.
      const buttons = page.locator("button:visible, [role=button]:visible, input[type=submit]:visible, summary:visible");
      const buttonTotal = await buttons.count().catch(() => 0);
      const buttonsPerPage = webButtonsPerPage(maxActions);
      // Reset per page: a blocker that defeats recovery here says nothing about the next route.
      let pageRecoveryHopeless = false;
      const n = Math.min(buttonTotal, buttonsPerPage);
      if (buttonTotal > buttonsPerPage) probeCapHit = true;
      for (let i = 0; i < n && actions < maxActions && Date.now() < deadline; i++) {
        const b = buttons.nth(i);
        // Reading a label is metadata, not navigation, but every locator call inherits the
        // page's 15s default — so five reads on one unstable element cost seventy-five seconds,
        // which is how three controls consumed three hundred and forty seconds of a run. If an
        // attribute cannot be read in a second the element is not in a state worth waiting for,
        // and an empty label is the honest answer.
        const READ = { timeout: 1_000 };
        const label = webControlLabel({
          text: await b.textContent(READ).catch(() => ""),
          value: await b.getAttribute("value", READ).catch(() => ""),
          ariaLabel: await b.getAttribute("aria-label", READ).catch(() => ""),
          title: await b.getAttribute("title", READ).catch(() => ""),
          id: await b.getAttribute("id", READ).catch(() => ""),
        }).slice(0, 40);
        if (/log ?out|sign ?out|delete|remove/i.test(label)) continue; // don't destroy test state
        const routePath = (() => { try { return new URL(page.url()).pathname; } catch { return ""; } })();
        const pressKey = `${routePath}\u0000${webActionScreen(ob)}\u0000${label}`;
        if (label && pressedOnScreen.has(pressKey)) continue;
        if (label) pressedOnScreen.add(pressKey);
        if (CONSENT_BUTTON_NEVER.test(label)) continue;
        // Capture only durable, user-visible semantics around this control. A global
        // MutationObserver is intentionally avoided: carousels, chat launchers, and live
        // counters can mutate while an unrelated dead button is clicked, creating verdict jitter.
        let beforeState = await captureWebControlState(page, b);
        actions += 1;
        lastActionTarget = label;
        emitAction({ type: "tap", target: label, screen: webActionScreen(ob), narrative: `Tapped "${label}"` });
        let clickSucceeded = false;
        await tapEffects.begin();
        try {
          if (watch) await showWebWatchAction(page, { locator: b, action: "Click", target: label });
          await b.click({ timeout: 3000 });
          clickSucceeded = true;
        } catch {}
        if (!clickSucceeded) {
          // Something is covering this control — almost always a modal, drawer or cookie banner
          // opened by a button probed moments ago. Every remaining control on the page used to be
          // clicked into that overlay and silently skipped, so a page with a modal reported no
          // dead controls at all however many it had.
          //
          // Recovery is bounded, and gives up for the whole page rather than per control. An
          // overlay that survived a dismissal and a reload will survive the next control too, and
          // paying the reload again for each one is how a single stubborn page turned three
          // clicks into three hundred and forty seconds.
          if (!pageRecoveryHopeless) {
            const dismissed = await dismissBlockingOverlay(page).catch(() => null);
            if (dismissed) narrate(`Got past ${dismissed.heading ? `“${dismissed.heading}”` : "an overlay"} with "${dismissed.label}"`, { screen: ob.screen });
            else await page.keyboard.press("Escape").catch(() => {});
            await waitForWebStability(page, { timeoutMs: 2_000 });
            // Clearing the obstruction is itself a change, so anything compared against the
            // snapshot taken before it would look as though this control had done something.
            beforeState = await captureWebControlState(page, b);
            await tapEffects.begin();
            try {
              await b.click({ timeout: 2_000 });
              clickSucceeded = true;
            } catch {
              // One reload per page, with a short navigation deadline: the default is thirty
              // seconds, which is most of a run to spend on one unreachable button.
              await page.goto(beforeState.url, { waitUntil: "domcontentloaded", timeout: 5_000 }).catch(() => {});
              await waitForWebStability(page, { timeoutMs: 2_000 });
              beforeState = await captureWebControlState(page, b);
              await tapEffects.begin();
              try {
                await b.click({ timeout: 2_000 });
                clickSucceeded = true;
              } catch {
                pageRecoveryHopeless = true;
              }
            }
          }
        }
        if (!clickSucceeded) {
          // Say so rather than leaving a silent hole in the coverage.
          issue("control_unprobed", "low", `Control "${label}" could not be clicked — something kept covering it`, ob.screen, label);
          progress();
          continue;
        }
        await waitForWebStability(page);
        // Plenty of buttons leave this page exactly as it was: a new tab, an app, a dialog, a copy.
        // Those are effects, and another site's address is a link to check. Only a button with no
        // wiring of its own is worth waiting on; the rest are never called dead.
        const effects = await tapEffects.take({ close: true, waitMs: beforeState.wired ? 0 : 2_500 });
        for (const out of effects) {
          if (out.kind !== "tab" || !out.external) continue;
          const u = new URL(out.url);
          const clean = u.origin + u.pathname + u.search;
          if (!outboundLinks.has(clean)) outboundLinks.set(clean, { label, screen: ob.screen, sourceUrl: beforeState.url });
        }
        if (page.url() !== beforeState.url) {
          await observe();
          // Enqueue button-reached same-origin SPA routes into the BFS frontier instead of abandoning them.
          try {
            const reached = new URL(page.url());
            const reachedKey = reached.pathname + reached.search;
            if (reached.origin === start.origin && !visited.has(reachedKey) && !frontier.some((f) => f.target === reachedKey)) {
              frontier.push({ target: reachedKey, action: label || reachedKey, fromScreen: webActionScreen(ob) });
            }
          } catch {}
          if (watch) await showWebWatchAction(page, { action: "Back", target: ob.screen });
          await page.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
          await waitForWebStability(page);
        } else {
          const afterState = await captureWebControlState(page, b);
          const hadEffect = webControlHadEffect({ wired: beforeState.wired, before: beforeState, after: afterState, otherEffect: tapReachedOutside(effects) });
          if (!hadEffect) {
            issue("unresponsive_element", "medium", `Button "${label}" has no wiring or observable effect`, ob.screen, label);
          } else {
            // Same-URL SPA transitions are real screens too; URL-only observation
            // under-counted coverage and made healthy applications inconclusive.
            ob = await observe() || ob;
          }
        }
        progress();
      }
      progress();
    }

    // Post-crawl outbound audit. Link checks run through the LIVE browser context: JS-rendered
    // "unavailable" shells (Facebook et al.) are only visible to a real renderer, and browser
    // navigation honors the egress proxy policy, so these checks never bypass it. Only the
    // mailto MX lookups use node:dns and are therefore skipped under the enforced-egress policy.
    outbound.total = outboundLinks.size;
    outbound.mailtos = mailtoLinks.size;
    if (outboundLinks.size) {
      // A fresh, unrecorded context: outbound link checks navigate away to third-party sites and
      // must not inherit the exploration context's recordVideo (noise, not exploration evidence).
      const auditContext = await browser.newContext(captureProfile);
      const auditPage = await auditContext.newPage();
      auditPage.setDefaultTimeout(8000);
      const targets = [...outboundLinks.entries()].slice(0, OUTBOUND_LINK_LIMIT);
      outbound.checked = targets.length;
      for (const [href, meta] of targets) {
        if (Date.now() >= deadline) break;
        const nav = await auditPage.goto(href, { waitUntil: "domcontentloaded", timeout: 8000 })
          .catch((error) => ({ navError: String(error && error.message || error) }));
        if (nav && nav.navError) {
          const dnsFailure = /ERR_NAME_NOT_RESOLVED/i.test(nav.navError);
          issue("unresolvable_host", "medium",
            dnsFailure
              ? `Outbound link host does not resolve: ${new URL(href).hostname}`
              : `Outbound link unreachable: ${href.slice(0, 100)} (${nav.navError.slice(0, 60)})`,
            meta.screen, href, meta.sourceUrl);
          continue;
        }
        if (nav && typeof nav.status === "function" && nav.status() >= 400) {
          const status = nav.status();
          // 401/403/429 from a third party is almost always its bot defence answering an
          // automated browser, not a link that is broken for the people who click it. npm,
          // LinkedIn, Instagram and Cloudflare-fronted sites all do this. Reporting it as a
          // broken link is a false positive that teaches people to distrust the real ones, so
          // say what was actually observed and leave the judgement to a human.
          const botDefence = status === 401 || status === 403 || status === 429;
          if (botDefence) {
            issue("link_unverifiable", "low",
              `Outbound link could not be verified — ${new URL(href).hostname} answered HTTP ${status} to an automated browser (usually bot protection, not a broken link): ${href.slice(0, 100)}`,
              meta.screen, href, meta.sourceUrl);
            continue;
          }
          issue("broken_link", "medium", `Outbound link returns HTTP ${status}: ${href.slice(0, 100)}`, meta.screen, href, meta.sourceUrl);
          continue;
        }
        await auditPage.waitForTimeout(400); // let client-rendered shells paint their copy
        const text = await auditPage.evaluate(() => (document.body && document.body.innerText || "").slice(0, 120000)).catch(() => "");
        const phrase = webUnavailableShellPhrase(text);
        if (phrase) issue("outbound_unavailable", "medium", `Outbound link returns 200 but shows "${phrase}": ${href.slice(0, 100)}`, meta.screen, href, meta.sourceUrl);
      }
      await auditContext.close().catch(() => {});
    }
    if (mailtoLinks.size) {
      if (process.env.TAPP_ENFORCE_PUBLIC_EGRESS === "1") {
        outbound.mailtoSkipped = "egress-policy"; // node:dns would bypass the enforced proxy
      } else {
        const dns = await import("node:dns/promises");
        for (const [address, meta] of mailtoLinks) {
          if (Date.now() >= deadline) break;
          const domain = (address.split("@")[1] || "").toLowerCase();
          if (!domain) continue;
          // RFC 5321 implicit-MX: a domain with no MX but an A/AAAA record can still receive.
          const deliverable = await dns.resolveMx(domain).then((records) => records.length > 0).catch(() => false)
            || await dns.lookup(domain).then(() => true).catch(() => false);
          if (!deliverable) issue("mailto_no_mx", "medium", `mailto: domain cannot receive email (no MX or address record): ${address}`, meta.screen, address, meta.sourceUrl);
        }
      }
    }
  } finally {
    const timedOut = Date.now() >= deadline;
    // A drained frontier with a truncating probe cap is NOT "nothing left" — twin controls may
    // sit untapped past the per-page cap, and the stop reason must not claim otherwise.
    const stop = timedOut ? "time-budget"
      : actions >= maxActions ? "action-budget"
      : probeCapHit ? "probe-cap"
      : "frontier-drained";
    emit("COMPLETE", { actions, screens: screenCount, credentialsProvided: !!(testEmail || testPassword), credentialsUsed: loginTried, timedOut, stop, outbound });
    fs.closeSync(markersFd);
    // Video finalizes on context.close(), before browser.close() tears down the recorder —
    // same "exploration.<ext>" name summarizeCapture() and the website replay already look for.
    const video = page.video();
    await context.close().catch(() => {});
    if (video) {
      const finalPath = path.join(outDir, "exploration.webm");
      await video.path().then((p) => fs.renameSync(p, finalPath)).catch(() => {});
      // Playwright records VP9, which QuickTime and Preview cannot open. Write an H.264 sibling
      // so the evidence is playable where it lands, instead of needing a conversion step that
      // whoever opens it has to know about. Best effort: no ffmpeg just means no mp4.
      if (fs.existsSync(finalPath)) {
        const { writePlayableCopy } = await import("./capture-frames.js");
        await writePlayableCopy(finalPath).catch(() => {});
      }
    }
    await browser.close().catch(() => {});
  }
  return { markersPath, outDir, actions, screens: screenCount, seedRoutes: normalizedSeeds, seedTargets: normalizedTargets };
}

// ---- Read-only structural audit (field issue #24) -------------------------------------
// Flows hold known-good behaviour fixed; they cannot find a control that was NEVER alive,
// because nobody writes a flow for a button they believe does nothing. This pass renders the
// page and reads the tree — it never clicks — so it is the one analysis that can be pointed
// at production, which is where dead controls actually live.
export function auditFindingsFromControls(controls = []) {
  const findings = [];
  for (const control of controls) {
    // Never name a control by its evidence selector; an unlabelled control is said to be one.
    const where = control.label
      || (control.identifier && /[#\[]/.test(control.identifier) ? control.identifier : "")
      || `unlabelled <${control.tag || "control"}>`;
    if (control.kind === "dead_anchor") {
      findings.push({ type: "anchor_missing", severity: "medium",
        title: `In-page link “${where}” points at #${control.fragment}, which is not on the page`, target: control.href });
    } else if (control.kind === "placeholder_link") {
      findings.push({ type: "placeholder_link", severity: "medium",
        title: `Link “${where}” has no destination (href="${control.href}")`, target: control.href });
    } else if (control.kind === "dangling_aria_controls") {
      findings.push({ type: "dangling_aria_controls", severity: "medium",
        title: `“${where}” declares aria-controls="${control.controls}", but no such element exists`, target: control.controls });
    } else if (control.kind === "unwired_control") {
      findings.push({ type: "unwired_control", severity: "medium",
        title: `Button “${where}” has no click handler, form, or link behind it`, target: control.selector });
    }
  }
  return findings;
}

// The structural scan, run inside the page: every control that was never alive, WITHOUT
// interacting with any. Each flagged element is tagged with data-tapp-audit="<n>" so evidence can be
// shot of exactly that element (a bare tag-name selector would photograph the first match instead).
export async function auditStructuralControls(page) {
  return page.evaluate(() => {
    const key = Symbol.for("tapp.clickListeners");
    const visible = (el) => {
      const style = window.getComputedStyle(el);
      return style.visibility !== "hidden" && style.display !== "none" && el.getClientRects().length > 0;
    };
    const name = (el) => {
      const labelledBy = (el.getAttribute("aria-labelledby") || "").split(/\s+/).map((id) => id && document.getElementById(id)?.textContent).filter(Boolean).join(" ");
      const inner = el.querySelector("img[alt], svg[aria-label], [title]");
      const raw = el.getAttribute("aria-label") || labelledBy || el.textContent || el.getAttribute("title") || (inner && (inner.getAttribute("alt") || inner.getAttribute("aria-label") || inner.getAttribute("title"))) || el.getAttribute("value") || "";
      return String(raw).replace(/\s+/g, " ").trim().slice(0, 80);
    };
    const selectorFor = (el) => el.id ? `#${el.id}` : el.getAttribute("data-testid") ? `[data-testid="${el.getAttribute("data-testid")}"]` : el.tagName.toLowerCase();
    // A short class is the best name an icon-only control has ("a.social-facebook").
    const classHint = (el) => { const c = [...el.classList].find((x) => /^[a-z][a-z0-9_-]{2,30}$/i.test(x) && !/^(active|btn|button|link|icon|item|elementor|wp|fa|fas|fab|far)$/i.test(x)); return c ? `${el.tagName.toLowerCase()}.${c}` : ""; };
    // Natively interactive without any script: the browser wires these itself.
    const nativelyWired = (el) => Boolean(el.closest("summary, details, select, option, label, input, textarea, video[controls], audio[controls]"));
    // A control that hosts a shadow root, or sits inside a third-party widget mount (accessibility
    // overlays, chat bubbles), is wired by that widget's own script where no page-level record
    // can see it.
    const widgetWired = (el) => {
      for (let node = el; node && node !== document.body; node = node.parentElement) if (node.shadowRoot) return true;
      return Boolean(el.closest('[id*="userway" i], [class*="userway" i], [id*="accessib" i], [class*="accessib" i], [id*="acsb" i], [class*="acsb" i], [id*="chat" i][class*="widget" i], iframe'));
    };
    // Some controls are wired in CSS, not JavaScript: a menu that opens while
    // its trigger is hovered or focused has no listener to find, and calling
    // it dead is wrong. Collect the selectors that some rule reacts to — the
    // trigger side of any `X:hover Y` / `X:focus-within Y` rule whose
    // declarations change whether Y can be seen. A rule that only restyles
    // the trigger itself (`button:hover { background: … }`) is not behaviour
    // and is ignored, which is why the descendant part must be present.
    const REVEALS = /(^|;)\s*(display|visibility|opacity|height|max-height|transform|pointer-events|clip-path)\s*:/i;
    const revealTriggers = [];
    const collectTriggers = (rules) => {
      for (const rule of rules || []) {
        // A plain style rule also exposes .cssRules now that CSS nesting is
        // supported — an empty list, which is truthy. Recursing on that and
        // skipping the rule would walk straight past every selector there is.
        if (rule.cssRules && rule.cssRules.length) collectTriggers(rule.cssRules);
        const selector = rule.selectorText;
        if (!selector || !REVEALS.test(rule.style?.cssText || "")) continue;
        for (const part of selector.split(",")) {
          const match = part.match(/^(.*?):(?:hover|focus-within|focus-visible|focus)\b(.+)$/);
          if (!match) continue;
          const trigger = match[1].trim();
          if (trigger && match[2].trim()) revealTriggers.push(trigger);
        }
      }
    };
    for (const sheet of document.styleSheets) {
      try { collectTriggers(sheet.cssRules); } catch { /* cross-origin sheet */ }
    }
    const opensSomethingOnHoverOrFocus = (el) => revealTriggers.some((trigger) => {
      try { return el.matches(trigger) || Boolean(el.closest(trigger)); } catch { return false; }
    });

    // What a delegated handler on document/window claims. The dominant idiom is
    // `e.target.closest(SELECTOR)` / `.matches(SELECTOR)`, so pull those
    // selectors out and test controls against them. A handler we cannot read
    // this way (an outside-click closer, say) claims nothing and is ignored,
    // rather than excusing every unwired control on the page.
    const delegatedSelectors = [];
    const delegatedKey = Symbol.for("tapp.delegatedClickHandlers");
    const globalSources = [document, window, document.body, document.documentElement].flatMap((t) => [...((t && t[delegatedKey]) || [])]);
    for (const source of globalSources) {
      for (const m of String(source).matchAll(/\.(?:closest|matches)\(\s*["'`]([^"'`]+)["'`]/g)) {
        delegatedSelectors.push(m[1]);
      }
    }
    const claimedByDelegate = (el) => delegatedSelectors.some((selector) => {
      try { return el.matches(selector) || Boolean(el.closest(selector)); } catch { return false; }
    });
    // jQuery registers one dispatcher per element and keeps `$(root).on("click", ".sel", fn)`'s
    // selector in its own registry, so neither the per-element listener record nor the handler's
    // source text says which controls it claims. WordPress/Elementor/Bootstrap sites wire menus,
    // accordions, sliders and review widgets this way; read the registry directly.
    const jq = window.jQuery && typeof window.jQuery._data === "function" ? window.jQuery : null;
    const jqHandlers = (node) => {
      let events;
      try { events = jq._data(node, "events"); } catch { events = null; }
      return events ? [...(events.click || []), ...(events.touchstart || []), ...(events.touchend || [])] : [];
    };
    const jqWired = (el) => {
      if (!jq) return false;
      for (let node = el; node; node = node.parentElement) {
        for (const h of jqHandlers(node)) {
          if (!h.selector) return true; // a direct handler on the control or an ancestor
          try { if (el.matches(h.selector) || el.closest(h.selector)) return true; } catch { /* bad selector */ }
        }
      }
      for (const h of jqHandlers(document)) {
        if (!h.selector) continue;
        try { if (el.matches(h.selector) || el.closest(h.selector)) return true; } catch { /* bad selector */ }
      }
      return false;
    };
    // Everything that makes a control "alive": the same test for a button and for a link whose
    // href is a placeholder — a wired `<a href="#">` is a JavaScript control, not a dead link.
    const isWired = (el) => {
      if (nativelyWired(el) || widgetWired(el)) return true;
      for (let node = el; node && node !== document.body; node = node.parentElement) {
        if ((node[key] && node[key].size > 0) || typeof node.onclick === "function" || node.hasAttribute("onclick")) return true;
      }
      if (el.matches("button[type=submit], input[type=submit]") && el.closest("form")) return true;
      if (el.closest("label")) return true; // a label drives its own control
      if (opensSomethingOnHoverOrFocus(el)) return true;
      if (claimedByDelegate(el)) return true;
      if (jqWired(el)) return true;
      return false;
    };

    // Some sites delay every script until the first user interaction (WP Rocket, Perfmatters,
    // Flying Scripts). A read-only audit never interacts, so on such a page nothing is wired yet
    // and every control would be called dead. Detect the pattern and skip the wiring-dependent
    // checks; the report says they were not checked.
    const deferredScripts = document.querySelectorAll('script[type="rocketlazyloadscript"], script[data-rocket-type], script[type="pmdelayedscript"], script[type="javascript/blocked"], script[data-type="lazy"], script[type="lazy"]').length;
    const jqueryTagWithoutJquery = !window.jQuery && Boolean(document.querySelector('script[src*="jquery"]'));
    const generator = (document.querySelector('meta[name="generator"]')?.getAttribute("content") || "").toLowerCase();
    // Wix renders every control server-side and hydrates each component on its own schedule;
    // what has a handler at audit time is not what has one for a visitor.
    const lazyHydrationBuilder = generator.includes("wix") || Boolean(document.querySelector("#SITE_CONTAINER, [data-wix-site]"));
    const scriptsDeferred = deferredScripts > 0 || jqueryTagWithoutJquery;
    const clickListenerCount = window[Symbol.for("tapp.clickListenerCount")] || 0;
    const inlineHandlers = document.querySelectorAll("[onclick]").length;
    // A page with no scripts at all is static: a dead button there is dead. The hydration rule
    // is for pages that load scripts and attached nothing by the time the audit looked.
    const loadsScripts = document.querySelectorAll("script[src]").length > 0;
    // A global click handler whose source exposes no selector: delegation we cannot read.
    const opaqueGlobalHandlers = globalSources.filter((src) => !/\.(?:closest|matches)\(\s*["'`]/.test(String(src))).length;
    const dead = [];
    for (const el of document.querySelectorAll("a[href], button, [role=button], [aria-controls]")) {
      if (!visible(el)) continue;
      const label = name(el);
      const identifier = /^[a-z]+$/.test(selectorFor(el)) ? (classHint(el) || selectorFor(el)) : selectorFor(el);
      const tag = el.tagName.toLowerCase();
      const href = el.getAttribute("href");
      const ariaControls = el.getAttribute("aria-controls");
      if (ariaControls && !document.getElementById(ariaControls)) {
        dead.push({ element: el, kind: "dangling_aria_controls", label, identifier, tag, selector: identifier, controls: ariaControls });
        continue;
      }
      if (href != null) {
        if (href === "#" || href.trim() === "" || /^javascript:\s*(void\(0\))?;?$/i.test(href)) {
          if (!isWired(el)) dead.push({ element: el, kind: "placeholder_link", label, identifier, tag, selector: identifier, href });
        } else if (href.startsWith("#")) {
          const fragment = decodeURIComponent(href.slice(1));
          const found = fragment && (document.getElementById(fragment) || document.getElementsByName(fragment).length > 0);
          if (!found && !isWired(el)) dead.push({ element: el, kind: "dead_anchor", label, identifier, tag, selector: identifier, href, fragment });
        }
        continue;
      }
      // A button with nothing behind it: no listener on itself or an ancestor, no inline
      // handler, not a submit inside a form, not CSS-, delegation- or jQuery-wired.
      // Below-the-fold buttons on scripted pages are often wired lazily via IntersectionObserver
      // when scrolled into view, so a read-only audit that never scrolls must not flag them dead.
      const rect = el.getBoundingClientRect();
      const belowFoldLazy = loadsScripts && rect.top > (window.innerHeight || 900);
      if (!isWired(el) && !belowFoldLazy) dead.push({ element: el, kind: "unwired_control", label, identifier, tag, selector: identifier });
    }

    for (let i = 0; i < dead.length; i += 1) {
      if (dead[i].element) { dead[i].element.setAttribute("data-tapp-audit", String(i + 1)); dead[i].selector = `[data-tapp-audit="${i + 1}"]`; delete dead[i].element; }
    }
    // Whether "no handler found" means anything on this page. Deferred scripts, or a page that
    // attached no click handler at all, make the check blind; three or more "dead" controls
    // under a global handler we cannot read is the signature of unreadable delegation
    // (Squarespace, Wix once hydrated), not of three dead buttons — a dead button is rare.
    const wiringDependent = dead.filter((d) => d.kind !== "dangling_aria_controls");
    let wiringUnverifiable = "";
    if (scriptsDeferred) wiringUnverifiable = "the page defers its scripts until a user interacts";
    else if (lazyHydrationBuilder && wiringDependent.length) wiringUnverifiable = "the site builder (Wix) hydrates controls lazily after rendering them";
    else if (loadsScripts && clickListenerCount === 0 && inlineHandlers === 0 && wiringDependent.length) wiringUnverifiable = "the page attached no click handler at all at audit time (deferred hydration)";
    else if (opaqueGlobalHandlers > 0 && wiringDependent.length >= 3) wiringUnverifiable = "a site-wide click handler the audit cannot read claims the controls";
    const kept = wiringUnverifiable ? dead.filter((d) => d.kind === "dangling_aria_controls") : dead;
    return { dead: kept, controlCount: document.querySelectorAll("a[href], button, [role=button]").length, title: document.title, scriptsDeferred, wiringUnverifiable: wiringUnverifiable || null };
  });
}

export { auditWebPage, auditWebSite } from "./web-audit.js";
