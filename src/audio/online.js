import { fmtTime, toHttps } from '../shared/text.js';
import { checkAudioSize, completeAudioLimit } from './media.js';
import { createAudioQualityProbe, describeAudioQualityFromBuffer, describeAudioQualityFromInfo, inferAudioTypeFromUrl, parseFlacStreamInfoFromBuffer } from './quality.js';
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
        const controller = new AbortController();
        let coverRequested = false;
        playbackService.playbackMetadataController?.abort();
        playbackService.playbackMetadataController = controller;
        try {
            const detail = await songDetailsService.getSongDetail(songId, { signal: controller.signal, priority: 'normal' });
            if (controller.signal.aborted || !playbackService.isPlaybackActionCurrent(token)) return;
            if (!detail) return;
            onDetail(detail);
            prefetchService.applyNeteaseSongDetailToPlaylist(detail);
            domService.el.title.textContent = detail.name || domService.el.title.textContent;
            contentService.setMainMusicEntityLinks(detail);
            if (downloadService._currentPlaying?.songId === songId) downloadService._currentPlaying.songData = detail;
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
            if (!coverRequested && !controller.signal.aborted && playbackService.isPlaybackActionCurrent(token)
                && playbackService.playbackMetadataController === controller) coversService.setMainCover();
            if (playbackService.playbackMetadataController === controller) playbackService.playbackMetadataController = null;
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
        playbackService.audioBuffer = null;
        playbackService.resetPlaybackTimeline();
        loopService.resetLoopUI();
        lyricsService.resetTrackLyrics();
        const audioUnlockPromise = playbackService.unlockAudioContext('netease-song');
        prefetchService.prefetchAttempted = false; // 确保新歌开始时，允许触发预加载

        playbackService.setCurrentDownloadTrack(song, myPlayToken, true);

        const songId = song.id;
        const durationOf = info => Number(info?.time || song.dt || song.duration || song.durationMs || 0) / 1000;
        const preferStream = playbackService.playbackPreference === 'stream' && queueService.playMode !== 2;
        let songName = song.name;
        let artists = getNeteaseSongArtists(song).join(', ');
        let cover = toHttps(song.album?.picUrl || song.al?.picUrl || '');

        // A prefetch for a different song must not keep competing with the
        // interactive playback request. The matching target is deliberately
        // preserved so this play action can take it over without a second GET.
        const preloadTrack = queueService.playlist[prefetchService.nextPreloadIndex];
        const preloadMatchesCurrent = prefetchService.isNextPreloadCompatible(queueService.playlist, prefetchService.nextPreloadIndex, preloadTrack)
            && prefetchService.nextPreloadSongId === Number(songId);
        if (!preloadMatchesCurrent && prefetchService.nextPreloadKind !== 'none') {
            prefetchService.cancelNextPreload({ resetAttempted: false, silent: true, resetDetails: false });
        }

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
        const controller = new AbortController();
        playbackService.currentAbortController = controller;
        const signal = controller.signal;
        const prefetchedLyric = lyricsService.takePrefetchedLyric(songId, { signal });
        if (!cover) supplementPlayingSongDetail(songId, myPlayToken, detail => { song = detail; });
        const recoveryBudget = preloadMatchesCurrent && prefetchService.nextPreloadRecoveryBudget
            ? prefetchService.nextPreloadRecoveryBudget : { urlRefreshUsed: false, stallRecoveryUsed: false };
        const startLyrics = () => {
            void lyricsService.fetchLyricById(songId, { signal, prefetched: prefetchedLyric,
                isCurrent: () => playbackService.isPlaybackActionCurrent(myPlayToken) })
                .catch(error => debugService.log(`歌词任务异常：${error?.message || error}`, 'error'));
        };

        const cookie = authService.neteaseCookie, generation = authService.authGeneration, level = authService.neteaseQuality;
        const guard = () => {
            playbackService.assertPlaybackActionCurrent(myPlayToken);
            if (signal.aborted) throw signal.reason || new DOMException('aborted', 'AbortError');
            if (generation !== authService.authGeneration || cookie !== authService.neteaseCookie) throw new Error('账号状态已改变，请重新播放');
        };

        async function refreshUrl() {
            await resolverService.invalidateNeteaseResolvedAudioCache(songId, level, cookie);
            guard();
            const fresh = await resolverService.resolveNeteaseAudioUrlWithTimeout(songId, cookie, level,
                { signal, useQueue: true, cacheScope: 'none' }, 0, resolverService.getNeteaseMatchStrategy(level));
            guard();
            if (!fresh.candidates?.length) throw fresh.error || new Error('NO_URL_FROM_OFFICIAL');
            return fresh;
        }

        async function downloadComplete(resolved, retry = false) {
            const maxBytes = completeAudioLimit();
            const budget = retry ? { urlRefreshUsed: true, stallRecoveryUsed: false } : recoveryBudget;
            if (retry) resolved = await refreshUrl();
            while (true) {
                guard();
                checkAudioSize(resolved.audioInfo?.size, maxBytes);
                try {
                    const result = await transferService.fetchAudioDataWithFallback(resolved.candidates, { signal, maxBytes });
                    guard();
                    if (result.tooLarge) checkAudioSize(result.byteLength, maxBytes);
                    return { ...resolved, ab: result.buffer, audioUrl: result.audioUrl };
                } catch (error) {
                    guard();
                    if (!budget.urlRefreshUsed && [401, 403, 404, 410].includes(Number(error.status))) {
                        budget.urlRefreshUsed = true;
                        resolved = await refreshUrl();
                    } else if (!budget.stallRecoveryUsed && error.code === 'AUDIO_STALLED') {
                        budget.stallRecoveryUsed = true;
                    } else throw error;
                }
            }
        }

        async function decodeComplete({ ab, audioUrl, audioInfo = {} }, promoting = false) {
            guard();
            const probe = createAudioQualityProbe(ab, audioUrl, audioInfo || {});
            const duration = (promoting && playbackService.playbackState.duration) || durationOf(audioInfo);
            const buffer = await playbackService.decodePlaybackLoad(load, ab, duration, probe, promoting);
            guard();
            return { buffer, quality: describeAudioQualityFromBuffer(ab, audioUrl, buffer, { ...audioInfo, _qualityProbe: probe }) };
        }

        async function playComplete(input) {
            domService.el.bufferLine.style.width = '80%';
            const { buffer, quality } = await decodeComplete(input);
            playbackService.audioBuffer = buffer;
            metadataService.currentAudioQuality = quality.label;
            lyricsService.setArtistTag('网易云', quality.label);
            debugService.log(`音质：${quality.label}`, 'success');
            domService.el.bufferLine.style.width = '100%';
            playbackService.playbackState.duration = buffer.duration;
            domService.el.totalTime.textContent = fmtTime(buffer.duration);
            const track = queueService.playlist[queueService.curIdx];
            if (track && !songDetailsService.isReady(track.songData)) track.songData = song;
            playlistViewService.refreshPlaylistItem(queueService.curIdx);
            playlistViewService.ensurePlaylistRenderedAndActive();
            playbackService.finishPlaybackLoad(load);
            metadataService.updateMediaSession();
            startLyrics();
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
            const loadComplete = async ({ retry = false } = {}) => {
                guard();
                const input = blob
                    ? { ...resolved, ab: await blob.arrayBuffer(), audioUrl: resolved.candidates[0] }
                    : await downloadComplete(resolved, retry);
                return decodeComplete(input, true);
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
                metadataService.currentAudioQuality = describeAudioQualityFromInfo(info, audioUrl, streamInfo).label;
                lyricsService.setArtistTag('网易云', metadataService.currentAudioQuality);
            };
            await playbackService.prepareStream(load, {
                url: objectUrl || resolved.candidates[0], media, loadComplete, releaseEncoded,
                peekEncoded() {
                    return blob && !resolved.usedMatch ? { blob, songId, md5: resolved.audioInfo?.md5, size: blob.size } : null;
                },
                dispose() { controller.abort(); releaseEncoded(); },
                onComplete(result) {
                    guard();
                    metadataService.currentAudioQuality = result.quality.label;
                    lyricsService.setArtistTag('网易云', metadataService.currentAudioQuality);
                }
            });
            guard();
            if (!playbackService.audioBuffer) {
                metadataService.currentAudioQuality = describeAudioQualityFromInfo(resolved.audioInfo, resolved.candidates[0]).label;
                lyricsService.setArtistTag('网易云', metadataService.currentAudioQuality);
            }
            playbackService.finishPlaybackLoad(load);
            metadataService.updateMediaSession();
            startLyrics();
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
                        await useStream({ ...consumed, candidates: consumed.candidates?.length ? consumed.candidates : [consumed.audioUrl] }, consumed.ab);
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
                cookie,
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
            domService.el.bufferLine.style.width = '30%';
            await playComplete(await downloadComplete(resolved));
        } catch (e) {
            if (!playbackService.isPlaybackActionCurrent(myPlayToken)) return;
            if (e.message === 'stale' || (e.name === 'AbortError' && !e.timeout)) {
                // 过期或被取消，不记录为错误
                debugService.log('播放请求已取消或失效');
                return;
            }
            debugService.log('播放失败：' + e.message, 'error');
            lyricsService.showLyricStatus(e?.message || String(e));
            playbackService.setPlaybackStatus('error', { error: e?.message || String(e) });
        } finally {
            if (playbackService.currentAbortController === controller) playbackService.currentAbortController = null;
            playbackService.releasePlaybackLoad(load);
        }
    }

    return {
        playNeteaseSong
    };
}
