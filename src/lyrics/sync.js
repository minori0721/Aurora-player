import { lyricSyncKey, readLyricSettings, savePreference } from '../storage/preferences.js';
import { analyzeLyrics } from './sync-audio.js';
import { bindSyncInfo, bindSyncNotice } from './sync-notice.js';
import { findSyncRecord, saveSyncRecord, loadOffset, writeOffset, validOffset as valid } from './sync-records.js';
import { isCredit } from './timeline.js';

const algorithm = 2;
const direction = ms => ms < 0 ? '提前' : '延后';
const amount = ms => (Math.abs(ms) / 1000).toFixed(2) + ' 秒';

function fingerprint(value) {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    return (hash >>> 0).toString(36);
}

export function createLyricSync(playback, source, refresh, cache) {
    let loading = false, stored, lastWrite;
    let database;
    let { detect, auto } = readLyricSettings();
    let notice, proposal = null, undoable = false;
    let sampled, scope, key, cues, record, job, message = '', finished = false;
    let draw = () => {}, writeTimer, holdTimer, generation = 0;
    function cachedRecord() {
        if (!database) return findSyncRecord(key, detect && cues, auto, algorithm, scope);
        if (stored?.manual || (detect && cues && stored?.version === algorithm && stored.scope === scope
            && (!stored.ms || auto))) return stored;
    }
    function store() {
        clearTimeout(writeTimer);
        writeTimer = null;
        if (!key) return;
        const entry = record && !record.manual ? { ...record, scope } : record;
        stored = entry;
        const id = key;
        const failed = () => {
            if (key === id && stored === entry) {
                message = '本次调整未能保存';
                draw();
            }
            return false;
        };
        if (!database) return saveSyncRecord(id, entry) || failed();
        lastWrite = database.then(db => db ? writeOffset(db, id, entry).then(() => true) :
            saveSyncRecord(id, entry) || failed()).catch(failed);
    }
    function stop() {
        job?.stop();
        job = null;
    }
    function clearAction() {
        notice?.hide();
        proposal = null;
        undoable = false;
    }
    function suggest(ms) {
        proposal = ms;
        message = '建议逐字歌词' + direction(ms) + ' ' + amount(ms);
        notice?.show('逐字歌词可能' + (ms < 0 ? '慢了 ' : '快了 ') + amount(ms), direction(ms), 10000);
    }
    function applied(ms) {
        undoable = true;
        message = '逐字歌词已' + direction(ms) + ' ' + amount(ms);
        notice?.show(message, '撤销', 8000);
    }
    function act() {
        if (proposal !== null) set(proposal, { notify: true });
        else if (undoable) {
            set(0);
            message = '已撤销，保留原始时间轴';
            draw();
        }
    }
    function set(ms, { manual = true, dragging = false, notify = false } = {}) {
        stop();
        clearAction();
        finished = true;
        record = { key, ms, manual, version: algorithm };
        message = manual ? '手动设置' : '已自动校准';
        if (notify) applied(ms);
        if (dragging) {
            clearTimeout(writeTimer);
            writeTimer = setTimeout(store, 200);
        } else store();
        draw();
        refresh();
    }
    function update(restart = false) {
        if (loading || !detect || !cues || finished) return;
        if (document.hidden || !playback.playbackState.isPlaying || playback.audioContextRunning === false) {
            stop();
            message = '等待前台播放';
            draw();
            return;
        }
        const input = playback.audioBuffer || playback.streamSource;
        if (!input || (restart !== true && job?.input === input)) return;
        stop();
        message = '正在检测逐字歌词偏移…';
        draw();
        const tryRange = !sampled && !playback.audioBuffer && playback.lyricSampleSource;
        job = analyzeLyrics(playback, source, cues, result => {
            stop();
            finished = true;
            if (result.normal) {
                record = { key, ms: 0, manual: false, version: algorithm };
                message = '已确认原始时间轴';
                store();
            } else if (result.ms) {
                if (!auto || result.suggestion) suggest(result.ms);
                else {
                    if (canApply(result.ms)) return set(result.ms, { manual: false, notify: true });
                    record = { key, ms: result.ms, manual: false, version: algorithm, pending: true };
                    message = '等待间奏' + direction(result.ms) + ' ' + amount(result.ms);
                    store();
                }
            } else message = result.error || '保留原始时间轴';
            draw();
        }, tryRange && (signal => {
            sampled = true;
            return tryRange(signal);
        }));
    }
    function canApply(ms, position = playback.getCurrentTime()) {
        const at = position * 1000;
        const lo = Math.min(at, at - ms), hi = Math.max(at, at - ms);
        if (hi + 180 < cues.lines[0][0]) return true;
        let lastEnd = 0;
        for (const [start,end] of cues.lines) {
            if (start > hi + 180) return lastEnd + 180 < lo;
            lastEnd = Math.max(lastEnd,end);
        }
        return false;
    }
    function load(rows, identity, matchSource) {
        generation++;
        clearTimeout(holdTimer);
        if (writeTimer) store();
        loading = false;
        stored = undefined;
        stop();
        clearAction();
        scope = matchSource || '';
        key = null;
        record = cues = null;
        finished = sampled = false;
        message = '当前没有同步歌词';
        if (rows?.length) {
            if (cache?.openIdb) database ||= cache.openIdb().then(() => cache, () => null);
            const timed = rows.filter(r => r.words?.length && !isCredit(r.txt));
            const words = timed.flatMap(row => row.words);
            key = fingerprint(JSON.stringify([identity, rows.map(r => [r.t,r.txt]), words.map(w => [w.start,w.dur])]));
            const starts = [...new Set(words.filter(w => w.dur >= 40 && w.dur < 2500).map(w => Math.floor(w.start / 10)))].sort((a,b) => a-b);
            const lines = timed.map(r => [Math.round(r.t * 1000),
                Math.max(...r.words.map(w => w.start + w.dur))]);
            if (starts.length >= 40 && lines.length >= 3) cues = { starts, lines };
            message = cues ? '' : timed.length ? '逐字时间不足，仅支持手动调整' : '逐行歌词，仅支持手动调整';
            if (database) {
                loading = true;
                const turn = generation, id = key, timedCues = !!cues;
                database.then(db => db ? loadOffset(db, id, timedCues) :
                    findSyncRecord(id, timedCues, true, algorithm, scope)).then(value => {
                    if (turn !== generation || finished) return;
                    stored = value;
                    restore();
                    if (record?.ms) refresh();
                }).catch(() => {
                    if (turn === generation && !finished) message = '无法读取歌词调整记录';
                }).finally(() => {
                    if (turn !== generation) return;
                    loading = false;
                    draw();
                    update();
                });
            } else restore();
        }
        draw();
        update();
    }
    function restore() {
        const cached = cachedRecord();
        if (!cached) return;
        record = { ...cached, pending: false };
        undoable = !record.manual && !!record.ms;
        finished = true;
        message = record.manual ? '手动设置' : '已使用逐字歌词校准记录';
    }
    function bind() {
        const el = id => document.getElementById('sync-' + id);
        if (!el('track')) return;
        notice = bindSyncNotice(el, act);
        bindSyncInfo(el);
        el('action').onclick = act;
        draw = () => {
            const ms = record && !record.pending ? record.ms : 0;
            el('track').disabled = !key;
            el('range').value = ms;
            el('offset').value = (ms / 1000).toFixed(2);
            el('message').textContent = message;
            el('action').hidden = proposal === null && !undoable;
            el('action').textContent = undoable ? '撤销' : '应用';
            el('detect').checked = detect;
            el('auto').checked = auto;
            el('auto').disabled = !detect;
        };
        message = '当前没有同步歌词';
        function preferences() {
            if (!detect) stop();
            const cached = detect && cues && !record?.manual && cachedRecord();
            if (cues && !record?.manual && (!detect || cached || record || !finished)) {
                const previous = record;
                clearAction();
                record = cached ? { ...cached, pending: !!cached.ms && !canApply(cached.ms) } : null;
                finished = !!record;
                undoable = !!record?.ms && !record.pending;
                message = record ? record.pending ? '等待间奏应用' : '已使用逐字歌词校准记录' : '';
                if (record) stop();
                if (detect && previous?.ms && !auto) {
                    finished = true;
                    suggest(previous.ms);
                }
                update();
            }
            if (!savePreference(lyricSyncKey, JSON.stringify({detect, auto}))) message = '设置仅本次有效';
            draw();
            refresh();
        }
        el('detect').onchange = e => {
            detect = e.target.checked;
            if (!detect) auto = false;
            preferences();
        };
        el('auto').onchange = e => {
            auto = e.target.checked;
            if (auto) detect = true;
            preferences();
        };
        const seconds = input => Math.round(input.valueAsNumber * 100) * 10;
        el('offset').onchange = e => valid(seconds(e.target)) ? set(seconds(e.target)) : draw();
        el('range').oninput = e => set(Number(e.target.value), { dragging: true });
        for (const [id, delta] of [['earlier',-50],['later',50]]) {
            const button = el(id);
            let held, pressed;
            function step(repeating = false) {
                const ms = Math.round(Number(el('offset').value) * 1000) + delta;
                if (valid(ms)) set(ms, { dragging: repeating });
            }
            button.onpointerdown = e => {
                if (e.button || !e.isPrimary) return;
                button.setPointerCapture(e.pointerId);
                pressed = generation;
                held = false;
                clearTimeout(holdTimer);
                holdTimer = setTimeout(function repeat() {
                    held = true;
                    step(true);
                    holdTimer = setTimeout(repeat, 95);
                }, 420);
            };
            button.onlostpointercapture = () => clearTimeout(holdTimer);
            button.onclick = e => { if (!e.detail || (!held && pressed === generation)) step(); };
        }
        el('reset').onclick = () => {
            stop();
            clearAction();
            finished = true;
            record = null;
            message = '已恢复原始时间轴';
            store();
            draw();
            refresh();
        };
        document.addEventListener('visibilitychange', () => {
            clearTimeout(holdTimer);
            if (document.hidden) notice.hide();
            update();
        });
        window.addEventListener('pagehide', () => { stop(); notice.hide(); if (writeTimer) store(); });
        window.addEventListener('pageshow', update);
        draw();
    }
    return {
        bind, load, update,
        flush() {
            if (writeTimer) store();
            return lastWrite;
        },
        get offset() { return record && !record.pending ? record.ms / 1000 : 0; },
        checkGap(position) {
            if (record?.pending && !document.hidden && canApply(record.ms, position)) {
                record.pending = false;
                applied(record.ms);
                store();
                draw();
                return true;
            }
            return false;
        }
    };
}
