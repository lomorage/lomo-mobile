import * as SecureStore from 'expo-secure-store';
import { isLiteApp } from './appFlavor';

// Lomorage Lite funnel events (Firebase Analytics, lite app only; the paid app doesn't
// link @react-native-firebase/analytics at all, see plugins/withLiteFlavor.js).
// first_open is logged by Firebase itself. Param names follow Screen Translator Lite
// (product_id, price) plus `feature`, the Pro entry that opened the paywall.
export const EV_SERVER_CONNECT_SUCCESS = 'server_connect_success';
export const EV_FIRST_BACKUP_COMPLETE = 'first_backup_complete';
export const EV_PAYWALL_VIEW = 'paywall_view';
export const EV_PURCHASE_CLICK = 'purchase_click';
export const EV_PRO_UNLOCK_SUCCESS = 'pro_unlock_success';
export const FIRST_BACKUP_LOGGED_KEY = 'lomorage_lite_first_backup_logged';

let sink = null; // test hook

function defaultSink(name, params) {
  const { getAnalytics, logEvent } = require('@react-native-firebase/analytics');
  return logEvent(getAnalytics(), name, params);
}

// Firebase params must be strings/numbers; drop empty ones.
export function cleanParams(params = {}) {
  const out = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === '') continue;
    out[k] = typeof v === 'number' ? v : String(v);
  }
  return out;
}

export async function logLiteEvent(name, params) {
  if (!isLiteApp()) return false;
  try {
    await (sink || defaultSink)(name, cleanParams(params));
    return true;
  } catch (e) {
    console.warn('[liteAnalytics] logEvent failed:', name, e?.message);
    return false;
  }
}

// Once per install: the first backup session that uploaded something.
export async function logFirstBackupComplete(uploaded) {
  if (!isLiteApp() || !(uploaded > 0)) return false;
  try {
    if ((await SecureStore.getItemAsync(FIRST_BACKUP_LOGGED_KEY)) === 'true') return false;
    await SecureStore.setItemAsync(FIRST_BACKUP_LOGGED_KEY, 'true');
  } catch {
    return false;
  }
  return logLiteEvent(EV_FIRST_BACKUP_COMPLETE, { uploaded });
}

export function __setSinkForTests(fn) {
  sink = fn;
}
