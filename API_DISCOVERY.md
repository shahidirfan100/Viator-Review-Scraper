## Selected API

- Endpoint: `https://www.viator.com/graphql/`
- Method: `POST`
- Auth: None
- Required headers: `content-type: application/json`, `referer`, `apollographql-client-name: com.viator.orion-browser-prod`
- Pagination: `pagination: { limit, offset }`
- Product identifier: Viator product code parsed from URLs such as `/d511-3731COLOSSEUM`
- Selected query: `reviewsDetailed(productCode, provider: VIATOR, pagination, sortBy, includes, excludes, searchQuery)`
- Fields available: review id, reviewer, reviewer id, title, body text, locale, published date, rating, helpful votes, party type, Tripadvisor source flag, machine-translation flag, photos, owner response, total review count, search metadata
- Field count: 20+ review fields, compared with 0 Viator fields in the previous Remote.co actor

## Candidate Matrix

| Candidate                                             | Header profile                                                                            |                                          Status/body |                                      Fields | Pagination                     | Decision                                           |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------: | ------------------------------------------: | ------------------------------ | -------------------------------------------------- |
| Public product page HTML                              | impit Chrome                                                                              |                            403 DataDome interstitial |                                           0 | N/A                            | Rejected as primary source                         |
| Browser-loaded product page                           | Playwright browser                                                                        |                                  200 after challenge | Product metadata and embedded GraphQL query | Not a direct extraction source | Used only to discover API                          |
| `/api/reviews?productCode=3731COLOSSEUM`              | Desktop HTTP                                                                              |                                     403 captcha JSON |                                           0 | Unknown                        | Rejected                                           |
| `/api/products/3731COLOSSEUM/reviews`                 | Desktop HTTP                                                                              |                                     403 captcha JSON |                                           0 | Unknown                        | Rejected                                           |
| Official partner `/reviews/product`                   | Official docs                                                                             |                     Requires partner API credentials |                                        Rich | `start/count`                  | Rejected for URL-only actor                        |
| Public GraphQL `reviewsDetailed` without page session | Desktop-shaped JSON POST                                                                  | Previously 200; now intermittently 403 DataDome JSON |                            20+ when allowed | `limit/offset`                 | Selected fast path; never treated as the only flow |
| HTTP product-page bootstrap then `/graphql/`          | Impersonated desktop HTTP, rotating proxy session                                         |        403 interstitial on all 3 production attempts |                                           0 | N/A                            | Rejected; this caused the reported no-data run     |
| Desktop product page then `/graphql/`                 | Real Chrome navigation, cookies and captured same-session XHR headers; one proxy identity |           200 JSON in the known working browser flow |                                         20+ | `limit/offset`                 | Selected bounded recovery path                     |

## Notes

- URLScan search for broad `viator.com` returned many unrelated public scans and no useful scan for the target product URL.
- The browser page exposed `__PRELOADED_DATA__.configuration.graphQL.gatewayUrl` as `https://www.viator.com/graphql/`.
- The shipped client bundle exposed the full reviews loader with `reviewsPagination: { limit, offset }` and sort values `DATE`, `RATING`, `BEST_MATCH`, `HELPFUL_VOTES`, and `ML_SORTED`.
- A direct GraphQL POST with `sortBy: DATE` returned 25,116 total reviews for `3731COLOSSEUM` and supported page sizes up to at least 100 in local testing.
- Endpoint score: JSON response +30, more than 15 useful fields +25, no partner credentials +20, pagination +15, and complete review-data match +10 = **100/100**.

## Current Browser-Flow Comparison (2026-08-22)

- A known successful desktop Chrome capture loads the Viator product page before its same-origin `POST https://www.viator.com/graphql/` XHR. A later HTTP-only imitation of that navigation returned 403 on all three production proxy sessions, so HTTP page bootstrap is not a valid prerequisite.
- The working XHR uses `accept: */*`, `accept-language: en`, `content-type: application/json`, the product-page `referer`, and `apollographql-client-name: com.viator.orion-browser-prod`. The actor explicitly uses XHR/fetch metadata (`sec-fetch-dest: empty`, `sec-fetch-mode: cors`, `sec-fetch-site: same-origin`) instead of navigation metadata inherited from an impersonated browser profile.
- It also carries stable per-session headers: `viator-visit-id`, `viator-currency: USD`, `viator-device: DESKTOP`, `viator-is-bot: false`, `viator-persistent-cookie-id`, `viator-pos: WEB`, `viator-platform: WEB`, `viator-visitor-ref`, and `x-datadome-clientid` when a DataDome cookie exists.
- The persistent header value matches the page's `x-viator-tapersistentcookie` cookie. The DataDome client header matches the active browser session rather than a reusable hardcoded value.
- The working capture did not send an `Origin` header. Chromium supplied a coherent desktop User-Agent and client hints; recovery reuses those captured values with the associated cookies instead of inventing them. No mobile/app endpoint or header profile was observed.
- The endpoint and body pagination remain valid: `/graphql/`, `reviewsDetailed`, and `pagination: { limit, offset }`. The request payload now includes the named `operationName`, as Apollo browser requests do.
- The actor's `Impit` instance had no cookie jar; `impit` is stateless unless one is explicitly provided. This discarded all response cookies and made the GraphQL call unrelated to any page session.
- Local direct tests returned DataDome 403 responses for the page and GraphQL endpoint with both the old minimal headers and expanded browser-fetch headers. This identifies blocking/session reputation, not rate limiting, empty GraphQL data, concurrency, or normal request pacing, as the observed failure.
- HTTP 200 responses that lack a GraphQL `data` object are treated as temporary empty responses and retried within the same fixed request budget.
- Pagination does not treat a short page as final when `totalReviewCount` reports more records. It continues within the configured page budget and makes a bounded follow-up request when deduplication leaves the requested target unmet; an empty page ends the run.
- The corrected order starts with a bounded real desktop Chrome session, because the known working flow loads the product page before its GraphQL XHR. That session loads the product page with no synthetic User-Agent or client-hint overrides, and its cookies plus captured API headers are transferred to the fast HTTP client on the exact same proxy session. If browser startup fails, the actor falls back to direct GraphQL without attempting a second browser bootstrap in the same target.
- Requests remain sequential. Normal pacing is unchanged. Bounded backoff is used only after 408/425/429/5xx or an empty data envelope, and blocked browser bootstrap sessions rotate at most two times within the QA runtime budget.
- No mobile browser or app endpoint was selected. Discovery found no verified mobile/app flow with equivalent fields and pagination, so sending guessed mobile headers would make the request less coherent.

## Runtime Reliability Fixes (2026-09-30)

- Root cause of the reported `saved=0` run: the desktop browser bootstrap failed with
  `page.goto: net::ERR_TIMED_OUT`, and that error was classified as non-retryable, so the actor never
  rotated the residential proxy session and never attempted a second bootstrap. It then fell back to
  direct HTTP, which Viator DataDome answers with `403` for both the product summary and the reviews query.
- `net::ERR_TIMED_OUT` and the other Chromium `net::ERR_*` connection failures are now treated as transient
  network errors, so `establishBrowserSession` rotates to a fresh proxy session within the documented
  two-attempt budget instead of aborting after one attempt.
- The live-browser escalation is no longer permanently disabled by an earlier bootstrap failure. It is now
  tracked per target (`browserEscalations`, capped at `MAX_BROWSER_SESSION_ATTEMPTS`) so a confirmed `403`
  can still recover through a real desktop Chrome session, as the selected bounded recovery path requires.
- The persistent-context launch was corrected to the documented high-security configuration
  (`channel: 'chrome'`, `headless: false`, `viewport: null`) instead of an emulated fixed viewport, which
  is an avoidable automation signal.
- Viator's `reviewsDetailed` remains the source. It returns a merged Viator + Tripadvisor corpus
  (`isProvidedByTripadvisor` per review, `reviewSummary(provider: ALL)`); the actor keeps querying Viator
  directly rather than switching to a third-party endpoint, which would only return a subset of reviews.

## Selected Source Update (2026-09-30): direct impit request

The browser-first flow above is **superseded**. A live browser (Patchright + real Chrome, `headless: false`,
residential proxy) reached the Viator product page but received a DataDome interstitial and `403` on the
GraphQL XHR, so the browser path cannot be recovered by retrying. Direct HTTP testing of the same GraphQL
endpoint found the TLS/header profile that DataDome accepts.

Selected API (unchanged endpoint, new client):

- Endpoint: `https://www.viator.com/graphql/` (POST, `operationName: ViatorProductReviews` / `ViatorProductSummary`)
- Client: `impit` with `browser: 'firefox128'`, rotating to `browser: 'ios18'` on a block
- Required headers: `content-type: application/json`, `apollographql-client-name: com.viator.orion-browser-prod`, `referer`
- Pagination: `pagination: { limit, offset }`, verified with `limit=50` across 10 pages (500 reviews)
- No browser, no cookie jar, and no `viator-*` / `sec-*` header overrides are required
- Proxy: unchanged (Apify residential default); one proxy URL per session, fresh session on rotation

impit profile matrix (same URL, same POST body, 3 attempts each):

| impit `browser` | GraphQL status | Result |
| --- | ---: | --- |
| `firefox128` | 200 | `totalReviewCount=25686`, 50 reviews/page, 3/3 |
| `firefox` | 200 | same, 3/3 |
| `ios18` | 200 | same, 3/3 |
| `firefox133` / `firefox135` / `firefox144` | 403 | DataDome JSON interstitial, 3/3 |
| `chrome` / `chrome131` / `chrome142` | 403 | DataDome interstitial (product page and GraphQL) |
| `okhttp` / `okhttp5` | 403 | DataDome captcha JSON |

Notes:

- DataDome gates on the TLS/header fingerprint, not on a required browser session: the accepted profiles
  returned the same `reviewsDetailed` payload that the blocked Chrome flow could not obtain.
- The product summary query returns `productCode`, title, `primaryDestination`, and `reviewSummary(provider: ALL)`
  (count `25684`), confirming the endpoint and pagination are intact.
- The actor no longer ships Patchright or a browser base image; `apify/actor-node:22` plus `impit` is sufficient.
- Rejected alternative: the Tripadvisor `/data/graphql/ids` endpoint is reachable, but its listing for
  `3731COLOSSEUM` (`d11449756`) returns only `7253` reviews versus Viator's `25686`, so it is a subset and
  is not used.
