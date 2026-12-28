import { createLoopPresets } from './loop-presets.js';

export function createLoop({
    analysis,
    cache,
    debug: debugService,
    dom: domService,
    lyrics: lyricsService,
    playback: playbackService,
    prefetch: prefetchService,
    playlistView: playlistViewService,
    queue: queueService
} = {}) {
    const loopEditVersions = new WeakMap();

    let presets;
    let loopState = { active: false, start: 0, end: 0, source: null };
    let preparingLoop = false, pendingLoopVersion = 0;
    let preciseInputs = null;
    let configuredInputToken = null;

    function writeLoopInputs(start, end) {
        const startText = start.toFixed(3), endText = end.toFixed(3);
        domService.el.loopStart.value = startText;
        domService.el.loopEnd.value = endText;
        preciseInputs = { token: playbackService._currentPlayActionToken,
            start: { value: start, text: startText, edited: false },
            end: { value: end, text: endText, edited: false } };
    }

    function readLoopInput(point) {
        const control = point === 'start' ? domService.el.loopStart : domService.el.loopEnd;
        const saved = preciseInputs?.[point];
        // Rounded display text is not a replacement for an untouched sample-accurate endpoint.
        if (saved && preciseInputs.token === playbackService._currentPlayActionToken
            && !saved.edited && control.value === saved.text) return saved.value;
        return parseFloat(control.value);
    }

    function markLoopInputEdit(point) {
        if (preciseInputs) preciseInputs[point].edited = true;
        configuredInputToken = playbackService._currentPlayActionToken;
        markLoopUserEdit();
        presets?.refresh();
    }

    function inputRange() {
        const start = readLoopInput('start'), end = readLoopInput('end');
        return validLoopRange(start, end) ? { start, end } : null;
    }

    function selectLoopTrack(track, idle = false) {
        resetLoopUI();
        domService.el.loopStart.value = domService.el.loopEnd.value = '0';
        return presets?.select(track, idle);
    }

    function validLoopRange(start, end) {
        const duration = Number(playbackService.audioBuffer?.duration || playbackService.playbackState.duration || 0);
        return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start && (!duration || end <= duration);
    }

    function getLoopConfiguration() {
        const token = playbackService._currentPlayActionToken;
        if (loopState.active) return { ...loopState };
        if (preciseInputs?.token === token || configuredInputToken === token) {
            const start = readLoopInput('start'), end = readLoopInput('end');
            if (validLoopRange(start, end)) return { active: false, start, end, source: loopState.source || 'manual' };
        }
        const track = queueService.playlist[queueService.curIdx];
        if (track?.sliStatus === 'valid') {
            const resolved = resolveTrackSliLoop(track);
            if (resolved.status === 'valid') return { active: false, start: resolved.start, end: resolved.end, source: 'sli' };
        }
        return null;
    }

    function restoreLoopConfiguration(configuration) {
        if (configuration && !validLoopRange(configuration.start, configuration.end)) return false;
        if (configuration?.active) return applyLoop(configuration.start, configuration.end, configuration.source);
        markLoopUserEdit();
        const currentTime = playbackService.getCurrentTime(), wasActive = !!playbackService.getActiveCustomLoop();
        resetLoopUI();
        writeLoopInputs(configuration?.start || 0, configuration?.end || 0);
        loopState = { active: false, start: configuration?.start || 0, end: configuration?.end || 0, source: configuration?.source || null };
        presets?.remember(configuration);
        presets?.refresh();
        if (wasActive && playbackService.playbackState.isPlaying) playbackService.startAudio(currentTime);
        prefetchService.prewarmNextNeteaseSongUrl();
        prefetchService.prefetchUpcomingNeteaseDetails();
        return true;
    }

    function getLoopEditVersion(track) {
        return track ? loopEditVersions.get(track) || 0 : 0;
    }

    function markLoopUserEdit() {
        if (preparingLoop) {
            domService.el.loopMsg.textContent = '';
            const token = playbackService._currentPlayActionToken;
            // A replacement loop may start in this same edit.
            Promise.resolve().then(() => playbackService.resumeAfterLoopCancellation(token));
        }
        pendingLoopVersion++;
        preparingLoop = false;
        const track = queueService.playlist[queueService.curIdx];
        if (track) loopEditVersions.set(track, getLoopEditVersion(track) + 1);
    }

    function resolveTrackSliLoop(track) {
        if (!track?.sliData || track.sliData.status !== 'valid') return { status: 'invalid', error: track?.sliMessage || 'SLI 未正确解析' };
        const rate = Number.parseInt(domService.el.baseRateInput.value, 10) || 44100;
        if (!Number.isFinite(rate) || rate <= 0) return { status: 'invalid', error: 'Base Rate 必须大于 0' };
        const start = track.sliData.toSamples / rate;
        let end = track.sliData.fromSamples / rate;
        const duration = Number(playbackService.audioBuffer?.duration || playbackService.playbackState.duration || 0);
        if (!(start >= 0 && end > start)) return { status: 'invalid', error: '循环区间无效' };
        if (duration > 0 && end > duration) {
            const tolerance = (1 / rate) + 1e-9;
            if (end - duration <= tolerance) end = duration;
            else return { status: 'invalid', error: `循环终点 ${end.toFixed(3)}s 超过音频时长 ${duration.toFixed(3)}s` };
        }
        return { status: 'valid', start, end, rate };
    }

    function applySliLoopForTrack(track, playToken = null) {
        if (playToken !== null && !playbackService.isPlaybackActionCurrent(playToken, track)) return false;
        if (!track || queueService.playlist[queueService.curIdx] !== track || track.sliStatus !== 'valid') {
            if (track?.sliStatus === 'invalid') domService.el.loopMsg.textContent = track.sliMessage || 'SLI 无效';
            return false;
        }
        const resolved = resolveTrackSliLoop(track);
        if (resolved.status !== 'valid') {
            track.sliRuntimeError = resolved.error;
            domService.el.loopMsg.textContent = resolved.error;
            debugService.log(`SLI 无效: ${track.sliAsset?.relativePath || track.name} (${resolved.error})`, 'error');
            playlistViewService.refreshPlaylistItem(queueService.curIdx);
            return false;
        }
        track.sliRuntimeError = '';
        if (loopState.active && loopState.source === 'sli'
            && loopState.start === resolved.start && loopState.end === resolved.end) {
            domService.el.loopMsg.textContent = 'SLI Loaded';
            return true;
        }
        if (applyLoop(resolved.start, resolved.end, 'sli')) {
            domService.el.loopMsg.textContent = 'SLI Loaded';
            return true;
        }
        return false;
    }

    function syncCurrentTrackCompanions(track, changes = { sliChanged: true, lrcChanged: true }, token = playbackService._currentPlayActionToken) {
        if (!track || !playbackService.isPlaybackActionCurrent(token, track)) return;
        if (changes.sliChanged && playbackService.audioBuffer) {
            if (track.sliStatus === 'valid') {
                applySliLoopForTrack(track, token);
            } else if (loopState.active && loopState.source === 'sli') {
                const currentTime = playbackService.getCurrentTime();
                const wasPlaying = playbackService.playbackState.isPlaying;
                resetLoopUI();
                if (wasPlaying) playbackService.startAudio(currentTime);
            }
        }
        const session = lyricsService.localLyricSession;
        if (!changes.lrcChanged || session?.track !== track || !lyricsService.isLocalLyricSessionCurrent(session)) return;
        if (track.lrcFile) lyricsService.readLrcFile(track.lrcFile, session.isCurrent, session);
        else {
            session.lrcVersion++;
            session.lrcFile = null;
            session.lrcPending = false;
            if (session.source === 'lrc') {
                session.source = null;
                lyricsService.showLyricStatus('暂无歌词');
            }
            lyricsService.updateLocalLyrics(session);
        }
    }

    function applyLoop(s, e, source = 'manual') {
        if (source !== 'sli') markLoopUserEdit();
        const currentTime = playbackService.getCurrentTime();
        const previousLoop = playbackService.getActiveCustomLoop();
        const isValid = validLoopRange(s, e);
        if(!isValid) {
            preciseInputs = null;
            loopState = { active: false, start: Number(s) || 0, end: Number(e) || 0, source: null };
            domService.el.loopEnable.checked = false;
            domService.el.loopMsg.textContent = '循环区间无效';
            presets?.refresh();
            updateLoopMarkers();
            if(previousLoop && playbackService.playbackState.isPlaying) playbackService.startAudio(currentTime);
            prefetchService.prefetchUpcomingNeteaseDetails();
            return false;
        }
        if (playbackService.isStreaming && !playbackService.audioBuffer) {
            const version = pendingLoopVersion, token = playbackService._currentPlayActionToken;
            preparingLoop = true;
            domService.el.loopEnable.checked = false;
            domService.el.loopMsg.textContent = '正在准备完整音频…';
            playbackService.ensureCompleteAudio('自定义循环').then(() => {
                if (version !== pendingLoopVersion || !playbackService.isPlaybackActionCurrent(token)) return;
                preparingLoop = false;
                applyLoop(s, e, source);
                if (playbackService.playbackWantsPlay && !playbackService.playbackState.isPlaying) playbackService.startAudio(s);
            }).catch(error => {
                if (version !== pendingLoopVersion || !playbackService.isPlaybackActionCurrent(token)) return;
                preparingLoop = false;
                domService.el.loopMsg.textContent = error.message;
                playbackService.resumeAfterLoopCancellation(token);
            });
            return false;
        }
        writeLoopInputs(s, e);
        domService.el.loopEnable.checked = true; loopState = { active: true, start: s, end: e, source };
        if (source !== 'sli') presets?.remember(loopState);
        presets?.refresh();
        domService.el.loopMsg.textContent = '';
        updateLoopMarkers();
        if(playbackService.playbackState.isPlaying) playbackService.startAudio(currentTime);
        prefetchService.prefetchUpcomingNeteaseDetails();
        return true;
    }

    const setLoopPoint = function(t) {
        const now = playbackService.getCurrentTime();
        if (preciseInputs) preciseInputs[t === 'a' ? 'start' : 'end'].edited = true;
        configuredInputToken = playbackService._currentPlayActionToken;
        if(t==='a') domService.el.loopStart.value=now.toFixed(3); else domService.el.loopEnd.value=now.toFixed(3);
        domService.el.loopEnable.checked = true; domService.el.loopEnable.dispatchEvent(new Event('change'));
    };

    function resetLoopUI() { pendingLoopVersion++; preparingLoop=false; preciseInputs=null; configuredInputToken=null; loopState.active=false; loopState.source=null; domService.el.loopEnable.checked=false; domService.el.loopMsg.textContent=''; updateLoopMarkers(); }

    function updateLoopMarkers() {
        if(!loopState.active) { domService.el.markerA.style.display='none'; domService.el.markerB.style.display='none'; document.getElementById('loop-status').style.display='none'; return; }
        const d = playbackService.audioBuffer?.duration || playbackService.playbackState.duration || 1;
        domService.el.markerA.style.left = (loopState.start/d)*100+'%'; domService.el.markerB.style.left = (loopState.end/d)*100+'%';
        domService.el.markerA.style.display='block'; domService.el.markerB.style.display='block'; document.getElementById('loop-status').style.display='inline';
    }

    let initialized = false;
    return {
        setLoopPoint,
        get loopState() { return loopState; },
        get preparingLoop() { return preparingLoop; },
        getLoopEditVersion,
        getLoopConfiguration,
        restoreLoopConfiguration,
        applySliLoopForTrack,
        syncCurrentTrackCompanions,
        applyLoop,
        resetLoopUI,
        selectLoopTrack,
        loopAudioReady: (info, source) => presets?.ready(info, source),
        saveCandidate: candidate => presets?.save(candidate),
        initialize() {
            if (initialized) return;
            initialized = true;
            if (cache) presets = createLoopPresets({
                cache, analysis, playback: playbackService, queue: queueService,
                loop: {
                    version: getLoopEditVersion,
                    range: inputRange,
                    active: () => loopState.active,
                    rate: () => Number.parseInt(domService.el.baseRateInput.value, 10) || 44100,
                    enable: point => applyLoop(point.start, point.end, 'preset'),
                    fill(point, edited) {
                        if (edited) markLoopUserEdit();
                        writeLoopInputs(point.start, point.end);
                    }
                }
            });
            domService.el.loopStart.addEventListener('input', () => markLoopInputEdit('start'));
            domService.el.loopEnd.addEventListener('input', () => markLoopInputEdit('end'));
            domService.el.loopEnable.addEventListener('change', e => {
                if(e.target.checked) {
                    const s = readLoopInput('start'), e_val = readLoopInput('end');
                    applyLoop(s, e_val);
                } else {
                    markLoopUserEdit();
                    const currentTime = playbackService.getCurrentTime();
                    const wasActive = !!playbackService.getActiveCustomLoop();
                    loopState.active = false;
                    loopState.source = null;
                    presets?.refresh();
                    if(wasActive && playbackService.playbackState.isPlaying) playbackService.startAudio(currentTime);
                    updateLoopMarkers();
                    prefetchService.prewarmNextNeteaseSongUrl();
                    prefetchService.prefetchUpcomingNeteaseDetails();
                }
            });
        }
    };
}
