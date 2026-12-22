import { containsChinese, translateToEnglish, segmentChinese, LOCAL_TRANSLATION_DICT } from '../translateQuery';
import { PHOTO_TERM_ROWS } from '../zhPhotoTerms';

// Search never leaves the device: any network call is a test failure.
jest.mock('axios');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

let fetchSpy;
beforeEach(() => {
  axios.get.mockReset();
  fetchSpy = jest.fn(() => { throw new Error('network call from translateToEnglish'); });
  global.fetch = fetchSpy;
});
afterEach(() => {
  expect(axios.get).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

describe('source', () => {
  test('the translation module has no network client and no URL', () => {
    for (const file of ['../translateQuery.js', '../zhPhotoTerms.js']) {
      const code = fs.readFileSync(path.join(__dirname, file), 'utf8');
      expect(code).not.toMatch(/axios|fetch\(|XMLHttpRequest|https?:\/\/|googleapis|gtx/);
    }
  });
});

describe('containsChinese', () => {
  test('detects Chinese characters', () => {
    expect(containsChinese('猫')).toBe(true);
    expect(containsChinese('dog 狗狗')).toBe(true);
  });

  test('returns false for pure English/numeric text', () => {
    expect(containsChinese('cat')).toBe(false);
    expect(containsChinese('2024-03-05')).toBe(false);
    expect(containsChinese('')).toBe(false);
  });
});

describe('vocabulary table', () => {
  test('no Chinese spelling maps to two different English terms', () => {
    const seen = new Map();
    for (const [english, spellings] of PHOTO_TERM_ROWS) {
      for (const zh of spellings.split(' ')) {
        expect({ zh, english: seen.get(zh) || english }).toEqual({ zh, english });
        seen.set(zh, english);
      }
    }
  });

  test('keeps the terms the app already translated offline', () => {
    expect(LOCAL_TRANSLATION_DICT['猫']).toBe('cat');
    expect(LOCAL_TRANSLATION_DICT['雪山']).toBe('snow mountain');
    expect(LOCAL_TRANSLATION_DICT['红叶']).toBe('autumn leaves');
    expect(LOCAL_TRANSLATION_DICT['湖泊']).toBe('lake');
  });

  test('Traditional spellings of the core terms are present', () => {
    expect(LOCAL_TRANSLATION_DICT['貓']).toBe('cat');
    expect(LOCAL_TRANSLATION_DICT['海灘']).toBe('beach');
    expect(LOCAL_TRANSLATION_DICT['風景']).toBe('scenery');
  });
});

describe('translateToEnglish', () => {
  test.each([
    ['gato', 'es'],
    ['Katze', 'de'],
    ['고양이', 'ko'],
    ['貓', 'zh-Hant'],
    ['قط', 'ar'],
    ['แมว', 'th'],
  ])('matches the localized search example %s offline', async (term, locale) => {
    await expect(translateToEnglish(term, locale)).resolves.toBe('cat');
  });

  test('returns non-Chinese input unchanged', async () => {
    await expect(translateToEnglish('cat beach')).resolves.toBe('cat beach');
  });

  test('uses the vocabulary for a known phrase', async () => {
    await expect(translateToEnglish('猫')).resolves.toBe('cat');
  });

  test('is case/whitespace-insensitive when matching the vocabulary', async () => {
    await expect(translateToEnglish('  猫咪  ')).resolves.toBe('cat');
  });

  test.each([
    ['山上的日落', 'mountain sunset'],
    ['海边的小狗', 'beach dog'],
    ['我和朋友的合影', 'friends group photo'],
    ['去年的生日蛋糕照片', 'birthday cake'],
    ['红色的汽车', 'red car'],
    ['雪山', 'snow mountain'],
    ['夜晚的城市', 'night city'],
    ['海灘上的貓', 'beach cat'],
    ['dog 在海边', 'dog beach'],
    ['猫，狗！', 'cat dog'],
  ])('translates the phrase %s on the device', async (query, expected) => {
    await expect(translateToEnglish(query)).resolves.toBe(expected);
  });

  test.each([
    ['小明的毕业典礼致辞'],
    ['上海'],
    ['张三'],
  ])('returns a query it mostly cannot translate (%s) as typed, with no network call', async (query) => {
    await expect(translateToEnglish(query)).resolves.toBe(query);
  });

  test('the same query always gives the same answer', async () => {
    const first = await translateToEnglish('山上的日落');
    await expect(translateToEnglish('山上的日落')).resolves.toBe(first);
  });
});

describe('segmentChinese', () => {
  test('prefers the longest known term over its characters', () => {
    expect(segmentChinese('雪山').english).toBe('snow mountain');
    expect(segmentChinese('熊猫').english).toBe('panda');
  });

  test('skips words with no picture content and counts unknown characters', () => {
    expect(segmentChinese('我的照片')).toEqual({ english: '', matched: 0, unmatched: 0 });
    expect(segmentChinese('猫咪啊')).toEqual({ english: 'cat', matched: 2, unmatched: 1 });
  });

  test('does not repeat a term', () => {
    expect(segmentChinese('猫和猫咪').english).toBe('cat');
  });
});
