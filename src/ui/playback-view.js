// @ts-check
import { fmtTime } from '../shared/text.js';

/** @param {Partial<Pick<import('../services.js').Services, 'dom' | 'content' | 'controls' | 'render' | 'lyrics'>>} services */
export function createPlaybackView({ dom, content, controls, render, lyrics } = {}) {
    let lastCanPause;
    function showTransport(canPause) {
        if (canPause !== lastCanPause) {
            const button = /** @type {HTMLButtonElement} */ (dom.el.playBtn);
            // Material Icons play/pause paths, adapted SVG wrappers; Apache-2.0, see THIRD_PARTY_NOTICES.txt.
            button.innerHTML = canPause ? '<svg viewBox="0 0 24 24"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>' : '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
            button.title = canPause ? '暂停' : '播放';
            button.setAttribute('aria-label', button.title);
            button.disabled = false;
            lastCanPause = canPause;
        }
        content.updateMusicMiniPlayer();
    }

    function showBuffered(percent) {
        dom.el.bufferLine.style.setProperty('--buffered', percent + '%');
    }

    return {
        showTransport, showBuffered,
        /** @param {import('../audio/playback.js').PlaybackStatus} status */
        showStatus(status, canPause) {
            dom.el.coverWrap.classList.toggle('playing', status === 'playing');
            dom.el.loadTip.style.display = status === 'loading' ? 'block' : 'none';
            document.querySelector('.main-container')?.setAttribute('aria-busy', String(status === 'loading'));
            showTransport(canPause);
            render.scheduleRender(true);
            lyrics.syncWordLyricPlayback();
            controls.syncToolbarVisibility();
        },
        refreshPosition() { render.scheduleRender(true); },
        showDuration(seconds) { dom.el.totalTime.textContent = fmtTime(seconds); },
        showLoop(active) { document.getElementById('loop-status').style.display = active ? 'inline' : 'none'; },
        showEngine(message) {
            const label = document.getElementById('playback-engine');
            if (label) label.textContent = message;
        },
        resetTimeline() {
            render.showCurrentTime(0);
            dom.el.totalTime.textContent = '00:00';
            render.setPlaybackProgress(0);
            showBuffered(0);
        },
        cancelDrag() { controls.cancelProgressDrag(); },
        previous() { document.getElementById('prev-btn')?.click(); },
        next() { document.getElementById('next-btn')?.click(); },
        bindMode(mode, onChange) {
            const select = /** @type {HTMLSelectElement} */ (document.getElementById('playback-mode'));
            if (!select) return;
            select.value = mode;
            select.addEventListener('change', () => onChange(select.value));
        }
    };
}
