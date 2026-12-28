// What a web session does to a page — one implementation, two front doors.
//
// The MCP server (`tapp_session`) and the CLI (`tapp session`) hold a session differently: the
// MCP server keeps the browser in memory because it is long-lived, while the CLI reconnects to a
// browser it left running. What they DO to the page once they have it must not differ, so it
// lives here and both import it. Two copies of this is how `look --text` came to exist on one
// surface and not the other (2026-12-06).
import { signInOnPage, EDITABLE_SELECTOR, humanClick } from "./web-flow.js";
import { botProtectionOn } from "./bot-protection.js";
import { describeTapEffects, watchTapEffects } from "./web-tap-effects.js";
import { readConversations, waitForConversationToSettle, conversationSummary } from "./chat-conversation.js";
import { sourceReport, networkReport, siteRequest, evaluateInPage, runSessionScript } from "./web-inspect.js";

// Actions that read the site rather than act on it (TM-1495 batch 4): they return text in
// `data`, change nothing on screen, and are never recorded as steps of a journey.
export const WEB_INSPECT_ACTIONS = Object.freeze(["text", "source", "network", "request", "evaluate", "script"]);

export async function webSessionSnapshot(page) {
  const snapshot = await page.evaluate(() => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return false;
      return rect.width > 0 && rect.height > 0;
    };
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const isCovered = (element, rect) => {
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      if (cx < 0 || cy < 0 || cx > vw || cy > vh) return false;
      const top = document.elementFromPoint(cx, cy);
      if (!top) return false;
      return top !== element && !element.contains(top) && !top.contains(element);
    };

    // Detect an active top-layer modal, dialog, cookie banner, or fixed overlay.
    // Modern React/Radix/MUI portals render modals at the very end of <body>, so without
    // top-layer detection they get truncated after background elements that are occluded.
    const findOverlayContainer = () => {
      const explicit = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],dialog[open]')]
        .filter((el) => el instanceof HTMLElement && visible(el));
      if (explicit.length) return explicit[explicit.length - 1];
      // Heuristic: probe the center of the viewport; if it lands inside a position:fixed/sticky
      // container with elevated z-index or a full-screen backdrop, treat that as the active modal.
      const centerHit = document.elementFromPoint(vw / 2, vh / 2);
      let cur = centerHit instanceof HTMLElement ? centerHit : null;
      let candidate = null;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const st = getComputedStyle(cur);
        const r = cur.getBoundingClientRect();
        const z = Number.parseInt(st.zIndex, 10);
        if (st.position === "fixed" && (Number.isFinite(z) && z >= 10 || (r.width >= vw * 0.85 && r.height >= vh * 0.85))) {
          candidate = cur;
        }
        cur = cur.parentElement;
      }
      if (candidate) {
        // Ignore fixed navbars/headers/toasts that don't actually cover the center or have no backdrop.
        const r = candidate.getBoundingClientRect();
        const bg = getComputedStyle(candidate).backgroundColor || "";
        const looksBlocking = (r.width >= vw * 0.85 && r.height >= vh * 0.85) || /rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0\.[2-9]/i.test(bg) || candidate.querySelector("button,a[href],input,[role=button]");
        if (looksBlocking && r.height >= vh * 0.25) return candidate;
      }
      return null;
    };

    const overlayEl = findOverlayContainer();
    const inOverlay = (el) => Boolean(overlayEl && (overlayEl === el || overlayEl.contains(el)));

    const interactiveSel = "button,a[href],input,textarea,select,[role=button],[role=tab],[role=checkbox],[role=switch],[role=menuitem],[role=option],[role=radio],[role=combobox]";
    const contentSel = "[role=status],[role=alert],[role=dialog],h1,h2,h3,td,th,p,li";
    const interactiveNodes = [...document.querySelectorAll(interactiveSel)].filter((element) => element instanceof HTMLElement && visible(element));

    // Also pick up clickable non-semantic close icons (× / ✕ / SVG close divs) inside an active overlay.
    if (overlayEl) {
      const seenInit = new Set(interactiveNodes);
      for (const el of overlayEl.querySelectorAll("div,span,svg,i,[class*='close' i],[id*='close' i],[aria-label*='close' i]")) {
        if (!(el instanceof HTMLElement) || seenInit.has(el) || !visible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 12 || r.width > 72 || r.height < 12 || r.height > 72) continue;
        const st = getComputedStyle(el);
        const txt = (el.textContent || "").trim();
        const closeHint = st.cursor === "pointer" || /^[×✕xX]$/.test(txt) || /close|dismiss|skip/i.test(`${el.className || ""} ${el.getAttribute("aria-label") || ""}`);
        if (closeHint) { interactiveNodes.push(el); seenInit.add(el); }
      }
    }

    const seenNodes = new Set(interactiveNodes);
    const contentNodes = [...document.querySelectorAll(contentSel)].filter((element) => element instanceof HTMLElement && !seenNodes.has(element) && visible(element));

    const inFixedLayer = (el) => {
      let cur = el;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const st = getComputedStyle(cur);
        const z = Number.parseInt(st.zIndex, 10);
        if (st.position === "fixed" && (!Number.isNaN(z) ? z >= 10 : true)) return true;
        cur = cur.parentElement;
      }
      return false;
    };

    // Prioritize top-layer modal/overlay controls first, then floating fixed banners (cookie/promo),
    // then visible unoccluded controls, then below-the-fold controls, then occluded background.
    const rankedInteractive = interactiveNodes.map((element, index) => {
      const rect = element.getBoundingClientRect();
      const insideOverlay = inOverlay(element);
      const occluded = (overlayEl && !insideOverlay) || isCovered(element, rect);
      const inViewport = rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
      const fixedPopup = !occluded && inViewport && inFixedLayer(element);
      const priority = insideOverlay ? 0 : (fixedPopup ? 1 : (!occluded && inViewport ? 2 : (!occluded ? 3 : 4)));
      return { element, index, insideOverlay, occluded, priority };
    }).sort((a, b) => a.priority - b.priority || a.index - b.index);

    const orderedNodes = [
      ...rankedInteractive.map((entry) => entry),
      ...contentNodes.map((element, index) => {
        const insideOverlay = inOverlay(element);
        return { element, index: 10000 + index, insideOverlay, occluded: Boolean(overlayEl && !insideOverlay), priority: insideOverlay ? 0 : 4 };
      }),
    ];

    // A carousel slide parked beside the visible one sits inside the page horizontally but is cut
    // off by its track's overflow; nobody can press it until the carousel moves
    // (real-web corpus, 2026-12-20: Framer, Shopify, Webflow).
    const clippedAway = (element, rect) => {
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      for (let cur = element.parentElement, depth = 0; cur && cur !== document.body && depth < 12; cur = cur.parentElement, depth += 1) {
        const st = getComputedStyle(cur);
        // Only a container that hides its overflow; one that scrolls can be scrolled to the item.
        const clipsX = /hidden|clip/.test(st.overflowX);
        const clipsY = /hidden|clip/.test(st.overflowY);
        if (!clipsX && !clipsY) continue;
        const box = cur.getBoundingClientRect();
        if ((clipsX && (cx < box.left || cx > box.right)) || (clipsY && (cy < box.top || cy > box.bottom))) return true;
      }
      return false;
    };
    const listed = new Map();
    window.__tappListed = listed;
    const controls = orderedNodes
      .slice(0, 250)
      .map(({ element, insideOverlay, occluded: coveredOrBehind }) => {
        const rect = element.getBoundingClientRect();
        // A closed off-canvas drawer keeps its controls just left or right of the screen; nobody
        // can scroll sideways to them, so they are not tappable (real-web probe, 2026-12-20).
        // A 1×1 "skip to content" link (screen-reader only until focused) cannot be clicked either.
        const offCanvas = rect.right <= 0 || rect.left >= vw || clippedAway(element, rect) || (rect.width <= 2 && rect.height <= 2);
        const occluded = coveredOrBehind || offCanvas;
        const isSelect = element instanceof HTMLSelectElement;
        // <input type=submit|button|image|reset> is a button to a person, not a field to type in.
        const isInputButton = element instanceof HTMLInputElement && /^(submit|button|image|reset)$/i.test(element.type);
        const isInput = element instanceof HTMLInputElement && !isInputButton;
        const isTextarea = element instanceof HTMLTextAreaElement;
        const secure = isInput && element.type === "password";
        const isCheckable = (isInput && (element.type === "checkbox" || element.type === "radio")) || element.matches("[role=checkbox],[role=switch],[role=radio]");
        const labelSource = isSelect
          ? (element.getAttribute("aria-label") || element.labels?.[0]?.textContent || element.getAttribute("name") || element.id || "")
          : (element.getAttribute("aria-label") || (isInputButton ? (element.value || element.getAttribute("alt")) : "") || element.labels?.[0]?.textContent || element.textContent || element.getAttribute("placeholder") || element.getAttribute("name") || element.id || "");
        let label = String(labelSource).replace(/\s+/g, " ").trim().slice(0, 160);
        if (!label && insideOverlay && /close|dismiss|skip/i.test(`${element.className || ""} ${element.id || ""}`)) label = "Close";
        const interactive = element.matches(interactiveSel) || (insideOverlay && getComputedStyle(element).cursor === "pointer");
        const disabled = Boolean(element.disabled || element.getAttribute("aria-disabled") === "true");
        let value = "";
        if (isSelect) value = String(element.selectedOptions?.[0]?.textContent || element.value || "").replace(/\s+/g, " ").trim().slice(0, 120);
        else if ((isInput && !secure && !isCheckable) || isTextarea) value = String(element.value || "").slice(0, 120);
        const checked = isCheckable
          ? (isInput ? Boolean(element.checked) : element.getAttribute("aria-checked") === "true")
          : undefined;
        const selected = element.getAttribute("aria-selected") === "true" ? true : undefined;
        const expanded = element.hasAttribute("aria-expanded") ? element.getAttribute("aria-expanded") === "true" : undefined;
        const validation = (isInput || isTextarea || isSelect) && element.validationMessage ? String(element.validationMessage).slice(0, 120) : "";
        const listedId = element.getAttribute("data-testid") || element.id || element.getAttribute("name") || "";
        for (const key of new Set([listedId, label].filter(Boolean))) {
          if (!listed.has(key)) listed.set(key, []);
          listed.get(key).push(element);
        }
        return {
          id: listedId,
          label,
          type: element.getAttribute("role") || element.tagName.toLowerCase(),
          role: element.getAttribute("role") || (isInputButton || element.matches("button,[role=button]") ? "button" : element.matches("a") ? "link" : element.matches("input,textarea,select") ? "input" : interactive ? "button" : "text"),
          enabled: !disabled,
          hittable: interactive && !disabled && !occluded,
          clickable: (element.matches("button,a,[role=button],[role=tab],[role=checkbox],[role=switch],[role=menuitem],[role=option],[role=radio]") || interactive) && !disabled && !occluded,
          ...(insideOverlay ? { inOverlay: true } : {}),
          ...(occluded ? { occluded: true } : {}),
          secure,
          ...(value ? { value } : {}),
          ...(checked !== undefined ? { checked } : {}),
          ...(selected !== undefined ? { selected } : {}),
          ...(expanded !== undefined ? { expanded } : {}),
          ...(validation ? { validation } : {}),
          frame: { x:Math.round(rect.x), y:Math.round(rect.y), width:Math.round(rect.width), height:Math.round(rect.height) },
        };
      })
      .filter((element) => element.label || element.id || element.hittable);

    let activeOverlay = null;
    if (overlayEl) {
      const titleNode = overlayEl.querySelector("h1,h2,h3,[role=heading],strong") || overlayEl;
      const overlayTitle = String(titleNode?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
      const overlayControls = controls.filter((c) => c.inOverlay && c.hittable).slice(0, 15).map((c) => ({
        role: c.role,
        label: c.label || c.id || "(unlabeled)",
        cx: Math.round(c.frame.x + c.frame.width / 2),
        cy: Math.round(c.frame.y + c.frame.height / 2),
      }));
      if (overlayControls.length || overlayTitle) {
        activeOverlay = { title: overlayTitle || "Popup / Modal", controls: overlayControls };
      }
    }

    const visibleHeading = [...document.querySelectorAll("h1,[role=heading]")].find((el) => el instanceof HTMLElement && visible(el));
    const heading = visibleHeading?.textContent?.replace(/\s+/g, " ").trim();
    return {
      screenTitle: heading || document.title || location.pathname || "Web application",
      elements: controls,
      url: location.href,
      viewport: { width: vw, height: vh },
      ...(activeOverlay ? { activeOverlay } : {}),
    };
  });
  // Also surface visible controls inside cross-origin overlay iframes (e.g., cookie consent or
  // embedded promo/support modals) so agents can see and click them without guessing.
  if (typeof page.frames === "function") {
    const main = typeof page.mainFrame === "function" ? page.mainFrame() : null;
    const iframeControls = [];
    for (const frame of page.frames()) {
      if (frame === main) continue;
      try {
        const frameEl = await frame.frameElement();
        const box = await frameEl?.boundingBox();
        if (!box || box.width < 120 || box.height < 60) continue;
        const hits = await frame.evaluate(() => {
          window.__tappListed = new Map();
          const out = [];
          // Fields too: a chat widget's box was invisible to the agent, which then never typed into it.
          for (const el of document.querySelectorAll("button,a[href],[role=button],[aria-label*='close' i],input:not([type=hidden]),textarea,select,[role=textbox]")) {
            if (!(el instanceof HTMLElement)) continue;
            const st = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0 || r.width <= 0 || r.height <= 0) continue;
            const isField = el.matches("input,textarea,select,[role=textbox]") && !el.matches("input[type=button],input[type=submit]");
            const named = el.getAttribute("aria-label") || (isField ? (el.labels?.[0]?.textContent || el.getAttribute("placeholder") || el.getAttribute("name")) : el.textContent);
            const label = String(named || "").replace(/\s+/g, " ").trim().slice(0, 80);
            if (!label) continue;
            (window.__tappListed ||= new Map());
            if (!window.__tappListed.has(label)) window.__tappListed.set(label, []);
            window.__tappListed.get(label).push(el);
            out.push({ label, role: isField ? "input" : el.matches("a") ? "link" : "button", tag: el.tagName.toLowerCase(), rx: Math.round(r.x + r.width / 2), ry: Math.round(r.y + r.height / 2) });
            if (out.length >= 12) break;
          }
          return out;
        }).catch(() => []);
        // A frame parked off the screen (WordPress.com's action bar waits below the fold) shows
        // nothing a person can press until it slides in.
        const viewport = typeof page.viewportSize === "function" ? page.viewportSize() : null;
        const frameOnScreen = !viewport || (box.y < viewport.height && box.y + box.height > 0 && box.x < viewport.width && box.x + box.width > 0);
        for (const h of hits) {
          const onScreen = frameOnScreen && (!viewport || (box.y + h.ry >= 0 && box.y + h.ry <= viewport.height && box.x + h.rx >= 0 && box.x + h.rx <= viewport.width));
          iframeControls.push({
            id: "",
            label: h.label,
            type: h.role === "input" ? h.tag : h.role,
            role: h.role,
            enabled: true,
            hittable: onScreen,
            clickable: onScreen && h.role !== "input",
            inIframe: true,
            frame: { x: Math.round(box.x + h.rx - 20), y: Math.round(box.y + h.ry - 12), width: 40, height: 24 },
          });
        }
      } catch { /* detached or inaccessible iframe */ }
    }
    if (iframeControls.length) {
      snapshot.elements = [...iframeControls, ...(snapshot.elements || [])];
    }
  }
  // TM-1487: say it the moment the page shows one, so nobody reads a refused robot as a broken form.
  const protection = await botProtectionOn(page);
  // TM-1491: a chat widget's messages are plain <div>s the control list never includes; read them.
  const conversation = conversationSummary(await readConversations(page).catch(() => []));
  return { ...snapshot, ...(protection ? { botProtection: protection } : {}), ...(conversation ? { conversation } : {}) };
}

function webAttributeSelector(attribute, value) {
  return `[${attribute}="${String(value || "").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"]`;
}

// TM-1504: the hands-on session looked for a control exactly once, so a tap or a sign-in sent
// right after a navigation — before a slow page had drawn the form — came back "not found" for a
// control that appeared a moment later. It now keeps looking briefly (a person is watching, so
// three seconds, not a flow's six).
const SESSION_FIND_MS = 3000;
async function findSoon(page, find, ms = SESSION_FIND_MS) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await find();
    if (found) return found;
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(150);
  }
}

export async function firstVisibleWebLocator(page, target, { input = false, includeCrossOriginFrames = false } = {}) {
  const value = String(target || "").trim();
  if (!value) return null;
  const scopes = [page];
  // Third-party frames come last. The session's screen read already lists their controls (a
  // cookie panel, a booking widget), but tap and type only searched the page's own frames, so
  // every agent in the 2026-12-19 benchmark saw "Accept all" and could not press it. A person can
  // press them, so the session can; the page and its own frames still win any tie.
  const crossOrigin = [];
  if (typeof page.frames === "function") {
    let origin = "";
    try { origin = new URL(page.url()).origin; } catch {}
    const main = typeof page.mainFrame === "function" ? page.mainFrame() : null;
    for (const frame of page.frames()) {
      if (frame === main) continue;
      const furl = frame.url() || "";
      if (!furl || furl === "about:blank" || furl.startsWith("about:srcdoc")) { scopes.push(frame); continue; }
      try { if (origin && new URL(furl).origin === origin) { scopes.push(frame); continue; } } catch {}
      crossOrigin.push(frame);
    }
  }
  void includeCrossOriginFrames; // kept for callers; third-party frames are always searched last
  scopes.push(...crossOrigin);
  let firstNonEditable = null;
  for (const scope of scopes) {
    const groups = [
      scope.locator(webAttributeSelector("data-testid", value)),
      scope.locator(webAttributeSelector("id", value)),
      scope.locator(webAttributeSelector("name", value)),
      scope.locator(webAttributeSelector("aria-label", value)),
      scope.getByLabel(value, { exact: true }),
      ...(input ? [
        scope.getByPlaceholder(value, { exact: true }),
        scope.getByLabel(value, { exact: false }),
        scope.getByPlaceholder(value, { exact: false }),
      ] : [
        scope.getByRole("button", { name:value, exact:true }),
        scope.getByRole("link", { name:value, exact:true }),
        scope.getByText(value, { exact:true }),
      ]),
    ];
    // A hidden duplicate (a mobile copy of the same control) often comes first; look past it.
    const candidates = [];
    for (const group of groups) {
      const n = Math.min(await group.count().catch(() => 0), 5);
      for (let i = 0; i < n; i += 1) candidates.push(group.nth(i));
    }
    for (const locator of candidates) {
      if (!(await locator.isVisible().catch(() => false))) continue;
      // Typing prefers a real field: a header "Search" link must not beat the search box.
      if (input && !(await locator.evaluate((node, sel) => node.matches(sel), EDITABLE_SELECTOR).catch(() => false))) { firstNonEditable ||= locator; continue; }
      return locator;
    }
  }
  if (firstNonEditable) return firstNonEditable;
  if (!input) {
    for (const scope of scopes) {
      const fallback = scope.getByText(value, { exact:false }).first();
      if (await fallback.isVisible().catch(() => false)) return fallback;
    }
  }
  return null;
}

// The exact element the last screen read listed under a name. The read and the lookup used to
// find elements differently, so a listed control could not be tapped: a Squarespace side-nav link
// whose text is hidden until hover, or an icon-only close button the read names "Close"
// (real-web probe, 2026-12-20). The read keeps a page-local map; nothing is written to the DOM.
export async function listedElement(page, target) {
  const value = String(target || "").trim();
  if (!value) return null;
  const frames = typeof page.frames === "function" ? page.frames() : [page];
  for (const frame of frames) {
    try {
      const handle = await frame.evaluateHandle((name) => {
        const list = window.__tappListed?.get(name) || [];
        return list.find((el) => el.isConnected && el.getClientRects().length > 0) || null;
      }, value);
      const el = handle.asElement();
      if (el) return el;
      await handle.dispose();
    } catch { /* detached frame */ }
  }
  return null;
}

// After a tap, read the page the tap led to. Many sites start navigating from script a few
// hundred milliseconds after the click (a Divi menu took ~500 ms), and the old fixed 300 ms wait
// returned the page being left, so the agent saw "nothing happened" for a tap that worked
// (real-web probe, 2026-12-20). Watch briefly for a page load to begin; if one does, wait for it.
async function settleAfterTap(page, { watchMs = 800, loadMs = 10_000 } = {}) {
  if (typeof page.waitForRequest !== "function") { await page.waitForTimeout?.(300); return; }
  const main = page.mainFrame();
  const navigation = await page.waitForRequest((request) => request.isNavigationRequest() && request.frame() === main, { timeout: watchMs }).catch(() => null);
  if (!navigation) return;
  await page.waitForEvent("framenavigated", { predicate: (frame) => frame === main, timeout: loadMs }).catch(() => {});
  await page.waitForLoadState("domcontentloaded", { timeout: loadMs }).catch(() => {});
}

export function sessionScriptAllowed(env = process.env) {
  if (String(env.TAPP_SESSION_SCRIPT || "").trim() === "0") return false;
  if (String(env.TAPP_ENFORCE_PUBLIC_EGRESS || "").trim() === "1") return false;
  return true;
}

/**
 * One step of a web session, applied to a live page. Returns what happened; the caller keeps the
 * session's own bookkeeping (the latest tree, the recorded steps, when the app ends).
 *
 * `creds` are the session's remembered test credentials, used by `login` when the call carries
 * none of its own.
 */
export async function actOnWebPage(page, cmd, { creds = {}, networkLog = null, sourceCache = undefined, origin = undefined, scriptHelpers = {}, onRecord = null } = {}) {
  let status = "ok";
  let detail = null;
  let data = null;
  let typedInto = null;
  let isSecure = false;
  const session = { page, creds };
  const checkSecureLocator = async (locator, fieldLabel = "") => {
    try {
      const attr = await locator.evaluate((el) => ({
        type: String(el?.type || el?.getAttribute?.("type") || "").toLowerCase(),
        ac: String(el?.getAttribute?.("autocomplete") || "").toLowerCase(),
      }));
      if (attr.type === "password" || attr.ac.includes("password")) return true;
    } catch { /* ignore */ }
    return /\b(password|passcode|pin|secret)\b/i.test(String(fieldLabel || ""));
  };
  let replyWait = null;
  let effect = "";
  // A script drives the page itself, and handles its own dialogs and tabs.
  const effects = cmd.action === "script" || WEB_INSPECT_ACTIONS.includes(cmd.action) ? null : watchTapEffects(page);
  // TM-1491: a tap that sends a chat message is answered seconds later (17 s on one live site),
  // so read the conversation before, and after the tap wait for the reply to finish.
  const chatBefore = cmd.action === "tap" ? await readConversations(page).catch(() => []) : [];
  try {
      await effects?.begin();
      if (cmd.action === "tap") {
        const target = cmd.id || cmd.label || "";
        const tapPoint = () => session.page.mouse.click(cmd.x, cmd.y);
        const tapControl = (control) => humanClick(session.page, control, { timeout: 10_000 });
        if (!target && Number.isFinite(cmd.x) && Number.isFinite(cmd.y)) await tapPoint();
        else {
          const locator = await findSoon(session.page, () => firstVisibleWebLocator(session.page, target));
          const listedEl = locator ? null : await listedElement(session.page, target);
          if (locator) await tapControl(locator);
          else if (listedEl) await tapControl(listedEl);
          else if (Number.isFinite(cmd.x) && Number.isFinite(cmd.y)) await tapPoint();
          else { status = "not_found"; detail = "No visible web control matched the semantic target"; }
        }
      } else if (cmd.action === "type") {
        const target = cmd.id || cmd.label || "";
        if (!target) {
          const focused = await session.page.evaluate(() => {
            const el = document.activeElement;
            if (!el || el === document.body) return null;
            if (!el.matches("input,textarea,[contenteditable=true],[contenteditable='']")) return null;
            const label = el.getAttribute("data-testid") || el.id || el.getAttribute("name") || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "focused field";
            const type = String(el.type || el.getAttribute("type") || "").toLowerCase();
            const ac = String(el.getAttribute("autocomplete") || "").toLowerCase();
            return { label, secure: type === "password" || ac.includes("password") };
          }).catch(() => null);
          if (!focused) { status = "usage"; detail = "type needs the field's id/label (or focus an input first)"; }
          else { await session.page.keyboard.type(String(cmd.text || "")); typedInto = focused.label; isSecure = Boolean(focused.secure || /\b(password|passcode|pin|secret)\b/i.test(focused.label)); }
        } else {
          const locator = await findSoon(session.page, () => firstVisibleWebLocator(session.page, target, { input:true }))
            || await listedElement(session.page, target);
          if (!locator) { status = "not_found"; detail = "No visible web field matched the semantic target"; }
          else { isSecure = await checkSecureLocator(locator, target); await locator.fill(String(cmd.text || "")); typedInto = target; }
        }
      } else if (cmd.action === "wait") {
        const deadline = Date.now() + Math.max(100, Math.min(60_000, Number(cmd.timeoutMs) || 5000));
        let locator = null;
        while (!locator && Date.now() < deadline) {
          locator = await firstVisibleWebLocator(session.page, cmd.id || cmd.text || "");
          if (!locator) await session.page.waitForTimeout(120);
        }
        if (!locator) { status = "timeout"; detail = `Timed out waiting for ${cmd.id || cmd.text || "target"}`; }
      } else if (cmd.action === "login") {
        const emailValue = cmd.email || session.creds.email || "";
        const passwordValue = cmd.password || session.creds.password || "";
        if (!emailValue || !passwordValue) { status = "missing_credentials"; detail = "Email and password are required"; }
        else {
          // TM-1504: one sign-in for journeys and sessions — modal, cookie wall, two-step,
          // iframe, slow form — rather than two copies that drift apart.
          try { await signInOnPage(session.page, emailValue, passwordValue, SESSION_FIND_MS * 2); }
          catch (error) {
            const message = String(error?.message || error);
            status = /left the app on the login screen/.test(message) ? "still_on_login" : "not_found";
            detail = message;
          }
        }
      } else if (cmd.action === "text") {
        // The control list leaves out prose, prices and table cells on purpose; this is the
        // page's own words, the thing a tester reads to check a total (TM-1495 batch 4: the
        // shell agent read innerText 167 times while tapp agents squinted at screenshots).
        const all = await page.evaluate(() => document.body?.innerText || "");
        const lines = all.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
        const wanted = cmd.query ? lines.filter((l) => l.toLowerCase().includes(String(cmd.query).toLowerCase())) : lines;
        const joined = wanted.join("\n");
        data = !joined ? (cmd.query ? `No line on this page contains "${cmd.query}".` : "The page shows no text.")
          : joined.length > 12000 ? `${joined.slice(0, 12000)}\n… (${joined.length - 12000} more characters; narrow with {query})` : joined;
      } else if (cmd.action === "source") {
        data = await sourceReport(page, { query: cmd.query, file: cmd.file, from: cmd.from, lines: cmd.lines, cache: sourceCache });
      } else if (cmd.action === "network") {
        data = await networkReport(page, { log: networkLog, all: cmd.all === true, query: cmd.query });
      } else if (cmd.action === "request") {
        ({ status, detail = null, data = null } = await siteRequest(page, { method: cmd.method, url: cmd.url, body: cmd.body, headers: cmd.headers, origin }));
      } else if (cmd.action === "script") {
        if (!sessionScriptAllowed()) { status = "unavailable"; detail = "script is disabled in hosted/public mode or when TAPP_SESSION_SCRIPT=0"; }
        else {
          const tapp = {
            locate: (target, opts) => firstVisibleWebLocator(page, target, opts),
            tap: async (target) => {
              const loc = await findSoon(page, () => firstVisibleWebLocator(page, target)) || await listedElement(page, target);
              if (!loc) throw new Error(`No visible web control matched '${target}'`);
              await humanClick(page, loc, { timeout: 10_000 });
              if (typeof onRecord === "function") await onRecord({ action: "tap", id: String(target) });
            },
            type: async (target, value) => {
              const loc = await findSoon(page, () => firstVisibleWebLocator(page, target, { input: true }));
              if (!loc) throw new Error(`No visible web field matched '${target}'`);
              const sec = await checkSecureLocator(loc, target);
              await loc.fill(String(value ?? ""));
              if (typeof onRecord === "function") await onRecord({ action: "type", id: String(target), text: String(value ?? ""), isSecure: sec });
            },
            snapshot: () => webSessionSnapshot(page),
            text: async (query = "") => {
              const all = await page.evaluate(() => document.body?.innerText || "");
              const lines = all.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
              return (query ? lines.filter((l) => l.toLowerCase().includes(String(query).toLowerCase())) : lines).join("\n");
            },
            request: (method, url, body, headers) => siteRequest(page, { method, url, body, headers, origin }),
            ...scriptHelpers,
          };
          ({ status, detail = null, data = null } = await runSessionScript(page, cmd.script, { tapp }));
        }
      } else if (cmd.action === "evaluate") {
        ({ status, detail = null, data = null } = await evaluateInPage(page, cmd.script));
      } else if (cmd.action === "open_url") {
        const target = new URL(String(cmd.url || "/"), page.url());
        if (!/^https?:$/.test(target.protocol)) { status = "usage"; detail = "open_url takes an http(s) URL or a path on this site"; }
        else {
          await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 30_000 });
          await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
        }
      } else if (cmd.action === "select") {
        const locator = await findSoon(session.page, () => firstVisibleWebLocator(session.page, cmd.id || cmd.label || "", { input: true }));
        if (!locator) { status = "not_found"; detail = "No visible dropdown matched the semantic target"; }
        else {
          const value = String(cmd.text ?? "");
          const chosen = await locator.selectOption({ label: value }, { timeout: 3_000 }).catch(() => null)
            || await locator.selectOption(value, { timeout: 3_000 }).catch(() => null);
          if (!chosen?.length) {
            const choices = await locator.evaluate((el) => [...(el.options || [])].map((o) => o.textContent.trim())).catch(() => []);
            status = "not_found"; detail = choices.length ? `No option '${value}' — choices: ${choices.join(", ")}` : "That control is not a dropdown";
          }
        }
      } else if (cmd.action === "press") {
        if (cmd.id || cmd.label) {
          const locator = await findSoon(session.page, () => firstVisibleWebLocator(session.page, cmd.id || cmd.label));
          if (!locator) { status = "not_found"; detail = "No visible control matched the semantic target"; }
          else await locator.focus();
        }
        if (status === "ok") for (let i = 0; i < Math.max(1, Math.min(50, Number(cmd.times) || 1)); i++) await session.page.keyboard.press(String(cmd.key || cmd.text || "Enter"));
      } else if (cmd.action === "back") {
        await session.page.goBack({ waitUntil:"domcontentloaded", timeout:10_000 }).catch(() => {});
      } else if (cmd.action === "swipe") {
        const amount = ["down", "right"].includes(cmd.direction) ? -650 : 650;
        const horizontal = cmd.direction === "left" || cmd.direction === "right";
        await session.page.mouse.wheel(horizontal ? amount : 0, horizontal ? 0 : amount);
      } else if (!['tree', 'screenshot'].includes(cmd.action)) {
        status = "error"; detail = `Unsupported web session action '${cmd.action}'`;
      }
    if (cmd.action === "tap" && status === "ok") await settleAfterTap(session.page);
    else if (!WEB_INSPECT_ACTIONS.includes(cmd.action)) await session.page.waitForTimeout(300);
    // The tab stays open: it may be a sign-in popup the page is waiting on.
    if (status === "ok" && effects && ["tap", "press", "select", "type"].includes(cmd.action)) effect = describeTapEffects(await effects.take({ waitMs: cmd.action === "tap" ? 2_500 : 0 }));
    if (status === "ok" && chatBefore.length) {
      const settled = await waitForConversationToSettle(session.page, chatBefore.map((c) => c.text).join("\n\f\n"));
      if (settled.replied) replyWait = { waitedMs: settled.waitedMs, ...(settled.timedOut ? { timedOut: true } : {}) };
    }
  } catch (error) {
    status = error.name === "TimeoutError" ? "timeout" : "error";
    detail = error.message || String(error);
    if (cmd.action === "tap" && /not enabled/i.test(detail)) { status = "disabled"; detail = "That control is disabled right now. It may need something else first (a field, a choice, a sign-in)."; }
  } finally { effects?.stop(); }
  return { status, detail, typedInto, ...(effect ? { effect } : {}), ...(isSecure ? { isSecure: true } : {}), ...(data !== null ? { data } : {}), ...(replyWait ? { replyWait } : {}) };
}
