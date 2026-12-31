import test from 'node:test';
import assert from 'node:assert/strict';
import { createMetadata } from '../src/audio/metadata.js';
import { actualLevel, isCloudAudio, sameAudio } from '../src/audio/resource.js';
import { canRecover, createRecovery, downloadWithStandby } from '../src/audio/recovery.js';
import { createTransfer } from '../src/audio/transfer.js';

const cloud = { url: 'https://m803.music.126.net/a/jd-musicrep-privatecloud-audio-public/obj/x.flac', md5: 'a'.repeat(32), type: 'FLAC', sr: 192000 };
test('cloud origin follows the active audio, not track flags or the query string', () => {
    assert.equal(isCloudAudio(cloud), true);
    assert.equal(isCloudAudio({ pc: {}, url: 'https://other.example/?x=' + cloud.url }), false);
    const tags = [];
    const meta = createMetadata({ lyrics: { setArtistTag: label => tags.push(label) } });
    meta.setStreamQuality(cloud, cloud.url);
    meta.setDecodedQuality({ label: 'MP3' }, { url: 'https://cdn.example/test.mp3' });
    meta.resetQuality();
    assert.deepEqual(tags, ['网易云(云盘)', '网易云']);
    assert.equal(meta.onlineSource, '网易云');
});
test('deduplicate only a real digest or the exact address, never the size or bitrate', () => {
    const other = { ...cloud, url: cloud.url + '?changed', md5: cloud.md5.toUpperCase() };
    assert.ok(sameAudio(cloud, other));
    assert.ok(!sameAudio(cloud, { ...other, md5: 'b'.repeat(32) }));
    assert.ok(sameAudio({ url: cloud.url }, cloud));
    assert.ok(!sameAudio({ size: 42, br: 320000 }, { size: 42, br: 320000 }));
    assert.equal(actualLevel(cloud), 'hires');
    assert.equal(actualLevel({ type: 'mp3', br: 128012 }), 'standard');
    assert.equal(actualLevel({ type: 'mp3', br: 128012, mode: 'VBR' }), '');
    assert.equal(actualLevel({ type: 'flac', level: 'hires', sr: 44100, bitsPerSample: 16 }), 'lossless');
    assert.ok(sameAudio(cloud, { url: cloud.url.replace('x.flac', cloud.md5 + '.flac?sig=2') }));
});

test('spend a single two-step recovery budget even if the replacement fails later', async () => {
    const calls = [], attempted = [];
    const recover = createRecovery({ original: { audioInfo: cloud }, transfer: createTransfer(),
        signal: new AbortController().signal, guard() {}, log() {}, duration: 230,
        lookup: async i => { calls.push(i); return { audioInfo: i ? { url: 'backup', time: 230000 } : { ...cloud, url: 'changed' } }; }
    });
    const prepare = next => { attempted.push(next.audioInfo.url); return next; };
    assert.ok(await recover(prepare));
    assert.equal(await recover(prepare), null);
    assert.deepEqual(calls, [0, 1]);
    assert.deepEqual(attempted, ['backup']);
});

test('an expired budget, account invalidation, cancellations and rate limits cannot launch another attempt', async t => {
    let now = 0, requests = 0;
    t.mock.method(Date, 'now', () => now);
    const options = { original: { audioInfo: cloud }, transfer: createTransfer(),
        signal: new AbortController().signal, guard() {}, log() {}, duration: 230,
        lookup: async () => { requests++; throw Object.assign(new Error('busy'), { status: 429 }); } };
    const recover = createRecovery(options);
    now = 12001;
    assert.equal(await recover(() => assert.fail()), null);
    await assert.rejects(createRecovery({ ...options, guard() { throw new Error('stale'); } })(null), /stale/);
    await assert.rejects(createRecovery(options)(null), { status: 429 });
    assert.equal(requests, 1);
    for (const error of [{ name: 'AbortError' }, { name: 'NotAllowedError' }, { stale: true }])
        assert.equal(canRecover(error), false);
});

test('pausing during a lookup prevents a new transfer or another candidate', async () => {
    let playing = true, calls = 0;
    const recover = createRecovery({ original: { audioInfo: cloud }, transfer: createTransfer(),
        signal: new AbortController().signal, guard() {}, log() {}, canContinue: () => playing,
        lookup: async () => { calls++; playing = false; return { audioInfo: { url: 'backup' } }; } });
    assert.equal(await recover(() => assert.fail()), null);
    assert.equal(calls, 1);
});

test('a changed track discards an already prepared transport without committing it', async () => {
    let current = true, disposed = 0;
    const recover = createRecovery({ original: { audioInfo: cloud }, transfer: createTransfer(),
        signal: new AbortController().signal, guard() { if (!current) throw Error('stale'); }, log() {}, duration: 230,
        lookup: async () => ({ audioInfo: { url: 'other' } })
    });
    await assert.rejects(recover(() => {
        current = false;
        return { media: { dispose() { disposed++; } } };
    }), /stale/);
    assert.equal(disposed, 1);
});

for (const action of ['handoff', 'pause', 'late-pause', 'cancel', 'tie', 'late-ready', 'probe-failed']) {
    test('standby waits for ten idle seconds and releases unused media: ' + action, async t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        t.mock.method(performance, 'now', () => Date.now());
        const controller = new AbortController(), file = Promise.withResolvers(), backup = Promise.withResolvers();
        let primary, secondary, progress, eligible = true, disposed = 0;
        const next = { media: { dispose() { disposed++; } } };
        const result = downloadWithStandby({
            signal: controller.signal, eligible: () => eligible,
            download(signal, onProgress) {
                primary = signal;
                progress = onProgress;
                return createTransfer().awaitWithSignal(file.promise, signal);
            },
            probe(signal) { secondary = signal; return backup.promise; }
        });
        t.mock.timers.tick(9000);
        progress();
        t.mock.timers.tick(9999);
        assert.equal(secondary, undefined);
        if (action === 'pause') eligible = false;
        t.mock.timers.tick(1);
        assert.equal(!!secondary, action !== 'pause');
        assert.equal(primary.aborted, false);
        if (action === 'cancel') controller.abort();
        if (action === 'tie' || action === 'late-ready') file.resolve('original');
        if (action === 'late-ready') await result;
        if (action === 'probe-failed') backup.reject(new Error('unavailable'));
        else backup.resolve(next);
        if (action === 'late-pause') queueMicrotask(() => { eligible = false; });
        if (action === 'cancel') await assert.rejects(result, { name: 'AbortError' });
        else if (action === 'handoff') {
            await assert.rejects(result, error => error.standby === next);
            assert.equal(primary.aborted, true);
        } else {
            await new Promise(r => setImmediate(r));
            file.resolve('original');
            assert.equal(await result, 'original');
        }
        assert.equal(disposed, ['pause', 'probe-failed', 'handoff'].includes(action) ? 0 : 1);
        if (secondary) assert.equal(secondary.aborted, true);
    });
}

for (const outcome of ['ok', 'broken', 'broken-first', 'cancel']) {
    test('a completed transfer does not discard the standby before decode: ' + outcome, async t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        t.mock.method(performance, 'now', () => Date.now());
        const controller = new AbortController();
        const file = Promise.withResolvers(), decoded = Promise.withResolvers(), backup = Promise.withResolvers();
        let requests = 0, releases = 0;
        const next = { media: { dispose() { releases++; } } };
        const result = downloadWithStandby({
            signal: controller.signal, eligible: () => true,
            download: () => file.promise, decode: () => decoded.promise,
            probe() { requests++; return backup.promise; }
        });
        t.mock.timers.tick(10000);
        file.resolve('bytes');
        await new Promise(r => setImmediate(r));
        if (outcome === 'broken-first') decoded.reject(new Error('bad file'));
        await new Promise(r => setImmediate(r));
        backup.resolve(next);
        if (outcome !== 'broken-first') await new Promise(r => setImmediate(r));
        if (outcome === 'ok') {
            decoded.resolve('PCM');
            assert.equal(await result, 'PCM');
        } else if (outcome === 'cancel') {
            controller.abort();
            decoded.reject(controller.signal.reason);
            await assert.rejects(result, { name: 'AbortError' });
        } else {
            if (outcome === 'broken') decoded.reject(new Error('bad file'));
            await assert.rejects(result, error => error.standby === next);
        }
        assert.equal(requests, 1);
        assert.equal(releases, outcome.startsWith('broken') ? 0 : 1);
    });
}

test('early transient lookup gets one final recheck within the remaining shared budget', async t => {
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    const signal = new AbortController().signal, calls = [], limits = [];
    const recover = createRecovery({
        original: { audioInfo: cloud }, guard() {}, log() {}, signal,
        transfer: { withRequestTimeout(signal, ms, message, run) { limits.push(ms); return run(signal); } },
        lookup: async index => {
            calls.push(index);
            now += 5000;
            if (calls.length === 1) throw Object.assign(new Error('unavailable'), { status: 503 });
            return null;
        }
    });
    await recover(null, signal);
    assert.deepEqual(calls, [0]);
    now += 30000;
    await recover(null);
    await recover(null);
    assert.deepEqual(calls, [0, 1, 0]);
    assert.deepEqual(limits, [6000, 6000, 2000]);
});

test('empty, duplicate, permanent and rate-limited results do not repeat an early lookup', async () => {
    for (const reason of ['empty', 'duplicate', 401, 403, 404, 429]) {
        const signal = new AbortController().signal, calls = [];
        const recover = createRecovery({
            original: { audioInfo: cloud }, guard() {}, log() {}, signal, transfer: createTransfer(),
            lookup: async index => {
                calls.push(index);
                if (index || reason === 'empty') return null;
                if (reason === 'duplicate') return { audioInfo: cloud };
                throw Object.assign(new Error('stop'), { status: reason });
            }
        });
        const early = recover(() => assert.fail(), signal);
        if (reason === 429) await assert.rejects(early, { status: 429 });
        else await early;
        await recover(() => assert.fail());
        assert.deepEqual(calls, reason === 429 ? [0] : [0, 1]);
    }
});
