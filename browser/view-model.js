export function productJourneyFlags({ status = {}, hasTarget = false, hasEvidence = false } = {}) {
  return [
    true,
    hasTarget,
    status.explored === true,
    status.reviewComplete === true,
    // A committed or promoted contract is not proof that it replayed on the
    // current revision. Only current validation evidence completes this step.
    status.validated === true,
    hasEvidence,
  ];
}

export function operationIsPending(status) {
  return ["queued", "claimed", "running"].includes(String(status || ""));
}

const WEB_TLDS = "com|org|net|io|co|ai|app|dev|shop|store|edu|gov|us|uk|ca|de|fr|se|gg|xyz|so|me|ly|tv|fm|news|tech|health|fit|club|nyc|site|online|info|biz";
const EMBEDDED_URL_RE = new RegExp(`(?:https?:\\/\\/[^\\s,;"'()<>]+|(?:^|[\\s(\"'@])((?:[A-Za-z0-9-]+\\.)+(?:${WEB_TLDS})(?:\\/[^\\s,;"'()<>]*)?))(?=$|[\\s.,;!?)\"'])`, "i");
const NL_INTENT_RE = /\b(check|test|try|see if|find|buy|order|book|booking|sign ?up|log ?in|login|checkout|cart|pretend|act as|as a|visit|explore|audit|review|why|broken|bugs?|ux|on iphone|on mobile|on phone|on desktop|customer|shopper|first[- ]time|pricing|flow|journey)\b/i;

function extractDeviceFromText(text) {
  return /\b(iphone|ios|mobile|phone|android)\b/i.test(text) ? "iPhone 13" : "desktop";
}

function extractCustomerNameFromText(text) {
  const asMatch = text.match(/\bas (?:a |an )?([^,.;!?]{3,42}?)(?:\s+(?:on|at|to|trying|who|buying|booking|ordering|checking|testing)\b|[.,;!?]|$)/i);
  if (asMatch?.[1]) {
    const label = asMatch[1].trim();
    return label.charAt(0).toUpperCase() + label.slice(1);
  }
  const pretendMatch = text.match(/\b(?:pretend(?: you(?:'re| are))?|act as)\s+(?:a |an )?([^,.;!?]{3,42}?)(?:\s+(?:on|at|to|trying|who|buying|booking|ordering)\b|[.,;!?]|$)/i);
  if (pretendMatch?.[1]) {
    const label = pretendMatch[1].trim();
    return label.charAt(0).toUpperCase() + label.slice(1);
  }
  return "Custom Visitor";
}

// What a person typed into "Point tapp at your app." — classified the same way on the server.
// Order matters: a GitHub URL is a URL, so it is checked before the generic http(s) rule.
export function classifyPrompt(raw) {
  const input = String(raw || "").trim();
  if (!input) return { kind: "empty", value: "" };
  const github = input.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i) || input.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/);
  if (github && !/^https?:\/\/(?!(?:www\.)?github\.com)/i.test(input) && !input.startsWith("/") && !input.startsWith("~")) {
    return { kind: "github", value: github[1].replace(/\.git$/, "") };
  }
  if (/^https?:\/\/\S+$/i.test(input)) return { kind: "url", value: input };
  if (/\.apk$/i.test(input)) return { kind: "apk", value: input };
  if (/\.app\/?$/i.test(input) && /[\/~]/.test(input)) return { kind: "app", value: input.replace(/\/$/, "") };
  // Reverse-DNS reads as a bundle id (com.company.app); a hostname puts the TLD last (company.com).
  if (/^(?:com|org|net|io|co|dev|app|ai|me|us|uk|de|fr|se|edu|gov)\.[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+$/i.test(input)) return { kind: "bundle", value: input };
  if (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(?:\/\S*)?$/.test(input)) return { kind: "url", value: `https://${input}` };
  if (input.startsWith("/") || input.startsWith("~") || input.startsWith("./") || input.startsWith("../")) return { kind: "path", value: input };
  // Natural language containing an explicit URL or domain (e.g. "check checkout on yourshop.com on iPhone").
  const embedded = input.match(EMBEDDED_URL_RE);
  if (embedded) {
    const rawTarget = (embedded[1] || embedded[0]).trim().replace(/[.,;!?)\"']+$/, "");
    if (!/@/.test(rawTarget) && !/^(?:com|org|net|io|co|dev|app|ai)\.[a-z0-9-]+\.[a-z0-9-]+$/i.test(rawTarget)) {
      const normalizedUrl = /^https?:\/\//i.test(rawTarget) ? rawTarget : `https://${rawTarget}`;
      const surrounding = input.replace(rawTarget, " ").replace(/\s+/g, " ").trim();
      if (surrounding.length >= 3) {
        return {
          kind: "url",
          value: normalizedUrl,
          goal: input,
          customerName: extractCustomerNameFromText(input),
          device: extractDeviceFromText(input),
          naturalLanguage: true,
        };
      }
      return { kind: "url", value: normalizedUrl };
    }
  }
  const words = input.split(/\s+/).filter(Boolean);
  if (words.length >= 5 || (words.length >= 3 && NL_INTENT_RE.test(input))) {
    return {
      kind: "business",
      value: input,
      goal: input,
      customerName: extractCustomerNameFromText(input),
      device: extractDeviceFromText(input),
      naturalLanguage: true,
    };
  }
  return { kind: "business", value: input };
}

// Renders one engine progress line as a chat line: an emoji and the engine's own words. The
// text is never rewritten beyond trimming; the icon is derived from what the engine said.
const RULES = [
  [/^(?:Opened|Open(?:ing)?) /i, "📍"],
  [/^(?:Reached|Navigated to|Now on) /i, "🧭"],
  [/^(?:Tapped|Tap(?:ping)?|Clicked|Pressed) /i, "👆"],
  [/^(?:Typed|Filled|Entered|Type) /i, "⌨️"],
  [/^(?:Swiped|Swiping|Edge-swiping|Scrolled|Scrolling)/i, "↕️"],
  [/^(?:Went back|Back|Finished with .* going back|Going back)/i, "◀️"],
  [/^(?:Probing|Looking for|Checking)/i, "🔎"],
  [/^(?:Switching to|Switched to)/i, "🗂️"],
  [/sign(?:ed|ing)? in|login|logged in|credentials/i, "🔐"],
  [/screenshot|captured frame|snapshot/i, "📸"],
  [/^(?:Building|Compiling|Build )/i, "🔨"],
  [/^(?:Installing|Installed|Install )/i, "📦"],
  [/^(?:Launching|Launched|Booting|Booted|Starting the app|Opening the)/i, "📱"],
  [/^(?:Cloning|Connected |Cloned)/i, "🐙"],
  [/^(?:Inspecting|Detected|Found \d+ target|Reading the repository)/i, "🔎"],
  [/^(?:Audited|Auditing|Opening .* read-only)/i, "🔍"],
  [/^(?:Exploring|Explore )/i, "🧭"],
  [/^(?:Replaying|Replay |Running flow|Flow )/i, "▶️"],
  [/^(?:Gate|Release gate|Evaluating)/i, "⚖️"],
  [/^\d+\/\d+ actions/i, "⏳"],
  [/waiting|waited|settling/i, "⏳"],
  [/^(?:Timed out|Failed|Error|Could not)/i, "⚠️"],
];

export function narrate(entry = {}, { platform = "" } = {}) {
  const raw = String(entry.text || "").trim();
  if (!raw) return null;
  // The agent writes Markdown, so its line breaks are its lists and paragraphs: keep them.
  // Everything else is one line of status.
  const text = /^agent(?:-done)?$/.test(entry.phase || "") ? raw.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n") : raw.replace(/\s+/g, " ");
  // The person's own agent talking (ADR-0012): its words, the tapp tool it reached for, a tool
  // that answered with an error, and its final answer — each told apart at a glance.
  if (entry.phase === "agent") return { kind: "agent", icon: "🤖", text };
  // How the agent got there — the commands it ran and the ones that failed on the way — is kept
  // on the job, not said in the chat: an owner is told what they must do or decide, and sees the
  // rest when they ask. A failed command mid-turn is usually the agent finding its way; a turn that
  // could not finish is still said.
  if (entry.phase === "agent-tool") return { kind: "behind", icon: "🛠️", text };
  if (entry.phase === "agent-warning") return { kind: /^Tool error:/.test(text) ? "behind" : "warning", icon: "⚠️", text };
  // A screenshot one of tapp's tools showed the agent: the owner sees what the agent saw.
  if (entry.phase === "agent-shot" && entry.shot) return { kind: "shots", icon: "📸", text, shots: [{ src: entry.shot, href: entry.shot, caption: text }] };
  if (entry.phase === "agent-done") return { kind: "agent", icon: "✅", text };
  // Mapping a brand's surfaces (ADR-0013): each line is one surface and what was seen of it.
  if (entry.phase === "recon-start") return { kind: "step", icon: "✨", text };
  if (entry.phase === "recon-look") return { kind: "step", icon: "👀", text };
  if (entry.phase === "recon-node") return { kind: "step", icon: "🧭", text };
  // What tapp made of a page is the point of reading it: said in full, never folded into the steps.
  if (entry.phase === "recon-thought") return { kind: "agent", icon: "💬", text: text.replace(/[*_`]+(\S(?:.*?\S)?)[*_`]+/g, "$1") };
  if (entry.phase === "recon-design") return { kind: "step", icon: "✨", text };
  if (entry.phase === "brand") return { kind: "step", icon: "🧭", text };
  // Setting the machine up (ADR-0015): what tapp is installing, what is now ready, and the few
  // things only the person can finish.
  if (entry.phase === "setup") return { kind: "step", icon: "📦", text };
  if (entry.phase === "setup-done") return { kind: "step", icon: "✅", text };
  if (entry.phase === "setup-waiting") return { kind: "ask", icon: "👉", text };
  if (entry.phase === "setup-warning") return { kind: "warning", icon: "⚠️", text };
  const progress = text.match(/^(\d+)\/(\d+) actions(?: · (\d+) (?:states?|pages?|screens?)[^·]*)?/i);
  if (progress) return { kind: "progress", icon: "⏳", text, current: Number(progress[1]), total: Number(progress[2]), states: progress[3] ? Number(progress[3]) : null };
  for (const [pattern, icon] of RULES) {
    if (pattern.test(text)) {
      const kind = /^(?:Timed out|Failed|Error|Could not)/i.test(text) ? "warning" : "step";
      const deviceIcon = icon === "📱" ? (platform === "web" ? "🌐" : platform === "android" ? "🤖" : "📱") : icon;
      return { kind, icon: deviceIcon, text };
    }
  }
  return { kind: entry.phase && !["explore", "runtime"].includes(entry.phase) ? "phase" : "step", icon: entry.phase === "runtime" ? "⚙️" : "•", text };
}

// The line a running job shows in its banner: the newest one a person is meant to read.
export function latestSaid(progress = []) {
  return [...progress].reverse().find((entry) => String(entry.text || "").trim() && narrate(entry)?.kind !== "behind") || null;
}

// One short line for a status bar. The full words belong in the chat and nowhere else; a bar
// that repeats them is the same paragraph twice. The agent's own words are never a status.
export function statusLine(name = "", progress = []) {
  if (name === "agent") {
    const waiting = [...progress].reverse().find((entry) => entry.phase === "setup-waiting");
    return waiting ? "Waiting for you" : "Working on it…";
  }
  const text = String(latestSaid(progress)?.text || "").replace(/\s+/g, " ").replace(/\*\*/g, "").trim();
  return text.length > 70 ? `${text.slice(0, 67)}…` : text;
}

export function narrateFinding(finding = {}) {
  const severity = String(finding.severity || "info").toLowerCase();
  const icon = { critical: "🔴", high: "🟠", medium: "🟡", low: "⚪️" }[severity] || "•";
  const where = finding.screen ? ` on ${finding.screen}` : "";
  return { kind: "finding", severity, icon, text: `${finding.title || finding.message || finding.type || "Finding"}${where}` };
}

// The summary card at the end of a run: the gate's outcome when there is one, otherwise what the
// engine's headline says it observed. Never a score.
export function summarize(name, result = {}, { access = "" } = {}) {
  const report = result?.report || result;
  const gateOutcome = report?.gate?.outcome || (report?.gate?.failed === true ? "fail" : report?.gate ? "pass" : null);
  if (name === "audit") {
    if (result.purpose === "explore") {
      const count = (result.suggestedCustomers || []).length;
      return {
        tone: "ready",
        pill: `${count || 3} customer tests ready`,
        text: count
          ? `Read ${result.pagesAudited || 0} key page(s) and prepared ${count} customer test${count === 1 ? "" : "s"}. Press play on any customer in the window to watch them try your site.`
          : `Read ${result.pagesAudited || 0} key page(s).`,
      };
    }
    const issues = result.issueCount || 0;
    // A visitor only ever gets the read-only look; say what the next step is, because the
    // interesting part of any real application is behind its sign-in.
    const next = access === "anonymous" ? " Sign in and tapp will go inside — and ask you for a test account if it meets a sign-in." : "";
    // Three numbers, never merged: what is broken, what a person would notice and not like, and
    // what an assistant acting for a customer meets.
    const noticed = result.observationCount || 0;
    const assistants = result.forAssistantsCount || 0;
    const pill = issues ? `${issues} issue${issues === 1 ? "" : "s"}${noticed ? ` · ${noticed} to notice` : ""}${assistants ? ` · ${assistants} for assistants` : ""}`
      : noticed ? `${noticed} thing${noticed === 1 ? "" : "s"} a person would notice${assistants ? ` · ${assistants} for assistants` : ""}`
      : assistants ? `Nothing broken · ${assistants} for assistants` : "✓ Nothing broken observed";
    const noticedText = noticed ? ` It also found ${noticed} thing${noticed === 1 ? "" : "s"} a person would notice — faint text, controls too small to tap on a phone, copy nobody finished — listed under “Worth a look”.` : "";
    const assistantText = assistants ? ` An assistant acting for a customer — a shopping or browsing agent — would meet ${assistants} thing${assistants === 1 ? "" : "s"} here: a bot check, missing schema.org data, controls it cannot see — listed under “For assistants”. Whether one can finish a purchase takes clicks.` : "";
    return { tone: issues ? "caution" : noticed || assistants ? "caution" : "ready", pill, text: `${result.pagesAudited || 0} page(s) rendered read-only — nothing was clicked. ${issues ? "Each issue is listed in the run detail with the pages it appears on." : "Nothing is broken."}${noticedText}${assistantText}${next}` };
  }
  // A brand map: how many surfaces, how many could be seen, how many could not — with the
  // reasons in the rows. Never "all good" about a page that was not shown.
  if (name === "brand") {
    const counts = result?.counts || {};
    const hasWebsite = result?.website !== null;
    const total = (result?.surfaces || []).length + (hasWebsite ? 1 : 0);
    const unseen = (counts["not-checked"] || 0) + (counts.unreachable || 0);
    const webDown = result?.website?.check?.status === "unreachable";
    if (webDown) {
      const pill = `Website down · ${counts.ok || 0} of ${total} live`;
      const text = `${result?.name || "This business"}: ${result.website.check?.note || "Website could not be reached."}${counts.ok ? ` ${counts.ok} other surface${counts.ok === 1 ? " is" : "s are"} live.` : ""}`;
      return { tone: "caution", pill, text };
    }
    const pill = `${counts.ok || 0} of ${total} seen${counts.warning ? ` · ${counts.warning} missing` : ""}`;
    const text = `${result?.name || "This brand"}: ${(result?.surfaces || []).length} surface${(result?.surfaces || []).length === 1 ? "" : "s"} found from the website.${unseen ? ` ${unseen} could not be checked — each row says why; tapp never signs in to a social account.` : ""}`;
    return { tone: counts.warning ? "caution" : "neutral", pill, text };
  }
  // Setting this machine up: what tapp installed, what it could not, and what is waiting on the
  // person. Never "ready" when something still needs them.
  if (name === "setup") {
    const steps = result?.steps || [];
    const done = steps.filter((step) => step.done).length;
    const waiting = steps.filter((step) => step.waiting);
    const failed = steps.filter((step) => step.error);
    const pill = failed.length ? `${done} installed · ${failed.length} failed` : waiting.length ? `${done} installed · ${waiting.length} needs you` : `✓ ${done} installed`;
    const text = [done ? `${done} thing${done === 1 ? "" : "s"} installed on this machine.` : "Nothing new to install.",
      waiting.length ? waiting.map((step) => step.waiting).join(" ") : "",
      failed.length ? `Could not finish: ${failed.map((step) => step.error).join("; ")}` : ""].filter(Boolean).join(" ");
    return { tone: failed.length ? "caution" : waiting.length ? "caution" : "ready", pill, text };
  }
  if (name === "persona-team") {
    const runs = Array.isArray(result?.runs) ? result.runs : [];
    const failedRuns = runs.filter((r) => r?.isError);
    if (runs.length && failedRuns.length === runs.length) {
      return {
        tone: "caution",
        pill: "Customer test interrupted",
        text: failedRuns[0]?.error || "The customer test stopped unexpectedly before finishing.",
      };
    }
    const counts = result?.report?.counts || {};
    const bugs = counts.bugs || 0;
    const friction = counts.friction || 0;
    const taste = counts.taste || 0;
    const pill = bugs ? `${bugs} broken · ${friction} friction · ${taste} growth` : friction ? `${friction} friction · ${taste} growth` : "✓ Customer test complete";
    const summaryBase = runs.map((r) => r.summary || (r.isError && r.error ? `Error: ${r.error}` : "")).filter(Boolean).join("\n\n").slice(0, 2200)
      || `Customer test finished — ${bugs} broken, ${friction} friction, ${taste} growth idea(s).`;
    const layers = result?.report?.layers || {};
    const highlights = [
      ...(layers.bugs || []).slice(0, 3).map((item) => `- Broken: ${item.title}`),
      ...(layers.friction || []).slice(0, 3).map((item) => `- Friction: ${item.title}`),
      ...(layers.taste || []).slice(0, 3).map((item) => `- Growth idea: ${item.title}`),
    ];
    const summaryText = highlights.length ? `${summaryBase}\n\n${highlights.join("\n")}` : summaryBase;
    return { tone: bugs || failedRuns.length ? "caution" : "ready", pill, text: summaryText };
  }
  // A chat turn with the agent: what it said last, and how many turns it took. Never a verdict.
  if (name === "agent") {
    const turns = Number(result?.turns) || 0;
    return { tone: result?.isError ? "caution" : "ready", pill: result?.isError ? "Stopped" : `✓ ${turns} turn${turns === 1 ? "" : "s"}`, text: String(result?.text || "Done.").slice(0, 4000) };
  }
  if (gateOutcome) {
    const tone = { pass: "ready", fail: "blocked", inconclusive: "caution" }[gateOutcome] || "caution";
    const pill = { pass: "✓ Ready to merge", fail: "× Do not merge", inconclusive: "◐ Inconclusive" }[gateOutcome];
    return { tone, pill, text: (report.gate?.reasons || [report.headline || "Release gate completed."]).join(" · ") };
  }
  if (report?.inconclusive) return { tone: "caution", pill: "◐ Inconclusive", text: report.headline || "Exploration could not see enough to conclude." };
  if (report?.headline) return { tone: "neutral", pill: `${report.screensExplored || 0} screens · ${report.actionsPerformed || 0} actions · ${(report.findings || []).length} findings`, text: /not a release decision/i.test(report.headline) ? report.headline : `${report.headline} An observation, not a release decision.` };
  return { tone: "neutral", pill: "Done", text: `${name} completed.` };
}

// ---------------------------------------------------------------------------
// Findings, grouped so a run can be read (TM-794)
// ---------------------------------------------------------------------------
// The engine keeps every finding distinct — its signature is type|screen|target, so two dead
// buttons on one screen stay two findings and fixing one while breaking the other still reads as
// a change. That identity is right for regressions and wrong for reading: one site-wide contrast
// problem arrives as thirty-four lines and buries the two things worth fixing. Grouping is
// therefore a view concern only. Nothing here drops a finding; every one of them is inside a group.

const SEVERITY_ORDER = ["critical", "high", "medium", "low", "info"];
const severityRank = (value) => {
  const index = SEVERITY_ORDER.indexOf(String(value || "info").toLowerCase());
  return index === -1 ? SEVERITY_ORDER.length : index;
};

function prettyType(value) {
  const text = String(value || "finding").replace(/[_-]+/g, " ").trim();
  return text ? text[0].toUpperCase() + text.slice(1) : "Finding";
}

// The group's name is the engine's own words where the group agrees on them: the longest prefix
// every title shares, cut back to a word boundary. Thirty-four titles starting `Hard to read: "…`
// name themselves "Hard to read". When they share too little to be a name, fall back to the type.
function groupLabel(items, type) {
  const titles = items.map((item) => String(item?.title || "")).filter(Boolean);
  if (!titles.length) return prettyType(type);
  if (titles.length === 1) return titles[0];
  let prefix = titles[0];
  for (const title of titles.slice(1)) {
    let index = 0;
    while (index < prefix.length && index < title.length && prefix[index] === title[index]) index += 1;
    prefix = prefix.slice(0, index);
    if (!prefix) break;
  }
  // The shared prefix usually stops inside a word — `Hard to read: "S` for "Services" and
  // "Scope…". Drop that partial word, unless the prefix is a whole title (identical titles on
  // different screens), where the last word really is the engine's and keeping it is right.
  const cut = titles.includes(prefix) ? prefix : prefix.replace(/\S+$/u, "");
  const trimmed = cut.replace(/[\s"'‘’“”:;,.\-—(\[]+$/u, "").trim();
  return trimmed.length >= 8 ? trimmed : prettyType(type);
}

export function groupFindings(findings = []) {
  const groups = new Map();
  for (const finding of findings) {
    if (!finding) continue;
    const type = String(finding.type || finding.category || "finding");
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(finding);
  }
  return [...groups.entries()]
    .map(([type, items]) => {
      const severity = [...items].sort((a, b) => severityRank(a.severity) - severityRank(b.severity))[0]?.severity || "info";
      const screens = [...new Set(items.map((item) => item.screen).filter(Boolean))];
      return {
        type,
        label: groupLabel(items, type),
        severity: String(severity).toLowerCase(),
        count: items.length,
        screens,
        // Worst first inside the group too, so opening it does not start on a trailing low.
        items: [...items].sort((a, b) => severityRank(a.severity) - severityRank(b.severity)),
      };
    })
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || b.count - a.count || a.label.localeCompare(b.label));
}

// The row of counts above the list, worst kind first. It is counted from the findings
// themselves, so it can never claim a severity the list below it does not show.
export function severityTally(items = []) {
  const counts = new Map();
  for (const item of items) {
    if (!item) continue;
    const severity = String(item.severity || "info").toLowerCase();
    counts.set(severity, (counts.get(severity) || 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => severityRank(a) - severityRank(b))
    .map(([severity, count]) => ({ severity, count }));
}

// ---------------------------------------------------------------------------
// Coverage: the shape of what a run walked through (TM-794)
// ---------------------------------------------------------------------------
// Every capture already holds the map the engine built from its own markers: screens it reached,
// and the action that led from one to the next. Nothing here measures anything — it arranges what
// the engine recorded into columns by distance from the screen the run started on, and joins each
// screen to the stills written beside it. A screen the engine saw but never recorded a way into
// is listed as such rather than quietly placed next to the others.

const screenKey = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// `tap "Pricing"`, `open /solutions`, `back` — the engine's own action, not a sentence about it.
export function transitionLabel(action = {}) {
  const type = String(action?.type || "").trim() || "goes to";
  const target = String(action?.target || "").trim();
  return target ? `${type} “${target}”` : type;
}

export function coverageGraph(uiMap, shots = [], { platform = "" } = {}) {
  const nodes = Array.isArray(uiMap?.nodes) ? uiMap.nodes : [];
  const edges = Array.isArray(uiMap?.edges) ? uiMap.edges : [];
  if (!nodes.length) return { screens: [], columns: [], counts: { screens: 0, transitions: 0 }, entryId: "", unreachable: [] };

  // The stills are named for the screen they are of (`state_3_pricing.png`), which is the node's
  // own key with its separators spelled differently. Match on that and nothing cleverer: a screen
  // with no still shows as a named card, never as a guess at someone else's picture.
  const byKey = new Map();
  for (const shot of shots) {
    const key = screenKey(shot?.caption);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(shot.src);
  }

  const entryId = uiMap?.app?.entryNodes?.[platform] || Object.values(uiMap?.app?.entryNodes || {})[0] || nodes[0].id;
  const outgoing = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of edges) {
    if (!outgoing.has(edge?.from)) continue;
    outgoing.get(edge.from).push(edge);
  }

  const depth = new Map([[entryId, 0]]);
  let frontier = [entryId];
  while (frontier.length) {
    const next = [];
    for (const id of frontier) {
      for (const edge of outgoing.get(id) || []) {
        if (!edge?.to || depth.has(edge.to) || !outgoing.has(edge.to)) continue;
        depth.set(edge.to, depth.get(id) + 1);
        next.push(edge.to);
      }
    }
    frontier = next;
  }

  const reachedDepth = Math.max(0, ...[...depth.values()]);
  const unreachable = nodes.filter((node) => !depth.has(node.id)).map((node) => node.id);
  const nameById = new Map(nodes.map((node) => [node.id, node.name || node.semanticKey || node.id]));

  const screens = nodes.map((node) => {
    const key = screenKey(node.semanticKey || node.name);
    // The engine marks a screen it met in a second structural state (`variant`, with the screen it
    // is a state of in `baseSemanticKey`). The stills are captioned by title, so they cannot tell
    // those apart. Fall back to the base screen's still for a variant and say that is what it is,
    // rather than either showing nothing or implying the picture is of this exact state.
    const base = node.variant ? screenKey(node.baseSemanticKey) : "";
    const matched = byKey.get(key) || (base ? byKey.get(base) || [] : []);
    const borrowed = !(byKey.get(key) || []).length && matched.length > 0;
    return {
      id: node.id,
      name: node.stateLabel || node.name || node.semanticKey || "Screen",
      key: node.semanticKey || key,
      variantOf: node.variant ? (node.name || node.baseSemanticKey || "") : "",
      // A screen the run never found a recorded way into sits in a column of its own, after the
      // ones it did — never implied to follow from the last screen simply by being drawn there.
      column: depth.has(node.id) ? depth.get(node.id) : reachedDepth + 1,
      reached: depth.has(node.id),
      shot: matched[0] || null,
      shotCount: matched.length,
      // True when the picture is of this screen in a different state than the one recorded here.
      shotIsOfBaseScreen: borrowed,
      controls: (node.controls || []).length,
      outgoing: (outgoing.get(node.id) || []).map((edge) => ({
        label: transitionLabel(edge.action),
        to: edge.to,
        toName: nameById.get(edge.to) || "",
      })),
    };
  });

  const columns = [];
  for (const screen of screens) {
    (columns[screen.column] ||= []).push(screen.id);
  }

  return {
    screens,
    columns: columns.map((column) => column || []),
    counts: { screens: nodes.length, transitions: edges.length },
    entryId,
    unreachable,
  };
}

// app.runtapp.com driving the runtime on this person's machine (ADR-0011 §4, join B). The
// runtime opens the hosted page with its own address and the launch secret in the URL FRAGMENT,
// which a browser never sends to the server — so the hosted Studio learns where the machine is
// without the cloud ever seeing the secret.
// The audit that belongs to a brand's website row: the newest read-only audit of the same host.
// A brand map says what a visitor is shown of each surface; the audit says what is broken on the
// website itself, what a person would notice and what an assistant meets (ADR-0014). The row
// carries both, so the brand page answers "can an assistant buy from me?" without opening a run.
export function latestAuditFor(audits = [], url = "") {
  const hostOf = (value) => { try { return new URL(value).host.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };
  const host = hostOf(url);
  if (!host) return null;
  const same = (audits || []).filter((audit) => hostOf(audit?.url) === host);
  if (!same.length) return null;
  return [...same].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
}

// The audit's three counts in one short line, never one number: "1 issue · 2 to notice · 2 for assistants".
export function auditCountsLine(audit) {
  if (!audit) return "";
  const issues = audit.issueCount ?? (audit.issues || []).length;
  const noticed = audit.observationCount ?? (audit.observations || []).length;
  const assistants = audit.forAssistantsCount ?? (audit.forAssistants || []).length;
  const parts = [issues ? `${issues} issue${issues === 1 ? "" : "s"}` : "nothing broken"];
  if (noticed) parts.push(`${noticed} to notice`);
  if (assistants) parts.push(`${assistants} for assistants`);
  return parts.join(" · ");
}

export function parseConnectFragment(hash = "") {
  const params = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  const origin = String(params.get("connect") || "").trim().replace(/\/$/, "");
  const token = String(params.get("token") || "").trim();
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(origin)) return null;
  if (!/^[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  return { origin, token };
}
