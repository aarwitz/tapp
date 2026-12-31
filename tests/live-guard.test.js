// On a live site nothing is paid, booked or sent without a yes. The line is held by what a control
// is attached to, not by what it is called.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { keyWouldCommit, pointWouldCommit, wouldCommit } from "../mcp-server/src/live-guard.js";
import { executeWebFlowStep } from "../mcp-server/src/web-flow.js";

const PAGE = `
<form id="contact"><label>Your name <input name="who"></label><input type="email" name="mail"><textarea name="msg"></textarea><button id="arrow">→</button><button type="button" id="more">Add another</button></form>
<form id="search" action="/s"><input type="search" name="q"><button id="go">Go</button></form>
<form id="zip"><input name="zip" placeholder="Zip code"><button id="near">Find a store</button></form>
<div id="wix"><div><input id="wixmail" type="email"></div><div><button id="wixok">OK</button></div></div>
<button id="room">Continue to room charge</button><button id="cart">Add to cart</button><button id="menu">Menu</button>
<a id="book" href="/book">Book now</a><a id="pay" href="/pay">Pay now</a><button id="order">Place order</button>
<iframe id="frame" srcdoc="<form><input type='email' value='a@b.c'><button style='position:absolute;left:0;top:60px;width:100px;height:40px'>Join</button></form>" style="position:absolute;left:600px;top:20px;width:300px;height:200px;border:0"></iframe>`;

test("a press that would send something is recognised whatever the button is called", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    await page.setContent(PAGE);
    const verdict = async (id) => Boolean(await wouldCommit(page.locator(id)));
    for (const id of ["#arrow", "#room", "#order"]) assert.equal(await verdict(id), true, `${id} sends`);
    for (const id of ["#more", "#go", "#near", "#cart", "#menu", "#book", "#pay", "#wixok", "[name=mail]"]) assert.equal(await verdict(id), false, `${id} does not`);
    await page.locator("#wixmail").fill("test@example.com");
    assert.equal(await verdict("#wixok"), true, "a form drawn without <form>, once it is filled in");

    assert.equal(Boolean(await wouldCommit(page.locator("[name=mail]"), { enter: true })), true);
    assert.equal(await wouldCommit(page.locator("[name=q]"), { enter: true }), null, "Enter in a search box is a search");
    await page.locator("[name=mail]").focus();
    assert.equal(Boolean(await keyWouldCommit(page, "Enter")), true);
    assert.equal(await keyWouldCommit(page, "Escape"), null);
    await page.locator("[name=msg]").focus();
    assert.equal(await keyWouldCommit(page, "Enter"), null, "a new line in a message");
    await page.frameLocator("#frame").locator("button").waitFor();
    assert.equal(Boolean(await pointWouldCommit(page, 650, 100)), true, "inside an embedded form too");
    const cart = await page.locator("#cart").boundingBox();
    assert.equal(await pointWouldCommit(page, cart.x + 5, cart.y + 5), null);

    await page.setContent(`<form id="in"><input type="email" value="a@b.c"><input type="password" value="x"><button id="signin">Sign in</button></form>
      <form id="up"><input name="full name" value="A"><input type="email" value="a@b.c"><input type="password" value="x"><button id="signup">Sign up</button></form><button id="order">Place order</button>`);
    assert.equal(await verdict("#signin"), false, "signing in sends nothing to anyone");
    assert.equal(Boolean(await wouldCommit(page.locator("#in [type=password]"), { enter: true })), false);
    assert.equal(await verdict("#signup"), true, "signing up does");

    const refused = await executeWebFlowStep({ page, step: { tap: "Place order" }, guard: true, defaultTimeout: 1000 });
    assert.equal(refused.status, "fail");
    assert.match(refused.detail, /would send something for real/);
    assert.equal((await executeWebFlowStep({ page, step: { tap: "Place order" }, defaultTimeout: 1000 })).status, "pass", "your own flows, on your own app, are unchanged");
  } finally { await browser.close(); }
});
