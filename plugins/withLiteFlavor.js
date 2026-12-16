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
const RN_LINE = 'ex.autolinkLibrariesFromCommand(expoAutolinking.rnConfigCommand)';

// Two exclusions, because the two autolinkers are configured differently:
// - expo-iap is an Expo module: expoAutolinking.exclude. Exactly one name: Expo 54's Gradle
//   plugin joins a list into ONE space-separated argument, so a second name would silently
//   exclude nothing.
// - @react-native-firebase/analytics is a React Native module, linked through
//   expoAutolinking.rnConfigCommand, which ignores expoAutolinking.exclude; the CLI's own
//   --exclude flag is appended to that command instead.
function excludeLiteOnlyModules(contents) {
  if (contents.includes(MARKER)) return contents;
  const anchor = /^expoAutolinking\.useExpoModules\(\)/m;
  if (!anchor.test(contents) || !contents.includes(RN_LINE)) {
    throw new Error('withLiteFlavor: settings.gradle autolinking block not found');
  }
  return contents
    .replace(RN_LINE, 'ex.autolinkLibrariesFromCommand(expoAutolinking.rnConfigCommand + ["--exclude", "@react-native-firebase/analytics"])')
    .replace(anchor, (m) => `${MARKER}\nexpoAutolinking.exclude = ["expo-iap"]\n${m}`);
}

const AD_PERMISSIONS_TO_REMOVE = [
  'com.google.android.gms.permission.AD_ID',
  'android.permission.ACCESS_ADSERVICES_AD_ID',
  'android.permission.ACCESS_ADSERVICES_ATTRIBUTION',
];

// Lite 1.0.x declares no foreground service at all (no Play "foreground service" declaration):
// - FOREGROUND_SERVICE / _DATA_SYNC come from plugins/withWorkManagerForeground.js, which Lite
//   runs with { foregroundService: false }; they are also removed here in case anything
//   else (a plugin or library manifest) adds them. _LOCATION is what expo-location's plugin
//   adds when its Android foreground service is enabled.
// - androidx.work.impl.foreground.SystemForegroundService (work-runtime's library manifest,
//   foregroundServiceType="dataSync" on newer WorkManager) is only started by
//   ListenableWorker.setForeground[Async]; nothing in this app calls it. WorkManager's own
//   scheduling (SystemJobService / SystemAlarmService) and expo-background-task keep working.
// - expo.modules.location.services.LocationTaskService (foregroundServiceType="location") backs
//   Location.startLocationUpdatesAsync, which this app only calls on iOS
//   (AutoBackupManager.startLocationTracking returns early on Android).
const FGS_PERMISSIONS_TO_REMOVE = [
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  'android.permission.FOREGROUND_SERVICE_LOCATION',
];
const FGS_SERVICES_TO_REMOVE = [
  'androidx.work.impl.foreground.SystemForegroundService',
  'expo.modules.location.services.LocationTaskService',
];

function markRemoved(list, name) {
  const existing = list.find((x) => x.$?.['android:name'] === name);
  const entry = { $: { 'android:name': name, 'tools:node': 'remove' } };
  if (existing) existing.$ = entry.$; else list.push(entry);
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
  // play-services-measurement-api / -sdk-api (pulled in by @react-native-firebase/analytics)
  // declare all three; basic Analytics events work without them (they only feed ad
  // attribution / ads-personalization features this app turns off anyway).
  for (const name of AD_PERMISSIONS_TO_REMOVE) {
    if (!perms.some((p) => p.$?.['android:name'] === name)) {
      perms.push({ $: { 'android:name': name, 'tools:node': 'remove' } });
    }
  }
  for (const name of FGS_PERMISSIONS_TO_REMOVE) markRemoved(perms, name);
  const app = manifest.application[0];
  const services = (app.service = app.service || []);
  for (const name of FGS_SERVICES_TO_REMOVE) markRemoved(services, name);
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
module.exports.FGS_PERMISSIONS_TO_REMOVE = FGS_PERMISSIONS_TO_REMOVE;
module.exports.FGS_SERVICES_TO_REMOVE = FGS_SERVICES_TO_REMOVE;
