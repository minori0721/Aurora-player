import path from 'node:path';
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

async function readModules(fetchImpl, base, folder) {
    const signal = AbortSignal.timeout(15000);
    const response = await fetchImpl(`${base}/${folder}`, {
        headers: { Accept: 'application/vnd.github+json' }, signal
    });
    if (!response.ok) throw new Error(`Upstream source directory: HTTP ${response.status}`);
    const files = await response.json();
    if (!Array.isArray(files) || !files.some(file => file?.type === 'file' && /^[a-z0-9_-]+\.js$/.test(file.name))) {
        throw new Error('Upstream source directory is empty or invalid');
    }
    return files;
}

async function readCommunity(fetchImpl) {
    const base = 'https://api.github.com/repos/MoeFurina/UnblockNeteaseMusic-utils/contents';
    const files = await readModules(fetchImpl, base, 'modules');
    const signal = AbortSignal.timeout(15000);
    const config = await fetchImpl(`${base}/sources.yaml`, {
        headers: { Accept: 'application/vnd.github.raw+json' }, signal
    });
    if (!config.ok) throw new Error(`Upstream source config: HTTP ${config.status}`);
    const raw = await config.text();
    if (raw.length > 65536) throw new Error('Source config too large');
    const sources = parse(raw, { mapAsMap: true, maxAliasCount: 0 });
    if (!(sources instanceof Map) || !sources.size) throw new Error('Invalid source config');
    for (const [name, entry] of sources) {
        const url = entry instanceof Map ? entry.get('url') : entry;
        if (typeof name !== 'string' || !/^[a-z0-9_-]+$/.test(name)
            || typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('Invalid source entry');
        files.push({ type: 'file', name: `${name}.js` });
    }
    return auditMatchSources(files).available;
}

export async function checkMatchSources(fetchImpl = fetch, orders = MATCH_SOURCE_ORDERS) {
    const base = `https://api.github.com/repos/${MATCH_SOURCE_UPSTREAM}/contents`;
    const [primary, community] = await Promise.allSettled([
        readModules(fetchImpl, base, 'vendor/unblockmusic-utils/modules'), readCommunity(fetchImpl)
    ]);
    const fallback = primary.status === 'rejected';
    const files = fallback ? Object.values(orders).flat().filter(Boolean).map(name =>
        ({ type: 'file', name: name + '.js' })) : primary.value;
    const directory = auditMatchSources(files, orders);
    return { ...directory, fallback, communityUnavailable: community.status === 'rejected',
        communityOnly: (community.value || []).filter(name => !directory.available.includes(name)).slice(0, 24) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const result = await checkMatchSources();
        console.log(JSON.stringify({ upstream: MATCH_SOURCE_UPSTREAM, ...result }, null, 2));
        if (result.fallback || result.missing.length) process.exitCode = 1;
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
