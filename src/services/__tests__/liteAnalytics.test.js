jest.mock('expo-secure-store', () => {
  const data = {};
  return {
    __data: data,
    getItemAsync: jest.fn(async (k) => (k in data ? data[k] : null)),
    setItemAsync: jest.fn(async (k, v) => { data[k] = v; }),
  };
});
jest.mock('../appFlavor', () => ({ isLiteApp: jest.fn() }));

const { isLiteApp } = require('../appFlavor');
const SecureStore = require('expo-secure-store');
import {
  logLiteEvent, logFirstBackupComplete, cleanParams, __setSinkForTests,
  EV_PAYWALL_VIEW, EV_FIRST_BACKUP_COMPLETE,
} from '../liteAnalytics';

const sink = jest.fn(async () => {});
beforeEach(() => {
  sink.mockClear();
  __setSinkForTests(sink);
  Object.keys(SecureStore.__data).forEach((k) => delete SecureStore.__data[k]);
});

test('paid app logs nothing', async () => {
  isLiteApp.mockReturnValue(false);
  expect(await logLiteEvent(EV_PAYWALL_VIEW, { feature: 'map' })).toBe(false);
  expect(await logFirstBackupComplete(3)).toBe(false);
  expect(sink).not.toHaveBeenCalled();
});

test('lite app logs with cleaned params', async () => {
  isLiteApp.mockReturnValue(true);
  expect(await logLiteEvent(EV_PAYWALL_VIEW, { feature: 'map', price: null, n: 2 })).toBe(true);
  expect(sink).toHaveBeenCalledWith('paywall_view', { feature: 'map', n: 2 });
});

test('first_backup_complete is logged once, only after an upload', async () => {
  isLiteApp.mockReturnValue(true);
  expect(await logFirstBackupComplete(0)).toBe(false);
  expect(await logFirstBackupComplete(4)).toBe(true);
  expect(await logFirstBackupComplete(9)).toBe(false);
  expect(sink).toHaveBeenCalledTimes(1);
  expect(sink).toHaveBeenCalledWith(EV_FIRST_BACKUP_COMPLETE, { uploaded: 4 });
});

test('a failing sink never throws', async () => {
  isLiteApp.mockReturnValue(true);
  __setSinkForTests(async () => { throw new Error('no firebase'); });
  expect(await logLiteEvent('x', {})).toBe(false);
});

test('cleanParams stringifies non-numbers', () => {
  expect(cleanParams({ a: 'x', b: 1, c: undefined, d: '', e: true })).toEqual({ a: 'x', b: 1, e: 'true' });
});
