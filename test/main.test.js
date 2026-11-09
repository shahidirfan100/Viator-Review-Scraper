import assert from 'node:assert/strict';
import test from 'node:test';

import {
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
} from '../src/main.js';

const PRODUCT_URL =
    'https://www.viator.com/tours/Rome/Colosseum-and-Ancient-Rome-Tour-with-Roman-Forum-and-Palatine-Hill/d511-3731COLOSSEUM';
const ATTRACTION_URL = 'https://www.viator.com/Venice-attractions/St-Marks-Basilica/d522-a758';
const DESTINATION_URL = 'https://www.viator.com/Venice/d522-ttd';

test('extractProductCode recognizes product URLs and rejects listing URLs', () => {
    assert.equal(extractProductCode(PRODUCT_URL), '3731COLOSSEUM');
    assert.equal(extractProductCode(PRODUCT_URL.toLowerCase()), '3731COLOSSEUM');
    assert.equal(extractProductCode('6700P15'), '6700P15');
    assert.equal(extractProductCode('https://www.viator.com/tours/Rome/foo/d511-6700P15'), '6700P15');
    assert.equal(extractProductCode(`${PRODUCT_URL}?productCode=a1`), '3731COLOSSEUM');
    assert.equal(extractProductCode('https://www.viator.com/tours/Rome/foo?productCode=9999ABC'), '9999ABC');
    assert.equal(extractProductCode(ATTRACTION_URL), null);
    assert.equal(extractProductCode(DESTINATION_URL), null);
    assert.equal(extractProductCode('https://example.com/tours/Rome/foo/d511-3731COLOSSEUM'), null);
    assert.equal(extractProductCode('not a url'), null);
    assert.equal(extractProductCode(''), null);
});

test('partitionStartUrls separates products from listings', () => {
    assert.deepEqual(partitionStartUrls({ startUrl: PRODUCT_URL }), {
        productUrls: [PRODUCT_URL],
        listingUrls: [],
    });
    assert.deepEqual(partitionStartUrls({ startUrl: ATTRACTION_URL }), {
        productUrls: [],
        listingUrls: [ATTRACTION_URL],
    });

    const bareTours = 'https://www.viator.com/tours/Rome';
    assert.deepEqual(partitionStartUrls({ startUrl: bareTours }), {
        productUrls: [],
        listingUrls: [bareTours],
    });
    assert.deepEqual(partitionStartUrls({ startUrl: 'https://example.com/tours/Rome/d511-3731COLOSSEUM' }), {
        productUrls: [],
        listingUrls: [],
    });
    assert.deepEqual(partitionStartUrls({}), { productUrls: [], listingUrls: [] });
});

test('normalizeStartUrls accepts the documented URL shapes', () => {
    const urls = normalizeStartUrls({
        startUrls: [PRODUCT_URL, { url: DESTINATION_URL }, '', null],
        url: '  ',
        productUrl: ATTRACTION_URL,
        start_url: ' https://www.viator.com/Venice/d522-ttd ',
    });
    assert.deepEqual(urls, [PRODUCT_URL, DESTINATION_URL, ATTRACTION_URL, 'https://www.viator.com/Venice/d522-ttd']);
});

test('buildProductTargets deduplicates products and keeps the default fallback', () => {
    const targets = buildProductTargets({ startUrls: [PRODUCT_URL, PRODUCT_URL] });
    assert.deepEqual(targets, [{ productUrl: PRODUCT_URL, productCode: '3731COLOSSEUM' }]);

    assert.deepEqual(buildProductTargets({}), [
        { productUrl: PRODUCT_URL, productCode: '3731COLOSSEUM' },
    ]);
    assert.deepEqual(buildProductTargets({ startUrl: ATTRACTION_URL }), []);
    assert.deepEqual(buildProductTargets({ startUrl: 'https://example.com/tours/Rome/d511-3731COLOSSEUM' }), []);
});

test('extractEmbeddedJson parses the preloaded state blob', () => {
    const html = `<html><body><script>window.__PRELOADED_DATA__ = {"__PRELOADED_DATA__":{"pageModel":{"productList":{"products":[{"code":"3731COLOSSEUM"}]}}}};</script></body></html>`;
    const parsed = extractEmbeddedJson(html);
    // eslint-disable-next-line no-underscore-dangle -- field name is part of Viator's payload.
    assert.equal(parsed.__PRELOADED_DATA__.pageModel.productList.products[0].code, '3731COLOSSEUM');
    assert.equal(extractEmbeddedJson('<html><body>nothing</body></html>'), null);
});

test('extractProductsFromHtml reads preloaded products and falls back to links', () => {
    const html = `<script>window.__PRELOADED_DATA__ = {"__PRELOADED_DATA__":{"pageModel":{"productList":{"products":[
        {"code":"3731COLOSSEUM","url":"/tours/Rome/x/d511-3731COLOSSEUM"},
        {"code":"3731COLOSSEUM","url":"/tours/Rome/x/d511-3731COLOSSEUM"},
        {"code":"a758","url":"/tours/Rome/x/d511-a758"}
    ]}}}};</script>`;
    const products = extractProductsFromHtml(html);
    assert.deepEqual(products.map((product) => product.productCode), ['3731COLOSSEUM']);
    assert.equal(products[0].productUrl, 'https://www.viator.com/tours/Rome/x/d511-3731COLOSSEUM');

    const linkOnly = '<a href="/tours/Rome/Foo/d511-6700P15">Book</a>';
    assert.deepEqual(extractProductsFromHtml(linkOnly).map((product) => product.productCode), ['6700P15']);
});

test('isBlockedHtml distinguishes challenges from real pages', () => {
    assert.equal(isBlockedHtml(403, 'anything'), true);
    assert.equal(isBlockedHtml(429, 'anything'), true);
    assert.equal(isBlockedHtml(200, '<html>captcha-delivery.com</html>'), true);
    assert.equal(isBlockedHtml(200, 'x'.repeat(1_000)), true);
    assert.equal(isBlockedHtml(200, 'x'.repeat(30_000)), false);
    assert.equal(
        isBlockedHtml(200, `<script>window.__PRELOADED_DATA__ = {};</script>${'x'.repeat(1_000)}`),
        false,
    );
});

test('buildListingPageUrl handles relative and absolute pagination templates', () => {
    assert.equal(buildListingPageUrl('/Venice/d522-ttd?page={page}', 2), 'https://www.viator.com/Venice/d522-ttd?page=2');
    assert.equal(buildListingPageUrl('Venice?page={page}', 3), 'https://www.viator.com/Venice?page=3');
    assert.equal(
        buildListingPageUrl('https://www.viator.com/Venice?page={page}', 4),
        'https://www.viator.com/Venice?page=4',
    );
});

test('normalizeSortBy and normalizeNumber keep caller values bounded', () => {
    assert.equal(normalizeSortBy('rating'), 'RATING');
    assert.equal(normalizeSortBy('invalid'), 'DATE');
    assert.equal(normalizeSortBy(undefined), 'DATE');

    assert.equal(normalizeNumber('25', 20, 1), 25);
    assert.equal(normalizeNumber('0', 20, 1), 1);
    assert.equal(normalizeNumber('abc', 20, 1), 20);
    assert.equal(normalizeNumber(null, 20, 1), 20);
    assert.equal(normalizeNumber(3.9, 20, 1), 3);
    assert.equal(normalizeNumber(500, 20, 1, 50), 50);
});
