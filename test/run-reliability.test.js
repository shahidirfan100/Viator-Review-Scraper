const APIFY = "const f = globalThis.fixture;\nconst state = globalThis.state;\nexport const log = new Proxy({}, { get: () => () => {} });\nexport const Actor = {\n    init: async () => {},\n    isAtHome: () => false,\n    getInput: async () => f.input ?? {},\n    openKeyValueStore: async () => {\n        if (f.brokenCache) throw new Error('fixture cache unavailable');\n        return { getValue: async () => f.cacheValue ?? null, setValue: async () => {} };\n    },\n    pushData: async (items) => state.rows.push(...items),\n    exit: async ({ exitCode } = {}) => { if (exitCode) process.exitCode = exitCode; },\n    fail: async (message) => { state.failure = message; process.exitCode = 1; },\n};\nexport const Dataset = { pushData: Actor.pushData };";
const IMPIT = "const f = globalThis.fixture, state = globalThis.state;\nconst makeResponse = (body, status = 200) => ({\n    status, ok: status === 200, headers: new Headers({'content-type':'application/json'}),\n    text: async () => typeof body === 'string' ? body : JSON.stringify(body),\n});\nexport class Impit {\n    async fetch(_url, options) {\n        const payload = JSON.parse(options.body);\n        state.requests.push(payload.operationName);\n        if (f.generate && payload.operationName === 'ViatorProductReviews') {\n            const { offset, limit, productCode } = payload.variables;\n            state.pages ??= [];\n            state.pages.push({ offset, limit, productCode, query: payload.query });\n            const reviews = Array.from({ length: limit }, (_, index) => ({\n                id: 'review-' + (offset > 0 && index === 0 ? offset - 1 : offset + index),\n                rating: 5,\n            }));\n            return makeResponse({ data: { reviewsDetailed: { reviews, totalReviewCount: 160 } } });\n        }\n        return makeResponse({ data: payload.operationName === 'ViatorProductReviews'\n            ? { reviewsDetailed: f.reviewSet }\n            : { product: { title: { text: 'Fixture tour' } } } });\n    }\n}";
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const actorFile = fileURLToPath(new URL('../src/main.js', import.meta.url));

function runFixture(fixture) {
    const preload = `
        import { registerHooks } from 'node:module';
        globalThis.fixture = ${JSON.stringify(fixture)};
        globalThis.state = { requests: [], rows: [] };
        const modules = new Map();
        const define = (name, source) => modules.set(name, 'data:text/javascript,' + encodeURIComponent(source));
        define('apify', ${JSON.stringify(APIFY)});
        define('impit', ${JSON.stringify(IMPIT)});
        define('tough-cookie', 'export class CookieJar { async getCookieString() { return ""; } }');
        registerHooks({ resolve(name, context, next) {
            return modules.has(name) ? { shortCircuit:true, url:modules.get(name) } : next(name, context);
        }});
        globalThis.fetch = async () => { throw new Error('Unexpected network request in fixture'); };
        process.on('exit', () => console.log('FIXTURE=' + JSON.stringify(globalThis.state)));
    `;
    const env = { PATH: process.env.PATH };
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), actorFile], {
        encoding: 'utf8', env, timeout: 10000,
    });
    assert.ifError(result.error);
    const line = result.stdout.split('\n').find((entry) => entry.startsWith('FIXTURE='));
    assert.ok(line, result.stderr || result.stdout);
    return { ...JSON.parse(line.slice(8)), status: result.status, stderr: result.stderr };
}

test('confirmed zero reviews returns empty after one review request', () => {
    const result = runFixture({ reviewSet: { reviews: [], totalReviewCount: 0 } });
    assert.equal(result.status, 0, result.failure ?? result.stderr);
    assert.equal(result.requests.filter((operation) => operation === 'ViatorProductReviews').length, 1);
    assert.deepEqual(result.rows, []);
});

test('malformed review data still fails', () => {
    const result = runFixture({ reviewSet: { reviews: {}, totalReviewCount: 0 } });
    assert.equal(result.status, 1);
    assert.match(result.failure, /No reviews were extracted/);
});

const variants = [
    [{}, 20],
    [{ results_wanted: 3, sort_by: 'RATING' }, 3],
    [{ results_wanted: 75, startUrl: 'https://www.viator.com/tours/Rome/Tour/d511-4422ABCDE' }, 75],
];

for (const [input, count] of variants) test(`fixture returns exactly ${count} unique records`, () => {
    const result = runFixture({ input, generate: true });
    assert.equal(result.status, 0, result.failure ?? result.stderr);
    assert.equal(result.rows.length, count);
    const ids = result.rows.map((row) => row.review_id);
    assert.ok(ids.every(Boolean));
    assert.equal(new Set(ids).size, count);
    if (input.sort_by) assert.match(result.pages[0].query, /RATING/);
    if (input.startUrl) assert.equal(result.pages[0].productCode, '4422ABCDE');
    if (count === 75) assert.ok(result.pages.length > 1);
});
