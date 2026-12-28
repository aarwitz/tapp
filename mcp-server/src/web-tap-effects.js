// What did that tap do?
//
// tapp used to compare the page before and after, and a page that looked the same meant "nothing
// happened". Most of what a control can do leaves the page looking the same: open a tab, launch
// Slack, copy a code, ask a question in a native dialog, show the browser's own "Please fill out
// this field". On 2026-12-27 a visit called a working "Explore the Community" button broken for
// that reason. Every web surface that taps asks here. tests/tap-effects.test.js is the corpus: a
// new way to be wrong about a tap starts as a row there.

/** The same website: www or not, http or https. */
export function sameSite(a, b) {
  const host = (url) => { const u = new URL(url); return `${u.hostname.replace(/^www\./, "")}:${u.port}`; };
  try { return host(a) === host(b); } catch { return false; }
}

const WEB_SCHEME = /^(https?|wss?|data|blob|about|file|chrome|chrome-error|chrome-extension|devtools|javascript):/i;
const APPS = {
  mailto: "email app", tel: "phone app", sms: "messages app", slack: "Slack", zoommtg: "Zoom", zoomus: "Zoom", msteams: "Microsoft Teams",
  whatsapp: "WhatsApp", tg: "Telegram", discord: "Discord", spotify: "Spotify", vscode: "VS Code", cursor: "Cursor", figma: "Figma", notion: "Notion",
  "itms-apps": "App Store", "itms-appss": "App Store", market: "Google Play", intent: "an Android app", facetime: "FaceTime", maps: "Maps", geo: "maps app", webcal: "calendar app",
};

// Runs in the page. Installed once per document, reset before every tap.
function pageRecorder() {
  const words = () => (document.body?.innerText || "").replace(/\d+/g, "#").split("\n").map((l) => l.trim()).filter(Boolean);
  const signature = () => {
    const controls = [...document.querySelectorAll("input,select,textarea,details,dialog,[aria-pressed],[aria-expanded],[aria-checked],[aria-selected],[aria-current]")].slice(0, 400)
      .map((el) => [el.value, el.checked, el.open, el.getAttribute("aria-pressed"), el.getAttribute("aria-expanded"), el.getAttribute("aria-checked"), el.getAttribute("aria-selected"), el.getAttribute("aria-current")].join());
    const shadows = [...document.querySelectorAll("*")].slice(0, 5000).filter((el) => el.shadowRoot).map((el) => el.shadowRoot.textContent);
    // Digits are left out: a clock or a countdown is not an answer to a tap.
    return [document.body?.innerText || "", shadows.join(), controls.join(";")].join("\n").replace(/\d+/g, "#");
  };
  const look = () => [document.documentElement, document.body].map((el) => `${el?.className}|${el?.getAttribute("data-theme")}|${el?.getAttribute("style")}`).join("\n");
  const say = (kind, detail = "") => { const r = window.__tappTap; if (r && r.events.length < 20 && !r.events.some((e) => e.kind === kind && e.detail === detail)) r.events.push({ kind, detail: String(detail).slice(0, 200) }); };
  const begin = () => Object.assign(window.__tappTap, { events: [], added: new Map(), raw: document.body?.innerText || "", words: new Set(words()), before: signature(), lookBefore: look(), y: scrollY, x: scrollX });
  if (window.__tappTap) { begin(); return; }
  Object.defineProperty(window, "__tappTap", { value: { begin, signature, look, words: null, said: words }, enumerable: false, configurable: true });

  const wrap = (owner, name, kind, detail = () => "") => {
    const original = owner?.[name];
    if (typeof original !== "function") return;
    try { owner[name] = function (...args) { try { say(kind, detail(args, this)); } catch { /* recording never breaks the page */ } return original.apply(this, args); }; } catch { /* read-only here */ }
  };
  wrap(window.Clipboard?.prototype, "writeText", "copy", ([text]) => text);
  wrap(window.Clipboard?.prototype, "write", "copy");
  wrap(Document.prototype, "execCommand", "command", ([name]) => /^(copy|cut)$/i.test(name) ? String(getSelection() || document.activeElement?.value || "") : "");
  // Every phone has a share sheet and headless Chromium does not, so a page's "if (navigator.share)"
  // button looks dead here. On an emulated phone, answer as a visitor who closes the sheet would.
  if (!navigator.share && navigator.maxTouchPoints > 0) {
    try { Object.defineProperty(Navigator.prototype, "share", { configurable: true, writable: true, value: () => Promise.reject(new DOMException("Share canceled", "AbortError")) }); } catch { /* not allowed here */ }
  }
  wrap(Navigator.prototype, "share", "share");
  wrap(window, "print", "print");
  wrap(window.PaymentRequest?.prototype, "show", "payment");
  wrap(window.CredentialsContainer?.prototype, "get", "passkey");
  wrap(window.CredentialsContainer?.prototype, "create", "passkey");
  wrap(window.Notification, "requestPermission", "permission", () => "notifications");
  wrap(window.Geolocation?.prototype, "getCurrentPosition", "permission", () => "location");
  wrap(window.Geolocation?.prototype, "watchPosition", "permission", () => "location");
  wrap(window.MediaDevices?.prototype, "getUserMedia", "permission", ([want]) => want?.video ? "the camera" : "the microphone");
  wrap(window.MediaDevices?.prototype, "getDisplayMedia", "permission", () => "screen sharing");
  wrap(Element.prototype, "requestFullscreen", "fullscreen");
  wrap(HTMLMediaElement.prototype, "play", "media", (_args, el) => el.muted ? "" : el.tagName.toLowerCase());
  document.addEventListener("invalid", (event) => {
    const el = event.target;
    say("invalid", `${el.labels?.[0]?.innerText?.trim() || el.getAttribute("aria-label") || el.placeholder || el.name || "a field"}: “${el.validationMessage}”`);
  }, true);
  window.addEventListener("error", (event) => { if (event.message) say("error", event.message); });
  window.addEventListener("unhandledrejection", (event) => say("error", event.reason?.message || event.reason));
  // Text that came and went. Only whole elements count: a ticking clock replaces a text node.
  new MutationObserver((records) => {
    const added = window.__tappTap.added;
    for (const record of records) for (const node of record.addedNodes) {
      const text = node.nodeType === 1 && !/^(script|style|link)$/i.test(node.tagName) ? node.textContent.replace(/\s+/g, " ").trim() : "";
      if (added && added.size < 30 && /[a-zÀ-￿]{2}/i.test(text) && text.length < 200) added.set(node, text);
    }
  }).observe(document, { childList: true, subtree: true });
  begin();
}

function readRecorder() {
  const r = window.__tappTap;
  if (!r?.events) return null;
  return {
    events: r.events,
    flashed: [...r.added].filter(([node]) => !node.isConnected).map(([, text]) => text).slice(0, 3),
    changed: r.signature() !== r.before,
    raw: (document.body?.innerText || "").slice(0, 60_000),
    counted: (() => { const old = new Set(r.raw.split("\n")); return (document.body?.innerText || "").split("\n").filter((line) => line.trim() && !old.has(line)).slice(0, 3); })(),
    news: r.said().filter((line) => !r.words.has(line)).slice(0, 3),
    restyled: r.look() !== r.lookBefore,
    scrolled: Math.abs(scrollY - r.y) > 40 || Math.abs(scrollX - r.x) > 40,
    canvas: Boolean(document.querySelector("canvas")),
  };
}

/**
 * Watch what taps on a page do. `begin()` just before the tap, `take()` after it, `stop()` when
 * done. `take()` waits a little longer only when nothing has been seen yet.
 */
export function watchTapEffects(page) {
  if (typeof page?.on !== "function" || typeof page.context !== "function") return { begin: async () => {}, take: async () => [], stop() {} };
  const context = page.context();
  const answers = new Map();
  let tabs = [];
  let seen = [];
  let writes = [];
  let documents = 0;
  let active = false;
  let address0 = "";

  const onRequest = (request) => {
    const url = request.url();
    if (!WEB_SCHEME.test(url)) { seen.push({ kind: "app", url }); return; }
    if (active && !/^(GET|HEAD|OPTIONS)$/.test(request.method()) && ["fetch", "xhr"].includes(request.resourceType()) && sameSite(url, page.url())) {
      const write = { kind: "write", method: request.method(), url, status: null, done: false };
      writes.push(write);
      request.response().then((r) => { write.status = r?.status() ?? null; }, () => {}).finally(() => { write.done = true; });
    }
  };
  // A new tab's first response often arrives before the tab itself is announced, so answers are
  // kept by address for the whole context rather than listened for on the tab.
  const onResponse = (response) => { if (response.request().isNavigationRequest()) answers.set(response.url(), response.status()); };
  const onPopup = (tab) => tabs.push(tab);
  const onDownload = (download) => seen.push({ kind: "download", file: download.suggestedFilename() });
  const onChooser = () => seen.push({ kind: "file" });
  const onLoad = () => { documents += 1; };
  // Playwright cancels dialogs nobody handles. Keep that answer (Cancel is the one that changes
  // nothing on a live site) but say the question was asked.
  const onDialog = async (dialog) => {
    const kind = dialog.type();
    if (kind !== "beforeunload") seen.push({ kind: "dialog", dialog: kind, message: dialog.message() });
    await (kind === "beforeunload" || kind === "alert" ? dialog.accept() : dialog.dismiss()).catch(() => {});
  };
  const listeners = [[context, "request", onRequest], [context, "response", onResponse], [page, "popup", onPopup], [page, "download", onDownload], [page, "filechooser", onChooser], [page, "dialog", onDialog], [page, "domcontentloaded", onLoad]];
  for (const [target, event, fn] of listeners) target.on(event, fn);

  const inFrames = (fn) => Promise.all(page.frames().slice(0, 12).map((frame) => Promise.race([
    frame.evaluate(fn).catch(() => null),
    new Promise((resolve) => setTimeout(resolve, 1_500, null)),
  ])));

  const readTab = async (tab, { close, screenshot, loadMs }) => {
    // A tab starts at about:blank. Wait for an address, or for a page written into it.
    const deadline = Date.now() + loadMs;
    let text = "";
    while (!tab.isClosed() && Date.now() < deadline) {
      text = tab.url() === "about:blank" ? await tab.evaluate(() => document.body?.innerText || "").catch(() => "") : "";
      if (tab.url() !== "about:blank" && tab.url() || text) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!tab.isClosed()) {
      await tab.waitForLoadState("domcontentloaded", { timeout: loadMs }).catch(() => {});
      await tab.waitForLoadState("networkidle", { timeout: 2_500 }).catch(() => {});
      text = await tab.evaluate(() => document.body?.innerText || "").catch(() => "");
    }
    const url = tab.url();
    const web = /^https?:/i.test(url);
    const closed = tab.isClosed();
    const effect = {
      kind: "tab", url, closed, status: answers.get(url.split("#")[0]) ?? null, external: web && !sameSite(url, page.url()),
      title: closed ? "" : await tab.title().catch(() => ""), text: text.replace(/\s+/g, " ").trim().slice(0, 600),
      ...(screenshot && !closed && (web || text) ? { image: await tab.screenshot({ type: "jpeg", quality: 60, timeout: 5_000 }).catch(() => null) } : {}),
    };
    if (close) await tab.close().catch(() => {});
    return effect;
  };

  return {
    async begin() {
      tabs = []; seen = []; writes = []; documents = 0; active = true;
      address0 = page.url();
      await inFrames(pageRecorder);
    },
    async take({ close = false, screenshot = false, loadMs = 8_000, waitMs = 2_500 } = {}) {
      const read = async () => (await inFrames(readRecorder)).filter(Boolean);
      const visible = (frames) => frames.some((f) => f.changed || f.restyled || f.scrolled || f.counted.length || f.flashed.length || f.events.length);
      let frames = await read();
      const deadline = Date.now() + waitMs;
      const quiet = () => !tabs.length && !seen.length && !writes.length && !documents && page.url() === address0 && !visible(frames);
      while (waitMs && Date.now() < deadline && quiet()) {
        await new Promise((r) => setTimeout(r, 150));
        frames = await read();
      }
      if (writes.some((w) => !w.done)) {
        const until = Date.now() + 5_000;
        while (Date.now() < until && writes.some((w) => !w.done)) await new Promise((r) => setTimeout(r, 100));
        await new Promise((r) => setTimeout(r, 200)); // let the page show the answer
        frames = await read();
      }
      // Only numbers changed: a cart badge going 0 → 1, or a clock. A clock is still going later.
      let counted = [];
      if (waitMs && !frames.some((f) => f.changed) && frames.some((f) => f.counted.length)) {
        await new Promise((r) => setTimeout(r, 1_200));
        const later = await read();
        if (later.map((f) => f.raw).join("\f") === frames.map((f) => f.raw).join("\f")) counted = later.flatMap((f) => f.counted);
        frames = later;
      }
      active = false;
      const effects = [];
      for (const tab of tabs) effects.push(await readTab(tab, { close, screenshot, loadMs }));
      effects.push(...seen);
      for (const frame of frames) {
        effects.push(...frame.events.filter((e) => e.kind !== "command" || e.detail).map((e) => e.kind === "command" ? { ...e, kind: "copy" } : e));
        for (const text of frame.flashed) effects.push({ kind: "flash", detail: text });
      }
      const changed = documents > 0 || counted.length > 0 || frames.some((f) => f.changed);
      if (!changed) {
        effects.push(...writes);
        if (frames.some((f) => f.restyled)) effects.push({ kind: "restyle" });
        if (frames.some((f) => f.scrolled)) effects.push({ kind: "scroll" });
      }
      // The control list can miss a change: text in a frame, a pressed state, an answer that came late.
      else if (!documents && page.url() === address0) effects.push({ kind: "change", detail: [...new Set([...counted, ...frames.flatMap((f) => f.changed ? f.news : [])])].slice(0, 3).join(" / ").slice(0, 240) });
      if (documents > 0) effects.push({ kind: "load", url: page.url(), same: page.url() === address0 });
      if (!effects.length && !changed && waitMs && frames.length) effects.push({ kind: "none", canvas: frames.some((f) => f.canvas) });
      tabs = []; seen = []; writes = []; documents = 0;
      // One download opened through a tab is one download.
      return effects.filter((e) => !(e.kind === "tab" && !/^https?:/i.test(e.url) && !e.text && effects.some((o) => o.kind === "download")));
    },
    stop() { for (const [target, event, fn] of listeners) target.off(event, fn); },
  };
}

/**
 * True when a tap did something beyond the page's own content. The gate's dead-button check uses
 * this beside its own comparison of the control's surroundings: a change elsewhere on the page may
 * be a carousel, and counting it would make the same build pass one run and fail the next.
 */
export function tapReachedOutside(effects = []) {
  return effects.some((e) => !["none", "error", "change", "flash", "scroll", "load"].includes(e.kind));
}

const describeTab = (tab) => {
  const web = /^https?:/i.test(tab.url);
  if (tab.closed) return `It opened a new tab${web ? ` (${tab.url})` : ""} that closed itself. The control works; sign-in and app-launch windows do this.`;
  if (!web && !tab.text) return "It opened a new tab whose page could not be read here. The control responded; do not report it as doing nothing.";
  const where = `${tab.title ? `"${tab.title}" ` : ""}(${web ? tab.url : "a page made by this site"})`;
  const place = tab.external ? "another site" : "another page of this site";
  if ([401, 403, 429].includes(tab.status)) return `It opened ${place} in a new tab: ${where}. That page answered HTTP ${tab.status} to this automated browser, which is usually bot protection, not a broken link.`;
  if (tab.status >= 400) return `It opened ${place} in a new tab: ${where}, but that page answered HTTP ${tab.status}: the control works and its destination is broken.`;
  return `It opened ${place} in a new tab: ${where}. The control works; the original tab staying the same is expected.`;
};

const LINES = {
  tab: describeTab,
  app: (e) => {
    const scheme = e.url.split(":")[0].toLowerCase();
    return `It opens ${APPS[scheme] ? (/^(\w+ )?app$/.test(APPS[scheme]) ? `the visitor's ${APPS[scheme]}` : APPS[scheme]) : `an app that handles ${scheme}: links`} (${e.url.slice(0, 120)}). This browser has no such app, so nothing visible happens here. The control works; whether a visitor without the app gets another way in is worth checking.`;
  },
  download: (e) => `It started a download: ${e.file}. The page staying the same is expected.`,
  file: () => "It opened the device's file picker. tapp did not choose a file.",
  dialog: (e) => `It showed a browser ${e.dialog} dialog: “${String(e.message).slice(0, 200)}”. ${e.dialog === "alert" ? "tapp closed it." : "tapp answered Cancel, so what follows OK was not tested."} The dialog is not in the screenshot.`,
  copy: (e) => `It copied ${e.detail ? `“${e.detail.slice(0, 80)}”` : "something"} to the clipboard. Whether the page confirms that to the visitor is worth checking.`,
  share: () => "It opened the device's share sheet, which is outside the page.",
  print: () => "It opened the browser's print dialog, which is outside the page.",
  payment: () => "It opened the device's payment sheet. tapp does not pay.",
  passkey: () => "It asked the device for a passkey or saved sign-in, which tapp cannot answer.",
  permission: (e) => `It asked the browser for ${e.detail}. A visitor sees a permission prompt; it is not in the screenshot.`,
  fullscreen: () => "It switched to full screen.",
  media: (e) => e.detail ? `It started playing ${e.detail}.` : "",
  invalid: (e) => `The browser stopped the form and shows its own message on ${e.detail}. That message is real but is not in the page or the screenshot, so do not report that no error was shown.`,
  error: (e) => `The page's code failed: ${e.detail}`,
  flash: (e) => `A message appeared and went away: “${e.detail.slice(0, 160)}”.`,
  write: (e) => `It sent ${e.method} ${new URL(e.url).pathname} (${e.status ? `HTTP ${e.status}` : "no answer yet"}) and the page showed nothing about it. ${e.status >= 400 ? "The request failed silently." : "The control works; the missing confirmation may be worth reporting."}`,
  restyle: () => "It changed the look of the whole page (a theme or a mode).",
  scroll: () => "It scrolled the page.",
  load: (e) => e.same ? "It loaded this same page again." : "",
  change: (e) => e.detail ? `The page changed after the tap. New on it: “${e.detail}”.` : "The page changed after the tap (a control changed state, or something was removed).",
  none: (e) => `tapp saw no effect: no change in the page, no new tab, app, download, dialog or request.${e.canvas ? " This page draws on a canvas, which tapp cannot read, so compare the screenshot." : ""} It may be a dead control; try it once more, or check the screenshot, before reporting it as broken.`,
};

/** What happened, in words an agent cannot mistake for "nothing happened". */
export function describeTapEffects(effects = []) {
  return [...new Set(effects.map((e) => LINES[e.kind]?.(e) || ""))].filter(Boolean).slice(0, 6).join("\n");
}

/** Run one step and describe its effects; "no effect" is only said of taps. */
export async function withTapEffects(page, run, { tap = true } = {}) {
  const watch = watchTapEffects(page);
  try {
    await watch.begin();
    const result = await run();
    return { result, note: describeTapEffects(await watch.take({ waitMs: tap ? 2_500 : 0 })) };
  } finally { watch.stop(); }
}
