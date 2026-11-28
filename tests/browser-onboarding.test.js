import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
    response.end('<!doctype html><title>Acme</title><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/missing.css"><body><h1>Acme</h1><a href="/">Home</a></body>');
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
    assert.match(onboarding, /What should tapp test\?/);
    assert.match(onboarding, /folder on this Mac/, "a repository is opened from the machine, not uploaded");
    assert.doesNotMatch(onboarding, /Upload a project folder|Connect to GitHub/);
    assert.match(onboarding, /audit a website read-only/);
    assert.equal(await page.locator(".hero-device").count(), 1, "the empty state shows what tapp does");
    // This IS the person's machine: nothing to install, every example is something to type here.
    assert.equal(await page.locator("#selfhost-card").isVisible(), false, "a local Studio does not tell you to run it locally");
    assert.equal(await page.locator(".prompt-suggestions li:visible").count(), 4, "every example is offered on a local Studio");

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

    // The read-only audit is still one click away, on the Runs view, and still reads only.
    await page.locator('.primary-nav [data-view="runs"]').click();
    await page.locator("#audit-url").fill(site.url);
    await page.locator("#audit-start").click();
    await page.locator("#operation-drawer").waitFor({ state:"visible", timeout:5000 });
    await page.locator("#operation-drawer").waitFor({ state:"hidden", timeout:60_000 });
    const auditChat = await page.locator("#chat-transcript").innerText();
    assert.match(auditChat, /read-only — nothing will be clicked/, "the audit says what it is about to do");
    // Two numbers, never merged: what is broken, and what a person would notice and not like.
    assert.match(auditChat, /1 issue/i, "the chat ends with a summary pill");
    assert.match(auditChat, /Worth a look|would notice/i, "and says the polish pass ran too");
    assert.match(auditChat, /For assistants/, "and what an assistant acting for a customer would meet, as a third thing");
    assert.match(auditChat, /report\.html/, "the report is attached to the transcript");
    await page.locator('.primary-nav [data-view="runs"]').click();
    await page.locator("#runs-list .run-row").first().waitFor({ state:"visible" });
    const rows = await page.locator("#runs-list").innerText();
    assert.match(rows, /Audit · 127\.0\.0\.1/, "the audit is listed");
    assert.match(rows, /Explore · /, "and so is the exploration");
    const auditRow = page.locator("#runs-list .run-row", { hasText: "Audit ·" }).first();
    await auditRow.click();
    const detail = await page.locator("#run-detail").innerText();
    assert.match(detail, /READ-ONLY AUDIT/);
    assert.match(detail, /404 asset: \/missing\.css/);
    assert.match(detail, /nothing was clicked/i);
    assert.match(detail, /Visual report/);
    const captures = fs.readdirSync(path.join(home, "captures")).filter((name) => name.startsWith("web-audit-"));
    assert.equal(captures.length, 1, "the audit wrote one capture in the explore layout");
    assert.equal(fs.existsSync(path.join(home, "captures", captures[0], "report.html")), true);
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
    await page.locator("#selfhost-card").waitFor({ state:"visible", timeout:10_000 });
    const card = await page.locator("#selfhost-card").innerText();
    assert.match(card, /runs on your own machine/);
    assert.match(card, /staging and localhost/, "the private targets the cloud can never reach are named");
    assert.equal((await page.locator("#selfhost-command").innerText()).trim(), "npx -y @aarwitz/tapp@latest app --connect", "the command connects this page to the machine");
    assert.match(card, /No account needed/, "self-host never needs an account");
    // Only the example this deployment can start is offered as something to type here.
    const offered = await page.locator(".prompt-suggestions li:visible [data-kind]").evaluateAll((nodes) => nodes.map((node) => node.dataset.kind));
    assert.deepEqual(offered, ["url"]);
    assert.equal(await page.locator("#prompt-input").getAttribute("placeholder"), "A business name or website URL…");
    await page.route("**/api/operations/open", route => route.fulfill({ json: {
      kind: "business", message: "Which business did you mean?", matches: [
        { name: "Sample", publisher: "Sample Co.", listing: "https://apps.apple.com/us/app/id12", website: "https://sample.example/" },
      ],
    } }));
    await page.locator("#prompt-input").fill("Sample");
    await page.locator("#prompt-start").click();
    // A match offers the brand map first (ADR-0013), and the read-only audit beside it.
    await page.getByRole("button", { name: "Map sample.example" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Audit it" }).count(), 1);
    await page.locator("#prompt-input").fill("different.example");
    assert.equal(await page.locator("#business-results").isHidden(), true);
    // What tapp drives is still all on the first screen (ADR-0010): chips for every platform.
    const chips = await page.locator("#platform-strip .platform-chip").allInnerTexts();
    assert.deepEqual(chips.map((text) => text.trim()), ["Web", "iOS", "Android", "macOS app"]);
    // The cloud is coming soon, not sold: an address to tell, and a way in for an account that
    // already exists — opened only when asked for.
    const cloud = await page.locator("#cloud-card").innerText();
    assert.match(cloud, /coming soon/i);
    assert.equal(await page.locator("#account-slot [data-signin]").count(), 0, "no Sign in button up front for a visitor");
    await page.locator("#cloud-card [data-signin]").click();
    await page.locator("#signin-card").waitFor({ state:"visible", timeout:5000 });
  } finally {
    await browser?.close();
    await product.close();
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
    assert.equal(await page.locator("#cloud-card").isVisible(), false);
    assert.equal(await page.locator("#account-slot [data-disconnect-machine], #account-slot-side [data-disconnect-machine]").count() > 0, true);
    // The project the runtime was started on is what the page shows: the operator's Studio.
    const sidebar = await page.locator("#sidebar-project-name").innerText().catch(() => "");
    assert.match(sidebar, /tapp-connected-proj-/);
    // Disconnecting forgets the machine in this browser and leaves the visitor's page.
    await page.locator("#account-slot-side [data-disconnect-machine]").click();
    await page.locator("#selfhost-card").waitFor({ state:"visible", timeout:10_000 });
    assert.equal((await page.locator("#onboarding-mode-pill").innerText()).trim(), "Cloud");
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
