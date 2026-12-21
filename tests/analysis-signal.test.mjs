import test from 'node:test';
import assert from 'node:assert/strict';
import FFT from '../src/vendor/fft.mjs';
import { correlationProfile, decimate, featureSimilarity, framePairMetrics, normalizeEnvelope, spectrumFeatures } from '../src/analysis/signal.js';

function noise(length) {
    let seed = 732;
    return Float32Array.from({ length }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 2 ** 32 - 0.5;
    });
}

function directCorrelation(a, b, lag) {
    let sa = 0, sb = 0, aa = 0, bb = 0, ab = 0, count = 0;
    for (let i = Math.max(0, -lag); i < Math.min(a.length, b.length - lag); i++) {
        const x = a[i], y = b[i + lag];
        sa += x; sb += y; aa += x * x; bb += y * y; ab += x * y; count++;
    }
    return (ab - sa * sb / count) / Math.sqrt((aa - sa * sa / count) * (bb - sb * sb / count));
}

test('vendored FFT forward and inverse agree with the direct transform', () => {
    const input = Float64Array.from([1, -2, 3, 0.5, 0, 2, -1, 0.25]);
    const fft = new FFT(input.length), spectrum = new Float64Array(input.length * 2);
    fft.realTransform(spectrum, input);
    fft.completeSpectrum(spectrum);
    for (let bin = 0; bin < input.length; bin++) {
        let real = 0, imaginary = 0;
        for (let i = 0; i < input.length; i++) {
            const angle = -2 * Math.PI * bin * i / input.length;
            real += input[i] * Math.cos(angle);
            imaginary += input[i] * Math.sin(angle);
        }
        assert.ok(Math.abs(spectrum[bin * 2] - real) < 1e-10);
        assert.ok(Math.abs(spectrum[bin * 2 + 1] - imaginary) < 1e-10);
    }
    const restored = new Float64Array(spectrum.length);
    fft.inverseTransform(restored, spectrum);
    for (let i = 0; i < input.length; i++) assert.ok(Math.abs(restored[i * 2] - input[i]) < 1e-10);
});

test('FFT correlation has the correct lag, local means and unequal overlap normalization', () => {
    const a = noise(257), b = new Float32Array(357);
    b.set(a.map(value => value * 2 + 0.3), 71);
    const { low, scores } = correlationProfile(a, b, -100, 100);
    for (let i = 0; i < scores.length; i++) assert.ok(Math.abs(scores[i] - directCorrelation(a, b, low + i)) < 1e-6);
    assert.equal(low + scores.indexOf(Math.max(...scores)), 71);
});

test('short but sufficient edge overlap remains a valid correlation candidate', () => {
    const a = noise(1000), b = noise(1000).reverse();
    b.set(a.subarray(0, 100), 900);
    assert.equal(correlationProfile(a, b, 900, 900).scores[0], -1);
    assert.ok(correlationProfile(a, b, 900, 900, 64).scores[0] > 0.99999);
});

test('low-pass decimation suppresses aliases without modifying the source', () => {
    const rate = 48000, size = rate / 2;
    const tone = frequency => Float32Array.from({ length: size }, (_, i) => Math.sin(2 * Math.PI * frequency * i / rate));
    const low = tone(440), high = tone(9000), original = high.slice();
    const rms = data => Math.sqrt(data.subarray(16, -16).reduce((sum, value) => sum + value * value, 0) / (data.length - 32));
    assert.ok(rms(decimate(high, 12)) < rms(decimate(low, 12)) * 0.02);
    assert.deepEqual(high, original);
});

test('interior and edge FIR paths are bit-exact with the checked-tap reference', () => {
    const reference = (data,factor) => {
        if(factor===1)return data;
        const radius=factor*4,cutoff=.45/factor,kernel=new Float64Array(radius*2+1);
        let sum=0;
        for(let i=-radius;i<=radius;i++){
            kernel[i+radius]=(i?Math.sin(2*Math.PI*cutoff*i)/(Math.PI*i):2*cutoff)*(.54+.46*Math.cos(Math.PI*i/radius));
            sum+=kernel[i+radius];
        }
        for(let i=0;i<kernel.length;i++)kernel[i]/=sum;
        const output=new Float32Array(Math.ceil(data.length/factor));
        for(let i=0;i<output.length;i++){
            let value=0;
            for(let j=0;j<kernel.length;j++){
                const index=i*factor+j-radius;
                if(index>=0&&index<data.length)value+=data[index]*kernel[j];
            }
            output[i]=value;
        }
        return output;
    };
    for(const factor of [1,5,11,12,24,48,96])for(const length of [1,13,512,8192]){
        const data=noise(length),copy=data.slice();
        assert.deepEqual(decimate(data,factor),reference(data,factor),`factor=${factor} length=${length}`);
        assert.deepEqual(data,copy);
    }
});

test('spectral power retains opposite-phase stereo and bounds feature lookups', () => {
    const left = noise(2048), right = left.map(value => -value);
    const mono = spectrumFeatures([left], 4000), stereo = spectrumFeatures([left, right], 4000);
    const value = featureSimilarity(mono, stereo, 20, 20);
    assert.ok(value.similarity > 0.99999);
    assert.ok(Math.abs(value.loudness - 10 * Math.log10(2)) < 0.001);
    assert.equal(featureSimilarity(mono, stereo, -1, 0), null);
    assert.equal(featureSimilarity(mono, stereo, mono.count, 0), null);
    assert.equal(featureSimilarity(mono, stereo, NaN, 0), null);
});

test('normalizeEnvelope cancels scale and smooth fade-out envelopes while staying safe on silence', () => {
    const rate = 4000, n = rate * 4;
    const base = noise(n);
    const faded = Float32Array.from(base, (v, i) => v * (1 - 0.8 * i / n));
    const agcBase = normalizeEnvelope(base, rate);
    const agcFaded = normalizeEnvelope(faded, rate);
    const { scores } = correlationProfile(agcBase, agcFaded, 0, 0);
    assert.ok(scores[0] > 0.98, `expected fade-invariant AGC corr > 0.98, got ${scores[0]}`);
    const scaled = normalizeEnvelope(base.map(v => v * 17), rate);
    for (let i = 0; i < n; i += 64) assert.ok(Math.abs(scaled[i] - agcBase[i]) < 1e-5);
    const silent = normalizeEnvelope(new Float32Array(256), rate);
    assert.ok(silent.every(v => v === 0));
});

test('spectrumFeatures exposes gain-invariant flux and active floor metadata', () => {
    const rate = 4000;
    const left = Float32Array.from({ length: rate * 2 }, (_, i) => {
        const beat = (i % 1000) < 200 ? 1 : 0.2;
        return beat * Math.sin(2 * Math.PI * 220 * i / rate);
    });
    const mono = spectrumFeatures([left], rate);
    const stereo = spectrumFeatures([left, left.map(v => -v)], rate);
    assert.equal(mono.dimensions, 30);
    assert.ok(Number.isFinite(mono.peakDb) && mono.activeFloorDb === mono.peakDb - 48);
    const pair = framePairMetrics(mono, stereo, 20, 20);
    assert.ok(pair.sim > 0.99999);
    assert.ok(Math.abs(pair.gainDb - 10 * Math.log10(2)) < 0.001);
    const reused = { sim: 0, gainDb: 0, active: false };
    assert.equal(framePairMetrics(mono, stereo, 20, 20, reused), reused);
    assert.deepEqual(reused, pair);
});

test('spectrumFeatures widens FFT and hop at 8.82 kHz to separate tones above 2 kHz', () => {
    const rate = 8820, n = rate;
    const toneA = Float32Array.from({ length: n }, (_, i) => Math.sin(2 * Math.PI * 3000 * i / rate));
    const toneB = Float32Array.from({ length: n }, (_, i) => Math.sin(2 * Math.PI * 3500 * i / rate));
    const fa = spectrumFeatures([toneA], rate);
    const fb = spectrumFeatures([toneB], rate);
    assert.equal(fa.hop, 128);
    assert.ok(Number.isFinite(fa.peakDb) && fa.activeFloorDb === fa.peakDb - 48);
    let bandDot = 0;
    const off = 30 * fa.dimensions;
    for (let i = 12; i < 28; i++) bandDot += fa.data[off + i] * fb.data[off + i];
    assert.ok(bandDot < 0.05, `expected orthogonal bands for 3kHz vs 3.5kHz, got ${bandDot}`);
    assert.ok(featureSimilarity(fa, fa, 30, 30).similarity > 0.99);
});
