import axios from 'axios';
import { createTranslator, DEFAULT_LOCALE } from '../../i18n/messages';
import { SMART_TAGS } from '../../i18n/searchTags';

// Local translation dictionary to bypass network requests for common search keywords
export const LOCAL_TRANSLATION_DICT = {
  '猫': 'cat', '猫咪': 'cat', '小猫': 'cat',
  '狗': 'dog', '狗狗': 'dog', '小狗': 'dog',
  '海滩': 'beach', '沙滩': 'beach', '海边': 'beach',
  '食物': 'food', '美食': 'food', '吃': 'food', '菜': 'food',
  '风景': 'scenery', '风景照': 'scenery', '山水': 'scenery',
  '花': 'flower', '花卉': 'flower', '鲜花': 'flower',
  '截图': 'screenshot', '屏幕截图': 'screenshot',
  '汽车': 'car', '车': 'car', '小汽车': 'car',
  '宝宝': 'baby', '婴儿': 'baby', '小孩': 'baby', '孩子': 'baby',
  '森林': 'forest', '树木': 'forest', '树': 'forest',
  '雪山': 'snow mountain', '雪': 'snow', '下雪': 'snow',
  '夜景': 'night view', '晚上': 'night', '夜里': 'night',
  '建筑': 'building', '房子': 'building', '大楼': 'building',
  '咖啡': 'coffee', '下午茶': 'coffee',
  '自行车': 'bicycle', '单车': 'bicycle', '脚踏车': 'bicycle',
  '运动': 'sports', '健身': 'sports', '跑步': 'sports',
  '旅行': 'travel', '旅游': 'travel', '游玩': 'travel',
  '海洋': 'ocean', '大海': 'ocean', '海': 'ocean',
  '红叶': 'autumn leaves', '枫叶': 'autumn leaves', '秋天': 'autumn',
  '音乐': 'music', '乐器': 'music',
  '人': 'person', '人们': 'people', '大家': 'people',
  '女人': 'woman', '女生': 'woman', '男人': 'man', '男生': 'man',
  '天空': 'sky', '云': 'cloud', '蓝天': 'sky',
  '水': 'water', '河流': 'river', '江河': 'river', '湖泊': 'river',
  '草地': 'grassland', '草': 'grass', '绿草': 'grass',
  '电脑': 'computer', '手机': 'phone', '数码': 'digital',
  '书': 'book', '阅读': 'book', '书籍': 'book'
};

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

// Maps localized shortcuts to CLIP's English terms offline, then uses the
// existing Chinese translation path for queries outside the built-in terms.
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

  const cleanQuery = text.trim().toLowerCase();
  const localMatch = LOCAL_TRANSLATION_DICT[cleanQuery];
  if (localMatch) {
    console.log(`[translateQuery] Local dictionary translation: "${text}" -> "${localMatch}"`);
    return localMatch;
  }

  try {
    const res = await axios.get(
      `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(text)}`,
      { timeout: 5000, skipAutoProbe: true }
    );
    const translated = res.data?.[0]?.[0]?.[0];
    if (translated) {
      console.log(`[translateQuery] Online translated: "${text}" -> "${translated}"`);
      return translated;
    }
  } catch (e) {
    console.warn('[translateQuery] Online translation failed, using original:', e.message);
  }
  return text;
}
