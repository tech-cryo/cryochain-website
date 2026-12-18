// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { createLimiter, memoryBackend, clientIp, ipGroup, LIMITS, getBackend } from "./ratelimit.js";

function fakeRes() {
  const res = { headers: {}, code: 200, body: null };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.code = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
const req = (ip, cookie) => ({ headers: { "x-vercel-forwarded-for": ip, ...(cookie ? { cookie: `cc_vid=${cookie}` } : {}) } });
const vidOf = (res) => /cc_vid=([0-9a-f]{32})/.exec(res.headers["Set-Cookie"] || "")?.[1];
const quiet = () => {};

test("calls 1 to 10 pass, the 11th gets 429 with Retry-After", async () => {
  const limit = createLimiter({ backend: memoryBackend(), log: quiet });
  let cookie;
  for (let i = 1; i <= 10; i++) {
    const res = fakeRes();
    assert.equal(await limit(req("1.1.1.1", cookie), res, { name: "claude" }), true, `call ${i}`);
    cookie ||= vidOf(res);
  }
  const res = fakeRes();
  assert.equal(await limit(req("1.1.1.1", cookie), res, { name: "claude" }), false);
  assert.equal(res.code, 429);
  assert.ok(Number(res.headers["Retry-After"]) >= 1 && Number(res.headers["Retry-After"]) <= 60);
});

test("a different visitor is not affected", async () => {
  const limit = createLimiter({ backend: memoryBackend(), log: quiet });
  for (let i = 0; i < 11; i++) await limit(req("1.1.1.1", "a".repeat(32)), fakeRes(), { name: "claude" });
  assert.equal(await limit(req("2.2.2.2"), fakeRes(), { name: "claude" }), true);
});

test("clearing the cookie does not reset the address counter", async () => {
  const limit = createLimiter({ backend: memoryBackend(), log: quiet });
  for (let i = 0; i < 10; i++) assert.equal(await limit(req("3.3.3.3"), fakeRes(), { name: "claude" }), true);
  const res = fakeRes();
  assert.equal(await limit(req("3.3.3.3"), res, { name: "claude" }), false);
  assert.equal(res.code, 429);
});

test("changing address does not reset the cookie counter", async () => {
  const limit = createLimiter({ backend: memoryBackend(), log: quiet });
  const c = "b".repeat(32);
  for (let i = 0; i < 10; i++) assert.equal(await limit(req(`9.9.9.${i}`, c), fakeRes(), { name: "claude" }), true);
  assert.equal(await limit(req("9.9.9.99", c), fakeRes(), { name: "claude" }), false);
});

test("endpoints count separately and use their own presets", async () => {
  const limit = createLimiter({ backend: memoryBackend(), log: quiet });
  for (let i = 0; i < 6; i++) assert.equal(await limit(req("4.4.4.4"), fakeRes(), { name: "supply" }), true);
  assert.equal(await limit(req("4.4.4.4"), fakeRes(), { name: "supply" }), false);
  assert.equal(await limit(req("4.4.4.4"), fakeRes(), { name: "fleet" }), true);
  assert.deepEqual([LIMITS.claude.max, LIMITS.fleet.max, LIMITS.supply.max], [10, 12, 6]);
});

test("store down: claude fails closed, feeds fail open", async () => {
  const broken = { check: async () => { throw new Error("down"); } };
  const limit = createLimiter({ backend: broken, log: quiet });
  const a = fakeRes();
  assert.equal(await limit(req("5.5.5.5"), a, { name: "claude" }), false);
  assert.equal(a.code, 503);
  assert.equal(await limit(req("5.5.5.5"), fakeRes(), { name: "fleet" }), true);
});

test("Vercel without Redis uses bounded in-memory counters for rate limits and daily caps", async () => {
  const previous = {
    VERCEL: process.env.VERCEL,
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
    KV_REST_API_URL: process.env.KV_REST_API_URL,
    KV_REST_API_TOKEN: process.env.KV_REST_API_TOKEN,
  };
  try {
    process.env.VERCEL = "1";
    for (const key of Object.keys(previous).slice(1)) delete process.env[key];
    const backend = getBackend();
    assert.ok(backend);
    assert.equal((await backend.check("daily-test", 1, 86400)).success, true);
    assert.equal((await backend.check("daily-test", 1, 86400)).success, false);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("memory cleanup keeps daily counters while pruning expired minute windows", async () => {
  const backend = memoryBackend();
  await backend.check("daily", 1, 86400);
  for (let i = 0; i < 255; i++) await backend.check(`minute-${i}`, 2, 60);
  assert.equal((await backend.check("daily", 1, 86400)).success, false);
});

test("a bad cookie value is replaced, and set cookie is HttpOnly", async () => {
  const limit = createLimiter({ backend: memoryBackend(), log: quiet });
  const res = fakeRes();
  await limit({ headers: { "x-vercel-forwarded-for": "6.6.6.6", cookie: "cc_vid=<script>" } }, res, { name: "fleet" });
  assert.match(res.headers["Set-Cookie"], /cc_vid=[0-9a-f]{32}; Path=\/; HttpOnly; Secure; SameSite=Lax/);
});

test("address helpers", () => {
  assert.equal(clientIp({ headers: { "x-forwarded-for": "7.7.7.7, 10.0.0.1" } }), "7.7.7.7");
  assert.equal(clientIp({ headers: { "x-vercel-forwarded-for": "8.8.8.8", "x-forwarded-for": "1.2.3.4" } }), "8.8.8.8");
  assert.equal(ipGroup("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), ipGroup("2001:db8:1:2:1:2:3:4"));
  assert.equal(ipGroup("1.2.3.4"), "1.2.3.4");
});
