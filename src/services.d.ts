// Only the wiring is declared here. Member names and signatures follow each factory.
export interface Services {
    analysis: ReturnType<typeof import('./analysis/controller.js').createAnalysis>;
    api: ReturnType<typeof import('./netease/api.js').createApi>;
    auth: ReturnType<typeof import('./netease/account.js').createAuth>;
    browser: ReturnType<typeof import('./netease/navigation.js').createBrowser>;
    cache: ReturnType<typeof import('./storage/cache.js').createCache>;
    cloud: ReturnType<typeof import('./netease/cloud.js').createCloud>;
    content: ReturnType<typeof import('./netease/content.js').createContent>;
    controls: ReturnType<typeof import('./ui/controls.js').createControls>;
    covers: ReturnType<typeof import('./ui/cover.js').createCovers>;
    debug: ReturnType<typeof import('./ui/debug.js').createDebug>;
    dom: ReturnType<typeof import('./ui/elements.js').createDom>;
    download: ReturnType<typeof import('./netease/download.js').createDownload>;
    imports: ReturnType<typeof import('./playlist/import.js').createImports>;
    listening: ReturnType<typeof import('./playlist/listening.js').createListening>;
    localPlayback: ReturnType<typeof import('./audio/local.js').createLocalPlayback>;
    loop: ReturnType<typeof import('./audio/loop.js').createLoop>;
    lyrics: ReturnType<typeof import('./lyrics/controller.js').createLyrics>;
    metadata: ReturnType<typeof import('./audio/metadata.js').createMetadata>;
    myPlaylists: ReturnType<typeof import('./netease/my-playlists.js').createMyPlaylists>;
    onlinePlayback: ReturnType<typeof import('./audio/online.js').createOnlinePlayback>;
    onlinePlaylist: ReturnType<typeof import('./netease/playlist.js').createOnlinePlaylist>;
    panels: ReturnType<typeof import('./ui/panels.js').createPanels>;
    persistence: ReturnType<typeof import('./storage/playlist.js').createPersistence>;
    playback: ReturnType<typeof import('./audio/playback.js').createPlayback>;
    playbackView: ReturnType<typeof import('./ui/playback-view.js').createPlaybackView>;
    playlistView: ReturnType<typeof import('./playlist/view.js').createPlaylistView>;
    prefetch: ReturnType<typeof import('./audio/prefetch.js').createPrefetch>;
    publicProfile: ReturnType<typeof import('./netease/public-profile.js').createPublicProfile>;
    queue: ReturnType<typeof import('./playlist/queue.js').createQueue>;
    render: ReturnType<typeof import('./ui/render.js').createRender>;
    resolver: ReturnType<typeof import('./netease/audio-url.js').createResolver>;
    songActions: ReturnType<typeof import('./netease/song-actions.js').createSongActions>;
    songDetails: ReturnType<typeof import('./netease/song-details.js').createSongDetails>;
    transfer: ReturnType<typeof import('./audio/transfer.js').createTransfer>;
}
