import { canSample, isMeasured } from './update-match-sources.mjs';

// Only the named probes needed to establish the playing format matter here.
// An unmeasured earlier choice makes the outcome unknown, not a failed lookup.
function playback(rows, order, preferFlac) {
    let first;
    for (const [index, source] of order.entries()) {
        if (!source) break;
        const row = rows.get(source);
        if (!row || !isMeasured(row)) return undefined;
        if (row.ok && (row.format === 'flac' || !preferFlac)) return row;
        if (row.ok && !first) first = row;
        if (first && index >= 1) break;
    }
    return first || null;
}

// Mirrors lyricSampleSource and the metadata gates in openSample. The workflow
// cannot prove that two recordings match from their headers.
function resolve({ rows, playing }, order) {
    const direct = playing.format === 'mp3';
    const source = direct ? playing.source : order.find(name => name && name !== playing.source);
    if (!source) return { state: 'passive' };
    const row = rows.get(source);
    const path = { source, direct };
    if (!row || !isMeasured(row)) return { ...path, state: 'unknown' };
    if (!row.ok || row.format !== 'mp3' || row.mode === 'VBR' || row.rangeOk === false
        || row.bitrateKbps > 320 || row.timingOk === false) return { ...path, state: 'passive' };
    const duration = direct ? row.frameSeconds : playing.durationSeconds;
    if (!canSample(row) || !row.timingOk || !duration) {
        return { ...path, state: 'unknown', partial: canSample(row) };
    }
    if (Math.abs(row.frameSeconds - duration) >= .5 || Math.abs(row.payloadSeconds - duration) >= .5) {
        return { ...path, state: 'passive' };
    }
    return { ...path, state: 'candidate', kbps: row.bitrateKbps };
}

function totals() {
    return { direct: 0, lookups: 0, candidate: 0, passive: 0, unknown: 0, partial: 0, kbps: 0 };
}

function count(stats, result) {
    if (result.direct) stats.direct++;
    else if (result.source) stats.lookups++;
    stats[result.state]++;
    if (result.partial) stats.partial++;
    if (result.kbps) stats.kbps += result.kbps;
}

function compare(cases, before, after) {
    const current = totals(), proposed = totals();
    const days = new Set(), songs = new Set(), gainDays = new Set(), gainSongs = new Set();
    let changed = 0, paired = 0, gains = 0, losses = 0, oldRate = 0, newRate = 0, uncertain = 0, addedLookups = 0;
    for (const sample of cases) {
        const a = resolve(sample, before), b = resolve(sample, after);
        count(current, a);
        count(proposed, b);
        if (a.source === b.source) continue;
        changed++;
        if (!a.source && b.source) addedLookups++;
        if (a.state === 'unknown' || b.state === 'unknown') {
            if (a.state === 'candidate') uncertain++;
            continue;
        }
        paired++;
        days.add(sample.day);
        songs.add(sample.playing.id);
        if (a.kbps && b.kbps) {
            oldRate += a.kbps;
            newRate += b.kbps;
        } else if (b.kbps) {
            gains++;
            gainDays.add(sample.day);
            gainSongs.add(sample.playing.id);
        } else if (a.kbps) losses++;
    }
    return { current, proposed, changed, paired, gains, losses, uncertain, addedLookups,
        days: days.size, songs: songs.size, gainDays: gainDays.size, gainSongs: gainSongs.size,
        saving: oldRate ? 1 - newRate / oldRate : 0 };
}

function recommend(cases, previous, accepted, frozen) {
    if (frozen) return { order: previous, reason: '目录降级，保留原配置' };
    // Retirement is decided separately by the existing seven-day rule.
    let names = previous.filter(name => accepted.some(item => item.source === name));
    const candidates = accepted.filter(item => !item.recentOutage && item.timedDays >= 3
        && item.timedSongs >= 6 && item.attempts >= 18);
    const reasons = [], manual = [];
    if (names.length !== previous.length - 1) reasons.push('移除已达到退役条件的来源');
    // Re-evaluate the conflict slot after choosing the primary. Only one source
    // can be excluded at runtime, so a third name cannot change any decision.
    for (const slot of [0, 1]) {
        if (slot === 1 && !names.length) break;
        const options = [];
        for (const { source } of candidates) {
            if (source === names[slot] || (slot && source === names[0])) continue;
            const order = slot ? [names[0], source] : [source, ...names.slice(1).filter(n => n !== source)];
            const diff = compare(cases, names, order);
            if (!diff.paired || diff.uncertain) continue;
            const net = diff.gains - diff.losses;
            if (slot) {
                if (diff.gainDays < 2 || diff.gainSongs < 2 || diff.losses) continue;
            } else {
                if (diff.days < 3 || diff.songs < 6 || diff.paired < 18) continue;
                if (net / diff.paired < .10 && !(net >= 0 && diff.saving >= .20 - 1e-9)) continue;
            }
            // Never offset extra calls on one track with fewer calls on another.
            if (diff.addedLookups) {
                manual.push({ source, role: slot ? '冲突替代' : '首选', net, addedLookups: diff.addedLookups });
            } else options.push({ order, net, diff });
        }
        options.sort((a, b) => b.net - a.net || b.diff.saving - a.diff.saving);
        if (!options.length) continue;
        const { order, net, diff } = options[0];
        names = order;
        reasons.push((slot ? '冲突替代源' : '首选参考源') + '改为 ' + names[slot]
            + '：' + diff.paired + ' 例配对，净增 ' + net + ' 个候选'
            + (diff.saving > 0 ? '，共同命中预计节流 ' + (diff.saving * 100).toFixed(1) + '%' : ''));
    }
    return { order: names.concat(null), manual, reason: reasons.join('；') || '未达到自动变更条件，保留原配置' };
}

export function planAlignment(valid, previous, profiles, accepted) {
    const samples = valid.flatMap(day => day.samples.map(({ id }) => ({
        day: day.day, rows: new Map(day.rows.filter(row => row.id === id).map(row => [row.source, row]))
    })));
    const scenarios = {}, references = new Map();
    for (const [profile, order] of Object.entries(profiles)) {
        const cases = [];
        let unknown = 0;
        for (const sample of samples) {
            const playing = playback(sample.rows, order, profile !== 'balanced');
            if (playing === undefined) unknown++;
            if (!playing) continue;
            const entry = { ...sample, playing };
            cases.push(entry);
            if (playing.format === 'flac') {
                references.set([sample.day, playing.id, playing.source].join(':'), entry);
            }
        }
        scenarios[profile] = { cases, unknown };
    }
    const distinct = [...references.values()];
    const decision = recommend(distinct, previous, accepted, valid[0].directory.fallback);
    const replay = {};
    for (const [profile, { cases, unknown }] of Object.entries(scenarios)) {
        replay[profile] = { plays: cases.length, missingPlayback: unknown, ...compare(cases, previous, decision.order) };
    }
    return { ...decision, replay, references: distinct.length,
        conflicts: distinct.filter(entry => entry.playing.source === previous[0]).length };
}
