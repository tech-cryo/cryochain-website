// AI bridge for the public supply map (SEN-160).
// The browser calls this same-origin endpoint. Only this server holds the AI provider key (Groq, an OpenAI compatible
// API). Whatever the browser sends, the server decides the model, the token cap and what is forwarded. Tools are never
// forwarded. The browser keeps talking in the simple shape it always used ({ model, max_tokens, system, messages } in,
// { content: [{ type: "text", text }], stop_reason } out), and this file translates to and from the provider.
import { limit as defaultLimit, getBackend, visitorKey } from "../_lib/ratelimit.js";

// Token cap for one answer. The ceiling is fixed in code: a wrong AI_MAX_TOKENS can never lift it (SEN-180).
const HARD_MAX_TOKENS = 8000;
const MIN_MAX_TOKENS = 1000;
const DEFAULT_MAX_TOKENS = 4000;
// Thinking cannot be switched off on Sonnet 5.5, so effort is the only control. High effort can spend the whole cap on
// thinking and write no answer, so the default is medium.
const EFFORTS = ["low", "medium", "high"];
const DEFAULT_EFFORT = "medium";
// AI_PROVIDER picks the provider: groq (default) or anthropic. The page sends model "default", and the server turns that
// into AI_DEFAULT_MODEL (or the first model on the allowlist), so changing provider is a settings change, not a page change.
const DEFAULT_MODELS = { groq: "openai/gpt-oss-120b,openai/gpt-oss-20b", anthropic: "claude-sonnet-5-5,claude-opus-5-5" };
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const MAX_MESSAGES = 20;
const MAX_SYSTEM_CHARS = 16000;

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

// AI_MAX_TOKENS: a whole number from 1000 to 8000. Anything else (text, zero, negative, too small, too big) falls back to
// the default. It never raises the cap above the fixed ceiling.
export function parseMaxTokens(v) {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isInteger(n) && n >= MIN_MAX_TOKENS && n <= HARD_MAX_TOKENS ? n : DEFAULT_MAX_TOKENS;
}
// AI_EFFORT: low, medium or high. Anything else falls back to medium.
export function parseEffort(v) {
  const e = String(v === undefined || v === null ? "" : v).trim().toLowerCase();
  return EFFORTS.includes(e) ? e : DEFAULT_EFFORT;
}

function settings(env) {
  const provider = String(env.AI_PROVIDER || "groq").toLowerCase() === "anthropic" ? "anthropic" : "groq";
  const list = String(env.AI_MODEL_ALLOWLIST || DEFAULT_MODELS[provider]).split(",").map((s) => s.trim()).filter(Boolean);
  return {
    provider,
    models: new Set(list),
    defaultModel: list.includes(String(env.AI_DEFAULT_MODEL || "")) ? env.AI_DEFAULT_MODEL : list[0],
    maxBody: num(env.AI_MAX_BODY_BYTES, 131072),
    maxTokens: parseMaxTokens(env.AI_MAX_TOKENS),
    effort: parseEffort(env.AI_EFFORT),
    dailyCap: num(env.AI_DAILY_CAP, 2000),
    allowedHosts: String(env.ALLOWED_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    live: String(env.SUPPLY_MAP_LIVE || "true").toLowerCase() !== "false",
  };
}

// A browser always sends Origin on a POST. Only our own host passes. This stops casual use from other websites.
// It is a first filter, not the lock: scripts can fake it, so the limits and caps are the real protection.
function sameSite(req, extraHosts) {
  const h = req.headers || {};
  const raw = h.origin || h.referer;
  if (!raw) return false;
  let host;
  try { host = new URL(raw).host.toLowerCase(); } catch { return false; }
  return host === String(h.host || "").toLowerCase() || extraHosts.includes(host);
}

function fail(res, code, message, extra = {}) {
  res.setHeader("Cache-Control", "no-store");
  res.status(code).json({ error: message, ...extra });
}

async function readBody(req, maxBytes) {
  if (Number(req.headers["content-length"]) > maxBytes) return { tooBig: true };
  if (req.body !== undefined && req.body !== null) {
    const text = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    if (Buffer.byteLength(text) > maxBytes) return { tooBig: true };
    return { data: typeof req.body === "string" ? JSON.parse(req.body) : req.body };
  }
  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) return { tooBig: true };
    chunks.push(c);
  }
  return { data: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
}

// Build the upstream request from scratch. Unknown fields (tools, tool_choice, stream, temperature, metadata, ...) are dropped.
export function buildUpstream(body, models, maxBodyChars, defaultModel, { maxTokens = DEFAULT_MAX_TOKENS, effort = DEFAULT_EFFORT } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send a JSON object." };
  const model = body.model === "default" ? defaultModel : body.model;
  if (typeof model !== "string" || !models.has(model)) return { error: "That model is not available." };
  const msgs = body.messages;
  if (!Array.isArray(msgs) || msgs.length < 1 || msgs.length > MAX_MESSAGES) return { error: "Send between 1 and 20 messages." };
  let chars = 0;
  const messages = [];
  for (const m of msgs) {
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string" || !m.content.trim()) {
      return { error: "Messages must be plain text from the user or the assistant." };
    }
    chars += m.content.length;
    messages.push({ role: m.role, content: m.content });
  }
  if (messages[0].role !== "user" || messages[messages.length - 1].role !== "user") return { error: "The first and last message must be from the user." };
  if (chars > maxBodyChars) return { error: "The question is too long." };
  const cap = Math.min(maxTokens, HARD_MAX_TOKENS);
  const out = { model, max_tokens: Math.min(num(body.max_tokens, cap), cap), effort, messages };
  if (body.system !== undefined) {
    if (typeof body.system !== "string" || body.system.length > MAX_SYSTEM_CHARS) return { error: "The instructions are not valid." };
    out.system = body.system;
  }
  return { upstream: out };
}

// Provider client. Builds the provider request from scratch, so nothing the browser sent can slip through.
export function createGroqClient({ apiKey, fetchImpl = fetch, url = GROQ_URL, timeoutMs = 50000 } = {}) {
  return {
    async chat(p) {
      if (!apiKey) throw new Error("The AI key is not configured.");
      const body = {
        model: p.model,
        max_completion_tokens: p.max_tokens,
        messages: [...(p.system ? [{ role: "system", content: p.system }] : []), ...p.messages],
        stream: false,
        // These models think before they answer. AI_EFFORT (low, medium, high) sets how much, and the thinking is never returned.
        ...(p.model.startsWith("openai/gpt-oss") ? { reasoning_effort: p.effort || DEFAULT_EFFORT, include_reasoning: false } : {}),
      };
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const r = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          signal: ctl.signal,
          redirect: "error",
        });
        if (!r.ok) {
          // A 429 from the provider means its own limit is reached (the free plan allows a limited number of tokens a minute).
          const wait = Math.ceil(Number(r.headers?.get?.("retry-after")) || 0);
          throw Object.assign(new Error(`The AI provider answered ${r.status}.`), { status: r.status, retryAfter: wait });
        }
        const d = await r.json();
        const choice = (d.choices || [])[0] || {};
        const text = typeof choice.message?.content === "string" ? choice.message.content : "";
        return {
          content: text ? [{ type: "text", text }] : [],
          stop_reason: choice.finish_reason === "length" ? "max_tokens" : "end_turn",
          model: d.model || p.model,
          usage: { input_tokens: d.usage?.prompt_tokens ?? null, output_tokens: d.usage?.completion_tokens ?? null },
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// Anthropic Messages API. Same job as the Groq client: build the request from scratch and return the simple shape.
export function createAnthropicClient({ apiKey, fetchImpl = fetch, url = ANTHROPIC_URL, timeoutMs = 50000 } = {}) {
  return {
    async chat(p) {
      if (!apiKey) throw new Error("The AI key is not configured.");
      // Sonnet 5.5: omit "thinking" (adaptive by default), set effort in output_config. No budget_tokens, temperature, top_p or top_k.
      const body = {
        model: p.model,
        max_tokens: p.max_tokens,
        messages: p.messages,
        ...(p.system ? { system: p.system } : {}),
        output_config: { effort: p.effort || DEFAULT_EFFORT },
      };
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const r = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
          body: JSON.stringify(body),
          signal: ctl.signal,
          redirect: "error",
        });
        if (!r.ok) {
          const wait = Math.ceil(Number(r.headers?.get?.("retry-after")) || 0);
          throw Object.assign(new Error(`The AI provider answered ${r.status}.`), { status: r.status, retryAfter: wait });
        }
        const d = await r.json();
        const content = (d.content || []).filter((b) => b.type === "text" && b.text).map((b) => ({ type: "text", text: b.text }));
        return {
          content,
          stop_reason: d.stop_reason === "max_tokens" ? "max_tokens" : "end_turn",
          model: d.model || p.model,
          usage: { input_tokens: d.usage?.input_tokens ?? null, output_tokens: d.usage?.output_tokens ?? null },
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function createHandler({ env = process.env, limit = defaultLimit, client, dailyCheck, log = (l) => console.log(JSON.stringify(l)) } = {}) {
  let sdk = client;
  return async function handler(req, res) {
    const cfg = settings(env);
    const done = (code, usage, model) => log({ t: new Date().toISOString(), route: "ai/messages", visitor: safeVisitor(req), model: model || null, in: usage?.input_tokens ?? null, out: usage?.output_tokens ?? null, status: code });

    // Kill switch (SEN-167): one env var turns this off.
    if (!cfg.live) { fail(res, 503, "This feature is switched off for now."); return done(503); }

    if (req.method !== "POST") { res.setHeader("Allow", "POST"); fail(res, 405, "Use POST."); return done(405); }
    if (!sameSite(req, cfg.allowedHosts)) { fail(res, 403, "This request is not allowed."); return done(403); }

    // Limit before any parsing or paid work. Fails closed if the store is down.
    if (!(await limit(req, res, { name: "claude" }))) return done(res.statusCode || 429);

    if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) { fail(res, 415, "Send JSON."); return done(415); }
    let body;
    try {
      const r = await readBody(req, cfg.maxBody);
      if (r.tooBig) { fail(res, 413, "The question is too long."); return done(413); }
      body = r.data;
    } catch { fail(res, 400, "That request is not valid."); return done(400); }

    const built = buildUpstream(body, cfg.models, cfg.maxBody, cfg.defaultModel, { maxTokens: cfg.maxTokens, effort: cfg.effort });
    if (built.error) { fail(res, 400, built.error); return done(400); }

    // Daily cost guard across all visitors.
    try {
      const b = (dailyCheck && { check: dailyCheck }) || getBackend();
      if (!b) throw new Error("no store");
      const r = await b.check("claude:daily", cfg.dailyCap, 86400);
      if (!r.success) { res.setHeader("Retry-After", "3600"); fail(res, 503, "The helper is resting for today. Please come back tomorrow.", { code: "daily_cap" }); return done(503, null, built.upstream.model); }
    } catch (e) {
      console.error("ai/messages: daily cap store failed:", e && e.message);
      fail(res, 503, "This service is busy. Please try again shortly."); return done(503, null, built.upstream.model);
    }

    try {
      sdk ||= cfg.provider === "anthropic" ? createAnthropicClient({ apiKey: env.ANTHROPIC_API_KEY }) : createGroqClient({ apiKey: env.GROQ_API_KEY });
      const msg = await sdk.chat(built.upstream);
      // Return only text and the stop reason, never the raw upstream body.
      const content = (msg.content || []).filter((b) => b.type === "text" && b.text).map((b) => ({ type: "text", text: b.text }));
      if (!content.length) throw Object.assign(new Error("The AI provider returned no text."), { noText: true, stopReason: msg.stop_reason || null });
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ content, stop_reason: msg.stop_reason || null, model: msg.model || built.upstream.model });
      return done(200, msg.usage, built.upstream.model);
    } catch (e) {
      // Log the reason on the server only. Never send the upstream error, key or stack to the browser.
      // Status, stop reason and "no text" only: never the message text, the prompt or the answer.
      console.error("ai/messages: upstream failed:", JSON.stringify({
        status: (e && e.status) || null,
        stop_reason: (e && e.stopReason) || null,
        reason: e && e.noText ? "no text" : (e && e.name) || "error",
        model: built.upstream.model,
        effort: built.upstream.effort,
        max_tokens: built.upstream.max_tokens,
      }));
      if (e && e.status === 429) {
        // Tell the visitor to wait, and say it is the helper that is busy, not their own limit.
        const wait = Math.min(Math.max(Number(e.retryAfter) || 20, 1), 60);
        res.setHeader("Retry-After", String(wait));
        fail(res, 429, `The AI helper is busy. Try again in ${wait} seconds.`, { code: "provider_busy" });
        return done(429, null, built.upstream.model);
      }
      fail(res, 502, "The AI helper could not answer right now. Please try again.");
      return done(502, null, built.upstream.model);
    }
  };
}

function safeVisitor(req) { try { return visitorKey(req); } catch { return null; } }

export default createHandler();
