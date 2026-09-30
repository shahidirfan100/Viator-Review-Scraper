import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Actor, log } from 'apify';
import { Impit } from 'impit';

const GRAPHQL_ENDPOINT = 'https://www.viator.com/graphql/';
const VIATOR_HOME_URL = 'https://www.viator.com/';
const PAGE_SIZE = 50;
const REQUEST_TIMEOUT_MILLIS = 45_000;
const MAX_REQUEST_ATTEMPTS = 3;
const SORT_VALUES = new Set(['DATE', 'RATING', 'BEST_MATCH', 'HELPFUL_VOTES', 'ML_SORTED']);
const RATING_VALUES = new Set([1, 2, 3, 4, 5]);
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);
const BLOCKED_BODY_PATTERN =
    /captcha-delivery|datadome|access denied|pardon our interruption|verify (?:that )?you are human/i;

// Direct testing against www.viator.com/graphql/ (2026-09-30) showed DataDome accepts the impit
// Firefox 128 and iOS 18 TLS/header profiles while it rejects every Chrome profile and the newer
// Firefox 133/135/144 profiles with HTTP 403. Rotate between the two accepted profiles on a block.
const IMPIT_BROWSER_PROFILES = ['firefox128', 'ios18'];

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

function extractProductCode(value) {
    if (!value) return null;
    const text = String(value).trim();
    if (/^[A-Z0-9_-]{4,}$/i.test(text) && !/^https?:\/\//i.test(text)) return text.toUpperCase();

    let url;
    try {
        url = new URL(text);
    } catch {
        return null;
    }
    if (!/(^|\.)viator\.com$/i.test(url.hostname)) return null;

    let queryCode;
    for (const [key, candidate] of url.searchParams.entries()) {
        if (['productcode', 'product_code'].includes(key.toLowerCase())) {
            queryCode = candidate;
            break;
        }
    }
    if (queryCode) return queryCode.trim().toUpperCase();

    const pathMatch = url.pathname.match(/\/d\d+-([^/?#]+)/i);
    if (pathMatch) {
        let pathCode = pathMatch[1];
        try {
            pathCode = decodeURIComponent(pathCode);
        } catch {
            // Keep the raw path segment; validation below will reject unsafe values.
        }
        pathCode = pathCode.trim();
        return /^[A-Z0-9_-]{4,}$/i.test(pathCode) ? pathCode.toUpperCase() : null;
    }

    const lastSegment = url.pathname.split('/').filter(Boolean).pop();
    if (lastSegment && /^[A-Z0-9_-]{4,}$/i.test(lastSegment)) return lastSegment.toUpperCase();

    return null;
}

function buildProductTargets(input) {
    const productCodeInput = getInputValue(input, 'product_code', 'productCode');
    const directProductCode = extractProductCode(productCodeInput);
    const startUrls = normalizeStartUrls(input);
    const productTargets = startUrls
        .map((productUrl) => {
            const urlProductCode = extractProductCode(productUrl);
            return {
                productUrl: urlProductCode
                    ? (() => {
                        try {
                            return new URL(productUrl).href;
                        } catch {
                            return VIATOR_HOME_URL;
                        }
                    })()
                    : VIATOR_HOME_URL,
                productCode: directProductCode || urlProductCode,
            };
        })
        .filter((target) => target.productCode);

    if (!productTargets.length && directProductCode) {
        productTargets.push({ productUrl: VIATOR_HOME_URL, productCode: directProductCode });
    }
    return productTargets;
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

async function fetchGraphQL(session, payload, referer) {
    let response;
    try {
        response = await session.client.fetch(GRAPHQL_ENDPOINT, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'apollographql-client-name': 'com.viator.orion-browser-prod',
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
    let input = isRecord(runtimeInput) ? runtimeInput : {};
    if (!Actor.isAtHome() && Object.keys(runtimeInput).length === 0) {
        try {
            const localInput = JSON.parse(await readFile('INPUT.json', 'utf8'));
            input = isRecord(localInput) ? localInput : {};
        } catch {
            input = {};
        }
    }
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

    const productTargets = buildProductTargets(input);

    if (!productTargets.length) {
        throw new Error(
            'No valid Viator product code found. Provide a Viator product URL like /d511-3731COLOSSEUM or a product_code.',
        );
    }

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
        let profileIndex = 0;
        let session;
        try {
            session = await createHttpSession(proxyConfiguration, IMPIT_BROWSER_PROFILES[profileIndex]);
        } catch (error) {
            log.warning(`Skipping product ${target.productCode}: could not create a session | ${error.message}`);
            continue;
        }

        const rotateSession = async (label) => {
            profileIndex = (profileIndex + 1) % IMPIT_BROWSER_PROFILES.length;
            const nextProfile = IMPIT_BROWSER_PROFILES[profileIndex];
            log.warning(
                `${label} was blocked; rotating to impit browser profile "${nextProfile}" with a fresh proxy session.`,
            );
            session = await createHttpSession(proxyConfiguration, nextProfile);
        };

        const fetchWithRecovery = async (payload, label) => {
            let lastError;

            for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt++) {
                try {
                    return await fetchGraphQL(session, payload, referer);
                } catch (error) {
                    lastError = error;
                    if (!error.retryable || attempt === MAX_REQUEST_ATTEMPTS) break;

                    // A confirmed block is a fingerprint/session problem. Rotate to the next
                    // accepted impit browser profile and a fresh proxy session.
                    if (error.blocked) {
                        await rotateSession(label);
                        continue;
                    }

                    const delayMillis = retryDelay(attempt, error.retryAfterMillis);
                    log.warning(
                        `${label} temporarily failed | attempt=${attempt}/${MAX_REQUEST_ATTEMPTS} | ${error.message}`,
                    );
                    await new Promise((resolve) => {
                        setTimeout(resolve, delayMillis);
                    });
                    session = await createHttpSession(proxyConfiguration, IMPIT_BROWSER_PROFILES[profileIndex]);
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

    log.info(`Done | saved=${totalSaved}`);
}

export { buildProductTargets, extractProductCode, normalizeNumber, normalizeSortBy, normalizeStartUrls };

if (process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href) {
    try {
        await main();
        await Actor.exit();
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await Actor.fail(message);
    }
}
