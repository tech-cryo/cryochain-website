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
2. Optional: set `RATELIMIT_SALT` to long random text.
3. On Vercel with no Redis variables the limiter treats the store as down (so `claude` refuses). Outside Vercel it uses an in memory store, for local work only.

## Check it

```
npm test
node scripts/ratelimit-dev-server.mjs          # window 1
bash scripts/ratelimit-check.sh http://localhost:8787/ 11   # window 2: calls 1 to 10 give 200, call 11 gives 429
```
