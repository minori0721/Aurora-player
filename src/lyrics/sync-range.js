import { findSampleFrame, mp3AudioOffset, parseMp3StreamInfo } from '../audio/mp3.js';

function requireSample(ok) {
    if (!ok) throw new Error('Unusable lyric sample');
}

// A bounded reader, independent of the native player's network and seek state.
export async function openSample({ url, blob }, duration, signal) {
    let total = blob?.size, remaining = 2600000;
    async function read(start, end) {
        signal.throwIfAborted();
        const length = end - start;
        requireSample(length > 0 && length <= remaining);
        remaining -= length;
        if (blob) return blob.slice(start, end).arrayBuffer();
        const response = await fetch(url, {
            headers: { Range: 'bytes=' + start + '-' + (end - 1) }, signal, priority: 'low',
            credentials: 'omit', referrerPolicy: 'no-referrer'
        });
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range'));
        if (response.status !== 206 || !match || +match[1] !== start || +match[2] !== end - 1
            || !Number.isSafeInteger(+match[3]) || +match[3] < end || total && total !== +match[3]
            || Number(response.headers.get('content-length')) > length) {
            await response.body?.cancel();
            throw new Error('Invalid sample range');
        }
        total = +match[3];
        const reader = response.body.getReader(), bytes = new Uint8Array(length);
        let used = 0;
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                bytes.set(value, used);
                used += value.length;
            }
            requireSample(used === length);
            return bytes.buffer;
        } finally { await reader.cancel(); }
    }
    const header = await read(0, 4096), tag = mp3AudioOffset(header);
    requireSample(tag !== null && tag <= 64*1024*1024 && tag + 4096 <= total);
    const timing = {};
    let info = parseMp3StreamInfo(header, timing);
    if (!info && tag) {
        info = parseMp3StreamInfo(await read(tag, tag + 4096), timing);
        timing.offset += tag;
    }
    requireSample(info?.mode === 'CBR' && info.bitrateKbps <= 320 && timing.shift > 0);
    const scale = info.bitrateKbps * 125, base = timing.offset;
    requireSample(Math.abs(info.duration - duration) < .5 && Math.abs((total - base) / scale - duration) < .5);
    return async function decode(time, seconds = 30) {
        // Start after the Info frame even for a window at zero: a decoder seeing Info
        // may trim delay itself. Find two consecutive matching MPEG-1 Layer III frames.
        const start = base + Math.max(4, Math.floor(scale * (time - .75)));
        const end = Math.min(total, base + Math.ceil(scale * (time + seconds + .2)));
        const raw = await read(start, end), p = findSampleFrame(raw, info);
        requireSample(p >= 0);
        const origin = (start + p - base) / scale - timing.shift;
        signal.throwIfAborted();
        const buffer = await new OfflineAudioContext(2, 1, 8000).decodeAudioData(raw.slice(p));
        signal.throwIfAborted();
        const offset = Math.round((time - origin) * 8000);
        requireSample(offset >= 0 && offset + seconds * 8000 <= buffer.length);
        return { buffer, offset };
    };
}

// A different recording can have the same duration. Require a distinct, near-zero
// correlation peak between the live and reference log-energy envelopes (10 ms bins).
export function sameRecording(live, reference) {
    let peak = -1, lag = 0, remote = -1;
    for (let d = -40; d <= 40; d++) {
        let x = 0, y = 0, xx = 0, yy = 0, xy = 0;
        const n = live.length - 80;
        for (let i = 40; i < live.length - 40; i++) {
            const a = live[i], b = reference[i+d];
            x += a; y += b; xx += a*a; yy += b*b; xy += a*b;
        }
        const corr = (xy - x*y/n) / Math.sqrt((xx - x*x/n) * (yy - y*y/n));
        if (corr > peak) { peak = corr; lag = d; }
        if (Math.abs(d) > 10) remote = Math.max(remote, corr);
    }
    return peak >= .82 && Math.abs(lag) <= 6 && peak - remote >= .08;
}
