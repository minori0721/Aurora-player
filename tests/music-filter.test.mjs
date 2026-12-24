import test from 'node:test';
import assert from 'node:assert/strict';
import { attachPlaylistFilter, filterItems, mergeArtistResults } from '../src/netease/filter.js';
import { createHost } from './helpers/host.mjs';

test('a playlist page arriving during composition keeps the input and filters new rows on commit', t => {
    const doc = createHost().host.document;
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
    t.after(() => previous ? Object.defineProperty(globalThis, 'document', previous) : delete globalThis.document);
    const make = doc.createElement;
    doc.createElement = tag => {
        const bar = make(tag);
        const children = { input: make('input'), button: make('button'), span: make('span') };
        bar.querySelector = selector => children[selector];
        return bar;
    };
    let current;
    const row = textContent => ({ querySelector: () => ({ textContent }) });
    let rows = [row('夏夜')];
    const visit = {};
    const container = {
        parentElement: { querySelector: () => current, insertBefore: bar => { current = bar; } },
        querySelectorAll: selector => selector === '.my-playlists-title' ? [] : rows
    };
    attachPlaylistFilter(container, visit);
    const input = current.querySelector('input');
    input.value = 'yue';
    input.oninput({ isComposing: true });
    rows = [row('夏夜'), row('月光')];
    attachPlaylistFilter(container, visit);
    assert.equal(current.querySelector('input'), input);
    assert.deepEqual(rows.map(r => r.hidden), [false, false]);
    input.value = '月';
    input.dispatchEvent({ type: 'compositionend' });
    assert.deepEqual(rows.map(r => r.hidden), [true, false]);
    assert.equal(current.querySelector('span').textContent, '1 / 2');
});

test('local filters combine normalized title, artist and alias tokens without changing order', () => {
    const items = [{ id: 1, name: 'Ｐｉａｎｏ', ar: [{ name: '新井' }], tns: ['月光'] }, { id: 2, name: 'piano' }];
    assert.deepEqual(filterItems(items, ' 新井   piano 月光 '), [items[0]]);
    assert.deepEqual(filterItems(items, 'PIANO'), items);
    assert.equal(filterItems(items, 'no results').length, 0);
});

test('explicit artist search includes collaborations, deduplicates and rejects namesakes', () => {
    const local = [{ id: 1 }];
    const extra = [{ id: 1, ar: [{ id: 2 }] }, { id: 3, artist: { id: 4 } },
        { id: 4, artists: [{ id: 3 }, { id: 2 }] }, { id: 5, artist: { id: 2 } }];
    assert.deepEqual(mergeArtistResults(local, extra, 2), [local[0], extra[2], extra[3]]);
});
