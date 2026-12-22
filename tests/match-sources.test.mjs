import test from 'node:test';
import assert from 'node:assert/strict';
import { auditMatchSources, checkMatchSources } from '../scripts/check-match-sources.mjs';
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
