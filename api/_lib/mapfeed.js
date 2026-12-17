// Shared handler for /api/map/feed and /api/map/fleet (SEN-162). The only bridge between the page and the app.
// Browser -> this function -> app landing-feed. The browser never sees the app address, the secret or the private key.
import { limit as defaultLimit } from "./ratelimit.js";
import { loadSigningKey, signEnvelope } from "./envelope.js";
import { callLandingFeed } from "./upstream.js";
import { validateData } from "./validate.js";

// Envelope life and cache windows. Cache time plus stale time must stay under the envelope life,
// or a cached envelope could reach a visitor already expired.
const KINDS = {
  supply: { route: "supply", purpose: "data", limitName: "supply", ttl: 300, memoryMs: 120000, cache: "public, s-maxage=120, stale-while-revalidate=120" },
  fleet: { route: "fleet", purpose: "fleet", limitName: "fleet", ttl: 120, memoryMs: 15000, cache: "public, s-maxage=15, stale-while-revalidate=30" },
};

function plain(res, code, message) {
  res.setHeader("Cache-Control", "no-store");
  res.status(code).json({ error: message });
}

// A first filter against casual use from other sites. Same-origin fetches send Sec-Fetch-Site; older clients send
// Origin or Referer. Plain tools such as curl send none of these and are allowed: the limits and the schema check protect us.
function sameSite(req) {
  const h = req.headers || {};
  if (h["sec-fetch-site"] && h["sec-fetch-site"] !== "same-origin" && h["sec-fetch-site"] !== "none") return false;
  const raw = h.origin || h.referer;
  if (!raw) return true;
  try { return new URL(raw).host.toLowerCase() === String(h.host || "").toLowerCase(); } catch { return false; }
}

export function createMapHandler(kind, deps = {}) {
  const k = KINDS[kind];
  const { env = process.env, limit = defaultLimit, call = callLandingFeed, log = (m) => console.error(m), now = () => Date.now() } = deps;
  let cached = null, inflight = null, signingKey = null;

  async function fetchData() {
    if (cached && now() - cached.at < k.memoryMs) return cached.data;
    if (inflight) return inflight;
    inflight = (async () => {
      const data = await call(k.route, { env, nowMs: now() });
      const problem = validateData(kind, data);
      if (problem) { const e = new Error("schema"); e.schema = problem; throw e; }
      cached = { data, at: now() };
      return data;
    })().finally(() => { inflight = null; });
    return inflight;
  }

  return async function handler(req, res) {
    if (String(env.SUPPLY_MAP_LIVE || "true").toLowerCase() === "false") return plain(res, 503, "This feature is switched off for now.");
    if (req.method !== "GET") { res.setHeader("Allow", "GET"); return plain(res, 405, "Use GET."); }
    if (!sameSite(req)) return plain(res, 403, "This request is not allowed.");
    if (!(await limit(req, res, { name: k.limitName, useCookie: false }))) return;

    let data;
    try {
      data = await fetchData();
    } catch (e) {
      if (e.schema) { log(`map/${kind}: the app answer failed the schema: ${e.schema}`); return plain(res, 502, "The data could not be prepared. Please try again."); }
      log(`map/${kind}: the app feed failed: ${e && e.name === "AbortError" ? "timeout" : e && e.message}`);
      return plain(res, 503, "The data is not available right now. Please try again shortly.");
    }

    try {
      signingKey ||= loadSigningKey(env.MAP_SIGNING_KID, env.MAP_SIGNING_PRIVATE_KEY);
      const aud = env.MAP_AUDIENCE_HOST || String(req.headers.host || "");
      const envelope = signEnvelope(k.purpose, data, { role: "public", org_name: "CryoChain" }, signingKey, aud, k.ttl, now());
      res.setHeader("Cache-Control", k.cache);
      res.status(200).json(envelope);
    } catch (e) {
      log(`map/${kind}: signing failed: ${e && e.message}`); // message only, never the key
      return plain(res, 503, "The data is not available right now. Please try again shortly.");
    }
  };
}
