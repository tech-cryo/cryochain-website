// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { createLimiter, memoryBackend, redisBackend, clientIp, ipGroup, LIMITS } from "./ratelimit.js";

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

// Redis backend (SEN-180). The unit tests use a fake client. The last test runs the real Lua script when REDIS_TEST_URL is set:
//   docker run -d --rm -p 6390:6379 redis:7-alpine   then   REDIS_TEST_URL=redis://127.0.0.1:6390 npm test
function fakeRedis(reply) {
  const calls = [];
  const client = { on() {}, defineCommand(name) { client.defined = name; }, ccSlidingWindow: async (...a) => { calls.push(a); return reply(a); } };
  return { client, calls };
}

test("redisBackend is off without REDIS_URL", () => {
  assert.equal(redisBackend({}), null);
  assert.equal(redisBackend({ REDIS_URL: "" }), null);
});

test("redisBackend sends one prefixed key, the window in ms and the max, and maps the reply", async () => {
  const { client, calls } = fakeRedis(() => [1, 1234567]);
  const b = redisBackend({ REDIS_URL: "redis://x" }, { createClient: () => client });
  assert.deepEqual(await b.check("claude:ip:abc", 10, 60), { success: true, reset: 1234567 });
  assert.equal(client.defined, "ccSlidingWindow");
  assert.equal(calls[0][0], "cc:rl:claude:ip:abc");
  assert.equal(calls[0][1], 60000);
  assert.equal(calls[0][2], 10);
  const blocked = redisBackend({ REDIS_URL: "redis://x" }, { createClient: () => fakeRedis(() => [0, 99]).client });
  assert.deepEqual(await blocked.check("k", 1, 1), { success: false, reset: 99 });
});

test("redisBackend creates one client and reuses it", async () => {
  let made = 0;
  const { client } = fakeRedis(() => [1, 1]);
  const b = redisBackend({ REDIS_URL: "redis://x" }, { createClient: () => { made++; return client; } });
  await Promise.all([b.check("a", 5, 60), b.check("b", 5, 60), b.check("c", 5, 60)]);
  await b.check("d", 5, 60);
  assert.equal(made, 1);
});

test("a failing Redis: the AI endpoint fails closed (503), the feeds fail open", async () => {
  const { client } = fakeRedis(() => { throw new Error("Command timed out"); });
  const b = redisBackend({ REDIS_URL: "redis://x" }, { createClient: () => client });
  const limit = createLimiter({ backend: b, log: quiet });
  const closed = fakeRes();
  assert.equal(await limit(req("5.5.5.5"), closed, { name: "claude" }), false);
  assert.equal(closed.code, 503);
  assert.equal(await limit(req("5.5.5.5"), fakeRes(), { name: "fleet" }), true);
});

test("the Redis backend limits like the memory one (needs a real Redis, set REDIS_TEST_URL)", { skip: !process.env.REDIS_TEST_URL }, async () => {
  const b = redisBackend({ REDIS_URL: process.env.REDIS_TEST_URL });
  const key = "test:" + Date.now() + Math.random();
  const seq = [];
  for (let i = 0; i < 12; i++) seq.push((await b.check(key, 10, 60)).success);
  assert.deepEqual(seq, [...Array(10).fill(true), false, false]);
  const par = await Promise.all(Array.from({ length: 40 }, () => b.check(key + ":par", 10, 60)));
  assert.equal(par.filter((r) => r.success).length, 10, "parallel calls cannot slip past the max");
  const short = key + ":short";
  for (let i = 0; i < 3; i++) await b.check(short, 3, 1);
  assert.equal((await b.check(short, 3, 1)).success, false);
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal((await b.check(short, 3, 1)).success, true, "the window slides");
  await b.close();
});
