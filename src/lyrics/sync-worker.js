import FFT from '../vendor/fft.mjs';
import { inspectFirst, assessPair } from './sync-confidence.js';

const fft = new FFT(512);
const windowFn = Float32Array.from({ length: 512 }, (_,i) => .5 - .5*Math.cos(2*Math.PI*i/511));
const mid = new Float32Array(512), side = new Float32Array(512);
const m = new Float32Array(1024), s = new Float32Array(1024), previous = new Float32Array(630);
const features = Array.from({ length: 9 }, () => new Float32Array(3000));
let count = 0;
function frame(left,right,start) {
    for (let i = 0; i < 512; i++) {
        const l = left[start+i], r = right[start+i];
        mid[i] = .5 * (l+r) * windowFn[i];
        side[i] = .5 * (l-r) * windowFn[i];
    }
    fft.realTransform(m,mid);
    fft.realTransform(s,side);
    let flux = 0, peak = 0, balance = 0;
    for (let j = 12, h = count % 3 * 210; j < 222; j++, h++) {
        const k = 2*j;
        const a = Math.sqrt(m[k]*m[k]+m[k+1]*m[k+1]), b = Math.sqrt(s[k]*s[k]+s[k+1]*s[k+1]);
        const v = Math.max(0, a-2*b), log = Math.log1p(v);
        flux += (log-previous[h])**2;
        previous[h] = log;
        if (j < 160) peak = Math.max(peak,v);
        const band = j < 24 ? 0 : j < 40 ? 1 : j < 64 ? 2 : j < 97 ? 3 : j < 147 ? 4 : 5;
        features[3+band][count] += Math.log1p(a*a*a / (a*a + 5*b*b + .00001));
        balance += Math.log1p(a)-Math.log1p(b);
    }
    features[0][count] = count < 3 ? 0 : Math.sqrt(flux/210);
    features[1][count] = peak;
    features[2][count++] = balance/210;
}

// Windowed sinc low-pass before conversion to 8 kHz. Keep just the overlap across chunks.
function resampler(rate) {
    const step = rate / 8000, radius = Math.ceil(5*step);
    const filters = Array.from({ length: 64 }, (_,p) => Float32Array.from({ length: 2*radius }, (_,i) => {
        const x = (i-radius+1-p/64) / step;
        return (x ? Math.sin(Math.PI*.92*x)/(Math.PI*x) : .92) * (.5+.5*Math.cos(Math.PI*x/5)) / step;
    }));
    const l = new Float32Array(16640), r = new Float32Array(16640);
    let tail = new Float32Array(4*radius), pos = 2*radius, used = 0;
    return pcm => {
        const length = pcm.length/2, size = length + 2*radius;
        const samples = new Float32Array(size*2);
        for (let c = 0; c < 2; c++) {
            samples.set(tail.subarray(c*2*radius,(c+1)*2*radius), c*size);
            samples.set(pcm.subarray(c*length,(c+1)*length),c*size+2*radius);
            tail.set(samples.subarray((c+1)*size-2*radius,(c+1)*size),c*2*radius);
        }
        for (; pos+radius < size; pos += step) {
            const k = Math.floor(pos), filter = filters[Math.floor((pos-k)*64)];
            let a = 0, b = 0;
            for (let j = 0, t = k-radius+1; j < filter.length; j++, t++) {
                a += samples[t]*filter[j];
                b += samples[size+t]*filter[j];
            }
            l[used] = a;
            r[used++] = b;
        }
        pos -= length;
        let start = 0;
        for (; start+512 <= used && count < features[0].length; start += 80) frame(l,r,start);
        l.copyWithin(0,start,used);
        r.copyWithin(0,start,used);
        used -= start;
    };
}

let options, processChunk, origin, expected;
self.onmessage = ({ data }) => {
    if (data.cues) {
        options = data;
        processChunk = resampler(data.rate);
        self.postMessage({ ready: true });
        return;
    }
    const { pcm, start, last } = data;
    const { cues, rate, full } = options;
    // Reject discontinuous or stalled media clocks rather than correlating across a seek.
    if (expected === undefined) origin = expected = start;
    if (Math.abs(start - expected) > .09) return self.postMessage({ done: true });
    expected += pcm.length/(2*rate);
    processChunk(pcm);
    if (last || count >= features[0].length - 10) {
        const chunk = features.map(a => a.subarray(0,count)), at = Math.round(origin*100);
        const first = options.first;
        if (first) {
            const result = assessPair([first.chunk, chunk], cues, [first.at, at], first);
            return self.postMessage({ done: true, ...result });
        }
        const { ask, normal, original, alternate } = inspectFirst(chunk, cues, at);
        if (!ask) return self.postMessage({ done: true, normal });
        self.postMessage({ done: true, first: { chunk, at, original, alternate } }, chunk.map(x => x.buffer));
        return;
    }
    if (full) self.postMessage({});
    else self.postMessage({ pcm }, [pcm.buffer]);
};
