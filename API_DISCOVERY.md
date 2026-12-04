## Selected API

- Endpoint: `https://www.viator.com/graphql/`
- Method: `POST` (JSON, `operationName` + `query` + `variables`)
- Auth: none (public), but the request must look like the site's own same-origin XHR
- Required headers:
    - `content-type: application/json`
    - `apollographql-client-name: com.viator.orion-browser-prod`
    - `apollo-require-preflight: true`
    - `origin: https://www.viator.com`
    - `referer: <the Viator product URL>`
- Pagination: `reviewsDetailed(... pagination: { limit, offset } ...)`, `limit` verified up to 50
- Product identifier: Viator product code parsed from a product URL such as `/d511-3731COLOSSEUM`
- Queries used:
    - `ViatorProductReviews` — `reviewsDetailed(productCode, provider: VIATOR, pagination, sortBy, includes, excludes, searchQuery)`
    - `ViatorProductSummary` — `product(productCode) { title, canonicalName, primaryDestination, reviewSummary }`
- Fields available: review id, reviewer name/id, title, body text, locale, published date, rating, helpful votes, party type, Tripadvisor source flag, machine-translation flag, photos (thumbnail + full size), owner response, total review count

## Root cause of the previous no-data run (2026-10-18)

The shipped actor sent `content-type`, `apollographql-client-name`, and `referer` but **not**
`origin` and **not** `apollo-require-preflight`. Viator's edge rejects that shape with a DataDome
`403` (`{"url":"https://geo.captcha-delivery.com/..."}`) on every impit profile, so the actor
saved `0` reviews and rotated profiles forever without recovering.

Adding `origin: https://www.viator.com` plus `apollo-require-preflight: true` (the same headers the
site's own browser XHR sends) lifts the block. This is a request-shape problem, not a rate limit,
not an empty payload, and not a proxy problem.

## Header variant matrix (firefox128, residential US proxy, same POST body)

| Header set | Result |
| --- | --- |
| `content-type` + `apollographql-client-name` + `referer` (previous actor) | `403` DataDome |
| `referer` only | `403` DataDome |
| `origin` only | `200` |
| `apollo-require-preflight` only | `200` |
| `apollographql-client-name` only | `200` |
| `origin` + `apollo-require-preflight` + `apollographql-client-name` + `referer` (selected) | `200` |

The selected set matches a real same-origin XHR and is the most coherent request, so it is used for
every call.

## impit profile matrix (selected headers, residential US proxy, same POST body)

| impit `browser` | Result |
| --- | --- |
| `firefox` | `200` |
| `firefox128` | `200` |
| `firefox158` | `200` (re-checked 2026-12-04) |
| `ios18` | `200` |
| `chrome`, `chrome100`–`chrome151` | `403` DataDome |
| `firefox133`, `firefox135`, `firefox144` | `403` DataDome |
| `okhttp`, `okhttp3`, `okhttp4`, `okhttp5` | `403` DataDome |

Rotable accepted profiles: **`firefox128`, `firefox`, `ios18`, `firefox158`**. The actor still ships
the full list and re-probes it on demand (auto-healing) in case the accept list changes.

## Proxy matrix (firefox128, selected headers)

| Proxy group | Result |
| --- | --- |
| `RESIDENTIAL` (country US) | `200` |
| `BUYPROXIES94952` (US datacenter) | `200` |
| `StaticUS3` | `403` |

DataDome also blocks a share of individual residential IPs on a first try even with the correct
fingerprint. This is expected: the actor rotates to a fresh proxy session (and the next accepted
profile) on a `403`, which is what makes the run reliable.

## Alternative sources evaluated and rejected

| Candidate | Why rejected |
| --- | --- |
| `mobile.viator.com` / `m.viator.com` | Serve the same web app as `www`; no separate unprotected host |
| `www.viator.com/orion/graphql`, `/api/graphql` | `404`; the gateway is only `/graphql/` |
| `api.viator.com/partner/*` | Official partner API; requires an issued `exp-api-key`, not usable by a URL-only actor |
| Chrome / okhttp impit profiles | `403` DataDome on this target |
| Tripadvisor `/data/graphql/ids` | Returns only a subset of the reviews Viator merges (≈7.3k vs ≈25.9k) |

Discovery was done with impit itself (no browser) against live Viator through Apify residential and
datacenter proxies; every row above is a real response, not a guess.

## Auto-healing design (current actor)

- **Correct request shape** — `origin` + `apollo-require-preflight` are always sent.
- **Session-first rotation** — a block first gets a fresh proxy session (new IP) on the same
  accepted impit profile, because DataDome blocks a share of individual residential IPs even with
  a correct fingerprint. After two failed sessions it advances `firefox128 → firefox → ios18`.
- **Working-profile memory** — the profile that last completed a request is written to the named
  `viator-review-session-state` key-value store and tried first on later targets and later runs.
  Rotation and retry details are debug-level, so normal run logs show only progress and final
  warnings.
- **On-demand profile discovery** — if every known profile is blocked, the actor probes the
  remaining impit profiles concurrently with an 8 s probe timeout, a 45 s discovery budget, and a
  4-way concurrency cap, then adopts and caches any accepted profile for the rest of the run.
- **Bounded recovery** — retries only for `403`/`408`/`425`/`429`/`5xx`, network/transport errors,
  non-JSON `200` responses, empty data envelopes, and GraphQL block messages. `Retry-After` is
  honored, backoff is jittered, and per-target failure/time budgets stop one target from stalling
  the run. A `429` uses the backoff path instead of rotating the fingerprint.
- **Partial data is kept** — a GraphQL response with usable `data` plus field-level warnings is
  accepted with a concise warning instead of discarding the page.
- **Listing recovery** — destination/attraction/category/search pages use the same session
  manager. A `200` page without the preloaded state blob is treated as a soft block, and an empty
  product list is only accepted after a second, distinct session confirms it.
- **Final recovery pass** — targets that yielded no reviews get one bounded retry with fresh
  sessions before the run is reported as failed.
- **Contiguous pagination** — the next `offset` advances by the number of reviews the API actually
  returned, so a short page or a `results_wanted`-limited first page never skips a window.
- **Tolerant parsing** — case-insensitive field lookup, per-item try/catch, tolerant
  `__PRELOADED_DATA__` parsing (trailing `;` and wrapper assignments), and warnings (never silent
  empty output) when a response shape or field is missing.
- **Dataset write retry** — each batch is pushed immediately and retried a bounded number of times
  so a transient dataset write does not lose an otherwise complete page.

## Viator URL types and how reviews are sourced (2026-10-18)

Viator exposes several page types. Each embeds a server-rendered `__PRELOADED_DATA__` JSON blob and
links to bookable tour products. Reviews always belong to a **tour product**; listing pages only
aggregate or link them.

| Input URL type | Example | Reviews source |
| --- | --- | --- |
| Tour / product | `/tours/Rome/.../d511-3731COLOSSEUM` | `reviewsDetailed(productCode)` directly |
| Attraction / point of interest | `/Venice-attractions/St-Marks-Basilica/d522-a758` | rendered `/tours/.../d<dest>-<code>` links and embedded `productCode` fields → each product's `reviewsDetailed`; page also shows an aggregate POI rating (`overview.totalReviews`, e.g. 40,229) and a small `reviewsShelf` of 11 product reviews |
| Destination / location | `/Venice/d522-ttd` | rendered product links and embedded `productCode` fields → each product's `reviewsDetailed`; page exposes only an aggregate `reviewSummary` (`count` 9,624) |
| Category | `/Paris-tours/Walking-Tours/d479-g16-c56` | same as destination |
| Search | `/searchResults/all?text=rome+food+tour` | rendered product links → each product's `reviewsDetailed` |

Notes:

- Product codes are uppercase alphanumeric tokens (`3731COLOSSEUM`, `6700P15`). The `d<id>-<suffix>`
  path shape is shared with non-products, so `ttd`, `a758`, `g16-c56`, `tagNNN`, and `cNN` are
  excluded from product-code detection. Without this rule the attraction URL
  `/Venice-attractions/St-Marks-Basilica/d522-a758` was misread as product code `A758`, which the
  endpoint rejected with `Product not found: A758` and the run saved `0` reviews while reporting
  success.
- The actor resolves listing URLs from `/tours/.../d<dest>-<code>` links and embedded `productCode`
  fields in the page HTML. The embedded `pageModel.productList.products[]` array is parsed when
  present, but Viator's server-rendered pages shipped it empty on 2026-12-04, so rendered links are
  the working source. `paginationURLTemplate` is still read from the embedded blob for up to
  `MAX_LISTING_PAGES`, and resolved products are capped per listing at `MAX_LISTING_PRODUCTS` (10).
- Verified locally through Apify residential proxy: attraction page resolved 24 products, destination
  page resolved 71 products across pages, search page resolved 24 products; all produced review
  data.
- A run that resolves no product, or extracts no reviews, now fails with a clear error instead of
  reporting success with an empty dataset.
- Anti-false-positive note: page HTML legitimately contains the string `datadome`, so HTML is only
  treated as a DataDome interstitial when the response status is `403`/`429` or the body is a
  small (`< 20 KB`) `captcha-delivery.com` interstitial page.

## Failure log (append-only)

| Date | Symptom | Cause | Fix | Check that catches it |
| --- | --- | --- | --- | --- |
| 2026-10-18 | Every request `403` DataDome, `0` reviews saved | Request lacked `origin` and `apollo-require-preflight` | Send the same headers as the site's own XHR | Header matrix above |
| 2026-11-09 | Run `fMzAI4Z02u3PsDWNx` failed after 2m 3s: two 30 s request timeouts, then `403` on every remaining session | DataDome blocked a streak of residential IPs; two 30 s hangs consumed the 120 s target budget, and the old fixed profile list ran out of sessions | GraphQL requests now use the 15 s retry timeout, `MAX_REQUEST_ATTEMPTS` is 14, and `firefox158` is an accepted preferred profile, so more fresh sessions fit before the budget ends | Local forced `chrome` run recovers through session rotation; live 2026-12-04 re-check |
| 2026-12-04 | Re-verified contract against live Viator from a direct datacenter connection | None | All five `sortBy` values returned data; product, attraction, destination, category, and search URLs all yielded reviews; `firefox158` was accepted and `chrome` returned 403 | `firefox128`, `firefox158`, `ios18` = `200`; `chrome` = `403` |
| 2026-12-04 | Cloud verification after the fixes (build `1.0.27`) | None | Empty input (`{}`) resolves the schema default product through the residential proxy; run `d3g599WqmXwq5AlC6` succeeded in about 2 s with 20 dataset items. A destination listing input resolved products and run `MgEhlZog4PZOfC1hT` saved 5 items | `apify call just_martin/viator-reviews-scraper` with the default and a destination URL |
| 2026-12-04 | Bootstrap hypothesis tested and rejected | Hypothesis: a blocked session could be warmed by loading the product page before the GraphQL call | `chrome` returns `403` on the page GET and on the POST before and after it; `firefox128` works cold and sets `datadome`, `XSRF-TOKEN`, and `ORION_SESSION` cookies. No bootstrap step added | Live two-step probe, same Impit client per profile |
| 2026-12-04 | Rate-limit hypothesis tested and rejected | Hypothesis: large `results_wanted` runs would hit `429` | 20 sequential 50-review pages (1,000 reviews in 11 s) all returned `200` with 1,000 unique IDs | `rate.tmp.mjs` probe, result `anomalies: []` |
| 2026-12-04 | Documented "primary" listing source was stale | `pageModel.productList.products[]` is empty on destination and attraction pages and absent on search pages | Source-of-truth corrected to rendered links and embedded `productCode`; the parser already used those through its fallback | Parsed live HTML: 71 / 26 / 24 resolved products; no code change needed |
| 2026-12-04 | Final cleanup, build `1.0.28` | `rating` and `search_query` were read in code but absent from the schema and rejected by `additionalProperties: false` | Removed the unreachable options; the review query now matches the documented sort-only contract | Cloud runs `EsGTy1WSfjU4pKIDR` (20 items) and `dQu8s7JhYnLlMMMwV` (5 items) both `SUCCEEDED` |



