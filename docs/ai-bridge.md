# AI bridge (SEN-160)

`POST /api/ai/messages` (`api/ai/messages.js`). The browser never calls the AI provider. Only this function holds `GROQ_API_KEY`. The provider is chosen by `AI_PROVIDER`: `groq` (default, an OpenAI compatible API at `https://api.groq.com/openai/v1/chat/completions`, key `GROQ_API_KEY`) or `anthropic` (Claude Messages API, key `ANTHROPIC_API_KEY`). The page asks for the model `default`, and the server turns that into `AI_DEFAULT_MODEL` or the first model on the allowlist, so switching provider is a settings change only. The file `api/ai/messages.js` translates between the simple shape the page uses and the provider's shape, so the page does not care which provider is behind it.

Request the page sends: `{ model, max_tokens, system, messages: [{ role: "user", content: "<text>" }] }`. The server sends the provider `messages` with the system text first, and `max_completion_tokens` set to the capped value.
Reply: `{ content: [{ type: "text", text }], stop_reason, model }`. `stop_reason` is `max_tokens` when the answer was cut off.

## What the server enforces

| Rule | Behavior |
|---|---|
| Method | POST only, otherwise 405 |
| Origin | `Origin` (or `Referer`) host must equal our host. Missing or other host: 403. A first filter only |
| Limit | 10 a minute per visitor (SEN-157). 429 with `Retry-After`. If Redis is down: 503 |
| Body | JSON, at most `AI_MAX_BODY_BYTES` (default 128 KB), 1 to 20 messages, text only. Otherwise 413 or 400 |
| Model | Must be in `AI_MODEL_ALLOWLIST` (default `openai/gpt-oss-120b,openai/gpt-oss-20b`). Otherwise 400 |
| Tokens | `max_tokens = min(requested, AI_MAX_TOKENS)`. Missing becomes `AI_MAX_TOKENS`. `AI_MAX_TOKENS` is a whole number from 1000 to 8000, default 4000, recommended 3000 to 6000. A wrong value falls back to 4000. The ceiling of 8000 is fixed in the code and no setting lifts it. The page asks for 4000 too |
| Effort | `AI_EFFORT` is `low`, `medium` or `high`, default `medium`. A wrong value falls back to `medium`. For Anthropic it is sent as `output_config.effort`. For Groq it is `reasoning_effort`. The page cannot choose it. Thinking cannot be switched off on Sonnet 5.5, so effort is the only control |
| Tools | Never forwarded. The provider request is built from the model, the capped token limit, the system text and the messages only. `stream` is off. For the `openai/gpt-oss` models it also sets `reasoning_effort` (from `AI_EFFORT`) and `include_reasoning: false`, so the thinking never reaches the visitor. For Anthropic the request has no `thinking`, `budget_tokens`, `temperature`, `top_p` or `top_k` |
| Daily cap | `AI_DAILY_CAP` calls a day in total. Over: 503 with `code: "daily_cap"` |
| Kill switch | `SUPPLY_MAP_LIVE=false` gives 503 |
| Provider busy | If the provider itself answers 429 (its own plan limit), the visitor gets 429 with `Retry-After` and `code: "provider_busy"`, so the page says the helper is busy and not that the visitor used up their 10 a minute |
| Errors | Plain 502 message. No provider text, key or stack leaves the server. An empty provider answer is also a 502. The real reason is logged on the server only, as one line: `ai/messages: upstream failed: {"status","stop_reason","reason","model","effort","max_tokens"}`, where `reason` is `no text` when the reply held no answer. It never reaches the browser |
| Logs | One JSON line: time, hashed visitor, model, input and output tokens, status. Never the prompt or the answer |

`vercel.json` sets `maxDuration` 60 for this function. The provider call times out after 50 seconds.

## Notes for later issues

* **Provider limits.** The page sends its whole view, about 7,000 tokens, with every question. On Groq's free plan `openai/gpt-oss-120b` allows about 8,000 tokens a minute, so only about one question a minute gets through, whatever our own limit says. A paid plan, a smaller request or a model with a larger allowance removes this.

* The page's own request puts its whole view (fleet summary, country briefs, alerts) in one message. Measure its size in SEN-165 and raise `AI_MAX_BODY_BYTES` if needed. The issue suggested 32 KB, which may be too small.
* The page's built in button sends no tools. If SEN-165 needs the AI to call `set_view`, the bridge must forward a fixed server side copy of those four tool definitions. That is a decision for Gokul and is not done here.
* The daily cap counts attempts that pass the other checks, not only successful answers.
