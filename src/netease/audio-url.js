import { cleanCookie, hashCacheScope, toHttps } from '../shared/text.js';
import { inferAudioTypeFromUrl } from '../audio/quality.js';
import { MATCH_SOURCE_ORDERS } from './match-sources.js';
import { actualLevel, audioDigest, cloudChoiceScore, cloudEvidence, createResourceHistory, isCloudAudio, sameAudio } from '../audio/resource.js';

const MATCH_REASONS = new Map([
    ['no_match', 'empty'], ['timeout', 'source-timeout'], ['rate_limited', 'source-limit'],
    ['busy', 'busy'], ['circuit_open', 'cooldown'], ['cancelled', 'cancelled'],
    ['source_error', 'provider'], ['source_unavailable', 'provider'], ['unavailable', 'provider'],
    ['internal_error', 'api'], ['unknown_source', 'provider']
]);
const RECOVERY_BUDGET_MS = 16_000;
const RECOVERY_ORDERED_LIMIT = 2;

export function createResolver({
    api: apiService,
    auth: authService,
    cache: cacheService,
    transfer: transferService
} = {}) {
    function getAudioUrlCandidates(...sources) {
        const urls = [];
        const addUrl = (url) => {
            if (!url) return;
            const normalized = toHttps(String(url));
            if (normalized && !urls.includes(normalized)) urls.push(normalized);
        };
        sources.forEach(source => {
            if (!source) return;
            if (typeof source === 'string') {
                addUrl(source);
            } else {
                addUrl(source.url);
                addUrl(source.proxyUrl);
                addUrl(source.data);
            }
        });
        return urls;
    }

    function isNeteaseTrialOnly(info) {
        if (!info) return false;
        if (isLikelyTrialAudioUrl(info.url)) return true;
        const trialInfo = info.freeTrialInfo;
        if (trialInfo != null && trialInfo !== '' && trialInfo !== 'null') return true;
        if (info.freeTrialPrivilege?.resConsumable === true) return true;
        const durationMs = Number(info.time || 0);
        return Number(info.fee) === 1 && Number(info.payed || 0) === 0 && durationMs > 0 && durationMs <= 35_000 && info.urlSource === 0;
    }

    const NETEASE_RESOLVED_AUDIO_CACHE_TTL = 10 * 60_000;

    const NETEASE_RESOLVED_AUDIO_CACHE_MAX_ENTRIES = 200;

    const neteaseResolvedAudioCache = new Map();
    const history = createResourceHistory();
    const observations = (songId, create) => history.get(getNeteaseResolvedAudioCacheKey(songId, 'standard'), create);

    function rememberCloudFile(songId, info) {
        const digest = audioDigest(info);
        if (digest) observations(songId, true).cloudDigest = digest;
    }

    function origin(songId, info, song, duplicate) {
        const known = info?.md5 && observations(songId)?.cloudDigest;
        const result = cloudEvidence(info, song, known, duplicate);
        if (result === 'confirmed' && !known) rememberCloudFile(songId, info);
        return result;
    }

    // Keep the preferred URL cache independent of playback failures. A replacement
    // is eligible for replay only after progress, never just loadedmetadata.
    function playbackHistory(songId, level, streaming) {
        const scope = getNeteaseResolvedAudioCacheKey(songId, 'standard');
        const generation = cacheGeneration;
        const mode = streaming ? 'stream:' : 'complete:';
        const key = mode + level;
        const current = () => generation === cacheGeneration && scope === getNeteaseResolvedAudioCacheKey(songId, 'standard');
        let failure;
        return {
            replay(original) {
                const prior = history.get(scope)?.[key];
                if (!prior || !current() || Date.now() - prior.at >= 30000
                    || !sameAudio(prior.original, original.audioInfo)) return null;
                return prior.working;
            },
            failed(original) {
                if (!current()) return;
                const verified = history.get(scope)?.[mode];
                verified?.forEach((entry, quality) => {
                    if (sameAudio(entry.audioInfo, original.audioInfo)) verified.delete(quality);
                });
                failure = { at: Date.now(), original: failure?.original || original.audioInfo };
                history.get(scope, true)[key] = failure;
            },
            confirmed(replacement, duration, measured) {
                if (!current()) return;
                const { audioInfo, candidates, usedMatch, matchSource, guest, versionLevel, verifiedUntil } = replacement;
                const version = { audioInfo, candidates, usedMatch, matchSource, guest, versionLevel, verifiedUntil };
                if (failure && history.get(scope)?.[key] === failure && !sameAudio(failure.original, audioInfo)) {
                    failure.working = version;
                }
                if (!authService.neteaseCookie || !audioInfo?.url || Number(audioInfo.id) !== Number(songId)
                    || !candidates?.length || isNeteaseTrialOnly(audioInfo) || audioInfo.code != null && Number(audioInfo.code) !== 200
                    || origin(songId, audioInfo) === 'confirmed' || !(duration > 35 && Number.isFinite(duration))
                    || audioInfo.time && !(Math.abs(duration * 1000 - audioInfo.time) <= 2000)) return;
                // Match responses alone carry no trustworthy bitrate or recording length.
                if (usedMatch && !(measured?.mode === 'CBR' && measured.bitrateKbps
                    || measured?.bitsPerSample && measured.sampleRate)) return;
                const info = { ...audioInfo, time: Math.round(duration * 1000) };
                if (measured?.bitrateKbps) info.br = measured.bitrateKbps * 1000;
                if (measured?.mode) info.mode = measured.mode;
                if (measured?.sampleRate) info.sr = measured.sampleRate;
                if (measured?.bitsPerSample) info.bitsPerSample = measured.bitsPerSample;
                if (measured?.size) info.size = measured.size;
                const quality = actualLevel(info);
                if (!quality) return;
                const verified = history.get(scope, true)[mode] ??= new Map();
                verified.set(quality, { ...version, audioInfo: info, candidates: [...candidates],
                    verifiedUntil: verifiedUntil ?? Date.now() + 30000 });
            }
        };
    }
    const matchFailures = new Map();
    let matchThrottle = null;
    let gatewayCooldown = null;
    const MATCH_FAILURE_COOLDOWN_MS = 30_000;
    let cacheGeneration = 0;
    let entitlementRevision = 0;

    function getNeteaseMatchStrategy(level = authService.neteaseQuality) {
        return level === 'hires' ? 'hires' : level === 'lossless' ? 'lossless' : 'balanced';
    }

    function getNeteaseMatchSources(strategy = 'balanced') {
        if (Array.isArray(strategy)) return strategy;
        return MATCH_SOURCE_ORDERS[strategy] || MATCH_SOURCE_ORDERS.balanced;
    }

    function clearNeteaseResolvedAudioCache({ entitlementsChanged = false } = {}) {
        cacheGeneration++;
        history.clear();
        if (entitlementsChanged) entitlementRevision = Math.max(Date.now(), entitlementRevision + 1);
        neteaseResolvedAudioCache.clear();
        matchFailures.clear();
        matchThrottle = null;
        gatewayCooldown = null;
    }

    function getOfficialAudioApiUrl(songId, level) {
        // Rights changes get a fresh key in both the client JSON and API caches.
        const revision = entitlementRevision ? `&entitlementRevision=${entitlementRevision}` : '';
        return apiService.buildApiUrl(`/song/url/v1?id=${songId}&level=${level}&os=pc${revision}`);
    }

    function pruneNeteaseResolvedAudioCache(now = Date.now()) {
        for (const [key, entry] of neteaseResolvedAudioCache) {
            if (now - entry.ts >= NETEASE_RESOLVED_AUDIO_CACHE_TTL) neteaseResolvedAudioCache.delete(key);
        }
        while (neteaseResolvedAudioCache.size > NETEASE_RESOLVED_AUDIO_CACHE_MAX_ENTRIES) {
            neteaseResolvedAudioCache.delete(neteaseResolvedAudioCache.keys().next().value);
        }
    }

    function matchUrl(songId, source, sources, batch) {
        let params = source ? `&source=${encodeURIComponent(source)}` : '';
        if (batch && source === sources[0] && source) {
            params += `&cascade=${encodeURIComponent(sources.slice(1).filter(Boolean).join(','))}`;
        } else if (!source && batch) {
            params += `&skip=${encodeURIComponent(sources.filter(Boolean).join(','))}`;
        }
        return apiService.buildApiUrl(`/song/url/match?id=${songId}${params}`);
    }

    async function invalidateNeteaseResolvedAudioCache(songId, level = authService.neteaseQuality, cookie = authService.neteaseCookie) {
        delete history.get(getNeteaseResolvedAudioCacheKey(songId, 'standard', cookie))?.standard;
        neteaseResolvedAudioCache.delete(getNeteaseResolvedAudioCacheKey(songId, level, cookie));
        const urls = [getOfficialAudioApiUrl(songId, level)];
        const sources = getNeteaseMatchSources(getNeteaseMatchStrategy(level));
        for (const source of sources) urls.push(matchUrl(songId, source, sources, true));
        urls.push(matchUrl(songId, sources[0], sources, false));
        await Promise.all(urls.map((url, index) => cacheService.invalidateJsonCache(url, 'auto', index ? '' : cleanCookie(cookie))));
    }

    function getNeteaseResolvedAudioCacheKey(songId, level = authService.neteaseQuality, cookie = authService.neteaseCookie) {
        const authScope = cookie ? hashCacheScope(cleanCookie(cookie)) : 'anon';
        return `${songId}|${level}|${authService.authGeneration || 0}|${authScope}`;
    }

    function isLikelyTrialAudioUrl(url) {
        if (!url) return false;
        const raw = String(url).toLowerCase();
        let decoded = raw;
        try { decoded = decodeURIComponent(raw); } catch (_) {}
        return raw.includes('/jd-musicrep-ts/') ||
               raw.includes('/musicrep-ts/') ||
               decoded.includes('/jd-musicrep-ts/') ||
               decoded.includes('/musicrep-ts/');
    }

    function describeMatchFailure(source, error, reason) {
        const status = Number(error?.status) || 0;
        const apiCode = Number(error?.apiCode) || 0;
        const fallback = error?.timeout || error?.name === 'TimeoutError' ? 'timeout'
            : status ? 'http' : apiCode ? 'api' : error?.name === 'SyntaxError' ? 'response' : 'network';
        const kind = status === 429 || apiCode === 429 ? 'rate-limit' : MATCH_REASONS.get(reason) || fallback;
        return { source: source || 'auto', kind, status, apiCode, reason: MATCH_REASONS.has(reason) ? reason : undefined };
    }

    function matchError(failures, skippedTrial) {
        const descriptions = failures.map(failure => {
            const detail = failure.coolingDown ? `${failure.status ? `HTTP ${failure.status}，` : ''}${Math.ceil(failure.retryAfterMs / 1000)}秒后可重试`
                : failure.status ? `HTTP ${failure.status}` : failure.apiCode ? `接口错误 ${failure.apiCode}`
                : ({ timeout: '请求超时', network: '网络错误', response: '响应格式异常', empty: '没有完整链接', trial: '仅试听' }[failure.kind] || '暂不可用');
            const elapsed = failure.elapsedMs == null ? '' : ` · ${failure.elapsedMs}ms`;
            return `${failure.source}: ${detail}${failure.reason ? ' · ' + failure.reason : ''}${elapsed}`;
        });
        const unavailable = failures.some(failure => !['empty', 'trial'].includes(failure.kind));
        const last = failures.at(-1);
        const userMessage = last?.kind === 'rate-limit' || last?.kind === 'source-limit' ? '请求过于频繁，请稍后重试'
            : last?.kind === 'network' ? '网络连接异常'
            : last?.kind === 'timeout' || last?.kind === 'source-timeout' ? '音源请求超时，请稍后重试'
            : unavailable ? '音源服务暂时不可用' : '暂未找到可播放的音源';
        const message = skippedTrial && !unavailable ? '仅获取到试听片段，没有完整音频' : userMessage;
        return Object.assign(new Error(`${message}${descriptions.length ? `（${descriptions.join('；')}）` : ''}`), {
            code: 'AUDIO_URL_UNAVAILABLE', failures, userMessage
        });
    }

    async function fetchNeteaseMatchAudio(songId, options = {}, ttl = 30_000, strategy = getNeteaseMatchStrategy(), level = authService.neteaseQuality, onFallback) {
        let skippedTrial = false;
        let fallback = null;
        const preferLossless = strategy === 'lossless' || strategy === 'hires';
        const sources = getNeteaseMatchSources(strategy);
        const preferredSources = new Set(preferLossless ? sources.slice(0, 2) : []);
        const batch = !Array.isArray(strategy) && sources.at(-1) === null && strategy !== 'alignment';
        const attempted = new Set();
        let recovery = null;
        const endpoint = apiService.buildApiUrl('/song/url/match');
        const failures = [];
        const generation = cacheGeneration;
        const accountKey = getNeteaseResolvedAudioCacheKey(songId, level);
        const canCommit = () => generation === cacheGeneration && accountKey === getNeteaseResolvedAudioCacheKey(songId, level);
        const assertActive = () => {
            if (options.signal?.aborted) throw options.signal.reason || new DOMException('Cancelled', 'AbortError');
        };
        for (const [key, entry] of matchFailures) if (entry.until <= Date.now()) matchFailures.delete(key);

        for (const source of sources) {
            assertActive();
            if (attempted.has(source) || (source && recovery?.lookups >= RECOVERY_ORDERED_LIMIT)) continue;
            if (matchThrottle?.endpoint === endpoint && matchThrottle.until > Date.now()) {
                failures.push({ source: 'match', kind: 'rate-limit', status: 429, coolingDown: true, retryAfterMs: matchThrottle.until - Date.now() });
                break;
            }
            const idle = (options.requestPriority?.value ?? options.priority) === 'idle';
            if (idle && gatewayCooldown?.endpoint === endpoint && gatewayCooldown.until > Date.now()) {
                failures.push({ ...gatewayCooldown.failure, coolingDown: true, retryAfterMs: gatewayCooldown.until - Date.now() });
                break;
            }
            if (fallback && !preferredSources.has(source)) return { ...fallback, skippedTrial };
            const failureKey = `${endpoint}|${accountKey}|${source || 'auto'}`;
            let previous = matchFailures.get(failureKey);
            if (previous?.until <= Date.now()) { matchFailures.delete(failureKey); previous = null; }
            if (previous && (idle || previous.failure.kind === 'rate-limit')) {
                failures.push({ ...previous.failure, coolingDown: true, retryAfterMs: Math.max(0, previous.until - Date.now()) });
                if (batch && previous.complete) break;
                continue;
            }
            let complete = false, grouped = false, reason;
            const start = Date.now();
            try {
                // Older APIs ignore cascade and return just the requested first source.
                const remaining = recovery ? recovery.until - start : 0;
                if (recovery && remaining <= 0) break;
                const autoRecovery = recovery && !source;
                const url = matchUrl(songId, source, autoRecovery ? [...attempted] : sources, batch);
                if (recovery && source) {
                    attempted.add(source);
                    recovery.lookups++;
                }
                const requestOptions = autoRecovery ? { ...options, cacheScope: 'none' } : options;
                const matchJson = fallback || recovery
                    ? await transferService.withRequestTimeout(options.signal, recovery ? remaining : 5000,
                        recovery ? '音源补救超时' : '等待更高音质超时', signal =>
                            cacheService.cachedFetchJson(url, { ...requestOptions, signal }, ttl))
                    : await cacheService.cachedFetchJson(url, options, ttl);
                assertActive();
                grouped = batch && source === sources[0] && Array.isArray(matchJson?.attempted);
                if (grouped) {
                    for (const name of matchJson.attempted.slice(0, 12)) {
                        if (typeof name === 'string' && /^[a-z0-9_-]{1,16}$/.test(name)) attempted.add(name);
                    }
                    complete = matchJson.complete === true;
                }
                reason = matchJson?.reason;
                if (Number(matchJson?.code) && canCommit() && gatewayCooldown?.endpoint === endpoint) gatewayCooldown = null;
                const resolvedSource = grouped && attempted.has(matchJson.source) ? matchJson.source : source;
                if (Number(matchJson?.code) !== 200) {
                    if (grouped && matchJson.complete === false && reason === 'timeout' && attempted.has(source)) {
                        // Preserve the next two choices before the server's differently ordered auto pass.
                        // The caller's original deadline and cancellation signal still take precedence.
                        recovery = { until: Date.now() + RECOVERY_BUDGET_MS, lookups: 0 };
                    }
                    const apiCode = Number(matchJson?.code);
                    throw Object.assign(new Error('匹配接口响应异常'), { apiCode: Number.isSafeInteger(apiCode) ? apiCode : 0, name: apiCode ? 'Error' : 'SyntaxError' });
                }
                const dataUrl = typeof matchJson.data === 'string' ? toHttps(matchJson.data) : '';
                const proxyUrl = typeof matchJson.proxyUrl === 'string' ? toHttps(matchJson.proxyUrl) : '';
                const dataIsTrial = isLikelyTrialAudioUrl(dataUrl);
                const proxyIsTrial = isLikelyTrialAudioUrl(proxyUrl);
                if (dataIsTrial || proxyIsTrial) skippedTrial = true;
                if (canCommit()) matchFailures.delete(failureKey);

                const audioUrl = dataUrl && !dataIsTrial ? dataUrl : proxyUrl && !proxyIsTrial ? proxyUrl : '';
                if (audioUrl) {
                    const candidate = {
                        audioUrl,
                        proxyUrl: audioUrl === dataUrl && proxyUrl && !proxyIsTrial ? proxyUrl : '',
                        source: resolvedSource || 'auto',
                        skippedTrial
                    };
                    if (preferredSources.has(resolvedSource) && inferAudioTypeFromUrl(audioUrl) !== 'flac') {
                        fallback ||= candidate;
                        onFallback?.(fallback);
                        continue;
                    }
                    return inferAudioTypeFromUrl(audioUrl) === 'flac' ? candidate : fallback || candidate;
                }
                failures.push({ source: source || 'auto', kind: dataIsTrial || proxyIsTrial ? 'trial' : 'empty', status: 0, apiCode: 0 });
                if (complete) break;
            } catch (e) {
                assertActive();
                if (fallback && e.timeout) return { ...fallback, skippedTrial };
                if (e.name === 'AbortError') throw e;
                const failure = describeMatchFailure(grouped ? `批量[${[...attempted].join(',')}]` : source, e, reason ?? e.matchReason);
                failure.elapsedMs = Math.max(0, Date.now() - start);
                failures.push(failure);
                // All built-in providers use the same endpoint. A legacy HTTP 500
                // is still a single-provider miss and must fall through.
                if (batch && (['network', 'timeout', 'response'].includes(failure.kind) || [502, 503, 504].includes(failure.status))) {
                    if (canCommit()) gatewayCooldown = { endpoint, until: Date.now() + 3000, failure };
                    break;
                }
                if (canCommit() && (['rate-limit', 'timeout', 'network', 'response'].includes(failure.kind)
                    || failure.status >= 500 && failure.status < 600 || failure.apiCode >= 500 && failure.apiCode < 600)) {
                    const wait = failure.kind === 'rate-limit' && Number.isSafeInteger(e.retryAfterMs) && e.retryAfterMs >= 0 ? e.retryAfterMs : MATCH_FAILURE_COOLDOWN_MS;
                    matchFailures.delete(failureKey);
                    matchFailures.set(failureKey, { until: Date.now() + wait, failure, complete: complete || (grouped && !!recovery) });
                    while (matchFailures.size > NETEASE_RESOLVED_AUDIO_CACHE_MAX_ENTRIES) matchFailures.delete(matchFailures.keys().next().value);
                    if (failure.kind === 'rate-limit') {
                        const until = Date.now() + Math.min(wait, 5 * 60_000);
                        matchThrottle = { endpoint, until: Math.max(until, matchThrottle?.endpoint === endpoint ? matchThrottle.until : 0) };
                    }
                }
                if (complete || failure.kind === 'rate-limit') break;
            }
        }

        return fallback ? { ...fallback, skippedTrial } : { audioUrl: '', proxyUrl: '', source: '', skippedTrial, error: matchError(failures, skippedTrial) };
    }

    function matchedAudio(songId, match, trialOnly) {
        const { audioUrl, proxyUrl, source, skippedTrial } = match;
        const audioInfo = { id: Number(songId), url: audioUrl, proxyUrl,
            type: inferAudioTypeFromUrl(audioUrl), freeTrialInfo: null };
        return { audioInfo, audioUrl, proxyUrl, candidates: getAudioUrlCandidates(audioUrl, proxyUrl),
            trialOnly, needsUnblock: true, usedMatch: true, matchSource: source, skippedTrial, error: null };
    }

    // Target a single alternative per step. Do not recursively enter the normal
    // resolver: that could replay its 10-minute entry or start another cascade.
    async function alternativeAudio(songId, original, level, step, signal) {
        const options = { signal, useQueue: true };
        if (step === 0 && original.backup) return original.backup;
        const firstMatch = !original.backup && (original.usedMatch || original.guestChecked
            || level === 'standard' && origin(songId, original.audioInfo) !== 'confirmed');
        if (step === 0 && !firstMatch) {
            const cloud = origin(songId, original.audioInfo) === 'confirmed';
            const lower = { hires: 'lossless', lossless: 'exhigh', exhigh: 'standard', higher: 'standard' };
            const target = cloud ? level : lower[level];
            if (!target) return null;
            const info = await readVersion(songId, target, options, cloud);
            if (!info || sameAudio(original.audioInfo, info)) return null;
            return versionResult(info, target, cloud);
        }
        const choices = getNeteaseMatchSources(getNeteaseMatchStrategy(level))
            .filter(source => source && source !== original.matchSource);
        const source = choices[firstMatch ? step : 0];
        if (!source) return null;
        const match = await fetchNeteaseMatchAudio(songId, options, 30000, [source], level);
        if (match.audioUrl) return matchedAudio(songId, match, false);
        const failure = match.error?.failures?.at(-1);
        if (failure && !['empty', 'trial'].includes(failure.kind)) {
            throw Object.assign(match.error, {
                status: failure.kind === 'rate-limit' ? 429 : failure.status,
                timeout: failure.kind === 'timeout'
            });
        }
        return null;
    }

    function versionResult(info, level, guest) {
        return { audioInfo: info, audioUrl: toHttps(info.url), candidates: getAudioUrlCandidates(info), versionLevel: level, guest };
    }

    async function refreshVersion(songId, original, signal) {
        const { versionLevel, guest, audioInfo } = original;
        const info = await readVersion(songId, versionLevel, { signal, useQueue: true, cacheScope: 'none' }, guest);
        if (!info || audioInfo.md5 && !sameAudio(audioInfo, info)
            || audioInfo.time && info.time && Math.abs(info.time - audioInfo.time) > 2000) {
            throw new Error('原音频版本已失效，请重新播放');
        }
        return versionResult(info, versionLevel, guest);
    }

    async function readVersion(songId, level, options, guest, download = false) {
        const url = download ? apiService.buildApiUrl(`/song/download/url/v1?id=${songId}&level=${level}`) : getOfficialAudioApiUrl(songId, level);
        // A non-identifying device preference selects the guest path even if
        // the server has a default account set. accountReadOptions omits browser credentials.
        const generation = authService.authGeneration;
        const json = await cacheService.cachedFetchJson(url, { ...options,
            accountCookie: guest ? 'os=pc' : cleanCookie(authService.neteaseCookie) }, 30000);
        if (Number(json?.code) === 429) throw Object.assign(new Error('请求过于频繁'), { status: 429 });
        const info = download ? json?.data : json?.data?.[0];
        if (generation !== authService.authGeneration || options.signal?.aborted
            || json?.code !== 200 || Number(info?.id) !== Number(songId) || !info.url
            || info.code != null && Number(info.code) !== 200 || isNeteaseTrialOnly(info)
            || guest && (origin(songId, info) === 'confirmed' || Number(info.time) > 0 && Number(info.time) <= 35000)) return null;
        return info;
    }

    function verifiedVersion(songId, original, level, streaming, exactOnly = false) {
        if (!authService.neteaseCookie || !original.audioInfo || origin(songId, original.audioInfo) !== 'confirmed') return null;
        const versions = observations(songId)?.[streaming ? 'stream:' : 'complete:'];
        let best = null, score = 0;
        versions?.forEach(version => {
            if (version.verifiedUntil <= Date.now() || origin(songId, version.audioInfo) === 'confirmed') return;
            const value = cloudChoiceScore(original.audioInfo, level, version.audioInfo);
            if (value > score && (!exactOnly || actualLevel(version.audioInfo) === level)) {
                best = version;
                score = value;
            }
        });
        return best && { ...best, candidates: [...best.candidates], audioUrl: best.candidates[0], backup: original };
    }

    async function preferRequestedLevel(songId, original, level, signal, streaming = true) {
        const current = original.audioInfo;
        if (!authService.neteaseCookie || origin(songId, current) !== 'confirmed' || globalThis.navigator?.onLine === false) return original;
        const actual = actualLevel(current);
        if (!actual || actual === level) return original;
        signal.throwIfAborted();
        const cached = verifiedVersion(songId, original, level, streaming, true);
        if (cached) return cached;
        const generation = cacheGeneration;
        const scope = getNeteaseResolvedAudioCacheKey(songId, level);
        let info;
        try {
            info = await transferService.withRequestTimeout(signal, 1800, '曲库版本查询超时',
                child => readVersion(songId, level, { signal: child, useQueue: true }, true));
        } catch (error) {
            if (signal.aborted) throw error;
        }
        if (generation !== cacheGeneration || scope !== getNeteaseResolvedAudioCacheKey(songId, level)) return original;
        const score = info ? cloudChoiceScore(current, level, info) : 0;
        if (!score || actualLevel(info) !== level) {
            const fallback = verifiedVersion(songId, original, level, streaming);
            if (fallback && cloudChoiceScore(current, level, fallback.audioInfo) >= score) return fallback;
        }
        return score ? { ...versionResult(info, level, true), backup: original } : { ...original, guestChecked: true };
    }

    async function resolveNeteaseAudioUrl(songId, cookie = '', level = authService.neteaseQuality, options = {}, ttl = 30_000, strategy = getNeteaseMatchStrategy(level), onFallback) {
        const cacheKey = getNeteaseResolvedAudioCacheKey(songId, level, cookie);
        const generation = cacheGeneration;
        const now = Date.now();
        const cached = neteaseResolvedAudioCache.get(cacheKey);
        if (cached && (now - cached.ts) < NETEASE_RESOLVED_AUDIO_CACHE_TTL) {
            neteaseResolvedAudioCache.delete(cacheKey);
            neteaseResolvedAudioCache.set(cacheKey, cached);
            return {
                ...cached.value,
                audioInfo: cached.value.audioInfo ? { ...cached.value.audioInfo } : null,
                candidates: [...cached.value.candidates]
            };
        }
        if (cached) neteaseResolvedAudioCache.delete(cacheKey);

        const apiUrl = getOfficialAudioApiUrl(songId, level);
        const json = await cacheService.cachedFetchJson(apiUrl, { ...options, accountCookie: cleanCookie(cookie) }, ttl);
        if (!json || json.code !== 200) throw new Error('获取音频失败');

        const audioInfo = json?.data?.[0] ? { ...json.data[0] } : null;
        const audioUrl = audioInfo?.url ? toHttps(audioInfo.url) : '';
        const trialOnly = isNeteaseTrialOnly(audioInfo);
        let result;
        if (!audioUrl || trialOnly) {
            const match = await fetchNeteaseMatchAudio(songId, options, ttl, strategy, level,
                candidate => onFallback(matchedAudio(songId, candidate, trialOnly)));
            result = match.audioUrl ? matchedAudio(songId, match, trialOnly) : {
                audioInfo, audioUrl: '', proxyUrl: '', candidates: [], trialOnly, needsUnblock: true,
                usedMatch: false, matchSource: '', skippedTrial: match.skippedTrial, error: match.error
            };
        } else {
            result = { audioInfo, audioUrl, proxyUrl: toHttps(audioInfo.proxyUrl || ''),
                candidates: getAudioUrlCandidates(audioInfo), trialOnly, needsUnblock: false,
                usedMatch: false, matchSource: '', skippedTrial: false, error: null };
        }

        if (result.candidates.length && generation === cacheGeneration && cacheKey === getNeteaseResolvedAudioCacheKey(songId, level) && !options.signal?.aborted) {
            neteaseResolvedAudioCache.set(cacheKey, {
                ts: Date.now(),
                value: {
                    ...result,
                    audioInfo: result.audioInfo ? { ...result.audioInfo } : null,
                    candidates: [...result.candidates]
                }
            });
            pruneNeteaseResolvedAudioCache();
        }

        return result;
    }

    async function resolveNeteaseAudioUrlWithTimeout(songId, cookie, level, options, ttl, strategy) {
        let fallback;
        try {
            return await transferService.withRequestTimeout(options?.signal, transferService.NETEASE_URL_TIMEOUT_MS, '音频链接解析超时', signal =>
                resolveNeteaseAudioUrl(songId, cookie, level, { ...options, signal }, ttl, strategy, result => { fallback = result; }));
        } catch (error) {
            if (error.timeout && fallback && !options?.signal?.aborted) return fallback;
            throw error;
        }
    }

    function rememberStandardDownload(songId, info) {
        if (isCloudAudio(info)) rememberCloudFile(songId, info);
        observations(songId, true).standard = { md5: audioDigest(info), url: info.url, ts: Date.now() };
    }

    // One optional lookup. Never run the playback resolver's full fallback chain.
    async function lyricSampleSource(songId, resolved, signal) {
        const info = resolved.audioInfo, url = resolved.candidates[0];
        const mp3 = inferAudioTypeFromUrl(url, info?.type) === 'mp3';
        const options = { signal, priority: 'idle', useQueue: true };
        if (resolved.usedMatch) {
            if (mp3) return { url };
            const source = MATCH_SOURCE_ORDERS.alignment.find(name => name && name !== resolved.matchSource);
            if (!source) return null;
            const match = await fetchNeteaseMatchAudio(songId, options, 30000, [source], 'standard');
            return match.audioUrl ? { url: match.audioUrl, verify: true } : null;
        }
        // The cloud selection already checked the catalog. Reuse the playing MP3.
        if (mp3 && (info?.br > 0 && info.br < 129000
            || resolved.backup && origin(songId, resolved.backup.audioInfo) === 'confirmed')) return { url };
        const key = getNeteaseResolvedAudioCacheKey(songId, 'standard');
        const previous = neteaseResolvedAudioCache.get(key);
        const download = history.get(key)?.standard;
        if (!mp3) {
            if (previous && Date.now() - previous.ts < NETEASE_RESOLVED_AUDIO_CACHE_TTL
                && sameAudio(previous.value.audioInfo, info)) return null;
            if (download && Date.now() - download.ts < 30000 && sameAudio(download, info)) return null;
            if (resolved.guestChecked && authService.neteaseQuality === 'standard' && origin(songId, info) === 'confirmed') return null;
        }
        try {
            const json = await cacheService.cachedFetchJson(getOfficialAudioApiUrl(songId, 'standard'),
                { ...options, accountCookie: cleanCookie(authService.neteaseCookie) }, 30000);
            const sample = json?.data?.[0];
            if (json?.code === 200 && Number(sample?.id) === Number(songId) && sample.url
                && !isNeteaseTrialOnly(sample)
                && inferAudioTypeFromUrl(sample.url, sample.type) === 'mp3') return { url: toHttps(sample.url) };
        } catch (error) {
            if (signal.aborted || !mp3) throw error;
        }
        return mp3 ? { url } : null;
    }

    return {
        playbackHistory,
        origin,
        rememberCloudFile,
        alternativeAudio,
        refreshVersion,
        rememberStandardDownload,
        verifiedVersion,
        preferRequestedLevel,
        guestDownload: (songId, level, options) => readVersion(songId, level, options, true, true),
        lyricSampleSource,
        isNeteaseTrialOnly,
        getNeteaseMatchStrategy,
        clearNeteaseResolvedAudioCache,
        invalidateNeteaseResolvedAudioCache,
        fetchNeteaseMatchAudio,
        resolveNeteaseAudioUrlWithTimeout
    };
}
