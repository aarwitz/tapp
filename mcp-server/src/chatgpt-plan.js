// Sign in with ChatGPT, for tapp's own model calls, on the person's own plan (ADR-0012 §6).
//
// OpenAI lets an open-source app that runs on the person's machine use their ChatGPT plan for
// its own Responses API calls: the person signs in once in their browser, consents to the app
// using their plan, and can revoke it in ChatGPT's settings. This is the protocol as OpenAI
// documents it — OAuth 2.0 authorization code with PKCE, a client registered on the fly, a
// loopback redirect — implemented here directly rather than through OpenAI's DevKit, whose
// licence is noncommercial and so cannot sit inside an MIT package. The tokens live in
// TAPP_HOME at 0600 and go to api.openai.com and nowhere else. A hosted Studio never runs this.
//
// What the plan then powers is tapp's OWN calls — drafting a journey, the optional post-run
// notes on findings — through `callModel` in index.js. The chat is a different thing: it drives
// the person's own Codex or Claude Code (engines.js).
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const CHATGPT_ENDPOINTS = Object.freeze({
  authorize: "https://auth.openai.com/api/accounts/authorize",
  token: "https://auth.openai.com/api/accounts/oauth/token",
  api: "https://api.openai.com/v1",
});
export const CHATGPT_SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";
const DYNAMIC_CLIENT = "dynamic_agent_client";
const AGENT_NAME = "tapp";
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
const REFRESH_AHEAD_MS = 60 * 1000;

const b64url = (buffer) => Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The payload of a JWT, read for display only; nothing here is verified or trusted for access. */
export function jwtPayload(token) {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch { return null; }
}

/** The page the browser lands on after sign-in. Plain words; nothing else is served. */
export function callbackPage(ok, detail = "") {
  const title = ok ? "Signed in with ChatGPT" : "Sign-in did not finish";
  const body = ok ? "You can close this tab and go back to tapp." : `${detail || "Something went wrong."} Go back to tapp and try again.`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui,sans-serif;margin:3rem auto;max-width:36rem;padding:0 1rem;color:#111}</style></head><body><h1>${title}</h1><p>${body.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]))}</p></body></html>`;
}

/**
 * The person's ChatGPT sign-in on this machine: where it is kept, how it is started, how a
 * token is produced for a call. `root` is TAPP_HOME/agent; `endpoints` and `fetch` are
 * overridable so a test can stand up its own OpenAI.
 */
export class ChatGPTPlan {
  constructor({ root, endpoints = CHATGPT_ENDPOINTS, fetch: fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    if (!root) throw new Error("ChatGPTPlan needs a root directory");
    this.root = root;
    this.endpoints = { ...CHATGPT_ENDPOINTS, ...endpoints };
    this.fetch = fetchImpl;
    this.now = now;
    this.pending = null;
  }

  get authPath() { return path.join(this.root, "chatgpt-auth.json"); }
  get hostPath() { return path.join(this.root, "chatgpt-host.json"); }

  read() { try { return JSON.parse(fs.readFileSync(this.authPath, "utf8")); } catch { return null; } }
  write(saved) {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.authPath, JSON.stringify(saved, null, 2), { mode: 0o600 });
  }

  // OpenAI asks for a host id that is distinct per machine and stable across sign-ins.
  hostId() {
    try { const saved = JSON.parse(fs.readFileSync(this.hostPath, "utf8")); if (saved?.hostId) return saved.hostId; } catch { /* first time */ }
    const hostId = `urn:uuid:${crypto.randomUUID()}`;
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.hostPath, JSON.stringify({ hostId }), { mode: 0o600 });
    return hostId;
  }

  /** What the Studio shows: signed in or not, as whom, and whether a sign-in is waiting. */
  status() {
    const saved = this.read();
    return {
      signedIn: !!(saved?.refresh_token || saved?.access_token),
      email: String(saved?.email || ""),
      model: String(saved?.model || ""),
      since: String(saved?.since || ""),
      pending: this.pending ? { url: this.pending.url, startedAt: this.pending.startedAt } : null,
    };
  }

  signOut() {
    try { fs.rmSync(this.authPath, { force: true }); } catch { /* gone */ }
    this.cancelSignIn();
  }

  cancelSignIn() {
    if (!this.pending) return;
    const { server, timer } = this.pending;
    clearTimeout(timer);
    try { server.close(); } catch { /* closed */ }
    this.pending = null;
  }

  /**
   * Start a sign-in: a loopback listener for the callback, then the address to open in the
   * browser. Resolves with `{ url }`; the sign-in completes in the background and `status()`
   * says when. Idempotent while one is waiting.
   */
  async startSignIn() {
    if (this.pending) return { url: this.pending.url };
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    const nonce = b64url(crypto.randomBytes(16));
    const clientId = String(this.read()?.client_id || DYNAMIC_CLIENT);
    const server = http.createServer();
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
    const params = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: CHATGPT_SCOPE, resource: CHATGPT_RESOURCE,
      state, nonce, code_challenge: challenge, code_challenge_method: "S256",
      agent_name_hint: AGENT_NAME, ext_agent_host_id: this.hostId(),
    });
    const url = `${this.endpoints.authorize}?${params}`;
    const pending = { server, url, startedAt: new Date().toISOString(), timer: null };
    pending.timer = setTimeout(() => { if (this.pending === pending) this.cancelSignIn(); }, SIGN_IN_TIMEOUT_MS);
    this.pending = pending;
    server.on("request", async (request, response) => {
      const incoming = new URL(request.url || "/", redirectUri);
      if (incoming.pathname !== "/callback") { response.writeHead(404); response.end(); return; }
      const answer = (ok, detail = "") => { response.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8" }); response.end(callbackPage(ok, detail)); };
      if (incoming.searchParams.get("state") !== state) { answer(false, "This sign-in link is not the one tapp opened."); return; }
      const refused = incoming.searchParams.get("error");
      if (refused) { answer(false, `ChatGPT answered: ${incoming.searchParams.get("error_description") || refused}.`); this.cancelSignIn(); return; }
      const code = incoming.searchParams.get("code");
      // A first sign-in registers the client on the fly; the id comes back with the code.
      const issuedClient = incoming.searchParams.get("client_id") || (clientId !== DYNAMIC_CLIENT ? clientId : "");
      if (!code || !issuedClient) { answer(false, "ChatGPT sent no code back."); this.cancelSignIn(); return; }
      try {
        const tokens = await this.exchange({ grant_type: "authorization_code", client_id: issuedClient, code, redirect_uri: redirectUri, code_verifier: verifier });
        const claims = jwtPayload(tokens.id_token) || {};
        if (claims.nonce && claims.nonce !== nonce) throw new Error("the identity token is not the one tapp asked for");
        this.write({ client_id: issuedClient, ...this.keep(tokens), email: String(claims.email || ""), sub: String(claims.sub || ""), since: new Date().toISOString() });
        answer(true);
      } catch (error) {
        answer(false, error.message);
      } finally {
        this.cancelSignIn();
      }
    });
    return { url };
  }

  keep(tokens) {
    return {
      access_token: String(tokens.access_token || ""),
      refresh_token: String(tokens.refresh_token || ""),
      id_token: String(tokens.id_token || ""),
      expires_at: this.now() + Math.max(60, Number(tokens.expires_in) || 3600) * 1000,
    };
  }

  async exchange(form) {
    const response = await this.fetch(this.endpoints.token, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
    const text = await response.text();
    if (!response.ok) throw new Error(`ChatGPT refused the token request (HTTP ${response.status}): ${text.slice(0, 200)}`);
    return JSON.parse(text);
  }

  /** A token good for a call now — refreshed first when it is about to expire. */
  async accessToken() {
    const saved = this.read();
    if (!saved) throw new Error("Not signed in with ChatGPT.");
    if (saved.access_token && Number(saved.expires_at) - this.now() > REFRESH_AHEAD_MS) return saved.access_token;
    if (!saved.refresh_token) throw new Error("The ChatGPT sign-in has expired. Sign in again.");
    let tokens;
    try { tokens = await this.exchange({ grant_type: "refresh_token", client_id: saved.client_id, refresh_token: saved.refresh_token }); }
    catch (error) { throw new Error(`The ChatGPT sign-in could not be renewed — sign in again. (${error.message})`); }
    // The refresh token rotates: the one that came back is the one that works next time.
    this.write({ ...saved, ...this.keep({ ...tokens, id_token: tokens.id_token || saved.id_token, refresh_token: tokens.refresh_token || saved.refresh_token }) });
    return String(tokens.access_token || "");
  }

  async api(pathname, init = {}) {
    const token = await this.accessToken();
    return this.fetch(`${this.endpoints.api}${pathname}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  }

  /** The models the plan offers this app, listable ones only, as `{ slug, name }`. */
  async listModels() {
    const response = await this.api("/models");
    if (!response.ok) throw new Error(`ChatGPT would not list models (HTTP ${response.status})`);
    const data = await response.json();
    const rows = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
    return rows.filter((m) => !m.visibility || m.visibility === "list").map((m) => ({ slug: String(m.slug || m.id || ""), name: String(m.display_name || m.slug || m.id || "") })).filter((m) => m.slug);
  }

  /** The model tapp uses: the one chosen, else the first the plan lists. Remembered. */
  async model() {
    const saved = this.read();
    if (saved?.model) return saved.model;
    const models = await this.listModels();
    const pick = models.find((m) => /gpt-5/i.test(m.slug)) || models[0];
    if (!pick) throw new Error("The ChatGPT plan lists no model this app may use.");
    this.write({ ...this.read(), model: pick.slug });
    return pick.slug;
  }

  /**
   * One Responses API call, the way the plan allows it: stored nowhere, streamed, with the
   * instructions as the developer message and the history inside `input`. Resolves with the
   * text once `response.completed` arrives; anything short of that is an error, not an answer.
   */
  async respond({ system = "", userText = "", images = [], model = "" } = {}) {
    const content = [{ type: "input_text", text: String(userText) }];
    for (const image of images) content.push({ type: "input_image", image_url: `data:${image.mimeType || "image/png"};base64,${image.data}` });
    const body = { model: model || await this.model(), store: false, stream: true, ...(system ? { instructions: String(system) } : {}), input: [{ role: "user", content }] };
    const response = await this.api("/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`ChatGPT answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    let text = "";
    let completed = false;
    let failure = "";
    for await (const event of sseEvents(response.body)) {
      if (event.type === "response.output_text.delta") text += String(event.delta || "");
      else if (event.type === "response.completed") { completed = true; if (!text) text = outputText(event.response); }
      else if (event.type === "response.failed" || event.type === "error") failure = String(event.error?.message || event.message || event.type);
    }
    if (!completed) throw new Error(failure ? `ChatGPT did not complete the answer: ${failure}` : "ChatGPT did not complete the answer.");
    return { text };
  }
}

function outputText(response) {
  const out = [];
  for (const item of response?.output || []) for (const part of item?.content || []) if (part?.type === "output_text") out.push(String(part.text || ""));
  return out.join("\n");
}

/** Server-sent events → the JSON each `data:` line carries. */
export async function* sseEvents(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let cut;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
      if (!data || data === "[DONE]") continue;
      try { yield JSON.parse(data); } catch { /* not an event */ }
    }
  }
}
