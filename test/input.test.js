import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { buildProductTargets, normalizeNumber, normalizeSortBy } from '../src/main.js';

const schema = JSON.parse(await readFile(new URL('../.actor/input_schema.json', import.meta.url)));

test('schema-prefilled product URL produces the expected product target', () => {
    const input = {
        startUrl: schema.properties.startUrl.prefill,
        results_wanted: schema.properties.results_wanted.prefill,
        max_pages: schema.properties.max_pages.prefill,
        sort_by: schema.properties.sort_by.prefill,
    };

    assert.deepEqual(buildProductTargets(input), [
        {
            productUrl: schema.properties.startUrl.prefill,
            productCode: '3731COLOSSEUM',
        },
    ]);
    assert.equal(normalizeNumber(input.results_wanted, 20, 1), 20);
    assert.equal(normalizeSortBy(input.sort_by), 'DATE');
});

test('product-code-only input remains supported', () => {
    assert.deepEqual(buildProductTargets({ product_code: '3731colosseum' }), [
        {
            productUrl: 'https://www.viator.com/',
            productCode: '3731COLOSSEUM',
        },
    ]);
});

test('multiple URL input preserves requested coverage and ignores non-Viator URLs', () => {
    const first = schema.properties.startUrl.prefill;
    const second = 'https://www.viator.com/tours/Paris/Example/d479-2050PLUS';
    assert.deepEqual(buildProductTargets({ startUrls: [first, 'https://example.com/d1-NOTVIATOR', second] }), [
        { productUrl: first, productCode: '3731COLOSSEUM' },
        { productUrl: second, productCode: '2050PLUS' },
    ]);
});
