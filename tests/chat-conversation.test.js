// TM-1491: tapp reads what a website's chat assistant actually answered. On a fitness marketplace two runs
// asked the site's assistant questions and judged replies they could not read; the reply streamed
// in 17 s later, inside a panel of plain <div>s.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readConversations, waitForConversationToSettle, conversationSummary } from "../mcp-server/src/chat-conversation.js";

const browserTest = { skip: process.env.TAPP_SKIP_REAL_BROWSER_TESTS === "1", timeout: 90_000 };
async function playwrightOrSkip(t) {
  try { const { chromium } = await import("playwright"); if (chromium) return chromium; } catch { /* fallthrough */ }
  t.skip("playwright not installed");
  return null;
}

// A chat widget as sites ship them: a custom element with a shadow root, messages in <div>s in a
// list that scrolls, a typing indicator, and a reply streamed in a word at a time.
const WIDGET = `
<script>
customElements.define("help-chat", class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = '<div class="chat-panel" style="position:fixed;right:16px;bottom:16px;width:340px;height:260px;display:flex;flex-direction:column">'
      + '<div class="msgs" style="flex:1;overflow:auto"><div class="bubble">Hi, I\\'m Robin, the assistant. Ask me anything.</div>'
      + '<div style="height:600px"></div><div class="bubble">Opening hours are 9 to 6.</div></div>'
      + '<div class="typing" style="display:none">…</div>'
      + '<input placeholder="Type a message"><button aria-label="Send">Send</button></div>';
    const msgs = root.querySelector(".msgs"), input = root.querySelector("input"), typing = root.querySelector(".typing");
    root.querySelector("button").addEventListener("click", () => {
      const q = document.createElement("div"); q.className = "bubble mine"; q.textContent = input.value; msgs.append(q); input.value = "";
      typing.style.display = "block";
      setTimeout(() => {
        typing.style.display = "none";
        const a = document.createElement("div"); a.className = "bubble"; msgs.append(a);
        const words = "Sorry, I am out of credits right now. Please try again later.".split(" ");
        let i = 0; const t = setInterval(() => { a.textContent += (i ? " " : "") + words[i++]; if (i === words.length) clearInterval(t); }, 60);
      }, 3000);
    });
  }
});
</script><help-chat></help-chat>`;

function serve() {
  const pages = {
    "/": `<!doctype html><title>Shop</title><body><h1>Shop</h1><a href="#x">Prices</a>${WIDGET}</body>`,
    "/framed": `<!doctype html><title>Shop</title><body><h1>Shop</h1><iframe src="/widget" style="position:fixed;right:0;bottom:0;width:380px;height:300px;border:0"></iframe></body>`,
    "/widget": `<!doctype html><body>${WIDGET}</body>`,
    "/search": `<!doctype html><title>Find</title><body><h1>Find a coach</h1><input placeholder="Search by zip code"><p>Results appear here.</p></body>`,
  };
  const server = http.createServer((req, res) => {
    const html = pages[new URL(req.url, "http://x").pathname];
    res.writeHead(html ? 200 : 404, { "content-type": "text/html" });
    res.end(html || "nope");
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

test("a chat widget's whole conversation is read, including what is scrolled out of view, and a streamed reply is waited for", browserTest, async (t) => {
  const chromium = await playwrightOrSkip(t);
  if (!chromium) return;
  const server = await serve();
  const browser = await chromium.launch();
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const path of ["/", "/framed"]) {
      const page = await browser.newPage();
      await page.goto(base + path);
      const before = await readConversations(page);
      assert.equal(before.length, 1, `one conversation on ${path}`);
      assert.match(before[0].text, /Robin, the assistant/);
      assert.match(before[0].text, /Opening hours are 9 to 6/, "text scrolled out of view is still read");
      const frame = path === "/framed" ? page.frames()[1] : page;
      await frame.locator("help-chat input").fill("Can I book on Sunday?");
      await frame.locator("help-chat button").click();
      const settled = await waitForConversationToSettle(page, before.map((c) => c.text).join("\n\f\n"), { quietMs: 800 });
      assert.equal(settled.replied, true);
      assert.ok(settled.waitedMs >= 3000, "waited through the typing indicator");
      const summary = conversationSummary(settled.conversations);
      assert.match(summary.text, /Can I book on Sunday\?\nSorry, I am out of credits right now\. Please try again later\./, `the whole streamed reply on ${path}`);
      await page.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
});

test("a tap that has nothing to do with the chat does not wait for a reply, and a search box is not a chat", browserTest, async (t) => {
  const chromium = await playwrightOrSkip(t);
  if (!chromium) return;
  const server = await serve();
  const browser = await chromium.launch();
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const page = await browser.newPage();
    await page.goto(base + "/");
    const { actOnWebPage, webSessionSnapshot } = await import("../mcp-server/src/web-session.js");
    const started = Date.now();
    const result = await actOnWebPage(page, { action: "tap", id: "Prices" });
    assert.equal(result.status, "ok");
    assert.equal(result.replyWait, undefined);
    assert.ok(Date.now() - started < 4000, "returned without waiting out a reply");
    const snap = await webSessionSnapshot(page);
    assert.match(snap.conversation.text, /Robin, the assistant/, "the session's look carries the conversation");

    await page.goto(base + "/search");
    assert.deepEqual(await readConversations(page), []);
    assert.equal((await webSessionSnapshot(page)).conversation, undefined);
  } finally {
    await browser.close();
    server.close();
  }
});
