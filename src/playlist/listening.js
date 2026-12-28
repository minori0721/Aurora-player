import { createListeningClock } from '../audio/listening.js';
import { listeningEntry, listeningKey, listeningStore, recentEntries } from '../storage/listening.js';
import { readPreference, savePreference } from '../storage/preferences.js';
import { matchesPlaylistSearch, normalizePlaylistSearch } from './search.js';
import { createImportPathFields } from './paths.js';

const SETTING = 'aurora_record_history';
const byId = id => document.getElementById(id);

export function createListening({ playback, queue, cache, playlistView, dom } = {}) {
    const root = dom.el.plSidebar, panel = byId('history-items'), list = byId('history-list');
    const status = byId('history-status'), clear = byId('history-clear');
    let enabled = readPreference(SETTING) !== 'off', recordingVersion = 0, visible = false;
    let input, token, entry, version = 0, entries = [], unavailable = false;
    let queueTop = 0, historyTop = 0;
    const timer = createListeningClock({
        clock: () => playback.listeningTime,
        record() {
            const item = { ...entry, at: Date.now() }, started = recordingVersion;
            void refresh(rows => {
                // A storage event can arrive after the database opens, or after opt-in resumes.
                if (!enabled || started !== recordingVersion || readPreference(SETTING) === 'off') return rows;
                return recentEntries(rows, item);
            });
        }
    });

    function sync(id, active) {
        if (id !== token) {
            timer.sync(id, false);
            token = id;
            entry = null;
        }
        if (!enabled) return;
        if (active && !entry) entry = listeningEntry(queue.currentTrack);
        timer.sync(id, active && !!entry);
    }

    async function refresh(update) {
        const request = ++version;
        try {
            const result = await listeningStore(cache, update);
            if (version !== request) return;
            entries = visible ? result : [];
            unavailable = false;
        } catch {
            if (version !== request) return;
            unavailable = true;
        }
        if (visible) render();
    }

    function useTrack(row, action) {
        const run = track => {
            if (action === 'play') void queue.playTemporaryNow(track);
            else {
                queue.enqueueTemporary([track], action === 'next');
                status.textContent = action === 'next' ? '已设为下一首' : '已加入临时队列';
            }
        };
        if (row.id) {
            run({ netease: true, songId: row.id, name: row.name,
                songData: { id: row.id, name: row.name, ar: row.artists, al: row.album, dt: row.duration } });
            return;
        }
        const original = queue.playlist.find(track => !track.netease && listeningKey(track) === row.key);
        if (original?.file || original?.fileHandle) return run({ ...original });
        const picker = document.createElement('input');
        picker.type = 'file';
        picker.accept = 'audio/*';
        status.textContent = '请重新选择 ' + row.fileName;
        picker.onchange = () => {
            const file = picker.files[0];
            if (!file) return;
            const asset = { ...createImportPathFields(row.relativePath), file };
            if (file.name !== row.fileName || listeningKey({ asset, file }) !== row.key) {
                status.textContent = '文件不匹配，请选择原文件';
                return;
            }
            const index = original ? queue.indexOfTrack(original) : -1;
            if (index >= 0) {
                original.file = original.asset.file = file;
                original.needsFile = false;
                playlistView.refreshPlaylistItem(index);
                run({ ...original });
            } else run({ file, asset, sourceKey: asset.pathKey, name: row.name });
        };
        picker.click();
    }

    function makeRow(row, subtitle) {
        const el = document.createElement('div');
        el.className = 'history-row';
        el.innerHTML = '<button class="history-play" type="button"><span class="history-cover"></span><span><b></b><small></small></span></button>'
            + '<details name="history-menu"><summary aria-label="更多操作" title="更多操作">···</summary><div></div></details>';
        el.querySelector('b').textContent = row.name;
        el.querySelector('small').textContent = subtitle || '本地音乐';
        el.querySelector('button').onclick = () => useTrack(row, 'play');
        if (row.album?.picUrl) {
            const img = document.createElement('img');
            img.alt = '';
            img.loading = 'lazy';
            img.src = row.album.picUrl;
            el.querySelector('.history-cover').append(img);
        } else el.querySelector('.history-cover').textContent = '♪';
        const menu = el.querySelector('details');
        function option(label, handler) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            if (handler) button.onclick = () => { menu.open = false; handler(); };
            menu.querySelector('div').append(button);
            return button;
        }
        option('下一首播放', () => useTrack(row, 'next'));
        option('加入队列', () => useTrack(row, 'append'));
        if (row.id) {
            for (const key of ['songLike', 'songCollect']) {
                const button = option('');
                button.dataset[key] = row.id;
                button.dataset.songTitle = row.name;
                button.innerHTML = '<span data-song-action-label></span>';
            }
        }
        option('移除记录', () => refresh(rows => rows.filter(item => item.key !== row.key)));
        return el;
    }

    function render() {
        const today = new Date(), yesterday = new Date();
        yesterday.setDate(today.getDate() - 1);
        const fragment = document.createDocumentFragment();
        const terms = normalizePlaylistSearch(input.value).split(/\s+/);
        let group;
        for (const row of entries) {
            const artist = row.artists?.map(a => a.name).join('、');
            const text = [row.name, artist, row.album?.name, row.fileName].join(' ');
            if (!matchesPlaylistSearch(normalizePlaylistSearch(text), terms)) continue;
            const date = new Date(row.at);
            const label = date.toDateString() === today.toDateString() ? '今天'
                : date.toDateString() === yesterday.toDateString() ? '昨天' : date.toLocaleDateString();
            if (group !== label) {
                const title = document.createElement('h4');
                title.textContent = group = label;
                fragment.append(title);
            }
            fragment.append(makeRow(row, artist));
        }
        list.replaceChildren(fragment);
        clear.disabled = !entries.length;
        status.textContent = unavailable ? '无法访问本机历史记录'
            : group ? '' : entries.length ? '没有匹配的歌曲' : '暂无播放历史';
        root.scrollTop = historyTop;
    }

    function select(history) {
        if (visible === history) return;
        visible = history;
        if (history) {
            if (!input) createSearch();
            queueTop = root.scrollTop;
            playlistView.pausePlaylistCovers();
        } else {
            historyTop = root.scrollTop;
            list.replaceChildren();
            entries = [];
        }
        root.classList.toggle('history-mode', history);
        panel.hidden = !history;
        byId('pl-tab').setAttribute('aria-pressed', String(!history));
        byId('history-tab').setAttribute('aria-pressed', String(history));
        if (history) {
            status.textContent = '';
            void refresh();
        } else {
            root.scrollTop = queueTop;
            playlistView.observePlaylistCovers();
        }
    }

    function createSearch() {
        const search = dom.el.plSearch.parentElement.cloneNode(true);
        input = search.querySelector('input');
        input.value = '';
        input.id = 'history-search';
        input.setAttribute('aria-label', '搜索播放历史');
        input.placeholder = '搜索播放历史';
        const erase = search.querySelector('button');
        erase.disabled = true;
        erase.id = 'history-erase';
        search.classList.add('history-search');
        dom.el.plSearch.parentElement.after(search);
        input.oninput = event => {
            if (event?.isComposing) return;
            erase.disabled = !input.value;
            historyTop = 0;
            render();
        };
        erase.onclick = () => { input.value = ''; input.oninput(); input.focus(); };
        input.onkeydown = event => {
            if (event.key === 'Escape' && input.value && !event.isComposing) {
                event.stopPropagation();
                event.preventDefault();
                erase.click();
            }
        };
    }

    function initialize() {
        root.addEventListener('scroll', () => {
            if (visible && list.childElementCount) historyTop = root.scrollTop;
        }, { passive: true });
        byId('pl-tab').onclick = () => select(false);
        byId('history-tab').onclick = () => select(true);
        const toggle = byId('history-enable');
        toggle.checked = enabled;
        function setRecording(value) {
            toggle.checked = enabled = value;
            if (!enabled) {
                recordingVersion++;
                timer.discard();
            }
        }
        toggle.onchange = () => {
            setRecording(toggle.checked);
            savePreference(SETTING, enabled ? null : 'off');
        };
        window.addEventListener('storage', event => {
            if ((event.key === SETTING || event.key === null) && event.storageArea === localStorage) {
                setRecording(event.newValue !== 'off');
            }
        });
        clear.onclick = () => {
            if (window.confirm('清空此浏览器中的全部播放历史？')) void refresh(() => []);
        };
    }
    return { initialize, sync, end: timer.end };
}
