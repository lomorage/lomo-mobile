const appJson = require('../../../app.json');

function load(env) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  if (!env.APP_FLAVOR) delete process.env.APP_FLAVOR;
  jest.resetModules();
  try {
    const mod = require('../../../app.config.js');
    return (mod.default || mod)({ config: JSON.parse(JSON.stringify(appJson.expo)) });
  } finally {
    process.env = saved;
  }
}

test('default build is the unchanged paid app', () => {
  const c = load({ LITE_VERSION: '9.9.9', LITE_VERSION_CODE: '99' });
  expect(c.android.package).toBe('com.wtao.lomo');
  expect(c.name).toBe('Lomorage');
  expect(c.version).toBe('1.0.165');
  expect(c.android.versionCode).toBe(1000165);
  expect(c.android.googleServicesFile).toBe('./google-services.json');
  expect(c.extra.appFlavor).toBeUndefined();
  expect(c.plugins).toContainEqual(['./plugins/withLiteFlavor', { lite: false }]);
  expect(c.ios.bundleIdentifier).toBe('com.wtao.lomo');
});

test('APP_FLAVOR=lite is Lomorage Lite with its own versionCode and versionName', () => {
  const c = load({ APP_FLAVOR: 'lite', LITE_GOOGLE_SERVICES_FILE: '/tmp/x.json' });
  expect(c.android.package).toBe('com.wtao.lomo.lite');
  expect(c.name).toBe('Lomorage Lite');
  expect(c.version).toBe('1.0.0');
  expect(c.android.versionCode).toBe(1);
  expect(c.android.googleServicesFile).toBe('/tmp/x.json');
  expect(c.extra.appFlavor).toBe('lite');
  expect(c.extra.eas).toEqual(appJson.expo.extra.eas);
  expect(c.plugins).toContainEqual(['./plugins/withLiteFlavor', { lite: true }]);
});

test('Lite versionCode and versionName can be overridden for a store release', () => {
  const c = load({
    APP_FLAVOR: 'lite',
    LITE_GOOGLE_SERVICES_FILE: '/tmp/x.json',
    LITE_VERSION: '1.1.0',
    LITE_VERSION_CODE: '7',
  });
  expect(c.version).toBe('1.1.0');
  expect(c.android.versionCode).toBe(7);
  expect(c.android.package).toBe('com.wtao.lomo.lite');
});
