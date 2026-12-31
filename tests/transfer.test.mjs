import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransfer } from '../src/audio/transfer.js';
import { createPrefetch } from '../src/audio/prefetch.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const transfer = createTransfer();

test('audio transfer respects both declared and streaming size limits', async () => {
    globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3, 4]));
    const complete = await transfer.fetchAudioDataWithFallback(['https://cdn.test/a'], { maxBytes: 10 });
    assert.equal(complete.buffer.byteLength, 4);
    const limited = await transfer.fetchAudioDataWithFallback(['https://cdn.test/a'], { maxBytes: 2 });
    assert.equal(limited.tooLarge, true);
    assert.equal(limited.buffer, null);
    globalThis.fetch = async () => new Response(null, { headers: { 'content-length': '1000' } });
    assert.equal((await transfer.fetchAudioDataWithFallback(['https://cdn.test/a'], { maxBytes: 10 })).tooLarge, true);
});

test('header/body stalls time out, and cancellation interrupts backoff immediately', async () => {
    globalThis.fetch = () => new Promise(() => {});
    await assert.rejects(transfer.fetchAudioDataWithFallback(['https://cdn.test/a'], { headerTimeoutMs: 5 }), error => error.code === 'AUDIO_STALLED');
    globalThis.fetch = async () => new Response(new ReadableStream({ start() {} }));
    await assert.rejects(transfer.fetchAudioDataWithFallback(['https://cdn.test/a'], { idleTimeoutMs: 5 }), error => error.code === 'AUDIO_STALLED');
    const controller = new AbortController();
    const waiting = transfer.abortableDelay(10000, controller.signal);
    controller.abort();
    await assert.rejects(waiting, { name: 'AbortError' });
});

function prefetchFixture(size = 1024, lyrics) {
    globalThis.window = {};
    globalThis.matchMedia = () => ({ matches: false });
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
    const auth = { neteaseQuality: 'exhigh', neteaseCookie: '', authGeneration: 1 };
    const queue = { playlist: [{ name: 'current' }, { netease: true, songId: 2, name: 'next', songData: { id: 2, size } }], curIdx: 0, playMode: 0,
        getNextPlaylistIndex: () => 1, indexOfTrack(track) { return this.playlist.indexOf(track); } };
    const calls = { urls: 0, bodies: 0, invalidations: 0 };
    const logs = [];
    const resolved = { audioInfo: { url: 'https://cdn.test/a', size }, audioUrl: 'https://cdn.test/a', candidates: ['https://cdn.test/a'] };
    const resolver = {
        getNeteaseMatchStrategy: () => 'balanced',
        resolveNeteaseAudioUrlWithTimeout: async () => { calls.urls++; return resolved; },
        invalidateNeteaseResolvedAudioCache: async () => { calls.invalidations++; }
    };
    const transfers = {
        awaitWithSignal: transfer.awaitWithSignal,
        fetchAudioDataWithFallback: async () => { calls.bodies++; return { buffer: new ArrayBuffer(8), byteLength: 8, audioUrl: 'https://cdn.test/a' }; }
    };
    const playback = { getActiveCustomLoop: () => null, playbackState: { isPlaying: true } };
    const prefetch = createPrefetch({ auth, queue, resolver, playback, lyrics: lyrics || { prefetchLyricById() {}, cancelLyricPrefetch() {} },
        songDetails: { cancelPrefetch() {}, reset() {}, refresh() {} }, transfer: transfers, debug: { log(message) { logs.push(message); } } });
    return { prefetch, auth, queue, calls, resolver, transfers, resolved, playback, logs };
}

test('stream warmup hands off the same verified resource without another lookup', async t => {
    const f = prefetchFixture();
    const previous = globalThis.document;
    t.after(() => { globalThis.document = previous; });
    const element = Object.assign(new EventTarget(), { setAttribute() {}, removeAttribute() {}, load() {}, pause() {} });
    globalThis.document = { hidden: false, createElement: () => element };
    Object.assign(f.playback, { playbackPreference: 'stream', canWarmNextStream: true });
    const url = 'https://cdn.test/verified.mp3';
    f.resolver.verifiedVersion = (id, original, level, stream) => {
        assert.deepEqual([id, level, stream], [2, 'exhigh', true]);
        return { audioInfo: { url }, candidates: [url], backup: original };
    };
    f.prefetch.prewarmNextNeteaseSongUrl();
    await tick();
    f.prefetch.onPlaybackProgress(4);
    f.prefetch.onPlaybackProgress(3);
    const taken = await f.prefetch.takeNeteasePreload(2, { preferStream: true });
    t.after(() => taken?.media?.dispose());
    assert.equal(taken.media.url, url);
    assert.equal(taken.resolved.audioInfo.url, url);
    assert.equal(taken.resolved.backup.audioInfo.url, f.resolved.audioInfo.url);
    assert.equal(f.calls.urls, 1);
    assert.equal(f.calls.bodies, 0);
});

function backgroundFixture(t, size) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = prefetchFixture(size);
    const previous = globalThis.document;
    const page = globalThis.document = Object.assign(new EventTarget(), { hidden: false });
    t.after(() => { globalThis.document = previous; });
    f.queue.currentTrack = Object.assign(f.queue.playlist[0], { netease: true, songId: 1 });
    Object.assign(f.playback, {
        playbackPreference: 'complete', audioContextRunning: true, audioBuffer: { duration: 120 },
        _currentPlayActionToken: 1, remaining: 30, getCurrentTime() { return 120 - this.remaining; }
    });
    f.playback.playbackState.duration = 120;
    f.prefetch.initialize();
    f.setHidden = hidden => {
        page.hidden = hidden;
        page.dispatchEvent(new Event('visibilitychange'));
    };
    return f;
}

test('hidden playback shares the URL, body and foreground attempt after a size update', async t => {
    const f = backgroundFixture(t, 0);
    f.setHidden(true);
    f.resolved.audioInfo.size = 1024;
    f.prefetch.prewarmNextNeteaseSongUrl();
    await tick();
    f.playback.remaining = 22;
    t.mock.timers.tick(8000);
    assert.equal(f.calls.bodies, 0);
    f.playback.remaining = 14;
    t.mock.timers.tick(8000);
    assert.ok(f.prefetch.nextSongFetchPromise);
    f.setHidden(false);
    f.prefetch.onPlaybackProgress(14);
    f.setHidden(true);
    t.mock.timers.tick(9000);
    await tick();
    assert.equal(f.calls.urls, 1);
    assert.equal(f.calls.bodies, 1);
    assert.ok((await f.prefetch.takeNeteasePreload(2)).ab);
});

test('hidden timer checks the audio clock and follows the new next track at the 16 MiB boundary', async t => {
    const f = backgroundFixture(t);
    f.setHidden(true);
    f.queue.playlist[1] = { netease: true, songId: 3, songData: { size: 16 * 1024 * 1024 } };
    f.prefetch.retargetNextPreload();
    f.playback.remaining = 27;
    t.mock.timers.tick(5100);
    assert.equal(f.calls.urls, 0);
    f.playback.remaining = 24;
    t.mock.timers.tick(3000);
    await tick();
    assert.equal(f.calls.bodies, 1);
    assert.ok((await f.prefetch.takeNeteasePreload(3)).ab);
});

test('pause, context suspension, seek and visibility changes replace the pending wakeup', async t => {
    const f = backgroundFixture(t, 0);
    f.setHidden(true);
    f.playback.remaining = 24;
    f.playback.playbackState.isPlaying = false;
    f.prefetch.syncBackgroundPrefetch();
    t.mock.timers.tick(6000);
    f.playback.playbackState.isPlaying = true;
    f.playback.audioContextRunning = false;
    f.prefetch.syncBackgroundPrefetch();
    t.mock.timers.tick(6000);
    f.playback.audioContextRunning = true;
    f.prefetch.syncBackgroundPrefetch();
    f.playback.remaining = 80;
    f.prefetch.syncBackgroundPrefetch();
    t.mock.timers.tick(10000);
    f.setHidden(false);
    f.playback.remaining = 23;
    t.mock.timers.tick(60000);
    assert.equal(f.calls.urls, 0);
    f.setHidden(true);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(f.calls.bodies, 1);
});

test('hidden prefetch uses current credentials and quality and keeps the mobile size cap', async t => {
    const f = backgroundFixture(t, 33 * 1024 * 1024);
    globalThis.matchMedia = () => ({ matches: true });
    f.playback.remaining = 20;
    const resolved = [];
    f.resolver.resolveNeteaseAudioUrlWithTimeout = async (id, cookie, level) => {
        resolved.push([id, cookie, level]);
        return f.resolved;
    };
    f.setHidden(true);
    f.auth.authGeneration++;
    f.auth.neteaseCookie = 'new';
    f.prefetch.cancelNextPreload();
    f.auth.neteaseQuality = 'lossless';
    f.prefetch.cancelNextPreload();
    t.mock.timers.tick(1);
    await tick();
    assert.deepEqual(resolved, [[2, 'new', 'lossless']]);
    assert.equal(f.calls.bodies, 0);
    assert.equal(f.prefetch.nextPreloadStatus, 'url-ready');
});

test('hidden playback ignores streaming, local, looping, missing or stale targets', t => {
    const f = backgroundFixture(t);
    const { playback, queue } = f;
    f.setHidden(true);
    playback.remaining = 10;
    playback._currentPlayActionToken++;
    t.mock.timers.tick(20000);
    for (const [object, key, value] of [
        [playback, 'playbackPreference', 'stream'], [playback, 'isStreaming', true],
        [queue, 'currentTrack', { file: {} }], [queue.playlist, 1, { file: {} }],
        [queue, 'playMode', 2], [playback, 'getActiveCustomLoop', () => ({ start: 1, end: 4 })],
        [queue, 'getNextPlaylistIndex', () => null], [queue, 'getNextPlaylistIndex', () => 0]
    ]) {
        const saved = object[key];
        object[key] = value;
        f.prefetch.syncBackgroundPrefetch();
        t.mock.timers.tick(20000);
        assert.equal(f.calls.urls, 0, key);
        assert.equal(f.prefetch.nextPreloadKind, 'none', key);
        object[key] = saved;
    }
});

test('repeated progress updates share one URL, audio and lyric request', async () => {
    const ids = [];
    const f = prefetchFixture(1024, { prefetchLyricById(id) { ids.push(id); }, cancelLyricPrefetch() {} });
    f.prefetch.onPlaybackProgress(26);
    assert.equal(f.calls.urls, 0);
    for (let i = 0; i < 120; i++) f.prefetch.onPlaybackProgress(9);
    await f.prefetch.nextSongFetchPromise;
    f.prefetch.onPlaybackProgress(3);
    assert.equal(f.calls.urls, 1);
    assert.equal(f.calls.bodies, 1);
    assert.deepEqual(ids, [2]);
    f.prefetch.beginOnlineTrack(2);
    assert.ok((await f.prefetch.takeNeteasePreload(2)).ab);
    assert.equal(f.calls.bodies, 1);
});

test('local handoff consumes the selected file once', async () => {
    const f = prefetchFixture();
    const bytes = new ArrayBuffer(8);
    const track = { name: 'local.wav', file: { size: 8, arrayBuffer: async () => bytes } };
    f.queue.playlist[1] = track;
    f.prefetch.onPlaybackProgress(10);
    assert.equal(await f.prefetch.takeLocalPreload(1, track), bytes);
    assert.equal(await f.prefetch.takeLocalPreload(1, track), null);
    assert.equal(f.calls.urls, 0);
});

test('lyrics start with full next-audio prefetch, not URL prewarm, and do not delay the audio', async () => {
    const ids = []; let active = false;
    const lyrics = { prefetchLyricById(id) { ids.push(id); active = true; }, cancelLyricPrefetch() { active = false; } };
    const { prefetch, calls } = prefetchFixture(1024, lyrics);
    prefetch.prewarmNextNeteaseSongUrl(); await tick(); assert.deepEqual(ids, []);
    await prefetch.prefetchNextSong(1); await prefetch.nextSongFetchPromise; await tick();
    assert.deepEqual(ids, [2]); assert.equal(prefetch.hasPreloaded, true); assert.equal(active, true);
    await prefetch.prefetchNextSong(1); assert.deepEqual(ids, [2]); assert.equal(calls.bodies, 1);
    prefetch.cancelNextPreload(); assert.equal(active, false);
});

test('local files and loop modes never launch next-song lyric prefetch', async () => {
    const ids = [], lyrics = { prefetchLyricById: id => ids.push(id), cancelLyricPrefetch() {} };
    const local = prefetchFixture(1024, lyrics);
    local.queue.playlist[1] = { name: 'local.wav', file: { size: 8, arrayBuffer: async () => new ArrayBuffer(8) } };
    await local.prefetch.prefetchNextSong(1); await local.prefetch.nextSongFetchPromise; await tick();
    assert.deepEqual(ids, []);
    for (const custom of [false, true]) {
        const f = prefetchFixture(1024, lyrics); f.queue.playMode = custom ? 0 : 2;
        f.playback.getActiveCustomLoop = () => custom ? { start: 1, end: 2 } : null;
        await f.prefetch.prefetchNextSong(1);
    }
    assert.deepEqual(ids, []);
});

test('synchronous URL setup failure releases the target for a later prewarm without retrying by itself', async () => {
    const f = prefetchFixture();
    const resolve = f.resolver.resolveNeteaseAudioUrlWithTimeout;
    f.resolver.resolveNeteaseAudioUrlWithTimeout = () => { throw new Error('private value'); };
    f.prefetch.prewarmNextNeteaseSongUrl();
    await tick();
    assert.equal(f.prefetch.nextPreloadStatus, 'failed');
    assert.equal(f.logs.length, 1);
    assert.doesNotMatch(f.logs[0], /private value/);
    f.resolver.resolveNeteaseAudioUrlWithTimeout = resolve;
    f.prefetch.prewarmNextNeteaseSongUrl();
    f.prefetch.prewarmNextNeteaseSongUrl();
    await tick();
    assert.equal(f.prefetch.nextPreloadStatus, 'url-ready');
    assert.equal(f.calls.urls, 1);
    assert.equal(f.calls.bodies, 0);
});

test('a cancelled prewarm throwing synchronously cannot mark a replacement as failed', async () => {
    const f = prefetchFixture();
    const resolve = f.resolver.resolveNeteaseAudioUrlWithTimeout;
    f.resolver.resolveNeteaseAudioUrlWithTimeout = () => {
        f.prefetch.cancelNextPreload({ silent: true });
        f.resolver.resolveNeteaseAudioUrlWithTimeout = resolve;
        f.prefetch.prewarmNextNeteaseSongUrl();
        throw new DOMException('cancelled', 'AbortError');
    };
    f.prefetch.prewarmNextNeteaseSongUrl();
    assert.equal(f.prefetch.nextPreloadStatus, 'url-loading');
    assert.equal(f.logs.length, 0);
    await tick();
    assert.equal(f.prefetch.nextPreloadStatus, 'url-ready');
});

test('playback promotes and takes a pending URL without starting a second resolution or a body', async () => {
    const f = prefetchFixture();
    const pending = Promise.withResolvers();
    let priority;
    f.resolver.resolveNeteaseAudioUrlWithTimeout = (id, cookie, level, options) => {
        f.calls.urls++;
        priority = options.requestPriority;
        return pending.promise;
    };
    f.prefetch.prewarmNextNeteaseSongUrl();
    assert.equal(priority.value, 'idle');
    f.prefetch.beginOnlineTrack(2);
    const taking = f.prefetch.takeNeteasePreload(2, { preferStream: true });
    assert.equal(priority.value, 'interactive');
    pending.resolve(f.resolved);
    assert.deepEqual((await taking).resolved.candidates, f.resolved.candidates);
    assert.equal(f.calls.urls, 1);
    assert.equal(f.calls.bodies, 0);
    assert.equal(await f.prefetch.takeNeteasePreload(2), null);
});

test('a pending URL cannot be adopted after cancellation, account or quality changes', async () => {
    for (const change of ['cancel', 'account', 'quality']) {
        const f = prefetchFixture();
        const pending = Promise.withResolvers(), controller = new AbortController();
        f.resolver.resolveNeteaseAudioUrlWithTimeout = () => pending.promise;
        f.prefetch.prewarmNextNeteaseSongUrl();
        const taking = f.prefetch.takeNeteasePreload(2, { signal: controller.signal });
        if (change === 'cancel') controller.abort();
        if (change === 'account') f.auth.authGeneration++;
        if (change === 'quality') f.auth.neteaseQuality = 'lossless';
        pending.resolve(f.resolved);
        if (change === 'cancel') await assert.rejects(taking, { name: 'AbortError' });
        else assert.equal(await taking, null);
        f.prefetch.cancelNextPreload();
    }
});

test('URL prewarm and body download share one resolution; repeated requests do not redownload', async () => {
    const { prefetch, calls, queue } = prefetchFixture();
    prefetch.prewarmNextNeteaseSongUrl();
    await tick();
    await prefetch.prefetchNextSong(1);
    await prefetch.nextSongFetchPromise;
    await tick();
    assert.equal(calls.urls, 1);
    assert.equal(calls.bodies, 1);
    assert.equal(prefetch.hasPreloaded, true);
    await prefetch.prefetchNextSong(1);
    assert.equal(calls.bodies, 1);
    const compressed = prefetch.takeNextPreloadedRawData(1, queue.playlist[1], 2, 'exhigh');
    assert.ok(compressed);
    assert.equal(calls.bodies, 1);
});

test('oversize online audio keeps only the URL, never opens the body request', async () => {
    const { prefetch, calls } = prefetchFixture(100 * 1024 * 1024);
    await prefetch.prefetchNextSong(1);
    await prefetch.nextSongFetchPromise;
    await tick();
    assert.equal(calls.urls, 1);
    assert.equal(calls.bodies, 0);
    assert.equal(prefetch.nextPreloadStatus, 'url-ready');
    assert.equal(prefetch.nextSongRawData, null);
});

test('an in-flight next-song body survives index remapping without a second download', async () => {
    const f = prefetchFixture(); let finish;
    f.transfers.fetchAudioDataWithFallback = () => { f.calls.bodies++; return new Promise(resolve => { finish = resolve; }); };
    await f.prefetch.prefetchNextSong(1); await tick();
    const target = f.queue.playlist[1];
    f.queue.playlist.unshift({ name: 'inserted base row' }); f.queue.curIdx++;
    f.prefetch.retargetNextPreload(); assert.equal(f.prefetch.nextPreloadIndex, 2);
    finish({ buffer: new ArrayBuffer(8), byteLength: 8, audioUrl: 'https://cdn.test/a' });
    await f.prefetch.nextSongFetchPromise; await tick();
    assert.equal(f.prefetch.hasPreloaded, true); assert.equal(f.calls.bodies, 1); assert.equal(f.calls.urls, 1);
    assert.ok(f.prefetch.takeNextPreloadedRawData(2, target, 2, 'exhigh'));
});

test('an expired URL refreshes once; an account change prevents late preload adoption', async () => {
    const state = prefetchFixture();
    state.transfers.fetchAudioDataWithFallback = async () => { state.calls.bodies++; throw Object.assign(new Error('expired'), { status: 403 }); };
    await state.prefetch.prefetchNextSong(1);
    await state.prefetch.nextSongFetchPromise.catch(() => {});
    await tick();
    assert.equal(state.calls.invalidations, 1);
    assert.equal(state.calls.urls, 2);
    assert.equal(state.calls.bodies, 2);
    assert.equal(state.prefetch.nextPreloadStatus, 'failed');
    const late = prefetchFixture();
    let finish;
    late.transfers.fetchAudioDataWithFallback = () => new Promise(resolve => { finish = resolve; });
    await late.prefetch.prefetchNextSong(1);
    await tick();
    late.auth.authGeneration++;
    finish({ buffer: new ArrayBuffer(8), audioUrl: 'https://cdn.test/a' });
    await late.prefetch.nextSongFetchPromise.catch(() => {});
    await tick();
    assert.equal(late.prefetch.hasPreloaded, false);
    assert.equal(late.prefetch.nextSongRawData, null);
    late.prefetch.cancelNextPreload();
});

test('playback takes an in-flight preload once, without another resolution or body request', async () => {
    const f = prefetchFixture(); let finish;
    f.transfers.fetchAudioDataWithFallback = () => { f.calls.bodies++; return new Promise(resolve => { finish = resolve; }); };
    await f.prefetch.prefetchNextSong(1); await tick();
    const taking = f.prefetch.takeNeteasePreload(2);
    const buffer = new ArrayBuffer(8);
    finish({ buffer, byteLength: 8, audioUrl: 'https://cdn.test/a' });
    const result = await taking;
    assert.equal(result.ab, buffer); assert.equal(f.calls.urls, 1); assert.equal(f.calls.bodies, 1);
    assert.equal(f.prefetch.nextSongRawData, null);
    assert.equal(await f.prefetch.takeNeteasePreload(2), null);
    assert.equal(Object.getOwnPropertyDescriptor(f.prefetch, 'hasPreloaded').set, undefined);
});

test('preload cancellation invalidates state before synchronous cleanup and repeated cancel is safe', async () => {
    const f = prefetchFixture(); let finish, observed = false;
    f.transfers.fetchAudioDataWithFallback = (urls, { signal }) => new Promise(resolve => {
        finish = resolve;
        signal.addEventListener('abort', () => {
            observed = true;
            assert.equal(f.prefetch.nextPreloadKind, 'none');
            assert.equal(f.prefetch.nextSongRawData, null);
            assert.equal(f.prefetch.nextSongFetchPromise, null);
        }, { once: true });
    });
    await f.prefetch.prefetchNextSong(1); await tick();
    const task = f.prefetch.nextSongFetchPromise;
    f.prefetch.cancelNextPreload();
    assert.equal(observed, true);
    const descriptor = Object.getOwnPropertyDescriptor(f.prefetch, 'nextPreloadStatus');
    assert.equal(descriptor.set, undefined);
    f.prefetch.cancelNextPreload();
    assert.equal(f.prefetch.nextPreloadKind, 'none');
    assert.equal(f.prefetch.nextSongRawData, null);
    finish({ buffer: new ArrayBuffer(8), byteLength: 8 });
    await assert.rejects(task, error => error.stale);
});

test('cancelling an acquiring consumer cannot publish a late preload to another account', async () => {
    const f = prefetchFixture(); let finish;
    f.transfers.fetchAudioDataWithFallback = () => new Promise(resolve => { finish = resolve; });
    await f.prefetch.prefetchNextSong(1); await tick();
    const controller = new AbortController();
    const taking = f.prefetch.takeNeteasePreload(2, { signal: controller.signal });
    controller.abort(); await assert.rejects(taking, { name: 'AbortError' });
    f.auth.authGeneration++;
    const task = f.prefetch.nextSongFetchPromise;
    finish({ buffer: new ArrayBuffer(8), byteLength: 8 });
    await assert.rejects(task, error => error.stale);
    await tick(); assert.equal(f.prefetch.hasPreloaded, false);
    f.prefetch.cancelNextPreload();
});
