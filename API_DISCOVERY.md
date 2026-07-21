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

| Candidate | Header profile | Status/body | Fields | Pagination | Decision |
|---|---|---:|---:|---|---|
| Public product page HTML | impit Chrome | 403 DataDome interstitial | 0 | N/A | Rejected as primary source |
| Browser-loaded product page | Playwright browser | 200 after challenge | Product metadata and embedded GraphQL query | Not a direct extraction source | Used only to discover API |
| `/api/reviews?productCode=3731COLOSSEUM` | Desktop HTTP | 403 captcha JSON | 0 | Unknown | Rejected |
| `/api/products/3731COLOSSEUM/reviews` | Desktop HTTP | 403 captcha JSON | 0 | Unknown | Rejected |
| Official partner `/reviews/product` | Official docs | Requires partner API credentials | Rich | `start/count` | Rejected for URL-only actor |
| Public GraphQL `reviewsDetailed` | impit Chrome + JSON POST | 200 JSON | 20+ | `limit/offset` | Selected |

## Notes

- URLScan search for broad `viator.com` returned many unrelated public scans and no useful scan for the target product URL.
- The browser page exposed `__PRELOADED_DATA__.configuration.graphQL.gatewayUrl` as `https://www.viator.com/graphql/`.
- The shipped client bundle exposed the full reviews loader with `reviewsPagination: { limit, offset }` and sort values `DATE`, `RATING`, `BEST_MATCH`, `HELPFUL_VOTES`, and `ML_SORTED`.
- A direct GraphQL POST with `sortBy: DATE` returned 25,116 total reviews for `3731COLOSSEUM` and supported page sizes up to at least 100 in local testing.
- The actor stays fully HTTP-based with `impit`; Playwright was used only for API discovery after direct product-page HTTP was blocked.
