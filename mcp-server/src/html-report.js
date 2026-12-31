// Static HTML evidence report for a capture — the human-shareable artifact of a QA run.
// One self-contained page written INTO the capture dir, referencing the sibling
// screenshots by relative path, so the whole dir travels as a unit (zip it, attach it,
// open it). No dependencies, no network, works from file://.
//
// This is the "champion artifact": the free-tool user forwards it to the person who can
// buy the gate. Keep it honest — it renders exactly what the verdict pipeline produced.

import fs from "fs";
import path from "path";
import { buildQaReport, observationBadge, observationSummary } from "./report.js";
import { splitObservations } from "./page-observations.js";

const SEV_COLOR = { critical: "#cf222e", high: "#bc4c00", medium: "#9a6700", low: "#57606a" };

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const VALID_PLATFORMS = new Set(["web", "android", "ios"]);

// Recover a capture's platform when no in-memory report is available. Prefer the run's persisted
// metadata (ui-map.json → app.platforms) — it is authoritative and survives a renamed folder — and
// fall back to the capture-id prefix (ios-*/web-*/android-*, with unprefixed iOS as a legacy case) only for captures that
// predate the map. Defaults to ios if nothing is resolvable, matching buildQaReport's own default.
export function capturePlatform(captureDir) {
  try {
    const map = JSON.parse(fs.readFileSync(path.join(captureDir, "ui-map.json"), "utf8"));
    const fromMap = (map?.app?.platforms || []).find((p) => VALID_PLATFORMS.has(p));
    if (fromMap) return fromMap;
  } catch { /* no map, unreadable, or no valid platform — fall back to the id prefix */ }
  const base = path.basename(captureDir);
  return base.startsWith("web-") ? "web" : base.startsWith("android-") ? "android" : "ios";
}

// Two capture layouts exist: web runs write state_*.png at the capture root; iOS runs
// export XCUITest attachments into screenshots/ as UUID files with a manifest carrying
// the human-readable state_N_<Screen> names.
export function collectShots(captureDir) {
  const root = fs
    .readdirSync(captureDir)
    .filter((f) => /\.(?:png|jpe?g)$/i.test(f) && f.startsWith("state_"))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((f) => ({ src: f, caption: f.replace(/^state_\d+_/, "").replace(/\.(?:png|jpe?g)$/i, "").replace(/[-_]/g, " ") }));
  if (root.length) return root;

  const maniPath = path.join(captureDir, "screenshots", "manifest.json");
  if (!fs.existsSync(maniPath)) return [];
  try {
    const mani = JSON.parse(fs.readFileSync(maniPath, "utf8"));
    return mani
      .flatMap((m) => m.attachments || [])
      .filter((a) => /^(state|final_state)_/.test(a.suggestedHumanReadableName || ""))
      .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
      .map((a) => ({
        src: "screenshots/" + a.exportedFileName,
        caption:
          (a.suggestedHumanReadableName || "")
            .replace(/^final_state_\d*_?/, "final state ")
            .replace(/^state_\d+_/, "")
            .replace(/_?\d*_?[0-9A-F]{8}-[0-9A-F-]{27}\.png$/i, "")
            .replace(/\.png$/, "")
            .replace(/[-_]/g, " ")
            .trim() || "screen",
      }));
  } catch {
    return [];
  }
}

export function writeHtmlReport(captureDir, { report, label = "", recordingWarning = "" } = {}) {
  // Rebuild path (e.g. `tapp report`): no report object is passed, so buildQaReport would default to
  // native — rendering a web/android page with the wrong "Checked / Not checked" scope, overclaiming
  // native checks it never ran. Recover the run's real platform (metadata first, id prefix as a
  // legacy fallback). When a report object IS passed (explore/init), it is already correct.
  const r = report || buildQaReport(path.join(captureDir, "ocqa-markers.txt"), { platform: capturePlatform(captureDir) });
  if (!r) return null;

  const shots = collectShots(captureDir);
  const video = ["exploration.mp4", "exploration.webm", "exploration.mov"].find((f) => fs.existsSync(path.join(captureDir, f)));

  const dedupeFindings = (list = []) => {
    const byKey = new Map();
    for (const f of list) {
      if (!f) continue;
      const key = `${f.type || f.category || "finding"}|${f.target ?? f.title}`;
      const page = f.screen || f.url || "";
      const existing = byKey.get(key);
      if (existing) {
        if (page && !existing._pages.includes(page)) existing._pages.push(page);
        existing._count += 1;
        continue;
      }
      byKey.set(key, { ...f, _pages: page ? [page] : [], _count: 1 });
    }
    return [...byKey.values()];
  };

  const renderFinding = (f, { showEvidence = true } = {}) => {
    const where = f._pages?.length > 1
      ? `${f._pages.length} pages (e.g. ${f._pages[0]})`
      : (f.screen || f.url || "");
    const countBadge = f._count > 1 && (!f._pages || f._pages.length <= 1) ? ` <span class="pill-muted">${f._count}×</span>` : "";
    return `<li class="finding-card">
  <div class="finding-head">
    <span class="sev" style="background:${SEV_COLOR[f.severity] || "#57606a"}">${esc(f.severity || "info")}</span>
    <span class="finding-title">${esc(f.title)}</span>${countBadge}
  </div>
  ${where ? `<div class="dim where">${esc(where)}</div>` : ""}
  ${f.crashReport ? `<div class="dim">crash report: ${esc(f.crashReport)}</div>` : ""}
  ${f.attributionNote ? `<div class="dim">${esc(f.attributionNote)}</div>` : ""}
  ${f.aiAnalysis ? `<div class="ai"><strong>Why it matters:</strong> ${esc(f.aiAnalysis)}</div>` : ""}
  ${f.suggestedFix ? `<div class="ai"><strong>Suggested fix:</strong> ${esc(f.suggestedFix)}</div>` : ""}
  ${showEvidence && f.evidence && fs.existsSync(path.join(captureDir, f.evidence))
      ? `<a class="evidence" href="${esc(f.evidence)}"><img loading="lazy" src="${esc(f.evidence)}" alt="The specific control named above, scrolled into view"></a>`
      : ""}
</li>`;
  };

  // Deduplicate across pages and separate real defects, notable usability/content/assistant items,
  // and low-signal CSS/accessibility lint (collapsed at the bottom so it never buries real signal).
  const { notable: rawNotable, lint: rawLint } = splitObservations(r.findings || []);
  const notable = dedupeFindings(rawNotable);
  const lint = dedupeFindings(rawLint);
  const isRemark = (f) => ["polish", "agent", "assistant"].includes(f.category);
  const broken = notable.filter((f) => !isRemark(f));
  const polishAndAssistants = notable.filter((f) => isRemark(f));
  const suggestedCustomers = Array.isArray(r.suggestedCustomers) ? r.suggestedCustomers : [];

  const brokenHtml = broken.length
    ? `<ul class="findings">${broken.map((f) => renderFinding(f)).join("\n")}</ul>`
    : r.inconclusive ? `<p class="dim">There was too little access to assess technical health.</p>`
    : `<div class="empty-ok">✓ Nothing technically broken was found across the checked pages.</div>`;

  // A visit is one person's account of the place: what they said, then each thing with the
  // picture of the moment it happened.
  const momentCard = (item, tone) => `<li class="finding-card ${tone}">
    <div class="finding-title">${esc(item.title)}</div>
    ${item.detail ? `<div class="ai">${esc(item.detail)}</div>` : ""}
    ${item.recommendation ? `<div class="ai"><strong>What would have helped:</strong> ${esc(item.recommendation)}</div>` : ""}
    ${item.shot && fs.existsSync(path.join(captureDir, item.shot)) ? `<a class="evidence" href="${esc(item.shot)}"><img loading="lazy" src="${esc(item.shot)}" alt="The screen at that moment"></a>` : ""}
  </li>`;
  const momentSection = (heading, items, tone) => (items.length ? `<section class="card"><h2>${heading}</h2><ul class="findings">${items.map((item) => momentCard(item, tone)).join("\n")}</ul></section>` : "");
  const visitNotes = r.visit?.notes || [];
  const visitHtml = r.visit ? `
${r.summary ? `<section class="card said"><p>${esc(r.summary)}</p><p class="dim">${esc(r.visit.who)}</p></section>` : ""}
${momentSection("Not working", r.findings || [], "bad")}
${momentSection("What put them off", visitNotes.filter((note) => !note.good), "")}
${momentSection("What won them over", visitNotes.filter((note) => note.good), "good")}` : "";

  const usabilityHtml = polishAndAssistants.length
    ? `<section class="card">
  <div class="section-head">
    <div>
      <div class="eyebrow">Observed on the page</div>
      <h2>Usability, content &amp; AI assistant notes <span class="pill-muted">${polishAndAssistants.length}</span></h2>
    </div>
  </div>
  <ul class="findings">${polishAndAssistants.map((f) => renderFinding(f)).join("\n")}</ul>
</section>`
    : "";

  const journeysHtml = suggestedCustomers.length
    ? `<section class="card">
  <div class="section-head">
    <div>
      <h2>Who might come here</h2>
    </div>
  </div>
  <div class="journey-grid">
    ${suggestedCustomers.map((c) => `<div class="journey-item">
      <div class="journey-title">${esc(c.avatar || "🛍️")} <strong>${esc(c.name)}</strong> <span class="pill-muted">${esc(/iphone|mobile|phone/i.test(String(c.device || "")) ? "Phone" : "Desktop")}</span></div>
      ${c.why ? `<p class="dim">${esc(c.why)}</p>` : ""}
      ${c.goal && !c.site ? `<p>${esc(c.goal)}</p>` : ""}
    </div>`).join("\n")}
  </div>
</section>`
    : "";

  const lintHtml = lint.map((f) => renderFinding(f, { showEvidence: false })).join("\n");

  const shotsHtml = shots
    .map(
      (s) =>
        `<figure><a href="${esc(s.src)}"><img loading="lazy" src="${esc(s.src)}" alt="${esc(s.caption)}"></a><figcaption>${esc(s.caption)}</figcaption></figure>`
    )
    .join("\n");

  const videoHtml = video
    ? `<section class="card"><h2>Recording — the full exploration</h2>\n<video controls preload="metadata" style="width:100%;border:1px solid #d0d7de;border-radius:8px" src="${esc(video)}"></video></section>`
    : recordingWarning
      ? `<section class="card"><h2>Recording</h2>\n<p class="warning">Unavailable: ${esc(recordingWarning)}. Screenshots were still captured.</p></section>`
      : "";

  const scopeList = (items) => (items || []).map((item) => `<li>${esc(item)}</li>`).join("\n");
  const scopeHtml = `<details class="drawer">
<summary>Technical scope &amp; coverage limits</summary>
<section class="scope">
<div><h2>Checked this run</h2><ul>${scopeList(r.checkedFor) || "<li class='dim'>No automated checks completed.</li>"}</ul></div>
<div><h2>Not checked this run</h2><ul>${scopeList(r.notChecked) || "<li class='dim'>No additional limitations recorded.</li>"}</ul></div>
${r.conditionsNotReached?.length ? `<div><h2>Conditions not reached</h2><ul>${scopeList(r.conditionsNotReached)}</ul></div>` : ""}
</section>
</details>`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tapp report — ${esc(label || path.basename(captureDir))}</title>
<style>
  :root { --bg:#0d1117; --card:#161b22; --line:#262c36; --text:#e6edf3; --muted:#8b949e; --green:#238636; --green-bg:rgba(35,134,54,.14); }
  * { box-sizing:border-box; }
  body { font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 960px; margin: 0 auto; padding: 2rem 1.25rem 3.5rem; background: var(--bg); color: var(--text); }
  a { color: #58a6ff; }
  h1 { font-size: 1.55rem; margin: 0 0 0.25rem; letter-spacing: -0.02em; }
  h2 { font-size: 1.12rem; margin: 0 0 0.55rem; }
  .eyebrow { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin-bottom: 0.2rem; }
  .meta { color: var(--muted); font-size: 0.88rem; margin-bottom: 0.6rem; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.75rem; margin: 1.1rem 0 1.25rem; }
  .stat { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 0.85rem 1rem; }
  .stat strong { display: block; font-size: 1.45rem; line-height: 1.15; }
  .stat small { color: var(--muted); font-size: 0.8rem; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1.15rem 1.25rem; margin: 1rem 0; }
  .section-head p { margin: 0 0 0.75rem; }
  .headline { background: rgba(88,166,255,.08); border: 1px solid rgba(88,166,255,.25); border-radius: 10px; padding: 0.85rem 1.05rem; margin: 0.85rem 0; font-size: 0.96rem; }
  .empty-ok { background: var(--green-bg); border: 1px solid rgba(46,160,67,.35); color: #7ee787; border-radius: 8px; padding: 0.75rem 0.95rem; font-weight: 500; }
  .warning { background: rgba(210,153,34,.14); border: 1px solid rgba(210,153,34,.4); color: #e3b341; border-radius: 8px; padding: 0.75rem 1rem; }
  .sev { color: #fff; border-radius: 999px; padding: 0.1rem 0.55rem; font-size: 0.73rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; flex-shrink: 0; }
  .pill-muted { display: inline-block; padding: 0.08rem 0.5rem; border-radius: 999px; font-size: 0.75rem; background: rgba(255,255,255,.07); color: var(--muted); font-weight: 500; }
  ul.findings { list-style: none; padding: 0; margin: 0; display: grid; gap: 0.65rem; }
  .finding-card { padding: 0.8rem 0.95rem; border-radius: 9px; border: 1px solid var(--line); background: rgba(255,255,255,.02); }
  .finding-head { display: flex; align-items: baseline; gap: 0.5rem; flex-wrap: wrap; }
  .finding-title { font-weight: 600; }
  .finding-card.good { border-left: 3px solid #2ea043; } .finding-card.bad { border-left: 3px solid #cf222e; }
  .said p { margin: 0; font-size: 1.02rem; } .said .dim { margin-top: 0.6rem; font-size: 0.88rem; }
  .where { font-size: 0.82rem; margin-top: 0.25rem; }
  .ai { color: #c9d1d9; font-size: 0.9rem; margin-top: 0.35rem; }
  .journey-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 0.75rem; }
  .journey-item { padding: 0.85rem 0.95rem; border-radius: 9px; border: 1px solid var(--line); background: rgba(255,255,255,.02); }
  .journey-item p { margin: 0.35rem 0 0; font-size: 0.88rem; }
  .journey-title { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; }
  a.evidence { display: block; margin-top: 0.5rem; max-width: 340px; }
  a.evidence img { width: 100%; border: 1px solid var(--line); border-radius: 6px; }
  .dim { color: var(--muted); }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 0.85rem; }
  figure { margin: 0; } figure img { width: 100%; aspect-ratio: 16/10; object-fit: cover; object-position: top; border: 1px solid var(--line); border-radius: 8px; background: #000; }
  figcaption { font-size: 0.8rem; color: var(--muted); text-align: center; padding-top: 0.3rem; }
  details.drawer { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 0.75rem 1rem; margin: 0.85rem 0; }
  details.drawer summary { cursor: pointer; font-weight: 600; color: var(--muted); }
  details.drawer[open] summary { margin-bottom: 0.75rem; color: var(--text); }
  .scope { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 0.8rem 1.5rem; }
  .scope h2 { font-size: 0.95rem; margin-bottom: 0.35rem; }
  .scope ul { margin-top: 0; padding-left: 1.2rem; color: var(--muted); font-size: 0.88rem; }
  table.trace { border-collapse: collapse; font-size: 0.85rem; width: 100%; }
  table.trace th, table.trace td { text-align: left; padding: 0.3rem 0.7rem 0.3rem 0; border-bottom: 1px solid var(--line); }
  table.trace th { color: var(--muted); font-weight: 600; }
  footer { margin: 2.2rem 0 0.5rem; color: var(--muted); font-size: 0.82rem; border-top: 1px solid var(--line); padding-top: 0.9rem; }
</style>
</head>
<body>
<h1>${r.visit ? esc(r.headline) : `${esc(observationBadge(r))} <span class="dim">· ${esc(observationSummary(r))}</span>`}</h1>
<div class="meta">${esc(label)}${r.captureContext ? ` · ${esc([r.captureContext.device, r.captureContext.viewport ? `${r.captureContext.viewport.width}×${r.captureContext.viewport.height}` : null].filter(Boolean).join(" "))}` : ""}</div>
${r.visit ? "" : `<div class="headline">${esc(r.understanding || r.headline)}</div>`}
${r.credentialWarning ? `<div class="warning">${esc(r.credentialWarning)}</div>` : ""}

${r.visit ? visitHtml : `<div class="stats">
  <div class="stat"><strong>${shots.length || r.screensExplored || 0}</strong><small>Pages captured</small></div>
  <div class="stat"><strong>${broken.length}</strong><small>Broken items</small></div>
  <div class="stat"><strong>${polishAndAssistants.length}</strong><small>Notes</small></div>
  <div class="stat"><strong>${lint.length}</strong><small>CSS / a11y lint</small></div>
</div>

<section class="card">
  <div class="eyebrow">Technical health</div>
  <h2>What's broken</h2>
  ${brokenHtml}
</section>

${usabilityHtml}
${r.publicPreview?.links?.length ? `<details class="drawer">
  <summary>Navigation in the public HTML · ${esc(r.publicPreview.title)}</summary>
  <p class="dim">These links appeared in the page source. Tapp did not open or test them.</p>
  <ul>${r.publicPreview.links.map((link) => `<li>${esc(link.label)} <span class="dim">${esc(link.href)}</span></li>`).join("")}</ul>
</details>` : ""}
${journeysHtml}`}

<section class="card">
  <h2>${r.visit ? "Along the way" : "Pages checked"}</h2>
  <div class="grid">
    ${shotsHtml || "<p class='dim'>No screenshots captured.</p>"}
  </div>
</section>

${videoHtml}

${lint.length ? `<details class="drawer">
  <summary>Accessibility &amp; CSS measurements (${lint.length} distinct item${lint.length === 1 ? "" : "s"}) — expand for raw details</summary>
  <p class="meta">Deduplicated across pages. These are automatic threshold checks (contrast, small text, tap targets), kept separate from real product issues.</p>
  <ul class="findings">${lintHtml}</ul>
</details>` : ""}

${Array.isArray(r.trace) && r.trace.length ? `<details class="drawer">
  <summary>Action trace (${r.trace.length} steps)</summary>
  <table class="trace"><thead><tr><th>t</th><th>action</th><th>target</th><th>screen</th></tr></thead><tbody>
  ${r.trace.map((a) => `<tr><td>${typeof a.t === "number" ? (a.t / 1000).toFixed(1) + "s" : "—"}</td><td>${esc(a.type || "")}</td><td>${esc(a.target || "")}</td><td>${esc(a.screen || "")}</td></tr>`).join("\n")}
  </tbody></table>
</details>` : ""}

${scopeHtml}

<footer>Generated by <a href="https://runtapp.com">Tapp</a> — observation evidence, not a release verdict.</footer>
</body>
</html>
`;
  const out = path.join(captureDir, "report.html");
  fs.writeFileSync(out, html);
  return out;
}
