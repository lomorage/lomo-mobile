const {
  excludeLiteOnlyModules, applyLiteManifest, LITE_ONLY_MODULES, FGS_PERMISSIONS_TO_REMOVE, FGS_SERVICES_TO_REMOVE,
} = require('../withLiteFlavor');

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
  expect(applyLiteManifest(m)['uses-permission']).toHaveLength(3 + FGS_PERMISSIONS_TO_REMOVE.length);
  const meta = Object.fromEntries(m.application[0]['meta-data'].map((x) => [x.$['android:name'], x.$['android:value']]));
  expect(meta.google_analytics_adid_collection_enabled).toBe('false');
  expect(meta.google_analytics_default_allow_ad_user_data).toBe('false');
  expect(m.$['xmlns:tools']).toBe('http://schemas.android.com/tools');
});

test('lite manifest declares no foreground service', () => {
  const m = applyLiteManifest({ $: {}, 'uses-permission': [], application: [{ $: {} }] });
  for (const name of [
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
    'android.permission.FOREGROUND_SERVICE_LOCATION',
  ]) {
    expect(m['uses-permission']).toContainEqual({ $: { 'android:name': name, 'tools:node': 'remove' } });
  }
  for (const name of [
    'androidx.work.impl.foreground.SystemForegroundService',
    'expo.modules.location.services.LocationTaskService',
  ]) {
    expect(m.application[0].service).toContainEqual({ $: { 'android:name': name, 'tools:node': 'remove' } });
  }
  expect(applyLiteManifest(m).application[0].service).toHaveLength(FGS_SERVICES_TO_REMOVE.length);
});

test('lite turns an FGS entry added by another plugin into a removal', () => {
  const m = applyLiteManifest({
    $: {},
    'uses-permission': [{ $: { 'android:name': 'android.permission.FOREGROUND_SERVICE_DATA_SYNC' } }],
    application: [{ $: {}, service: [{ $: {
      'android:name': 'androidx.work.impl.foreground.SystemForegroundService',
      'android:foregroundServiceType': 'dataSync',
      'tools:node': 'merge',
    } }] }],
  });
  expect(m['uses-permission'].filter((p) => p.$['android:name'] === 'android.permission.FOREGROUND_SERVICE_DATA_SYNC'))
    .toEqual([{ $: { 'android:name': 'android.permission.FOREGROUND_SERVICE_DATA_SYNC', 'tools:node': 'remove' } }]);
  expect(m.application[0].service[0]).toEqual({ $: {
    'android:name': 'androidx.work.impl.foreground.SystemForegroundService', 'tools:node': 'remove',
  } });
});
