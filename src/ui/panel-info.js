// Tips live outside the scrollable sheets, so they neither resize nor get clipped by them.
function positionTip(button, tip) {
    const rect = button.getBoundingClientRect();
    const edge = 12, gap = 4;
    const above = rect.top - gap - edge, below = window.innerHeight - rect.bottom - gap - edge;
    tip.style.maxHeight = Math.max(above, below) + 'px';
    const { width, height } = tip.getBoundingClientRect();
    const left = Math.min(rect.left + (rect.width - width) / 2, window.innerWidth - width - edge);
    tip.style.left = Math.round(Math.max(edge, left)) + 'px';
    tip.style.top = Math.round(above >= height || above > below ? rect.top - gap - height : rect.bottom + gap) + 'px';
}

export function bindPanelInfo() {
    let active, pinned, leaveTimer;

    function close() {
        if (!active) return;
        clearTimeout(leaveTimer);
        active.events.abort();
        active.tip.hidden = true;
        active.button.setAttribute('aria-expanded', 'false');
        active = null;
        pinned = false;
    }

    function open(button, tip) {
        clearTimeout(leaveTimer);
        if (active?.button === button) return;
        close();
        const events = new AbortController();
        active = { button, tip, events };
        button.setAttribute('aria-expanded', 'true');
        tip.hidden = false;
        positionTip(button, tip);

        const options = { capture: true, signal: events.signal };
        function outside(event) {
            if (!button.contains(event.target) && !tip.contains(event.target)) close();
        }
        document.addEventListener('pointerdown', outside, options);
        document.addEventListener('focusin', outside, options);
        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            close();
        }, options);
        button.closest('.panel-float').addEventListener('scroll', event => {
            if (event.target.contains(button)) close();
        }, options);
        window.addEventListener('resize', close, options);
        window.addEventListener('blur', close, options);
    }

    for (const button of document.querySelectorAll('.panel-info')) {
        const tip = document.getElementById(button.getAttribute('aria-describedby'));
        button.onpointerenter = event => {
            if (event.pointerType === 'mouse' && !pinned) open(button, tip);
        };
        button.onfocus = () => {
            if (button.matches(':focus-visible')) open(button, tip);
        };
        button.onclick = () => {
            if (active?.button === button && pinned) return close();
            open(button, tip);
            pinned = true;
        };
        tip.onpointerenter = () => clearTimeout(leaveTimer);
        button.onpointerleave = tip.onpointerleave = () => {
            if (!pinned && active?.button === button) leaveTimer = setTimeout(close, 150);
        };
    }
    return close;
}
