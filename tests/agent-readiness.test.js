import test from "node:test";
import assert from "node:assert/strict";

import {
  ASSISTANT_AGENTS, ASSISTANT_SCOPE, robotsKeepsAssistantsOut, challengeVendor, servedText,
  collectAgentReadiness, agentReadinessFindings,
} from "../mcp-server/src/agent-readiness.js";
import { parseRobots, robotsAllows } from "../mcp-server/src/web-audit.js";

const browserTest = { skip: process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1", timeout: 90_000 };

const allowsUnder = (robotsText) => {
  const groups = parseRobots(robotsText);
  return (agent) => robotsAllows(groups, "/", agent);
};

test("robots.txt: the assistants it turns away are named; training crawlers are nobody's business here", () => {
  // Two assistants acting for a person are kept out; a training crawler is kept out too and is
  // not mentioned, because the audit takes no side on what a model may learn from.
  const kept = robotsKeepsAssistantsOut(allowsUnder("User-agent: *\nDisallow: /admin\n\nUser-agent: ChatGPT-User\nDisallow: /\n\nUser-agent: claude-user\nDisallow: /\n\nUser-agent: GPTBot\nDisallow: /\n"));
  assert.equal(kept.length, 1);
  assert.equal(kept[0].everyone, false);
  assert.deepEqual(kept[0].agents, ["ChatGPT-User", "Claude-User"], "matched case-insensitively, reported in the vendor's spelling");
  const [finding] = agentReadinessFindings(kept);
  assert.equal(finding.category, "agent");
  assert.equal(finding.type, "robots_keeps_out");
  assert.match(finding.title, /2 assistants acting for a person to stay out \(ChatGPT-User, Claude-User\)/);
  assert.doesNotMatch(finding.title, /GPTBot/);

  // Everyone out is one sentence, not a list of eight.
  const everyone = robotsKeepsAssistantsOut(allowsUnder("User-agent: *\nDisallow: /\n"));
  assert.equal(everyone[0].everyone, true);
  assert.match(agentReadinessFindings(everyone)[0].title, /every crawler to stay out of the whole site/);

  // An ordinary robots.txt, an empty one, and no reader at all say nothing.
  assert.deepEqual(robotsKeepsAssistantsOut(allowsUnder("User-agent: *\nDisallow: /admin\n")), []);
  assert.deepEqual(robotsKeepsAssistantsOut(allowsUnder("")), []);
  assert.deepEqual(robotsKeepsAssistantsOut(null), []);
  assert.ok(ASSISTANT_AGENTS.includes("ChatGPT-User") && ASSISTANT_AGENTS.includes("Claude-User"));
  assert.ok(!ASSISTANT_AGENTS.some((a) => /GPTBot|ClaudeBot|CCBot|Google-Extended/i.test(a)), "training crawlers are not on the list");
});

test("a bot check is recognised by what it says, and the vendor only names it", () => {
  const cloudflare = '<!doctype html><html><head><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></head><body><p>Checking if the site connection is secure</p></body></html>';
  assert.equal(challengeVendor(cloudflare, { title: "Just a moment...", text: servedText(cloudflare) }), "Cloudflare");
  // Cloudflare's script is on every page it fronts; without the words there is no wall.
  const fronted = '<!doctype html><html><head><title>Acme Plumbing</title><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></head><body><h1>Acme</h1><p>We fix pipes.</p></body></html>';
  assert.equal(challengeVendor(fronted, { title: "Acme Plumbing", text: servedText(fronted) }), null);
  // A reCAPTCHA on a contact form is a form, not a wall.
  const form = `<html><head><title>Contact</title></head><body><form><input name="email"><div class="g-recaptcha"></div><script src="https://www.google.com/recaptcha/api.js"></script></form>${"<p>Plenty of ordinary page text here.</p>".repeat(30)}</body></html>`;
  assert.equal(challengeVendor(form, { title: "Contact", text: servedText(form) }), null);
  // Unbranded words still count, as "a bot check".
  assert.equal(challengeVendor("<html><body><h1>Please verify you are a human</h1></body></html>", { title: "", text: "Please verify you are a human" }), "a bot check");
  const [finding] = agentReadinessFindings([{ kind: "bot_check", vendor: "Cloudflare", title: "Just a moment..." }]);
  assert.equal(finding.severity, "high");
  assert.match(finding.title, /Cloudflare stood in front of the page/);
  assert.match(finding.title, /nothing behind it was seen/);
});

test("the served text drops scripts, styles and tags", () => {
  assert.equal(servedText('<html><head><title>T</title><style>p{}</style><script>var a = "lots of code";</script></head><body><div id="app"></div><noscript>Enable JS</noscript></body></html>'), "T");
});

test("the scope says what was looked at and that finishing a purchase was not", () => {
  assert.match(ASSISTANT_SCOPE.checked, /robots\.txt/);
  assert.match(ASSISTANT_SCOPE.checked, /bot check/);
  assert.match(ASSISTANT_SCOPE.notChecked, /finish a purchase/);
  assert.match(ASSISTANT_SCOPE.notChecked, /tapp explore/);
  assert.match(ASSISTANT_SCOPE.botChecks(2), /2 page\(s\)/);
});

// A homepage with the things an assistant trips on: no schema.org data, a clickable <div> and a
// <span onclick>, an email field with no autocomplete hint, and no phone, email, contact, booking
// or shop link anywhere (the form has no email or phone *typed* field, so it is not a way to reach
// the business either). Also a real button and a real link, which must not be counted.
const TRIPPY = `<!doctype html><html><head><title>Acme</title></head><body>
  <h1>Acme</h1>
  <p>${"We are a company that does things for people who need things done. ".repeat(20)}</p>
  <a href="/team">Our team</a>
  <button id="real" type="button">Fine</button>
  <div id="card" class="card">Open the card</div>
  <span onclick="void 0">Also clickable</span>
  <div class="wrap" id="wrapper"><button type="button">Inside a wrapper</button></div>
  <form><input type="text" name="email"><input type="text" name="first_name"><input type="text" name="nickname"><input type="text" name="last_name" autocomplete="family-name"></form>
  <script>
    document.getElementById('card').addEventListener('click', () => {});
    document.getElementById('wrapper').addEventListener('click', () => {});
    document.getElementById('real').addEventListener('click', () => {});
  </script>
</body></html>`;

// The same business done right: schema.org data, a phone link, real controls, hinted fields.
const READY = `<!doctype html><html><head><title>Acme</title>
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"LocalBusiness","name":"Acme","telephone":"+1-555-0100"}</script>
</head><body>
  <h1>Acme</h1><p>${"We fix pipes, fast. ".repeat(60)}</p>
  <a href="tel:+15550100">Call us</a> <a href="/contact">Contact</a>
  <button id="quote" type="button">Get a quote</button>
  <form><input type="email" name="email" autocomplete="email"><input type="text" name="first_name" autocomplete="given-name"></form>
  <script>document.getElementById('quote').addEventListener('click', () => {});</script>
</body></html>`;

async function withBrowser(run) {
  const { chromium } = await import("playwright");
  const { installWebListenerTracking } = await import("../mcp-server/src/web-explorer.js");
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await installWebListenerTracking(context);
    const page = await context.newPage();
    return await run(page);
  } finally { await browser.close(); }
}

test("the pass names what an assistant trips on, and leaves real controls and hinted fields alone", browserTest, async (t) => {
  try { await import("playwright"); } catch { return t.skip("playwright not installed"); }
  const findings = await withBrowser(async (page) => {
    await page.setContent(TRIPPY, { waitUntil: "domcontentloaded" });
    return agentReadinessFindings(await collectAgentReadiness(page, { servedHtml: TRIPPY, isHome: true }));
  });
  const byType = Object.fromEntries(findings.map((f) => [f.type, f]));
  assert.ok(findings.every((f) => f.category === "agent"), "every finding is the third kind");

  assert.ok(byType.no_structured_data, "no schema.org data");
  assert.match(byType.no_structured_data.title, /what this business is, where it is or what it sells/);
  assert.equal(byType.no_structured_data.severity, "low", "an improvement, never the headline of an audit");

  assert.ok(byType.invisible_controls, "the clickable div and span");
  assert.match(byType.invisible_controls.title, /^2 clickable things that are not a button or a link \(“Open the card”, “Also clickable”\)/);
  assert.doesNotMatch(byType.invisible_controls.title, /Fine|Inside a wrapper/, "a real button, and a wrapper around one, are not invisible controls");
  assert.ok(byType.invisible_controls.selector, "and it points at the first one for the evidence shot");

  assert.ok(byType.no_autocomplete, "the email and first-name fields");
  assert.match(byType.no_autocomplete.title, /^2 form fields say nothing about what goes in them \(“email”, “first_name”/);
  assert.doesNotMatch(byType.no_autocomplete.title, /nickname|last_name/, "a field with no plain purpose, and a hinted one, are left alone");

  assert.ok(byType.no_contact_path, "nothing to press to reach the business");
  assert.match(byType.no_contact_path.title, /nothing to press/);

  assert.ok(!byType.empty_without_javascript, "the page is served with its text");
  assert.ok(!byType.bot_check, "no wall");
});

test("a page that is empty until JavaScript runs, and a bot check, are named; a ready page produces nothing", browserTest, async (t) => {
  try { await import("playwright"); } catch { return t.skip("playwright not installed"); }
  const results = await withBrowser(async (page) => {
    const out = {};
    // Served as an empty shell, drawn by a script.
    await page.setContent(READY, { waitUntil: "domcontentloaded" });
    out.shell = agentReadinessFindings(await collectAgentReadiness(page, { servedHtml: '<!doctype html><html><head><title>Acme</title></head><body><div id="app"></div><script src="/app.js"></script></body></html>', isHome: true }));
    // Served as it was drawn.
    out.ready = agentReadinessFindings(await collectAgentReadiness(page, { servedHtml: READY, isHome: true }));
    // A challenge page that answered 200.
    const wall = '<!doctype html><html><head><title>Just a moment...</title></head><body><h1>Checking your browser before accessing acme.example</h1><p>Enable JavaScript and cookies to continue</p><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></body></html>';
    await page.setContent(wall, { waitUntil: "domcontentloaded" });
    out.wall = agentReadinessFindings(await collectAgentReadiness(page, { servedHtml: wall, isHome: true }));
    return out;
  });
  const shell = results.shell.find((f) => f.type === "empty_without_javascript");
  assert.ok(shell, JSON.stringify(results.shell));
  assert.match(shell.title, /the server sends \d+ characters of text and the finished page has \d+\. tapp ran it and read it all/);
  assert.deepEqual(results.ready, [], `a ready page has nothing for assistants: ${JSON.stringify(results.ready)}`);
  assert.equal(results.wall[0]?.type, "bot_check", JSON.stringify(results.wall));
  assert.match(results.wall[0].title, /^Cloudflare stood in front of the page \(“Just a moment\.\.\.”\)/);
  assert.equal(results.wall[0].severity, "high");
});
