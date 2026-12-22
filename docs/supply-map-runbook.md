# Public supply map runbook (SEN-167)

How the live supply map works, how to switch it on, how to switch it off fast, and what to do when something goes wrong. Written so a person who did not build it can follow it.

## 1. What runs where

```
Visitor browser
  supply-map.html (static page, holds only the PUBLIC signing key)
     |  same-origin calls only
     v
Vercel functions (this repo, api/)
  /api/map/feed   /api/map/fleet   /api/ai/messages
     |  signed call, secret in Vercel      |  provider call, key in Vercel
     v                                      v
Supabase function landing-feed (app repo)   AI provider (Groq or Anthropic)
     |
     v
SQL functions public_map_supply and public_map_fleet (the privacy rules live here)
```

Rate limits and the daily AI cap live in Upstash Redis. Details: `docs/map-endpoints.md`, `docs/ai-bridge.md`, `docs/rate-limiter.md`, `docs/supply-map-contract.md`.

## 2. Every setting and where it lives

| Name | Where | What |
|---|---|---|
| `MAP_SIGNING_KID` | Vercel, Production | Name of the signing key, for example `k2026-12` |
| `MAP_SIGNING_PRIVATE_KEY` | Vercel, Production | Private signing key (PEM, one line with `\n` is fine). Never in git or the page |
| `MAP_PUBLIC_KEYS` | Vercel, Production (read at build time) | The matching public half, the JSON printed by `node scripts/make-keys.mjs <kid>`, on one line. The build writes it into `supply-map.html`, so nobody edits the page to change a key |
| `LANDING_FEED_URL` | Vercel, Production | `https://<project>.supabase.co/functions/v1/landing-feed` |
| `LANDING_FEED_SECRET` | Vercel, Production **and** Supabase secrets | Same value on both sides. `openssl rand -hex 32` |
| `MAP_ID_SALT` | Supabase secrets | Salt for the hashed truck and job ids. Keep it stable |
| `GHS_PER_USD` | Supabase secrets (optional) | Cedis per dollar. Without it prices are left out |
| `AI_PROVIDER` | Vercel | `groq` (default) or `anthropic` |
| `GROQ_API_KEY` / `ANTHROPIC_API_KEY` | Vercel, Production | The key for the chosen provider |
| `AI_MODEL_ALLOWLIST`, `AI_DEFAULT_MODEL` | Vercel | Models the page may use, and the one for "default" |
| `AI_DAILY_CAP` | Vercel | Calls a day across all visitors (default 2000). Confirm the number with William |
| `AI_MAX_BODY_BYTES` | Vercel | Largest AI request (default 131072) |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` (or the `KV_REST_API_*` pair) | Vercel, from the Upstash integration | Rate limit store |
| `RATELIMIT_SALT` | Vercel (optional) | Salt for hashed visitor keys |
| `SUPPLY_MAP_LIVE` | Vercel | `false` is the kill switch (section 4) |
| `MAP_AUDIENCE_HOST` | Vercel (optional) | Host the signed data is issued for. Default: the request host. It must match what the page sees in `location.host` |

Preview deployments should get separate test values, or none. The page only goes live when `MAP_PUBLIC_KEYS` is set for that build, so a preview without it stays on sample data.

## 3. Switching it on (launch checklist)

App side (see the landing-feed README in the app repo):
1. Deploy the migrations (map lookups, `public_map_fleet`, `public_map_supply`) to production.
2. `supabase secrets set LANDING_FEED_SECRET=... MAP_ID_SALT=...` (and `GHS_PER_USD`).
3. Deploy `landing-feed`. Run `supabase/functions/landing-feed/lockdown.sh` against it. Every line must say ok.
4. Check the unmapped reports in the ops database (`map_unmapped_products`, `map_unmapped_supply`) and ask ops to review the region centres.

Landing side:
5. Connect the Upstash Redis integration in Vercel.
6. `node scripts/make-keys.mjs k2026-12`. Paste the private file into Vercel as `MAP_SIGNING_PRIVATE_KEY`, set `MAP_SIGNING_KID`, delete the file.
7. Set the other variables in section 2 (Production only).
8. Set `MAP_PUBLIC_KEYS` in Vercel to the printed public key (one line), then deploy. The build puts it into the page. Do not paste it into `supply-map.html`.
9. On the deployed page run: `node scripts/verify/privacy-scan.mjs <url>`, `bash scripts/verify/lockdown.sh <url>`, `bash scripts/verify/secret-scan.sh`. Look at the page: supply rows, trucks, the AI panel.
10. Set a monthly spend limit at the AI provider, and set up the alerts in section 6.

## 4. Kill switch (turn it off fast)

**Switch off the live data and the AI:** set `SUPPLY_MAP_LIVE=false` in Vercel and redeploy (or promote a redeploy). `/api/map/feed`, `/api/map/fleet` and `/api/ai/messages` then answer 503. The page keeps the last data it already has and shows "Data may be out of date" or "Trucks are not available right now"; a visitor who opens it fresh sees the sample data. To bring it back, set it to `true` (or delete it) and redeploy. Tested in unit tests (`api/map/map.test.js`, `api/ai/messages.test.js`). **Test it once on production and write the result on SEN-167.**

**Switch the page back to sample data in one deploy:** remove `MAP_PUBLIC_KEYS` in Vercel and redeploy. With no key the page never asks for the feeds and shows the sample rows and the sample fleet.

**Stop only the AI panel:** unset `AI_PROVIDER`'s key (the panel then shows "The AI helper could not answer right now") or set `AI_DAILY_CAP=1`.

## 5. Rollback in under 10 minutes

1. In Vercel, Deployments, find the last good deployment, Promote to Production (about a minute). That alone undoes any page or function change.
2. If the problem is the data, do the kill switch first (section 4), then fix, then switch back on.
3. If the problem is in the app, the page keeps working on its last data and then on sample data. Roll the Supabase function back with the previous deploy of `landing-feed`; the SQL functions can be replaced with `create or replace` from the previous migration.
4. Release from `dev` to `main` is a separate step, agreed with Gokul.

## 6. Alerts to set up

Nothing can send these alerts yet. Create them where the data is:

| Alert | Where | Suggested rule |
|---|---|---|
| AI calls over the daily cap | Vercel logs: JSON lines with `route` `ai/messages` and `status` 503 | any occurrence |
| Rate limit spike | Vercel logs: status 429 on `/api/*` | more than 100 in 5 minutes |
| Many 401s at the app | Supabase function logs for `landing-feed`: lines `landing-feed:` with a reason | more than 20 in 5 minutes. This means someone is probing, or the secret is out of step after a rotation |
| Feed failures | Vercel logs: `map/fleet:` or `map/feed:` lines | more than 5 in 5 minutes |
| Spend | AI provider console | monthly limit, alert at 80 percent |

The AI log line holds only a time, a hashed visitor, the model, token counts and the status. It never holds a question or an answer.

## 7. Rotating secrets

* **`LANDING_FEED_SECRET`:** make a new value. Set it in Vercel and deploy, then set it in Supabase secrets. Between the two steps the feeds fail with 503 and the page shows its last data. Do it at a quiet time and keep the gap short.
* **Signing key:** make a new pair (`make-keys.mjs`). Add the new public key to `MAP_PUBLIC_KEYS` next to the old one (the page accepts several), deploy, wait a week, then switch `MAP_SIGNING_KID` and `MAP_SIGNING_PRIVATE_KEY`. Remove the old public key a week after. Every 90 days.
* **AI key:** create a new key at the provider, set it in Vercel, deploy, then revoke the old key.
* **`MAP_ID_SALT`:** do not rotate unless the salt leaks. Changing it changes every public truck and job id for one refresh, which only matters for visitors who are following a truck.

## 8. Reading logs

* Vercel, project, Logs, filter by `/api/`. Lines start with `map/fleet:`, `map/feed:`, `ai/messages:` or `ratelimit:` for failures, and a JSON line for each AI call.
* Supabase, Edge Functions, `landing-feed`, Logs. Failures say which check failed (`signature does not match`, `timestamp outside the window`, and so on). The caller only ever sees a plain 401.

## 9. If a truck or farmer detail ever shows on the page

1. **Switch it off first** (section 4).
2. Run `node scripts/verify/privacy-scan.mjs <url>` to see what leaked and where.
3. The privacy rules live in the SQL functions (`public_map_fleet`, `public_map_supply`). Fix them there, add a test, deploy, and run the scan again.
4. Switch back on. Write down what happened.

## 10. `noindex` and open questions for William

The page is hidden from search engines (`X-Robots-Tag: noindex` in `vercel.json` for `/supply-map.html`, and a `noindex` meta tag in the page). **Keep it until William confirms in writing on SEN-167.** To publish: remove the meta tag and the `vercel.json` rule, and add the page to the sitemap if the site has one.

Ask William:
* The final address: `map.cryochain.co` or `/supply-map.html`. A new host needs `audienceHost` (it follows `location.host`) and a new CSP check.
* Whether the public page should show real truck positions at all (the default is rounded to about 11 km, and idle trucks show no position).
* The daily AI cap number, and which AI provider.
* The privacy table in `docs/supply-map-contract.md` (SEN-154), still unconfirmed.

## Run it on your computer

`scripts/dev-server.mjs` serves the built site and mounts the `api/` functions the way Vercel does. It is not deployed.

```
npm run build
node --env-file=.env scripts/dev-server.mjs      # then open http://localhost:3000/supply-map.html
```

* `supply-map.html` is read from the repo root. The server derives the public key from `MAP_SIGNING_PRIVATE_KEY`, so `MAP_PUBLIC_KEYS` is not needed locally. Without a signing key the page stays on sample data.
* Without `REDIS_URL` or Upstash variables the rate limiter uses memory, which is fine for local work only.
* To try the real Redis backend, run `docker run -d --rm -p 6390:6379 redis:7-alpine` and set `REDIS_URL=redis://127.0.0.1:6390`.
