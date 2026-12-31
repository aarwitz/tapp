// What stands in front of a page, and how to get past it. One implementation for everyone:
//
//   the scan          hides it, in tapp's own browser only — nothing is pressed on the site
//   visits, sessions  are told what is in front (webSessionSnapshot)
//   explore, tests,
//   sign-in           press its own way out, as a customer would, and check that it went
//
// There used to be two finders, and both read the page's code: anything fixed, or anything calling
// itself a dialog. Measured on real sites (2026-12-28) that picked the site's own menu on 6 of 14
// pages with nothing in front, never saw into iframes or shadow roots, and read buttons that were
// not on screen. This one asks the browser what is actually on top at a grid of points.

const FIND = (options) => {
  const loose = Boolean(options?.loose);
  const W = window.innerWidth || 1, H = window.innerHeight || 1, COLS = 24, ROWS = 16;
  const root = document.documentElement, body = document.body;
  if (!body) { window.__tappPopups = []; return []; }
  const clean = (text) => String(text || "").replace(/\s+/g, " ").trim();
  const brief = (text) => { const all = clean(text); return all.length <= 90 ? all : `${all.slice(0, 88).replace(/\s+\S*$/, "")}…`; };
  const up = (el) => el.parentElement || (el.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : null);
  const styles = new Map();
  const styleOf = (el) => { if (!styles.has(el)) styles.set(el, getComputedStyle(el)); return styles.get(el); };
  const zOf = (el) => Number.parseInt(styleOf(el).zIndex, 10) || 0;
  const isDialog = (el) => el.matches("dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]");
  const deepest = (x, y, el = document.elementFromPoint(x, y)) => {
    while (el?.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner; }
    return el;
  };
  // Everything under an element, through shadow roots.
  const within = (el, limit = 4000) => {
    const out = [], stack = [el];
    while (stack.length && out.length < limit) {
      const node = stack.pop();
      out.push(node);
      const children = [...(node.shadowRoot ? node.shadowRoot.children : []), ...node.children];
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
    }
    return out;
  };
  const shown = (el) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && (typeof el.checkVisibility !== "function" || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  };
  // Some builders keep a see-through sheet over the page (every Duda site has one). Nobody sees it,
  // so it is not in front of anything; what matters is the next thing down.
  const seen = new Map();
  const canBeSeen = (el) => {
    if (!seen.has(el)) {
      const paints = (node) => { const st = styleOf(node); return (st.backgroundColor && !/rgba\(.*, 0\)|transparent/.test(st.backgroundColor)) || st.backgroundImage !== "none" || (st.backdropFilter && st.backdropFilter !== "none") || /^(IMG|VIDEO|CANVAS|IFRAME|svg)$/.test(node.tagName); };
      const opaque = typeof el.checkVisibility !== "function" || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      seen.set(el, opaque && within(el, 1500).some((node) => shown(node) && (paints(node) || (node.children.length === 0 && clean(node.textContent)))));
    }
    return seen.get(el);
  };
  const pageText = clean(body.innerText).length;
  // The thing that holds the page is not in front of it, however it is positioned.
  const holdsPage = new Map();
  const isPage = (el) => {
    if (!holdsPage.has(el)) {
      const text = clean(el.innerText).length, rest = pageText - text;
      const main = !isDialog(el) && Boolean(el.querySelector("main,h1"));
      holdsPage.set(el, text > pageText * 0.6 && (main || (rest < 10 && !isDialog(el) && zOf(el) < 10)));
    }
    return holdsPage.get(el);
  };
  const isLayer = (el) => {
    if (isDialog(el)) return true;
    const { position } = styleOf(el);
    if (position === "fixed") return true;
    if (position !== "absolute" && position !== "sticky") return false;
    // An absolutely placed thing is only a layer when it was deliberately lifted over everything.
    return loose ? zOf(el) >= 5 : position === "absolute" && zOf(el) >= 100 && (el.parentElement === body || el.parentElement?.parentElement === body);
  };
  const isChrome = (el) => !isDialog(el) && el.matches("header,nav,[role=banner],[role=navigation]");
  const layerFor = new Map();
  const layerOf = (hit) => {
    if (layerFor.has(hit)) return layerFor.get(hit);
    const chain = [];
    for (let el = hit; el && el !== body && el !== root; el = up(el)) if (isLayer(el)) chain.unshift(el);
    const usable = chain.filter((el) => !isPage(el));
    // A pop-up written inside a fixed header is the pop-up, not the header.
    const layer = usable.find((el) => !isChrome(el)) || usable[0] || null;
    layerFor.set(hit, layer);
    return layer;
  };

  const groups = new Map();
  for (let c = 0; c < COLS; c += 1) for (let r = 0; r < ROWS; r += 1) {
    const x = (c + 0.5) * W / COLS, y = (r + 0.5) * H / ROWS;
    const layerAt = (hit) => (hit && hit !== body && hit !== root ? layerOf(hit) : null);
    let layer = layerAt(deepest(x, y));
    if (layer && !canBeSeen(layer)) layer = document.elementsFromPoint(x, y).map((el) => layerAt(deepest(x, y, el))).find((next) => !next || canBeSeen(next)) || null;
    if (!layer) continue;
    const group = groups.get(layer) || { count: 0, rows: new Set(), cols: new Set() };
    group.count += 1; group.rows.add(r); group.cols.add(c);
    groups.set(layer, group);
  }

  const CONTROLS = "button,a,[role=button],input[type=button],input[type=submit]";
  const CLOSE = /(^|[^a-z])(close|dismiss)([^a-z]|$)/i;
  const found = [];
  for (const [el, group] of groups) {
    const nodes = within(el);
    const controls = [];
    for (const node of nodes) {
      if (!(node instanceof Element)) continue;
      const hint = `${node.getAttribute("class") || ""} ${node.id || ""} ${node.getAttribute("aria-label") || ""}`.replace(/([a-z])([A-Z])/g, "$1 $2");
      const real = node.matches(CONTROLS);
      // A close icon is often a bare <div> or <svg>, with only its class to say what it is.
      const icon = !real && CLOSE.test(hint) && !node.closest(CONTROLS) && node.getBoundingClientRect().width <= 72 && node.getBoundingClientRect().height <= 72;
      if ((!real && !icon) || !shown(node)) continue;
      const text = clean(node.innerText || node.value), named = clean(node.getAttribute("aria-label") || node.getAttribute("title"));
      const label = (text || named || (CLOSE.test(hint) ? "Close" : "")).slice(0, 120);
      if (label) controls.push({ node, label, also: named.slice(0, 120) });
    }
    const heading = nodes.find((node) => node.matches?.("h1,h2,h3,h4,[role=heading]") && shown(node) && clean(node.innerText))
      || nodes.find((node) => node.matches?.("p,strong,span,label") && !node.closest(CONTROLS) && shown(node) && clean(node.innerText).length > 3);
    const frames = nodes.filter((node) => node.tagName === "IFRAME" && shown(node));
    const links = nodes.filter((node) => node.matches?.("a[href]") && shown(node)).length;
    const hasNav = isChrome(el) || nodes.some((node) => node.matches?.("header,nav,[role=navigation],[role=banner]"));
    const rows = [...group.rows], cols = [...group.cols];
    found.push({
      el, controls: controls.map((c) => c.node), frames,
      info: {
        pressed: el === window.__tappPressed,
        share: Math.round(1000 * group.count / (COLS * ROWS)) / 10,
        dialog: isDialog(el), z: zOf(el), links, hasNav,
        // Along the top, or down one side: where a site keeps its own menu.
        edge: (Math.min(...rows) === 0 && rows.length <= 5) || (cols.length <= 8 && rows.length >= ROWS * 0.6 && (Math.min(...cols) === 0 || Math.max(...cols) === COLS - 1)),
        // Hanging in the middle, touching no side of the screen: nothing a site keeps there for good.
        floats: Math.min(...rows) > 0 && Math.max(...rows) < ROWS - 1 && Math.min(...cols) > 0 && Math.max(...cols) < COLS - 1,
        heading: brief(heading?.innerText || el.getAttribute("aria-label")),
        text: clean(el.innerText || nodes.map((node) => node.shadowRoot ? [...node.shadowRoot.children].map((n) => n.innerText || "").join(" ") : "").join(" ")).slice(0, 400),
        labels: controls.map((c) => ({ label: c.label, also: c.also })),
        frames: frames.length,
        // Somebody is part-way through signing in here; closing it would undo that.
        signIn: nodes.some((node) => node.matches?.("input[type=password]") && shown(node)) || nodes.some((node) => node.matches?.("input[type=email]") && node.value && shown(node)),
      },
    });
  }
  window.__tappPopups = found;
  return found.map((entry) => entry.info);
};

// The labels that get past something, best first: the way out that grants the least. Each is matched
// against the opening words, because real buttons say "Not now, thanks" and "Reject all cookies" as
// often as the bare phrase. "Cookie settings" is deliberately not one of them: on real sites it
// opened a bigger window than the one it was meant to close.
const DISMISSALS = [
  /^(reject|decline|deny|refuse|block|opt out)\b/i,
  /^(alle )?ablehnen|^(nur )?(notwendige|erforderliche)|^(tout |tous )?refuser|^continuer sans|^rechazar|^rifiuta|^(rejeitar|recusar)|^(alles )?(weigeren|afwijzen)/i,
  /^(accept |allow |use |keep )?(only |just )?(the )?(strictly )?(necessary|essential|required)\b/i,
  /^(continue|proceed|use|browse|shop) without\b/i,
  /^(no,? thanks?|no,? thank you|not now|maybe later|remind me later|later|skip(?! to)|dismiss|don['’]?t allow|do not (allow|accept|sell))\b/i,
  /^(don['’]?t ask( me)?( again)?|don['’]?t show|never|not interested)\b/i,
  /^(close|got it|okay|ok|(i )?underst(an|oo)d|no|collapse|hide|schlie(ß|ss)en|fermer|cerrar|chiudi|fechar|sluiten)(?![a-zà-ÿ])/i,
  /^(×|✕|✖|⨯|╳|x)$/i,
];
// Never pressed to get past something: each grants something on the person's behalf.
const GRANTS = /allow|accept|enable|agree|subscribe|sign ?up|turn on|share (my )?location|grant|consent|akzeptier|zustimm|einverstanden|accepter|accetta|approvo|aceptar|aceitar|accepteren|akkoord/i;
const CONSENTS = /accept|agree|allow|enable|consent|akzeptier|zustimm|einverstanden|accetta|approvo|aceptar|aceitar|akkoord/i;
// …unless the words say it grants nothing, or only what the site cannot run without.
const GRANTS_NOTHING = /^(nur )?(notwendige|erforderliche)|^continuer sans|^(continue|proceed|use|browse|shop) without\b|^(don['’]?t|do not)\b|^(reject|decline|deny|refuse)\b|^(accept |allow |use |keep )?(only |just )?(the )?(strictly )?(necessary|essential|required)\b(?!.*\b(and|all|optional|marketing|analytics)\b)/i;
// "No" to "Are you over 18?" is an answer, and it shows the visitor the door.
const ASKS_AGE = /\b(over|under|at least|aged?)\b.{0,24}\b(1[6-9]|2[01])\b|\b(1[6-9]|2[01])\b.{0,12}\b(years|or (over|older))\b|age verification|legal (drinking )?age/i;
const ACKNOWLEDGES = /\b(cookies?|consent|privacy|datenschutz|confidentialit)/i;

// A control counts by both its names: a button that reads "AGREE" is agreeing, though its hidden name
// is "dismiss cookie message" (theprovincialballarat.com.au).
const grants = (entry) => [entry.label, entry.also].some((name) => GRANTS.test(name) && !GRANTS_NOTHING.test(name));

export function chooseOverlayDismissal(labels = []) {
  const cleaned = labels.map((label) => String(label || "").replace(/\s+/g, " ").trim()).filter(Boolean);
  for (const pattern of DISMISSALS) {
    const match = cleaned.find((label) => label.length <= 60 && pattern.test(label) && (GRANTS_NOTHING.test(label) || !GRANTS.test(label)));
    if (match) return match;
  }
  return null;
}

// A cookie notice in words nobody listed is still one, when it goes on about it.
const aboutCookies = (layer) => layer.text.length > 80 && /\bcookies?\b/i.test(layer.text);

/** Whether what the finder saw on top is a pop-up, or part of the site: a menu, a chat button, a "Book now" bar. */
export function isPopup(layer, { minShare = 4 } = {}) {
  if (!layer || layer.share < minShare) return false;
  if (layer.dialog) return true;
  const words = layer.labels.map((entry) => entry.label);
  const answerable = Boolean(chooseOverlayDismissal([...words, ...layer.labels.map((entry) => entry.also)]))
    || (words.some((label) => GRANTS.test(label)) && ACKNOWLEDGES.test(layer.text))
    || aboutCookies(layer);
  // Where it sits says menu, not what it is made of: Le Monde's whole-screen wall has a <header>
  // with the paper's logo in it, and TrustArc calls its cookie bar a "banner".
  if (layer.hasNav && (layer.edge || !answerable)) return false;
  if (layer.edge && layer.links >= 4 && !answerable) return false;
  // Something small that offers no answer is part of the page: hiding a shop's "Add to bag" bar
  // would be changing the site, not looking past what covers it.
  if (layer.share < 25) return answerable || (layer.floats && layer.share >= 8 && layer.z >= 10);
  // Big, says nothing, and not lifted over the page: a hero photo pinned behind the scroll.
  return answerable || layer.z >= 10;
}

async function readLayers(page, { loose = false } = {}) {
  const layers = await page.evaluate(FIND, { loose }).catch(() => []);
  if (!Array.isArray(layers)) return [];
  for (const [index, layer] of layers.entries()) {
    layer.index = index;
    if (!layer.frames) continue;
    // A pop-up served from another company's address (most consent and offer tools): its buttons
    // live in that frame, where the page cannot read them but a person can press them.
    const frame = await innerFrame(page, index);
    const inside = await frame?.evaluate(() => {
      const clean = (text) => String(text || "").replace(/\s+/g, " ").trim();
      const nodes = [...document.querySelectorAll("button,a,[role=button],input[type=button],input[type=submit],[class*=close i],[aria-label*=close i]")]
        .filter((el) => el.getBoundingClientRect().width > 0 && (typeof el.checkVisibility !== "function" || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })));
      const labels = [], kept = [];
      for (const el of nodes) {
        const named = clean(el.getAttribute("aria-label") || el.getAttribute("title"));
        const label = (clean(el.innerText || el.value) || named || (/close/i.test(`${el.getAttribute("class")} ${el.id}`) ? "Close" : "")).slice(0, 120);
        if (label) { labels.push({ label, also: named }); kept.push(el); }
      }
      window.__tappPopupControls = kept;
      const heading = [...document.querySelectorAll("h1,h2,h3,h4,[role=heading],p")].map((el) => clean(el.innerText)).find((text) => text.length > 3) || "";
      return { labels: labels.slice(0, 80), heading: heading.slice(0, 90), text: clean(document.body?.innerText).slice(0, 400), signIn: Boolean(document.querySelector("input[type=password]")) };
    }).catch(() => null);
    if (!inside) continue;
    layer.own = layer.labels.length;
    layer.labels = [...layer.labels, ...inside.labels];
    layer.heading ||= inside.heading;
    layer.text ||= inside.text;
    layer.signIn ||= inside.signIn;
  }
  return layers;
}

async function innerFrame(page, index) {
  const handle = await page.evaluateHandle((i) => window.__tappPopups?.[i]?.frames?.[0] || null, index).catch(() => null);
  return await handle?.asElement()?.contentFrame().catch(() => null) || null;
}

/** The pop-ups in front of the page, the most covering first. Touches nothing. */
export async function popupsInFront(page, options = {}) {
  return (await readLayers(page, options)).filter((layer) => isPopup(layer, options)).sort((a, b) => b.share - a.share);
}

/** The pop-up in front of the page, as its heading and what it offers, or null. Touches nothing. */
export async function detectBlockingOverlay(page) {
  const [front] = (await popupsInFront(page, { loose: true, minShare: 1 })).filter((layer) => layer.labels.length);
  return front ? { heading: front.heading, buttons: front.labels.map((entry) => entry.label), share: front.share } : null;
}

/**
 * Look past whatever is in front, without touching the site: hide it in tapp's own browser. Nothing
 * is pressed, accepted or sent. Runs again for what was behind it, and is called again before every
 * picture, because plenty of pop-ups wait a few seconds. `before` is told what is about to be
 * hidden while it is still on screen. Returns everything it hid.
 */
export async function hidePopups(page, { before = null, rounds = 4, only = () => true } = {}) {
  const hidden = [];
  for (let round = 0; round < rounds; round += 1) {
    const layers = (await popupsInFront(page)).filter(only);
    if (!layers.length) break;
    if (before) { await before(layers).catch(() => {}); }
    const gone = await page.evaluate((indexes) => {
      const done = [];
      window.__tappHidden ||= [];
      const before = (document.body.innerText || "").trim().length;
      for (const i of indexes) {
        const el = window.__tappPopups?.[i]?.el;
        if (!el?.isConnected) continue;
        window.__tappHidden.push({ el, value: el.style.getPropertyValue("display"), priority: el.style.getPropertyPriority("display") });
        el.style.setProperty("display", "none", "important");
        // Some sites rewrite their pop-up's own style a moment later (mvmt.com). They do not touch a
        // mark they never made. A constructed sheet is allowed whatever the site's policy on styles.
        el.setAttribute("data-tapp-aside", "");
        const root = el.getRootNode();
        if (!root.__tappAside) {
          const sheet = new CSSStyleSheet();
          sheet.replaceSync("[data-tapp-aside]{display:none!important}");
          root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
          root.__tappAside = true;
        }
        done.push(i);
      }
      // Nothing left to look at: it was the page after all, so put it back.
      if (done.length && before > 20 && !(document.body.innerText || "").trim() && ![...document.body.querySelectorAll("img,video,canvas,svg")].some((el) => el.getBoundingClientRect().width > 0)) {
        for (const { el, value, priority } of window.__tappHidden.splice(-done.length)) {
          el.removeAttribute("data-tapp-aside");
          if (value) el.style.setProperty("display", value, priority); else el.style.removeProperty("display");
        }
        return [];
      }
      // A pop-up usually freezes the page behind it. Sideways stays as the site set it, or tapp
      // would report a page wider than its screen that is not.
      for (const el of [document.documentElement, document.body]) {
        const style = getComputedStyle(el);
        if (/hidden|clip/.test(style.overflowY)) el.style.setProperty("overflow-y", "auto", "important");
        if (style.position === "fixed") el.style.setProperty("position", "static", "important");
      }
      return done;
    }, layers.map((layer) => layer.index)).catch(() => []);
    if (!gone.length) break;
    hidden.push(...layers.filter((layer) => gone.includes(layer.index)));
    await page.waitForTimeout(120);
  }
  return hidden;
}

/** Put back what hidePopups hid, for a check that wants the page exactly as it was served. */
export async function showPopups(page) {
  await page.evaluate(() => {
    for (const { el, value, priority } of window.__tappHidden || []) {
      el.removeAttribute("data-tapp-aside");
      if (value) el.style.setProperty("display", value, priority); else el.style.removeProperty("display");
    }
    window.__tappHidden = [];
  }).catch(() => {});
}

// Press one control of one layer, found by identity rather than by its words: the same words are
// often on the page behind, or on a hidden second copy of the pop-up.
async function press(page, layer, position) {
  const inFrame = layer.own !== undefined && position >= layer.own;
  const scope = inFrame ? await innerFrame(page, layer.index) : page;
  if (!scope) return false;
  const handle = await scope.evaluateHandle(({ layerIndex, at, framed }) => (framed ? window.__tappPopupControls : window.__tappPopups?.[layerIndex]?.controls)?.[at] || null,
    { layerIndex: layer.index, at: inFrame ? position - layer.own : position, framed: inFrame }).catch(() => null);
  const element = handle?.asElement();
  if (!element) return false;
  await page.evaluate((i) => { window.__tappPressed = window.__tappPopups?.[i]?.el || null; }, layer.index).catch(() => {});
  try { await element.click({ timeout: 2_000 }); return true; } catch { return false; }
}

// Whether the pop-up has gone: neither it nor a redrawn copy of it is on top any more. A page that
// navigated away took it along.
const wording = (layer) => `${layer.heading}|${layer.text.slice(0, 120)}|${layer.labels.map((entry) => entry.label).join("|")}`;
async function wentAway(page, pressed, waitMs = 1_500) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    await page.waitForTimeout(150);
    const layers = await readLayers(page, { loose: true });
    if (!layers.some((layer) => layer.pressed || wording(layer) === wording(pressed))) return true;
    if (Date.now() >= deadline) return false;
  }
}

/**
 * Get past whatever is in front by pressing its own way out, never one that grants something, and
 * check that it went. A second pop-up behind the first is dealt with too. Returns the first one
 * passed as { label, heading, asked, count }, or null when nothing was cleared.
 *
 * `orHide`: some notices offer only "Accept". A person could get past those; tapp will not accept
 * for them, so it hides the notice in its own browser instead and says so with `hidden: true`. A
 * pop-up that offers no way past at all is left alone: a customer would be stuck there too.
 */
export async function dismissBlockingOverlay(page, { orHide = false } = {}) {
  let first = null, count = 0;
  const tried = new Set();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const layers = (await popupsInFront(page, { loose: true, minShare: 1 })).filter((layer) => !layer.signIn);
    let pressed = null, from = null;
    for (const layer of layers) {
      const options = layer.labels.flatMap((entry, at) => grants(entry) ? [] : [entry.label, entry.also].filter(Boolean).map((label) => ({ label, at })))
        .filter(({ label }) => !(ASKS_AGE.test(`${layer.heading} ${layer.text}`) && !/^(close|×|✕|✖|⨯|╳|x)$/i.test(label)))
        .filter(({ label, at }) => !tried.has(`${layer.heading}|${label}|${at}`));
      const label = chooseOverlayDismissal(options.map((option) => option.label));
      if (!label) continue;
      const choice = options.find((option) => option.label.replace(/\s+/g, " ").trim() === label);
      tried.add(`${layer.heading}|${choice.label}|${choice.at}`);
      if (!await press(page, layer, choice.at)) continue;
      pressed = { label: layer.labels[choice.at].label, heading: layer.heading, asked: layer.labels.map((entry) => entry.label) };
      from = layer;
      break;
    }
    if (!pressed) break;
    if (await wentAway(page, from)) { first ||= pressed; count += 1; tried.clear(); } // what was in its way may be gone too
  }
  if (!first) {
    // No button tapp may press. Escape is the other thing a person tries.
    const [front] = (await popupsInFront(page, { minShare: 25 })).filter((layer) => !layer.signIn);
    if (front) {
      await page.evaluate((i) => { window.__tappPressed = window.__tappPopups?.[i]?.el || null; }, front.index).catch(() => {});
      await page.keyboard.press("Escape").catch(() => {});
      if (await wentAway(page, front, 600)) { first = { label: "Escape", heading: front.heading, asked: front.labels.map((entry) => entry.label) }; count = 1; }
    }
  }
  if (orHide) {
    const [hidden] = await hidePopups(page, { only: (layer) => !layer.signIn && (aboutCookies(layer) || layer.labels.some((entry) => CONSENTS.test(entry.label))) });
    // Its dark backdrop is often a separate sheet with nothing written on it (kipferl.co.uk).
    if (hidden) await hidePopups(page, { only: (layer) => !layer.heading && !layer.labels.length });
    if (hidden && !first) return { label: null, hidden: true, heading: hidden.heading, asked: hidden.labels.map((entry) => entry.label), count: 1 };
  }
  return first ? { ...first, count } : null;
}
