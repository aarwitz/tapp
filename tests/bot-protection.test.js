// TM-1487: a form behind bot protection is "not testable", never "broken".
// On 2026-12-11 two runs called a consultancy's booking form the site's worst problem; the owner
// booked a call in one try. Cloudflare Turnstile refuses automated browsers by design.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { botProtectionFrom, botProtectionMessage } from "../mcp-server/src/bot-protection.js";
import { auditScope } from "../mcp-server/src/web-audit.js";
import { evaluateGate } from "../mcp-server/src/report.js";

const browserTest = { skip: process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1", timeout: 90_000 };
async function playwrightOrSkip(t) {
  try { const { chromium } = await import("playwright"); if (chromium) return true; } catch { /* fallthrough */ }
  t.skip("playwright not installed");
  return false;
}

test("each vendor's check inside a form is recognised, and an unprotected page is not", () => {
  for (const vendor of ["Cloudflare Turnstile", "reCAPTCHA", "hCaptcha"]) {
    const found = botProtectionFrom({ found: [{ vendor, forms: ["Book a call"] }], title: "Acme", text: "Book a call", html: "<html></html>" });
    assert.equal(found.vendor, vendor);
    assert.equal(found.where, "form");
    assert.match(found.message, /^Not testable: the “Book a call” form has/);
    assert.match(found.message, /not a fault in the site/);
  }
  assert.equal(botProtectionFrom({ found: [], title: "Acme", text: "Welcome", html: "<html></html>" }), null);
});

test("a whole-page wall is recognised by what it says, as before", () => {
  const found = botProtectionFrom({ found: [], title: "Just a moment...", text: "Checking your browser", html: "<script src='/cdn-cgi/challenge-platform/x.js'></script>" });
  assert.equal(found.where, "page");
  assert.equal(found.vendor, "Cloudflare");
  assert.match(botProtectionMessage(found), /stands in front of this page/);
});

test("the audit lists a protected form first under what it could not check", () => {
  const { notChecked } = auditScope({ pages: 2, protectedForms: [{ vendor: "Cloudflare Turnstile", forms: ["Good work starts with a conversation."], path: "/" }] });
  assert.match(notChecked[0], /^sending the “Good work starts with a conversation\.” form on \/: it has Cloudflare Turnstile bot protection/);
});

test("the gate reads a journey a bot check stopped as inconclusive, never as a failure", () => {
  const report = { deterministicFindingCounts: { critical: 0, high: 0, medium: 0, low: 0 }, inconclusive: false };
  const blocked = { name: "Book a call", passed: false, total: 4, executed: 3, failed: 0, steps: [{ action: "tap", status: "blocked" }], deterministicFailed: false, modelObserved: false, blocked: { vendor: "Cloudflare Turnstile", where: "form" } };
  const gate = evaluateGate({ report, flows: [blocked] });
  assert.equal(gate.outcome, "inconclusive");
  assert.ok(gate.reasonDetails.some((r) => r.kind === "inconclusive" && /bot protection \(Cloudflare Turnstile\)/.test(r.message)));
  assert.ok(!gate.reasonDetails.some((r) => r.kind === "fail"));
});

// The real thing, in a real browser: the same booking form with and without a Turnstile widget,
// and a reCAPTCHA badge on a page whose link is simply dead.
function serve() {
  const form = (protectedBy) => `<!doctype html><title>Book</title><body>
    <section><h2>Book a call</h2><form>
      <label>Your name <input name="name"></label>
      ${protectedBy === "turnstile" ? `<div class="cf-turnstile" data-sitekey="x"></div><input type="hidden" name="cf-turnstile-response">` : ""}
      <p id="msg"></p><button type="submit" disabled>Request this time</button>
    </form></section></body>`;
  const pages = {
    "/protected": form("turnstile"),
    "/plain": form(""),
    "/badge": `<!doctype html><title>Home</title><body><div class="grecaptcha-badge"></div><a href="/nowhere">Prices</a></body>`,
  };
  const server = http.createServer((req, res) => {
    const html = pages[new URL(req.url, "http://x").pathname];
    res.writeHead(html ? 200 : 404, { "content-type": "text/html" });
    res.end(html || "nope");
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function run(flow) {
  const { runWebFlow } = await import("../mcp-server/src/web-flow.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-bot-"));
  const logPath = path.join(dir, "flow.log");
  const result = await runWebFlow({ flow: { timeoutMs: 1500, ...flow }, logPath });
  return { result, logPath };
}

test("a journey filling in a Turnstile-protected form ends not testable, and an unprotected form still fails", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const steps = [{ type: { field: "Your name", value: "Dana" } }, { tap: "Request this time" }, { assert_text: { of: "msg", contains: "sent" } }];
    const guarded = await run({ name: "Book a call", url: `${base}/protected`, steps });
    assert.equal(guarded.result.passed, false);
    assert.equal(guarded.result.blocked?.vendor, "Cloudflare Turnstile");
    assert.equal(guarded.result.failed, 0, "a refused robot is not a failure");
    const report = spawnSync("python3", ["scripts/flow_lib.py", "report", guarded.logPath], { encoding: "utf8" });
    assert.equal(report.status, 3, "flow_lib exits 3 (inconclusive) for a blocked journey");
    assert.match(report.stdout, /🛡️ FLOW NOT TESTABLE — Book a call/);
    assert.match(report.stdout, /Not a failure:/);

    const plain = await run({ name: "Book a call", url: `${base}/plain`, steps: steps.slice(0, 2) });
    assert.equal(plain.result.passed, false);
    assert.equal(plain.result.blocked, undefined, "no bot check, so a dead button is a real failure");
    assert.equal(plain.result.failed, 1);

    // A reCAPTCHA badge sits on the page, but the journey filled in nothing: a dead link is still a failure.
    const badge = await run({ name: "Prices", url: `${base}/badge`, steps: [{ tap: "Prices" }, { assert_screen: "Prices" }] });
    assert.equal(badge.result.blocked, undefined);
    assert.equal(badge.result.failed, 1);
  } finally {
    server.close();
  }
});

// TM-1503: a site's own human check — no vendor widget — was still called a broken form in 8 of 9
// runs of the realistic benchmark. It is recognised by what it asks of the visitor, inside a form.
test("a site's own slider or hold-button human check makes a form not testable; talk of humans elsewhere does not", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const { chromium } = await import("playwright");
  const { botProtectionOn } = await import("../mcp-server/src/bot-protection.js");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const at = async (html) => { await page.setContent(`<!doctype html><body>${html}</body>`); return botProtectionOn(page); };
    const slider = await at(`<h2>Tell us about your project</h2><form aria-label="Custom request"><label>Name<input></label>
      <div class="human-check"><p>Human check · Drag the marigold to the end of the track slowly.</p><div class="track"></div></div>
      <button>Send project request</button></form>`);
    assert.equal(slider?.vendor, "its own human check");
    assert.deepEqual(slider.forms, ["Custom request"]);
    assert.match(slider.message, /Not testable: the “Custom request” form has its own human check/);
    assert.match(slider.message, /Check it once by hand/);
    assert.doesNotMatch(slider.message, /vendor's test keys/);
    assert.equal((await at(`<form><p>Press and hold to confirm</p><button>Hold</button></form>`))?.vendor, "its own human check");
    assert.equal((await at(`<form><label><input type=checkbox> I'm not a robot</label><button>Send</button></form>`))?.vendor, "its own human check");
    // Not checks: words about people outside a form, and an ordinary form that mentions dragging files.
    assert.equal(await at(`<section><h2>About</h2><p>We're humans, not robots: a real person answers every message.</p></section><form><input><button>Join</button></form>`), null);
    assert.equal(await at(`<form><p>Drag your photos here or browse</p><input type=file><button>Upload</button></form>`), null);
  } finally { await browser.close(); }
});
