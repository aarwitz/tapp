// Read-only web audit: render a page, read it, never click it.
//
// This is the one analysis safe to point at a site you do not own, which is what makes it the
// primitive behind the outreach motion (find a prospect's broken site, show them proof). Everything
// here is an observation of a page as served: structurally dead controls, assets that failed to
// load, links that answer 404, mixed content, a layout wider than its viewport. No form is
// submitted, no button pressed, no navigation beyond the pages the caller asked for.
//
// The capture it writes uses the same layout as an explore run (state_*.png at the root,
// ocqa-markers.txt, report.html) so every existing consumer of a capture — `tapp report`, the
// Studio, Clien's evidence videos — reads an audit without a second code path.
import fs from "fs";
import path from "path";
import { createRequire } from "module";
import {
  NAV_TIMEOUT_MS, loadPlaywright, webBrowserLaunchOptions, launchWebBrowser, webContextOptions, installWebListenerTracking,
  waitForWebStability, captureElementEvidence, shouldReportWebRequestFailure, auditStructuralControls,
  auditFindingsFromControls, slug,
} from "./web-explorer.js";
import { chooseOverlayDismissal, hidePopups, popupsInFront, showPopups } from "./web-popups.js";
import { buildQaReport } from "./report.js";
import { collectPageObservations, observationFindings, splitObservations, OBSERVATION_SCOPE } from "./page-observations.js";
import { writeHtmlReport } from "./html-report.js";
import { buildUiMapFromMarkers, writeUiMap } from "./ui-map.js";
import { writeCaptureProvenance } from "./capture-provenance.js";
import { passiveUrlRisk } from "./business-observation.js";
import { botProtectionOn, openWebDocument, challengeMessage } from "./bot-protection.js";
import { collectAgentReadiness, agentReadinessFindings, robotsKeepsAssistantsOut, challengeVendor, ASSISTANT_SCOPE } from "./agent-readiness.js";

const require = createRequire(import.meta.url);
const VERSION = (() => { try { return require("../../package.json").version; } catch { return "0.0.0"; } })();

export const AUDIT_LINK_CHECK_LIMIT = 30;
export const AUDIT_CRAWL_DELAY_MS = 1000;
const LINK_CHECK_CONCURRENCY = 4;
const LINK_CHECK_TIMEOUT_MS = 10_000;

// What an audit does and does not look at. Spelled out so a report never borrows the exploration
// run's "checked for" list and claims clicks that never happened.
export function auditScope({ linksChecked = { total: 0, checked: 0 }, pages = 1, wiringUnverifiable = [], botChecks = 0, protectedForms = [], publicPreview = null } = {}) {
  if (publicPreview) return {
    checkedFor: ["Text and navigation labels in the public HTML at the requested URL"],
    notChecked: ["The rendered page, layout, links, controls and any customer actions"],
  };
  const checkedFor = [
    "controls that were never alive: dead in-page anchors, placeholder links, aria-controls naming nothing, buttons with no handler/form/link",
    "images that failed to load",
    "same-origin assets answering 404 and requests answering 5xx or failing during page load",
    "uncaught JavaScript exceptions during page load",
    "mixed content (http:// resources on an https:// page)",
    "page wider than its viewport (horizontal scrolling) and a missing viewport meta tag",
    ASSISTANT_SCOPE.checked,
  ];
  if (linksChecked.total) {
    checkedFor.push(linksChecked.total > linksChecked.checked
      ? `same-origin links answering 404/410/5xx (first ${linksChecked.checked} of ${linksChecked.total}, HEAD then GET)`
      : "same-origin links answering 404/410/5xx (HEAD then GET)");
  }
  const notChecked = [
    "anything that needs a click: nothing was pressed, typed, submitted, or hovered (run `tapp explore` on an environment you own for that)",
    ASSISTANT_SCOPE.notChecked,
    "off-site links (only same-origin links are fetched; outbound reachability is an explore check)",
    "app-specific business logic, content accuracy, privacy, brand, visual quality",
    pages > 1 ? `pages beyond the ${pages} audited` : "pages other than the one audited (pass --pages N to crawl same-origin links)",
  ];
  if (wiringUnverifiable.length) {
    const reasons = [...new Set(wiringUnverifiable)];
    notChecked.unshift(`dead controls and placeholder links on ${wiringUnverifiable.length} page(s) where the check would accuse working controls: ${reasons.join("; ")}`);
  }
  if (botChecks) notChecked.unshift(ASSISTANT_SCOPE.botChecks(botChecks));
  // TM-1487: first, because it is the line a reader most needs before trusting anything about a form.
  for (const p of protectedForms) {
    const which = p.forms?.length ? `the “${p.forms[0]}” form` : "the form";
    notChecked.unshift(`sending ${which} on ${p.path}: it has ${p.vendor} bot protection, which refuses automated browsers by design while people pass without noticing. Not a fault in the site; test it with the vendor's test keys on a staging copy`);
  }
  return { checkedFor, notChecked };
}

// robots.txt, the polite minimum: honour Disallow for `*` and for our own agent, longest match wins,
// Allow beats Disallow at equal length. Unparseable or unreachable → everything allowed.
export function parseRobots(text = "") {
  const groups = [];
  let current = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === "user-agent") {
      if (!current || current.rules.length) { current = { agents: [], rules: [] }; groups.push(current); }
      current.agents.push(value.toLowerCase());
    } else if ((field === "disallow" || field === "allow") && current) {
      current.rules.push({ allow: field === "allow", prefix: value });
    }
  }
  return groups;
}

export function robotsAllows(groups, pathname, agent = "tapp") {
  const mine = groups.filter((g) => g.agents.some((a) => a === agent || agent.startsWith(a)));
  const applicable = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  let best = null;
  for (const group of applicable) {
    for (const rule of group.rules) {
      if (!rule.prefix) { if (!rule.allow && !best) best = { allow: true, len: 0 }; continue; }
      const re = new RegExp("^" + rule.prefix.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*").replace(/\\\$$/, "$"));
      if (re.test(pathname) && (!best || rule.prefix.length > best.len || (rule.prefix.length === best.len && rule.allow))) {
        best = { allow: rule.allow, len: rule.prefix.length };
      }
    }
  }
  return best ? best.allow : true;
}

// Page-level health, read from the DOM after load. Flagged elements are tagged like the structural
// scan does so the evidence shot is of the element the finding names.
async function auditPageHealth(page) {
  return page.evaluate(() => {
    const findings = [];
    let n = 0;
    const tag = (el) => { n += 1; el.setAttribute("data-tapp-audit-health", String(n)); return `[data-tapp-audit-health="${n}"]`; };
    const visible = (el) => el.getClientRects().length > 0;
    for (const img of document.images) {
      const src = img.getAttribute("src") || "";
      if (!src || src.startsWith("data:")) continue;
      if (img.complete && img.naturalWidth === 0) {
        // A 1×1 (or hidden) image that failed is a tracking pixel the visitor never sees, not a
        // broken picture on the page.
        const box = img.getBoundingClientRect();
        if (box.width <= 2 || box.height <= 2) continue;
        // A failed image lays out as a 16px placeholder box even when it was meant to be
        // invisible; a cross-origin, query-string, alt-less image is a beacon, not a picture.
        let crossOrigin = false;
        try { crossOrigin = new URL(src, location.href).origin !== location.origin; } catch { /* keep */ }
        if (crossOrigin && /\?/.test(src) && !img.hasAttribute("alt")) continue;
        findings.push({ kind: "broken_image", src: src.slice(0, 160), alt: (img.getAttribute("alt") || "").slice(0, 80), selector: visible(img) ? tag(img) : null });
      }
    }
    if (location.protocol === "https:") {
      for (const el of document.querySelectorAll("img[src], script[src], iframe[src], video[src], audio[src], source[src], link[rel~=stylesheet][href]")) {
        const value = el.getAttribute("src") || el.getAttribute("href") || "";
        if (/^http:\/\//i.test(value)) findings.push({ kind: "mixed_content", tagName: el.tagName.toLowerCase(), src: value.slice(0, 160), selector: visible(el) ? tag(el) : null });
      }
    }
    const doc = document.documentElement;
    const overflow = Math.max(doc.scrollWidth, document.body ? document.body.scrollWidth : 0) - window.innerWidth;
    if (overflow > 2) findings.push({ kind: "horizontal_overflow", overflow, viewport: window.innerWidth });
    if (!document.querySelector('meta[name="viewport"]')) findings.push({ kind: "no_viewport_meta" });
    const links = [];
    for (const a of document.querySelectorAll("a[href]")) {
      const href = a.getAttribute("href") || "";
      if (!href || href.startsWith("#") || /^(mailto|tel|javascript|sms):/i.test(href)) continue;
      let abs;
      try { abs = new URL(href, location.href); } catch { continue; }
      if (!/^https?:$/.test(abs.protocol)) continue;
      abs.hash = "";
      links.push({ href: abs.href, label: (a.getAttribute("aria-label") || a.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80), sameOrigin: abs.origin === location.origin });
    }
    return { findings, links };
  });
}

function healthFindings(raw = []) {
  const out = [];
  for (const h of raw) {
    if (h.kind === "broken_image") {
      out.push({ type: "broken_image", severity: "medium", title: `Image failed to load: ${h.src}${h.alt ? ` (alt “${h.alt}”)` : ""}`, target: h.src, selector: h.selector });
    } else if (h.kind === "mixed_content") {
      out.push({ type: "mixed_content", severity: "medium", title: `Mixed content: <${h.tagName}> loads ${h.src} over plain http on an https page (browsers block or warn)`, target: h.src, selector: h.selector });
    } else if (h.kind === "horizontal_overflow") {
      out.push({ type: "horizontal_overflow", severity: "low", title: `Page is ${h.overflow}px wider than the ${h.viewport}px viewport — it scrolls sideways on this screen size`, target: `overflow:${h.overflow}` });
    } else if (h.kind === "no_viewport_meta") {
      out.push({ type: "no_viewport_meta", severity: "low", title: "No <meta name=\"viewport\"> — phones render the page zoomed out at desktop width", target: "meta[name=viewport]" });
    }
  }
  return out;
}

// HEAD each same-origin link (GET when HEAD is refused). A link the server cannot answer is
// reported low — a WAF or rate limit answers that way too — while 404/410 and 5xx are the server's
// own word.
async function checkLinks(context, links, { limit, pageUrl, onChecked = null, deadline = 0 }) {
  const unique = new Map();
  for (const link of links) {
    if (!link.sameOrigin || link.href === pageUrl) continue;
    if (!unique.has(link.href)) unique.set(link.href, link.label);
  }
  const targets = [...unique.entries()].slice(0, Math.max(0, limit));
  const findings = [];
  let cursor = 0;
  let done = 0;
  onChecked?.(0, targets.length, targets[0]?.[0]);
  const worker = async () => {
    while (cursor < targets.length) {
      if (deadline && Date.now() >= deadline) break;
      const [href, label] = targets[cursor++];
      const where = label ? `“${label}”` : href;
      const pathOf = (() => { try { return new URL(href).pathname; } catch { return href; } })();
      try {
        let res = await context.request.fetch(href, { method: "HEAD", maxRedirects: 5, timeout: LINK_CHECK_TIMEOUT_MS, failOnStatusCode: false });
        // Some servers refuse HEAD outright, and some answer 404/5xx to HEAD for pages that GET
        // fine. Only a GET is allowed to call a link broken.
        if ([405, 501, 403, 404, 410].includes(res.status()) || res.status() >= 500) {
          res = await context.request.fetch(href, { method: "GET", maxRedirects: 5, timeout: LINK_CHECK_TIMEOUT_MS, failOnStatusCode: false });
        }
        const status = res.status();
        if (status === 404 || status === 410) findings.push({ type: "broken_link", severity: "medium", title: `Link ${where} → ${pathOf} answers ${status}`, target: href, url: href });
        else if (status >= 500 && res.headers()["cf-mitigated"] !== "challenge") findings.push({ type: "broken_link", severity: "high", title: `Link ${where} → ${pathOf} answers ${status}`, target: href, url: href });
      } catch (error) {
        // One dropped connection is not a broken link; a second is worth a low-severity note.
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const retry = await context.request.fetch(href, { method: "GET", maxRedirects: 5, timeout: LINK_CHECK_TIMEOUT_MS, failOnStatusCode: false });
          const status = retry.status();
          if (status === 404 || status === 410) findings.push({ type: "broken_link", severity: "medium", title: `Link ${where} → ${pathOf} answers ${status}`, target: href, url: href });
          else if (status >= 500 && retry.headers()["cf-mitigated"] !== "challenge") findings.push({ type: "broken_link", severity: "high", title: `Link ${where} → ${pathOf} answers ${status}`, target: href, url: href });
        } catch (again) {
          findings.push({ type: "broken_link", severity: "low", title: `Link ${where} → ${pathOf} could not be fetched twice (${String(again?.message || again).split("\n")[0].slice(0, 80)})`, target: href, url: href });
        }
      }
      onChecked?.(done += 1, targets.length, href);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LINK_CHECK_CONCURRENCY, targets.length) }, worker));
  findings.sort((a, b) => String(a.target).localeCompare(String(b.target)));
  return { findings, total: unique.size, checked: targets.length };
}

// A viewport frame and the visible content within it, in normalized screenshot coordinates.
async function firstSight(page, file) {
  try {
    // Wait briefly for web fonts to settle if fast, then measure and capture in the same settled
    // frame so bounding boxes align tightly with the visible text and controls in the screenshot.
    await page.evaluate(() => Promise.race([document.fonts?.ready, new Promise((r) => setTimeout(r, 350))])).catch(() => {});
    const { content, controls, all, links } = await page.evaluate(() => {
      const width = window.innerWidth || window.visualViewport?.width || 1280;
      const height = window.innerHeight || window.visualViewport?.height || 800;
      const content = [];
      const controls = [];
      const links = new Map();
      const controlSelector = "a[href],button,[role=button],input:not([type=hidden]),select,textarea";
      const range = document.createRange();
      const round = (n) => Math.round(n * 1e4) / 1e4;
      const cleanLabel = (el, control) => {
        const raw = el.getAttribute("aria-label")
          || (el.matches?.("input,textarea") ? el.getAttribute("placeholder") : "")
          || el.innerText
          || el.textContent
          || "";
        const text = String(raw).replace(/\s+/g, " ").trim();
        if (!text) return "";
        return text.length > 34 ? `${text.slice(0, 31).trim()}…` : text;
      };
      const kindFor = (el) => {
        const tag = el.tagName.toLowerCase();
        if (tag === "h1" || tag === "h2" || tag === "h3" || el.getAttribute("role") === "heading") return "Heading";
        if (tag === "button" || el.getAttribute("role") === "button") return "Button";
        if (tag === "input" || tag === "select" || tag === "textarea") return "Input";
        if (tag === "a") return "Link";
        return "Copy";
      };
      for (const el of document.querySelectorAll(`h1,h2,h3,[role=heading],p,${controlSelector}`)) {
        const control = el.matches(controlSelector);
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        let rect = el.getBoundingClientRect();
        if (!control) {
          if (!el.textContent.trim()) continue;
          range.selectNodeContents(el);
          rect = range.getBoundingClientRect();
        }
        const left = Math.max(0, rect.left);
        const top = Math.max(0, rect.top);
        const right = Math.min(width, rect.right);
        const bottom = Math.min(height, rect.bottom);
        const w = right - left;
        const h = bottom - top;
        if (w < 12 || h < 8 || w * h > width * height * 0.4) continue;
        const front = document.elementFromPoint(left + w / 2, top + h / 2);
        if (!el.contains(front)) continue;
        const label = cleanLabel(el, control);
        const kind = kindFor(el);
        const box = {
          x: round(left / width),
          y: round(top / height),
          w: round(w / width),
          h: round(h / height),
          kind,
          ...(label ? { label } : {}),
        };
        (control ? controls : content).push(box);
        if (el.matches("a[href]") && /^https?:/.test(el.href)) {
          const href = el.href.split("#")[0];
          if (!links.has(href)) links.set(href, box);
        }
      }
      const readingOrder = (boxes) => boxes.sort((a, b) => Math.round(a.y * 24) - Math.round(b.y * 24) || a.x - b.x).slice(0, 24);
      const sortedContent = readingOrder([...content]);
      const sortedControls = readingOrder([...controls]);
      const all = readingOrder([...content, ...controls]);
      return { content: sortedContent, controls: sortedControls, all, links: [...links] };
    }).catch(() => ({ content: [], controls: [], all: [], links: [] }));
    await page.screenshot({ path: file, type: "jpeg", quality: 72, timeout: 4_000 });
    return { file, content, controls, all, links: new Map(links) };
  } catch { return null; }
}

// Studio can suggest visitors from an independently available public document. Never load
// that document into the visited site, follow its links, run its scripts or count it as a test.
async function readPublicPreview(context, target, challenge, fetchPage, robots, deadline) {
  const url = target.href.split("#")[0];
  if (challenge.url !== url || passiveUrlRisk(url) || !robotsAllows(robots, target.pathname + target.search)) return null;
  const timeout = Math.min(5000, deadline ? deadline - Date.now() : Infinity);
  if (timeout <= 0) return null;
  const result = await fetchPage(url, {
    timeout, redirects: 0, maxBytes: 512 * 1024,
    headers: { "user-agent": `tapp-audit/${VERSION} (+https://runtapp.com)`, accept: "text/html" },
  });
  if (result.status !== 200 || result.url !== url || result.challenged || !/^text\/html\b/i.test(result.contentType || "")) return null;
  const blank = await context.newPage();
  try {
    await blank.route("**/*", (route) => route.abort());
    const digest = await blank.evaluate(({ html, url }) => {
      const doc = new DOMParser().parseFromString(html, "text/html");
      doc.querySelectorAll("script,style,noscript,template,svg,[hidden]").forEach((node) => node.remove());
      const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
      const origin = new URL(url).origin;
      const links = new Map();
      for (const a of doc.querySelectorAll("a[href]")) {
        const label = clean(a.getAttribute("aria-label") || a.textContent).slice(0, 80);
        let dest;
        try { dest = new URL(a.getAttribute("href"), url); } catch { continue; }
        if (label.length < 2 || dest.origin !== origin || dest.search || dest.hash || dest.href === url) continue;
        if (!links.has(dest.href)) links.set(dest.href, label);
        if (links.size >= 80) break;
      }
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let text = "";
      while (text.length < 5000 && walker.nextNode()) text += " " + clean(walker.currentNode.data);
      return { title: clean(doc.title).slice(0, 140), text: clean(text).slice(0, 5000), links: [...links] };
    }, { html: result.text, url });
    if (!digest.title || digest.text.length < 80 || challengeVendor(result.text, digest)) return null;
    const links = digest.links.filter(([href]) => !passiveUrlRisk(href) && robotsAllows(robots, new URL(href).pathname))
      .slice(0, 40).map(([href, label]) => ({ href, label }));
    return { url, title: digest.title, text: digest.text, links, vendor: challenge.vendor, status: challenge.status,
      note: `${challenge.vendor === "a bot check" ? "A bot check" : challenge.vendor} stopped tapp’s browser. These suggestions come from public page text. Live visits may also be blocked.` };
  } finally {
    await blank.close().catch(() => {});
  }
}

// One page, inside an already-open context. Collects everything, then (if a capture is open) shoots
// the page and each named element and appends the markers.
async function auditOnePage(context, target, { timeoutMs, linkCheckLimit, capture, blockedRequests = new WeakSet(), observationOnly = false, allowLink = () => true, look = null, deadline = 0 }) {
  const page = await context.newPage();
  const bounded = Math.max(1000, Math.min(60_000, Number(timeoutMs) || NAV_TIMEOUT_MS));
  page.setDefaultTimeout(bounded);
  const origin = target.origin;
  const loadFindings = [];
  const seenLoad = new Set();
  const loadIssue = (type, severity, title, key) => {
    if (seenLoad.has(key)) return;
    seenLoad.add(key);
    loadFindings.push({ type, severity, title, target: key });
  };
  page.on("pageerror", (err) => loadIssue("js_exception", "high", `Uncaught JS exception: ${String(err.message || err).slice(0, 120)}`, `js:${String(err.message || err).slice(0, 120)}`));
  page.on("response", (res) => {
    try {
      // A previous verification document (and its assets) is not part of the destination.
      // The main document's final status is handled by openWebDocument below.
      if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) {
        loadFindings.length = 0;
        seenLoad.clear();
        return;
      }
      const u = new URL(res.url());
      if (u.origin !== origin) return;
      if (res.status() >= 500) loadIssue("network_error", "high", `${res.status()} from ${u.pathname.slice(0, 80)}`, u.pathname);
      else if (res.status() === 404 && res.request().resourceType() !== "document") loadIssue("missing_asset", "medium", `404 asset: ${u.pathname.slice(0, 80)}`, u.pathname);
    } catch { /* unparseable url */ }
  });
  page.on("requestfailed", (req) => {
    try {
      if (blockedRequests.has(req)) return; // Our observation policy is not an application defect.
      const u = new URL(req.url());
      if (u.origin !== origin) return;
      const errorText = req.failure()?.errorText || "?";
      if (!shouldReportWebRequestFailure(errorText)) return;
      loadIssue("network_error", "medium", `Request failed: ${u.pathname.slice(0, 80)} (${errorText})`, u.pathname);
    } catch { /* unparseable url */ }
  });

  try {
    look?.({ step: "open" });
    const { response, html: servedHtml, challenge } = await openWebDocument(page, target.href, {
      timeoutMs: bounded, deadline, onChallenge: (vendor) => look?.({ step: "verification", vendor }),
    });
    if (challenge) {
      if (capture) {
        const name = `evidence_${++capture.evidence}_bot_check.png`;
        await page.screenshot({ path: path.join(capture.dir, name), timeout: 2000 })
          .then(() => { challenge.evidence = name; }).catch(() => {});
      }
      throw Object.assign(new Error(challengeMessage(challenge)), { challenge });
    }
    if (response && response.status() >= 400) throw new Error(`Could not open ${target.href}: HTTP ${response.status()}`);
    // A pop-up in front of the page is the first thing a visitor meets, so it gets its own picture
    // and is reported. Then tapp looks past it: it is hidden in tapp's own browser, nothing on the
    // site is pressed or answered. Until 2026-12-28 the scan only reported it, and every picture
    // the owner and the model saw was a picture of the pop-up.
    const popups = [];
    let popupPicture = "", pictured = 0;
    const lookPast = () => hidePopups(page, { before: async (layers) => {
      // One picture a page: of the biggest, which is the one reported.
      const biggest = Math.max(0, ...layers.filter((layer) => layer.heading || layer.labels.length).map((layer) => layer.share));
      if (!capture || biggest <= pictured) return;
      const name = `popup_${capture.states + 1}.jpg`;
      await page.screenshot({ path: path.join(capture.dir, name), type: "jpeg", quality: 72, timeout: 4_000 }).then(() => { popupPicture = name; pictured = biggest; }).catch(() => {});
    } }).then((hidden) => { popups.push(...hidden); }).catch(() => {});
    const takeSight = look && capture
      ? async (name) => { await lookPast(); return firstSight(page, path.join(capture.dir, `look_${capture.states + 1}_${name}.jpg`)); }
      : null;
    const preview = takeSight?.("preview").then((sight) => {
      if (sight && (sight.content.length || sight.controls.length)) {
        look({ step: "see", file: sight.file, boxes: sight.content.length ? sight.content : sight.controls, allBoxes: sight.all });
      }
      return sight;
    });
    await waitForWebStability(page, { timeoutMs: Math.min(5_000, bounded) });
    const early = await preview;
    await lookPast();
    const sight = takeSight ? await takeSight("settled") || early : null;
    if (sight && !(early?.content.length || early?.controls.length)) {
      look({ step: "see", file: sight.file, boxes: sight.content.length ? sight.content : sight.controls, allBoxes: sight.all });
    }
    look?.({ step: "controls", ...(sight ? { file: sight.file } : {}), boxes: sight?.controls || [], ...(sight?.all?.length ? { allBoxes: sight.all } : {}) });
    // The pop-up's own controls are part of what was served: a dead button in it is still dead.
    await showPopups(page);
    const controls = await auditStructuralControls(page);
    await lookPast();
    look?.({ step: "controls", count: controls.controlCount, boxes: sight?.controls || [], ...(sight?.all?.length ? { allBoxes: sight.all } : {}) });
    const health = await auditPageHealth(page);
    const allowedLinks = health.links.filter(allowLink);
    const links = await checkLinks(context, allowedLinks, { limit: linkCheckLimit, pageUrl: page.url(), deadline, onChecked: look ? (done, total, href) => {
      const box = sight?.links.get(href);
      if (total) look({ step: "links", done, total, boxes: box ? [box] : [] });
    } : null });

    const structural = auditFindingsFromControls(controls.dead).map((f, i) => ({ ...f, selector: controls.dead[i].selector }));
    const findings = [...structural, ...healthFindings(health.findings), ...loadFindings, ...links.findings];
    // Things a person would notice and not like — counted and listed apart from defects, so the
    // issue count never quietly includes opinions. See page-observations.js.
    look?.({ step: "problems", boxes: sight?.all?.length ? sight.all : (sight?.content || []), ...(sight?.all?.length ? { allBoxes: sight.all } : {}) });
    const observations = observationFindings(await collectPageObservations(page));
    await lookPast();
    // What a visitor meets first, named with the way out it offers.
    const met = popups.filter((layer) => layer.heading || layer.labels.length).sort((a, b) => b.share - a.share)[0] || null;
    const wayOut = met ? chooseOverlayDismissal(met.labels.flatMap((entry) => [entry.label, entry.also])) : null;
    if (met) {
      const size = met.share >= 85 ? "the whole screen" : met.share >= 40 ? "about half the screen" : "part of the screen";
      observations.push({
        category: "polish", severity: met.share >= 40 ? "medium" : "low", type: "blocking_overlay",
        title: `A pop-up covers ${size} when the page opens${met.heading ? `: “${met.heading}”` : ""}${wayOut ? ` (its way out is “${wayOut}”)` : ""}`,
        target: met.heading || met.labels[0]?.label || "overlay",
        ...(popupPicture ? { evidence: popupPicture } : {}),
      });
    }
    // Rare: something put it straight back. Then the pictures really are of the pop-up; say so.
    const stillCovered = (await popupsInFront(page, { minShare: 25 })).length > 0;
    // What an assistant acting for a customer meets on this page — a third kind, apart from
    // defects and from what a person would notice. See agent-readiness.js.
    const forAssistants = agentReadinessFindings(await collectAgentReadiness(page, { servedHtml, isHome: target.pathname === "/" }));
    const screen = target.pathname + target.search;
    for (const f of [...findings, ...observations, ...forAssistants]) { f.screen = screen; if (!f.url) f.url = page.url(); }

    // Where this page's screenshot landed, so a live viewer can show the page being audited
    // instead of an empty panel. Absolute, because that is what the progress channel forwards.
    let statePath = "";
    let framePath = "";
    if (capture) {
      look?.({ step: "pictures", boxes: [] });
      await lookPast();
      capture.states += 1;
      const stateName = `state_${capture.states}_${slug(target.pathname === "/" ? (controls.title || "home") : target.pathname)}.png`;
      statePath = path.join(capture.dir, stateName);
      await page.screenshot({ path: statePath, fullPage: true }).catch(() => page.screenshot({ path: statePath }).catch(() => {}));
      // Evidence wants the whole page; a live viewer wants what a person would be looking at. A
      // full-page shot of a long marketing page is a tall sliver once it is fitted into a
      // device stage, so write a viewport-shaped frame alongside it for anything watching.
      framePath = path.join(capture.dir, `frame_${capture.states}.png`);
      await lookPast();
      await page.screenshot({ path: framePath }).catch(() => { framePath = statePath; });
      capture.emit("STATE", { screen, url: page.url(), elements: controls.controlCount, role: "page", controls: controls.dead.map((d) => d.label).filter(Boolean).slice(0, 40), inputs: [], settled: true, screenshot: stateName });
      for (const f of [...findings, ...observations, ...forAssistants]) {
        if (f.selector) {
          capture.evidence += 1;
          const name = `evidence_${capture.evidence}_${slug(f.type)}.png`;
          const shot = await captureElementEvidence(page, page.locator(f.selector), capture.dir, name);
          if (shot) f.evidence = shot;
        }
        capture.emit("ISSUE", { type: f.type, severity: f.severity, ...(f.category ? { category: f.category } : {}), title: f.title, screen, ...(f.target ? { target: f.target } : {}), url: f.url, ...(f.evidence ? { evidence: f.evidence } : {}) });
      }
    }
    for (const f of [...findings, ...observations, ...forAssistants]) delete f.selector;
    const protection = await botProtectionOn(page);
    await lookPast();
    const pageDigest = await page.evaluate(() => {
      const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
      const vis = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const st = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity) !== 0 && r.width > 0 && r.height > 0;
      };
      const headings = [...document.querySelectorAll("h1,h2,h3")].filter(vis).map((e) => clean(e.innerText || e.textContent)).filter(Boolean).slice(0, 6);
      const buttons = [...document.querySelectorAll("button,a[href],[role=button]")].filter(vis).map((e) => clean(e.getAttribute("aria-label") || e.textContent)).filter((t) => t.length >= 2 && t.length <= 50).slice(0, 80);
      const inputs = [...document.querySelectorAll("input,textarea,select")].filter(vis).map((e) => clean(e.getAttribute("placeholder") || e.getAttribute("aria-label") || e.getAttribute("name") || "")).filter(Boolean).slice(0, 6);
      const text = clean(document.body?.innerText || "").slice(0, 5000);
      return { headings, buttons: [...new Set(buttons)].slice(0, 40), inputs: [...new Set(inputs)], excerpt: text.slice(0, 650), text };
    }).catch(() => null);

    return {
      url: page.url(),
      title: controls.title,
      ...(pageDigest ? { pageDigest: { ...pageDigest, ...(met ? { popup: { says: met.heading || met.text.slice(0, 90), offers: [...new Set(met.labels.map((entry) => entry.label))].slice(0, 6) } } : {}) } } : {}),
      observations,
      forAssistants,
      ...(forAssistants.some((f) => f.type === "bot_check") ? { botCheck: true } : {}),
      ...(protection?.where === "form" ? { protectedForm: { vendor: protection.vendor, forms: protection.forms, path: new URL(page.url()).pathname } } : {}),
      ...(observationOnly ? { visibleText: await page.locator("body").innerText({ timeout: bounded }).then(text => text.slice(0, 12000)).catch(() => ""),
        visibleTextLimit: 12000 } : {}),
      ...(page.video() ? { recording: path.basename(await page.video().path()) } : {}),
      controlsExamined: controls.controlCount,
      linksChecked: { total: links.total, checked: links.checked },
      // Why the wiring-dependent checks were skipped on this page, if they were.
      ...(controls.wiringUnverifiable ? { wiringUnverifiable: controls.wiringUnverifiable } : {}),
      findings,
      ...(met ? { popup: { heading: met.heading, share: met.share, wayOut } } : {}),
      ...(stillCovered ? { blockedByOverlay: true } : {}),
      ...(statePath ? { screenshot: statePath } : {}),
      ...(framePath ? { frame: framePath } : {}),
      links: allowedLinks,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

function openCapture(capturesDir, id) {
  const dir = path.join(capturesDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const markersFd = fs.openSync(path.join(dir, "ocqa-markers.txt"), "w");
  return {
    id, dir, states: 0, evidence: 0, markersFd,
    emit(kind, payload) { fs.writeSync(markersFd, `OCQA_${kind}:${JSON.stringify(payload)}\n`); },
    close() { try { fs.closeSync(markersFd); } catch { /* already closed */ } },
  };
}

export function auditCaptureId(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `web-audit-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

function finalizeCapture(capture, { startUrl, pages, findings, robotsBlocked, scope, observationLimits = [], skippedLinks = [], publicPreview }) {
  const stop = publicPreview ? "bot-check" : "audit-complete";
  capture.emit("COMPLETE", { actions: 0, screens: pages.length, credentialsProvided: false, credentialsUsed: false, timedOut: false, stop, readOnly: true, robotsBlocked });
  capture.close();
  const markers = path.join(capture.dir, "ocqa-markers.txt");
  const report = buildQaReport(markers, { platform: "web", target: startUrl });
  if (!report) return null;
  // The exploration report's coverage floor and wording assume clicks; an audit has none by design.
  const counts = report.deterministicFindingCounts || report.findingCounts || { critical: 0, high: 0, medium: 0, low: 0 };
  Object.assign(report, {
    kind: "tapp-structural-audit",
    readOnly: true,
    inconclusive: observationLimits.length > 0,
    runStatus: publicPreview ? "limited" : "completed",
    stopReason: stop,
    ...(publicPreview ? { publicPreview: { title: publicPreview.title, links: publicPreview.links } } : {}),
    headline: publicPreview ? publicPreview.note : observationLimits.length > 0
      ? `Passive audit of ${pages.length} page(s): ${findings.length} finding(s). Observation restrictions limited rendering; inspect those limits before attributing findings to the app.`
      : findings.length === 0
      ? `Read-only audit of ${pages.length} page(s) — nothing broken was observed. Nothing was clicked; this says the page is served without structural defects, not that the product works.`
      : `${findings.length} defect(s) observed on ${pages.length} page(s) without clicking anything (${counts.critical} critical, ${counts.high} high, ${counts.medium} medium, ${counts.low} low).`,
    checkedFor: scope.checkedFor,
    notChecked: [...scope.notChecked, ...observationLimits, ...(skippedLinks.length ? ["Potential action/signed links and robots exclusions were not fetched; see skippedLinks."] : [])],
    skippedLinks,
    conditionsNotReached: observationLimits,
  });
  fs.writeFileSync(path.join(capture.dir, "report.json"), JSON.stringify(report, null, 2));
  // The capture-local UI map is what ties a page screenshot to the findings on that page for
  // every consumer that reads explore captures (the Studio, Clien's evidence slides).
  try { writeUiMap(path.join(capture.dir, "ui-map.json"), buildUiMapFromMarkers({ markersPath: markers, platform: "web", target: startUrl, runId: capture.id })); }
  catch { /* the map is a convenience; the report and markers are the evidence */ }
  writeHtmlReport(capture.dir, { report, label: "Read-only audit" });
  return report;
}

// The same defect seen on several pages (site-wide navigation, a footer, a missing viewport
// meta) is one issue. Keyed by type and target; the title is the first one seen.
export function dedupeSiteIssues(findings = []) {
  const byKey = new Map();
  for (const f of findings) {
    const key = `${f.type}|${f.target ?? f.title}`;
    const page = f.screen || f.url || "";
    const existing = byKey.get(key);
    if (existing) {
      if (page && !existing.pages.includes(page)) existing.pages.push(page);
      existing.occurrences += 1;
      continue;
    }
    byKey.set(key, { type: f.type, severity: f.severity, ...(f.category ? { category: f.category } : {}), title: f.title, target: f.target ?? null, evidence: f.evidence || null, pages: page ? [page] : [], occurrences: 1 });
  }
  const rank = { critical: 0, high: 1, medium: 2, low: 3 };
  return [...byKey.values()].sort((a, b) => (rank[a.severity] ?? 4) - (rank[b.severity] ?? 4) || b.pages.length - a.pages.length);
}

// Audit a site: the start page and, with pages > 1, same-origin links discovered on audited pages
// (breadth-first, robots.txt honoured, one request at a time with a pause between pages).
export async function auditWebSite({
  url, pages = 1, timeoutMs = NAV_TIMEOUT_MS, device = "", viewport = "",
  linkCheckLimit = AUDIT_LINK_CHECK_LIMIT, delayMs = AUDIT_CRAWL_DELAY_MS, maxDurationMs = 0,
  capturesDir = "", captureId = "", onPage = null, onLook = null, observationOnly = false, recordVideo = false,
  publicPreviewFetch = null,
}) {
  let start;
  try { start = new URL(url); }
  catch { throw new Error("Audit needs a valid http(s) URL"); }
  if (!/^https?:$/.test(start.protocol)) throw new Error("Audit needs a valid http(s) URL");
  if (observationOnly && passiveUrlRisk(start.href)) throw new Error("Passive checks cannot open signed or potentially state-changing links");
  const maxPages = Math.max(1, Math.min(200, Number(pages) || 1));

  // onLook hears what is happening while it happens; onPage hears about a page once it is done. A
  // watcher that throws must never stop the audit.
  const tell = typeof onLook === "function" ? (event) => { try { onLook(event); } catch { /* watching is optional */ } } : null;
  tell?.({ step: "start" });
  const { chromium, devices } = await loadPlaywright();
  const browser = await launchWebBrowser(chromium, webBrowserLaunchOptions(process.env, {}));
  const capture = capturesDir ? openCapture(capturesDir, captureId || auditCaptureId()) : null;
  const provenance = capture ? writeCaptureProvenance(capture.dir, { kind: "audit", platform: "web", target: start.href }) : null;
  try {
    const contextOptions = webContextOptions({ device, viewport, devices });
    // Identify ourselves to sites we do not own; the default UA is kept so rendering is unchanged.
    const probe = await browser.newContext(contextOptions);
    const defaultUa = contextOptions.userAgent || await (await probe.newPage()).evaluate(() => navigator.userAgent).catch(() => "");
    await probe.close();
    const context = await browser.newContext({ ...contextOptions,
      ...(observationOnly ? { serviceWorkers: "block", acceptDownloads: false } : {}),
      ...(recordVideo && capture ? { recordVideo: { dir: capture.dir } } : {}),
      userAgent: `${defaultUa} tapp-audit/${VERSION} (+https://runtapp.com)`.trim() });
    const blockedRequests = new WeakSet();
    const observationLimits = new Set();
    if (observationOnly) {
      // Enforce the passive path even if page JavaScript tries to submit data.
      // No login/storage state or application credentials enter this fresh context.
      await context.route("**/*", async route => {
        const request = route.request();
        const method = request.method();
        const risk = passiveUrlRisk(request.url());
        if (!["GET", "HEAD"].includes(method) || risk) {
          blockedRequests.add(request);
          observationLimits.add(risk ? "A possible action or signed resource URL was blocked; dependent content was not verified."
            : `${method} requests were blocked; content depending on those requests was not verified.`);
          await route.abort("blockedbyclient");
          return;
        }
        await route.continue();
      });
      if (typeof context.routeWebSocket !== "function") throw new Error("Passive hosted checks require a Playwright version with WebSocket routing");
      await context.routeWebSocket("**/*", socket => {
        observationLimits.add("WebSockets were blocked; live content depending on them was not verified.");
        socket.close();
      });
    }
    await installWebListenerTracking(context);
    if (capture) capture.emit("CONTEXT", { ...(String(device || "").trim() ? { device: String(device).trim() } : {}), viewport: contextOptions.viewport, deviceScaleFactor: contextOptions.deviceScaleFactor ?? 1, mode: "audit", readOnly: true });

    // robots.txt is read for every audit: it decides what a crawl may open, and it is the first
    // thing an assistant reads about a site (agent-readiness.js).
    let robots = [];
    try {
      const res = await context.request.get(new URL("/robots.txt", start).href, { timeout: 5_000, failOnStatusCode: false });
      if (res.ok()) robots = parseRobots(await res.text());
    } catch { /* unreachable robots.txt: everything allowed */ }

    const results = [];
    const challenges = [];
    let publicPreview = null;
    const robotsBlocked = [];
    const skippedLinks = new Map();
    const allowLink = link => {
      if (!observationOnly) return true;
      const url = new URL(link.href);
      const reason = passiveUrlRisk(link.href) || (url.origin === start.origin && !robotsAllows(robots, url.pathname) ? "robots-excluded" : null);
      if (!reason) return true;
      if (skippedLinks.size < 100) skippedLinks.set(link.href, { path: url.pathname, reason });
      return false;
    };
    const queued = new Set([start.href]);
    const queue = [start];
    let linksTotal = 0;
    let linksChecked = 0;
    const deadline = maxDurationMs > 0 ? Date.now() + Number(maxDurationMs) : 0;
    while (queue.length && results.length < maxPages) {
      if (results.length > 0 && deadline && Date.now() >= deadline) break;
      const target = queue.shift();
      if (observationOnly && !robotsAllows(robots, target.pathname)) {
        robotsBlocked.push(target.href);
        observationLimits.add("robots.txt excluded a requested page; it was not inspected.");
        continue;
      }
      if (results.length > 0) {
        if (!robotsAllows(robots, target.pathname)) { robotsBlocked.push(target.href); continue; }
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      }
      let result;
      try {
        result = await auditOnePage(context, target, { timeoutMs, linkCheckLimit, capture, blockedRequests, observationOnly, allowLink, deadline,
          look: tell ? (event) => tell({ ...event, page: results.length + 1, path: target.pathname }) : null });
      } catch (error) {
        if (error.challenge) {
          const { vendor, evidence } = error.challenge;
          const [finding] = agentReadinessFindings([{ kind: "bot_check", vendor }]);
          const issue = { ...finding, screen: target.pathname, url: target.href, ...(evidence ? { evidence } : {}) };
          challenges.push(issue);
          capture?.emit("ISSUE", issue);
          if (results.length === 0) {
            // Only the Studio's visitor picker may use a public preview. A regular audit
            // still needs a rendered page, and a restricted observation never adds a GET.
            if (!publicPreviewFetch || observationOnly) throw error;
            tell?.({ step: "preview", vendor });
            publicPreview = await readPublicPreview(context, target, error.challenge, publicPreviewFetch, robots, deadline).catch(() => null);
            if (!publicPreview) throw error;
            observationLimits.add(publicPreview.note);
          } else {
            observationLimits.add(`${vendor} stopped tapp’s browser on ${target.pathname}. The remaining pages were not checked.`);
          }
          break;
        }
        if (results.length === 0) throw error;
        result = { url: target.href, title: "", controlsExamined: 0, linksChecked: { total: 0, checked: 0 }, links: [],
          findings: [{ type: "broken_link", severity: "medium", title: `Page ${target.pathname} did not open: ${String(error?.message || error).slice(0, 120)}`, target: target.href, url: target.href, screen: target.pathname }] };
      }
      linksTotal += result.linksChecked.total;
      linksChecked += result.linksChecked.checked;
      const { links, ...pageResult } = result;
      results.push({ ...pageResult, ...(observationOnly ? { observedLinks: links.slice(0, 100),
        observedLinksTruncated: links.length > 100 } : {}) });
      if (typeof onPage === "function") onPage(pageResult, results.length);
      // A link the HEAD check already found broken is reported; opening it would only repeat the finding.
      const broken = new Set(pageResult.findings.filter((f) => f.type === "broken_link").map((f) => f.target));
      for (const link of links) {
        if (!link.sameOrigin || queued.has(link.href) || broken.has(link.href) || queued.size >= maxPages * 4) continue;
        let next;
        try { next = new URL(link.href); } catch { continue; }
        if (observationOnly && next.origin !== start.origin) continue;
        // "/index.html" is "/" under another name; reading it twice wastes one of very few pages.
        const plain = new URL(next.pathname.replace(/\/index\.(?:html?|php)$/i, "/"), next.origin).href;
        if (plain !== next.href && !next.search && queued.has(plain)) continue;
        if (/\.(pdf|zip|png|jpe?g|gif|svg|webp|mp4|mp3|css|js|xml|ico)$/i.test(next.pathname)) continue;
        queued.add(next.href);
        queue.push(next);
      }
    }

    // Closing the context finalizes page recordings before evidence is uploaded.
    await context.close();
    const findings = results.flatMap((r) => r.findings);
    const observations = dedupeSiteIssues(results.flatMap((r) => r.observations || []));
    // What an assistant acting for a customer meets: robots.txt for the site, then each page.
    const robotsUrl = new URL("/robots.txt", start).href;
    const siteForAssistants = agentReadinessFindings(robotsKeepsAssistantsOut((agent) => robotsAllows(robots, "/", agent))).map((f) => ({ ...f, screen: "/", url: robotsUrl }));
    if (capture) for (const f of siteForAssistants) capture.emit("ISSUE", { type: f.type, severity: f.severity, category: f.category, title: f.title, screen: "/", target: f.target, url: robotsUrl });
    const forAssistants = dedupeSiteIssues([...siteForAssistants, ...challenges, ...results.flatMap((r) => r.forAssistants || [])]);
    const botChecks = challenges.length + results.filter((r) => r.botCheck).length;
    const protectedForms = results.map((r) => r.protectedForm).filter(Boolean);
    const coveredPages = results.filter((r) => r.blockedByOverlay).length;
    const issues = dedupeSiteIssues(findings);
    const observationSplit = splitObservations(observations);
    const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const f of findings) if (f.severity in bySeverity) bySeverity[f.severity] += 1;
    const wiringUnverifiable = results.map((r) => r.wiringUnverifiable).filter(Boolean);
    const scope = auditScope({ linksChecked: { total: linksTotal, checked: linksChecked }, pages: results.length, wiringUnverifiable, botChecks, protectedForms, publicPreview });
    const summary = {
      kind: "tapp-structural-audit",
      readOnly: true,
      ...(challenges.length ? { inconclusive: true, observationLimits: [...observationLimits] } : {}),
      ...(publicPreview ? { publicPreview } : {}),
      ...(observationOnly ? { observationOnly: true, observationLimits: [...observationLimits],
        inconclusive: observationLimits.size > 0,
        observationPolicy: "Fresh unauthenticated browser; no interactions; GET/HEAD only; no WebSockets or service workers. Page loads may still generate server logs and analytics. Restricted rendering may affect findings." } : {}),
      url: start.href,
      pagesAudited: results.length,
      pagesWithUnverifiableWiring: wiringUnverifiable.length,
      pagesQueued: queue.length,
      robotsBlocked,
      ...(observationOnly ? { skippedLinks: [...skippedLinks.values()], skippedLinksLimit: 100 } : {}),
      findingCounts: { ...bySeverity, total: findings.length },
      // One entry per distinct defect across the site, with the pages it appears on: a footer
      // link that answers 404 on six pages is one thing to fix, and one line in an email.
      issues,
      issueCount: issues.length,
      // Not defects: things a person would notice and not like, kept in their own list so the
      // issue count stays a count of things that are broken.
      observations,
      observationCount: observations.length,
      // The same list split by whether a person decided it wrongly or a threshold measured it:
      // unfinished copy and a clipped sentence are worth a summary line, thirty contrast
      // ratios are worth a number. Both keep their full detail in `observations`.
      notableObservationCount: observationSplit.notable.length,
      presentationLintCount: observationSplit.lint.length,
      lookedForAlso: OBSERVATION_SCOPE,
      // The third kind: what an assistant acting for a customer meets. Never a defect, never
      // merged with the two counts above.
      forAssistants,
      forAssistantsCount: forAssistants.length,
      checkedFor: scope.checkedFor,
      notChecked: [
        ...scope.notChecked,
        ...(results.some((r) => r.popup) ? ["whether the pop-up can be closed: tapp hid it in its own browser to read the page, and pressed nothing on the site"] : []),
        ...(coveredPages ? [`whatever a pop-up covered on ${coveredPages} page(s): it came straight back when tapp looked past it`] : []),
        ...observationLimits,
        ...(skippedLinks.size ? ["Potential action/signed links and robots exclusions were not fetched; see skippedLinks."] : []),
      ],
      pages: results,
      capture: null,
    };
    if (capture) {
      finalizeCapture(capture, { startUrl: start.href, pages: results, findings, robotsBlocked, scope, observationLimits: [...observationLimits], skippedLinks: [...skippedLinks.values()], publicPreview });
      summary.capture = { id: capture.id, path: capture.dir, report: path.join(capture.dir, "report.html"), provenance };
      fs.writeFileSync(path.join(capture.dir, "audit.json"), JSON.stringify(summary, null, 2));
    }
    return summary;
  } finally {
    if (capture) capture.close();
    await browser.close().catch(() => {});
  }
}

// One page. The shape existing callers and tests rely on, plus `capture` when a captures dir is given.
export async function auditWebPage({ url, timeoutMs = NAV_TIMEOUT_MS, device = "", viewport = "", linkCheckLimit = AUDIT_LINK_CHECK_LIMIT, capturesDir = "", captureId = "" }) {
  const site = await auditWebSite({ url, pages: 1, timeoutMs, device, viewport, linkCheckLimit, capturesDir, captureId });
  const page = site.pages[0];
  return {
    url: page.url,
    title: page.title,
    controlsExamined: page.controlsExamined,
    linksChecked: page.linksChecked,
    findings: page.findings,
    observations: page.observations || [],
    forAssistants: page.forAssistants || [],
    checkedFor: site.checkedFor,
    notChecked: site.notChecked,
    capture: site.capture,
  };
}
