import { createBottomSheet } from './bottom-sheet.js';
import { bindPanelInfo } from './panel-info.js';

export function createPanels({
    controls: controlsService,
    dom: domService,
    playlistView: playlistViewService
} = {}) {
    const compact = window.matchMedia('(max-width: 900px)');
    const sheets = new Map([
        ['analyze-panel', 'analysis-sheet', '智能分析'], ['loop-panel', 'loop-sheet', '循环设定'],
        ['sync-panel', 'sync-sheet', '设置']
    ].map(([id, prefix, label]) => [id, createBottomSheet({
        panel: document.getElementById(id), header: document.getElementById(`${prefix}-header`),
        handle: document.getElementById(`${prefix}-handle`), body: document.getElementById(`${prefix}-body`),
        controls: document.querySelector('.controls-row'), toolbar: document.querySelector('.top-bar'), label
    })]));
    let lastSheetId = null, closeInfo;
    const floatingPanels = new Map([
        ['playlist-sidebar', 'toggle-list'], ['loop-panel', 'toggle-loop-panel'],
        ['analyze-panel', 'toggle-analyze'], ['vol-popup', 'vol-btn'],
        ['advanced-menu', 'toggle-advanced'], ['sync-panel', 'toggle-sync']
    ].map(([id, triggerId]) => {
        const panel = document.getElementById(id);
        panel.hidden = true;
        panel.inert = true;
        panel.setAttribute('aria-hidden', 'true');
        document.getElementById(triggerId)?.setAttribute('aria-expanded', 'false');
        return [id, { panel, triggerId, open: false, frame: 0, exit: null }];
    }));

    function setFloatingPanel(id, open) {
        const state = floatingPanels.get(id);
        if (!state) return false;
        closeInfo?.();
        const { panel, triggerId } = state;
        open = Boolean(open);
        if (open && sheets.has(id)) {
            lastSheetId = id;
            if (compact.matches) hideOtherSheets(id);
        }
        cancelAnimationFrame(state.frame);
        state.frame = 0;
        state.exit = null;
        state.open = open;
        const setInteractive = node => {
            const saved = modalController.inertState.find(entry => entry[0] === node);
            if (saved) saved[1] = !open;
            node.inert = saved ? true : !open;
        };
        setInteractive(panel);
        if (open) panel.setAttribute('aria-hidden', 'false');
        document.getElementById(triggerId)?.setAttribute('aria-expanded', String(open));
        const fab = id === 'playlist-sidebar' ? document.getElementById('playlist-fab-group') : null;
        if (fab) setInteractive(fab);
        if (open) {
            const wasHidden = panel.hidden;
            panel.hidden = false;
            sheets.get(id)?.setOpen(true);
            if (fab) fab.hidden = false;
            const cssEntry = id === 'playlist-sidebar' && compact.matches && 'CSSStartingStyleRule' in window;
            if (wasHidden && !cssEntry && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                // Establish the closed pose before starting the entry transition.
                void panel.offsetWidth;
                state.frame = requestAnimationFrame(() => {
                    state.frame = 0;
                    if (state.open) {
                        panel.classList.add('show');
                        if (id === 'playlist-sidebar') playlistViewService.observePlaylistCovers();
                    }
                });
            } else panel.classList.add('show');
            if (id === 'playlist-sidebar' && panel.classList.contains('show')) playlistViewService.observePlaylistCovers();
        } else {
            sheets.get(id)?.setOpen(false);
            if (panel.contains(document.activeElement) || fab?.contains(document.activeElement)) {
                const trigger = document.getElementById(triggerId);
                if (trigger?.getClientRects().length) trigger.focus({ preventScroll: true });
                else document.getElementById('toggle-advanced')?.focus({ preventScroll: true });
            }
            panel.setAttribute('aria-hidden', 'true');
            panel.classList.remove('show');
            if (id === 'playlist-sidebar') playlistViewService.pausePlaylistCovers();
            // Only the current exit may hide the panel, even after close/open/close.
            const exit = panel.getAnimations?.().find(animation => animation.transitionProperty === 'transform');
            state.exit = exit;
            const finish = () => {
                if (state.open || state.exit !== exit) return;
                state.exit = null;
                panel.hidden = true;
                if (fab) fab.hidden = true;
            };
            if (exit) exit.finished.then(finish, finish);
            else finish();
        }
        return open;
    }

    function toggleFloatingPanel(id) {
        return setFloatingPanel(id, !floatingPanels.get(id)?.open);
    }

    function hideOtherSheets(keepId) {
        for (const id of sheets.keys()) {
            if (id !== keepId && floatingPanels.get(id).open) setFloatingPanel(id, false);
        }
    }

    const modalController = {
        active: null,
        previousFocus: null,
        closeHandler: null,
        inertState: [],
        open(overlay, closeHandler) {
            if (this.active === overlay) return;
            closeInfo?.();
            if (this.active && this.closeHandler) this.closeHandler();
            controlsService.syncToolbarVisibility();
            this.active = overlay;
            this.closeHandler = closeHandler;
            this.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            this.inertState = [];
            Array.from(document.body.children).forEach(node => {
                if (!(node instanceof HTMLElement) || node === overlay || node.tagName === 'SCRIPT' || node.tagName === 'DIALOG') return;
                this.inertState.push([node, node.inert]);
                node.inert = true;
            });
            overlay.style.display = overlay === domService.downloadModal ? 'flex' : '';
            overlay.inert = false;
            overlay.classList.add('show');
            overlay.setAttribute('aria-hidden', 'false');
            requestAnimationFrame(() => {
                if (this.active !== overlay) return;
                const focusable = this.getFocusable(overlay);
                (focusable[0] || overlay.querySelector('[role="dialog"]') || overlay).focus({ preventScroll: true });
            });
        },
        close(overlay, restoreFocus = true) {
            if (this.active !== overlay) {
                overlay.classList.remove('show');
                overlay.setAttribute('aria-hidden', 'true');
                if (overlay === domService.downloadModal) overlay.style.display = 'none';
                return;
            }
            this.inertState.forEach(([node, previous]) => { node.inert = previous; });
            this.inertState = [];
            const focusTarget = this.previousFocus;
            this.active = null;
            this.closeHandler = null;
            this.previousFocus = null;
            controlsService.syncToolbarVisibility();
            if (restoreFocus && focusTarget?.isConnected) focusTarget.focus({ preventScroll: true });
            if (overlay.contains(document.activeElement)) document.activeElement.blur();
            overlay.inert = true;
            overlay.setAttribute('aria-hidden', 'true');
            overlay.classList.remove('show');
            if (overlay === domService.downloadModal) overlay.style.display = 'none';
        },
        getFocusable(overlay) {
            return Array.from(overlay.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'))
                .filter(node => node instanceof HTMLElement && !node.hidden && node.getClientRects().length > 0);
        }
    };

    let initialized = false;
    return {
        get floatingPanels() { return floatingPanels; },
        resizeSettings() {
            if (compact.matches && floatingPanels.get('sync-panel').open) sheets.get('sync-panel').setOpen(true);
        },
        setFloatingPanel,
        toggleFloatingPanel,
        get modalController() { return modalController; },
        initialize() {
            if (initialized) return;
            initialized = true;
            sheets.forEach(sheet => sheet.initialize());
            closeInfo = bindPanelInfo();
            compact.addEventListener('change', () => {
                if (compact.matches) hideOtherSheets(floatingPanels.get(lastSheetId)?.open
                    ? lastSheetId : [...sheets.keys()].find(id => floatingPanels.get(id).open));
            });
            document.getElementById('playlist-fab-group').hidden = true;

            document.addEventListener('keydown', event => {
                if (document.querySelector('dialog[open]')) return;
                const overlay = modalController.active;
                if (!overlay) return;
                if (event.key === 'Escape') {
                    event.preventDefault();
                    const menu = event.target.closest?.('.music-song-menu[open]');
                    if (menu && overlay.contains(menu)) {
                        event.stopPropagation(); menu.open = false; menu.querySelector('summary')?.focus();
                        return;
                    }
                    modalController.closeHandler?.();
                    return;
                }
                if (event.key !== 'Tab') return;
                const focusable = modalController.getFocusable(overlay);
                if (!focusable.length) {
                    event.preventDefault();
                    (overlay.querySelector('[role="dialog"]') || overlay).focus();
                    return;
                }
                const first = focusable[0];
                const last = focusable[focusable.length - 1];
                if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            }, true);
        }
    };
}
