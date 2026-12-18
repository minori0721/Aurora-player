import { openSample, sameRecording } from './sync-range.js';

const modules = new WeakMap();

// Recycle a bounded second of stereo PCM even if the UI or worker stalls.
function registerTap() {
    class Tap extends AudioWorkletProcessor {
        constructor() {
            super();
            this.size = Math.ceil(sampleRate / 4 / 128) * 128;
            this.index = 0;
            this.live = true;
            this.pool = Array.from({length: 4}, () => new Float32Array(this.size * 2));
            this.buffer = this.pool.pop();
            this.port.onmessage = ({ data }) => {
                this.live = !!data;
                if (this.buffer) this.pool.push(data);
                else this.buffer = data;
            };
        }
        process([channels]) {
            if (!this.live) return false;
            const left = channels[0], right = channels[1] || left;
            if (left && this.buffer) {
                this.buffer.set(left, this.index);
                this.buffer.set(right, this.index + this.size);
                this.index += left.length;
                if (this.index === this.size) {
                    this.port.postMessage({ pcm: this.buffer, end: currentTime + left.length / sampleRate }, [this.buffer.buffer]);
                    this.buffer = this.pool.pop();
                    this.index = 0;
                }
            }
            return true;
        }
    }
    registerProcessor('aurora-lyric-tap', Tap);
}

function scriptUrl(text) {
    return URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
}

async function loadTap(context) {
    const code = '(' + registerTap.toString() + ')()';
    // Chromium rejects blob:null worklet modules from standalone file pages.
    if (location.protocol === 'file:') {
        return context.audioWorklet.addModule('data:text/javascript;charset=utf-8,' + encodeURIComponent(code));
    }
    const url = scriptUrl(code);
    try { await context.audioWorklet.addModule(url); }
    finally { URL.revokeObjectURL(url); }
}

function install(context) {
    if (!modules.has(context)) {
        modules.set(context, loadTap(context).catch(error => {
            modules.delete(context);
            throw error;
        }));
    }
    return modules.get(context);
}

export function sampleWindows(starts, position, duration, denseSecond = false) {
    const middle = Math.floor(duration / 2);
    function choose(from, to, dense = false) {
        let best = null, quality = 0, left = 0, right = 0, pauses = 0;
        const pause = i => starts[i] - starts[i-1] >= 50 && starts[i] - starts[i-1] < 300;
        // The search margin excludes 3.2 seconds on either side of the sample.
        for (let t = Math.ceil(from); t + 30 <= to && left < starts.length; t++) {
            while (right < starts.length && starts[right] < t*100 + 2680) {
                if (right > left && pause(right)) pauses++;
                right++;
            }
            while (left < right && starts[left] <= t*100 + 320) {
                left++;
                if (left < right && pause(left)) pauses--;
            }
            if (right-left < 20) continue;
            const score = dense ? right-left : Math.min(right-left, 40) + 2*pauses;
            if (score > quality) { best = t; quality = score; }
        }
        return best;
    }
    if (!Number.isFinite(duration) || middle < position + 30 || starts.length < 40) return null;
    const first = choose(position, middle), second = choose(middle, duration, denseSecond);
    return first == null || second == null ? null : [first, second];
}

function envelope(pcm, rate) {
    const values = [];
    for (let i = 0; i + rate / 100 <= pcm.length; i += rate / 100) {
        let energy = 0;
        for (let j = Math.floor(i); j < i + rate / 100; j++) energy += pcm[j] ** 2;
        values.push(Math.log(1e-8 + energy / rate));
    }
    return values;
}

async function checkRecording(input, playback, decode, signal) {
    const context = input.context, rate = context.sampleRate;
    await install(context);
    signal.throwIfAborted();
    const node = new AudioWorkletNode(context, 'aurora-lyric-tap', { numberOfOutputs: 0 });
    const pcm = new Float32Array(rate * 2);
    let time, written = 0;
    try {
        await new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            node.onprocessorerror = reject;
            node.port.onmessage = ({ data: { pcm: chunk, end } }) => {
                const size = chunk.length / 2;
                const start = playback.getCurrentTime() - (context.currentTime - end) - size / rate;
                time ??= start;
                if (Math.abs(start - time - written / rate) > .08) return reject(new Error('Stream interrupted'));
                pcm.set(chunk.subarray(0, Math.min(size, pcm.length - written)), written);
                written += size;
                if (written >= pcm.length) resolve();
                else node.port.postMessage(chunk, [chunk.buffer]);
            };
            input.connect(node);
        });
    } finally {
        node.port.onmessage = null;
        node.port.postMessage(null);
        input.disconnect(node);
    }
    if (time < 0) return false;
    const { buffer, offset } = await decode(time, 2);
    return sameRecording(envelope(pcm, rate), envelope(buffer.getChannelData(0).subarray(offset, offset+16000), 8000));
}

export function analyzeLyrics(playback, source, cues, done, sampleSource) {
    const buffer = playback.audioBuffer, input = buffer || playback.streamSource;
    const duration = buffer?.duration || playback.playbackState.duration;
    let rate = buffer ? buffer.sampleRate : input.context.sampleRate;
    let sample, decode, controller, deadline;
    let worker, tap, stopped = false, next = 0, timer;
    let windows = sampleWindows(cues.starts, buffer || sampleSource ? 0 : playback.getCurrentTime(), duration);
    let first;
    function release() {
        clearTimeout(timer);
        worker?.terminate();
        worker = null;
        if (tap) {
            tap.port.onmessage = null;
            tap.port.postMessage(null);
            try { input.disconnect(tap); } catch (error) {
                if (error.name !== 'InvalidAccessError') throw error;
            }
            tap = null;
        }
    }
    function stop() {
        stopped = true;
        clearTimeout(deadline);
        controller?.abort();
        sample = null;
        release();
    }
    function passive() {
        if (stopped || !controller) return;
        controller.abort();
        clearTimeout(deadline);
        controller = decode = first = sample = null;
        release();
        rate = input.context.sampleRate;
        windows = sampleWindows(cues.starts, playback.getCurrentTime(), duration);
        start().catch(fail);
    }
    async function fast() {
        if (stopped) return;
        if (!playback.canWarmNextStream) {
            timer = setTimeout(() => fast().catch(passive), 250);
            return;
        }
        const { signal } = controller;
        const sourceInfo = await sampleSource(signal);
        if (!sourceInfo) return passive();
        const reader = await openSample(sourceInfo, duration, signal);
        if (sourceInfo.verify && !await checkRecording(input, playback, reader, signal)) return passive();
        signal.throwIfAborted();
        decode = reader;
        rate = 8000;
        return start();
    }
    function fail() {
        if (!stopped) done({ error: '当前环境无法自动校准，可手动调整' });
    }
    function send(pcm, start, last) {
        worker.postMessage({ pcm, start, last }, [pcm.buffer]);
    }
    function read() {
        if (stopped) return;
        const audio = sample?.buffer || buffer;
        const from = windows[first ? 1 : 0];
        const end = sample ? sample.offset + 30 * rate : Math.min(buffer.length, (from + 30) * rate);
        const length = Math.min(rate * 2, end - next);
        const pcm = new Float32Array(2 * length);
        audio.copyFromChannel(pcm.subarray(0, length), 0, next);
        audio.copyFromChannel(pcm.subarray(length), Math.min(1, audio.numberOfChannels - 1), next);
        send(pcm, sample ? from + (next - sample.offset) / rate : next / rate, next + length === end);
        next += length;
    }
    async function start() {
        if (!windows) return done({});
        const position = buffer || decode ? 0 : playback.getCurrentTime();
        const from = windows[first ? 1 : 0];
        if (position > from + 1) return done({});
        if (decode) {
            if (!playback.canWarmNextStream) return passive();
            const result = await decode(from);
            if (stopped || !controller) return;
            sample = result;
            next = sample.offset;
        } else if (buffer) {
            next = Math.round(from * rate);
            if (next >= buffer.length) return done({});
        } else if (from - position > .1) {
            timer = setTimeout(() => start().catch(fail), (from - position) * 1000);
            return;
        }
        if (!buffer && !sample) {
            if (!input.context.audioWorklet) return fail();
            await install(input.context);
            if (stopped) return;
        }
        const url = scriptUrl(source);
        try { worker = new Worker(url, { name: 'aurora-lyric-sync' }); }
        finally { URL.revokeObjectURL(url); }
        const active = worker;
        worker.onerror = () => { if (worker === active) fail(); };
        worker.onmessage = ({ data }) => {
            if (worker !== active) return;
            if (data.done) {
                release();
                sample = null;
                if (!data.first) return done(data);
                first = data.first;
                if (first.alternate) windows = sampleWindows(cues.starts, windows[0], duration, true);
                return start().catch(decode ? passive : fail);
            }
            if (buffer || sample) timer = setTimeout(read, 8);
            else if (data.ready) input.connect(tap);
            else tap.port.postMessage(data.pcm, [data.pcm.buffer]);
        };
        worker.postMessage({ cues, rate, full: !!(buffer || sample), first }, first?.chunk.map(x => x.buffer) || []);
        if (buffer || sample) return;
        tap = new AudioWorkletNode(input.context, 'aurora-lyric-tap', { numberOfOutputs: 0 });
        tap.onprocessorerror = worker.onerror;
        let previousEnd;
        tap.port.onmessage = ({ data: { pcm, end } }) => {
            if (worker !== active) return;
            if (previousEnd && Math.abs(end - previousEnd - pcm.length / (2 * rate)) > .005) {
                return done({ error: '采样中断，保留原始时间轴' });
            }
            previousEnd = end;
            const position = playback.getCurrentTime() - (input.context.currentTime - end);
            send(pcm, position - pcm.length / (2 * rate), position >= playback.playbackState.duration - 0.4);
        };
    }
    Promise.resolve().then(() => {
        if (stopped) return;
        if (!sampleSource || buffer || !windows) return start();
        controller = new AbortController();
        deadline = setTimeout(passive, 20000);
        return fast().catch(passive);
    }).catch(fail);
    return { input, stop };
}
