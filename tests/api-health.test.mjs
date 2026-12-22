import test from 'node:test';
import assert from 'node:assert/strict';
import { health, reportHealth } from '../scripts/api-health.mjs';

const good = () => Response.json({ code: 200, result: { songs: [{ id: 1 }] }, songs: [{ id: 186016 }],
    playlist: { trackIds: [1] }, artist: { id: 6452 }, album: { id: 18905 }, lrc: { lyric: 'ok' },
    data: [{ id: 524543708, code: 404 }, { id: 492833245, code: 200, url: 'https://cdn.invalid/a' }] });
const run = fn => health('https://api.test', fn, async () => {});

test('public API probes use eight anonymous GETs, do not contact the media host and retry only failures', async () => {
    const calls = [];
    const rows = await run((url, options) => {
        calls.push({ url, options });
        return calls.length === 2 ? Response.json({ code: 429 }) : good();
    });
    assert.equal(calls.length, 9);
    assert.ok(calls.every(({ url, options }) => url.startsWith('https://api.test/') && !options.method
        && options.credentials === 'omit' && options.redirect === 'error'));
    assert.equal(rows[1].first, '业务码 429');
    assert.ok(rows.every(row => !row.problem));
});

test('outage budget, invalid payloads and no leaks', async () => {
    let count = 0;
    const rows = await run(() => {
        count++;
        if (count % 4 === 0) throw new DOMException('private', 'TimeoutError');
        if (count % 4 === 1) return new Response('private', { status: 503 });
        if (count % 4 === 2) return new Response('private');
        return Response.json({ code: 200, private: 'private' });
    });
    assert.equal(count, 12);
    assert.deepEqual(rows.slice(0, 4).map(row => row.problem), ['HTTP 503', '非 JSON 响应', '返回数据不符合预期', '超时']);
    assert.doesNotMatch(JSON.stringify(rows), /private/);
});

test('monitor deduplicates incidents and closes and reopens only its own thread', async () => {
    let issue;
    const writes = [];
    const request = (path, method, body) => {
        if (!method) return [{ ...issue, number: 9, user: { login: 'someone' } }, ...(issue ? [issue] : [])];
        writes.push([path, method, body.state]);
        issue = { number: 42, user: { login: 'github-actions[bot]' }, state: 'open', ...body };
    };
    const fail = [{ endpoint: '/search', first: '超时', problem: '超时' }];
    for (const rows of [[], fail, fail, [{ problem: '网络错误' }], [], [], fail]) {
        await reportHealth(rows, request, 'https://github.com/run/' + writes.length);
    }
    assert.deepEqual(writes, [['issues', 'POST', undefined], ['issues/42', 'PATCH', 'closed'], ['issues/42', 'PATCH', 'open']]);
});
