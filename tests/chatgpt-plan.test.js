import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { ChatGPTPlan, CHATGPT_SCOPE, CHATGPT_RESOURCE, jwtPayload, sseEvents, callbackPage } from "../mcp-server/src/chatgpt-plan.js";
import { startBrowserProduct } from "../mcp-server/src/browser-product.js";

// A stand-in for auth.openai.com and api.openai.com: registers a client on the fly, hands out
// tokens, rotates refresh tokens, lists models, and streams one Responses answer — recording
// every request so the test can say exactly what tapp sent.
async function fakeOpenAI() {
  // The nonce in the identity token is the one from the authorize request; the pretend browser
  // tells the fake which one tapp asked for, the way OpenAI's server would already know.
  const seen = { token: [], responses: [], models: 0, nonce: "" };
  const idToken = (email) => `h.${Buffer.from(JSON.stringify({ sub: "user_1", email, nonce: seen.nonce })).toString("base64url")}.s`;
  let refreshes = 0;
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const body = await new Promise((resolve) => { let data = ""; request.on("data", (c) => { data += c; }); request.on("end", () => resolve(data)); });
    if (url.pathname === "/token") {
      const form = Object.fromEntries(new URLSearchParams(body));
      seen.token.push(form);
      if (form.grant_type === "authorization_code") {
        if (form.code !== "code-1" || form.client_id !== "oaiapp_issued" || !form.code_verifier) { response.writeHead(400); return response.end(JSON.stringify({ error: "invalid_grant" })); }
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ access_token: "access-1", refresh_token: "refresh-1", id_token: idToken("o@example.test"), token_type: "Bearer", expires_in: 3600, scope: CHATGPT_SCOPE }));
      }
      if (form.grant_type === "refresh_token") {
        refreshes += 1;
        if (form.refresh_token !== `refresh-${refreshes}`) { response.writeHead(400); return response.end(JSON.stringify({ error: "invalid_grant" })); }
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ access_token: `access-${refreshes + 1}`, refresh_token: `refresh-${refreshes + 1}`, token_type: "Bearer", expires_in: 3600 }));
      }
      response.writeHead(400); return response.end("{}");
    }
    const auth = request.headers.authorization || "";
    if (url.pathname === "/v1/models") {
      seen.models += 1;
      if (!/^Bearer access-/.test(auth)) { response.writeHead(401); return response.end("{}"); }
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ models: [{ slug: "gpt-5.4-mini", display_name: "GPT-5.4 mini", visibility: "list" }, { slug: "gpt-5.4", display_name: "GPT-5.4", visibility: "list" }, { slug: "hidden-x", visibility: "hidden" }] }));
    }
    if (url.pathname === "/v1/responses") {
      seen.responses.push({ auth, body: JSON.parse(body) });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('event: response.created\ndata: {"type":"response.created"}\n\n');
      response.write('data: {"type":"response.output_text.delta","delta":"Tap "}\n\n');
      response.write('data: {"type":"response.output_text.delta","delta":"Checkout."}\n\n');
      response.write('data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Tap Checkout."}]}]}}\n\n');
      return response.end();
    }
    response.writeHead(404); response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, seen, endpoints: { authorize: `${base}/authorize`, token: `${base}/token`, api: `${base}/v1` } };
}

// The browser's part: open the address tapp gave, "sign in", and get sent back to the loopback.
async function pretendToSignIn(openai, url, { clientId = "oaiapp_issued", code = "code-1", withState = true } = {}) {
  const asked = new URL(url);
  openai.seen.nonce = asked.searchParams.get("nonce");
  const back = new URL(asked.searchParams.get("redirect_uri"));
  back.searchParams.set("code", code);
  if (withState) back.searchParams.set("state", asked.searchParams.get("state"));
  if (clientId) back.searchParams.set("client_id", clientId);
  const landed = await fetch(back);
  return { status: landed.status, page: await landed.text(), asked };
}

test("the sign-in asks OpenAI the way its docs say, registers tapp on the fly, and keeps the tokens on this machine at 0600", async () => {
  const openai = await fakeOpenAI();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-chatgpt-"));
  try {
    const plan = new ChatGPTPlan({ root, endpoints: openai.endpoints });
    assert.deepEqual(plan.status(), { signedIn: false, email: "", model: "", since: "", pending: null });
    const { url } = await plan.startSignIn();
    assert.equal((await plan.startSignIn()).url, url, "one sign-in at a time; asking again returns the same address");
    assert.ok(plan.status().pending, "the card can show that a sign-in is waiting");
    const asked = new URL(url);
    assert.equal(asked.origin + asked.pathname, openai.endpoints.authorize);
    const q = asked.searchParams;
    assert.equal(q.get("client_id"), "dynamic_agent_client", "the first sign-in registers the app");
    assert.equal(q.get("agent_name_hint"), "tapp");
    assert.match(q.get("ext_agent_host_id"), /^urn:uuid:[0-9a-f-]{36}$/);
    assert.equal(q.get("scope"), CHATGPT_SCOPE);
    assert.equal(q.get("resource"), CHATGPT_RESOURCE);
    assert.equal(q.get("code_challenge_method"), "S256");
    assert.match(q.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+\/callback$/, "a loopback, never localhost");
    assert.ok(q.get("state") && q.get("nonce") && q.get("code_challenge"));

    // A callback that is not the one tapp opened is refused and changes nothing.
    const stranger = await pretendToSignIn(openai, url, { withState: false });
    assert.equal(stranger.status, 400);
    assert.match(stranger.page, /not the one tapp opened/);
    assert.equal(plan.status().signedIn, false);

    const done = await pretendToSignIn(openai, url);
    assert.equal(done.status, 200);
    assert.match(done.page, /Signed in with ChatGPT/);
    assert.equal(openai.seen.token[0].grant_type, "authorization_code");
    assert.equal(openai.seen.token[0].client_id, "oaiapp_issued", "the issued id, not the placeholder");
    assert.equal(openai.seen.token[0].redirect_uri, q.get("redirect_uri"));
    const status = plan.status();
    assert.equal(status.signedIn, true);
    assert.equal(status.email, "o@example.test");
    assert.equal(status.pending, null, "the listener is gone once the sign-in landed");
    assert.equal(fs.statSync(path.join(root, "chatgpt-auth.json")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(root, "chatgpt-host.json")).mode & 0o777, 0o600);
    const saved = JSON.parse(fs.readFileSync(path.join(root, "chatgpt-auth.json"), "utf8"));
    assert.equal(saved.client_id, "oaiapp_issued");
    assert.equal(saved.refresh_token, "refresh-1");

    // The next sign-in uses the issued client and the same host id.
    const second = new URL((await plan.startSignIn()).url);
    assert.equal(second.searchParams.get("client_id"), "oaiapp_issued");
    assert.equal(second.searchParams.get("ext_agent_host_id"), q.get("ext_agent_host_id"));
    plan.cancelSignIn();
    assert.equal(plan.status().pending, null);
  } finally { openai.server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a call goes to the Responses API the way the plan allows — stored nowhere, streamed — and the token is renewed ahead of expiry", async () => {
  const openai = await fakeOpenAI();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-chatgpt-"));
  try {
    let clock = 1_000_000;
    const plan = new ChatGPTPlan({ root, endpoints: openai.endpoints, now: () => clock });
    await pretendToSignIn(openai, (await plan.startSignIn()).url);
    const first = await plan.respond({ system: "You write journeys.", userText: "Buy the blue mug." });
    assert.equal(first.text, "Tap Checkout.");
    assert.equal(openai.seen.models, 1, "the model is chosen once, from what the plan lists");
    assert.equal(plan.status().model, "gpt-5.4-mini", "the first gpt-5 the plan lists, remembered");
    const sent = openai.seen.responses[0];
    assert.equal(sent.auth, "Bearer access-1");
    assert.equal(sent.body.store, false);
    assert.equal(sent.body.stream, true);
    assert.equal(sent.body.model, "gpt-5.4-mini");
    assert.equal(sent.body.instructions, "You write journeys.");
    assert.deepEqual(sent.body.input, [{ role: "user", content: [{ type: "input_text", text: "Buy the blue mug." }] }]);
    assert.equal("max_output_tokens" in sent.body, false, "nothing the preview forbids");

    // Fifty-nine minutes later the token is about to expire: it is renewed first, and the
    // replacement refresh token is the one kept.
    clock += 59.5 * 60 * 1000;
    await plan.respond({ userText: "And the red one.", images: [{ data: "AAAA", mimeType: "image/png" }] });
    assert.equal(openai.seen.token.at(-1).grant_type, "refresh_token");
    assert.equal(openai.seen.token.at(-1).refresh_token, "refresh-1");
    assert.equal(openai.seen.responses[1].auth, "Bearer access-2");
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "chatgpt-auth.json"), "utf8")).refresh_token, "refresh-2", "rotated");
    assert.deepEqual(openai.seen.responses[1].body.input[0].content[1], { type: "input_image", image_url: "data:image/png;base64,AAAA" });

    plan.signOut();
    assert.equal(plan.status().signedIn, false);
    await assert.rejects(plan.respond({ userText: "x" }), /Not signed in with ChatGPT/);
  } finally { openai.server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("small parts: a JWT payload is read and never trusted, SSE blocks become events, the landing page says what happened", async () => {
  assert.deepEqual(jwtPayload(`x.${Buffer.from('{"email":"a@b.c"}').toString("base64url")}.y`), { email: "a@b.c" });
  assert.equal(jwtPayload("nonsense"), null);
  const events = [];
  for await (const event of sseEvents((async function* () { yield 'data: {"type":"a"}\n\n'; yield 'event: x\ndata: {"type":"b"}\n\ndata: [DONE]\n\n'; })())) events.push(event.type);
  assert.deepEqual(events, ["a", "b"]);
  assert.match(callbackPage(true), /close this tab/);
  assert.match(callbackPage(false, "ChatGPT said <no>"), /ChatGPT said &lt;no&gt;/);
});

test("the Studio offers the sign-in to its owner only, shows it on the setup card, and signs out on request", async () => {
  const openai = await fakeOpenAI();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-chatgpt-home-"));
  const previous = process.env.TAPP_HOME;
  process.env.TAPP_HOME = home;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-chatgpt-proj-"));
  fs.writeFileSync(path.join(root, "index.html"), "<h1>x</h1>");
  const product = await startBrowserProduct({ projectDir: root, port: 0, launch: false, chatgptEndpoints: openai.endpoints, doctor: async () => ({ version: "0", node: { ok: true, version: "22" }, python3: { ok: true }, pyyaml: { ok: true }, disk: { level: "ok" }, platforms: { web: { available: true } } }) });
  try {
    assert.equal((await fetch(`${product.origin}/api/engines/chatgpt/sign-in`, { method: "POST" })).status, 401, "a stranger cannot start it");
    const cookie = (await fetch(product.launchUrl, { redirect: "manual" })).headers.get("set-cookie").split(";")[0];
    const session = await (await fetch(`${product.origin}/api/session`, { headers: { cookie } })).json();
    const call = (pathname, init = {}) => fetch(`${product.origin}${pathname}`, { ...init, headers: { cookie, origin: product.origin, "x-tapp-csrf": session.csrfToken, "content-type": "application/json", ...(init.headers || {}) } });
    let setup = await (await call("/api/setup")).json();
    assert.deepEqual(setup.chatgpt, { signedIn: false, email: "", model: "", since: "", pending: null });

    const started = await (await call("/api/engines/chatgpt/sign-in", { method: "POST", body: "{}" })).json();
    assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+\/authorize\?/);
    setup = await (await call("/api/setup")).json();
    assert.equal(setup.chatgpt.pending.url, started.url, "the card can re-offer the link while it waits");
    await pretendToSignIn(openai, started.url);
    setup = await (await call("/api/setup")).json();
    assert.equal(setup.chatgpt.signedIn, true);
    assert.equal(setup.chatgpt.email, "o@example.test");
    assert.equal(fs.statSync(path.join(home, "agent", "chatgpt-auth.json")).mode & 0o777, 0o600, "under TAPP_HOME, beside the machine's other agent state");
    assert.equal((await (await call("/api/engines/chatgpt/sign-in", { method: "POST", body: "{}" })).json()).alreadySignedIn, true);

    assert.equal((await call("/api/engines/chatgpt/sign-in", { method: "DELETE" })).status, 200);
    setup = await (await call("/api/setup")).json();
    assert.equal(setup.chatgpt.signedIn, false);
    assert.equal(fs.existsSync(path.join(home, "agent", "chatgpt-auth.json")), false);
  } finally {
    await product.close();
    openai.server.close();
    if (previous === undefined) delete process.env.TAPP_HOME; else process.env.TAPP_HOME = previous;
  }
});

test("a hosted Studio never offers it", async () => {
  const product = await startBrowserProduct({ port: 0, publicOrigin: "https://app.runtapp.com", publicAccess: true, workspaceRoot: fs.mkdtempSync(path.join(os.tmpdir(), "tapp-chatgpt-ws-")) });
  try {
    const cookie = (await fetch(product.launchUrl, { redirect: "manual" })).headers.get("set-cookie")?.split(";")[0] || "";
    const answer = await fetch(`${product.origin}/api/engines/chatgpt/sign-in`, { method: "POST", headers: { cookie, origin: "https://app.runtapp.com", "content-type": "application/json" }, body: "{}" });
    assert.ok([401, 404].includes(answer.status), `hosted: ${answer.status}`);
  } finally { await product.close(); }
});
