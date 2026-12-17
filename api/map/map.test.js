// Run with: npm test. Uses a mock app, so no network and no real keys.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { generateKeyPairSync, webcrypto } from "node:crypto";
import { createMapHandler } from "../_lib/mapfeed.js";
import { createLimiter, memoryBackend } from "../_lib/ratelimit.js";
import { signCall, callLandingFeed } from "../_lib/upstream.js";

const HOST = "map.example.com";
const supplyData = JSON.parse(fs.readFileSync(new URL("../../docs/examples/supply-feed.example.json", import.meta.url)));
const fleetData = JSON.parse(fs.readFileSync(new URL("../../docs/examples/fleet-feed.example.json", import.meta.url)));
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" });
const jwk = publicKey.export({ format: "jwk" });
const baseEnv = { MAP_SIGNING_KID: "k-test", MAP_SIGNING_PRIVATE_KEY: PEM.replace(/\n/g, "\\n"), LANDING_FEED_URL: "https://app.example/functions/v1/landing-feed", LANDING_FEED_SECRET: "super-secret-value" };

// The same checks the page runs in verifyEnvelope (supply-map.html), so we prove the formats agree.
const b64uToBytes = (s) => Uint8Array.from(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
async function pageVerify(env, purpose, { host = HOST, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!env || env.v !== 1 || env.alg !== "ES256" || env.kid !== "k-test") throw new Error("not an envelope");
  const key = await webcrypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const ok = await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, b64uToBytes(env.sig), new TextEncoder().encode(`cryochain-${purpose}.v1.${env.payload}`));
  if (!ok) throw new Error("signature");
  const body = JSON.parse(Buffer.from(b64uToBytes(env.payload)).toString("utf8"));
  if (body.aud !== host) throw new Error("another site");
  if (!(body.exp > nowSec)) throw new Error("expired");
  if (!(body.iat <= nowSec + 60) || body.exp - body.iat > 900) throw new Error("times");
  return body;
}

function fakeRes() {
  const res = { headers: {}, code: 200, body: null };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.code = c; res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
const req = (over = {}) => ({ method: "GET", headers: { host: HOST, "x-vercel-forwarded-for": "1.1.1.1", ...(over.headers || {}) }, ...over, });
const mk = (kind, over = {}) => {
  const calls = [];
  const data = kind === "supply" ? supplyData : fleetData;
  const h = createMapHandler(kind, { env: { ...baseEnv, ...over.env }, limit: createLimiter({ backend: memoryBackend(), log: () => {} }), call: over.call || (async (route) => { calls.push(route); return structuredClone(data); }), log: over.log || (() => {}), now: over.now });
  return { h, calls };
};

test("fleet envelope is accepted by the page's own checks", async () => {
  const { h } = mk("fleet"); const res = fakeRes();
  await h(req(), res);
  assert.equal(res.code, 200);
  const body = await pageVerify(res.body, "fleet");
  assert.equal(body.exp - body.iat, 120);
  assert.equal(body.scope.role, "public");
  assert.deepEqual(body.data, fleetData);
});

test("supply envelope is accepted and lives 5 minutes, and cache time stays inside that life", async () => {
  const { h } = mk("supply"); const res = fakeRes();
  await h(req(), res);
  const body = await pageVerify(res.body, "data");
  assert.equal(body.exp - body.iat, 300);
  const m = /s-maxage=(\d+), stale-while-revalidate=(\d+)/.exec(res.headers["Cache-Control"]);
  assert.ok(Number(m[1]) + Number(m[2]) < 300);
});

test("tampered, expired, wrong host and wrong purpose are refused", async () => {
  const { h } = mk("fleet"); const res = fakeRes();
  await h(req(), res);
  const e = res.body;
  const tampered = { ...e, payload: Buffer.from(Buffer.from(e.payload, "base64url").toString().replace("Truck", "Hack")).toString("base64url") };
  await assert.rejects(pageVerify(tampered, "fleet"), /signature/);
  await assert.rejects(pageVerify(e, "fleet", { nowSec: Math.floor(Date.now() / 1000) + 3600 }), /expired/);
  await assert.rejects(pageVerify(e, "fleet", { host: "evil.example" }), /another site/);
  await assert.rejects(pageVerify(e, "data"), /signature/);
});

test("the 13th fleet call in a minute gets 429", async () => {
  const { h } = mk("fleet"); let last;
  for (let i = 0; i < 13; i++) { last = fakeRes(); await h(req(), last); }
  assert.equal(last.code, 429);
  assert.ok(last.headers["Retry-After"]);
});

test("app down: 503 quickly, nothing signed", async () => {
  const { h } = mk("fleet", { call: async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); } });
  const res = fakeRes(); const t = Date.now();
  await h(req(), res);
  assert.equal(res.code, 503);
  assert.ok(Date.now() - t < 500);
  assert.equal(res.body.payload, undefined);
});

test("a hanging app call is cut off by the timeout", async () => {
  const hang = (url, { signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(Object.assign(new Error("x"), { name: "AbortError" }))));
  const t = Date.now();
  await assert.rejects(callLandingFeed("fleet", { env: baseEnv, fetchImpl: hang, timeoutMs: 60 }));
  assert.ok(Date.now() - t < 1000);
});

test("an answer that fails the schema is 502 and not signed", async () => {
  const bad = { trucks: [{ id: "t1", status: "flying" }], jobs: [] };
  const logs = [];
  const { h } = mk("fleet", { call: async () => bad, log: (m) => logs.push(m) });
  const res = fakeRes();
  await h(req(), res);
  assert.equal(res.code, 502);
  assert.equal(res.body.payload, undefined);
  assert.match(logs[0], /schema/);
});

test("a supply answer with a farmer name field is refused (strict schema)", async () => {
  const bad = structuredClone(supplyData); bad.lots[0].farmer_name = "Kofi";
  const { h } = mk("supply", { call: async () => bad });
  const res = fakeRes(); await h(req(), res);
  assert.equal(res.code, 502);
});

test("responses never contain the private key, secret or app address", async () => {
  const { h } = mk("fleet"); const ok = fakeRes(); await h(req(), ok);
  const { h: h2 } = mk("fleet", { call: async () => { throw new Error("boom https://app.example super-secret-value"); } });
  const bad = fakeRes(); await h2(req(), bad);
  for (const r of [ok, bad]) {
    const text = JSON.stringify(r.body) + JSON.stringify(r.headers);
    assert.ok(!text.includes("PRIVATE KEY") && !text.includes("super-secret-value") && !text.includes("app.example"));
  }
});

test("calls to the app carry a correct signature, timestamp and path", async () => {
  let seen;
  const fetchImpl = async (url, opts) => { seen = { url, opts }; return { ok: true, json: async () => fleetData }; };
  await callLandingFeed("fleet", { env: baseEnv, fetchImpl, nowMs: 1700000000000 });
  assert.equal(seen.url.pathname, "/functions/v1/landing-feed/fleet");
  assert.equal(seen.opts.headers["x-landing-ts"], "1700000000");
  assert.equal(seen.opts.headers["x-landing-sig"], signCall("super-secret-value", "GET", "/functions/v1/landing-feed/fleet", "1700000000"));
  assert.notEqual(signCall("super-secret-value", "GET", "/functions/v1/landing-feed/supply", "1700000000"), seen.opts.headers["x-landing-sig"]);
  assert.equal(seen.opts.redirect, "error");
});

test("the app is called once for many visitors within the memory window", async () => {
  const { h, calls } = mk("fleet");
  for (let i = 0; i < 5; i++) await h(req({ headers: { host: HOST, "x-vercel-forwarded-for": `9.9.9.${i}` } }), fakeRes());
  assert.equal(calls.length, 1);
});

test("method, foreign origin and kill switch", async () => {
  const { h } = mk("fleet");
  const a = fakeRes(); await h(req({ method: "POST" }), a);
  const b = fakeRes(); await h(req({ headers: { host: HOST, origin: "https://evil.example", "x-vercel-forwarded-for": "2.2.2.2" } }), b);
  const c = fakeRes(); await h(req({ headers: { host: HOST, "sec-fetch-site": "cross-site", "x-vercel-forwarded-for": "3.3.3.3" } }), c);
  const d = fakeRes(); await h(req({ headers: { host: HOST, origin: `https://${HOST}`, "x-vercel-forwarded-for": "4.4.4.4" } }), d);
  assert.deepEqual([a.code, b.code, c.code, d.code], [405, 403, 403, 200]);
  const off = mk("fleet", { env: { SUPPLY_MAP_LIVE: "false" } }); const e = fakeRes(); await off.h(req(), e);
  assert.equal(e.code, 503);
});

test("feed responses set no cookie, because a CDN may cache them", async () => {
  const { h } = mk("fleet"); const res = fakeRes(); await h(req(), res);
  assert.equal(res.headers["Set-Cookie"], undefined);
});

test("a bad signing key gives a plain 503", async () => {
  const { h } = mk("fleet", { env: { MAP_SIGNING_PRIVATE_KEY: "not a key" } });
  const res = fakeRes(); await h(req(), res);
  assert.equal(res.code, 503);
});
