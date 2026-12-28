import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrameMonitor } from '../src/ui/frame-monitor.js';

test('counts callbacks separately from drawings, correlates stalls and expires them', t => {
    const sample = createFrameMonitor();
    const clock = { period: 1000 / 120, throttled: true };
    for (let i = 0; i <= 120; i++) sample.frame(i * 1000 / 120, i % 2 === 0, clock);
    assert.deepEqual(sample.read(1000).rates, { hz: 120, fps: 120, draws: 60, throttled: true });
    t.mock.method(performance, 'now', () => 1000);
    sample.mark('换句');
    sample.frame(1065, true, clock);
    sample.longTask(1010);
    sample.frame(1470, true, clock);
    assert.equal(sample.read(1470).stalls, 2);
    assert.equal(sample.read(1470).near, '换句');
    assert.equal(sample.read(1470).tasks, 1);
    assert.equal(sample.read(1470).max, 405);
    sample.suspend();
    sample.frame(32000, true, clock);
    assert.equal(sample.read(32000).stalls, 2);
    assert.deepEqual(sample.read(61000), { rates: null, stalls: 0, max: 0, tasks: 0, near: '' });
});

test('low refresh cadence and resuming from idle are not stalls', () => {
    const sample = createFrameMonitor(), clock = { period: 40, throttled: false };
    sample.frame(1, true, clock);
    sample.frame(41, true, clock);
    sample.suspend();
    sample.frame(30000, true, clock);
    sample.frame(30040, true, clock);
    assert.equal(sample.read(30040).stalls, 0);
});
