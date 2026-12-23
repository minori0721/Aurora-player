import { toHttps } from '../shared/text.js';
import { checkAudioSize, completeAudioLimit } from './media.js';
import { createAudioQualityProbe, describeDecodedQuality, inferAudioTypeFromUrl, parseFlacStreamInfoFromBuffer } from './quality.js';
import { readMp3StreamInfo } from './mp3.js';
import { getNeteaseSongArtists } from '../lyrics/matching.js';

export function createOnlinePlayback({
    analysis: analysisService,
    auth: authService,
    content: contentService,
    covers: coversService,
    debug: debugService,
    dom: domService,
    download: downloadService,
    loop: loopService,
    lyrics: lyricsService,
    metadata: metadataService,
    playback: playbackService,
    playlistView: playlistViewService,
    prefetch: prefetchService,
    queue: queueService,
    songDetails: songDetailsService,
    resolver: resolverService,
    transfer: transferService
} = {}) {
    async function supplementPlayingSongDetail(songId, token, onDetail) {
        const controller = playbackService.beginMetadataRequest();
        let coverRequested = false;
        try {
            const detail = await songDetailsService.getSongDetail(songId, { signal: controller.signal, priority: 'normal' });
            if (controller.signal.aborted || !playbackService.isPlaybackActionCurrent(token)) return;
            if (!detail) return;
            onDetail(detail);
            prefetchService.applyNeteaseSongDetailToPlaylist(detail);
            domService.el.title.textContent = detail.name || domService.el.title.textContent;
            contentService.setMainMusicEntityLinks(detail);
            downloadService.updateSongDetail(songId, detail);
            const cover = toHttps(detail.album?.picUrl || detail.al?.picUrl || '');
            if (cover) {
                coverRequested = true;
                coversService.setMainCover(cover, { onLoad: () => {
                    if (!playbackService.isPlaybackActionCurrent(token)) return;
                    domService.el.img.style.opacity = 1;
                } });
            }
            metadataService.updateMediaSession();
            contentService.updateMusicMiniPlayer();
        } catch (error) {
            if (error?.name !== 'AbortError' && playbackService.isPlaybackActionCurrent(token)) debugService.log(`歌曲详情补全失败: ${error?.message || error}`, 'warn');
        } finally {
            if (playbackService.releaseMetadataRequest(controller) && !coverRequested
                && !controller.signal.aborted && playbackService.isPlaybackActionCurrent(token)) coversService.setMainCover();
        }
    }

    // 播放网易云歌曲
    async function playNeteaseSong(song, existingPlayToken = null) {
        // play token 防止旧的播放请求完成后覆盖新的播放
        if (existingPlayToken !== null && !playbackService.isPlaybackActionCurrent(existingPlayToken)) return;
        const myPlayToken = existingPlayToken === null ? playbackService.beginPlaybackAction() : existingPlayToken;
        const load = playbackService.getPlaybackLoad(myPlayToken);
        const unlockVersion = playbackService.transportVersion;
        playbackService.stopAudio(playbackService.playbackWantsPlay ? 'loading' : 'paused', { preserveLoad: true });
        analysisService.resetLoopAnalysisWorkerAudio();
        playbackService.resetPlaybackTimeline();
        loopService.resetLoopUI();
        metadataService.resetQuality();
        lyricsService.resetTrackLyrics();
        const audioUnlockPromise = playbackService.unlockAudioContext('netease-song');

        playbackService.setCurrentDownloadTrack(song, myPlayToken, true);

        const songId = song.id;
        const durationOf = info => Number(info?.time || song.dt || song.duration || song.durationMs || 0) / 1000;
        const preferStream = playbackService.playbackPreference === 'stream' && queueService.playMode !== 2;
        let songName = song.name;
        let artists = getNeteaseSongArtists(song).join(', ');
        let cover = toHttps(song.album?.picUrl || song.al?.picUrl || '');

        const recoveryBudget = prefetchService.beginOnlineTrack(songId);

        debugService.log(`正在播放：${songName} - ${artists}`);

        if (cover) {
            coversService.setMainCover(cover, { onLoad: () => {
                if (!playbackService.isPlaybackActionCurrent(myPlayToken)) return;
                domService.el.img.style.opacity = 1;
            } });
        } else {
            domService.el.img.style.opacity = 0;
            coversService.setMainCover('', { pending: true });
        }

        const audioUnlocked = await audioUnlockPromise;
        if (!playbackService.isPlaybackActionCurrent(myPlayToken)) return;
        if (!audioUnlocked && playbackService.playbackWantsPlay && playbackService.transportVersion === unlockVersion) {
            if (!cover) coversService.setMainCover();
            playbackService.setPlaybackStatus('error', { error: '浏览器阻止了音频播放' });
            playbackService.releasePlaybackLoad(load);
            return;
        }

        // 更新UI
        domService.el.title.textContent = songName;
        contentService.setMainMusicEntityLinks(song);
        lyricsService.showLyricStatus('获取音频...');
        const controller = playbackService.beginLoadRequest();
        const signal = controller.signal;
        const prefetchedLyric = lyricsService.takePrefetchedLyric(songId, { signal });
        if (!cover) supplementPlayingSongDetail(songId, myPlayToken, detail => { song = detail; });
        const startLyrics = (info, matchSource) => {
            void lyricsService.fetchLyricById(songId, { signal, prefetched: prefetchedLyric,
                matchSource,
                recording: info?.md5 || [info?.type, info?.size, info?.br],
                isCurrent: () => playbackService.isPlaybackActionCurrent(myPlayToken) })
                .catch(error => debugService.log(`歌词任务异常：${error?.message || error}`, 'error'));
        };

        const sourceGeneration = authService.authGeneration;
        const guard = (generation = sourceGeneration) => {
            playbackService.assertPlaybackActionCurrent(myPlayToken);
            if (signal.aborted) throw signal.reason || new DOMException('aborted', 'AbortError');
            if (generation !== authService.authGeneration) throw new Error('账号状态已改变，请重试');
        };

        async function refreshUrl(generation, level) {
            const cookie = authService.neteaseCookie;
            await resolverService.invalidateNeteaseResolvedAudioCache(songId, level, cookie);
            guard(generation);
            const fresh = await resolverService.resolveNeteaseAudioUrlWithTimeout(songId, cookie, level,
                { signal, useQueue: true, cacheScope: 'none' }, 0, resolverService.getNeteaseMatchStrategy(level));
            guard(generation);
            if (!fresh.candidates?.length) throw fresh.error || new Error('NO_URL_FROM_OFFICIAL');
            return fresh;
        }

        async function downloadComplete(resolved, generation = sourceGeneration, budget = recoveryBudget, retry = false) {
            guard(generation);
            const level = authService.neteaseQuality;
            const maxBytes = completeAudioLimit();
            if (retry) {
                budget.urlRefreshUsed = true;
                resolved = await refreshUrl(generation, level);
            }
            while (true) {
                guard(generation);
                checkAudioSize(resolved.audioInfo?.size, maxBytes);
                try {
                    const result = await transferService.fetchAudioDataWithFallback(resolved.candidates, { signal, maxBytes });
                    guard(generation);
                    if (result.tooLarge) checkAudioSize(result.byteLength, maxBytes);
                    return { ...resolved, ab: result.buffer, audioUrl: result.audioUrl };
                } catch (error) {
                    guard(generation);
                    if (!budget.urlRefreshUsed && [401, 403, 404, 410].includes(Number(error.status))) {
                        budget.urlRefreshUsed = true;
                        resolved = await refreshUrl(generation, level);
                    } else if (!budget.stallRecoveryUsed && error.code === 'AUDIO_STALLED') {
                        budget.stallRecoveryUsed = true;
                    } else throw error;
                }
            }
        }

        async function decodeComplete({ ab, audioUrl, audioInfo = {} }, promoting = false, generation = sourceGeneration) {
            guard(generation);
            const probe = createAudioQualityProbe(ab, audioUrl, audioInfo || {});
            const duration = (promoting && playbackService.playbackState.duration) || durationOf(audioInfo);
            const buffer = await playbackService.decodePlaybackLoad(load, ab, duration, probe, {
                promoting, checkSource: () => guard(generation)
            });
            guard(generation);
            return { generation, buffer, quality: describeDecodedQuality(probe, buffer, audioInfo) };
        }

        async function playComplete(input) {
            domService.el.bufferLine.style.setProperty('--buffered', '80%');
            const { buffer, quality } = await decodeComplete(input);
            playbackService.commitDecodedAudio(myPlayToken, buffer);
            metadataService.setDecodedQuality(quality);
            debugService.log(`音质：${quality.label}`, 'success');
            domService.el.bufferLine.style.setProperty('--buffered', '100%');
            const track = queueService.playlist[queueService.curIdx];
            if (track && !songDetailsService.isReady(track.songData)) track.songData = song;
            playlistViewService.refreshPlaylistItem(queueService.curIdx);
            playlistViewService.ensurePlaylistRenderedAndActive();
            loopService.loopAudioReady?.(input.audioInfo, input.matchSource);
            playbackService.finishPlaybackLoad(load);
            metadataService.updateMediaSession();
            startLyrics(input.audioInfo, input.matchSource);
            prefetchService.prewarmNextNeteaseSongUrl();
            prefetchService.prefetchUpcomingNeteaseDetails();
        }

        async function useStream(resolved, rawData = null, media = null) {
            let blob = rawData ? new Blob([rawData]) : null;
            rawData = null;
            let objectUrl = blob ? URL.createObjectURL(blob) : '';
            const releaseEncoded = () => {
                blob = null;
                if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = ''; }
            };
            let previousAttempt = null;
            const loadComplete = async ({ retry = false } = {}) => {
                // The playing stream may outlive its account; each promotion belongs to one generation.
                const generation = authService.authGeneration;
                const changed = generation !== sourceGeneration;
                guard(generation);
                if (blob && !changed) {
                    return decodeComplete({ ...resolved, ab: await blob.arrayBuffer(), audioUrl: resolved.candidates[0] }, true, generation);
                }
                // Only the first preparation shares recovery limits with preloading.
                const refresh = retry || changed || previousAttempt?.urlRefreshUsed;
                previousAttempt = previousAttempt ? { urlRefreshUsed: false, stallRecoveryUsed: false } : recoveryBudget;
                const input = await downloadComplete(resolved, generation, previousAttempt, refresh);
                return decodeComplete(input, true, generation);
            };
            const supplementStreamQuality = async () => {
                const audioUrl = resolved.candidates[0], info = resolved.audioInfo;
                const type = inferAudioTypeFromUrl(audioUrl, info?.type);
                if (!['flac', 'mp3'].includes(type) || type === 'mp3' && Number(info?.br) > 0 || playbackService.audioBuffer) return;
                const readRange = start => blob ? blob.slice(start, start + 4096).arrayBuffer()
                    : transferService.fetchAudioHeader(audioUrl, { signal, start });
                const streamInfo = type === 'mp3' ? await readMp3StreamInfo(readRange, { totalBytes: blob?.size || 0 })
                    : parseFlacStreamInfoFromBuffer(await readRange(0));
                guard();
                if (!streamInfo || resolved.candidates[0] !== audioUrl || playbackService.audioBuffer || !playbackService.isStreaming) return;
                metadataService.setStreamQuality(info, audioUrl, streamInfo);
            };
            await playbackService.prepareStream(load, {
                url: objectUrl || resolved.candidates[0], media, loadComplete, releaseEncoded,
                async lyricSampleSource(sampleSignal) {
                    guard();
                    if (blob) return { blob };
                    const sample = await resolverService.lyricSampleSource(songId, resolved, sampleSignal);
                    guard();
                    return sample;
                },
                peekEncoded() {
                    return blob && sourceGeneration === authService.authGeneration && !resolved.usedMatch
                        ? { blob, songId, md5: resolved.audioInfo?.md5, size: blob.size } : null;
                },
                dispose() { controller.abort(); releaseEncoded(); },
                onComplete(result) {
                    guard(result.generation);
                    metadataService.setDecodedQuality(result.quality);
                }
            });
            guard();
            if (!playbackService.audioBuffer) {
                metadataService.setStreamQuality(resolved.audioInfo, resolved.candidates[0]);
            }
            playbackService.finishPlaybackLoad(load);
            loopService.loopAudioReady?.(resolved.audioInfo, resolved.matchSource);
            metadataService.updateMediaSession();
            startLyrics(resolved.audioInfo, resolved.matchSource);
            prefetchService.prewarmNextNeteaseSongUrl();
            prefetchService.prefetchUpcomingNeteaseDetails();
            supplementStreamQuality().catch(() => {});
        }
        try {

            // 如果预取目标仍是当前歌曲，则复用完整音频或已预热的 URL。
            // 正式播放会接管同一个下载 Promise，不因短暂等待而取消它。
            let prewarmedResolved = null;
            let prewarmedMedia = null;
            try {
                const consumed = await prefetchService.takeNeteasePreload(songId, { signal, preferStream });
                if (!playbackService.isPlaybackActionCurrent(myPlayToken) || signal.aborted) return;
                prewarmedResolved = consumed?.resolved || null;
                prewarmedMedia = consumed?.media || null;
                if (consumed?.ab) {
                    if (preferStream) {
                        const { ab, ...resolved } = consumed;
                        if (!resolved.candidates?.length) resolved.candidates = [resolved.audioUrl];
                        await useStream(resolved, ab);
                        return;
                    }
                    lyricsService.showLyricStatus('使用预加载音频...');
                    await playComplete(consumed);
                    return;
                }
            } catch (e) {
                if (!playbackService.isPlaybackActionCurrent(myPlayToken) || signal.aborted) return;
                if (e.stale || e.message === 'stale') return;
                if (e.code === 'AUDIO_BUDGET') throw e;
                if (e.code === 'AUDIO_STALLED') recoveryBudget.stallRecoveryUsed = true;
                debugService.log('预取数据复用失败，回退正常加载：' + (e && e.message), 'warn');
                prefetchService.cancelNextPreload();
            }

            // 获取音频URL - 使用新版API指定音质，优先从缓存获取（短时缓存）
            if (playbackService._currentPlayActionToken !== myPlayToken) throw new Error('stale');

            const resolved = prewarmedResolved || await resolverService.resolveNeteaseAudioUrlWithTimeout(
                songId,
                authService.neteaseCookie,
                authService.neteaseQuality,
                { signal, useQueue: true },
                30_000,
                resolverService.getNeteaseMatchStrategy(authService.neteaseQuality)
            );
            if (playbackService._currentPlayActionToken !== myPlayToken) { controller.abort(); throw new Error('stale'); }

            if (resolved.trialOnly || resolved.needsUnblock) {
                debugService.log(resolved.trialOnly ? '官方接口只返回试听片段，尝试使用match接口获取完整音频...' : '官方接口无可播放链接，尝试使用match接口兜底...', 'info');
            }
            if (resolved.skippedTrial) {
                debugService.log('Match返回了疑似试听片段，已跳过并尝试其他音源', 'warn');
            }
            if (resolved.usedMatch) {
                debugService.log(`成功通过match接口获取完整音频链接${resolved.matchSource ? ` (${resolved.matchSource})` : ''}`, 'success');
            }

            const audioInfo = resolved.audioInfo || null;
            const audioCandidates = resolved.candidates || [];
            if (!audioInfo || !audioCandidates.length) {
                throw resolved.error || new Error('NO_URL_FROM_OFFICIAL');
            }
            if (preferStream) {
                await useStream(resolved, null, prewarmedMedia);
                return;
            }
            lyricsService.showLyricStatus('加载音频...');
            domService.el.bufferLine.style.setProperty('--buffered', '30%');
            await playComplete(await downloadComplete(resolved));
        } catch (e) {
            if (!playbackService.isPlaybackActionCurrent(myPlayToken)) return;
            if (e.message === 'stale' || (e.name === 'AbortError' && !e.timeout)) {
                // 过期或被取消，不记录为错误
                debugService.log('播放请求已取消或失效');
                return;
            }
            debugService.log('播放失败：' + e.message, 'error');
            const message = e.userMessage || (e.code === 'AUDIO_URL_UNAVAILABLE' ? '音源服务暂时不可用'
                : e.status === 429 ? '请求过于频繁，请稍后重试'
                : e.timeout || e.name === 'TimeoutError' ? '音源请求超时，请稍后重试'
                : e.name === 'SyntaxError' || e.status >= 500 ? '音源服务暂时不可用'
                : e.name === 'TypeError' && /fetch|network/i.test(e.message) ? '网络连接异常'
                : e.message || String(e));
            lyricsService.showLyricStatus(message);
            playbackService.setPlaybackStatus('error', { error: message });
        } finally {
            playbackService.releaseLoadRequest(controller);
            playbackService.releasePlaybackLoad(load);
        }
    }

    return {
        playNeteaseSong
    };
}
