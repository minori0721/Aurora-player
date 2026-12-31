import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransfer } from '../src/audio/transfer.js';
import { createMetadata } from '../src/audio/metadata.js';
import { createOnlinePlayback } from '../src/audio/online.js';
import { createAudioQualityProbe, describeAudioQualityFromInfo, describeDecodedQuality, parseFlacStreamInfoFromBuffer } from '../src/audio/quality.js';
import { FakeElement } from './helpers/host.mjs';
import { mp3Fixture } from './helpers/mp3.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const transfer = createTransfer();
function flacHeader(sampleRate = 44100, bits = 16, channels = 2) {
    const bytes = new Uint8Array(42);
    bytes.set([102, 76, 97, 67, 128, 0, 0, 34]);
    bytes[18] = sampleRate >> 12;
    bytes[19] = sampleRate >> 4;
    bytes[20] = (sampleRate & 15) << 4 | (channels - 1) << 1 | (bits - 1) >> 4;
    bytes[21] = (bits - 1 & 15) << 4;
    return bytes.buffer;
}
function partialResponse(buffer, headers = {}) {
    return new Response(buffer, { status: 206, headers: { 'content-range': `bytes 0-${buffer.byteLength - 1}/1000000`, ...headers } });
}

test('local quality uses only the probe after the decoder takes ownership of the file', () => {
    const metadata = createMetadata();
    const decoded = { duration: 1, sampleRate: 48000, numberOfChannels: 2 };
    const wav = new ArrayBuffer(44), header = new DataView(wav);
    header.setUint32(0, 0x52494646);
    header.setUint32(8, 0x57415645);
    header.setUint32(12, 0x666d7420);
    header.setUint32(16, 16, true);
    header.setUint16(22, 2, true);
    header.setUint32(24, 44100, true);
    header.setUint16(34, 16, true);
    for (const [name, data, label] of [
        ['track.mp3', new ArrayBuffer(40000), 'MP3 320kbps'],
        ['track.wav', wav, 'WAV 44.1kHz/16bit'],
        ['track.flac', flacHeader(96000, 24), 'FLAC 96kHz/24bit'],
        ['partial.flac', new ArrayBuffer(8), 'FLAC'],
        ['partial.wav', new ArrayBuffer(8), 'WAV']
    ]) {
        metadata.resetQuality();
        const probe = createAudioQualityProbe(data, name);
        structuredClone(data, { transfer: [data] });
        metadata.setLocalQuality(probe, decoded);
        assert.equal(metadata.currentAudioQuality, label);
    }
});

test('incomplete probes use available API fields without inventing source precision', () => {
    for (const type of ['FLAC', 'WAV']) {
        const probe = createAudioQualityProbe(new ArrayBuffer(8), '', { type });
        const result = describeDecodedQuality(probe, { sampleRate: 48000 }, { sr: 44100 });
        assert.equal(result.label, type + ' 44.1kHz');
        assert.equal(result.decodedSampleRate, 48000);
    }
    const unknown = createAudioQualityProbe(new ArrayBuffer(0), '');
    assert.equal(describeDecodedQuality(unknown, {}).label, '音频');
    const mp3 = createAudioQualityProbe(new ArrayBuffer(0), 'track.mp3');
    assert.equal(describeDecodedQuality(mp3, {}, { br: 192000 }).label, 'MP3 192kbps');
});

test('stream headers describe actual FLAC precision without assuming API or decoded precision', () => {
    for (const [rate, bits] of [[44100, 16], [96000, 24], [192000, 24]]) {
        const info = parseFlacStreamInfoFromBuffer(flacHeader(rate, bits));
        assert.deepEqual(info, { sampleRate: rate, bitsPerSample: bits, channels: 2 });
        const label = describeAudioQualityFromInfo({ type: 'flac', sr: 48000 }, 'https://cdn.test/a', info).label;
        assert.ok(label.endsWith(`/${bits}bit`));
        assert.ok(!label.includes('48kHz'));
    }
    assert.equal(describeAudioQualityFromInfo({ type: 'flac', sr: 44100, bits: 24 }).label, 'FLAC 44.1kHz');
    assert.equal(describeAudioQualityFromInfo({ type: 'mp3', br: 320000 }, '', { bitsPerSample: 24 }).label, 'MP3 320kbps');
});

test('truncated, invalid and corrupt STREAMINFO never yield a guessed bit depth', () => {
    const valid = flacHeader();
    for (let length = 0; length < valid.byteLength; length++) assert.equal(parseFlacStreamInfoFromBuffer(valid.slice(0, length)), null);
    assert.equal(parseFlacStreamInfoFromBuffer(flacHeader(0)), null);
    assert.equal(parseFlacStreamInfoFromBuffer(flacHeader(44100, 1)), null);
    const wrongSize = new Uint8Array(valid.slice(0)); wrongSize[7] = 33;
    assert.equal(parseFlacStreamInfoFromBuffer(wrongSize.buffer), null);
});

test('header probe requests only 4 KiB without credentials or full-file helpers', async t => {
    const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
    let calls = 0;
    globalThis.fetch = async (url, options) => {
        calls++;
        assert.equal(url, 'https://cdn.test/a.flac');
        assert.equal(options.headers.Range, 'bytes=0-4095'); assert.equal(options.credentials, 'omit');
        return partialResponse(flacHeader());
    };
    const header = await transfer.fetchAudioHeader('https://cdn.test/a.flac');
    assert.equal(calls, 1); assert.equal(header.byteLength, 42);
    assert.equal(parseFlacStreamInfoFromBuffer(header).bitsPerSample, 16);
});

test('header metadata reports the full file size rather than the partial response length', async t => {
    const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
    let info;
    globalThis.fetch = async () => partialResponse(flacHeader(), { 'content-length': '42' });
    await transfer.fetchAudioHeader('https://cdn.test/a.flac', { onMetadata(value) { info = value; } });
    assert.deepEqual(info, { size: 1000000 });
    globalThis.fetch = async () => new Response(flacHeader(), { status: 206, headers: { 'content-length': '42' } });
    await transfer.fetchAudioHeader('https://cdn.test/a.flac', { onMetadata(value) { info = value; } });
    assert.deepEqual(info, { size: 0 });
});

test('ignored ranges and HTTP failures cancel before reading the body', async t => {
    const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
    for (const status of [200, 403, 404, 416, 500]) {
        let reads = 0, cancelled = 0;
        globalThis.fetch = async () => ({ status, headers: new Headers(), body: {
            getReader() { reads++; throw new Error('Must not read'); }, cancel: async () => { cancelled++; }
        }, arrayBuffer() { throw new Error('Must not assemble a full file'); } });
        assert.equal(await transfer.fetchAudioHeader('https://cdn.test/a.flac'), null);
        assert.equal(reads, 0); assert.equal(cancelled, 1);
    }
});

test('bad ranges and oversize bodies are refused, while CORS-hidden Content-Range is supported', async t => {
    const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
    for (const headers of [{ 'content-range': 'bytes 42-83/100' }, { 'content-range': 'bytes 0-5000/10000' }, { 'content-length': '1000000' }]) {
        globalThis.fetch = async () => partialResponse(flacHeader(), headers);
        assert.equal(await transfer.fetchAudioHeader('https://cdn.test/a.flac'), null);
    }
    globalThis.fetch = async () => new Response(new Uint8Array(4097), { status: 206 });
    assert.equal(await transfer.fetchAudioHeader('https://cdn.test/a.flac'), null);
    globalThis.fetch = async () => new Response(flacHeader(), { status: 206 });
    assert.equal((await transfer.fetchAudioHeader('https://cdn.test/a.flac')).byteLength, 42);
});

test('header probes stop at their cap and never use an unbounded arrayBuffer fallback', async t => {
    const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
    let cancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(4096)); }, cancel() { cancelled = true; }
    }), { status: 206 });
    assert.equal((await transfer.fetchAudioHeader('https://cdn.test/a.flac')).byteLength, 4096);
    assert.equal(cancelled, true);
    globalThis.fetch = async () => ({ status: 206, headers: new Headers(), arrayBuffer() { throw new Error('Unbounded read'); } });
    assert.equal(await transfer.fetchAudioHeader('https://cdn.test/a.flac'), null);
});

test('header/body stalls and cancellation are bounded and do not retry', async t => {
    const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
    let calls = 0;
    globalThis.fetch = () => { calls++; return new Promise(() => {}); };
    await assert.rejects(transfer.fetchAudioHeader('https://cdn.test/a.flac', { timeoutMs: 10 }), error => error.timeout);
    assert.equal(calls, 1);
    let cancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 206 });
    await assert.rejects(transfer.fetchAudioHeader('https://cdn.test/a.flac', { timeoutMs: 10 }), error => error.timeout);
    assert.equal(cancelled, true);
    const controller = new AbortController();
    const pending = transfer.fetchAudioHeader('https://cdn.test/a.flac', { signal: controller.signal });
    controller.abort(); await assert.rejects(pending, { name: 'AbortError' });
});

function onlineFixture({ type = 'flac', header = async () => flacHeader(), preloaded = null, br = 320000, fetchLyrics = async () => {} } = {}) {
    let token = 0, options, headerCalls = 0, fullCalls = 0, starts = 0;
    const tags = [], errors = [], logs = [], notices = [];
    const resolver = { getNeteaseMatchStrategy() {}, resolveNeteaseAudioUrlWithTimeout: async () => resolved };
    const transfer = {
        async fetchAudioHeader(url, request) { headerCalls++; return header(url, request); },
        fetchAudioDataWithFallback() { fullCalls++; throw new Error('Unexpected full download'); }
    };
    const resolved = { candidates: [`https://cdn.test/a.${type}`], audioInfo: { type, sr: 44100, br, md5: 'a'.repeat(32) } };
    const playback = {
        get _currentPlayActionToken() { return token; }, playbackPreference: 'stream', playbackWantsPlay: true,
        audioBuffer: null, isStreaming: false,
        beginPlaybackAction() { this.currentAbortController?.abort(); return ++token; }, getPlaybackLoad: () => ({}),
        assertPlaybackActionCurrent(value) { if (value !== token) throw Object.assign(new Error('stale'), { stale: true }); },
        isPlaybackActionCurrent: value => value === token, prepareTrackLoad() { return true; }, resetPlaybackTimeline() {},
        beginLoadRequest() { return this.currentAbortController = new AbortController(); },
        releaseLoadRequest(controller) { if (this.currentAbortController === controller) this.currentAbortController = null; },
        unlockAudioContext: async () => true, setCurrentDownloadTrack() {},
        beginMetadataRequest() { return new AbortController(); }, releaseMetadataRequest() { return true; },
        async prepareStream(load, config) { options = config; this.isStreaming = true; },
        finishPlaybackLoad() { starts++; }, reportPlaybackFailure() { errors.push('error'); }, releasePlaybackLoad() {}
    };
    const prefetch = { beginOnlineTrack: () => ({ urlRefreshUsed: false, stallRecoveryUsed: false }),
        takeNeteasePreload: async () => preloaded ? { ab: preloaded, ...resolved, audioUrl: resolved.candidates[0] } : null,
        prewarmNextNeteaseSongUrl() {}, prefetchUpcomingNeteaseDetails() {} };
    const auth = { neteaseCookie: '', authGeneration: 0, neteaseQuality: 'lossless' };
    const metadata = createMetadata({ lyrics: { setArtistTag(source, label) { tags.push(label); } } });
    metadata.updateMediaSession = () => {};
    const online = createOnlinePlayback({ playback, prefetch, auth, metadata,
        queue: { playlist: [{ songId: 1 }], curIdx: 0, playMode: 0 },
        dom: { el: Object.fromEntries(['title', 'img', 'lyricBox'].map(key => [key, new FakeElement()])) },
        analysis: { resetLoopAnalysisWorkerAudio() {} }, loop: { resetLoopUI() {} }, covers: { setMainCover() {} },
        content: { setMainMusicEntityLinks() {} }, debug: { log(message) { logs.push(message); } },
        lyrics: { resetTrackLyrics() {}, showLyricStatus(text) { notices.push(text); }, takePrefetchedLyric() {}, fetchLyricById: fetchLyrics, setArtistTag(source, label) { tags.push(label); } },
        resolver, transfer
    });
    const start = () => online.playNeteaseSong({ id: 1, name: 'Test', ar: [], al: { picUrl: 'https://cdn.test/cover.jpg' } });
    return { start, playback, auth, metadata, tags, errors, logs, notices, resolved, resolver, transfer, get options() { return options; },
        get headerCalls() { return headerCalls; }, get fullCalls() { return fullCalls; }, get starts() { return starts; } };
}

test('stream promotion resolves with the current account after login or logout and rejects stale results', async () => {
    const f = onlineFixture({ preloaded: flacHeader() });
    await f.start();
    const calls = [];
    f.playback.playbackState = { duration: 12 };
    f.playback.decodePlaybackLoad = async () => ({ duration: 12, sampleRate: 44100 });
    f.resolver.invalidateNeteaseResolvedAudioCache = async () => {};
    f.resolver.resolveNeteaseAudioUrlWithTimeout = async (id, cookie, level) => {
        calls.push([id, cookie, level]);
        return { ...f.resolved, candidates: ['https://cdn.test/new.flac'] };
    };
    f.transfer.fetchAudioDataWithFallback = async ([audioUrl]) => {
        assert.equal(audioUrl, 'https://cdn.test/new.flac');
        return { audioUrl, buffer: flacHeader() };
    };
    Object.assign(f.auth, { authGeneration: 1, neteaseCookie: 'mock', neteaseQuality: 'hires' });
    assert.equal(f.options.peekEncoded(), null);
    const first = await f.options.loadComplete();
    f.options.onComplete(first);
    Object.assign(f.auth, { authGeneration: 2, neteaseCookie: '' });
    assert.throws(() => f.options.onComplete(first), /账号状态/);
    f.options.onComplete(await f.options.loadComplete({ retry: true }));
    assert.deepEqual(calls, [[1, 'mock', 'hires'], [1, '', 'hires']]);
    assert.equal(f.starts, 1);
    f.transfer.fetchAudioDataWithFallback = async () => {
        f.auth.authGeneration++;
        return { audioUrl: 'https://cdn.test/new.flac', buffer: flacHeader() };
    };
    await assert.rejects(f.options.loadComplete(), /账号状态/);
});

test('a new loop preparation can refresh again after a failed replacement URL', async () => {
    const f = onlineFixture();
    await f.start();
    f.playback.playbackState = { duration: 12 };
    f.playback.decodePlaybackLoad = async () => ({ duration: 12, sampleRate: 44100 });
    let refreshes = 0;
    const urls = [];
    f.resolver.invalidateNeteaseResolvedAudioCache = async () => {};
    f.resolver.resolveNeteaseAudioUrlWithTimeout = async () => ({
        ...f.resolved, candidates: ['fresh-' + ++refreshes]
    });
    f.transfer.fetchAudioDataWithFallback = async ([audioUrl]) => {
        urls.push(audioUrl);
        if (audioUrl === f.resolved.candidates[0]) throw Object.assign(new Error('expired'), { status: 403 });
        if (audioUrl === 'fresh-1') throw new Error('temporary');
        return { audioUrl, buffer: flacHeader() };
    };
    await assert.rejects(f.options.loadComplete(), /temporary/);
    await f.options.loadComplete();
    assert.deepEqual(urls, [f.resolved.candidates[0], 'fresh-1', 'fresh-2']);
});

for (const change of ['digest', 'metadata-duration', 'decoded-duration', 'unknown-match']) {
    test('loop renewal refuses a different or unverifiable recording: ' + change, async () => {
        const f = onlineFixture();
        if (change === 'unknown-match') {
            delete f.resolved.audioInfo.md5;
            f.resolved.usedMatch = true;
            f.resolved.matchSource = 'test';
        }
        await f.start();
        f.playback.playbackState = { duration: 42 };
        f.resolver.invalidateNeteaseResolvedAudioCache = async () => {};
        f.resolver.resolveNeteaseAudioUrlWithTimeout = async () => ({
            audioInfo: { ...f.resolved.audioInfo, time: change === 'metadata-duration' ? 39000 : 42000,
                md5: (change === 'digest' ? 'b' : 'a').repeat(32) },
            candidates: ['https://cdn.test/renewed.flac']
        });
        const urls = [];
        f.transfer.fetchAudioDataWithFallback = async ([audioUrl]) => {
            urls.push(audioUrl);
            if (urls.length === 1) throw Object.assign(Error('expired'), { status: 403 });
            return { audioUrl, buffer: flacHeader() };
        };
        f.playback.decodePlaybackLoad = async () => ({ duration: 39, sampleRate: 44100 });
        await assert.rejects(f.options.loadComplete(), /请重新播放/);
        assert.equal(urls.length, change === 'decoded-duration' ? 2 : 1);
        assert.equal(f.playback.audioBuffer, null);
        assert.equal(f.playback.playbackState.duration, 42);
    });
}

test('a stalled preparation retries only once per attempt', async () => {
    const f = onlineFixture();
    await f.start();
    let calls = 0;
    f.transfer.fetchAudioDataWithFallback = async () => {
        calls++;
        throw Object.assign(new Error('stall'), { code: 'AUDIO_STALLED' });
    };
    await assert.rejects(f.options.loadComplete(), /stall/);
    assert.equal(calls, 2);
    await assert.rejects(f.options.loadComplete(), /stall/);
    assert.equal(calls, 4);
});

test('stream resource never retains a failed download between preparations', async () => {
    const f = onlineFixture();
    await f.start();
    const first = f.options.loadComplete();
    await assert.rejects(first, /Unexpected full download/);
    await assert.rejects(f.options.loadComplete(), /Unexpected full download/);
    assert.equal(f.fullCalls, 2);
});

test('playback exposes safe matching failure details instead of a generic missing URL code', async () => {
    const f = onlineFixture(); f.resolved.candidates = [];
    f.resolved.error = Object.assign(new Error('备用音源暂不可用（bikonoo: HTTP 500）'), {
        code: 'AUDIO_URL_UNAVAILABLE', userMessage: '暂未找到可播放的音源'
    });
    await f.start();
    assert.deepEqual(f.errors, ['error']); assert.equal(f.starts, 0);
    assert.ok(f.logs.some(message => message.includes('bikonoo: HTTP 500')));
    assert.equal(f.notices.at(-1), '暂未找到可播放的音源');
    assert.ok(!f.logs.some(message => message.includes('NO_URL_FROM_OFFICIAL')));
});

test('FLAC labels update asynchronously without delaying playback or decoding a full file', async () => {
    let finish;
    const f = onlineFixture({ header: () => new Promise(resolve => { finish = resolve; }) });
    await f.start();
    assert.equal(f.starts, 1); assert.equal(f.metadata.currentAudioQuality, 'FLAC 44.1kHz');
    finish(flacHeader(96000, 24)); await tick();
    assert.equal(f.metadata.currentAudioQuality, 'FLAC 96kHz/24bit');
    assert.equal(f.playback.audioBuffer, null); assert.equal(f.fullCalls, 0); assert.equal(f.headerCalls, 1);
    assert.deepEqual(f.errors, []);
});

test('an asynchronous lyric failure is reported without rejecting or restarting audio playback', async () => {
    const f = onlineFixture({ type: 'mp3', fetchLyrics: async () => { throw new Error('synthetic async lyric fault'); } });
    await f.start(); await tick();
    assert.equal(f.starts, 1); assert.deepEqual(f.errors, []); assert.equal(f.fullCalls, 0);
    assert.equal(f.logs.filter(message => message.includes('synthetic async lyric fault')).length, 1);
    f.options.dispose();
});

test('existing prefetch memory supplies FLAC precision without any extra network request', async () => {
    const f = onlineFixture({ preloaded: flacHeader(44100, 24) });
    await f.start(); await tick();
    assert.equal(f.metadata.currentAudioQuality, 'FLAC 44.1kHz/24bit');
    assert.equal(f.headerCalls, 0); assert.equal(f.fullCalls, 0); assert.equal(f.playback.audioBuffer, null);
    assert.deepEqual(f.errors, []);
    f.options.dispose();
});

test('promotion of MP3 without Xing or Info survives transfer and uses the original byte count', async () => {
    const preloaded = mp3Fixture({ tag: '', bitrate: 320 });
    const f = onlineFixture({ type: 'mp3', preloaded, br: 128000 });
    await f.start();
    f.playback.playbackState = { duration: 12 };
    f.playback.decodePlaybackLoad = async (load, data, duration, probe) => {
        assert.equal(probe.mp3Info, null);
        const decodedDuration = data.byteLength * 8 / 320000;
        structuredClone(data, { transfer: [data] });
        assert.equal(data.byteLength, 0);
        return { duration: decodedDuration, sampleRate: 48000 };
    };
    f.options.onComplete(await f.options.loadComplete());
    assert.equal(f.metadata.currentAudioQuality, 'MP3 320kbps');
    assert.equal(f.fullCalls, 0);
    f.options.dispose();
});

test('a prefetched stream promotes from the same Blob and releases it without a new download', async () => {
    const original = flacHeader();
    const f = onlineFixture({ preloaded: original });
    await f.start();
    const blob = f.options.peekEncoded().blob;
    assert.equal((await f.options.lyricSampleSource()).blob, blob);
    f.playback.playbackState = { duration: 12 };
    f.playback.decodePlaybackLoad = async (load, data, duration, probe, options) => {
        assert.equal(options.promoting, true);
        options.checkSource();
        assert.deepEqual(data, original);
        return { duration, sampleRate: 44100 };
    };
    const result = await f.options.loadComplete();
    assert.equal(result.buffer.duration, 12);
    f.options.releaseEncoded();
    assert.equal(f.options.peekEncoded(), null);
    assert.equal(f.fullCalls, 0);
    f.options.dispose();
});

test('lossy streams never probe or fabricate a bit-depth label', async () => {
    const f = onlineFixture({ type: 'mp3' }); await f.start(); await tick();
    assert.equal(f.metadata.currentAudioQuality, 'MP3 320kbps'); assert.equal(f.headerCalls, 0);
});

test('match MP3 supplements bitrate asynchronously and reuses existing encoded data', async () => {
    for (const preloaded of [null, mp3Fixture({ bitrate: 192 })]) {
        const f = onlineFixture({ type: 'mp3', br: null, preloaded, header: async () => mp3Fixture({ bitrate: 192 }) });
        await f.start(); await tick();
        assert.equal(f.metadata.currentAudioQuality, 'MP3 192kbps');
        assert.equal(f.headerCalls, preloaded ? 0 : 1);
        assert.equal(f.fullCalls, 0); assert.equal(f.playback.audioBuffer, null);
        assert.deepEqual(f.errors, []); f.options.dispose();
    }
});

test('nonzero range reads validate their exact starting offset and remain bounded', async t => {
    const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, options) => {
        assert.equal(options.headers.Range, 'bytes=8202-12297');
        return new Response(mp3Fixture(), { status: 206, headers: { 'content-range': 'bytes 8202-10080/20000' } });
    };
    assert.ok(await transfer.fetchAudioHeader('https://cdn.test/a.mp3', { start: 8202 }));
    globalThis.fetch = async () => partialResponse(mp3Fixture());
    assert.equal(await transfer.fetchAudioHeader('https://cdn.test/a.mp3', { start: 8202 }), null);
    await assert.rejects(transfer.fetchAudioHeader('https://cdn.test/a.mp3', { start: -1 }), RangeError);
});

test('a failed or malformed header leaves the initial label and playback unchanged', async () => {
    for (const header of [async () => null, async () => new ArrayBuffer(3), async () => { throw new Error('CORS'); }]) {
        const f = onlineFixture({ header }); await f.start(); await tick();
        assert.equal(f.metadata.currentAudioQuality, 'FLAC 44.1kHz'); assert.equal(f.starts, 1);
        assert.equal(f.fullCalls, 0); assert.deepEqual(f.errors, []);
    }
});

test('a late probe cannot overwrite a different track, auth generation or complete-quality result', async () => {
    for (const kind of ['track', 'auth', 'complete']) {
        let finish;
        const f = onlineFixture({ header: () => new Promise(resolve => { finish = resolve; }) });
        await f.start();
        if (kind === 'track') f.playback.beginPlaybackAction();
        else if (kind === 'auth') f.auth.authGeneration++;
        else f.playback.audioBuffer = { duration: 120 };
        f.metadata.setDecodedQuality({ label: 'newer quality' });
        finish(flacHeader()); await tick();
        assert.equal(f.metadata.currentAudioQuality, 'newer quality'); assert.equal(f.tags.length, 2);
    }
});
