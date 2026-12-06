const { withSettingsGradle, withAndroidManifest } = require('@expo/config-plugins');

// Native side of the two Android flavors (see app.config.js).
//
// Paid app (com.wtao.lomo, no APP_FLAVOR): the Lite-only native libraries are excluded from
// Expo autolinking, so their code and permissions never reach the paid APK/AAB:
//   - expo-iap (Play Billing; brings com.android.vending.BILLING)
//   - @react-native-firebase/analytics (the Lite funnel events)
// The paid app therefore builds exactly as before this change.
//
// Lite app (APP_FLAVOR=lite): links both, and keeps analytics free of advertising IDs, like
// Screen Translate did ("Privacy: remove advertising ID"): no AD_ID permission, no ad
// storage / ad user data / personalization signals.
// (iOS excludes expo-iap in package.json: Lite is Android-only.)
const LITE_ONLY_MODULES = ['expo-iap', '@react-native-firebase/analytics'];
const MARKER = '// withLiteFlavor: paid app links no Lite-only modules';

function excludeLiteOnlyModules(contents) {
  if (contents.includes(MARKER)) return contents;
  const list = LITE_ONLY_MODULES.map((m) => `"${m}"`).join(', ');
  const line = `${MARKER}\nexpoAutolinking.exclude = [${list}]\n`;
  // Must come before React Native's autolinking reads expoAutolinking.rnConfigCommand
  // (@react-native-firebase/analytics is linked through it), not just before useExpoModules().
  const anchor = /^extensions\.configure\(com\.facebook\.react\.ReactSettingsExtension\)/m;
  if (!anchor.test(contents) || !/^expoAutolinking\.useExpoModules\(\)/m.test(contents)) {
    throw new Error('withLiteFlavor: settings.gradle autolinking block not found');
  }
  return contents.replace(anchor, (m) => `${line}${m}`);
}

const LITE_ANALYTICS_META = {
  google_analytics_adid_collection_enabled: 'false',
  google_analytics_default_allow_ad_storage: 'false',
  google_analytics_default_allow_ad_user_data: 'false',
  google_analytics_default_allow_ad_personalization_signals: 'false',
};

function applyLiteManifest(manifest) {
  manifest.$ = manifest.$ || {};
  manifest.$['xmlns:tools'] = 'http://schemas.android.com/tools';
  const perms = (manifest['uses-permission'] = manifest['uses-permission'] || []);
  const adId = 'com.google.android.gms.permission.AD_ID';
  if (!perms.some((p) => p.$?.['android:name'] === adId)) {
    perms.push({ $: { 'android:name': adId, 'tools:node': 'remove' } });
  }
  const app = manifest.application[0];
  const meta = (app['meta-data'] = app['meta-data'] || []);
  for (const [name, value] of Object.entries(LITE_ANALYTICS_META)) {
    const existing = meta.find((m) => m.$?.['android:name'] === name);
    const entry = { $: { 'android:name': name, 'android:value': value, 'tools:replace': 'android:value' } };
    if (existing) existing.$ = entry.$; else meta.push(entry);
  }
  return manifest;
}

module.exports = function withLiteFlavor(config, { lite = false } = {}) {
  if (lite) {
    return withAndroidManifest(config, (cfg) => {
      cfg.modResults.manifest = applyLiteManifest(cfg.modResults.manifest);
      return cfg;
    });
  }
  return withSettingsGradle(config, (cfg) => {
    cfg.modResults.contents = excludeLiteOnlyModules(cfg.modResults.contents);
    return cfg;
  });
};
module.exports.excludeLiteOnlyModules = excludeLiteOnlyModules;
module.exports.applyLiteManifest = applyLiteManifest;
module.exports.LITE_ONLY_MODULES = LITE_ONLY_MODULES;
