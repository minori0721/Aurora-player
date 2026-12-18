import { lineModel, onsetModel } from './sync-model.js';
import { compare, margin, predict } from './sync-predict.js';
import { peak, scoreSignal } from './sync-score.js';

const average = values => values.reduce((sum, v) => sum + v, 0) / values.length;
const clamp = (value, limit) => Math.max(-limit, Math.min(limit, value));

function accepts(features, model) {
    const logits = model.weights[0].slice();
    for (let i = 0; i < features.length; i++) {
        const x = clamp((features[i] - model.mean[i]) / model.scale[i], 4);
        for (let j = 0; j < logits.length; j++) logits[j] += model.weights[i + 1][j] * x;
    }
    return Math.exp(logits[0]) / logits.reduce((sum, v) => sum + Math.exp(v), 0) >= model.cutoff;
}

function nearby(curve, at, radius) {
    let best = -Infinity;
    for (let j = Math.max(0, at - radius); j <= Math.min(600, at + radius); j++) best = Math.max(best, curve[j]);
    return best;
}

// The models share the same first 21 peak features and 7 alternate-line features.
function peakFeatures(scores, curves, q, k) {
    const [a, b] = curves, peaks = curves.map(peak);
    const near = curves.map(x => nearby(x, k, 7)), zero = curves.map(x => nearby(x, 300, 12));
    const shape = curves.map(x => x[k] - .5 * (x[k - 18] + x[k + 18]));
    const words = scores.map(s => s.words[k + 9]), lines = scores.map(s => s.lines[k + 9]);
    const attacks = scores.map(s => s.attacks[k + 9]);
    let alternative = -Infinity;
    for (let j = 0; j <= 600; j++) if (Math.abs(j - k) > 18) alternative = Math.max(alternative, a[j] + b[j]);
    return [
        q.top, q.min, q.top - alternative, q.loss, Math.min(q.apart, 60), Math.min(60, Math.abs(peaks[0] - peaks[1])),
        Math.min(...near), near[0] + near[1] - a[peaks[0]] - b[peaks[1]],
        Math.min(...words), average(words), Math.min(...lines), average(lines),
        Math.min(...attacks), average(attacks), Math.min(...shape), average(shape),
        q.top - zero[0] - zero[1], Math.min(a[k] - zero[0], b[k] - zero[1]),
        Math.min(a[peaks[1]], b[peaks[0]]), Math.min(margin(a, k), margin(b, k)),
        Math.min(15, (Math.abs(q.ms) - 300) / 50),
    ];
}

function groupStarts(cues, origin, length) {
    const groups = new Map();
    let line = 0;
    for (const t of cues.starts) {
        if (t <= origin + 320 || t >= origin + length - 320) continue;
        while (line + 1 < cues.lines.length && cues.lines[line + 1][0] <= t * 10 + 5) line++;
        if (!groups.has(line)) groups.set(line, []);
        groups.get(line).push(t);
    }
    return groups;
}

function alternatingLines(signal, cues, origin, groups) {
    const parts = [{ starts: [], lines: [] }, { starts: [], lines: [] }];
    for (const [line, words] of groups) {
        const part = parts[line % 2];
        part.starts.push(...words);
        part.lines.push(cues.lines[line]);
    }
    return parts.map(part => {
        const score = scoreSignal(signal, part, origin, 6);
        return score && predict(score);
    });
}

// Estimate on odd lines and check on even lines, then swap.
function lineFeatures(parts, k) {
    const scores = [], losses = [], support = [], distances = [];
    for (const i of [0, 1]) {
        const at = 300 + compare(parts[0][i], parts[1][i]).ms / 10;
        distances.push(Math.abs(at - k));
        for (const pair of parts) {
            const other = pair[1 - i], best = peak(other), value = nearby(other, at, 5);
            scores.push(value);
            losses.push(Math.min(5, other[best] - value));
            support.push(Number(Math.abs(best - at) <= 12));
        }
    }
    return [
        Math.min(...scores), average(scores), average(losses), Math.max(...losses), average(support),
        Math.min(40, Math.max(...distances)), distances.filter(d => d <= 10).length,
    ];
}

// Compare real onsets with 32 deterministic within-line perturbations, keeping both endpoints fixed.
function onsetFeatures(curve, origin, groups, k) {
    const shift = k - 300 + 9 - origin, controls = new Float64Array(32);
    let seed = 38401;
    const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
    const hit = p => curve[p - 2] * .25 + curve[p] * .5 + curve[p + 2] * .25;
    const wins = [];
    let total = 0, count = 0;
    for (const times of groups.values()) {
        if (times.length < 3) continue;
        const left = times[0], right = times[times.length - 1], span = right - left || 1;
        let real = 0, beat = 0;
        for (let i = 1; i < times.length - 1; i++) real += hit(times[i] + shift);
        total += real;
        count += times.length - 2;
        for (let j = 0; j < controls.length; j++) {
            let value = 0;
            const rotate = 1 + Math.floor(random() * (times.length - 2));
            for (let i = 1; i < times.length - 1; i++) {
                const other = times[(i + rotate) % (times.length - 1)];
                const fake = j % 2 ? left + (other - left + times[i] - left) % span
                    : times[i] + Math.round((random() - .5) * 46);
                value += hit(Math.max(left, Math.min(right, fake)) + shift);
            }
            controls[j] += value;
            if (real > value) beat++;
        }
        wins.push(beat / controls.length);
    }
    if (count < 5) return null;
    const mean = average(controls), sd = Math.sqrt(average(controls.map(v => (v - mean) ** 2)));
    return [
        clamp((total - mean) / (sd + .05), 6), (total - mean) / Math.sqrt(count),
        average(wins), controls.filter(v => total > v).length / controls.length,
    ];
}

export function corroborate(signals, cues, origins, scores, curves, q) {
    const k = 300 + q.ms / 10;
    const groups = signals.map((s, i) => groupStarts(cues, origins[i], s.f.length));
    const parts = signals.map((s, i) => alternatingLines(s, cues, origins[i], groups[i]));
    if (parts.some(pair => pair.some(x => !x))) return false;
    const features = [...peakFeatures(scores, curves, q, k), ...lineFeatures(parts, k)];
    if (!accepts(features, lineModel)) return false;

    const onsets = signals.map((s, i) => onsetFeatures(s.f, origins[i], groups[i], k));
    if (onsets.some(x => !x)) return false;
    for (let j = 0; j < onsets[0].length; j++) {
        const values = onsets.map(x => x[j]);
        features.push(average(values), Math.min(...values));
    }
    return accepts(features, onsetModel);
}
