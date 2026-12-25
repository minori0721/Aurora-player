import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { findThread, githubRequest, syncThread } from './maintenance-issue.mjs';

const marker = '<!-- aurora-community-watch -->';
const title = 'API 社区更新与依赖提醒';
const alertHeading = 'API 锁文件对应的中高危公告（需核对实际影响）：';
const mfc = 'MFC-Creations/NeteaseCloudMusicApi';
const npmPackages = ['NeteaseCloudMusicApi', '@neteasecloudmusicapienhanced/unblockmusic-utils'];
const baseline = { sha: 'eca6c3f427c17b8841ba12b72e832ce7324d9af5', release: 'v4.42.1',
    npm: ['4.34.1', '1.0.1'], alerts: [] };
const used = new Set(`album album_detail_dynamic album_sub artist_album artist_detail artist_detail_dynamic
artist_mv artist_songs artist_sub artist_top_song artists captcha_sent_v1 cloud_import cloud_match
cloud_upload_complete cloud_upload_token cloudsearch login_cellphone login_qr_check login_qr_create
login_qr_key login_status lyric_new playlist_detail playlist_track_all playlist_tracks search search_match
song_detail song_download_url_v1 song_like song_like_check song_music_detail song_url_match song_url_v1
user_cloud user_cloud_detail user_detail user_playlist vip_info`.split(/\s+/));
const version = /^v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
const sha = /^[0-9a-f]{40}$/;

export function classify(files) {
    const endpoints = new Set(), shared = new Set(), deps = new Set();
    for (const { filename, previous_filename: previous } of files) {
        for (const file of [filename, previous].filter(Boolean)) {
            const name = /^module\/([a-z_0-9]+)\.js$/.exec(file)?.[1];
            if (used.has(name)) endpoints.add('/' + name.replaceAll('_', '/'));
            if (/^(?:(?:util|plugins)\/[\w./-]+|(?:server|app|main|index)\.js|vercel\.json)$/.test(file)) shared.add(file);
            if (['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'Dockerfile'].includes(file)) deps.add(file);
        }
    }
    return [['Aurora 接口', endpoints], ['公共逻辑和部署', shared], ['依赖与构建', deps]]
        .filter(([, set]) => set.size).map(([label, set]) => label + '：' + [...set].slice(0, 50).join('、'));
}

async function readJson(url, token, recheck = false) {
    const headers = { Accept: 'application/json' };
    if (recheck) headers['Cache-Control'] = 'no-cache';
    if (token && new URL(url).origin === 'https://api.github.com') headers.Authorization = 'Bearer ' + token;
    const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(new URL(url).pathname + ': HTTP ' + response.status);
    if (new URL(url).pathname === '/advisories' && response.headers.get('link')?.includes('rel="next"')) {
        throw new Error('Incomplete advisory list');
    }
    return response.json();
}

async function security(read) {
    const file = await read('https://api.github.com/repos/minori0721/api-enhanced/contents/pnpm-lock.yaml');
    const lock = parse(Buffer.from(file.content, 'base64').toString(), { maxAliasCount: 0 });
    const deps = lock.importers['.'].dependencies;
    const alerts = [];
    for (const name of ['axios', 'express', 'express-fileupload', 'node-forge', 'music-metadata', '@unblockneteasemusic/server']) {
        const current = deps[name]?.version || (name === '@unblockneteasemusic/server'
            ? Object.keys(lock.packages).find(key => key.startsWith(name + '@'))?.slice(name.length + 1) : null);
        if (!version.test(current)) throw new Error('Unexpected lock version for ' + name);
        const list = await read('https://api.github.com/advisories?ecosystem=npm&per_page=100&affects='
            + encodeURIComponent(name + '@' + current));
        // A truncated or malformed response is not evidence of recovery.
        if (!Array.isArray(list) || list.length >= 100) throw new Error('Incomplete advisory list');
        for (const item of list) {
            if (item.withdrawn_at != null) {
                if (typeof item.withdrawn_at !== 'string' || !Number.isFinite(Date.parse(item.withdrawn_at))) {
                    throw new Error('Invalid advisory withdrawal');
                }
                continue;
            }
            if (!['critical', 'high', 'medium', 'low'].includes(item.severity) || !/^GHSA-[\w-]+$/.test(item.ghsa_id)) {
                throw new Error('Invalid advisory');
            }
            if (item.severity !== 'low') {
                alerts.push(name + '@' + current + ' ' + item.severity + ' [' + item.ghsa_id + '](https://github.com/advisories/' + item.ghsa_id + ')');
            }
        }
    }
    return { alerts: alerts.sort(), lock: file.sha || file.content };
}

function report(notes, alerts, cleared, unavailable) {
    const lines = [...notes];
    if (alerts.length) lines.push(alertHeading, ...alerts);
    else if (cleared) lines.push('上次记录的依赖告警已清除。');
    if (unavailable.length) lines.push('本次未能核对：' + unavailable.join('、'));
    return ['## API 社区跟踪', ...(lines.length ? lines : ['本周无相关变化。'])].join('\n\n');
}

export async function community(previous = baseline, read = readJson) {
    const base = 'https://api.github.com/repos/' + mfc;
    const results = await Promise.allSettled([
        read(base + '/commits/main'), read(base + '/releases/latest'),
        ...npmPackages.map(name => read('https://registry.npmjs.org/' + name.replace('/', '%2f') + '/latest')),
        security(read)
    ]);
    const unavailable = [];
    function field(index, key, pattern, label, fallback) {
        const value = results[index].value?.[key];
        if (typeof value === 'string' && pattern.test(value)) return value;
        unavailable.push(label);
        return fallback;
    }
    const securityOk = results[4].status === 'fulfilled';
    if (!securityOk) unavailable.push('依赖公告');
    const alerts = securityOk ? results[4].value.alerts : previous.alerts;
    const next = { sha: field(0, 'sha', sha, 'MFC 提交', previous.sha),
        release: field(1, 'tag_name', version, 'MFC 发布', previous.release),
        npm: npmPackages.map((name, i) => field(2 + i, 'version', version, name, previous.npm[i])), alerts };
    if (!sha.test(previous.sha)) throw new Error('Invalid previous revision');
    const notes = [];
    if (previous.sha !== next.sha) {
        const range = previous.sha + '...' + next.sha;
        try {
            const diff = await read(base + '/compare/' + range);
            const groups = classify(diff.files);
            if (diff.status !== 'ahead' || diff.files.length >= 300) groups.push('分支历史变化或文件列表达到上限，请人工核对。');
            if (groups.length) notes.push('[MFC 提交差异](https://github.com/' + mfc + '/compare/' + range + ')', ...groups);
        } catch {
            unavailable.push('MFC 差异');
            next.sha = previous.sha;
        }
    }
    if (previous.release !== next.release) notes.push('[MFC 正式版 ' + next.release + '](https://github.com/' + mfc + '/releases)');
    next.npm.forEach((v, i) => {
        if (previous.npm[i] !== v) notes.push('[' + npmPackages[i] + ' ' + v + '](https://www.npmjs.com/package/' + npmPackages[i] + '/v/' + v + ')');
    });
    const actionable = notes.length > 0 || alerts.some(alert => !previous.alerts.includes(alert));
    const changes = actionable || alerts.length !== previous.alerts.length;
    return { changes, actionable, next, unavailable, notes, lock: results[4].value?.lock,
        report: report(notes, securityOk ? alerts : [], securityOk && previous.alerts.length, unavailable) };
}

function issueBody(summary, state) {
    const encoded = Buffer.from(JSON.stringify(state)).toString('base64');
    return [marker, summary, '<!-- state:' + encoded + ' -->'].join('\n\n');
}

function untouched(issue) {
    return issue?.state === 'open' && !issue.pull_request && issue.user?.login === 'github-actions[bot]'
        && issue.title === title && issue.comments === 0 && issue.locked === false && issue.milestone === null
        && issue.labels?.length === 0 && issue.assignees?.length === 0 && !issue.sub_issues_summary?.total
        && typeof issue.updated_at === 'string' && Number.isFinite(Date.parse(issue.updated_at));
}

async function verifyRecovery(request, read, current, result) {
    const verified = await security(url => read(url, true));
    if (verified.alerts.length || verified.lock !== result.lock) throw new Error('Inconsistent security checks');
    // Re-read immediately before closing; a maintainer may have intervened during the checks.
    const latest = await request('issues/' + current.number);
    return untouched(latest) && latest.number === current.number && latest.updated_at === current.updated_at
        && latest.body === current.body;
}

export async function watch(request, read = (url, recheck) => readJson(url, undefined, recheck), checkpoint) {
    const current = request ? await findThread(request, marker) : undefined;
    const saved = current?.body.match(/<!-- state:([A-Za-z0-9+/=]+) -->/);
    const previous = saved ? JSON.parse(Buffer.from(saved[1], 'base64').toString()) : baseline;
    // A silent week advances the comparison without rewriting the last notification.
    // Ignore stale checkpoints if a newer issue update has already moved the base.
    const resume = checkpoint?.base === previous.sha && typeof checkpoint.sha === 'string' && sha.test(checkpoint.sha);
    const result = await community(resume ? { ...previous, sha: checkpoint.sha } : previous, read);
    result.checkpoint = { base: result.changes ? result.next.sha : previous.sha, sha: result.next.sha };
    if (!result.changes || !request) return result;

    function defer(message) {
        result.report += '\n\n' + message;
        result.checkpoint = { base: previous.sha, sha: resume ? checkpoint.sha : previous.sha };
        return result;
    }
    const next = { ...result.next };
    const open = current?.state === 'open';
    // Keep outstanding community changes across partial recoveries until a maintainer closes the issue.
    const pending = open ? previous.review || [] : [];
    const review = [...new Set([...pending, ...result.notes])];
    if (review.length) next.review = review;
    if (result.unavailable.length) next.unavailable = result.unavailable;
    const cleared = previous.alerts.length && !next.alerts.length;
    const expected = report(pending, previous.alerts, false, previous.unavailable || []);
    if (open && (current.title !== title || !saved || current.body !== issueBody(expected, previous))) {
        return defer('原提醒内容已变化，保留原文，请人工核对。');
    }
    let status = result.actionable ? 'open' : current?.state;
    if (open && cleared && !review.length) {
        if (!untouched(current)) return defer('提醒已有人工跟进或信息不完整，保留原文，请人工核对。');
        if (!result.unavailable.length) {
            try {
                if (await verifyRecovery(request, read, current, result)) status = 'closed';
                else result.unavailable.push('提醒在复核期间发生变化');
            } catch {
                result.unavailable.push('依赖告警关闭前复核');
            }
        }
        if (status !== 'closed') {
            result.report = report([], [], false, result.unavailable);
            return defer('未确认依赖告警已解除，保留原提醒并在下次重试。');
        }
        result.report += '\n\n已复核 API 锁文件和六个依赖，纯依赖提醒已自动关闭。';
    }
    const summary = status === 'open' ? report(review, next.alerts, false, result.unavailable) : result.report;
    await syncThread(request, current, title, issueBody(summary, next), status);
    return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY } = process.env;
    const notify = process.argv.includes('--notify');
    const file = process.env.COMMUNITY_CHECKPOINT;
    let checkpoint;
    if (file) {
        try {
            checkpoint = JSON.parse(await readFile(file, 'utf8'));
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('无法读取比较进度，沿用上次报告版本。');
        }
    }
    const result = await watch(notify && githubRequest(GITHUB_REPOSITORY, GITHUB_TOKEN),
        (url, recheck) => readJson(url, GITHUB_TOKEN, recheck), checkpoint);
    if (file) await writeFile(file, JSON.stringify(result.checkpoint));
    console.log(result.report);
    if (result.unavailable.length) process.exitCode = 1;
    if (GITHUB_STEP_SUMMARY) await appendFile(GITHUB_STEP_SUMMARY, result.report + '\n');
}
