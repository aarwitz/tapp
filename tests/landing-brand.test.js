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
  assert.match(index, /iOS simulator/);
  assert.match(index, /Android emulator or device/);
  // Windows desktop is not a target (owner decision, 2026-11-25): no card, no claim.
  assert.doesNotMatch(index, /Windows desktop|WinForms|WinUI/);
  assert.doesNotMatch(index, /\(beta\)|not currently supported/i);
  assert.match(index, /npx -y skills add aarwitz\/tapp --skill tapp/);
  assert.match(index, /npx -y @aarwitz\/tapp@latest init \. --explore/);
  assert.match(index, /Point tapp at anything\./);
  // The audit's own lens on our own page (ADR-0014): an assistant sent to reach us needs something
  // to press. The first run of the lens on runtapp.com found nothing; this is the fix.
  assert.match(index, /<a href="mailto:hello@runtapp\.com">hello@runtapp\.com<\/a>/);
  // Where it runs (ADR-0011): the hosted product is a public website; the rest is the person's
  // own machine with the same Studio, and macOS desktop is listed because it is driven.
  assert.match(index, /npx -y @aarwitz\/tapp@latest app\b/);
  assert.match(index, /runs on your own machine/);
  assert.match(index, /macOS desktop/);
  assert.match(index, /A public website runs in the cloud/);
  assert.match(index, /Real evidence/);
  assert.match(index, /The Studio on a real run: ask, go inside, keep, replay/);
  assert.match(index, /assets\/tapp-film\.mp4/);
  assert.match(index, /prefers-reduced-motion/);
  assert.match(index, /assets\/tapp-studio-film\.mp4/);
  assert.match(index, /assets\/tapp-studio-film-poster\.jpg/);
  assert.match(index, /assets\/tapp-film-poster\.jpg/);
  assert.match(index, /evidence\/webdemo\/report\.html/);
  // The pilot intake was retired on 2026-10-22 (owner decision: "there is no founding pilot");
  // the landing now leads with what the Studio does behind a sign-in, shown with real frames.
  assert.doesNotMatch(index, /founding-pilot\.yml|Founding tapp Teams/);
  assert.match(index, /A run becomes a journey you own/);
  for (const frame of ["studio-ask.jpg", "studio-keep.jpg", "studio-journeys.jpg"]) assert.match(index, new RegExp(`assets/${frame.replace(".", "\\.")}`));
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
