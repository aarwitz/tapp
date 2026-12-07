import { customerProductContract } from "./product-contract.js";
import { classifyPrompt, coverageGraph, groupFindings, narrate, narrateFinding, operationIsPending, severityTally, summarize, parseConnectFragment, latestAuditFor, auditCountsLine } from "./view-model.js";

const API_BASE = String(document.querySelector('meta[name="tapp-api-base"]')?.content || "").replace(/\/$/, "");
const LOGIN_URL = String(document.querySelector('meta[name="tapp-login-url"]')?.content || "");
// app.runtapp.com driving the runtime on this person's machine (ADR-0011 §4, join B). The
// runtime opened this page with its address and launch secret in the URL fragment; the page
// keeps them in this browser only and talks to that address with the secret as a bearer.
function loadConnection() {
  try {
    const saved = JSON.parse(localStorage.getItem("tapp.connect") || "null");
    return saved && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(saved.origin) && /^[A-Za-z0-9_-]{20,}$/.test(saved.token || "") ? saved : null;
  } catch { return null; }
}
function saveConnection(connection) {
  try { if (connection) localStorage.setItem("tapp.connect", JSON.stringify(connection)); else localStorage.removeItem("tapp.connect"); } catch { /* fine */ }
}

function apiRoute(route) {
  // A page that is not itself that runtime talks to it; the runtime's own page never loops back.
  if (state.connection && state.connection.origin !== location.origin) return `${state.connection.origin}${route}`;
  if (!API_BASE) return route;
  if (route === "/api" || route.startsWith("/api/")) return `${API_BASE}${route.slice(4)}`;
  if (route === "/evidence" || route.startsWith("/evidence/")) return `${API_BASE}${route}`;
  return route;
}

const state = {
  csrf: "", session: null, project: null, audits: [], explores: [], activeJob: null, activeView: "overview",
  selectedTargetId: "", selectedRunId: "", live: { active:false }, transcript: [], transcriptSource: "", transcriptKind: "", activeOperation: "", engines: null, setup: null, setupCollapsed: null, deviceAuthPoll: null, connection: null, connectionLost: null, brands: [], landedOnBrands: false, frameTimer: null, pendingInput: null,
  chatCollapsed: false, shotScreens: new Set(), lastShotAt: 0,
};
{
  // The runtime hands this page its address and secret in the fragment; keep them here, and take
  // them off the address bar so a copied link carries no secret.
  const fromHash = parseConnectFragment(location.hash);
  if (fromHash) { saveConnection(fromHash); history.replaceState(null, "", location.pathname + location.search); }
  state.connection = loadConnection();
  if (state.connection && state.connection.origin === location.origin) state.connection = null;
  // A connect link pasted into a tab that is already open changes only the fragment, which is
  // not a page load: take the pair the same way, then load the page properly.
  window.addEventListener("hashchange", () => {
    const pasted = parseConnectFragment(location.hash);
    if (pasted) { saveConnection(pasted); location.replace(location.pathname + location.search); }
  });
}
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[character]));
const pretty = (value) => String(value || "").replaceAll("_", " ").replaceAll("-", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
const compactDate = (value) => value ? new Intl.DateTimeFormat(undefined, { month:"short", day:"numeric", hour:"numeric", minute:"2-digit" }).format(new Date(value)) : "—";
const chatTime = (value) => new Intl.DateTimeFormat(undefined, { hour:"numeric", minute:"2-digit" }).format(new Date(value));

function toast(message, error = false) {
  const node = $("#toast");
  node.textContent = message;
  node.className = `toast${error ? " error" : ""}`;
  clearTimeout(node._timer);
  node._timer = setTimeout(() => node.classList.add("hidden"), 6000);
}

async function api(route, options = {}) {
  const mutation = options.method && options.method !== "GET";
  const connected = state.connection && state.connection.origin !== location.origin;
  const headers = { ...(options.body !== undefined ? { "content-type":"application/json" } : {}), ...(mutation ? { "x-tapp-csrf":state.csrf } : {}), ...(connected ? { authorization: `Bearer ${state.connection.token}` } : {}), ...(options.headers || {}) };
  const response = await fetch(apiRoute(route), { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && LOGIN_URL) {
    location.replace(LOGIN_URL);
    throw Object.assign(new Error("Sign in to continue"), { status:401, code:"authentication-required" });
  }
  if (!response.ok) throw Object.assign(new Error(data.error || `Request failed (${response.status})`), { status: response.status, code: data.code });
  return data;
}

function captureId(report) {
  const values = [report?.relativeMarkersFilePath, report?.uiMap?.path, report?.reportHtml, report?.recording, report?.capture?.path].filter(Boolean);
  for (const value of values) {
    const match = String(value).replaceAll("\\", "/").match(/\/captures\/([^/]+)/);
    if (match) return match[1];
  }
  return report?.capture?.id || "";
}
// An image or a report the page shows cannot carry a header, so when this page is driving a
// runtime on the person's machine the launch secret rides on the query instead (ADR-0011 §4).
const assetUrl = (route) => {
  const base = apiRoute(route);
  if (!state.connection) return base;
  return `${base}${base.includes("?") ? "&" : "?"}token=${encodeURIComponent(state.connection.token)}`;
};
const captureUrl = (id, file = "report.html") => assetUrl(`/evidence/captures/${encodeURIComponent(id)}/${file}`);
function evidenceLink(id, label = "Open visual evidence") {
  return id ? `<a class="button-link" href="${esc(captureUrl(id))}" target="_blank" rel="noreferrer">${esc(label)}</a>` : "";
}
function reportLink(report, label) { return evidenceLink(captureId(report), label); }

function currentTarget() { return (state.project?.targets || []).find((target) => target.id === state.selectedTargetId) || null; }
function targetStorageKey() { return `tapp:selected-target:${state.project?.repository?.id || "none"}`; }
// A run started from the prompt is on its own platform, whatever repository happens to be open.
function currentPlatform() { return state.live?.active ? state.live.platform : (state.promptRun && state.promptPlatform) || currentTarget()?.platform || state.promptPlatform || ""; }

function chooseDefaultTarget() {
  const targets = state.project?.targets || [];
  if (targets.some((target) => target.id === state.selectedTargetId)) return;
  const remembered = localStorage.getItem(targetStorageKey());
  if (remembered && targets.some((target) => target.id === remembered)) state.selectedTargetId = remembered;
  else state.selectedTargetId = targets.length === 1 ? targets[0].id : "";
}

function operationPayload(extra = {}) {
  const target = currentTarget();
  return {
    ...(target ? { target:target.id, platform:target.platform } : {}),
    ...(target?.platform === "android" && $("#android-serial")?.value.trim() ? { serial:$("#android-serial").value.trim() } : {}),
    ...extra,
  };
}

// ——— Platforms ————————————————————————————————————————————————————————————————————————
// tapp drives websites, iOS simulators and Android devices, and the Studio is the same program
// wherever it runs. A hosted Studio on a Linux box cannot start an iOS run, which is a fact
// about that machine, not about the product — so say both, and give the command that fixes it.
// The states come from the server, computed from the machine it is on (mcp-server/src/platforms.js).
const PLATFORM_STATE_LABEL = { ready: "Ready here", "needs-machine": "Needs your machine", pilot: "No driver yet" };

function platformsFromSession() {
  return Array.isArray(state.session?.platforms) ? state.session.platforms : [];
}

// A compact answer to "what does this thing drive?", on the first screen anyone sees.
function renderPlatformStrip() {
  const strip = $("#platform-strip");
  if (!strip) return;
  const platforms = platformsFromSession();
  strip.hidden = platforms.length === 0;
  if (!platforms.length) return;
  strip.innerHTML = `${platforms.map((platform) => `
    <span class="platform-chip ${esc(platform.state)}" title="${esc(platform.summary)}">
      <i></i>${esc(platform.label)}
    </span>`).join("")}
    <button type="button" class="quiet platform-more" data-platforms-open>What tapp can drive →</button>`;
}

function renderPlatforms() {
  const node = $("#platform-list");
  if (!node) return;
  const platforms = platformsFromSession();
  if (!platforms.length) { node.innerHTML = `<div class="empty">Checking this machine…</div>`; return; }
  node.innerHTML = platforms.map((platform) => `
    <article class="panel platform-card ${esc(platform.state)}">
      <div class="section-heading compact">
        <div><p class="eyebrow">${esc(platform.give)}</p><h2>${esc(platform.label)}</h2></div>
        <span class="platform-state ${esc(platform.state)}">${esc(PLATFORM_STATE_LABEL[platform.state] || platform.state)}</span>
      </div>
      <p class="platform-summary">${esc(platform.summary)}</p>
      <p class="platform-how">${esc(platform.how)}</p>
      ${platform.command ? `<pre class="platform-command"><code>${esc(platform.command)}</code></pre>` : ""}
      ${platform.state === "ready" ? ""
        : platform.state === "pilot"
          // No driver: the ask is "we would like one", and the honest reply is a conversation.
          ? `<button type="button" class="quiet" data-platform-interest="${esc(platform.id)}">Tell us about your ${esc(platform.label.replace(/ app$/, ""))} app</button>`
          // A driver exists; what is missing is a machine. The ask is "run it for me".
          : `<button type="button" class="quiet" data-platform-interest="${esc(platform.id)}">I want tapp to run this for me</button>`}
    </article>`).join("");
}

async function registerPlatformInterest(id) {
  try {
    await api("/api/platforms/interest", { method:"POST", body: JSON.stringify({ platform: id }) });
    toast("Noted. That is the signal we use to decide what to build next.");
  } catch (error) { toast(error.message, true); }
}

function activateView(view) {
  if (!customerProductContract.views.some((item) => item.id === view)) view = "overview";
  state.activeView = view;
  $$('[data-view-panel]').forEach((panel) => panel.classList.toggle("active", panel.dataset.viewPanel === view));
  $$('.primary-nav [data-view]').forEach((button) => button.classList.toggle("active", button.dataset.view === view));
  history.replaceState(null, "", `#${view}`);
  window.scrollTo({ top:0, behavior:"instant" });
  // Findings and Coverage read whichever run is selected; render on arrival so they are never a
  // stale picture of a run the person has since changed in another view.
  if (view === "findings") renderFindings();
  if (view === "coverage") renderCoverage();
}

// A hosted Studio has no Mac, no simulator and no access to the visitor's disk, so folders,
// bundle ids and builds cannot work there however the prompt is worded. Offer only what this
// deployment can actually do, and say where the rest runs, rather than failing after the ask.
// On a public Studio a person is a visitor until they sign in, and an account after. Both slots
// (prompt screen and sidebar) show the same thing. A local Studio has neither: the one person at
// the keyboard is the operator.
// What the cloud will do for this account, in a word: the trial's days left, that it ended, or
// that there is nothing to count (ADR-0011 §3). Never shown to the deployment's owner.
function planPill(plan) {
  if (!plan || plan.kind === "owner") return "";
  if (plan.kind === "paid") return `<span class="journey-status passing" title="On a plan">plan</span>`;
  if (plan.kind === "lapsed") return `<span class="journey-status failing" title="Cloud runs are for accounts on a plan — write to hello@runtapp.com">trial ended</span>`;
  const days = plan.daysLeft ?? 0;
  return `<span class="journey-status ${days <= 3 ? "failing" : "never"}" title="Free trial until ${esc(String(plan.endsAt || "").slice(0, 10))}">trial · ${esc(String(days))} day${days === 1 ? "" : "s"} left</span>`;
}

function renderAccount() {
  const session = state.session || {};
  const isPublic = session.access === "anonymous" || session.access === "account";
  for (const slot of document.querySelectorAll("#account-slot, #account-slot-side")) {
    if (state.connection) {
      slot.classList.remove("hidden");
      slot.innerHTML = `<span class="account-email" title="${esc(state.connection.origin)}">your machine</span><button type="button" data-disconnect-machine>Disconnect</button>`;
      continue;
    }
    slot.classList.toggle("hidden", !isPublic);
    if (!isPublic) continue;
    // A visitor is not offered a sign-in button up front: the cloud is coming soon, and the way
    // in for an account that already exists sits on that card (ADR-0011 §3).
    slot.innerHTML = session.access === "account"
      ? `<span class="account-email" title="${esc(session.email || "")}">${esc(session.email || "")}</span>${planPill(session.plan)}<button type="button" data-signout>Sign out</button>`
      : "";
  }
  $("#signin-card")?.classList.toggle("hidden", session.access !== "anonymous" || !state.signInOpen);
  renderSignInOptions();
}

// The ways in this deployment actually offers. A button with nothing configured behind it is
// never shown, so the card can never promise a sign-in that cannot happen.
function renderSignInOptions() {
  const slot = $("#signin-providers");
  if (!slot) return;
  const providers = (state.session?.signInOptions || []).filter((option) => option.kind !== "email");
  slot.innerHTML = providers.map((option) => `<a class="signin-provider ${esc(option.kind)}" href="/auth/${esc(option.kind)}">${providerMark(option.kind)}<span>${esc(option.label)}</span></a>`).join("")
    + (providers.length ? '<div class="signin-or"><span>or</span></div>' : "");
}

function providerMark(kind) {
  if (kind === "google") return '<svg viewBox="0 0 18 18" width="16" height="16" aria-hidden="true"><path fill="#4285F4" d="M17.6 9.2c0-.6-.1-1.2-.2-1.8H9v3.4h4.8a4.1 4.1 0 0 1-1.8 2.7v2.2h2.9c1.7-1.6 2.7-3.9 2.7-6.5z"/><path fill="#34A853" d="M9 18c2.4 0 4.5-.8 6-2.2l-2.9-2.2a5.4 5.4 0 0 1-8.1-2.8H1v2.3A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.9 10.7a5.4 5.4 0 0 1 0-3.4V5H1a9 9 0 0 0 0 8l2.9-2.3z"/><path fill="#EA4335" d="M9 3.6c1.3 0 2.5.5 3.4 1.3L15 2.3A9 9 0 0 0 1 5l2.9 2.3A5.4 5.4 0 0 1 9 3.6z"/></svg>';
  if (kind === "github") return '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 0a8 8 0 0 0-2.5 15.6c.4.1.5-.2.5-.4v-1.4C3.8 14.2 3.3 13 3.3 13c-.4-1-.9-1.2-.9-1.2-.8-.5 0-.5 0-.5.8.1 1.3.9 1.3.9.7 1.2 1.9.9 2.4.7 0-.6.3-.9.5-1.1-1.8-.2-3.6-.9-3.6-3.9 0-.9.3-1.6.8-2.1-.1-.2-.4-1 .1-2.1 0 0 .7-.2 2.2.8a7.6 7.6 0 0 1 4 0c1.5-1 2.2-.8 2.2-.8.5 1.1.2 1.9.1 2.1.5.5.8 1.2.8 2.1 0 3-1.8 3.7-3.6 3.9.3.3.5.8.5 1.5v2.2c0 .2.1.5.6.4A8 8 0 0 0 8 0z"/></svg>';
  return "";
}

async function requestSignInLink(email) {
  const button = $("#signin-send");
  if (button) button.disabled = true;
  try {
    await api("/api/auth/link", { method:"POST", body:JSON.stringify({ email }) });
    $("#signin-form")?.classList.add("hidden");
    const sent = $("#signin-sent");
    if (sent) { sent.textContent = `Check your email — a sign-in link is on its way to ${email}. It works once, for 15 minutes.`; sent.classList.remove("hidden"); }
  } catch (error) {
    toast(error.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}

async function signOut() {
  try { await api("/api/auth/signout", { method:"POST", body:"{}" }); } catch { /* the cookie is gone either way */ }
  location.replace("/");
}

function applyAccessMode() {
  const session = state.session || {};
  renderAccount();
  // Before the early return below: a local Studio has a platform surface too, and it is the
  // one where most of it says "ready".
  renderPlatformStrip();
  renderPlatforms();
  renderStudioLink();
  renderSetup();
  if (session.access !== "anonymous" && session.access !== "account") return;
  const signedIn = session.access === "account";
  const accepts = new Set(session.accepts || ["url"]);
  // A target this Studio cannot START is still a thing tapp does — on the person's own machine.
  // It used to be deleted from the screen, which is how a cross-platform product came to look
  // like a website checker; then dimmed but offered (ADR-0010), so a stranger learned what the
  // page could not do by trying it. Now the self-host card names it, with the command, before
  // anyone types it (ADR-0011): an example nobody can start here is not offered as something to
  // type here. Typing one anyway still gets the "here is where that runs" answer.
  for (const button of document.querySelectorAll("[data-kind]")) {
    const kind = button.dataset.kind;
    const usable = kind === "url" ? accepts.has("url") : accepts.has(kind);
    button.closest("li")?.classList.toggle("hidden", !usable);
  }
  $("#selfhost-card")?.classList.remove("hidden");
  $("#cloud-card")?.classList.toggle("hidden", signedIn);
  const lead = $("#selfhost-lead");
  if (lead && state.connectionLost) lead.innerHTML = `<strong>This page could not reach your machine at ${esc(state.connectionLost.origin)}</strong> (${esc(state.connectionLost.reason)}). If Chrome asked to access devices on your local network, allow it and run the command again. Otherwise open the Studio directly on your machine — the same thing, served from there: <a href="${esc(state.connectionLost.launch)}">${esc(state.connectionLost.origin)}</a>.`;
  const input = $("#prompt-input");
  if (input && !accepts.has("path")) input.placeholder = "A business name or website URL…";
  // Everything that only means something against a source repository: a target to build, a
  // runner, a release gate, a decision. A hosted visitor auditing a URL has none of them, and
  // showing the empty frames makes a working run look like a broken one.
  for (const node of document.querySelectorAll("[data-repo-only]")) node.classList.add("hidden");
  // "What the last run proved" reports a release decision. A read-only website audit never
  // produces one, so the panel can only ever say "No run yet" here.
  document.querySelector(".summary-panel")?.classList.add("hidden");
  // refreshSession() runs on every poll, so this must not overwrite a heading the current run
  // already set — that is what made "Website audit" revert to "tapp" when a run finished.
  if (!state.headingOwnedByRun) setHeading("tapp", signedIn ? "Give it a website. If there is a sign-in, I will ask you for a test account and remember it." : "Give it a public website and it will audit the pages read-only.");
  const note = $("#privacy-note-detail");
  if (note) note.textContent = signedIn
    ? "Public websites are explored in the cloud. Test accounts you give tapp are kept encrypted, used only to sign in, and never shown again."
    : "Public websites are audited read-only in the cloud; nothing is clicked. Sign in to go inside a site from here.";
  $("#actors-panel")?.classList.toggle("hidden", !signedIn);
  $("#journeys-panel")?.classList.toggle("hidden", !signedIn);
  $("#agent-panel")?.classList.toggle("hidden", !signedIn);
  $("#alerts-panel")?.classList.toggle("hidden", !signedIn);
  $("#admin-nav")?.classList.toggle("hidden", !state.session?.admin);
}

// The test accounts tapp holds, by application — names and what is held, never a value.
function renderActors() {
  const node = $("#actors-list");
  if (!node) return;
  const apps = state.actors || [];
  const total = apps.reduce((sum, app) => sum + app.actors.length, 0);
  setCount("#actor-count", total);
  if (!total) { node.innerHTML = '<div class="empty">None yet. Explore a site with a sign-in and tapp will ask.</div>'; return; }
  node.innerHTML = apps.map((app) => `<div class="actor-app">${esc(app.host)}</div>${app.actors.map((actor) => {
    const held = [actor.hasCredentials ? "password set" : "", actor.hasSession ? `signed-in session · ${compactDate(actor.sessionSavedAt)}` : ""].filter(Boolean).join(" · ") || "nothing held";
    return `<div class="actor-row"><span><strong>${esc(actor.actor)}</strong><br><small>${esc(held)}</small></span><span></span><button class="quiet" type="button" data-forget-host="${esc(app.host)}" data-forget-actor="${esc(actor.actor)}">Forget</button></div>`;
  }).join("")}`).join("");
}

// Tokens are labels and dates here; the value exists once, in the card below, and never again.
function renderTokens() {
  const node = $("#token-list");
  if (!node) return;
  const tokens = state.tokens || [];
  setCount("#token-count", tokens.length);
  const reveal = state.newToken ? `<div class="token-reveal">
      <p><b>Copy this now — it is not shown again.</b> Give your coding agent these two values:</p>
      <code id="token-value">export TAPP_STUDIO=${esc(location.origin)}
export TAPP_TOKEN=${esc(state.newToken.token)}</code>
      <p>Then it can ask <code style="display:inline;padding:2px 5px">tapp report --journeys</code> and replay one with <code style="display:inline;padding:2px 5px">tapp run &lt;journey&gt;</code>.</p>
      <div class="ask-actions"><button type="button" class="primary" data-copy-token>Copy</button><button type="button" class="quiet" data-dismiss-token>Done</button></div>
    </div>` : "";
  const rows = tokens.length
    ? tokens.map((token) => `<div class="token-row"><span><strong>${esc(token.label)}</strong><br><small>created ${esc(compactDate(token.createdAt))}${token.lastUsedAt ? ` · last used ${esc(compactDate(token.lastUsedAt))}` : " · never used"}</small></span><button class="quiet" type="button" data-revoke-token="${esc(token.id)}">Revoke</button></div>`).join("")
    : '<div class="empty">No tokens yet.</div>';
  node.innerHTML = reveal + rows;
}

// The owner's view of their own deployment: who signed up, what is failing, how it is being used.
async function loadAdmin() {
  if (!state.session?.admin) { state.admin = null; return; }
  state.admin = await api("/api/admin/overview").catch(() => null);
}

function renderAdmin() {
  $("#admin-nav")?.classList.toggle("hidden", !state.session?.admin);
  const node = $("#admin-body");
  if (!node) return;
  const data = state.admin;
  if (!data) { node.innerHTML = '<div class="empty">Nothing to show yet.</div>'; return; }
  const totals = data.accounts.reduce((sum, account) => ({
    journeys: sum.journeys + account.journeys, failing: sum.failing + account.failing,
  }), { journeys: 0, failing: 0 });
  const stat = (value, label, tone = "") => `<div class="${esc(tone)}"><strong>${esc(String(value))}</strong><small>${esc(label)}</small></div>`;
  const owner = (email) => (data.admins || []).includes(String(email).toLowerCase());
  const activity = data.activity || { today: {}, week: {}, recent: [], people: [] };
  const count = (bucket, ...names) => names.reduce((sum, name) => sum + (bucket[name] || 0), 0);

  // The log says what happened; these are the few verbs worth counting.
  const period = (bucket) => [
    stat(count(bucket, "signin.done"), "sign-ins"),
    stat(count(bucket, "audit.start"), "audits"),
    stat(count(bucket, "explore.start"), "explorations"),
    stat(count(bucket, "journey.kept"), "journeys kept"),
    stat(count(bucket, "journey.run", "journey.checked"), "journey runs"),
    stat(count(bucket, "visitor.new"), "new visitors"),
  ].join("");

  const whatHappened = (entry) => {
    const host = entry.host ? ` · ${esc(entry.host)}` : "";
    const map = {
      "visitor.new": "arrived", "signin.done": `signed in${entry.provider ? ` with ${esc(entry.provider)}` : ""}`,
      "signin.link": "asked for a sign-in link", "signin.oauth.refused": `sign-in refused (${esc(entry.reason || "")})`,
      "signin.access.refused": "sign-in refused", "audit.start": "started a read-only audit", "audit.done": "finished an audit",
      "explore.start": "went inside a site", "journey.kept": "kept a journey", "journey.run": "ran a journey",
      "journey.checked": "daily check", "journey.imported": "added a journey", "token.issued": "created an agent token",
      "refused": `refused: ${esc(entry.reason || "")}`, "scanned": "automated probes refused", "rollup": "hourly rollup",
    };
    const what = map[entry.event] || esc(entry.event);
    const extra = entry.event === "audit.done" ? ` — ${esc(String(entry.findings ?? "?"))} finding(s) over ${esc(String(entry.pagesAudited ?? "?"))} page(s)`
      : entry.event === "journey.run" || entry.event === "journey.checked" ? ` — ${entry.passed ? "passed" : "FAILED"}` : "";
    return `${what}${host}${extra}`;
  };

  node.innerHTML = `
    <section class="panel section">
      <div class="section-heading compact"><div><p class="eyebrow">Last 24 hours</p><h2>What happened today</h2></div></div>
      <div class="run-stats">${period(activity.today)}</div>
      <div class="section-heading compact" style="margin-top:14px"><div><p class="eyebrow">Last 7 days</p><h2>And this week</h2></div></div>
      <div class="run-stats">${period(activity.week)}</div>
      <p class="muted">Release <code>${esc(data.release)}</code> · up since ${esc(compactDate(data.startedAt))} · sign-in via <b>${esc(data.signInProvider)}</b> · kept journeys re-checked every ${esc(String(data.journeyCheckHours))}h · ${esc(String(data.totalRuns))} runs on disk · ${esc(String(activity.logged))} logged events${activity.since ? ` since ${esc(compactDate(activity.since))}` : ""}.</p>
    </section>

    <section class="panel section">
      <div class="section-heading compact"><div><p class="eyebrow">People</p><h2>Who has been here <i class="zero">${activity.people.length}</i></h2><p>Signed-in accounts, and anonymous visitors by the first eight characters of their cookie — enough to tell two people apart, not enough to be a handle. No IP addresses are kept.</p></div></div>
      ${activity.people.length ? activity.people.map((p) => `<div class="actor-row"><span><strong>${p.kind === "account" ? "account" : "visitor"} ${esc(p.id.split(":")[1])}</strong><br><small>first seen ${esc(compactDate(p.first))} · last ${esc(compactDate(p.last))}</small></span><span><small>${esc(Object.entries(p.events).map(([k, v]) => `${k.replace(/\./g, " ")} ×${v}`).join(" · ").slice(0, 90) || "—")}</small></span><span><small>${esc(p.hosts.join(", ") || "—")}</small></span></div>`).join("") : '<div class="empty">Nobody yet. Activity is recorded from the release that introduced this log.</div>'}
    </section>

    <section class="panel section">
      <div class="section-heading compact"><div><p class="eyebrow">Demand</p><h2>What people wanted that this Studio could not do</h2><p>“Turned away” is somebody who actually pointed tapp at a target it could not start here — the stronger signal, because they tried. “Asked for” is somebody pressing the button on the Platforms page.</p></div></div>
      ${(data.demand || []).length ? (data.demand).map((platform) => `<div class="actor-row"><span><strong>${esc(platform.label)}</strong><br><small>${esc(PLATFORM_STATE_LABEL[platform.state] || platform.state)}</small></span><span><small>${esc(String(platform.turnedAway))} turned away</small></span><span><small>${esc(String(platform.askedFor))} asked for</small></span></div>`).join("") : '<div class="empty">Nothing recorded yet.</div>'}
    </section>

    <section class="panel section">
      <div class="section-heading compact"><div><p class="eyebrow">Accounts</p><h2>People with a tapp account <i class="zero">${data.accounts.length}</i></h2><p>Test accounts are counted, never shown — tapp cannot show them.</p></div></div>
      ${data.accounts.length ? data.accounts.map((account) => `<div class="actor-row"><span><strong>${esc(account.email)}</strong>${owner(account.email) ? ' <small class="journey-status passing">owner</small>' : ` ${planPill(account.plan)}`}<br><small>joined ${esc(compactDate(account.createdAt))}${account.lastSeenAt ? ` · last seen ${esc(compactDate(account.lastSeenAt))}` : ""}</small></span><span><small>${account.journeys} journey${account.journeys === 1 ? "" : "s"}${account.failing ? ` · <b class="journey-status failing">${account.failing} failing</b>` : ""}${account.neverRun ? ` · ${account.neverRun} never run` : ""}<br>${account.testAccounts} test account${account.testAccounts === 1 ? "" : "s"} · ${account.tokens} token${account.tokens === 1 ? "" : "s"}</small></span><span class="journey-actions">${owner(account.email) ? "" : `<button class="quiet" type="button" data-plan-account="${esc(account.id)}" data-plan-kind="trial" data-plan-days="30">+30 days</button>${account.plan?.kind === "paid" ? "" : `<button class="quiet" type="button" data-plan-account="${esc(account.id)}" data-plan-kind="paid">Mark paid</button>`}`}</span></div>`).join("") : '<div class="empty">Nobody has signed in yet.</div>'}
    </section>

    <section class="panel section">
      <div class="section-heading compact"><div><p class="eyebrow">Runs</p><h2>Every run still on disk <i class="zero">${data.totalRuns}</i></h2><p>Newest first. Evidence belongs to whoever started the run; this is the ledger, not their screenshots.</p></div></div>
      ${(data.recentRuns || []).length ? (data.recentRuns).map((run) => `<div class="actor-row"><span><strong>${esc(run.kind)}</strong> · ${esc(run.target || "—")}<br><small><code>${esc(run.id)}</code></small></span><span><small>${run.at ? esc(compactDate(run.at)) : "—"}</small></span><span><small>${esc(String(run.owner).slice(0, 20))}</small></span></div>`).join("") : '<div class="empty">No runs yet.</div>'}
    </section>

    <section class="panel section">
      <div class="section-heading compact"><div><p class="eyebrow">Log</p><h2>Recent activity</h2><p>The last ${(activity.recent || []).length} things that happened, newest first.</p></div></div>
      ${(activity.recent || []).length ? `<ul class="detail-list">${activity.recent.map((entry) => `<li><small>${esc(compactDate(entry.at))}</small> · ${entry.account ? `account ${esc(entry.account)}` : entry.visitor ? `visitor ${esc(entry.visitor)}` : "—"} · ${whatHappened(entry)}</li>`).join("")}</ul>` : '<div class="empty">Nothing logged yet on this release.</div>'}
    </section>`;
}

// Being told, rather than having to look. The URL is write-only: once set, the Studio shows
// which host it points at and when it last delivered, never the URL — anyone holding it can post
// into that channel.
async function loadAlerts() {
  if (state.session?.access !== "account") { state.alerts = null; return; }
  state.alerts = await api("/api/alerts").catch(() => null);
}

function renderAlerts() {
  const node = $("#alerts-body");
  if (!node) return;
  const alerts = state.alerts;
  const delivery = alerts?.lastDelivery;
  const last = delivery
    ? `<p class="muted">Last post: ${esc(compactDate(delivery.at))} · ${esc(delivery.journey || "")} · ${delivery.delivered ? "delivered" : `not delivered — ${esc(delivery.reason || "")}`}</p>`
    : "";
  node.innerHTML = alerts?.configured
    ? `<div class="actor-row"><span><strong>Posting to ${esc(alerts.host)}</strong><br><small>set ${esc(compactDate(alerts.updatedAt))}</small></span><span></span><span class="journey-actions"><button class="quiet" type="button" data-alert-test>Send a test</button><button class="quiet" type="button" data-alert-clear>Stop</button></span></div>${last}`
    : `<form id="alerts-form" class="signin-row"><input id="alert-webhook" type="url" placeholder="https://hooks.slack.com/services/…" required><button class="primary" type="submit">Save</button></form><p class="muted">tapp posts a test message when you save, so you know it works before anything breaks.</p>${last}`;
}

async function saveAlerts(webhook) {
  try {
    state.alerts = await api("/api/alerts", { method: "POST", body: JSON.stringify({ webhook }) });
    renderAlerts();
    toast(webhook ? "Saved — check the channel for the test message." : "Stopped posting.");
  } catch (error) { toast(error.message, true); }
}

async function testAlerts() {
  try {
    state.alerts = await api("/api/alerts/test", { method: "POST", body: "{}" });
    renderAlerts();
    toast("Posted. Check the channel.");
  } catch (error) { toast(error.message, true); }
}

async function loadTokens() {
  if (state.session?.access !== "account") { state.tokens = []; return; }
  state.tokens = (await api("/api/tokens").catch(() => ({ tokens: [] }))).tokens || [];
}

async function createToken() {
  const label = (prompt("What is this token for?", "coding agent") || "").trim();
  if (label === "") return;
  try {
    state.newToken = await api("/api/tokens", { method: "POST", body: JSON.stringify({ label }) });
    await loadTokens();
    renderTokens();
  } catch (error) { toast(error.message, true); }
}

async function revokeToken(id) {
  await api(`/api/tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
  state.newToken = null;
  await loadTokens();
  renderTokens();
  toast("Revoked. That agent can no longer act as you.");
}

async function forgetActor(host, actor) {
  await api(`/api/actors/${encodeURIComponent(host)}/${encodeURIComponent(actor)}`, { method:"DELETE" });
  state.actors = (state.actors || []).map((app) => app.host === host ? { ...app, actors: app.actors.filter((a) => a.actor !== actor) } : app).filter((app) => app.actors.length);
  renderActors();
  toast(`Forgot ${actor} on ${host}. tapp will ask again next time.`);
}

// Someone who already owns journeys comes back to check on them, not to start something new —
// and the prompt screen is the whole page until a run happens. Give them the way in.
function renderOwnedLink() {
  const slot = $("#owned-link");
  if (!slot) return;
  const journeys = state.journeys?.length || 0;
  const brands = state.brands?.length || 0;
  const show = (state.session?.access === "account" || state.session?.mode === "local") && (journeys > 0 || brands > 0);
  slot.classList.toggle("hidden", !show);
  const parts = [brands ? `${brands} brand${brands === 1 ? "" : "s"}` : "", journeys ? `${journeys} journey${journeys === 1 ? "" : "s"}` : ""].filter(Boolean);
  if (show) slot.innerHTML = `<button type="button" class="quiet" data-open-owned>You have ${parts.join(" and ")} — see how they are doing →</button>`;
}

function showPrompt() {
  $("#source-onboarding").classList.remove("hidden");
  $("#product-shell").classList.add("hidden");
  setTimeout(() => $("#prompt-input")?.focus(), 50);
}

function showProduct() {
  $("#source-onboarding").classList.add("hidden");
  $("#product-shell").classList.remove("hidden");
}

function renderRepositoryChrome() {
  const repositories = state.session?.repositories || [];
  const current = state.project?.repository || state.session?.repository;
  const switcher = $("#repository-switcher");
  switcher.classList.toggle("hidden", repositories.length < 2);
  switcher.innerHTML = repositories.map((repository) => `<option value="${esc(repository.id)}" ${repository.id === current?.id ? "selected" : ""}>${esc(repository.name)}</option>`).join("");
  $("#refresh-project").classList.toggle("hidden", !current);
  if (!current) return;
  $("#sidebar-project-name").textContent = state.project?.application?.name || current.name;
  $("#sidebar-project-source").textContent = current.source?.label || current.root || "Repository";
  $("#project-avatar").textContent = (state.project?.application?.name || current.name || "T").slice(0, 1).toUpperCase();
}

function setCount(id, value) {
  const node = $(id);
  node.textContent = value;
  node.classList.toggle("zero", !value);
}

function renderTargets() {
  const targets = state.project?.targets || [];
  chooseDefaultTarget();
  const requiresChoice = targets.length > 1 && !currentTarget();
  $("#target-stage").classList.toggle("requires-choice", requiresChoice);
  $("#target-choice-callout").classList.toggle("hidden", !requiresChoice);
  $("#targets").innerHTML = targets.length ? targets.map((target) => {
    const selected = target.id === state.selectedTargetId;
    const detail = target.platform === "ios" ? `${target.build?.proposedScheme || "scheme unresolved"} · ${target.runtime?.surface || "iOS Simulator"}`
      : target.platform === "android" ? `${target.runtime?.applicationId || "application id unresolved"} · ${target.build?.task || "assembleDebug"}`
      : `${target.runtime?.management || "runtime unresolved"} · ${target.build?.start || target.build?.tool || "web"}`;
    return `<button type="button" class="target-card ${selected ? "selected" : ""}" data-target-id="${esc(target.id)}" aria-pressed="${selected ? "true" : "false"}"><span class="platform-icon ${esc(target.platform)}">${esc(target.platform === "ios" ? "" : target.platform === "android" ? "▲" : "⌁")}</span><span><strong>${esc(target.name)}</strong><small>${esc(pretty(target.platform))} · ${esc(detail)}</small></span><em class="target-state ${esc(target.status || "")}">${esc(pretty(target.status || "detected"))}</em></button>`;
  }).join("") : (state.project?.state?.inspected ? '<div class="empty">No iOS, Android or web target was detected in this repository.</div>' : '<div class="empty">Inspecting the repository for iOS, Android and web targets…</div>');
  const target = currentTarget();
  $("#target-status").textContent = target ? `${pretty(target.platform)} · ${target.name}` : targets.length > 1 ? "Selection required" : "No target selected";
  $("#sidebar-target").textContent = target ? `${pretty(target.platform)} · ${target.name}` : "Select a target";
  $("#sidebar-runner").textContent = target ? (state.session?.runners?.find((runner) => runner.platform === target.platform)?.label || "Runner resolves at execution") : "Runner not selected";
  const appId = target?.runtime?.bundleId || target?.runtime?.applicationId || target?.build?.bundleId || "";
  $("#sidebar-app-row").classList.toggle("hidden", !appId);
  $("#sidebar-app-id").textContent = appId;
  renderDeviceChrome();
  $("#runtime-row").classList.toggle("hidden", !targets.length);
  $("#serial-field").classList.toggle("hidden", target?.platform !== "android");
  $("#explore").disabled = !target;
  $("#command-run").disabled = !target || !!state.activeJob;
  $("#run-gate").disabled = !target || !!state.activeJob;
  $("#explore").textContent = target && targets.length > 1 ? `Build & explore ${target.name}` : "Build, launch & explore";
  $("#start-session").disabled = !target || state.live?.active === true;
  $("#explore-help").textContent = !target ? (targets.length > 1 ? `Choose one of the ${targets.length} detected targets. Tapp will not select one for you.` : "A runnable target is needed first.")
    : target.platform === "ios" ? "Builds the selected scheme for an iOS simulator, installs it, then explores."
    : target.platform === "android" ? "Builds the selected Gradle application, installs its APK, then explores."
    : "Builds and starts the selected repository web application, then explores it in Chromium.";
}

// The device frame takes the platform's real shape: a phone is tall, a browser is wide. The stage
// gives it every pixel it can, so the frame class drives the aspect ratio and the stage the size.
function renderDeviceChrome() {
  const platform = currentPlatform();
  const target = currentTarget();
  $("#device-frame").className = `device-frame ${platform || "ios"}`;
  $("#stage").className = `stage ${platform || "ios"}`;
  $("#device-feed-label").textContent = platform === "android" ? "Android" : platform === "web" ? "Chromium" : "iPhone";
  $("#device-meta-device").textContent = platform === "ios" ? ((!state.promptRun && target?.runtime?.surface) || "iOS Simulator")
    : platform === "android" ? (target?.runtime?.serial || "Android emulator / device")
    : platform === "web" ? "Local Chromium" : "—";
}

// The device panel shows whichever real surface exists right now: an interactive session's frame,
// else the newest screenshot the running operation wrote. Nothing is synthesized.
function frameSource() {
  if (state.live?.active) return "/api/live-session/frame";
  if (state.activeJob && state.jobHasFrame) return `/api/jobs/${state.activeJob}/frame`;
  return "";
}

function refreshLiveFrame() {
  clearTimeout(state.frameTimer);
  const source = frameSource();
  if (!source) { stopLiveFrames(); return; }
  const image = $("#live-frame-image");
  const loading = $("#live-frame-loading");
  $("#device-placeholder").classList.add("hidden");
  if (!image.naturalWidth) loading.classList.remove("hidden");
  image.onload = () => { loading.classList.add("hidden"); scheduleLiveFrame(); };
  image.onerror = () => { loading.textContent = "Live frame could not be captured. The semantic controls remain available."; scheduleLiveFrame(); };
  image.src = assetUrl(`${source}?at=${Date.now()}`);
}
function scheduleLiveFrame() { clearTimeout(state.frameTimer); if (frameSource()) state.frameTimer = setTimeout(refreshLiveFrame, 1500); }
function stopLiveFrames() { clearTimeout(state.frameTimer); state.frameTimer = null; }

function renderLiveSession() {
  const live = state.live || { active:false };
  $("#live-session-panel").classList.toggle("hidden", !live.active);
  if (!live.active) {
    if (!frameSource()) stopLiveFrames();
    const hasFrame = !!$("#live-frame-image").getAttribute("src");
    $("#live-frame-loading").classList.toggle("hidden", hasFrame || !frameSource());
    $("#device-placeholder").classList.toggle("hidden", hasFrame);
    // While a run is starting there is genuinely nothing to show yet — a browser is launching —
    // but telling someone to "run a release check" while their run is already going reads as
    // though nothing happened. Say what is actually true.
    const waiting = !!state.activeJob && !hasFrame;
    const title = $("#device-placeholder-title");
    const detail = $("#device-placeholder-detail");
    if (title) title.textContent = waiting ? "Opening the browser…" : "No live feed yet";
    if (detail) detail.textContent = waiting
      ? "The first screen appears here as soon as the page is rendered."
      : "Run a release check or open a live session to see the real application here.";
    if (!state.activeJob) $("#live-screen-title").textContent = hasFrame ? $("#live-screen-title").textContent : "—";
    renderDeviceChrome();
    return;
  }
  renderDeviceChrome();
  $("#live-screen-title").textContent = live.screenTitle || live.targetName || "Running target";
  $("#live-platform").textContent = `${pretty(live.platform)} · ${live.targetName || "live target"}`;
  $("#live-recorded-steps").textContent = `${live.recordedSteps || 0} recorded step${live.recordedSteps === 1 ? "" : "s"}`;
  $("#save-live-flow").disabled = !live.recordedSteps;
  const controls = (live.elements || []).filter((element) => element.label || element.id);
  $("#live-control-count").textContent = `${controls.length} available`;
  $("#live-control-list").innerHTML = controls.length ? controls.map((element, index) => {
    const target = element.id || element.label;
    const input = element.role === "input" || element.secure || /input|textfield|edittext|textarea|secure/i.test(element.type);
    return `<button class="live-control" data-live-control="${index}" data-live-target="${esc(target)}" data-live-input="${input ? "true" : "false"}" ${element.enabled === false || (!element.hittable && !input) ? "disabled" : ""}><span><strong>${esc(element.label || element.id)}</strong><small>${esc(element.id || "No stable identifier")} · ${esc(element.type || element.role || "control")}</small></span><em>${input ? "fill" : element.clickable ? "tap" : "inspect"}</em></button>`;
  }).join("") : '<div class="empty">The current screen exposed no semantic controls. Add accessibility identifiers to the app to drive it here.</div>';
  refreshLiveFrame();
}

function renderRequirements() {
  const requirements = state.project?.requirements || [];
  $("#requirements").innerHTML = requirements.length ? `<ul class="requirements">${requirements.map((item) => `<li class="${item.severity === "blocking" ? "blocking" : ""}"><span>${item.severity === "blocking" ? "!" : "i"}</span><div><b>${esc(item.message)}</b><small>${esc(item.remediation || "")}</small></div></li>`).join("")}</ul>` : "";
}

function latestRun() { return (state.project?.evidence || []).find((run) => run.report) || null; }

function renderDecision(run) {
  const latest = run || latestRun();
  const card = $("#decision-card");
  if (!latest) {
    card.className = "decision-card neutral";
    $("#decision-title").textContent = "Not evaluated";
    $("#decision-detail").textContent = "Run a conclusive release gate to establish evidence.";
    $("#overview-evidence").innerHTML = '<div class="empty">No run yet.</div>';
    return;
  }
  const report = latest.report;
  const outcome = report.gate?.outcome || (report.gate?.failed === true ? "fail" : report.inconclusive ? "inconclusive" : report.gate ? "pass" : null);
  const cssClass = { pass: "ready", fail: "blocked", inconclusive: "caution" }[outcome] || "caution";
  card.className = `decision-card ${cssClass}`;
  $("#decision-title").textContent = outcome === "fail" ? "Do not merge" : outcome === "inconclusive" ? "Inconclusive" : outcome === "pass" ? "Ready to merge" : "Observed — not a release decision";
  $("#decision-detail").textContent = report.gate?.reasons?.join(" · ") || report.headline || "Review the evidence below.";
  $("#overview-evidence").innerHTML = `<div class="latest-run-line"><span class="verdict-dot ${esc(cssClass)}"></span><div><strong>${esc(report.headline || pretty(cssClass))}</strong><small>${esc(pretty(report.platform || "unknown"))} · ${compactDate(latest.createdAt)} · ${(report.contracts || []).filter((item) => item.passed).length}/${(report.contracts || []).length} contracts passed</small></div></div><p>${esc((report.gate?.reasons || ["No blocking release-gate reason reported."])[0])}</p>${reportLink(report)}`;
}

// Runs are three kinds in one list: gate runs on the repository, explorations started from the
// prompt, and read-only website audits. Each opens the report page the engine wrote.
function allRuns() {
  const gates = (state.project?.evidence || []).map((run) => ({ ...run, kind:"gate" }));
  const explores = (state.explores || []).map((run) => ({ id:run.id, createdAt:run.createdAt, kind:"explore", explore:run }));
  const audits = (state.audits || []).map((audit) => ({ id:audit.id, createdAt:audit.createdAt, kind:"audit", audit }));
  return [...gates, ...explores, ...audits].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
}

// The journeys the open repository has committed under .tapp/flows/. This is the thing a
// person owns; the engine has listed them all along and the Studio never showed them.
// The journeys this person owns, with how the last replay went. A repository's committed flows
// come grouped by folder; kept journeys (from a run that got somewhere) are flat. Both replay
// the same way and both show the same status pill.
function journeyStatus(status) {
  if (!status) return '<span class="journey-status never">never run</span>';
  return `<span class="journey-status ${status.passed ? "passing" : "failing"}">${status.passed ? "passing" : "failing"} · ${esc(compactDate(status.at))}</span>`;
}

// The link from this machine to an account on a hosted Studio (ADR-0011 §4). Local only.
function renderStudioLink() {
  const panel = $("#link-panel");
  const body = $("#link-body");
  if (!panel || !body) return;
  const local = state.session?.mode === "local";
  panel.classList.toggle("hidden", !local);
  if (!local) return;
  const link = state.session?.studioLink;
  body.innerHTML = link
    ? `<div class="link-state"><span class="journey-status passing">connected</span><span>${esc(link.email || "")} · <small>${esc(link.origin)}</small></span><button class="quiet" type="button" data-unlink-studio>Disconnect</button></div>`
    : linkFormMarkup();
}

function linkFormMarkup() {
  return `<form class="link-form" data-link-form autocomplete="off">
        <input name="origin" type="url" value="https://app.runtapp.com" aria-label="Studio URL" spellcheck="false">
        <input name="token" type="password" placeholder="tapp_… — a token from your Studio, under “Your coding agent”" aria-label="Token" autocomplete="off" required>
        <div class="ask-actions"><button class="primary" type="submit">Connect</button><small>The token is kept on this machine only, readable by you.</small></div>
      </form>`;
}

// ——— Setting this machine up (ADR-0012) ——————————————————————————————————————————————————
// The journey's first screen on a local Studio: the runtime, the agent on your own plan, what
// each target needs with the exact fix, and the account. Collapses to one line once ready.
async function loadSetup() {
  if (state.session?.mode !== "local") { state.setup = null; return; }
  state.setup = await api("/api/setup").catch(() => null);
  if (state.setup) state.engines = { engines: state.setup.engines, selected: state.setup.selected };
}

function setupEngine() {
  return (state.setup?.engines || []).find((engine) => engine.id === state.setup?.selected) || null;
}

function renderSetup() {
  const card = $("#setup-card");
  if (!card) return;
  const local = state.session?.mode === "local";
  card.classList.toggle("hidden", !local);
  if (!local) return;
  const steps = $("#setup-steps");
  const setup = state.setup;
  if (!setup) { steps.innerHTML = '<li class="empty">Checking this machine…</li>'; return; }
  const engine = setupEngine();
  const agentOk = !!(engine?.usable && engine?.drives);
  const readyTargets = (setup.targets || []).filter((t) => t.ready).map((t) => t.label);
  let stored = null;
  try { stored = localStorage.getItem("tapp.setupCollapsed"); } catch { /* fine */ }
  const collapsed = state.setupCollapsed ?? (stored !== null ? stored === "1" : agentOk && readyTargets.length > 1);
  card.classList.toggle("collapsed", collapsed);
  $("#setup-toggle").textContent = collapsed ? "Show" : "Hide";
  $("#setup-title").textContent = agentOk ? "This machine is ready" : "Set up tapp here";
  const agentWord = !engine ? "no agent signed in" : engine.usable ? `${engine.label}${engine.billing === "plan" ? ` on your ${engine.account?.plan ? engine.account.plan[0].toUpperCase() + engine.account.plan.slice(1) : engine.plan} plan` : engine.billing === "api-key" ? " on an API key" : ""}` : `${engine.label} not signed in`;
  $("#setup-sub").textContent = `${agentWord} · ${readyTargets.length ? `${readyTargets.join(", ")} ready` : "no target ready yet"} · ${setup.link ? `reports to ${setup.link.email || setup.link.origin}` : "not linked to an account"}`;

  // What tapp can put on this machine itself, and what only the person can finish (ADR-0015).
  // Each step's button sits where that thing is already described, and one button at the top
  // does every step that needs nobody's permission.
  const plan = setup.plan || [];
  const planById = Object.fromEntries(plan.map((step) => [step.id, step]));
  const automatic = plan.filter((step) => step.automatic && step.state === "ready");
  const installAll = $("#setup-install-all");
  if (installAll) {
    installAll.classList.toggle("hidden", !automatic.length || !!state.activeJob);
    installAll.textContent = automatic.length > 1 ? `Set this machine up — ${automatic.length} things` : automatic.length ? `Install ${automatic[0].label}` : "Set this machine up";
    installAll.title = automatic.length ? `${automatic.map((step) => step.label).join(", ")} — installed under your account in this machine's tapp folder. Nothing else is touched.` : "";
  }
  const installButton = (id) => {
    const step = planById[id];
    if (!step || step.state === "done") return "";
    const label = step.automatic ? `Install ${step.label}` : `Open ${step.label}`;
    return ` <button class="quiet" type="button" data-setup-install="${esc(id)}" title="${esc(step.why)}">${esc(label)}</button>`;
  };
  const mark = (ok, warn = false) => ok ? "✓" : warn ? "⚠️" : "○";
  const pill = (e) => e.state === "ok" ? `<span class="journey-status passing">signed in</span>` : e.state === "warning" ? `<span class="journey-status warning">${esc(e.billing === "api-key" ? "API key" : "not signed in")}</span>` : `<span class="journey-status never">not installed</span>`;
  const r = setup.runtime || {};
  const runtimeIssue = r.pyyaml === false ? " Flow replay needs PyYAML: <code>python3 -m pip install pyyaml</code>." : r.disk?.level === "blocked" ? ` ${esc(r.disk.message || "Disk is full.")}` : "";
  const runtime = `<li class="setup-step"><i>${mark(!runtimeIssue, true)}</i><div><h3>Runtime</h3><p>tapp v${esc(r.version || "")} · Node ${esc(r.node || "")}${r.python ? ` · ${esc(r.python)}` : ""}.${runtimeIssue}</p></div></li>`;

  const claude = (setup.engines || []).find((e) => e.id === "claude");
  const codex = (setup.engines || []).find((e) => e.id === "codex");
  const engineRows = (setup.engines || []).map((e) => `<li class="engine-line"><span>${pill(e)}</span><span><strong>${esc(e.label)}</strong>${e.id === setup.selected && e.usable ? ' <small class="journey-status passing" style="display:inline">drives the chat</small>' : ""}<small>${esc(e.detail)}${e.fix ? ` ${esc(e.fix)}` : ""}${e.usable && !e.drives ? " Driving the chat from here comes next." : ""}</small>${e.usable && e.drives && e.id !== setup.selected ? `<button class="quiet" type="button" data-engine-select="${esc(e.id)}" style="margin-top:4px">Use</button>` : ""}${e.state === "missing" ? installButton(e.id) : ""}</span></li>`).join("");
  const codexSignIn = codex && codex.state !== "missing" && codex.billing !== "plan"
    ? (setup.deviceAuth
      ? `<div class="button-row"><span>1. Open <a href="${esc(setup.deviceAuth.url)}" target="_blank" rel="noreferrer">${esc(setup.deviceAuth.url)}</a> &nbsp; 2. Enter <code>${esc(setup.deviceAuth.code)}</code> — waiting for you to finish…</span><button class="quiet" type="button" data-codex-cancel>Cancel</button></div>`
      : `<div class="button-row"><button class="quiet" type="button" data-codex-signin>Sign in with ChatGPT</button><small>You get a link and a code to finish on any device.</small></div>`)
    : "";
  const apiKey = setup.apiKey?.set
    ? `<div class="button-row"><span>API key on file ${esc(setup.apiKey.hint)} — bills per use.</span><button class="quiet" type="button" data-apikey-forget>Forget</button></div>`
    : `<form id="setup-apikey" autocomplete="off"><input name="key" type="password" placeholder="Or paste an Anthropic API key (sk-ant-…) — bills per use" aria-label="Anthropic API key" autocomplete="off" required><button class="quiet" type="submit">Save key</button></form><small class="muted">A Claude Max plan includes $100–200 a month of API credit: link a Console organisation under claude.ai → Settings → Billing and paste a key from it.</small>`;
  // tapp's own calls — drafting a journey, the optional notes on findings — on the person's
  // ChatGPT plan, the way OpenAI allows an open-source app on their machine to (ADR-0012 §6).
  // Anthropic allows no such thing, and the card says so instead of hiding the asymmetry.
  const chatgpt = setup.chatgpt || {};
  const brain = chatgpt.signedIn
    ? `<div class="button-row"><span class="journey-status passing">signed in</span><span>ChatGPT plan${chatgpt.email ? ` · ${esc(chatgpt.email)}` : ""}${chatgpt.model ? ` · ${esc(chatgpt.model)}` : ""}</span><button class="quiet" type="button" data-chatgpt-signout>Sign out</button></div>`
    : chatgpt.pending
      ? `<div class="button-row"><span>Finish in the tab that opened — or <a href="${esc(chatgpt.pending.url)}" target="_blank" rel="noreferrer">open it again</a>. Waiting for you…</span><button class="quiet" type="button" data-chatgpt-cancel>Cancel</button></div>`
      : `<div class="button-row"><button class="quiet" type="button" data-chatgpt-signin>Sign in with ChatGPT</button><small>Opens ChatGPT in a new tab. The sign-in stays on this machine and goes to api.openai.com and nowhere else; revoke it any time in ChatGPT's settings.</small></div>`;
  const own = `<details class="own-checks"><summary>Optional: tapp's own checks on your ChatGPT plan</summary><p class="muted">Apart from the agent, a few things tapp does itself ask a model — drafting a journey from a goal, a note on each finding after a run. Signed in with ChatGPT, those run on your plan too. (Anthropic allows no Claude equivalent; a Claude Max plan's monthly API credit is the stand-in, through a key.)</p>${brain}</details>`;

  // Whether the agent may use this machine (ADR-0012 §3a): on, it runs commands, installs what a
  // target needs and edits the project, the way it would in a terminal; off, it only reads the
  // project and drives tapp's tools. The owner's switch, remembered on this machine.
  const hands = setup.hands !== false;
  const handsRow = `<label class="hands-row"><input type="checkbox" data-agent-hands ${hands ? "checked" : ""}> <span><strong>Let the agent use this machine</strong><small>${hands ? "On: it can run commands, install what a target needs, start the app and edit the project — like it would in your terminal, on your plan. Each turn says what it ran." : "Off: it only reads the project and drives tapp's tools. Nothing on this machine is run or changed."}</small></span></label>`;
  const agent = `<li class="setup-step"><i>${mark(agentOk, !!claude && claude.state !== "missing")}</i><div><h3>Your agent</h3><p>tapp signs you in to nothing and holds no token: it drives the coding agent you already signed in to — Claude Code or Codex — in the background on this computer, on your own plan.</p><ul>${engineRows}</ul>${handsRow}${codexSignIn}${apiKey}${own}</div></li>`;


  const targets = `<li class="setup-step"><i>${mark(readyTargets.length > 1, readyTargets.length === 1)}</i><div><h3>What you'll test</h3><p>What this machine has for each kind of app, and the one thing to install when something is missing.</p><ul>${(setup.targets || []).map((t) => `<li><span>${mark(t.ready)}</span><span><strong>${esc(t.label)}</strong>${t.items.map((i) => `<small>${i.ok ? "✓" : "○"} ${esc(i.text)}${i.fix ? ` — ${esc(i.fix)}` : ""}</small>`).join("")}${plan.filter((step) => step.target === t.id && step.state !== "done").map((step) => installButton(step.id)).join("")}</span></li>`).join("")}</ul></div></li>`;

  const account = `<li class="setup-step"><i>${mark(!!setup.link)}</i><div><h3>Your account <small>optional</small></h3><p>${setup.link ? `Journeys run here report to <strong>${esc(setup.link.email || setup.link.origin)}</strong>. <button class="quiet" type="button" data-unlink-studio>Disconnect</button>` : "Link this machine to your account on app.runtapp.com and journeys run here show up there with how they went. Nothing else leaves this machine."}</p>${setup.link ? "" : linkFormMarkup()}</div></li>`;
  steps.innerHTML = runtime + agent + targets + account;
}

// While a ChatGPT sign-in is open in another tab, look every few seconds for it to finish.
function watchChatGPTSignIn() {
  if (state.chatgptPoll) return;
  state.chatgptPoll = setInterval(async () => {
    await refreshSetup();
    const chatgpt = state.setup?.chatgpt;
    if (!chatgpt?.pending || chatgpt?.signedIn) {
      clearInterval(state.chatgptPoll); state.chatgptPoll = null;
      if (chatgpt?.signedIn) toast("Signed in with ChatGPT — tapp's own checks run on your plan.");
    }
  }, 3000);
}

async function installSetup(step) {
  showProduct();
  const result = await runOperation("setup", { step }, { input: step === "all" ? "Set this machine up" : step });
  await refreshSetup();
  const waiting = (result?.steps || []).filter((item) => item.waiting);
  const failed = (result?.steps || []).filter((item) => item.error);
  if (result?.nothingToDo) toast("This machine already has everything tapp can install.");
  else if (failed.length) toast(failed[0].error, true);
  else if (waiting.length) toast(waiting[0].waiting);
  else toast("Installed. This machine is ready.");
}

async function refreshSetup() {
  await loadSetup();
  renderSetup();
  renderEngines();
  renderChatPrompt();
}

// While a Codex device sign-in is open, look every few seconds for it to finish.
function watchDeviceAuth() {
  if (state.deviceAuthPoll) return;
  state.deviceAuthPoll = setInterval(async () => {
    await refreshSetup();
    const codex = (state.setup?.engines || []).find((e) => e.id === "codex");
    if (!state.setup?.deviceAuth || codex?.billing === "plan") {
      clearInterval(state.deviceAuthPoll); state.deviceAuthPoll = null;
      if (codex?.billing === "plan") toast("Codex is signed in with your ChatGPT plan.");
    }
  }, 3000);
}

// Brands kept to come back to (ADR-0013).
async function loadBrands() {
  if (!state.session || state.session.access === "anonymous") { state.brands = []; return; }
  state.brands = (await api("/api/brands").catch(() => ({ brands: [] }))).brands || [];
}

function renderBrands() {
  const panel = $("#brands-panel");
  const node = $("#brands-list");
  if (!panel || !node) return;
  const allowed = state.session?.access === "account" || state.session?.mode === "local";
  panel.classList.toggle("hidden", !allowed);
  if (!allowed) return;
  const brands = state.brands || [];
  setCount("#brand-count", brands.length);
  if (!brands.length) { node.innerHTML = '<div class="empty">No brands yet. Map one from a name or a website on the first screen.</div>'; return; }
  const news = (changes) => {
    const broke = changes.filter((c) => c.change === "broke").length;
    const recovered = changes.filter((c) => c.change === "recovered").length;
    const other = changes.length - broke - recovered;
    return [broke ? `<b class="journey-status failing">${broke} stopped answering</b>` : "", recovered ? `<b class="journey-status passing">${recovered} back</b>` : "", other ? `${other} other change${other === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
  };
  node.innerHTML = brands.map((b) => `<div class="journey-row"><span class="journey-platform web">brand</span><span class="journey-name">${esc(b.name || b.host)}<br><small>${esc(b.host)} · ${b.surfaces} surface${b.surfaces === 1 ? "" : "s"} · ${b.counts?.ok || 0} seen${b.counts?.warning ? ` · ${b.counts.warning} missing` : ""} · checked ${esc(compactDate(b.mappedAt))}${b.lastChanges?.length ? ` · ${news(b.lastChanges)}` : ""}${latestAuditFor(state.audits, b.url) ? ` · audit: ${esc(auditCountsLine(latestAuditFor(state.audits, b.url)))}` : ""}</small></span><span></span><span class="journey-actions"><button class="quiet" data-open-brand="${esc(b.slug)}">Open</button><button class="quiet" data-brand-site="${esc(b.url)}" title="Map it again and see what changed">Check again</button><button class="quiet" data-forget-brand="${esc(b.slug)}">Forget</button></span></div>`).join("");
}

async function openBrand(slug) {
  const brand = await api(`/api/brands/${encodeURIComponent(slug)}`);
  state.brand = brand; state.brandOffer = null;
  state.promptRun = true; state.promptPlatform = "web";
  showProduct(); activateView("overview"); renderDeviceChrome(); renderChat();
  document.querySelector(".device-stage")?.classList.add("hidden");
  setHeading(brand.name || new URL(brand.url).host, `${brand.surfaces.length} surface${brand.surfaces.length === 1 ? "" : "s"} · last checked ${compactDate(brand.mappedAt)}.`, { owned: true });
  renderBrand();
}

function renderJourneys() {
  const node = $("#journeys-list");
  if (!node) return;
  const journeys = state.journeys || [];
  setCount("#journey-count", journeys.length);
  const note = $("#journeys-note");
  if (note) note.textContent = journeys.some((j) => j.source === "repo")
    ? "Committed under .tapp/flows/. Each replays exactly as written — no model, no key — and is what the release gate guards."
    : state.session?.access === "account"
      ? "Each replays exactly as written — no model, no key. Keep one from any run that got somewhere. tapp re-runs every kept journey daily and shows the result here."
      : "Each replays exactly as written — no model, no key. Keep one from any run that got somewhere; run it any time to prove it still works.";
  if (!journeys.length) { node.innerHTML = '<div class="empty">No journeys yet. Explore a site — when a run gets somewhere, tapp offers to keep it.</div>'; return; }
  const groups = new Map();
  for (const journey of journeys) { const key = journey.group || ""; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(journey); }
  // A reported journey ran on the owner's own machine: it is listed with where, and cannot be
  // run from here — the cloud has no flow for it, only the result (ADR-0011 §4).
  const row = (j) => `<div class="journey-row"><span class="journey-platform ${esc(j.platform || "web")}">${esc(j.platform || "web")}</span><span class="journey-name">${esc(j.name)}<br><small>${j.steps || 0} steps · ${journeyStatus(j.status)}${j.source === "reported" ? ` · runs on ${esc(j.machine || "your machine")}` : ""}</small></span><span></span><span class="journey-actions">${j.source === "reported" ? "" : `<button class="quiet" data-run-journey="${esc(j.slug)}" title="Replay this journey">▶ Run</button>`}${j.source === "kept" || j.source === "reported" ? `<button class="quiet" data-forget-journey="${esc(j.slug)}" title="Forget this journey">Forget</button>` : ""}</span></div>`;
  node.innerHTML = [...groups.entries()].sort(([a], [b]) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b))).map(([group, items]) =>
    group === ""
      ? items.map(row).join("")
      : `<details class="journey-group"${items.length <= 8 ? " open" : ""}><summary><span class="journey-group-name">${esc(group)}/</span><span class="journey-steps">${items.length}</span></summary>${items.map(row).join("")}</details>`
  ).join("");
}

async function loadJourneys() {
  if (!state.session || state.session.access === "anonymous") { state.journeys = []; return; }
  state.journeys = (await api("/api/journeys").catch(() => ({ journeys: [] }))).journeys || [];
}

async function runJourney(slug) {
  const name = String(slug).replace(/^\.tapp\/flows\//, "").replace(/\.ya?ml$/i, "");
  const known = (state.journeys || []).find((j) => j.slug === name);
  state.promptRun = true; state.promptPlatform = "web";
  showProduct(); activateView("overview"); renderDeviceChrome(); renderChat();
  document.querySelector(".device-stage")?.classList.remove("hidden");
  setHeading(known?.name || name, "Replaying the journey exactly as kept.", { owned: true });
  const result = await runOperation("run-flow", { name }, { input: name });
  if (result?.kind === "self-host") { answerSelfHost(result); return; }
  if (result?.kind === "journey") {
    pushLine({ kind: "summary", tone: result.passed ? "ready" : "blocked", pill: result.passed ? "Passed" : "Failed", text: `${result.name}: ${result.executed}/${result.total} steps${result.failed ? `, ${result.failed} failed` : ""}.` });
    renderChat();
    await loadJourneys(); renderJourneys();
  }
}

async function forgetJourney(slug) {
  await api(`/api/journeys/${encodeURIComponent(slug)}`, { method:"DELETE" });
  await loadJourneys(); renderJourneys();
  toast("Forgot that journey.");
}

// A run that got somewhere is worth keeping: offer it in the chat, with a name to edit.
async function offerJourney(result) {
  const captureId = result?.capture?.id;
  if (!captureId || !(result?.actionsPerformed > 0)) return;
  // Ask the server what the journey would be — its name comes from where the run went.
  let preview = null;
  try { preview = await api(`/api/captures/${encodeURIComponent(captureId)}/keep`, { method:"POST", body:JSON.stringify({ preview: true }) }); }
  catch { return; /* a run that only looked around is not offered */ }
  state.pendingKeep = { captureId, suggested: preview.name, steps: preview.steps, screens: preview.screens || [], signedIn: preview.signedIn };
  renderChat();
}

function renderKeepCard() {
  const keep = state.pendingKeep;
  if (!keep || state.activeJob) return "";
  return `<form class="chat-ask chat-keep" id="chat-keep" data-capture="${esc(keep.captureId)}">
    <div class="chat-ask-head"><span class="chat-icon">🧭</span><span>This run got somewhere${keep.signedIn ? ", signed in" : ""}: <b>${esc((keep.screens || []).join(" → "))}</b> (${keep.steps} steps). Keep it as a journey? It will replay exactly this path and tell you when it stops working.</span></div>
    <label class="ask-field"><span>Name</span><input name="name" type="text" value="${esc(keep.suggested)}" maxlength="120"></label>
    <div class="ask-actions"><button type="submit" class="primary">Keep</button><button type="button" class="quiet" data-keep="dismiss">Not now</button></div>
  </form>`;
}

async function keepJourney(form) {
  const captureId = form.dataset.capture;
  const name = form.elements.name.value.trim();
  try {
    const kept = await api(`/api/captures/${encodeURIComponent(captureId)}/keep`, { method:"POST", body:JSON.stringify({ name }) });
    state.pendingKeep = null;
    pushLine({ kind: "step", icon: "🧭", text: `Kept as “${kept.name}” — ${kept.steps} steps${kept.signedIn ? ", signs in as your test account" : ""}. Run it any time from Journeys.` });
    renderChat();
    await loadJourneys(); renderJourneys();
    toast(`Kept “${kept.name}”.`);
  } catch (error) { toast(error.message, true); }
}

// Not defects — what a person would notice and not like. Shown apart from issues, and labelled
// so nobody reads "nothing is broken" and "this is fine" as the same sentence.
function renderObservations(audit) {
  const observations = audit.observations || [];
  if (!observations.length) return "";
  return `<h3>Worth a look <i class="zero">${observations.length}</i></h3>
    <p class="muted">Not broken — things a person would notice and may not like.</p>
    <ul class="detail-list">${observations.slice(0, 40).map((o) => `<li><b>${esc(o.severity)}</b> · ${esc(o.title)}${o.pages?.length > 1 ? ` <small>(${o.pages.length} pages)</small>` : ""}</li>`).join("")}</ul>`;
}

// The third kind, also not a defect: what a shopping or browsing assistant acting for a customer
// meets on the site — a bot check, no schema.org data, a clickable <div> it cannot see. Kept
// apart from issues and from what a person notices, because a person never meets any of it.
function renderForAssistants(audit) {
  const items = audit.forAssistants || [];
  if (!items.length) return "";
  return `<h3>For assistants <i class="zero">${items.length}</i></h3>
    <p class="muted">Not broken — what an assistant acting for a customer meets here, read from the page. Whether one can finish a purchase or a booking takes clicks: explore the site for that.</p>
    <ul class="detail-list">${items.slice(0, 40).map((o) => `<li><b>${esc(o.severity)}</b> · ${esc(o.title)}${o.pages?.length > 1 ? ` <small>(${o.pages.length} pages)</small>` : ""}</li>`).join("")}</ul>`;
}

function renderRuns() {
  renderAdmin();
  renderAlerts();
  renderJourneys();
  renderActors();
  renderTokens();
  const runs = allRuns();
  setCount("#run-count", runs.length);
  $("#runs-list").innerHTML = runs.length ? runs.map((run) => {
    const selected = run.id === state.selectedRunId ? "selected" : "";
    if (run.kind === "audit") {
      const audit = run.audit;
      const issues = audit.issueCount || 0;
      const host = (() => { try { return new URL(audit.url).host; } catch { return audit.url; } })();
      return `<button class="run-row ${selected}" data-run-id="${esc(run.id)}"><span class="run-status ${issues ? "inconclusive" : "ready"}">${issues ? "!" : "✓"}</span><span><strong>Audit · ${esc(host)}</strong><small>${compactDate(run.createdAt)} · ${audit.pagesAudited || 0} page${audit.pagesAudited === 1 ? "" : "s"} · read-only</small></span><em>${issues ? `${issues} issue${issues === 1 ? "" : "s"}` : "Nothing broken"}</em></button>`;
    }
    if (run.kind === "explore") {
      const e = run.explore;
      const findings = e.report?.findingCounts?.total ?? (e.report?.findings || []).length;
      return `<button class="run-row ${selected}" data-run-id="${esc(run.id)}"><span class="run-status ${e.report?.inconclusive ? "inconclusive" : "completed"}">${e.report?.inconclusive ? "◐" : "✓"}</span><span><strong>Explore · ${esc(e.target || e.platform)}</strong><small>${compactDate(run.createdAt)} · ${esc(pretty(e.platform))}</small></span><em>${findings} finding${findings === 1 ? "" : "s"}</em></button>`;
    }
    const report = run.report;
    const failed = report?.gate?.failed === true;
    const status = !report ? run.status
      : report.gate?.outcome === "fail" || failed ? "blocked"
      : report.gate?.outcome === "inconclusive" || report.inconclusive ? "inconclusive"
      : report.gate?.outcome === "pass" ? "ready" : "completed";
    return `<button class="run-row ${selected}" data-run-id="${esc(run.id)}"><span class="run-status ${esc(status)}">${failed ? "×" : report ? "✓" : "…"}</span><span><strong>${esc(report?.headline || `Release run ${run.id.slice(-8)}`)}</strong><small>${compactDate(run.createdAt)} · ${esc(pretty(report?.platform || "unknown"))}</small></span><em>${esc(pretty(status))}</em></button>`;
  }).join("") : '<div class="empty">No runs yet. Run a release check, or audit a website above.</div>';
  const chosen = runs.find((run) => run.id === state.selectedRunId) || runs[0];
  if (chosen) state.selectedRunId = chosen.id;
  renderRunDetail(chosen);
  setCount("#findings-count", runFindings(chosen).length);
  if (state.activeView === "findings") renderFindings();
  if (state.activeView === "coverage") renderCoverage();
}

function detailLists(report) {
  return `<h3>What Tapp checked</h3><ul class="detail-list">${(report.checkedFor || []).slice(0, 8).map((item) => `<li>${esc(item)}</li>`).join("")}</ul><h3>Not checked</h3><ul class="detail-list boundary">${(report.notChecked || []).slice(0, 8).map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`;
}

function renderRunDetail(run) {
  if (!run) { $("#run-detail").innerHTML = '<div class="empty">Select a run to inspect its evidence.</div>'; return; }
  if (run.kind === "audit") {
    const audit = run.audit;
    const counts = audit.findingCounts || {};
    const issues = audit.issues || [];
    $("#run-detail").innerHTML = `<div class="run-detail-head"><div><p class="eyebrow">READ-ONLY AUDIT</p><h2>${esc(audit.url)}</h2><small><code>${esc(audit.id)}</code> · ${compactDate(audit.createdAt)} · nothing was clicked</small></div>${evidenceLink(audit.id, "Visual report")}</div>
      <p class="muted read-only-note">This pass only <b>looks</b>: it never presses, types or submits, so a pop-up stays where it is and anything behind a click was not seen.${state.session?.access === "anonymous" ? " Sign in and tapp goes inside instead — it gets past pop-ups, clicks the controls, and asks you for a test account when it meets a sign-in." : " Put a URL in the prompt and tapp goes inside instead."}</p><div class="run-stats"><div><strong>${audit.pagesAudited || 0}</strong><small>pages</small></div><div><strong>${issues.length}</strong><small>distinct issues</small></div><div><strong>${counts.high || 0}</strong><small>high</small></div><div><strong>${counts.medium || 0}</strong><small>medium</small></div></div><h3>Issues</h3>${issues.length ? `<ul class="detail-list">${issues.slice(0, 40).map((issue) => `<li><b>${esc(issue.severity)}</b> · ${esc(issue.title)}${issue.pages?.length > 1 ? ` <small>(${issue.pages.length} pages)</small>` : ""}</li>`).join("")}</ul>` : '<p class="muted">Nothing broken was observed. This says the pages are served without structural defects, not that the site works.</p>'}${renderObservations(audit)}${renderForAssistants(audit)}${detailLists(audit)}`;
    return;
  }
  if (run.kind === "explore") {
    const e = run.explore;
    const report = e.report || {};
    $("#run-detail").innerHTML = `<div class="run-detail-head"><div><p class="eyebrow">${esc(report.inconclusive ? "INCONCLUSIVE" : "EXPLORATION")}</p><h2>${esc(report.headline || `Explored ${e.target || e.platform}`)}</h2><small><code>${esc(e.id)}</code> · ${compactDate(e.createdAt)} · an observation, not a release decision</small></div>${evidenceLink(e.id, "Visual report")}</div><div class="run-stats"><div><strong>${report.screensExplored || 0}</strong><small>screens</small></div><div><strong>${report.actionsPerformed || 0}</strong><small>actions</small></div><div><strong>${report.findingCounts?.total ?? (report.findings || []).length}</strong><small>findings</small></div></div><h3>Findings</h3>${(report.findings || []).length ? `<ul class="detail-list">${report.findings.slice(0, 40).map((f) => `<li><b>${esc(f.severity)}</b> · ${esc(f.title)}${f.screen ? ` <small>on ${esc(f.screen)}</small>` : ""}</li>`).join("")}</ul>` : '<p class="muted">No findings surfaced in the exercised surfaces.</p>'}${detailLists(report)}`;
    return;
  }
  if (!run.report) { $("#run-detail").innerHTML = '<div class="empty">Select a completed run to inspect its evidence.</div>'; return; }
  const report = run.report;
  const contracts = report.contracts || [];
  $("#run-detail").innerHTML = `<div class="run-detail-head"><div><p class="eyebrow">${esc(report.gate?.failed ? "BLOCKED" : report.inconclusive ? "INCONCLUSIVE" : "RELEASE RUN")}</p><h2>${esc(report.headline || "Release gate completed")}</h2><small><code>${esc(run.id)}</code> · ${compactDate(run.createdAt)}</small></div>${reportLink(report, "Visual report")}</div><div class="run-stats"><div><strong>${report.screensExplored || 0}</strong><small>states</small></div><div><strong>${report.actionsPerformed || 0}</strong><small>actions</small></div><div><strong>${contracts.filter((item) => item.passed).length}/${contracts.length}</strong><small>contracts</small></div><div><strong>${report.findingCounts?.total ?? (report.findings || []).length}</strong><small>findings</small></div></div><h3>Decision rationale</h3><ul class="detail-list">${(report.gate?.reasons || ["No blocking gate reason reported."]).map((item) => `<li>${esc(item)}</li>`).join("")}</ul><h3>Deterministic contracts</h3>${contracts.length ? contracts.map((contract) => `<div class="contract-result"><span class="${contract.passed ? "pass" : "fail"}">${contract.passed ? "✓" : "×"}</span><div><strong>${esc(contract.title || contract.name || contract.path)}</strong><small>${esc(contract.detail || contract.path || "Deterministic replay")}</small></div></div>`).join("") : '<p class="muted">No committed release contracts applied to this target.</p>'}${detailLists(report)}`;
}

// ---- Findings and Coverage: reading a run (TM-794) ------------------------------------------
// Both views read the run the Runs view has selected, so picking a run in one picks it in all
// three. Neither computes anything about the run: Findings arranges the findings the engine
// reported, and Coverage draws the map the engine wrote beside the capture.

function selectedRun() {
  const runs = allRuns();
  return runs.find((run) => run.id === state.selectedRunId) || runs[0] || null;
}

// What a run reported, in the engine's own two kinds. A read-only audit keeps them apart on
// purpose: an *issue* is broken, an *observation* is something a person would notice and not
// like. Merging them would say a site is broken because its body text is faint, so the view
// keeps the separation the engine drew and groups each side on its own.
function runSections(run) {
  if (!run) return [];
  const page = (item) => ({ ...item, screen: item.screen || item.pages?.[0] || "" });
  if (run.kind === "audit") {
    return [
      { id: "issues", title: "Broken", note: "Structural defects the pages were served with.", empty: "Nothing broken was observed. That says the pages are served without structural defects, not that the site works.", items: (run.audit?.issues || []).map(page) },
      { id: "observations", title: "Worth a look", note: "Not broken — things a person would notice and may not like.", empty: "", items: (run.audit?.observations || []).map(page) },
      { id: "assistants", title: "For assistants", note: "Not broken — what an assistant acting for a customer meets, read from the page; finishing a purchase takes clicks.", empty: "", items: (run.audit?.forAssistants || []).map(page) },
    ];
  }
  const report = run.kind === "explore" ? run.explore?.report : run.report;
  return [{ id: "findings", title: "Findings", note: "", empty: "Nothing was found in the surfaces this run exercised. That is not the same as “this works”.", items: (report?.findings || []).map(page) }];
}

// Every finding a run reported, whatever kind of run it is — what the nav badge counts.
function runFindings(run) {
  return runSections(run).flatMap((section) => section.items);
}

function runLabel(run) {
  if (!run) return "";
  if (run.kind === "audit") { try { return `Audit · ${new URL(run.audit.url).host}`; } catch { return `Audit · ${run.audit.url}`; } }
  if (run.kind === "explore") return `Explore · ${run.explore.target || run.explore.platform}`;
  return run.report?.headline ? String(run.report.headline).slice(0, 60) : `Release run ${run.id.slice(-8)}`;
}

// What a run drove, so its evidence can be shown in that thing's shape.
function runPlatform(run) {
  if (!run) return "";
  if (run.kind === "audit") return "web";
  if (run.kind === "explore") return run.explore?.platform || "";
  return run.report?.platform || "";
}

// The capture a run's evidence lives in. Explorations and audits are named for it; a gate run
// carries it inside its report.
function runCaptureId(run) {
  if (!run) return "";
  if (run.kind === "audit" || run.kind === "explore") return run.id;
  return captureId(run.report);
}

function renderRunPicker(selector) {
  const runs = allRuns();
  const node = $(selector);
  if (!node) return;
  node.innerHTML = runs.map((run) => `<option value="${esc(run.id)}"${run.id === state.selectedRunId ? " selected" : ""}>${esc(runLabel(run))} · ${esc(compactDate(run.createdAt))}</option>`).join("");
  node.classList.toggle("hidden", runs.length < 2);
}

function renderFindings() {
  const run = selectedRun();
  renderRunPicker("#findings-run");
  const body = $("#findings-body");
  if (!run) { body.innerHTML = '<div class="empty">No run yet. Put a URL in the prompt and tapp will go and look.</div>'; return; }
  const sections = runSections(run).map((section) => ({ ...section, groups: groupFindings(section.items) }));
  const total = sections.reduce((sum, section) => sum + section.items.length, 0);
  const kinds = sections.reduce((sum, section) => sum + section.groups.length, 0);
  $("#findings-title").textContent = runLabel(run);
  $("#findings-note").textContent = total
    ? `${total} in ${kinds} kind${kinds === 1 ? "" : "s"}, worst first. An observation, not a release decision.`
    : "An observation, not a release decision.";
  body.innerHTML = `<div class="findings-tally">${findingsTally(sections)}${evidenceLink(runCaptureId(run), "Visual report")}</div>
    ${sections.filter((section) => section.groups.length || section.empty).map((section) => `
      <section class="findings-section">
        <h2>${esc(section.title)}${section.items.length ? ` <i>${section.items.length}</i>` : ""}</h2>
        ${section.note ? `<p class="muted">${esc(section.note)}</p>` : ""}
        ${section.groups.length ? section.groups.map(findingGroupHtml).join("") : `<p class="muted">${esc(section.empty)}</p>`}
      </section>`).join("")}`;
}

function findingsTally(sections) {
  return severityTally(sections.flatMap((section) => section.items))
    .map(({ severity, count }) => `<span class="sev-tally ${esc(severity)}">${count} ${esc(severity)}</span>`).join("");
}

// Where one finding is, said once. An audit reports the pages a finding appears on, so naming
// the first of them and then counting them again reads as `on / (7 pages)`.
function findingWhere(item) {
  const pages = item.pages || [];
  if (pages.length > 1) return `on ${pages.length} pages`;
  if (pages.length === 1) return `on ${pages[0]}`;
  return item.screen ? `on ${item.screen}` : "";
}

// One kind of problem: its name in the engine's words, how many places it covers, and — once
// opened — every one of those places. A group that is already serious opens itself.
function findingGroupHtml(group) {
  // A group of one is already fully written on its own row; opening it would show the same
  // sentence again, so it is a row rather than something to click.
  const item = group.count === 1 ? group.items[0] : null;
  if (item) {
    const where = findingWhere(item);
    return `<div class="finding-group single">
      <span class="sev-dot ${esc(group.severity)}" aria-hidden="true"></span>
      <span class="group-label">${esc(group.label)}</span>
      ${where ? `<span class="group-count">${esc(where)}</span>` : ""}
    </div>`;
  }
  return `<details class="finding-group"${group.severity === "critical" || group.severity === "high" ? " open" : ""}>
    <summary>
      <span class="sev-dot ${esc(group.severity)}" aria-hidden="true"></span>
      <span class="group-label">${esc(group.label)}</span>
      <span class="group-count">${group.count}${group.screens.length > 1 ? ` · ${group.screens.length} screens` : ""}</span>
    </summary>
    <ul class="detail-list">${group.items.map((item) => `<li>
      <b class="sev-${esc(String(item.severity || "info").toLowerCase())}">${esc(item.severity || "info")}</b> · ${esc(item.title || item.type || "Finding")}
      <small>${esc(findingWhere(item))}</small>
    </li>`).join("")}</ul>
  </details>`;
}

function renderCoverage() {
  const run = selectedRun();
  renderRunPicker("#coverage-run");
  const body = $("#coverage-body");
  const counts = $("#coverage-counts");
  if (!run) { counts.innerHTML = ""; body.innerHTML = '<div class="empty">No run yet.</div>'; return; }
  const id = runCaptureId(run);
  if (!id) { counts.innerHTML = ""; body.innerHTML = '<div class="empty">This run kept no capture, so there is no map to draw.</div>'; return; }
  const cached = state.coverage?.[id];
  if (!cached) { counts.innerHTML = ""; body.innerHTML = '<div class="empty">Reading the map this run wrote…</div>'; loadCoverage(id); return; }
  if (cached.error) { counts.innerHTML = ""; body.innerHTML = `<div class="empty">${esc(cached.error)}</div>`; return; }
  const graph = cached.graph;
  if (!graph.screens.length) { counts.innerHTML = ""; body.innerHTML = '<div class="empty">This run recorded no screens. Older runs, and runs that never got past the first screen, have no map.</div>'; return; }

  const actions = run.kind === "explore" ? run.explore?.report?.actionsPerformed : run.report?.actionsPerformed;
  // A card takes the shape of the thing it is a picture of, the same rule the stage follows: a
  // web page is landscape, a phone is portrait. Forced into the wrong one, `cover` crops a web
  // still so hard that the screen's own name is cut off the left edge of its card.
  const platform = runPlatform(run);
  counts.innerHTML = `<span><b>${graph.counts.screens}</b> screens</span><span><b>${graph.counts.transitions}</b> transitions</span>${
    actions ? `<span><b>${actions}</b> actions</span>` : ""}${evidenceLink(id, "Visual report")}`;

  const byId = new Map(graph.screens.map((screen) => [screen.id, screen]));
  // A run with no transitions has no path to draw. That is the normal and correct outcome of a
  // read-only audit, which opens pages and clicks nothing — so say that, rather than labelling
  // every page "no recorded way in" and reading as a fault in the run.
  if (!graph.counts.transitions) {
    body.innerHTML = `<p class="muted coverage-note">${run.kind === "audit"
      ? "Nothing was clicked in this read-only pass, so no path between pages was recorded. These are the pages it opened."
      : "This run recorded no way from one screen to another, so there is no path to draw. These are the screens it reached."}</p>
      <div class="coverage-map flat" data-platform="${esc(platform)}">${graph.screens.map((screen) => screenCardHtml(screen, id)).join("")}</div>`;
    return;
  }
  body.innerHTML = `<div class="coverage-map" data-platform="${esc(platform)}">${graph.columns.map((column, index) => {
    const screens = column.map((screenId) => byId.get(screenId)).filter(Boolean);
    if (!screens.length) return "";
    const unreached = screens.every((screen) => !screen.reached);
    return `<div class="coverage-column">
      <p class="coverage-column-head">${unreached ? "No recorded way in" : index === 0 ? "Started here" : `${index} step${index === 1 ? "" : "s"} in`}</p>
      ${screens.map((screen) => screenCardHtml(screen, id, { deadEnds: true })).join("")}
    </div>`;
  }).join("")}</div>
  <p class="muted coverage-note">Only transitions the engine recorded are drawn. A screen with no recorded way in is in its own column, never implied to follow from the one beside it.</p>`;
}

// One screen: the still the run wrote, what the engine called it, and what led on from it. A
// screen with no still says so rather than borrowing another screen's picture. `deadEnds` is on
// only where it means something: in a path, a screen nothing led on from is a dead end worth
// naming; where the run recorded no transitions at all, every screen is one and saying so is noise.
function screenCardHtml(screen, captureId, { deadEnds = false } = {}) {
  return `<article class="screen-card${screen.reached ? "" : " orphan"}">
    <div class="screen-shot">${screen.shot
      ? `<img loading="lazy" src="${esc(captureUrl(captureId, screen.shot))}" alt="${esc(screen.name)}">`
      : '<span class="screen-shot-none">no picture</span>'}
      ${screen.shotIsOfBaseScreen ? '<span class="screen-note" title="The stills are named for the screen, not the state, so this is that screen in a different state.">picture is of another state</span>' : ""}
    </div>
    <strong>${esc(screen.name)}</strong>
    <small>${screen.controls} control${screen.controls === 1 ? "" : "s"}</small>
    ${screen.outgoing.length
      ? `<ul class="screen-exits">${screen.outgoing.map((exit) => `<li>${esc(exit.label)} <span>→ ${esc(exit.toName)}</span></li>`).join("")}</ul>`
      : deadEnds ? '<p class="screen-exits-none">nothing led on from here</p>' : ""}
  </article>`;
}

// The map is written beside the run, not sent with the run list, so it is fetched once per
// capture and kept. A capture from before the map was written answers 404; say so plainly.
async function loadCoverage(id) {
  state.coverage ||= {};
  if (state.coverage[id]) return;
  state.coverage[id] = { loading: true };
  try {
    const [map, files] = await Promise.all([
      fetch(captureUrl(id, "ui-map.json")).then((response) => response.ok ? response.json() : Promise.reject(new Error("no map"))),
      api(`/api/captures/${encodeURIComponent(id)}/files`).catch(() => ({ shots: [] })),
    ]);
    const platform = map?.app?.platforms?.[0] || "";
    state.coverage[id] = { graph: coverageGraph(map, files.shots || [], { platform }) };
  } catch {
    state.coverage[id] = { error: "This run wrote no map. Runs from before tapp recorded one, and runs that ended on the first screen, have nothing to draw." };
  }
  if (state.activeView === "coverage") renderCoverage();
}

// ---- tapp chat: the engine's progress log, rendered as a transcript -------------------------
function renderChat() {
  const node = $("#chat-transcript");
  // While an ask is on screen the transcript is rebuilt on every poll, and rebuilding it throws
  // away whatever the person has typed into the ask so far. Nothing else changes while the
  // engine waits, so leave the DOM alone until the ask is answered or withdrawn.
  const openAsk = node.querySelector("#chat-ask");
  if (openAsk && state.pendingInput && openAsk.dataset.request === String(state.pendingInput.requestId)) return;
  const openKeep = node.querySelector("#chat-keep");
  if (openKeep && state.pendingKeep && openKeep.dataset.capture === state.pendingKeep.captureId && !state.activeJob) return;
  const stickToBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 24;
  const lines = state.transcript.map((entry) => {
    if (entry.kind === "shots") return `<div class="chat-shots">${entry.shots.map((shot) => `<a href="${esc(shot.href)}" target="_blank" rel="noreferrer" title="${esc(shot.caption)}"><img src="${esc(shot.src)}" alt="${esc(shot.caption)}"></a>`).join("")}</div>`;
    if (entry.kind === "attachments") return `<div class="chat-attachments">${entry.items.map((item) => `<a href="${esc(item.href)}" target="_blank" rel="noreferrer"><span>${item.icon}</span>${esc(item.label)}</a>`).join("")}</div>`;
    if (entry.kind === "summary") return `<div class="chat-summary ${esc(entry.tone)}"><span class="chat-pill">${esc(entry.pill)}</span><p>${esc(entry.text)}</p></div>`;
    if (entry.kind === "finding") return `<div class="chat-line finding ${esc(entry.severity)}"><span class="chat-icon">${entry.icon}</span><span>${esc(entry.text)}</span></div>`;
    if (entry.kind === "progress") return "";
    return `<div class="chat-line ${esc(entry.kind || "")}"><span class="chat-icon">${entry.icon || "•"}</span><span>${esc(entry.text)}${entry.detail ? ` <em>— ${esc(entry.detail)}</em>` : ""}</span></div>`;
  }).join("") + renderAskCard() + renderKeepCard() + (state.activeJob && !state.pendingInput ? '<div class="chat-line typing"><span class="chat-icon">✨</span><span>tapp is working<i>…</i></span></div>' : "");
  node.innerHTML = lines;
  if (stickToBottom) node.scrollTop = node.scrollHeight;
  renderChatPrompt();
  const progress = [...state.transcript].reverse().find((entry) => entry.kind === "progress");
  $("#chat-status").textContent = state.activeJob ? (progress ? `${progress.current}/${progress.total} actions${progress.states != null ? ` · ${progress.states} screens` : ""}` : "working…") : state.transcript.length > 1 ? "done" : "ready";
}

// The desktop app's prompt, in the chat: Submit, Use defaults, Skip, Don't ask again. Secure
// fields are password inputs; nothing typed here is echoed into the transcript, and "remember"
// keeps it in the encrypted actor store so the next run starts signed in.
function renderAskCard() {
  const ask = state.pendingInput;
  if (!ask) return "";
  const fields = (ask.fields || []).map((f) => `<label class="ask-field"><span>${esc(f.label || f.key)}</span><input name="${esc(f.key)}" type="${f.secure ? "password" : "text"}" placeholder="${esc(f.placeholder || "")}" value="${esc(f.default || "")}" autocomplete="${f.secure ? "current-password" : "username"}"></label>`).join("");
  return `<form class="chat-ask" id="chat-ask" data-request="${esc(ask.requestId)}" data-job="${esc(ask.jobId)}">
    <div class="chat-ask-head"><span class="chat-icon">🔐</span><span>tapp found a sign-in on <b>${esc(ask.screen || "this screen")}</b>. Go in?</span></div>
    ${fields}
    <label class="ask-remember"><input type="checkbox" name="remember" checked> Remember for this site, so next time starts signed in</label>
    <div class="ask-actions">
      <button type="submit" class="primary" data-ask="submit">Submit</button>
      <button type="button" class="quiet" data-ask="skip">Skip</button>
      <button type="button" class="quiet" data-ask="dont_ask">Don't ask again</button>
    </div>
  </form>`;
}

async function answerAsk(form, action) {
  const jobId = form.dataset.job;
  const values = {};
  if (action === "submit") for (const input of form.querySelectorAll("input[name]:not([type=checkbox])")) values[input.name] = input.value;
  const remember = !!form.querySelector("input[name=remember]")?.checked;
  try {
    await api(`/api/jobs/${encodeURIComponent(jobId)}/input`, { method: "POST", body: JSON.stringify({ action, values, remember: action === "submit" && remember }) });
    state.pendingInput = null;
    pushLine({ kind: "step", icon: action === "submit" ? "🔐" : "⏭️", text: action === "submit" ? "Signing in with what you gave me" : action === "dont_ask" ? "Won't ask again this run" : "Skipped the sign-in" });
    renderChat();
  } catch (error) { toast(error.message, true); }
}

function setChatCollapsed(collapsed) {
  state.chatCollapsed = collapsed;
  $("#chat-float").classList.toggle("collapsed", collapsed);
  $("#chat-toggle").setAttribute("aria-expanded", String(!collapsed));
  try { localStorage.setItem("tapp:chat-collapsed", collapsed ? "1" : "0"); } catch { /* storage may be unavailable */ }
}

function pushLine(entry) { state.transcript.push({ at: new Date().toISOString(), ...entry }); }

// ——— Your agent (ADR-0012) ———————————————————————————————————————————————————————————————————
// The chat can ask the person's own coding agent — found on this machine, signed in to their own
// plan — to drive tapp. Local only; nothing on a hosted Studio can reach a laptop.
function selectedEngine() {
  const engines = state.engines?.engines || [];
  return engines.find((engine) => engine.id === state.engines?.selected) || null;
}

function renderChatPrompt() {
  const form = $("#chat-prompt");
  if (!form) return;
  const engine = selectedEngine();
  const local = state.session?.mode === "local";
  form.classList.toggle("hidden", !(local && engine?.usable && engine?.drives));
  const input = $("#chat-prompt-input");
  const send = $("#chat-prompt-send");
  const stop = $("#chat-prompt-stop");
  const busy = !!state.activeJob;
  if (input) input.disabled = busy;
  if (send) send.disabled = busy;
  if (stop) stop.classList.toggle("hidden", !(busy && state.activeOperation === "agent"));
}

async function loadEngines() {
  if (state.session?.mode !== "local") { state.engines = null; return; }
  state.engines = await api("/api/engines").catch(() => null);
}

function renderEngines() {
  const panel = $("#engines-panel");
  const node = $("#engines-list");
  if (!panel || !node) return;
  const local = state.session?.mode === "local";
  panel.classList.toggle("hidden", !local);
  if (!local) return;
  const data = state.engines;
  if (!data) { node.innerHTML = '<div class="empty">Checking this machine…</div>'; return; }
  const pill = (engine) => engine.state === "ok" ? `<span class="journey-status passing">signed in</span>`
    : engine.state === "warning" ? `<span class="journey-status warning">${esc(engine.billing === "api-key" ? "API key" : "not signed in")}</span>`
    : `<span class="journey-status never">not installed</span>`;
  node.innerHTML = data.engines.map((engine) => `<div class="engine-row">
      <span>${pill(engine)}</span>
      <span><strong>${esc(engine.label)}</strong>${engine.id === data.selected ? ' <small class="journey-status passing" style="display:inline">drives the chat</small>' : ""}<small>${esc(engine.detail)}${engine.fix ? ` ${esc(engine.fix)}` : ""}${engine.usable && !engine.drives ? " Driving the chat from here comes next; Claude Code drives it today." : ""}</small></span>
      <span class="journey-actions">${engine.usable && engine.drives && engine.id !== data.selected ? `<button class="quiet" type="button" data-engine-select="${esc(engine.id)}">Use</button>` : ""}</span>
    </div>`).join("");
  renderChatPrompt();
}

// A screenshot the engine wrote during the run, kept as a thumbnail in the transcript. Captured
// once per screen name the engine reports, and never more often than every few seconds.
async function keepShot(screen) {
  const key = screen || `t${Math.floor(Date.now() / 4000)}`;
  if (state.shotScreens.has(key) || Date.now() - state.lastShotAt < 2500 || !state.activeJob) return;
  state.shotScreens.add(key);
  state.lastShotAt = Date.now();
  try {
    const response = await fetch(apiRoute(`/api/jobs/${state.activeJob}/frame?at=${Date.now()}`));
    if (!response.ok) return;
    const blob = await response.blob();
    const src = URL.createObjectURL(blob);
    const last = state.transcript.at(-1);
    if (last?.kind === "shots" && last.shots.length < 3) last.shots.push({ src, href: src, caption: screen || "screen" });
    else pushLine({ kind: "shots", shots: [{ src, href: src, caption: screen || "screen" }] });
    renderChat();
  } catch { /* a missed thumbnail is not an error */ }
}

function syncTranscriptFromJob(name, job) {
  if (state.transcriptSource !== job.id) {
    // A run starts a fresh transcript. A chat turn with the agent is a conversation: the person's
    // words go in as a line of their own, and an earlier turn in the same thread stays on screen.
    const first = name === "agent"
      ? { at: job.createdAt, kind: "you", icon: "🧑", text: job.input || "" }
      : { at: job.createdAt, kind: "phase", icon: "🚀", text: startLine(name, job) };
    if (name === "agent" && state.transcriptKind === "agent") state.transcript.push(first);
    else state.transcript = [first];
    state.transcriptKind = name === "agent" ? "agent" : "run";
    state.transcriptSource = job.id;
    state.shotScreens = new Set();
    state.lastShotAt = 0;
  }
  const seen = state.transcript.filter((entry) => entry.source === job.id).length;
  for (const entry of job.progress.slice(seen)) {
    const line = narrate(entry, { platform: currentPlatform() });
    state.transcript.push({ ...(line || { kind: "step", icon: "•", text: "" }), at: entry.at, source: job.id });
    if (line && line.kind !== "progress") {
      const last = state.transcript.at(-2);
      if (last && last.text === line.text && last.kind !== "shots") state.transcript.splice(-1, 1);
    }
    if (entry.screen) keepShot(entry.screen);
  }
}

function startLine(name, job) {
  const raw = job.input || "";
  const input = /\.(app|apk)$/i.test(raw) ? raw.split("/").filter(Boolean).at(-1) : raw;
  return { initialize: "Starting a release check — build, launch and explore the real app", gate: "Running the release gate", audit: `Opening ${input} read-only — nothing will be clicked`, "explore-build": `Exploring ${input} on the booted device`, open: `Opening ${input}`, "session-start": "Opening a live session", "session-act": "Acting in the live session", "session-save-flow": "Saving the journey as a Flow", "session-end": "Ending the live session", brand: `Mapping the brand from ${input} — its stores, channels and handles, read-only` }[name] || `${pretty(name)} started`;
}

async function finishTranscript(name, job) {
  state.transcript = state.transcript.filter((entry) => entry.kind !== "progress" || true);
  if (job.status === "failed") { pushLine({ kind: "warning", icon: "⚠️", text: job.error?.message || `${pretty(name)} failed` }); return; }
  const result = job.result || {};
  // initialize carries its exploration beside the project; the gate carries a report.
  const report = result.exploration || result.report || result;
  for (const finding of (report.findings || result.issues || []).slice(0, 12)) pushLine(narrateFinding(finding));
  const id = result.capture?.id || captureId(report);
  if (id) {
    try {
      const files = await api(`/api/captures/${encodeURIComponent(id)}/files`);
      if (files.shots?.length) {
        pushLine({ kind: "shots", shots: files.shots.slice(0, 3).map((shot) => ({ src: captureUrl(id, shot.src), href: captureUrl(id, shot.src), caption: shot.caption })) });
        // The stage keeps the run's final screen until something newer replaces it — but only
        // when the run never put a live frame there. Evidence screenshots are full-page, so a
        // long marketing page becomes a tall sliver once it is fitted to the stage; the viewport
        // frame the run was already showing is the better picture of where it ended.
        const image = $("#live-frame-image");
        if (!state.live?.active && !image.getAttribute("src")) {
          const last = files.shots.at(-1);
          image.onload = () => { $("#live-frame-loading").classList.add("hidden"); $("#device-placeholder").classList.add("hidden"); };
          image.src = captureUrl(id, last.src);
          $("#live-screen-title").textContent = last.caption || "";
        }
      }
      const items = [];
      if (files.recording) items.push({ icon: "🎬", label: files.recording, href: captureUrl(id, files.recording) });
      if (files.report) items.push({ icon: "📄", label: "report.html", href: captureUrl(id, files.report) });
      if (items.length) pushLine({ kind: "attachments", items });
    } catch { /* the summary still renders */ }
  }
  pushLine({ kind: "summary", ...summarize(name, result.exploration ? { ...result, report } : result, { access: state.session?.access || "" }) });
}

function seedIdleTranscript() {
  if (state.transcriptSource) return;
  const latest = latestRun();
  const report = latest?.report;
  state.transcript = report
    ? [{ at: latest.createdAt, kind: "summary", ...summarize("gate", report) }]
    : [{ at: new Date().toISOString(), kind: "phase", icon: "👋", text: state.project?.state?.inspected ? "Ready. Run a release check and I'll narrate what the app does while you watch it." : "Inspecting the project…" }];
}

function renderCommandState(job = null, name = "") {
  const running = !!state.activeJob;
  const pill = $("#phase-pill");
  pill.classList.toggle("hidden", !running);
  pill.classList.toggle("running", running);
  $("#command-run").disabled = running || !currentTarget();
  $("#run-gate").disabled = running || !currentTarget();
  $("#run-progress").classList.toggle("hidden", !running);
  $("#idle-badges").classList.toggle("hidden", running);
  if (running) {
    const progress = job?.progress?.at(-1);
    const text = progress?.text || `${pretty(name)}…`;
    $("#phase-pill-text").textContent = text;
    $("#run-progress-text").textContent = text;
    const ratio = progress?.current && progress?.total ? Math.min(92, Math.round(progress.current / progress.total * 100)) : Math.min(88, 8 + (job?.progress?.length || 0) * 4);
    $("#run-progress-bar").style.width = `${ratio}%`;
    return;
  }
  const target = currentTarget();
  const runner = target ? state.session?.runners?.find((item) => item.platform === target.platform) : null;
  $("#idle-badges").innerHTML = [
    target ? `<span><b>${esc(pretty(target.platform))}</b> · ${esc(target.name)}</span>` : "",
    runner ? `<span>${esc(runner.label)}</span>` : "",
  ].filter(Boolean).join("");
}

function renderProject() {
  const project = state.project;
  renderRepositoryChrome();
  if (!project?.connected) {
    renderOwnedLink();
    if ((state.journeys?.length || state.audits.length || state.explores.length) && state.activeView === "runs") { showProduct(); renderRuns(); return; }
    if (state.promptRun) { showProduct(); renderRuns(); renderDeviceChrome(); renderChat(); return; }
    // A returning owner with kept brands lands on them, once per visit (ADR-0013): the Brand is
    // the home, the prompt is one press away under "Test something else".
    if (!state.landedOnBrands && state.brands?.length) { state.landedOnBrands = true; showProduct(); activateView("runs"); renderRuns(); renderBrands(); return; }
    showPrompt();
    renderRuns();
    return;
  }
  showProduct();
  if (!state.headingOwnedByRun) $("#app-name").textContent = project.application?.name || "Unnamed product";
  const platforms = project.application?.platforms?.map(pretty).join(" · ") || "Targets not inspected";
  if (!state.headingOwnedByRun) $("#app-summary").textContent = `${platforms} · ${project.capabilities?.length || 0} known capabilities`;
  renderTargets();
  renderRequirements();
  renderDecision();
  renderRuns();
  renderLiveSession();
  seedIdleTranscript();
  renderChat();
  renderCommandState();
}

async function refreshSession() {
  if (state.connection) {
    // Chrome asks the person before a page may reach their local network, and the fetch waits
    // on their answer; give that long, then stop waiting rather than show a blank page.
    const waited = new Promise((_, reject) => setTimeout(() => reject(new Error("this page was not allowed to reach your machine")), 25_000));
    try { state.session = await Promise.race([api("/api/session"), waited]); }
    catch (error) {
      // The machine stopped answering (the runtime was closed, Chrome refused, or this browser
      // will not reach loopback). Say so on the hosted page, with the way round it, and carry on
      // as a visitor; the saved connection is dropped so a reload does not loop on the failure.
      state.connectionLost = { origin: state.connection.origin, launch: `${state.connection.origin}/?token=${encodeURIComponent(state.connection.token)}`, reason: error.message };
      state.connection = null;
      saveConnection(null);
      state.session = await api("/api/session");
    }
  } else state.session = await api("/api/session");
  $("#connecting-note")?.classList.add("hidden");
  state.csrf = state.session.csrfToken;
  const local = state.session.mode === "local";
  $("#mode-pill").textContent = local ? (state.connection ? "Connected · your machine" : "Self-host · this machine") : "Cloud · outbound runner";
  $("#onboarding-mode-pill").textContent = local ? (state.connection ? "Connected · your machine" : "Self-host · this machine") : "Cloud";
  $("#privacy-note-detail").textContent = local ? "Everything runs on this machine. Exploration, replay and merge decisions are deterministic and need no API key." : "Your repository stays in your private Tapp workspace.";
  applyAccessMode();
  // The setup answer takes a few seconds the first time (doctor asks xcodebuild and adb), so it
  // follows the session rather than holding it up.
  if (local) refreshSetup().catch(() => {});
}

async function refresh() {
  // A public visitor has no project and no live session, and asking for them would only earn a
  // 401 on every poll.
  if (state.session?.access === "anonymous" || state.session?.access === "account") {
    const [runs, actors] = await Promise.all([
      api("/api/audits").catch(() => ({ audits: [], explores: [] })),
      state.session.access === "account" ? api("/api/actors").catch(() => ({ apps: [] })) : Promise.resolve({ apps: [] }),
    ]);
    state.project = { connected:false };
    state.live = { active:false };
    state.audits = runs.audits || [];
    state.explores = runs.explores || [];
    state.actors = actors.apps || [];
    await Promise.all([loadJourneys(), loadTokens(), loadAdmin(), loadAlerts(), loadBrands()]);
    renderAdmin();
    renderBrands();
    renderBrand();
    renderProject();
    return;
  }
  const [project, live, runs] = await Promise.all([api("/api/project"), api("/api/live-session"), api("/api/audits").catch(() => ({ audits: [], explores: [] }))]);
  state.project = project;
  state.live = live;
  state.audits = runs.audits || [];
  state.explores = runs.explores || [];
  await Promise.all([loadJourneys(), loadEngines(), loadBrands()]);
  renderProject();
  renderEngines();
  renderBrands();
  renderBrand();
}

async function runOperation(name, body = {}, { input = "" } = {}) {
  if (state.activeJob) throw new Error("Another operation is still running");
  const started = await api(`/api/operations/${name}`, { method:"POST", body:JSON.stringify(body) });
  if (!started.job) return started; // synchronous answers (open a path, a business name)
  state.activeJob = started.job.id;
  state.activeOperation = name;
  const drawer = $("#operation-drawer");
  drawer.classList.remove("hidden");
  $("#operation-title").textContent = name === "audit" ? "Read-only audit" : name === "agent" ? "Your agent is on it" : pretty(name);
  $("#operation-progress").textContent = "Starting";
  $("#operation-progress-bar").style.width = "6%";
  syncTranscriptFromJob(name, { ...started.job, input });
  if (!$("#product-shell").classList.contains("hidden")) { renderCommandState(started.job, name); renderChat(); }
  try {
    while (true) {
      await new Promise((resolve) => setTimeout(resolve, 650));
      const job = await api(`/api/jobs/${state.activeJob}`);
      const progress = job.progress.at(-1);
      $("#operation-progress").textContent = progress?.text || "Working…";
      const ratio = progress?.current && progress?.total ? Math.min(92, Math.round(progress.current / progress.total * 100)) : Math.min(88, 8 + job.progress.length * 4);
      $("#operation-progress-bar").style.width = `${ratio}%`;
      syncTranscriptFromJob(name, { ...job, input });
      // The engine has stopped at a sign-in and is waiting on a person. Show the ask in the chat
      // until it is answered or the engine moves on.
      if (job.input && state.pendingInput?.requestId !== job.input.requestId) { state.pendingInput = { ...job.input, jobId: job.id }; }
      if (!job.input && state.pendingInput) state.pendingInput = null;
      if (!$("#product-shell").classList.contains("hidden")) { renderCommandState(job, name); renderChat(); }
      const screen = [...job.progress].reverse().find((entry) => entry.screen)?.screen;
      if (screen && !state.live?.active) $("#live-screen-title").textContent = screen;
      if (job.frame && !state.jobHasFrame) { state.jobHasFrame = true; refreshLiveFrame(); }
      if (operationIsPending(job.status)) continue;
      await finishTranscript(name, job);
      if (job.status === "failed") throw new Error(job.error?.message || "Operation failed");
      if (job.status !== "completed") throw new Error(`Operation ended in an unknown '${job.status}' state`);
      $("#operation-progress-bar").style.width = "100%";
      if (name === "session-act" && job.result.status !== "ok") toast(job.result.detail || `The action ended with ${job.result.status}`, true);
      else if (name === "session-save-flow") toast(`Saved ${job.result.path} as a reviewable deterministic Flow`);
      else if (name === "gate" && job.result.passed === false) toast("The release gate blocked this revision. Tapp did not soften the result.", true);
      else if (name === "audit") toast(`Audited ${job.result.pagesAudited} page(s) — ${job.result.issueCount} distinct issue(s)`);
      return job.result;
    }
  } finally {
    if (state.jobHasFrame) { state.jobHasFrame = false; await new Promise((resolve) => setTimeout(resolve, 200)); stopLiveFrames(); }
    state.activeJob = null;
    state.activeOperation = "";
    try {
      await refreshSession();
      await refresh();
    } finally {
      renderChat();
      drawer.classList.add("hidden");
    }
  }
}

// "What should tapp test?" — route by what was typed. The server classifies again and refuses
// what the mode cannot do (a hosted Studio cannot open a path on your machine).
// `owned` marks a heading as belonging to whatever is happening now, so periodic re-renders
// leave it alone until something else takes over.
function setHeading(title, summary, { owned = false } = {}) {
  state.headingOwnedByRun = owned;
  const heading = $("#app-name");
  if (heading) heading.textContent = title;
  const note = $("#app-summary");
  if (note) note.textContent = summary;
}

// Some targets simply cannot run where this Studio is running — a folder on someone's disk, a
// simulator build, a repository that needs a toolchain. The engine answers with where they do
// run; show that answer where it stays put, not in a toast that disappears in six seconds.
function answerSelfHost(answer) {
  setHeading("Run this on your machine", "The cloud Studio runs public websites; this target runs on your own machine, with the same Studio.", { owned: true });
  document.querySelector(".summary-panel")?.classList.add("hidden");
  document.querySelector(".device-stage")?.classList.add("hidden");
  state.transcript = [];
  pushLine({ kind: "step", icon: "🖥️", text: answer.message });
  if (answer.command) pushLine({ kind: "step", icon: "⌨️", text: answer.command });
  renderChat();
  setChatCollapsed(false);
  toast(answer.message, true);
}

let businessRequest = 0;
function clearBusinessResults() {
  businessRequest++;
  const panel = $("#business-results");
  panel.replaceChildren();
  panel.classList.add("hidden");
  $("#business-hint").classList.toggle("hidden", classifyPrompt($("#prompt-input").value).kind !== "business");
}
$("#prompt-input").addEventListener("input", clearBusinessResults);

async function searchBusiness(name) {
  const request = ++businessRequest;
  const panel = $("#business-results");
  panel.textContent = "Searching the App Store…";
  panel.classList.remove("hidden");
  const result = await api("/api/operations/open", { method: "POST", body: JSON.stringify({ input: name, searchAppStore: true }) }).catch(() => ({
    message: "Search could not finish. Enter a website or try again.", matches: [],
  }));
  if (request !== businessRequest) return;
  panel.innerHTML = `<p>${esc(result.message)}</p>` + (result.matches || []).map(app =>
    `<div class="business-match"><strong>${esc(app.name)}<small>${esc(app.publisher)}</small></strong><a href="${esc(app.listing)}" target="_blank" rel="noreferrer">App Store listing</a>${app.website ? `<button type="button" class="primary" data-brand-site="${esc(app.website)}">Map ${esc(new URL(app.website).host)}</button><button type="button" class="secondary" data-business-site="${esc(app.website)}">Audit it</button>` : "<small>Publisher has no website listed.</small>"}</div>`
  ).join("");
}

// ——— A brand's surfaces (ADR-0013) ———————————————————————————————————————————————————————————
// A name or a website becomes the business: its website, its listings in the stores, its
// channels and handles, each with what a visitor could see of it — read-only, never signed in.
const SURFACE_ICONS = { website: "🌐", "app-store": "🍎", "play-store": "🤖", youtube: "▶️", x: "✕", tiktok: "🎵", instagram: "📷", facebook: "📘", threads: "🧵", linkedin: "💼", "google-business": "📍" };
async function mapBrand(url) {
  clearBusinessResults();
  state.brand = null; state.brandOffer = null;
  state.promptRun = true; state.promptPlatform = "web";
  showProduct(); activateView("overview"); renderDeviceChrome(); renderChat(); renderBrand();
  document.querySelector(".device-stage")?.classList.add("hidden");
  setHeading("Mapping the brand", "Finding its surfaces from the website — nothing is clicked, nobody is signed in.", { owned: true });
  let result;
  try { result = await runOperation("brand", { url }, { input: url }); }
  catch (error) { setHeading("Not mapped", error.message, { owned: true }); throw error; }
  state.brand = result;
  setHeading(result.name || "Brand", `${result.surfaces.length} surface${result.surfaces.length === 1 ? "" : "s"} found from ${new URL(result.url).host}.`, { owned: true });
  renderBrand();
  await loadBrands(); renderBrands(); renderOwnedLink();
}

function renderBrand() {
  const panel = $("#brand-panel");
  if (!panel) return;
  const brand = state.brand;
  const offer = state.brandOffer;
  panel.classList.toggle("hidden", !brand && !offer);
  if (!brand && !offer) return;
  if (!brand) {
    $("#brand-title").textContent = "The rest of this brand";
    $("#brand-sub").textContent = "Its apps in the stores, its channels and handles — found from the website and checked read-only.";
    $("#brand-actions").innerHTML = `<button class="primary" type="button" data-brand-site="${esc(offer)}">Map ${esc(new URL(offer).host)}</button>`;
    $("#brand-list").innerHTML = "";
    return;
  }
  const pill = (status) => status === "ok" ? `<span class="journey-status passing">seen</span>` : status === "warning" ? `<span class="journey-status warning">missing</span>` : status === "unreachable" ? `<span class="journey-status failing">unreachable</span>` : `<span class="journey-status never">not checked</span>`;
  $("#brand-title").textContent = brand.name || new URL(brand.url).host;
  $("#brand-sub").textContent = `${brand.surfaces.length} surface${brand.surfaces.length === 1 ? "" : "s"} found from ${new URL(brand.url).host} · ${brand.counts?.ok || 0} seen${brand.counts?.["not-checked"] ? ` · ${brand.counts["not-checked"]} could not be checked` : ""}${brand.counts?.warning ? ` · ${brand.counts.warning} missing` : ""}. tapp reads what a visitor is shown and never signs in to a social account.`;
  $("#brand-actions").innerHTML = `<button class="secondary" type="button" data-brand-audit="${esc(brand.url)}">Audit the website read-only</button><button class="quiet" type="button" data-brand-site="${esc(brand.url)}">Check again</button>`;
  const changed = brand.changes || [];
  if (changed.length) {
    const word = { broke: "stopped answering", recovered: "answering again", appeared: "newly linked from the site", gone: "no longer linked from the site", seen: "shown to a visitor now", unseen: "no longer shown to a visitor" };
    $("#brand-sub").textContent += ` Since the last check: ${changed.map((c) => `${c.label}${c.handle && c.kind !== "website" ? ` ${c.handle}` : ""} ${word[c.change] || c.change}`).join("; ")}.`;
  }
  // The website row also carries the newest read-only audit of that site, in the audit's own
  // three counts, so the brand page answers "can an assistant buy from me?" without opening a run.
  const auditLine = (surface) => {
    if (surface.kind !== "website") return "";
    const audit = latestAuditFor(state.audits, surface.url);
    if (!audit) return "";
    return `<small class="brand-audit">Read-only audit ${esc(compactDate(audit.createdAt))}: ${esc(auditCountsLine(audit))} <button class="quiet" type="button" data-open-run="${esc(audit.id)}">Open the audit</button></small>`;
  };
  const row = (surface) => `<div class="surface-row"><span class="surface-icon">${SURFACE_ICONS[surface.kind] || "•"}</span><span><strong>${esc(surface.label)}</strong>${surface.kind !== "website" && surface.handle ? ` <small style="display:inline">${esc(surface.handle)}</small>` : ""}<small>${esc(surface.check?.note || "")}</small>${auditLine(surface)}</span>${pill(surface.check?.status)}<a href="${esc(surface.url)}" target="_blank" rel="noreferrer">Open</a></div>`;
  $("#brand-list").innerHTML = [brand.website, ...brand.surfaces].map(row).join("");
}

async function startFromPrompt(raw, { readOnly = false } = {}) {
  const prompt = classifyPrompt(raw);
  if (prompt.kind === "empty") return;
  if (prompt.kind === "business") return searchBusiness(prompt.value);
  clearBusinessResults();
  // A read-only audit started from a brand's own panel keeps that brand on screen: the website
  // row is where the audit's counts land (ADR-0014). Anything else starts from a clean panel.
  const sameHost = (a, b) => { try { return new URL(a).host.replace(/^www\./, "") === new URL(b).host.replace(/^www\./, ""); } catch { return false; } };
  const brandOnScreen = readOnly && state.brand && prompt.kind === "url" && sameHost(state.brand.url, prompt.value) ? state.brand : null;
  state.brand = brandOnScreen; state.brandOffer = null; renderBrand();
  if (prompt.kind === "url") {
    // On your own machine, or signed in to a public Studio, a website is explored for real — it
    // can stop at a sign-in and ask you. A visitor only ever reads.
    if (!readOnly && (state.session?.mode === "local" || state.session?.access === "account")) {
      state.promptRun = true; state.promptPlatform = "web";
      showProduct(); activateView("overview"); renderDeviceChrome(); renderChat();
      document.querySelector(".device-stage")?.classList.remove("hidden");
      setHeading("Exploring", "Going inside. If there is a sign-in, I will ask.", { owned: true });
      let result;
      try { result = await runOperation("explore", { url: prompt.value }, { input: prompt.value }); }
      catch (error) {
        // A refused start (your previous run is still finishing, or this Studio is busy) must not
        // leave "Exploring" over an empty stage.
        setHeading("Not started", error.message, { owned: true });
        throw error;
      }
      if (result?.kind === "self-host") { answerSelfHost(result); return; }
      state.selectedRunId = result?.capture?.id || state.selectedRunId;
      state.pendingKeep = null;
      await offerJourney(result);
      return;
    }
    state.promptRun = true; state.promptPlatform = "web";
    showProduct(); activateView("overview"); renderDeviceChrome(); renderChat();
    document.querySelector(".device-stage")?.classList.remove("hidden");
    if (state.session?.access !== "anonymous") document.querySelector(".summary-panel")?.classList.remove("hidden");
    setHeading("Website audit", "Read-only. Nothing on the page is clicked.", { owned: true });
    const result = await runOperation("audit", { url: prompt.value }, { input: prompt.value });
    state.selectedRunId = result?.capture?.id || state.selectedRunId;
    // The website is one surface; the brand has more (ADR-0013) — offer the map, unless the brand
    // is already on screen, in which case its website row now shows this audit.
    if (!brandOnScreen) state.brandOffer = prompt.value;
    renderBrand();
    return;
  }
  if (["bundle", "app", "apk"].includes(prompt.kind)) {
    state.promptRun = true; state.promptPlatform = prompt.kind === "apk" ? "android" : "ios";
    showProduct(); activateView("overview"); renderDeviceChrome(); renderChat();
    const result = await runOperation("explore-build", { input: prompt.value }, { input: prompt.value });
    if (result?.kind === "self-host") { answerSelfHost(result); return; }
    state.selectedRunId = result?.capture?.id || state.selectedRunId;
    return;
  }
  showProduct(); activateView("overview"); renderChat();
  const answer = await runOperation("open", { input: prompt.value }, { input: prompt.value });
  if (answer?.kind === "self-host") { answerSelfHost(answer); return; }
  await refreshSession();
  await refresh();
  state.selectedTargetId = "";
  if (state.project?.connected && !state.project?.state?.inspected) await runOperation("initialize", { write:true });
}

async function auditWebsite(url) {
  const trimmed = String(url || "").trim();
  if (!/^https?:\/\//i.test(trimmed)) { toast("Enter an http(s) URL to audit", true); return; }
  const result = await runOperation("audit", { url: trimmed }, { input: trimmed });
  state.selectedRunId = result?.capture?.id || state.selectedRunId;
  activateView("runs");
  renderRuns();
}

document.addEventListener("click", (event) => {
  const brandSite = event.target.closest("[data-brand-site]");
  if (brandSite) { mapBrand(brandSite.dataset.brandSite).catch((error) => toast(error.message, true)); return; }
  const brandAudit = event.target.closest("[data-brand-audit]");
  if (brandAudit) { startFromPrompt(brandAudit.dataset.brandAudit, { readOnly: true }).catch((error) => toast(error.message, true)); return; }
  const site = event.target.closest("[data-business-site]");
  if (site) {
    $("#prompt-input").value = site.dataset.businessSite;
    startFromPrompt(site.dataset.businessSite, { readOnly: true }).catch(error => toast(error.message, true));
    return;
  }
  const viewButton = event.target.closest("[data-view]");
  if (viewButton && $("#product-shell").contains(viewButton)) activateView(viewButton.dataset.view);
  // "What tapp can drive" is reachable from the first screen, before there is any project.
  if (event.target.closest("[data-platforms-open]")) { showProduct(); activateView("platforms"); renderPlatforms(); }
  const interest = event.target.closest("[data-platform-interest]");
  if (interest) registerPlatformInterest(interest.dataset.platformInterest);
  const targetButton = event.target.closest("[data-target-id]");
  if (targetButton) {
    state.selectedTargetId = targetButton.dataset.targetId;
    localStorage.setItem(targetStorageKey(), state.selectedTargetId);
    renderTargets();
    renderCommandState();
  }
  const runButton = event.target.closest("[data-run-id]");
  if (runButton) { state.selectedRunId = runButton.dataset.runId; renderRuns(); }
  // A brand row's "Open the audit": the run, selected, on the Runs view.
  const openRun = event.target.closest("[data-open-run]");
  if (openRun) { state.selectedRunId = openRun.dataset.openRun; showProduct(); activateView("runs"); renderRuns(); }
  const suggestion = event.target.closest("[data-prompt]");
  if (suggestion) { const input = $("#prompt-input"); input.value = suggestion.dataset.prompt; input.focus(); input.select(); }
  if (event.target.closest("[data-disconnect-machine]")) {
    saveConnection(null); state.connection = null; location.replace(location.pathname);
  }
  if (event.target.closest("#chat-prompt-stop")) {
    api("/api/operations/agent-stop", { method:"POST", body:"{}" }).then((r) => toast(r.stopped ? "Stopping the agent after this step." : "Nothing was running.")).catch((error) => toast(error.message, true));
  }
  const handsBox = event.target.closest("[data-agent-hands]");
  if (handsBox) {
    const hands = handsBox.checked;
    api("/api/engines", { method:"POST", body: JSON.stringify({ hands }) })
      .then(async () => { toast(hands ? "The agent may use this machine." : "The agent only reads the project now."); await refreshSetup(); })
      .catch((error) => { handsBox.checked = !hands; toast(error.message, true); });
  }
  const engineButton = event.target.closest("[data-engine-select]");
  if (engineButton) {
    api("/api/engines", { method:"POST", body: JSON.stringify({ engine: engineButton.dataset.engineSelect }) })
      .then(async (data) => { state.engines = data; renderEngines(); toast(`${selectedEngine()?.label || "That agent"} drives the chat now.`); await refreshSetup(); })
      .catch((error) => toast(error.message, true));
  }
  if (event.target.closest("[data-unlink-studio]")) {
    api("/api/studio-link", { method:"DELETE" }).then(async () => { toast("Disconnected."); await refreshSession(); }).catch((error) => toast(error.message, true));
  }
  if (event.target.closest("#setup-refresh")) refreshSetup().then(() => toast("Checked again.")).catch((error) => toast(error.message, true));
  // Setting this machine up by doing it (ADR-0015): one step, or everything that needs nobody's
  // permission. The run shows in the chat like any other, and the card re-reads the machine after.
  const installButton = event.target.closest("[data-setup-install]") || event.target.closest("#setup-install-all");
  if (installButton) {
    const step = installButton.dataset.setupInstall || "all";
    installSetup(step).catch((error) => toast(error.message, true));
  }
  if (event.target.closest("#setup-toggle")) {
    state.setupCollapsed = !$("#setup-card").classList.contains("collapsed");
    try { localStorage.setItem("tapp.setupCollapsed", state.setupCollapsed ? "1" : "0"); } catch { /* fine */ }
    renderSetup();
  }
  if (event.target.closest("[data-apikey-forget]")) {
    api("/api/engines/api-key", { method:"DELETE" }).then(async () => { toast("Key forgotten."); await refreshSetup(); }).catch((error) => toast(error.message, true));
  }
  if (event.target.closest("[data-codex-signin]")) {
    api("/api/engines/codex/sign-in", { method:"POST", body:"{}" }).then(async (data) => {
      if (data.alreadySignedIn) { toast("Codex is already signed in."); return; }
      await refreshSetup();
      watchDeviceAuth();
    }).catch((error) => toast(error.message, true));
  }
  if (event.target.closest("[data-codex-cancel]")) {
    api("/api/engines/codex/sign-in", { method:"DELETE" }).then(refreshSetup).catch((error) => toast(error.message, true));
  }
  if (event.target.closest("[data-chatgpt-signin]")) {
    // The tab must open from the click itself, or the browser blocks it as a pop-up.
    const tab = window.open("", "_blank");
    api("/api/engines/chatgpt/sign-in", { method:"POST", body:"{}" }).then(async (data) => {
      if (tab) tab.location = data.url; else window.open(data.url, "_blank");
      await refreshSetup();
      watchChatGPTSignIn();
    }).catch((error) => { if (tab) tab.close(); toast(error.message, true); });
  }
  if (event.target.closest("[data-chatgpt-cancel]") || event.target.closest("[data-chatgpt-signout]")) {
    api("/api/engines/chatgpt/sign-in", { method:"DELETE" }).then(refreshSetup).catch((error) => toast(error.message, true));
  }
  const planButton = event.target.closest("[data-plan-account]");
  if (planButton) {
    const { planAccount, planKind, planDays } = planButton.dataset;
    api("/api/admin/plan", { method:"POST", body: JSON.stringify({ accountId: planAccount, kind: planKind, days: planDays ? Number(planDays) : undefined }) })
      .then(async () => { toast(planKind === "paid" ? "Marked paid." : `Trial set to ${planDays} days from today.`); await loadAdmin(); renderAdmin(); })
      .catch((error) => toast(error.message, true));
  }
  if (event.target.closest("#selfhost-copy")) {
    const text = $("#selfhost-command")?.textContent || "";
    navigator.clipboard?.writeText(text).then(() => toast("Copied. Run it in a terminal on your machine."), () => toast("Select the command and copy it.", true));
  }
  const liveControl = event.target.closest("[data-live-control]");
  if (liveControl) {
    const target = liveControl.dataset.liveTarget;
    $("#live-action-target").value = target;
    if (liveControl.dataset.liveInput === "true") $("#live-action-text").focus();
    else runOperation("session-act", { action:"tap", id:target }).catch((error) => toast(error.message, true));
  }
});

document.addEventListener("submit", async (event) => {
  const ask = event.target.closest("#chat-prompt");
  if (ask) {
    event.preventDefault();
    const input = $("#chat-prompt-input");
    const prompt = String(input?.value || "").trim();
    if (!prompt || state.activeJob) return;
    input.value = "";
    setChatCollapsed(false);
    runOperation("agent", { prompt, thread: "studio" }, { input: prompt }).catch((error) => toast(error.message, true));
    return;
  }
  const cloudForm = event.target.closest("#cloud-interest");
  if (cloudForm) {
    event.preventDefault();
    try {
      await api("/api/cloud/interest", { method:"POST", body: JSON.stringify({ email: cloudForm.elements.email?.value || "" }) });
      cloudForm.classList.add("hidden");
      const sent = $("#cloud-sent"); if (sent) { sent.textContent = "Noted — we will write when the cloud opens."; sent.classList.remove("hidden"); }
    } catch (error) { toast(error.message, true); }
    return;
  }
  const keyForm = event.target.closest("#setup-apikey");
  if (keyForm) {
    event.preventDefault();
    const button = keyForm.querySelector("button");
    if (button) button.disabled = true;
    try {
      await api("/api/engines/api-key", { method:"POST", body: JSON.stringify({ key: keyForm.elements.key?.value || "" }) });
      toast("Key saved on this machine. It bills per use.");
      await refreshSetup();
    } catch (error) { toast(error.message, true); }
    finally { if (button) button.disabled = false; }
    return;
  }
  const form = event.target.closest("form[data-link-form]");
  if (!form) return;
  event.preventDefault();
  const button = form.querySelector("button[type=submit]");
  if (button) button.disabled = true;
  try {
    await api("/api/studio-link", { method:"POST", body: JSON.stringify({ origin: form.elements.origin?.value || "", token: form.elements.token?.value || "" }) });
    toast("Connected. Journeys run here will report to your account.");
    await refreshSession();
  } catch (error) { toast(error.message, true); }
  finally { if (button) button.disabled = false; }
});

document.addEventListener("change", (event) => {
  const picker = event.target.closest("#findings-run, #coverage-run");
  if (picker) { state.selectedRunId = picker.value; renderRuns(); }
});

document.addEventListener("submit", (event) => {
  const audit = event.target.closest("form.audit-form");
  if (audit) { event.preventDefault(); auditWebsite(audit.elements.url.value).catch((error) => toast(error.message, true)); return; }
  const prompt = event.target.closest("#prompt-form");
  if (prompt) { event.preventDefault(); startFromPrompt(prompt.elements.input.value).catch((error) => toast(error.message, true)); }
  const ask = event.target.closest("#chat-ask");
  if (ask) { event.preventDefault(); answerAsk(ask, "submit"); }
  const alertsForm = event.target.closest("#alerts-form");
  if (alertsForm) { event.preventDefault(); saveAlerts(alertsForm.elements.webhook?.value || $("#alert-webhook")?.value || ""); }
  const signin = event.target.closest("#signin-form");
  if (signin) { event.preventDefault(); requestSignInLink(signin.elements.email.value.trim()); }
  const keep = event.target.closest("#chat-keep");
  if (keep) { event.preventDefault(); keepJourney(keep); }
});
document.addEventListener("click", (event) => {
  const button = event.target.closest("#chat-ask [data-ask]");
  if (button && button.type === "button") { event.preventDefault(); answerAsk(button.closest("#chat-ask"), button.dataset.ask); }
  const play = event.target.closest("[data-run-journey]");
  if (play) { event.preventDefault(); runJourney(play.dataset.runJourney).catch((error) => toast(error.message, true)); }
  if (event.target.closest("[data-signin]")) {
    event.preventDefault();
    // With Cloudflare Access in front, the sign-in page is Cloudflare's; otherwise ask for an
    // address here and mail a link.
    if (state.session?.signInProvider === "cloudflare") { location.href = "/auth/cloudflare"; return; }
    state.signInOpen = true; renderAccount(); showPrompt(); setTimeout(() => $("#signin-email")?.focus(), 50);
  }
  if (event.target.closest("[data-signout]")) { event.preventDefault(); signOut(); }
  if (event.target.closest("[data-keep=dismiss]")) { event.preventDefault(); state.pendingKeep = null; renderChat(); }
  const openB = event.target.closest("[data-open-brand]");
  if (openB) { event.preventDefault(); openBrand(openB.dataset.openBrand).catch((error) => toast(error.message, true)); return; }
  const forgetB = event.target.closest("[data-forget-brand]");
  if (forgetB) { event.preventDefault(); api(`/api/brands/${encodeURIComponent(forgetB.dataset.forgetBrand)}`, { method:"DELETE" }).then(async () => { toast("Forgotten."); await loadBrands(); renderBrands(); renderOwnedLink(); }).catch((error) => toast(error.message, true)); return; }
  const forgetJ = event.target.closest("[data-forget-journey]");
  if (forgetJ) { event.preventDefault(); forgetJourney(forgetJ.dataset.forgetJourney).catch((error) => toast(error.message, true)); }
  if (event.target.closest("[data-open-owned]")) { event.preventDefault(); showProduct(); activateView("runs"); renderRuns(); }
  if (event.target.closest("[data-alert-test]")) { event.preventDefault(); testAlerts(); }
  if (event.target.closest("[data-alert-clear]")) { event.preventDefault(); saveAlerts(""); }
  if (event.target.closest("#create-token")) { event.preventDefault(); createToken(); }
  const revoke = event.target.closest("[data-revoke-token]");
  if (revoke) { event.preventDefault(); revokeToken(revoke.dataset.revokeToken).catch((error) => toast(error.message, true)); }
  if (event.target.closest("[data-dismiss-token]")) { event.preventDefault(); state.newToken = null; renderTokens(); }
  if (event.target.closest("[data-copy-token]")) {
    event.preventDefault();
    const text = $("#token-value")?.textContent || "";
    navigator.clipboard?.writeText(text).then(() => toast("Copied. Paste it where your agent runs."), () => toast("Select the text and copy it.", true));
  }
  const forget = event.target.closest("[data-forget-actor]");
  if (forget) { event.preventDefault(); forgetActor(forget.dataset.forgetHost, forget.dataset.forgetActor).catch((error) => toast(error.message, true)); }
});

$$("[data-brand-home]").forEach((button) => button.addEventListener("click", () => state.project?.connected ? (showProduct(), activateView("overview")) : showPrompt()));
$("#command-run").addEventListener("click", () => { state.promptRun = false; runOperation("initialize", operationPayload({ explore:true })).catch((error) => toast(error.message, true)); });
$("#refresh-project").addEventListener("click", () => refresh().catch((error) => toast(error.message, true)));
$("#change-source").addEventListener("click", showPrompt);
$("#chat-toggle").addEventListener("click", () => setChatCollapsed(!state.chatCollapsed));
$("#repository-switcher").addEventListener("change", async (event) => {
  try { await api("/api/repositories/select", { method:"POST", body:JSON.stringify({ id:event.target.value }) }); state.selectedTargetId = ""; await refreshSession(); await refresh(); } catch (error) { toast(error.message, true); }
});
$("#explore").addEventListener("click", () => { state.promptRun = false; runOperation("initialize", operationPayload({ explore:true })).catch((error) => toast(error.message, true)); });
$("#start-session").addEventListener("click", () => runOperation("session-start", operationPayload()).catch((error) => toast(error.message, true)));
$("#refresh-live-session").addEventListener("click", () => runOperation("session-act", { action:"tree" }).catch((error) => toast(error.message, true)));
$("#end-session").addEventListener("click", () => runOperation("session-end").catch((error) => toast(error.message, true)));
$("#save-live-flow").addEventListener("click", () => { const name=$("#live-flow-name").value.trim(); if (!name) { toast("Name the Flow before saving it", true); return; } runOperation("session-save-flow", { name }).catch((error) => toast(error.message, true)); });
$("#live-tap").addEventListener("click", () => { const id=$("#live-action-target").value.trim(); if (!id) { toast("Choose or enter a semantic target", true); return; } runOperation("session-act", { action:"tap", id }).catch((error) => toast(error.message, true)); });
$("#live-type").addEventListener("click", () => { const id=$("#live-action-target").value.trim(), text=$("#live-action-text").value; if (!id) { toast("Choose or enter a field", true); return; } runOperation("session-act", { action:"type", id, text }).catch((error) => toast(error.message, true)); });
$("#live-back").addEventListener("click", () => runOperation("session-act", { action:"back" }).catch((error) => toast(error.message, true)));
$("#live-swipe").addEventListener("click", () => runOperation("session-act", { action:"swipe", direction:"up" }).catch((error) => toast(error.message, true)));
$("#run-gate").addEventListener("click", () => runOperation("gate", operationPayload()).catch((error) => toast(error.message, true)));

// runtapp.com's hero is the same prompt as this screen, so it hands the target over as
// ?target=... Prefill it and start the run, so arriving here does not mean retyping what was
// already typed on the landing page. The URL is cleaned up either way so a refresh does not
// silently re-run it.
// Coming back from a sign-in link: say what happened, then clean the URL.
function signInOutcome() {
  let outcome = "";
  try { outcome = new URLSearchParams(window.location.search).get("signin") || ""; } catch { return; }
  if (!outcome) return;
  try { window.history.replaceState({}, "", window.location.pathname); } catch { /* history may be unavailable */ }
  if (outcome === "done") toast(`Signed in${state.session?.email ? ` as ${state.session.email}` : ""}.`);
  if (outcome === "expired") { toast("That sign-in link has expired or was already used — ask for a new one.", true); state.signInOpen = true; renderAccount(); }
  if (outcome === "failed") { toast("That sign-in did not complete. Try again, or ask for a link by email.", true); state.signInOpen = true; renderAccount(); }
}

function handoffTarget() {
  let target = "";
  try { target = new URLSearchParams(window.location.search).get("target") || ""; } catch { return ""; }
  target = target.trim().slice(0, 512);
  if (!target) return "";
  try { window.history.replaceState({}, "", window.location.pathname); } catch { /* history may be unavailable */ }
  return target;
}

try {
  try { setChatCollapsed(localStorage.getItem("tapp:chat-collapsed") === "1"); } catch { /* storage may be unavailable */ }
  if (state.connection) {
    // Say what is happening before the machine answers: a blank page while Chrome asks for
    // permission reads as broken.
    showPrompt();
    $("#onboarding-mode-pill").textContent = "Connecting · your machine";
    const note = $("#connecting-note");
    if (note) { note.textContent = `Connecting to your machine at ${state.connection.origin}… If Chrome asks whether this site may access devices on your local network, allow it — that is your own machine.`; note.classList.remove("hidden"); }
  }
  await refreshSession();
  await refresh();
  if (state.project?.connected && !state.project?.state?.inspected) await runOperation("initialize", { write:true });
  signInOutcome();
  // A link to /#runs (or a bookmark) opens what you own rather than the empty prompt.
  if (window.location.hash === "#runs" && (state.journeys?.length || state.audits?.length || state.explores?.length)) {
    showProduct(); activateView("runs"); renderRuns();
  }
  // admin.runtapp.com redirects to /admin: open the owner's view, or say plainly why it is not here.
  if (window.location.pathname === "/admin") {
    if (state.session?.admin) { showProduct(); activateView("admin"); renderAdmin(); }
    else if (state.session?.access === "anonymous") { state.signInOpen = true; renderAccount(); showPrompt(); }
    else toast("That account is not an owner of this deployment.", true);
  }

  const handoff = handoffTarget();
  if (handoff) {
    const input = $("#prompt-input");
    if (input) input.value = handoff;
    if (classifyPrompt(handoff).kind === "business") { showPrompt(); clearBusinessResults(); }
    else await startFromPrompt(handoff);
  }
} catch (error) { toast(error.message, true); }
