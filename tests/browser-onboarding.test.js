import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AccountStore } from "../mcp-server/src/account-store.js";
import { startBrowserProduct } from "../mcp-server/src/browser-product.js";
import { operationIsPending, productJourneyFlags } from "../browser/view-model.js";

let chromium;
try { ({ chromium } = await import("playwright")); } catch {}
const skipRealBrowser = process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1";

function webRepository(prefix, name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(root, "index.html"), `<!doctype html><h1>${name}</h1>`);
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name }));
  return root;
}

function multiTargetRepository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-visible-multi-target-"));
  fs.writeFileSync(path.join(root, "settings.gradle"), "include ':consumer', ':merchant'\n");
  fs.writeFileSync(path.join(root, "gradlew"), "#!/bin/sh\n");
  for (const [module, applicationId] of [["consumer", "com.acme.consumer"], ["merchant", "com.acme.merchant"]]) {
    fs.mkdirSync(path.join(root, module), { recursive:true });
    fs.writeFileSync(path.join(root, module, "build.gradle"), `plugins { id 'com.android.application' }\nandroid { defaultConfig { applicationId '${applicationId}' } }\n`);
  }
  return root;
}

test("committed contracts do not mark current-revision keyless validation complete", () => {
  const flags = productJourneyFlags({
    status:{ explored:true, reviewComplete:false, validated:false, promoted:true },
    hasTarget:true,
    hasEvidence:false,
  });
  assert.deepEqual(flags, [true, true, true, false, false, false]);
});

test("hosted operations remain pending while queued or leased to a runner", () => {
  assert.equal(operationIsPending("queued"), true);
  assert.equal(operationIsPending("claimed"), true);
  assert.equal(operationIsPending("running"), true);
  assert.equal(operationIsPending("completed"), false);
  assert.equal(operationIsPending("failed"), false);
});

// A fixture website with one defect, for the read-only audit path.
async function fixtureSite() {
  const http = await import("node:http");
  const server = http.createServer((request, response) => {
    if (request.url === "/missing.css") { response.writeHead(404); response.end("nope"); return; }
    response.writeHead(200, { "content-type":"text/html" });
    response.end('<!doctype html><title>Acme</title><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/missing.css"><body><h1>Acme</h1><p>Lorem ipsum dolor sit amet.</p><a href="/">Home</a></body>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url:`http://127.0.0.1:${server.address().port}/` };
}

test("without a repository the Studio explains how to open one, goes inside a website from the prompt, and still audits read-only on request", { skip:skipRealBrowser || !chromium, timeout:150_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-visible-audit-home-"));
  const priorHome = process.env.TAPP_HOME;
  process.env.TAPP_HOME = home;
  const site = await fixtureSite();
  const product = await startBrowserProduct({ launch:false });
  let browser;
  try {
    browser = await chromium.launch({ headless:true });
    const page = await browser.newPage();
    await page.goto(product.launchUrl, { waitUntil:"networkidle" });
    const onboarding = await page.locator("#source-onboarding").innerText();
    assert.match(onboarding, /Point tapp at your app\./);
    assert.doesNotMatch(onboarding, /Upload a project folder|Connect to GitHub/);
    assert.equal(await page.locator(".hero-device").count(), 1, "the empty state shows what tapp does");
    assert.equal(await page.locator(".platform-logos li").count(), 4, "the four platforms tapp drives are shown");

    // On your own machine a URL from the prompt is a real exploration — it can stop at a sign-in
    // and ask (ADR-0009). This fixture has no sign-in, so it simply goes through.
    await page.locator("#prompt-input").fill(site.url);
    await page.locator("#prompt-start").click();
    await page.locator("#operation-drawer").waitFor({ state:"visible", timeout:5000 });
    await page.locator("#operation-drawer").waitFor({ state:"hidden", timeout:120_000 });
    const chat = await page.locator("#chat-transcript").innerText();
    assert.match(chat, /Opened \//, "the chat narrates the exploration from the first page");
    assert.doesNotMatch(chat, /tapp found a sign-in/, "no sign-in on this fixture, so nothing to ask");
    assert.equal(await page.locator("#device-frame.web").count(), 1, "the stage takes the browser's aspect ratio for a website");

    // The Runs view stays clean: only the "Tell me, don't make me look" scheduler/alerts card
    // above the runs list and selected run report.
    await page.locator('.primary-nav [data-view="runs"]').click();
    assert.equal(await page.locator("#journeys-panel").count(), 0);
    assert.equal(await page.locator("#runs-audit-form").count(), 0);
    await page.locator("#schedule-target").waitFor({ state:"visible", timeout:5000 });
    await page.locator("#schedule-target").fill(site.url);
    await page.locator("#schedule-add").click();
    await page.locator("#schedules-list .schedule-row").first().waitFor({ state:"visible", timeout:5000 });
    assert.match(await page.locator("#schedules-list").innerText(), /127\.0\.0\.1/);

    await page.locator("#runs-list .run-row").first().waitFor({ state:"visible" });
    const rows = await page.locator("#runs-list").innerText();
    assert.match(rows, /Explore · /, "the exploration is listed");
    await page.locator("#runs-list .run-row").first().click();
    const detail = await page.locator("#run-detail").innerText();
    assert.match(detail, /Visual report/);
  } finally {
    await browser?.close();
    await product.close();
    site.server.close();
    if (priorHome === undefined) delete process.env.TAPP_HOME; else process.env.TAPP_HOME = priorHome;
  }
});

test("a hosted Studio is the front door: a website here, everything else on your own machine, with the command", { skip:skipRealBrowser || !chromium, timeout:60_000 }, async () => {
  // ADR-0011. The hosted first page used to offer four examples and refuse three of them when
  // tried — honest, but a stranger learned what the page could not do by doing it. Now the box
  // takes a website, and a card under it names the rest with the command, before anyone types.
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-front-door-"));
  const product = await startBrowserProduct({ port:0, publicOrigin:"https://app.runtapp.com", publicAccess:true, workspaceRoot });
  let browser;
  try {
    browser = await chromium.launch({ headless:true });
    const page = await browser.newPage();
    await page.goto(`${product.origin}/`, { waitUntil:"networkidle" });
    await page.locator("#prompt-input").waitFor({ state:"visible", timeout:10_000 });
    // The front page is the prompt and nothing else (owner, 2026-12-08): no command, no cards, and
    // it never scrolls.
    const front = await page.locator("#source-onboarding").innerText();
    assert.doesNotMatch(front, /npx|terminal|coming soon/i, "nothing to copy into a terminal on the front page");
    assert.equal(await page.evaluate(() => document.scrollingElement.scrollHeight <= innerHeight), true, "the front page fits one screen");
    // Unified runtapp.com front door: "Point tapp at your app.", Docs/GitHub/npm, platform logo
    // strip (Web, iOS, Android, macOS), and MIT footer — all fitting one screen.
    assert.match(front, /Point tapp at your app\./);
    assert.match(front, /Docs[\s\S]*GitHub[\s\S]*npm/);
    assert.match(front, /MIT licensed\./);
    const platforms = await page.locator(".platform-logos li").allInnerTexts();
    assert.deepEqual(platforms.map((s) => s.trim()), ["Web", "iOS", "Android", "macOS"], "Windows desktop is not a target (owner decision, 2026-11-25)");
    const desktop = page.viewportSize();
    for (const width of [320, 390, 440]) {
      await page.setViewportSize({ width, height:844 });
      const labels = await page.locator(".platform-logos span").evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
      assert.equal(new Set(labels.map(label => label.top)).size, 1, `platforms share one row at ${width}px`);
      assert.ok(labels.every((label, i) => label.width > 0 && label.right <= width &&
        (i === 0 ? label.left >= 0 : label.left > labels[i - 1].right)), `platform names fit at ${width}px`);
    }
    await page.setViewportSize(desktop);
    assert.equal(await page.locator("#prompt-input").getAttribute("placeholder"), "Business name, website, or what to test…");
    await page.route("**/api/operations/open", route => route.fulfill({ json: {
      kind: "business", message: "Choose the one you want to explore:", matches: [
        {
          name: "Sample",
          publisher: "Sample Co.",
          listing: "https://apps.apple.com/us/app/id12",
          website: "https://sample.example/",
          host: "sample.example",
          surfaces: [
            { kind: "website", label: "Website", url: "https://sample.example/" },
            { kind: "app-store", label: "iOS App", url: "https://apps.apple.com/us/app/id12", appId: "12" },
          ],
        },
      ],
    } }));
    await page.locator("#prompt-input").fill("Sample");
    await page.locator("#prompt-start").click();
    // Each search result is one clean clickable business entry (no separate Map + Audit button soup).
    const matchBtn = page.locator("#business-results button[data-select-business='0']");
    await matchBtn.waitFor();
    assert.match(await matchBtn.innerText(), /Sample/);
    assert.match(await matchBtn.innerText(), /Web/);
    assert.match(await matchBtn.innerText(), /iOS App/);
    assert.equal(await page.getByRole("button", { name: "Audit it" }).count(), 0);
    await page.locator("#prompt-input").fill("different.example");
    assert.equal(await page.locator("#business-results").isHidden(), true);
    // Sign in and Create account buttons open the standard email + password modal; Escape closes it.
    await page.locator("#account-slot [data-signin]").click();
    await page.locator("#signin-card").waitFor({ state:"visible", timeout:5000 });
    assert.match(await page.locator("#signin-card").innerText(), /Sign in to tapp/);
    await page.locator("#signin-card .signin-tab[data-auth-mode='register']").click();
    assert.match(await page.locator("#signin-card").innerText(), /Create your tapp account/);
    await page.keyboard.press("Escape");
    await page.locator("#signin-card").waitFor({ state:"hidden", timeout:5000 });
  } finally {
    await browser?.close();
    await product.close();
  }
});

test("Test something else keeps the account through a transient anonymous response", { skip:skipRealBrowser || !chromium, timeout:60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-session-home-"));
  const previousHome = process.env.TAPP_HOME;
  process.env.TAPP_HOME = home;
  const accounts = new AccountStore();
  const { session, account } = accounts.signIn("reader@example.test");
  const product = await startBrowserProduct({ publicOrigin:"https://runtapp.com", publicAccess:true, workspaceRoot: home });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.context().addCookies([{ name:"tapp_account", value:session, url:product.origin, httpOnly:true, sameSite:"Lax" }]);
    const job = { id: "b".repeat(20), status: "completed", progress: [], result: { pagesAudited: 1, suggestedCustomers: [] } };
    await page.route("**/api/operations/audit", (route) => route.fulfill({ status: 202, json: { job: { ...job, status: "running" } } }));
    await page.route("**/api/jobs/**", (route) => route.fulfill({ json: job }));
    await page.goto(product.origin, { waitUntil:"networkidle" });

    const prompt = page.locator("#prompt-input");
    const promptAccount = page.locator("#account-slot .account-email");
    const returnToPrompt = page.locator("#change-source");
    const openTest = async () => {
      await prompt.fill("https://shop.test");
      await page.locator("#prompt-start").click();
      await page.locator("#app-summary").filter({ hasText: "Explored 1 page" }).waitFor();
    };
    await promptAccount.filter({ hasText: account.email }).waitFor();
    await openTest();

    let reportedAnonymous = false;
    await page.route("**/api/session", async (route) => {
      if (reportedAnonymous) return route.continue();
      reportedAnonymous = true;
      const response = await route.fetch();
      const { email, ...data } = await response.json();
      await route.fulfill({ response, json: { ...data, access: "anonymous" } });
    });
    const freshSession = page.waitForResponse(async (response) =>
      response.url().endsWith("/api/session") && (await response.json()).access === "account");
    await returnToPrompt.click();
    await freshSession;
    await promptAccount.filter({ hasText: account.email }).waitFor();
    assert.equal(reportedAnonymous, true);
    await page.reload({ waitUntil:"networkidle" });
    await promptAccount.filter({ hasText: account.email }).waitFor();

    reportedAnonymous = false;
    await page.goto(`${product.origin}/?signin=done`, { waitUntil:"networkidle" });
    await promptAccount.filter({ hasText: account.email }).waitFor();
    assert.equal(reportedAnonymous, true, "sign-in returns also recover if the first session response is anonymous");
    await page.locator("#toast").filter({ hasText: `Signed in as ${account.email}` }).waitFor();

    await openTest();
    accounts.signOut(session);
    await returnToPrompt.click();
    await page.locator("#toast").filter({ hasText: "Your Tapp session ended" }).waitFor();
    await prompt.fill("https://another.test");
    await page.locator("#prompt-start").click();
    await page.locator("#signin-title").filter({ hasText: "Sign in again to explore" }).waitFor();
  } finally {
    await browser.close();
    await product.close();
    if (previousHome === undefined) delete process.env.TAPP_HOME; else process.env.TAPP_HOME = previousHome;
    fs.rmSync(home, { recursive:true, force:true });
  }
});

test("opened from the runtime's link, the hosted page drives this machine: the setup card, the operator's Studio, and a Disconnect (ADR-0011 §4)", { skip:skipRealBrowser || !chromium, timeout:90_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-connected-home-"));
  const priorHome = process.env.TAPP_HOME;
  process.env.TAPP_HOME = home;
  const hosted = await startBrowserProduct({ port:0, publicOrigin:"https://app.runtapp.com", publicAccess:true, workspaceRoot: fs.mkdtempSync(path.join(os.tmpdir(), "tapp-connected-ws-")) });
  // The runtime is told which page may drive it: here, the hosted page's real loopback origin.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-connected-proj-"));
  fs.writeFileSync(path.join(root, "index.html"), "<h1>mine</h1>");
  const runtime = await startBrowserProduct({ projectDir: root, port:0, launch:false, connectOrigin: hosted.origin, doctor: async () => ({ version: "0.35.8", node: { ok:true, version: process.versions.node }, platforms: { web: { available:true } } }) });
  let browser;
  try {
    browser = await chromium.launch({ headless:true });
    const page = await browser.newPage();
    const token = new URL(runtime.launchUrl).searchParams.get("token");
    await page.goto(`${hosted.origin}/#connect=${encodeURIComponent(runtime.origin)}&token=${encodeURIComponent(token)}`, { waitUntil:"networkidle" });
    assert.equal(page.url().includes("token="), false, "the secret is taken off the address bar");
    // The runtime was started on a project, so the operator's Studio opens straight away.
    await page.locator("#product-shell").waitFor({ state:"visible", timeout:15_000 });
    assert.equal((await page.locator("#mode-pill").innerText()).trim(), "Connected · your machine");
    assert.equal(await page.locator("#account-slot [data-disconnect-machine], #account-slot-side [data-disconnect-machine]").count() > 0, true);
    // The project the runtime was started on is what the page shows: the operator's Studio.
    const sidebar = await page.locator("#sidebar-project-name").innerText().catch(() => "");
    assert.match(sidebar, /tapp-connected-proj-/);
    // Disconnecting forgets the machine in this browser and leaves the visitor's page.
    await page.locator("#account-slot-side [data-disconnect-machine]").click();
    await page.locator("#prompt-input").waitFor({ state:"visible", timeout:10_000 });
    assert.equal(await page.locator("#onboarding-mode-pill").isVisible(), false, "a visitor is not told where tapp runs");
  } finally {
    await browser?.close();
    await runtime.close();
    await hosted.close();
    if (priorHome === undefined) delete process.env.TAPP_HOME; else process.env.TAPP_HOME = priorHome;
  }
});

test("multiple detected applications require an explicit polished target choice", { skip:skipRealBrowser || !chromium, timeout:30_000 }, async () => {
  const product = await startBrowserProduct({ projectDir:multiTargetRepository(), launch:false });
  let browser;
  try {
    browser = await chromium.launch({ headless:true });
    const page = await browser.newPage();
    await page.goto(product.launchUrl, { waitUntil:"networkidle" });
    await page.locator("#targets .target-card").first().waitFor({ state:"visible", timeout:20_000 });
    await page.waitForFunction(() => document.querySelector("#operation-drawer")?.classList.contains("hidden"));
    assert.equal(await page.locator("#targets .target-card").count(), 2);
    assert.match(await page.locator("#target-choice-callout").innerText(), /Nothing will build until you select a target/);
    assert.match(await page.locator("#target-status").innerText(), /Selection required/);
    assert.equal(await page.locator("#explore").isDisabled(), true);
    assert.equal(await page.locator("#run-gate").isDisabled(), true);
    await page.screenshot({ path:path.join(os.tmpdir(), "tapp-multi-target-proof.png"), fullPage:true });

    const selected = page.locator("#targets .target-card").first();
    await selected.click();
    assert.equal(await selected.getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#target-choice-callout").isHidden(), true);
    assert.equal(await page.locator("#explore").isEnabled(), true);
    assert.match(await page.locator("#explore").innerText(), /Build & explore/);
    assert.equal(await page.locator("#operation-drawer").isHidden(), true, "selecting a target does not silently start a build");
  } finally {
    await browser?.close();
    await product.close();
  }
});

// The page that shows a site being read is polled about twice a second. It used to be rebuilt on
// every poll, which restarted every animation on it and read as flashing.
test("reading a site: three parts, updated in place, with a column that drags and folds", { skip: !chromium || skipRealBrowser, timeout: 90_000 }, async () => {
  const product = await startBrowserProduct({ launch:false });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const start = { phase: "recon-start", text: "Taking a first look", node: { host: "shop.test", total: 3 } };
  const opened = (n, path) => ({ phase: "recon-node", text: `Studying ${path}`, current: n, total: 3, node: { id: `n${n}`, path, title: `Title ${n}`, shot: "", controls: 10 + n } });
  const said = (n, path, thought) => ({ phase: "recon-thought", text: thought, node: { id: `n${n}`, path, thought } });
  const job = { id: "a".repeat(20), status: "running", createdAt: new Date().toISOString(), progress: [start] };
  const chat = page.locator("#chat-transcript");
  const note = (text) => chat.locator(".chat-line.agent").filter({ hasText: text });
  const column = async () => Math.round((await page.locator("#chat-float").boundingBox()).width);
  try {
    await page.route("**/api/operations/audit", (route) => route.fulfill({ status: 202, json: { job } }));
    await page.route("**/api/jobs/**", (route) => route.fulfill({ json: job }));
    await page.goto(product.launchUrl, { waitUntil: "networkidle" });
    await page.locator("#prompt-input").fill("https://shop.test");
    await page.locator("#prompt-start").click();
    await chat.locator(".chat-activity").filter({ hasText: "Taking a first look" }).waitFor();
    assert.match(await page.locator("#operation-drawer").innerText(), /Reading website/, "the panel's header says what is running, as it does in a customer test");
    await page.evaluate(() => {
      window.removed = 0;
      const watch = new MutationObserver((list) => { for (const entry of list) window.removed += [...entry.removedNodes].filter((node) => node.nodeType === 1).length; });
      for (const id of ["recon-stage"]) watch.observe(document.getElementById(id), { childList: true, subtree: true });
    });

    // While a page is still being read the screen says what is being done to it, and where.
    const look = (node, text = "") => ({ phase: "recon-look", text, node: { id: "n1", page: 1, path: "/", ...node } });
    const now = page.locator("[data-read-now]");
    const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const boxes = [{ x: .1, y: .1, w: .2, h: .05 }, { x: .5, y: .4, w: .2, h: .05 }];
    job.progress = [start, { phase: "recon-look", text: "Starting a browser", node: { step: "start" } }];
    await now.filter({ hasText: "Starting a browser" }).waitFor();
    job.progress = [...job.progress, look({ step: "open" }, "Opening the home page"), look({ step: "see", shot: pixel, boxes, ratio: 1.4 })];
    await page.locator(".read-shot img.on").waitFor();
    await page.locator(".read-eyes.on").waitFor();
    const [frame, eyes] = await Promise.all([page.locator(".read-shot").boundingBox(), page.locator(".read-eyes").boundingBox()]);
    assert.ok(Math.abs(eyes.height - frame.width) < 1, "a square screenshot is cropped, and the overlay follows its image coordinates");
    assert.ok(eyes.height > frame.height);
    await page.waitForFunction(() => document.querySelector(".read-eyes i").style.left === "50%");
    job.progress = [...job.progress, look({ step: "controls", count: 11 }, "Looking at 11 links and buttons"), look({ step: "links", done: 4, total: 9, boxes: [boxes[1]] })];
    await now.filter({ hasText: "Home · checking links · 4 of 9" }).waitFor();
    assert.match(await page.locator(".read-eyes i").getAttribute("style"), /left: 50%/);
    const clock = await page.locator("[data-read-time]").innerText();
    await page.waitForFunction((before) => document.querySelector("[data-read-time]").textContent !== before, clock);
    assert.match(await page.locator(".read-eyes i").getAttribute("style"), /left: 50%/, "a link check stays on its reported link");
    job.progress = [...job.progress, look({ step: "links", done: 5, total: 9, boxes: [] })];
    await now.filter({ hasText: "Checking links · 5 of 9" }).waitFor();
    assert.equal(await page.locator(".read-eyes.on").count(), 0, "a link outside the screenshot has no outline");

    job.progress = [...job.progress, opened(1, "/")];
    await now.filter({ hasText: "Home · writing down what it makes of it" }).waitFor();
    job.progress = [...job.progress, said(1, "/", "I can see *what* it sells, but not the price."), opened(2, "/how-it-works.html"), said(2, "/how-it-works.html", "Three steps. Clear.")];
    await note("I can see what it sells, but not the price.").waitFor();
    await note("Three steps. Clear.").waitFor();
    await page.locator("[data-read-name]").filter({ hasText: "How it works" }).waitFor(); // the view follows along
    // Every group of steps opens while tapp is still working, and stays open as more arrive.
    const steps = chat.locator("details.chat-activity").first();
    await steps.locator("summary").click();
    assert.deepEqual((await steps.locator(".chat-activity-item").allInnerTexts()).map((text) => text.trim()), ["Taking a first look", "Starting a browser", "Opening the home page", "Looking at 11 links and buttons", "Studying /"]);
    await steps.evaluate((node) => { window.openedSteps = node; });
    await page.waitForTimeout(800);
    await steps.evaluate((node) => { window.openedSteps = node; });
    job.progress = [...job.progress, { phase: "explore", text: "Checking the links" }];
    await chat.locator("summary").filter({ hasText: "Checking the links" }).waitFor();
    await page.waitForTimeout(1500);
    assert.equal(await steps.getAttribute("open"), "", "it stays open as steps arrive");
    assert.equal(await steps.evaluate((node) => node === window.openedSteps), true, "a poll leaves a block that did not change alone");
    assert.equal(await page.evaluate(() => window.removed), 0, "several polls later, nothing on the page being read has been torn down");

    if (process.env.TAPP_SHOT_DIR) await page.screenshot({ path: path.join(process.env.TAPP_SHOT_DIR, "reading.png") });
    // The sidebar starts as icons that still say what they are.
    assert.ok((await page.locator(".sidebar").boundingBox()).width < 80);
    assert.equal(await page.getByRole("button", { name: "Findings" }).count(), 1);
    await page.locator("#rail-toggle").click();
    assert.ok((await page.locator(".sidebar").boundingBox()).width > 180);
    await page.locator("#rail-toggle").click();

    const drag = async (x) => {
      const edge = await page.locator("#read-resize").boundingBox();
      await page.mouse.move(edge.x + 4, 450); await page.mouse.down(); await page.mouse.move(x, 450, { steps: 5 }); await page.mouse.up();
    };
    await drag(700); assert.equal(await column(), 700, "wide, to read what tapp is saying");
    await drag(1120); assert.equal(await column(), 280, "narrow, to see the page");
    await page.locator("#read-resize").focus(); await page.keyboard.press("ArrowLeft");
    assert.equal(await column(), 304, "and from the keyboard");

    await page.locator("#read-fold").click();
    const card = await page.locator("#chat-float").boundingBox();
    assert.ok(card.height < 110 && card.x + card.width > 1350 && card.y > 750, "folded, it is the small card in the corner");
    assert.match(await page.locator("#chat-float").innerText(), /Reading website/);
    if (process.env.TAPP_SHOT_DIR) await page.screenshot({ path: path.join(process.env.TAPP_SHOT_DIR, "folded.png") });
    await page.locator("#chat-toggle").click();
    assert.equal(await column(), 304, "and it opens at the width it had");

    // Another view is its own page: the sidebar and the chat are as they always were there.
    await page.locator('.primary-nav [data-view="runs"]').click();
    assert.ok((await page.locator(".sidebar").boundingBox()).width > 180);
    await page.locator('.primary-nav [data-view="overview"]').click();
    assert.equal(await column(), 304);

    // Choosing a customer keeps the same three parts: the docked chat and the folded sidebar.
    const customer = (n) => ({ id: `c${n}`, name: `Customer ${n}`, device: "desktop", goal: "Buy a mug.", why: "" });
    job.progress = [...job.progress, { phase: "recon-design", text: "Designing realistic customer journeys…" }];
    await now.filter({ hasText: "Choosing who should try it" }).waitFor();
    Object.assign(job, { status: "completed", result: { purpose: "explore", pagesAudited: 2, issueCount: 0, suggestedCustomers: [customer(1), customer(2), customer(3)], firstImpressions: [] } });
    await page.locator(".picker-card").first().waitFor();
    assert.equal(await column(), 304, "the chat stays docked at the width it had");
    assert.ok((await page.locator(".sidebar").boundingBox()).width < 80, "the sidebar stays folded");
    await note("Three steps. Clear.").waitFor();
    assert.equal(await steps.getAttribute("open"), "", "and what was opened is still open");
    if (process.env.TAPP_SHOT_DIR) await page.screenshot({ path: path.join(process.env.TAPP_SHOT_DIR, "picker.png") });
  } finally { await browser.close(); await product.close(); }
});
