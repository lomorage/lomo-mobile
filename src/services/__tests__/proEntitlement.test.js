import {
  ProEntitlement, PRO_PRODUCT_ID, PRO_UNLOCKED_KEY, PRO_EMPTY_QUERIES_KEY,
  EMPTY_QUERIES_BEFORE_REVOKE, isProUnlocked,
} from '../proEntitlement';

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItemAsync: jest.fn(async (k) => (k in data ? data[k] : null)),
    setItemAsync: jest.fn(async (k, v) => { data[k] = v; }),
  };
}

function fakeStore({ available = true, product = { id: PRO_PRODUCT_ID, displayPrice: '$1.99', title: 'Pro' }, owned = { status: 'ok', purchases: [] } } = {}) {
  const s = {
    owned,
    purchaseFn: null,
    errorFn: null,
    connect: jest.fn(async () => available),
    onPurchase: jest.fn((fn) => { s.purchaseFn = fn; return { remove: jest.fn() }; }),
    onError: jest.fn((fn) => { s.errorFn = fn; return { remove: jest.fn() }; }),
    fetchProduct: jest.fn(async () => product),
    purchase: jest.fn(async () => {}),
    queryOwned: jest.fn(async () => s.owned),
    acknowledge: jest.fn(async () => {}),
  };
  return s;
}

const bought = (extra = {}) => ({ productId: PRO_PRODUCT_ID, purchaseState: 'purchased', isAcknowledgedAndroid: false, ...extra });

test('no store: cached value only, buy fails cleanly', async () => {
  const e = new ProEntitlement({ store: null, storage: memoryStorage({ [PRO_UNLOCKED_KEY]: 'true' }) });
  await e.init();
  expect(e.isPro).toBe(true);
  expect(await e.buy()).toBe(true); // already Pro
  const e2 = new ProEntitlement({ store: null, storage: memoryStorage() });
  await e2.init();
  expect(await e2.buy()).toBe(false);
  expect(e2.state.lastError).toMatch(/not available/);
});

test('init loads product and restores an owned purchase without a tap, acknowledging it', async () => {
  const storage = memoryStorage();
  const store = fakeStore({ owned: { status: 'ok', purchases: [bought()] } });
  const e = new ProEntitlement({ store, storage });
  await e.init();
  expect(e.state.product.displayPrice).toBe('$1.99');
  expect(e.isPro).toBe(true);
  expect(storage.data[PRO_UNLOCKED_KEY]).toBe('true');
  expect(store.acknowledge).toHaveBeenCalledTimes(1);
  expect(await isProUnlocked(storage)).toBe(true);
});

test('already acknowledged purchases are not acknowledged again', async () => {
  const store = fakeStore({ owned: { status: 'ok', purchases: [bought({ isAcknowledgedAndroid: true })] } });
  const e = new ProEntitlement({ store, storage: memoryStorage() });
  await e.init();
  expect(e.isPro).toBe(true);
  expect(store.acknowledge).not.toHaveBeenCalled();
});

test('purchase flow: buy opens Play, purchased update grants + acknowledges + reports once', async () => {
  const onPurchased = jest.fn();
  const store = fakeStore();
  const e = new ProEntitlement({ store, storage: memoryStorage(), onPurchased });
  await e.init();
  expect(await e.buy()).toBe(true);
  expect(store.purchase).toHaveBeenCalledWith(PRO_PRODUCT_ID);
  expect(e.state.busy).toBe(true);
  await e.handlePurchase(bought());
  expect(e.isPro).toBe(true);
  expect(e.state.busy).toBe(false);
  expect(store.acknowledge).toHaveBeenCalledTimes(1);
  expect(onPurchased).toHaveBeenCalledTimes(1);
  await e.handlePurchase(bought({ isAcknowledgedAndroid: true }));
  expect(onPurchased).toHaveBeenCalledTimes(1);
});

test('pending purchase grants nothing; other products are ignored', async () => {
  const e = new ProEntitlement({ store: fakeStore(), storage: memoryStorage() });
  await e.init();
  await e.handlePurchase({ productId: PRO_PRODUCT_ID, purchaseState: 'pending' });
  expect(e.isPro).toBe(false);
  expect(e.state.pending).toBe(true);
  await e.handlePurchase({ productId: 'something_else', purchaseState: 'purchased' });
  expect(e.isPro).toBe(false);
});

test('user cancel clears busy without an error; other errors are shown', async () => {
  const e = new ProEntitlement({ store: fakeStore(), storage: memoryStorage() });
  await e.init();
  await e.buy();
  e.handlePurchaseError({ code: 'user-cancelled', message: 'cancelled' });
  expect(e.state.busy).toBe(false);
  expect(e.state.lastError).toBeNull();
  e.handlePurchaseError({ code: 'network-error', message: 'Network down' });
  expect(e.state.lastError).toBe('Purchase failed');
});

test('already-owned error restores Pro', async () => {
  const store = fakeStore();
  const e = new ProEntitlement({ store, storage: memoryStorage() });
  await e.init();
  store.owned = { status: 'ok', purchases: [bought()] };
  e.handlePurchaseError({ code: 'already-owned', message: 'owned' });
  await new Promise((r) => setImmediate(r));
  expect(e.isPro).toBe(true);
});

test('buy fails when Play has no product', async () => {
  const e = new ProEntitlement({ store: fakeStore({ product: null }), storage: memoryStorage() });
  await e.init();
  expect(await e.buy()).toBe(false);
  expect(e.state.lastError).toMatch(/not available in Google Play/);
});

test(`revokes only after ${EMPTY_QUERIES_BEFORE_REVOKE} successful empty answers in a row`, async () => {
  const storage = memoryStorage({ [PRO_UNLOCKED_KEY]: 'true' });
  const store = fakeStore();
  const e = new ProEntitlement({ store, storage });
  await e.init(); // first empty answer
  expect(e.isPro).toBe(true);
  expect(storage.data[PRO_EMPTY_QUERIES_KEY]).toBe('1');
  expect(await e.syncWithStore()).toBe('revoked');
  expect(e.isPro).toBe(false);
  expect(storage.data[PRO_UNLOCKED_KEY]).toBe('false');
});

test('errors, unavailable billing and offline never revoke', async () => {
  const storage = memoryStorage({ [PRO_UNLOCKED_KEY]: 'true' });
  const store = fakeStore({ owned: { status: 'error', purchases: [] } });
  const e = new ProEntitlement({ store, storage });
  await e.init();
  for (let i = 0; i < 5; i += 1) expect(await e.syncWithStore()).toBe('unchanged');
  expect(e.isPro).toBe(true);
  const off = new ProEntitlement({ store: fakeStore({ available: false }), storage });
  await off.init();
  expect(off.isPro).toBe(true);
  expect(await off.syncWithStore()).toBe('unchanged');
});

test('an empty answer between two good ones resets the revoke count', async () => {
  const storage = memoryStorage({ [PRO_UNLOCKED_KEY]: 'true' });
  const store = fakeStore();
  const e = new ProEntitlement({ store, storage });
  await e.init(); // empty #1
  store.owned = { status: 'ok', purchases: [bought({ isAcknowledgedAndroid: true })] };
  await e.syncWithStore();
  store.owned = { status: 'ok', purchases: [] };
  expect(await e.syncWithStore()).toBe('unchanged');
  expect(e.isPro).toBe(true);
});

test('restore grants when owned and never revokes', async () => {
  const storage = memoryStorage({ [PRO_UNLOCKED_KEY]: 'true', [PRO_EMPTY_QUERIES_KEY]: '5' });
  const store = fakeStore({ owned: { status: 'error', purchases: [] } });
  const e = new ProEntitlement({ store, storage });
  await e.init();
  store.owned = { status: 'ok', purchases: [] };
  expect(await e.restore()).toBe(true);
  expect(e.isPro).toBe(true);
  const e2 = new ProEntitlement({ store: fakeStore(), storage: memoryStorage() });
  await e2.init();
  e2._store.owned = { status: 'ok', purchases: [bought()] };
  expect(await e2.restore()).toBe(true);
  expect(e2.state.busy).toBe(false);
});

test('subscribers see state changes and can unsubscribe', async () => {
  const e = new ProEntitlement({ store: fakeStore(), storage: memoryStorage() });
  const seen = [];
  const off = e.subscribe((s) => seen.push(s.isPro));
  await e.init();
  await e.handlePurchase(bought());
  off();
  const n = seen.length;
  await e.handlePurchase(bought());
  expect(seen).toContain(true);
  expect(seen.length).toBe(n);
});
