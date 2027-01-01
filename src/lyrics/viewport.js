import { fmtTime } from '../shared/text.js';
import { createLyricMotion, LYRIC_SCROLL_DURATION_MS, LYRIC_SCROLL_EASING } from './motion.js';
import { createLyricWrapping } from './wrapping.js';
import { createLyricFontLoader, weightTiming } from './weight.js';

export const LYRIC_RESUME_DELAY_MS = 6000;
const SCROLL_SETTLE_MS = 180;

export function createLyricViewport(viewport, { content, returnButton, timeHint, seek, isPlaying, audioTime = t => t, alignmentTarget = null, layoutTarget = null, controlsTarget = null,
    environment = window, document: doc = document } = {}) {
    let lines = [], centers = [], geometry = [], active = -1, preview = null, browsing = false, disposed = false;
    let anticipated = -1;
    let followTarget = null, followEnd = null, layoutSmooth = false, pendingReflow = false;
    let scrolling = false, layoutDirty = false, refreshWrapping = false, returning = false, selecting = false, returnTimer = 0;
    let returnRevision = 0;
    let shownTime = null, shownFollowPoint = null, mobileFocus = null;
    let resumeTimer = 0, settleTimer = 0, paintFrame = 0, layoutFrame = 0, generation = 0;
    let playing = !!isPlaying(), pointer = null, touches = 0, touchMoved = false, keyboardReading = false;
    let suppressClickUntil = 0, lastScrollAt = -Infinity;
    const listeners = [], shell = viewport.parentNode;
    const reduced = environment.matchMedia('(prefers-reduced-motion: reduce)');
    const desktop = environment.matchMedia('(min-width: 901px)');
    const now = () => environment.performance.now();
    const height = () => viewport.clientHeight || viewport.offsetHeight || 1;
    const top = () => viewport.scrollTop || 0;
    const maxScroll = () => Math.max(0, (viewport.scrollHeight || 0) - height());
    const scrollMotion = createLyricMotion(viewport, {
        environment, document: doc, isReduced: () => reduced.matches, isMobile: () => !desktop.matches
    });
    const layoutShifts = new Map();
    const wrapping = createLyricWrapping(content, { environment, document: doc });
    const lyricFont = createLyricFontLoader(environment, doc);
    let fontTimer = 0;
    let followPoint = height() / 2;
    const listen = (target, type, callback, options) => {
        target?.addEventListener?.(type, callback, options);
        listeners.push(() => target?.removeEventListener?.(type, callback, options));
    };
    const clearResume = () => { environment.clearTimeout(resumeTimer); resumeTimer = 0; };
    const clearSettle = () => { environment.clearTimeout(settleTimer); settleTimer = 0; };
    const moveTo = scrollMotion.moveTo;
    const cancelFollowing = () => { cancelReturn(); anticipated = -1; followEnd = null; scrollMotion.cancel(); };

    function cancelReturn() {
        returnRevision++;
        environment.clearTimeout(returnTimer); returnTimer = 0;
        if (!returning) return;
        returning = false; followTarget = null;
        viewport.scrollTo?.({ top: top(), behavior: 'auto' });
    }

    function finishReturn() {
        if (!returning) return;
        returnRevision++;
        environment.clearTimeout(returnTimer); returnTimer = 0;
        returning = false; followTarget = null;
        if (layoutDirty || refreshWrapping) relayout(false, { position: false });
        const target = Math.max(0, Math.min(maxScroll(), centers[active] - followPoint));
        if (Number.isFinite(target) && Math.abs(target - top()) >= .5) align();
        else followTarget = target;
        paint();
    }

    function waitForReturn() {
        environment.clearTimeout(returnTimer);
        const revision = ++returnRevision;
        returnTimer = environment.setTimeout(() => { if (revision === returnRevision) finishReturn(); }, SCROLL_SETTLE_MS);
    }

    function cancelLayoutShifts() {
        for (const animation of layoutShifts.values()) animation.cancel();
        layoutShifts.clear();
    }

    function compensateReflow(previous, next) {
        if (!environment.CSS?.supports?.('translate', '0px') || reduced.matches || doc.hidden || browsing) return;
        const low = top() - height() * .25, high = top() + height() * 1.25;
        const shifts = [];
        for (let index = 0; index < next.length; index++) {
            const line = lines[index], old = previous[index], current = next[index];
            if (!old || typeof line.animate !== 'function' || Math.max(old.center, current.center) < low
                || Math.min(old.center, current.center) > high) continue;
            const animation = layoutShifts.get(line);
            const translate = animation ? environment.getComputedStyle(line).translate : '';
            const visibleOffset = parseFloat(translate?.split(/\s+/)[1]) || 0;
            const delta = old.center - current.center + visibleOffset;
            if (Math.abs(delta) > .5) shifts.push({ line, delta, animation });
        }
        for (const { line, delta, animation } of shifts.slice(0, 32)) {
            animation?.cancel();
            const nextAnimation = line.animate([{ translate: `0 ${delta}px` }, { translate: '0 0' }], {
                duration: LYRIC_SCROLL_DURATION_MS, easing: LYRIC_SCROLL_EASING
            });
            layoutShifts.set(line, nextAnimation);
            const release = () => { if (layoutShifts.get(line) === nextAnimation) layoutShifts.delete(line); };
            nextAnimation.finished.then(release, release);
        }
    }
    const selectionInside = () => {
        const selection = doc.getSelection?.();
        return selection && !selection.isCollapsed && content.contains(selection.anchorNode);
    };
    const blocked = () => doc.hidden || pointer || touches > 0 || keyboardReading || selectionInside();
    const nearestIndex = () => {
        if (!centers.length) return -1;
        const point = top() + followPoint;
        let low = 0, high = centers.length;
        while (low < high) { const mid = (low + high) >>> 1; if (centers[mid] < point) low = mid + 1; else high = mid; }
        if (!low) return 0;
        if (low === centers.length) return low - 1;
        return point - centers[low - 1] <= centers[low] - point ? low - 1 : low;
    };

    function showTime(index) {
        const time = audioTime(Number(lines[index]?.dataset.time));
        timeHint.hidden = !Number.isFinite(time) || time < 0;
        if (!timeHint.hidden) {
            if (shownTime !== time) {
                shownTime = time;
                timeHint.textContent = `浏览 ${fmtTime(time)}`;
                timeHint.setAttribute('aria-label', `浏览位置 ${fmtTime(time)}`);
            }
        }
    }

    function paint() {
        if (disposed) return;
        const index = browsing ? nearestIndex() : -1, next = lines[index] || null;
        if (next !== preview) { preview?.classList.remove('lyric-preview'); next?.classList.add('lyric-preview'); preview = next; }
        returnButton.hidden = !browsing || active < 0;
        if (browsing) showTime(index);
        else timeHint.hidden = true;
        if (!returnButton.hidden) {
            const position = centers[active] - top();
            const direction = position < height() * .15 ? 'up' : position > height() * .85 ? 'down' : 'here';
            if (returnButton.dataset.direction !== direction) returnButton.dataset.direction = direction;
        }
    }

    function schedulePaint() {
        if (paintFrame || disposed || doc.hidden) return;
        paintFrame = environment.requestAnimationFrame(() => { paintFrame = 0; paint(); });
    }

    function align(smooth = true) {
        if (returning) return;
        const index = anticipated >= 0 ? anticipated : active;
        if (index < 0 || !Number.isFinite(centers[index])) return;
        const target = centers[index] - followPoint;
        followTarget = target;
        followEnd = moveTo(target, smooth && Math.abs(target - top()) < height() * 3);
    }

    function returnToCurrent() {
        if (!lines.length || active < 0 || disposed) return;
        const restoreFocus = doc.activeElement === returnButton;
        cancelFollowing(); anticipated = -1;
        cancelLayoutShifts(); scrolling = false;
        clearResume(); clearSettle(); browsing = false; keyboardReading = false;
        shell.classList?.remove('lyrics-browsing');
        if (layoutFrame || layoutDirty || refreshWrapping || wrapping.layout(lines[active])) relayout(false, { position: false });
        paint();
        const target = Math.max(0, Math.min(maxScroll(), centers[active] - followPoint));
        followTarget = target;
        if (!reduced.matches && !doc.hidden && typeof viewport.scrollTo === 'function' && Math.abs(target - top()) >= .5) {
            returning = true;
            viewport.scrollTo({ top: target, behavior: 'smooth' });
            waitForReturn();
        } else moveTo(target);
        if (restoreFocus) viewport.focus({ preventScroll: true });
    }

    function armResume() {
        clearResume();
        if (!browsing || !playing || blocked() || disposed) return;
        const stamp = generation;
        resumeTimer = environment.setTimeout(() => {
            resumeTimer = 0;
            if (stamp === generation && browsing && isPlaying() && !blocked()) returnToCurrent();
        }, LYRIC_RESUME_DELAY_MS);
    }

    function settled() {
        clearSettle();
        if (returning) { finishReturn(); return; }
        if (!browsing || !scrolling || pointer || touches) return;
        scrolling = false;
        if (layoutDirty || refreshWrapping || wrapping.layout(lines[nearestIndex()])) relayout();
        schedulePaint(); armResume();
    }

    function beginBrowsing() {
        if (!browsing || returning) cancelFollowing();
        if (!lines.length || maxScroll() < 1) return;
        if (!browsing) { browsing = true; shell.classList?.add('lyrics-browsing'); moveTo(top()); }
        scrolling = true;
        if (layoutFrame) { environment.cancelAnimationFrame(layoutFrame); layoutFrame = 0; layoutDirty = true; }
        clearResume(); schedulePaint();
    }

    function settleAfterRelease() {
        if (settleTimer) return;
        if (browsing && scrolling) {
            const remaining = SCROLL_SETTLE_MS - (now() - lastScrollAt);
            if (remaining <= 0) settled();
            else settleTimer = environment.setTimeout(settled, remaining);
        } else armResume();
    }

    function measureLine(line) {
        const original = line.querySelector('.lyric-original');
        const visual = line.querySelector('.lyric-visual');
        const height = line.offsetHeight;
        const origin = original ? original.offsetTop + original.offsetHeight / 2 : height / 2;
        // The inner scale uses a local origin; scrolling uses the outer row's coordinates.
        const anchor = origin + (visual && original ? visual.offsetTop : 0);
        return { height, origin, anchor, center: line.offsetTop + anchor };
    }

    function geometryChanged(index) {
        if (!lines[index]) return false;
        const previous = geometry[index], next = measureLine(lines[index]);
        return !previous || previous.height !== next.height || previous.anchor !== next.anchor || previous.center !== next.center || previous.origin !== next.origin;
    }

    function relayout(smooth = false, { position = true } = {}) {
        if (disposed) return;
        if (browsing && scrolling) { layoutDirty = true; return; }
        if (refreshWrapping) { wrapping.refresh(lines); refreshWrapping = false; }
        layoutDirty = false;
        smooth = smooth || layoutSmooth; layoutSmooth = false;
        environment.cancelAnimationFrame(layoutFrame); layoutFrame = 0;
        const index = browsing && position ? nearestIndex() : -1;
        const offset = index >= 0 ? centers[index] - top() - followPoint : 0;
        const visibleHeight = height();
        // Keep one mobile anchor across cues and text modes, independent of line length.
        followPoint = visibleHeight * (desktop.matches ? .5 : .35);
        if (desktop.matches) mobileFocus = null;
        if (alignmentTarget && desktop.matches) {
            const box = viewport.getBoundingClientRect(), target = alignmentTarget.getBoundingClientRect();
            const point = target.top + target.height / 2 - box.top;
            if (box.height > 0 && target.height > 0 && Number.isFinite(point)) {
                // Keep the desktop anchor inside the unfaded portion of the lyric viewport.
                followPoint = Math.max(visibleHeight * .15, Math.min(visibleHeight * .85, point));
            }
        } else if (!desktop.matches && layoutTarget && controlsTarget) {
            const box = viewport.getBoundingClientRect(), layout = layoutTarget.getBoundingClientRect();
            const controls = controlsTarget.getBoundingClientRect();
            const style = environment.getComputedStyle(viewport);
            const readingTail = parseFloat(style.scrollPaddingBottom) || 0;
            const headroom = Math.min(visibleHeight * .5, parseFloat(style.scrollPaddingTop) || visibleHeight * .1);
            if (layout.height > 0 && controls.height > 0 && visibleHeight > 0) {
                const key = [layout.width, layout.height, controls.height, box.width, readingTail].join(':');
                // Retain the distance from the controls when metadata or subtitles change height.
                if (mobileFocus?.key !== key) mobileFocus = { key, distance: Math.max(visibleHeight * .65, readingTail) };
                const bottom = Math.min(box.top + visibleHeight, controls.top);
                const point = bottom - mobileFocus.distance - box.top;
                followPoint = Math.max(headroom, Math.min(visibleHeight * .9, point));
            }
        }
        const point = `${followPoint}px`;
        if (shownFollowPoint !== followPoint) {
            shownFollowPoint = followPoint;
            viewport.style.setProperty('--lyric-follow-point', point);
        }
        const paddingTop = lines.length ? point : '0px';
        const paddingBottom = lines.length ? `${visibleHeight - followPoint}px` : '0px';
        if (content.style.paddingTop !== paddingTop) content.style.paddingTop = paddingTop;
        if (content.style.paddingBottom !== paddingBottom) content.style.paddingBottom = paddingBottom;
        wrapping.layout(lines[index >= 0 ? index : anticipated >= 0 ? anticipated : active]);
        // Read geometry together, then update only changed transform anchors.
        const next = lines.map(measureLine);
        content.classList?.remove('lyric-measuring');
        if (pendingReflow && position) compensateReflow(geometry, next);
        pendingReflow = false;
        next.forEach(({ origin }, index) => {
            if (geometry[index]?.origin !== origin) lines[index].style.setProperty('--lyric-anchor-y', `${origin}px`);
        });
        geometry = next;
        centers = next.map(line => line.center);
        scrollMotion.refresh();
        const followIndex = anticipated >= 0 ? anticipated : active;
        if (position && browsing && index >= 0 && !pointer && !touches) {
            const target = centers[index] - followPoint - offset;
            if (Math.abs(target - top()) > .5) moveTo(target);
        }
        else if (position && !browsing && Number.isFinite(centers[followIndex])
            && (followTarget === null || Math.abs(centers[followIndex] - followPoint - followTarget) > .5)) align(smooth);
        paint();
    }

    function scheduleLayout(smooth = false) {
        if (smooth === true) layoutSmooth = true;
        if (browsing && scrolling) { layoutDirty = true; return; }
        if (disposed || layoutFrame || doc.hidden) return;
        layoutFrame = environment.requestAnimationFrame(() => { layoutFrame = 0; relayout(); });
    }

    function reset() {
        environment.clearTimeout(fontTimer);
        fontTimer = 0;
        content.style.setProperty('--lyric-jp-face', '');
        content.style.setProperty('--lyric-sc-face', '');
        content.classList?.remove('lyric-variable', 'lyric-measuring', 'lyric-font-pending');
        wrapping.reset();
        generation++; clearResume(); clearSettle();
        cancelFollowing(); cancelLayoutShifts();
        scrollMotion.reset();
        environment.cancelAnimationFrame(paintFrame); environment.cancelAnimationFrame(layoutFrame);
        paintFrame = layoutFrame = 0;
        if (pointer || touches) suppressClickUntil = now() + 500;
        pointer = null; touches = 0; touchMoved = false; keyboardReading = false;
        preview?.classList.remove('lyric-preview'); preview = null;
        lines = []; centers = []; geometry = []; active = -1; browsing = false;
        followTarget = followEnd = null; layoutSmooth = false; pendingReflow = false;
        scrolling = layoutDirty = refreshWrapping = returning = selecting = false; shownTime = null;
        shell.classList?.remove('lyrics-browsing');
        shell.classList?.add('lyrics-static');
        content.style.paddingTop = content.style.paddingBottom = '0px';
        content.style.transform = '';
        returnButton.hidden = timeHint.hidden = true;
        moveTo(0);
    }

    function syncPlayback() {
        const next = !!isPlaying();
        if (next === playing) return;
        playing = next;
        if (!playing && anticipated >= 0) {
            cancelFollowing(); followTarget = null;
            if (!browsing && !blocked()) align();
        }
        if (playing && !settleTimer) armResume(); else clearResume();
    }

    function activate(line) {
        if (!line || !lines.includes(line) || selectionInside()) return;
        const time = Number(line.dataset.time);
        if (!Number.isFinite(time) || time < 0) return;
        const stamp = generation;
        cancelFollowing(); clearResume(); clearSettle();
        // Commit the transport and active row before allowing a single positioning pass.
        selecting = true;
        let accepted;
        try { accepted = seek(audioTime(time)) !== false; }
        finally { selecting = false; }
        if (disposed || stamp !== generation) return;
        if (accepted) returnToCurrent();
        else if (!browsing && !blocked()) align();
        else armResume();
    }

    listen(viewport, 'scroll', () => {
        if (returning) { waitForReturn(); return; }
        if (!browsing && (pointer || touches)) beginBrowsing();
        if (!browsing) return;
        scrolling = true;
        if (touches) touchMoved = true;
        lastScrollAt = now(); clearResume(); clearSettle(); schedulePaint();
        settleTimer = environment.setTimeout(settled, SCROLL_SETTLE_MS);
    }, { passive: true });
    listen(viewport, 'scrollend', () => {
        // Cancelling an older native scroll may deliver its scrollend after a new return starts.
        if (returning && Math.abs(top() - Math.max(0, Math.min(maxScroll(), followTarget))) >= .5) { waitForReturn(); return; }
        settled();
    }, { passive: true });
    listen(viewport, 'wheel', event => {
        if (event.ctrlKey || !event.deltaY) return;
        beginBrowsing(); clearSettle();
        settleTimer = environment.setTimeout(settled, SCROLL_SETTLE_MS);
    }, { passive: true });
    listen(viewport, 'pointerdown', event => {
        if (event.button > 0) return;
        cancelFollowing();
        if (browsing && now() - lastScrollAt < SCROLL_SETTLE_MS) suppressClickUntil = now() + 500;
        pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
        clearResume();
    }, { passive: true });
    listen(viewport, 'pointermove', event => {
        if (!pointer || pointer.id !== event.pointerId) return;
        if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 9) {
            pointer.moved = true; beginBrowsing();
        }
    }, { passive: true });
    const releasePointer = event => {
        if (!pointer || pointer.id !== event.pointerId) return;
        if (pointer.moved || event.type === 'pointercancel') suppressClickUntil = now() + 500;
        pointer = null;
        if (!browsing && !touches && !selectionInside()) align();
        settleAfterRelease();
    };
    listen(doc, 'pointerup', releasePointer, { passive: true });
    listen(doc, 'pointercancel', releasePointer, { passive: true });
    listen(viewport, 'touchstart', event => { cancelFollowing(); if (!touches) touchMoved = false; touches = event.touches.length; clearResume(); }, { passive: true });
    const releaseTouch = event => {
        touches = event.touches.length;
        if (!touches) {
            if (touchMoved) suppressClickUntil = now() + 500;
            touchMoved = false;
            if (!browsing && !pointer && !selectionInside()) align();
            settleAfterRelease();
        }
    };
    listen(viewport, 'touchend', releaseTouch, { passive: true });
    listen(viewport, 'touchcancel', releaseTouch, { passive: true });
    listen(content, 'click', event => {
        const line = event.target.closest?.('[data-lyric-time]');
        if (now() < suppressClickUntil || pointer?.moved) { event.preventDefault(); return; }
        activate(line);
    });
    listen(content, 'pointerover', event => {
        if (event.pointerType === 'mouse' && !browsing) showTime(lines.indexOf(event.target.closest?.('[data-lyric-time]')));
    });
    listen(content, 'pointerleave', () => { if (!browsing) timeHint.hidden = true; });
    listen(viewport, 'keydown', event => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key === 'Escape' && browsing) { event.preventDefault(); event.stopPropagation(); returnToCurrent(); return; }
        const line = event.target.closest?.('[data-lyric-time]');
        if (event.key === 'Enter' || (event.key === ' ' && line)) {
            event.preventDefault(); event.stopPropagation(); activate(line || lines[nearestIndex()]); return;
        }
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
            keyboardReading = true; beginBrowsing(); event.stopPropagation();
        }
    });
    listen(viewport, 'focusout', event => {
        if (!viewport.contains(event.relatedTarget)) { keyboardReading = false; armResume(); }
    });
    listen(returnButton, 'click', returnToCurrent);
    listen(doc, 'selectionchange', () => { if (browsing) armResume(); });
    listen(doc, 'visibilitychange', () => {
        clearResume(); cancelFollowing(); cancelLayoutShifts(); followTarget = null;
        scrollMotion.cancel(true);
        if (!doc.hidden) { scheduleLayout(); armResume(); }
    });
    listen(reduced, 'change', () => {
        if (!reduced.matches) return;
        cancelFollowing(); cancelLayoutShifts(); followTarget = null;
        scrollMotion.cancel(true);
        layoutSmooth = pendingReflow = false;
        if (!doc.hidden) relayout();
    });
    listen(environment, 'resize', () => { cancelFollowing(); cancelLayoutShifts(); followTarget = null; scheduleLayout(); });
    listen(doc.fonts, 'loadingdone', () => { wrapping.invalidate(); scheduleLayout(); });
    const observer = environment.ResizeObserver ? new environment.ResizeObserver(entries => {
        if (disposed || doc.hidden) return;
        if (entries?.some(entry => entry.target !== content)) relayout();
        else scheduleLayout();
    }) : null;
    observer?.observe(viewport); observer?.observe(content);
    if (layoutTarget) observer?.observe(layoutTarget);
    if (controlsTarget) observer?.observe(controlsTarget);
    if (alignmentTarget) {
        observer?.observe(alignmentTarget);
        if (shell.parentElement) {
            observer?.observe(shell.parentElement);
            for (const sibling of shell.parentElement.children) if (sibling !== shell) observer?.observe(sibling);
        }
    }

    function applyFont({ jp, sc }) {
        // Pin only faces ready at reveal. Native CSS stacks remain available
        // independently of variable weight support.
        if (jp?.family) content.style.setProperty('--lyric-jp-face', jp.family);
        if (sc.family && (!jp || sc.mixed)) content.style.setProperty('--lyric-sc-face', sc.family);
        if (!(jp || sc).family) return;
        content.style.setProperty('--lyric-weight-in', weightTiming(260));
        content.style.setProperty('--lyric-weight-out', weightTiming(320));
        content.classList.add('lyric-variable', 'lyric-measuring');
    }

    function prepareFont(language) {
        const font = lyricFont(language);
        if (!font) return;
        if (!font.ready) return applyFont(font);

        // Only the first local lookup can delay the reveal. A late result
        // stays cached for the next track, never changing visible line breaks.
        const stamp = generation;
        content.classList.add('lyric-font-pending');
        const reveal = () => {
            if (stamp !== generation || !fontTimer) return;
            environment.clearTimeout(fontTimer);
            fontTimer = 0;
            content.classList.remove('lyric-font-pending');
            if (!font.jp?.family && !font.sc.family) return;
            applyFont(font);
            wrapping.invalidate();
            if (!doc.hidden) relayout();
        };
        fontTimer = environment.setTimeout(reveal, 120);
        font.ready.then(reveal);
    }

    function setLines(next, language) {
        reset();
        lines = [...next];
        shell.classList?.toggle('lyrics-static', !lines.length);
        if (lines.length) prepareFont(language);
        wrapping.refresh(lines);
        relayout();
    }

    return {
        reset, relayout(smooth = false) { refreshWrapping = true; relayout(smooth); }, syncPlayback, returnToCurrent,
        setLines,
        anticipate(index) {
            if (disposed || selecting || returning || browsing || blocked() || reduced.matches || !isPlaying() || active < 0 || index <= active
                || !Number.isFinite(centers[index])) return false;
            if (anticipated === index) return true;
            // Passive rows can separate two consecutive cues. Never start an instant jump early.
            if (index > active + 1 && Math.abs(centers[index] - followPoint - top()) >= height() * 3) return false;
            anticipated = index;
            if (wrapping.layout(lines[index]) || layoutFrame || geometryChanged(active) || geometryChanged(index)) relayout(true);
            else align();
            return true;
        },
        setActive(index, force = false) {
            syncPlayback();
            const changed = active !== index;
            const previous = active;
            const continuing = anticipated === index && !force;
            if (changed || force) anticipated = -1;
            active = index;
            if (!changed && !force) return;
            if (selecting || browsing || returning) {
                layoutDirty = true;
                scrollMotion.setActive(lines[index], { smooth: previous >= 0 });
                paint();
                return;
            }
            if (wrapping.layout(lines[index]) || layoutFrame || geometryChanged(previous) || geometryChanged(index)) {
                pendingReflow = pendingReflow || previous >= 0 && changed;
                // Apply the changed row geometry before this frame paints, not one frame later.
                if (doc.hidden) scheduleLayout(previous >= 0);
                else relayout(previous >= 0);
            }
            else if (browsing) { if (changed || force) paint(); }
            else if ((changed || force) && !continuing) align(previous >= 0);
            scrollMotion.setActive(lines[index], { smooth: previous >= 0, endAt: browsing ? null : followEnd });
        },
        dispose() {
            if (disposed) return;
            reset(); disposed = true; scrollMotion.dispose(); observer?.disconnect(); listeners.forEach(remove => remove());
        }
    };
}
