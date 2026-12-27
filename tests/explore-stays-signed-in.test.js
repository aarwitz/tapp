// TM-1500: on a project-board app the crawler followed /logout early, then pressed the empty login
// form's "Sign in" 71 times and opened 31 copies of one dashboard that differed only in sort order:
// 150 actions reached 6 screens. A signed-in crawl has to stay signed in and spread out.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { isSignOutLink, linkVariantBase, shouldTypeField } from "../mcp-server/src/web-explorer.js";

const browserTest = { skip: process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1", timeout: 300_000 };
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

// The same board after the fix above: 42 of 150 actions typed into the header's project switcher
// and search box on every page, several times on the same dashboard.
test("a field is typed once per screen, and header fields once per run", () => {
  const typed = new Map();
  assert.equal(shouldTypeField(typed, { screen: "Dashboard", name: "search" }), true);
  assert.equal(shouldTypeField(typed, { screen: "Dashboard", name: "search" }), false, "same screen again");
  assert.equal(shouldTypeField(typed, { screen: "Projects", name: "search" }), true);
  assert.equal(shouldTypeField(typed, { screen: "Tasks", name: "search" }), true);
  assert.equal(shouldTypeField(typed, { screen: "Activity", name: "search" }), false, "three screens: it is chrome");
  assert.equal(shouldTypeField(typed, { screen: "Dashboard", name: "Display another project", chrome: true }), true);
  assert.equal(shouldTypeField(typed, { screen: "Projects", name: "Display another project", chrome: true }), false, "header field: once per run");
  assert.equal(shouldTypeField(typed, { screen: "New task", name: "title" }), true, "a form field elsewhere is unaffected");
});

test("sign-out links and sort/page variants are recognised", () => {
  assert.equal(isSignOutLink(new URL("http://x/logout")), true);
  assert.equal(isSignOutLink(new URL("http://x/?controller=AuthController&action=logout")), true);
  assert.equal(isSignOutLink(new URL("http://x/account"), "Sign out"), true);
  assert.equal(isSignOutLink(new URL("http://x/blog/logo-outlines")), false);
  assert.equal(linkVariantBase(new URL("http://x/tasks?sort=due&direction=asc")), "/tasks");
  // Kanboard-style routing, where the query IS the page: only the list parameters go.
  assert.equal(linkVariantBase(new URL("http://x/?controller=Dashboard&action=show&order=title&direction=desc")), "/?controller=Dashboard&action=show");
});

// A small signed-in app: every page needs the session cookie, the nav offers Log out first, the
// task list offers a dozen sort links, and (optionally) the session expires after N pages.
function app({ expireAfter = 0 } = {}) {
  let served = 0;
  const page = (title, body) => `<!doctype html><title>${title}</title><body><nav><a href="/logout">Log out</a> <a href="/dashboard">Dashboard</a> <a href="/tasks">Tasks</a> <a href="/projects">Projects</a> <a href="/settings">Settings</a></nav><h1>${title}</h1>${body}</body>`;
  const sorts = ["title", "due", "owner", "status", "priority", "created"].flatMap((f) => ["asc", "desc"].map((d) => `<a href="/tasks?sort=${f}&direction=${d}">${f} ${d}</a>`)).join(" ");
  return http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const signedIn = /sid=ok/.test(req.headers.cookie || "");
    if (url.pathname === "/login" && req.method === "POST") {
      let body = ""; req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const ok = new URLSearchParams(body).get("password") === "Maya!2026";
        res.writeHead(302, ok ? { "set-cookie": "sid=ok; Path=/", location: "/dashboard" } : { location: "/login" }); res.end();
      });
      return;
    }
    if (url.pathname === "/logout") { res.writeHead(302, { "set-cookie": "sid=; Path=/; Max-Age=0", location: "/login" }); res.end(); return; }
    if (url.pathname === "/login" || !signedIn) {
      if (url.pathname !== "/login") { res.writeHead(302, { location: "/login" }); res.end(); return; }
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html><title>Login</title><h1>Sign in</h1><form method="post" action="/login"><label>Username<input name="username"></label><label>Password<input type="password" name="password"></label><button>Sign in</button></form>`);
      return;
    }
    served += 1;
    if (expireAfter && served % expireAfter === 0) { res.writeHead(302, { "set-cookie": "sid=; Path=/; Max-Age=0", location: "/login" }); res.end(); return; }
    res.setHeader("content-type", "text/html");
    const routes = {
      "/dashboard": page("Dashboard", `<a href="/projects/1">Website launch</a>`),
      "/tasks": page("Tasks", `<p>${sorts}</p><a href="/tasks/1">Task 1</a> <a href="/tasks/2">Task 2</a>`),
      "/projects": page("Projects", [1, 2, 3].map((n) => `<a href="/projects/${n}">Project ${n}</a>`).join(" ")),
      "/settings": page("Settings", `<a href="/settings/profile">Profile</a> <a href="/settings/notifications">Notifications</a>`),
    };
    const m = url.pathname.match(/^\/(projects|tasks|settings)\/(\w+)$/);
    res.end(routes[url.pathname] || (m ? page(`${m[1]} ${m[2]}`, "<p>detail</p>") : page("Not found", "")));
  });
}

async function crawl(server, actions) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-signed-in-"));
  try {
    const out = path.join(dir, "explore.json");
    // Asynchronously: the site runs in this process, and a synchronous spawn would stop it answering.
    const stderr = await new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(root, "bin/tapp.js"), "explore", `http://127.0.0.1:${server.address().port}/`,
        "--actions", String(actions), "--email", "maya", "--password", "Maya!2026", "--json", out],
        { env: { ...process.env, TAPP_HOME: dir }, stdio: ["ignore", "ignore", "pipe"] });
      let err = ""; child.stderr.on("data", (c) => { err += c; });
      const kill = setTimeout(() => child.kill("SIGKILL"), 240_000);
      child.on("close", () => { clearTimeout(kill); resolve(err); });
    });
    assert.ok(fs.existsSync(out), `explore wrote no result: ${stderr.slice(-800)}`);
    return JSON.parse(fs.readFileSync(out, "utf8"));
  } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

test("explore never follows Log out, takes two sort variants, and spreads across the app", browserTest, async () => {
  const result = await crawl(app(), 40);
  const trace = result.trace || [];
  const opened = trace.filter((t) => t.type === "open").map((t) => t.target);
  assert.ok(!opened.some((t) => /logout/.test(t)), `followed Log out: ${opened.join(", ")}`);
  assert.ok(opened.filter((t) => t.startsWith("/tasks?")).length <= 2, `sort variants: ${opened.filter((t) => t.startsWith("/tasks?")).join(", ")}`);
  const signInTaps = trace.filter((t) => t.type === "tap" && /sign in/i.test(t.target)).length;
  assert.ok(signInTaps <= 1, `pressed the empty Sign in ${signInTaps} times`);
  assert.ok(result.screensExplored >= 8, `reached only ${result.screensExplored} screens`);
});

test("explore signs back in when the session is lost mid-run, a few times at most", browserTest, async () => {
  const result = await crawl(app({ expireAfter: 6 }), 40);
  const logins = (result.trace || []).filter((t) => t.type === "login").length;
  assert.ok(logins >= 2 && logins <= 4, `signed in ${logins} times`);
  assert.ok(result.screensExplored >= 6, `reached only ${result.screensExplored} screens`);
});
