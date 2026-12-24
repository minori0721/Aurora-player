import test from 'node:test';
import assert from 'node:assert/strict';
import { describeJsonCache } from '../src/storage/cache-policy.js';
import { createCompactPlaylistState, normalizePersistedPlaylistState, pickNewestPlaylistState, pickPlaylistSelectedIndex } from '../src/storage/playlist-schema.js';
import { createPorts, installPort, sealPorts } from '../src/shared/ports.js';
import { createPersistence } from '../src/storage/playlist.js';
import { createHost, withBaseQueue } from './helpers/host.mjs';

test('credential URLs never get public cache scope and volatile parameters do not split keys', () => {
    globalThis.window = { location: { href: 'http://localhost/' } };
    for (const field of ['cookie', 'TOKEN', 'key', 'csrf', 'MUSIC_U']) {
        const entry = describeJsonCache(`https://api.test/album?id=1&${field}=fake-secret&timestamp=4`, 'public');
        assert.equal(entry.scope, 'account');
        assert.equal(entry.key.includes('fake-secret'), false);
        assert.equal(entry.key.includes(`${field}=`), false);
    }
    assert.equal(describeJsonCache('https://api.test/album?id=1&timestamp=3').key, describeJsonCache('https://api.test/album?noCache=6&id=1').key);
    assert.equal(describeJsonCache('https://api.test/login', 'none').scope, 'none');
});

test('playlist migration preserves titles with delimiters and borrows only matching local handles', () => {
    const migrated = normalizePersistedPlaylistState({ schema: 2, tracks: [{ id: 7, name: 'A - B - Singer', ar: [{ id: 8, name: 'Singer' }] }] });
    assert.equal(migrated.tracks[0].title, 'A - B');
    const handle = { getFile() {} };
    const local = { type: 'local', name: 'song.ogg', relativePath: 'a/song.ogg', size: 123, lastModified: 9, handle };
    const older = { schema: 3, listId: 'list', revision: 1, selectedIndex: 0, tracks: [local] };
    const newer = { ...older, revision: 2, tracks: [{ ...local, handle: undefined }] };
    assert.equal(createCompactPlaylistState(older).tracks[0].handle, undefined);
    assert.equal(pickNewestPlaylistState(newer, older).tracks[0].handle, handle);
    assert.equal(pickNewestPlaylistState({ ...newer, tracks: [{ ...local, size: 999, handle: undefined }] }, older).tracks[0].handle, undefined);
});

test('selection snapshots cannot cross playlist identity or content revisions', () => {
    const state = { listId: 'a', revision: 10, selectedIndex: 0, tracks: [{}, {}, {}] };
    assert.equal(pickPlaylistSelectedIndex(state, { listId: 'b', contentRevision: 10, revision: 11, selectedIndex: 2 }), 0);
    assert.equal(pickPlaylistSelectedIndex(state, { listId: 'a', contentRevision: 9, revision: 11, selectedIndex: 2 }), 0);
    assert.equal(pickPlaylistSelectedIndex(state, { listId: 'a', contentRevision: 10, revision: 11, selectedIndex: 2 }), 2);
});

test('metadata saves reuse unchanged serialized records and never mutate an older queued snapshot', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const host = createHost().host, writes = [], reads = [0, 0, 0], versions = [0, 0, 0];
    const queue = withBaseQueue({ playlist: reads.map((_, index) => ({ netease: true, songId: index + 1,
        songData: { id: index + 1, get name() { reads[index]++; return `Song ${index + 1} v${versions[index]}`; }, ar: [], al: {} } })), curIdx: 0 });
    for (const [key, value] of Object.entries({ window: host, localStorage: host.localStorage })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
    }
    const persistence = createPersistence({ queue, onlinePlaylist: { getPersistedQueueSource: () => null }, debug: { log() {} },
        cache: { IDB_PLAYER_STORE: 'player-state', openIdb: async () => ({ transaction() {
            const tx = { objectStore: () => ({ put(value) { if (value.tracks) writes.push(value); queueMicrotask(() => tx.oncomplete()); } }) };
            return tx;
        } }) } });
    const flush = async () => { t.mock.timers.tick(120); for (let i = 0; i < 10; i++) await Promise.resolve(); };
    persistence.schedulePlaylistStateSave(true); await flush();
    const original = writes[0]; reads.fill(0); versions[0]++;
    persistence.schedulePlaylistTrackSave(0); await flush();
    assert.equal(reads[1], 0); assert.equal(reads[2], 0);
    assert.equal(writes[1].tracks[1], original.tracks[1]);
    assert.equal(original.tracks[0].title, 'Song 1 v0');
    assert.equal(writes[1].tracks[0].title, 'Song 1 v1');
    assert.notEqual(writes[1].revision, original.revision);
    const restored = JSON.parse(host.localStorage.getItem('aurora_playlist_snapshot_v3'));
    assert.equal(restored.tracks[0].title, 'Song 1 v1');
    queue.curIdx = 2; persistence.schedulePlaylistStateSave(); await flush();
    assert.equal(writes.length, 2);
    assert.equal(JSON.parse(host.localStorage.getItem('aurora_playlist_selection_v1')).selectedIndex, 2);
});

async function saveFixture(t) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
    const host = createHost().host;
    const queue = withBaseQueue({ playlist: [1, 2, 3].map(id => ({ netease: true, songId: id, name: 'Song ' + id })), curIdx: 0 });
    for (const [key, value] of Object.entries({ window: host, localStorage: host.localStorage })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
    }
    const writes = [], db = [];
    let quota = false;
    const set = host.localStorage.setItem.bind(host.localStorage);
    host.localStorage.setItem = (key, value) => {
        writes.push(key);
        if (quota && key === 'aurora_playlist_snapshot_v3') throw new DOMException('full', 'QuotaExceededError');
        set(key, value);
    };
    const persistence = createPersistence({ queue, debug: { log() {} }, onlinePlaylist: { getPersistedQueueSource: () => null },
        cache: { openIdb: async () => ({ transaction() {
            const tx = { objectStore: () => ({ put(value) { db.push(value); queueMicrotask(() => tx.oncomplete()); } }) };
            return tx;
        } }) } });
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const hide = () => { host.document.hidden = true; host.document.dispatchEvent({ type: 'visibilitychange' }); };
    persistence.initialize();
    await settle();
    return { host, queue, writes, db, hide, settle, persistence, setQuota(value) { quota = value; } };
}

test('a conflicting playlist import explains the abort and never schedules a stale queue write', async t => {
    const f = await saveFixture(t);
    const { persistence, host } = f;
    const key = 'aurora_playlist_selection_v1';
    const remote = JSON.stringify({ listId: 'other', revision: 999 });
    const attempt = async revision => {
        const commit = write => new Promise((resolve, reject) => {
            const read = { result: { revision } };
            write({ get: () => read, transaction: { abort: () => reject(new Error('aborted')) },
                put: () => reject(new Error('unexpected write')) });
            read.onsuccess();
        });
        await assert.rejects(persistence.replaceStoredPlaylist({ selectedIndex: 0, tracks: [] }, commit), /歌单已变更/);
        t.mock.timers.tick(200);
        await f.settle();
        assert.equal(f.db.length, 0);
        assert.equal(f.writes.length, 0);
    };
    await attempt(2000);
    persistence.schedulePlaylistStateSave(true);
    host.localStorage.setItem(key, remote);
    f.writes.length = 0;
    await attempt(999);
    assert.equal(host.localStorage.getItem(key), remote);
});

test('quota cooldown skips same content, keeps selection and retries on new content or expiry', async t => {
    const f = await saveFixture(t);
    t.mock.method(console, 'warn', () => {});
    const save = async changed => {
        f.persistence.schedulePlaylistStateSave(changed);
        t.mock.timers.tick(120);
        await f.settle();
    };
    const attempts = () => f.writes.filter(k => k === 'aurora_playlist_snapshot_v3').length;
    f.setQuota(true);
    await save(true);
    f.queue.curIdx = 1; await save(false);
    assert.equal(attempts(), 1);
    assert.equal(f.db.filter(x => x.tracks).length, 1);
    assert.equal(JSON.parse(f.host.localStorage.getItem('aurora_playlist_selection_v1')).selectedIndex, 1);
    f.queue.playlist.pop(); await save(true);
    assert.equal(attempts(), 2);
    f.setQuota(false);
    t.mock.timers.tick(300000);
    assert.equal(attempts(), 2);
    await save(false);
    assert.equal(attempts(), 3);
    assert.equal(JSON.parse(f.host.localStorage.getItem('aurora_playlist_snapshot_v3')).tracks.length, 2);
});

test('hidden flushes only scheduled changes, once across pagehide and debounce', async t => {
    const f = await saveFixture(t);
    f.hide();
    assert.equal(f.writes.length, 0);
    f.persistence.schedulePlaylistStateSave(true);
    f.hide();
    assert.equal(f.writes.length, 2);
    f.host.document.dispatchEvent({ type: 'pagehide' });
    t.mock.timers.tick(200);
    await f.settle();
    assert.equal(f.writes.length, 2);
    assert.equal(f.db.length, 2);
});

test('a newer selection written by another tab wins over an older queued hide', async t => {
    const f = await saveFixture(t);
    f.persistence.schedulePlaylistStateSave(true);
    f.host.localStorage.setItem('aurora_playlist_selection_v1', JSON.stringify({ listId: 'new', revision: 5000 }));
    f.hide();
    f.host.document.dispatchEvent({ type: 'pagehide' });
    t.mock.timers.tick(200);
    await f.settle();
    assert.equal(f.writes.length, 1);
    assert.equal(f.db.length, 0);
});

test('composition preserves live state without copying, and seals service interfaces', () => {
    let value = 1;
    const ports = createPorts(['one', 'two']);
    installPort(ports.one, { get value() { return value; }, set value(next) { value = next; } });
    installPort(ports.two, { read: () => ports.one.value });
    sealPorts(ports);
    ports.one.value = 2;
    assert.equal(ports.two.read(), 2);
    assert.throws(() => { ports.two.read = () => 0; }, TypeError);
    assert.throws(() => installPort(ports.one, {}));
});

test('composition rejects missing required services before startup', () => {
    const ports = createPorts(['required']);
    assert.throws(() => sealPorts(ports), /required/);
});

for (const name of ['SecurityError', 'QuotaExceededError', 'UnknownError', 'DataCloneError']) {
    for (const handle of [false, true]) {
        test(`playlist writes retry only clone failures with handles: ${name}, handle=${handle}`, async t => {
            t.mock.timers.enable({ apis: ['setTimeout'] });
            const host = createHost().host, values = [];
            const queue = withBaseQueue({ playlist: [{ name: 'local.wav', fileHandle: handle ? {} : null }], curIdx: 0 });
            for (const [key, value] of Object.entries({ window: host, localStorage: host.localStorage })) {
                const previous = Object.getOwnPropertyDescriptor(globalThis, key);
                Object.defineProperty(globalThis, key, { configurable: true, value });
                t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
            }
            let attempts = 0;
            const persistence = createPersistence({ queue, onlinePlaylist: { getPersistedQueueSource: () => null }, debug: { log() {} },
                cache: { IDB_PLAYER_STORE: 'player-state', openIdb: async () => ({ transaction() {
                    attempts++;
                    const tx = { abort() {}, objectStore: () => ({ put(state) {
                        if (state.tracks) {
                            values.push(state);
                            if (attempts === 1) throw new DOMException('synthetic write failure', name);
                        }
                        queueMicrotask(() => tx.oncomplete());
                    } }) };
                    return tx;
                } }) } });
            persistence.schedulePlaylistStateSave(true); t.mock.timers.tick(120);
            for (let i = 0; i < 8; i++) await Promise.resolve();
            const shouldRetry = name === 'DataCloneError' && handle;
            assert.equal(attempts, shouldRetry ? 2 : 1);
            assert.ok(host.localStorage.getItem('aurora_playlist_snapshot_v3'));
            if (shouldRetry) assert.equal(values[1].tracks[0].handle, undefined);
            assert.equal(queue.playlist[0].fileHandle !== null, handle);
        });
    }
}
