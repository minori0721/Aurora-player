import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createMediaTransport, pcmSizeEstimate, readPlaybackPreference } from '../src/audio/media.js';
import { createPlayback } from '../src/audio/playback.js';
import { createPlaybackView } from '../src/ui/playback-view.js';
import { createLoop } from '../src/audio/loop.js';
import { FakeAudioContext, FakeElement, storage, withBaseQueue } from './helpers/host.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
class Media extends FakeElement {
    constructor() {
        super(); this.duration = 120; this.currentTime = 0; this.paused = true; this.ended = false; this.plays = 0;
        this.readyState = 4; this.buffered = { length: 1, start: () => 0, end: () => 120 };
    }
    load() { if (this.src && !this.manual) queueMicrotask(() => this.dispatchEvent({ type: 'loadedmetadata' })); }
    async play() {
        if (this.failure) throw this.failure;
        this.plays++; this.paused = false; this.dispatchEvent({ type: 'playing' });
    }
    pause() { this.paused = true; }
}
class Audio extends FakeAudioContext {
    createMediaElementSource() { return { connect() {}, disconnect() {} }; }
}
beforeEach(() => {
    globalThis.window = { AudioContext: Audio };
    const events = new FakeElement();
    window.addEventListener = (...args) => events.addEventListener(...args);
    window.removeEventListener = (...args) => events.removeEventListener(...args);
    window.dispatchEvent = event => events.dispatchEvent(event);
    globalThis.document = { hidden: false, getElementById: () => new FakeElement(), querySelector: () => null };
    globalThis.localStorage = storage();
    Object.defineProperty(globalThis, 'navigator', { value: { mediaSession: {}, onLine: true }, configurable: true });
});
function fixture(t, mediaElement = new Media(), loadComplete, options = {}) {
    const el = Object.fromEntries(['coverWrap', 'loadTip', 'playBtn', 'currTime', 'totalTime', 'bufferLine'].map(name => [name, new FakeElement()]));
    let nextCalls = 0, fullCalls = 0;
    const queue = withBaseQueue({ playlist: [{ name: 'one' }, { name: 'two' }], curIdx: 0, playMode: 0, handleNext() { nextCalls++; } });
    const loop = { loopState: { active: false } };
    const services = {
        prefetch: { syncBackgroundPrefetch() {} },
        dom: { el }, queue, loop, download: { setCurrentTrack() {} },
        analysis: { cancelPreviewTimer() {}, cancelLoopAnalysisRun() {} }, controls: { cancelProgressDrag() {}, syncToolbarVisibility() {} },
        lyrics: { cancelLocalLyricSession() {}, syncWordLyricPlayback() {} }, content: { updateMusicMiniPlayer() {} },
        onlinePlaylist: {}, debug: { log() {} }, render: { scheduleRender() {}, setPlaybackProgress() {} }
    };
    const player = createPlayback({ ...services, playbackView: createPlaybackView(services) });
    player.initialize();
    const token = player.beginPlaybackAction(), load = player.getPlaybackLoad(token);
    const media = createMediaTransport('https://audio.invalid/file.mp3', { element: mediaElement });
    t.after(() => player.beginPlaybackAction());
    const ready = player.prepareStream(load, { media, ...options, loadComplete: settings => {
        fullCalls++;
        return loadComplete ? loadComplete(settings) : Promise.resolve({ buffer: { duration: 120 } });
    } });
    return { player, queue, loop, media, el, element: mediaElement, load, ready, get nextCalls() { return nextCalls; }, get fullCalls() { return fullCalls; } };
}

test('playback confirmation requires progress, not metadata, play() or a seek', async t => {
    let n = 0;
    const f = fixture(t, new Media(), null, { confirmed() { n++; } });
    await f.ready;
    f.player.finishPlaybackLoad(f.load);
    await tick();
    f.element.dispatchEvent({ type: 'seeking' });
    f.element.currentTime = 42;
    f.element.dispatchEvent({ type: 'seeked' });
    f.element.dispatchEvent({ type: 'timeupdate' });
    assert.equal(n, 0);
    f.element.currentTime += 0.2;
    f.element.dispatchEvent({ type: 'timeupdate' });
    f.element.dispatchEvent({ type: 'timeupdate' });
    assert.equal(n, 1);
});

test('a broken oversized stream is replaced once, before the first play, without exposing signed addresses', async t => {
    const first = new Media(); first.manual = true;
    const backup = createMediaTransport('backup', { element: new Media() });
    let commits = 0;
    const f = fixture(t, first, null, {
        skipComplete(error) {
            assert.equal(error.reason, 'DEMUXER_ERROR_COULD_NOT_OPEN');
            assert.doesNotMatch(error.message, /secret/);
            return 'oversize';
        },
        recoverStream: async () => ({ media: backup, commit() { commits++; } })
    });
    first.error = { code: 4, message: 'DEMUXER_ERROR_COULD_NOT_OPEN https://test.invalid/?secret' };
    first.dispatchEvent({ type: 'error' });
    await f.ready;
    assert.equal(backup.element.plays, 0);
    f.player.finishPlaybackLoad(f.load);
    await tick();
    assert.deepEqual([f.fullCalls, commits, backup.element.plays, f.media.disposed], [0, 1, 1, true]);
    assert.equal(f.player.playbackState.status, 'playing');
});

for (const action of ['resume', 'pause', 'switch', 'loop']) {
    test('mid-track stream replacement respects ' + action + ' while waiting for metadata', async t => {
        const pending = Promise.withResolvers();
        let commits = 0, requests = 0;
        const f = fixture(t, new Media(), async () => { throw new Error('network'); }, {
            recoverStream: () => { requests++; return pending.promise; }
        });
        await f.ready;
        f.player.finishPlaybackLoad(f.load);
        await tick();
        f.element.currentTime = 37;
        f.element.dispatchEvent({ type: 'error' });
        f.element.dispatchEvent({ type: 'error' });
        await tick();
        if (action === 'pause') f.player.togglePlayback();
        if (action === 'switch') f.player.beginPlaybackAction();
        if (action === 'loop') f.loop.preparingLoop = true;
        const backup = createMediaTransport('backup', { element: new Media() });
        pending.resolve({ media: backup, commit() { commits++; } });
        await tick();
        assert.deepEqual([f.fullCalls, requests], [1, 1]);
        const rejected = action === 'switch' || action === 'loop';
        assert.equal(backup.disposed, rejected);
        assert.equal(commits, rejected ? 0 : 1);
        assert.equal(backup.element.plays, action === 'resume' ? 1 : 0);
        if (!rejected) assert.equal(backup.element.currentTime, 37);
        if (action === 'pause') assert.equal(f.player.playbackState.status, 'paused');
    });
}

test('an early backup needs playable data, not just metadata', async t => {
    const element = new Media();
    element.readyState = 1;
    const media = createMediaTransport('backup', { element, waitForCanPlay: true });
    t.after(() => media.dispose());
    let ready = false;
    media.ready.then(() => { ready = true; });
    await tick();
    assert.equal(ready, false);
    element.dispatchEvent({ type: 'canplay' });
    await media.ready;
    assert.equal(ready, true);
});

test('automatic fallback takes a prepared standby once without another lookup', async t => {
    const backup = createMediaTransport('backup', { element: new Media() });
    let commits = 0, lookups = 0, eligible;
    const f = fixture(t, new Media(), async ({ canProbe }) => {
        eligible = canProbe();
        throw Object.assign(new Error('ready'), { standby: { media: backup, commit() { commits++; } } });
    }, { recoverStream: () => { lookups++; } });
    await f.ready;
    f.player.finishPlaybackLoad(f.load);
    await tick();
    f.element.currentTime = 23;
    f.element.dispatchEvent({ type: 'error' });
    await tick();
    assert.deepEqual([eligible, commits, lookups, backup.element.plays, backup.element.currentTime], [true, 1, 0, 1, 23]);
});

test('explicit PCM preparation never races a standby when a stream fails during it', async t => {
    const pending = Promise.withResolvers();
    let probe;
    const f = fixture(t, new Media(), settings => { probe = settings.canProbe; return pending.promise; },
        { recoverStream: () => assert.fail() });
    await f.ready;
    f.player.finishPlaybackLoad(f.load);
    const loading = f.player.ensureCompleteAudio('SLI');
    await tick();
    f.element.dispatchEvent({ type: 'error' });
    pending.resolve({ buffer: { duration: 120 } });
    await loading;
    await tick();
    assert.equal(probe, undefined);
    assert.equal(f.fullCalls, 1);
});

test('a second failed stream shares the first automatic full-file attempt', async t => {
    const backup = createMediaTransport('backup', { element: new Media() });
    let requests = 0;
    const f = fixture(t, new Media(), async () => { throw new Error('network'); }, {
        recoverStream: async () => ++requests === 1 ? { media: backup, commit() {} } : null
    });
    await f.ready;
    f.player.finishPlaybackLoad(f.load);
    await tick();
    f.element.dispatchEvent({ type: 'error' });
    await tick();
    backup.element.dispatchEvent({ type: 'error' });
    await tick();
    assert.equal(f.fullCalls, 1);
    assert.equal(requests, 2);
    assert.equal(f.player.playbackState.status, 'error');
});

function setupLoop(f) {
    const el = Object.fromEntries(['loopStart','loopEnd','loopEnable','loopMsg','markerA','markerB'].map(k => [k,new FakeElement()]));
    const loop = createLoop({ dom: { el }, playback: f.player, queue: f.queue,
        prefetch: { prefetchUpcomingNeteaseDetails() {}, prewarmNextNeteaseSongUrl() {} } });
    Object.defineProperties(f.loop, Object.getOwnPropertyDescriptors(loop));
    loop.initialize();
    return { el, loop };
}

for (const action of ['fail', 'pause', 'switch', 'cancel', 'success', 'before-end']) {
    test('custom loop preparation near the end of a stream: ' + action, async t => {
        const pending = Promise.withResolvers();
        const f = fixture(t, new Media(), () => pending.promise);
        const { el, loop } = setupLoop(f);
        await f.ready;
        f.player.finishPlaybackLoad(f.load);
        f.player.releasePlaybackLoad(f.load);
        await tick();
        loop.applyLoop(1, 12);
        await tick();
        if (action !== 'before-end') {
            f.element.ended = true;
            f.element.dispatchEvent({ type: 'ended' });
            assert.equal(f.player.playbackState.status, 'loading');
        }
        if (action === 'pause') f.player.togglePlayback();
        if (action === 'switch') f.player.beginPlaybackAction();
        if (action === 'cancel') {
            el.loopStart.dispatchEvent({ type: 'input' });
            await tick();
            assert.equal(f.nextCalls, 1);
        }
        if (action === 'success') pending.resolve({ buffer: { duration: 120 } });
        else pending.reject(new Error('network'));
        await tick();
        assert.equal(f.nextCalls, ['fail', 'cancel'].includes(action) ? 1 : 0);
        if (action === 'pause') assert.equal(f.player.playbackState.status, 'paused');
        if (action === 'before-end') assert.equal(f.player.playbackState.status, 'playing');
        if (action === 'success') assert.equal(f.player.sourceNode.loop, true);
    });
}

function clockFixture(t, started = false) {
    let now = 0, suspended = false;
    t.mock.method(performance, 'now', () => now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const element = new Media(); element.manual = true;
    element.buffered = { length: started ? 1 : 0, start: () => 0, end: () => 60 };
    const media = createMediaTransport('https://audio.invalid/file.mp3', { element });
    const errors = [];
    media.ready.catch(error => errors.push(error));
    media.observe({ error: error => errors.push(error), suspended: () => suspended });
    if (started) { element.paused = false; element.dispatchEvent({ type: 'loadedmetadata' }); }
    t.after(() => media.dispose());
    return { element, errors, set suspended(value) { suspended = value; }, advance(milliseconds) {
        while (milliseconds > 0) {
            const step = Math.min(1000, milliseconds);
            now += step; t.mock.timers.tick(step); milliseconds -= step;
        }
    } };
}

test('native startup watchdog uses 10 seconds without progress after its first baseline poll', async t => {
    const f = clockFixture(t);
    f.advance(1000); f.advance(9000); await tick();
    assert.equal(f.errors.length, 0);
    f.advance(1000); await tick();
    assert.equal(f.errors.length, 1); assert.equal(f.errors[0].timeout, true);
});

test('native playback watchdog uses 15 seconds without progress after its first baseline poll', t => {
    const f = clockFixture(t, true);
    f.advance(1000); f.advance(14000); assert.equal(f.errors.length, 0);
    f.advance(1000); assert.equal(f.errors.length, 1); assert.equal(f.errors[0].timeout, true);
});

test('advancing playback or growing buffered data resets the shorter stall timeout', t => {
    const f = clockFixture(t, true);
    f.advance(1000); f.advance(14000);
    f.element.currentTime = 1; f.advance(1000);
    f.advance(14000); assert.equal(f.errors.length, 0);
    f.element.buffered.end = () => 61; f.advance(1000);
    f.advance(14000); assert.equal(f.errors.length, 0);
    f.advance(1000); assert.equal(f.errors.length, 1);
});

for (const state of ['paused', 'offline', 'hidden', 'context-suspended']) {
    test(`the shorter native watchdog excludes ${state} time`, t => {
        const f = clockFixture(t, true); f.advance(1000);
        if (state === 'offline') navigator.onLine = false;
        else if (state === 'hidden') document.hidden = true;
        else { f.suspended = true; if (state === 'paused') f.element.paused = true; }
        f.advance(40000); assert.equal(f.errors.length, 0);
        navigator.onLine = true; document.hidden = false; f.suspended = false; f.element.paused = false;
        f.advance(14000); assert.equal(f.errors.length, 0);
        f.advance(1000); assert.equal(f.errors.length, 1);
    });
}

test('streaming is the default while explicit complete preference survives reloads', () => {
    assert.equal(readPlaybackPreference(), 'stream');
    localStorage.setItem('aurora_playback_mode', 'complete');
    assert.equal(readPlaybackPreference(), 'complete');
    localStorage.setItem('aurora_playback_mode', 'stream');
    assert.equal(readPlaybackPreference(), 'stream');
    localStorage.setItem('aurora_playback_mode', 'invalid');
    assert.equal(readPlaybackPreference(), 'stream');
    assert.equal(readPlaybackPreference({ getItem() { throw new Error(); } }), 'stream');
    assert.equal(pcmSizeEstimate(240), 92160000);
});

test('stream playback begins without a full fetch or PCM decode; pause/resume keeps the same element', async t => {
    const f = fixture(t); await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    assert.equal(f.player.isStreaming, true); assert.equal(f.player.playbackState.status, 'playing');
    assert.equal(f.fullCalls, 0); assert.equal(Audio.instances.at(-1).decodeCalls.length, 0);
    f.element.currentTime = 27;
    f.player.requestPlaybackPause();
    assert.equal(f.player.getCurrentTime(), 27);
    await f.player.requestPlaybackPlay(); await tick();
    assert.equal(f.element.plays, 2); assert.equal(f.player.getCurrentTime(), 27);
});

test('buffering play is idempotent and the pause button preserves the live stream position', async t => {
    const f = fixture(t); await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    f.element.currentTime = 45;
    f.element.dispatchEvent({ type: 'waiting' });
    assert.equal(f.el.playBtn.title, '暂停');
    await f.player.requestPlaybackPlay();
    assert.equal(f.element.plays, 1);
    f.player.togglePlayback();
    assert.equal(f.player.playbackState.status, 'paused');
    assert.equal(f.element.paused, true);
    assert.equal(f.el.playBtn.title, '播放');
    await f.player.togglePlayback(); await tick();
    assert.equal(f.player.getCurrentTime(), 45);
    assert.equal(f.fullCalls, 0);
});

for (const resume of [false, true]) {
    test('pause during stream fallback never restarts the failed element, resume=' + resume, async t => {
        const pending = Promise.withResolvers();
        const f = fixture(t, new Media(), () => pending.promise);
        await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
        f.element.currentTime = 45;
        f.element.dispatchEvent({ type: 'error' }); await tick();
        f.element.dispatchEvent({ type: 'pause' });
        assert.equal(f.el.playBtn.title, '暂停');
        f.player.togglePlayback();
        assert.equal(f.player.playbackState.status, 'paused');
        if (resume) f.player.togglePlayback();
        await tick();
        assert.equal(f.element.plays, 1);
        pending.resolve({ buffer: { duration: 117 } }); await tick();
        assert.equal(f.player.playbackState.status, resume ? 'playing' : 'paused');
        if (!resume) await f.player.togglePlayback();
        assert.equal(f.player.sourceNode.started[1], 45);
        assert.equal(f.fullCalls, 1);
    });
}

test('native pause updates transport but stale pause and end-of-track pause are ignored', async t => {
    const f = fixture(t); await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    f.element.currentTime = 31;
    f.element.pause();
    f.element.dispatchEvent({ type: 'pause' });
    assert.equal(f.player.playbackWantsPlay, false);
    assert.equal(f.el.playBtn.title, '播放');
    await f.player.togglePlayback(); await tick();
    assert.equal(f.element.currentTime, 31);
    f.element.dispatchEvent({ type: 'pause' });
    assert.equal(f.player.playbackState.status, 'playing');
    f.element.ended = true;
    f.element.pause();
    f.element.dispatchEvent({ type: 'pause' });
    f.element.dispatchEvent({ type: 'ended' });
    assert.equal(f.nextCalls, 1);
});

test('custom loop promotion uses decoded duration for markers, playback and automatic next', async t => {
    const f = fixture(t, new Media(), async () => ({ buffer: { duration: 117 } }));
    const { el, loop } = setupLoop(f);
    await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    f.element.currentTime = 20;
    loop.applyLoop(10, 39); await tick();
    assert.equal(f.player.playbackState.duration, 117);
    assert.equal(f.el.totalTime.textContent, '01:57');
    assert.equal(el.markerB.style.left, (39 / 117 * 100) + '%');
    el.loopEnable.checked = false;
    el.loopEnable.dispatchEvent({ type: 'change', target: el.loopEnable });
    Audio.instances.at(-1).currentTime = 97;
    f.player.sourceNode.onended();
    assert.equal(f.nextCalls, 1);
});

test('a rejected native seek does not overwrite the last accepted pause position', async t => {
    const f = fixture(t); await f.ready;
    f.player.seekAudio(27);
    const descriptor = Object.getOwnPropertyDescriptor(f.element, 'currentTime');
    Object.defineProperty(f.element, 'currentTime', { configurable: true, get: () => 27, set() { throw new Error('seek rejected'); } });
    assert.throws(() => f.player.seekAudio(60), /seek rejected/);
    assert.equal(f.player.playbackState.pauseTime, 27);
    Object.defineProperty(f.element, 'currentTime', descriptor);
});

test('standard media controls keep the real timeline across stream-to-PCM promotion without a silent element', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const handlers = new Map(), positions = [];
    navigator.mediaSession = { setActionHandler: (name, callback) => handlers.set(name, callback),
        setPositionState: state => positions.push(state) };
    const f = fixture(t); await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    assert.equal(navigator.mediaSession.playbackState, 'playing');
    handlers.get('seekto')({ seekTime: 23 });
    assert.equal(f.element.currentTime, 23);
    assert.equal(positions.at(-1).position, 23);
    assert.equal(f.fullCalls, 0);
    f.queue.playMode = 2;
    await f.player.activateCompleteAudio('test');
    assert.equal(f.fullCalls, 1);
    assert.equal(f.player.isStreaming, false);
    assert.equal(f.media.disposed, true);
    assert.equal(f.player.sourceNode.loop, true);
    assert.equal(positions.at(-1).position, 23);
    handlers.get('pause')();
    handlers.get('seekto')({ seekTime: 0 });
    assert.equal(f.player.playbackState.status, 'paused');
    assert.equal(f.player.getCurrentTime(), 0);
    await handlers.get('play')();
    assert.equal(f.player.playbackState.status, 'playing');
    assert.equal(f.fullCalls, 1);
    assert.equal(f.player.sourceNode.loopEnd, 120);
    assert.equal(handlers.size, 7);
});

test('failed node cleanup cannot block pause or start a duplicate full download on resume', async t => {
    const f = fixture(t);
    await f.ready;
    f.player.finishPlaybackLoad(f.load);
    await tick();
    await f.player.activateCompleteAudio('test');
    const old = f.player.sourceNode;
    let disconnected = false;
    old.stop = () => { throw new Error('already stopped'); };
    old.disconnect = () => { disconnected = true; throw new Error('already disconnected'); };
    f.player.requestPlaybackPause();
    assert.equal(disconnected, true);
    assert.equal(old.onended, null);
    assert.equal(f.player.sourceNode, null);
    assert.equal(f.player.playbackState.status, 'paused');
    await f.player.requestPlaybackPlay();
    assert.equal(f.player.playbackState.status, 'playing');
    assert.notEqual(f.player.sourceNode, old);
    assert.equal(f.fullCalls, 1);
    assert.equal(f.nextCalls, 0);
});

test('pause before metadata does not let the old pending play restart audio', async t => {
    const element = new Media(); element.manual = true;
    const f = fixture(t, element);
    f.player.requestPlaybackPause();
    element.dispatchEvent({ type: 'loadedmetadata' });
    await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    assert.equal(element.plays, 0); assert.equal(f.player.playbackState.status, 'paused');
    await f.player.requestPlaybackPlay(); await tick(); assert.equal(element.plays, 1);
});

test('pause immediately after start defeats a pending native play microtask', async t => {
    const f = fixture(t); await f.ready; f.player.finishPlaybackLoad(f.load);
    f.player.requestPlaybackPause(); await tick();
    assert.equal(f.element.plays, 0); assert.equal(f.player.playbackState.status, 'paused');
});

test('seeking a paused stream changes its real position without starting it', async t => {
    const f = fixture(t); await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    f.player.requestPlaybackPause(); f.player.seekAudio(63); await tick();
    assert.equal(f.player.getCurrentTime(), 63); assert.equal(f.element.paused, true);
});

test('complete preparation is shared and activation preserves a later pause and seek', async t => {
    let finish;
    const f = fixture(t, new Media(), () => new Promise(resolve => { finish = resolve; }));
    await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    const first = f.player.activateCompleteAudio('loop');
    const second = f.player.activateCompleteAudio('loop');
    assert.equal(first, second); await tick();
    f.player.requestPlaybackPause(); f.player.seekAudio(61);
    finish({ buffer: { duration: 120 } }); await first;
    assert.equal(f.fullCalls, 1); assert.equal(f.player.isStreaming, false);
    assert.equal(f.player.playbackState.status, 'paused'); assert.equal(f.player.getCurrentTime(), 61);
});

test('late complete preparation cannot replace the newly selected track', async t => {
    let finish;
    const f = fixture(t, new Media(), () => new Promise(resolve => { finish = resolve; }));
    await f.ready;
    const pending = f.player.ensureCompleteAudio(); await tick();
    f.queue.curIdx = 1; f.player.beginPlaybackAction();
    finish({ buffer: { duration: 120 } });
    await assert.rejects(pending, error => error.stale === true);
    assert.equal(f.player.audioBuffer, null); assert.equal(f.media.disposed, true);
});

test('autoplay rejection does not trigger a full download', async t => {
    const element = new Media(); element.failure = new DOMException('user gesture required', 'NotAllowedError');
    const f = fixture(t, element); await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    assert.equal(f.fullCalls, 0); assert.equal(f.player.playbackState.status, 'error');
    assert.equal(f.player.playbackWantsPlay, false);
});

test('manual play retries a failed automatic fallback once and preserves the playhead', async t => {
    let count = 0;
    const f = fixture(t, new Media(), async () => {
        if (++count === 1) throw new Error('temporary failure');
        return { buffer: { duration: 120 } };
    });
    await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    f.element.currentTime = 39;
    f.element.dispatchEvent({ type: 'error' }); await tick();
    assert.equal(f.player.playbackState.status, 'error');
    assert.equal(count, 1);
    await Promise.all([f.player.requestPlaybackPlay(), f.player.requestPlaybackPlay()]);
    assert.equal(count, 2);
    assert.equal(f.player.sourceNode.started[1], 39);
});

test('manual retry bypasses a stale offline hint and shares a pending fallback', async t => {
    const pending = Promise.withResolvers();
    const f = fixture(t, new Media(), () => pending.promise);
    await f.ready; f.player.finishPlaybackLoad(f.load); f.player.releasePlaybackLoad(f.load); await tick();
    f.element.currentTime = 29;
    navigator.onLine = false;
    f.element.dispatchEvent({ type: 'error' }); await tick();
    assert.equal(f.fullCalls, 0);
    const first = f.player.togglePlayback();
    const second = f.player.requestPlaybackPlay();
    await tick();
    assert.equal(f.fullCalls, 1);
    pending.resolve({ buffer: { duration: 120 } });
    await Promise.all([first, second]);
    navigator.onLine = true; window.dispatchEvent({ type: 'online' }); await tick();
    assert.equal(f.fullCalls, 1);
    assert.equal(f.player.sourceNode.started[1], 29);
});

for (const action of ['pause', 'switch']) {
    test('failed offline retry cannot restart after ' + action, async t => {
        const f = fixture(t, new Media(), async () => { throw new Error('offline'); });
        await f.ready; f.player.finishPlaybackLoad(f.load); f.player.releasePlaybackLoad(f.load); await tick();
        navigator.onLine = false;
        f.element.dispatchEvent({ type: 'error' }); await tick();
        await f.player.requestPlaybackPlay();
        assert.equal(f.fullCalls, 1);
        if (action === 'pause') f.player.requestPlaybackPause();
        else f.player.beginPlaybackAction();
        navigator.onLine = true; window.dispatchEvent({ type: 'online' }); await tick();
        assert.equal(f.fullCalls, 1);
        assert.equal(f.player.playbackState.isPlaying, false);
    });
}

test('an explicit retry during an outage resumes once when connectivity returns', async t => {
    let attempts = 0;
    const f = fixture(t, new Media(), async () => {
        if (++attempts <= 2) throw new Error('transfer failed');
        return { buffer: { duration: 120 } };
    });
    await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    f.element.dispatchEvent({ type: 'error' }); await tick();
    navigator.onLine = false;
    await f.player.requestPlaybackPlay();
    assert.equal(attempts, 2);
    navigator.onLine = true;
    window.dispatchEvent({ type: 'online' }); await tick();
    window.dispatchEvent({ type: 'online' }); await tick();
    assert.equal(attempts, 3);
    assert.equal(f.player.playbackState.status, 'playing');
});

test('a stream error falls back once to the complete engine at the current position', async t => {
    const f = fixture(t); await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    f.element.currentTime = 39; f.element.error = { code: 3 };
    f.element.dispatchEvent({ type: 'error' }); await tick(); await tick();
    assert.equal(f.fullCalls, 1); assert.equal(f.player.isStreaming, false);
    assert.equal(f.player.sourceNode.started[1], 39);
    f.element.dispatchEvent({ type: 'error' }); await tick(); assert.equal(f.fullCalls, 1);
});

test('native end advances once and events from a disposed media cannot advance the new song', async t => {
    const f = fixture(t); await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    f.element.ended = true; f.element.dispatchEvent({ type: 'ended' });
    assert.equal(f.nextCalls, 1); f.player.beginPlaybackAction();
    f.element.dispatchEvent({ type: 'ended' }); assert.equal(f.nextCalls, 1);
});

test('a stream can start behind a busy decoder and share its queued promotion while paused', async t => {
    const busy = Promise.withResolvers();
    const f = fixture(t, new Media(), async () => ({
        buffer: await f.player.decodePlaybackLoad(f.load, new ArrayBuffer(16), 120, {}, { promoting: true })
    }));
    const audio = Audio.instances.at(-1);
    audio.decodeHook = () => busy.promise;
    const active = f.player.decodePlaybackLoad(f.load, new ArrayBuffer(8), 60);
    await f.ready;
    f.player.finishPlaybackLoad(f.load);
    await tick();
    assert.equal(f.element.paused, false);
    f.player.requestPlaybackPause();
    const first = f.player.ensureCompleteAudio();
    assert.equal(f.player.ensureCompleteAudio(), first);
    await tick();
    assert.equal(audio.decodeCalls.length, 1);
    busy.resolve(audio.decoded);
    await active;
    assert.equal(await first, audio.decoded);
    assert.equal(f.fullCalls, 1);
    assert.equal(audio.decodeCalls.length, 2);
    assert.equal(f.player.playbackState.status, 'paused');
});

test('PCM budget refuses unsafe promotion before decode', async t => {
    const f = fixture(t); await f.ready;
    await assert.rejects(f.player.decodePlaybackLoad(f.load, new ArrayBuffer(4), 36000, {}, { promoting: true }), /占用过高/);
    assert.equal(Audio.instances.at(-1).decodeCalls.length, 0);
});

test('unreadable metadata cannot bypass the PCM limit even for a tiny file', async t => {
    const f = fixture(t); await f.ready;
    const probe = new Media();
    probe.duration = NaN;
    document.createElement = () => probe;
    const pending = f.player.decodePlaybackLoad(f.load, new ArrayBuffer(32));
    probe.onerror();
    await assert.rejects(pending, { code: 'AUDIO_BUDGET' });
    assert.equal(f.load.cancelProbe, null);
    assert.equal(Audio.instances.at(-1).decodeCalls.length, 0);
});

test('a buffered seek returns to playing even without a fresh playing event', async t => {
    const f = fixture(t); await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    f.element.dispatchEvent({ type: 'seeking' }); assert.equal(f.player.playbackState.status, 'loading');
    f.element.dispatchEvent({ type: 'seeked' }); assert.equal(f.player.playbackState.status, 'playing');
});

test('a paused media error waits for user resume before full fallback', async t => {
    const f = fixture(t); await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    f.player.requestPlaybackPause(); f.element.dispatchEvent({ type: 'error' }); await tick();
    assert.equal(f.fullCalls, 0); assert.equal(f.player.playbackState.status, 'paused');
    await f.player.requestPlaybackPlay(); await tick(); await tick();
    assert.equal(f.fullCalls, 1); assert.equal(f.player.isStreaming, false);
});

test('offline media errors defer network recovery until online and preserve pause intent', async t => {
    const f = fixture(t); await f.ready; f.player.finishPlaybackLoad(f.load); await tick();
    navigator.onLine = false; f.element.dispatchEvent({ type: 'error' }); await tick();
    assert.equal(f.fullCalls, 0);
    f.player.requestPlaybackPause(); navigator.onLine = true; window.dispatchEvent({ type: 'online' }); await tick();
    assert.equal(f.fullCalls, 0);
    await f.player.requestPlaybackPlay(); await tick(); await tick(); assert.equal(f.fullCalls, 1);
});
