import { readPreference } from '../storage/preferences.js';

// A media element owns its browser buffer. It is not an application audio-file cache.
export function createMediaTransport(url, { element = document.createElement('audio'), startupMs = 10000, stallMs = 15000, waitForCanPlay = false } = {}) {
    let disposed = false, settled = false, callbacks = {}, source = null;
    let lastProgress = performance.now(), lastPosition = -1, lastBuffered = -1;
    let playingAt = null, confirmed = false;
    let resolveReady, rejectReady;
    const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    ready.catch(() => {});
    const listeners = [];
    const listen = (name, handler) => {
        element.addEventListener(name, handler);
        listeners.push([name, handler]);
    };
    function fail(error) {
        if (disposed) return;
        if (!settled) { settled = true; rejectReady(error); }
        else callbacks.error?.(error);
    }
    function bufferedEnd() {
        const ranges = element.buffered;
        for (let i = 0; i < (ranges?.length || 0); i++) {
            if (ranges.start(i) <= element.currentTime + 0.1 && ranges.end(i) >= element.currentTime) return ranges.end(i);
        }
        return 0;
    }
    function markReady() {
        if (!disposed && !settled) { settled = true; resolveReady(); }
    }
    if (waitForCanPlay) listen('canplay', markReady);
    listen('loadedmetadata', () => {
        if (disposed) return;
        lastProgress = performance.now();
        if (!waitForCanPlay || element.readyState >= 3) markReady();
        callbacks.duration?.();
    });
    listen('durationchange', () => { if (!disposed) callbacks.duration?.(); });
    listen('playing', () => {
        if (disposed) return;
        lastProgress = performance.now();
        playingAt = element.currentTime;
        callbacks.state?.('playing');
    });
    listen('timeupdate', () => {
        if (confirmed || disposed || playingAt === null || element.seeking || element.paused
            || !(element.currentTime > playingAt)) return;
        confirmed = true;
        callbacks.confirmed?.();
    });
    listen('pause', () => {
        // The browser also queues pause before ended, and a later play may have superseded it.
        if (!disposed && element.paused && !element.ended && !element.error) callbacks.paused?.();
    });
    listen('waiting', () => { if (!disposed) callbacks.state?.('loading'); });
    listen('seeking', () => { if (!disposed) { playingAt = null; lastProgress = performance.now(); callbacks.state?.('loading'); callbacks.seek?.(); } });
    listen('seeked', () => {
        if (disposed) return;
        if (!element.paused) playingAt = element.currentTime;
        lastProgress = performance.now();
        callbacks.seek?.();
        if (!element.paused) callbacks.state?.(element.readyState >= 3 ? 'playing' : 'loading');
    });
    listen('progress', () => { if (!disposed) callbacks.progress?.(); });
    listen('ended', () => { if (!disposed) callbacks.ended?.(); });
    listen('error', () => {
        const mediaCode = element.error?.code;
        // Chromium may include a signed URL in the message. Keep only its pipeline enum.
        const reason = element.error?.message?.match(/\b(?:DEMUXER_ERROR|PIPELINE_ERROR|DECODER_ERROR|ERR)_[A-Z0-9_]{1,64}\b/)?.[0];
        const detail = reason ? ' · ' + reason : '';
        fail(Object.assign(new Error(`流式音频加载失败 (${mediaCode || 'unknown'})${detail}`), { mediaCode, reason }));
    });
    const watchdog = setInterval(() => {
        if (disposed) return;
        const now = performance.now();
        // Background freezing and offline time are not evidence of a broken URL.
        if (document.hidden || navigator.onLine === false || callbacks.suspended?.()) { lastProgress = now; return; }
        const position = Number(element.currentTime || 0), buffered = bufferedEnd();
        if (position !== lastPosition || buffered > lastBuffered) {
            lastProgress = now; lastPosition = position; lastBuffered = buffered;
        }
        if ((!settled || !element.paused && !element.ended) && now - lastProgress >= (settled ? stallMs : startupMs)) {
            fail(Object.assign(new Error('流式音频长时间没有进展'), { timeout: true }));
            lastProgress = now;
        }
    }, 1000);
    element.crossOrigin = 'anonymous';
    element.preload = 'auto';
    element.setAttribute('playsinline', '');
    element.src = url;
    element.load();
    return {
        ready, element, url,
        get disposed() { return disposed; },
        get duration() { return Number.isFinite(element.duration) ? element.duration : 0; },
        get time() { return Number(element.currentTime || 0); },
        get analysisSource() { return source; },
        get ended() { return element.ended; },
        bufferedEnd,
        observe(next) { callbacks = next; },
        connect(context, destination) {
            if (!source) { source = context.createMediaElementSource(element); source.connect(destination); }
        },
        async play(offset, isCurrent = () => true) {
            await ready;
            if (disposed || !isCurrent()) return;
            if (Number.isFinite(offset) && Math.abs(element.currentTime - offset) > 0.025) element.currentTime = Math.max(0, Math.min(offset, this.duration || offset));
            lastProgress = performance.now();
            await element.play();
        },
        pause() { element.pause(); lastProgress = performance.now(); },
        seek(offset) { element.currentTime = Math.max(0, Math.min(offset, this.duration || offset)); lastProgress = performance.now(); },
        dispose() {
            if (disposed) return;
            disposed = true;
            if (!settled) rejectReady(new DOMException('Stream disposed', 'AbortError'));
            clearInterval(watchdog);
            callbacks = {};
            listeners.forEach(([name, handler]) => element.removeEventListener(name, handler));
            try { source?.disconnect(); } catch (_) {}
            element.pause();
            element.removeAttribute('src');
            element.load();
        }
    };
}

export function readPlaybackPreference(storage) {
    return readPreference('aurora_playback_mode', storage) === 'complete' ? 'complete' : 'stream';
}

export function completeAudioLimit() {
    const compact = typeof matchMedia === 'function' && matchMedia('(max-width: 700px)').matches;
    const memory = Number(globalThis.navigator?.deviceMemory);
    return (compact || memory > 0 && memory <= 4 ? 64 : 128) * 1024 * 1024;
}

export function checkAudioSize(size, limit = completeAudioLimit()) {
    if (size > limit) throw Object.assign(new Error(`完整音频超过 ${limit / 1048576} MiB 上限，请选择较小的文件或使用流式播放`),
        { code: 'AUDIO_BUDGET' });
}

// Inspect the local Blob without reading the entire file into a second JS buffer.
export function readAudioDuration(blob, load) {
    if (!blob.size || typeof URL.createObjectURL !== 'function') return 0;
    const element = document.createElement('audio');
    if (!element.load) return 0;
    const url = URL.createObjectURL(blob);
    return new Promise(resolve => {
        const finish = () => {
            const duration = element.duration;
            clearTimeout(timer);
            load.cancelProbe = element.onloadedmetadata = element.onerror = null;
            element.removeAttribute('src');
            element.load();
            URL.revokeObjectURL(url);
            resolve(Number.isFinite(duration) ? duration : 0);
        };
        const timer = setTimeout(finish, 3000);
        load.cancelProbe = element.onloadedmetadata = element.onerror = finish;
        element.preload = 'metadata';
        element.src = url;
    });
}

export function pcmSizeEstimate(duration, sampleRate = 48000, channels = 2) {
    return Math.ceil(Math.max(0, Number(duration) || 0) * Math.max(48000, Number(sampleRate) || 0) * channels * 4);
}
