import assert from 'node:assert/strict';
import test from 'node:test';
import { createMusicVisuals } from '../src/ui/music-visuals.js';
import { DEFAULT_THEME_COLORS } from '../src/ui/theme.js';
import { createVisualClock } from '../src/ui/visual-clock.js';

function stage(mode, width = 390, rate = 48000) {
    const visuals = createMusicVisuals();
    const rects = [], lines = [];
    let time = 0, extent;
    const ctx = {
        globalAlpha: 1,
        fillRect(x, y, w, h) { rects.push({ x, y, w, h }); },
        createLinearGradient() { return { addColorStop() {} }; },
        beginPath() { extent = 0; },
        moveTo() {}, fill() {},
        lineTo(x, y) { extent = Math.max(extent, Math.abs(y - 720)); },
        stroke() { lines.push(extent); }
    };
    return (data, frames, volume = 1) => {
        for (let i = 0; i < frames; i++) {
            rects.length = lines.length = 0;
            if (data) visuals.sample(mode, width, data, rate / (mode === 'bars' ? 2048 : 1024), time, volume);
            visuals.draw(ctx, width, 1000, !!data, DEFAULT_THEME_COLORS, time);
            time += 1000 / 60;
        }
        assert.equal(ctx.globalAlpha, 1);
        return { rects: rects.slice(), lines: lines.slice() };
    };
}

test('the top of the displayed band reaches the last column and the cap outlasts its bar', () => {
    for (const width of [390, 1440]) {
        const draw = stage('bars', width);
        const data = new Uint8Array(1024);
        data.fill(255, Math.ceil(15700 * 2048 / 48000));
        const first = draw(data, 1);
        const [bar, cap] = draw(data, 40).rects;
        assert.ok(bar.x > width - 16 && bar.x + bar.w <= width);
        assert.ok(first.rects[0].h < bar.h * .1);
        const [falling, held] = draw(null, 10).rects;
        assert.ok(falling.h < bar.h * .35);
        assert.equal(held.y, cap.y);
        const last = draw(null, 10).rects.at(-1);
        assert.ok(last.h === 2 && last.y > held.y);
        assert.equal(draw(null, 27).rects.length, 0);
    }
});

test('a short spectrum pulse rises promptly and leaves room for the next beat', () => {
    for (const width of [390, 1440]) {
        const draw = stage('bars', width);
        const data = new Uint8Array(1024);
        draw(data, 30);
        const first = draw(data.fill(255), 1).rects[0].h;
        const peak = draw(data, 2).rects[0].h;
        const tail = draw(data.fill(0), 6).rects[0].h;
        assert.ok(first > 90 && first < 100);
        assert.ok(peak > 165 && peak < 175);
        assert.ok(tail > peak * .44 && tail < peak * .49);
    }
});

test('half volume keeps about two thirds of a mid-height bar and full volume restores it', () => {
    for (const width of [390, 1440]) {
        const draw = stage('bars', width);
        const data = new Uint8Array(1024);
        const full = draw(data.fill(128), 60, 1).rects[0].h;
        // Half gain lowers the analyser reading by 6 dB, about 22 byte steps.
        const half = draw(data.fill(106), 60, .5).rects[0].h;
        assert.ok(half / full > .65 && half / full < .70);
        assert.equal(draw(data.fill(0), 120, 0).rects.length, 0);
        assert.equal(draw(data.fill(128), 60, 1).rects[0].h, full);
    }
});

test('quiet bars accent pulses, settle on sustained notes and keep their pause decay', () => {
    for (const width of [390, 1440]) {
        const draw = stage('bars', width);
        const data = new Uint8Array(1024);
        const volume = .1, scale = .65 + .35 * volume;
        const low = draw(data.fill(40), 120, volume).rects[0].h;
        const pulse = draw(data.fill(90), 3, volume).rects[0].h;
        const settled = draw(data, 120, volume).rects[0].h;
        assert.ok(Math.abs(low - 200 * scale * 40 / 255) < .05);
        assert.ok(Math.abs(settled - 200 * scale * 90 / 255) < .05);
        assert.ok(pulse - low > (settled - low) * 1.1);
        const beat = draw(data.fill(150), 3, volume).rects[0].h;
        const { rects } = draw(null, 6);
        const tail = rects[0];
        const cap = rects.find(rect => rect.x === tail.x && rect.h === 2);
        assert.ok(Math.abs(tail.h / beat - Math.exp(-100 / 75)) < .001);
        assert.ok(Math.abs(cap.y - (1000 - beat - 3)) < .01);
        assert.equal(draw(null, 48).rects.length, 0);
    }
});

test('spectrum weights only audible input and preserves display limits across sample rates', () => {
    for (const rate of [32000, 44100, 48000, 96000]) {
        for (const [width, count] of [[390, 40], [1440, 88]]) {
            const draw = stage('bars', width, rate);
            const data = new Uint8Array(1024);
            data.fill(255, Math.ceil(16000 * 2048 / rate));
            assert.equal(draw(data, 20).rects.length, 0);
            const { rects } = draw(data.fill(100), 60);
            assert.equal(rects.length, 2 * count);
            assert.ok(Math.abs(rects[0].h - 200 * 100 / 255) < .01);
            assert.ok(rects[count - 1].h > 100 && rects[count - 1].h < 102);
            assert.ok(rects.every(r => r.x >= 0 && r.x + r.w <= width));
        }
    }
});

test('bass and sustained mids independently drive ribbons and silence flattens both', () => {
    for (const [layer, bin] of [1, 10].entries()) {
        const draw = stage('waves');
        const data = new Uint8Array(512);
        data[bin] = 255;
        const { lines } = draw(data, 40);
        assert.equal(lines.length, 3);
        assert.equal(lines.indexOf(Math.max(...lines)), layer);
        assert.ok(lines[layer] > 5 && lines.every((y, i) => i === layer || y === 0));
        assert.ok(draw(data.fill(0), 100).lines.every(y => y < .1));
    }
});

test('a bass hit rises over several frames while keeping a strong pulse', () => {
    const draw = stage('waves', 1440);
    const data = new Uint8Array(512);
    draw(data, 40);
    const first = draw(data.fill(255, 1, 4), 1).lines[0];
    const peak = draw(data, 7).lines[0];
    assert.ok(first > 20 && first < 55);
    assert.ok(peak > 100 && peak > 2 * first);
});

test('only rising highs trigger shimmer, not sustained tones, startup or resume', () => {
    for (const rate of [32000, 44100, 48000, 96000]) {
        const draw = stage('waves', 1440, rate);
        const data = new Uint8Array(512);
        const start = Math.ceil(4000 * 1024 / rate);
        assert.equal(draw(data.fill(180, start), 40).lines[2], 0);
        assert.equal(draw(data.fill(0), 2).lines[2], 0);
        const hit = draw(data.fill(180, start), 1);
        assert.ok(hit.lines[2] > 5 && hit.lines[2] < 16);
        assert.equal(hit.lines[0] + hit.lines[1], 0);
        const swell = draw(data, 8).lines[2];
        assert.ok(swell > 35 && swell > hit.lines[2] * 3);
        const tail = draw(data, 20).lines[2];
        assert.ok(tail > 3 && tail < swell);
        assert.ok(draw(data, 150).lines[2] < .01);
        draw(data.fill(0), 2);
        draw(null, 12);
        assert.ok(draw(data.fill(220, start), 1).lines[2] < .01);
    }
});

test('extra display frames preserve all three ribbon amplitudes and the beat of the high ribbon', () => {
    function pulse(hz, limit) {
        const clock = createVisualClock(), visuals = createMusicVisuals();
        const data = new Uint8Array(512), sum = [0, 0, 0], peaks = [];
        let layer, extent, count = 0;
        const ctx = {
            globalAlpha: 1, createLinearGradient: () => ({addColorStop() {}}),
            beginPath() { extent = 0; }, moveTo() {}, fill() {},
            lineTo(x, y) { extent = Math.max(extent, Math.abs(y - 720)); },
            stroke() { sum[layer++] += extent; }
        };
        for (let i = 0; i < 6 * hz; i++) {
            const now = i * 1000 / hz;
            if (clock.shouldSample(now)) {
                data.fill(180, 1, 4);
                data.fill(130, 5, 47);
                data.fill(now % 500 < 100 ? 120 : 0, 47, 299);
                visuals.sample('waves', 1440, data, 48000 / 1024, now);
            }
            if (!clock.shouldDraw(now, limit)) continue;
            layer = 0;
            visuals.draw(ctx, 1440, 1000, true, DEFAULT_THEME_COLORS, now);
            count++;
            const beat = Math.floor(now / 500);
            if (!peaks[beat] || extent > peaks[beat].extent) peaks[beat] = {extent, now};
        }
        return { means: sum.map(s => s / count), peaks: peaks.slice(2) };
    }
    const base = pulse(60, 180);
    for (const [hz, limit] of [[120, 120], [180, 180], [180, 120], [240, 180]]) {
        const result = pulse(hz, limit);
        result.means.forEach((mean, i) => assert.ok(Math.abs(mean / base.means[i] - 1) < .02, 'layer ' + i));
        result.peaks.forEach((peak, i) => assert.ok(Math.abs(peak.now - base.peaks[i].now) <= 20, 'beat ' + i));
    }
});
