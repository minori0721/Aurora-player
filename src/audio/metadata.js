import { describeAudioQualityFromBuffer, describeAudioQualityFromInfo } from './quality.js';
import { extractLyricsText } from '../lyrics/parser.js';

export function createMetadata({
    covers: coversService,
    dom: domService,
    lyrics: lyricsService
} = {}) {
    function updateMediaSession() {
        if ('mediaSession' in navigator) {
            const artworkSrc = domService.el.img.getAttribute('src');
            navigator.mediaSession.metadata = new MediaMetadata({
                title: domService.el.title.textContent,
                artist: domService.el.artist.textContent,
                artwork: artworkSrc ? [{ src: domService.el.img.src, sizes: domService.el.img.complete && domService.el.img.naturalWidth ? `${domService.el.img.naturalWidth}x${domService.el.img.naturalHeight}` : 'any', ...(coversService.mainCoverMimeType ? { type: coversService.mainCoverMimeType } : {}) }] : []
            });
        }
    }

    function applyMetadata(common, source, isCurrent = () => true, lyricSession = null) {
        if (!isCurrent()) return;
        if(common.title) domService.el.title.textContent = common.title;
        if(common.artist) {
            const names = document.createElement('span');
            names.className = 'track-artist-names';
            names.textContent = common.artist;
            names.title = common.artist;
            domService.el.artist.replaceChildren(names);
        }

        // 设置本地文件音质标签
        if (common.sampleRate && common.bitsPerSample) {
            // FLAC文件 - 显示位深度和采样率
            const srKhz = common.sampleRate >= 1000 ? (common.sampleRate / 1000).toFixed(common.sampleRate % 1000 === 0 ? 0 : 1) + 'kHz' : common.sampleRate + 'Hz';
            currentAudioQuality = `FLAC ${srKhz}/${common.bitsPerSample}bit`;
        }
        if(common.picture && typeof common.picture === 'object' && common.picture.data && common.picture.format) {
            const data = common.picture.data;
            const format = common.picture.format;
            if(data && format) {
                const bytes = ArrayBuffer.isView(data) ? data : new Uint8Array(data);
                const url = URL.createObjectURL(new Blob([bytes], { type: format }));
                coversService.setMainCover(url, { objectUrl: true, mimeType: format, onLoad: () => {
                    if (!isCurrent()) return;
                    domService.el.img.style.opacity = 1;
                } });
            }
        } else { coversService.setMainCover(); }

        if (lyricSession) lyricsService.applyLocalLyricMetadata(lyricSession, common, source);
        else {
            const text = extractLyricsText(common.lyrics);
            if (text) lyricsService.parseAndRenderLyrics(text, source);
        }
    }

    let currentAudioQuality = '';
    let decoded = false;

    function setOnlineQuality(quality) {
        currentAudioQuality = quality.label;
        lyricsService.setArtistTag('网易云', currentAudioQuality);
    }

    return {
        updateMediaSession,
        applyMetadata,
        get currentAudioQuality() { return currentAudioQuality; },
        resetQuality() {
            currentAudioQuality = '';
            decoded = false;
        },
        setStreamQuality(info, url, header) {
            if (!decoded) setOnlineQuality(describeAudioQualityFromInfo(info, url, header));
        },
        setDecodedQuality(quality) {
            decoded = true;
            setOnlineQuality(quality);
        },
        setLocalQuality(file, data, buffer, probe) {
            if (currentAudioQuality || !buffer.duration) return;
            currentAudioQuality = describeAudioQualityFromBuffer(data, file.name, buffer, {
                type: file.name.split('.').pop().toLowerCase(), size: file.size, _qualityProbe: probe
            }).label;
        }
    };
}
