import { MATCH_SOURCE_ORDERS, MATCH_SOURCE_UPSTREAM } from '../src/netease/match-sources.js';
import { directoryDiagnostics } from './check-match-sources.mjs';
import { SOURCE_AUDIT_VERSION, sourceDay, highPrecision, summarizeSources, canSample, failureReason, isMeasured } from './update-match-sources.mjs';
export { formatWeeklySourceReport, weeklyTitle } from './source-report.mjs';

const DAY = 86400000;
const PROFILES = ['balanced', 'lossless', 'hires'];
const sourceName = name => typeof name === 'string' && /^[a-z0-9_-]+$/.test(name);
const safeId = id => Number.isSafeInteger(id) && id > 0;

// Whitelist fields before historical reports enter aggregation or Markdown.
export function validateSourceSnapshot(raw) {
    if (raw?.schemaVersion !== SOURCE_AUDIT_VERSION
        || ![MATCH_SOURCE_UPSTREAM, 'NeteaseCloudMusicApiEnhanced/UnblockNeteaseMusic-utils'].includes(raw.upstream)
        || !['ready', 'inconclusive'].includes(raw.status) || typeof raw.recordedAt !== 'string'
        || !Number.isFinite(Date.parse(raw.recordedAt)) || new Date(raw.recordedAt).toISOString() !== raw.recordedAt
        || raw.day !== sourceDay(raw.recordedAt) || typeof raw.apiHost !== 'string'
        || !/^[a-z0-9.-]+$/i.test(raw.apiHost) || typeof raw.origin !== 'string') return null;
    try { if (new URL(raw.origin).origin !== raw.origin) return null; } catch { return null; }
    const envelope = { schemaVersion: SOURCE_AUDIT_VERSION, upstream: MATCH_SOURCE_UPSTREAM, recordedAt: raw.recordedAt,
        day: raw.day, apiHost: raw.apiHost, origin: raw.origin };
    const checks = { fallback: raw.directory?.fallback === true,
        communityUnavailable: raw.directory?.communityUnavailable === true,
        diagnostics: directoryDiagnostics(raw.directory?.diagnostics) };
    if (raw.status === 'inconclusive') return { ...envelope, status: 'inconclusive',
        directory: { available: [], ...checks }, samples: [], rows: [] };
    const available = raw.directory?.available;
    const tested = raw.directory?.tested ?? available;
    if (!Array.isArray(tested) || tested.length > 12 || !tested.every(sourceName) || new Set(tested).size !== tested.length) return null;
    if (!Array.isArray(available) || available.length < 1 || available.length > 12
        || !available.every(name => tested.includes(name)) || new Set(available).size !== available.length
        || !Array.isArray(raw.samples) || raw.samples.length < 2 || raw.samples.length > 6
        || !raw.samples.every(sample => sample && safeId(sample.id))
        || new Set(raw.samples.map(sample => sample.id)).size !== raw.samples.length
        || !Array.isArray(raw.rows) || raw.rows.length > 72) return null;
    const ids = new Set(raw.samples.map(sample => sample.id)), seen = new Set();
    const rows = [];
    for (const row of raw.rows) {
        if (!row) return null;
        const key = `${row.source}:${row.id}`;
        if (!tested.includes(row.source) || !ids.has(row.id) || seen.has(key)
            || typeof row.ok !== 'boolean' || !Number.isFinite(row.elapsedMs) || row.elapsedMs < 0) return null;
        seen.add(key);
        if (row.ok && (!['mp3', 'flac'].includes(row.format) || !Number.isFinite(row.sampleRate)
            || row.sampleRate < 8000 || row.sampleRate > 768000
            || (row.format === 'flac' && (!Number.isInteger(row.bits) || row.bits < 1 || row.bits > 64)))) return null;
        const audio = {};
        if (row.ok && row.format === 'mp3') {
            if (['CBR', 'VBR'].includes(row.mode)) audio.mode = row.mode;
            if (Number.isInteger(row.bitrateKbps) && row.bitrateKbps > 0 && row.bitrateKbps <= 640) audio.bitrateKbps = row.bitrateKbps;
            if (typeof row.rangeOk === 'boolean') audio.rangeOk = row.rangeOk;
            if (Number.isInteger(row.rangeMs) && row.rangeMs >= 0 && row.rangeMs < 60000) audio.rangeMs = row.rangeMs;
        }
        rows.push({ ...audio, source: row.source, id: row.id, ok: row.ok, elapsedMs: row.elapsedMs,
            ...(row.ok ? { format: row.format, sampleRate: row.sampleRate, bits: row.bits } :
                { reason: failureReason(row.reason) }) });
    }
    const complete = rows.length === tested.length * ids.size;
    const rateLimited = rows.some(row => row.reason === 'API_RATE_LIMITED');
    const usable = raw.status === 'ready' && complete && !rateLimited && rows.some(row => row.ok);
    return { ...envelope, status: usable ? 'ready' : 'inconclusive',
        directory: { available: [...available], tested: [...tested], ...checks,
            communityOnly: Array.isArray(raw.directory.communityOnly)
                ? raw.directory.communityOnly.filter(sourceName).slice(0, 24) : [] },
        samples: raw.samples.map(sample => ({ id: sample.id })), rows };
}

export function selectSourceHistory(records, { now = new Date(), apiHost, origin, windowDays = 7 } = {}) {
    const today = Date.parse(sourceDay(now));
    const days = new Map();
    for (const raw of records) {
        const record = validateSourceSnapshot(raw);
        if (!record || (apiHost && record.apiHost !== apiHost) || (origin && record.origin !== origin)
            || Date.parse(record.recordedAt) > new Date(now).getTime() + 300000) continue;
        const age = (today - Date.parse(record.day)) / DAY;
        if (age < 0 || age >= windowDays) continue;
        const previous = days.get(record.day);
        if (!previous || Date.parse(record.recordedAt) > Date.parse(previous.recordedAt)
            || (record.recordedAt === previous.recordedAt && record.status === 'inconclusive')) days.set(record.day, record);
    }
    // A later failed rerun supersedes an earlier success on the same local day.
    return [...days.values()].sort((a, b) => b.day.localeCompare(a.day));
}

// Replay the named sources on the same song/day. Probe time includes header checks, not just URL lookup.
function replay(order, observations, preferFlac) {
    const sources = order.filter(Boolean);
    const contributions = new Map(sources.map(source => [source, { source, opportunities: 0, rescued: 0, upgrades: 0 }]));
    let elapsed = 0, hits = 0, flac = 0, probes = 0;
    for (const rows of observations) {
        let mp3 = false;
        for (const [index, source] of sources.entries()) {
            const row = rows.get(source), stats = contributions.get(source);
            elapsed += row.elapsedMs;
            probes++;
            if (index && !mp3) stats.opportunities++;
            if (!row.ok) {
                if (mp3) break;
                continue;
            }
            if (!mp3) {
                hits++;
                if (index) stats.rescued++;
            }
            if (row.format === 'flac') {
                flac++;
                if (mp3) stats.upgrades++;
                break;
            }
            if (!preferFlac || index !== 0) break;
            mp3 = true;
        }
    }
    return { hits, flac, probes, meanMs: observations.length ? Math.round(elapsed / observations.length) : null,
        contributions: [...contributions.values()] };
}

function compareOrders(previous, next, observations) {
    return Object.fromEntries(PROFILES.map(profile => {
        const names = [...previous[profile], ...next[profile]].filter(Boolean);
        const paired = observations.filter(rows => names.every(name => rows.has(name) && isMeasured(rows.get(name))));
        return [profile, { count: paired.length,
            current: replay(previous[profile], paired, profile !== 'balanced'),
            proposed: replay(next[profile], paired, profile !== 'balanced') }];
    }));
}

export function planWeeklySourceUpdate(records, { now = new Date(), orders = MATCH_SOURCE_ORDERS,
    apiHost, origin } = {}) {
    const extended = selectSourceHistory(records, { now, apiHost, origin, windowDays: 30 });
    const history = extended.filter(day => Date.parse(sourceDay(now)) - Date.parse(day.day) < 7 * DAY);
    const latest = history[0];
    const valid = history.filter(day => day.status === 'ready');
    const observations = valid.flatMap(day => day.samples.map(({ id }) =>
        new Map(day.rows.filter(row => row.id === id).map(row => [row.source, row]))));
    const base = { status: 'inconclusive', changed: false, currentOrders: orders, orders, metrics: [], history,
        through: sourceDay(now), days: valid.length, songCount: new Set(valid.flatMap(day => day.samples.map(s => s.id))).size };
    if (!latest || latest.day !== sourceDay(now) || latest.status !== 'ready') return { ...base, reason: 'LATEST_SAMPLE_UNAVAILABLE' };
    if (valid.length < 3) return { ...base, reason: 'INSUFFICIENT_DAYS' };
    const configured = new Set(Object.values(orders).flat().filter(Boolean));
    const sources = [...new Set([...latest.directory.tested, ...configured])];
    const metrics = summarizeSources(sources, valid.flatMap(day => day.rows)).map(summary => {
        const { source } = summary;
        let failedDays = 0;
        for (const day of extended) {
            if (day.status !== 'ready' || !day.directory.tested.includes(source)) continue;
            if (day.rows.some(row => row.source === source && row.ok)) break;
            if (day.rows.some(row => row.source === source && !isMeasured(row))) continue;
            failedDays++;
        }
        const missing = !latest.directory.available.includes(source);
        const retire = !latest.directory.fallback && missing && latest.directory.tested.includes(source) && failedDays >= 7;
        const daily = valid.flatMap(day => {
            const attempts = day.rows.filter(row => row.source === source && isMeasured(row));
            if (!attempts.length) return [];
            const weight = 2 ** (-(new Date(now).getTime() - Date.parse(day.recordedAt)) / DAY / 2);
            const successful = attempts.filter(row => row.ok);
            return [{ day: day.day, weight, attempts, successful }];
        });
        const totalWeight = daily.reduce((sum, day) => sum + day.weight, 0);
        const rate = predicate => daily.reduce((sum, day) => sum
            + day.weight * day.attempts.filter(predicate).length / day.attempts.length, 0) / (totalWeight || 1);
        const successful = daily.flatMap(day => day.successful);
        const recent = latest.rows.filter(row => row.source === source);
        return { ...summary, days: daily.length, missing, retire, failedDays,
            exclusiveHits: observations.filter(rows => rows.size > 1 && rows.get(source)?.ok
                && [...rows.values()].every(row => isMeasured(row) && (row.source === source || !row.ok))).length,
            trend: daily.map(day => ({ day: day.day, successes: day.successful.length, attempts: day.attempts.length })),
            distinctSongs: new Set(successful.map(row => row.id)).size,
            stableDays: daily.filter(day => day.successful.length >= 2).length,
            sampleDays: daily.filter(day => day.successful.some(canSample)).length,
            sampleSongs: new Set(successful.filter(canSample).map(row => row.id)).size,
            sampleRate: rate(canSample),
            compactRate: rate(row => canSample(row) && row.bitrateKbps <= 128),
            mediumRate: rate(row => canSample(row) && row.bitrateKbps <= 192),
            availableRate: rate(row => row.ok), mp3Rate: rate(row => row.ok && row.format === 'mp3'),
            flacRate: rate(row => row.ok && row.format === 'flac'),
            hiresRate: rate(row => row.ok && highPrecision(row)),
            active: recent.some(row => row.ok),
            recentOutage: recent.length >= 3 && recent.every(row => isMeasured(row) && !row.ok) };
    });
    const accepted = metrics.filter(item => !item.retire && (configured.has(item.source)
        || (!latest.directory.fallback && !item.missing && item.stableDays >= 3 && item.distinctSongs >= 3)));
    if (accepted.filter(item => item.active).length < 2) return { ...base, metrics, reason: 'INSUFFICIENT_SOURCES' };
    const next = {}, promotions = [];
    for (const profile of PROFILES) {
        const previous = orders[profile].filter(source => accepted.some(item => item.source === source));
        const stable = latest.directory.fallback ? previous
            : [...previous, ...accepted.map(item => item.source).filter(source => !previous.includes(source)).sort()];
        const criteria = profile === 'hires' ? ['hiresRate', 'flacRate', 'availableRate']
            : profile === 'lossless' ? ['flacRate', 'availableRate'] : ['availableRate', 'mp3Rate'];
        const advantage = (a, b) => {
            if (a.recentOutage !== b.recentOutage) return !a.recentOutage && 'recentOutage';
            if (a.days < 3 || b.days < 3) return false;
            for (const key of criteria) if (Math.abs(a[key] - b[key]) >= 0.1 - 1e-9) return a[key] > b[key] && key;
            return a.medianMs !== null && a.medianMs < 5000 && b.medianMs >= 5000 && 'medianMs';
        };
        // Stable insertion gives small differences a deterministic previous-order tie break.
        const ranked = [];
        for (const source of stable) {
            const item = accepted.find(candidate => candidate.source === source);
            const index = ranked.findIndex(other => advantage(item, other));
            if (index >= 0 && previous.includes(source)) {
                const other = ranked[index];
                promotions.push({ profile, source, aheadOf: other.source, reason: advantage(item, other) });
            }
            ranked.splice(index < 0 ? ranked.length : index, 0, item);
        }
        next[profile] = ranked.map(item => item.source).concat(null);
    }
    if (orders.alignment && latest.directory.fallback) {
        next.alignment = [...orders.alignment];
    } else if (orders.alignment) {
        // Older artifacts have no range observations. Keep the last choice during migration.
        const previous = orders.alignment.filter(source => accepted.some(item => item.source === source));
        const measured = valid.filter(day => day.rows.some(row => row.rangeOk !== undefined)).length;
        const candidates = accepted.filter(item => item.sampleDays >= 3 && item.sampleSongs >= 3 && !item.recentOutage);
        candidates.sort((a,b) => {
            for (const key of ['sampleRate','compactRate','mediumRate']) {
                if (Math.abs(a[key]-b[key]) >= .1 - 1e-9) return b[key]-a[key];
            }
            const latency = item => item.p95Ms + (item.rangeP95Ms || 0);
            if (Math.abs(latency(a)-latency(b)) >= 1000) return latency(a)-latency(b);
            return Number(previous.includes(b.source))-Number(previous.includes(a.source));
        });
        next.alignment = (measured < 3 ? previous : candidates.map(item => item.source)).concat(null);
    }
    return { ...base, status: 'ready', changed: JSON.stringify(next) !== JSON.stringify(orders), orders: next, metrics,
        promotions, comparison: compareOrders(orders, next, observations) };
}
