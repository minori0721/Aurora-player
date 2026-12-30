import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sourceDay, selectDailySamples, SOURCE_SAMPLES, SOURCE_AUDIT_VERSION } from '../scripts/update-match-sources.mjs';
import { MATCH_SOURCE_UPSTREAM } from '../src/netease/match-sources.js';
import { validateSourceSnapshot, selectSourceHistory, planWeeklySourceUpdate, formatWeeklySourceReport, weeklyTitle } from '../scripts/source-history.mjs';
import { collectSourceHistory, readSourceSnapshot } from '../scripts/summarize-match-sources.mjs';

const NOW = new Date('2026-11-09T03:10:00Z');
const DAY = 86400000;
const orders = names => Object.fromEntries(['balanced', 'lossless', 'hires'].map(profile => [profile, [...names, null]]));
function snapshot(age, providers = { a: 6, b: 6 }, options = {}) {
    const recordedAt = new Date(NOW.getTime() - age * DAY).toISOString();
    const samples = Array.from({ length: 6 }, (_, i) => ({ id: i + 1 }));
    return { schemaVersion: SOURCE_AUDIT_VERSION, upstream: MATCH_SOURCE_UPSTREAM, recordedAt, day: sourceDay(recordedAt),
        status: 'ready', apiHost: 'api.test', origin: 'https://music.test', directory: { available: Object.keys(providers) }, samples,
        rows: Object.entries(providers).flatMap(([source, count]) => samples.map(({ id }) => ({
            source, id, ok: id <= count, format: 'mp3', sampleRate: 44100, elapsedMs: 600, reason: 'HTTP_500',
            ...(options[source] || {}) }))) };
}
const week = factory => Array.from({ length: 7 }, (_, age) => factory(age));

test('catalog migration reuses old observations, but never retires providers on directory failure', () => {
    const records = week(age => snapshot(age, { a: 6, b: 5, weak: 0 }));
    for (const record of records.slice(1)) record.upstream = 'NeteaseCloudMusicApiEnhanced/UnblockNeteaseMusic-utils';
    records[0].directory = { available: ['a', 'b'], tested: ['a', 'b', 'weak'], fallback: true };
    const result = planWeeklySourceUpdate(records, { now: NOW, orders: orders(['a', 'b', 'weak']) });
    assert.equal(result.days, 7);
    assert.ok(result.orders.balanced.includes('weak'));
    assert.match(formatWeeklySourceReport(result), /暂停增删/);
    assert.equal(validateSourceSnapshot({ ...records[0], upstream: 'unknown' }), null);
});

test('old and new daily diagnostics keep the same weekly candidate and PR title on fallback', () => {
    const records = week(age => snapshot(age, { a: 3, b: 6, c: 6 }));
    records[0].directory.fallback = true;
    records[1].directory.communityUnavailable = true;
    const options = { now: NOW, orders: orders(['a', 'b']) };
    const baseline = planWeeklySourceUpdate(records, options);
    records[0].directory.diagnostics = { primary: ['TIMEOUT', 'HTTP_503'], other: ['untrusted'] };
    records[1].directory.diagnostics = { config: ['HTTP_404'], primary: ['HTTP_403\n::error::untrusted'] };
    records[2].directory.diagnostics = { community: ['NETWORK', 'OK'] };
    const result = planWeeklySourceUpdate(records, options);
    assert.equal(result.status, 'ready');
    assert.equal(result.days, 7);
    assert.equal(result.changed, true);
    assert.deepEqual(result.orders.balanced, ['b', 'a', null]);
    assert.deepEqual(result.orders, baseline.orders);
    assert.deepEqual(result.metrics, baseline.metrics);
    assert.equal(weeklyTitle(result), weeklyTitle(baseline));
    const report = formatWeeklySourceReport(result);
    assert.match(report, /2026-11-09：目录降级.*超时.*HTTP 503/);
    assert.match(report, /2026-11-08：目录降级.*sources.yaml：HTTP 404/);
    assert.match(report, /2026-11-07：目录重试恢复.*网络错误/);
    assert.doesNotMatch(report + JSON.stringify(result), /untrusted/);
});

test('community-only outages still allow proven candidates but inconclusive samples still block proposals', () => {
    const records = week(age => snapshot(age, { a: 6, b: 5, c: 6 }));
    const options = { now: NOW, orders: orders(['a', 'b']) };
    records[0].directory.communityUnavailable = true;
    records[0].directory.diagnostics = { community: ['RATE_LIMITED_403'] };
    const result = planWeeklySourceUpdate(records, options);
    assert.equal(result.status, 'ready');
    assert.ok(result.orders.balanced.includes('c'));
    records[0].status = 'inconclusive';
    const failed = planWeeklySourceUpdate(records, options);
    assert.equal(failed.status, 'inconclusive');
    assert.equal(failed.changed, false);
    assert.match(formatWeeklySourceReport(failed), /目录降级.*限流/);
});

test('Shanghai day boundaries and rotating samples keep three anchors and cover twelve songs', () => {
    assert.equal(sourceDay('2026-11-08T15:59:59Z'), '2026-11-08');
    assert.equal(sourceDay('2026-11-08T16:00:00Z'), '2026-11-09');
    const selections = [0, 1, 2].map(age => selectDailySamples(new Date(NOW.getTime() - age * DAY)));
    for (const samples of selections) {
        assert.equal(samples.length, 6);
        assert.deepEqual(samples.slice(0, 3), SOURCE_SAMPLES.slice(0, 3));
        assert.equal(new Set(samples.map(sample => sample.id)).size, 6);
    }
    assert.equal(new Set(selections.flat().map(sample => sample.id)).size, 12);
});

test('history retains seven local days and only the latest observation per day', () => {
    const earlier = snapshot(1); earlier.recordedAt = new Date(Date.parse(earlier.recordedAt) - 60000).toISOString();
    const failed = { ...snapshot(1), status: 'inconclusive', rows: undefined };
    const records = [...week(age => snapshot(age)), snapshot(7), snapshot(-1), earlier, failed,
        { ...snapshot(2), origin: 'https://other.test' }, { ...snapshot(3), apiHost: 'other.test' }];
    const selected = selectSourceHistory(records, { now: NOW, apiHost: 'api.test', origin: 'https://music.test' });
    assert.equal(selected.length, 7);
    assert.equal(selected[1].status, 'inconclusive');
    assert.equal(new Set(selected.map(day => day.day)).size, 7);
});

test('recent days carry a two-day half-life rather than winning by raw weekly totals', () => {
    const records = week(age => snapshot(age, { a: age < 3 ? 5 : 2, b: 3 }));
    const result = planWeeklySourceUpdate(records, { now: NOW, orders: orders(['b', 'a']) });
    assert.equal(result.status, 'ready');
    const weights = week(age => 2 ** (-age / 2));
    const expected = weights.reduce((sum, weight, age) => sum + weight * (age < 3 ? 5 : 2) / 6, 0)
        / weights.reduce((sum, weight) => sum + weight, 0);
    assert.ok(Math.abs(result.metrics.find(item => item.source === 'a').availableRate - expected) < 1e-12);
    assert.equal(result.orders.balanced[0], 'a');
    assert.ok(weights.slice(0, 3).reduce((sum, x) => sum + x, 0) / weights.reduce((sum, x) => sum + x, 0) > 0.7);
});

test('small weighted differences preserve order and format-specific profiles remain independent', () => {
    const close = planWeeklySourceUpdate(week(age => snapshot(age, { a: age === 0 ? 5 : 6, b: 6 })),
        { now: NOW, orders: orders(['a', 'b']) });
    assert.equal(close.changed, false);
    const formats = planWeeklySourceUpdate(week(age => snapshot(age, { a: 6, b: 6 },
        { b: { format: 'flac', bits: 24, sampleRate: 48000 } })), { now: NOW, orders: orders(['a', 'b']) });
    assert.equal(formats.orders.balanced[0], 'a');
    assert.equal(formats.orders.lossless[0], 'b');
    assert.equal(formats.orders.hires[0], 'b');
});

test('weekly PR shows the original catalog, new source, changed first choices and Shanghai times', () => {
    const before = { ...orders(['a', 'b']), alignment: ['a', null] };
    const records = [0, 2, 3].map(age => snapshot(age, { a: 6, b: 0, fresh: 6 }, { fresh: { format: 'flac', bits: 24 } }));
    const result = planWeeklySourceUpdate(records, { now: NOW, orders: before });
    assert.equal(result.songCount, 6);
    assert.deepEqual(result.currentOrders, before);
    assert.equal(weeklyTitle(result), 'chore: 音源更新：新增 fresh，无损首选 a → fresh，Hi-Res首选 a → fresh');
    const body = formatWeeklySourceReport(result);
    assert.match(body, /普通 \| a → b → auto \| a → fresh → b → auto/);
    assert.match(body, /歌词取样 \| 首选 a；冲突替代 无 \| 不变/);
    assert.match(body, /2026-11-09 \| 11:10:00/);
    assert.match(body, /fresh \| — \| — \| — \| 6\/6 \| 6\/6 \| — \| 6\/6/);
    assert.match(body, /备用来源无机会补救/);
    const same = planWeeklySourceUpdate(records, { now: NOW, orders: result.orders });
    assert.equal(same.changed, false);
    assert.match(weeklyTitle(same), /顺序不变/);
    const incomplete = planWeeklySourceUpdate([], { now: NOW, orders: before });
    assert.match(formatWeeklySourceReport(incomplete), /保持当前名单/);
    assert.doesNotMatch(formatWeeklySourceReport(incomplete), /同样本回放/);
});

test('paired replay distinguishes first hits, rescues, independent hits and preferred FLAC upgrades', () => {
    const records = [0, 1, 2].map(age => snapshot(age, { a: 3, b: 5, c: 6 },
        { b: { format: 'flac', bits: 16, elapsedMs: 900 } }));
    // One day has no observations for c: comparing the two catalogs must exclude that whole day.
    records.push(snapshot(3, { a: 6, b: 6 }));
    const result = planWeeklySourceUpdate(records, { now: NOW, orders: orders(['a', 'b']) });
    const { balanced, lossless } = result.comparison;
    assert.equal(balanced.count, 18);
    assert.equal(balanced.current.hits, 15);
    assert.equal(balanced.current.probes, 27);
    assert.equal(balanced.current.meanMs, 1050);
    assert.equal(balanced.proposed.hits, 18);
    assert.deepEqual(balanced.current.contributions[1], { source: 'b', opportunities: 9, rescued: 6, upgrades: 0 });
    assert.equal(result.metrics.find(item => item.source === 'c').exclusiveHits, 3);
    assert.equal(lossless.current.flac, 15);
    assert.equal(lossless.current.contributions[1].upgrades, 9);
    assert.equal(lossless.current.contributions[1].rescued, 6);
    assert.equal(lossless.current.hits, 15);
});

test('weekly failure costs include legacy timeouts but keep missing days and success latency separate', () => {
    const records = [0, 1, 2].map(age => snapshot(age, { a: 4, b: 6 }));
    for (const record of records) {
        Object.assign(record.rows[4], { reason: 'TimeoutError', elapsedMs: 15000 });
        Object.assign(record.rows[5], { reason: 'AUDIO_CORS', elapsedMs: 1000 });
    }
    const result = planWeeklySourceUpdate(records.map(validateSourceSnapshot), { now: NOW, orders: orders(['a', 'b']) });
    const a = result.metrics[0];
    assert.equal(a.failures, 6); assert.equal(a.timeouts, 3);
    assert.equal(a.failureP95Ms, 15000); assert.equal(a.failureMeanMs, 8000);
    assert.equal(a.medianMs, 600); assert.equal(result.metrics[1].failureP95Ms, null);
    assert.match(formatWeeklySourceReport(result), /3\/18 \(16\.7%\).*TIMEOUT × 3，AUDIO_CORS × 3/);
});

test('a latest source-specific outage outranks old successes without removing the source', () => {
    const result = planWeeklySourceUpdate(week(age => snapshot(age, { a: age === 0 ? 0 : 6, b: 3, c: 2 })),
        { now: NOW, orders: orders(['a', 'b', 'c']) });
    assert.deepEqual(result.orders.balanced, ['b', 'c', 'a', null]);
    assert.equal(result.metrics.find(item => item.source === 'a').recentOutage, true);
    assert.match(formatWeeklySourceReport(result), /普通：b 排到 a 前，a 最近一次检测全部失败/);
});

test('missing current data, a current global outage, and fewer than three days preserve the catalog', () => {
    const initial = orders(['a', 'b']);
    const inputs = [week(age => snapshot(age + 1)), [snapshot(0), snapshot(1)],
        [{ ...snapshot(0), status: 'inconclusive' }, ...week(age => snapshot(age + 1))],
        [snapshot(0, { a: 0, b: 0 }), snapshot(1), snapshot(2)]];
    for (const records of inputs) {
        const result = planWeeklySourceUpdate(records, { now: NOW, orders: initial });
        assert.equal(result.status, 'inconclusive'); assert.equal(result.changed, false);
        assert.equal(result.orders, initial);
    }
});

test('new sources require three successful days; missing historical observations never retire sources', () => {
    const records = week(age => snapshot(age, { a: 6, b: 6, fresh: age < 2 ? 6 : 0, narrow: 2 }));
    const initial = orders(['retired', 'a', 'b']);
    const result = planWeeklySourceUpdate(records, { now: NOW, orders: initial });
    assert.deepEqual(result.orders.balanced, ['retired', 'a', 'b', null]);
    records[2] = snapshot(2, { a: 6, b: 6, fresh: 6, narrow: 2 });
    assert.ok(planWeeklySourceUpdate(records, { now: NOW, orders: initial }).orders.balanced.includes('fresh'));
});

test('blocked probes cannot generate a failure day, promotion evidence or a replay hit', () => {
    const records = week(age => {
        const entry = snapshot(age, { a: 6, b: 5, legacy: 0 });
        entry.directory = { available: ['a', 'b'], tested: entry.directory.available };
        if (!age) for (const row of entry.rows) if (row.source === 'legacy') row.reason = 'CIRCUIT_OPEN';
        return entry;
    });
    const result = planWeeklySourceUpdate(records, { now: NOW, orders: orders(['a','b','legacy']) });
    const legacy = result.metrics.find(item => item.source === 'legacy');
    assert.equal(legacy.failedDays, 6);
    assert.equal(legacy.recentOutage, false);
    assert.equal(legacy.retire, false);
    assert.equal(legacy.attempts, 36);
    assert.equal(result.comparison.balanced.count, 36);
    assert.match(formatWeeklySourceReport(result), /CIRCUIT_OPEN × 6/);
});

test('retirement requires seven observed failures in thirty days; outages skip and success resets', () => {
    const day = (age, successes = 0) => {
        const record = snapshot(age, { a: 6, b: 4, legacy: successes, weak: 0 });
        record.directory = { available: ['a', 'b', 'weak'], tested: record.directory.available };
        return record;
    };
    const records = [0, 1, 3, 4, 7, 10].map(age => day(age));
    records.push({ ...day(2), status: 'inconclusive' }, day(31));
    const report = () => planWeeklySourceUpdate(records, { now: NOW, orders: orders(['legacy', 'weak', 'a', 'b']) });
    assert.ok(report().orders.balanced.includes('legacy'));
    records.push(day(29));
    assert.equal(report().orders.balanced.includes('legacy'), false);
    assert.ok(report().orders.balanced.includes('weak'));
    assert.equal(report().days, 4);
    records.push(day(6, 1));
    assert.ok(report().orders.balanced.includes('legacy'));
    assert.equal(report().metrics.find(item => item.source === 'legacy').failedDays, 4);
});

test('a zero-hit source cannot satisfy the minimum viable catalog', () => {
    const result = planWeeklySourceUpdate(week(age => snapshot(age, { a: 6, b: 0 })), { now: NOW, orders: orders(['a', 'b']) });
    assert.equal(result.reason, 'INSUFFICIENT_SOURCES');
    assert.equal(result.changed, false);
});

test('slow timing matters only after quality ties and adequate daily evidence', () => {
    const result = planWeeklySourceUpdate(week(age => snapshot(age, { a: 6, b: 6 }, { a: { elapsedMs: 6000 } })),
        { now: NOW, orders: orders(['a', 'b']) });
    assert.equal(result.orders.balanced[0], 'b');
    const near = planWeeklySourceUpdate(week(age => snapshot(age, { a: 6, b: 6 }, { a: { elapsedMs: 1200 } })),
        { now: NOW, orders: orders(['a', 'b']) });
    assert.equal(near.changed, false);
});

test('snapshots exclude secret-like extra fields and reject malformed or partial matrices', () => {
    const raw = snapshot(0); raw.cookie = 'secret-cookie'; raw.rows[0].url = 'https://cdn.test/?key=secret-link';
    const safe = validateSourceSnapshot(raw);
    assert.doesNotMatch(JSON.stringify(safe), /secret-cookie|secret-link|cdn.test/);
    for (const input of [{ ...raw, schemaVersion: 100 }, { ...raw, day: 'wrong' },
        { ...raw, directory: { available: ['x|injected'] } }, { ...raw, rows: [...raw.rows, raw.rows[0]] },
        { ...raw, samples: [{ id: 1 }, { id: 1 }] }, { ...raw, samples: [null, { id: 1 }] },
        { ...raw, rows: [null] }]) assert.equal(validateSourceSnapshot(input), null);
    const partial = validateSourceSnapshot({ ...raw, rows: raw.rows.slice(1) });
    assert.equal(partial.status, 'inconclusive');
    const limited = structuredClone(raw); limited.rows[0] = { ...limited.rows[0], ok: false, reason: 'API_RATE_LIMITED' };
    assert.equal(validateSourceSnapshot(limited).status, 'inconclusive');
    const result = planWeeklySourceUpdate([raw, snapshot(1), snapshot(2)], { now: NOW, orders: orders(['a', 'b']) });
    assert.doesNotMatch(formatWeeklySourceReport(result), /secret-cookie|secret-link|cdn.test/);
});

test('weekly history bounds concurrent artifact downloads and preserves run order', async () => {
    const runs = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, head_branch: 'main',
        head_repository: { full_name: 'owner/repo' }, event: 'schedule', status: 'completed',
        created_at: new Date(NOW.getTime() - i * 60000).toISOString() }));
    let active = 0, peak = 0;
    const records = await collectSourceHistory({ repository: 'owner/repo', branch: 'main', runId: 101,
        directory: 'work/history', now: NOW, executeImpl: async (_, args) => {
            if (args[0] === 'api') return { stdout: JSON.stringify({ workflow_runs: runs }) };
            peak = Math.max(peak, ++active);
            await new Promise(resolve => setImmediate(resolve));
            active--;
            if (Number(args[2]) % 5 === 0) throw new Error('timeout');
        }, readImpl: async file => Number(path.basename(path.dirname(file))) });
    assert.equal(peak, 4);
    assert.deepEqual(records, runs.map(run => run.id).filter(id => id % 5 !== 0));
});

test('cross-run collection restricts branch, event and repository and tolerates missing artifacts', async () => {
    const item = id => ({ id, head_branch: 'main', head_repository: { full_name: 'owner/repo' },
        status: 'completed', event: 'schedule', created_at: NOW.toISOString() });
    const runs = [item(11), item(12), item(99), { ...item(13), event: 'pull_request' },
        { ...item(14), head_branch: 'other' }, { ...item(15), head_repository: { full_name: 'fork/repo' } }];
    const calls = [], warnings = [];
    const records = await collectSourceHistory({ repository: 'owner/repo', branch: 'main', runId: 99,
        directory: 'work/history', now: NOW, onWarning: message => warnings.push(message),
        executeImpl: async (command, args, options) => {
            calls.push({ command, args, options });
            if (args[0] === 'api') return { stdout: JSON.stringify({ workflow_runs: runs }) };
            if (args[2] === '12') throw new Error('artifact expired');
            return { stdout: '' };
        }, readImpl: async () => snapshot(1) });
    assert.equal(records.length, 1); assert.equal(warnings.length, 1);
    assert.equal(calls.filter(call => call.args[0] === 'run').length, 2);
    assert.ok(calls.every(call => call.command === 'gh' && call.options.timeout === 30000));
    assert.doesNotMatch(JSON.stringify(calls), /GH_TOKEN|secret/);
    await assert.rejects(collectSourceHistory({ repository: '../bad', branch: 'main', runId: 99 }), /CONTEXT/);
});

test('snapshot file reads enforce a small payload and parse only the declared schema', async () => {
    const root = fileURLToPath(new URL('../work/', import.meta.url));
    await fs.mkdir(root, { recursive: true });
    const directory = await fs.mkdtemp(path.join(root, 'source-history-test-'));
    const file = path.join(directory, 'daily.json');
    try {
        await fs.writeFile(file, JSON.stringify(snapshot(0)));
        assert.equal((await readSourceSnapshot(file)).status, 'ready');
        await fs.writeFile(file, 'x'.repeat(256 * 1024 + 1));
        await assert.rejects(readSourceSnapshot(file), /TOO_LARGE/);
        await fs.writeFile(file, '{}');
        await assert.rejects(readSourceSnapshot(file), /INVALID_SNAPSHOT/);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('weekly reports can be reconstructed from stored daily JSON without a second audio probe', async () => {
    const root = fileURLToPath(new URL('../work/', import.meta.url));
    await fs.mkdir(root, { recursive: true });
    const directory = await fs.mkdtemp(path.join(root, 'source-history-test-'));
    try {
        const files = [];
        for (let age = 0; age < 7; age++) {
            const file = path.join(directory, `${age}.json`);
            await fs.writeFile(file, JSON.stringify(snapshot(age, { a: 3, b: 6 }, { b: { format: 'flac', bits: 24 } })));
            files.push(file);
        }
        const records = await Promise.all(files.map(readSourceSnapshot));
        const result = planWeeklySourceUpdate(records, { now: NOW, orders: orders(['a', 'b']) });
        assert.equal(result.days, 7); assert.equal(result.status, 'ready');
        assert.equal(result.orders.lossless[0], 'b');
        assert.equal(result.metrics.find(item => item.source === 'a').attempts, 42);
        assert.match(formatWeeklySourceReport(result), /2026-11-09/);
        const rerun = planWeeklySourceUpdate([...records, ...records], { now: NOW, orders: result.orders });
        assert.equal(rerun.changed, false);
        assert.equal(rerun.metrics.find(item => item.source === 'a').attempts, 42);
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('a directory outage freezes alignment and keeps separate profile memberships', () => {
    const initial = { ...orders(['a', 'b']), hires: ['b', null], alignment: ['a', null] };
    const records = week(age => snapshot(age, { a: 6, b: 6 }, {
        a: { mode: 'CBR', rangeOk: false, bitrateKbps: 320 },
        b: { mode: 'CBR', rangeOk: true, bitrateKbps: 128 }
    }));
    const plan = () => planWeeklySourceUpdate(records, { now: NOW, orders: initial });
    records[0].directory.fallback = true;
    assert.deepEqual(plan().orders, initial);
    for (const day of records) for (const row of day.rows) row.rangeOk = false;
    assert.deepEqual(plan().orders.alignment, ['a', null]);
    records[0].directory.fallback = false;
    assert.deepEqual(plan().orders.alignment, initial.alignment);
});

test('no FLAC opportunities or missing timing evidence cannot change alignment', () => {
    const initial = {...orders(['a','b']), alignment:['a',null]};
    const report = records => planWeeklySourceUpdate(records,{now:NOW,orders:initial});
    const old = week(age=>snapshot(age));
    assert.deepEqual(report(old).orders.alignment,initial.alignment);
    const cfg = bitrateKbps => ({mode:'CBR',rangeOk:true,rangeMs:100,bitrateKbps});
    const records = week(age=>snapshot(age, {a:6,b:6},{a:cfg(320),b:cfg(128)}));
    const r = report(records.map(validateSourceSnapshot));
    assert.deepEqual(r.orders.alignment,initial.alignment);
    assert.equal(r.alignment.references, 0);
    assert.equal(r.alignment.replay.balanced.current.partial, 42);
    assert.deepEqual(r.orders.balanced,initial.balanced);
    assert.match(formatWeeklySourceReport(r),/MP3 128 CBR/);
    for (const day of records) for (const row of day.rows) {
        if (row.source === 'b') row.rangeOk = false;
        else row.mode = 'VBR';
    }
    assert.deepEqual(report(records).orders.alignment,initial.alignment);
});

const mp3 = bitrateKbps => ({ mode: 'CBR', rangeOk: true, rangeMs: 100, bitrateKbps,
    timingOk: true, frameSeconds: 100.05, payloadSeconds: 100.08 });
const flac = { format: 'flac', bits: 16, durationSeconds: 100 };
const sampleWeek = (rate = 320) => week(age => snapshot(age, { a: 6, b: 6, f: 6 },
    { a: mp3(320), b: mp3(rate), f: flac }));
const profiles = { balanced: ['a', 'b', 'f', null], lossless: ['f', 'a', 'b', null],
    hires: ['f', 'a', 'b', null], alignment: ['a', null] };
const weekly = (records, alignment = profiles.alignment) =>
    planWeeklySourceUpdate(records, { now: NOW, orders: { ...profiles, alignment } });

test('a second working reference without conflicts does not create a PR or a second call', () => {
    const records = sampleWeek();
    const result = weekly(records);
    assert.equal(result.changed, false);
    assert.equal(result.alignment.references, 42);
    assert.equal(result.alignment.conflicts, 0);
    const { balanced, lossless } = result.alignment.replay;
    assert.equal(balanced.current.direct, 42);
    assert.equal(balanced.current.lookups, 0);
    assert.equal(lossless.current.candidate, 42);
    assert.equal(lossless.current.lookups, 42);
    assert.equal(lossless.changed, 0);
    for (const day of records) for (const row of day.rows) {
        if (row.source === 'a') row.rangeOk = false;
    }
    const fallback = weekly(records, ['a', 'b', null]).alignment.replay.lossless;
    assert.equal(fallback.current.passive, 42);
    assert.equal(fallback.current.lookups, 42);
    assert.equal(fallback.proposed.candidate, 42);
    assert.equal(fallback.gains, 42);
});

test('a cheaper reference needs 18 known pairs across three days, six songs and meaningful savings', () => {
    const records = sampleWeek(128).map(validateSourceSnapshot);
    const result = weekly(records.slice(0, 3));
    assert.deepEqual(result.orders.alignment, ['b', null]);
    assert.equal(result.changed, true);
    assert.match(weeklyTitle(result), /歌词取样首选 a → b/);
    assert.match(formatWeeklySourceReport(result), /无损 1.20 \/ 2.40 → 0.48 \/ 0.96/);
    assert.equal(result.alignment.replay.lossless.paired, 18);
    assert.equal(result.alignment.replay.lossless.proposed.lookups, 18);
    assert.equal(result.alignment.replay.balanced.changed, 0);
    assert.deepEqual(weekly(sampleWeek(288)).orders.alignment, profiles.alignment);
    const row = records[0].rows.find(row => row.source === 'b');
    delete row.timingOk;
    assert.equal(weekly(records.slice(0, 3)).changed, false);
    row.timingOk = true;
    row.reason = 'CIRCUIT_OPEN';
    row.ok = false;
    assert.deepEqual(weekly(records).orders.alignment, profiles.alignment);
    for (const day of records) for (const item of day.rows) {
        if (item.source === 'b' && item.id === 6) item.timingOk = false;
    }
    assert.deepEqual(weekly(records).orders.alignment, profiles.alignment);
});

test('legacy MP3 rows, invalid timing and unmeasured sources stay unknown, never evidence for a change', () => {
    const records = sampleWeek(128);
    for (const day of records) for (const row of day.rows) {
        if (row.source === 'a') {
            if (row.id === 1) delete row.timingOk;
            if (row.id === 2) row.payloadSeconds = '100';
            if (row.id === 3) row.frameSeconds = Infinity;
            if (row.id === 4) Object.assign(row, { ok: false, reason: 'CIRCUIT_OPEN' });
            if (row.id === 5) row.payloadSeconds = 100.5;
            if (row.id === 6) row.frameSeconds = 99.5;
        }
    }
    const result = weekly(records);
    const { lossless } = result.alignment.replay;
    assert.equal(lossless.current.unknown, 28);
    assert.equal(lossless.current.partial, 21);
    assert.equal(lossless.current.passive, 14);
    assert.equal(lossless.current.candidate, 0);
    assert.deepEqual(result.orders.alignment, profiles.alignment);
    assert.match(formatWeeklySourceReport(result), /旧记录仅通过格式与分段/);
});

test('a conflict alternative needs recoveries on two dates and two songs, not duplicate mode counts', () => {
    const records = sampleWeek();
    const conflict = (index, id) => {
        const rows = records[index].rows.filter(row => row.id === id);
        Object.assign(rows.find(row => row.source === 'a'), flac);
        Object.assign(rows.find(row => row.source === 'f'), { ok: false });
    };
    conflict(0, 1);
    conflict(1, 1);
    assert.deepEqual(weekly(records).alignment.manual, []);
    assert.deepEqual(weekly(records, ['a', 'f', null]).orders.alignment, ['a', 'f', null]);
    conflict(1, 2);
    const observation = weekly(records);
    assert.deepEqual(observation.orders.alignment, profiles.alignment);
    assert.deepEqual(observation.alignment.manual, [{ source: 'b', role: '冲突替代', net: 3, addedLookups: 3 }]);
    assert.match(formatWeeklySourceReport(observation), /仅观察：b .*3 例需新增解析/);
    const result = weekly(records, ['a', 'f', null]);
    assert.deepEqual(result.orders.alignment, ['a', 'b', null]);
    assert.equal(result.alignment.conflicts, 3);
    assert.equal(result.alignment.replay.lossless.gains, 3);
    assert.equal(result.alignment.replay.lossless.proposed.lookups, 42);
    assert.equal(result.alignment.replay.lossless.current.lookups, 42);
    assert.match(weeklyTitle(result), /冲突替代 f → b/);
    assert.doesNotMatch(formatWeeklySourceReport(result), /歌词取样 \| a → b/);
    records[0].directory.fallback = true;
    assert.deepEqual(weekly(records, ['a', 'f', null]).orders.alignment, ['a', 'f', null]);
});

test('only proven retirement removes a missing reference without a measured replacement', () => {
    const records = sampleWeek();
    for (const day of records) {
        day.directory = { available: ['f', 'b'], tested: ['a', 'b', 'f'] };
        for (const row of day.rows) {
            if (row.source === 'a') row.ok = false;
            if (row.source === 'b') delete row.timingOk;
        }
    }
    assert.deepEqual(weekly(records.slice(0, 6)).orders.alignment, profiles.alignment);
    assert.deepEqual(weekly(records).orders.alignment, [null]);
});
