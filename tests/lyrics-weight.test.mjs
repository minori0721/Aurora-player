import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement } from './helpers/host.mjs';
import { guardLyricWeights, createLyricFontLoader, weightTiming } from '../src/lyrics/weight.js';

test('five weights share transition times, with enough time for each intermediate step at 60Hz', () => {
    for (const duration of [260, 320]) {
        const stops = [...weightTiming(duration).matchAll(/([\d.]+) ([\d.]+)%/g)];
        assert.equal(stops.length, 8);
        let previous = 0;
        for (let i = 0; i < stops.length; i += 2) {
            const time = Number(stops[i][2]) * duration / 100;
            assert.equal(stops[i][2], stops[i + 1][2]);
            assert.equal(Number(stops[i][1]), i / 8);
            assert.equal(Number(stops[i + 1][1]), (i + 2) / 8);
            assert.ok(time - previous > 1000 / 60);
            assert.equal(Math.round(time), [32, 71, 114, 183][i / 2]);
            previous = time;
        }
    }
});

test('guard protects only rows whose height changes and releases them when width increases', () => {
    let wide = false;
    const row = (text, heavy, light) => {
        const node = new FakeElement();
        node.textContent = text;
        Object.defineProperty(node, 'offsetHeight', {
            get() { return wide ? 25 : node.classList.contains('lyric-thin') ? light : heavy; }
        });
        return node;
    };
    const rows = [row('Every echo finds its way home', 50, 25), row('always wraps', 50, 50), row('short', 25, 25)];
    const env = { getComputedStyle: () => ({ lineHeight: '25px' }) };
    const locks = () => rows.map(r => r.classList.contains('lyric-steady'));
    guardLyricWeights(rows, env);
    assert.deepEqual(locks(), [true, false, false]);
    wide = true;
    guardLyricWeights(rows, env);
    assert.deepEqual(locks(), [false, false, false]);
    assert.ok(rows.every(r => !r.classList.contains('lyric-weighing') && !r.classList.contains('lyric-thin')));
});

function fontFixture() {
    const fonts = new Set();
    const draws = [], requests = [], checks = [];
    const ctx = {
        fillText(text) { draws.push([text, parseInt(this.font, 10), this.font.split(' ').at(-1), this.lang]); },
        getImageData(x, y, width, height) {
            checks.push(draws[0][2]);
            const data = new Uint8ClampedArray(width * height * 4);
            for (const [i, sample] of draws.splice(0).entries()) {
                data[i * width * 40 * 4 + 3] = this.ink(...sample);
            }
            return { data };
        },
        ink: (_, weight) => weight / 5
    };
    const doc = { fonts, createElement: () => ({ getContext: () => ctx }) };
    const env = {
        CSS: { supports: () => true },
        FontFace: class {
            constructor(family, src) { requests.push(src); }
            async load() {}
        }
    };
    return { fonts, ctx, requests, checks, env, doc, load: createLyricFontLoader(env, doc) };
}

test('font results and in-flight checks are reused per local face', async () => {
    const { load, fonts, requests, checks } = fontFixture();
    const song = load('ja');
    assert.equal(load('ja').jp, song.jp);
    assert.equal(load('zh-CN').sc, song.sc);
    assert.deepEqual(requests, ['local("Noto Sans JP")', 'local("Noto Sans SC")']);
    await song.ready;
    assert.equal(load('ja').ready, null);
    assert.equal(song.jp.family, 'AuroraLyricsJP');
    assert.equal(song.sc.family, 'AuroraLyricsSC');
    assert.equal(load('en').sc, song.sc);
    assert.equal(load('zh-CN').jp, null);
    assert.equal(load('ko'), null);
    assert.deepEqual(requests, ['local("Noto Sans JP")', 'local("Noto Sans SC")']);
    assert.equal(fonts.size, 2);
    assert.deepEqual(checks, ['AuroraLyricsJP', 'AuroraLyricsSC']);
});

test('each script needs five rising ink levels, independent of advances', async () => {
    for (const script of [/\p{Script=Han}/u, /\p{Script=Hiragana}/u, /[a-z]/]) {
        const { ctx, load, fonts } = fontFixture();
        ctx.ink = (text, w) => script.test(text) ? 100 : w / 5;
        const song = load('ja');
        await song.ready;
        assert.equal(song.jp.family, null);
        assert.equal(fonts.size, script.test('あ') ? 1 : 0);
    }
    const { ctx, load } = fontFixture();
    ctx.ink = (_, w) => w === 550 ? 99 : w / 5;
    const song = load('zh-CN');
    await song.ready;
    assert.equal(song.sc.family, null);
});

test('Chinese tracks request only SC, and absent JP does not discard a usable SC', async () => {
    const { env, ctx, load, requests, fonts } = fontFixture();
    await load('zh-CN').ready;
    assert.deepEqual(requests, ['local("Noto Sans SC")']);
    ctx.ink = () => 100;
    env.FontFace = class { async load() { throw new Error('missing'); } };
    const song = load('ja');
    await song.ready;
    assert.equal(song.jp.family, null);
    assert.equal(song.sc.family, 'AuroraLyricsSC');
    assert.equal(load('ja').ready, null);
    assert.equal(fonts.size, 1);
});

test('missing fonts and restricted canvas return a cached fallback without leaving a face', async () => {
    const { env, doc, ctx, load, fonts } = fontFixture();
    assert.equal(createLyricFontLoader({}, doc)('ja'), null);
    let reads = 0;
    ctx.getImageData = () => { reads++; throw new Error('restricted'); };
    await load('ja').ready;
    assert.equal(load('ja').ready, null);
    assert.equal(load('ja').jp.family, null);
    assert.equal(load('en').sc.family, null);
    assert.equal(fonts.size, 0);
    assert.equal(reads, 1);
});

const fallbackOrder = ['sans-serif', 'system-ui', 'AuroraLyricsVivo', 'AuroraLyricsMi', 'AuroraLyricsHarmony'];
for (const choice of [...fallbackOrder, null]) {
    test(`local fallback stops at ${choice ?? 'static'} and shares probes across scripts and tracks`, async () => {
        const { ctx, load, checks, fonts } = fontFixture();
        ctx.ink = (_, weight, family) => family === choice ? weight / 5 : 100;
        const song = load('ja');
        const other = load('zh-CN');
        await Promise.all([song.ready, other.ready]);
        assert.equal(song.jp.family, choice);
        assert.equal(other.sc.family, choice);
        assert.equal(load('ja').ready, null);
        assert.equal(load('en').ready, null);
        const count = choice ? fallbackOrder.indexOf(choice) + 1 : fallbackOrder.length;
        assert.deepEqual(checks, ['AuroraLyricsJP', 'AuroraLyricsSC', ...fallbackOrder.slice(0, count)]);
        assert.equal(fonts.size, choice?.startsWith('Aurora') ? 1 : 0);
    });
}

test('the same system font must pass the isolated simplified glyph in Japanese context', async () => {
    const { ctx, load, checks, env } = fontFixture();
    delete env.FontFace;
    ctx.ink = (text, w, face, lang) => text === '远' && lang === 'ja' && face === 'sans-serif' ? 100 : w / 5;
    const song = load('ja');
    await song.ready;
    assert.equal(song.jp.family, 'system-ui');
    assert.equal(song.sc.family, 'sans-serif');
    assert.equal(song.sc.mixed, false);
    assert.deepEqual(checks, ['sans-serif', 'system-ui']);
});

test('a local manufacturer font can still work when the Noto names cannot load', async () => {
    const { ctx, load, env, requests } = fontFixture();
    env.FontFace.prototype.load = async function () {
        if (requests.at(-1) !== 'local("vivo Sans")') throw new Error('missing');
    };
    ctx.ink = (_, w, family) => family === 'AuroraLyricsVivo' ? w / 5 : 100;
    const song = load('zh-CN');
    await song.ready;
    assert.equal(song.sc.family, 'AuroraLyricsVivo');
    assert.deepEqual(requests, ['local("Noto Sans SC")', 'local("vivo Sans")']);
});
