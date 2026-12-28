// The corpus of what a tap can do. tapp judges a control by what it sees after pressing it, and most
// things a control can do leave the page looking the same. Each row is a page with one control
// called "Go", and what tapp must say about it. When tapp is wrong about a real site, add the row
// first, watch it fail, then fix mcp-server/src/web-tap-effects.js.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { exploreWeb, loadPlaywright } from "../mcp-server/src/web-explorer.js";
import { actOnWebPage } from "../mcp-server/src/web-session.js";
import { runHostedCustomerVisit } from "../mcp-server/src/customer-visit.js";
import { sameSite } from "../mcp-server/src/web-tap-effects.js";

const listen = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://localhost:${server.address().port}/`, close: () => { server.closeAllConnections(); server.close(); } };
};

const go = (js) => `<button onclick="${js}">Go</button>`;
const NOTHING = /saw no effect/;

// name: [page, what tapp must say, what it must not say]
const CORPUS = {
  // Leaves for an app
  "app link (Slack)": [`<a href="slack://channel?team=T1&id=C1">Go</a>`, /opens Slack \(slack:\/\/channel/],
  "app opened from script": [go("location.href='slack://open'"), /opens Slack/],
  "app opened through a hidden iframe (Zoom)": [go("var f=document.createElement('iframe');f.hidden=true;f.src='zoommtg://zoom.us/join';document.body.append(f)"), /opens Zoom/],
  "app link with target=_blank": [`<a href="slack://open" target="_blank">Go</a>`, /opens Slack/],
  "app opened with window.open": [go("window.open('vscode://file/x')"), /opens VS Code/],
  "Android intent link": [`<a href="intent://scan/#Intent;scheme=zxing;end">Go</a>`, /opens an Android app/],
  "app nobody has heard of": [`<a href="acmecrm://lead/4">Go</a>`, /an app that handles acmecrm: links/],
  "App Store link": [`<a href="itms-apps://apple.com/app/id1">Go</a>`, /opens App Store/],
  "calendar subscription": [`<a href="webcal://example.test/c.ics">Go</a>`, /visitor's calendar app/],
  "email link": [`<a href="mailto:hi@example.test">Go</a>`, /visitor's email app/],
  "phone link": [`<a href="tel:+15550100">Go</a>`, /visitor's phone app/],
  "'Opening Slack…' page in a new tab": [`<a href="/launch" target="_blank">Go</a>`, /new tab: "Launching Slack"[\s\S]*opens Slack/],
  "'Opening Slack…' page in this tab": [`<a href="/launch">Go</a>`, /opens Slack/],
  // Opens another tab
  "new tab": [`<a href="/other" target="_blank" rel="noreferrer noopener">Go</a>`, /new tab: "Other"/],
  "new tab after a delay": [go("setTimeout(()=>window.open('/other'),1500)"), /new tab: "Other"/],
  "form that submits into a new tab": [`<form action="/other" target="_blank"><button>Go</button></form>`, /new tab: "Other"/],
  "new tab the page writes itself": [go("var w=window.open('');w.document.write('<title>Receipt</title>Paid');w.document.close()"), /new tab: "Receipt"/],
  "new tab showing a generated file": [go("window.open(window.URL.createObjectURL(new Blob(['hello'],{type:'text/plain'})))"), /new tab/],
  "new tab that closes itself": [go("var w=window.open('/other');setTimeout(()=>w.close(),150)"), /closed itself/],
  "new tab that is a 404": [`<a href="/gone" target="_blank">Go</a>`, /HTTP 404: the control works and its destination is broken/],
  "new tab that blocks robots": [`<a href="/guarded" target="_blank">Go</a>`, /bot protection, not a broken link/],
  // Hands over to the browser or device
  "PDF in a new tab": [`<a href="/doc.pdf" target="_blank">Go</a>`, /download: doc\.pdf|new tab/],
  "generated download": [go("var a=document.createElement('a');a.href=window.URL.createObjectURL(new Blob(['x']));a.download='r.csv';a.click()"), /download: r\.csv/],
  "copy": [go("navigator.clipboard.writeText('SAVE20').catch(()=>{})"), /copied “SAVE20”/],
  "copy, the old way": [`<input id="i" value="CODE9">${go("i.select();document.execCommand('copy')")}`, /copied “CODE9”/],
  "share sheet": [go("navigator.share&&navigator.share({title:'t',url:'/x'}).catch(()=>{})"), /share sheet/],
  "print": [go("window.print()"), /print dialog/],
  "file picker": [`<input type="file" id="f" hidden>${go("f.click()")}`, /file picker/],
  "alert": [go("alert('Saved your spot')"), /alert dialog: “Saved your spot”/],
  "confirm": [go("if(confirm('Delete this list?'))document.body.append('deleted')"), /confirm dialog: “Delete this list\?”.*answered Cancel/],
  "prompt": [go("prompt('Name your list')"), /prompt dialog: “Name your list”/],
  "notification permission": [go("Notification.requestPermission()"), /asked the browser for notifications/],
  "location permission": [go("navigator.geolocation.getCurrentPosition(()=>{},()=>{})"), /asked the browser for location/],
  "passkey": [go("navigator.credentials.get({publicKey:{challenge:new Uint8Array(16)}}).catch(()=>{})"), /passkey/],
  "full screen": [go("document.body.requestFullscreen()"), /full screen/],
  "plays a sound": [`<audio id="a" src="/beep.wav"></audio>${go("a.play().catch(()=>{})")}`, /playing audio/],
  "browser's own required-field message": [`<form><input name="e" aria-label="Email" required><button>Go</button></form>`, /own message on Email: “Please fill out this field/, NOTHING],
  // Happens here, easy to miss
  "message that disappears": [go("var d=document.createElement('p');d.textContent='Link copied!';document.body.append(d);setTimeout(()=>d.remove(),200)"), /went away: “Link copied!”/],
  "answer that comes late": [go("setTimeout(()=>{out.textContent='Your quote is ready'},2000)") + `<p id="out"></p>`, /Your quote is ready/],
  "a number goes up": [`<p>Cart <b id="n">0</b></p>${go("n.textContent=+n.textContent+1")}`, /page changed after the tap/, NOTHING],
  "pressed state only": [`<button aria-pressed="false" onclick="this.setAttribute('aria-pressed','true')">Go</button>`, /page changed after the tap/],
  "change inside an iframe": [`<iframe srcdoc="<p id=p>before</p>" id="fr"></iframe>${go("fr.contentDocument.getElementById('p').textContent='after'")}`, /“after”/],
  "change inside a web component": [`<div id="h"></div><script>h.attachShadow({mode:'open'}).innerHTML='<p>before</p>'</script>${go("h.shadowRoot.innerHTML='<p>after</p>'")}`, /page changed after the tap/],
  "dark mode": [go("document.documentElement.classList.toggle('dark')"), /look of the whole page/],
  "scrolls to a section": [`<a href="#s">Go</a><div style="height:3000px"></div><h2 id="s">Section</h2>`, /scrolled the page/],
  "reload": [go("location.reload()"), /same page again/],
  "saves and says nothing": [go("fetch('/save',{method:'POST'})"), /sent POST \/save \(HTTP 200\).*missing confirmation/],
  "fails and says nothing": [go("fetch('/fail',{method:'POST'})"), /sent POST \/fail \(HTTP 500\).*failed silently/],
  // Really is broken, or tapp cannot tell. These must not be excused.
  "handler that crashes": [go("nope.x()"), /code failed: .*nope is not defined/],
  "disabled": [`<button disabled>Go</button>`, /^disabled$/],
  "aria-disabled": [`<button aria-disabled="true">Go</button>`, /^disabled$/],
  "dead button": [`<button>Go</button>`, NOTHING],
  "dead # link": [`<a href="#">Go</a>`, NOTHING],
  "dead javascript: link": [`<a href="javascript:void(0)">Go</a>`, NOTHING],
  "dead button beside a clock": [`<p>Now <b id="t">1</b></p><script>setInterval(()=>t.textContent=Date.now(),100)</script><button>Go</button>`, NOTHING],
  "draws on a canvas (cannot be read, must say so)": [`<canvas id="c" width="50" height="50"></canvas>${go("c.getContext('2d').fillRect(0,0,50,50)")}`, /draws on a canvas/],
  "wants a double click (known gap: reads as no effect)": [`<button ondblclick="document.body.append('opened')">Go</button>`, NOTHING],
};

test("tap corpus: tapp says what each kind of control did", async (t) => {
  const pages = Object.values(CORPUS).map(([html]) => html);
  const site = await listen((req, res) => {
    if (req.url === "/fail") { res.statusCode = 500; return res.end(); }
    if (req.url === "/save") return res.end("{}");
    if (req.url === "/doc.pdf") { res.setHeader("content-type", "application/pdf"); return res.end("%PDF-1.4\n%%EOF"); }
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/gone") res.statusCode = 404;
    if (req.url === "/guarded") res.statusCode = 403;
    if (req.url === "/launch") return res.end("<title>Launching Slack</title><h1>Opening Slack…</h1><script>location.href='slack://open'</script>");
    const index = req.url.match(/^\/c\/(\d+)/)?.[1];
    res.end(index === undefined ? "<title>Other</title><p>other</p>" : `<title>Home</title><h1>Home</h1>${pages[index]}`);
  });
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch();
  try {
    await Promise.all(Object.entries(CORPUS).map(([name, [, want, not]], index) => t.test(name, { concurrency: true }, async () => {
      const context = await browser.newContext({ hasTouch: true, isMobile: true });
      try {
        const page = await context.newPage();
        await page.goto(`${site.url}c/${index}`);
        const out = await actOnWebPage(page, { action: "tap", id: "Go" });
        const said = out.status === "ok" ? out.effect || "(nothing said)" : out.status;
        assert.match(said, want);
        if (not) assert.doesNotMatch(said, not);
        assert.equal(page.listenerCount("popup") + page.listenerCount("dialog"), 0, "watchers are detached");
      } finally { await context.close(); }
    })));
  } finally { await browser.close(); site.close(); }
});

test("exploration does not call a button dead because its effect is off the page", async () => {
  // Delegated handlers: the button itself has no listener, so only its effect can clear it.
  const site = await listen((_req, res) => { res.setHeader("content-type", "text/html"); res.end(`<title>Home</title><h1>Home</h1>
    <button data-a="slack">Open in Slack</button><button data-a="copy">Copy code</button><button data-a="ask">Leave team</button><button data-a="tab">Open calendar</button><button>Broken one</button>
    <script>document.addEventListener("click",(e)=>({slack:()=>location.href="slack://open",copy:()=>navigator.clipboard.writeText("A1").catch(()=>{}),ask:()=>confirm("Leave?"),tab:()=>window.open("/x")})[e.target.dataset?.a]?.())</script>`); });
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-effects-explore-"));
  try {
    const run = await exploreWeb({ url: site.url, outDir, maxActions: 40, timeoutSec: 60 });
    const dead = fs.readFileSync(run.markersPath, "utf8").split("\n").filter((line) => line.includes("unresponsive_element")).map((line) => line.match(/Button \\"([^\\]+)/)?.[1]);
    assert.deepEqual(dead, ["Broken one"]);
  } finally { site.close(); fs.rmSync(outDir, { recursive: true, force: true }); }
});

async function sites() {
  const other = await listen((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/gone") res.statusCode = 404;
    if (req.url === "/guarded") res.statusCode = 403;
    res.end(req.url === "/gone" ? "<title>Missing</title><p>Not here</p>" : "<title>Community Calendar</title><h1>Upcoming meetups</h1>");
  });
  const site = await listen((req, res) => {
    if (req.url === "/file.csv") { res.setHeader("content-disposition", "attachment; filename=prices.csv"); return res.end("a,b"); }
    res.setHeader("content-type", "text/html");
    if (req.url === "/join") return res.end("<title>Join</title><h1>Join us</h1>");
    res.end(`<title>Home</title><h1>Home</h1>
      <a href="${other.url}community" target="_blank" rel="noreferrer noopener">Explore the Community</a>
      <a href="${other.url}community">Partner site</a>
      <a href="${other.url}gone" target="_blank">Old forum</a>
      <a href="${other.url}guarded" target="_blank">Guarded page</a>
      <a href="/join" target="_blank" rel="noopener">Join in a tab</a>
      <a href="mailto:hi@example.test">Write to us</a>
      <a href="/file.csv">Price list</a>
`);
  });
  return { site, other, close() { site.close(); other.close(); } };
}

test("a customer visit is told and shown what a new tab opened, and can come back from another site", async () => {
  const s = await sites();
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-link-out-"));
  const calls = [["tap", { target: "Explore the Community" }], ["tap", { target: "Partner site" }], ["open_url", { url: "/" }], ["tap", { target: "Join in a tab" }], ["finish", { summary: "Done." }]];
  const results = [];
  let turn = 0;
  const fetchImpl = async (_url, init) => {
    const last = JSON.parse(init.body).messages.at(-1).content;
    if (turn) results.push(last.find((part) => part.type === "tool_result").content);
    const [name, input] = calls[turn++];
    return { ok: true, status: 200, json: async () => ({ content: [{ type: "tool_use", id: `t${turn}`, name, input }] }) };
  };
  const frames = [];
  try {
    const out = await runHostedCustomerVisit({ url: s.site.url, persona: { name: "Maya", device: "iPhone 13" }, apiKey: "k", maxTurns: 8, runDir, fetchImpl, onFrame: (f) => frames.push(f.label) });
    const text = (i) => results[i].find((part) => part.type === "text").text;
    assert.match(text(0), /another site in a new tab: "Community Calendar"/);
    assert.match(text(0), /The new tab says: Upcoming meetups/);
    assert.match(text(0), /Screen: Home/);
    assert.equal(results[0].filter((part) => part.type === "image").length, 2, "the new tab and the original page");
    assert.ok(frames.some((label) => label.startsWith("New tab: ")), "the person watching sees the new tab");
    assert.match(text(1), /The link works and took you to another site/);
    assert.match(text(2), /Screen: Home/, "open_url('/') returns to the site under test, not the other one's home page");
    assert.match(text(3), /Screen: Join/, "another page of this site is followed into");
    assert.deepEqual(out.recordedSteps.at(-1), { open_url: `${s.site.url}join` }, "replay goes where the visit went");
  } finally { s.close(); fs.rmSync(runDir, { recursive: true, force: true }); }
});

test("www and http(s) are the same site; another host is not", () => {
  assert.equal(sameSite("https://acme.com/a", "https://www.acme.com/b"), true);
  assert.equal(sameSite("https://acme.com", "https://luma.com/acme"), false);
});
