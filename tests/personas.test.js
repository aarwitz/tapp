import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  derivePersonas,
  deriveJourneysFromObservation,
  buildLayeredFeedbackReport,
  formatLayeredFeedbackMarkdown,
  appendFeedbackCheckpoint,
  understandSite,
} from "../mcp-server/src/personas.js";
import { checkSurface, extractYoutubeChannelId, parseYoutubeFeed } from "../mcp-server/src/surfaces.js";
import { runHostedCustomerVisit } from "../mcp-server/src/customer-visit.js";
import http from "node:http";

test("derivePersonas generates actor, commerce, and channel personas cleanly", () => {
  const personas = derivePersonas({
    actors: { coach: { role: "coach", goal: "Manage client sessions" } },
    uiMap: { nodes: [{ name: "Checkout", routes: [{ platform: "web", path: "/checkout" }] }] },
    brand: { surfaces: [{ kind: "youtube", check: { status: "ok" } }] },
  });
  assert.equal(personas[0].id, "coach");
  assert.equal(personas.some((p) => p.id === "first-time-viewer"), true);
  assert.equal(personas.some((p) => p.id === "first-time-buyer" && p.device === "iPhone 13"), true);
  assert.equal(personas.some((p) => p.id === "skeptical-visitor"), true);

  // Summary rows from BrandStore.list() store `surfaces` as a count; derivePersonas must never throw.
  const fromSummary = derivePersonas({ brand: { surfaces: 3 } });
  assert.ok(fromSummary.length >= 2);
});

test("layered feedback report separates verified vs observed bugs, observable friction, and advisory growth ideas, and checkpoints to disk", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-personas-"));
  try {
    const personas = derivePersonas({ uiMap: { nodes: [{ name: "Shop", routes: [{ platform: "web", path: "/shop" }] }] } });
    const c1 = appendFeedbackCheckpoint(dir, { layer: "bug", severity: "high", authority: "deterministic", evidence: "GET /checkout → 500", persona: "first-time-buyer", title: "Discount code applies to only 1 unit", detail: "Expected -$8.20, saw -$2.60" }, { target: "https://shop.example", personas });
    assert.equal(c1.count, 1);
    appendFeedbackCheckpoint(dir, { layer: "bug", severity: "medium", persona: "first-time-buyer", title: "Unclear refund policy wording" }, { target: "https://shop.example", personas });
    appendFeedbackCheckpoint(dir, { layer: "friction", persona: "first-time-buyer", title: "Account button hidden on mobile viewport" }, { target: "https://shop.example", personas });
    const c3 = appendFeedbackCheckpoint(dir, { layer: "revenue", persona: "first-time-buyer", title: "No shipping threshold shown before checkout", recommendation: "Show free-shipping progress bar in the cart drawer" }, { target: "https://shop.example", personas, savedFlows: [".tapp/flows/checkout.yml"] });

    assert.deepEqual(c3.counts, { bugs: 2, friction: 1, taste: 1, total: 4 });
    const md = fs.readFileSync(c3.reportPath, "utf8");
    assert.match(md, /# Customer Visit & Feedback Report/);
    assert.doesNotMatch(md, /Tapp Persona & Feedback Report/);
    assert.match(md, /## 1\. What's Broken/);
    assert.match(md, /## 2\. Where Customers Get Stuck/);
    assert.match(md, /## 3\. How to Grow Sales or Views \(Advisory\)/);
    assert.match(md, /Discount code applies to only 1 unit/);
    assert.match(md, /No shipping threshold shown before checkout/);
    assert.match(md, /\.tapp\/flows\/checkout\.yml/);

    const report = buildLayeredFeedbackReport({
      target: "https://shop.example",
      items: [
        { layer: "bug", title: "Agent-observed bug without machine evidence" },
        { layer: "bug", authority: "deterministic", evidence: "HTTP 500", title: "Machine-verified bug" },
        { layer: "taste", title: "Weak hero CTA" },
      ],
    });
    assert.equal(report.bugs[0].authority, "model-observed", "unverified agent bug must not be stamped deterministic");
    assert.equal(report.bugs[1].authority, "deterministic", "evidence-backed deterministic bug keeps authority");
    assert.equal(report.taste[0].authority, "advisory");
    assert.match(formatLayeredFeedbackMarkdown(report), /Weak hero CTA/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("YouTube public collector extracts channelId and builds a read-only content graph from Atom RSS", async () => {
  const html = `<html><head><meta property="og:title" content="Acme Studio"><meta property="og:description" content="Woodworking tips"></head><body>{"channelId":"UC1234567890abcdefghij"}</body></html>`;
  assert.equal(extractYoutubeChannelId(html), "UC1234567890abcdefghij");
  const rss = `<?xml version="1.0" encoding="UTF-8"?><feed>
    <entry><yt:videoId>vid1</yt:videoId><title>How to sharpen chisels</title><published>2026-12-01T10:00:00Z</published><link rel="alternate" href="https://www.youtube.com/watch?v=vid1"/><media:description>Get our guide at https://acme.example/guide</media:description></entry>
    <entry><yt:videoId>vid2</yt:videoId><title>30-second jig #shorts</title><published>2026-12-05T10:00:00Z</published><link rel="alternate" href="https://www.youtube.com/shorts/vid2"/><media:description>Shop https://acme.example/shop</media:description></entry>
  </feed>`;
  const parsed = parseYoutubeFeed(rss);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].kind, "video");
  assert.equal(parsed[1].kind, "short");
  assert.deepEqual(parsed[0].outboundLinks, ["https://acme.example/guide"]);

  const checked = await checkSurface(
    { kind: "youtube", handle: "@acmestudio", url: "https://www.youtube.com/@acmestudio", label: "YouTube" },
    {
      siteHost: "acme.example",
      fetchPage: async (u) => u.includes("feeds/videos.xml") ? { status: 200, text: rss } : { status: 200, text: html },
    },
  );
  assert.equal(checked.status, "ok");
  assert.match(checked.note, /2 recent uploads/);
  assert.match(checked.note, /links back to the site/);
  assert.equal(checked.contentGraph.channelId, "UC1234567890abcdefghij");
  assert.equal(checked.contentGraph.recentCount, 2);
  assert.deepEqual(checked.contentGraph.outboundFunnelLinks, ["https://acme.example/guide", "https://acme.example/shop"]);
});

test("runHostedCustomerVisit drives a live page with avatar cursor, blocks live mutations, emits frames, and checkpoints 3-layer findings", async () => {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/pricing") {
      res.end(`<h1>Pricing</h1><p>Pro plan $49/mo</p><button>Place order</button>`);
    } else {
      res.end(`<h1>Welcome</h1><a href="/pricing">Pricing</a>`);
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-hosted-visit-"));
  const frames = [];
  let turn = 0;
  const fetchImpl = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        ok: true, status: 200,
        json: async () => ({
          content: [
            { type: "text", text: "Checking pricing page." },
            { type: "tool_use", id: "t1", name: "tap", input: { target: "Pricing", why: "check rates" } },
          ],
        }),
      };
    }
    if (turn === 2) {
      return {
        ok: true, status: 200,
        json: async () => ({
          content: [
            { type: "tool_use", id: "t2", name: "tap", input: { target: "Place order" } },
            { type: "tool_use", id: "t3", name: "record_finding", input: { layer: "taste", severity: "medium", title: "No trial period shown", detail: "Pricing lists $49/mo with no free preview.", recommendation: "Add a 7-day trial or interactive preview." } },
            { type: "tool_use", id: "t4", name: "finish", input: { summary: "Pricing is clear, but a trial would lift conversions." } },
          ],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "Done" }] }) };
  };
  try {
    const out = await runHostedCustomerVisit({
      url,
      persona: { id: "visitor", name: "Maya", device: "desktop", goal: "Check pricing" },
      apiKey: "sk-ant-test-key",
      maxTurns: 4,
      allowMutations: false,
      runDir,
      onFrame: (f) => frames.push(f),
      fetchImpl,
    });
    assert.equal(out.isError, false);
    assert.equal(out.recordedCount, 1);
    assert.match(out.summary, /trial would lift conversions/);
    assert.ok(frames.length >= 2, "live stage frames streamed during visit");
    const md = fs.readFileSync(path.join(runDir, "feedback-report.md"), "utf8");
    assert.match(md, /No trial period shown/);
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("runHostedCustomerVisit supports typing into search/zip inputs and falls back cleanly on model 404", async () => {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`
      <h1>Find a coach</h1>
      <input placeholder="Zip code" id="zip" />
      <button onclick="document.getElementById('out').textContent = 'Coaches in ' + document.getElementById('zip').value">Search Coaches</button>
      <div id="out"></div>
    `);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-hosted-type-"));
  const modelsTried = [];
  let turn = 0;
  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body);
    modelsTried.push(body.model);
    if (body.model === "claude-nonexistent-model") {
      return { ok: false, status: 404, json: async () => ({ error: { type: "not_found_error", message: "model: claude-nonexistent-model" } }) };
    }
    turn += 1;
    if (turn === 1) {
      return {
        ok: true, status: 200,
        json: async () => ({
          usage: { input_tokens: 100, output_tokens: 40 },
          content: [
            { type: "tool_use", id: "t1", name: "type", input: { target: "Zip code", text: "10001", why: "search near NYC" } },
          ],
        }),
      };
    }
    if (turn === 2) {
      return {
        ok: true, status: 200,
        json: async () => ({
          usage: { input_tokens: 120, output_tokens: 45 },
          content: [
            { type: "tool_use", id: "t2", name: "tap", input: { target: "Search Coaches", why: "run search" } },
          ],
        }),
      };
    }
    const lastToolText = JSON.stringify(body.messages.at(-1));
    assert.match(lastToolText, /Coaches in 10001|Search Coaches/);
    return {
      ok: true, status: 200,
      json: async () => ({
        usage: { input_tokens: 140, output_tokens: 30 },
        content: [
          { type: "tool_use", id: "t3", name: "finish", input: { summary: "Searched zip 10001 and saw coach results." } },
        ],
      }),
    };
  };
  try {
    const out = await runHostedCustomerVisit({
      url,
      persona: { id: "sarah", name: "Sarah", device: "iPhone 13", goal: "Search coaches in 10001" },
      apiKey: "sk-ant-test-key",
      model: "claude-nonexistent-model",
      maxTurns: 4,
      runDir,
      fetchImpl,
    });
    assert.equal(out.isError, false);
    assert.equal(out.turns, 3);
    assert.equal(out._usage.model, "claude-sonnet-4-5", "fell back cleanly after primary model 404");
    assert.equal(modelsTried[0], "claude-nonexistent-model");
    assert.match(out.summary, /10001/);
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("modal gauntlet: detects bottom-of-DOM portal modal behind 60 background buttons, unlabeled SVG/div close icon via tap_xy, and Escape tutorial overlay", async () => {
  const bgButtons = Array.from({ length: 60 }, (_, i) => `<button id="bg-${i}">Background Action ${i}</button>`).join("");
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html><body style="margin:0;padding:16px">
      <h1>Main Storefront</h1>
      <div id="status">blocked</div>
      <div>${bgButtons}</div>
      <button id="real-cta" onclick="document.getElementById('status').textContent='reached-storefront'">Browse Catalog</button>

      <!-- Modal 3: Escape-only tutorial overlay -->
      <div id="tutorial" style="display:none;position:fixed;inset:0;z-index:9997;background:rgba(0,0,0,.6);place-items:center">
        <div style="background:#fff;padding:24px;border-radius:12px"><h2>Quick Tutorial</h2><p>Press Escape to skip</p></div>
      </div>

      <!-- Modal 2: Ad/promo overlay with unlabeled clickable div '×' (no button tag) -->
      <div id="promo" style="display:none;position:fixed;inset:0;z-index:9998;background:rgba(0,0,0,.6);place-items:center">
        <div style="position:relative;background:#fff;padding:36px 28px;border-radius:12px;width:280px">
          <div id="promo-x" style="position:absolute;top:8px;right:10px;width:28px;height:28px;cursor:pointer;display:grid;place-items:center" onclick="document.getElementById('promo').style.display='none';document.getElementById('tutorial').style.display='grid'">×</div>
          <h2>20% Off Newsletter</h2>
        </div>
      </div>

      <!-- Modal 1: React-portal style location modal rendered at very bottom of body -->
      <div id="portal-modal" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.7);display:grid;place-items:center">
        <div style="background:#fff;padding:24px;border-radius:12px;width:300px">
          <h2>Share Your Location</h2>
          <button onclick="document.getElementById('portal-modal').style.display='none';document.getElementById('promo').style.display='grid'">Not now</button>
        </div>
      </div>

      <script>
        window.addEventListener("keydown", (e) => {
          if (e.key === "Escape") document.getElementById("tutorial").style.display = "none";
        });
      </script>
    </body></html>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-modal-gauntlet-"));
  let turn = 0;
  let sawModal1 = false;
  let sawPromoCloseCoords = null;
  let sawStorefrontReached = false;

  const fetchImpl = async (_u, init) => {
    const body = JSON.parse(init.body);
    const latestText = JSON.stringify(body.messages.at(-1));
    turn += 1;
    if (turn === 1) {
      // Modal 1 MUST appear in the compact tree despite sitting behind 60 background buttons!
      assert.match(latestText, /ACTIVE MODAL \/ POPUP BLOCKING PAGE.*Share Your Location/);
      assert.match(latestText, /\[button\] Not now/);
      sawModal1 = true;
      return { ok: true, status: 200, json: async () => ({ content: [{ type: "tool_use", id: "t1", name: "tap", input: { target: "Not now", why: "dismiss location popup" } }] }) };
    }
    if (turn === 2) {
      // Modal 2 has an unlabeled div '×' — verify its coordinates were extracted and tap_xy works!
      assert.match(latestText, /20% Off Newsletter/);
      const m = latestText.match(/× @\((\d+),(\d+)\)/);
      assert.ok(m, `Expected unlabeled × coordinates in snapshot, got: ${latestText}`);
      sawPromoCloseCoords = { x: Number(m[1]), y: Number(m[2]) };
      return { ok: true, status: 200, json: async () => ({ content: [{ type: "tool_use", id: "t2", name: "tap_xy", input: { x: sawPromoCloseCoords.x, y: sawPromoCloseCoords.y, why: "close promo popup" } }] }) };
    }
    if (turn === 3) {
      // Modal 3 is Escape-only tutorial overlay!
      assert.match(latestText, /Quick Tutorial/);
      return { ok: true, status: 200, json: async () => ({ content: [{ type: "tool_use", id: "t3", name: "press_key", input: { key: "Escape", why: "skip tutorial" } }] }) };
    }
    if (turn === 4) {
      // All 3 modals gone — now tap the real storefront CTA!
      assert.doesNotMatch(latestText, /ACTIVE MODAL \/ POPUP BLOCKING PAGE/);
      return { ok: true, status: 200, json: async () => ({ content: [{ type: "tool_use", id: "t4", name: "tap", input: { target: "Browse Catalog", why: "open catalog" } }] }) };
    }
    sawStorefrontReached = /Browse Catalog|Main Storefront/.test(latestText);
    return { ok: true, status: 200, json: async () => ({ content: [{ type: "tool_use", id: "t5", name: "finish", input: { summary: "Cleared all 3 modals and reached catalog." } }] }) };
  };

  try {
    const out = await runHostedCustomerVisit({
      url,
      persona: { id: "gauntlet", name: "Alex", device: "iPhone 13", goal: "Dismiss popups and browse catalog" },
      apiKey: "sk-ant-test-key",
      maxTurns: 6,
      runDir,
      fetchImpl,
    });
    assert.equal(out.isError, false);
    assert.equal(sawModal1, true);
    assert.ok(sawPromoCloseCoords);
    assert.equal(sawStorefrontReached, true);
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("deriveJourneysFromObservation generates tailored journeys grounded in observed pages and surfaces without jargon", async () => {
  const journeys = await deriveJourneysFromObservation({
    url: "https://acmefit.example/",
    brand: {
      name: "ACMEFIT",
      url: "https://acmefit.example/",
      surfaces: [
        { kind: "app-store", label: "App Store", check: { status: "ok", note: "ACMEFIT" } },
      ],
    },
    audit: {
      url: "https://acmefit.example/",
      pages: [
        { url: "https://acmefit.example/", title: "AcmeFit | Personal Training" },
        { url: "https://acmefit.example/pricing", title: "Pricing" },
        { url: "https://acmefit.example/book", title: "Book a Session" },
      ],
      issues: [{ title: "Link “Book Now” → /book-old answers 404" }],
      observations: [],
    },
  });
  assert.equal(journeys.length, 3);
  assert.ok(journeys.some((j) => j.device === "iPhone 13"), "includes mobile customer");
  assert.ok(journeys.some((j) => j.device === "desktop"), "includes desktop customer");
  assert.ok(journeys.some((j) => /ACMEFIT/i.test(j.goal) && /Pricing|Book a Session/i.test(j.goal)), "grounds journeys in observed pages");
  assert.ok(journeys.some((j) => /app/i.test(j.name)), "includes web-to-app journey when an iOS app surface is live");
  assert.ok(journeys.every((j) => !/\bpersona\b/i.test(`${j.name} ${j.why} ${j.goal}`)), "never leaks the word persona");
});

const answers = (text) => ({ ok: true, status: 200, json: async () => ({ content: [{ type: "text", text }] }) });

test("understanding a site reads what the pages say and show, and assumes nothing about what it sells", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-understand-"));
  const frame = path.join(dir, "home.jpg");
  fs.writeFileSync(frame, Buffer.from("/9j/4AAQSkZJRg==", "base64"));
  let sent = null;
  try {
    const audit = {
      pages: [{ url: "https://firm.example/", title: "Harlow & Pike", frame, pageDigest: { headings: ["Accountants"], buttons: ["Client portal"], inputs: [], text: "We look after family businesses. ".repeat(40) + "Call us on Monday." } }],
      issues: [{ type: "broken_link", title: "Client portal answers 404" }],
    };
    const site = await understandSite({ url: "https://firm.example/", audit, apiKey: "k", fetchImpl: async (_u, init) => {
      sent = JSON.parse(init.body);
      return answers(`Here: ${JSON.stringify({ understanding: "An accounting firm people phone.", people: [
        { name: "Denise, longtime client", avatar: "🦷", device: "phone", portrait: "7", why: "She has an invoice to pay.", goal: "You run a dental practice.", hope: "She pays it herself." },
        { name: "No goal" },
      ] })}`);
    } });
    const content = sent.messages[0].content;
    const words = content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    assert.match(words, /Call us on Monday\./, "the whole page text, not its first lines");
    assert.match(words, /Client portal answers 404/);
    assert.ok(content.some((part) => part.type === "image"), "and what it looks like");
    assert.equal(site.understanding, "An accounting firm people phone.");
    assert.equal(site.people.length, 1, "somebody with nothing to do there is left out");
    assert.equal(site.people[0].device, "iPhone 13");
    assert.equal(site.people[0].avatarUrl, "/assets/avatars/elena.jpg", "the picture chosen for her, not one guessed from her words");
    assert.equal(site.people[0].site, site.understanding, "the visit is told what the site is");
    assert.equal(await understandSite({ url: "https://firm.example/", audit, apiKey: "" }), null);
    assert.equal(await understandSite({ url: "https://firm.example/", audit, apiKey: "k", fetchImpl: async () => answers("no idea") }), null, "the caller falls back");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("what won somebody over is not filed as a problem", () => {
  const report = buildLayeredFeedbackReport({ items: [{ layer: "worked", title: "A named partner to call", shot: "moment_1.jpg" }, { layer: "friction", title: "Seven required fields" }] });
  assert.deepEqual([report.counts.total, report.worked[0].title, report.worked[0].shot], [1, "A named partner to call", "moment_1.jpg"]);
});

test("both visitor planners can use public navigation without claiming a browser visit", async () => {
  const audit = { pages: [], publicPreview: { title: "Example Academy", text: "Boarding and day school", links: [
    { label: "Admissions" }, { label: "Tuition and Financial Aid" }, { label: "Visiting Campus" },
  ] } };
  const people = await deriveJourneysFromObservation({ audit });
  assert.equal(people.length, 3);
  for (const [i, link] of audit.publicPreview.links.entries()) assert.ok(people[i].goal.includes(link.label));
  let sent;
  await understandSite({ url: "https://school.example/", audit, apiKey: "k", fetchImpl: async (_, request) => {
    sent = JSON.parse(request.body).messages[0].content;
    return answers(JSON.stringify({ understanding: "A school", people: [{ name: "Parent", goal: "See campus" }] }));
  } });
  assert.ok(sent.every((part) => part.type === "text"));
  assert.match(sent[0].text, /Only static public HTML/);
  assert.match(sent[0].text, /Tuition and Financial Aid/);
  assert.match(sent[0].text, /Boarding and day school/);
});

test("a hosted visitor stops at a persistent browser check before any model turn", { skip: process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1" }, async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(403, { "cf-mitigated": "challenge", "content-type": "text/html" });
    res.end("<title>Please wait</title><body>Verification</body>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let calls = 0;
  try {
    await assert.rejects(runHostedCustomerVisit({
      url: `http://127.0.0.1:${server.address().port}/`, apiKey: "k",
      fetchImpl: async () => { calls++; throw new Error("unexpected model request"); },
    }), /Cloudflare.*verification.*403/);
    assert.equal(calls, 0);
  } finally {
    server.close();
  }
});
