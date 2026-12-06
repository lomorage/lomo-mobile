import * as SecureStore from 'expo-secure-store';
import { isLiteApp } from './appFlavor';
import { PRO_UNLOCKED_KEY } from './proEntitlement';

// Lite mode: backup, free up space and viewing only -- no AI indexing, search, faces,
// map or duplicate cleanup. Kept apart from 'lomorage_ai_enabled' so turning Lite off
// restores whatever AI choice the user had.
//
// In the paid app (com.wtao.lomo) it is the user's own switch in Settings. In the Lomorage
// Lite app (com.wtao.lomo.lite) there is no switch: it is on until the one-time Pro unlock
// is bought (cached by proEntitlement.js under PRO_UNLOCKED_KEY).
export const LITE_MODE_KEY = 'lomorage_lite_mode';
export const AI_ENABLED_KEY = 'lomorage_ai_enabled';

export async function isLiteMode() {
  if (isLiteApp()) return (await SecureStore.getItemAsync(PRO_UNLOCKED_KEY)) !== 'true';
  return (await SecureStore.getItemAsync(LITE_MODE_KEY)) === 'true';
}

// Whether background AI work may run: AI switched on and not in Lite mode.
export async function isAiAllowed() {
  const [ai, lite] = await Promise.all([
    SecureStore.getItemAsync(AI_ENABLED_KEY),
    isLiteMode(),
  ]);
  return ai !== 'false' && !lite;
}
