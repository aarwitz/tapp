// TM-1504: the sign-in forms real sites actually have. tapp's history is full of runs that never
// got signed in or never got past a pop-up; each was fixed for the case that found it. These are
// the patterns, side by side, so a change to sign-in is proven against all of them at once. Before
// this story the `login` step signed in on 4 of the first 9.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { executeWebFlowStep } from "../mcp-server/src/web-flow.js";

const browserTest = { skip: process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1", timeout: 180_000 };
const EMAIL = "mara@example.test";
const PASSWORD = "Paper123!";

const welcome = `<h1>Welcome back</h1><p id="ok">signed in</p>`;
const form = (user = "Email", type = "email") =>
  `<form id="f"><label>${user}<input type="${type}" name="${user.toLowerCase()}"></label>` +
  `<label>Password<input type="password" name="password"></label><button type="submit">Sign in</button></form>`;
// Checks the password, like a real server: a wrong one leaves you on the form with an error.
const check = `function tappCheck(pw){ if(pw!==${JSON.stringify(PASSWORD)}){ let e=document.getElementById('err')||document.body.appendChild(Object.assign(document.createElement('p'),{id:'err'})); e.textContent='Wrong password'; return false } document.body.innerHTML=${JSON.stringify(welcome)}; return true }
  document.addEventListener('submit',e=>{e.preventDefault(); const pw=e.target.querySelector('input[type=password]'); if(pw) tappCheck(pw.value)});`;

const PAGES = {
  "/slow-spa": `<div id="app">Loading…</div><script>setTimeout(()=>{app.innerHTML=${JSON.stringify(form())}},1500);${check}</script>`,
  "/username": `${form("Username", "text")}<script>${check}</script>`,
  "/modal": `<button id="loginBtn">Log in</button><div id="m" hidden style="position:fixed;inset:0;background:#0008"><div style="background:#fff;margin:60px;padding:20px">${form()}</div></div><script>loginBtn.onclick=()=>m.hidden=false;${check}</script>`,
  "/link-to-login": `<nav><a href="/username">Sign in</a></nav><h1>Northstar planning</h1>`,
  "/cookie-wall": `${form()}<div id="c" role="dialog" style="position:fixed;inset:0;background:#000c;color:#fff;padding:40px">We value your privacy <button onclick="c.remove();window.choice='accept'">Accept all</button> <button onclick="c.remove();window.choice='reject'">Reject non-essential</button></div><script>${check}</script>`,
  "/late-popup": `${form()}<script>setTimeout(()=>{const d=document.createElement('div');d.id='p';d.style.cssText='position:fixed;inset:0;background:#0009';d.innerHTML='<div style="background:#fff;margin:80px;padding:20px">Get 10% off! <button aria-label="Close" onclick="p.remove()">×</button></div>';document.body.appendChild(d)},300);${check}</script>`,
  "/two-step": `<form id="s1"><label>Email<input type="email" id="em"></label><button>Continue</button></form><script>${check} s1.onsubmit=e=>{e.preventDefault();e.stopPropagation();document.body.innerHTML='<p>'+em.value+'</p><form><label>Password<input type=password></label><button>Sign in</button></form>'}</script>`,
  "/iframe": `<h1>Account</h1><iframe src="/iframe-inner" style="width:500px;height:300px"></iframe>`,
  "/iframe-inner": `${form()}<script>document.addEventListener('submit',e=>{e.preventDefault(); if(e.target.querySelector('input[type=password]').value===${JSON.stringify(PASSWORD)}) parent.document.body.innerHTML=${JSON.stringify(welcome)}})</script>`,
  "/placeholder-only": `<form><input type="text" placeholder="Email or phone"><input type="password" placeholder="Password"><button>Log in</button></form><script>${check}</script>`,
  "/div-button": `<form onsubmit="return false"><label>Email<input type="email"></label><label>Password<input type="password" id="pw"></label><div role="button" tabindex="0" id="go">Sign in</div></form><script>${check} go.onclick=()=>tappCheck(pw.value)</script>`,
};

async function withSite(fn) {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><body>${PAGES[req.url] ?? "not found"}</body>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try { return await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { server.close(); }
}

test("login signs in on every common sign-in pattern", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    await withSite(async (base) => {
      const results = {};
      for (const route of Object.keys(PAGES).filter((r) => r !== "/iframe-inner")) {
        const page = await (await browser.newContext()).newPage();
        try {
          await page.goto(base + route);
          const out = await executeWebFlowStep({ page, step: { login: {} }, vars: { TEST_EMAIL: EMAIL, TEST_PASSWORD: PASSWORD } });
          const signedIn = (await page.locator("#ok").count()) > 0;
          results[route] = signedIn && out.status === "pass" ? "ok" : `${out.status}: ${out.detail}`;
          if (route === "/cookie-wall") assert.equal(await page.evaluate(() => window.choice), "reject", "a cookie wall is passed by declining, never by accepting");
        } finally { await page.context().close(); }
      }
      const failed = Object.entries(results).filter(([, v]) => v !== "ok");
      assert.deepEqual(failed, [], `did not sign in: ${JSON.stringify(Object.fromEntries(failed), null, 1)}`);
    });
  } finally { await browser.close(); }
});

test("a wrong password still fails, on the plain form and behind the pop-ups", browserTest, async (t) => {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { return t.skip("playwright not installed"); }
  const browser = await chromium.launch({ headless: true });
  try {
    await withSite(async (base) => {
      for (const route of ["/username", "/cookie-wall", "/two-step", "/modal"]) {
        const page = await (await browser.newContext()).newPage();
        try {
          await page.goto(base + route);
          const out = await executeWebFlowStep({ page, step: { login: {} }, vars: { TEST_EMAIL: EMAIL, TEST_PASSWORD: "wrong" } });
          assert.equal(out.status, "fail", `${route}: a wrong password must not pass (${out.detail})`);
          assert.equal(await page.locator("#ok").count(), 0, route);
        } finally { await page.context().close(); }
      }
    });
  } finally { await browser.close(); }
});
