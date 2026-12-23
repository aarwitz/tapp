// What an agent with a shell could learn about a website that tapp's hands-on session could not.
//
// TM-1495 (2026-12-12): on a held-out benchmark, Claude with a shell and Playwright found more than
// twice the known bugs that Claude with tapp found on the same brief. Every shell run began by
// fetching the site's JavaScript and reading it, then sent requests straight at the API to check
// what the server enforced. A visitor's browser downloads all of that anyway; tapp just never let
// the agent look. These are those abilities, for a web session:
//
//   source    — the scripts the page loaded (original files when a source map ships them),
//               searchable and readable by line, minified bundles broken into lines
//   network   — what the page asked the server and what came back
//   request   — call the site's own server with the session's cookies (same origin only)
//   evaluate  — run a JavaScript expression in the page and see the result
//
// They stay on the site under test: `request` refuses another origin, and sources are fetched
// through the session's own browser context.

const MAX_LOG = 400;
const BODY_CAP = 4000;
const SECRET_KEYS = /pass(word|code)?|secret|token|card|cvc|cvv|otp/i;

/** Redact obvious secrets in a request body the agent will read (JSON or form-encoded). */
export function redactBody(text) {
  const raw = String(text ?? "");
  if (!raw) return "";
  try {
    const walk = (value) => {
      if (Array.isArray(value)) return value.map(walk);
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEYS.test(k) ? "•••" : walk(v)]));
      return value;
    };
    return JSON.stringify(walk(JSON.parse(raw)));
  } catch { /* not JSON */ }
  if (/^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(raw)) {
    return raw.split("&").map((pair) => { const [k] = pair.split("="); return SECRET_KEYS.test(decodeURIComponent(k)) ? `${k}=•••` : pair; }).join("&");
  }
  return raw;
}

const cap = (text, n = BODY_CAP) => { const s = String(text ?? ""); return s.length > n ? `${s.slice(0, n)}… (${s.length - n} more characters)` : s; };

/**
 * Record what a page asks the server, from now on. Returns the live log; entries carry an
 * increasing `seq` so a caller can ask for "what happened since I last looked".
 */
export function attachNetworkLog(context) {
  const log = [];
  let seq = 0;
  context.on("response", async (response) => {
    try {
      const request = response.request();
      const type = request.resourceType();
      if (!["document", "xhr", "fetch", "other"].includes(type)) return;
      const entry = { seq: ++seq, method: request.method(), url: request.url(), status: response.status(), type };
      const sent = request.postData();
      if (sent) entry.sent = cap(redactBody(sent), 2000);
      if (type !== "document") {
        const contentType = response.headers()["content-type"] || "";
        if (/json|text|xml|javascript/.test(contentType)) entry.received = cap(await response.text().catch(() => ""));
      }
      log.push(entry);
      if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
    } catch { /* the page navigated away mid-read; nothing to record */ }
  });
  log.cursor = 0;
  return log;
}

/**
 * Capture live page/console/network anomalies during an interactive session so every action can
 * surface failures automatically without the agent having to poll `network` or `evaluate`.
 */
export function attachSessionDiagnostics(context, page, origin = "") {
  const events = [];
  let seq = 0;
  const push = (kind, summary) => {
    const text = String(summary || "").replace(/\s+/g, " ").trim().slice(0, 180);
    if (!text) return;
    events.push({ seq: ++seq, kind, text });
    if (events.length > 200) events.splice(0, events.length - 200);
  };
  const sameOrigin = (url) => {
    if (!origin) return true;
    try { return new URL(url).origin === origin; } catch { return false; }
  };
  const bindPage = (targetPage) => {
    targetPage.on("pageerror", (error) => push("js_error", `JS exception: ${error?.message || error}`));
    targetPage.on("console", (msg) => {
      if (msg.type() === "error") push("console_error", `console.error: ${msg.text()}`);
    });
  };
  if (page) bindPage(page);
  context.on("page", (newPage) => bindPage(newPage));
  context.on("requestfailed", (request) => {
    const failure = request.failure()?.errorText || "request failed";
    if (/\bnet::ERR_ABORTED\b/i.test(failure)) return;
    if (!sameOrigin(request.url())) return;
    let pathPart = request.url();
    try { const u = new URL(request.url()); pathPart = u.pathname + u.search; } catch {}
    push("request_failed", `${request.method()} ${pathPart} failed (${failure})`);
  });
  context.on("response", (response) => {
    const status = response.status();
    if (status < 400) return;
    const request = response.request();
    if (!sameOrigin(request.url())) return;
    let pathPart = request.url();
    try { const u = new URL(request.url()); pathPart = u.pathname + u.search; } catch {}
    push("http_error", `${request.method()} ${pathPart} → ${status}`);
  });
  return { events, cursor: 0 };
}

/** Return and advance newly observed diagnostics since the previous call (compact, deduplicated). */
export function drainSessionDiagnostics(diag, limit = 8) {
  if (!diag || !Array.isArray(diag.events)) return [];
  const fresh = diag.events.filter((entry) => entry.seq > (diag.cursor || 0));
  if (diag.events.length) diag.cursor = diag.events[diag.events.length - 1].seq;
  const seen = new Set();
  const out = [];
  for (const entry of fresh) {
    if (seen.has(entry.text)) continue;
    seen.add(entry.text);
    out.push(entry.text);
    if (out.length >= limit) break;
  }
  return out;
}

/** The network action: requests since the last call (or all), optionally filtered. */
export async function networkReport(page, { log = null, all = false, query = "" } = {}) {
  const match = (entry) => !query || `${entry.method} ${entry.url} ${entry.sent || ""} ${entry.received || ""}`.toLowerCase().includes(String(query).toLowerCase());
  if (log) {
    const fresh = all ? log : log.filter((entry) => entry.seq > (log.cursor || 0));
    log.cursor = log.length ? log[log.length - 1].seq : 0;
    const shown = fresh.filter(match).slice(-60);
    if (!shown.length) return `No ${all ? "" : "new "}requests${query ? ` matching "${query}"` : ""}. (Pages, fetch and XHR calls are recorded from the session's start.)`;
    return shown.map((e) => `#${e.seq} ${e.method} ${e.url} → ${e.status}${e.sent ? `\n   sent: ${e.sent}` : ""}${e.received ? `\n   got: ${e.received}` : ""}`).join("\n");
  }
  // Without a recorder (the CLI reconnects per command) the browser still knows which URLs it fetched.
  const entries = await page.evaluate(() => performance.getEntriesByType("resource").filter((e) => ["fetch", "xmlhttprequest"].includes(e.initiatorType)).map((e) => e.name));
  const shown = entries.filter((url) => !query || url.toLowerCase().includes(String(query).toLowerCase())).slice(-60);
  return shown.length ? `Requests this page made (URLs only; bodies are recorded in an MCP session):\n${shown.join("\n")}` : "This page made no fetch or XHR requests.";
}

/**
 * Break a minified file into readable lines: after ; { } outside strings and comments. Not a
 * formatter — just enough that "line 1, column 48 000" becomes something a person can quote.
 */
export function breakIntoLines(code) {
  const text = String(code ?? "");
  const lines = text.split("\n");
  if (lines.every((line) => line.length < 400)) return lines;
  const out = [];
  let current = "";
  let quote = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    current += ch;
    if (quote) {
      if (ch === "\\") { current += text[++i] ?? ""; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "\n") { out.push(current.slice(0, -1)); current = ""; continue; }
    if (ch === "{") depth++;
    if (ch === "}") depth = Math.max(0, depth - 1);
    if ((ch === ";" || ch === "{" || ch === "}") && current.trim().length > 0) {
      out.push("  ".repeat(Math.min(depth, 12)) + current.trim());
      current = "";
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

async function fetchText(context, url) {
  const response = await context.request.get(url, { timeout: 20_000 }).catch(() => null);
  if (!response || !response.ok()) return null;
  return await response.text().catch(() => null);
}

/** Every script the page runs, as named files of lines; original sources when a map ships them. */
export async function loadPageSources(page, cache = new Map()) {
  const origin = new URL(page.url()).origin;
  const { srcs, inline } = await page.evaluate(() => ({
    srcs: [...new Set([...document.scripts].map((s) => s.src).filter(Boolean).concat(performance.getEntriesByType("resource").filter((e) => e.initiatorType === "script").map((e) => e.name)))],
    inline: [...document.scripts].filter((s) => !s.src && s.textContent.trim()).map((s) => s.textContent),
  }));
  const files = [];
  for (const src of srcs) {
    if (!cache.has(src)) {
      const body = await fetchText(page.context(), src);
      const entry = { url: src, thirdParty: new URL(src).origin !== origin, files: [] };
      if (body !== null) {
        const mapRef = body.match(/\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/m)?.[1];
        let mapped = false;
        if (mapRef && !mapRef.startsWith("data:")) {
          const map = await fetchText(page.context(), new URL(mapRef, src).href).then((t) => { try { return JSON.parse(t); } catch { return null; } });
          const originals = (map?.sources || []).map((name, i) => ({ name, content: map.sourcesContent?.[i] })).filter((f) => f.content && !/node_modules/.test(f.name));
          if (originals.length) { mapped = true; entry.files = originals.map((f) => ({ name: f.name.replace(/^webpack:\/\/\/?|^\.\.\/|^\.\//g, ""), lines: f.content.split("\n") })); }
        }
        if (!mapped) entry.files = [{ name: new URL(src).pathname, lines: breakIntoLines(body) }];
      }
      cache.set(src, entry);
    }
    files.push(cache.get(src));
  }
  inline.forEach((text, i) => files.push({ url: `${page.url()}#inline-${i + 1}`, thirdParty: false, files: [{ name: `inline script ${i + 1}`, lines: breakIntoLines(text) }] }));
  return files;
}

/** The source action: list files, search them, or read a range of lines from one. */
export async function sourceReport(page, { query = "", file = "", from = 1, lines = 120, cache } = {}) {
  const scripts = await loadPageSources(page, cache);
  const all = scripts.flatMap((s) => s.files.map((f) => ({ ...f, url: s.url, thirdParty: s.thirdParty })));
  if (!all.length) return "This page loads no scripts (it is rendered on the server — its logic is not visible from the browser; check behaviour through the page and `network`).";
  if (file) {
    const wanted = String(file).toLowerCase();
    const found = all.find((f) => f.name.toLowerCase() === wanted) || all.find((f) => f.name.toLowerCase().endsWith(wanted)) || all.find((f) => f.name.toLowerCase().includes(wanted));
    if (!found) return `No loaded file matches "${file}". Files: ${all.map((f) => f.name).slice(0, 40).join(", ")}`;
    const start = Math.max(1, Number(from) || 1);
    const count = Math.max(1, Math.min(300, Number(lines) || 120));
    const slice = found.lines.slice(start - 1, start - 1 + count);
    return `${found.name} (${found.lines.length} lines) — lines ${start}–${start + slice.length - 1}:\n` + slice.map((l, i) => `${start + i}\t${cap(l, 400)}`).join("\n");
  }
  if (query) {
    let pattern;
    try { pattern = new RegExp(query, "i"); } catch { pattern = new RegExp(String(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); }
    const hits = [];
    for (const f of all.filter((x) => !x.thirdParty).concat(all.filter((x) => x.thirdParty))) {
      f.lines.forEach((line, i) => { if (hits.length < 25 && pattern.test(line)) hits.push(`${f.name}:${i + 1}${f.thirdParty ? " (third-party)" : ""}\n${f.lines.slice(Math.max(0, i - 2), i + 3).map((l, j) => `  ${Math.max(1, i - 1) + j}\t${cap(l, 300)}`).join("\n")}`); });
    }
    return hits.length ? `${hits.length}${hits.length === 25 ? "+" : ""} match(es) for /${query}/:\n\n${hits.join("\n\n")}` : `No match for /${query}/ in ${all.length} loaded file(s).`;
  }
  const own = all.filter((f) => !f.thirdParty);
  const other = all.filter((f) => f.thirdParty);
  return `The page runs ${all.length} script file(s)${scripts.some((s) => s.files.length > 1) ? " (original sources from a source map where shipped)" : ""}:\n` +
    own.map((f) => `  ${f.name} — ${f.lines.length} lines`).join("\n") +
    (other.length ? `\nThird-party:\n${other.map((f) => `  ${f.name} — ${f.lines.length} lines (${new URL(f.url).host})`).join("\n")}` : "") +
    `\nSearch with {query: "<regex>"}, read with {file, from, lines}. Look for prices, totals, limits, permission checks and validation — then confirm in the page what the code suggests.`;
}

/** The request action: call the site's own server with the session's cookies. */
export async function siteRequest(page, { method = "GET", url = "", body, headers = {}, origin } = {}) {
  const base = origin || new URL(page.url()).origin;
  let target;
  try { target = new URL(String(url || "/"), page.url()); } catch { return { status: "usage", detail: `Not a URL: ${url}` }; }
  if (target.origin !== base) return { status: "blocked", detail: `request stays on the site under test (${base}); ${target.origin} is another site.` };
  const verb = String(method || "GET").toUpperCase();
  const options = { method: verb, headers: { ...headers }, timeout: 20_000, failOnStatusCode: false, maxRedirects: 0 };
  if (body !== undefined && body !== null && verb !== "GET" && verb !== "HEAD") {
    if (typeof body === "object") { options.data = body; options.headers["content-type"] ||= "application/json"; }
    else options.data = String(body);
  }
  const response = await page.context().request.fetch(target.href, options);
  const text = await response.text().catch(() => "");
  const keep = ["content-type", "location", "set-cookie", "cache-control", "www-authenticate"];
  const shownHeaders = Object.entries(response.headers()).filter(([k]) => keep.includes(k)).map(([k, v]) => `${k}: ${k === "set-cookie" ? "(set)" : v}`);
  return { status: "ok", data: `${verb} ${target.pathname}${target.search} → ${response.status()} ${response.statusText()}\n${shownHeaders.join("\n")}\n\n${cap(text, 8000)}` };
}

/** The evaluate action: run an expression or statement body in the page. */
export async function evaluateInPage(page, script) {
  const source = String(script || "").trim();
  if (!source) return { status: "usage", detail: "evaluate needs {script}" };
  const value = await page.evaluate(async (code) => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    let fn;
    if (/\breturn\b/.test(code)) {
      fn = new AsyncFunction(code);
    } else {
      try { fn = new AsyncFunction(`return (${code});`); }
      catch { fn = new AsyncFunction(code); }
    }
    const result = await fn();
    try { return JSON.stringify(result, null, 1) ?? String(result); } catch { return String(result); }
  }, source);
  return { status: "ok", data: cap(value, 8000) };
}

/**
 * The script action: run an agent-written async Playwright body against the live session —
 * `page`, `context`, `log(...)`, and `tapp` helpers — so one call can walk several screens and
 * record or save Flows. Enabled by default locally; disabled in hosted/public egress mode
 * (`TAPP_ENFORCE_PUBLIC_EGRESS=1`) or when `TAPP_SESSION_SCRIPT=0`.
 */
export async function runSessionScript(page, script, { timeoutMs = 120_000, tapp = undefined } = {}) {
  const source = String(script || "").trim();
  if (!source) return { status: "usage", detail: "script needs {script}: an async body using page, context, log() and tapp" };
  const lines = [];
  const log = (...parts) => { lines.push(parts.map((p) => typeof p === "string" ? p : (() => { try { return JSON.stringify(p); } catch { return String(p); } })()).join(" ")); };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  let body;
  try { body = new AsyncFunction("page", "context", "log", "tapp", source); }
  catch (error) { return { status: "usage", detail: `script does not parse: ${error.message}` }; }
  let timer;
  try {
    const value = await Promise.race([
      body(page, page.context(), log, tapp),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`script ran past ${timeoutMs / 1000} s`)), timeoutMs); }),
    ]);
    if (value !== undefined) log("→", value);
    return { status: "ok", data: cap(lines.join("\n") || "(the script logged nothing — use log(...) to see what it found)", 12_000) };
  } catch (error) {
    return { status: "error", detail: String(error?.message || error).split("\n")[0], data: cap(lines.join("\n"), 8000) };
  } finally { clearTimeout(timer); }
}
