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
