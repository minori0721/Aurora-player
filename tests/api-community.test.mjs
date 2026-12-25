import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, watch } from '../scripts/api-community.mjs';

function fixture() {
    const deps = Object.fromEntries(['axios', 'express', 'express-fileupload', 'music-metadata',
        'node-forge', '@unblockneteasemusic/server'].map(name => [name, { version: '1.2.3' }]));
    const lock = { importers: { '.': { dependencies: deps } } };
    let issue;
    const state = { writes: [], changes: ['README.md'], api: '4.34.1', alerts: [], get issue() { return issue; },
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
        if (!method && path === 'issues/5') return { ...issue, ...state.intervention };
        if (!method) return issue ? [issue] : [];
        state.writes.push([method, path, body.state]);
        issue = { user: { login: 'github-actions[bot]' }, number: 5, state: 'open', comments: 0, updated_at: '2026-12-22T20:02:27Z',
            labels: [], assignees: [], locked: false, milestone: null, ...issue, ...body };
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
    assert.deepEqual(f.writes, [['POST', 'issues', undefined], ['PATCH', 'issues/5', undefined]]);
    assert.equal(f.issue.state, 'open');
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
    assert.equal(f.issue.state, 'closed');
    await watch(f.request, f.read);
    f.api = '4.35.0';
    await watch(f.request, f.read);
    assert.deepEqual(f.writes.map(write => write[2]), [undefined, undefined, undefined, 'open']);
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
    assert.deepEqual(f.writes.map(write => write[2]), [undefined, undefined]);
    assert.equal(f.issue.state, 'closed');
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

const active = { severity: 'high', ghsa_id: 'GHSA-6746-99mh-37fc' };
const duplicate = { severity: 'high', ghsa_id: 'GHSA-32c9-gh73-v4mq' };

async function alertFixture() {
    const f = fixture();
    f.alerts = [active];
    await watch(f.request, f.read);
    f.alerts = [];
    return f;
}

test('only full recovery repeats security reads, closes once and reopens for a later incident', async () => {
    const f = fixture();
    const checks = [];
    const read = (url, recheck) => {
        if (recheck) checks.push(url);
        return f.read(url);
    };
    f.alerts = [active, duplicate];
    await watch(f.request, read);
    f.alerts[1] = { ...duplicate, withdrawn_at: '2026-12-22T00:00:00Z' };
    await watch(f.request, read);
    assert.equal(f.issue.state, 'open');
    assert.match(f.issue.body, /GHSA-6746/);
    assert.doesNotMatch(f.issue.body, /GHSA-32c9/);
    assert.deepEqual(checks, []);
    f.alerts.shift();
    const recovery = await watch(f.request, read);
    assert.equal(f.issue.state, 'closed');
    assert.match(recovery.report, /自动关闭/);
    assert.match(f.issue.body, /已清除/);
    assert.equal(new Set(checks).size, 7);
    await watch(f.request, read);
    f.alerts = [active];
    await watch(f.request, read);
    assert.deepEqual(f.writes.map(w => w[2]), [undefined, undefined, 'closed', 'open']);
    assert.equal(checks.length, 7);
});

test('refreshing a closed report cannot close it again after a concurrent manual reopen', async () => {
    const f = await alertFixture();
    f.close();
    await watch((path, method, body) => {
        if (method === 'PATCH') {
            f.issue.state = 'open';
            assert.equal(Object.hasOwn(body, 'state'), false);
        }
        return f.request(path, method, body);
    }, f.read);
    assert.equal(f.writes.length, 2);
    assert.equal(f.issue.state, 'open');
    await watch(f.request, f.read);
    assert.equal(f.issue.state, 'open');
});

test('open community notes survive mixed reports and partial recovery until manually acknowledged', async () => {
    const f = fixture();
    f.changes = ['module/lyric_new.js'];
    await watch(f.request, f.read);
    f.alerts = [active, duplicate];
    await watch(f.request, f.read);
    f.alerts.pop();
    await watch(f.request, f.read);
    f.alerts = [];
    await watch(f.request, f.read);
    assert.equal(f.issue.state, 'open');
    assert.match(f.issue.body, /lyric\/new/);
    assert.doesNotMatch(f.issue.body, /GHSA-/);
    f.close();
    f.alerts = [active];
    await watch(f.request, f.read);
    assert.doesNotMatch(f.issue.body, /lyric\/new/);
    f.alerts = [];
    await watch(f.request, f.read);
    assert.equal(f.issue.state, 'closed');
});

test('a new release during alert recovery still requires manual review', async () => {
    const f = await alertFixture();
    f.api = '4.35.0';
    await watch(f.request, f.read);
    await watch(f.request, f.read);
    assert.match(f.issue.body, /4\.35\.0/);
    assert.equal(f.issue.state, 'open');
});

test('incomplete comparisons keep the original notification and retry a clean result', async () => {
    const f = await alertFixture();
    const original = f.issue.body;
    f.head = '2'.repeat(40);
    f.broken = true;
    const partial = await watch(f.request, f.read);
    assert.deepEqual(partial.unavailable, ['MFC 差异']);
    assert.doesNotMatch(partial.report, /已清除/);
    assert.equal(f.issue.body, original);
    assert.equal(f.writes.length, 1);
    f.broken = false;
    await watch(f.request, f.read, partial.checkpoint);
    assert.equal(f.issue.state, 'closed');
});

test('malformed, truncated or unavailable advisories cannot clear a previous warning', async () => {
    const f = await alertFixture();
    for (const bad of [null, {}, [{}], [{ ...active, severity: 'unknown' }], [{ ...active, withdrawn_at: 'invalid' }],
        Array(100).fill({ ...active, severity: 'low' })]) {
        const result = await watch(f.request, url => url.includes('/advisories?') ? bad : f.read(url));
        assert.deepEqual(result.unavailable, ['依赖公告']);
        assert.equal(f.writes.length, 1);
        assert.equal(f.issue.state, 'open');
    }
});

test('an inconsistent or failed second pass leaves state untouched for retry', async () => {
    const f = await alertFixture();
    for (const reason of ['alert', 'lock', 'timeout']) {
        const result = await watch(f.request, async (url, recheck) => {
            if (!recheck) return f.read(url);
            if (reason === 'timeout') throw Error('timeout');
            if (reason === 'alert' && url.includes('/advisories?')) return [active];
            if (reason === 'lock' && url.endsWith('pnpm-lock.yaml')) return { ...await f.read(url), sha: 'other' };
            return f.read(url);
        });
        assert.deepEqual(result.unavailable, ['依赖告警关闭前复核']);
        assert.equal(f.writes.length, 1);
        assert.equal(f.issue.state, 'open');
    }
    await watch(f.request, f.read);
    assert.equal(f.issue.state, 'closed');
});

test('manual edits, comments, assignments and changes made during recheck prevent auto-close', async () => {
    for (const details of [{ comments: 1 }, { title: 'manual' }, { labels: ['hold'] }, { assignees: [{}] },
        { body: 'edited' }, { milestone: {} }, { sub_issues_summary: { total: 1 } }, { locked: true },
        { updated_at: undefined }, { labels: undefined }, { assignees: undefined }]) {
        const f = await alertFixture();
        Object.assign(f.issue, details.body ? { body: f.issue.body + '\nmanual note' } : details);
        await watch(f.request, f.read);
        assert.equal(f.writes.length, 1);
        assert.equal(f.issue.state, 'open');
    }
    for (const details of [{ comments: 1 }, { updated_at: 'later' }, { state: 'closed' }, { body: 'changed' },
        { user: { login: 'someone' } }, { pull_request: {} }]) {
        const f = await alertFixture();
        f.intervention = details;
        const result = await watch(f.request, f.read);
        assert.equal(result.unavailable.length, 1);
        assert.equal(f.writes.length, 1);
    }
});
