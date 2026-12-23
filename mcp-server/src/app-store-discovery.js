// Search across the web and Apple's US App Store to find a business, product, or creator
// and the surfaces it already exposes (website, iOS app, etc.) before mapping & exploring.
import { pageTitle } from "./surfaces.js";

const cache = new Map();
const businessCache = new Map();
let searches = [];

function website(value) {
  try {
    const raw = String(value || "").trim();
    if (!raw) return "";
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password && url.hostname.includes(".")) return url.href;
  } catch { /* Some publishers omit their website. */ }
  return "";
}

function normalizeHost(raw) {
  try { return new URL(raw).hostname.toLowerCase().replace(/^www\./, ""); }
  catch { return String(raw || "").toLowerCase().replace(/^www\./, "").trim(); }
}

function significantTokens(term) {
  const stop = new Set(["the", "and", "for", "app", "inc", "llc", "ltd", "co", "com", "www"]);
  return String(term || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !stop.has(w));
}

function relevanceScore(term, { name = "", publisher = "", host = "" }) {
  const q = String(term || "").toLowerCase().trim();
  const qSlug = q.replace(/[^a-z0-9]/g, "");
  const hay = `${name} ${publisher} ${host}`.toLowerCase();
  const hostBase = host.split(".")[0] || "";
  const nameSlug = String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  let score = 0;
  if (hostBase && qSlug && hostBase === qSlug) score += 100;
  else if (hostBase && qSlug && (hostBase.startsWith(qSlug) || qSlug.startsWith(hostBase) && hostBase.length >= 4)) score += 65;
  if (nameSlug && qSlug && nameSlug === qSlug) score += 90;
  else if (hay.includes(q)) score += 60;
  const tokens = significantTokens(q);
  if (tokens.length) {
    let matched = 0;
    for (const token of tokens) {
      if (hay.includes(token)) matched += 1;
    }
    if (matched === tokens.length) score += 50;
    else if (matched > 0) score += Math.round((matched / tokens.length) * 35);
    // Boost when the primary/first token matches the brand name or domain root directly.
    if (tokens[0].length >= 3 && (nameSlug.includes(tokens[0]) || hostBase.includes(tokens[0]))) score += 25;
  }
  return score;
}

export async function discoverApps(input) {
  const term = String(input).normalize("NFKC").trim();
  if (!term || term.length > 80) return { matches: [], message: "Enter a shorter business name, or enter its website." };
  const key = term.toLowerCase();
  const now = Date.now();
  const cached = cache.get(key);
  if (cached?.until > now) return cached.result;
  searches = searches.filter(time => now - time < 60_000);
  if (searches.length >= 18) return { matches: [], message: "App Store search is busy. Enter the website or try again in a minute." };
  searches.push(now);
  try {
    const url = new URL("https://itunes.apple.com/search");
    url.search = new URLSearchParams({ country: "us", entity: "software", limit: "12", term });
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(6000) });
    if (!response.ok) throw new Error("Catalog unavailable");
    const { results } = await response.json();
    const matches = results.filter(app => Number.isSafeInteger(app.trackId) && app.trackName &&
      (app.trackName + " " + (app.sellerName || "")).toLowerCase().includes(key)).slice(0, 5).map(app => ({
      name: String(app.trackName), publisher: String(app.sellerName || ""),
      listing: "https://apps.apple.com/us/app/id" + app.trackId, website: website(app.sellerUrl),
    }));
    const result = { matches, message: matches.length ? "Which business did you mean?" : "No matching US App Store listing. Enter the business’s website to continue." };
    if (cache.size >= 200) cache.delete(cache.keys().next().value);
    cache.set(key, { until: now + 600_000, result });
    return result;
  } catch {
    return { matches: [], message: "The App Store search is unavailable. You can still enter the business’s website." };
  }
}

async function searchItunes(term) {
  try {
    const tokens = significantTokens(term);
    // Multi-word queries like "acme personal trainer" often miss exact iTunes hits unless we
    // also search the lead brand token when the full phrase returns nothing relevant.
    const queries = tokens.length > 1 && tokens[0].length >= 4 ? [term, tokens[0]] : [term];
    const seenIds = new Set();
    const out = [];
    for (const q of queries) {
      const url = new URL("https://itunes.apple.com/search");
      url.search = new URLSearchParams({ country: "us", entity: "software", limit: "10", term: q });
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(4500) });
      if (!response.ok) continue;
      const { results } = await response.json();
      for (const app of results || []) {
        if (!Number.isSafeInteger(app.trackId) || !app.trackName || seenIds.has(app.trackId)) continue;
        const site = website(app.sellerUrl);
        const host = site ? normalizeHost(site) : "";
        const extra = `${app.primaryGenreName || ""} ${String(app.description || "").slice(0, 300)}`;
        const score = relevanceScore(term, { name: app.trackName, publisher: `${app.sellerName || ""} ${extra}`, host });
        if (score < 25) continue;
        seenIds.add(app.trackId);
        out.push({
          name: String(app.trackName),
          publisher: String(app.sellerName || ""),
          website: site,
          host,
          listing: `https://apps.apple.com/us/app/id${app.trackId}`,
          appId: String(app.trackId),
          icon: String(app.artworkUrl100 || app.artworkUrl60 || ""),
          score,
          source: "app-store",
        });
      }
      if (out.length >= 4) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function searchBrandfetch(term) {
  try {
    const response = await fetch(`https://api.brandfetch.io/v2/search/${encodeURIComponent(term)}`, {
      signal: AbortSignal.timeout(4000),
      headers: { "user-agent": "Mozilla/5.0 tapp/1", accept: "application/json" },
    });
    if (!response.ok) return [];
    const items = await response.json();
    if (!Array.isArray(items)) return [];
    const out = [];
    for (const item of items.slice(0, 10)) {
      const site = website(item?.domain);
      if (!site) continue;
      const host = normalizeHost(site);
      const name = String(item?.name || "").trim() || host;
      const score = relevanceScore(term, { name, host });
      if (score < 25) continue;
      out.push({
        name,
        publisher: "",
        website: site,
        host,
        icon: String(item?.icon || ""),
        score,
        source: "web",
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function searchClearbit(term) {
  try {
    const response = await fetch(`https://autocomplete.clearbit.com/v1/companies/suggest?query=${encodeURIComponent(term)}`, {
      signal: AbortSignal.timeout(3500),
      headers: { "user-agent": "Mozilla/5.0 tapp/1", accept: "application/json" },
    });
    if (!response.ok) return [];
    const items = await response.json();
    if (!Array.isArray(items)) return [];
    const out = [];
    for (const item of items.slice(0, 8)) {
      const site = website(item?.domain);
      if (!site) continue;
      const host = normalizeHost(site);
      const name = String(item?.name || "").trim() || host;
      const score = relevanceScore(term, { name, host });
      if (score < 25) continue;
      out.push({
        name,
        publisher: "",
        website: site,
        host,
        icon: String(item?.logo || ""),
        score,
        source: "web",
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function probeDirectDomains(term, { fetchPage = null } = {}) {
  const slug = String(term || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (slug.length < 3 || slug.length > 30) return [];
  const candidates = [`https://${slug}.com`, `https://${slug}.ai`, `https://${slug}.app`, `https://${slug}.io`];
  const probe = async (candidateUrl) => {
    try {
      let page;
      if (fetchPage) {
        page = await fetchPage(candidateUrl, { timeout: 3000, timeoutMs: 3000, maxBytes: 48 * 1024 });
      } else {
        const res = await fetch(candidateUrl, { redirect: "follow", signal: AbortSignal.timeout(3000), headers: { "user-agent": "Mozilla/5.0 tapp/1" } });
        const text = (await res.text()).slice(0, 48 * 1024);
        page = { status: res.status, url: res.url, text };
      }
      if (!page || page.status < 200 || page.status >= 400) return null;
      const finalUrl = website(page.url || candidateUrl);
      if (!finalUrl) return null;
      const host = normalizeHost(finalUrl);
      const title = pageTitle(page.text || "", { host }) || host;
      // Ignore obvious domain-for-sale / parking pages.
      if (/domain for sale|parked free|buy this domain|sedoparking|godaddy/i.test(`${title} ${(page.text || "").slice(0, 2000)}`)) return null;
      return {
        name: title,
        publisher: "",
        website: new URL(finalUrl).origin + "/",
        host,
        icon: "",
        score: relevanceScore(term, { name: title, host }) + 20,
        source: "direct-domain",
      };
    } catch {
      return null;
    }
  };
  const results = await Promise.all(candidates.map(probe));
  return results.filter(Boolean);
}

/**
 * Multi-source entity search (websites + App Store). Returns one deduplicated entry per distinct
 * business/product, with all known surfaces attached so clicking a result maps everything cleanly.
 */
export async function discoverBusinesses(input, { fetchPage = null } = {}) {
  const term = String(input || "").normalize("NFKC").trim();
  if (!term || term.length > 80) {
    return { matches: [], message: "Enter a shorter name, or enter a website address directly." };
  }
  const key = term.toLowerCase();
  const now = Date.now();
  const cached = businessCache.get(key);
  if (cached?.until > now) return cached.result;

  const [apps, brandfetch, clearbit, direct] = await Promise.all([
    searchItunes(term),
    searchBrandfetch(term),
    searchClearbit(term),
    probeDirectDomains(term, { fetchPage }),
  ]);

  const byKey = new Map();
  const upsert = (entry) => {
    const mergeKey = entry.host || `app:${entry.appId || entry.name.toLowerCase()}`;
    const existing = byKey.get(mergeKey);
    if (!existing) {
      const surfaces = [];
      if (entry.website) surfaces.push({ kind: "website", label: "Website", url: entry.website });
      if (entry.listing && entry.appId) surfaces.push({ kind: "app-store", label: "iOS App", url: entry.listing, appId: entry.appId, handle: `id${entry.appId}` });
      byKey.set(mergeKey, {
        name: entry.name,
        publisher: entry.publisher || "",
        website: entry.website || "",
        host: entry.host || "",
        listing: entry.listing || "",
        icon: entry.icon || "",
        surfaces,
        score: entry.score || 0,
      });
      return;
    }
    if (!existing.website && entry.website) {
      existing.website = entry.website;
      existing.host = entry.host;
      if (!existing.surfaces.some((s) => s.kind === "website")) existing.surfaces.unshift({ kind: "website", label: "Website", url: entry.website });
    }
    if (entry.listing && entry.appId && !existing.surfaces.some((s) => s.kind === "app-store" && s.appId === entry.appId)) {
      existing.listing = existing.listing || entry.listing;
      existing.surfaces.push({ kind: "app-store", label: "iOS App", url: entry.listing, appId: entry.appId, handle: `id${entry.appId}` });
    }
    if (!existing.publisher && entry.publisher) existing.publisher = entry.publisher;
    if (!existing.icon && entry.icon) existing.icon = entry.icon;
    // Prefer a proper human brand name over a bare hostname.
    if (existing.name === existing.host && entry.name && entry.name !== entry.host) existing.name = entry.name;
    existing.score = Math.max(existing.score, entry.score || 0) + 15;
  };

  for (const item of [...apps, ...brandfetch, ...clearbit, ...direct]) upsert(item);

  const matches = [...byKey.values()]
    .sort((a, b) => (b.score + (b.surfaces.length * 8)) - (a.score + (a.surfaces.length * 8)))
    .slice(0, 6)
    .map(({ score: _score, ...rest }) => rest);

  const result = {
    matches,
    message: matches.length
      ? "Choose the one you want to explore:"
      : "No matching website or app found. Enter a website address (like example.com) to continue.",
  };
  if (businessCache.size >= 200) businessCache.delete(businessCache.keys().next().value);
  businessCache.set(key, { until: now + 600_000, result });
  return result;
}
