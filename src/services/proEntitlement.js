import * as SecureStore from 'expo-secure-store';

// Lomorage Lite's one-time Pro unlock, modeled on Screen Translator Lite
// (screen_translate lib/lite/pro_entitlement.dart):
// - One non-consumable Play product, `pro_unlock`. Its price comes from Play, never hard-coded.
// - A purchase or restore grants Pro and is cached in SecureStore, so Pro works offline,
//   right at launch and in background tasks (liteMode.js reads the cache, not Play).
// - Every purchased product that isn't acknowledged yet is acknowledged
//   (unacknowledged purchases are refunded by Play after 3 days).
// - At start Play is asked which purchases are owned: a missing grant is restored without a
//   tap. Pro is only revoked after EMPTY_QUERIES_BEFORE_REVOKE successful answers in a row
//   without it (refund/revoke); offline, billing unavailable, errors or one empty answer
//   (signed-out Play Store, fresh install not synced yet) keep the cached state.
// - A pending purchase (e.g. cash payment) grants nothing until Play reports it purchased.
export const PRO_PRODUCT_ID = 'pro_unlock';
export const PRO_UNLOCKED_KEY = 'lomorage_lite_pro_unlocked';
export const PRO_EMPTY_QUERIES_KEY = 'lomorage_lite_pro_empty_queries';
export const EMPTY_QUERIES_BEFORE_REVOKE = 2;

export async function isProUnlocked(storage = SecureStore) {
  try {
    return (await storage.getItemAsync(PRO_UNLOCKED_KEY)) === 'true';
  } catch {
    return false;
  }
}

const isOwnedPro = (p) => p?.productId === PRO_PRODUCT_ID && p.purchaseState === 'purchased';

export class ProEntitlement {
  constructor({ store, storage = SecureStore, onPurchased } = {}) {
    this._store = store || null;
    // Called once per new purchase (not for restores or start-up sync): analytics.
    this._onPurchased = onPurchased || null;
    this._storage = storage;
    this._listeners = new Set();
    this._initPromise = null;
    this._subs = [];
    this.state = {
      loaded: false,
      isPro: false,
      storeAvailable: false,
      product: null, // { id, displayPrice, title }
      pending: false,
      busy: false,
      lastError: null,
    };
  }

  subscribe(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    this._listeners.forEach((l) => {
      try { l(this.state); } catch { /* a listener's error is its own */ }
    });
  }

  get isPro() {
    return this.state.isPro;
  }

  init() {
    if (!this._initPromise) this._initPromise = this._init();
    return this._initPromise;
  }

  async _init() {
    this._set({ isPro: await isProUnlocked(this._storage), loaded: true });
    if (!this._store) return;
    let available = false;
    try {
      available = !!(await this._store.connect());
    } catch (e) {
      this._set({ lastError: 'Google Play billing is not available on this device.' });
    }
    this._set({ storeAvailable: available });
    if (!available) return;
    this._subs.push(this._store.onPurchase((p) => { this.handlePurchase(p).catch(() => {}); }));
    this._subs.push(this._store.onError((e) => this.handlePurchaseError(e)));
    await this.refreshProduct();
    await this.syncWithStore();
  }

  async refreshProduct() {
    if (!this._store) return null;
    try {
      const product = await this._store.fetchProduct(PRO_PRODUCT_ID);
      this._set({ product: product || null });
      return product || null;
    } catch (e) {
      this._set({ lastError: 'Lomorage Pro is not available in Google Play yet.' });
      return null;
    }
  }

  async _grant() {
    await this._storage.setItemAsync(PRO_UNLOCKED_KEY, 'true');
    await this._storage.setItemAsync(PRO_EMPTY_QUERIES_KEY, '0');
    this._set({ isPro: true, pending: false, lastError: null });
  }

  async _revoke() {
    await this._storage.setItemAsync(PRO_UNLOCKED_KEY, 'false');
    await this._storage.setItemAsync(PRO_EMPTY_QUERIES_KEY, '0');
    this._set({ isPro: false });
  }

  async _acknowledge(purchase) {
    if (purchase.isAcknowledgedAndroid) return;
    try {
      await this._store.acknowledge(purchase);
    } catch (e) {
      this._set({ lastError: 'Purchase failed' });
    }
  }

  // Reconciles the cache with what Play says is owned. Returns
  // 'granted' | 'revoked' | 'unchanged'.
  async syncWithStore({ allowRevoke = true } = {}) {
    if (!this._store || !this.state.storeAvailable) return 'unchanged';
    const owned = await this._store.queryOwned();
    if (!owned || owned.status !== 'ok') return 'unchanged';
    const pro = owned.purchases.filter(isOwnedPro);
    if (pro.length > 0) {
      const wasPro = this.state.isPro;
      await this._grant();
      for (const p of pro) await this._acknowledge(p);
      return wasPro ? 'unchanged' : 'granted';
    }
    if (owned.purchases.some((p) => p?.productId === PRO_PRODUCT_ID && p.purchaseState === 'pending')) {
      this._set({ pending: true });
      return 'unchanged';
    }
    if (!this.state.isPro || !allowRevoke) return 'unchanged';
    const empties = (parseInt(await this._storage.getItemAsync(PRO_EMPTY_QUERIES_KEY), 10) || 0) + 1;
    if (empties >= EMPTY_QUERIES_BEFORE_REVOKE) {
      await this._revoke();
      return 'revoked';
    }
    await this._storage.setItemAsync(PRO_EMPTY_QUERIES_KEY, String(empties));
    return 'unchanged';
  }

  async handlePurchase(purchase) {
    if (purchase?.productId !== PRO_PRODUCT_ID) return;
    if (purchase.purchaseState === 'pending') {
      this._set({ pending: true, busy: false });
      return;
    }
    if (purchase.purchaseState !== 'purchased') return;
    const wasPro = this.state.isPro;
    await this._grant();
    if (!wasPro && this._onPurchased) {
      try { this._onPurchased(purchase, this.state.product); } catch { /* analytics only */ }
    }
    this._set({ busy: false });
    await this._acknowledge(purchase);
  }

  handlePurchaseError(error) {
    const cancelled = error?.code === 'user-cancelled';
    const owned = error?.code === 'already-owned';
    this._set({ busy: false, lastError: cancelled ? null : 'Purchase failed' });
    // Play says the user already owns it (e.g. bought on another phone): restore it.
    if (owned) this.restore().catch(() => {});
  }

  // Opens Play's purchase sheet. The result arrives through handlePurchase/handlePurchaseError.
  async buy() {
    if (this.state.isPro) return true;
    if (!this._store || !this.state.storeAvailable) {
      this._set({ lastError: 'Google Play billing is not available on this device.' });
      return false;
    }
    if (!this.state.product && !(await this.refreshProduct())) {
      this._set({ lastError: 'Lomorage Pro is not available in Google Play yet.' });
      return false;
    }
    this._set({ busy: true, lastError: null });
    try {
      await this._store.purchase(PRO_PRODUCT_ID);
      return true;
    } catch (e) {
      this.handlePurchaseError(e);
      return false;
    }
  }

  // Restore button: grants Pro if Play has it; never revokes.
  async restore() {
    if (!this._store || !this.state.storeAvailable) {
      this._set({ lastError: 'Google Play billing is not available on this device.' });
      return false;
    }
    this._set({ busy: true, lastError: null });
    try {
      await this.syncWithStore({ allowRevoke: false });
      return this.state.isPro;
    } finally {
      this._set({ busy: false });
    }
  }

  dispose() {
    this._subs.forEach((s) => s?.remove?.());
    this._subs = [];
  }
}

// Play Billing through expo-iap. Required lazily: the paid app doesn't link expo-iap at all
// (plugins/withLiteFlavor.js), so nothing here may load outside the lite app.
export function createExpoIapStore() {
  const iap = require('expo-iap');
  return {
    connect: () => iap.initConnection(),
    onPurchase: (fn) => iap.purchaseUpdatedListener(fn),
    onError: (fn) => iap.purchaseErrorListener(fn),
    fetchProduct: async (id) => {
      const list = await iap.fetchProducts({ skus: [id], type: 'in-app' });
      const p = (list || []).find((x) => x.id === id);
      return p ? { id: p.id, displayPrice: p.displayPrice, title: p.title } : null;
    },
    purchase: (id) => iap.requestPurchase({ request: { google: { skus: [id] } }, type: 'in-app' }),
    queryOwned: async () => {
      try {
        return { status: 'ok', purchases: (await iap.getAvailablePurchases()) || [] };
      } catch {
        return { status: 'error', purchases: [] };
      }
    },
    acknowledge: (purchase) => iap.finishTransaction({ purchase, isConsumable: false }),
  };
}

let instance = null;
// The app-wide entitlement, lite app only (null in the paid app).
export function getProEntitlement() {
  const { isLiteApp } = require('./appFlavor');
  if (!isLiteApp()) return null;
  if (!instance) {
    let store = null;
    try {
      store = createExpoIapStore();
    } catch (e) {
      console.warn('[ProEntitlement] billing unavailable:', e?.message);
    }
    const { logLiteEvent, EV_PRO_UNLOCK_SUCCESS } = require('./liteAnalytics');
    instance = new ProEntitlement({
      store,
      onPurchased: (purchase, product) => {
        logLiteEvent(EV_PRO_UNLOCK_SUCCESS, {
          product_id: purchase.productId,
          price: product?.displayPrice,
        }).catch(() => {});
      },
    });
  }
  return instance;
}
