import { readPreference, savePreference } from '../storage/preferences.js';

const legacy = 'aurora.lyricSync.records';
const groups = ['manual', 'corrected', 'normal'];
const storageKey = group => legacy + '.' + group;
const groupOf = row => row.manual ? 'manual' : row.ms === 0 ? 'normal' : 'corrected';
export const validOffset = ms => Number.isInteger(ms) && Math.abs(ms) <= 30000;

function rows(key) {
    const raw = readPreference(key);
    if (!raw) return [];
    let list;
    try { list = JSON.parse(raw); } catch { return []; }
    return Array.isArray(list) ? list.filter(r => r && validOffset(r.ms) && typeof r.key === 'string') : [];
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
