import { DeviceEventEmitter } from 'react-native';
import AssetDBService from '../AssetDBService';
import AuthService from '../AuthService';
import MediaService from '../MediaService';
import SyncService from '../SyncService';
import RemoteDeleteQueue, { RETRY_DELAYS_MS } from '../RemoteDeleteQueue';

jest.mock('../AssetDBService', () => ({
  init: jest.fn(async () => {}),
  addPendingRemoteDelete: jest.fn(async () => true),
  getPendingRemoteDeletes: jest.fn(async () => []),
  removePendingRemoteDeletes: jest.fn(async () => {}),
}));
jest.mock('../AuthService', () => ({
  getAccountId: jest.fn(() => 'srv|id:2'),
  getServerUrl: jest.fn(() => 'http://nas:8000'),
  getToken: jest.fn(() => 'tok'),
  getSession: jest.fn(() => 1),
}));
jest.mock('../MediaService', () => ({ deleteRemoteAssets: jest.fn() }));
jest.mock('../SyncService', () => ({
  removeRemoteAsset: jest.fn(async () => {}),
  fetchRemoteOverview: jest.fn(async () => {}),
}));

// The queue as the database holds it: enqueue adds, a confirmed delete removes.
let queued;
beforeEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
  RemoteDeleteQueue._clearRetry();
  queued = [];
  AssetDBService.addPendingRemoteDelete.mockImplementation(async (hash) => { queued.push(hash); return true; });
  AssetDBService.getPendingRemoteDeletes.mockImplementation(async () => queued.map(hash => ({ hash })));
  AssetDBService.removePendingRemoteDeletes.mockImplementation(async (hashes) => {
    queued = queued.filter(h => !hashes.includes(h));
  });
});

test('enqueue returns before the server answers, then the delete is sent and confirmed', async () => {
  let answer;
  MediaService.deleteRemoteAssets.mockReturnValue(new Promise(resolve => { answer = resolve; }));
  await expect(RemoteDeleteQueue.enqueue('h1')).resolves.toBe(true);
  expect(AssetDBService.addPendingRemoteDelete).toHaveBeenCalledWith('h1', 'srv|id:2');
  expect(queued).toEqual(['h1']);

  answer({ failed: [], reasons: [] });
  await RemoteDeleteQueue.flush();
  expect(MediaService.deleteRemoteAssets).toHaveBeenCalledWith([{ idOrHash: 'h1', isHash: true }]);
  expect(queued).toEqual([]);
  expect(SyncService.removeRemoteAsset).toHaveBeenCalledWith('h1');
});

test('a refused delete leaves the queue, the user is told, and the listing brings the photo back', async () => {
  queued = ['h1', 'h2'];
  MediaService.deleteRemoteAssets.mockResolvedValue({ failed: ['H2'], reasons: ['file in use'] });
  const told = jest.fn();
  const sub = DeviceEventEmitter.addListener('remoteDeleteRefused', told);
  await RemoteDeleteQueue.flush();
  sub.remove();
  expect(queued).toEqual([]);
  expect(SyncService.removeRemoteAsset).toHaveBeenCalledWith('h1');
  expect(SyncService.removeRemoteAsset).not.toHaveBeenCalledWith('h2');
  expect(told).toHaveBeenCalledWith({ count: 1, reason: 'file in use' });
  expect(SyncService.fetchRemoteOverview).toHaveBeenCalled();
});

test('no answer from the server: the deletes stay queued and are retried later', async () => {
  jest.useFakeTimers();
  queued = ['h1'];
  MediaService.deleteRemoteAssets.mockRejectedValueOnce(new Error('Network Error'));
  await RemoteDeleteQueue.flush();
  expect(queued).toEqual(['h1']);

  MediaService.deleteRemoteAssets.mockResolvedValueOnce({ failed: [], reasons: [] });
  jest.advanceTimersByTime(RETRY_DELAYS_MS[0]);
  await RemoteDeleteQueue._running;
  expect(MediaService.deleteRemoteAssets).toHaveBeenCalledTimes(2);
  expect(queued).toEqual([]);
});

test('signed out: nothing is queued or sent', async () => {
  AuthService.getAccountId.mockReturnValueOnce(null);
  await expect(RemoteDeleteQueue.enqueue('h1')).resolves.toBe(false);
  AuthService.getAccountId.mockReturnValueOnce(null);
  queued = ['h1'];
  await RemoteDeleteQueue.flush();
  expect(MediaService.deleteRemoteAssets).not.toHaveBeenCalled();
});

test('only the signed-in account\'s deletes are read', async () => {
  await RemoteDeleteQueue.flush();
  expect(AssetDBService.getPendingRemoteDeletes).toHaveBeenCalledWith('srv|id:2');
});
