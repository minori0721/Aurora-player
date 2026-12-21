import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { findBestMatchByMode, releaseAnalysisBuffer } from '../../src/analysis/algorithms.js';
import { parseSliFile } from '../../src/playlist/sli.js';
import { suite, syntheticCases, trackCases } from './cases.mjs';
import { assess, summarize, compare } from './report.mjs';

const { values } = parseArgs({ options: {
    bgm: { type: 'string' }, compare: { type: 'string' }, record: { type: 'boolean' }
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

const groups = summarize(rows);
const report = { ...metadata, groups };
const changes = baseline ? compare(baseline, report) : [];
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'cases.json'), JSON.stringify(rows, null, 2) + '\n', { flag: 'wx' });
writeFileSync(join(output, 'summary.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.table(Object.entries(groups).map(([group, { exceptions, ...stats }]) => {
    const previous = baseline?.groups[group];
    const delta = previous ? { deltaP50ms: Number((stats.p50ms - previous.p50ms).toFixed(2)) } : {};
    return { group, ...stats, ...delta };
}));
console.log('Report:', output);
if (baseline) console.log('Changes:', changes.length, 'Regressions:', changes.filter(c => c.regression).length);
if (changes.length) console.table(changes);
if (changes.some(change => change.regression)) process.exitCode = 1;
