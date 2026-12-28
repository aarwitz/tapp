// Persona Journeys & 3-Layer Feedback Engine.
//
// Turns an observed application/website/brand map into concrete user personas (each with a goal,
// viewport/device, and actor binding) and organizes findings into three strictly separated layers:
//   1. bugs       — deterministic defects (crashes, 5xx/4xx, JS exceptions, dead controls, failed Flows)
//   2. friction   — observable usability, conversion, mobile, or assistant-readiness obstacles
//   3. taste      — advisory, persona-grounded revenue/views/positioning critique (never gate authority)
//
// Also provides an incremental findings checkpoint writer so long agent runs persist every
// confirmed finding to disk immediately instead of losing work if a run stops early.
import fs from "node:fs";
import path from "node:path";
import { splitObservations } from "./page-observations.js";

/**
 * Derive default user personas for a target from configured project actors, an observed UI Map,
 * or a brand surface map. Configured actors in `.tapp/project.json` come first.
 */
export function derivePersonas({
  actors = {},
  uiMap = null,
  brand = null,
  surfaceKind = "web",
} = {}) {
  const personas = [];
  const seenIds = new Set();

  // 1. Honor explicit project actors first (ADR-0014: actors as named personas).
  for (const [name, cfg] of Object.entries(actors || {})) {
    const id = String(name || "").trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const role = String(cfg?.role || id).trim();
    personas.push({
      id,
      name: role.charAt(0).toUpperCase() + role.slice(1),
      avatar: "👤",
      actor: id,
      device: cfg?.device || "desktop",
      authenticated: true,
      optimizingFor: "revenue",
      why: cfg?.why || `Checks the core ${role} flow your signed-in customers rely on every day.`,
      goal: cfg?.goal || `Exercise the core ${role} workflows end to end, verifying state persistence, permissions, and calculations.`,
      checks: ["end-to-end journey", "business logic & math", "permissions & isolation", "state across reload"],
    });
  }

  // 2. Content/social channel personas when evaluating a creator/brand channel.
  const brandSurfaces = Array.isArray(brand?.surfaces) ? brand.surfaces : [];
  if (surfaceKind === "channel" || brandSurfaces.some((s) => s.kind === "youtube" && (s.check?.status || s.status) === "ok")) {
    if (!seenIds.has("first-time-viewer")) {
      seenIds.add("first-time-viewer");
      personas.push({
        id: "first-time-viewer",
        name: "First-Time Viewer",
        avatar: "🎬",
        actor: "guest",
        device: "mobile",
        authenticated: false,
        optimizingFor: "views",
        why: "Checks whether a new viewer immediately understands your channel, clicks a video, and finds your website link.",
        goal: "Decide in 10 seconds what this channel is about, pick a video/short to watch, and follow the link-in-bio funnel to the brand's site.",
        checks: ["channel positioning clarity", "topic/thumbnail cohesion", "link-in-bio funnel handoff"],
      });
    }
  }

  // 3. Standard revenue-oriented personas for web/app surfaces.
  if (surfaceKind !== "channel") {
    const hasAuthSurface = Boolean(
      (uiMap?.nodes || []).some((n) => /sign.?in|log.?in|account|dashboard/i.test(`${n.name || ""} ${(n.roles || []).join(" ")}`))
    );
    const hasCommerceSurface = Boolean(
      (uiMap?.nodes || []).some((n) => /cart|bag|checkout|shop|product|book|order|pricing|plan/i.test(`${n.name || ""} ${(n.routes || []).map((r) => r.path).join(" ")}`))
    );

    if (!seenIds.has("first-time-buyer")) {
      seenIds.add("first-time-buyer");
      personas.push({
        id: "first-time-buyer",
        name: hasCommerceSurface ? "First-Time Buyer (Phone)" : "First-Time Visitor (Phone)",
        avatar: "🛍️",
        actor: "guest",
        device: "iPhone 13",
        authenticated: false,
        optimizingFor: "revenue",
        why: "Most new visitors arrive on a phone — if your offer or checkout feels clunky here, you lose the sale before they ever sign up.",
        goal: hasCommerceSurface
          ? "Understand the offer above the fold, browse or search, add an item or pick a slot, and complete checkout/booking on a phone."
          : "Understand what this product does in 5 seconds, navigate the main value path on a phone, and reach the primary conversion action.",
        checks: ["above-the-fold clarity", "mobile layout & tap targets", "conversion/checkout friction", "trust signals before commitment"],
      });
    }

    if (!seenIds.has("returning-customer") && (hasAuthSurface || hasCommerceSurface || !personas.some((p) => p.authenticated))) {
      seenIds.add("returning-customer");
      personas.push({
        id: "returning-customer",
        name: "Returning Customer (Desktop)",
        avatar: "💳",
        actor: Object.keys(actors || {})[0] || "default",
        device: "desktop",
        authenticated: true,
        optimizingFor: "revenue",
        why: "Checks sign-in, discounts, totals, and repeat orders — where silent billing or account bugs cost you loyal customers.",
        goal: "Sign in, exercise account/order/booking/CRUD workflows, verify discounts/totals/limits, and confirm changes persist after reload.",
        checks: ["auth & redirect return", "totals/discounts/limits", "CRUD persistence", "saved deterministic Flow"],
      });
    }

    if (!seenIds.has("skeptical-visitor")) {
      seenIds.add("skeptical-visitor");
      personas.push({
        id: "skeptical-visitor",
        name: "Careful Shopper & AI Assistant",
        avatar: "🔍",
        actor: "guest",
        device: "desktop",
        authenticated: false,
        optimizingFor: "revenue",
        why: "Checks pricing, shipping, FAQ promises, and whether a customer's AI assistant can actually read and buy from your site.",
        goal: "Verify pricing/shipping/FAQ consistency, probe forms with edge-case inputs, and check whether an AI shopping assistant can read and act on the site.",
        checks: ["policy & copy contradictions", "form validation & error clarity", "dead links & controls", "assistant readiness (ADR-0014)"],
      });
    }
  }

  return personas;
}

function safePath(rawUrl) {
  try { return new URL(rawUrl).pathname || "/"; } catch { return "/"; }
}

function safeHostName(rawUrl) {
  try { return new URL(rawUrl).hostname.replace(/^www\./, ""); } catch { return String(rawUrl || ""); }
}

/**
 * Derive tailored customer journeys grounded in what Tapp actually observed on the site
 * (pages visited, titles, offers, surfaces, and findings). Uses a fast single-turn LLM call
 * when an API key is provided and falls back cleanly to a deterministic site-grounded plan.
 */
export async function deriveJourneysFromObservation({
  url = "",
  brand = null,
  audit = null,
  actors = {},
  uiMap = null,
  apiKey = "",
  fetchImpl = globalThis.fetch,
} = {}) {
  const host = safeHostName(url || brand?.url || audit?.url || "");
  const pages = (audit?.pages || []).slice(0, 12).map((p) => ({
    path: safePath(p.url),
    title: String(p.title || "").trim().slice(0, 100),
    digest: p.pageDigest || null,
  }));
  // What the pages actually say (TM-1417): a review that sees only titles and one screenshot
  // cannot tell whether a page gets its purpose across or whether its buttons go anywhere.
  const pageText = pages.filter((p) => p.digest).slice(0, 6).map((p) => [
    `${p.path}${p.title ? ` — ${p.title}` : ""}`,
    p.digest.headings?.length ? `  headings: ${p.digest.headings.slice(0, 4).join(" · ")}` : "",
    p.digest.buttons?.length ? `  links and buttons: ${p.digest.buttons.slice(0, 10).join(", ")}` : "",
    p.digest.excerpt ? `  text: ${String(p.digest.excerpt).slice(0, 400)}` : "",
  ].filter(Boolean).join("\n"));
  const deadLinks = (audit?.issues || []).filter((i) => i.type === "broken_link" || i.type === "dead_control").slice(0, 6);
  const homeTitle = pages.find((p) => p.path === "/" && p.title)?.title || "";
  const titleParts = homeTitle.split(/\s[|–—-]\s/).map((s) => s.trim()).filter(Boolean);
  const titleBrand = titleParts.length > 1 && titleParts.at(-1).length <= 24 && titleParts.at(-1).length < titleParts[0].length
    ? titleParts.at(-1)
    : (titleParts[0] || "");
  const rawBrandName = String(brand?.name || titleBrand || host || "this site").trim();
  const brandName = rawBrandName.split(/\s[·|–—]\s/)[0].trim() || rawBrandName;
  const surfaces = Array.isArray(brand?.surfaces) ? brand.surfaces : [];
  const corpus = [
    brandName,
    ...pages.map((p) => `${p.path} ${p.title}`),
    ...(uiMap?.nodes || []).map((n) => n.name || ""),
  ].join(" ").toLowerCase();

  const hasBooking = /\b(book|booking|schedule|trainer|coach|consult|appointment|demo|class|workout|fitness|session|clinic|salon)\b/i.test(corpus);
  const hasCommerce = /\b(shop|store|product|cart|bag|checkout|pricing|plan|buy|order|menu|catalog|merch)\b/i.test(corpus);
  const hasAuth = /\b(login|log-in|signin|sign-in|signup|sign-up|register|account|dashboard|portal|member)\b/i.test(corpus);
  const hasCreator = surfaces.some((s) => s.kind === "youtube" && (s.check?.status || s.status) === "ok")
    || /\b(youtube|video|videos|podcast|channel|episodes|newsletter|blog|creator)\b/i.test(corpus);
  const hasIosApp = surfaces.some((s) => s.kind === "app-store" && (s.check?.status || s.status) === "ok");
  const notableObs = splitObservations(audit?.observations || []).notable;
  const topFindings = [
    ...(audit?.issues || []).slice(0, 3).map((i) => i.title),
    ...notableObs.slice(0, 2).map((o) => o.title),
  ].filter(Boolean);

  // 1. Optional fast LLM tailoring (1 cheap call, strict JSON, 8s timeout, graceful fallback).
  if (apiKey && typeof fetchImpl === "function") {
    try {
      const prompt = [
        `You are helping the owner of "${brandName}" (${host || url}) understand why visitors may not be buying, booking, signing up, or engaging.`,
        `Observed pages on the site:`,
        ...(pages.length ? pages.map((p) => `- ${p.path}${p.title ? ` — ${p.title}` : ""}`) : [`- / (${host})`]),
        surfaces.length ? `Other known surfaces: ${surfaces.map((s) => `${s.label} (${s.check?.status || "known"})`).join(", ")}.` : "",
        topFindings.length ? `Early automated observations:\n${topFindings.map((t) => `- ${t}`).join("\n")}` : "",
        `Generate exactly 3 realistic, specific customer journeys tailored to "${brandName}" (NOT generic templates).`,
        `Rules:`,
        `- Plain English for a non-technical owner or creator. NEVER use the word "persona" or developer jargon.`,
        `- Each journey should target revenue, bookings, signups, or views — and look for broken flows, friction, AND matters of taste.`,
        `- Include at least one mobile ("iPhone 13") journey and one desktop ("desktop") journey.`,
        `- Reference real pages or offerings seen above whenever possible.`,
        `Return ONLY a JSON array of 3 objects with exact keys: id, name, avatar (single emoji), device ("iPhone 13" or "desktop"), optimizingFor ("revenue" or "views" or "signups"), why (1 short sentence), goal (1-2 concrete sentences), checks (array of 3 short strings).`,
      ].filter(Boolean).join("\n");

      const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: AbortSignal.timeout(8000),
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: process.env.TAPP_JOURNEY_MODEL || "claude-haiku-4-5-20251001",
          max_tokens: 900,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const text = (data?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
        const jsonMatch = text.match(/\[[\s\S]*\]/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (Array.isArray(parsed) && parsed.length >= 2) {
            const usedAvatars = new Set();
            return parsed.slice(0, 3).map((item, idx) => {
              const id = String(item.id || `journey-${idx + 1}`).toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 40) || `journey-${idx + 1}`;
              const name = String(item.name || `Customer ${idx + 1}`).replace(/\bpersona\b/gi, "customer").slice(0, 80);
              const portrait = customerPortraitAvatar(`${id} ${name} ${item.why || ""} ${item.goal || ""}`, idx, usedAvatars);
              return {
                id,
                name,
                avatar: String(item.avatar || ["🛍️", "🔍", "📱"][idx] || "🛍️").slice(0, 4),
                avatarUrl: portrait.avatarUrl,
                accent: portrait.accent,
                actor: "guest",
                device: /iphone|mobile|phone/i.test(String(item.device || "")) ? "iPhone 13" : "desktop",
                authenticated: false,
                optimizingFor: String(item.optimizingFor || (hasCreator ? "views" : "revenue")),
                why: String(item.why || "").slice(0, 240),
                goal: String(item.goal || "").slice(0, 360),
                checks: Array.isArray(item.checks) ? item.checks.slice(0, 4).map((c) => String(c).slice(0, 80)) : [],
                tailored: true,
              };
            });
          }
        }
      }
    } catch { /* fall through to deterministic site-grounded journeys */ }
  }

  // 2. Deterministic site-grounded journeys referencing the actual pages & surfaces observed.
  const interestingPaths = pages.filter((p) => p.path !== "/").slice(0, 3).map((p) => p.title || p.path);
  const pathHint = interestingPaths.length ? ` (including ${interestingPaths.join(", ")})` : "";
  const issueHint = topFindings[0] ? ` Also verify whether "${topFindings[0].slice(0, 90)}" blocks real visitors.` : "";

  const journeys = [];
  if (hasBooking) {
    journeys.push({
      id: "first-time-mobile-booker",
      name: `First-time visitor booking on iPhone`,
      avatar: "📱",
      actor: "guest",
      device: "iPhone 13",
      authenticated: false,
      optimizingFor: "revenue",
      why: `Most new visitors discover ${brandName} on their phone — if the offer or next step is unclear above the fold, they leave before booking.`,
      goal: `Land on ${brandName} on a phone, understand what is offered in 5 seconds, explore key sections${pathHint}, and try to start a booking or request.${issueHint}`,
      checks: ["above-the-fold clarity on mobile", "pricing & trust signals", "booking or contact friction"],
      tailored: true,
    });
  } else if (hasCommerce) {
    journeys.push({
      id: "first-time-mobile-buyer",
      name: `First-time shopper on iPhone`,
      avatar: "🛍️",
      actor: "guest",
      device: "iPhone 13",
      authenticated: false,
      optimizingFor: "revenue",
      why: `Mobile shoppers decide in seconds whether ${brandName} feels trustworthy and easy to buy from.`,
      goal: `Visit ${brandName} on a phone, browse products or pricing${pathHint}, and follow the path toward buying or starting a trial.${issueHint}`,
      checks: ["first-screen value prop", "mobile navigation & tap targets", "checkout or pricing clarity"],
      tailored: true,
    });
  } else {
    journeys.push({
      id: "first-time-mobile-visitor",
      name: `First-time visitor on iPhone`,
      avatar: "📱",
      actor: "guest",
      device: "iPhone 13",
      authenticated: false,
      optimizingFor: hasCreator ? "views" : "revenue",
      why: `A first-time visitor on their phone decides in seconds whether ${brandName} is for them and what to click next.`,
      goal: `Open ${brandName} on a phone, see if the headline explains the value clearly, browse key pages${pathHint}, and reach the main call to action.${issueHint}`,
      checks: ["5-second clarity", "mobile layout & readability", "main call-to-action flow"],
      tailored: true,
    });
  }

  journeys.push({
    id: "careful-evaluator",
    name: `Careful buyer checking details & trust`,
    avatar: "🔍",
    actor: "guest",
    device: "desktop",
    authenticated: false,
    optimizingFor: "revenue",
    why: `Before spending money or giving an email, careful buyers compare pricing, FAQs, and credibility — any broken link or vague promise kills conversion.`,
    goal: `Inspect ${brandName} on desktop like a skeptical buyer: look for pricing, proof, policies, and contact options${pathHint}, and note anything broken, confusing, or unconvincing.`,
    checks: ["pricing & policy clarity", "dead links or broken media", "matters of taste & trust"],
    tailored: true,
  });

  if (hasIosApp) {
    journeys.push({
      id: "web-to-app-visitor",
      name: `Visitor looking for the ${brandName} app`,
      avatar: "📲",
      actor: "guest",
      device: "iPhone 13",
      authenticated: false,
      optimizingFor: "revenue",
      why: `Visitors often find ${brandName} on the web before downloading the iPhone app — any broken download link or mismatch between site and app drops installs.`,
      goal: `Visit ${brandName} on an iPhone looking to get started or download the app, check how clearly the web site hands off to the app or sign-up, and flag any friction.`,
      checks: ["web-to-app handoff clarity", "download & onboarding path", "consistency between site and app"],
      tailored: true,
    });
  } else if (hasCreator) {
    journeys.push({
      id: "new-viewer-funnel",
      name: `New viewer discovering ${brandName}`,
      avatar: "🎬",
      actor: "guest",
      device: "iPhone 13",
      authenticated: false,
      optimizingFor: "views",
      why: `New viewers decide quickly whether to subscribe, watch more, or click through to your offer.`,
      goal: `Arrive at ${brandName} as a brand-new viewer, judge whether the positioning and content hook attention immediately, and follow the path to subscribe or take action.`,
      checks: ["hook & positioning clarity", "content-to-offer path", "subscribe or follow friction"],
      tailored: true,
    });
  } else if (hasAuth || Object.keys(actors || {}).length > 0) {
    journeys.push({
      id: "returning-member",
      name: `Returning customer signing back in`,
      avatar: "💳",
      actor: Object.keys(actors || {})[0] || "default",
      device: "desktop",
      authenticated: true,
      optimizingFor: "revenue",
      why: `Returning users expect to find sign-in, account actions, and key workflows immediately without friction.`,
      goal: `Return to ${brandName} on desktop, locate sign-in or the main member flow${pathHint}, and check for confusing navigation, broken states, or friction.`,
      checks: ["sign-in discoverability", "navigation clarity", "form & error feedback"],
      tailored: true,
    });
  } else {
    journeys.push({
      id: "ai-assistant-shopper",
      name: `Customer using an AI assistant`,
      avatar: "✨",
      actor: "guest",
      device: "desktop",
      authenticated: false,
      optimizingFor: "revenue",
      why: `More customers ask AI assistants to research and recommend businesses — if ${brandName}'s pages hide key info or block reading, you lose them silently.`,
      goal: `Evaluate ${brandName} on desktop to see how cleanly the core offer, pricing, and actions can be read and acted on without guesswork.`,
      checks: ["structured offer & pricing visibility", "accessible controls", "friction before action"],
      tailored: true,
    });
  }

  const usedAvatars = new Set();
  return journeys.map((j, idx) => {
    const portrait = customerPortraitAvatar(`${j.id} ${j.name} ${j.why || ""} ${j.goal || ""}`, idx, usedAvatars);
    return { ...j, avatarUrl: portrait.avatarUrl, accent: portrait.accent };
  });
}

export const CUSTOMER_AVATARS = [
  { id: "maya", file: "maya.jpg", accent: "#60a5fa", gender: "f", tags: /young|woman|mom|mother|fitness|shopper|first[- ]time|busy|parent|wellness|coffee/i },
  { id: "marcus", file: "marcus.jpg", accent: "#2dd4bf", gender: "m", tags: /man|founder|dad|father|commuter|business|owner|manager|booking|returning/i },
  { id: "naomi", file: "naomi.jpg", accent: "#c084fc", gender: "f", tags: /woman|boutique|design|planner|event|gift|premium|stylish|host|bride/i },
  { id: "kenji", file: "kenji.jpg", accent: "#38bdf8", gender: "m", tags: /dev|developer|engineer|tech|analyst|careful|skeptic|compare|pricing|research|saas/i },
  { id: "priya", file: "priya.jpg", accent: "#fbbf24", gender: "f", tags: /exec|executive|director|b2b|enterprise|procurement|consultant|team|buyer|lead/i },
  { id: "david", file: "david.jpg", accent: "#818cf8", gender: "m", tags: /senior|older|wealthy|affluent|luxury|executive|homeowner|retiree|50|60|investor/i },
  { id: "elena", file: "elena.jpg", accent: "#34d399", gender: "f", tags: /family|home|host|garden|dinner|party|thoughtful|returning|loyal|mid|40/i },
  { id: "liam", file: "liam.jpg", accent: "#f472b6", gender: "m", tags: /student|college|young|creator|gen[- ]?z|mobile|iphone|casual|quick|20s/i },
];

export function customerPortraitAvatar(seed = "", idx = 0, usedIds = null) {
  const text = String(seed || "");
  let hash = Math.abs(Number(idx) || 0);
  for (const ch of text) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;

  const wantsFemale = /\b(woman|women|female|mom|mother|bride|she|her|lady)\b/i.test(text);
  const wantsMale = !wantsFemale && /\b(man|men|male|dad|father|guy|he|his|gentleman)\b/i.test(text);

  const candidates = CUSTOMER_AVATARS.filter((a) => !usedIds || !usedIds.has(a.id));
  const pool = candidates.length ? candidates : CUSTOMER_AVATARS;

  let best = null;
  let bestScore = -1;
  for (let i = 0; i < pool.length; i++) {
    const a = pool[i];
    let score = 0;
    if (wantsFemale && a.gender === "f") score += 4;
    if (wantsMale && a.gender === "m") score += 4;
    if (a.tags.test(text)) score += 3;
    // Deterministic tie-breaker spread across the full catalog.
    if (score > bestScore || (score === bestScore && ((hash + idx) % pool.length) === i)) {
      bestScore = score;
      best = a;
    }
  }
  const chosen = best || pool[(hash + Math.abs(Number(idx) || 0)) % pool.length];
  if (usedIds) usedIds.add(chosen.id);
  return { avatarUrl: `/assets/avatars/${chosen.file}`, accent: chosen.accent, avatarId: chosen.id };
}

// A model's note is shown as it was written; one that runs far too long ends at a word, not inside it.
function wholeWords(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max).replace(/\s+\S*$/, "").replace(/[\s,;:–—-]+$/, "")}…`;
}

/**
 * Generate a single concise, conversational first-time-visitor observation as Tapp reads a page
 * during the recon stage — plain human language, zero technical jargon.
 */
export async function summarizePageDiscovery({
  url = "",
  title = "",
  pageDigest = null,
  priorNotes = [],
  apiKey = "",
  fetchImpl = fetch,
} = {}) {
  const pathLabel = (() => { try { return new URL(url).pathname || "/"; } catch { return "/"; } })();
  const pageName = pathLabel === "/" ? "the home page" : pathLabel.replace(/^\/|\/$/g, "").replace(/[-_/]+/g, " ");
  const headings = (pageDigest?.headings || []).slice(0, 4).join(" · ");
  const buttons = (pageDigest?.buttons || []).slice(0, 8).join(", ");
  const inputs = (pageDigest?.inputs || []).slice(0, 5).join(", ");
  const excerpt = String(pageDigest?.excerpt || "").slice(0, 450);

  if (apiKey && (headings || buttons || excerpt)) {
    try {
      const prompt = [
        `You are a sharp first-time visitor glancing at ${pageName} of ${url} for the first time.`,
        title ? `Page title: ${title}` : "",
        headings ? `Headings: ${headings}` : "",
        buttons ? `Buttons/links: ${buttons}` : "",
        inputs ? `Search/input fields: ${inputs}` : "",
        excerpt ? `Visible text: ${excerpt}` : "",
        priorNotes.length ? `What you already noticed on earlier pages: ${priorNotes.slice(-2).join(" | ")}` : "",
        `Write ONE short, natural, conversational sentence (<= 175 characters) as if you're thinking out loud to the owner after glancing at this page. Say what this page lets someone do, AND if anything is immediately unclear or confusing (like an ambiguous search bar, missing prices, or unclear CTA), call that out naturally.`,
        `STRICT RULES: Plain English only. NEVER use technical words like DOM, HTML, CSS, HTTP, Chromium, Playwright, audit, read-only, viewport, or "persona". Return ONLY the single sentence, no quotes or bullets.`,
      ].filter(Boolean).join("\n");
      const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: AbortSignal.timeout(6000),
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: process.env.TAPP_JOURNEY_MODEL || "claude-haiku-4-5-20251001",
          max_tokens: 200,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const line = (data?.content || []).filter((b) => b.type === "text").map((b) => b.text).join(" ").replace(/\s+/g, " ").replace(/^["“]|["”]$/g, "").trim();
        if (line && line.length >= 12) return wholeWords(line, 400);
      }
    } catch { /* fall back cleanly */ }
  }

  // Deterministic plain-English fallback when no API key is available.
  if (headings) return `On ${pageName}, the main message is “${headings.split(" · ")[0]}”${buttons ? ` with options like ${buttons.split(", ").slice(0, 2).join(" and ")}` : ""}.`;
  if (title) return `Looking at ${pageName} — “${title}”.`;
  return `Taking a look at ${pageName} to see what visitors experience here.`;
}

/**
 * Generate sharp, site-specific first-impression feedback (friction & matters of taste)
 * from the rendered homepage screenshot and observed pages. Runs only when an API key is
 * supplied (admin/local) and explicitly avoids pedantic CSS/WCAG lint.
 */
export async function generateFirstImpressions({
  url = "",
  brand = null,
  audit = null,
  screenshotPath = "",
  apiKey = "",
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey || typeof fetchImpl !== "function") return [];
  const host = safeHostName(url || brand?.url || audit?.url || "");
  const pages = (audit?.pages || []).slice(0, 12).map((p) => ({
    path: safePath(p.url),
    title: String(p.title || "").trim().slice(0, 100),
    digest: p.pageDigest || null,
  }));
  // What the pages actually say (TM-1417): a review that sees only titles and one screenshot
  // cannot tell whether a page gets its purpose across or whether its buttons go anywhere.
  const pageText = pages.filter((p) => p.digest).slice(0, 6).map((p) => [
    `${p.path}${p.title ? ` — ${p.title}` : ""}`,
    p.digest.headings?.length ? `  headings: ${p.digest.headings.slice(0, 4).join(" · ")}` : "",
    p.digest.buttons?.length ? `  links and buttons: ${p.digest.buttons.slice(0, 10).join(", ")}` : "",
    p.digest.excerpt ? `  text: ${String(p.digest.excerpt).slice(0, 400)}` : "",
  ].filter(Boolean).join("\n"));
  const deadLinks = (audit?.issues || []).filter((i) => i.type === "broken_link" || i.type === "dead_control").slice(0, 6);
  const brandName = String(brand?.name || host || "this site").split(/\s[·|–—]\s/)[0].trim();
  let imageBlock = null;
  if (screenshotPath && fs.existsSync(screenshotPath)) {
    try {
      const buf = fs.readFileSync(screenshotPath);
      if (buf.length > 0 && buf.length <= 4 * 1024 * 1024) {
        imageBlock = {
          type: "image",
          source: {
            type: "base64",
            media_type: /\.jpe?g$/i.test(screenshotPath) ? "image/jpeg" : "image/png",
            data: buf.toString("base64"),
          },
        };
      }
    } catch { /* optional image */ }
  }
  const textPrompt = [
    `You are a sharp, blunt product & conversion advisor reviewing "${brandName}" (${host || url}) from a real prospective customer's eyes.`,
    `Pages discovered during exploration:`,
    ...(pages.length ? pages.map((p) => `- ${p.path}${p.title ? ` — ${p.title}` : ""}`) : [`- / (${host})`]),
    pageText.length ? `What those pages say:\n${pageText.join("\n")}` : "",
    (audit?.issues || []).length ? `Technical defects already caught: ${(audit.issues || []).slice(0, 4).map((i) => i.title).join("; ")}` : "",
    deadLinks.length ? `Links or buttons that went nowhere when checked: ${deadLinks.map((i) => i.title).join("; ")}` : "",
    `Make the first observation about purpose: what this business does, and whether a first-time visitor can tell from the home page within a few seconds. If a call to action is listed above as going nowhere, say so plainly.`,
    `Give exactly 4 genuinely useful, specific observations that could help this owner get more customers, quotes, signups, or engagement.`,
    `Split them between:`,
    `- "friction": where a real visitor hesitates, gets confused, hits an unnecessary barrier (e.g., pricing/lead-time hidden, unclear CTA, extra steps before seeing value).`,
    `- "taste": high-impact positioning, visual hierarchy, trust proof, or copy improvements.`,
    `STRICT RULES:`,
    `- NEVER mention WCAG contrast ratios, font pixel sizes, tap-target pixel sizes, alt tags, or generic SEO/accessibility checklists.`,
    `- NEVER give generic advice that could apply to any website. Point to SPECIFIC headlines, buttons, sections, or missing proof visible on THIS site.`,
    `- Plain English for a founder/owner. Short, punchy, honest. Never use the word "persona".`,
    `- Only claim what the page text or screenshot shows. If you cannot tell, say what you could not see instead of guessing.`,
    `Return ONLY a JSON array of 4 objects with exact keys: layer ("friction" or "taste"), page (the path it is about, or "/" for the site), title (short punchy headline, <= 90 chars), detail (1-2 sentences explaining why a real visitor cares), recommendation (1 concrete fix to test).`,
  ].filter(Boolean).join("\n");

  try {
    const models = [process.env.TAPP_CRITIQUE_MODEL || "claude-opus-5-5", "claude-sonnet-5-5"];
    let res = null;
    let usedModel = "";
    for (const model of models) {
      usedModel = model;
      res = await fetchImpl("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: AbortSignal.timeout(60000),
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          // The model thinks before it answers and both come out of this budget; at 1000 the
          // answer could be cut off, which reads as "no observations".
          max_tokens: 4000,
          messages: [{ role: "user", content: imageBlock ? [imageBlock, { type: "text", text: textPrompt }] : textPrompt }],
        }),
      });
      if (res.ok) break;
      if (res.status !== 404 && res.status !== 403 && res.status !== 429 && res.status !== 529) break;
    }
    const gaveUp = (why) => { console.error(`first impressions: none (${why})`); return []; };
    if (!res || !res.ok) return gaveUp(`HTTP ${res?.status ?? "no response"}`);
    const data = await res.json();
    const text = (data?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    const match = text.match(/\[[\s\S]*\]/);
    if (!match) return gaveUp(`no list in the answer, stop_reason ${data?.stop_reason || "unknown"}`);
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, 5)
      .filter((item) => item && String(item.title || "").trim())
      .map((item) => ({
        layer: String(item.layer || "").toLowerCase() === "friction" ? "friction" : "taste",
        authority: "advisory",
        source: usedModel,
        ...(typeof item.page === "string" && item.page.startsWith("/") ? { page: item.page.slice(0, 120) } : {}),
        title: String(item.title).replace(/\bpersona\b/gi, "customer").trim().slice(0, 120),
        detail: String(item.detail || "").replace(/\bpersona\b/gi, "customer").trim().slice(0, 360),
        recommendation: String(item.recommendation || "").replace(/\bpersona\b/gi, "customer").trim().slice(0, 300),
      }));
  } catch (error) {
    console.error(`first impressions: none (${error?.name || "error"})`);
    return [];
  }
}

const LAYER_ALIASES = Object.freeze({
  bug: "bugs",
  bugs: "bugs",
  defect: "bugs",
  friction: "friction",
  usability: "friction",
  ux: "friction",
  assistant: "friction",
  taste: "taste",
  revenue: "taste",
  growth: "taste",
  views: "taste",
  positioning: "taste",
});

export function normalizeFeedbackLayer(layer) {
  return LAYER_ALIASES[String(layer || "").trim().toLowerCase()] || "bugs";
}

/**
 * Assemble a 3-layer feedback report that preserves ADR-0005's observe-vs-judge boundary:
 * only deterministic `bugs` carry gate authority; `friction` is observable; `taste` is advisory.
 */
export function buildLayeredFeedbackReport({
  target = "",
  personas = [],
  items = [],
  savedFlows = [],
  mapSummary = null,
} = {}) {
  const bugs = [];
  const friction = [];
  const taste = [];

  for (const raw of items || []) {
    if (!raw || !String(raw.title || "").trim()) continue;
    const layer = normalizeFeedbackLayer(raw.layer || raw.category);
    const hasMachineEvidence = Boolean(String(raw.evidence || "").trim() && raw.authority === "deterministic");
    const bugAuthority = raw.authority === "deterministic"
      ? (hasMachineEvidence || raw.deterministic === true ? "deterministic" : "model-observed")
      : (raw.authority || "model-observed");
    const entry = {
      layer,
      authority: layer === "bugs" ? bugAuthority : layer === "friction" ? "observable" : "advisory",
      severity: String(raw.severity || (layer === "bugs" ? "high" : "medium")).toLowerCase(),
      persona: String(raw.persona || "").trim() || undefined,
      surface: String(raw.surface || raw.screen || raw.url || "").trim() || undefined,
      title: String(raw.title).trim(),
      detail: String(raw.detail || raw.impact || "").trim() || undefined,
      evidence: String(raw.evidence || "").trim() || undefined,
      recommendation: String(raw.recommendation || raw.fix || "").trim() || undefined,
      recordedAt: raw.recordedAt || new Date().toISOString(),
    };
    if (layer === "bugs") bugs.push(entry);
    else if (layer === "friction") friction.push(entry);
    else taste.push(entry);
  }

  return {
    kind: "tapp-layered-feedback",
    target,
    generatedAt: new Date().toISOString(),
    personas: personas.map((p) => ({ id: p.id, name: p.name, device: p.device, goal: p.goal })),
    mapSummary,
    savedFlows,
    counts: { bugs: bugs.length, friction: friction.length, taste: taste.length, total: bugs.length + friction.length + taste.length },
    bugs,
    friction,
    taste,
  };
}

/** Render a concise, human-readable 3-layer report for terminal, Studio, or disk output. */
export function formatLayeredFeedbackMarkdown(report) {
  const detBugs = (report.bugs || []).filter((b) => b.authority === "deterministic").length;
  const obsBugs = (report.bugs || []).length - detBugs;
  const bugSummary = detBugs && obsBugs
    ? `${detBugs} verified + ${obsBugs} observed defect(s)`
    : detBugs
    ? `${detBugs} verified defect(s)`
    : `${report.counts.bugs} observed issue(s)`;
  const lines = [
    `# Customer Visit & Feedback Report${report.target ? ` — ${report.target}` : ""}`,
    "",
    `**Summary:** ${bugSummary} · ${report.counts.friction} usability/friction item(s) · ${report.counts.taste} growth/positioning idea(s) (advisory)`,
  ];
  if (report.mapSummary) lines.push(`**Map:** ${report.mapSummary}`);
  if (report.savedFlows?.length) lines.push(`**Repeatable Checks Saved:** ${report.savedFlows.map((f) => `\`${f}\``).join(", ")}`);

  const section = (heading, subtitle, list) => {
    lines.push("", `## ${heading}`, `_${subtitle}_`, "");
    if (!list.length) { lines.push("- None observed."); return; }
    for (const item of list) {
      const tag = item.layer === "bugs" ? (item.authority === "deterministic" ? "verified" : "observed") : "";
      const meta = [item.severity, tag, item.persona, item.surface].filter(Boolean).join(" · ");
      lines.push(`- **${item.title}**${meta ? ` _(${meta})_` : ""}`);
      if (item.detail) lines.push(`  - ${item.detail}`);
      if (item.recommendation) lines.push(`  - **Fix / Idea:** ${item.recommendation}`);
      if (item.evidence) lines.push(`  - **Evidence:** ${item.evidence}`);
    }
  };

  section("1. What's Broken", "Technical or functional defects — tagged verified (machine evidence) vs observed (AI visitor).", report.bugs);
  section("2. Where Customers Get Stuck", "Layout, clarity, speed, or assistant-readiness barriers.", report.friction);
  section("3. How to Grow Sales or Views (Advisory)", "Customer-grounded product, messaging, and conversion improvements — advisory only.", report.taste);
  return lines.join("\n") + "\n";
}

/**
 * Append a confirmed finding to a durable JSONL + Markdown checkpoint file immediately so an
 * interrupted or quota-limited run never loses work gathered before the stop.
 */
export function appendFeedbackCheckpoint(checkpointDir, item, { target = "", personas = [], savedFlows = [] } = {}) {
  const dir = path.resolve(checkpointDir);
  fs.mkdirSync(dir, { recursive: true });
  const jsonlPath = path.join(dir, "findings.jsonl");
  const reportPath = path.join(dir, "feedback-report.md");
  const stamped = { ...item, layer: normalizeFeedbackLayer(item?.layer || item?.category), recordedAt: new Date().toISOString() };
  fs.appendFileSync(jsonlPath, JSON.stringify(stamped) + "\n", "utf8");
  const all = fs.readFileSync(jsonlPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
  const report = buildLayeredFeedbackReport({ target, personas, items: all, savedFlows });
  fs.writeFileSync(reportPath, formatLayeredFeedbackMarkdown(report), "utf8");
  return { count: all.length, jsonlPath, reportPath, counts: report.counts };
}
