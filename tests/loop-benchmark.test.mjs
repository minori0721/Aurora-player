import test from 'node:test';
import assert from 'node:assert/strict';
import { suite, tailSpliceOffsets, trackCases } from '../scripts/loop-benchmark/cases.mjs';
import { assess, compare, rollup, summarize } from '../scripts/loop-benchmark/report.mjs';

function score(group, id, confidence, error = 0, db = 0, scratchBytes = 0) {
    const input = { group, id, source: { sampleRate: 1000 },
        period: ['off9', 'random'].includes(group) ? undefined : 10000,
        split: group === 'tail' || group === 'tail-splice' ? 10980 : undefined };
    return assess(input, { start: 1, end: 11 + error / 1000, confidence, elapsedMs: 12,
        detail: { spliceLoudnessDiffDb: db, scratchBytes } });
}

test('loop benchmark accounts separately for acceptance, period error, tail and gain', () => {
    assert.equal(score('beat', 'x', 29).outcome, 'rejected');
    assert.equal(score('beat', 'x', 30, -5).outcome, 'ok');
    assert.equal(score('beat', 'x', 100, 6).outcome, 'wrong');
    assert.equal(score('tail', 'x', 90, 0).outcome, 'ok');
    assert.equal(score('tail', 'x', 90, 1).outcome, 'into-tail');
    assert.equal(score('fade', 'x', 90, 0, -1.5).outcome, 'loud');
    assert.equal(score('random', 'x', 30).outcome, 'false-accept');
    assert.equal(score('control', 'x', 100, 1).outcome, 'wrong');
    const { beat } = summarize([score('beat', 'a', 29), score('beat', 'b', 30, 5), score('beat', 'c', 90, 0, 0, 4096), score('beat', 'd', 85, 20, 0, 2048)]);
    assert.deepEqual([beat.total, beat.accepted, beat.within1ms, beat.within5ms, beat.wrongAccept, beat.rejected, beat.highConfWrong, beat.maxScratchBytes], [4, 3, 1, 2, 1, 1, 1, 4096]);
    const totals = rollup(summarize([score('beat', 'a', 90), score('tail-splice', 't', 85, 20), score('random', 'r', 30)]));
    assert.deepEqual(totals.bgm, { total: 1, clean: 1, wrongAccept: 0, rejected: 0, highConfWrong: 0 });
    assert.deepEqual(totals.tailSplice, { total: 1, clean: 0, wrongAccept: 1, rejected: 0, highConfWrong: 1 });
    assert.deepEqual(totals.syntheticNegatives, { total: 1, falseAccept: 1 });
});

test('equal aggregate accuracy cannot mask a newly broken case; off9 changes are diagnostic', () => {
    const report = (a, b) => ({ suite, groups: summarize([
        score('beat', 'a', a), score('beat', 'b', b), score('off9', 'c', a)
    ]) });
    const before = report(29, 90), after = report(90, 29);
    const changes = compare(before, after);
    assert.equal(changes.length, 3);
    assert.deepEqual(changes.filter(c => c.regression).map(c => c.id), ['b']);
    assert.deepEqual(compare(before, before), []);
    assert.throws(() => summarize([score('beat', 'a', 30), score('beat', 'a', 29)]), /Duplicate/);
    assert.throws(() => compare(before, { suite, groups: {} }), /Missing group/);
    assert.throws(() => compare(before, { ...after, corpus: 'different' }), /Corpus mismatch/);
    assert.throws(() => compare({ ...before, suite: 'old' }, after), /version/);
    assert.throws(() => compare({ suite, groups: {} }, after), /Incompatible/);
});

test('SLI scenarios preserve native PCM, use distinct cases and have valid bounds', () => {
    const pcm = Float32Array.from({ length: 42000 }, (_, i) => i);
    const cases = [...trackCases('01', [pcm], 1000, 5000, 30000)];
    assert.equal(suite, 'loop-v2');
    assert.equal(cases.length, 25 + tailSpliceOffsets.length);
    assert.equal(new Set(cases.map(c => c.group + '/' + c.id)).size, cases.length);
    const byGroup = group => cases.find(c => c.group === group);
    for (const c of cases) {
        assert.ok(c.a >= 0 && c.b > c.a && c.b <= c.source.duration);
        if (c.group !== 'off9') assert.equal(c.period, 25000);
    }
    assert.equal(byGroup('edge').source.duration, 25.5);
    assert.equal(byGroup('eof').b, 42);
    const tail = byGroup('tail'), data = tail.source.getChannelData(0);
    assert.equal(data[tail.split - 1], 31499);
    assert.equal(data[tail.split], 20000);
    const splices = cases.filter(c => c.group === 'tail-splice');
    assert.equal(splices.length, 8);
    assert.equal(splices[0].source.getChannelData(0)[splices[0].split], 15500);
    assert.ok(byGroup('fade').source.getChannelData(0)[30000] < 30000);
    assert.equal(pcm[30000], 30000);
});
