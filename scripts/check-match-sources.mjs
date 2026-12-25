import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parse } from 'yaml';
import { fileURLToPath } from 'node:url';
import { MATCH_SOURCE_ORDERS, MATCH_SOURCE_UPSTREAM } from '../src/netease/match-sources.js';

export function auditMatchSources(files, orders = MATCH_SOURCE_ORDERS) {
    const available = new Set(files.filter(file => file?.type === 'file' && /^[a-z0-9_-]+\.js$/.test(file.name))
        .map(file => file.name.slice(0, -3)));
    const configured = new Set(Object.values(orders).flat().filter(Boolean));
    return {
        missing: [...configured].filter(name => !available.has(name)).sort(),
        unconfigured: [...available].filter(name => !configured.has(name)).sort(),
        available: [...available].sort()
    };
}

const targets = { primary: '自有目录', community: '社区目录', config: '社区 sources.yaml' };
const reasons = { TIMEOUT: '超时', NETWORK: '网络错误', INVALID: '数据格式异常或为空',
    RATE_LIMITED_403: '限流（HTTP 403）', RATE_LIMITED_429: '限流（HTTP 429）', OK: '恢复' };

// Only bounded codes from previous runs may enter the weekly report / PR.
export function directoryDiagnostics(raw) {
    const safe = {};
    for (const key of Object.keys(targets)) {
        const codes = raw?.[key];
        if (Array.isArray(codes) && codes.length >= 1 && codes.length <= 2
            && codes.every(code => typeof code === 'string' && (Object.hasOwn(reasons, code) || /^HTTP_[345]\d\d$/.test(code)))) {
            safe[key] = codes;
        }
    }
    return safe;
}

export function directoryStatus(directory) {
    if (!directory) return 'unknown';
    if (directory.fallback || directory.communityUnavailable) return 'degraded';
    return Object.keys(directory.diagnostics || {}).length ? 'recovered' : 'ok';
}

export function directorySummary(directory) {
    const labels = { ok: '目录正常', recovered: '目录重试恢复', degraded: '目录降级', unknown: '未取得目录结果' };
    const details = Object.entries(directory?.diagnostics || {}).map(([key, codes]) =>
        targets[key] + '：' + codes.map(code => reasons[code] || code.replace('_', ' ')).join(' → 重试后'));
    return [labels[directoryStatus(directory)], ...details].join('；');
}

async function parseModules(response) {
    const files = await response.json();
    if (!Array.isArray(files) || !files.some(file => file?.type === 'file' && /^[a-z0-9_-]+\.js$/.test(file.name))) {
        throw new SyntaxError('Invalid module directory');
    }
    return files;
}

function parseConfig(raw) {
    if (raw.length > 65536) throw new SyntaxError('Source config too large');
    const sources = parse(raw, { mapAsMap: true, maxAliasCount: 0 });
    if (!(sources instanceof Map) || !sources.size) throw new SyntaxError('Invalid source config');
    const files = [];
    for (const [name, entry] of sources) {
        const url = entry instanceof Map ? entry.get('url') : entry;
        if (typeof name !== 'string' || !/^[a-z0-9_-]+$/.test(name)
            || typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new SyntaxError('Invalid source entry');
        files.push({ type: 'file', name: `${name}.js` });
    }
    return files;
}

export async function checkMatchSources(fetchImpl = fetch, orders = MATCH_SOURCE_ORDERS, { token, wait = sleep } = {}) {
    const diagnostics = {};
    async function read(target, resource) {
        const config = target === 'config';
        const headers = { Accept: config ? 'application/vnd.github.raw+json' : 'application/vnd.github+json' };
        if (token) headers.Authorization = 'Bearer ' + token;
        const failures = [];
        for (;;) {
            const signal = AbortSignal.timeout(15000);
            let code;
            try {
                const response = await fetchImpl('https://api.github.com/repos/' + resource,
                    { headers, signal, redirect: 'manual', credentials: 'omit' });
                if (response.ok) {
                    const files = config ? parseConfig(await response.text()) : await parseModules(response);
                    if (failures.length) diagnostics[target] = [...failures, 'OK'];
                    return files;
                }
                const limited = response.status === 429 || (response.status === 403 &&
                    (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')));
                code = (limited ? 'RATE_LIMITED_' : 'HTTP_') + response.status;
                await response.body?.cancel();
            } catch (error) {
                if (signal.aborted || error.name === 'TimeoutError' || error.name === 'AbortError') code = 'TIMEOUT';
                else if (error instanceof SyntaxError || error.name === 'YAMLParseError') code = 'INVALID';
                else code = 'NETWORK';
            }
            failures.push(code);
            // Do not immediately retry a rate limit, permanent HTTP error or malformed catalog.
            if (failures.length > 1 || !/^(NETWORK|TIMEOUT|HTTP_408|HTTP_5\d\d)$/.test(code)) {
                diagnostics[target] = failures;
                throw new Error(code);
            }
            await wait(1000);
        }
    }

    async function readCommunity() {
        const base = 'MoeFurina/UnblockNeteaseMusic-utils/contents/';
        const modules = await read('community', base + 'modules');
        const config = await read('config', base + 'sources.yaml');
        return auditMatchSources([...modules, ...config]).available;
    }
    const [primary, community] = await Promise.allSettled([
        read('primary', MATCH_SOURCE_UPSTREAM + '/contents/vendor/unblockmusic-utils/modules'), readCommunity()
    ]);
    const fallback = primary.status === 'rejected';
    const files = fallback ? Object.values(orders).flat().filter(Boolean).map(name =>
        ({ type: 'file', name: name + '.js' })) : primary.value;
    const directory = auditMatchSources(files, orders);
    return { ...directory, diagnostics, fallback, communityUnavailable: community.status === 'rejected',
        communityOnly: (community.value || []).filter(name => !directory.available.includes(name)).slice(0, 24) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const result = await checkMatchSources(fetch, MATCH_SOURCE_ORDERS, { token: process.env.GITHUB_TOKEN });
        console.log(JSON.stringify({ upstream: MATCH_SOURCE_UPSTREAM, ...result }, null, 2));
        if (result.fallback || result.missing.length) process.exitCode = 1;
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
