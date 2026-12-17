// Run with: npm test. The AI provider is mocked, so no key or network is used.
import test from "node:test";
import assert from "node:assert/strict";
import { createHandler, createGroqClient, createAnthropicClient } from "./messages.js";
import { createLimiter, memoryBackend } from "../_lib/ratelimit.js";

const HOST = "map.example.com";
const MODEL = "openai/gpt-oss-120b";
function fakeRes() {
  const res = { headers: {}, code: 200, body: null };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.code = c; res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}
function mkReq(body, over = {}) {
  return { method: "POST", ...over, body, headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/json", "x-vercel-forwarded-for": "1.1.1.1", ...(over.headers || {}) } };
}
const good = () => ({ model: MODEL, max_tokens: 1500, system: "Be brief.", messages: [{ role: "user", content: "Hello" }] });

function setup(extra = {}) {
  const calls = [];
  const client = { chat: async (p) => { calls.push(p); return { content: [{ type: "text", text: "Hi" }, { type: "tool_use", id: "x", name: "y", input: {} }], stop_reason: "end_turn", model: p.model, usage: { input_tokens: 5, output_tokens: 2 } }; } };
  const logs = [];
  const limit = createLimiter({ backend: memoryBackend(), log: () => {} });
  const handler = createHandler({ env: { GROQ_API_KEY: "gsk_TESTKEY", ...extra.env }, client: extra.client || client, limit, dailyCheck: extra.dailyCheck || (async () => ({ success: true })), log: (l) => logs.push(l) });
  return { calls, logs, handler };
}

test("answers a normal question and returns only text", async () => {
  const { handler, calls } = setup();
  const res = fakeRes();
  await handler(mkReq(good()), res);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.content, [{ type: "text", text: "Hi" }]);
  assert.equal(res.body.stop_reason, "end_turn");
  assert.equal(calls.length, 1);
});

test("max_tokens 99999 reaches the provider as 2000; missing becomes 2000", async () => {
  const { handler, calls } = setup();
  await handler(mkReq({ ...good(), max_tokens: 99999 }), fakeRes());
  const b = good(); delete b.max_tokens;
  await handler(mkReq(b, { headers: { "x-vercel-forwarded-for": "2.2.2.2" } }), fakeRes());
  assert.equal(calls[0].max_tokens, 2000);
  assert.equal(calls[1].max_tokens, 2000);
});

test("a model not on the allowlist gets 400 and nothing is sent", async () => {
  const { handler, calls } = setup();
  const res = fakeRes();
  await handler(mkReq({ ...good(), model: "some-other-model" }), res);
  assert.equal(res.code, 400);
  assert.equal(calls.length, 0);
});

test("the allowlist can be set with AI_MODEL_ALLOWLIST", async () => {
  const { handler, calls } = setup({ env: { AI_MODEL_ALLOWLIST: "openai/gpt-oss-20b" } });
  const a = fakeRes(); await handler(mkReq(good()), a);
  const b = fakeRes(); await handler(mkReq({ ...good(), model: "openai/gpt-oss-20b" }, { headers: { "x-vercel-forwarded-for": "2.2.2.2" } }), b);
  assert.equal(a.code, 400);
  assert.equal(b.code, 200);
  assert.equal(calls.length, 1);
});

test("tools and other extra fields are not forwarded", async () => {
  const { handler, calls } = setup();
  await handler(mkReq({ ...good(), tools: [{ name: "bash" }], tool_choice: { type: "any" }, stream: true, temperature: 1, metadata: { a: 1 } }), fakeRes());
  assert.deepEqual(Object.keys(calls[0]).sort(), ["max_tokens", "messages", "model", "system"]);
});

test("the 11th call in a minute is 429", async () => {
  const { handler } = setup();
  let last;
  for (let i = 0; i < 11; i++) { last = fakeRes(); await handler(mkReq(good()), last); }
  assert.equal(last.code, 429);
  assert.ok(last.headers["Retry-After"]);
});

test("a different Origin, or none, is refused", async () => {
  const { handler, calls } = setup();
  const a = fakeRes(); await handler(mkReq(good(), { headers: { origin: "https://evil.example" } }), a);
  const b = fakeRes(); await handler(mkReq(good(), { headers: { origin: undefined } }), b);
  assert.equal(a.code, 403);
  assert.equal(b.code, 403);
  assert.equal(calls.length, 0);
});

test("only POST is allowed", async () => {
  const { handler } = setup();
  const res = fakeRes();
  await handler(mkReq(good(), { method: "GET" }), res);
  assert.equal(res.code, 405);
  assert.equal(res.headers.Allow, "POST");
});

test("oversized body and non text content are refused", async () => {
  const { handler, calls } = setup({ env: { AI_MAX_BODY_BYTES: "500" } });
  const big = fakeRes(); await handler(mkReq({ ...good(), messages: [{ role: "user", content: "x".repeat(1000) }] }), big);
  const blocks = fakeRes(); await handler(mkReq({ ...good(), messages: [{ role: "user", content: [{ type: "image" }] }] }, { headers: { "x-vercel-forwarded-for": "3.3.3.3" } }), blocks);
  assert.equal(big.code, 413);
  assert.equal(blocks.code, 400);
  assert.equal(calls.length, 0);
});

test("daily cap gives a friendly 503 with a code", async () => {
  const { handler, calls } = setup({ dailyCheck: async () => ({ success: false }) });
  const res = fakeRes();
  await handler(mkReq(good()), res);
  assert.equal(res.code, 503);
  assert.equal(res.body.code, "daily_cap");
  assert.equal(calls.length, 0);
});

test("a provider failure returns a plain 502 with no provider text or key", async () => {
  const failing = { chat: async () => { throw Object.assign(new Error("401 invalid key gsk_TESTKEY"), { status: 401 }); } };
  const { handler } = setup({ client: failing });
  const res = fakeRes();
  await handler(mkReq(good()), res);
  assert.equal(res.code, 502);
  assert.ok(!JSON.stringify(res.body).includes("gsk_"));
  assert.ok(!JSON.stringify(res.body).includes("401"));
});

test("the provider's own rate limit gives a 429 that says the helper is busy, with a wait time", async () => {
  const busy = { chat: async () => { throw Object.assign(new Error("429"), { status: 429, retryAfter: 17 }); } };
  const { handler } = setup({ client: busy });
  const res = fakeRes();
  await handler(mkReq(good()), res);
  assert.equal(res.code, 429);
  assert.equal(res.headers["Retry-After"], "17");
  assert.equal(res.body.code, "provider_busy");
  assert.ok(!JSON.stringify(res.body).includes("429 "));
});

test("the provider client reads Retry-After from a 429", async () => {
  const fetchImpl = async () => ({ ok: false, status: 429, headers: { get: (k) => (k === "retry-after" ? "12" : null) }, json: async () => ({}) });
  await assert.rejects(createGroqClient({ apiKey: "k", fetchImpl }).chat({ model: MODEL, max_tokens: 10, messages: [{ role: "user", content: "x" }] }), (e) => e.status === 429 && e.retryAfter === 12);
});

test("an empty provider answer is a 502, not a blank success", async () => {
  const empty = { chat: async () => ({ content: [], stop_reason: "end_turn", usage: {} }) };
  const { handler } = setup({ client: empty });
  const res = fakeRes();
  await handler(mkReq(good()), res);
  assert.equal(res.code, 502);
});

test("the log line has counts but never the prompt or the answer", async () => {
  const { handler, logs } = setup();
  await handler(mkReq({ ...good(), messages: [{ role: "user", content: "SECRET QUESTION" }] }), fakeRes());
  const line = JSON.stringify(logs[0]);
  assert.ok(!line.includes("SECRET QUESTION") && !line.includes('"Hi"'));
  assert.equal(logs[0].in, 5);
  assert.equal(logs[0].out, 2);
  assert.equal(logs[0].status, 200);
});

test("kill switch gives 503 before anything else", async () => {
  const { handler, calls } = setup({ env: { SUPPLY_MAP_LIVE: "false" } });
  const res = fakeRes();
  await handler(mkReq(good()), res);
  assert.equal(res.code, 503);
  assert.equal(calls.length, 0);
});

// The provider client: what actually goes over the wire.
test("the provider request is built from scratch, with the key only in the header", async () => {
  let seen;
  const fetchImpl = async (url, opts) => { seen = { url, opts, body: JSON.parse(opts.body) }; return { ok: true, json: async () => ({ model: MODEL, choices: [{ message: { content: "Answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 3 } }) }; };
  const out = await createGroqClient({ apiKey: "gsk_TESTKEY", fetchImpl }).chat({ model: MODEL, max_tokens: 2000, system: "Be brief.", messages: [{ role: "user", content: "Hi" }] });
  assert.equal(seen.url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(seen.opts.headers.authorization, "Bearer gsk_TESTKEY");
  assert.ok(!seen.opts.body.includes("gsk_TESTKEY"));
  assert.equal(seen.body.max_completion_tokens, 2000);
  assert.deepEqual(seen.body.messages, [{ role: "system", content: "Be brief." }, { role: "user", content: "Hi" }]);
  assert.equal(seen.body.tools, undefined);
  assert.equal(seen.body.stream, false);
  assert.equal(seen.body.reasoning_effort, "low");
  assert.equal(seen.opts.redirect, "error");
  assert.deepEqual(out.content, [{ type: "text", text: "Answer" }]);
  assert.deepEqual(out.usage, { input_tokens: 7, output_tokens: 3 });
});

test("a cut off answer is reported as max_tokens", async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: "Part" }, finish_reason: "length" }], usage: {} }) });
  const out = await createGroqClient({ apiKey: "k", fetchImpl }).chat({ model: MODEL, max_tokens: 10, messages: [{ role: "user", content: "x" }] });
  assert.equal(out.stop_reason, "max_tokens");
});

test("reasoning settings are only sent to models that take them; no key is a clear error", async () => {
  let body;
  const fetchImpl = async (u, o) => { body = JSON.parse(o.body); return { ok: true, json: async () => ({ choices: [{ message: { content: "x" }, finish_reason: "stop" }] }) }; };
  await createGroqClient({ apiKey: "k", fetchImpl }).chat({ model: "llama-3.3-70b-versatile", max_tokens: 10, messages: [{ role: "user", content: "x" }] });
  assert.equal(body.reasoning_effort, undefined);
  await assert.rejects(createGroqClient({ apiKey: "", fetchImpl }).chat({ model: MODEL, max_tokens: 10, messages: [] }), /not configured/);
});

test("a hanging provider is cut off by the timeout", async () => {
  const hang = (u, { signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(Object.assign(new Error("x"), { name: "AbortError" }))));
  const t = Date.now();
  await assert.rejects(createGroqClient({ apiKey: "k", fetchImpl: hang, timeoutMs: 50 }).chat({ model: MODEL, max_tokens: 10, messages: [{ role: "user", content: "x" }] }));
  assert.ok(Date.now() - t < 1000);
});

// Provider choice and the "default" model alias
test("the page can ask for the default model, and the server resolves it", async () => {
  const { handler, calls } = setup();
  await handler(mkReq({ ...good(), model: "default" }), fakeRes());
  assert.equal(calls[0].model, "openai/gpt-oss-120b");
  const { handler: h2, calls: c2 } = setup({ env: { AI_DEFAULT_MODEL: "openai/gpt-oss-20b" } });
  await h2(mkReq({ ...good(), model: "default" }), fakeRes());
  assert.equal(c2[0].model, "openai/gpt-oss-20b");
});

test("AI_PROVIDER=anthropic uses Claude model names, and a Groq model is then refused", async () => {
  const { handler, calls } = setup({ env: { AI_PROVIDER: "anthropic" } });
  await handler(mkReq({ ...good(), model: "default" }), fakeRes());
  assert.equal(calls[0].model, "claude-sonnet-5-5");
  const res = fakeRes();
  await handler(mkReq(good(), { headers: { "x-vercel-forwarded-for": "2.2.2.2" } }), res); // MODEL is a Groq model
  assert.equal(res.code, 400);
});

test("the Anthropic request is built from scratch, with the key only in the header, and tools never go", async () => {
  let seen;
  const fetchImpl = async (url, opts) => { seen = { url, opts, body: JSON.parse(opts.body) }; return { ok: true, json: async () => ({ model: "claude-sonnet-5-5", content: [{ type: "text", text: "Answer" }, { type: "tool_use", id: "t" }], stop_reason: "end_turn", usage: { input_tokens: 9, output_tokens: 4 } }) }; };
  const out = await createAnthropicClient({ apiKey: "sk-ant-TESTKEY", fetchImpl }).chat({ model: "claude-sonnet-5-5", max_tokens: 2000, system: "Be brief.", messages: [{ role: "user", content: "Hi" }] });
  assert.equal(seen.url, "https://api.anthropic.com/v1/messages");
  assert.equal(seen.opts.headers["x-api-key"], "sk-ant-TESTKEY");
  assert.equal(seen.opts.headers["anthropic-version"], "2023-06-01");
  assert.ok(!seen.opts.body.includes("sk-ant-TESTKEY"));
  assert.deepEqual(Object.keys(seen.body).sort(), ["max_tokens", "messages", "model", "system"]);
  assert.deepEqual(out.content, [{ type: "text", text: "Answer" }]);
  assert.deepEqual(out.usage, { input_tokens: 9, output_tokens: 4 });
});

test("an Anthropic 429 carries Retry-After, and a cut off answer is max_tokens", async () => {
  const busy = async () => ({ ok: false, status: 429, headers: { get: (k) => (k === "retry-after" ? "8" : null) }, json: async () => ({}) });
  await assert.rejects(createAnthropicClient({ apiKey: "k", fetchImpl: busy }).chat({ model: "m", max_tokens: 5, messages: [] }), (e) => e.status === 429 && e.retryAfter === 8);
  const cut = async () => ({ ok: true, json: async () => ({ content: [{ type: "text", text: "Part" }], stop_reason: "max_tokens" }) });
  assert.equal((await createAnthropicClient({ apiKey: "k", fetchImpl: cut }).chat({ model: "m", max_tokens: 5, messages: [] })).stop_reason, "max_tokens");
});
