# Map endpoints (SEN-162)

`GET /api/map/feed` (supply) and `GET /api/map/fleet` (trucks and jobs). Files: `api/map/*.js`, shared code in `api/_lib/` (`mapfeed.js`, `envelope.js`, `upstream.js`, `validate.js`).

```
Browser -> /api/map/fleet -> limiter -> memory cache (15 s) -> app landing-feed (signed call, 5 s timeout)
        <- signed envelope <- schema check <- app answer
```

## What happens on a call

1. Kill switch (`SUPPLY_MAP_LIVE=false`) gives 503. Not GET gives 405.
2. Cross site calls are refused (403): `Sec-Fetch-Site` other than same-origin, or an `Origin` or `Referer` for another host. Tools that send none of these (curl) are allowed. This is a first filter only.
3. Rate limit by address only (feed 6 a minute, fleet 12 a minute). No cookie is set, because a CDN may cache these responses.
4. The app is called with the signed headers below. Timeout 5 seconds. Failure gives 503 and nothing is signed.
5. The answer is checked against `docs/schema/supply.schema.json` or `fleet.schema.json`. A mismatch (an extra field such as a farmer name counts) gives 502 and nothing is signed. The reason goes to the server log only.
6. The data is signed as an ES256 envelope with scope `{ role: "public", org_name: "CryoChain" }`. Supply lives 300 seconds, fleet 120.

## Signed call to the app (SEN-161 must match this)

Headers: `x-landing-ts` (unix seconds) and `x-landing-sig` = lowercase hex HMAC-SHA256 with `LANDING_FEED_SECRET` over three lines joined by `\n`:

```
GET
/<route>        (/supply or /fleet)
<x-landing-ts>
```

The route is only the last part of the URL, not the full path. The platform puts its own prefix in front of the function name (`/functions/v1/landing-feed/...`), and that prefix must not matter.

The app rejects timestamps more than 60 seconds old or ahead. Routes are `<LANDING_FEED_URL>/supply` and `<LANDING_FEED_URL>/fleet`. The app answers with the `data` object of `docs/supply-map-contract.md`. Redirects are refused.

The issue text says "method + path + ts" without a separator. A newline between the parts is used here so the parts cannot run into each other. The app side is `supabase/functions/landing-feed/handler.ts` (SEN-161) and must use exactly this text.

## Caching

* In function memory: fleet 15 seconds, supply 120 seconds, one app call at a time. 100 visitors do not mean 100 app calls.
* CDN: fleet `s-maxage=15, stale-while-revalidate=30`, supply `s-maxage=120, stale-while-revalidate=120`. Cache time plus stale time stays below the envelope life, so a cached envelope never reaches a visitor already expired. (The issue suggested `s-maxage=300` for supply. With a 300 second envelope that could serve an expired one.)

## Keys

```
node scripts/make-keys.mjs k2026-12
```

Writes the private key to a file (never printed), prints the public key as JSON for `CRYOCHAIN_CONFIG.keys`. Paste the private file into Vercel as `MAP_SIGNING_PRIVATE_KEY` (a one line value with `\n` is accepted), set `MAP_SIGNING_KID`, delete the file. `*.pem` is in `.gitignore`. Rotate every 90 days: publish the new public key in the page a week before switching (the page accepts several keys by id).

The page config (`keys`, `audienceHost`, `sampleFleet`) is added in SEN-163 and SEN-164, not here.

## Checks

`npm test` covers: the page's own verification steps accept our envelopes; tampered, expired, wrong host and wrong purpose are refused; the 13th fleet call is 429; app down is 503 and fast; a hanging app call is cut off; a schema failure is 502 and not signed; no key, secret or app address in any response.

The real page was also run against these handlers locally with a generated key: it accepted both envelopes and refused a tampered one.
