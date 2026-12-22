import * as SQLite from 'expo-sqlite';
import TaskSchedulerService from './TaskSchedulerService';
import * as FileSystem from 'expo-file-system/legacy';
import MetricsTracker from '../utils/MetricsTracker';
import { pinyin } from 'pinyin-pro';
import { isVideoExtension } from '../utils/mediaType';

// Busy timeout for the extra connection expo-sqlite opens for withExclusiveTransactionAsync.
export const TXN_BUSY_TIMEOUT_MS = 5000;

class AssetDBService {
  constructor() {
    this.dbName = 'lomoAssets.db';
    this.db = null;
    this.writePromise = Promise.resolve(); // Promise chain to serialize all database access
    this._inLock = false; // guards against the reentrant deadlock described in executeWrite below
    this.txnPromise = Promise.resolve(); // serializes exclusive transactions, see runTransaction
  }

  // _inLock is global, so a transaction started by unrelated code while another one holds the
  // lock (e.g. a delete while a sync chunk awaits prepareAsync) ran inline, at the same time, on
  // a second connection. Its writes then waited on the first one's lock in executeSync, on the
  // JS thread, while the first one needed that thread to reach COMMIT. Transactions therefore
  // queue among themselves before taking the lock. No transaction callback starts another
  // transaction (they only use txn/statement calls), so this queue cannot wait on itself.
  runTransaction(run) {
    const next = this.txnPromise.then(() => this.executeWrite(run));
    this.txnPromise = next.catch(() => {});
    return next;
  }

  // Promise-based mutex lock serializing every native SQLite call expo-sqlite exposes on this
  // connection -- not just writes despite the name (kept for the many existing call sites).
  // getAllAsync/getFirstAsync/prepareAsync used to run unserialized directly against the native
  // module, callable from several services (AIService, SyncService, OfflineCacheService, ...)
  // at once. That raced against writes at the JS<->native bridge's own object bookkeeping (the
  // NativeStatement "SharedObject" registry), not against SQLite itself (WAL mode already allows
  // concurrent readers there) -- observed as "NativeDatabase.prepareAsync ... 2nd argument
  // cannot be cast to NativeStatement (received Integer) ... SharedObject doesn't contain valid
  // id", i.e. two prepareAsync calls colliding on that registry.
  //
  // Reentrant calls (e.g. prepareAsync invoked from inside a withExclusiveTransactionAsync
  // callback that's already running inside this same lock) must NOT re-enqueue -- that would
  // await a promise-chain slot that can't advance until the very callback awaiting it returns,
  // deadlocking. _inLock marks "already holding the lock, run inline" for exactly that case.
  async executeWrite(callback) {
    if (this._inLock) {
      return callback();
    }
    const nextPromise = this.writePromise.then(async () => {
      this._inLock = true;
      try {
        return await callback();
      } catch (err) {
        throw err;
      } finally {
        this._inLock = false;
      }
    });
    this.writePromise = nextPromise.catch(() => {}); // Catch errors to prevent lock chain from breaking
    return nextPromise;
  }

  async init() {
    if (this.db) return;
    if (this.initPromise) return this.initPromise;
    
    this.initPromise = (async () => {
      let db = null;
      try {
        db = await SQLite.openDatabaseAsync(this.dbName);
        await db.execAsync('PRAGMA busy_timeout = 30000;');
        await db.execAsync('PRAGMA journal_mode = WAL;');

        // Serialize every native call expo-sqlite exposes on this connection through the same
        // queue -- see executeWrite's comment for why reads need this too, not just writes.
        const originalRunAsync = db.runAsync.bind(db);
        const originalExecAsync = db.execAsync.bind(db);
        const originalWithExclusiveTransactionAsync = db.withExclusiveTransactionAsync.bind(db);
        const originalWithTransactionAsync = db.withTransactionAsync.bind(db);
        const originalGetAllAsync = db.getAllAsync.bind(db);
        const originalGetFirstAsync = db.getFirstAsync.bind(db);
        const originalPrepareAsync = db.prepareAsync.bind(db);

        db.runAsync = (...args) => this.executeWrite(() => originalRunAsync(...args));
        db.execAsync = (...args) => this.executeWrite(() => originalExecAsync(...args));
        // expo-sqlite runs the task on a NEW connection, which has SQLite's default busy timeout
        // of 0: any write in progress on the main connection (e.g. an upload marking its row
        // while this transaction runs) made the transaction's own writes fail at once with
        // "database is locked". On the first backup that failed every listing write, and sync
        // told the user it could not reach the server. Give it a wait, but a shorter one than
        // the main connection's: the transaction's writes use executeSync, which waits on the
        // JS thread, so a long wait would freeze the UI. In WAL mode only another writer can
        // block it, and those writes take milliseconds.
        db.withExclusiveTransactionAsync = (task) => this.runTransaction(() => originalWithExclusiveTransactionAsync(async (txn) => {
          if (txn) await txn.execAsync(`PRAGMA busy_timeout = ${TXN_BUSY_TIMEOUT_MS};`);
          return task(txn);
        }));
        db.withTransactionAsync = (...args) => this.executeWrite(() => originalWithTransactionAsync(...args));
        db.getAllAsync = (...args) => this.executeWrite(() => originalGetAllAsync(...args));
        db.getFirstAsync = (...args) => this.executeWrite(() => originalGetFirstAsync(...args));
        db.prepareAsync = (...args) => this.executeWrite(() => originalPrepareAsync(...args));

      // Create base table if not exists (Version 1)
      await db.execAsync(`
        CREATE TABLE IF NOT EXISTS MediaAsset (
          id TEXT PRIMARY KEY,
          hash TEXT,
          isLocal INTEGER NOT NULL DEFAULT 0,
          hasGeo INTEGER NOT NULL DEFAULT 0,
          latitude REAL DEFAULT 0.0,
          longitude REAL DEFAULT 0.0,
          createTime INTEGER DEFAULT 0,
          mediaType TEXT,
          filename TEXT,
          isFavorite INTEGER DEFAULT 0,
          localCachePath TEXT,
          phash TEXT,
          clipEmbedding TEXT
        );
      `);
      try { await db.execAsync('CREATE INDEX IF NOT EXISTS idx_isLocal_hasGeo ON MediaAsset(isLocal, hasGeo);'); } catch (e) {}
      try { await db.execAsync('CREATE INDEX IF NOT EXISTS idx_hasGeo ON MediaAsset(hasGeo);'); } catch (e) {}
      try { await db.execAsync('CREATE INDEX IF NOT EXISTS idx_hash ON MediaAsset(hash);'); } catch (e) {}
      try { await db.execAsync('CREATE INDEX IF NOT EXISTS idx_isLocal ON MediaAsset(isLocal);'); } catch (e) {}
      try { await db.execAsync('CREATE INDEX IF NOT EXISTS idx_phash ON MediaAsset(phash);'); } catch (e) {}
      try { await db.execAsync('CREATE INDEX IF NOT EXISTS idx_clipEmbedding ON MediaAsset(clipEmbedding);'); } catch (e) {}
      try { await db.execAsync('CREATE INDEX IF NOT EXISTS idx_createTime ON MediaAsset(createTime);'); } catch (e) {}
      // Original names to report: server rows in id order after a cursor, and the phone's own row
      // for each by hash (getOriginalNamesToReport). Without them each page scans and sorts.
      try { await db.execAsync('CREATE INDEX IF NOT EXISTS idx_isLocal_id ON MediaAsset(isLocal, id);'); } catch (_e) {}
      try { await db.execAsync('CREATE INDEX IF NOT EXISTS idx_isLocal_hash ON MediaAsset(isLocal, hash);'); } catch (_e) {}

      // Handle versioned migrations
      const { user_version } = await db.getFirstAsync('PRAGMA user_version');
      let currentVersion = user_version;

      if (currentVersion < 1) {
        // Fallback for legacy databases that were created before versioning
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN filename TEXT;`); } catch (e) {}
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN mediaType TEXT;`); } catch (e) {}
        await db.execAsync('PRAGMA user_version = 1');
        currentVersion = 1;
      }

      if (currentVersion < 2) {
        // Version 2: Add hashModificationTime, uploaded, and AI metadata columns
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN hashModificationTime INTEGER;`); } catch (e) {}
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN uploaded INTEGER DEFAULT 0;`); } catch (e) {}
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN metadata TEXT DEFAULT '';`); } catch (e) {}
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN classifyVersion INTEGER;`); } catch (e) {}
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN textVersion INTEGER;`); } catch (e) {}
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN faceRecVersion INTEGER;`); } catch (e) {}
        
        await db.execAsync('PRAGMA user_version = 2');
        currentVersion = 2;
        console.log('[AssetDBService] Database migrated to version 2.');
      }

      if (currentVersion < 3) {
        // Version 3: Add isFavorite and localCachePath columns for offline viewing
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN isFavorite INTEGER DEFAULT 0;`); } catch (e) {}
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN localCachePath TEXT;`); } catch (e) {}
        
        await db.execAsync('PRAGMA user_version = 3');
        currentVersion = 3;
        console.log('[AssetDBService] Database migrated to version 3 (Added Favorites support).');
      }

      if (currentVersion < 4) {
        // Version 4: Add clipEmbeddingVersion and clipEmbedding columns for AI search
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN clipEmbeddingVersion INTEGER;`); } catch (e) {}
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN clipEmbedding TEXT;`); } catch (e) {}
        
        await db.execAsync('PRAGMA user_version = 4');
        currentVersion = 4;
        console.log('[AssetDBService] Database migrated to version 4 (Added CLIP Embedding support).');
      }

      if (currentVersion < 5) {
        // Version 5: Add phash column for perceptual hashing similar photos
        try { await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN phash TEXT;`); } catch (e) {}
        
        await db.execAsync('PRAGMA user_version = 5');
        currentVersion = 5;
        console.log('[AssetDBService] Database migrated to version 5 (Added pHash support).');
      }

      if (currentVersion < 6) {
        // Version 6: Add IgnoredDuplicate table for dismissing duplicate recommendations
        try {
          await db.execAsync(`
            CREATE TABLE IF NOT EXISTS IgnoredDuplicate (
              assetId TEXT PRIMARY KEY
            );
          `);
        } catch (e) {
          console.warn('[AssetDBService] Failed to create IgnoredDuplicate table:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 6');
        currentVersion = 6;
        console.log('[AssetDBService] Database migrated to version 6 (Added IgnoredDuplicate support).');
      }

      if (currentVersion < 7) {
        // Version 7: Add index on hash and index on isLocal for fast lookups/updates
        try {
          await db.execAsync('CREATE INDEX IF NOT EXISTS idx_hash ON MediaAsset(hash);');
          await db.execAsync('CREATE INDEX IF NOT EXISTS idx_isLocal ON MediaAsset(isLocal);');
        } catch (e) {
          console.warn('[AssetDBService] Failed to create idx_hash or idx_isLocal indexes:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 7');
        currentVersion = 7;
        console.log('[AssetDBService] Database migrated to version 7 (Added hash and isLocal indexes).');
      }

      if (currentVersion < 8) {
        // Version 8: Add indexes on phash and clipEmbedding for fast background indexing queries
        try {
          await db.execAsync('CREATE INDEX IF NOT EXISTS idx_phash ON MediaAsset(phash);');
          await db.execAsync('CREATE INDEX IF NOT EXISTS idx_clipEmbedding ON MediaAsset(clipEmbedding);');
        } catch (e) {
          console.warn('[AssetDBService] Failed to create idx_phash or idx_clipEmbedding indexes:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 8');
        currentVersion = 8;
        console.log('[AssetDBService] Database migrated to version 8 (Added phash and clipEmbedding indexes).');
      }

      if (currentVersion < 9) {
        // Version 9: Add ocrText column for OCR full text search and caching
        try {
          await db.execAsync('ALTER TABLE MediaAsset ADD COLUMN ocrText TEXT;');
          await db.execAsync('CREATE INDEX IF NOT EXISTS idx_ocrText ON MediaAsset(ocrText);');
        } catch (e) {
          console.warn('[AssetDBService] Failed to add ocrText column or index:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 9');
        currentVersion = 9;
        console.log('[AssetDBService] Database migrated to version 9 (Added ocrText column).');
      }

      if (currentVersion < 10) {
        // Version 10: Add reverse geocoding columns for hybrid search
        try {
          await db.execAsync('ALTER TABLE MediaAsset ADD COLUMN locationCity TEXT;');
          await db.execAsync('ALTER TABLE MediaAsset ADD COLUMN locationState TEXT;');
          await db.execAsync('ALTER TABLE MediaAsset ADD COLUMN locationCountry TEXT;');
          await db.execAsync('ALTER TABLE MediaAsset ADD COLUMN locationChecked INTEGER DEFAULT 0;');
          await db.execAsync('CREATE INDEX IF NOT EXISTS idx_locationCity ON MediaAsset(locationCity);');
          await db.execAsync('CREATE INDEX IF NOT EXISTS idx_locationChecked ON MediaAsset(locationChecked);');
        } catch (e) {
          console.warn('[AssetDBService] Failed to migrate database to version 10:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 10');
        currentVersion = 10;
        console.log('[AssetDBService] Database migrated to version 10 (Added location columns).');
      }

      if (currentVersion < 11) {
        // Version 11: Add index on createTime to speed up date-range queries
        try {
          await db.execAsync('CREATE INDEX IF NOT EXISTS idx_createTime ON MediaAsset(createTime);');
        } catch (e) {
          console.warn('[AssetDBService] Failed to migrate database to version 11:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 11');
        currentVersion = 11;
        console.log('[AssetDBService] Database migrated to version 11 (Added idx_createTime index).');
      }

      if (currentVersion < 12) {
        // Version 12: Add locationPinyin for location search support
        try {
          await db.execAsync('ALTER TABLE MediaAsset ADD COLUMN locationPinyin TEXT;');
          await db.execAsync('CREATE INDEX IF NOT EXISTS idx_locationPinyin ON MediaAsset(locationPinyin);');
        } catch (e) {
          console.warn('[AssetDBService] Failed to migrate database to version 12:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 12');
        currentVersion = 12;
        console.log('[AssetDBService] Database migrated to version 12 (Added locationPinyin).');
      }

      if (currentVersion < 13) {
        // Version 13: One-time repair of remote asset createTime values that were incorrectly
        // stamped with Date.now() due to a field name mismatch (asset.creationTime was undefined
        // for MerkleNode objects, causing the || Date.now() fallback to fire).
        // Any remote asset whose createTime is within the last 30 days is suspect — reset it to 0
        // so the next sync will write the correct date from the server.
        try {
          const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
          const result = await db.runAsync(
            `UPDATE MediaAsset SET createTime = 0 WHERE isLocal = 0 AND createTime > ?`,
            [thirtyDaysAgo]
          );
          console.log(`[AssetDBService] v13 migration: reset ${result.changes} remote assets with bad createTime.`);
        } catch (e) {
          console.warn('[AssetDBService] Failed to migrate database to version 13:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 13');
        currentVersion = 13;
        console.log('[AssetDBService] Database migrated to version 13 (Repaired remote createTime).');
      }

      if (currentVersion < 14) {
        // Version 14: original file size of local assets, recorded on upload, so Free Up Space
        // can show what can be freed without asking the OS for every file.
        try {
          await db.execAsync('ALTER TABLE MediaAsset ADD COLUMN fileSize INTEGER;');
        } catch (e) {
          console.warn('[AssetDBService] Failed to migrate database to version 14:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 14');
        currentVersion = 14;
        console.log('[AssetDBService] Database migrated to version 14 (Added fileSize).');
      }

      if (currentVersion < 15) {
        // Version 15: local assets in albums the user excluded from backup (Selective Backup),
        // so "not backed up yet" doesn't count photos the user chose not to back up.
        try {
          await db.execAsync('ALTER TABLE MediaAsset ADD COLUMN backupExcluded INTEGER DEFAULT 0;');
        } catch (e) {
          console.warn('[AssetDBService] Failed to migrate database to version 15:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 15');
        currentVersion = 15;
        console.log('[AssetDBService] Database migrated to version 15 (Added backupExcluded).');
      }

      if (currentVersion < 16) {
        // Version 16: EXIF taken time for local photos the OS reports no taken date for, so the
        // timeline and hash tree use the date lomod files them under (utils/takenTime.js).
        // NULL = not read yet, 0 = the file has no EXIF date. Kept apart from createTime, which
        // every library scan rewrites from the OS.
        try {
          await db.execAsync('ALTER TABLE MediaAsset ADD COLUMN exifTakenTime INTEGER;');
        } catch (e) {
          console.warn('[AssetDBService] Failed to migrate database to version 16:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 16');
        currentVersion = 16;
        console.log('[AssetDBService] Database migrated to version 16 (Added exifTakenTime).');
      }

      if (currentVersion < 17) {
        // Version 17: assets the server refused for good -- today, an extension this lomod has no
        // handler for. Without this the refusal lived only in memory, every library compare put
        // the asset straight back in the upload queue, and it was re-sent for as long as the app
        // ran (3070 attempts in 2h50m for one AVIF file).
        // 0 = never refused, 1 = refused; uploadRejectedReason keeps the server's own wording.
        //
        // Unlike the migrations above, the version is bumped only once both columns are really
        // there, and init records the answer in hasUploadRejected so the queries that name these
        // columns can leave them out when they are absent. Claiming a version whose columns are
        // missing is what would break getLocalHashesMap -- the query every asset's backed-up
        // status comes from. Left un-bumped, this simply runs again next launch.
        for (const column of ['uploadRejected INTEGER DEFAULT 0', 'uploadRejectedReason TEXT']) {
          try {
            await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN ${column};`);
          } catch (e) {
            // Already added by a half-applied earlier run: that is a success for our purposes,
            // and the check below is what actually decides.
            console.warn(`[AssetDBService] Could not add ${column.split(' ')[0]}:`, e.message);
          }
        }
        if (await this.hasColumns(db, ['uploadRejected', 'uploadRejectedReason'])) {
          await db.execAsync('PRAGMA user_version = 17');
          currentVersion = 17;
          console.log('[AssetDBService] Database migrated to version 17 (Added uploadRejected).');
        } else {
          console.warn('[AssetDBService] Version 17 columns missing; staying on version ' +
            `${currentVersion} and retrying on the next launch.`);
        }
      }

      if (currentVersion < 18) {
        // Version 18: the name a file had on the phone that backed it up (IMG_1234.HEIC), for
        // photos only on the server. lomod files them under a date+id name, which is what
        // `filename` holds for remote rows and must keep holding: the app reads the media type
        // and whether it is a Live Photo (.zip) from it.
        // originalNameSynced = 1 once the server has confirmed the name (it came in the listing,
        // or the server answered a report of it); until then SyncService reports names it knows.
        // Bumped only once both columns exist, as for version 17.
        for (const column of ['originalName TEXT', 'originalNameSynced INTEGER DEFAULT 0']) {
          try {
            await db.execAsync(`ALTER TABLE MediaAsset ADD COLUMN ${column};`);
          } catch (e) {
            console.warn(`[AssetDBService] Could not add ${column.split(' ')[0]}:`, e.message);
          }
        }
        if (await this.hasColumns(db, ['originalName', 'originalNameSynced'])) {
          await db.execAsync('PRAGMA user_version = 18');
          currentVersion = 18;
          console.log('[AssetDBService] Database migrated to version 18 (Added originalName).');
        } else {
          console.warn('[AssetDBService] Version 18 columns missing; staying on version ' +
            `${currentVersion} and retrying on the next launch.`);
        }
      }

      // Only from 18: versions 17 and 18 stay un-bumped when their columns are missing so they
      // retry next launch, and bumping past them here would skip that retry for good.
      if (currentVersion === 18) {
        // Version 19: place names for photos whose coordinates arrived after the place-name pass
        // had already run. That pass used to mark every row with hasGeo = 0 as checked, but for a
        // photo on the server hasGeo = 0 means "coordinates not fetched yet" (-1 is "has none"),
        // so once its coordinates came in the row was never looked at again and searching by
        // place could not find it. Clear the mark on every row that still has no place name.
        try {
          const result = await db.runAsync(
            'UPDATE MediaAsset SET locationChecked = 0 WHERE locationChecked = 1 AND hasGeo != -1 AND locationCity IS NULL AND locationState IS NULL AND locationCountry IS NULL'
          );
          console.log(`[AssetDBService] v19 migration: ${result.changes} rows queued for a place name again.`);
        } catch (e) {
          console.warn('[AssetDBService] Failed to migrate database to version 19:', e.message);
        }
        await db.execAsync('PRAGMA user_version = 19');
        currentVersion = 19;
      }

      if (currentVersion === 19) {
        // Version 20: photos on the phone the user deleted from the backup ("Delete from Backup").
        // Without it they were "not backed up" like any new photo, and the next backup sent them
        // straight back. Set: auto-backup leaves the photo alone; an upload by hand clears it
        // (markAssetUploaded), and so does a change of the file (updateAssetHash).
        // Bumped only once the column is there, as for version 17.
        try {
          await db.execAsync('ALTER TABLE MediaAsset ADD COLUMN removedFromBackup INTEGER DEFAULT 0;');
        } catch (e) {
          console.warn('[AssetDBService] Could not add removedFromBackup:', e.message);
        }
        if (await this.hasColumns(db, ['removedFromBackup'])) {
          await db.execAsync('PRAGMA user_version = 20');
          currentVersion = 20;
        }
      }

      // Whether the refused-upload columns can be named in a query. Checked rather than assumed
      // from user_version so a database that did not take the migration degrades to the old
      // behaviour (refusals not remembered, so uploads are retried as before) instead of failing
      // every status read.
      this.hasUploadRejected = await this.hasColumns(db, ['uploadRejected', 'uploadRejectedReason']);
      // Same for the removed-from-backup column (version 20).
      this.hasRemovedFromBackup = await this.hasColumns(db, ['removedFromBackup']);
      // Same for the original-name columns (version 18).
      this.hasOriginalName = await this.hasColumns(db, ['originalName', 'originalNameSynced']);
      // Small values sync keeps per server account (e.g. where it got to in a server feed). Lives
      // in this database so it goes when the rows it describes go.
      try {
        await db.execAsync('CREATE TABLE IF NOT EXISTS SyncState (key TEXT PRIMARY KEY, value TEXT);');
      } catch (e) {
        console.warn('[AssetDBService] Could not create SyncState:', e.message);
      }
      // Photos the user deleted from the backup whose delete the server has not confirmed yet
      // (RemoteDeleteQueue). Kept per account: a hash sent to another account would delete that
      // account's copy of the same file.
      try {
        await db.execAsync(
          'CREATE TABLE IF NOT EXISTS PendingRemoteDelete (hash TEXT PRIMARY KEY, account TEXT NOT NULL, addedAt INTEGER NOT NULL);'
        );
      } catch (e) {
        console.warn('[AssetDBService] Could not create PendingRemoteDelete:', e.message);
      }

      // Smooth migration: if local_hash_cache_v2.json exists, migrate it to SQLite
      await this.migrateLocalHashCache(db);

      // Backfill missing location pinyins
      this.backfillLocationPinyin(db).catch(e => console.error('[AssetDBService] backfill failed:', e));

      this.db = db;
      console.log(`[AssetDBService] Database initialized successfully (v${currentVersion}).`);
      } catch (error) {
        this.db = null;
        if (db) {
          try {
            await db.closeAsync();
            console.log('[AssetDBService] Closed database connection after failed initialization.');
          } catch (closeError) {
            console.error('[AssetDBService] Failed to close database after initialization failure:', closeError);
          }
        }
        console.error('[AssetDBService] Failed to initialize DB:', error);
        throw error;
      } finally {
        this.initPromise = null;
      }
    })();
    return this.initPromise;
  }

  async migrateLocalHashCache(db) {
    try {
      const docDir = FileSystem.documentDirectory;
      if (!docDir) return;
      const path = docDir + (docDir.endsWith('/') ? '' : '/') + 'merkle/local_hash_cache_v2.json';
      const info = await FileSystem.getInfoAsync(path);
      
      if (info.exists) {
        console.log('[AssetDBService] Found legacy local_hash_cache_v2.json, migrating to SQLite...');
        const data = await FileSystem.readAsStringAsync(path);
        const cache = JSON.parse(data);
        const entries = Object.entries(cache);
        
        if (entries.length > 0) {
          const chunkSize = 50;
          for (let i = 0; i < entries.length; i += chunkSize) {
            const chunk = entries.slice(i, i + chunkSize);
            await db.withExclusiveTransactionAsync(async () => {
              const statement = await db.prepareAsync(`
                UPDATE MediaAsset 
                SET hash = ?, hashModificationTime = ? 
                WHERE id = ? AND isLocal = 1
              `);
              try {
                for (const [id, value] of chunk) {
                  if (value && value.hash && value.modificationTime) {
                    statement.executeSync(value.hash, Math.floor(value.modificationTime), id);
                  }
                }
              } finally {
                await statement.finalizeAsync();
              }
            });
            if (i + chunkSize < entries.length) {
              await new Promise(resolve => setTimeout(resolve, 5));
              await TaskSchedulerService.waitUntilIdle();
            }
          }
          console.log(`[AssetDBService] Successfully migrated ${entries.length} hashes to DB.`);
        }
        
        // Delete the file after migration
        await FileSystem.deleteAsync(path);
        console.log(`[AssetDBService] Successfully migrated local_hash_cache_v2 to SQLite.`);
      }
    } catch (e) {
      console.error('[AssetDBService] Error migrating local_hash_cache:', e);
    }
  }

  async backfillLocationPinyin(db) {
    try {
      const rows = await db.getAllAsync(`
        SELECT id, locationCity, locationState, locationCountry 
        FROM MediaAsset 
        WHERE locationPinyin IS NULL AND locationCity IS NOT NULL
      `);
      if (rows && rows.length > 0) {
        console.log(`[AssetDBService] Found ${rows.length} assets missing location pinyin. Backfilling...`);
        const chunkSize = 50;
        for (let i = 0; i < rows.length; i += chunkSize) {
          const chunk = rows.slice(i, i + chunkSize);
          await db.withExclusiveTransactionAsync(async () => {
            const statement = await db.prepareAsync(`
              UPDATE MediaAsset 
              SET locationPinyin = ? 
              WHERE id = ?
            `);
            try {
              for (const row of chunk) {
                const combined = [row.locationCity, row.locationState, row.locationCountry].filter(Boolean).join(' ');
                // Convert to pinyin array and join without spaces (e.g. "武汉" -> "wuhan")
                const p = pinyin(combined, { toneType: 'none', type: 'array' }).join('');
                statement.executeSync([p, row.id]);
              }
            } finally {
              await statement.finalizeAsync();
            }
          });
        }
        console.log('[AssetDBService] Backfill locationPinyin complete.');
      }
    } catch (e) {
      console.error('[AssetDBService] Error during backfillLocationPinyin:', e);
    }
  }

  // Whether MediaAsset really has these columns. A failed ALTER TABLE would otherwise leave
  // queries naming a column that isn't there, which fails the whole query.
  async hasColumns(db, names) {
    try {
      const rows = await db.getAllAsync('PRAGMA table_info(MediaAsset)');
      const present = new Set((rows || []).map(r => r.name));
      return names.every(name => present.has(name));
    } catch (e) {
      console.warn('[AssetDBService] Could not read the MediaAsset columns:', e.message);
      return false;
    }
  }

  async getLocalHashesMap() {
    if (!this.db) return {};
    const rejectedCols = (this.hasUploadRejected ? ', uploadRejected, uploadRejectedReason' : '')
      + (this.hasRemovedFromBackup ? ', removedFromBackup' : '');
    const rows = await this.db.getAllAsync(`SELECT id, hash, hashModificationTime, uploaded${rejectedCols} FROM MediaAsset WHERE isLocal = 1 AND hash IS NOT NULL`);
    const map = {};
    for (const row of rows) {
      map[row.id] = { 
        hash: row.hash, 
        modificationTime: row.hashModificationTime, 
        uploaded: row.uploaded === 1,
        // Set means the backup queue skips it: this server already refused the file and would
        // refuse it again. Cleared by AutoBackupManager.retryRejectedUploads().
        uploadRejected: row.uploadRejected === 1,
        uploadRejectedReason: row.uploadRejectedReason || null,
        // Set means the user deleted it from the backup: auto-backup leaves it alone.
        removedFromBackup: row.removedFromBackup === 1
      };
    }
    return map;
  }

  // The server refused this asset for a reason resending it cannot fix (UploadService
  // isPermanentReject). Recorded so the backup queue stops offering it: in memory the refusal
  // was erased by the next library compare and the asset went straight back on the queue.
  async markUploadRejected(id, reason) {
    if (!this.db || !this.hasUploadRejected) return;
    try {
      await this.db.runAsync(
        'UPDATE MediaAsset SET uploadRejected = 1, uploadRejectedReason = ? WHERE id = ?',
        [reason || null, id]
      );
    } catch (e) {
      console.error('[AssetDBService] Failed to mark upload rejected:', e);
    }
  }

  // Offer the refused assets to the backup queue again: for one asset, or for all of them when
  // no id is given (the user retrying after updating the server, say).
  async clearUploadRejected(id = null) {
    if (!this.db || !this.hasUploadRejected) return 0;
    try {
      const result = id
        ? await this.db.runAsync(
            'UPDATE MediaAsset SET uploadRejected = 0, uploadRejectedReason = NULL WHERE id = ?', [id])
        : await this.db.runAsync(
            'UPDATE MediaAsset SET uploadRejected = 0, uploadRejectedReason = NULL WHERE uploadRejected = 1');
      return result?.changes || 0;
    } catch (e) {
      console.error('[AssetDBService] Failed to clear upload rejected:', e);
      return 0;
    }
  }

  // The refused assets still on this phone, with the server's own wording, so the UI can say
  // which files need attention instead of only how many.
  async getUploadRejected() {
    if (!this.db || !this.hasUploadRejected) return [];
    try {
      return await this.db.getAllAsync(
        `SELECT id, filename, mediaType, uploadRejectedReason AS reason FROM MediaAsset
         WHERE isLocal = 1 AND uploadRejected = 1 AND COALESCE(backupExcluded, 0) != 1
           AND NOT (uploaded = 1 AND hash IS NOT NULL)`
      );
    } catch (e) {
      console.error('[AssetDBService] Failed to read rejected uploads:', e);
      return [];
    }
  }

  // Get total count of assets
  async getAssetCount() {
    if (!this.db) return 0;
    try {
      const result = await this.db.getFirstAsync('SELECT COUNT(*) as count FROM MediaAsset');
      return result ? result.count : 0;
    } catch (e) {
      console.error('[AssetDBService] Failed to get asset count:', e);
      return 0;
    }
  }

  async updateAssetHash(id, hash, modificationTime) {
    if (!this.db) return;
    // expo-media-library returns modificationTime as a float (seconds since epoch).
    // SQLite INTEGER truncates floats, so we floor it explicitly to keep the stored
    // value consistent with what we'll compare against on the next launch.
    // A refusal belongs to the bytes it was given for: when the file's hash changes (the photo was
    // edited or re-saved), the new bytes have not been refused, so offer them again. `hash IS ?`
    // compares with the stored value, since every right-hand side sees the row as it was.
    // A face detection failure (faceRecVersion below 0, e.g. -2 "too small") belongs to the old
    // bytes the same way: an edited copy goes back to pending. A finished result (1) stays.
    const resetFaceFailure = 'faceRecVersion = CASE WHEN hash IS ? THEN faceRecVersion WHEN faceRecVersion < 0 THEN 0 ELSE faceRecVersion END'
      // Edited after being deleted from the backup: new bytes, backed up again as usual.
      + (this.hasRemovedFromBackup ? ', removedFromBackup = CASE WHEN hash IS ? THEN removedFromBackup ELSE 0 END' : '');
    const resetParams = this.hasRemovedFromBackup ? [hash, hash] : [hash];
    if (this.hasUploadRejected) {
      await this.db.runAsync(
        `UPDATE MediaAsset SET hash = ?, hashModificationTime = ?, uploaded = 0,
           uploadRejected = CASE WHEN hash IS ? THEN uploadRejected ELSE 0 END,
           uploadRejectedReason = CASE WHEN hash IS ? THEN uploadRejectedReason ELSE NULL END,
           ${resetFaceFailure}
         WHERE id = ?`,
        [hash, Math.floor(modificationTime), hash, hash, ...resetParams, id]
      );
      return;
    }
    await this.db.runAsync(
      `UPDATE MediaAsset SET hash = ?, hashModificationTime = ?, uploaded = 0, ${resetFaceFailure} WHERE id = ?`,
      [hash, Math.floor(modificationTime), ...resetParams, id]
    );
  }

  async markAssetUploaded(id, fileSize) {
    if (!this.db) return;
    await this.db.runAsync(
      // Uploaded again (by hand, after "Delete from Backup"): backed up as usual from now on.
      `UPDATE MediaAsset SET uploaded = 1, fileSize = COALESCE(?, fileSize)${this.hasRemovedFromBackup ? ', removedFromBackup = 0' : ''} WHERE id = ?`,
      [fileSize > 0 ? fileSize : null, id]
    );
  }

  // Local assets that are backed up and could be removed from the phone (subject to
  // BackupSafetyService's checks at delete time).
  // mediaType 'video' or 'photo'; like summarizeBackup, anything that isn't a video (including
  // rows from before mediaType was recorded) counts as a photo.
  async getFreeUpSpaceCandidates(mediaType) {
    if (!this.db) return [];
    const typeFilter = mediaType === 'video' ? "mediaType = 'video'" : "(mediaType IS NULL OR mediaType <> 'video')";
    return await this.db.getAllAsync(
      `SELECT id, hash, mediaType, createTime, filename, fileSize FROM MediaAsset
       WHERE isLocal = 1 AND uploaded = 1 AND hash IS NOT NULL AND ${typeFilter}
       ORDER BY createTime ASC`
    );
  }

  // Per media type: local count, backed-up count, known bytes of backed-up items, and how
  // many backed-up items have no recorded size yet.
  async getBackupSummaryRows() {
    if (!this.db) return [];
    // COALESCE so a NULL backupExcluded doesn't quietly drop the row from the refused count:
    // in SQL, NULL != 1 is NULL, which is not true.
    const rejected = this.hasUploadRejected
      ? `SUM(CASE WHEN uploadRejected = 1 AND COALESCE(backupExcluded, 0) != 1 AND NOT (uploaded = 1 AND hash IS NOT NULL) THEN 1 ELSE 0 END)`
      : '0';
    // Deleted from the backup by the user and not uploaded since; counted once, so a photo that
    // is also excluded or refused is not taken off "still to back up" twice.
    const removed = this.hasRemovedFromBackup
      ? `SUM(CASE WHEN removedFromBackup = 1 AND COALESCE(backupExcluded, 0) != 1
                   ${this.hasUploadRejected ? 'AND COALESCE(uploadRejected, 0) != 1' : ''}
                   AND NOT (uploaded = 1 AND hash IS NOT NULL) THEN 1 ELSE 0 END)`
      : '0';
    return await this.db.getAllAsync(
      `SELECT mediaType,
              COUNT(*) AS total,
              SUM(CASE WHEN uploaded = 1 AND hash IS NOT NULL THEN 1 ELSE 0 END) AS backedUp,
              SUM(CASE WHEN uploaded = 1 AND hash IS NOT NULL THEN COALESCE(fileSize, 0) ELSE 0 END) AS backedUpBytes,
              SUM(CASE WHEN uploaded = 1 AND hash IS NOT NULL AND fileSize IS NULL THEN 1 ELSE 0 END) AS unknownSize,
              SUM(CASE WHEN backupExcluded = 1 AND NOT (uploaded = 1 AND hash IS NOT NULL) THEN 1 ELSE 0 END) AS excluded,
              ${rejected} AS rejected,
              ${removed} AS removed
       FROM MediaAsset WHERE isLocal = 1 GROUP BY mediaType`
    );
  }

  async setAssetFileSizes(sizes) {
    if (!this.db || !sizes || sizes.length === 0) return;
    for (let i = 0; i < sizes.length; i += 200) {
      const chunk = sizes.slice(i, i + 200);
      const cases = chunk.map(() => 'WHEN ? THEN ?').join(' ');
      const params = chunk.flatMap(({ id, size }) => [id, size]);
      await this.db.runAsync(
        `UPDATE MediaAsset SET fileSize = CASE id ${cases} END WHERE id IN (${chunk.map(() => '?').join(',')})`,
        [...params, ...chunk.map(({ id }) => id)]
      );
    }
  }

  // id -> EXIF taken time (0 = no EXIF date) for local assets whose EXIF was already read.
  async getExifTakenTimes() {
    if (!this.db) return new Map();
    const rows = await this.db.getAllAsync('SELECT id, exifTakenTime FROM MediaAsset WHERE isLocal = 1 AND exifTakenTime IS NOT NULL');
    return new Map(rows.map(r => [r.id, r.exifTakenTime]));
  }

  async getExifTakenTime(id) {
    if (!this.db) return null;
    const row = await this.db.getFirstAsync('SELECT exifTakenTime FROM MediaAsset WHERE id = ? AND isLocal = 1', [id]);
    return row?.exifTakenTime ?? null;
  }

  // Also fills createTime where the scan stored 0 (no OS taken date), so date-based queries such
  // as On This Day see the EXIF date right away rather than after the next library load.
  async setExifTakenTimes(entries) {
    if (!this.db || !entries || entries.length === 0) return;
    for (let i = 0; i < entries.length; i += 200) {
      const chunk = entries.slice(i, i + 200);
      const cases = chunk.map(() => 'WHEN ? THEN ?').join(' ');
      const params = [...chunk.flatMap(({ id, time }) => [id, time]), ...chunk.map(({ id }) => id)];
      const ids = chunk.map(() => '?').join(',');
      await this.db.runAsync(`UPDATE MediaAsset SET exifTakenTime = CASE id ${cases} END WHERE id IN (${ids})`, params);
      await this.db.runAsync(
        `UPDATE MediaAsset SET createTime = CASE id ${cases} END
         WHERE id IN (${ids}) AND isLocal = 1 AND (createTime IS NULL OR createTime = 0)`,
        params
      );
    }
  }

  // Flags exactly `ids` as being in albums excluded from backup (and clears everyone else).
  async setBackupExcludedIds(ids) {
    if (!this.db) return;
    await this.db.runAsync('UPDATE MediaAsset SET backupExcluded = 0 WHERE backupExcluded = 1');
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      await this.db.runAsync(
        `UPDATE MediaAsset SET backupExcluded = 1 WHERE isLocal = 1 AND id IN (${chunk.map(() => '?').join(',')})`,
        chunk
      );
    }
  }

  // After the originals were deleted from the phone: each local row becomes (or is folded into)
  // the remote row for the same file.
  //
  // Remote rows are keyed by the file's hash. Flipping a local row to isLocal = 0 while keeping
  // its phone-side id left TWO remote rows for every freed photo until the next full sync
  // pruned the stray one, so the grid doubled and counts were wrong right after freeing space.
  //  1. a remote row for the hash already exists: copy over what was worked out on the phone
  //     (perceptual hash, CLIP embedding, OCR text) where it has none, then drop the local row;
  //  2. none yet (not synced down so far): re-key the local row to the hash;
  //  3. whatever is left (e.g. two phone copies of one file) is dropped, since its file is gone.
  // Each step is safe to repeat, and a local row left behind by a crash between steps is
  // removed by the next scan (pruneDeletedLocalAssets), so no transaction is needed.
  async markAssetsRemovedLocally(ids) {
    if (!this.db || !ids || ids.length === 0) return;
    const CHUNK = 200;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const marks = chunk.map(() => '?').join(',');
      const missing = (column) => `${column} IS NULL OR ${column} IN ('', 'failed')`;
      const fromLocal = (column) => `(SELECT l.${column} FROM MediaAsset l
          WHERE l.isLocal = 1 AND l.id IN (${marks}) AND l.hash = MediaAsset.id
            AND l.${column} IS NOT NULL AND l.${column} NOT IN ('', 'failed') LIMIT 1)`;
      // The phone's file name, which nothing else would remember once the local row is gone.
      const keepName = this.hasOriginalName
        ? `, originalName = CASE WHEN ${missing('originalName')} THEN COALESCE(${fromLocal('filename')}, originalName) ELSE originalName END`
        : '';
      await this.db.runAsync(
        `UPDATE MediaAsset SET
           phash = CASE WHEN ${missing('phash')} THEN COALESCE(${fromLocal('phash')}, phash) ELSE phash END,
           clipEmbedding = CASE WHEN ${missing('clipEmbedding')} THEN COALESCE(${fromLocal('clipEmbedding')}, clipEmbedding) ELSE clipEmbedding END,
           ocrText = CASE WHEN ${missing('ocrText')} THEN COALESCE(${fromLocal('ocrText')}, ocrText) ELSE ocrText END${keepName}
         WHERE isLocal = 0
           AND id IN (SELECT hash FROM MediaAsset WHERE isLocal = 1 AND id IN (${marks}) AND hash IS NOT NULL)`,
        [...chunk, ...chunk, ...chunk, ...(this.hasOriginalName ? chunk : []), ...chunk]
      );
      await this.db.runAsync(
        `DELETE FROM MediaAsset
         WHERE isLocal = 1 AND id IN (${marks})
           AND hash IN (SELECT id FROM MediaAsset WHERE isLocal = 0)`,
        chunk
      );
      // A face detection failure (faceRecVersion below 0) was about the phone's file. The remote
      // scan reads the server's preview instead, which deserves its own try.
      const rekeyName = this.hasOriginalName
        ? ", originalName = COALESCE(NULLIF(originalName, ''), filename)"
        : '';
      await this.db.runAsync(
        `UPDATE OR IGNORE MediaAsset SET id = hash, isLocal = 0,
           faceRecVersion = CASE WHEN faceRecVersion < 0 THEN 0 ELSE faceRecVersion END${rekeyName}
         WHERE isLocal = 1 AND id IN (${marks}) AND hash IS NOT NULL`,
        chunk
      );
      await this.db.runAsync(
        `DELETE FROM MediaAsset WHERE isLocal = 1 AND id IN (${marks})`,
        chunk
      );
    }
  }

  // How many photos and videos the computer already has (rows mirrored from the server,
  // including ones freed from this phone). Local rows are not counted.
  async getAtHomeCounts() {
    if (!this.db) return { photos: 0, videos: 0 };
    const rows = await this.db.getAllAsync(
      `SELECT mediaType, COUNT(*) AS total FROM MediaAsset WHERE isLocal = 0 GROUP BY mediaType`
    );
    let photos = 0;
    let videos = 0;
    for (const row of rows || []) {
      if (row.mediaType === 'video') videos += row.total || 0;
      else photos += row.total || 0;
    }
    return { photos, videos };
  }

  async markAssetNotUploaded(id) {
    if (!this.db) return;
    await this.db.runAsync(
      'UPDATE MediaAsset SET uploaded = 0 WHERE id = ?',
      [id]
    );
  }

  // Backup bookkeeping for a set of local assets, chunked to stay under SQLite's
  // bound-parameter limit.
  async getBackupRowsByIds(ids) {
    if (!this.db || !ids || ids.length === 0) return [];
    const rows = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      const part = await this.db.getAllAsync(
        `SELECT id, hash, hashModificationTime, uploaded FROM MediaAsset WHERE isLocal = 1 AND id IN (${placeholders})`,
        chunk
      );
      rows.push(...part);
    }
    return rows;
  }

  async syncUploadedStatus() {
    if (!this.db) return;
    return await MetricsTracker.measure('AssetDBService_syncUploadedStatus', async () => {
      try {
        // 1. Mark as uploaded if the hash exists in the remote assets (isLocal = 0)
        await this.db.execAsync(`
          UPDATE MediaAsset 
          SET uploaded = 1 
          WHERE isLocal = 1 
            AND hash IN (SELECT hash FROM MediaAsset WHERE isLocal = 0);
        `);
        
        // 2. Mark as NOT uploaded if the hash does not exist in remote assets
        await this.db.execAsync(`
          UPDATE MediaAsset 
          SET uploaded = 0 
          WHERE isLocal = 1 
            AND hash IS NOT NULL
            AND hash NOT IN (SELECT hash FROM MediaAsset WHERE isLocal = 0);
        `);
        console.log('[AssetDBService] Successfully synced uploaded status within SQLite.');
      } catch (error) {
        console.error('[AssetDBService] Failed to sync uploaded status:', error);
      }
    });
  }

  // Batch save perceptual hashes (pHashes) in a single transaction.
  // scopeIsLocal restricts the match to isLocal=0/1 rows only (see the same
  // parameter on AIService.saveAssetPHash) -- pass 0 when writing back to a
  // remote mirror row so a local row sharing the same hash isn't also touched.
  async saveAssetPHashesBatch(updates, scopeIsLocal = null) {
    if (!this.db || !updates || updates.length === 0) return;
    const scopeSql = scopeIsLocal === null ? '' : ' AND isLocal = ?';
    try {
      await this.db.withExclusiveTransactionAsync(async () => {
        const statement = await this.db.prepareAsync(
          `UPDATE MediaAsset SET phash = ? WHERE (id = ? OR hash = ?)${scopeSql}`
        );
        try {
          for (const update of updates) {
            const params = scopeIsLocal === null
              ? [update.phash, update.idOrHash, update.idOrHash]
              : [update.phash, update.idOrHash, update.idOrHash, scopeIsLocal];
            statement.executeSync(...params);
          }
        } finally {
          await statement.finalizeAsync();
        }
      });
      console.log(`[AssetDBService] Batch saved ${updates.length} pHashes.`);
    } catch (error) {
      console.error('[AssetDBService] Failed to batch save pHashes:', error);
    }
  }

  // Batch save embeddings in a single transaction. See scopeIsLocal note on
  // saveAssetPHashesBatch above -- same reasoning applies here.
  async saveAssetEmbeddingsBatch(updates, scopeIsLocal = null) {
    if (!this.db || !updates || updates.length === 0) return;
    const scopeSql = scopeIsLocal === null ? '' : ' AND isLocal = ?';
    try {
      await this.db.withExclusiveTransactionAsync(async () => {
        const statement = await this.db.prepareAsync(
          `UPDATE MediaAsset SET clipEmbedding = ?, clipEmbeddingVersion = ? WHERE (id = ? OR hash = ?)${scopeSql}`
        );
        try {
          for (const update of updates) {
            const params = scopeIsLocal === null
              ? [update.embedding, update.version, update.idOrHash, update.idOrHash]
              : [update.embedding, update.version, update.idOrHash, update.idOrHash, scopeIsLocal];
            statement.executeSync(...params);
          }
        } finally {
          await statement.finalizeAsync();
        }
      });
      console.log(`[AssetDBService] Batch saved ${updates.length} embeddings.`);
    } catch (error) {
      console.error('[AssetDBService] Failed to batch save embeddings:', error);
    }
  }

  // Batch insert-or-ignore remote mirror rows in a single transaction
  async ensureRemoteMirrorRowsBatch(hashes) {
    if (!this.db || !hashes || hashes.length === 0) return;
    try {
      await this.db.withExclusiveTransactionAsync(async () => {
        const statement = await this.db.prepareAsync(
          'INSERT OR IGNORE INTO MediaAsset (id, hash, isLocal) VALUES (?, ?, 0)'
        );
        try {
          for (const hash of hashes) {
            statement.executeSync(hash, hash);
          }
        } finally {
          await statement.finalizeAsync();
        }
      });
    } catch (error) {
      console.error('[AssetDBService] Failed to batch insert mirror rows:', error);
    }
  }

  // Batch save OCR text in a single transaction
  async saveAssetOCRBatch(updates) {
    if (!this.db || !updates || updates.length === 0) return;
    try {
      await this.db.withExclusiveTransactionAsync(async () => {
        const statement = await this.db.prepareAsync(
          'UPDATE MediaAsset SET ocrText = ? WHERE id = ? OR hash = ?'
        );
        try {
          for (const update of updates) {
            statement.executeSync(update.ocr, update.idOrHash, update.idOrHash);
          }
        } finally {
          await statement.finalizeAsync();
        }
      });
      console.log(`[AssetDBService] Batch saved ${updates.length} OCR entries.`);
    } catch (error) {
      console.error('[AssetDBService] Failed to batch save OCR text:', error);
    }
  }

  // Insert or update local assets.
  // We use ON CONFLICT DO UPDATE so we don't duplicate or overwrite existing hashes/metadata.
  async insertLocalAssets(assets) {
    if (!this.db || !assets || assets.length === 0) return;

    return await MetricsTracker.measure('AssetDBService_insertLocalAssets', async () => {
      try {
        const chunkSize = 50;
        for (let i = 0; i < assets.length; i += chunkSize) {
          const chunk = assets.slice(i, i + chunkSize);
          await this.db.withExclusiveTransactionAsync(async () => {
            const statement = await this.db.prepareAsync(`
              INSERT INTO MediaAsset 
              (id, isLocal, hasGeo, latitude, longitude, createTime, mediaType, filename) 
              VALUES (?, 1, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                hasGeo = excluded.hasGeo,
                latitude = excluded.latitude,
                longitude = excluded.longitude,
                createTime = excluded.createTime,
                mediaType = excluded.mediaType,
                filename = COALESCE(excluded.filename, filename)
            `);
            
            try {
              for (const asset of chunk) {
                // If the asset has location data, we mark hasGeo = 1
                const hasGeo = (asset.location && asset.location.latitude) ? 1 : 0;
                const lat = asset.location?.latitude || 0.0;
                const lon = asset.location?.longitude || 0.0;
                
                statement.executeSync(
                  asset.id,
                  hasGeo,
                  lat,
                  lon,
                  asset.creationTime || 0,
                  asset.mediaType || 'photo',
                  asset.filename || null
                );
              }
            } finally {
              await statement.finalizeAsync();
            }
          });
          
          if (i + chunkSize < assets.length) {
            await new Promise(resolve => setTimeout(resolve, 5));
              await TaskSchedulerService.waitUntilIdle();
          }
        }
        console.log(`[AssetDBService] Inserted ${assets.length} local assets.`);
      } catch (error) {
        console.error('[AssetDBService] Failed to insert local assets:', error);
        throw error;
      }
    }, `(Assets: ${assets.length})`);
  }

  // Removes isLocal=1 rows whose id is no longer present on the device (photo was
  // deleted outside the app). `currentDeviceIds` must be the FULL, unfiltered set of
  // MediaLibrary asset ids -- not one that's already been narrowed by the user's
  // "excluded albums" setting, since an excluded photo still physically exists and
  // must not be pruned as if it were deleted. Mirrors syncRemoteAssets' same
  // diff-and-delete pattern for isLocal=0 rows. Local ids and remote ids (hashes)
  // live in disjoint id spaces, so this can't cross-delete a hash-keyed remote row.
  async pruneDeletedLocalAssets(currentDeviceIds) {
    if (!this.db || !currentDeviceIds || currentDeviceIds.size === 0) return;

    return await MetricsTracker.measure('AssetDBService_pruneDeletedLocalAssets', async () => {
      try {
        const existingRows = await this.db.getAllAsync('SELECT id FROM MediaAsset WHERE isLocal = 1');
        const idsToDelete = existingRows.map(r => r.id).filter(id => !currentDeviceIds.has(id));

        if (idsToDelete.length === 0) return;

        console.log(`[AssetDBService] Pruning ${idsToDelete.length} local assets no longer found on the device...`);
        const chunkSize = 50;
        for (let i = 0; i < idsToDelete.length; i += chunkSize) {
          const chunk = idsToDelete.slice(i, i + chunkSize);
          await this.db.withExclusiveTransactionAsync(async () => {
            const statement = await this.db.prepareAsync('DELETE FROM MediaAsset WHERE id = ? AND isLocal = 1');
            try {
              for (const id of chunk) {
                statement.executeSync(id);
              }
            } finally {
              await statement.finalizeAsync();
            }
          });
          if (i + chunkSize < idsToDelete.length) {
            await new Promise(resolve => setTimeout(resolve, 5));
            await TaskSchedulerService.waitUntilIdle();
          }
        }
        console.log(`[AssetDBService] Pruned ${idsToDelete.length} stale local assets.`);
        return idsToDelete;
      } catch (error) {
        console.error('[AssetDBService] Failed to prune deleted local assets:', error);
      }
    }, `(DeviceIds: ${currentDeviceIds.size})`);
  }

  // Sync remote assets discovered via SyncService
  // `withNames`: write the original names the listing carries (only when the cache is known to be
  // the signed-in account's). `isCurrent`: false once that sign-in is over; checked inside each
  // write transaction, so nothing lands after a new sign-in cleared the cache. Returns false when
  // it stopped for that reason.
  async syncRemoteAssets(assets, { withNames: namesAllowed = true, isCurrent = () => true } = {}) {
    if (!this.db || !assets) return;
    let stopped = false;

    return await MetricsTracker.measure('AssetDBService_syncRemoteAssets', async () => {
      try {
        // 1. Get all existing IDs in SQLite database
        const existingRows = await this.db.getAllAsync('SELECT id FROM MediaAsset WHERE isLocal = 0');
        const existingIds = new Set(existingRows.map(r => r.id));
        
        // The new remote hashes from the server
        const incomingHashes = new Set(assets.map(a => a.hash));

        // 2. Find assets to delete (exist in DB but not in incoming)
        const idsToDelete = [...existingIds].filter(id => !incomingHashes.has(id));

        if (idsToDelete.length > 0) {
          console.log(`[AssetDBService] Deleting ${idsToDelete.length} stale remote assets...`);
          const chunkSize = 50;
          for (let i = 0; i < idsToDelete.length; i += chunkSize) {
            const chunk = idsToDelete.slice(i, i + chunkSize);
            if (stopped) break;
            await this.db.withExclusiveTransactionAsync(async (txn) => {
              const conn = txn || this.db;
              const statement = await conn.prepareAsync('DELETE FROM MediaAsset WHERE id = ? AND isLocal = 0');
              try {
                // Checked right before the synchronous writes: nothing can run in between.
                if (!isCurrent()) {
                  stopped = true;
                  return;
                }
                for (const id of chunk) {
                  statement.executeSync(id);
                }
              } finally {
                await statement.finalizeAsync();
              }
            });
            if (i + chunkSize < idsToDelete.length) {
              await new Promise(resolve => setTimeout(resolve, 5));
              await TaskSchedulerService.waitUntilIdle();
            }
          }
        }

        // 3. Get existing remote assets that need repair (reset to 0 by migration v13 or corrupted)
        const repairRows = await this.db.getAllAsync('SELECT id FROM MediaAsset WHERE isLocal = 0 AND (createTime = 0 OR createTime IS NULL)');
        const repairIds = new Set(repairRows.map(r => r.id));

        // Insert only genuinely new assets (those not already in the DB).
        // Existing rows are left untouched to preserve GPS, isFavorite, localCachePath, and AI embeddings.
        const newAssets = assets.filter(asset => !existingIds.has(asset.hash));
        
        // Find existing assets from the server that need their timestamps repaired in SQLite
        const repairAssets = assets.filter(asset => repairIds.has(asset.hash));

        if (newAssets.length > 0) {
          console.log(`[AssetDBService] Inserting ${newAssets.length} new remote assets out of ${assets.length}...`);
          const chunkSize = 50;
          for (let i = 0; i < newAssets.length; i += chunkSize) {
            const chunk = newAssets.slice(i, i + chunkSize);
            if (stopped) break;
            await this.db.withExclusiveTransactionAsync(async (txn) => {
              const conn = txn || this.db;
              const withName = this.hasOriginalName;
              const statement = await conn.prepareAsync(withName ? `
                INSERT OR IGNORE INTO MediaAsset
                (id, hash, isLocal, hasGeo, latitude, longitude, createTime, mediaType, filename,
                 originalName, originalNameSynced)
                VALUES (?, ?, 0, 0, 0.0, 0.0, ?, ?, ?, ?, ?)
              ` : `
                INSERT OR IGNORE INTO MediaAsset
                (id, hash, isLocal, hasGeo, latitude, longitude, createTime, mediaType, filename)
                VALUES (?, ?, 0, 0, 0.0, 0.0, ?, ?, ?)
              `);
              try {
                // Checked right before the synchronous writes: nothing can run in between.
                if (!isCurrent()) {
                  stopped = true;
                  return;
                }
                for (const asset of chunk) {
                  // MerkleNode objects use `tag` for filename and `date` (a Date object) for creation time.
                  // Fall back to plain `filename`/`creationTime` fields for plain objects.
                  const filename = asset.tag || asset.filename || '';
                  const creationTime = asset.date ? asset.date.getTime() : (asset.creationTime || 0);
                  const mediaTypeStr = asset.mediaType || (isVideoExtension(filename) ? 'video' : 'photo');
                  const args = [asset.hash, asset.hash, creationTime, mediaTypeStr, filename];
                  const origName = namesAllowed ? asset.origName : null;
                  if (withName) args.push(origName || null, origName ? 1 : 0);
                  statement.executeSync(...args);
                }
              } finally {
                await statement.finalizeAsync();
              }
            });
            if (i + chunkSize < newAssets.length) {
              await new Promise(resolve => setTimeout(resolve, 5));
              await TaskSchedulerService.waitUntilIdle();
            }
          }
          console.log(`[AssetDBService] Inserted ${newAssets.length} remote assets.`);
        }

        // Repair timestamps for existing assets in a single batch
        if (repairAssets.length > 0) {
          console.log(`[AssetDBService] Repairing timestamps for ${repairAssets.length} existing remote assets...`);
          const chunkSize = 50;
          for (let i = 0; i < repairAssets.length; i += chunkSize) {
            const chunk = repairAssets.slice(i, i + chunkSize);
            await this.db.withExclusiveTransactionAsync(async () => {
              const statement = await this.db.prepareAsync(`
                UPDATE MediaAsset 
                SET createTime = ?, mediaType = ?, filename = ? 
                WHERE id = ? AND isLocal = 0
              `);
              try {
                for (const asset of chunk) {
                  const filename = asset.tag || asset.filename || '';
                  const creationTime = asset.date ? asset.date.getTime() : (asset.creationTime || 0);
                  const mediaTypeStr = asset.mediaType || (isVideoExtension(filename) ? 'video' : 'photo');
                  statement.executeSync(
                    creationTime,
                    mediaTypeStr,
                    filename,
                    asset.hash
                  );
                }
              } finally {
                await statement.finalizeAsync();
              }
            });
            if (i + chunkSize < repairAssets.length) {
              await new Promise(resolve => setTimeout(resolve, 5));
              await TaskSchedulerService.waitUntilIdle();
            }
          }
          console.log(`[AssetDBService] Repaired ${repairAssets.length} remote asset timestamps.`);
        }

        if (stopped || !isCurrent()) return false;
        // Original names the server lists for rows already here without a confirmed one.
        if (this.hasOriginalName && namesAllowed) {
          const unnamedRows = await this.db.getAllAsync(
            'SELECT id FROM MediaAsset WHERE isLocal = 0 AND COALESCE(originalNameSynced, 0) = 0'
          );
          const unnamed = new Set(unnamedRows.map(r => r.id));
          const named = assets
            .filter(asset => asset.origName && existingIds.has(asset.hash) && unnamed.has(asset.hash))
            .map(asset => ({ hash: asset.hash, name: asset.origName }));
          if (named.length > 0 && (await this.setRemoteOriginalNames(named, { isCurrent })) === false) return false;
        }
      } catch (error) {
        console.error('[AssetDBService] Failed to sync remote assets:', error);
        throw error;
      }
    }, `(Assets: ${assets.length})`);
  }

  _originalNameColumn() {
    return this.hasOriginalName && !this._originalNamesHidden ? 'originalName' : 'NULL AS originalName';
  }

  // While the names on the phone may be another account's (dropping them failed), reads leave
  // them out. For this run of the app only: the drop is tried again on the next check.
  // Returns whether that changed what reads return.
  hideOriginalNames(hidden) {
    const changed = !!this._originalNamesHidden !== !!hidden;
    this._originalNamesHidden = !!hidden;
    return changed;
  }

  // Up to `limit` server photos whose original name the server hasn't confirmed but this phone
  // knows: from the photo still on the phone, or kept when Free Up Space removed it. Each is
  // { hash, name }, in hash order after `after` (the last hash of the previous page), so a pass
  // over a large library reads each row once instead of re-reading the whole backlog per page.
  async getOriginalNamesToReport(limit = 200, after = '') {
    if (!this.db || !this.hasOriginalName) return [];
    try {
      return await this.db.getAllAsync(
        `SELECT hash, name FROM (
           SELECT r.id AS hash,
                  COALESCE(NULLIF(r.originalName, ''),
                    (SELECT l.filename FROM MediaAsset l
                      WHERE l.isLocal = 1 AND l.hash = r.id AND l.filename IS NOT NULL AND l.filename <> ''
                      LIMIT 1)) AS name
           FROM MediaAsset r
           WHERE r.isLocal = 0 AND COALESCE(r.originalNameSynced, 0) = 0 AND r.id > ?
           ORDER BY r.id
         ) WHERE name IS NOT NULL
         LIMIT ?`,
        [after || '', limit]
      );
    } catch (error) {
      console.error('[AssetDBService] Failed to read original names to report:', error);
      return [];
    }
  }

  // Records original names the server has confirmed ({ hash, name } each).
  // Drops the original names servers confirmed (another account's, after switching). Names this
  // phone kept from its own files (Free Up Space, not yet confirmed) stay: they hold for any
  // account and are reported to the new one.
  async clearRemoteOriginalNames() {
    if (!this.db || !this.hasOriginalName) return;
    await this.db.runAsync(
      'UPDATE MediaAsset SET originalName = NULL, originalNameSynced = 0 WHERE isLocal = 0 AND originalNameSynced = 1'
    );
  }

  // null when there is no such value. A failed read throws: callers deciding whose data the
  // phone holds must not take "couldn't read" for "nothing recorded".
  // --- Deletes from the backup waiting for the server (see RemoteDeleteQueue) ---

  // Queues the delete and takes the photo's server row away at once, so every screen stops
  // showing it; the phone's own copy, if any, is no longer backed up. Rows the next listing
  // brings back while the server still has the photo are skipped (getPendingRemoteDeleteHashes).
  async addPendingRemoteDelete(hash, account) {
    if (!this.db || !hash || !account) return false;
    const h = String(hash).toLowerCase();
    await this.db.withExclusiveTransactionAsync(async (txn) => {
      const conn = txn || this.db;
      await conn.runAsync(
        'INSERT OR REPLACE INTO PendingRemoteDelete (hash, account, addedAt) VALUES (?, ?, ?)',
        [h, account, Date.now()]
      );
      await conn.runAsync('DELETE FROM MediaAsset WHERE id = ? AND isLocal = 0', [h]);
      await conn.runAsync(
        `UPDATE MediaAsset SET uploaded = 0${this.hasRemovedFromBackup ? ', removedFromBackup = 1' : ''} WHERE isLocal = 1 AND hash = ?`,
        [h]
      );
    });
    return true;
  }

  // The phone's copy of a photo deleted from the backup: not backed up, and left alone by
  // auto-backup until uploaded by hand.
  async markRemovedFromBackup(id) {
    if (!this.db || !id) return;
    await this.db.runAsync(
      `UPDATE MediaAsset SET uploaded = 0${this.hasRemovedFromBackup ? ', removedFromBackup = 1' : ''} WHERE id = ? AND isLocal = 1`,
      [id]
    );
  }

  async getPendingRemoteDeletes(account) {
    if (!this.db || !account) return [];
    try {
      return await this.db.getAllAsync(
        'SELECT hash FROM PendingRemoteDelete WHERE account = ? ORDER BY addedAt', [account]);
    } catch (e) {
      console.warn('[AssetDBService] Failed to read pending deletes:', e.message);
      return [];
    }
  }

  async getPendingRemoteDeleteHashes(account) {
    const rows = await this.getPendingRemoteDeletes(account);
    return new Set(rows.map(r => r.hash));
  }

  async removePendingRemoteDeletes(hashes, account) {
    if (!this.db || !account || !hashes || hashes.length === 0) return;
    for (let i = 0; i < hashes.length; i += 200) {
      const chunk = hashes.slice(i, i + 200).map(h => String(h).toLowerCase());
      await this.db.runAsync(
        `DELETE FROM PendingRemoteDelete WHERE account = ? AND hash IN (${chunk.map(() => '?').join(',')})`,
        [account, ...chunk]
      );
    }
  }

  async getSyncState(key) {
    if (!this.db) return null;
    const row = await this.db.getFirstAsync('SELECT value FROM SyncState WHERE key = ?', [key]);
    return row ? row.value : null;
  }

  async setSyncState(key, value) {
    if (!this.db) return;
    await this.db.runAsync('INSERT OR REPLACE INTO SyncState (key, value) VALUES (?, ?)', [key, String(value)]);
  }

  // `isCurrent`: false once the sign-in these names came for is over. Checked right before each
  // batch of synchronous writes, after every await, so a new sign-in's cleanup is either fully
  // before them (and they are skipped) or after them (and clears them). Returns false when it
  // stopped for that reason.
  async setRemoteOriginalNames(entries, { isCurrent = () => true } = {}) {
    if (!this.db || !this.hasOriginalName || !entries || entries.length === 0) return;
    const chunkSize = 100;
    let stopped = false;
    for (let i = 0; i < entries.length && !stopped; i += chunkSize) {
      const chunk = entries.slice(i, i + chunkSize);
      await this.db.withExclusiveTransactionAsync(async (txn) => {
        const conn = txn || this.db;
        const statement = await conn.prepareAsync(
          `UPDATE MediaAsset SET originalName = COALESCE(NULLIF(?, ''), originalName), originalNameSynced = 1
           WHERE id = ? AND isLocal = 0`
        );
        try {
          if (!isCurrent()) {
            stopped = true;
            return;
          }
          for (const { hash, name } of chunk) statement.executeSync(name || '', String(hash).toLowerCase());
        } finally {
          await statement.finalizeAsync();
        }
      });
    }
    return stopped ? false : undefined;
  }

  // Get remote assets that need their GPS data fetched
  async getRemoteAssetsWithoutGeo(limit = 100) {
    if (!this.db) return [];
    try {
      const rows = await this.db.getAllAsync(
        `SELECT id, hash FROM MediaAsset WHERE isLocal = 0 AND hasGeo = 0 LIMIT ?`,
        [limit]
      );
      return rows;
    } catch (error) {
      console.error('[AssetDBService] Failed to get remote assets without geo:', error);
      return [];
    }
  }

  // Get local assets that need their GPS data fetched/resolved
  async getLocalAssetsWithoutGeo(limit = 100) {
    if (!this.db) return [];
    try {
      const rows = await this.db.getAllAsync(
        `SELECT id FROM MediaAsset WHERE isLocal = 1 AND hasGeo = 0 LIMIT ?`,
        [limit]
      );
      return rows;
    } catch (error) {
      console.error('[AssetDBService] Failed to get local assets without geo:', error);
      return [];
    }
  }

  // Batch update GPS data for remote assets
  async updateAssetsGeo(updates) {
    if (!this.db || !updates || updates.length === 0) return;

    try {
      const chunkSize = 50;
      for (let i = 0; i < updates.length; i += chunkSize) {
        const chunk = updates.slice(i, i + chunkSize);
        console.log(`[AssetDBService] updateAssetsGeo entering withExclusiveTransactionAsync`);
        await this.db.withExclusiveTransactionAsync(async () => {
          console.log(`[AssetDBService] updateAssetsGeo transaction started`);
          const statement = await this.db.prepareAsync(`
            UPDATE MediaAsset SET hasGeo = 1, latitude = ?, longitude = ? WHERE id = ?
          `);
          try {
            for (const update of chunk) {
              // Use executeSync to prevent event loop yielding which causes deadlocks with concurrent transactions
              statement.executeSync(
                update.latitude || 0.0,
                update.longitude || 0.0,
                update.id
              );
            }
          } finally {
            console.log(`[AssetDBService] updateAssetsGeo transaction finalizing statement`);
            await statement.finalizeAsync();
            console.log(`[AssetDBService] updateAssetsGeo transaction finalized statement`);
          }
        });
        console.log(`[AssetDBService] updateAssetsGeo transaction finished`);
        // Yield to the JS event loop between chunks so React state updates (e.g. search tokens)
        // are not blocked by back-to-back GPS batch writes.
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      console.log(`[AssetDBService] Updated geo for ${updates.length} assets.`);
    } catch (error) {
      console.error('[AssetDBService] Failed to update assets geo:', error);
    }
  }

  // Mark assets as processed (hasGeo = 1) even if they don't have GPS
  // This prevents us from querying the server repeatedly for assets that just don't have location
  async markAssetsGeoProcessed(ids) {
    if (!this.db || !ids || ids.length === 0) return;

    try {
      const chunkSize = 50;
      for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        console.log(`[AssetDBService] markAssetsGeoProcessed entering withExclusiveTransactionAsync`);
        await this.db.withExclusiveTransactionAsync(async () => {
          console.log(`[AssetDBService] markAssetsGeoProcessed transaction started`);
          const statement = await this.db.prepareAsync(`
            UPDATE MediaAsset SET hasGeo = -1 WHERE id = ?
          `);
          try {
            for (const id of chunk) {
              // Use executeSync to prevent event loop yielding which causes deadlocks with concurrent transactions
              statement.executeSync(id);
            }
          } finally {
            console.log(`[AssetDBService] markAssetsGeoProcessed transaction finalizing`);
            await statement.finalizeAsync();
            console.log(`[AssetDBService] markAssetsGeoProcessed transaction finalized`);
          }
        });
        console.log(`[AssetDBService] markAssetsGeoProcessed transaction finished`);
        // Yield to the JS event loop between chunks.
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } catch (error) {
      console.error('[AssetDBService] Failed to mark assets geo processed:', error);
    }
  }

  async getAssetsWithGeo() {
    if (!this.db) return [];
    try {
      const rows = await this.db.getAllAsync(
        `SELECT id, isLocal, latitude, longitude, hash, mediaType, filename, createTime AS creationTime, isFavorite, localCachePath FROM MediaAsset WHERE hasGeo = 1 AND latitude != 0 AND longitude != 0`
      );
      return rows;
    } catch (error) {
      console.error('[AssetDBService] Failed to get assets with geo:', error);
      return [];
    }
  }

  // Get assets created on this exact day in previous years (Memories / On This Day)
  async getOnThisDayAssets() {
    if (!this.db) return [];
    try {
      const now = new Date();
      const currentMonth = ('0' + (now.getMonth() + 1)).slice(-2);
      const currentDay = ('0' + now.getDate()).slice(-2);
      const currentYear = now.getFullYear();

      const query = `
        SELECT id, isLocal, hash, mediaType, createTime, filename, ${this._originalNameColumn()}
        FROM MediaAsset 
        WHERE createTime > 0 
          AND strftime('%m-%d', createTime / 1000, 'unixepoch', 'localtime') = ?
          AND cast(strftime('%Y', createTime / 1000, 'unixepoch', 'localtime') as integer) < ?
        ORDER BY createTime DESC
        LIMIT 50
      `;
      const rows = await this.db.getAllAsync(query, [`${currentMonth}-${currentDay}`, currentYear]);
      return rows;
    } catch (e) {
      console.error('[AssetDBService] Failed to get On This Day assets:', e);
      return [];
    }
  }

  // Get safely backed up local videos for Large File Cleanup
  // Get all remote assets from SQLite database for rendering in the gallery
  async getRemoteAssets({ strict = false } = {}) {
    if (!this.db) {
      if (strict) throw new Error('Photo library database is unavailable.');
      return [];
    }
    try {
      const rows = await this.db.getAllAsync(
        `SELECT hash, filename, ${this._originalNameColumn()}, createTime, mediaType, isFavorite, localCachePath FROM MediaAsset WHERE isLocal = 0 ORDER BY createTime DESC`
      );
      return rows.map(r => ({
        id: `remote-${r.hash}`,
        hash: r.hash,
        filename: r.filename,
        originalName: r.originalName || null,
        creationTime: r.createTime || 0,
        mediaType: r.mediaType || 'photo',
        isFavorite: r.isFavorite === 1,
        localCachePath: r.localCachePath
      }));
    } catch (error) {
      console.error('[AssetDBService] Failed to get remote assets:', error);
      if (strict) throw error;
      return [];
    }
  }

  async getAssetsByHashes(hashes) {
    if (!this.db || !hashes || hashes.length === 0) return [];
    try {
      const results = [];
      const CHUNK_SIZE = 400; // SQLite limit is usually 999 vars
      for (let i = 0; i < hashes.length; i += CHUNK_SIZE) {
        const chunk = hashes.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const bindArgs = chunk.map(h => h.toLowerCase());
        
        const rows = await this.db.getAllAsync(
          `SELECT hash, filename, ${this._originalNameColumn()}, createTime, mediaType, isFavorite, localCachePath
           FROM MediaAsset
           WHERE hash IN (${placeholders}) OR id IN (${placeholders})
           ORDER BY createTime DESC`,
          bindArgs.concat(bindArgs)
        );
        
        if (rows) {
          results.push(...rows.map(r => ({
            id: r.hash,
            hash: r.hash,
            filename: r.filename,
            originalName: r.originalName || null,
            creationTime: r.createTime,
            mediaType: r.mediaType,
            isFavorite: Boolean(r.isFavorite),
            localCachePath: r.localCachePath
          })));
        }
      }
      return results;
    } catch (e) {
      console.error('[AssetDB] getAssetsByHashes error', e);
      return [];
    }
  }

  // Get total count of remote assets in SQLite database
  async getRemoteAssetsCount() {
    if (!this.db) return 0;
    try {
      const result = await this.db.getFirstAsync(
        `SELECT COUNT(*) as count FROM MediaAsset WHERE isLocal = 0`
      );
      return result ? result.count : 0;
    } catch (error) {
      console.error('[AssetDBService] Failed to get remote assets count:', error);
      return 0;
    }
  }

  // Batch update remote assets' filename and mediaType (data healer)
  async updateRemoteAssetFilenames(updates) {
    if (!this.db || !updates || updates.length === 0) return;

    try {
      const chunkSize = 50;
      for (let i = 0; i < updates.length; i += chunkSize) {
        const chunk = updates.slice(i, i + chunkSize);
        await this.db.withExclusiveTransactionAsync(async () => {
          const statement = await this.db.prepareAsync(`
            UPDATE MediaAsset SET filename = ?, mediaType = ? WHERE id = ?
          `);
          try {
            for (const update of chunk) {
              statement.executeSync(
                update.filename,
                update.mediaType,
                update.hash
              );
            }
          } finally {
            await statement.finalizeAsync();
          }
        });
        if (i + chunkSize < updates.length) {
          await new Promise(resolve => setTimeout(resolve, 5));
              await TaskSchedulerService.waitUntilIdle();
        }
      }
      console.log(`[AssetDBService] Healed filenames for ${updates.length} remote assets.`);
    } catch (error) {
      console.error('[AssetDBService] Failed to update remote asset filenames:', error);
    }
  }

  // Batch repair remote assets' createTime, filename, and mediaType
  async repairRemoteAssetTimestamps(updates) {
    if (!this.db || !updates || updates.length === 0) return;

    try {
      const chunkSize = 50;
      for (let i = 0; i < updates.length; i += chunkSize) {
        const chunk = updates.slice(i, i + chunkSize);
        await this.db.withExclusiveTransactionAsync(async () => {
          const statement = await this.db.prepareAsync(`
            UPDATE MediaAsset SET createTime = ?, filename = ?, mediaType = ? WHERE id = ?
          `);
          try {
            for (const update of chunk) {
              statement.executeSync(
                update.creationTime,
                update.filename,
                update.mediaType,
                update.hash
              );
            }
          } finally {
            await statement.finalizeAsync();
          }
        });
        if (i + chunkSize < updates.length) {
          await new Promise(resolve => setTimeout(resolve, 5));
              await TaskSchedulerService.waitUntilIdle();
        }
      }
      console.log(`[AssetDBService] Repaired database timestamps for ${updates.length} remote assets.`);
    } catch (error) {
      console.error('[AssetDBService] Failed to repair remote asset timestamps:', error);
    }
  }

  /**
   * Sets the favorite status of an asset by hash.
   * @param {string} hash - The SHA1 hash of the asset.
   * @param {boolean} isFavorite - The desired favorite status.
   */
  async setAssetFavoriteStatus(hash, isFavorite) {
    if (!this.db) return;
    try {
      await this.db.runAsync(
        `UPDATE MediaAsset SET isFavorite = ? WHERE hash = ?`,
        [isFavorite ? 1 : 0, hash]
      );
    } catch (e) {
      console.error(`Failed to update favorite status for ${hash}:`, e);
    }
  }

  /**
   * Synchronizes the favorite status from the server to the local database.
   * @param {Array<string>} favHashes - Array of asset hashes that are currently favorited on the server.
   */
  async syncFavoriteStatus(favHashes) {
    if (!this.db) return;
    try {
      // 1. Reset all remote assets to not favorite
      await this.db.execAsync(`UPDATE MediaAsset SET isFavorite = 0 WHERE isLocal = 0`);
      
      // 2. Set the favorited ones in chunks of 500 to avoid SQLite parameter limits
      if (favHashes && favHashes.length > 0) {
        for (let i = 0; i < favHashes.length; i += 500) {
          const chunk = favHashes.slice(i, i + 500);
          const placeholders = chunk.map(() => '?').join(',');
          await this.db.runAsync(
            `UPDATE MediaAsset SET isFavorite = 1 WHERE hash IN (${placeholders}) AND isLocal = 0`,
            chunk
          );
        }
      }
    } catch (e) {
      console.error(`[AssetDBService] Failed to sync favorite status:`, e);
    }
  }

  // --- Offline Favorites Caching ---

  async updateAssetCachePath(hash, localCachePath) {
    if (!this.db) return;
    try {
      await this.db.runAsync(
        `UPDATE MediaAsset SET localCachePath = ? WHERE id = ?`,
        [localCachePath, hash]
      );
    } catch (error) {
      console.error(`[AssetDBService] Failed to update cache path for ${hash}:`, error);
    }
  }

  async getFavoriteAssetsToCache() {
    if (!this.db) return [];
    try {
      const rows = await this.db.getAllAsync(
        // Photos only: nothing shows a video's offline copy (every reader skips localCachePath
        // for videos), and the copy used to be the whole video.
        `SELECT hash, filename, mediaType FROM MediaAsset WHERE isLocal = 0 AND isFavorite = 1 AND localCachePath IS NULL AND COALESCE(mediaType, '') != 'video'`
      );
      return rows;
    } catch (error) {
      console.error('[AssetDBService] Failed to get favorite assets to cache:', error);
      return [];
    }
  }

  async getFavoriteAssets() {
    if (!this.db) return [];
    try {
      const rows = await this.db.getAllAsync(
        `SELECT hash, filename, localCachePath FROM MediaAsset WHERE isLocal = 0 AND isFavorite = 1`
      );
      return rows;
    } catch (error) {
      console.error('[AssetDBService] Failed to get favorite assets:', error);
      return [];
    }
  }

  async getRemoteAssetDetails(hash) {
    if (!this.db) return null;
    try {
      return await this.db.getFirstAsync(
        `SELECT isFavorite, localCachePath FROM MediaAsset WHERE id = ?`,
        [hash]
      );
    } catch (error) {
      console.error(`[AssetDBService] Failed to get details for ${hash}:`, error);
      return null;
    }
  }

  async deleteAsset(idOrHash) {
    if (!this.db) return;
    try {
      console.log(`[AssetDBService] Deleting asset from SQLite: ${idOrHash}`);
      await this.db.runAsync(
        'DELETE FROM MediaAsset WHERE id = ? OR hash = ?',
        [idOrHash, idOrHash]
      );
    } catch (error) {
      console.error('[AssetDBService] Failed to delete asset from SQLite:', error);
    }
  }

  // Get all assets with a valid phash for duplicate detection (excluding ignored ones)
  async getAssetsWithPHash() {
    if (!this.db) return [];
    try {
      const rows = await this.db.getAllAsync(`
        SELECT id, hash, isLocal, filename, createTime, mediaType, phash, localCachePath, metadata 
        FROM MediaAsset 
        WHERE phash IS NOT NULL AND phash != "" AND phash != "failed" AND phash != "none"
          AND id NOT IN (SELECT assetId FROM IgnoredDuplicate)
          AND (hash IS NULL OR hash NOT IN (SELECT assetId FROM IgnoredDuplicate))
        ORDER BY createTime DESC
      `);
      return rows;
    } catch (error) {
      console.error('[AssetDBService] Failed to get assets with phash:', error);
      return [];
    }
  }

  // Mark assets as ignored so they don't show up in duplicate list
  async ignoreAssetsForDuplicates(assetIds) {
    if (!this.db || !assetIds || assetIds.length === 0) return;
    try {
      const chunkSize = 50;
      for (let i = 0; i < assetIds.length; i += chunkSize) {
        const chunk = assetIds.slice(i, i + chunkSize);
        await this.db.withExclusiveTransactionAsync(async () => {
          const statement = await this.db.prepareAsync('INSERT OR IGNORE INTO IgnoredDuplicate (assetId) VALUES (?)');
          try {
            for (const id of chunk) {
              if (id) statement.executeSync(id);
            }
          } finally {
            await statement.finalizeAsync();
          }
        });
        if (i + chunkSize < assetIds.length) {
          await new Promise(resolve => setTimeout(resolve, 5));
              await TaskSchedulerService.waitUntilIdle();
        }
      }
      console.log(`[AssetDBService] Ignored ${assetIds.length} assets for duplicates.`);
    } catch (error) {
      console.error('[AssetDBService] Failed to ignore assets for duplicates:', error);
    }
  }

  // Save OCR text extracted for an asset
  async saveAssetOCR(idOrHash, ocrText) {
    if (!this.db) return;
    try {
      await this.db.runAsync(
        'UPDATE MediaAsset SET ocrText = ? WHERE id = ? OR hash = ?',
        [ocrText, idOrHash, idOrHash]
      );
    } catch (error) {
      console.error('[AssetDBService] Failed to save asset OCR text:', error);
    }
  }

  // Save geocoded location for an asset
  async saveAssetLocation(id, location, locationPinyin) {
    if (!this.db) return;
    try {
      if (locationPinyin == null) {
        // The pinyin search key, when the caller didn't work it out (the photo viewer).
        const combined = [location.city, location.region, location.country].filter(Boolean).join(' ');
        locationPinyin = combined ? pinyin(combined, { toneType: 'none', type: 'array' }).join('') : null;
      }
      await this.db.runAsync(
        'UPDATE MediaAsset SET locationCity = ?, locationState = ?, locationCountry = ?, locationPinyin = ?, locationChecked = 1 WHERE id = ?',
        [location.city || null, location.region || null, location.country || null, locationPinyin || null, id]
      );
    } catch (error) {
      console.error('[AssetDBService] Failed to save asset location:', error);
    }
  }

  // Where a photo was taken, for the photo viewer. Returns null when the database doesn't know
  // yet, { none: true } when it knows the photo has no location (hasGeo = -1), else the row id,
  // coordinates and the place name once the place-name pass has looked it up. A photo can have
  // two rows (its phone id and its hash), so the most informative row wins.
  async getAssetLocation(id, hash) {
    if (!this.db) return null;
    try {
      const keys = [id, hash].filter(Boolean);
      if (keys.length === 0) return null;
      const placeholders = keys.map(() => '?').join(',');
      const rows = await this.db.getAllAsync(
        `SELECT id, hasGeo, latitude, longitude, locationCity, locationState, locationCountry FROM MediaAsset
         WHERE id IN (${placeholders}) OR hash IN (${placeholders})
         ORDER BY (locationCity IS NOT NULL OR locationCountry IS NOT NULL) DESC`,
        [...keys, ...keys]
      );
      const row = rows.find(r => r.hasGeo === 1);
      if (!row) {
        // "None" only when every row has been read and has none: a row not read yet (0) may
        // still have coordinates (a server photo whose GPS sync hasn't reached it).
        return rows.length > 0 && rows.every(r => r.hasGeo === -1) ? { none: true } : null;
      }
      return {
        id: row.id,
        latitude: row.latitude,
        longitude: row.longitude,
        city: row.locationCity,
        region: row.locationState,
        country: row.locationCountry,
      };
    } catch (error) {
      console.error('[AssetDBService] Failed to read asset location:', error);
      return null;
    }
  }

  // Mark geocoding checked (failed or no coordinates)
  async markLocationChecked(id) {
    if (!this.db) return;
    try {
      await this.db.runAsync(
        'UPDATE MediaAsset SET locationChecked = 1 WHERE id = ?',
        [id]
      );
    } catch (error) {
      console.error('[AssetDBService] Failed to mark location checked:', error);
    }
  }

  // Fetch unique location suggestions matching text, or top 5 if text is empty
  async getLocationSuggestions(text) {
    if (!this.db) return [];
    try {
      if (!text || text.trim().length === 0) {
        // Return top 5 most frequent cities when search is empty
        const rows = await this.db.getAllAsync(`
          SELECT locationCity AS name, 'city' AS type 
          FROM MediaAsset 
          WHERE locationCity IS NOT NULL 
          GROUP BY locationCity 
          ORDER BY COUNT(*) DESC 
          LIMIT 5
        `);
        return rows;
      }
      const cleanText = text.trim();
      const match = `%${cleanText}%`;
      const pinyinText = pinyin(cleanText, { toneType: 'none', type: 'array' }).join('');
      const pinyinMatch = `%${pinyinText}%`;
      
      const rows = await this.db.getAllAsync(`
        SELECT DISTINCT locationCity AS name, 'city' AS type FROM MediaAsset WHERE (locationCity LIKE ? OR locationPinyin LIKE ? OR locationCity LIKE ? OR locationPinyin LIKE ?) AND locationCity IS NOT NULL
        UNION
        SELECT DISTINCT locationState AS name, 'state' AS type FROM MediaAsset WHERE (locationState LIKE ? OR locationPinyin LIKE ? OR locationState LIKE ? OR locationPinyin LIKE ?) AND locationState IS NOT NULL
        UNION
        SELECT DISTINCT locationCountry AS name, 'country' AS type FROM MediaAsset WHERE (locationCountry LIKE ? OR locationPinyin LIKE ? OR locationCountry LIKE ? OR locationPinyin LIKE ?) AND locationCountry IS NOT NULL
        LIMIT 6
      `, [match, match, pinyinMatch, pinyinMatch, match, match, pinyinMatch, pinyinMatch, match, match, pinyinMatch, pinyinMatch]);
      return rows;
    } catch (e) {
      console.error('[AssetDBService] Failed to get location suggestions:', e);
      return [];
    }
  }

  // Save/merge metadata for an asset
  async saveAssetMetadata(idOrHash, newMetadata) {
    if (!this.db) return;
    try {
      const row = await this.db.getFirstAsync(
        'SELECT metadata FROM MediaAsset WHERE id = ? OR hash = ?',
        [idOrHash, idOrHash]
      );
      let existingMeta = {};
      if (row && row.metadata) {
        try {
          existingMeta = JSON.parse(row.metadata);
        } catch (e) {
          // ignore parsing error for malformed string
        }
      }
      const mergedMeta = { ...existingMeta, ...newMetadata };
      await this.db.runAsync(
        'UPDATE MediaAsset SET metadata = ? WHERE id = ? OR hash = ?',
        [JSON.stringify(mergedMeta), idOrHash, idOrHash]
      );
    } catch (error) {
      console.error('[AssetDBService] Failed to save asset metadata:', error);
    }
  }

  // Bulk delete assets from SQLite database in a single transaction
  async deleteAssets(idsOrHashes) {
    if (!this.db || !idsOrHashes || idsOrHashes.length === 0) return;
    try {
      const chunkSize = 50;
      for (let i = 0; i < idsOrHashes.length; i += chunkSize) {
        const chunk = idsOrHashes.slice(i, i + chunkSize);
        await this.db.withExclusiveTransactionAsync(async () => {
          const statement = await this.db.prepareAsync('DELETE FROM MediaAsset WHERE id = ? OR hash = ?');
          try {
            for (const id of chunk) {
              if (id) statement.executeSync(id, id);
            }
          } finally {
            await statement.finalizeAsync();
          }
        });
        if (i + chunkSize < idsOrHashes.length) {
          await new Promise(resolve => setTimeout(resolve, 5));
              await TaskSchedulerService.waitUntilIdle();
        }
      }
      console.log(`[AssetDBService] Bulk deleted ${idsOrHashes.length} assets from SQLite.`);
    } catch (error) {
      console.error('[AssetDBService] Failed to bulk delete assets from SQLite:', error);
    }
  }

  async clearFaceData() {
    await this.initPromise;
    try {
      await this.db.execAsync('UPDATE MediaAsset SET faceRecVersion = 0');
      console.log('[AssetDBService] Cleared all local face detection records (faceRecVersion = 0)');
    } catch (error) {
      console.error('[AssetDBService] Failed to clear face data:', error);
      throw error;
    }
  }
}

export default new AssetDBService();
