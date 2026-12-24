import { escapeHtml } from '../shared/text.js';
import { MUSIC_ROUTE_PREFIX, buildMusicHash, getMusicRouteTitle, parseMusicRoute } from './routes.js';

export function createBrowser({
    auth: authService,
    content: contentService,
    dom: domService,
    myPlaylists: myPlaylistsService,
    onlinePlaylist,
    publicProfile: publicProfileService,
    panels: panelsService
} = {}) {
    const musicBrowserState = {
        route: null,
        renderedHash: '',
        navToken: 0,
        controller: null,
        navigationControllers: new Set(),
        contexts: new Map(),
        contextSeed: 0,
        artistSession: null,
        artistPrefetchTimer: null,
        artistPrefetchController: null,
        authReturnHash: '',
        authReturnContext: null,
        lastMusicPosition: null,
        lastNonMusicHash: '',
        lastSearchRoute: null,
        visit: {},
        sessionSeed: 0,
        closingSessionId: ''
    };

    const scroll = domService.neteaseBrowserScroll;
    const visits = new Map();
    let sessionId = '', lastDepth = 0, reopen = null, rendering = false;
    const back = () => document.getElementById('netease-nav-back');
    const forward = () => document.getElementById('netease-nav-forward');
    const topButton = () => document.getElementById('music-top');

    function enter(state, pushed = false) {
        if (!state) return;
        if (sessionId !== state.sessionId) {
            visits.clear();
            sessionId = state.sessionId;
            lastDepth = state.depth;
        }
        if (pushed) {
            for (const depth of visits.keys()) if (depth >= state.depth) visits.delete(depth);
            lastDepth = state.depth;
        }
        lastDepth = Math.max(lastDepth, state.depth);
        if (!visits.has(state.depth)) visits.set(state.depth, { scrollTop: state.scrollTop });
        musicBrowserState.visit = visits.get(state.depth);
        back().disabled = state.depth === 0;
        forward().disabled = state.depth >= lastDepth;
    }

    function updateTop() {
        const button = topButton();
        if (button.hidden && scroll.scrollTop > scroll.clientHeight * 1.5) button.hidden = false;
        if (scroll.scrollTop < scroll.clientHeight * .5) button.hidden = true;
    }

    function createMusicSessionId() {
        musicBrowserState.sessionSeed++;
        return `aurora-${Date.now().toString(36)}-${musicBrowserState.sessionSeed.toString(36)}`;
    }

    function getMusicHistoryState() {
        const value = history.state?.auroraMusic;
        return value && typeof value.sessionId === 'string' ? value : null;
    }

    function ensureMusicHistoryState() {
        if (!window.location.hash.startsWith(MUSIC_ROUTE_PREFIX)) return null;
        const existing = getMusicHistoryState();
        if (existing) return existing;
        const baseUrl = window.location.href.split('#')[0];
        const state = {
            sessionId: createMusicSessionId(), depth: 0, scrollTop: 0,
            parentUrl: baseUrl, hasParentEntry: false, routeHash: window.location.hash
        };
        history.replaceState({ ...(history.state || {}), auroraMusic: state }, '', window.location.href);
        return state;
    }

    function saveMusicScrollState() {
        if (!window.location.hash.startsWith(MUSIC_ROUTE_PREFIX)) return;
        try {
            const current = ensureMusicHistoryState() || {};
            const loginReturn = musicBrowserState.authReturnContext;
            const scrollTop = loginReturn?.hash === window.location.hash ? loginReturn.scrollTop
                : rendering ? musicBrowserState.visit.scrollTop : domService.neteaseBrowserScroll.scrollTop;
            musicBrowserState.lastMusicPosition = { hash: window.location.hash, scrollTop };
            musicBrowserState.visit.scrollTop = scrollTop;
            const state = { ...(history.state || {}), auroraMusic: { ...current, scrollTop, routeHash: window.location.hash } };
            history.replaceState(state, '', window.location.href);
        } catch (_) {}
    }

    function setMusicBrowserTab(tabName) {
        document.querySelectorAll('.netease-tab-content').forEach(content => { content.style.display = 'none'; });
        domService.neteaseTabs.forEach(tab => {
            tab.classList.toggle('active', tab.dataset.tab === tabName);
            if (tab.dataset.tab === 'mylist') tab.textContent = authService.neteaseUser || !publicProfileService?.currentUserId ? '我的歌单' : '公开歌单';
        });
        const content = document.getElementById(`tab-${tabName}`);
        if (content) content.style.display = 'flex';
        contentService.resumeMusicImages();
    }

    function currentMusicNavigationIs(token, hash) {
        return token === musicBrowserState.navToken && hash === window.location.hash;
    }

    function abortMusicNavigationRequests() {
        const controllers = musicBrowserState.navigationControllers || new Set();
        controllers.forEach(controller => {
            try { controller.abort(); } catch (_) {}
        });
        controllers.clear();
        if (musicBrowserState.controller) {
            try { musicBrowserState.controller.abort(); } catch (_) {}
            musicBrowserState.controller = null;
        }
    }

    async function renderMusicRoute(route, restoreScroll = 0, options = {}) {
        contentService.clearMusicQueueFeedback();
        if (!route) {
            contentService.pauseMusicImages();
            contentService.clearMusicImages();
            panelsService.modalController.close(domService.neteasePanel, false);
            return;
        }
        const previousRoute = musicBrowserState.route;
        const sameArtistEntity = previousRoute?.kind === 'artist'
            && route.kind === 'artist'
            && Number(previousRoute.id) === Number(route.id);
        authService.cancelLoginSession();
        contentService.clearMusicImages();
        const preserveSameArtistRequests = sameArtistEntity && previousRoute?.kind === 'artist' && route.kind === 'artist';
        if (!preserveSameArtistRequests) abortMusicNavigationRequests();
        const controller = new AbortController();
        const token = ++musicBrowserState.navToken;
        rendering = true;
        const hash = window.location.hash;
        musicBrowserState.controller = controller;
        musicBrowserState.navigationControllers.add(controller);
        musicBrowserState.route = route;
        musicBrowserState.renderedHash = hash;
        if (!sameArtistEntity) {
            musicBrowserState.contexts.clear();
            if (route.kind !== 'artist') musicBrowserState.artistSession = null;
        }
        const wasOpen = domService.neteasePanel.classList.contains('show');
        panelsService.modalController.open(domService.neteasePanel, closeMusicBrowser);
        if (authService.loginStatus === 'unavailable') void authService.waitForLoginStatus();
        else if (!wasOpen) void authService.refreshVipInfo();
        document.getElementById('toggle-netease-panel').setAttribute('aria-expanded', 'true');
        domService.neteasePageTitle.textContent = getMusicRouteTitle(route);

        const progressive = route.kind === 'search' && route.type === 'all' && route.q;
        if (progressive) domService.neteaseBrowserScroll.scrollTop = 0;
        try {
            if (route.kind === 'search') {
                musicBrowserState.lastSearchRoute = { ...route };
                try { sessionStorage.setItem('aurora_music_last_search', buildMusicHash(route)); } catch (_) {}
                setMusicBrowserTab('search');
                domService.searchInput.value = route.q;
                document.querySelectorAll('.netease-kind-btn').forEach(button => {
                    const active = button.dataset.kind === route.type;
                    button.classList.toggle('active', active);
                    button.setAttribute('aria-selected', active ? 'true' : 'false');
                });
                if (route.q) {
                    await contentService.searchNeteaseSongs(route.q, route.type, route.page, token, controller.signal);
                } else {
                    contentService.clearMusicImages(domService.searchResults);
                    domService.searchResults.innerHTML = '<div class="netease-empty">输入关键词开始搜索</div>';
                }
            } else if (route.kind === 'playlist-import') {
                contentService.restorePlaylistPreviewContext();
                setMusicBrowserTab('playlist');
                if (route.id && !options.loadingPreview) await onlinePlaylist.showPreview(route.id);
                else if (!route.id && onlinePlaylist) onlinePlaylist.hidePreview();
            } else if (route.kind === 'playlist-mine') {
                setMusicBrowserTab('mylist');
                if (authService.neteaseUser) await myPlaylistsService.loadMyPlaylists({ signal: controller.signal });
                else await publicProfileService.renderPlaylistsPage(publicProfileService.currentUserId, { signal: controller.signal });
            } else if (route.kind === 'user-playlists') {
                setMusicBrowserTab('mylist');
                await publicProfileService.renderPlaylistsPage(route.id, { signal: controller.signal });
            } else if (route.kind === 'album') {
                setMusicBrowserTab('entity');
                await contentService.renderMusicAlbumPage(route, token, controller.signal, options);
            } else if (route.kind === 'artist') {
                setMusicBrowserTab('entity');
                await contentService.renderMusicArtistPage(route, token, controller.signal, options);
            } else {
                setMusicBrowserTab('entity');
                contentService.clearMusicImages(domService.neteaseBrowserView);
                domService.neteaseBrowserView.innerHTML = `<div class="music-browser-state"><strong>${escapeHtml(route.reason || '页面不可用')}</strong><button class="music-retry-btn" data-music-home>返回搜索</button></div>`;
            }
        } catch (error) {
            if (error?.name !== 'AbortError' && currentMusicNavigationIs(token, hash)) {
                const target = route.kind === 'search' ? domService.searchResults : domService.neteaseBrowserView;
                contentService.clearMusicImages(target);
                target.innerHTML = `<div class="music-browser-state"><strong>加载失败</strong>${escapeHtml(error?.message || '未知错误')}<br><button class="music-retry-btn" data-music-reload>重试</button></div>`;
            }
        }

        if (!currentMusicNavigationIs(token, hash)) {
            musicBrowserState.navigationControllers.delete(controller);
            return;
        }
        musicBrowserState.navigationControllers.delete(controller);
        requestAnimationFrame(() => {
            if (currentMusicNavigationIs(token, hash) && (!progressive || !domService.neteaseBrowserScroll.scrollTop)) {
                scroll.scrollTop = Math.max(0, Number(restoreScroll) || 0);
            }
            if (currentMusicNavigationIs(token, hash)) {
                rendering = false;
                updateTop();
            }
        });
        contentService.updateMusicMiniPlayer();
    }

    function navigateMusic(route, options = {}) {
        saveMusicScrollState();
        const hash = buildMusicHash(route);
        const url = window.location.href.split('#')[0] + hash;
        const current = getMusicHistoryState();
        const beginsSession = options.newSession || !window.location.hash.startsWith(MUSIC_ROUTE_PREFIX) || !current;
        if (!beginsSession && !options.replace && hash === window.location.hash) return;
        const replace = !!options.replace;
        const musicState = beginsSession ? {
            sessionId: createMusicSessionId(), depth: 0, scrollTop: Math.max(0, Number(options.restoreScroll) || 0),
            parentUrl: options.parentUrl || window.location.href,
            hasParentEntry: options.hasParentEntry !== false,
            routeHash: hash
        } : {
            ...current,
            depth: replace ? current.depth : current.depth + 1,
            scrollTop: Math.max(0, Number(options.restoreScroll) || 0),
            routeHash: hash
        };
        const state = { ...(history.state || {}), auroraMusic: musicState };
        if (replace) history.replaceState(state, '', url);
        else history.pushState(state, '', url);
        enter(musicState, !replace);
        return renderMusicRoute(parseMusicRoute(hash), options.restoreScroll || 0, options);
    }

    function openMusicBrowser() {
        document.getElementById('toggle-netease-panel').setAttribute('aria-expanded', 'true');
        if (reopen && reopen.parentUrl === window.location.href) {
            const distance = reopen.depth + 1;
            reopen = null;
            history.go(distance);
            return;
        }
        if (window.location.hash.startsWith(MUSIC_ROUTE_PREFIX)) {
            renderMusicRoute(parseMusicRoute(), history.state?.auroraMusic?.scrollTop || 0);
            return;
        }
        musicBrowserState.lastNonMusicHash = window.location.hash;
        const parentUrl = window.location.href;
        let saved = '';
        try { saved = sessionStorage.getItem('aurora_music_last_route') || ''; } catch (_) {}
        const savedRoute = parseMusicRoute(saved);
        const lastPosition = musicBrowserState.lastMusicPosition;
        navigateMusic(savedRoute && savedRoute.kind !== 'invalid' ? savedRoute : { kind: 'search', q: '', type: 'all', page: 1 }, {
            newSession: true,
            parentUrl,
            hasParentEntry: true,
            restoreScroll: lastPosition?.hash === saved ? lastPosition.scrollTop : 0
        });
    }

    function closeMusicBrowser() {
        contentService.clearMusicQueueFeedback();
        document.getElementById('toggle-netease-panel').setAttribute('aria-expanded', 'false');
        saveMusicScrollState();
        try { sessionStorage.setItem('aurora_music_last_route', window.location.hash); } catch (_) {}
        abortMusicNavigationRequests();
        authService.cancelLoginSession();
        contentService.pauseMusicImages();
        contentService.clearMusicImages();
        panelsService.modalController.close(domService.neteasePanel);
        if (window.location.hash.startsWith(MUSIC_ROUTE_PREFIX)) {
            const state = ensureMusicHistoryState();
            musicBrowserState.closingSessionId = state?.sessionId || '';
            if (state?.hasParentEntry && history.length > 1) {
                reopen = state;
                history.go(-(Math.max(0, Number(state.depth) || 0) + 1));
            } else {
                const fallback = state?.parentUrl || window.location.href.split('#')[0];
                history.replaceState({ ...(history.state || {}), auroraMusic: undefined }, '', fallback);
                musicBrowserState.renderedHash = window.location.hash;
                musicBrowserState.closingSessionId = '';
            }
        }
    }

    function syncMusicRouteFromLocation() {
        const route = parseMusicRoute();
        if (!route) {
            contentService.clearMusicQueueFeedback();
            abortMusicNavigationRequests();
            authService.cancelLoginSession();
            contentService.pauseMusicImages();
            contentService.clearMusicImages();
            panelsService.modalController.close(domService.neteasePanel, false);
            document.getElementById('toggle-netease-panel').setAttribute('aria-expanded', 'false');
            musicBrowserState.renderedHash = window.location.hash;
            musicBrowserState.closingSessionId = '';
            return;
        }
        reopen = null;
        const state = ensureMusicHistoryState();
        if (musicBrowserState.renderedHash === window.location.hash && domService.neteasePanel.classList.contains('show')) return;
        enter(state);
        renderMusicRoute(route, musicBrowserState.visit.scrollTop || 0);
    }

    let initialized = false;
    return {
        get musicBrowserState() { return musicBrowserState; },
        currentMusicNavigationIs,
        saveMusicScrollState,
        renderMusicRoute,
        navigateMusic,
        openMusicBrowser,
        closeMusicBrowser,
        initialize() {
            if (initialized) return;
            initialized = true;
            document.getElementById('toggle-netease-panel').onclick = openMusicBrowser;

            document.getElementById('netease-close').onclick = closeMusicBrowser;

            document.getElementById('netease-nav-back').onclick = () => {
                const state = ensureMusicHistoryState();
                if (state && Number(state.depth) > 0) { saveMusicScrollState(); history.back(); }
            };

            forward().onclick = () => {
                if (!forward().disabled) { saveMusicScrollState(); history.forward(); }
            };
            scroll.addEventListener?.('scroll', () => {
                if (!rendering && !musicBrowserState.authReturnContext && domService.neteasePanel.classList.contains('show')) {
                    musicBrowserState.visit.scrollTop = scroll.scrollTop;
                }
                updateTop();
            }, { passive: true });
            topButton().onclick = () => scroll.scrollTo({ top: 0,
                behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });

            domService.neteasePanel.addEventListener('click', event => {
                if (event.target === domService.neteasePanel) closeMusicBrowser();
            });

            domService.neteaseTabs.forEach(tab => {
                tab.onclick = () => {
                    if (tab.dataset.route === 'search') {
                        let lastSearch = musicBrowserState.lastSearchRoute;
                        if (!lastSearch) {
                            try { lastSearch = parseMusicRoute(sessionStorage.getItem('aurora_music_last_search') || ''); } catch (_) {}
                        }
                        navigateMusic(lastSearch?.kind === 'search' ? lastSearch : { kind: 'search', q: domService.searchInput.value.trim(), type: 'all', page: 1 });
                    }
                    else if (tab.dataset.route === 'playlists/import') navigateMusic({ kind: 'playlist-import' });
                    else if (tab.dataset.route === 'playlists/mine') navigateMusic({ kind: 'playlist-mine' });
                };
            });

            document.querySelectorAll('.netease-kind-btn').forEach(button => {
                button.onclick = () => navigateMusic({ kind: 'search', q: domService.searchInput.value.trim(), type: button.dataset.kind, page: 1 });
            });

            window.addEventListener('popstate', syncMusicRouteFromLocation);

            window.addEventListener('hashchange', syncMusicRouteFromLocation);

            // 搜索按钮和回车
            domService.searchBtn.onclick = () => {
                const current = parseMusicRoute();
                navigateMusic({ kind: 'search', q: domService.searchInput.value.trim(), type: current?.kind === 'search' ? current.type : 'all', page: 1 });
            };

            domService.searchInput.onkeypress = (e) => {
                if (e.key === 'Enter') {
                    const current = parseMusicRoute();
                    navigateMusic({ kind: 'search', q: domService.searchInput.value.trim(), type: current?.kind === 'search' ? current.type : 'all', page: 1 });
                }
            };

            if (window.location.hash.startsWith(MUSIC_ROUTE_PREFIX)) syncMusicRouteFromLocation();
        }
    };
}
