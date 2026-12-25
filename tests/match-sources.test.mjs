import test from 'node:test';
import assert from 'node:assert/strict';
import { auditMatchSources, checkMatchSources, directoryStatus, directorySummary } from '../scripts/check-match-sources.mjs';
import { MATCH_SOURCE_ORDERS } from '../src/netease/match-sources.js';

const entries = names => names.map(name => ({ type: 'file', name: `${name}.js` }));

test('upstream directory audit identifies retired and newly available providers without changing priority', () => {
    const orders = { balanced: ['msls', 'retired', null], lossless: ['byfuns', 'msls', null] };
    const before = structuredClone(orders);
    const result = auditMatchSources([...entries(['byfuns', 'msls', 'ddyr']), { type: 'dir', name: 'nested.js' }, { type: 'file', name: 'README.md' }], orders);
    assert.deepEqual(result, { missing: ['retired'], unconfigured: ['ddyr'], available: ['byfuns', 'ddyr', 'msls'] });
    assert.deepEqual(orders, before);
});

test('only the API modules are eligible; community names never become requests', async () => {
    const calls = [];
    const result = await checkMatchSources(async (url, options) => {
        calls.push(url);
        assert.equal(options.headers.Authorization, undefined);
        if (url.endsWith('/sources.yaml')) return new Response('brandnew: https://test.invalid/{id}');
        if (url.includes('/vendor/')) return Response.json(entries(['msls', 'byfuns']));
        assert.match(url, /MoeFurina/);
        return Response.json(entries(['msls', 'extra']));
    });
    assert.equal(calls.length, 3);
    assert.deepEqual(result.available, ['byfuns', 'msls']);
    assert.deepEqual(result.communityOnly, ['brandnew', 'extra']);
    assert.ok(!result.missing.includes('byfuns'));
});

test('missing or invalid community YAML cannot break an API audit', async () => {
    for (const config of [new Response('', { status: 404 }), new Response('[]'), new Response('name: {}')]) {
        const result = await checkMatchSources(async url => url.endsWith('/modules')
            ? Response.json(entries(['unm'])) : config);
        assert.equal(result.communityUnavailable, true);
        assert.equal(result.fallback, false);
        assert.deepEqual(result.available, ['unm']);
    }
});

test('unavailable API directory preserves every configured source without claiming deletion', async () => {
    for (const value of [{ message: 'rate limited' }, [], [{ type: 'dir', name: 'modules' }]]) {
        const result = await checkMatchSources(async () => Response.json(value));
        assert.ok(result.fallback);
        assert.deepEqual(result.missing, []);
        assert.deepEqual(result.available, [...new Set(Object.values(MATCH_SOURCE_ORDERS).flat().filter(Boolean))].sort());
    }
});

test('temporary GitHub failures retry only the failed resource and keep the successful catalog', async () => {
    const calls = [], waits = [];
    const result = await checkMatchSources(async (url, options) => {
        calls.push({ url, options });
        const first = calls.filter(call => call.url === url).length === 1;
        if (url.endsWith('sources.yaml')) {
            if (first) throw new DOMException('secret', 'TimeoutError');
            return new Response('extra: https://test.invalid');
        }
        if (url.includes('/vendor/') && first) return new Response('secret', { status: 503 });
        return Response.json(entries(['a']));
    }, MATCH_SOURCE_ORDERS, { token: 'secret', wait: ms => waits.push(ms) });
    assert.deepEqual(waits, [1000, 1000]);
    assert.equal(calls.length, 5);
    assert.equal(calls.filter(call => call.url.endsWith('/contents/modules')).length, 1);
    for (const { url, options } of calls) {
        assert.equal(new URL(url).origin, 'https://api.github.com');
        assert.equal(options.headers.Authorization, 'Bearer secret');
        assert.equal(options.redirect, 'manual');
        assert.equal(options.credentials, 'omit');
    }
    assert.equal(new Set(calls.map(call => call.options.signal)).size, 5);
    assert.deepEqual(result.available, ['a']);
    assert.deepEqual(result.communityOnly, ['extra']);
    assert.equal(directoryStatus(result), 'recovered');
    assert.match(directorySummary(result), /自有目录：HTTP 503 → 重试后恢复/);
    assert.match(directorySummary(result), /社区 sources.yaml：超时 → 重试后恢复/);
    assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test('persistent failures stop after one retry, with sanitized independent reasons', async () => {
    let primary = 0, community = 0;
    const result = await checkMatchSources(async url => {
        if (url.includes('/vendor/')) {
            if (++primary === 1) throw new TypeError('private address');
            throw new DOMException('private address', 'TimeoutError');
        }
        community++;
        return new Response('private body', { status: 502 });
    }, MATCH_SOURCE_ORDERS, { wait: async () => {} });
    assert.equal(primary, 2);
    assert.equal(community, 2);
    assert.equal(directoryStatus(result), 'degraded');
    assert.deepEqual(result.diagnostics, { primary: ['NETWORK', 'TIMEOUT'], community: ['HTTP_502', 'HTTP_502'] });
    assert.equal(result.fallback, true);
    assert.equal(result.communityUnavailable, true);
    assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('rate limits, permission errors, missing files, invalid input and redirects are not retried', async () => {
    for (const [status, headers, reason] of [
        [403, { 'x-ratelimit-remaining': '0' }, 'RATE_LIMITED_403'],
        [403, { 'retry-after': '30' }, 'RATE_LIMITED_403'],
        [429, {}, 'RATE_LIMITED_429'], [403, {}, 'HTTP_403'], [404, {}, 'HTTP_404'],
        [302, { location: 'https://private.invalid' }, 'HTTP_302'], [200, {}, 'INVALID']
    ]) {
        const calls = [];
        const result = await checkMatchSources(async url => {
            calls.push(url);
            return url.includes('/vendor/') ? Response.json(entries(['a'])) : new Response('private', { status, headers });
        });
        assert.equal(calls.length, 2);
        assert.deepEqual(result.diagnostics, { community: [reason] });
        assert.equal(result.fallback, false);
        assert.equal(result.communityUnavailable, true);
        assert.doesNotMatch(JSON.stringify(result), /private/);
    }
});
