import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, watch } from '../scripts/api-community.mjs';

function fixture() {
    const deps = Object.fromEntries(['axios', 'express', 'express-fileupload', 'music-metadata',
        'node-forge', '@unblockneteasemusic/server'].map(name => [name, { version: '1.2.3' }]));
    const lock = { importers: { '.': { dependencies: deps } } };
    let issue;
    const state = { writes: [], changes: ['README.md'], api: '4.34.1', alerts: [],
        head: '1'.repeat(40), ranges: [], close: () => { issue.state = 'closed'; } };
    state.read = async url => {
        if (url.endsWith('/pnpm-lock.yaml')) return { content: Buffer.from(JSON.stringify(lock)).toString('base64') };
        if (url.includes('/advisories?')) return url.endsWith('axios%401.2.3') ? state.alerts : [];
        if (url.endsWith('/main')) return { sha: state.head };
        if (url.includes('/compare/')) {
            state.ranges.push(url.split('/compare/')[1]);
            if (state.broken) throw Error('offline');
            return { status: 'ahead', files: state.changes.map(filename => ({ filename })) };
        }
        if (url.endsWith('/releases/latest')) return { tag_name: 'v4.42.1' };
        if (url.endsWith('/NeteaseCloudMusicApi/latest')) return { version: state.api };
        if (url.endsWith('unblockmusic-utils/latest')) return { version: '1.0.1' };
        throw Error('unexpected URL');
    };
    state.request = (path, method, body) => {
        if (!method) return issue ? [issue] : [];
        state.writes.push([method, path, body.state]);
        issue = { user: { login: 'github-actions[bot]' }, number: 5, state: 'open', ...body };
    };
    return state;
}

test('only changes touching relevant paths or versions update the bot issue', async () => {
    const f = fixture();
    assert.equal((await watch(f.request, f.read)).changes, false);
    f.changes = ['module/song_url_v1.js', 'module/unrelated.js', 'util/request.js', 'package.json'];
    const update = await watch(f.request, f.read);
    assert.deepEqual(update.unavailable, []);
    assert.match(update.report, /\/song\/url\/v1/);
    assert.doesNotMatch(update.report, /unrelated/);
    assert.deepEqual(classify([{ previous_filename: 'module/user_cloud.js', filename: 'removed.js' }]), ['Aurora 接口：/user/cloud']);
    await watch(f.request, f.read);
    f.api = '4.35.0';
    await watch(f.request, f.read);
    assert.deepEqual(f.writes, [['POST', 'issues', undefined], ['PATCH', 'issues/5', 'open']]);
});

test('silent comparisons advance before and after the first report and a failed diff retries', async () => {
    const f = fixture();
    const first = await watch(f.request, f.read);
    await watch(f.request, f.read, first.checkpoint);
    assert.equal(f.ranges.length, 1);
    assert.deepEqual(f.writes, []);
    f.head = '2'.repeat(40);
    f.broken = true;
    const failed = await watch(f.request, f.read, first.checkpoint);
    assert.deepEqual(failed.checkpoint, first.checkpoint);
    f.broken = false;
    f.changes = ['module/album.js'];
    const update = await watch(f.request, f.read, failed.checkpoint);
    assert.equal(f.ranges.at(-1), first.next.sha + '...' + f.head);
    f.head = '3'.repeat(40);
    f.changes = ['README.md'];
    const quiet = await watch(f.request, f.read, first.checkpoint);
    assert.equal(f.ranges.at(-1), update.next.sha + '...' + f.head);
    f.head = '4'.repeat(40);
    await watch(f.request, f.read, quiet.checkpoint);
    assert.equal(f.ranges.at(-1), quiet.next.sha + '...' + f.head);
    assert.equal(f.writes.length, 1);
});

test('a closed issue stays closed on partial or full recovery, but reopens on new findings', async () => {
    const f = fixture();
    f.alerts = ['a', 'b'].map(id => ({ severity: 'high', ghsa_id: 'GHSA-' + id }));
    await watch(f.request, f.read);
    f.close();
    f.alerts.pop();
    await watch(f.request, f.read);
    f.alerts = [];
    const recovery = await watch(f.request, f.read);
    assert.match(recovery.report, /已清除/);
    await watch(f.request, f.read);
    f.api = '4.35.0';
    await watch(f.request, f.read);
    assert.deepEqual(f.writes.map(write => write[2]), [undefined, 'closed', 'closed', 'open']);
});

test('withdrawn advisories neither trigger a notification nor hide remaining alerts', async () => {
    const f = fixture();
    const withdrawn = { severity: 'high', ghsa_id: 'GHSA-duplicate', withdrawn_at: '2026-12-22T00:00:00Z' };
    f.alerts = [withdrawn];
    assert.equal((await watch(f.request, f.read)).changes, false);
    assert.deepEqual(f.writes, []);

    f.alerts.push({ severity: 'high', ghsa_id: 'GHSA-active', withdrawn_at: null });
    const active = await watch(f.request, f.read);
    assert.match(active.report, /GHSA-active/);
    assert.doesNotMatch(active.report, /GHSA-duplicate/);
    assert.equal(active.next.alerts.length, 1);
    f.close();
    f.alerts[1].withdrawn_at = withdrawn.withdrawn_at;
    const cleared = await watch(f.request, f.read);
    assert.match(cleared.report, /已清除/);
    assert.equal((await watch(f.request, f.read)).changes, false);
    assert.deepEqual(f.writes.map(write => write[2]), [undefined, 'closed']);
});

test('failed comparisons retain the cursor without suppressing independent alerts', async () => {
    const f = fixture();
    f.broken = true;
    f.alerts = [{ severity: 'high', ghsa_id: 'GHSA-example' }];
    const first = await watch(f.request, f.read);
    assert.match(first.report, /GHSA-example/);
    assert.deepEqual(first.unavailable, ['MFC 差异']);
    assert.equal((await watch(f.request, f.read)).changes, false);
    f.broken = false;
    f.changes = ['module/lyric_new.js'];
    assert.match((await watch(f.request, f.read)).report, /lyric\/new/);
    f.alerts = [];
    assert.match((await watch(f.request, f.read)).report, /已清除/);
    assert.equal((await watch(undefined, f.read)).changes, true);
});

test('an outage never overwrites the last successful community report', async () => {
    const f = fixture();
    const result = await watch(f.request, async () => { throw Error('offline'); });
    assert.equal(result.unavailable.length, 5);
    assert.equal(result.changes, false);
    assert.deepEqual(f.writes, []);
});
