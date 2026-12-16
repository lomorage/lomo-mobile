jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn() }));
jest.mock('../appFlavor', () => ({ isLiteApp: jest.fn() }));

const SecureStore = require('expo-secure-store');
const { isLiteApp } = require('../appFlavor');
import { isAiAllowed, isLiteMode } from '../liteMode';

const store = (values) => SecureStore.getItemAsync.mockImplementation(async (key) => values[key] ?? null);

describe('Lomorage Lite app', () => {
  beforeEach(() => isLiteApp.mockReturnValue(true));

  test.each([
    [{}, true],
    [{ lomorage_lite_pro_unlocked: 'false' }, true],
    [{ lomorage_lite_pro_unlocked: 'true' }, false],
    // the paid app's switch means nothing here
    [{ lomorage_lite_mode: 'false' }, true],
    [{ lomorage_lite_mode: 'true', lomorage_lite_pro_unlocked: 'true' }, false],
  ])('isLiteMode with %j -> %s', async (values, expected) => {
    store(values);
    await expect(isLiteMode()).resolves.toBe(expected);
  });

  test('AI only runs with Pro, and still honours the AI switch', async () => {
    store({});
    await expect(isAiAllowed()).resolves.toBe(false);
    store({ lomorage_lite_pro_unlocked: 'true' });
    await expect(isAiAllowed()).resolves.toBe(true);
    store({ lomorage_lite_pro_unlocked: 'true', lomorage_ai_enabled: 'false' });
    await expect(isAiAllowed()).resolves.toBe(false);
  });
});

describe('paid app', () => {
  beforeEach(() => isLiteApp.mockReturnValue(false));

  test('ignores the Pro cache and follows its own switch', async () => {
    store({ lomorage_lite_pro_unlocked: 'false' });
    await expect(isLiteMode()).resolves.toBe(false);
    await expect(isAiAllowed()).resolves.toBe(true);
    store({ lomorage_lite_mode: 'true', lomorage_lite_pro_unlocked: 'true' });
    await expect(isLiteMode()).resolves.toBe(true);
  });
});
