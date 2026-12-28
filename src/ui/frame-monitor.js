// One bucket per second. Sample the existing visual loop, never start a probe rAF.
export function createFrameMonitor() {
    const buckets = new Array(60);
    const events = new Map();
    let previous = null, start = 0, frames = 0, draws = 0, rates = null;

    function bucket(now) {
        const second = Math.floor(now / 1000), index = second % buckets.length;
        if (buckets[index]?.second !== second) {
            buckets[index] = { second, stalls: 0, tasks: 0, max: 0, near: '' };
        }
        return buckets[index];
    }

    function suspend() {
        previous = rates = null;
        frames = draws = 0;
        events.clear();
    }

    function frame(now, drawn, clock) {
        if (previous === null) {
            start = previous = now;
            return;
        }
        const gap = now - previous;
        const row = bucket(now);
        const threshold = Math.max(20, 2 * (clock.period ?? 1000 / 60));
        if (gap > threshold) row.stalls++;
        if (gap > row.max) {
            row.max = gap;
            row.near = gap > threshold
                ? [...events].filter(([, time]) => time >= previous - 400).map(([name]) => name).join('、')
                : '';
        }
        previous = now;
        frames++;
        if (drawn) draws++;
        const elapsed = now - start;
        if (elapsed >= 1000) {
            rates = { fps: Math.round(frames * 1000 / elapsed), draws: Math.round(draws * 1000 / elapsed),
                hz: clock.period ? Math.round(1000 / clock.period) : null, throttled: clock.throttled };
            start = now;
            frames = draws = 0;
        }
    }

    function read(now) {
        let stalls = 0, tasks = 0, max = 0, near = '';
        for (const row of buckets) {
            if (!row || row.second <= Math.floor(now / 1000) - buckets.length) continue;
            stalls += row.stalls;
            tasks += row.tasks;
            if (row.max > max) { max = row.max; near = row.near; }
        }
        return { rates, stalls, tasks, max, near };
    }

    return { frame, suspend, read,
        mark(name) { events.set(name, performance.now()); },
        longTask(time) { bucket(time).tasks++; }
    };
}
