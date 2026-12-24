export const lyricSyncKey = 'aurora.lyricSync';

export function readLyricSettings() {
    let saved;
    try { saved = JSON.parse(readPreference(lyricSyncKey)); }
    catch { saved = null; }
    // Older versions used a single "auto" switch.
    const detect = (saved?.detect ?? saved?.auto ?? true) === true;
    return { detect, auto: detect && saved?.auto === true && saved.apply !== false };
}

export function readPreference(key, storage) {
    try { return (storage === undefined ? localStorage : storage).getItem(key); }
    catch { return null; }
}

export function savePreference(key, value, storage) {
    try {
        if (storage === undefined) storage = localStorage;
        if (value === null) storage.removeItem(key);
        else storage.setItem(key, value);
        return true;
    } catch { return false; }
}
