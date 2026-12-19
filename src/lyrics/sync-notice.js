export function bindSyncNotice(el, act) {
    const notice = el('notice'), action = el('notice-action');
    const progress = el('notice-progress');
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    let timer, remaining, started, countdown, hovered = false, focused = false;
    function pause() {
        if (!timer) return;
        clearTimeout(timer);
        countdown?.pause();
        timer = null;
        remaining -= performance.now() - started;
    }
    function hide() {
        pause();
        countdown?.cancel();
        countdown = null;
        notice.hidden = true;
        hovered = focused = false;
    }
    function resume() {
        if (timer || notice.hidden || hovered || focused) return;
        started = performance.now();
        countdown?.play();
        timer = setTimeout(hide, remaining);
    }
    notice.onpointerenter = e => {
        if (e.pointerType !== 'touch') {
            hovered = true;
            pause();
        }
    };
    notice.onpointerleave = () => { hovered = false; resume(); };
    notice.addEventListener('focusin', () => { focused = true; pause(); });
    notice.addEventListener('focusout', e => {
        if (notice.contains(e.relatedTarget)) return;
        focused = false;
        resume();
    });
    notice.onkeydown = e => {
        if (e.key === 'Escape') {
            e.stopPropagation();
            hide();
        }
    };
    el('dismiss').onclick = hide;
    action.onclick = act;
    return {
        hide,
        show(text, label, duration) {
            if (document.hidden) return;
            pause();
            el('notice-text').textContent = text;
            action.textContent = label;
            notice.hidden = false;
            remaining = duration;
            countdown?.cancel();
            countdown = reduced.matches ? null : progress.animate?.([
                { transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }
            ], duration);
            if (hovered || focused) countdown?.pause();
            resume();
        }
    };
}

export function bindSyncInfo(el) {
    for (const name of ['detect', 'auto']) {
        const button = el(name + '-info'), text = el(name + '-help');
        button.title = text.textContent;
        button.onclick = () => {
            text.hidden = !text.hidden;
            button.setAttribute('aria-expanded', String(!text.hidden));
        };
    }
}
