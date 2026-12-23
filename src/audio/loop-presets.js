import { accessPresets, incompatiblePreset, loopTrackKey, makePreset } from '../storage/loop-presets.js';
import { createPresetView } from '../ui/loop-presets.js';

export function createLoopPresets({ cache, playback, queue, analysis, loop, view = createPresetView() }) {
    let current;
    const valid = session => session && session === current
        && playback.isPlaybackActionCurrent(session.token, session.track);
    const duration = () => playback.audioBuffer?.duration || playback.playbackState.duration || 0;
    const conflict = point => incompatiblePreset(point, current.ready ? duration() : 0, current.recording);

    function refresh() {
        if (!valid(current)) return;
        view.render(current.record, loop.range(), current.ready, conflict);
    }

    function restore(session) {
        if (!valid(session) || !session.record || (!session.ready && !session.idle)) return;
        refresh();
        if (session.restored || session.version !== loop.version(session.track) || loop.active()) return;
        session.restored = true;
        const { slots, selected, recent } = session.record;
        const point = slots[selected] || recent;
        if (!point) return;
        const warning = conflict(point);
        if (warning) return view.message(warning);
        // A playlist snapshot has no playable audio yet, even if a default exists.
        if (session.ready && selected >= 0) loop.enable(point);
        else loop.fill(point);
        refresh();
    }

    function select(track, idle = false) {
        view.reset();
        const key = loopTrackKey(track);
        current = null;
        if (!key) return;
        const session = current = { track, key, idle, ready: false, token: playback._currentPlayActionToken,
            version: loop.version(track), recording: '', record: null };
        return accessPresets(cache, key).then(record => {
            session.record = record;
            restore(session);
        }, () => {
            if (valid(session)) view.message('本地存储不可用，无法读取循环存档');
        });
    }

    function ready(info, source) {
        const track = queue.playlist[queue.curIdx];
        // Restored file handles can point to a file modified since the snapshot.
        if (!valid(current) || current.key !== loopTrackKey(track)) select(track);
        if (!current) return;
        current.ready = true;
        if (info) current.recording = JSON.stringify([source || 'official', info.md5 || '', info.type || '', info.size || 0]);
        restore(current);
    }

    function capture(range = loop.range()) {
        const rate = range?.rate ?? loop.rate();
        if (!current?.ready || !range || !(duration() >= range.end) || !Number.isSafeInteger(rate) || rate <= 0) return null;
        return makePreset(range, rate, duration(), current.recording);
    }

    async function write(session, update, message) {
        try {
            session.record = await accessPresets(cache, session.key, update);
        } catch (error) {
            if (!valid(session)) return;
            if (error.conflict) {
                session.record = error.conflict;
                refresh();
            }
            view.message(error.conflict ? error.message : '无法保存，请检查浏览器存储权限和空间');
            return;
        }
        if (valid(session)) {
            refresh();
            if (message) view.message(message);
        }
    }

    function remember(range) {
        if (!valid(current) || !current.ready) return;
        const point = range && capture(range);
        if (range && !point) return;
        return write(current, data => { data.recent = point; });
    }

    async function manage(action, index, candidate) {
        const session = current;
        if (!valid(session) || !session.record) return;
        view.message('');
        const { slots, selected, recent } = session.record;
        const item = index === -1 ? recent : slots[index];
        if (action === 'save' || action === 'overwrite') {
            const point = capture(candidate);
            if (!point) return view.message('请先设置有效的 A/B 区间');
            index = action === 'save' ? slots.indexOf(null) : index;
            const result = await view.edit(point, slots, index, action === 'overwrite');
            if (!result || !valid(session)) return;
            index = result.index;
            return change(data => { data.slots[index] = { ...point, name: result.name }; }, '已保存');
        }
        if (!item) return;
        if (action === 'export') return analysis.exportSLI(item, view.message);
        if (action === 'load' || action === 'preview') {
            if (!session.ready) return view.message('请先加载当前歌曲');
            const warning = conflict(item);
            if (item.end > duration()) return view.message(warning);
            if (warning && (!await view.confirm(warning, item, '继续') || !valid(session))) return;
            if (action === 'preview') {
                const version = loop.version(session.track);
                const ok = await analysis.previewPreset(item, () => valid(session) && version === loop.version(session.track));
                if (!ok && valid(session)) view.message('未能试听，请检查音频是否已加载');
                return;
            }
            analysis.cancelPreviewTimer();
            analysis.cancelLoopAnalysisRun();
            if (loop.active()) loop.enable(item);
            else {
                loop.fill(item, true);
                remember(item);
            }
            refresh();
            return;
        }
        if (action === 'default') {
            if (selected !== index && session.ready && conflict(item)) return view.message(conflict(item));
            if (selected !== index && (!await view.confirm('下次播放自动循环，流式播放将准备完整音频', item, '设为默认') || !valid(session))) return;
            return change(data => { data.selected = selected === index ? -1 : index; }, selected === index ? '已取消默认循环' : '下次播放时自动循环');
        }
        if (action === 'rename') {
            const name = await view.rename(item);
            if (name && valid(session)) return change(data => { data.slots[index].name = name; }, '已重命名');
        }
        if (action === 'delete' && await view.confirm('删除此存档？', item, '删除') && valid(session)) {
            return change(data => {
                data.slots[index] = null;
                if (data.selected === index) data.selected = -1;
            }, '已删除存档');
        }

        function change(update, message) {
            return write(session, data => {
                if (JSON.stringify(data.slots[index]) !== JSON.stringify(slots[index]) || data.selected !== selected) {
                    throw Object.assign(new Error('存档已变更，请重新选择'), { conflict: data });
                }
                update(data);
            }, message);
        }
    }

    view.bind(manage);
    return { select, ready, refresh, remember, save: candidate => manage('save', null, candidate) };
}
