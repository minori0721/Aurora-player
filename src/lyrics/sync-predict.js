import { peak } from './sync-score.js';

// K3: coefficients for word, line and post-pause curves at nine 10 ms lags.
// The second model also includes the same three curves for timbre transitions.
const weights = {
    M: [
        -0.09246, -0.11093, 0.13765, 0.28901, 0.3082, 0.28435, 0.2347, 0.19718, -0.0204, 0.19848, 0.162, 0.11552,
        0.07764, 0.05021, 0.02769, 0.00386, -0.00894, 0.02761, -0.04768, 0.08986, 0.19546, 0.23421, 0.23405,
        0.21033, 0.17676, 0.17306, 0.26971,
    ],
    S: [
        -0.0084, -0.02332, 0.07329, 0.10598, 0.11559, 0.11401, 0.10115, 0.08818, -0.02884, 0.15938, 0.13046,
        0.09729, 0.07147, 0.05337, 0.03997, 0.02845, 0.03146, 0.07434, -0.06633, 0.02709, 0.12842, 0.17512, 0.18785,
        0.18076, 0.16457, 0.1423, 0.1839, 0.01542, 0.22755, 0.38453, 0.29974, 0.19211, 0.12939, 0.10456, 0.08684,
        -0.02931, 0.0477, 0.02568, 0.00131, -0.01612, -0.02804, -0.03704, -0.04666, -0.06143, -0.07102, 0.11146,
        0.12933, 0.08188, 0.03766, 0.0008, -0.02822, -0.03221, 0.05658, 0.26072,
    ],
};
const delays = [-12, -4, 2, 6, 9, 12, 16, 22, 30];
const zeros = (n) => new Float32Array(n);
function norm(x) {
    let s = 0,
        q = 0;
    for (const v of x) {
        s += v;
        q += v * v;
    }
    const m = s / x.length,
        d = Math.sqrt(Math.max(0, q / x.length - m * m)) + 0.00001;
    return Float32Array.from(x, (v) => (v - m) / d);
}

export function predict(a, extra) {
    const y = zeros(601),
        w = extra ? weights.S : weights.M;
    let h = 0;
    for (const s of extra ? [a, extra] : [a]) {
        for (const x of [s.words, s.lines, s.attacks]) {
            for (const d of delays) {
                const m = w[h++];
                for (let i = 0; i < 601; i++) y[i] += m * x[Math.min(600, Math.max(0, i + d))];
            }
        }
    }
    return norm(y);
}
export function compare(x, y) {
    const kx = peak(x),
        ky = peak(y);
    const joint = x.map((v, i) => v + y[i]);
    const k = peak(joint),
        ms = (k - 300) * 10;
    let alt = -Infinity;
    for (let j = 0; j <= 600; j++) if (Math.abs(j - k) > 18 && joint[j] > alt) alt = joint[j];
    return {
        ms,
        top: joint[k],
        min: Math.min(x[k], y[k]),
        gap: joint[k] - alt,
        apart: Math.max(Math.abs(kx - k), Math.abs(ky - k)),
        loss: Math.max(x[kx] - x[k], y[ky] - y[k]),
    };
}

export function margin(x, k) {
    let alt = -1e9;
    for (let i = 0; i < x.length; i++) if (Math.abs(i - k) > 18) alt = Math.max(alt, x[i]);
    return x[k] - alt;
}
