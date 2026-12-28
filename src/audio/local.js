import { checkAudioSize } from './media.js';
import { createAudioQualityProbe, parseFlacTagsFromArrayBuffer } from './quality.js';
import { extractLyricsText } from '../lyrics/parser.js';

export function createLocalPlayback({
    analysis: analysisService,
    content: contentService,
    covers: coversService,
    debug: debugService,
    dom: domService,
    imports: importsService,
    loop: loopService,
    lyrics: lyricsService,
    metadata: metadataService,
    persistence: persistenceService,
    playback: playbackService,
    playlistView: playlistViewService,
    prefetch: prefetchService,
    queue: queueService
} = {}) {
    async function playTrack(i, existingPlayToken = null) {
        if(i < 0 || i >= queueService.playlist.length) return;
        const track = queueService.playlist[i];
        const queueRef = queueService.playlist;
        if (existingPlayToken !== null && !playbackService.isPlaybackActionCurrent(existingPlayToken, track)) return;
        const myPlayToken = existingPlayToken === null ? playbackService.beginPlaybackAction() : existingPlayToken;
        const load = playbackService.getPlaybackLoad(myPlayToken, track);
        const unlockVersion = playbackService.transportVersion;
        const loopEditVersion = loopService.getLoopEditVersion(track);
        let failed = false;
        const isCurrent = () => !failed && queueRef === queueService.playlist && playbackService.isPlaybackActionCurrent(myPlayToken, track);
        if (!playbackService.prepareTrackLoad(load)) return;
        analysisService.resetLoopAnalysisWorkerAudio();
        playbackService.resetPlaybackTimeline();
        loopService.resetLoopUI();
        lyricsService.resetTrackLyrics();
        domService.el.img.style.opacity = 0;
        coversService.setMainCover('', { pending: true });
        const lyricSession = lyricsService.createLocalLyricSession(track, isCurrent);
        playbackService.setCurrentDownloadTrack(track, myPlayToken, false);
        domService.el.title.textContent = track.name;
        playlistViewService.ensurePlaylistRenderedAndActive();
        lyricsService.showLyricStatus('正在读取音频...');
        const audioUnlockPromise = playbackService.unlockAudioContext('local-track');
        if (!track.file && track.fileHandle && typeof track.fileHandle.getFile === 'function') {
            try {
                const handle = track.fileHandle;
                let permission = 'prompt';
                // Request in the click's call stack, before any permission query or audio-unlock wait.
                if (typeof handle.requestPermission === 'function' && navigator.userActivation?.isActive) {
                    permission = await handle.requestPermission({ mode: 'read' });
                } else if (typeof handle.queryPermission === 'function') {
                    permission = await handle.queryPermission({ mode: 'read' });
                }
                if (!isCurrent()) return;
                let file = null;
                if (permission === 'granted' || typeof handle.requestPermission !== 'function') {
                    file = await handle.getFile();
                }
                if (!isCurrent()) return;
                track.file = file;
                if (track.file) {
                    track.needsFile = false;
                    playlistViewService.refreshPlaylistItem(i);
                    persistenceService.schedulePlaylistStateSave();
                }
            } catch (error) {
                if (!isCurrent()) return;
                debugService.log(`本地文件权限获取失败: ${error?.message || error}`, 'warn');
            }
        }
        if (!isCurrent()) return;
        if (!track.file) {
            coversService.setMainCover();
            const label = track.asset?.relativePath || track.name || '本地文件';
            const message = track.fileHandle
                ? `本地文件需要授权，请点击播放并允许访问：${label}`
                : `本地文件未恢复，请重新导入：${label}`;
            playbackService.reportPlaybackFailure(myPlayToken, message);
            lyricsService.showLyricStatus(message);
            importsService.showImportSummary(message, true);
            playbackService.releasePlaybackLoad(load);
            return;
        }
        const unlocked = await audioUnlockPromise;
        if (!isCurrent()) return;
        if (!unlocked && playbackService.playbackWantsPlay && playbackService.transportVersion === unlockVersion) {
            coversService.setMainCover();
            playbackService.reportPlaybackFailure(myPlayToken, '浏览器阻止了音频播放');
            playbackService.releasePlaybackLoad(load);
            return;
        }
        prefetchService.resetPrefetchAttempt();
        playlistViewService.ensurePlaylistRenderedAndActive();
        playbackService.setCurrentDownloadTrack(track, myPlayToken, false);
        metadataService.resetQuality();

        contentService.setMainMusicEntityLinks(null);
        domService.el.title.textContent = track.name; domService.el.artist.textContent = "Loading...";
        lyricsService.showLyricStatus('正在读取音频...');
        debugService.log(`本地曲目：${track.name}`);

        try {
            checkAudioSize(track.file.size);
            let ab = await prefetchService.takeLocalPreload(i, track);
            playbackService.assertPlaybackActionCurrent(myPlayToken, track);
            if (ab) debugService.log('正在复用本地曲目的预取数据', 'success');
            else {
                ab = await track.file.arrayBuffer();
                playbackService.assertPlaybackActionCurrent(myPlayToken, track);
            }
            domService.el.bufferLine.style.setProperty('--buffered', '30%');
            let meta = null;
            if(track.file.name.toLowerCase().endsWith('.flac')) {
                debugService.log("检测到 FLAC，正在解析文件元数据…");
                meta = parseFlacTagsFromArrayBuffer(ab, undefined, debugService.log);
                playbackService.assertPlaybackActionCurrent(myPlayToken, track);
                // 计算FLAC比特率（文件大小 / 时长）
                if (meta) {
                    meta.fileSize = track.file.size;
                } else coversService.setMainCover();
            } else {
                jsmediatags.read(track.file, {
                    onSuccess: (tag) => {
                        if (!playbackService.isPlaybackActionCurrent(myPlayToken, track)) return;
                        const c = {
                            title: tag.tags.title,
                            artist: tag.tags.artist,
                            album: tag.tags.album,
                            lyrics: extractLyricsText(tag.tags.lyrics) || extractLyricsText(tag.tags.USLT?.data),
                            picture: tag.tags.picture
                        };
                        metadataService.applyMetadata(c, "ID3", isCurrent, lyricSession);
                    },
                    onError: () => {
                        if (!playbackService.isPlaybackActionCurrent(myPlayToken, track)) return;
                        coversService.setMainCover();
                        lyricsService.applyLocalLyricMetadata(lyricSession, {}, 'ID3');
                    }
                });
            }
            if(meta) metadataService.applyMetadata(meta, "Native", isCurrent, lyricSession);

            domService.el.bufferLine.style.setProperty('--buffered', '60%');
            const localQualityProbe = createAudioQualityProbe(ab, track.file.name, { type: track.file.name.split('.').pop().toLowerCase(), size: track.file.size });
            const decodedBuffer = await playbackService.decodePlaybackLoad(load, ab, 0, localQualityProbe);
            playbackService.assertPlaybackActionCurrent(myPlayToken, track);
            playbackService.commitDecodedAudio(myPlayToken, decodedBuffer);
            domService.el.bufferLine.style.setProperty('--buffered', '100%');

            metadataService.setLocalQuality(localQualityProbe, decodedBuffer);
            debugService.log(`音质：${metadataService.currentAudioQuality}`);

            if(domService.el.artist.textContent === "Loading...") domService.el.artist.textContent = "Ready";
            if (loopService.getLoopEditVersion(track) === loopEditVersion) loopService.applySliLoopForTrack(track, myPlayToken);
            loopService.loopAudioReady();
            playbackService.finishPlaybackLoad(load);
            metadataService.updateMediaSession();
            if(track.lrcFile) lyricsService.readLrcFile(track.lrcFile, isCurrent, lyricSession);
            else lyricsService.updateLocalLyrics(lyricSession);
        } catch(e) {
            if (!isCurrent()) return;
            if (e.stale || e.message === 'stale') return;
            failed = true;
            lyricsService.cancelLocalLyricSession();
            coversService.setMainCover();
            domService.el.bufferLine.style.setProperty('--buffered', '0%');
            domService.el.artist.textContent = '无法播放';
            lyricsService.showLyricStatus(e?.message || String(e));
            playbackService.reportPlaybackFailure(myPlayToken, e?.message || String(e));
            debugService.log("本地播放失败：" + e, 'error');
            if (e.code !== 'AUDIO_BUDGET') alert("播放失败，请查看日志面板");
        } finally {
            playbackService.releasePlaybackLoad(load);
        }
    }

    return {
        playTrack
    };
}
