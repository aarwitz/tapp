// A test the owner said yes to: it never cries wolf, and when it speaks it shows the moment.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { flowFromSuggestion, suggestTests } from "../mcp-server/src/suggested-tests.js";
import { keepWorkingMoment, runTestCarefully, runTestOnce, testSlug } from "../mcp-server/src/site-tests.js";
import { flowToYaml, JourneyStore } from "../mcp-server/src/journeys.js";
import { loadFlowFile } from "../mcp-server/src/flow-runtime.js";

const url = "https://firm.example/";
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tapp-site-tests-"));

test("a suggestion becomes a test only if it checks something, here, in steps that exist", () => {
  const make = (steps) => flowFromSuggestion({ name: "People can reach the tax team", steps }, { url, device: "iPhone 13", viewport: "412x844" });
  const { flow } = make([{ open_url: "/tax" }, { tap: { target: "Accept", optional: "true" } }, { login: true }, { assert_exists: "Call us" }]);
  assert.equal(flow.url, "https://firm.example/tax");
  assert.equal(flow.actor, "default", "it signs in, so it needs an account");
  assert.match(make([{ tap: "Contact" }]).error, /never checks anything/);
  assert.match(make([{ open_url: "https://elsewhere.example/" }, { assert_exists: "x" }]).error, /stays on this site/);
  assert.match(make([{ hack: "x" }, { assert_exists: "x" }]).error, /not a step/);
  assert.notEqual(testSlug({ name: "Contact works", url }), testSlug({ name: "Contact works", url: "https://other.example/" }), "two sites may want the same test");
  const dir = temp();
  try {
    const file = path.join(dir, "t.yml");
    fs.writeFileSync(file, flowToYaml(flow));
    const read = loadFlowFile(file);
    assert.deepEqual([read.steps.length, read.device, read.viewport, read.steps[0].tap.target], [3, "iPhone 13", "412x844", "Accept"], "it survives being written down");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("each suggestion is tried before the owner sees it, and one that will not work is dropped", async () => {
  const call = (id, name, steps, extra = {}) => ({ type: "tool_use", id, name: "suggest_test", input: { name, why: "w", steps, ...extra } });
  const good = [{ assert_exists: "Call us" }];
  const replies = [
    [call("1", "Works", good), call("2", "Wrong label", [{ assert_exists: "Cal us" }]), call("3", "Hopeless", [{ assert_exists: "Never" }]), call("4", "Order goes through", good, { needs: "The shop's test card", needs_kind: "test_payment" })],
    [call("5", "Wrong label", good)],
  ];
  const heard = [];
  const messages = [{ role: "user", content: [{ type: "text", text: "…" }] }];
  const ran = [];
  const tests = await suggestTests({
    url, messages, recordedSteps: [{ tap: "Contact" }],
    ask: async () => { heard.push(JSON.stringify(messages.at(-1))); return { content: replies.shift() || [] }; },
    runFlow: async ({ flow, guard }) => {
      ran.push(guard);
      const label = flow.steps[0].assert_exists;
      return label === "Call us" ? { passed: true } : { passed: false, lines: [`OCQA_FLOW_STEP:${JSON.stringify({ index: 1, action: "assert_exists", target: label, status: "fail", detail: "not found" })}`] };
    },
  });
  assert.deepEqual(tests.map((item) => [item.name, item.tried, item.needsKind || ""]), [["Works", true, ""], ["Order goes through", false, "test_payment"], ["Wrong label", true, ""]]);
  assert.match(heard[1], /failed at step 1 \(assert_exists Cal us\)/, "it is told where it failed");
  assert.ok(ran.every((guard) => guard === true), "nothing is sent while trying");
  assert.deepEqual(await suggestTests({ url, messages: [], recordedSteps: [], ask: async () => ({ content: [{ type: "text", text: "Nothing here needs watching." }] }), runFlow: async () => assert.fail() }), [], "none is a fine answer");
});

test("a failure is looked at again before it counts, and what says nothing about the site is not one", async () => {
  const root = temp();
  let n = 0;
  const newDir = () => ({ dir: path.join(root, String(n += 1)) });
  const flow = { name: "t", url, steps: [{ assert_exists: "Call us" }] };
  const failed = { passed: false, executed: 1, total: 1, failed: 1, lines: [`OCQA_FLOW_STEP:${JSON.stringify({ index: 1, action: "assert_exists", target: "Call us", status: "fail", detail: "‘Call us’ not found" })}`] };
  const run = (results, extra = {}) => { const queue = [...results]; return runTestCarefully({ flow, newDir, sleep: async () => {}, runFlow: async () => { const next = queue.shift(); if (next instanceof Error) throw next; return next; }, ...extra }); };
  try {
    const wobble = await run([failed, { passed: true }]);
    assert.deepEqual([wobble.outcome, wobble.attempts], ["passed", 2]);
    const broken = await run([failed, failed, failed]);
    assert.deepEqual([broken.outcome, broken.attempts, broken.failure.text], ["failed", 3, "“Call us” was not on the page."]);
    const down = new Error("page.goto: net::ERR_CONNECTION_REFUSED at https://firm.example/");
    assert.equal((await run([down, down, down])).failure.text, "The page did not open.", "a site that is down is the news, not a silent gap");
    assert.equal((await run([down, down, down], { online: async () => false })).outcome, "unknown", "unless it is tapp that is offline");
    assert.equal((await run([1, 2, 3].map(() => new Error("browserType.launch: no space left")))).outcome, "unknown");
    assert.equal((await run([1, 2, 3].map(() => ({ passed: false, blocked: { message: "A robot check." } })))).outcome, "unknown");
    assert.equal((await run([failed, { passed: true }], { allowSend: true })).attempts, 1, "a test that really sends something is not sent again to be sure");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("when it breaks, the moment is shown beside the same moment when it worked", async () => {
  let label = "Visit payment portal";
  const server = http.createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(`<h1>Bills</h1><div style="height:1500px"></div><button onclick="document.body.append('Paid here')">${label}</button>`); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const root = temp();
  const flow = { name: "Clients can pay", platform: "web", url: `http://127.0.0.1:${server.address().port}/`, timeoutMs: 1200, steps: [{ assert_exists: "Bills" }, { tap: "Visit payment portal" }, { assert_exists: "Paid here" }] };
  try {
    const good = path.join(root, "good");
    assert.equal((await runTestOnce({ flow, dir: good })).outcome, "passed");
    assert.ok(fs.existsSync(path.join(good, "moment-3.jpg")));
    label = "Coming soon";
    const bad = path.join(root, "bad");
    const run = await runTestOnce({ flow, dir: bad });
    assert.deepEqual([run.outcome, run.failure.step, run.failure.doing, run.failure.text, run.failure.moment], ["failed", 2, "Press “Visit payment portal”", "“Visit payment portal” was not there to press.", "failed-moment.jpg"]);
    assert.equal(keepWorkingMoment({ failure: run.failure, flow, goodDir: good, dir: bad }), "when-it-worked.jpg");
    assert.deepEqual(fs.readFileSync(path.join(bad, "when-it-worked.jpg")), fs.readFileSync(path.join(good, "moment-1.jpg")), "for something to press, the screen just before it");
  } finally { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("tapp stopping itself is a question for the owner, never news that the site broke", async () => {
  const root = temp();
  let n = 0;
  const held = { passed: false, lines: [`OCQA_FLOW_STEP:${JSON.stringify({ index: 1, action: "tap", target: "Send", status: "fail", detail: "stopped before ‘Send’: it would send something for real, and this test is not allowed to" })}`] };
  try {
    const run = await runTestCarefully({ flow: { name: "t", url, steps: [{ tap: "Send" }] }, newDir: () => ({ dir: path.join(root, String(n += 1)) }), sleep: async () => assert.fail("no point trying again"), runFlow: async () => held });
    assert.deepEqual([run.outcome, run.attempts, run.failure], ["needs-yes", 1, undefined]);
    assert.match(run.note, /“Send”.*needs your yes/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("checks kept before there was a switch stay on; the ones tapp saved by itself do not", () => {
  const root = temp();
  try {
    const store = new JourneyStore({ root });
    const keep = (name, steps) => { const flow = { name, url: "https://www.firm.example/", steps }; store.keep({ flow, yaml: flowToYaml(flow) }); };
    keep("People can book", [{ tap: "Book" }]);
    keep("www.firm.example — Home to Prices", [{ wait_for: "Home" }, { tap: "Prices" }]);
    keep("firm.example — Maya", [{ tap: "Prices" }]);
    assert.deepEqual(Object.fromEntries(store.list().map((item) => [item.name, item.on])), { "People can book": true, "www.firm.example — Home to Prices": true, "firm.example — Maya": false });
    store.saveSettings("people-can-book", { on: false });
    assert.equal(store.list().find((item) => item.name === "People can book").on, false, "and turning one off sticks");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the record of a test remembers when it last worked", () => {
  const root = temp();
  try {
    const store = new JourneyStore({ root });
    const flow = { name: "Contact works", url, steps: [{ assert_exists: "x" }] };
    const { slug } = store.keep({ flow, yaml: flowToYaml(flow), slug: testSlug(flow) });
    store.saveSettings(slug, { on: true, why: "They would lose enquiries." });
    store.recordRun(slug, { passed: true, captureId: "good" });
    store.recordRun(slug, { passed: false, captureId: "bad1", failure: { text: "gone" } });
    const status = store.recordRun(slug, { passed: false, captureId: "bad2", failure: { text: "gone" } });
    assert.equal(status.good.captureId, "good");
    assert.deepEqual(status.history, [1, 0, 0]);
    assert.deepEqual([store.list()[0].on, store.list()[0].why], [true, "They would lose enquiries."]);
    store.forget(slug);
    assert.deepEqual([store.list(), store.settings(slug)], [[], { on: false }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
