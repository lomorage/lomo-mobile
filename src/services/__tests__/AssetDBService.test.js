import AssetDBService from '../AssetDBService';
import * as SQLite from 'expo-sqlite';

let mockDbInstance;
let mockStatementInstance;
const mockSpies = {
  execAsync: null,
  runAsync: null,
  withExclusiveTransactionAsync: null,
  withTransactionAsync: null,
  getAllAsync: null,
  getFirstAsync: null,
  prepareAsync: null,
};

jest.mock('expo-sqlite', () => {
  return {
    openDatabaseAsync: jest.fn().mockImplementation(() => {
      mockStatementInstance = {
        executeAsync: jest.fn().mockResolvedValue({}),
        executeSync: jest.fn(),
        finalizeAsync: jest.fn().mockResolvedValue({}),
      };
      mockDbInstance = {
        execAsync: jest.fn().mockResolvedValue({}),
        withExclusiveTransactionAsync: jest.fn(async (cb) => cb()),
        withTransactionAsync: jest.fn(async (cb) => cb()),
        prepareAsync: jest.fn().mockResolvedValue(mockStatementInstance),
        getAllAsync: jest.fn().mockResolvedValue([]),
        getFirstAsync: jest.fn().mockResolvedValue({ user_version: 0 }),
        runAsync: jest.fn().mockResolvedValue({}),
      };
      
      mockSpies.execAsync = mockDbInstance.execAsync;
      mockSpies.runAsync = mockDbInstance.runAsync;
      mockSpies.withExclusiveTransactionAsync = mockDbInstance.withExclusiveTransactionAsync;
      mockSpies.withTransactionAsync = mockDbInstance.withTransactionAsync;
      mockSpies.getAllAsync = mockDbInstance.getAllAsync;
      mockSpies.getFirstAsync = mockDbInstance.getFirstAsync;
      mockSpies.prepareAsync = mockDbInstance.prepareAsync;

      return Promise.resolve(mockDbInstance);
    }),
  };
});

describe('AssetDBService', () => {
  let mockDb;
  let mockStatement;

  beforeEach(async () => {
    jest.clearAllMocks();
    AssetDBService.db = null; // Reset database state
    AssetDBService.writePromise = Promise.resolve(); // Reset write queue to prevent hangs
    await AssetDBService.init();
    mockDb = mockDbInstance;
    mockStatement = mockStatementInstance;
  });

  test('init initializes database and executes table creation & migration', async () => {
    expect(SQLite.openDatabaseAsync).toHaveBeenCalledWith('lomoAssets.db');
    expect(mockSpies.execAsync).toHaveBeenCalledWith(expect.stringContaining('CREATE TABLE IF NOT EXISTS MediaAsset'));
    expect(mockSpies.execAsync).toHaveBeenCalledWith(expect.stringContaining('ALTER TABLE MediaAsset ADD COLUMN filename TEXT'));
  });

  test('an exclusive transaction\'s own connection waits for a busy database instead of failing', async () => {
    // expo-sqlite gives the task a new connection (busy timeout 0); a write in progress on the
    // main connection made its writes fail with "database is locked".
    const txn = { execAsync: jest.fn(async () => {}) };
    mockSpies.withExclusiveTransactionAsync.mockImplementation(async (cb) => cb(txn));
    const seen = [];
    await AssetDBService.db.withExclusiveTransactionAsync(async (t) => { seen.push(t); });
    expect(txn.execAsync).toHaveBeenCalledWith('PRAGMA busy_timeout = 5000;');
    expect(seen).toEqual([txn]);
  });

  test('a transaction started while another one runs waits for it instead of running alongside', async () => {
    // Two transactions at once means two connections; the second one's executeSync blocked the
    // JS thread on the first one's lock while the first one needed that thread to commit.
    const order = [];
    let releaseA;
    const aHolding = new Promise((resolve) => { releaseA = resolve; });
    mockSpies.withExclusiveTransactionAsync.mockImplementation(async (cb) => cb({ execAsync: async () => {} }));
    const a = AssetDBService.db.withExclusiveTransactionAsync(async () => {
      order.push('A-start');
      await aHolding; // A is mid-transaction (awaiting a native call) ...
      order.push('A-end');
    });
    await new Promise((r) => setTimeout(r, 0));
    // ... when unrelated code (e.g. a delete) starts B: _inLock is true right now.
    const b = AssetDBService.db.withExclusiveTransactionAsync(async () => { order.push('B'); });
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['A-start']);
    releaseA();
    await Promise.all([a, b]);
    expect(order).toEqual(['A-start', 'A-end', 'B']);
  });

  test('a failed transaction does not block the next one', async () => {
    mockSpies.withExclusiveTransactionAsync.mockImplementation(async (cb) => cb({ execAsync: async () => {} }));
    await expect(AssetDBService.db.withExclusiveTransactionAsync(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    let ran = false;
    await AssetDBService.db.withExclusiveTransactionAsync(async () => { ran = true; });
    expect(ran).toBe(true);
  });

  test('reads and writes on the shared connection are serialized in call order', async () => {
    // Regression test for a real crash: NativeDatabase.prepareAsync calls racing on the
    // native JS<->Kotlin bridge's object registry when two callers hit the connection at
    // once (a write's prepareAsync overlapping a concurrent read's). getAllAsync/
    // getFirstAsync/prepareAsync must go through the same queue as writes, not run directly.
    const order = [];
    mockSpies.getAllAsync.mockImplementation(async () => { order.push('read-start'); await Promise.resolve(); order.push('read-end'); return []; });
    mockSpies.runAsync.mockImplementation(async () => { order.push('write-start'); await Promise.resolve(); order.push('write-end'); return {}; });

    await Promise.all([
      AssetDBService.db.getAllAsync('SELECT 1'),
      AssetDBService.db.runAsync('UPDATE MediaAsset SET id = ?', ['x']),
    ]);

    // Whichever ran first, it must fully finish (start+end adjacent) before the other starts --
    // never interleaved as read-start/write-start/read-end/write-end.
    expect(order).toEqual(order[0] === 'read-start'
      ? ['read-start', 'read-end', 'write-start', 'write-end']
      : ['write-start', 'write-end', 'read-start', 'read-end']);
  });

  test('prepareAsync called from inside a transaction does not deadlock (reentrant lock)', async () => {
    mockSpies.withExclusiveTransactionAsync.mockImplementation(async (cb) => {
      // Simulate real usage: prepareAsync invoked from inside the already-locked callback.
      await AssetDBService.db.prepareAsync('SELECT 1');
      return cb();
    });

    await expect(
      AssetDBService.db.withExclusiveTransactionAsync(() => Promise.resolve('done'))
    ).resolves.toBe('done');
  });

  test('insertLocalAssets inserts local assets successfully within transaction', async () => {
    const mockAssets = [
      { id: '1', creationTime: 123456, mediaType: 'photo', location: { latitude: 12.3, longitude: 45.6 } }
    ];

    await AssetDBService.insertLocalAssets(mockAssets);

    expect(mockSpies.withExclusiveTransactionAsync).toHaveBeenCalled();
    expect(mockSpies.prepareAsync).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO MediaAsset'));
    expect(mockStatement.executeSync).toHaveBeenCalledWith(
      '1',
      1,
      12.3,
      45.6,
      123456,
      'photo',
      null
    );
    expect(mockStatement.finalizeAsync).toHaveBeenCalled();
  });

  test('syncRemoteAssets inserts remote assets with filename and mediaType', async () => {
    const mockRemoteAssets = [
      { hash: 'h1', date: new Date('2024-01-01T12:00:00Z'), tag: 'pic.jpg' },
      { hash: 'h2', date: new Date('2024-02-01T12:00:00Z'), tag: 'movie.mp4' }
    ];

    await AssetDBService.syncRemoteAssets(mockRemoteAssets);

    expect(mockSpies.withExclusiveTransactionAsync).toHaveBeenCalled();
    expect(mockSpies.prepareAsync).toHaveBeenCalledWith(expect.stringContaining('INSERT OR IGNORE INTO MediaAsset'));
    
    // First remote asset (pic.jpg -> photo)
    expect(mockStatement.executeSync).toHaveBeenNthCalledWith(
      1,
      'h1',
      'h1',
      new Date('2024-01-01T12:00:00Z').getTime(),
      'photo',
      'pic.jpg'
    );

    // Second remote asset (movie.mp4 -> video)
    expect(mockStatement.executeSync).toHaveBeenNthCalledWith(
      2,
      'h2',
      'h2',
      new Date('2024-02-01T12:00:00Z').getTime(),
      'video',
      'movie.mp4'
    );
  });

  test('getRemoteAssets queries remote assets and maps them correctly', async () => {
    mockSpies.getAllAsync.mockResolvedValue([
      { hash: 'h1', filename: 'pic.jpg', createTime: 123456, mediaType: 'photo' }
    ]);

    const result = await AssetDBService.getRemoteAssets();

    expect(mockSpies.getAllAsync).toHaveBeenCalledWith(
      expect.stringMatching(/SELECT hash, filename, (originalName|NULL AS originalName), createTime, mediaType, isFavorite, localCachePath FROM MediaAsset WHERE isLocal = 0 ORDER BY createTime DESC/)
    );
    expect(result).toEqual([
      {
        id: 'remote-h1',
        hash: 'h1',
        filename: 'pic.jpg',
        originalName: null,
        creationTime: 123456,
        mediaType: 'photo',
        isFavorite: false,
        localCachePath: undefined
      }
    ]);
  });

  test('getRemoteAssetsCount returns total count of remote assets', async () => {
    mockSpies.getFirstAsync.mockResolvedValue({ count: 42 });

    const count = await AssetDBService.getRemoteAssetsCount();

    expect(mockSpies.getFirstAsync).toHaveBeenCalledWith(
      expect.stringContaining('SELECT COUNT(*) as count FROM MediaAsset WHERE isLocal = 0')
    );
    expect(count).toBe(42);
  });

  test('updateRemoteAssetFilenames updates filenames and mediaTypes for remote assets', async () => {
    const updates = [
      { hash: 'h1', filename: 'healed.jpg', mediaType: 'photo' }
    ];

    await AssetDBService.updateRemoteAssetFilenames(updates);

    expect(mockSpies.withExclusiveTransactionAsync).toHaveBeenCalled();
    expect(mockSpies.prepareAsync).toHaveBeenCalledWith(expect.stringContaining('UPDATE MediaAsset SET filename = ?, mediaType = ? WHERE id = ?'));
    expect(mockStatement.executeSync).toHaveBeenCalledWith(
      'healed.jpg',
      'photo',
      'h1'
    );
  });

  test('ensureRemoteMirrorRowsBatch inserts mirror rows for multiple hashes in one transaction', async () => {
    await AssetDBService.ensureRemoteMirrorRowsBatch(['h1', 'h2', 'h3']);

    expect(mockSpies.withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);
    expect(mockSpies.prepareAsync).toHaveBeenCalledWith(
      expect.stringContaining('INSERT OR IGNORE INTO MediaAsset (id, hash, isLocal) VALUES (?, ?, 0)')
    );
    expect(mockStatement.executeSync).toHaveBeenCalledTimes(3);
    expect(mockStatement.executeSync).toHaveBeenNthCalledWith(1, 'h1', 'h1');
    expect(mockStatement.executeSync).toHaveBeenNthCalledWith(3, 'h3', 'h3');
    expect(mockStatement.finalizeAsync).toHaveBeenCalledTimes(1);
  });

  test('ensureRemoteMirrorRowsBatch is a no-op for an empty list', async () => {
    await AssetDBService.ensureRemoteMirrorRowsBatch([]);
    expect(mockSpies.withExclusiveTransactionAsync).not.toHaveBeenCalled();
  });

  test('saveAssetOCRBatch updates OCR text for multiple assets in one transaction', async () => {
    const updates = [
      { idOrHash: 'h1', ocr: 'hello world' },
      { idOrHash: 'h2', ocr: 'none' },
    ];

    await AssetDBService.saveAssetOCRBatch(updates);

    expect(mockSpies.withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);
    expect(mockSpies.prepareAsync).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE MediaAsset SET ocrText = ? WHERE id = ? OR hash = ?')
    );
    expect(mockStatement.executeSync).toHaveBeenCalledTimes(2);
    expect(mockStatement.executeSync).toHaveBeenNthCalledWith(1, 'hello world', 'h1', 'h1');
    expect(mockStatement.executeSync).toHaveBeenNthCalledWith(2, 'none', 'h2', 'h2');
    expect(mockStatement.finalizeAsync).toHaveBeenCalledTimes(1);
  });

  test('saveAssetOCRBatch is a no-op for an empty list', async () => {
    await AssetDBService.saveAssetOCRBatch([]);
    expect(mockSpies.withExclusiveTransactionAsync).not.toHaveBeenCalled();
  });

  test('saveAssetEmbeddingsBatch scopes to isLocal when scopeIsLocal is passed', async () => {
    const updates = [{ idOrHash: 'h1', embedding: 'EMB1', version: 0 }];

    await AssetDBService.saveAssetEmbeddingsBatch(updates, 0);

    expect(mockSpies.prepareAsync).toHaveBeenCalledWith(
      expect.stringContaining('WHERE (id = ? OR hash = ?) AND isLocal = ?')
    );
    expect(mockStatement.executeSync).toHaveBeenCalledWith('EMB1', 0, 'h1', 'h1', 0);
  });

  test('saveAssetEmbeddingsBatch omits the isLocal scope when scopeIsLocal is not passed', async () => {
    const updates = [{ idOrHash: 'h1', embedding: 'EMB1', version: 1 }];

    await AssetDBService.saveAssetEmbeddingsBatch(updates);

    expect(mockSpies.prepareAsync).toHaveBeenCalledWith(
      expect.stringContaining('WHERE (id = ? OR hash = ?)')
    );
    expect(mockSpies.prepareAsync.mock.calls[0][0]).not.toContain('isLocal');
    expect(mockStatement.executeSync).toHaveBeenCalledWith('EMB1', 1, 'h1', 'h1');
  });

  test('saveAssetPHashesBatch scopes to isLocal when scopeIsLocal is passed', async () => {
    const updates = [{ idOrHash: 'h1', phash: 'PH1' }];

    await AssetDBService.saveAssetPHashesBatch(updates, 0);

    expect(mockSpies.prepareAsync).toHaveBeenCalledWith(
      expect.stringContaining('WHERE (id = ? OR hash = ?) AND isLocal = ?')
    );
    expect(mockStatement.executeSync).toHaveBeenCalledWith('PH1', 'h1', 'h1', 0);
  });

  test('getLocalAssetsWithoutGeo returns local assets without geo details', async () => {
    mockSpies.getAllAsync.mockResolvedValue([
      { id: '1' },
      { id: '2' }
    ]);

    const result = await AssetDBService.getLocalAssetsWithoutGeo(10);

    expect(mockSpies.getAllAsync).toHaveBeenCalledWith(
      expect.stringContaining('SELECT id FROM MediaAsset WHERE isLocal = 1 AND hasGeo = 0 LIMIT ?'),
      [10]
    );
    expect(result).toEqual([{ id: '1' }, { id: '2' }]);
  });
});
