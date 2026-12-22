# Supply map data contract (SEN-154, SM1)

Status: draft for William's confirmation of the privacy table (section 6).

This is the exact JSON the public supply map receives and what the public may see. Everything later (SM2 to SM14) builds against it. It is written from `supply-map.html` (`loadAppData`, `normLot`, `cleanFleet`, `verifyEnvelope`), the client's Fleet Plugin (`schema/fleet.schema.json`, `server/envelope.ts`, `server/fleet-feed.ts`), the client's two briefs, and the app's Supabase migrations. Section 9 lists where the issues or client files do not match reality.

Machine readable files, checked with Ajv (draft 2020-12):

* `docs/schema/supply.schema.json` (written here from what the page reads)
* `docs/schema/fleet.schema.json` (client file, unchanged)
* `docs/examples/supply-feed.example.json`, `docs/examples/fleet-feed.example.json`

## 1. Path of the data

Browser, then same-origin Vercel functions `/api/map/feed` and `/api/map/fleet`, then the Supabase Edge Function `landing-feed` (shared secret and timestamped signature, no CORS), then SQL functions. The landing function signs the envelope and the page verifies it. The page holds only public keys.

## 2. Envelope (both feeds)

```json
{ "v": 1, "alg": "ES256", "kid": "k2026-12", "payload": "<base64url JSON>", "sig": "<base64url, raw r and s>" }
```

Payload JSON: `{ "aud": "<landing host>", "iat": <seconds>, "exp": <seconds>, "scope": { "role": "public", "org_name": "CryoChain" }, "data": { ... } }`

* Signature: ECDSA P-256 with SHA-256 over `cryochain-data.v1.` (supply) or `cryochain-fleet.v1.` (fleet) followed by the payload text.
* `aud` is the host the page runs on, set in `CRYOCHAIN_CONFIG.audienceHost`. The client default `map.cryochain.co` does not apply to us.
* Life (`exp - iat`): fleet 120 seconds, supply 300 seconds. The page refuses more than 900. The page refuses an envelope older than data it already shows.
* Refresh: fleet every 20 seconds (page minimum 10), supply every 300 seconds (page minimum 30). Life must stay above the refresh time.
* `kid` names a key listed in `CRYOCHAIN_CONFIG.keys`. Rotation is a SM7 and SM14 topic.
* `scope.org_name` is shown on the page as the fleet source. It must be the fixed text `CryoChain`, never a customer name.
* Do not change the escaping or envelope checks in `fleet-layer.js` without a security review.

## 3. Supply feed (`data` of the signed envelope)

Top level: `lots`, `regions`, `hubs`, `sample`, `source`, `updated_at`. The page also reads `need` and `briefs`; we do not send them (see section 8).

**A public "lot" is not an app lot.** The page treats each row as a lot. The public row is an aggregate: one row per country, region, product and unit (SEN-179; the app has no grade on listings). The app's real lots (`public.lots`) never leave the database.

| Field | Type | Where it comes from | Fill |
|---|---|---|---|
| `product` | string | App product mapped to the map catalog (SM2) | yes |
| `country` | two letter code | Mapped from region (SM2) | yes |
| `region` | string | Mapped from farmer locality (SM2) | yes |
| `grade` | `A` or `B` | Optional. The app sends none since SEN-179. Grade C is never sent | no |
| `category` | text, max 40 | The app's own category name. A name the page does not know is added as a new category (SEN-179) | no |
| `tons` | number | Sum of kg divided by 1000 | yes |
| `farmers` | integer, 3 or more | Count of distinct farmers behind the row | yes |
| `harvest` | `[first, last]` months | None in the app today | `null` until SM2 decides |
| `price_usd_kg` | number | `crop_prices` is in GHS; needs an agreed rate | `null` until decided |
| `pesticides`, `certifications` | array or `null` | None in the app | `null`. An empty list would mean "none used", which the app cannot say |
| `organic`, `lab_tested`, `farm_gps` | boolean | None in the app | `null` |
| `cold_pickup_ready` | boolean | Derived in SM2 if possible | `null` otherwise |
| `loss_rate` | number | None | `null` |

`regions`: `country`, `name`, `lat`, `lon` (region centre, not any farm), optional `farmers` (3 or more) and `cold_hubs`. `hubs`: from `collection_points` only if ops agree they are public, otherwise sample rows marked Sample. `source` is `CryoChain app`. `updated_at` is ISO time.

`sample` is a new field: the list of sections that still hold sample rows (`hubs`, `need`, `briefs`, and `lots` or `regions` where the app has nothing). The page must mark those Sample on screen (rule 8). The page drops unknown fields today, so SM10 must add this field to the page.

Size: aggregate rows only, far under 2 MB compressed.

## 4. Fleet feed (`data` of the signed envelope)

Exactly the client schema, `docs/schema/fleet.schema.json`. Top level `trucks` (max 500) and `jobs` (max 2000).

### Trucks

| Field | Fill | Source and rule |
|---|---|---|
| `id` | yes | Opaque id: first 10 characters of an HMAC of the truck uuid, with a server key. Not the uuid, not the plate |
| `label` | yes | `Truck` plus the last 4 characters of `id`. Never `trucks.name` or `plate` |
| `type` | omit | The app has no truck type |
| `status` | yes | Derived: `en_route` if the driver has a running trip, `loading` or `unloading` if at a stop, otherwise `idle`. The app has no stored truck status |
| `lat`, `lon` | rounded | `driver_locations`, rounded to 1 decimal degree (about 11 km). `null` when the truck has no active job |
| `speed_kph` | `null` | No telemetry |
| `temp_c` | yes or `null` | Section 5 |
| `set_point_c` | `null` | No telemetry |
| `temp_ok` | yes | Section 5 |
| `battery_pct` | `null` | No telemetry |
| `capacity_tons` | yes | `trucks.capacity_kg` divided by 1000 |
| `load_tons` | yes | Sum of the active job tons on the truck |
| `updated_at` | yes | Time of the last temperature or location record used |

### Jobs

| Field | Fill | Source and rule |
|---|---|---|
| `id` | yes | Opaque, HMAC based, never the order id or order code |
| `truck_id` | yes | The opaque truck id |
| `status` | yes | `scheduled`, `picked_up`, `in_transit`, `delivered`. `exception` only if the app records one |
| `product`, `category` | yes | Mapped to the catalog (SM2) |
| `lot_id` | omit | Never public (section 6) |
| `tons` | yes | Order kg divided by 1000 |
| `kind` | yes | `domestic` until the app has an export flag |
| `progress`, `eta` | `null` | The app computes ETA per stop but straight line progress is the page fallback |
| `temp_range_c` | yes or omit | From `ops_config`, section 5 |
| `pickup` | rounded | Region centre. `name` is the region name and `region` is left out, so the card does not repeat it. No stop label |
| `delivery` | rounded | Destination city or region centre, not the buyer's address (see section 9) |

Delivered jobs leave the feed 24 hours after delivery. Telemetry fields (speed, battery, set point) stay `null`.

## 5. Temperature

* `temp_c` is the latest `delivery_handovers.temperature_c` recorded on any stop (pickup or drop-off) of the job. It is the **last recorded reading, not a live value**. The truck `updated_at` is the time that reading was recorded, and the page shows it next to the value (the schema has no field for pickup or drop-off, so the card does not say which). The page text and the PDF must say "Last reading".
* The allowed range is the single row in `ops_config`: `min_temp_c` and `max_temp_c`. `temp_range_c` is `[min, max]`.
* `temp_ok` is true when `min <= temp_c <= max`.
* No reading yet: `temp_c` is `null`. The client schema requires a boolean `temp_ok`, and the page treats anything but `false` as OK. So we send `true` and the page must show "No reading" when `temp_c` is `null` (SM11 change).
* If either bound in `ops_config` is `null`, send `temp_ok: true` and omit `temp_range_c`.
* Fleet level `temp_c` for a truck is the reading of its latest active job.

## 6. Privacy table

Decision for every field the public page can show. "Never" fields are not in the SQL output at all, so nothing downstream can leak them.

| Field | Decision | Rule |
|---|---|---|
| Farmer name, phone, id, wallet, address | never | Only counts |
| Farm location | never | Region centre only |
| Farmers count | public | No minimum (section 7) |
| Driver name, phone, id | never | Not in any SQL output |
| Truck plate, `trucks.name`, truck uuid | never | Opaque id and generated label |
| Buyer name, id, address, wallet | never | Not in any SQL output |
| Order id and code, lot id and code, allocation id, stop id | never | Opaque job id only |
| Pickup stop address and label | never | Replaced by region name |
| Delivery stop address and label | never | Replaced by city or region |
| Truck position | rounded | 1 decimal degree; `null` when no active job |
| Pickup point | rounded | Region centre |
| Delivery point | rounded | City or region centre |
| Tons | public | Summed per region, product, unit |
| Grade | public, optional | Only A or B when sent. Grade C never sent. Without a grade the page hides the grade filter, metric, list and export columns |
| Region, country, product | public | Catalog names |
| Harvest window | public | When the app has it |
| Price | public, rounded | Region average, 2 decimals, only above the floor |
| Job state | public | Enum only |
| Temperature reading and status | public | Last reading, section 5 |
| Truck load and capacity | public | Tons |
| Delivered job | public for 24 hours | Then dropped |
| Speed, battery, set point | never | Always `null` |
| `scope.org_name` | fixed | `CryoChain` |
| Supplier, buyer or customer organization | never | |

## 7. Small number rule

* There is no minimum number of farmers (decision in SEN-179, replaces the floor of 3). A row or region with one farmer is sent. Ids and coordinates stay hidden, but a lone farmer can be guessed. No replacement threshold is added.
* Trucks: a region with one active truck is not a privacy problem by itself since positions are rounded to 11 km, but idle trucks never show a position, so depots stay hidden.

## 8. Not sent, and why

* `need` (national food balance sheets) and `briefs`: not app data. They stay as the page's sample and researched content, marked Sample or sourced as the page already does.
* Telemetry: no telemetry fields.
* Pesticide, organic, lab and certification data: the app does not hold it.

## 9. Where the issues and client files do not match the app

Please check these before SM2 to SM5 start.

1. **Client design is signed in and per role; ours is public.** The client brief has `api.cryochain.co`, OpenID Connect, roles, Redis, PostGIS, and a CSP with `connect-src https://api.cryochain.co`. Ours is anonymous, same origin, Vercel and Supabase. We use only the signing format and the page checks. The CSP in SM9 needs `connect-src 'self'`, not the client value.
2. **Envelope life.** The client uses 10 minutes for supply. The issue says 5. Both pass the page check (limit 900). This doc uses 5.
3. **Rate limit.** The client limits per signed in user. We have none, so SM6 keys on IP plus cookie. IP alone is weak behind shared mobile networks, and a cookie can be cleared. This is a product decision to confirm.
4. **The app has no regions.** Only free text `farmers.locality` and `collection_points.locality`. There is no region table, no country, no lat and lon per region. SM2 has to create the mapping. Without it SM3 cannot group.
5. **The app has no harvest window, no lab, organic, pesticide or certification data, and no price per lot.** `crop_prices` is per product and grade in GHS. The page wants USD per kg, so we need an exchange rate source (SM2 decision).
6. **Grade lives on allocations and handovers, not on lots.** `public.lots` has product and kg only. Allocations and handovers allow grade C, which must be excluded.
7. **`produce_listings`** has no region, grade or price. Region comes from the farmer.
8. **Trucks.** `public.trucks` has plate, name, capacity and driver only. There is no truck type, status or temperature set point. Position is per driver in `driver_locations` (latest only, one row each).
9. **`buyer_order_tracking` must not be reused.** It returns the driver name, phone and plate, and only works for the signed in buyer. SM4 needs its own function.
10. **Temperature has two sources.** The issue names `delivery_handovers.temperature_c`. The older route manifest also writes `route_stops.temperature_c` at farm pickup. This contract uses handovers only, as the issue says. Confirm that is the source of record, since pickups through the old flow would show no reading.
11. **The temperature range is one global range**, not per product. `ops_config` also allows `null` bounds.
12. **Delivery destination is the buyer's place.** The issue only says pickup points are rounded. This contract rounds delivery points too.
13. **Lot ids vs the page.** The page links a booked job to a lot by `lot_id` (the "booked" marker). With lot ids never public, that marker cannot work. We drop it or show it per row (SM11).
14. **Repo names.** The issue says `cryochain-landing/Home` and `cryochain-prototype`. The real repos are `tech-cryo/cryochain-website` (this repo) and `gokulgr-dev/cryochain` (the app).
15. **Client Drive folder.** `fleet-feed.ts` and `envelope.ts` are stored with a video file type, so the Drive reader returned them empty. They had to be downloaded to read. `make-keys.mjs`, the React Native files and the test were not reviewed in this issue.
16. **`/supply-map.html` is `noindex`** in `vercel.json` today. SM14 decides whether that stays.

## 10. Open product decisions

* 11 km truck rounding and no idle position (this doc).
* No farmer floor (SEN-179).
* Marking fallback rows Sample (rule 8).
* IP plus cookie rate limit (item 3).
* USD price source and rate (item 5).
* Whether collection points are public as hubs.

## 11. Acceptance check list

* [ ] Contract merged in this repo
* [ ] Both example files validate (`node` with Ajv, see PR description)
* [ ] Privacy table has a decision for every field (section 6)
* [ ] William's confirmation is a comment on SEN-154
