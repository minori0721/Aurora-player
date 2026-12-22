import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs/promises';
import { buildHtml } from '../scripts/build.mjs';
import { checkHtml, checkSource } from '../scripts/check.mjs';
import { readPublicConfig } from '../scripts/config.mjs';
import { releaseNotes, validateReleaseTag } from '../scripts/release.mjs';
import { startDevServer } from '../scripts/dev.mjs';
import { createHost, FakeAudioContext } from './helpers/host.mjs';
import { periodicSignal } from './helpers/signal.mjs';
import { findBestMatchByMode, releaseAnalysisBuffer } from '../src/analysis/algorithms.js';
import { createLoopAnalysisInput, describeLoopAnalysisInput } from '../src/analysis/input.js';
import { formatSliLoop, parseSliFile } from '../src/playlist/sli.js';

const built = await buildHtml({ env: {} });
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); };
function boot(overrides = {}) {
    const fixture = createHost(built.html);
    Object.assign(fixture.host, overrides);
    const context = vm.createContext(fixture.host);
    for (const script of built.html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(script[1]).runInContext(context, { timeout: 5000 });
    return { ...fixture, audio: FakeAudioContext.instances.at(-1) };
}
function importFiles(fixture, files) {
    const input = fixture.elements.get('file-input');
    input.files = files;
    input.dispatchEvent({ type: 'change', target: input });
}
const localFile = (name, arrayBuffer = async () => new Uint8Array([102, 76, 97, 67]).buffer) => ({ name, size: 4, lastModified: 1, arrayBuffer });

test('source dependencies are explicit and acyclic; output is one standalone HTML', async () => {
    assert.ok((await checkSource()) >= 40);
    assert.equal(checkHtml(built.html, built.version), 5);
    assert.equal(/new Worker\(["'][^"']+\.js/.test(built.appSource), false);
    assert.equal(built.html.includes('node_modules/'), false);
    assert.equal(built.html.includes('Function.prototype.toString'), false);
    assert.ok(built.html.includes('jsmediatags'));
    assert.ok(built.html.includes('MIT'));
    assert.ok(built.html.includes('fft.js 4.0.4'));
    assert.ok(built.html.includes('Copyright Fedor Indutny, 2017.'));
    assert.ok(built.workerSource.includes('Copyright Fedor Indutny, 2017.'));
});

test('cloud task feedback stays inside the download dialog without a floating launcher', () => {
    assert.ok(built.html.includes('id="cloud-task-status"'));
    assert.equal(built.html.includes('id="cloud-task-open"'), false);
    assert.equal(built.html.includes('id="cloud-task-label"'), false);
    assert.equal(built.html.includes('.cloud-task-open'), false);
});

test('favicon uses the two committed transparent PNGs inline, with accurate sizes and no sidecar URL', async () => {
    const icons = [...built.html.matchAll(/<link\b[^>]*\brel="icon"[^>]*>/g)].map(match => match[0]);
    assert.equal(icons.length, 2);
    for (const [index, size] of [32, 48].entries()) {
        assert.ok(icons[index].includes('type="image/png"'));
        assert.ok(icons[index].includes(`sizes="${size}x${size}"`));
        const encoded = icons[index].match(/href="data:image\/png;base64,([A-Za-z0-9+/=]+)"/)?.[1];
        assert.ok(encoded, 'favicon must not depend on an external image');
        const png = Buffer.from(encoded, 'base64');
        const source = await fs.readFile(new URL(`../src/assets/favicon-${size}.png`, import.meta.url));
        assert.deepEqual(png, source);
        assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
        assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
        assert.equal(png.readUInt32BE(16), size);
        assert.equal(png.readUInt32BE(20), size);
        assert.equal(png[25], 6, 'PNG must retain an RGBA alpha channel');
    }
    assert.equal(built.html.includes('href="data:,"'), false);
    assert.equal(built.html.includes('src/assets/'), false);
    assert.equal(checkHtml(built.html, built.version), 5);
});

test('standalone HTML embeds the complete third-party notices without changing its script count', async () => {
    const notices = (await fs.readFile(new URL('../THIRD_PARTY_NOTICES.txt', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
    const block = `<!-- Aurora Player third-party notices\n${notices}\n-->`;
    assert.equal(notices.includes('--'), false, 'notices must not terminate or invalidate an HTML comment');
    assert.equal(built.html.split(block).length, 2, 'include the complete document exactly once');
    for (const text of [
        'jsmediatags 3.9.5', 'Copyright (c) 2009 Opera Software ASA',
        'Color Thief 2.4.0', 'Copyright (c) 2015 Lokesh Dhakar',
        '@lokesh.dhakar/quantize 1.3.0', 'quantize.js Copyright 2008 Nick Rabinowitz',
        'Copyright (c) 2014 Olivier Lesnicki', 'Copyright (c) 2010, Stanford Visualization Group',
        'Neither the name of Stanford University', 'fft.js 4.0.4', 'Copyright Fedor Indutny, 2017.',
        'ISC License', 'Copyright (c) 2026 Lucide Icons and Contributors',
        'Google Material Icons', 'Apache License', 'Version 2.0, January 2004',
        '9. Accepting Warranty or Additional Liability.', 'END OF TERMS AND CONDITIONS'
    ]) assert.ok(notices.includes(text), `missing notice: ${text}`);
    assert.equal(checkHtml(built.html, built.version), 5);
    const development = await buildHtml({ env: {}, minify: false });
    assert.ok(development.html.includes(block), 'development builds must carry the same notices');
});

test('Color Thief retains nested source licenses and icon sources reference their attribution', async () => {
    const vendor = await fs.readFile(new URL('../src/vendor/color-thief.js', import.meta.url), 'utf8');
    for (const text of ['quantize.js Copyright 2008 Nick Rabinowitz', 'Copyright (c) 2014 Olivier Lesnicki',
        'Copyright (c) 2010, Stanford Visualization Group', 'Neither the name of Stanford University']) {
        assert.ok(vendor.includes(text), `missing nested vendor notice: ${text}`);
    }
    const template = await fs.readFile(new URL('../src/index.html', import.meta.url), 'utf8');
    assert.match(template, /Material Icons SVGs are adapted[\s\S]*?THIRD_PARTY_NOTICES\.txt/);
});

test('production build is deterministic and environment injection is public/allowlisted', async () => {
    const again = await buildHtml({ env: {} });
    assert.equal(again.html, built.html);
    const configured = await buildHtml({ env: { API_BASE_URL: 'https://api.example.com/v1/', DOWNLOAD_PROXY_URL: 'https://proxy.example.com', GH_TOKEN: 'must-never-enter-html' } });
    assert.equal(readPublicConfig({}).API_BASE_URL, 'https://musicproxy.moerika.com');
    assert.equal(configured.config.API_BASE_URL, 'https://api.example.com/v1');
    assert.equal(configured.html.includes('must-never-enter-html'), false);
    assert.equal(configured.html.includes('https://api.example.com/v1'), true);
    assert.throws(() => readPublicConfig({ API_BASE_URL: 'javascript:alert(1)' }));
    assert.throws(() => readPublicConfig({ API_BASE_URL: 'https://user:secret@example.com' }));
    const tricky = await buildHtml({ env: { API_BASE_URL: 'https://example.com/</script><script>' } });
    assert.equal(checkHtml(tricky.html, tricky.version), 5);
});

test('unavailable storage leaves local playback usable and rejects oversize files before reading', async () => {
    const blocked = () => { throw new Error('storage blocked'); };
    const f = boot({ localStorage: { getItem: blocked, setItem: blocked, removeItem: blocked } });
    await settle();
    let reads = 0;
    importFiles(f, [{ ...localFile('large.wav', async () => { reads++; }), size: 130 * 1048576 }]);
    await settle();
    assert.equal(reads, 0);
    assert.match(f.elements.get('lyrics-content').innerHTML, /MiB/);
    importFiles(f, [localFile('small.flac')]);
    await settle();
    assert.equal(f.audio.decodeCalls.length, 1);
});

test('full compiled application boots in a mock host without runtime globals or network', async () => {
    const { host, elements, requests, frames } = createHost(built.html);
    const context = vm.createContext(host);
    for (const script of built.html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(script[1]).runInContext(context, { timeout: 5000 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof elements.get('play-btn').onclick, 'function');
    assert.equal(typeof elements.get('next-btn').onclick, 'function');
    assert.equal(typeof elements.get('netease-search-btn').onclick, 'function');
    assert.equal(requests.length, 0);
    assert.equal(host._currentPlayActionToken, undefined);
    assert.equal(host.setLoopPoint, undefined);
    assert.ok(frames.size <= 1);
    for (const [id, callback] of [...frames]) { frames.delete(id); callback(1); }
    assert.equal(frames.size, 0, 'paused with effects disabled must not keep RAF alive');
});

test('desktop and mobile Log keep their existing actions and native effects remain in the standalone template', () => {
    const toolbar = built.html.match(/<div class="tool-group">([\s\S]*?)<div class="tool-group">/)?.[1];
    const desktopLog = toolbar?.match(/<button id="toggle-debug"[^>]+aria-label="打开日志"[^>]*>([\s\S]*?)<\/button>/)?.[1];
    assert.ok(desktopLog?.includes('class="tool-icon"'));
    assert.ok(desktopLog.includes('<span>Log</span>'));
    assert.ok(built.html.includes('> 日志已就绪。'));
    assert.equal(built.html.includes('Debugger Ready.'), false);
    assert.ok(built.html.includes('Lucide Logs icon'));
    assert.ok(built.html.includes('ISC License'));
    const select = built.html.match(/<select id="effect-select"[^>]*>([\s\S]*?)<\/select>/)?.[1];
    assert.ok(select);
    assert.deepEqual([...select.matchAll(/value="([^"]+)"/g)].map(match => match[1]), ['none', 'snow', 'bars', 'waves']);
    assert.equal(built.html.split('id="effect-select"').length, 2);
    const mobileLog = built.html.match(/<button[^>]+data-action="debug"[^>]*>([\s\S]*?)<\/button>/)?.[1];
    assert.ok(mobileLog?.includes('class="tool-icon"'));
    assert.match(mobileLog, /<span class="advanced-menu-text">Log<\/span>$/);
    assert.equal([...built.html.matchAll(/class="advanced-menu-icon"/g)].length, 7);
    assert.equal([...built.html.matchAll(/class="advanced-menu-text"/g)].length, 7);
    assert.match(built.html, /data-action="sync"/);
    assert.equal(built.html.includes('🐞 Debug'), false);
});

test('compiled Log toggles the existing console and native effect changes do not start audio', async () => {
    const f = boot();
    await settle();
    const log = f.elements.get('toggle-debug'), consolePanel = f.elements.get('debug-console');
    for (const closed of ['', 'none']) {
        consolePanel.style.display = closed;
        log.click();
        assert.equal(consolePanel.style.display, 'block');
        log.click();
        assert.equal(consolePanel.style.display, 'none');
    }
    const effect = f.elements.get('effect-select');
    const canvas = f.elements.get('visual-canvas');
    // The lightweight host does not implement reflected HTMLElement boolean defaults.
    canvas.hidden = true;
    effect.value = 'snow';
    effect.dispatchEvent({ type: 'change', target: effect });
    assert.equal(canvas.hidden, false);
    assert.equal(canvas.width, f.host.innerWidth);
    assert.ok(f.frames.size > 0);
    effect.value = 'none';
    effect.dispatchEvent({ type: 'change', target: effect });
    assert.equal(canvas.hidden, true);
    assert.equal(canvas.width, 1);
    assert.equal(f.audio.sources.length, 0);
    assert.equal(f.requests.length, 0);
});

test('mobile download uses the desktop icon and forwards to the existing download action', async () => {
    const button = id => built.html.match(new RegExp(`<button[^>]+id="${id}"[^>]*>([\\s\\S]*?)<\\/button>`))?.[1];
    const desktop = button('download-btn'), mobile = button('download-btn-mobile');
    assert.ok(desktop?.includes('<svg'));
    assert.equal(mobile, desktop);
    assert.match(built.html, /id="download-btn-mobile"[^>]*aria-label="下载"/);
    const f = boot(); await settle();
    let calls = 0;
    f.elements.get('download-btn').onclick = () => { calls++; };
    f.elements.get('download-btn-mobile').click();
    assert.equal(calls, 1);
});

test('analysis and loop drawers expose separate named handles and preserve desktop coexistence', async () => {
    const collapsedRule = built.html.match(/\.bottom-sheet-collapsed \.bottom-sheet-body\{([^}]+)\}/)?.[1];
    assert.ok(collapsedRule); assert.doesNotMatch(collapsedRule, /padding/);
    for (const [prefix, label] of [['analysis-sheet', '智能分析'], ['loop-sheet', '循环设定']]) {
        assert.match(built.html, new RegExp(`id="${prefix}-handle"[^>]*aria-label="展开或收拢${label}"[^>]*aria-controls="${prefix}-body"`));
        assert.match(built.html, new RegExp(`class="bottom-sheet-body" id="${prefix}-body"`));
    }
    const f = boot(); await settle();
    f.elements.get('toggle-analyze').click(); f.elements.get('toggle-loop-panel').click();
    for (const id of ['analyze-panel', 'loop-panel']) assert.equal(f.elements.get(id).getAttribute('aria-hidden'), 'false');
    assert.equal(f.requests.length, 0);
});

test('mobile drawers hide each other without replacing inputs, including a desktop-to-mobile transition', async () => {
    const listeners = new Set(), compact = { matches: false, addEventListener(type, callback) { listeners.add(callback); } };
    const f = boot({ matchMedia: query => query === '(max-width: 900px)' ? compact : { matches: false, addEventListener() {} } });
    await settle();
    for (const id of ['analysis-sheet-body', 'loop-sheet-body']) f.elements.get(id).scrollHeight = 300;
    const input = f.elements.get('loop-start'); input.value = '12.345';
    f.elements.get('toggle-analyze').click(); f.elements.get('toggle-loop-panel').click();
    compact.matches = true; for (const callback of listeners) callback({ matches: true });
    assert.equal(f.elements.get('analyze-panel').getAttribute('aria-hidden'), 'true');
    assert.equal(f.elements.get('loop-panel').getAttribute('aria-hidden'), 'false');
    f.elements.get('toggle-analyze').click();
    assert.equal(f.elements.get('loop-panel').getAttribute('aria-hidden'), 'true');
    assert.equal(f.elements.get('analyze-panel').getAttribute('aria-hidden'), 'false');
    f.elements.get('toggle-loop-panel').click();
    assert.equal(f.elements.get('analyze-panel').getAttribute('aria-hidden'), 'true');
    assert.equal(f.elements.get('loop-start'), input); assert.equal(input.value, '12.345');
    assert.equal(f.requests.length, 0);
});

test('resizing to mobile keeps the remaining drawer when the most recently opened drawer was closed', async () => {
    const listeners = new Set(), compact = { matches: false, addEventListener(type, callback) { listeners.add(callback); } };
    const f = boot({ matchMedia: query => query === '(max-width: 900px)' ? compact : { matches: false, addEventListener() {} } });
    await settle();
    f.elements.get('analysis-sheet-body').scrollHeight = 300;
    f.elements.get('toggle-analyze').click();
    f.elements.get('toggle-loop-panel').click(); f.elements.get('toggle-loop-panel').click();
    compact.matches = true; for (const callback of listeners) callback({ matches: true });
    assert.equal(f.elements.get('analyze-panel').getAttribute('aria-hidden'), 'false');
    assert.equal(f.elements.get('loop-panel').getAttribute('aria-hidden'), 'true');
});

test('desktop and mobile toolbar share labeled inline SVG controls and their original actions', async () => {
    for (const id of ['btn-import', 'toggle-netease-panel', 'toggle-list', 'toggle-advanced']) {
        const markup = built.html.match(new RegExp(`<button[^>]+id="${id}"[^>]*>([\\s\\S]*?)<\\/button>`))?.[0];
        assert.ok(markup?.includes('toolbar-icon'));
        assert.match(markup, /aria-label="[^"]+"/);
        assert.match(markup, /<svg[^>]*aria-hidden="true"[^>]*focusable="false"/);
        if (id === 'toggle-netease-panel' || id === 'toggle-list') {
            assert.doesNotMatch(markup, /class="desktop-only"/);
            assert.equal((markup.match(/<svg/g) || []).length, 1);
        }
    }
    const f = boot(); await settle();
    for (const id of ['btn-import', 'toggle-netease-panel', 'toggle-list', 'toggle-advanced']) {
        const node = f.elements.get(id);
        assert.ok(typeof node.onclick === 'function' || node.listeners.get('click')?.size > 0, `${id} keeps its action`);
    }
});

test('desktop cycle button and mobile radio settings keep their positions, modes and icon licenses', () => {
    for (const id of ['toggle-analyze', 'toggle-loop-panel']) {
        const markup = built.html.match(new RegExp(`<button[^>]+id="${id}"[^>]*>([\\s\\S]*?)<\\/button>`))?.[0];
        assert.match(markup, /<svg class="toolbar-icon"[^>]*aria-hidden="true"/);
        assert.match(markup, /<span>[^<]+<\/span>/);
    }
    for (const id of ['cloud-lyrics-switch', 'cloud-lyrics-switch-desktop']) {
        assert.match(built.html, new RegExp(`<input[^>]*id="${id}"[^>]*type="checkbox"[^>]*role="switch"`));
    }
    for (const mode of ['original', 'both', 'roma']) {
        assert.equal(built.html.split(`id="lyric-mode-${mode}"`).length, 2);
    }
    assert.match(built.html, /name="lyric-display-mode"/);
    assert.doesNotMatch(built.html, /id="toggle-netease"|lyric-mode-desktop-/);
    const lyricButton = built.html.match(/<button class="btn desktop-only lyric-mode-button" id="lyric-toggle-btn"[^>]*>[\s\S]*?<\/button>/)?.[0];
    assert.match(lyricButton, /data-lyric-mode="original" disabled/);
    assert.match(lyricButton, /class="lyric-mode-symbol" aria-hidden="true"/);
    assert.match(lyricButton, /<svg class="lyric-mode-icon"[^>]*focusable="false"/);
    assert.deepEqual([...lyricButton.matchAll(/data-lyric-mark="([^"]+)"/g)].map(match => match[1]), ['original', 'both', 'roma']);
    const lucideNotice = built.html.slice(built.html.indexOf('6. Lucide icons'), built.html.indexOf('7. Google Material Icons'));
    for (const icon of ['snowflake', 'audio-lines', 'waves-horizontal', 'chevron-down', 'captions', 'locate-fixed', 'arrow-up']) {
        assert.ok(lucideNotice.includes(icon), `Missing icon notice: ${icon}`);
    }
    const topBar = built.html.slice(built.html.indexOf('<div class="top-bar">'), built.html.indexOf('<div class="panel-float"'));
    assert.doesNotMatch(topBar, /lyric-mode-desktop-/);
    assert.ok(built.html.indexOf('id="lyric-toggle-btn"') > built.html.indexOf('id="download-btn"'));
});

test('compiled local playback and lyric controls write Chinese logs without translating diagnostic data', async () => {
    const f = boot();
    await settle();
    const lyrics = f.elements.get('cloud-lyrics-switch-desktop');
    lyrics.checked = true; lyrics.dispatchEvent({ type: 'change', target: lyrics });
    assert.equal(f.elements.get('cloud-lyrics-switch').checked, true);
    lyrics.checked = false; lyrics.dispatchEvent({ type: 'change', target: lyrics });
    assert.equal(f.elements.get('cloud-lyrics-switch').checked, false);
    assert.ok(f.logs.some(parts => parts[0] === '网易云歌词搜索：已开启'));
    assert.ok(f.logs.some(parts => parts[0] === '网易云歌词搜索：已关闭'));
    importFiles(f, [localFile('diagnostic-English-title.flac')]);
    await settle();
    const messages = f.elements.get('debug-console').children.map(row => row.textContent);
    assert.ok(messages.includes('> 本地曲目：diagnostic-English-title'));
    assert.ok(messages.includes('> 检测到 FLAC，正在解析文件元数据…'));
    assert.ok(messages.some(text => text.startsWith('> 已忽略损坏的 FLAC 元数据：')));
    assert.equal(f.elements.get('track-title').textContent, 'diagnostic-English-title');
    assert.equal(f.audio.decodeCalls.length, 1);
    assert.equal(f.requests.length, 0);
    f.audio.decodeHook = () => Promise.reject(new Error('Original diagnostic (401)'));
    importFiles(f, [localFile('failed-case.flac')]);
    await settle();
    assert.ok(f.elements.get('debug-console').children.some(row => row.textContent === '> 本地播放失败：Error: Original diagnostic (401)'));
});

test('compiled cloud switch stays in the menu and synchronizes with the desktop control', async () => {
    const f = boot();
    await settle();
    const trigger = f.elements.get('toggle-advanced'), menu = f.elements.get('advanced-menu');
    const cloud = f.elements.get('cloud-lyrics-switch'), desktop = f.elements.get('cloud-lyrics-switch-desktop');
    trigger.click();
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    cloud.checked = true;
    cloud.dispatchEvent({ type: 'change', target: cloud });
    assert.equal(desktop.checked, true);
    assert.equal(menu.getAttribute('aria-hidden'), 'false');
    desktop.checked = false;
    desktop.dispatchEvent({ type: 'change', target: desktop });
    assert.equal(cloud.checked, false);
    assert.equal(menu.getAttribute('aria-hidden'), 'false');
    menu.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {} });
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(f.requests.length, 0);
    assert.equal(f.audio.sources.length, 0);
});

test('compiled Worker matches main-thread algorithms in all three modes and releases its cache', () => {
    const posts = [];
    const self = { postMessage: message => posts.push(message) };
    const context = vm.createContext({ self, Float32Array, ArrayBuffer, performance });
    new vm.Script(built.workerSource).runInContext(context);
    const buffer = periodicSignal();
    const layout = describeLoopAnalysisInput(buffer, 4.2, 12.2);
    for (const [jobId, mode] of ['fast', 'balanced', 'full'].entries()) {
        const message = { type: 'analyze', jobId, audioId: 1, windowKey: layout.key, timeA: 4.2, timeB: 12.2, mode };
        if (jobId === 0) {
            const input = createLoopAnalysisInput(buffer, layout);
            message.layout = layout;
            message.channelBuffers = [input.getChannelData(0).buffer];
        }
        self.onmessage({ data: message });
        const result = posts.at(-1);
        assert.equal(result.ok, true, result.error);
        const expected = findBestMatchByMode(buffer, message.timeA, message.timeB, mode);
        for (const field of ['start', 'end', 'confidence', 'diff']) assert.equal(result.result[field], expected[field]);
    }
    self.onmessage({ data: { type: 'release' } });
    self.onmessage({ data: { type: 'analyze', jobId: 4, audioId: 1, mode: 'balanced' } });
    assert.equal(posts.at(-1).ok, false);
    assert.match(posts.at(-1).error, /missing/);
    const stereo = { ...buffer, numberOfChannels: 2, getChannelData: c => c ? buffer.getChannelData(0).map(v => -v) : buffer.getChannelData(0) };
    const stereoLayout = describeLoopAnalysisInput(stereo, 1.1, 17.1);
    const packed = createLoopAnalysisInput(stereo, stereoLayout);
    self.onmessage({ data: { type: 'analyze', jobId: 5, audioId: 2, windowKey: stereoLayout.key,
        layout: stereoLayout, channelBuffers: [packed.getChannelData(0).buffer, packed.getChannelData(1).buffer],
        timeA: 1.1, timeB: 17.1, mode: 'balanced' } });
    assert.equal(posts.at(-1).ok, true);
    assert.equal(posts.at(-1).result.detail.checkedChannels, 2);
    self.onmessage({ data: { type: 'analyze', jobId: 6, audioId: 2, windowKey: 'stale-region', timeA: 1, timeB: 9 } });
    assert.equal(posts.at(-1).ok, false);
    assert.match(posts.at(-1).error, /missing/);
    releaseAnalysisBuffer(buffer);
});

test('compiled background worker falls back without WebGL and needs no document or external imports', () => {
    const posts = [], self = { postMessage: message => posts.push(message), close() {} };
    const context = vm.createContext({ self, performance, setTimeout, clearTimeout });
    new vm.Script(built.backgroundWorkerSource).runInContext(context);
    self.onmessage({ data: { type: 'init', revision: 3,
        canvas: { width: 1, height: 1, addEventListener() {}, getContext: () => null }, theme: {},
        state: { playing: true, hidden: false, reduced: false, width: 1440, height: 900 } } });
    assert.equal(posts.at(-1).revision, 3);
    assert.equal(posts.at(-1).stats.failed, true);
    self.onmessage({ data: { type: 'dispose' } });
    assert.equal(posts.at(-1).type, 'disposed');
});

test('compiled import applies only the matching SLI and clears it on the next local track', async () => {
    const fixture = boot();
    const sli = { name: 'first.flac.sli', size: 30, lastModified: 1, text: async () => 'From=441000; To=44100;' };
    importFiles(fixture, [localFile('first.flac'), localFile('second.flac'), sli]);
    await settle();
    assert.equal(fixture.elements.get('track-title').textContent, 'first');
    assert.equal(fixture.audio.decodeCalls.length, 1);
    assert.equal(fixture.audio.sources.at(-1).loop, true);
    assert.equal(fixture.audio.sources.at(-1).loopStart, 1);
    assert.equal(fixture.audio.sources.at(-1).loopEnd, 10);
    fixture.elements.get('next-btn').click();
    await settle();
    assert.equal(fixture.elements.get('track-title').textContent, 'second');
    assert.equal(fixture.audio.decodeCalls.length, 2);
    assert.equal(fixture.audio.sources.at(-1).loop, false);
    assert.equal(fixture.requests.length, 0);
});

test('compiled Android document import preserves multi-selection, Chinese names, LRC and SLI without extra audio reads', async () => {
    let pickerCalls = 0, firstReads = 0, secondReads = 0, fileReads = 0;
    const files = [
        localFile('01-测试.flac', async () => { firstReads++; return new ArrayBuffer(4); }),
        localFile('02-下一首.flac', async () => { secondReads++; return new ArrayBuffer(4); }),
        { name: '01-测试.flac.sli', type: '', size: 30, lastModified: 1, text: async () => 'From=441000; To=44100;' },
        { name: '01-测试.LRC', type: '', size: 30, lastModified: 1, text: async () => '[00:01.00]测试歌词' },
        { name: '说明.txt', type: 'text/plain', size: 10, lastModified: 1 }
    ];
    const f = boot({
        navigator: { userAgent: 'Android', mediaDevices: { getUserMedia() { assert.fail('import must not request a microphone'); } } },
        isSecureContext: true,
        async showOpenFilePicker(options) {
            pickerCalls++;
            assert.equal(options.multiple, true);
            assert.equal(options.types, undefined);
            return files.map(file => ({ kind: 'file', name: file.name, async getFile() { fileReads++; return file; } }));
        }
    });
    f.elements.get('file-input').click = () => assert.fail('must not open the media chooser');
    f.elements.get('btn-import').click();
    await settle();
    assert.equal(pickerCalls, 1);
    assert.equal(fileReads, files.length);
    assert.equal(f.elements.get('pl-container').children.length, 2);
    assert.equal(f.elements.get('track-title').textContent, '01-测试');
    assert.equal(firstReads, 1);
    assert.equal(secondReads, 0, 'selecting files does not read every audio body');
    assert.equal(f.audio.decodeCalls.length, 1);
    assert.equal(f.audio.sources.at(-1).loopStart, 1);
    assert.equal(f.audio.sources.at(-1).loopEnd, 10);
    assert.equal(f.elements.get('lyrics-content').querySelector('.lyric-original')?.textContent, '测试歌词');
    assert.equal(f.requests.length, 0);
});

test('compiled Android picker cancellation leaves the playing track and queue untouched', async () => {
    const f = boot({ navigator: { userAgent: 'Android' }, isSecureContext: true,
        showOpenFilePicker: async () => { throw new DOMException('Cancelled', 'AbortError'); } });
    importFiles(f, [localFile('keep.flac')]);
    await settle();
    const source = f.audio.sources.at(-1), rows = f.elements.get('pl-container').children;
    f.elements.get('file-input').click = () => assert.fail('cancelling must not open fallback');
    f.elements.get('btn-import').click();
    await settle();
    assert.equal(f.elements.get('track-title').textContent, 'keep');
    assert.equal(f.elements.get('pl-container').children, rows);
    assert.equal(f.audio.sources.at(-1), source);
    assert.equal(source.stopped, undefined);
    assert.equal(f.elements.get('import-summary').classList.contains('warn'), false);
});

test('compiled Android picker failure waits for a new click and compatibility input still imports normally', async () => {
    let pickerCalls = 0, inputClicks = 0;
    const f = boot({ navigator: { userAgent: 'Android' }, isSecureContext: true,
        async showOpenFilePicker() { pickerCalls++; throw new DOMException('Unavailable', 'SecurityError'); } });
    importFiles(f, [localFile('keep.flac')]);
    await settle();
    const source = f.audio.sources.at(-1);
    f.elements.get('file-input').click = () => { inputClicks++; };
    f.elements.get('btn-import').click();
    await settle();
    assert.equal(inputClicks, 0);
    assert.equal(f.elements.get('track-title').textContent, 'keep');
    assert.equal(source.stopped, undefined);
    assert.ok(f.elements.get('import-summary').textContent.includes('再次点击导入'));
    f.elements.get('btn-import').click();
    assert.equal(inputClicks, 1);
    assert.equal(pickerCalls, 1);
    assert.equal(f.elements.get('file-input').accept, 'application/octet-stream');
    importFiles(f, [localFile('replacement.flac')]);
    await settle();
    assert.equal(f.elements.get('track-title').textContent, 'replacement');
    assert.equal(f.elements.get('file-input').value, '');
});

test('compiled Android document read failures and unsupported files do not replace existing audio', async () => {
    let selection = [{ kind: 'file', name: 'unreadable.mp3', getFile: async () => { throw new Error('Unavailable'); } }];
    const f = boot({ navigator: { userAgent: 'Android' }, isSecureContext: true,
        showOpenFilePicker: async () => selection });
    importFiles(f, [localFile('keep.flac')]);
    await settle();
    const source = f.audio.sources.at(-1);
    f.elements.get('btn-import').click();
    await settle();
    assert.equal(f.elements.get('track-title').textContent, 'keep');
    assert.equal(source.stopped, undefined);
    selection = [{ kind: 'file', name: 'picture.png', getFile: async () => ({ name: 'picture.png', type: 'image/png', size: 20 }) }];
    f.elements.get('btn-import').click();
    await settle();
    assert.equal(f.elements.get('track-title').textContent, 'keep');
    assert.equal(f.audio.decodeCalls.length, 1);
    assert.equal(source.stopped, undefined);
});

test('compiled import replacement discards an earlier pending local read', async () => {
    const fixture = boot();
    let finish;
    importFiles(fixture, [localFile('old.flac', () => new Promise(resolve => { finish = resolve; }))]);
    await settle();
    assert.equal(typeof finish, 'function');
    importFiles(fixture, [localFile('new.flac')]);
    await settle();
    finish(new Uint8Array([102, 76, 97, 67]).buffer);
    await settle();
    assert.equal(fixture.elements.get('track-title').textContent, 'new');
    assert.equal(fixture.audio.decodeCalls.length, 1);
    assert.equal(fixture.elements.get('pl-container').children.length, 1);
});

test('compiled single-song random replay reuses decoded audio without reading again', async () => {
    const fixture = boot();
    let reads = 0;
    importFiles(fixture, [localFile('only.flac', async () => { reads++; return new ArrayBuffer(4); })]);
    await settle();
    fixture.elements.get('mode-btn').click();
    const source = fixture.audio.sources.at(-1);
    fixture.audio.currentTime += 120;
    source.onended();
    await settle();
    assert.equal(reads, 1);
    assert.equal(fixture.audio.decodeCalls.length, 1);
    assert.equal(fixture.audio.sources.at(-1).started[1], 0);
    assert.notEqual(fixture.audio.sources.at(-1), source);
});

function analyze(fixture) {
    const button = fixture.elements.get('ana-run');
    button.dataset.action = 'analyze';
    fixture.elements.get('ana-start').value = '4.2';
    fixture.elements.get('ana-end').value = '12.2';
    fixture.elements.get('ana-mode').value = 'balanced';
    fixture.host.document.dispatchEvent({ type: 'click', target: button, preventDefault() {} });
}

test('compiled analysis falls back without Worker and restores the action button', async () => {
    const fixture = boot();
    fixture.audio.decoded = periodicSignal();
    importFiles(fixture, [localFile('analysis.flac')]);
    await settle();
    analyze(fixture);
    assert.equal(fixture.elements.get('ana-run').disabled, true);
    for (const [id, callback] of [...fixture.frames]) { fixture.frames.delete(id); callback(performance.now()); }
    await settle();
    assert.equal(fixture.elements.get('ana-run').disabled, false);
    assert.equal(fixture.logs.some(parts => String(parts[0]).includes('回退主线程')), true);
    assert.equal(fixture.elements.get('ana-msg').textContent.startsWith('Error:'), false);
    assert.match(fixture.elements.get('ana-msg').textContent, /匹配评分/);
});

test('compiled analysis transfers stereo neighborhoods once, reuses them and replaces changed regions', async () => {
    const fixture = boot(), messages = [];
    class AnalysisWorker {
        constructor() {
            const self = { postMessage: data => this.onmessage?.({ data }) };
            this.self = self;
            new vm.Script(built.workerSource).runInContext(vm.createContext({ self, performance, Float32Array, ArrayBuffer }));
        }
        postMessage(message, transfer = []) {
            messages.push({ bytes: transfer.reduce((sum, buffer) => sum + buffer.byteLength, 0), key: message.windowKey });
            const data = structuredClone(message, { transfer });
            queueMicrotask(() => { if (!this.terminated) this.self.onmessage({ data }); });
        }
        terminate() { this.terminated = true; }
    }
    fixture.host.Worker = AnalysisWorker;
    const mono = periodicSignal(), left = mono.getChannelData(0), right = left.map(v => -v);
    fixture.audio.decoded = { ...mono, numberOfChannels: 2, getChannelData: c => c ? right : left };
    importFiles(fixture, [localFile('stereo.flac')]);
    await settle();
    const run = async () => {
        analyze(fixture);
        for (const [id, callback] of [...fixture.frames]) { fixture.frames.delete(id); callback(performance.now()); }
        await settle();
    };
    await run();
    await run();
    assert.ok(messages[0].bytes > 0);
    assert.equal(messages[1].bytes, 0);
    const button = fixture.elements.get('ana-run');
    fixture.elements.get('ana-start').value = '1.1';
    fixture.elements.get('ana-end').value = '17.1';
    fixture.host.document.dispatchEvent({ type: 'click', target: button, preventDefault() {} });
    for (const [id, callback] of [...fixture.frames]) { fixture.frames.delete(id); callback(performance.now()); }
    await settle();
    assert.ok(messages[2].bytes > 0);
    assert.notEqual(messages[2].key, messages[0].key);
    assert.equal(left.length, 80000);
    assert.equal(right.length, 80000);
    assert.equal(fixture.elements.get('ana-msg').textContent.startsWith('Error:'), false);
    assert.equal(fixture.logs.some(parts => String(parts[0]).includes('回退主线程')), false);
});

test('compiled analysis cancelled by switching songs cannot apply the old loop', async () => {
    const fixture = boot();
    fixture.audio.decoded = periodicSignal();
    importFiles(fixture, [localFile('a-old.flac'), localFile('b-next.flac')]);
    await settle();
    analyze(fixture);
    fixture.elements.get('next-btn').click();
    await settle();
    for (const [id, callback] of [...fixture.frames]) { fixture.frames.delete(id); callback(performance.now()); }
    await settle();
    assert.equal(fixture.elements.get('track-title').textContent, 'b-next');
    assert.equal(fixture.elements.get('ana-run').disabled, false);
    assert.equal(fixture.audio.sources.at(-1).loop, false);
    assert.equal(fixture.elements.get('loop-enable').checked, false);
});

test('compiled analysis ignores a late Worker result after switching songs', async () => {
    const fixture = boot();
    let pendingWorker;
    fixture.host.Worker = class {
        constructor() { pendingWorker = this; }
        postMessage(message) { this.message = message; }
        terminate() { this.terminated = true; }
    };
    fixture.audio.decoded = periodicSignal();
    importFiles(fixture, [localFile('a-analysis-old.flac'), localFile('b-analysis-new.flac')]);
    await settle();
    analyze(fixture);
    for (const [id, callback] of [...fixture.frames]) { fixture.frames.delete(id); callback(performance.now()); }
    await settle();
    assert.equal(fixture.elements.get('ana-run').disabled, true);
    fixture.elements.get('next-btn').click();
    await settle();
    assert.equal(pendingWorker.terminated, true);
    pendingWorker.onmessage({ data: { jobId: pendingWorker.message.jobId, ok: true,
        result: { start: 4, end: 12, confidence: 100, diff: 0 } } });
    await settle();
    assert.equal(fixture.elements.get('track-title').textContent, 'b-analysis-new');
    assert.equal(fixture.elements.get('ana-run').disabled, false);
    assert.equal(fixture.elements.get('loop-enable').checked, false);
    assert.equal(fixture.elements.get('ana-msg').textContent, '');
});

test('compiled analysis falls back safely even if transfer detached the local window before failing', async () => {
    const fixture = boot();
    fixture.host.Worker = class {
        postMessage(message, transfer) {
            structuredClone(message, { transfer });
            throw new Error('transport failure after transfer');
        }
        terminate() {}
    };
    const buffer = periodicSignal();
    fixture.audio.decoded = buffer;
    importFiles(fixture, [localFile('transfer-fallback.flac')]);
    await settle();
    analyze(fixture);
    for (const [id, callback] of [...fixture.frames]) { fixture.frames.delete(id); callback(performance.now()); }
    await settle();
    assert.equal(buffer.getChannelData(0).length, 80000);
    assert.match(fixture.elements.get('ana-msg').textContent, /匹配评分/);
    assert.equal(fixture.elements.get('ana-run').disabled, false);
    assert.equal(fixture.logs.some(parts => String(parts[0]).includes('回退主线程')), true);
});

async function pendingAnalysis({ configuration = null, sli = null } = {}) {
    const fixture=boot(),workers=[];
    fixture.host.Worker=class {
        constructor(){workers.push(this);}
        postMessage(message){this.message=message;}
        terminate(){this.terminated=true;}
        reply(start=4,end=12,confidence=100,detail){this.onmessage({data:{jobId:this.message.jobId,ok:true,result:{start,end,confidence,diff:1-confidence/100,detail}}});}
    };
    fixture.audio.decoded=periodicSignal(44100);
    importFiles(fixture,[localFile('edit-analysis.flac'), ...(sli ? [{ name: 'edit-analysis.flac.sli', text: async () => sli }] : [])]);await settle();
    if (configuration) {
        for (const [id, value] of [['loop-start', configuration.start], ['loop-end', configuration.end]]) {
            const control = fixture.elements.get(id); control.value = String(value); control.dispatchEvent({ type: 'input', target: control });
        }
        const control = fixture.elements.get('loop-enable'); control.checked = true;
        control.dispatchEvent({ type: 'change', target: control });
        if (!configuration.active) { control.checked = false; control.dispatchEvent({ type: 'change', target: control }); }
    }
    analyze(fixture);
    const flush=async()=>{for(const [id,callback] of [...fixture.frames]){fixture.frames.delete(id);callback(performance.now());}await settle();};
    return {...fixture,workers,flush};
}

test('splice loudness hints distinguish a louder B point from a quieter one', async () => {
    for (const [db, expected] of [[5, /\+5\.0 dB（B 点比 A 点更响/], [-5, /-5\.0 dB（B 点比 A 点更轻/], [1, null]]) {
        const f = await pendingAnalysis();
        await f.flush();
        f.workers[0].reply(4, 12, 55, { spliceLoudnessDiffDb: db });
        await settle();
        const text = f.elements.get('ana-details').textContent;
        if (expected) assert.match(text, expected);
        else assert.doesNotMatch(text, /接缝音量差/);
    }
});

for(const [id,event,value] of [['ana-start','input','6'],['ana-end','input','14'],['ana-mode','change','fast'],['loop-start','input','5'],['loop-enable','change',null]]) {
    test(`compiled analysis cancels when ${id} changes and ignores late responses`,async()=>{
        const f=await pendingAnalysis();await f.flush();
        const worker=f.workers[0],control=f.elements.get(id);
        if(value!==null)control.value=value;else control.checked=false;
        control.dispatchEvent({type:event,target:control});
        assert.equal(worker.terminated,true);assert.equal(f.elements.get('ana-run').disabled,false);
        worker.reply();await settle();
        assert.equal(f.elements.get('loop-enable').checked,false);
        assert.equal(f.elements.get('ana-msg').textContent,'');
        assert.equal(f.logs.some(parts=>String(parts[0]).includes('回退主线程')),false);
    });
}

test('compiled analysis input edits before its first frame do not launch a worker',async()=>{
    const f=await pendingAnalysis(),control=f.elements.get('ana-start');
    control.value='6';control.dispatchEvent({type:'input',target:control});await f.flush();
    assert.equal(f.workers.length,0);assert.equal(f.elements.get('ana-run').disabled,false);
});

test('compiled analysis snapshot rejects changes without DOM edit events',async()=>{
    const f=await pendingAnalysis();await f.flush();
    f.elements.get('ana-end').value='14';f.workers[0].reply();await settle();
    assert.equal(f.elements.get('loop-enable').checked,false);
    assert.equal(f.elements.get('ana-run').disabled,false);assert.equal(f.elements.get('ana-msg').textContent,'');
});

test('an old cancelled analysis cannot clear a newer run or replace its result',async()=>{
    const f=await pendingAnalysis();await f.flush();const old=f.workers[0];
    const control=f.elements.get('ana-start');control.value='6';control.dispatchEvent({type:'input',target:control});
    analyze(f);await f.flush();const next=f.workers[1];
    old.reply();await settle();
    assert.equal(f.elements.get('ana-run').disabled,true);assert.equal(f.elements.get('loop-enable').checked,false);
    next.reply(4+18/44100,12+39/44100);await settle();
    assert.equal(f.elements.get('ana-run').disabled,false);assert.match(f.elements.get('ana-msg').textContent,/匹配评分/);
    const precise=f.audio.sources.at(-1);const enable=f.elements.get('loop-enable');
    enable.checked=false;enable.dispatchEvent({type:'change',target:enable});
    enable.checked=true;enable.dispatchEvent({type:'change',target:enable});
    assert.equal(f.audio.sources.at(-1).loopStart,precise.loopStart);
    assert.equal(f.audio.sources.at(-1).loopEnd,precise.loopEnd);
});

test('capturing a new rough point cancels pending analysis without stopping audio',async()=>{
    const f=await pendingAnalysis();await f.flush();const source=f.audio.sources.at(-1);
    const button=f.host.document.createElement('button');button.dataset.action='capture';button.dataset.point='a';
    f.host.document.dispatchEvent({type:'click',target:button,preventDefault(){}});await settle();
    assert.equal(f.workers[0].terminated,true);assert.equal(f.elements.get('ana-run').disabled,false);
    assert.equal(f.audio.sources.at(-1),source);
});

test('compiled SLI export keeps sample positions after toggling a precise loop',async()=>{
    const f=await pendingAnalysis();await f.flush();
    f.workers[0].reply(4+18/44100,12+39/44100);await settle();
    const enable=f.elements.get('loop-enable');
    enable.checked=false;enable.dispatchEvent({type:'change',target:enable});
    enable.checked=true;enable.dispatchEvent({type:'change',target:enable});
    const blobs=[];
    f.host.URL=class extends URL {
        static createObjectURL(blob){blobs.push(blob);return 'blob:test-export';}
        static revokeObjectURL(){}
    };
    const button=f.host.document.createElement('button');button.dataset.action='export-sli';
    f.host.document.dispatchEvent({type:'click',target:button,preventDefault(){}});
    assert.equal(blobs.length,1);
    const text = await blobs[0].text();
    assert.equal(text, formatSliLoop(529239, 176418));
    assert.deepEqual(await parseSliFile({ text: async () => text }), { status: 'valid', fromSamples: 529239, toSamples: 176418 });
});

function analysisAction(fixture, action) {
    const button = fixture.host.document.createElement('button'); button.dataset.action = action;
    fixture.host.document.dispatchEvent({ type: 'click', target: button, preventDefault() {} });
}

for (const confidence of [30, 65, 100]) test(`analysis auto-applies ${confidence}-point candidates only when no loop is configured`, async () => {
    const f = await pendingAnalysis(); await f.flush(); f.workers[0].reply(4, 12, confidence); await settle();
    assert.equal(f.elements.get('loop-enable').checked, true);
    assert.equal(f.elements.get('ana-result').hidden, false);
    assert.equal(f.elements.get('ana-apply').disabled, true);
    assert.equal(f.elements.get('ana-restore').disabled, false);
    assert.match(f.elements.get('ana-details').textContent, /周期 8\.00000s → 8\.00000s/);
    analysisAction(f, 'restore-analysis');
    assert.equal(f.elements.get('loop-enable').checked, false);
    assert.equal(f.elements.get('ana-apply').disabled, false);
    assert.equal(f.elements.get('ana-restore').disabled, true);
    analysisAction(f, 'apply-analysis');
    assert.equal(f.elements.get('loop-enable').checked, true);
});

for (const active of [false, true]) for (const confidence of [45, 100]) {
    test(`analysis protects an existing ${active ? 'active' : 'disabled'} loop at score ${confidence}, then applies and restores precisely`, async () => {
        const configuration = { active, start: 3 + 11 / 44100, end: 9 + 25 / 44100 };
        const f = await pendingAnalysis({ configuration }); await f.flush();
        const oldSource = f.audio.sources.at(-1), oldStart = f.elements.get('loop-start').value, oldEnd = f.elements.get('loop-end').value;
        f.workers[0].reply(4, 12, confidence); await settle();
        assert.equal(f.audio.sources.at(-1), oldSource);
        assert.equal(f.elements.get('loop-enable').checked, active);
        assert.equal(f.elements.get('loop-start').value, oldStart); assert.equal(f.elements.get('loop-end').value, oldEnd);
        assert.equal(f.elements.get('ana-apply').disabled, false);
        assert.match(f.elements.get('ana-msg').textContent, /原循环保持不变/);
        analysisAction(f, 'apply-analysis');
        assert.equal(f.audio.sources.at(-1).loopStart, 4); assert.equal(f.audio.sources.at(-1).loopEnd, 12);
        analysisAction(f, 'restore-analysis');
        assert.equal(f.elements.get('loop-enable').checked, active);
        if (active) {
            assert.equal(f.audio.sources.at(-1).loopStart, configuration.start);
            assert.equal(f.audio.sources.at(-1).loopEnd, configuration.end);
        } else {
            const control = f.elements.get('loop-enable'); control.checked = true; control.dispatchEvent({ type: 'change', target: control });
            assert.equal(f.audio.sources.at(-1).loopStart, configuration.start);
            assert.equal(f.audio.sources.at(-1).loopEnd, configuration.end);
        }
    });
}

test('analysis preserves imported SLI until explicit apply, including its original precise endpoints', async () => {
    const f = await pendingAnalysis({ sli: formatSliLoop(529239, 176418) }); await f.flush();
    const original = f.audio.sources.at(-1);
    f.workers[0].reply(); await settle();
    assert.equal(f.audio.sources.at(-1), original);
    assert.equal(f.elements.get('ana-apply').disabled, false);
    analysisAction(f, 'apply-analysis'); analysisAction(f, 'restore-analysis');
    assert.equal(f.audio.sources.at(-1).loopStart, 176418 / 44100);
    assert.equal(f.audio.sources.at(-1).loopEnd, 529239 / 44100);
});

test('unreliable and invalid candidates never replace a configured loop', async () => {
    for (const configuration of [null, { active: true, start: 3, end: 9 }]) for (const [start, end, score] of [[4, 12, 29], [NaN, 12, 100], [4, 80, 100]]) {
        const f = await pendingAnalysis({ configuration }); await f.flush();
        const original = f.audio.sources.at(-1); f.workers[0].reply(start, end, score); await settle();
        assert.equal(f.audio.sources.at(-1), original);
        assert.equal(f.elements.get('ana-result').hidden, true);
        assert.equal(!!f.elements.get('loop-enable').checked, !!configuration);
    }
});

test('candidate audition loops across its own B/A seam without changing the original loop or decoding another buffer', async () => {
    const f = await pendingAnalysis({ configuration: { active: true, start: 3, end: 9 } }); await f.flush();
    f.workers[0].reply(); await settle(); const decoded = f.audio.decodeCalls.length;
    analysisAction(f, 'preview-analysis');
    const preview = f.audio.sources.at(-1);
    assert.equal(preview.loopStart, 4); assert.equal(preview.loopEnd, 12); assert.equal(preview.started[1], 10.5);
    assert.equal(f.elements.get('loop-start').value, '3.000'); assert.equal(f.elements.get('loop-end').value, '9.000');
    assert.equal(f.audio.decodeCalls.length, decoded);
    const timer = [...f.timers].filter(([, timer]) => timer.delay === 6000).at(-1);
    assert.ok(timer); f.timers.delete(timer[0]); timer[1].callback();
    assert.equal(preview.stopped, true);
    assert.equal(f.elements.get('loop-enable').checked, true);
    f.elements.get('play-btn').click(); await settle();
    assert.equal(f.audio.sources.at(-1).loopStart, 3); assert.equal(f.audio.sources.at(-1).loopEnd, 9);
});

test('auditioning a candidate for a disabled loop does not show permanent loop markers or enable the original setting', async () => {
    const f = await pendingAnalysis({ configuration: { active: false, start: 3, end: 9 } }); await f.flush();
    f.workers[0].reply(); await settle(); analysisAction(f, 'preview-analysis');
    assert.equal(f.elements.get('loop-enable').checked, false);
    assert.equal(f.elements.get('loop-status').style.display, 'none');
    assert.equal(f.elements.get('marker-a').style.display, 'none');
    assert.equal(f.elements.get('marker-b').style.display, 'none');
});

test('a stale audition timer cannot stop manual playback or a different track', async () => {
    const f = await pendingAnalysis({ configuration: { active: true, start: 3, end: 9 } }); await f.flush();
    f.workers[0].reply(); await settle(); analysisAction(f, 'preview-analysis');
    const stop = [...f.timers.values()].filter(timer => timer.delay === 6000).at(-1).callback;
    f.elements.get('play-btn').click(); await settle(); f.elements.get('play-btn').click(); await settle();
    const source = f.audio.sources.at(-1); stop();
    assert.notEqual(source.stopped, true);
    importFiles(f, [localFile('another.flac')]); await settle();
    const next = f.audio.sources.at(-1); stop(); analysisAction(f, 'apply-analysis'); analysisAction(f, 'restore-analysis');
    assert.equal(f.audio.sources.at(-1), next); assert.notEqual(next.stopped, true);
    assert.equal(f.elements.get('ana-result').hidden, true);
});

test('an old audition timeout cannot clear the timer or stop source belonging to a new audition', async () => {
    const f = await pendingAnalysis({ configuration: { active: true, start: 3, end: 9 } }); await f.flush();
    f.workers[0].reply(); await settle(); analysisAction(f, 'preview-analysis');
    const old = [...f.timers.values()].filter(timer => timer.delay === 6000).at(-1).callback;
    analysisAction(f, 'preview-analysis');
    const preview = f.audio.sources.at(-1);
    const current = [...f.timers].filter(([, timer]) => timer.delay === 6000).at(-1);
    old(); assert.notEqual(preview.stopped, true); assert.equal(f.timers.has(current[0]), true);
    current[1].callback(); assert.equal(preview.stopped, true);
});

test('editing loop fields or rough points invalidates completed candidates and undo', async () => {
    for (const id of ['loop-start', 'ana-end', 'base-rate']) {
        const f = await pendingAnalysis(); await f.flush(); f.workers[0].reply(); await settle();
        const control = f.elements.get(id); control.value = id === 'base-rate' ? '48000' : '6';
        control.dispatchEvent({ type: 'input', target: control });
        assert.equal(f.elements.get('ana-result').hidden, true);
        const current = f.audio.sources.at(-1); analysisAction(f, 'restore-analysis'); analysisAction(f, 'apply-analysis');
        assert.equal(f.audio.sources.at(-1), current);
    }
});

test('release tag must match the version and notes contain only that version', () => {
    const text = '# Changelog\n\n## v0.0.6 - 2026-10-18\n\n### Changed\n\n- current\n\n## v0.0.5 - 2026-10-01\n\n- older';
    assert.equal(releaseNotes(text, '0.0.6'), '### Changed\n\n- current');
    assert.doesNotThrow(() => validateReleaseTag('v0.0.6', '0.0.6'));
    for (const tag of ['v0.0.5', 'v0.0.6;echo', '0.0.6', 'v0.0.6-rc.1']) assert.throws(() => validateReleaseTag(tag, '0.0.6'));
    assert.throws(() => releaseNotes(text, '9.9.9'));
});

test('development server serves only the generated page and closes cleanly', async () => {
    const server = await startDevServer({ port: 0, watch: false });
    try {
        const page = await fetch(server.url);
        assert.equal(page.status, 200);
        checkHtml(await page.text(), built.version);
        assert.equal((await fetch(`${server.url}/src/app.js`)).status, 404);
        assert.equal((await fetch(server.url, { method: 'POST' })).status, 405);
    } finally {
        await server.close();
    }
});
