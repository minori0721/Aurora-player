// @ts-check
import { readPresets, makePreset, SLOT_COUNT } from './loop-presets.js';
import { HISTORY_LIMIT } from './listening.js';
import { getPersistedLocalTrackIdentity, storedDuration } from './playlist-schema.js';
import { normalizeImportPath } from '../playlist/paths.js';
import { validOffset } from '../lyrics/sync-records.js';

export const MAX_BACKUP_BYTES = 32 * 1024 * 1024;
export const choices = {
    lyric_mode: ['original', 'both', 'roma'],
    aurora_playback_mode: ['stream', 'complete'],
    netease_quality: ['exhigh', 'higher', 'standard', 'lossless', 'hires'],
    aurora_record_history: [null, 'off']
};

function check(ok) {
    if (!ok) throw new Error('备份格式或数据不正确');
}

/** @returns {string} */
function text(value) {
    check(typeof value === 'string' && value.length <= 8192);
    return value;
}

/** @returns {number} */
function integer(n) {
    check(Number.isSafeInteger(n) && n >= 0);
    return n;
}

/** @returns {number} */
function identifier(id) {
    check(integer(id) > 0);
    return id;
}

// Only shorten presentation fields on export. Paths, identifiers and loop keys are never truncated.
function label(value, report) {
    if (report && typeof value === 'string' && value.length > 8192) {
        report.shortened++;
        return value.slice(0, 8192).replace(/[\uD800-\uDBFF]$/, '');
    }
    return text(value);
}

function details(song, report) {
    const artists = song.artists.map(a => ({ name: label(a.name, report), id: integer(a.id) }));
    const { name, id, picUrl } = song.album;
    // Never restore arbitrary request URLs, query strings or temporary access signatures.
    const url = report && picUrl?.length > 8192 ? '' : text(picUrl);
    const cover = /^https?:\/\/[\w.-]+\.music\.126\.net\/[\w./=-]+/i.exec(url)?.[0] || '';
    return { id: identifier(song.id), artists, album: { name: label(name, report), id: integer(id), picUrl: cover } };
}

/** @returns {import('./playlist-schema.js').StoredTrack} */
function track(item, report) {
    if (item.type === 'local') {
        if (report && !normalizeImportPath(item.relativePath)) {
            item = { ...item, relativePath: normalizeImportPath(item.name) };
        }
        check(getPersistedLocalTrackIdentity(item));
        return { type: 'local', name: label(item.name, report), relativePath: text(item.relativePath),
            size: integer(item.size), lastModified: integer(item.lastModified) };
    }
    check(item.type === 'netease');
    const durationMs = report ? storedDuration(item.durationMs) : item.durationMs;
    return { type: 'netease', ...details(item, report), title: label(item.title, report), displayName: label(item.displayName, report),
        ...(item.detailPending === true ? { detailPending: true } : {}),
        ...(item.detailCheckedAt ? { detailCheckedAt: Math.min(Date.now(), integer(item.detailCheckedAt)) } : {}),
        ...(durationMs ? { durationMs: integer(durationMs) } : {}) };
}

function projectRow(row, project, report) {
    if (!report) return project(row);
    try { return project(row, report); }
    catch {
        report.skipped++;
        return null;
    }
}

function queue(data, report) {
    if (data === null) return null;
    let selectedIndex = integer(data.selectedIndex);
    check(selectedIndex < Math.max(1, data.tracks.length));
    /** @type {import('./playlist-schema.js').StoredTrack[]} */
    const tracks = [];
    for (const [index, item] of data.tracks.entries()) {
        if (index === data.selectedIndex) selectedIndex = tracks.length;
        const row = projectRow(item, track, report);
        if (row) tracks.push(row);
    }
    selectedIndex = Math.max(0, Math.min(selectedIndex, tracks.length - 1));
    const manual = data.manual ? { current: data.manual.current ? projectRow(data.manual.current, track, report) : null,
        pending: data.manual.pending.map(item => projectRow(item, track, report)).filter(Boolean) } : null;
    if (manual) check([manual.current, ...manual.pending].every(item => !item || item.type === 'netease'));
    const s = data.source;
    let source = null;
    if (s) {
        check(s.type === 'netease-playlist' && tracks.every(item => item.type === 'netease'));
        source = { type: 'netease-playlist', id: String(identifier(Number(s.id))),
            loadedCount: integer(s.loadedCount), totalCount: integer(s.totalCount), loading: false,
            readAs: s.readAs === 'guest' ? 'guest' : null, privacy: [0, 10].includes(s.privacy) ? s.privacy : null };
    }
    if (!tracks.length && !manual?.current && !manual?.pending.length && !source) {
        check(report);
        return null;
    }
    return { tracks, selectedIndex, manual, source };
}

function fileKey(value) {
    const [path, size, lastModified] = JSON.parse(value);
    const identity = getPersistedLocalTrackIdentity({ type: 'local', relativePath: text(path), size, lastModified });
    check(identity === value);
}

function listening(row, report) {
    const item = { key: text(row.key), at: integer(row.at), name: label(row.name, report) };
    if (item.key.startsWith('file:')) {
        fileKey(item.key.slice(5));
        return { ...item, fileName: text(row.fileName), relativePath: text(row.relativePath) };
    }
    check(item.key === 'song:' + row.id);
    return { ...item, ...details(row, report), duration: report ? storedDuration(row.duration) : integer(row.duration) };
}

function loop({ key, slots, recent, selected }, report) {
    if (text(key).startsWith('loops:v1:local:')) fileKey(key.slice('loops:v1:local:'.length));
    else check(/^loops:v1:netease:[1-9]\d*$/.test(key));
    check(Array.isArray(slots) && slots.length === SLOT_COUNT);
    const valid = readPresets({ slots, recent, selected });
    check(selected === valid.selected && (!recent || valid.recent));
    const point = p => makePreset(p, p.rate, p.duration, text(p.recording ?? ''));
    return { key, selected, recent: recent ? point(recent) : null, slots: slots.map((p, i) => {
        if (p === null) return null;
        check(valid.slots[i]);
        return { ...point(p), name: label(p.name, report) };
    }) };
}

// The same allowlist is applied in both directions, including nested objects.
/** @typedef {Record<string, string | null | {detect: boolean, auto: boolean}>} BackupSettings */

/** @returns {{format: 'aurora-player', version: 1, createdAt: number, playlist: ReturnType<typeof queue>,
 * settings: BackupSettings, history: ReturnType<typeof listening>[],
 * loops: ReturnType<typeof loop>[], offsets: {key: string, ms: number, manual: true}[]}} */
function projectBackup(data, report) {
    check(data.format === 'aurora-player' && data.version === 1);
    /** @type {BackupSettings} */
    const settings = {};
    for (const [key, allowed] of Object.entries(choices)) {
        check(allowed.includes(data.settings[key]));
        settings[key] = data.settings[key];
    }
    const { detect, auto } = data.settings['aurora.lyricSync'];
    check(typeof detect === 'boolean' && typeof auto === 'boolean' && (!auto || detect));
    settings['aurora.lyricSync'] = { detect, auto };
    const list = (rows, project) => {
        const seen = new Set();
        return rows.map(row => projectRow(row, project, report)).filter(item => {
            if (!item) return false;
            if (seen.has(item.key)) {
                check(report);
                report.skipped++;
                return false;
            }
            seen.add(item.key);
            return true;
        });
    };
    const history = list(data.history, listening);
    check(history.length <= HISTORY_LIMIT);
    const loops = list(data.loops, loop);
    const offsets = list(data.offsets, r => {
        check(text(r.key) && validOffset(r.ms) && r.manual === true);
        return { key: r.key, ms: r.ms, manual: true };
    });
    return { format: 'aurora-player', version: 1, createdAt: integer(data.createdAt),
        playlist: queue(data.playlist, report), settings, history, loops, offsets };
}

export function backupData(data) {
    return projectBackup(data, null);
}

/** @param {{skipped?: number, shortened?: number}} report */
export function projectExport(data, report = {}) {
    report.skipped = report.shortened = 0;
    return projectBackup(data, report);
}
