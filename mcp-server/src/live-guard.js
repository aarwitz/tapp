// On somebody's live site tapp never pays, books or sends a form unless the owner said it may.
// A list of button names cannot hold that line ("OK", "Continue to room charge" and an unlabelled
// arrow all send things), so this looks at what the control is attached to: a button beside fields
// that ask who you are, or what you will pay, is about to send them. Used before every press, by
// visits (customer-visit.js) and by saved tests (web-flow.js).

const COMMITS = String.raw`\b(place (?:my |your )?order|pay(?: now| \W?\d.*| with .*)?$|complete (?:purchase|order|booking|payment)|purchase now|confirm (?:booking|reservation|order|purchase|payment|appointment)|submit(?: payment| order| request| form| application| enquiry| inquiry)?$|send(?: message| request| enquiry| inquiry| it)?$|charge (?:card|to)|room charge|donate \W?\d|delete (?:my )?account|remove account|close account|cancel (?:subscription|booking|order|appointment|plan))\b`;
const PERSONAL = String.raw`e-?mail|phone|mobile number|\btel\b|first.?name|last.?name|full.?name|your.?name|surname|card.?(?:number|no)|cc-|cvc|cvv|expir|iban|routing|account.?(?:number|no)|invoice|amount|address|postcode.*street|message|comments?|company|date.?of.?birth|\bssn\b|passport`;

// Runs in the page. `el` is what is about to be pressed; Enter inside a field presses its form.
function inspectControl(el, { commits, personal, enter }) {
  if (!el || el.nodeType !== 1) return null;
  const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const control = el.closest("button,a,input,select,textarea,[role=button],[role=link],[role=menuitem],summary,label") || el;
  const label = clean(control.getAttribute("aria-label") || control.innerText || control.value || control.getAttribute("title")).slice(0, 120);
  const tag = control.tagName;
  const type = String(control.getAttribute("type") || "").toLowerCase();
  const isField = tag === "TEXTAREA" || tag === "SELECT" || (tag === "INPUT" && !["submit", "image", "button", "reset"].includes(type));
  if (isField && !enter) return null; // putting the cursor somewhere sends nothing
  if (enter && tag === "TEXTAREA") return null; // a new line
  const href = tag === "A" ? control.getAttribute("href") || "" : "";
  const goesSomewhere = tag === "A" && href && !href.startsWith("#") && !/^javascript:/i.test(href);
  if (new RegExp(commits, "i").test(label) && !goesSomewhere && !isField) return { label, why: "label" };
  if (goesSomewhere) return null;

  const asksWhoYouAre = (field) => {
    const fieldType = String(field.type || "").toLowerCase();
    if (["hidden", "submit", "button", "image", "reset", "checkbox", "radio", "search"].includes(fieldType)) return false;
    if (!field.getClientRects().length) return false;
    if (["email", "tel", "password"].includes(fieldType)) return true;
    const words = [field.name, field.id, field.placeholder, field.autocomplete, field.getAttribute("aria-label"), ...[...(field.labels || [])].map((l) => l.innerText)].join(" ");
    if (/search|zip|coupon|promo/i.test(words)) return false;
    return new RegExp(personal, "i").test(words) || field.tagName === "TEXTAREA";
  };
  // Signing in sends nothing to anyone. Signing up does, and asks for more than an email and a password.
  const signsIn = (scope, asked) => [...scope.querySelectorAll("input[type=password]")].filter((field) => field.getClientRects().length).length === 1
    && asked.length <= 2 && (isField || /^(?:sign|log)[ -]?(?:in|on)\b/i.test(label));
  const fieldsIn = (scope) => [...scope.querySelectorAll("input,textarea,select")].filter(asksWhoYouAre);
  const form = control.form || control.closest("form");
  if (form) {
    const presses = enter || type === "submit" || type === "image" || (tag === "BUTTON" && type !== "button" && type !== "reset");
    const asked = fieldsIn(form);
    if (signsIn(form, asked)) return null;
    if (asked.length && (presses || asked.some((field) => field.value))) return { label: label && !isField ? label : "this form", why: "form" };
    return null;
  }
  // Site builders and single-page apps often draw a form without <form>. Then the sign is a
  // button in the same small group as details that have been filled in.
  if (enter && !asksWhoYouAre(control)) return null;
  let scope = control.parentElement;
  for (let hops = 0; scope && scope !== document.body && hops < 6; hops += 1, scope = scope.parentElement) {
    const asked = fieldsIn(scope);
    if (asked.length && signsIn(scope, asked)) return null;
    if (asked.some((field) => field.value)) return { label: label || "this form", why: "form" };
  }
  return null;
}

const asked = (enter = false) => ({ commits: COMMITS, personal: PERSONAL, enter });

/** What pressing this locator would send, or null when it sends nothing that matters. */
export async function wouldCommit(locator, { enter = false } = {}) {
  try { return await locator.evaluate(inspectControl, asked(enter), { timeout: 3_000 }); }
  catch { return null; }
}

async function handleAt(frame, x, y, depth = 0) {
  const handle = (await frame.evaluateHandle(([px, py]) => {
    let hit = document.elementFromPoint(px, py);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }, [x, y])).asElement();
  if (!handle || depth > 3) return handle;
  const child = await handle.contentFrame();
  if (!child) return handle;
  const at = await handle.evaluate((el) => { const box = el.getBoundingClientRect(); return { x: box.x + el.clientLeft, y: box.y + el.clientTop }; });
  return handleAt(child, x - at.x, y - at.y, depth + 1);
}

/** The same question for a point on the screen, through frames and shadow roots. */
export async function pointWouldCommit(page, x, y) {
  try { return (await (await handleAt(page.mainFrame(), x, y))?.evaluate(inspectControl, asked())) || null; }
  catch { return null; }
}

/** The same question for a key press, which acts on whatever has the focus. */
export async function keyWouldCommit(page, key) {
  if (!/^(?:enter|numpadenter|space| )$/i.test(String(key || ""))) return null;
  const space = !/enter/i.test(key);
  for (const frame of page.frames()) {
    try {
      const handle = (await frame.evaluateHandle(() => {
        let at = document.activeElement;
        while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
        return at && at !== document.body && at.tagName !== "IFRAME" ? at : null;
      })).asElement();
      if (!handle) continue;
      const isField = await handle.evaluate((el) => /^(?:INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !/^(?:submit|button|image|reset)$/i.test(el.type));
      if (space && isField) return null;
      return await handle.evaluate(inspectControl, asked(isField));
    } catch { /* a frame can go away */ }
  }
  return null;
}
