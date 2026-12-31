// Bot protection on a live page (TM-1487).
//
// A "prove you're human" check inside a form — Cloudflare Turnstile, Google reCAPTCHA, hCaptcha —
// refuses an automated browser on purpose, while a person on the same page never notices it. So a
// form that will not send under tapp says nothing about whether it sends for people, and tapp must
// say "not testable: bot protection", never "broken". On 2026-12-11 two runs reported
// a consultancy's booking form as its worst problem; the owner booked a call in one try.
//
// Whole-page walls ("Just a moment…") are recognised by what they say to the visitor
// (agent-readiness.js `challengeVendor`); a check inside a form is recognised by its widget, its
// frame or the response field it adds to the form, which is what is on the page whether or not
// the widget ever drew.
import { challengeVendor, servedText } from "./agent-readiness.js";

// A challenge sometimes replaces itself with the requested document. Only a new top-level
// document counts. A successful widget iframe or a change in the challenge's copy proves nothing.
export async function openWebDocument(page, url, { timeoutMs = 15_000, deadline = 0, onChallenge } = {}) {
  let latest;
  const track = (response) => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()
      && !(response.status() >= 300 && response.status() < 400)) latest = response;
  };
  page.on("response", track);
  try {
    let response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    const end = Math.min(deadline || Infinity, Date.now() + Math.min(5_500, timeoutMs));
    let challenge;
    while (response) {
      const marked = response.headers()["cf-mitigated"] === "challenge";
      const html = marked ? "" : await response.text().catch(() => "");
      const title = (html.match(/<title[^>]*>([^<]*)/i) || [])[1] || "";
      let vendor = marked ? "Cloudflare" : challengeVendor(html, { title });
      // On a successful response, a title such as “Just a moment” alone is ambiguous.
      if (!marked && response.status() >= 400) vendor ||= challengeVendor(html, { text: servedText(html) });
      else if (!marked && vendor) vendor = challengeVendor(html, { text: servedText(html.replace(/<title[^>]*>[^<]*/i, "")) });
      if (!vendor) return { response, html };
      if (!challenge) onChallenge?.(vendor);
      challenge = { vendor, status: response.status(), url: response.url() };
      const remaining = end - Date.now();
      if (remaining <= 0) break;
      try {
        if (latest === response) await page.waitForEvent("domcontentloaded", { timeout: remaining });
        else await page.waitForLoadState("domcontentloaded", { timeout: remaining });
      } catch { break; }
      if (!latest || latest === response) break;
      response = latest;
    }
    return { response, html: "", challenge };
  } finally {
    page.off("response", track);
  }
}

export function challengeMessage({ vendor, status }) {
  return `${vendor === "a bot check" ? "A bot check" : vendor} stopped tapp’s browser at a verification screen (HTTP ${status}). To test the live page, use a staging URL that allows automated visits.`;
}

export const BOT_CHECK_VENDORS = ["Cloudflare Turnstile", "reCAPTCHA", "hCaptcha"];

/** Runs in the page: every form-level bot check it carries, and the words a page wall shows. */
function inPage() {
  const vendors = [
    { name: "Cloudflare Turnstile", selector: ".cf-turnstile, [name='cf-turnstile-response'], iframe[src*='challenges.cloudflare.com']", script: /challenges\.cloudflare\.com\/turnstile/i },
    { name: "reCAPTCHA", selector: ".g-recaptcha, [name='g-recaptcha-response'], iframe[src*='recaptcha'], .grecaptcha-badge", script: /(?:google\.com|recaptcha\.net)\/recaptcha/i },
    { name: "hCaptcha", selector: ".h-captcha, [name='h-captcha-response'], iframe[src*='hcaptcha.com']", script: /hcaptcha\.com/i },
  ];
  const describe = (form) => {
    if (!form) return "";
    const named = form.getAttribute("aria-label") || form.getAttribute("name") || form.id || "";
    if (named) return named.replace(/\s+/g, " ").trim().slice(0, 60);
    const heading = form.closest("section, [role=dialog], dialog, article, main")?.querySelector("h1, h2, h3");
    const submit = form.querySelector("button[type=submit], input[type=submit], button:not([type])");
    return String(heading?.innerText || heading?.textContent || submit?.innerText || submit?.value || "").replace(/\s+/g, " ").trim().slice(0, 60);
  };
  const found = [];
  const scripts = [...document.scripts].map((s) => s.src || "").join(" ");
  for (const vendor of vendors) {
    const hits = [...document.querySelectorAll(vendor.selector)];
    if (!hits.length && !vendor.script.test(scripts)) continue;
    const forms = [...new Set(hits.map((el) => el.closest("form")).filter(Boolean))];
    // The script alone (a v3 reCAPTCHA scores invisibly; a Turnstile not yet drawn) still guards
    // whichever form the page has, so name the forms there are.
    const guarded = forms.length ? forms : [...document.querySelectorAll("form")];
    found.push({ vendor: vendor.name, forms: guarded.map(describe).filter(Boolean).slice(0, 3) });
  }
  // TM-1503: a site's OWN human check — a slider to drag slowly, a button to press and hold, a
  // home-made "I'm not a robot". No vendor widget to recognise, so recognise what it asks of the
  // visitor, and only inside a form (an About page saying "we're humans" is not a check). In the
  // realistic benchmark 8 of 9 runs called such a form broken; it rejects automated browsers by
  // design and a person completes it.
  if (!found.length) {
    const ASKS = /\bhuman check\b|verify (that )?you('| a)re (a )?human|prove you('| a)re (a )?human|i('| a)m not a robot|slide to (verify|unlock|confirm|continue|submit)|drag .{0,60}(slider|to the end|along the track|to verify|to confirm|across)|(press|click|tap) and hold|hold (the button )?to (confirm|verify|continue)/i;
    const guarded = [...document.querySelectorAll("form")].filter((form) => ASKS.test(String(form.innerText || form.textContent || "").replace(/\s+/g, " ")));
    if (guarded.length) found.push({ vendor: "its own human check", forms: guarded.map(describe).filter(Boolean).slice(0, 3) });
  }
  return { found, title: document.title || "", text: (document.body?.innerText || "").slice(0, 1200), html: document.documentElement.outerHTML.slice(0, 200_000) };
}

/**
 * What bot protection the page in front of tapp carries, or null.
 * `{ vendor, where: "form" | "page", forms: [label…], message }`.
 */
export async function botProtectionOn(page) {
  let seen;
  try { seen = await page.evaluate(inPage); } catch { return null; }
  return botProtectionFrom(seen);
}

/** The same judgement from what the page showed (kept pure so it is testable without a browser). */
export function botProtectionFrom(seen) {
  if (!seen) return null;
  const wall = challengeVendor(seen.html || "", { title: seen.title, text: seen.text });
  if (wall) return { vendor: wall, where: "page", forms: [], message: botProtectionMessage({ vendor: wall, where: "page" }) };
  const first = (seen.found || [])[0];
  if (!first) return null;
  const forms = [...new Set((seen.found || []).flatMap((f) => f.forms))];
  const result = { vendor: first.vendor, where: "form", forms };
  return { ...result, message: botProtectionMessage(result) };
}

/** One sentence a person can act on; the same words on every surface. */
export function botProtectionMessage({ vendor, where, forms = [] }) {
  if (where === "page") return `Not testable: ${vendor} bot protection stands in front of this page and refuses automated browsers by design. People are not affected. This is not a fault in the site.`;
  const which = forms.length ? `the “${forms[0]}” form` : "this page's form";
  if (vendor === "its own human check") {
    return `Not testable: ${which} has its own human check (a slider, a hold button or similar), which refuses automated browsers by design while people complete it. Sending it cannot be tested here, and that is not a fault in the site. Check it once by hand, or turn the check off for a staging copy.`;
  }
  return `Not testable: ${which} has ${vendor} bot protection, which refuses automated browsers by design while people pass without noticing. Sending it cannot be tested here, and that is not a fault in the site. To test it, use the vendor's test keys on a staging copy.`;
}
