# SEN-166 results: tests and security verification

Run on 2026-12-17 on a local stack: the website handlers, the real `landing-feed` function (Supabase edge runtime), the real SQL functions and demo rows in a local database. The AI provider was mocked for the lock-down run, and one real call to Groq was made separately. **Nothing here ran on Vercel or on a hosted Supabase project.** Those checks are listed at the end and must be repeated on staging.

Scripts (re-run them any time): `scripts/verify/privacy-scan.mjs`, `latency.mjs`, `lockdown.sh`, `secret-scan.sh`, `npm test`. App side: `supabase/functions/landing-feed/lockdown.sh`.

## A. Client acceptance checks

| # | Check | Result |
|---|---|---|
| 1 | Search Ghana and a real product, quick start, filters and map agree | Partly. Checked with Ghana yam and Ghana tomato on real rows (SEN-163, SEN-165 runs). The exact "scotch bonnet" search was not re-run on real data. |
| 2 | Tampered, expired and wrong host envelopes refused, unsigned refused once keys are set | Pass. Unit tests (`api/map/map.test.js`) and the real page refused a tampered and a wrong purpose envelope (SEN-162 run). |
| 3 | Trucks, routes and circles follow toggles, search and country filters | Not re-run after the real data change. The code for this is the client's and was not changed. |
| 4 | Excel and PDF open, dark mode, 390 px | Excel and PDF, dark mode and 390 px passed in the SEN-158 run. Not repeated after the later page edits. |
| 5 | Client's `envelope.test.mjs`, and speed | The client test file was not readable in Drive. Our own test runs the page's verification steps instead (pass). Speed: see below. |

Speed, 200 calls each, local, permissive limiter, answers mostly from the 15 s and 120 s memory cache: fleet p50 0.7 ms, p95 2.0 ms; supply p50 0.6 ms, p95 1.3 ms. Uncached first call (through the function and the database): fleet 64 ms, supply 35 ms. Target was under 300 ms at p95. **Repeat on a deployed preview**, where network time counts.

## B. Lock-down proof

App function (`landing-feed/lockdown.sh`, local stack): signed call 200 for both routes; no headers, wrong signature, 61 s old timestamp, timestamp 2 minutes ahead, a signature made for another route, and a valid Supabase anon key without the signature all give **401**. A valid signature with a query string or unknown route gives 404. The anon role calling `public_map_fleet` and `public_map_supply` over REST gives **401**. pgTAP also proves `anon` and `authenticated` get permission denied.

Open point: the local gateway answered a browser preflight with 200 and CORS headers itself, so "no CORS headers" cannot be shown locally. It does not open the endpoint, because a call needs the signature headers, but **check the hosted gateway**.

Website endpoints (`scripts/verify/lockdown.sh`, local server): foreign Origin and no Origin on the AI endpoint refused (403), GET refused (405), a model that is not allowed (400), a 200 KB body (413), foreign Origin on both feeds (403), POST on the feeds (405), no CORS headers on the fleet feed. All pass. The rate limits are proven in unit tests (the 11th AI call, the 13th fleet call give 429). `lockdown.sh --spend` repeats the 11 call proof against a deployment; it sends 11 real questions to the provider.

## C. AI bridge

Unit tests (all pass): the 11th call in a minute gives 429; `max_tokens` 99999 is sent as 2000; a model not on the allowlist gives 400; `tools` and other extra fields are not forwarded; an oversized body gives 413; the key is only in the provider header, never in the body, the logs or any response. One real call through the bridge to Groq with `max_tokens: 99999` and a `tools` field returned an answer, with the request capped and the tools dropped.

Key search (`scripts/verify/secret-scan.sh`): working tree, `dist/` and the git history of every local branch hold no provider key, no signing key and no secret value. The only matches ignored are the fake test values.

## D. Privacy

`privacy-scan.mjs` on both feeds with the demo data (10 supply rows, 6 trucks, 5 jobs): **clean**. It checks for ids, emails, phone numbers, number plates, coordinates with more than one decimal, field names that should never be public, rows or regions with fewer than 3 farmers, grades other than A and B, and the envelope scope. The SQL tests check the same rules inside the database (`public_map_fleet.test.sql`, `public_map_supply.test.sql`), and the function also blocks any output that looks like an id, email or phone number.

Temperature spot check, 4 jobs with readings: page data 5.5, 6.1, 4.8, 11.4 against the handover rows 5.5, 6.1, 4.8, 11.4. The 11.4 reading is outside the 2 to 8 range and shows `temp_ok: false` and the job as needing attention.

## E. Dependencies and headers

`npm audit` on the website repo: 1 moderate (semver, regular expression slowness, a build time dependency). No high findings. Not fixed here.

Headers: tested locally against the rules in `vercel.json` (SEN-158). `curl -I` on a deployed page must be repeated.

## Still to do on staging

* `curl -I` on the deployed page and the API: HSTS, nosniff, referrer policy, CSP.
* Hosted gateway CORS behavior for `landing-feed`.
* Latency with real network time.
* Whether Vercel bundles `docs/schema/*.json` with the feed functions.
* Real Upstash Redis for the limiter and the daily cap.
* `lockdown.sh --spend` against the deployment.
* Check 1, 3 and 4 again on the deployed page with real data.
