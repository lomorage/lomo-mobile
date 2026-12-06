// Pure rule behind useProGate (unit-tested).
// paid app: entries hidden in its own Lite mode, never locked.
// lite app: entries always shown, locked until Pro (liteMode there means "not Pro").
export function proEntryState({ liteMode, isLiteApp }) {
  if (isLiteApp) return { showEntry: true, locked: !!liteMode };
  return { showEntry: !liteMode, locked: false };
}

// Features listed on the paywall, in the order shown.
export const PRO_FEATURES = [
  { key: 'search', title: 'Smart search', detail: 'Find photos by what is in them, on your phone.' },
  { key: 'map', title: 'Photo Map', detail: 'Browse your photos by where they were taken.' },
  { key: 'faces', title: 'People', detail: 'Face albums for family and friends, built on your device.' },
  { key: 'ocr', title: 'Text in photos', detail: 'Pull text out of receipts, notes and screenshots.' },
  { key: 'duplicates', title: 'Duplicate cleanup', detail: 'Find and remove similar shots and bursts.' },
];
