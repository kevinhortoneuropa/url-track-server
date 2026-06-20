import express from "express";
import cors from "cors";
import {
  initDb,
  getExcludedDomains,
  setExcludedDomains,
  getLastSyncAt,
  setLastSyncAt,
  getByUrl,
  upsertVisit,
  upsertVisitsBulk,
  searchCandidatesByHostname,
  getLastVisitAtForProfile
} from "./db.js";

initDb();

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" })); // ✅ important for imports

const PORT = process.env.PORT || 8787;
const RECENT_SUPPRESS_MS = 3 * 60 * 1000;

function stripWww(host) {
  return String(host || "").replace(/^www\./, "");
}
function hostMatchesDomain(host, domain) {
  return host === domain || host.endsWith("." + domain);
}
function safeParseUrl(raw) {
  try { return new URL(raw); } catch { return null; }
}

// Your similarity rule: common prefix length / current length * 100
function prefixSimilarityPercent(currentUrl, historyUrl) {
  const a = currentUrl;
  const b = historyUrl;
  const minLen = Math.min(a.length, b.length);

  let i = 0;
  while (i < minLen && a[i] === b[i]) i++;

  return (i / a.length) * 100;
}

async function isExcludedDomain(urlObj) {
  const excluded = await getExcludedDomains();
  const host = stripWww(urlObj.hostname.toLowerCase());

  return excluded.some((d) => {
    const dom = stripWww(String(d || "").toLowerCase());
    if (!dom) return false;
    return hostMatchesDomain(host, dom);
  });
}

// ---------------------- API ----------------------

// For Sync button
app.get("/api/profile/last-sync", async (req, res) => {
  try {
    const profileName = String(req.query.profileName || "").trim();
    if (!profileName) return res.status(400).json({ error: "profileName required" });

    const lastSyncAt = await getLastSyncAt(profileName);
    res.json({ profileName, lastSyncAt });
  } catch (e) {
    res.status(500).json({ error: "server_error" });
  }
});

// Bulk import history (no similarity checks)
// - client already filters excludes, but server enforces too
// - upsert means: same URL overwrites profile/time with latest
app.post("/api/import", async (req, res) => {
  try {
    const { profileName, items } = req.body || {};
    const pName = String(profileName || "").trim();
    if (!pName) return res.status(400).json({ error: "Missing profileName" });
    if (!Array.isArray(items)) return res.status(400).json({ error: "items must be an array" });

    const rows = [];
    let skippedInvalid = 0;
    let skippedExcluded = 0;

    let maxWhen = 0;

    for (const it of items) {
      const url = typeof it?.url === "string" ? it.url : "";
      const when = Number.isFinite(it?.when) ? it.when : Date.now();
      const u = safeParseUrl(url);
      if (!u) { skippedInvalid++; continue; }

      if (await isExcludedDomain(u)) { skippedExcluded++; continue; }

      rows.push({ url, profileName: pName, when });
      if (when > maxWhen) maxWhen = when;
    }

    await upsertVisitsBulk(rows);

    // Update last sync timestamp for this profile
    // (use maxWhen from this import; fallback to now if none)
    if (maxWhen > 0) {
      await setLastSyncAt(pName, maxWhen);
    }

    res.json({
      ok: true,
      received: items.length,
      insertedAttempted: rows.length,
      skippedInvalid,
      skippedExcluded,
      lastSyncAt: await getLastSyncAt(pName)
    });
  } catch (e) {
    res.status(500).json({ error: "server_error" });
  }
});

// Visit check + store (with similarity result)
app.post("/api/visit", async (req, res) => {
  try {
    const { url, profileName } = req.body || {};
    const pName = String(profileName || "").trim();
    const when = Date.now();

    if (!url || typeof url !== "string") return res.status(400).json({ error: "Missing url" });
    if (!pName) return res.status(400).json({ error: "Missing profileName" });

    const u = safeParseUrl(url);
    if (!u) return res.status(400).json({ error: "Invalid url" });

    if (await isExcludedDomain(u)) {
      return res.json({ ignored: true, reason: "excluded_domain", host: u.hostname });
    }

    // Exact match
    const exact = await getByUrl(url);
    if (exact) {
      const isRecent = (Date.now() - exact.created_at) <= RECENT_SUPPRESS_MS;

      // Still upsert to reflect the latest profile/time if user opened with wrong profile
      await upsertVisit(url, pName, when);

      return res.json({
        ignored: false,
        alreadyVisitedExact: true,
        maxPercent: 100,
        bestMatchUrl: exact.url,
        bestMatchProfile: exact.profile_name,
        bestMatchWhen: exact.created_at,
        relation: "exact",
        skipBanner: isRecent
      });
    }

    // Similarity search (same hostname only)
    const candidates = await searchCandidatesByHostname(u.hostname, 2000);

    let maxPercent = 0;
    let best = null;

    for (const c of candidates) {
      const p = prefixSimilarityPercent(url, c.url);
      if (p > maxPercent) {
        maxPercent = p;
        best = c;
      }
    }

    let relation = "similar";
    if (best?.url) {
      if (url.startsWith(best.url) || best.url.startsWith(url)) {
        relation = "suburl";
      }
    }

    // Store this URL (no exact exists)
    await upsertVisit(url, pName, when);

    // Update lastSyncAt “as we go” is optional. I'd keep it ONLY for import sync.
    // (If you want: setLastSyncAt(pName, when) here too.)

    res.json({
      ignored: false,
      stored: true,
      alreadyVisitedExact: false,
      maxPercent: Math.round(maxPercent * 100) / 100,
      bestMatchUrl: best?.url || null,
      bestMatchProfile: best?.profile_name || null,
      bestMatchWhen: best?.created_at || null,
      relation
    });
  } catch (e) {
    res.status(500).json({ error: "server_error" });
  }
});

// Settings endpoints
app.get("/api/settings", async (req, res) => {
  try {
    const excludedDomains = await getExcludedDomains();
    res.json({ excludedDomains });
  } catch {
    res.status(500).json({ error: "server_error" });
  }
});

app.post("/api/settings/excluded-domains", async (req, res) => {
  try {
    const { excludedDomains } = req.body || {};
    if (!Array.isArray(excludedDomains)) {
      return res.status(400).json({ error: "excludedDomains must be an array" });
    }

    const cleaned = Array.from(
      new Set(
        excludedDomains
          .map((x) => stripWww(String(x || "").trim().toLowerCase()))
          .filter(Boolean)
      )
    );

    await setExcludedDomains(cleaned);
    res.json({ ok: true, excludedDomains: cleaned });
  } catch {
    res.status(500).json({ error: "server_error" });
  }
});

app.get("/api/profile/last-sync", async (req, res) => {
  try {
    const profileName = String(req.query.profileName || "").trim();
    if (!profileName) return res.status(400).json({ error: "profileName required" });

    const lastSyncAt = await getLastVisitAtForProfile(profileName);
    res.json({ profileName, lastSyncAt });
  } catch (e) {
    res.status(500).json({ error: "server_error" });
  }
});

app.listen(PORT, () => {
  console.log(`Local URL tracker server running at http://localhost:${PORT}`);
});
