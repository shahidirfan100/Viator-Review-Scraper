import { readFile } from 'node:fs/promises';

import { Actor, log } from 'apify';
import { Impit } from 'impit';

const GRAPHQL_ENDPOINT = 'https://www.viator.com/graphql/';
const DEFAULT_START_URL = 'https://www.viator.com/tours/Rome/Colosseum-and-Ancient-Rome-Tour-with-Roman-Forum-and-Palatine-Hill/d511-3731COLOSSEUM';
const PAGE_SIZE = 50;
const SORT_VALUES = new Set(['DATE', 'RATING', 'BEST_MATCH', 'HELPFUL_VOTES', 'ML_SORTED']);
const RATING_VALUES = new Set([1, 2, 3, 4, 5]);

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

function normalizeNumber(value, fallback, min, max = Number.MAX_SAFE_INTEGER) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(number)));
}

function normalizeSortBy(value) {
    const sortBy = String(value || 'DATE').trim().toUpperCase();
    return SORT_VALUES.has(sortBy) ? sortBy : 'DATE';
}

function normalizeStartUrls(input) {
    const urls = [];
    const add = (value) => {
        if (!value) return;
        if (typeof value === 'string') urls.push(value);
        else if (typeof value.url === 'string') urls.push(value.url);
    };

    if (Array.isArray(input.startUrls)) input.startUrls.forEach(add);
    add(input.startUrl);
    add(input.url);
    add(input.productUrl);
    add(input.start_url);

    return urls.length ? urls : [DEFAULT_START_URL];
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

    const queryCode = url.searchParams.get('productCode') || url.searchParams.get('product_code');
    if (queryCode) return queryCode.trim().toUpperCase();

    const pathMatch = url.pathname.match(/\/d\d+-([^/?#]+)/i);
    if (pathMatch) return decodeURIComponent(pathMatch[1]).trim().toUpperCase();

    const lastSegment = url.pathname.split('/').filter(Boolean).pop();
    if (lastSegment && /^[A-Z0-9_-]{4,}$/i.test(lastSegment)) return lastSegment.toUpperCase();

    return null;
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
    if (!photo) return null;
    return removeEmptyValues({
        thumbnail_url: photo.mobile?.url,
        thumbnail_width: photo.mobile?.width,
        thumbnail_height: photo.mobile?.height,
        full_size_url: photo.desktop?.url,
        full_size_width: photo.desktop?.width,
        full_size_height: photo.desktop?.height,
    });
}

function mapReview(review, context) {
    const photos = review.photos?.photos?.map(mapPhoto).filter(Boolean) || [];
    return removeEmptyValues({
        product_code: context.productCode,
        product_url: context.productUrl,
        product_title: context.productTitle,
        destination_name: context.destinationName,
        review_id: review.id,
        review_title: review.title?.text,
        review_text: review.reviewBody?.text,
        review_language: review.reviewBody?.locale,
        rating: review.rating,
        published_date: review.published,
        reviewer_name: review.reviewer?.username,
        reviewer_id: review.reviewer?.userIdentifierValue,
        helpful_votes: review.helpfulVotes,
        party_type: review.partyType,
        is_provided_by_tripadvisor: review.isProvidedByTripadvisor,
        machine_translated: review.machineTranslated,
        photo_count: review.photos?.count,
        photos,
        owner_response: review.ownerResponse
            ? removeEmptyValues({
                response_id: review.ownerResponse.id,
                response_title: review.ownerResponse.title?.text,
                response_text: review.ownerResponse.reviewBody?.text,
                response_language: review.ownerResponse.reviewBody?.locale,
                response_date: review.ownerResponse.published,
                responder_name: review.ownerResponse.reviewer?.username,
                responder_id: review.ownerResponse.reviewer?.userIdentifierValue,
            })
            : null,
    });
}

async function fetchGraphQL(client, payload, referer) {
    const response = await client.fetch(GRAPHQL_ENDPOINT, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            referer,
            'apollographql-client-name': 'com.viator.orion-browser-prod',
        },
        body: JSON.stringify(payload),
    });

    const text = await response.text();
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        throw new Error(`GraphQL returned non-JSON response. HTTP ${response.status}.`);
    }

    if (!response.ok || data.errors?.length) {
        const message = data.errors?.map((error) => error.message).join('; ') || `HTTP ${response.status}`;
        throw new Error(message);
    }

    return data.data;
}

async function main() {
    const runtimeInput = (await Actor.getInput()) || {};
    let input = runtimeInput;
    if (!Actor.isAtHome() && Object.keys(runtimeInput).length === 0) {
        try {
            input = JSON.parse(await readFile('INPUT.json', 'utf8'));
        } catch {
            input = {};
        }
    }
    const startUrls = normalizeStartUrls(input);
    const resultsWanted = normalizeNumber(input.results_wanted ?? input.resultsWanted, 20, 1);
    const maxPages = normalizeNumber(input.max_pages ?? input.maxPages, 5, 1);
    const sortBy = normalizeSortBy(input.sort_by ?? input.sortBy);
    const rating = input.rating ? normalizeNumber(input.rating, null, 1, 5) : null;
    const searchQuery = String(input.search_query ?? input.searchQuery ?? '').trim();
    const proxyConfigurationInput = input.proxyConfiguration;

    const productCodeInput = input.product_code ?? input.productCode;
    const productTargets = startUrls
        .map((productUrl) => ({ productUrl, productCode: extractProductCode(productCodeInput || productUrl) }))
        .filter((target) => target.productCode);

    if (!productTargets.length) {
        throw new Error('No valid Viator product code found. Provide a Viator product URL like /d511-3731COLOSSEUM or a product_code.');
    }

    const shouldUseProxy = Boolean(proxyConfigurationInput?.useApifyProxy)
        || (Array.isArray(proxyConfigurationInput?.proxyUrls) && proxyConfigurationInput.proxyUrls.length > 0);
    const proxyConfiguration = shouldUseProxy && (Actor.isAtHome() || proxyConfigurationInput?.proxyUrls?.length)
        ? await Actor.createProxyConfiguration({ ...proxyConfigurationInput })
        : null;
    if (shouldUseProxy && !proxyConfiguration) {
        log.info('Local run: skipping Apify Proxy because the actor is not running on Apify.');
    }
    const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl() : undefined;
    const client = new Impit({
        browser: 'chrome',
        ignoreTlsErrors: true,
        ...(proxyUrl && { proxyUrl }),
    });

    log.info(`Start run | products=${productTargets.length} | target=${resultsWanted} | max_pages=${maxPages} | sort=${sortBy}`);

    let totalSaved = 0;
    const seen = new Set();
    const reviewQuery = createReviewQuery({ sortBy, rating, searchQuery });
    const productQuery = createProductQuery();

    for (const target of productTargets) {
        if (totalSaved >= resultsWanted) break;

        const referer = target.productUrl.startsWith('http') ? target.productUrl : DEFAULT_START_URL;
        let productTitle;
        let destinationName;

        try {
            const productData = await fetchGraphQL(client, {
                query: productQuery,
                variables: { productCode: target.productCode },
            }, referer);
            const { product } = productData;
            productTitle = product?.title?.text || product?.canonicalName;
            destinationName = product?.primaryDestination?.name;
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
                data = await fetchGraphQL(client, {
                    query: reviewQuery,
                    variables: {
                        productCode: target.productCode,
                        limit,
                        offset,
                        ...(searchQuery && { searchQuery }),
                    },
                }, referer);
            } catch (error) {
                log.warning(`Reviews request failed | product=${target.productCode} | page=${page} | ${error.message}`);
                break;
            }

            const reviewSet = data.reviewsDetailed;
            const reviews = reviewSet?.reviews || [];
            if (!reviews.length) {
                log.info(`No more reviews | product=${target.productCode} | page=${page}`);
                break;
            }

            const mapped = reviews
                .map((review) => mapReview(review, context))
                .filter((review) => {
                    const key = `${review.product_code}:${review.review_id}`;
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                });

            if (mapped.length) {
                await Actor.pushData(mapped);
                totalSaved += mapped.length;
                log.info(`Saved ${mapped.length} reviews. Total: ${totalSaved}/${resultsWanted}`);
            }

            if (reviews.length < limit || offset + reviews.length >= (reviewSet.totalReviewCount || 0)) break;
        }
    }

    log.info(`Done | saved=${totalSaved}`);
}

try {
    await main();
} finally {
    await Actor.exit();
}
