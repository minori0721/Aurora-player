import test from 'node:test';
import assert from 'node:assert/strict';
import { createResolver } from '../src/netease/audio-url.js';
import { createCache } from '../src/storage/cache.js';
import { createTransfer } from '../src/audio/transfer.js';
import { createRecovery } from '../src/audio/recovery.js';
import { createMemoryIndexedDb } from './helpers/indexeddb.mjs';
import { MATCH_SOURCE_ORDERS } from '../src/netease/match-sources.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
const response = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers });
const good = () => response({ code: 200, data: 'https://cdn.test/full.flac' });
const idle = { priority: 'idle' };
const manual = { priority: 'normal' };

test('cloud evidence is scoped to a song and account; a weak association alone never confirms the file', t => {
    const f = fixture(t);
    const file = { url: 'https://cdn.test/file.flac', md5: 'c'.repeat(32) };
    for (const song of [{ pc: {} }, { privilege: { cs: true } }]) {
        assert.equal(f.resolver.origin(1, file, song), 'possible');
    }
    assert.equal(f.resolver.origin(1, file, null, true), 'possible');
    f.resolver.rememberStandardDownload(1, { ...file, url: 'https://m803.music.126.net/privatecloud-audio-public/file.flac' });
    assert.equal(f.resolver.origin(1, file), 'confirmed');
    assert.equal(f.resolver.origin(2, file), 'unknown');
    f.auth.authGeneration++;
    assert.equal(f.resolver.origin(1, file), 'unknown');
    assert.equal(f.calls.length, 0);
});

test('short replay history needs actual success and never stores decoded data or crosses playback modes', t => {
    const f = fixture(t);
    const history = f.resolver.playbackHistory(1, 'lossless', true);
    const broken = { audioInfo: { url: 'bad' } };
    const backup = { audioInfo: { url: 'good' }, candidates: ['good'], ab: new ArrayBuffer(4) };
    history.failed(broken);
    assert.ok(!history.replay(broken));
    history.failed({ audioInfo: { url: 'bad-second' } });
    history.confirmed(backup);
    const replay = f.resolver.playbackHistory(1, 'lossless', true).replay(broken);
    assert.equal(replay.audioInfo.url, 'good');
    assert.equal(replay.ab, undefined);
    assert.ok(!history.replay(backup));
    assert.ok(!f.resolver.playbackHistory(1, 'standard', true).replay(broken));
    assert.ok(!f.resolver.playbackHistory(1, 'lossless', false).replay(broken));
    f.state.now += 30001;
    assert.ok(!history.replay(broken));
    history.failed(broken);
    history.confirmed(backup);
    f.resolver.clearNeteaseResolvedAudioCache();
    assert.ok(!history.replay(broken));
});

test('source profiles separate playback, lossless and Hi-Res with bounded preferred candidates', t => {
    const f = fixture(t);
    assert.equal(f.resolver.getNeteaseMatchStrategy('hires'), 'hires');
    assert.equal(f.resolver.getNeteaseMatchStrategy('lossless'), 'lossless');
    assert.equal(f.resolver.getNeteaseMatchStrategy('higher'), 'balanced');
    for (const [profile, sources] of Object.entries(MATCH_SOURCE_ORDERS)) {
        assert.equal(sources.at(-1), null);
        assert.ok(sources.length >= (profile === 'alignment' ? 1 : 3));
        assert.equal(new Set(sources).size, sources.length);
        assert.ok(sources.slice(0, -1).every(source => /^[a-z0-9_-]+$/.test(source)));
    }
});

for (const strategy of ['lossless', 'hires']) {
    test(`${strategy} keeps a playable MP3 while checking the other preferred FLAC source`, async t => {
        const f = fixture(t), [first, second] = MATCH_SOURCE_ORDERS[strategy];
        f.state.handler = url => response({ code: 200, data: `https://cdn.test/${url.searchParams.get('source')}.${url.searchParams.get('source') === first ? 'mp3' : 'flac'}` });
        const result = await f.match(manual, strategy);
        assert.equal(result.source, second);
        assert.deepEqual(f.matchCalls.map(call => call.url.searchParams.get('source')), [first, second]);
    });
}

for (const delay of [1000, 4000, 5000, 8000, Infinity]) {
    test('lossless upgrade deadline: ' + delay, async t => {
        const f = fixture(t);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        f.state.handler = url => url.searchParams.get('source') === MATCH_SOURCE_ORDERS.lossless[0]
            ? response({ code: 200, data: 'https://cdn.test/full.mp3' })
            : new Promise(resolve => { if (Number.isFinite(delay)) setTimeout(() => resolve(good()), delay); });
        const pending = f.match(manual, 'lossless');
        for (let i = 0; i < 15; i++) await settle();
        t.mock.timers.tick(Math.min(delay, 5000));
        const result = await pending;
        assert.equal(result.audioUrl.endsWith('.flac'), delay < 5000);
        assert.equal(f.matchCalls.length, 2);
    });
}

test('the 30 second resolution deadline preserves a late playable candidate', async t => {
    const f = fixture(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    f.state.handler = url => new Promise(resolve => {
        if (url.pathname.endsWith('/v1')) setTimeout(() => resolve(response({ code: 200, data: [] })), 14000);
        else if (url.searchParams.get('source') === MATCH_SOURCE_ORDERS.lossless[0]) {
            setTimeout(() => resolve(response({ code: 200, data: 'https://cdn.test/full.mp3' })), 14000);
        }
    });
    const pending = f.resolver.resolveNeteaseAudioUrlWithTimeout(1, f.auth.neteaseCookie, 'lossless', manual);
    for (const step of [14000, 14000, 2000]) {
        await settle();
        t.mock.timers.tick(step);
    }
    assert.equal((await pending).audioUrl, 'https://cdn.test/full.mp3');
    assert.equal(f.matchCalls.length, 2);
});

test('lossless returns an existing MP3 after the preferred sources rather than waiting on degraded sources', async t => {
    const f = fixture(t);
    const first = MATCH_SOURCE_ORDERS.lossless[0];
    f.state.handler = url => url.searchParams.get('source') === first
        ? response({ code: 200, data: 'https://cdn.test/full.mp3' }) : response({}, 500);
    assert.equal((await f.match(manual, 'lossless')).source, first);
    assert.equal(f.matchCalls.length, 2);
});

test('failed preferred sources retain the fast MP3 fallback', async t => {
    const f = fixture(t);
    const sources = MATCH_SOURCE_ORDERS.hires.slice(0, 3), fallback = sources[2];
    f.state.handler = url => url.searchParams.get('source') === fallback
        ? response({ code: 200, data: 'https://cdn.test/full.mp3' }) : response({}, 500);
    assert.equal((await f.match(manual, 'hires')).source, fallback);
    assert.deepEqual(f.matchCalls.map(call => call.url.searchParams.get('source')), sources);
});

test('newly configured preferred sources use the same lossless fallback rules', async t => {
    const previous = MATCH_SOURCE_ORDERS.lossless;
    t.after(() => { MATCH_SOURCE_ORDERS.lossless = previous; });
    MATCH_SOURCE_ORDERS.lossless = ['newa', 'newb', 'msls', null];
    const f = fixture(t);
    f.state.handler = url => response({ code: 200,
        data: `https://cdn.test/full.${url.searchParams.get('source') === 'newa' ? 'mp3' : 'flac'}` });
    assert.equal((await f.match(manual, 'lossless')).source, 'newb');
    assert.deepEqual(f.matchCalls.map(call => call.url.searchParams.get('source')), ['newa', 'newb']);
});

test('matched files do not inherit official trial file size, duration, hash or quality fields', async t => {
    const f = fixture(t);
    f.state.handler = url => url.pathname === '/song/url/v1'
        ? response({ code: 200, data: [{ url: null, size: 481115, time: 30000, md5: 'trial', br: 128000, sr: 48000, level: 'standard' }] }) : good();
    const result = await f.resolve();
    assert.equal(result.audioInfo.type, 'flac');
    for (const key of ['size', 'time', 'md5', 'br', 'sr', 'level']) assert.equal(result.audioInfo[key], undefined);
});

function fixture(t) {
    const calls = [], indexedDB = createMemoryIndexedDb();
    const state = { now: 2_000_000, handler: url => url.pathname === '/song/url/v1'
        ? response({ code: 200, data: [{ url: null, type: 'flac' }] }) : good() };
    t.mock.method(Date, 'now', () => state.now);
    for (const [name, value] of Object.entries({ indexedDB, window: { location: { href: 'https://player.test/' } },
        fetch: async (raw, options) => { const url = new URL(raw); calls.push({ url, options }); return state.handler(url, options); }
    })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
        t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
    }
    const auth = { neteaseCookie: 'MUSIC_U=synthetic-account', neteaseQuality: 'lossless', authGeneration: 1 };
    const cache = createCache({ transfer: createTransfer() }), invalidations = [];
    const invalidate = cache.invalidateJsonCache;
    cache.invalidateJsonCache = (...args) => { invalidations.push(args[0]); return invalidate(...args); };
    const resolver = createResolver({ auth, cache, transfer: createTransfer(), api: { buildApiUrl: path => `https://api.test${path}` } });
    const match = (options = idle, sources = ['bikonoo', 'msls'], id = 1, level = auth.neteaseQuality) => resolver.fetchNeteaseMatchAudio(id, options, 30_000, sources, level);
    const resolve = (options = manual) => resolver.resolveNeteaseAudioUrlWithTimeout(1, auth.neteaseCookie, auth.neteaseQuality, options, 30_000, ['bikonoo', 'msls']);
    return { auth, cache, calls, indexedDB, invalidations, resolver, state, match, resolve,
        get matchCalls() { return calls.filter(call => call.url.pathname === '/song/url/match'); } };
}

const cloudFile = { id: 1, type: 'flac', sr: 192000, time: 230026, md5: 'a'.repeat(32),
    url: 'https://m803.music.126.net/jd-musicrep-privatecloud-audio-public/file.flac' };
const standard = { id: 1, type: 'mp3', br: 128000, time: 230000, md5: 'b'.repeat(32), url: 'https://cdn.test/song.mp3' };

const bigCloud = { audioInfo: { ...cloudFile, size: 164707677 }, candidates: [cloudFile.url] };
const highMp3 = { ...standard, br: 320000, size: 9200000, md5: 'c'.repeat(32), url: 'https://cdn.test/high.mp3' };
const version = audioInfo => ({ audioInfo, candidates: [audioInfo.url] });

for (const status of [408, 502, 503, 504, 404, 429, 500]) {
    test('real match lookup preserves early recovery semantics for HTTP ' + status, async t => {
        const f = fixture(t), signal = new AbortController().signal;
        const original = version(standard);
        f.state.handler = () => {
            if (f.calls.length === 1) return response({}, status);
            if (f.calls.length === 2) return response({ code: 200, data: null });
            return good();
        };
        const recover = createRecovery({ original, signal, transfer: createTransfer(), guard() {}, log() {},
            lookup: (step, child) => f.resolver.alternativeAudio(1, original, 'standard', step, child) });
        const early = recover(() => assert.fail(), signal);
        if (status === 429) await assert.rejects(early, { status });
        else assert.equal(await early, null);
        const retry = [408, 502, 503, 504].includes(status);
        assert.equal(!!await recover(candidate => candidate), retry);
        assert.equal(f.matchCalls.length, retry ? 3 : status === 429 ? 1 : 2);
        if (retry) assert.equal(f.matchCalls[0].url.href, f.matchCalls[2].url.href);
    });
}

test('a smaller complete MP3 from the existing lookup beats oversized cloud audio, but never undershoots', async t => {
    const f = fixture(t), signal = new AbortController().signal;
    f.state.handler = url => response({ code: 200, data: [url.searchParams.get('level') === 'standard' ? highMp3 : standard] });
    const next = await f.resolver.preferRequestedLevel(1, bigCloud, 'standard', signal);
    assert.equal(next.audioInfo.url, highMp3.url);
    assert.equal(next.backup, bigCloud);
    assert.equal(next.versionLevel, 'standard');
    assert.deepEqual(await f.resolver.lyricSampleSource(1, next, signal), { url: highMp3.url });
    const unchanged = await f.resolver.preferRequestedLevel(1, bigCloud, 'exhigh', signal);
    assert.equal(unchanged.audioInfo, bigCloud.audioInfo);
    assert.ok(unchanged.guestChecked);
    assert.equal(f.calls.length, 2);
    assert.equal(f.matchCalls.length, 0);
});

test('clearing the cache during a cloud lookup discards the old response', async t => {
    const f = fixture(t);
    f.state.handler = () => {
        f.resolver.clearNeteaseResolvedAudioCache();
        return response({ code: 200, data: [standard] });
    };
    const next = await f.resolver.preferRequestedLevel(1, bigCloud, 'standard', new AbortController().signal);
    assert.equal(next, bigCloud);
    assert.equal(f.calls.length, 1);
});

test('only verified exact hits skip the foreground lookup; warm choices keep the cloud backup', async t => {
    const f = fixture(t), signal = new AbortController().signal;
    const history = f.resolver.playbackHistory(1, 'standard', true);
    const peek = () => f.resolver.verifiedVersion(1, bigCloud, 'standard', true);
    f.resolver.rememberStandardDownload(1, standard);
    assert.equal(peek(), null);
    history.confirmed(version(highMp3), 230);
    assert.equal(peek().audioInfo.br, 320000);
    assert.equal(peek().backup, bigCloud);
    assert.equal(f.resolver.verifiedVersion(1, bigCloud, 'standard', true, true), null);
    f.state.handler = () => response({ code: 200, data: [standard] });
    const exact = await f.resolver.preferRequestedLevel(1, bigCloud, 'standard', signal);
    assert.equal(exact.audioInfo.url, standard.url);
    assert.equal(peek().audioInfo.br, 320000);
    history.confirmed({ ...exact, ab: new ArrayBuffer(100) }, 230);
    assert.equal(peek().ab, undefined);
    assert.equal(f.resolver.verifiedVersion(1, bigCloud, 'standard', false), null);
    assert.equal(f.resolver.verifiedVersion(1, bigCloud, 'standard', true, true).audioInfo.br, 128000);
    f.state.now += 29000;
    const reused = await f.resolver.preferRequestedLevel(1, bigCloud, 'standard', signal);
    assert.equal(reused.verifiedUntil, peek().verifiedUntil);
    history.confirmed(reused, 230);
    assert.equal(f.calls.length, 1);
    f.state.now += 1001;
    assert.equal(peek(), null);
});

test('no speculative API request or reuse after failure, account changes or invalidation', t => {
    const f = fixture(t), peek = () => f.resolver.verifiedVersion(1, bigCloud, 'standard', true);
    const history = f.resolver.playbackHistory(1, 'standard', true);
    history.confirmed(version(standard), 230);
    assert.ok(peek());
    history.failed(version(standard));
    assert.equal(peek(), null);
    history.confirmed(version(highMp3), 230);
    assert.ok(peek());
    f.resolver.clearNeteaseResolvedAudioCache();
    history.confirmed(version(standard), 230);
    assert.equal(peek(), null);
    f.resolver.playbackHistory(1, 'standard', true).confirmed(version(standard), 230);
    assert.ok(peek());
    f.auth.authGeneration++;
    assert.equal(peek(), null);
    assert.equal(f.calls.length, 0);
});

test('invalid, too large, wrong song, trial or unmeasured match versions cannot become warm choices', t => {
    const f = fixture(t), history = f.resolver.playbackHistory(1, 'standard', true);
    const peek = () => f.resolver.verifiedVersion(1, bigCloud, 'standard', true);
    for (const info of [{ ...standard, freeTrialInfo: {} }, { ...standard, code: 403 }, { ...standard, id: 2 },
        { ...standard, time: 50000 }, { ...highMp3, size: 100000000 }, { ...standard, md5: cloudFile.md5 }]) {
        history.confirmed(version(info), 230);
        assert.equal(peek(), null);
    }
    const match = { ...version({ id: 1, url: standard.url, type: 'mp3' }), usedMatch: true, matchSource: 'mock' };
    history.confirmed(match, 230);
    history.confirmed(match, 230, { mode: 'VBR', bitrateKbps: 128 });
    history.confirmed(match, 30, { mode: 'CBR', bitrateKbps: 128 });
    assert.equal(peek(), null);
    history.confirmed(match, 230, { mode: 'CBR', bitrateKbps: 128 });
    assert.equal(peek().matchSource, 'mock');
    assert.equal(peek().audioInfo.br, 128000);
    assert.equal(f.calls.length, 0);
});

test('near cache only wins when the response cannot improve it; no reuse after cancellation', async t => {
    const f = fixture(t);
    f.resolver.playbackHistory(1, 'standard', true).confirmed(version(highMp3), 230);
    f.state.handler = () => response({ code: 200, data: [{ ...standard, freeTrialInfo: {} }] });
    const next = await f.resolver.preferRequestedLevel(1, bigCloud, 'standard', new AbortController().signal);
    assert.equal(next.audioInfo.url, highMp3.url);
    assert.equal(f.calls.length, 1);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(f.resolver.preferRequestedLevel(1, bigCloud, 'higher', controller.signal), { name: 'AbortError' });
});

test('guest version only replaces a mismatched cloud file; refresh and cache stay account-isolated', async t => {
    const f = fixture(t), signal = new AbortController().signal;
    f.auth.neteaseQuality = 'standard';
    f.state.handler = (url, options) => response({ code: 200, data: [
        JSON.parse(options.body).cookie === f.auth.neteaseCookie ? cloudFile : standard
    ] });
    const original = await f.resolve();
    assert.equal(await f.resolver.preferRequestedLevel(1, original, 'hires', signal), original);
    const next = await f.resolver.preferRequestedLevel(1, original, 'standard', signal);
    assert.equal(next.audioInfo.md5, standard.md5);
    assert.equal(next.backup, original);
    assert.equal((await f.resolve()).audioInfo.md5, cloudFile.md5);
    assert.equal((await f.resolver.refreshVersion(1, next, signal)).audioInfo.md5, standard.md5);
    assert.equal(f.calls.length, 3);
    for (const { options } of f.calls.slice(1)) {
        assert.equal(options.credentials, 'omit');
        assert.equal(JSON.parse(options.body).cookie, 'os=pc');
    }
    f.state.handler = () => response({ code: 200, data: [{ ...standard, url: standard.url + '?changed', md5: 'c'.repeat(32) }] });
    await assert.rejects(f.resolver.refreshVersion(1, next, signal), /失效/);
});

for (const invalid of [cloudFile, { ...standard, id: 2 }, { ...standard, time: 30000 },
    { ...standard, freeTrialInfo: {} }, { ...standard, url: 'https://cdn.test/musicrep-ts/clip.mp3' }]) {
    test('discard unrelated or incomplete guest response: ' + invalid.url + '/' + invalid.id + '/' + invalid.time + '/' + !!invalid.freeTrialInfo, async t => {
        const f = fixture(t), signal = new AbortController().signal;
        f.state.handler = () => response({ code: 200, data: invalid });
        assert.equal(await f.resolver.guestDownload(1, 'standard', { signal }), null);
        assert.equal(f.calls.length, 1);
    });
}

test('alignment skips known identical cloud bytes, but not a later account', async t => {
    const f = fixture(t), signal = new AbortController().signal;
    const original = { audioInfo: cloudFile, candidates: [cloudFile.url] };
    f.resolver.rememberStandardDownload(1, cloudFile);
    assert.equal(await f.resolver.lyricSampleSource(1, original, signal), null);
    assert.equal(f.calls.length, 0);
    f.auth.authGeneration++;
    f.state.handler = () => response({ code: 200, data: [standard] });
    assert.equal((await f.resolver.lyricSampleSource(1, original, signal)).url, standard.url);
    assert.equal(f.calls.length, 1);
});

test('official requests retain account isolation while match GETs never carry credentials', async t => {
    const f = fixture(t), result = await f.resolve();
    assert.equal(result.usedMatch, true); assert.equal(result.matchSource, 'bikonoo');
    assert.equal(f.calls[0].url.searchParams.has('cookie'), false);
    assert.equal(f.calls[0].options.method, 'POST');
    assert.equal(JSON.parse(f.calls[0].options.body).cookie, f.auth.neteaseCookie);
    assert.equal(f.matchCalls.length, 1);
    assert.equal(f.matchCalls[0].url.searchParams.has('cookie'), false);
    assert.equal(f.matchCalls[0].options.body, undefined);
    assert.equal(f.matchCalls[0].options.method, undefined);
    assert.ok([...f.indexedDB.stores.get('metadata').keys()].every(key => !key.includes('synthetic-account')));
});

test('public match cache is shared across account changes and cleared resolver state', async t => {
    const f = fixture(t);
    await f.match(); f.auth.neteaseCookie = 'MUSIC_U=other-synthetic'; f.auth.authGeneration++;
    f.resolver.clearNeteaseResolvedAudioCache(); await f.match(manual);
    assert.equal(f.matchCalls.length, 1);
    assert.ok([...f.indexedDB.stores.get('metadata').keys()].some(key => key.includes('/song/url/match')));
});

test('cached successful resolutions avoid both official and matching requests', async t => {
    const f = fixture(t); const a = await f.resolve();
    a.candidates.length = 0; a.audioInfo.type = 'changed';
    const b = await f.resolve();
    assert.equal(f.calls.length, 2); assert.equal(b.candidates.length, 1); assert.equal(b.audioInfo.type, 'flac');
});

test('matching never rewrites the cached official response as a successful official URL', async t => {
    const f = fixture(t); await f.resolve();
    f.resolver.clearNeteaseResolvedAudioCache();
    const result = await f.resolve();
    assert.equal(result.usedMatch, true); assert.equal(result.needsUnblock, true);
    assert.equal(f.calls.length, 2);
});

test('a membership change bypasses old official JSON and resolved URLs without changing the login session', async t => {
    const f = fixture(t);
    const official = type => response({ code: 200, data: [{ url: `https://cdn.test/full.${type}`, type, freeTrialInfo: null }] });
    f.state.handler = () => official('mp3');
    assert.equal((await f.resolve()).audioInfo.type, 'mp3');
    f.state.handler = () => official('flac');
    f.resolver.clearNeteaseResolvedAudioCache({ entitlementsChanged: true });
    assert.equal((await f.resolve()).audioInfo.type, 'flac');
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].url.searchParams.has('entitlementRevision'), false);
    assert.ok(f.calls[1].url.searchParams.has('entitlementRevision'));
    assert.equal(f.auth.authGeneration, 1);
    await f.resolve(); assert.equal(f.calls.length, 2);
    await f.resolver.invalidateNeteaseResolvedAudioCache(1);
    const cacheUrl = new URL(f.calls[1].url);
    assert.ok(cacheUrl.searchParams.has('accountNonce'));
    cacheUrl.searchParams.delete('accountNonce');
    assert.ok(f.invalidations.includes(cacheUrl.toString()));
});

test('late pre-renewal responses cannot overwrite the renewed resolver cache', async t => {
    const f = fixture(t); let finish;
    f.state.handler = () => new Promise(resolve => { finish = resolve; });
    const old = f.resolve(); await settle();
    f.resolver.clearNeteaseResolvedAudioCache({ entitlementsChanged: true });
    f.state.handler = () => response({ code: 200, data: [{ url: 'https://cdn.test/full.flac', type: 'flac', freeTrialInfo: null }] });
    assert.equal((await f.resolve()).audioInfo.type, 'flac');
    finish(response({ code: 200, data: [{ url: 'https://cdn.test/full.mp3', type: 'mp3', freeTrialInfo: null }] }));
    await old;
    assert.equal((await f.resolve()).audioInfo.type, 'flac'); assert.equal(f.calls.length, 2);
});

test('membership changes retain the short public match cache', async t => {
    const f = fixture(t); await f.resolve();
    f.resolver.clearNeteaseResolvedAudioCache({ entitlementsChanged: true });
    await f.resolve();
    assert.equal(f.matchCalls.length, 1);
    assert.equal(f.calls.filter(call => call.url.pathname === '/song/url/v1').length, 2);
});

test('expired URL invalidation targets the new public match key and permits one fresh resolution', async t => {
    const f = fixture(t); await f.resolve();
    await f.resolver.invalidateNeteaseResolvedAudioCache(1);
    const matchKeys = f.invalidations.filter(raw => new URL(raw).pathname === '/song/url/match');
    assert.ok(matchKeys.length > 0); assert.ok(matchKeys.every(raw => !new URL(raw).searchParams.has('cookie')));
    await f.resolve({ cacheScope: 'none' }); assert.equal(f.matchCalls.length, 2);
});

test('background 5xx failures cool for 30 seconds without another matching GET', async t => {
    const f = fixture(t); f.state.handler = () => response({ msg: 'cookie=synthetic-secret' }, 500);
    const first = await f.match(), second = await f.match();
    assert.equal(f.matchCalls.length, 2);
    assert.equal(first.error.failures.length, 2); assert.ok(first.error.failures.every(item => item.status === 500));
    assert.ok(second.error.failures.every(item => item.coolingDown));
    assert.ok(!JSON.stringify(first.error).includes('synthetic-secret'));
    f.state.now += 30_001; await f.match(); assert.equal(f.matchCalls.length, 4);
});

test('manual playback can immediately retry a background 5xx failure and clear it on success', async t => {
    const f = fixture(t); f.state.handler = () => response({}, 503);
    await f.match(idle, ['bikonoo']); f.state.handler = good;
    assert.equal((await f.match(manual, ['bikonoo'])).audioUrl, 'https://cdn.test/full.flac');
    assert.equal(f.matchCalls.length, 2);
    await f.match(idle, ['bikonoo']); assert.equal(f.matchCalls.length, 2);
});

test('a cooling source does not block later sources or change their configured order', async t => {
    const f = fixture(t); f.state.handler = url => url.searchParams.get('source') === 'bikonoo' ? response({}, 500) : good();
    const first = await f.match(); assert.equal(first.source, 'msls');
    await f.match();
    assert.deepEqual(f.matchCalls.map(call => call.url.searchParams.get('source')), ['bikonoo', 'msls']);
});

test('batch progress avoids replays and reports the actual winning source', async t => {
    const f = fixture(t);
    const [first, second] = MATCH_SOURCE_ORDERS.lossless;
    f.state.handler = () => response({ code: 200, data: 'https://cdn.test/second.mp3',
        source: second, attempted: [first, second], complete: false });
    const result = await f.match(manual, 'lossless');
    assert.equal(result.source, second);
    assert.equal(f.matchCalls.length, 1);
    assert.equal(f.matchCalls[0].url.searchParams.get('source'), first);
    assert.equal(f.matchCalls[0].url.searchParams.get('cascade').split(',')[0], second);
});

test('a completed batch miss stops; legacy APIs still fall back in order', async t => {
    const f = fixture(t);
    f.state.handler = () => response({ code: 500, data: [], attempted: ['msls'], complete: true });
    assert.equal((await f.match(manual, 'balanced')).audioUrl, '');
    await f.match(idle, 'balanced');
    assert.equal(f.matchCalls.length, 1);
    f.state.handler = url => url.searchParams.get('source') ? response({}, 500) : good();
    assert.equal((await f.match(manual, 'balanced', 2)).source, 'auto');
    assert.deepEqual(f.matchCalls.slice(1).map(x => x.url.searchParams.get('source')), MATCH_SOURCE_ORDERS.balanced);
});

test('an HTML gateway stops the batch, pauses prefetch and permits a manual retry', async t => {
    const f = fixture(t);
    f.state.handler = () => new Response('<html>private-gateway-text</html>');
    const result = await f.match(manual, 'balanced');
    assert.equal(result.error.userMessage, '音源服务暂时不可用');
    assert.doesNotMatch(result.error.message, /private-gateway-text/);
    await f.match(idle, 'balanced', 2);
    assert.equal(f.matchCalls.length, 1);
    f.state.handler = good;
    assert.ok((await f.match(manual, 'balanced', 2)).audioUrl);
});

for (const [reason, message] of [['no_match', '暂未找到可播放的音源'], ['rate_limited', '请求过于频繁，请稍后重试'],
    ['circuit_open', '音源服务暂时不可用'], ['timeout', '音源请求超时，请稍后重试']]) {
    test('completed batch diagnostics: ' + reason, async t => {
        const f = fixture(t);
        f.state.handler = () => response({ code: 500, reason, msg: 'private-text', data: [],
            attempted: ['one', 'two', '<unsafe>'], complete: true });
        const { error } = await f.match(manual, 'balanced');
        assert.equal(error.userMessage, message);
        assert.match(error.message, /批量\[one,two\]/);
        assert.ok(error.message.includes(reason));
        assert.doesNotMatch(error.message, /unsafe|private-text/);
        assert.equal(f.matchCalls.length, 1);
    });
}

test('HTTP 500 match reasons are diagnostic, not endpoint failures or raw server text', async t => {
    const f = fixture(t);
    const data = { reason: 'no_match', msg: 'private-text' };
    f.state.handler = () => response(data, 500, { 'content-type': 'application/json', 'content-length': String(JSON.stringify(data).length) });
    const { error } = await f.match(manual, ['one', 'two']);
    assert.equal(f.matchCalls.length, 2);
    assert.equal(error.userMessage, '暂未找到可播放的音源');
    assert.doesNotMatch(error.message, /private-text/);
});

const partialTimeout = () => response({ code: 500, reason: 'timeout', complete: false,
    attempted: MATCH_SOURCE_ORDERS.balanced.slice(0, 2), data: [] });

test('partial timeout preserves two ordered chances then sweeps only untested sources', async t => {
    const f = fixture(t), order = MATCH_SOURCE_ORDERS.balanced;
    f.state.handler = url => url.searchParams.has('cascade') ? partialTimeout()
        : url.searchParams.has('source') ? response({}, 500) : good();
    const result = await f.match(manual, 'balanced');
    assert.ok(result.audioUrl);
    assert.deepEqual(f.matchCalls.map(c => c.url.searchParams.get('source')), [order[0], order[2], order[3], null]);
    assert.equal(f.matchCalls.at(-1).url.searchParams.get('skip'), order.slice(0, 4).join(','));
});

test('recovery shares a single clock, not a fresh timeout per source', async t => {
    const f = fixture(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    f.state.handler = url => {
        if (url.searchParams.has('cascade')) return partialTimeout();
        if (f.matchCalls.length === 2) { f.state.now += 12000; return response({}, 500); }
        return new Promise(() => {});
    };
    const pending = f.match(manual, 'balanced');
    for (let i = 0; i < 15; i++) await settle();
    t.mock.timers.tick(4000);
    assert.equal((await pending).error.userMessage, '音源请求超时，请稍后重试');
    assert.equal(f.matchCalls.length, 3);
});

test('switching tracks cancels the active recovery without starting the sweep', async t => {
    const f = fixture(t), controller = new AbortController();
    f.state.handler = url => url.searchParams.has('cascade') ? partialTimeout() : new Promise(() => {});
    const pending = f.match({signal: controller.signal}, 'balanced');
    for (let i = 0; i < 15; i++) await settle();
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(f.matchCalls.length, 2);
});

test('gateway outages stop batch retries and pause only background matching', async t => {
    const f = fixture(t);
    f.state.handler = () => response({}, 503);
    await f.match(idle, 'balanced');
    await f.match(idle, 'balanced', 2);
    assert.equal(f.matchCalls.length, 1);
    f.state.now += 3001;
    await f.match(idle, 'balanced', 2);
    assert.equal(f.matchCalls.length, 2);
    f.state.handler = good;
    assert.ok((await f.match(manual, 'balanced')).audioUrl);
    assert.ok((await f.match(idle, 'balanced', 3)).audioUrl);
});

test('HTTP 429 stops the match endpoint across songs without blocking official playback', async t => {
    const f = fixture(t);
    f.state.handler = () => response({}, 429, { 'Retry-After': '3' });
    await f.match(manual, 'balanced');
    await f.match(manual, 'balanced', 2);
    assert.equal(f.matchCalls.length, 1);
    f.state.handler = () => response({ code: 200, data: [{ url: 'https://cdn.test/direct.mp3' }] });
    assert.equal((await f.resolve()).usedMatch, false);
    f.state.now += 3001;
    f.state.handler = good;
    assert.ok((await f.match(manual, 'balanced', 2)).audioUrl);
});

for (const retryAfter of ['90', new Date(2_000_000 + 90_000).toUTCString()]) {
    test(`429 preserves Retry-After for background and manual attempts (${retryAfter})`, async t => {
        const f = fixture(t); f.state.handler = () => response({}, 429, { 'Retry-After': retryAfter });
        await f.match(idle, ['bikonoo']); f.state.now += 30_001;
        const result = await f.match(manual, ['bikonoo']);
        assert.equal(f.matchCalls.length, 1); assert.equal(result.error.failures[0].status, 429);
        assert.match(result.error.message, /60秒/);
        f.state.now += 60_000; f.state.handler = good; await f.match(manual, ['bikonoo']);
        assert.equal(f.matchCalls.length, 2);
    });
}

test('429 without a valid Retry-After falls back to a short nonpersistent cooldown', async t => {
    const f = fixture(t); f.state.handler = () => response({}, 429, { 'Retry-After': 'invalid' });
    await f.match(idle, ['bikonoo']); await f.match(manual, ['bikonoo']); assert.equal(f.matchCalls.length, 1);
    f.state.now += 30_001; await f.match(manual, ['bikonoo']); assert.equal(f.matchCalls.length, 2);
});

test('cooldowns are scoped by song, source, quality and account session', async t => {
    const f = fixture(t); f.state.handler = () => response({}, 500);
    await f.match(idle, ['bikonoo'], 1); await f.match(idle, ['bikonoo'], 2);
    await f.match(idle, ['msls'], 1); await f.match(idle, ['bikonoo'], 1, 'exhigh');
    f.auth.authGeneration++; await f.match(idle, ['bikonoo'], 1);
    f.auth.neteaseCookie = 'MUSIC_U=other'; await f.match(idle, ['bikonoo'], 1);
    assert.equal(f.matchCalls.length, 6);
});

test('aborting an in-flight request records no failure cooldown', async t => {
    const f = fixture(t), controller = new AbortController();
    f.state.handler = () => new Promise(() => {});
    const pending = f.match({ ...idle, signal: controller.signal }, ['bikonoo']); await settle();
    controller.abort(); await assert.rejects(pending, { name: 'AbortError' });
    f.state.handler = good; await f.match(idle, ['bikonoo']); assert.equal(f.matchCalls.length, 2);
});

test('clear/logout prevents a late failure from repopulating a new session cooldown', async t => {
    const f = fixture(t); let finish;
    f.state.handler = () => new Promise(resolve => { finish = resolve; });
    const pending = f.match(idle, ['bikonoo']); await settle();
    f.resolver.clearNeteaseResolvedAudioCache(); finish(response({}, 500)); await pending;
    f.state.handler = good; await f.match(idle, ['bikonoo']); assert.equal(f.matchCalls.length, 2);
});

test('parallel matching requests share the same network request and preserve cancellation leases', async t => {
    const f = fixture(t), controller = new AbortController(); let finish;
    f.state.handler = () => new Promise(resolve => { finish = resolve; });
    const background = f.match({ ...idle, signal: controller.signal }, ['bikonoo']); await settle();
    const playback = f.match(manual, ['bikonoo']); await settle();
    controller.abort(); await assert.rejects(background, { name: 'AbortError' });
    finish(good()); assert.equal((await playback).source, 'bikonoo'); assert.equal(f.matchCalls.length, 1);
});

test('failure bookkeeping is bounded rather than accumulating every failed song', async t => {
    const f = fixture(t); f.state.handler = () => response({}, 500);
    for (let id = 0; id < 205; id++) await f.match(idle, ['bikonoo'], id);
    await f.match(idle, ['bikonoo'], 0); await f.match(idle, ['bikonoo'], 204);
    assert.equal(f.matchCalls.length, 206);
    assert.equal(f.indexedDB.stores.get('metadata').size, 0);
});

test('API errors and trial-only results stay distinguishable without retaining response text', async t => {
    const f = fixture(t); f.state.handler = () => response({ code: 500, msg: 'MUSIC_U=synthetic-secret' });
    const api = await f.match(idle, ['bikonoo']);
    assert.equal(api.error.failures[0].apiCode, 500); assert.ok(!api.error.message.includes('synthetic-secret'));
    f.resolver.clearNeteaseResolvedAudioCache(); f.state.handler = () => response({ code: 200, data: 'https://cdn.test/jd-musicrep-ts/trial.mp3' });
    const trial = await f.match(idle, ['bikonoo']); assert.equal(trial.skippedTrial, true); assert.match(trial.error.message, /试听/);
});

test('full resolution retains matching failure details instead of silently returning no URL', async t => {
    const f = fixture(t); f.state.handler = url => url.pathname === '/song/url/v1'
        ? response({ code: 200, data: [{ url: null }] }) : response({}, 500);
    const result = await f.resolve();
    assert.equal(result.candidates.length, 0); assert.equal(result.error.code, 'AUDIO_URL_UNAVAILABLE');
    assert.deepEqual(result.error.failures.map(item => item.status), [500, 500]);
    assert.match(result.error.message, /bikonoo: HTTP 500/);
});

test('lyric lookup prefers one standard URL and falls back to the playing MP3 on trials', async t => {
    const f = fixture(t), signal = new AbortController().signal;
    const url = 'https://cdn.test/full.mp3';
    const song = { candidates:[url], audioInfo:{br:128004,type:'mp3'} };
    assert.deepEqual(await f.resolver.lyricSampleSource(1,song,signal), {url});
    assert.equal(f.calls.length,0);
    song.audioInfo.br = 320000;
    f.state.handler = () => response({code:200,data:[{id:1,url:'https://cdn.test/trial.mp3',freeTrialInfo:{}}]});
    assert.deepEqual(await f.resolver.lyricSampleSource(1,song,signal), {url});
    assert.equal(f.calls.length,1);
    assert.equal(f.calls[0].url.searchParams.get('level'),'standard');
    assert.equal(f.calls[0].url.searchParams.has('cookie'),false);
    assert.equal(f.matchCalls.length,0);
    f.state.handler = () => response({code:200,data:[{id:2,url:'https://cdn.test/sample.mp3'}]});
    assert.deepEqual(await f.resolver.lyricSampleSource(2,song,signal), {url:'https://cdn.test/sample.mp3'});
});

test('matched MP3 reuses playback, matched lossless uses at most one separately verified reference', async t => {
    const f = fixture(t), signal = new AbortController().signal;
    const song = { usedMatch:true, matchSource:'other', candidates:['https://cdn.test/a.mp3'] };
    assert.deepEqual(await f.resolver.lyricSampleSource(1,song,signal), {url:song.candidates[0]});
    assert.equal(f.calls.length,0);
    song.candidates = ['https://cdn.test/full.flac'];
    f.state.handler = () => response({code:200,data:'https://cdn.test/sample.mp3'});
    const ref = await f.resolver.lyricSampleSource(1,song,signal);
    const first = MATCH_SOURCE_ORDERS.alignment[0];
    assert.equal(f.calls.length,first ? 1 : 0);
    if (!first) return assert.equal(ref,null);
    assert.equal(f.matchCalls[0].url.searchParams.get('source'),first);
    assert.equal(f.matchCalls[0].url.searchParams.has('cookie'),false);
    assert.equal(ref.verify,true);
});
