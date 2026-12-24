const GROUP_SIZE = 32;
const POOL_LIMIT = GROUP_SIZE * 7;

export function useVirtualRows(count) {
    return count >= 3000 && !!window.CSS?.supports('contain-intrinsic-block-size', 'calc(32 * (25px + max(30px, 1lh)))')
        && window.CSS.supports('content-visibility', 'auto');
}

export function createVirtualRows(root, container, bindRow, releaseRow) {
    const pool = [], mounted = new Set(), live = new Map();
    let groups = [], matches = [], indexes = [];
    let previousTop = 0, previousTime = 0;

    function recycle(key) {
        const group = groups[key];
        mounted.delete(key);
        for (const row of group.children) {
            live.delete(row._queueIndex);
            releaseRow(row);
            if (pool.length < POOL_LIMIT) pool.push(row);
        }
        group.replaceChildren();
    }

    function mount(key) {
        if (!groups[key] || mounted.has(key)) return;
        const end = Math.min(indexes.length, (key + 1) * GROUP_SIZE);
        mounted.add(key);
        for (let pos = key * GROUP_SIZE; pos < end; pos++) {
            const index = indexes[pos];
            const row = bindRow(index, pool.pop());
            live.set(index, row);
            groups[key].appendChild(row);
        }
    }

    function locate(index) {
        if (!live.has(index) && matches[index]) mount(Math.floor(indexes.indexOf(index) / GROUP_SIZE));
        return live.get(index);
    }

    function draw() {
        if (!groups.length || !root.clientHeight || !root.classList.contains('show') || root.classList.contains('history-mode')) return;
        const height = groups[0].getBoundingClientRect().height / Math.min(GROUP_SIZE, indexes.length);
        if (!height) return;
        const top = root.scrollTop, now = performance.now(), delta = top - previousTop;
        const offset = root.getBoundingClientRect().top - container.getBoundingClientRect().top;
        const stride = height * GROUP_SIZE;
        const first = Math.max(0, Math.floor(offset / stride));
        const last = Math.floor((offset + root.clientHeight) / stride);
        // Keep a guard group on both sides and look 40 ms ahead while moving.
        const extra = Math.min(2, Math.floor(Math.abs(delta) * 40 / Math.max(5, now - previousTime) / stride));
        const low = Math.max(0, first - 1 - (delta < 0 ? extra : 0));
        const high = Math.min(groups.length - 1, last + 1 + (delta > 0 ? extra : 0));
        previousTop = top;
        previousTime = now;
        for (const key of mounted) {
            if ((key < low - 1 || key > high + 1) && !groups[key].contains(document.activeElement)) recycle(key);
        }
        for (let key = low; key <= high; key++) mount(key);
    }

    function rebuild() {
        for (const key of mounted) recycle(key);
        groups = [];
        indexes = [];
        matches.forEach((match, index) => { if (match) indexes.push(index); });
        const fragment = document.createDocumentFragment();
        for (let start = 0; start < indexes.length; start += GROUP_SIZE) {
            const group = document.createElement('div');
            group.className = 'pl-row-group';
            group.style.setProperty('--playlist-visible-rows', String(Math.min(GROUP_SIZE, indexes.length - start)));
            fragment.appendChild(group);
            groups.push(group);
        }
        container.replaceChildren(fragment);
        draw();
    }

    function visible() {
        const bounds = root.getBoundingClientRect();
        const result = [];
        for (const [index, row] of live) {
            const rect = row.getBoundingClientRect();
            if (rect.bottom > bounds.top && rect.top < bounds.bottom) result.push(index);
        }
        return result.sort((a, b) => a - b).slice(0, 20);
    }

    function onTab(event) {
        if (event.key !== 'Tab') return;
        const pos = indexes.indexOf(event.target._queueIndex);
        if (pos >= 0) locate(indexes[pos + (event.shiftKey ? -1 : 1)]);
    }

    root.addEventListener('scroll', draw, { passive: true });
    container.addEventListener('keydown', onTab);
    const resize = new window.ResizeObserver(draw);
    resize.observe(container);
    resize.observe(root);

    return {
        virtual: true, draw, visible, locate,
        get length() { return matches.length; },
        get visibleCount() { return indexes.length; },
        at: index => live.get(index),
        isVisible: index => !!matches[index],
        clear() { matches = []; rebuild(); },
        dispose() {
            root.removeEventListener('scroll', draw);
            container.removeEventListener('keydown', onTab);
            resize.disconnect();
        },
        append(_, nextMatches) {
            matches = matches.concat(nextMatches);
            rebuild();
        },
        filter(predicate) {
            matches = matches.map((_, index) => predicate(index));
            rebuild();
        },
        setVisible(index, value) {
            if (matches[index] === value) return false;
            matches[index] = value;
            rebuild();
            return true;
        }
    };
}
