// @ts-check
import { createMediaTransport } from './media.js';
import { createRequestPriority } from '../storage/cache.js';

/** @param {Partial<Pick<import('../services.js').Services, 'auth' | 'debug' | 'lyrics' | 'playback' | 'queue' | 'resolver' | 'songDetails' | 'transfer'>>} services */
export function createPrefetch({
    auth: authService,
    debug: debugService,
    lyrics: lyricsService,
    playback: playbackService,
    queue: queueService,
    resolver: resolverService,
    songDetails: songDetailsService,
    transfer: transferService
} = {}) {
    const LOCAL_PREFETCH_TRIGGER_SEC = 10;

    const LOCAL_PREFETCH_PLAYBACK_WAIT_MS = 1000;

    // Keep the full online-audio download close to playback to avoid wasting
    // bandwidth and memory on tracks the user may skip. The URL itself may
    // still be resolved earlier and is shared with the eventual download.
    const NETEASE_PREFETCH_TRIGGER_SEC = 15;

    const NETEASE_LARGE_PREFETCH_TRIGGER_SEC = 25;

    const NETEASE_LARGE_FILE_THRESHOLD_BYTES = 16 * 1024 * 1024;

    const NETEASE_PREFETCH_MAX_BYTES_DESKTOP = 64 * 1024 * 1024;

    const NETEASE_PREFETCH_MAX_BYTES_MOBILE = 32 * 1024 * 1024;

    function emptyTask(token, attempted = false) {
        return {
            token, attempted, queue: null, track: null, index: null, songId: 0,
            level: '', cookie: '', generation: -1, kind: 'none', status: 'idle',
            ready: false, loading: false, raw: null, meta: null, budget: null,
            warm: null, priority: null, urlWork: null, urlController: null, audioWork: null, audioController: null
        };
    }
    let task = emptyTask(0);
    let hidden = false;
    let backgroundTimer = null;

    function syncVisibility() {
        hidden = document.hidden;
        syncBackgroundPrefetch();
    }

    // 后台没有渲染帧。按音频时钟安排一次唤醒，到点重读进度，沿用前台的预取任务。
    function syncBackgroundPrefetch(waking = false) {
        if (backgroundTimer !== null) {
            clearTimeout(backgroundTimer);
            backgroundTimer = null;
        }
        if (!hidden || task.attempted || task.ready || task.loading
            || !playbackService.playbackState.isPlaying || !playbackService.audioContextRunning
            || playbackService.playbackPreference !== 'complete' || playbackService.isStreaming
            || !playbackService.audioBuffer || !queueService.currentTrack?.netease
            || playbackService.getActiveCustomLoop()) return;

        const index = getLikelyNextPlaylistIndex();
        if (index === null || index === queueService.curIdx) return;
        const next = queueService.playlist[index];
        if (!next?.netease) return;
        const remaining = playbackService.playbackState.duration - playbackService.getCurrentTime();
        if (!(remaining > 0)) return;
        const delay = remaining - getNeteasePrefetchTriggerSec(next);
        if (waking && delay <= 0) {
            onPlaybackProgress(remaining);
            return;
        }

        const token = playbackService._currentPlayActionToken;
        // 即使已在窗口内，也等本轮队列、账号或音质变更完成后再启动。
        backgroundTimer = setTimeout(() => {
            backgroundTimer = null;
            if (playbackService._currentPlayActionToken === token) syncBackgroundPrefetch(true);
        }, delay > 0 ? Math.ceil(delay * 1000) + 50 : 0);
    }

    function warmNextStreamIfNeeded(remaining) {
        if (playbackService.playbackPreference !== 'stream' || remaining > 5 || remaining <= 0 || task.warm
            || document.hidden || navigator.connection?.saveData || /(^|-)2g$/.test(navigator.connection?.effectiveType || '')
            || Number(navigator.deviceMemory) > 0 && Number(navigator.deviceMemory) <= 4
            || !playbackService.canWarmNextStream || !playbackService.playbackState.isPlaying
            || queueService.playMode === 2 || playbackService.getActiveCustomLoop() || task.kind !== 'netease-url'
            || task.status !== 'url-ready' || !task.meta?.candidates?.length
            || !isNextPreloadCompatible()) return;
        // Only reuse proven choices here. Do not start a lookup for a speculative next track.
        const resolved = resolverService.verifiedVersion?.(task.songId, task.meta, task.level, true) || task.meta;
        const media = createMediaTransport(resolved.candidates[0]);
        const warm = { media, resolved, token: task.token, taken: false };
        task.warm = warm;
        media.observe({ error() { if (!warm.taken) media.dispose(); } });
        media.ready.catch(() => { if (!warm.taken) media.dispose(); });
    }

    function takeNextStreamWarm(songId) {
        const warm = task.warm;
        if (!warm || warm.media.disposed || warm.token !== task.token || task.songId !== Number(songId)
            || !isNextPreloadCompatible()) return null;
        const resolved = { ...warm.resolved, candidates: [...warm.resolved.candidates] };
        warm.taken = true;
        task.warm = null;
        cancelNextPreload({ resetAttempted: false, silent: true, resetDetails: false });
        return { media: warm.media, resolved };
    }

    function resetNeteaseDetailPrefetchState() {
        songDetailsService.reset();
    }

    function getPlaylistTrackSongId(track) {
        const id = Number(track?.songId || track?.songData?.id || 0);
        return Number.isSafeInteger(id) && id > 0 ? id : 0;
    }

    function hasLockedNextPreloadTarget(queueRef = queueService.playlist, index = task.index, track = null) {
        if (!queueRef || !Number.isInteger(index) || index < 0 || index >= queueRef.length) return false;
        const target = queueRef[index];
        return task.kind !== 'none'
            && task.queue === queueRef
            && task.track === target
            && (!track || target === track);
    }

    function isNextPreloadCompatible(queueRef = queueService.playlist, index = task.index, track = null) {
        if (!hasLockedNextPreloadTarget(queueRef, index, track)) return false;
        const target = queueRef[index];
        if (target?.netease) {
            return task.kind.startsWith('netease')
                && task.songId === getPlaylistTrackSongId(target)
                && task.level === authService.neteaseQuality
                && task.cookie === authService.neteaseCookie
                && task.generation === authService.authGeneration;
        }
        return task.kind === 'local';
    }

    function isNextPreloadSnapshotCurrent(token, queueRef, index, track, songId = 0, level = '', generation = authService.authGeneration) {
        if (token !== task.token || queueRef !== queueService.playlist) return false;
        if (!hasLockedNextPreloadTarget(queueRef, task.index, track)) return false;
        if (task.track !== track) return false;
        if (task.kind.startsWith('netease')) {
            return task.songId === Number(songId)
                && task.level === level
                && task.cookie === authService.neteaseCookie
                && task.generation === generation
                && generation === authService.authGeneration;
        }
        return true;
    }

    function takeNextPrewarmedNeteaseUrl(songId, level = authService.neteaseQuality) {
        const index = task.index;
        const track = queueService.playlist[index];
        const candidates = Array.isArray(task.meta?.candidates)
            ? task.meta.candidates.filter(Boolean)
            : [];
        if (!candidates.length || task.kind !== 'netease-url') return null;
        if (!isNextPreloadCompatible(queueService.playlist, index, track)
            || task.songId !== Number(songId)
            || task.level !== level) return null;

        const result = {
            audioInfo: task.meta.audioInfo ? { ...task.meta.audioInfo } : null,
            audioUrl: task.meta.audioUrl || candidates[0],
            proxyUrl: task.meta.proxyUrl || '',
            candidates: [...candidates],
            usedMatch: !!task.meta.usedMatch,
            matchSource: task.meta.matchSource || ''
        };
        cancelNextPreload({ resetAttempted: false, silent: true, resetDetails: false });
        return result;
    }

    function getNeteasePrefetchLimitBytes() {
        const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
        const slowNetwork = !!connection?.saveData || /(^|-)2g$/.test(String(connection?.effectiveType || ''));
        const lowMemory = Number.isFinite(Number(navigator.deviceMemory)) && Number(navigator.deviceMemory) <= 4;
        const compactViewport = typeof matchMedia === 'function' && matchMedia('(max-width: 700px)').matches;
        return slowNetwork || lowMemory || compactViewport
            ? NETEASE_PREFETCH_MAX_BYTES_MOBILE
            : NETEASE_PREFETCH_MAX_BYTES_DESKTOP;
    }

    async function readLocalAudioForPrefetch(file) {
        const maxBytes = getNeteasePrefetchLimitBytes();
        if (file.size > maxBytes) return { kind: 'skipped', sizeHint: file.size, maxBytes };
        return { kind: 'raw', ab: await file.arrayBuffer(), audioUrl: '', audioInfo: null };
    }

    function getNeteaseTrackSizeHint(track) {
        const song = track?.songData || {};
        const audioInfo = task.track === track ? task.meta?.audioInfo : null;
        const candidates = [
            audioInfo?.size,
            song.hrMusic?.size,
            song.hMusic?.size,
            song.mMusic?.size,
            song.lMusic?.size,
            song.size
        ];
        for (const value of candidates) {
            const size = Number(value);
            if (Number.isFinite(size) && size > 0) return size;
        }
        return 0;
    }

    function getNeteasePrefetchTriggerSec(track) {
        const size = getNeteaseTrackSizeHint(track);
        // Unknown size uses the conservative window because it may be a
        // lossless file whose metadata is only available after URL resolve.
        return !size || size >= NETEASE_LARGE_FILE_THRESHOLD_BYTES
            ? NETEASE_LARGE_PREFETCH_TRIGGER_SEC
            : NETEASE_PREFETCH_TRIGGER_SEC;
    }

    function createStalePreloadError() {
        return Object.assign(new Error('stale preload'), { stale: true });
    }

    function takeNextPreloadedRawData(index, track, songId = 0, level = '') {
        const token = task.token;
        const queueRef = queueService.playlist;
        if (!task.ready || !task.raw) return null;
        if (!isNextPreloadSnapshotCurrent(token, queueRef, index, track, songId, level, task.generation)) return null;

        const result = {
            ab: task.raw,
            ...(task.meta || {})
        };
        cancelNextPreload({ resetAttempted: false, silent: true, resetDetails: false });
        task.attempted = false;
        return result;
    }

    function beginOnlineTrack(songId) {
        task.attempted = false;
        const matches = isNextPreloadCompatible() && task.songId === Number(songId);
        if (!matches && task.kind !== 'none') cancelNextPreload({ silent: true, resetDetails: false });
        return matches && task.budget ? task.budget : { urlRefreshUsed: false, stallRecoveryUsed: false };
    }

    async function takeLocalPreload(index, track) {
        if (task.kind !== 'local' || !hasLockedNextPreloadTarget(queueService.playlist, index, track)) return null;
        const pending = task;
        if (pending.loading && !await waitForPrefetchCompletion()) {
            if (task === pending) cancelNextPreload();
            return null;
        }
        if (task !== pending) return null;
        return takeNextPreloadedRawData(index, track)?.ab || null;
    }

    /**
     * @param {number} songId
     * @param {{signal?: AbortSignal, preferStream?: boolean}} options
     */
    async function takeNeteasePreload(songId, { signal, preferStream = false } = {}) {
        const token = task.token;
        const queueRef = queueService.playlist;
        const index = task.index, track = queueRef[index];
        const level = authService.neteaseQuality, generation = authService.authGeneration;
        if (!isNextPreloadCompatible(queueRef, index, track) || task.songId !== Number(songId)) return null;
        // 正文任务已包含链接解析。只预热了链接时，正式播放直接接管同一解析。
        const work = task.audioWork || task.urlWork;
        if (work) {
            task.priority.promote('interactive');
            await transferService.awaitWithSignal(work, signal);
        }
        if (signal?.aborted) throw signal.reason || transferService.createAbortError();
        if (!isNextPreloadSnapshotCurrent(token, queueRef, index, track, songId, level, generation)) return null;
        const raw = takeNextPreloadedRawData(task.index, track, songId, level);
        if (raw) return raw;
        const warmed = preferStream ? takeNextStreamWarm(songId) : null;
        if (warmed) return { resolved: warmed.resolved, media: warmed.media };
        const resolved = takeNextPrewarmedNeteaseUrl(songId, level);
        if (resolved) return { resolved, media: null };
        cancelNextPreload({ resetDetails: false });
        return null;
    }

    // 等待预取完成（短等待），返回 true 表示预取已完成且数据可用
    async function waitForPrefetchCompletion(timeoutMs = LOCAL_PREFETCH_PLAYBACK_WAIT_MS, token = task.token) {
        if (task.ready && task.raw) return true;
        if (!task.loading || !task.audioWork) return false;
        const result = await waitForPromiseWithTimeout(task.audioWork, timeoutMs);
        return result.ok && token === task.token && task.ready && !!task.raw;
    }

    // 等待任意 Promise 在限定时间内解析（返回 {ok, value}）
    function waitForPromiseWithTimeout(promise, timeoutMs) {
        if (!promise) return Promise.resolve({ ok: false });
        let timer;
        return Promise.race([
            promise.then(v => ({ ok: true, value: v })).catch(e => ({ ok: false, err: e })),
            new Promise(res => { timer = setTimeout(() => res({ ok: false, timeout: true }), timeoutMs); })
        ]).then(r => { if (timer) clearTimeout(timer); return r; });
    }

    // 取消下一首预加载；令牌递增后，任何迟到的 Promise 都不能回填新状态。
    function cancelNextPreload({ resetAttempted = true, silent = false, resetDetails = true } = {}) {
        const { warm, audioController, urlController } = task;
        task = emptyTask(task.token + 1, !resetAttempted && task.attempted);
        // Invalidate before abort/dispose callbacks can observe the previous task.
        audioController?.abort();
        urlController?.abort();
        warm?.media.dispose();
        lyricsService.cancelLyricPrefetch();
        if (resetDetails) songDetailsService.cancelPrefetch();
        if (resetAttempted) syncBackgroundPrefetch();
        if (!silent) debugService.log('已取消下一首预取');
    }

    function getLikelyNextPlaylistIndex() {
        if (!queueService.playlist || queueService.playlist.length === 0 || queueService.curIdx < 0 || queueService.playMode === 2) return null;
        return queueService.getNextPlaylistIndex();
    }

    function keepOnlyNextTarget(index) {
        if (task.index === index && hasLockedNextPreloadTarget()) return;
        if (task.loading || task.ready || task.audioWork || (task.kind !== 'none' && task.status !== 'idle')) {
            cancelNextPreload();
        }
    }

    function retargetNextPreload() {
        syncBackgroundPrefetch();
        if (task.kind === 'none') return;
        const index = queueService.indexOfTrack(task.track);
        if (task.queue !== queueService.playlist || index < 0) cancelNextPreload({ resetDetails: false });
        else task.index = index;
    }

    function applyNeteaseSongDetailToPlaylist(song, queueRef = queueService.playlist) {
        return songDetailsService.applyToPlaylist([song], queueRef);
    }

    function prefetchUpcomingNeteaseDetails() {
        songDetailsService.refresh();
    }

    function prewarmNextNeteaseSongUrl() {
        let controller;
        try {
            if (!queueService.playlist || queueService.playlist.length === 0 || queueService.curIdx < 0 || queueService.playMode === 2 || playbackService.getActiveCustomLoop()) return;
            const queueRef = queueService.playlist;
            const nextIdx = getLikelyNextPlaylistIndex();
            if (nextIdx === null) return;
            const nextTrack = queueRef[nextIdx];
            const songId = getPlaylistTrackSongId(nextTrack);
            if (!nextTrack?.netease || !songId) return;

            const sameTarget = hasLockedNextPreloadTarget(queueRef, nextIdx, nextTrack)
                && task.songId === songId
                && task.level === authService.neteaseQuality
                && task.cookie === authService.neteaseCookie
                && task.generation === authService.authGeneration;
            if (task.loading || task.ready) return;
            if (sameTarget && (task.status === 'url-loading' || task.status === 'url-ready')) return;

            if (!sameTarget) cancelNextPreload({ resetAttempted: false, silent: true, resetDetails: false });
            if (task.urlController) {
                try { task.urlController.abort(); } catch(e) {}
            }

            const token = ++task.token;
            controller = new AbortController();
            const cookieSnapshot = authService.neteaseCookie;
            const levelSnapshot = authService.neteaseQuality;
            const generationSnapshot = authService.authGeneration;
            task.urlController = controller;
            task.queue = queueRef;
            task.track = nextTrack;
            task.index = nextIdx;
            task.songId = songId;
            task.level = levelSnapshot;
            task.cookie = cookieSnapshot;
            task.generation = generationSnapshot;
            task.kind = 'netease-url';
            task.status = 'url-loading';
            task.priority = createRequestPriority('idle');
            task.budget = { urlRefreshUsed: false, stallRecoveryUsed: false };
            task.meta = null;
            const strategy = resolverService.getNeteaseMatchStrategy(levelSnapshot);
            const prewarmPromise = resolverService.resolveNeteaseAudioUrlWithTimeout(
                songId,
                cookieSnapshot,
                levelSnapshot,
                { signal: controller.signal, useQueue: true, priority: 'idle', requestPriority: task.priority },
                30_000,
                strategy
            );
            task.urlWork = prewarmPromise;
            prewarmPromise.then(result => {
                if (controller.signal.aborted || !isNextPreloadSnapshotCurrent(token, queueRef, nextIdx, nextTrack, songId, levelSnapshot, generationSnapshot)) return;
                if (result?.candidates?.length) {
                    task.meta = {
                        audioUrl: result.audioUrl || result.candidates[0],
                        audioInfo: result.audioInfo || null,
                        candidates: [...result.candidates],
                        usedMatch: !!result.usedMatch,
                        matchSource: result.matchSource || ''
                    };
                    if (!task.loading) task.status = 'url-ready';
                    syncBackgroundPrefetch();
                    const detail = result.usedMatch ? `（通过 match 接口${result.matchSource ? `/${result.matchSource}` : ''}）` : '';
                    debugService.log(`下一首音频链接已预热：${nextTrack.name}${detail}`, 'success');
                } else {
                    task.status = 'failed';
                    if (result?.error) debugService.log(`下一首链接预热失败：${result.error.message}`, 'warn');
                }
            }).catch(e => {
                if (e?.name !== 'AbortError' && !e?.stale) debugService.log('下一首链接预热失败：' + (e?.message || '未知错误'), 'warn');
                if (isNextPreloadSnapshotCurrent(token, queueRef, nextIdx, nextTrack, songId, levelSnapshot, generationSnapshot)) task.status = 'failed';
            }).finally(() => {
                if (task.urlWork === prewarmPromise) task.urlWork = null;
                if (task.urlController === controller) task.urlController = null;
                if (isNextPreloadSnapshotCurrent(token, queueRef, nextIdx, nextTrack, songId, levelSnapshot, generationSnapshot)
                    && task.status === 'url-loading') task.status = 'failed';
            });
        } catch (error) {
            // Setup can throw before the promise's finally handler exists.
            if (controller && task.urlController === controller) {
                task.urlController = null;
                task.urlWork = null;
                task.status = 'failed';
                controller.abort();
            }
            if (error?.name !== 'AbortError' && !error?.stale) debugService.log('下一首链接预热任务创建失败', 'warn');
        }
    }

    async function fetchNeteaseAudioForPrefetch(snapshot, controller) {
        const signal = controller.signal;
        const strategy = resolverService.getNeteaseMatchStrategy(snapshot.level);
        const maxBytes = getNeteasePrefetchLimitBytes();
        const budget = snapshot.recoveryBudget;

        while (true) {
            if (signal.aborted || !isNextPreloadSnapshotCurrent(snapshot.token, snapshot.queueRef, snapshot.index, snapshot.track, snapshot.songId, snapshot.level, snapshot.authGeneration)) {
                throw createStalePreloadError();
            }
            let resolved = !budget.urlRefreshUsed && snapshot.prewarmedMeta?.candidates?.length
                ? {
                    ...snapshot.prewarmedMeta,
                    audioInfo: snapshot.prewarmedMeta.audioInfo ? { ...snapshot.prewarmedMeta.audioInfo } : null,
                    candidates: [...snapshot.prewarmedMeta.candidates]
                }
                : null;
            if (!resolved && !budget.urlRefreshUsed && snapshot.prewarmPromise) {
                resolved = await transferService.awaitWithSignal(snapshot.prewarmPromise, signal);
            }
            if (!resolved) {
                resolved = await resolverService.resolveNeteaseAudioUrlWithTimeout(
                    snapshot.songId,
                    snapshot.cookie,
                    snapshot.level,
                    {
                        signal,
                        useQueue: true,
                        priority: 'idle',
                        requestPriority: snapshot.priority,
                        ...(budget.urlRefreshUsed ? { cacheScope: 'none', forceRefresh: true } : {})
                    },
                    30_000,
                    strategy
                );
            }
            if (signal.aborted || !isNextPreloadSnapshotCurrent(snapshot.token, snapshot.queueRef, snapshot.index, snapshot.track, snapshot.songId, snapshot.level, snapshot.authGeneration)) {
                throw createStalePreloadError();
            }
            let audioInfo = resolved.audioInfo || null;
            let candidates = resolved.candidates || [];
            if (!audioInfo || !candidates.length) throw resolved.error || new Error('NO_URL_FROM_PREFETCH');

            // The API size is available before the CDN GET in most cases.
            // Avoid opening a full body request for files that cannot safely
            // fit in the current device's prefetch budget.
            const apiSize = Number(audioInfo.size || 0);
            const apiSizeKnown = Number.isFinite(apiSize) && apiSize > 0;
            if (apiSizeKnown && apiSize > maxBytes) {
                return {
                    kind: 'url',
                    audioUrl: candidates[0],
                    audioInfo,
                    candidates: [...candidates],
                    sizeHint: apiSize,
                    maxBytes,
                    usedMatch: !!resolved.usedMatch,
                    matchSource: resolved.matchSource || ''
                };
            }

            let readResult;
            try {
                readResult = await transferService.fetchAudioDataWithFallback(candidates, { signal, maxBytes });
            } catch (error) {
                const shouldRefresh = !budget.urlRefreshUsed && [401, 403, 404, 410].includes(Number(error?.status));
                if (!shouldRefresh) throw error;
                budget.urlRefreshUsed = true;
                await resolverService.invalidateNeteaseResolvedAudioCache(snapshot.songId, snapshot.level, snapshot.cookie);
                if (signal.aborted || !isNextPreloadSnapshotCurrent(snapshot.token, snapshot.queueRef, snapshot.index, snapshot.track, snapshot.songId, snapshot.level, snapshot.authGeneration)) {
                    throw createStalePreloadError();
                }
                continue;
            }

            if (signal.aborted || !isNextPreloadSnapshotCurrent(snapshot.token, snapshot.queueRef, snapshot.index, snapshot.track, snapshot.songId, snapshot.level, snapshot.authGeneration)) {
                throw createStalePreloadError();
            }
            if (readResult.tooLarge) {
                return {
                    kind: 'url',
                    audioUrl: readResult.audioUrl,
                    audioInfo,
                    candidates: [...candidates],
                    sizeHint: readResult.byteLength,
                    maxBytes,
                    usedMatch: !!resolved.usedMatch,
                    matchSource: resolved.matchSource || ''
                };
            }
            return {
                kind: 'raw',
                ab: readResult.buffer,
                audioUrl: readResult.audioUrl,
                audioInfo,
                candidates: [...candidates],
                usedMatch: !!resolved.usedMatch,
                matchSource: resolved.matchSource || ''
            };
        }
    }

    // 本地仍提前 10 秒；网易云大文件只在剩余 25 秒时开始完整下载。
    function onPlaybackProgress(remaining) {
        warmNextStreamIfNeeded(remaining);
        if (task.ready || task.attempted || !playbackService.playbackState.isPlaying || playbackService.getActiveCustomLoop()) return;
        const index = getLikelyNextPlaylistIndex();
        const track = index === null ? null : queueService.playlist[index];
        if (!track || remaining > (track.netease ? getNeteasePrefetchTriggerSec(track) : LOCAL_PREFETCH_TRIGGER_SEC)) return;
        task.attempted = true;
        void prefetchNextSong(index);
    }

    async function prefetchNextSong(requestedIndex = null) {
        try {
            if (!queueService.playlist || queueService.playlist.length === 0 || queueService.curIdx < 0 || queueService.playMode === 2 || playbackService.getActiveCustomLoop() || !playbackService.playbackState.isPlaying) return;
            const queueRef = queueService.playlist;
            const nextIdx = Number.isInteger(requestedIndex)
                && requestedIndex >= 0
                && requestedIndex < queueRef.length
                && requestedIndex !== queueService.curIdx
                ? requestedIndex
                : getLikelyNextPlaylistIndex();
            if (nextIdx === null) return;
            const nextTrack = queueRef[nextIdx];
            if (!nextTrack) return;
            const songId = getPlaylistTrackSongId(nextTrack);
            if (!nextTrack.file && (!nextTrack.netease || !songId)) return;
            if (nextTrack.netease && playbackService.playbackPreference === 'stream') {
                lyricsService.prefetchLyricById(songId);
                prewarmNextNeteaseSongUrl();
                task.attempted = true;
                return;
            }

            const sameTarget = hasLockedNextPreloadTarget(queueRef, nextIdx, nextTrack)
                && (nextTrack.file || (task.songId === songId
                    && task.level === authService.neteaseQuality
                    && task.cookie === authService.neteaseCookie
                    && task.generation === authService.authGeneration));
            const reuseUrlPrewarm = sameTarget
                && nextTrack.netease
                && task.kind === 'netease-url'
                && (task.status === 'url-loading' || task.status === 'url-ready');
            if (sameTarget && (task.loading || task.ready || task.status === 'skipped')) return;
            if (!sameTarget || task.status === 'failed') cancelNextPreload({ resetAttempted: false, silent: true, resetDetails: false });
            if (!reuseUrlPrewarm && task.urlController) {
                try { task.urlController.abort(); } catch (_) {}
                task.urlController = null;
            }

            const token = reuseUrlPrewarm ? task.token : ++task.token;
            const controller = new AbortController();
            const levelSnapshot = nextTrack.file ? '' : authService.neteaseQuality;
            const generationSnapshot = nextTrack.file ? -1 : authService.authGeneration;
            const prewarmPromiseSnapshot = reuseUrlPrewarm ? task.urlWork : null;
            const prewarmedMetaSnapshot = reuseUrlPrewarm && task.meta
                ? {
                    ...task.meta,
                    audioInfo: task.meta.audioInfo ? { ...task.meta.audioInfo } : null,
                    candidates: Array.isArray(task.meta.candidates) ? [...task.meta.candidates] : []
                }
                : null;
            const snapshot = {
                token,
                queueRef,
                index: nextIdx,
                track: nextTrack,
                songId,
                level: levelSnapshot,
                authGeneration: generationSnapshot,
                cookie: authService.neteaseCookie,
                prewarmPromise: prewarmPromiseSnapshot,
                prewarmedMeta: prewarmedMetaSnapshot,
                priority: nextTrack.file ? null : task.priority || createRequestPriority('idle'),
                recoveryBudget: task.budget || { urlRefreshUsed: false, stallRecoveryUsed: false }
            };
            task.priority = snapshot.priority;
            task.budget = snapshot.recoveryBudget;
            task.audioController = controller;
            task.queue = queueRef;
            task.track = nextTrack;
            task.index = nextIdx;
            task.songId = songId;
            task.level = levelSnapshot;
            task.cookie = snapshot.cookie;
            task.generation = generationSnapshot;
            task.kind = nextTrack.file ? 'local' : 'netease';
            task.status = 'loading';
            task.raw = null;
            task.ready = false;
            if (!reuseUrlPrewarm) task.meta = null;
            task.loading = true;
            task.attempted = true;

            if (nextTrack.netease && !nextTrack.file) lyricsService.prefetchLyricById(songId);

            const work = nextTrack.file
                ? (async () => {
                    const result = await readLocalAudioForPrefetch(nextTrack.file);
                    if (controller.signal.aborted || !isNextPreloadSnapshotCurrent(token, queueRef, nextIdx, nextTrack, 0, '', -1)) throw createStalePreloadError();
                    return result;
                })()
                : fetchNeteaseAudioForPrefetch(snapshot, controller);
            task.audioWork = work;
            work.then(result => {
                if (!result || controller.signal.aborted || !isNextPreloadSnapshotCurrent(token, queueRef, nextIdx, nextTrack, songId, levelSnapshot, generationSnapshot)) return;
                task.meta = {
                    audioUrl: result.audioUrl || '',
                    audioInfo: result.audioInfo || null,
                    candidates: Array.isArray(result.candidates) ? [...result.candidates] : [],
                    usedMatch: !!result.usedMatch,
                    matchSource: result.matchSource || ''
                };
                task.raw = result.kind === 'raw' ? result.ab : null;
                task.ready = result.kind === 'raw' && !!result.ab;
                task.kind = nextTrack.file ? 'local' : (result.kind === 'raw' ? 'netease' : 'netease-url');
                task.status = result.kind === 'skipped' ? 'skipped' : (task.ready ? 'ready' : 'url-ready');
                if (task.ready) {
                    debugService.log(`已预取${nextTrack.file ? '本地文件' : '网易云音频'}：${nextTrack.name}`, 'success');
                } else {
                    debugService.log(`已跳过${nextTrack.file ? '本地文件' : '网易云音频'}完整预取：${nextTrack.name}，${(result.sizeHint / 1024 / 1024).toFixed(1)}MB 超过 ${(result.maxBytes / 1024 / 1024).toFixed(0)}MB 上限`, 'info');
                }
            }).catch(error => {
                if (error?.name !== 'AbortError' && !error?.stale) debugService.log(`下一首预取失败：${error?.message || error}`, 'warn');
                if (isNextPreloadSnapshotCurrent(token, queueRef, nextIdx, nextTrack, songId, levelSnapshot, generationSnapshot)) task.status = 'failed';
            }).finally(() => {
                if (task.audioWork === work) task.audioWork = null;
                if (!isNextPreloadSnapshotCurrent(token, queueRef, nextIdx, nextTrack, songId, levelSnapshot, generationSnapshot)) return;
                task.loading = false;
                if (task.status === 'loading') task.status = 'failed';
            });
        } catch (error) {
            if (error?.name !== 'AbortError' && !error?.stale) debugService.log(`下一首预取任务创建失败：${error?.message || error}`, 'warn');
            task.loading = false;
        }
    }

    return {
        initialize() {
            document.addEventListener('visibilitychange', syncVisibility);
            syncVisibility();
        },
        syncBackgroundPrefetch,
        onPlaybackProgress,
        beginOnlineTrack,
        takeLocalPreload,
        resetPrefetchAttempt() {
            task.attempted = false;
            syncBackgroundPrefetch();
        },
        keepOnlyNextTarget,
        resetNeteaseDetailPrefetchState,
        get nextSongRawData() { return task.raw; },
        get hasPreloaded() { return task.ready; },
        get nextPreloadIndex() { return task.index; },
        get nextSongFetchPromise() { return task.audioWork; },
        get nextPreloadKind() { return task.kind; },
        get nextPreloadStatus() { return task.status; },
        hasLockedNextPreloadTarget,
        isNextPreloadCompatible,
        takeNextPreloadedRawData,
        takeNeteasePreload,
        cancelNextPreload,
        retargetNextPreload,
        applyNeteaseSongDetailToPlaylist,
        prefetchUpcomingNeteaseDetails,
        prewarmNextNeteaseSongUrl,
        prefetchNextSong
    };
}
