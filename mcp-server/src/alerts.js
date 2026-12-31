// Telling someone their journey stopped working, without tapp sending email.
//
// A monitoring product that only shows you a failure when you happen to open the page is not one.
// tapp has no mail provider by design (see ADR-0009 slice 2b), so the way out is a webhook: the
// owner pastes a URL — Slack and Discord both give you one, and so does anything else that can
// receive a POST — and tapp posts to it when a journey changes state.
//
// Only on a CHANGE. A journey that has been failing for a week does not deserve a message every
// day; what is news is "this used to pass and now it does not", and "it is working again".
import fs from "node:fs";
import path from "node:path";
import { publicRequest } from "./public-network.js";

export const ALERT_EVENTS = Object.freeze(["broke", "recovered"]);

/** Did this result change anything worth telling someone about? */
/** A brand's surface that stopped answering, or is answering again (ADR-0013). */
export function brandAlertMessage({ kind, brand, surface, origin = "" }) {
  const where = origin ? `${origin.replace(/\/$/, "")}/#tests` : "";
  const name = `${surface.label}${surface.handle && surface.kind !== "website" ? ` ${surface.handle}` : ""}`;
  const reason = String(surface.note || "").trim().replace(/\.$/, "");
  if (kind === "broke") {
    return { text: `❌ “${brand}”: ${name} stopped answering — ${reason || "it could not be reached"}.${where ? ` ${where}` : ""}`, brand, surface: name, state: "broke", at: new Date().toISOString() };
  }
  return { text: `✅ “${brand}”: ${name} is answering again${reason ? ` — ${reason}` : ""}.${where ? ` ${where}` : ""}`, brand, surface: name, state: "recovered", at: new Date().toISOString() };
}

export function alertForChange({ previous, current }) {
  if (!current) return null;
  // A journey's first run is not news: nothing has changed yet, it has only started.
  if (!previous) return null;
  if (previous.passed === current.passed) return null;
  return current.passed ? "recovered" : "broke";
}

/** What the message says. Plain words, and never a credential — a journey holds none. */
export function alertMessage({ kind, journey, status, origin = "" }) {
  const where = origin ? `${origin.replace(/\/$/, "")}/#tests` : "";
  if (kind === "broke") {
    const detail = status.failure?.text ? ` ${status.failure.text}` : status.total ? ` It got ${status.executed} of ${status.total} steps in.` : "";
    return {
      text: `❌ “${journey}” stopped working.${detail}${where ? ` See it: ${where}` : ""}`,
      journey, state: "failing", at: status.at, executed: status.executed, total: status.total,
    };
  }
  return {
    text: `✅ “${journey}” is working again.${where ? ` ${where}` : ""}`,
    journey, state: "passing", at: status.at, executed: status.executed, total: status.total,
  };
}

/**
 * Post one message. Slack and Discord both accept a JSON body with `text`/`content`, so send
 * both keys and let the receiver pick; anything else gets the whole thing as JSON anyway.
 */
// The webhook is a URL an account types, and the server posts to it, so it is the one place a
// signed-in stranger chooses where this machine connects. Checking the spelling of the hostname
// is not enough: a name can resolve to 127.0.0.1, 172.16/12 or the Tailscale range, a numeric
// form like 2130706433 is loopback, and a public URL can redirect inward. So the post goes through
// publicRequest (public-network.js), the same guard every hosted outbound call uses: the name is
// resolved once, refused unless every address is public, the socket is pinned to that address,
// and a redirect is never followed (a 30x is reported as the answer). Alerts only exist on a
// hosted Studio — accounts do — so there is no local case that needs the private network.
let defaultSend = publicRequest;
/** Tests swap the sender (the Studio's own tests cannot reach a real webhook); returns the undo. */
export function useAlertSender(send) {
  const previous = defaultSend;
  defaultSend = send || publicRequest;
  return () => { defaultSend = previous; };
}

export async function deliverAlert({ webhook, message, send = defaultSend, timeoutMs = 8000 }) {
  if (!webhook) return { delivered: false, reason: "no webhook configured" };
  let url;
  try { url = new URL(webhook); } catch { return { delivered: false, reason: "that is not a URL" }; }
  if (url.protocol !== "https:") return { delivered: false, reason: "a webhook must be https" };
  // Refused by spelling first only so the owner gets the plain reason without a DNS lookup;
  // publicRequest is what actually enforces it.
  if (/^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[)/i.test(url.hostname) || /\.(local|localhost|internal)$/i.test(url.hostname)) {
    return { delivered: false, reason: "a webhook must be a public address" };
  }
  try {
    const response = await send(url.href, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: message.text, content: message.text, ...message }),
      timeout: timeoutMs,
    });
    const ok = response.status >= 200 && response.status < 300;
    return ok ? { delivered: true, status: response.status } : { delivered: false, reason: `the webhook answered ${response.status}` };
  } catch (error) {
    const text = String(error?.message || error);
    // Say "not public" in one fixed sentence: echoing the resolver's error would tell the account
    // what the name resolved to, which is the thing this guard exists not to reveal.
    if (/private|reserved|publicly reachable|public HTTPS|ENOTFOUND|EAI_AGAIN/i.test(text)) return { delivered: false, reason: "a webhook must be a public address" };
    if (/timed out/i.test(text)) return { delivered: false, reason: "the webhook did not answer in time" };
    return { delivered: false, reason: "the webhook could not be reached" };
  }
}

/** Where an account's alert settings live: beside its journeys, 0600, no secret but its own URL. */
export class AlertStore {
  constructor({ file }) { this.file = file; }

  static forAccount(accountsRoot, accountId) {
    if (!/^[a-f0-9]{24}$/.test(String(accountId || ""))) throw new Error("Not an account id");
    return new AlertStore({ file: path.join(accountsRoot, "alerts", `${accountId}.json`) });
  }

  read() {
    try { return JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { return { webhook: "", updatedAt: null, lastDelivery: null }; }
  }

  write(settings) {
    const next = { ...this.read(), ...settings, updatedAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file, JSON.stringify(next), { mode: 0o600 });
    return next;
  }

  /** The URL is a secret of sorts — anyone holding it can post into that channel. Show its shape. */
  summary() {
    const settings = this.read();
    const email = settings.email !== false;
    if (!settings.webhook) return { configured: false, host: null, updatedAt: null, lastDelivery: settings.lastDelivery || null, email };
    let host = "a webhook";
    try { host = new URL(settings.webhook).host; } catch { /* keep the generic word */ }
    return { configured: true, host, updatedAt: settings.updatedAt || null, lastDelivery: settings.lastDelivery || null, email };
  }
}
