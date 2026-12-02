import 'dotenv/config';
import languages from './src/i18n/languages.json';

export default ({ config }) => {
  return {
    ...config,
    locales: Object.fromEntries(languages
      .filter(({ value }) => value !== 'en')
      .map(({ value }) => [value, `./src/i18n/native/${value}.json`])),
    plugins: [...config.plugins, ['expo-localization', {
      supportedLocales: languages.map(({ value }) => value),
    }]],
    android: {
      ...config.android,
      config: {
        ...config.android?.config,
        googleMaps: {
          apiKey: process.env.GOOGLE_MAPS_API_KEY
        }
      }
    }
  };
};
