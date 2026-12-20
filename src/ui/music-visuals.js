import { parseThemeColor } from './theme.js';

const TAU = Math.PI * 2;
const clamp = x => Math.max(0, Math.min(1, x));
const follow = (x, target, dt, attack, release) =>
    x + (target - x) * (1 - Math.exp(-dt / (target > x ? attack : release)));

function updateRibbons(bands, data, previous, binHz, dt) {
    let bass = 0, sustained = 0, attack = 0;
    if (data) {
        const low = Math.max(2, Math.ceil(180 / binHz));
        const mid = Math.ceil(200 / binHz), midEnd = Math.ceil(3200 / binHz);
        const high = Math.ceil(2200 / binHz), highEnd = Math.min(data.length, Math.ceil(14000 / binHz));
        for (let i = 1; i < low; i++) bass += data[i] ** 2;
        // Shared energy across frames follows sustained notes; positive flux follows attacks.
        for (let i = mid; i < midEnd; i++) sustained += Math.min(previous[i], data[i]) ** 2;
        for (let i = high; i < highEnd; i++) attack += Math.max(0, data[i] - previous[i]) ** 2;
        bass = Math.sqrt(bass / (low - 1)) / 255;
        sustained = Math.sqrt(sustained / (midEnd - mid)) / 255;
        attack = clamp(Math.sqrt(attack / (highEnd - high)) / 64);
        previous.set(data);
    }
    bands[0] = follow(bands[0], bass, dt, .045, .15);
    bands[1] = follow(bands[1], sustained, dt, .09, data ? .27 : .155);
    bands[2] = follow(bands[2], attack, dt, .065, .18);
}

function spectrum(count, bins, binHz) {
    const levels = new Float32Array(count);
    const baseline = new Float32Array(count);
    const peaks = new Float32Array(count);
    const ages = new Float32Array(count);
    const positions = [0, .1, .25, .5, .75, .9, 1];
    const frequencies = [30, 120, 350, 1500, 5000, 10000, 16000];
    const edges = Float64Array.from({ length: count + 1 }, (_, i) => {
        const p = i / count;
        const k = positions.findIndex((x, j) => j && p <= x);
        const t = (p - positions[k - 1]) / (positions[k] - positions[k - 1]);
        const hz = frequencies[k - 1] * (frequencies[k] / frequencies[k - 1]) ** t;
        return Math.min(bins, hz / binHz);
    });
    // The analyser maps a 70 dB span to bytes.
    const boost = Float32Array.from({ length: count }, (_, i) => {
        const hz = Math.sqrt(edges[i] * edges[i + 1]) * binHz;
        const octave = Math.log2(hz / 1000);
        return Math.max(0, octave + 1, 2 * octave) * 255 / 70;
    });
    return { count, bins, binHz, levels, baseline, peaks, ages, edges, boost, energy: new Float32Array(count) };
}

function barEnergy(data, lo, hi, boost) {
    if (!data || hi <= lo) return 0;
    // Narrow bass columns share bins. Weight each bin by its overlap with the column.
    let sum = 0;
    for (let i = Math.floor(lo); i < hi; i++) {
        if (!data[i]) continue;
        const value = Math.min(255, data[i] + boost);
        sum += value * value * (Math.min(hi, i + 1) - Math.max(lo, i));
    }
    return Math.sqrt(sum / (hi - lo)) / 255;
}

function drawBars(ctx, w, h, playing, bars, dt, gain) {
    const { count, levels, baseline, peaks, ages, energy, contrast } = bars;
    const pitch = w / count, width = Math.max(1, Math.floor(pitch * .76));
    const height = Math.min(200, h * .24);
    // Track the startup fade directly, then expand movement around each bar's slow average.
    const mix = gain < 1 ? 1 : 1 - Math.exp(-dt / .24);
    const decay = playing ? 1 : Math.exp(-dt / .075);
    ctx.fillStyle = 'rgba(255,255,255,.30)';
    for (let i = 0; i < count; i++) {
        const envelope = playing ? follow(levels[i], energy[i] * gain, dt, .026, .130) : levels[i] * decay;
        levels[i] = envelope;
        if (playing) baseline[i] += (envelope - baseline[i]) * mix;
        else baseline[i] *= decay;
        const level = clamp(envelope + contrast * (envelope - baseline[i]));
        if (level >= peaks[i]) {
            peaks[i] = level;
            ages[i] = 0;
        } else {
            // Hold briefly, then integrate gravity independent of display refresh rate.
            const t = Math.max(0, ages[i] - .18);
            ages[i] += dt;
            const next = Math.max(0, ages[i] - .18);
            peaks[i] = Math.max(level, peaks[i] - 1.85 * (next * next - t * t));
        }
        const y = level * height;
        if (y >= .5) ctx.fillRect(Math.round((i + .5) * pitch - width / 2), h - y, width, y);
    }
    ctx.fillStyle = 'rgba(255,255,255,.68)';
    for (let i = 0; i < count; i++) {
        const y = peaks[i] * height;
        if (y >= 1) ctx.fillRect(Math.round((i + .5) * pitch - width / 2), h - y - 3, width, 2);
    }
}

function ribbonPaint(ctx, w, colors) {
    return [0, 1, 2].map(i => {
        const color = parseThemeColor(colors[i]).map(v => Math.round(160 + v * .37));
        const gradient = ctx.createLinearGradient(0, 0, w, 0);
        gradient.addColorStop(0, 'rgba(255,255,255,.28)');
        gradient.addColorStop(.32, 'white');
        gradient.addColorStop(.68, 'rgb(' + color.join(',') + ')');
        gradient.addColorStop(1, 'rgba(255,255,255,.35)');
        return gradient;
    });
}

function drawRibbon(ctx, w, h, layer, phase, amplitude, opacity, paint) {
    const steps = Math.ceil(w / 18) + 24;
    const base = h * .72;
    const scale = amplitude * Math.min(h * .16, w * .18, 150);
    const cycles = TAU * (1.12 + layer * .49);
    const speed = phase + layer * 2.1;
    const detail = layer === 2 ? .22 + amplitude * .24 : .22;
    const alpha = ctx.globalAlpha;
    ctx.beginPath();
    for (let i = 0; i <= steps; i++) {
        const x = i / steps;
        const y = base + scale * ((1 - detail) * Math.sin(cycles * x + speed)
            + detail * Math.sin(2.3 * cycles * x - speed * .68));
        if (i === 0) ctx.moveTo(0, y);
        else ctx.lineTo(x * w, y);
    }
    ctx.strokeStyle = ctx.fillStyle = paint;
    ctx.lineWidth = 1.8 - layer * .35;
    ctx.globalAlpha = opacity * .64;
    ctx.stroke();
    // A second, phase-shifted edge folds the ribbon back into the main curve.
    for (let i = steps; i >= 0; i--) {
        const x = i / steps;
        ctx.lineTo(x * w, base + scale * ((1 - detail) * Math.sin(cycles * x + speed + .55)
            + detail * Math.sin(2.3 * cycles * x - speed * .68 + .3)));
    }
    ctx.globalAlpha = opacity * .17;
    ctx.fill();
    ctx.globalAlpha = alpha;
}

export function createMusicVisuals() {
    let mode, last, stoppedAt, bars, paint, paintWidth, palette;
    let gain = 0, opacity = 0, shimmer = 0, previous;
    const bands = new Float32Array(3), from = new Float64Array(3), phases = new Float64Array(3);
    let sampledAt;
    function reset() {
        mode = last = stoppedAt = bars = paint = palette = undefined;
        gain = opacity = shimmer = 0;
        previous = sampledAt = undefined;
        phases.fill(0);
        bands.fill(0);
    }
    function sample(effect, w, data, binHz, now, volume = 1) {
        if (mode !== effect) reset();
        mode = effect;
        if (mode === 'bars') {
            const count = w < 600 ? 40 : 88;
            if (count !== bars?.count || binHz !== bars.binHz || data.length !== bars.bins) {
                bars = spectrum(count, data.length, binHz);
            }
            // FFT values already reflect volume in dB. Add a mild linear response to the slider.
            const scale = .65 + .35 * volume;
            bars.contrast = .45 * (1 - volume);
            for (let i = 0; i < count; i++) {
                bars.energy[i] = scale * barEnergy(data, bars.edges[i], bars.edges[i + 1], bars.boost[i]);
            }
            return;
        }
        const dt = sampledAt === undefined ? 1 / 60 : Math.min(.08, (now - sampledAt) / 1000);
        sampledAt = now;
        from[0] = bands[0];
        from[1] = bands[1];
        from[2] = shimmer;
        previous ??= data.slice();
        updateRibbons(bands, data, previous, binHz, dt);
        shimmer = follow(shimmer, bands[2], dt, .16, .26);
    }
    function draw(ctx, w, h, playing, colors, now) {
        const dt = last === undefined ? 1 / 60 : Math.min(.08, (now - last) / 1000);
        last = now;
        if (playing) stoppedAt = undefined;
        else {
            stoppedAt ??= now;
            if (now - stoppedAt >= (mode === 'bars' ? 920 : 800)) {
                reset();
                return;
            }
        }
        gain = clamp(gain + dt * (playing ? 1 : -1) / (mode === 'bars' ? .28 : .5));
        if (mode === 'bars') {
            drawBars(ctx, w, h, playing, bars, dt, gain);
            return;
        }
        if (!paint || paintWidth !== w || palette !== colors) {
            paint = ribbonPaint(ctx, w, colors);
            paintWidth = w;
            palette = colors;
        }
        if (!playing) {
            previous = sampledAt = undefined;
            updateRibbons(bands, null, null, 0, dt);
            shimmer = follow(shimmer, bands[2], dt, .16, .26);
        }
        // Blend only the display values. The next onset always uses real samples.
        const mix = playing ? clamp(((now - sampledAt) / 1000 + dt) * 60) : 1;
        const bass = from[0] + (bands[0] - from[0]) * mix;
        const mid = from[1] + (bands[1] - from[1]) * mix;
        const high = from[2] + (shimmer - from[2]) * mix;
        phases[0] += dt * (.46 + bass * 1.65);
        phases[1] -= dt * (.42 + mid * 1.12);
        phases[2] += dt * (.78 + high * 1.5);
        const max = Math.max(bass, mid, high);
        opacity = follow(opacity, playing ? Math.min(1, max * 6) : 0, dt, .14, .23);
        for (let i = 0; i < 2; i++) {
            const level = i === 0 ? bass : mid;
            drawRibbon(ctx, w, h, i, phases[i], level * 1.12 * gain, opacity * clamp(level * 12), paint[i]);
        }
        const amplitude = 1.15 * (1 - Math.exp(-3.3 * high));
        drawRibbon(ctx, w, h, 2, phases[2], amplitude * gain, opacity * clamp(high * 12), paint[2]);
    }
    return { sample, draw, reset, active: effect => mode === effect };
}
