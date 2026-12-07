import { proEntryState, PRO_FEATURES } from '../proGate';

test.each([
  // paid app: unchanged behaviour -- its own Lite mode hides entries, nothing is locked
  [{ isLiteApp: false, liteMode: false }, { showEntry: true, locked: false }],
  [{ isLiteApp: false, liteMode: true }, { showEntry: false, locked: false }],
  // Lite app: entries always shown; locked until Pro (liteMode there == not Pro)
  [{ isLiteApp: true, liteMode: true }, { showEntry: true, locked: true }],
  [{ isLiteApp: true, liteMode: false }, { showEntry: true, locked: false }],
])('proEntryState(%j) -> %j', (input, expected) => {
  expect(proEntryState(input)).toEqual(expected);
});

test('paywall lists the five Pro features and nothing about backup', () => {
  expect(PRO_FEATURES.map((f) => f.key)).toEqual(['search', 'map', 'faces', 'ocr', 'duplicates']);
});
