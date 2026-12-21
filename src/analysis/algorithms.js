import { analysisPoint, createLoopAnalysisInput, describeLoopAnalysisInput, LOOP_ANALYSIS_PADDING_SECONDS } from "./input.js";
import { clamp, decimate, normalizeEnvelope, correlationProfile, spectrumFeatures, framePairMetrics } from "./signal.js";
const preparedCache = new WeakMap();
const stateCache = new WeakMap();
const SIM_BASELINE = 0.80;
const MAX_GAP_SECONDS = 0.20;
export function getLoopMatchModeLabel(mode) {
    return mode === "fast" ? "速度优先" : mode === "full" ? "准确优先" : "均衡推荐";
}
function prepare(buffer, timeA, timeB) {
    let input = buffer;
    if (!buffer.analysisLayout) {
        const requestedLayout = describeLoopAnalysisInput(buffer, timeA, timeB);
        input = preparedCache.get(buffer);
        if (input?.analysisLayout.key !== requestedLayout.key) {
            input = createLoopAnalysisInput(buffer, requestedLayout);
            preparedCache.set(buffer, input);
        }
    }
    const layout = input.analysisLayout, sr = input.sampleRate;
    if (!Number.isFinite(timeA) || !Number.isFinite(timeB) || timeA < 0 || timeB > layout.sourceLength / sr || timeB - timeA < 0.25) throw new Error("Invalid analysis range");
    const key = `${Math.round(timeA * sr)}:${Math.round(timeB * sr)}`;
    let state = stateCache.get(input);
    if (state?.key === key) return state;
    const channels = Array.from({ length: input.numberOfChannels }, (_, c) => input.getChannelData(c));
    const stats = channels.map((data) => {
        let mean = 0, square = 0, n = 0;
        for (const value of data) {
            if (!Number.isFinite(value)) throw new Error("Non-finite analysis samples");
            n++;
            const delta = value - mean;
            mean += delta / n;
            square += delta * (value - mean);
        }
        return { mean, variance: square / n };
    });
    const channelMeans = stats.map((s) => s.mean);
    const channelVariance = stats.map((s) => s.variance);
    const primary = channelVariance.indexOf(Math.max(...channelVariance));
    const active = channelVariance.map((v, c) => v > Math.max(channelVariance[primary] * 1e-6, 1e-20) ? c : -1).filter((c) => c >= 0);
    const padding = Math.ceil(LOOP_ANALYSIS_PADDING_SECONDS * sr);
    const slice = (time) => {
        const point = analysisPoint(layout, time), center = Math.round(time * sr);
        const start = Math.max(0, center - padding), end = Math.min(layout.sourceLength, center + padding);
        if (start < point.range.start || end > point.range.end) throw new Error("Analysis neighborhood outside prepared windows");
        const offset = point.range.offset + start - point.range.start;
        return { start, end, channels: channels.map((data) => data.subarray(offset, offset + end - start)) };
    };
    const wa = slice(timeA), wb = slice(timeB);
    const specFactor = Math.max(1, Math.ceil(sr / 8e3)), specRate = sr / specFactor;
    const lowSub = Math.max(1, Math.floor(specRate / 3.5e3));
    const factor = specFactor * lowSub, rate = sr / factor;
    const specA = active.map((c) => decimate(wa.channels[c], specFactor));
    const specB = active.map((c) => decimate(wb.channels[c], specFactor));
    const lowA = lowSub === 1 ? specA : specA.map((d) => decimate(d, lowSub));
    const lowB = lowSub === 1 ? specB : specB.map((d) => decimate(d, lowSub));
    const featuresA = active.length ? spectrumFeatures(specA, specRate) : null;
    const featuresB = active.length ? spectrumFeatures(specB, specRate) : null;
    const baseLength = wb.start - wa.start;
    const minLength = Math.max(Math.round(0.25 * sr), Math.round((timeB - timeA - 4) * sr)), maxLength = Math.round((timeB - timeA + 4) * sr);
    let profile = null;
    if (active.length) {
        const minLag = (minLength - baseLength) / factor, maxLag = (maxLength - baseLength) / factor;
        const minOverlap = Math.ceil(rate * 0.12);
        let combinedScores = null, low = 0, scratchBytes = 0;
        for (let ci = 0; ci < active.length; ci++) {
            const agcA = normalizeEnvelope(lowA[ci], rate);
            const agcB = normalizeEnvelope(lowB[ci], rate);
            const p = correlationProfile(agcA, agcB, minLag, maxLag, minOverlap);
            if (!combinedScores) {
                combinedScores = p.scores;
                low = p.low;
            } else {
                for (let i = 0; i < combinedScores.length; i++) {
                    if (p.scores[i] < combinedScores[i]) combinedScores[i] = p.scores[i];
                }
            }
            if (p.scratchBytes > scratchBytes) scratchBytes = p.scratchBytes;
        }
        profile = { low, scores: combinedScores, scratchBytes };
    }
    state = {
        key,
        input,
        layout,
        sr,
        channels,
        channelMeans,
        channelVariance,
        active,
        primary,
        wa,
        wb,
        factor,
        rate,
        specFactor,
        specRate,
        lowA,
        lowB,
        profile,
        baseLength,
        minLength,
        maxLength,
        roughA: Math.round(timeA * sr),
        roughB: Math.round(timeB * sr),
        featuresA,
        featuresB
    };
    stateCache.set(input, state);
    return state;
}
function ensureFeatures(state) {
    return [state.featuresA, state.featuresB];
}
function lengthFactorForSpan(spanSec, coverageRatio) {
    if (spanSec >= 1.0) return clamp(0.84 + Math.min(spanSec - 1.0, 4.0) * 0.04, 0.84, 1.0);
    if (spanSec < 0.25) return spanSec * 0.6;
    if (coverageRatio >= 0.72) return 0.78 + 0.06 * ((spanSec - 0.25) / 0.75);
    if (coverageRatio >= 0.50) return 0.50 + 0.28 * ((coverageRatio - 0.50) / 0.22);
    return 0.15 + 0.35 * (coverageRatio / 0.50);
}
function analyzeDiagonal(state, lagFrames, { detailed = false, frameStep = 1 } = {}) {
    const a = state.featuresA, b = state.featuresB;
    const hop = a.hop, hopSamples = state.specFactor * hop, hopSec = hopSamples / state.sr;
    const startFrame = Math.max(0, -lagFrames), endFrame = Math.min(a.count, b.count - lagFrames);
    const avail = endFrame - startFrame;
    if (avail <= 0) return null;
    const step = detailed ? 1 : frameStep;
    const availSec = avail * hopSec;
    const ad = a.data, bd = b.data, dim = a.dimensions;
    // Only prefix sums and runs survive a diagonal scan.
    const simArr = state.simScratch ||= new Float64Array(a.count);
    const gainArr = detailed ? new Float32Array(avail) : null;
    const activeArr = state.activeScratch ||= new Uint8Array(a.count);
    const maxGapFrames = Math.max(1, Math.round(MAX_GAP_SECONDS / (hopSec * step)));
    const pair = { sim: 0, gainDb: 0, active: false };

    let curSum = 0, curStart = 0, gap = 0;
    let bestSum = -Infinity, bestStart = 0, bestEnd = -1;
    let count = 0;
    for (let k = 0; k < avail; k += step) {
        const ia = startFrame + k, ib = ia + lagFrames;
        framePairMetrics(a, b, ia, ib, pair);
        const { sim, active, gainDb } = pair;
        simArr[k] = sim;
        activeArr[k] = active ? 1 : 0;
        if (detailed) gainArr[k] = gainDb;
        if (active && sim >= SIM_BASELINE) {
            gap = 0;
        } else {
            gap++;
        }
        if (gap > maxGapFrames) {
            curSum = 0;
        } else {
            const delta = active ? sim - SIM_BASELINE : -0.35;
            if (curSum <= 0) {
                curSum = delta;
                curStart = k;
            } else {
                curSum += delta;
            }
            if (curSum > bestSum) {
                bestSum = curSum;
                bestStart = curStart;
                bestEnd = k;
            }
        }
        count++;
    }
    if (bestEnd < bestStart || bestSum <= -0.25 * Math.max(1, count)) {
        bestStart = 0;
        bestEnd = -1;
    }

    let spanStart = bestStart, spanEnd = bestEnd;
    if (detailed && spanEnd >= spanStart) {
        while (spanStart <= spanEnd && (!activeArr[spanStart] || simArr[spanStart] < SIM_BASELINE)) spanStart++;
        while (spanEnd >= spanStart && (!activeArr[spanEnd] || simArr[spanEnd] < SIM_BASELINE)) spanEnd--;
    }

    let spanFrames = 0, spanSec = 0, meanSim = 0, lowSim = 0, fluxCorr = 0, musicScore = 0;
    let spanSampleStart = state.wa.start + startFrame * hopSamples, spanSampleEnd = spanSampleStart;
    if (spanEnd >= spanStart) {
        const sims = [];
        let sSum = 0, faSum = 0, fbSum = 0, fa2 = 0, fb2 = 0, fab = 0, n = 0;
        for (let k = spanStart; k <= spanEnd; k += step) {
            if (!activeArr[k]) continue;
            const ia = startFrame + k;
            const sim = simArr[k], fa = ad[ia * dim + 29], fb = bd[(ia + lagFrames) * dim + 29];
            sSum += sim;
            sims.push(sim);
            faSum += fa; fbSum += fb;
            fa2 += fa * fa; fb2 += fb * fb; fab += fa * fb;
            n++;
        }
        if (n > 0) {
            spanFrames = spanEnd - spanStart + 1;
            spanSec = spanFrames * hopSec;
            meanSim = sSum / n;
            sims.sort((u, v) => u - v);
            const lowCount = Math.max(1, Math.ceil(sims.length * 0.15));
            let lowSum = 0;
            for (let i = 0; i < lowCount; i++) lowSum += sims[i];
            lowSim = lowSum / lowCount;
            const va = fa2 - faSum * faSum / n, vb = fb2 - fbSum * fbSum / n;
            if (n >= 4 && va > 1e-4 && vb > 1e-4) fluxCorr = clamp((fab - faSum * fbSum / n) / Math.sqrt(va * vb), -1, 1);
            const coverageRatio = availSec > 0 ? spanSec / availSec : 0;
            const lenFactor = lengthFactorForSpan(spanSec, coverageRatio);
            const hasOnset = n >= 4 && va > 1e-3 && vb > 1e-3;
            const rawMusic = hasOnset
                ? meanSim * 0.50 + lowSim * 0.25 + clamp(fluxCorr, 0, 1) * 0.25
                : meanSim * 0.65 + lowSim * 0.35;
            musicScore = rawMusic * lenFactor;
            spanSampleStart = state.wa.start + (startFrame + spanStart) * hopSamples;
            spanSampleEnd = state.wa.start + (startFrame + spanEnd + 1) * hopSamples;
        }
    }

    const coverageRatio = availSec > 0 ? spanSec / availSec : 0;
    if (!detailed) {
        return { lagFrames, startFrame, avail, availSec, spanStart, spanEnd, spanFrames, spanSec, coverageRatio, meanSim, lowSim, fluxCorr, musicScore, spanSampleStart, spanSampleEnd };
    }

    const prefixSim = new Float64Array(avail + 1);
    const prefixGain = new Float64Array(avail + 1);
    const prefixActive = new Uint32Array(avail + 1);
    const leftRun = new Uint32Array(avail);
    const rightRun = new Uint32Array(avail);
    for (let k = 0; k < avail; k++) {
        prefixSim[k + 1] = prefixSim[k] + (activeArr[k] ? simArr[k] : 0);
        prefixGain[k + 1] = prefixGain[k] + (activeArr[k] ? gainArr[k] : 0);
        prefixActive[k + 1] = prefixActive[k] + activeArr[k];
        const ok = activeArr[k] === 1 && simArr[k] >= SIM_BASELINE;
        leftRun[k] = ok ? (k > 0 ? leftRun[k - 1] + 1 : 1) : 0;
    }
    for (let k = avail - 1; k >= 0; k--) {
        const ok = activeArr[k] === 1 && simArr[k] >= SIM_BASELINE;
        rightRun[k] = ok ? (k + 1 < avail ? rightRun[k + 1] + 1 : 1) : 0;
    }
    return {
        lagFrames, startFrame, avail, availSec, hopSamples, hopSec,
        spanStart, spanEnd, spanFrames, spanSec, coverageRatio,
        meanSim, lowSim, fluxCorr, musicScore, spanSampleStart, spanSampleEnd,
        prefixSim, prefixGain, prefixActive, leftRun, rightRun
    };
}
function candidatePeriods(state, mode) {
    const { profile, factor, baseLength } = state;
    const roughPeriod = state.roughB - state.roughA;
    const wavePool = [];
    const addWave = (length, score) => {
        if (length < state.minLength || length > state.maxLength || !Number.isFinite(score)) return;
        const rank = score - Math.abs(length - roughPeriod) / state.sr * 0.002;
        const dup = wavePool.findIndex((p) => Math.abs(p.length - length) < state.sr * 0.02);
        if (dup >= 0 && wavePool[dup].score >= score) return;
        if (dup >= 0) wavePool.splice(dup, 1);
        if (wavePool.length === 32 && rank <= wavePool[31].rank) return;
        let at = wavePool.length;
        while (at > 0 && wavePool[at - 1].rank < rank) at--;
        wavePool.splice(at, 0, { length, score, rank });
        if (wavePool.length > 32) wavePool.length = 32;
    };
    for (let i = 1; i < profile.scores.length - 1; i++) {
        if (profile.scores[i] >= profile.scores[i - 1] && profile.scores[i] >= profile.scores[i + 1]) {
            addWave(baseLength + (profile.low + i) * factor, profile.scores[i]);
        }
    }

    const [a] = ensureFeatures(state);
    const hopSamples = state.specFactor * a.hop;
    const minLag = Math.ceil((state.minLength - baseLength) / hopSamples);
    const maxLag = Math.floor((state.maxLength - baseLength) / hopSamples);
    const lagStride = mode === "full" ? 1 : 2;
    const frameStep = mode === "fast" ? 2 : 1;
    const musicalRaw = [];
    for (let lag = minLag; lag <= maxLag; lag += lagStride) {
        const diag = analyzeDiagonal(state, lag, { detailed: false, frameStep });
        if (!diag || diag.spanSec < 0.25 || diag.meanSim < 0.78) continue;
        const length = baseLength + lag * hopSamples;
        const score = diag.musicScore - Math.abs(length - roughPeriod) / state.sr * 1e-3;
        if (musicalRaw.length >= 24 && score <= musicalRaw.at(-1).score) continue;
        const dup = musicalRaw.findIndex((p) => Math.abs(p.length - length) < state.sr * 0.02);
        if (dup >= 0 && musicalRaw[dup].score >= score) continue;
        if (dup >= 0) musicalRaw.splice(dup, 1);
        musicalRaw.push({ length, score });
        musicalRaw.sort((x, y) => y.score - x.score);
        if (musicalRaw.length > 24) musicalRaw.length = 24;
    }

    const maxMusicKeep = mode === "fast" ? 6 : mode === "full" ? 16 : 10;
    const musicPool = [];
    for (const candidate of musicalRaw.slice(0, maxMusicKeep)) {
        const target = Math.round((candidate.length - baseLength) / factor - profile.low);
        const radius = Math.ceil(state.rate * Math.max(0.025, lagStride * hopSamples / state.sr));
        let best = clamp(target, 0, profile.scores.length - 1);
        for (let i = Math.max(0, target - radius); i <= Math.min(profile.scores.length - 1, target + radius); i++) {
            if (profile.scores[i] > profile.scores[best]) best = i;
        }
        const snappedLen = baseLength + (profile.low + best) * factor;
        musicPool.push({ length: snappedLen });
    }

    // Reserve slots for both waveform and musical-diagonal candidates so neither crowds out the other.
    const limit = mode === "fast" ? 12 : mode === "full" ? 24 : 16;
    const merged = [];
    const pushUnique = (item) => {
        if (!merged.some(length => Math.abs(length - item.length) < state.sr * 0.02)) merged.push(item.length);
    };
    const maxLen = Math.max(musicPool.length, wavePool.length);
    for (let i = 0; i < maxLen && merged.length < limit; i++) {
        if (i < wavePool.length) pushUnique(wavePool[i]);
        if (merged.length < limit && i < musicPool.length) pushUnique(musicPool[i]);
    }
    return merged;
}
function selectRefinementBlocks(state, length, refFrom, refTo) {
    const avail = refTo - refFrom;
    if (avail < 32) return [];
    const targetLen = Math.round(state.sr * 0.020);
    const blockLen = clamp(targetLen, Math.min(64, Math.floor(avail / 2) || avail), Math.min(1152, avail));
    if (blockLen < 16) return [];
    const maxBlocks = 6;
    const count = avail < blockLen * 2 ? 1 : Math.min(maxBlocks, Math.max(2, Math.floor(avail / blockLen)));
    const x = state.wa.channels[state.primary], y = state.wb.channels[state.primary];
    const minEnergy = Math.max(state.channelVariance[state.primary] * Math.ceil(blockLen / 8) * 0.05, 1e-24);
    const blocks = [];
    for (let i = 0; i < count; i++) {
        const base = count === 1 ? refFrom : refFrom + Math.round((avail - blockLen) * i / (count - 1));
        let chosen = base, bestE = -1;
        // Slightly nudge away from near-silent regions within a small neighborhood.
        const maxNudge = Math.min(blockLen, refTo - blockLen - base);
        for (let shift = 0; shift <= Math.max(0, maxNudge); shift += Math.max(1, Math.floor(blockLen / 2))) {
            const s = base + shift;
            if (s + blockLen > refTo) break;
            const ia = s - state.wa.start, ib = s + length - state.wb.start;
            if (ia < 0 || ib < 0 || ia + blockLen > x.length || ib + blockLen > y.length) continue;
            let ea = 0, eb = 0;
            for (let k = 0; k < blockLen; k += 8) {
                ea += x[ia + k] * x[ia + k];
                eb += y[ib + k] * y[ib + k];
            }
            const e = Math.min(ea, eb);
            if (e > bestE) { bestE = e; chosen = s; }
            if (e > minEnergy) break;
        }
        blocks.push({ start: chosen, end: chosen + blockLen });
    }
    return blocks;
}
function multiBlockCorrelation(state, length, blocks, channel) {
    const x = state.wa.channels[channel], y = state.wb.channels[channel];
    const mean = state.channelMeans[channel];
    let nccSum = 0, activeCount = 0;
    for (let m = 0; m < blocks.length; m++) {
        const bStart = blocks[m].start, bEnd = blocks[m].end;
        const ia0 = bStart - state.wa.start, ib0 = bStart + length - state.wb.start;
        const n = bEnd - bStart;
        if (ia0 < 0 || ib0 < 0 || ia0 + n > x.length || ib0 + n > y.length) continue;
        let aa = 0, bb = 0, ab = 0;
        for (let k = 0; k < n; k++) {
            const da = x[ia0 + k] - mean, db = y[ib0 + k] - mean;
            aa += da * da; bb += db * db; ab += da * db;
        }
        if (aa <= 1e-20 || bb <= 1e-20) continue;
        const ncc = clamp(ab / Math.sqrt(aa * bb), -1, 1);
        nccSum += ncc;
        activeCount++;
    }
    return activeCount ? nccSum / activeCount : -1;
}
function refinePeriod(state, seed) {
    const [a] = ensureFeatures(state);
    const hopSamples = state.specFactor * a.hop;
    const radius = state.factor * 3, center = Math.round(seed);
    const lagFrames = Math.round((center - state.baseLength) / hopSamples);
    const diag = analyzeDiagonal(state, lagFrames, { detailed: true });

    const fullFrom = Math.max(state.wa.start, state.wb.start - center + radius) + 2;
    const fullTo = Math.min(state.wa.end, state.wb.end - center - radius) - 2;
    if (fullTo - fullFrom < 32) return null;

    let refFrom = fullFrom, refTo = fullTo;
    if (diag && diag.meanSim >= 0.80 && diag.spanSec >= 0.25) {
        const baseMargin = diag.spanSec > 0.6 ? Math.round(0.02 * state.sr) : 0;
        const edgeTrim = diag.spanSec > 0.9 ? Math.round(0.16 * state.sr) : baseMargin;
        const mLeft = diag.spanStart > 0 ? edgeTrim : baseMargin;
        const mRight = diag.spanEnd < diag.avail - 1 ? edgeTrim : baseMargin;
        const sFrom = Math.max(fullFrom, diag.spanSampleStart + mLeft);
        const sTo = Math.min(fullTo, diag.spanSampleEnd - mRight);
        if (sTo - sFrom >= Math.min(Math.round(0.25 * state.sr), fullTo - fullFrom)) {
            refFrom = sFrom;
            refTo = sTo;
        }
    }

    const blocks = selectRefinementBlocks(state, center, refFrom, refTo);
    if (!blocks.length) return null;

    const roughPeriod = state.roughB - state.roughA;
    let best = null;
    for (let length = center - radius; length <= center + radius; length++) {
        if (length < state.minLength || length > state.maxLength) continue;
        const ncc = multiBlockCorrelation(state, length, blocks, state.primary);
        const distPenalty = Math.abs(length - roughPeriod) / state.sr * 2e-3;
        const rankBase = ncc - distPenalty;
        if (!best || rankBase > best.rankBase) {
            best = { length, ncc, rankBase, diag };
        }
    }
    if (!best) return null;

    let worst = best.ncc;
    for (const channel of state.active) {
        if (channel !== state.primary) worst = Math.min(worst, multiBlockCorrelation(state, best.length, blocks, channel));
    }
    best.worstNcc = worst;

    const refinedLag = Math.round((best.length - state.baseLength) / hopSamples);
    if (refinedLag !== lagFrames) {
        const refinedDiag = analyzeDiagonal(state, refinedLag, { detailed: true });
        if (refinedDiag) best.diag = refinedDiag;
    }

    const distPenalty = Math.abs(best.length - roughPeriod) / state.sr * 2e-3;
    const hasMusicalStructure = !!(best.diag && best.diag.spanSec >= 0.25 && best.diag.meanSim >= 0.78 && best.diag.fluxCorr > 0.20);
    const isExactRepeat = worst >= 0.95 && (!best.diag || best.diag.meanSim >= 0.92);
    if (hasMusicalStructure && worst >= 0.20 && !isExactRepeat) {
        best.rank = worst * 0.65 + best.diag.musicScore * 0.35 - distPenalty;
    } else {
        best.rank = worst - distPenalty;
    }
    return best;
}
// Verify the candidate period across ~80 ms overlapping windows (20 ms hop) on the
// low-pass 4 kHz arrays using fractional-lag linear interpolation and a 4-slot sub-block
// ring buffer (single-pass O(N), zero floating-point drift).
function measureContext(state, period) {
    const { lowA, lowB, active, factor, rate, baseLength, channelVariance, wa, layout } = state;
    const lag = (period.length - baseLength) / factor;
    const lagInt = Math.floor(lag), frac = lag - lagInt;
    const lenA = lowA[0].length, lenB = lowB[0].length;
    const start = Math.max(0, -lagInt);
    const end = Math.min(lenA, lenB - lagInt - (frac > 0 ? 1 : 0));
    const avail = end - start;
    if (avail < 16) return { mean: 0, coverage: 0, coherentRun: 0, coherentMean: 0, edgeAnchored: false, leftAnchored: false, rightAnchored: false, fileEdgeAnchored: false, total: 0, roughTotal: 0, roughDistSec: Infinity };
    let hop = Math.max(4, Math.round(0.02 * rate));
    let subCount = 4;
    if (avail < hop * subCount) {
        hop = avail;
        subCount = 1;
    }
    const numSub = Math.floor(avail / hop);
    const width = hop * subCount;
    const count = numSub - subCount + 1;
    const hopSec = hop / rate;
    const blockCorrs = new Float32Array(count);
    blockCorrs.fill(1);
    const w1 = 1 - frac;
    const rx = [0, 0, 0, 0], ry = [0, 0, 0, 0];
    const rxx = [0, 0, 0, 0], ryy = [0, 0, 0, 0], rxy = [0, 0, 0, 0];
    for (let ci = 0; ci < lowA.length; ci++) {
        const x = lowA[ci], y = lowB[ci];
        const floor = channelVariance[active[ci]] * width * 1e-6;
        for (let s = 0; s < numSub; s++) {
            const ia0 = start + s * hop;
            const ib0 = ia0 + lagInt;
            let ax = 0, by = 0, aa = 0, bb = 0, ab = 0;
            for (let k = 0; k < hop; k++) {
                const u = x[ia0 + k];
                const v = frac > 0 ? y[ib0 + k] * w1 + y[ib0 + k + 1] * frac : y[ib0 + k];
                ax += u; by += v;
                aa += u * u; bb += v * v; ab += u * v;
            }
            const slot = s % subCount;
            rx[slot] = ax; ry[slot] = by;
            rxx[slot] = aa; ryy[slot] = bb; rxy[slot] = ab;
            const winIdx = s - subCount + 1;
            if (winIdx >= 0) {
                let wax = 0, wby = 0, waa = 0, wbb = 0, wab = 0;
                for (let j = 0; j < subCount; j++) {
                    wax += rx[j]; wby += ry[j];
                    waa += rxx[j]; wbb += ryy[j]; wab += rxy[j];
                }
                waa -= wax * wax / width;
                wbb -= wby * wby / width;
                const corr = Math.min(waa, wbb) > floor ? clamp((wab - wax * wby / width) / Math.sqrt(waa * wbb), -1, 1) : 0;
                if (corr < blockCorrs[winIdx]) blockCorrs[winIdx] = corr;
            }
        }
    }
    let sum = 0, hits = 0;
    for (let i = 0; i < count; i++) {
        const worst = blockCorrs[i];
        sum += worst;
        if (worst >= 0.30) hits++;
    }
    // Kadane scan over (corr - 0.32) with a hard consecutive-mismatch gap limit.
    const maxGapBlocks = Math.max(1, Math.round(MAX_GAP_SECONDS / hopSec));
    let curSum = 0, curStart = 0, gap = 0;
    let bestSum = -Infinity, bestStart = 0, bestEnd = -1;
    for (let i = 0; i < count; i++) {
        if (blockCorrs[i] >= 0.32) {
            gap = 0;
        } else {
            gap++;
        }
        if (gap > maxGapBlocks) {
            curSum = 0;
            continue;
        }
        const delta = blockCorrs[i] - 0.32;
        if (curSum <= 0) {
            curSum = delta;
            curStart = i;
        } else {
            curSum += delta;
        }
        if (curSum > bestSum) {
            bestSum = curSum;
            bestStart = curStart;
            bestEnd = i;
        }
    }
    while (bestStart <= bestEnd && blockCorrs[bestStart] < 0.32) bestStart++;
    while (bestEnd >= bestStart && blockCorrs[bestEnd] < 0.32) bestEnd--;
    let coherentRun = 0, coherentMean = 0, roughDistSec = Infinity;
    let leftAnchored = false, rightAnchored = false, fileEdgeAnchored = false;
    if (bestEnd >= bestStart) {
        let cSum = 0;
        const cLen = bestEnd - bestStart + 1;
        for (let i = bestStart; i <= bestEnd; i++) cSum += blockCorrs[i];
        coherentRun = ((bestEnd - bestStart) * hop + width) / rate;
        coherentMean = cSum / cLen;
        const anchorMargin = Math.max(1, Math.round(0.1 / hopSec));
        leftAnchored = bestStart <= anchorMargin;
        rightAnchored = bestEnd >= count - 1 - anchorMargin;
        const runStartA = wa.start + (start + bestStart * hop) * factor;
        const runStartB = runStartA + period.length;
        const runEndA = wa.start + (start + bestEnd * hop + width) * factor;
        const runEndB = runEndA + period.length;
        roughDistSec = state.roughA < runStartA
            ? (runStartA - state.roughA) / state.sr
            : state.roughA > runEndA
                ? (state.roughA - runEndA) / state.sr
                : 0;
        const eofMargin = Math.round(0.25 * state.sr);
        fileEdgeAnchored = runStartA <= eofMargin || runStartB <= eofMargin
            || runEndA >= layout.sourceLength - eofMargin || runEndB >= layout.sourceLength - eofMargin;
    }
    const roughPeriod = state.roughB - state.roughA;
    const roughTotal = Math.max(0, Math.min(wa.end, state.wb.end - roughPeriod) - Math.max(wa.start, state.wb.start - roughPeriod)) / state.sr;
    return {
        mean: sum / count, coverage: hits / count, coherentRun, coherentMean,
        edgeAnchored: leftAnchored || rightAnchored, leftAnchored, rightAnchored, fileEdgeAnchored, total: avail / rate, roughTotal, roughDistSec
    };
}
function isStructurallyWeak(spanSec, context) {
    const total = context.total || 0;
    if (total <= 2.5 && (context.roughTotal ?? total) <= 2.5) {
        const required = total * 0.55;
        return spanSec < required || context.coherentRun < required || context.coherentMean < 0.35;
    }
    if (context.coverage >= 0.50) return spanSec < 1.40 || context.coherentRun < 1.30 || context.coherentMean < 0.35;
    if (context.fileEdgeAnchored && (context.roughDistSec ?? 0) <= 1.0) return spanSec < 1.40 || context.coherentRun < 1.30 || context.coherentMean < 0.40;
    return spanSec < 2.40 || context.coherentRun < 2.60 || context.coherentMean < 0.65;
}
function windowAvg(prefix, activePrefix, start, end) {
    const s = clamp(start, 0, activePrefix.length - 1);
    const e = clamp(end, s, activePrefix.length - 1);
    const count = activePrefix[e] - activePrefix[s];
    if (count <= 0) return null;
    return (prefix[e] - prefix[s]) / count;
}
function phaseScore(state, a, period) {
    // Moving A moves B by the same amount: seam optimization must not change the period.
    const length = period.length, b = a + length;
    const diag = period.diag;
    let music = 0, sideMode = "none", loudnessDiffDb = 0, boundaryPenalty = 0;

    if (diag && diag.avail > 0) {
        const fFloat = (a - state.wa.start) / diag.hopSamples - diag.startFrame;
        const idx = clamp(Math.round(fFloat), 0, diag.avail - 1);
        const minSideFrames = Math.min(4, Math.max(2, Math.floor((diag.spanFrames || 1) * 0.5)));
        const maxLook = Math.max(minSideFrames, Math.round(0.8 / diag.hopSec));
        const leftAvail = idx > 0 ? diag.leftRun[idx - 1] : 0;
        const rightAvail = idx < diag.avail ? diag.rightRun[idx] : 0;
        const leftValid = leftAvail >= minSideFrames;
        const rightValid = rightAvail >= minSideFrames;

        const leftSpan = Math.min(leftAvail, maxLook);
        const rightSpan = Math.min(rightAvail, maxLook);
        const leftMusic = leftValid ? windowAvg(diag.prefixSim, diag.prefixActive, idx - leftSpan, idx) : null;
        const rightMusic = rightValid ? windowAvg(diag.prefixSim, diag.prefixActive, idx, idx + rightSpan) : null;

        if (leftValid && rightValid && leftMusic !== null && rightMusic !== null) {
            sideMode = "both";
            music = 0.5 * (leftMusic + rightMusic);
            const leftSec = leftAvail * diag.hopSec, rightSec = rightAvail * diag.hopSec;
            if (leftSec >= 0.20 && rightSec >= 0.20) boundaryPenalty = -0.04;
            const gSpan = Math.max(2, Math.round(0.25 / diag.hopSec));
            const gVal = windowAvg(diag.prefixGain, diag.prefixActive, Math.max(idx - leftAvail, idx - gSpan), Math.min(idx + rightAvail, idx + gSpan));
            if (gVal !== null) loudnessDiffDb = gVal;
        } else if (leftValid && leftMusic !== null) {
            sideMode = "left";
            music = leftMusic;
            const gSpan = Math.min(leftAvail, Math.max(2, Math.round(0.25 / diag.hopSec)));
            const gVal = windowAvg(diag.prefixGain, diag.prefixActive, idx - gSpan, idx);
            if (gVal !== null) loudnessDiffDb = gVal;
        } else if (rightValid && rightMusic !== null) {
            sideMode = "right";
            music = rightMusic;
            const gSpan = Math.min(rightAvail, Math.max(2, Math.round(0.25 / diag.hopSec)));
            const gVal = windowAvg(diag.prefixGain, diag.prefixActive, idx, idx + gSpan);
            if (gVal !== null) loudnessDiffDb = gVal;
        } else {
            sideMode = "none";
            music = 0;
            boundaryPenalty = 10;
        }
    }

    let risk = 0, jump = 0, shapeJump = 0;
    for (const c of state.active) {
        const x = state.wa.channels[c], y = state.wb.channels[c], ia = a - state.wa.start, ib = b - state.wb.start;
        if (ia < 2 || ia + 2 >= x.length || ib < 2 || ib > y.length) return null;
        let energyA = 0, energyB = 0, derivA = 0, derivB = 0, nA = 0, nB = 0;
        const radius = Math.min(Math.round(state.sr * 0.025), ia - 1, ib - 1, x.length - ia - 2, y.length - ib);
        const step = Math.max(1, Math.floor(radius / 16));
        for (let k = -radius; k <= radius; k += step) {
            const xa = x[ia + k], xaPrev = x[ia + k - 1];
            energyA += xa * xa;
            derivA += (xa - xaPrev) * (xa - xaPrev);
            nA++;
            const ybIdx = Math.min(y.length - 1, ib + k);
            const yb = y[ybIdx], ybPrev = y[Math.max(0, ybIdx - 1)];
            energyB += yb * yb;
            derivB += (yb - ybPrev) * (yb - ybPrev);
            nB++;
        }
        const rmsA = Math.max(Math.sqrt(energyA / Math.max(nA, 1)), 1e-12);
        const rmsB = Math.max(Math.sqrt(energyB / Math.max(nB, 1)), 1e-12);
        const rms = 0.5 * (rmsA + rmsB);
        const drmsA = Math.max(Math.sqrt(derivA / Math.max(nA, 1)), rmsA * 0.01);
        const drmsB = Math.max(Math.sqrt(derivB / Math.max(nB, 1)), rmsB * 0.01);
        const drms = 0.5 * (drmsA + drmsB);

        const actualJump = Math.abs(x[ia] - y[ib - 1]) / drms;
        const scale = clamp(rmsA / rmsB, 0.1, 10);
        const normJump = Math.abs(x[ia] - y[ib - 1] * scale) / drms;

        const hasLeft = ia >= 2 && ib >= 2;
        const hasRight = ia + 1 < x.length && ib + 1 < y.length;
        const leftErr = hasLeft
            ? Math.abs(x[ia - 1] - y[ib - 1]) / rms + 0.35 * Math.abs((x[ia - 1] - x[ia - 2]) - (y[ib - 1] - y[ib - 2])) / drms
            : Infinity;
        const rightErr = hasRight
            ? Math.abs(x[ia] - y[ib]) / rms + 0.35 * Math.abs((x[ia + 1] - x[ia]) - (y[ib + 1] - y[ib])) / drms
            : Infinity;

        let contErr = 0;
        if (sideMode === "left") contErr = Number.isFinite(leftErr) ? leftErr : (Number.isFinite(rightErr) ? rightErr : 2);
        else if (sideMode === "right") contErr = Number.isFinite(rightErr) ? rightErr : (Number.isFinite(leftErr) ? leftErr : 2);
        else if (Number.isFinite(leftErr) && Number.isFinite(rightErr)) contErr = 0.5 * (leftErr + rightErr);
        else contErr = Number.isFinite(leftErr) ? leftErr : (Number.isFinite(rightErr) ? rightErr : 2);

        risk = Math.max(risk, Math.max(0, actualJump - 2.5) * 0.06 + contErr * 0.15);
        jump = Math.max(jump, actualJump);
        shapeJump = Math.max(shapeJump, normJump);
    }

    const absDb = Math.abs(loudnessDiffDb);
    const loudnessPenalty = absDb <= 1.0 ? 0 : Math.min(6.0, (absDb - 1.0) * 0.18 + Math.max(0, absDb - 3.0) * 0.15);
    const distance = (Math.abs(a - state.roughA) + Math.abs(b - state.roughB)) / state.sr;
    return {
        a, b, risk, jump, shapeJump, music, loudnessDiffDb, sideMode,
        cost: risk + (1 - music) * 0.6 + loudnessPenalty + boundaryPenalty + distance * 2e-3
    };
}
function shouldExpandLeftShift(state, period) {
    const diag = period.diag;
    if (!diag || diag.avail <= 0) return false;
    const fFloat = (state.roughA - state.wa.start) / diag.hopSamples - diag.startFrame;
    const idx = clamp(Math.round(fFloat), 0, diag.avail - 1);
    if (diag.spanEnd >= diag.spanStart) {
        const spanEndSampleB = state.wa.start + (diag.startFrame + diag.spanEnd + 1) * diag.hopSamples + period.length;
        const nearEof = spanEndSampleB >= state.layout.sourceLength - Math.round(0.2 * state.sr);
        if (state.roughB > spanEndSampleB - Math.round(0.35 * state.sr) && !nearEof) return true;
        if (idx < diag.spanStart || idx > diag.spanEnd) return true;
    }
    const r = Math.max(2, Math.round(0.5 / diag.hopSec));
    const gNow = windowAvg(diag.prefixGain, diag.prefixActive, idx - r, idx + r + 1);
    if (gNow === null || gNow <= -1.5) return true;
    return false;
}
function refinePhase(state, period) {
    const expandLeft = shouldExpandLeftShift(state, period);
    const leftRadius = (expandLeft ? 3.8 : 2.5) * state.sr;
    const rightRadius = 2.5 * state.sr;
    const low = Math.max(state.roughA - leftRadius, state.roughB - leftRadius - period.length, state.wa.start + 2, state.wb.start + 2 - period.length);
    const high = Math.min(state.roughA + rightRadius, state.roughB + rightRadius - period.length, state.wa.end - 3, state.wb.end - period.length);
    if (low > high) return null;
    const step = Math.max(1, Math.floor(state.sr * 1e-3));
    let best = null;
    for (let a = Math.ceil(low); a <= high; a += step) {
        const value = phaseScore(state, a, period);
        if (value && (!best || value.cost < best.cost)) best = value;
    }
    if (!best) return null;
    const anchor = best.a;
    for (let a = Math.max(Math.ceil(low), anchor - step); a <= Math.min(Math.floor(high), anchor + step); a++) {
        const value = phaseScore(state, a, period);
        if (value && value.cost < best.cost) best = value;
    }
    return { ...period, ...best };
}
export function findBestMatchByMode(buffer, timeA, timeB, mode = "balanced") {
    mode = mode === "fast" || mode === "full" ? mode : "balanced";
    const start = performance.now(), state = prepare(buffer, timeA, timeB);
    const baseDetail = { algorithm: mode, analysisBytes: state.channels.reduce((n, c) => n + c.byteLength, 0), sourceFrames: state.layout.sourceLength, analysisFrames: state.layout.length };
    const result = (candidate, scoreValue, reason, extra = {}) => ({
        start: candidate ? candidate.a / state.sr : timeA,
        end: candidate ? candidate.b / state.sr : timeB,
        confidence: scoreValue,
        diff: 1 - scoreValue / 100,
        elapsedMs: performance.now() - start,
        detail: { ...baseDetail, reason, ...extra }
    });
    if (!state.active.length) return result(null, 0, "no-signal");
    const seeds = candidatePeriods(state, mode), periods = [];
    for (const seed of seeds) {
        const value = refinePeriod(state, seed);
        if (value && !periods.some((p) => Math.abs(p.length - value.length) <= 2)) periods.push(value);
    }
    periods.sort((a, b) => b.rank - a.rank);
    // Keep the coherent-run correction in the rank used after splice selection too,
    // without letting full-window averages reward off-beat shifts that crop a tail.
    const finalistLimit = mode === "full" ? 8 : 6;
    const finalists = periods.slice(0, finalistLimit);
    const topMusic = periods
        .filter((p) => p.worstNcc >= 0.20 && p.diag && p.diag.spanSec >= 0.25 && p.diag.meanSim >= 0.78)
        .sort((a, b) => b.diag.musicScore - a.diag.musicScore)
        .slice(0, 2);
    for (const mp of topMusic) {
        if (!finalists.includes(mp)) finalists.push(mp);
    }
    let lead = null;
    for (const p of finalists) {
        p.context = measureContext(state, p);
        const isExactRepeat = p.worstNcc >= 0.95 && p.context.coverage >= 0.85 && (!p.diag || p.diag.meanSim >= 0.92);
        if (!isExactRepeat) {
            const runCov = p.context.total > 0 ? clamp(p.context.coherentRun / p.context.total, 0, 1) : 0;
            const support = p.context.fileEdgeAnchored
                ? p.context.coherentMean
                : Math.max(p.context.mean, p.context.coherentMean * runCov);
            const hasMus = !!(p.diag && p.diag.spanSec >= 0.25 && p.diag.meanSim >= 0.78 && p.diag.fluxCorr > 0.20);
            const distSec = Math.abs(p.length - (state.roughB - state.roughA)) / state.sr;
            const oneSidedEdge = p.context.fileEdgeAnchored && p.context.coverage < 0.80 && p.context.leftAnchored !== p.context.rightAnchored;
            const distPenalty = distSec * (oneSidedEdge ? 0.03 : 2e-3);
            p.rank = hasMus && p.worstNcc >= 0.20
                ? support * 0.45 + p.diag.musicScore * 0.35 + p.worstNcc * 0.20 - distPenalty
                : support * 0.60 + p.worstNcc * 0.40 - distPenalty;
        }
        if (isStructurallyWeak(p.diag?.spanSec || 0, p.context)) p.rank -= 0.15;
        if (!lead || p.rank > lead.rank) lead = p;
    }
    for (const alt of finalists) {
        const gap = Math.abs(alt.length - lead.length) / state.sr;
        if (gap < 0.20 || gap > 1.80 || !alt.diag || !lead.diag) continue;
        const strongerMusic = alt.diag.musicScore > lead.diag.musicScore + 0.12
            && (alt.diag.fluxCorr > lead.diag.fluxCorr + 0.15
                || (alt.diag.meanSim > lead.diag.meanSim + 0.06 && alt.diag.fluxCorr > lead.diag.fluxCorr + 0.04));
        if (alt.worstNcc >= 0.25 && strongerMusic) {
            alt.rank += 0.04;
        }
    }
    finalists.sort((a, b) => b.rank - a.rank);

    const refined = [];
    for (const period of finalists.slice(0, mode === "fast" ? 2 : mode === "full" ? 8 : 4)) {
        const candidate = refinePhase(state, period);
        if (candidate) refined.push(candidate);
    }
    refined.sort((a, b) => b.rank - a.rank + (a.cost - b.cost) * 0.04);
    const best = refined[0];
    if (!best) return result(null, 0, "no-informative-match");

    // Similar nearby periods are ambiguous even when a sustained tone correlates perfectly.
    const trailingEdgeRival = best.context.coverage < 0.80 && !best.context.leftAnchored && best.context.rightAnchored && refined.some((p) => {
        const gap = Math.abs(p.length - best.length);
        return gap > state.sr * 0.02 && p.context.leftAnchored && !p.context.rightAnchored
            && p.context.coherentMean >= 0.70 && p.rank >= best.rank - 0.10;
    });
    const ambiguous = trailingEdgeRival || refined.some((p) => {
        const gap = Math.abs(p.length - best.length);
        if (gap <= state.sr * 0.02 || Math.abs(best.worstNcc - p.worstNcc) >= 8e-3) return false;
        if (best.worstNcc >= 0.9) return gap < state.sr * 0.25;
        return Math.abs((best.diag?.musicScore || 0) - (p.diag?.musicScore || 0)) < 0.04;
    });

    // Distinguish short boundary overlaps, file-edge-anchored truncations, full repeats, and floating islands.
    const shortFragment = isStructurallyWeak(best.diag?.spanSec || 0, best.context);
    const hasSolidSupport = best.context.coverage >= 0.50 || best.context.fileEdgeAnchored;
    const wave = hasSolidSupport
        ? best.worstNcc * 0.65 + best.context.coherentMean * 0.35
        : best.worstNcc * 0.60 + best.context.mean * 0.40;
    const waveConf = 100 * clamp((wave - 0.1) / 0.8, 0, 1);
    let confidence = waveConf;
    if (wave >= 0.25 && !shortFragment && (best.context.coverage >= 0.50 || (best.context.fileEdgeAnchored && best.context.coherentMean >= 0.72)) && (best.diag?.spanSec || 0) >= 1.4 && (best.diag?.fluxCorr || 0) >= 0.35 && best.music >= 0.88) {
        confidence = Math.max(waveConf, Math.min(92, waveConf * 0.55 + best.music * 45));
    }

    const absDb = Math.abs(best.loudnessDiffDb || 0);
    if (absDb > 1.5) {
        if (absDb <= 8.0) {
            confidence = Math.min(confidence, clamp(78 - (absDb - 1.5) * 5.8, 40, 75));
        } else {
            confidence = Math.min(confidence, clamp(40 - (absDb - 8.0) * 2.5, 20, 40));
        }
    }

    if (best.music < 0.72 || best.shapeJump > 10 || shortFragment || ambiguous) {
        confidence = Math.min(confidence, 29);
    }

    const reason = ambiguous ? "ambiguous" : confidence >= 30 ? "candidate" : "weak-repeat";
    return result(best, confidence, reason, {
        periodSamples: best.length,
        correlation: best.worstNcc,
        primaryCorrelation: best.ncc,
        musicSimilarity: best.music,
        hardSpliceJumpRatio: best.jump,
        phaseRisk: best.risk,
        checkedChannels: state.active.length,
        candidateCount: periods.length,
        scratchBytes: state.profile.scratchBytes,
        matchedSpanSeconds: best.diag?.spanSec || 0,
        contextSupport: best.context,
        spliceLoudnessDiffDb: best.loudnessDiffDb || 0,
        leftShiftedSeconds: Math.max(0, (state.roughB - best.b) / state.sr),
        candidates: refined.slice(0, 5).map((p) => ({ length: p.length / state.sr, ncc: p.worstNcc, a: p.a / state.sr, b: p.b / state.sr }))
    });
}
export function releaseAnalysisBuffer(buffer) {
    const input = preparedCache.get(buffer);
    if (input) stateCache.delete(input);
    preparedCache.delete(buffer);
    stateCache.delete(buffer);
}
export const findBestMatchFast = (buffer, a, b) => findBestMatchByMode(buffer, a, b, "fast");
export const findBestMatchBalanced = (buffer, a, b) => findBestMatchByMode(buffer, a, b, "balanced");
export const findBestMatchFull = (buffer, a, b) => findBestMatchByMode(buffer, a, b, "full");
