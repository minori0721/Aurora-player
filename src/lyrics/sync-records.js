import { readPreference, savePreference } from '../storage/preferences.js';
import { transact } from '../storage/transaction.js';

const legacy = 'aurora.lyricSync.records';
const groups = ['manual', 'corrected', 'normal'];
const storageKey = group => legacy + '.' + group;
const groupOf = row => row.manual ? 'manual' : row.ms === 0 ? 'normal' : 'corrected';
export const validOffset = ms => Number.isInteger(ms) && Math.abs(ms) <= 30000;

export const MANUAL_PREFIX = 'sync:v1:manual:';
export const AUTO_KEYS = ['sync:v1:corrected', 'sync:v1:normal'];
const migrations = new WeakMap();
const validRow = row => typeof row?.key === 'string' && row.key.length > 0 && validOffset(row.ms);

function mergeLegacy(cache) {
    const sources = new Map();
    const records = new Map();
    for (const key of [...groups.map(storageKey), legacy]) {
        const raw = readPreference(key);
        if (!raw) continue;
        let list;
        try { list = JSON.parse(raw); } catch { list = null; }
        if (Array.isArray(list) && list.every(validRow)) sources.set(key, raw);
        else console.warn('旧歌词记录格式异常，已保留原数据:', key);
        if (!Array.isArray(list)) continue;
        for (const row of list.filter(validRow)) {
            const prev = records.get(row.key);
            if (!prev || (row.manual && !prev.manual)) records.set(row.key, row);
        }
    }
    if (!sources.size && !records.size) return;
    return transact(cache, 'readwrite', store => {
        const automatic = [[], []];
        for (const row of records.values()) {
            if (!row.manual) {
                automatic[row.ms ? 0 : 1].push(row);
                continue;
            }
            const key = MANUAL_PREFIX + row.key;
            const get = store.get(key);
            get.onsuccess = () => { if (!get.result) store.put(row, key); };
        }
        AUTO_KEYS.forEach((key, index) => {
            if (!automatic[index].length) return;
            const get = store.get(key);
            get.onsuccess = () => {
                const saved = get.result || [];
                const known = new Set(saved.map(r => r.key));
                store.put(saved.concat(automatic[index].filter(r => !known.has(r.key))).slice(0, 3000), key);
            };
        });
    }).then(() => {
        for (const [key, raw] of sources) {
            if (readPreference(key) === raw) savePreference(key, null);
        }
    });
}

export function migrateSync(cache) {
    if (!migrations.has(cache)) {
        const pending = Promise.resolve().then(() => mergeLegacy(cache)).catch(error => {
            migrations.delete(cache);
            throw error;
        });
        migrations.set(cache, pending);
    }
    return migrations.get(cache);
}

// Manual corrections are individually addressable and never subject to cache eviction.
export async function loadOffset(cache, key, timed) {
    try { await migrateSync(cache); }
    catch (error) {
        // A full disk can prevent migration. Keep using an existing manual offset without rewriting the source.
        const previous = rows(storageKey('manual')).concat(rows(legacy)).find(r => r.key === key && r.manual);
        if (previous) return previous;
        throw error;
    }
    let result;
    await transact(cache, 'readonly', store => {
        const manual = store.get(MANUAL_PREFIX + key);
        manual.onsuccess = () => {
            result = manual.result;
            if (result || !timed) return;
            for (const id of AUTO_KEYS) {
                const get = store.get(id);
                get.onsuccess = () => { result ||= get.result?.find(r => r.key === key); };
            }
        };
    });
    return result;
}

export async function writeOffset(cache, key, row) {
    await migrateSync(cache);
    await transact(cache, 'readwrite', store => {
        const id = MANUAL_PREFIX + key;
        const manual = store.get(id);
        manual.onsuccess = () => {
            if (row?.manual) store.put(row, id);
            else if (!row) store.delete(id);
            else if (manual.result) return;
            for (const group of AUTO_KEYS) {
                const get = store.get(group);
                get.onsuccess = () => {
                    const list = get.result || [];
                    const next = list.filter(r => r.key !== key);
                    if (row && group === 'sync:v1:' + groupOf(row)) next.unshift(row);
                    else if (next.length === list.length) return;
                    store.put(next.slice(0, 3000), group);
                };
            }
        };
    });
}

function rows(key) {
    const raw = readPreference(key);
    if (!raw) return [];
    let list;
    try { list = JSON.parse(raw); } catch { return []; }
    return Array.isArray(list) ? list.filter(validRow) : [];
}

function write(group, list) {
    const keep = group === 'manual' ? list : list.slice(0, 3000);
    return savePreference(storageKey(group), keep.length ? JSON.stringify(keep) : null);
}

// An older open tab can recreate the legacy key. Keep newer entries on retry.
function migrate() {
    const old = rows(legacy);
    if (!old.length) return;
    const lists = Object.fromEntries(groups.map(group => [group, rows(storageKey(group))]));
    const known = new Set(Object.values(lists).flat().map(r => r.key));
    const changed = new Set();
    for (const row of old) {
        if (known.has(row.key)) continue;
        const group = groupOf(row);
        lists[group].push(row);
        changed.add(group);
    }
    const saved = [...changed].every(group => write(group, lists[group])) && savePreference(legacy, null);
    return { lists, saved };
}

export function findSyncRecord(key, detect, auto, version, scope) {
    const migrated = migrate();
    for (const group of groups) {
        if (group !== 'manual' && (!detect || (group === 'corrected' && !auto))) continue;
        const list = migrated?.lists[group] ?? rows(storageKey(group));
        const match = list.find(r => r.key === key);
        if (match && (match.manual || (match.version === version && match.scope === scope))) return match;
    }
}

export function saveSyncRecord(key, record) {
    if (migrate()?.saved === false) return false;
    const target = record && groupOf(record);
    // Another tab may have accepted a suggestion while this analysis was running.
    const automatic = record && !record.manual;
    if (automatic && rows(storageKey('manual')).some(r => r.key === key)) return true;
    if (target) {
        const list = rows(storageKey(target)).filter(r => r.key !== key);
        if (!write(target, [record, ...list])) return false;
    }
    for (const group of groups) {
        if (group === target || (automatic && group === 'manual')) continue;
        const list = rows(storageKey(group));
        const index = list.findIndex(r => r.key === key);
        if (index < 0) continue;
        list.splice(index, 1);
        if (!write(group, list)) return false;
    }
    return true;
}
