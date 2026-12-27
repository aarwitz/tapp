// What an assistant acting for a customer meets on this site.
//
// A growing share of a website's visitors are not people: a shopping assistant comparing prices,
// a browsing agent booking a table, a customer's own AI asked "find me a plumber nearby and get a
// quote". They read the same pages a person does, with no eyes and no patience: a clickable <div>
// is not a control to them, a price that lives only in the layout is a guess, a bot check is a
// locked door, and robots.txt is read as law. None of that is a defect — the site works for a
// person, who never notices — so tapp reports it as its own kind, **for assistants**, apart from
// issues and apart from what a person would notice. Three numbers, never merged.
//
// Every check is deterministic and read-only: the page as rendered, the HTML as served, and
// robots.txt. Whether an assistant can actually *finish* a purchase or a booking needs clicks and
// a form submitted, which is `tapp explore` on an environment you own — the audit says so
// instead of guessing (ADR-0014).
const CAPS = { invisible: 6, fields: 5 };

// User agents that act for a person at the moment they ask — a customer's assistant reading a
// page on their behalf, and the search those assistants answer from — as their vendors document
// them. Training crawlers (GPTBot, ClaudeBot, CCBot, Google-Extended) are deliberately absent:
// keeping those out is a choice about a corpus, not about customers, and the audit takes no side.
export const ASSISTANT_AGENTS = Object.freeze([
  "ChatGPT-User", "OAI-SearchBot", "Claude-User", "Claude-SearchBot", "Perplexity-User", "PerplexityBot", "DuckAssistBot", "Meta-ExternalFetcher",
]);

/**
 * Which assistants robots.txt turns away from the whole site. `allows(agent)` answers for one
 * lowercase agent name against "/" — the audit passes its own robots reader in, so this file
 * does not need to parse anything. An agent robots.txt cannot have heard of answers for `*`.
 */
export function robotsKeepsAssistantsOut(allows) {
  if (typeof allows !== "function") return [];
  if (!allows("nobody-in-particular")) return [{ kind: "robots_keeps_out", everyone: true, agents: [] }];
  const agents = ASSISTANT_AGENTS.filter((agent) => !allows(agent.toLowerCase()));
  return agents.length ? [{ kind: "robots_keeps_out", everyone: false, agents }] : [];
}

// A bot check is recognised by what it says to the visitor, never by a vendor's script alone:
// every Cloudflare-fronted page carries Cloudflare's script, and a reCAPTCHA on a contact form is
// not a wall. The host only names the vendor once the words have said there is a wall.
const CHALLENGE_WORDS = /just a moment|attention required|verify (?:that )?you are (?:a )?human|checking (?:if the site connection is secure|your browser)|enable javascript and cookies to continue|are you a robot|pardon our interruption|request unsuccessful|please verify you are a human|unusual traffic from your/i;
const CHALLENGE_VENDORS = [
  [/challenges\.cloudflare\.com|cdn-cgi\/challenge-platform|cf-chl|__cf_chl|cloudflare/i, "Cloudflare"],
  [/hcaptcha\.com/i, "hCaptcha"],
  [/recaptcha/i, "reCAPTCHA"],
  [/datadome\.co|captcha-delivery\.com/i, "DataDome"],
  [/perimeterx|px-cdn\.net|px-cloud\.net|human security/i, "PerimeterX"],
  [/_incapsula_resource|imperva/i, "Imperva"],
  [/_sec\/cp_challenge|akamai/i, "Akamai"],
];

/** The vendor of a bot check standing in front of the page, "a bot check" when unbranded, or null. */
export function challengeVendor(html = "", { title = "", text = "" } = {}) {
  const words = CHALLENGE_WORDS.test(String(title)) || CHALLENGE_WORDS.test(String(text).slice(0, 1200));
  if (!words) return null;
  return CHALLENGE_VENDORS.find(([re]) => re.test(String(html).slice(0, 200_000)))?.[1] || "a bot check";
}

/** The text a reader gets from HTML without running anything: no scripts, styles or tags. */
export function servedText(html = "") {
  return String(html)
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Run the in-page pass. `servedHtml` is the document as the server sent it, so the page can be
 * compared with what an assistant that does not run JavaScript would get. Returns raw entries;
 * `agentReadinessFindings` turns them into findings.
 */
export async function collectAgentReadiness(page, { servedHtml = "", isHome = false, caps = CAPS } = {}) {
  try {
    const seen = await page.evaluate(({ limits, home }) => {
      const out = [];
      let n = 0;
      const tag = (el) => { n += 1; el.setAttribute("data-tapp-assistant", String(n)); return `[data-tapp-assistant="${n}"]`; };
      const visible = (el) => {
        if (!el || !el.getClientRects || el.getClientRects().length === 0) return false;
        const style = getComputedStyle(el);
        if (style.visibility === "hidden" || style.display === "none") return false;
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      };
      const textOf = (el) => (el.innerText || el.textContent || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();

      // ── schema.org data: the one thing a machine reads without guessing ──────────────────
      let typed = 0;
      for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
        try {
          const data = JSON.parse(script.textContent || "");
          const list = Array.isArray(data) ? data : Array.isArray(data?.["@graph"]) ? data["@graph"] : [data];
          if (list.some((item) => item && item["@type"])) typed += 1;
        } catch { /* unparseable is the same as absent */ }
      }
      if (!typed) out.push({ kind: "no_structured_data", home });

      // ── clickable things that are not controls ──────────────────────────────────────────
      // The listener tracking the audit installs records click handlers per element; an element
      // with one that is not a link, a button or anything with a role is invisible to an
      // assistant, a screen reader and the Tab key alike. A wrapper around a real control, or a
      // child of one, is that control's own behaviour and is not counted.
      const listeners = Symbol.for("tapp.clickListeners");
      const native = "a[href], button, input, select, textarea, summary, label, option, [role], [tabindex], [contenteditable]";
      const sample = [];
      let invisible = 0;
      for (const el of document.querySelectorAll("body *")) {
        const listening = (el[listeners] && el[listeners].size > 0) || el.hasAttribute("onclick");
        if (!listening || el.matches(native) || el.closest("a[href], button, [role]")) continue;
        if (el.querySelector("a[href], button, input, select, textarea, [role=button], [role=link]")) continue;
        if (!visible(el)) continue;
        invisible += 1;
        if (sample.length < limits.invisible) sample.push({ label: textOf(el).slice(0, 40) || `<${el.tagName.toLowerCase()}>`, selector: tag(el) });
      }
      if (invisible) out.push({ kind: "invisible_controls", total: invisible, sample });

      // ── form fields with no autocomplete hint ───────────────────────────────────────────
      // `autocomplete="email"` is how a browser, a password manager and an assistant all know
      // which box is the email. Only the fields whose purpose is plain are asked about.
      const purpose = /e-?mail|phone|tel\b|mobile|first.?name|last.?name|full.?name|your.?name|address|zip|postal|postcode|city|card/i;
      const fields = [];
      let unhinted = 0;
      for (const input of document.querySelectorAll("input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]):not([type=search]):not([type=password]):not([type=file])")) {
        if (!visible(input) || input.hasAttribute("autocomplete")) continue;
        const type = (input.getAttribute("type") || "text").toLowerCase();
        const name = input.getAttribute("name") || input.id || input.getAttribute("placeholder") || "";
        if (!(type === "email" || type === "tel" || purpose.test(name))) continue;
        unhinted += 1;
        if (fields.length < limits.fields) fields.push({ name: (name || type).slice(0, 40), selector: tag(input) });
      }
      if (unhinted) out.push({ kind: "no_autocomplete", total: unhinted, sample: fields });

      // ── a way to act, from the homepage ─────────────────────────────────────────────────
      // An assistant is sent to do something: call, book, buy, ask. A homepage with no phone,
      // email, contact, booking or shop link and no form gives it nothing to press.
      if (home) {
        const way = /contact|book|appointment|reserv|quote|order|shop|store|cart|checkout|buy|purchase|schedule|sign ?up|get started|pricing|menu|locations?|call|email|enquir|inquir|visit us|support|help/i;
        const links = [...document.querySelectorAll("a[href]")].filter(visible);
        const reachable = links.some((a) => /^(tel|mailto|sms):/i.test(a.getAttribute("href") || ""))
          || links.some((a) => way.test(textOf(a)) || way.test(a.getAttribute("href") || ""))
          || !!document.querySelector("form textarea, form input[type=email], form input[type=tel]");
        if (!reachable) out.push({ kind: "no_contact_path" });
      }

      const body = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
      return { items: out, drawn: body.length, title: document.title || "", text: body.slice(0, 1200) };
    }, { limits: caps, home: isHome });

    const items = seen.items;
    // The page as served against the page as drawn: an assistant that reads HTML without running
    // it gets the first one.
    const served = servedText(servedHtml).length;
    if (servedHtml && served < 200 && seen.drawn > 800) items.push({ kind: "empty_without_javascript", served, drawn: seen.drawn });
    const vendor = challengeVendor(servedHtml, { title: seen.title, text: seen.text });
    if (vendor) items.unshift({ kind: "bot_check", vendor, title: seen.title.slice(0, 60) });
    return items;
  } catch {
    // This pass must never be the reason an audit fails.
    return [];
  }
}

/** Turn raw entries into the finding shape the report and the Studio already render. */
export function agentReadinessFindings(raw = []) {
  const out = [];
  const plural = (n, one, many) => (n === 1 ? one : many);
  for (const o of raw) {
    const base = { category: "agent", severity: "medium", selector: o.selector || null };
    switch (o.kind) {
      case "bot_check":
        out.push({ ...base, severity: "high", type: "bot_check", title: `${o.vendor} stood in front of the page${o.title ? ` (“${o.title}”)` : ""} — an assistant acting for a customer meets the same wall, and nothing behind it was seen`, target: o.vendor });
        break;
      case "robots_keeps_out":
        out.push(o.everyone
          ? { ...base, type: "robots_keeps_out", title: "robots.txt tells every crawler to stay out of the whole site — assistants and their search read that as law, so a customer who asks one about this business gets nothing", target: "robots.txt:*" }
          : { ...base, type: "robots_keeps_out", title: `robots.txt tells ${o.agents.length} assistant${plural(o.agents.length, "", "s")} acting for a person to stay out (${o.agents.join(", ")}) — a customer who asks ${plural(o.agents.length, "it", "one of them")} about this business gets nothing`, target: `robots.txt:${o.agents.join(",")}` });
        break;
      case "no_structured_data":
        out.push(o.home
          // Low, not medium (TM-1417): a missing label is an improvement to make, not a wall, and
          // at medium it led audits of perfectly good sites as if it were the main thing wrong.
          ? { ...base, severity: "low", type: "no_structured_data", title: "The homepage does not label what this business is, where it is or what it sells in a form machines read (schema.org) — assistants and search work it out from the wording instead", target: "ld+json" }
          : { ...base, severity: "low", type: "no_structured_data", title: "No schema.org data on the page — an assistant reads the layout and guesses what is on offer", target: "ld+json" });
        break;
      case "invisible_controls":
        out.push({ ...base, type: "invisible_controls", title: `${o.total} clickable thing${plural(o.total, " that is", "s that are")} not a button or a link (${o.sample.map((s) => `“${s.label}”`).join(", ")}) — an assistant, a screen reader and the Tab key all miss ${plural(o.total, "it", "them")}`, target: o.sample[0]?.label || "control", selector: o.sample[0]?.selector || null });
        break;
      case "no_autocomplete":
        out.push({ ...base, severity: "low", type: "no_autocomplete", title: `${o.total} form field${plural(o.total, " says", "s say")} nothing about what goes in ${plural(o.total, "it", "them")} (${o.sample.map((s) => `“${s.name}”`).join(", ")}; no autocomplete hint) — an assistant filling the form has to guess which one is the email`, target: o.sample[0]?.name || "field", selector: o.sample[0]?.selector || null });
        break;
      case "no_contact_path":
        out.push({ ...base, type: "no_contact_path", title: "No phone, email, contact, booking or shop link on the homepage, and no form — an assistant sent to reach this business or buy from it has nothing to press", target: "homepage" });
        break;
      case "empty_without_javascript":
        out.push({ ...base, type: "empty_without_javascript", title: `This page's words only exist once JavaScript runs: the server sends ${o.served} characters of text and the finished page has ${o.drawn}. tapp ran it and read it all; link previews and assistants that read the HTML without running it get almost nothing`, target: "html" });
        break;
      default:
        break;
    }
  }
  return out;
}

/** What this pass looked at and what it could not, in the words the audit's scope uses. */
export const ASSISTANT_SCOPE = Object.freeze({
  checked: "what an assistant acting for a customer meets: robots.txt rules aimed at assistants, a bot check in front of the page, schema.org data, controls that are not buttons or links (a <div> with a handler), form fields with no autocomplete hint, a way to reach the business from the homepage, pages that are empty until JavaScript runs",
  notChecked: "whether an assistant can finish a purchase, a booking or an enquiry — that needs clicks and a form submitted, which is `tapp explore` on an environment you own",
  botChecks: (count) => `a bot check stood in front of ${count} page(s): what it covers was not seen by this audit, and is not seen by an assistant either`,
});
