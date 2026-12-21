import { suite } from './cases.mjs';

export function assess(input, result) {
    const { group, id, a, b, period, split, source: { sampleRate } } = input;
    const { start, end, confidence, elapsedMs, detail } = result;
    if (![start, end, confidence, elapsedMs].every(Number.isFinite)) throw new Error(group + '/' + id + ': invalid result');
    const accepted = confidence >= 30;
    const error = period === undefined ? null : Math.round((end - start) * sampleRate) - period;
    const errorMs = error === null ? null : error * 1000 / sampleRate;
    const db = detail.spliceLoudnessDiffDb;
    const intoTail = accepted && split !== undefined && end * sampleRate > split + 0.02 * sampleRate;
    let outcome = 'ok';
    if (group === 'off9') outcome = accepted ? 'offered' : 'ok';
    else if (period === undefined) {
        if (accepted) outcome = 'false-accept';
        else if (group === 'translation' && detail.contextSupport?.fileEdgeAnchored !== false) outcome = 'false-edge';
        else if (group === 'phase' && !(detail.contextSupport?.coherentRun < 1.3)) outcome = 'false-run';
        else if (group === 'gap' && !(detail.contextSupport?.coherentRun <= 1)) outcome = 'false-run';
    } else if (!accepted) outcome = 'rejected';
    else if (intoTail) outcome = 'into-tail';
    else if (group === 'control' || group === 'control-48k' ? error !== 0 : Math.abs(errorMs) > 5) outcome = 'wrong';
    else if (group === 'fade' && !(Math.abs(db) < 1.5)) outcome = 'loud';
    return { group, id, a, b, period, split, sampleRate, start, end, confidence, accepted, outcome, error, errorMs,
        db, elapsedMs, scratchBytes: detail?.scratchBytes ?? 0, reason: detail.reason, context: detail.contextSupport };
}

const wrongOutcomes = new Set(['wrong', 'into-tail', 'loud', 'false-accept']);
const bgmRecoverableGroups = ['normal-fast', 'normal-balanced', 'normal-full', 'wide', 'beat', 'sweep', 'fade', 'tail', 'edge'];
const syntheticOnlyGroups = ['control', 'control-48k', 'phase', 'gap', 'translation', 'random'];

export function summarize(rows) {
    const groups = {};
    for (const [group, cases] of Object.entries(Object.groupBy(rows, r => r.group))) {
        if (new Set(cases.map(r => r.id)).size !== cases.length) throw new Error('Duplicate case ID: ' + group);
        const times = cases.map(r => r.elapsedMs).sort((a, b) => a - b);
        const mid = Math.floor(times.length / 2);
        const median = times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2;
        const count = fn => cases.filter(fn).length;
        const errors = cases.filter(r => r.outcome !== 'ok');
        groups[group] = {
            total: cases.length, accepted: count(r => r.accepted),
            within1ms: cases[0].error === null ? null : count(r => r.accepted && Math.abs(r.errorMs) <= 1),
            within5ms: cases[0].error === null ? null : count(r => r.accepted && Math.abs(r.errorMs) <= 5),
            clean: cases[0].error === null ? null : cases.length - errors.length,
            wrongAccept: count(r => r.accepted && wrongOutcomes.has(r.outcome)),
            rejected: count(r => r.outcome === 'rejected'),
            highConfWrong: count(r => r.accepted && wrongOutcomes.has(r.outcome) && r.confidence >= 80),
            maxScratchBytes: Math.max(0, ...cases.map(r => r.scratchBytes ?? 0)),
            p50ms: Number(median.toFixed(2)), p95ms: Number(times[Math.ceil(times.length * 0.95) - 1].toFixed(2)),
            exceptions: Object.fromEntries(errors.map(r => [r.id, r.outcome]))
        };
    }
    return groups;
}

export function rollup(groups) {
    const sum = (names, field) => names.reduce((acc, name) => acc + (groups[name]?.[field] ?? 0), 0);
    const hasBgm = bgmRecoverableGroups.some(name => groups[name]);
    const hasTailSplice = Boolean(groups['tail-splice']);
    const negGroups = ['phase', 'gap', 'translation', 'random'].filter(name => groups[name]);
    return {
        bgm: hasBgm ? {
            total: sum(bgmRecoverableGroups, 'total'),
            clean: sum(bgmRecoverableGroups, 'clean'),
            wrongAccept: sum(bgmRecoverableGroups, 'wrongAccept'),
            rejected: sum(bgmRecoverableGroups, 'rejected'),
            highConfWrong: sum(bgmRecoverableGroups, 'highConfWrong')
        } : null,
        tailSplice: hasTailSplice ? {
            total: groups['tail-splice'].total,
            clean: groups['tail-splice'].clean,
            wrongAccept: groups['tail-splice'].wrongAccept,
            rejected: groups['tail-splice'].rejected,
            highConfWrong: groups['tail-splice'].highConfWrong
        } : null,
        syntheticNegatives: negGroups.length ? {
            total: sum(negGroups, 'total'),
            falseAccept: sum(negGroups, 'wrongAccept')
        } : null
    };
}

export function compare(baseline, report) {
    if (baseline.suite !== suite || report.suite !== suite) throw new Error('Benchmark version mismatch');
    if (report.corpus && report.corpus !== baseline.corpus) throw new Error('Corpus mismatch');
    const changes = [];
    for (const name of Object.keys(baseline.groups)) {
        if (!report.corpus && baseline.corpus && !syntheticOnlyGroups.includes(name)) continue;
        if (!report.groups[name]) throw new Error('Missing group: ' + name);
    }
    for (const [group, current] of Object.entries(report.groups)) {
        const prior = baseline.groups[group];
        if (prior?.total !== current.total) throw new Error('Incompatible cases: ' + group);
        const ids = new Set([...Object.keys(prior.exceptions), ...Object.keys(current.exceptions)]);
        for (const id of ids) {
            const before = prior.exceptions[id] ?? 'ok', after = current.exceptions[id] ?? 'ok';
            if (before === after) continue;
            const regression = group !== 'off9' && after !== 'ok' && (before === 'ok' || before === 'rejected' || after === 'into-tail');
            changes.push({ group, id, before, after, regression });
        }
    }
    return changes;
}
