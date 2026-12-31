import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const landingRoot = fs.existsSync(path.join(root, "landing"))
  ? path.join(root, "landing")
  : path.join(root, "docs");
const read = (file) => fs.readFileSync(path.join(landingRoot, file), "utf8");

test("landing page establishes runtapp.com and @aarwitz/tapp as canonical", () => {
  const index = read("index.html");

  assert.match(index, /<link rel="canonical" href="https:\/\/runtapp\.com\/">/);
  assert.match(index, /<meta property="og:url" content="https:\/\/runtapp\.com\/">/);
  assert.match(index, /https:\/\/www\.npmjs\.com\/package\/@aarwitz\/tapp/);
  assert.match(index, /"@type": "SoftwareApplication"/);
  assert.match(index, /"operatingSystem": "macOS, Windows, Linux"/);
  // Windows desktop is not a target (owner decision, 2026-11-25): no card, no claim.
  assert.doesNotMatch(index, /Windows desktop|WinForms|WinUI/);
  assert.doesNotMatch(index, /\(beta\)|not currently supported/i);
  assert.match(index, /npx -y skills add aarwitz\/tapp --skill tapp/);
  assert.match(index, /Point tapp at your app\./);
  // The audit's own lens on our own page (ADR-0014): an assistant sent to reach us needs something
  // to press. The first run of the lens on runtapp.com found nothing; this is the fix.
  assert.match(index, /<a href="mailto:hello@runtapp\.com">hello@runtapp\.com<\/a>/);
  // Where it runs (ADR-0011): the hosted product is a public website; the rest is the person's
  // own machine with the same Studio, and macOS desktop is listed because it is driven.
  assert.match(index, /npx -y @aarwitz\/tapp@latest app\b/);
  assert.match(index, /runs on your own machine/);
  assert.match(index, /A public website runs in the cloud/);
  // Every platform tapp drives is named. The page no longer carries a card each, but a platform
  // that is driven must never be missing from the front door, and one that is not must not appear.
  for (const platform of ["Web", "iOS", "Android", "macOS"]) assert.match(index, new RegExp(platform));
  assert.match(index, /prefers-reduced-motion/);
  assert.match(index, /assets\/tapp-studio-film\.mp4/);
  assert.match(index, /assets\/tapp-studio-film-poster\.jpg/);
  // The pilot intake was retired on 2026-10-22 (owner decision: "there is no founding pilot").
  assert.doesNotMatch(index, /founding-pilot\.yml|Founding tapp Teams/);
  // The front door is one screen (owner decision, 2026-12-07: "extremely simple and beautiful
  // and intuitive"). The seven sections it used to carry — the journey walkthrough and its three
  // frames, the platform cards, the toolkit, the gate, the pull-request section, the sample
  // evidence report — moved to the docs and the README, which is why their copy is no longer
  // asserted here. What survives above is every decision that still has to hold on one screen.
  const bodyCopy = index
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .split(/\s+/)
    .filter(Boolean).length;
  assert.ok(bodyCopy < 150, `the front door stays readable at a glance (${bodyCopy} words of copy)`);
  assert.match(index, /og:image" content="https:\/\/runtapp\.com\/assets\/tapp-social\.png/);
  assert.doesNotMatch(index, /href="#"/);
  assert.doesNotMatch(index, /onclick=/);
  assert.doesNotMatch(index, /Browser Product|Release Studio|One engine, every surface|@aarwitz\/tapp app \.|#quickstart/i);
  assert.doesNotMatch(index, /tapp-mcp|npmjs\.com\/package\/runtapp|npx(?:\s+-y)?\s+runtapp|\bAutoTap\b/i);
});

test("landing proof assets ship together", () => {
  for (const file of [
    "assets/tapp-mark.svg",
    "assets/tapp-icon.png",
    "assets/tapp-social.png",
    "assets/tapp-demo.webp",
    "assets/tapp-film.mp4",
    "assets/tapp-film-poster.jpg",
    "assets/tapp-studio-film.mp4",
    "assets/tapp-studio-film-poster.jpg",
    "assets/studio-ask.jpg",
    "assets/studio-keep.jpg",
    "assets/studio-journeys.jpg",
    "evidence/webdemo/report.html",
  ]) {
    assert.ok(fs.existsSync(path.join(landingRoot, file)), `${file} exists`);
  }

  const report = read("evidence/webdemo/report.html");
  assert.match(report, /Real, sanitized demo evidence/);
  assert.match(report, /observation, not a release decision/);
  assert.doesNotMatch(report, /\/Users\/|aarwitz\/.tapp|127\.0\.0\.1/);
});

test("landing discovery files point only at the canonical site", () => {
  const robots = read("robots.txt");
  const sitemap = read("sitemap.xml");

  assert.match(robots, /Sitemap: https:\/\/runtapp\.com\/sitemap\.xml/);
  assert.match(sitemap, /https:\/\/runtapp\.com\//);
  assert.doesNotMatch(`${robots}\n${sitemap}`, /tapp-mcp|package-migration|npmjs\.com\/package\/runtapp/i);
});

test("README media points at files the public repository holds, not at the Studio's domain", () => {
  // runtapp.com serves the Studio, not landing/: README images hosted there became 404s.
  const repoRoot = path.resolve(landingRoot, "..");
  for (const readme of ["README.md", "vscode-extension/README.md"]) {
    const text = fs.readFileSync(path.join(repoRoot, readme), "utf8");
    assert.doesNotMatch(text, /runtapp\.com\/(assets|evidence)\//, readme);

    const links = [...text.matchAll(/https:\/\/(?:raw\.githubusercontent\.com\/aarwitz\/tapp|github\.com\/aarwitz\/tapp\/(?:blob|tree))\/main\/([^)\s#]+)/g)];
    assert.ok(links.length > 0, `${readme} links to repository media`);
    for (const [, target] of links) {
      // sync-public.sh merges landing/ into the public docs/.
      const candidates = [target, target.replace(/^docs\//, "landing/")];
      assert.ok(candidates.some((file) => fs.existsSync(path.join(repoRoot, file))), `${readme}: ${target} exists`);
    }
  }
});
