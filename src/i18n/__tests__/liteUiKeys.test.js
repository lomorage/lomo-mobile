import { LANGUAGES } from '../messages';
import { LITE_UI_KEYS, LITE_UI_KEYS_ALLOW_ENGLISH } from '../liteUiKeys';
import { PRO_FEATURES } from '../../services/proGate';

const placeholders = (message) => [...message.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();

test('every new Lite UI key exists in every locale, with placeholders preserved', () => {
  const locales = LANGUAGES.filter(({ value }) => value !== 'en').map(({ value }) => value);
  expect(locales.length).toBeGreaterThan(0);
  expect(LITE_UI_KEYS.length).toBeGreaterThan(0);

  for (const locale of locales) {
    const catalog = require(`../${locale}.json`);
    for (const key of LITE_UI_KEYS) {
      expect(Object.hasOwn(catalog, key)).toBe(true);
      expect(String(catalog[key]).trim()).not.toBe('');
      expect(placeholders(catalog[key])).toEqual(placeholders(key));
      if (!LITE_UI_KEYS_ALLOW_ENGLISH.includes(key)) {
        expect(catalog[key]).not.toBe(key);
      }
    }
  }
});

test('paywall feature titles and details are translated keys', () => {
  for (const feature of PRO_FEATURES) {
    // Photo Map and People were already in the catalogs; the rest are new Lite keys.
    if (feature.title !== 'Photo Map' && feature.title !== 'People') {
      expect(LITE_UI_KEYS).toContain(feature.title);
    }
    expect(LITE_UI_KEYS).toContain(feature.detail);
  }
});
