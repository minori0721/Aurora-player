import test from 'node:test';
import assert from 'node:assert/strict';
import { createLyrics } from '../src/lyrics/controller.js';
import { createMetadata } from '../src/audio/metadata.js';
import { createHost, FakeElement } from './helpers/host.mjs';

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };

class LyricElement extends FakeElement {
    appendChild(child) {
        if (child.fragment) { for (const node of [...child.children]) this.appendChild(node); child.children = []; }
        else { child.parentElement = this; this.children.push(child); }
        return child;
    }
    insertBefore(child, reference) {
        const index = this.children.indexOf(reference);
        if (index < 0) return this.appendChild(child);
        child.parentElement = this;
        this.children.splice(index, 0, child);
        return child;
    }
    remove() { this.parentElement?.removeChild(this); super.remove(); }
}

function fixture(t, preference = 'original', getCurrentTime = () => 0) {
    const { host } = createHost(), previous = new Map();
    host.document.createElement = () => new LyricElement();
    host.document.createTextNode = text => Object.assign(new LyricElement(), { textContent: text });
    host.localStorage.setItem('lyric_mode', preference);
    for (const [key, value] of Object.entries({ document: host.document, localStorage: host.localStorage, requestAnimationFrame: host.requestAnimationFrame })) {
        previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
    t.after(() => { for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
    } });
    const box = new LyricElement(), artist = new LyricElement(), cloud = new FakeElement(), desktop = new FakeElement();
    const inputs = ['original', 'both', 'roma'].map(value => Object.assign(new FakeElement(), { value }));
    const toggle = Object.assign(new FakeElement(), { textContent: '词译音' });
    const symbol = Object.assign(new FakeElement(), { className: 'lyric-mode-symbol' });
    const icon = Object.assign(new FakeElement(), { tagName: 'svg' });
    symbol.appendChild(icon); toggle.appendChild(symbol);
    const requests = [], pending = [];
    const lyrics = createLyrics({
        dom: { el: { lyricBox: box, artist, title: new FakeElement() }, cloudLyricsSwitches: [cloud, desktop], lyricModeInputs: inputs, lyricToggleBtn: toggle },
        playback: { getCurrentTime, playbackState: { duration: 120, isPlaying: false } }, metadata: {}, debug: { log() {} },
        api: { buildApiUrl: path => `https://fixture.invalid${path}` },
        cache: { cachedFetchJson(url, options) { requests.push({ url, options }); return new Promise((resolve, reject) => pending.push(Object.assign(resolve, { reject }))); } }
    });
    t.after(() => lyrics.cancelLocalLyricSession());
    return { lyrics, box, artist, cloud, desktop, inputs, toggle, symbol, icon, host, requests, pending };
}

const original = '[00:00.000]original\n[00:02.000]next';
const translated = '[00:00.000]translation\n[00:02.000]next translation';
const roman = '[00:00.000]roman\n[00:02.000]next roman';

test('quality supplementation reuses badges and does not accumulate whitespace or replace artist links', t => {
    const f = fixture(t), link = new LyricElement();
    link.className = 'music-link'; link.textContent = 'Example';
    f.artist.appendChild(link);
    f.lyrics.setArtistTag('source', 'MP3');
    const source = f.artist.querySelector('.tag-source'), quality = f.artist.querySelector('.tag-quality');
    for (let i = 0; i < 100; i++) f.lyrics.setArtistTag('source', 'MP3 320kbps');
    assert.deepEqual(f.artist.children, [link, source, quality]);
    assert.equal(quality.textContent, 'MP3 320kbps');
    assert.equal(quality.title, 'MP3 320kbps');
    assert.equal(source.title, 'source');
    f.lyrics.setArtistTag('', 'MP3 320kbps');
    assert.deepEqual(f.artist.children, [link, quality]);
    f.lyrics.setArtistTag('new source', 'FLAC 192kHz/24bit');
    assert.deepEqual(f.artist.children.map(node => node.className), ['music-link', 'tag-source', 'tag-quality']);
    assert.equal(f.artist.children[2], quality);
    assert.equal(quality.title, 'FLAC 192kHz/24bit');
    f.lyrics.setArtistTag('', '');
    assert.deepEqual(f.artist.children, [link]);
});

test('long local artist names have an independent text block and keep quality badges separate', t => {
    const f = fixture(t), title = new FakeElement();
    const metadata = createMetadata({ dom: { el: { artist: f.artist, title } }, covers: { setMainCover() {} }, lyrics: {} });
    const artist = '花澤さくら / 紫咲ほたる / Camden Cox / Karen Harding / <script>not markup</script>';
    metadata.applyMetadata({ title: 'A long local title', artist }, 'local');
    const names = f.artist.querySelector('.track-artist-names');
    assert.equal(names.textContent, artist); assert.equal(names.title, artist);
    f.lyrics.setArtistTag('本地文件', 'FLAC 192kHz/24bit');
    assert.deepEqual(f.artist.children.map(node => node.className), ['track-artist-names', 'tag-source', 'tag-quality']);
    assert.equal(f.artist.children[0], names);
});

test('replacing artist contents recreates only the new track badges and accepts empty values', t => {
    const f = fixture(t);
    f.lyrics.setArtistTag(null, undefined);
    assert.equal(f.artist.children.length, 0);
    f.lyrics.setArtistTag('first source', 'MP3');
    const previous = f.artist.querySelector('.tag-quality');
    f.artist.replaceChildren();
    f.lyrics.setArtistTag('second source', 'FLAC 44.1kHz/16bit');
    assert.equal(f.artist.children.length, 2);
    assert.notEqual(f.artist.querySelector('.tag-quality'), previous);
    assert.equal(f.artist.querySelector('.tag-quality').textContent, 'FLAC 44.1kHz/16bit');
});

test('empty lyrics disable every mode and unavailable selections cannot change the preference', t => {
    const f = fixture(t, 'roma');
    f.lyrics.resetTrackLyrics();
    assert.deepEqual(f.inputs.map(input => [input.checked, input.disabled]), [[false, true], [false, true], [false, true]]);
    for (const mode of ['original', 'both', 'roma']) assert.equal(f.lyrics.setLyricDisplayMode(mode), false);
    assert.equal(f.host.localStorage.getItem('lyric_mode'), 'roma');
    f.lyrics.parseAndRenderLyrics(original, 'test');
    f.inputs[1].checked = true;
    assert.equal(f.lyrics.setLyricDisplayMode('both'), false);
    assert.deepEqual(f.inputs.map(input => [input.checked, input.disabled]), [[true, false], [false, true], [false, true]]);
    assert.equal(f.lyrics.lyricDisplayMode, 'roma');
    assert.equal(f.box.querySelector('.lyric-translation'), null);
});

test('direct mode selection replaces only subtitles, preserving original and timed-word nodes', t => {
    const f = fixture(t);
    f.lyrics.parseAndRenderLyrics(original, 'test', translated, roman,
        [{ t: 0, words: [{ txt: 'original', start: 0, dur: 1000 }] }]);
    const first = f.box.children[0], word = first.querySelector('.yrc-char');
    assert.equal(f.lyrics.setLyricDisplayMode('both'), true);
    assert.equal(first.querySelector('.lyric-translation').textContent, 'translation');
    assert.equal(f.lyrics.setLyricDisplayMode('roma'), true);
    assert.equal(first.querySelectorAll('.lyric-translation').length, 1);
    assert.equal(first.querySelector('.lyric-translation').textContent, 'roman');
    assert.equal(first.querySelector('.yrc-char'), word);
    assert.equal(f.box.children[0], first);
    assert.deepEqual(f.inputs.map(input => [input.checked, input.disabled]), [[false, false], [false, false], [true, false]]);
    assert.equal(f.host.localStorage.getItem('lyric_mode'), 'roma');
    assert.equal(f.lyrics.setLyricDisplayMode('original'), true);
    assert.equal(first.querySelector('.lyric-translation'), null);
    assert.equal(first.querySelector('.yrc-char'), word);
});

test('a static trailing YRC aside survives mode changes and leaves timed spans intact', t => {
    const f = fixture(t, 'both');
    const words = [{ txt: 'sample', start: 1000, dur: 1000 },
        ...['（', 'echo', '）'].map(txt => ({ txt, start: 2000, dur: 0 }))];
    f.lyrics.parseAndRenderLyrics('[00:01.00]sample（echo）', 'test', '[00:01.00]translation',
        '[00:01.00]reading', [{ t: 1, words }, { t: 2, words: [{ txt: 'next', start: 2000, dur: 500 }] }]);
    const [first, next] = f.box.children;
    const phrase = first.querySelector('.lyric-phrase');
    assert.equal(phrase.textContent, '（echo）');
    assert.equal(first.querySelectorAll('.yrc-char').length, 1);
    assert.equal(first.querySelector('.yrc-char').textContent, 'sample');
    assert.equal(first.querySelector('.lyric-translation').textContent, 'translation');
    f.lyrics.setLyricDisplayMode('roma');
    assert.equal(first.querySelector('.lyric-translation').textContent, 'reading');
    assert.equal(first.querySelector('.lyric-phrase'), phrase);
    f.lyrics.refreshLyricHighlightAndCenter(true, 1.999);
    assert.ok(first.classList.contains('active'));
    f.lyrics.refreshLyricHighlightAndCenter(false, 2);
    assert.ok(next.classList.contains('active'));
});

test('whole-line fallback preserves repeated word rows, subtitles and transitions past passive text', t => {
    const f = fixture(t, 'both');
    const timed = [1, 5, 9, 23].map(t => {
        const dur = t === 9 ? 3000 : 750;
        return { t, words: [...'甲乙丙丁'].map((txt, j) => ({ txt, start: t * 1000 + j * dur, dur })) };
    });
    f.lyrics.parseAndRenderLyrics('[00:01.00]甲乙丙丁\n[00:05.00]甲乙丙丁\n[00:09.00]甲乙丙丁\n[00:12.00]alternate\n[00:23.00]甲乙丙丁',
        'test', '[00:09.00]translation', '[00:09.00]reading', timed);
    const [first, second, long, passive, last] = f.box.children;
    for (const line of [first, second, last]) assert.equal(line.querySelectorAll('.yrc-char').length, 4);
    assert.equal(long.querySelector('.yrc-char'), null);
    assert.equal(long.querySelector('.lyric-original').textContent, '甲乙丙丁');
    assert.equal(long.querySelector('.lyric-translation').textContent, 'translation');
    assert.equal(Number(long.dataset.lyricTime), 9);
    f.lyrics.refreshLyricHighlightAndCenter(true, 12.1);
    assert.ok(long.classList.contains('active'));
    assert.ok(!passive.classList.contains('active'));
    assert.equal(f.lyrics.getNextLyricTime(), 23);
    f.lyrics.setLyricDisplayMode('roma');
    assert.equal(long.querySelector('.lyric-translation').textContent, 'reading');
    f.lyrics.refreshLyricHighlightAndCenter(false, 23);
    assert.ok(last.classList.contains('active'));
    f.lyrics.refreshLyricHighlightAndCenter(true, 5);
    assert.ok(second.classList.contains('active'));
});

test('passive rows remain readable and do not steal word highlighting during playback or seek', t => {
    const f = fixture(t, 'both');
    const w = [1, 6].map(t => ({ t, words: [{ txt: 'native ' + t, start: t * 1000, dur: 3000 }] }));
    f.lyrics.parseAndRenderLyrics('[00:01.09]alternative\n[00:04.50]吉他：A', 'test',
        '[00:01.09]translation', '[00:01.09]reading', w);
    const [first, plain, credit, last] = f.box.children;
    assert.equal(plain.querySelector('.lyric-translation').textContent, 'translation');
    assert.ok(credit);
    assert.equal(f.lyrics.getNextLyricTime(), 6);
    f.lyrics.refreshLyricHighlightAndCenter(false, 1.5);
    assert.ok(first.classList.contains('active'));
    f.lyrics.refreshLyricHighlightAndCenter(true, 6.5);
    assert.ok(last.classList.contains('active'));
    f.lyrics.setLyricDisplayMode('roma');
    assert.equal(plain.querySelector('.lyric-translation').textContent, 'reading');
    f.lyrics.refreshLyricHighlightAndCenter(true, 2);
    assert.ok(first.classList.contains('active'));
    assert.equal(f.lyrics.getNextLyricTime(), 6);
});

test('a delayed LRC cue uses the same time for browsing, seeking and highlighting', t => {
    let time = 0;
    const f = fixture(t, 'both', () => time);
    const words = [{ t: 68.13, words: [{ txt: 'first', start: 68130, dur: 2520 }] },
        { t: 75.81, words: [{ txt: 'next', start: 75810, dur: 500 }] }];
    f.lyrics.parseAndRenderLyrics('[01:08.678]passive\n[01:10.281]continued', 'test',
        '[01:10.281]translation', '[01:10.281]reading', words);
    const [first, passive, delayed, next] = f.box.children;
    assert.equal(Number(passive.dataset.time), 68.678);
    assert.equal(Number(delayed.dataset.time), 70.65);
    assert.equal(Number(delayed.dataset.lyricTime), 70.65);
    assert.equal(Number(next.dataset.time), 75.81);
    assert.equal(f.lyrics.originalLyricsArr.find(r => r.txt === 'continued').t, 70.281);
    f.lyrics.refreshLyricHighlightAndCenter(true, 70.649);
    assert.ok(first.classList.contains('active'));
    time = Number(delayed.dataset.time);
    f.lyrics.refreshLyricHighlightAndCenter(true);
    assert.ok(delayed.classList.contains('active'));
    assert.equal(delayed.querySelector('.lyric-translation').textContent, 'translation');
    f.lyrics.setLyricDisplayMode('roma');
    assert.equal(delayed.querySelector('.lyric-translation').textContent, 'reading');
    assert.equal(f.lyrics.getNextLyricTime(), 75.81);
});

test('missing extra text falls back to original without overwriting the preferred mode', t => {
    const f = fixture(t, 'roma');
    f.lyrics.parseAndRenderLyrics(original, 'test', translated, roman);
    assert.equal(f.lyrics.effectiveLyricDisplayMode, 'roma');
    f.lyrics.resetTrackLyrics();
    f.lyrics.parseAndRenderLyrics(original, 'test');
    assert.equal(f.lyrics.effectiveLyricDisplayMode, 'original');
    assert.equal(f.lyrics.lyricDisplayMode, 'roma');
    assert.deepEqual(f.inputs.map(input => [input.checked, input.disabled]), [[true, false], [false, true], [false, true]]);
    assert.equal(f.lyrics.setLyricDisplayMode('both'), false);
    assert.equal(f.lyrics.setLyricDisplayMode('invalid'), false);
    assert.equal(f.host.localStorage.getItem('lyric_mode'), 'roma');
    f.lyrics.parseAndRenderLyrics(original, 'test', '', roman);
    assert.equal(f.inputs[2].checked, true);
    assert.equal(f.box.querySelector('.lyric-translation').textContent, 'roman');
});

test('plain lyrics use the same selection and failed preference storage does not block rendering', t => {
    const f = fixture(t, 'invalid');
    f.lyrics.parseAndRenderLyrics('plain original', 'test', 'plain translation', 'plain roman');
    f.host.localStorage.setItem = () => { throw new Error('storage unavailable'); };
    assert.equal(f.lyrics.setLyricDisplayMode('both'), true);
    assert.match(f.box.innerHTML, /plain original/);
    assert.match(f.box.innerHTML, /plain translation/);
    assert.equal(f.artist.querySelector('.tag-source').textContent, 'test');
    assert.equal(f.lyrics.setLyricDisplayMode('roma'), true);
    assert.match(f.box.innerHTML, /plain roman/);
    assert.doesNotMatch(f.box.innerHTML, /plain translation/);
    assert.equal(f.artist.querySelector('.tag-source').textContent, 'test');
});

test('cloud switches sync both entry points and turning off invalidates pending matching', async t => {
    const f = fixture(t), session = f.lyrics.createLocalLyricSession({}, () => true);
    f.lyrics.applyLocalLyricMetadata(session, { title: 'fixture', artist: 'Example' }, 'local');
    assert.equal(f.requests.length, 0);
    f.lyrics.neteaseSearchEnabled = true;
    assert.equal(f.cloud.checked, true);
    assert.equal(f.desktop.checked, true);
    assert.equal(f.requests.length, 1);
    const signal = f.requests[0].options.signal;
    f.lyrics.neteaseSearchEnabled = false;
    assert.equal(signal.aborted, true);
    assert.equal(f.cloud.checked, false);
    assert.equal(f.desktop.checked, false);
    f.pending[0]({ code: 200, result: { songs: [{ id: 1, name: 'fixture', ar: [{ name: 'Example' }] }] } });
    await settle();
    assert.equal(f.lyrics.originalLyricsArr.length, 0);
    f.lyrics.neteaseSearchEnabled = true;
    assert.equal(f.requests.length, 2);
    f.lyrics.neteaseSearchEnabled = true;
    assert.equal(f.requests.length, 2);
});

test('desktop cycle button and mobile modes mirror selection, missing text and track reset', t => {
    const f = fixture(t, 'roma');
    f.lyrics.resetTrackLyrics();
    assert.equal(f.toggle.disabled, true); assert.equal(f.toggle.dataset.lyricMode, 'original');
    assert.ok(f.inputs.every(input => input.disabled));
    f.lyrics.parseAndRenderLyrics(original, 'test', translated, roman);
    assert.equal(f.toggle.dataset.lyricMode, 'roma'); assert.equal(f.inputs[2].checked, true);
    f.lyrics.setLyricDisplayMode('both');
    assert.equal(f.toggle.dataset.lyricMode, 'both'); assert.equal(f.inputs[1].checked, true);
    f.lyrics.resetTrackLyrics();
    f.lyrics.parseAndRenderLyrics(original, 'test', '', roman);
    assert.equal(f.inputs[1].disabled, true); assert.equal(f.inputs[0].checked, true);
    assert.equal(f.toggle.dataset.lyricMode, 'original'); assert.equal(f.toggle.disabled, false);
    assert.equal(f.lyrics.lyricDisplayMode, 'both');
    assert.equal(f.requests.length, 0);
});

test('desktop cycles through word, translation and roman using the existing subtitle update path', t => {
    const f = fixture(t);
    f.lyrics.parseAndRenderLyrics(original, 'test', translated, roman,
        [{ t: 0, words: [{ txt: 'original', start: 0, dur: 1000 }] }]);
    const first = f.box.children[0], word = first.querySelector('.yrc-char');
    for (const mode of ['both', 'roma', 'original']) {
        assert.equal(f.lyrics.cycleLyricDisplayMode(), true);
        assert.equal(f.lyrics.effectiveLyricDisplayMode, mode);
        assert.equal(f.toggle.dataset.lyricMode, mode); assert.match(f.toggle.getAttribute('aria-label'), /点击切换/);
        assert.equal(f.inputs.find(input => input.checked).value, mode);
        assert.equal(f.toggle.textContent, '词译音');
        assert.equal(f.toggle.children[0], f.symbol); assert.equal(f.symbol.children[0], f.icon);
        assert.equal(f.box.children[0], first); assert.equal(first.querySelector('.yrc-char'), word);
    }
    assert.equal(f.requests.length, 0);
});

test('desktop cycles skip missing extras and cannot change preferences with no alternative text', t => {
    const f = fixture(t, 'roma');
    f.lyrics.resetTrackLyrics();
    assert.equal(f.lyrics.cycleLyricDisplayMode(), false);
    assert.equal(f.host.localStorage.getItem('lyric_mode'), 'roma');
    f.lyrics.parseAndRenderLyrics(original, 'test');
    assert.equal(f.toggle.disabled, true); assert.equal(f.lyrics.cycleLyricDisplayMode(), false);
    assert.equal(f.lyrics.lyricDisplayMode, 'roma');
    f.lyrics.parseAndRenderLyrics(original, 'test', translated);
    assert.equal(f.toggle.dataset.lyricMode, 'original'); f.lyrics.cycleLyricDisplayMode();
    assert.equal(f.toggle.dataset.lyricMode, 'both'); f.lyrics.cycleLyricDisplayMode();
    assert.equal(f.toggle.dataset.lyricMode, 'original');
    f.lyrics.parseAndRenderLyrics(original, 'test', '', roman);
    f.lyrics.cycleLyricDisplayMode(); assert.equal(f.toggle.dataset.lyricMode, 'roma');
    f.lyrics.cycleLyricDisplayMode(); assert.equal(f.toggle.dataset.lyricMode, 'original');
    assert.equal(f.requests.length, 0);
});

test('cloud setting never replaces embedded lyrics or clears already visible text', t => {
    const f = fixture(t), session = f.lyrics.createLocalLyricSession({}, () => true);
    f.lyrics.applyLocalLyricMetadata(session, { title: 'fixture', lyrics: original }, 'local');
    const row = f.box.children[0];
    f.lyrics.neteaseSearchEnabled = true;
    f.lyrics.neteaseSearchEnabled = false;
    assert.equal(f.requests.length, 0);
    assert.equal(f.box.children[0], row);
    assert.equal(session.source, 'embedded');
});

const instrumentalCredits = '{"c":[{"tx":"作曲: "},{"tx":"GTR7"}]}\n{"c":[{"tx":"编曲: "},{"tx":"GTR7"}]}';

test('kana guides the whole original, including kanji, mixed Latin and timed words, never the translation', t => {
    const f = fixture(t, 'both');
    f.lyrics.parseAndRenderLyrics('[00:01]君の声\n[00:02]永遠\n[00:03]またね Goodbye', 'test',
        '[00:01]你的声音\n[00:02]永远', '[00:01]kimi no koe', [
            { t: 1, words: [{ txt: '君', start: 1000, dur: 250 }, { txt: 'の声', start: 1250, dur: 650 }] }
        ]);
    const originals = f.box.querySelectorAll('.lyric-original');
    assert.deepEqual(originals.map(el => el.lang), ['ja', 'ja', 'ja']);
    assert.equal(originals[0].querySelectorAll('.yrc-char').length, 2);
    assert.equal(f.box.querySelector('.lyric-translation').lang, 'zh-CN');
    f.lyrics.setLyricDisplayMode('roma');
    assert.equal(f.box.querySelector('.lyric-translation').lang, 'ja-Latn');
    assert.equal(f.box.querySelector('.lyric-original'), originals[0]);
    f.lyrics.setLyricDisplayMode('both');
    assert.equal(f.box.querySelector('.lyric-translation').lang, 'zh-CN');
    f.lyrics.parseAndRenderLyrics('[00:01]风吹过\n[00:02]さようなら\n[00:03]再相见', 'test');
    assert.deepEqual(f.box.querySelectorAll('.lyric-original').map(el => el.lang), ['zh-CN', 'zh-CN', 'zh-CN']);
});

test('untimed originals use their own language, independent of credits and subtitles', t => {
    const f = fixture(t, 'both');
    f.lyrics.parseAndRenderLyrics('作曲: 李白\n作词: 小王\n明日へ', 'test', '走向明天');
    assert.match(f.box.innerHTML, /lyric-original" lang="ja"/);
    assert.match(f.box.innerHTML, /lyric-translation" lang="zh-CN"/);
    f.lyrics.parseAndRenderLyrics('I like your face', 'test', '君の顔が好き');
    assert.match(f.box.innerHTML, /lyric-original" lang="en"/);
    assert.match(f.box.innerHTML, /lyric-translation" lang="ja"/);
    f.lyrics.parseAndRenderLyrics('너의 목소리', 'test');
    assert.match(f.box.innerHTML, /lyric-original" lang="ko"/);
});

for (const marker of ['纯音乐，请欣赏', '  纯音乐, 请欣赏。  ', '[99:00.00]纯音乐，请欣赏']) {
    test(`instrumental marker uses a static status, not a timed or plain lyric: ${marker}`, t => {
        const f = fixture(t, 'roma');
        f.lyrics.parseAndRenderLyrics(`${instrumentalCredits}\n${marker}`, '网易云');
        assert.match(f.box.innerHTML, /class="lyric-message" role="status"/);
        assert.match(f.box.innerHTML, /纯音乐，请欣赏/);
        assert.match(f.box.innerHTML, /作曲: GTR7\n编曲: GTR7/);
        assert.doesNotMatch(f.box.innerHTML, /lyric-line|lyric-original|data-lyric-time|margin-top/);
        assert.equal(f.lyrics.getNextLyricTime(), null);
        assert.ok(f.inputs.every(input => input.disabled && !input.checked));
        assert.equal(f.lyrics.setLyricDisplayMode('both'), false);
        f.lyrics.refreshLyricHighlightAndCenter(true);
        assert.match(f.box.innerHTML, /class="lyric-message"/);
    });
}

test('timed and plain credits stay visible on a static instrumental message', t => {
    const f = fixture(t, 'both');
    for (const prefix of ['', '[00:00.00]']) {
        f.lyrics.parseAndRenderLyrics(prefix + '作曲：A & B\n[00:00.50]编曲: C\n[00:05.00]纯音乐，请欣赏', 'test');
        assert.match(f.box.innerHTML, /lyric-message-title/);
        assert.match(f.box.innerHTML, /作曲：A &amp; B\n编曲: C/);
        assert.equal(f.lyrics.getNextLyricTime(), null);
        assert.ok(f.inputs.every(input => input.disabled));
    }
});

test('credit detection preserves vocals, off-time subtitles and credits without a marker', t => {
    const f = fixture(t);
    const text = '[00:01.00]作曲: A\n[00:05.00]纯音乐，请欣赏';
    for (const args of [[text + '\n[00:06.00]正文'], [text, '[00:06.00]translation'], [text, '', '[00:06.00]reading'],
        [text, '', '', [{ t: 3, words: [{ txt: 'voice', start: 3000, dur: 700 }] }]], ['[00:01.00]作曲: A']]) {
        f.lyrics.parseAndRenderLyrics(args[0], 'test', ...args.slice(1));
        assert.doesNotMatch(f.box.innerHTML, /lyric-message-title/);
        assert.ok(f.box.children.length);
    }
});

test('a genuine single untimed line and marker text embedded in real lyrics are preserved', t => {
    const f = fixture(t);
    for (const text of ['Stay the night', '純音楽を聴いている', '纯音乐，请欣赏\n真正的歌词', 'Not instrumental <&>']) {
        f.lyrics.parseAndRenderLyrics(text, 'test');
        assert.match(f.box.innerHTML, /class="lyric-untimed"/);
        assert.doesNotMatch(f.box.innerHTML, /lyric-message|data-lyric-time/);
        assert.equal(f.inputs[0].disabled, false);
    }
    f.lyrics.parseAndRenderLyrics('纯音乐，请欣赏', 'test', 'A real translation');
    assert.equal(f.lyrics.setLyricDisplayMode('both'), true);
    assert.match(f.box.innerHTML, /A real translation/);
    assert.doesNotMatch(f.box.innerHTML, /lyric-message/);
});

test('empty and credits-only payloads show no lyrics without asserting instrumental content', t => {
    const f = fixture(t);
    for (const text of ['', instrumentalCredits]) {
        f.lyrics.parseAndRenderLyrics(text, 'test');
        assert.match(f.box.innerHTML, /lyric-message/);
        assert.match(f.box.innerHTML, /暂无歌词/);
        assert.doesNotMatch(f.box.innerHTML, /纯音乐/);
        assert.ok(f.inputs.every(input => input.disabled));
    }
    assert.match(f.box.innerHTML, /作曲: GTR7/);
});

test('untimed text retains newlines, escaping and modes without timed controls', t => {
    const f = fixture(t);
    const text = 'First line\n涙や別れも 積み重ねて\n希望をもって memories fade as lights go down\n<script>alert(1)</script>';
    f.lyrics.parseAndRenderLyrics(text, 'test', '翻译第一行\n翻译第二行', 'roma one\nroma two');
    assert.match(f.box.innerHTML, /First line\n涙や別れも/);
    assert.match(f.box.innerHTML, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(f.box.innerHTML, /<script>|data-lyric-time|role="button"/);
    f.lyrics.setLyricDisplayMode('both');
    assert.match(f.box.innerHTML, /翻译第一行\n翻译第二行/);
    f.lyrics.setLyricDisplayMode('roma');
    assert.match(f.box.innerHTML, /roma one\nroma two/);
    assert.doesNotMatch(f.box.innerHTML, /翻译第一行/);
    f.lyrics.parseAndRenderLyrics('', 'test', 'translation-only text');
    f.lyrics.setLyricDisplayMode('both');
    assert.equal(f.box.innerHTML.split('translation-only text').length - 1, 1);
});

test('status rendering clears old highlights and modes while safely retaining the preferred mode', t => {
    const f = fixture(t, 'both');
    f.lyrics.parseAndRenderLyrics(original, 'test', translated, roman);
    assert.ok(f.box.children.length > 0);
    f.lyrics.showLyricStatus('读取失败 <filename>.mp3');
    assert.equal(f.box.children.length, 0);
    assert.match(f.box.innerHTML, /读取失败 &lt;filename&gt;.mp3/);
    assert.equal(f.lyrics.originalLyricsArr.length, 0);
    assert.equal(f.lyrics.getNextLyricTime(), null);
    assert.ok(f.inputs.every(input => input.disabled));
    assert.equal(f.lyrics.cycleLyricDisplayMode(), false);
    assert.equal(f.lyrics.lyricDisplayMode, 'both');
    f.lyrics.parseAndRenderLyrics(original, 'test', translated);
    assert.equal(f.lyrics.effectiveLyricDisplayMode, 'both');
    assert.equal(f.box.children[0].querySelector('.lyric-translation').textContent, 'translation');
});

for (const [data, expected] of [[{ nolyric: true }, '纯音乐，请欣赏'], [{ uncollected: true }, '暂无歌词'],
    [{ lrc: { lyric: '' } }, '暂无歌词'], [{ lrc: { lyric: `${instrumentalCredits}\n纯音乐，请欣赏` } }, '纯音乐，请欣赏']]) {
    test(`lyric responses use unified status markup: ${JSON.stringify(data)}`, async t => {
        const f = fixture(t);
        f.lyrics.parseAndRenderLyrics(original, 'test', translated);
        const load = f.lyrics.fetchLyricById(2723078898);
        assert.match(f.box.innerHTML, /获取歌词/);
        assert.ok(f.inputs.every(input => input.disabled));
        f.pending[0]({ code: 200, ...data });
        await load;
        assert.match(f.box.innerHTML, /class="lyric-message"/);
        assert.ok(f.box.innerHTML.includes(expected));
        assert.doesNotMatch(f.box.innerHTML, /data-lyric-time|margin-top/);
        assert.equal(f.artist.querySelector('.tag-source').textContent, '网易云');
        assert.ok(f.inputs.every(input => input.disabled));
    });
}

test('lyric request failures cannot leave stale timed data or enable old mode buttons', async t => {
    const f = fixture(t);
    f.lyrics.parseAndRenderLyrics(original, 'test', translated);
    const load = f.lyrics.fetchLyricById(1);
    f.pending[0].reject(new Error('offline'));
    assert.equal(await load, false);
    assert.match(f.box.innerHTML, /歌词获取失败/);
    assert.equal(f.lyrics.originalLyricsArr.length, 0);
    assert.equal(f.lyrics.getNextLyricTime(), null);
    assert.ok(f.inputs.every(input => input.disabled));
});

test('late and aborted responses cannot replace the next track status or untimed text', async t => {
    const f = fixture(t);
    let current = true;
    const load = f.lyrics.fetchLyricById(1, { isCurrent: () => current });
    current = false;
    f.lyrics.parseAndRenderLyrics('Next track text', 'local');
    const next = f.box.innerHTML;
    f.pending[0]({ code: 200, nolyric: true });
    assert.equal(await load, false);
    assert.equal(f.box.innerHTML, next);
    const controller = new AbortController();
    const aborted = f.lyrics.fetchLyricById(2, { signal: controller.signal });
    controller.abort();
    f.lyrics.showLyricStatus('下一首正在加载');
    f.pending[1]({ code: 200, nolyric: true });
    assert.equal(await aborted, false);
    assert.match(f.box.innerHTML, /下一首正在加载/);
});
