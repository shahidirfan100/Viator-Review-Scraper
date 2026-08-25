import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Actor, log } from 'apify';
import { Impit } from 'impit';
import { chromium } from 'patchright';
import { CookieJar } from 'tough-cookie';

const GRAPHQL_ENDPOINT = 'https://www.viator.com/graphql/';
const VIATOR_HOME_URL = 'https://www.viator.com/';
const PAGE_SIZE = 50;
const REQUEST_TIMEOUT_MILLIS = 45_000;
const BROWSER_NAVIGATION_TIMEOUT_MILLIS = 45_000;
const BROWSER_CHALLENGE_WAIT_MILLIS = 12_000;
const BROWSER_VIEWPORT = { width: 1920, height: 1080, deviceScaleFactor: 1 };
const MAX_REQUEST_ATTEMPTS = 3;
const MAX_BROWSER_SESSION_ATTEMPTS = 2;
const SORT_VALUES = new Set(['DATE', 'RATING', 'BEST_MATCH', 'HELPFUL_VOTES', 'ML_SORTED']);
const RATING_VALUES = new Set([1, 2, 3, 4, 5]);
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);
const BLOCKED_BODY_PATTERN =
    /captcha-delivery|datadome|access denied|pardon our interruption|verify (?:that )?you are human/i;
const ACTIVE_BROWSER_CONTEXTS = new Set();
const GRAPHQL_URL = new URL(GRAPHQL_ENDPOINT);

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

function isGraphQLRequestUrl(value) {
    try {
        const url = new URL(value);
        return (
            url.origin.toLowerCase() === GRAPHQL_URL.origin.toLowerCase() &&
            url.pathname.replace(/\/+$/, '').toLowerCase() === GRAPHQL_URL.pathname.replace(/\/+$/, '').toLowerCase()
        );
    } catch {
        return false;
    }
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

function isTransientNetworkError(error, seen = new Set()) {
    if (!error || seen.has(error)) return false;
    seen.add(error);

    const code = String(error.code || '').toUpperCase();
    const message = String(error.message || error).toLowerCase();
    if (
        [
            'ABORT_ERR',
            'ECONNABORTED',
            'ECONNREFUSED',
            'ECONNRESET',
            'EAI_AGAIN',
            'ENETDOWN',
            'ENETUNREACH',
            'ETIMEDOUT',
            'UND_ERR_CONNECT_TIMEOUT',
            'UND_ERR_HEADERS_TIMEOUT',
            'UND_ERR_SOCKET',
        ].includes(code) ||
        /(?:fetch failed|network|socket|timeout|timed out|temporarily unavailable|connection reset|connection refused)/i.test(
            message,
        )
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

function createSessionHeaders() {
    return {
        visitId: randomUUID(),
        persistentCookieId: randomUUID(),
        visitorRef: `VIS-${randomUUID()}`,
    };
}

async function createHttpSession(proxyConfiguration) {
    const proxySessionId = `vtr_${randomUUID().replaceAll('-', '')}`;
    const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl(proxySessionId) : undefined;
    const cookieJar = new CookieJar();
    const headers = createSessionHeaders();
    await cookieJar.setCookie(
        `x-viator-tapersistentcookie=${headers.persistentCookieId}; Domain=www.viator.com; Path=/`,
        VIATOR_HOME_URL,
    );
    const client = new Impit({
        browser: 'chrome',
        cookieJar,
        ignoreTlsErrors: true,
        timeout: REQUEST_TIMEOUT_MILLIS,
        ...(proxyUrl && { proxyUrl }),
    });

    return {
        client,
        cookieJar,
        headers,
        browserHeaders: {},
        browserBacked: false,
        browserContext: null,
        proxyUrl,
        proxySessionId,
    };
}

function toPatchrightProxy(proxyUrl) {
    if (!proxyUrl) return undefined;
    const parsed = new URL(proxyUrl);
    return {
        server: `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`,
        ...(parsed.username && { username: decodeURIComponent(parsed.username) }),
        ...(parsed.password && { password: decodeURIComponent(parsed.password) }),
    };
}

function selectBrowserHeaders(headers) {
    const selected = {};
    for (const [name, value] of Object.entries(headers || {})) {
        const key = name.toLowerCase();
        if (
            [
                'accept',
                'accept-language',
                'apollographql-client-name',
                'referer',
                'sec-ch-ua',
                'sec-ch-ua-mobile',
                'sec-ch-ua-platform',
                'user-agent',
                'x-datadome-clientid',
            ].includes(key) ||
            key.startsWith('viator-')
        ) {
            selected[key] = value;
        }
    }
    return selected;
}

async function copyBrowserCookies(context, cookieJar) {
    const cookies = await context.cookies(['https://www.viator.com/']);
    for (const cookie of cookies) {
        const attributes = [
            `${cookie.name}=${cookie.value}`,
            `Domain=${cookie.domain}`,
            `Path=${cookie.path || '/'}`,
            ...(cookie.secure ? ['Secure'] : []),
        ];
        await cookieJar.setCookie(attributes.join('; '), 'https://www.viator.com/');
    }
}

async function closeSession(session) {
    if (session?.browserContext) {
        ACTIVE_BROWSER_CONTEXTS.delete(session.browserContext);
        await session.browserContext.close().catch(() => {});
    }
    const expectedPrefix = join(tmpdir(), 'viator-patchright-');
    if (session?.userDataDir?.startsWith(expectedPrefix)) {
        await rm(session.userDataDir, { recursive: true, force: true }).catch(() => {});
    }
}

async function closeAllBrowserContexts() {
    await Promise.all([...ACTIVE_BROWSER_CONTEXTS].map((context) => context.close().catch(() => {})));
    ACTIVE_BROWSER_CONTEXTS.clear();
}

async function humanizePage(page) {
    const { width, height } = BROWSER_VIEWPORT;
    for (let i = 0; i < 3; i++) {
        await page.mouse
            .move(
                Math.floor(Math.random() * width * 0.8) + Math.floor(width * 0.1),
                Math.floor(Math.random() * height * 0.8) + Math.floor(height * 0.1),
                { steps: 8 + Math.floor(Math.random() * 12) },
            )
            .catch(() => {});
        await page.waitForTimeout(120 + Math.floor(Math.random() * 450));
    }
    await page.mouse.wheel(0, 250 + Math.floor(Math.random() * 500)).catch(() => {});
    await page.waitForTimeout(250 + Math.floor(Math.random() * 600));
}

async function createBrowserBackedSession(proxyConfiguration, referer, productCode) {
    const session = await createHttpSession(proxyConfiguration);
    const userDataDir = await mkdtemp(join(tmpdir(), 'viator-patchright-'));
    const browserContext = await chromium.launchPersistentContext(userDataDir, {
        channel: 'chrome',
        headless: false,
        viewport: BROWSER_VIEWPORT,
        ...(session.proxyUrl && { proxy: toPatchrightProxy(session.proxyUrl) }),
    });
    ACTIVE_BROWSER_CONTEXTS.add(browserContext);
    session.browserContext = browserContext;
    session.userDataDir = userDataDir;

    const pages = browserContext.pages();
    const page = pages[0] || (await browserContext.newPage());
    let capturedHeaders;
    let graphQLResponseStatus;
    let graphQLSucceeded = false;
    let resolveSuccessfulGraphQL;
    const successfulGraphQLPromise = new Promise((resolve) => {
        resolveSuccessfulGraphQL = resolve;
    });

    page.on('request', (request) => {
        if (request.method() !== 'POST' || !isGraphQLRequestUrl(request.url())) return;
        try {
            // Capture synchronously while the request is live so closing the
            // browser after the final page cannot produce a late warning.
            capturedHeaders = request.headers();
        } catch (error) {
            log.warning(`Could not capture live GraphQL headers: ${error.message}`);
        }
    });

    page.on('response', (response) => {
        if (!isGraphQLRequestUrl(response.url()) || response.request().method() !== 'POST') return;
        graphQLResponseStatus = response.status();
        if (response.status() >= 200 && response.status() < 300) {
            graphQLSucceeded = true;
            resolveSuccessfulGraphQL();
        }
    });

    try {
        const response = await page.goto(referer, {
            // Viator's GraphQL request continues after DOMContentLoaded. Waiting
            // for the full load event can stall on blocked third-party resources.
            waitUntil: 'domcontentloaded',
            timeout: BROWSER_NAVIGATION_TIMEOUT_MILLIS,
        });

        const blockedInterstitial = await page
            .evaluate(() => {
                const text = document.body?.innerText?.slice(0, 2_000) || '';
                return (
                    Boolean(
                        document.querySelector('iframe[title*="DataDome"], script[src*="captcha-delivery"]'),
                    ) || /captcha|access denied|verify (?:that )?you are human/i.test(text)
                );
            })
            .catch(() => false);

        await humanizePage(page);

        await Promise.race([successfulGraphQLPromise, page.waitForTimeout(BROWSER_CHALLENGE_WAIT_MILLIS)]);

        let inPageResult;
        if (!graphQLSucceeded) {
            inPageResult = await page
                .evaluate(
                    async ({ endpoint, payload }) => {
                        try {
                            const resp = await fetch(endpoint, {
                                method: 'POST',
                                credentials: 'same-origin',
                                headers: {
                                    'content-type': 'application/json',
                                    'apollographql-client-name': 'com.viator.orion-browser-prod',
                                },
                                body: JSON.stringify(payload),
                            });
                            const headers = {};
                            resp.headers.forEach((value, key) => {
                                headers[key] = value;
                            });
                            return { status: resp.status, headers };
                        } catch (error) {
                            return { status: 0, error: String(error) };
                        }
                    },
                    {
                        endpoint: GRAPHQL_ENDPOINT,
                        payload: {
                            operationName: 'ViatorProductSummary',
                            query: createProductQuery(),
                            variables: { productCode: productCode || '' },
                        },
                    },
                )
                .catch(() => null);
            if (inPageResult && inPageResult.status >= 200 && inPageResult.status < 300) {
                graphQLSucceeded = true;
                graphQLResponseStatus = inPageResult.status;
                if (!capturedHeaders) capturedHeaders = inPageResult.headers;
            }
        }

        if (!response || !graphQLSucceeded) {
            throw new RequestError(
                `Patchright bootstrap returned HTTP ${response?.status() || 'unknown'}${
                    graphQLResponseStatus ? `; GraphQL HTTP ${graphQLResponseStatus}` : ''
                }${blockedInterstitial ? ' (anti-bot interstitial)' : ''}`,
                {
                    status: response?.status(),
                    blocked: blockedInterstitial || response?.status() === 403 || graphQLResponseStatus === 403,
                    retryable: true,
                },
            );
        }

        await copyBrowserCookies(browserContext, session.cookieJar);
        session.browserHeaders = selectBrowserHeaders(capturedHeaders);
        session.browserBacked = true;
        session.referer = page.url();

        const cookieString = await session.cookieJar.getCookieString('https://www.viator.com/');
        const persistentCookieId = cookieString.match(/(?:^|;\s*)x-viator-tapersistentcookie=([^;]+)/i)?.[1];
        if (persistentCookieId) session.headers.persistentCookieId = persistentCookieId;

        log.info(`Patchright session established${capturedHeaders ? ' with live GraphQL headers' : ''}.`);
        return session;
    } catch (error) {
        await closeSession(session);
        throw toRequestError(error, 'Patchright bootstrap failed.');
    }
}

async function getDataDomeClientId(cookieJar) {
    const cookieString = await cookieJar.getCookieString(GRAPHQL_ENDPOINT);
    return cookieString.match(/(?:^|;\s*)datadome=([^;]+)/i)?.[1];
}

async function fetchGraphQL(session, payload, referer) {
    const dataDomeClientId = await getDataDomeClientId(session.cookieJar);
    const browserHeaders = {
        accept: '*/*',
        'accept-language': 'en',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
        'viator-currency': 'USD',
        'viator-device': 'DESKTOP',
        'viator-is-bot': 'false',
        'viator-persistent-cookie-id': session.headers.persistentCookieId,
        'viator-platform': 'WEB',
        'viator-pos': 'WEB',
        'viator-visit-id': session.headers.visitId,
        'viator-visitor-ref': session.headers.visitorRef,
        ...(dataDomeClientId && { 'x-datadome-clientid': dataDomeClientId }),
        ...(session.browserBacked ? session.browserHeaders : {}),
    };
    let response;
    try {
        response = await session.client.fetch(GRAPHQL_ENDPOINT, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                referer: session.referer || referer,
                'apollographql-client-name': 'com.viator.orion-browser-prod',
                ...browserHeaders,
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

async function establishBrowserSession(proxyConfiguration, referer, productCode) {
    const attempts = proxyConfiguration ? MAX_BROWSER_SESSION_ATTEMPTS : 1;
    let lastError;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            return await createBrowserBackedSession(proxyConfiguration, referer, productCode);
        } catch (error) {
            lastError = error;
            if (!error.retryable || attempt === attempts) break;
            const delayMillis = retryDelay(attempt, error.retryAfterMillis);
            log.warning(
                `Patchright session failed; rotating proxy session | attempt=${attempt}/${attempts} | ${error.message}`,
            );
            await new Promise((resolve) => {
                setTimeout(resolve, delayMillis);
            });
        }
    }

    throw new Error(`Unable to establish a Patchright Viator session. ${lastError?.message || 'Unknown error.'}`, {
        cause: lastError,
    });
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
        let session;
        let browserStartupFailed = false;
        try {
            // Start with the verified desktop browser flow so the first GraphQL
            // request has the product-page cookies and live browser headers.
            session = await establishBrowserSession(proxyConfiguration, referer, target.productCode);
        } catch (error) {
            browserStartupFailed = true;
            log.warning(
                `Patchright startup unavailable for ${target.productCode}: ${error.message}. Falling back to direct HTTP.`,
            );
            try {
                session = await createHttpSession(proxyConfiguration);
            } catch (httpError) {
                log.warning(`Skipping product ${target.productCode}: could not create a session | ${httpError.message}`);
                continue;
            }
        }

        const rotateToBrowserSession = async (label) => {
            await closeSession(session);
            try {
                session = await establishBrowserSession(proxyConfiguration, referer, target.productCode);
            } catch (recoveryError) {
                log.warning(
                    `${label} browser recovery failed | ${recoveryError.message}. Retrying the API with a fresh proxy session.`,
                );
                session = await createHttpSession(proxyConfiguration);
            }
        };

        const fetchWithRecovery = async (payload, label, allowBrowserFallback = true) => {
            let lastError;
            let browserFallbackUsed = browserStartupFailed;

            for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt++) {
                try {
                    return await fetchGraphQL(session, payload, referer);
                } catch (error) {
                    lastError = error;
                    if (!error.retryable || attempt === MAX_REQUEST_ATTEMPTS) break;

                    // A confirmed block is a session-reputation problem, not a reason
                    // to hammer the same HTTP endpoint. Escalate once to the verified
                    // desktop browser flow and transfer its live session state.
                    if (error.blocked && allowBrowserFallback && !browserFallbackUsed && !session.browserBacked) {
                        browserFallbackUsed = true;
                        log.warning(`${label} was blocked; switching to a live desktop browser session.`);
                        await rotateToBrowserSession(label);
                        continue;
                    }

                    const delayMillis = retryDelay(attempt, error.retryAfterMillis);
                    log.warning(
                        `${label} temporarily failed | attempt=${attempt}/${MAX_REQUEST_ATTEMPTS} | ${error.message}`,
                    );
                    await new Promise((resolve) => {
                        setTimeout(resolve, delayMillis);
                    });

                    // Keep retrying a browser-backed session with its cookies and
                    // captured headers. For HTTP-only retries, use a fresh session.
                    if (!session.browserBacked) {
                        await closeSession(session);
                        session = await createHttpSession(proxyConfiguration);
                    }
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
                true,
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

        try {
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
                    log.warning(
                        `Reviews request skipped | product=${target.productCode} | page=${page} | ${error.message}`,
                    );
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
        } finally {
            await closeSession(session);
        }
    }

    log.info(`Done | saved=${totalSaved}`);
}

export { buildProductTargets, extractProductCode, normalizeNumber, normalizeSortBy, normalizeStartUrls };

if (process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href) {
    try {
        await main();
        await closeAllBrowserContexts();
        await Actor.exit();
    } catch (error) {
        await closeAllBrowserContexts();
        const message = error instanceof Error ? error.message : String(error);
        await Actor.fail(message);
    }
}
