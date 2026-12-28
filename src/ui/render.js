import { fmtTime } from '../shared/text.js';
import { buildCoverTheme, DEFAULT_THEME_BASE, DEFAULT_THEME_COLORS } from './theme.js';
import { coverThemeKey, createThemeCache } from './theme-cache.js';
import { createThreadedBackground } from './background-thread.js';
import { createMusicVisuals } from './music-visuals.js';
import { createVisualClock } from './visual-clock.js';
import { sampleSpatialCover, sameSpatialCover } from './background-field.js';

export function createRender({
    dom: domService,
    debug,
    lyrics: lyricsService,
    playback: playbackService,
    prefetch: prefetchService,
    backgroundWorkerSource
} = {}) {
    let particles = [];
    let lastSnowFrame = null;
    const visualClock = createVisualClock();
    const compact = window.matchMedia('(max-width: 900px), (pointer: coarse)');

    const colorThief = new ColorThief();

    const themeColorCanvas = document.createElement('canvas');
    const themeCache = createThemeCache();
    const noCoverTheme = { base: DEFAULT_THEME_BASE, colors: DEFAULT_THEME_COLORS };
    let lastTheme = null;
    let background = null;

    function syncBackground() {
        background?.setState({ playing: playbackService.playbackState.isPlaying, hidden: document.hidden,
            reduced, width: window.innerWidth, height: window.innerHeight });
    }

    const canvasCtx = domService.el.canvas.getContext('2d');
    const musicVisuals = createMusicVisuals();

    let _lastTimeStr = "";

    function setPlaybackProgress(pct) {
        const safePct = Math.max(0, Math.min(1, Number.isFinite(pct) ? pct : 0));
        const hiddenPercent = Math.max(0, Math.min(100, (1 - safePct) * 100));
        domService.el.progLine.style.clipPath = `inset(0 ${hiddenPercent}% 0 0 round 4px)`;
        domService.el.progBg.setAttribute('aria-valuenow', String(Math.round(safePct * 100)));
    }

    const reducedMotionMedia = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reduced = reducedMotionMedia.matches;

    const BASIC_RENDER_INTERVAL_MS = 66;

    let renderFrameId = 0;

    let renderTimerId = 0;

    let lastBasicRenderAt = 0;

    let lastLyricClock = null, lyricClockAdvancing = true;

    let canvasNeedsClear = true;

    function visualEffectIsActive() {
        const effect = domService.el.effectSel.value;
        return !document.hidden && !reduced && effect !== 'none'
            && (playbackService.playbackState.isPlaying || effect === 'snow' || musicVisuals.active(effect));
    }

    function syncVisualCanvasSize() {
        if (!domService.el.canvas) return;
        const active = visualEffectIsActive();
        if (domService.el.canvas.hidden === active) domService.el.canvas.hidden = !active;
        const width = active ? Math.max(1, window.innerWidth) : 1;
        const height = active ? Math.max(1, window.innerHeight) : 1;
        if (domService.el.canvas.width === width && domService.el.canvas.height === height) return;
        // Resizing clears the backing surface; restore before the next draw.
        domService.el.canvas.width = width;
        domService.el.canvas.height = height;
        canvasNeedsClear = true;
    }

    function clearVisualCanvasOnce() {
        if (!canvasNeedsClear || !domService.el.canvas.width || !domService.el.canvas.height) return;
        canvasCtx.clearRect(0, 0, domService.el.canvas.width, domService.el.canvas.height);
        window.__auroraPerf.canvasClearCount++;
        canvasNeedsClear = false;
    }

    function nextLyricDelay(position) {
        if (!lyricClockAdvancing) return Infinity;
        const next = lyricsService.getNextLyricUpdateTime();
        return Number.isFinite(next) ? Math.max(0, (next - (position ?? playbackService.getCurrentTime())) * 1000) : Infinity;
    }

    function scheduleRender(force = false, position) {
        if (force) syncBackground();
        if (document.hidden) return;
        if (force) {
            syncVisualCanvasSize();
            visualClock.reset();
            lastBasicRenderAt = 0;
            clearTimeout(renderTimerId); renderTimerId = 0;
        }
        if (renderFrameId || renderTimerId) return;
        if (lastBasicRenderAt === 0 || visualEffectIsActive()) {
            renderFrameId = requestAnimationFrame(renderFrame);
            return;
        }
        const now = performance.now();
        const delay = playbackService.playbackState.isPlaying
            ? Math.min(nextLyricDelay(position), lastBasicRenderAt + BASIC_RENDER_INTERVAL_MS - now) : Infinity;
        if (delay === Infinity) return;
        if (delay <= 4) {
            renderFrameId = requestAnimationFrame(renderFrame);
            return;
        }
        renderTimerId = setTimeout(() => {
            renderTimerId = 0;
            if (!document.hidden && !renderFrameId) renderFrameId = requestAnimationFrame(renderFrame);
        }, delay);
    }

    function renderFrame(timestamp) {
        renderFrameId = 0;
        window.__auroraPerf.rafCount++;
        const effectActive = visualEffectIsActive();
        if (!effectActive) clearVisualCanvasOnce();
        // Share a position only within this callback. Seeks, loops and later frames read afresh.
        const clock = playbackService.playbackState.isPlaying ? playbackService.getCurrentTime() : null;
        lyricClockAdvancing = clock !== null && clock !== lastLyricClock;
        lastLyricClock = clock;
        const shouldUpdatePlayback = playbackService.playbackState.isPlaying || lastBasicRenderAt === 0;
        if (shouldUpdatePlayback && (lastBasicRenderAt === 0 || timestamp - lastBasicRenderAt >= BASIC_RENDER_INTERVAL_MS)) {
            lastBasicRenderAt = timestamp;
            updatePlaybackFrame(clock ?? playbackService.getCurrentTime());
        } else if (clock !== null && nextLyricDelay(clock) === 0) {
            lyricsService.refreshLyricHighlightAndCenter(false, clock);
        }
        if (effectActive) {
            const monitor = debug?.monitor;
            const now = monitor && performance.now();
            const drawn = renderVisuals(timestamp);
            monitor?.frame(now, drawn, visualClock);
        } else debug?.monitor?.suspend();
        if (!effectActive || domService.el.effectSel.value !== 'snow') lastSnowFrame = null;
        if (playbackService.playbackState.isPlaying || visualEffectIsActive()) scheduleRender(false, clock);
        else if (effectActive) syncVisualCanvasSize();
    }

    function showCurrentTime(now) {
        const timeStr = fmtTime(now);
        // 减少毫无必要的 DOM 文本节点写入
        if (_lastTimeStr !== timeStr) {
            domService.el.currTime.textContent = timeStr;
            _lastTimeStr = timeStr;
        }
    }

    function updatePlaybackFrame(now) {
        showCurrentTime(now);
        if (playbackService.playbackState.duration) {
            setPlaybackProgress(now / playbackService.playbackState.duration);
            prefetchService.onPlaybackProgress(playbackService.playbackState.duration - now);
        }
        // 刷新歌词高亮与居中（会做防抖判断）
        lyricsService.refreshLyricHighlightAndCenter(false, now);
    }

    function updateTheme(img) {
        let theme = noCoverTheme;
        if(img) {
            try {
                const width = img.naturalWidth, height = img.naturalHeight;
                if (!width || !height) throw new Error('Cover not loaded');
                const key = coverThemeKey(img.currentSrc || img.src);
                theme = themeCache.get(key);
                if (!theme) {
                    const scale = Math.min(1, 96 / Math.max(width, height));
                    themeColorCanvas.width = Math.max(1, Math.round(width * scale));
                    themeColorCanvas.height = Math.max(1, Math.round(height * scale));
                    // ColorThief 2.4 expects image dimensions, but drawImage also accepts a canvas.
                    themeColorCanvas.naturalWidth = themeColorCanvas.width;
                    themeColorCanvas.naturalHeight = themeColorCanvas.height;
                    const context = themeColorCanvas.getContext('2d', { willReadFrequently: true });
                    context.drawImage(img, 0, 0, themeColorCanvas.width, themeColorCanvas.height);
                    const pixels = context.getImageData(0, 0, themeColorCanvas.width, themeColorCanvas.height).data;
                    const spatial = sampleSpatialCover(pixels, themeColorCanvas.width, themeColorCanvas.height);
                    if (sameSpatialCover(spatial, lastTheme?.spatial)) {
                        themeCache.set(key, lastTheme);
                        return;
                    }
                    theme = themeCache.set(key, {
                        ...buildCoverTheme(pixels, colorThief.getPalette(themeColorCanvas, 8, 1)),
                        spatial
                    });
                }
            } catch(e) {
                theme = noCoverTheme;
                console.warn('Cover theme extraction failed:', e?.name || 'Error');
            } finally {
                themeColorCanvas.width = themeColorCanvas.height = 1;
            }
        }
        if (theme === lastTheme || sameSpatialCover(theme.spatial, lastTheme?.spatial)) return;
        lastTheme = theme;
        theme.colors.forEach((color, index) => document.body.style.setProperty(`--bg-${index + 1}`, color));
        document.body.style.setProperty('--bg-base', theme.base);
        background?.setTheme(theme);
    }

    let freqData = null;

    function renderVisuals(timestamp) {
        const mode = domService.el.effectSel.value;
        const w = domService.el.canvas.width, h = domService.el.canvas.height;
        const playing = playbackService.playbackState.isPlaying;
        if (playing && visualClock.shouldSample(timestamp)) {
            const analyser = playbackService.analyser;
            const fftSize = mode === 'bars' ? 2048 : mode === 'waves' ? 1024 : 512;
            if (analyser.fftSize !== fftSize) {
                analyser.fftSize = fftSize;
                analyser.smoothingTimeConstant = mode === 'bars' ? .65 : mode === 'waves' ? .35 : .8;
                // Match 60% playback gain before the analyser clips frequency values to bytes.
                const headroom = mode === 'bars' ? -20 * Math.log10(.6) : 0;
                analyser.minDecibels = -100 + headroom;
                analyser.maxDecibels = -30 + headroom;
            }
            if (!freqData || freqData.length !== analyser.frequencyBinCount) {
                freqData = new Uint8Array(analyser.frequencyBinCount);
            }
            analyser.getByteFrequencyData(freqData);
            if (mode !== 'snow') {
                const volume = mode === 'bars' ? playbackService.gainNode.gain.value : 1;
                musicVisuals.sample(mode, w, freqData, analyser.context.sampleRate / analyser.fftSize, timestamp, volume);
            }
        }
        if (!visualClock.shouldDraw(timestamp, compact.matches ? 120 : 180)) return;
        canvasCtx.clearRect(0,0,w,h);
        window.__auroraPerf.canvasClearCount++;
        canvasNeedsClear = false;

        if(mode==='snow') {
            const step = lastSnowFrame === null ? 1 : Math.min(4, (timestamp - lastSnowFrame) * 0.06);
            lastSnowFrame = timestamp;
            // 自适应雪花数量并保持左右均匀分布
            const maxParticles = Math.max(60, Math.floor(w / 8));
            if (particles.length > maxParticles) particles.length = maxParticles;
            while (particles.length < maxParticles) {
                particles.push({ x: Math.random() * w, y: Math.random() * -h, r: Math.random() * 3 + 1, s: Math.random() * 2 + 0.5 });
            }
            const bass = playing ? freqData[10] : 0;
            canvasCtx.fillStyle = "rgba(255,255,255,0.9)";
            for (let i = 0; i < particles.length; i++) {
                const p = particles[i];
                // 垂直移动，受低频影响但幅度较小
                p.y += p.s * (1 + (bass / 256) * 0.8) * step;
                // 温和水平漂移并加随机抖动，避免偏向一侧
                p.x += Math.sin(p.y * 0.01) * 0.5 * step + (Math.random() - 0.5) * 0.3 * Math.sqrt(step);
                // 越界处理：从顶部随机X重置，保持整体均匀
                if (p.y > h) {
                    p.y = -Math.random() * 20;
                    p.x = Math.random() * w;
                }
                if (p.x < -50 || p.x > w + 50) {
                    p.x = Math.random() * w;
                }
                canvasCtx.beginPath();
                canvasCtx.arc(p.x, p.y, Math.max(1, p.r), 0, Math.PI * 2);
                canvasCtx.fill();
            }
        } else {
            musicVisuals.draw(canvasCtx, w, h, playing, (lastTheme || noCoverTheme).colors, timestamp);
        }
        return true;
    }

    let initialized = false;
    return {
        showCurrentTime,
        setPlaybackProgress,
        scheduleRender,
        updateTheme,
        initialize() {
            if (initialized) return;
            initialized = true;
            background = createThreadedBackground(document.getElementById('background-canvas'), { workerSource: backgroundWorkerSource });
            background.setTheme(lastTheme || noCoverTheme);
            window.__auroraPerf = window.__auroraPerf || { rafCount: 0, canvasClearCount: 0 };

            domService.el.effectSel.addEventListener('change', () => {
                musicVisuals.reset();
                canvasNeedsClear = true;
                scheduleRender(true);
            });

            reducedMotionMedia.addEventListener('change', event => {
                reduced = event.matches;
                musicVisuals.reset();
                canvasNeedsClear = true;
                scheduleRender(true);
            });

            document.addEventListener('visibilitychange', () => {
                if (document.hidden) {
                    syncBackground();
                    musicVisuals.reset();
                    syncVisualCanvasSize();
                    lastSnowFrame = null;
                    if (renderFrameId) cancelAnimationFrame(renderFrameId);
                    if (renderTimerId) clearTimeout(renderTimerId);
                    renderFrameId = 0;
                    renderTimerId = 0;
                } else {
                    canvasNeedsClear = true;
                    scheduleRender(true);
                }
            });

            scheduleRender(true);

            window.addEventListener('resize', () => scheduleRender(true));

            updateTheme(null);
        }
    };
}
