import { createTranslator, DEFAULT_LOCALE } from '../../i18n/messages';
import { SMART_TAGS } from '../../i18n/searchTags';
import { PHOTO_TERM_ROWS, STOP_WORDS } from './zhPhotoTerms';

// Offline Chinese -> English term table (see zhPhotoTerms.js). Kept under its old name:
// exact whole-phrase lookups and the tests use it.
export const LOCAL_TRANSLATION_DICT = Object.fromEntries(
  PHOTO_TERM_ROWS.flatMap(([english, spellings]) => spellings.split(' ').map(zh => [zh, english]))
);
const STOP_SET = new Set(STOP_WORDS);
const LONGEST_TERM = Math.max(
  ...Object.keys(LOCAL_TRANSLATION_DICT).map(k => k.length),
  ...STOP_WORDS.map(w => w.length)
);

const CJK_PATTERN = /[一-龥]/;

// Singular forms shown in the search placeholder. The selectable tags also
// supply their localized labels while always querying CLIP with canonical terms.
const CAT_EXAMPLES = {
  ar: 'قط', de: 'Katze', es: 'gato', fr: 'chat', hi: 'बिल्ली', id: 'kucing',
  it: 'gatto', ja: '猫', ko: '고양이', nl: 'kat', pl: 'kot', 'pt-BR': 'gato',
  ru: 'кот', th: 'แมว', tr: 'kedi', vi: 'mèo', 'zh-Hans': '猫', 'zh-Hant': '貓',
};

export function containsChinese(text) {
  return CJK_PATTERN.test(text);
}

// Splits a Chinese query into known photo terms, longest match first ("山上的日落" ->
// mountain, sunset). Words with no picture content (的, 照片, ...) are skipped. Latin words
// and digits in the query are kept. Characters we do not know are counted, not translated.
export function segmentChinese(text) {
  const chars = Array.from(String(text).normalize('NFC').toLowerCase());
  const english = [];
  let matched = 0;
  let unmatched = 0;
  let latin = '';
  const flushLatin = () => {
    const word = latin.replace(/[^\p{L}\p{N}'-]+/gu, ' ').trim();
    if (word) english.push(word);
    latin = '';
  };
  for (let i = 0; i < chars.length;) {
    if (!CJK_PATTERN.test(chars[i])) {
      latin += chars[i];
      i += 1;
      continue;
    }
    flushLatin();
    let hit = null;
    for (let len = Math.min(LONGEST_TERM, chars.length - i); len >= 1 && !hit; len -= 1) {
      const piece = chars.slice(i, i + len).join('');
      if (LOCAL_TRANSLATION_DICT[piece]) hit = { len, term: LOCAL_TRANSLATION_DICT[piece] };
      else if (STOP_SET.has(piece)) hit = { len, term: null };
    }
    if (!hit) {
      unmatched += 1;
      i += 1;
      continue;
    }
    if (hit.term) {
      matched += hit.len;
      english.push(hit.term);
    }
    i += hit.len;
  }
  flushLatin();
  return { english: [...new Set(english)].join(' '), matched, unmatched };
}

// Maps a typed search query to English for the CLIP text encoder, entirely on the device:
// localized tag labels and examples first, then the offline Chinese vocabulary. There is no
// network call. A query we cannot translate is returned as typed: CLIP then finds little for
// it, but OCR text, place names and dates still match the original words.
export async function translateToEnglish(text, locale = DEFAULT_LOCALE) {
  if (locale !== DEFAULT_LOCALE) {
    const normalize = value => value.trim().normalize('NFC').toLocaleLowerCase(locale);
    const query = normalize(text);
    if (CAT_EXAMPLES[locale] && query === normalize(CAT_EXAMPLES[locale])) return 'cat';
    const t = createTranslator(locale);
    const tag = SMART_TAGS.find(({ label }) => normalize(t(label)) === query);
    if (tag) return tag.query;
  }

  if (!containsChinese(text)) return text;

  const exact = LOCAL_TRANSLATION_DICT[text.trim().toLowerCase()];
  if (exact) return exact;

  const { english, matched, unmatched } = segmentChinese(text);
  // Mostly unknown characters (a name, a place) would turn into a wrong guess: keep the
  // original instead.
  if (english && matched > unmatched) return english;
  return text;
}
