import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { findBestMatchByMode, releaseAnalysisBuffer } from '../../src/analysis/algorithms.js';
import { parseSliFile } from '../../src/playlist/sli.js';
import { suite, syntheticCases, trackCases } from './cases.mjs';
import { assess, summarize, rollup, compare } from './report.mjs';

const { values } = parseArgs({ options: {
    bgm: { type: 'string' }, blind: { type: 'string' }, compare: { type: 'string' }, record: { type: 'boolean' }
} });
const full = values.bgm !== undefined;
if (values.record && values.compare) throw new Error('Use either --record or --compare');
if (full && !values.bgm.trim()) throw new Error('Provide the BGM directory');
const root = resolve(import.meta.dirname, '../..');
const baseline = values.record ? null : JSON.parse(readFileSync(
    values.compare ?? join(import.meta.dirname, 'baseline.json'), 'utf8'));
const output = join(root, 'work', 'loop-benchmark', new Date().toISOString().replaceAll(':', '-'));
const rows = [];
const metadata = { suite, node: process.version, platform: process.platform };
if (baseline && baseline.suite !== suite) throw new Error('Benchmark version mismatch');

function readTrack(folder, id) {
    const file = join(folder, 'bgm_' + id + '.ogg');
    const probe = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
        '-show_entries', 'stream=sample_rate,channels', '-of', 'json', file], { encoding: 'utf8' });
    const { sample_rate: rate, channels } = JSON.parse(probe).streams[0];
    if (Number(rate) !== 44100 || channels !== 2) throw new Error(id + ': expected stereo 44100 Hz');
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 'f32le', 'pipe:1'],
        { maxBuffer: 180 * 1024 ** 2, timeout: 60000 });
    const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    const left = new Float32Array(pcm.length / 2), right = new Float32Array(left.length);
    for (let i = 0; i < left.length; i++) {
        left[i] = pcm[i * 2];
        right[i] = pcm[i * 2 + 1];
    }
    return [left, right];
}

function measure(input) {
    const { source, a, b, mode = 'balanced' } = input;
    try {
        const result = findBestMatchByMode(source, a, b, mode);
        rows.push(assess(input, result));
    } finally {
        releaseAnalysisBuffer(source);
    }
}

const tracks = [];
if (full) {
    const folder = resolve(values.bgm);
    const hash = createHash('sha256');
    metadata.ffmpeg = execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' }).split(/\s+/)[2];
    for (let n = 1; n <= 24; n++) {
        const id = String(n).padStart(2, '0');
        const file = join(folder, 'bgm_' + id + '.ogg');
        const sli = await parseSliFile({ text: () => readFileSync(file + '.sli', 'utf8') });
        if (sli.status !== 'valid') throw new Error(id + ': ' + sli.error);
        const { fromSamples: end, toSamples: start } = sli;
        hash.update(JSON.stringify([id, start, end])).update(readFileSync(file));
        tracks.push({ id, start, end });
    }
    metadata.corpus = hash.digest('hex');
    if (baseline && baseline.corpus !== metadata.corpus) {
        throw new Error('BGM or SLI mismatch. Use --record for an independent report.');
    }
}

for (const input of syntheticCases()) measure(input);
console.log('Synthetic:', rows.length);
for (const { id, start, end } of tracks) {
    const data = readTrack(resolve(values.bgm), id);
    for (const input of trackCases(id, data, 44100, start, end)) measure(input);
    console.log('BGM ' + id + '/24');
}

function readStereoFile(file) {
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '2', '-ar', '44100', '-f', 'f32le', 'pipe:1'],
        { maxBuffer: 256 * 1024 ** 2, timeout: 60000 });
    const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    const frames = Math.floor(pcm.length / 2);
    const left = new Float32Array(frames), right = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
        left[i] = pcm[i * 2];
        right[i] = pcm[i * 2 + 1];
    }
    return { sampleRate: 44100, numberOfChannels: 2, duration: frames / 44100, getChannelData: c => c === 0 ? left : right };
}

function runBlind(candidatesPath) {
    const data = JSON.parse(readFileSync(resolve(candidatesPath), 'utf8'));
    const perturbations = [
        ['small', 0.35, -0.25],
        ['large', -0.80, 0.65],
        ['beatlike', 0.50, 0.00],
        ['wide-short', 1.25, -1.25],
        ['wide-long', -1.25, 1.25]
    ];
    const groups = [
        ['tierA', (data.tier_a ?? []).filter(t => t.seam)],
        ['tierB', (data.tier_b ?? []).filter(t => t.seam)]
    ];
    const rowsOut = [];
    for (const [tier, list] of groups) {
        for (const tr of list) {
            const source = readStereoFile(tr.path);
            const aStar = tr.seam.a_sec, bStar = tr.seam.b_sec, tStar = tr.seam.t_true_sec;
            try {
                for (const [name, da, db] of perturbations) {
                    const ra = Math.max(0.05, Math.min(source.duration - 1, aStar + da));
                    const rb = Math.max(ra + 1, Math.min(source.duration - 0.05, bStar + db));
                    const res = findBestMatchByMode(source, ra, rb, 'balanced');
                    const predT = res.detail?.periodSamples != null ? res.detail.periodSamples / 44100 : res.end - res.start;
                    const errMs = Math.abs(predT - tStar) * 1000;
                    const accepted = res.confidence >= 30;
                    rowsOut.push({ tier, id: tr.id, genre: tr.genre, perturbation: name, accepted,
                        confidence: Number(res.confidence.toFixed(1)), errMs: Number(errMs.toFixed(2)),
                        ok5: accepted && errMs <= 5, elapsedMs: Number(res.elapsedMs.toFixed(2)) });
                }
            } finally {
                releaseAnalysisBuffer(source);
            }
        }
    }
    const controls = [];
    for (const tr of (data.negative_controls ?? []).slice(0, 6)) {
        const source = readStereoFile(tr.path);
        try {
            const ra = Math.max(10, Math.min(source.duration - 60, source.duration * 0.25));
            const rb = Math.max(ra + 15, Math.min(source.duration - 10, ra + Math.max(25, Math.min(50, source.duration * 0.4))));
            const res = findBestMatchByMode(source, ra, rb, 'balanced');
            controls.push({ id: tr.id, genre: tr.genre, accepted: res.confidence >= 30,
                confidence: Number(res.confidence.toFixed(1)), elapsedMs: Number(res.elapsedMs.toFixed(2)) });
        } finally {
            releaseAnalysisBuffer(source);
        }
    }
    const ok5 = rowsOut.filter(r => r.ok5).length;
    const wrongAccept = rowsOut.filter(r => r.accepted && !r.ok5).length;
    const rejected = rowsOut.filter(r => !r.accepted).length;
    return { total: rowsOut.length, ok5, wrongAccept, rejected,
        controlsAccepted: controls.filter(c => c.accepted).length, controlsTotal: controls.length, rows: rowsOut, controls };
}

const groups = summarize(rows);
const totals = rollup(groups);
const report = { ...metadata, groups, totals };
const changes = baseline ? compare(baseline, report) : [];
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'cases.json'), JSON.stringify(rows, null, 2) + '\n', { flag: 'wx' });
writeFileSync(join(output, 'summary.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
if (values.blind) {
    const blindReport = runBlind(values.blind);
    writeFileSync(join(output, 'blind.json'), JSON.stringify(blindReport, null, 2) + '\n', { flag: 'wx' });
    console.log('Blind MP3:', `${blindReport.ok5}/${blindReport.total} ok<=5ms, ${blindReport.wrongAccept} wrongAccept, ${blindReport.rejected} rejected, controls ${blindReport.controlsAccepted}/${blindReport.controlsTotal} accepted`);
}
console.table(Object.entries(groups).map(([group, { exceptions, ...stats }]) => {
    const previous = baseline?.groups[group];
    const delta = previous ? { deltaP50ms: Number((stats.p50ms - previous.p50ms).toFixed(2)) } : {};
    return { group, ...stats, ...delta };
}));
console.log('Totals:', JSON.stringify(totals));
console.log('Report:', output);
if (baseline) console.log('Changes:', changes.length, 'Regressions:', changes.filter(c => c.regression).length);
if (changes.length) console.table(changes);
if (changes.some(change => change.regression)) process.exitCode = 1;
