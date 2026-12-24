export const fold = value => String(value ?? '').normalize('NFKC').toLowerCase().trim();

export function searchableText(item) {
    const artists = item.ar || item.artists || (item.artist ? [item.artist] : []);
    return fold([item.name, item.alia, item.alias, item.tns, item.transNames, item.transName,
        item.al?.name, item.album?.name, artists.map(artist => artist?.name)].flat().join(' '));
}

export function filterItems(items, query, text = searchableText) {
    const words = fold(query).split(/\s+/);
    return items.filter(item => {
        const value = text(item);
        return words.every(word => value.includes(word));
    });
}

export function mergeArtistResults(local, remote, artistId) {
    const results = new Map(local.map(item => [Number(item.id), item]));
    for (const item of remote) {
        const artists = item.ar || item.artists || (item.artist ? [item.artist] : []);
        if (!results.has(Number(item.id)) && artists.some(a => Number(a?.id) === Number(artistId))) {
            results.set(Number(item.id), item);
        }
    }
    return [...results.values()];
}

// Keep the input outside of replaceable rows, including during incremental loads.
export function createFilter(visit, label, onFilter) {
    const bar = document.createElement('div');
    bar.className = 'music-filter';
    bar.innerHTML = '<button type="button" class="music-filter-toggle"><svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/></svg></button>'
        + '<input type="search" maxlength="120" autocomplete="off"><span role="status"></span>';
    const input = bar.querySelector('input'), toggle = bar.querySelector('button'), status = bar.querySelector('span');
    input.placeholder = label;
    input.setAttribute('aria-label', label);
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    input.value = visit.filter || '';
    function expand(value) {
        bar.classList.toggle('expanded', value);
        toggle.setAttribute('aria-expanded', String(value));
    }
    function update() {
        if (visit.filter === input.value) return;
        visit.filter = input.value;
        visit.filterPage = 0;
        onFilter(input.value.trim(), status);
    }
    expand(!!input.value);
    toggle.onclick = () => {
        if (bar.classList.contains('expanded') && !input.value) expand(false);
        else { expand(true); input.focus(); }
    };
    input.oninput = event => { if (!event.isComposing) update(); };
    input.addEventListener('compositionend', update);
    input.onkeydown = event => {
        if (event.key !== 'Escape' || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (input.value) { input.value = ''; update(); }
        else { expand(false); toggle.focus(); }
    };
    return { bar, status, refresh: () => onFilter(input.value.trim(), status) };
}

const playlistFilters = new WeakMap();

export function attachPlaylistFilter(container, visit) {
    const parent = container.parentElement;
    if (!parent || !visit) return;
    const rows = [...container.querySelectorAll('[data-action="load-playlist"]')];
    const existing = parent.querySelector('.music-filter');
    if (!rows.length) { existing?.remove(); return; }
    const texts = new Map(rows.map(row => [row, fold(row.querySelector('.netease-item-name').textContent)]));
    function apply(query, status) {
        const visible = new Set(filterItems(rows, query, row => texts.get(row)));
        rows.forEach(row => { row.hidden = !visible.has(row); });
        for (const title of container.querySelectorAll('.my-playlists-title')) {
            let next = title.nextElementSibling;
            while (next?.matches('[data-action="load-playlist"]') && next.hidden) next = next.nextElementSibling;
            title.hidden = !next?.matches('[data-action="load-playlist"]');
        }
        status.textContent = query ? visible.size + ' / ' + rows.length : '';
    }
    // Refresh only the result set. Replacing or re-focusing the input cancels IME composition.
    let state = playlistFilters.get(existing);
    if (state?.visit !== visit) {
        state = { visit };
        const filter = createFilter(visit, '搜索歌单名称', (query, status) => state.apply(query, status));
        state.status = filter.status;
        playlistFilters.set(filter.bar, state);
        if (existing) existing.replaceWith(filter.bar);
        else parent.insertBefore(filter.bar, container);
    }
    state.apply = apply;
    apply((visit.filter || '').trim(), state.status);
}
