import test from "node:test";
import assert from "node:assert/strict";

import http from "node:http";
import { chooseOverlayDismissal, detectBlockingOverlay, dismissBlockingOverlay, hidePopups, popupsInFront, showPopups } from "../mcp-server/src/web-popups.js";

const browserTest = { skip: process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1", timeout: 90_000 };

// The shapes that actually sit in front of real sites. A rule written for one of them (a big
// centred modal) missed five of these six when it was measured, and a crawler that cannot get
// past an overlay never meets the application at all.
const SHAPES = {
  "native <dialog>, which is position:absolute by default": {
    html: `<dialog open style="padding:20px"><p>Share your location to find coaches near you</p>
      <button>Allow Device Location</button><button>Not now</button></dialog>`,
    expect: "Not now",
  },
  "a fixed backdrop with the card absolutely placed inside it": {
    html: `<div style="position:fixed;inset:0;background:rgba(0,0,0,.5)"><div style="position:absolute;top:30%;left:30%;width:400px;padding:20px;background:#fff">
      <p>Share your location?</p><button>Allow Device Location</button><button>Not now</button></div></div>`,
    expect: "Not now",
  },
  "a small bottom sheet, far under half the viewport": {
    html: `<div style="position:fixed;bottom:0;left:0;width:360px;height:140px;background:#fff">
      <p>Use your location?</p><button>Allow</button><button>Not now</button></div>`,
    expect: "Not now",
  },
  "a cookie bar: full width, barely any height": {
    html: `<div style="position:fixed;bottom:0;left:0;right:0;height:64px;background:#222;color:#fff">
      We use cookies <button>Accept all</button><button>Reject all</button></div>`,
    expect: "Reject all",
  },
  "a corner toast whose only way out is a glyph": {
    html: `<div style="position:fixed;top:12px;right:12px;width:300px;height:80px;background:#fff">
      <span>Enable notifications?</span><button aria-label="Close">✕</button></div>`,
    expect: "✕",
  },
  "a way out that is phrased, not bare": {
    html: `<div style="position:fixed;inset:0;background:#fff"><p>Join our newsletter</p>
      <button>Subscribe</button><button>Not now, thanks</button></div>`,
    expect: "Not now, thanks",
  },
};

test("tapp gets past the pop-up shapes real sites use, and never by granting anything", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    for (const [shape, { html, expect }] of Object.entries(SHAPES)) {
      // The pop-up really closes when its way out is pressed; tapp checks that it did.
      await page.setContent(`<!doctype html><body style="margin:0"><main><h1>App</h1><button id="real">Real control</button></main><div id="pop">${html}</div>
        <script>pop.addEventListener("click", (e) => { if (e.target.closest("button")) { window.pressed = e.target.innerText; pop.remove(); } })</script></body>`);
      const dismissed = await dismissBlockingOverlay(page);
      assert.ok(dismissed, `${shape}: tapp found no way out`);
      assert.equal(dismissed.label, expect, `${shape}: pressed the wrong control`);
      assert.equal(await page.evaluate(() => window.pressed), expect, `${shape}: said one thing and pressed another`);
    }
  } finally { await browser.close(); }
});

test("a page with nothing in front of it is left alone", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    // A sticky header is lifted above the page and is not a pop-up: it offers no way out.
    await page.setContent(`<!doctype html><body><header style="position:sticky;top:0"><a href="/">Home</a></header>
      <main><h1>Shop</h1><button>Add to cart</button></main></body>`);
    assert.equal(await dismissBlockingOverlay(page), null, "a sticky header is not an overlay to escape");
  } finally { await browser.close(); }
});

test("the way out is the one that grants the least, and never the one that grants something", () => {
  assert.equal(chooseOverlayDismissal(["Allow Device Location", "Not now"]), "Not now");
  assert.equal(chooseOverlayDismissal(["Accept all", "Reject all", "Manage preferences"]), "Reject all");
  // Settings is not a way out: on two real sites it opened a bigger window (2026-12-28).
  assert.equal(chooseOverlayDismissal(["Accept all", "Manage preferences"]), null);
  assert.equal(chooseOverlayDismissal(["Subscribe", "Not now, thanks"]), "Not now, thanks");
  assert.equal(chooseOverlayDismissal(["Enable notifications", "Don't ask again"]), "Don't ask again");
  // Nothing here is a way out that does not also grant something, so tapp presses nothing.
  assert.equal(chooseOverlayDismissal(["Allow", "Accept", "Sign up", "Turn on"]), null);
  assert.equal(chooseOverlayDismissal([]), null);
  // Words met on real sites that contain "accept" or "allow" and grant nothing.
  assert.equal(chooseOverlayDismissal(["Accept all", "Accept only essential cookies"]), "Accept only essential cookies");
  assert.equal(chooseOverlayDismissal(["Accept", "Continue without accepting"]), "Continue without accepting");
  assert.equal(chooseOverlayDismissal(["Allow", "Don’t Allow"]), "Don’t Allow");
  assert.equal(chooseOverlayDismissal(["Alle akzeptieren", "Alle ablehnen"]), "Alle ablehnen");
  assert.equal(chooseOverlayDismissal(["Alle akzeptieren", "Nur notwendige akzeptieren"]), "Nur notwendige akzeptieren");
  assert.equal(chooseOverlayDismissal(["Accepter", "Continuer sans accepter"]), "Continuer sans accepter");
  assert.equal(chooseOverlayDismissal(["Alle akzeptieren", "Einstellungen"]), null);
  // …and words that begin well and grant everything.
  assert.equal(chooseOverlayDismissal(["Accept necessary and marketing cookies", "Allow all"]), null);
  assert.equal(chooseOverlayDismissal(["Skip to content", "Accept all"]), null);
});

// ---- Shapes measured on real sites on 2026-12-28, each of which beat the previous finder. ----

const PAGE = `<header style="position:fixed;top:0;left:0;right:0;height:70px;background:#eee;z-index:50"><nav><a href="/">Home</a> <a href="/a">Shop</a> <a href="/b">About</a> <a href="/c">Contact</a></nav></header>
  <main style="padding-top:80px"><h1>Harbour Books</h1>${"<p>Second-hand books, bought and sold on the quay since 1974. Open every day but Monday.</p>".repeat(30)}</main>`;
const MODAL = "position:fixed;inset:0;background:#000a;z-index:999";
const CARD = "position:absolute;top:25%;left:25%;width:50%;padding:24px;background:#fff";

async function onPage(t, run) {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  const server = http.createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(`<!doctype html><body style="margin:0">${decodeURIComponent(req.url.slice(2))}</body>`); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    // Another company's address, as far as the browser is concerned.
    const elsewhere = (html) => `http://localhost:${server.address().port}/?${encodeURIComponent(html)}`;
    await run({ page, elsewhere, open: (extra, body = PAGE) => page.setContent(`<!doctype html><body style="margin:0">${body}${extra}</body>`) });
  } finally { await browser.close(); server.close(); }
}
const covered = async (page) => (await popupsInFront(page)).reduce((sum, layer) => sum + layer.share, 0);

test("a site's own menu, sidebar, buy bar and chat button are not pop-ups", browserTest, (t) => onPage(t, async ({ page, open }) => {
  for (const [what, html] of Object.entries({
    "a fixed menu alone": "",
    "a side menu": `<aside style="position:fixed;top:0;left:0;bottom:0;width:240px;background:#ddd;z-index:60">${"<a href='/x'>Section</a><br>".repeat(8)}</aside>`,
    "a fixed buy bar": `<div style="position:fixed;bottom:0;left:0;right:0;height:80px;background:#fff;z-index:60"><b>£12</b> <button>Add to bag</button></div>`,
    "a chat button": `<div style="position:fixed;bottom:20px;right:20px;width:64px;height:64px;z-index:9999"><button>Chat</button></div>`,
    "a hero photo pinned behind the scroll": `<div style="position:fixed;top:70px;left:0;right:0;height:350px;background:#575;z-index:1">Community green space for growing food</div>`,
    "a page drawn inside one fixed shell": null,
  })) {
    if (html === null) await open("", `<div style="position:fixed;inset:0;overflow:auto;z-index:1">${PAGE}</div>`); else await open(html);
    assert.deepEqual((await popupsInFront(page)).map((l) => l.heading), [], what);
    assert.equal(await detectBlockingOverlay(page), null, what);
    await hidePopups(page);
    assert.ok(await page.getByText("Harbour Books").isVisible(), `${what}: the page itself was hidden`);
  }
}));

test("a way out past the twentieth control is still found, and hidden ones are not counted", browserTest, (t) => onPage(t, async ({ page, open }) => {
  await open(`<div id="c" role="dialog" style="position:fixed;left:20%;right:20%;bottom:5%;padding:24px;background:#fff;z-index:999"><h2>This website uses cookies</h2>
    <div style="display:none">${"<button>Reject</button>".repeat(60)}</div><button>Allow all</button><button onclick="window.choice='deny';c.remove()">Deny</button></div>`);
  assert.equal((await dismissBlockingOverlay(page))?.label, "Deny");
  assert.equal(await page.evaluate(() => window.choice), "deny");
}));

test("pop-ups in another site's frame and in a shadow root are seen and got past", browserTest, (t) => onPage(t, async ({ page, open, elsewhere }) => {
  await open(`<div id="f" style="${MODAL}"><iframe style="position:absolute;top:20%;left:30%;width:500px;height:300px;border:0;background:#fff" src="${elsewhere(`<h2>10% off</h2><button>Sign up</button><button onclick="parent.postMessage('bye','*')">No thanks</button>`)}"></iframe></div><script>onmessage=()=>f.remove()</script>`);
  await page.waitForTimeout(400);
  assert.equal((await dismissBlockingOverlay(page))?.label, "No thanks", "in a frame");
  assert.equal(await covered(page), 0);

  await open(`<div id="host"></div><script>const r=host.attachShadow({mode:"open"});r.innerHTML='<div style="${MODAL}"><div style="${CARD}"><h2>Join the list</h2><button>Subscribe</button><button aria-label="Close dialog">✕</button></div></div>';r.querySelector("[aria-label]").onclick=()=>host.remove()</script>`);
  assert.equal((await dismissBlockingOverlay(page))?.heading, "Join the list", "in a shadow root");
  assert.equal(await covered(page), 0);
}));

test("a see-through sheet is not a pop-up, and what is under it still is", browserTest, (t) => onPage(t, async ({ page, open }) => {
  const sheet = `<div style="position:fixed;inset:0;z-index:1000009999"><div></div></div><div style="position:fixed;inset:0;z-index:1000009998;opacity:0;background:#000">Loading</div>`;
  await open(sheet);
  assert.deepEqual(await popupsInFront(page), []);
  assert.equal(await dismissBlockingOverlay(page), null, "Escape closed nothing, so nothing is claimed");
  await open(`${sheet}<div id="m" style="${MODAL}"><div style="${CARD}"><h2>Offer</h2><button>No thanks</button></div></div>`);
  assert.equal((await popupsInFront(page))[0]?.heading, "Offer");
}));

test("a notice in words nobody listed, and a card hanging mid-screen with no words on its cross", browserTest, (t) => onPage(t, async ({ page, open }) => {
  await open(`<div style="position:fixed;left:0;right:0;bottom:0;height:110px;background:#fff;z-index:99">NOTA! Questo sito utilizza i cookie e tecnologie simili. Continuando la navigazione si acconsente al loro uso. <span onclick="1">Approvo</span></div>`);
  assert.equal((await hidePopups(page)).length, 1);
  await open(`<div style="position:fixed;top:25%;left:30%;width:40%;height:50%;background:#fff;z-index:900"><h2>Voted best venue</h2><a href="/tour">Book a tour</a><img alt="" src="data:,"></div>`);
  assert.equal((await hidePopups(page)).length, 1);
}));

test("an age question is not answered with No", browserTest, (t) => onPage(t, async ({ page, open }) => {
  await open(`<div style="${MODAL}"><div style="${CARD}"><h2>Are you over 18?</h2><button>Yes</button><button onclick="window.left=1">No</button></div></div>`);
  assert.equal(await dismissBlockingOverlay(page), null);
  assert.equal(await page.evaluate(() => window.left), undefined);
}));

test("a pop-up built with a header or called a banner is still a pop-up", browserTest, (t) => onPage(t, async ({ page, open }) => {
  await open(`<div id="w" style="${MODAL}"><div style="${CARD}"><header>Harbour</header><h2>Your privacy</h2><p>We and our partners store cookies.</p><button>Accept</button><button onclick="w.remove()">Reject all cookies</button></div></div>`);
  assert.equal((await dismissBlockingOverlay(page))?.label, "Reject all cookies");
  await open(`<div id="w" role="banner" style="position:fixed;left:0;right:0;bottom:0;height:190px;background:#fff;z-index:99">This site uses cookies. <a href="/p">Policy</a> <button>Accept all</button><button onclick="w.remove()">Reject optional</button></div>`);
  assert.equal((await dismissBlockingOverlay(page))?.label, "Reject optional");
  assert.equal(await covered(page), 0);
}));

test("a second pop-up behind the first is dealt with, and a press that did nothing is not called a success", browserTest, (t) => onPage(t, async ({ page, open }) => {
  await open(`<div id="a" style="${MODAL}"><div style="${CARD}"><h2>Offer</h2><button onclick="a.remove()">No thanks</button></div></div>
    <div id="b" style="position:fixed;bottom:0;left:0;right:0;height:160px;background:#fff;z-index:900">We use cookies <button>Accept</button><button onclick="b.remove()">Reject</button></div>`);
  assert.equal((await dismissBlockingOverlay(page))?.count, 2);
  assert.equal(await covered(page), 0);

  // The same, two shadow roots deep (soilboy.com).
  await open(`<div id="outer"></div><script>window.shadow=outer.attachShadow({mode:"open"});shadow.innerHTML="<div></div>";shadow.firstChild.attachShadow({mode:"open"}).innerHTML='<div style="${MODAL}"><div style="${CARD}"><h2>Stuck</h2><button>No thanks</button></div></div>'</script>`);
  assert.equal(await dismissBlockingOverlay(page), null);

  // The bar lies across the modal's own button until it is gone (hubspot.com on a phone), and one
  // of them offers only accepting (bathhouse.com).
  await open(`<div id="a" style="${MODAL}"><div style="${CARD};top:0;height:60%"><h2>Offer</h2><button onclick="a.remove()">No thanks</button></div></div>
    <div id="b" style="position:fixed;top:0;left:0;right:0;height:40%;background:#fff;z-index:1200">We use cookies <button>Accept</button><button onclick="b.remove()">Decline all</button></div>
    <div id="c" style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#fff;z-index:1300">Our partners use cookies too <button onclick="window.accepted=1">Accept</button></div>`);
  assert.equal((await dismissBlockingOverlay(page, { orHide: true }))?.count, 2);
  assert.equal(await covered(page), 0);
  assert.equal(await page.evaluate(() => window.accepted), undefined);

  await open(`<div style="${MODAL}"><div style="${CARD}"><h2>Stuck</h2><button>Close</button></div></div>`);
  assert.equal(await dismissBlockingOverlay(page), null);
}));

test("where only accepting is offered tapp never accepts; a half-finished sign-in is never closed", browserTest, (t) => onPage(t, async ({ page, open }) => {
  const acceptOnly = `<div style="position:fixed;inset:0;background:#000a;z-index:998"></div><div style="${MODAL.replace("inset:0", "inset:20%")}"><div style="${CARD}"><h2>We use cookies</h2><button onclick="window.accepted=1">Accept</button><button onclick="window.settings=1">Cookie settings</button></div></div>`;
  await open(acceptOnly);
  assert.equal(await dismissBlockingOverlay(page), null);
  const past = await dismissBlockingOverlay(page, { orHide: true });
  assert.equal(past?.hidden, true);
  assert.equal(await covered(page), 0);
  assert.equal(await page.evaluate(() => window.accepted || window.settings), undefined);

  // What it reads and what it is called behind the scenes disagree: what it reads wins.
  await open(`<div role="dialog" style="position:fixed;left:0;right:0;bottom:0;height:120px;background:#fff;z-index:99">This website uses cookies <a role="button" aria-label="dismiss cookie message" onclick="window.accepted=1">AGREE</a></div>`);
  assert.equal(await dismissBlockingOverlay(page), null);
  assert.equal(await page.evaluate(() => window.accepted), undefined);

  // No way past at all: a customer is stuck, so a test must be too.
  await open(`<div style="${MODAL}"><div style="${CARD}"><h2>Something went wrong</h2><button>Retry</button></div></div>`);
  assert.equal(await dismissBlockingOverlay(page, { orHide: true }), null);

  await open(`<div id="s" style="${MODAL}"><div style="${CARD}"><h2>Sign in</h2><input type="password"><button onclick="s.remove()">Close</button></div></div>`);
  assert.equal(await dismissBlockingOverlay(page, { orHide: true }), null);
  assert.ok(await page.locator("#s").isVisible());
}));

test("the scan looks past a pop-up without pressing anything, and can put it back", browserTest, (t) => onPage(t, async ({ page, open }) => {
  await open(`<style>body{overflow:hidden}</style><div id="m" style="${MODAL}"><div style="${CARD}"><h2>Find coaches closer to you</h2><button>Allow</button><button>Not now</button></div></div>
    <script>window.clicks=0;addEventListener("click",()=>clicks++,true)</script>`);
  const seen = [];
  const hidden = await hidePopups(page, { before: async (layers) => { seen.push(await page.locator("#m").isVisible(), layers[0].heading); } });
  assert.deepEqual(seen, [true, "Find coaches closer to you"], "its picture is taken while it is still there");
  assert.equal(hidden.length, 1);
  assert.equal(await page.locator("#m").isVisible(), false);
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).overflowY), "auto", "the page scrolls again");
  assert.equal(await page.evaluate(() => window.clicks), 0);
  // A site that rewrites its own pop-up's style does not bring it back into the picture.
  await page.evaluate(() => { document.querySelector("#m").style.cssText = "position:fixed;inset:0;display:block"; });
  assert.equal(await page.locator("#m").isVisible(), false);
  await showPopups(page);
  assert.ok(await page.locator("#m").isVisible());
}));

test("a visitor is told about the modal and its buttons; a cookie bar does not make the page unusable", browserTest, (t) => onPage(t, async ({ page, open }) => {
  const { webSessionSnapshot } = await import("../mcp-server/src/web-session.js");
  await open(`<div style="${MODAL}"><div style="${CARD}"><h2>Find a shop closer to you</h2><button>Allow</button><button>Not now</button></div></div>`);
  let snap = await webSessionSnapshot(page);
  assert.equal(snap.activeOverlay.title, "Find a shop closer to you");
  assert.equal(snap.activeOverlay.blocking, true);
  assert.deepEqual(snap.activeOverlay.controls.map((c) => c.label), ["Allow", "Not now"]);
  assert.equal(snap.elements.find((e) => e.label === "Shop").hittable, false);

  await open(`<div role="dialog" style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#fff;z-index:99">We use cookies <button>Accept</button><button>Reject</button></div>`);
  snap = await webSessionSnapshot(page);
  assert.equal(snap.activeOverlay.blocking, false);
  assert.equal(snap.elements.find((e) => e.label === "Shop").hittable, true, "the menu above the bar still works");

  await open(`<div id="host"></div><script>host.attachShadow({mode:"open"}).innerHTML='<div style="${MODAL}"><div style="${CARD}"><h2>Join the list</h2><button>No thanks</button></div></div>'</script>`);
  assert.deepEqual((await webSessionSnapshot(page)).activeOverlay.controls.map((c) => c.label), ["No thanks"]);

  await open("");
  assert.equal((await webSessionSnapshot(page)).activeOverlay, undefined, "the site's own menu is not announced as a pop-up");
}));

test("a saved test meets a pop-up that was not there when it was made, and carries on", browserTest, (t) => onPage(t, async ({ page, open }) => {
  const { executeWebFlowStep } = await import("../mcp-server/src/web-flow.js");
  const button = `<button id="go" onclick="document.title='opened'">Opening hours</button>`;
  for (const [what, buttons] of Object.entries({ "one with a way out": `<button>Accept</button><button onclick="m.remove()">No thanks</button>`, "one that only offers accepting": `<button onclick="window.accepted=1">Accept</button>` })) {
    await open(`<div id="m" style="${MODAL}"><div style="${CARD}"><h2>Cookies</h2>${buttons}</div></div>`, `<main><h1>Harbour Books</h1>${button}</main>`);
    await page.evaluate(() => { document.title = "Harbour"; });
    const result = await executeWebFlowStep({ page, step: { tap: "Opening hours" }, vars: {} });
    assert.equal(result.status, "pass", `${what}: ${result.detail}`);
    assert.equal(await page.title(), "opened", what);
    assert.equal(await page.evaluate(() => window.accepted), undefined, what);
  }
  await open(`<div style="${MODAL}"><div style="${CARD}"><h2>Something went wrong</h2><button>Retry</button></div></div>`, `<main><h1>Harbour Books</h1>${button}</main>`);
  assert.equal((await executeWebFlowStep({ page, step: { tap: "Opening hours" }, vars: {} })).status, "fail", "a customer would be stuck here, so the test says so");
}));
