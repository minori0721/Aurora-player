import test from 'node:test';
import assert from 'node:assert/strict';
import { mp3Fixture } from './helpers/mp3.mjs';
import { planSourceUpdate, probeSource, renderSourceCatalog, runSourceAudit, formatSourceReport, summarizeSources } from '../scripts/update-match-sources.mjs';

test('source latency uses both middle successes and the exact slow threshold', () => {
    const summary = times => summarizeSources(['a'], times.map(elapsedMs =>
        ({ source: 'a', elapsedMs, ok: elapsedMs !== null, format: 'mp3' })))[0];
    assert.equal(summary([null]).medianMs, null);
    assert.equal(summary([5000, 200, 100]).medianMs, 200);
    const even = summary([100, 5100, null, 200, 5200]);
    assert.equal(even.medianMs, 2650);
    assert.equal(even.slow, false);
    assert.equal(summary([4999, 5001]).slow, true);
});

const orders = names => Object.fromEntries(['balanced', 'lossless', 'hires'].map(profile => [profile, [...names, null]]));
const rows = (source, format, extra = {}) => Array.from({ length: 3 }, (_, i) => ({ source, id: i + 1,
    ok: true, format, bits: 16, sampleRate: 44100, elapsedMs: 500, ...extra }));
const json = data => new Response(JSON.stringify(data));

test('match diagnostics keep only bounded known reasons from failed responses', async () => {
    for (const [reason, expected] of [['no_match', 'NO_MATCH'], ['busy', 'BUSY'], ['timeout', 'TIMEOUT'],
        ['source_error', 'SOURCE_ERROR'], ['circuit_open', 'CIRCUIT_OPEN'], ['rate_limited', 'SOURCE_RATE_LIMITED'],
        ['unavailable', 'SOURCE_UNAVAILABLE'], ['source_unavailable', 'SOURCE_UNAVAILABLE'],
        ['private message', 'HTTP_500'], ['x'.repeat(5000), 'HTTP_500']]) {
        const row = await probeSource({ source: 'a', sample: { id: 1 }, apiBase: 'https://test.example',
            fetchImpl: async () => new Response(JSON.stringify({ reason, msg: 'private message' }), { status: 500 }) });
        assert.equal(row.reason, expected);
        assert.ok(!JSON.stringify(row).includes('private message'));
    }
});

function flacHeader(rate = 44100, bits = 16, seconds = 100) {
    const bytes = new Uint8Array(42);
    bytes.set([102, 76, 97, 67, 128, 0, 0, 34]);
    bytes[18] = rate >> 12; bytes[19] = rate >> 4;
    bytes[20] = (rate & 15) << 4 | 2 | (bits - 1) >> 4;
    bytes[21] = (bits - 1 & 15) << 4 | Math.floor(rate * seconds / 4294967296);
    new DataView(bytes.buffer).setUint32(22, rate * seconds % 4294967296);
    return bytes.buffer;
}

function partial(buffer, size) {
    return new Response(buffer, { status: 206,
        headers: { 'content-range': `bytes 0-${buffer.byteLength - 1}/${size}`, 'content-length': String(buffer.byteLength),
            'access-control-allow-origin': '*' } });
}

test('single audits retain missing providers and admits only proven new ones', () => {
    const original = orders(['retired', 'mp3']);
    const snapshot = structuredClone(original);
    const result = planSourceUpdate(['mp3', 'flac', 'unproven'], [
        ...rows('mp3', 'mp3'), ...rows('flac', 'flac'), ...rows('unproven', 'flac').slice(0, 1)
    ], original);
    assert.equal(result.status, 'ready'); assert.equal(result.changed, true);
    assert.deepEqual(result.orders.balanced, ['mp3', 'flac', 'retired', null]);
    assert.deepEqual(result.orders.lossless, ['flac', 'mp3', 'retired', null]);
    assert.deepEqual(original, snapshot);
});

test('Hi-Res ranking uses measured precision while lossless ties keep the previous order', () => {
    const result = planSourceUpdate(['a', 'b', 'c'], [
        ...rows('a', 'flac'), ...rows('b', 'flac', { bits: 24, sampleRate: 48000 }), ...rows('c', 'mp3')
    ], orders(['a', 'b', 'c']));
    assert.equal(result.orders.lossless[0], 'a');
    assert.equal(result.orders.hires[0], 'b');
    assert.equal(result.orders.balanced[0], 'c');
});

test('ordinary timing noise preserves the catalog while persistent multi-second stalls affect tied sources', () => {
    const initial = orders(['a', 'b']);
    const close = planSourceUpdate(['a', 'b'], [...rows('a', 'flac', { elapsedMs: 1000 }), ...rows('b', 'flac', { elapsedMs: 600 })], initial);
    assert.equal(close.changed, false);
    const slow = planSourceUpdate(['a', 'b'], [...rows('a', 'flac', { elapsedMs: 6000 }), ...rows('b', 'flac')], initial);
    assert.equal(slow.orders.lossless[0], 'b');
});

test('temporary failures keep existing providers rather than treating them as removed modules', () => {
    const initial = orders(['bad', 'good']);
    const result = planSourceUpdate(['bad', 'good'], [...rows('bad', 'mp3', { ok: false }), ...rows('good', 'mp3')], initial);
    assert.equal(result.status, 'inconclusive');
    assert.equal(result.orders, initial);
    for (const input of [[], rows('bad', 'mp3', { ok: false }), rows('good', 'mp3').slice(0, 1)]) {
        const uncertain = planSourceUpdate(['bad', 'good'], input, initial);
        assert.equal(uncertain.status, 'inconclusive'); assert.equal(uncertain.changed, false);
        assert.equal(uncertain.orders, initial);
    }
});

test('catalog rendering is deterministic and never interpolates executable upstream names', () => {
    const good = orders(['msls', 'byfuns']);
    assert.equal(renderSourceCatalog(good), renderSourceCatalog(structuredClone(good)));
    assert.match(renderSourceCatalog(good), /balanced: \['msls', 'byfuns', null\]/);
    for (const values of [['bad\'; throw 1;//', null], ['x', 'x', null], ['x'], [null, 'x', null]]) {
        assert.throws(() => renderSourceCatalog({ ...good, balanced: values }), /INVALID_SOURCE_ORDER/);
    }
});

function network() {
    const calls = [];
    const samples = [{ id: 101, name: 'Sample A' }, { id: 102, name: 'Sample B' }];
    const fetchImpl = async (raw, options) => {
        const url = new URL(raw); calls.push({ url, options });
        assert.equal(options.headers?.Authorization, undefined);
        assert.equal(options.headers?.Cookie, undefined);
        if (url.pathname.endsWith('/sources.yaml')) return new Response('community: https://test.invalid/{id}');
        if (url.pathname.includes('/vendor/')) return json(['msls', 'ddyr', 'newflac'].map(name => ({ type: 'file', name: name + '.js' })));
        if (url.hostname === 'api.github.com') return json(['msls', 'ddyr'].map(name => ({ type: 'file', name: `${name}.js` })));
        assert.equal(options.credentials, 'omit');
        if (url.pathname === '/song/detail') return json({ songs: samples.map(sample => ({ id: sample.id, fee: 1, dt: 100000 })) });
        if (url.pathname === '/song/url/match') {
            assert.equal(url.searchParams.has('cookie'), false);
            const source = url.searchParams.get('source');
            return json({ code: 200, data: `https://cdn.test/${source}/${url.searchParams.get('id')}?key=synthetic-signed-secret` });
        }
        assert.equal(url.hostname, 'cdn.test');
        assert.equal(options.headers.Range, 'bytes=0-4095');
        assert.equal(options.headers.Origin, 'https://music.moerika.com');
        if (url.pathname.includes('msls')) return partial(mp3Fixture({ bitrate: 320 }), 4000000);
        return partial(flacHeader(48000, url.pathname.includes('ddyr') ? 24 : 16), 10000000);
    };
    return { calls, samples, fetchImpl };
}

test('end-to-end audit uses the deployed API, validates small headers and reports no signed URLs', async () => {
    const f = network(), updates = [];
    const result = await runSourceAudit({ apiBase: 'https://api.test', fetchImpl: f.fetchImpl,
        delayMs: 0, samples: f.samples, orders: orders(['retired', 'msls']), onProgress: row => updates.push(row) });
    assert.equal(result.status, 'ready'); assert.equal(result.changed, true);
    assert.equal(result.rows.length, 8); assert.ok(result.rows.every(row => row.ok));
    assert.equal(updates.length, 8);
    assert.equal(result.orders.hires[0], 'ddyr');
    assert.deepEqual(result.orders.balanced, ['msls', 'retired', 'ddyr', 'newflac', null]);
    assert.equal(f.calls.filter(call => call.url.pathname === '/song/url/match').length, 8);
    assert.equal(f.calls.filter(call => call.url.hostname === 'cdn.test').length, 8);
    assert.ok(f.calls.some(call => call.url.searchParams.get('source') === 'retired'));
    assert.doesNotMatch(JSON.stringify(result), /synthetic-signed-secret|https:\/\/cdn/);
    assert.doesNotMatch(formatSourceReport(result), /synthetic-signed-secret|https:\/\/cdn/);
});

test('catalog degradation never forwards the GitHub token or repeats API and CDN probes', async () => {
    const f = network(), github = [];
    const result = await runSourceAudit({ apiBase: 'https://api.test', delayMs: 0, samples: f.samples,
        orders: orders(['ddyr', 'msls']), githubToken: 'example-private',
        fetchImpl(raw, options) {
            if (new URL(raw).hostname !== 'api.github.com') return f.fetchImpl(raw, options);
            github.push(options.headers.Authorization);
            return new Response('secret', { status: raw.includes('/vendor/') ? 429 : 404 });
        } });
    assert.deepEqual(github, ['Bearer example-private', 'Bearer example-private']);
    assert.equal(result.status, 'ready');
    assert.deepEqual(result.directory.tested, ['ddyr', 'msls']);
    assert.equal(result.rows.length, 4);
    assert.equal(f.calls.filter(call => call.url.pathname === '/song/detail').length, 1);
    assert.equal(f.calls.filter(call => call.url.pathname === '/song/url/match').length, 4);
    assert.equal(f.calls.filter(call => call.url.hostname === 'cdn.test').length, 4);
    assert.ok(f.calls.every(call => !call.options.headers?.Authorization));
    const report = formatSourceReport(result, { daily: true });
    assert.match(report, /目录降级.*限流（HTTP 429）.*社区目录：HTTP 404/);
    assert.match(report, /暂停增删/);
    assert.doesNotMatch(report + JSON.stringify(result), /example-private|secret/);
});

test('API-wide rate limiting stops the remaining matrix and never proposes an update', async () => {
    const f = network(); let matches = 0;
    const fetchImpl = (raw, options) => {
        if (new URL(raw).pathname === '/song/url/match') { matches++; return json({ code: 429 }); }
        return f.fetchImpl(raw, options);
    };
    const result = await runSourceAudit({ apiBase: 'https://api.test', fetchImpl, delayMs: 0, samples: f.samples });
    assert.equal(matches, 1); assert.equal(result.status, 'inconclusive'); assert.equal(result.changed, false);
    assert.equal(result.reason, 'API_RATE_LIMITED');
});

test('daily sampling caps concurrent probes at two and preserves the request budget', async () => {
    const f = network(); let active = 0, peak = 0, matches = 0;
    const fetchImpl = async (raw, options) => {
        if (new URL(raw).pathname !== '/song/url/match') return f.fetchImpl(raw, options);
        active++; matches++; peak = Math.max(peak, active);
        try {
            await new Promise(resolve => setTimeout(resolve, 5));
            return await f.fetchImpl(raw, options);
        } finally { active--; }
    };
    const result = await runSourceAudit({ apiBase: 'https://api.test', fetchImpl, delayMs: 0,
        concurrency: 2, samples: f.samples, orders: orders(['msls', 'ddyr']) });
    assert.equal(result.status, 'ready'); assert.equal(matches, 6);
    assert.equal(peak, 2); assert.equal(active, 0);
    assert.equal(f.calls.filter(call => call.url.pathname === '/song/detail').length, 1);
});

test('daily rate limiting finishes at most the already active probes and performs no retries', async () => {
    const f = network(); let matches = 0;
    const result = await runSourceAudit({ apiBase: 'https://api.test', delayMs: 0, concurrency: 2, samples: f.samples,
        fetchImpl: async (raw, options) => {
            if (new URL(raw).pathname !== '/song/url/match') return f.fetchImpl(raw, options);
            matches++;
            return json({ code: 429 });
        } });
    assert.ok(matches <= 2); assert.equal(result.status, 'inconclusive');
    assert.equal(result.reason, 'API_RATE_LIMITED');
    assert.equal(result.apiHost, 'api.test'); assert.equal(result.samples.length, 2);
});

test('the audit deadline reports missing evidence instead of ranking a partial matrix', async () => {
    const f = network();
    const result = await runSourceAudit({ apiBase: 'https://api.test', fetchImpl: f.fetchImpl,
        delayMs: 0, samples: f.samples, deadlineMs: 0 });
    assert.equal(result.status, 'inconclusive'); assert.equal(result.reason, 'AUDIT_DEADLINE');
    assert.equal(result.changed, false); assert.equal(result.rows.length, 0);
    assert.equal(f.calls.filter(call => call.url.pathname === '/song/url/match').length, 0);
    await assert.rejects(runSourceAudit({ concurrency: 3 }), /INVALID_CONCURRENCY/);
});

test('invalid sample metadata or oversized directories fail before source probes', async () => {
    for (const mode of ['samples', 'directory']) {
        const f = network(); let matches = 0;
        const fetchImpl = (raw, options) => {
            const url = new URL(raw);
            if (mode === 'directory' && url.pathname.endsWith('/modules')) return json(Array.from({ length: 13 }, (_, i) => ({ type: 'file', name: `source${i}.js` })));
            if (mode === 'samples' && url.pathname === '/song/detail') return json({ songs: [] });
            if (url.pathname === '/song/url/match') matches++;
            return f.fetchImpl(raw, options);
        };
        await assert.rejects(runSourceAudit({ apiBase: 'https://api.test', fetchImpl, delayMs: 0, samples: f.samples }), /LIMIT|SAMPLES/);
        assert.equal(matches, 0);
    }
});

test('range-ignoring media is cancelled without reading an entire file', async () => {
    let cancelled = false, mediaCalls = 0;
    const result = await probeSource({ source: 'example', sample: { id: 1, durationMs: 100000 }, apiBase: 'https://api.test',
        fetchImpl: async raw => {
            if (new URL(raw).pathname === '/song/url/match') return json({ code: 200, data: 'https://cdn.test/audio' });
            mediaCalls++;
            return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 200 });
        } });
    assert.equal(mediaCalls, 1); assert.equal(cancelled, true); assert.equal(result.ok, false);
    assert.equal(result.reason, 'AUDIO_RANGE');
});

test('audio that cannot be fetched from the player origin never qualifies a provider', async () => {
    for (const allowed of [null, 'https://other.test', 'https://music.moerika.com']) {
        const result = await probeSource({ source: 'example', sample: { id: 1, durationMs: 100000 }, apiBase: 'https://api.test',
            fetchImpl: async raw => {
                if (new URL(raw).pathname === '/song/url/match') return json({ code: 200, data: 'https://cdn.test/audio' });
                const response = partial(flacHeader(), 10000000);
                if (allowed) response.headers.set('access-control-allow-origin', allowed);
                else response.headers.delete('access-control-allow-origin');
                return response;
            } });
        assert.equal(result.ok, allowed === 'https://music.moerika.com');
        if (!result.ok) assert.equal(result.reason, 'AUDIO_CORS');
    }
});

test('private redirect targets and trial links cannot qualify a provider', async () => {
    for (const mode of ['redirect', 'trial', 'duration']) {
        let mediaCalls = 0;
        const result = await probeSource({ source: 'example', sample: { id: 1, durationMs: 100000 }, apiBase: 'https://api.test',
            fetchImpl: async raw => {
                if (new URL(raw).pathname === '/song/url/match') return json({ code: 200,
                    data: `https://cdn.test/${mode === 'trial' ? 'jd-musicrep-ts/clip.mp3' : 'audio'}` });
                mediaCalls++;
                return mode === 'redirect' ? new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } })
                    : partial(flacHeader(44100, 16, 30), 1000000);
            } });
        assert.equal(result.ok, false); assert.ok(mediaCalls <= 1);
        assert.equal(result.reason, ({ redirect: 'UNSUPPORTED_URL', trial: 'TRIAL_LINK', duration: 'DURATION_MISMATCH' })[mode]);
    }
});

test('nonzero Range probe keeps separate timing and failures do not penalize playback', async () => {
    for (const ok of [true,false]) {
        const calls = [];
        const fetchImpl = async (url, options) => {
            if (new URL(url).hostname === 'api.test') return json({code:200,data:'https://cdn.test/track.mp3'});
            calls.push(options.headers.Range);
            if (calls.length === 1) {
                const res = partial(mp3Fixture({bitrate:128}),1600000);
                res.headers.set('access-control-expose-headers','Content-Range');
                return res;
            }
            if (!ok) return new Response('ignored');
            const body = new Uint8Array(4096);
            body.set(new Uint8Array(mp3Fixture({bitrate:128})), 123);
            return new Response(body,{status:206,headers:{
                'content-range':'bytes 800000-804095/1600000','access-control-allow-origin':'*',
                'access-control-expose-headers':'Content-Range'
            }});
        };
        const row = await probeSource({source:'a',sample:{id:1,durationMs:100000},apiBase:'https://api.test',fetchImpl});
        assert.deepEqual(calls,['bytes=0-4095','bytes=800000-804095']);
        assert.equal(row.ok,true);
        assert.equal(row.rangeOk,ok);
        assert.equal(row.timingOk, false); // Short first header, independent of the middle range.
        assert.equal(row.mode,'CBR');
        assert.ok(row.rangeMs >= 0);
    }
});

test('sample timing reuses existing 4 KiB reads and excludes large ID3 tags from payload duration', async () => {
    for (const id3 of [0, 20000]) {
        const offset = id3 ? id3 + 10 : 0;
        const size = 1600000 + offset;
        const fixture = new Uint8Array(mp3Fixture({ bitrate: 128, id3 }));
        new DataView(fixture.buffer).setUint32(offset + 44, Math.round(100 * 44100 / 1152));
        const starts = [];
        let lookups = 0;
        const fetchImpl = async (url, options) => {
            if (new URL(url).hostname === 'api.test') {
                lookups++;
                return json({ code: 200, data: 'https://cdn.test/sample.mp3' });
            }
            const start = Number(options.headers.Range.match(/bytes=(\d+)-/)[1]);
            starts.push(start);
            const body = new Uint8Array(4096);
            body.set(start > offset ? fixture.subarray(offset) : fixture.subarray(start, start + 4096));
            return new Response(body, { status: 206, headers: {
                'content-range': `bytes ${start}-${start + 4095}/${size}`,
                'access-control-allow-origin': '*', 'access-control-expose-headers': 'Content-Range'
            } });
        };
        const row = await probeSource({ source: 'a', sample: { id: 1, durationMs: 100000 },
            apiBase: 'https://api.test', fetchImpl });
        assert.equal(lookups, 1);
        assert.deepEqual(starts, [0, ...(offset ? [offset] : []), size / 2]);
        assert.ok(row.ok && row.rangeOk && row.timingOk);
        assert.equal(row.payloadSeconds, 100);
        assert.ok(Math.abs(row.frameSeconds - 100) < .02);
    }
});
