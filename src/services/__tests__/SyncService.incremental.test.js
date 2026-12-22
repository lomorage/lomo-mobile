import SyncService from '../SyncService';
import axios from 'axios';
import AssetDBService from '../AssetDBService';

jest.mock('../MediaService', () => ({
  calculateHash: jest.fn(uri => Promise.resolve(`hash_${uri.split('/').pop()}`)),
  getAssetInfo: jest.fn(() => Promise.resolve(null)),
}));

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///mock/doc/dir/',
  getInfoAsync: jest.fn().mockResolvedValue({ exists: false }),
  makeDirectoryAsync: jest.fn().mockResolvedValue(),
  writeAsStringAsync: jest.fn().mockResolvedValue(),
  readAsStringAsync: jest.fn().mockResolvedValue('{}'),
}));

let mockSession = 0;
jest.mock('../AuthService', () => ({
  getServerUrl: () => 'http://localhost:8000',
  getToken: () => 'test-token',
  getSession: () => mockSession,
  getAccountId: () => null,
}));

jest.mock('expo-crypto', () => ({
  digestStringAsync: jest.fn((algo, str) => Promise.resolve(`digest_${str}`)),
  CryptoDigestAlgorithm: { SHA1: 'SHA-1' },
}));

jest.mock('../AssetDBService', () => ({
  init: jest.fn().mockResolvedValue(),
  syncRemoteAssets: jest.fn().mockResolvedValue(),
  getPendingRemoteDeleteHashes: jest.fn().mockResolvedValue(new Set()),
  syncUploadedStatus: jest.fn().mockResolvedValue(),
  insertRemoteAssets: jest.fn().mockResolvedValue(),
  getRemoteAssetsWithoutGeo: jest.fn().mockResolvedValue([]),
  getLocalAssetsWithoutGeo: jest.fn().mockResolvedValue([]),
  updateAssetsGeo: jest.fn().mockResolvedValue(),
  markAssetsGeoProcessed: jest.fn().mockResolvedValue(),
  getRemoteAssets: jest.fn().mockResolvedValue([]),
  getRemoteAssetsCount: jest.fn().mockResolvedValue(0),
  updateRemoteAssetFilenames: jest.fn().mockResolvedValue(),
  getLocalHashesMap: jest.fn().mockResolvedValue({}),
  updateAssetHash: jest.fn().mockResolvedValue(),
  repairRemoteAssetTimestamps: jest.fn().mockResolvedValue(),
}));

jest.mock('axios');

describe('SyncService Incremental Remote Sync', () => {
  beforeEach(() => {
    // Reset trees
    SyncService.localTree = new (SyncService.localTree.constructor)();
    SyncService.remoteTree = new (SyncService.remoteTree.constructor)();
    SyncService.localHashCache = {};
    SyncService.isSyncing = false;
    SyncService._remoteTreeLoadedFromDisk = false;
    SyncService._overviewRunning = null;
    SyncService._overviewQueued = null;
    mockSession = 0;
    jest.clearAllMocks();
  });

  describe('signing out or switching account during a listing', () => {
    const monthLevel = { Hash: 'root', Years: [{ Year: 2024, Hash: 'y', Months: [{ Month: 2, Hash: 'm' }] }] };
    const month = { Days: [{ Day: 1, Hash: 'd', Assets: [{ Hash: 'hA', Name: 'a.jpg', OrigName: 'IMG_A.jpg', Date: '2024-02-01 12:00:00' }] }] };

    test("drops the old account's listing instead of writing it to the cache", async () => {
      const before = SyncService.remoteTree;
      axios.get.mockImplementation(async (url) => {
        if (url.endsWith('/assets/merkletree')) return { data: monthLevel };
        mockSession = 1; // signed in again while this month was on its way
        return { data: month };
      });

      const result = await SyncService.fetchRemoteOverview();

      expect(result).toBeNull();
      expect(SyncService.remoteTree).toBe(before);
      expect(AssetDBService.syncRemoteAssets).not.toHaveBeenCalled();
    });

    test('keeps no names in the cached tree while the account is not known', async () => {
      axios.get.mockImplementation(async (url) => ({ data: url.endsWith('/assets/merkletree') ? monthLevel : month }));

      const result = await SyncService.fetchRemoteOverview();

      expect(result.getNodeByHash('ha').origName).toBeNull();
    });

    test('rows rebuilt from the cached tree follow the same rule', async () => {
      SyncService.remoteTree.addAsset(2024, 2, 1, 'hb', 'b.jpg', new Date('2024-02-01T12:00:00Z'), 'IMG_B.jpg');
      AssetDBService.getRemoteAssetsCount.mockResolvedValue(0);

      await SyncService._migrateAndHealRemoteAssets();

      expect(AssetDBService.syncRemoteAssets).toHaveBeenCalledWith(expect.any(Array),
        expect.objectContaining({ withNames: false }));
    });

    test('writes the listing, without names while the account is not known', async () => {
      axios.get.mockImplementation(async (url) => ({ data: url.endsWith('/assets/merkletree') ? monthLevel : month }));

      await SyncService.fetchRemoteOverview();

      expect(AssetDBService.syncRemoteAssets).toHaveBeenCalledWith(expect.any(Array),
        expect.objectContaining({ withNames: false }));
      const { isCurrent } = AssetDBService.syncRemoteAssets.mock.calls[0][1];
      expect(isCurrent()).toBe(true);
      mockSession = 1;
      expect(isCurrent()).toBe(false);
    });
  });

  test('fetchRemoteMonthLevel performs GET call with auth header', async () => {
    axios.get.mockResolvedValue({ data: { Hash: 'root_hash', Years: [] } });

    const result = await SyncService.fetchRemoteMonthLevel();

    expect(axios.get).toHaveBeenCalledWith('http://localhost:8000/assets/merkletree', {
      headers: { Authorization: 'token=test-token' },
      timeout: 30000,
      skipAutoProbe: true,
      priority: 4,
      groupId: 'SyncService',
    });
    expect(result).toEqual({ Hash: 'root_hash', Years: [] });
  });

  test('fetchRemoteOverview skips full fetch if root hash is unchanged', async () => {
    // Set cached remote tree hash
    SyncService.remoteTree.hash = 'root_hash';

    // Mock month-level response with same root hash
    axios.get.mockResolvedValue({ data: { Hash: 'root_hash', Years: [] } });

    const result = await SyncService.fetchRemoteOverview();

    // axios.get should only be called once (for month-level overview)
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(result).toBe(SyncService.remoteTree);
  });

  test('fetchRemoteOverview only fetches changed months and reuses cached subtrees', async () => {
    // 1. Build initial cached remote tree: Year 2024, Month 1 (Jan) with hash 'hash_jan', Month 2 (Feb) with hash 'hash_feb'
    const cachedTree = SyncService.remoteTree;
    cachedTree.addAsset(2024, 1, 1, 'h1', '1', new Date('2024-01-01T12:00:00Z'));
    cachedTree.addAsset(2024, 2, 1, 'h2', '2', new Date('2024-02-01T12:00:00Z'));
    cachedTree.hash = 'old_root_hash';
    // Set hashes for month nodes manually
    cachedTree.getChild(2024).getChild(1).hash = 'hash_jan';
    cachedTree.getChild(2024).getChild(2).hash = 'hash_feb';

    // 2. Mock new month-level data: Month 1 is unchanged ('hash_jan'), Month 2 is changed ('hash_feb_new')
    const monthLevelData = {
      Hash: 'new_root_hash',
      Years: [
        {
          Year: 2024,
          Hash: 'year_hash',
          Months: [
            { Month: 1, Hash: 'hash_jan' },
            { Month: 2, Hash: 'hash_feb_new' }
          ]
        }
      ]
    };

    // Mock month data for changed month (Month 2)
    const month2DetailData = {
      Days: [
        {
          Day: 1,
          Hash: 'day_hash_new',
          Assets: [
            { Hash: 'h2_new', Name: '2_new', Date: '2024-02-01 12:00:00' }
          ]
        }
      ]
    };

    axios.get.mockImplementation((url) => {
      if (url.endsWith('/assets/merkletree')) {
        return Promise.resolve({ data: monthLevelData });
      }
      if (url.includes('/assets/merkletree/2024/2')) {
        return Promise.resolve({ data: month2DetailData });
      }
      return Promise.reject(new Error('Unexpected URL'));
    });

    const result = await SyncService.fetchRemoteOverview();

    // Verify:
    // - Month 1 (Jan) reused cached subtree: asset 'h1' should still be there
    expect(result.getNodeByHash('h1')).toBeDefined();
    // - Month 2 (Feb) updated to new asset 'h2_new'
    expect(result.getNodeByHash('h2_new')).toBeDefined();
    // - Old asset 'h2' is not in the new tree (since Feb was completely refetched and h2 is not in month2DetailData)
    expect(result.getNodeByHash('h2')).toBeUndefined();

    // Verify AssetDBService interaction
    expect(AssetDBService.init).toHaveBeenCalled();
    expect(AssetDBService.syncRemoteAssets).toHaveBeenCalled();

    // Verify only changed month detail was fetched
    expect(axios.get).toHaveBeenCalledTimes(2); // 1 overview + 1 month-level fetch
  });

  test('fetchRemoteOverview falls back to cache on month fetch error', async () => {
    // 1. Build initial cached remote tree: Year 2024, Month 1 (Jan) with hash 'hash_jan'
    const cachedTree = SyncService.remoteTree;
    cachedTree.addAsset(2024, 1, 1, 'h1', '1', new Date('2024-01-01T12:00:00Z'));
    cachedTree.hash = 'old_root_hash';
    cachedTree.getChild(2024).getChild(1).hash = 'hash_jan';

    // 2. Mock month-level data: Month 1 is changed ('hash_jan_new')
    const monthLevelData = {
      Hash: 'new_root_hash',
      Years: [
        {
          Year: 2024,
          Hash: 'year_hash',
          Months: [
            { Month: 1, Hash: 'hash_jan_new' }
          ]
        }
      ]
    };

    axios.get.mockImplementation((url) => {
      if (url.endsWith('/assets/merkletree')) {
        return Promise.resolve({ data: monthLevelData });
      }
      if (url.includes('/assets/merkletree/2024/1')) {
        return Promise.reject(new Error('Network error on month fetch'));
      }
      return Promise.reject(new Error('Unexpected URL'));
    });

    const result = await SyncService.fetchRemoteOverview();

    // Verify that we fell back to the cached Jan data (h1) because of the fetch failure
    expect(result.getNodeByHash('h1')).toBeDefined();
  });

  test('fetchRemoteOverview reads the on-disk tree cache once per session, not on every call', async () => {
    // Regression test: the constructor always gives remoteTree a real (empty)
    // AssetMerkleRoot object, so a naive `if (!this.remoteTree)` guard is
    // never true and the on-disk cache never gets read -- every launch
    // treated the tree as empty and force-resynced every month, even when
    // nothing had actually changed server-side.
    //
    // getInfoAsync is also used on the save path (ensureCacheDir/saveRemoteTree),
    // so isolate the load-specific call by its argument: only loadRemoteTree
    // asks about the exact remote_tree_v2.json file path.
    const FileSystem = require('expo-file-system/legacy');
    axios.get.mockResolvedValue({ data: { Hash: 'root_hash', Years: [] } });
    const loadCallCount = () => FileSystem.getInfoAsync.mock.calls.filter(
      call => typeof call[0] === 'string' && call[0].endsWith('remote_tree_v2.json')
    ).length;

    expect(loadCallCount()).toBe(0);

    await SyncService.fetchRemoteOverview();
    expect(loadCallCount()).toBe(1);

    await SyncService.fetchRemoteOverview();
    // Still 1 -- the second call must not re-attempt the disk read.
    expect(loadCallCount()).toBe(1);
  });

  test('_migrateAndHealRemoteAssets triggers bulk migration from JSON if SQLite remote count is 0', async () => {
    // 1. Mock remoteTree loaded from JSON
    const cachedTree = SyncService.remoteTree;
    cachedTree.addAsset(2024, 1, 1, 'h1', '1.jpg', new Date('2024-01-01T12:00:00Z'));
    
    // Mock getRemoteAssetsCount to return 0
    AssetDBService.getRemoteAssetsCount.mockResolvedValue(0);
    
    // Mock DeviceEventEmitter listener to catch the emission
    const mockEmit = jest.fn();
    const { DeviceEventEmitter } = require('react-native');
    const originalEmit = DeviceEventEmitter.emit;
    DeviceEventEmitter.emit = mockEmit;

    try {
      await SyncService._migrateAndHealRemoteAssets();

      // Verify that it initialized the DB
      expect(AssetDBService.init).toHaveBeenCalled();
      // Verify that it checked the remote count
      expect(AssetDBService.getRemoteAssetsCount).toHaveBeenCalled();
      // Verify that it bulk inserted remote assets from tree into SQLite
      expect(AssetDBService.syncRemoteAssets).toHaveBeenCalled();
      expect(AssetDBService.syncRemoteAssets.mock.calls[0][0].length).toBe(1);
      // Verify that it emitted the update event
      expect(mockEmit).toHaveBeenCalledWith('remoteAssetsUpdated');
    } finally {
      // Restore DeviceEventEmitter
      DeviceEventEmitter.emit = originalEmit;
    }
  });

  // Two fetches at once would both write the remote rows, so calls are serialized.
  // A call arriving mid-flight can't just ride along on the running one either: it may
  // be waiting on changes that fetch started too early to see (AutoBackupManager calls
  // it right after an upload finishes), so it gets one more run afterwards.
  describe('fetchRemoteOverview overlapping calls', () => {
    // Lets a test hold a fetch open and decide when it finishes.
    let pending;
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    beforeEach(() => {
      pending = [];
      jest.spyOn(SyncService, '_fetchRemoteOverviewNow').mockImplementation(
        () => new Promise((resolve, reject) => pending.push({ resolve, reject }))
      );
    });

    afterEach(() => {
      SyncService._fetchRemoteOverviewNow.mockRestore();
    });

    const runCount = () => SyncService._fetchRemoteOverviewNow.mock.calls.length;

    test('a call made while one is running waits, then runs once more', async () => {
      const first = SyncService.fetchRemoteOverview();
      const second = SyncService.fetchRemoteOverview();

      // Still just the one fetch in flight -- the second did not start concurrently.
      expect(runCount()).toBe(1);

      pending[0].resolve('tree-1');
      await expect(first).resolves.toBe('tree-1');
      await flush();

      // Only now does the queued call go out, and it gets its own fresh result.
      expect(runCount()).toBe(2);
      pending[1].resolve('tree-2');
      await expect(second).resolves.toBe('tree-2');
      expect(runCount()).toBe(2);
    });

    test('every call made during a run shares that one extra run', async () => {
      const first = SyncService.fetchRemoteOverview();
      const a = SyncService.fetchRemoteOverview();
      const b = SyncService.fetchRemoteOverview();
      const c = SyncService.fetchRemoteOverview();

      expect(a).toBe(b);
      expect(b).toBe(c);
      expect(runCount()).toBe(1);

      pending[0].resolve('tree-1');
      await flush();
      expect(runCount()).toBe(2);

      pending[1].resolve('tree-2');
      await expect(Promise.all([first, a, b, c])).resolves.toEqual([
        'tree-1', 'tree-2', 'tree-2', 'tree-2',
      ]);
      expect(runCount()).toBe(2);
    });

    test('a run that fails still lets the queued call through, and later calls start clean', async () => {
      const first = SyncService.fetchRemoteOverview();
      const second = SyncService.fetchRemoteOverview();

      pending[0].reject(new Error('server unreachable'));
      await expect(first).rejects.toThrow('server unreachable');
      await flush();

      expect(runCount()).toBe(2);
      pending[1].resolve('tree-2');
      await expect(second).resolves.toBe('tree-2');

      // Nothing is left latched: a call once the queue has drained fetches immediately.
      const third = SyncService.fetchRemoteOverview();
      expect(runCount()).toBe(3);
      pending[2].resolve('tree-3');
      await expect(third).resolves.toBe('tree-3');
    });

    test('calls made back to back, with nothing in flight, each fetch', async () => {
      const first = SyncService.fetchRemoteOverview();
      pending[0].resolve('tree-1');
      await first;

      const second = SyncService.fetchRemoteOverview();
      expect(runCount()).toBe(2);
      pending[1].resolve('tree-2');
      await expect(second).resolves.toBe('tree-2');
    });
  });

  test('_migrateAndHealRemoteAssets heals NULL filename remote assets in SQLite', async () => {
    // 1. Mock remoteTree loaded from JSON
    const cachedTree = SyncService.remoteTree;
    cachedTree.addAsset(2024, 1, 1, 'h_legacy', 'legacy_pic.jpg', new Date('2024-01-01T12:00:00Z'));
    
    // Mock getRemoteAssetsCount to return 1 (already migrated)
    AssetDBService.getRemoteAssetsCount.mockResolvedValue(1);
    
    // Mock SQLite db object with legacy null rows
    const mockDb = {
      getAllAsync: jest.fn().mockResolvedValue([
        { id: 'h_legacy', hash: 'h_legacy' }
      ])
    };
    AssetDBService.db = mockDb;

    const mockEmit = jest.fn();
    const { DeviceEventEmitter } = require('react-native');
    const originalEmit = DeviceEventEmitter.emit;
    DeviceEventEmitter.emit = mockEmit;

    try {
      await SyncService._migrateAndHealRemoteAssets();

      // Verify it ran the check query for null filenames
      expect(mockDb.getAllAsync).toHaveBeenCalledWith(
        'SELECT id, hash FROM MediaAsset WHERE isLocal = 0 AND filename IS NULL'
      );
      // Verify it healed the filename by updating SQLite
      expect(AssetDBService.updateRemoteAssetFilenames).toHaveBeenCalledWith([
        { hash: 'h_legacy', filename: 'legacy_pic.jpg', mediaType: 'photo' }
      ]);
      expect(mockEmit).toHaveBeenCalledWith('remoteAssetsUpdated');
    } finally {
      DeviceEventEmitter.emit = originalEmit;
      AssetDBService.db = null;
    }
  });
});

describe('photos deleted from the backup, not yet confirmed by the server', () => {
  test('are left out of the rows written from the listing', async () => {
    const AssetDBService = require('../AssetDBService');
    const SyncService = require('../SyncService').default;
    const tree = { assetsMap: new Map([['a', { hash: 'a' }], ['b', { hash: 'b' }]]) };
    AssetDBService.getPendingRemoteDeleteHashes.mockResolvedValueOnce(new Set(['b']));
    await expect(SyncService._remoteRowsToKeep(tree)).resolves.toEqual([{ hash: 'a' }]);
  });
});
