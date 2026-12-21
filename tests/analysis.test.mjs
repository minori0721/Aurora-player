import test from 'node:test';
import assert from 'node:assert/strict';
import { gapCase, phaseCases, randomCase, translationCases } from '../scripts/loop-benchmark/cases.mjs';
import { findBestMatchByMode, releaseAnalysisBuffer } from '../src/analysis/algorithms.js';
import { analysisPoint, createLoopAnalysisInput, describeLoopAnalysisInput, restoreLoopAnalysisInput } from '../src/analysis/input.js';

const audio = (channels, sampleRate = 4000) => ({ sampleRate, numberOfChannels: channels.length,
    duration: channels[0].length / sampleRate, getChannelData: c => channels[c] });
function noise(length, gain = 0.3) {
    let seed = 173;
    return Float32Array.from({ length }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed / 2147483648 - 1) * gain;
    });
}
function repeated(rate = 4000, gain = 0.3) {
    const motif = noise(rate * 4, gain);
    return Float32Array.from({ length: rate * 20 }, (_, i) => motif[i % motif.length]);
}

test('analysis packs only A/B neighborhoods, preserves stereo and never detaches playback', () => {
    const left = repeated(), right = left.map(v => -v);
    const source = audio([left, right]);
    const layout = describeLoopAnalysisInput(source, 4.1, 16.2);
    const input = createLoopAnalysisInput(source, layout);
    assert.equal(layout.length, 64000 - 800);
    assert.equal(layout.ranges.length, 2);
    for (const time of [4.1, 16.2, 20]) {
        const { index } = analysisPoint(layout, time);
        if (time < 20) assert.equal(input.getChannelData(0)[index], left[Math.round(time * 4000)]);
    }
    assert.notEqual(input.getChannelData(0).buffer, left.buffer);
    structuredClone(input.getChannelData(0), { transfer: [input.getChannelData(0).buffer] });
    assert.equal(left.byteLength, 320000);
    assert.equal(right.byteLength, 320000);
});

test('analysis merges overlapping ranges and validates inputs', () => {
    const source = audio([repeated()]);
    const layout = describeLoopAnalysisInput(source, 1, 3);
    assert.equal(layout.ranges.length, 1);
    assert.equal(layout.length, 28000);
    assert.throws(() => analysisPoint(layout, 12), /outside/);
    for (const [a, b] of [[NaN, 4], [-1, 4], [4, 3], [0, 21], [1, 1.1]]) {
        assert.throws(() => describeLoopAnalysisInput(source, a, b), /range/);
    }
    assert.throws(() => describeLoopAnalysisInput(audio([], 0), 0, 1));
    assert.throws(() => restoreLoopAnalysisInput(layout, []), /Invalid/);
    assert.throws(() => createLoopAnalysisInput(audio([repeated(), new Float32Array(10)]),
        describeLoopAnalysisInput(audio([repeated(), new Float32Array(10)]), 1, 3)), /Mismatched/);
});

for (const mode of ['fast', 'balanced', 'full']) {
    test(`${mode}: gain changes cannot turn unrelated noise into a confident match`, () => {
        const data = noise(64000, 0.01);
        const quiet = findBestMatchByMode(audio([data]), 4.09, 12.14, mode);
        const loud = findBestMatchByMode(audio([data.map(v => v * 25)]), 4.09, 12.14, mode);
        assert.ok(quiet.confidence < 30, quiet.confidence);
        assert.ok(Math.abs(quiet.confidence - loud.confidence) < 0.01);
        assert.equal(quiet.start, loud.start);
        assert.equal(quiet.end, loud.end);
    });

    test(`${mode}: silence and DC are not loop evidence`, () => {
        for (const data of [new Float32Array(64000), new Float32Array(64000).fill(0.2)]) {
            const result = findBestMatchByMode(audio([data]), 4, 12, mode);
            assert.equal(result.confidence, 0);
            assert.equal(result.detail.reason, 'no-signal');
        }
    });

    test(`${mode}: repeated anti-phase stereo matches without cancellation`, () => {
        const left = repeated(), right = left.map(v => -v);
        const result = findBestMatchByMode(audio([left, right]), 4.09, 12.14, mode);
        assert.ok(result.confidence > 95, JSON.stringify(result));
        assert.ok(Math.abs(result.end - result.start - 8) < 1 / 4000);
        assert.equal(result.detail.checkedChannels, 2);
    });

    test(`${mode}: matching left cannot conceal an unrelated right channel`, () => {
        const result = findBestMatchByMode(audio([repeated(), noise(80000)]), 4.09, 12.14, mode);
        assert.ok(result.confidence < 30, result.confidence);
    });

    test(`${mode}: silent channel is ignored; file boundaries remain finite`, () => {
        const source = audio([repeated(), new Float32Array(80000)]);
        const result = findBestMatchByMode(source, 0, 20, mode);
        assert.ok(Number.isFinite(result.confidence));
        assert.ok(result.start >= 0 && result.end <= 20);
        assert.ok(result.end - result.start >= 0.25);
        assert.equal(result.detail.checkedChannels, 1);
        releaseAnalysisBuffer(source);
    });
}

test('native-rate refinement also works after 48 kHz downsampling', () => {
    const source = audio([repeated(48000)], 48000);
    const result = findBestMatchByMode(source, 4.09, 12.14);
    assert.ok(result.confidence > 95, JSON.stringify(result));
    assert.ok(Math.abs(result.end - result.start - 8) <= 1 / 48000);
});

test('a matching short fragment cannot bypass the longer-context check', () => {
    const data = noise(80000);
    data.set(data.slice(4 * 4000 - 240, 4 * 4000 + 240), 12 * 4000 - 240);
    for (const mode of ['fast', 'balanced', 'full']) {
        const result = findBestMatchByMode(audio([data]), 4, 12, mode);
        assert.ok(result.confidence < 30, JSON.stringify(result));
    }
});

test('non-finite samples fail explicitly without mutating the source', () => {
    const data = repeated();
    data[4000] = NaN;
    assert.throws(() => findBestMatchByMode(audio([data]), 1, 12), /Non-finite/);
    assert.ok(Number.isNaN(data[4000]));
});

test('prepared stereo windows and direct input produce identical results, including a new A/B region', () => {
    const left = repeated(), right = left.map(v => -v);
    const source = audio([left, right]);
    for (const [a, b] of [[4.09, 12.14], [6.05, 18.1]]) {
        const input = createLoopAnalysisInput(source, describeLoopAnalysisInput(source, a, b));
        const expected = findBestMatchByMode(source, a, b);
        const actual = findBestMatchByMode(input, a, b);
        for (const field of ['start', 'end', 'confidence', 'diff']) assert.equal(actual[field], expected[field]);
    }
    releaseAnalysisBuffer(source);
});

test('larger rough-point error and a non-integer downsample period still refine to the native sample', () => {
    const rate = 44100, period = 173219, motif = noise(period);
    const data = Float32Array.from({ length: rate * 20 }, (_, i) => motif[i % period]);
    const expectedLength = period * 2 / rate;
    for (const mode of ['fast', 'balanced', 'full']) {
        const result = findBestMatchByMode(audio([data], rate), 4.65, 4 + expectedLength - 0.47, mode);
        assert.ok(result.confidence > 95, JSON.stringify(result));
        assert.ok(Math.abs(result.end - result.start - expectedLength) < 1 / rate);
    }
});

test('joint endpoint refinement recovers a native period near both file boundaries', () => {
    const rate = 44100, period = 173219, motif = noise(period);
    const source = audio([Float32Array.from({ length: rate * 16 }, (_, i) => motif[i % period])], rate);
    for (const mode of ['fast', 'balanced', 'full']) {
        const result = findBestMatchByMode(source, 0.04, 15.97, mode);
        assert.equal(Math.round((result.end - result.start) * rate), period * 4);
        assert.ok(result.confidence >= 30);
        assert.ok(result.start >= 0 && result.end <= 16);
        releaseAnalysisBuffer(source);
    }
});

test('a sustained tone with several equally plausible periods does not auto-apply', () => {
    const rate = 4000;
    const data = Float32Array.from({ length: rate * 16 }, (_, i) => Math.sin(2 * Math.PI * 440 * i / rate));
    for (const mode of ['fast', 'balanced', 'full']) {
        const result = findBestMatchByMode(audio([data], rate), 3.09, 11.14, mode);
        assert.ok(result.confidence < 30);
        assert.equal(result.detail.reason, 'ambiguous');
    }
});

test('unknown matching modes use balanced behavior and incomplete prepared windows fail explicitly', () => {
    const source = audio([repeated()]);
    const balanced = findBestMatchByMode(source, 4.09, 12.14);
    const unknown = findBestMatchByMode(source, 4.09, 12.14, 'unknown');
    for (const field of ['start', 'end', 'confidence', 'diff']) assert.equal(unknown[field], balanced[field]);
    assert.equal(unknown.detail.algorithm, 'balanced');
    const input = createLoopAnalysisInput(source, describeLoopAnalysisInput(source, 4.09, 12.14));
    assert.throws(() => findBestMatchByMode(input, 5.09, 13.14), /outside prepared windows/);
});

for (const rate of [22050, 44100, 48000, 96000]) for (const gain of [1, 0.0001]) {
    test(`joint period refinement preserves stereo at ${rate} Hz and gain ${gain}`, () => {
        const period = Math.round(rate * 2.347) + 3, motif = noise(period, gain * 0.2);
        const left = Float32Array.from({ length: rate * 14 }, (_, i) => motif[i % period]);
        const source = audio([left, left.map(value => -value)], rate);
        for (const mode of ['fast', 'balanced', 'full']) {
            const result = findBestMatchByMode(source, 3.18, 3 + 2 * period / rate - 0.14, mode);
            assert.equal(Math.round((result.end - result.start) * rate), period * 2);
            assert.ok(result.confidence >= 30);
            releaseAnalysisBuffer(source);
        }
    });
}

function musicalBgm(rate = 4000, loopSec = 12, totalSec = 32) {
    // 4-chord progression + melody + repeating 120 BPM kick drum every 0.5s
    const chords = [
        [261.63, 329.63, 392.00],
        [220.00, 261.63, 329.63],
        [174.61, 220.00, 261.63],
        [196.00, 246.94, 293.66]
    ];
    const loopSamples = Math.round(loopSec * rate);
    const motif = new Float32Array(loopSamples);
    for (let i = 0; i < loopSamples; i++) {
        const t = i / rate;
        const beatPos = t % 0.5;
        const kickEnv = Math.exp(-beatPos * 18);
        const kick = 0.45 * kickEnv * Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-beatPos * 35)) * beatPos);
        const chord = chords[Math.floor(t / 3) % chords.length];
        const pad = 0.14 * (Math.sin(2 * Math.PI * chord[0] * t) + Math.sin(2 * Math.PI * chord[1] * t) + Math.sin(2 * Math.PI * chord[2] * t));
        const step = Math.floor(t / 0.75);
        const melFreq = chord[step % 3] * 2;
        const melEnv = Math.exp(-(t % 0.75) * 3.5);
        const mel = 0.20 * melEnv * Math.sin(2 * Math.PI * melFreq * t);
        motif[i] = kick + pad + mel;
    }
    const totalSamples = Math.round(totalSec * rate);
    const data = Float32Array.from({ length: totalSamples }, (_, i) => motif[i % loopSamples]);
    return { data, loopSamples, sampleRate: rate };
}

test('discontinuous matching fragments separated by a gap do not merge into a loop', () => {
    const { source, a, b } = gapCase();
    const result = findBestMatchByMode(source, a, b);
    assert.ok(result.confidence < 30, JSON.stringify(result));
    assert.ok(result.detail.contextSupport.coherentRun <= 1.0, JSON.stringify(result));
    releaseAnalysisBuffer(source);
});

test('a steady kick and chance melodic matches do not establish a loop', () => {
    for (const seed of [2, 15, 24, 67, 113, 142, 189]) {
        const { source, a, b } = randomCase(seed);
        const result = findBestMatchByMode(source, a, b);
        assert.ok(result.confidence < 30, JSON.stringify(result));
    }
});

test('off-by-one-beat rough bias still recovers the exact musical loop period', () => {
    const { data, loopSamples, sampleRate } = musicalBgm(4000, 12, 32);
    const source = audio([data, data.slice()], sampleRate);
    for (const mode of ['fast', 'balanced', 'full']) {
        const result = findBestMatchByMode(source, 5.2, 17.2 + 0.52, mode);
        assert.ok(result.confidence >= 30, `${mode}: conf=${result.confidence}`);
        assert.ok(Math.abs(result.end - result.start - loopSamples / sampleRate) <= 0.005, `${mode}: err=${result.end - result.start - loopSamples / sampleRate}`);
    }
    releaseAnalysisBuffer(source);
});

test('fade-out shifts splice leftward to avoid jump while preserving exact period', () => {
    const { data, loopSamples, sampleRate } = musicalBgm(4000, 12, 32);
    const faded = data.slice();
    const fadeStart = Math.round(18 * sampleRate);
    const fadeLen = Math.round(6 * sampleRate);
    for (let i = fadeStart; i < faded.length; i++) {
        const p = Math.min(1, (i - fadeStart) / fadeLen);
        faded[i] *= Math.max(0.05, 1 - 0.9 * p);
    }
    const source = audio([faded], sampleRate);
    // Rough B placed inside the fade-out (~20.5s, where un-faded audio is ~2.5s to the left)
    const result = findBestMatchByMode(source, 8.6, 20.6, 'balanced');
    assert.ok(result.confidence >= 30, `conf=${result.confidence}`);
    assert.ok(Math.abs(result.end - result.start - loopSamples / sampleRate) <= 0.005);
    assert.ok(result.detail.leftShiftedSeconds >= 1.2, `expected left shift >= 1.2s, got ${result.detail.leftShiftedSeconds}`);
    assert.ok(Math.abs(result.detail.spliceLoudnessDiffDb) <= 2.5, `expected |dB| <= 2.5, got ${result.detail.spliceLoudnessDiffDb}`);
    releaseAnalysisBuffer(source);
});

test('full-window fade-out returns exact period with gracefully discounted confidence', () => {
    const { data, loopSamples, sampleRate } = musicalBgm(4000, 12, 30);
    const atten = data.slice();
    const gain = Math.pow(10, -5 / 20);
    for (let i = Math.round(14 * sampleRate); i < atten.length; i++) atten[i] *= gain;
    const source = audio([atten], sampleRate);
    const result = findBestMatchByMode(source, 8.1, 20.2, 'balanced');
    assert.ok(Math.abs(result.end - result.start - loopSamples / sampleRate) <= 0.005);
    assert.ok(result.confidence >= 30 && result.confidence < 80, `expected discounted candidate confidence [30, 80), got ${result.confidence}`);
    assert.ok(result.detail.spliceLoudnessDiffDb <= -3.5, `expected spliceLoudnessDiffDb <= -3.5, got ${result.detail.spliceLoudnessDiffDb}`);
    releaseAnalysisBuffer(source);
});

test('truncated diverging tail (1234 12 half-5) avoids stepping into the tail', () => {
    const { data, loopSamples, sampleRate } = musicalBgm(4000, 12, 30);
    const matchEnd = Math.round(17.5 * sampleRate);
    const tailLen = Math.round(2.0 * sampleRate);
    const out = new Float32Array(matchEnd + tailLen);
    out.set(data.subarray(0, matchEnd), 0);
    // Append unrelated loud noise as the diverging "half-5" tail
    out.set(noise(tailLen, 0.35), matchEnd);
    const source = audio([out], sampleRate);
    const splitSec = matchEnd / sampleRate;
    const result = findBestMatchByMode(source, 5.4, splitSec + 0.15, 'balanced');
    assert.ok(result.confidence >= 30, `conf=${result.confidence}`);
    assert.ok(Math.abs(result.end - result.start - loopSamples / sampleRate) <= 0.005);
    assert.ok(result.end <= splitSec + 0.02, `expected end <= ${splitSec}, got ${result.end}`);
    releaseAnalysisBuffer(source);
});

test('short boundary overlap (half-1 234 half-1, 0.5s) recovers exact period near EOF', () => {
    const rate = 4000, period = Math.round(rate * 10.237) + 3, motif = noise(period, 0.25);
    const total = period + Math.round(0.5 * rate);
    const data = Float32Array.from({ length: total }, (_, i) => motif[i % period]);
    const source = audio([data], rate);
    for (const mode of ['fast', 'balanced', 'full']) {
        const result = findBestMatchByMode(source, 0.22, total / rate - 0.25, mode);
        assert.ok(result.confidence >= 30, `${mode}: conf=${result.confidence}`);
        assert.equal(Math.round((result.end - result.start) * rate), period);
    }
    releaseAnalysisBuffer(source);
});

test('alternating short matches (0.5s-0.7s per second) cannot bypass continuity via 50% coverage', () => {
    for (const { id, source, a, b } of phaseCases()) {
        const result = findBestMatchByMode(source, a, b);
        assert.ok(result.confidence < 30, id + ': ' + JSON.stringify(result));
        assert.ok(result.detail.contextSupport.coherentRun < 1.3, id + ': ' + JSON.stringify(result));
        releaseAnalysisBuffer(source);
    }
});

test('interior short match near start of file is translation-invariant to leading silence', () => {
    for (const { source, a, b } of translationCases()) {
        const result = findBestMatchByMode(source, a, b);
        assert.equal(result.detail.contextSupport.fileEdgeAnchored, false);
        assert.ok(result.confidence < 30, JSON.stringify(result));
        releaseAnalysisBuffer(source);
    }
});
