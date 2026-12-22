import * as MediaLibrary from 'expo-media-library';
import * as LegacyFileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import { hashFileAsync, isLivePhotoAsync, prepareLivePhotoBackupAsync, extractVideoFromZipAsync, getLocalLivePhotoVideoUriAsync } from '../../modules/expo-lomo-hasher';
import axios from 'axios';
import AuthService from './AuthService';
import { exifTakenTime } from '../utils/takenTime';
import { logMetric } from '../utils/scaleMetrics';

// Lomorage backs up photos and videos only. Without this list expo-media-library asks for and
// checks music & audio too on Android 13+: a parent who refused that was asked again and again,
// because "granted" stayed false.
export const MEDIA_PERMISSIONS = ['photo', 'video'];

// lomod's reason for a photo it no longer has (common.ErrAssetNotExistForUser), e.g. one deleted
// from another device or by an earlier attempt whose answer never arrived. It is gone, which is
// what was asked: counting it as kept would leave its row on the phone with nothing behind it.
const ALREADY_GONE = 'Asset not exist for the user';

// The items of a DELETE /asset answer the server did not delete: [{ id, reason }]. An answer
// without per-item results (not lomod's shape) counts as all deleted, as before.
export function failedDeletes(data) {
  const list = Array.isArray(data?.List) ? data.List : [];
  return list
    .filter(item => item && item.Result === false && item.Reason !== ALREADY_GONE)
    .map(item => ({ id: item.ID, reason: item.Reason || '' }));
}

class MediaService {
  /**
   * Generates a preview URL that matches a preview the lomorage backend has already
   * pre-generated, so the server never has to transcode the original on demand. Both the
   * size and the codec must match: the server pre-generates image previews at 75/320/640px
   * wide (for videos too, from a frame), in WebP unless /system reports WebpPreview=false.
   */
  getPreviewUrl(hash, mediaType, isLarge = false) {
    if (!hash) return null;
    const width = isLarge ? 640 : 320;
    const codec = AuthService.supportsWebpPreview() ? '&icodec=webp' : '';
    const token = AuthService.getToken();
    return `${AuthService.getServerUrl()}/preview/${hash}?width=${width}&height=-1${codec}&token=${token}`;
  }

  /**
   * The stored original, not a pre-generated preview. Only for one photo that is being looked at
   * for a while: the server streams the file as is, and a NAS this small should not be asked for
   * originals in bulk.
   */
  getOriginalUrl(hash) {
    if (!hash) return null;
    return `${AuthService.getServerUrl()}/asset/${hash}?token=${AuthService.getToken()}`;
  }

  /**
   * Read-only permission check that never triggers the OS dialog, so callers
   * can decide whether to show an explanation first.
   */
  async getPermissionStatus() {
    return MediaLibrary.getPermissionsAsync(false, MEDIA_PERMISSIONS);
  }

  async getAccessibleAssetCount() {
    const result = await MediaLibrary.getAssetsAsync({
      first: 1,
      mediaType: [MediaLibrary.MediaType.photo, MediaLibrary.MediaType.video],
    });
    return result.totalCount ?? result.assets?.length ?? 0;
  }

  async presentLimitedLibraryPicker() {
    if (Platform.OS !== 'ios' || typeof MediaLibrary.presentPermissionsPickerAsync !== 'function') {
      return false;
    }
    await MediaLibrary.presentPermissionsPickerAsync();
    return true;
  }

  addLibraryChangeListener(listener) {
    if (Platform.OS !== 'ios' || typeof MediaLibrary.addListener !== 'function') {
      return { remove: () => {} };
    }
    return MediaLibrary.addListener(listener);
  }

  /**
   * Fills in creationTime for local assets the OS has no taken date for, from EXIF taken times
   * already read (AssetDBService.getExifTakenTimes). Mutates the assets so the timeline, the
   * hash tree and the upload all use the same date. See utils/takenTime.js.
   */
  applyKnownTakenTimes(assets, known) {
    let applied = 0;
    for (const asset of assets) {
      if (asset.creationTime > 0) continue;
      const time = known.get(asset.id);
      if (time > 0) {
        asset.creationTime = time;
        applied++;
      }
    }
    return applied;
  }

  // Reads the EXIF taken time of photos with no OS taken date that haven't been read before,
  // a few at a time. Returns [{ id, time }] (time 0 = no EXIF date) for setExifTakenTimes.
  async readMissingTakenTimes(assets, known, limit = Infinity, concurrency = 8) {
    const todo = assets
      .filter(a => !(a.creationTime > 0) && a.mediaType === 'photo' && !known.has(a.id))
      .slice(0, limit);
    const startedAt = Date.now();
    const entries = new Array(todo.length);
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const i = next++;
        const info = await this.getAssetInfo(todo[i].id);
        entries[i] = { id: todo[i].id, time: exifTakenTime(info?.exif) || 0 };
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
    if (todo.length > 0) {
      logMetric('exif_taken_time', Date.now() - startedAt, { photos: todo.length, found: entries.filter(e => e.time > 0).length });
    }
    return entries;
  }

  async requestPermissions() {
    console.log('Checking permissions for', Platform.OS, Platform.Version);
    const existing = await MediaLibrary.getPermissionsAsync(false, MEDIA_PERMISSIONS);
    console.log('Existing permission status:', existing.status, 'granted:', existing.granted);

    // On Android, we need to check if we also have the required granular permissions
    if (existing.granted) {
      if (Platform.OS !== 'android') {
        return true;
      }
      
      const { PermissionsAndroid } = require('react-native');
      let needsRequest = false;
      
      if (Platform.Version >= 33) {
        const hasImages = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.READ_MEDIA_IMAGES);
        const hasLocation = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.ACCESS_MEDIA_LOCATION);
        if (!hasImages || !hasLocation) needsRequest = true;
      } else if (Platform.Version >= 29) {
        const hasLocation = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.ACCESS_MEDIA_LOCATION);
        if (!hasLocation) needsRequest = true;
      }
      
      if (!needsRequest) {
        return true; // We already have everything, don't trigger a system dialog!
      }
    }

    try {
      console.log('Requesting permissions...', Platform.OS, Platform.Version);
      const { status } = await MediaLibrary.requestPermissionsAsync(false, MEDIA_PERMISSIONS);
      console.log('Permission request result:', status);

      // On Android 13+ (API 33), we need READ_MEDIA_IMAGES/VIDEO
      if (Platform.OS === 'android' && Platform.Version >= 33) {
        const { PermissionsAndroid } = require('react-native');
        await PermissionsAndroid.requestMultiple([
          PermissionsAndroid.PERMISSIONS.READ_MEDIA_IMAGES,
          PermissionsAndroid.PERMISSIONS.READ_MEDIA_VIDEO,
          PermissionsAndroid.PERMISSIONS.ACCESS_MEDIA_LOCATION,
        ]);
      } else if (Platform.OS === 'android' && Platform.Version >= 29) {
        const { PermissionsAndroid } = require('react-native');
        await PermissionsAndroid.requestMultiple([
          PermissionsAndroid.PERMISSIONS.ACCESS_MEDIA_LOCATION,
        ]);
      }

      return status === 'granted';
    } catch (error) {
      console.error('Permission request failed:', error);
      const final = await MediaLibrary.getPermissionsAsync(false, MEDIA_PERMISSIONS);
      if (Platform.OS === 'android') {
        const { PermissionsAndroid } = require('react-native');
        const hasLocation = await PermissionsAndroid.check(
          PermissionsAndroid.PERMISSIONS.ACCESS_MEDIA_LOCATION
        );
        console.log('Final location permission check:', hasLocation);
      }
      return final.granted;
    }
  }

  normalizeUri(uri) {
    if (!uri) return uri;
    let normalized = uri;
    // iOS Photos framework URIs must be passed as-is
    if (normalized.startsWith('ph://') || normalized.startsWith('asset-library://')) {
      return normalized;
    }
    if (!normalized.startsWith('file://') && !normalized.startsWith('content://')) {
      if (normalized.startsWith('//')) {
        normalized = `file:${normalized}`;
      } else if (normalized.startsWith('/')) {
        normalized = `file://${normalized}`;
      }
    }
    // Escape '#' which is interpreted as a URL fragment by native file system APIs
    if (normalized.startsWith('file://') && normalized.includes('#')) {
      normalized = normalized.replace(/#/g, '%23');
    }
    return normalized;
  }

  async getAssets(first = 50, after = null) {
    console.log('Fetching assets...', { first, after });
    const options = {
      first,
      sortBy: [MediaLibrary.SortBy.creationTime],
      mediaType: [MediaLibrary.MediaType.photo, MediaLibrary.MediaType.video],
    };
    if (after) {
      options.after = after;
    }

    const result = await MediaLibrary.getAssetsAsync(options);
    console.log(`Fetched ${result?.assets?.length} assets. hasNextPage: ${result?.hasNextPage}`);
    return result;
  }

  /**
   * Helper function to fetch all asset IDs belonging to excluded albums.
   * This is necessary because iOS assets don't reliably expose 'albumId' in the global list.
   */
  async getExcludedAssetIds(excludedAlbumIds) {
    const excludedIds = new Set();
    if (!excludedAlbumIds || excludedAlbumIds.length === 0) return excludedIds;

    for (const albumId of excludedAlbumIds) {
      try {
        let hasNextPage = true;
        let after = null;
        while (hasNextPage) {
          const result = await MediaLibrary.getAssetsAsync({
            album: albumId,
            first: 1000,
            after: after
          });
          if (result && result.assets) {
            for (const asset of result.assets) {
              excludedIds.add(asset.id);
            }
          }
          after = result.endCursor;
          hasNextPage = result.hasNextPage && result.assets && result.assets.length > 0;
        }
      } catch (e) {
        console.warn(`[MediaService] Failed to fetch assets for excluded album ${albumId}:`, e.message);
      }
    }
    console.log(`[MediaService] Found ${excludedIds.size} total excluded assets from ${excludedAlbumIds.length} albums.`);
    return excludedIds;
  }

  /**
   * P0 Fix: Fetch ALL assets from the library via pagination.
   * Replaces the previous hardcoded getAssets(5000) which silently dropped photos beyond 5000.
   * Calls onPage(assets, pageNum) for each page so callers can process incrementally.
   */
  // `rawIdsOut`, if given a Set, is populated with EVERY asset id seen on the device --
  // before the excludedAlbumIds filter below removes any. Callers that need to tell
  // "genuinely deleted from the device" apart from "just excluded from Lomorage" (e.g.
  // pruning stale SQLite rows) need that unfiltered set; piggybacking on this existing
  // pagination pass avoids a second full device scan just to get it.
  async getAllAssets(onPage = null, pageSize = 500, excludedAlbumIds = [], rawIdsOut = null) {
    let allAssets = [];
    let after = null;
    let hasNextPage = true;
    let pageNum = 0;

    // Fetch the Set of excluded asset IDs upfront
    const excludedSet = await this.getExcludedAssetIds(excludedAlbumIds);

    while (hasNextPage) {
      pageNum++;
      const result = await this.getAssets(pageSize, after);
      let assets = result.assets || [];

      if (rawIdsOut) {
        for (const a of assets) rawIdsOut.add(a.id);
      }

      // Filter out assets that belong to excluded albums
      if (excludedSet.size > 0) {
        const originalCount = assets.length;
        assets = assets.filter(a => !excludedSet.has(a.id));
        if (assets.length < originalCount) {
          console.log(`[MediaService] Filtered out ${originalCount - assets.length} excluded assets on page ${pageNum}`);
        }
      }

      allAssets = allAssets.concat(assets);

      if (onPage) {
        await onPage(assets, pageNum);
      }

      after = result.endCursor;
      hasNextPage = result.hasNextPage && assets.length > 0;

      console.log(`[MediaService] getAllAssets page ${pageNum}: ${assets.length} assets (total: ${allAssets.length}, hasNextPage: ${hasNextPage})`);
    }

    return allAssets;
  }

  async getAssetInfo(assetId, options = { shouldDownloadFromNetwork: false }) {
    try {
      const info = await MediaLibrary.getAssetInfoAsync(assetId, options);
      if (info) {
        if (info.uri) info.uri = this.normalizeUri(info.uri);
        if (info.localUri) info.localUri = this.normalizeUri(info.localUri);
      }
      return info;
    } catch (e) {
      console.error(`Failed to get info for asset ${assetId}`, e);
      return null;
    }
  }

  // Get file size in bytes for a local asset using Expo FileSystem
  async getAssetSize(assetId) {
    try {
      const info = await this.getAssetInfo(assetId);
      if (!info) return 0;
      const uri = info.localUri || info.uri;
      if (!uri) return 0;
      const fileInfo = await LegacyFileSystem.getInfoAsync(uri, { size: true });
      return fileInfo.exists ? (fileInfo.size || 0) : 0;
    } catch (e) {
      console.error(`[MediaService] Failed to get size for ${assetId}:`, e);
      return 0;
    }
  }

  /**
   * Calculate SHA-1 hash of a file.
   * 
   * Strategy (mirrors lomo-android's LomoUtils.toSHA1EX):
   *  - Use expo-file-system/legacy readAsStringAsync with base64 encoding + position/length
   *    for chunked streaming. This uses native file I/O the same way Android's FileInputStream does,
   *    avoiding the ExpoFile.open() sandbox restriction.
   *  - For small files (<= 50MB), use file.bytes() + Crypto.digest as a simpler path.
   * 
   * Returns lowercase hex SHA-1 string, or null on failure.
   */
  async calculateHash(fileUri, silent = false) {
    try {
      if (!fileUri) return null;

      // Normalize URI
      const normalizedUri = this.normalizeUri(fileUri);

      if (!silent) console.log(`[MediaService] Hashing: ${normalizedUri}`);

      let fileSize = 0;
      if (!normalizedUri.startsWith('content://')) {
        // Use encoded URI for Expo FileSystem to prevent fragment truncation
        const fileInfo = await LegacyFileSystem.getInfoAsync(normalizedUri, { size: true });
        if (!fileInfo.exists) {
          if (!silent) console.log(`[MediaService] File does not exist: ${normalizedUri}`);
          return null;
        }
        fileSize = fileInfo.size || 0;
        if (fileSize === 0) {
          if (!silent) console.log(`[MediaService] File size is 0: ${normalizedUri}`);
          return null;
        }
      }

      // NATIVE HASHER: Pass the RAW path string. 
      // Native File APIs (Java/Kotlin) expect literal characters, not URL encoding.
      let digest = null;
      let usedNative = false;

      try {
        const rawPath = fileUri.replace('file://', '');
        if (!silent) console.log(`[MediaService] Native hasher call on raw path: ${rawPath}`);
        const startTime = Date.now();
        digest = await hashFileAsync(rawPath);
        const duration = Date.now() - startTime;
        
        if (digest) {
           usedNative = true;
           digest = digest.toLowerCase();
           if (!silent) console.log(`[MediaService] NATIVE Hash complete: ${digest} (${duration}ms)`);
           return digest;
        }
      } catch (nativeError) {
        if (!silent) console.warn(`[MediaService] Native hasher error on raw path:`, nativeError.message);
      }

      if (!usedNative) {
        // --- FALLBACK PURE JS CHUNKING (SLOW) ---
        // Use chunked base64 streaming via legacy readAsStringAsync.
        const sha1 = require('js-sha1');
        const hasher = sha1.create();
        const CHUNK_SIZE = 1024 * 1024; // 1MB chunks
        let position = 0;
        const startTime = Date.now();

        if (!silent) console.log(`[MediaService] Native hasher unavailable. Using SLOW JS streaming for ${fileSize} bytes in ${Math.ceil(fileSize / CHUNK_SIZE)} chunks...`);

        while (position < fileSize) {
          const length = Math.min(CHUNK_SIZE, fileSize - position);
          const base64Chunk = await LegacyFileSystem.readAsStringAsync(normalizedUri, {
            encoding: LegacyFileSystem.EncodingType.Base64,
            position,
            length,
          });

          // Decode base64 to byte array and feed to hasher
          const binary = global.atob(base64Chunk);
          const uint8 = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) {
            uint8[i] = binary.charCodeAt(i);
          }
          hasher.update(uint8);
          position += length;

          // Yield to prevent UI thread blocking
          if (position % (5 * CHUNK_SIZE) === 0 || position >= fileSize) {
             await new Promise(resolve => setTimeout(resolve, 0));
          }
        }
        digest = hasher.hex();
        const duration = Date.now() - startTime;
        if (!silent) console.log(`[MediaService] JS Hash complete in ${duration}ms (${fileSize} bytes): ${digest.substring(0, 8)}...`);
      }

      return digest;

    } catch (error) {
      console.error(`[MediaService] calculateHash failed for ${fileUri}:`, error.message);
      return null;
    }
  }

  async deleteRemoteAsset(id, isHash = false) {
    try {
      const serverUrl = AuthService.getServerUrl();
      const token = AuthService.getToken();
      
      const payload = {
        List: [{
           ID: id,
           Type: isHash ? 1 : 0
        }]
      };

      console.log(`[MediaService] Deleting remote asset: ${id} (isHash=${isHash})`);
      
      const response = await axios.delete(`${serverUrl}/asset`, {
        headers: { Authorization: `token=${token}` },
        data: payload
      });

      // lomod answers 200 even when it couldn't delete: the item's Result says (e.g. a file it
      // still has open). Saying it was deleted then would let the photo vanish from the app
      // while it stays in the backup.
      const [failure] = failedDeletes(response.data);
      if (failure) throw new Error(failure.reason || 'The server could not delete this photo.');
      return true;
    } catch (error) {
      console.error('[MediaService] Error deleting remote asset:', error.message);
      throw error;
    }
  }

  async deleteLocalAsset(localId) {
    try {
      const realId = localId.startsWith('local-') ? localId.replace('local-', '') : localId;
      console.log(`[MediaService] Deleting local asset natively: ${realId}`);
      await MediaLibrary.deleteAssetsAsync([realId]);
      return true;
    } catch (error) {
      console.error('[MediaService] Error deleting local asset:', error.message);
      if (error.message && error.message.includes("didn't grant write permission")) {
         throw new Error("System deletion was cancelled. Android requires you to explicitly tap 'Allow' or 'Move to Trash' in the popup to delete photos from the device.");
      }
      throw error;
    }
  }

  async isLivePhotoAsync(uri) {
    if (Platform.OS !== 'ios' || !uri) return false;
    try {
      return await isLivePhotoAsync(uri);
    } catch (e) {
      console.warn('[MediaService] isLivePhotoAsync check failed:', e.message);
      return false;
    }
  }

  async prepareLivePhotoBackupAsync(uri) {
    if (Platform.OS !== 'ios' || !uri) return null;
    try {
      return await prepareLivePhotoBackupAsync(uri);
    } catch (e) {
      console.error('[MediaService] prepareLivePhotoBackupAsync failed:', e.message);
      throw e;
    }
  }

  async getLocalLivePhotoVideoUriAsync(uri) {
    if (Platform.OS !== 'ios' || !uri) return null;
    try {
      return await getLocalLivePhotoVideoUriAsync(uri);
    } catch (e) {
      console.error('[MediaService] getLocalLivePhotoVideoUriAsync failed:', e.message);
      throw e;
    }
  }

  async extractVideoFromZipAsync(zipUri) {
    if (Platform.OS !== 'ios' || !zipUri) return null;
    try {
      return await extractVideoFromZipAsync(zipUri);
    } catch (e) {
      console.error('[MediaService] extractVideoFromZipAsync failed:', e.message);
      throw e;
    }
  }

  async deleteLocalAssets(localIds) {
    try {
      const realIds = localIds.map(id => id.startsWith('local-') ? id.replace('local-', '') : id);
      console.log(`[MediaService] Deleting local assets natively in bulk:`, realIds);
      await MediaLibrary.deleteAssetsAsync(realIds);
      return true;
    } catch (error) {
      console.error('[MediaService] Error deleting local assets:', error.message);
      if (error.message && error.message.includes("didn't grant write permission")) {
         throw new Error("System deletion was cancelled. Deletion requires you to explicitly tap 'Allow' in the popup.");
      }
      throw error;
    }
  }

  async deleteRemoteAssets(items) {
    try {
      const serverUrl = AuthService.getServerUrl();
      const token = AuthService.getToken();
      
      const payload = {
        List: items.map(item => ({
          ID: item.idOrHash,
          Type: item.isHash ? 1 : 0
        }))
      };

      console.log(`[MediaService] Deleting ${items.length} remote assets in bulk...`);
      
      const response = await axios.delete(`${serverUrl}/asset`, {
        headers: { Authorization: `token=${token}` },
        data: payload
      });

      // Each item's own result (see deleteRemoteAsset): the ones the server kept.
      const refused = failedDeletes(response.data);
      const failed = refused.map(f => f.id);
      if (failed.length > 0) console.warn(`[MediaService] The server kept ${failed.length} of ${items.length} assets.`);
      return { failed, reasons: refused.map(f => f.reason) };
    } catch (error) {
      console.error('[MediaService] Error deleting remote assets in bulk:', error.message);
      throw error;
    }
  }
}

export default new MediaService();
