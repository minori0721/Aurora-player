import { prepareSignal, scoreSignal, segmentScore, confirmedOffset, peak } from './sync-score.js';
import { signals, norm as standardize } from './sync-signals.js';
import { predict, compare, margin } from './sync-predict.js';
import { corroborate } from './sync-rescue.js';

const zeros = (n) => new Float32Array(n);

function decide(q, level) {
    if (!q || Math.abs(q.ms) < 300 || Math.abs(q.ms) > 2900) return null;
    const { min, top, gap, apart, loss } = q;
    if (
        min >= 1.45 + 0.2 * level &&
        top >= 4.2 + 0.45 * level &&
        gap >= 0.5 + 0.35 * level &&
        apart <= 12 - level &&
        loss <= 1 - 0.1 * level
    )
        return q.ms;
    return null;
}

const ms = (i) => (i - 309) * 10;
function prepare(a) {
    if (!a) return null;
    const raw = a.words.map((v, i) => v + 0.7 * a.lines[i]);
    const reinforced = raw.map((v, i) => v + 0.45 * a.attacks[i]);
    const at = peak(reinforced);
    const strongShift = a.hard && Math.abs(ms(a.best)) >= 250;
    return { ...a, strongShift, at, raw, reinforced };
}
function judge(a, b) {
    if (!a.strongShift) return null;
    const direct = b.hard && confirmedOffset(a, b);
    if (direct) return direct;
    const raw = a.raw.map((v, i) => v + b.raw[i]);
    const reinforced = a.reinforced.map((v, i) => v + b.reinforced[i]);
    const k = peak(raw),
        j = peak(reinforced);
    const accepted = () => {
        if (Math.abs(ms(k)) < 250 || Math.abs(ms(k)) > 3000) return false;
        if (Math.abs(k - j) > 6 || Math.abs(a.at - b.at) > 12) return false;
        for (const s of [a, b]) if (s.reinforced[s.at] - s.reinforced[j] > 0.6) return false;
        for (const name of ['words', 'attacks']) {
            if (Math.min(a[name][k], b[name][k]) < 1.5 || a[name][k] + b[name][k] < 4) return false;
        }
        for (let i = 0; i < raw.length; i++) if (Math.abs(i - k) > 18 && raw[k] - raw[i] < 1.5) return false;
        return true;
    };
    const candidate = accepted() ? ms(k) : null;
    // A correction rescued by fusion also needs to survive removal of the post-pause cue.
    const stable =
        candidate &&
        Math.abs(candidate) >= 400 &&
        [a, b].every((s) => {
            const own = peak(s.raw);
            if (Math.abs(own - k) > 10) return false;
            for (let i = 0; i < s.raw.length; i++)
                if (Math.abs(i - k) > 18 && s.raw[own] - s.raw[i] < 0.5) return false;
            return true;
        });
    return stable ? candidate : null;
}
function normalize(x) {
    let s = 0,
        q = 0;
    for (let i = 0; i < x.length; i++) {
        s += x[i];
        q += x[i] * x[i];
    }
    const m = s / x.length,
        d = 1 / (1e-7 + Math.sqrt(Math.max(0, q / x.length - m * m)));
    for (let i = 0; i < x.length; i++) x[i] = (x[i] - m) * d;
    return x;
}
function smooth(x, r) {
    const n = x.length,
        y = zeros(n);
    let total = 0;
    for (let i = -r; i < n; i++) {
        if (i + r < n) total += x[i + r];
        if (i > r) total -= x[i - r - 1];
        if (i >= 0) y[i] = total / (Math.min(n - 1, i + r) - Math.max(0, i - r) + 1);
    }
    return y;
}

function timbre(f, c, t) {
    const bands = f.slice(-6).map((x) => normalize(smooth(x, 2)));
    const n = f[0].length,
        shape = zeros(n);
    for (let i = 0; i < n; i++) shape[i] = bands[1][i] + bands[2][i] + bands[3][i] - bands[5][i] * 0.8;
    const energy = smooth(shape, 3),
        onset = zeros(n);
    for (let i = 12; i < n - 12; i++) {
        const rise = energy[i + 4] - energy[i - 4];

        let v = 0,
            q = 0;
        for (const b of bands) {
            const d = b[i + 3] - b[i - 3];
            v += d;
            q += d * d;
        }
        // Ignore common-mode broadband changes, retain timbre transitions.
        onset[i] = Math.sqrt(Math.max(0, q - (v * v) / 6)) + 0.35 * Math.max(0, rise);
    }
    return segmentScore([onset, energy, f[2]], c, t);
}
function blocks(f, c, t, k, support = false) {
    const parts = [];
    for (const j of [0, 1]) {
        const l = t + (j ? 1497 : 0),
            r = l + 1497;
        const starts = c.starts.filter((x) => x >= l && x < r);
        const lines = c.lines.map(([x, y]) => [Math.max(x, l * 10), Math.min(y, r * 10)]).filter(([x, y]) => y > x);
        const s = segmentScore(f, { starts, lines }, t, support ? 8 : 9);
        if (!s) continue;
        const x = predict(s);
        if (support) {
            const here = Math.max(...x.subarray(k - 7, k + 8));
            parts.push(here - Math.max(1.15, x[peak(x)] - 1.35));
        } else parts.push(Math.abs(peak(x) - k));
    }
    return parts;
}

// Separate competing offsets from the shoulders of the same peak (180 ms).
function candidates(curve) {
    const remaining = curve.slice(), result = [];
    for (let i = 0; i < 3; i++) {
        const k = peak(remaining);
        result.push(k);
        remaining.fill(-Infinity, Math.max(0, k - 18), k + 19);
    }
    return result;
}

// Store a zero only for a unique near-zero peak corroborated in both halves.
export function inspectFirst(f, c, t, early = true) {
    const a = prepare(segmentScore(f, c, t));
    if (!a) return {};
    const x = predict(a),
        k = peak(x),
        mag = Math.abs(k - 300),
        gap = margin(x, k);
    const original = a.strongShift
        ? mag >= 21 && x[k] >= 2.5
        : mag >= 25 &&
          mag <= 209 &&
          x[k] >= 3.75 &&
          Math.min(Math.abs(k + 9 - a.best), Math.abs(k + 9 - a.at)) <= 10 &&
          gap >= 1;
    const ask = original || (mag >= 30 && mag <= 270 && x[k] >= 3.25 && gap >= 0.95);
    if (ask) return { ask, original };
    if (early && mag <= 6 && x[k] >= 3.5 && gap >= 1.25 && blocks(f, c, t, 300).filter((d) => d <= 10).length === 2)
        return { normal: true };
    if (mag <= 20 && gap <= .65 && x[k] >= 2.7 && candidates(x).some(i =>
        Math.abs(i - 300) >= 40 && Math.abs(i - 300) <= 265 && x[i] >= Math.max(2.7, x[k] - .65)))
        return { ask: true, alternate: true };
    return {};
}

function dynamicGate(q, word) {
    const mag = Math.abs(q.ms);
    if (mag < 300 || mag > 2700) return false;
    const b = 0.25 + 0.65 * Math.max(0, Math.min(1, (mag - 350) / 850));
    return (
        q.top >= 6.3 - 1.8 * b &&
        q.min >= 2.45 - 0.95 * b &&
        q.gap >= 1.6 - 1.15 * b &&
        q.loss <= 0.55 + 0.62 * b &&
        q.apart <= 7 + 6 * b &&
        word >= 1.3 - 1.1 * b
    );
}

export function assessPair(chunks, c, origins, first) {
    const prepared = chunks.map(prepareSignal);
    const scores = prepared.map((f, i) => prepare(scoreSignal(f, c, origins[i])));
    if (scores.some((s) => !s)) return {};
    const [a, b] = scores;
    const curves = scores.map((s) => predict(s)),
        q = compare(...curves),
        k = 300 + q.ms / 10;
    // Check distant alternatives on the same PCM, without requesting more audio.
    const alternatives = new Map();
    function remote(shift) {
        if (!alternatives.has(shift))
            alternatives.set(
                shift,
                prepared.map((f, i) => prepare(scoreSignal(f, c, origins[i] + shift))),
            );
        return alternatives.get(shift);
    }
    const shifts = [-600, 600, -1200, 1200];
    function wide(offset) {
        const at = 309 + offset / 10,
            near = a.reinforced[at] + b.reinforced[at];
        for (const shift of shifts) {
            const [x, y] = remote(shift);
            if (!x || !y) continue;
            const total = x.reinforced.map((v, i) => v + y.reinforced[i]),
                p = peak(total);
            if (
                Math.abs(p - at - shift) >= 20 &&
                total[p] >= near - 1.5 &&
                Math.min(x.reinforced[p], y.reinforced[p]) >= 2
            )
                return false;
        }
        return true;
    }
    let peakLead;
    function lead() {
        if (peakLead !== undefined) return peakLead;
        let far = 0;
        for (const shift of shifts) {
            const other = remote(shift);
            if (other.some((s) => !s)) continue;
            const p = compare(...other.map((s) => predict(s)));
            if (Math.abs(p.ms - shift * 10 - q.ms) >= 200) far = Math.max(far, p.top);
        }
        peakLead = q.top - far;
        return peakLead;
    }
    function accepted(p, requireWords) {
        if (Math.abs(p.ms) > 2000 || !decide(p, a.strongShift ? 3 : 4)) return false;
        const at = 309 + p.ms / 10,
            u = a.words[at],
            v = b.words[at];
        return (!requireWords || (Math.min(u, v) >= 1.5 && u + v >= 4)) && wide(p.ms);
    }
    const stable = () => chunks.flatMap((f, i) => blocks(f, c, origins[i], k)).filter((d) => d <= 10).length >= 3;
    const mag = Math.abs(q.ms);
    function highConfidence() {
        if (first.original) {
            const candidate = judge(a, b);
            if (candidate && wide(candidate)) return candidate;
            if (accepted(q, false)) return q.ms;
            const shape = compare(...chunks.map((f, i) => predict(scores[i], timbre(f, c, origins[i]))));
            if (accepted(shape, true)) return shape.ms;
            const sides = chunks.map((f, i) => signals(f, c, origins[i]));
            const vote = compare(...sides.map((s, i) => standardize(curves[i].map((v, j) => v + 0.55 * s.votes[j]))));
            if (accepted(vote, true)) return vote.ms;
            if (
                mag >= 300 &&
                mag <= 2000 &&
                q.top >= 6 &&
                q.gap >= 1.5 &&
                q.min >= 2.2 &&
                q.apart <= 9 &&
                q.loss <= 0.7
            ) {
                const distance = (name) => Math.abs(peak(sides[0][name].map((x, i) => x + sides[1][name][i])) - k);
                if (
                    distance('combined') <= 6 &&
                    Math.min(distance('votes'), distance('median')) <= 8 &&
                    (wide(q.ms) || lead() >= 1.5) &&
                    stable()
                )
                    return q.ms;
            }
        }
        if (dynamicGate(q, Math.min(a.words[k + 9], b.words[k + 9])) &&
            lead() >= (mag > 2000 ? 2 : 1.5) && stable()) return q.ms;

        // H12 only reconsiders a rejected pair. A stronger distant peak vetoes the correction.
        if (mag < 300 || mag > 2700) return null;
        return corroborate(prepared, c, origins, scores, curves, q) && lead() >= 0 ? q.ms : null;
    }

    const ms = !first.alternate && highConfidence();
    if (ms) return { ms };
    // A runner-up can justify a prompt, never an automatic edit.
    if (mag < 350 || mag > 2650 || q.top < 5.15 || q.min < 2 || q.gap < 1 || q.loss > 1.2) return {};
    if (!curves.every(x => candidates(x).some(i => Math.abs(i - k) <= 8)) || lead() < .8) return {};
    const support = chunks.flatMap((f, i) => blocks(f, c, origins[i], k, true));
    if (support.length !== 4 || Math.min(...support) <= -2 || support.filter(x => x >= 0).length < 3) return {};
    return { ms: q.ms, suggestion: true };
}

export function confirmPair(chunks, cues, origins, original) {
    const result = assessPair(chunks, cues, origins, { original });
    return result.suggestion ? null : result.ms ?? null;
}
