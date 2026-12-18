import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectFirst, confirmPair } from '../src/lyrics/sync-confidence.js';
import { openSample, sameRecording } from '../src/lyrics/sync-range.js';
import { mp3Fixture } from './helpers/mp3.mjs';

test('the K3 first pass distinguishes normal timing, silence and signed offsets', () => {
    const times = Array.from({length:50}, (_,i) => 360 + i*45 + i*i*7%40);
    const starts = times.concat(times.map(t => t + 3000));
    const cues = { starts, lines: starts.map(t => [t*10, t*10+220]) };
    function excerpt(offset) {
        const f = Array.from({length:9}, () => new Float32Array(2994));
        for (const t of times) {
            const at = t + 9 + offset;
            f[0][at] = 1;
            f[1].fill(1, at, at+22);
        }
        return f;
    }
    assert.deepEqual(inspectFirst(excerpt(0), cues, 0), {normal:true});
    assert.deepEqual(inspectFirst(excerpt(0).map(x => x.fill(0)), cues, 0), {});
    for (const offset of [-50, 50]) {
        const first = excerpt(offset);
        const gate = inspectFirst(first, cues, 0);
        assert.equal(gate.ask, true);
        assert.equal(confirmPair([first, first], cues, [0,3000], gate.original), offset * 10);
        assert.equal(confirmPair([first, excerpt(-offset)], cues, [0,3000], gate.original), null);
    }
});

test('cross-source verification rejects silence, unrelated recordings and distant matches', () => {
    const x = Array.from({length:200},(_,i) => Math.sin(i*i));
    assert.equal(sameRecording(x,x), true);
    assert.equal(sameRecording(x,x.slice(20).concat(x.slice(0,20))), false);
    assert.equal(sameRecording(x,x.slice().reverse()), false);
    assert.equal(sameRecording(x,x.map(()=>0)), false);
});

test('auxiliary sampling cancels ignored ranges, wrong offsets and inconsistent sizes', async t => {
    for (const [status,range] of [[200,null],[206,'bytes 1-4096/5000'],[206,'bytes 0-4095/3000']]) {
        let cancelled = false;
        const mock = t.mock.method(globalThis,'fetch',async (_,options) => {
            assert.equal(options.headers.Range,'bytes=0-4095');
            assert.equal(options.credentials,'omit');
            return new Response(new ReadableStream({cancel(){cancelled=true;}}),
                {status,headers:{'content-range':range}});
        });
        await assert.rejects(openSample({url:'https://cdn.test/test.mp3'},100,new AbortController().signal),/range/);
        assert.equal(cancelled,true);
        mock.mock.restore();
    }
});

test('a VBR stream or conflicting duration never triggers a sample download', async t => {
    for (const tag of ['Xing','Info']) {
        const header = new Uint8Array(4096);
        header.set(new Uint8Array(mp3Fixture({tag,bitrate:128})));
        const mock = t.mock.method(globalThis,'fetch',async () => new Response(header,
            {status:206,headers:{'content-range':'bytes 0-4095/1600000'}}));
        await assert.rejects(openSample({url:'https://cdn.test/test.mp3'},100,new AbortController().signal),/Unusable/);
        assert.equal(mock.mock.callCount(),1);
        mock.mock.restore();
    }
});
