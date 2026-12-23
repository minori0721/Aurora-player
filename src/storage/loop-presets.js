import { normalizeImportKey } from '../playlist/paths.js';

export const SLOT_COUNT = 3;

export function loopTrackKey(track) {
    if (!track) return null;
    if (track.netease) {
        const id = Number(track.songId || track.songData?.id);
        return Number.isSafeInteger(id) && id > 0 ? 'loops:v1:netease:' + id : null;
    }
    const file = track.file || track.asset;
    const path = normalizeImportKey(track.asset?.relativePath || file?.name || '');
    if (!path || !Number.isSafeInteger(file?.size) || !Number.isSafeInteger(file.lastModified)) return null;
    return 'loops:v1:local:' + JSON.stringify([path, file.size, file.lastModified]);
}

export function makePreset({ start, end }, rate, duration, recording) {
    return { start, end, rate, duration, recording, toSamples: Math.round(start * rate), fromSamples: Math.round(end * rate) };
}

function validPoint(point) {
    return point && Number.isFinite(point.start) && Number.isFinite(point.end) && point.start >= 0
        && point.end > point.start && Number.isSafeInteger(point.rate) && point.rate > 0
        && Number.isFinite(point.duration) && point.duration >= point.end
        && point.toSamples === Math.round(point.start * point.rate)
        && point.fromSamples === Math.round(point.end * point.rate);
}

export function readPresets(data) {
    const slots = Array.from({ length: SLOT_COUNT }, (_, index) => {
        const item = data?.slots?.[index];
        return validPoint(item) && typeof item.name === 'string' ? item : null;
    });
    const selected = data?.selected;
    return { slots, recent: validPoint(data?.recent) ? data.recent : null,
        selected: Number.isInteger(selected) && slots[selected] ? selected : -1 };
}

export function incompatiblePreset(point, duration, recording) {
    if (!duration) return '';
    if (point.end > duration) return '终点超出当前音频时长';
    if (Math.abs(point.duration - duration) > 0.5
        || (point.recording && recording && point.recording !== recording)) return '音源或时长已变化，请重新确认循环点';
    return '';
}

// Merge with the latest record inside one transaction: a recent-point write must
// never replace named slots saved by another tab or an earlier pending action.
export async function accessPresets(cache, key, update) {
    const db = await cache.openIdb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(cache.IDB_PLAYER_STORE, update ? 'readwrite' : 'readonly');
        const store = tx.objectStore(cache.IDB_PLAYER_STORE);
        const request = store.get(key);
        let record;
        tx.oncomplete = () => resolve(record);
        tx.onabort = () => reject(tx.error || new Error('循环存档读写失败'));
        request.onsuccess = () => {
            record = readPresets(request.result);
            if (!update) return;
            try {
                update(record);
                store.put(record, key);
            } catch (error) {
                tx.abort();
                reject(error);
            }
        };
    });
}
