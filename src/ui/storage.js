import { storageStats, clearAnalysis, exportBackup, importBackup } from '../storage/backup.js';
import { backupData, MAX_BACKUP_BYTES } from '../storage/backup-schema.js';

function usage(bytes) {
    return bytes < 1024 ? bytes + ' B' : bytes < 1024 ** 2
        ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1024 ** 2).toFixed(1) + ' MB';
}

export function initializeStoragePanel({ cache, persistence, lyrics, playback, panels }) {
    const byId = id => document.getElementById(id);
    const el = id => byId('storage-' + id);
    const section = byId('storage-settings');
    const persist = el('persist');
    let preview, busy = false;
    function status(message) {
        el('status').textContent = message;
        if (message) el('status').scrollIntoView?.({ block: 'nearest' });
    }
    function showPreview(data) {
        preview = data;
        el('main').hidden = !!data;
        el('preview').hidden = !data;
        if (data) {
            el('summary').textContent = '歌单 ' + (data.playlist?.tracks.length || 0) + ' 首，历史 ' + data.history.length
                + ' 条，循环存档 ' + data.loops.length + ' 首，手动纠偏 ' + data.offsets.length + ' 条。';
            el('queue').disabled = !data.playlist;
            el('queue').checked = el('prefs').checked = false;
        }
        byId('sync-sheet-body').scrollTop = 0;
        panels.resizeSettings();
    }
    async function refresh() {
        const { userBytes, autoCount, autoBytes, publicCache } = await storageStats(cache);
        el('user').textContent = usage(userBytes);
        el('public').textContent = publicCache.count + ' 条 · ' + usage(publicCache.bytes);
        el('auto').textContent = autoCount + ' 条 · ' + usage(autoBytes);
        el('reset').disabled = !autoCount;
    }
    async function run(action) {
        if (busy) return;
        busy = true;
        status('');
        section.setAttribute('aria-busy', 'true');
        try { await action(); }
        catch (error) {
            status(error.name === 'QuotaExceededError' ? '存储空间不足，操作未完成' :
                error.name === 'SyntaxError' ? '文件格式不正确，无法读取' :
                error.name === 'Error' ? error.message : '操作失败，请检查文件或浏览器存储权限');
        } finally {
            section.removeAttribute('aria-busy');
            busy = false;
        }
    }
    async function protection(request) {
        const storage = navigator.storage;
        try {
            if (!storage?.persisted || !storage.persist) throw new Error();
            const granted = await (request ? storage.persist() : storage.persisted());
            persist.disabled = granted;
            persist.textContent = granted ? '已获保护' : '申请保护';
            if (request) status(granted ? '浏览器已允许持久存储' : '浏览器未授权，请定期导出备份');
        } catch {
            persist.disabled = true;
            persist.textContent = '当前不可用';
        }
    }
    function select(storage) {
        if (busy) return;
        section.hidden = !storage;
        byId('lyrics-settings').hidden = storage;
        byId('settings-storage').setAttribute('aria-pressed', String(storage));
        byId('settings-lyrics').setAttribute('aria-pressed', String(!storage));
        showPreview(null);
        if (storage) run(() => Promise.all([protection(false), refresh()]));
    }
    byId('settings-storage').onclick = () => select(true);
    byId('settings-lyrics').onclick = () => select(false);
    el('protection').ontoggle = event => {
        panels.resizeSettings();
        if (event.target.open) event.target.scrollIntoView({ block: 'nearest' });
    };
    persist.onclick = () => run(() => protection(true));
    el('clear').onclick = () => run(async () => {
        const result = await cache.publicCacheStats(true);
        await refresh();
        status('已清理 ' + result.count + ' 条公开缓存');
    });
    el('reset').onclick = () => run(async () => {
        if (!window.confirm('清除自动检测结果？之后播放时可能重新检测。手动调整和已确认的建议会保留。')) return;
        await clearAnalysis(cache);
        await refresh();
        status('已清除自动检测结果，当前歌曲不变');
    });
    async function flush() {
        if (await lyrics.flushOffsets() === false) throw new Error('本次歌词调整未保存，请重试');
    }
    el('export').onclick = () => run(async () => {
        await flush();
        const report = {};
        const data = await exportBackup(cache, persistence, report);
        const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
        if (blob.size > MAX_BACKUP_BYTES) throw new Error('备份超过 32 MB，无法导出');
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = 'Aurora-' + new Date().toISOString().slice(0, 10) + '.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
        const notes = ['已请求下载备份'];
        if (report.skipped) notes.push('跳过 ' + report.skipped + ' 条无效或重复记录');
        if (report.shortened) notes.push('截短 ' + report.shortened + ' 个超长字段');
        status(notes.join('，'));
    });
    el('import').onclick = () => { if (!busy) el('file').click(); };
    el('file').onchange = () => run(async () => {
        const file = el('file').files[0];
        el('file').value = '';
        if (!file) return;
        if (file.size > MAX_BACKUP_BYTES) throw new Error('只支持 32 MB 以内的备份');
        try { showPreview(backupData(JSON.parse(await file.text()))); }
        catch { throw new Error('无法读取此备份，请检查文件及版本'); }
    });
    el('cancel').onclick = () => { if (!busy) { showPreview(null); status(''); } };
    el('apply').onclick = () => run(async () => {
        if (!preview) return;
        if (playback.playbackState.isPlaying || playback.playbackState.status === 'loading') {
            throw new Error('请先暂停播放，再确认导入');
        }
        await flush();
        await importBackup(cache, persistence, preview, { playlist: el('queue').checked, preferences: el('prefs').checked });
        window.location.reload();
    });
}
