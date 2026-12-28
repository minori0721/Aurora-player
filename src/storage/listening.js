import { normalizeImportKey } from '../playlist/paths.js';
import { coverImageUrl } from '../shared/cover-url.js';
import { storedDuration } from './playlist-schema.js';

export const HISTORY_LIMIT = 300;

export function listeningKey(track) {
    if (track?.netease) {
        const id = Number(track.songId || track.songData?.id);
        return Number.isSafeInteger(id) && id > 0 ? 'song:' + id : null;
    }
    const file = track?.file || track?.asset;
    if (!file || !Number.isSafeInteger(file.size) || !Number.isSafeInteger(file.lastModified)) return null;
    return 'file:' + JSON.stringify([normalizeImportKey(track.asset?.relativePath || file.name), file.size, file.lastModified]);
}

export function listeningEntry(track, at = Date.now()) {
    const key = listeningKey(track);
    if (!key) return null;
    if (!track.netease) return { key, at, name: track.name, fileName: track.file?.name || track.asset.name,
        relativePath: track.asset?.relativePath || track.file?.name || track.asset.name };
    const song = track.songData || {};
    const artists = (song.ar || song.artists || []).map(a => ({ id: Number(a.id) || 0, name: String(a.name || '') }));
    const album = song.al || song.album || {};
    const cover = /^https?:\/\//i.test(album.picUrl) ? coverImageUrl(album.picUrl, 100) : '';
    return { key, at, name: song.name || track.name, id: Number(track.songId || song.id), artists,
        album: { name: album.name || '', id: Number(album.id) || 0, picUrl: cover }, duration: storedDuration(song.dt || song.duration) };
}

export function recentEntries(entries, item) {
    return [item, ...entries.filter(row => row.key !== item.key)].slice(0, HISTORY_LIMIT);
}

// A single transaction avoids losing another tab's play or removal.
export async function listeningStore(cache, update) {
    const db = await cache.openIdb();
    return new Promise((resolve, reject) => {
        const key = 'listening:v1';
        const tx = db.transaction(cache.IDB_PLAYER_STORE, update ? 'readwrite' : 'readonly');
        const store = tx.objectStore(cache.IDB_PLAYER_STORE);
        const read = store.get(key);
        let entries;
        tx.oncomplete = () => resolve(entries);
        tx.onabort = () => reject(tx.error || new Error('历史记录不可用'));
        read.onsuccess = () => {
            entries = Array.isArray(read.result) ? read.result : [];
            if (update) {
                const next = update(entries);
                if (next !== entries) store.put(next, key);
                entries = next;
            }
        };
    });
}
