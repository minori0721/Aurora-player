// @ts-check
import { MANUAL_PREFIX, AUTO_KEYS, migrateSync } from '../lyrics/sync-records.js';
import { scanStore, transact } from './transaction.js';
import { readPresets } from './loop-presets.js';
import { HISTORY_LIMIT } from './listening.js';
import { lyricSyncKey, readLyricSettings, readPreference, savePreference } from './preferences.js';
import { backupData, choices, projectExport } from './backup-schema.js';

const historyKey = 'listening:v1';
const size = value => new TextEncoder().encode(JSON.stringify(value)).byteLength;

function settings() {
    const prefs = {};
    for (const [key, allowed] of Object.entries(choices)) {
        const value = readPreference(key);
        prefs[key] = allowed.includes(value) ? value : allowed[0];
    }
    prefs[lyricSyncKey] = readLyricSettings();
    return prefs;
}

async function collect(cache, exportData) {
    await migrateSync(cache);
    const result = { history: [], offsets: [], loops: [], settings: settings() };
    let autoBytes = 0, autoCount = 0, userBytes = size(result.settings);
    await transact(cache, 'readonly', store => scanStore(store, ({ key, value }) => {
        if (typeof key !== 'string') return;
        if (AUTO_KEYS.includes(key)) {
            autoBytes += size(value);
            autoCount += value.length;
            return;
        }
        if (key === historyKey) result.history = value;
        else if (key.startsWith(MANUAL_PREFIX)) result.offsets.push(value);
        else if (key.startsWith('loops:v1:')) result.loops.push({ key, ...readPresets(value) });
        else if (key !== 'current-playlist' && key !== 'current-playlist-selection') return;
        if (!exportData) userBytes += size(value);
    }));
    return exportData ? result : { autoBytes, autoCount, userBytes };
}

export async function storageStats(cache) {
    const [data, publicCache] = await Promise.all([collect(cache, false), cache.publicCacheStats()]);
    return { ...data, publicCache };
}

export async function clearAnalysis(cache) {
    await migrateSync(cache);
    await transact(cache, 'readwrite', store => AUTO_KEYS.forEach(key => store.delete(key)));
}

export async function exportBackup(cache, persistence, report) {
    const playlist = await persistence.backupPlaylist();
    const data = await collect(cache, true);
    return projectExport({ ...data, playlist, format: 'aurora-player', version: 1, createdAt: Date.now() }, report);
}

function mergeRecords(store, data) {
    const history = store.get(historyKey);
    history.onsuccess = () => {
        const entries = history.result || [];
        const saved = new Set(entries.map(r => r.key));
        const extra = data.history.filter(r => !saved.has(r.key)).sort((a, b) => b.at - a.at);
        entries.push(...extra.slice(0, Math.max(0, HISTORY_LIMIT - entries.length)));
        store.put(entries.sort((a, b) => b.at - a.at), historyKey);
    };
    for (const { key, ...item } of data.loops) {
        const read = store.get(key);
        read.onsuccess = () => {
            if (!read.result) return store.put(item, key);
            const local = readPresets(read.result);
            local.slots = local.slots.map((slot, i) => slot || item.slots[i]);
            local.recent ||= item.recent;
            store.put(local, key);
        };
    }
    for (const row of data.offsets) {
        const key = MANUAL_PREFIX + row.key;
        const read = store.get(key);
        read.onsuccess = () => { if (!read.result) store.put(row, key); };
    }
}

/**
 * @param {import('../services.js').Services['cache']} cache
 * @param {import('../services.js').Services['persistence']} persistence
 * @param {unknown} raw
 * @param {{playlist?: boolean, preferences?: boolean}} options
 */
export async function importBackup(cache, persistence, raw, { playlist, preferences } = {}) {
    const data = backupData(raw);
    await migrateSync(cache);
    const commit = async writeQueue => {
        // Preferences live outside IndexedDB. Undo only our own writes on failure.
        const applied = [];
        try {
            if (preferences) {
                for (const [key, pref] of Object.entries(data.settings)) {
                    const value = key === lyricSyncKey ? JSON.stringify(pref) : pref;
                    const previous = readPreference(key);
                    if (previous === value) continue;
                    if (!savePreference(key, value)) throw new Error('无法写入设置，请检查浏览器存储空间');
                    applied.push({ key, previous, value });
                }
            }
            await transact(cache, 'readwrite', store => {
                mergeRecords(store, data);
                writeQueue?.(store);
            });
        } catch (error) {
            for (const { key, previous, value } of applied.reverse()) {
                if (readPreference(key) === value) savePreference(key, previous);
            }
            throw error;
        }
    };
    if (playlist && data.playlist) await persistence.replaceStoredPlaylist(data.playlist, commit);
    else await commit();
}
