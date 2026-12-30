import fs from 'node:fs/promises';
import path from 'node:path';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { checkMatchSources, directoryStatus, directorySummary } from './check-match-sources.mjs';
import { DEFAULT_CONFIG } from './config.mjs';
import { MATCH_SOURCE_ORDERS, MATCH_SOURCE_UPSTREAM } from '../src/netease/match-sources.js';
import { parseFlacStreamInfoFromBuffer } from '../src/audio/quality.js';
import { findSampleFrame, parseMp3StreamInfo, readMp3StreamInfo } from '../src/audio/mp3.js';

export const SOURCE_SAMPLES = [
    { id: 31967343, name: '恋は渾沌の隷也' },
    { id: 1901371647, name: '孤勇者' },
    { id: 1376075781, name: 'Stay The Night' },
    { id: 1974443814, name: '我记得' },
    { id: 2693371920, name: 'そんなもんね' },
    { id: 2114626833, name: 'Once Upon A Time (House Mix)' },
    { id: 1824045033, name: '再见莫妮卡' },
    { id: 530995169, name: 'SHINY DAYS' },
    { id: 1859245776, name: 'STAY' },
    { id: 1804320463, name: '踏山河' },
    { id: 2023989553, name: 'SACRA' },
    { id: 1406633327, name: 'Blinding Lights' }
];
export const SOURCE_AUDIT_VERSION = 1;
export function sourceDay(now = new Date()) {
    return new Date(new Date(now).getTime() + 8 * 3600000).toISOString().slice(0, 10);
}
export function selectDailySamples(now = new Date()) {
    const group = Math.floor(Date.parse(sourceDay(now)) / 86400000) % 3;
    return [...SOURCE_SAMPLES.slice(0, 3), ...SOURCE_SAMPLES.slice(3 + group * 3, 6 + group * 3)];
}
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PROFILES = ['balanced', 'lossless', 'hires'];
const MAX_SOURCES = 12;
const DEFAULT_ORIGIN = 'https://music.moerika.com';
const fail = code => Object.assign(new Error(code), { code });
const errorCode = error => error.name === 'TimeoutError' ? 'TIMEOUT'
    : typeof error.code === 'string' ? error.code
    : typeof error.cause?.code === 'string' ? error.cause.code : error.name;

function publicUrl(raw) {
    const url = new URL(raw);
    if (url.protocol === 'http:') url.protocol = 'https:';
    if (url.protocol !== 'https:' || url.username || url.password || isIP(url.hostname.replace(/^\[|\]$/g, ''))
        || !url.hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal)$/.test(url.hostname)) throw fail('UNSUPPORTED_URL');
    return url;
}

async function limitedBody(response, limit) {
    const reader = response.body?.getReader();
    if (!reader) throw fail('EMPTY_BODY');
    const bytes = new Uint8Array(limit);
    let length = 0;
    try {
        while (length < limit) {
            const part = await reader.read();
            if (part.done) break;
            if (part.value.length > limit - length) throw fail('BODY_LIMIT');
            bytes.set(part.value, length);
            length += part.value.length;
        }
        return bytes.slice(0, length);
    } finally { await reader.cancel().catch(() => {}); }
}

const matchReasons = new Map([
    ['no_match', 'NO_MATCH'], ['source_error', 'SOURCE_ERROR'], ['source_unavailable', 'SOURCE_UNAVAILABLE'],
    ['timeout', 'TIMEOUT'], ['unknown_source', 'UNKNOWN_SOURCE'], ['busy', 'BUSY'],
    ['circuit_open', 'CIRCUIT_OPEN'], ['cancelled', 'CANCELLED'], ['rate_limited', 'SOURCE_RATE_LIMITED'],
    ['internal_error', 'API_INTERNAL_ERROR'], ['unavailable', 'SOURCE_UNAVAILABLE']
]);
const unmeasured = new Set(['BUSY', 'CIRCUIT_OPEN', 'CANCELLED', 'SOURCE_RATE_LIMITED',
    'API_INTERNAL_ERROR', 'API_RATE_LIMITED', 'HTTP_502', 'HTTP_503', 'HTTP_504']);
export const isMeasured = row => row.ok || !unmeasured.has(row.reason);

async function apiJson(fetchImpl, base, endpoint, params) {
    const url = new URL(base.replace(/\/+$/, '') + endpoint);
    url.search = new URLSearchParams({ ...params, randomCNIP: 'true' });
    const response = await fetchImpl(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (response.status === 500 && endpoint === '/song/url/match') {
        // Older deployments send arbitrary HTML/JSON. Never record the body or message.
        let reason;
        try {
            const bytes = await limitedBody(response, 4096);
            reason = JSON.parse(new TextDecoder().decode(bytes))?.reason;
        } catch { /* Unclassified legacy 500. */ }
        throw fail(matchReasons.get(reason) || 'HTTP_500');
    }
    if (!response.ok) {
        await response.body?.cancel();
        throw fail(response.status === 429 ? 'API_RATE_LIMITED' : `HTTP_${response.status}`);
    }
    const bytes = await limitedBody(response, 128 * 1024);
    return JSON.parse(new TextDecoder().decode(bytes));
}

async function audioHeader(fetchImpl, raw, start, onSize, origin) {
    let url = publicUrl(raw);
    const signal = AbortSignal.timeout(3000);
    for (let redirects = 0; redirects <= 3; redirects++) {
        const response = await fetchImpl(url, { credentials: 'omit', redirect: 'manual', signal,
            headers: { Range: `bytes=${start}-${start + 4095}`, Origin: origin } });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            const next = response.headers.get('location');
            await response.body?.cancel();
            if (!next || redirects === 3) throw fail('AUDIO_REDIRECT');
            url = publicUrl(new URL(next, url));
            continue;
        }
        const range = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
        if (response.status !== 206 || !range || Number(range[1]) !== start
            || Number(range[2]) < start || Number(range[2]) >= start + 4096
            || Number(range[3]) <= Number(range[2]) || Number(response.headers.get('content-length')) > 4096) {
            await response.body?.cancel();
            throw fail('AUDIO_RANGE');
        }
        const allowedOrigin = response.headers.get('access-control-allow-origin');
        if (allowedOrigin !== '*' && allowedOrigin !== origin) {
            await response.body?.cancel();
            throw fail('AUDIO_CORS');
        }
        const exposed = response.headers.get('access-control-expose-headers') || '';
        onSize(Number(range[3]), exposed.split(',').some(h => ['*', 'content-range'].includes(h.trim().toLowerCase())),
            Number(range[2]) === start + 4095);
        return (await limitedBody(response, 4096)).buffer;
    }
}

export async function probeSource({ source, sample, apiBase, fetchImpl = fetch, origin = DEFAULT_ORIGIN }) {
    const started = performance.now();
    const result = { source, id: sample.id, ok: false };
    try {
        const json = await apiJson(fetchImpl, apiBase, '/song/url/match', { id: String(sample.id), source });
        if (json.code === 429) throw fail('API_RATE_LIMITED');
        if (json.code !== 200 || typeof json.data !== 'string' || !json.data) throw fail(matchReasons.get(json.reason) || 'NO_LINK');
        if (/\/(?:jd-)?musicrep-ts\//i.test(json.data)) throw fail('TRIAL_LINK');
        let size = 0, visible = true, exact = true;
        const read = start => audioHeader(fetchImpl, json.data, start, (value, exposed, fullRange) => {
            size = value;
            visible &&= exposed;
            exact &&= fullRange;
        }, origin);
        const header = await read(0);
        const flac = parseFlacStreamInfoFromBuffer(header);
        let duration = 0;
        if (flac) {
            duration = flac.duration || 0;
            Object.assign(result, { format: 'flac', sampleRate: flac.sampleRate, bits: flac.bitsPerSample });
        } else {
            // Retain the last header already fetched, including an optional jump over ID3.
            let frames = header, base = 0;
            const initialSize = size;
            const mp3 = await readMp3StreamInfo(async start => {
                base = start;
                frames = await read(start);
                return frames;
            }, { header, totalBytes: size });
            if (!mp3) throw fail('UNRECOGNIZED_AUDIO');
            duration = mp3.bitrateKbps ? size * 8 / mp3.bitrateKbps / 1000 : 0;
            Object.assign(result, { format: 'mp3', sampleRate: mp3.sampleRate, bitrateKbps: mp3.bitrateKbps, mode: mp3.mode });
            if (mp3.mode === 'CBR') {
                const timing = {};
                parseMp3StreamInfo(frames, timing);
                result.timingOk = timing.shift > 0 && initialSize === size && Number.isSafeInteger(size)
                    && header.byteLength === 4096 && frames.byteLength === 4096 && exact;
                if (result.timingOk) {
                    result.frameSeconds = mp3.duration;
                    result.payloadSeconds = (size - base - timing.offset) / (mp3.bitrateKbps * 125);
                }
            }
        }
        result.size = size;
        result.durationSeconds = flac ? duration : Math.round(duration * 100) / 100;
        if (!duration || Math.abs(duration - sample.durationMs / 1000) > Math.max(3, sample.durationMs / 1000 * 0.03)) {
            throw fail('DURATION_MISMATCH');
        }
        result.ok = true;
        // The optional second CDN read must not affect playback latency or availability.
        result.elapsedMs = Math.round(performance.now() - started);
        if (result.mode === 'CBR' && result.bitrateKbps <= 320) {
            result.rangeOk = false;
            if (visible && size >= 8192) {
                const at = Math.floor(size / 2), checkStart = performance.now();
                try {
                    const bytes = await read(at);
                    result.rangeOk = visible && size === result.size && bytes.byteLength === 4096
                        && findSampleFrame(bytes, result) >= 0;
                    if (!exact) result.timingOk = false;
                } catch (error) { result.rangeError = errorCode(error); }
                result.rangeMs = Math.round(performance.now() - checkStart);
            }
        }
    } catch (error) {
        result.reason = errorCode(error);
    }
    result.elapsedMs ??= Math.round(performance.now() - started);
    return result;
}

export const highPrecision = row => row.format === 'flac' && (row.bits > 16 || row.sampleRate > 48000);

export const canSample = row => row.ok && row.format === 'mp3' && row.mode === 'CBR'
    && row.rangeOk === true && row.bitrateKbps > 0 && row.bitrateKbps <= 320;

export function formatSampleMetrics(metrics) {
    const lines = ['', '| 来源 | MP3 kbps / 模式、FLAC Hz / bit | 格式及分段通过 / 检测 | 成功探测 P95 (ms) | 分段 P95 (ms) |',
        '| --- | --- | ---: | ---: | ---: |'];
    for (const item of metrics) {
        const formats = Object.entries(item.formats).map(([name, n]) => name + ' × ' + n).join('，');
        lines.push(`| ${item.source} | ${formats || '-'} | ${item.sampleable}/${item.attempts} | ${item.p95Ms ?? '-'} | ${item.rangeP95Ms ?? '-'} |`);
    }
    return lines;
}

export function failureReason(reason) {
    if (reason === 'TimeoutError' || reason === 'ETIMEDOUT' || /^UND_ERR_\w+_TIMEOUT$/.test(reason)) return 'TIMEOUT';
    return typeof reason === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(reason) ? reason : 'PROBE_FAILED';
}

export function formatFailures(metrics) {
    const failed = metrics.filter(item => item.failures);
    const skipped = metrics.filter(item => item.skipped);
    const lines = [];
    if (skipped.length) {
        lines.push('', '### 未完成探测（不计入命中率和失败日）', '');
        for (const item of skipped) lines.push(`- ${item.source}：` + Object.entries(item.skippedReasons)
            .map(([reason, n]) => `${reason} × ${n}`).join('，'));
    }
    if (!failed.length) return lines;
    lines.push('', '### 失败成本', '', 'NO_MATCH 表示单曲无结果；SOURCE_ERROR、SOURCE_UNAVAILABLE 和 TIMEOUT 表示请求故障；HTTP_500 为未分类错误。', '',
        '| 来源 | 失败/检测 | 超时/检测 | 失败均值 | 失败 P95 | 原因（次数） |',
        '| --- | ---: | ---: | ---: | ---: | --- |');
    for (const item of failed) {
        const reasons = Object.entries(item.failureReasons).map(([reason, count]) => `${reason} × ${count}`).join('，');
        lines.push(`| ${item.source} | ${item.failures}/${item.attempts} | ${item.timeouts}/${item.attempts} (${(100 * item.timeouts / item.attempts).toFixed(1)}%) | ${item.failureMeanMs} ms | ${item.failureP95Ms} ms | ${reasons} |`);
    }
    return lines;
}

export function summarizeSources(available, rows) {
    return available.map(source => {
        const probes = rows.filter(row => row.source === source);
        const attempts = probes.filter(isMeasured);
        const skippedReasons = Object.create(null);
        for (const row of probes) {
            if (!isMeasured(row)) skippedReasons[row.reason] = (skippedReasons[row.reason] || 0) + 1;
        }
        const successes = attempts.filter(row => row.ok);
        const failures = attempts.filter(row => !row.ok);
        const failureReasons = Object.create(null);
        for (const row of failures) {
            const reason = failureReason(row.reason);
            failureReasons[reason] = (failureReasons[reason] || 0) + 1;
        }
        const failedTimes = failures.map(row => row.elapsedMs);
        const times = successes.map(row => row.elapsedMs).sort((a, b) => a - b);
        const middle = Math.floor(times.length / 2);
        const medianMs = !times.length ? null : times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2;
        const p95 = values => values.sort((a,b) => a-b)[Math.ceil(values.length * .95) - 1] ?? null;
        const formats = {};
        for (const row of successes) {
            const label = row.format === 'mp3' ? `MP3 ${row.bitrateKbps ?? '?'} ${row.mode || '?'}`
                : `FLAC ${row.sampleRate}/${row.bits}`;
            formats[label] = (formats[label] || 0) + 1;
        }
        return { source, formats, p95Ms: p95(times), sampleable: successes.filter(canSample).length,
            rangeP95Ms: p95(successes.filter(canSample).map(row => row.rangeMs).filter(Number.isFinite)),
            attempts: attempts.length, successes: successes.length,
            skipped: probes.length - attempts.length, skippedReasons,
            failures: failures.length, failureReasons, timeouts: failureReasons.TIMEOUT || 0,
            failureMeanMs: failures.length ? Math.round(failedTimes.reduce((a, b) => a + b, 0) / failures.length) : null,
            failureP95Ms: p95(failedTimes),
            mp3: successes.filter(row => row.format === 'mp3').length,
            flac: successes.filter(row => row.format === 'flac').length,
            hires: successes.filter(highPrecision).length,
            medianMs, slow: successes.length >= 2 && medianMs >= 5000 };
    });
}

export function planSourceUpdate(available, rows, orders = MATCH_SOURCE_ORDERS) {
    // A single audit has no historical evidence to retire an existing provider.
    available = [...new Set([...available, ...Object.values(orders).flat().filter(Boolean)])];
    const metrics = summarizeSources(available, rows);
    if (!metrics.some(item => item.successes >= 2)) return { status: 'inconclusive', changed: false, orders, metrics };
    const configured = new Set(Object.values(orders).flat().filter(Boolean));
    const accepted = metrics.filter(item => configured.has(item.source) || item.successes >= 2);
    if (accepted.filter(item => item.successes > 0).length < 2) {
        return { status: 'inconclusive', reason: 'INSUFFICIENT_SOURCES', changed: false, orders, metrics };
    }
    const next = {};
    for (const profile of PROFILES) {
        const previous = orders[profile].filter(Boolean);
        const stable = [...previous, ...available.filter(source => !previous.includes(source)).sort()];
        const score = item => profile === 'hires' ? [item.hires, item.flac, item.successes, -Number(item.slow)]
            : profile === 'lossless' ? [item.flac, item.successes, -Number(item.slow)]
            : [item.successes, item.mp3, -Number(item.slow)];
        next[profile] = [...accepted].sort((a, b) => {
            const x = score(a), y = score(b);
            for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] - x[i];
            return stable.indexOf(a.source) - stable.indexOf(b.source);
        }).map(item => item.source).concat(null);
    }
    if (orders.alignment) next.alignment = orders.alignment;
    return { status: 'ready', changed: JSON.stringify(next) !== JSON.stringify(orders), orders: next, metrics };
}

export function renderSourceCatalog(orders) {
    const lines = (orders.alignment ? [...PROFILES, 'alignment'] : PROFILES).map(profile => {
        const names = orders[profile];
        if (!Array.isArray(names) || names.at(-1) !== null || names.length < (profile === 'alignment' ? 1 : 2)
            || names.slice(0, -1).some(name => typeof name !== 'string' || !/^[a-z0-9_-]+$/.test(name))
            || new Set(names).size !== names.length) throw fail('INVALID_SOURCE_ORDER');
        return `    ${profile}: [${names.map(name => name === null ? 'null' : `'${name}'`).join(', ')}]`;
    });
    return `export const MATCH_SOURCE_UPSTREAM = '${MATCH_SOURCE_UPSTREAM}';\n\nexport const MATCH_SOURCE_ORDERS = {\n${lines.join(',\n')}\n};\n`;
}

export async function runSourceAudit({ apiBase = DEFAULT_CONFIG.API_BASE_URL, fetchImpl = fetch,
    delayMs = 700, samples = selectDailySamples(), orders = MATCH_SOURCE_ORDERS, origin = DEFAULT_ORIGIN,
    concurrency = 1, deadlineMs = 12 * 60000, onProgress, githubToken, onDirectory } = {}) {
    if (![1, 2].includes(concurrency)) throw fail('INVALID_CONCURRENCY');
    const started = performance.now();
    const base = publicUrl(apiBase);
    origin = publicUrl(origin).origin;
    if (base.search || base.hash) throw fail('INVALID_API_BASE');
    const upstream = await checkMatchSources(fetchImpl, orders, { token: githubToken });
    const directory = { ...upstream, tested: [...new Set([...upstream.available, ...upstream.missing])] };
    onDirectory?.(directory);
    if (!directory.tested.length || directory.tested.length > MAX_SOURCES) throw fail('SOURCE_COUNT_LIMIT');
    const detail = await apiJson(fetchImpl, base.href, '/song/detail', { ids: samples.map(sample => sample.id).join(',') });
    const verified = samples.flatMap(sample => {
        const song = detail.songs?.find(song => song.id === sample.id);
        return song?.fee === 1 && Number.isFinite(song.dt) && song.dt > 35000 ? [{ ...sample, durationMs: song.dt }] : [];
    });
    if (verified.length < 2) throw fail('INSUFFICIENT_VIP_SAMPLES');
    const rows = [];
    const tasks = verified.flatMap(sample => directory.tested.map(source => ({ source, sample })));
    let cursor = 0, stopped = null;
    await Promise.all(Array.from({ length: concurrency }, async () => {
        while (!stopped && cursor < tasks.length) {
            if (performance.now() - started >= deadlineMs) { stopped = 'AUDIT_DEADLINE'; break; }
            const { source, sample } = tasks[cursor++];
            if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
            if (stopped) break;
            const row = await probeSource({ source, sample, apiBase: base.href, fetchImpl, origin });
            rows.push(row);
            onProgress?.(row);
            if (row.reason === 'API_RATE_LIMITED') stopped = 'API_RATE_LIMITED';
        }
    }));
    if (stopped) return { status: 'inconclusive', reason: stopped,
        changed: false, orders, rows, metrics: summarizeSources(directory.tested, rows), directory,
        samples: verified.map(({ id, name }) => ({ id, name })), apiHost: base.hostname, origin };
    return { ...planSourceUpdate(directory.tested, rows, orders), directory, rows,
        samples: verified.map(({ id, name }) => ({ id, name })), apiHost: base.hostname, origin };
}

export function formatSourceReport(result, { daily = false } = {}) {
    const lines = ['## 音源目录与优先级检查', '', `状态：${result.status}${result.reason ? `（${result.reason}）` : ''}`, ''];
    lines.push('**' + directorySummary(result.directory) + '**', '');
    if (result.directory?.fallback) lines.push('自有目录不可用，按已配置名单检测，暂停增删。', '');
    if (result.directory?.communityUnavailable) lines.push('社区目录不可用，跳过社区对比。', '');
    if (result.apiHost) lines.push(`测试 API：${result.apiHost}`, '');
    if (result.origin) lines.push(`跨域来源：${result.origin}`, '');
    lines.push('| 来源 | 可读且长度匹配 | MP3 | FLAC | 高精度 FLAC | 耗时中位数 |', '| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const item of result.metrics || []) lines.push(`| ${item.source} | ${item.successes}/${item.attempts} | ${item.mp3} | ${item.flac} | ${item.hires} | ${item.medianMs === null ? '-' : `${item.medianMs}ms`} |`);
    lines.push(...formatFailures(result.metrics || []), ...formatSampleMetrics(result.metrics || []));
    if (result.directory?.missing?.length) lines.push('', `自有目录缺少，继续检测：${result.directory.missing.join('、')}`);
    if (result.directory?.communityOnly?.length) lines.push('', '社区候选（仅供参考）：' + result.directory.communityOnly.join('、'));
    if (result.samples) lines.push('', `样本：${result.samples.map(sample => `${sample.name}（${sample.id}）`).join('、')}`);
    if (!daily && result.status === 'ready') {
        lines.push('', '### 建议顺序', '');
        for (const profile of PROFILES) lines.push(`- ${profile}: ${result.orders[profile].map(name => name || 'auto').join(' → ')}`);
    }
    lines.push('', '检测项目：匿名跨域链接、受限文件头、音频长度。');
    if (daily) lines.push('本次保存每日检测记录，周一汇总最近七天后生成排序建议。', '');
    else lines.push(
        '检查优先考虑音质和成功样本数；同等结果保留原顺序，耗时中位数达到 5 秒的来源排在同等结果的其他来源之后。',
        '合并本 PR 后，名单随单文件重新构建；本工作流不自动合并或发布。', '');
    return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const now = new Date();
    const daily = process.argv.includes('--daily');
    if (daily && process.argv.includes('--write')) throw fail('DAILY_WRITE_NOT_ALLOWED');
    const apiBase = process.env.SOURCE_CHECK_API_URL || process.env.API_BASE_URL || DEFAULT_CONFIG.API_BASE_URL;
    const origin = process.env.SOURCE_CHECK_ORIGIN || DEFAULT_ORIGIN;
    let result, observedDirectory;
    try {
        result = await runSourceAudit({ apiBase, origin, concurrency: daily ? 2 : 1, samples: selectDailySamples(now),
            githubToken: process.env.GITHUB_TOKEN,
            onDirectory(value) { observedDirectory = value; },
            onProgress(row) { console.log(`${row.source} / ${row.id}: ${row.ok ? '通过' : row.reason}`); } });
    } catch (error) {
        result = { status: 'inconclusive', reason: errorCode(error), changed: false, directory: observedDirectory };
    }
    result.directoryStatus = directoryStatus(result.directory);
    if (process.env.GITHUB_ACTIONS && result.directoryStatus === 'degraded') {
        console.warn('::warning title=音源目录读取降级::' + directorySummary(result.directory));
    }
    if (daily) {
        result = { ...result, schemaVersion: SOURCE_AUDIT_VERSION, recordedAt: now.toISOString(), day: sourceDay(now),
            upstream: MATCH_SOURCE_UPSTREAM, apiHost: new URL(apiBase).hostname, origin: new URL(origin).origin };
        delete result.orders;
        delete result.changed;
    }
    const directory = path.join(ROOT, 'work/match-sources-audit');
    await fs.mkdir(directory, { recursive: true });
    const report = formatSourceReport(result, { daily });
    await fs.writeFile(path.join(directory, 'report.md'), report);
    await fs.writeFile(path.join(directory, daily ? 'daily.json' : 'report.json'), JSON.stringify(result, null, 2) + '\n');
    if (!daily && result.status === 'ready') {
        const candidate = renderSourceCatalog(result.orders);
        await fs.writeFile(path.join(directory, 'match-sources.js'), candidate);
        if (process.argv.includes('--write')) await fs.writeFile(path.join(ROOT, 'src/netease/match-sources.js'), candidate);
    } else await fs.rm(path.join(directory, 'match-sources.js'), { force: true });
    if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT,
        `status=${result.status}\ndirectory=${result.directoryStatus}\nchanged=${!!result.changed}\nweekly=${new Date(sourceDay(now)).getUTCDay() === 1}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, report);
    console.log(report);
    if (result.status !== 'ready') process.exitCode = 2;
}
