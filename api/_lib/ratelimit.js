// Shared rate limiter for the public landing endpoints (SEN-157).
// Every function under api/ calls limit() first. A visitor is counted two ways: by network address and by an
// anonymous cookie id. If either count is over the limit the request is refused (the stricter result wins).
// Vercel functions keep no memory between calls, so the counters live in Redis (Upstash, or any Redis through REDIS_URL).
import crypto from "node:crypto";

// Named presets. Callers may override max and windowSec. failClosed means: refuse when Redis is down.
export const LIMITS = {
  claude: { max: 10, windowSec: 60, failClosed: true },
  fleet: { max: 12, windowSec: 60, failClosed: false },
  supply: { max: 6, windowSec: 60, failClosed: false },
};

const COOKIE = "cc_vid";
const COOKIE_RE = /^[0-9a-f]{32}$/;

// Vercel sets these headers itself and overwrites anything the visitor sends. Never read other headers.
export function clientIp(req) {
  const h = req.headers || {};
  const raw = h["x-vercel-forwarded-for"] || h["x-real-ip"] || String(h["x-forwarded-for"] || "").split(",")[0];
  return String(raw || "").trim() || "unknown";
}

// IPv6 visitors usually own a whole /64, so count the /64 and one visitor cannot dodge the limit by rotating addresses.
export function ipGroup(ip) {
  if (!ip.includes(":")) return ip;
  const parts = ip.split("::")[0].split(":").slice(0, 4);
  while (parts.length < 4) parts.push("0");
  return parts.join(":") + "::/64";
}

// Keys are hashed with a salt so raw addresses never sit in Redis or logs.
function hash(text) {
  const salt = process.env.RATELIMIT_SALT || "cryochain-ratelimit";
  return crypto.createHash("sha256").update(salt + "|" + text).digest("hex").slice(0, 32);
}

function readCookie(req) {
  const m = new RegExp("(?:^|;\\s*)" + COOKIE + "=([^;]+)").exec((req.headers || {}).cookie || "");
  return m && COOKIE_RE.test(m[1]) ? m[1] : null;
}

// In memory sliding window. Used by tests and by local development only, never on Vercel.
export function memoryBackend() {
  const hits = new Map();
  return {
    async check(key, max, windowSec) {
      const now = Date.now(), span = windowSec * 1000;
      const list = (hits.get(key) || []).filter((t) => now - t < span);
      if (list.length >= max) {
        hits.set(key, list);
        return { success: false, reset: list[0] + span };
      }
      list.push(now);
      hits.set(key, list);
      return { success: true, reset: list[0] + span };
    },
  };
}

// Upstash Redis backend. Reads the Vercel Marketplace variable names as well as the Upstash ones.
export function upstashBackend(env = process.env) {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  if (!url || !token) return null;
  const cache = new Map(); let pending = null;
  const load = () => (pending ||= Promise.all([import("@upstash/ratelimit"), import("@upstash/redis")]));
  return {
    async check(key, max, windowSec) {
      const [{ Ratelimit }, { Redis }] = await load();
      const id = `${max}:${windowSec}`;
      if (!cache.has(id)) {
        cache.set(id, new Ratelimit({
          redis: new Redis({ url, token }),
          limiter: Ratelimit.slidingWindow(max, `${windowSec} s`),
          prefix: "cc:rl",
        }));
      }
      const r = await cache.get(id).limit(key);
      return { success: r.success, reset: r.reset };
    },
  };
}

// Plain Redis backend (SEN-180): ioredis and a Lua sliding window, selected with REDIS_URL. The Lua script runs on the Redis
// server in one step, so two visitors can never race each other, and it reads the server clock, so function instances with
// different clocks agree. One shared client per function instance. Short timeouts: a slow or dead Redis fails the call
// quickly, and limit() then fails closed (the AI endpoint) or open (the feeds), the same as for the Upstash backend.
// The free Redis Cloud plan has no TLS, so use it for local work and staging only. Production needs a TLS URL (rediss://).
const SLIDING_WINDOW_LUA = `
local span = tonumber(ARGV[1])
local max = tonumber(ARGV[2])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - span)
local n = redis.call('ZCARD', KEYS[1])
if n >= max then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return {0, tonumber(oldest[2]) + span}
end
redis.call('ZADD', KEYS[1], now, ARGV[3] .. ':' .. now .. ':' .. n)
redis.call('PEXPIRE', KEYS[1], span)
local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
return {1, tonumber(oldest[2]) + span}
`;

export function redisBackend(env = process.env, { createClient } = {}) {
  const url = env.REDIS_URL;
  if (!url) return null;
  let client;
  const connect = async () => {
    if (client) return client;
    if (createClient) client = createClient(url);
    else {
      const { default: Redis } = await import("ioredis");
      client = new Redis(url, {
        commandTimeout: 1500,
        connectTimeout: 2000,
        maxRetriesPerRequest: 1,
        retryStrategy: (times) => Math.min(times * 200, 2000),
        enableAutoPipelining: false,
      });
    }
    // Without a listener an ioredis connection error would crash the function. The failed command reports the problem.
    client.on("error", () => {});
    client.defineCommand("ccSlidingWindow", { numberOfKeys: 1, lua: SLIDING_WINDOW_LUA });
    return client;
  };
  return {
    async check(key, max, windowSec) {
      const c = await connect();
      const member = crypto.randomBytes(6).toString("hex");
      const [ok, reset] = await c.ccSlidingWindow(`cc:rl:${key}`, windowSec * 1000, max, member);
      return { success: Number(ok) === 1, reset: Number(reset) };
    },
    // For tests and scripts: closes the connection so the process can exit. Functions never call this.
    async close() {
      if (client && client.disconnect) client.disconnect();
      client = undefined;
    },
  };
}

let defaultBackend;
function pickBackend() {
  if (defaultBackend !== undefined) return defaultBackend;
  // REDIS_URL wins when both are set. Otherwise Upstash, then (local development only) memory.
  defaultBackend = redisBackend() || upstashBackend();
  // Local development only: no Redis variables and not running on Vercel.
  if (!defaultBackend && !process.env.VERCEL) defaultBackend = memoryBackend();
  return defaultBackend;
}

// Shared helpers for endpoints that need the same store (for example a daily cap) or a hashed visitor id for logs.
export const getBackend = () => pickBackend();
export const visitorKey = (req) => hash(ipGroup(clientIp(req)));

export function createLimiter({ backend, log = console.error } = {}) {
  return async function limit(req, res, opts = {}) {
    const cfg = { ...(LIMITS[opts.name] || {}), ...opts };
    const max = cfg.max, windowSec = cfg.windowSec;
    if (!(max > 0) || !(windowSec > 0)) throw new Error("limit() needs max and windowSec, or a known name.");

    // Anonymous visitor id. Set once, HttpOnly, so page scripts cannot read or reuse it.
    // useCookie:false is for responses a CDN may cache: a cached Set-Cookie would hand one id to many visitors.
    const useCookie = cfg.useCookie !== false;
    let vid = useCookie ? readCookie(req) : null;
    if (useCookie && !vid) {
      vid = crypto.randomBytes(16).toString("hex");
      res.setHeader("Set-Cookie", `${COOKIE}=${vid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`);
    }

    const name = String(cfg.name || "default");
    const ipKey = `${name}:ip:${hash(ipGroup(clientIp(req)))}`;
    const vidKey = useCookie ? `${name}:vid:${hash(vid)}` : null;

    let results;
    try {
      const b = backend || pickBackend();
      if (!b) throw new Error("Redis is not configured.");
      results = await Promise.all([b.check(ipKey, max, windowSec), ...(vidKey ? [b.check(vidKey, max, windowSec)] : [])]);
    } catch (e) {
      log(`ratelimit: store failed for "${name}": ${e && e.message}`);
      if (cfg.failClosed) {
        res.setHeader("Retry-After", "30");
        res.setHeader("Cache-Control", "no-store");
        res.status(503).json({ error: "This service is busy. Please try again shortly." });
        return false;
      }
      return true;
    }

    const blocked = results.filter((r) => !r.success);
    if (!blocked.length) return true;
    const resetAt = Math.max(...blocked.map((r) => r.reset));
    const wait = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
    res.setHeader("Retry-After", String(wait));
    res.setHeader("Cache-Control", "no-store");
    res.status(429).json({ error: `Too many requests. Try again in ${wait} seconds.`, retryAfter: wait });
    return false;
  };
}

// Usage in a function:  if (!(await limit(req, res, { name: "claude" }))) return;
export const limit = createLimiter();
