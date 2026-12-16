const { addPermissions, addServiceType, forceCleartextTraffic } = require('../withWorkManagerForeground');

const manifest = () => ({ manifest: { $: {}, 'uses-permission': [], application: [{ $: {} }] } });

test('paid app: FOREGROUND_SERVICE(_DATA_SYNC) and a dataSync SystemForegroundService', () => {
  const m = addServiceType(addPermissions(manifest()));
  expect(m.manifest['uses-permission'].map((p) => p.$['android:name'])).toEqual([
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  ]);
  expect(m.manifest.application[0].service).toEqual([{ $: {
    'android:name': 'androidx.work.impl.foreground.SystemForegroundService',
    'android:foregroundServiceType': 'dataSync',
    'tools:node': 'merge',
  } }]);
  expect(m.manifest.application[0].$['android:usesCleartextTraffic']).toBe('true');
});

test('foregroundService: false (Lite) only allows cleartext traffic', () => {
  const m = forceCleartextTraffic(manifest());
  expect(m.manifest['uses-permission']).toEqual([]);
  expect(m.manifest.application[0].service).toBeUndefined();
  expect(m.manifest.application[0].$['android:usesCleartextTraffic']).toBe('true');
});
