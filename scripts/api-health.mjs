import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { readPublicConfig } from './config.mjs';
import { findThread, githubRequest, syncThread } from './maintenance-issue.mjs';

const song = 186016;
const playable = [524543708, 478507889, 492833245];
const search = 'keywords=' + encodeURIComponent('周杰伦') + '&limit=1';
const checks = [
    ['/search?' + search, data => data.result?.songs?.[0]?.id],
    ['/cloudsearch?' + search, data => data.result?.songs?.[0]?.id],
    ['/song/detail?ids=' + song, data => data.songs?.[0]?.id === song],
    ['/lyric/new?id=' + song, data => typeof data.lrc?.lyric === 'string' && data.lrc.lyric.trim()],
    ['/playlist/detail?id=3778678&s=0', data => data.playlist?.trackIds?.length],
    ['/album?id=18905', data => data.album?.id === 18905 && data.songs?.length],
    ['/artists?id=6452', data => data.artist?.id === 6452],
    ['/song/url/v1?id=' + playable.join(',') + '&level=standard', data => Array.isArray(data.data)
        && data.data.some(row => playable.includes(row?.id) && row.code === 200
            && /^https?:\/\//.test(row.url) && !row.freeTrialInfo)]
];

async function probe(base, [query, valid], fetchImpl) {
    const start = Date.now();
    const signal = AbortSignal.timeout(12000);
    let problem;
    try {
        const response = await fetchImpl(base + query, { signal, credentials: 'omit', redirect: 'error' });
        if (!response.ok) {
            problem = 'HTTP ' + response.status;
            await response.body?.cancel();
        } else {
            const data = await response.json();
            if (data?.code !== 200) problem = Number.isInteger(data?.code) ? '业务码 ' + data.code : '缺少业务码';
            else if (!valid(data)) problem = '返回数据不符合预期';
        }
    } catch (error) {
        problem = signal.aborted || error.name === 'TimeoutError' ? '超时'
            : error instanceof SyntaxError ? '非 JSON 响应' : '网络错误';
    }
    return { endpoint: query.split('?')[0], problem, ms: Date.now() - start };
}

export async function health(base, fetchImpl = fetch, wait = sleep) {
    const rows = [];
    for (const check of checks) {
        if (rows.length) await wait(750);
        rows.push(await probe(base, check, fetchImpl));
    }
    const failures = rows.filter(row => row.problem);
    if (failures.length) await wait(30000);
    // Cap retries in a widespread outage. Report unconfirmed endpoints separately.
    for (const [index, row] of failures.slice(0, 4).entries()) {
        if (index) await wait(750);
        const retry = await probe(base, checks[rows.indexOf(row)], fetchImpl);
        row.first = row.problem;
        Object.assign(row, retry);
    }
    return rows;
}

const marker = '<!-- aurora-public-api-health -->';
export async function reportHealth(rows, request, run) {
    const failed = rows.filter(row => row.problem && row.first);
    const current = await findThread(request, marker);
    if (!failed.length && (rows.some(row => row.problem) || current?.state !== 'open')) return;
    const summary = failed.map(row => '- ' + row.endpoint + '：' + row.problem).join('\n');
    const title = '公开 API 健康检查';
    if (failed.length && current?.state === 'open' && current.body.split('\n\n')[1] === summary) return;
    await syncThread(request, current, title, [marker, summary || '全部公开检查已恢复。', '[检测记录](' + run + ')'].join('\n\n'),
        failed.length ? 'open' : 'closed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const env = process.env;
    const { API_BASE_URL } = readPublicConfig({ API_BASE_URL: env.SOURCE_CHECK_API_URL || env.API_BASE_URL });
    const rows = await health(API_BASE_URL);
    const report = ['## 公开 API 检查', '', '| 接口 | 首次 | 复查 | 最后耗时 |', '|---|---|---|---:|',
        ...rows.map(row => `| ${row.endpoint} | ${row.first || row.problem || '正常'} | ${row.first ? row.problem || '恢复' : '-'} | ${row.ms} ms |`)].join('\n');
    console.log(report);
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, report + '\n');
    if (rows.some(row => row.problem)) process.exitCode = 1;
    if (process.argv.includes('--notify')) await reportHealth(rows, githubRequest(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN),
        `https://github.com/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`);
}
