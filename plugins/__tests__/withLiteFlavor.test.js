const { excludeLiteOnlyModules, applyLiteManifest, LITE_ONLY_MODULES } = require('../withLiteFlavor');

const SETTINGS = `pluginManagement {}\nexpoAutolinking.useExpoModules()\nexpoAutolinking.useExpoVersionCatalog()\n`;

test('paid settings.gradle excludes the Lite-only modules once', () => {
  const out = excludeLiteOnlyModules(SETTINGS);
  expect(out).toContain('expoAutolinking.exclude = ["expo-iap", "@react-native-firebase/analytics"]');
  expect(out.indexOf('expoAutolinking.exclude')).toBeLessThan(out.indexOf('useExpoModules()'));
  expect(excludeLiteOnlyModules(out)).toBe(out);
  expect(LITE_ONLY_MODULES).toEqual(['expo-iap', '@react-native-firebase/analytics']);
});

test('fails loudly if the template changes', () => {
  expect(() => excludeLiteOnlyModules('nothing here')).toThrow(/useExpoModules/);
});

test('lite manifest drops AD_ID and ad signals', () => {
  const m = applyLiteManifest({ $: {}, 'uses-permission': [], application: [{ $: {} }] });
  expect(m['uses-permission']).toContainEqual({ $: { 'android:name': 'com.google.android.gms.permission.AD_ID', 'tools:node': 'remove' } });
  const meta = Object.fromEntries(m.application[0]['meta-data'].map((x) => [x.$['android:name'], x.$['android:value']]));
  expect(meta.google_analytics_adid_collection_enabled).toBe('false');
  expect(meta.google_analytics_default_allow_ad_user_data).toBe('false');
  expect(m.$['xmlns:tools']).toBe('http://schemas.android.com/tools');
});
