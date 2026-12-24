// Measure running audio time, not the scrubber position or wall time spent buffering.
export function createListeningClock({ clock, record, schedule = setTimeout, cancel = clearTimeout }) {
    let token, elapsed = 0, start = null, timer, done = false;
    function settle() {
        if (start === null) return;
        elapsed += Math.max(0, clock() - start);
        start = null;
        cancel(timer);
        if (elapsed >= 5) commit();
    }
    function commit() {
        if (done) return;
        done = true;
        record(token);
    }
    function run() {
        if (done || start !== null) return;
        start = clock();
        timer = schedule(() => {
            settle();
            run();
        }, Math.ceil((5 - elapsed) * 1000));
    }
    function sync(id, playing) {
        if (token !== id) {
            settle();
            token = id;
            elapsed = 0;
            done = false;
        }
        if (playing) run();
        else settle();
    }
    function end(duration) {
        if (start === null) return;
        settle();
        if (duration > 0 && duration < 5 && elapsed >= duration - Math.min(.15, duration * .1)) commit();
    }
    function discard() {
        cancel(timer);
        start = null;
        done = true;
    }
    return { sync, end, discard };
}
