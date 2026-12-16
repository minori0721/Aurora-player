// Rebind only after the new identity is committed.
export function resetAccountServices(services, generation) {
    const { songActions, cloud, download, onlinePlaylist, prefetch, playback, cache, resolver, myPlaylists } = services;
    songActions.reset();
    cloud.reset();
    download.cancelDownloadProbes();
    onlinePlaylist.cancelPlaylistLoad('auth-changed');
    prefetch.cancelNextPreload();
    playback.cancelAccountLoad();
    cache.clearAccountJsonCache();
    resolver.clearNeteaseResolvedAudioCache();
    prefetch.resetNeteaseDetailPrefetchState();
    myPlaylists.reset();
    Promise.resolve().then(() => {
        if (generation === services.auth.authGeneration) songActions.setCurrentTrack(services.queue.currentTrack);
    });
}
