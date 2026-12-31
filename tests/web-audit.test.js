import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { auditScope, parseRobots, robotsAllows, auditCaptureId, dedupeSiteIssues } from "../mcp-server/src/web-audit.js";
import { splitObservations } from "../mcp-server/src/page-observations.js";

const browserTest = { skip: process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1", timeout: 90_000 };

async function playwrightOrSkip(t) {
  try { const { chromium } = await import("playwright"); if (chromium) return true; } catch { /* fallthrough */ }
  t.skip("playwright not installed");
  return false;
}

// A small site: a healthy page that links to a dead one, a broken image, a 404 asset, a page
// wider than its viewport. Everything the audit claims to find, in one fixture.
async function serveSite({ homeExtra = "" } = {}) {
  const http = await import("node:http");
  const pages = {
    "/": `<!doctype html><title>Acme Plumbing</title><meta name="viewport" content="width=device-width"><body>
      <nav><a href="/services">Services</a> <a href="/pricing">Pricing</a> <a href="/about">About us</a> <a href="https://example.com/off-site">Instagram</a></nav>
      <img src="/img/hero.jpg" alt="Our van">
      <img src="/px.gif?u=1" width="1" height="1">
      <img src="https://127.0.0.1:1/t.asp?pn=8&user=1">
      <link rel="stylesheet" href="/styles/missing.css">
      <button id="quote">Get a quote</button>
      <script>document.getElementById('quote').addEventListener('click', () => {});</script>
      ${homeExtra}
    </body>`,
    "/services": `<!doctype html><title>Services</title><meta name="viewport" content="width=device-width"><body>
      <a href="/">Home</a><div style="width:3000px">wide</div><a href="#book">Book now</a>
    </body>`,
    "/about": `<!doctype html><title>About</title><body><a href="/">Home</a><p>We are Acme.</p></body>`,
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/robots.txt") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("User-agent: *\nDisallow: /about\n\nUser-agent: ChatGPT-User\nDisallow: /\n"); }
    const html = pages[url.pathname];
    if (!html) { res.writeHead(404, { "content-type": "text/plain" }); return res.end("nope"); }
    if (req.method === "HEAD") { res.writeHead(200, { "content-type": "text/html" }); return res.end(); }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test("the audit scope never claims a click", () => {
  const scope = auditScope({ linksChecked: { total: 12, checked: 10 }, pages: 1 });
  assert.match(scope.checkedFor.join("\n"), /first 10 of 12/);
  assert.match(scope.notChecked.join("\n"), /nothing was pressed, typed, submitted, or hovered/);
  assert.doesNotMatch(scope.checkedFor.join("\n"), /probe|click/i);
});

test("robots.txt: longest match wins, Allow beats Disallow at equal length, our own agent group takes precedence", () => {
  const groups = parseRobots(`
    User-agent: *
    Disallow: /private
    Allow: /private/ok
    Disallow: /tmp/*.html$

    User-agent: tapp
    Disallow: /only-for-us
  `);
  assert.equal(robotsAllows(groups, "/private/secret", "googlebot"), false);
  assert.equal(robotsAllows(groups, "/private/ok/page", "googlebot"), true);
  assert.equal(robotsAllows(groups, "/tmp/x.html", "googlebot"), false);
  assert.equal(robotsAllows(groups, "/tmp/x.htmlx", "googlebot"), true);
  assert.equal(robotsAllows(groups, "/public", "googlebot"), true);
  // our own group replaces the wildcard group entirely, as the standard says
  assert.equal(robotsAllows(groups, "/only-for-us", "tapp"), false);
  assert.equal(robotsAllows(groups, "/private/secret", "tapp"), true);
  assert.equal(robotsAllows([], "/anything"), true);
});

test("the same defect on six pages is one issue with six pages", () => {
  const f = (screen, type, target, severity = "medium") => ({ type, target, severity, title: `${type} ${target}`, screen });
  const issues = dedupeSiteIssues([
    f("/", "broken_link", "/menu-old"), f("/about", "broken_link", "/menu-old"), f("/contact", "broken_link", "/menu-old"),
    f("/", "no_viewport_meta", "meta[name=viewport]", "low"), f("/about", "no_viewport_meta", "meta[name=viewport]", "low"),
    f("/pricing", "broken_link", "/other", "high"),
  ]);
  assert.equal(issues.length, 3);
  assert.equal(issues[0].target, "/other", "ordered by severity first");
  assert.deepEqual(issues[1].pages, ["/", "/about", "/contact"]);
  assert.equal(issues[1].occurrences, 3);
  assert.equal(issues[2].type, "no_viewport_meta");
});

test("audit capture ids sort by time and read as web captures", () => {
  const id = auditCaptureId(new Date(2026, 9, 1, 9, 5, 7));
  assert.equal(id, "web-audit-20261001-090507");
  assert.ok(id.startsWith("web-"), "report.html recovery keys the platform off the id prefix");
});

test("one page: broken image, 404 asset, dead links, a page wider than its viewport — and nothing clicked", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const { server, base } = await serveSite();
  const home = path.join(os.tmpdir(), `tapp-audit-${process.pid}`);
  try {
    const { auditWebPage } = await import("../mcp-server/src/web-explorer.js");
    const result = await auditWebPage({ url: `${base}/`, capturesDir: path.join(home, "captures") });
    const titles = result.findings.map((f) => `${f.type}: ${f.title}`).join("\n");
    assert.match(titles, /broken_image: Image failed to load: \/img\/hero\.jpg/, titles);
    assert.match(titles, /missing_asset: 404 asset: \/img\/hero\.jpg/, titles);
    assert.match(titles, /missing_asset: 404 asset: \/styles\/missing\.css/, titles);
    assert.doesNotMatch(titles, /broken_image: .*(px\.gif|t\.asp)/, "tracking pixels are not broken pictures");
    assert.match(titles, /broken_link: Link “Pricing” → \/pricing answers 404/, titles);
    assert.doesNotMatch(titles, /Services|About us|Instagram|Get a quote/, "working links, off-site links and a wired button are never accused");
    assert.deepEqual(result.linksChecked, { total: 3, checked: 3 });
    assert.ok(result.checkedFor.length && result.notChecked.length, "an audit states its own scope");

    assert.ok(result.capture?.path && fs.existsSync(result.capture.path), "a capture directory was written");
    const files = fs.readdirSync(result.capture.path);
    assert.ok(files.some((f) => /^state_1_.*\.png$/.test(f)), `a page screenshot in explore layout: ${files}`);
    assert.ok(files.includes("ocqa-markers.txt") && files.includes("report.html") && files.includes("report.json") && files.includes("audit.json"), `${files}`);
    const image = result.findings.find((f) => f.type === "broken_image");
    assert.ok(image.evidence && files.includes(image.evidence), "the broken image got an element-scoped evidence shot");
    const markers = fs.readFileSync(path.join(result.capture.path, "ocqa-markers.txt"), "utf8");
    assert.match(markers, /^OCQA_CONTEXT:.*"readOnly":true/m);
    assert.match(markers, /^OCQA_STATE:.*"screen":"\/"/m);
    assert.match(markers, /^OCQA_ISSUE:.*"type":"broken_link"/m);
    assert.match(markers, /^OCQA_COMPLETE:.*"actions":0.*"stop":"audit-complete"/m);
    assert.doesNotMatch(markers, /^OCQA_ACTION:/m, "an audit performs no actions");
    const report = JSON.parse(fs.readFileSync(path.join(result.capture.path, "report.json"), "utf8"));
    assert.equal(report.kind, "tapp-structural-audit");
    assert.equal(report.inconclusive, false, "the exploration coverage floor does not apply to an audit");
    assert.match(report.headline, /without clicking anything/);
    assert.ok(report.findings.some((f) => f.type === "broken_link" && f.url), "report.json carries the findings with their page url");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("crawl: follows same-origin links breadth-first, honours robots.txt, one capture for the whole site", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const { server, base } = await serveSite();
  const home = path.join(os.tmpdir(), `tapp-audit-site-${process.pid}`);
  try {
    const { auditWebSite } = await import("../mcp-server/src/web-explorer.js");
    const visited = [];
    const result = await auditWebSite({ url: `${base}/`, pages: 5, delayMs: 0, capturesDir: path.join(home, "captures"), onPage: (p) => visited.push(new URL(p.url).pathname) });
    assert.equal(result.pagesAudited, 2, JSON.stringify(visited));
    assert.deepEqual(visited, ["/", "/services"]);
    assert.deepEqual(result.robotsBlocked, [`${base}/about`]);
    const services = result.pages[1];
    const titles = services.findings.map((f) => `${f.type}: ${f.title}`).join("\n");
    assert.match(titles, /horizontal_overflow: Page is \d+px wider/, titles);
    assert.match(titles, /anchor_missing: In-page link “Book now” points at #book/, titles);
    assert.ok(result.findingCounts.total >= 5, JSON.stringify(result.findingCounts));
    const files = fs.readdirSync(result.capture.path);
    assert.ok(files.some((f) => /^state_1_/.test(f)) && files.some((f) => /^state_2_services\.png$/.test(f)), `${files}`);
    const html = fs.readFileSync(path.join(result.capture.path, "report.html"), "utf8");
    assert.match(html, /Read-only audit|without clicking anything/);
    // The third kind: what an assistant acting for a customer meets. robots.txt turns one away,
    // no page carries schema.org data — and none of it is a defect or counted as one.
    const forAssistants = result.forAssistants.map((f) => `${f.type}: ${f.title}`).join("\n");
    assert.match(forAssistants, /robots_keeps_out: robots\.txt tells 1 assistant acting for a person to stay out \(ChatGPT-User\)/, forAssistants);
    assert.match(forAssistants, /no_structured_data: The homepage does not label what this business is/, forAssistants);
    assert.equal(result.forAssistants.find((f) => f.type === "no_structured_data").pages.length, 2, "one line for the site, with the pages it is true of");
    assert.equal(result.forAssistantsCount, result.forAssistants.length);
    assert.ok(result.forAssistants.every((f) => f.category === "agent"));
    assert.ok(!result.issues.some((f) => f.category === "agent"), "never merged into the defect list");
    assert.equal(result.findingCounts.total, result.pages.reduce((n, p) => n + p.findings.length, 0), "or into the defect count");
    assert.ok(result.pages.every((p) => !p.findings.some((f) => f.category === "agent")));
    assert.ok(result.checkedFor.some((line) => /what an assistant acting for a customer meets/.test(line)), result.checkedFor.join("\n"));
    assert.ok(result.notChecked.some((line) => /finish a purchase/.test(line)), result.notChecked.join("\n"));
    assert.match(html, /robots_keeps_out|stay out/, "and it is in the evidence page too");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// Reported from a first tapp use on a Jetson, 2026-12-06: `look --tree --json` on a
// JavaScript-rendered page returned six controls and not one word of the page, so the agent
// could not read or check anything it said. The tree is right to carry only what you can act
// on — flows, the UI map and the Studio all read it that way — so the words are their own
// question: `look --text`.
test("a page's words are their own question, and the tree stays the things you can act on", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const http = await import("node:http");
  // Drawn by JavaScript, the way the reported page was: `curl` would see none of this.
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>Harnesses</title><body><div id="app"></div><script>
      document.getElementById("app").innerHTML =
        '<h1>A bunch of robot harnesses</h1>' +
        '<p>This is a summary of 29 LLM harnesses for robot manipulation.</p>' +
        '<h2>Robot-use agents</h2><p>The model acts on the robot at runtime.</p>' +
        '<p hidden>A paragraph nobody can see.</p>' +
        '<a href="/more">Read more</a><button>Add alt text</button>';
    </script></body>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}/`;
  try {
    const { inspectWebPage } = await import("../mcp-server/src/web-explorer.js");

    // --tree: unchanged. Only what can be acted on, and none of the prose.
    const tree = await inspectWebPage({ url: base, screenshot: false });
    assert.deepEqual(tree.elements.map((element) => element.label), ["Read more", "Add alt text"]);
    assert.equal(tree.text, undefined, "the tree does not grow a text field");

    // --text: what the page says, with its headings and their levels.
    const read = await inspectWebPage({ url: base, screenshot: false, text: true });
    assert.match(read.text, /A bunch of robot harnesses/);
    assert.match(read.text, /summary of 29 LLM harnesses/);
    assert.match(read.text, /The model acts on the robot at runtime\./, "text drawn by JavaScript, which is the whole point");
    assert.doesNotMatch(read.text, /nobody can see/, "innerText is what a person sees, not what the DOM holds");
    assert.deepEqual(read.headings, [{ level: 1, text: "A bunch of robot harnesses" }, { level: 2, text: "Robot-use agents" }]);
    assert.equal(read.textTruncated, false);
    assert.deepEqual(read.elements.map((element) => element.label), ["Read more", "Add alt text"], "and asking for text changes nothing about the controls");

    // Long pages are cut, and say so rather than pretending to be whole.
    const { readPageText } = await import("../mcp-server/src/web-explorer.js");
    const page = { evaluate: async () => ({ text: "x".repeat(50), headings: [] }) };
    const short = await readPageText(page, { limit: 10 });
    assert.equal(short.text.length, 10);
    assert.equal(short.truncated, true);
  } finally { server.close(); }
});

test("a browser build that is not the one tapp's Playwright pins says what actually fixes it", async () => {
  const { MISSING_BROWSER, missingBrowserMessage } = await import("../mcp-server/src/web-explorer.js");
  // Playwright's own words when another Playwright installed a different build (Jetson, 2026-12-06).
  const real = "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chromium_headless_shell-1248/chrome-linux/headless_shell\nPlease run the following command to download new browsers:\n    npx playwright install";
  assert.ok(MISSING_BROWSER.test(real));
  const said = missingBrowserMessage(real);
  assert.match(said, /chromium_headless_shell-1248/, "it names the build that is actually wanted");
  assert.match(said, /doctor --fix/, "and the one command that installs that build");
  assert.match(said, /can install the wrong one/, "and warns off the advice that caused this");
  assert.ok(!MISSING_BROWSER.test("net::ERR_CONNECTION_REFUSED at http://localhost:3000"), "an unrelated failure is left alone");
});

// A page that loads as you scroll showed only its first screen: the agent that reported this
// saw six controls on a page with eighty (2026-12-06). `--scroll` drives the page's own
// scrolling container, and says so when it stopped before the page did.
test("a page that loads as you scroll is read whole, or says it was not", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const http = await import("node:http");
  // Twenty more buttons appear each time the inner container is scrolled to its end — the
  // window never scrolls at all, which is what breaks a naive window-scroll.
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>Feed</title><body style="margin:0;overflow:hidden">
      <div id="scroller" style="height:300px;overflow-y:scroll">
        <div id="items"></div>
      </div>
      <script>
        let batch = 0;
        const items = document.getElementById("items"), scroller = document.getElementById("scroller");
        function add() {
          if (batch >= 3) return;                      // settles after three batches
          batch += 1;
          for (let i = 0; i < 20; i += 1) {
            const b = document.createElement("button");
            b.textContent = "Item " + (batch * 100 + i);
            b.style.display = "block"; b.style.height = "30px";
            items.appendChild(b);
          }
        }
        add();
        scroller.addEventListener("scroll", () => {
          if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 5) add();
        });
      </script></body>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    const { inspectWebPage } = await import("../mcp-server/src/web-explorer.js");
    const first = await inspectWebPage({ url, screenshot: false });
    assert.equal(first.scrolled, undefined, "no scrolling unless it was asked for");
    const firstCount = first.elements.length;

    const whole = await inspectWebPage({ url, screenshot: false, scroll: true });
    assert.ok(whole.elements.length > firstCount, `scrolling found more than the first screen (${firstCount} → ${whole.elements.length})`);
    assert.equal(whole.scrolled.complete, true, "and it stopped because the page stopped growing");
    assert.equal(whole.scrolled.stoppedBy, "settled");

    // An endless page must never be reported as read whole.
    const { scrollUntilSettled } = await import("../mcp-server/src/web-explorer.js");
    let taller = 0;
    const endless = { evaluate: async () => (taller += 1000), waitForTimeout: async () => {}, waitForLoadState: async () => {} };
    const bounded = await scrollUntilSettled(endless, { maxScrolls: 3, settleMs: 0 });
    assert.deepEqual(bounded, { passes: 3, complete: false, stoppedBy: "max-scrolls" });
  } finally { server.close(); }
});

// MCP had no web target at all: `tapp_look` took a bundle id or a capture, so an agent on
// Cursor or Copilot could not look at one page the way the CLI can (2026-12-06).
test("the MCP look tool answers for a web page the same three ways the CLI does", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const http = await import("node:http");
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end('<!doctype html><title>Acme</title><body><h1>Acme Shop</h1><p>We sell good mugs.</p><button>Buy now</button></body>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    const { routePublicTool } = await import("../mcp-server/src/index.js");

    const said = await routePublicTool("tapp_look", { url, text: true });
    assert.match(said.content[0].text, /We sell good mugs/);
    assert.match(said.structuredContent.text, /We sell good mugs/);
    assert.deepEqual(said.structuredContent.headings, [{ level: 1, text: "Acme Shop" }]);
    assert.equal(said.structuredContent.elements, undefined, "asking what it says does not also list controls");

    const acted = await routePublicTool("tapp_look", { url, tree: true });
    assert.ok(acted.structuredContent.elements.some((element) => element.label === "Buy now"));
    assert.equal(acted.structuredContent.text, undefined, "and the tree carries no prose, here either");

    const seen = await routePublicTool("tapp_look", { url });
    assert.equal(seen.content.at(-1).type, "image", "a plain look is still the picture");

    const refused = await routePublicTool("tapp_look", { url: "not-a-url" });
    assert.match(refused.content[0].text, /valid http\(s\) URL|Web inspection/i);

    // A live site passed in a field tapp_look does not have is refused with the right field named,
    // never answered with a photograph of whatever simulator is booted (a real run, 2026-12-08).
    const misnamed = await routePublicTool("tapp_look", { target: url, text: true });
    assert.equal(misnamed.isError, true);
    assert.match(misnamed.content[0].text, /as `url`, not `target`/);
  } finally { server.close(); }
});

// A session `screenshot` on the web returned the element list again, so an agent that walked a
// broken booking form never saw it — and neither did the owner watching (a real run, 2026-12-08).
test("a web session screenshot is a picture of the page", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const http = await import("node:http");
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end('<!doctype html><title>Acme</title><body><h1>Acme Shop</h1><button>Buy now</button></body>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const { routePublicTool } = await import("../mcp-server/src/index.js");
  try {
    const started = await routePublicTool("tapp_session", { action: "start", url });
    assert.notEqual(started.isError, true, started.content?.[0]?.text);
    const shot = await routePublicTool("tapp_session", { action: "screenshot" });
    const image = shot.content.find((part) => part.type === "image");
    assert.ok(image, "the screenshot carries a picture");
    assert.equal(image.mimeType, "image/jpeg");
    assert.ok(Buffer.from(image.data, "base64").length > 1000);
    const tree = await routePublicTool("tapp_session", { action: "tree" });
    assert.equal(tree.content.some((part) => part.type === "image"), false, "only a screenshot carries a picture");
  } finally {
    await routePublicTool("tapp_session", { action: "end" }).catch(() => {});
    server.close();
  }
});

// A site audit's summary is read in five seconds. Thirty contrast ratios and one line of
// unfinished copy are not peers, and before TM-1416 they were printed as one undifferentiated
// count — which is how an eight-page audit of a real site read as "36 things" and said nothing.
test("presentation lint is counted apart from the observations a person would act on", () => {
  const observations = [
    { type: "low_contrast", title: "Hard to read: “Solutions” is 3.8:1" },
    { type: "tiny_tap_target", title: "On a phone, “npm” is 28×21px" },
    { type: "tiny_text", title: "Very small text (11px)" },
    { type: "placeholder_copy", title: "Unfinished copy on the page: “Coming soon”" },
    { type: "clipped_text", title: "On a phone, text is cut off" },
  ];
  const { notable, lint } = splitObservations(observations);
  assert.deepEqual(notable.map((o) => o.type), ["placeholder_copy", "clipped_text"]);
  assert.deepEqual(lint.map((o) => o.type), ["low_contrast", "tiny_tap_target", "tiny_text"]);
  assert.equal(notable.length + lint.length, observations.length, "every observation lands on one side");
});

test("splitObservations survives the shapes a caller can actually hand it", () => {
  assert.deepEqual(splitObservations(), { notable: [], lint: [] });
  assert.deepEqual(splitObservations([]), { notable: [], lint: [] });
  // An entry with no type is not lint, and must not be dropped on the floor.
  const { notable, lint } = splitObservations([null, { title: "no type" }]);
  assert.equal(notable.length, 2);
  assert.equal(lint.length, 0);
});

test("watching an audit reports each page as it happens and changes nothing about the result", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const { server, base } = await serveSite({ homeExtra: `
    <h1 style="width: 100%">Plumbing</h1>
    <div style="opacity: 0"><a href="/invisible">Hidden link</a></div>
    <a href="/below" style="position:absolute;top:2000px">Below the viewport</a>
  ` });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-audit-watched-"));
  try {
    const { auditWebSite } = await import("../mcp-server/src/web-explorer.js");
    const run = (id, extra = {}) => auditWebSite({ url: `${base}/`, pages: 5, delayMs: 0, capturesDir: path.join(home, id), ...extra });
    const seen = [];
    const watched = await run("watched", { onLook: (event) => { seen.push(event); throw new Error("a broken watcher"); }, onPage: (_, n) => seen.push({ step: "done", page: n }) });
    assert.equal(seen[0].step, "start");
    const first = seen.filter((event) => event.page === 1).map((event) => event.step);
    assert.equal(first[0], "open");
    assert.ok(first.indexOf("see") < first.indexOf("controls") && first.indexOf("controls") < first.indexOf("done"), `the page is shown before it is finished: ${first}`);
    const sight = seen.find((event) => event.step === "see" && event.boxes.length);
    assert.ok(fs.statSync(sight.file).size > 0);
    assert.equal(sight.boxes.length, 1);
    assert.ok(sight.boxes[0].w < 0.3, "the heading outlines its text rather than its full-width container");
    assert.ok(sight.boxes.every((box) => box.x >= 0 && box.y >= 0 && box.x + box.w <= 1.001 && box.y + box.h <= 1.001), "places are fractions of the picture");
    const controls = seen.find((event) => event.step === "controls" && event.count);
    assert.equal(controls.boxes.length, 5, "four visible links and a button");
    const links = seen.filter((event) => event.step === "links" && event.page === 1);
    assert.equal(links[0].done, 0);
    assert.deepEqual(links[0].boxes, controls.boxes.slice(0, 1), "the link stage starts on the first target");
    assert.equal(links.at(-1).done, links.at(-1).total);
    assert.deepEqual(links.slice(1).flatMap((event) => event.boxes).sort((a, b) => a.x - b.x), controls.boxes.slice(0, 3), "only checked links with visible targets have outlines");
    assert.deepEqual(seen.find((event) => event.step === "pictures").boxes, []);
    const plain = await run("plain");
    const gist = (result) => result.pages.map((page) => [new URL(page.url).pathname, page.findings.map((f) => `${f.type} ${f.title}`), page.controlsExamined]);
    assert.deepEqual(gist(watched), gist(plain));
    assert.ok(!fs.readdirSync(plain.capture.path).some((name) => name.startsWith("look_")), "nobody watching, nothing extra taken");
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the scan's pictures show the page, not the pop-up in front of it, and nothing is pressed", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const { chromium } = await import("playwright");
  const { default: http } = await import("node:http");
  // One pop-up on arrival, and a second that waits, on every page. Red is pop-up, green is the site.
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><html><head><title>Harbour</title><meta name="viewport" content="width=device-width"></head><body style="margin:0;background:#00aa00;overflow:hidden">
      <main><h1>Harbour Books</h1>${"<p>Second-hand books bought and sold on the quay.</p>".repeat(20)}<a href="/two">Opening hours</a></main>
      <div id="loc" role="dialog" style="position:fixed;inset:0;background:#ff0000;z-index:99"><h2>Find a shop closer to you</h2><button onclick="fetch('/pressed')">Use my location</button><button onclick="fetch('/pressed')">Not now</button></div>
      <script>setTimeout(() => { const d = document.createElement("div"); d.style.cssText = "position:fixed;inset:0;background:#ff0000;z-index:100"; d.innerHTML = "<h2>10% off</h2><button onclick=\\"fetch('/pressed')\\">No thanks</button>"; document.body.append(d); }, 900)</script></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-audit-popup-"));
  const browser = await chromium.launch();
  try {
    const { auditWebSite } = await import("../mcp-server/src/web-audit.js");
    const looks = [];
    const result = await auditWebSite({ url: `http://127.0.0.1:${server.address().port}/`, pages: 2, delayMs: 0, capturesDir: home, onLook: (event) => { if (event.file) looks.push(event.file); } });
    const reader = await browser.newPage();
    const corner = async (file) => reader.evaluate(async (src) => {
      const img = new Image(); img.src = src; await img.decode();
      const canvas = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
      const ctx = canvas.getContext("2d"); ctx.drawImage(img, 0, 0);
      const [r, g] = ctx.getImageData(img.width - 30, 500, 1, 1).data;
      return r > g ? "pop-up" : "page";
    }, `data:image/${file.endsWith("png") ? "png" : "jpeg"};base64,${fs.readFileSync(file).toString("base64")}`);
    assert.equal(result.pages.length, 2);
    for (const page of result.pages) {
      assert.equal(await corner(page.frame), "page", "what the model is shown");
      assert.equal(await corner(page.screenshot), "page", "what the report keeps");
      assert.doesNotMatch(page.pageDigest.text, /closer to you/);
      assert.equal(page.pageDigest.popup.says, "Find a shop closer to you", "the model is still told a visitor meets it");
    }
    for (const file of new Set(looks)) assert.equal(await corner(file), "page", "what the owner watches");
    const reported = result.observations.filter((o) => o.type === "blocking_overlay");
    assert.equal(reported.length, 1);
    assert.match(reported[0].title, /covers the whole screen when the page opens: “Find a shop closer to you” \(its way out is “Not now”\)/);
    assert.equal(await corner(path.join(result.capture.path, reported[0].evidence)), "pop-up", "its own picture is the proof");
    assert.ok(!asked.some((line) => line.includes("/pressed")), "nothing on the site was pressed");
    assert.ok(result.notChecked.some((line) => /pop-up/.test(line)));
  } finally {
    await browser.close(); server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Studio can plan from public text at a browser check without auditing the check itself", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const { auditWebSite } = await import("../mcp-server/src/web-audit.js");
  const { createServer } = await import("node:http");
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === "/robots.txt") return res.end("User-agent: *\nDisallow: /hidden\n");
    if (req.url === "/widget") return res.end("OK");
    res.writeHead(403, { "content-type": "text/html", "cf-mitigated": "challenge" });
    res.end('<title>Browser check</title><h1>Still checking</h1><iframe src="/widget"></iframe>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-preview-"));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const calls = [];
  const steps = [];
  try {
    const result = await auditWebSite({
      url, pages: 4, timeoutMs: 1000, capturesDir: home, onLook: ({ step }) => steps.push(step),
      publicPreviewFetch: async (href, options) => {
        calls.push({ href, options });
        return { url, contentType: "text/html; charset=UTF-8", status: 200, text: `
          <title>Campus</title><body><p>Plan a visit to the campus and learn about all of our courses this summer.</p>
          <nav><a href="/apply">Admissions</a><a href="/visit">Visit campus</a>
          <a href="/hidden">Hidden</a><a href="/delete">Delete</a><a href="/other?token=xyz">Account</a>
          <a href="https://example.org/offsite">Elsewhere</a></nav>
          <script>fetch("/executed")</script><img src="${url}image"><iframe src="${url}embedded"></iframe>` };
      },
    });
    assert.deepEqual(steps, ["start", "open", "verification", "preview"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].href, url);
    assert.equal(calls[0].options.redirects, 0);
    assert.match(calls[0].options.headers["user-agent"], /^tapp-audit\//);
    assert.equal(result.publicPreview.vendor, "Cloudflare");
    assert.deepEqual(result.publicPreview.links.map((link) => link.label), ["Admissions", "Visit campus"]);
    assert.doesNotMatch(result.publicPreview.text, /Still checking|executed|xyz/);
    assert.ok(requests.every((path) => ["/robots.txt", "/", "/widget", "/favicon.ico"].includes(path)), requests);
    assert.equal(result.inconclusive, true);
    assert.equal(result.pagesAudited, 0);
    assert.deepEqual(result.pages, []);
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.forAssistants.map((f) => f.type), ["bot_check"]);
    assert.ok(fs.existsSync(path.join(result.capture.path, result.forAssistants[0].evidence)));
    const report = JSON.parse(fs.readFileSync(path.join(result.capture.path, "report.json"), "utf8"));
    assert.equal(report.inconclusive, true);
    assert.equal(report.stopReason, "bot-check");
    assert.equal(report.screensExplored, 0);
    assert.match(report.headline, /public page text/i);
    assert.doesNotMatch(fs.readFileSync(result.capture.report, "utf8"), /nothing (technically )?broken/i);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("automatic verification can clear, but denials, restricted URLs and more checks never become a preview", browserTest, async (t) => {
  if (!(await playwrightOrSkip(t))) return;
  const { auditWebSite } = await import("../mcp-server/src/web-audit.js");
  const { createServer } = await import("node:http");
  let automatic = 0;
  const server = createServer((req, res) => {
    if (req.url === "/robots.txt") return res.end("User-agent: *\nDisallow: /private\n");
    if (req.url === "/ordinary") { res.writeHead(403); return res.end("Forbidden"); }
    if (req.url === "/automatic" && ++automatic > 1) {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<title>Real page</title><h1>Admissions</h1>");
    }
    res.writeHead(req.url === "/automatic" ? 503 : 403, { "content-type": "text/html" });
    res.end("<title>Just a moment...</title>Checking your browser. Cloudflare" +
      (req.url === "/automatic" ? "<script>setTimeout(() => location.reload(), 100)</script>" : ""));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const previews = [];
  const run = (route, extra = {}) => auditWebSite({ url: base + route, timeoutMs: 1000, publicPreviewFetch: async (url) => {
    previews.push(url);
    return { url, contentType: "text/html", status: 200, text: "<title>Just a moment...</title>Checking your browser. Cloudflare".repeat(5) };
  }, ...extra });
  try {
    const result = await run("/automatic");
    assert.equal(result.pages[0].title, "Real page");
    assert.equal(result.forAssistants.some((f) => f.type === "bot_check"), false);
    assert.equal(result.issues.some((f) => f.type === "network_error"), false);
    await assert.rejects(run("/ordinary"), /Could not open .*HTTP 403$/);
    await assert.rejects(run("/private"), /Cloudflare.*staging/);
    await assert.rejects(run("/confirm"), /Cloudflare.*staging/);
    await assert.rejects(run("/passive", { observationOnly: true }), /Cloudflare.*staging/);
    await assert.rejects(run("/standard", { publicPreviewFetch: null }), /Cloudflare.*staging/);
    assert.deepEqual(previews, []);
    await assert.rejects(run("/check"), /Cloudflare.*staging/);
    assert.deepEqual(previews, [base + "/check"]);
  } finally {
    server.close();
  }
});
