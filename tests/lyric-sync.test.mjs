import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createLyricSync } from '../src/lyrics/sync.js';
import { findSyncRecord, saveSyncRecord } from '../src/lyrics/sync-records.js';
import { analyzeLyrics, sampleWindows } from '../src/lyrics/sync-audio.js';
import { confirmedOffset, segmentScore } from '../src/lyrics/sync-score.js';
import { confirmPair, inspectFirst } from '../src/lyrics/sync-confidence.js';
import { createHost } from './helpers/host.mjs';
import { createCache } from '../src/storage/cache.js';
import { createMemoryIndexedDb } from './helpers/indexeddb.mjs';

function fixture(t, extra = {}, settings) {
    const {host} = createHost(readFileSync(new URL('../src/index.html',import.meta.url),'utf8')), workers = [];
    class Worker {
        constructor() { workers.push(this); }
        terminate() { this.stopped = true; }
        postMessage(data) { this.data = data; }
        finish(ms) {
            const first = this.data.first;
            this.onmessage({data:first ? {done:true,ms:first.ms===ms?ms:null} : {done:true,first:{ms,chunk:[]}}});
        }
    }
    for (const [key,value] of Object.entries({Worker,window:host,document:host.document,localStorage:host.localStorage,...extra})) {
        const old = Object.getOwnPropertyDescriptor(globalThis,key);
        Object.defineProperty(globalThis,key,{configurable:true,value});
        t.after(() => old ? Object.defineProperty(globalThis,key,old) : delete globalThis[key]);
    }
    const el = id => document.getElementById('sync-' + id);
    const playback = { playbackState:{isPlaying:true}, audioBuffer:{sampleRate:44100,duration:100,length:4410000}, getCurrentTime:()=>10 };
    if (settings) localStorage.setItem('aurora.lyricSync', JSON.stringify(settings));
    const sync = createLyricSync(playback,'',()=>{});
    const rows = Array.from({length:10},(_,i)=>({t:i*10,txt:'line '+i,
        words:Array.from({length:16},(_,j)=>({start:i*10000+j*200,dur:150}))}));
    sync.bind();
    sync.load(rows,'a');
    const change = (name,checked) => el(name).onchange({target:{checked}});
    return {sync,rows,workers,el,change,playback};
}

test('migration and late IDB reads cannot overwrite a different track or a newer manual adjustment', async t => {
    const { sync, rows, el, playback } = fixture(t, { indexedDB: createMemoryIndexedDb() }, { detect: false });
    el('later').click();
    sync.load(rows, 'b');
    el('earlier').click();
    const offsets = [];
    const next = createLyricSync(playback, '', () => offsets.push(next.offset), createCache());
    next.bind();
    next.load(rows, 'a');
    next.load(rows, 'b');
    await new Promise(done => setImmediate(done));
    assert.deepEqual(offsets, [-0.05]);
    next.load(rows, 'a');
    el('earlier').click();
    await next.flush();
    assert.equal(next.offset, -0.05);
    next.load(rows, 'a');
    await new Promise(done => setImmediate(done));
    assert.equal(next.offset, -0.05);
});

test('manual offsets take priority; track version and lyric changes invalidate the record', async t => {
    const {sync,rows,el,workers,change} = fixture(t);
    el('earlier').click();
    assert.equal(sync.offset,-.05);
    sync.load(rows,'b');
    assert.equal(sync.offset,0);
    sync.load(rows,'a');
    change('auto',true);
    await Promise.resolve();
    assert.equal(sync.offset,-.05);
    assert.equal(workers.length,0);
    rows[1].words[0].start++;
    sync.load(rows,'a');
    assert.equal(sync.offset,0);
    sync.load();
});

test('hidden, paused and stale analysis cannot apply; auto never replaces a manual action', async t => {
    const {sync,el,workers,change,playback} = fixture(t);
    change('auto',true);
    await Promise.resolve();
    assert.equal(workers.length,1);
    document.hidden = true;
    sync.update();
    assert.ok(workers[0].stopped);
    workers[0].finish(-500);
    assert.equal(sync.offset,0);
    document.hidden = false;
    playback.playbackState.isPlaying = false;
    sync.update();
    await Promise.resolve();
    assert.equal(workers.length,1);
    playback.playbackState.isPlaying = true;
    sync.update();
    await Promise.resolve();
    el('later').click();
    workers[1].finish(-500);
    assert.equal(sync.offset,.05);
    assert.ok(workers[1].stopped);
});

test('verified estimates wait for a gap and replay from cache; disabling auto keeps manual offsets', async t => {
    const {sync,rows,change,workers,playback,el} = fixture(t);
    change('auto',true);
    await Promise.resolve();
    workers[0].finish(-500);
    workers[1].finish(-500);
    assert.equal(sync.offset,0);
    assert.equal(sync.checkGap(),false);
    playback.getCurrentTime = () => 14;
    assert.equal(sync.checkGap(),true);
    assert.equal(sync.offset,-.5);
    sync.load(rows,'a');
    assert.equal(sync.offset,-.5);
    change('auto',false);
    assert.equal(sync.offset,0);
    change('auto',true);
    assert.equal(sync.offset,-.5);
    assert.equal(workers.length,2);
    change('auto',false);
    el('earlier').click();
    change('auto',true);
    sync.load(rows,'a');
    assert.equal(sync.offset,-.05);
    el('reset').click();
    assert.equal(sync.offset,0);
});

test('weak or conflicting passages leave no saved correction and release workers', async t => {
    const {sync,rows,workers,change} = fixture(t);
    change('auto',true);
    await Promise.resolve();
    workers[0].onmessage({data:{done:true,segment:null}});
    assert.equal(workers.length,1);
    assert.ok(workers[0].stopped);
    sync.load(rows,'a');
    await Promise.resolve();
    workers[1].finish(-500);
    workers[2].finish(500);
    assert.ok(workers[1].stopped && workers[2].stopped);
    assert.equal(sync.offset,0);
    sync.load(rows,'a');
    await Promise.resolve();
    assert.equal(workers.length,4);
    sync.load();
});

test('LRC stays manual; disabling auto cancels pending corrections', async t => {
    const {sync,rows,change,workers,el} = fixture(t);
    sync.load([{t:1,txt:'plain'}],'plain');
    assert.equal(el('message').textContent, '逐行歌词，仅支持手动调整');
    change('auto',true);
    await Promise.resolve();
    assert.equal(workers.length,0);
    el('later').click();
    assert.equal(sync.offset,.05);
    sync.load(rows,'a');
    await Promise.resolve();
    workers[0].finish(-500);
    workers[1].finish(-500);
    assert.equal(sync.offset,0);
    change('auto',false);
    assert.equal(sync.checkGap(),false);
    sync.load(rows,'a');
    assert.equal(sync.offset,0);
    sync.load();
});

test('timing analysis rejects silence, insufficient words and ambiguous evidence', () => {
    const starts = Array.from({length:100},(_,i)=>500+i*50);
    const silent = Array.from({length:3},()=>new Float32Array(6000));
    assert.equal(segmentScore(silent,{starts:[],lines:[]},0),null);
    assert.equal(segmentScore(silent,{starts,lines:[]},0),null);
    const score = new Float64Array(601);
    score[259] = 5;
    const part = {score,words:score,best:259};
    assert.equal(confirmedOffset(part,part),-500);
    assert.equal(confirmedOffset(part,{...part,best:300}),null);
    score[100] = 4.8;
    assert.equal(confirmedOffset(part,part),null);
});

test('H12 rescues a weak consistent late word timeline but rejects a conflicting second passage', () => {
    let seed = 9;
    const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
    const starts = [], lines = [], origins = [0, 5000];
    const chunks = origins.map(origin => {
        const f = Array.from({length: 9}, () => Float32Array.from({length: 2994}, random));
        const strength = random() * .55 + .08, energy = random() * .13;
        for (let i = 0; i < 9; i++) {
            const a = 390 + 248 * i + Math.floor(40 * random()), b = a + 130 + Math.floor(60 * random());
            lines.push([(origin + a) * 10, (origin + b) * 10]);
            // Singing precedes the lyric by 222 frames, with a 9-frame onset bias.
            for (let j = a; j < b; j++) f[1][j - 222] += energy;
            for (let j = a; j < b; j += 15 + Math.floor(25 * random())) {
                starts.push(origin + j);
                const at = j - 213 + Math.floor(random() * 5) - 2;
                for (let h = 0; h < 3; h++) f[0][at + h] += strength;
            }
        }
        return f;
    });
    const cues = {starts, lines};
    const gate = inspectFirst(chunks[0], cues, origins[0]);
    assert.equal(gate.ask, true);
    assert.equal(confirmPair(chunks, cues, origins, gate.original), -2210);
    assert.equal(confirmPair(chunks, cues, [0, 5100], gate.original), null);
});

test('a cancelled worker and a late press cannot edit the next song', async t => {
    const {sync,rows,el,workers,change} = fixture(t);
    change('auto',true);
    await Promise.resolve();
    change('detect',false);
    assert.ok(workers[0].stopped);
    workers[0].finish(-500);
    assert.equal(sync.offset,0);
    const button = el('earlier');
    button.setPointerCapture = () => {};
    button.onpointerdown({button:0,isPrimary:true,pointerId:1});
    sync.load(rows,'next');
    button.onclick({detail:1});
    assert.equal(sync.offset,0);
});

test('fresh settings detect word timing by default, allow a late choice and remember undo', async t => {
    const {sync, workers, el, change, rows} = fixture(t);
    assert.equal(el('detect').checked, true);
    assert.equal(el('message').textContent, '正在检测逐字歌词偏移…');
    await Promise.resolve();
    assert.equal(el('auto').disabled, false);
    assert.equal(el('auto').checked, false);
    workers[0].finish(-1980);
    workers[1].finish(-1980);
    assert.equal(sync.offset, 0);
    assert.equal(el('notice-text').textContent, '逐字歌词可能慢了 1.98 秒');
    assert.equal(el('notice-action').textContent, '提前');
    el('dismiss').click();
    assert.equal(el('notice').hidden, true);
    assert.equal(el('action').hidden, false);
    el('action').click();
    assert.equal(sync.offset, -1.98);
    assert.equal(el('notice-text').textContent, '逐字歌词已提前 1.98 秒');
    assert.equal(el('notice-action').textContent, '撤销');
    el('notice-action').click();
    assert.equal(sync.offset, 0);
    change('auto', true);
    sync.load(rows, 'a');
    await Promise.resolve();
    assert.equal(workers.length, 2);
    assert.equal(sync.offset, 0);
    assert.equal(el('action').hidden, true);
});

test('notice countdown pauses for hover and focus, restarts for undo and stops on dismissal', async t => {
    const {workers, el} = fixture(t);
    const animations = [];
    el('notice-progress').animate = (frames, duration) => {
        const animation = {
            duration, play() { this.state = 'running'; }, pause() { this.state = 'paused'; },
            cancel() { this.state = 'cancelled'; }
        };
        animations.push(animation);
        return animation;
    };
    await Promise.resolve();
    workers[0].finish(-1980);
    workers[1].finish(-1980);
    const notice = el('notice');
    assert.equal(animations[0].duration, 10000);
    notice.onpointerenter({pointerType: 'mouse'});
    assert.equal(animations[0].state, 'paused');
    notice.dispatchEvent({type: 'focusin'});
    notice.onpointerleave();
    assert.equal(animations[0].state, 'paused');
    notice.dispatchEvent({type: 'focusout', relatedTarget: null});
    assert.equal(animations[0].state, 'running');
    el('notice-action').click();
    assert.equal(animations[0].state, 'cancelled');
    assert.equal(animations[1].duration, 8000);
    el('dismiss').click();
    assert.equal(animations[1].state, 'cancelled');
});

test('disabling detection persists across reloads and takes precedence over defaults', async t => {
    const {sync, workers, el, change, rows, playback} = fixture(t);
    change('detect', false);
    sync.load();
    const reloaded = createLyricSync(playback, '', () => {});
    reloaded.bind();
    reloaded.load(rows, 'a');
    await Promise.resolve();
    assert.equal(el('detect').checked, false);
    assert.equal(el('auto').disabled, true);
    assert.equal(workers.length, 0);
});

for (const enabled of [false, true]) {
    test('preserves the old single-switch preference: ' + enabled, async t => {
        const {sync, workers, el} = fixture(t, {}, {auto:enabled});
        await Promise.resolve();
        assert.equal(el('detect').checked, enabled);
        assert.equal(el('auto').checked, enabled);
        assert.equal(workers.length, Number(enabled));
        sync.load();
    });
}

test('default detection skips stream sampling for line lyrics and sparse word timing', async t => {
    const {sync, workers, el, playback, rows} = fixture(t);
    let requests = 0;
    Object.assign(playback, {audioBuffer:null, streamSource:{context:{sampleRate:44100}},
        canWarmNextStream:true, lyricSampleSource() { requests++; }});
    playback.playbackState.duration = 100;
    sync.load(rows.map(({t,txt})=>({t,txt})), 'plain');
    await Promise.resolve();
    assert.equal(el('message').textContent, '逐行歌词，仅支持手动调整');
    sync.load(rows.slice(0, 2), 'sparse');
    await Promise.resolve();
    assert.equal(el('message').textContent, '逐字时间不足，仅支持手动调整');
    assert.equal(requests, 0);
    assert.equal(workers.length, 0);
});

test('a secondary candidate is never auto-applied, and switching songs invalidates its prompt', async t => {
    const {sync, workers, el, change, rows, playback} = fixture(t);
    change('detect', true);
    change('auto', true);
    await Promise.resolve();
    playback.getCurrentTime = () => 14;
    workers[0].finish(500);
    workers[1].onmessage({data:{done:true,ms:500,suggestion:true}});
    assert.equal(sync.offset, 0);
    assert.equal(sync.checkGap(), false);
    assert.equal(el('notice-action').textContent, '延后');
    sync.load(rows, 'b');
    assert.equal(el('notice').hidden, true);
    el('action').click();
    assert.equal(sync.offset, 0);
    sync.load();
});

test('turning off only automatic application leaves the same detection job running', async t => {
    const {sync, workers, el, change} = fixture(t);
    change('auto', true);
    await Promise.resolve();
    change('auto', false);
    assert.equal(el('detect').checked, true);
    assert.equal(workers.length, 1);
    assert.ok(!workers[0].stopped);
    workers[0].finish(500);
    workers[1].finish(500);
    assert.equal(sync.offset, 0);
    assert.equal(el('notice').hidden, false);
    el('earlier').click();
    assert.equal(el('notice').hidden, true);
    assert.equal(el('action').hidden, true);
    assert.equal(sync.offset, -.05);
});

test('an automatic correction waits for visible playback and can be undone without another lookup', async t => {
    const {sync, workers, el, change, playback, rows} = fixture(t);
    change('auto', true);
    await Promise.resolve();
    workers[0].finish(-500);
    workers[1].finish(-500);
    playback.getCurrentTime = () => 14;
    document.hidden = true;
    assert.equal(sync.checkGap(), false);
    document.hidden = false;
    assert.equal(sync.checkGap(), true);
    assert.equal(el('notice-action').textContent, '撤销');
    el('action').click();
    assert.equal(sync.offset, 0);
    sync.load(rows, 'a');
    await Promise.resolve();
    assert.equal(workers.length, 2);
    assert.equal(sync.offset, 0);
});

test('lightweight analysis skips sparse passages and requires two consistent estimates', () => {
    const starts = Array.from({length:120},(_,i)=>500+i*36+(i*i*7)%31);
    const all = starts.concat(starts.map(t=>t+6000));
    const windows = sampleWindows(all,0,120);
    assert.ok(windows[0]>=0 && windows[0]<=30);
    assert.ok(windows[1]>=60 && windows[1]<=90);
    assert.equal(sampleWindows(all,65,120),null);
    assert.equal(sampleWindows(starts,0,120),null);
    const lines = all.map(t=>[t*10,t*10+220]);
    const pair = windows.map((t,i)=>{
        const flux = new Float32Array(2994), center = flux.slice(), balance = flux.slice();
        for (const word of starts) {
            const x = word + 6000*i - 100*t - 41;
            if (x<0 || x>=flux.length) continue;
            flux[x] = 1;
            center.fill(1,x,x+22);
        }
        return segmentScore([flux,center,balance],{starts:all,lines},100*t);
    });
    assert.ok(Math.abs(confirmedOffset(...pair)+500)<=30);
});

for (const protocol of ['file:', 'https:']) {
    test(`stream analysis on ${protocol} retries failed worklets and shares one successful registration`, async t => {
        const {workers} = fixture(t, {
            location: {protocol},
            AudioWorkletNode: class { port = {postMessage(){}}; }
        }, {detect:false});
        const urls = [], failures = [];
        const context = {
            sampleRate: 48000,
            audioWorklet: {
                async addModule(url) {
                    urls.push(url);
                    if (urls.length === 1) throw new Error('temporary failure');
                }
            }
        };
        const playback = {streamSource:{context,disconnect(){}},playbackState:{duration:60},getCurrentTime:()=>0};
        const starts = Array.from({length:160},(_,i)=>400+i*30);
        const run = () => analyzeLyrics(playback,'',{starts},result=>failures.push(result));
        const first = run();
        await new Promise(resolve=>setImmediate(resolve));
        first.stop();
        assert.equal(failures.length,1);
        assert.equal(workers.length,0);
        const second = run(), third = run();
        await new Promise(resolve=>setImmediate(resolve));
        second.stop();
        third.stop();
        assert.equal(failures.length,1);
        assert.equal(workers.length,2);
        assert.equal(urls.length,2);
        for (const url of urls) {
            if (protocol === 'file:') {
                assert.match(url,/^data:text\/javascript/);
                assert.match(decodeURIComponent(url),/registerProcessor\('aurora-lyric-tap'/);
            } else assert.match(url,/^blob:/);
        }
    });
}

test('only a confirmed normal result skips analysis on replay; old automatic records expire', async t => {
    const {workers, change, sync, rows} = fixture(t);
    change('auto', true);
    await Promise.resolve();
    workers[0].onmessage({data:{done:true,normal:true}});
    const key = 'aurora.lyricSync.records.normal';
    const [saved] = JSON.parse(localStorage.getItem(key));
    assert.equal(saved.ms, 0);
    assert.equal(saved.manual, false);
    sync.load(rows, 'a');
    await Promise.resolve();
    assert.equal(workers.length, 1);
    localStorage.setItem(key, JSON.stringify([{...saved,version:1}]));
    sync.load(rows, 'a');
    await Promise.resolve();
    assert.equal(sync.offset, 0);
    assert.equal(workers.length, 2);
    sync.load();
});

test('each automatic group evicts only its own oldest entry, never an accepted suggestion', async t => {
    const {workers, el, sync, rows} = fixture(t);
    await Promise.resolve();
    workers[0].finish(-1980);
    workers[1].finish(-1980);
    el('notice-action').click();
    const prefix = 'aurora.lyricSync.records.';
    const [accepted] = JSON.parse(localStorage.getItem(prefix + 'manual'));
    assert.equal(accepted.manual, true);
    const automatic = (key, ms) => ({key, ms, manual: false, version: 2, scope: ''});
    const batch = ms => Array.from({length: 3000}, (_, i) => automatic(ms + ':' + i, ms));
    localStorage.setItem(prefix + 'normal', JSON.stringify(batch(0)));
    localStorage.setItem(prefix + 'corrected', JSON.stringify(batch(500)));
    for (const [group, ms] of [['normal', 0], ['corrected', 500]]) {
        assert.ok(saveSyncRecord(group, automatic(group, ms)));
        const saved = JSON.parse(localStorage.getItem(prefix + group));
        assert.equal(saved.length, 3000);
        assert.equal(saved[0].key, group);
        assert.equal(saved.at(-1).key, ms + ':2998');
    }
    saveSyncRecord(accepted.key, automatic(accepted.key, 0));
    sync.load(rows, 'a');
    assert.equal(sync.offset, -1.98);
    el('reset').click();
    assert.equal(findSyncRecord(accepted.key, true, true, 2, ''), undefined);
    sync.load();
});

test('migration keeps the original list after a partial write and retries without losing manual zero', t => {
    const {sync} = fixture(t);
    sync.load();
    const key = 'aurora.lyricSync.records';
    const entries = [
        {key:'a', manual:true, ms:0, version:1},
        {key:'b', manual:false, scope:'source', ms:-350, version:2},
        {key:'c', manual:false, scope:'source', ms:0, version:2}
    ];
    localStorage.setItem(key, JSON.stringify(entries));
    const write = localStorage.setItem;
    localStorage.setItem = (k, v) => {
        if (k === key + '.corrected') throw new Error('quota');
        write(k, v);
    };
    const get = id => findSyncRecord(id, true, true, 2, 'source');
    assert.deepEqual(get('a'), entries[0]);
    assert.deepEqual(JSON.parse(localStorage.getItem(key)), entries);
    localStorage.setItem = write;
    assert.deepEqual(get('b'), entries[1]);
    assert.equal(localStorage.getItem(key), null);
    for (const entry of entries) assert.deepEqual(get(entry.key), entry);
    assert.equal(findSyncRecord('b', true, false, 2, 'source'), undefined);
    assert.equal(findSyncRecord('c', true, false, 2, 'other'), undefined);
    assert.ok(saveSyncRecord('b', {...entries[1], ms:0}));
    assert.equal(localStorage.getItem(key + '.corrected'), null);
    assert.equal(get('b').ms, 0);
    localStorage.setItem(key, JSON.stringify([{...entries[0], ms:500}, ...entries.slice(1)]));
    assert.equal(get('a').ms, 0);
    assert.equal(get('b').ms, 0);
});

test('stream sample waits for buffer and aborts on hide without retrying the network on resume', async t => {
    const {playback, change, sync} = fixture(t);
    const signals = [];
    const input = {context:{sampleRate:44100}};
    Object.assign(playback, {audioBuffer:null,streamSource:input,canWarmNextStream:false,
        lyricSampleSource(signal) {
            signals.push(signal);
            return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
        }});
    playback.playbackState.duration = 100;
    change('auto', true);
    await Promise.resolve();
    assert.equal(signals.length, 0);
    playback.canWarmNextStream = true;
    sync.update(true);
    await Promise.resolve();
    assert.equal(signals.length, 1);
    document.hidden = true;
    sync.update();
    assert.equal(signals[0].aborted, true);
    document.hidden = false;
    sync.update();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(signals.length, 1);
    assert.equal(playback.streamSource, input);
    assert.equal(playback.playbackState.isPlaying, true);
    assert.equal(sync.offset, 0);
    sync.load();
});

test('a manual edit cancels an unresolved sample lookup; complete PCM never requests a URL', async t => {
    const {playback, change, sync, workers, el} = fixture(t);
    let signal;
    playback.lyricSampleSource = s => { signal = s; return new Promise(()=>{}); };
    change('auto',true);
    await Promise.resolve();
    assert.equal(signal, undefined);
    assert.equal(workers.length,1);
    playback.audioBuffer = null;
    playback.streamSource = {context:{sampleRate:48000}};
    playback.canWarmNextStream = true;
    playback.playbackState.duration = 100;
    sync.update();
    await Promise.resolve();
    el('later').click();
    assert.equal(signal.aborted, true);
    assert.equal(sync.offset,.05);
});

test('automatic confirmation belongs to the recording source, manual preference survives source changes', async t => {
    const {sync,rows,workers,change,el} = fixture(t);
    sync.load(rows,'a','one');
    change('auto',true);
    await Promise.resolve();
    workers[0].onmessage({data:{done:true,normal:true}});
    sync.load(rows,'a','two');
    await Promise.resolve();
    assert.equal(workers.length,2);
    el('earlier').click();
    sync.load(rows,'a','one');
    assert.equal(sync.offset,-.05);
    sync.load();
});
