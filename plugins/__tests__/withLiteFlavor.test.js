const { excludeLiteOnlyModules, applyLiteManifest, LITE_ONLY_MODULES } = require('../withLiteFlavor');

const SETTINGS = `pluginManagement {}\nplugins {}\nextensions.configure(com.facebook.react.ReactSettingsExtension) { ex ->\n  ex.autolinkLibrariesFromCommand(expoAutolinking.rnConfigCommand)\n}\nexpoAutolinking.useExpoModules()\n`;

test('paid settings.gradle excludes the Lite-only modules once', () => {
  const out = excludeLiteOnlyModules(SETTINGS);
  // One name per exclude list (Expo joins lists into one argument).
  expect(out).toContain('expoAutolinking.exclude = ["expo-iap"]\nexpoAutolinking.useExpoModules()');
  expect(out).toContain('expoAutolinking.rnConfigCommand + ["--exclude", "@react-native-firebase/analytics"]');
  expect(excludeLiteOnlyModules(out)).toBe(out);
  expect(LITE_ONLY_MODULES).toEqual(['expo-iap', '@react-native-firebase/analytics']);
});

test('fails loudly if the template changes', () => {
  expect(() => excludeLiteOnlyModules('nothing here')).toThrow(/autolinking block/);
});

test('lite manifest drops AD_ID and ad signals', () => {
  const m = applyLiteManifest({ $: {}, 'uses-permission': [], application: [{ $: {} }] });
  expect(m['uses-permission']).toContainEqual({ $: { 'android:name': 'com.google.android.gms.permission.AD_ID', 'tools:node': 'remove' } });
  for (const name of ['android.permission.ACCESS_ADSERVICES_AD_ID', 'android.permission.ACCESS_ADSERVICES_ATTRIBUTION']) {
    expect(m['uses-permission']).toContainEqual({ $: { 'android:name': name, 'tools:node': 'remove' } });
  }
  // idempotent: a second pass adds nothing
  expect(applyLiteManifest(m)['uses-permission']).toHaveLength(3);
  const meta = Object.fromEntries(m.application[0]['meta-data'].map((x) => [x.$['android:name'], x.$['android:value']]));
  expect(meta.google_analytics_adid_collection_enabled).toBe('false');
  expect(meta.google_analytics_default_allow_ad_user_data).toBe('false');
  expect(m.$['xmlns:tools']).toBe('http://schemas.android.com/tools');
});
