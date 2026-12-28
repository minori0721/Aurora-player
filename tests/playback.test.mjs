import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPlayback } from '../src/audio/playback.js';
import { createPlaybackView } from '../src/ui/playback-view.js';
import { FakeAudioContext, FakeElement, withBaseQueue } from './helpers/host.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
beforeEach(() => {
    globalThis.window = { AudioContext: FakeAudioContext };
    globalThis.document = { getElementById: () => new FakeElement(), querySelector: () => null };
    Object.defineProperty(globalThis, 'navigator', { value: { mediaSession: {} }, configurable: true });
});

test('account changes cancel a pending online load but leave playing transport alone', () => {
    const { player, audio } = fixture();
    const token = player.beginPlaybackAction();
    const load = player.getPlaybackLoad(token);
    player.prepareTrackLoad(load);
    const controller = player.beginLoadRequest();
    player.cancelAccountLoad();
    assert.equal(controller.signal.aborted, true);
    const next = player.beginLoadRequest();
    player.releaseLoadRequest(controller);
    player.cancelAccountLoad();
    assert.equal(next.signal.aborted, true);
    assert.equal(player.playbackState.status, 'paused');
    player.releasePlaybackLoad(load);
    player.commitDecodedAudio(token, audio.decoded);
    player.startAudio(0);
    player.cancelAccountLoad();
    assert.equal(player.playbackState.status, 'playing');
});

function fixture() {
    const el = Object.fromEntries(['coverWrap', 'loadTip', 'playBtn', 'currTime', 'totalTime', 'bufferLine'].map(name => [name, new FakeElement()]));
    const queue = withBaseQueue({ playlist: [{ name: 'first' }, { name: 'second' }], curIdx: 0, playMode: 0, playlistPendingAdvance: false, handleNext() {} });
    const loop = { loopState: { active: false } };
    const services = {
        prefetch: { syncBackgroundPrefetch() {} },
        dom: { el }, queue, loop, download: { setCurrentTrack() {} },
        analysis: { cancelPreviewTimer() {}, cancelLoopAnalysisRun() {} },
        controls: { cancelProgressDrag() {}, syncToolbarVisibility() {} }, lyrics: { cancelLocalLyricSession() {}, syncWordLyricPlayback() {} },
        content: { updateMusicMiniPlayer() {} }, onlinePlaylist: { currentPlaylistData: null },
        debug: { log() {} }, render: { scheduleRender() {}, setPlaybackProgress() {} }
    };
    const player = createPlayback({ ...services, playbackView: createPlaybackView(services) });
    player.initialize();
    return { player, queue, loop, audio: FakeAudioContext.instances.at(-1) };
}

test('playback state is a stable live read-only view and stale decodes cannot commit', () => {
    const { player, audio } = fixture();
    const view = player.playbackState;
    const old = player.beginPlaybackAction();
    const current = player.beginPlaybackAction();
    assert.throws(() => player.commitDecodedAudio(old, audio.decoded), { stale: true });
    assert.equal(player.audioBuffer, null);
    player.commitDecodedAudio(current, audio.decoded);
    assert.equal(view.duration, audio.decoded.duration);
    assert.throws(() => { view.duration = 0; }, TypeError);
    assert.equal(view, player.playbackState);
});

test('only current loads can take over; stale failures, page completion and restoration cannot override playback', () => {
    const { player, audio } = fixture();
    assert.equal('setPlaybackStatus' in player, false);
    const old = player.getPlaybackLoad(player.beginPlaybackAction());
    const token = player.beginPlaybackAction();
    const load = player.getPlaybackLoad(token);
    assert.ok(player.prepareTrackLoad(load));
    player.reportPlaybackFailure(old.token, 'stale');
    player.endPageWait();
    player.queueReady();
    assert.equal(player.playbackState.status, 'loading');
    player.requestPlaybackPause();
    assert.ok(player.prepareTrackLoad(load));
    assert.equal(player.playbackState.status, 'paused');
    player.reportPlaybackFailure(token, 'failed');
    assert.equal(player.playbackState.error, 'failed');
    player.releasePlaybackLoad(load);
    player.commitDecodedAudio(token, audio.decoded);
    player.startAudio(0);
    assert.equal(player.prepareTrackLoad(old), false);
    player.queueReady();
    player.reportPlaybackFailure(token, 'late');
    assert.equal(player.playbackState.status, 'playing');
    assert.equal(player.playbackState.error, '');
});

test('cloud can borrow only the current identical encoded file and never retains it after release', async () => {
    const { player, queue } = fixture();
    const token = player.beginPlaybackAction();
    const load = player.getPlaybackLoad(token, queue.playlist[0]);
    const blob = new Blob([new Uint8Array(8)]);
    const md5 = '1234567890abcdef1234567890abcdef';
    let encoded = { blob, songId: 11, md5, size: 8 };
    await player.prepareStream(load, { media: { ready: Promise.resolve(), duration: 20, time: 0,
        observe() {}, connect() {}, dispose() {}, bufferedEnd: () => 0 },
        peekEncoded: () => encoded, releaseEncoded() { encoded = null; } });
    assert.equal(player.getEncodedAudioForCloud({ songId: 11, md5, size: 8 }), blob);
    for (const identity of [{ songId: 12, md5, size: 8 }, { songId: 11, md5: '', size: 8 },
        { songId: 11, md5: '0'.repeat(32), size: 8 }, { songId: 11, md5, size: 9 }]) {
        assert.equal(player.getEncodedAudioForCloud(identity), null);
    }
    player.invalidatePlaybackAction();
    assert.equal(player.getEncodedAudioForCloud({ songId: 11, md5, size: 8 }), null);
});

test('temporary audition uses the same PCM but its own loop clock, and normal playback restores the configured loop', () => {
    const { player, audio, loop } = fixture();
    player.commitDecodedAudio(player._currentPlayActionToken, audio.decoded);
    loop.loopState = { active: true, start: 2, end: 8 };
    const decoded = player.audioBuffer;
    assert.equal(player.startLoopPreview(4, 12), true);
    assert.equal(player.sourceNode.loopStart, 4); assert.equal(player.sourceNode.loopEnd, 12);
    assert.equal(player.sourceNode.buffer, decoded);
    audio.currentTime = 3;
    assert.equal(player.getCurrentTime(), 5.5);
    assert.deepEqual(loop.loopState, { active: true, start: 2, end: 8 });
    player.cancelLoopPreview();
    assert.equal(player.sourceNode.loopStart, 2); assert.equal(player.sourceNode.loopEnd, 8);
    assert.equal(player.getCurrentTime(), 5.5);
    assert.equal(player.audioBuffer, decoded); assert.equal(audio.decodeCalls.length, 0);
});

test('invalid auditions retain the current source and pause discards the temporary loop', () => {
    const { player, audio, loop } = fixture();
    player.commitDecodedAudio(player._currentPlayActionToken, audio.decoded);
    player.startAudio(2); const original = player.sourceNode;
    for (const range of [[NaN, 12], [-1, 12], [12, 4], [1, audio.decoded.duration + 1]]) {
        assert.equal(player.startLoopPreview(...range), false);
        assert.equal(player.sourceNode, original);
    }
    player.startLoopPreview(4, 12);
    player.requestPlaybackPause();
    assert.equal(player.getActiveCustomLoop(), null);
    player.startAudio(player.playbackState.pauseTime);
    assert.equal(player.sourceNode.loop, false); assert.equal(loop.loopState.active, false);
});

test('an interrupted audition pauses without advancing the queue or restarting the permanent loop', () => {
    const { player, audio, loop, queue } = fixture();
    player.commitDecodedAudio(player._currentPlayActionToken, audio.decoded);
    loop.loopState = { active: true, start: 2, end: 8 };
    let advanced = 0; queue.handleNext = () => { advanced++; };
    player.startLoopPreview(4, 12); const source = player.sourceNode, count = audio.sources.length;
    source.onended();
    assert.equal(player.playbackState.status, 'paused');
    assert.equal(audio.sources.length, count); assert.equal(advanced, 0);
    assert.equal(player.getActiveCustomLoop().start, 2);
});

test('direct complete playback checks decoded memory before entering the browser decoder', async () => {
    const { player, audio } = fixture();
    const load = player.getPlaybackLoad(player.beginPlaybackAction());
    await assert.rejects(player.decodePlaybackLoad(load, new ArrayBuffer(16), 1800), { code: 'AUDIO_BUDGET' });
    await assert.rejects(player.decodePlaybackLoad(load, new ArrayBuffer(16), 300, { flacInfo: { channels: 8 } }), { code: 'AUDIO_BUDGET' });
    assert.equal(audio.decodeCalls.length, 0);
});

test('only the latest complete track waits for the native decoder', async () => {
    const { player, audio } = fixture();
    const busy = Promise.withResolvers();
    audio.decodeHook = () => busy.promise;
    const start = data => player.decodePlaybackLoad(player.getPlaybackLoad(player.beginPlaybackAction()), data, 60);
    const first = new ArrayBuffer(8), last = new ArrayBuffer(16);
    const active = start(first);
    const skipped = assert.rejects(start(new ArrayBuffer(12)), { stale: true });
    const current = start(last);
    await skipped;
    assert.deepEqual(audio.decodeCalls, [first]);
    busy.resolve(audio.decoded);
    await active;
    assert.equal(await current, audio.decoded);
    assert.deepEqual(audio.decodeCalls, [first, last]);
});

test('failure frees the decoder but a paused waiting load still needs resume', async () => {
    const { player, audio } = fixture();
    const busy = Promise.withResolvers();
    audio.decodeHook = () => busy.promise;
    const active = player.decodePlaybackLoad(player.getPlaybackLoad(player.beginPlaybackAction()), new ArrayBuffer(8), 60);
    const next = player.getPlaybackLoad(player.beginPlaybackAction());
    const waiting = player.decodePlaybackLoad(next, new ArrayBuffer(16), 60);
    player.requestPlaybackPause();
    audio.decodeHook = null;
    busy.reject(new Error('bad audio'));
    await assert.rejects(active, /bad audio/);
    await tick();
    assert.equal(audio.decodeCalls.length, 1);
    await player.requestPlaybackPlay();
    assert.equal(await waiting, audio.decoded);
    assert.equal(audio.decodeCalls.length, 2);
});

test('account cancellation releases a queued download without waiting for old decoding', async () => {
    const { player, audio } = fixture();
    const busy = Promise.withResolvers();
    audio.decodeHook = () => busy.promise;
    const active = player.decodePlaybackLoad(player.getPlaybackLoad(player.beginPlaybackAction()), new ArrayBuffer(8), 60);
    const next = player.getPlaybackLoad(player.beginPlaybackAction());
    const { signal } = player.beginLoadRequest();
    const waiting = player.decodePlaybackLoad(next, new ArrayBuffer(16), 60, {}, { checkSource: () => signal.throwIfAborted() });
    player.cancelAccountLoad();
    await assert.rejects(waiting, { name: 'AbortError' });
    busy.resolve(audio.decoded);
    await active;
    assert.equal(audio.decodeCalls.length, 1);
});

test('pause during loading retains download and compressed data until resume', async () => {
    const { player, audio } = fixture();
    const token = player.beginPlaybackAction(), load = player.getPlaybackLoad(token);
    const controller = player.beginLoadRequest();
    player.requestPlaybackPause();
    const compressed = new ArrayBuffer(16);
    const decode = player.decodePlaybackLoad(load, compressed, 60);
    await tick();
    assert.equal(controller.signal.aborted, false);
    assert.equal(audio.decodeCalls.length, 0);
    await player.requestPlaybackPlay();
    const decoded = await decode;
    assert.equal(audio.decodeCalls.length, 1);
    assert.equal(audio.decodeCalls[0], compressed);
    player.commitDecodedAudio(player._currentPlayActionToken, decoded);
    player.finishPlaybackLoad(load);
    assert.equal(player.playbackState.status, 'playing');
});

test('paused stale load wakes and cannot decode or overwrite the next song', async () => {
    const { player, audio, queue } = fixture();
    const token = player.beginPlaybackAction(), load = player.getPlaybackLoad(token);
    player.requestPlaybackPause();
    const result = player.decodePlaybackLoad(load, new ArrayBuffer(8), 60).catch(error => error);
    await tick();
    queue.curIdx = 1;
    player.beginPlaybackAction();
    assert.equal((await result).stale, true);
    assert.equal(audio.decodeCalls.length, 0);
});

test('pause during decode stays paused after decode and resume reuses AudioBuffer', async () => {
    const { player, audio } = fixture();
    const token = player.beginPlaybackAction(), load = player.getPlaybackLoad(token);
    let finish;
    audio.decodeHook = () => new Promise(resolve => { finish = resolve; });
    const decode = player.decodePlaybackLoad(load, new ArrayBuffer(16), 60);
    player.requestPlaybackPause();
    finish(audio.decoded);
    player.commitDecodedAudio(player._currentPlayActionToken, await decode);
    player.finishPlaybackLoad(load);
    assert.equal(player.playbackState.status, 'paused');
    await player.requestPlaybackPlay();
    assert.equal(audio.decodeCalls.length, 1);
    assert.equal(player.playbackState.status, 'playing');
});

test('single-track and custom loop keep sample-level Web Audio loop configuration', () => {
    const { player, queue, loop, audio } = fixture();
    player.commitDecodedAudio(player._currentPlayActionToken, audio.decoded);
    queue.playMode = 2;
    player.startAudio(125);
    assert.equal(player.sourceNode.loop, true);
    assert.equal(player.sourceNode.loopStart, 0);
    assert.equal(player.sourceNode.loopEnd, 120);
    assert.deepEqual(player.sourceNode.started, [0, 5]);
    loop.loopState = { active: true, start: 10, end: 100 };
    player.startAudio(105);
    assert.equal(player.sourceNode.loopStart, 10);
    assert.equal(player.sourceNode.loopEnd, 100);
    assert.deepEqual(player.sourceNode.started, [0, 15]);
    loop.loopState.active = false;
    queue.playMode = 0;
    player.startAudio(0);
    assert.equal(player.sourceNode.loop, false);
});

test('repeated play requests share the pending unlock and stale unlock cannot restart audio', async () => {
    const { player, audio, queue } = fixture();
    player.beginPlaybackAction();
    player.commitDecodedAudio(player._currentPlayActionToken, audio.decoded);
    audio.state = 'suspended';
    let unlock;
    audio.resumeHook = () => new Promise(resolve => { unlock = () => { audio.state = 'running'; resolve(); }; });
    const first = player.requestPlaybackPlay(), second = player.requestPlaybackPlay();
    assert.equal(first, second);
    queue.curIdx = 1;
    player.beginPlaybackAction();
    unlock();
    await first;
    assert.notEqual(player.playbackState.status, 'playing');
});

test('system media controls follow PCM single-loop wrap, pause, seek zero and resume without another decode', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const handlers = new Map(), positions = [];
    navigator.mediaSession = { setActionHandler: (name, callback) => handlers.set(name, callback),
        setPositionState: state => positions.push(state) };
    const { player, queue, audio } = fixture();
    t.after(() => player.finishQueue());
    player.commitDecodedAudio(player._currentPlayActionToken, audio.decoded);
    queue.playMode = 2;
    player.startAudio(119.5);
    const loopingSource = player.sourceNode;
    assert.equal(positions.at(-1).position, 119.5);
    audio.currentTime += 1;
    t.mock.timers.tick(1000);
    assert.equal(positions.at(-1).position, 0.5);
    assert.equal(player.sourceNode, loopingSource);
    handlers.get('pause')(); handlers.get('pause')();
    const sourcesBeforeSeek = audio.sources.length;
    handlers.get('seekto')({ seekTime: 0 });
    assert.equal(player.getCurrentTime(), 0);
    assert.equal(positions.at(-1).position, 0);
    assert.equal(audio.sources.length, sourcesBeforeSeek);
    assert.equal(player.playbackState.status, 'paused');
    await handlers.get('play')();
    assert.equal(player.playbackState.status, 'playing');
    assert.equal(player.sourceNode.loop, true);
    assert.equal(player.sourceNode.loopEnd, 120);
    assert.equal(audio.decodeCalls.length, 0);
});

test('system seeks retain custom A/B loop normalization and report its actual resumed position', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const handlers = new Map(), positions = [];
    navigator.mediaSession = { setActionHandler: (name, callback) => handlers.set(name, callback),
        setPositionState: state => positions.push(state) };
    const { player, loop, audio } = fixture();
    t.after(() => player.finishQueue());
    player.commitDecodedAudio(player._currentPlayActionToken, audio.decoded);
    loop.loopState = { active: true, start: 10, end: 100 };
    player.startAudio(20);
    handlers.get('seekto')({ seekTime: 110 });
    assert.equal(player.getCurrentTime(), 20);
    assert.equal(positions.at(-1).position, 20);
    assert.equal(player.sourceNode.loopStart, 10);
    assert.equal(player.sourceNode.loopEnd, 100);
    assert.equal(player.playbackState.status, 'playing');
});
