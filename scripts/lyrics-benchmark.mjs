import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { parseLyricsToArray, selectNeteaseLyricTracks } from '../src/lyrics/parser.js';
import { buildLyricTimeline } from '../src/lyrics/timeline.js';

// Synthetic labels only. Vary length, source offset and whether YRC has its own subtitle.
const times = [];
let recovered = 0, controls = 0;
function replay(body, original, offset, paired, next = 'next record') {
    const tracks = selectNeteaseLyricTracks({
        lrc: { lyric: '[00:01.00]previous record\n[00:05.00]' + original + '\n[00:09.00]' + next },
        yrc: { lyric: ['previous record', body, next].map((txt, i) => {
            const t = 1000 + 4000 * i + offset;
            return '[' + t + ',800]' + Array.from(txt, (c, j) => '(' + (t + 20 * j) + ',20,0)' + c).join('');
        }).join('\n') },
        tlyric: { lyric: '[00:05.00]ordinary' },
        romalrc: { lyric: '[00:05.00]reading' },
        ytlrc: { lyric: paired ? '[00:0' + Math.floor((5000 + offset) / 1000) + '.' +
            String((5000 + offset) % 1000).padStart(3, '0') + ']native' : '' }
    });
    const t = performance.now();
    const result = buildLyricTimeline(...[tracks.original, tracks.translated, tracks.roman].map(s => parseLyricsToArray(s)), tracks.wordLyrics);
    times.push(performance.now() - t);
    assert.deepEqual(result.rows.flatMap(row => row.words || []), tracks.wordLyrics.flatMap(row => row.words));
    return result;
}

for (const length of [4, 6, 10, 16]) {
    const body = 'unit'.padEnd(length, 'x');
    for (const offset of [-750, -100, 200, 800]) for (const paired of [true, false]) {
        for (const size of [2, length + 1, length * 2]) for (const [left, right] of ['()', '（）']) {
            const suffix = left + '注'.repeat(size) + right;
            const { rows, syncRows } = replay(body, body + suffix, offset, paired);
            assert.equal(rows.length, 3);
            assert.equal(rows[1].txt, body + suffix);
            assert.equal(rows[1].runs.at(-1).text, suffix);
            assert.equal(rows[1].translation, paired ? 'native' : 'ordinary');
            assert.equal(rows[1].roman, 'reading');
            assert.equal(syncRows.find(row => row.words && row.txt === body)?.t, 5 + offset / 1000);
            recovered++;
        }
        for (const [original, next] of [['(' + body + ')'], [body + ' extra'], ['different (extra)'],
            [body + '(extra)', 'extra'], [body + '(' + body + ')'], [body + '(extra）']]) {
            const { rows, syncRows } = replay(body, original, offset, paired, next);
            assert.equal(rows, syncRows, 'unexpected supplemental merge: ' + original);
            controls++;
        }
    }
}
times.sort((a, b) => a - b);
console.log('lyrics-v1: %d recovered, %d controls unchanged. Timeline P50/P95: %s/%s ms',
    recovered, controls, ...[.5, .95].map(q => times[Math.floor(times.length * q)].toFixed(3)));
