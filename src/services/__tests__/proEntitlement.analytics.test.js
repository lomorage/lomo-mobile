// The app-wide entitlement reports pro_unlock_success (product_id, price) once per purchase.
jest.mock('expo-secure-store', () => {
  const data = {};
  return {
    getItemAsync: jest.fn(async (k) => (k in data ? data[k] : null)),
    setItemAsync: jest.fn(async (k, v) => { data[k] = v; }),
  };
});
jest.mock('../appFlavor', () => ({ isLiteApp: jest.fn(() => true) }));
jest.mock('../liteAnalytics', () => ({
  EV_PRO_UNLOCK_SUCCESS: 'pro_unlock_success',
  logLiteEvent: jest.fn(async () => true),
}));
jest.mock('expo-iap', () => ({
  initConnection: jest.fn(async () => true),
  purchaseUpdatedListener: jest.fn(() => ({ remove: jest.fn() })),
  purchaseErrorListener: jest.fn(() => ({ remove: jest.fn() })),
  fetchProducts: jest.fn(async () => [{ id: 'pro_unlock', displayPrice: '$4.99', title: 'Pro' }]),
  requestPurchase: jest.fn(async () => {}),
  getAvailablePurchases: jest.fn(async () => []),
  finishTransaction: jest.fn(async () => {}),
}));

const { logLiteEvent } = require('../liteAnalytics');
const { getProEntitlement, PRO_PRODUCT_ID } = require('../proEntitlement');

test('lite app: a completed purchase logs pro_unlock_success once with product_id and price', async () => {
  const e = getProEntitlement();
  await e.init();
  const purchase = { productId: PRO_PRODUCT_ID, purchaseState: 'purchased', isAcknowledgedAndroid: false };
  await e.handlePurchase(purchase);
  await e.handlePurchase({ ...purchase, isAcknowledgedAndroid: true });
  expect(e.isPro).toBe(true);
  expect(logLiteEvent).toHaveBeenCalledTimes(1);
  expect(logLiteEvent).toHaveBeenCalledWith('pro_unlock_success', { product_id: 'pro_unlock', price: '$4.99' });
});
