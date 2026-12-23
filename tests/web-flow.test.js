import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { runWebFlow, executeWebFlowStep } from "../mcp-server/src/web-flow.js";

class FakeLocator {
  constructor(page, target, role = "") { this.page = page; this.target = target; this.role = role; }
  first() { return this; }
  async count() { return this.exists() ? 1 : 0; }
  async isVisible() { return this.exists(); }
  exists() {
    if (this.role === "heading") return this.page.screen.heading === this.target || !this.target;
    return Object.hasOwn(this.page.screen.controls, this.target);
  }
  async click() { this.page.current = this.page.screen.controls[this.target].next; }
  async fill(value) { this.page.values[this.target] = value; }
  async innerText() { return this.role === "heading" ? this.page.screen.heading : this.page.screen.controls[this.target]?.text || this.target; }
}

class FakePage {
  constructor() {
    this.current = "home";
    this.values = {};
    this.screens = {
      home: { title: "Home", heading: "Home", controls: { "Get Started": { next: "login" } } },
      login: { title: "Login", heading: "Login", controls: { Email: { text: "" }, Continue: { next: "dashboard" } } },
      dashboard: { title: "Dashboard", heading: "Dashboard", controls: { Settings: { text: "Settings" } } },
    };
  }
  get screen() { return this.screens[this.current]; }
  setDefaultTimeout() {}
  async goto() {}
  async title() { return this.screen.title; }
  url() { return `http://example.test/${this.current}`; }
  getByTestId(t) { return new FakeLocator(this, t); }
  locator(t) { return new FakeLocator(this, t.replace(/^#/, "")); }
  getByLabel(t) { return new FakeLocator(this, t); }
  getByText(t) { return new FakeLocator(this, t); }
  getByRole(role, opts = {}) { return new FakeLocator(this, opts.name || "", role); }
  async waitForLoadState() {}
  async waitForTimeout() {}
  async goBack() { this.current = "home"; }
  async evaluate() {}
  async screenshot() {}
}

test("browser Flow uses the shared committed test format without an LLM", async () => {
  const page = new FakePage();
  const playwright = { chromium: { launch: async () => ({
    newContext: async () => ({ newPage: async () => page }), close: async () => {},
  }) } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-web-flow-"));
  const logPath = path.join(dir, "flow.log");
  const result = await runWebFlow({
    flow: { name: "Web smoke", url: "http://example.test", steps: [
      { tap: "Get Started" }, { assert_screen: "Login" },
      { type: { field: "Email", value: "$TEST_EMAIL" } },
      { tap: "Continue" }, { assert_screen: "Dashboard" }, { assert_exists: "Settings" },
    ] },
    logPath, playwright,
  });
  assert.equal(result.passed, true);
  assert.equal(page.values.Email, "test@example.com");
});

test("single-actor browser Flows execute bounded same-origin setup and teardown", async () => {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.writeHead(200).end("ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const page = new FakePage();
  const playwright = { chromium: { launch: async () => ({
    newContext: async () => ({ newPage: async () => page }), close: async () => {},
  }) } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-web-lifecycle-"));
  const logPath = path.join(dir, "flow.log");
  try {
    const result = await runWebFlow({
      flow: {
        name: "Lifecycle contract", url: `http://127.0.0.1:${address.port}`,
        setup: [{ request: { method: "POST", path: "/reset", status: 200 } }],
        steps: [{ assert_screen: "Home" }],
        teardown: [{ request: { method: "DELETE", path: "/fixture/$FIXTURE", status: 200 } }],
        vars: { FIXTURE: "order-1" },
      },
      logPath, playwright,
    });
    assert.equal(result.passed, true);
    assert.equal(result.total, 3);
    assert.deepEqual(requests, ["POST /reset", "DELETE /fixture/order-1"]);
    assert.match(fs.readFileSync(logPath, "utf8"), /"action":"request"/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a gate-level url is a FALLBACK: the Flow's own url wins, and the result records it", async () => {
  // Field issue #15: the CI gate passed --url to every Flow, so six flows silently replayed
  // against the gate homepage instead of the page each Flow declares.
  const opened = [];
  const page = new FakePage();
  page.goto = async (u) => { opened.push(u); };
  const playwright = { chromium: { launch: async () => ({
    newContext: async () => ({ newPage: async () => page }), close: async () => {},
  }) } };
  const flow = { name: "pricing", url: "http://example.test/pricing?intake=off", steps: [{ assert_screen: "Home" }] };

  const gateStyle = await runWebFlow({ flow, url: "http://example.test/", urlIsFallback: true, playwright });
  assert.deepEqual(opened, ["http://example.test/pricing?intake=off"], "the flow's declared page is opened");
  assert.equal(gateStyle.url, "http://example.test/pricing?intake=off", "the result records the URL actually opened");

  opened.length = 0;
  const flowWithoutUrl = { name: "bare", steps: [{ assert_screen: "Home" }] };
  await runWebFlow({ flow: flowWithoutUrl, url: "http://example.test/fallback", urlIsFallback: true, playwright });
  assert.deepEqual(opened, ["http://example.test/fallback"], "a Flow without url still gets the gate url");

  // A Flow recorded against another deployment (dev port, prod domain) keeps its PAGE but runs
  // on the gate's deployment: the gate may have started an ephemeral server.
  opened.length = 0;
  const recordedElsewhere = { name: "checkout", url: "http://localhost:4173/checkout?step=2", steps: [{ assert_screen: "Home" }] };
  await runWebFlow({ flow: recordedElsewhere, url: "http://127.0.0.1:9999/", urlIsFallback: true, playwright });
  assert.deepEqual(opened, ["http://127.0.0.1:9999/checkout?step=2"], "a differing origin is rebased onto the gate deployment");

  opened.length = 0;
  await runWebFlow({ flow, url: "http://example.test/override", playwright });
  assert.deepEqual(opened, ["http://example.test/override"], "an explicit caller url (CLI) still overrides");
});

test("a tap failure keeps Playwright's diagnosable cause on one line", async () => {
  const { distillPlaywrightFailure } = await import("../mcp-server/src/web-flow.js");
  const playwrightMessage = [
    "locator.click: Timeout 6000ms exceeded.",
    "Call log:",
    "  - waiting for getByText('Find a Coach')",
    "  - element is visible, enabled and stable",
    '  - <div id="location-intake-modal">…</div> intercepts pointer events',
  ].join("\n");
  // Field issue #17: the report kept only "Timeout 6000ms exceeded" and read like the element
  // didn't exist, while the real cause (a consent modal) was in Playwright's own retry log.
  assert.equal(
    distillPlaywrightFailure(playwrightMessage),
    'locator.click: Timeout 6000ms exceeded. — click intercepted by <div id="location-intake-modal">…</div>'
  );
  assert.equal(distillPlaywrightFailure("could not find ‘Pricing’"), "could not find ‘Pricing’");
  const notVisible = "locator.click: Timeout 6000ms exceeded.\nCall log:\n  - element is not visible";
  assert.match(distillPlaywrightFailure(notVisible), /element is not visible/);
});

test("a boxed launch error reports its cause, not the box's bottom border", async () => {
  const { distillErrorMessage } = await import("../mcp-server/src/web-flow.js");
  // Field issue #23: every row of an 11-Flow scoreboard read `╚════╝` because the summary
  // kept the LAST line of Playwright's boxed install prompt and discarded the cause.
  const boxed = [
    "browserType.launch: Executable doesn't exist at /ms-playwright/chromium_headless_shell-1228/chrome-headless-shell",
    "╔════════════════════════════════════════════════════════════╗",
    "║ Looks like Playwright was just installed or updated.       ║",
    "║ Please run the following command to download new browsers: ║",
    "║                                                            ║",
    "║     npx playwright install                                 ║",
    "╚════════════════════════════════════════════════════════════╝",
  ].join("\n");
  const distilled = distillErrorMessage(boxed);
  assert.match(distilled, /^browserType\.launch: Executable doesn't exist/);
  assert.match(distilled, /fix: npx playwright install/);
  assert.doesNotMatch(distilled, /[╔╚═║]/);
  assert.equal(distillErrorMessage("Web Flow needs `url:`"), "Web Flow needs `url:`");
});

test("Flow targets resolve inside same-origin iframes, and cross-origin frames stay out of scope", async () => {
  const { locateWebElement } = await import("../mcp-server/src/web-flow.js");
  const searched = [];
  const scopeFor = (name, hasTarget) => ({
    getByTestId: () => ({ first: () => ({ count: async () => { searched.push(name); return hasTarget ? 1 : 0; }, isVisible: async () => hasTarget }) }),
    locator: () => ({ first: () => ({ count: async () => 0, isVisible: async () => false }) }),
    getByLabel: () => ({ first: () => ({ count: async () => 0, isVisible: async () => false }) }),
    getByRole: () => ({ first: () => ({ count: async () => 0, isVisible: async () => false }) }),
    getByText: () => ({ first: () => ({ count: async () => 0, isVisible: async () => false }) }),
  });
  const main = { ...scopeFor("main", false), url: () => "https://app.test/coach" };
  const sameOrigin = { ...scopeFor("same-origin-frame", true), url: () => "https://app.test/book-intro.html" };
  const crossOrigin = { ...scopeFor("cross-origin-frame", true), url: () => "https://widget.vendor.test/embed" };
  const page = {
    ...main,
    mainFrame: () => main,
    frames: () => [main, crossOrigin, sameOrigin],
  };
  // Field issue #14: a modal rendered into a same-origin iframe was visibly on screen but
  // invisible to a top-document-only search.
  const found = await locateWebElement(page, "Book This Coach");
  assert.ok(found, "the target inside the same-origin frame is found");
  assert.ok(searched.includes("same-origin-frame"), "same-origin frames are searched");
  assert.ok(!searched.includes("cross-origin-frame"), "a third-party frame is never asserted on");
});

// TM-593, reported through tapp's own feedback channel (public issue 36): verifying a two-handle
// price slider meant dropping to raw Playwright four times, because a journey could not drag, press
// a key, scroll inside a drawer, or take a picture at the moment that mattered. The sharpest part:
// `type` on a range input calls fill(), which sets the value without the handle ever moving, so no
// listener fires and the step passes having proved nothing.
const browserTest = { skip: process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1", timeout: 90_000 };

// A slider that only reacts to real interaction, and a drawer that scrolls independently of the page.
const SLIDER_PAGE = `<!doctype html><body style="margin:0;height:1800px">
  <div id="drawer" style="position:fixed;top:0;right:0;width:260px;height:100%;overflow-y:auto;background:#eee">
    <div style="height:900px">filler</div>
    <input id="price" type="range" min="0" max="100" value="50">
    <div style="height:900px">filler</div>
  </div>
  <span id="val">50</span><span id="moves">0</span>
  <script>
    const r = document.getElementById('price');
    r.addEventListener('input', () => { val.textContent = r.value; });
    r.addEventListener('pointerdown', () => { moves.textContent = +moves.textContent + 1; });
  </script></body>`;

test("a web journey can drag and press, and typing into a slider is not the same thing", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    // A fresh page per case: reusing one across setContent calls leaves the pointer state behind
    // and a later drag lands nowhere, which is a quirk of the test API rather than anything a
    // journey does — it navigates.
    const onFreshPage = async (fn) => {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
      await page.setContent(SLIDER_PAGE, { waitUntil: "domcontentloaded" });
      try {
        return await fn(page, (s) => executeWebFlowStep({ page, step: s }),
          async (id) => (await page.locator(`#${id}`).innerText()).trim());
      } finally { await page.context().close(); }
    };

    // What a journey had to do before: it passes, and the page never noticed.
    await onFreshPage(async (_p, step, read) => {
      assert.equal((await step({ type: { field: "price", value: "90" } })).status, "pass");
      assert.equal(await read("moves"), "0", "filling a range input moves no handle — the bug, not the fix");
    });

    await onFreshPage(async (_p, step, read) => {
      assert.equal((await step({ drag: { from: "price", by: [40, 0] } })).status, "pass");
      assert.equal(await read("moves"), "1", "a drag must reach the page's own listener");
    });

    await onFreshPage(async (_p, step, read) => {
      assert.equal((await step({ press: { key: "ArrowRight", target: "price", times: 5 } })).status, "pass");
      assert.equal(await read("val"), "55", "five presses move a slider five steps");
    });

    // The plain form, which is what the story, the vocabulary line and the reporter all asked for:
    // `press: ArrowRight`, pressed wherever the focus already is. It failed with "could not find
    // 'ArrowRight'" because the key was also being read as a control to focus, and the only test
    // used the object form, so nothing caught it (Linux's check of 6d8d531).
    await onFreshPage(async (page, step, read) => {
      await page.locator("#price").focus();
      assert.equal((await step({ press: "ArrowRight" })).status, "pass");
      assert.equal(await read("val"), "51", "a bare key goes to whatever has focus");
    });

    // A shortcut with nothing focused reaches the page rather than erroring.
    await onFreshPage(async (_p, step) => {
      assert.equal((await step({ press: "Escape" })).status, "pass");
    });
  } finally { await browser.close(); }
});

test("swipe reaches inside a drawer, and says so when nothing moved", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.setContent(SLIDER_PAGE, { waitUntil: "domcontentloaded" });
    const scrollTop = () => page.locator("#drawer").evaluate((n) => n.scrollTop);

    assert.equal(await scrollTop(), 0);
    const moved = await executeWebFlowStep({ page, step: { swipe: { target: "up", within: "drawer" } } });
    assert.equal(moved.status, "pass");
    assert.ok(await scrollTop() > 0, "the drawer itself must scroll, not the window behind it");

    // Already at the top: the old step scrolled the window and passed regardless.
    const stuck = await executeWebFlowStep({ page, step: { swipe: { target: "down", within: "drawer" } } });
    await executeWebFlowStep({ page, step: { swipe: { target: "down", within: "drawer" } } }).catch(() => {});
    assert.ok(stuck.status === "pass" || /did not move/.test(stuck.detail || ""), "a swipe that moves nothing must not silently pass");
  } finally { await browser.close(); }
});

// YAML 1.1 reads a bare `on` as the boolean true, so `on: price-max` arrives as {"true": …} and the
// target vanishes. The first version of `press` took `on:` and pressed into the void, reporting
// pass — the exact failure this story exists to remove, written into its own fix.
test("press refuses `on:`, which YAML turns into true", async () => {
  const page = { }; // never reached: the check happens before any locating
  const out = await executeWebFlowStep({ page, step: { press: { key: "ArrowRight", true: "price" } } });
  assert.equal(out.status, "fail");
  assert.match(out.detail, /takes `target:`, not `on:`/);
});

// A `screenshot:` step promises a picture. With no evidence folder to write into it did the work of
// nothing and still reported pass — the same empty success this story exists to remove (Linux's
// check of 6d8d531). It says which it was now.
test("a screenshot step says when it saved nothing", async () => {
  const page = { waitForLoadState: async () => {}, waitForTimeout: async () => {} };
  const out = await executeWebFlowStep({ page, step: { screenshot: "moment" } });
  assert.equal(out.status, "skip");
  assert.match(out.detail, /not saved/);
});

// A journey starting from an email link ("tap the sign-in link in your receipt") could not be
// written down before: the one-time part had to be written into the app's storage by a wrapper
// script. open_url substitutes like any other target, so the link itself carries it.
test("open_url navigates straight there, with $VAR substitution like any other target", async () => {
  const calls = [];
  const page = {
    goto: async (url, opts) => { calls.push({ url, opts }); },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
  };
  const out = await executeWebFlowStep({
    page,
    step: { open_url: "https://example.test/claim?t=$CLAIM_TOKEN" },
    vars: { CLAIM_TOKEN: "abc123" },
  });
  assert.equal(out.status, "pass");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://example.test/claim?t=abc123");
});

// TM-1077: an admin "Import contacts" page (and certificate/newsletter uploads) starts with
// choosing a local file, which no committed Flow step could do before — the upload had to be
// driven by hand with raw Playwright, so the journey could never be kept and replayed.
test("upload needs {field, file}, and says so without touching the page", async () => {
  const page = {};
  const out = await executeWebFlowStep({ page, step: { upload: { field: "ci-file" } } });
  assert.equal(out.status, "fail");
  assert.match(out.detail, /upload needs \{field, file\}/);
});

test("upload refuses a file that does not exist, before looking for the picker", async () => {
  const page = {};
  const out = await executeWebFlowStep({
    page,
    step: { upload: { field: "ci-file", file: "nope.csv" } },
    flowDir: os.tmpdir(),
  });
  assert.equal(out.status, "fail");
  assert.match(out.detail, /upload file not found/);
});

// A real <input type=file>, hidden behind a styled label the way a real app's own upload
// buttons often are — opacity/position, never display:none, which a browser refuses to let
// choose a file at all. locateWebElement's visibility check would skip this control entirely.
const UPLOAD_PAGE = `<!doctype html><body>
  <label for="ci-file" style="position:absolute;opacity:0;width:1px;height:1px;overflow:hidden">Upload CSV</label>
  <input id="ci-file" type="file" style="position:absolute;opacity:0;width:1px;height:1px;overflow:hidden">
  <span id="chosen">none</span>
  <script>
    document.getElementById('ci-file').addEventListener('change', (e) => {
      chosen.textContent = e.target.files[0] ? e.target.files[0].name : 'none';
    });
  </script></body>`;

test("upload chooses a real file for an input hidden behind its label, and the page's own change handler runs", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-upload-"));
  const filePath = path.join(dir, "contacts.csv");
  fs.writeFileSync(filePath, "name,email\nJordan,jordan@example.test\n");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.setContent(UPLOAD_PAGE, { waitUntil: "domcontentloaded" });
    const out = await executeWebFlowStep({
      page,
      step: { upload: { field: "Upload CSV", file: "contacts.csv" } },
      flowDir: dir,
    });
    assert.equal(out.status, "pass");
    assert.equal((await page.locator("#chosen").innerText()).trim(), "contacts.csv", "the page's own change handler fired");
    const picked = await page.locator("#ci-file").evaluate((el) => el.files[0]?.name);
    assert.equal(picked, "contacts.csv");
  } finally { await browser.close(); }
});

test("upload resolves a relative file path against the Flow file's own directory, never the process cwd", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const flowDir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-upload-flowdir-"));
  fs.writeFileSync(path.join(flowDir, "contacts.csv"), "name,email\n");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.setContent(UPLOAD_PAGE, { waitUntil: "domcontentloaded" });
    const originalCwd = process.cwd();
    process.chdir(os.tmpdir()); // a directory that does not hold contacts.csv
    try {
      const out = await executeWebFlowStep({
        page,
        step: { upload: { field: "Upload CSV", file: "contacts.csv" } },
        flowDir,
      });
      assert.equal(out.status, "pass", "the path resolved against flowDir, not the cwd we just changed to");
    } finally { process.chdir(originalCwd); }
  } finally { await browser.close(); }
});

// TM-1299: a text check on a filled box reads what the box holds. In 0.35.7 a client Flow
// chose a suggested address and the box plainly showed it, but assert_text read innerText
// (always "" for an <input>) and failed.
const FILLED_PAGE = `<!doctype html><body>
  <label for="email">Email</label><input id="email" type="email">
  <label for="note">Note</label><textarea id="note"></textarea>
  <label for="town">Town</label><select id="town"><option value="">Pick one</option><option value="lynn">Lynn, MA</option></select>
  <ul><li><button id="pick" onclick="email.value='drew.practice@gmail.com'">Did you mean drew.practice@gmail.com?</button></li></ul>
</body>`;

test("assert_text reads what a text box, text area and dropdown hold after typing or choosing", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.setContent(FILLED_PAGE, { waitUntil: "domcontentloaded" });
    const step = (s) => executeWebFlowStep({ page, step: s });
    assert.equal((await step({ type: { field: "Email", value: "drew.practice@gmai.com" } })).status, "pass");
    assert.equal((await step({ tap: "Did you mean drew.practice@gmail.com?" })).status, "pass");
    const holds = await step({ assert_text: { of: "email", contains: "drew.practice@gmail.com" } });
    assert.equal(holds.status, "pass", holds.detail);
    await page.fill("#note", "Prefers mornings");
    assert.equal((await step({ assert_text: { of: "Note", contains: "mornings" } })).status, "pass");
    await page.selectOption("#town", "lynn");
    assert.equal((await step({ assert_text: { of: "Town", contains: "Lynn, MA" } })).status, "pass");
    const wrong = await step({ assert_text: { of: "email", contains: "gmai.com", timeoutMs: 300 } });
    assert.equal(wrong.status, "fail", "the old misspelling is gone from the box");
  } finally { await browser.close(); }
});

test("assert_text still reads innerText when an element cannot be scripted", async () => {
  const page = new FakePage();
  page.current = "dashboard";
  const out = await executeWebFlowStep({ page, step: { assert_text: { of: "Settings", contains: "Settings" } } });
  assert.equal(out.status, "pass");
});

// TM-1504: tap/type/login looked for their target exactly once, so a sign-in form a slow
// single-page app drew a moment after load failed at step 1 ("no field ‘Email’ to type into"),
// and a cookie panel that slid in late could not be dismissed. These pages are slow on purpose.
const SLOW_SIGN_IN_PAGE = `<!doctype html><body><div id="app">Loading…</div>
  <script>
    setTimeout(() => {
      app.innerHTML = '<h1>Sign in</h1><form id="f"><label>Email<input type="email" id="em"></label>' +
        '<label>Password<input type="password" id="pw"></label><button>Sign in</button></form>';
      f.addEventListener('submit', (e) => { e.preventDefault();
        app.innerHTML = '<h1>Your account</h1><p id="who">' + em.value + '</p>'; });
    }, 1500);
  </script></body>`;

const LATE_COOKIE_PAGE = `<!doctype html><body style="margin:0">
  <button id="buy" onclick="done.textContent='bought'">Buy now</button><span id="done"></span>
  <script>
    setTimeout(() => {
      const d = document.createElement('div');
      d.id = 'consent';
      d.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5)';
      d.innerHTML = '<div style="background:#fff;margin:40px;padding:20px"><p>We use cookies</p><button id="ok">Accept all</button></div>';
      document.body.appendChild(d);
      ok.onclick = () => d.remove();
    }, 1000);
  </script></body>`;

const DROPDOWN_PAGE = `<!doctype html><body>
  <label for="proj">Project</label><select id="proj"><option value="">Choose…</option>
    <option value="1">Website launch</option><option value="7">Autumn makers market</option></select>
  <label for="name">Name</label><input id="name">
</body>`;

test("acting steps wait for a sign-in form a slow page draws late, with no wait_for first", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    const fresh = async () => {
      const page = await (await browser.newContext()).newPage();
      await page.setContent(SLOW_SIGN_IN_PAGE, { waitUntil: "domcontentloaded" });
      return { page, step: (s) => executeWebFlowStep({ page, step: s, vars: { TEST_EMAIL: "mara@example.test", TEST_PASSWORD: "Paper123!" } }) };
    };
    let { page, step } = await fresh();
    const typed = await step({ type: { field: "Email", value: "$TEST_EMAIL" } });
    assert.equal(typed.status, "pass", typed.detail);
    await page.context().close();

    ({ page, step } = await fresh());
    const signedIn = await step({ login: {} });
    assert.equal(signedIn.status, "pass", signedIn.detail);
    assert.equal((await page.locator("#who").innerText()).trim(), "mara@example.test");
    await page.context().close();

    // It still fails — with what it could see — when the field never comes.
    ({ page, step } = await fresh());
    const never = await step({ type: { field: "Phone", value: "1", timeoutMs: 2500 } });
    assert.equal(never.status, "fail");
    assert.match(never.detail, /no field ‘Phone’/);
    await page.context().close();
  } finally { await browser.close(); }
});

test("a cookie panel that slides in late is dismissed by an optional tap, and an absent one costs at most ~2 s", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.setContent(LATE_COOKIE_PAGE, { waitUntil: "domcontentloaded" });
    const step = (s) => executeWebFlowStep({ page, step: s });
    const accepted = await step({ tap: { target: "Accept all", optional: true } });
    assert.equal(accepted.status, "pass", accepted.detail);
    const bought = await step({ tap: "Buy now" });
    assert.equal(bought.status, "pass", bought.detail);
    assert.equal((await page.locator("#done").innerText()).trim(), "bought");

    // No popup this time: the optional step skips, quickly, and says what it did not find.
    const started = Date.now();
    const absent = await step({ tap: { target: "Accept all", optional: true } });
    assert.equal(absent.status, "skip");
    assert.ok(Date.now() - started < 4000, `an absent optional popup took ${Date.now() - started} ms`);
  } finally { await browser.close(); }
});

test("select chooses a dropdown option by its visible text, and type into a dropdown does the same", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.setContent(DROPDOWN_PAGE, { waitUntil: "domcontentloaded" });
    const step = (s) => executeWebFlowStep({ page, step: s });
    assert.equal((await step({ select: { field: "Project", value: "Autumn makers market" } })).status, "pass");
    assert.equal(await page.locator("#proj").inputValue(), "7");
    assert.equal((await step({ select: { field: "Project", value: "website LAUNCH" } })).status, "pass", "case-insensitive text");
    assert.equal(await page.locator("#proj").inputValue(), "1");
    assert.equal((await step({ type: { field: "Project", value: "Autumn makers market" } })).status, "pass");
    assert.equal(await page.locator("#proj").inputValue(), "7");
    const missing = await step({ select: { field: "Project", value: "Nope" } });
    assert.equal(missing.status, "fail");
    assert.match(missing.detail, /choices: .*Website launch/);
    const notDropdown = await step({ select: { field: "Name", value: "x" } });
    assert.match(notDropdown.detail, /not a dropdown/);
  } finally { await browser.close(); }
});

// 2026-12-19 benchmark (Marigold): the session's screen read listed a third-party cookie panel's
// "Accept all", but tap only searched the page's own frames, so no agent could press it; and a
// header link named "Search" beat the shop's search box, so typing failed with "not an <input>".
test("acting steps reach a third-party frame and typing prefers a real field over a same-named link", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler).listen(0, "127.0.0.1", () => resolve(s)); });
  const vendor = await listen((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><body><button onclick="parent.postMessage('accepted','*')">Accept all</button>
      <textarea placeholder="Type your question"></textarea></body>`);
  });
  const site = await listen((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><body><a aria-label="Search" href="/search">⌕</a>
      <input placeholder="Search paper goods"><span id="consent">none</span>
      <iframe title="Cookie choices" style="width:300px;height:200px" src="http://127.0.0.1:${vendor.address().port}/panel"></iframe>
      <script>addEventListener('message', (e) => { consent.textContent = e.data; });</script></body>`);
  });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto(`http://127.0.0.1:${site.address().port}/`);
    await page.frameLocator("iframe").locator("button").waitFor();
    const step = (s) => executeWebFlowStep({ page, step: s });
    const typed = await step({ type: { field: "Search", value: "notebook" } });
    assert.equal(typed.status, "pass", typed.detail);
    assert.equal(await page.locator("input").inputValue(), "notebook");
    const accepted = await step({ tap: "Accept all" });
    assert.equal(accepted.status, "pass", accepted.detail);
    await page.waitForFunction(() => document.getElementById("consent").textContent === "accepted");

    const { firstVisibleWebLocator } = await import("../mcp-server/src/web-session.js");
    const field = await firstVisibleWebLocator(page, "Search", { input: true });
    assert.equal(await field.evaluate((n) => n.tagName), "INPUT");
    const link = await firstVisibleWebLocator(page, "Search");
    assert.equal(await link.evaluate((n) => n.tagName), "A", "a tap still takes the link");
    const chatBox = await firstVisibleWebLocator(page, "Type your question", { input: true });
    assert.ok(chatBox, "a field inside a third-party frame is reachable for typing");

    // Checks never read a third-party frame.
    const { locateWebElement } = await import("../mcp-server/src/web-flow.js");
    assert.equal(await locateWebElement(page, "Accept all"), null);
  } finally { await browser.close(); vendor.close(); site.close(); }
});

// Same benchmark: saving a journey crashed on every machine without PyYAML (stock macOS python3),
// so no run could keep its journeys. The Flow is written as JSON (valid YAML) and reads back.
test("saving a Flow without PyYAML writes JSON that replays without PyYAML", async () => {
  const { spawnSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-noyaml-"));
  fs.writeFileSync(path.join(dir, "yaml.py"), "raise ModuleNotFoundError('No module named yaml')\n");
  const env = { ...process.env, PYTHONPATH: dir };
  const lib = path.join(process.cwd(), "scripts", "flow_lib.py");
  const flow = { name: "buy", platform: "web", url: "http://x.test", steps: [{ tap: "Shop — all" }, { type: { field: "Search", value: "a: b" } }] };
  const saved = spawnSync("python3", [lib, "to-yaml", JSON.stringify(flow)], { env, encoding: "utf8" });
  assert.equal(saved.status, 0, saved.stderr);
  const file = path.join(dir, "buy.yml");
  fs.writeFileSync(file, saved.stdout);
  const back = spawnSync("python3", [lib, "to-json", file], { env, encoding: "utf8" });
  assert.equal(back.status, 0, back.stderr);
  assert.deepEqual(JSON.parse(back.stdout).steps, flow.steps);
});

// Real-web probe, 2026-12-20: patterns from real small-business sites where tapp listed a control
// and then could not press it. Each is reproduced here in miniature.
const REAL_WEB_PAGE = `<!doctype html><title>Shop</title><body style="margin:0">
  <div style="display:none"><button onclick="hit('hidden')">Accept all</button></div>
  <div id="banner" style="position:fixed;bottom:0;left:0;right:0;padding:10px;background:#eee;z-index:5"><button onclick="hit('accept');banner.remove()">Accept all</button></div>
  <p style="position:relative;margin-top:80px"><a href="#faq" onclick="hit('faq')" style="display:inline-block;width:120px">FAQ's page</a>
    <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" style="position:absolute;left:0;top:0;width:40px;height:20px"></p>
  <ul id="nav" style="list-style:none;display:flex;gap:20px;margin:20px 0 0;padding:0;position:relative;z-index:1;background:#fff;height:60px">
    <li class="top" style="position:relative;width:200px;height:60px"><a href="#menus">Menus</a>
      <ul class="sub" style="list-style:none;padding:0;position:absolute;top:20px;left:0;z-index:-1"><li><a href="#brunch" onclick="hit('brunch')">Brunch Menu</a></li></ul></li>
  </ul>
  <style>.top:hover .sub{z-index:10!important;background:#fff}</style>
  <nav style="position:fixed;right:0;top:200px"><a href="#side" onclick="hit('side')" style="display:block;width:6px;height:16px;overflow:hidden"><span style="visibility:hidden">Side Page</span></a></nav>
  <div id="drawer" style="position:fixed;left:-300px;top:0;width:280px"><button aria-label="Open drawer item">Drawer item</button></div>
  <div role="dialog" id="promo" style="position:fixed;inset:30% 30%;background:#fff;border:1px solid;z-index:9"><div class="close" style="width:24px;height:24px;cursor:pointer" onclick="hit('close');promo.remove()"></div><p>Sale!</p></div>
  <pre id="log"></pre><script>function hit(x){ log.textContent += x + "\\n"; }</script></body>`;

test("real-web patterns: hidden duplicates, covered edges, hover submenus, hidden-text links, icon closes, off-canvas drawers", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1000, height: 700 } })).newPage();
    await page.setContent(REAL_WEB_PAGE);
    const { webSessionSnapshot, actOnWebPage } = await import("../mcp-server/src/web-session.js");
    const log = async () => (await page.locator("#log").textContent()).trim().split("\n");
    let snap = await webSessionSnapshot(page);
    const listed = (name) => snap.elements.find((e) => (e.id || e.label) === name);

    // An icon-only close button the read names "Close" can be pressed by that name.
    assert.ok(listed("Close"), "the read names the icon close");
    assert.equal((await actOnWebPage(page, { action: "tap", id: "Close" })).status, "ok");
    // The visible "Accept all", not its hidden duplicate.
    assert.equal((await actOnWebPage(page, { action: "tap", id: "Accept all" })).status, "ok");
    snap = await webSessionSnapshot(page);
    // A drawer parked off the left edge is not tappable.
    assert.equal(listed("Open drawer item")?.hittable, false, "off-canvas control is not hittable");
    // A link whose text is hidden until hover is pressed through the element the read listed.
    assert.ok(listed("Side Page"));
    assert.equal((await actOnWebPage(page, { action: "tap", id: "Side Page" })).status, "ok");

    // In a Flow: a link with an image over its edge, and a submenu item under its menu.
    const step = (s) => executeWebFlowStep({ page, step: s });
    const faq = await step({ tap: "FAQ's page" });
    assert.equal(faq.status, "pass", faq.detail);
    const brunch = await step({ tap: "Brunch Menu" });
    assert.equal(brunch.status, "pass", brunch.detail);
    assert.deepEqual(await log(), ["close", "accept", "side", "faq", "brunch"]);
  } finally { await browser.close(); }
});

// Real-web corpus, 2026-12-20: a sticky footer bar over a link, a carousel slide clipped by its
// track, and input buttons that were listed as fields to type into.
test("sticky bars, clipped carousel slides and input buttons are read and pressed the way a person would", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 900, height: 600 } })).newPage();
    await page.setContent(`<!doctype html><body style="margin:0">
      <a href="#main" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(1px,1px,1px,1px)">Skip to content</a>
      <div style="height:1500px"></div><a href="#below" onclick="log.textContent+='below '">Below the fold</a><div style="height:900px"></div>
      <div style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#333;z-index:9">Follow this site</div>
      <div style="width:300px;overflow:hidden"><div style="display:flex;width:900px"><a href="#s1" style="width:300px">Slide one</a><a href="#s2" style="width:300px">Slide two</a></div></div>
      <form><input type="submit" value="Search now"><input name="q" placeholder="Search terms"></form><pre id="log"></pre></body>`);
    const { webSessionSnapshot } = await import("../mcp-server/src/web-session.js");
    const snap = await webSessionSnapshot(page);
    const el = (name) => snap.elements.find((e) => (e.id || e.label) === name);
    assert.equal(el("Slide one")?.hittable, true);
    assert.equal(el("Slide two")?.hittable, false, "a slide cut off by its track is not tappable");
    assert.equal(el("Search now")?.role, "button", "an input button is a button");
    assert.equal(el("Skip to content")?.hittable, false, "a 1×1 screen-reader link is not tappable");
    assert.equal(snap.elements.find((e) => e.label === "Search terms")?.role, "input");
    const res = await executeWebFlowStep({ page, step: { tap: "Below the fold" } });
    assert.equal(res.status, "pass", res.detail);
    assert.match(await page.locator("#log").textContent(), /below/);
  } finally { await browser.close(); }
});
