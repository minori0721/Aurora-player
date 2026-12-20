// Entering and leaving rows share the same four weight changes.
const WEIGHT_TIMES = [32, 71, 114, 183];
const STEPS = WEIGHT_TIMES.length;

export function weightTiming(duration) {
    const stops = WEIGHT_TIMES.flatMap((ms, i) => {
        const at = ` ${(ms * 100 / duration).toFixed(6)}%`;
        return [i / STEPS + at, (i + 1) / STEPS + at];
    });
    return `linear(0, ${stops.join(', ')}, 1)`;
}

const FALLBACKS = [
    { family: 'sans-serif' },
    { family: 'system-ui' },
    { family: 'AuroraLyricsVivo', local: 'vivo Sans' },
    { family: 'AuroraLyricsMi', local: 'MiSans' },
    { family: 'AuroraLyricsHarmony', local: 'HarmonyOS Sans SC' }
];

// A font can animate kana but draw a single simplified character with a
// static fallback. Keep separate strips and read them all in one pass.
function measureWeights(doc, family, region) {
    const samples = [['Live', 'en']];
    if (region !== 'JP') samples.push(['听见这', 'zh-CN'], ['远', 'zh-CN']);
    if (region !== 'SC') samples.push(['夜明雪空', 'ja'], ['あカのミ', 'ja']);
    if (!region) samples.push(['远', 'ja', 'mixed']);
    const canvas = doc.createElement('canvas');
    const width = 144, height = 40;
    canvas.width = width;
    canvas.height = height * (STEPS + 1) * samples.length;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    for (const [i, [text, lang]] of samples.entries()) {
        context.lang = lang;
        for (let step = 0; step <= STEPS; step++) {
            context.font = `${400 + step * 200 / STEPS} 32px ${family}`;
            context.fillText(text, 2, (i * (STEPS + 1) + step) * height + 32);
        }
    }
    const pixels = context.getImageData(0, 0, width, canvas.height).data;
    const stride = width * height * 4;
    const passed = new Set(['en', 'zh-CN', 'ja', 'mixed']);
    for (const [i, [, lang, check = lang]] of samples.entries()) {
        let previous = 0;
        for (let step = 0; step <= STEPS; step++) {
            const start = (i * (STEPS + 1) + step) * stride;
            let ink = 0;
            for (let p = start + 3; p < start + stride; p += 4) ink += pixels[p];
            if (ink <= previous * 1.01) {
                passed.delete(check);
                break;
            }
            previous = ink;
        }
    }
    return {
        SC: region !== 'JP' && passed.has('en') && passed.has('zh-CN'),
        JP: region !== 'SC' && passed.has('en') && passed.has('ja') && passed.has('mixed'),
        mixed: passed.has('mixed')
    };
}

export function createLyricFontLoader(environment, doc) {
    const cache = new Map();
    const probes = new Map();
    let readable = true;

    async function probe({ family, local }, region) {
        let face;
        if (local) {
            if (!environment.FontFace || !doc.fonts) return null;
            try {
                face = new environment.FontFace(family, `local("${local}")`, { weight: '100 900' });
                await face.load();
            } catch {
                return null;
            }
            if (!readable) return null;
            doc.fonts.add(face);
        }
        let result;
        try {
            result = measureWeights(doc, family, region);
        } catch {
            // A restricted canvas must not trigger more readback attempts.
            result = null;
        }
        if (!result) readable = false;
        // A shared candidate can pass for a different script than the one
        // asking. Keep it registered only when a track actually selects it.
        if (face && (!region || !result?.[region])) doc.fonts.delete(face);
        if (!result?.SC && !result?.JP) return null;
        return { ...result, face };
    }

    async function choose(region) {
        if (!readable) return null;
        const noto = { family: 'AuroraLyrics' + region, local: 'Noto Sans ' + region };
        if ((await probe(noto, region))?.[region]) return { family: noto.family, mixed: true };
        // JP and SC can fall back concurrently. Share the same in-flight
        // measurement, but only accept it for scripts that passed.
        for (const candidate of FALLBACKS) {
            if (!readable) break;
            if (!probes.has(candidate)) probes.set(candidate, probe(candidate));
            const result = await probes.get(candidate);
            if (!result?.[region]) continue;
            if (result.face) doc.fonts.add(result.face);
            return { family: candidate.family, mixed: result.mixed };
        }
        return null;
    }

    function request(region) {
        if (!cache.has(region)) {
            const entry = { family: null, mixed: false, pending: null };
            entry.pending = choose(region).then(result => {
                if (result) Object.assign(entry, result);
                entry.pending = null;
            });
            cache.set(region, entry);
        }
        return cache.get(region);
    }

    return language => {
        if (language === 'ko' || !environment.CSS?.supports('transition-timing-function', weightTiming(260))) return null;
        // Share SC with the next track, even while JP is still loading.
        const jp = language === 'ja' ? request('JP') : null;
        const sc = request('SC');
        const pending = [jp?.pending, sc.pending].filter(Boolean);
        return { jp, sc, ready: pending.length ? Promise.all(pending) : null };
    };
}

export function guardLyricWeights(originals, environment) {
    const rows = originals.filter(row => /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Number}]/u.test(row.textContent));
    if (!rows.length) return;
    // Only multi-line rows in the heavier face need a second layout pass.
    for (const row of rows) row.classList.add('lyric-weighing');
    const lineHeight = parseFloat(environment.getComputedStyle(rows[0]).lineHeight);
    const heights = rows.map(row => row.offsetHeight);
    rows.forEach((row, i) => {
        if (heights[i] > lineHeight + 1) row.classList.add('lyric-thin');
    });
    const steady = rows.map((row, i) => heights[i] > lineHeight + 1 && row.offsetHeight !== heights[i]);
    rows.forEach((row, i) => {
        row.classList.toggle('lyric-steady', steady[i]);
        row.classList.remove('lyric-thin', 'lyric-weighing');
    });
}
