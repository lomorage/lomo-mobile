import { flavorFromConfig, LITE_PACKAGE } from '../appFlavor';

test('default config is the paid app', () => {
  expect(flavorFromConfig({ android: { package: 'com.wtao.lomo' } })).toBe('paid');
  expect(flavorFromConfig(undefined)).toBe('paid');
});

test('either the extra flag or the lite package makes it lite', () => {
  expect(flavorFromConfig({ extra: { appFlavor: 'lite' } })).toBe('lite');
  expect(flavorFromConfig({ android: { package: LITE_PACKAGE } })).toBe('lite');
  expect(LITE_PACKAGE).toBe('com.wtao.lomo.lite');
});
