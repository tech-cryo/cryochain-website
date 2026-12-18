# AI bridge (SEN-160)

`POST /api/ai/messages` (`api/ai/messages.js`). The browser never calls the AI provider. Provider keys stay in this function. The provider is chosen by `AI_PROVIDER`: `groq` (default, an OpenAI compatible API at `https://api.groq.com/openai/v1/chat/completions`, key `GROQ_API_KEY`) or `anthropic` (Claude Messages API, key `ANTHROPIC_API_KEY`). The page asks for the model `default`, and the server turns that into `AI_DEFAULT_MODEL` or the first model on the allowlist, so switching provider is a settings change only. The file `api/ai/messages.js` translates between the simple shape the page uses and the provider's shape, so the page does not care which provider is behind it.

Redis is optional. When configured, limits are shared through Upstash. Otherwise, the function uses a bounded in-memory store for the per-minute rate limit and daily cap. On Vercel, counters are per warm function instance, can reset on cold starts, and do not provide a global spending limit. Set provider-side spending limits while running without a shared store.

Request the page sends: `{ model, max_tokens, system, messages: [{ role: "user", content: "<text>" }] }`. The server sends the provider `messages` with the system text first, and `max_completion_tokens` set to the capped value.
Reply: `{ content: [{ type: "text", text }], stop_reason, model }`. `stop_reason` is `max_tokens` when the answer was cut off.

## What the server enforces

| Rule | Behavior |
|---|---|
| Method | POST only, otherwise 405 |
| Origin | `Origin` (or `Referer`) host must equal our host. Missing or other host: 403. A first filter only |
| Limit | 10 a minute per visitor (SEN-157). 429 with `Retry-After`. Without Redis, the bounded per-instance store applies best-effort limits |
| Body | JSON, at most `AI_MAX_BODY_BYTES` (default 128 KB), 1 to 20 messages, text only. Otherwise 413 or 400 |
| Model | Must be in `AI_MODEL_ALLOWLIST` (default `openai/gpt-oss-120b,openai/gpt-oss-20b`). Otherwise 400 |
| Tokens | `max_tokens = min(requested, 2000)`. Missing becomes 2000 |
| Tools | Never forwarded. The provider request is built from the model, the capped token limit, the system text and the messages only. `stream` is off. For the `openai/gpt-oss` models it also sets `reasoning_effort: low` and `include_reasoning: false`, so the model's thinking does not eat the token cap or reach the visitor |
| Daily cap | `AI_DAILY_CAP` calls a day in total. Over: 503 with `code: "daily_cap"` |
| Kill switch | `SUPPLY_MAP_LIVE=false` gives 503 |
| Provider busy | If the provider itself answers 429 (its own plan limit), the visitor gets 429 with `Retry-After` and `code: "provider_busy"`, so the page says the helper is busy and not that the visitor used up their 10 a minute |
| Errors | Plain 502 message. No provider text, key or stack leaves the server. An empty provider answer is also a 502 |
| Logs | One JSON line: time, hashed visitor, model, input and output tokens, status. Never the prompt or the answer |

`vercel.json` sets `maxDuration` 60 for this function. The provider call times out after 50 seconds.

## Notes for later issues

* **Provider limits.** The page sends its whole view, about 7,000 tokens, with every question. On Groq's free plan `openai/gpt-oss-120b` allows about 8,000 tokens a minute, so only about one question a minute gets through, whatever our own limit says. A paid plan, a smaller request or a model with a larger allowance removes this.

* The page's own request puts its whole view (fleet summary, country briefs, alerts) in one message. Measure its size in SEN-165 and raise `AI_MAX_BODY_BYTES` if needed. The issue suggested 32 KB, which may be too small.
* The page's built in button sends no tools. If SEN-165 needs the AI to call `set_view`, the bridge must forward a fixed server side copy of those four tool definitions. That is a decision for Gokul and is not done here.
* The daily cap counts attempts that pass the other checks, not only successful answers.
