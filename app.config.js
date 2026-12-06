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

function applyLiteFlavor(config) {
  return {
    ...config,
    name: 'Lomorage Lite',
    android: {
      ...config.android,
      package: LITE_PACKAGE,
      googleServicesFile: process.env.LITE_GOOGLE_SERVICES_FILE || './google-services.lite.json',
    },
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
    plugins: [...base.plugins, ['expo-localization', {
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
