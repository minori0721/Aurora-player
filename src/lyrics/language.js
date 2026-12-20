import { isCredit } from './timeline.js';

// Count CJK lines, not individual words: a kanji-only chorus follows the song.
export function lyricLanguage(lines) {
    let japanese = 0, korean = 0, han = 0, latin = false, english = false;
    for (const { txt } of lines) {
        if (isCredit(txt)) continue;
        if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(txt)) japanese++;
        else if (/\p{Script=Hangul}/u.test(txt)) korean++;
        else if (/\p{Script=Han}/u.test(txt)) han++;
        else if (/\p{Script=Latin}/u.test(txt)) {
            latin = true;
            if (/\b(?:the|you|your|i'm|we're|they|and|this|with|don't|it's)\b/i.test(txt)) english = true;
        }
    }
    if (japanese > korean && japanese >= han) return 'ja';
    if (korean > japanese && korean >= han) return 'ko';
    if (han) return 'zh-CN';
    if (japanese || korean) return 'und';
    return english ? 'en' : latin ? 'und-Latn' : 'und';
}

export function lyricLanguages(original, translated) {
    const language = lyricLanguage(original);
    return {
        original: language,
        both: lyricLanguage(translated),
        roma: language === 'ja' || language === 'ko' ? language + '-Latn' : 'und-Latn'
    };
}
