import { redactDiagnosticText } from '../shared/text.js';
import { createFrameMonitor } from './frame-monitor.js';

export function createDebug({ controls } = {}) {
    const debugConsole = document.getElementById('debug-console');

    const DEBUG_LOG_LIMIT = 1000;

    let debugScrollFrame = null;
    let monitor = null, observer = null, timer = null;
    const stats = document.getElementById('perf-stats');

    function displayStats() {
        const { rates, stalls, tasks, max, near } = monitor.read(performance.now());
        const hz = rates?.hz ? `约 ${rates.hz} Hz` : '测量中';
        const fps = rates ? `${hz} · 回调 ${rates.fps} · 特效 ${rates.draws} FPS${rates.throttled ? ' · 降档' : ''}` : '等待连续特效帧';
        stats.textContent = `${fps}\n近 60 秒 · 卡顿 ${stalls} · 最长 ${max.toFixed(1)} ms\n长任务 ${observer ? tasks : '不支持'}${near ? ' · 最长帧附近：' + near : ''}`;
    }

    function syncStats() {
        clearInterval(timer);
        timer = null;
        if (monitor && debugConsole.style.display === 'block' && !document.hidden) {
            displayStats();
            timer = setInterval(displayStats, 1000);
        }
    }

    function toggle() {
        const open = debugConsole.style.display !== 'block';
        debugConsole.style.display = open ? 'block' : 'none';
        if (open) scheduleDebugScroll();
        syncStats();
        controls.syncToolbarVisibility();
    }

    function initialize() {
        document.getElementById('debug-close').onclick = toggle;
        const checkbox = document.getElementById('perf-toggle');
        checkbox.checked = false;
        checkbox.onchange = () => {
            observer?.disconnect();
            observer = null;
            monitor = checkbox.checked ? createFrameMonitor() : null;
            if (monitor && globalThis.PerformanceObserver?.supportedEntryTypes?.includes('longtask')) {
                const current = monitor;
                observer = new globalThis.PerformanceObserver(list => {
                    if (!document.hidden) for (const task of list.getEntries()) current.longTask(task.startTime);
                });
                observer.observe({ type: 'longtask' });
            }
            stats.hidden = !monitor;
            syncStats();
        };
        document.addEventListener('visibilitychange', () => {
            monitor?.suspend();
            syncStats();
        });
    }

    function scheduleDebugScroll() {
        if (debugConsole.style.display !== 'block' || debugScrollFrame !== null) return;
        debugScrollFrame = requestAnimationFrame(() => {
            debugScrollFrame = null;
            if (debugConsole.style.display === 'block') debugConsole.scrollTop = debugConsole.scrollHeight;
        });
    }

    function log(msg, type='') {
        msg = redactDiagnosticText(msg);
        console.log(msg);
        const div = document.createElement('div');
        div.className = `log-item ${type==='error'?'log-err':(type==='success'?'log-suc':'')}`;
        div.textContent = `> ${msg}`;
        debugConsole.appendChild(div);
        while (debugConsole.children.length > DEBUG_LOG_LIMIT + 1) debugConsole.children[1].remove();
        scheduleDebugScroll();
    }

    return {
        initialize, toggle,
        get monitor() { return monitor; },
        log
    };
}
