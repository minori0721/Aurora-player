// Case IDs, input construction and scoring are part of the versioned benchmark.
export const suite = 'loop-v2';
const rate = 44100;
const modes = ['fast', 'balanced', 'full'];
export const tailSpliceOffsets = [10.5, 12, 12.75, 14.5, 16, 16.75, 18, 19.25];

function audio(channels, sampleRate = rate) {
    return { sampleRate, numberOfChannels: channels.length, duration: channels[0].length / sampleRate,
        getChannelData: c => channels[c] };
}

function random(seed) {
    return () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
}

function noise(seed, seconds, amplitude = 0.25) {
    const next = random(seed);
    return Float32Array.from({ length: Math.round(seconds * rate) }, () => (next() * 2 - 1) * amplitude);
}

function steadyKick(seed) {
    const next = random(seed);
    const notes = Array.from({ length: 49 }, () => 220 * 2 ** (Math.floor(next() * 26) / 12));
    return Float32Array.from({ length: 24 * rate }, (_, i) => {
        const t = i / rate, beat = t % 0.5, n = Math.floor(t * 2);
        return 0.2 * Math.sin(Math.PI * 2 * notes[n] * beat) * Math.exp(-beat * 3)
            + 0.16 * Math.sin(Math.PI * 2 * notes[n + 1] * t)
            + 0.34 * Math.sin(Math.PI * 2 * 72 * beat) * Math.exp(-beat * 19);
    });
}

export function* phaseCases() {
    for (const ms of [500, 600, 700]) {
        const data = noise(3000 + ms / 10, 28);
        for (let s = 2; s < 10; s++) {
            data.set(data.subarray(s * rate, s * rate + Math.round(ms * rate / 1000)), (s + 12) * rate);
        }
        for (let shift = 0; shift < 100; shift += 10) {
            yield { group: 'phase', id: ms + '-' + shift, source: audio([data]),
                a: 6 + shift / 1000, b: 18 + shift / 1000 };
        }
    }
}

export function gapCase() {
    const data = noise(173, 24);
    const first = noise(173, 0.8, 0.3), second = first.slice().reverse();
    for (const t of [6, 16]) {
        data.set(first, t * rate);
        data.set(second, Math.round((t + 1.8) * rate));
    }
    return { group: 'gap', id: '800-1000-800', source: audio([data]), a: 7.3, b: 17.3 };
}

export function* translationCases() {
    const original = noise(4040, 24), segment = noise(4041, 1.8);
    original.set(segment, 2 * rate);
    original.set(segment, 14 * rate);
    for (const pad of [0, 3]) {
        const padded = new Float32Array(original.length + pad * rate);
        padded.set(original, pad * rate);
        yield { group: 'translation', id: String(pad), source: audio([padded]), a: 2.9 + pad, b: 18 + pad };
    }
}

export function randomCase(seed) {
    return { group: 'random', id: String(seed), source: audio([steadyKick(seed)]), a: 4, b: 16 };
}

export function* syntheticCases() {
    const motif = noise(173, 173219 / rate);
    const left = Float32Array.from({ length: 20 * rate }, (_, i) => motif[i % motif.length]);
    const stereo = audio([left, left.map(v => -v)]);
    for (const mode of modes) {
        yield { group: 'control', id: mode, source: stereo, a: 4.65, b: 4 + 2 * motif.length / rate - 0.47,
            mode, period: 2 * motif.length };
    }
    const sr48 = 48000;
    const next48 = random(173);
    const motif48 = Float32Array.from({ length: 188503 }, () => (next48() * 2 - 1) * 0.25);
    const left48 = Float32Array.from({ length: 20 * sr48 }, (_, i) => motif48[i % motif48.length]);
    const stereo48 = audio([left48, left48.map(v => -v)], sr48);
    for (const mode of modes) {
        yield { group: 'control-48k', id: mode, source: stereo48, a: 4.65, b: 4 + 2 * motif48.length / sr48 - 0.47,
            mode, period: 2 * motif48.length };
    }
    yield* phaseCases();
    yield gapCase();
    yield* translationCases();
    for (let seed = 1; seed <= 200; seed++) yield randomCase(seed);
}

export function* trackCases(id, channels, sampleRate, start, end) {
    const source = audio(channels, sampleRate);
    const period = end - start, a = start / sampleRate, b = end / sampleRate;
    const tail = source.duration - b;
    if (a < 4 || b - a < 17 || tail < 4) throw new Error(id + ': insufficient audio for the fixed suite');
    const base = { id, source, period };
    for (const mode of modes) {
        for (const [name, da, db] of [['near', 0.08, -0.09], ['beat', -0.22, 0.30], ['wide', 1.12, -1.17]]) {
            yield { ...base, group: 'normal-' + mode, id: id + '-' + name, mode, a: a + da, b: b + db };
        }
    }
    yield { ...base, group: 'wide', a: a + 1.65, b: b - 1.65 };
    for (const ms of [-500, -250, 250, 500, 750]) {
        yield { ...base, group: 'beat', id: id + '-' + ms, a, b: b + ms / 1000 };
    }
    const span = Math.min(tail, b - a);
    for (const percent of [10, 30, 50, 70, 90]) {
        const shift = span * percent / 100;
        yield { ...base, group: 'sweep', id: id + '-' + percent, a: a + shift, b: Math.min(source.duration, b + shift) };
    }
    yield { ...base, group: 'eof', a: source.duration - period / sampleRate, b: source.duration };
    yield { group: 'off9', id, source, a, b: b - 9 };

    const faded = channels.map(channel => {
        const copy = channel.slice();
        for (let i = end - Math.round(1.5 * sampleRate); i < copy.length; i++) {
            copy[i] *= Math.max(0.05, 1 - 0.9 * ((i - end) / sampleRate + 1.5) / 6);
        }
        return copy;
    });
    yield { ...base, group: 'fade', source: audio(faded, sampleRate), a, b };

    // Keep the naturally encoded second pass. Repeating the first PCM would erase reverb and codec differences.
    const split = period + Math.round(1.5 * sampleRate);
    const truncated = channels.map(channel => {
        const copy = channel.slice(start, start + split + 2 * sampleRate);
        copy.set(channel.subarray(start + 15 * sampleRate, start + 17 * sampleRate), split);
        return copy;
    });
    yield { ...base, group: 'tail', source: audio(truncated, sampleRate), a: 1.4,
        b: split / sampleRate + 0.15, split };
    for (const off of tailSpliceOffsets) {
        const spliceStart = start + Math.round(off * sampleRate);
        const spliceEnd = start + Math.round((off + 2) * sampleRate);
        if (spliceEnd > channels[0].length) throw new Error(id + ': insufficient audio for tail-splice ' + off);
        const spliced = channels.map(channel => {
            const copy = channel.slice(start, start + split + 2 * sampleRate);
            copy.set(channel.subarray(spliceStart, spliceEnd), split);
            return copy;
        });
        yield { ...base, group: 'tail-splice', id: id + '-' + off, source: audio(spliced, sampleRate),
            a: 1.4, b: split / sampleRate + 0.15, split };
    }
    const edge = channels.map(channel => channel.subarray(start, end + Math.round(0.5 * sampleRate)));
    yield { ...base, group: 'edge', source: audio(edge, sampleRate), a: 0.22, b: period / sampleRate + 0.25 };
}
