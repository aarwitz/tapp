import test from "node:test";
import assert from "node:assert/strict";

// Node 20 has no assert.partialDeepStrictEqual.
const includes = (actual, expected) => { for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, key); };
import { classifyPrompt, narrate, narrateFinding, latestSaid, summarize, parseConnectFragment, latestAuditFor, auditCountsLine } from "../browser/view-model.js";

test.describe("prompt classification", () => {
  test("routes every kind of thing a person can point tapp at", () => {
    assert.equal(classifyPrompt("https://example.com/pricing").kind, "url");
    assert.deepEqual(classifyPrompt("example.com"), { kind: "url", value: "https://example.com" });
    assert.deepEqual(classifyPrompt("github.com/aarwitz/tapp"), { kind: "github", value: "aarwitz/tapp" });
    assert.deepEqual(classifyPrompt("https://github.com/aarwitz/tapp.git"), { kind: "github", value: "aarwitz/tapp" });
    assert.deepEqual(classifyPrompt("aarwitz/tapp"), { kind: "github", value: "aarwitz/tapp" });
    assert.equal(classifyPrompt("~/code/my-app").kind, "path");
    assert.equal(classifyPrompt("/Users/me/app").kind, "path");
    assert.deepEqual(classifyPrompt("com.company.app"), { kind: "bundle", value: "com.company.app" });
    assert.equal(classifyPrompt("/tmp/Build/Products/Debug-iphonesimulator/Demo.app").kind, "app");
    assert.equal(classifyPrompt("~/Downloads/app-debug.apk").kind, "apk");
    assert.deepEqual(classifyPrompt("Acme Bakery"), { kind: "business", value: "Acme Bakery" });
    assert.equal(classifyPrompt("   ").kind, "empty");
  });

  test("extracts target URL, persona, device, and goal from natural-language prompts", () => {
    const withDomain = classifyPrompt("Check checkout on yourshop.com as a first-time buyer on iPhone");
    assert.equal(withDomain.kind, "url");
    assert.equal(withDomain.value, "https://yourshop.com");
    assert.equal(withDomain.naturalLanguage, true);
    assert.equal(withDomain.device, "iPhone 13");
    assert.equal(withDomain.customerName, "First-time buyer");
    assert.match(withDomain.goal, /checkout/i);

    const withFullUrl = classifyPrompt("Test https://example.com/pricing for broken signup buttons");
    assert.equal(withFullUrl.kind, "url");
    assert.equal(withFullUrl.value, "https://example.com/pricing");
    assert.equal(withFullUrl.naturalLanguage, true);
    assert.equal(withFullUrl.device, "desktop");

    const withoutUrl = classifyPrompt("See if someone can buy bread at Acme Bakery on mobile");
    assert.equal(withoutUrl.kind, "business");
    assert.equal(withoutUrl.naturalLanguage, true);
    assert.equal(withoutUrl.device, "iPhone 13");
  });
});

test.describe("chat narration", () => {
  test("leads each engine line with an emoji and keeps the engine's words", () => {
    assert.deepEqual(narrate({ text: 'Tapped "Add to Cart"' }), { kind: "step", icon: "👆", text: 'Tapped "Add to Cart"' });
    assert.equal(narrate({ text: "Typed test@example.com into Email" }).icon, "⌨️");
    assert.equal(narrate({ text: "Signed in as demo@example.com" }).icon, "🔐");
    assert.equal(narrate({ text: "Launching com.demo.app on the booted simulator" }, { platform: "ios" }).icon, "📱");
    assert.equal(narrate({ text: "Launching the dev server" }, { platform: "web" }).icon, "🌐");
    assert.equal(narrate({ text: "Could not launch the app within 60s" }).kind, "warning");
  });
  test("folds action counters into a progress entry instead of a chat line", () => {
    includes(narrate({ text: "12/40 actions · 5 states" }), { kind: "progress", current: 12, total: 40, states: 5 });
  });
  test("colours findings by severity", () => {
    includes(narrateFinding({ severity: "high", title: "Dead control", screen: "Checkout" }), { icon: "🟠", text: "Dead control on Checkout" });
  });
  test("summarises as a pill plus prose and never as a score", () => {
    const gate = summarize("gate", { report: { gate: { outcome: "pass", reasons: ["All 3 contracts replayed"] } } });
    includes(gate, { tone: "ready", pill: "✓ Ready to merge" });
    assert.match(summarize("audit", { pagesAudited: 4, issueCount: 0 }).pill, /Nothing broken/);
  // The third count is its own words, never folded into "issues".
  const assistants = summarize("audit", { pagesAudited: 1, issueCount: 0, forAssistantsCount: 2 });
  assert.equal(assistants.pill, "Nothing broken · 2 for assistants");
  assert.match(assistants.text, /An assistant acting for a customer .* would meet 2 things/);
  assert.match(assistants.text, /“For assistants”/);
  assert.match(summarize("audit", { pagesAudited: 1, issueCount: 3, observationCount: 1, forAssistantsCount: 1 }).pill, /^3 issues · 1 to notice · 1 for assistants$/);
    assert.match(summarize("explore-build", { headline: "Explored 6 screens", screensExplored: 6, actionsPerformed: 20, findings: [] }).text, /not a release decision/);
    assert.doesNotMatch(JSON.stringify(gate), /\b\d{2,3}\/100\b/);
  });
});

test("the person's own agent is told apart in the chat, and its turn is summarised without a verdict (ADR-0012)", () => {
  assert.deepEqual(narrate({ phase: "agent", text: "Looking at the sign-in page." }), { kind: "agent", icon: "🤖", text: "Looking at the sign-in page." });
  // How the agent got there stays behind the chat; a turn that could not finish is still said.
  assert.deepEqual(narrate({ phase: "agent-tool", text: "tapp_look — url: http://localhost:3000/" }), { kind: "behind", icon: "🛠️", text: "tapp_look — url: http://localhost:3000/" });
  assert.deepEqual(narrate({ phase: "agent-warning", text: "Tool error: No booted simulator" }), { kind: "behind", icon: "⚠️", text: "Tool error: No booted simulator" });
  assert.deepEqual(narrate({ phase: "agent-warning", text: "Codex could not finish: rate limited" }), { kind: "warning", icon: "⚠️", text: "Codex could not finish: rate limited" });
  // The banner shows the newest line meant for a person, not the command under it.
  assert.equal(latestSaid([{ phase: "agent", text: "Looking at the project." }, { phase: "agent-tool", text: "$ ls -la" }, { phase: "agent-warning", text: "Tool error: Exit code 1" }]).text, "Looking at the project.");
  assert.equal(latestSaid([{ phase: "agent-tool", text: "$ ls" }]), null);
  // A picture a tapp tool showed the agent is shown to the owner in the chat.
  assert.deepEqual(narrate({ phase: "agent-shot", text: "What tapp saw", shot: "/api/agent/shots/j1-1.jpg" }), { kind: "shots", icon: "📸", text: "What tapp saw", shots: [{ src: "/api/agent/shots/j1-1.jpg", href: "/api/agent/shots/j1-1.jpg", caption: "What tapp saw" }] });
  assert.deepEqual(narrate({ phase: "agent-done", text: "The sign-in works." }), { kind: "agent", icon: "✅", text: "The sign-in works." });
  assert.deepEqual(summarize("agent", { text: "The sign-in works.", turns: 3 }), { tone: "ready", pill: "✓ 3 turns", text: "The sign-in works." });
  assert.deepEqual(summarize("agent", { text: "", turns: 1, isError: true }), { tone: "caution", pill: "Stopped", text: "Done." });
});

test("the runtime's address and secret arrive in the fragment, and only a loopback address with a real secret is believed (ADR-0011 §4)", () => {
  assert.deepEqual(parseConnectFragment("#connect=http%3A%2F%2F127.0.0.1%3A4317&token=" + "a".repeat(32)), { origin: "http://127.0.0.1:4317", token: "a".repeat(32) });
  assert.deepEqual(parseConnectFragment("connect=http://localhost:4317/&token=" + "b".repeat(43)), { origin: "http://localhost:4317", token: "b".repeat(43) });
  assert.equal(parseConnectFragment("#connect=https://evil.example&token=" + "a".repeat(32)), null, "never a remote address");
  assert.equal(parseConnectFragment("#connect=http://127.0.0.1:4317&token=short"), null);
  assert.equal(parseConnectFragment(""), null);
});

test("a brand map narrates each surface and sums up without claiming to have seen what it could not (ADR-0013)", () => {
  assert.deepEqual(narrate({ phase: "brand", text: "YouTube @acme: Channel: Acme" }), { kind: "step", icon: "🧭", text: "YouTube @acme: Channel: Acme" });
  const summary = summarize("brand", { name: "Acme Bakery", surfaces: [{}, {}, {}], counts: { ok: 2, "not-checked": 2 } });
  assert.equal(summary.pill, "2 of 4 seen");
  assert.match(summary.text, /3 surfaces found from the website/);
  assert.match(summary.text, /2 could not be checked/);
  assert.match(summary.text, /never signs in to a social account/);
  assert.equal(summarize("brand", { name: "Acme", surfaces: [{}], counts: { ok: 1, warning: 1 } }).tone, "caution");
});

test("a brand's website row carries the newest audit of that host, in the audit's three counts (ADR-0014)", () => {
  const audits = [
    { id: "web-audit-1", url: "https://www.acme.example/", createdAt: "2026-11-27T10:00:00Z", issueCount: 3, observationCount: 0, forAssistantsCount: 0 },
    { id: "web-audit-2", url: "https://acme.example/pricing", createdAt: "2026-11-28T10:00:00Z", issueCount: 1, observationCount: 2, forAssistantsCount: 2 },
    { id: "web-audit-3", url: "https://other.example/", createdAt: "2026-11-29T10:00:00Z", issueCount: 0 },
  ];
  // Same host, www or not, any path — and the newest wins, not the first.
  assert.equal(latestAuditFor(audits, "https://acme.example/")?.id, "web-audit-2");
  assert.equal(latestAuditFor(audits, "http://www.acme.example")?.id, "web-audit-2");
  assert.equal(latestAuditFor(audits, "https://nobody.example/"), null);
  assert.equal(latestAuditFor(audits, "not a url"), null);
  assert.equal(latestAuditFor([], "https://acme.example/"), null);
  // Three counts, never one number; "nothing broken" is said, never implied by a zero.
  assert.equal(auditCountsLine(audits[1]), "1 issue · 2 to notice · 2 for assistants");
  assert.equal(auditCountsLine(audits[0]), "3 issues");
  assert.equal(auditCountsLine({ issueCount: 0, observationCount: 0, forAssistantsCount: 1 }), "nothing broken · 1 for assistants");
  assert.equal(auditCountsLine({ issues: [], observations: [{}], forAssistants: [] }), "nothing broken · 1 to notice");
  assert.equal(auditCountsLine(null), "");
});

test("the agent's line breaks survive, and a status bar never repeats its words", async () => {
  const { narrate, statusLine } = await import("../browser/view-model.js");
  const answer = "Two things are losing you bookings.\n\n- The **Book a groom** button does nothing.\n- The phone box refuses (617) 555-0123.";
  assert.equal(narrate({ phase: "agent-done", text: answer }).text, answer, "lists stay lists");
  assert.equal(narrate({ phase: "phase", text: "Exploring\n  the site" }).text, "Exploring the site", "a status stays one line");
  const progress = [{ phase: "agent", text: answer }];
  assert.equal(statusLine("agent", progress), "Working on it…");
  assert.equal(statusLine("agent", [...progress, { phase: "setup-waiting", text: "Approve Railway" }]), "Waiting for you");
  assert.ok(statusLine("explore", [{ phase: "phase", text: "x".repeat(200) }]).length <= 70);
});

test("explore recon summary drops read-only copy and persona-team surfaces failed visits honestly", () => {
  const recon = summarize("audit", { purpose: "explore", pagesAudited: 4, suggestedCustomers: [{}, {}, {}] });
  assert.doesNotMatch(recon.text, /read-only|nothing was clicked/i);
  assert.match(recon.pill, /3 people/);
  assert.match(recon.text, /press play/i);

  const failed = summarize("persona-team", { runs: [{ name: "Maya", isError: true, error: "Anthropic API answered HTTP 429" }], report: { counts: { bugs: 0, friction: 0, taste: 0 } } });
  assert.equal(failed.tone, "caution");
  assert.equal(failed.pill, "The visit was cut short");
  assert.match(failed.text, /HTTP 429/);

  const ok = summarize("persona-team", {
    runs: [{ name: "Sarah", summary: "Pricing was clear, though booking required extra clicks." }],
    report: {
      counts: { bugs: 1, friction: 1, taste: 0 },
      layers: {
        bugs: [{ title: "Coach filter reset on mobile" }],
        friction: [{ title: "Pricing hidden behind 3 clicks" }],
        taste: [],
      },
    },
  });
  // Their words and what they met are on the page beside the chat; the chat does not repeat them.
  assert.equal(ok.pill, "Sarah has left");
  assert.match(ok.text, /on the left/);
  assert.match(summarize("persona-team", { runs: [{ name: "Raj, controller" }], suggestedTests: [{}, {}] }).text, /2 things worth keeping an eye on/);
});

test("the visitor picker and brand counts distinguish public text from a completed audit", () => {
  const audit = { purpose: "explore", inconclusive: true, pagesAudited: 0, publicPreview: { vendor: "Cloudflare" },
    observationLimits: ["Cloudflare stopped tapp’s browser."], suggestedCustomers: [{}, {}, {}] };
  const summary = summarize("audit", audit);
  assert.equal(summary.tone, "caution");
  assert.equal(summary.pill, "Public text only");
  assert.match(summary.text, /staging/);
  assert.match(auditCountsLine(audit), /Cloudflare/);
  assert.doesNotMatch(JSON.stringify(summary), /nothing broken|press play/i);
});
