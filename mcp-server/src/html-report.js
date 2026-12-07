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
    .filter((f) => f.endsWith(".png") && f.startsWith("state_"))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((f) => ({ src: f, caption: f.replace(/^state_\d+_/, "").replace(/\.png$/, "").replace(/[-_]/g, " ") }));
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
  const video = ["exploration.webm", "exploration.mov"].find((f) => fs.existsSync(path.join(captureDir, f)));

  const renderFinding = (f) => `<li>
  <span class="sev" style="background:${SEV_COLOR[f.severity] || "#57606a"}">${esc(f.severity)}</span>
  ${esc(f.title)}${f.screen ? ` <span class="dim">— on ${esc(f.screen)}</span>` : ""}${f.url ? ` <span class="dim">— ${esc(f.url)}</span>` : ""}
  ${f.crashReport ? `<div class="dim">crash report: ${esc(f.crashReport)}</div>` : ""}
  ${f.attributionNote ? `<div class="dim">${esc(f.attributionNote)}</div>` : ""}
  ${f.aiAnalysis ? `<div class="ai">why: ${esc(f.aiAnalysis)}</div>` : ""}
  ${f.suggestedFix ? `<div class="ai">fix: ${esc(f.suggestedFix)}</div>` : ""}
  ${f.evidence && fs.existsSync(path.join(captureDir, f.evidence))
      ? `<a class="evidence" href="${esc(f.evidence)}"><img loading="lazy" src="${esc(f.evidence)}" alt="The specific control named above, scrolled into view"></a>`
      : ""}
</li>`;
  // The same split the CLI prints: a contrast ratio and an unfinished sentence are not peers,
  // and a list sorted only by severity buries the second under thirty of the first.
  const { notable: actionable, lint } = splitObservations(r.findings);
  const findingsHtml = actionable.length ? actionable.map(renderFinding).join("\n") : "<li>None found ✨</li>";
  const lintHtml = lint.map(renderFinding).join("\n");

  const shotsHtml = shots
    .map(
      (s) =>
        `<figure><a href="${esc(s.src)}"><img loading="lazy" src="${esc(s.src)}" alt="${esc(s.caption)}"></a><figcaption>${esc(s.caption)}</figcaption></figure>`
    )
    .join("\n");

  const videoHtml = video
    ? `<h2>Recording — the full exploration</h2>\n<video controls preload="metadata" style="width:100%;border:1px solid #d0d7de;border-radius:8px" src="${esc(video)}"></video>`
    : recordingWarning
      ? `<h2>Recording</h2>\n<p class="warning">Unavailable: ${esc(recordingWarning)}. Screenshots were still captured.</p>`
      : "";

  const scopeList = (items) => (items || []).map((item) => `<li>${esc(item)}</li>`).join("\n");
  const scopeHtml = `<section class="scope">
<div><h2>Checked this run</h2><ul>${scopeList(r.checkedFor) || "<li class='dim'>No automated checks completed.</li>"}</ul></div>
<div><h2>Not checked this run</h2><ul>${scopeList(r.notChecked) || "<li class='dim'>No additional limitations recorded.</li>"}</ul></div>
${r.conditionsNotReached?.length ? `<div><h2>Conditions not reached</h2><ul>${scopeList(r.conditionsNotReached)}</ul></div>` : ""}
</section>`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tapp report — ${esc(label || path.basename(captureDir))}</title>
<style>
  body { font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 900px; margin: 2rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.6rem; margin-bottom: 0.2rem; }
  .meta { color: #57606a; margin-bottom: 1.2rem; }
  .headline { background: #f6f8fa; border-radius: 8px; padding: 0.9rem 1.1rem; margin: 1rem 0; }
  .warning { background: #fff8c5; border: 1px solid #d4a72c; border-radius: 8px; padding: 0.75rem 1rem; }
  .scope { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 0.8rem 1.5rem; }
  .scope h2 { font-size: 1.05rem; margin-bottom: 0.35rem; }
  .scope ul { margin-top: 0; padding-left: 1.2rem; }
  .sev { color: #fff; border-radius: 4px; padding: 0.05rem 0.45rem; font-size: 0.78rem; font-weight: 600; margin-right: 0.4rem; }
  ul.findings { padding-left: 1.1rem; } ul.findings li { margin-bottom: 0.6rem; }
  table.trace { border-collapse: collapse; font-size: 0.88rem; width: 100%; }
  table.trace th, table.trace td { text-align: left; padding: 0.25rem 0.7rem 0.25rem 0; border-bottom: 1px solid #eceef1; }
  table.trace th { color: #57606a; font-weight: 600; }
  .ai { color: #57606a; font-size: 0.88rem; margin: 0.15rem 0 0 0.2rem; }
  a.evidence { display: block; margin: 0.4rem 0 0 0.2rem; max-width: 360px; }
  a.evidence img { width: 100%; border: 1px solid #d0d7de; border-radius: 6px; }
  .dim { color: #57606a; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 0.8rem; }
  figure { margin: 0; } figure img { width: 100%; border: 1px solid #d0d7de; border-radius: 6px; }
  figcaption { font-size: 0.8rem; color: #57606a; text-align: center; padding-top: 0.2rem; }
  footer { margin: 2.5rem 0 1rem; color: #57606a; font-size: 0.85rem; border-top: 1px solid #d0d7de; padding-top: 0.8rem; }
</style>
</head>
<body>
<h1>${esc(observationBadge(r))} <span class="dim">· ${esc(observationSummary(r))}</span></h1>
<div class="meta">${esc(label)} · evidence page (observation, not a release decision)</div>
${r.platform === "web" ? `<div class="meta">Deterministic basis: ${r.deterministicFindingCounts?.total || 0} deterministic finding(s); ${r.sampledFindingCounts?.total || 0} sampled probe finding(s) are advisory.</div>` : ""}
${r.captureContext ? `<div class="meta">Captured at ${esc([r.captureContext.device, r.captureContext.viewport ? `${r.captureContext.viewport.width}×${r.captureContext.viewport.height}` : null, r.captureContext.deviceScaleFactor ? `@${r.captureContext.deviceScaleFactor}x` : null].filter(Boolean).join(" "))} — every screenshot on this page shares these conditions.</div>` : ""}
<div class="headline">${esc(r.headline)}</div>
${r.credentialWarning ? `<div class="warning">${esc(r.credentialWarning)}</div>` : ""}
${scopeHtml}
<h2>Findings</h2>
<ul class="findings">
${findingsHtml}
</ul>
${lint.length ? `<h2>Presentation details <span class="dim">· ${lint.length} occurrence(s)</span></h2>
<div class="meta">Contrast ratios, tap-target sizes and text sizes, every occurrence on every page audited — the summary counts each distinct one once. Each is a measurement against a threshold, not a judgement about this page.</div>
<ul class="findings">
${lintHtml}
</ul>` : ""}
${Array.isArray(r.trace) && r.trace.length ? `<h2>Action trace — what was done, in order</h2>
<table class="trace"><thead><tr><th>t</th><th>action</th><th>target</th><th>screen</th></tr></thead><tbody>
${r.trace.map((a) => `<tr><td>${typeof a.t === "number" ? (a.t / 1000).toFixed(1) + "s" : "—"}</td><td>${esc(a.type || "")}</td><td>${esc(a.target || "")}</td><td>${esc(a.screen || "")}</td></tr>`).join("\n")}
</tbody></table>` : ""}
<h2>Evidence — every screen explored</h2>
<div class="grid">
${shotsHtml || "<p class='dim'>No screenshots captured.</p>"}
</div>
${videoHtml}
<footer>Generated by <a href="https://github.com/aarwitz/tapp">Tapp</a> — deterministic automated checks with explicit coverage limits. Review unchecked product risks before release.</footer>
</body>
</html>
`;
  const out = path.join(captureDir, "report.html");
  fs.writeFileSync(out, html);
  return out;
}
