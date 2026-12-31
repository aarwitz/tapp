import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (relative) => fs.readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
const json = (relative) => JSON.parse(read(relative));
const landingRoot = fs.existsSync(new URL("../landing/index.html", import.meta.url)) ? "landing" : "docs";
const readLanding = (relative) => read(`${landingRoot}/${relative}`);
const hasPrivatePublicationTool = fs.existsSync(new URL("../tools/sync-public.sh", import.meta.url));

const shortDescription =
  "Let coding agents verify UI changes on real iOS, Android, and web surfaces, then enforce reviewed proof in deterministic CI.";

test("public package surfaces describe one Tapp product", () => {
  const pkg = json("package.json");
  const readme = read("README.md");
  const landing = readLanding("index.html");

  assert.equal(pkg.description, shortDescription);
  assert.match(readme, /^# Tapp$/m);
  assert.match(readme, /Tapp lets coding agents verify UI changes on real iOS, Android, and web surfaces/);
  assert.match(readme, /Only the repository-connected gate[\s\S]*`pass`, `fail`, or `inconclusive`/);
  assert.match(landing, /Point tapp at your app\./);

  for (const relative of [
    "README.md",
    "package.json",
    "action.yml",
    "server.json",
    ".claude-plugin/plugin.json",
    ".claude-plugin/marketplace.json",
    "vscode-extension/package.json",
    "vscode-extension/README.md",
    "mcp-server/README.md",
    "bin/tapp.js",
  ]) {
    const source = read(relative);
    assert.doesNotMatch(source, /ship with proof|Playwright for iOS|autonomous QA|Browser Product|One engine, every surface|live simulator panel/i, relative);
  }
  assert.doesNotMatch(
    landing,
    /ship with proof|Playwright for iOS|autonomous QA|Browser Product|One engine, every surface|live simulator panel/i,
    `${landingRoot}/index.html`,
  );
});

test("public onboarding leads with the skill and keeps one-line CLI fallback", () => {
  const readme = read("README.md");
  const landing = readLanding("index.html");
  const help = read("bin/tapp.js");

  for (const source of [readme, landing, help]) {
    assert.match(source, /npx -y skills add aarwitz\/tapp --skill tapp/);
  }
  assert.match(readme, /npx -y @aarwitz\/tapp@latest init \. --explore/);
  assert.match(landing, /npx -y @aarwitz\/tapp@latest app\b/);
  assert.doesNotMatch(landing, /npx -y @aarwitz\/tapp(?!@)/);
  assert.doesNotMatch(landing, /@aarwitz\/tapp app \.|#quickstart/);
  // The README is the short version; docs/REFERENCE.md carries the detail.
  const reference = read("docs/REFERENCE.md");
  assert.match(readme, /docs\/REFERENCE\.md/);
  assert.match(reference, /Inspecting, focused evidence, autonomous exploration, deterministic replay, and gating[\s\S]*need no MCP server/);
  assert.match(reference, /interactively tap, type, and record an[\s\S]*multi-step journey[\s\S]*persistent session/);
  assert.match(reference, /only a route already observed in[\s\S]*\.tapp\/ui-map\.json[\s\S]*authorizes navigation/);
});

test("public Action examples use a release tag instead of a moving branch", () => {
  for (const relative of ["README.md", "docs/REFERENCE.md", "docs/scenarios.md"]) {
    const source = read(relative);
    assert.doesNotMatch(source, /uses:\s*aarwitz\/tapp@main/, `${relative} does not recommend a moving Action branch`);
    assert.match(source, /uses:\s*aarwitz\/tapp@v\d+\.\d+\.\d+/, `${relative} recommends a release tag`);
    assert.match(source, /reviewed release commit SHA/, `${relative} names the stronger immutable option`);
  }
});

test("platform claims name the exact current target boundary", () => {
  const readme = read("README.md");
  const landing = readLanding("index.html");

  for (const source of [readme, landing]) {
    assert.match(source, /iOS/);
    assert.match(source, /Android/);
    assert.match(source, /\bWeb\b/);
    assert.doesNotMatch(source, /WinForms|WinUI|Windows UI Automation/, "Windows desktop is not a target (owner decision, 2026-11-25)");
    assert.doesNotMatch(source, /\(beta\)/i, "no platform is labelled beta (owner decision 2026-09-14)");
    assert.doesNotMatch(source, /not currently (?:Tapp )?(?:supported )?targets?/i);
  }
  assert.match(landing, /"operatingSystem": "macOS, Windows, Linux"/);
});

// The 2026-09-14 decision covers every surface a user or an agent reads, not only the two files
// the check above happened to cover. README and landing were corrected then; the label survived
// for weeks in the CLI, the MCP tool descriptions, the report's "not checked" list and the
// platform tables, because nothing tested them. Each entry here is a surface someone reads.
test("no shipped surface labels a platform beta", () => {
  // This test ships in the public tree, where the private-only docs below do not exist, so each
  // surface is checked only if present. (The publication guard exists to catch a shipped test that
  // hard-codes a private path; it caught exactly that here.)
  const surfaces = [
    "AGENTS.md",                      // the public agent playbook
    "README.md",
    "bin/tapp.js",                    // CLI output
    "mcp-server/src/index.js",        // MCP tool descriptions + errors an agent reads
    "mcp-server/src/report.js",       // the report's own prose
    "mcp-server/src/web-explorer.js",
    "docs/ROLLOUT-STATUS.md",         // private-only
    "docs/flows-architecture.md",     // private-only
  ].filter((relative) => fs.existsSync(new URL(`../${relative}`, import.meta.url)));
  // The six public surfaces are always present; a path typo must not silently empty the list.
  assert.ok(surfaces.length >= 6, `expected at least the public surfaces, got ${surfaces.length}`);
  // A platform maturity label, in the shapes it actually took: "(beta)", "web beta", "beta web".
  const platform = "(?:web|ios|android|windows|browser|desktop)";
  for (const relative of surfaces) {
    const source = read(relative);
    assert.doesNotMatch(source, /\(beta\)/i, `${relative} labels a platform beta`);
    assert.doesNotMatch(
      source,
      new RegExp(`\\b(?:${platform}\\s+beta|beta\\s+${platform})\\b`, "i"),
      `${relative} labels a platform beta`
    );
  }
});

test("runtapp.com remains the canonical product website", () => {
  const landing = readLanding("index.html");
  assert.equal(readLanding("CNAME").trim(), "runtapp.com");
  assert.match(landing, /<link rel="canonical" href="https:\/\/runtapp\.com\/">/);
  assert.match(readLanding("robots.txt"), /https:\/\/runtapp\.com\/sitemap\.xml/);
  assert.match(readLanding("sitemap.xml"), /https:\/\/runtapp\.com\//);
});

test("the private publication guard verifies the current CLI identity", { skip: !hasPrivatePublicationTool }, () => {
  const guard = read("tools/sync-public.sh");
  assert.match(guard, /agent-driven app testing for iOS, Android, and web/);
  assert.match(guard, /git add -A --force/, "the exact staged allowlist wins over path-specific ignores");
  assert.doesNotMatch(guard, /ship with proof/i);
});

test("current public baselines do not retain the retired exploration verdict or score", () => {
  for (const relative of [
    "DemoApp/.tapp/baselines/ios/target_bf05ddc53dcded7f.json",
    "AndroidCorpus/.tapp/baselines/android/target_4fa4825fe4191b9c.json",
    "AndroidCorpus/.tapp/baselines/android/target_7488b63ddbfb90b0.json",
    "AndroidCorpus/.tapp/baselines/android/target_b0450646e4866df7.json",
    "AndroidCorpus/logindemo/.tapp/baselines/android/target_f9ef018700dffe80.json",
  ]) {
    if (!fs.existsSync(new URL(`../${relative}`, import.meta.url))) continue;
    const baseline = JSON.parse(read(relative));
    assert.equal(baseline.verdict, undefined, relative);
    assert.equal(baseline.confidence, undefined, relative);
    assert.equal(baseline.releaseScore, undefined, relative);
    assert.equal(baseline.gate?.outcome, "pass", relative);
    assert.equal(baseline.baselineIdentity?.outcome, "pass", relative);
    assert.equal(baseline.baselineIdentity?.verdict, undefined, relative);
    assert.doesNotMatch(baseline.headline, /ship-ready|release decision: pass/i, relative);
  }
});

test("the front door names only the platforms tapp drives", () => {
  const strip = read("browser/index.html").match(/<ul class="platform-logos"[\s\S]*?<\/ul>/)?.[0] || "";
  assert.match(strip, /macOS/);
  assert.doesNotMatch(strip, /Windows/, "Windows desktop is not a target (owner decision, 2026-11-25)");
});
