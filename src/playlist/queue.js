import { normalizeMusicSong } from '../netease/models.js';
import { PlaybackPlan } from './plan.js';

export function createQueue({
    content: contentService,
    covers: coversService,
    debug: debugService,
    dom: domService,
    imports: importsService,
    localPlayback: localPlaybackService,
    loop: loopService,
    lyrics: lyricsService,
    onlinePlayback: onlinePlaybackService,
    onlinePlaylist: onlinePlaylistService,
    persistence: persistenceService,
    playback: playbackService,
    playlistView: playlistViewService,
    prefetch: prefetchService,
    songDetails: songDetailsService,
    songActions: songActionsService
} = {}) {
    const plan = new PlaybackPlan();
    let playlist = plan.items, playMode = 0;
    let replacePrompt = null, replaceVersion = 0;

    function syncCurrentTrack() {
        songActionsService?.setCurrentTrack(plan.current);
    }

    function reconcileNextPreload() {
        prefetchService.retargetNextPreload();
        const locked = prefetchService.nextPreloadIndex;
        if (!prefetchService.hasLockedNextPreloadTarget(playlist, locked)) return;
        // 切歌接管期间，分页追加不能取消已经选中的曲目。
        if (locked === plan.index && !playbackService.hasAudio) return;
        if (locked !== getNextPlaylistIndex()) prefetchService.cancelNextPreload({ resetDetails: false });
    }

    function changed() {
        syncCurrentTrack();
        reconcileNextPreload();
        playlistViewService.ensurePlaylistRenderedAndActive();
        persistenceService.schedulePlaylistStateSave(true);
        contentService.updateMusicMiniPlayer();
    }

    function enqueueTemporary(tracks, next = false) {
        if (!tracks.length) return;
        plan.enqueue(tracks, next);
        changed();
        prefetchService.prefetchUpcomingNeteaseDetails();
    }

    async function playTemporaryNow(track) {
        const index = plan.playNow(track);
        changed();
        return playTrackFromPlaylist(index, false);
    }

    function afterBaseChange() {
        syncCurrentTrack();
        prefetchService.retargetNextPreload();
    }

    function clearTemporaryQueue() {
        contentService.clearMusicQueueFeedback();
        plan.clearPending();
        changed();
    }

    async function confirmReplaceQueue() {
        const version = ++replaceVersion, queueRef = playlist;
        if (!plan.pending.length) return true;
        const dialog = document.getElementById('queue-replace-dialog');
        if (typeof dialog?.showModal !== 'function') return confirm('切换播放列表会清空临时待播歌曲。是否继续？');
        if (!replacePrompt) {
            replacePrompt = new Promise(resolve => {
                dialog.returnValue = '';
                dialog.addEventListener('close', () => {
                    replacePrompt = null;
                    resolve(dialog.returnValue === 'replace');
                }, { once: true });
                dialog.showModal();
            });
        }
        const accepted = await replacePrompt;
        return accepted && version === replaceVersion && queueRef === playlist;
    }

    function needsNextPage(data) {
        return ownsImport(data) && data.loading && playMode === 0
            && !plan.pending.length && !plan.forward.length && plan.baseIndex >= plan.base.length - 1;
    }

    function getNextPlaylistIndex() {
        return needsNextPage(onlinePlaylistService.currentPlaylistData) ? null : plan.nextIndex(playMode);
    }

    function handleNext(e) {
        if (playlist.length === 0) {
            playbackService.setPlaybackStatus('idle');
            return;
        }

        const isAuto = !e; // 自动触发（播放结束）时为 true

        // 仅在自动触发且为单曲循环时，直接重放内存中的已解码音频（瞬时，无网络/解码开销）
        if (isAuto && playMode === 2 && playbackService.audioBuffer) {
            debugService.log('单曲循环：自动重播');
            playbackService.startAudio(0);
            return;
        }

        if (!plan.pending.length && !plan.forward.length && onlinePlaylistService.finishSyncedEmptyQueue()) return;

        const data = onlinePlaylistService.currentPlaylistData;
        if (needsNextPage(data)) {
            advance = { data, track: plan.current, paused: false };
            playbackService.stopAudio('loading');
            importsService.showImportSummary('正在等待歌单继续加载下一首…', false);
            debugService.log('已播放到当前加载末尾，正在等待下一批歌曲', 'success');
            return;
        }
        if (playMode === 1 && plan.base.length === 1 && !plan.isTemporary && !plan.pending.length && !plan.forward.length) {
                if (playbackService.audioBuffer || playbackService.isStreaming) playbackService.startAudio(0);
                else playTrackFromPlaylist(0);
                return;
        }
        const nextIdx = plan.nextIndex(playMode);
        if (nextIdx === null) { playbackService.stopAudio('idle'); return; }

        prefetchService.keepOnlyNextTarget(nextIdx);
        playTrackFromPlaylist(nextIdx);
    }

    let activePlaylistQueueToken = null;

    let advance = null;

    function replaceQueue(tracks, { index = -1, importToken = null } = {}) {
        contentService.clearMusicQueueFeedback();
        advance = null;
        activePlaylistQueueToken = importToken;
        plan.reset(tracks);
        playlist = plan.items;
        if (index >= 0) plan.setIndex(index);
        syncCurrentTrack();
    }

    function ownsImport(data) {
        return !!data?.imported && data.importToken === activePlaylistQueueToken && data.queueRef === plan.base;
    }

    function cancelPlaylistAdvance(data) {
        if (!advance || (data && data !== advance.data)) return false;
        const waiting = !advance.paused;
        advance = null;
        return waiting;
    }

    function resumePlaylistAdvance() {
        if (!advance?.paused) return false;
        if (!ownsImport(advance.data) || advance.data !== onlinePlaylistService.currentPlaylistData || advance.track !== plan.current) {
            advance = null;
            return false;
        }
        advance.paused = false;
        return true;
    }

    function settlePlaylistAdvance(data = advance?.data) {
        if (!advance || advance.paused || data !== advance.data || !ownsImport(data)) return;
        if (advance.track !== plan.current) {
            advance = null;
            return;
        }
        if (plan.baseIndex + 1 < plan.base.length) {
            advance = null;
            playTrackFromPlaylist(plan.baseIndex + 1);
            return;
        }
        if (data.loading) {
            playbackService.setPlaybackStatus('loading');
            importsService.showImportSummary('正在等待歌单继续加载下一首…', false);
            return;
        }
        advance = null;
        if (data.cancelled || data.tracksLoadIncomplete) {
            playbackService.setPlaybackStatus('paused');
            importsService.showImportSummary(`歌单加载已结束，当前没有可播放的下一首（已加载 ${data.loadedCount}/${data.totalCount} 首）`, false);
            debugService.log('剩余歌曲均不可用，已停止自动切歌', 'warn');
            return;
        }
        handleNext();
    }

    // 从播放列表播放（支持本地和网易云）
    async function playTrackFromPlaylist(i, remember = true) {
        if (i < plan.base.length) i = onlinePlaylistService.resolveSyncedSelection(i) ?? i;
        if (i < 0 || i >= playlist.length) return;
        i = plan.select(i, remember);
        prefetchService.retargetNextPreload();
        const track = playlist[i];
        syncCurrentTrack();
        const selectionToken = playbackService.beginPlaybackAction();
        loopService?.selectLoopTrack(track);
        advance = null;
        playlistViewService.ensurePlaylistRenderedAndActive();

        let coverKnown = false;
        if (track.netease && track.songData) {
            const pendingSong = normalizeMusicSong(track.songData);
            domService.el.title.textContent = pendingSong.name;
            contentService.setMainMusicEntityLinks(pendingSong.songData);
            if (pendingSong.picUrl) {
                coverKnown = true;
                coversService.setMainCover(pendingSong.picUrl);
                domService.el.img.style.opacity = 1;
            }
            contentService.updateMusicMiniPlayer();
        }
        if (track.netease && !coverKnown) {
            domService.el.img.style.opacity = 0;
            coversService.setMainCover('', { pending: true });
        }

        if (track.netease) {
            const load = playbackService.getPlaybackLoad(selectionToken, track);
            const unlockVersion = playbackService.transportVersion;
            playbackService.stopAudio('loading');
            playbackService.resetPlaybackTimeline();
            prefetchService.prefetchUpcomingNeteaseDetails();
            try {
                const unlocked = await playbackService.unlockAudioContext('netease-playlist');
                if (!playbackService.isPlaybackActionCurrent(selectionToken, track)) return;
                if (!unlocked && playbackService.playbackWantsPlay && playbackService.transportVersion === unlockVersion) {
                    if (!coverKnown) coversService.setMainCover();
                    playbackService.setPlaybackStatus('error', { error: '浏览器阻止了音频播放' });
                    return;
                }
                if (!track.songData) {
                    lyricsService.showLyricStatus('获取歌曲信息...');
                    const controller = playbackService.beginLoadRequest();
                    let detail;
                    try {
                        detail = await songDetailsService.getSongDetail(Number(track.songId), { signal: controller.signal });
                    } finally {
                        playbackService.releaseLoadRequest(controller);
                    }
                    if (!playbackService.isPlaybackActionCurrent(selectionToken, track)) return;
                    if (!detail) throw new Error('未找到歌曲信息');
                    songDetailsService.applyToPlaylist([detail]);
                    persistenceService.schedulePlaylistTrackSave(i);
                }
                await onlinePlaybackService.playNeteaseSong(track.songData, selectionToken);
            } catch (e) {
                if (!playbackService.isPlaybackActionCurrent(selectionToken, track)) return;
                if (e?.name === 'AbortError') return;
                if (!coverKnown) coversService.setMainCover();
                playbackService.setPlaybackStatus('error', { error: e?.message || String(e) });
                debugService.log('播放失败：' + e.message, 'error');
            } finally {
                playbackService.releasePlaybackLoad(load);
            }
        } else {
            // 本地文件
            await localPlaybackService.playTrack(i, selectionToken);
            if (playbackService.isPlaybackActionCurrent(selectionToken, track)) prefetchService.prefetchUpcomingNeteaseDetails();
        }
    }

    let modeChangeVersion = 0;

    function updatePlayModeUI() {
        ['icon-list-loop', 'icon-random', 'icon-single'].forEach(id => document.getElementById(id).style.display = 'none');
        document.getElementById(['icon-list-loop', 'icon-random', 'icon-single'][playMode]).style.display = 'block';
        const modeNames = ['列表循环', '随机播放', '单曲循环'];
        domService.el.modeBtn.setAttribute('aria-label', `播放模式：${modeNames[playMode]}`);
        domService.el.modeBtn.title = modeNames[playMode];
    }

    async function cyclePlayMode() {
        const version = ++modeChangeVersion;
        const token = playbackService._currentPlayActionToken;
        const currentTime = playbackService.getCurrentTime();
        const previousMode = playMode;
        const hasCustomLoop = !!playbackService.getActiveCustomLoop();
        playMode = (playMode + 1) % 3;
        if (playMode === 1) plan.resetShuffle();
        updatePlayModeUI();
        prefetchService.resetPrefetchAttempt();
        if (playMode === 2 || (playMode === 1 && plan.nextIndex(playMode) !== prefetchService.nextPreloadIndex)) {
            prefetchService.cancelNextPreload();
        }
        const singleLoopModeChanged = (previousMode === 2) !== (playMode === 2);
        if(playbackService.audioBuffer && playbackService.playbackState.isPlaying && !hasCustomLoop && singleLoopModeChanged) {
            playbackService.startAudio(currentTime);
        }
        if (plan.current?.netease && playMode !== 2) prefetchService.prewarmNextNeteaseSongUrl();
        prefetchService.prefetchUpcomingNeteaseDetails();
        if (playMode === 2 && playbackService.isStreaming && !hasCustomLoop) {
            try {
                await playbackService.ensureCompleteAudio('单曲无缝循环');
                if (version !== modeChangeVersion || !playbackService.isPlaybackActionCurrent(token) || playMode !== 2) return;
                await playbackService.activateCompleteAudio('单曲无缝循环');
            } catch (error) {
                if (version !== modeChangeVersion || !playbackService.isPlaybackActionCurrent(token)) return;
                playMode = previousMode;
                updatePlayModeUI();
                if (!playbackService.playbackState.isPlaying) playbackService.setPlaybackStatus('error', { error: error.message });
                debugService.log(`无法启用无缝循环: ${error.message}`, 'error');
            }
        }
    }

    let initialized = false;
    return {
        get playlist() { return playlist; },
        replaceQueue,
        get currentTrack() { return plan.current; },
        get curIdx() { return plan.index; },
        get basePlaylist() { return plan.base; },
        get baseCurIdx() { return plan.baseIndex; },
        get baseStructureRevision() { return plan.baseStructureRevision; },
        get isTemporary() { return plan.isTemporary; },
        get temporaryEntries() { return plan.temporary; },
        get queueRevision() { return plan.revision; },
        get hasTemporaryState() { return plan.isTemporary || plan.pending.length > 0; },
        get manualState() { return { current: plan.isTemporary ? plan.current : null, pending: plan.pending.slice() }; },
        indexOfTrack(track) { return plan.indexOf(track); },
        findSongIndexes(id) { return plan.findSongIndexes(id); },
        restoreManualState(state) { plan.restoreManual(state); syncCurrentTrack(); },
        appendBaseTracks(tracks) {
            plan.appendBaseTracks(tracks);
            syncCurrentTrack();
            reconcileNextPreload();
        },
        replaceBaseTracks(tracks, index) { plan.replaceBaseTracks(tracks, index); afterBaseChange(); },
        removeBaseTrack(index, selectedIndex) { plan.removeBaseTrack(index, selectedIndex); afterBaseChange(); },
        sortBaseTracks(compare) { plan.sortBaseTracks(compare); afterBaseChange(); },
        enqueueTemporary,
        playTemporaryNow,
        clearTemporaryQueue,
        confirmReplaceQueue,
        getNextPlaylistIndex,
        getDetailEntries(lockedIndex = null, loading = false) { return plan.detailEntries(playMode, lockedIndex, loading); },
        get playMode() { return playMode; },
        handleNext,
        ownsImport,
        get playlistPendingAdvance() { return !!advance && !advance.paused; },
        pausePlaylistAdvance() { if (advance) advance.paused = true; },
        resumePlaylistAdvance,
        cancelPlaylistAdvance,
        settlePlaylistAdvance,
        playTrackFromPlaylist,
        initialize() {
            if (initialized) return;
            initialized = true;

            document.getElementById('prev-btn').onclick = () => {
                if (playlist.length === 0) return;
                prefetchService.cancelNextPreload();
                const index = plan.previousIndex();
                if (index !== null) playTrackFromPlaylist(index, false);
            };

            document.getElementById('next-btn').onclick = handleNext;
            domService.el.modeBtn.onclick = cyclePlayMode;
        }
    };
}
