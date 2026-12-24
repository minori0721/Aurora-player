import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryIndexedDb } from './helpers/indexeddb.mjs';
import { createCache } from '../src/storage/cache.js';
import { exportBackup, importBackup, clearAnalysis, storageStats } from '../src/storage/backup.js';
import { listeningEntry } from '../src/storage/listening.js';
import { makePreset, loopTrackKey } from '../src/storage/loop-presets.js';
import { MANUAL_PREFIX, migrateSync, loadOffset, writeOffset } from '../src/lyrics/sync-records.js';

const old = 'aurora.lyricSync.records';
const manual = (key, ms) => ({ key, manual: true, ms });
const auto = (key, ms) => ({ key, manual: false, ms, scope: 'mix', version: 2 });
const song = { netease: true, songId: 7, name: 'Test' };
const local = { name: 'Demo', asset: { name: 'demo.mp3', relativePath: 'cd/demo.mp3', size: 8, lastModified: 2 } };
const slot = name => ({ ...makePreset({ start: 0, end: 4 }, 44100, 25, ''), name });
const queue = { selectedIndex: 1, tracks: [
    { type: 'local', ...local.asset, handle: { secret: 'PRIVATE' }, file: 'PRIVATE' },
    { type: 'netease', id: 7, title: 'Test', displayName: 'Test', artists: [], cookie: 'PRIVATE',
        album: { id: 0, name: '', picUrl: 'https://p3.music.126.net/a/1.jpg?token=PRIVATE' } }
] };
const persistence = { backupPlaylist: () => queue };

function fixture(t) {
    const db = createMemoryIndexedDb(), prefs = new Map();
    const storage = { getItem: k => prefs.get(k) ?? null, setItem: (k, v) => prefs.set(k, v), removeItem: k => prefs.delete(k) };
    for (const [key, value] of Object.entries({ indexedDB: db, localStorage: storage })) {
        const prev = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => prev ? Object.defineProperty(globalThis, key, prev) : delete globalThis[key]);
    }
    return { db, cache: createCache(), player: db.stores.get('player-state'), prefs };
}

test('sync migration commits before removal, keeps zero, protects concurrent edits and retries failed transactions', async t => {
    const { cache, prefs, player } = fixture(t);
    prefs.set(old, JSON.stringify([manual('a', 300), auto('b', -50), auto('c', 0)]));
    prefs.set(old + '.manual', JSON.stringify([manual('a', 0), manual('d', 110)]));
    player.set(MANUAL_PREFIX + 'd', manual('d', -450));
    const before = new Map(prefs);
    const open = cache.openIdb;
    cache.openIdb = async () => ({ transaction() { throw new Error('denied'); } });
    await assert.rejects(migrateSync(cache), /denied/);
    assert.equal((await loadOffset(cache, 'a', false)).ms, 0);
    assert.deepEqual(prefs, before);
    cache.openIdb = open;
    const pending = migrateSync(cache);
    await Promise.resolve();
    prefs.set(old, JSON.stringify([manual('new', 350)]));
    await pending;
    assert.ok(prefs.has(old));
    assert.ok(!prefs.has(old + '.manual'));
    assert.equal((await loadOffset(cache, 'a', false)).ms, 0);
    assert.equal((await loadOffset(cache, 'd', true)).ms, -450);
    await writeOffset(cache, 'a', auto('a', 100));
    assert.equal((await loadOffset(cache, 'a', true)).ms, 0);
    assert.deepEqual(await loadOffset(cache, 'b', true), auto('b', -50));
    assert.equal((await storageStats(cache)).autoCount, 2);
    await clearAnalysis(cache);
    assert.equal(await loadOffset(cache, 'b', true), undefined);
    assert.equal((await loadOffset(cache, 'a', true)).ms, 0);
    await writeOffset(cache, 'a', null);
    assert.equal(await loadOffset(cache, 'a', true), undefined);
});

test('a damaged legacy group does not block valid groups or get erased during migration', async t => {
    const { prefs, cache } = fixture(t);
    t.mock.method(console, 'warn', () => {});
    prefs.set(old + '.normal', 'not json');
    prefs.set(old + '.manual', JSON.stringify([manual('kept', -230)]));
    await migrateSync(cache);
    assert.equal((await loadOffset(cache, 'kept', false)).ms, -230);
    assert.equal(prefs.get(old + '.normal'), 'not json');
    assert.equal(prefs.has(old + '.manual'), false);
});

test('large playlist export preserves queue order, manual next songs and source, not the account identifier', async t => {
    const { cache } = fixture(t);
    const tracks = Array.from({ length: 3000 }, (_, i) => ({ ...queue.tracks[1], id: i + 1 }));
    const source = { type: 'netease-playlist', id: '902', readAs: 12345, loadedCount: tracks.length, totalCount: tracks.length };
    const manual = { current: tracks[15], pending: [tracks[3], tracks[2]] };
    const backup = await exportBackup(cache, { backupPlaylist: () => ({ source, tracks, selectedIndex: 2800, manual }) });
    assert.equal(backup.playlist.tracks.length, 3000);
    assert.equal(backup.playlist.tracks[backup.playlist.selectedIndex].id, 2801);
    assert.deepEqual(backup.playlist.manual.pending.map(t => t.id), [4, 3]);
    assert.equal(backup.playlist.manual.current.id, 16);
    assert.equal(backup.playlist.source.id, '902');
    assert.equal(backup.playlist.source.readAs, null);
});

test('backup round trips local and online metadata, preserving local conflicts and excluding credentials and caches', async t => {
    const { cache, player, prefs } = fixture(t);
    prefs.set('netease_cookie', 'PRIVATE');
    prefs.set('aurora_public_profile', 'PRIVATE');
    prefs.set('netease_quality', 'lossless');
    prefs.set('aurora_record_history', 'off');
    player.set('unrelated', 'PRIVATE');
    player.set('listening:v1', [listeningEntry(song, 345), listeningEntry(local, 123)]);
    const id = loopTrackKey(local);
    player.set(id, { selected: 1, recent: slot('recent'), slots: [slot('first'), slot('second'), null] });
    await writeOffset(cache, 'manual', manual('manual', 0));
    await writeOffset(cache, 'auto', auto('auto', 300));
    const backup = JSON.parse(JSON.stringify(await exportBackup(cache, persistence)));
    assert.ok(!JSON.stringify(backup).includes('PRIVATE'));
    assert.equal(backup.playlist.selectedIndex, 1);
    assert.deepEqual(backup.offsets, [manual('manual', 0)]);
    assert.equal(backup.history.length, 2);
    assert.equal(backup.loops[0].slots[1].name, 'second');
    player.clear();
    prefs.delete('netease_quality');
    await importBackup(cache, {}, backup);
    assert.ok(!prefs.has('netease_quality'));
    assert.equal(player.get(id).selected, 1);
    assert.equal((await loadOffset(cache, 'manual', false)).ms, 0);
    player.set(id, { selected: -1, slots: [slot('kept'), null, null] });
    await writeOffset(cache, 'manual', manual('manual', -150));
    backup.settings.netease_cookie = 'REPLACED';
    await importBackup(cache, {}, backup, { preferences: true });
    assert.equal(player.get('listening:v1').length, 2);
    assert.deepEqual(player.get(id).slots.map(s => s?.name), ['kept', 'second', undefined]);
    assert.equal(player.get(id).selected, -1);
    assert.equal((await loadOffset(cache, 'manual', false)).ms, -150);
    assert.equal(prefs.get('netease_quality'), 'lossless');
    assert.equal(prefs.get('netease_cookie'), 'PRIVATE');
});

test('invalid backups fail before any writes and a database failure rolls back changed preferences', async t => {
    const { cache, prefs, player } = fixture(t);
    const data = await exportBackup(cache, persistence);
    prefs.set('lyric_mode', 'both');
    const before = new Map(prefs);
    for (const patch of [{ version: 2 }, { offsets: [manual('bad', 50000)] }, { loops: [{ key: 'current-playlist' }] },
        { playlist: { ...queue, selectedIndex: 5 } }, { history: [{ key: 'cookie' }] }]) {
        await assert.rejects(importBackup(cache, {}, { ...data, ...patch }, { preferences: true }));
        assert.deepEqual(prefs, before);
        assert.equal(player.size, 0);
    }
    cache.openIdb = async () => { throw new Error('failure'); };
    await assert.rejects(importBackup(cache, {}, data, { preferences: true }), /failure/);
    assert.deepEqual(prefs, before);
});

test('damaged lyric preferences use playback defaults without rewriting the preference', async t => {
    const { cache, prefs } = fixture(t);
    prefs.set('aurora.lyricSync', '{invalid');
    assert.ok((await storageStats(cache)).userBytes > 0);
    const backup = await exportBackup(cache, persistence);
    assert.deepEqual(backup.settings['aurora.lyricSync'], { detect: true, auto: false });
    assert.equal(prefs.get('aurora.lyricSync'), '{invalid');
});

test('old durations and labels are repaired only on export; bad rows do not shift the selected song', async t => {
    const { cache, player } = fixture(t);
    const fresh = listeningEntry({ ...song, songData: { dt: '123456.5' } }, 321);
    assert.equal(fresh.duration, 123457);
    const rows = [{ ...fresh, duration: 1100.6 }, { key: 'file:invalid', name: 'bad', at: 123 }];
    player.set('listening:v1', rows);
    const tracks = [{ ...queue.tracks[0], relativePath: '' }, { ...queue.tracks[1], id: 0 },
        { ...queue.tracks[1], durationMs: 456.7, title: 'a'.repeat(8200) }];
    const report = {};
    const data = await exportBackup(cache, { backupPlaylist: () => ({ tracks, selectedIndex: 2 }) }, report);
    assert.deepEqual(report, { shortened: 1, skipped: 2 });
    assert.equal(data.history.length, 1);
    assert.equal(data.history[0].duration, 1101);
    assert.equal(data.playlist.tracks[0].relativePath, 'demo.mp3');
    assert.equal(data.playlist.selectedIndex, 1);
    assert.equal(data.playlist.tracks[1].durationMs, 457);
    assert.equal(data.playlist.tracks[1].title.length, 8192);
    assert.equal(tracks[2].title.length, 8200);
    assert.equal(rows[0].duration, 1100.6);
    for (const edit of [d => d.history[0].duration = 0.5, d => d.playlist.tracks[0].relativePath = '',
        d => d.playlist.tracks[1].title = tracks[2].title, d => d.history.push(d.history[0])]) {
        const tampered = structuredClone(data);
        edit(tampered);
        await assert.rejects(importBackup(cache, {}, tampered));
        assert.equal(player.get('listening:v1'), rows);
    }
    player.clear();
    await importBackup(cache, {}, data);
    assert.equal(player.get('listening:v1')[0].duration, 1101);
});
