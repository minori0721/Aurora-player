// Independent check of vocal activity, attack votes and their agreement across thirds.
const vec = (n) => new Float32Array(n);
export function norm(x) {
    let s = 0,
        q = 0;
    for (let i = 0; i < x.length; i++) {
        s += x[i];
        q += x[i] * x[i];
    }
    const m = s / x.length,
        d = 1 / Math.sqrt(1e-6 + Math.max(0, q / x.length - m * m));
    for (let i = 0; i < x.length; i++) x[i] = (x[i] - m) * d;
    return x;
}
function smooth(x, r) {
    let s = 0;
    const v = vec(x.length);
    for (let i = -r; i < x.length; i++) {
        if (i + r < x.length) s += x[i + r];
        if (i > r) s -= x[i - r - 1];
        if (i >= 0) v[i] = s / (2 * r + 1);
    }
    return v;
}
function prefix(x, squared = false) {
    const v = new Float64Array(x.length + 1);
    for (let i = 0; i < x.length; i++) v[i + 1] = v[i] + (squared ? x[i] * x[i] : x[i]);
    return v;
}
export function signals(f, c, t, span = 300) {
    const bands = f.slice(-6).map((x) => norm(smooth(x, 2))),
        n = f[0].length;
    const bal = norm(smooth(f[2], 4)),
        h = norm(smooth(f[1], 4)),
        flux = norm(smooth(f[0], 2));
    const voice = vec(n),
        attack = vec(n);
    for (let i = 4; i < n - 4; i++) {
        let v = 0,
            q = 0;
        for (const b of bands) {
            const d = b[i + 3] - b[i - 3];
            v += d;
            q += d * d;
        }
        const e = bands[1][i] + bands[2][i] + bands[3][i] - 0.6 * bands[5][i];
        voice[i] = Math.tanh(0.48 * bal[i] + 0.24 * e + 0.35 * h[i]);
        attack[i] = Math.sqrt(Math.max(0, q - (v * v) / 6)) + 0.7 * flux[i];
    }
    const V = norm(smooth(voice, 5)),
        T = norm(smooth(attack, 2)),
        sal = vec(n);
    for (let i = 9; i < n - 9; i++) sal[i] = T[i] + 0.65 * (V[i + 8] - V[i - 7]) + 0.25 * V[i + 7];
    norm(sal);
    const count = span * 2 + 1,
        edge = span + 14,
        hi = n - edge;
    const starts = c.starts.map((x) => x - t).filter((x) => x > edge && x < hi);
    const B = vec(count),
        C = vec(count),
        D = vec(count),
        E = vec(count);
    // Normalized overlap of vocal activity with the voiced intervals.
    const len = hi - edge;

    const P = prefix(V),
        Q = prefix(V, true),
        iv = [];
    for (const [l, r] of c.lines) {
        const x = Math.max(edge, Math.round(l / 10) - t),
            y = Math.min(hi, Math.round(r / 10) - t);
        if (x >= y) continue;
        const prev = iv.at(-1);
        if (prev && x <= prev[1] + 3) prev[1] = Math.max(prev[1], y);
        else iv.push([x, y]);
    }
    const on = iv.reduce((s, [l, r]) => s + r - l, 0);
    if (on > 0 && on < len)
        for (let j = 0; j < count; j++) {
            const a = j - span - 3;
            let v = 0;
            for (const [l, r] of iv) v += P[r + a] - P[l + a];
            const sum = P[hi + a] - P[edge + a],
                sq = Q[hi + a] - Q[edge + a];
            B[j] =
                (v - (on / len) * sum) /
                Math.sqrt(Math.max(0.00001, (sq - (sum * sum) / len) * on * (1 - on / len)));
        }
    norm(B);
    // Peak time vote and adaptive coincidence matching. Midpoint of FFT window: ~3 frames.
    const peaks = [];
    for (let i = 10; i < n - 10; i++) {
        if (sal[i] < 0.45 || sal[i] <= sal[i - 1] || sal[i] < sal[i + 1]) continue;
        if (peaks.length && i - peaks.at(-1) < 8) {
            if (sal[i] > sal[peaks.at(-1)]) peaks[peaks.length - 1] = i;
        } else peaks.push(i);
    }
    const groups = [vec(count), vec(count), vec(count)];
    for (let i = 0; i < starts.length; i++) {
        const x = starts[i],
            gap = x - (starts[i - 1] ?? -999);
        const rad = Math.min(10, Math.floor(Math.min(gap, (starts[i + 1] ?? 99999) - x) / 2));
        const weight = gap >= 45 ? 1.6 : 1;
        const g = groups[Math.min(2, Math.floor((3 * (x - edge)) / len))];
        for (let j = 0; j < count; j++) {
            const k = x + j - span;
            g[j] += weight * (Math.max(-1, Math.min(2.5, sal[k])) + 0.45 * (V[k + 7] - V[k - 8]));
        }
        for (let p = 0; p < peaks.length; p++) {
            const u = peaks[p],
                j = u - x + span;
            if (j < 0) continue;
            if (j >= count) break;
            D[j] += weight * Math.min(3, sal[u]);

            const width = Math.min(
                rad,
                Math.floor(Math.min(u - (peaks[p - 1] ?? -999), (peaks[p + 1] ?? 99999) - u) / 2),
            );
            for (let a = 1 - width; a < width; a++)
                if (j + a >= 0 && j + a < count) C[j + a] += weight * (1 - Math.abs(a) / width);
        }
    }
    norm(C);
    const votes = norm(smooth(smooth(D, 4), 3));

    const [x, y, z] = groups.map(norm);
    for (let j = 0; j < count; j++)
        E[j] = x[j] + y[j] + z[j] - Math.max(x[j], y[j], z[j]) - Math.min(x[j], y[j], z[j]);
    norm(E);
    const F = norm(B.map((b, j) => 0.65 * b + 0.45 * C[j] + 0.45 * votes[j] + E[j]));
    return { votes, median: E, combined: F };
}
