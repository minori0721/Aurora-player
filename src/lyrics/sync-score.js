// One feature frame per 10 ms. Search +/-3 seconds around the observed word starts.
function stats(a) {
    let sum = 0, square = 0;
    for (let i = 0; i < a.length; i++) { sum += a[i]; square += a[i] * a[i]; }
    const mean = sum / a.length;
    return { mean, sd: Math.sqrt(Math.max(0, square / a.length - mean * mean)) + 1e-8 };
}
function normalize(a) {
    const { mean, sd } = stats(a);
    return a.map(x => (x - mean) / sd);
}
function smooth(a, width) {
    const radius = width >> 1, out = new Float32Array(a.length);
    let sum = 0;
    for (let i = -radius; i < a.length; i++) {
        if (i + radius < a.length) sum += a[i + radius];
        if (i > radius) sum -= a[i - radius - 1];
        if (i >= 0) out[i] = sum / width;
    }
    return out;
}
function rise(flux, vocal, width, weight) {
    const v = smooth(vocal, width), n = v.length;
    return normalize(smooth(flux, 5).map((x,i) => x + weight * (v[(i+12)%n] - v[(i+n-12)%n])));
}
function feature(flux, vocal) {
    const base = rise(normalize(flux), vocal, 19, .12);
    const local = smooth(flux, 41).map((x,i) => flux[i] - x);
    const floor = .05 * stats(local).sd ** 2 + 1e-9;
    const energy = smooth(local.map(x => x*x), 151);
    const contrast = rise(local.map((x,i) => x / Math.sqrt(Math.max(0,energy[i]) + floor)), vocal, 15, .10);
    return base.map((x,i) => x + .5 * contrast[i]);
}
export function peak(a) {
    let k = 0;
    for (let j = 1; j < a.length; j++) if (a[j] > a[k]) k = j;
    return k;
}

export function prepareSignal([flux, center, balance]) {
    const n = flux.length;
    const stereo = normalize(balance);
    const vocal = normalize(center).map((x,i) => x + .4 * stereo[i]);
    const f = normalize(feature(flux, vocal));
    const z = normalize(vocal), slow = smooth(z, 301);
    const local = normalize(smooth(z.map((x,i) => x - slow[i]), 21));
    const prefix = new Float64Array(n+1);
    for (let i = 0; i < n; i++) prefix[i+1] = prefix[i] + local[i];
    return { f, local, prefix };
}

export function segmentScore(chunk, cues, origin, minimum = 20) {
    return scoreSignal(prepareSignal(chunk), cues, origin, minimum);
}

export function scoreSignal({ f, local, prefix }, cues, origin, minimum = 20) {
    const n = f.length;
    const times = cues.starts.map(t => t - origin).filter(t => t > 320 && t < n-320);
    if (times.length < minimum) return null;

    // Compare word onsets and the energy inside sung lines for each possible shift.
    const onset = new Float64Array(601), activity = new Float64Array(601);
    for (const t of times) {
        for (let j = 0; j <= 600; j++) onset[j] += f[t-300+j];
    }
    let last = 320;
    for (const [start,end] of cues.lines) {
        const a = Math.max(last, Math.round(start/10)-origin);
        const b = Math.min(n-320, Math.round(end/10)-origin);
        if (a >= b) continue;
        last = b;
        for (let j = 0; j <= 600; j++) activity[j] += prefix[b-300+j] - prefix[a-300+j];
    }
    const words = normalize(onset), lines = normalize(activity);
    const score = words.map((x,i) => x + .95 * lines[i]);
    const best = peak(score);


    if (!score[best]) return null;
    const hard=score[best]>=4&&words[best]>=2&&lines[best]>=1;
    const attacks = new Float64Array(601);
    for(let i=1;i<times.length;i++){
        const t=times[i];
        const gap=t-times[i-1];
        if(gap<45)continue;
        const weight=Math.min(1,(gap-35)/70);
        for(let j=0;j<=600;j++){
            const at=t-300+j;
            attacks[j]+=weight*(local[Math.min(n-1,at+12)]-local[at-15]);
        }
    }
    return {score,words,lines,best,hard,attacks:normalize(attacks)};
}

export function confirmedOffset(a,b) {
    if (!a || !b || Math.abs(a.best-b.best) > 12) return null;
    const combined = a.score.map((x,i) => x+b.score[i]);
    const k = peak(combined);
    const ms = (k-309)*10; // 90 ms onset bias from the calibration set.
    if (Math.abs(ms) < 250 || Math.abs(ms) > 3000 || combined[k] < 9) return null;
    if (Math.max(Math.abs(a.best-k),Math.abs(b.best-k)) > 12 || Math.min(a.words[k],b.words[k]) < 1.5) return null;
    for (let i = 0; i < combined.length; i++) {
        if (Math.abs(i-k) > 18 && combined[k]-combined[i] < 1) return null;
    }
    return ms;
}
