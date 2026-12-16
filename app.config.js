import 'dotenv/config';
import languages from './src/i18n/languages.json';

// Two Android apps from one codebase (like Screen Translate's paid/lite flavors):
// - default (no APP_FLAVOR): the existing paid app, com.wtao.lomo, exactly as before.
// - APP_FLAVOR=lite: "Lomorage Lite", com.wtao.lomo.lite, free with a one-time in-app
//   `pro_unlock` purchase (src/services/proEntitlement.js). Only this flavor links the
//   billing library (plugins/withLiteFlavor.js), so only it gets com.android.vending.BILLING.
// Lite's Firebase config: LITE_GOOGLE_SERVICES_FILE, else ./google-services.lite.json
// (a Firebase Android app for com.wtao.lomo.lite; see the PR checklist).
const LITE_PACKAGE = 'com.wtao.lomo.lite';
// Lite is a new Play app, so it has its own versionCode/versionName, independent
// of the paid app (currently 1000165 / 1.0.165 in app.json). Override with
// LITE_VERSION / LITE_VERSION_CODE when cutting a Lite store release.
const LITE_VERSION = process.env.LITE_VERSION || '1.0.0';
const LITE_VERSION_CODE = Number.parseInt(process.env.LITE_VERSION_CODE || '1', 10);

// Lite's location wording. Location is only used while the app is open (the photo map's "you
// are here" dot, and centering the map when no photo has GPS); the shared app.json text also
// mentions background backup, which Lite does not do with location. expo-location writes this
// text only to the iOS Info.plist (Lite is Android-only), so it never reaches the Android manifest.
const LITE_LOCATION_PERMISSION =
  'Allow Lomorage Lite to use your location while the app is open to show where you are on the photo map, and to center the map when your photos have no location data.';

function pluginName(entry) {
  return Array.isArray(entry) ? entry[0] : entry;
}

// Lite-only plugin options; the paid plugin list is left exactly as in app.json.
function liteDeclaresNoForegroundService(plugins) {
  return plugins.map((entry) => {
    const name = pluginName(entry);
    if (name === './plugins/withWorkManagerForeground') {
      // Keep cleartext traffic, but no FOREGROUND_SERVICE* permissions / dataSync service type.
      return [name, { foregroundService: false }];
    }
    if (name === 'expo-location') {
      const options = Array.isArray(entry) ? entry[1] || {} : {};
      return [name, {
        ...options,
        locationAlwaysAndWhenInUsePermission: LITE_LOCATION_PERMISSION,
        locationWhenInUsePermission: LITE_LOCATION_PERMISSION,
        isAndroidBackgroundLocationEnabled: false,
        isAndroidForegroundServiceEnabled: false,
      }];
    }
    return entry;
  });
}

function applyLiteFlavor(config) {
  return {
    ...config,
    name: 'Lomorage Lite',
    version: LITE_VERSION,
    android: {
      ...config.android,
      package: LITE_PACKAGE,
      versionCode: LITE_VERSION_CODE,
      googleServicesFile: process.env.LITE_GOOGLE_SERVICES_FILE || './google-services.lite.json',
      // Lite's own launcher icon (option B, "LITE" badge) so it is distinguishable from
      // the paid app when both are installed. The foreground and monochrome layers are
      // already laid out on the 108dp adaptive canvas inside the 66dp safe zone, so
      // plugins/withAdaptiveIconInset.js skips its 22% inset for Lite.
      adaptiveIcon: {
        foregroundImage: './assets/lite/adaptive-foreground.png',
        backgroundImage: './assets/lite/adaptive-background.png',
        monochromeImage: './assets/lite/adaptive-monochrome.png',
      },
    },
    // Legacy (pre-Android 8) launcher icon: the finalized Lite store icon, which is the
    // foreground composited over the background, framed like the paid assets/icon.png.
    icon: './assets/lite/icon.png',
    plugins: liteDeclaresNoForegroundService(config.plugins || []),
    extra: { ...config.extra, appFlavor: 'lite' },
  };
}

export default ({ config }) => {
  const isLite = (process.env.APP_FLAVOR || '').trim().toLowerCase() === 'lite';
  const base = isLite ? applyLiteFlavor(config) : config;
  return {
    ...base,
    locales: Object.fromEntries(languages
      .filter(({ value }) => value !== 'en')
      .map(({ value }) => [value, `./src/i18n/native/${value}.json`])),
    plugins: [...base.plugins,
      // Lite only (no-op otherwise): legacy launcher icons from the Lite legacy icon.
      ...(isLite ? ['./plugins/withLiteLegacyIcon'] : []),
      ['expo-localization', {
      supportedLocales: languages.map(({ value }) => value),
    }], ['./plugins/withLiteFlavor', { lite: isLite }]],
    android: {
      ...base.android,
      config: {
        ...base.android?.config,
        googleMaps: {
          apiKey: process.env.GOOGLE_MAPS_API_KEY
        }
      }
    }
  };
};
