import { inferAudioTypeFromUrl } from './quality.js';

// The song may be associated with a cloud upload even when this particular URL isn't.
export function isCloudAudio(info) {
    if (typeof info?.url !== 'string' || !/privatecloud/i.test(info.url)) return false;
    try {
        const url = new URL(info.url);
        return /(^|\.)music\.(126|163)\.net$/i.test(url.hostname)
            && /\/([a-z0-9-]+-)?privatecloud-audio(-public)?\//i.test(url.pathname);
    } catch { return false; }
}

export function audioDigest(info) {
    if (typeof info?.md5 === 'string' && /^[0-9a-f]{32}$/i.test(info.md5)) return info.md5.toLowerCase();
    // Cloud URLs can rotate their signature and host while retaining the object name.
    if (isCloudAudio(info)) return new URL(info.url).pathname.match(/\/([0-9a-f]{32})\.\w+$/i)?.[1].toLowerCase();
}

export function sameAudio(a, b) {
    if (!a || !b) return false;
    if (a.url && a.url === b.url) return true;
    const digest = audioDigest(a);
    return !!digest && digest === audioDigest(b);
}

export function actualLevel(info) {
    const type = inferAudioTypeFromUrl(info.url, info.type);
    if (type === 'mp3' && info.br > 0) {
        const kbps = Math.round(info.br / 1000);
        if (info.mode === 'VBR') return '';
        return ({ 128: 'standard', 192: 'higher', 320: 'exhigh' })[kbps] || '';
    }
    if (type === 'flac') {
        if (info.sr > 48000 || info.bitsPerSample > 16) return 'hires';
        if (info.level === 'hires' && !(info.sr && info.bitsPerSample)) return 'hires';
        return 'lossless';
    }
    return ['standard', 'higher', 'exhigh', 'lossless', 'hires'].includes(info.level) ? info.level : '';
}

const levels = ['standard', 'higher', 'exhigh', 'lossless', 'hires'];

// A smaller substitute must not undershoot the requested MP3 quality.
// Returning lossless instead of Hi-Res is only useful if the original was lossy.
export function cloudChoiceScore(original, target, candidate) {
    const from = levels.indexOf(actualLevel(original));
    const want = levels.indexOf(target);
    const got = levels.indexOf(actualLevel(candidate));
    if (from < 0 || want < 0 || got < 0 || from === want || sameAudio(original, candidate)
        || !(original.time > 35000 && candidate.time > 35000 && Math.abs(original.time - candidate.time) <= 2000)) return 0;
    if (got === want) return 10;
    if (from >= 3 && want < got && got <= 2 && candidate.size > 0 && candidate.size <= original.size * 0.55) {
        return 6 - (got - want);
    }
    return from <= 2 && target === 'hires' && got === 3 ? 6 : 0;
}

export function cloudEvidence(info, song, knownDigest, duplicate = false) {
    if (isCloudAudio(info) || knownDigest && audioDigest(info) === knownDigest) return 'confirmed';
    const cs = song?.privilege?.cs;
    if (song?.pc || cs === true || cs === 1 || duplicate) return 'possible';
    return 'unknown';
}

// Never persist account-specific observations or retain an audio buffer.
export function createResourceHistory() {
    const records = new Map();
    function get(key, create = false) {
        const record = records.get(key);
        if (record && Date.now() - record.created < 600000) return record;
        if (record) records.delete(key);
        if (!create) return;
        if (records.size >= 64) records.delete(records.keys().next().value);
        const fresh = { created: Date.now() };
        records.set(key, fresh);
        return fresh;
    }
    return { get, clear: () => records.clear() };
}
