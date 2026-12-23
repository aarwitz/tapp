// What a website's chat assistant actually said (TM-1491).
//
// tapp's view of a page lists buttons, links, fields, headings, paragraphs and list items. A chat
// widget's messages are usually plain <div>s, often inside a shadow root or a frame, in a list
// that scrolls — so on a fitness marketplace two runs talked to the site's assistant and judged replies
// they never read ("the chat panel can't be scrolled by our tools and its text isn't
// machine-readable"). An assistant answering with an error or "out of credits" would be missed.
//
// A conversation is found from its input: a text box that asks for a message ("Ask me anything…",
// "Type a message", "Write a reply") or sits in something called chat/message/conversation, or a
// role="log" region. Its panel is the nearest ancestor that holds the input and some text and is
// still a panel (narrower than most of the screen, or pinned in place). The panel's text is read
// whole — innerText includes what is scrolled out of view — so nothing depends on scrolling.

/** Runs in a frame: every chat conversation it shows, oldest line first. */
function conversationsInFrame() {
  const CHAT_WORDS = /chat|messag|conversation|transcript|assistant|support|widget|bot\b|intercom|drift|crisp|tawk|zendesk|hubspot/i;
  const ASKS = /ask|message|type|question|chat|reply|write|anything|help/i;
  const out = [];
  const seen = new Set();
  const roots = [document];
  // Open shadow roots, breadth first; a chat widget is often a custom element.
  for (let i = 0; i < roots.length && i < 400; i += 1) {
    for (const el of roots[i].querySelectorAll("*")) if (el.shadowRoot) roots.push(el.shadowRoot);
  }
  const shown = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const describe = (el) => `${el.id || ""} ${typeof el.className === "string" ? el.className : ""} ${el.getAttribute?.("aria-label") || ""} ${el.getAttribute?.("role") || ""}`;
  const parentOf = (el) => el.parentElement || (el.getRootNode?.() instanceof ShadowRoot ? el.getRootNode().host : null);
  const narrow = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width <= Math.max(520, innerWidth * 0.62) || style.position === "fixed" || style.position === "sticky";
  };
  const panelFor = (start) => {
    let panel = null;
    let el = parentOf(start);
    for (let depth = 0; el && depth < 14 && el !== document.body && el !== document.documentElement; depth += 1) {
      if (!narrow(el)) break;
      if ((el.innerText || "").trim().length > 20) panel = el;
      el = parentOf(el);
    }
    return panel;
  };
  const candidates = [];
  for (const root of roots) {
    for (const input of root.querySelectorAll("textarea, input[type=text], input:not([type]), [contenteditable=true], [contenteditable='']")) {
      if (!shown(input)) continue;
      const hint = `${input.getAttribute("placeholder") || ""} ${input.getAttribute("aria-label") || ""} ${describe(input)}`;
      let chatty = ASKS.test(hint) && !/search|zip|email|name|phone|address|city|location|promo|coupon/i.test(hint);
      for (let el = parentOf(input), depth = 0; !chatty && el && depth < 8; el = parentOf(el), depth += 1) if (CHAT_WORDS.test(describe(el))) chatty = true;
      if (chatty) candidates.push(input);
    }
    for (const log of root.querySelectorAll("[role=log]")) if (shown(log)) candidates.push(log);
  }
  for (const start of candidates) {
    const panel = start.getAttribute?.("role") === "log" ? start : panelFor(start);
    if (!panel || seen.has(panel)) continue;
    seen.add(panel);
    const typed = start.value || "";
    const lines = String(panel.innerText || "").split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean)
      .filter((line) => !typed || line !== typed.trim());
    if (!lines.length) continue;
    const placeholder = start.getAttribute?.("placeholder") || "";
    // A reply still being written: a typing dots, a spinner, or the widget saying it is busy.
    const busy = [...panel.querySelectorAll("[aria-busy=true], [class*=typing i], [class*=thinking i], [class*=loading i], [class*=spinner i], [class*=pending i]")].some(shown);
    out.push({ input: placeholder, lines: lines.slice(-200), busy });
  }
  return out;
}

/**
 * Every chat conversation on the page, in the top document and in each frame (a frame from
 * another origin too: Playwright can read those, a page script cannot).
 * `[{ frame, input, lines, text }]`, newest line last.
 */
export async function readConversations(page) {
  const found = [];
  const frames = typeof page.frames === "function" ? page.frames() : [page];
  for (const frame of frames) {
    let items = [];
    try { items = await frame.evaluate(conversationsInFrame); } catch { continue; }
    for (const item of items || []) {
      const text = item.lines.join("\n");
      found.push({ frame: frame === page.mainFrame?.() ? "" : safeUrl(frame), input: item.input, lines: item.lines, text, busy: !!item.busy });
    }
  }
  return found;
}

const safeUrl = (frame) => { try { return frame.url(); } catch { return ""; } };
const textOf = (conversations) => conversations.map((c) => c.text).join("\n\f\n");

/**
 * After a message is sent: wait until the conversation has changed and then stopped changing, so
 * a streamed reply is read whole. Returns the settled conversations and whether a reply arrived.
 */
export async function waitForConversationToSettle(page, before = "", { quietMs = 2500, maxMs = 45_000, pollMs = 400 } = {}) {
  // Measured on a live site, 2026-12-11: the widget shows its menu at once and streams the real
  // answer 17 s later, with a typing indicator in between. So: wait while anything says it is
  // still writing, then for the text to stop changing.
  const started = Date.now();
  let current = await readConversations(page);
  let last = textOf(current);
  let stableSince = Date.now();
  let stuck = false;
  while (Date.now() - started < maxMs) {
    await page.waitForTimeout(pollMs);
    current = await readConversations(page);
    const now = textOf(current);
    if (now !== last) { last = now; stableSince = Date.now(); continue; }
    const busy = current.some((c) => c.busy);
    // The tap had nothing to do with the chat: nothing changed and nothing is being written.
    if (!busy && now === before && Date.now() - started >= 1500) break;
    if (!busy && now !== before && Date.now() - stableSince >= quietMs) break;
    // "Typing…" that never turns into words: stop and say so rather than hold the session.
    if (busy && Date.now() - stableSince >= 20_000) { stuck = true; break; }
  }
  const timedOut = stuck || Date.now() - started >= maxMs;
  return { conversations: current, replied: textOf(current) !== before, waitedMs: Date.now() - started, ...(timedOut ? { timedOut: true } : {}) };
}

/** The last part of a conversation, for a snapshot an agent reads every turn. */
export function conversationSummary(conversations, maxChars = 3000) {
  if (!conversations?.length) return null;
  // The conversation that says the most is the one being had; a closed launcher says little.
  const main = [...conversations].sort((a, b) => b.text.length - a.text.length)[0];
  const text = main.text.length > maxChars ? `…${main.text.slice(-maxChars)}` : main.text;
  return { ...(main.frame ? { frame: main.frame } : {}), input: main.input, text };
}
