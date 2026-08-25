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
