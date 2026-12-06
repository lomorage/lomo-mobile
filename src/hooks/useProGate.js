import { useCallback } from 'react';
import { useSettings } from '../context/SettingsContext';
import { proEntryState } from '../services/proGate';

// Pro entry points (search, map, people, text extraction, duplicates, AI settings).
// - showEntry: whether to render the entry at all. The paid app keeps hiding them in its
//   own Lite mode; the Lite app always shows them so they can lead to the paywall.
// - locked: whether tapping should open the paywall instead.
// - open(feature, action): runs action, or opens the paywall when locked.
// navigation: the screen's navigation prop (screens here get it as a prop).
export default function useProGate(navigation) {
  const { liteMode, isLiteApp } = useSettings();
  const { showEntry, locked } = proEntryState({ liteMode, isLiteApp });
  const open = useCallback((feature, action) => {
    if (locked) {
      navigation.navigate('Paywall', { feature });
      return;
    }
    action?.();
  }, [locked, navigation]);
  return { showEntry, locked, open };
}
