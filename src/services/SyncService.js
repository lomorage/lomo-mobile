import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system/legacy';
import axios from 'axios';
import AuthService from './AuthService';
import MediaService from './MediaService';
import AssetDBService from './AssetDBService';
import MetricsTracker from '../utils/MetricsTracker';
import * as SecureStore from 'expo-secure-store';
import { AppState } from 'react-native';
import TaskSchedulerService from './TaskSchedulerService';
import ThumbnailLoadTracker from './ThumbnailLoadTracker';
import { isVideoExtension } from '../utils/mediaType';
import { parseBackendDate } from '../utils/backendDate';
import { shortKey } from '../utils/shortKey';



class MerkleNode {
  constructor(id = null, hash = null) {
    this.id = id;
    this.hash = hash;
    this.tag = null;
    // Asset level only: the file's name on the phone that backed it up, when lomod knows it.
    this.origName = null;
    this.date = null;
    this.children = []; // nodeListOrdered in Swift
    this.parentNode = null;
  }

  setTag(tag) {
    this.tag = tag;
  }

  setDate(date) {
    this.date = date;
  }

  setHash(id, hash) {
    if (this.id === null) {
      this.id = id;
    }
    if (hash !== null) {
      this.hash = hash;
    }
  }

  addChild(child) {
    child.parentNode = this;
    // Keep children ordered by ID (default for Year/Month/Day)
    const index = this.children.findIndex(c => c.id > child.id);
    if (index === -1) {
      this.children.push(child);
    } else {
      this.children.splice(index, 0, child);
    }
    return child;
  }

  getChild(id) {
    return this.children.find(c => c.id === id);
  }

  async updateHash() {
    if (this.children.length > 0) {
      // Recursively update children first
      for (const child of this.children) {
        await child.updateHash();
      }

      // Day nodes children (Assets) are sorted by Val (Hash) in Swift
      // For ID-indexed levels, we sort by ID. For Asset level, we sort by Hash.
      const isLevelAsset = this.children[0]?.tag !== null;
      const sorted = [...this.children].sort((a, b) => {
        if (isLevelAsset) return a.hash < b.hash ? -1 : 1;
        return a.id < b.id ? -1 : 1;
      });

      let concatHashStr = "";
      for (const child of sorted) {
        if (child.hash) {
          concatHashStr += child.hash;
        }
      }

      if (concatHashStr) {
        this.hash = await Crypto.digestStringAsync(
          Crypto.CryptoDigestAlgorithm.SHA1,
          concatHashStr
        );
      }
    }
    return this.hash;
  }

  /**
   * Serializes the node for caching
   */
  toJSON() {
    return {
      id: this.id,
      hash: this.hash,
      tag: this.tag,
      ...(this.origName ? { origName: this.origName } : {}),
      date: this.date,
      children: this.children.map(c => c.toJSON())
    };
  }

  /**
   * Compares two lists of nodes and returns (upload, download, pending).
   * Defined on MerkleNode so it's callable on any level node (year, month, day).
   */
  compareNodeList(localNodes, remoteNodes, compareKey = 'id') {
    const upload = [];
    const download = [];
    const pending = [];

    const localSorted = [...localNodes].sort((a, b) => (a[compareKey] < b[compareKey] ? -1 : 1));
    const remoteSorted = [...remoteNodes].sort((a, b) => (a[compareKey] < b[compareKey] ? -1 : 1));

    let i = 0, j = 0;
    while (i < localSorted.length && j < remoteSorted.length) {
      const local = localSorted[i];
      const remote = remoteSorted[j];

      if (local[compareKey] < remote[compareKey]) {
        upload.push(local);
        i++;
      } else if (local[compareKey] > remote[compareKey]) {
        download.push(remote);
        j++;
      } else {
        const localHash = local.hash?.toLowerCase();
        const remoteHash = remote.hash?.toLowerCase();
        // If either hash is missing or they differ, treat as pending (needs drill-down)
        if (!localHash || !remoteHash || localHash !== remoteHash) {
          pending.push({ local, remote });
        }
        i++;
        j++;
      }
    }

    while (i < localSorted.length) upload.push(localSorted[i++]);
    while (j < remoteSorted.length) download.push(remoteSorted[j++]);

    return { upload, download, pending };
  }

  /**
   * Deserializes from cache
   */
  static fromJSON(data) {
    const node = new MerkleNode(data.id, data.hash);
    node.tag = data.tag;
    node.origName = data.origName || null;
    node.date = parseBackendDate(data.date);
    if (data.children) {
      node.children = data.children.map(c => {
        const child = MerkleNode.fromJSON(c);
        child.parentNode = node;
        return child;
      });
    }
    return node;
  }

  /**
   * Deserializes from cache asynchronously to prevent blocking the JS thread (ANR).
   * Yields control back to the event loop every 1000 nodes.
   */
  static async fromJSONAsync(data, yieldCounterRef = { count: 0 }) {
    yieldCounterRef.count++;
    if (yieldCounterRef.count % 1000 === 0) {
      // Yield to JS event loop
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    const node = new MerkleNode(data.id, data.hash);
    node.tag = data.tag;
    node.origName = data.origName || null;
    node.date = parseBackendDate(data.date);
    if (data.children) {
      const children = [];
      for (const c of data.children) {
        const child = await MerkleNode.fromJSONAsync(c, yieldCounterRef);
        child.parentNode = node;
        children.push(child);
      }
      node.children = children;
    }
    return node;
  }
}

class AssetMerkleRoot extends MerkleNode {
  constructor() {
    super('root', null);
    this.assetsMap = new Map();
  }

  // Hierarchical addition: Year -> Month -> Day -> Asset
  addAsset(year, month, day, assetHash, assetId, date, origName = null) {
    const normalizedHash = assetHash.toLowerCase();

    // Fast O(1) duplicate check across the entire tree
    let assetNode = this.assetsMap.get(normalizedHash);
    if (assetNode) return assetNode;

    const yearNode = this.getChild(year) || this.addChild(new MerkleNode(year, null));
    const monthNode = yearNode.getChild(month) || yearNode.addChild(new MerkleNode(month, null));
    const dayNode = monthNode.getChild(day) || monthNode.addChild(new MerkleNode(day, null));

    assetNode = new MerkleNode(day, normalizedHash);
    assetNode.setTag(assetId);
    assetNode.setDate(date);
    assetNode.origName = origName || null;

    // Keep children ordered by hash (Asset level)
    const index = dayNode.children.findIndex(c => c.hash > normalizedHash);
    if (index === -1) {
      dayNode.children.push(assetNode);
    } else {
      dayNode.children.splice(index, 0, assetNode);
    }
    assetNode.parentNode = dayNode;
    this.assetsMap.set(normalizedHash, assetNode);

    return assetNode;
  }

  getNodeByHash(hash) {
    if (!hash) return null;
    return this.assetsMap.get(hash.toLowerCase());
  }

  updateAssetsMap() {
    this.assetsMap.clear();
    this._traverseAndMap(this);
  }

  _traverseAndMap(node) {
    if (node.tag) {
      this.assetsMap.set(node.hash.toLowerCase(), node);
      return;
    }
    node.children.forEach(c => this._traverseAndMap(c));
  }

  static fromJSON(data) {
    const root = new AssetMerkleRoot();
    root.id = data.id;
    root.hash = data.hash;
    if (data.children) {
      root.children = data.children.map(c => {
        const child = MerkleNode.fromJSON(c);
        child.parentNode = root;
        return child;
      });
    }
    root.updateAssetsMap();
    return root;
  }

  static async fromJSONAsync(data) {
    const root = new AssetMerkleRoot();
    root.id = data.id;
    root.hash = data.hash;

    const yieldCounterRef = { count: 0 };
    if (data.children) {
      const children = [];
      for (const c of data.children) {
        const child = await MerkleNode.fromJSONAsync(c, yieldCounterRef);
        child.parentNode = root;
        children.push(child);
      }
      root.children = children;
    }
    root.updateAssetsMap();
    return root;
  }


  findDiff(otherTree) {
    const uploadAssets = [];
    const downloadAssets = [];

    const yearDiff = this.compareNodeList(this.children, otherTree.children, 'id');

    yearDiff.upload.forEach(yearNode => this._collectAssets(yearNode, uploadAssets));
    yearDiff.download.forEach(yearNode => this._collectAssets(yearNode, downloadAssets));

    yearDiff.pending.forEach(({ local, remote }) => {
      const monthDiff = this.compareNodeList(local.children, remote.children, 'id');

      monthDiff.upload.forEach(node => this._collectAssets(node, uploadAssets));
      monthDiff.download.forEach(node => this._collectAssets(node, downloadAssets));

      monthDiff.pending.forEach(({ local: lMonth, remote: rMonth }) => {
        const dayDiff = this.compareNodeList(lMonth.children, rMonth.children, 'id');

        dayDiff.upload.forEach(node => this._collectAssets(node, uploadAssets));
        dayDiff.download.forEach(node => this._collectAssets(node, downloadAssets));

        dayDiff.pending.forEach(({ local: lDay, remote: rDay }) => {
          const assetDiff = this.compareNodeList(lDay.children, rDay.children, 'hash');
          assetDiff.upload.forEach(node => uploadAssets.push(node));
          assetDiff.download.forEach(node => downloadAssets.push(node));
        });
      });
    });

    return { uploadAssets, downloadAssets };
  }

  _collectAssets(node, list) {
    if (node.tag) {
      list.push(node);
      return;
    }
    node.children.forEach(child => this._collectAssets(child, list));
  }
}

class SyncService {
  constructor() {
    this.localTree = new AssetMerkleRoot();
    this.remoteTree = new AssetMerkleRoot();
    this.localHashCache = {};
    this.isSyncing = false;
    // Tracks whether we've attempted to hydrate remoteTree from the on-disk
    // cache yet this session. Separate from checking `this.remoteTree` itself,
    // since the constructor already gives it a real (empty) AssetMerkleRoot --
    // `!this.remoteTree` was never true, so the disk cache was never read and
    // every launch treated the tree as empty, forcing a full resync of every
    // month even when nothing had changed.
    this._remoteTreeLoadedFromDisk = false;
    // fetchRemoteOverview(): the fetch running now, and the one queued behind it.
    this._overviewRunning = null;
    this._overviewQueued = null;
  }

  async clearCache() {
    await this.clearLocalHashCache();
    await this.clearRemoteTreeCache();
  }

  async clearLocalHashCache() {
    const cacheDir = this.getCacheDir();
    if (!cacheDir) return;
    try {
      const path = `${cacheDir}local_hash_cache_v2.json`;
      const info = await FileSystem.getInfoAsync(path);
      if (info.exists) {
        await FileSystem.deleteAsync(path);
        console.log('[SyncService] Legacy local hash cache JSON cleared');
      }

      // Also clear DB hashes for local assets
      await AssetDBService.init();
      if (AssetDBService.db) {
        await AssetDBService.db.runAsync('UPDATE MediaAsset SET hash = NULL, hashModificationTime = NULL WHERE isLocal = 1');
        console.log('[SyncService] SQLite local hash cache cleared');
      }
      this.localHashCache = {};
    } catch (e) {
      console.error('[SyncService] Failed to clear local hash cache', e);
    }
  }

  async loadLocalHashCache() {
    await AssetDBService.init();
    this.localHashCache = await AssetDBService.getLocalHashesMap();
  }

  async saveLocalHashCache() {
    // Deprecated: No-op. Persisting is now done incrementally via AssetDBService.updateAssetHash
  }

  // Returns whether the file is gone too. The tree in memory is emptied either way.
  async clearRemoteTreeCache() {
    this.remoteTree = new AssetMerkleRoot();
    // We just explicitly emptied it -- nothing to hydrate from disk anymore
    // this session, so don't let the next fetchRemoteOverview try to load
    // the file we just deleted.
    this._remoteTreeLoadedFromDisk = true;
    const cacheDir = this.getCacheDir();
    if (!cacheDir) return true;
    try {
      const path = `${cacheDir}remote_tree_v2.json`;
      const info = await FileSystem.getInfoAsync(path);
      if (info.exists) {
        await FileSystem.deleteAsync(path);
        console.log('[SyncService] Remote tree cache cleared');
      }
      return true;
    } catch (e) {
      console.error('[SyncService] Failed to clear remote tree cache', e);
      return false;
    }
  }

  async getCacheStats() {
    const cacheDir = this.getCacheDir();
    if (!cacheDir) return { local: 0, remote: 0 };

    const stats = { local: 0, remote: 0 };
    try {
      const localInfo = await FileSystem.getInfoAsync(`${cacheDir}local_hash_cache_v2.json`);
      if (localInfo.exists) stats.local = localInfo.size;

      const remoteInfo = await FileSystem.getInfoAsync(`${cacheDir}remote_tree_v2.json`);
      if (remoteInfo.exists) stats.remote = remoteInfo.size;
    } catch (e) {
      console.error('[SyncService] Failed to get cache stats', e);
    }
    return stats;
  }

  async ensureCacheDir() {
    const cacheDir = this.getCacheDir();
    if (!cacheDir) return false;
    try {
      const info = await FileSystem.getInfoAsync(cacheDir);
      if (!info.exists) {
        await FileSystem.makeDirectoryAsync(cacheDir, { intermediates: true });
      }
      return true;
    } catch (e) {
      console.error('[SyncService] Failed to ensure cache directory', e);
      return false;
    }
  }

  getCacheDir() {
    const docDir = FileSystem.documentDirectory;
    if (!docDir) {
      return null;
    }
    return docDir + (docDir.endsWith('/') ? '' : '/') + 'merkle/';
  }


  async precalculateHashes(assets, onProgress) {
    return await MetricsTracker.measure('SyncService_precalculateHashes', async () => {
      console.log(`Pre-calculating hashes for ${assets.length} assets...`);
      await this.loadLocalHashCache();
      const localHashMap = this.localHashCache;
      let hashedCount = 0;
      let completedCount = 0;
      let lastUiUpdateTime = Date.now();
      let lastActualUiUpdateTime = Date.now();

      // Reduce default concurrency to 2 to prevent starving the UI thread and JS thread.
      // 5 concurrent heavy native threads doing SHA1 + I/O causes severe UI scrolling stutter.
      let hashConcurrency = 2;
      try {
        const savedConfig = await SecureStore.getItemAsync('lomorage_hash_concurrency');
        if (savedConfig) hashConcurrency = parseInt(savedConfig, 10);
      } catch (e) { }

      let currentIndex = 0;

      const worker = async () => {
        let loopsSinceYield = 0;
        let didHash = false;
        while (currentIndex < assets.length) {
          loopsSinceYield++;
          didHash = false;

          const asset = assets[currentIndex++];
          if (!asset) break;

          if (!asset.uri && !asset.localUri) {
            console.warn(`[SyncService] Asset ${asset.id} has no URI, skipping hash calculation`);
            completedCount++;
            continue;
          }

          let hash = asset.hash;
          if (!hash) {
            const cached = localHashMap[asset.id];
            if (cached && Math.floor(cached.modificationTime) === Math.floor(asset.modificationTime)) {
              hash = cached.hash;
            } else {
              // Actual file I/O + SHA-1 — yield 20ms after this to keep UI responsive.
              didHash = true;
              try {
                let uri = asset.uri || asset.localUri;
                hash = await MediaService.calculateHash(uri, true); // silent log

                if (!hash) {
                  const info = await MediaService.getAssetInfo(asset.id);
                  if (info) {
                    const fallbackUri = info.uri || info.localUri;
                    if (fallbackUri) {
                      hash = await MediaService.calculateHash(fallbackUri, true);
                    }
                  }
                }
              } catch (hashError) {
                console.error(`[SyncService] Error during hash calculation for ${asset.id}:`, hashError);
              }

              if (hash) {
                localHashMap[asset.id] = {
                  hash,
                  modificationTime: asset.modificationTime
                };

                // Update DB incrementally
                await AssetDBService.updateAssetHash(asset.id, hash, asset.modificationTime);
              }
            }
          }

          if (hash) {
            hashedCount++;
            asset.hash = hash.toLowerCase(); // Persist back to asset
          }
          completedCount++;

          if (onProgress) {
            const now = Date.now();
            if (now - lastUiUpdateTime > 250 || completedCount === assets.length) {
              lastUiUpdateTime = now;
              const shouldTriggerUi = (now - lastActualUiUpdateTime > 3000) || (completedCount === assets.length);
              if (shouldTriggerUi) {
                lastActualUiUpdateTime = now;
              }
              onProgress({
                current: completedCount,
                total: assets.length,
                triggerUiUpdate: shouldTriggerUi
              });
            }
          }

          if (didHash) {
            // After actual SHA-1 I/O, yield 20ms to prevent native thread from starving the UI.
            loopsSinceYield = 0;
            await new Promise(resolve => setTimeout(resolve, 20));
            await TaskSchedulerService.waitUntilIdle();
          } else if (loopsSinceYield >= 50) {
            // Pure cache hits: just release the event loop briefly every 50 iterations (no sleep).
            loopsSinceYield = 0;
            await new Promise(resolve => setTimeout(resolve, 0));
            await TaskSchedulerService.waitUntilIdle();
          }
        }
      };

      const workers = [];
      for (let i = 0; i < hashConcurrency; i++) {
        workers.push(worker());
      }
      console.log(`[SyncService] Waiting for ${hashConcurrency} precalculate workers to finish...`);
      await Promise.all(workers);
      console.log(`[SyncService] All precalculate workers finished.`);

      // Sync the uploaded status now that local hashes are assigned
      await AssetDBService.syncUploadedStatus();
      // Reload cache to give fast UI access to the new 'uploaded' flags
      await this.loadLocalHashCache();

      console.log(`[SyncService] Pre-calculated hashes for ${hashedCount}/${assets.length} assets`);
    });
  }

  async buildLocalTree(assets, onProgress) {
    return await MetricsTracker.measure('SyncService_buildLocalTree', async () => {
      console.log(`Building local Merkle Tree for ${assets.length} assets...`);
      const root = new AssetMerkleRoot();

      await this.loadLocalHashCache();
      const localHashMap = this.localHashCache;
      let hashedCount = 0;

      for (let i = 0; i < assets.length; i++) {
        // Yield to the JS event loop every 500 iterations to prevent blocking during tree construction
        if (i % 500 === 0) {
          await new Promise(resolve => setTimeout(resolve, 0));
          await TaskSchedulerService.waitUntilIdle();
        }
        const asset = assets[i];
        let hash = asset.hash;

        if (!hash) {
          const cached = localHashMap[asset.id];
          if (cached && Math.floor(cached.modificationTime) === Math.floor(asset.modificationTime)) {
            hash = cached.hash;
          }
        }

        if (hash) {
          hashedCount++;
          const lowerHash = hash.toLowerCase();
          asset.hash = lowerHash;

          const time = asset.creationTime || asset.modificationTime || Date.now();
          const date = new Date(time);
          const year = date.getUTCFullYear();
          const month = date.getUTCMonth() + 1;
          const day = date.getUTCDate();

          root.addAsset(year, month, day, lowerHash, asset.id, date);
        }
      }

      console.log(`[SyncService] Built local tree with ${hashedCount}/${assets.length} hashed assets`);
      await root.updateHash();
      this.localTree = root;
      return root;
    });
  }

  async saveRemoteTree() {
    if (!(await this.ensureCacheDir())) return;
    const cacheDir = this.getCacheDir();

    try {
      console.log('[SyncService] Saving remote tree: checking info');
      const info = await FileSystem.getInfoAsync(cacheDir);
      if (!info.exists) {
        console.log('[SyncService] Saving remote tree: creating directory');
        await FileSystem.makeDirectoryAsync(cacheDir, { intermediates: true });
      }
      console.log('[SyncService] Saving remote tree: serializing');
      const jsonData = this.remoteTree.toJSON();
      const data = JSON.stringify(jsonData);
      console.log(`[SyncService] Saving remote tree: writing ${data.length} bytes`);
      await FileSystem.writeAsStringAsync(`${cacheDir}remote_tree_v2.json`, data);
      console.log('[SyncService] Saving remote tree: success');
    } catch (e) {
      console.error('[SyncService] Failed to save remote tree error:', e);
      if (e instanceof Error) {
        console.error('[SyncService] Error message:', e.message);
        console.error('[SyncService] Stack trace:', e.stack);
      }
    }
  }

  async loadRemoteTree() {
    const cacheDir = this.getCacheDir();
    if (!cacheDir) return false;

    try {
      const path = `${cacheDir}remote_tree_v2.json`;
      const info = await FileSystem.getInfoAsync(path);
      if (info.exists) {
        const data = await FileSystem.readAsStringAsync(path);
        this.remoteTree = await AssetMerkleRoot.fromJSONAsync(JSON.parse(data));

        // Trigger background migration & healing asynchronously so we don't block
        this._migrateAndHealRemoteAssets().catch(err => {
          console.error('[SyncService] Failed to migrate/heal remote assets:', err);
        });

        return true;
      }
    } catch (e) {
      console.warn('Failed to load remote tree', e);
    }
    return false;
  }

  async _migrateAndHealRemoteAssets() {
    if (!this.remoteTree) return;

    await AssetDBService.init();
    const sqlCount = await AssetDBService.getRemoteAssetsCount();
    const treeAssets = Array.from(this.remoteTree.assetsMap.values());

    console.log(`[SyncService] _migrateAndHealRemoteAssets: SQLite remote count=${sqlCount}, MerkleTree assets=${treeAssets.length}`);

    // Case 1: JSON to SQLite migration
    if (sqlCount === 0 && treeAssets.length > 0) {
      console.log('[SyncService] Migrating remote assets from JSON cache to SQLite...');
      // Same rules as a listing: names only for the account the cache is known to belong to,
      // and nothing once this sign-in is over.
      const session = AuthService.getSession();
      const applied = await AssetDBService.syncRemoteAssets(treeAssets, {
        withNames: await this._originalNamesOwned(),
        isCurrent: () => AuthService.getSession() === session,
      });
      if (applied === false) return;
      console.log('[SyncService] JSON to SQLite migration completed.');

      const { DeviceEventEmitter } = require('react-native');
      DeviceEventEmitter.emit('remoteAssetsUpdated');
      return;
    }

    // Case 2: Heal missing filenames in existing SQLite database
    if (sqlCount > 0 && treeAssets.length > 0) {
      const db = AssetDBService.db;
      if (!db) return;

      try {
        const nullRows = await db.getAllAsync(
          `SELECT id, hash FROM MediaAsset WHERE isLocal = 0 AND filename IS NULL`
        );

        if (nullRows && nullRows.length > 0) {
          console.log(`[SyncService] Found ${nullRows.length} legacy remote assets with NULL filenames in SQLite. Healing...`);
          const updates = [];

          for (const row of nullRows) {
            const node = this.remoteTree.getNodeByHash(row.hash);
            if (node) {
              const filename = node.tag || '';
              const mediaType = isVideoExtension(filename) ? 'video' : 'photo';
              updates.push({
                hash: row.hash,
                filename,
                mediaType
              });
            }
          }

          if (updates.length > 0) {
            await AssetDBService.updateRemoteAssetFilenames(updates);
            console.log(`[SyncService] Successfully healed ${updates.length} assets.`);
            const { DeviceEventEmitter } = require('react-native');
            DeviceEventEmitter.emit('remoteAssetsUpdated');
          }
        }

        // Heal remote assets with 0/null timestamps (reset by migration v13)
        const zeroTimeRows = await db.getAllAsync(
          `SELECT id, hash FROM MediaAsset WHERE isLocal = 0 AND (createTime = 0 OR createTime IS NULL)`
        );

        if (zeroTimeRows && zeroTimeRows.length > 0) {
          console.log(`[SyncService] Found ${zeroTimeRows.length} remote assets with 0 timestamps. Healing from remote tree...`);
          const updates = [];

          for (const row of zeroTimeRows) {
            const node = this.remoteTree.getNodeByHash(row.hash);
            if (node) {
              const filename = node.tag || '';
              const creationTime = node.date ? node.date.getTime() : 0;
              const mediaType = isVideoExtension(filename) ? 'video' : 'photo';
              updates.push({
                hash: row.hash,
                creationTime,
                filename,
                mediaType
              });
            }
          }

          if (updates.length > 0) {
            await AssetDBService.repairRemoteAssetTimestamps(updates);
            console.log(`[SyncService] Successfully healed ${updates.length} remote timestamps.`);
            const { DeviceEventEmitter } = require('react-native');
            DeviceEventEmitter.emit('remoteAssetsUpdated');
          }
        }
      } catch (e) {
        console.error('[SyncService] Error during auto-healing:', e);
      }
    }
  }

  /**
   * Fetches month-level Merkle tree from the server (no individual asset details).
   * This is a lightweight call that returns: { Hash, Years: [{ Year, Hash, Months: [{ Month, Hash }] }] }
   * Used for incremental updates: compare month hashes against cache to find changed months.
   */
  async fetchRemoteMonthLevel() {
    const url = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!url || !token) return null;

    try {
      // Without ?all=1, the backend returns only year/month level with hashes (no day/asset details)
      const response = await axios.get(`${url}/assets/merkletree`, {
        headers: { Authorization: `token=${token}` },
        timeout: 30000,
        skipAutoProbe: true,
        priority: 4,
        groupId: 'SyncService'
      });
      return response.data;
    } catch (e) {
      console.error('[SyncService] Failed to fetch month-level tree', e);
      if (e.response && e.response.status === 401) {
        const authError = new Error('Your session has expired. Please log out and log in again.');
        authError.isAuthError = true;
        throw authError;
      }
      const netError = new Error('Could not reach server. Check your connection and try again.');
      netError.isNetworkError = true;
      throw netError;
    }
  }

  /**
   * Retrieves and caches a pre-sorted array of remote assets mapped to UI format.
   * Eliminates O(N log N) sorting overhead from the UI thread.
   */
  getSortedRemoteAssets() {
    if (this._sortedRemoteAssetsCache) return this._sortedRemoteAssetsCache;

    const remoteAssets = Array.from(this.remoteTree?.assetsMap?.values() || []);

    this._sortedRemoteAssetsCache = remoteAssets.map(remote => ({
      id: remote.hash,
      uri: remote.tag,
      hash: remote.hash,
      status: 'remote',
      mediaType: isVideoExtension(remote.tag) ? 'video' : 'photo',
      creationTime: remote.date ? remote.date.getTime() : 0,
    })).sort((a, b) => b.creationTime - a.creationTime);

    return this._sortedRemoteAssetsCache;
  }

  /**
   * Incrementally updates the remote Merkle tree.
   * Strategy (matching iOS lomo-ios/AssetSync.swift):
   * 1. Fetch month-level hashes (lightweight, no individual assets)
   * 2. Compare each month's hash against cached tree
   * 3. Only fetch asset-level details for CHANGED months
   * 4. Reuse cached subtrees for UNCHANGED months
   * 
   * On first run (empty cache), this falls back to fetching all months.
   *
   * Calls don't overlap (two at once would both write the remote rows): a call made while
   * one is running waits for it and then runs once more, since the caller may need changes
   * the running fetch started too early to see (e.g. a backup that just finished). Every
   * call made meanwhile shares that one extra run.
   */
  fetchRemoteOverview() {
    if (this._overviewRunning) {
      if (!this._overviewQueued) {
        this._overviewQueued = this._overviewRunning.catch(() => {}).then(() => {
          this._overviewQueued = null;
          return this.fetchRemoteOverview();
        });
      }
      return this._overviewQueued;
    }
    this._overviewRunning = this._fetchRemoteOverviewNow().finally(() => {
      this._overviewRunning = null;
    });
    return this._overviewRunning;
  }

  async _fetchRemoteOverviewNow() {
    this._sortedRemoteAssetsCache = null; // Invalidate cache before updating tree
    return await MetricsTracker.measure('SyncService_fetchRemoteOverview', async () => {
      // Lazy-load remote tree cache from disk if it hasn't been loaded into memory yet
      if (!this._remoteTreeLoadedFromDisk) {
        console.log('[SyncService] Lazy-loading remote tree cache...');
        await this.loadRemoteTree();
        this._remoteTreeLoadedFromDisk = true;
      }

      const url = AuthService.getServerUrl();
      const token = AuthService.getToken();
      if (!url || !token) return null;
      // The whole listing belongs to this sign-in: one finishing after signing out or switching
      // account must not put the old account's photos and names back into the shared cache.
      const session = AuthService.getSession();
      const isCurrent = () => AuthService.getSession() === session;
      // Before this account's listing is applied: drop original names learned for another one.
      try {
        await this._forgetOriginalNamesOfOtherAccount();
      } catch (e) {
        console.warn('[SyncService] Failed to check the original names account:', e?.message);
      }
      // Names are written only once the cache is known to be this account's.
      const namesOwned = await this._originalNamesOwned();

      try {
        // Step 1: Fetch month-level tree (small payload)
        const monthLevelData = await this.fetchRemoteMonthLevel();
        if (!monthLevelData) return this.remoteTree;

        // Quick check: if root hash hasn't changed, skip everything
        if (this.remoteTree && this.remoteTree.hash &&
          monthLevelData.Hash === this.remoteTree.hash) {
          console.log('[SyncService] Remote tree unchanged (root hash match), skipping update');
          // The rows can still disagree with the tree, e.g. a photo whose delete failed on the
          // phone after it was gone from the server: without this it would stay until the next
          // change on the server. A count is cheap; the full reconcile runs only on a mismatch.
          try {
            await AssetDBService.init();
            const rows = await this._remoteRowsToKeep(this.remoteTree);
            const row = await AssetDBService.db?.getFirstAsync('SELECT COUNT(*) AS n FROM MediaAsset WHERE isLocal = 0');
            if (row && row.n !== rows.length && isCurrent()) {
              console.log(`[SyncService] ${row.n} remote rows but ${rows.length} in the tree; reconciling`);
              const applied = await AssetDBService.syncRemoteAssets(rows, { withNames: namesOwned, isCurrent });
              if (applied !== false) {
                await AssetDBService.syncUploadedStatus();
                require('react-native').DeviceEventEmitter.emit('remoteAssetsUpdated');
              }
            }
          } catch (e) {
            console.warn('[SyncService] Checking remote rows against the tree failed:', e?.message);
          }
          return this.remoteTree;
        }

        // Step 2: Build new tree, reusing cached subtrees for unchanged months
        const newRoot = new AssetMerkleRoot();
        newRoot.hash = monthLevelData.Hash;
        const cachedTree = this.remoteTree; // reference to current cache
        const changedMonths = []; // months that need asset-level fetch

        if (monthLevelData.Years) {
          for (const y of monthLevelData.Years) {
            const yearNode = newRoot.addChild(new MerkleNode(y.Year, y.Hash));

            if (y.Months) {
              for (const m of y.Months) {
                // Check if this month exists in cache with same hash
                const cachedYear = cachedTree?.getChild(y.Year);
                const cachedMonth = cachedYear?.getChild(m.Month);

                if (cachedMonth && cachedMonth.hash === m.Hash && cachedMonth.children.length > 0) {
                  // UNCHANGED: reuse entire cached subtree (days + assets)
                  const reusedMonth = new MerkleNode(m.Month, m.Hash);
                  // Deep copy children from cache and re-parent them
                  for (const cachedDay of cachedMonth.children) {
                    const dayClone = this._cloneSubtree(cachedDay);
                    reusedMonth.addChild(dayClone);
                  }
                  yearNode.addChild(reusedMonth);
                  console.log(`[SyncService] Reusing cached month ${y.Year}/${m.Month} (hash match)`);
                } else {
                  // CHANGED or NEW: add placeholder, will fetch details
                  const monthNode = yearNode.addChild(new MerkleNode(m.Month, m.Hash));
                  changedMonths.push({ year: y.Year, month: m.Month, node: monthNode });
                }
              }
            }
          }
        }

        console.log(`[SyncService] Incremental update: ${changedMonths.length} changed months to fetch`);

        // Step 3: Fetch asset-level details concurrently for all changed months
        // Batched to 3 at a time to prevent flooding the JS networking bridge with 100+ concurrent requests
        const fetchedResults = [];
        const batchSize = 3;
        for (let i = 0; i < changedMonths.length; i += batchSize) {
          // Already-known remote assets render from the local DB cache immediately
          // (see HomeScreen), so this tree diff (which only affects detecting
          // newly-added/removed assets) can afford to step aside for actively
          // loading thumbnails rather than adding another burst of connections to
          // the same constrained NAS at the worst possible moment. Capped so a
          // stuck load-tracker count can't stall tree updates indefinitely.
          const thumbnailWaitDeadline = Date.now() + 8000;
          while (ThumbnailLoadTracker.isActive() && AppState.currentState === 'active' && Date.now() < thumbnailWaitDeadline) {
            await new Promise(resolve => setTimeout(resolve, 500));
          }

          const batch = changedMonths.slice(i, i + batchSize);
          const fetchPromises = batch.map(async ({ year, month, node }) => {
            try {
              const monthData = await this.fetchRemoteMonth(year, month);
              return { year, month, node, monthData };
            } catch (monthErr) {
              console.warn(`[SyncService] Failed to fetch month ${year}/${month}:`, monthErr.message);
              return { year, month, node, monthData: null, isError: true };
            }
          });
          const batchResults = await Promise.all(fetchPromises);
          fetchedResults.push(...batchResults);

          // Yield after each batch to keep UI smooth
          await new Promise(resolve => setTimeout(resolve, 5));
          await TaskSchedulerService.waitUntilIdle();
        }
        let yieldCounter = 0;

        for (const { year, month, node, monthData } of fetchedResults) {
          if (monthData && monthData.Days) {
            for (const d of monthData.Days) {
              const dayNode = node.addChild(new MerkleNode(d.Day, d.Hash));
              if (d.Assets) {
                for (const a of d.Assets) {
                  yieldCounter++;
                  if (yieldCounter % 500 === 0) {
                    // Yield back to the JS event loop to keep the UI responsive during tree building
                    await new Promise(resolve => setTimeout(resolve, 5));
                    await TaskSchedulerService.waitUntilIdle();
                  }

                  const lowerHash = a.Hash.toLowerCase();
                  // Duplicate check within tree
                  if (!newRoot.getNodeByHash(lowerHash)) {
                    const assetNode = new MerkleNode(d.Day, lowerHash);
                    assetNode.setTag(a.Name);
                    assetNode.origName = a.OrigName || null;
                    if (a.Date) assetNode.setDate(parseBackendDate(a.Date));
                    dayNode.children.push(assetNode);
                    assetNode.parentNode = dayNode;
                    newRoot.assetsMap.set(lowerHash, assetNode);
                  }
                }
              }
            }
          } else {
            // Fallback to cached data if the response is invalid or request failed
            console.log(`[SyncService] Falling back to cached data for ${year}/${month} (Failed/Empty fetch)`);
            const cachedYear = cachedTree?.getChild(year);
            const cachedMonth = cachedYear?.getChild(month);
            if (cachedMonth && cachedMonth.children.length > 0) {
              for (const cachedDay of cachedMonth.children) {
                const dayClone = this._cloneSubtree(cachedDay);
                node.addChild(dayClone);
              }
            }
          }
        }

        // Step 4: Rebuild assets map and save
        if (!isCurrent()) {
          console.log('[SyncService] Signed out or switched account during the listing; dropping it.');
          return null;
        }
        newRoot.updateAssetsMap();
        // The cached tree keeps names only under the same rule as the rows: while the account is
        // unknown they would outlive it (the tree is reused and rows are rebuilt from it).
        if (!namesOwned) {
          for (const node of newRoot.assetsMap.values()) node.origName = null;
        }
        this.remoteTree = newRoot;
        await this.saveRemoteTree();
        if (!isCurrent()) {
          // The new sign-in may have cleared the cache while this was being written.
          await this.clearRemoteTreeCache();
          return null;
        }

        // Insert into local SQLite cache for Photo Map and Gallery Grid
        await AssetDBService.init();
        const remoteAssets = await this._remoteRowsToKeep(newRoot);
        const applied = await AssetDBService.syncRemoteAssets(remoteAssets, { withNames: namesOwned, isCurrent });
        if (applied === false) return null;
        // Sync the DB uploaded status
        await AssetDBService.syncUploadedStatus();
        await this.loadLocalHashCache();

        // Emit event so the HomeScreen updates the gallery grid
        const { DeviceEventEmitter } = require('react-native');
        DeviceEventEmitter.emit('remoteAssetsUpdated');

        // Trigger background GPS sync
        this.syncRemoteGPS().catch(e => console.error('[SyncService] background remote GPS sync error:', e));
        this.reportOriginalNames().catch(e => console.warn('[SyncService] reporting original names failed:', e?.message));
        this.syncLocalGPS().catch(e => console.error('[SyncService] background local GPS sync error:', e));

        return newRoot;
      } catch (e) {
        console.error('Failed to fetch remote overview', e);
        if (e.response && e.response.status === 401) {
          const authError = new Error('Your session has expired. Please log out and log in again.');
          authError.isAuthError = true;
          throw authError;
        }
        if (e.isAuthError || e.isNetworkError) throw e;
        const netError = new Error('Could not reach server. Check your connection and try again.');
        netError.isNetworkError = true;
        throw netError;
      }
    });
  }

  // The tree's photos minus the ones the user deleted whose delete the server hasn't confirmed
  // yet (RemoteDeleteQueue): their rows were taken away when deleted and must not come back.
  async _remoteRowsToKeep(tree) {
    const all = Array.from(tree.assetsMap.values());
    const pending = await AssetDBService.getPendingRemoteDeleteHashes(AuthService.getAccountId());
    return pending.size === 0 ? all : all.filter(node => !pending.has(node.hash));
  }

  /**
   * Deep clones a MerkleNode subtree for reuse in a new tree.
   * This is needed because nodes have parentNode references that need to be re-wired.
   */
  _cloneSubtree(node) {
    const clone = new MerkleNode(node.id, node.hash);
    clone.tag = node.tag;
    clone.origName = node.origName;
    clone.date = node.date;
    for (const child of node.children) {
      const childClone = this._cloneSubtree(child);
      clone.addChild(childClone);
    }
    return clone;
  }

  async fetchRemoteMonth(year, month) {
    const url = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!url || !token) return null;

    try {
      const response = await axios.get(`${url}/assets/merkletree/${year}/${month}?all=1`, {
        headers: { Authorization: `token=${token}` },
        timeout: 60000,
        skipAutoProbe: true,
        priority: 4,
        groupId: 'SyncService'
      });
      return response.data; // { Month: X, Hash: "...", Days: [...] }
    } catch (e) {
      console.warn(`Failed to fetch remote month ${year}/${month}`, e);
      return null;
    }
  }

  // Original file names (IMG_1234.HEIC) for photos on the server, both ways:
  //  - tells lomod the names this phone knows for photos backed up before uploads carried them.
  //    lomod keeps the first name it is told and answers with the name each photo ends up with,
  //    which is recorded as confirmed;
  //  - fetches names other devices reported since this one last asked (GET /assets/names?since=).
  //    Those don't change the server's tree hashes, so the tree sync alone never brings them.
  // A lomod without the endpoints (404/405) isn't asked again for that account until the app
  // restarts.
  //
  // A call while a pass is running gets one more round after it (what it asked about may have
  // been saved after the running pass looked) and resolves when that is done.
  reportOriginalNames() {
    if (this._namesPass) {
      this._namesAgain = true;
      return this._namesPass;
    }
    this._namesPass = (async () => {
      try {
        do {
          this._namesAgain = false;
          await this._syncOriginalNamesOnce();
        } while (this._namesAgain);
      } finally {
        this._namesPass = null;
      }
    })();
    return this._namesPass;
  }

  // State for one server account (AuthService.getAccountId: the server's id and the user, the
  // same at the server's home and remote address and across sign-ins). `sent` holds the hashes
  // reported this session, so one the server doesn't answer for isn't resent forever.
  _originalNamesState(accountId) {
    const key = shortKey(accountId);
    if (!this._namesState || this._namesState.key !== key) {
      this._namesState = { key, sent: new Set(), unsupported: false };
    }
    return this._namesState;
  }

  // Server photo rows (and the cached tree) are shared by whichever account is signed in, keyed
  // by content hash, so one account's photo can be another's. Original names are per account:
  // when the account differs from the one they were learned for, the confirmed ones are dropped
  // and the cached tree is cleared, so this account's full listing (names that came with the
  // upload) and its name feed, read from the start (names reported later), bring its own.
  //
  // `atSignIn`: called right after signing in, before any screen reads the cached rows. If the
  // account can't be told there (the server's /system didn't answer), names are dropped anyway:
  // better read again than show another account's.
  async _forgetOriginalNamesOfOtherAccount({ atSignIn = false } = {}) {
    const accountId = AuthService.getAccountId();
    if (!accountId && !atSignIn) return;
    const key = accountId ? shortKey(accountId) : '';
    await AssetDBService.init();
    let previous;
    try {
      previous = await AssetDBService.getSyncState('originalNamesAccount');
    } catch (e) {
      // Whose names these are can't be told: keep them out of sight, change nothing, try later.
      console.warn('[SyncService] Failed to read whose original names these are:', e?.message);
      this._setOriginalNamesHidden(true);
      return;
    }
    if (previous === key && key) {
      // This account's (e.g. back to it after a failed switch hid them): show them again.
      this._setOriginalNamesHidden(false);
      return;
    }
    // Account unknown: no names are written meanwhile (see _originalNamesOwned), so a cache with
    // no owner yet (null) or an unknown one ('') holds none to drop.
    const unowned = previous === null || previous === undefined || previous === '';
    if (!key && unowned) return;
    // Otherwise the cache changes hands: from another account, to unknown, or to this account for
    // the first time. The cached tree goes too, even when it holds no names: its month hashes
    // would otherwise skip the listing that brings the names given at upload.
    // Until that has worked, the names on the phone are hidden from every screen, and the owner
    // isn't updated, so the next check (next listing, next start) tries again.
    this._setOriginalNamesHidden(true);
    let cleared = false;
    try {
      await AssetDBService.clearRemoteOriginalNames();
      cleared = await this.clearRemoteTreeCache();
    } catch (e) {
      console.warn('[SyncService] Failed to drop the previous original names:', e?.message);
    }
    if (!cleared) return;
    if (key) await AssetDBService.setSyncState(`originalNamesRev:${key}`, '0');
    this._namesState = undefined;
    console.log('[SyncService] Original names belong to another account now; they will be read again.');
    await AssetDBService.setSyncState('originalNamesAccount', key);
    this._setOriginalNamesHidden(false);
  }

  // Hides or shows the names on the phone (see AssetDBService.hideOriginalNames). Open galleries
  // keep their own copy of the rows and the listing may not run again (unchanged tree), so they
  // are told to read them again whenever that changes.
  _setOriginalNamesHidden(hidden) {
    if (AssetDBService.hideOriginalNames(hidden)) {
      const { DeviceEventEmitter } = require('react-native');
      DeviceEventEmitter.emit('remoteAssetsUpdated');
    }
  }

  // Whether the original names in the cache are this account's: its id is known and recorded as
  // their owner. Until then nothing writes names (an unknown owner can't be cleared for later).
  async _originalNamesOwned() {
    const accountId = AuthService.getAccountId();
    if (!accountId) return false;
    try {
      return (await AssetDBService.getSyncState('originalNamesAccount')) === shortKey(accountId);
    } catch (_e) {
      return false;
    }
  }

  // After signing in, and when the app starts already signed in (the token is saved before this
  // check, so the app may have been closed in between): make sure the cached server rows don't
  // carry another account's original names before the home screen shows them.
  async claimOriginalNamesForSignIn() {
    try {
      await this._forgetOriginalNamesOfOtherAccount({ atSignIn: true });
    } catch (e) {
      console.warn('[SyncService] Failed to check the original names account at sign-in:', e?.message);
    }
  }

  async _syncOriginalNamesOnce() {
    const url = AuthService.getServerUrl();
    const token = AuthService.getToken();
    const accountId = AuthService.getAccountId();
    if (!url || !token || !accountId) return;
    // Names learned so far may be another account's (e.g. a pass started before the listing).
    if (!(await this._originalNamesOwned())) return;
    const state = this._originalNamesState(accountId);
    if (state.unsupported) return;
    // Answers can arrive after the user signed out or switched account; one meant for the old
    // account must not land on the new one's photos (same hash, other account).
    const signedIn = () => AuthService.getToken() === token;
    let applied = await this._sendOriginalNames(url, token, state, signedIn);
    if (!state.unsupported && signedIn()) applied += await this._fetchOriginalNames(url, token, state, signedIn);
    if (applied > 0 && signedIn()) {
      // The gallery holds its own copy of the rows; let it pick up the names.
      const { DeviceEventEmitter } = require('react-native');
      DeviceEventEmitter.emit('remoteAssetsUpdated');
    }
  }

  _namesRequestFailed(e, state, what) {
    const status = e?.response?.status;
    if (status === 404 || status === 405) {
      state.unsupported = true;
      console.log('[SyncService] This server does not keep original file names yet.');
    } else {
      console.warn(`[SyncService] Could not ${what} original names:`, e?.message);
    }
  }

  // Returns how many names were recorded.
  async _sendOriginalNames(url, token, state, signedIn) {
    let applied = 0;
    let after = '';
    for (let round = 0; round < 1000; round++) {
      const page = await AssetDBService.getOriginalNamesToReport(200, after);
      if (page.length === 0) break;
      after = page[page.length - 1].hash;
      // Read from this phone's rows while the account may have changed: never send them to the
      // old account, where the server would keep them as those photos' first names.
      if (!signedIn()) break;
      const batch = page.filter(e => !state.sent.has(e.hash));
      if (batch.length === 0) continue;
      batch.forEach(e => state.sent.add(e.hash));
      let response;
      try {
        response = await axios.post(`${url}/assets/names`,
          batch.map(e => ({ Hash: e.hash, Name: e.name })), {
            headers: { Authorization: `token=${token}` },
            timeout: 30000,
            skipAutoProbe: true,
            priority: 4,
            groupId: 'SyncService'
          });
      } catch (e) {
        // A 404 only means this server can't take them; another one may, so nothing is kept.
        batch.forEach(entry => state.sent.delete(entry.hash));
        this._namesRequestFailed(e, state, 'report');
        break;
      }
      if (!signedIn()) break;
      const stored = (Array.isArray(response.data) ? response.data : [])
        .filter(r => r && r.Hash)
        .map(r => ({ hash: r.Hash, name: r.Name || '' }));
      if ((await AssetDBService.setRemoteOriginalNames(stored, { isCurrent: signedIn })) === false) break;
      applied += stored.length;
      console.log(`[SyncService] Reported ${batch.length} original names; server confirmed ${stored.length}.`);
    }
    return applied;
  }

  // Returns how many names were recorded.
  async _fetchOriginalNames(url, token, state, signedIn) {
    const cursorKey = `originalNamesRev:${state.key}`;
    let since;
    try {
      since = Number(await AssetDBService.getSyncState(cursorKey)) || 0;
    } catch (e) {
      console.warn('[SyncService] Failed to read where the name feed got to:', e?.message);
      return 0;
    }
    let applied = 0;
    let treeChanged = false;
    for (let page = 0; page < 500; page++) {
      if (!signedIn()) return applied;
      let data;
      try {
        ({ data } = await axios.get(`${url}/assets/names?since=${since}`, {
          headers: { Authorization: `token=${token}` },
          timeout: 30000,
          skipAutoProbe: true,
          priority: 4,
          groupId: 'SyncService'
        }));
      } catch (e) {
        this._namesRequestFailed(e, state, 'fetch');
        break;
      }
      if (!signedIn()) return applied;
      const names = (Array.isArray(data?.Names) ? data.Names : [])
        .filter(n => n && n.Hash)
        .map(n => ({ hash: String(n.Hash).toLowerCase(), name: n.Name || '' }));
      // Also into the cached tree, which rows are rebuilt from.
      for (const { hash, name } of names) {
        const node = this.remoteTree?.getNodeByHash(hash);
        if (node && name && node.origName !== name) {
          node.origName = name;
          treeChanged = true;
        }
      }
      if ((await AssetDBService.setRemoteOriginalNames(names, { isCurrent: signedIn })) === false) return applied;
      applied += names.length;
      if (Number.isFinite(data?.Rev) && data.Rev > since) {
        since = data.Rev;
        await AssetDBService.setSyncState(cursorKey, since);
      }
      if (!data?.More || names.length === 0) break;
    }
    if (treeChanged && signedIn()) await this.saveRemoteTree();
    return applied;
  }

  // New coordinates came in: look up their place names (city, region, country) so searching by
  // place finds them. Required lazily, as elsewhere here, since AIService pulls in much of the app.
  _lookUpPlaceNames() {
    try {
      require('./AIService').default.runBackgroundGeocoding()
        .catch(e => console.warn('[SyncService] place name lookup failed:', e?.message));
    } catch (e) {
      console.warn('[SyncService] place name lookup unavailable:', e?.message);
    }
  }

  async syncRemoteGPS() {
    return await MetricsTracker.measure('SyncService_syncRemoteGPS', async () => {
      if (this._isSyncingGPS) {
        console.log('[SyncService] syncRemoteGPS: already running, skipping.');
        return;
      }

      // Mutual exclusion: defer if AI is currently running to avoid memory crash
      try {
        const AIService = require('./AIService').default;
        if (AIService.isProcessing) {
          console.log('[SyncService] Deferring syncRemoteGPS: AIService is actively processing.');
          setTimeout(() => this.syncRemoteGPS(), 15000);
          return;
        }
      } catch (e) {}

      this._isSyncingGPS = true;
      console.log('[SyncService] syncRemoteGPS started.');
      try {
        const url = AuthService.getServerUrl();
        const token = AuthService.getToken();
        if (!url || !token) {
          console.log('[SyncService] syncRemoteGPS aborted: server url or token is missing.');
          return;
        }
        let hasUpdates = false;

        while (true) {
          const isForeground = AppState.currentState === 'active';
          const batchSize = isForeground ? 10 : 30;
          const pending = await AssetDBService.getRemoteAssetsWithoutGeo(batchSize);
          console.log(`[SyncService] syncRemoteGPS: retrieved ${pending ? pending.length : 0} pending assets without geo.`);
          if (!pending || pending.length === 0) break;

          const updates = [];
          const noGeoIds = [];
          let isNetworkError = false;

          // Fire in small chunks rather than the whole batch via one Promise.all:
          // this NAS is explicitly tuned for very low concurrency (lomod runs with
          // --max-fetch-preview 3), and thumbnail loads go through the native Image
          // loader, which bypasses NetworkQueue's app-wide cap entirely -- so a big
          // burst of metadata requests here directly adds to what's fighting
          // thumbnails for the same starved server. Re-checking before every chunk
          // (not just once per whole batch) also lets a batch already in progress
          // back off if the user starts scrolling partway through it.
          const remoteConcurrencyLimit = 3;
          for (let i = 0; i < pending.length; i += remoteConcurrencyLimit) {
            // Capped so a stuck load-tracker count (e.g. a recycled list item that
            // never fired onLoad/onError) can't stall this sync forever.
            const thumbnailWaitDeadline = Date.now() + 20000;
            while (ThumbnailLoadTracker.isActive() && AppState.currentState === 'active' && Date.now() < thumbnailWaitDeadline) {
              await new Promise(resolve => setTimeout(resolve, 500));
            }

            const chunk = pending.slice(i, i + remoteConcurrencyLimit);
            await Promise.all(chunk.map(async (asset) => {
              try {
                const res = await axios.get(`${url}/asset/metadata/${asset.hash}`, {
                  headers: { Authorization: `token=${token}` },
                  timeout: 10000,
                  skipAutoProbe: true,
                  priority: 4,
                  groupId: 'SyncService'
                });
                const data = res.data;
                if (data && (data.Latitude !== 0 || data.Longitude !== 0)) {
                  updates.push({
                    id: asset.id,
                    latitude: data.Latitude,
                    longitude: data.Longitude
                  });
                } else {
                  noGeoIds.push(asset.id);
                }
              } catch (e) {
                if (e.response && e.response.status === 404) {
                  noGeoIds.push(asset.id);
                } else {
                  console.warn(`[SyncService] Failed to fetch GPS for ${asset.hash}:`, e.message);
                  isNetworkError = true;
                }
              }
            }));

            if (isNetworkError) break;
          }

          if (isNetworkError) {
            console.log('[SyncService] Network error encountered during syncRemoteGPS. Aborting loop.');
            break;
          }

          console.log(`[SyncService] syncRemoteGPS batch done: updates count = ${updates.length}, noGeo count = ${noGeoIds.length}`);

          if (updates.length > 0) {
            await AssetDBService.updateAssetsGeo(updates);
            hasUpdates = true;
          }
          if (noGeoIds.length > 0) {
            await AssetDBService.markAssetsGeoProcessed(noGeoIds);
          }

          // Throttle between batches (longer if under memory pressure or active in foreground)
          const baseDelay = AppState.currentState === 'active' ? 2000 : 50;
          let remoteDelay = baseDelay;

          if (global.currentGpsThrottle === undefined) {
            global.currentGpsThrottle = baseDelay;
          }

          if (global.lastMemoryWarning && Date.now() - global.lastMemoryWarning < 15000) {
            global.currentGpsThrottle = 6000;
          }

          if (global.currentGpsThrottle > baseDelay) {
            // Decay throttle value by 200ms per batch processed successfully
            global.currentGpsThrottle = Math.max(global.currentGpsThrottle - 200, baseDelay);
            remoteDelay = global.currentGpsThrottle;
          } else {
            global.currentGpsThrottle = baseDelay;
          }

          await new Promise(resolve => setTimeout(resolve, remoteDelay));
        }
        if (hasUpdates) {
          const { DeviceEventEmitter } = require('react-native');
          DeviceEventEmitter.emit('remoteAssetsUpdated');
          this._lookUpPlaceNames();
        }
      } finally {
        this._isSyncingGPS = false;
        console.log('[SyncService] syncRemoteGPS finished.');
      }
    });
  }

  async syncLocalGPS() {
    return await MetricsTracker.measure('SyncService_syncLocalGPS', async () => {
      if (this._isSyncingLocalGPS) {
        console.log('[SyncService] syncLocalGPS: already running, skipping.');
        return;
      }

      // Mutual exclusion: defer if AI is currently running to avoid memory crash
      try {
        const AIService = require('./AIService').default;
        if (AIService.isProcessing) {
          console.log('[SyncService] Deferring syncLocalGPS: AIService is actively processing.');
          setTimeout(() => this.syncLocalGPS(), 15000);
          return;
        }
      } catch (e) {}

      this._isSyncingLocalGPS = true;
      console.log('[SyncService] syncLocalGPS started.');
      try {
        let hasUpdates = false;
        while (true) {
          const isForeground = AppState.currentState === 'active';
          const batchSize = isForeground ? 10 : 30;
          const pending = await AssetDBService.getLocalAssetsWithoutGeo(batchSize);
          console.log(`[SyncService] syncLocalGPS: retrieved ${pending ? pending.length : 0} pending assets without geo.`);
          if (!pending || pending.length === 0) break;

          const updates = [];
          const noGeoIds = [];

          // Process in smaller chunks to limit parallel requests to Photos daemon
          const concurrencyLimit = isForeground ? 3 : 10;
          for (let i = 0; i < pending.length; i += concurrencyLimit) {
            await TaskSchedulerService.waitUntilIdle();
            const chunk = pending.slice(i, i + concurrencyLimit);
            await Promise.all(chunk.map(async (asset) => {
              try {
                const info = await MediaService.getAssetInfo(asset.id);
                if (info && info.location && info.location.latitude && info.location.longitude) {
                  updates.push({
                    id: asset.id,
                    latitude: info.location.latitude,
                    longitude: info.location.longitude
                  });
                } else {
                  noGeoIds.push(asset.id);
                }
              } catch (e) {
                console.warn(`[SyncService] Failed to extract local GPS for ${asset.id}:`, e.message);
                noGeoIds.push(asset.id); // mark processed anyway to avoid retry loop
              }
            }));
          }

          console.log(`[SyncService] syncLocalGPS batch done: updates count = ${updates.length}, noGeo count = ${noGeoIds.length}`);

          if (updates.length > 0) {
            await AssetDBService.updateAssetsGeo(updates);
            hasUpdates = true;
          }
          if (noGeoIds.length > 0) {
            await AssetDBService.markAssetsGeoProcessed(noGeoIds);
          }

          // yield to event loop briefly (longer if under memory pressure or active in foreground)
          const baseDelay = isForeground ? 2000 : 50;
          let gpsDelay = baseDelay;

          if (global.currentGpsThrottle === undefined) {
            global.currentGpsThrottle = baseDelay;
          }

          if (global.lastMemoryWarning && Date.now() - global.lastMemoryWarning < 15000) {
            global.currentGpsThrottle = 6000;
          }

          if (global.currentGpsThrottle > baseDelay) {
            // Decay throttle value by 200ms per batch processed successfully
            global.currentGpsThrottle = Math.max(global.currentGpsThrottle - 200, baseDelay);
            gpsDelay = global.currentGpsThrottle;
          } else {
            global.currentGpsThrottle = baseDelay;
          }

          await new Promise(resolve => setTimeout(resolve, gpsDelay));
        }

        if (hasUpdates) {
          const { DeviceEventEmitter } = require('react-native');
          DeviceEventEmitter.emit('remoteAssetsUpdated');
          this._lookUpPlaceNames();
        }
      } finally {
        this._isSyncingLocalGPS = false;
        console.log('[SyncService] syncLocalGPS finished.');
      }
    });
  }
  async fetchRemoteDay(year, month, day) {
    const url = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!url || !token) return null;

    try {
      const response = await axios.get(`${url}/assets/merkletree/${year}/${month}/${day}`, {
        headers: { Authorization: `token=${token}` },
        timeout: 60000,
        skipAutoProbe: true,
        priority: 4,
        groupId: 'SyncService'
      });
      return response.data; // { Day: X, Hash: "...", Assets: [...] }
    } catch (e) {
      console.warn(`Failed to fetch remote day ${year}/${month}/${day}`, e);
      return null;
    }
  }

  async removeRemoteAsset(hash) {
    if (!hash) return;
    const normalizedHash = hash.toLowerCase();
    const node = this.remoteTree.getNodeByHash(normalizedHash);
    if (node) {
      const parent = node.parentNode;
      if (parent) {
        parent.children = parent.children.filter(c => c.hash !== normalizedHash);
      }
      this.remoteTree.assetsMap.delete(normalizedHash);
      // We don't strictly need to recalculate all parent hashes here because
      // fetchRemoteOverview will eventually replace the whole tree,
      // but we do need to save the updated JSON so relaunch doesn't show it.
      await this.saveRemoteTree();
      console.log(`[SyncService] Removed ${normalizedHash} from remote tree cache`);
    }
  }

  /**
   * Performs full synchronization logic:
   * 1. Build local tree
   * 2. Fetch remote overview
   * 3. Drill down incrementally where hashes differ
   * 4. Return full diff
   */
  async sync(localAssets, onProgress) {
    if (this.isSyncing) return null;
    this.isSyncing = true;

    try {
      if (onProgress) onProgress({ current: 0, total: localAssets.length });
      console.log(`[SyncService] Starting precalculateHashes for ${localAssets.length} assets`);
      await this.precalculateHashes(localAssets, onProgress);
      console.log(`[SyncService] Finished precalculateHashes`);

      await this.buildLocalTree(localAssets, onProgress);

      const remoteOverview = await this.fetchRemoteOverview();

      const uploadAssets = [];
      const downloadAssets = [];

      await this.findDiffWithDrillDown(this.localTree, this.remoteTree, uploadAssets, downloadAssets, 'year');

      if (onProgress) onProgress({ current: localAssets.length, total: localAssets.length });
      // Again now that the drill-down may have added server rows this phone has names for.
      this.reportOriginalNames().catch(e => console.warn('[SyncService] reporting original names failed:', e?.message));
      return { uploadAssets, downloadAssets };
    } finally {
      this.isSyncing = false;
      try {
        const AIService = require('./AIService').default;
        (async () => {
          await AIService.processLocalEmbeddings(30);
          await AIService.syncEmbeddings();
        })().catch(err => {
          console.warn('[SyncService] Background AI processing/sync failed:', err.message);
        });
      } catch (e) {
        console.warn('[SyncService] Failed to load AIService:', e.message);
      }
    }
  }

  async findDiffWithDrillDown(localNode, remoteNode, upload, download, level, ctx = { networkError: false, yieldCount: 0 }) {
    if (!localNode || !remoteNode) return;
    // Short-circuit: stop all further fetching if a network error occurred in this sync pass
    if (ctx.networkError) return;

    ctx.yieldCount = (ctx.yieldCount || 0) + 1;
    if (ctx.yieldCount % 200 === 0) {
      // Yield to event loop every 200 nodes compared/visited
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    const diff = localNode.compareNodeList(localNode.children, remoteNode.children, level === 'asset' ? 'hash' : 'id');

    // 1. New local assets -> Upload
    for (const node of diff.upload) {
      await TaskSchedulerService.waitUntilIdle();
      const potentials = [];
      this.localTree._collectAssets(node, potentials);
      for (const asset of potentials) {
        ctx.yieldCount++;
        if (ctx.yieldCount % 500 === 0) {
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        // Double-check global existence to prevent phantom uploads from bucket mismatches
        if (!this.remoteTree.getNodeByHash(asset.hash)) {
          upload.push(asset);
        }
      }
    }

    // 2. New remote assets -> Download
    for (const node of diff.download) {
      await TaskSchedulerService.waitUntilIdle();
      if (ctx.networkError) break; // Stop iterating if server went offline mid-sync
      if (level === 'day' && !node.tag && node.children.length === 0) {
        // We found a day that exists on remote but we don't have detail yet
        const year = localNode.parentNode.id;
        const month = localNode.id;
        const day = node.id;
        const detail = await this.fetchRemoteDay(year, month, day);
        if (detail === null) {
          console.warn(`[SyncService] Network error fetching day ${year}/${month}/${day}. Stopping drill-down.`);
          ctx.networkError = true;
          break;
        }
        if (detail && detail.Assets) {
          for (const a of detail.Assets) {
            const assetNode = this.remoteTree.addAsset(year, month, day, a.Hash, a.Name, parseBackendDate(a.Date), a.OrigName);
            // Global check for downloads
            if (!this.localTree.getNodeByHash(assetNode.hash)) {
              download.push(assetNode);
            }
          }
        }
      } else {
        const potentials = [];
        this.remoteTree._collectAssets(node, potentials);
        for (const assetNode of potentials) {
          ctx.yieldCount++;
          if (ctx.yieldCount % 500 === 0) {
            await new Promise(resolve => setTimeout(resolve, 0));
          }
          if (!this.localTree.getNodeByHash(assetNode.hash)) {
            download.push(assetNode);
          }
        }
      }
    }

    // 3. Changed nodes -> Drill down
    for (const { local, remote } of diff.pending) {
      await TaskSchedulerService.waitUntilIdle();
      if (ctx.networkError) break; // Stop iterating on error
      if (level === 'year') {
        await this.findDiffWithDrillDown(local, remote, upload, download, 'month', ctx);
      } else if (level === 'month') {
        await this.findDiffWithDrillDown(local, remote, upload, download, 'day', ctx);
      } else if (level === 'day') {
        // At day level, pending means asset list differs
        // If remote day has no children, fetch them
        if (remote.children.length === 0) {
          const year = local.parentNode.parentNode.id;
          const month = local.parentNode.id;
          const day = local.id;
          const detail = await this.fetchRemoteDay(year, month, day);
          if (detail === null) {
            console.warn(`[SyncService] Network error fetching day ${year}/${month}/${day}. Stopping drill-down.`);
            ctx.networkError = true;
            break;
          }
          if (detail && detail.Assets) {
            for (const a of detail.Assets) {
              this.remoteTree.addAsset(year, month, day, a.Hash, a.Name, parseBackendDate(a.Date), a.OrigName);
            }
          }
        }

        const assetDiff = local.compareNodeList(local.children, remote.children, 'hash');
        assetDiff.upload.forEach(n => upload.push(n));
        assetDiff.download.forEach(n => download.push(n));
      }
    }
  }


  getDiff() {
    if (!this.localTree || !this.remoteTree) return { uploadAssets: [], downloadAssets: [] };
    return this.localTree.findDiff(this.remoteTree);
  }
}

export default new SyncService();
