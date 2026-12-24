import test from 'node:test';
import assert from 'node:assert/strict';
import { createListeningClock } from '../src/audio/listening.js';
import { listeningEntry, listeningKey, listeningStore, recentEntries } from '../src/storage/listening.js';
import { createMemoryIndexedDb } from './helpers/indexeddb.mjs';

function setup() {
    const records = [];
    let now = 0, task;
    const timer = createListeningClock({ clock: () => now, record: id => records.push(id),
        schedule: (fn, delay) => { task = { fn, delay }; }, cancel: () => { task = null; } });
    return { ...timer, records, tick(seconds) { now += seconds; }, fire() { task.fn(); }, get task() { return task; } };
}

test('listening excludes loading, pauses and previews, and commits once per action across seeks and loops', () => {
    const s = setup();
    s.sync(1, false); s.tick(10);
    s.sync(1, true); s.tick(2);
    s.sync(1, false); s.tick(60);
    s.sync(1, true); assert.equal(s.task.delay, 3000);
    s.tick(1); s.fire(); assert.equal(s.task.delay, 2000);
    s.tick(2); s.fire();
    s.sync(1, true); s.tick(30); s.end(3);
    assert.deepEqual(s.records, [1]);
    assert.equal(s.task, null);
});

test('skips do not accumulate, a delayed background timer settles on switch, disabling discards pending plays', () => {
    const s = setup();
    s.sync(1, true); s.tick(4);
    s.sync(2, true); s.tick(4);
    s.sync(3, true); s.tick(9);
    s.sync(4, true); s.tick(4); s.discard(); s.tick(2);
    s.sync(5, true); s.tick(1); s.end(3);
    s.sync(6, true); s.tick(2.95); s.end(3);
    assert.deepEqual(s.records, [3, 6]);
});

test('metadata distinguishes local paths and never persists files, handles, signed playback URLs or raw song data', () => {
    const file = { size: 3, lastModified: 4, name: 'a.mp3' };
    const track = { file, asset: { relativePath: 'dir/a.mp3' }, name: 'a', fileHandle: {} };
    const local = listeningEntry(track, 10);
    assert.notEqual(local.key, listeningKey({ file }));
    assert.equal(local.file, undefined); assert.equal(local.fileHandle, undefined);
    const online = listeningEntry({ netease: true, songId: 42, songData: { name: 'a', url: 'signed', ar: [{ name: 'a', extra: 'signed' }] } });
    assert.ok(!JSON.stringify(online).includes('signed'));
    assert.equal(listeningEntry(null), null);
});

test('one local history keeps 300 distinct songs and supports removal and clearing across reloads', async () => {
    const db = createMemoryIndexedDb();
    const cache = { IDB_PLAYER_STORE: 'player-state', openIdb: () => new Promise(resolve => {
        const request = db.open();
        request.onsuccess = () => resolve(request.result);
    }) };
    const seed = Array.from({ length: 300 }, (_, key) => ({ key }));
    await listeningStore(cache, () => seed);
    await listeningStore(cache, rows => recentEntries(rows, { key: 301 }));
    const items = await listeningStore(cache, rows => recentEntries(rows, { key: 5 }));
    assert.equal(items.length, 300);
    assert.equal(items[0].key, 5); assert.equal(items[1].key, 301);
    assert.ok(!items.some(item => item.key === 299));
    await listeningStore(cache, rows => rows.filter(item => item.key !== 5));
    assert.deepEqual(await listeningStore(cache), items.slice(1));
    assert.deepEqual([...db.stores.get('player-state').keys()], ['listening:v1']);
    await listeningStore(cache, () => []);
    assert.deepEqual(await listeningStore(cache), []);
});
