const SAMPLE_INTERVAL = 1000 / 60;
// rAF timestamps can be rounded to a fraction of a millisecond.
const divisor = (period, limit) => Math.ceil(1000 / (period * limit * 1.03));

// Observe rAF only while the canvas is active. A slow frame should not be
// mistaken for a slower display, nor should a monitor change lock in a cap.
export function createVisualClock() {
    const intervals = new Float32Array(60);
    let last, drawn, count, stride, pressure, stable, slow, period, nextSample, measuredPeriod;

    function reset() {
        last = drawn = period = measuredPeriod = null;
        count = pressure = stable = slow = nextSample = 0;
        stride = 1;
    }
    reset();

    function measure(limit) {
        intervals.sort();
        // Use the fast quintile to estimate the native interval even with missed frames.
        measuredPeriod = period = intervals[12];
        const minimum = divisor(period, limit);
        const maximum = Math.max(minimum, Math.ceil(SAMPLE_INTERVAL / (period * 1.03)));
        // At least ten late frames in two successive windows; recover after
        // five windows with at most three late frames each.
        if (intervals[50] > period * 1.5) {
            stable = 0;
            if (++slow >= 2) { pressure++; slow = 0; }
        } else {
            slow = 0;
            if (intervals[56] > period * 1.5) stable = 0;
            else if (++stable >= 5) { pressure = Math.max(0, pressure - 1); stable = 0; }
        }
        pressure = Math.min(pressure, maximum - minimum);
        stride = minimum + pressure;
    }

    function shouldDraw(now, limit) {
        if (last !== null && now > last) {
            const delta = now - last;
            if (period === null) {
                period = delta;
                stride = divisor(period, limit);
            }
            intervals[count++] = delta;
            if (count === intervals.length) {
                measure(limit);
                count = 0;
            }
        }
        last = now;
        if (stride > 1 && stride * period > SAMPLE_INTERVAL * 1.03) {
            // A pressured 90Hz display has no integer divider near 60.
            const elapsed = now - drawn;
            if (elapsed < SAMPLE_INTERVAL - .5) return false;
            drawn = elapsed < 2 * SAMPLE_INTERVAL ? drawn + SAMPLE_INTERVAL : now;
        } else {
            if (stride > 1 && now - drawn < (stride - .4) * period) return false;
            drawn = now;
        }
        return true;
    }

    function shouldSample(now) {
        if (now + .5 < nextSample) return false;
        nextSample = (nextSample && now - nextSample < SAMPLE_INTERVAL ? nextSample : now) + SAMPLE_INTERVAL;
        return true;
    }

    return { reset, shouldDraw, shouldSample,
        get period() { return measuredPeriod; },
        get throttled() { return pressure > 0; }
    };
}
