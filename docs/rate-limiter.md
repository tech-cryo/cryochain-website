# Rate limiter (SEN-157)

`api/_lib/ratelimit.js` is called first by every public function under `api/`. Files that start with an underscore are not deployed as endpoints.

```js
import { limit } from "../_lib/ratelimit.js";

export default async function handler(req, res) {
  if (!(await limit(req, res, { name: "claude" }))) return; // the limiter already answered
  // ... the rest of the function
}
```

## Presets

| name | limit | if Redis is down |
|---|---|---|
| `claude` | 10 per 60 s | refuse with 503 (fail closed) |
| `fleet` | 12 per 60 s | allow, log the failure (fail open) |
| `supply` | 6 per 60 s | allow, log the failure (fail open) |

Override with `limit(req, res, { name: "x", max: 5, windowSec: 30, failClosed: true })`.

## How a visitor is counted

* By network address. Read only from the headers Vercel sets itself (`x-vercel-forwarded-for`, then `x-real-ip`). IPv6 visitors are counted by their /64 block.
* By an anonymous cookie `cc_vid` (random id, HttpOnly, Secure, SameSite Lax, 30 days).
* Both counts must pass. If either is over, the answer is **429** with a `Retry-After` header. Clearing the cookie does not reset the address count, and switching address does not reset the cookie count.
* Keys are hashed before they reach Redis. Nothing readable is stored or logged.

## Setup

1. In Vercel, add the **Upstash Redis** integration from the Marketplace to the project. It sets `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`, or the `KV_REST_API_URL` and `KV_REST_API_TOKEN` pair. The limiter reads both. Confirm the names in the Vercel dashboard after connecting.
   **Or use any Redis (SEN-180):** set `REDIS_URL`. The limiter then uses `ioredis` and a Lua sliding window that runs on the Redis server in one step. `REDIS_URL` wins when both are set. The AI daily cap uses the same store, so it works too.
   * One shared client per function instance, with short timeouts (commands 1.5 s, connect 2 s). If Redis is slow or down, the AI endpoint refuses (503) and the feeds let the call through, the same as for Upstash.
   * **Free Redis Cloud plan: local work and staging only.** It has 30 connections, 100 operations a second, 5 GB a month, one IP allow rule and **no TLS**. No TLS means the password and the traffic cross the internet in plain text. One IP rule cannot cover Vercel's changing addresses, so the database stays open to all addresses behind a password. And 100 operations a second is easy to use up with the abuse the limiter exists to stop (one AI call uses about 3).
   * **Production:** paid Redis Cloud (the 250 MB plan has TLS and 256 connections, use a `rediss://` URL) or keep Upstash.
   * Vercel's connection pooling helper (`attachDatabasePool` in `@vercel/functions`) lists ioredis as supported, but we found no ioredis example, so it is not used yet. Try it on a preview before adding it.
2. Optional: set `RATELIMIT_SALT` to long random text.
3. On Vercel with no Redis variables the limiter treats the store as down (so `claude` refuses). Outside Vercel it uses an in memory store, for local work only.

## Check it

```
npm test
REDIS_TEST_URL=redis://127.0.0.1:6390 npm test      # also runs the real Redis test (start Redis first, see the runbook)
node scripts/ratelimit-dev-server.mjs          # window 1
bash scripts/ratelimit-check.sh http://localhost:8787/ 11   # window 2: calls 1 to 10 give 200, call 11 gives 429
```
