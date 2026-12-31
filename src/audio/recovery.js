import { sameAudio } from './resource.js';

const WINDOW_MS = 12000;
const STEP_MS = 6000;
const PROBE_AFTER_MS = 10000;

export function canRecover(error) {
    return !error?.stale && error?.name !== 'NotAllowedError' && Number(error?.status) !== 429
        && (error?.name !== 'AbortError' || !!error.timeout) && globalThis.navigator?.onLine !== false;
}

// Keep the original transfer alive until a usable replacement wins. The
// primary promise is shared with PCM consumers, so never resolve it with media.
export async function downloadWithStandby({ signal, eligible, download, decode, probe }) {
    const primary = new AbortController(), secondary = new AbortController();
    let lastProgress = performance.now(), timer, probing, prepared, finished = false;
    const progress = () => { lastProgress = performance.now(); };
    const standby = new Promise(resolve => {
        function check() {
            const remaining = PROBE_AFTER_MS - (performance.now() - lastProgress);
            if (remaining > 0) { timer = setTimeout(check, remaining); return; }
            if (signal.aborted || !eligible()) return;
            probing = probe(AbortSignal.any([signal, secondary.signal])).then(next => {
                if (!next) return;
                if (finished || signal.aborted || !eligible()) { next.media.dispose(); return; }
                prepared = next;
                resolve({ next });
            }, () => { /* An optional probe must not fail the primary download. */ });
        }
        timer = setTimeout(check, PROBE_AFTER_MS);
    });
    try {
        let downloaded = false;
        const main = download(AbortSignal.any([signal, primary.signal]), progress)
            .then(input => {
                primary.signal.throwIfAborted();
                downloaded = true;
                clearTimeout(timer);
                return decode ? decode(input) : input;
            })
            .then(input => ({ input }), error => ({ error }));
        let result = await Promise.race([main, standby]);
        // Bytes are not proof of playability. Keep an existing probe through
        // decode, but never start a probe or switch media during decode.
        if (result.next && downloaded) result = await main;
        if (result.error && probing && !signal.aborted && canRecover(result.error)) {
            // A hard failure while probing must not start a concurrent second lookup.
            await probing;
            if (prepared) result = { ...result, next: prepared };
        }
        if (result.next && !signal.aborted && eligible()) {
            prepared = null;
            primary.abort();
            throw Object.assign(new Error('备用音频已就绪'), { standby: result.next });
        }
        if (result.next && !result.error) result = await main;
        if (result.error) throw result.error;
        return result.input;
    } finally {
        finished = true;
        clearTimeout(timer);
        secondary.abort();
        prepared?.media.dispose();
    }
}

// Scoped to one play action. Share the attempt count and deadline even if a
// replacement passes loadedmetadata but rejects play() shortly afterwards.
export function createRecovery({ original, lookup, transfer, signal, guard, log, duration, canContinue = () => true }) {
    const failed = [original.audioInfo];
    let step = 0, retryFirst = false, limited = false;
    let deadline = Date.now() + WINDOW_MS, remainingAfterProbe;
    return async function recover(prepare, probeSignal) {
        const early = !!probeSignal;
        if (early && step) return null;
        // Waiting for the original transfer after a failed probe is not backup work.
        if (remainingAfterProbe != null) {
            deadline = Date.now() + remainingAfterProbe;
            remainingAfterProbe = null;
        }
        while (!limited && (step < 2 || retryFirst) && Date.now() < deadline) {
            guard();
            if (!canContinue() || globalThis.navigator?.onLine === false) break;
            const retry = step === 2;
            if (retry && (globalThis.document?.hidden || deadline - Date.now() < 500)) break;
            const index = retry ? 0 : step++;
            if (retry) retryFirst = false;
            let lookingUp = true;
            try {
                const value = await transfer.withRequestTimeout(probeSignal || signal, Math.min(STEP_MS, deadline - Date.now()),
                    '备用音频超时', async requestSignal => {
                        const next = await lookup(index, requestSignal);
                        lookingUp = false;
                        guard();
                        requestSignal.throwIfAborted();
                        const info = next?.audioInfo;
                        if (!info || !canContinue() || globalThis.navigator?.onLine === false
                            || (early || retry) && globalThis.document?.hidden) return null;
                        if (failed.some(item => sameAudio(item, info))) {
                            log('备用音频与已试文件重复，已跳过', 'warn');
                            return null;
                        }
                        if (duration > 0 && info.time > 0 && Math.abs(info.time / 1000 - duration) > 2) {
                            log('备用音频时长不符，已跳过', 'warn');
                            return null;
                        }
                        failed.push(info);
                        return prepare(next, requestSignal);
                    });
                try { guard(); }
                catch (error) { value?.media?.dispose(); throw error; }
                if (value) { retryFirst = false; return value; }
            } catch (error) {
                guard();
                limited = Number(error.status) === 429;
                if (!canRecover(error)) throw error;
                if (early && lookingUp && !original.backup && !probeSignal.aborted) {
                    retryFirst = error.timeout || [408, 502, 503, 504].includes(Number(error.status));
                }
                log(error.timeout ? '备用音频超时' : '备用音频不可用', 'warn');
            }
            if (early) {
                remainingAfterProbe = Math.max(0, deadline - Date.now());
                return null;
            }
        }
        if (Date.now() >= deadline) log('备用音频查询与准备已达到 12 秒上限', 'warn');
        else if (step === 2 && !retryFirst) log('已用完本次播放的备用机会', 'warn');
        return null;
    };
}
