import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoopPresets } from '../src/audio/loop-presets.js';
import { accessPresets, loopTrackKey, makePreset, readPresets } from '../src/storage/loop-presets.js';
import { createMemoryIndexedDb } from './helpers/indexeddb.mjs';

const first = { netease: true, songId: 123 }, second = { netease: true, songId: 456 };
const info = { md5: 'original', size: 120000, type: 'mp3' };
const range = { start: 176418 / 44100, end: 529239 / 44100 };
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
    const db = createMemoryIndexedDb();
    const cache = { IDB_PLAYER_STORE: 'player-state', openIdb: () => new Promise(resolve => {
        const request = db.open();
        request.onsuccess = () => resolve(request.result);
    }) };
    const queue = { playlist: [first, second], curIdx: 0 };
    const playback = { _currentPlayActionToken: 1, playbackState: { duration: 30 }, isStreaming: true,
        isPlaybackActionCurrent(token, track) {
            return token === playback._currentPlayActionToken && track === queue.playlist[queue.curIdx];
        } };
    const f = { cache, db, queue, playback, enabled: null, edits: 0, fills: [], messages: [] };
    const view = {
        bind: fn => { f.manage = fn; }, reset() {}, render: record => { f.record = record; },
        message: text => f.messages.push(text), confirm: () => true,
        edit: (_, slots, index) => ({ name: 'loop ' + index, index: index < 0 ? 2 : index }),
        rename: () => '副歌'
    };
    const loop = { rate: () => 44100, range: () => range, version: () => f.edits,
        active: () => !!f.enabled, enable: item => { f.enabled = item; }, fill: item => f.fills.push(item) };
    const analysis = { cancelPreviewTimer() {}, cancelLoopAnalysisRun() {}, exportSLI: item => { f.exported = item; } };
    f.presets = createLoopPresets({ cache, playback, queue, analysis, loop, view });
    f.select = (index = 0, idle = false) => {
        queue.curIdx = index;
        playback._currentPlayActionToken++;
        return f.presets.select(queue.playlist[index], idle);
    };
    return f;
}

test('preset identities survive playlist restore, not same-name local replacements', () => {
    const file = { name: 'a.wav', lastModified: 1, size: 100 };
    const full = { file, asset: { relativePath: 'folder/a.wav' } };
    const restored = { asset: { ...file, relativePath: 'folder/a.wav' } };
    assert.equal(loopTrackKey(full), loopTrackKey(restored));
    assert.notEqual(loopTrackKey(full), loopTrackKey({ ...full, file: { ...file, lastModified: 2 } }));
    assert.notEqual(loopTrackKey(full), loopTrackKey({ file }));
    assert.equal(loopTrackKey(first), loopTrackKey({ netease: true, songData: { id: 123 } }));
    assert.equal(loopTrackKey({ name: 'a' }), null);
});

test('recent points survive A/B/A and idle reload without enabling or rounding', async () => {
    const f = fixture();
    await f.select();
    f.presets.ready(info);
    await f.presets.remember(range);
    await f.select(1);
    f.presets.ready(info);
    assert.equal(f.record.recent, null);
    assert.equal(f.fills.length, 0);
    await f.select(0, true);
    await f.select();
    f.presets.ready(info);
    assert.equal(f.fills.length, 2);
    for (const point of f.fills) {
        assert.equal(point.start, range.start);
        assert.equal(point.end, range.end);
        assert.equal(point.toSamples, 176418);
        assert.equal(point.fromSamples, 529239);
    }
    assert.equal(f.enabled, null);
    assert.equal(f.db.stats.writes, 1);
});

test('late IDB completion cannot affect another selection, an edit, or an applied SLI', async () => {
    const f = fixture();
    await f.select();
    f.presets.ready(info);
    await f.presets.save(range);
    await f.manage('default', 0);
    const old = f.select();
    f.presets.ready(info);
    await f.select(1);
    f.presets.ready(info);
    await old;
    const edited = f.select();
    f.presets.ready(info);
    f.edits++;
    await edited;
    assert.equal(f.enabled, null);
    await f.select();
    f.enabled = 'SLI';
    f.presets.ready(info);
    assert.equal(f.enabled, 'SLI');
    assert.equal(f.fills.length, 0);
});

test('explicit default waits for audio and refuses a changed source or duration', async () => {
    const f = fixture();
    await f.select();
    f.presets.ready(info);
    await f.presets.save(range);
    await f.manage('default', 0);
    await f.select(0, true);
    assert.equal(f.enabled, null);
    await f.select();
    f.presets.ready({ ...info, md5: 'different' });
    assert.match(f.messages.at(-1), /音源/);
    assert.equal(f.enabled, null);
    await f.select();
    f.playback.playbackState.duration = 10;
    f.presets.ready(info);
    assert.match(f.messages.at(-1), /超出/);
    assert.equal(f.enabled, null);
    f.playback.playbackState.duration = 30;
    await f.select();
    f.presets.ready(info);
    assert.equal(f.enabled.start, range.start);
    await f.manage('delete', 0);
    assert.equal(f.record.selected, -1);
    assert.equal(f.enabled.end, range.end);
});

test('candidate save, rename, export and full-slot overwrite do not mutate playback or recent', async () => {
    const f = fixture();
    await f.select();
    f.presets.ready(info);
    await f.presets.remember(range);
    for (let i = 0; i < 4; i++) await f.presets.save({ start: i, end: 15 });
    await f.manage('rename', 2);
    await f.manage('export', 2);
    assert.equal(f.exported.toSamples, 3 * 44100);
    assert.equal(f.record.slots[2].name, '副歌');
    assert.deepEqual(f.record.slots.map(s => s.start), [0, 1, 3]);
    await f.manage('load', 1);
    await tick();
    assert.equal(f.record.recent.start, 1);
    assert.equal(f.enabled, null);
    assert.equal(f.fills.length, 1);
});

test('recent writes preserve slots written by other tabs; corrupt or unavailable storage stays inert', async () => {
    const f = fixture();
    await f.select();
    f.presets.ready(info);
    await accessPresets(f.cache, loopTrackKey(first), record => {
        record.slots[2] = { ...makePreset(range, 44100, 30, ''), name: 'other' };
    });
    await f.presets.remember(range);
    assert.equal(f.record.slots[2].name, 'other');
    assert.equal(readPresets({ slots: [{ ...f.record.slots[2], end: NaN }], selected: 0 }).selected, -1);
    f.cache.openIdb = async () => { throw new Error('denied'); };
    await f.select();
    f.presets.ready(info);
    assert.match(f.messages.at(-1), /存储不可用/);
    assert.equal(f.enabled, null);
});
