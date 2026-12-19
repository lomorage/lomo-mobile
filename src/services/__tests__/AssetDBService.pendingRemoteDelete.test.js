// Real SQL of the backup-delete queue against Node's built-in SQLite (skipped without it).
let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  DatabaseSync = null;
}

jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));

import AssetDBService from '../AssetDBService';

const describeWithSqlite = DatabaseSync ? describe : describe.skip;

describeWithSqlite('pending backup deletes (real SQLite)', () => {
  let sqlite;
  let previousDb;
  const adapter = () => ({
    runAsync: async (sql, params = []) => sqlite.prepare(sql).run(...params),
    getAllAsync: async (sql, params = []) => sqlite.prepare(sql).all(...params),
    getFirstAsync: async (sql, params = []) => sqlite.prepare(sql).get(...params),
    withExclusiveTransactionAsync: async (fn) => fn(null),
  });
  const insert = (row) => {
    const columns = Object.keys(row);
    sqlite.prepare(`INSERT INTO MediaAsset (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      .run(...columns.map((c) => row[c]));
  };
  const rows = () => sqlite.prepare('SELECT id, hash, isLocal, uploaded FROM MediaAsset ORDER BY id').all();

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`CREATE TABLE MediaAsset (id TEXT PRIMARY KEY, hash TEXT, isLocal INTEGER NOT NULL DEFAULT 0,
      uploaded INTEGER DEFAULT 0)`);
    sqlite.exec('CREATE TABLE PendingRemoteDelete (hash TEXT PRIMARY KEY, account TEXT NOT NULL, addedAt INTEGER NOT NULL)');
    previousDb = AssetDBService.db;
    AssetDBService.db = adapter();
  });
  afterEach(() => {
    AssetDBService.db = previousDb;
    sqlite.close();
  });

  test('a backed-up phone photo deleted from the backup: server row gone, phone row kept and no longer backed up', async () => {
    insert({ id: '14454', hash: 'abc', isLocal: 1, uploaded: 1 });
    insert({ id: 'abc', hash: 'abc', isLocal: 0 });
    insert({ id: 'other', hash: 'other', isLocal: 0 });
    await AssetDBService.addPendingRemoteDelete('ABC', 'srv|id:2');
    expect(rows()).toEqual([
      { id: '14454', hash: 'abc', isLocal: 1, uploaded: 0 },
      { id: 'other', hash: 'other', isLocal: 0, uploaded: 0 },
    ]);
    expect([...await AssetDBService.getPendingRemoteDeleteHashes('srv|id:2')]).toEqual(['abc']);
  });

  test('each account sees and clears only its own deletes', async () => {
    await AssetDBService.addPendingRemoteDelete('a1', 'srv|id:2');
    await AssetDBService.addPendingRemoteDelete('b1', 'srv|id:3');
    expect((await AssetDBService.getPendingRemoteDeletes('srv|id:2')).map(r => r.hash)).toEqual(['a1']);
    await AssetDBService.removePendingRemoteDeletes(['a1', 'b1'], 'srv|id:2');
    expect((await AssetDBService.getPendingRemoteDeletes('srv|id:2'))).toEqual([]);
    expect((await AssetDBService.getPendingRemoteDeletes('srv|id:3')).map(r => r.hash)).toEqual(['b1']);
  });
});
