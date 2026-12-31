import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import dns from "node:dns/promises";
import { mock } from "node:test";

import { alertForChange, alertMessage, deliverAlert, AlertStore, brandAlertMessage } from "../mcp-server/src/alerts.js";

const passing = { passed: true, at: "2026-10-25T10:00:00Z", executed: 7, total: 7 };
const failing = { passed: false, at: "2026-10-25T11:00:00Z", executed: 3, total: 7 };

test("the news is the change, not the state", () => {
  assert.equal(alertForChange({ previous: passing, current: failing }), "broke");
  assert.equal(alertForChange({ previous: failing, current: passing }), "recovered");
  // A journey that has been failing for a week does not deserve a message every day.
  assert.equal(alertForChange({ previous: failing, current: { ...failing, at: "2026-10-26T11:00:00Z" } }), null);
  assert.equal(alertForChange({ previous: passing, current: { ...passing, at: "2026-10-26T10:00:00Z" } }), null);
  // A first run has changed nothing; it has only started.
  assert.equal(alertForChange({ previous: null, current: failing }), null);
  assert.equal(alertForChange({ previous: passing, current: null }), null);
});

test("the message says what happened in words a person can act on", () => {
  const broke = alertMessage({ kind: "broke", journey: "Coach books a session", status: failing, origin: "https://app.runtapp.com/" });
  assert.match(broke.text, /stopped working/);
  assert.match(broke.text, /Coach books a session/);
  assert.match(broke.text, /3 of 7 steps/);
  assert.match(broke.text, /https:\/\/app\.runtapp\.com\/#tests/);
  assert.equal(broke.state, "failing");
  const back = alertMessage({ kind: "recovered", journey: "Coach books a session", status: passing, origin: "" });
  assert.match(back.text, /working again/);
  assert.equal(back.state, "passing");
});

test("a webhook is posted once, as JSON both Slack and Discord understand", async () => {
  const sent = [];
  const send = async (url, options) => { sent.push({ url, body: JSON.parse(options.body) }); return { status: 200, body: "ok" }; };
  const result = await deliverAlert({ webhook: "https://hooks.slack.com/services/abc", message: alertMessage({ kind: "broke", journey: "J", status: failing }), send });
  assert.deepEqual(result, { delivered: true, status: 200 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.text, sent[0].body.content, "Slack reads text, Discord reads content");
  assert.equal(sent[0].body.state, "failing");
});

test("a webhook that cannot be posted to says why, and never reaches this machine", async () => {
  const never = async () => { throw new Error("send should not have been called"); };
  for (const [webhook, reason] of [
    ["", /no webhook/],
    ["not a url", /not a URL/],
    ["http://hooks.slack.com/x", /must be https/],
    ["https://localhost/hook", /public address/],
    ["https://127.0.0.1/hook", /public address/],
    ["https://192.168.1.10/hook", /public address/],
    ["https://nas.local/hook", /public address/],
  ]) {
    const result = await deliverAlert({ webhook, message: { text: "x" }, send: never });
    assert.equal(result.delivered, false, `${webhook || "(empty)"} must not be posted to`);
    assert.match(result.reason, reason);
  }
  const refused = await deliverAlert({ webhook: "https://example.test/hook", message: { text: "x" }, send: async () => ({ status: 404, body: "no" }) });
  assert.equal(refused.delivered, false);
  assert.match(refused.reason, /answered 404/);
});

test("the stored URL is write-only: the owner is told where it points, never what it is", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tapp-alerts-"));
  const id = "a".repeat(24);
  const store = AlertStore.forAccount(root, id);
  assert.deepEqual(store.summary(), { configured: false, host: null, updatedAt: null, lastDelivery: null, email: true });
  store.write({ email: false });
  assert.equal(store.summary().email, false, "email is theirs to switch off");
  store.write({ webhook: "https://hooks.slack.com/services/T000/B000/XXXXSECRETXXXX" });
  const summary = store.summary();
  assert.equal(summary.configured, true);
  assert.equal(summary.host, "hooks.slack.com");
  assert.doesNotMatch(JSON.stringify(summary), /XXXXSECRETXXXX/, "the URL itself never leaves the store");
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  assert.throws(() => AlertStore.forAccount(root, "../x"), /account id/);
});

test("a brand's surface that stopped answering is told in plain words, with the reason and where to look (ADR-0013)", () => {
  const broke = brandAlertMessage({ kind: "broke", brand: "Acme Bakery", surface: { kind: "app-store", label: "App Store", handle: "id123", note: "No listing with that id in Apple's catalog." }, origin: "https://app.runtapp.com/" });
  assert.equal(broke.text, "❌ “Acme Bakery”: App Store id123 stopped answering — No listing with that id in Apple's catalog. https://app.runtapp.com/#tests");
  assert.equal(broke.state, "broke");
  const back = brandAlertMessage({ kind: "recovered", brand: "Acme Bakery", surface: { kind: "website", label: "Website", handle: "acme.test", note: "Reachable: Acme Bakery" } });
  assert.equal(back.text, "✅ “Acme Bakery”: Website is answering again — Reachable: Acme Bakery.");
  assert.equal(back.surface, "Website", "the website is named without its handle");
});

// TM-1552: on runtapp.com the webhook is a URL a signed-in stranger chooses and the server posts
// to. These go through the real publicRequest guard, not a stub, because the guard is the fix.
test("a webhook never reaches this machine's private network, however the address is written (TM-1552)", async () => {
  for (const webhook of [
    "https://172.16.5.5/hook",        // private, missed by the old spelling check
    "https://100.100.1.1/hook",       // the Tailscale range RSL's other machines sit on
    "https://2130706433/hook",        // 127.0.0.1 written as one number
    "https://0x7f.1/hook",            // 127.0.0.1 written in hex
    "https://[::1]/hook",
    "https://hooks.example.com:8443/hook", // public name, non-standard port
  ]) {
    const result = await deliverAlert({ webhook, message: { text: "x" }, timeoutMs: 2000 });
    assert.equal(result.delivered, false, `${webhook} must not be posted to`);
    assert.match(result.reason, /public address/, webhook);
  }
});

test("a public-looking name that resolves inward is refused, and the reason does not say where it pointed (TM-1552)", async () => {
  const lookup = mock.method(dns, "lookup", async () => [{ address: "10.0.0.7", family: 4 }]);
  try {
    const result = await deliverAlert({ webhook: "https://hooks.attacker.example/hook", message: { text: "x" }, timeoutMs: 2000 });
    assert.equal(result.delivered, false);
    assert.equal(result.reason, "a webhook must be a public address");
    assert.doesNotMatch(result.reason, /10\.0\.0\.7/);
    assert.equal(lookup.mock.callCount(), 1);
  } finally { lookup.mock.restore(); }
});

test("a redirect is the answer, never followed (TM-1552)", async () => {
  const result = await deliverAlert({ webhook: "https://hooks.example.com/hook", message: { text: "x" }, send: async () => ({ status: 302, body: "" }) });
  assert.equal(result.delivered, false);
  assert.match(result.reason, /answered 302/);
});
