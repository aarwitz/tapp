// The owner's side of a test, in the page they use: say yes, see it proved, see it break with the
// picture from when it worked, switch it off. No model anywhere in it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startBrowserProduct } from "../mcp-server/src/browser-product.js";
import { writeCaptureProvenance } from "../mcp-server/src/capture-provenance.js";

let chromium;
try { ({ chromium } = await import("playwright")); } catch {}
const skip = !chromium || process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1";

test("a suggested test is proved, switched on, shown broken beside working, and switched off", { skip, timeout: 120_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-tests-view-"));
  const before = process.env.TAPP_HOME;
  process.env.TAPP_HOME = home;
  let label = "Visit payment portal";
  let sent = 0;
  const site = http.createServer((req, res) => {
    if (req.method === "POST") sent += 1;
    res.setHeader("content-type", "text/html");
    res.end(`<h1>Pay your bill</h1><button onclick="document.body.append('Enter your invoice')">${label}</button><form method="post"><input type="email" name="e"><button>Send us a note</button></form>`);
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${site.address().port}/`;
  const flow = (name, steps) => ({ name, platform: "web", url, timeoutMs: 1200, steps });
  const capture = path.join(home, "captures", "web-visit-abc-12345678");
  fs.mkdirSync(capture, { recursive: true });
  const suggestions = [
    { name: "Clients can pay", why: "They would phone the office instead.", tried: true, flow: flow("Clients can pay", [{ tap: "Visit payment portal" }, { assert_exists: "Enter your invoice" }]) },
    { name: "Notes arrive", why: "A lost note is a lost client.", needs: "Your OK to send one note a week", needsKind: "permission_to_send", flow: flow("Notes arrive", [{ type: { target: "e", text: "a@b.test" } }, { tap: "Send us a note" }, { assert_exists: "Pay your bill" }]) },
    { name: "Refunds work", why: "w", tried: true, flow: flow("Refunds work", [{ assert_exists: "Refund me" }]) },
  ];
  const { stepInWords } = await import("../mcp-server/src/site-tests.js");
  writeCaptureProvenance(capture, { kind: "explore", platform: "web", target: url, extra: { origin: "studio-prompt" } });
  fs.writeFileSync(path.join(capture, "suggested-tests.json"), JSON.stringify(suggestions));
  const { testSlug } = await import("../mcp-server/src/site-tests.js");
  fs.writeFileSync(path.join(capture, "report.json"), JSON.stringify({
    kind: "tapp-customer-visit", platform: "web", target: url, headline: "Denise on firm.example", summary: "I paid in two taps.", findings: [],
    visit: { who: "Denise, longtime client", notes: [{ title: "No login to pay", good: true }, { title: "Which upload tool is mine?" }] },
    suggestedTests: suggestions.map(({ flow: f, ...item }, index) => ({ ...item, index, slug: testSlug(f), steps: f.steps.map(stepInWords) })),
  }));
  const product = await startBrowserProduct({ launch: false });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(product.launchUrl, { waitUntil: "networkidle" });
    await page.locator("[data-open-owned]").click(); // the way back in from the front page
    const detail = page.locator("#run-detail");
    await detail.locator(".said").filter({ hasText: "I paid in two taps." }).waitFor();
    assert.match(await detail.innerText(), /What put them off\s+Which upload tool is mine\?/);
    assert.match(await detail.innerText(), /What won them over\s+No login to pay/);
    assert.equal(await page.locator("#tests-list .test-row").count(), 0, "a visit saves nothing by itself");

    const card = (name) => detail.locator(".suggest-card").filter({ hasText: name });
    await card("Clients can pay").getByRole("button", { name: "Turn on" }).click();
    await card("Clients can pay").locator(".suggest-state.good").waitFor({ timeout: 40_000 });
    await card("Refunds work").getByRole("button", { name: "Turn on" }).click();
    await card("Refunds work").getByText("it is not on").waitFor({ timeout: 40_000 });
    assert.match(await card("Refunds work").innerText(), /“Refund me” was not on the page/);
    assert.equal(sent, 0);
    await card("Notes arrive").getByRole("button", { name: "Allow and turn on" }).click();
    await card("Notes arrive").locator(".suggest-state.good").waitFor({ timeout: 40_000 });
    assert.equal(sent, 1, "one that really sends is proved once, not three times");

    await page.locator('.primary-nav [data-view="tests"]').click();
    const row = page.locator(".test-row").filter({ hasText: "Clients can pay" });
    assert.match(await row.innerText(), /They would phone the office instead\.[\s\S]*Working · .*runs when you press Run now/);
    assert.equal(await page.locator(".test-row").count(), 2, "the refused one was not kept");
    label = "Coming soon";
    await row.getByRole("button", { name: "Run now" }).click();
    await page.locator(".test-row.bad").waitFor({ timeout: 60_000 });
    assert.match(await row.innerText(), /Broken since[\s\S]*Press “Visit payment portal”\. “Visit payment portal” was not there to press/);
    assert.deepEqual(await row.locator("figcaption").allInnerTexts(), ["When it worked", "Now"]);
    await row.locator("figure img").last().scrollIntoViewIfNeeded();
    await page.waitForFunction(() => [...document.querySelectorAll(".moments-pair img")].every((image) => image.complete && image.naturalWidth > 0));
    if (process.env.TAPP_SHOT_DIR) await page.screenshot({ path: path.join(process.env.TAPP_SHOT_DIR, "tests-broken.png") });
    // The link in an alert opens on it.
    await page.goto("about:blank");
    await page.goto(`${product.origin}/#tests`, { waitUntil: "networkidle" });
    await page.locator(".test-row.bad figcaption").first().waitFor();
    await row.getByRole("button", { name: "Turn off" }).click();
    await row.getByRole("button", { name: "Turn on" }).waitFor();
    await row.getByRole("button", { name: "Remove" }).click();
    await row.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await product.close();
    site.closeAllConnections(); site.close();
    if (before === undefined) delete process.env.TAPP_HOME; else process.env.TAPP_HOME = before;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
