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
const PAGE_SIZE = 50;
const REQUEST_TIMEOUT_MILLIS = 45_000;
const MAX_REQUEST_ATTEMPTS = 5;
const MAX_PROFILE_DISCOVERY_ROUNDS = 2;
// Upper bound on products resolved from one destination/attraction/category listing page.
const MAX_LISTING_PRODUCTS = 10;
const MAX_LISTING_PAGES = 3;
const SORT_VALUES = new Set(['DATE', 'RATING', 'BEST_MATCH', 'HELPFUL_VOTES', 'ML_SORTED']);
const RATING_VALUES = new Set([1, 2, 3, 4, 5]);
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);
const BLOCKED_BODY_PATTERN =
    /captcha-delivery|datadome|access denied|pardon our interruption|verify (?:that )?you are human/i;

// Viator's DataDome edge gates the GraphQL endpoint on the TLS/header fingerprint plus the
// request shape. Direct testing (2026-10-18, Apify residential and datacenter proxies) found
// these impit profiles reach the endpoint while every Chrome and okhttp profile is answered
// with a DataDome 403. The actor rotates through the accepted profiles and, if they are all
// blocked, re-probes every shipped impit profile so it heals automatically when impit adds
// profiles or DataDome changes its accept list.
const PREFERRED_BROWSER_PROFILES = ['firefox128', 'firefox', 'ios18'];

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

await Actor.init();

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

// A Viator tour product URL always lives under `/tours/`. Treat any such URL as a single product
// page so it is never mistaken for a destination/attraction/search listing.
function isProductPageUrl(value) {
    if (extractProductCode(value)) return true;
    try {
        return /\/tours\//i.test(new URL(String(value)).pathname);
    } catch {
        return false;
    }
}

// Split supplied start URLs into tour product URLs and listing URLs (destination, attraction,
// category, or search pages) that must be resolved to products before reviews can be read.
function partitionStartUrls(input) {
    const productUrls = [];
    const listingUrls = [];
    for (const startUrl of normalizeStartUrls(input)) {
        if (isProductPageUrl(startUrl)) productUrls.push(startUrl);
        else listingUrls.push(startUrl);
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
    const productCodeInput = getInputValue(input, 'product_code', 'productCode');
    const directProductCode = extractProductCode(productCodeInput);

    // The product code is an explicit override. When supplied, it is authoritative and the
    // startUrl field (including its schema default) must not leak into the run.
    if (directProductCode) {
        return [{ productUrl: VIATOR_HOME_URL, productCode: directProductCode }];
    }

    const { productUrls, listingUrls } = partitionStartUrls(input);
    const targets = productUrls
        .map((productUrl) => ({ productUrl: toSafeHref(productUrl), productCode: extractProductCode(productUrl) }))
        .filter((target) => target.productCode);

    if (targets.length) return targets;
    // A supplied product/listing URL that resolves to nothing is caller error and must not
    // silently fall back to the schema default product.
    if (productUrls.length || listingUrls.length) return [];

    // No search input at all: use the deliberate default that mirrors the schema default.
    const fallbackProductCode = extractProductCode(DEFAULT_START_URL);
    return fallbackProductCode
        ? [{ productUrl: DEFAULT_START_URL, productCode: fallbackProductCode }]
        : [];
}

// Find and parse the server-rendered `__PRELOADED_DATA__` JSON that every Viator page embeds.
function extractEmbeddedJson(html) {
    if (typeof html !== 'string' || !html) return null;
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
    for (const script of scripts) {
        if (!script.includes('__PRELOADED_DATA__') && !script.includes('productList')) continue;
        const start = script.indexOf('{');
        if (start === -1) continue;
        try {
            return JSON.parse(script.slice(start));
        } catch {
            // Fall through to the next candidate script.
        }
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
            const url = product?.url ? new URL(product.url, GRAPHQL_ORIGIN).href : null;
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
// positive when scanning page HTML.
function isBlockedHtml(status, html) {
    if (status === 403 || status === 429) return true;
    if (typeof html !== 'string') return false;
    return /geo\.captcha-delivery\.com|captcha-delivery\.com\/interstitial/i.test(html) && html.length < 20_000;
}

function createReviewQuery({ sortBy, rating, searchQuery }) {
    const includePart = RATING_VALUES.has(rating) ? ` includes: [RATING_${rating}]` : '';
    const searchPart = searchQuery ? ' searchQuery: $searchQuery' : '';

    return `
        query ViatorProductReviews($productCode: ID!, $limit: Int!, $offset: Int!${searchQuery ? ', $searchQuery: String!' : ''}) {
            reviewsDetailed(
                productCode: $productCode
                provider: VIATOR
                pagination: { limit: $limit, offset: $offset }
                sortBy: ${sortBy}
                ${includePart}
                excludes: [MACHINE_TRANSLATED]
                ${searchPart}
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
    if (Number.isFinite(retryAfterMillis)) return retryAfterMillis;
    return Math.min(4_000, 500 * 2 ** (attempt - 1));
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

async function createHttpSession(proxyConfiguration, browserProfile) {
    const proxySessionId = `vtr_${randomUUID().replaceAll('-', '')}`;
    const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl(proxySessionId) : undefined;
    const client = new Impit({
        browser: browserProfile,
        // Apify residential proxy can present its own TLS certificate; preserve the existing
        // behavior so proxy TLS interception does not fail the request.
        ignoreTlsErrors: true,
        timeout: REQUEST_TIMEOUT_MILLIS,
        ...(proxyUrl && { proxyUrl }),
    });

    return { client, proxyUrl, proxySessionId, browserProfile };
}

function sleep(millis) {
    return new Promise((resolve) => {
        setTimeout(resolve, millis);
    });
}

// Probe a single impit browser profile with a minimal, read-only GraphQL request.
async function probeBrowserProfile(proxyConfiguration, browserProfile, productCode, referer) {
    let session;
    try {
        session = await createHttpSession(proxyConfiguration, browserProfile);
    } catch {
        return false;
    }
    try {
        const data = await fetchGraphQL(
            session,
            {
                operationName: 'ViatorProductReviews',
                query: createReviewQuery({ sortBy: 'DATE', rating: null, searchQuery: '' }),
                variables: { productCode, limit: 1, offset: 0 },
            },
            referer,
        );
        return isRecord(getCaseInsensitiveField(data, 'reviewsDetailed'));
    } catch {
        return false;
    }
}

// Re-probe every shipped impit profile and return the ones the endpoint accepts. This is the
// self-healing step: it lets the actor recover when DataDome starts rejecting the known
// profiles or when impit adds a new accepted profile.
async function discoverBrowserProfiles(proxyConfiguration, knownProfiles, productCode, referer) {
    const known = new Set(knownProfiles);
    const accepted = [];
    for (const browserProfile of ALL_BROWSER_PROFILES) {
        if (known.has(browserProfile)) continue;
        if (await probeBrowserProfile(proxyConfiguration, browserProfile, productCode, referer)) {
            accepted.push(browserProfile);
            log.info(`Auto-heal: impit browser profile "${browserProfile}" is accepted by the endpoint.`);
        }
    }
    return accepted;
}

// Owns the impit client/profile for one product target: creates the initial session, rotates to
// the next accepted profile plus a fresh proxy session on a block, and escalates to full profile
// discovery when every known profile has been rejected.
function createSessionManager({ proxyConfiguration, productCode, referer }) {
    let profiles = [...PREFERRED_BROWSER_PROFILES];
    let profileIndex = 0;
    let discoveryRounds = 0;
    let session = null;

    const connect = async () => {
        session = await createHttpSession(proxyConfiguration, profiles[profileIndex]);
    };

    const refresh = async () => {
        session = await createHttpSession(proxyConfiguration, profiles[profileIndex]);
    };

    const rotate = async (label) => {
        profileIndex += 1;
        if (profileIndex >= profiles.length) {
            profileIndex = 0;
            if (discoveryRounds < MAX_PROFILE_DISCOVERY_ROUNDS) {
                discoveryRounds += 1;
                const discovered = await discoverBrowserProfiles(proxyConfiguration, profiles, productCode, referer);
                if (discovered.length) {
                    profiles = [...profiles, ...discovered];
                    profileIndex = profiles.length - discovered.length;
                }
            }
        }
        const browserProfile = profiles[profileIndex];
        log.warning(
            `${label} was blocked; rotating to impit browser profile "${browserProfile}" with a fresh proxy session.`,
        );
        session = await createHttpSession(proxyConfiguration, browserProfile);
    };

    return { connect, refresh, rotate, current: () => session };
}

// Load a Viator listing (destination, attraction, category, or search) page and return the
// products it links to. Uses the same accepted impit profiles as the GraphQL calls, rotating on
// a block. Returns an empty list when every profile fails.
async function fetchListingHtml(session, url) {
    const response = await session.client.fetch(url, {
        headers: { accept: 'text/html,application/xhtml+xml' },
        timeout: REQUEST_TIMEOUT_MILLIS,
    });
    const text = await response.text();
    return { status: response.status, text };
}

async function loadListingProducts(session, listingUrl) {
    const first = await fetchListingHtml(session, listingUrl);
    if (isBlockedHtml(first.status, first.text)) return null;

    const collected = [];
    const seen = new Set();
    const addAll = (products) => {
        for (const product of products) {
            if (!product.productCode || seen.has(product.productCode)) continue;
            seen.add(product.productCode);
            collected.push(product);
        }
    };
    addAll(extractProductsFromHtml(first.text));

    const template = extractEmbeddedJson(first.text)?.[PRELOADED_DATA_KEY]?.pageModel?.paginationURLTemplate;
    for (let page = 2; template && collected.length < MAX_LISTING_PRODUCTS && page <= MAX_LISTING_PAGES; page++) {
        const pageUrl = `${GRAPHQL_ORIGIN}${template.replace('{page}', String(page))}`;
        const next = await fetchListingHtml(session, pageUrl);
        if (isBlockedHtml(next.status, next.text)) break;
        const before = collected.length;
        addAll(extractProductsFromHtml(next.text));
        if (collected.length === before) break;
    }
    return collected;
}

async function resolveListingTargets(proxyConfiguration, listingUrl) {
    for (const browserProfile of PREFERRED_BROWSER_PROFILES) {
        let session;
        try {
            session = await createHttpSession(proxyConfiguration, browserProfile);
        } catch {
            continue;
        }
        try {
            const products = await loadListingProducts(session, listingUrl);
            if (products === null) {
                log.warning(`Listing page ${listingUrl} was blocked with profile "${browserProfile}".`);
                continue;
            }
            if (products.length) {
                log.info(`Resolved ${products.length} product(s) from listing page ${listingUrl}.`);
                return products.slice(0, MAX_LISTING_PRODUCTS);
            }
            log.warning(`Listing page ${listingUrl} contained no recognizable products.`);
            return [];
        } catch (error) {
            log.warning(`Listing request for ${listingUrl} failed with profile "${browserProfile}": ${error.message}`);
        }
    }
    return [];
}

async function fetchGraphQL(session, payload, referer) {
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
            timeout: REQUEST_TIMEOUT_MILLIS,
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
    const blocked = status === 403 || BLOCKED_BODY_PATTERN.test(text);
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        throw new RequestError(`GraphQL returned non-JSON response. HTTP ${status}.`, {
            status,
            blocked,
            retryable: blocked || RETRYABLE_STATUS_CODES.has(status),
            retryAfterMillis: parseRetryAfter(getHeaderValue(response.headers, 'retry-after')),
        });
    }

    if (!isRecord(data)) {
        throw new RequestError(`GraphQL returned a malformed JSON envelope. HTTP ${status}.`, {
            status,
            blocked,
            retryable: true,
            retryAfterMillis: parseRetryAfter(getHeaderValue(response.headers, 'retry-after')),
        });
    }

    const errors = getCaseInsensitiveField(data, 'errors');
    if (errors !== undefined && !Array.isArray(errors)) {
        throw new RequestError(`GraphQL returned a malformed errors payload. HTTP ${status}.`, {
            status,
            blocked,
            retryable: true,
            retryAfterMillis: parseRetryAfter(getHeaderValue(response.headers, 'retry-after')),
        });
    }
    if (!response.ok || (Array.isArray(errors) && errors.length)) {
        const message = Array.isArray(errors)
            ? errors.map((error) => getCaseInsensitiveField(error, 'message') || String(error)).join('; ')
            : `HTTP ${status}`;
        throw new RequestError(message, {
            status,
            blocked,
            retryable: blocked || RETRYABLE_STATUS_CODES.has(status),
            retryAfterMillis: parseRetryAfter(getHeaderValue(response.headers, 'retry-after')),
        });
    }

    const responseData = getCaseInsensitiveField(data, 'data');
    if (!isRecord(responseData)) {
        throw new RequestError('GraphQL returned an empty data payload.', {
            status,
            retryable: true,
        });
    }

    return responseData;
}

async function main() {
    const runtimeInput = (await Actor.getInput()) || {};
    const input = isRecord(runtimeInput) ? runtimeInput : {};
    const resultsWanted = normalizeNumber(getInputValue(input, 'results_wanted', 'resultsWanted'), 20, 1);
    const maxPages = normalizeNumber(getInputValue(input, 'max_pages', 'maxPages'), 5, 1);
    const sortBy = normalizeSortBy(getInputValue(input, 'sort_by', 'sortBy'));
    const ratingInput = getInputValue(input, 'rating');
    const rating = ratingInput === undefined || ratingInput === null || ratingInput === ''
        ? null
        : normalizeNumber(ratingInput, null, 1, 5);
    const searchQueryInput = getInputValue(input, 'search_query', 'searchQuery');
    const searchQuery = typeof searchQueryInput === 'string' ? searchQueryInput.trim() : '';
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

    const productTargets = buildProductTargets(input);
    if (!productTargets.length) {
        const { listingUrls } = partitionStartUrls(input);
        for (const listingUrl of listingUrls) {
            const resolved = await resolveListingTargets(proxyConfiguration, listingUrl);
            for (const link of resolved) {
                productTargets.push(link);
            }
        }
    }

    if (!productTargets.length) {
        throw new Error(
            'No Viator review target found. Provide a tour product URL like /tours/.../d511-3731COLOSSEUM, '
                + 'a product_code, or a destination/attraction page that lists tours.',
        );
    }

    log.info(
        `Start run | products=${productTargets.length} | target=${resultsWanted} | max_pages=${maxPages} | sort=${sortBy}`,
    );

    let totalSaved = 0;
    const seen = new Set();
    const reviewQuery = createReviewQuery({ sortBy, rating, searchQuery });
    const productQuery = createProductQuery();

    for (const target of productTargets) {
        if (totalSaved >= resultsWanted) break;

        const referer = target.productUrl.startsWith('http') ? target.productUrl : VIATOR_HOME_URL;
        let productTitle;
        let destinationName;

        const sessionManager = createSessionManager({
            proxyConfiguration,
            productCode: target.productCode,
            referer,
        });
        try {
            await sessionManager.connect();
        } catch (error) {
            log.warning(`Skipping product ${target.productCode}: could not create a session | ${error.message}`);
            continue;
        }

        const fetchWithRecovery = async (payload, label) => {
            let lastError;

            for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt++) {
                try {
                    return await fetchGraphQL(sessionManager.current(), payload, referer);
                } catch (error) {
                    lastError = error;
                    if (!error.retryable || attempt === MAX_REQUEST_ATTEMPTS) break;

                    // A confirmed block is a fingerprint/session problem. Rotate to the next
                    // accepted impit browser profile and a fresh proxy session.
                    if (error.blocked) {
                        await sessionManager.rotate(label);
                        continue;
                    }

                    const delayMillis = retryDelay(attempt, error.retryAfterMillis);
                    log.warning(
                        `${label} temporarily failed | attempt=${attempt}/${MAX_REQUEST_ATTEMPTS} | ${error.message}`,
                    );
                    await sleep(delayMillis);
                    await sessionManager.refresh();
                }
            }
            throw lastError;
        };

        try {
            const productData = await fetchWithRecovery(
                {
                    operationName: 'ViatorProductSummary',
                    query: productQuery,
                    variables: { productCode: target.productCode },
                },
                `Product summary for ${target.productCode}`,
            );
            const product = getCaseInsensitiveField(productData, 'product');
            const productTitleField = getCaseInsensitiveField(product, 'title');
            const primaryDestination = getCaseInsensitiveField(product, 'primaryDestination');
            productTitle =
                getCaseInsensitiveField(productTitleField, 'text') || getCaseInsensitiveField(product, 'canonicalName');
            destinationName = getCaseInsensitiveField(primaryDestination, 'name');
        } catch (error) {
            log.warning(`Product summary unavailable for ${target.productCode}: ${error.message}`);
        }

        const context = {
            productCode: target.productCode,
            productUrl: referer,
            productTitle,
            destinationName,
        };

        for (let page = 1; page <= maxPages && totalSaved < resultsWanted; page++) {
            const limit = Math.min(PAGE_SIZE, resultsWanted - totalSaved);
            const offset = (page - 1) * PAGE_SIZE;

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
                            ...(searchQuery && { searchQuery }),
                        },
                    },
                    `Reviews request for ${target.productCode}, page ${page}`,
                );
            } catch (error) {
                log.warning(`Reviews request skipped | product=${target.productCode} | page=${page} | ${error.message}`);
                break;
            }

            const reviewSet = getCaseInsensitiveField(data, 'reviewsDetailed');
            if (!isRecord(reviewSet)) {
                log.warning(`Reviews response missing reviewsDetailed | product=${target.productCode} | page=${page}`);
                break;
            }

            const reviews = getCaseInsensitiveField(reviewSet, 'reviews');
            if (!Array.isArray(reviews)) {
                log.warning(`Reviews response has malformed reviews | product=${target.productCode} | page=${page}`);
                break;
            }
            if (!reviews.length) {
                log.info(`No more reviews | product=${target.productCode} | page=${page}`);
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
                    `Skipped ${skippedReviews} malformed review item(s) | product=${target.productCode} | page=${page}`,
                );
            }

            if (mapped.length) {
                await Actor.pushData(mapped);
                totalSaved += mapped.length;
                log.info(`Saved ${mapped.length} reviews. Total: ${totalSaved}/${resultsWanted}`);
            }

            const totalReviewCount = normalizeNumber(
                getCaseInsensitiveField(reviewSet, 'totalReviewCount'),
                null,
                0,
            );
            const hasReportedTotal = totalReviewCount !== null && totalReviewCount > 0;
            const reachedReportedTotal = hasReportedTotal && offset + reviews.length >= totalReviewCount;
            if (reviews.length < limit && hasReportedTotal && !reachedReportedTotal) {
                log.warning(
                    `Short review page; continuing because more reviews were reported | product=${target.productCode} | page=${page} | received=${reviews.length} | requested=${limit} | reported_total=${totalReviewCount}`,
                );
            }
            const targetReached = totalSaved >= resultsWanted;
            const pageBudgetExhausted = page >= maxPages;
            if (
                (!hasReportedTotal && reviews.length < limit) ||
                (reachedReportedTotal && (targetReached || pageBudgetExhausted))
            ) {
                break;
            }
        }
    }

    if (totalSaved === 0) {
        throw new Error(
            'No reviews were extracted. Confirm the Viator URL points to a tour product page or a listing '
                + 'page with bookable products, and that the run uses a working proxy.',
        );
    }

    log.info(`Done | saved=${totalSaved}`);
}

export {
    buildProductTargets,
    extractEmbeddedJson,
    extractProductCode,
    extractProductsFromHtml,
    normalizeNumber,
    normalizeSortBy,
    normalizeStartUrls,
    partitionStartUrls,
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href) {
    try {
        await main();
        await Actor.exit();
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await Actor.fail(message);
    }
}
