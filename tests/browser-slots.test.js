// TM-1553: a hosted Studio caps the Chromiums open at once, across every job.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { acquireBrowserSlot, browserLimit, browserSlots } from "../mcp-server/src/browser-slots.js";
import { launchWebBrowser, webBrowserLaunchOptions } from "../mcp-server/src/web-explorer.js";

const env = { TAPP_MAX_BROWSERS: "2" };

test("unset or nonsense means no limit: a person's own machine is theirs to fill", () => {
  assert.equal(browserLimit({}), Infinity);
  assert.equal(browserLimit({ TAPP_MAX_BROWSERS: "0" }), Infinity);
  assert.equal(browserLimit({ TAPP_MAX_BROWSERS: "many" }), Infinity);
  assert.equal(browserLimit({ TAPP_MAX_BROWSERS: "6" }), 6);
});

test("over the limit a launch waits for a slot, then gets the one given back", async () => {
  const a = await acquireBrowserSlot(env);
  const b = await acquireBrowserSlot(env);
  let waited = 0;
  let third = false;
  const pending = acquireBrowserSlot(env, { onWait: () => { waited += 1; } }).then((release) => { third = true; return release; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(third, false, "the third browser must not start while two are open");
  assert.equal(waited, 1, "the waiting launch is told it is waiting");
  assert.equal(browserSlots(env).open, 2);
  a();
  a(); // releasing twice gives back one slot, not two
  const c = await pending;
  assert.equal(third, true);
  assert.equal(browserSlots(env).open, 2, "the freed slot went to the waiter, not back to the pool");
  b(); c();
  assert.equal(browserSlots(env).open, 0);
});

test("a launch that waits too long gives up with a plain message instead of hanging", async () => {
  const a = await acquireBrowserSlot(env);
  const b = await acquireBrowserSlot(env);
  await assert.rejects(acquireBrowserSlot(env, { waitLimitMs: 20 }), /as many browsers as it can/);
  a(); b();
  assert.equal(browserSlots(env).open, 0, "a launch that gave up holds nothing");
});

test("launchWebBrowser holds a slot until the browser disconnects, and frees it when the launch fails", async () => {
  const browsers = [];
  const chromium = { launch: async () => { const browser = new EventEmitter(); browsers.push(browser); return browser; } };
  await launchWebBrowser(chromium, {}, env);
  await launchWebBrowser(chromium, {}, env);
  assert.equal(browserSlots(env).open, 2);
  browsers[0].emit("disconnected");
  assert.equal(browserSlots(env).open, 1, "a closed or crashed browser gives its slot back");
  const broken = { launch: async () => { throw new Error("Chromium did not start"); } };
  await assert.rejects(launchWebBrowser(broken, {}, env), /did not start/);
  assert.equal(browserSlots(env).open, 1, "a failed launch gives its slot back");
  browsers[1].emit("disconnected");
  assert.equal(browserSlots(env).open, 0);
});

test("a hosted Studio runs Chromium with its sandbox on; a person's own machine keeps Playwright's default", () => {
  const hosted = webBrowserLaunchOptions({ TAPP_ENFORCE_PUBLIC_EGRESS: "1", TAPP_BROWSER_PROXY_SERVER: "http://127.0.0.1:43210" });
  assert.equal(hosted.chromiumSandbox, true);
  assert.equal(webBrowserLaunchOptions({}).chromiumSandbox, undefined);
  assert.equal(webBrowserLaunchOptions({ TAPP_CHROMIUM_SANDBOX: "1" }).chromiumSandbox, true);
});
