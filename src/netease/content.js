import { escapeHtml, fmtTime, toHttps } from '../shared/text.js';
import { createAccountRequest } from './account-request.js';
import { coverImageUrl } from '../shared/cover-url.js';
import { parseMusicRoute, positiveMusicInteger } from './routes.js';
import { normalizeMusicAlbum, normalizeMusicArtist, normalizeMusicSong } from './models.js';
import { createMusicImages } from './images.js';
import { createQueueFeedback } from './queue-feedback.js';
import { createFilter, filterItems, mergeArtistResults, searchableText } from './filter.js';

const MUSIC_PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m8 5 11 7-11 7Z"/></svg>';
const MUSIC_PAUSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 4H6v16h3zM18 4h-3v16h3z"/></svg>';

export function isSearchResponse(type, data) {
    const items = data?.result?.[type + 's'];
    const total = data?.result?.[type + 'Count'];
    return data?.code === 200 && (Array.isArray(items) || (items == null && total === 0));
}

export function isMusicStaticResponse(path, data) {
    const endpoint = new URL(path, 'https://music.invalid').pathname;
    if (endpoint === '/album') return !!data?.album && Array.isArray(data.songs);
    if (endpoint === '/artists') return !!(data?.artist || data?.data?.artist) || Array.isArray(data?.hotSongs);
    if (endpoint === '/artist/detail') return !!data?.data?.artist;
    if (endpoint === '/artist/top/song' || endpoint === '/artist/songs') return Array.isArray(data?.songs);
    if (endpoint === '/artist/album') return Array.isArray(data?.hotAlbums);
    if (endpoint === '/artist/mv') return Array.isArray(data?.mvs);
    return false;
}

export function createContent({
    api: apiService,
    auth: authService,
    browser: browserService,
    cache: cacheService,
    covers: coversService,
    debug: debugService,
    dom: domService,
    onlinePlaylist: onlinePlaylistService,
    playback: playbackService,
    playlistView: playlistViewService,
    prefetch: prefetchService,
    queue: queueService,
    transfer: transferService
} = {}) {
    const requestAccount = createAccountRequest({ api: apiService, auth: authService });
    const MUSIC_FALLBACK_COVER = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160"><rect width="160" height="160" rx="12" fill="#e8edf3"/><circle cx="80" cy="80" r="42" fill="#c7d2de"/><circle cx="80" cy="80" r="12" fill="#f8fbff"/></svg>');

    const MUSIC_FALLBACK_ARTIST = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160"><rect width="160" height="160" rx="80" fill="#e8edf3"/><circle cx="80" cy="62" r="28" fill="#c7d2de"/><path d="M31 145c5-31 24-48 49-48s44 17 49 48" fill="#c7d2de"/></svg>');

    const musicImages = createMusicImages({
        root: domService.neteaseBrowserScroll,
        isActive: () => domService.neteasePanel.classList.contains('show'),
        fallbackCover: MUSIC_FALLBACK_COVER,
        fallbackArtist: MUSIC_FALLBACK_ARTIST
    });
    const queueFeedback = createQueueFeedback({
        element: document.getElementById('music-queue-feedback'),
        isActive: () => domService.neteasePanel.classList.contains('show')
    });

    function observeMusicImages(root = domService.neteaseBrowserScroll) {
        musicImages.observe(root);
    }

    function musicArtistLinksHtml(artists) {
        const list = (artists || []).filter(artist => artist?.name);
        if (!list.length) return '<span>未知歌手</span>';
        return list.map((artist, index) => {
            const separator = index ? '<span class="music-separator">,</span>' : '';
            if (!artist.id) return `${separator}<span>${escapeHtml(artist.name)}</span>`;
            return `${separator}<button class="music-link" data-music-artist="${artist.id}">${escapeHtml(artist.name)}</button>`;
        }).join('');
    }

    function musicAlbumLinkHtml(album) {
        if (!album?.name) return '';
        if (!album.id) return `<span>${escapeHtml(album.name)}</span>`;
        return `<button class="music-link" data-music-album="${album.id}">${escapeHtml(album.name)}</button>`;
    }

    const MUSIC_CONTEXT_MAX_ENTRIES = 24;
    let playlistPreviewContext = null;
    let previewFilter;
    let artistLibrary;
    const artistSearches = new Map();

    function storeMusicContext(id, context) {
        browserService.musicBrowserState.contexts.delete(id);
        browserService.musicBrowserState.contexts.set(id, context);
        while (browserService.musicBrowserState.contexts.size > MUSIC_CONTEXT_MAX_ENTRIES) {
            browserService.musicBrowserState.contexts.delete(browserService.musicBrowserState.contexts.keys().next().value);
        }
    }

    function restorePlaylistPreviewContext() {
        const retained = playlistPreviewContext;
        if (!retained || !retained.container.contains(retained.firstRow)) return;
        storeMusicContext(retained.id, retained.context);
    }

    function getMusicActionContext(id) {
        const context = browserService.musicBrowserState.contexts.get(id);
        if (!context) debugService.log('歌曲列表状态已失效，请返回列表或重新加载后重试', 'warn');
        return context;
    }

    function getMusicContextStableKey(meta = {}) {
        if (meta.contextKey) return String(meta.contextKey);
        if (!meta.sourceType) return '';
        return [meta.sourceType, meta.sourceId || meta.title || '', meta.page || 0].join('|');
    }

    function registerMusicContext(songs, meta = {}, normalized = false) {
        const entries = normalized ? songs : (songs || []).map(normalizeMusicSong).filter(song => song.id);
        const stableKey = getMusicContextStableKey(meta);
        const id = stableKey ? `music-context-${stableKey}` : `music-context-${++browserService.musicBrowserState.contextSeed}`;
        storeMusicContext(id, { songs: entries, meta });
        return id;
    }

    function renderMusicSongRows(songs, container, meta = {}, queueSongs = songs) {
        const normalizedRows = (songs || []).map(normalizeMusicSong).filter(song => song.id);
        const queue = queueSongs === songs ? normalizedRows : (queueSongs || []).map(normalizeMusicSong).filter(song => song.id);
        const contextId = registerMusicContext(queue, meta, true);
        const queueIndexById = new Map();
        queue.forEach((song, index) => { if (!queueIndexById.has(song.id)) queueIndexById.set(song.id, index); });
        const fragment = document.createDocumentFragment();

        normalizedRows.forEach(song => {
            const queueIndex = queueIndexById.get(song.id) ?? 0;
            const item = document.createElement('div');
            item.className = 'netease-item';
            item.dataset.musicContext = contextId;
            item.dataset.musicIndex = String(queueIndex);
            const cover = coverImageUrl(song.picUrl, 120) || MUSIC_FALLBACK_COVER;
            const coverHtml = song.album.id
                ? `<button class="netease-item-cover-link music-image-frame" data-music-album="${song.album.id}" aria-label="打开专辑 ${escapeHtml(song.album.name)}"><img class="netease-item-cover" data-src="${escapeHtml(cover)}" loading="lazy" referrerpolicy="no-referrer" alt=""></button>`
                : `<span class="netease-item-cover-link music-image-frame"><img class="netease-item-cover" data-src="${escapeHtml(cover)}" loading="lazy" referrerpolicy="no-referrer" alt=""></span>`;
            item.innerHTML = `
                ${coverHtml}
                <div class="netease-item-info">
                    <button class="netease-item-name-btn" data-music-play aria-label="播放 ${escapeHtml(song.name)}">${escapeHtml(song.name)}</button>
                    <div class="netease-item-secondary">
                        ${musicArtistLinksHtml(song.artists)}
                        ${song.album.name && !(meta.sourceType === 'album' && song.album.id === meta.sourceId) ? `<span class="music-separator">&middot;</span>${musicAlbumLinkHtml(song.album)}` : ''}
                    </div>
                </div>
                <span class="netease-item-duration">${fmtTime(song.durationMs / 1000)}</span>
                <button class="netease-item-play" data-music-play aria-label="播放 ${escapeHtml(song.name)}">${MUSIC_PLAY_ICON}</button>`;
            const menu = document.createElement('details');
            menu.className = 'music-song-menu';
            menu.innerHTML = `<summary role="button" tabindex="0" aria-expanded="false" aria-label="歌曲选项：${escapeHtml(song.name)}" title="歌曲选项"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg></summary>
                <div class="music-song-options">
                    <button type="button" data-song-like="${song.id}" data-song-title="${escapeHtml(song.name)}"><span data-song-action-label>喜欢</span></button>
                    <button type="button" data-song-collect="${song.id}" data-song-title="${escapeHtml(song.name)}"><span data-song-action-label>收藏到歌单</span></button>
                    <button type="button" data-music-queue="next" aria-label="下一首播放">下一首播放</button>
                    <button type="button" data-music-queue="last" aria-label="加入队列">加入队列</button>
                    <button type="button" data-music-queue="from" aria-label="从这首连续播放">从这首连续播放</button>
                </div>`;
            item.appendChild(menu);
            fragment.appendChild(item);
        });
        container.appendChild(fragment);
        observeMusicImages(container);
        return contextId;
    }

    function renderMusicPagination(container, page, hasNext, onPage, total = 0) {
        if (page <= 1 && !hasNext) return;
        const pagination = document.createElement('div');
        pagination.className = 'music-pagination';
        const previous = document.createElement('button');
        previous.textContent = '上一页';
        previous.disabled = page <= 1;
        previous.onclick = () => onPage(page - 1);
        const label = document.createElement('span');
        label.textContent = total ? `第 ${page} 页，共 ${total} 项` : `第 ${page} 页`;
        const next = document.createElement('button');
        next.textContent = '下一页';
        next.disabled = !hasNext;
        next.onclick = () => onPage(page + 1);
        pagination.append(previous, label, next);
        container.appendChild(pagination);
    }

    async function activateOnlineMusicContext(contextId, selectedIndex = 0, shuffle = false) {
        const context = getMusicActionContext(contextId);
        if (!context?.songs?.length) return;
        if (!await queueService.confirmReplaceQueue()) return;
        let songs = context.songs.slice();
        let index = Math.max(0, Math.min(songs.length - 1, Number(selectedIndex) || 0));
        if (shuffle) {
            for (let i = songs.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [songs[i], songs[j]] = [songs[j], songs[i]];
            }
            index = 0;
        }
        prefetchService.cancelNextPreload();
        playbackService.beginPlaybackAction();
        queueService.replaceQueue(songs.map(song => ({
            name: `${song.name} - ${song.artists.map(artist => artist.name).join(', ')}`,
            netease: true,
            songId: song.id,
            songData: song.songData,
            context: { ...context.meta }
        })));
        playlistViewService.renderPlaylist();
        await queueService.playTrackFromPlaylist(index);
        updateMusicMiniPlayer();
    }

    function queueEntry(song, meta) {
        return { name: `${song.name}${song.artists.length ? ` - ${song.artists.map(artist => artist.name).join(', ')}` : ''}`,
            netease: true, songId: song.id, songData: song.songData, context: { ...meta } };
    }

    async function playSingleMusic(contextId, index) {
        const context = getMusicActionContext(contextId);
        const song = context?.songs[index];
        if (!song) return;
        await queueService.playTemporaryNow(queueEntry(song, context.meta));
    }

    function addMusicToQueue(contextId, index = null, next = false) {
        const context = getMusicActionContext(contextId);
        if (!context) return;
        const songs = index === null ? context.songs : [context.songs[index]].filter(Boolean);
        if (!songs.length) return;
        queueService.enqueueTemporary(songs.map(song => queueEntry(song, context.meta)), next);
        const message = songs.length === 1 ? (next ? '已设为下一首' : '已加入队列') : `已加入 ${songs.length} 首歌曲`;
        debugService.log(message, 'success');
        queueFeedback.show(message);
    }

    async function fetchMusicSearch(type, keyword, limit, offset, signal, forceRefresh = false) {
        const endpointTypes = { song: 1, album: 10, artist: 100 };
        const apiType = endpointTypes[type];
        if (!apiType) throw new Error('不支持的搜索类型');
        const path = `/cloudsearch?keywords=${encodeURIComponent(keyword)}&type=${apiType}&limit=${limit}&offset=${offset}`;
        const json = await transferService.withRequestTimeout(signal, 12000, '搜索超时', requestSignal =>
            cacheService.cachedFetchJson(apiService.buildApiUrl(path), { signal: requestSignal, useQueue: true, priority: 'interactive',
                cachePredicate: data => isSearchResponse(type, data), forceRefresh }, 300_000));
        if (!isSearchResponse(type, json)) throw new Error('搜索接口返回异常');
        if (type === 'song') return { items: json.result.songs || [], total: Number(json.result.songCount || 0) };
        if (type === 'album') return { items: json.result.albums || [], total: Number(json.result.albumCount || 0) };
        return { items: json.result.artists || [], total: Number(json.result.artistCount || 0) };
    }

    function renderMusicAlbumCards(albums, container) {
        const grid = document.createElement('div');
        grid.className = 'music-card-grid';
        (albums || []).map(normalizeMusicAlbum).filter(album => album.id).forEach(album => {
            const card = document.createElement('div');
            card.className = 'music-card';
            const cover = coverImageUrl(album.picUrl, 320) || MUSIC_FALLBACK_COVER;
            card.innerHTML = `
                <button class="music-card-button" data-music-album="${album.id}" aria-label="打开专辑 ${escapeHtml(album.name)}">
                    <span class="music-image-frame music-card-artwork"><img class="music-card-image" data-src="${escapeHtml(cover)}" loading="lazy" referrerpolicy="no-referrer" alt=""></span>
                    <div class="music-card-title">${escapeHtml(album.name)}</div>
                </button>
                <div class="music-card-subtitle">${musicArtistLinksHtml(album.artists)}</div>`;
            grid.appendChild(card);
        });
        container.appendChild(grid);
        observeMusicImages(grid);
    }

    function renderMusicArtistCards(artists, container) {
        const grid = document.createElement('div');
        grid.className = 'music-card-grid';
        (artists || []).map(normalizeMusicArtist).filter(artist => artist.id).forEach(artist => {
            const card = document.createElement('div');
            card.className = 'music-card artist';
            const cover = coverImageUrl(artist.picUrl, 320) || MUSIC_FALLBACK_ARTIST;
            card.innerHTML = `
                <button class="music-card-button" data-music-artist="${artist.id}" aria-label="打开歌手 ${escapeHtml(artist.name)}">
                    <span class="music-image-frame music-card-artwork"><img class="music-card-image" data-src="${escapeHtml(cover)}" loading="lazy" referrerpolicy="no-referrer" alt=""></span>
                    <div class="music-card-title">${escapeHtml(artist.name)}</div>
                    <div class="music-card-subtitle">${artist.albumSize ? `${artist.albumSize} 张专辑` : '歌手'}</div>
                </button>`;
            grid.appendChild(card);
        });
        container.appendChild(grid);
        observeMusicImages(grid);
    }

    function createMusicSection(title, more = null) {
        const section = document.createElement('section');
        section.className = 'music-section';
        const header = document.createElement('div');
        header.className = 'music-section-header';
        header.innerHTML = `<h4 class="music-section-title">${escapeHtml(title)}</h4>`;
        if (more) {
            const button = document.createElement('button');
            button.className = 'music-section-more';
            button.textContent = '查看全部';
            button.onclick = more;
            header.appendChild(button);
        }
        section.appendChild(header);
        return section;
    }

    async function searchNeteaseSongs(keyword, type = 'all', page = 1, token = browserService.musicBrowserState.navToken, signal = browserService.musicBrowserState.controller?.signal) {
        const query = String(keyword || '').trim().slice(0, 200);
        if (!query) return;
        musicImages.clear(domService.searchResults);
        domService.searchResults.innerHTML = '<div class="netease-loading">搜索中...</div>';
        const hash = window.location.hash;
        try {
            if (type === 'all') {
                domService.searchResults.replaceChildren();
                const current = () => browserService.currentMusicNavigationIs(token, hash);
                const load = async (section, name, kind, forceRefresh = false) => {
                    const status = document.createElement('div');
                    status.className = 'netease-loading';
                    status.textContent = '搜索中...';
                    section.appendChild(status);
                    let result;
                    try {
                        result = await fetchMusicSearch(kind, query, kind === 'song' ? 8 : 6, 0, signal, forceRefresh);
                    } catch {
                        if (!current()) return;
                        status.className = 'music-browser-state';
                        status.textContent = name + '加载失败 ';
                        const retry = document.createElement('button');
                        retry.className = 'music-retry-btn';
                        retry.textContent = '重试';
                        retry.onclick = () => { status.remove(); void load(section, name, kind, true); };
                        status.appendChild(retry);
                        return;
                    }
                    if (!current()) return;
                    if (!result.items.length) {
                        status.className = 'netease-empty';
                        status.textContent = '没有结果';
                        return;
                    }
                    status.remove();
                    if (kind === 'song') renderMusicSongRows(result.items, section, { sourceType: 'search', title: query });
                    else if (kind === 'album') renderMusicAlbumCards(result.items, section);
                    else renderMusicArtistCards(result.items, section);
                    observeMusicImages(section);
                };
                await Promise.all([['歌曲', 'song'], ['专辑', 'album'], ['歌手', 'artist']].map(([name, kind]) => {
                    const section = createMusicSection(name, () => browserService.navigateMusic({ kind: 'search', q: query, type: kind, page: 1 }));
                    domService.searchResults.appendChild(section);
                    return load(section, name, kind);
                }));
                return;
            }

            const limit = 30;
            const result = await fetchMusicSearch(type, query, limit, (page - 1) * limit, signal);
            if (!browserService.currentMusicNavigationIs(token, hash)) return;
            domService.searchResults.innerHTML = '';
            if (!result.items.length) {
                domService.searchResults.innerHTML = '<div class="netease-empty">没有找到相关内容</div>';
                return;
            }
            if (type === 'song') renderMusicSongRows(result.items, domService.searchResults, { sourceType: 'search', title: query, page });
            else if (type === 'album') renderMusicAlbumCards(result.items, domService.searchResults);
            else renderMusicArtistCards(result.items, domService.searchResults);
            renderMusicPagination(
                domService.searchResults,
                page,
                page * limit < result.total,
                nextPage => browserService.navigateMusic({ kind: 'search', q: query, type, page: nextPage }),
                result.total
            );
        } finally {
            if (browserService.currentMusicNavigationIs(token, hash)) domService.searchBtn.disabled = false;
        }
    }

    // 歌单预览沿用本地分页，但歌曲行接入统一的实体跳转和播放队列。
    function renderSongList(songs, container, page = 0) {
        onlinePlaylistService.currentPlaylistSongs = songs;
        const visit = browserService.musicBrowserState.visit;
        if (visit && container.parentElement && browserService.musicBrowserState.route?.kind === 'playlist-import') {
            if (previewFilter?.visit !== visit) {
                previewFilter?.bar.remove();
                const keys = new WeakMap();
                const text = item => {
                    if (!keys.has(item)) keys.set(item, searchableText(item));
                    return keys.get(item);
                };
                const widget = createFilter(visit, '搜索已加载的歌曲', (query, status) => {
                    const all = onlinePlaylistService.currentPlaylistSongs;
                    const matched = query ? filterItems(all, query, text) : all;
                    status.textContent = query ? matched.length + ' / ' + all.length : '';
                    const pageKey = query ? 'filterPage' : 'previewPage';
                    const show = index => {
                        visit[pageKey] = index;
                        paintPreview(matched, container, index, show);
                    };
                    const last = Math.max(0, Math.ceil(matched.length / onlinePlaylistService.SONGS_PER_PAGE) - 1);
                    show(Math.min(visit[pageKey] || 0, last));
                });
                previewFilter = { ...widget, visit };
                container.parentElement.insertBefore(widget.bar, container);
            }
            previewFilter.bar.hidden = container.hidden || !songs.length;
            previewFilter.refresh();
            return;
        }
        paintPreview(songs, container, page, index => renderSongList(songs, container, index));
    }

    function paintPreview(songs, container, page, show) {
        renderSongList._page = page;
        onlinePlaylistService.currentPage = page;
        const start = page * onlinePlaylistService.SONGS_PER_PAGE;
        const pageSongs = songs.slice(start, start + onlinePlaylistService.SONGS_PER_PAGE);
        const normalized = pageSongs.map(normalizeMusicSong).filter(song => song.id);
        const key = JSON.stringify(normalized.map(song => [song.id, song.name, song.durationMs, song.album.id,
            song.album.name, song.picUrl, song.artists.map(artist => [artist.id, artist.name])]));
        const retained = playlistPreviewContext;
        if (retained?.container === container && retained.page === page && retained.key === key && container.contains(retained.firstRow)) {
            retained.context = { ...retained.context, songs: normalized };
            storeMusicContext(retained.id, retained.context);
            const pagination = container.querySelector('.music-pagination');
            if (pagination) container.removeChild(pagination);
        } else {
            musicImages.clear(container);
            container.innerHTML = '';
            const id = renderMusicSongRows(pageSongs, container, { sourceType: 'playlist-preview', page }, pageSongs);
            const firstRow = container.querySelector('.netease-item');
            playlistPreviewContext = firstRow ? { container, firstRow, id, page, key, context: browserService.musicBrowserState.contexts.get(id) } : null;
        }
        renderMusicPagination(
            container,
            page + 1,
            start + onlinePlaylistService.SONGS_PER_PAGE < songs.length,
            nextPage => show(nextPage - 1),
            songs.length
        );
    }


    async function fetchMusicStatic(path, signal, ttl = 1_800_000, options = {}) {
        const requestOptions = {
            useQueue: true,
            priority: options.priority || 'interactive',
            cacheScope: options.cacheScope || 'public',
            staleWhileRevalidate: true,
            cachePredicate: data => isMusicStaticResponse(path, data),
            forceRefresh: !!options.forceRefresh
        };
        if (signal) requestOptions.signal = signal;
        const json = await cacheService.cachedFetchJson(apiService.buildApiUrl(path), requestOptions, ttl);
        if (!json || (json.code !== undefined && json.code !== 200)) throw new Error(json?.message || '接口返回异常');
        return json;
    }

    async function fetchMusicDynamic(path, signal, options = {}) {
        const snapshot = authService.captureAuthSnapshot();
        const requestOptions = {
            useQueue: true,
            priority: options.priority || 'interactive',
            cacheScope: 'account',
            accountCookie: snapshot.cookie,
            forceRefresh: !!options.forceRefresh
        };
        if (signal) requestOptions.signal = signal;
        const json = await cacheService.cachedFetchJson(
            apiService.buildApiUrl(path),
            requestOptions,
            15_000
        );
        if (!authService.isAuthSnapshotCurrent(snapshot)) throw new DOMException('stale account response', 'AbortError');
        if (json?.code !== 200) throw new Error(json?.message || '状态接口返回异常');
        return json;
    }

    function fetchMusicDynamicShared(path, options = {}) {
        return fetchMusicDynamic(path, options.signal || null, options);
    }

    function formatMusicCount(value) {
        const number = Number(value || 0);
        if (number >= 100000000) return `${(number / 100000000).toFixed(number >= 1000000000 ? 0 : 1)}亿`;
        if (number >= 10000) return `${(number / 10000).toFixed(number >= 100000 ? 0 : 1)}万`;
        return String(number);
    }

    function renderMusicMvCards(mvs, container) {
        const grid = document.createElement('div');
        grid.className = 'music-card-grid';
        (mvs || []).filter(mv => positiveMusicInteger(mv.id, 0)).forEach(mv => {
            const image = toHttps(mv.imgurl || mv.cover || mv.coverUrl || '');
            const card = document.createElement('div');
            card.className = 'music-card mv';
            card.innerHTML = `
                <a class="music-card-button" href="https://music.163.com/#/mv?id=${positiveMusicInteger(mv.id, 0)}" target="_blank" rel="noopener noreferrer" aria-label="在网易云音乐打开 MV ${escapeHtml(mv.name || '')}">
                    <span class="music-image-frame music-card-artwork"><img class="music-card-image" data-src="${escapeHtml(image || MUSIC_FALLBACK_COVER)}" loading="lazy" referrerpolicy="no-referrer" alt=""></span>
                    <div class="music-card-title">${escapeHtml(mv.name || '未命名 MV')}</div>
                    <div class="music-card-subtitle">${mv.playCount ? `${formatMusicCount(mv.playCount)} 次播放` : 'MV'}</div>
                </a>`;
            grid.appendChild(card);
        });
        container.appendChild(grid);
        observeMusicImages(grid);
    }

    function musicEntityActionsHtml(contextId, options = {}) {
        const playDisabled = contextId ? '' : 'disabled';
        const subscriptionState = options.subscriptionState || (options.subscriptionAvailable === false ? 'loading' : 'known');
        const subscriptionDisabled = subscriptionState === 'loading' ? 'disabled' : '';
        const subscriptionLabel = subscriptionState === 'unknown'
            ? '重试状态'
            : (options.active ? options.activeLabel : options.inactiveLabel);
        const followButton = options.subscriptionType ? `
            <button class="music-action-btn" data-music-subscription="${options.subscriptionType}" data-music-subscription-state="${subscriptionState}" data-music-id="${options.entityId}" data-active="${options.active ? 'true' : 'false'}" ${subscriptionDisabled}>
                ${subscriptionLabel}
            </button>` : '';
        return `
            <div class="music-entity-actions">
                <button class="music-action-btn primary" data-music-play-context="${escapeHtml(contextId || '')}" ${playDisabled}>${browserService.musicBrowserState.contexts.get(contextId)?.meta.sourceType === 'album' ? '播放专辑' : '播放全部'}</button>
                <button class="music-action-btn" data-music-shuffle-context="${escapeHtml(contextId || '')}" ${playDisabled}>随机播放</button>
                <button class="music-action-btn" data-music-add-context="${escapeHtml(contextId || '')}" ${playDisabled}>加入队列</button>
                ${followButton}
            </div>`;
    }

    async function renderMusicAlbumPage(route, token, signal, options = {}) {
        const hash = window.location.hash;
        musicImages.clear(domService.neteaseBrowserView);
        domService.neteaseBrowserView.innerHTML = '<div class="netease-loading">正在载入专辑...</div>';
        const [albumResult, dynamicResult] = await Promise.allSettled([
            fetchMusicStatic(`/album?id=${route.id}`, signal, 1_800_000, options),
            fetchMusicDynamic(`/album/detail/dynamic?id=${route.id}`, signal, options)
        ]);
        if (!browserService.currentMusicNavigationIs(token, hash)) return;
        if (albumResult.status === 'rejected') throw albumResult.reason;
        const data = albumResult.value;
        if (!data.album) throw new Error('没有找到这张专辑');
        const album = normalizeMusicAlbum(data.album);
        const songs = data.songs || [];
        const dynamic = dynamicResult.status === 'fulfilled' ? dynamicResult.value : null;
        const contextId = songs.length ? registerMusicContext(songs, { sourceType: 'album', sourceId: album.id, title: album.name }) : '';
        const year = album.publishTime ? new Date(album.publishTime).getFullYear() : '';
        const meta = [album.subType, year, songs.length ? `${songs.length} 首歌曲` : '', album.company].filter(Boolean).join(' · ');
        const cover = coverImageUrl(album.picUrl, 512) || MUSIC_FALLBACK_COVER;
        domService.neteasePageTitle.textContent = album.name;
        domService.neteaseBrowserView.innerHTML = `
            <section class="music-entity-hero">
                <img class="music-entity-cover" src="${escapeHtml(cover)}" referrerpolicy="no-referrer" alt="${escapeHtml(album.name)}">
                <div class="music-entity-info">
                    <div class="music-entity-kind">专辑</div>
                    <h2 class="music-entity-name">${escapeHtml(album.name)}</h2>
                    <div class="music-entity-meta">${musicArtistLinksHtml(album.artists)}${meta ? `<br>${escapeHtml(meta)}` : ''}${dynamic?.subCount ? `<br>${formatMusicCount(dynamic.subCount)} 人收藏` : ''}</div>
                </div>
                ${album.description ? `<p class="music-entity-description">${escapeHtml(album.description)}</p>` : ''}
                ${musicEntityActionsHtml(contextId, {
                    subscriptionType: 'album', entityId: album.id, active: !!dynamic?.isSub,
                    activeLabel: '取消收藏', inactiveLabel: '收藏',
                    subscriptionState: dynamicResult.status === 'fulfilled' ? 'known' : (authService.neteaseUser ? 'unknown' : 'guest')
                })}
            </section>`;
        domService.neteaseBrowserView.querySelector('.music-entity-cover').addEventListener('error', event => { event.currentTarget.src = MUSIC_FALLBACK_COVER; }, { once: true });

        const tracksSection = createMusicSection('曲目');
        if (songs.length) {
            renderMusicSongRows(songs, tracksSection, { sourceType: 'album', sourceId: album.id, title: album.name }, songs);
            const rows = tracksSection.querySelectorAll('.netease-item');
            const entries = songs.filter(song => positiveMusicInteger(song.id)).map((song, index) =>
                ({ song, row: rows[index], text: searchableText(song) }));
            const play = filterPlayButton();
            const filter = createFilter(browserService.musicBrowserState.visit, '搜索专辑内歌曲', (query, status) => {
                const results = filterItems(entries, query, entry => entry.text);
                const visible = new Set(results);
                entries.forEach(entry => { entry.row.hidden = !visible.has(entry); });
                status.textContent = query ? results.length + ' / ' + entries.length : '';
                play.hidden = !query || !results.length;
                play.onclick = () => playResults(results.map(entry => entry.song), album.name);
            });
            filter.bar.appendChild(play);
            tracksSection.querySelector('.music-section-header').appendChild(filter.bar);
            if (browserService.musicBrowserState.visit.filter) filter.refresh();
        }
        else tracksSection.insertAdjacentHTML('beforeend', '<div class="netease-empty">这张专辑没有可用曲目</div>');
        domService.neteaseBrowserView.appendChild(tracksSection);
    }

    function filterPlayButton() {
        const play = document.createElement('button');
        play.className = 'music-section-more';
        play.textContent = '播放结果';
        play.hidden = true;
        return play;
    }

    function playResults(songs, title) {
        return activateOnlineMusicContext(registerMusicContext(songs, { sourceType: 'filtered', title }));
    }

    function artistSubnavHtml(route) {
        const tabs = [
            ['overview', '概览'], ['songs', '全部歌曲'], ['albums', '专辑 / EP'], ['mvs', 'MV']
        ];
        return `<nav class="music-subnav" aria-label="歌手内容">${tabs.map(([view, label]) => `
            <button class="music-subnav-btn ${route.view === view ? 'active' : ''}" data-music-artist-view="${view}" data-music-id="${route.id}" aria-current="${route.view === view ? 'page' : 'false'}">${label}</button>`).join('')}</nav>`;
    }

    function musicPartialFailure(label, retryView = '') {
        const retryAttribute = retryView
            ? `data-music-retry-view="${escapeHtml(retryView)}"`
            : 'data-music-reload';
        return `<div class="music-browser-state">${escapeHtml(label)}加载失败<br><button class="music-retry-btn" ${retryAttribute}>重试</button></div>`;
    }

    function fulfilledMusicResult(value) {
        return { status: 'fulfilled', value };
    }

    async function fetchArtistBaseData(artistId, signal, options = {}) {
        const baseOptions = {
            ...options,
            forceRefresh: !!options.forceRefresh || !!options.forceRefreshBase
        };
        let aggregate = null;
        let aggregateError = null;
        try {
            aggregate = await fetchMusicStatic(`/artists?id=${artistId}`, signal, 1_800_000, baseOptions);
        } catch (error) {
            if (error?.name === 'AbortError') throw error;
            aggregateError = error;
        }

        const aggregateArtist = aggregate?.artist || aggregate?.data?.artist || null;
        const aggregateSongs = Array.isArray(aggregate?.hotSongs) ? aggregate.hotSongs : null;
        let detailResult = aggregateArtist
            ? fulfilledMusicResult({ code: 200, data: { artist: aggregateArtist } })
            : null;
        let topResult = aggregateSongs
            ? fulfilledMusicResult({ code: 200, songs: aggregateSongs, more: false })
            : null;

        const fallbackTasks = [];
        if (!detailResult) {
            fallbackTasks.push({
                type: 'detail',
                promise: fetchMusicStatic(`/artist/detail?id=${artistId}`, signal, 1_800_000, baseOptions)
            });
        }
        if (!topResult) {
            fallbackTasks.push({
                type: 'top',
                promise: fetchMusicStatic(`/artist/top/song?id=${artistId}`, signal, 1_800_000, baseOptions)
            });
        }
        if (fallbackTasks.length) {
            const settled = await Promise.allSettled(fallbackTasks.map(task => task.promise));
            settled.forEach((result, index) => {
                const task = fallbackTasks[index];
                if (task.type === 'detail') detailResult = result;
                else topResult = result;
            });
        }

        return {
            detailResult: detailResult || { status: 'rejected', reason: aggregateError || new Error('没有找到这位歌手') },
            topResult: topResult || { status: 'rejected', reason: aggregateError || new Error('热门歌曲加载失败') }
        };
    }

    async function fetchArtistViewData(route, signal, options = {}) {
        const forcedViews = options.forceRefreshViews instanceof Set ? options.forceRefreshViews : new Set();
        if (route.view === 'overview') {
            const albumsPath = `/artist/album?id=${route.id}&limit=30&offset=0`;
            const mvsPath = `/artist/mv?id=${route.id}&limit=30&offset=0`;
            const [albumsResult, mvsResult] = await Promise.allSettled([
                fetchMusicStatic(albumsPath, signal, 1_800_000, {
                    ...options,
                    forceRefresh: forcedViews.has('albums')
                }),
                fetchMusicStatic(mvsPath, signal, 1_800_000, {
                    ...options,
                    forceRefresh: forcedViews.has('mvs')
                })
            ]);
            return { albumsResult, mvsResult };
        }

        const limit = route.view === 'songs' ? 50 : 30;
        const endpoint = route.view === 'songs'
            ? `/artist/songs?id=${route.id}&order=hot&limit=${limit}&offset=${(route.page - 1) * limit}`
            : route.view === 'albums'
                ? `/artist/album?id=${route.id}&limit=${limit}&offset=${(route.page - 1) * limit}`
                : `/artist/mv?id=${route.id}&limit=${limit}&offset=${(route.page - 1) * limit}`;
        const result = await fetchMusicStatic(endpoint, signal, 1_800_000, {
            ...options,
            forceRefresh: !!options.forceRefresh || forcedViews.has(route.view)
        });
        return { result };
    }

    function updateArtistSubnav(route) {
        domService.neteaseBrowserView.querySelectorAll('[data-music-artist-view]').forEach(button => {
            const active = button.dataset.musicArtistView === route.view;
            button.classList.toggle('active', active);
            button.setAttribute('aria-current', active ? 'page' : 'false');
        });
    }

    function updateArtistDynamicState(session, dynamic) {
        if (!dynamic || !session) return;
        session.dynamic = dynamic;
        const button = domService.neteaseBrowserView.querySelector(`[data-music-subscription="artist"][data-music-id="${session.id}"]`);
        if (!button) return;
        const followed = !!dynamic.followed;
        button.dataset.active = followed ? 'true' : 'false';
        button.dataset.musicSubscriptionState = 'known';
        button.disabled = false;
        button.textContent = followed ? '取消关注' : '关注';
    }

    function updateArtistDynamicUnavailable(session) {
        if (!session) return;
        const button = domService.neteaseBrowserView.querySelector(`[data-music-subscription="artist"][data-music-id="${session.id}"]`);
        if (!button) return;
        const loggedIn = !!(authService.neteaseUser && authService.neteaseCookie);
        button.dataset.musicSubscriptionState = loggedIn ? 'unknown' : 'guest';
        button.disabled = false;
        button.textContent = loggedIn ? '重试状态' : '关注';
    }

    function createArtistSession(baseData, artistId) {
        const detail = baseData.detailResult.status === 'fulfilled'
            ? baseData.detailResult.value?.data?.artist
            : null;
        if (!detail) {
            throw baseData.detailResult.reason || new Error('没有找到这位歌手');
        }
        const artist = normalizeMusicArtist(detail);
        // Keep loaded pages when following an album link and returning to this artist.
        if (artistLibrary?.id !== artistId || artistLibrary.expires < Date.now()) {
            artistLibrary = { id: artistId, songs: new Map(), albums: new Map(), expires: Date.now() + 1_800_000 };
        }
        const topSongs = baseData.topResult.status === 'fulfilled'
            ? (baseData.topResult.value?.songs || [])
            : [];
        const topContextId = topSongs.length
            ? registerMusicContext(topSongs, { sourceType: 'artist-top', sourceId: artist.id, title: artist.name })
            : '';
        return {
            id: artistId,
            artist,
            songs: artistLibrary.songs,
            albums: artistLibrary.albums,
            topSongs,
            topContextId,
            topError: baseData.topResult.status === 'rejected' ? baseData.topResult.reason : null,
            dynamic: null
        };
    }

    function renderArtistShell(session, route, dynamic = null) {
        const { artist, topSongs, topContextId } = session;
        const cover = coverImageUrl(artist.picUrl, 512) || MUSIC_FALLBACK_ARTIST;
        const meta = [
            `${artist.musicSize || topSongs.length} 首歌曲`,
            artist.albumSize ? `${artist.albumSize} 张专辑` : '',
            artist.mvSize ? `${artist.mvSize} 个 MV` : ''
        ].filter(Boolean).join(' · ');
        domService.neteasePageTitle.textContent = artist.name;
        domService.neteaseBrowserView.dataset.musicEntityKind = 'artist';
        domService.neteaseBrowserView.dataset.musicEntityId = String(artist.id);
        domService.neteaseBrowserView.innerHTML = `
            <section class="music-entity-hero">
                <img class="music-entity-cover artist" src="${escapeHtml(cover)}" referrerpolicy="no-referrer" alt="${escapeHtml(artist.name)}">
                <div class="music-entity-info">
                    <div class="music-entity-kind">歌手</div>
                    <h2 class="music-entity-name">${escapeHtml(artist.name)}</h2>
                    <div class="music-entity-meta">${escapeHtml(meta)}</div>
                </div>
                ${artist.briefDesc ? `<p class="music-entity-description">${escapeHtml(artist.briefDesc)}</p>` : ''}
                ${musicEntityActionsHtml(topContextId, {
                    subscriptionType: 'artist', entityId: artist.id, active: !!dynamic?.followed,
                    activeLabel: '取消关注', inactiveLabel: '关注',
                    subscriptionState: dynamic ? 'known' : (authService.neteaseUser ? 'loading' : 'guest')
                })}
            </section>
            ${artistSubnavHtml(route)}
            <div id="music-artist-content" aria-live="polite"></div>`;
        const image = domService.neteaseBrowserView.querySelector('.music-entity-cover');
        image?.addEventListener('error', event => { event.currentTarget.src = MUSIC_FALLBACK_ARTIST; }, { once: true });
        updateArtistSubnav(route);
        if (dynamic) updateArtistDynamicState(session, dynamic);
    }

    function artistFilter(session, route, content, items) {
        const songs = route.view === 'songs';
        const visit = browserService.musicBrowserState.visit;
        const artist = session.artist;
        const pool = session[route.view];
        for (const item of items) pool.set(Number(item.id), item);
        const original = document.createElement('div'), results = document.createElement('div');
        original.append(...content.childNodes);
        const more = document.createElement('button'), play = filterPlayButton();
        more.className = 'music-section-more';
        more.textContent = '搜索更多';
        const filter = createFilter(visit, songs ? '搜索已加载的歌曲' : '搜索已加载的专辑', (query, status) => {
            original.hidden = !!query;
            results.hidden = !query;
            more.hidden = !query;
            more.onclick = null;
            if (artistSearches.get(visit)?.query !== query) artistSearches.delete(visit);
            play.hidden = true;
            musicImages.clear(results);
            results.replaceChildren();
            if (!query) { status.textContent = ''; return; }
            const local = filterItems([...pool.values()], query);
            const paint = (matches, online = false) => {
                status.textContent = online ? '共 ' + matches.length + ' 项' : matches.length + ' / ' + pool.size;
                play.hidden = !songs || !matches.length;
                play.onclick = () => playResults(matches, artist.name);
                function show(page) {
                    visit.filterPage = page;
                    musicImages.clear(results);
                    results.replaceChildren();
                    const slice = matches.slice(page * 50, (page + 1) * 50);
                    if (!matches.length) results.innerHTML = '<div class="netease-empty">未找到匹配项</div>';
                    else if (songs) renderMusicSongRows(slice, results, { sourceType: 'artist-filter', sourceId: artist.id, title: artist.name });
                    else renderMusicAlbumCards(slice, results);
                    renderMusicPagination(results, page + 1, (page + 1) * 50 < matches.length, p => show(p - 1), matches.length);
                }
                show(Math.min(visit.filterPage || 0, Math.max(0, Math.ceil(matches.length / 50) - 1)));
            };
            const cached = artistSearches.get(visit);
            if (cached) {
                paint(mergeArtistResults(local, cached.items, artist.id), true);
                more.hidden = true;
                return;
            }
            paint(local);
            more.disabled = false;
            more.onclick = async () => {
                const own = more.onclick;
                more.disabled = true;
                status.textContent = '搜索中…';
                try {
                    const data = await fetchMusicSearch(songs ? 'song' : 'album', artist.name + ' ' + query, 50, 0,
                        browserService.musicBrowserState.controller.signal);
                    if (own !== more.onclick || !more.isConnected || more.hidden) return;
                    artistSearches.set(visit, { query, items: data.items });
                    if (artistSearches.size > 6) artistSearches.delete(artistSearches.keys().next().value);
                    paint(mergeArtistResults(local, data.items, artist.id), true);
                    more.hidden = true;
                } catch (error) {
                    if (own === more.onclick && error.name !== 'AbortError') status.textContent = '搜索失败，请重试';
                } finally {
                    if (own === more.onclick) more.disabled = false;
                }
            };
        });
        filter.bar.append(more, play);
        content.append(filter.bar, original, results);
        filter.refresh();
    }

    function renderArtistContent(session, route, viewData, token, hash) {
        if (!browserService.currentMusicNavigationIs(token, hash)) return;
        const content = domService.neteaseBrowserView.querySelector('#music-artist-content');
        if (!content) return;
        musicImages.clear(content);
        content.innerHTML = '';
        const { artist, topSongs, topError } = session;

        if (route.view === 'overview') {
            for (const item of viewData.albumsResult.value?.hotAlbums || []) session.albums.set(Number(item.id), item);
            const songsSection = createMusicSection('热门歌曲', () => browserService.navigateMusic({ kind: 'artist', id: artist.id, view: 'songs', page: 1 }));
            if (topSongs.length) renderMusicSongRows(topSongs.slice(0, 10), songsSection, { sourceType: 'artist-top', sourceId: artist.id, title: artist.name }, topSongs);
            else if (topError) songsSection.insertAdjacentHTML('beforeend', musicPartialFailure('热门歌曲', 'top'));
            else songsSection.insertAdjacentHTML('beforeend', '<div class="netease-empty">暂无歌曲</div>');
            content.appendChild(songsSection);

            const albumsSection = createMusicSection('专辑与 EP', () => browserService.navigateMusic({ kind: 'artist', id: artist.id, view: 'albums', page: 1 }));
            if (viewData.albumsResult.status === 'rejected') albumsSection.insertAdjacentHTML('beforeend', musicPartialFailure('专辑', 'albums'));
            else if (viewData.albumsResult.value.hotAlbums?.length) renderMusicAlbumCards(viewData.albumsResult.value.hotAlbums.slice(0, 6), albumsSection);
            else albumsSection.insertAdjacentHTML('beforeend', '<div class="netease-empty">暂无专辑</div>');
            content.appendChild(albumsSection);

            const mvsSection = createMusicSection('MV', () => browserService.navigateMusic({ kind: 'artist', id: artist.id, view: 'mvs', page: 1 }));
            if (viewData.mvsResult.status === 'rejected') mvsSection.insertAdjacentHTML('beforeend', musicPartialFailure('MV', 'mvs'));
            else if (viewData.mvsResult.value.mvs?.length) renderMusicMvCards(viewData.mvsResult.value.mvs.slice(0, 6), mvsSection);
            else mvsSection.insertAdjacentHTML('beforeend', '<div class="netease-empty">暂无 MV</div>');
            content.appendChild(mvsSection);
            return;
        }

        const extra = viewData.result;
        if (route.view === 'songs') {
            const songs = extra.songs || [];
            if (songs.length) renderMusicSongRows(songs, content, { sourceType: 'artist-songs', sourceId: artist.id, title: artist.name, page: route.page }, songs);
            else content.innerHTML = '<div class="netease-empty">这一页没有歌曲</div>';
            renderMusicPagination(content, route.page, !!extra.more, page => browserService.navigateMusic({ kind: 'artist', id: artist.id, view: 'songs', page }), Number(extra.total || 0));
            artistFilter(session, route, content, [...topSongs, ...songs]);
        } else if (route.view === 'albums') {
            const albums = extra.hotAlbums || [];
            if (albums.length) renderMusicAlbumCards(albums, content);
            else content.innerHTML = '<div class="netease-empty">这一页没有专辑</div>';
            renderMusicPagination(content, route.page, !!extra.more, page => browserService.navigateMusic({ kind: 'artist', id: artist.id, view: 'albums', page }));
            artistFilter(session, route, content, albums);
        } else {
            const mvs = extra.mvs || [];
            if (mvs.length) renderMusicMvCards(mvs, content);
            else content.innerHTML = '<div class="netease-empty">这一页没有 MV</div>';
            renderMusicPagination(content, route.page, !!extra.hasMore, page => browserService.navigateMusic({ kind: 'artist', id: artist.id, view: 'mvs', page }));
        }
    }

    async function renderMusicArtistPage(route, token, signal, options = {}) {
        const hash = window.location.hash;
        const session = browserService.musicBrowserState.artistSession;
        const sameEntity = !options.forceRefresh && !options.forceRefreshBase && session?.id === Number(route.id)
            && domService.neteaseBrowserView.dataset.musicEntityId === String(route.id)
            && !!domService.neteaseBrowserView.querySelector('#music-artist-content');
        const dynamicPromise = fetchMusicDynamicShared(`/artist/detail/dynamic?id=${route.id}`, {
            signal,
            forceRefresh: !!options.forceRefreshDynamic
        })
            .catch(error => {
                if (error?.name !== 'AbortError' && browserService.currentMusicNavigationIs(token, hash)) debugService.log(`歌手状态读取失败: ${error?.message || error}`, 'warn');
                return null;
            });

        let activeSession = sameEntity ? session : null;
        if (!activeSession) {
            musicImages.clear(domService.neteaseBrowserView);
            domService.neteaseBrowserView.innerHTML = '<div class="netease-loading">正在载入歌手...</div>';
            const baseData = await fetchArtistBaseData(route.id, signal, options);
            if (!browserService.currentMusicNavigationIs(token, hash)) return;
            activeSession = createArtistSession(baseData, Number(route.id));
            browserService.musicBrowserState.artistSession = activeSession;
            renderArtistShell(activeSession, route);
        } else {
            updateArtistSubnav(route);
        }

        dynamicPromise.then(dynamic => {
            if (dynamic && browserService.currentMusicNavigationIs(token, hash) && browserService.musicBrowserState.artistSession === activeSession) {
                updateArtistDynamicState(activeSession, dynamic);
            } else if (!dynamic && browserService.currentMusicNavigationIs(token, hash) && browserService.musicBrowserState.artistSession === activeSession) {
                updateArtistDynamicUnavailable(activeSession);
            }
        });

        const content = domService.neteaseBrowserView.querySelector('#music-artist-content');
        if (content) {
            content.setAttribute('aria-busy', 'true');
            musicImages.clear(content);
            content.innerHTML = '<div class="netease-loading">正在载入内容...</div>';
        }
        const viewData = await fetchArtistViewData(route, signal, options);
        if (!browserService.currentMusicNavigationIs(token, hash) || browserService.musicBrowserState.artistSession !== activeSession) return;
        renderArtistContent(activeSession, route, viewData, token, hash);
        content?.removeAttribute('aria-busy');
    }

    async function refreshMusicSubscriptionState(button) {
        const type = button.dataset.musicSubscription;
        const id = positiveMusicInteger(button.dataset.musicId);
        if (!id || !['album', 'artist'].includes(type)) return;
        const snapshot = authService.captureAuthSnapshot();
        const originalText = button.textContent;
        button.disabled = true;
        button.textContent = '读取中...';
        try {
            const endpoint = type === 'album' ? '/album/detail/dynamic' : '/artist/detail/dynamic';
            const dynamic = await fetchMusicDynamic(`${endpoint}?id=${id}`, browserService.musicBrowserState.controller?.signal, { forceRefresh: true });
            if (!authService.isAuthSnapshotCurrent(snapshot)) return;
            const value = type === 'album' ? dynamic.isSub : dynamic.followed;
            if (![true, false, 0, 1].includes(value)) throw new Error('收藏状态未确认');
            const active = !!value;
            button.dataset.active = active ? 'true' : 'false';
            button.dataset.musicSubscriptionState = 'known';
            button.disabled = false;
            button.textContent = active ? (type === 'album' ? '取消收藏' : '取消关注') : (type === 'album' ? '收藏' : '关注');
        } catch (error) {
            if (error?.name === 'AbortError') return;
            button.dataset.musicSubscriptionState = 'unknown';
            button.disabled = false;
            button.textContent = '重试状态';
            if (originalText !== '重试状态') debugService.log(`账号状态重试失败: ${error?.message || error}`, 'warn');
        }
    }

    async function performMusicSubscription(button) {
        const type = button.dataset.musicSubscription;
        const id = positiveMusicInteger(button.dataset.musicId);
        if (!id || !['album', 'artist'].includes(type)) return;
        if (!authService.neteaseUser || !authService.neteaseCookie) {
            browserService.musicBrowserState.authReturnHash = window.location.hash;
            await authService.showLogin();
            return;
        }
        if (button.dataset.musicSubscriptionState === 'unknown') {
            await refreshMusicSubscriptionState(button);
            return;
        }
        const wasActive = button.dataset.active === 'true';
        const originalText = button.textContent;
        const snapshot = authService.captureAuthSnapshot();
        button.disabled = true;
        button.textContent = '处理中...';
        try {
            const endpoint = type === 'album' ? '/album/sub' : '/artist/sub';
            await requestAccount(endpoint, { id, t: wasActive ? 0 : 1 });
            if (!authService.isAuthSnapshotCurrent(snapshot)) return;
            cacheService.clearAccountJsonCache();
            if (!button.isConnected) return;
            const scrollTop = domService.neteaseBrowserScroll.scrollTop;
            await browserService.renderMusicRoute(parseMusicRoute(), scrollTop);
            debugService.log(`${type === 'album' ? '专辑收藏' : '歌手关注'}已更新`, 'success');
        } catch (error) {
            if (error?.name === 'AbortError' || !authService.isAuthSnapshotCurrent(snapshot)) return;
            if (error.uncertain) {
                cacheService.clearAccountJsonCache();
                button.dataset.musicSubscriptionState = 'unknown';
                if (button.isConnected) await refreshMusicSubscriptionState(button);
                return;
            }
            button.disabled = false;
            button.textContent = originalText;
            if ([301, 302].includes(error.apiCode) && authService.isAuthSnapshotCurrent(snapshot)) {
                await authService.neteaseLogout();
                browserService.musicBrowserState.authReturnHash = window.location.hash;
                await authService.showLogin();
                return;
            }
            debugService.log(`账号操作失败: ${error?.message || error}`, 'error');
        }
    }

    function setMainMusicEntityLinks(song = null) {
        const normalized = song ? normalizeMusicSong(song) : null;
        const albumId = normalized?.album?.id || 0;
        if (albumId) {
            domService.el.coverWrap.dataset.musicAlbumId = String(albumId);
            domService.el.coverWrap.classList.add('music-album-link');
            domService.el.coverWrap.tabIndex = 0;
            domService.el.coverWrap.setAttribute('role', 'button');
            domService.el.coverWrap.setAttribute('aria-label', `打开专辑 ${normalized.album.name}`);
        } else {
            delete domService.el.coverWrap.dataset.musicAlbumId;
            domService.el.coverWrap.classList.remove('music-album-link');
            domService.el.coverWrap.removeAttribute('tabindex');
            domService.el.coverWrap.removeAttribute('role');
            domService.el.coverWrap.removeAttribute('aria-label');
        }
        if (normalized) domService.el.artist.innerHTML = `<span class="track-artist-names" title="${escapeHtml(normalized.artists.map(artist => artist.name).join(', '))}">${musicArtistLinksHtml(normalized.artists)}</span>`;
    }

    function openMainPlayerAlbum() {
        const albumId = positiveMusicInteger(domService.el.coverWrap.dataset.musicAlbumId);
        if (albumId) browserService.navigateMusic({ kind: 'album', id: albumId });
    }

    function updateMusicMiniPlayer() {
        const mini = document.getElementById('music-mini-player');
        const track = queueService.playlist[queueService.curIdx];
        if (!mini || !track) {
            if (mini) {
                mini.classList.remove('show');
                musicImages.setMiniCover(document.getElementById('music-mini-cover'));
            }
            return;
        }
        const song = track.netease && track.songData ? normalizeMusicSong(track.songData) : null;
        const title = song?.name || domService.el.title.textContent || track.name || '未命名歌曲';
        const artists = song?.artists?.map(artist => artist.name).join(', ') || domService.el.artist.textContent || '';
        const currentCover = coversService.mainCoverTrackId && coversService.mainCoverTrackIds.get(track) === coversService.mainCoverTrackId ? domService.el.img.getAttribute('src') : '';
        const cover = currentCover || coversService.coverDisplayUrl(song?.picUrl || MUSIC_FALLBACK_COVER);
        document.getElementById('music-mini-title').textContent = title;
        document.getElementById('music-mini-artists').textContent = artists;
        musicImages.setMiniCover(document.getElementById('music-mini-cover'), cover);
        const miniPlay = document.getElementById('music-mini-play');
        const label = domService.el.playBtn.getAttribute('aria-label');
        const icon = label === '暂停' ? 'pause' : 'play';
        if (miniPlay.dataset.playbackIcon !== icon) {
            miniPlay.innerHTML = icon === 'pause' ? MUSIC_PAUSE_ICON : MUSIC_PLAY_ICON;
            miniPlay.dataset.playbackIcon = icon;
        }
        miniPlay.setAttribute('aria-label', label);
        miniPlay.title = label;
        miniPlay.disabled = false;
        const artistButton = document.getElementById('music-mini-artist');
        const artistId = song?.artists?.find(artist => artist.id)?.id || 0;
        artistButton.dataset.musicArtistId = artistId ? String(artistId) : '';
        artistButton.style.display = artistId ? '' : 'none';
        mini.classList.add('show');
    }

    // 懒加载图片实现
    const lazyLoadImages = () => observeMusicImages();

    let initialized = false;
    return {
        observeMusicImages,
        clearMusicImages: scope => musicImages.clear(scope),
        pauseMusicImages: () => musicImages.pause(),
        resumeMusicImages: () => musicImages.resume(),
        searchNeteaseSongs,
        renderSongList,
        restorePlaylistPreviewContext,
        renderMusicAlbumPage,
        renderMusicArtistPage,
        setMainMusicEntityLinks,
        updateMusicMiniPlayer,
        clearMusicQueueFeedback: queueFeedback.clear,
        initialize() {
            if (initialized) return;
            initialized = true;
            queueFeedback.initialize();
            domService.neteasePanel.addEventListener('click', event => {
                const artistLink = event.target.closest('[data-music-artist]');
                if (artistLink) {
                    event.stopPropagation();
                    browserService.navigateMusic({ kind: 'artist', id: positiveMusicInteger(artistLink.dataset.musicArtist), view: 'overview', page: 1 });
                    return;
                }
                const albumLink = event.target.closest('[data-music-album]');
                if (albumLink) {
                    event.stopPropagation();
                    browserService.navigateMusic({ kind: 'album', id: positiveMusicInteger(albumLink.dataset.musicAlbum) });
                    return;
                }
                const artistView = event.target.closest('[data-music-artist-view]');
                if (artistView) {
                    browserService.navigateMusic({ kind: 'artist', id: positiveMusicInteger(artistView.dataset.musicId), view: artistView.dataset.musicArtistView, page: 1 });
                    return;
                }
                const subscription = event.target.closest('[data-music-subscription]');
                if (subscription) {
                    performMusicSubscription(subscription);
                    return;
                }
                const playContext = event.target.closest('[data-music-play-context]');
                if (playContext?.dataset.musicPlayContext) {
                    activateOnlineMusicContext(playContext.dataset.musicPlayContext, 0, false);
                    return;
                }
                const addContext = event.target.closest('[data-music-add-context]');
                if (addContext?.dataset.musicAddContext) {
                    addMusicToQueue(addContext.dataset.musicAddContext);
                    return;
                }
                const queueAction = event.target.closest('[data-music-queue]');
                if (queueAction) {
                    const row = queueAction.closest('.netease-item[data-music-context]');
                    if (!row) return;
                    queueAction.closest('details').open = false;
                    const index = Number(row.dataset.musicIndex) || 0;
                    if (queueAction.dataset.musicQueue === 'from') activateOnlineMusicContext(row.dataset.musicContext, index);
                    else addMusicToQueue(row.dataset.musicContext, index, queueAction.dataset.musicQueue === 'next');
                    return;
                }
                const shuffleContext = event.target.closest('[data-music-shuffle-context]');
                if (shuffleContext?.dataset.musicShuffleContext) {
                    activateOnlineMusicContext(shuffleContext.dataset.musicShuffleContext, 0, true);
                    return;
                }
                if (event.target.closest('[data-music-home]')) {
                    browserService.navigateMusic({ kind: 'search', q: '', type: 'all', page: 1 });
                    return;
                }
                const retryView = event.target.closest('[data-music-retry-view]')?.dataset.musicRetryView;
                if (retryView) {
                        const route = parseMusicRoute();
                    if (route?.kind === 'artist') {
                        const options = retryView === 'albums' || retryView === 'mvs'
                            ? { forceRefreshViews: new Set([retryView]) }
                            : { forceRefreshBase: true };
                        browserService.renderMusicRoute(route, domService.neteaseBrowserScroll.scrollTop, options);
                    }
                    return;
                }
                if (event.target.closest('[data-music-reload]')) {
                    browserService.renderMusicRoute(parseMusicRoute(), domService.neteaseBrowserScroll.scrollTop, { forceRefresh: true });
                    return;
                }
                const row = event.target.closest('.netease-item[data-music-context]');
                if (row && (event.target.closest('[data-music-play]') || !event.target.closest('button, a, input, select, details'))) {
                    playSingleMusic(row.dataset.musicContext, Number(row.dataset.musicIndex) || 0);
                }
            });

            domService.neteasePanel.addEventListener('toggle', event => {
                const menu = event.target;
                if (!menu.classList?.contains('music-song-menu')) return;
                const summary = menu.querySelector('summary');
                summary.setAttribute('aria-expanded', String(menu.open));
                if (!menu.open) return;
                document.querySelectorAll('.music-song-menu[open]').forEach(other => { if (other !== menu) other.open = false; });
                const bounds = domService.neteaseBrowserScroll.getBoundingClientRect();
                const tabBottom = domService.neteasePanel.querySelector('.netease-tabs')?.getBoundingClientRect().bottom || bounds.top;
                const rect = summary.getBoundingClientRect();
                const below = bounds.bottom - rect.bottom - 4, above = rect.top - Math.max(bounds.top, tabBottom) - 4;
                const options = menu.querySelector('.music-song-options');
                const upwards = below < options.scrollHeight && above > below;
                menu.classList.toggle('menu-above', upwards);
                options.style.maxHeight = `${Math.max(44, upwards ? above : below)}px`;
            }, true);
            document.addEventListener('click', event => {
                document.querySelectorAll('.music-song-menu[open]').forEach(menu => { if (!menu.contains(event.target)) menu.open = false; });
            });

            domService.el.coverWrap.addEventListener('click', openMainPlayerAlbum);

            domService.el.coverWrap.addEventListener('keydown', event => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    openMainPlayerAlbum();
                }
            });

            domService.el.artist.addEventListener('click', event => {
                const artist = event.target.closest('[data-music-artist]');
                if (artist) browserService.navigateMusic({ kind: 'artist', id: positiveMusicInteger(artist.dataset.musicArtist), view: 'overview', page: 1 });
            });

            document.getElementById('music-mini-main').onclick = browserService.closeMusicBrowser;

            document.getElementById('music-mini-play').onclick = () => domService.el.playBtn.click();

            document.getElementById('music-mini-next').onclick = () => document.getElementById('next-btn').click();

            document.getElementById('music-mini-artist').onclick = event => {
                const id = positiveMusicInteger(event.currentTarget.dataset.musicArtistId);
                if (id) browserService.navigateMusic({ kind: 'artist', id, view: 'overview', page: 1 });
            };

            // 初始化懒加载
            musicImages.initialize();
            lazyLoadImages();
        }
    };
}
