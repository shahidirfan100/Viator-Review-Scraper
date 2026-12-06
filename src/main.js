import { randomUUID } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Actor, log } from 'apify';
import { Impit } from 'impit';

const GRAPHQL_ENDPOINT = 'https://www.viator.com/graphql/';
const GRAPHQL_ORIGIN = 'https://www.viator.com';
const VIATOR_HOME_URL = 'https://www.viator.com/';
// Mirror of the input schema `startUrl` default so an empty run still has one deliberate
// fallback. Keep this value identical to `.actor/input_schema.json`.
const DEFAULT_START_URL =
    'https://www.viator.com/tours/Rome/Colosseum-and-Ancient-Rome-Tour-with-Roman-Forum-and-Palatine-Hill/d511-3731COLOSSEUM';
// Key of the server-rendered JSON blob embedded in every Viator page.
const PRELOADED_DATA_KEY = '__PRELOADED_DATA__';
// Named store so the last profile that actually worked is reused first on later runs.
const SESSION_STATE_STORE = 'viator-review-session-state';
const WORKING_PROFILE_KEY = 'workingProfile';
const PAGE_SIZE = 50;
const REQUEST_TIMEOUT_MILLIS = 30_000;
// GraphQL requests use a shorter timeout so a hung proxy IP is abandoned quickly and another
// session gets a chance inside the per-target recovery budget. Listing HTML keeps the longer
// timeout because a real page is hundreds of kilobytes.
const RETRY_TIMEOUT_MILLIS = 15_000;
const PROBE_TIMEOUT_MILLIS = 8_000;
// DataDome blocks a large share of random residential IPs, so a single request often needs several
// fresh sessions before one is accepted. The cap is high enough to reach profile discovery, while
// the per-target failure and time budgets below still stop a hopeless target.
const MAX_REQUEST_ATTEMPTS = 14;
const MAX_PROFILE_DISCOVERY_ROUNDS = 2;
// Per-target recovery budgets keep a persistently blocked or timing-out target from consuming
// the whole Actor run. Only failed attempts count, so a large but healthy pagination run is never
// truncated by the budget.
const MAX_TARGET_FAILURES = 16;
const TARGET_RECOVERY_BUDGET_MILLIS = 120_000;
const RECOVERY_TIME_BUDGET_MILLIS = 150_000;
const MAX_RECOVERY_PASSES = 2;
// A DataDome block is most often IP-specific. Rotate to a fresh proxy session (new IP) while
// keeping the accepted TLS/header profile before advancing to another profile.
const MAX_SESSION_ROTATIONS_PER_PROFILE = 2;
const DISCOVERY_CONCURRENCY = 4;
const DISCOVERY_TIME_BUDGET_MILLIS = 45_000;
const MAX_LISTING_ATTEMPTS = 6;
const LISTING_TIME_BUDGET_MILLIS = 60_000;
const PUSH_DATA_ATTEMPTS = 3;
// Upper bound on products resolved from one destination/attraction/category listing page.
const MAX_LISTING_PRODUCTS = 10;
const MAX_LISTING_PAGES = 3;
const SORT_VALUES = new Set(['DATE', 'RATING', 'BEST_MATCH', 'HELPFUL_VOTES', 'ML_SORTED']);
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);
const BLOCKED_BODY_PATTERN = new RegExp(
    [
        'captcha-delivery',
        'datadome',
        'access denied',
        'pardon our interruption',
        'verify (?:that )?you are (?:a )?human',
        'just a moment',
        'cf-chl',
        'attention required',
        'request blocked',
        'enable javascript and cookies',
        'ddos protection',
        'challenge-platform',
        'unusual traffic',
    ].join('|'),
    'i',
);

// Viator's DataDome edge gates the GraphQL endpoint on the TLS/header fingerprint plus the
// request shape. Direct testing (2026-10-18, Apify residential and datacenter proxies) found
// these impit profiles reach the endpoint while every Chrome and okhttp profile is answered
// with a DataDome 403. firefox158 was added after a 2026-12-04 re-check. The actor rotates
// through the accepted profiles and, if they are all blocked, re-probes every shipped impit
// profile so it heals automatically when impit adds profiles or DataDome changes its accept list.
const PREFERRED_BROWSER_PROFILES = ['firefox128', 'firefox', 'ios18', 'firefox158'];

// Full set of impit `browser` profiles. Used only for on-demand auto-discovery.
const ALL_BROWSER_PROFILES = [
    'chrome',
    'chrome100',
    'chrome101',
    'chrome104',
    'chrome107',
    'chrome110',
    'chrome116',
    'chrome124',
    'chrome125',
    'chrome131',
    'chrome136',
    'chrome142',
    'chrome151',
    'firefox',
    'firefox128',
    'firefox133',
    'firefox135',
    'firefox144',
    'firefox158',
    'okhttp',
    'okhttp3',
    'okhttp4',
    'okhttp5',
    'ios18',
];

const REVIEW_FIELDS = `
    totalReviewCount
    hasFeaturedReviews
    searchMeta {
        maxRelevanceScore
    }
    reviews {
        id
        published
        rating
        helpfulVotes
        isHelpful
        isProvidedByTripadvisor
        machineTranslated
        machineTranslationProvider
        partyType
        reviewer {
            username
            userIdentifierValue
        }
        title {
            text
        }
        reviewBody {
            text
            locale
        }
        ownerResponse {
            id
            published
            rating
            reviewer {
                username
                userIdentifierValue
            }
            title {
                text
            }
            reviewBody {
                text
                locale
            }
        }
        photos {
            count
            photos {
                mobile: size(sizeType: THUMBNAIL) {
                    url
                    width
                    height
                    sizeType
                }
                desktop: size(sizeType: FULL_SIZE) {
                    url
                    width
                    height
                    sizeType
                }
            }
        }
    }
`;

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getCaseInsensitiveField(value, fieldName) {
    if (!isRecord(value)) return undefined;
    if (Object.hasOwn(value, fieldName)) return value[fieldName];

    const normalizedName = fieldName.toLowerCase();
    const matchingKey = Object.keys(value).find((key) => key.toLowerCase() === normalizedName);
    return matchingKey ? value[matchingKey] : undefined;
}

function getInputValue(input, ...fieldNames) {
    for (const fieldName of fieldNames) {
        const value = getCaseInsensitiveField(input, fieldName);
        if (value !== undefined) return value;
    }
    return undefined;
}

function getHeaderValue(headers, fieldName) {
    if (!headers) return undefined;
    if (typeof headers.get === 'function') return headers.get(fieldName);
    return getCaseInsensitiveField(headers, fieldName);
}

// Decide whether a response is a DataDome/edge challenge rather than a real answer. A JSON API
// returning HTML, a 403/429, or a known challenge marker all mean the same thing: change the
// session instead of trusting the body.
function classifyBlockedResponse(status, contentType, body, message) {
    if (status === 403 || status === 429) return true;
    if (/html/i.test(contentType || '')) return true;
    const sample = String(body || '').slice(0, 4_000);
    if (BLOCKED_BODY_PATTERN.test(sample)) return true;
    return Boolean(message && BLOCKED_BODY_PATTERN.test(message));
}

function normalizeNumber(value, fallback, min, max = Number.MAX_SAFE_INTEGER) {
    if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return fallback;
    if (!['number', 'string'].includes(typeof value)) return fallback;
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(number)));
}

function normalizeSortBy(value) {
    const sortBy = String(value || 'DATE')
        .trim()
        .toUpperCase();
    return SORT_VALUES.has(sortBy) ? sortBy : 'DATE';
}

function normalizeStartUrls(input) {
    const urls = [];
    const add = (value) => {
        if (typeof value === 'string') {
            const url = value.trim();
            if (url) urls.push(url);
        } else if (isRecord(value) && typeof getCaseInsensitiveField(value, 'url') === 'string') {
            add(getCaseInsensitiveField(value, 'url'));
        }
    };

    const startUrls = getInputValue(input, 'startUrls');
    if (Array.isArray(startUrls)) startUrls.forEach(add);
    add(getInputValue(input, 'startUrl'));
    add(getInputValue(input, 'url'));
    add(getInputValue(input, 'productUrl'));
    add(getInputValue(input, 'start_url'));

    return urls;
}

// Viator product codes are uppercase alphanumeric tokens (for example 3731COLOSSEUM, 6700P15).
// Destination/attraction/category URLs reuse the `d<id>-<suffix>` path shape with non-product
// suffixes such as `ttd`, `a758`, `g16-c56`, so those must not be mistaken for product codes.
function isProductCode(code) {
    if (!code || !/^[A-Za-z0-9_]{4,}$/.test(code)) return false;
    if (/^a\d+$/i.test(code)) return false;
    if (/^ttd$/i.test(code)) return false;
    if (/^g\d+(-c\d+)?$/i.test(code)) return false;
    if (/^c\d+$/i.test(code)) return false;
    if (/^tag\d+$/i.test(code)) return false;
    return /[0-9]/.test(code);
}

function isViatorUrl(value) {
    try {
        return /(^|\.)viator\.com$/i.test(new URL(String(value)).hostname);
    } catch {
        return false;
    }
}

function extractProductCode(value) {
    if (!value) return null;
    const text = String(value).trim();

    // A bare, non-URL token is only a product code when it actually looks like one.
    if (!/^https?:\/\//i.test(text)) {
        const code = text.toUpperCase();
        return isProductCode(code) ? code : null;
    }

    let url;
    try {
        url = new URL(text);
    } catch {
        return null;
    }
    if (!isViatorUrl(text)) return null;

    for (const [key, candidate] of url.searchParams.entries()) {
        if (['productcode', 'product_code'].includes(key.toLowerCase())) {
            const code = candidate.trim().toUpperCase();
            if (isProductCode(code)) return code;
        }
    }

    // Product pages are shaped like /tours/<city>/<slug>/d<dest>-<code>.
    if (/\/tours\//i.test(url.pathname)) {
        const pathMatch = url.pathname.match(/\/d\d+-([^/?#]+)/i);
        if (pathMatch) {
            let pathCode = pathMatch[1];
            try {
                pathCode = decodeURIComponent(pathCode);
            } catch {
                // Keep the raw path segment; validation below rejects unsafe values.
            }
            const code = pathCode.trim().toUpperCase();
            if (isProductCode(code)) return code;
        }
    }

    return null;
}

// Split supplied start URLs into tour product URLs and listing URLs (destination, attraction,
// category, or search pages) that must be resolved to products before reviews can be read.
// A URL is a product only when its code can actually be extracted. A `/tours/...` URL without a
// recognizable code is resolved through the listing flow instead of failing outright.
function partitionStartUrls(input) {
    const productUrls = [];
    const listingUrls = [];
    for (const startUrl of normalizeStartUrls(input)) {
        if (extractProductCode(startUrl)) productUrls.push(startUrl);
        else if (isViatorUrl(startUrl)) listingUrls.push(startUrl);
        else log.warning(`Ignoring unsupported start URL (not a viator.com URL): ${startUrl}`);
    }
    return { productUrls, listingUrls };
}

function toSafeHref(value) {
    try {
        return new URL(value).href;
    } catch {
        return VIATOR_HOME_URL;
    }
}

function buildProductTargets(input) {
    const suppliedUrls = normalizeStartUrls(input);
    const { productUrls } = partitionStartUrls(input);
    const targets = [];
    const seenCodes = new Set();
    for (const productUrl of productUrls) {
        const productCode = extractProductCode(productUrl);
        if (!productCode || seenCodes.has(productCode)) continue;
        seenCodes.add(productCode);
        targets.push({ productUrl: toSafeHref(productUrl), productCode });
    }

    if (targets.length) return targets;
    // A supplied URL that resolves to nothing is caller error and must not silently fall back
    // to the schema default product.
    if (suppliedUrls.length) return [];

    // No search input at all: use the deliberate default that mirrors the schema default.
    const fallbackProductCode = extractProductCode(DEFAULT_START_URL);
    return fallbackProductCode
        ? [{ productUrl: DEFAULT_START_URL, productCode: fallbackProductCode }]
        : [];
}

function parseEmbeddedJsonScript(script, start) {
    const candidate = script.slice(start).trim();
    const attempts = [candidate, candidate.replace(/;\s*$/, '')];
    const lastBrace = candidate.lastIndexOf('}');
    if (lastBrace !== -1) attempts.push(candidate.slice(0, lastBrace + 1));

    for (const attempt of attempts) {
        try {
            return JSON.parse(attempt);
        } catch {
            // Try the next candidate shape.
        }
    }
    return null;
}

// Find and parse the server-rendered `__PRELOADED_DATA__` JSON that every Viator page embeds.
function extractEmbeddedJson(html) {
    if (typeof html !== 'string' || !html) return null;
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
    for (const script of scripts) {
        if (!script.includes('__PRELOADED_DATA__') && !script.includes('productList')) continue;
        const start = script.indexOf('{');
        if (start === -1) continue;
        const parsed = parseEmbeddedJsonScript(script, start);
        if (parsed) return parsed;
    }
    return null;
}

// Pull product targets out of a Viator listing page (destination, attraction, category, or
// search). The embedded preloaded product list is the primary source; URL and productCode regexes
// are fallbacks for pages that render products in markup only.
function extractProductsFromHtml(html) {
    if (typeof html !== 'string' || !html) return [];
    const results = [];
    const seen = new Set();
    const add = (code, productUrl) => {
        const upper = String(code || '').toUpperCase();
        if (!isProductCode(upper) || seen.has(upper)) return;
        seen.add(upper);
        const href = productUrl || VIATOR_HOME_URL;
        results.push({ productCode: upper, productUrl: toSafeHref(href) });
    };

    const preloaded = extractEmbeddedJson(html);
    const products = preloaded?.[PRELOADED_DATA_KEY]?.pageModel?.productList?.products;
    if (Array.isArray(products)) {
        for (const product of products) {
            let url = null;
            if (product?.url) {
                try {
                    url = new URL(product.url, GRAPHQL_ORIGIN).href;
                } catch {
                    url = null;
                }
            }
            add(product?.code, url);
        }
    }

    for (const match of html.matchAll(/\/tours\/[^"'\s\\]*?\/d\d+-([A-Za-z0-9_]+)/g)) {
        add(match[1], `https://www.viator.com${match[0]}`);
    }
    for (const match of html.matchAll(/"productCode"\s*:\s*"([A-Za-z0-9_]+)"/g)) {
        add(match[1], null);
    }
    return results;
}

// The DataDome interstitial is a very small page; normal Viator pages are hundreds of kilobytes
// and legitimately reference DataDome in their own scripts, so length is used to avoid a false
// positive when scanning page HTML. A small 200 response without the preloaded state blob is a
// challenge or redirect shell, not a valid listing page.
function isBlockedHtml(status, html) {
    if (status === 403 || status === 429) return true;
    if (typeof html !== 'string') return false;
    if (BLOCKED_BODY_PATTERN.test(html) && html.length < 40_000) return true;
    return status === 200 && html.length < 20_000 && !html.includes(PRELOADED_DATA_KEY);
}

function createReviewQuery(sortBy) {
    return `
        query ViatorProductReviews($productCode: ID!, $limit: Int!, $offset: Int!) {
            reviewsDetailed(
                productCode: $productCode
                provider: VIATOR
                pagination: { limit: $limit, offset: $offset }
                sortBy: ${sortBy}
                excludes: [MACHINE_TRANSLATED]
            ) {
                ${REVIEW_FIELDS}
            }
        }
    `;
}

function createProductQuery() {
    return `
        query ViatorProductSummary($productCode: ID!) {
            product(productCode: $productCode) {
                productCode
                title {
                    text
                }
                canonicalName
                primaryDestination {
                    id
                    name
                    canonicalName
                }
                reviewSummary(provider: ALL) {
                    averageRating
                    exactRating
                    count
                }
                supplierReviewSummary {
                    averageRating
                    count
                }
            }
        }
    `;
}

function removeEmptyValues(value) {
    if (Array.isArray(value)) {
        const cleaned = value.map(removeEmptyValues).filter((item) => {
            if (item === null || item === undefined || item === '') return false;
            if (Array.isArray(item)) return item.length > 0;
            if (typeof item === 'object') return Object.keys(item).length > 0;
            return true;
        });
        return cleaned;
    }

    if (!value || typeof value !== 'object') return value;

    const cleaned = {};
    for (const [key, item] of Object.entries(value)) {
        const next = removeEmptyValues(item);
        if (next === null || next === undefined || next === '') continue;
        if (Array.isArray(next) && next.length === 0) continue;
        if (typeof next === 'object' && Object.keys(next).length === 0) continue;
        cleaned[key] = next;
    }
    return cleaned;
}

function mapPhoto(photo) {
    if (!isRecord(photo)) return null;
    const mobile = getCaseInsensitiveField(photo, 'mobile');
    const desktop = getCaseInsensitiveField(photo, 'desktop');
    return removeEmptyValues({
        thumbnail_url: getCaseInsensitiveField(mobile, 'url'),
        thumbnail_width: getCaseInsensitiveField(mobile, 'width'),
        thumbnail_height: getCaseInsensitiveField(mobile, 'height'),
        full_size_url: getCaseInsensitiveField(desktop, 'url'),
        full_size_width: getCaseInsensitiveField(desktop, 'width'),
        full_size_height: getCaseInsensitiveField(desktop, 'height'),
    });
}

function mapReview(review, context) {
    if (!isRecord(review)) return null;
    const reviewer = getCaseInsensitiveField(review, 'reviewer');
    const reviewTitle = getCaseInsensitiveField(review, 'title');
    const reviewBody = getCaseInsensitiveField(review, 'reviewBody');
    const reviewPhotos = getCaseInsensitiveField(review, 'photos');
    const photoItems = getCaseInsensitiveField(reviewPhotos, 'photos');
    const ownerResponse = getCaseInsensitiveField(review, 'ownerResponse');
    const ownerReviewer = getCaseInsensitiveField(ownerResponse, 'reviewer');
    const ownerTitle = getCaseInsensitiveField(ownerResponse, 'title');
    const ownerBody = getCaseInsensitiveField(ownerResponse, 'reviewBody');
    const photos = Array.isArray(photoItems) ? photoItems.map(mapPhoto).filter(Boolean) : [];

    return removeEmptyValues({
        product_code: context.productCode,
        product_url: context.productUrl,
        product_title: context.productTitle,
        destination_name: context.destinationName,
        review_id: getCaseInsensitiveField(review, 'id'),
        review_title: getCaseInsensitiveField(reviewTitle, 'text'),
        review_text: getCaseInsensitiveField(reviewBody, 'text'),
        review_language: getCaseInsensitiveField(reviewBody, 'locale'),
        rating: getCaseInsensitiveField(review, 'rating'),
        published_date: getCaseInsensitiveField(review, 'published'),
        reviewer_name: getCaseInsensitiveField(reviewer, 'username'),
        reviewer_id: getCaseInsensitiveField(reviewer, 'userIdentifierValue'),
        helpful_votes: getCaseInsensitiveField(review, 'helpfulVotes'),
        party_type: getCaseInsensitiveField(review, 'partyType'),
        is_provided_by_tripadvisor: getCaseInsensitiveField(review, 'isProvidedByTripadvisor'),
        machine_translated: getCaseInsensitiveField(review, 'machineTranslated'),
        photo_count: getCaseInsensitiveField(reviewPhotos, 'count'),
        photos,
        owner_response: isRecord(ownerResponse)
            ? removeEmptyValues({
                response_id: getCaseInsensitiveField(ownerResponse, 'id'),
                response_title: getCaseInsensitiveField(ownerTitle, 'text'),
                response_text: getCaseInsensitiveField(ownerBody, 'text'),
                response_language: getCaseInsensitiveField(ownerBody, 'locale'),
                response_date: getCaseInsensitiveField(ownerResponse, 'published'),
                responder_name: getCaseInsensitiveField(ownerReviewer, 'username'),
                responder_id: getCaseInsensitiveField(ownerReviewer, 'userIdentifierValue'),
            })
            : null,
    });
}

class RequestError extends Error {
    constructor(message, options = {}) {
        super(message, options);
        this.name = 'RequestError';
        this.status = options.status;
        this.blocked = options.blocked || false;
        this.retryable = options.retryable || false;
        this.retryAfterMillis = options.retryAfterMillis;
    }
}

function parseRetryAfter(value) {
    if (!value) return null;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.min(10_000, Math.max(0, seconds * 1_000));
    const date = Date.parse(value);
    if (!Number.isFinite(date)) return null;
    return Math.min(10_000, Math.max(0, date - Date.now()));
}

function retryDelay(attempt, retryAfterMillis) {
    if (Number.isFinite(retryAfterMillis)) return Math.min(10_000, Math.max(0, retryAfterMillis));
    const base = Math.min(4_000, 400 * 2 ** (attempt - 1));
    return base + Math.floor(Math.random() * 250);
}

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
    'ABORT_ERR',
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'EAI_AGAIN',
    'ENETDOWN',
    'ENETUNREACH',
    'EPIPE',
    'ETIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_SOCKET',
]);

// impit surfaces transport failures as typed errors (TimeoutError, ConnectTimeout, ProxyError,
// ...). Treat the connection-level ones as retryable so a bad proxy session is rotated.
const TRANSIENT_ERROR_NAMES = new Set([
    'TimeoutError',
    'ConnectTimeout',
    'ReadTimeout',
    'WriteTimeout',
    'PoolTimeout',
    'NetworkError',
    'ConnectError',
    'ReadError',
    'WriteError',
    'CloseError',
    'ProtocolError',
    'RemoteProtocolError',
    'ProxyError',
    'ProxyTunnelError',
]);

const TRANSIENT_NETWORK_ERROR_PATTERN = new RegExp(
    [
        'fetch failed',
        'network',
        'socket',
        'timeout',
        'timed[_ ]out',
        'temporarily unavailable',
        'connection (?:reset|refused|closed|aborted|timed[_ ]out)',
        'net::err_',
        'err_timed_out',
        'err_connection_(?:reset|refused|closed|aborted|timed_out)',
        'err_proxy_connection_failed',
        'err_tunnel_connection_failed',
        'err_empty_response',
        'err_address_unreachable',
        'err_name_not_resolved',
        'err_network_changed',
        'err_ssl_connection',
        'err_http2_protocol_error',
    ].join('|'),
    'i',
);

function isTransientNetworkError(error, seen = new Set()) {
    if (!error || seen.has(error)) return false;
    seen.add(error);

    const code = String(error.code || '').toUpperCase();
    const name = String(error.name || '');
    const message = String(error.message || error);
    if (
        TRANSIENT_NETWORK_ERROR_CODES.has(code) ||
        TRANSIENT_ERROR_NAMES.has(name) ||
        TRANSIENT_NETWORK_ERROR_PATTERN.test(message)
    ) {
        return true;
    }

    return error.cause && error.cause !== error ? isTransientNetworkError(error.cause, seen) : false;
}

function toRequestError(error, message = 'GraphQL request failed.') {
    if (error instanceof RequestError) return error;
    return new RequestError(`${message} ${error?.message || String(error)}`, {
        retryable: isTransientNetworkError(error),
    });
}

async function createHttpSession(proxyConfiguration, browserProfile, timeoutMillis = REQUEST_TIMEOUT_MILLIS) {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
        const proxySessionId = `vtr_${randomUUID().replaceAll('-', '')}`;
        try {
            const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl(proxySessionId) : undefined;
            const client = new Impit({
                browser: browserProfile,
                // Apify residential proxy can present its own TLS certificate; preserve the existing
                // behavior so proxy TLS interception does not fail the request.
                ignoreTlsErrors: true,
                timeout: timeoutMillis,
                ...(proxyUrl && { proxyUrl }),
            });
            return { client, proxyUrl, proxySessionId, browserProfile };
        } catch (error) {
            lastError = error;
            if (attempt === 3) break;
            log.debug(`Could not allocate a proxy session | attempt=${attempt}/3 | ${error.message}`);
            await sleep(250 * attempt + Math.floor(Math.random() * 250));
        }
    }
    throw new RequestError(`Could not create an HTTP session. ${lastError?.message || ''}`.trim(), {
        retryable: true,
    });
}

function sleep(millis) {
    return new Promise((resolve) => {
        setTimeout(resolve, millis);
    });
}

// Probe a single impit browser profile with a minimal, read-only GraphQL request.
async function probeBrowserProfile(proxyConfiguration, browserProfile, productCode, referer) {
    if (!productCode) return false;
    let session;
    try {
        session = await createHttpSession(proxyConfiguration, browserProfile, PROBE_TIMEOUT_MILLIS);
    } catch {
        return false;
    }
    try {
        const data = await fetchGraphQL(
            session,
            {
                operationName: 'ViatorProductReviews',
                query: createReviewQuery('DATE'),
                variables: { productCode, limit: 1, offset: 0 },
            },
            referer,
            PROBE_TIMEOUT_MILLIS,
        );
        return isRecord(getCaseInsensitiveField(data, 'reviewsDetailed'));
    } catch {
        return false;
    }
}

// Probe a browser profile against a listing page. Used when the run started from a listing URL
// and no product code is known yet.
async function probeBrowserProfileForListing(proxyConfiguration, browserProfile, listingUrl) {
    let session;
    try {
        session = await createHttpSession(proxyConfiguration, browserProfile, PROBE_TIMEOUT_MILLIS);
    } catch {
        return false;
    }
    try {
        const result = await fetchListingHtml(session, listingUrl, PROBE_TIMEOUT_MILLIS);
        return result.ok && !isBlockedHtml(result.status, result.text) && result.text.includes(PRELOADED_DATA_KEY);
    } catch {
        return false;
    }
}

const acceptedProfileCache = new Set();
const probedProfiles = new Set();
const discoveryPromises = new Map();
let preferredWorkingProfile = null;
let sessionStateStorePromise = null;

function getSessionStateStore() {
    if (!sessionStateStorePromise) {
        sessionStateStorePromise = Actor.openKeyValueStore(SESSION_STATE_STORE).catch((error) => {
            sessionStateStorePromise = null;
            throw error;
        });
    }
    return sessionStateStorePromise;
}

// Restore the profile that worked on the previous run. The state store is optional: if it is
// unavailable, the run simply starts from the documented preferred order.
async function loadWorkingProfile() {
    try {
        const store = await getSessionStateStore();
        const saved = await store.getValue(WORKING_PROFILE_KEY);
        if (typeof saved === 'string' && ALL_BROWSER_PROFILES.includes(saved)) {
            preferredWorkingProfile = saved;
            acceptedProfileCache.add(saved);
        }
    } catch {
        // Ignore state-store errors; profile discovery still works from scratch.
    }
}

function rememberWorkingProfile(browserProfile) {
    if (!browserProfile || preferredWorkingProfile === browserProfile) return;
    preferredWorkingProfile = browserProfile;
    acceptedProfileCache.add(browserProfile);
    void getSessionStateStore()
        .then((store) => store.setValue(WORKING_PROFILE_KEY, browserProfile))
        .catch(() => {
            // State persistence is best-effort.
        });
}

// The last working profile is always tried first, followed by the documented preferred order
// and any profiles discovered during this run.
function knownBrowserProfiles() {
    const ordered = [];
    const add = (browserProfile) => {
        if (
            browserProfile
            && ALL_BROWSER_PROFILES.includes(browserProfile)
            && !ordered.includes(browserProfile)
        ) {
            ordered.push(browserProfile);
        }
    };

    add(preferredWorkingProfile);
    PREFERRED_BROWSER_PROFILES.forEach(add);
    acceptedProfileCache.forEach(add);
    return ordered;
}

async function mapWithConcurrency(items, concurrency, worker) {
    let index = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (index < items.length) {
            const item = items[index];
            index += 1;
            await worker(item);
        }
    });
    await Promise.all(workers);
}

// Re-probe every shipped impit profile that has not been tried yet and return the accepted ones.
// This is the self-healing step: it lets the actor recover when DataDome starts rejecting the
// known profiles or when impit adds a new accepted profile. Probes run concurrently with a short
// timeout so discovery can never consume the whole run.
async function discoverBrowserProfiles(proxyConfiguration, mode, probe) {
    if (discoveryPromises.has(mode)) return discoveryPromises.get(mode);

    const discovery = (async () => {
        const startedAt = Date.now();
        const candidates = ALL_BROWSER_PROFILES.filter(
            (browserProfile) =>
                browserProfile !== preferredWorkingProfile
                && !PREFERRED_BROWSER_PROFILES.includes(browserProfile)
                && !acceptedProfileCache.has(browserProfile)
                && !probedProfiles.has(`${mode}:${browserProfile}`),
        );
        const accepted = [];

        await mapWithConcurrency(candidates, DISCOVERY_CONCURRENCY, async (browserProfile) => {
            if (Date.now() - startedAt > DISCOVERY_TIME_BUDGET_MILLIS) return;
            probedProfiles.add(`${mode}:${browserProfile}`);
            try {
                if (await probe(browserProfile)) accepted.push(browserProfile);
            } catch {
                // A probe failure only means this profile is not usable right now.
            }
        });

        accepted.sort((a, b) => ALL_BROWSER_PROFILES.indexOf(a) - ALL_BROWSER_PROFILES.indexOf(b));
        for (const browserProfile of accepted) acceptedProfileCache.add(browserProfile);
        if (accepted.length) {
            log.debug(`Auto-heal: session profile discovery found ${accepted.length} usable candidate(s).`);
        } else {
            log.debug('Auto-heal: no additional session profile was accepted.');
        }
        return accepted;
    })();

    discoveryPromises.set(mode, discovery);
    try {
        return await discovery;
    } finally {
        discoveryPromises.delete(mode);
    }
}

// Owns the impit client/profile for one target. On a block it first gets a fresh proxy session
// (new IP) while keeping the current accepted profile, because DataDome blocks a share of
// individual IPs even with a correct fingerprint. Only after repeated blocks does it advance to
// the next accepted profile, and when every profile is exhausted it runs bounded discovery.
function createSessionManager({ proxyConfiguration, discoveryMode, discoveryProbe }) {
    let profiles = knownBrowserProfiles();
    let profileIndex = 0;
    let blockRotationsForProfile = 0;
    let discoveryRounds = 0;
    let session = null;

    const connect = async () => {
        session = await createHttpSession(proxyConfiguration, profiles[profileIndex]);
    };

    const refresh = async () => {
        session = await createHttpSession(proxyConfiguration, profiles[profileIndex]);
    };

    // A successful request proves the current profile/session is good, so the next block starts
    // a fresh streak instead of advancing the profile early, and the profile is remembered as the
    // first choice for later targets and later runs.
    const markSuccess = () => {
        blockRotationsForProfile = 0;
        rememberWorkingProfile(profiles[profileIndex]);
    };

    const rotate = async (label) => {
        blockRotationsForProfile += 1;
        const currentProfile = profiles[profileIndex];

        if (blockRotationsForProfile <= MAX_SESSION_ROTATIONS_PER_PROFILE) {
            log.debug(`${label}: session blocked, retrying with a fresh session.`);
            await sleep(250 + Math.floor(Math.random() * 500));
            session = await createHttpSession(proxyConfiguration, currentProfile);
            return;
        }

        blockRotationsForProfile = 0;
        profileIndex += 1;
        if (profileIndex >= profiles.length) {
            profileIndex = 0;
            if (discoveryRounds < MAX_PROFILE_DISCOVERY_ROUNDS) {
                discoveryRounds += 1;
                try {
                    const discovered = await discoverBrowserProfiles(
                        proxyConfiguration,
                        discoveryMode,
                        discoveryProbe,
                    );
                    const existing = new Set(profiles);
                    const additions = discovered.filter((browserProfile) => !existing.has(browserProfile));
                    if (additions.length) {
                        profiles = [...profiles, ...additions];
                        profileIndex = profiles.length - additions.length;
                    }
                } catch (error) {
                    log.debug(`Session profile discovery failed: ${error.message}`);
                }
            }
        }

        const browserProfile = profiles[profileIndex];
        log.debug(`${label}: session blocked, rotating session.`);
        await sleep(250 + Math.floor(Math.random() * 500));
        session = await createHttpSession(proxyConfiguration, browserProfile);
    };

    return { connect, refresh, rotate, markSuccess, current: () => session };
}

// Load a Viator listing (destination, attraction, category, or search) page and return the
// products it links to. Uses the same accepted impit profiles as the GraphQL calls, rotating on
// a block. Returns null when the page is blocked so the caller can retry with a new session.
async function fetchListingHtml(session, url, timeoutMillis = REQUEST_TIMEOUT_MILLIS) {
    let response;
    try {
        response = await session.client.fetch(url, {
            headers: { accept: 'text/html,application/xhtml+xml' },
            timeout: timeoutMillis,
        });
    } catch (error) {
        throw toRequestError(error, 'Listing page request failed.');
    }

    let text;
    try {
        text = await response.text();
    } catch (error) {
        throw new RequestError(`Listing page response could not be read. ${error.message}`, {
            status: response.status,
            retryable: true,
        });
    }

    return { status: Number(response.status) || 0, ok: Boolean(response.ok), text };
}

function buildListingPageUrl(template, page) {
    const path = String(template).replace('{page}', String(page));
    if (/^https?:\/\//i.test(path)) return path;
    return `${GRAPHQL_ORIGIN}${path.startsWith('/') ? '' : '/'}${path}`;
}

async function loadListingProducts(session, listingUrl) {
    const first = await fetchListingHtml(session, listingUrl);
    if (isBlockedHtml(first.status, first.text)) return null;
    if (!first.ok) {
        throw new RequestError(`Listing page returned HTTP ${first.status}.`, {
            status: first.status,
            blocked: first.status === 403 || first.status === 429,
            retryable: RETRYABLE_STATUS_CODES.has(first.status) || first.status === 403 || first.status === 429,
        });
    }

    const collected = [];
    const seen = new Set();
    const addAll = (products) => {
        for (const product of products) {
            if (collected.length >= MAX_LISTING_PRODUCTS) return;
            if (!product.productCode || seen.has(product.productCode)) continue;
            seen.add(product.productCode);
            collected.push(product);
        }
    };
    addAll(extractProductsFromHtml(first.text));

    const template = extractEmbeddedJson(first.text)?.[PRELOADED_DATA_KEY]?.pageModel?.paginationURLTemplate;
    for (let page = 2; template && collected.length < MAX_LISTING_PRODUCTS && page <= MAX_LISTING_PAGES; page++) {
        const pageUrl = buildListingPageUrl(template, page);
        const next = await fetchListingHtml(session, pageUrl);
        if (isBlockedHtml(next.status, next.text) || !next.ok) break;
        const before = collected.length;
        addAll(extractProductsFromHtml(next.text));
        if (collected.length === before) break;
    }
    return collected;
}

async function resolveListingTargets(proxyConfiguration, listingUrl) {
    const sessionManager = createSessionManager({
        proxyConfiguration,
        discoveryMode: 'listing',
        discoveryProbe: (browserProfile) =>
            probeBrowserProfileForListing(proxyConfiguration, browserProfile, listingUrl),
    });

    const startedAt = Date.now();
    let emptyPages = 0;
    let lastError = null;

    try {
        await sessionManager.connect();
    } catch (error) {
        log.warning(`Listing page ${listingUrl} could not start a session: ${error.message}`);
        return [];
    }

    for (let attempt = 1; attempt <= MAX_LISTING_ATTEMPTS; attempt++) {
        if (Date.now() - startedAt > LISTING_TIME_BUDGET_MILLIS) break;

        try {
            const products = await loadListingProducts(sessionManager.current(), listingUrl);
            if (products !== null) sessionManager.markSuccess();
            if (products === null) {
                lastError = new Error('the listing page was blocked');
                log.debug(`Listing page ${listingUrl} was blocked; rotating session.`);
                await sessionManager.rotate('Listing page');
                emptyPages = 0;
                continue;
            }
            if (products.length) {
                log.info(`Resolved ${products.length} product(s) from listing page ${listingUrl}.`);
                return products.slice(0, MAX_LISTING_PRODUCTS);
            }

            // A valid page with no products is conclusive only after a second, distinct session
            // confirms it. The first response may be a soft block that looked like a normal page.
            emptyPages += 1;
            lastError = new Error('the listing page contained no recognizable products');
            if (emptyPages >= 2) break;
            log.debug(`Listing page ${listingUrl} contained no recognizable products; retrying with a fresh session.`);
            await sessionManager.refresh();
        } catch (error) {
            lastError = error;
            log.debug(
                `Listing request for ${listingUrl} failed | attempt=${attempt}/${MAX_LISTING_ATTEMPTS} | ${error.message}`,
            );
            if (!error.retryable) break;
            try {
                if (error.blocked && error.status !== 429) await sessionManager.rotate('Listing page');
                else {
                    await sleep(retryDelay(attempt, error.retryAfterMillis));
                    await sessionManager.refresh();
                }
            } catch (rotationError) {
                log.debug(`Listing session rotation failed: ${rotationError.message}`);
                await sleep(retryDelay(attempt));
            }
        }
    }

    log.warning(`Listing page ${listingUrl} could not be resolved: ${lastError?.message || 'no products found'}.`);
    return [];
}

async function fetchGraphQL(session, payload, referer, timeoutMillis = REQUEST_TIMEOUT_MILLIS) {
    let response;
    try {
        response = await session.client.fetch(GRAPHQL_ENDPOINT, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'apollographql-client-name': 'com.viator.orion-browser-prod',
                // Apollo Server CSRF prevention rejects the operation without a non-simple
                // header; `origin` plus `apollo-require-preflight` matches the browser XHR and
                // is what lifts the DataDome 403 for the accepted profiles.
                origin: GRAPHQL_ORIGIN,
                'apollo-require-preflight': 'true',
                referer,
            },
            body: JSON.stringify(payload),
            timeout: timeoutMillis,
        });
    } catch (error) {
        throw toRequestError(error, 'GraphQL network request failed.');
    }

    let text;
    try {
        text = await response.text();
    } catch (error) {
        throw new RequestError(`GraphQL response could not be read. ${error.message}`, {
            status: response.status,
            retryable: true,
            retryAfterMillis: parseRetryAfter(getHeaderValue(response.headers, 'retry-after')),
        });
    }

    const status = Number(response.status) || 0;
    const retryAfterMillis = parseRetryAfter(getHeaderValue(response.headers, 'retry-after'));
    const contentType = String(getHeaderValue(response.headers, 'content-type') || '').toLowerCase();

    let data;
    try {
        data = JSON.parse(text);
    } catch {
        // A JSON API that answers with HTML is a challenge page, a proxy error page, or an edge
        // redirect. It is never a usable answer, so always rotate/retry instead of giving up.
        throw new RequestError(`GraphQL returned a non-JSON response. HTTP ${status}.`, {
            status,
            blocked: true,
            retryable: true,
            retryAfterMillis,
        });
    }

    if (!isRecord(data)) {
        throw new RequestError(`GraphQL returned a malformed JSON envelope. HTTP ${status}.`, {
            status,
            blocked: true,
            retryable: true,
            retryAfterMillis,
        });
    }

    const errors = getCaseInsensitiveField(data, 'errors');
    if (errors !== undefined && !Array.isArray(errors)) {
        throw new RequestError(`GraphQL returned a malformed errors payload. HTTP ${status}.`, {
            status,
            retryable: true,
            retryAfterMillis,
        });
    }

    const errorMessage = Array.isArray(errors)
        ? errors.map((error) => getCaseInsensitiveField(error, 'message') || String(error)).join('; ')
        : '';
    // Classify block signals from GraphQL error messages only. Scanning the whole body here would
    // let review text trigger a false block on an otherwise usable page.
    const errorBlocked = errorMessage
        ? classifyBlockedResponse(status, contentType, '', errorMessage)
        : status === 403 || status === 429;
    const responseData = getCaseInsensitiveField(data, 'data');
    // A present key with a null value is a valid empty answer (for example, a product with no
    // reviews or a removed product). Only a completely empty data object is treated as malformed.
    const hasUsableData = isRecord(responseData) && Object.keys(responseData).length > 0;

    if (!response.ok || errorBlocked || (Array.isArray(errors) && errors.length && !hasUsableData)) {
        throw new RequestError(errorMessage || `HTTP ${status}`, {
            status,
            blocked: errorBlocked,
            retryable: errorBlocked || RETRYABLE_STATUS_CODES.has(status) || status === 0,
            retryAfterMillis,
        });
    }

    // GraphQL can return partial data with field-level warnings. Keep the usable reviews instead
    // of discarding a whole page because one optional field failed.
    if (Array.isArray(errors) && errors.length) {
        log.warning(`GraphQL returned partial data with warning(s): ${errorMessage.slice(0, 300)}`);
    }

    if (!hasUsableData) {
        throw new RequestError('GraphQL returned an empty data payload.', {
            status,
            retryable: true,
            retryAfterMillis,
        });
    }

    return responseData;
}

async function pushDataWithRetry(items) {
    let lastError;
    for (let attempt = 1; attempt <= PUSH_DATA_ATTEMPTS; attempt++) {
        try {
            await Actor.pushData(items);
            return;
        } catch (error) {
            lastError = error;
            if (attempt === PUSH_DATA_ATTEMPTS) break;
            log.warning(
                `Saving ${items.length} review(s) failed | attempt=${attempt}/${PUSH_DATA_ATTEMPTS} | ${error.message}`,
            );
            await sleep(retryDelay(attempt));
        }
    }
    throw lastError;
}

// Fetch and save reviews for one product target. Every request consumes a bounded request and
// time budget, so a persistently blocked or timing-out target cannot stall the whole run.
async function processProductTarget(target, options) {
    const {
        resultsWanted,
        totalSaved: totalSavedAtStart,
        maxPages,
        reviewQuery,
        productQuery,
        proxyConfiguration,
        seen,
        recoveryBudgetMillis,
        labelSuffix = '',
    } = options;

    const referer = target.productUrl.startsWith('http') ? target.productUrl : VIATOR_HOME_URL;
    const sessionManager = createSessionManager({
        proxyConfiguration,
        discoveryMode: 'product',
        discoveryProbe: (browserProfile) =>
            probeBrowserProfile(proxyConfiguration, browserProfile, target.productCode, referer),
    });

    const remainingAtStart = Math.max(0, resultsWanted - totalSavedAtStart);
    let saved = 0;
    let failedAttempts = 0;
    let recoveryStartedAt = null;
    let lastError = null;
    let confirmedEmpty = false;

    const recordFailure = () => {
        failedAttempts += 1;
        if (recoveryStartedAt === null) recoveryStartedAt = Date.now();
    };

    const budgetExhausted = () =>
        failedAttempts >= MAX_TARGET_FAILURES
        || (recoveryStartedAt !== null && Date.now() - recoveryStartedAt > recoveryBudgetMillis);

    try {
        await sessionManager.connect();
    } catch (error) {
        return { saved: 0, failed: true, reason: `could not create a session: ${error.message}` };
    }

    const fetchWithRecovery = async (payload, label, maxAttempts = MAX_REQUEST_ATTEMPTS) => {
        let lastRequestError;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (budgetExhausted()) break;

            try {
                // GraphQL responses are tiny. A hung proxy session is abandoned after the shorter
                // retry timeout so more fresh sessions fit inside the recovery budget; the longer
                // timeout is reserved for listing HTML pages.
                const data = await fetchGraphQL(sessionManager.current(), payload, referer, RETRY_TIMEOUT_MILLIS);
                sessionManager.markSuccess();
                return data;
            } catch (error) {
                lastRequestError = error;
                recordFailure();
                if (!error.retryable || attempt === maxAttempts) break;

                // A confirmed block is a session or fingerprint problem. Rotate the proxy session
                // first and only advance the accepted profile after repeated blocks. Rate limits
                // are handled by the backoff path so `Retry-After` is honored.
                if (error.blocked && error.status !== 429) {
                    try {
                        await sessionManager.rotate(label);
                    } catch (rotationError) {
                        lastRequestError = rotationError;
                        log.debug(`${label}: session rotation failed | ${rotationError.message}`);
                        await sleep(250 + Math.floor(Math.random() * 500));
                    }
                    continue;
                }

                const delayMillis = retryDelay(attempt, error.retryAfterMillis);
                log.debug(`${label} temporarily failed | attempt=${attempt}/${maxAttempts} | ${error.message}`);
                await sleep(delayMillis);
                try {
                    await sessionManager.refresh();
                } catch (refreshError) {
                    lastRequestError = refreshError;
                }
            }
        }
        throw lastRequestError || new Error(`${label} exhausted the recovery budget.`);
    };

    let productTitle;
    let destinationName;
    try {
        const productData = await fetchWithRecovery(
            {
                operationName: 'ViatorProductSummary',
                query: productQuery,
                variables: { productCode: target.productCode },
            },
            `Product summary for ${target.productCode}${labelSuffix}`,
            2,
        );
        const product = getCaseInsensitiveField(productData, 'product');
        const productTitleField = getCaseInsensitiveField(product, 'title');
        const primaryDestination = getCaseInsensitiveField(product, 'primaryDestination');
        productTitle =
            getCaseInsensitiveField(productTitleField, 'text') || getCaseInsensitiveField(product, 'canonicalName');
        destinationName = getCaseInsensitiveField(primaryDestination, 'name');
    } catch (error) {
        lastError = error;
        log.warning(`Product summary unavailable for ${target.productCode}${labelSuffix}: ${error.message}`);
    }

    const context = {
        productCode: target.productCode,
        productUrl: referer,
        productTitle,
        destinationName,
    };

    let offset = 0;
    for (let page = 1; page <= maxPages && saved < remainingAtStart; page++) {
        const limit = Math.min(PAGE_SIZE, remainingAtStart - saved);

        let data;
        try {
            data = await fetchWithRecovery(
                {
                    operationName: 'ViatorProductReviews',
                    query: reviewQuery,
                    variables: {
                        productCode: target.productCode,
                        limit,
                        offset,
                    },
                },
                `Reviews request for ${target.productCode}${labelSuffix}, page ${page}`,
            );
        } catch (error) {
            lastError = error;
            log.warning(
                `Reviews request skipped | product=${target.productCode}${labelSuffix} | page=${page} | ${error.message}`,
            );
            break;
        }

        const reviewSet = getCaseInsensitiveField(data, 'reviewsDetailed');
        if (!isRecord(reviewSet)) {
            lastError = new Error('reviewsDetailed was missing from the response.');
            log.warning(
                `Reviews response missing reviewsDetailed | product=${target.productCode}${labelSuffix} | page=${page}`,
            );
            break;
        }

        const reviews = getCaseInsensitiveField(reviewSet, 'reviews');
        if (!Array.isArray(reviews)) {
            lastError = new Error('reviews was malformed in the response.');
            log.warning(
                `Reviews response has malformed reviews | product=${target.productCode}${labelSuffix} | page=${page}`,
            );
            break;
        }
        if (!reviews.length) {
            const reportedTotal = getCaseInsensitiveField(reviewSet, 'totalReviewCount');
            confirmedEmpty = offset === 0 && (reportedTotal === 0 || reportedTotal === '0');
            log.info(`No more reviews | product=${target.productCode}${labelSuffix} | page=${page}`);
            break;
        }

        const mapped = [];
        let skippedReviews = 0;
        for (const review of reviews) {
            try {
                if (!isRecord(review) || getCaseInsensitiveField(review, 'id') === undefined) {
                    skippedReviews++;
                    continue;
                }
                const mappedReview = mapReview(review, context);
                if (!mappedReview) {
                    skippedReviews++;
                    continue;
                }
                const key = `${mappedReview.product_code}:${mappedReview.review_id}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    mapped.push(mappedReview);
                }
            } catch {
                skippedReviews++;
            }
        }

        if (skippedReviews) {
            log.warning(
                `Skipped ${skippedReviews} malformed review item(s) | product=${target.productCode}${labelSuffix} | page=${page}`,
            );
        }

        if (mapped.length) {
            const batch = mapped.slice(0, remainingAtStart - saved);
            await pushDataWithRetry(batch);
            saved += batch.length;
            log.info(`Saved ${batch.length} reviews. Total: ${totalSavedAtStart + saved}/${resultsWanted}`);
        }

        // Advance by the number of reviews the API actually returned, not by the page size.
        // This keeps the next window contiguous when the first page was limited by
        // `results_wanted` or when a page came back short.
        const nextOffset = offset + reviews.length;
        const totalReviewCount = normalizeNumber(getCaseInsensitiveField(reviewSet, 'totalReviewCount'), null, 0);
        const hasReportedTotal = totalReviewCount !== null && totalReviewCount > 0;
        const reachedReportedTotal = hasReportedTotal && nextOffset >= totalReviewCount;
        if (reviews.length < limit && hasReportedTotal && !reachedReportedTotal) {
            log.warning(
                `Short review page; continuing because more reviews were reported | product=${target.productCode}${labelSuffix} | page=${page} | received=${reviews.length} | requested=${limit} | reported_total=${totalReviewCount}`,
            );
        }
        if ((!hasReportedTotal && reviews.length < limit) || reachedReportedTotal) {
            break;
        }
        if (budgetExhausted()) {
            lastError = new Error('the target recovery budget was exhausted');
            log.warning(`Recovery budget exhausted | product=${target.productCode}${labelSuffix} | page=${page}`);
            break;
        }
        offset = nextOffset;
    }

    return {
        saved,
        failed: saved === 0 && !confirmedEmpty,
        reason: confirmedEmpty ? 'The tour has no reviews.' : lastError?.message || 'No reviews were returned.',
    };
}

async function main() {
    const runtimeInput = (await Actor.getInput()) || {};
    const input = isRecord(runtimeInput) ? runtimeInput : {};
    const resultsWanted = normalizeNumber(getInputValue(input, 'results_wanted', 'resultsWanted'), 20, 1);
    const maxPages = normalizeNumber(getInputValue(input, 'max_pages', 'maxPages'), 5, 1);
    const sortBy = normalizeSortBy(getInputValue(input, 'sort_by', 'sortBy'));
    const proxyConfigurationValue = getInputValue(input, 'proxyConfiguration', 'proxy_configuration');
    const proxyConfigurationInput = isRecord(proxyConfigurationValue) ? proxyConfigurationValue : null;

    const shouldUseProxy =
        Boolean(proxyConfigurationInput?.useApifyProxy) ||
        (Array.isArray(proxyConfigurationInput?.proxyUrls) && proxyConfigurationInput.proxyUrls.length > 0);
    const normalizedProxyConfiguration = proxyConfigurationInput
        ? {
            ...proxyConfigurationInput,
            groups: proxyConfigurationInput.groups || proxyConfigurationInput.apifyProxyGroups,
            countryCode: proxyConfigurationInput.countryCode || proxyConfigurationInput.apifyProxyCountry,
        }
        : null;
    if (normalizedProxyConfiguration) {
        delete normalizedProxyConfiguration.apifyProxyGroups;
        delete normalizedProxyConfiguration.apifyProxyCountry;
    }
    const proxyConfiguration =
        shouldUseProxy && (Actor.isAtHome() || proxyConfigurationInput?.proxyUrls?.length)
            ? await Actor.createProxyConfiguration(normalizedProxyConfiguration)
            : null;
    if (shouldUseProxy && !proxyConfiguration) {
        log.info('Local run: skipping Apify Proxy because the actor is not running on Apify.');
    }

    // Reuse the profile that last worked before starting any sessions.
    await loadWorkingProfile();

    const productTargets = buildProductTargets(input);
    if (!productTargets.length) {
        const { listingUrls } = partitionStartUrls(input);
        for (const listingUrl of listingUrls) {
            const resolved = await resolveListingTargets(proxyConfiguration, listingUrl);
            for (const link of resolved) {
                if (!productTargets.some((target) => target.productCode === link.productCode)) {
                    productTargets.push(link);
                }
            }
        }
    }

    if (!productTargets.length) {
        throw new Error(
            'No Viator review target found. Provide a tour product URL like /tours/.../d511-3731COLOSSEUM, '
                + 'or a destination/attraction/search page that lists tours.',
        );
    }

    log.info(
        `Start run | products=${productTargets.length} | target=${resultsWanted} | max_pages=${maxPages} | sort=${sortBy}`,
    );

    let totalSaved = 0;
    const seen = new Set();
    const failedTargets = [];
    const unresolvedProducts = new Set(productTargets.map((target) => target.productCode));
    const reviewQuery = createReviewQuery(sortBy);
    const productQuery = createProductQuery();

    const runTargets = async (targets, recoveryBudgetMillis, labelSuffix = '', deadlineAt = null) => {
        for (const target of targets) {
            if (totalSaved >= resultsWanted) break;
            if (deadlineAt && Date.now() >= deadlineAt) break;

            const targetRecoveryBudget = deadlineAt
                ? Math.max(5_000, Math.min(recoveryBudgetMillis, deadlineAt - Date.now()))
                : recoveryBudgetMillis;
            const result = await processProductTarget(target, {
                resultsWanted,
                totalSaved,
                maxPages,
                reviewQuery,
                productQuery,
                proxyConfiguration,
                seen,
                recoveryBudgetMillis: targetRecoveryBudget,
                labelSuffix,
            });
            totalSaved += result.saved;
            if (!result.failed) unresolvedProducts.delete(target.productCode);

            if (result.saved > 0) {
                log.info(
                    `Product ${target.productCode}${labelSuffix} contributed ${result.saved} review(s). Total: ${totalSaved}/${resultsWanted}.`,
                );
            } else if (result.failed) {
                failedTargets.push(target);
                log.warning(`Product ${target.productCode}${labelSuffix} produced no reviews: ${result.reason}`);
            }
        }
    };

    await runTargets(productTargets, TARGET_RECOVERY_BUDGET_MILLIS);

    // Bounded recovery passes for targets that produced nothing. A bad residential IP streak is
    // common, so a second pass with completely fresh sessions turns temporary blocks into success
    // without repeating work that already succeeded.
    if (totalSaved < resultsWanted && failedTargets.length) {
        const recoveryDeadline = Date.now() + RECOVERY_TIME_BUDGET_MILLIS;
        let recoveryTargets = [...new Map(failedTargets.map((target) => [target.productCode, target])).values()];

        for (let pass = 1; pass <= MAX_RECOVERY_PASSES && recoveryTargets.length; pass++) {
            if (totalSaved >= resultsWanted || Date.now() >= recoveryDeadline) break;

            log.warning(
                `Recovery pass ${pass}/${MAX_RECOVERY_PASSES} for ${recoveryTargets.length} product(s) that returned no reviews.`,
            );
            failedTargets.length = 0;
            await runTargets(recoveryTargets, RECOVERY_TIME_BUDGET_MILLIS, ` (recovery ${pass})`, recoveryDeadline);
            recoveryTargets = [...new Map(failedTargets.map((target) => [target.productCode, target])).values()];
        }
    }

    if (totalSaved === 0 && unresolvedProducts.size) {
        throw new Error(
            'No reviews were extracted. Confirm the Viator URL points to a tour product page or a listing '
                + 'page with bookable products, and that the run uses a working proxy.',
        );
    }

    log.info(`Done | saved=${totalSaved}`);
}

export {
    buildListingPageUrl,
    buildProductTargets,
    extractEmbeddedJson,
    extractProductCode,
    extractProductsFromHtml,
    isBlockedHtml,
    normalizeNumber,
    normalizeSortBy,
    normalizeStartUrls,
    partitionStartUrls,
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href) {
    try {
        await Actor.init();
        await main();
        await Actor.exit();
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await Actor.fail(message);
    }
}
