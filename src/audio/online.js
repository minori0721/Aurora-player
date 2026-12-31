import { toHttps } from '../shared/text.js';
import { checkAudioSize, completeAudioLimit, createMediaTransport } from './media.js';
import { canRecover, createRecovery, downloadWithStandby } from './recovery.js';
import { actualLevel, audioDigest, cloudEvidence } from './resource.js';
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
        if (!playbackService.prepareTrackLoad(load)) return;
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
            playbackService.reportPlaybackFailure(myPlayToken, '浏览器阻止了音频播放');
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
        let lyricOptions;
        const startLyrics = (info, matchSource) => {
            const recording = info?.md5 || [info?.type, info?.size, info?.br];
            if (lyricOptions) {
                Object.assign(lyricOptions, { recording, matchSource });
                lyricsService.updateRecording?.(songId, recording, matchSource);
                return;
            }
            lyricOptions = { signal, prefetched: prefetchedLyric, matchSource, recording,
                isCurrent: () => playbackService.isPlaybackActionCurrent(myPlayToken) };
            void lyricsService.fetchLyricById(songId, lyricOptions)
                .catch(error => debugService.log(`歌词任务异常：${error?.message || error}`, 'error'));
        };

        const sourceGeneration = authService.authGeneration;
        const requestedLevel = authService.neteaseQuality;
        const feedback = queueService.playMode !== 2 ? resolverService.playbackHistory?.(songId, requestedLevel, preferStream) : null;
        const origin = info => resolverService.origin?.(songId, info, song) || cloudEvidence(info, song);
        function logVersion(resource, action) {
            const info = resource.audioInfo;
            const kind = origin(info);
            const label = resource.usedMatch ? '备用音源' : resource.guest ? '公开曲库'
                : kind === 'confirmed' ? '网易云(云盘)' : kind === 'possible' ? '网易云(关联云盘，来源未确认)' : '网易云';
            const details = [actualLevel(info) || '档位待确认', inferAudioTypeFromUrl(info.url, info.type)?.toUpperCase(),
                info.sr ? info.sr / 1000 + ' kHz' : info.br ? Math.round(info.br / 1000) + ' kbps' : '',
                info.size > 0 ? (info.size / 1048576).toFixed(1) + ' MiB' : ''];
            debugService.log(action + ' · ' + label + ' · 请求 ' + requestedLevel + ' · 实际 ' + details.filter(Boolean).join(' '));
        }
        const guard = (generation = sourceGeneration) => {
            playbackService.assertPlaybackActionCurrent(myPlayToken);
            if (signal.aborted) throw signal.reason || new DOMException('aborted', 'AbortError');
            if (generation !== authService.authGeneration) throw new Error('账号状态已改变，请重试');
        };

        async function refreshUrl(generation, level, previous, requestSignal) {
            if (previous.versionLevel && generation === sourceGeneration) {
                return resolverService.refreshVersion(songId, previous, requestSignal);
            }
            const cookie = authService.neteaseCookie;
            await resolverService.invalidateNeteaseResolvedAudioCache(songId, level, cookie);
            guard(generation);
            const fresh = await resolverService.resolveNeteaseAudioUrlWithTimeout(songId, cookie, level,
                { signal: requestSignal, useQueue: true, cacheScope: 'none' }, 0, resolverService.getNeteaseMatchStrategy(level));
            guard(generation);
            if (!fresh.candidates?.length) throw fresh.error || new Error('NO_URL_FROM_OFFICIAL');
            return fresh;
        }

        function recoveryFor(original) {
            return createRecovery({ original, signal, transfer: transferService, guard, log: debugService.log,
                canContinue: () => playbackService.playbackWantsPlay !== false && queueService.playMode !== 2 && !loopService.preparingLoop,
                duration: durationOf(original.audioInfo),
                lookup: (step, attemptSignal) => resolverService.alternativeAudio(songId, original, requestedLevel, step, attemptSignal) });
        }

        async function downloadComplete(resolved, generation = sourceGeneration, budget = recoveryBudget, retry = false,
            { signal: requestSignal = signal, onProgress, pinVersion = false } = {}) {
            guard(generation);
            const level = pinVersion && generation === sourceGeneration ? requestedLevel : authService.neteaseQuality;
            const maxBytes = completeAudioLimit();
            async function refresh() {
                budget.urlRefreshUsed = true;
                const fresh = await refreshUrl(generation, level, resolved, requestSignal);
                if (pinVersion) {
                    // A new URL for the same song need not point at the same recording.
                    const digest = audioDigest(resolved.audioInfo);
                    const same = digest ? digest === audioDigest(fresh.audioInfo)
                        : resolved.candidates[0] === fresh.candidates[0];
                    const duration = playbackService.playbackState.duration;
                    if (!same || duration && fresh.audioInfo.time && Math.abs(fresh.audioInfo.time / 1000 - duration) > 2) {
                        throw new Error('无法确认是当前音频版本，请重新播放后再试');
                    }
                }
                resolved = fresh;
            }
            if (retry) await refresh();
            while (true) {
                guard(generation);
                checkAudioSize(resolved.audioInfo?.size, maxBytes);
                try {
                    const result = await transferService.fetchAudioDataWithFallback(resolved.candidates, { signal: requestSignal, maxBytes, onProgress });
                    guard(generation);
                    if (result.tooLarge) checkAudioSize(result.byteLength, maxBytes);
                    return { ...resolved, ab: result.buffer, audioUrl: result.audioUrl };
                } catch (error) {
                    guard(generation);
                    if (requestSignal.aborted) throw error;
                    if (!budget.urlRefreshUsed && [401, 403, 404, 410].includes(Number(error.status))) {
                        await refresh();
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
            return { generation, buffer, audioInfo, quality: describeDecodedQuality(probe, buffer, audioInfo),
                measured: { ...(probe.mp3Info || probe.flacInfo), size: probe.byteLength } };
        }

        async function playComplete(resolved) {
            let input, decoded;
            try {
                input = resolved.ab ? resolved : await downloadComplete(resolved);
                domService.el.bufferLine.style.setProperty('--buffered', '80%');
                decoded = await decodeComplete(input);
            } catch (error) {
                guard();
                if (!canRecover(error) || !resolverService.alternativeAudio || queueService.playMode === 2
                    || input && error.code === 'AUDIO_BUDGET') throw error;
                const duration = durationOf(resolved.audioInfo);
                feedback?.failed(resolved);
                debugService.log('完整音频不可用，检查备用版本', 'warn');
                const recover = recoveryFor(resolved);
                while (!decoded) {
                    const next = await recover(async (candidate, attemptSignal) => {
                        checkAudioSize(candidate.audioInfo.size);
                        const file = await transferService.fetchAudioDataWithFallback(candidate.candidates, {
                            signal: attemptSignal, maxBytes: completeAudioLimit()
                        });
                        attemptSignal.throwIfAborted();
                        return file.tooLarge ? null : { ...candidate, ab: file.buffer, audioUrl: file.audioUrl };
                    });
                    if (!next) throw error;
                    input = next;
                    try {
                        const result = await decodeComplete(input);
                        if (!duration || Math.abs(result.buffer.duration - duration) <= 2) decoded = result;
                        else debugService.log('备用音频时长不符，已跳过', 'warn');
                    }
                    catch (decodeError) {
                        guard();
                        if (!canRecover(decodeError) || decodeError.code === 'AUDIO_BUDGET') throw decodeError;
                    }
                }
            }
            guard();
            const { buffer, quality } = decoded;
            playbackService.commitDecodedAudio(myPlayToken, buffer);
            feedback?.confirmed(input, buffer.duration, decoded.measured);
            metadataService.setDecodedQuality(quality, input.audioInfo);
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
            let recover;
            let confirmedDuration = 0, measured;
            const recoverStream = async (manual, probeSignal) => {
                guard();
                if (!resolverService.alternativeAudio) return null;
                if (!probeSignal) feedback?.failed(resolved);
                if (!recover || manual) recover = recoveryFor(resolved);
                return recover(async (next, attemptSignal) => {
                    const replacement = createMediaTransport(next.candidates[0], { waitForCanPlay: !!probeSignal });
                    try {
                        await transferService.awaitWithSignal(replacement.ready, attemptSignal);
                        guard();
                        const duration = durationOf(resolved.audioInfo);
                        if (duration && replacement.duration && Math.abs(replacement.duration - duration) > 2) {
                            replacement.dispose();
                            debugService.log('备用音频实际时长不符，已跳过', 'warn');
                            return null;
                        }
                        return { media: replacement, commit() {
                            if (probeSignal) feedback?.failed(resolved);
                            releaseEncoded();
                            resolved = next;
                            confirmedDuration = 0;
                            measured = null;
                            previousAttempt = null;
                            logVersion(next, '备用音频已就绪');
                            if (lyricOptions) {
                                metadataService.setStreamQuality(next.audioInfo, next.candidates[0]);
                                loopService.loopAudioReady?.(next.audioInfo, next.matchSource);
                                startLyrics(next.audioInfo, next.matchSource);
                                supplementStreamQuality().catch(() => {});
                            }
                        } };
                    } catch (error) {
                        replacement.dispose();
                        throw error;
                    }
                }, probeSignal);
            };
            const loadComplete = async ({ retry = false, canProbe, pinVersion = true } = {}) => {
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
                const decode = async input => {
                    const result = await decodeComplete(input, true, generation);
                    const duration = playbackService.playbackState.duration;
                    if (pinVersion && previousAttempt.urlRefreshUsed && duration && Math.abs(result.buffer.duration - duration) > 2) {
                        throw new Error('完整音频与当前版本时长不符，请重新播放后再试');
                    }
                    return result;
                };
                const eligible = () => canProbe() && !globalThis.document?.hidden && navigator.onLine !== false
                    && generation === authService.authGeneration && playbackService.playbackWantsPlay !== false
                    && queueService.playMode !== 2 && !loopService.preparingLoop && !loopService.loopState?.active;
                if (canProbe && !refresh && !recover && resolverService.alternativeAudio
                    && globalThis.AbortSignal?.any && eligible()) {
                    return downloadWithStandby({ signal, eligible, decode,
                        download: (child, onProgress) => downloadComplete(resolved, generation, previousAttempt, false,
                            { signal: child, onProgress, pinVersion }),
                        probe: child => recoverStream(false, child) });
                }
                return decode(await downloadComplete(resolved, generation, previousAttempt, refresh, { pinVersion }));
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
                // Header reads may finish before or after the first playback progress.
                measured = streamInfo;
                if (confirmedDuration && resolved.usedMatch) feedback?.confirmed(resolved, confirmedDuration, measured);
            };
            const prepared = await playbackService.prepareStream(load, {
                url: objectUrl || resolved.candidates[0], media, loadComplete, releaseEncoded,
                recoverStream,
                confirmed(duration) {
                    confirmedDuration = duration;
                    feedback?.confirmed(resolved, duration, measured);
                },
                skipComplete(error) {
                    if (resolved.audioInfo?.size > completeAudioLimit()) return '文件超过完整加载上限，跳过整曲加载';
                    if (!blob && inferAudioTypeFromUrl(resolved.candidates[0], resolved.audioInfo?.type) === 'flac'
                        && ['DEMUXER_ERROR_COULD_NOT_OPEN', 'DEMUXER_ERROR_COULD_NOT_PARSE'].includes(error.reason))
                        return '浏览器无法解析 FLAC，跳过重复加载';
                    return '';
                },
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
                    metadataService.setDecodedQuality(result.quality, result.audioInfo);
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
            if (prepared !== false) supplementStreamQuality().catch(() => {});
        }
        try {

            // 如果预取目标仍是当前歌曲，则复用完整音频或已预热的 URL。
            // 正式播放会接管同一个下载 Promise，不因短暂等待而取消它。
            let consumed;
            try {
                consumed = await prefetchService.takeNeteasePreload(songId, { signal, preferStream });
            } catch (e) {
                if (!playbackService.isPlaybackActionCurrent(myPlayToken) || signal.aborted) return;
                if (e.stale || e.message === 'stale') return;
                if (e.code === 'AUDIO_BUDGET') throw e;
                if (e.code === 'AUDIO_STALLED') recoveryBudget.stallRecoveryUsed = true;
                debugService.log('预取数据复用失败，回退正常加载：' + (e && e.message), 'warn');
                prefetchService.cancelNextPreload();
            }
            const prewarmedMedia = consumed?.media;
            try { guard(); }
            catch (error) { prewarmedMedia?.dispose(); throw error; }
            // Once adopted, a failed file shares the normal play action's recovery budget.
            if (consumed?.ab) {
                if (consumed.audioInfo) logVersion(consumed, '复用预加载');
                if (preferStream) {
                    const { ab, ...meta } = consumed;
                    if (!meta.candidates?.length) meta.candidates = [meta.audioUrl];
                    await useStream(meta, ab);
                } else {
                    lyricsService.showLyricStatus('使用预加载音频...');
                    await playComplete(consumed);
                }
                return;
            }

            // 获取音频URL - 使用新版API指定音质，优先从缓存获取（短时缓存）
            let resolved = consumed?.resolved || await resolverService.resolveNeteaseAudioUrlWithTimeout(
                songId,
                authService.neteaseCookie,
                authService.neteaseQuality,
                { signal, useQueue: true },
                30_000,
                resolverService.getNeteaseMatchStrategy(authService.neteaseQuality)
            );
            try { guard(); }
            catch (error) { prewarmedMedia?.dispose(); controller.abort(); throw error; }
            const replay = !prewarmedMedia && queueService.playMode !== 2 && feedback?.replay(resolved);
            if (replay) {
                resolved = replay;
                debugService.log('跳过刚刚失败的文件，复用已验证的备用版本');
            } else if (!prewarmedMedia && resolved.audioInfo && origin(resolved.audioInfo) === 'confirmed'
                && queueService.playMode !== 2) {
                if (globalThis.document?.hidden) {
                    resolved = resolverService.verifiedVersion?.(songId, resolved, requestedLevel, preferStream, true) || resolved;
                } else if (resolverService.preferRequestedLevel) {
                    resolved = await resolverService.preferRequestedLevel(songId, resolved, requestedLevel, signal, preferStream);
                }
                guard();
            }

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
            logVersion(resolved, '音频地址已获取');
            if (preferStream) {
                await useStream(resolved, null, prewarmedMedia);
                return;
            }
            lyricsService.showLyricStatus('加载音频...');
            domService.el.bufferLine.style.setProperty('--buffered', '30%');
            await playComplete(resolved);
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
            playbackService.reportPlaybackFailure(myPlayToken, message);
        } finally {
            playbackService.releaseLoadRequest(controller);
            playbackService.releasePlaybackLoad(load);
        }
    }

    return {
        playNeteaseSong
    };
}
