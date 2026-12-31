// @ts-check
import { checkAudioSize, completeAudioLimit, createMediaTransport, pcmSizeEstimate, readAudioDuration, readPlaybackPreference } from './media.js';
import { createMediaSession } from './media-session.js';
import { savePreference } from '../storage/preferences.js';
import { canRecover } from './recovery.js';

/** @typedef {'idle' | 'loading' | 'playing' | 'paused' | 'error'} PlaybackStatus */
/** @param {Partial<Pick<import('../services.js').Services, 'analysis' | 'debug' | 'download' | 'loop' | 'lyrics' | 'listening' | 'prefetch' | 'queue' | 'playbackView'>>} services */
export function createPlayback({
    analysis: analysisService,
    debug: debugService,
    download: downloadService,
    loop: loopService,
    lyrics: lyricsService,
    listening,
    prefetch: prefetchService,
    queue: queueService,
    playbackView: view
} = {}) {
    let _currentPlayActionToken = 0;

    let _playActionTokenSeed = 0;

    const AudioContext = window.AudioContext || window.webkitAudioContext;

    let actx = new AudioContext();

    let audioBuffer = null, sourceNode = null, gainNode = actx.createGain(), analyser = actx.createAnalyser();
    let previewLoop = null;

    let lastAudioUnlockWarnAt = 0;

    function logAudioUnlockWarning(message) {
        const now = Date.now();
        if (now - lastAudioUnlockWarnAt < 2500) return;
        lastAudioUnlockWarnAt = now;
        debugService.log(message, 'warn');
    }

    function playSilentUnlockBuffer() {
        if (!actx || typeof actx.createBufferSource !== 'function') return;
        const buffer = actx.createBuffer(1, 1, actx.sampleRate || 44100);
        const source = actx.createBufferSource();
        source.buffer = buffer;
        source.connect(actx.destination);
        source.start(0);
        source.onended = () => {
            try { source.disconnect(); } catch (_) {}
        };
    }

    async function unlockAudioContext(reason = 'play') {
        if (!actx || actx.state === 'closed') return false;
        try { playSilentUnlockBuffer(); } catch (_) {}
        const running = () => actx.state === 'running';
        if (running()) return true;

        try {
            if (typeof actx.resume === 'function') await actx.resume();
            try { playSilentUnlockBuffer(); } catch (_) {}
            if (!running()) {
                logAudioUnlockWarning(`AudioContext 未启动(${reason})，iOS Safari 可能需要再点一次播放`);
            }
            return running();
        } catch (e) {
            logAudioUnlockWarning(`AudioContext 解锁失败(${reason}): ${e && e.message ? e.message : e}`);
            return false;
        }
    }

    let activePlaybackLoad = null;

    let playbackWantsPlay = false;

    let transportVersion = 0;

    let pendingTransportPlay = null;


    /** @type {Set<PlaybackStatus>} */
    const PLAYBACK_STATUSES = new Set(['idle', 'loading', 'playing', 'paused', 'error']);

    /** @type {{status: PlaybackStatus, startTime: number, pauseTime: number, isPlaying: boolean, duration: number, error: string}} */
    const playbackState = { status: 'idle', startTime: 0, pauseTime: 0, isPlaying: false, duration: 0, error: '' };

    const stateView = Object.freeze({
        get status() { return playbackState.status; },
        get isPlaying() { return playbackState.isPlaying; },
        get startTime() { return playbackState.startTime; },
        get pauseTime() { return playbackState.pauseTime; },
        get duration() { return playbackState.duration; },
        get error() { return playbackState.error; }
    });

    let currentAbortController = null;

    // 用于取消之前的网络请求
    let playbackMetadataController = null;

    let playbackPreference = readPlaybackPreference();
    let streamSession = null, onlineResource = null, completePreparation = null, completeActivation = null;

    function updateEngineLabel(message = '') {
        view.showEngine(message || (streamSession ? '流式播放' : audioBuffer ? '完整播放' : ''));
    }

    function disposeStream() {
        const session = streamSession;
        streamSession = null;
        session?.load.cancelProbe?.();
        if (session?.resumeOnline) window.removeEventListener?.('online', session.resumeOnline);
        session?.media.dispose();
        if (session) onlineResource?.releaseEncoded?.();
    }

    function releaseOnlineResource() {
        disposeStream();
        onlineResource?.dispose?.();
        onlineResource = null;
        completePreparation = null;
        completeActivation = null;
    }

    function assertPcmBudget(duration, channels = 2) {
        if (pcmSizeEstimate(duration, actx.sampleRate, channels) > completeAudioLimit() * 2) {
            throw Object.assign(new Error('完整解码预计占用过高，请选择较短的音频或使用流式播放'), { code: 'AUDIO_BUDGET' });
        }
    }

    // Native decoding cannot be aborted. Only the latest action may wait behind it.
    let decoding = false, resumeDecode = null;
    function wakePendingDecode() {
        resumeDecode?.();
        resumeDecode = null;
    }

    async function decodeCompleteData(data, duration, channels = 2) {
        checkAudioSize(data.byteLength);
        assertPcmBudget(duration, channels);
        decoding = true;
        try {
            return await actx.decodeAudioData(data);
        } finally {
            decoding = false;
            wakePendingDecode();
        }
    }

    function ensureCompleteAudio(reason = '精确播放', canProbe) {
        if (audioBuffer) return Promise.resolve(audioBuffer);
        if (completePreparation) return completePreparation;
        const resource = onlineResource, token = _currentPlayActionToken;
        if (!resource) return Promise.reject(new Error('没有可完整加载的音频'));
        updateEngineLabel(`准备完整音频 · ${reason}`);
        const work = Promise.resolve().then(() => {
            assertPlaybackActionCurrent(token);
            assertPcmBudget(playbackState.duration, 1);
            return resource.loadComplete({
                retry: !!streamSession?.failure, canProbe,
                pinVersion: !streamSession?.recovering || playbackState.duration > 0
            });
        }).then(result => {
            assertPlaybackActionCurrent(token);
            if (onlineResource !== resource) throw Object.assign(new Error('stale'), { stale: true });
            resource.onComplete?.(result);
            audioBuffer = result.buffer;
            return audioBuffer;
        }).finally(() => {
            if (completePreparation === work) { completePreparation = null; updateEngineLabel(); }
        });
        completePreparation = work;
        return work;
    }

    function switchToDecodedAudio() {
        disposeStream();
        setDuration(audioBuffer.duration);
        view.showBuffered(100);
    }

    function activateCompleteAudio(reason = '精确播放', offset = null, canProbe) {
        if (completeActivation) return completeActivation;
        const token = _currentPlayActionToken;
        const work = (async () => {
            await ensureCompleteAudio(reason, canProbe);
            assertPlaybackActionCurrent(token);
            const position = offset ?? (streamSession?.media.ended ? 0 : getCurrentTime());
            switchToDecodedAudio();
            playbackState.pauseTime = Math.min(position, audioBuffer.duration);
            updateEngineLabel();
            if (playbackWantsPlay) startAudio(playbackState.pauseTime);
            else setPlaybackStatus('paused');
        })().finally(() => { if (completeActivation === work) completeActivation = null; });
        completeActivation = work;
        return work;
    }

    async function prepareStream(load, options) {
        let media = options.media || createMediaTransport(options.url);
        const session = { media, load, token: load.token, recovering: false, fallbackUsed: false };
        streamSession = session;
        onlineResource = options;
        const current = () => streamSession === session && isPlaybackActionCurrent(load.token);
        const syncDuration = () => {
            if (!current() || !media.duration) return;
            setDuration(media.duration);
            mediaSession.sync();
        };
        const waitForNetwork = (error, manual) => {
            if (session.resumeOnline) return;
            session.resumeOnline = () => {
                window.removeEventListener('online', session.resumeOnline);
                session.resumeOnline = null;
                if (current() && playbackWantsPlay && navigator.onLine !== false) recover(error, manual);
            };
            window.addEventListener('online', session.resumeOnline);
        };
        const recover = async (error, manual = false) => {
            if (!current() || session.recovering || error?.name === 'AbortError') return;
            if (error?.name === 'NotAllowedError') {
                playbackWantsPlay = false;
                setPlaybackStatus('error', { error: '浏览器阻止了音频播放，请点击播放重试' });
                return;
            }
            session.pendingError = error;
            const offline = navigator.onLine === false;
            if (offline && !manual) {
                setPlaybackStatus(playbackWantsPlay ? 'loading' : 'paused');
                waitForNetwork(error, false);
                return;
            }
            if (!playbackWantsPlay) { setPlaybackStatus('paused'); return; }
            if (session.fallbackUsed && !manual) { setPlaybackStatus('error', { error: error.message }); return; }
            if (session.resumeOnline) {
                window.removeEventListener('online', session.resumeOnline);
                session.resumeOnline = null;
            }
            session.pendingError = null;
            session.fallbackUsed = true;
            playbackState.pauseTime = getCurrentTime();
            session.recovering = true;
            media.pause();
            setPlaybackStatus(playbackWantsPlay ? 'loading' : 'paused');
            const skip = !manual && !audioBuffer && !completePreparation
                && (session.triedComplete ? '已尝试完整加载，跳过重复请求' : options.skipComplete?.(error));
            debugService.log(manual ? '重新准备音频' : `流式播放失败: ${error.message}`, 'warn');
            try {
                if (skip) throw new Error(skip);
                session.triedComplete = true;
                const canProbe = !manual && options.recoverStream && canRecover(error)
                    ? () => current() && playbackWantsPlay && !loopStateRequiresPcm()
                        && !loopService.preparingLoop && !session.waitingForLoop
                    : undefined;
                await activateCompleteAudio('流式回退', null, canProbe);
            }
            catch (failure) {
                const standby = failure.standby;
                if (standby) failure = new Error('完整加载停滞');
                if (!current()) { standby?.media.dispose(); return; }
                debugService.log(standby ? '完整加载停滞，备用音频已就绪' : skip || `完整加载失败: ${failure.message}`, 'warn');
                const canSwap = () => current() && !audioBuffer && !completePreparation && !loopStateRequiresPcm()
                    && !loopService.preparingLoop && !session.waitingForLoop;
                if (options.recoverStream && canSwap() && playbackWantsPlay && canRecover(failure) && canRecover(error)) {
                    let next;
                    try {
                        next = standby || await options.recoverStream(manual);
                        if (next && canSwap()) {
                            next.media.connect(actx, gainNode);
                            const old = media;
                            media = session.media = next.media;
                            old.dispose();
                            session.failure = null;
                            session.recovering = session.fallbackUsed = false;
                            media.observe(observers);
                            syncDuration();
                            next.commit();
                            if (!playbackWantsPlay) { media.seek(playbackState.pauseTime); setPlaybackStatus('paused'); }
                            else if (!isPlaybackLoadCurrent(load)) startAudio(playbackState.pauseTime);
                            return;
                        }
                    } catch (replacementError) {
                        if (replacementError?.name !== 'AbortError') debugService.log('备用音频准备失败', 'warn');
                    } finally {
                        if (next && next.media !== media) next.media.dispose();
                    }
                    if (!current()) return;
                } else standby?.media.dispose();
                session.failure = failure;
                session.recovering = false;
                if (navigator.onLine === false && playbackWantsPlay) {
                    waitForNetwork(failure, true);
                    setPlaybackStatus('loading');
                } else if (!playbackWantsPlay) setPlaybackStatus('paused');
                else setPlaybackStatus('error', { error: failure.message });
            }
        };
        session.recover = recover;
        const observers = {
            confirmed() {
                if (current() && !session.recovering && !session.failure) options.confirmed?.(session.media.duration);
            },
            state(status) {
                if (!current() || session.recovering || !playbackWantsPlay) return;
                setPlaybackStatus(status);
            },
            paused() {
                if (!current() || !playbackWantsPlay || session.recovering || session.pendingError
                    || session.failure || queueService.playlistPendingAdvance) return;
                requestPlaybackPause();
            },
            duration: syncDuration,
            progress() {
                if (current() && playbackState.duration) view.showBuffered(Math.min(100, media.bufferedEnd() / playbackState.duration * 100));
            },
            seek() { if (current()) { playbackState.pauseTime = media.time; mediaSession.sync(); view.refreshPosition(); lyricsService.syncWordLyricPlayback(true); } },
            suspended: () => !playbackWantsPlay || actx.state !== 'running',
            error: recover,
            ended() {
                if (!current() || !playbackWantsPlay || session.recovering || session.failure || session.pendingError) return;
                listening?.end(playbackState.duration);
                playbackState.pauseTime = media.time;
                if (queueService.playMode === 2 || loopService.preparingLoop) {
                    setPlaybackStatus('loading');
                    if (queueService.playMode === 2) activateCompleteAudio('单曲无缝循环', 0).catch(recover);
                    else session.waitingForLoop = true;
                } else queueService.handleNext();
            }
        };
        media.observe(observers);
        try { await media.ready; }
        catch (error) {
            if (!current()) throw Object.assign(new Error('stale'), { stale: true });
            await recover(error);
            return !session.pendingError && !session.failure;
        }
        assertPlaybackActionCurrent(load.token);
        syncDuration();
        try { media.connect(actx, gainNode); } catch (error) { await recover(error); }
        updateEngineLabel();
        return !session.pendingError && !session.failure;
    }

    function seekAudio(offset) {
        const time = Math.max(0, Math.min(Number(offset) || 0, playbackState.duration));
        if (streamSession) streamSession.media.seek(time);
        playbackState.pauseTime = time;
        if (!streamSession && playbackState.isPlaying) startAudio(time);
        mediaSession.sync();
        view.refreshPosition();
        return time;
    }

    function beginPlaybackAction() {
        debugService.monitor?.mark('切歌');
        previewLoop = null;
        mediaSession.reset();
        releaseOnlineResource();
        wakePendingDecode();
        const previousLoad = activePlaybackLoad;
        activePlaybackLoad = null;
        previousLoad?.resume?.();
        previousLoad?.cancelProbe?.();
        currentAbortController?.abort();
        currentAbortController = null;
        playbackWantsPlay = true;
        transportVersion++;
        pendingTransportPlay = null;
        queueService.cancelPlaylistAdvance();
        analysisService.cancelPreviewTimer();
        view.cancelDrag();
        analysisService.cancelLoopAnalysisRun();
        lyricsService.cancelLocalLyricSession();
        downloadService.setCurrentTrack(null);
        playbackMetadataController?.abort();
        playbackMetadataController = null;
        _playActionTokenSeed = (_playActionTokenSeed || 0) + 1;
        _currentPlayActionToken = _playActionTokenSeed;
        return _currentPlayActionToken;
    }

    function setCurrentDownloadTrack(track, token, netease = !!track?.netease) {
        if (!track || !isPlaybackActionCurrent(token)) return;
        const songData = track.songData || (netease ? track : null);
        downloadService.setCurrentTrack({
            playToken: token,
            netease,
            songData,
            songId: track.songId || songData?.id || track.id || null,
            name: track.name || songData?.name || '',
        });
    }

    function invalidatePlaybackAction() {
        return beginPlaybackAction();
    }

    function isPlaybackActionCurrent(token, track = null) {
        return _currentPlayActionToken === token && (!track || queueService.playlist[queueService.curIdx] === track);
    }

    function assertPlaybackActionCurrent(token, track = null) {
        if (isPlaybackActionCurrent(token, track)) return;
        throw Object.assign(new Error('stale'), { stale: true });
    }

    function getPlaybackLoad(token, track = queueService.playlist[queueService.curIdx] || null) {
        if (activePlaybackLoad?.token === token) return activePlaybackLoad;
        const load = { token, track, queue: queueService.playlist, phase: 'loading', resume: null };
        activePlaybackLoad = load;
        return load;
    }

    function isPlaybackLoadCurrent(load) {
        return !!load && activePlaybackLoad === load && load.queue === queueService.playlist
            && isPlaybackActionCurrent(load.token, load.track);
    }

    /**
     * @param {ReturnType<typeof getPlaybackLoad>} load
     * @param {ArrayBuffer} data
     * @param {number} duration
     * @param {Partial<Record<'flacInfo' | 'wavInfo' | 'mp3Info', {duration?: number, channels?: number}>>} probe
     * @param {{promoting?: boolean, checkSource?: () => void}} options
     */
    async function decodePlaybackLoad(load, data, duration = 0, probe = {}, { promoting = false, checkSource } = {}) {
        checkAudioSize(data.byteLength);
        const info = probe.flacInfo || probe.wavInfo || probe.mp3Info;
        duration = info?.duration || duration;
        if (!(duration > 0)) {
            duration = await readAudioDuration(load.track?.file || new Blob([data]), load);
            assertPlaybackActionCurrent(load.token, load.track);
            if (!duration) throw Object.assign(new Error('无法确认音频时长，请检查文件或使用流式播放'), { code: 'AUDIO_BUDGET' });
        }
        for (;;) {
            assertPlaybackActionCurrent(load.token, load.track);
            checkSource?.();
            if (!promoting && !isPlaybackLoadCurrent(load)) throw Object.assign(new Error('stale'), { stale: true });
            if (!promoting && (!playbackWantsPlay || pendingTransportPlay)) {
                load.phase = 'ready';
                await new Promise(resolve => { load.resume = resolve; });
                load.resume = null;
            } else if (decoding) {
                await new Promise(resolve => { resumeDecode = resolve; });
            } else {
                load.phase = 'decoding';
                return decodeCompleteData(data, duration, info?.channels || 2);
            }
        }
    }

    function finishPlaybackLoad(load, offset = 0) {
        if (!isPlaybackLoadCurrent(load)) return;
        activePlaybackLoad = null;
        if (streamSession?.failure || streamSession?.pendingError || streamSession?.recovering || playbackState.isPlaying) return;
        if (playbackWantsPlay && !pendingTransportPlay) startAudio(offset);
        else setPlaybackStatus('paused');
    }

    // Only the current selection can take over the transport. A pause during
    // metadata loading must survive the handoff to the online loader.
    function prepareTrackLoad(load) {
        if (!isPlaybackLoadCurrent(load)) return false;
        stopAudio(playbackWantsPlay ? 'loading' : 'paused', { preserveLoad: true });
        return true;
    }

    function reportPlaybackFailure(token, message) {
        if (!isPlaybackActionCurrent(token) || playbackState.isPlaying) return;
        setPlaybackStatus('error', { error: message });
    }

    function endPageWait() {
        if (playbackState.status !== 'loading' || activePlaybackLoad || queueService.playlistPendingAdvance) return;
        stopAudio('paused', { preserveLoad: true });
    }

    function releasePlaybackLoad(load) {
        if (activePlaybackLoad !== load) return;
        activePlaybackLoad = null;
        load.resume?.();
        load.resume = null;
    }

    function requestPlaybackPause() {
        analysisService.cancelPreviewTimer();
        view.cancelDrag();
        queueService.pausePlaylistAdvance();
        if (playbackState.isPlaying || streamSession) playbackState.pauseTime = getCurrentTime();
        stopAudio('paused', { preserveLoad: true });
    }

    function canPausePlayback() {
        return playbackState.isPlaying || playbackWantsPlay
            && (playbackState.status === 'loading' && !streamSession?.pendingError || !!pendingTransportPlay);
    }

    function requestPlaybackPlay() {
        analysisService.cancelPreviewTimer();
        view.cancelDrag();
        if (canPausePlayback()) {
            return pendingTransportPlay || Promise.resolve(true);
        }
        if (queueService.resumePlaylistAdvance()) {
            const queue = queueService.playlist;
            playbackWantsPlay = true;
            const version = ++transportVersion;
            const token = _currentPlayActionToken;
            setPlaybackStatus('loading');
            // Unlock in the user gesture, even if the next metadata batch is still pending.
            const request = unlockAudioContext('playlist-resume').then(unlocked => {
                if (version !== transportVersion || !isPlaybackActionCurrent(token) || queue !== queueService.playlist) return false;
                if (!unlocked) {
                    requestPlaybackPause();
                    setPlaybackStatus('error', { error: '浏览器阻止了音频播放' });
                }
                return unlocked;
            }).finally(() => {
                if (pendingTransportPlay === request) {
                    pendingTransportPlay = null;
                    view.showTransport(canPausePlayback());
                }
            });
            pendingTransportPlay = request;
            queueService.settlePlaylistAdvance();
            return request;
        }
        const load = activePlaybackLoad;
        if (!load && !audioBuffer && !streamSession) {
            if (!queueService.playlist.length) return Promise.resolve(false);
            const index = queueService.curIdx >= 0 && queueService.curIdx < queueService.playlist.length ? queueService.curIdx : 0;
            return queueService.playTrackFromPlaylist(index);
        }
        playbackWantsPlay = true;
        const version = ++transportVersion;
        const token = _currentPlayActionToken;
        const queue = queueService.playlist, track = queueService.playlist[queueService.curIdx], buffer = audioBuffer;
        const guard = () => version === transportVersion && playbackWantsPlay
            && queue === queueService.playlist && track === queueService.playlist[queueService.curIdx] && isPlaybackActionCurrent(token)
            && (!!load || buffer === audioBuffer);
        const unlockPromise = unlockAudioContext('play-button');
        if (load || streamSession?.recovering) setPlaybackStatus('loading');
        const request = unlockPromise.then(unlocked => {
            if (!guard()) return false;
            if (!unlocked) {
                playbackWantsPlay = false;
                setPlaybackStatus('error', { error: '浏览器阻止了音频播放' });
                return false;
            }
            // An in-flight fallback owns the next start. Never replay its failed element.
            if (streamSession?.recovering) return true;
            if (isPlaybackLoadCurrent(load)) load.resume?.();
            else if (streamSession?.failure || streamSession?.pendingError) {
                const session = streamSession;
                return session.recover(session.failure || session.pendingError, true).then(() => isPlaybackActionCurrent(token)
                    && (!!audioBuffer || streamSession === session && !session.failure && !session.pendingError));
            } else if (audioBuffer || streamSession) startAudio(playbackState.pauseTime);
            return true;
        }).finally(() => {
            if (pendingTransportPlay === request) {
                pendingTransportPlay = null;
                if (isPlaybackLoadCurrent(load)) load.resume?.();
                else if (guard() && !streamSession?.recovering && !streamSession?.failure && (audioBuffer || streamSession) && !playbackState.isPlaying) startAudio(playbackState.pauseTime);
                view.showTransport(canPausePlayback());
            }
        });
        pendingTransportPlay = request;
        view.showTransport(canPausePlayback());
        return request;
    }

    function togglePlayback() {
        if (canPausePlayback()) {
            requestPlaybackPause();
        } else return requestPlaybackPlay();
    }

    function getActiveCustomLoop() {
        const duration = Number(audioBuffer?.duration || 0);
        const loop = previewLoop || loopService.loopState;
        const start = Number(loop.start);
        const end = Number(loop.end);
        if(!(previewLoop || loop.active) || !duration || !Number.isFinite(start) || !Number.isFinite(end)) return null;
        if(start < 0 || end <= start || end > duration) return null;
        return { start, end };
    }

    function normalizeAudioOffset(offset, customLoop, isSingleTrackLooping) {
        const duration = Number(audioBuffer?.duration || 0);
        let normalized = Number(offset);
        if(!Number.isFinite(normalized)) normalized = 0;
        normalized = Math.max(0, normalized);

        if(customLoop && normalized >= customLoop.end) {
            const loopDuration = customLoop.end - customLoop.start;
            normalized = customLoop.start + ((normalized - customLoop.start) % loopDuration + loopDuration) % loopDuration;
        } else if(isSingleTrackLooping && duration > 0) {
            normalized %= duration;
        }

        return Math.min(normalized, duration);
    }

    function startLoopPreview(start, end) {
        if (!audioBuffer || !Number.isFinite(start) || !Number.isFinite(end)
            || start < 0 || end <= start || end > audioBuffer.duration) return false;
        return startAudio(end - Math.min(1.5, (end - start) / 2), { start, end });
    }

    function cancelLoopPreview() {
        if (!previewLoop) return;
        const position = getCurrentTime();
        previewLoop = null;
        if (playbackState.isPlaying) startAudio(position);
    }

    function releaseSource() {
        const source = sourceNode;
        if (!source) return;
        sourceNode = null;
        source.onended = null;
        // An already stopped node must not prevent disconnect or block the next transport action.
        try { source.stop(); } catch { /* Already inactive. */ }
        try { source.disconnect(); } catch { /* Already detached. */ }
    }

    function startAudio(offset, temporaryLoop = null, preview = false) {
        previewLoop = temporaryLoop;
        if (streamSession && !loopStateRequiresPcm()) {
            const session = streamSession;
            const version = ++transportVersion;
            playbackWantsPlay = true;
            playbackState.pauseTime = Number(offset) || 0;
            setPlaybackStatus('loading');
            if (session.pendingError) { session.recover(session.pendingError); return true; }
            session.media.play(offset, () => streamSession === session && transportVersion === version && playbackWantsPlay).catch(error => {
                if (streamSession === session && transportVersion === version) session.recover(error);
            });
            return true;
        }
        if (streamSession && !audioBuffer) {
            playbackWantsPlay = true;
            seekAudio(offset);
            activateCompleteAudio('精确循环').catch(error => {
                if (!error.stale && error.name !== 'AbortError') debugService.log(error.message, 'error');
            });
            return true;
        }
        if (!audioBuffer || !Number.isFinite(audioBuffer.duration) || audioBuffer.duration <= 0) {
            setPlaybackStatus('error', { error: '没有可播放的音频数据' });
            return false;
        }
        if (streamSession) switchToDecodedAudio();
        playbackWantsPlay = true;
        transportVersion++;
        pendingTransportPlay = null;
        releaseSource();
        sourceNode = actx.createBufferSource();
        sourceNode.buffer = audioBuffer;
        sourceNode.connect(gainNode);

        const customLoop = getActiveCustomLoop();
        const isCustomLooping = !!customLoop;
        const isSingleTrackLooping = !isCustomLooping && queueService.playMode === 2 && audioBuffer.duration > 0;
        const isLooping = isCustomLooping || isSingleTrackLooping;
        const startOffset = normalizeAudioOffset(offset, customLoop, isSingleTrackLooping);

        if(isLooping) {
            sourceNode.loop = true;
            sourceNode.loopStart = isCustomLooping ? customLoop.start : 0;
            sourceNode.loopEnd = isCustomLooping ? customLoop.end : audioBuffer.duration;
            if (!previewLoop) view.showLoop(isCustomLooping);
        } else {
            sourceNode.loop = false;
            view.showLoop(false);
        }
        sourceNode.start(0, startOffset);
        const startedSource = sourceNode;
        playbackState.startTime = actx.currentTime - startOffset;
        playbackState.pauseTime = startOffset;
        setPlaybackStatus('playing', { preview: preview || !!previewLoop });
        updateEngineLabel();

        if (actx.state !== 'running') {
            unlockAudioContext('start-audio').then(unlocked => {
                if (unlocked || sourceNode !== startedSource || !playbackState.isPlaying) return;
                releaseSource();
                setPlaybackStatus('error', { error: '浏览器阻止了音频播放' });
                logAudioUnlockWarning('音频被浏览器拦截了，请再点一次播放按钮');
            });
        }

        // 使用闭包保存循环状态，避免后续状态变化影响判断
        const wasCustomLooping = isCustomLooping;
        const wasSingleTrackLooping = isSingleTrackLooping;
        const wasPreviewLooping = !!previewLoop;
        sourceNode.onended = () => {
            if (wasPreviewLooping) {
                if (sourceNode === startedSource && playbackState.isPlaying) {
                    playbackState.pauseTime = getCurrentTime();
                    stopAudio('paused');
                }
                return;
            }
            // 如果是循环模式，onended 不应该触发切歌
            // 但某些浏览器可能在精度问题下意外触发，这里重新启动循环
            if(wasCustomLooping && loopService.loopState.active && playbackState.isPlaying) {
                debugService.log("自定义循环中断，正在重新播放…", 'warn');
                startAudio(loopService.loopState.start);
                return;
            }
            if(wasSingleTrackLooping && queueService.playMode === 2 && playbackState.isPlaying) {
                debugService.log("单曲循环中断，正在重新播放…", 'warn');
                startAudio(0);
                return;
            }
            // 非循环模式下，检查是否真的播放完了
            if(playbackState.isPlaying && (getCurrentTime() >= playbackState.duration - 0.5)) {
                listening?.end(playbackState.duration);
                queueService.handleNext();
            }
        };
        return true;
    }

    /** @param {PlaybackStatus} nextStatus */
    function stopAudio(nextStatus = 'paused', { preserveLoad = false } = {}) {
        previewLoop = null;
        if (nextStatus === 'paused') {
            playbackWantsPlay = false;
            transportVersion++;
            pendingTransportPlay = null;
        }
        releaseSource();
        streamSession?.media.pause();
        setPlaybackStatus(nextStatus);
        // 取消当前的网络请求
        if(currentAbortController && !preserveLoad) {
            currentAbortController.abort();
            currentAbortController = null;
        }
    }

    function getCurrentTime() {
        if (streamSession && !streamSession.recovering) return streamSession.media.time;
        if(!playbackState.isPlaying) return playbackState.pauseTime;
        let t = actx.currentTime - playbackState.startTime;
        const customLoop = getActiveCustomLoop();
        if(customLoop && sourceNode?.loop && t >= customLoop.end) { const dur = customLoop.end - customLoop.start; t = customLoop.start + (t - customLoop.end) % dur; }
        else if(!customLoop && queueService.playMode === 2 && sourceNode?.loop && playbackState.duration > 0 && t >= playbackState.duration) t %= playbackState.duration;
        else if (t > playbackState.duration) t = playbackState.duration;
        return t;
    }

    function loopStateRequiresPcm() { return !!previewLoop || queueService.playMode === 2 || loopService.loopState.active; }

    /** @param {PlaybackStatus} status */
    function setPlaybackStatus(status, options = {}) {
        if (!PLAYBACK_STATUSES.has(status)) throw new TypeError(`Invalid playback status: ${String(status)}`);
        const nextStatus = status;
        playbackState.status = nextStatus;
        playbackState.isPlaying = nextStatus === 'playing';
        listening?.sync(_currentPlayActionToken, playbackState.isPlaying && !options.preview);
        playbackState.error = nextStatus === 'error' ? String(options.error || '') : '';
        mediaSession.sync();
        prefetchService.syncBackgroundPrefetch();
        view.showStatus(nextStatus, canPausePlayback());
        return nextStatus;
    }

    function setDuration(duration) {
        playbackState.duration = duration;
        view.showDuration(duration);
    }

    function commitDecodedAudio(token, buffer) {
        assertPlaybackActionCurrent(token);
        audioBuffer = buffer;
        setDuration(buffer.duration);
    }

    function resetPlaybackTimeline() {
        audioBuffer = null;
        playbackState.startTime = 0;
        playbackState.pauseTime = 0;
        playbackState.duration = 0;
        view.resetTimeline();
        mediaSession.sync();
        updateEngineLabel();
    }

    const mediaSession = createMediaSession({
        readState: () => ({ status: playbackState.status, hasAudio: !!audioBuffer || !!streamSession,
            duration: playbackState.duration, position: getCurrentTime(), running: actx.state === 'running' }),
        seekTo: seekAudio,
        play: requestPlaybackPlay,
        pause: requestPlaybackPause,
        previous: view.previous,
        next: view.next
    });

    let initialized = false;
    return {
        get _currentPlayActionToken() { return _currentPlayActionToken; },
        get listeningTime() { return actx.currentTime; },
        get audioBuffer() { return audioBuffer; },
        commitDecodedAudio,
        get sourceNode() { return sourceNode; },
        get isStreaming() { return !!streamSession; },
        resumeAfterLoopCancellation(token) {
            const session = streamSession;
            if (!session?.waitingForLoop || session.token !== token || loopService.preparingLoop) return;
            session.waitingForLoop = false;
            if (playbackWantsPlay && session.media.ended && queueService.playMode !== 2) queueService.handleNext();
        },
        get canWarmNextStream() { return !streamSession || streamSession.media.bufferedEnd() >= Math.min(playbackState.duration, getCurrentTime() + 5); },
        get hasAudio() { return !!audioBuffer || !!streamSession; },
        get playbackPreference() { return playbackPreference; },
        get preparingCompleteAudio() { return !!completePreparation; },
        getEncodedAudioForCloud(identity) {
            const encoded = onlineResource?.peekEncoded?.();
            return encoded && Number(encoded.songId) === Number(identity.songId)
                && /^[a-f\d]{32}$/i.test(identity.md5 || '') && encoded.md5 === identity.md5
                && Number(identity.size) > 0 && encoded.size === Number(identity.size) ? encoded.blob : null;
        },
        prepareStream,
        ensureCompleteAudio,
        activateCompleteAudio,
        assertPcmBudget,
        seekAudio,
        get gainNode() { return gainNode; },
        get lyricSampleSource() { return streamSession && onlineResource?.lyricSampleSource; },
        get streamSource() { return streamSession?.media.analysisSource; },
        get analyser() { return analyser; },
        unlockAudioContext,
        get playbackWantsPlay() { return playbackWantsPlay; },
        get transportVersion() { return transportVersion; },
        playbackState: stateView,
        get audioContextRunning() { return actx.state === 'running'; },
        cancelAccountLoad() {
            if (!currentAbortController) return;
            currentAbortController.abort();
            currentAbortController = null;
            activePlaybackLoad?.resume?.();
            wakePendingDecode();
            if (playbackState.status === 'loading') setPlaybackStatus('paused');
        },
        beginLoadRequest() {
            currentAbortController?.abort();
            return currentAbortController = new AbortController();
        },
        releaseLoadRequest(controller) {
            if (currentAbortController === controller) currentAbortController = null;
        },
        beginMetadataRequest() {
            playbackMetadataController?.abort();
            return playbackMetadataController = new AbortController();
        },
        releaseMetadataRequest(controller) {
            if (playbackMetadataController !== controller) return false;
            playbackMetadataController = null;
            return true;
        },
        beginPlaybackAction,
        setCurrentDownloadTrack,
        invalidatePlaybackAction,
        isPlaybackActionCurrent,
        assertPlaybackActionCurrent,
        getPlaybackLoad,
        decodePlaybackLoad,
        finishPlaybackLoad,
        releasePlaybackLoad,
        requestPlaybackPause,
        requestPlaybackPlay,
        togglePlayback,
        getActiveCustomLoop,
        startAudio,
        stopAudio() { stopAudio(); },
        prepareTrackLoad,
        reportPlaybackFailure,
        waitForNextPage() { if (queueService.playlistPendingAdvance) stopAudio('loading'); },
        endPageWait,
        finishQueue() { stopAudio('idle'); },
        queueReady() {
            if (!playbackState.isPlaying && !activePlaybackLoad) setPlaybackStatus('idle');
        },
        getCurrentTime,
        startLoopPreview,
        cancelLoopPreview,
        resetPlaybackTimeline,
        initialize() {
            if (initialized) return;
            initialized = true;
            mediaSession.initialize();
            view.bindMode(playbackPreference, mode => {
                playbackPreference = mode === 'stream' ? 'stream' : 'complete';
                savePreference('aurora_playback_mode', playbackPreference);
                prefetchService.syncBackgroundPrefetch();
                debugService.log(`后续在线播放: ${playbackPreference === 'stream' ? '流式优先' : '完整加载'}`);
            });
            actx.addEventListener?.('statechange', () => {
                mediaSession.sync();
                prefetchService.syncBackgroundPrefetch();
                lyricsService.syncWordLyricPlayback();
                view.refreshPosition();
            });
            gainNode.connect(analyser);

            analyser.connect(actx.destination);

            analyser.fftSize = 512;
        }
    };
}
