import { readPreference, savePreference } from '../storage/preferences.js';
import { escapeHtml } from '../shared/text.js';
import { extractLyricsText, instrumentalCredits, parseLyricsToArray, selectNeteaseLyricTracks } from './parser.js';
import { buildLyricTimeline, playbackCues } from './timeline.js';
import { lyricLanguages } from './language.js';
import { chooseNeteaseSongMatch, extractNeteaseMatchSongs, getNeteaseSongArtists } from './matching.js';
import { createLyricViewport } from './viewport.js';
import { LYRIC_SCROLL_LEAD_MS } from './motion.js';
import { createLyricRequests, isLyricResponse } from './requests.js';
import { createWordLyricMotion } from './word-motion.js';
import { createLyricSync } from './sync.js';

export function createLyrics({
    syncSource,
    api: apiService,
    cache: cacheService,
    debug: debugService,
    dom: domService,
    metadata: metadataService,
    playback: playbackService
} = {}) {
    let neteaseLyricAbortController = null;
    const lyricRequests = createLyricRequests({ api: apiService, cache: cacheService });

    let localLyricSession = null;

    let lyrics = [], isSyncedLyrics = true;

    let activeLyricIndex = -1, lyricCursorTime = -Infinity;
    let scrollAheadIndex = -1;

    let neteaseSearchEnabled = false;

    let lyricViewport = null;
    let wordMotion = null;
    let lyricUpdateFailed = false;
    const sync = createLyricSync(playbackService, syncSource, () => refreshLyricHighlightAndCenter(true), cacheService);
    const lyricTime = (position = playbackService.getCurrentTime()) => position - sync.offset;
    const audioTime = time => Math.max(0, time + sync.offset);
    let recording, recordingSource;

    function resetTrackLyrics() {
        lyricRequests.cancelTaken();
        clearTrackLyrics();
    }

    function clearTrackLyrics() {
        sync.load();
        recording = recordingSource = null;
        lyricUpdateFailed = false;
        wordMotion?.reset();
        lyricViewport?.reset();
        lyrics = [];
        activeLyricIndex = -1;
        scrollAheadIndex = -1;
        lyricCursorTime = -Infinity;
        isSyncedLyrics = true;
        originalLyricsText = translatedLyricsText = romanLyricsText = '';
        originalLyricsArr = [];
        translatedLyricsArr = [];
        romanLyricsArr = [];
        lyricMetadataArr = [];
        lyricRows = [];
        syncRows = null;
        languages = null;
        instrumentalLyrics = false;
        lyricSource = '';
        _lastActiveLyric = null;
        domService.el.lyricBox.style.transform = 'translateY(0)';
        updateLyricToggleUI();
    }

    function renderLyricMessage(message, details = '') {
        domService.el.lyricBox.innerHTML = `<div class="lyric-message" role="status"><div class="lyric-message-title">${escapeHtml(message)}</div>${details ? `<div class="lyric-message-details">${escapeHtml(details)}</div>` : ''}</div>`;
    }

    function showLyricStatus(message) {
        // Changing the view must not cancel a lyric prefetch already adopted by playback.
        clearTrackLyrics();
        isSyncedLyrics = false;
        renderLyricMessage(message);
        lyricViewport?.relayout();
    }

    let lyricDisplayMode = readPreference('lyric_mode') || 'original';
    if (!['original', 'both', 'roma'].includes(lyricDisplayMode)) lyricDisplayMode = 'original';

    // The preferred mode survives tracks that temporarily lack its extra text.
    let originalLyricsText = '';

    let translatedLyricsText = '';

    let romanLyricsText = '';

    let originalLyricsArr = [];

    let translatedLyricsArr = [];

    let romanLyricsArr = [];

    let lyricMetadataArr = [];

    let lyricRows = [];
    let syncRows = null;
    let languages = null;

    let instrumentalLyrics = false;
    let lyricSource = '';

    function availableLyricModes() {
        if (instrumentalLyrics) return [];
        const hasTranslation = translatedLyricsArr.some(line => line.txt.trim());
        const hasRoman = romanLyricsArr.some(line => line.txt.trim());
        if (!originalLyricsArr.some(line => line.txt.trim()) && !hasTranslation && !hasRoman) return [];
        return ['original', ...(hasTranslation ? ['both'] : []), ...(hasRoman ? ['roma'] : [])];
    }

    function effectiveLyricMode() {
        return availableLyricModes().includes(lyricDisplayMode) ? lyricDisplayMode : 'original';
    }

    function updateLyricToggleUI() {
        const modes = availableLyricModes(), mode = effectiveLyricMode();
        const names = { original: '仅原文', both: '原文＋翻译', roma: '原文＋罗马音' };
        const missing = { original: '歌词', both: '翻译', roma: '罗马音' };
        for (const input of domService.lyricModeInputs || []) {
            input.disabled = !modes.includes(input.value);
            input.checked = !input.disabled && input.value === mode;
            input.title = input.disabled ? `当前歌曲暂无${missing[input.value]}` : names[input.value];
        }
        const button = domService.lyricToggleBtn;
        if (button) {
            button.dataset.lyricMode = mode;
            button.disabled = modes.length < 2;
            button.title = !modes.length ? '暂无歌词'
                : button.disabled ? `当前：${names[mode]}，暂无其他歌词文本`
                : `当前：${names[mode]}，点击切换为${names[modes[(modes.indexOf(mode) + 1) % modes.length]]}`;
            button.setAttribute('aria-label', button.title);
        }
    }

    function cycleLyricDisplayMode() {
        const modes = availableLyricModes();
        if (modes.length < 2) return false;
        return setLyricDisplayMode(modes[(modes.indexOf(effectiveLyricMode()) + 1) % modes.length]);
    }

    function setNeteaseSearchEnabled(value) {
        const enabled = Boolean(value), changed = enabled !== neteaseSearchEnabled;
        neteaseSearchEnabled = enabled;
        for (const input of domService.cloudLyricsSwitches || []) input.checked = enabled;
        if (changed && localLyricSession) {
            if (enabled) updateLocalLyrics(localLyricSession);
            else cancelLocalLyricSearch(localLyricSession);
        }
    }

    function setLyricDisplayMode(mode) {
        if (!availableLyricModes().includes(mode)) { updateLyricToggleUI(); return false; }
        const previousMode = effectiveLyricMode();
        lyricDisplayMode = mode;
        savePreference('lyric_mode', mode);
        updateLyricToggleUI();
        if (previousMode === mode) return true;
        const lines = domService.el.lyricBox.querySelectorAll('.lyric-line');
        if (lines.length && lyricRows.length) {
            domService.el.lyricBox.querySelectorAll('.lyric-translation').forEach(node => node.remove());
            if (mode !== 'original') {
                lines.forEach((line, index) => {
                    const extra = lyricRows[index]?.[mode === 'both' ? 'translation' : 'roman'];
                    if (!extra) return;
                    appendSubtitle(line.querySelector('.lyric-visual') || line, mode, extra);
                });
            }
            lyricViewport?.relayout();
            refreshLyricHighlightAndCenter();
        } else renderLyricsFromArrays();
        return true;
    }

    function setArtistTag(sourceText, qualityText) {
        if (sourceText === '网易云' && metadataService.onlineSource) sourceText = metadataService.onlineSource;
        const artistEl = domService.el.artist;
        for (const [className, value] of [['tag-source', sourceText], ['tag-quality', qualityText]]) {
            const text = value ? String(value) : '';
            let tag = artistEl.querySelector(`.${className}`);
            if (!text) { tag?.remove(); continue; }
            if (!tag) {
                tag = document.createElement('span');
                tag.className = className;
                const quality = className === 'tag-source' ? artistEl.querySelector('.tag-quality') : null;
                if (quality) artistEl.insertBefore(tag, quality);
                else artistEl.appendChild(tag);
            }
            if (tag.textContent !== text) tag.textContent = text;
            if (tag.title !== text) tag.title = text;
        }
    }

    function appendSubtitle(visual, mode, text) {
        const subtitle = document.createElement('div');
        subtitle.className = 'lyric-translation';
        subtitle.lang = languages[mode];
        subtitle.textContent = text;
        visual.appendChild(subtitle);
    }

    // 渲染函数（在切换显示模式时复用）
    function renderLyricsFromArrays(source = lyricSource) {
        lyricUpdateFailed = false;
        lyricSource = source || '';
        const displayMode = effectiveLyricMode();
        const hasSynced = !instrumentalLyrics && lyricRows.length > 0;
        isSyncedLyrics = hasSynced;
        // Display-only rows stay in the DOM for browsing, but never take over a word run.
        lyrics = hasSynced ? playbackCues(lyricRows) : [];
        activeLyricIndex = -1;
        scrollAheadIndex = -1;
        lyricCursorTime = -Infinity;
        _lastActiveLyric = null;
        wordMotion?.reset();
        domService.el.lyricBox.style.transform = 'translateY(0)';
        lyricViewport?.reset();
        domService.el.lyricBox.innerHTML = '';

        if (instrumentalLyrics) {
            renderLyricMessage('纯音乐，请欣赏', lyricMetadataArr.map(line => line.txt).join('\n'));
        } else if(hasSynced) {
            const frag = document.createDocumentFragment();
            let cueIndex = 0;
            lyricRows.forEach((row, index) => {
                // Use the handoff time for seeking and browsing. Passive rows keep their source time.
                const cue = lyrics[cueIndex]?.index === index ? lyrics[cueIndex++] : null;
                const t = cue?.t ?? row.t;

                const container = document.createElement('div');
                container.className = 'lyric-line';
                container.dataset.time = t;
                container.dataset.lyricTime = t;
                if (row.info.length) container.title = row.info.join('\n');
                container.setAttribute('role', 'button');
                container.tabIndex = -1;
                const visual = document.createElement('div');
                visual.className = 'lyric-visual';
                container.appendChild(visual);

                const odiv = document.createElement('div');
                odiv.className = 'lyric-original';
                odiv.lang = languages.original;
                if (row.words?.length && !cue?.lineOnly) {
                    container.classList.add('lyric-word');
                    odiv.classList.add('yrc-line');
                    row.runs.forEach(run => {
                        if (run.aside) {
                            const phrase = document.createElement('span');
                            phrase.className = 'lyric-phrase';
                            phrase.textContent = run.text;
                            odiv.appendChild(phrase);
                        } else if (run.text) odiv.appendChild(document.createTextNode(run.text));
                        for (const word of run.words || []) {
                            const sp = document.createElement('span');
                            sp.className = 'yrc-char';
                            sp.textContent = word.txt;
                            sp.dataset.start = word.start - t * 1000;
                            sp.dataset.dur = word.dur;
                            odiv.appendChild(sp);
                        }
                    });
                } else {
                    odiv.textContent = row.txt;
                }
                visual.appendChild(odiv);

                // 原文保持同一节点，附属文本只在下面增减。
                if (displayMode !== 'original') {
                    const subContent = displayMode === 'both' ? row.translation : row.roman;
                    if (subContent) appendSubtitle(visual, displayMode, subContent);
                }

                frag.appendChild(container);
            });
            domService.el.lyricBox.appendChild(frag);
        } else {
            // 无时间标签的纯文本歌词
            const origText = originalLyricsArr.map(l=>l.txt).join('\n');
            const transText = translatedLyricsArr.map(l=>l.txt).join('\n');
            const romaText = romanLyricsArr.map(l=>l.txt).join('\n');
            const metaText = lyricMetadataArr.map(l=>l.txt).join('\n');
            const mainText = origText || transText || romaText;
            const subText = displayMode === 'both' ? transText : displayMode === 'roma' ? romaText : '';
            if (mainText) {
                const lang = origText ? languages.original : transText ? languages.both : languages.roma;
                domService.el.lyricBox.innerHTML = `<div class="lyric-untimed"><div class="lyric-original" lang="${lang}">${escapeHtml(mainText)}</div>${origText && subText ? `<div class="lyric-translation" lang="${languages[displayMode]}">${escapeHtml(subText)}</div>` : ''}</div>`;
            } else renderLyricMessage('暂无歌词', metaText);
        }

        lyricViewport?.setLines(hasSynced ? domService.el.lyricBox.querySelectorAll('[data-lyric-time]') : [], languages?.original);

        // 无论有没有歌词，都设置来源和音质标签（修复无歌词时不显示标签的bug）
        setArtistTag(lyricSource, metadataService.currentAudioQuality || '');

        // 尝试立即刷新高亮并居中当前播放位置
        refreshLyricHighlightAndCenter(true);
    }

    function cancelLocalLyricSearch(session) {
        if (!session) return;
        session.requestId++;
        session.controller?.abort();
        session.controller = null;
        session.searchKey = null;
    }

    function cancelLocalLyricSession() {
        cancelLocalLyricSearch(localLyricSession);
        localLyricSession = null;
    }

    function createLocalLyricSession(track, isCurrent) {
        cancelLocalLyricSession();
        localLyricSession = {
            track, isCurrent, source: null, metadata: null, embedded: null,
            lrcVersion: 0, lrcFile: null, lrcPending: !!track.lrcFile,
            requestId: 0, controller: null, searchKey: null
        };
        return localLyricSession;
    }

    function isLocalLyricSessionCurrent(session) {
        return !!session && localLyricSession === session && session.isCurrent();
    }

    function applyLocalLyricMetadata(session, common, source) {
        if (!isLocalLyricSessionCurrent(session)) return;
        session.metadata = { title: common.title || domService.el.title.textContent, artist: common.artist || '', album: common.album || '' };
        try {
            let text = extractLyricsText(common.lyrics);
            if (common.lyrics && !text.trim()) debugService.log('内嵌歌词格式无法识别，忽略该标签', 'warn');
            text = text.replace(/\/\s*(?=\[\d{2}:)/g, '\n');
            if (!text.includes('\n') && text.includes('/')) text = text.replace(/\s*\/\s*/g, '\n');
            const payload = prepareLyricsPayload(text);
            if (payload) session.embedded = { payload, source };
        } catch (error) {
            debugService.log(`内嵌歌词解析失败: ${error?.message || error}`, 'warn');
        }
        updateLocalLyrics(session);
    }

    function updateLocalLyrics(session) {
        if (!isLocalLyricSessionCurrent(session) || session.source === 'lrc' || session.lrcPending) return;
        if (session.embedded) {
            cancelLocalLyricSearch(session);
            if (session.source !== 'embedded') commitPreparedLyrics(session.embedded.payload, session.embedded.source);
            session.source = 'embedded';
            return;
        }
        if (!session.metadata) return;
        if (!neteaseSearchEnabled) {
            if (!session.source) showLyricStatus('暂无歌词');
            return;
        }
        const { title, artist, album } = session.metadata;
        const duration = playbackService.playbackState.duration || 0;
        const key = JSON.stringify([title, artist, album, duration]);
        if (session.searchKey === key) return;
        cancelLocalLyricSearch(session);
        session.searchKey = key;
        const controller = new AbortController();
        session.controller = controller;
        const requestId = session.requestId;
        const guard = () => isLocalLyricSessionCurrent(session) && session.requestId === requestId
            && !controller.signal.aborted && !session.lrcPending && session.source !== 'lrc' && session.source !== 'embedded';
        searchNeteaselyrics(title, artist, duration, guard, album, {
            signal: controller.signal,
            preserveLyrics: !!session.source,
            onLyrics: (text, source, trans, roma, words) => {
                if (!guard()) return false;
                const payload = prepareLyricsPayload(text, trans, roma, words);
                if (!payload) return false;
                commitPreparedLyrics(payload, source);
                session.source = 'cloud';
                return true;
            }
        }).finally(() => {
            if (session.controller === controller) session.controller = null;
        });
    }

    async function readLrcFile(file, isCurrent = () => true, session = localLyricSession) {
        if (!isLocalLyricSessionCurrent(session) || session.track.lrcFile !== file) return;
        if (session.lrcFile === file && (session.lrcPending || session.source === 'lrc')) return;
        const version = ++session.lrcVersion;
        session.lrcFile = file;
        session.lrcPending = true;
        cancelLocalLyricSearch(session);
        const guard = () => isCurrent() && isLocalLyricSessionCurrent(session)
            && session.lrcVersion === version && session.track.lrcFile === file;
        try {
            const text = await file.text();
            if (!guard()) return;
            const payload = prepareLyricsPayload(text);
            if (!payload) throw new Error('文件中没有可用歌词或歌曲信息');
            commitPreparedLyrics(payload, "LRC File");
            session.source = 'lrc';
        } catch (error) {
            if (!guard()) return;
            debugService.log(`LRC 读取失败: ${error?.message || error}`, 'warn');
        } finally {
            if (guard()) {
                session.lrcPending = false;
                updateLocalLyrics(session);
            }
        }
    }

    async function searchNeteaselyrics(songName, artist, duration, isCurrent = () => true, album = '', options = {}) {
        try {
            if (!isCurrent()) return false;
            if (!options.preserveLyrics) showLyricStatus('正在搜索歌词...');

            // 智能提取歌名和歌手 - 处理 "歌手 - 歌名" 格式
            let searchSong = songName;
            let searchArtist = artist || '';

            // 如果没有单独的歌手标签，且标题包含 " - "，分离歌手和歌名
            if (!searchArtist && songName.includes(' - ')) {
                const parts = songName.split(' - ');
                if (parts.length >= 2) {
                    searchArtist = parts[0].trim();
                    searchSong = parts.slice(1).join(' - ').trim();
                }
            }

            debugService.log(`正在搜索歌词：歌曲「${searchSong}」，歌手「${searchArtist}」`);

            let bestMatch = null;
            const matchPath = `/search/match?title=${encodeURIComponent(searchSong)}&album=${encodeURIComponent(album || '')}&artist=${encodeURIComponent(searchArtist)}&duration=${encodeURIComponent(Number(duration || 0).toFixed(3))}`;
            try {
                const matchData = await cacheService.cachedFetchJson(apiService.buildApiUrl(matchPath), { useQueue: true, signal: options.signal }, 300_000);
                if (!isCurrent()) return false;
                const matchedSongs = extractNeteaseMatchSongs(matchData);
                if (matchedSongs.length) {
                    bestMatch = chooseNeteaseSongMatch(matchedSongs, { name: searchSong, artist: searchArtist, album, duration });
                    debugService.log(`本地匹配接口返回 ${matchedSongs.length} 个候选`, 'success');
                }
            } catch (error) {
                if (!isCurrent()) return false;
                if (error?.name === 'AbortError') throw error;
                debugService.log(`本地匹配接口不可用，回退综合搜索: ${error?.message || error}`, 'warn');
            }

            if (!bestMatch) {
                const searchData = await cacheService.cachedFetchJson(apiService.buildApiUrl(`/cloudsearch?keywords=${encodeURIComponent(searchSong)}&limit=20`), { useQueue: true, signal: options.signal }, 300_000);
                if (!isCurrent()) return false;
                const songs = searchData?.result?.songs || [];
                if (searchData?.code !== 200 || !songs.length) {
                    debugService.log('网易云未找到匹配歌曲', 'error');
                    if (!options.preserveLyrics) showLyricStatus('未找到匹配歌曲');
                    return false;
                }
                debugService.log(`综合搜索返回 ${songs.length} 个候选`, 'success');
                bestMatch = chooseNeteaseSongMatch(songs, { name: searchSong, artist: searchArtist, album, duration });
            }
            if (!bestMatch?.id) throw new Error('没有可用的歌曲匹配结果');
            debugService.log(`已选中：${bestMatch.name} - ${getNeteaseSongArtists(bestMatch)[0] || '未知歌手'}`);

            const songId = bestMatch.id;
            debugService.log(`匹配歌曲 ID：${songId} - ${bestMatch.name}`);

            // 获取歌词
            const lyricData = await lyricRequests.load(songId, { signal: options.signal, priority: 'interactive' });
            if (!isCurrent()) return false;

            const tracks = selectNeteaseLyricTracks(lyricData);
            const { wordLyrics } = tracks;
            if (tracks.original || wordLyrics) {
                debugService.log('网易云歌词已加载', 'success');
                if (wordLyrics) debugService.log(`YRC 逐字歌词已加载：${wordLyrics.length} 行`, 'success');
                const commit = options.onLyrics || parseAndRenderLyrics;
                if (!commit(tracks.original, '网易云', tracks.translated, tracks.roman, wordLyrics)) throw new Error('没有可用歌词');
                return true;
            } else if (lyricData?.nolyric || lyricData?.uncollected) {
                debugService.log(lyricData.nolyric ? '歌曲为纯音乐' : '歌曲暂无歌词', 'warn');
                if (!options.preserveLyrics) {
                    showLyricStatus(lyricData.nolyric ? '纯音乐，请欣赏' : '暂无歌词');
                    setArtistTag('网易云', metadataService.currentAudioQuality);
                }
                return false;
            } else {
                throw new Error('接口未返回歌词');
            }
        } catch (e) {
            if (!isCurrent() || e?.name === 'AbortError') return false;
            debugService.log('网易云歌词搜索失败：' + e.message, 'error');
            if (!options.preserveLyrics) {
                showLyricStatus('歌词搜索失败');
                setArtistTag('网易云', metadataService.currentAudioQuality);
            }
            return false;
        }
    }

    // 直接通过歌曲ID获取歌词（用于已知ID的网易云歌曲）
    async function fetchLyricById(songId) {
        // 支持外部传入AbortController
        const options = arguments.length > 1 && arguments[1] ? arguments[1] : {};
        const isCurrent = typeof options.isCurrent === 'function' ? options.isCurrent : () => true;
        let lyricSignal;
        if (options.signal) {
            lyricSignal = options.signal;
        } else {
            if (neteaseLyricAbortController) neteaseLyricAbortController.abort();
            neteaseLyricAbortController = new AbortController();
            lyricSignal = neteaseLyricAbortController.signal;
        }
        try {
            if (!isCurrent() || lyricSignal.aborted) return false;
            showLyricStatus('获取歌词...');
            let data = null;
            if (options.prefetched) {
                try { data = await options.prefetched; } catch (_) {}
                if (!isCurrent() || lyricSignal.aborted) return false;
            }
            // An invalid/failed prefetch falls back once; playback itself never awaits lyrics.
            if (!isLyricResponse(data)) data = await lyricRequests.load(songId, { signal: lyricSignal, priority: 'interactive' });
            if (!isCurrent() || lyricSignal.aborted) return false;
            if (data) {
                const tracks = selectNeteaseLyricTracks(data);
                const { wordLyrics } = tracks;
                if (tracks.original || wordLyrics) {
                    debugService.log('歌词已加载', 'success');
                    if (wordLyrics) debugService.log(`YRC 逐字歌词已加载：${wordLyrics.length} 行`, 'success');
                    recordingSource = options.matchSource;
                    recording = [songId, options.recording, Math.round(playbackService.playbackState?.duration * 10)];
                    parseAndRenderLyrics(tracks.original, '网易云', tracks.translated, tracks.roman, wordLyrics);
                    return true;
                } else if (data?.nolyric || data?.uncollected) {
                    showLyricStatus(data.nolyric ? '纯音乐，请欣赏' : '暂无歌词');
                    setArtistTag('网易云', metadataService.currentAudioQuality); // 纯音乐也显示标签
                    return false;
                }
            }
            showLyricStatus('暂无歌词');
            setArtistTag('网易云', metadataService.currentAudioQuality); // 暂无歌词也显示标签
            return false;
        } catch (e) {
            if (!isCurrent() || lyricSignal.aborted || e.name === 'AbortError') {
                // 切歌时中断，UI 将被重置，无需设置标签
                return false;
            }
            debugService.log('歌词获取失败：' + e.message, 'error');
            showLyricStatus('歌词获取失败');
            setArtistTag('网易云', metadataService.currentAudioQuality); // 失败也显示标签
            return false;
        }
    }

    function prepareLyricsPayload(text, transText, romaText, wordLyrics = null, allowEmpty = false) {
        const original = extractLyricsText(text);
        const translated = extractLyricsText(transText);
        const roman = extractLyricsText(romaText);
        const metadata = [];
        const plain = parseLyricsToArray(original, metadata);
        const translation = parseLyricsToArray(translated, metadata), pronunciation = parseLyricsToArray(roman, metadata);
        const { original: originalArr, translated: translatedArr, roman: romanArr, rows, syncRows, annotations } =
            buildLyricTimeline(plain, translation, pronunciation, wordLyrics);
        const credits = wordLyrics?.length
            ? (originalArr.length === 1 ? instrumentalCredits(originalArr, translatedArr, romanArr) : null)
            : instrumentalCredits(plain, translation, pronunciation);
        if (!allowEmpty && !originalArr.length && !translatedArr.length && !romanArr.length && !metadata.length) return null;
        return { original, translated, roman, originalArr, translatedArr, romanArr,
            metadata: [...metadata, ...annotations, ...(credits || [])], rows, syncRows, instrumental: credits !== null };
    }

    function commitPreparedLyrics(payload, source) {
        lyricRows = payload.rows;
        languages = lyricLanguages(lyricRows.length ? lyricRows : payload.originalArr, payload.translatedArr);
        originalLyricsText = payload.original;
        translatedLyricsText = payload.translated;
        romanLyricsText = payload.roman;
        originalLyricsArr = payload.originalArr;
        translatedLyricsArr = payload.translatedArr;
        romanLyricsArr = payload.romanArr;
        lyricMetadataArr = payload.metadata;
        instrumentalLyrics = payload.instrumental;
        syncRows = instrumentalLyrics ? null : payload.syncRows;
        const file = localLyricSession?.track?.file;
        sync.load(syncRows, recording || [file?.name, file?.size, file?.lastModified], recordingSource);

        updateLyricToggleUI();

        renderLyricsFromArrays(source);
        debugService.log(`歌词解析完成：原文 ${originalLyricsArr.length} 行，翻译 ${translatedLyricsArr.length} 行，注音 ${romanLyricsArr.length} 行${lyricMetadataArr.length ? `，歌曲信息 ${lyricMetadataArr.length} 行` : ''}`, 'success');
        return true;
    }

    function parseAndRenderLyrics(text, source, transText, romaText, wordLyrics = null) {
        const payload = prepareLyricsPayload(text, transText, romaText, wordLyrics, true);
        return payload ? commitPreparedLyrics(payload, source) : false;
    }

    // 刷新当前高亮行并将其居中（可被外部调用以立即更新）
    let _lastActiveLyric = null;

    function findActiveLyricIndex(now, force = false) {
        if (!lyrics.length) return -1;
        if (force || activeLyricIndex < 0 || now < lyricCursorTime || now - lyricCursorTime > 1) {
            let low = 0, high = lyrics.length;
            while (low < high) {
                const mid = (low + high) >>> 1;
                if (lyrics[mid].t <= now) low = mid + 1;
                else high = mid;
            }
            activeLyricIndex = Math.max(0, low - 1);
        } else {
            while (activeLyricIndex + 1 < lyrics.length && lyrics[activeLyricIndex + 1].t <= now) activeLyricIndex++;
        }
        lyricCursorTime = now;
        return activeLyricIndex;
    }

    function getNextLyricTime() {
        if (!isSyncedLyrics || activeLyricIndex < 0) return null;
        return lyrics[activeLyricIndex + 1]?.t ?? null;
    }

    function getNextLyricUpdateTime() {
        const next = getNextLyricTime();
        if (next === null || !playbackService.playbackState?.isPlaying || scrollAheadIndex === activeLyricIndex + 1
            || next - lyrics[activeLyricIndex].t <= LYRIC_SCROLL_LEAD_MS * 2 / 1000) return next;
        return next - LYRIC_SCROLL_LEAD_MS / 1000;
    }

    function refreshLyricHighlightAndCenter(force = false, position) {
        if (lyricUpdateFailed) return;
        try { updateLyricHighlightAndCenter(force, position); }
        catch (error) {
            lyricUpdateFailed = true;
            wordMotion?.reset();
            debugService.log(`歌词更新已暂停，重新加载歌词后恢复：${error?.message || error}`, 'error');
        }
    }

    function updateLyricHighlightAndCenter(force, position) {
        lyricViewport?.syncPlayback();
        if(!isSyncedLyrics || !lyrics || !lyrics.length) return;
        if (sync.checkGap(position)) force = true;
        const now = lyricTime(position);
        const continuous = !force && now >= lyricCursorTime && now - lyricCursorTime <= .25;
        if (force || !playbackService.playbackState?.isPlaying) scrollAheadIndex = -1;
        const previous = activeLyricIndex;
        const idx = findActiveLyricIndex(now, force);
        const displayIndex = lyrics[idx].index;
        const activeLine = domService.el.lyricBox.children[displayIndex];
        if(!activeLine) return;

        const next = getNextLyricTime(), updateAt = getNextLyricUpdateTime();
        // Anticipate only scrolling; highlighting and YRC still use the real playback time.
        if (!force && next !== null && updateAt < next && now >= updateAt && now < next) {
            scrollAheadIndex = idx + 1;
            if (continuous) lyricViewport?.anticipate(lyrics[idx + 1].index);
        }

        // 避免每帧重复读取 DOM 宽高属性和清空类名（导致 Layout Thrashing/重排风暴）
        if (!force && _lastActiveLyric === activeLine) { wordMotion?.sync(false, now); return; }

        if (_lastActiveLyric && _lastActiveLyric !== activeLine) debugService.monitor?.mark('换句');
        if (_lastActiveLyric) {
            _lastActiveLyric.classList.remove('active');
            _lastActiveLyric.removeAttribute('aria-current');
        } else {
            document.querySelectorAll('.lyric-line').forEach(l => l.classList.remove('active'));
        }
        activeLine.classList.add('active');
        activeLine.setAttribute('aria-current', 'true');
        _lastActiveLyric = activeLine;

        wordMotion?.activate(activeLine, force, continuous && idx === previous + 1, now);
        lyricViewport?.setActive(displayIndex, force);
    }

    let initialized = false;
    return {
        get localLyricSession() { return localLyricSession; },
        get neteaseSearchEnabled() { return neteaseSearchEnabled; },
        set neteaseSearchEnabled(value) { setNeteaseSearchEnabled(value); },
        resetTrackLyrics,
        showLyricStatus,
        get lyricDisplayMode() { return lyricDisplayMode; },
        flushOffsets: sync.flush,
        set lyricDisplayMode(value) { if (['original', 'both', 'roma'].includes(value)) lyricDisplayMode = value; },
        setLyricDisplayMode,
        get effectiveLyricDisplayMode() { return effectiveLyricMode(); },
        get originalLyricsArr() { return originalLyricsArr; },
        get translatedLyricsArr() { return translatedLyricsArr; },
        updateLyricToggleUI,
        cycleLyricDisplayMode,
        setArtistTag,
        renderLyricsFromArrays,
        cancelLocalLyricSession,
        createLocalLyricSession,
        isLocalLyricSessionCurrent,
        applyLocalLyricMetadata,
        updateLocalLyrics,
        readLrcFile,
        fetchLyricById,
        updateRecording(songId, identity, source) {
            if (!recording || recording[0] !== songId) return;
            recording = [songId, identity, Math.round(playbackService.playbackState.duration * 10)];
            recordingSource = source;
            sync.load(syncRows, recording, recordingSource);
        },
        prefetchLyricById: lyricRequests.prefetch,
        takePrefetchedLyric: lyricRequests.take,
        cancelLyricPrefetch: lyricRequests.cancelPrefetch,
        parseAndRenderLyrics,
        getNextLyricTime,
        getNextLyricUpdateTime() {
            const next = getNextLyricUpdateTime();
            return next === null ? null : audioTime(next);
        },
        refreshLyricHighlightAndCenter,
        syncWordLyricPlayback(seek = false) { wordMotion?.sync(true); sync.update(seek); },
        initialize() {
            if (initialized) return;
            initialized = true;
            sync.bind();
            lyricViewport = createLyricViewport(document.getElementById('lyrics-box'), {
                content: domService.el.lyricBox,
                returnButton: document.getElementById('lyric-return-current'),
                timeHint: document.getElementById('lyric-browse-time'),
                alignmentTarget: document.getElementById('cover-wrap'),
                layoutTarget: document.getElementById('playback-panel'),
                controlsTarget: document.querySelector('.controls-row'),
                isPlaying: () => playbackService.playbackState.isPlaying,
                audioTime,
                seek: time => {
                    if (!(playbackService.hasAudio ?? playbackService.audioBuffer) || time > playbackService.playbackState.duration) return false;
                    try {
                        playbackService.seekAudio(time);
                        if (!playbackService.playbackState.isPlaying && playbackService.startAudio(playbackService.getCurrentTime()) === false) return false;
                        refreshLyricHighlightAndCenter(true);
                        return true;
                    } catch (error) {
                        debugService.log(`歌词跳转失败：${error.message || error}`, 'warn');
                        return false;
                    }
                }
            });
            wordMotion = createWordLyricMotion(document.getElementById('lyrics-box'), {
                getTime: lyricTime,
                isPlaying: () => !!playbackService.playbackState?.isPlaying,
                isClockRunning: () => playbackService.audioContextRunning !== false,
                getTransportVersion: () => playbackService.transportVersion || 0
            });
            lyricViewport.setLines(domService.el.lyricBox.querySelectorAll('[data-lyric-time]'));
            refreshLyricHighlightAndCenter(true);
            updateLyricToggleUI();
            setNeteaseSearchEnabled(neteaseSearchEnabled);
        }
    };
}
