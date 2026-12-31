// Local transport adapter for Tapp's shared customer product operations. The
// browser is a customer interface, not a web-only test driver. Repository
// sources are server-owned workspaces and every target operation resolves a
// canonical Application Model identity before it builds or runs anything.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { customerProductContract } from "../../browser/product-contract.js";
import { BrowserWorkspaceRegistry } from "./browser-workspaces.js";
import { selectApplicationTarget } from "./ci-setup.js";
import { initializeProductProject, prepareProductTarget, readProductProject, runProductGate } from "./product-operations.js";
import { readCaptureProvenance, writeCaptureProvenance } from "./capture-provenance.js";
import { collectShots, writeHtmlReport } from "./html-report.js";
import { classifyPrompt } from "../../browser/view-model.js";
import { JobLanes } from "./job-lanes.js";
import { browserSlots } from "./browser-slots.js";
import { AccountStore, PLAN_TIERS } from "./account-store.js";
import { ActorStore, hostKey } from "./actor-store.js";
import { createMailer, signInMessage } from "./mailer.js";
import { accessConfig, createAccessVerifier } from "./access-jwt.js";
import { oauthProviders, oauthAuthorizeUrl, oauthEmailFromCode, isOauthProvider } from "./oauth.js";
import { journeyFromCapture, flowToYaml, JourneyStore, slugify } from "./journeys.js";
import { keepWorkingMoment, PROOF_RUNS, runTestCarefully, runTestOnce, stepInWords, testSlug } from "./site-tests.js";
import { AlertStore, alertForChange, alertMessage, brandAlertMessage, deliverAlert } from "./alerts.js";
import { ENGINES, detectEngines, claudeArguments, agentLines, runClaude, startClaudeSignIn, tappMcpConfig, tappMcpServer, codexArguments, codexLines, runCodex } from "./engines.js";
import { ChatGPTPlan } from "./chatgpt-plan.js";
import { setupPlan, automaticSteps, runSetupStep, SETUP_STEPS, toolsPath } from "./machine-setup.js";
import { detectServices, signInService, serviceSignedIn, readyServices, stopTree } from "./project-services.js";
import { mapBrand, fetchPublicPage, pageTitle, BrandStore, dueBrands } from "./surfaces.js";
import { publicGet } from "./public-network.js";
import { platformStates, selfHostAnswer, PLATFORM_TARGETS, hostToolchain } from "./platforms.js";
import { isMacosAppBundle } from "./macos-driver.js";
import { discoverApps, discoverBusinesses } from "./app-store-discovery.js";
import { derivePersonas, deriveJourneysFromObservation, understandSite, summarizePageDiscovery, buildLayeredFeedbackReport, formatLayeredFeedbackMarkdown } from "./personas.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const assetRoot = path.join(packageRoot, "browser");
const JSON_BODY_LIMIT = 1024 * 1024;
const SESSION_COOKIE = "tapp_local_session";

const contentTypes = new Map([
  [".css", "text/css; charset=utf-8"], [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"], [".json", "application/json; charset=utf-8"],
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".webm", "video/webm"], [".mp4", "video/mp4"], [".mov", "video/quicktime"], [".svg", "image/svg+xml"],
]);

function sameSecret(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cookies(request) {
  return Object.fromEntries(String(request.headers.cookie || "").split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const at = part.indexOf("=");
    return at < 0 ? [part, ""] : [part.slice(0, at), decodeURIComponent(part.slice(at + 1))];
  }));
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  response.end(JSON.stringify(value));
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > JSON_BODY_LIMIT) { reject(Object.assign(new Error("Request body exceeds 1 MiB"), { statusCode: 413 })); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!chunks.length) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(Object.assign(new Error("Request body must be valid JSON"), { statusCode: 400 })); }
    });
    request.on("error", reject);
  });
}

export function serveFile(response, file, { inline = true, request } = {}) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) { response.writeHead(404); response.end("Not found"); return; }
  const size = stat.size;
  const headers = {
    "content-type": contentTypes.get(path.extname(file).toLowerCase()) || "application/octet-stream",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": size,
  };
  if (!inline) headers["content-disposition"] = `attachment; filename="${path.basename(file).replaceAll('"', "")}"`;
  let range;
  if (request && headers["content-type"].startsWith("video/")) {
    headers["accept-ranges"] = "bytes";
    const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range || "");
    if (request.method === "GET" && match && (match[1] || match[2])) {
      const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
      const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
      if (start > end || !Number.isSafeInteger(start)) {
        response.writeHead(416, { ...headers, "content-range": `bytes */${size}`, "content-length": 0 });
        response.end();
        return;
      }
      range = { start, end };
      headers["content-range"] = `bytes ${start}-${end}/${size}`;
      headers["content-length"] = end - start + 1;
    }
  }
  response.writeHead(range ? 206 : 200, headers);
  if (request?.method === "HEAD") { response.end(); return; }
  const stream = fs.createReadStream(file, range);
  response.on("close", () => stream.destroy());
  stream.on("error", error => response.destroy(error)).pipe(response);
}

function serveBrowserIndex(response, { apiBase = "", loginUrl = "" } = {}) {
  const file = path.join(assetRoot, "index.html");
  let html = fs.readFileSync(file, "utf8");
  const encode = (value) => String(value || "").replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  html = html
    .replace('<meta name="tapp-api-base" content="">', `<meta name="tapp-api-base" content="${encode(apiBase)}">`)
    .replace('<meta name="tapp-login-url" content="">', `<meta name="tapp-login-url" content="${encode(loginUrl)}">`);
  response.writeHead(200, {
    "content-type":"text/html; charset=utf-8",
    "content-length":Buffer.byteLength(html),
    "cache-control":"no-store",
    "x-content-type-options":"nosniff",
  });
  response.end(html);
}

function assetPath(pathname) {
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/assets\//, "");
  const candidate = path.resolve(assetRoot, relative);
  return candidate.startsWith(assetRoot + path.sep) ? candidate : null;
}

function captureRoot() {
  return path.join(process.env.TAPP_HOME || path.join(os.homedir(), ".tapp"), "captures");
}

function capturePath(captureId, relative = "report.html") {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(captureId)) return null;
  const root = path.resolve(captureRoot(), captureId);
  const candidate = path.resolve(root, relative || "report.html");
  return candidate === root || candidate.startsWith(root + path.sep) ? candidate : null;
}

// Captures live in one flat directory shared by every run on this machine. A public Studio has
// many visitors in it, so an anonymous visitor's capture is stamped with their visitor id and
// only ever listed or served back to them. An unstamped capture belongs to the operator.
const VISITOR_MARKER = ".visitor";
const VISITOR_COOKIE = "tapp_visitor";
// A signed-in tapp account on a public Studio (ADR-0009 slice 2). The cookie is a session token
// whose hash the account store knows; see account-store.js.
const ACCOUNT_COOKIE = "tapp_account";
// One-time value tying an OAuth callback to the browser that started it.
const OAUTH_STATE_COOKIE = "tapp_oauth_state";

// What a signed-out visitor on a public Studio may reach. Everything absent from this list is
// refused, so a new route is private until someone deliberately opens it.
function anonymousAllows(method, pathname) {
  if (method === "HEAD" && (pathname.startsWith("/assets/") || pathname === "/robots.txt" || pathname === "/favicon.ico")) return true;
  if (method === "GET") {
    if (pathname === "/" || pathname === "/admin" || pathname === "/privacy.html" || pathname === "/terms.html" || pathname === "/robots.txt" || pathname === "/favicon.ico" || pathname === "/api/version" || pathname === "/api/session" || pathname === "/api/audits") return true;
    if (pathname === "/api/platforms") return true;
    if (pathname.startsWith("/assets/")) return true;
    if (/^\/api\/captures\/[A-Za-z0-9._-]{1,128}\/files$/.test(pathname)) return true;
    if (/^\/evidence\/captures\//.test(pathname)) return true;
    if (/^\/api\/jobs\/[a-f0-9]{20}(\/frame)?$/.test(pathname)) return true;
    // Following a sign-in link from an email, arriving back from Cloudflare Access, or either
    // leg of "Continue with Google".
    if (pathname === "/auth/cloudflare" || /^\/auth\/[a-z]{2,20}(\/callback)?$/.test(pathname) || /^\/auth\/[A-Za-z0-9_-]{20,}$/.test(pathname)) return true;
    return false;
  }
  // Signing in or creating an account is allowed before a session exists.
  if (method === "POST" && (pathname === "/api/auth/link" || pathname === "/api/auth/register" || pathname === "/api/auth/password")) return true;
  // The cloud is "coming soon": an address to tell when it is, nothing more (ADR-0011 §3).
  if (method === "POST" && pathname === "/api/cloud/interest") return true;
  // A visitor may start a read-only audit, and may *ask* about the other kinds of target so the
  // Studio can say where they actually run. A bare 401 reads as "broken" to someone who typed a
  // repo into the landing page, which is how five of its six examples used to dead-end.
  // `explore` is listed so a visitor receives the honest "run this on your own machine" answer
  // from the handler, rather than a bare 401 that reads as broken.
  // Saying "I would use this for Android" is the one piece of demand a stranger can give us,
  // and the reason to ask is strongest exactly when the answer was "not from here".
  if (method === "POST" && pathname === "/api/platforms/interest") return true;
  // A brand map is read-only on public pages, like the audit, and is what a name or a website
  // typed on the first screen becomes (ADR-0013).
  return method === "POST" && ["/api/operations/audit", "/api/operations/brand", "/api/operations/open", "/api/operations/explore-build", "/api/operations/explore"].includes(pathname);
}

// A signed-in account may do what a visitor may, plus: start a real exploration (which can stop
// at a sign-in and ask), answer that ask, and see and forget the test accounts it has stored.
// Repositories, live sessions and the gate stay the operator's — they are this machine's.
function accountAllows(method, pathname) {
  if (anonymousAllows(method, pathname)) return true;
  if (method === "POST" && (pathname === "/api/auth/signout" || /^\/api\/jobs\/[a-f0-9]{20}\/input$/.test(pathname))) return true;
  if (method === "GET" && (pathname === "/api/actors" || pathname === "/api/journeys" || /^\/api\/journeys\/[a-z0-9-]{1,60}\/yaml$/.test(pathname) || pathname === "/api/tokens" || pathname === "/api/admin/overview" || pathname === "/api/alerts")) return true;
  // Where to be told that a journey stopped working.
  if (method === "POST" && (pathname === "/api/alerts" || pathname === "/api/alerts/test")) return true;
  // Personal access tokens: the owner's coding agent acting as them (ADR-0009 slice 4).
  if (method === "POST" && pathname === "/api/tokens") return true;
  // The deployment's owner marks an account paid or extends its trial; the handler checks who.
  if (method === "POST" && pathname === "/api/admin/plan") return true;
  if (method === "DELETE" && /^\/api\/tokens\/[a-f0-9]{12}$/.test(pathname)) return true;
  if (method === "DELETE" && /^\/api\/actors\/[A-Za-z0-9.:-]{1,253}\/[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(pathname)) return true;
  // Journeys: keep a proven run, replay it, forget it (ADR-0009 slice 3).
  if (method === "POST" && (/^\/api\/captures\/[A-Za-z0-9._-]{1,128}\/keep$/.test(pathname) || pathname === "/api/operations/run-flow" || pathname === "/api/journeys")) return true;
  // A journey run on the owner's own machine reports how it went (ADR-0011 §4).
  if (method === "POST" && pathname === "/api/journeys/report") return true;
  // Brands kept to come back to (ADR-0013): list, open, forget.
  if (method === "GET" && (pathname === "/api/brands" || /^\/api\/brands\/[a-z0-9-]{1,80}$/.test(pathname))) return true;
  if (method === "DELETE" && /^\/api\/brands\/[a-z0-9-]{1,80}$/.test(pathname)) return true;
  if (method === "DELETE" && /^\/api\/journeys\/[a-z0-9-]{1,60}$/.test(pathname)) return true;
  // Hosted customer visits, follow-up chat, tests, and live frames.
  if (method === "GET" && (pathname === "/api/personas" || /^\/api\/agent\/shots\/[A-Za-z0-9-]+\.(?:png|jpg|webp)$/.test(pathname))) return true;
  if (method === "POST" && (pathname === "/api/operations/persona-team" || pathname === "/api/operations/chat" || pathname === "/api/operations/start-test" || /^\/api\/journeys\/[a-z0-9-]{1,60}\/off$/.test(pathname))) return true;
  return false;
}

// Starting a new cloud exploration or importing journeys requires an active plan; replaying
// already-saved $0 deterministic Flows stays free forever on every tier.
function cloudRunRoute(method, pathname) {
  if (method !== "POST") return false;
  return pathname === "/api/operations/explore" || pathname === "/api/operations/start-test" || pathname === "/api/journeys"
    || /^\/api\/captures\/[A-Za-z0-9._-]{1,128}\/keep$/.test(pathname);
}

function trialEndedMessage(plan) {
  const when = plan?.endsAt ? ` on ${String(plan.endsAt).slice(0, 10)}` : "";
  return `Your free trial ended${when}. Cloud runs — going inside a site, kept journeys and daily checks — are for accounts on a plan. Write to hello@runtapp.com, or run everything on your own machine, where nothing is gated: npx -y @aarwitz/tapp@latest app`;
}

// One visitor may start a bounded number of audits per hour. Each audit drives a real browser
// over as many as 20 pages, so this is about the machine, not about abuse alone.
const AUDIT_LIMIT_PER_HOUR = 10;
const auditHistory = new Map();
function auditRateLimit(visitorId, method, pathname) {
  if (method !== "POST" || !["/api/operations/audit", "/api/operations/explore"].includes(pathname)) return 0;
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const recent = (auditHistory.get(visitorId) || []).filter((at) => now - at < hour);
  if (auditHistory.size > 5000) auditHistory.clear();
  if (recent.length >= AUDIT_LIMIT_PER_HOUR) return Math.ceil((hour - (now - recent[0])) / 1000);
  recent.push(now);
  auditHistory.set(visitorId, recent);
  return 0;
}

function captureOwner(captureId) {
  const marker = capturePath(captureId, VISITOR_MARKER);
  if (!marker) return null;
  try { return fs.readFileSync(marker, "utf8").trim() || null; } catch { return null; }
}

function setCaptureOwner(captureId, visitorId) {
  const marker = capturePath(captureId, VISITOR_MARKER);
  if (!marker || !visitorId) return;
  try { fs.writeFileSync(marker, `${visitorId}\n`, { mode: 0o600 }); } catch { /* evidence is still written */ }
}

// `owner` null means the operator, who sees every capture; a visitor id sees only their own.
function visibleToOwner(captureId, owner) {
  return owner === null || captureOwner(captureId) === owner;
}

// Read-only website audits live in the captures directory like every other run; the Studio
// lists the ones with a summary file. Newest first, bounded.
function listAudits(limit = 50, owner = null, hosted = false) {
  const root = captureRoot();
  let names;
  try { names = fs.readdirSync(root); } catch { return []; }
  const audits = [];
  for (const name of names) {
    if (!name.startsWith("web-audit-")) continue;
    if (!visibleToOwner(name, owner)) continue;
    const summaryPath = path.join(root, name, "audit.json");
    let summary;
    try { summary = JSON.parse(fs.readFileSync(summaryPath, "utf8")); } catch { continue; }
    if (hosted) summary = withAuditPageUrls(summary);
    const provenance = readCaptureProvenance(path.join(root, name));
    audits.push({
      id: name, createdAt: provenance?.createdAt || fs.statSync(summaryPath).mtime.toISOString(),
      url: summary.url, pagesAudited: summary.pagesAudited || 0, pagesWithUnverifiableWiring: summary.pagesWithUnverifiableWiring || 0,
      ...(summary.inconclusive ? { inconclusive: true, observationLimits: summary.observationLimits } : {}),
      findingCounts: summary.findingCounts || {}, issueCount: summary.issueCount ?? (summary.issues || []).length,
      issues: (summary.issues || []).slice(0, 60), checkedFor: summary.checkedFor || [], notChecked: summary.notChecked || [],
      // Things a person would notice and not like — carried through so the run detail can show
      // them under "Worth a look", apart from the defect count.
      observations: (summary.observations || []).slice(0, 60), observationCount: summary.observationCount ?? (summary.observations || []).length,
      // And the third kind — what an assistant acting for a customer meets — under "For assistants".
      forAssistants: (summary.forAssistants || []).slice(0, 60), forAssistantsCount: summary.forAssistantsCount ?? (summary.forAssistants || []).length,
      ...(Array.isArray(summary.suggestedCustomers) ? { suggestedCustomers: summary.suggestedCustomers } : {}),
      ...(summary.understanding ? { understanding: summary.understanding } : {}),
    });
  }
  return audits.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
}

// Everything the Studio can show for one capture, as paths relative to /evidence/captures/<id>/.
function captureFiles(captureId) {
  const root = capturePath(captureId, ".");
  if (!root || !fs.existsSync(root)) return null;
  const shots = collectShots(root).slice(0, 24);
  const recording = ["exploration.mp4", "exploration.webm", "replay.mp4", "replay.webm", "exploration.mov"].find((name) => fs.existsSync(path.join(root, name))) || null;
  return { id: captureId, shots, recording, report: fs.existsSync(path.join(root, "report.html")) ? "report.html" : null, provenance: readCaptureProvenance(root) };
}

// Explorations started from the prompt (a bundle id, an .app or .apk) have no repository to list
// them under; they are listed from their captures like audits are.
function listBuildExplores(limit = 50, owner = null) {
  const root = captureRoot();
  let names;
  try { names = fs.readdirSync(root); } catch { return []; }
  const runs = [];
  for (const name of names) {
    if (!visibleToOwner(name, owner)) continue;
    const provenance = readCaptureProvenance(path.join(root, name));
    if (!provenance || provenance.kind !== "explore" || provenance.origin !== "studio-prompt") continue;
    let report = null;
    try { report = JSON.parse(fs.readFileSync(path.join(root, name, "report.json"), "utf8")); } catch { /* older capture */ }
    runs.push({ id: name, createdAt: provenance.createdAt, platform: provenance.platform, target: provenance.target, report });
  }
  return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
}

// Mark a capture as prompt-started so the Studio lists it in Runs without a repository. The
// report summary beside it is what the list row and detail read; the capture stays the evidence.
function markPromptStarted(structured) {
  try {
    const captureDir = structured?.capture?.path;
    if (!captureDir) return;
    const provenancePath = path.join(captureDir, "provenance.json");
    const provenance = JSON.parse(fs.readFileSync(provenancePath, "utf8"));
    fs.writeFileSync(provenancePath, JSON.stringify({ ...provenance, origin: "studio-prompt" }, null, 2));
    fs.writeFileSync(path.join(captureDir, "report.json"), JSON.stringify({ headline: structured.headline, inconclusive: structured.inconclusive, screensExplored: structured.screensExplored, actionsPerformed: structured.actionsPerformed, findingCounts: structured.findingCounts, findings: structured.findings, checkedFor: structured.checkedFor, notChecked: structured.notChecked, platform: structured.platform, target: structured.target }, null, 2));
  } catch { /* listing is a convenience; the capture is the evidence */ }
}

// How a journey gets inside. A journey either types the credentials (it has a `login` step, so it
// was kept from a run that met the sign-in form and must start signed OUT) or it resumes the
// actor's saved session (no `login` step: the run it came from already began inside). Doing both
// breaks the first kind — the browser starts inside and the journey's own first step, waiting for
// the sign-in screen, never matches.
export function journeySignInPlan(flow = {}) {
  const signsIn = (flow.steps || []).some((step) => step && typeof step === "object" && "login" in step);
  return { signsIn, usesSession: !!flow.actor && !signsIn };
}

function newTestEvidence(ownerKey) {
  const captureId = `flow-web-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  const dir = path.join(captureRoot(), captureId);
  fs.mkdirSync(dir, { recursive: true });
  if (ownerKey) setCaptureOwner(captureId, ownerKey);
  return { captureId, dir };
}
function dropTestEvidence({ dir }) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* evidence of a retry */ } }

// Asked only when a page would not open: is that the site, or is it us?
const SUGGESTIONS_FILE = "suggested-tests.json";
const suggestionForScreen = ({ name, why, needs, needsKind, tried, flow }, index) => ({ index, slug: flow ? testSlug(flow) : "", name, why, needs: needs || "", needsKind: needsKind || "", tried: tried === true, steps: (flow?.steps || []).map(stepInWords) });

async function canReachInternet() {
  const response = await fetch("https://www.gstatic.com/generate_204", { signal: AbortSignal.timeout(6_000) });
  return response.status < 500;
}

// The runner's log is marker lines; the chat wants one plain sentence per step that worked.
function testLines(result, flow) {
  const out = [];
  for (const line of result?.lines || []) {
    const match = String(typeof line === "string" ? line : line.text || "").match(/^OCQA_FLOW_STEP:(\{.*\})$/);
    if (!match) continue;
    try { const step = JSON.parse(match[1]); if (step.status === "pass") out.push(`✓ ${stepInWords(flow.steps[step.index - 1])}`); } catch { /* a torn line */ }
  }
  return out;
}

// Replay one web journey and record how it went. Shared by the Studio's Run button and the
// daily check, so both leave the same status and the same evidence behind.
async function replayJourney({ store, slug, flow, actorRoot = "", ownerKey = null, progress = () => {}, alerts = null, origin = "", patient = false, email = null }) {
  // A journey that signs in does so as the test account tapp was told about for that site: the
  // values come from the encrypted actor store at replay and never from the file.
  const variables = {};
  let storageStatePath = "";
  // A journey signs in one of two ways, and they are mutually exclusive:
  //   it has a `login` step  → it was kept from a run that met the sign-in form, so it must START
  //                            SIGNED OUT and type the credentials. Handing it a saved session
  //                            would drop it inside the app, where its own first step ("wait for
  //                            the sign-in screen") can never match.
  //   it has no `login` step → it was kept from a run that already began inside, so the saved
  //                            session is the only way back in.
  const { signsIn, usesSession } = journeySignInPlan(flow);
  if (flow.url && (flow.actor || signsIn)) {
    const actors = new ActorStore(actorRoot ? { root: actorRoot } : {});
    const record = actors.read(flow.url, flow.actor || "default");
    if (record?.credentials?.email) variables.TEST_EMAIL = record.credentials.email;
    if (record?.credentials?.password) variables.TEST_PASSWORD = record.credentials.password;
    if (usesSession) {
      storageStatePath = actors.sessionFile(flow.url, flow.actor) || "";
      // Say why plainly, rather than letting every step time out looking for a signed-in screen.
      if (!storageStatePath) throw new Error(`This journey starts already signed in, but tapp no longer has a session for '${flow.actor}' on this site. Explore it again and sign in, and the journey will work from the new session.`);
    }
  }
  const settings = store.settings(slug);
  progress({ phase: "runtime", text: `Running ${flow.name || slug}` });
  let run;
  try {
    run = await runTestCarefully({
      flow, variables, storageStatePath, allowSend: settings.allowSend === true, online: canReachInternet,
      // A run somebody is watching looks again at once; the daily one can afford to wait a little.
      ...(patient ? {} : { retryAfterMs: [2_000] }),
      newDir: () => newTestEvidence(ownerKey), dropDir: dropTestEvidence,
      onRetry: (failed) => progress({ phase: "replay", text: `${failed.failure?.text || failed.note} Looking again to be sure…` }),
    });
  } finally { if (storageStatePath) { try { fs.rmSync(storageStatePath, { force: true }); } catch { /* temp */ } } }
  const { result, failure = null, attempts, evidence: { captureId, dir: evidenceDir } } = run;
  for (const line of testLines(result, flow)) progress({ phase: "replay", text: line });
  if (run.outcome === "needs-yes") {
    // tapp stopped itself, so the site is not broken. Say so once and wait for the owner.
    store.saveSettings(slug, { on: false, needsKind: "permission_to_send" });
    progress({ phase: "replay", text: run.note });
    if (email && patient && alerts?.read().email !== false) {
      await email({ subject: `${safeHost(flow.url)}: “${flow.name || slug}” needs your yes`, text: `“${flow.name || slug}” is paused. ${run.note}\n\n${origin ? `Allow it here: ${origin.replace(/\/$/, "")}/#tests` : "Allow it under Tests."}` })
        .catch((error) => logUsage("alert.email.failed", { error: String(error.message || error).slice(0, 160) }));
    }
  }
  if (["unknown", "needs-yes"].includes(run.outcome)) {
    // It says nothing about the site, so it changes nothing and tells nobody.
    progress({ phase: "replay", text: run.note });
    return { kind: "journey", name: flow.name || slug, slug, url: flow.url || "", passed: null, note: run.note, executed: result.executed, total: result.total, failed: 0, status: store.status(slug), change: null, capture: { id: captureId, path: evidenceDir } };
  }
  if (failure) {
    const goodId = store.status(slug)?.good?.captureId;
    failure.worked = keepWorkingMoment({ failure, flow, goodDir: goodId ? path.join(captureRoot(), goodId) : "", dir: evidenceDir });
    progress({ phase: "replay", text: failure.text });
  }
  // Read the old result before writing the new one: the news is the change, not the state.
  const previous = store.status(slug);
  const status = store.recordRun(slug, { passed: result.passed, captureId, executed: result.executed, total: result.total, failed: result.failed, attempts, failure });
  const change = alertForChange({ previous, current: status });
  let alert = null;
  if (change && alerts) {
    const settings = alerts.read();
    // Only the daily check writes to anyone: a run they started themselves, they are watching.
    if (email && patient && settings.email !== false) {
      const { text } = alertMessage({ kind: change, journey: flow.name || slug, status, origin });
      const host = safeHost(flow.url);
      await email({ subject: change === "broke" ? `${host}: “${flow.name || slug}” stopped working` : `${host}: “${flow.name || slug}” is working again`, text: `${text}\n\nYou can turn these emails off under Tests.` })
        .catch((error) => logUsage("alert.email.failed", { error: String(error.message || error).slice(0, 160) }));
    }
    if (settings.webhook) {
      alert = await deliverAlert({ webhook: settings.webhook, message: alertMessage({ kind: change, journey: flow.name || slug, status, origin }) });
      alerts.write({ lastDelivery: { at: new Date().toISOString(), journey: flow.name || slug, change, ...alert } });
    }
  }
  const replayRecording = ["replay.mp4", "replay.webm", "exploration.mp4", "exploration.webm"].find((name) => fs.existsSync(path.join(evidenceDir, name))) || null;
  return { kind: "journey", name: flow.name || slug, slug, url: flow.url || "", passed: result.passed, executed: result.executed, total: result.total, failed: result.failed, attempts, failure, status, change, ...(alert ? { alert } : {}), ...(replayRecording ? { recording: replayRecording } : {}), capture: { id: captureId, path: evidenceDir, ...(replayRecording ? { recording: replayRecording } : {}) } };
}

// "Make sure this always works": kept journeys on a public Studio are replayed on a schedule,
// each in its owner's lane so a check never queues ahead of the owner's own run. A journey is
// due when its last result is older than the interval (TAPP_JOURNEY_CHECK_HOURS, default 24);
// a restart therefore does not re-run everything, and a busy lane simply waits for the next tick.
// The scheduler's own memory of what it last looked at. The stored timestamp alone is not
// enough: a check that throws never writes one, and a kept file whose name disagrees with the
// slug inside it is re-written under another name, so both stay "due" forever. On runtapp.com
// that re-checked claude.ai and a timing-out journey every hour for days. Whatever the store
// says, the same site or journey is looked at no more than once per interval.
export function claimCheck(ledger, key, { intervalMs, now = Date.now() }) {
  const last = ledger.get(key);
  if (last !== undefined && now - last < intervalMs) return false;
  ledger.set(key, now);
  return true;
}

// The same memory, kept in a file so a restart does not forget it. Held in memory alone, every
// deploy or restart of runtapp.com looked at each kept site again: 7 looks at claude.ai in the
// day after the fix above went live, one per restart (TM-1544). Entries older than a week are
// dropped on load; a file that cannot be read or written leaves the memory working in-process.
export function fileCheckLedger(file, { now = Date.now(), keepMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  let entries = [];
  try { entries = Object.entries(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { /* none yet */ }
  const memory = new Map(entries.filter(([, at]) => Number.isFinite(at) && now - at < keepMs));
  const save = () => {
    try {
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(memory)), { mode: 0o600 });
      fs.renameSync(temp, file);
    } catch { /* in-process memory still holds */ }
  };
  return {
    get: (key) => memory.get(key),
    set: (key, at) => { memory.set(key, at); save(); return memory; },
    delete: (key) => { const had = memory.delete(key); if (had) save(); return had; },
  };
}

export function dueJourneys(journeys, { intervalMs, now = Date.now() }) {
  // A reported journey runs on somebody's own machine; the cloud has no flow to replay.
  // Only what the owner switched on. One that really sends something runs weekly, not daily.
  return journeys.filter((j) => j.on === true && j.source !== "reported" && (j.platform || "web") === "web"
    && (!j.status || now - Date.parse(j.status.at || 0) >= intervalMs * (j.allowSend ? 7 : 1)));
}

// ADR-0011 §4: results flow up, the browser never reaches down. A self-hosted Studio can be
// linked to an account on a hosted one with a token the owner created there; from then on a
// journey run here reports its name and result to that account. The link lives beside the
// machine's other state, readable by this user only. Never on a hosted Studio: its account IS
// the account.
function studioLinkPath() {
  return path.join(process.env.TAPP_HOME || path.join(os.homedir(), ".tapp"), "studio-link.json");
}
function readStudioLink() {
  try {
    const link = JSON.parse(fs.readFileSync(studioLinkPath(), "utf8"));
    return link && typeof link.origin === "string" && typeof link.token === "string" ? link : null;
  } catch { return null; }
}
function writeStudioLink(link) {
  const file = studioLinkPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(link), { mode: 0o600 });
}
function studioLinkSummary() {
  const link = readStudioLink();
  return link ? { origin: link.origin, email: link.email || "", linkedAt: link.linkedAt || null } : null;
}

// The person's own agent drives tapp from the chat (ADR-0012). Which one, and the session each
// chat thread continues, live beside the machine's other state.
function homeRoot() { return process.env.TAPP_HOME || path.join(os.homedir(), ".tapp"); }
function agentRoot() {
  return path.join(homeRoot(), "agent");
}

// A kept brand's surfaces that stopped answering, or are answering again, are told the way a
// journey's pass↔fail is (ADR-0013): to the account's webhook, one line per surface.
async function announceBrandChanges({ alerts, brandName, changes, origin }) {
  if (!alerts) return [];
  const settings = alerts.read();
  if (!settings.webhook) return [];
  const sent = [];
  for (const change of changes.filter((c) => c.change === "broke" || c.change === "recovered")) {
    const message = brandAlertMessage({ kind: change.change, brand: brandName, surface: change, origin });
    const delivery = await deliverAlert({ webhook: settings.webhook, message });
    alerts.write({ lastDelivery: { at: new Date().toISOString(), journey: `${brandName} · ${message.surface}`, change: change.change, ...delivery } });
    sent.push({ surface: message.surface, change: change.change, delivered: delivery.delivered });
  }
  return sent;
}
function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}
// Whether the agent may use this machine — run commands, install what is missing, edit the
// project — or only read it and drive tapp's tools (ADR-0012 §3a). The owner's choice, kept
// beside the engine choice; on by default on the person's own machine, which is the point of
// driving the agent there at all. Never on a hosted Studio, which spawns nothing.
function agentHands() {
  const saved = readJsonFile(path.join(agentRoot(), "hands.json"), null);
  return saved && typeof saved.hands === "boolean" ? saved.hands : true;
}
function selectedEngineId(engines) {
  const chosen = String(readJsonFile(path.join(agentRoot(), "engine.json"), {}).engine || "");
  if (chosen && engines.some((e) => e.id === chosen)) return chosen;
  return engines.find((e) => e.usable && e.drives)?.id || engines.find((e) => e.usable)?.id || "";
}
// Sign-ins to the services projects run on, held by the Studio for as long as it runs (a process
// an agent starts ends with its turn). See readyServices.
const serviceSignIns = new Map();

// A screenshot a tapp tool showed the agent, kept as a file so the chat and the stage can show the
// owner the same picture. The job's progress carries its address, never the image itself.
function keepAgentShot(job, image) {
  const dir = path.join(agentRoot(), "shots");
  fs.mkdirSync(dir, { recursive: true });
  job.shots = (job.shots || 0) + 1;
  const ext = /png/.test(image.mediaType) ? "png" : /webp/.test(image.mediaType) ? "webp" : "jpg";
  const name = `${String(job.id).replace(/[^A-Za-z0-9-]/g, "")}-${job.shots}.${ext}`;
  const fullPath = path.join(dir, name);
  fs.writeFileSync(fullPath, Buffer.from(image.data, "base64"));
  return { phase: "agent-shot", text: image.label || "What tapp saw", shot: `/api/agent/shots/${name}`, screenshot: fullPath, ...(image.cursor ? { cursor: image.cursor } : {}) };
}

// What the agent is told beyond its own defaults: the tapp skill (how to use the tools), and
// that it is in the Studio for the owner of this machine, with no shell.
function agentSystemPromptFile(hands = agentHands()) {
  const file = path.join(agentRoot(), "system.md");
  const skill = (() => { try { return fs.readFileSync(path.join(packageRoot, "skills", "tapp", "SKILL.md"), "utf8"); } catch { return ""; } })();
  const studio = [
    "# You are in the tapp Studio",
    // Who reads the chat: the owner of a business, not a developer (a first-time run, 2026-12-08,
    // answered in status codes and config file names).
    "## Who you are talking to\n\nThe person in this chat owns the business; they are not a developer. Write the way a trusted manager reports to an owner: plain words, short, and about their customers and their money. No jargon — no status codes, file names, commands, frameworks, \"deploy\", \"config\" or \"regex\" — unless they ask how. When you find problems, separate what is actually **broken**, what causes **customer friction**, and **ideas to grow sales or views** (never call a matter of taste a bug). Prefer `tapp_session` `steps` or `script` (`tapp.personas()`, `tapp.locate()`, `tapp.saveFlow()`, `tapp.checkpointFinding()`) to cover journeys fast without wasting turns. Look before you speak: use tapp's tools on their app so they see what you saw — the Studio shows them every screenshot a tapp tool gives you, so take a `tapp_session` screenshot at each moment they should see: where a customer gets stuck, and the same place after your fix. When they ask you to fix something and put it live, do it: change it, check it on their app with tapp's tools the way a customer would, put it live, then check the live app again and tell them it is done and where.\n\nHow a reply looks: it is read in a narrow chat, so write it like a text message from a good manager, not a report. Start with the answer in one sentence. Then at most three short bullets, one line each. No headings, no \"what I checked\" sections, no restating what the screenshots already show. If there is something you did not check or could not do, say it in one line. End with the one question they need to answer, if any. Aim for under 80 words; they can always ask for more.",
    hands
      ? "You are driving tapp from its Studio on this machine, for the person who owns it, through the `tapp_*` MCP tools. This is their own computer and they have let you use it: you may run commands, install what a target needs, start the app, and edit the project. The command lines of the services the project runs on (railway, firebase, vercel) are already on your PATH, installed by tapp, and tapp signs the owner in to them; use them directly. Never ask the owner to open a terminal, run a command, or paste a token: they run a business, not a computer. A process you start ends with your turn, so never tell the owner something is still running after you reply. Tell the owner only what they must do or decide — not how it was done — unless they ask. tapp's tools are how you drive the app under test; reading the project is how you orient. Keep replies short — the Studio shows screenshots and evidence beside the chat — and say plainly what you observed, what you could not, and what you did not try. Never claim a screen or journey works from source alone. A form with bot protection (Cloudflare Turnstile, reCAPTCHA, hCaptcha) refuses you by design while people pass: when tapp reports one, say the form could not be tested and why, never that it is broken."
      : "You are driving tapp from its Studio on this machine, for the person who owns it, through the `tapp_*` MCP tools. You have no shell and cannot edit files; tapp's tools are how you act, and reading the project is how you orient. Keep replies short — the Studio shows screenshots and evidence beside the chat — and say plainly what you observed, what you could not, and what you did not try. Never claim a screen or journey works from source alone. A form with bot protection (Cloudflare Turnstile, reCAPTCHA, hCaptcha) refuses you by design while people pass: when tapp reports one, say the form could not be tested and why, never that it is broken.",
  ].join("\n\n");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${skill}\n\n${studio}\n`, { mode: 0o600 });
  return file;
}

// An Anthropic API key the person pasted in the Studio: the fallback brain when no agent is
// signed in with a plan (ADR-0012 §4). Kept 0600 beside the machine's other state; shown only
// by its last four characters; handed to Claude Code only when it is NOT signed in with a plan,
// because an ANTHROPIC_API_KEY in the environment would override the plan and bill per use.
function apiKeyPath() { return path.join(agentRoot(), "anthropic-api-key"); }
function readApiKey() { try { return fs.readFileSync(apiKeyPath(), "utf8").trim(); } catch { return ""; } }
function apiKeySummary() { const key = readApiKey(); return { set: !!key, hint: key ? `…${key.slice(-4)}` : "" }; }
async function verifyAnthropicKey(key) {
  // The models list costs nothing and answers 401 for a bad key.
  const response = await fetch("https://api.anthropic.com/v1/models?limit=1", { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } });
  return response.ok;
}
// With a key on file, Claude Code works without a plan (billing per use); say so in its row.
function withApiKey(engines) {
  const key = readApiKey();
  if (!key) return engines;
  return engines.map((engine) => {
    if (engine.id !== "claude" || engine.state === "missing" || engine.billing === "plan") return engine;
    return { ...engine, state: "warning", usable: true, billing: "api-key", detail: "API key on file, which bills per use.", fix: "Sign in with your Claude account instead to use your plan: run `claude`, then /login." };
  });
}

// What a person needs on THIS machine for each thing tapp drives, from `tapp doctor` — the one
// place that already knows whether Xcode is installed, a simulator is booted, adb exists, the
// Accessibility permission is granted. The setup card shows these with the exact fix.
function setupTargets(report, platform = process.platform) {
  const p = report?.platforms || {};
  const mac = platform === "darwin";
  const item = (ok, text, fix = "") => ({ ok: !!ok, text, fix: ok ? "" : fix });
  const targets = [
    { id: "web", label: "Web", items: [
      item(p.web?.available, p.web?.available ? "Chromium for Playwright is installed" : "Chromium for Playwright is not installed yet", "tapp downloads it on the first web run; nothing to do."),
    ] },
    { id: "ios", label: "iOS", items: mac ? [
      item(p.ios?.xcode, p.ios?.xcode ? `${p.ios.xcode}` : "Xcode is not installed", "Install Xcode from the App Store and open it once to finish its setup."),
      item(p.ios?.bootedSimulator, p.ios?.bootedSimulator ? `${p.ios.bootedSimulator} is booted` : "No simulator is booted", "tapp boots one when a run needs it; or open Simulator.app."),
    ] : [item(false, "iOS runs on a Mac", "A Mac with Xcode runs iOS; this machine cannot.")] },
    { id: "android", label: "Android", items: [
      item(p.android?.adb, p.android?.adb ? "The Android SDK (adb) is installed" : "The Android SDK (adb) is not installed", "Install Android Studio or the command-line tools; set ANDROID_HOME if tapp still cannot find adb."),
      item((p.android?.devicesConnected || 0) > 0, (p.android?.devicesConnected || 0) > 0 ? `${p.android.devicesConnected} device(s) connected` : "No device or emulator is connected", "Plug in a phone with USB debugging allowed, or start an emulator from Android Studio."),
    ] },
    // A real iPhone, step by step as `tapp doctor` checked it (ios-device.js): the person's steps
    // with the exact thing to do, and the runner step tapp does itself behind its button.
    ...(mac && p.iphone ? [{ id: "iphone", label: "iPhone (real)", items: p.iphone.steps.map((step) => item(step.ok, step.text, step.fix)) }] : []),
    { id: "macos", label: "macOS app", items: mac ? [
      item(p.macos?.accessibility, p.macos?.accessibility ? "Accessibility permission granted" : "Accessibility permission not granted", "System Settings → Privacy & Security → Accessibility: allow the app that runs tapp (your terminal, or Node)."),
    ] : [item(false, "macOS apps run on a Mac", "A Mac runs macOS apps; this machine cannot.")] },
  ];
  // A target is ready when nothing on its list is missing — web counts as ready because the one
  // thing it needs arrives by itself.
  return targets.map((target) => ({ ...target, ready: target.id === "web" ? true : target.items.every((i) => i.ok) }));
}

// The Codex device sign-in (ADR-0012): `codex login --device-auth` prints a link and a one-time
// code and waits for the person to finish on any device. tapp shows those two things and polls.
// Started only when Codex is not signed in — starting the flow discards an existing sign-in.
const ANSI = /\u001b\[[0-9;]*m/g;
function parseDeviceAuth(text) {
  const plain = String(text).replace(ANSI, "");
  const url = plain.match(/https:\/\/\S+/)?.[0] || "";
  const code = plain.match(/\b[A-Z0-9]{4,6}-[A-Z0-9]{4,6}\b/)?.[0] || "";
  return url && code ? { url, code } : null;
}

function openBrowser(url) {
  const invocation = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : ["xdg-open", [url]];
  const child = spawn(invocation[0], invocation[1], { detached: true, stdio: "ignore", shell: false });
  child.unref();
}

function publicJob(job, { hosted = false } = {}) {
  return {
    id: job.id, operation: job.operation, status: job.status, repositoryId: job.repositoryId || null,
    createdAt: job.createdAt, completedAt: job.completedAt || null, progress: job.progress.slice(-1000), frame: !!job.latestFrame || !!job.liveSimulator, platform: job.platform || null,
    result: hosted ? hostedPayload(job.result) : job.result || null,
    error: job.error || null,
    // Fields only (labels, which are secure); what the person typed never travels back out.
    input: job.input ? { requestId: job.input.requestId, screen: job.input.screen, fields: job.input.fields, askedAt: job.input.askedAt } : null,
  };
}

export function normalizeInteractiveElements(elements = []) {
  const actionableRoles = new Set(["button", "cell", "checkbox", "input", "link", "secureField", "switch", "tab", "textField", "textView"]);
  const seen = new Set();
  const normalized = [];
  for (const element of Array.isArray(elements) ? elements : []) {
    const id = String(element.id || "").trim();
    const label = String(element.label || element.text || element.description || "").trim();
    const target = id || label;
    const role = String(element.role || (element.secure ? "secureField" : "other"));
    const type = String(element.type || element.class || "");
    const input = element.secure === true || /input|textfield|edittext|textarea|secure/i.test(`${role} ${type}`);
    const actionable = element.clickable === true || actionableRoles.has(role) || /XCUIElementType\(rawValue:\s*9\)/.test(type) || input;
    const key = target.toLocaleLowerCase();
    if (!target || !actionable || seen.has(key)) continue;
    seen.add(key);
    const hittable = element.hittable === true || element.clickable === true;
    normalized.push({
      id,
      label,
      type,
      role:input && role === "other" ? "input" : role,
      enabled:element.enabled !== false,
      hittable,
      clickable:!input && actionable && hittable,
      secure:element.secure === true,
      ...(element.frame ? { frame:element.frame } : {}),
    });
    if (normalized.length >= 100) break;
  }
  return normalized;
}

function publicInteractiveResult(result, context = {}) {
  return {
    active: context.active !== false,
    platform: context.platform || "",
    targetId: context.targetId || "",
    targetName: context.targetName || "",
    screenTitle: result?.screenTitle || null,
    status: result?.status || (result?.error ? "error" : "ok"),
    detail: result?.detail || result?.error || null,
    recordedSteps: Number(result?.recordedSteps || 0),
    url: result?.url || context.url || "",
    elements:normalizeInteractiveElements(result?.elements),
  };
}

function disconnectedProject(repository = null) {
  return {
    kind: "tapp-product-project", schemaVersion: 1, connected: false, repository,
    application: { name: "Connect a product", platforms: [], targetIds: [] },
    targets: [], actors: [], capabilities: [], requirements: [], model: null, map: null, plan: null,
    ci: null, baselines: [], flows: [], evidence: [],
    state: { inspected: false, explored: false, reviewComplete: false, generated: false, validated: false, promoted: false, ciPrepared: false, baselineReady: false, blockingRequirements: 0 },
  };
}

function projectSnapshot(registry) {
  const repository = registry.current();
  const root = registry.currentRoot();
  if (!root) return disconnectedProject();
  return { ...readProductProject({ projectDir: root }), connected: true, repository };
}

function selectedTarget(root, body) {
  const project = readProductProject({ projectDir: root });
  if (!project.model) throw new Error("Inspect the repository before selecting a target");
  return selectApplicationTarget(project.model, { platform: String(body.platform || "").toLowerCase(), target: String(body.target || "") });
}

function runtimeRequest(body = {}) {
  return {
    maxActions: Number(body.maxActions || body.actions) || 40,
    timeout: Number(body.timeout) || 600,
    maxContracts: Number(body.maxContracts) || 15,
    testEmail: typeof body.testEmail === "string" ? body.testEmail : undefined,
    testPassword: typeof body.testPassword === "string" ? body.testPassword : undefined,
    serial: typeof body.serial === "string" ? body.serial.trim() : "",
  };
}

function runnerSummary({ hosted = false } = {}) {
  if (hosted) return [
    { id:"managed-ios", platform:"ios", label:"Managed macOS runner", status:"unavailable", remediation:"The hosted customer adapter is not yet connected to a lease-backed macOS runner." },
    { id:"managed-android", platform:"android", label:"Managed Android runner", status:"unavailable", remediation:"The hosted customer adapter is not yet connected to a lease-backed Android runner." },
    { id:"hosted-web", platform:"web", label:"Hosted Chromium", status:"needs-check", remediation:"Tapp verifies the isolated Chromium runtime when the selected web target starts." },
  ];
  // One probe for the whole product, so the runner list and the platform surface can never
  // disagree about whether this machine has Xcode or adb (mcp-server/src/platforms.js).
  const { ios, android } = hostToolchain();
  return [
    { id: "local-ios", platform: "ios", label: "Local Xcode simulator", status: ios ? "available" : "unavailable", remediation: ios ? "" : "Use a macOS runner with Xcode for iOS." },
    { id: "local-android", platform: "android", label: "Local Android runtime", status: android ? "available" : "needs-check", remediation: android ? "Start or connect an emulator/device." : "Install Android SDK platform-tools or connect a managed Android runner." },
    { id: "local-web", platform: "web", label: "Local Chromium", status: "needs-check", remediation: "Tapp verifies Playwright and Chromium when the target starts." },
  ];
}

function fallbackBusinessQuery(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/^(?:please\s+)?(?:can you\s+)?(?:check|test|try(?:\s+to)?|explore|audit|visit|open|review|look\s+at|see\s+if(?:\s+(?:someone|a\s+user|i)\s+can)?|pretend(?:\s+you(?:'re|\s+are))?|act\s+as)\s+/i, "");
  const prep = s.match(/\b(?:on|at|from|for)\s+([A-Z0-9][A-Za-z0-9'&.\- ]{1,40}?)(?:\s+(?:on\s+(?:iphone|mobile|phone|desktop)|as\s+a\b|to\s+|and\s+|for\s+)|[.,;!?]|$)/);
  if (prep?.[1]) return prep[1].trim();
  s = s.replace(/\s+(?:on\s+(?:iphone|ios|mobile|phone|android|desktop)|as\s+a\s+[^,.;!?]+|checkout|pricing|booking\s+flow|sign\s*up).*$/i, "").trim();
  return s.slice(0, 80) || String(raw || "").trim();
}

async function interpretNaturalPrompt(raw, { apiKey = "", onUsage = null } = {}) {
  const input = String(raw || "").trim();
  if (!input || !apiKey) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 220,
        system:
          "You parse a user's plain-English request into JSON for a website testing tool. " +
          "Return ONLY valid JSON with keys: " +
          '{"businessQuery":string|null,"url":string|null,"customerName":string,"goal":string,"device":"desktop"|"iPhone 13"}. ' +
          "Rules: " +
          "1) Extract the clean business/brand name into businessQuery (e.g. \"Cardullo's\", \"Allbirds\"). " +
          "2) Set url ONLY if the user explicitly typed a URL/domain OR it is a globally unmistakable official domain (https://...); otherwise set url to null so we can search and let the user pick. " +
          "3) customerName must be a plain, friendly 2-5 word human label (e.g. \"First-time buyer\", \"Shopper looking for caviar\"). " +
          "4) goal must be a crisp 1-sentence description of what that customer is trying to do and check. " +
          "5) device is \"iPhone 13\" if phone/mobile/iPhone/iOS/Android is mentioned, else \"desktop\".",
        messages: [{ role: "user", content: input }],
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (onUsage && data?.usage) onUsage(data.usage);
    const text = (data?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]);
    const url = typeof parsed.url === "string" && /^https:\/\/[^\s]+$/i.test(parsed.url.trim()) ? parsed.url.trim() : null;
    const businessQuery = typeof parsed.businessQuery === "string" && parsed.businessQuery.trim() ? parsed.businessQuery.trim().slice(0, 80) : null;
    const customerName = typeof parsed.customerName === "string" && parsed.customerName.trim() ? parsed.customerName.trim().slice(0, 60) : "Custom Visitor";
    const goal = typeof parsed.goal === "string" && parsed.goal.trim() ? parsed.goal.trim().slice(0, 260) : input;
    const device = /iphone|mobile|phone|android/i.test(String(parsed.device || "")) ? "iPhone 13" : "desktop";
    return { businessQuery, url, customerName, goal, device };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function hostedRepository(repository) {
  if (!repository) return null;
  const { root: _root, ...safe } = repository;
  return safe;
}

// Website paths like /services.html look like files to hostedPayload. Resolve only
// page identifiers corroborated by the audit's own visited URLs; keep file redaction intact.
export function withAuditPageUrls(audit) {
  const urls = new Map();
  for (const page of audit.pages || []) {
    try {
      const url = new URL(page.url);
      if (url.protocol === "http:" || url.protocol === "https:") urls.set(url.pathname + url.search, url.href);
    } catch { /* Older or incomplete captures may have no page URL. */ }
  }
  const label = value => urls.get(value) || value;
  const located = item => ({ ...item, ...(item.pages ? { pages: item.pages.map(label) } : {}), ...(item.screen ? { screen: label(item.screen) } : {}) });
  return { ...audit, issues: (audit.issues || []).map(located), observations: (audit.observations || []).map(located), forAssistants: (audit.forAssistants || []).map(located),
    pages: (audit.pages || []).map(page => ({ ...page, findings: (page.findings || []).map(located), observations: (page.observations || []).map(located), forAssistants: (page.forAssistants || []).map(located) })),
  };
}

function hostedPayload(value) {
  if (Array.isArray(value)) return value.map(hostedPayload);
  if (!value || typeof value !== "object") {
    if (typeof value === "string" && path.isAbsolute(value) && !/^\/(?:assets|evidence)\//.test(value)) return `tapp-workspace:${path.basename(value)}`;
    return value ?? null;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "repository" ? hostedRepository(item) : hostedPayload(item)]));
}

function requireMutationAuth(request, origin, csrfToken) {
  const allowed = Array.isArray(origin) ? origin : [origin];
  if (!allowed.includes(request.headers.origin) || !sameSecret(request.headers["x-tapp-csrf"], csrfToken)) {
    const error = new Error("Same-origin CSRF validation failed");
    error.statusCode = 403;
    throw error;
  }
}

function readFormBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    request.on("data", (chunk) => {
      received += chunk.length;
      if (received > 64 * 1024) { request.destroy(); reject(Object.assign(new Error("Request body too large"), { statusCode: 413 })); return; }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
    request.on("error", reject);
  });
}

const escapeHtml = (value) => String(value)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// A path the sign-in flow may return to. Only a local path is ever accepted: anything with a
// scheme or authority (including the "//evil.com" protocol-relative form) would make /login an
// open redirect, so it is rejected rather than sanitized.
function safeReturnPath(raw) {
  const value = String(raw || "");
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "";
  if (value.startsWith("/login")) return "";
  // "/" is where sign-in lands anyway; carrying it adds a querystring that says nothing.
  if (value === "/") return "";
  return value.slice(0, 2048);
}

function serveLoginPage(response, { failed = false, next = "" } = {}) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>tapp — sign in</title><style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c1210;color:#e8efe9;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
  main{width:min(360px,90vw)}
  h1{font-size:44px;margin:0 0 4px;letter-spacing:-.03em}h1 span{color:#4f6cf7}
  p.tag{margin:0 0 28px;color:#93a89b;font-family:ui-monospace,monospace;font-size:14px}
  form{display:grid;gap:12px}
  label{display:grid;gap:6px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#93a89b}
  input{padding:11px 12px;border-radius:8px;border:1px solid #2c3a31;background:#131b17;color:#e8efe9;font-size:15px}
  input:focus{outline:2px solid #4f6cf7;border-color:transparent}
  button{margin-top:6px;padding:12px;border:0;border-radius:8px;background:#1f5c3d;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
  .err{background:#3a1a1c;border:1px solid #6e2a2e;color:#f0b9bd;padding:10px 12px;border-radius:8px;font-size:14px}
  small{color:#657a6c}
</style></head><body><main>
  <h1>tapp<span>.</span></h1><p class="tag">ship with proof.</p>
  ${failed ? '<p class="err" role="alert">That username or password did not match.</p>' : ""}
  <form method="post" action="/api/auth">
    ${next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : ""}
    <label>Username<input name="username" autocomplete="username" placeholder="username" required></label>
    <label>Password<input name="password" type="password" autocomplete="current-password" placeholder="password" required></label>
    <button type="submit">Launch Tapp →</button>
  </form>
  <p><small>Demo access: demo / demo. Uploaded repositories run in a restricted pilot workspace.</small></p>
</main></body></html>`;
  response.writeHead(failed ? 401 : 200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(html);
}

const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "mailinator.com", "guerrillamail.com", "guerrillamail.org", "guerrillamail.net", "sharklasers.com",
  "10minutemail.com", "10minutemail.net", "tempmail.com", "temp-mail.org", "temp-mail.io",
  "yopmail.com", "yopmail.fr", "trashmail.com", "trashmail.net", "getnada.com", "dispostable.com",
  "mohmal.com", "maildrop.cc", "burnermail.io", "throwawaymail.com", "fakeinbox.com",
  "mintemail.com", "mailnesia.com", "mytemp.email", "emailondeck.com", "tempinbox.com",
  "spamgourmet.com", "getairmail.com", "moakt.com", "dropmail.me", "inboxbear.com",
]);

function isDisposableEmail(email) {
  const domain = String(email || "").trim().toLowerCase().split("@")[1] || "";
  if (!domain) return false;
  if (DISPOSABLE_EMAIL_DOMAINS.has(domain)) return true;
  for (const blocked of DISPOSABLE_EMAIL_DOMAINS) {
    if (domain.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

function hashedClientKey(request) {
  const raw = String(request.headers["cf-connecting-ip"] || request.socket?.remoteAddress || "unknown").split(",")[0].trim();
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function createRateLimiter({ maxPerKey, maxGlobal = Infinity, windowMs }) {
  const perKey = new Map();
  let globalHits = [];
  const prune = (list, now) => list.filter((ts) => now - ts < windowMs);
  return {
    check(key) {
      const now = Date.now();
      globalHits = prune(globalHits, now);
      if (globalHits.length >= maxGlobal) return false;
      const hits = prune(perKey.get(key) || [], now);
      if (hits.length) perKey.set(key, hits); else perKey.delete(key);
      return hits.length < maxPerKey;
    },
    record(key) {
      const now = Date.now();
      globalHits = prune(globalHits, now);
      globalHits.push(now);
      const hits = prune(perKey.get(key) || [], now);
      hits.push(now);
      perKey.set(key, hits);
    },
  };
}

async function verifyTurnstileToken({ secret, token, remoteip = "" }) {
  if (!secret) return true;
  if (!token || typeof token !== "string") return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const form = new URLSearchParams({ secret, response: token.trim(), ...(remoteip ? { remoteip } : {}) });
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.success === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function startBrowserProduct({ projectDir, port = 0, launch = false, workspaceRoot, githubProvider, publicOrigin = "", trustedProxyToken = "", directLogin = null, publicEgressOnly = null, publicAccess = false, accessVerifier = undefined, oauthExchange = null, doctor = null, apiKeyVerifier = null, connectOrigin = "", surfaceFetch = null, chatgptEndpoints = null, chatgptFetch = null, turnstileVerifier = null } = {}) {
  const hosted = !!trustedProxyToken || !!directLogin || !!publicAccess;
  // publicOrigin accepts a comma-separated allowlist; the first entry is canonical.
  const publicOrigins = String(publicOrigin || "").split(",").map((value) => value.trim().replace(/\/$/, "")).filter(Boolean);
  if (hosted && !publicOrigins.length) throw new Error("Hosted browser mode requires an explicit publicOrigin");
  const loginFailures = { count: 0, windowStartedAt: 0 };
  // A hosted Studio audits whatever URL a visitor types, from a machine that can also see its
  // own loopback services and private network. Route the browser through the egress proxy, which
  // resolves and pins every connection — redirects and subresources included — and refuses
  // anything that is not a public address. TAPP_ENFORCE_PUBLIC_EGRESS makes a missing proxy fail
  // the run rather than silently reaching the private network. On by default whenever hosted:
  // forgetting to opt in is exactly the mistake that matters here.
  const enforcePublicEgress = publicEgressOnly === null ? hosted : !!publicEgressOnly;
  // The engine reads the proxy off process.env, so enabling it mutates process-wide state. Keep
  // what was there and put it back on close: a local Studio started later in the same process
  // would otherwise inherit a proxy that no longer exists and fail every run.
  let egressProxy = null;
  const previousEgressEnv = {
    server: process.env.TAPP_BROWSER_PROXY_SERVER,
    enforce: process.env.TAPP_ENFORCE_PUBLIC_EGRESS,
  };
  const restoreEgressEnv = () => {
    for (const [key, value] of [["TAPP_BROWSER_PROXY_SERVER", previousEgressEnv.server], ["TAPP_ENFORCE_PUBLIC_EGRESS", previousEgressEnv.enforce]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  };
  // TM-1553: a hosted Studio caps the Chromiums open at once across every job, because one
  // customer visit can open a browser per customer. Six fits the server runtapp.com runs on (about
  // 8 GB free); TAPP_MAX_BROWSERS overrides it. A local Studio stays unlimited.
  const previousBrowserLimit = process.env.TAPP_MAX_BROWSERS;
  if (hosted && !process.env.TAPP_MAX_BROWSERS) process.env.TAPP_MAX_BROWSERS = "6";
  if (enforcePublicEgress) {
    const { startPublicBrowserProxy } = await import("./public-network.js");
    egressProxy = await startPublicBrowserProxy();
    process.env.TAPP_BROWSER_PROXY_SERVER = egressProxy.url;
    process.env.TAPP_ENFORCE_PUBLIC_EGRESS = "1";
  }
  const registry = new BrowserWorkspaceRegistry({ initialProjectDir: projectDir, workspaceRoot, githubProvider });
  // Accounts exist only on a public Studio: a local one has exactly one person, the operator.
  const accounts = publicAccess ? new AccountStore() : null;
  const mailer = publicAccess ? createMailer() : null;
  // With Cloudflare Access in front of /auth/cloudflare, identity comes from Cloudflare's signed
  // assertion and tapp sends no email at all. Configured by TAPP_ACCESS_TEAM_DOMAIN + TAPP_ACCESS_AUD;
  // tests inject a verifier. The email link stays available as the provider-free path.
  const access = accessVerifier !== undefined ? accessVerifier : (publicAccess && accessConfig() ? createAccessVerifier(accessConfig()) : null);
  // What this deployment can actually offer, in the order the sign-in card shows them. A button
  // with no client id behind it is never rendered.
  const oauth = publicAccess ? oauthProviders() : [];
  const turnstileSiteKey = publicAccess ? String(process.env.TAPP_TURNSTILE_SITE_KEY || "").trim() : "";
  const turnstileSecretKey = publicAccess ? String(process.env.TAPP_TURNSTILE_SECRET_KEY || "").trim() : "";
  const turnstileActive = Boolean(turnstileSiteKey && (turnstileSecretKey || turnstileVerifier));
  const registerLimiter = createRateLimiter({ maxPerKey: 3, maxGlobal: 20, windowMs: 60 * 60 * 1000 });
  const passwordFailureLimiter = createRateLimiter({ maxPerKey: 10, maxGlobal: 200, windowMs: 15 * 60 * 1000 });
  // Track non-admin Free-tier AI explorations per UTC day so free accounts can never spike API spend.
  const dailyFreeAi = { day: "", count: 0 };
  const dailyFreeAiCap = Math.max(0, Number(process.env.TAPP_DAILY_FREE_AI_CAP ?? 20));
  const checkAiQuota = (acct) => {
    if (!hosted) return { allowed: true, maxParallel: 10, tier: "local" };
    if (!acct) return { allowed: false, status: 401, error: "Create a free account to run your first customer test (saved checks re-run free forever)." };
    if (isAdmin(acct)) return { allowed: true, maxParallel: 10, tier: "owner" };
    const ent = accounts.entitlement(acct);
    if (!ent.allowed) return { allowed: false, status: 402, error: trialEndedMessage(ent), plan: ent };
    if (ent.explorationsUsed >= ent.explorationsLimit) {
      return {
        allowed: false,
        status: 402,
        error: ent.tier === "free"
          ? "You have used your 1 free customer test. You can still re-run your saved checks as many times as you want for free — upgrade to Pro ($29/mo) for 30 customer tests/month or Premium ($99/mo) for parallel customers."
          : `You have used all ${ent.explorationsLimit} customer tests on ${ent.tier}. Upgrade to Premium ($99/mo) for higher limits and parallel customers.`,
        plan: ent,
      };
    }
    if (ent.tier === "free") {
      const today = new Date().toISOString().slice(0, 10);
      if (dailyFreeAi.day !== today) { dailyFreeAi.day = today; dailyFreeAi.count = 0; }
      if (dailyFreeAi.count >= dailyFreeAiCap) {
        return { allowed: false, status: 429, error: "Daily free exploration capacity is full right now. Please try again tomorrow, or upgrade to Pro." };
      }
    }
    return { allowed: true, maxParallel: ent.maxParallelCustomers || 1, tier: ent.tier, plan: ent };
  };
  // there is no second login, no separate site, and no password anywhere.
  const adminEmails = new Set(String(process.env.TAPP_ADMIN_EMAILS || "").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean));
  const isAdmin = (account) => !!account && adminEmails.has(String(account.email || "").toLowerCase());
  const signInProvider = oauth.length ? "oauth" : access ? "cloudflare" : "email";
  // Cloudflare Access was the stopgap before "Continue with Google" existed. Where a provider is
  // configured it stops being offered — two doors into the same account only invites the question
  // "which one did I use?" — though the route stays alive as a way back in if a provider breaks.
  const signInOptions = [
    ...oauth.map((provider) => ({ kind: provider.name, label: `Continue with ${provider.label}` })),
    ...(access && !oauth.length ? [{ kind: "cloudflare", label: "Continue with a one-time code" }] : []),
    { kind: "email", label: "Email me a link" },
  ];
  const openAccountSession = (response, signedIn, location = "/?signin=done") => {
    logUsage("signin.done", { account: signedIn.account.id.slice(0, 8), provider: signInProvider });
    response.writeHead(303, { location, "set-cookie": `${ACCOUNT_COOKIE}=${encodeURIComponent(signedIn.session)}; HttpOnly; SameSite=Lax;${secureCookies ? " Secure;" : ""} Path=/; Max-Age=7776000` });
    response.end();
  };
  const secureCookies = publicOrigins[0]?.startsWith("https:") ?? false;
  const serverStartedAt = new Date().toISOString();
  const sessionToken = crypto.randomBytes(32).toString("base64url");
  const csrfToken = crypto.randomBytes(24).toString("base64url");
  const jobs = new Map();
  // `tapp doctor --json` is the one place that knows what this machine has; it takes a few
  // seconds (xcodebuild, adb), so the setup card reuses an answer for half a minute.
  let doctorCache = { at: 0, report: null };
  const runDoctor = doctor || (async () => {
    const run = spawn(process.execPath, [path.join(packageRoot, "bin", "tapp.js"), "doctor", "--json"], { env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    run.stdout.on("data", (chunk) => { out += chunk; });
    await new Promise((resolve) => { run.on("close", resolve); run.on("error", resolve); setTimeout(() => { try { run.kill(); } catch { /* done */ } resolve(); }, 60_000); });
    try { return JSON.parse(out); } catch { return null; }
  });
  const doctorReport = async () => {
    if (doctorCache.report && Date.now() - doctorCache.at < 30_000) return doctorCache.report;
    const report = await runDoctor();
    doctorCache = { at: Date.now(), report };
    return report;
  };
  let deviceAuth = null; // { child, url, code, startedAt }
  let claudeSignIn = null; // { child, url, startedAt } — Claude Code's own sign-in, held here
  // The person's ChatGPT sign-in for tapp's own calls (ADR-0012 §6); local only, never hosted.
  const chatgpt = hosted ? null : new ChatGPTPlan({ root: agentRoot(), ...(chatgptEndpoints ? { endpoints: chatgptEndpoints } : {}), ...(chatgptFetch ? { fetch: chatgptFetch } : {}) });
  // A key pasted in an earlier run of this Studio serves tapp's own model features again after a
  // restart; a key already in the environment is the operator's and is left alone.
  if (!hosted && !process.env.ANTHROPIC_API_KEY && readApiKey()) process.env.ANTHROPIC_API_KEY = readApiKey();
  // A public Studio serves strangers, and until now it recorded nothing about that — the journal
  // held only startup lines, so "is anyone using this?" had no answer at all. These lines go to
  // stdout, which systemd already captures, so there is no new storage to run:
  //
  //   journalctl -u tapp-demo | grep tapp-usage
  //
  // Deliberately not collected: no IP address (Cloudflare fronts this and we do not need it), no
  // full URL (a query string can carry a token or an email), and only the first eight characters
  // of the visitor id — enough to tell two visitors apart in a day's log, not enough to be a
  // durable handle for one. Off unless the Studio is public; a local Studio logging its owner's
  // own use is noise.
  const usage = { visitors: new Set(), audits: 0, refusals: 0, startedAt: new Date().toISOString() };
  // The same line goes to stdout (systemd keeps it) and to a file the Studio can read back, so
  // the owner's page can answer "what has been happening?" after a restart — the in-memory
  // counters start again at zero every deploy, which made them nearly useless for that question.
  // Same discipline either way: no IP address, no full URL, no credential, and only the first
  // eight characters of a visitor id — enough to tell two people apart in a day, not a handle.
  const usageLogPath = path.join(process.env.TAPP_HOME || path.join(os.homedir(), ".tapp"), "usage.jsonl");
  const USAGE_LOG_MAX_BYTES = 2_000_000;
  const logUsage = (event, fields = {}) => {
    if (!publicAccess) return;
    const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields });
    try { console.log(`tapp-usage ${line}`); } catch { /* logging must never break a run */ }
    try {
      fs.appendFileSync(usageLogPath, `${line}\n`, { mode: 0o600 });
      // Keep the tail rather than growing without limit; this is a record of activity, not an archive.
      if (fs.statSync(usageLogPath).size > USAGE_LOG_MAX_BYTES) {
        const kept = fs.readFileSync(usageLogPath, "utf8").split("\n").filter(Boolean).slice(-4000);
        fs.writeFileSync(usageLogPath, `${kept.join("\n")}\n`, { mode: 0o600 });
      }
    } catch { /* a full disk must not fail a run either */ }
  };
  const readUsageLog = (limit = 4000) => {
    try { return fs.readFileSync(usageLogPath, "utf8").split("\n").filter(Boolean).slice(-limit).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean); }
    catch { return []; }
  };
  // Where a visitor pointed us, without what they may have put in the query string.
  const safeHost = (value) => { try { return new URL(value).host; } catch { return "unparsed"; } };
  // Engine errors quote the URL they failed on, query string and all — which is how a token or
  // an email in someone's link ends up in a log that was supposed to hold neither. Keep the
  // origin and path, drop everything after it.
  const redactUrls = (text) => String(text).replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
    try { const u = new URL(match); return `${u.origin}${u.pathname}${u.search || u.hash ? "?…" : ""}`; }
    catch { return "[url]"; }
  });

  // Individual lines age out of the journal; a rollup means one grep still answers "did anyone
  // use this last week?". unref'd so it never holds the process open, and cleared on close.
  const usageHeartbeat = publicAccess
    ? setInterval(() => logUsage("rollup", {
        sinceStart: usage.startedAt,
        distinctVisitors: usage.visitors.size,
        audits: usage.audits,
        refusals: usage.refusals,
      }), 60 * 60 * 1000)
    : null;
  if (usageHeartbeat?.unref) usageHeartbeat.unref();

  // Work is serialized per lane rather than globally; see job-lanes.js for why.
  const OPERATOR_LANE = "operator";
  const lanes = new JobLanes({ operatorLane: OPERATOR_LANE });
  let liveSession = null;
  let liveManagedRuntime = null;
  let origin = "";

  const startJob = (operation, work, repositoryId = registry.current()?.id || null, { lane = OPERATOR_LANE } = {}) => {
    const job = { id: crypto.randomBytes(10).toString("hex"), operation, repositoryId, lane, status: "running", createdAt: new Date().toISOString(), progress: [] };
    const claimed = lanes.claim(lane, job);
    if (!claimed.ok) throw Object.assign(new Error(claimed.message), { statusCode: claimed.statusCode });
    const progress = (entry) => {
      const normalized = typeof entry === "string" ? { text: entry } : entry || {};
      job.progress.push({ at: new Date().toISOString(), phase: normalized.phase || operation, text: String(normalized.text || "").slice(-1200), ...(normalized.current ? { current: normalized.current, total: normalized.total } : {}), ...(normalized.screen ? { screen: String(normalized.screen).slice(0, 200) } : {}), ...(typeof normalized.shot === "string" && normalized.shot.startsWith("/api/agent/shots/") ? { shot: normalized.shot } : {}), ...(normalized.node && typeof normalized.node === "object" ? { node: normalized.node } : {}), ...(normalized.cursor && typeof normalized.cursor === "object" ? { cursor: normalized.cursor } : {}) });
      if (job.progress.length > 1000) job.progress.splice(0, job.progress.length - 1000);
      // The engine names the screenshot it just wrote; the Studio device panel polls it as the
      // exploration feed. Only engine-supplied paths ever land here, never client input.
      if (normalized.screenshot && path.isAbsolute(normalized.screenshot)) job.latestFrame = normalized.screenshot;
      // A pause-and-ask from the engine (OCQA_AWAIT_INPUT): keep the request on the job so the
      // Studio can render it, and clear it once the engine says it was resolved.
      if (normalized.awaitInput && typeof normalized.awaitInput === "object") job.input = { ...normalized.awaitInput, askedAt: new Date().toISOString() };
      if (normalized.inputResolved) job.input = null;
    };
    jobs.set(job.id, job);
    Promise.resolve().then(() => work(progress)).then((result) => {
      job.status = "completed";
      job.result = result;
    }).catch((error) => {
      job.status = "failed";
      job.error = { message: error.message || String(error), ...(error.details ? { details: error.details } : {}) };
      logUsage("job.failed", { operation, lane: String(lane).slice(0, 8), message: redactUrls(error.message || error).slice(0, 200) });
    }).finally(() => {
      job.completedAt = new Date().toISOString();
      lanes.release(lane, job);
    });
    return job;
  };

  // Daily checks of every account's kept journeys (public Studio only; a local Studio is not
  // always running, and its journeys are the repository's to guard in CI).
  const checkIntervalMs = Math.max(1, Number(process.env.TAPP_JOURNEY_CHECK_HOURS) || 24) * 60 * 60 * 1000;
  const checkLedger = accounts ? fileCheckLedger(path.join(accounts.root, "check-ledger.json")) : new Map();
  const runJourneyChecks = async () => {
    if (!accounts) return;
    const journeysRoot = path.join(accounts.root, "journeys");
    let owners = [];
    try { owners = fs.readdirSync(journeysRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && /^[a-f0-9]{24}$/.test(d.name)).map((d) => d.name); } catch { return; }
    for (const accountId of owners) {
      const store = JourneyStore.forAccount(accountId);
      const ownerKey = `acct:${accountId}`;
      // A daily check is a cloud run: a lapsed trial's journeys keep their last result and are
      // not re-run until the account is on a plan again (ADR-0011 §3).
      const record = accounts.getAccount(accountId);
      if (record && !isAdmin(record) && !accounts.entitlement(record).allowed) continue;
      for (const journey of dueJourneys(store.list(), { intervalMs: checkIntervalMs })) {
        if (!claimCheck(checkLedger, `${ownerKey}|journey|${journey.slug}`, { intervalMs: checkIntervalMs * (journey.allowSend ? 7 : 1) })) continue;
        const flowPath = store.flowPath(journey.slug);
        let flow;
        try { const { loadFlowFile } = await import("./flow-runtime.js"); flow = loadFlowFile(flowPath); } catch { continue; }
        let job;
        try {
          job = startJob("check-journey", (progress) => replayJourney({ store, slug: journey.slug, flow, actorRoot: accounts.actorRoot(accountId), ownerKey, progress, alerts: AlertStore.forAccount(accounts.root, accountId), origin: publicOrigins[0] || "", patient: true,
            email: mailer?.transport === "resend" && record?.email ? (message) => mailer.send({ to: record.email, ...message }) : null }), null, { lane: ownerKey });
        } catch { checkLedger.delete(`${ownerKey}|journey|${journey.slug}`); continue; /* the owner is busy; next tick */ }
        job.ownerKey = ownerKey;
        // One at a time per owner: wait for this check before starting the next.
        await new Promise((resolve) => { const tick = () => (job.status === "running" ? setTimeout(tick, 1000) : resolve()); tick(); });
        logUsage("journey.checked", { owner: ownerKey.slice(0, 13), passed: job.result?.passed ?? null });
      }
    }
  };
  // Daily looks at every account's kept brands (public Studio only, like the journeys): the
  // website and its surfaces mapped again, compared with the last map, the changes announced.
  const runBrandChecks = async () => {
    if (!accounts) return;
    const brandsRoot = path.join(homeRoot(), "brands");
    let owners = [];
    try { owners = fs.readdirSync(brandsRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && /^acct_[a-f0-9]{24}$/.test(d.name)).map((d) => d.name.slice(5)); } catch { return; }
    for (const accountId of owners) {
      const ownerKey = `acct:${accountId}`;
      const store = BrandStore.forOwner(homeRoot(), ownerKey);
      const record = accounts.getAccount(accountId);
      if (record && !isAdmin(record) && !accounts.entitlement(record).allowed) continue;
      for (const row of dueBrands(store.list(), { intervalMs: checkIntervalMs })) {
        if (!claimCheck(checkLedger, `${ownerKey}|brand|${row.host || row.slug}`, { intervalMs: checkIntervalMs })) continue;
        let job;
        try {
          job = startJob("brand-check", async (progress) => {
            const fetchPage = enforcePublicEgress ? publicGet : fetchPublicPage;
            const home = await fetchPage(row.url);
            if (home.status < 200 || home.status >= 400) throw new Error(`${row.host} answered ${home.status}`);
            const brand = await mapBrand({ baseUrl: home.url || row.url, html: home.text, fetchPage, youtubeKey: String(process.env.TAPP_YOUTUBE_API_KEY || "").trim(), onProgress: (text) => progress({ phase: "brand", text }) });
            const counts = { ok: 0, warning: 0, "not-checked": 0, unreachable: 0 };
            for (const surface of [brand.website, ...brand.surfaces]) counts[surface.check.status] = (counts[surface.check.status] || 0) + 1;
            const kept = store.keep(row.slug, { ...brand, url: row.url, counts });
            const alertsSent = await announceBrandChanges({ alerts: AlertStore.forAccount(accounts.root, accountId), brandName: brand.name, changes: kept.changes, origin: publicOrigins[0] || "" });
            return { kind: "brand", slug: row.slug, counts, changes: kept.changes, alertsSent };
          }, null, { lane: ownerKey });
        } catch { checkLedger.delete(`${ownerKey}|brand|${row.host || row.slug}`); continue; /* the owner is busy; next tick */ }
        job.ownerKey = ownerKey;
        await new Promise((resolve) => { const tick = () => (job.status === "running" ? setTimeout(tick, 1000) : resolve()); tick(); });
        logUsage("brand.checked", { owner: ownerKey.slice(0, 13), host: row.host, changes: job.result?.changes?.length ?? null, failed: job.status === "failed" });
      }
    }
  };
  const checkTimer = publicAccess ? setInterval(() => { runJourneyChecks().catch(() => {}); runBrandChecks().catch(() => {}); }, 60 * 60 * 1000) : null;
  if (checkTimer?.unref) checkTimer.unref();
  const firstCheck = publicAccess ? setTimeout(() => { runJourneyChecks().catch(() => {}); runBrandChecks().catch(() => {}); }, 10 * 60 * 1000) : null;
  if (firstCheck?.unref) firstCheck.unref();

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url || "/", origin || "http://127.0.0.1");
    const baseHeaders = {
      // The application uses bounded runtime style properties for map layout and
      // operation progress. Keep scripts locked to first-party files while
      // allowing those styles to render in both local and relayed deployments.
      // A hosted page drives the runtime on the viewer's own machine (ADR-0011 §4): its fetches
      // and the evidence images it shows come from that machine's loopback address, and nothing
      // else. A local Studio talks only to itself.
      "content-security-policy": `default-src 'self'; img-src 'self' data: blob:${hosted ? " http://127.0.0.1:* http://localhost:*" : ""}; media-src 'self' blob:${hosted ? " http://127.0.0.1:* http://localhost:*" : ""}; style-src 'self' 'unsafe-inline'; script-src 'self'${turnstileActive ? " https://challenges.cloudflare.com" : ""};${turnstileActive ? " frame-src https://challenges.cloudflare.com;" : ""} connect-src 'self'${hosted ? " http://127.0.0.1:* http://localhost:*" : ""}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
      "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY",
    };
    for (const [key, value] of Object.entries(baseHeaders)) response.setHeader(key, value);

    try {
      // Driven from a hosted Studio (ADR-0011 §4, join B): exactly one foreign origin may call
      // this runtime from a browser, with the launch secret as a bearer token instead of the
      // cookie, and the browser's own local-network check is answered. Every other origin gets
      // no CORS headers and so no answer the browser will show it.
      const foreignOrigin = String(request.headers.origin || "");
      const connectedCaller = !!connectOrigin && foreignOrigin === connectOrigin;
      if (connectedCaller) {
        response.setHeader("access-control-allow-origin", connectOrigin);
        response.setHeader("vary", "Origin");
      }
      if (request.method === "OPTIONS") {
        if (connectedCaller) {
          // Chrome asked this as "private network" until 2025 and asks it as "local network"
          // since; both answers are given, so either generation lets the page through.
          response.writeHead(204, { "access-control-allow-methods": "GET,POST,DELETE,OPTIONS", "access-control-allow-headers": "authorization,content-type,x-tapp-csrf", "access-control-allow-private-network": "true", "access-control-allow-local-network": "true", "access-control-max-age": "600" });
        } else response.writeHead(204);
        response.end();
        return;
      }
      if (request.method === "GET" && url.pathname === "/" && url.searchParams.has("token")) {
        if (!sameSecret(url.searchParams.get("token"), sessionToken)) { response.writeHead(403); response.end("Invalid local session token"); return; }
        response.writeHead(303, { location: "/", "set-cookie": `${SESSION_COOKIE}=${encodeURIComponent(sessionToken)}; HttpOnly; SameSite=Strict; Path=/` });
        response.end();
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/version") {
        json(response, 200, { product: "tapp-browser", release: process.env.TAPP_RELEASE || "dev", startedAt: serverStartedAt });
        return;
      }
      const proxyAuthenticated = !!trustedProxyToken && sameSecret(request.headers["x-tapp-proxy-token"], trustedProxyToken);
      // The operator from a hosted page: the launch secret as a bearer (fetches), or on the query
      // for the images a page cannot send headers with. Both only when something is connected.
      const operatorBearer = connectOrigin ? (/^Bearer\s+(\S+)$/i.exec(String(request.headers.authorization || ""))?.[1] || "") : "";
      const operatorQuery = connectOrigin && request.method === "GET" ? String(url.searchParams.get("token") || "") : "";
      const authenticated = proxyAuthenticated || sameSecret(cookies(request)[SESSION_COOKIE], sessionToken)
        || (!!operatorBearer && sameSecret(operatorBearer, sessionToken)) || (!!operatorQuery && sameSecret(operatorQuery, sessionToken));

      // A public Studio lets anyone in without an account, but an anonymous visitor gets a far
      // smaller surface than the operator: audit a public website, and read back only the
      // evidence from their own audits. Repositories, live sessions, the gate and this
      // machine's project all stay behind authentication.
      let visitorId = null;
      let anonymous = false;
      // A signed-in account sits between the two: more than a visitor, less than the operator.
      // It arrives either as a browser session cookie or as a personal access token on the
      // Authorization header — the owner's coding agent acting as them.
      let account = null;
      let viaToken = false;
      if (publicAccess && !authenticated) {
        account = accounts.sessionAccount(cookies(request)[ACCOUNT_COOKIE] || "");
        if (!account) {
          const bearer = /^Bearer\s+(\S+)$/i.exec(String(request.headers.authorization || ""))?.[1] || "";
          if (bearer) { account = accounts.tokenAccount(bearer); viaToken = !!account; }
        }
      }
      // CSRF defends against a browser being made to act with its ambient cookie. A bearer token
      // is never sent ambiently, so the check does not apply to it — and must not, or no agent
      // could ever post anything.
      const guardMutation = (req) => { if (viaToken) return; requireMutationAuth(req, hosted ? publicOrigins : [origin, ...(connectOrigin ? [connectOrigin] : [])], csrfToken); };
      if (account && !accountAllows(request.method, url.pathname)) {
        json(response, 401, { error: "That part of the Studio runs on your own machine: npx -y @aarwitz/tapp@latest app" });
        return;
      }
      // The cloud beyond the visitor audit is for an account on a plan or in its free trial
      // (ADR-0011 §3). The deployment's owner is never gated on their own machine.
      if (account && !isAdmin(account) && cloudRunRoute(request.method, url.pathname)) {
        const plan = accounts.entitlement(account);
        if (!plan.allowed) {
          logUsage("refused", { account: account.id.slice(0, 8), reason: "trial-ended", method: request.method, path: url.pathname, status: 402 });
          json(response, 402, { error: trialEndedMessage(plan), plan });
          return;
        }
      }
      if (publicAccess && !authenticated && !account) {
        anonymous = true;
        visitorId = String(cookies(request)[VISITOR_COOKIE] || "");
        const returning = /^[a-f0-9]{32}$/.test(visitorId);
        if (!returning) {
          visitorId = crypto.randomBytes(16).toString("hex");
          response.setHeader("set-cookie", `${VISITOR_COOKIE}=${visitorId}; HttpOnly; SameSite=Lax; Secure; Path=/; Max-Age=2592000`);
        }
        const permitted = anonymousAllows(request.method, url.pathname);
        // Count someone as a visitor only when they ask for something the Studio actually
        // offers. A public host is scanned constantly — in one afternoon this recorded 404
        // "new visitors", 383 of which were bots probing for .env files, which is a reading
        // that answers "is anyone using this?" with noise.
        if (!returning && permitted) {
          if (usage.visitors.size < 50_000) usage.visitors.add(visitorId.slice(0, 8));
          logUsage("visitor.new", { visitor: visitorId.slice(0, 8), distinctVisitors: usage.visitors.size });
        }
        if (!permitted) {
          usage.refusals += 1;
          // Scanners are the overwhelming majority of refusals and say nothing about the
          // product; count them, and keep one line per path rather than one per request.
          const scanning = /\.(env|git|aws|ssh)|wp-|phpunit|vendor\/|\.ya?ml$|\.ini$|credentials/i.test(url.pathname);
          if (!scanning) logUsage("refused", { visitor: visitorId.slice(0, 8), reason: "not-public", method: request.method, path: url.pathname, status: 401 });
          else if (usage.refusals % 100 === 0) logUsage("scanned", { refusalsSoFar: usage.refusals, note: "automated probes for secrets; all refused" });
          json(response, 401, { error: "Sign in to use this. A public visitor can audit a website read-only; repositories, live sessions and the release gate need an account." });
          return;
        }
        const limited = auditRateLimit(visitorId, request.method, url.pathname);
        if (limited) { usage.refusals += 1; logUsage("refused", { visitor: visitorId.slice(0, 8), reason: "rate-limit", retryAfterSec: limited, status: 429 }); response.writeHead(429, { "content-type": "application/json; charset=utf-8", "retry-after": String(limited) }); response.end(JSON.stringify({ error: `Too many audits from here. Try again in ${Math.ceil(limited / 60)} minute(s).` })); return; }
      }
      // The operator sees every capture; a visitor sees only captures stamped with their id, an
      // account only the ones stamped with its id. `ownerKey` is also the job lane: one person's
      // runs queue behind each other, never behind a stranger's.
      const ownerKey = anonymous ? visitorId : account ? `acct:${account.id}` : null;
      const evidenceOwner = ownerKey;
      if (account) {
        const limited = auditRateLimit(ownerKey, request.method, url.pathname);
        if (limited) { response.writeHead(429, { "content-type": "application/json; charset=utf-8", "retry-after": String(limited) }); response.end(JSON.stringify({ error: `Too many runs from this account. Try again in ${Math.ceil(limited / 60)} minute(s).` })); return; }
      }
      // A job belongs to whoever started it; the operator sees them all.
      const jobVisible = (job) => !!job && (ownerKey === null || job.ownerKey === ownerKey);
      if (!authenticated && directLogin) {
        if (request.method === "GET" && url.pathname === "/login") { serveLoginPage(response, { failed: url.searchParams.has("failed"), next: safeReturnPath(url.searchParams.get("next")) }); return; }
        if (request.method === "POST" && url.pathname === "/api/auth") {
          const now = Date.now();
          if (now - loginFailures.windowStartedAt > 10 * 60_000) { loginFailures.windowStartedAt = now; loginFailures.count = 0; }
          if (loginFailures.count >= 50) { response.writeHead(429, { "retry-after": "600", "content-type": "text/plain; charset=utf-8" }); response.end("Too many sign-in attempts; try again later."); return; }
          // Browsers serialize Origin as the literal string "null" (not absent) for
          // navigation-type requests — i.e. a real <form> POST, not fetch/XHR — when the
          // response carries Referrer-Policy: no-referrer (see baseHeaders above and the
          // Fetch spec's "append a request Origin header" algorithm). That is expected,
          // spec-compliant behavior for every browser hitting this login form, not a
          // cross-origin request, so trust the browser-guaranteed Sec-Fetch-Site header
          // (unaffected by Referrer-Policy) to distinguish it from a genuine foreign origin.
          const originHeader = request.headers.origin;
          const sameOriginNavigation = originHeader === "null" && new Set(["same-origin", "none"]).has(request.headers["sec-fetch-site"]);
          if (originHeader && originHeader !== "null" && !publicOrigins.includes(originHeader)) { response.writeHead(403); response.end("Cross-origin sign-in rejected"); return; }
          if (originHeader === "null" && !sameOriginNavigation) { response.writeHead(403); response.end("Cross-origin sign-in rejected"); return; }
          const form = await readFormBody(request);
          const valid = sameSecret(form.get("username"), directLogin.username) && sameSecret(form.get("password"), directLogin.password);
          if (!valid) {
            loginFailures.count += 1;
            await new Promise((resolve) => setTimeout(resolve, 400));
            const retry = safeReturnPath(form.get("next"));
            response.writeHead(303, { location: retry ? `/login?failed=1&next=${encodeURIComponent(retry)}` : "/login?failed=1" });
            response.end();
            return;
          }
          response.writeHead(303, { location: safeReturnPath(form.get("next")) || "/", "set-cookie": `${SESSION_COOKIE}=${encodeURIComponent(sessionToken)}; HttpOnly; SameSite=Strict; Secure; Path=/` });
          response.end();
          return;
        }
        if (request.method === "GET" && !url.pathname.startsWith("/api/")) {
          // Carry the destination through sign-in; landing on an empty Studio loses whatever
          // the visitor asked for (the landing page sends ?target=... here).
          const want = safeReturnPath(`${url.pathname}${url.search}`);
          response.writeHead(302, { location: want ? `/login?next=${encodeURIComponent(want)}` : "/login" });
          response.end();
          return;
        }
      }
      if (!authenticated && !anonymous && !account) { response.writeHead(401, { "content-type": "text/plain; charset=utf-8" }); response.end(directLogin ? "Sign in at /login to continue." : "Open Tapp from the authenticated launch URL printed by the CLI."); return; }

      // /admin is the owner's bookmark (admin.runtapp.com redirects here). It serves the same
      // page; the Studio opens the Admin view, and the view only exists for an owner.
      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/admin")) {
        // Without a sign-in page there is nowhere to bounce an anonymous visitor to, and a
        // loginUrl would send them in a loop on their first privileged 401.
        serveBrowserIndex(response, hosted
          ? (proxyAuthenticated ? { apiBase:"/api/tapp", loginUrl:"/solutions/tapp" } : { apiBase:"", loginUrl: directLogin ? "/login" : "" })
          : {});
        return;
      }
      if (["GET", "HEAD"].includes(request.method) && url.pathname === "/robots.txt") {
        const robots = "User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /auth/\nDisallow: /evidence/\n";
        response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" });
        if (request.method === "HEAD") response.end(); else response.end(robots);
        return;
      }
      if (["GET", "HEAD"].includes(request.method) && url.pathname === "/favicon.ico") {
        const iconFile = path.join(assetRoot, "tapp-mark.svg");
        if (fs.existsSync(iconFile)) {
          response.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=86400" });
          if (request.method === "HEAD") response.end(); else response.end(fs.readFileSync(iconFile));
        } else {
          response.writeHead(204, { "cache-control": "public, max-age=86400" });
          response.end();
        }
        return;
      }
      if (request.method === "GET" && (url.pathname === "/privacy.html" || url.pathname === "/terms.html")) {
        const file = path.join(assetRoot, url.pathname.slice(1));
        if (!fs.existsSync(file)) { response.writeHead(404); response.end("Not found"); return; }
        serveFile(response, file, { request });
        return;
      }
      if (["GET", "HEAD"].includes(request.method) && url.pathname.startsWith("/assets/")) {
        const file = assetPath(url.pathname);
        if (!file) { response.writeHead(404); response.end("Not found"); return; }
        serveFile(response, file, { request });
        return;
      }
      // Signing in: an email address gets a link; the link, used once, becomes a session cookie.
      // The response to the request is the same whether or not the address was ever seen, so
      // this cannot be used to find out who has an account.
      if (publicAccess && request.method === "POST" && url.pathname === "/api/auth/link") {
        guardMutation(request);
        const body = await readJsonBody(request);
        let link;
        try { link = accounts.requestLink(body.email); }
        catch (error) { json(response, error.statusCode || 400, { error: error.message }); return; }
        const message = signInMessage({ to: link.email, link: `${publicOrigins[0]}/auth/${link.token}`, origin: publicOrigins[0] });
        try {
          const sent = await mailer.send(message);
          logUsage("signin.link", { transport: sent.transport });
        } catch (error) {
          logUsage("signin.link.failed", { transport: mailer.transport, error: String(error.message || error).slice(0, 200) });
          json(response, 502, { error: "The sign-in email could not be sent right now. Try again in a minute." });
          return;
        }
        json(response, 200, { ok: true, sent: true });
        return;
      }
      // Standard email + password account creation and sign-in. Passwords are salted + scrypt-hashed
      // in account-store.js and never logged or echoed back.
      if (publicAccess && request.method === "POST" && url.pathname === "/api/auth/register") {
        guardMutation(request);
        const body = await readJsonBody(request);
        if (String(body.companyUrl || "").trim()) {
          logUsage("signin.register.blocked", { reason: "honeypot" });
          json(response, 400, { error: "Could not complete registration. Please try again." });
          return;
        }
        const clientKey = hashedClientKey(request);
        if (!registerLimiter.check(clientKey)) {
          logUsage("signin.register.blocked", { reason: "rate-limit" });
          json(response, 429, { error: "Too many account creations from this connection. Please try again later." });
          return;
        }
        if (isDisposableEmail(body.email)) {
          logUsage("signin.register.blocked", { reason: "disposable-email" });
          json(response, 400, { error: "Please use a regular work or personal email address." });
          return;
        }
        if (turnstileActive) {
          const remoteip = String(request.headers["cf-connecting-ip"] || "").split(",")[0].trim();
          const ok = await (turnstileVerifier
            ? turnstileVerifier(String(body.turnstileToken || ""), remoteip)
            : verifyTurnstileToken({ secret: turnstileSecretKey, token: String(body.turnstileToken || ""), remoteip }));
          if (!ok) {
            logUsage("signin.register.blocked", { reason: "turnstile" });
            json(response, 400, { error: "Human verification failed. Please complete the check and try again." });
            return;
          }
        }
        let signedIn;
        try { signedIn = accounts.registerWithPassword(body.email, body.password); }
        catch (error) { json(response, error.statusCode || 400, { error: error.message }); return; }
        registerLimiter.record(clientKey);
        logUsage("signin.done", { account: signedIn.account.id.slice(0, 8), provider: "password-register" });
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "set-cookie": `${ACCOUNT_COOKIE}=${encodeURIComponent(signedIn.session)}; HttpOnly; SameSite=Lax;${secureCookies ? " Secure;" : ""} Path=/; Max-Age=7776000`,
        });
        response.end(JSON.stringify({ ok: true, email: signedIn.account.email, admin: isAdmin(signedIn.account) }));
        return;
      }
      if (publicAccess && request.method === "POST" && url.pathname === "/api/auth/password") {
        guardMutation(request);
        const body = await readJsonBody(request);
        const clientKey = hashedClientKey(request);
        if (!passwordFailureLimiter.check(clientKey)) {
          logUsage("signin.password.blocked", { reason: "rate-limit" });
          json(response, 429, { error: "Too many sign-in attempts. Please wait a few minutes and try again." });
          return;
        }
        let signedIn;
        try { signedIn = accounts.signInWithPassword(body.email, body.password); }
        catch (error) {
          passwordFailureLimiter.record(clientKey);
          json(response, error.statusCode || 401, { error: error.message });
          return;
        }
        logUsage("signin.done", { account: signedIn.account.id.slice(0, 8), provider: "password" });
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "set-cookie": `${ACCOUNT_COOKIE}=${encodeURIComponent(signedIn.session)}; HttpOnly; SameSite=Lax;${secureCookies ? " Secure;" : ""} Path=/; Max-Age=7776000`,
        });
        response.end(JSON.stringify({ ok: true, email: signedIn.account.email, admin: isAdmin(signedIn.account) }));
        return;
      }
      // "Continue with Google" — leg one: send them to the provider with a one-time state that
      // comes back in a cookie, so a callback can only land in the browser that started it.
      const oauthStartMatch = publicAccess && request.method === "GET" ? url.pathname.match(/^\/auth\/([a-z]{2,20})$/) : null;
      if (oauthStartMatch && isOauthProvider(oauthStartMatch[1])) {
        const provider = oauthStartMatch[1];
        let authorize;
        const state = crypto.randomBytes(16).toString("hex");
        try { authorize = oauthAuthorizeUrl({ provider, origin: publicOrigins[0], state }); }
        catch (error) { response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); response.end(error.message); return; }
        response.writeHead(303, { location: authorize, "set-cookie": `${OAUTH_STATE_COOKIE}=${state}; HttpOnly; SameSite=Lax;${secureCookies ? " Secure;" : ""} Path=/auth; Max-Age=600` });
        response.end();
        return;
      }
      // Leg two: the provider sends them back. Trade the code for a verified address, open the
      // session, and drop the token.
      const oauthBackMatch = publicAccess && request.method === "GET" ? url.pathname.match(/^\/auth\/([a-z]{2,20})\/callback$/) : null;
      if (oauthBackMatch && isOauthProvider(oauthBackMatch[1])) {
        const provider = oauthBackMatch[1];
        const expected = cookies(request)[OAUTH_STATE_COOKIE] || "";
        const clear = `${OAUTH_STATE_COOKIE}=; HttpOnly; SameSite=Lax;${secureCookies ? " Secure;" : ""} Path=/auth; Max-Age=0`;
        const refuse = (why) => {
          logUsage("signin.oauth.refused", { provider, reason: why });
          response.writeHead(303, { location: "/?signin=failed", "set-cookie": clear });
          response.end();
        };
        if (!url.searchParams.get("code") || !expected || url.searchParams.get("state") !== expected) { refuse("state"); return; }
        try {
          const email = await (oauthExchange || oauthEmailFromCode)({ provider, origin: publicOrigins[0], code: url.searchParams.get("code") });
          const signedIn = accounts.signIn(email);
          logUsage("signin.done", { account: signedIn.account.id.slice(0, 8), provider });
          response.writeHead(303, {
            location: "/?signin=done",
            "set-cookie": [clear, `${ACCOUNT_COOKIE}=${encodeURIComponent(signedIn.session)}; HttpOnly; SameSite=Lax;${secureCookies ? " Secure;" : ""} Path=/; Max-Age=7776000`],
          });
          response.end();
        } catch (error) { refuse(String(error.message || error).slice(0, 80)); }
        return;
      }
      const authLinkMatch = publicAccess && request.method === "GET" ? url.pathname.match(/^\/auth\/([A-Za-z0-9_-]{20,})$/) : null;
      if (authLinkMatch) {
        const signedIn = accounts.redeem(authLinkMatch[1]);
        if (!signedIn) { response.writeHead(303, { location: "/?signin=expired" }); response.end(); return; }
        openAccountSession(response, signedIn);
        return;
      }
      // Back from Cloudflare Access: the assertion header is only ever set by Cloudflare on a
      // request that passed its policy, and the signature proves it. Without Access configured
      // the path says so instead of pretending.
      if (publicAccess && request.method === "GET" && url.pathname === "/auth/cloudflare") {
        if (!access) { response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); response.end("Cloudflare Access sign-in is not configured here; use the email link."); return; }
        const assertion = String(request.headers["cf-access-jwt-assertion"] || cookies(request).CF_Authorization || "");
        try {
          const { email } = await access.verify(assertion);
          openAccountSession(response, accounts.signIn(email));
        } catch (error) {
          logUsage("signin.access.refused", { reason: String(error.message || error).slice(0, 120) });
          response.writeHead(303, { location: "/?signin=expired" });
          response.end();
        }
        return;
      }
      if (account && request.method === "POST" && url.pathname === "/api/auth/signout") {
        guardMutation(request);
        accounts.signOut(cookies(request)[ACCOUNT_COOKIE] || "");
        response.writeHead(200, { "content-type": "application/json; charset=utf-8", "set-cookie": `${ACCOUNT_COOKIE}=; HttpOnly; SameSite=Lax;${secureCookies ? " Secure;" : ""} Path=/; Max-Age=0` });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      // The test accounts tapp has been told about, by application: names and whether a password
      // or a signed-in session is held — never the values. An account sees its own; the operator
      // sees this machine's.
      const actorRootFor = () => (account ? accounts.actorRoot(account.id) : undefined);
      if (!anonymous && request.method === "GET" && url.pathname === "/api/actors") {
        const store = new ActorStore(actorRootFor() ? { root: actorRootFor() } : {});
        let hosts = [];
        try { hosts = fs.readdirSync(store.root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { /* none yet */ }
        json(response, 200, { apps: hosts.map((host) => ({ host, actors: store.list(`https://${host}/`) })).filter((app) => app.actors.length) });
        return;
      }
      const actorForgetMatch = !anonymous && request.method === "DELETE" ? url.pathname.match(/^\/api\/actors\/([A-Za-z0-9.:-]{1,253})\/([A-Za-z][A-Za-z0-9_-]{0,63})$/) : null;
      if (actorForgetMatch) {
        guardMutation(request);
        const store = new ActorStore(actorRootFor() ? { root: actorRootFor() } : {});
        store.forget(`https://${actorForgetMatch[1]}/`, actorForgetMatch[2]);
        json(response, 200, { ok: true });
        return;
      }
      // Where this person's journeys live: the open repository's .tapp/flows/ for the operator,
      // the account's own store on a public Studio, this machine's store otherwise.
      const journeyStore = () => {
        if (account) return JourneyStore.forAccount(account.id);
        const root = registry.currentRoot();
        return root ? JourneyStore.forRepository(root) : JourneyStore.forMachine();
      };
      const keepMatch = !anonymous && request.method === "POST" ? url.pathname.match(/^\/api\/captures\/([A-Za-z0-9._-]{1,128})\/keep$/) : null;
      if (keepMatch) {
        guardMutation(request);
        if (!visibleToOwner(keepMatch[1], evidenceOwner)) { response.writeHead(404); response.end("Not found"); return; }
        const captureDir = capturePath(keepMatch[1], ".");
        if (!captureDir || !fs.existsSync(captureDir)) { json(response, 404, { error: "No such capture" }); return; }
        const body = await readJsonBody(request);
        const journey = journeyFromCapture(captureDir, { name: String(body.name || "").slice(0, 120), actor: /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(String(body.actor || "")) ? String(body.actor) : "default" });
        if (!journey) { json(response, 409, { error: "That run only looked around; there is no path to keep." }); return; }
        // A preview names the journey and lists where it went without keeping anything, so the
        // Studio can offer it with the right name instead of a guess.
        if (body.preview === true) { json(response, 200, { name: journey.flow.name, slug: slugify(journey.flow.name), steps: journey.steps, screens: journey.screens, signedIn: journey.signedIn, preview: true }); return; }
        let kept;
        try { kept = journeyStore().keep(journey, { replace: body.replace === true }); }
        catch (error) { json(response, error.statusCode || 500, { error: error.message }); return; }
        journeyStore().saveSettings(kept.slug, { on: true, since: new Date().toISOString() });
        logUsage("journey.kept", { owner: (ownerKey || "operator").slice(0, 13), steps: journey.steps, signedIn: journey.signedIn });
        json(response, 200, { name: journey.flow.name, slug: kept.slug, steps: journey.steps, screens: journey.screens, signedIn: journey.signedIn, path: registry.currentRoot() && !account ? path.relative(registry.currentRoot(), kept.path) : null });
        return;
      }
      // A journey that ran on the owner's own machine says how it went (ADR-0011 §4). The name
      // and the result are kept under the account; nothing else is accepted, and a change
      // between runs is announced the way a cloud check's would be.
      if (account && request.method === "POST" && url.pathname === "/api/journeys/report") {
        guardMutation(request);
        const body = await readJsonBody(request);
        const name = String(body.name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 120);
        if (!name) throw Object.assign(new Error("A report names the journey"), { statusCode: 400 });
        const platform = ["web", "ios", "android", "macos"].includes(body.platform) ? body.platform : "web";
        const machine = String(body.machine || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 64);
        const count = (value) => Math.max(0, Math.min(10_000, Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : 0));
        const at = Number.isFinite(Date.parse(body.at)) ? new Date(Date.parse(body.at)).toISOString() : null;
        const store = JourneyStore.forAccount(account.id);
        const previous = store.reported(slugify(name))?.status || null;
        const record = store.report({ name, platform, url: String(body.url || "").slice(0, 2048), steps: count(body.steps), machine, passed: body.passed === true, executed: count(body.executed), total: count(body.total), failed: count(body.failed), at });
        const change = alertForChange({ previous, current: record.status });
        if (change) {
          const alerts = AlertStore.forAccount(accounts.root, account.id);
          const settings = alerts.read();
          if (settings.webhook) {
            const alert = await deliverAlert({ webhook: settings.webhook, message: alertMessage({ kind: change, journey: `${name}${machine ? ` (on ${machine})` : ""}`, status: record.status, origin: publicOrigins[0] || "" }) });
            alerts.write({ lastDelivery: { at: new Date().toISOString(), journey: name, change, ...alert } });
          }
        }
        logUsage("journey.reported", { account: account.id.slice(0, 8), passed: record.status.passed, platform, change: change || null });
        json(response, 200, { ok: true, slug: record.slug, status: record.status, change: change || null });
        return;
      }
      // Linking this machine to an account on a hosted Studio (ADR-0011 §4). Operator only, and
      // only on a self-hosted Studio: a hosted one has nothing to link to but itself.
      if (!hosted && authenticated && url.pathname === "/api/studio-link") {
        if (request.method === "GET") { json(response, 200, { link: studioLinkSummary() }); return; }
        guardMutation(request);
        if (request.method === "DELETE") { try { fs.rmSync(studioLinkPath(), { force: true }); } catch { /* gone */ } json(response, 200, { ok: true, link: null }); return; }
        if (request.method === "POST") {
          const body = await readJsonBody(request);
          const { studioConfig, verifyStudioToken } = await import("./studio-client.js");
          let config;
          try { config = studioConfig({ studio: String(body.origin || "https://runtapp.com"), token: String(body.token || "") }, {}); }
          catch (error) { json(response, 400, { error: error.message }); return; }
          if (!config) { json(response, 400, { error: "A Studio URL is needed" }); return; }
          let who;
          try { who = await verifyStudioToken(config); }
          catch (error) { json(response, 400, { error: error.message }); return; }
          const link = { origin: config.origin, token: config.token, email: who.email, linkedAt: new Date().toISOString() };
          writeStudioLink(link);
          logUsage("studio.linked", { origin: config.origin });
          json(response, 200, { ok: true, link: studioLinkSummary() });
          return;
        }
      }
      // Live frames from local agent turns or hosted signed-in customer visits.
      if (((!hosted && authenticated) || (hosted && account)) && request.method === "GET" && url.pathname.startsWith("/api/agent/shots/")) {
        const name = url.pathname.slice("/api/agent/shots/".length);
        const file = path.join(agentRoot(), "shots", name);
        if (!/^[A-Za-z0-9-]+\.(png|jpg|webp)$/.test(name) || !fs.existsSync(file)) { json(response, 404, { error: "No such picture" }); return; }
        serveFile(response, file, { request });
        return;
      }
      if (!hosted && authenticated && request.method === "GET" && url.pathname === "/api/setup") {
        const report = await doctorReport();
        const engines = withApiKey(detectEngines());
        json(response, 200, {
          runtime: { version: report?.version || "", node: report?.node?.version || process.versions.node, python: report?.python3?.ok ? (report.python3.version || "python3") : "", pyyaml: report?.pyyaml?.ok ?? null, disk: report?.disk || null, home: report?.home || "" },
          engines, selected: selectedEngineId(engines), hands: agentHands(), apiKey: apiKeySummary(),
          deviceAuth: deviceAuth ? { engine: "codex", url: deviceAuth.url, code: deviceAuth.code, startedAt: deviceAuth.startedAt } : null,
          claudeSignIn: claudeSignIn ? { url: claudeSignIn.url, startedAt: claudeSignIn.startedAt } : null,
          chatgpt: chatgpt.status(),
          targets: setupTargets(report), platforms: platformStates({ hosted: false }),
          // What tapp can put on this machine itself, and what only the person can finish
          // (ADR-0015). The card turns each into a button rather than a sentence.
          plan: setupPlan({ report, engines, platform: process.platform }),
          services: await Promise.all(detectServices(registry.currentRoot()).map(async (service) => ({
            ...service, signedIn: await serviceSignedIn(service.id, { home: homeRoot() }).catch(() => null) }))),
          link: studioLinkSummary(),
        });
        return;
      }
      if (!hosted && authenticated && url.pathname === "/api/engines/api-key") {
        guardMutation(request);
        if (request.method === "DELETE") { try { fs.rmSync(apiKeyPath(), { force: true }); } catch { /* gone */ } delete process.env.ANTHROPIC_API_KEY; json(response, 200, { ok: true, apiKey: apiKeySummary() }); return; }
        if (request.method === "POST") {
          const body = await readJsonBody(request);
          const key = String(body.key || "").trim();
          if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(key)) { json(response, 400, { error: "That does not look like an Anthropic API key (they start with sk-ant-)." }); return; }
          let valid = false;
          try { valid = await (apiKeyVerifier || verifyAnthropicKey)(key); } catch (error) { json(response, 400, { error: `Could not check the key with Anthropic: ${error.message}` }); return; }
          if (!valid) { json(response, 400, { error: "Anthropic refused that key. Check it in the Console and paste it again." }); return; }
          fs.mkdirSync(agentRoot(), { recursive: true, mode: 0o700 });
          fs.writeFileSync(apiKeyPath(), `${key}\n`, { mode: 0o600 });
          process.env.ANTHROPIC_API_KEY = key;
          logUsage("apikey.set", {});
          json(response, 200, { ok: true, apiKey: apiKeySummary() });
          return;
        }
      }
      // Sign in with ChatGPT for tapp's own calls: the address to open, then the sign-in finishes
      // on the loopback listener the plan started; the setup card polls until it has. DELETE
      // cancels a waiting sign-in or signs out.
      if (!hosted && authenticated && url.pathname === "/api/engines/chatgpt/sign-in") {
        guardMutation(request);
        if (request.method === "DELETE") { chatgpt.signOut(); logUsage("chatgpt.signout", {}); json(response, 200, { ok: true, chatgpt: chatgpt.status() }); return; }
        if (request.method === "POST") {
          if (chatgpt.status().signedIn) { json(response, 200, { ok: true, alreadySignedIn: true, chatgpt: chatgpt.status() }); return; }
          let started;
          try { started = await chatgpt.startSignIn(); } catch (error) { json(response, 502, { error: `Could not start the ChatGPT sign-in: ${error.message}` }); return; }
          logUsage("chatgpt.signin.started", {});
          json(response, 200, { ok: true, url: started.url, chatgpt: chatgpt.status() });
          return;
        }
      }
      // "Sign in with Claude" (ADR-0012): Claude Code's own sign-in on this machine, for an owner who
      // has never opened a terminal. The browser opens the link; Claude Code finishes by itself and
      // keeps the account — tapp holds no token. GET says whether it is still waiting.
      if (!hosted && authenticated && url.pathname === "/api/engines/claude/sign-in") {
        if (request.method === "GET") { json(response, 200, { pending: claudeSignIn ? { url: claudeSignIn.url } : null, signedIn: detectEngines().find((e) => e.id === "claude")?.state === "ok" }); return; }
        guardMutation(request);
        if (request.method === "DELETE") {
          if (claudeSignIn) { stopTree(claudeSignIn.child); claudeSignIn = null; }
          json(response, 200, { ok: true });
          return;
        }
        if (request.method === "POST") {
          const claude = detectEngines().find((e) => e.id === "claude");
          if (!claude || claude.state === "missing") { json(response, 400, { error: "Claude Code is not on this computer yet. Set this machine up first and tapp installs it." }); return; }
          if (claude.state === "ok") { json(response, 200, { ok: true, alreadySignedIn: true }); return; }
          if (claudeSignIn) { json(response, 200, { ok: true, url: claudeSignIn.url }); return; }
          const started = await startClaudeSignIn({ binary: claude.binary, env: process.env });
          if (!started) { json(response, 502, { error: "Claude did not offer a sign-in link. Try again in a minute." }); return; }
          claudeSignIn = { ...started, startedAt: new Date().toISOString() };
          const { child } = started;
          child.on("close", () => { if (claudeSignIn?.child === child) claudeSignIn = null; });
          // A sign-in nobody finishes is not left running.
          setTimeout(() => { if (claudeSignIn?.child === child) { stopTree(child); claudeSignIn = null; } }, 15 * 60_000).unref?.();
          logUsage("claude.signin.started", {});
          json(response, 200, { ok: true, url: started.url });
          return;
        }
      }
      if (!hosted && authenticated && url.pathname === "/api/engines/codex/sign-in") {
        guardMutation(request);
        if (request.method === "DELETE") {
          if (deviceAuth) { try { deviceAuth.child.kill("SIGINT"); } catch { /* gone */ } deviceAuth = null; }
          json(response, 200, { ok: true });
          return;
        }
        if (request.method === "POST") {
          const codex = detectEngines().find((e) => e.id === "codex");
          if (!codex || codex.state === "missing") { json(response, 400, { error: ENGINES[1].install }); return; }
          if (codex.billing === "plan") { json(response, 200, { ok: true, alreadySignedIn: true }); return; }
          if (deviceAuth) { json(response, 200, { ok: true, url: deviceAuth.url, code: deviceAuth.code }); return; }
          const child = spawn(codex.binary, ["login", "--device-auth"], { stdio: ["ignore", "pipe", "pipe"] });
          let text = "";
          const parsed = await new Promise((resolve) => {
            const onData = (chunk) => { text += chunk; const found = parseDeviceAuth(text); if (found) resolve(found); };
            child.stdout.on("data", onData); child.stderr.on("data", onData);
            child.on("close", () => resolve(null));
            setTimeout(() => resolve(null), 15_000);
          });
          if (!parsed) { try { child.kill("SIGINT"); } catch { /* gone */ } json(response, 502, { error: "Codex did not offer a sign-in link. Run `codex login` in a terminal instead." }); return; }
          deviceAuth = { child, ...parsed, startedAt: new Date().toISOString() };
          child.on("close", () => { if (deviceAuth?.child === child) deviceAuth = null; });
          logUsage("codex.signin.started", {});
          json(response, 200, { ok: true, url: parsed.url, code: parsed.code });
          return;
        }
      }
      // Which coding agents are on this machine, signed in to whose plan, and which one drives
      // tapp from the chat (ADR-0012). Operator only, local only.
      if (!hosted && authenticated && url.pathname === "/api/engines") {
        const engines = withApiKey(detectEngines());
        if (request.method === "GET") { json(response, 200, { engines, selected: selectedEngineId(engines), hands: agentHands() }); return; }
        if (request.method === "POST") {
          guardMutation(request);
          const body = await readJsonBody(request);
          if (typeof body.hands === "boolean") {
            writeJsonFile(path.join(agentRoot(), "hands.json"), { hands: body.hands });
            logUsage("agent.hands", { hands: body.hands });
            json(response, 200, { ok: true, engines, selected: selectedEngineId(engines), hands: body.hands });
            return;
          }
          const engine = String(body.engine || "");
          if (!ENGINES.some((e) => e.id === engine)) { json(response, 400, { error: "Not an engine tapp knows" }); return; }
          writeJsonFile(path.join(agentRoot(), "engine.json"), { engine });
          json(response, 200, { ok: true, engines, selected: selectedEngineId(engines), hands: agentHands() });
          return;
        }
      }
      // "Tell me when the cloud is ready": an address and the date, in a file the owner reads.
      // No name, no IP, nothing else (ADR-0011 §3; the cloud is coming soon, not sold).
      if (hosted && request.method === "POST" && url.pathname === "/api/cloud/interest") {
        guardMutation(request);
        const body = await readJsonBody(request);
        const email = String(body.email || "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) { json(response, 400, { error: "That does not look like an email address." }); return; }
        const file = path.join(process.env.TAPP_HOME || path.join(os.homedir(), ".tapp"), "cloud-interest.jsonl");
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), email })}\n`, { mode: 0o600 });
        logUsage("cloud.interest", { visitor: (visitorId || "").slice(0, 8) });
        json(response, 200, { ok: true });
        return;
      }
      if (!anonymous && request.method === "POST" && url.pathname === "/api/operations/chat") {
        guardMutation(request);
        const body = await readJsonBody(request);
        const message = String(body.message || "").trim().slice(0, 3000);
        if (!message) { json(response, 400, { error: "Type a message first." }); return; }
        const serverApiKey = String(process.env.ANTHROPIC_API_KEY || "").trim() || (!hosted ? readApiKey() : "");
        if (!serverApiKey) { json(response, 503, { error: "Chat is temporarily unavailable right now." }); return; }
        const ctx = body.context && typeof body.context === "object" ? body.context : {};
        const siteLabel = String(ctx.url || "").trim().slice(0, 200);
        const reportSummary = ctx.report ? JSON.stringify(ctx.report).slice(0, 4000) : "";
        const history = Array.isArray(ctx.history) ? ctx.history.slice(-8).map((h) => ({
          role: h.role === "user" ? "user" : "assistant",
          content: String(h.text || "").slice(0, 1200),
        })).filter((h) => h.content) : [];
        const systemPrompt = [
          "You are Tapp, an approachable product & UX partner helping a site owner understand what real customers experienced on their website and how to fix bugs, remove friction, or improve conversion.",
          siteLabel ? `Current website: ${siteLabel}` : "",
          reportSummary ? `Latest customer visit findings & context: ${reportSummary}` : "",
          "Answer in crisp, plain English (no developer jargon unless asked, never use the word 'persona'). Be specific to what was actually observed on this site. If they ask to test something new or run another customer, suggest clicking a customer card or starting a fresh visit.",
        ].filter(Boolean).join("\n\n");
        const messages = [...history, { role: "user", content: message }];
        const models = [process.env.TAPP_CHAT_MODEL || "claude-opus-5-5", "claude-sonnet-4-5", "claude-haiku-4-5-20251001"];
        let replyText = "";
        let modelUsed = "";
        for (const model of models) {
          try {
            const apiRes = await fetch("https://api.anthropic.com/v1/messages", {
              method: "POST",
              signal: AbortSignal.timeout(45_000),
              headers: { "content-type": "application/json", "x-api-key": serverApiKey, "anthropic-version": "2023-06-01" },
              body: JSON.stringify({ model, max_tokens: 700, system: systemPrompt, messages }),
            });
            if (!apiRes.ok) {
              if ([404, 403, 429, 529].includes(apiRes.status)) continue;
              const errData = await apiRes.json().catch(() => ({}));
              throw new Error(errData?.error?.message || `Anthropic API HTTP ${apiRes.status}`);
            }
            const data = await apiRes.json();
            replyText = (data?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
            modelUsed = model;
            break;
          } catch (err) {
            if (model === models.at(-1)) { json(response, 502, { error: err.message || "Could not answer right now." }); return; }
          }
        }
        logUsage("chat.reply", { account: account?.id?.slice(0, 8) || "local", model: modelUsed || "unknown", host: siteLabel ? safeHost(siteLabel) : "" });
        json(response, 200, { ok: true, reply: replyText || "Done." });
        return;
      }
      if (!anonymous && url.pathname === "/api/personas" && request.method === "GET") {
        const root = !account ? registry.currentRoot() : null;
        let actors = {};
        let uiMap = null;
        if (root) {
          try {
            const { readProjectConfig } = await import("./project-config.js");
            actors = readProjectConfig(root)?.config?.actors || {};
          } catch {}
          try {
            const mapPath = path.join(root, ".tapp", "ui-map.json");
            if (fs.existsSync(mapPath)) uiMap = JSON.parse(fs.readFileSync(mapPath, "utf8"));
          } catch {}
        }
        const surfaceKind = String(url.searchParams.get("surface") || "web").trim();
        const brandHost = String(url.searchParams.get("url") || "").trim();
        let matchedBrand = null;
        try {
          const brandStore = BrandStore.forOwner(homeRoot(), ownerKey);
          const allBrands = brandStore.list();
          let matchedRow = null;
          if (brandHost) {
            const targetHost = new URL(brandHost).host.replace(/^www\./, "");
            matchedRow = allBrands.find((b) => { try { return new URL(b.url).host.replace(/^www\./, "") === targetHost; } catch { return false; } }) || null;
          } else if (allBrands.length) {
            matchedRow = allBrands[0];
          }
          if (matchedRow?.slug) matchedBrand = brandStore.get(matchedRow.slug);
        } catch {}
        let personas = null;
        if (brandHost) {
          const recentAudits = listAudits(20, ownerKey, hosted);
          const targetHost = (() => { try { return new URL(brandHost).host.replace(/^www\./, ""); } catch { return ""; } })();
          const matchedAudit = targetHost ? recentAudits.find((a) => { try { return new URL(a.url).host.replace(/^www\./, "") === targetHost; } catch { return false; } }) : null;
          if (Array.isArray(matchedAudit?.suggestedCustomers) && matchedAudit.suggestedCustomers.length) {
            personas = matchedAudit.suggestedCustomers;
          } else if (matchedAudit || matchedBrand) {
            personas = await deriveJourneysFromObservation({ url: brandHost, brand: matchedBrand, audit: matchedAudit, actors, uiMap });
          }
        }
        if (!personas) personas = derivePersonas({ actors, uiMap, brand: matchedBrand, surfaceKind });
        const runsDir = path.join(agentRoot(), "persona-runs");
        const runs = [];
        if (fs.existsSync(runsDir)) {
          for (const id of fs.readdirSync(runsDir).sort().reverse().slice(0, 12)) {
            const reportFile = path.join(runsDir, id, "persona-report.json");
            if (!fs.existsSync(reportFile)) continue;
            try {
              const r = JSON.parse(fs.readFileSync(reportFile, "utf8"));
              runs.push({ id, target: r.target, generatedAt: r.generatedAt, counts: r.counts, savedFlows: r.savedFlows || [] });
            } catch {}
          }
        }
        json(response, 200, { personas, runs });
        return;
      }
      // Brands kept to come back to (ADR-0013). An owner's, by the same key as everything else
      // they own; a visitor keeps nothing and is told so by the allowlist.
      if (!anonymous && url.pathname === "/api/brands" && request.method === "GET") {
        json(response, 200, { brands: BrandStore.forOwner(homeRoot(), ownerKey).list() });
        return;
      }
      const brandMatch = !anonymous ? url.pathname.match(/^\/api\/brands\/([a-z0-9-]{1,80})$/) : null;
      if (brandMatch && request.method === "GET") {
        const brand = BrandStore.forOwner(homeRoot(), ownerKey).get(brandMatch[1]);
        if (!brand) { json(response, 404, { error: "No brand kept under that name" }); return; }
        json(response, 200, { kind: "brand", ...brand });
        return;
      }
      if (brandMatch && request.method === "DELETE") {
        guardMutation(request);
        BrandStore.forOwner(homeRoot(), ownerKey).forget(brandMatch[1]);
        json(response, 200, { ok: true });
        return;
      }
      if (!anonymous && request.method === "GET" && url.pathname === "/api/journeys") {
        const store = journeyStore();
        const root = !account ? registry.currentRoot() : null;
        let journeys;
        if (root) {
          // The repository's committed flows, recursively, with the last Studio replay beside each.
          const { readProductProject } = await import("./product-operations.js");
          const flows = readProductProject({ projectDir: root }).flows || [];
          journeys = flows.map((flow) => ({ name: flow.name, slug: flow.relativePath.replace(/^\.tapp\/flows\//, "").replace(/\.(?:ya?ml|json)$/i, ""), group: flow.group || "", platform: flow.platform, steps: flow.steps, source: "repo", status: store.status(flow.relativePath.replace(/^\.tapp\/flows\//, "").replace(/\.(?:ya?ml|json)$/i, "")) }));
        } else {
          journeys = store.list().map((journey) => ({ ...journey, group: "" }));
        }
        json(response, 200, { journeys });
        return;
      }
      const journeyYamlMatch = !anonymous && request.method === "GET" ? url.pathname.match(/^\/api\/journeys\/([a-z0-9-]{1,60})\/yaml$/) : null;
      if (journeyYamlMatch) {
        const slug = journeyYamlMatch[1];
        const store = journeyStore();
        const file = store.flowPath(slug);
        if (!file || !file.startsWith(store.root + path.sep) || !fs.existsSync(file)) { json(response, 404, { error: "Test not found." }); return; }
        const content = fs.readFileSync(file, "utf8");
        response.writeHead(200, {
          "content-type": "text/yaml; charset=utf-8",
          "cache-control": "no-store",
          "content-disposition": `attachment; filename="${slug}.yml"`,
        });
        response.end(content);
        return;
      }
      // Bring a journey you already have. A repository's committed Flow, or one an agent wrote,
      // becomes a journey this account owns and tapp checks daily. The Studio replays it from
      // here, so it must be a web journey against a public address — the same rule the egress
      // proxy enforces at runtime, said plainly at import instead of failing mid-replay.
      if (!anonymous && request.method === "POST" && url.pathname === "/api/journeys") {
        guardMutation(request);
        const body = await readJsonBody(request);
        const yaml = String(body.yaml || "");
        if (!yaml.trim()) { json(response, 400, { error: "Send the journey's YAML as `yaml`." }); return; }
        if (yaml.length > 64_000) { json(response, 413, { error: "That journey is too large." }); return; }
        const store = journeyStore();
        const { loadFlowFile, validateFlowSteps, inferFlowPlatform } = await import("./flow-runtime.js");
        const staging = path.join(os.tmpdir(), `tapp-journey-${crypto.randomBytes(8).toString("hex")}.yml`);
        let flow;
        try {
          fs.writeFileSync(staging, yaml, { mode: 0o600 });
          flow = loadFlowFile(staging);
        } catch (error) {
          json(response, 400, { error: `That is not a Flow tapp can read: ${String(error.message || error).slice(0, 200)}` });
          return;
        } finally { try { fs.rmSync(staging, { force: true }); } catch { /* temp */ } }
        // The file is kept verbatim — its comments, `vars:` defaults and step shape are the
        // journey. The journey's own `name:` wins; `name` only fills one in when the file has none.
        const name = String(flow.name || body.name || "").trim().slice(0, 120);
        if (!name) { json(response, 400, { error: "A journey needs a name: give the Flow a `name:` or pass one." }); return; }
        if (inferFlowPlatform(flow) !== "web") { json(response, 400, { error: "The Studio replays web journeys; an iOS or Android one runs where that device is." }); return; }
        const errors = validateFlowSteps(flow);
        if (errors.length) { json(response, 400, { error: `That journey has steps tapp cannot replay: ${errors.slice(0, 3).join("; ")}` }); return; }
        let target;
        try { target = new URL(flow.url || flow.app || ""); } catch { target = null; }
        if (!target || !/^https?:$/.test(target.protocol)) { json(response, 400, { error: "The journey needs a `url:` the Studio can open." }); return; }
        if (/^(localhost|127\.|0\.|10\.|192\.168\.|\[?::1)/i.test(target.hostname) || /\.local$/i.test(target.hostname)) {
          json(response, 400, { error: `This Studio cannot reach ${target.hostname} — it only opens public addresses. Run tapp where that app is: npx -y @aarwitz/tapp@latest app` });
          return;
        }
        let kept;
        const storedYaml = /^name:/m.test(yaml) ? yaml : `name: ${JSON.stringify(name)}\n${yaml}`;
        try { kept = store.keep({ flow: { ...flow, name }, yaml: storedYaml }, { replace: body.replace === true }); }
        catch (error) { json(response, error.statusCode || 500, { error: error.message }); return; }
        store.saveSettings(kept.slug, { on: true, since: new Date().toISOString() });
        logUsage("journey.imported", { owner: (ownerKey || "operator").slice(0, 13), host: safeHost(target.href) });
        json(response, 200, { name, slug: kept.slug, steps: (flow.steps || []).length, imported: true });
        return;
      }
      const offMatch = !anonymous && request.method === "POST" ? url.pathname.match(/^\/api\/journeys\/([a-z0-9-]{1,60})\/off$/) : null;
      if (offMatch) {
        guardMutation(request);
        json(response, 200, { ok: true, slug: offMatch[1], ...journeyStore().saveSettings(offMatch[1], { on: false }) });
        return;
      }
      const forgetJourneyMatch = !anonymous && request.method === "DELETE" ? url.pathname.match(/^\/api\/journeys\/([a-z0-9-]{1,60})$/) : null;
      if (forgetJourneyMatch) {
        guardMutation(request);
        // Committed flows are the repository's; only kept journeys are forgotten from here.
        if (!account && registry.currentRoot()) { json(response, 409, { error: "That journey is committed in the repository; remove the file there." }); return; }
        journeyStore().forget(forgetJourneyMatch[1]);
        json(response, 200, { ok: true });
        return;
      }
      // Agent access. A token is issued only to a person at the keyboard: an agent holding a
      // token cannot mint itself another one, so a leaked token cannot outlive its revocation.
      // What the owner of this deployment can see: how it is being used, who has an account, and
      // which journeys are failing. Never a credential — they are encrypted and never decrypted
      // for display — and never anyone's evidence.
      // The owner decides who is on a plan: mark an account paid, or give it a trial of so many
      // days from today. Anyone else asking gets 403, not a hint of who has an account.
      if (account && request.method === "POST" && url.pathname === "/api/admin/plan") {
        if (!isAdmin(account)) { json(response, 403, { error: "Only the owner of this deployment can do that" }); return; }
        guardMutation(request);
        const body = await readJsonBody(request);
        const plan = accounts.setPlan(String(body.accountId || ""), { kind: String(body.kind || ""), days: body.days });
        logUsage("plan.set", { account: String(body.accountId || "").slice(0, 8), kind: plan.kind, by: account.id.slice(0, 8) });
        json(response, 200, { ok: true, plan });
        return;
      }
      if (account && isAdmin(account) && request.method === "GET" && url.pathname === "/api/admin/overview") {
        const accountsRoot = accounts.root;
        const listAccounts = () => {
          let files = [];
          try { files = fs.readdirSync(path.join(accountsRoot, "accounts")).filter((name) => name.endsWith(".json")); } catch { return []; }
          return files.map((name) => {
            let record = null;
            try { record = JSON.parse(fs.readFileSync(path.join(accountsRoot, "accounts", name), "utf8")); } catch { return null; }
            if (!record) return null;
            const journeys = JourneyStore.forAccount(record.id).list();
            let actors = 0;
            try {
              const actorRoot = accounts.actorRoot(record.id);
              for (const host of fs.readdirSync(actorRoot, { withFileTypes: true }).filter((d) => d.isDirectory())) {
                actors += fs.readdirSync(path.join(actorRoot, host.name)).filter((f) => f.endsWith(".json")).length;
              }
            } catch { /* none yet */ }
            return {
              id: record.id, email: record.email, createdAt: record.createdAt, lastSeenAt: record.lastSeenAt || null,
              plan: isAdmin(record) ? { kind: "owner", allowed: true, endsAt: null, daysLeft: null } : accounts.entitlement(record),
              journeys: journeys.length,
              failing: journeys.filter((j) => j.status && !j.status.passed).length,
              neverRun: journeys.filter((j) => !j.status).length,
              testAccounts: actors,
              tokens: accounts.listTokens(record.id).length,
            };
          }).filter(Boolean).sort((a, b) => String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || "")));
        };
        let captureCount = 0;
        let auditCount = 0;
        try {
          for (const name of fs.readdirSync(captureRoot())) {
            captureCount += 1;
            if (name.startsWith("web-audit-")) auditCount += 1;
          }
        } catch { /* none yet */ }
        const owners = listAccounts();

        // What has actually happened here, from the durable log. The in-memory counters only
        // cover the current process; this survives a deploy.
        const events = readUsageLog();
        const since = (hours) => Date.now() - hours * 3600_000;
        const within = (hours) => events.filter((e) => Date.parse(e.at) >= since(hours));
        const tally = (list) => list.reduce((counts, e) => ({ ...counts, [e.event]: (counts[e.event] || 0) + 1 }), {});

        // "Three visitors" is not an answer. Who were they, when, and what did they do?
        const people = new Map();
        for (const entry of events) {
          const id = entry.account ? `account:${entry.account}` : entry.visitor ? `visitor:${entry.visitor}` : null;
          if (!id) continue;
          const seen = people.get(id) || { id, kind: entry.account ? "account" : "visitor", first: entry.at, last: entry.at, events: {}, hosts: [] };
          seen.last = entry.at;
          if (entry.at < seen.first) seen.first = entry.at;
          seen.events[entry.event] = (seen.events[entry.event] || 0) + 1;
          if (entry.host && !seen.hosts.includes(entry.host) && seen.hosts.length < 8) seen.hosts.push(entry.host);
          people.set(id, seen);
        }

        // Every run still on disk, which predates the log and outlives it.
        const runs = [];
        try {
          for (const name of fs.readdirSync(captureRoot())) {
            const dir = path.join(captureRoot(), name);
            const provenance = readCaptureProvenance(dir);
            if (!provenance) continue;
            let target = provenance.target || "";
            try { target = new URL(target).host; } catch { /* a bundle id or a path */ }
            runs.push({ id: name, kind: provenance.kind || (name.startsWith("web-audit-") ? "audit" : name.startsWith("flow-") ? "journey" : "explore"),
              target: String(target).slice(0, 60), at: provenance.createdAt || null, owner: captureOwner(name) || "operator" });
          }
        } catch { /* none yet */ }
        runs.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));

        json(response, 200, {
          release: process.env.TAPP_RELEASE || "dev",
          startedAt: serverStartedAt,
          signInProvider,
          usage: { sinceStart: usage.startedAt, distinctVisitors: usage.visitors.size, audits: usage.audits, refusals: usage.refusals },
          runs: { captures: captureCount, audits: auditCount, explorations: captureCount - auditCount },
          accounts: owners,
          journeyCheckHours: Math.max(1, Number(process.env.TAPP_JOURNEY_CHECK_HOURS) || 24),
          admins: [...adminEmails],
          activity: {
            logged: events.length,
            since: events[0]?.at || null,
            today: tally(within(24)),
            week: tally(within(24 * 7)),
            recent: events.slice(-60).reverse(),
            people: [...people.values()].sort((a, b) => String(b.last).localeCompare(String(a.last))).slice(0, 50),
          },
          recentRuns: runs.slice(0, 40),
          totalRuns: runs.length,
          // What people wanted that this deployment could not do. "Asked for" is someone
          // pressing "tell me when tapp can run this"; "turned away" is someone who actually
          // pointed tapp at a target it could not start here. The second is the stronger
          // signal, because they tried.
          demand: PLATFORM_TARGETS.map((target) => ({
            id: target.id,
            label: target.label,
            state: platformStates({ hosted }).find((entry) => entry.id === target.id)?.state || "unknown",
            askedFor: events.filter((entry) => entry.event === "platform.asked" && entry.platform === target.id).length,
            turnedAway: events.filter((entry) => entry.event === "self-host.answered" && entry.platform === target.id).length,
          })),
        });
        return;
      }
      // Where to be told when something breaks. The URL is write-only here: the summary says
      // which host it points at and when it last delivered, never the URL itself, because anyone
      // holding it can post into that channel.
      if (account && url.pathname === "/api/alerts") {
        const alerts = AlertStore.forAccount(accounts.root, account.id);
        // Email needs a mail provider; without one the choice is not offered rather than pretended.
        const shown = () => { const summary = alerts.summary(); return { ...summary, email: { available: mailer?.transport === "resend", on: summary.email } }; };
        if (request.method === "GET") { json(response, 200, shown()); return; }
        guardMutation(request);
        const body = await readJsonBody(request);
        if (typeof body.email === "boolean") { alerts.write({ email: body.email }); json(response, 200, shown()); return; }
        const webhook = String(body.webhook || "").trim();
        if (webhook) {
          const probe = await deliverAlert({ webhook, message: alertMessage({ kind: "recovered", journey: "tapp alerts", status: { at: new Date().toISOString(), executed: 0, total: 0 }, origin: publicOrigins[0] || "" }) });
          if (!probe.delivered) { json(response, 400, { error: `tapp could not post there — ${probe.reason}.` }); return; }
        }
        alerts.write({ webhook });
        logUsage("alerts.set", { account: account.id.slice(0, 8), configured: !!webhook });
        json(response, 200, shown());
        return;
      }
      if (account && url.pathname === "/api/alerts/test" && request.method === "POST") {
        guardMutation(request);
        const alerts = AlertStore.forAccount(accounts.root, account.id);
        const settings = alerts.read();
        if (!settings.webhook) { json(response, 400, { error: "There is nowhere to send it yet." }); return; }
        const sent = await deliverAlert({ webhook: settings.webhook, message: alertMessage({ kind: "broke", journey: "a test from tapp", status: { at: new Date().toISOString(), executed: 3, total: 7 }, origin: publicOrigins[0] || "" }) });
        alerts.write({ lastDelivery: { at: new Date().toISOString(), journey: "a test from tapp", change: "test", ...sent } });
        json(response, sent.delivered ? 200 : 400, sent.delivered ? { ...alerts.summary(), email: { available: mailer?.transport === "resend", on: alerts.summary().email } } : { error: `tapp could not post there — ${sent.reason}.` });
        return;
      }
      if (account && url.pathname === "/api/tokens" && request.method === "GET") {
        json(response, 200, { tokens: accounts.listTokens(account.id) });
        return;
      }
      if (account && url.pathname === "/api/tokens" && request.method === "POST") {
        guardMutation(request);
        if (viaToken) { json(response, 403, { error: "An agent cannot issue tokens. Create it in the Studio, signed in." }); return; }
        const body = await readJsonBody(request);
        const issued = accounts.issueToken(account.id, String(body.label || "coding agent"));
        logUsage("token.issued", { account: account.id.slice(0, 8) });
        // The only time the value leaves this process.
        json(response, 200, issued);
        return;
      }
      const revokeTokenMatch = account && request.method === "DELETE" ? url.pathname.match(/^\/api\/tokens\/([a-f0-9]{12})$/) : null;
      if (revokeTokenMatch) {
        guardMutation(request);
        if (viaToken) { json(response, 403, { error: "An agent cannot revoke tokens." }); return; }
        json(response, 200, { ok: accounts.revokeToken(account.id, revokeTokenMatch[1]) });
        return;
      }
      // What tapp drives, and what this particular Studio can start. Public, because the honest
      // answer to "does this do iOS?" is yes-but-not-from-here, and a visitor who cannot see
      // that concludes tapp is a website checker (ADR-0010).
      if (request.method === "GET" && url.pathname === "/api/platforms") {
        json(response, 200, { hosted, platforms: platformStates({ hosted }) });
        return;
      }
      // "I would use this for Android." The only demand signal a stranger can give us, and it
      // matters most at the moment the answer was "not from here". No contact details are taken:
      // this is a counter, not a lead form, and the usage journal keeps no handle.
      if (request.method === "POST" && url.pathname === "/api/platforms/interest") {
        guardMutation(request);
        const asked = await readJsonBody(request);
        const wanted = String(asked?.platform || "");
        if (!PLATFORM_TARGETS.some((target) => target.id === wanted)) {
          json(response, 400, { error: `Unknown platform '${wanted}'` });
          return;
        }
        logUsage("platform.asked", { platform: wanted, ...(account ? { account: account.id.slice(0, 8) } : { visitor: String(visitorId || "").slice(0, 8) }) });
        json(response, 200, { ok: true, platform: wanted });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/session") {
        if (account) {
          json(response, 200, {
            csrfToken, mode: "public", product: "Tapp", root: null, repository: null, repositories: [],
            contract: customerProductContract, supportedPlatforms: ["web"], runners: [],
            access: "account", email: account.email, signInProvider, signInOptions, viaToken, admin: isAdmin(account),
            // What the cloud will do for this account, and until when (ADR-0011 §3).
            plan: isAdmin(account)
              ? { kind: "owner", tier: "owner", allowed: true, endsAt: null, daysLeft: null, explorationsUsed: 0, explorationsLimit: null, maxParallelCustomers: 10, unlimitedFlowReruns: true }
              : accounts.entitlement(account),
            tiers: PLAN_TIERS,
            accepts: ["url"],
            selfHostOnly: ["path", "github", "bundle", "app", "apk"],
            // What tapp drives, and what THIS machine can start. The Studio shows all of it:
            // hiding iOS and Android is what made a cross-platform product look like a website
            // checker (ADR-0010).
            platforms: platformStates({ hosted: true }),
          });
          return;
        }
        if (anonymous) {
          json(response, 200, {
            csrfToken, mode: "public", product: "Tapp", root: null, repository: null, repositories: [],
            contract: customerProductContract, supportedPlatforms: ["web"], runners: [],
            access: "anonymous", signInProvider, signInOptions,
            ...(turnstileActive ? { turnstileSiteKey } : {}),
            // The prompt screen offers folders, bundle ids and builds. None of them can be
            // STARTED in a hosted Studio — there is no Mac, no simulator and no access to the
            // visitor's disk. `accepts` says what can start here; `platforms` says what tapp
            // drives and where, because a visitor deserves to know the product does phones
            // even when this deployment cannot (ADR-0010).
            accepts: ["url"],
            selfHostOnly: ["path", "github", "bundle", "app", "apk"],
            platforms: platformStates({ hosted: true }),
          });
          return;
        }
        json(response, 200, { csrfToken, mode: hosted ? "managed" : "local", product: "Tapp", root: hosted ? null : registry.currentRoot(), repository: hosted ? hostedRepository(registry.current()) : registry.current(), repositories: hosted ? registry.list().map(hostedRepository) : registry.list(), contract: customerProductContract, supportedPlatforms: customerProductContract.targetPlatforms, runners: runnerSummary({ hosted }), platforms: platformStates({ hosted }), studioLink: hosted ? null : studioLinkSummary(), connectOrigin: hosted ? "" : connectOrigin });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/repositories") { json(response, 200, hosted ? { current:hostedRepository(registry.current()), repositories:registry.list().map(hostedRepository) } : { current: registry.current(), repositories: registry.list() }); return; }
      if (request.method === "GET" && url.pathname === "/api/audits") { const audits = listAudits(50, evidenceOwner, hosted); const explores = anonymous ? [] : listBuildExplores(50, evidenceOwner); json(response, 200, { audits: hosted ? hostedPayload(audits) : audits, explores: hosted ? hostedPayload(explores) : explores }); return; }
      const filesMatch = url.pathname.match(/^\/api\/captures\/([A-Za-z0-9._-]{1,128})\/files$/);
      if (request.method === "GET" && filesMatch) {
        if (!visibleToOwner(filesMatch[1], evidenceOwner)) { response.writeHead(404); response.end("Not found"); return; }
        const files = captureFiles(filesMatch[1]);
        if (!files) { json(response, 404, { error: "No such capture" }); return; }
        json(response, 200, files);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/project") { json(response, 200, hosted ? hostedPayload(projectSnapshot(registry)) : projectSnapshot(registry)); return; }
      if (request.method === "GET" && url.pathname === "/api/live-session") { json(response, 200, liveSession || { active:false }); return; }
      if (request.method === "GET" && url.pathname === "/api/live-session/frame") {
        if (!liveSession?.active) { json(response, 409, { error:"No active live session" }); return; }
        const engine = await import("./index.js");
        const frame = await engine.captureInteractiveSessionFrame(1000);
        if (frame?.error) { json(response, 500, { error:frame.error }); return; }
        const data = Buffer.from(frame.data, "base64");
        response.writeHead(200, { "content-type":frame.mimeType || "image/jpeg", "content-length":data.length, "cache-control":"no-store", "x-content-type-options":"nosniff" });
        response.end(data);
        return;
      }

      const jobMatch = url.pathname.match(/^\/api\/jobs\/([a-f0-9]{20})$/);
      if (request.method === "GET" && jobMatch) {
        const job = jobs.get(jobMatch[1]);
        if (job && !jobVisible(job)) { response.writeHead(404); response.end("Not found"); return; }
        if (!job) { json(response, 404, { error: "No such operation" }); return; }
        json(response, 200, publicJob(job, { hosted }));
        return;
      }
      // Answering an ask. Only the operator may: an anonymous visitor is never asked (see the
      // explore operation below), and this is the one place typed credentials pass through the
      // server — straight to the engine's response file (0600), optionally into the encrypted
      // actor store, and nowhere else. They are not logged and not kept on the job.
      const jobInputMatch = url.pathname.match(/^\/api\/jobs\/([a-f0-9]{20})\/input$/);
      if (request.method === "POST" && jobInputMatch) {
        if (anonymous) { response.writeHead(401); response.end("Sign in to answer a run"); return; }
        guardMutation(request);
        const job = jobs.get(jobInputMatch[1]);
        if (job && !jobVisible(job)) { response.writeHead(404); response.end("Not found"); return; }
        if (!job || !job.input || !job.inputResponsePath) { json(response, 409, { error: "This run is not waiting for anything" }); return; }
        const body = await readJsonBody(request);
        const action = ["submit", "defaults", "skip", "dont_ask"].includes(body.action) ? body.action : "skip";
        const values = action === "submit" && body.values && typeof body.values === "object"
          ? Object.fromEntries(Object.entries(body.values).filter(([k, v]) => typeof k === "string" && typeof v === "string").map(([k, v]) => [k.slice(0, 64), v.slice(0, 512)]))
          : {};
        fs.writeFileSync(job.inputResponsePath, JSON.stringify({ requestId: job.input.requestId, action, values }), { mode: 0o600 });
        if (action === "submit" && body.remember === true && job.actorTarget) {
          new ActorStore(job.actorRoot ? { root: job.actorRoot } : {}).write(job.actorTarget, job.actorName || "default", { credentials: { email: values.email || "", password: values.password || "" } });
        }
        json(response, 200, { ok: true, action });
        return;
      }
      const jobFrameMatch = url.pathname.match(/^\/api\/jobs\/([a-f0-9]{20})\/frame$/);
      if (request.method === "GET" && jobFrameMatch && jobs.get(jobFrameMatch[1]) && !jobVisible(jobs.get(jobFrameMatch[1]))) { response.writeHead(404); response.end("Not found"); return; }
      if (request.method === "GET" && jobFrameMatch) {
        const job = jobs.get(jobFrameMatch[1]);
        if (job && !job.latestFrame && job.liveSimulator && job.status === "running") {
          // An iOS exploration drives the booted simulator; photograph it (throttled) the way a
          // live session does, so the stage shows the device while the run happens.
          const engine = await import("./index.js");
          const frame = await engine.captureScreenshotImage(1000);
          if (frame?.error) { json(response, 404, { error: frame.error }); return; }
          const data = Buffer.from(frame.data, "base64");
          response.writeHead(200, { "content-type": frame.mimeType || "image/jpeg", "content-length": data.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
          response.end(data);
          return;
        }
        if (!job?.latestFrame || !fs.existsSync(job.latestFrame)) { json(response, 404, { error: "No exploration frame yet" }); return; }
        const data = fs.readFileSync(job.latestFrame);
        response.writeHead(200, { "content-type": job.latestFrame.endsWith(".jpg") || job.latestFrame.endsWith(".jpeg") ? "image/jpeg" : "image/png", "content-length": data.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
        response.end(data);
        return;
      }
      const captureMatch = url.pathname.match(/^\/evidence\/captures\/([A-Za-z0-9._-]{1,128})(?:\/(.*))?$/);
      if (request.method === "GET" && captureMatch) {
        if (!visibleToOwner(captureMatch[1], evidenceOwner)) { response.writeHead(404); response.end("Not found"); return; }
        const file = capturePath(captureMatch[1], captureMatch[2] || "report.html");
        if (!file) { response.writeHead(404); response.end("Not found"); return; }
        serveFile(response, file);
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/repositories/select") {
        guardMutation(request);
        const busy = lanes.running(OPERATOR_LANE);
        if (busy) throw Object.assign(new Error(`Operation '${busy.operation}' is still running`), { statusCode: 409 });
        if (liveSession?.active) throw Object.assign(new Error("End the active live session before changing repositories"), { statusCode:409 });
        const body = await readJsonBody(request);
        const repository = registry.select(body.id);
        json(response, 200, { repository: hosted ? hostedRepository(repository) : repository });
        return;
      }

      if (request.method !== "POST" || !url.pathname.startsWith("/api/operations/")) { response.writeHead(404); response.end("Not found"); return; }
      guardMutation(request);
      const body = await readJsonBody(request);
      const operation = url.pathname.slice("/api/operations/".length);
      // "What should tapp test?" — a repository on this machine or on GitHub becomes the current
      // project; a build is explored directly; a URL goes to `audit`; a business name is not
      // something Tapp can resolve yet, and says so instead of guessing.
      if (operation === "open") {
        const prompt = classifyPrompt(body.input);
        if (liveSession?.active) throw Object.assign(new Error("End the active live session before opening another project"), { statusCode: 409 });
        if (prompt.kind === "path") {
          if (anonymous || hosted) {
            logUsage("self-host.answered", { visitor: (ownerKey || visitorId).slice(0, 13), kind: "path" });
            json(response, 200, {
              kind: "self-host",
              inputKind: "path",
              target: prompt.value,
              command: `npx -y @aarwitz/tapp@latest app ${prompt.value}`,
              message: `Local project folders run right on your machine so your code stays private and tapp can use your local tools (Node, Xcode, Android). Run this command — tapp checks what's installed and its agent helps you set up anything missing:`,
            });
            return;
          }
          const resolved = prompt.value.startsWith("~") ? path.join(os.homedir(), prompt.value.slice(1)) : path.resolve(prompt.value);
          if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) throw Object.assign(new Error(`No folder at ${resolved}`), { statusCode: 400 });
          const repository = registry.addExisting(resolved);
          json(response, 200, { kind: "repository", repository: hosted ? hostedRepository(repository) : repository });
          return;
        }
        if (prompt.kind === "github") {
          if (anonymous || hosted) {
            logUsage("self-host.answered", { visitor: (ownerKey || visitorId).slice(0, 13), kind: "github" });
            json(response, 200, {
              kind: "self-host",
              inputKind: "github",
              target: prompt.value,
              command: "npx -y @aarwitz/tapp@latest app",
              message: `Cloning and building ${prompt.value} runs on your own machine with your GitHub account and build tools. Start tapp locally and paste ${prompt.value} — tapp's agent will help you sign in to GitHub and install npm, Xcode, or anything else you need:`,
            });
            return;
          }
          const job = startJob(operation, async (progress) => ({ kind: "repository", repository: await registry.cloneGithub(prompt.value, progress) }), null);
          json(response, 202, { job: publicJob(job, { hosted }) });
          return;
        }
        if (prompt.kind === "business") {
          if (body.searchBusinesses === true || body.searchAppStore === true) {
            const fetchPage = surfaceFetch || (enforcePublicEgress ? publicGet : fetchPublicPage);
            let searchQuery = prompt.value;
            let intent = null;
            if (prompt.naturalLanguage) {
              const serverApiKey = !anonymous ? (String(process.env.ANTHROPIC_API_KEY || "").trim() || (!hosted ? readApiKey() : "")) : "";
              const interpreted = await interpretNaturalPrompt(prompt.value, {
                apiKey: serverApiKey,
                onUsage: (u) => logUsage("prompt.interpret", { inputTokens: u.input_tokens || 0, outputTokens: u.output_tokens || 0 }),
              });
              if (interpreted?.url && !interpreted.businessQuery) {
                json(response, 200, {
                  kind: "intent",
                  url: interpreted.url,
                  goal: interpreted.goal,
                  customerName: interpreted.customerName,
                  device: interpreted.device,
                });
                return;
              }
              if (interpreted) {
                searchQuery = interpreted.businessQuery || fallbackBusinessQuery(prompt.value);
                intent = {
                  businessQuery: searchQuery,
                  suggestedUrl: interpreted.url || null,
                  goal: interpreted.goal,
                  customerName: interpreted.customerName,
                  device: interpreted.device,
                };
              } else {
                searchQuery = fallbackBusinessQuery(prompt.value);
                intent = {
                  businessQuery: searchQuery,
                  suggestedUrl: null,
                  goal: prompt.goal || prompt.value,
                  customerName: prompt.customerName || "Custom Visitor",
                  device: prompt.device || "desktop",
                };
              }
            }
            const discovery = await discoverBusinesses(searchQuery, { fetchPage });
            // If Haiku had a high-confidence official URL and search returned no matches (or an exact host match), surface it cleanly.
            if (intent?.suggestedUrl) {
              const normHost = (u) => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };
              const targetHost = normHost(intent.suggestedUrl);
              const hasMatch = (discovery.matches || []).some((m) => m.website && normHost(m.website) === targetHost);
              if (!hasMatch && targetHost) {
                discovery.matches = [
                  { name: intent.businessQuery || targetHost, host: targetHost, website: intent.suggestedUrl, surfaces: [{ kind: "website", label: "Web", url: intent.suggestedUrl }] },
                  ...(discovery.matches || []),
                ];
                if (!discovery.message || /No matching/i.test(discovery.message)) {
                  discovery.message = `Found ${intent.businessQuery || targetHost} — pick a match below to run your check.`;
                }
              }
            }
            json(response, 200, { kind: "business", ...discovery, ...(intent ? { intent } : {}) });
            return;
          }
          json(response, 200, { kind: "business", message: "Search for a business across websites and app stores, or enter its website directly." });
          return;
        }
        json(response, 200, { kind: prompt.kind, value: prompt.value });
        return;
      }
      if (operation === "explore-build") {
        if (anonymous) {
          const asked = classifyPrompt(body.input);
          const wanted = asked.kind === "apk" ? "android" : "ios";
          logUsage("self-host.answered", { visitor: visitorId.slice(0, 8), kind: asked.kind, platform: wanted });
          json(response, 200, selfHostAnswer(wanted, asked.value, { hosted: true }));
          return;
        }
        if (hosted) {
          // A signed-in account used to get a bare 400 here, which reads as "tapp is broken"
          // rather than "tapp does this, just not on a machine without a simulator". Give the
          // same structured answer a visitor gets: where it runs, and the command to get there.
          const asked = classifyPrompt(body.input);
          const wanted = asked.kind === "apk" ? "android" : "ios";
          logUsage("self-host.answered", { account: account?.id?.slice(0, 8), kind: asked.kind, platform: wanted });
          json(response, 200, selfHostAnswer(wanted, asked.value, { hosted: true }));
          return;
        }
        const prompt = classifyPrompt(body.input);
        if (!["bundle", "app", "apk"].includes(prompt.kind)) throw Object.assign(new Error("Give a bundle id (com.company.app), a .app (macOS or simulator), or an .apk"), { statusCode: 400 });
        const job = startJob(operation, async (progress) => {
          const engine = await import("./index.js");
          // A .app is either a macOS application or an iOS simulator build; the difference is
          // whether its executable lives in Contents/MacOS (mcp-server/src/macos-driver.js).
          const macosBundle = prompt.kind === "app" && isMacosAppBundle(prompt.value);
          job.platform = prompt.kind === "apk" ? "android" : macosBundle ? "macos" : "ios";
          job.liveSimulator = job.platform === "ios";
          const forward = (entry) => progress({ phase: "explore", text: entry.narrative || `${entry.action || 0}/${entry.max || 0} actions · ${entry.states || 0} states`, ...(entry.action ? { current: entry.action, total: entry.max } : {}), ...(entry.screen ? { screen: entry.screen } : {}), ...(entry.screenshot ? { screenshot: entry.screenshot } : {}) });
          let result;
          if (macosBundle) {
            progress({ phase: "runtime", text: `Launching ${path.basename(prompt.value)}` });
            result = await engine.runQaMacos({ appPath: prompt.value, maxActions: Number(body.maxActions) || 40, timeout: Number(body.timeout) || 600, onProgress: forward });
          } else if (prompt.kind === "apk") {
            progress({ phase: "runtime", text: `Installing ${path.basename(prompt.value)} on the connected Android device` });
            result = await engine.runQaAndroid({ apkPath: prompt.value, appId: String(body.appId || ""), maxActions: Number(body.maxActions) || 40, timeout: Number(body.timeout) || 600, onProgress: forward });
          } else {
            let bundleId = prompt.value;
            if (prompt.kind === "app") {
              progress({ phase: "runtime", text: `Installing ${path.basename(prompt.value)} on the booted simulator` });
              const installed = await engine.installAppOnBootedSim(prompt.value, { onStatus: (text) => progress({ phase: "runtime", text }) });
              if (installed?.error) throw new Error(installed.error);
              bundleId = installed.bundleId;
            }
            progress({ phase: "runtime", text: `Launching ${bundleId} on the booted simulator` });
            result = await engine.runQaIos({ bundleId, maxActions: Number(body.maxActions) || 40, timeout: Number(body.timeout) || 600, device: String(body.device || ""), onProgress: forward });
          }
          if (result?.error) throw Object.assign(new Error(result.error), { details: result.details || {} });
          const structured = result.structured;
          markPromptStarted(structured);
          return structured;
        }, null);
        json(response, 202, { job: publicJob(job, { hosted }) });
        return;
      }
      // A website audit needs no repository: it is read-only against a URL and writes a capture.
      // Going inside a website: a full exploration that can stop at a sign-in and ask. Operator
      // only — a public Studio asking a stranger for their login to another site is
      // phishing-shaped, so a visitor is told to run this on their own machine instead.
      if (operation === "explore") {
        if (anonymous) {
          json(response, 200, { kind: "self-host", command: "npx -y @aarwitz/tapp@latest app",
            message: "Going inside a site means signing in, and that is something to do on your own machine. Start the Studio there: npx -y @aarwitz/tapp@latest app" });
          return;
        }
        let target;
        try { target = new URL(String(body.url || "")); } catch { throw Object.assign(new Error("Explore needs a valid http(s) URL"), { statusCode: 400 }); }
        if (!/^https?:$/.test(target.protocol)) throw Object.assign(new Error("Explore needs a valid http(s) URL"), { statusCode: 400 });
        const actorName = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(String(body.actor || "")) ? String(body.actor) : "default";
        const responsePath = path.join(os.tmpdir(), `tapp-input-${crypto.randomBytes(8).toString("hex")}.json`);
        const actorRoot = actorRootFor() || "";
        const job = startJob(operation, async (progress) => {
          const engine = await import("./index.js");
          const result = await engine.runQaWeb({
            url: target.href, maxActions: Number(body.maxActions) || 40, timeout: Number(body.timeout) || 600,
            interactive: true, inputResponsePath: responsePath, inputWaitSec: 180, actor: actorName, actorRoot,
            onProgress: (entry) => progress({ phase: entry.awaitInput ? "ask" : "explore", text: entry.narrative || `${entry.action || 0}/${entry.max || 0} actions · ${entry.states || 0} screens`, ...(entry.action ? { current: entry.action, total: entry.max } : {}), ...(entry.screen ? { screen: entry.screen } : {}), ...(entry.screenshot ? { screenshot: entry.screenshot } : {}), ...(entry.awaitInput ? { awaitInput: entry.awaitInput } : {}), ...(entry.inputResolved ? { inputResolved: entry.inputResolved } : {}) }),
          });
          if (result?.error) throw Object.assign(new Error(result.error), { details: result.details || {} });
          markPromptStarted(result.structured);
          if (ownerKey && result.structured?.capture?.id) setCaptureOwner(result.structured.capture.id, ownerKey);
          return result.structured;
        }, null, { lane: ownerKey || OPERATOR_LANE });
        if (account) logUsage("explore.start", { account: account.id.slice(0, 8), host: safeHost(target.href) });
        job.ownerKey = ownerKey;
        job.inputResponsePath = responsePath;
        job.actorTarget = target.href;
        job.actorName = actorName;
        job.actorRoot = actorRoot;
        json(response, 202, { job: publicJob(job, { hosted }) });
        return;
      }
      // Replay a committed journey from the open project's .tapp/flows/. Web journeys run here
      // with a recording; an iOS or Android journey needs the simulator or device, so it is
      // answered with the command to run it where that is.
      // A chat turn with the person's own agent (ADR-0012): Claude Code on this machine, on
      // their plan, with tapp's tools and no shell. One turn is one job on the operator's lane,
      // so it cannot run over a release check; a thread continues the same session.
      if (operation === "agent" || operation === "agent-stop") {
        if (hosted || anonymous || account) { json(response, 401, { error: "The chat drives the agent on your own machine: npx -y @aarwitz/tapp@latest app" }); return; }
        if (operation === "agent-stop") {
          const running = [...jobs.values()].find((j) => j.operation === "agent" && j.status === "running" && j.agent);
          if (!running) { json(response, 200, { ok: true, stopped: false }); return; }
          running.agent.stop();
          json(response, 200, { ok: true, stopped: true });
          return;
        }
        const prompt = String(body.prompt || "").trim();
        if (!prompt || prompt.length > 4000) throw Object.assign(new Error("Ask something, in under 4000 characters"), { statusCode: 400 });
        const thread = /^[a-z0-9-]{1,40}$/.test(String(body.thread || "")) ? String(body.thread) : "studio";
        const engines = withApiKey(detectEngines());
        const engine = engines.find((e) => e.id === selectedEngineId(engines));
        if (!engine && engines.some((e) => e.id === "claude" && e.state === "warning")) { json(response, 409, { error: "Sign in with Claude to start.", signIn: "claude" }); return; }
        if (!engine) throw Object.assign(new Error("No coding agent is signed in on this machine. Install Claude Code and sign in with your Claude account, then try again."), { statusCode: 400 });
        // Not signed in is not an error to read: the chat offers "Sign in with Claude" and sends the
        // message once it is done.
        if (!engine.usable && engine.id === "claude" && engine.state === "warning") { json(response, 409, { error: "Sign in with Claude to start.", signIn: "claude" }); return; }
        if (!engine.usable) throw Object.assign(new Error(`${engine.label}: ${engine.detail} ${engine.fix}`.trim()), { statusCode: 400 });
        if (!engine.drives) throw Object.assign(new Error(`${engine.label} is found and signed in, but driving tapp from the chat runs on Claude Code and Codex for now. Choose one of those under “Your agent”.`), { statusCode: 400 });
        const threadsFile = path.join(agentRoot(), "threads.json");
        const threads = readJsonFile(threadsFile, {});
        // A thread belongs to the engine that started it: Claude Code's session ids and Codex's
        // thread ids are not the same namespace, so switching engines starts afresh. The bare
        // key is Claude Code's from before Codex drove.
        const threadKey = engine.id === "claude" ? thread : `${engine.id}:${thread}`;
        const hands = agentHands();
        const resume = String(threads[threadKey] || "");
        const root = registry.currentRoot();
        const cwd = root || agentRoot();
        fs.mkdirSync(cwd, { recursive: true });
        const systemPromptFile = agentSystemPromptFile(hands);
        // Codex takes no system-prompt file: the Studio's brief opens the first turn of a thread.
        const codexPrompt = resume ? prompt : `${fs.readFileSync(systemPromptFile, "utf8")}\n\n---\n\n${prompt}`;
        const job = startJob(operation, async (progress) => {
          progress({ phase: "agent-tool", text: resume ? "Continuing the thread." : "Starting a new thread." });
          // The services the project runs on are ready before the agent needs them, so it never
          // meets a signed-out command line and tells the owner to open a terminal.
          const waitingOn = hands && root ? await readyServices(root, { home: homeRoot(), env: process.env, state: serviceSignIns, say: (text) => progress({ phase: "setup-waiting", text }) }) : [];
          const note = waitingOn.length ? `\n\n(From tapp, not the owner: the ${waitingOn.join(" and ")} sign-in is waiting for the owner to click Authorize in the browser tab tapp opened — tapp has already asked them. Do not ask them to use a terminal or a token. Do what you can without it, and tell them you will carry on once they have clicked.)` : "";
          const args = engine.id === "codex"
            ? codexArguments({ prompt: codexPrompt + note, resume, mcpServer: tappMcpServer({ packageRoot }), cwd, hands })
            : claudeArguments({ prompt: prompt + note, resume, mcpConfig: tappMcpConfig({ packageRoot }), systemPromptFile, hands });
          // A plan is never overridden: the key goes into Claude Code's environment only when the
          // key is what this engine is running on. Codex never sees it.
          const childEnv = { ...process.env, PATH: toolsPath(homeRoot(), process.env) };
          if (engine.id === "claude" && engine.billing === "api-key" && readApiKey()) childEnv.ANTHROPIC_API_KEY = readApiKey(); else delete childEnv.ANTHROPIC_API_KEY;
          const run = engine.id === "codex"
            ? runCodex({ binary: engine.binary, args, cwd, env: childEnv, onEvent: (event) => { for (const line of codexLines(event)) progress(line); } })
            : runClaude({ binary: engine.binary, args, cwd, env: childEnv, onEvent: (event) => { for (const line of agentLines(event)) progress(line.image ? keepAgentShot(job, line.image) : line); } });
          job.agent = run;
          let outcome;
          try { outcome = await run.done; }
          catch (error) {
            // A thread that no longer exists on disk must not wedge the chat: start a fresh one.
            if (resume && /No conversation found|session|thread/i.test(error.message)) { delete threads[threadKey]; writeJsonFile(threadsFile, threads); }
            throw error;
          }
          if (outcome.sessionId) { threads[threadKey] = outcome.sessionId; writeJsonFile(threadsFile, threads); }
          logUsage("agent.turn", { engine: engine.id, billing: engine.billing, hands, turns: outcome.turns, stopped: outcome.stopped, isError: outcome.isError });
          return { kind: "agent", engine: engine.id, thread, ...outcome };
        }, null, { lane: OPERATOR_LANE });
        json(response, 202, { job: publicJob(job, { hosted }) });
        return;
      }
      // Setting this machine up by doing it (ADR-0015): one step by id, or `all` for every step
      // that needs nobody's permission. An operation, so the card shows each line as it happens.
      // A hosted Studio installs nothing, on anyone's machine.
      if (operation === "persona-team") {
        const hostedSignedIn = hosted && Boolean(account);
        const hostedAdmin = hosted && Boolean(account && isAdmin(account));
        const localOperator = !hosted && !anonymous && !account;
        if (!hostedSignedIn && !localOperator) {
          json(response, 401, {
            error: "Create a free account to run your first customer test — saved checks re-run free forever.",
          });
          return;
        }
        const quota = checkAiQuota(account);
        if (!quota.allowed) {
          logUsage("refused", { account: account?.id?.slice(0, 8), reason: "ai-quota", tier: quota.plan?.tier || "free", status: quota.status });
          json(response, quota.status || 402, { error: quota.error, ...(quota.plan ? { plan: quota.plan } : {}) });
          return;
        }
        const targetUrl = String(body.url || "").trim();
        if (!/^https?:\/\//i.test(targetUrl)) throw Object.assign(new Error("Please provide an http(s) website address"), { statusCode: 400 });

        const serverApiKey = String(process.env.ANTHROPIC_API_KEY || "").trim() || (!hosted ? readApiKey() : "");
        let engine = null;
        if (!hostedSignedIn) {
          const engines = withApiKey(detectEngines());
          engine = engines.find((e) => e.id === selectedEngineId(engines)) || null;
        }
        const useHostedApiLoop = hostedSignedIn || (!engine?.usable || !engine?.drives);
        if (useHostedApiLoop && !serverApiKey) {
          throw Object.assign(
            new Error(hostedAdmin
              ? "Set ANTHROPIC_API_KEY in /etc/tapp-demo.env on this server before running hosted customer visits."
              : "Hosted AI visits are temporarily unavailable right now. You can still run locally with: npx -y @aarwitz/tapp@latest app"),
            { statusCode: hostedAdmin ? 400 : 503 },
          );
        }
        const root = !hostedSignedIn ? registry.currentRoot() : null;
        const cwd = root || agentRoot();
        fs.mkdirSync(cwd, { recursive: true });
        let actors = {};
        let uiMap = null;
        if (root) {
          try {
            const { readProjectConfig } = await import("./project-config.js");
            actors = readProjectConfig(root)?.config?.actors || {};
          } catch {}
          try {
            const mapPath = path.join(root, ".tapp", "ui-map.json");
            if (fs.existsSync(mapPath)) uiMap = JSON.parse(fs.readFileSync(mapPath, "utf8"));
          } catch {}
        }
        // Tier-enforced concurrency: Free & Pro run 1 customer at a time; Premium & Owner up to 10.
        const maxParallel = quota.maxParallel || 1;
        const requestedPersonas = Array.isArray(body.personas) && body.personas.length
          ? body.personas.slice(0, maxParallel)
          : derivePersonas({ actors, uiMap, surfaceKind: "web" }).slice(0, 1);
        const runId = `visit-${Date.now().toString(36)}`;
        const runDir = path.join(agentRoot(), "persona-runs", runId);
        fs.mkdirSync(runDir, { recursive: true });
        const visitCaptureId = `web-visit-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
        const visitCaptureDir = path.join(captureRoot(), visitCaptureId);
        fs.mkdirSync(visitCaptureDir, { recursive: true });
        if (ownerKey) setCaptureOwner(visitCaptureId, ownerKey);
        const hands = !useHostedApiLoop ? agentHands() : false;
        const systemPromptFile = !useHostedApiLoop ? agentSystemPromptFile(hands) : "";
        if (hostedSignedIn && !hostedAdmin && quota.tier === "free") dailyFreeAi.count += 1;
        const job = startJob(operation, async (progress) => {
          const single = requestedPersonas.length === 1;
          progress({ phase: "persona", text: single ? `${requestedPersonas[0].avatar || "🛍️"} ${requestedPersonas[0].name} is visiting ${targetUrl}…` : `🛍️ Starting ${requestedPersonas.length} customer visits in parallel on ${targetUrl}…` });
          const isLocalTarget = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(targetUrl);
          const allowMutations = !hostedSignedIn && (body.allowMutations === true || isLocalTarget);

          let results;
          if (useHostedApiLoop) {
            const { runHostedCustomerVisit } = await import("./customer-visit.js");
            const slots = browserSlots();
            if (requestedPersonas.length > slots.free) progress({ phase: "persona", text: `This server runs ${slots.limit} browsers at a time, so ${Math.min(slots.free, requestedPersonas.length)} customer${slots.free === 1 ? "" : "s"} start now and the rest as browsers free up.` });
            results = await Promise.allSettled(requestedPersonas.map(async (persona) => {
              const out = await runHostedCustomerVisit({
                url: targetUrl,
                persona,
                apiKey: serverApiKey,
                maxTurns: Number(body.maxTurns) || 12,
                allowMutations,
                runDir,
                captureDir: single ? visitCaptureDir : "",
                onProgress: single ? (line) => progress(line) : () => {},
                onFrame: single ? (img) => progress(keepAgentShot(job, img)) : () => {},
              });
              progress({ phase: "persona", text: `${persona.avatar || "✅"} ${persona.name} finished their visit.` });
              return out;
            }));
          } else {
            const childEnv = { ...process.env, PATH: toolsPath(homeRoot(), process.env) };
            if (engine.id === "claude" && engine.billing === "api-key" && readApiKey()) childEnv.ANTHROPIC_API_KEY = readApiKey(); else delete childEnv.ANTHROPIC_API_KEY;
            const safetyInstruction = allowMutations
              ? `This is a local/test environment — you may fill forms and test end-to-end checkout/booking flows.`
              : `LIVE SITE SAFETY (REQUIRED): Inspect pages, pricing, navigation, and checkout previews strictly READ-ONLY. NEVER submit real contact forms, signups, bookings, or purchases on this live website. Stop before any final submit/order button and report what a customer sees.`;
            results = await Promise.allSettled(requestedPersonas.map(async (persona) => {
              const personaPrompt = [
                `You are ${persona.name}, on ${persona.device || "a computer"}, visiting ${targetUrl}. ${persona.goal || ""}`,
                persona.site ? `What this site is, as far as anyone could tell from a first read: ${persona.site}` : "",
                persona.hope ? `What the owner hopes you will do: ${persona.hope} You do not know this and do not owe it to them; it is here so you can say honestly what moved you towards it or away from it.` : "",
                "Be this person, not a tester. Go where they would go, let what you find change your mind, and leave when they would really leave.",
                safetyInstruction,
                `Use tapp_session (prefer \`steps\`, and \`script\` with \`tapp.locate()\`). Take a \`tapp_session\` screenshot at key moments so the owner can watch.`,
                `When something matters, write it down there and then with \`tapp.checkpointFinding(item, { dir: ${JSON.stringify(runDir)} })\`: layer "bug" (it does not work), "friction" (it works but cost them something with you) or "worked" (it won you over), plus title, detail, persona: ${JSON.stringify(persona.name)}, and evidence. There is no number to reach. Do not measure contrast, fonts or pixels.`,
                "Save nothing. Finish with a short paragraph to the owner in your own voice: what you came for, how it went, and what you would do next and why.",
              ].filter(Boolean).join("\n\n");
              const args = engine.id === "codex"
                ? codexArguments({ prompt: `${fs.readFileSync(systemPromptFile, "utf8")}\n\n---\n\n${personaPrompt}`, resume: "", mcpServer: tappMcpServer({ packageRoot }), cwd, hands })
                : claudeArguments({ prompt: personaPrompt, resume: "", mcpConfig: tappMcpConfig({ packageRoot }), systemPromptFile, hands });
              const run = engine.id === "codex"
                ? runCodex({ binary: engine.binary, args, cwd, env: childEnv, onEvent: single ? (ev) => { for (const line of codexLines(ev)) progress(line); } : () => {} })
                : runClaude({ binary: engine.binary, args, cwd, env: childEnv, onEvent: single ? (ev) => { for (const line of agentLines(ev)) progress(line.image ? keepAgentShot(job, line.image) : line); } : () => {} });
              const out = await run.done;
              progress({ phase: "persona", text: `${persona.avatar || "✅"} ${persona.name} finished their visit.` });
              return { persona: persona.id, name: persona.name, avatar: persona.avatar || "🛍️", turns: out.turns || 0, summary: String(out.text || "").slice(0, 2000), isError: Boolean(out.isError) };
            }));
          }
          const jsonlPath = path.join(runDir, "findings.jsonl");
          const items = fs.existsSync(jsonlPath)
            ? fs.readFileSync(jsonlPath, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
            : [];
          const flowsDir = path.join(cwd, ".tapp", "flows");
          const savedFlows = !hostedSignedIn && fs.existsSync(flowsDir) ? fs.readdirSync(flowsDir).filter((f) => /\.(?:ya?ml|json)$/i.test(f)).map((f) => `.tapp/flows/${f}`) : [];
          const report = buildLayeredFeedbackReport({ target: targetUrl, personas: requestedPersonas, items, savedFlows });
          const markdown = formatLayeredFeedbackMarkdown(report);
          fs.writeFileSync(path.join(runDir, "persona-report.json"), JSON.stringify(report, null, 2));
          fs.writeFileSync(path.join(runDir, "persona-report.md"), markdown);
          // Backend-only token & cost telemetry (never sent to the customer UI).
          let totalInput = 0;
          let totalOutput = 0;
          let totalUsd = 0;
          let totalTurns = 0;
          let modelUsed = "";
          const runs = results.map((r, i) => {
            if (r.status !== "fulfilled") {
              const errMsg = String(r.reason?.message || r.reason || "Customer visit failed");
              progress({ phase: "persona", text: `⚠️ ${requestedPersonas[i].name} could not finish: ${errMsg}` });
              return { persona: requestedPersonas[i].id, name: requestedPersonas[i].name, isError: true, error: errMsg };
            }
            const { _usage, ...clean } = r.value || {};
            totalTurns += Number(clean.turns || 0);
            if (_usage) {
              modelUsed = modelUsed || _usage.model || "";
              totalInput += Number(_usage.input_tokens || 0);
              totalOutput += Number(_usage.output_tokens || 0);
              totalUsd += Number(_usage.estUsd || 0);
            }
            return clean;
          });
          const visitErrors = runs.filter((r) => r.isError && r.error).map((r) => redactUrls(r.error).slice(0, 240));
          if (hostedSignedIn && !hostedAdmin && account && runs.some((r) => !r.isError)) {
            accounts.recordExploration(account.id);
          }
          logUsage("customer.visit", {
            account: account?.id?.slice(0, 8) || "local",
            tier: quota.tier,
            host: safeHost(targetUrl),
            runner: useHostedApiLoop ? "direct-api" : `local-${engine?.id || "agent"}`,
            model: modelUsed || (engine?.id || "unknown"),
            customers: requestedPersonas.length,
            turns: totalTurns,
            inputTokens: totalInput,
            outputTokens: totalOutput,
            estUsd: Math.round(totalUsd * 10000) / 10000,
            ...(visitErrors.length ? { errors: visitErrors } : {}),
          });
          if (runs.length && runs.every((r) => r.isError)) {
            throw new Error(runs[0].error || "Customer visit could not complete.");
          }
          // Write a real capture + visual report.html so the link appears immediately in chat and
          // the customer visit shows up cleanly in the Runs tab alongside recon runs.
          const visitHost = (() => { try { return new URL(targetUrl).hostname.replace(/^www\./, ""); } catch { return targetUrl; } })();
          const primaryCustomer = runs.find((r) => !r.isError) || runs[0] || {};
          const totalActions = runs.reduce((sum, r) => sum + Number(r.actionsPerformed || 0), 0);
          const allScreens = [...new Set(runs.flatMap((r) => Array.isArray(r.visitedScreens) ? r.visitedScreens : []))];
          const visitFindings = (report.bugs || []).map((b) => ({
            type: "customer_bug",
            severity: b.severity || "high",
            title: b.title,
            detail: b.detail,
            screen: b.surface || targetUrl,
            recommendation: b.recommendation,
            authority: b.authority || "model-observed",
            ...(b.shot ? { shot: b.shot } : {}),
          }));
          const noticed = (list, good = false) => (list || []).map(({ title, detail, recommendation, surface, shot }) => ({ title, detail, recommendation, screen: surface, ...(shot ? { shot } : {}), ...(good ? { good: true } : {}) }));
          const visitNotes = [...noticed(report.friction), ...noticed(report.taste), ...noticed(report.worked, true)];
          const visitCounts = {
            critical: visitFindings.filter((f) => f.severity === "critical").length,
            high: visitFindings.filter((f) => f.severity === "high").length,
            medium: visitFindings.filter((f) => f.severity === "medium").length,
            low: visitFindings.filter((f) => f.severity === "low").length,
            total: visitFindings.length,
          };
          const visitHeadline = `${primaryCustomer.name || "Someone"} on ${visitHost}`;
          const visitReportDoc = {
            kind: "tapp-customer-visit",
            platform: "web",
            target: targetUrl,
            headline: visitHeadline,
            summary: primaryCustomer.summary || "",
            inconclusive: false,
            screensExplored: Math.max(1, allScreens.length),
            actionsPerformed: totalActions,
            findingCounts: visitCounts,
            findings: visitFindings,
            suggestedTests: (primaryCustomer.suggestedTests || []).map(suggestionForScreen),
            visit: { who: primaryCustomer.name || "", device: requestedPersonas[0]?.device || "", why: requestedPersonas[0]?.why || "", notes: visitNotes },
            notChecked: ["Nothing was paid, booked or sent."],
          };
          try {
            writeCaptureProvenance(visitCaptureDir, { kind: "explore", platform: "web", target: targetUrl, extra: { origin: "studio-prompt" } });
            fs.writeFileSync(path.join(visitCaptureDir, "report.json"), JSON.stringify(visitReportDoc, null, 2));
            writeHtmlReport(visitCaptureDir, { report: visitReportDoc, label: `${primaryCustomer.name || "Customer test"} · ${visitHost}` });
          } catch (reportErr) {
            console.error(`tapp customer-visit report error: ${reportErr?.message || reportErr}`);
          }

          // Suggestions only. They sit beside the visit until the owner says yes to one (start-test).
          const suggestions = Array.isArray(primaryCustomer.suggestedTests) ? primaryCustomer.suggestedTests : [];
          for (const run of runs) delete run.suggestedTests;
          if (suggestions.length) fs.writeFileSync(path.join(visitCaptureDir, SUGGESTIONS_FILE), JSON.stringify(suggestions, null, 2), { mode: 0o600 });
          const suggestedTests = suggestions.map(suggestionForScreen);
          const visitRecording = primaryCustomer.recording
            || ["exploration.mp4", "exploration.webm"].find((name) => fs.existsSync(path.join(visitCaptureDir, name)))
            || null;
          return {
            kind: "persona-team",
            runId,
            capture: { id: visitCaptureId, ...(visitRecording ? { recording: visitRecording } : {}) },
            ...(visitRecording ? { recording: visitRecording } : {}),
            suggestedTests,
            report,
            markdown,
            runs,
            personas: runs,
          };
        }, null, { lane: ownerKey || OPERATOR_LANE });
        job.ownerKey = ownerKey;
        json(response, 202, { job: publicJob(job, { hosted }) });
        return;
      }
      if (operation === "setup") {
        if (hosted) throw Object.assign(new Error("A hosted Studio installs nothing. Run tapp on your own machine to set it up."), { statusCode: 404 });
        const report = await doctorReport();
        const plan = setupPlan({ report, engines: withApiKey(detectEngines()), platform: process.platform });
        // The services the open project runs on (project-services.js). Found from the project, so an
        // owner never has to know their app is on Railway; signed in with each vendor's own login.
        const services = detectServices(registry.currentRoot());
        const asked = String(body.step || "all");
        const ids = asked === "all" ? [...automaticSteps(plan), ...services.map((service) => `service:${service.id}`)] : [asked];
        const known = (id) => plan.some((step) => step.id === id) || (id.startsWith("service:") && services.some((service) => `service:${service.id}` === id));
        if (!ids.length) { json(response, 200, { kind: "setup", steps: [], nothingToDo: true }); return; }
        if (ids.some((id) => !known(id))) throw Object.assign(new Error("That is not something tapp sets up on this machine"), { statusCode: 400 });
        const job = startJob(operation, async (progress) => {
          const steps = [];
          for (const id of ids) {
            if (id.startsWith("service:")) {
              const service = services.find((candidate) => `service:${candidate.id}` === id);
              try {
                const outcome = await signInService(service.id, { home: homeRoot(), env: process.env,
                  // The one line a person needs, said as a question would be; everything else is detail.
                  say: (text) => progress({ phase: "setup-waiting", text }),
                  onProgress: (text) => progress({ phase: "setup", text: `${service.label}: ${text}` }) });
                steps.push({ id, label: service.label, ...outcome });
                if (outcome.done && !outcome.already) progress({ phase: "setup-done", text: `Signed in to ${service.label}.` });
                if (outcome.waiting) progress({ phase: "setup-waiting", text: outcome.waiting });
              } catch (error) {
                steps.push({ id, label: service.label, error: error.message });
                progress({ phase: "setup-warning", text: `${service.label}: ${error.message}` });
              }
              continue;
            }
            const step = SETUP_STEPS.find((candidate) => candidate.id === id);
            try {
              const outcome = await runSetupStep(id, { home: homeRoot(), packageRoot, env: process.env,
                onProgress: (text) => progress({ phase: "setup", text: `${step.label}: ${text}` }) });
              steps.push({ id, label: step.label, ...outcome });
              progress({ phase: outcome.waiting ? "setup-waiting" : "setup-done", text: outcome.waiting || `${step.label} is ready.` });
            } catch (error) {
              // One step that cannot be done must not stop the others: say which, and carry on.
              steps.push({ id, label: step.label, error: error.message });
              progress({ phase: "setup-warning", text: `${step.label}: ${error.message}` });
            }
          }
          doctorCache = { at: 0, report: null }; // the machine is not what it was a minute ago
          logUsage("setup.install", { steps: steps.map((step) => step.id).join(","), failed: steps.filter((step) => step.error).length });
          return { kind: "setup", steps };
        }, null, { lane: OPERATOR_LANE });
        json(response, 202, { job: publicJob(job, { hosted }) });
        return;
      }
      // The owner said yes to a test. It is switched on only if it works here, several times over.
      if (operation === "start-test") {
        if (anonymous) { json(response, 401, { error: "Sign in to keep a test running" }); return; }
        const store = journeyStore();
        let flow; let why = ""; let needsKind = ""; let slug;
        if (body.capture) {
          const captureId = String(body.capture);
          const file = /^[A-Za-z0-9._-]{1,128}$/.test(captureId) && visibleToOwner(captureId, evidenceOwner) ? capturePath(captureId, SUGGESTIONS_FILE) : null;
          let suggestion = null;
          try { suggestion = JSON.parse(fs.readFileSync(file, "utf8"))[Number(body.index)]; } catch { /* answered below */ }
          if (!suggestion?.flow) throw Object.assign(new Error("That suggestion is no longer here. Send someone through the site again."), { statusCode: 404 });
          ({ flow, why = "", needsKind = "" } = suggestion);
          slug = testSlug(flow);
        } else {
          slug = slugify(String(body.slug || ""));
          const file = store.flowPath(slug);
          if (!body.slug || !fs.existsSync(file)) throw Object.assign(new Error("No such test"), { statusCode: 404 });
          const { loadFlowFile, inferFlowPlatform } = await import("./flow-runtime.js");
          flow = loadFlowFile(file);
          if (inferFlowPlatform(flow) !== "web") throw Object.assign(new Error("That test needs a phone or an emulator, so it runs on your own machine."), { statusCode: 409 });
          ({ why = "", needsKind = "" } = store.settings(slug));
        }
        const sends = ["permission_to_send", "test_payment"].includes(needsKind);
        if (needsKind && needsKind !== "test_account" && body.allow !== true) throw Object.assign(new Error("This one needs your yes first."), { statusCode: 409 });
        const actorRoot = actorRootFor() || "";
        const actors = new ActorStore(actorRoot ? { root: actorRoot } : {});
        if (flow.actor && body.email && body.password) actors.write(flow.url, flow.actor, { credentials: { email: String(body.email).slice(0, 320), password: String(body.password).slice(0, 1024) } });
        const { signsIn } = journeySignInPlan(flow);
        const credentials = flow.actor ? actors.read(flow.url, flow.actor)?.credentials : null;
        if (signsIn && !(credentials?.email && credentials?.password)) throw Object.assign(new Error("It needs a test account to sign in with."), { statusCode: 409 });
        const job = startJob(operation, async (progress) => {
          const times = sends ? 1 : PROOF_RUNS;
          let last = null;
          for (let n = 1; n <= times; n += 1) {
            progress({ phase: "proof", text: times === 1 ? "Trying it once" : `Trying it, ${n} of ${times}`, current: n, total: times });
            const evidence = newTestEvidence(ownerKey);
            let storageStatePath = "";
            if (flow.actor && !signsIn) storageStatePath = actors.sessionFile(flow.url, flow.actor) || "";
            let run;
            try { run = await runTestOnce({ flow, dir: evidence.dir, allowSend: sends, storageStatePath, variables: credentials ? { TEST_EMAIL: credentials.email, TEST_PASSWORD: credentials.password } : {}, online: canReachInternet }); }
            finally { if (storageStatePath) { try { fs.rmSync(storageStatePath, { force: true }); } catch { /* temp */ } } }
            if (last) dropTestEvidence(last);
            last = evidence;
            if (n === 1) for (const line of testLines(run.result, flow)) progress({ phase: "proof", text: line });
            if (run.outcome !== "passed") {
              const text = run.failure?.text || run.note;
              if (run.outcome === "needs-yes" && !body.capture) store.saveSettings(slug, { on: false, needsKind: "permission_to_send" });
              progress({ phase: "proof", text: `${text} Not switched on.` });
              logUsage("test.refused", { owner: (ownerKey || "operator").slice(0, 13), host: safeHost(flow.url), at: n });
              return { kind: "start-test", on: false, name: flow.name, slug, tries: n, failure: run.failure || { text }, capture: { id: evidence.captureId, path: evidence.dir } };
            }
          }
          if (body.capture) store.keep({ flow, yaml: flowToYaml(flow), slug }, { replace: true });
          store.saveSettings(slug, { on: true, why, needsKind, allowSend: sends, since: new Date().toISOString() });
          store.recordRun(slug, { passed: true, captureId: last.captureId, executed: flow.steps.length, total: flow.steps.length });
          logUsage("test.started", { owner: (ownerKey || "operator").slice(0, 13), host: safeHost(flow.url) });
          return { kind: "start-test", on: true, name: flow.name, slug, every: sends ? "week" : "day", capture: { id: last.captureId, path: last.dir } };
        }, null, { lane: ownerKey || OPERATOR_LANE });
        job.ownerKey = ownerKey;
        json(response, 202, { job: publicJob(job, { hosted }) });
        return;
      }
      if (operation === "run-flow") {
        if (anonymous) { json(response, 401, { error: "Sign in to replay a journey" }); return; }
        const store = journeyStore();
        const root = !account ? registry.currentRoot() : null;
        const name = String(body.name || body.slug || "").replace(/\.ya?ml$/i, "");
        if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,120}$/.test(name) || name.includes("..")) throw Object.assign(new Error("That is not a journey name"), { statusCode: 400 });
        // A repository journey may sit in a subfolder; a kept one is a flat slug in its store.
        const flowPath = root ? path.join(root, ".tapp", "flows", `${name}.yml`) : store.flowPath(name);
        if (!flowPath.startsWith(store.root + path.sep) || !fs.existsSync(flowPath)) throw Object.assign(new Error(`No journey named ${name}`), { statusCode: 404 });
        const { loadFlowFile, inferFlowPlatform } = await import("./flow-runtime.js");
        const flow = loadFlowFile(flowPath);
        const platform = inferFlowPlatform(flow);
        const shown = root ? path.relative(root, flowPath) : `${name}.yml`;
        if (platform !== "web") {
          json(response, 200, { kind: "self-host", command: `npx -y @aarwitz/tapp@latest run ${shown}`,
            message: `${flow.name || name} runs on ${platform === "android" ? "an Android device or emulator" : "an iOS simulator"}, which the Studio does not have. Run it where that is: npx -y @aarwitz/tapp@latest run ${shown}` });
          return;
        }
        const slug = root ? name : slugify(name);
        const job = startJob(operation, async (progress) => {
          const result = await replayJourney({ store, slug, flow, actorRoot: actorRootFor() || "", ownerKey, progress, alerts: account ? AlertStore.forAccount(accounts.root, account.id) : null, origin: publicOrigins[0] || "" });
          logUsage("journey.run", { owner: (ownerKey || "operator").slice(0, 13), passed: result.passed });
          // A run on this machine reports to the linked account: the name and how it went,
          // never the journey, a credential or a screenshot (ADR-0011 §4). Best effort — a
          // Studio that cannot be reached is said in the chat and never fails the run.
          const link = !hosted && !account ? readStudioLink() : null;
          if (link) {
            try {
              const { reportStudioJourney } = await import("./studio-client.js");
              await reportStudioJourney({ origin: link.origin, token: link.token }, { name: flow.name || slug, platform, url: flow.url || "", steps: (flow.steps || []).length, machine: os.hostname(), passed: result.passed, executed: result.executed, total: result.total, failed: result.failed, at: result.status?.at || null });
              progress({ phase: "replay", text: `Reported to ${link.origin} as ${link.email || "your account"}` });
            } catch (error) { progress({ phase: "replay", text: `Could not report to ${link.origin}: ${error.message}` }); }
          }
          return result;
        }, null, { lane: ownerKey || OPERATOR_LANE });
        job.ownerKey = ownerKey;
        json(response, 202, { job: publicJob(job, { hosted }) });
        return;
      }
      // A brand map (ADR-0013): the website's surfaces — stores, channels, handles — found from
      // its homepage (plus any surfaces already discovered during search) and each checked the way
      // it allows, read-only, never signed in. A down or 404 website is reported honestly on its
      // own row instead of crashing the whole business view.
      if (operation === "brand") {
        const rawUrl = String(body.url || "").trim();
        const knownSurfaces = Array.isArray(body.knownSurfaces) ? body.knownSurfaces.slice(0, 12) : [];
        const brandName = String(body.name || "").trim().slice(0, 120);
        let site = null;
        if (rawUrl) {
          try { site = new URL(rawUrl); } catch { throw Object.assign(new Error("A brand map needs a valid http(s) URL"), { statusCode: 400 }); }
          if (!/^https?:$/.test(site.protocol)) throw Object.assign(new Error("A brand map needs a valid http(s) URL"), { statusCode: 400 });
        } else if (!knownSurfaces.length) {
          throw Object.assign(new Error("A brand map starts from a website or known app listing"), { statusCode: 400 });
        }
        const fetchPage = surfaceFetch || (enforcePublicEgress ? publicGet : fetchPublicPage);
        const brandHost = site ? site.hostname.replace(/^www\./, "") : "";
        const slugKey = slugify(brandHost || brandName || "brand");
        logUsage("brand.start", { visitor: (visitorId || "operator").slice(0, 8), host: site ? safeHost(site.href) : slugKey });
        const job = startJob(operation, async (progress) => {
          let home = null;
          let homeHtml = "";
          let websiteCheck = null;
          if (site) {
            progress({ phase: "brand", text: `Finding ${brandHost}'s website, apps, and social channels…` });
            try {
              home = await fetchPage(site.href);
              if (home.status >= 200 && home.status < 400) {
                homeHtml = home.text || "";
                websiteCheck = { status: "ok", httpStatus: home.status, note: `Reachable: ${pageTitle(homeHtml, { host: brandHost })}`, checkedAt: new Date().toISOString() };
              } else {
                websiteCheck = { status: "unreachable", httpStatus: home.status, note: `${brandHost} returned HTTP ${home.status} (website appears down).`, checkedAt: new Date().toISOString() };
                progress({ phase: "brand", text: `${brandHost} returned HTTP ${home.status} — checking other surfaces.` });
              }
            } catch (error) {
              websiteCheck = { status: "unreachable", httpStatus: null, note: `Could not reach ${brandHost}: ${error.message}`, checkedAt: new Date().toISOString() };
              progress({ phase: "brand", text: `Could not reach ${brandHost} (${error.message}) — checking other surfaces.` });
            }
          } else {
            progress({ phase: "brand", text: `Checking known surfaces for ${brandName || "this business"}…` });
          }
          const brand = await mapBrand({
            baseUrl: site ? (home?.url || site.href) : "",
            html: homeHtml,
            knownSurfaces,
            brandName,
            websiteCheck,
            fetchPage,
            youtubeKey: String(process.env.TAPP_YOUTUBE_API_KEY || "").trim(),
            onProgress: (text) => progress({ phase: "brand", text }),
          });
          const counts = { ok: 0, warning: 0, "not-checked": 0, unreachable: 0 };
          for (const surface of [...(brand.website ? [brand.website] : []), ...brand.surfaces]) {
            counts[surface.check.status] = (counts[surface.check.status] || 0) + 1;
          }
          let changes = [];
          let alertsSent = [];
          if (!anonymous) {
            const store = BrandStore.forOwner(homeRoot(), ownerKey);
            const kept = store.keep(slugKey, { ...brand, url: site ? site.href : (brand.surfaces[0]?.url || ""), counts });
            changes = kept.changes;
            for (const change of changes) progress({ phase: "brand", text: `${change.label}${change.handle && change.kind !== "website" ? ` ${change.handle}` : ""}: ${change.change === "broke" ? "stopped answering" : change.change === "recovered" ? "answering again" : change.change === "appeared" ? "newly linked from the site" : change.change === "gone" ? "no longer linked from the site" : change.change === "seen" ? "shown to a visitor now" : "no longer shown to a visitor"}.` });
            if (account) alertsSent = await announceBrandChanges({ alerts: AlertStore.forAccount(accounts.root, account.id), brandName: brand.name, changes, origin: publicOrigins[0] || "" });
          }
          logUsage("brand.mapped", { visitor: (visitorId || "operator").slice(0, 8), host: site ? safeHost(site.href) : slugKey, surfaces: brand.surfaces.length, changes: changes.length, ...counts });
          return { kind: "brand", url: site ? site.href : "", slug: slugKey, counts, changes, alertsSent, ...brand };
        }, null, { lane: ownerKey || OPERATOR_LANE });
        job.ownerKey = ownerKey;
        json(response, 202, { job: publicJob(job, { hosted }) });
        return;
      }
      if (operation === "audit") {
        let target;
        try { target = new URL(String(body.url || "")); } catch { throw Object.assign(new Error("Audit needs a valid http(s) URL"), { statusCode: 400 }); }
        if (!/^https?:$/.test(target.protocol)) throw Object.assign(new Error("Audit needs a valid http(s) URL"), { statusCode: 400 });
        // Six was a quiet default with nothing in the UI to change it, so every site a visitor
        // pointed the Studio at came back as a six-page site — including ones with a dozen
        // sections, a login and a booking flow. A read-only page costs a couple of seconds.
        const pages = Math.max(1, Math.min(20, Number(body.pages) || 5));
        // Mint the capture id here so the evidence can be stamped as this visitor's before the
        // run writes anything; a capture that appeared first and was claimed afterwards would be
        // briefly readable by everyone.
        const auditCapture = `web-audit-${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}`;
        if (ownerKey) {
          try { fs.mkdirSync(path.join(captureRoot(), auditCapture), { recursive: true }); } catch { /* the run reports its own failure */ }
          setCaptureOwner(auditCapture, ownerKey);
        }
        const auditStartedMs = Date.now();
        usage.audits += 1;
        logUsage("audit.start", { visitor: (visitorId || "operator").slice(0, 8), host: safeHost(target.href), pages, totalAudits: usage.audits });
        const auditQuota = checkAiQuota(account);
        const canUseLlmJourneys = !hosted || auditQuota.allowed;
        const journeyApiKey = canUseLlmJourneys ? (String(process.env.ANTHROPIC_API_KEY || "").trim() || (!hosted ? readApiKey() : "")) : "";
        const isExploreRecon = body.purpose === "explore";
        const job = startJob(operation, async (progress) => {
          const { auditWebSite } = await import("./web-audit.js");
          const reconNotes = [];
          const insightTasks = [];
          if (isExploreRecon) {
            progress({ phase: "recon-start", text: `Taking a first look at ${target.hostname.replace(/^www\./, "")}…`, node: { host: target.hostname.replace(/^www\./, ""), total: pages } });
          } else {
            progress({ phase: "runtime", text: `Opening ${target.href} read-only (up to ${pages} pages, nothing will be clicked)` });
          }
          const summary = await auditWebSite({
            url: target.href, pages, delayMs: 750, capturesDir: captureRoot(), captureId: auditCapture,
            ...(isExploreRecon ? { maxDurationMs: 42_000, linkCheckLimit: 12, publicPreviewFetch: surfaceFetch || publicGet } : {}),
            // What tapp is doing on the page it is on, for the person watching it read.
            ...(isExploreRecon ? { onLook: (event) => {
              const name = !event.path || event.path === "/" ? "the home page" : event.path;
              const text = event.step === "start" ? "Starting a browser"
                : event.step === "open" ? `Opening ${name}`
                : event.step === "verification" ? "Waiting for the site’s browser check"
                : event.step === "preview" ? "Checking if the site shares public page text"
                : event.step === "controls" && event.count ? `Looking at ${event.count} links and buttons on ${name}`
                : event.step === "links" && event.done === 0 ? `Checking where ${event.total} link${event.total === 1 ? " goes" : "s go"}`
                : event.step === "problems" ? "Checking for broken or unfinished parts"
                : event.step === "pictures" ? "Taking pictures for the report"
                : "";
              const { file, ...rest } = event;
              progress({ phase: "recon-look", text, ...(event.page ? { current: event.page, total: pages } : {}),
                node: { ...rest, ...(event.page ? { id: `n${event.page}` } : {}), ...(file ? { shot: `/evidence/captures/${encodeURIComponent(auditCapture)}/${encodeURIComponent(path.basename(file))}` } : {}) } });
            } } : {}),
            onPage: (page, n) => {
              if (isExploreRecon) {
                const pagePath = (() => { try { return new URL(page.url).pathname || "/"; } catch { return "/"; } })();
                const frameFile = page.frame ? path.basename(page.frame) : (page.screenshot ? path.basename(page.screenshot) : "");
                const shotUrl = frameFile ? `/evidence/captures/${encodeURIComponent(auditCapture)}/${encodeURIComponent(frameFile)}` : "";
                const nodeId = `n${n}`;
                const cleanTitle = String(page.title || "").trim().slice(0, 64) || (pagePath === "/" ? "Home" : pagePath);
                progress({
                  phase: "recon-node",
                  text: `Studying ${pagePath === "/" ? "the home page" : pagePath}…`,
                  current: n,
                  total: pages,
                  screen: cleanTitle,
                  ...(page.frame || page.screenshot ? { screenshot: page.frame || page.screenshot } : {}),
                  node: { id: nodeId, path: pagePath, title: cleanTitle, shot: shotUrl, controls: page.controlsExamined || 0, links: page.linksChecked?.total || 0 },
                });
                const task = summarizePageDiscovery({
                  url: page.url,
                  title: page.title,
                  pageDigest: page.pageDigest,
                  priorNotes: reconNotes.slice(-2),
                  apiKey: journeyApiKey,
                }).then((thought) => {
                  if (thought) {
                    reconNotes.push(thought);
                    progress({ phase: "recon-thought", text: thought, node: { id: nodeId, path: pagePath, thought } });
                  }
                }).catch(() => {});
                insightTasks.push(task);
              } else {
                progress({ phase: "explore", text: `Explored ${page.url} — ${page.findings.length} finding(s)`, current: n, total: pages, ...(page.frame || page.screenshot ? { screenshot: page.frame || page.screenshot } : {}) });
              }
            },
          });
          // Automatically derive tailored customer journeys from the actual observed pages & brand.
          let matchedBrand = null;
          if (!anonymous) {
            try {
              const store = BrandStore.forOwner(homeRoot(), ownerKey);
              const hostKeyName = target.hostname.replace(/^www\./, "");
              const row = store.list().find((b) => { try { return new URL(b.url).hostname.replace(/^www\./, "") === hostKeyName; } catch { return false; } });
              if (row?.slug) matchedBrand = store.get(row.slug);
            } catch {}
          }
          if (!matchedBrand && (body.brandName || Array.isArray(body.surfaces))) {
            matchedBrand = {
              name: String(body.brandName || "").trim().slice(0, 120),
              url: target.href,
              surfaces: Array.isArray(body.surfaces) ? body.surfaces.slice(0, 12) : [],
            };
          }
          progress({ phase: isExploreRecon ? "recon-design" : "explore", text: "Working out what this site is for, and who comes here…" });
          const [site] = await Promise.all([
            understandSite({ url: target.href, brand: matchedBrand, audit: summary, apiKey: journeyApiKey }),
            Promise.allSettled(insightTasks),
          ]);
          const suggestedCustomers = site?.people || await deriveJourneysFromObservation({ url: target.href, brand: matchedBrand, audit: summary });
          const understanding = [summary.publicPreview?.note, site?.understanding].filter(Boolean).join(" ");
          summary.suggestedCustomers = suggestedCustomers;
          summary.understanding = understanding;
          if (summary.capture?.path) {
            try { fs.writeFileSync(path.join(summary.capture.path, "audit.json"), JSON.stringify(summary, null, 2)); } catch {}
            try {
              const reportPath = path.join(summary.capture.path, "report.json");
              const persisted = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, "utf8")) : null;
              if (persisted) {
                const enriched = { ...persisted, suggestedCustomers, understanding };
                fs.writeFileSync(reportPath, JSON.stringify(enriched, null, 2));
                writeHtmlReport(summary.capture.path, { report: enriched, label: target.host });
              }
            } catch {}
          }
          logUsage("audit.done", {
            visitor: (visitorId || "operator").slice(0, 8), host: safeHost(target.href),
            pagesAudited: summary?.pagesAudited ?? null,
            findings: summary?.issueCount ?? (summary?.issues || []).length,
            seconds: Math.round((Date.now() - auditStartedMs) / 100) / 10,
          });
          if (isExploreRecon) summary.purpose = "explore";
          return hosted ? hostedPayload(withAuditPageUrls(summary)) : summary;
        }, null, { lane: ownerKey || OPERATOR_LANE });
        job.ownerKey = ownerKey;
        json(response, 202, { job: publicJob(job, { hosted }) });
        return;
      }
      const root = registry.currentRoot();
      if (!root) throw Object.assign(new Error("Open a repository first: tapp app /path/to/repo"), { statusCode: 409 });
      const repositoryId = registry.current().id;
      const job = startJob(operation, async (progress) => {
        const engine = await import("./index.js");
        const runtime = runtimeRequest(body);
        if (liveSession?.active && !["session-act", "session-save-flow", "session-end"].includes(operation)) throw new Error("End the active live session before starting another build, exploration, validation, or gate operation");
        if (operation === "session-start") {
          const selected = selectedTarget(root, body);
          const prepared = await prepareProductTarget({ projectDir: root, platform:selected.platform, target:selected.id, buildIos:engine.buildAppForSim, installIos:engine.installAppOnBootedSim, buildAndroid:engine.buildAndroidApp, onProgress:progress });
          let result;
          try {
            if (selected.platform === "ios") {
              result = await engine.startIosInteractiveSession(prepared.runtime.bundleId, {
                ...(runtime.testEmail ? { OCQA_TEST_EMAIL:runtime.testEmail } : {}),
                ...(runtime.testPassword ? { OCQA_TEST_PASSWORD:runtime.testPassword } : {}),
              });
            } else if (selected.platform === "android") {
              result = await engine.startAndroidInteractiveSession(prepared.runtime.appId, { serial:runtime.serial, apkPath:prepared.runtime.apkPath, clearData:true, testEmail:runtime.testEmail || "", testPassword:runtime.testPassword || "" });
            } else {
              let sessionUrl = prepared.runtime.url || "";
              if (!sessionUrl) {
                liveManagedRuntime = await engine.startManagedWebTarget({ root, requestedTarget:selected.id, timeout:runtime.timeout, onStatus:(text) => progress({ phase:"runtime", text }) });
                if (liveManagedRuntime?.error) throw Object.assign(new Error(liveManagedRuntime.error), { details:liveManagedRuntime.details || {} });
                sessionUrl = liveManagedRuntime.url;
              }
              result = await engine.startWebInteractiveSession(sessionUrl, { testEmail:runtime.testEmail || "", testPassword:runtime.testPassword || "" });
            }
            if (result?.error) throw new Error(result.error);
            liveSession = publicInteractiveResult(result, { active:true, platform:selected.platform, targetId:selected.id, targetName:selected.name, url:result?.url || "" });
            return liveSession;
          } catch (error) {
            if (liveManagedRuntime) await engine.stopManagedWebTarget(liveManagedRuntime).catch(() => {});
            liveManagedRuntime = null;
            liveSession = null;
            throw error;
          }
        }
        if (operation === "session-act") {
          if (!liveSession?.active) throw new Error("Start a live session first");
          const allowed = new Set(["tap", "type", "wait", "back", "swipe", "tree"]);
          const action = String(body.action || "");
          if (!allowed.has(action)) throw new Error(`Unsupported live-session action '${action}'`);
          const result = await engine.actInteractiveSession({
            action,
            ...(typeof body.id === "string" && body.id ? { id:body.id } : {}),
            ...(typeof body.label === "string" && body.label ? { label:body.label } : {}),
            ...(typeof body.text === "string" ? { text:body.text } : {}),
            ...(typeof body.direction === "string" ? { direction:body.direction } : {}),
            ...(Number.isFinite(Number(body.timeoutMs)) ? { timeoutMs:Number(body.timeoutMs) } : {}),
          });
          liveSession = publicInteractiveResult(result, liveSession);
          if (result?.error || result?.status === "error") throw new Error(result.error || result.detail || "Live-session action failed");
          return liveSession;
        }
        if (operation === "session-save-flow") {
          if (!liveSession?.active) throw new Error("Start and drive a live session before saving a Flow");
          const saved = await engine.saveInteractiveSessionFlow({
            projectDir:root,
            name:body.name,
            addFinalAssertion:body.addFinalAssertion !== false,
            replace:body.replace === true,
            // Repository-managed web runtimes are resolved again by the
            // target-aware product gate; ephemeral localhost ports never enter source.
            url:"",
          });
          return { path:saved.path, flow:saved.flow, yaml:saved.yaml, replaced:saved.replaced };
        }
        if (operation === "session-end") {
          await engine.endInteractiveSession();
          if (liveManagedRuntime) await engine.stopManagedWebTarget(liveManagedRuntime).catch(() => {});
          liveManagedRuntime = null;
          liveSession = null;
          return { active:false, ended:true };
        }
        if (operation === "initialize") {
          if (body.explore !== true) {
            return initializeProductProject({ projectDir: root, mode: body.write === false ? "inspect" : body.refresh === true ? "refresh" : "write", platform: String(body.platform || "").toLowerCase(), maxContracts: runtime.maxContracts });
          }
          if (!readProductProject({ projectDir: root }).model) await initializeProductProject({ projectDir: root, mode: "write", maxContracts: runtime.maxContracts });
          const selected = selectedTarget(root, body);
          const prepared = await prepareProductTarget({
            projectDir:root,
            platform:selected.platform,
            target:selected.id,
            buildIos:engine.buildAppForSim,
            buildAndroid:engine.buildAndroidApp,
            onProgress:progress,
          });
          return initializeProductProject({
            projectDir: root, mode: "explore",
            platform: selected.platform,
            target: selected.platform === "ios" ? prepared.runtime.appPath : selected.id,
            bundleId: prepared.runtime.bundleId || selected.runtime?.bundleId || "", appId: prepared.runtime.appId || selected.runtime?.applicationId || "",
            apkPath: prepared?.runtime.apkPath, serial: runtime.serial,
            scheme: selected.build?.proposedScheme || "", configuration: selected.build?.configuration || "Debug",
            maxActions: runtime.maxActions, timeout: runtime.timeout, maxContracts: runtime.maxContracts,
            testEmail: runtime.testEmail, testPassword: runtime.testPassword,
            runExploration: engine.runInitExploration,
            onProgress: (entry) => progress({ phase: "explore", text: entry.narrative || `${entry.action || 0}/${entry.max || runtime.maxActions} actions · ${entry.states || 0} states`, current: entry.action || 0, total: entry.max || runtime.maxActions, screen: entry.screen, screenshot: entry.screenshot }),
            onStatus: (text) => progress({ phase: "runtime", text }),
          });
        }
        if (operation === "gate") {
          const selected = selectedTarget(root, body);
          const prepared = await prepareProductTarget({ projectDir: root, platform: selected.platform, target: selected.id, buildIos: engine.buildAppForSim, buildAndroid: engine.buildAndroidApp, onProgress: progress });
          return runProductGate({
            projectDir: root, platform: selected.platform, target: selected.id,
            url: prepared.runtime.url || "", appPath: prepared.runtime.appPath || "", bundleId: prepared.runtime.bundleId || "", appId: prepared.runtime.appId || "", apkPath: prepared.runtime.apkPath || "", serial: runtime.serial,
            actions: runtime.maxActions, timeout: runtime.timeout, baseline: body.baseline || "", testEmail: runtime.testEmail, testPassword: runtime.testPassword, onProgress: progress,
          });
        }
        throw new Error(`Unsupported product operation '${operation}'`);
      }, repositoryId);
      json(response, 202, { job: publicJob(job, { hosted }) });
    } catch (error) {
      if (!response.headersSent) json(response, error.statusCode || 500, { error: error.message || String(error), ...(error.code ? { code: error.code } : {}) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(port) || 0, "127.0.0.1", resolve);
  });
  const address = server.address();
  origin = `http://127.0.0.1:${address.port}`;
  const launchUrl = `${origin}/?token=${encodeURIComponent(sessionToken)}`;
  // The hosted page learns where this runtime is from the URL fragment, which a browser never
  // sends to the hosted server: the secret stays between the page and this machine.
  const connectUrl = connectOrigin ? `${connectOrigin}/#connect=${encodeURIComponent(origin)}&token=${encodeURIComponent(sessionToken)}` : "";
  if (launch) openBrowser(launchUrl);
  return {
    root: registry.currentRoot(), origin, launchUrl, connectUrl, openConnect: () => { if (connectUrl) openBrowser(connectUrl); }, server, registry,
    close: async () => {
      if (liveSession?.active) {
        const engine = await import("./index.js");
        await engine.endInteractiveSession().catch(() => {});
        if (liveManagedRuntime) await engine.stopManagedWebTarget(liveManagedRuntime).catch(() => {});
      }
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (usageHeartbeat) clearInterval(usageHeartbeat);
      if (checkTimer) clearInterval(checkTimer);
      if (firstCheck) clearTimeout(firstCheck);
      if (egressProxy) { await egressProxy.close().catch(() => {}); restoreEgressEnv(); }
      if (previousBrowserLimit === undefined) delete process.env.TAPP_MAX_BROWSERS; else process.env.TAPP_MAX_BROWSERS = previousBrowserLimit;
      registry.close();
    },
  };
}
