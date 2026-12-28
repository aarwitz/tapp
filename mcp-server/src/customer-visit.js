// Hosted Customer Visit Runner (Anthropic Messages API + Playwright + Live Avatar Cursor).
//
// Runs a bounded, strictly-scoped live customer visit directly from the Studio server using
// ANTHROPIC_API_KEY — no local CLI binary required. Streams clean JPEG frames plus normalized
// pointer coordinates on clicks/typing so Studio renders a smooth native cursor overlay on the
// device stage, and records honest 3-layer findings.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { chromium } from "playwright";
import { webBrowserLaunchOptions, launchWebBrowser } from "./web-explorer.js";
import { firstVisibleWebLocator, webSessionSnapshot } from "./web-session.js";
import { attachSessionDiagnostics, drainSessionDiagnostics } from "./web-inspect.js";
import { appendFeedbackCheckpoint, customerPortraitAvatar } from "./personas.js";
import { describeTapEffects, sameSite, watchTapEffects } from "./web-tap-effects.js";

async function finalizeVisitVideo(videoHandle, context, captureDir) {
  if (!videoHandle || !captureDir) {
    await context?.close().catch(() => {});
    return null;
  }
  await context.close().catch(() => {});
  let rawPath = null;
  try { rawPath = await videoHandle.path(); } catch { return null; }
  if (!rawPath || !fs.existsSync(rawPath)) return null;
  const outMp4 = path.join(captureDir, "exploration.mp4");
  const outWebm = path.join(captureDir, "exploration.webm");
  // Transcode Playwright's .webm into a universally playable H.264 MP4 (faststart) when ffmpeg is
  // installed; otherwise keep the .webm cleanly under the standard capture filename.
  const transcoded = await new Promise((resolve) => {
    execFile(
      "ffmpeg",
      ["-y", "-i", rawPath, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-preset", "veryfast", "-crf", "24", "-an", outMp4],
      { timeout: 25_000 },
      (err) => resolve(!err && fs.existsSync(outMp4) && fs.statSync(outMp4).size > 0),
    );
  });
  if (transcoded) {
    try { if (rawPath !== outMp4) fs.rmSync(rawPath, { force: true }); } catch {}
    return "exploration.mp4";
  }
  try {
    if (rawPath !== outWebm) fs.renameSync(rawPath, outWebm);
    if (fs.existsSync(outWebm) && fs.statSync(outWebm).size > 0) return "exploration.webm";
  } catch { /* best-effort */ }
  return null;
}

function portraitSvgDataUri(seed = "", idx = 0) {
  return customerPortraitAvatar(seed, idx);
}

const MUTATING_CONTROL_RE = /\b(place order|pay now|complete purchase|purchase now|confirm booking|complete order|checkout now|submit payment|charge card|delete account|remove account|cancel subscription)\b/i;

const CUSTOMER_TOOLS = [
  {
    name: "tap",
    description: "Click a visible link, button, chip, or tab by its visible label or aria-label. Use to dismiss pop-ups/modals, click CTAs, open menus, select filters, or navigate pages.",
    input_schema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Visible text or label of the button/link to tap" },
        why: { type: "string", description: "Brief plain-English note on what you are checking" },
      },
      required: ["target"],
    },
  },
  {
    name: "type",
    description: "Type safe, non-sensitive text into a visible input field (like a search bar, zip code, or filter) by its label or placeholder.",
    input_schema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Label or placeholder of the input field (e.g. 'Zip code', 'Search')" },
        text: { type: "string", description: "Text to type into the field (use realistic non-sensitive values like '10001' or 'weight loss')" },
        submit: { type: "boolean", description: "Press Enter after typing (default false)" },
        why: { type: "string", description: "Brief plain-English note on what you are trying" },
      },
      required: ["target", "text"],
    },
  },
  {
    name: "tap_xy",
    description: "Click a specific viewport (x, y) coordinate seen in the screenshot. Use when a modal/ad/tutorial close icon ('×', unlabeled SVG), backdrop, or cross-origin widget cannot be targeted by text.",
    input_schema: {
      type: "object",
      properties: {
        x: { type: "number", description: "Viewport X coordinate in pixels" },
        y: { type: "number", description: "Viewport Y coordinate in pixels" },
        why: { type: "string", description: "Brief plain-English note on what you are clicking" },
      },
      required: ["x", "y"],
    },
  },
  {
    name: "press_key",
    description: "Press a keyboard key such as 'Escape' (to dismiss a popup/modal/overlay), 'Enter', or 'Tab'.",
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Key name: 'Escape', 'Enter', 'Tab', 'ArrowDown', etc." },
        why: { type: "string", description: "Brief plain-English note on why you are pressing it" },
      },
      required: ["key"],
    },
  },
  {
    name: "open_url",
    description: "Open a same-origin path or URL on this site (e.g. '/pricing' or '/').",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Path or same-origin URL" },
      },
      required: ["url"],
    },
  },
  {
    name: "scroll",
    description: "Scroll the page down or up to read below the fold.",
    input_schema: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["down", "up"] },
      },
      required: ["direction"],
    },
  },
  {
    name: "read_text",
    description: "Read the visible prose, pricing, headings, and copy on the current page (optionally filtered by query).",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional substring filter" },
      },
    },
  },
  {
    name: "record_finding",
    description: "Record one concrete finding immediately so it appears in the 3-layer report.",
    input_schema: {
      type: "object",
      properties: {
        layer: { type: "string", enum: ["bug", "friction", "taste"], description: "bug = actually broken, friction = confusing/hard to use, taste = growth/conversion/positioning idea" },
        severity: { type: "string", enum: ["high", "medium", "low"] },
        title: { type: "string", description: "Short plain-English headline" },
        detail: { type: "string", description: "What happened and why it matters to a user" },
        evidence: { type: "string", description: "Exact URL, HTTP status, console error, or visible copy observed" },
        recommendation: { type: "string", description: "Concrete fix or improvement" },
      },
      required: ["layer", "title", "detail", "recommendation"],
    },
  },
  {
    name: "finish",
    description: "Finish the visit and deliver a concise plain-English summary for the site owner.",
    input_schema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Plain-English 2-4 sentence takeaway of what stood out most" },
      },
      required: ["summary"],
    },
  },
];

function compactTreeText(snapshot) {
  const vp = snapshot?.viewport ? `${snapshot.viewport.width}x${snapshot.viewport.height}` : "";
  const overlay = snapshot?.activeOverlay;
  const lines = [`Screen: ${snapshot?.screenTitle || "Unknown"} (${snapshot?.url || ""})${vp ? ` [viewport ${vp}]` : ""}`];
  if (overlay) {
    const ovControls = (overlay.controls || []).map((c) => `[${c.role}] ${c.label} @(${c.cx},${c.cy})`).join(" | ");
    lines.push(`⚠️ ACTIVE MODAL / POPUP BLOCKING PAGE: "${overlay.title}"`);
    if (ovControls) lines.push(`Modal controls (interact with these first, or press Escape / tap_xy on close icon): ${ovControls}`);
  }
  const all = snapshot?.elements || [];
  const visiblePool = overlay ? all.filter((e) => e.inOverlay || e.inIframe || !e.occluded) : all;
  const els = visiblePool.slice(0, 45).map((e) => {
    const label = String(e.label || e.text || e.id || "").trim();
    const tag = e.inIframe ? `${e.role || "el"}:iframe` : (e.role || e.type || "el");
    return label ? `[${tag}] ${label}` : "";
  }).filter(Boolean);
  lines.push(`Hittable controls (${els.length}/${visiblePool.length}${all.length !== visiblePool.length ? `, ${all.length - visiblePool.length} occluded behind modal` : ""}): ${els.join(" | ")}`);
  return lines.join("\n");
}

const DEFAULT_VISIT_MODEL = "claude-opus-5-5";
const FALLBACK_VISIT_MODELS = ["claude-sonnet-4-5", "claude-haiku-4-5-20251001"];

function shortCustomerName(rawName = "") {
  const cleaned = String(rawName || "Visitor")
    .split(/[—(]/)[0]
    .replace(/\s+on\s+(?:iphone|android|mobile|phone|desktop)\b.*$/i, "")
    .trim();
  if (!cleaned) return "Visitor";
  if (cleaned.length <= 22) return cleaned;
  const words = cleaned.split(/\s+/);
  let out = "";
  for (const w of words) {
    if (out && out.length + 1 + w.length > 22) break;
    out = out ? `${out} ${w}` : w;
  }
  return out || cleaned.slice(0, 22);
}

function pruneOlderScreenshots(messages, keepLast = 2) {
  let seenImages = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i]?.content;
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const part = content[j];
      if (part?.type === "image") {
        seenImages += 1;
        if (seenImages > keepLast) content[j] = { type: "text", text: "[earlier screenshot omitted]" };
      } else if (part?.type === "tool_result" && Array.isArray(part.content)) {
        for (let k = part.content.length - 1; k >= 0; k--) {
          if (part.content[k]?.type === "image") {
            seenImages += 1;
            if (seenImages > keepLast) part.content[k] = { type: "text", text: "[earlier screenshot omitted]" };
          }
        }
      }
    }
  }
}

async function callAnthropicMessagesOnce({ apiKey, model, system, messages, tools, fetchImpl = fetch }) {
  const cachedTools = Array.isArray(tools) && tools.length
    ? tools.map((t, idx) => (idx === tools.length - 1 ? { ...t, cache_control: { type: "ephemeral" } } : t))
    : tools;
  const cachedSystem = typeof system === "string"
    ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }]
    : system;
  const response = await fetchImpl("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      system: cachedSystem,
      tools: cachedTools,
      messages,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data?.error?.message || `Anthropic API answered HTTP ${response.status}`);
    err.statusCode = response.status;
    err.errorType = data?.error?.type || "";
    throw err;
  }
  return { data, model };
}

async function callAnthropicMessages({ apiKey, model, system, messages, tools, fetchImpl = fetch }) {
  const candidates = [model, ...FALLBACK_VISIT_MODELS.filter((m) => m !== model)];
  let lastError = null;
  for (const candidate of candidates) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await callAnthropicMessagesOnce({ apiKey, model: candidate, system, messages, tools, fetchImpl });
      } catch (err) {
        lastError = err;
        const status = Number(err?.statusCode || 0);
        const transient = status === 429 || status === 529 || (status >= 500 && status < 600);
        if (transient && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          continue;
        }
        // If a model alias is unavailable/404 or still rate-limited, try the next fallback model.
        const shouldFallback = status === 404 || status === 403 || transient || /model/i.test(String(err?.message || ""));
        if (shouldFallback) break;
        throw err;
      }
    }
  }
  throw lastError || new Error("Anthropic API request failed");
}

function estimateAnthropicUsd(model = "", usage = {}) {
  const m = String(model || "").toLowerCase();
  const [inRate, outRate] = m.includes("opus") ? [15, 75] : m.includes("haiku") ? [1, 5] : [3, 15];
  const inp = Number(usage.input_tokens || 0);
  const out = Number(usage.output_tokens || 0);
  const cacheRead = Number(usage.cache_read_input_tokens || 0);
  const cacheWrite = Number(usage.cache_creation_input_tokens || 0);
  const usd = ((inp * inRate) + (cacheRead * inRate * 0.1) + (cacheWrite * inRate * 1.25) + (out * outRate)) / 1_000_000;
  return Math.round(usd * 10000) / 10000;
}

function isUnstableDomId(value) {
  const s = String(value || "").trim();
  if (!s) return true;
  if (/^(?:base-ui|radix|headlessui|mui|react-aria|__next|rc_select|downshift|ember|vue)[-_]/i.test(s)) return true;
  if (/^:[a-z0-9]+:$/i.test(s)) return true;
  if (/_R_[a-z0-9]{4,}_/i.test(s) || /^_[a-z0-9]{8,}$/i.test(s)) return true;
  return false;
}

async function resolveStableTargetLabel(loc, rawTarget) {
  if (!isUnstableDomId(rawTarget)) return rawTarget;
  try {
    const label = await loc.evaluate((el) => {
      const aria = el.getAttribute("aria-label") || el.getAttribute("title") || "";
      const txt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      const candidate = (aria || txt).trim();
      return candidate.length >= 2 && candidate.length <= 60 ? candidate : "";
    });
    if (label && !isUnstableDomId(label)) return label;
  } catch { /* best-effort */ }
  return "";
}

async function captureAssertableScreen(page) {
  // Match web-flow.js screenCandidates() priority (visible h1 -> document.title -> pathname) so
  // the auto-saved Flow's final `assert_screen` always validates against the same candidate set.
  try {
    const h1 = page.getByRole("heading", { level: 1 }).first();
    if ((await h1.count()) > 0 && (await h1.isVisible())) {
      const txt = String(await h1.innerText() || "").replace(/\s+/g, " ").trim();
      if (txt) return txt;
    }
  } catch { /* fall back to page title */ }
  try {
    const title = String(await page.title() || "").replace(/\s+/g, " ").trim();
    if (title) return title;
  } catch {}
  try { return new URL(page.url()).pathname || ""; } catch {}
  return "";
}

export async function runHostedCustomerVisit({
  url,
  persona = {},
  apiKey = "",
  model = process.env.TAPP_HOSTED_VISIT_MODEL || DEFAULT_VISIT_MODEL,
  maxTurns = 12,
  allowMutations = false,
  runDir = "",
  captureDir = "",
  onProgress = () => {},
  onFrame = () => {},
  fetchImpl = fetch,
  browserLauncher = null,
} = {}) {
  if (!apiKey) throw new Error("Server ANTHROPIC_API_KEY is not configured for hosted customer visits.");
  const targetOrigin = new URL(url).origin;
  const isPhone = /phone|mobile|ios|android/i.test(`${persona.device || ""} ${persona.name || ""}`);
  const viewport = isPhone ? { width: 412, height: 844 } : { width: 1280, height: 820 };
  const portrait = portraitSvgDataUri(persona.id || persona.name || url, isPhone ? 0 : 1);
  const customer = {
    name: shortCustomerName(persona.name),
    role: isPhone ? "Phone Visitor" : "Desktop Visitor",
    avatarUrl: persona.avatarUrl || portrait.avatarUrl,
    accent: persona.accent || portrait.accent,
  };

  const browser = browserLauncher
    ? await browserLauncher()
    : await launchWebBrowser(chromium, webBrowserLaunchOptions(process.env, {}), process.env, {
      onWait: () => onProgress({ phase: "persona", text: `${customer.name} is waiting for a free browser on this server…` }),
    });
  let turns = 0;
  let finalSummary = "";
  let recordedCount = 0;
  let hadDeterministicAnomaly = false;
  const recordedSteps = [];
  const visitedScreens = [];
  let savedShotCount = 0;
  const tokenUsage = { model, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  let context = null;
  let videoHandle = null;
  let recordingFile = null;
  try {
    if (captureDir) fs.mkdirSync(captureDir, { recursive: true });
    context = await browser.newContext({
      viewport,
      permissions: ["geolocation"],
      geolocation: { latitude: 40.7128, longitude: -74.0060 },
      ...(isPhone ? { isMobile: true, hasTouch: true } : {}),
      ...(captureDir ? { recordVideo: { dir: captureDir, size: viewport } } : {}),
    });
    const page = await context.newPage();
    videoHandle = captureDir && typeof page.video === "function" ? page.video() : null;
    const diagnostics = attachSessionDiagnostics(context, page, targetOrigin);
    const tapEffects = watchTapEffects(page);
    // The site under test is the address given and wherever it redirects to (acme.com → www.acme.com).
    let landedUrl = url;
    const onSite = (href) => sameSite(href, url) || sameSite(href, landedUrl);
    // A person follows a link into its new tab, so the visit does too: another page of this site
    // is opened in the filmed tab, another site is looked at and closed. Returns the words and
    // the picture the model gets; without them it reports the control as doing nothing.
    const followLinkOut = async ({ tap = false } = {}) => {
      const outs = await tapEffects.take({ close: true, screenshot: true, waitMs: tap ? 2_500 : 0 });
      let note = describeTapEffects(outs);
      let image = null;
      const inside = outs.findLast((out) => out.kind === "tab" && !out.closed && /^https?:/i.test(out.url) && onSite(out.url));
      const outside = outs.findLast((out) => out.kind === "tab" && out.external && !onSite(out.url));
      if (inside) {
        await page.goto(inside.url, { waitUntil: "domcontentloaded", timeout: 25_000 }).catch(() => {});
        await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
        await pushFrame("New tab");
        recordedSteps.push({ open_url: inside.url });
        note += "\nYou are now on that page.";
      } else if (outside) {
        image = outside.image;
        if (image) onFrame({ data: image.toString("base64"), mediaType: "image/jpeg", label: `New tab: ${new URL(outside.url).host}` });
        onProgress({ phase: "persona", text: `↗️ That opened ${outside.title || outside.url} in a new tab` });
        note += `\n${image ? "The first image is that new tab; the second is the original page. " : ""}The new tab says: ${outside.text || "(no text)"}\nYou are back on the original page.`;
      } else if (/^https?:/i.test(page.url()) && !onSite(page.url())) {
        note += `${note ? "\n" : ""}The link works and took you to another site (${page.url()}). Use open_url("/") to return to the site you are visiting.`;
      }
      return { note: note ? `\n↗️ ${note}` : "", image };
    };

    const clamp01 = (v) => Math.max(0.02, Math.min(0.98, Number(v) || 0.5));
    const makeCursor = (nx, ny, action, target = "") => ({
      x: Number(clamp01(nx).toFixed(4)),
      y: Number(clamp01(ny).toFixed(4)),
      action,
      target: String(target || "").slice(0, 64),
      customer: { name: customer.name, avatarUrl: customer.avatarUrl, accent: customer.accent },
    });
    const cursorForLocator = async (loc, action, target = "") => {
      try {
        const box = await loc.boundingBox({ timeout: 1500 });
        if (!box || box.width <= 0 || box.height <= 0) return null;
        const vp = page.viewportSize() || viewport;
        return makeCursor((box.x + box.width / 2) / vp.width, (box.y + box.height / 2) / vp.height, action, target);
      } catch {
        return null;
      }
    };
    const cursorForPoint = (px, py, action, target = "") => {
      const vp = page.viewportSize() || viewport;
      return makeCursor(px / vp.width, py / vp.height, action, target);
    };

    let lastFrameSig = "";
    const pushFrame = async (label = "", { cursor = null } = {}) => {
      const buf = await page.screenshot({ type: "jpeg", quality: 72 }).catch(() => null);
      if (!buf) return;
      const sig = `${buf.length}:${buf.subarray(0, 256).toString("base64")}:${buf.subarray(-256).toString("base64")}`;
      const isNewVisual = sig !== lastFrameSig;
      if (!isNewVisual && !cursor) return;
      if (isNewVisual) {
        lastFrameSig = sig;
        if (captureDir && savedShotCount < 16) {
          try {
            savedShotCount += 1;
            const slug = String(label || "screen").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "screen";
            fs.mkdirSync(captureDir, { recursive: true });
            fs.writeFileSync(path.join(captureDir, `state_${savedShotCount}_${slug}.jpg`), buf);
          } catch { /* evidence capture is best-effort */ }
        }
      }
      onFrame({ data: buf.toString("base64"), mediaType: "image/jpeg", label, ...(cursor ? { cursor } : {}) });
    };

    onProgress({ phase: "persona", text: `${persona.avatar || "🛍️"} ${customer.name} opened ${new URL(url).host}…` });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => {});
    landedUrl = page.url();
    await pushFrame("Landing");

    const initialSnap = await webSessionSnapshot(page).catch(() => ({ screenTitle: "", url: page.url(), elements: [] }));
    const initialAnomalies = drainSessionDiagnostics(diagnostics);
    if (initialAnomalies.length) hadDeterministicAnomaly = true;
    const initialShot = await page.screenshot({ type: "jpeg", quality: 60 }).catch(() => null);

    const system = [
      `You are visiting ${url} as a realistic user: "${persona.name || "First-Time Visitor"}" (${isPhone ? "phone" : "desktop"}).`,
      `Goal: ${persona.goal || "Understand what this offers, try the core user journey (search, browse, check pricing/options), and notice anything broken, confusing, or holding people back."}`,
      allowMutations
        ? "This is a local test target; you may interact with all buttons and forms freely."
        : "ACT LIKE A REAL CUSTOMER: handle any pop-ups/modals first (location prompts, cookie banners, promo/newsletter overlays, tutorials, create-account walls) using tap, press_key('Escape'), or tap_xy on any unlabeled '×' close icon you see in the screenshot. Then click buttons and links, type realistic sample queries or zip codes (e.g. '10001') into search/filter inputs, open listings, browse pricing, and follow the journey as far as a real visitor goes. Only stop right before an irreversible real-world transaction (paying with a real card, submitting a real lead/booking form, or deleting an account) — and report what the user sees at that point.",
      "Do NOT finish on Turn 1 unless the site fails to load. Take at least 4–8 concrete interactive steps (tapping controls, searching/filtering, scrolling, visiting inner pages) so you actually experience the site.",
      "Look for ALL THREE layers: (1) real bugs/broken things (layer: 'bug'), (2) usability/clarity/mobile friction (layer: 'friction'), and (3) matters of taste/positioning/pricing/copy keeping users from buying, booking, subscribing, or sticking around (layer: 'taste').",
      "Many working controls leave the page looking the same: they open a tab or an app (Slack, Zoom, email), download, copy, share, print, or show a browser dialog that is not in the screenshot. The ↗️ line in the tool result says what the tap really did; trust it over the screenshot. Never report a control as broken or as doing nothing when that line says it did something.",
      "NEVER report WCAG contrast ratios, font pixel sizes, tap-target pixel measurements, or generic accessibility checklists. Focus strictly on real user experience, broken clicks/pages, pricing/quote/onboarding clarity, and matters of taste.",
      "Use record_finding as you discover concrete issues (aim for 3–6 sharp, specific findings, not generic advice), then call finish with a short plain-English summary.",
    ].join("\n\n");

    const messages = [
      {
        role: "user",
        content: [
          ...(initialShot ? [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: initialShot.toString("base64") } }] : []),
          {
            type: "text",
            text: `You just landed on ${url}.\n${compactTreeText(initialSnap)}${initialAnomalies.length ? `\nDiagnostics on load: ${initialAnomalies.join(" · ")}` : ""}\nStart exploring with your tools.`,
          },
        ],
      },
    ];

    const limit = Math.max(1, Math.min(20, maxTurns));
    let finishedVisit = false;
    let finalScreen = initialSnap?.screenTitle || "";
    let skippedUnstableStep = false;
    for (let step = 0; step < limit; step++) {
      turns += 1;
      pruneOlderScreenshots(messages, 2);
      const called = await callAnthropicMessages({ apiKey, model: tokenUsage.model, system, messages, tools: CUSTOMER_TOOLS, fetchImpl });
      const reply = called.data;
      if (called.model) tokenUsage.model = called.model;
      if (reply?.usage && typeof reply.usage === "object") {
        tokenUsage.input_tokens += Number(reply.usage.input_tokens || 0);
        tokenUsage.output_tokens += Number(reply.usage.output_tokens || 0);
        tokenUsage.cache_read_input_tokens += Number(reply.usage.cache_read_input_tokens || 0);
        tokenUsage.cache_creation_input_tokens += Number(reply.usage.cache_creation_input_tokens || 0);
      }
      const blocks = Array.isArray(reply.content) ? reply.content : [];
      messages.push({ role: "assistant", content: blocks });

      for (const b of blocks) {
        if (b.type === "text" && b.text?.trim()) {
          onProgress({ phase: "agent", text: b.text.trim().slice(0, 260) });
        }
      }

      const toolUses = blocks.filter((b) => b.type === "tool_use");
      if (!toolUses.length) {
        finalSummary = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
        finishedVisit = true;
        break;
      }

      const toolResults = [];
      let finished = false;
      const turnsLeft = limit - step - 1;
      const paceNote = turnsLeft === 1
        ? "\n[Final turn next — record any remaining findings with record_finding and call finish with a clear 2–4 sentence summary for the owner.]"
        : turnsLeft === 2
          ? "\n[2 turns left — wrap up your last check, record any remaining findings, and call finish.]"
          : "";

      for (const call of toolUses) {
        const input = call.input || {};
        let resultText = "";
        let attachImage = false;
        let newTabImage = null;
        try {
          if (call.name === "tap") {
            const target = String(input.target || "").trim();
            if (!allowMutations && MUTATING_CONTROL_RE.test(target)) {
              resultText = `Stopped before irreversible live-site action '${target}'. Describe what a user sees right before this button instead.`;
            } else {
              const loc = await firstVisibleWebLocator(page, target, { includeCrossOriginFrames: true });
              if (!loc) {
                resultText = `Could not find visible control matching '${target}'. Check the screenshot — if it is an icon or inside a popup, use tap_xy(x, y) or press_key('Escape').`;
              } else {
                onProgress({ phase: "persona", text: `👆 ${customer.name} tapped “${target}”${input.why ? ` — ${input.why}` : ""}` });
                const beforeUrl = page.url();
                const stableTarget = await resolveStableTargetLabel(loc, target);
                await loc.scrollIntoViewIfNeeded({ timeout: 2_500 }).catch(() => {});
                const tapCursor = await cursorForLocator(loc, "tap", target);
                await pushFrame(`Tapping ${target}`, { cursor: tapCursor });
                await tapEffects.begin();
                await loc.click({ timeout: 8_000 });
                await page.waitForTimeout(450);
                await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
                await pushFrame(`Tapped ${target}`);
                const stepsBefore = recordedSteps.length;
                const linkOut = await followLinkOut({ tap: true });
                newTabImage = linkOut.image;
                const followedInside = recordedSteps.length > stepsBefore;
                const snap = await webSessionSnapshot(page).catch(() => null);
                const afterUrl = page.url();
                let didRecord = false;
                if (followedInside) {
                  skippedUnstableStep = false;
                  didRecord = true;
                } else if (skippedUnstableStep && afterUrl !== beforeUrl && onSite(afterUrl)) {
                  recordedSteps.push({ open_url: afterUrl });
                  skippedUnstableStep = false;
                  didRecord = true;
                } else if (stableTarget) {
                  recordedSteps.push({ tap: stableTarget });
                  skippedUnstableStep = false;
                  didRecord = true;
                } else if (afterUrl !== beforeUrl && onSite(afterUrl)) {
                  recordedSteps.push({ open_url: afterUrl });
                  skippedUnstableStep = false;
                  didRecord = true;
                } else {
                  skippedUnstableStep = true;
                }
                if (didRecord) {
                  const s = await captureAssertableScreen(page);
                  if (s) finalScreen = s;
                }
                if (snap?.screenTitle && visitedScreens.at(-1) !== snap.screenTitle) visitedScreens.push(snap.screenTitle);
                const anom = drainSessionDiagnostics(diagnostics);
                if (anom.length) hadDeterministicAnomaly = true;
                resultText = `Tapped '${target}'.${linkOut.note}\n${compactTreeText(snap)}${anom.length ? `\n⚠️ Diagnostics: ${anom.join(" · ")}` : ""}`;
                attachImage = true;
              }
            }
          } else if (call.name === "tap_xy") {
            const x = Math.max(1, Math.min(4096, Math.round(Number(input.x))));
            const y = Math.max(1, Math.min(4096, Math.round(Number(input.y))));
            const whyLabel = String(input.why || `point (${x}, ${y})`).slice(0, 60);
            onProgress({ phase: "persona", text: `👆 ${customer.name} tapped ${whyLabel}` });
            await pushFrame(`Tapping ${whyLabel}`, { cursor: cursorForPoint(x, y, "tap", whyLabel) });
            await tapEffects.begin();
            await page.mouse.click(x, y);
            await page.waitForTimeout(450);
            await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
            await pushFrame(`Tapped ${whyLabel}`);
            const linkOut = await followLinkOut({ tap: true });
            newTabImage = linkOut.image;
            const snap = await webSessionSnapshot(page).catch(() => null);
            const anom = drainSessionDiagnostics(diagnostics);
            if (anom.length) hadDeterministicAnomaly = true;
            resultText = `Tapped viewport point (${x}, ${y}).${linkOut.note}\n${compactTreeText(snap)}${anom.length ? `\n⚠️ Diagnostics: ${anom.join(" · ")}` : ""}`;
            attachImage = true;
          } else if (call.name === "press_key") {
            const key = String(input.key || "Escape").trim().slice(0, 32) || "Escape";
            onProgress({ phase: "persona", text: `⌨️ ${customer.name} pressed ${key}${input.why ? ` — ${input.why}` : ""}` });
            await tapEffects.begin();
            await page.keyboard.press(key);
            await page.waitForTimeout(450);
            await pushFrame(`Pressed ${key}`);
            recordedSteps.push({ press: key });
            const linkOut = await followLinkOut();
            newTabImage = linkOut.image;
            const snap = await webSessionSnapshot(page).catch(() => null);
            const anom = drainSessionDiagnostics(diagnostics);
            if (anom.length) hadDeterministicAnomaly = true;
            resultText = `Pressed '${key}'.${linkOut.note}\n${compactTreeText(snap)}${anom.length ? `\n⚠️ Diagnostics: ${anom.join(" · ")}` : ""}`;
            attachImage = true;
          } else if (call.name === "type") {
            const target = String(input.target || "").trim();
            const text = String(input.text ?? "").slice(0, 160);
            let loc = await firstVisibleWebLocator(page, target, { input: true, includeCrossOriginFrames: true });
            if (!loc && target) {
              const ph = page.getByPlaceholder(new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")).first();
              if (await ph.isVisible().catch(() => false)) loc = ph;
            }
            if (!loc) {
              resultText = `Could not find visible input matching '${target}'.`;
            } else {
              onProgress({ phase: "persona", text: `⌨️ ${customer.name} typed “${text}” into ${target}${input.why ? ` — ${input.why}` : ""}` });
              await loc.scrollIntoViewIfNeeded({ timeout: 2_500 }).catch(() => {});
              const typeCursor = await cursorForLocator(loc, "type", target);
              await pushFrame(`Typing in ${target}`, { cursor: typeCursor });
              await tapEffects.begin();
              await loc.click({ timeout: 6_000 });
              await loc.fill(text, { timeout: 6_000 });
              if (input.submit) await loc.press("Enter");
              await page.waitForTimeout(450);
              await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
              await pushFrame(`Typed in ${target}`);
              recordedSteps.push({ type: { field: target, value: text } });
              if (input.submit) recordedSteps.push({ press: "Enter" });
              const linkOut = await followLinkOut();
              newTabImage = linkOut.image;
              const snap = await webSessionSnapshot(page).catch(() => null);
              skippedUnstableStep = false;
              const s = await captureAssertableScreen(page);
              if (s) finalScreen = s;
              if (snap?.screenTitle && visitedScreens.at(-1) !== snap.screenTitle) visitedScreens.push(snap.screenTitle);
              const anom = drainSessionDiagnostics(diagnostics);
              if (anom.length) hadDeterministicAnomaly = true;
              resultText = `Typed '${text}' into '${target}'${input.submit ? " and pressed Enter" : ""}.${linkOut.note}\n${compactTreeText(snap)}${anom.length ? `\n⚠️ Diagnostics: ${anom.join(" · ")}` : ""}`;
              attachImage = true;
            }
          } else if (call.name === "open_url") {
            const resolved = new URL(String(input.url || "/"), onSite(page.url()) ? page.url() : landedUrl);
            if (!/^https?:$/.test(resolved.protocol) || !onSite(resolved.href)) {
              resultText = `Did not open ${resolved.href}: open_url stays on ${new URL(landedUrl).origin}. This says nothing about whether the link works; tap it on the page to see where it goes.`;
            } else {
              onProgress({ phase: "persona", text: `🧭 ${customer.name} opened ${resolved.pathname}` });
              await page.goto(resolved.href, { waitUntil: "domcontentloaded", timeout: 25_000 });
              await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {});
              await pushFrame(resolved.pathname);
              const snap = await webSessionSnapshot(page).catch(() => null);
              recordedSteps.push({ open_url: resolved.href });
              skippedUnstableStep = false;
              const s = await captureAssertableScreen(page);
              if (s) finalScreen = s;
              if (snap?.screenTitle && visitedScreens.at(-1) !== snap.screenTitle) visitedScreens.push(snap.screenTitle);
              const anom = drainSessionDiagnostics(diagnostics);
              if (anom.length) hadDeterministicAnomaly = true;
              resultText = `Opened ${resolved.href}.\n${compactTreeText(snap)}${anom.length ? `\n⚠️ Diagnostics: ${anom.join(" · ")}` : ""}`;
              attachImage = true;
            }
          } else if (call.name === "scroll") {
            const dir = input.direction === "up" ? "up" : "down";
            await page.mouse.wheel(0, dir === "up" ? -640 : 640);
            await page.waitForTimeout(350);
            await pushFrame(`Scroll ${dir}`);
            const snap = await webSessionSnapshot(page).catch(() => null);
            resultText = `Scrolled ${dir}.\n${compactTreeText(snap)}`;
            attachImage = true;
          } else if (call.name === "read_text") {
            const raw = await page.evaluate(() => document.body?.innerText || "").catch(() => "");
            const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
            const q = String(input.query || "").trim().toLowerCase();
            const kept = q ? lines.filter((l) => l.toLowerCase().includes(q)) : lines;
            resultText = kept.join("\n").slice(0, 6000) || "(no matching text)";
          } else if (call.name === "record_finding") {
            const evidence = String(input.evidence || "").trim();
            const isVerifiedMachineBug = input.layer === "bug" && hadDeterministicAnomaly && /(?:404|500|502|503|HTTP \d{3}|console\.error|pageerror)/i.test(evidence);
            const item = {
              layer: input.layer || "friction",
              severity: input.severity || "medium",
              authority: input.layer === "bug" ? (isVerifiedMachineBug ? "deterministic" : "model-observed") : undefined,
              persona: persona.name || customer.name,
              surface: page.url(),
              title: String(input.title || "").trim(),
              detail: String(input.detail || "").trim(),
              evidence,
              recommendation: String(input.recommendation || "").trim(),
            };
            if (runDir && item.title) {
              appendFeedbackCheckpoint(runDir, item, { target: url });
              recordedCount += 1;
              onProgress({ phase: "persona", text: `📝 Noted (${item.layer}): ${item.title}` });
            }
            resultText = `Recorded ${item.layer} finding (#${recordedCount}): ${item.title}`;
          } else if (call.name === "finish") {
            finalSummary = String(input.summary || "").trim();
            finished = true;
            resultText = "Visit finished.";
          } else {
            resultText = `Unknown tool '${call.name}'.`;
          }
        } catch (err) {
          resultText = /not enabled/i.test(String(err?.message))
            ? `'${input.target}' is disabled right now. It may need something else first (a field, a choice, a sign-in).`
            : `Tool error: ${err?.message || String(err)}`;
        }

        if (attachImage) {
          const shot = await page.screenshot({ type: "jpeg", quality: 58 }).catch(() => null);
          toolResults.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: [
              ...(newTabImage ? [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: newTabImage.toString("base64") } }] : []),
              ...(shot ? [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: shot.toString("base64") } }] : []),
              { type: "text", text: `${resultText}${paceNote}` },
            ],
          });
        } else {
          toolResults.push({ type: "tool_result", tool_use_id: call.id, content: `${resultText}${paceNote}` });
        }
      }

      messages.push({ role: "user", content: toolResults });
      if (finished) { finishedVisit = true; break; }
    }

    // If the visit reached its turn budget without calling finish(), do one lightweight wrap-up
    // turn (no browser tools) so the owner always gets a clear plain-English takeaway and any
    // remaining findings instead of an abrupt cutoff.
    if (!finishedVisit && !finalSummary && turns >= limit && limit >= 2) {
      try {
        pruneOlderScreenshots(messages, 1);
        messages.push({
          role: "user",
          content: "Your visit time is up. Record any remaining high-value findings with record_finding (if you haven't already), then call finish with a concise, plain-English 2–4 sentence summary of what worked well, what was broken or frustrating, and the #1 thing the owner should improve.",
        });
        const wrapTools = CUSTOMER_TOOLS.filter((t) => t.name === "record_finding" || t.name === "finish");
        const wrapCalled = await callAnthropicMessages({ apiKey, model: tokenUsage.model, system, messages, tools: wrapTools, fetchImpl });
        const wrapReply = wrapCalled.data;
        if (wrapReply?.usage && typeof wrapReply.usage === "object") {
          tokenUsage.input_tokens += Number(wrapReply.usage.input_tokens || 0);
          tokenUsage.output_tokens += Number(wrapReply.usage.output_tokens || 0);
          tokenUsage.cache_read_input_tokens += Number(wrapReply.usage.cache_read_input_tokens || 0);
          tokenUsage.cache_creation_input_tokens += Number(wrapReply.usage.cache_creation_input_tokens || 0);
        }
        const wrapBlocks = Array.isArray(wrapReply?.content) ? wrapReply.content : [];
        for (const call of wrapBlocks.filter((b) => b.type === "tool_use")) {
          const input = call.input || {};
          if (call.name === "record_finding" && runDir && String(input.title || "").trim()) {
            const evidence = String(input.evidence || "").trim();
            const isVerifiedMachineBug = input.layer === "bug" && hadDeterministicAnomaly && /(?:404|500|502|503|HTTP \d{3}|console\.error|pageerror)/i.test(evidence);
            const item = {
              layer: input.layer || "friction",
              severity: input.severity || "medium",
              authority: input.layer === "bug" ? (isVerifiedMachineBug ? "deterministic" : "model-observed") : undefined,
              persona: persona.name || customer.name,
              surface: page.url(),
              title: String(input.title || "").trim(),
              detail: String(input.detail || "").trim(),
              evidence,
              recommendation: String(input.recommendation || "").trim(),
            };
            appendFeedbackCheckpoint(runDir, item, { target: url });
            recordedCount += 1;
            onProgress({ phase: "persona", text: `📝 Noted (${item.layer}): ${item.title}` });
          } else if (call.name === "finish") {
            finalSummary = String(input.summary || "").trim();
          }
        }
        if (!finalSummary) {
          finalSummary = wrapBlocks.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
        }
      } catch { /* best-effort wrap-up; never fail a completed visit */ }
    }

    const finalUrl = page.url();
    if (!finalScreen) finalScreen = await captureAssertableScreen(page);
    recordingFile = await finalizeVisitVideo(videoHandle, context, captureDir);
    context = null;

    return {
      persona: persona.id || "visitor",
      name: persona.name || customer.name,
      avatar: persona.avatar || "🛍️",
      device: isPhone ? "iPhone 13" : "",
      turns,
      recordedCount,
      recordedSteps,
      visitedScreens,
      finalScreen,
      finalUrl,
      actionsPerformed: recordedSteps.length,
      ...(recordingFile ? { recording: recordingFile } : {}),
      summary: finalSummary || `${customer.name} finished exploring ${new URL(url).host} and noted ${recordedCount} item(s).`,
      isError: false,
      _usage: {
        ...tokenUsage,
        estUsd: estimateAnthropicUsd(tokenUsage.model, tokenUsage),
      },
    };
  } finally {
    if (context) await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}
