// Which of the two Android apps this build is (see app.config.js):
// - paid: com.wtao.lomo, the existing one-time-purchase app. No billing, everything on.
// - lite: com.wtao.lomo.lite, free; AI features need the one-time `pro_unlock` purchase.
// Built with APP_FLAVOR=lite. Either signal saying lite wins, so a lite APK never runs
// with Pro unlocked for free.
export const LITE_PACKAGE = 'com.wtao.lomo.lite';

export function flavorFromConfig(expoConfig) {
  const extra = expoConfig?.extra?.appFlavor;
  const pkg = expoConfig?.android?.package;
  return extra === 'lite' || pkg === LITE_PACKAGE ? 'lite' : 'paid';
}

let cached = null;
export function getAppFlavor() {
  if (cached) return cached;
  // Required lazily: many modules import this, and expo-constants needs native modules
  // (tests that mock expo-modules-core can't load it). Unreadable config means paid,
  // which is also what the paid app is.
  try {
    cached = flavorFromConfig(require('expo-constants').default.expoConfig);
  } catch {
    return 'paid';
  }
  return cached;
}

export function isLiteApp() {
  return getAppFlavor() === 'lite';
}
