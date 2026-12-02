import { Platform, AppState, DeviceEventEmitter, Image, PixelRatio } from 'react-native';
import axios from 'axios';
import * as ExpoLomoHasher from '../../modules/expo-lomo-hasher';
import * as FileSystem from 'expo-file-system/legacy';
import * as SecureStore from 'expo-secure-store';
import * as Network from 'expo-network';
import * as Battery from 'expo-battery';
import * as TaskManager from 'expo-task-manager';
import * as BackgroundTask from 'expo-background-task';
import * as MediaLibrary from 'expo-media-library';
import * as Location from 'expo-location';
import AssetDBService from './AssetDBService';
import AuthService from './AuthService';
import RemoteAlbumService from './RemoteAlbumService';
import MediaService from './MediaService';
import TaskSchedulerService from './TaskSchedulerService';
import NetworkQueue from './NetworkQueue';
import ThumbnailLoadTracker from './ThumbnailLoadTracker';
import { isAiAllowed } from './liteMode';
import ModelAssetService from './ModelAssetService';
import { recognizeText } from '@infinitered/react-native-mlkit-text-recognition';
import { MlKitFaceDetector } from './ai/mlkitFaceDetector';
import { pinyin } from 'pinyin-pro';
import { startKeepAlive, stopKeepAlive } from '../../modules/expo-background-keepalive';
import { readJpegExifOrientation, readImagePhysicalDimensions, base64ToFloat32Array } from './ai/imageBinaryParsing';
import { cosineSimilarity } from './ai/vectorMath';
import { extractTimeRange } from './ai/searchQueryParser';
import { processBlocksToMetadata } from './ai/ocrUtils';
import { buildFaceBoundingBox, isFaceTooSmall, isBystanderFace, minFaceSizeForScale, minFaceSizeForPreview, jpegSize, attachEyeLandmarks } from './ai/faceGeometry';
import { translateToEnglish } from './ai/translateQuery';
import { rankFaceAlbumMatches, groupDuplicateFaceAlbums, titleForFaceAlbumMerge, DEFAULT_FACE_MATCH_THRESHOLD } from './ai/faceAlbumMatching';
import { clusterDuplicateAssets } from './ai/duplicateDetection';
import { reportNonFatal } from './crashReporting';
import { previewDiagnostics } from './ai/previewDiagnostics';

// What kind of file ML Kit was handed, without the path itself.
function describeFaceImage(uri) {
  const value = String(uri || '');
  if (/\/analysis-\d+\.jpg$/.test(value)) return 'downscaled';
  if (value.includes('temp_face_cover_')) return 'cover';
  if (value.startsWith('content://')) return 'content';
  if (FileSystem.cacheDirectory && value.startsWith(FileSystem.cacheDirectory)) return 'cache';
  if (value.startsWith('file://')) return 'file';
  return 'other';
}

// faceRecVersion:
//    1  done
//    0 / NULL  pending
//   -1  failed outside detection (embedding, network, database); the remote
//       scan retries it on the next sync, the local scan does not
//   -2  given up: smaller than ML Kit's 32px minimum, or detection failed
//       MAX_FACE_DETECT_FAILURES times in a row
//   -3, -4, ...  detection failed 1, 2, ... times so far (unreadable file,
//       ML Kit failing on it, a failed Android downscale); both scans retry it
//       on their next pass. Counted, because a remote retry downloads the
//       preview again: without a limit, one photo the detector always fails on
//       was fetched from the server on every sync. A detector that is unusable
//       as a whole (DETECTOR_UNAVAILABLE_KINDS) leaves the state unchanged.
// The reset/rebuild actions, a new hash for the photo, and Free Up Space
// re-keying a row to the remote one set 0 again.
export const FACE_REC_FAILED = -1;
export const FACE_REC_GIVEN_UP = -2;
export const FACE_REC_FIRST_RETRY = -3;
export const MAX_FACE_DETECT_FAILURES = 3;
// Failures that say the device's detector is unusable, not that this photo is.
// out_of_memory is not one: a huge photo can cause it on its own.
const DETECTOR_UNAVAILABLE_KINDS = new Set(['init_failed', 'module_missing', 'not_initialized']);
// expo-lomo-hasher's code for "the downscaled copy could not be written".
export const ANALYSIS_CACHE_WRITE_ERROR = 'ERR_ANALYSIS_CACHE_WRITE';

// Local photos whose face step is still owed: never tried, or failed in
// detection but not yet given up on. -1 is left out: the local scan has never
// retried those. Only once the photo has a hash: faces are filed into server
// albums by hash, and without one the scan would create an album and add
// [null] to it. Such a photo waits, pending, until backup or sync hashes it.
// Shared by the status count, the progress total and the batch query so the
// three agree.
const LOCAL_FACE_PENDING_SQL = `hash IS NOT NULL AND hash != '' AND (faceRecVersion IS NULL OR faceRecVersion = 0 OR faceRecVersion <= ${FACE_REC_FIRST_RETRY})`;

function faceDetectFailuresIn(faceRecVersion) {
  return faceRecVersion <= FACE_REC_FIRST_RETRY ? FACE_REC_FIRST_RETRY + 1 - faceRecVersion : 0;
}

// One more failed detection: -3, -4, then -2.
export function faceRecCountedFailureVersion(previousVersion) {
  const failures = faceDetectFailuresIn(previousVersion) + 1;
  return failures >= MAX_FACE_DETECT_FAILURES ? FACE_REC_GIVEN_UP : FACE_REC_FIRST_RETRY + 1 - failures;
}

// The detector itself was not usable (it could not be set up, ML Kit's face
// module is missing, or no detector was installed), as opposed to failing on
// one photo.
export function isFaceDetectorUnavailable(error) {
  const kind = error?.faceDetectionKind;
  if (!kind) return false;
  return error.faceDetectionStage === 'initialize' || DETECTOR_UNAVAILABLE_KINDS.has(kind);
}

// The state to save after a failure, given the state before it. Only a
// failure _detectFaces tagged is a detection failure: the same catch also sees
// embedding and database errors, which stay -1.
export function faceRecFailureVersion(error, previousVersion) {
  const kind = error?.faceDetectionKind;
  if (!kind) return FACE_REC_FAILED;
  // Nothing was learned about this photo. Keep its state (pending, or the
  // failures counted so far), so a detector that recovers later still gets
  // every photo it missed.
  if (isFaceDetectorUnavailable(error)) return previousVersion ?? null;
  if (kind === 'too_small') return FACE_REC_GIVEN_UP;
  return faceRecCountedFailureVersion(previousVersion);
}

// A row can be selected for another step (OCR, phash, CLIP) while its face
// state is already final.
export function needsFaceDetection(faceRecVersion) {
  return !faceRecVersion || (faceRecVersion < 1 && faceRecVersion !== FACE_REC_GIVEN_UP);
}

// ML Kit's own failure texts, grouped. Read on the device only: the message
// embeds the file path and is never sent.
//
// Order matters: a read error carries the file name, and a name can contain
// any of the phrases below ("at least 32 guests.jpg"). So the read error is
// recognised first, by RNMLKitImage's fixed prefix, and "too small" (the only
// category that gives up at once) needs ML Kit's whole sentence ending a line.
const RNMLKIT_IMAGE_LOAD_PREFIX = 'RNMLKitImage: Could not load image from ';
const MLKIT_TOO_SMALL = /(^|: )InputImage width and height should be at least 32!$/m;

export function classifyFaceDetectionError(error) {
  const message = String(error?.message || error || '');
  if (message.includes(RNMLKIT_IMAGE_LOAD_PREFIX)) return 'load_failed';
  if (MLKIT_TOO_SMALL.test(message)) return 'too_small';
  if (/Could not load image|could not be resolved|FileNotFound|No such file|ENOENT/i.test(message)) return 'load_failed';
  if (/not initialized/i.test(message)) return 'not_initialized';
  if (/bundled face module/i.test(message)) return 'module_missing';
  if (/Failed to init/i.test(message)) return 'init_failed';
  if (/Failed to run/i.test(message)) return 'run_failed';
  if (/OutOfMemory/i.test(message)) return 'out_of_memory';
  return 'other';
}

export const BACKGROUND_AI_SYNC_TASK = 'LOMO_AI_SYNC_TASK';
// After a remote-feature download pass that settled none of its rows, how long later passes
// skip it while the same rows are still pending. New remote rows (a different count) end the
// wait at once, and so does an app restart (the stall is kept in memory only).
export const REMOTE_DOWNLOAD_STALL_MS = 30 * 60 * 1000;

export function shouldSkipStalledDownloadPass(stall, pendingCount, now) {
  if (!stall || pendingCount === 0) return false;
  if (stall.pending !== pendingCount) return false;
  return now - stall.at < REMOTE_DOWNLOAD_STALL_MS;
}

class AIService {
  constructor() {
    this.isProcessing = false;
    this.isSyncing = false;
    // Start small — the buffer doubles as vectors are loaded (see _ensureVectorCapacity).
    // 20,000 × 512 × 4 bytes = 40MB pre-allocated on startup was causing iOS memory warnings.
    this.vectorCapacity = 1000;
    this.vectorDims = 512;
    this.vectorBuffer = new Float32Array(this.vectorCapacity * this.vectorDims);
    this.vectorIds = new Array(this.vectorCapacity);
    this.vectorIdToIndex = new Map();
    this.vectorCount = 0;
    this.ocrCache = new Map(); // id -> string
    this.lastReconnectAttempt = 0; // throttles _tryReconnectOnNetworkError below
    this.status = { isProcessing: false, current: 0, total: 0, message: 'Idle' };
    this.isPHashClearedInMemory = false;
    this.isCLIPClearedInMemory = false;
    this.duplicateGroupsCache = null;
    this.duplicateGroupsCacheTime = 0;
    this.isPrewarming = false;
    this.isPrewarmed = false;
    this.prewarmPromise = null;
    this.faceAlbumCache = null; // [ { id, title, coverEmbedding, coverImageBase64 } ]
    // minFaceSize: 0.1 (face must be >=10% of image width) is deliberately
    // strict for the automatic clustering pipeline, to keep small background
    // bystanders out of face albums. That same strictness works against a
    // user who explicitly long-pressed one specific photo to set as a cover
    // -- plenty of normal photos don't have the subject filling 10% of the
    // frame, and "no face detected" on an obviously-has-a-face photo was the
    // result. This second detector is only used for that explicit, one-photo
    // flow, where there's no "is this really the subject" ambiguity to guard
    // against.
    // Native ML Kit keeps one detector for the whole app, so the later
    // initialize() replaces the first. Neither is installed here: _detectFaces
    // installs the one it is about to use.
    this.faceDetector = new MlKitFaceDetector({ performanceMode: 'accurate', minFaceSize: 0.1, landmarkMode: true });
    this.manualPickFaceDetector = new MlKitFaceDetector({ performanceMode: 'accurate', minFaceSize: 0.02, landmarkMode: true });
    // Face clustering ships for real: face detection results are written to the
    // server by default. Set `lomorage_face_dry_run` / the Settings toggle to
    // run detection WITHOUT writing to DB or server (debug only).
    this.faceDryRun = false;

    // Immediately give up the network the moment the user touches the screen, rather
    // than waiting for the in-flight background-sync request to finish on its own --
    // a single metadata batch can take many seconds on a slow server, and
    // TaskSchedulerService.waitUntilIdle() only re-checks *between* batches, so without
    // this an already-dispatched request keeps running (and keeps competing with
    // whatever the user just triggered) for however long it takes to complete. Safe to
    // cancel unconditionally: every catch block around these requests already treats a
    // failure as "nothing persisted, naturally retried next pass" (see syncEmbeddings).
    DeviceEventEmitter.addListener('user_interaction', () => {
      NetworkQueue.cancelGroup('AIService');
    });
  }

  // Paces background-sync requests relative to how long the server actually took to
  // respond, instead of a fixed guess that's wrong on either end of the hardware
  // spectrum -- a fast/lightly-loaded server gets barely any gap (near-continuous
  // throughput), a struggling one gets real breathing room, and neither needs a
  // hand-tuned constant. Floored so we never hammer a fast server, capped so a
  // pathologically slow one doesn't stall the loop for minutes.
  async _pacedDelay(elapsedMs) {
    const delay = Math.min(5000, Math.max(500, elapsedMs));
    await new Promise(resolve => setTimeout(resolve, delay));
  }

  // TaskSchedulerService.isInteractive() only stays true for 3s after the last touch,
  // but a thumbnail fetch can still be in flight for far longer than that on a loaded
  // server (15-20s+ observed) -- the user scrolls once, lets go, and waitUntilIdle()
  // would consider that idle while a dozen grid tiles are still actively loading.
  // ThumbnailLoadTracker tracks that more precisely (see SyncService's identical use of
  // it for GPS backfill). Deadline-capped so a stuck counter can't stall sync forever.
  async _waitForThumbnailsIdle() {
    const deadline = Date.now() + 8000;
    while (ThumbnailLoadTracker.isActive() && AppState.currentState === 'active' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  /**
   * Background sync calls set skipAutoProbe (to avoid popping the "Connection Lost"
   * alert on every single failed item), which also means AuthService's dual-connection
   * failover never runs for them. If the server URL has actually gone stale (not just a
   * one-off blip), nothing else would fix it until some other foreground request happens
   * to fail without skipAutoProbe. So on a network-type error here, silently attempt the
   * same failover AuthService uses, throttled so a broken connection isn't hammered.
   */
  async _tryReconnectOnNetworkError(e) {
    const isNetworkError = !e.response && (
      e.code === 'ECONNABORTED' ||
      e.message?.includes('Network Error') ||
      e.code === 'ETIMEDOUT'
    );
    if (!isNetworkError) return;
    if (Date.now() - this.lastReconnectAttempt < 30000) return;
    this.lastReconnectAttempt = Date.now();
    try {
      await AuthService.determineBestConnection();
    } catch (err) {
      console.warn('[AIService] Silent reconnect attempt failed:', err.message);
    }
  }

  async prewarmVectorCache() {
    if (this.isPrewarming || this.isPrewarmed) return this.prewarmPromise;
    this.isPrewarming = true;
    this.prewarmPromise = (async () => {
      const AssetDBService = require('./AssetDBService').default;
      const db = AssetDBService.db;
      if (!db) return;

      try {
        console.log('[AIService] Starting background prewarming of vector cache...');
        const startPrewarm = Date.now();
        const candidateRows = await db.getAllAsync('SELECT id FROM MediaAsset WHERE clipEmbedding IS NOT NULL OR ocrText IS NOT NULL');
        
        const missingIds = [];
        for (const row of candidateRows) {
            if (!this.vectorIdToIndex.has(row.id) || !this.ocrCache.has(row.id)) {
                missingIds.push(row.id);
            }
        }

        const chunkSize = 1500;
        for (let i = 0; i < missingIds.length; i += chunkSize) {
          const chunk = missingIds.slice(i, i + chunkSize);
          const placeholders = chunk.map(() => '?').join(',');
          const chunkRows = await db.getAllAsync(`SELECT id, clipEmbedding, ocrText FROM MediaAsset WHERE id IN (${placeholders})`, chunk);
          
          for (const crow of chunkRows) {
            if (crow.clipEmbedding && crow.clipEmbedding.length >= 100) {
              try { this._setVector(crow.id, base64ToFloat32Array(crow.clipEmbedding)); } catch (e) {}
            }
            this.ocrCache.set(crow.id, crow.ocrText || 'none');
          }
          // Yield to UI to avoid dropping frames during startup
          await new Promise(resolve => setTimeout(resolve, 30)); 
        }
        
        this.isPrewarmed = true;
        console.log(`[AIService] Successfully prewarmed ${missingIds.length} items. Total cache: ${this.vectorCount}. Took ${Date.now() - startPrewarm}ms.`);
      } catch (err) {
        console.error('[AIService] Error prewarming vector cache:', err);
      } finally {
        this.isPrewarming = false;
      }
    })();
    return this.prewarmPromise;
  }

  clearDuplicateCache() {
    this.duplicateGroupsCache = null;
    this.duplicateGroupsCacheTime = 0;
  }

  _ensureVectorCapacity(requiredCount) {
    if (requiredCount > this.vectorCapacity) {
      this.vectorCapacity = Math.max(this.vectorCapacity * 2, requiredCount);
      const newBuffer = new Float32Array(this.vectorCapacity * this.vectorDims);
      newBuffer.set(this.vectorBuffer);
      this.vectorBuffer = newBuffer;
      const newIds = new Array(this.vectorCapacity);
      for (let i = 0; i < this.vectorCount; i++) {
        newIds[i] = this.vectorIds[i];
      }
      this.vectorIds = newIds;
    }
  }

  _setVector(id, float32Array) {
    if (!float32Array || float32Array.length !== this.vectorDims) return;
    
    let index = this.vectorIdToIndex.get(id);
    if (index === undefined) {
      index = this.vectorCount;
      this._ensureVectorCapacity(this.vectorCount + 1);
      this.vectorIds[index] = id;
      this.vectorIdToIndex.set(id, index);
      this.vectorCount++;
    }
    
    this.vectorBuffer.set(float32Array, index * this.vectorDims);
  }

  _deleteVector(id) {
    const index = this.vectorIdToIndex.get(id);
    if (index === undefined) return;

    // Swap with the last element to keep the array contiguous
    const lastIndex = this.vectorCount - 1;
    if (index !== lastIndex) {
      const lastId = this.vectorIds[lastIndex];
      this.vectorIds[index] = lastId;
      this.vectorIdToIndex.set(lastId, index);
      
      const offsetTo = index * this.vectorDims;
      const offsetFrom = lastIndex * this.vectorDims;
      for (let d = 0; d < this.vectorDims; d++) {
        this.vectorBuffer[offsetTo + d] = this.vectorBuffer[offsetFrom + d];
      }
    }
    
    this.vectorIds[lastIndex] = undefined;
    this.vectorIdToIndex.delete(id);
    this.vectorCount--;
  }

  removeDuplicateGroupFromCache(assetIds) {
    if (!this.duplicateGroupsCache) return;
    const idsSet = new Set(assetIds);
    this.duplicateGroupsCache = this.duplicateGroupsCache.filter(group => {
      // If the first item of the group is in the ignored set, remove the entire group from cache
      return !idsSet.has(group[0]?.id);
    });
  }

  getProcessingStatus() {
    return this.status;
  }

  // Pushes one "just found" entry (most recent first, capped) onto the live status,
  // for the Settings > AI & Search "currently processing" card. Only called for real,
  // human-meaningful events (text found, a face matched/discovered) -- never fabricated.
  _pushRecentFind(entry) {
    const list = [entry, ...(this.status.recentFinds || [])].slice(0, 4);
    this.status = { ...this.status, recentFinds: list };
    DeviceEventEmitter.emit('ai_processing_status', this.status);
  }

  // Read-only breakdown for the Settings > AI & Search screen. Mirrors the exact
  // "done" conditions processLocalEmbeddings()/syncEmbeddings() already use, so these
  // numbers never drift from what the background workers actually consider finished.
  async getDetailedIndexStatus() {
    const db = AssetDBService.db;
    if (!db) return null;
    try {
      const count = async (whereExtra) => {
        const row = await db.getFirstAsync(`SELECT COUNT(*) as c FROM MediaAsset WHERE isLocal = 1 AND mediaType = "photo" AND ${whereExtra}`);
        return row?.c || 0;
      };

      const total = await count('1=1');
      // Note: "< 1" (not "= 0") would also match the -1 "permanently failed" sentinel,
      // which would count already-attempted-and-failed items as still pending forever.
      const pending = await count(`(
        (clipEmbeddingVersion IS NULL OR clipEmbeddingVersion = 0)
        OR (phash IS NULL OR phash = "")
        OR (ocrText IS NULL)
        OR (${LOCAL_FACE_PENDING_SQL})
      )`);

      const semantic = await count('clipEmbeddingVersion IS NOT NULL AND clipEmbeddingVersion >= 1');
      const text = await count('ocrText IS NOT NULL');
      const faces = await count('faceRecVersion IS NOT NULL AND faceRecVersion >= 1');
      const duplicates = await count('phash IS NOT NULL AND phash != ""');

      // Sync group: candidate pool = locally analyzed + backed-up items eligible to upload;
      // "uploaded" = candidates that already have a mirrored isLocal=0 row (same test the
      // upload loop itself uses to decide what's still pending).
      const semanticCandidates = await db.getFirstAsync(`
        SELECT COUNT(*) as c FROM MediaAsset
        WHERE isLocal = 1 AND uploaded = 1 AND clipEmbedding IS NOT NULL AND clipEmbedding != "" AND clipEmbedding != "failed"
      `);
      const semanticPendingUpload = await db.getFirstAsync(`
        SELECT COUNT(*) as c FROM MediaAsset
        WHERE isLocal = 1 AND uploaded = 1 AND clipEmbedding IS NOT NULL AND clipEmbedding != "" AND clipEmbedding != "failed"
          AND hash NOT IN (SELECT hash FROM MediaAsset WHERE isLocal = 0 AND clipEmbedding IS NOT NULL AND clipEmbedding != "")
      `);
      const phashCandidates = await db.getFirstAsync(`
        SELECT COUNT(*) as c FROM MediaAsset
        WHERE isLocal = 1 AND uploaded = 1 AND phash IS NOT NULL AND phash != "" AND phash != "failed" AND phash != "none"
      `);
      const phashPendingUpload = await db.getFirstAsync(`
        SELECT COUNT(*) as c FROM MediaAsset
        WHERE isLocal = 1 AND uploaded = 1 AND phash IS NOT NULL AND phash != "" AND phash != "failed" AND phash != "none"
          AND hash NOT IN (SELECT hash FROM MediaAsset WHERE isLocal = 0 AND phash IS NOT NULL AND phash != "")
      `);

      const uploadCandidates = (semanticCandidates?.c || 0) + (phashCandidates?.c || 0);
      const uploadPending = (semanticPendingUpload?.c || 0) + (phashPendingUpload?.c || 0);
      const uploaded = Math.max(0, uploadCandidates - uploadPending);

      const remoteTotalRow = await db.getFirstAsync(`SELECT COUNT(*) as c FROM MediaAsset WHERE isLocal = 0 AND mediaType = "photo"`);
      const remoteDoneRow = await db.getFirstAsync(`
        SELECT COUNT(*) as c FROM MediaAsset
        WHERE isLocal = 0 AND mediaType = "photo" AND clipEmbedding IS NOT NULL AND clipEmbedding != "" AND clipEmbedding != "failed"
      `);
      const remoteTotal = remoteTotalRow?.c || 0;
      const remoteDone = remoteDoneRow?.c || 0;

      return {
        onDevice: {
          total,
          analyzed: Math.max(0, total - pending),
          semantic, text, faces, duplicates
        },
        sync: {
          uploaded, uploadCandidates,
          remoteDone, remoteTotal
        }
      };
    } catch (e) {
      console.warn('[AIService] getDetailedIndexStatus failed:', e.message);
      return null;
    }
  }

  // Check if device is connected to Wi-Fi and charging based on settings constraints
  async isIdleForAI() {
    try {
      const savedAiWifiOnly = await SecureStore.getItemAsync('lomorage_ai_wifi_only');
      const aiWifiOnly = savedAiWifiOnly !== 'false'; // default to true
      
      const savedAiChargingOnly = await SecureStore.getItemAsync('lomorage_ai_charging_only');
      const aiChargingOnly = savedAiChargingOnly !== 'false'; // default to true

      const netState = await Network.getNetworkStateAsync();
      const isWifi = netState.type === Network.NetworkStateType.WIFI;

      const battState = await Battery.getBatteryStateAsync();
      const isCharging = battState === Battery.BatteryState.CHARGING || battState === Battery.BatteryState.FULL;

      const wifiPass = !aiWifiOnly || isWifi;
      const chargingPass = !aiChargingOnly || isCharging;

      return wifiPass && chargingPass;
    } catch (e) {
      console.warn('[AIService] Failed to check Wi-Fi/Charging status, assuming not idle:', e);
      return false;
    }
  }

  // Human-readable reason indexing isn't running right now, for the Settings breakdown.
  // Returns null when nothing is blocking it (it may still just be between batches).
  async getIdleBlockReason() {
    try {
      const savedAiWifiOnly = await SecureStore.getItemAsync('lomorage_ai_wifi_only');
      const aiWifiOnly = savedAiWifiOnly !== 'false';
      const savedAiChargingOnly = await SecureStore.getItemAsync('lomorage_ai_charging_only');
      const aiChargingOnly = savedAiChargingOnly !== 'false';

      const netState = await Network.getNetworkStateAsync();
      const isWifi = netState.type === Network.NetworkStateType.WIFI;
      const battState = await Battery.getBatteryStateAsync();
      const isCharging = battState === Battery.BatteryState.CHARGING || battState === Battery.BatteryState.FULL;

      if (aiWifiOnly && !isWifi) return 'Connect to Wi-Fi to continue indexing.';
      if (aiChargingOnly && !isCharging) return 'Plug in your phone to continue indexing.';
      return null;
    } catch (e) {
      return null;
    }
  }

  // Generate vector from text
  async getTextEmbedding(text) {
    try {
      const base64 = await ExpoLomoHasher.encodeTextEmbeddingAsync(
        text,
        await ModelAssetService.getModelPath('textual_quant.onnx'),
        await ModelAssetService.getModelPath('vocab.json'),
        await ModelAssetService.getModelPath('merges.txt')
      );
      return base64ToFloat32Array(base64);
    } catch (error) {
      console.error('[AIService] Failed to get text embedding:', error);
      throw error;
    }
  }



  // Register the OS-level background fetch task
  async registerBackgroundSync() {
    if (Platform.OS === 'web') return;
    try {
      const status = await BackgroundTask.getStatusAsync();
      if (status === BackgroundTask.BackgroundTaskStatus.Restricted || status === BackgroundTask.BackgroundTaskStatus.Denied) {
        console.log('[AIService] Background sync registration denied by user.');
        return;
      }

      const isRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_AI_SYNC_TASK);
      if (!isRegistered) {
        await BackgroundTask.registerTaskAsync(BACKGROUND_AI_SYNC_TASK, {
          minimumInterval: 60, // minutes (expo-background-task takes minutes, not seconds)
          stopOnTerminate: false,
          startOnBoot: true,
        });
        console.log('[AIService] Background AI sync task registered successfully.');
      }
    } catch (e) {
      console.warn('[AIService] Failed to register background AI sync task:', e.message);
    }
  }

  async unregisterBackgroundSync() {
    if (Platform.OS === 'web') return;
    try {
      const isRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_AI_SYNC_TASK);
      if (isRegistered) {
        await BackgroundTask.unregisterTaskAsync(BACKGROUND_AI_SYNC_TASK);
        console.log('[AIService] Background AI sync task unregistered.');
      }
    } catch (e) {
      console.warn('[AIService] Failed to unregister background AI sync task:', e.message);
    }
  }

  async _getOrientedDimensions(localAssetId, localPath, rawWidth, rawHeight) {
    console.log(`[AIService] _getOrientedDimensions called for localAssetId=${localAssetId}, rawWidth=${rawWidth}, rawHeight=${rawHeight}`);
    let w = rawWidth || 0;
    let h = rawHeight || 0;

    if (Platform.OS === 'android') {
      let filePath = localPath;
      console.log(`[AIService] [Android] Initial filePath: ${filePath}`);

      // 1. Resolve content:// URIs to localUri if possible
      if (filePath && filePath.startsWith('content://')) {
        try {
          const info = await MediaLibrary.getAssetInfoAsync(localAssetId, { shouldDownloadFromNetwork: false });
          if (info?.localUri) {
            filePath = info.localUri;
            console.log(`[AIService] [Android] Resolved content:// to localUri: ${filePath}`);
          }
          if (!w && info?.width) w = info.width;
          if (!h && info?.height) h = info.height;
        } catch (e) {
          console.warn(`[AIService] [Android] MediaLibrary getAssetInfoAsync failed for ${localAssetId}:`, e.message);
        }
      }

      // 2. Measure dimensions using our pure JS physical reader.
      if (filePath) {
        try {
          const physicalSize = await readImagePhysicalDimensions(filePath);
          if (physicalSize && physicalSize.w > 0 && physicalSize.h > 0) {
            let orientedW = physicalSize.w;
            let orientedH = physicalSize.h;
            let exifOrientation = 1;
            try {
              exifOrientation = await readJpegExifOrientation(filePath);
              console.log(`[AIService] [Android] readImagePhysicalDimensions physical parse succeeded: ${physicalSize.w}x${physicalSize.h}, EXIF Orientation: ${exifOrientation}`);
            } catch (exifErr) {
              console.warn(`[AIService] [Android] Failed to read EXIF orientation inside physical block:`, exifErr.message);
            }
            if ([5, 6, 7, 8].includes(exifOrientation)) {
              console.log(`[AIService] [Android] Swapping physical dimensions ${orientedW}x${orientedH} -> ${orientedH}x${orientedW}`);
              [orientedW, orientedH] = [orientedH, orientedW];
            }
            console.log(`[AIService] [Android] Returning oriented physical size: w=${orientedW}, h=${orientedH}`);
            return { w: orientedW, h: orientedH };
          }
        } catch (e) {
          console.warn(`[AIService] [Android] readImagePhysicalDimensions failed for path ${filePath}:`, e.message);
        }
      }

      // Fallback: Measure dimensions using Image.getSize (returns raw dimensions, unscaled)
      if (filePath) {
        try {
          const size = await new Promise((resolve, reject) =>
            Image.getSize(filePath, (ww, hh) => {
              console.log(`[AIService] [Android] Image.getSize fallback raw callback values: ww=${ww}, hh=${hh}`);
              resolve({ w: ww, h: hh });
            }, reject)
          );
          if (size.w > 0 && size.h > 0) {
            let orientedW = size.w;
            let orientedH = size.h;
            let exifOrientation = 1;
            try {
              exifOrientation = await readJpegExifOrientation(filePath);
            } catch (exifErr) {}
            if ([5, 6, 7, 8].includes(exifOrientation)) {
              console.log(`[AIService] [Android] Fallback: Swapping dimensions ${orientedW}x${orientedH} -> ${orientedH}x${orientedW}`);
              [orientedW, orientedH] = [orientedH, orientedW];
            }
            console.log(`[AIService] [Android] Fallback: Returning oriented size: w=${orientedW}, h=${orientedH}`);
            return { w: orientedW, h: orientedH };
          }
        } catch (e) {
          console.warn(`[AIService] [Android] Image.getSize fallback failed for path ${filePath}:`, e.message);
        }
      }

      // 3. Fallback: If Image.getSize failed, fetch EXIF orientation to swap raw dimensions
      console.log(`[AIService] [Android] Falling back to EXIF orientation resolution for ${localAssetId}`);
      let exifOrientation = 1;
      try {
        const info = await MediaLibrary.getAssetInfoAsync(localAssetId, { shouldDownloadFromNetwork: false, includeExif: true });
        exifOrientation = info?.exif?.Orientation ?? info?.exif?.orientation ?? 1;
        if (!w && info?.width) w = info.width;
        if (!h && info?.height) h = info.height;
        console.log(`[AIService] [Android] EXIF resolution succeeded. Raw size: ${w}x${h}, exifOrientation: ${exifOrientation}`);
      } catch (e) {
        console.warn(`[AIService] [Android] MediaLibrary EXIF fallback failed:`, e.message);
      }

      // Read EXIF from file directly if possible and we have a local path
      if (exifOrientation === 1 && filePath && (filePath.startsWith('file://') || filePath.startsWith('/') || /^[a-zA-Z]:[/\\]/.test(filePath))) {
        try {
          exifOrientation = await readJpegExifOrientation(filePath);
          console.log(`[AIService] [Android] Read EXIF directly from file ${filePath}. exifOrientation: ${exifOrientation}`);
        } catch (e) {
          console.warn(`[AIService] [Android] readJpegExifOrientation failed:`, e.message);
        }
      }

      // EXIF orientations 5, 6, 7, 8 imply a 90 or 270 degree rotation — swap w and h
      if (w > 0 && h > 0) {
        if ([5, 6, 7, 8].includes(exifOrientation)) {
          console.log(`[AIService] [Android] EXIF Orientation=${exifOrientation}: Swapping raw dimensions ${w}x${h} -> ${h}x${w}`);
          [w, h] = [h, w];
        } else {
          console.log(`[AIService] [Android] EXIF Orientation=${exifOrientation}: Raw dimensions unchanged ${w}x${h}`);
        }
      }
    } else {
      // iOS
      console.log(`[AIService] [iOS] Resolving oriented dimensions for ${localAssetId}`);
      if (!w || !h) {
        try {
          const info = await MediaLibrary.getAssetInfoAsync(localAssetId, { shouldDownloadFromNetwork: false });
          w = info?.width || w;
          h = info?.height || h;
        } catch (e) {}
      }
    }
    return { w, h };
  }

  // Helper: get oriented dimensions for a file path (local file or downloaded remote file).
  // Uses the pure JS EXIF reader to determine orientation, then applies Image.getSize
  // to get raw pixel dimensions, and swaps if EXIF indicates 90°/270° rotation.
  async _getOrientedDimensionsFromFile(filePath) {
    let w = 0;
    let h = 0;
    
    // Try to get physical dimensions directly from PNG/JPEG headers on Android
    if (Platform.OS === 'android') {
      try {
        const physicalSize = await readImagePhysicalDimensions(filePath);
        if (physicalSize) {
          w = physicalSize.w;
          h = physicalSize.h;
          console.log(`[AIService] _getOrientedDimensionsFromFile physical parse: w=${w}, h=${h}`);
        }
      } catch (e) {
        console.warn(`[AIService] readImagePhysicalDimensions failed in _getOrientedDimensionsFromFile for ${filePath}:`, e.message);
      }
    }

    if (w === 0 || h === 0) {
      try {
        const size = await new Promise((resolve, reject) =>
          Image.getSize(filePath, (ww, hh) => resolve({ w: ww, h: hh }), reject)
        );
        w = size.w;
        h = size.h;
        console.log(`[AIService] _getOrientedDimensionsFromFile Image.getSize fallback: w=${w}, h=${h}`);
      } catch (e) {
        console.warn(`[AIService] Image.getSize failed in _getOrientedDimensionsFromFile for ${filePath}:`, e.message);
      }
    }

    if (Platform.OS === 'android' && w > 0 && h > 0) {
      try {
        const exifOrientation = await readJpegExifOrientation(filePath);
        if ([5, 6, 7, 8].includes(exifOrientation)) {
          console.log(`[AIService] [Android] EXIF Orientation=${exifOrientation} for ${filePath}: Swapping raw dimensions ${w}x${h} -> ${h}x${w}`);
          [w, h] = [h, w];
        }
      } catch (e) {
        console.warn(`[AIService] Failed to read EXIF orientation in _getOrientedDimensionsFromFile:`, e.message);
      }
    }

    return { w, h };
  }

  _processBlocksToMetadata(result, asset) {
    return processBlocksToMetadata(result, asset);
  }

  // Extract OCR manually for an asset
  async extractOCRForAsset(asset, returnFullResult = false) {
    console.log(`[AIService] extractOCRForAsset called for asset ${asset.id}, isLocal=${asset.isLocal}`);
    try {
      let result = null;
      let tempUri = null;
      let imgWidth = asset.width;
      let imgHeight = asset.height;

      if (asset.isLocal || asset.status === 'local' || asset.status === 'synced') {
        let localPath = asset.localCachePath || asset.uri;
        console.log(`[AIService] isLocal branch. initial localPath: ${localPath}`);
        
        let rawWidth = asset.width || 0;
        let rawHeight = asset.height || 0;
        try {
          const info = await MediaService.getAssetInfo(asset.id);
          if (info) {
            if (Platform.OS === 'ios' && !info.localUri) {
              console.log(`[AIService] extractOCRForAsset: Asset ${asset.id} is offloaded to iCloud. Skipping.`);
              return returnFullResult ? { text: 'none', blocks: [] } : 'none';
            }
            rawWidth = info.width || rawWidth;
            rawHeight = info.height || rawHeight;
            if (!localPath) {
              localPath = info.localUri || info.uri;
            }
          }
        } catch (e) {
          console.warn(`[AIService] Failed to get local asset info for OCR dimensions:`, e.message);
        }

        if (!localPath && Platform.OS === 'android') {
           localPath = `content://media/external/images/media/${asset.id}`;
        } else if (!localPath && Platform.OS === 'ios') {
           localPath = `ph://${asset.id}`;
        }

        // Get EXIF-corrected oriented dimensions (MLKit processes in oriented space)
        const oriented = await this._getOrientedDimensions(asset.id, localPath, rawWidth, rawHeight);
        imgWidth = oriented.w;
        imgHeight = oriented.h;
        console.log(`[AIService] Oriented image dimensions for OCR normalization: ${imgWidth}x${imgHeight}`);

        if (localPath) {
          console.log(`[AIService] Calling recognizeText with localPath: ${localPath}`);
          const analysis = await this._prepareAnalysisImage(localPath);
          try {
            if (analysis.width > 0 && analysis.height > 0) {
              imgWidth = analysis.width;
              imgHeight = analysis.height;
            }
            result = await recognizeText(analysis.uri || localPath);
          } finally {
            await analysis.cleanup();
          }
        }
      } else {
        const url = AuthService.getServerUrl();
        const token = AuthService.getToken();
        const originalUrl = `${url}/asset/${asset.hash}?token=${token}`;
        tempUri = `${FileSystem.cacheDirectory}ocr_manual_${asset.hash}.jpg`;
        console.log(`[AIService] remote branch. downloading ${originalUrl} to ${tempUri}`);
        const downloadRes = await FileSystem.downloadAsync(originalUrl, tempUri);
        console.log(`[AIService] download finished with status: ${downloadRes.status}`);
        if (downloadRes.status === 200) {
          console.log(`[AIService] Calling recognizeText on downloaded file...`);
          result = await recognizeText(downloadRes.uri);
          
          // For remote files: server typically serves fully-oriented images
          const remoteOriented = await this._getOrientedDimensionsFromFile(downloadRes.uri);
          imgWidth = remoteOriented.w || imgWidth;
          imgHeight = remoteOriented.h || imgHeight;
          console.log(`[AIService] Resolved remote image oriented size: ${imgWidth}x${imgHeight}`);
        }
      }

      console.log(`[AIService] recognizeText returned:`, result ? 'success' : 'null');
      const text = result && result.text ? result.text.trim() : "none";
      await AssetDBService.saveAssetOCR(asset.id, text || "none");
      
      let blocksList = null;
      if (result && result.blocks) {
         const enrichedAsset = { ...asset, width: imgWidth, height: imgHeight };
         blocksList = this._processBlocksToMetadata(result, enrichedAsset);
         if (blocksList) {
            // Save blocks AND the oriented dims used for normalization so the UI can render correctly
            await AssetDBService.saveAssetMetadata(asset.id, {
              "mlkit.vision.text.blocks": JSON.stringify(blocksList),
              "mlkit.vision.text.dims": JSON.stringify({ w: imgWidth, h: imgHeight })
            });
         }
      }

      if (tempUri) {
        await FileSystem.deleteAsync(tempUri, { idempotent: true });
      }

      if (returnFullResult) {
        return { text: text || "none", blocks: blocksList, dims: { w: imgWidth, h: imgHeight } };
      }
      return text || "none";
    } catch (e) {
      console.error(`[AIService] Manual OCR extraction failed for ${asset.id}:`, e);
      throw e;
    }
  }

  async getPrototypeTextVector() {
    if (this.textPrototypeVector) return this.textPrototypeVector;
    try {
      this.textPrototypeVector = await this.getTextEmbedding("screenshot receipt document text menu");
      return this.textPrototypeVector;
    } catch (e) {
      console.warn('[AIService] Failed to generate prototype text vector', e);
      return null;
    }
  }

  cosineSimilarity(vecA, vecB) {
    return cosineSimilarity(vecA, vecB);
  }

  // Crops and embeds a face-album cover image (already a tight face crop, so
  // the whole image is the bounding box). We need a way to pass the base64
  // cover image to ExpoLomoHasher, which expects a file URI, so we write it
  // to a temp file first. `tempFileSuffix` just needs to be unique per caller
  // so concurrent calls don't clobber each other's temp file.
  async _computeCoverEmbedding(coverImageBase64, tempFileSuffix) {
    const tempFileUri = FileSystem.cacheDirectory + `temp_face_cover_${tempFileSuffix}.png`;
    try {
      await FileSystem.writeAsStringAsync(tempFileUri, coverImageBase64, { encoding: FileSystem.EncodingType.Base64 });
      const size = await new Promise((resolve, reject) => Image.getSize(tempFileUri, (w, h) => resolve({ w, h }), reject));

      let coverBBox = { x: 0, y: 0, width: size.w, height: size.h };

      // Attempt to detect landmarks in the cover image to align it properly for ArcFace
      try {
        const coverFacesRes = await this._detectFaces(this.faceDetector, tempFileUri, {
          context: { source: 'cover', width: size.w, height: size.h },
        });
        const coverFaces = coverFacesRes?.faces || [];
        if (coverFaces.length > 0) {
          attachEyeLandmarks(coverBBox, coverFaces[0]);
        }
      } catch (err) {
        console.warn(`[AIService] Failed to detect landmarks on cover image (${tempFileSuffix})`);
      }

      const faceResultObj = await ExpoLomoHasher.encodeFaceEmbeddingAsync(
        tempFileUri,
        coverBBox,
        await ModelAssetService.getModelPath('w600k_r50.onnx')
      );
      if (faceResultObj && faceResultObj !== "failed" && faceResultObj.embedding) {
        return base64ToFloat32Array(faceResultObj.embedding);
      }
      return null;
    } catch (e) {
      console.warn(`[AIService] Failed to generate embedding for cover (${tempFileSuffix}):`, e.message);
      return null;
    } finally {
      await FileSystem.deleteAsync(tempFileUri, { idempotent: true });
    }
  }

  async _refreshFaceAlbumCache({ merge = true, keepOnError = false } = {}) {
    try {
      const url = AuthService.getServerUrl();
      const token = AuthService.getToken();
      if (!url || !token) return;

      const res = await axios.get(`${url}/album`, {
        headers: { 'Authorization': `token=${token}` },
        skipAutoProbe: true
      });
      const allAlbums = res.data?.Albums || [];
      const faceAlbums = allAlbums.filter(a => a.Title && a.Title.startsWith('/Faces/'));

      // Build the next cache locally. Publishing [] first made a second
      // indexing pass see "no albums" and create another album for the same face.
      const nextCache = [];
      for (const album of faceAlbums) {
        let coverEmbedding = null;
        if (album.CoverImage) {
          coverEmbedding = await this._computeCoverEmbedding(album.CoverImage, album.ID);

          // Each cover image costs native file I/O + on-device face detection (100ms+),
          // and a real library can have hundreds of face albums — yield back to the JS
          // thread/UI between iterations instead of blocking through the whole scan.
          await new Promise(resolve => setTimeout(resolve, 5));
          await TaskSchedulerService.waitUntilIdle();
        }

        nextCache.push({
          id: album.ID,
          title: album.Title,
          coverEmbedding: coverEmbedding,
          count: album.AssetsCount || album.assetsCount || album.count || 0,
        });
      }
      this.faceAlbumCache = nextCache;
      console.log(`[AIService] Refreshed Face Album cache, found ${this.faceAlbumCache.length} albums.`);
      if (merge) await this._mergeDuplicateFaceAlbums();
    } catch (e) {
      console.warn('[AIService] Failed to refresh Face Album cache:', e.message);
      // A failed reload after a merge must keep the cache we already built.
      // Replacing it with [] makes the in-flight indexer create the person again.
      if (!keepOnError) this.faceAlbumCache = [];
    }
  }

  // Same rules as processLocalEmbeddings. Existing installs stay dry-run until
  // the migration prompt is answered; a failed read stays dry-run so we do not
  // merge or delete people albums we were not supposed to touch.
  async _loadFaceDryRun() {
    try {
      const savedFaceDryRun = await SecureStore.getItemAsync('lomorage_face_dry_run');
      if (savedFaceDryRun !== null) {
        this.faceDryRun = savedFaceDryRun === 'true';
      } else {
        const migrated = await SecureStore.getItemAsync('lomorage_face_dry_run_migrated_v1');
        const deviceId = await SecureStore.getItemAsync('lomo_device_id');
        this.faceDryRun = (migrated === 'true' || !deviceId) ? false : true;
      }
    } catch (e) {
      this.faceDryRun = true;
      console.warn('[AIService] Could not read the face dry-run setting:', e.message);
    }
    return this.faceDryRun;
  }

  // One person split into two albums (a second indexing pass created the copy
  // before the first cover embedding was ready). Covers that clear the match
  // threshold are the same person; fold them together and reload the survivor.
  async _mergeDuplicateFaceAlbums() {
    const groups = groupDuplicateFaceAlbums(this.faceAlbumCache);
    if (groups.length === 0) return false;
    await this._loadFaceDryRun();
    if (this.faceDryRun) return false;
    const url = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!url || !token) return false;

    let merged = false;
    for (const group of groups) {
      const title = titleForFaceAlbumMerge(group);
      const ids = group.map(album => parseInt(album.id, 10)).filter(id => Number.isInteger(id));
      if (!title || ids.length < 2) continue;
      const survivor = group.find(album => album.title === title) || group[0];
      const survivorId = parseInt(survivor.id, 10);
      try {
        const response = await axios.post(`${url}/album/merge`, {
          Title: title,
          AlbumIDs: ids,
        }, {
          headers: { Authorization: `token=${token}`, 'Content-Type': 'application/json' },
          skipAutoProbe: true,
        });
        if (response?.status === 200) {
          merged = true;
          this.faceAlbumCache = (this.faceAlbumCache || [])
            .filter(album => {
              const id = parseInt(album.id, 10);
              return !ids.includes(id) || id === survivorId;
            })
            .map(album => (parseInt(album.id, 10) === survivorId ? { ...album, title } : album));
          console.log(`[AIService] Merged ${ids.length} face albums of the same person`);
        }
      } catch (e) {
        console.warn('[AIService] Failed to merge duplicate face albums:', e.message);
      }
    }
    if (merged) {
      await this._refreshFaceAlbumCache({ merge: false, keepOnError: true });
      // The Faces screen reads the album tree, not this matching cache.
      // Reload it or the two people stay on screen after the server merge.
      try {
        const refreshed = await RemoteAlbumService.getAlbumsHierarchy({
          priority: 1,
          groupId: 'Albums',
          nullOnError: true,
        });
        if (refreshed) DeviceEventEmitter.emit('albumDeleted');
      } catch (e) {
        console.warn('[AIService] Failed to refresh the face album list:', e.message);
      }
    }
    return merged;
  }

  // One native detector for the whole app. Hold it across initialize() and
  // detectFaces() so a cover pick cannot install the lenient detector in between.
  _enqueueFaceDetection(task) {
    const previous = this._faceDetectChain || Promise.resolve();
    const run = previous.then(task, task);
    this._faceDetectChain = run.then(() => {}, () => {});
    return run;
  }

  // Rejects when ML Kit fails, so callers can mark the photo failed instead of
  // "no faces". context: { source, width, height, scale } of the image handed
  // to ML Kit, sent with the non-fatal report. Sizes only, no paths.
  async _detectFaces(detector, uri, { restoreDetector, context, preview } = {}) {
    return this._enqueueFaceDetection(async () => {
      let stage = 'initialize';
      let result;
      try {
        await detector.initialize();
        stage = 'detect';
        result = await detector.detectFaces(uri);
      } catch (e) {
        const kind = classifyFaceDetectionError(e);
        if (e && typeof e === 'object') {
          e.faceDetectionKind = kind;
          e.faceDetectionStage = stage;
        }
        const diagnostics = preview && kind === 'load_failed' && stage === 'detect'
          ? await previewDiagnostics(uri, preview.url, preview.headers).catch(() => ({}))
          : {};
        reportNonFatal('FaceDetectionError', kind, {
          ...context,
          ...diagnostics,
          stage,
          code: e?.code,
          image: describeFaceImage(uri),
          detector: detector === this.manualPickFaceDetector ? 'manual' : 'strict',
          platform: Platform.OS,
        });
        throw e;
      }
      if (restoreDetector && restoreDetector !== detector) {
        try {
          await restoreDetector.initialize();
        } catch (e) {
          console.warn('[AIService] Could not restore the strict face detector:', e.message);
        }
      }
      return result;
    });
  }

  // Drops faces that fail the pixel/width floors, and faces much smaller than
  // the largest face in the same photo. The manual cover picker does not use
  // this: a user who picked one photo already decided who the subject is.
  _partitionSubjectFaces(faces, imageWidth, minFaceSize) {
    const annotated = faces.map(face => ({ face, boundingBox: buildFaceBoundingBox(face) }));
    const largestFaceWidth = annotated.reduce((max, item) => Math.max(max, item.boundingBox.width || 0), 0);
    const kept = [];
    for (const item of annotated) {
      if (isBystanderFace(item.boundingBox, imageWidth, minFaceSize, largestFaceWidth)) continue;
      kept.push(item);
    }
    return { kept, skipped: faces.length - kept.length };
  }

  _logFaceSelection(label, detected, kept, skipped) {
    const keptWidths = kept.map(item => Math.round(item.boundingBox.width));
    console.log(`[AIService] Faces in ${label}: detected ${detected}, kept [${keptWidths.join(', ')}px], skipped ${skipped} small`);
  }

  // Android only. A camera original decoded whole is large enough to kill the
  // process (the per-app heap, not the phone's RAM). Returns the original uri
  // with scale 1 when the picture is already small, or when this isn't Android.
  async _prepareAnalysisImage(uri) {
    if (!uri || Platform.OS !== 'android' || typeof ExpoLomoHasher.prepareAnalysisImageAsync !== 'function') {
      return { uri, width: 0, height: 0, scale: 1, cleanup: async () => {} };
    }
    const prepared = await ExpoLomoHasher.prepareAnalysisImageAsync(uri);
    const nextUri = prepared?.uri || uri;
    const same = nextUri === uri;
    return {
      uri: nextUri,
      width: prepared?.width || 0,
      height: prepared?.height || 0,
      scale: prepared?.scale > 0 ? prepared.scale : 1,
      cleanup: async () => {
        if (same) return;
        await FileSystem.deleteAsync(nextUri, { idempotent: true }).catch(() => {});
      },
    };
  }

  // The 640px preview does not carry the original's pixel size: the server
  // strips metadata, and it does not enlarge a file that is already narrower.
  // Read the JPEG SOF from the first 64KB of the master so the 80px floor
  // scales with that preview. A non-JPEG, or a header we cannot see, returns
  // 0 and the caller falls back. Orientation is not applied (SOF is the stored
  // width). Never log the URL: it holds the token. fetch, not axios, so a
  // failed read cannot trip the 401 logout interceptor.
  async _readOriginalJpegWidth(hash) {
    const url = MediaService.getOriginalUrl(hash);
    if (!url) return 0;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    try {
      const response = await fetch(url, {
        headers: { Range: 'bytes=0-65535' },
        signal: controller ? controller.signal : undefined,
      });
      if (!response.ok && response.status !== 206) return 0;
      const contentLength = Number(response.headers?.get?.('content-length')) || 0;
      // 206 is the ranged body. A 200 with a large or missing length means
      // Range was ignored; do not buffer a whole master or video.
      if (response.status !== 206 && (contentLength === 0 || contentLength > 65536)) {
        controller?.abort();
        console.log(`[AIService] Original JPEG width for ${hash}: unknown (status ${response.status})`);
        return 0;
      }
      const size = jpegSize(new Uint8Array(await response.arrayBuffer()));
      const width = size?.width || 0;
      console.log(`[AIService] Original JPEG width for ${hash}: ${width || 'unknown'}`);
      return width;
    } catch (e) {
      if (e?.name === 'AbortError') return 0;
      console.warn(`[AIService] Could not read original width for ${hash}:`, e.message);
      return 0;
    }
  }

  /**
   * Given a photo a user explicitly long-pressed to use as a face album's
   * cover, detects every face in it and decides which crop to use:
   *  - Exactly one face: no ambiguity, use it directly. No comparison
   *    against anything -- in particular, this does NOT require (or trust)
   *    the album's current cover, since the whole point of this action is
   *    often to *fix* a cover that's already showing the wrong person; using
   *    a possibly-wrong cover as the reference would make a bad cover
   *    permanently unfixable.
   *  - Multiple faces: genuinely ambiguous which one is the album's person,
   *    so fall back to matching each detected face's embedding against the
   *    album's current cover and picking the closest one.
   * Uses a separate, more lenient face detector than the automatic
   * clustering pipeline: minFaceSize there is deliberately strict to keep
   * small background bystanders out of face albums, but that same
   * strictness just produces "no face detected" on a normal photo where the
   * subject doesn't fill 10% of the frame -- a concern that doesn't apply
   * when the user has already explicitly picked this one photo.
   * @param {string} imageUri - file://, content://, or a downloaded remote preview path
   * @param {string} currentCoverImageBase64 - the album's existing CoverImage; only consulted if the photo has multiple faces
   * @returns {Promise<{croppedImageBase64: string, similarity: number|null} | {error: string, similarity?: number}>}
   */
  async extractBestMatchingFaceCrop(imageUri, currentCoverImageBase64) {
    let analysis;
    try {
      analysis = await this._prepareAnalysisImage(imageUri);
    } catch (e) {
      console.warn('[AIService] Could not downscale the photo for face detection:', e.message);
      return { error: 'detection_failed' };
    }
    const imageForFaces = analysis.uri || imageUri;
    const faceFloor = minFaceSizeForScale(analysis.scale);
    try {
    let rawFaces = [];
    try {
      const faceResponse = await this._detectFaces(this.manualPickFaceDetector, imageForFaces, {
        restoreDetector: this.faceDetector,
        context: { source: 'manual_pick', width: analysis.width, height: analysis.height, scale: analysis.scale },
      });
      rawFaces = faceResponse?.faces || [];
    } catch (e) {
      console.warn('[AIService] Face detection failed while picking a new cover:', e.message);
      return { error: 'detection_failed' };
    }
    if (rawFaces.length === 0) {
      return { error: 'no_faces_found' };
    }

    const candidates = [];
    for (const face of rawFaces) {
      const boundingBox = buildFaceBoundingBox(face);
      if (isFaceTooSmall(boundingBox, undefined, faceFloor)) continue;
      attachEyeLandmarks(boundingBox, face);
      try {
        const faceResultObj = await ExpoLomoHasher.encodeFaceEmbeddingAsync(imageForFaces, boundingBox, await ModelAssetService.getModelPath('w600k_r50.onnx'));
        if (faceResultObj && faceResultObj !== 'failed' && faceResultObj.croppedImage) {
          candidates.push({
            croppedImageBase64: faceResultObj.croppedImage,
            embedding: faceResultObj.embedding ? base64ToFloat32Array(faceResultObj.embedding) : null,
          });
        }
      } catch (e) {
        console.warn('[AIService] Failed to embed a candidate face for cover extraction:', e.message);
      }
    }

    if (candidates.length === 0) {
      return { error: 'no_valid_faces' };
    }
    if (candidates.length === 1) {
      return { croppedImageBase64: candidates[0].croppedImageBase64, similarity: null };
    }

    // Multiple faces: only now do we need the current cover, to decide which one.
    if (!currentCoverImageBase64) {
      return { error: 'multiple_faces_no_reference' };
    }
    const referenceEmbedding = await this._computeCoverEmbedding(currentCoverImageBase64, `ref_${Date.now()}`);
    if (!referenceEmbedding) {
      return { error: 'reference_embedding_failed' };
    }

    let best = null;
    for (const candidate of candidates) {
      if (!candidate.embedding) continue;
      const similarity = cosineSimilarity(candidate.embedding, referenceEmbedding);
      if (!best || similarity > best.similarity) {
        best = { croppedImageBase64: candidate.croppedImageBase64, similarity };
      }
    }

    if (!best) {
      return { error: 'no_valid_faces' };
    }
    if (best.similarity < DEFAULT_FACE_MATCH_THRESHOLD) {
      return { error: 'low_confidence', similarity: best.similarity };
    }
    return best;
    } finally {
      await analysis.cleanup();
    }
  }

  async fixBrokenFaceData() {
    const fixed = await SecureStore.getItemAsync('lomorage_face_bug_fixed_v1');
    if (fixed === 'true') return;

    console.log('[AIService] Running one-time fix for broken face data...');
    try {
      // 1. Reset local SQLite
      if (AssetDBService.db) {
        await AssetDBService.db.runAsync('UPDATE MediaAsset SET faceRecVersion = 0');
      }
      
      // 2. Clean up broken remote albums
      const url = AuthService.getServerUrl();
      const token = AuthService.getToken();
      if (url && token) {
        const res = await axios.get(`${url}/album`, {
          headers: { 'Authorization': `token=${token}` },
          skipAutoProbe: true
        });
        const allAlbums = res.data?.Albums || [];
        for (const album of allAlbums) {
          if (album.Title && album.Title.startsWith('/Faces/unamed-') && (!album.CoverImage || album.CoverImage === "")) {
            console.log(`[AIService] Deleting broken album: ${album.Title}`);
            await axios.delete(`${url}/album/${album.ID}`, {
              headers: { 'Authorization': `token=${token}` },
              skipAutoProbe: true
            });
          }
        }
      }

      await SecureStore.setItemAsync('lomorage_face_bug_fixed_v1', 'true');
      console.log('[AIService] One-time fix completed!');
    } catch (e) {
      console.warn('[AIService] Failed to run fix:', e.message);
    }
  }

  // One-time repair for a bug where uploading a local photo's embedding/phash to the
  // server also reset that SAME local row's clipEmbeddingVersion back to 0 (saveAssetEmbedding
  // was matching "id = ? OR hash = ?" with a hash, which unintentionally also hit the local
  // row sharing that hash -- see scopeIsLocal on saveAssetEmbedding/saveAssetPHash). The
  // embedding bytes themselves were never touched by that path, only the version flag, so
  // this just restores the flag wherever a real embedding is already sitting there -- no
  // recomputation, no network calls.
  async repairClipVersionResetBug() {
    const fixed = await SecureStore.getItemAsync('lomorage_clip_version_bug_fixed_v1');
    if (fixed === 'true') return;

    console.log('[AIService] Running one-time repair for the CLIP version-reset bug...');
    try {
      if (AssetDBService.db) {
        const result = await AssetDBService.db.runAsync(`
          UPDATE MediaAsset SET clipEmbeddingVersion = 1
          WHERE isLocal = 1
            AND clipEmbeddingVersion = 0
            AND clipEmbedding IS NOT NULL
            AND clipEmbedding != ''
            AND clipEmbedding != 'failed'
            AND clipEmbedding != 'none'
        `);
        console.log(`[AIService] Repaired ${result?.changes || 0} local rows that had an intact embedding but a reset version flag.`);
      }
      await SecureStore.setItemAsync('lomorage_clip_version_bug_fixed_v1', 'true');
      console.log('[AIService] CLIP version-reset repair completed!');
    } catch (e) {
      console.warn('[AIService] Failed to run CLIP version-reset repair:', e.message);
    }
  }

  /**
   * [CLEANUP] Deletes ALL /Faces/ albums from the server. 
   * Call this to wipe a polluted server before re-running face detection.
   * Only run once, then set faceDryRun = false.
   */
  async cleanUpAllFaceAlbums() {
    const url = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!url || !token) return;
    console.log('[AIService] Starting cleanup of all /Faces/ albums...');
    try {
      const res = await axios.get(`${url}/album`, {
        headers: { 'Authorization': `token=${token}` },
        skipAutoProbe: true
      });
      const allAlbums = res.data?.Albums || [];
      const faceAlbums = allAlbums.filter(a => a.Title && a.Title.startsWith('/Faces/'));
      console.log(`[AIService] Found ${faceAlbums.length} face albums to delete.`);
      for (const album of faceAlbums) {
        console.log(`[AIService] Deleting face album: ${album.Title} (ID: ${album.ID})`);
        await axios.delete(`${url}/album/${album.ID}`, {
          headers: { 'Authorization': `token=${token}` },
          skipAutoProbe: true
        });
      }
      // Also reset local SQLite
      if (AssetDBService.db) {
        await AssetDBService.db.runAsync('UPDATE MediaAsset SET faceRecVersion = 0');
      }
      this.faceAlbumCache = null;
      console.log('[AIService] Cleanup complete. All face albums deleted, local DB reset.');
    } catch (e) {
      console.error('[AIService] Cleanup failed:', e.message);
    }
  }

  /**
   * [DEBUG ONLY] Detect faces in a local image and match them against existing face albums.
   * Returns rich debug info without writing anything to DB or server.
   * @param {string} localPath - file:// or content:// URI to the image
   * @returns {Promise<Array<{faceIndex, bbox, croppedImageBase64, embedding, bestMatch: {id, title, similarity} | null, allMatches: Array}>>}
   */
  async debugDetectAndMatch(localPath) {
    // Ensure face album cache is loaded
    if (!this.faceAlbumCache) {
      await this._refreshFaceAlbumCache({ merge: false });
    }

    const analysis = await this._prepareAnalysisImage(localPath);
    const imageForFaces = analysis.uri || localPath;
    const faceFloor = minFaceSizeForScale(analysis.scale);
    try {
    const faceResponse = await this._detectFaces(this.faceDetector, imageForFaces, {
      context: { source: 'debug', width: analysis.width, height: analysis.height, scale: analysis.scale },
    });
    let faces = faceResponse?.faces || [];
    
    // NMS (Non-Maximum Suppression) to remove overlapping phantom faces
    const iou = (box1, box2) => {
      const x1 = Math.max(box1.origin.x, box2.origin.x);
      const y1 = Math.max(box1.origin.y, box2.origin.y);
      const x2 = Math.min(box1.origin.x + box1.size.x, box2.origin.x + box2.size.x);
      const y2 = Math.min(box1.origin.y + box1.size.y, box2.origin.y + box2.size.y);
      if (x2 < x1 || y2 < y1) return 0;
      const intersection = (x2 - x1) * (y2 - y1);
      const area1 = box1.size.x * box1.size.y;
      const area2 = box2.size.x * box2.size.y;
      return intersection / (area1 + area2 - intersection);
    };

    // Sort by size descending, keep largest, remove highly overlapping smaller ones
    faces.sort((a, b) => (b.frame.size.x * b.frame.size.y) - (a.frame.size.x * a.frame.size.y));
    const filteredFaces = [];
    for (const face of faces) {
      let isOverlap = false;
      for (const keptFace of filteredFaces) {
        if (iou(face.frame, keptFace.frame) > 0.3) {
          isOverlap = true;
          break;
        }
      }
      if (!isOverlap) filteredFaces.push(face);
    }
    faces = filteredFaces;

    const results = [];

    for (let i = 0; i < faces.length; i++) {
      const face = faces[i];
      const boundingBox = buildFaceBoundingBox(face);

      if (isFaceTooSmall(boundingBox, undefined, faceFloor)) {
        continue;
      }

      attachEyeLandmarks(boundingBox, face);

      let croppedImageBase64 = null;
      let embedding = null;
      let bestMatch = null;
      let allMatches = [];

      try {
        const faceResultObj = await ExpoLomoHasher.encodeFaceEmbeddingAsync(
          imageForFaces, boundingBox, await ModelAssetService.getModelPath('w600k_r50.onnx')
        );
        if (faceResultObj && faceResultObj !== 'failed') {
          croppedImageBase64 = faceResultObj.croppedImage || null;
          if (faceResultObj.embedding) {
            const vec = base64ToFloat32Array(faceResultObj.embedding);
            embedding = vec;
            const ranked = rankFaceAlbumMatches(vec, this.faceAlbumCache);
            bestMatch = ranked.bestMatch;
            allMatches = ranked.allMatches;
          }
        }
      } catch (e) {
        console.warn(`[AIService][debugDetectAndMatch] Face ${i} embedding failed:`, e.message);
      }

      results.push({ faceIndex: i, bbox: boundingBox, croppedImageBase64, bestMatch, allMatches: allMatches.slice(0, 5) });
    }

    return results;
    } finally {
      await analysis.cleanup();
    }
  }

  // Generate vector from local image asset
  async getImageEmbedding(imageUri) {
    try {
      return await ExpoLomoHasher.encodeImageEmbeddingAsync(imageUri, await ModelAssetService.getModelPath('visual_quant.onnx'));
    } catch (error) {
      console.error('[AIService] Failed to get image embedding:', error);
      throw error;
    }
  }

  // 1. Local extraction loop: processes local assets that don't have embeddings yet
  // 1. Local extraction loop: processes local assets that don't have embeddings or phash yet in non-blocking batches
  async processLocalEmbeddings(limit = 10, force = false) {
    if (this.isProcessing || this.isSyncing) return;
    // Claim this before the first await. Startup, sync, and the background
    // task otherwise all pass the check, and each one creates a face album
    // for the same person while the others are still reading the old cover.
    this.isProcessing = true;
    try {

    // Run one-time fix for broken face data
    await this.fixBrokenFaceData();
    // Run one-time repair for the CLIP version-reset bug (see repairClipVersionResetBug)
    await this.repairClipVersionResetBug();

    const aiEnabled = await isAiAllowed();
    if (!aiEnabled && !force) {
      console.log('[AIService] Skip background local indexing: AI features disabled or Lite mode.');
      return;
    }

    // Existing installs stay dry-run until the migration prompt is answered.
    await this._loadFaceDryRun();

    if (!force) {
      const isIdle = await this.isIdleForAI();
      if (!isIdle) {
        console.log('[AIService] Skip background local indexing: device is not charging or not on Wi-Fi.');
        return;
      }
    }

    // Models are downloaded on demand (not bundled). A forced run skips the idle check above,
    // so the Wi-Fi Only setting still has to be honored before a ~300 MB download.
    if (!(await ModelAssetService.isReady())) {
      if (!(await ModelAssetService.isDownloadAllowedNow())) {
        console.log('[AIService] Skip local indexing: AI models not downloaded and Wi-Fi Only is on.');
        return;
      }
      try {
        await ModelAssetService.ensureModels();
      } catch (e) {
        console.warn('[AIService] Skip local indexing: AI models unavailable:', e.message);
        return;
      }
    }

    this.isProcessing = true;
    this.status = {
      isProcessing: true, current: 0, total: 0, message: 'Analyzing local library...',
      currentAssetId: null, currentAssetUri: null, currentStepLabel: null,
      rate: 0, etaSeconds: null, recentFinds: []
    };
    this._recentProcessTimestamps = [];
    DeviceEventEmitter.emit('ai_processing_status', this.status);
    console.log('[AIService] Starting local embeddings & phash processing...');

    let iosKeepAlive = false;
    try {
      const savedIosKeepAlive = await SecureStore.getItemAsync('lomorage_ios_background_keep_alive');
      iosKeepAlive = savedIosKeepAlive === 'true';
      if (iosKeepAlive) startKeepAlive();
    } catch (e) {}

    try {
      const db = AssetDBService.db;
      if (!db) return;

      // Query total pending photos
      const totalRow = await db.getFirstAsync(`
        SELECT COUNT(*) as count 
        FROM MediaAsset 
        WHERE isLocal = 1 
          AND mediaType = "photo" 
          AND ((clipEmbeddingVersion IS NULL OR clipEmbeddingVersion = 0) OR (phash IS NULL OR phash = "") OR (ocrText IS NULL) OR (${LOCAL_FACE_PENDING_SQL}))
      `);
      const total = totalRow?.count || 0;
      let processed = 0;

      this.status = {
        ...this.status,
        isProcessing: true,
        current: 0,
        total,
        message: total > 0 ? `Analyzing photos (0/${total})...` : 'Indexing finished'
      };
      DeviceEventEmitter.emit('ai_processing_status', this.status);

      let hasMore = true;
      // By id, once per pass. A photo still pending after its turn (an unreadable
      // file kept for a retry) waits for the next pass instead of being re-read
      // at once, which would spend every retry in the same few seconds.
      let lastLocalId = '';
      while (hasMore) {
        // Yield to user interactions
        await TaskSchedulerService.waitUntilIdle();

        // Double check AI enabled switch inside loop to halt immediately if turned off
        const currentAiEnabled = await isAiAllowed();
        if (!currentAiEnabled && !force) {
          console.log('[AIService] AI disabled during processing. Halting.');
          hasMore = false;
          break;
        }

        const pending = await db.getAllAsync(`
          SELECT id, hash, isLocal, clipEmbeddingVersion, phash, ocrText, faceRecVersion 
          FROM MediaAsset 
          WHERE isLocal = 1 
            AND mediaType = "photo" 
            AND ((clipEmbeddingVersion IS NULL OR clipEmbeddingVersion = 0) OR (phash IS NULL OR phash = "") OR (ocrText IS NULL) OR (${LOCAL_FACE_PENDING_SQL}))
            AND id > ?
          ORDER BY id
          LIMIT ?
        `, [lastLocalId, limit]);

        if (pending.length === 0) {
          hasMore = false;
          break;
        }
        lastLocalId = pending[pending.length - 1].id;

        console.log(`[AIService] Processing batch of ${pending.length} local photos for embedding & phash...`);
        let didCalculateEmbeddingInBatch = false;

        for (const asset of pending) {
          let didCalculateEmbeddingForAsset = false;
          // Hoisted so the finally below can delete it even when a later step throws.
          let analysis = null;
          try {
            processed++;
            this.status = {
              ...this.status,
              isProcessing: true,
              current: Math.min(processed, total),
              total,
              message: `Analyzing photos (${Math.min(processed, total)}/${total})...`
            };
            DeviceEventEmitter.emit('ai_processing_status', this.status);

            // console.log(`[AIService] Processing features for local asset ${asset.id}...`);
            let localPath = null;
            let imgWidth = 0;
            let imgHeight = 0;
            try {
              const info = await MediaService.getAssetInfo(asset.id);
              if (!info) {
                // MediaLibrary has no record of this id at all -- almost always means the
                // photo was deleted from the device after we indexed it locally, but our
                // SQLite row is still around. There's nothing "local" about it anymore, so
                // remove the stale row outright (this only deletes the isLocal=1 row for
                // this exact id -- if the photo was already backed up, its isLocal=0 mirror
                // row, matched separately by hash, is untouched and keeps representing it).
                console.log(`[AIService] Asset ${asset.id}: no info from MediaLibrary (deleted from device). Removing stale local row.`);
                await AssetDBService.deleteAsset(asset.id);
                DeviceEventEmitter.emit('assetDeleted', asset.id);
                continue;
              }
              if (Platform.OS === 'ios' && !info.localUri) {
                console.log(`[AIService] Asset ${asset.id} is offloaded to iCloud. Skipping local AI analysis.`);
                // Mark as skipped/none to prevent infinite pending batch query loop
                await this.saveAssetEmbedding(asset.id, 'none', 1);
                await this.saveAssetPHash(asset.id, 'none');
                await AssetDBService.saveAssetOCR(asset.id, 'none');
                await db.runAsync('UPDATE MediaAsset SET faceRecVersion = 1 WHERE id = ?', [asset.id]);
                continue;
              }
              localPath = info.localUri || info.uri;
              imgWidth = info.width || 0;
              imgHeight = info.height || 0;
            } catch (e) {
              console.warn(`[AIService] Failed to get asset info for ${asset.id}:`, e.message);
            }

            if (!localPath && Platform.OS === 'android') {
              localPath = `content://media/external/images/media/${asset.id}`;
            }

            if (!localPath) {
              throw new Error(`Could not resolve local path for asset ${asset.id}`);
            }

            this.status = {
              ...this.status,
              currentAssetId: asset.id,
              currentAssetUri: localPath,
              currentStepLabel: '🖼 Analyzing photo…'
            };
            DeviceEventEmitter.emit('ai_processing_status', this.status);

            // A. Calculate clipEmbedding if missing
            if (!asset.clipEmbeddingVersion || asset.clipEmbeddingVersion < 1) {
              try {
                const base64 = await this.getImageEmbedding(localPath);
                await this.saveAssetEmbedding(asset.id, base64, 1);
                console.log(`[AIService] Saved embedding locally for asset ${asset.id}.`);
                didCalculateEmbeddingForAsset = true;
                didCalculateEmbeddingInBatch = true;
              } catch (ae) {
                // Scoped to this step only -- a failed embedding shouldn't stop phash/OCR/faces
                // from being attempted below, and shouldn't mark them as failed either.
                console.warn(`[AIService] Failed to calculate embedding for local asset ${asset.id}:`, ae.message);
                await this.saveAssetEmbedding(asset.id, 'failed', -1);
              }
            }

            // B. Calculate phash if missing
            if (!asset.phash || asset.phash === "") {
              this.status = { ...this.status, currentStepLabel: '🧬 Checking for duplicates…' };
              DeviceEventEmitter.emit('ai_processing_status', this.status);
              try {
                const phash = await ExpoLomoHasher.generatePHashAsync(localPath);
                if (phash && phash !== "0") {
                  await this.saveAssetPHash(asset.id, phash);
                  console.log(`[AIService] Saved phash ${phash} locally for asset ${asset.id}.`);
                }
              } catch (pe) {
                console.warn(`[AIService] Failed to calculate phash for local asset ${asset.id}:`, pe.message);
              }
            }

            // Oriented (EXIF-corrected) dimensions, lazily computed at most once per
            // asset and shared between OCR (C) and face clustering (D) below -- both
            // need the image's actual displayed width/height, not the raw sensor
            // values, since MLKit's face detector reports coordinates in oriented
            // space (this matters most for portrait photos on Android, where the raw
            // width/height are swapped relative to how the photo is actually shown).
            let orientedDims = null;
            const getOrientedDimsOnce = async () => {
              if (!orientedDims) {
                orientedDims = await this._getOrientedDimensions(asset.id, localPath, imgWidth, imgHeight);
              }
              return orientedDims;
            };

            // OCR and face detection decode the file themselves. On Android that
            // decode is capped (see prepareAnalysisImageAsync) so a 50MP original
            // can't kill the process. analysis stays null when the downscale fails,
            // and those steps are skipped instead of falling back to the original.
            const wantsOcr = asset.ocrText === null;
            // A row can come back for OCR, phash or CLIP before it has a hash; its
            // faces wait for one (see LOCAL_FACE_PENDING_SQL).
            const wantsFaces = !!asset.hash && needsFaceDetection(asset.faceRecVersion);
            if ((wantsOcr || wantsFaces) && localPath) {
              try {
                analysis = await this._prepareAnalysisImage(localPath);
                if (analysis) {
                  console.log(`[AIService] Prepared ${asset.id} for on-device vision: ${analysis.width}x${analysis.height} scale=${analysis.scale}`);
                }
              } catch (prepErr) {
                if (prepErr?.code === ANALYSIS_CACHE_WRITE_ERROR) {
                  // The photo read fine; the cache is full. Leave OCR and faces
                  // pending, so freeing space is all it takes, and go on: a photo
                  // small enough to use as it is needs no copy. The id cursor keeps
                  // this one from coming back before the next pass.
                  console.warn(`[AIService] No room to downscale ${asset.id}; leaving it for the next pass.`);
                } else {
                  console.warn(`[AIService] Could not downscale ${asset.id} for on-device vision:`, prepErr.message);
                  if (wantsOcr) await AssetDBService.saveAssetOCR(asset.id, 'failed');
                  // Same budget as a failed detection: the size could not be read or
                  // the file not decoded, and it may read next pass.
                  if (wantsFaces) {
                    // Same hash guard as the detection failure below.
                    await AssetDBService.db.runAsync(
                      'UPDATE MediaAsset SET faceRecVersion = ? WHERE id = ? AND hash IS ?',
                      [faceRecCountedFailureVersion(asset.faceRecVersion), asset.id, asset.hash ?? null]
                    );
                  }
                }
              }
            }

            // C. Calculate OCR if missing
            if (analysis && asset.ocrText === null) {
              this.status = { ...this.status, currentStepLabel: '🔤 Reading text…' };
              DeviceEventEmitter.emit('ai_processing_status', this.status);
              try {
                const result = await recognizeText(analysis.uri);
                const text = result && result.text ? result.text.trim() : "none";
                await AssetDBService.saveAssetOCR(asset.id, text || "none");
                if (result && result.blocks) {
                   const oriented = analysis.width > 0
                     ? { w: analysis.width, h: analysis.height }
                     : await getOrientedDimsOnce();
                   const ocrWidth = oriented.w || imgWidth;
                   const ocrHeight = oriented.h || imgHeight;
                   console.log(`[AIService] Background OCR oriented dims: ${ocrWidth}x${ocrHeight}`);
                   const enrichedAsset = { ...asset, width: ocrWidth, height: ocrHeight };
                   const blocksList = this._processBlocksToMetadata(result, enrichedAsset);
                   if (blocksList) {
                     await AssetDBService.saveAssetMetadata(asset.id, {
                       "mlkit.vision.text.blocks": JSON.stringify(blocksList),
                       "mlkit.vision.text.dims": JSON.stringify({ w: ocrWidth, h: ocrHeight })
                     });
                   }
                }
                if (text && text !== "none") {
                  console.log(`[AIService] Saved OCR text locally for asset ${asset.id}.`);
                  this._pushRecentFind({ id: asset.id, uri: localPath, badge: '🔤', detail: 'Found text in a photo' });
                }
              } catch (oe) {
                console.warn(`[AIService] Failed to extract OCR for local asset ${asset.id}:`, oe.message);
                await AssetDBService.saveAssetOCR(asset.id, "failed");
              }
            }

            // D. Face Clustering
            if (analysis && wantsFaces) {
              this.status = { ...this.status, currentStepLabel: '🙂 Detecting faces…' };
              DeviceEventEmitter.emit('ai_processing_status', this.status);
              try {
                const faceResponse = await this._detectFaces(this.faceDetector, analysis.uri, {
                  context: { source: 'local', width: analysis.width, height: analysis.height, scale: analysis.scale },
                });
                const faces = faceResponse?.faces || [];
                let matchedExisting = false;
                let validFaceCount = 0;

                if (faces.length > 0) {
                  if (!this.faceAlbumCache) {
                    await this._refreshFaceAlbumCache();
                  }

                  const url = AuthService.getServerUrl();
                  const token = AuthService.getToken();
                  const faceCheckWidth = analysis.width > 0
                    ? analysis.width
                    : ((await getOrientedDimsOnce()).w || imgWidth);
                  const { kept, skipped } = this._partitionSubjectFaces(
                    faces,
                    faceCheckWidth,
                    minFaceSizeForScale(analysis.scale)
                  );
                  this._logFaceSelection(asset.id, faces.length, kept, skipped);

                  for (const { face, boundingBox } of kept) {
                    attachEyeLandmarks(boundingBox, face);
                    
                    const faceResultObj = await ExpoLomoHasher.encodeFaceEmbeddingAsync(
                      analysis.uri,
                      boundingBox,
                      await ModelAssetService.getModelPath('w600k_r50.onnx')
                    );
                    // Yield to the iOS run loop so autorelease pools can release face image/tensor memory
                    await new Promise(resolve => setTimeout(resolve, 100));

                    if (faceResultObj && faceResultObj !== "failed" && faceResultObj.embedding) {
                      validFaceCount++;
                      const newFaceVector = base64ToFloat32Array(faceResultObj.embedding);

                      const { bestMatch } = rankFaceAlbumMatches(newFaceVector, this.faceAlbumCache);
                      const bestMatchId = bestMatch ? bestMatch.id : null;

                      if (bestMatchId) {
                        matchedExisting = true;
                        console.log(`[AIService] Match found for local face in ${asset.id} (album: ${bestMatchId}, sim: ${bestMatch.similarity.toFixed(2)})`);
                        if (this.faceDryRun) {
                          console.log(`[AIService][DRY RUN] Would add ${asset.hash} to album ${bestMatchId}`);
                        } else {
                          try {
                            await axios.post(`${url}/album/${bestMatchId}/assets`, JSON.stringify([asset.hash]), {
                              headers: { 'Authorization': `token=${token}`, 'Content-Type': 'application/json' },
                              skipAutoProbe: true
                            });
                          } catch (addErr) {
                            if (addErr.response?.status === 500) {
                              // ignore
                            } else {
                              throw addErr;
                            }
                          }
                        }
                      } else {
                        console.log(`[AIService] No match for local face in ${asset.id}, creating new Face Album...`);
                        const newTitle = `/Faces/unamed-${Math.random().toString(36).substring(2, 15)}`;
                        
                        if (this.faceDryRun) {
                          console.log(`[AIService][DRY RUN] Would create new face album for ${asset.id}`);
                          this.faceAlbumCache.push({
                            id: `dry-run-${Date.now()}`,
                            title: newTitle,
                            coverEmbedding: newFaceVector,
                          });
                        } else {
                          const createRes = await axios.post(`${url}/album`, {
                            Title: newTitle,
                            Description: "",
                            Author: "lomorage",
                            CoverImage: faceResultObj.croppedImage
                          }, { 
                            headers: { 'Authorization': `token=${token}`, 'Content-Type': 'application/json' },
                            skipAutoProbe: true
                          });
                          
                          if (createRes.data && createRes.data.ID) {
                            const newAlbumId = createRes.data.ID;
                            await axios.post(`${url}/album/${newAlbumId}/assets`, JSON.stringify([asset.hash]), {
                              headers: { 'Authorization': `token=${token}`, 'Content-Type': 'application/json' },
                              skipAutoProbe: true
                            });
                            
                            this.faceAlbumCache.push({
                              id: newAlbumId,
                              title: newTitle,
                              coverEmbedding: newFaceVector,
                            });
                          }
                        }
                      }
                    }
                  }
                } else {
                  this._logFaceSelection(asset.id, 0, [], 0);
                }

                if (validFaceCount > 0) {
                  this._pushRecentFind({
                    id: asset.id, uri: localPath, badge: '🙂',
                    detail: matchedExisting ? 'Grouped with an existing face' : 'Found a new face'
                  });
                }

                // Only for the bytes that were read, matched by the hash read with them. A
                // backup that hashed the file meanwhile may have seen an edit, and a NULL
                // hash cannot tell an edit from a first hash, so any change leaves the
                // photo pending. Nothing is lost by detecting again: the albums above were
                // given asset.hash, so a photo read without one was never attached.
                await AssetDBService.db.runAsync(
                  'UPDATE MediaAsset SET faceRecVersion = ? WHERE id = ? AND hash IS ?',
                  [1, asset.id, asset.hash ?? null]
                );
                console.log(`[AIService] Processed Face Detection for local asset ${asset.id}`);
              } catch (fe) {
                console.warn(`[AIService] Failed Face Detection for local asset ${asset.id}:`, fe.message);
                // Only if the bytes are still the ones read: a backup that saw the photo
                // edited meanwhile gave it a new hash and a fresh pending state, which a
                // failure about the old file must not undo.
                await AssetDBService.db.runAsync(
                  'UPDATE MediaAsset SET faceRecVersion = ? WHERE id = ? AND hash IS ?',
                  [faceRecFailureVersion(fe, asset.faceRecVersion), asset.id, asset.hash ?? null]
                );
              }
            }

          } catch (err) {
            // Steps A-D each catch their own errors now, so this only fires for things
            // outside them -- chiefly "could not resolve local path". In that case none
            // of A-D got a chance to run, so marking all three as failed is correct here.
            console.warn(`[AIService] Failed to process asset ${asset.id}:`, err.message);
            if (!asset.clipEmbeddingVersion || asset.clipEmbeddingVersion < 1) {
              await this.saveAssetEmbedding(asset.id, 'failed', -1);
            }
            if (!asset.phash || asset.phash === "") {
              await this.saveAssetPHash(asset.id, 'failed');
            }
            if (asset.ocrText === null) {
              await AssetDBService.saveAssetOCR(asset.id, 'failed');
            }
          } finally {
            // A throw in OCR/face marking used to skip this and leave analysis-*.jpg
            // in the cache. Batch runs hit that path often enough to fill the disk.
            if (analysis) {
              try {
                await analysis.cleanup();
              } catch (cleanupErr) {
                console.warn(`[AIService] Could not delete the analysis image for ${asset.id}:`, cleanupErr.message);
              }
            }
          }

          this._recentProcessTimestamps.push(Date.now());
          if (this._recentProcessTimestamps.length > 20) this._recentProcessTimestamps.shift();
          if (this._recentProcessTimestamps.length >= 2) {
            const first = this._recentProcessTimestamps[0];
            const last = this._recentProcessTimestamps[this._recentProcessTimestamps.length - 1];
            const elapsedSec = (last - first) / 1000;
            const rate = elapsedSec > 0 ? (this._recentProcessTimestamps.length - 1) / elapsedSec : 0;
            const remaining = Math.max(0, total - processed);
            this.status = {
              ...this.status,
              rate: Math.round(rate * 10) / 10,
              etaSeconds: rate > 0 ? Math.round(remaining / rate) : null
            };
            DeviceEventEmitter.emit('ai_processing_status', this.status);
          }

          // Unconditionally throttle background task processing after each asset.
          // This gives the native thread and iOS run loop a chance to drain autorelease pools,
          // release image buffers, and perform garbage collection, preventing OOM / Jetsam kills.
          const baseDelay = AppState.currentState === 'active' ? 500 : 100;
          let throttleDelay = baseDelay;

          if (global.currentAiThrottle === undefined) {
            global.currentAiThrottle = baseDelay;
          }

          // If a memory warning was received recently, override to maximum back-off (2.5s)
          if (global.lastMemoryWarning && Date.now() - global.lastMemoryWarning < 15000) {
            global.currentAiThrottle = 2500;
          }

          if (global.currentAiThrottle > baseDelay) {
            // Decay the throttle value slowly by 100ms per photo processed successfully
            global.currentAiThrottle = Math.max(global.currentAiThrottle - 100, baseDelay);
            throttleDelay = global.currentAiThrottle;
          } else {
            global.currentAiThrottle = baseDelay;
          }

          await new Promise(resolve => setTimeout(resolve, throttleDelay));
        }
        // Yield to the JS thread at the end of each batch
        const sleepDelay = AppState.currentState === 'active' ? 1000 : 100;
        await new Promise(resolve => setTimeout(resolve, sleepDelay));
      }
    } catch (error) {
      console.error('[AIService] Error in processLocalEmbeddings:', error);
    } finally {
      this.isProcessing = false;
      this.status = { isProcessing: false, current: 0, total: 0, message: 'Idle' };
      DeviceEventEmitter.emit('ai_processing_status', this.status);
      console.log('[AIService] Local features processing finished.');
      if (iosKeepAlive) stopKeepAlive();
      // Trigger background geocoding after local feature extraction completes
      this.runBackgroundGeocoding().catch(e => console.error('[AIService] runBackgroundGeocoding on idle failed:', e));
    }
    } finally {
      this.isProcessing = false;
      // A place-name run put off (or stopped) because processing held isProcessing, including
      // processing that returned early without reaching the inner finally.
      if (this._geocodingDeferred) {
        this.runBackgroundGeocoding().catch(e => console.error('[AIService] deferred geocoding failed:', e));
      }
    }
  }

  // Helper to update embedding in SQLite and cache in memory.
  // `scopeIsLocal`, when given (0 or 1), constrains the match to that isLocal value.
  // This matters because a local (isLocal=1) row and its remote mirror (isLocal=0) row
  // share the same `hash` -- passing a hash through the unscoped "id = ? OR hash = ?"
  // match would silently ALSO hit the local row's own already-computed embedding.
  // Callers that only have a local numeric id are unaffected (ids don't collide with
  // hash strings), so they can omit this and keep the existing unscoped behavior.
  async saveAssetEmbedding(idOrHash, embeddingBase64, version = 1, scopeIsLocal = null) {
    const db = AssetDBService.db;
    if (!db) return;
    const scopeSql = scopeIsLocal === null ? '' : ' AND isLocal = ?';
    const scopeParams = scopeIsLocal === null ? [] : [scopeIsLocal];
    await db.runAsync(
      `UPDATE MediaAsset SET clipEmbedding = ?, clipEmbeddingVersion = ? WHERE (id = ? OR hash = ?)${scopeSql}`,
      [embeddingBase64, version, idOrHash, idOrHash, ...scopeParams]
    );

    // Sync with in-memory cache
    if (embeddingBase64 && embeddingBase64 !== 'failed' && embeddingBase64 !== 'none') {
      try {
        const row = await db.getFirstAsync(`SELECT id FROM MediaAsset WHERE (id = ? OR hash = ?)${scopeSql}`, [idOrHash, idOrHash, ...scopeParams]);
        if (row && row.id) {
          this._setVector(row.id, base64ToFloat32Array(embeddingBase64));
        }
      } catch (e) {
        console.warn('[AIService] Failed to update vector cache on save:', e);
      }
    } else {
      try {
        const row = await db.getFirstAsync(`SELECT id FROM MediaAsset WHERE (id = ? OR hash = ?)${scopeSql}`, [idOrHash, idOrHash, ...scopeParams]);
        if (row && row.id) {
          this._deleteVector(row.id);
        }
      } catch (e) {}
    }
  }

  // Helper to update phash in SQLite. See saveAssetEmbedding for why scopeIsLocal exists.
  async saveAssetPHash(idOrHash, phash, scopeIsLocal = null) {
    const db = AssetDBService.db;
    if (!db) return;
    const scopeSql = scopeIsLocal === null ? '' : ' AND isLocal = ?';
    const scopeParams = scopeIsLocal === null ? [] : [scopeIsLocal];
    await db.runAsync(
      `UPDATE MediaAsset SET phash = ? WHERE (id = ? OR hash = ?)${scopeSql}`,
      [phash, idOrHash, idOrHash, ...scopeParams]
    );
  }

  // Syncs the in-memory vector cache after a batch embedding write (see
  // saveAssetEmbeddingsBatch). Shared by syncEmbeddings()'s upload and download paths.
  async _syncVectorCache(embeddingUpdates) {
    const db = AssetDBService.db;
    if (!db) return;
    for (const update of embeddingUpdates) {
      try {
        const row = await db.getFirstAsync('SELECT id FROM MediaAsset WHERE id = ? OR hash = ?', [update.idOrHash, update.idOrHash]);
        if (!row || !row.id) continue;
        if (update.embedding && update.embedding !== 'failed' && update.embedding !== 'none') {
          this._setVector(row.id, base64ToFloat32Array(update.embedding));
        } else {
          this._deleteVector(row.id);
        }
      } catch (_) {}
    }
  }

  // 2. Synchronize embeddings with lomo-backend
  async syncEmbeddings(force = false) {
    if (this.isSyncing || this.isProcessing) return;
    // Claim before the first await. A background sync otherwise starts while
    // local indexing is still between awaits and creates a second face album.
    this.isSyncing = true;
    try {
    const aiEnabled = await isAiAllowed();
    if (!aiEnabled && !force) {
      console.log('[AIService] Skip embeddings sync: AI features disabled or Lite mode.');
      return;
    }
    console.log('[AIService] Starting embeddings sync...');

    let iosKeepAlive = false;
    try {
      const savedIosKeepAlive = await SecureStore.getItemAsync('lomorage_ios_background_keep_alive');
      iosKeepAlive = savedIosKeepAlive === 'true';
      if (iosKeepAlive) startKeepAlive();
    } catch (e) {}

    try {
      const url = AuthService.getServerUrl();
      const token = AuthService.getToken();
      if (!url || !token) {
        console.log('[AIService] Sync aborted: server url or token is missing.');
        return;
      }

      const db = AssetDBService.db;
      if (!db) return;

      // Every network step below used to run unconditionally, while processLocalEmbeddings()
      // and Parts C/D already respected Wi-Fi/charging-only settings — meaning "Wi-Fi only"
      // silently didn't apply to uploads/downloads. Compute the same idle check once and gate
      // all of it, so the settings mean what they say everywhere.
      const isIdle = force ? true : await this.isIdleForAI();

      // Part A: Upload local embeddings + pHashes to server (batched, merged pass —
      // an asset needing either one gets a single row here, and both are packed into
      // one /assets/metadata array per chunk instead of two separate full passes).
      // Batch size kept small and paced by _pacedDelay() (scaled to how long the last
      // batch actually took) between batches -- on this NAS class (858MB RAM, single
      // lomod process) a continuous stream of these requests measurably starves
      // interactive preview fetches even though the server-side handler itself is
      // cheap; confirmed live via lomod_access.log showing preview requests for small
      // cached files taking 8-18s while embedding sync ran back-to-back with only a
      // 300ms gap. Also gated on TaskSchedulerService.waitUntilIdle() between batches,
      // and any in-flight request here is cancelled outright the instant the user
      // touches the screen (see the 'user_interaction' listener in the constructor).
      const AI_UPLOAD_BATCH_SIZE = 20;
      const uploadPendingWhere = `
          isLocal = 1
          AND uploaded = 1
          AND hash IS NOT NULL
          AND (
            (clipEmbedding IS NOT NULL AND clipEmbedding != "" AND clipEmbedding != "failed"
              AND hash NOT IN (SELECT hash FROM MediaAsset WHERE isLocal = 0 AND clipEmbedding IS NOT NULL AND clipEmbedding != ""))
            OR
            (phash IS NOT NULL AND phash != "" AND phash != "failed" AND phash != "none"
              AND hash NOT IN (SELECT hash FROM MediaAsset WHERE isLocal = 0 AND phash IS NOT NULL AND phash != ""))
          )
      `;
      if (!isIdle) {
        console.log('[AIService] Skip embeddings/pHash upload: device is not on Wi-Fi/charging per settings.');
      } else {
      let hasMoreUploads = true;
      const totalUploadsRow = await db.getFirstAsync(`SELECT COUNT(*) as count FROM MediaAsset WHERE ${uploadPendingWhere}`);
      const totalUploads = totalUploadsRow?.count || 0;
      let processedUploads = 0;
      // Walk the pending rows by id so each pass visits every row once. Rows that come back
      // unchanged (no server ID yet, failed request) are retried on the next syncEmbeddings()
      // pass; re-reading them here re-selected the same batch forever.
      let lastUploadId = '';

      while (hasMoreUploads) {
        // Yield to user interactions to prevent scroll stuttering
        await TaskSchedulerService.waitUntilIdle();
        await this._waitForThumbnailsIdle();

        const localPendingUpload = await db.getAllAsync(`
          SELECT id, hash, clipEmbedding, phash,
            CASE WHEN clipEmbedding IS NOT NULL AND clipEmbedding != "" AND clipEmbedding != "failed"
                  AND hash NOT IN (SELECT hash FROM MediaAsset WHERE isLocal = 0 AND clipEmbedding IS NOT NULL AND clipEmbedding != "")
                 THEN 1 ELSE 0 END AS needsEmbedding,
            CASE WHEN phash IS NOT NULL AND phash != "" AND phash != "failed" AND phash != "none"
                  AND hash NOT IN (SELECT hash FROM MediaAsset WHERE isLocal = 0 AND phash IS NOT NULL AND phash != "")
                 THEN 1 ELSE 0 END AS needsPHash
          FROM MediaAsset
          WHERE ${uploadPendingWhere} AND id > ?
          ORDER BY id
          LIMIT ${AI_UPLOAD_BATCH_SIZE}
        `, [lastUploadId]);

        if (localPendingUpload.length === 0) {
          hasMoreUploads = false;
          break;
        }
        lastUploadId = localPendingUpload[localPendingUpload.length - 1].id;

        console.log(`[AIService] Uploading batch of ${localPendingUpload.length} local embeddings/pHashes to server...`);
        const device = Platform.OS === 'ios' ? 'ios' : 'android';
        const metadataItems = [];
        const embeddingUpdates = [];
        const pHashUpdates = [];
        const mirrorHashes = [];

        for (const asset of localPendingUpload) {
          processedUploads++;
          this.status = {
            isProcessing: true,
            current: processedUploads,
            total: totalUploads,
            message: `Uploading photo features (${processedUploads}/${totalUploads})...`
          };
          DeviceEventEmitter.emit('ai_processing_status', this.status);

          const serverAssetId = await this.getServerAssetIdByHash(asset.hash);
          if (!serverAssetId) {
            console.log(`[AIService] Skipping upload for ${asset.hash}: server ID not synced yet.`);
            continue;
          }

          if (asset.needsEmbedding) {
            metadataItems.push({
              Category: 'similarity',
              SourceDevice: device,
              AssetID: serverAssetId,
              Name: 'shared.similarity.clip.embedding',
              Value: asset.clipEmbedding,
              Version: 1
            });
            // version: 0 here is the local mirror-row's clipEmbeddingVersion (distinct from
            // the Version: 1 sent to the server above) -- 0 marks it as an already-synced
            // mirror, not something needing (re-)upload. See scopeIsLocal on saveAssetEmbedding.
            embeddingUpdates.push({ idOrHash: asset.hash, embedding: asset.clipEmbedding, version: 0 });
          }
          if (asset.needsPHash) {
            metadataItems.push({
              Category: 'similarity',
              SourceDevice: device,
              AssetID: serverAssetId,
              Name: 'shared.phash.fingerprint',
              Value: asset.phash,
              Version: 1
            });
            pHashUpdates.push({ idOrHash: asset.hash, phash: asset.phash });
          }
          mirrorHashes.push(asset.hash);
        }

        let uploadBatchElapsedMs = 0;
        if (metadataItems.length > 0) {
          const uploadBatchStart = Date.now();
          try {
            await axios.post(`${url}/assets/metadata?force=1`, metadataItems, {
              headers: { Authorization: `token=${token}` },
              timeout: 20000,
              skipAutoProbe: true,
              priority: 5,
              groupId: 'AIService'
            });
            uploadBatchElapsedMs = Date.now() - uploadBatchStart;
            console.log(`[AIService] Uploaded batch of ${metadataItems.length} metadata items (${mirrorHashes.length} assets) successfully.`);

            // Mark remote asset mirror rows in SQLite as having the embedding/phash to avoid re-upload loop.
            // scopeIsLocal=0 on both batch writes below matches the single-item saveAssetEmbedding/
            // saveAssetPHash calls this replaced -- restricting the match to the isLocal=0 mirror row
            // is required, not optional: without it, "id = ? OR hash = ?" also hits the isLocal=1 local
            // row sharing that hash, which is exactly the bug repairClipVersionResetBug() exists to fix.
            await AssetDBService.ensureRemoteMirrorRowsBatch(mirrorHashes);
            if (embeddingUpdates.length > 0) {
              await AssetDBService.saveAssetEmbeddingsBatch(embeddingUpdates, 0);
              await this._syncVectorCache(embeddingUpdates);
            }
            if (pHashUpdates.length > 0) {
              await AssetDBService.saveAssetPHashesBatch(pHashUpdates, 0);
            }
          } catch (e) {
            // Nothing persisted to SQLite on failure -- the same assets are naturally
            // re-selected by uploadPendingWhere's NOT IN(...) on the next syncEmbeddings()
            // pass, since InsertOrUpdateMetadata is a safe, idempotent upsert to resend.
            uploadBatchElapsedMs = Date.now() - uploadBatchStart;
            console.warn(`[AIService] Failed to upload metadata batch of ${metadataItems.length} items:`, e.message);
            this._tryReconnectOnNetworkError(e);
          }
        }
        await this._pacedDelay(uploadBatchElapsedMs);
      }
      } // end Part A isIdle gate

      // Part B: Download remote embeddings and phash from server
      const savedRemoteAI = await SecureStore.getItemAsync('lomorage_remote_ai_processing');
      const remoteAIEnabled = savedRemoteAI !== 'false';
      const totalDownloadRow = (remoteAIEnabled || force) && isIdle ? await db.getFirstAsync(`
          SELECT COUNT(*) as count
          FROM MediaAsset
          WHERE isLocal = 0
            AND ((clipEmbedding IS NULL OR clipEmbedding = "") OR (phash IS NULL OR phash = ""))
        `) : null;
      const pendingDownloadCount = totalDownloadRow?.count || 0;
      if (!remoteAIEnabled && !force) {
        console.log('[AIService] Skip remote embedding download: remote AI indexing disabled.');
      } else if (!isIdle) {
        console.log('[AIService] Skip remote embedding download: device is not on Wi-Fi/charging per settings.');
      } else {
        // Only the download loop below is skipped in these two cases; Part C still runs.
        let skipDownloads = false;
        const unavailable = this._metadataByIdUnavailable;
        if (!force && unavailable?.url === url && Date.now() - unavailable.at < REMOTE_DOWNLOAD_STALL_MS) {
          console.log('[AIService] Skip remote embedding download: this server has no /assets/metadata/byid.');
          skipDownloads = true;
        } else if (!force && shouldSkipStalledDownloadPass(this._remoteDownloadStall, pendingDownloadCount, Date.now())) {
          // The last pass resolved none of these rows (server IDs not known yet, every request
          // failed). Running it again right away re-shows "Syncing remote photo features (N/N)"
          // after every sync without changing anything -- the stuck pill users reported.
          console.log(`[AIService] Skip remote embedding download: last pass made no progress on ${pendingDownloadCount} rows.`);
          skipDownloads = true;
        }
        const totalDownloads = pendingDownloadCount;
        let processedDownloads = 0;
        // Rows this pass actually settled (a value or 'none' written back). Zero at the end
        // means the pass changed nothing; see _remoteDownloadStall.
        let resolvedDownloads = 0;
        let downloadInterrupted = false;

        let hasMoreDownloads = !skipDownloads;
        // By id, like Part A, so a failed request or unresolved rows don't re-select the same
        // batch; they're retried on the next syncEmbeddings() pass.
        let lastDownloadId = '';
        // Server hard-caps a single /assets/metadata/byid request at 100 ids. The handler
        // no longer does the synchronous per-asset exiftool GPS probing that used to pin
        // this NAS's single lomod process (see lomo-backend handler/metadata.go), but on
        // this hardware class (858MB RAM, ~28MB free / swap maxed under normal load) the
        // endpoint's response payload alone (full embeddings for each asset, 100s of KB
        // per batch) is enough to keep the box thrashing when requested back-to-back --
        // confirmed live via lomod_access.log: cached-file preview requests that should
        // take milliseconds were taking 8-18s while this loop ran continuously with only
        // a 300ms gap between batches. Smaller batches + _pacedDelay() (paced to how long
        // the last batch actually took, not a fixed guess) give the server real recovery
        // room on this hardware without permanently capping throughput on better hardware.
        // waitUntilIdle() below also gates each new batch, and NetworkQueue.cancelGroup
        // aborts anything already in flight the instant the user touches the screen.
        const AI_DOWNLOAD_BATCH_SIZE = 10;
        while (hasMoreDownloads) {
          // Yield to user interactions to prevent scroll stuttering
          await TaskSchedulerService.waitUntilIdle();
          await this._waitForThumbnailsIdle();

          const remotePendingDownload = await db.getAllAsync(`
            SELECT id, hash
            FROM MediaAsset
            WHERE isLocal = 0
              AND ((clipEmbedding IS NULL OR clipEmbedding = "") OR (phash IS NULL OR phash = ""))
              AND id > ?
            ORDER BY id
            LIMIT ${AI_DOWNLOAD_BATCH_SIZE}
          `, [lastDownloadId]);

          if (remotePendingDownload.length === 0) {
            hasMoreDownloads = false;
            break;
          }
          lastDownloadId = remotePendingDownload[remotePendingDownload.length - 1].id;

          console.log(`[AIService] Syncing batch of ${remotePendingDownload.length} remote embeddings & phash from server...`);
          const pHashUpdates = [];
          const embeddingUpdates = [];
          const ocrUpdates = [];
          const ids = [];
          const hashToAsset = new Map();

          for (const asset of remotePendingDownload) {
            processedDownloads++;
            this.status = {
              isProcessing: true,
              current: Math.min(processedDownloads, totalDownloads),
              total: totalDownloads,
              message: `Syncing remote photo features (${Math.min(processedDownloads, totalDownloads)}/${totalDownloads})...`
            };
            DeviceEventEmitter.emit('ai_processing_status', this.status);

            const serverAssetId = await this.getServerAssetIdByHash(asset.hash);
            if (!serverAssetId) {
              console.log(`[AIService] Skipping download for ${asset.hash}: server ID not resolved yet.`);
              continue;
            }
            ids.push(serverAssetId);
            hashToAsset.set(asset.hash, asset);
          }

          if (ids.length === 0) continue;

          const downloadBatchStart = Date.now();
          let downloadBatchElapsedMs = 0;
          try {
            const res = await axios.post(`${url}/assets/metadata/byid`, ids, {
              headers: { Authorization: `token=${token}` },
              timeout: 20000,
              skipAutoProbe: true,
              priority: 5,
              groupId: 'AIService'
            });
            downloadBatchElapsedMs = Date.now() - downloadBatchStart;
            if (this._metadataByIdUnavailable?.url === url) this._metadataByIdUnavailable = null;
            const returned = Array.isArray(res.data) ? res.data : [];
            const seenHashes = new Set();

            for (const item of returned) {
              if (!item || !item.Hash) continue;
              seenHashes.add(item.Hash);
              const asset = hashToAsset.get(item.Hash);
              if (!asset) continue;

              let foundOcr = false;
              let pHashVal = 'none';
              let embeddingVal = 'none';
              let ocrVal = 'none';

              if (item.Metadatas) {
                for (const meta of item.Metadatas) {
                  if (meta.Name === 'shared.phash.fingerprint' || meta.Name === 'ios.phash.fingerprint' || meta.Name === 'android.phash.fingerprint') {
                    if (meta.Value && meta.Value.length > 0) {
                      pHashVal = meta.Value;
                    }
                  }
                  if (meta.Name && meta.Name.endsWith('.similarity.clip.embedding')) {
                    if (meta.Value && meta.Value.length > 100) {
                      embeddingVal = meta.Value;
                    }
                  }
                  if (meta.Name === 'ios.vision.text.content') {
                    if (meta.Value && meta.Value.length > 0) {
                      // lomo-ios stores a JSON array of strings
                      try {
                        const parsed = JSON.parse(meta.Value);
                        if (Array.isArray(parsed)) {
                          ocrVal = parsed.join(' ');
                          foundOcr = true;
                        }
                      } catch(e) {
                         // fallback to raw string if not JSON
                         ocrVal = meta.Value;
                         foundOcr = true;
                      }
                    }
                  }
                }
              }

              pHashUpdates.push({ idOrHash: asset.hash, phash: pHashVal });
              embeddingUpdates.push({ idOrHash: asset.hash, embedding: embeddingVal, version: 1 });
              ocrUpdates.push({ idOrHash: asset.hash, ocr: (foundOcr && ocrVal) ? ocrVal : 'none' });
            }

            // Any requested hash absent from the response = server-side skip
            // (stale/deleted ID, or truly no metadata rows) -- treat exactly like
            // the old code treated an HTTP 404 for that single asset.
            for (const [hash] of hashToAsset) {
              if (!seenHashes.has(hash)) {
                pHashUpdates.push({ idOrHash: hash, phash: 'none' });
                embeddingUpdates.push({ idOrHash: hash, embedding: 'none', version: 1 });
                ocrUpdates.push({ idOrHash: hash, ocr: 'none' });
              }
            }
          } catch (e) {
            // Nothing persisted on failure -- these rows stay pending (still missing
            // embedding/phash) and are naturally retried on the next syncEmbeddings() pass.
            downloadBatchElapsedMs = Date.now() - downloadBatchStart;
            const canceled = axios.isCancel(e);
            if (canceled || e?.code === 'ECONNABORTED' || e?.code === 'ETIMEDOUT') {
              downloadInterrupted = true;
              if (canceled) break;
            }
            console.warn(`[AIService] Failed to fetch metadata batch of ${ids.length} ids:`, e.message);
            const status = e?.response?.status;
            if (status === 404 || status === 405) {
              // An older lomod without the batch endpoint answers every batch this way. Asking
              // 1,000+ more times this pass can't succeed. Retry later since a proxy can
              // return the same status temporarily.
              console.warn('[AIService] Remote metadata endpoint unavailable; deferring automatic downloads.');
              this._metadataByIdUnavailable = { url, at: Date.now() };
              downloadInterrupted = true;
              hasMoreDownloads = false;
              break;
            }
            this._tryReconnectOnNetworkError(e);
          }
          resolvedDownloads += pHashUpdates.length;

          // Execute batch database writes
          if (pHashUpdates.length > 0) {
            await AssetDBService.saveAssetPHashesBatch(pHashUpdates);
          }
          if (ocrUpdates.length > 0) {
            await AssetDBService.saveAssetOCRBatch(ocrUpdates);
          }
          if (embeddingUpdates.length > 0) {
            await AssetDBService.saveAssetEmbeddingsBatch(embeddingUpdates);
            await this._syncVectorCache(embeddingUpdates);
          }
        await this._pacedDelay(downloadBatchElapsedMs);
      }
        if (!skipDownloads) {
          this._remoteDownloadStall = (totalDownloads > 0 && resolvedDownloads === 0 && !downloadInterrupted)
            ? { pending: totalDownloads, at: Date.now() }
            : null;
        }

        // Part C: Scheme B - Local extraction for remote photos (idle Wi-Fi/Charging only)
        const savedRemoteAI = await SecureStore.getItemAsync('lomorage_remote_ai_processing');
        const remoteAIEnabled = savedRemoteAI !== 'false';
        const isIdle = force ? true : await this.isIdleForAI();
        if (!remoteAIEnabled && !force) {
          console.log('[AIService] Scheme B: Skip remote photos local indexing (remote AI processing disabled).');
        } else if (!isIdle) {
          console.log('[AIService] Scheme B: Skip remote photos local indexing (device is not charging or not on Wi-Fi).');
        } else {
          const totalRemoteRow = await db.getFirstAsync(`
            SELECT COUNT(*) as count 
            FROM MediaAsset 
            WHERE isLocal = 0
              AND (clipEmbedding = "none" OR faceRecVersion IS NULL OR (faceRecVersion < 1 AND faceRecVersion != ${FACE_REC_GIVEN_UP}))
          `);
          const totalRemote = totalRemoteRow?.count || 0;
          let processedRemote = 0;

          let hasMoreRemoteIndex = true;
          // By id, like Part A: a row whose preview fails to download stays pending, and
          // re-reading it here re-downloaded the same preview in a tight loop.
          let lastRemoteIndexId = '';
          // Set once the detector turns out unusable this sync. Every other photo
          // would fail the same way, so previews wanted only for faces are not
          // downloaded for the rest of it; those still owed a CLIP embedding are.
          let faceDetectorUnavailable = false;
          while (hasMoreRemoteIndex) {
            // Fetch remote assets that don't have embeddings on server (marked as 'none')
            const remotePendingIndex = await db.getAllAsync(`
              SELECT id, hash, clipEmbedding, faceRecVersion 
              FROM MediaAsset 
              WHERE isLocal = 0
                AND (clipEmbedding = "none" OR faceRecVersion IS NULL OR (faceRecVersion < 1 AND faceRecVersion != ${FACE_REC_GIVEN_UP}))
                AND id > ?
              ORDER BY id
              LIMIT 10
            `, [lastRemoteIndexId]);

            if (remotePendingIndex.length === 0) {
              hasMoreRemoteIndex = false;
              break;
            }
            lastRemoteIndexId = remotePendingIndex[remotePendingIndex.length - 1].id;

            console.log(`[AIService] Scheme B: Indexing ${remotePendingIndex.length} remote photos locally...`);
            for (const asset of remotePendingIndex) {
              processedRemote++;
              this.status = {
                isProcessing: true,
                current: Math.min(processedRemote, totalRemote),
                total: totalRemote,
                message: `Extracting remote photo features (${Math.min(processedRemote, totalRemote)}/${totalRemote})...`
              };
              DeviceEventEmitter.emit('ai_processing_status', this.status);

              const wantsRemoteFaces = !faceDetectorUnavailable && needsFaceDetection(asset.faceRecVersion);
              if (asset.clipEmbedding !== "none" && !wantsRemoteFaces) continue;

              const tempUri = `${FileSystem.cacheDirectory}${asset.hash}.jpg`;
              try {
                // 1. Download preview image to local temporary file.
                // Use the large (640px) tier rather than the default 320px grid
                // thumbnail: face detection/embedding on the tiny preview produces
                // blurry, low-quality crops and made background bystanders as
                // hard to tell apart from genuine subjects as they were easy to
                // false-positive on. 640 is still one of the server's pre-generated
                // sizes (see MediaService.getPreviewUrl), so this costs nothing extra.
                const previewUrl = MediaService.getPreviewUrl(asset.hash, 'photo', true);

                console.log(`[AIService] Downloading preview for remote asset ${asset.hash}...`);
                const downloadRes = await FileSystem.downloadAsync(previewUrl, tempUri);
                await new Promise(resolve => setTimeout(resolve, 100)); // Yield to prevent starving video playback
                if (downloadRes.status !== 200) {
                  throw new Error(`Failed to download preview, HTTP status ${downloadRes.status}`);
                }

                // 2. Extract embedding and phash from downloaded preview file
                let base64 = null;
                let phash = null;
                
                if (asset.clipEmbedding === "none") {
                  base64 = await this.getImageEmbedding(downloadRes.uri);
                  try {
                    phash = await ExpoLomoHasher.generatePHashAsync(downloadRes.uri);
                  } catch (pe) {
                    console.warn(`[AIService] Scheme B failed to calculate phash for remote asset ${asset.hash}:`, pe.message);
                  }

                  // 3. Save locally in SQLite
                  await this.saveAssetEmbedding(asset.hash, base64, 1, 0);
                  if (phash && phash !== "0") {
                    await this.saveAssetPHash(asset.hash, phash, 0);
                  }
                  console.log(`[AIService] Saved embedding and phash locally for remote asset ${asset.hash}`);
                }

                // 4. Face Detection for remote photo
                if (wantsRemoteFaces) {
                  try {
                    const faceResponse = await this._detectFaces(this.faceDetector, downloadRes.uri, {
                      context: { source: 'remote' },
                      preview: { url: previewUrl, headers: downloadRes.headers },
                    });
                    const faces = faceResponse?.faces || [];

                    if (faces.length > 0) {
                      if (!this.faceAlbumCache) {
                        await this._refreshFaceAlbumCache();
                      }

                      let previewWidth = 0;
                      try {
                        const previewSize = await new Promise((resolve, reject) =>
                          Image.getSize(downloadRes.uri, (w, h) => resolve({ w, h }), reject)
                        );
                        previewWidth = previewSize.w;
                      } catch (sizeErr) {
                        console.warn(`[AIService] Failed to read preview dimensions for ${asset.hash}:`, sizeErr.message);
                      }

                      // 80px is the floor on the original. This file is the 640px
                      // preview, so scale that floor or a 5% face is thrown out.
                      const originalWidth = await this._readOriginalJpegWidth(asset.hash);
                      const faceFloor = minFaceSizeForPreview(previewWidth, originalWidth);
                      const { kept, skipped } = this._partitionSubjectFaces(faces, previewWidth, faceFloor);
                      this._logFaceSelection(asset.hash, faces.length, kept, skipped);

                      for (const { face, boundingBox } of kept) {
                        attachEyeLandmarks(boundingBox, face);
                        
                        const faceResultObj = await ExpoLomoHasher.encodeFaceEmbeddingAsync(
                          downloadRes.uri,
                          boundingBox,
                          await ModelAssetService.getModelPath('w600k_r50.onnx')
                        );

                        if (faceResultObj && faceResultObj !== "failed" && faceResultObj.embedding) {
                          const newFaceVector = base64ToFloat32Array(faceResultObj.embedding);
                          
                          const { bestMatch } = rankFaceAlbumMatches(newFaceVector, this.faceAlbumCache);
                          const bestMatchId = bestMatch ? bestMatch.id : null;

                          if (bestMatchId) {
                            console.log(`[AIService] Match found for remote face in ${asset.hash} (album: ${bestMatchId}, sim: ${bestMatch.similarity.toFixed(2)})`);
                            if (this.faceDryRun) {
                              console.log(`[AIService][DRY RUN] Would add ${asset.hash} to album ${bestMatchId}`);
                            } else {
                              try {
                                await axios.post(`${url}/album/${bestMatchId}/assets`, JSON.stringify([asset.hash]), {
                                  headers: { 'Authorization': `token=${token}`, 'Content-Type': 'application/json' },
                                  skipAutoProbe: true
                                });
                              } catch (addErr) {
                                if (addErr.response?.status === 500) {
                                  // 500 likely means asset already in album — ignore
                                } else {
                                  throw addErr;
                                }
                              }
                            }
                          } else {
                            console.log(`[AIService] No match for remote face in ${asset.hash}, creating new Face Album...`);
                            const newTitle = `/Faces/unamed-${Math.random().toString(36).substring(2, 15)}`;
                            
                            if (this.faceDryRun) {
                              console.log(`[AIService][DRY RUN] Would create new face album for ${asset.hash}`);
                              this.faceAlbumCache.push({
                                id: `dry-run-${Date.now()}`,
                                title: newTitle,
                                coverEmbedding: newFaceVector,
                              });
                            } else {
                              const createRes = await axios.post(`${url}/album`, {
                                Title: newTitle,
                                Description: "",
                                Author: "lomorage",
                                CoverImage: faceResultObj.croppedImage
                              }, { 
                                headers: { 'Authorization': `token=${token}`, 'Content-Type': 'application/json' },
                                skipAutoProbe: true
                              });
                              
                              if (createRes.data && createRes.data.ID) {
                                const newAlbumId = createRes.data.ID;
                                await axios.post(`${url}/album/${newAlbumId}/assets`, JSON.stringify([asset.hash]), {
                                  headers: { 'Authorization': `token=${token}`, 'Content-Type': 'application/json' },
                                  skipAutoProbe: true
                                });
                                
                                this.faceAlbumCache.push({
                                  id: newAlbumId,
                                  title: newTitle,
                                  coverEmbedding: newFaceVector,
                                });
                              }
                            }
                          }
                        }
                      }
                    } else {
                      this._logFaceSelection(asset.hash, 0, [], 0);
                    }
                    
                    await AssetDBService.db.runAsync(
                      'UPDATE MediaAsset SET faceRecVersion = ? WHERE hash = ?',
                      [1, asset.hash]
                    );
                    console.log(`[AIService] Processed Face Detection for remote asset ${asset.hash}`);
                  } catch (fe) {
                    console.warn(`[AIService] Failed Face Detection for remote asset ${asset.hash}:`, fe.message);
                    if (isFaceDetectorUnavailable(fe)) faceDetectorUnavailable = true;
                    // This row only. The phone's copy shares the hash, but a preview the
                    // server made (smaller, or unreadable) says nothing about the original,
                    // and must not undo a result the phone already has. A success above
                    // still marks both, so the same photo is not detected twice.
                    await AssetDBService.db.runAsync(
                      'UPDATE MediaAsset SET faceRecVersion = ? WHERE id = ? AND isLocal = 0',
                      [faceRecFailureVersion(fe, asset.faceRecVersion), asset.id]
                    );
                  }
                }

                // 5. Clean up temporary download file
                await FileSystem.deleteAsync(tempUri, { idempotent: true });

                // 6. Upload the newly calculated features to server so other devices can pull them!
                if (base64 || phash) {
                  const serverAssetId = await this.getServerAssetIdByHash(asset.hash);
                  if (serverAssetId) {
                    const device = Platform.OS === 'ios' ? 'ios' : 'android';
                    const payload = [];
                    if (base64) {
                      payload.push({
                        Category: 'similarity',
                        SourceDevice: device,
                        AssetID: serverAssetId,
                        Name: 'shared.similarity.clip.embedding',
                        Value: base64,
                        Version: 1
                      });
                    }
                    if (phash && phash !== "0") {
                      payload.push({
                        Category: 'similarity',
                        SourceDevice: device,
                        AssetID: serverAssetId,
                        Name: 'shared.phash.fingerprint',
                        Value: phash,
                        Version: 1
                      });
                    }

                    await axios.post(`${url}/assets/metadata?force=1`, payload, {
                      headers: { Authorization: `token=${token}` },
                      timeout: 15000,
                      skipAutoProbe: true,
                      priority: 5
                    });
                    await new Promise(resolve => setTimeout(resolve, 50));
                    console.log(`[AIService] Uploaded calculated features for remote asset ID ${serverAssetId} successfully.`);
                  }
                }
              } catch (err) {
                console.warn(`[AIService] Scheme B failed for remote asset ${asset.hash}:`, err.message);
                try { await FileSystem.deleteAsync(tempUri, { idempotent: true }); } catch (e) {}
                if (asset.clipEmbedding === "none") {
                  await this.saveAssetEmbedding(asset.hash, 'failed', -1, 0);
                }
              }
            }
          }
        }

        // Part D: Remote Photo OCR Pre-judgment (idle Wi-Fi/Charging only)
        if (isIdle) {
          const totalRemoteOcrRow = await db.getFirstAsync(`
            SELECT COUNT(*) as count 
            FROM MediaAsset 
            WHERE isLocal = 0 
              AND ocrText IS NULL 
              AND clipEmbedding IS NOT NULL AND clipEmbedding != "none" AND clipEmbedding != "failed"
          `);
          const totalRemoteOcr = totalRemoteOcrRow?.count || 0;
          let processedRemoteOcr = 0;
          let hasMoreRemoteOcr = true;

          const prototypeVector = await this.getPrototypeTextVector();

          while (hasMoreRemoteOcr && prototypeVector) {
            const remotePendingOcr = await db.getAllAsync(`
              SELECT id, hash, isLocal, filename, clipEmbedding 
              FROM MediaAsset 
              WHERE isLocal = 0 
                AND ocrText IS NULL 
                AND clipEmbedding IS NOT NULL AND clipEmbedding != "none" AND clipEmbedding != "failed"
              LIMIT 10
            `);

            if (remotePendingOcr.length === 0) {
              hasMoreRemoteOcr = false;
              break;
            }

            console.log(`[AIService] Part D: Scanning ${remotePendingOcr.length} remote photos for text...`);
            for (const asset of remotePendingOcr) {
              processedRemoteOcr++;
              this.status = {
                isProcessing: true,
                current: Math.min(processedRemoteOcr, totalRemoteOcr),
                total: totalRemoteOcr,
                message: `Pre-judging remote photo text (${Math.min(processedRemoteOcr, totalRemoteOcr)}/${totalRemoteOcr})...`
              };
              DeviceEventEmitter.emit('ai_processing_status', this.status);

              let isSuspectedText = false;
              if (asset.filename && asset.filename.toLowerCase().endsWith('.png')) {
                isSuspectedText = true;
                console.log(`[AIService] Remote asset ${asset.hash} is PNG screenshot, bypassing CLIP pre-judgment.`);
              } else {
                let vIndex = this.vectorIdToIndex.get(asset.id);
                let score = 0;
                let hasVector = false;

                if (vIndex !== undefined) {
                  hasVector = true;
                  const dims = Math.min(prototypeVector.length, this.vectorDims);
                  const offset = vIndex * this.vectorDims;
                  for (let i = 0; i < dims; i++) score += prototypeVector[i] * this.vectorBuffer[offset + i];
                } else if (asset.clipEmbedding) {
                   try { 
                     const imageVector = base64ToFloat32Array(asset.clipEmbedding); 
                     hasVector = true;
                     const dims = Math.min(prototypeVector.length, imageVector.length);
                     for (let i = 0; i < dims; i++) score += prototypeVector[i] * imageVector[i];
                   } catch(e) {}
                }

                if (hasVector) {
                  if (score > 0.26) {
                    isSuspectedText = true;
                    console.log(`[AIService] Remote asset ${asset.hash} suspected text (score=${score.toFixed(3)}).`);
                  }
                }
              }

              if (isSuspectedText) {
                 try {
                   console.log(`[AIService] Downloading original for remote asset ${asset.hash} for OCR...`);
                   await this.extractOCRForAsset(asset);
                 } catch(e) {
                   console.warn(`[AIService] Failed to extract OCR for remote asset ${asset.hash}:`, e.message);
                   await AssetDBService.saveAssetOCR(asset.id, 'failed');
                 }
              } else {
                 console.log(`[AIService] Skip OCR for remote photo ${asset.hash}.`);
                 await AssetDBService.saveAssetOCR(asset.id, 'none');
              }
            }
          }
        }
      }

    } catch (error) {
      console.error('[AIService] Error in syncEmbeddings:', error);
    } finally {
      this.isSyncing = false;
      this.status = { isProcessing: false, current: 0, total: 0, message: 'Idle' };
      DeviceEventEmitter.emit('ai_processing_status', this.status);
      console.log('[AIService] Embeddings sync finished.');
      if (iosKeepAlive) stopKeepAlive();
    }
    } finally {
      this.isSyncing = false;
    }
  }

  // Helper to get server integer AssetID from remote record filename in local DB
  async getServerAssetIdByHash(hash) {
    try {
      const db = AssetDBService.db;
      if (!db) return null;
      const row = await db.getFirstAsync(
        'SELECT filename FROM MediaAsset WHERE isLocal = 0 AND hash = ?',
        [hash]
      );
      if (row && row.filename) {
        // e.g. "20251231_67311.mp4" or "67311.jpg"
        const basename = row.filename.split('.')[0];
        // Split by '_' to handle Date_ID formats
        const nameParts = basename.split('_');
        
        // Try the last part first (often the ID in Date_ID format)
        let idVal = parseInt(nameParts[nameParts.length - 1], 10);
        
        // If the last part wasn't a number, try the first part (legacy ID.filename format)
        if (isNaN(idVal) && nameParts.length > 1) {
            idVal = parseInt(nameParts[0], 10);
        }

        if (!isNaN(idVal) && idVal > 0) {
          // Additional safety check: If it looks like a YYYYMMDD date (e.g. 20251231)
          // and we have a network fallback, we might still want to verify.
          // But usually the ID is the last part now, so it shouldn't hit the date.
          return idVal;
        }
      }

      // Fallback: If parsing the filename fails, fetch the ID directly from the server using the hash
      const url = AuthService.getServerUrl();
      const token = AuthService.getToken();
      // Skipped on a server already seen to leave the ID out of its reply (lomod before
      // lomorage/lomod#13): every lookup there costs a request and still finds nothing.
      if (url && token && this._metadataWithoutIdServer !== url) {
        try {
          const res = await axios.get(`${url}/asset/metadata/${hash}`, {
            headers: { Authorization: `token=${token}` },
            timeout: 10000,
            skipAutoProbe: true,
            priority: 5
          });
          const data = res.data;
          if (data) {
            if (data.Id !== undefined) return parseInt(data.Id, 10);
            if (data.ID !== undefined) return parseInt(data.ID, 10);
            if (data.id !== undefined) return parseInt(data.id, 10);
            if (data.Hash) {
              console.log('[AIService] Server metadata replies carry no asset ID; skipping hash lookups on this server.');
              this._metadataWithoutIdServer = url;
            }
          }
        } catch (fetchErr) {
          console.warn(`[AIService] Fallback failed to fetch server asset ID for hash ${hash}:`, fetchErr.message);
        }
      }

      return null;
    } catch (e) {
      console.warn('[AIService] Failed to get server asset ID for hash:', hash, e);
      return null;
    }
  }

  // 2.5 Background Reverse Geocoding queue with batch throttling and distance-based caching.
  // It is what searching by place reads. Started when new coordinates arrive (SyncService), when
  // the viewer is allowed location, and when AI processing finishes -- not during it: like the
  // GPS sync, it waits so as not to add to the memory and database load of processing.
  // One run at a time; a call during a run joins it, and makes it look once more at the end,
  // since the rows that call is about (new coordinates) may have arrived after its last query.
  runBackgroundGeocoding() {
    if (this._geocodingRun) {
      this._geocodingRerun = true;
      return this._geocodingRun;
    }
    if (this.isProcessing) {
      console.log('[AIService] Deferring geocoding: AI processing is running and starts it when done.');
      this._geocodingDeferred = true;
      return Promise.resolve();
    }
    this._geocodingDeferred = false;
    this._geocodingRun = (async () => {
      // Shared by every batch of this run: rows whose lookup failed this run (left out of later
      // batches, not marked) and the failures since the last lookup that worked.
      const run = { failed: new Set(), sinceSuccess: [], stop: false };
      try {
        do {
          this._geocodingRerun = false;
          let lastFirstId = null;
          for (;;) {
            if (this.isProcessing) { run.stop = true; this._geocodingDeferred = true; break; }
            const batch = await this._geocodeBatch(run);
            // The same first row again means the last batch changed nothing (its writes
            // failed): stop instead of spinning on it.
            if (run.stop || !batch.more || batch.firstId === lastFirstId) break;
            lastFirstId = batch.firstId;
            await new Promise(resolve => setTimeout(resolve, 1000));
          }
        } while (this._geocodingRerun && !run.stop);
      } finally {
        this._geocodingRun = null;
        this._geocodingRerun = false;
      }
    })();
    return this._geocodingRun;
  }

  // One batch of up to GEOCODE_BATCH rows. `more` is true when there may be more to do.
  //
  // A failed lookup marks nothing on its own: the service may be down (offline, rate limited),
  // and marking would leave the photo without a place name for good. Two failures in a row stop
  // the run. A row that failed goes to the back of the queue (this session), so failing rows
  // can't sit in front of the rest; they are tried again once the others are done, and after
  // GEOCODE_MAX_FAILURES failures -- counted only once a lookup has worked this session, so not
  // while offline -- the row is marked done.
  async _geocodeBatch(run = { failed: new Set(), sinceSuccess: [], stop: false }) {
    const done = { more: false, firstId: null };
    const GEOCODE_BATCH = 200;
    const GEOCODE_MAX_FAILURES = 5;
    if (!this._geocodeFailures) this._geocodeFailures = new Map(); // id -> failed lookups this session
    const db = AssetDBService.db;
    if (!db) return done;
    try {
      console.log('[AIService] Running background geocoding check...');
      
      const { status } = await Location.getForegroundPermissionsAsync();
      if (status !== 'granted') {
        console.log('[AIService] Skip background geocoding: foreground location permission not granted.');
        return done;
      }

      // 1. Mark the assets known to have no coordinates as checked. Only hasGeo = -1: 0 means
      // the coordinates haven't been read yet (SyncService fetches a server photo's later), and
      // marking those would leave them without a place name for good.
      await db.runAsync('UPDATE MediaAsset SET locationChecked = 1 WHERE hasGeo = -1 AND locationChecked = 0');
      
      // 2. Fetch pending assets with geo coordinate data
      // Rows that never failed first; then rows that failed in an earlier run, once each per run.
      const pendingSql = `SELECT id, latitude, longitude FROM MediaAsset WHERE hasGeo = 1 AND locationChecked = 0`;
      const notIn = (ids) => (ids.length ? ` AND id NOT IN (${ids.map(() => '?').join(',')})` : '');
      const failedBefore = [...this._geocodeFailures.keys()];
      const skip = [...new Set([...failedBefore, ...run.failed])];
      let pending = await db.getAllAsync(`${pendingSql}${notIn(skip)} LIMIT ${GEOCODE_BATCH}`, skip);
      if (pending.length === 0) {
        const retry = failedBefore.filter(id => !run.failed.has(id)).slice(0, GEOCODE_BATCH);
        if (retry.length > 0) {
          pending = await db.getAllAsync(`${pendingSql} AND id IN (${retry.map(() => '?').join(',')})`, retry);
        }
      }
      
      if (pending.length === 0) {
        console.log('[AIService] No pending geocoding assets found.');
        return done;
      }
      const lookupWorked = (id) => {
        this._geocodeWorked = true;
        this._geocodeFailures.delete(id);
        run.sinceSuccess = [];
      };
      
      console.log(`[AIService] Found ${pending.length} pending geocoding assets. Processing...`);
      
      // Haversine distance calculator
      const getDistanceMeters = (lat1, lon1, lat2, lon2) => {
        const R = 6371000;
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLon = (lon2 - lon1) * Math.PI / 180;
        const a = 
          Math.sin(dLat/2) * Math.sin(dLat/2) +
          Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
          Math.sin(dLon/2) * Math.sin(dLon/2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
        return R * c;
      };

      const geocodedCache = []; // { lat, lng, location }
      
      // Warm up cache with already resolved coordinates from SQLite to prevent repeat calls even across sessions
      const resolved = await db.getAllAsync(
        'SELECT latitude, longitude, locationCity, locationState, locationCountry FROM MediaAsset WHERE hasGeo = 1 AND locationChecked = 1 AND locationCity IS NOT NULL LIMIT 500'
      );
      for (const row of resolved) {
        geocodedCache.push({
          lat: row.latitude,
          lng: row.longitude,
          location: {
            city: row.locationCity,
            region: row.locationState,
            country: row.locationCountry
          }
        });
      }

      for (const asset of pending) {
        // Validate coordinates to prevent IllegalArgumentException (latitude out of range [-90, 90] or longitude out of range [-180, 180])
        if (asset.latitude === null || asset.longitude === null ||
            asset.latitude < -90 || asset.latitude > 90 ||
            asset.longitude < -180 || asset.longitude > 180 ||
            isNaN(asset.latitude) || isNaN(asset.longitude)) {
          console.warn(`[AIService] Skipping geocoding for asset ${asset.id} due to invalid coordinates: lat=${asset.latitude}, lng=${asset.longitude}`);
          await AssetDBService.markLocationChecked(asset.id);
          continue;
        }

        // Check cache hit
        let cacheHit = null;
        for (const cached of geocodedCache) {
          if (getDistanceMeters(asset.latitude, asset.longitude, cached.lat, cached.lng) < 200) {
            cacheHit = cached.location;
            break;
          }
        }

        const computePinyin = (locationObj) => {
          if (!locationObj) return null;
          const combined = [locationObj.city, locationObj.region, locationObj.country].filter(Boolean).join(' ');
          if (!combined) return null;
          return pinyin(combined, { toneType: 'none', type: 'array' }).join('');
        };

        if (cacheHit) {
          console.log(`[AIService] Geocoding cache hit for asset ${asset.id} (distance < 200m).`);
          await AssetDBService.saveAssetLocation(asset.id, cacheHit, computePinyin(cacheHit));
        } else {
          try {
            console.log(`[AIService] Geocoding cache miss for asset ${asset.id}. Requesting reverseGeocodeAsync...`);
            const result = await Location.reverseGeocodeAsync({
              latitude: asset.latitude,
              longitude: asset.longitude
            });
            
            if (result && result.length > 0) {
              const loc = result[0];
              console.log(`[AIService] Geocoding resolved: city="${loc.city}", region="${loc.region}", country="${loc.country}"`);
              await AssetDBService.saveAssetLocation(asset.id, loc, computePinyin(loc));
              lookupWorked(asset.id);
              geocodedCache.push({
                lat: asset.latitude,
                lng: asset.longitude,
                location: loc
              });
            } else {
              console.log(`[AIService] Geocoding returned empty results for asset ${asset.id}.`);
              lookupWorked(asset.id);
              await AssetDBService.markLocationChecked(asset.id);
            }
            
            // Sleep 3 seconds to stay under native rate limits
            await new Promise(resolve => setTimeout(resolve, 3000));
          } catch (geocodeErr) {
            console.warn(`[AIService] reverseGeocodeAsync failed for asset ${asset.id}:`, geocodeErr.message);
            run.failed.add(asset.id);
            run.sinceSuccess.push(asset.id);
            const failures = (this._geocodeFailures.get(asset.id) || 0) + 1;
            this._geocodeFailures.set(asset.id, failures);
            if (this._geocodeWorked && failures >= GEOCODE_MAX_FAILURES) {
              // Lookups work, and this one has failed time after time: it's the coordinate.
              this._geocodeFailures.delete(asset.id);
              await AssetDBService.markLocationChecked(asset.id);
            }
            if (run.sinceSuccess.length >= 2) {
              // Two in a row: the service is failing, not the coordinates. Try again next run.
              console.log('[AIService] Geocoding stopped: lookups are failing; retrying on the next run.');
              run.stop = true;
              return done;
            }
            // Sleep 5 seconds on failure before trying the next one
            await new Promise(resolve => setTimeout(resolve, 5000));
          }
        }
      }
      console.log('[AIService] Background geocoding processing batch complete.');
      return { more: pending.length === GEOCODE_BATCH, firstId: pending[0].id };
    } catch (e) {
      console.error('[AIService] Failed in runBackgroundGeocoding:', e);
      return done;
    }
  }

  extractTimeRange(queryText) {
    return extractTimeRange(queryText);
  }

  // 2.7 Hybrid search matching location tokens, time tokens and semantic CLIP similarity
  async searchHybrid(tokens, textQuery = '', threshold = null, limit = 50, abortSignal = null, locale = 'en') {
    const totalStart = Date.now();
    try {
      if (this.isCLIPClearedInMemory) {
        console.log('[AIService] CLIP cache cleared flag is active, returning empty results.');
        return [];
      }

      const db = AssetDBService.db;
      if (!db) return [];

      let finalThreshold = threshold;
      if (finalThreshold === null) {
        finalThreshold = 0.25; // default fallback for text semantic search
        try {
          const savedVal = await SecureStore.getItemAsync('lomorage_search_threshold');
          if (savedVal !== null) {
            const parsed = parseFloat(savedVal);
            if (!isNaN(parsed)) finalThreshold = parsed;
          }
        } catch (e) {
          console.warn('[AIService] Failed to read search threshold:', e.message);
        }
      }

      // 1. Separate tokens into categories
      const locationTokens = tokens.filter(t => t.type === 'location');
      const timeTokens = [...tokens.filter(t => t.type === 'time')];
      const semanticTokens = tokens.filter(t => t.type === 'semantic');

      // Parse textQuery for date/time constraints to speed up date queries
      let currentTextQuery = textQuery.trim();
      const parsedTime = this.extractTimeRange(currentTextQuery);
      if (parsedTime.startTime !== null && parsedTime.endTime !== null) {
        timeTokens.push({
          type: 'time',
          extra: { startTime: parsedTime.startTime, endTime: parsedTime.endTime }
        });
        currentTextQuery = parsedTime.remainingText;
      }

      // 2. Combine semantic query words first to determine query weight
      let fullSemanticQuery = semanticTokens.map(t => t.value).join(' ');
      if (currentTextQuery.length > 0) {
        fullSemanticQuery = (fullSemanticQuery + ' ' + currentTextQuery).trim();
      }
      const isSemanticSearch = fullSemanticQuery.length > 0;

      // Build SQLite query dynamically
      let sql = `
        SELECT id, hash, filename, mediaType, createTime AS creationTime, isLocal, localCachePath, isFavorite
        FROM MediaAsset
        WHERE 1=1
      `;
      const params = [];

      // 3. Apply Time constraints
      if (timeTokens.length > 0) {
        const clauses = [];
        for (const token of timeTokens) {
          if (token.extra && token.extra.startTime !== undefined && token.extra.endTime !== undefined) {
            clauses.push(' (createTime BETWEEN ? AND ?) ');
            params.push(token.extra.startTime, token.extra.endTime);
          }
        }
        if (clauses.length > 0) {
          sql += ` AND (${clauses.join(' OR ')}) `;
        }
      }

      // 4. Apply Location constraints
      if (locationTokens.length > 0) {
        const clauses = [];
        for (const token of locationTokens) {
          clauses.push(' (locationCity LIKE ? OR locationState LIKE ? OR locationCountry LIKE ? OR locationPinyin LIKE ? OR locationCity LIKE ? OR locationState LIKE ? OR locationCountry LIKE ? OR locationPinyin LIKE ?) ');
          const matchVal = `%${token.value}%`;
          const pinyinText = pinyin(token.value, { toneType: 'none', type: 'array' }).join('');
          const pinyinMatch = `%${pinyinText}%`;
          params.push(matchVal, matchVal, matchVal, matchVal, pinyinMatch, pinyinMatch, pinyinMatch, pinyinMatch);
        }
        if (clauses.length > 0) {
          sql += ` AND (${clauses.join(' OR ')}) `;
        }
      }

      if (!isSemanticSearch) {
        sql += ' ORDER BY createTime DESC LIMIT ? ';
        params.push(limit);
      } else if (timeTokens.length === 0 && locationTokens.length === 0) {
        // Pure semantic search (no time/location filters)
        // Optimization: Bypass SQLite entirely and iterate over memory arrays!
        const fastDbStart = Date.now();
        console.log(`[AIService] searchHybrid bypassing SQLite for pure semantic search. Searching ${this.vectorCount} warmed items.`);

        // Wait for prewarming to finish if it's currently running so we don't return 0 results on app launch
        if (this.isPrewarming) {
           console.log(`[AIService] searchHybrid waiting for background prewarming to finish...`);
           await this.prewarmPromise;
        }

        // Just build dummy candidate rows from the pre-warmed arrays
        let candidateRows = [];
        for (let i = 0; i < this.vectorCount; i++) {
            if (this.vectorIds[i]) {
                candidateRows.push({ id: this.vectorIds[i] });
            }
        }
        
        console.log(`[AIService] searchHybrid fast-path ID fetch bypassed in ${Date.now() - fastDbStart}ms. Searching ${candidateRows.length} items.`);

        // 1. Identify missing items in cache
        const missingIds = [];
        for (const row of candidateRows) {
          if (!this.vectorIdToIndex.has(row.id) || !this.ocrCache.has(row.id)) {
            missingIds.push(row.id);
          }
        }

        // 2. Batch load missing embeddings/OCR
        if (missingIds.length > 0) {
          const chunkStart = Date.now();
          const chunkSize = 500;
          for (let i = 0; i < missingIds.length; i += chunkSize) {
            if (abortSignal && abortSignal.aborted) {
              const e = new Error('Aborted'); e.name = 'AbortError'; throw e;
            }
            await new Promise(resolve => setTimeout(resolve, 0)); // Yield to prevent JS thread lock

            const chunk = missingIds.slice(i, i + chunkSize);
            const placeholders = chunk.map(() => '?').join(',');
            const chunkRows = await db.getAllAsync(`SELECT id, clipEmbedding, ocrText FROM MediaAsset WHERE id IN (${placeholders})`, chunk);
            for (const crow of chunkRows) {
              if (crow.clipEmbedding && crow.clipEmbedding.length >= 100) {
                try { this._setVector(crow.id, base64ToFloat32Array(crow.clipEmbedding)); } catch (e) {}
              }
              this.ocrCache.set(crow.id, crow.ocrText || 'none');
            }
          }
          console.log(`[AIService] searchHybrid fast-path warmed ${missingIds.length} cache items in ${Date.now() - chunkStart}ms.`);
        }

        // 3. Prepare Translation and Embedding
        const prepStart2 = Date.now();
        const translatedQuery2 = await translateToEnglish(fullSemanticQuery, locale);
        const textVector2 = await this.getTextEmbedding(translatedQuery2);
        console.log(`[AIService] searchHybrid in-memory prep took ${Date.now() - prepStart2}ms.`);

        const simStart2 = Date.now();
        
        // 4. Find OCR matches first
        const ocrMatchedIds = new Set();
        const ocrResults = [];
        const queryLower = fullSemanticQuery.toLowerCase().trim();
        const isAlphaNum = /^[a-z0-9]+$/i.test(queryLower);
        // Use word boundary for alphanumeric to prevent 'cat' matching 'location'. Otherwise use standard includes for Chinese/symbols.
        const ocrRegex = isAlphaNum ? new RegExp(`\\b${queryLower}\\b`, 'i') : null;

        for (const row of candidateRows) {
          const id = row.id;
          const ocrText = this.ocrCache.get(id);
          let isTextMatch = false;
          if (ocrText && ocrText !== 'none' && ocrText !== 'failed') {
            if (isAlphaNum) {
              isTextMatch = ocrRegex.test(ocrText);
            } else {
              isTextMatch = ocrText.toLowerCase().includes(queryLower);
            }
          }
          if (isTextMatch) {
            ocrMatchedIds.add(id);
            ocrResults.push({ id, score: 1.0, isOcrMatch: true });
          }
        }

        // 5. Find CLIP matches
        const clipCandidates2 = [];
        let maxScore2 = 0;
        for (const row of candidateRows) {
          const id = row.id;
          if (abortSignal && abortSignal.aborted) {
            const e = new Error('Aborted'); e.name = 'AbortError'; throw e;
          }

          if (ocrMatchedIds.has(id)) continue;
          
          const vIndex = this.vectorIdToIndex.get(id);
          if (vIndex === undefined) continue;

          let score = 0;
          const dims = Math.min(textVector2.length, this.vectorDims);
          const offset = vIndex * this.vectorDims;
          for (let i = 0; i < dims; i++) score += textVector2[i] * this.vectorBuffer[offset + i];

          if (score >= 0.10) {
            if (score > maxScore2) maxScore2 = score;
            clipCandidates2.push({ id, score, isOcrMatch: false });
          }
        }
        
        const ABSOLUTE_MIN2 = 0.225;
        const floor2 = Math.max(ABSOLUTE_MIN2, finalThreshold - 0.05);
        const adaptive2 = Math.max(floor2, maxScore2 - 0.04);
        const filtered2 = clipCandidates2.filter(c => c.score >= adaptive2);
        
        // Combine OCR and CLIP results (do NOT slice limit here, to avoid cutting off semantic results)
        const combined2 = [...ocrResults, ...filtered2];
        combined2.sort((a, b) => b.score - a.score);
        const top2 = combined2; // Return all, let HomeScreen slice it

        // 6. Hydrate with full metadata from a single targeted DB query
        const hydrateIds = top2.map(c => c.id);
        let hydratedMap = new Map();
        if (hydrateIds.length > 0) {
          const placeholders = hydrateIds.map(() => '?').join(',');
          const rows = await db.getAllAsync(
            `SELECT id, hash, filename, mediaType, createTime AS creationTime, isLocal, localCachePath, isFavorite FROM MediaAsset WHERE id IN (${placeholders})`,
            hydrateIds
          );
          for (const r of rows) hydratedMap.set(r.id, r);
        }

        const finalResults2 = top2.map(c => {
          const r = hydratedMap.get(c.id);
          return {
            id: c.id,
            hash: r?.hash,
            filename: r?.filename,
            mediaType: r?.mediaType || 'photo',
            creationTime: r?.creationTime || 0,
            isLocal: r ? r.isLocal === 1 : false,
            localCachePath: r?.localCachePath,
            isFavorite: r ? r.isFavorite === 1 : false,
            score: c.score,
            isOcrMatch: c.isOcrMatch
          };
        });

        console.log(`[AIService] searchHybrid in-memory OCR+CLIP took ${Date.now() - simStart2}ms. Results: ${finalResults2.length}`);
        console.log(`[AIService] searchHybrid total time (In-memory semantic): ${Date.now() - totalStart}ms.`);
        return finalResults2;
      } else {
        // Semantic search with date/location filters: only load rows that have embeddings
        sql += ' AND (clipEmbedding IS NOT NULL OR ocrText IS NOT NULL) ';
      }

      console.log(`[AIService] searchHybrid sql: ${sql}, params: ${JSON.stringify(params)}`);
      const dbStart = Date.now();
      const candidates = await db.getAllAsync(sql, params);
      const dbElapsed = Date.now() - dbStart;
      console.log(`[AIService] searchHybrid SQLite query took ${dbElapsed}ms (found ${candidates.length} filter candidates).`);

      if (candidates.length === 0) return [];

      // If there is NO semantic text query: we simply return all candidates
      if (!isSemanticSearch) {
        const results = candidates.map(c => ({
          id: c.id,
          hash: c.hash,
          filename: c.filename,
          mediaType: c.mediaType || 'photo',
          creationTime: c.creationTime || 0,
          isLocal: c.isLocal === 1,
          localCachePath: c.localCachePath,
          isFavorite: c.isFavorite === 1,
          score: 1.0,
          filterOnly: true, // matched a date/place filter, not a relevance score
          isOcrMatch: false
        }));
        results.sort((a, b) => b.creationTime - a.creationTime);
        const totalElapsed = Date.now() - totalStart;
        console.log(`[AIService] searchHybrid total time (Pure date/location search, NO semantic CLIP calculation): ${totalElapsed}ms.`);
        return results;
      }

      // Translate query to English if contains Chinese
      const prepStart = Date.now();
      const translatedQuery = await translateToEnglish(fullSemanticQuery, locale);

      const textVector = await this.getTextEmbedding(translatedQuery);
      const prepElapsed = Date.now() - prepStart;
      console.log(`[AIService] searchHybrid semantic embedding/translation prep took ${prepElapsed}ms.`);

      const similarityStart = Date.now();

      // Identify which candidates are missing from our in-memory cache
      const missingIds = [];
      for (const c of candidates) {
        if (!this.vectorIdToIndex.has(c.id) || !this.ocrCache.has(c.id)) {
          missingIds.push(c.id);
        }
      }

      // Batch load missing embeddings and OCR from SQLite
      if (missingIds.length > 0) {
        const chunkStart = Date.now();
        console.log(`[AIService] searchHybrid cache miss for ${missingIds.length} items. Loading from DB...`);
        const chunkSize = 500;
        for (let i = 0; i < missingIds.length; i += chunkSize) {
          const chunk = missingIds.slice(i, i + chunkSize);
          const placeholders = chunk.map(() => '?').join(',');
          const chunkRows = await db.getAllAsync(`
            SELECT id, clipEmbedding, ocrText FROM MediaAsset WHERE id IN (${placeholders})
          `, chunk);
          
          for (const crow of chunkRows) {
            if (crow.clipEmbedding && crow.clipEmbedding.length >= 100) {
              try {
                this._setVector(crow.id, base64ToFloat32Array(crow.clipEmbedding));
              } catch (e) {}
            }
            if (crow.ocrText) {
              this.ocrCache.set(crow.id, crow.ocrText);
            } else {
              this.ocrCache.set(crow.id, 'none');
            }
          }
        }
        const chunkElapsed = Date.now() - chunkStart;
        console.log(`[AIService] searchHybrid loaded ${missingIds.length} missing cache items in ${chunkElapsed}ms.`);
      }

      // 5. OCR substring matching within candidates
      const ocrMatchedIds = new Set();
      const results = [];

      for (const c of candidates) {
        const ocrText = this.ocrCache.get(c.id);
        const isTextMatch = ocrText && ocrText !== 'none' && ocrText !== 'failed' && ocrText.toLowerCase().includes(fullSemanticQuery.toLowerCase());
        if (isTextMatch) {
          ocrMatchedIds.add(c.id);
          results.push({
            id: c.id,
            hash: c.hash,
            filename: c.filename,
            mediaType: c.mediaType || 'photo',
            creationTime: c.creationTime || 0,
            isLocal: c.isLocal === 1,
            localCachePath: c.localCachePath,
            isFavorite: c.isFavorite === 1,
            score: 1.0,
            isOcrMatch: true
          });
        }
      }

      // 6. CLIP Semantic Similarity on the candidates
      const clipCandidates = [];
      let maxScore = 0;

      for (const c of candidates) {
        if (abortSignal && abortSignal.aborted) {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            throw e;
        }

        if (ocrMatchedIds.has(c.id)) continue;
        
        const vIndex = this.vectorIdToIndex.get(c.id);
        if (vIndex === undefined) continue;

        let score = 0;
        const dims = Math.min(textVector.length, this.vectorDims);
        const offset = vIndex * this.vectorDims;
        for (let i = 0; i < dims; i++) {
          score += textVector[i] * this.vectorBuffer[offset + i];
        }

        if (score >= 0.10) {
          if (score > maxScore) maxScore = score;
          clipCandidates.push({
            id: c.id,
            hash: c.hash,
            filename: c.filename,
            mediaType: c.mediaType || 'photo',
            creationTime: c.creationTime || 0,
            isLocal: c.isLocal === 1,
            localCachePath: c.localCachePath,
            isFavorite: c.isFavorite === 1,
            score,
            isOcrMatch: false
          });
        }
      }

      // Apply adaptive threshold
      const ABSOLUTE_MIN_SCORE = 0.225;
      const floorThreshold = Math.max(ABSOLUTE_MIN_SCORE, finalThreshold - 0.05);
      const adaptiveThreshold = Math.max(floorThreshold, maxScore - 0.04);
      const filteredClip = clipCandidates.filter(c => c.score >= adaptiveThreshold);

      // Merge and sort
      const merged = [...results, ...filteredClip];
      merged.sort((a, b) => b.score - a.score);
      const similarityElapsed = Date.now() - similarityStart;
      console.log(`[AIService] searchHybrid OCR + CLIP calculations took ${similarityElapsed}ms.`);

      const totalElapsed = Date.now() - totalStart;
      console.log(`[AIService] searchHybrid total time (Semantic search): ${totalElapsed}ms.`);

      return merged;
    } catch (e) {
      if (e.name !== 'AbortError') {
        console.error('[AIService] Failed in searchHybrid:', e);
      }
      return [];
    }
  }

  // 3. Similarity Search: perform fast Cosine Similarity in JavaScript
  async searchSimilarity(queryTextOrVector, threshold = null, limit = 50) {
    try {
      if (this.isCLIPClearedInMemory) {
        console.log('[AIService] CLIP cache cleared flag is active, returning empty results.');
        return [];
      }
      const isImageSearch = Array.isArray(queryTextOrVector) || queryTextOrVector instanceof Float32Array;
      
      let finalThreshold = threshold;
      if (finalThreshold === null) {
        if (isImageSearch) {
          finalThreshold = 0.55; // default fallback for image similarity search
        } else {
          finalThreshold = 0.25; // default fallback for text search
          try {
            const savedVal = await SecureStore.getItemAsync('lomorage_search_threshold');
            if (savedVal !== null) {
              const parsed = parseFloat(savedVal);
              if (!isNaN(parsed)) {
                finalThreshold = parsed;
              }
            }
          } catch (e) {
            console.warn('[AIService] Failed to read search threshold, using default 0.25:', e);
          }
        }
      }

      let textVector;
      let searchQuery = '';

      if (isImageSearch) {
        textVector = queryTextOrVector;
        searchQuery = '[Similar Photo]';
        console.log(`[AIService] Searching similarity by image vector input directly.`);
      } else {
        searchQuery = await translateToEnglish(queryTextOrVector);
        console.log(`[AIService] Searching for text: "${searchQuery}" (original: "${queryTextOrVector}")`);
        textVector = await this.getTextEmbedding(searchQuery);
      }

      const db = AssetDBService.db;
      if (!db) return [];

      // Fetch OCR exact matches if it's a text search
      const ocrMatchedHashes = new Set();
      const ocrCandidates = [];
      if (!isImageSearch && queryTextOrVector.trim().length > 0) {
        try {
          const ocrRows = await db.getAllAsync(`
            SELECT id, hash, filename, mediaType, createTime AS creationTime, isLocal, localCachePath, isFavorite
            FROM MediaAsset
            WHERE ocrText LIKE ? AND ocrText != "none" AND ocrText != "failed"
          `, [`%${queryTextOrVector}%`]);
          
          for (const row of ocrRows) {
            ocrMatchedHashes.add(row.hash || row.id.toString());
            ocrCandidates.push({
              id: row.id,
              hash: row.hash,
              filename: row.filename,
              mediaType: row.mediaType || 'photo',
              creationTime: row.creationTime || 0,
              isLocal: row.isLocal === 1,
              localCachePath: row.localCachePath,
              isFavorite: row.isFavorite === 1,
              score: 1.0, // Force OCR matches to the top
              isOcrMatch: true
            });
          }
          if (ocrCandidates.length > 0) {
             console.log(`[AIService] Found ${ocrCandidates.length} exact OCR matches for "${queryTextOrVector}".`);
          }
        } catch (e) {
          console.warn('[AIService] OCR search query failed:', e);
        }
      }

      // Fetch all embeddings metadata from local DB (exclude clipEmbedding string to keep database payload lightweight)
      const rows = await db.getAllAsync(`
        SELECT id, hash, filename, mediaType, createTime AS creationTime, isLocal, localCachePath, isFavorite 
        FROM MediaAsset 
        WHERE clipEmbedding IS NOT NULL 
          AND clipEmbedding != "" 
          AND clipEmbedding != "failed" 
          AND clipEmbedding != "none"
      `);

      // Identify which embeddings are missing from our in-memory cache
      const missingIds = [];
      for (const row of rows) {
        if (!this.vectorIdToIndex.has(row.id)) {
          missingIds.push(row.id);
        }
      }

      // Batch load missing embeddings from SQLite and parse them into memory
      if (missingIds.length > 0) {
        console.log(`[AIService] Vector cache miss for ${missingIds.length} items. Loading from DB...`);
        const chunkSize = 500;
        for (let i = 0; i < missingIds.length; i += chunkSize) {
          const chunk = missingIds.slice(i, i + chunkSize);
          const placeholders = chunk.map(() => '?').join(',');
          const chunkRows = await db.getAllAsync(`
            SELECT id, clipEmbedding FROM MediaAsset WHERE id IN (${placeholders})
          `, chunk);
          
          for (const crow of chunkRows) {
            if (crow.clipEmbedding && crow.clipEmbedding.length >= 100) {
              try {
                this._setVector(crow.id, base64ToFloat32Array(crow.clipEmbedding));
              } catch (e) {
                console.warn(`[AIService] Failed to parse embedding for asset ${crow.id}:`, e);
              }
            }
          }
        }
      }

      const allCandidates = [];
      let maxScore = 0;

      for (const row of rows) {
        const vIndex = this.vectorIdToIndex.get(row.id);
        if (vIndex === undefined) continue;
        
        // Dot product (equivalent to Cosine Similarity since vectors are normalized)
        let score = 0;
        const dims = Math.min(textVector.length, this.vectorDims);
        const offset = vIndex * this.vectorDims;
        for (let i = 0; i < dims; i++) {
          score += textVector[i] * this.vectorBuffer[offset + i];
        }

        if (score >= 0.10) {
          if (score > maxScore) {
            maxScore = score;
          }
          allCandidates.push({
            id: row.id,
            hash: row.hash,
            filename: row.filename,
            mediaType: row.mediaType || 'photo',
            creationTime: row.creationTime || 0,
            isLocal: row.isLocal === 1,
            localCachePath: row.localCachePath,
            isFavorite: row.isFavorite === 1,
            score
          });
        }
      }

      let results;
      if (isImageSearch) {
        // For image-to-image search, use finalThreshold directly
        results = allCandidates.filter(c => c.score >= finalThreshold);
      } else {
        // For text search, calculate adaptive threshold but enforce a strict absolute minimum.
        // CLIP models generally output random noise correlations below 0.225.
        // If maxScore is low (no true matches exist), we MUST return empty rather than lowering the threshold to garbage levels.
        const ABSOLUTE_MIN_SCORE = 0.225;
        const floorThreshold = Math.max(ABSOLUTE_MIN_SCORE, finalThreshold - 0.05);
        const adaptiveThreshold = Math.max(floorThreshold, maxScore - 0.04);
        results = allCandidates.filter(c => c.score >= adaptiveThreshold);
        // Merge OCR candidates
        results = [...ocrCandidates, ...results];
      }

      // Sort by score descending
      results.sort((a, b) => b.score - a.score);

      // Deduplicate results by hash (prefer local over remote)
      const uniqueResults = [];
      const seenHashes = new Set();
      for (const r of results) {
        const h = r.hash || r.id.toString();
        if (!seenHashes.has(h)) {
          seenHashes.add(h);
          uniqueResults.push(r);
        }
      }

      console.log(`[AIService] Search maxScore=${maxScore.toFixed(4)}, matches=${uniqueResults.length} for "${searchQuery}".`);
      uniqueResults.slice(0, 5).forEach((r, idx) => {
        console.log(`  #${idx + 1}: filename=${r.filename}, score=${r.score.toFixed(4)}, isLocal=${r.isLocal}`);
      });

      return uniqueResults.slice(0, limit);
    } catch (error) {
      console.error('[AIService] Search similarity failed:', error);
      return [];
    }
  }

  // 4. Get or generate asset embedding on-the-fly (for image-to-image search)
  async getOrGenerateAssetEmbedding(assetId) {
    const db = AssetDBService.db;
    if (!db) return null;
    try {
      const row = await db.getFirstAsync(
        'SELECT clipEmbedding, isLocal, localCachePath, hash FROM MediaAsset WHERE id = ?',
        [assetId]
      );
      if (row && row.clipEmbedding && row.clipEmbedding.length > 100 && row.clipEmbedding !== 'failed' && row.clipEmbedding !== 'none') {
        return base64ToFloat32Array(row.clipEmbedding);
      }
      
      console.log(`[AIService] Embedding missing for asset ${assetId}, generating on the fly...`);
      let imageUri = null;
      if (row && row.isLocal === 1) {
        try {
          const info = await MediaService.getAssetInfo(assetId, { shouldDownloadFromNetwork: true });
          imageUri = info?.localUri || info?.uri;
        } catch (e) {
          console.warn(`[AIService] Failed to get asset info for ${assetId} during on-the-fly embedding:`, e.message);
        }
        if (!imageUri) {
          if (Platform.OS === 'android') {
            imageUri = `content://media/external/images/media/${assetId}`;
          } else if (Platform.OS === 'ios') {
            imageUri = `ph://${assetId}`;
          }
        }
      } else if (row && row.localCachePath) {
        imageUri = row.localCachePath;
      } else if (row && row.hash) {
        // Download preview for remote asset
        try {
          const previewUrl = MediaService.getPreviewUrl(row.hash, 'photo');
          const tempUri = `${FileSystem.cacheDirectory}similar_temp_${row.hash}.jpg`;
          const downloadRes = await FileSystem.downloadAsync(previewUrl, tempUri);
          if (downloadRes.status === 200) {
            imageUri = tempUri;
          }
        } catch (e) {
          console.warn('[AIService] Failed to download remote preview for on-the-fly embedding:', e);
        }
      }
      
      if (imageUri) {
        const base64 = await this.getImageEmbedding(imageUri);
        if (base64 && base64.length > 100) {
          await this.saveAssetEmbedding(assetId, base64);
          // Delete temp file if remote
          if (imageUri.includes('similar_temp_')) {
            try { await FileSystem.deleteAsync(imageUri, { idempotent: true }); } catch (e) {}
          }
          return base64ToFloat32Array(base64);
        }
      }
    } catch (err) {
      console.error('[AIService] Failed to get/generate embedding:', err);
    }
    return null;
  }



  // Find duplicate groups using pHash Hamming distance <= 10.
  // Returns an array of groups, each containing detailed asset objects sorted by quality (highest first).
  async findDuplicateGroups(forceRescan = false) {
    const scanStart = Date.now();
    try {
      if (forceRescan) {
        this.clearDuplicateCache();
      }
      const now = Date.now();
      if (this.duplicateGroupsCache && (now - this.duplicateGroupsCacheTime < 300000)) {
        console.log('[AIService] Returning cached duplicate groups');
        return this.duplicateGroupsCache;
      }

      if (this.isPHashClearedInMemory) {
        console.log('[AIService] pHash cache cleared flag is active, returning empty duplicate groups.');
        return [];
      }
      // 1. Get all assets with phash from SQLite
      const assets = await AssetDBService.getAssetsWithPHash();
      console.log(`[AIService] DB fetch completed. Total assets with pHash: ${assets.length}`);
      if (assets.length === 0) return [];

      const finalClusters = await clusterDuplicateAssets(assets, (hash) => MediaService.getPreviewUrl(hash, 'photo'));

      this.duplicateGroupsCache = finalClusters;
      this.duplicateGroupsCacheTime = Date.now();
      console.log(`[AIService] duplicate_scan_total: ${Date.now() - scanStart}ms`);
      return finalClusters;
    } catch (error) {
      console.log(`[AIService] duplicate_scan_total: ${Date.now() - scanStart}ms (failed)`);
      console.error('[AIService] Failed in findDuplicateGroups:', error);
      return [];
    }
  }

  // Reset and force recalculate all face records
  async forceRebuildFaces() {
    const AssetDBService = require('./AssetDBService').default;
    try {
      console.log('[AIService] Resetting all local face tracking records in DB...');
      await AssetDBService.clearFaceData();
      console.log('[AIService] All face records reset successfully.');
      // Trigger extraction in the background asynchronously (respects isIdleForAI config)
      this.processLocalEmbeddings(50, false).catch(e => console.warn('[AIService] Background face extraction failed:', e.message));
    } catch (e) {
      console.error('[AIService] forceRebuildFaces error:', e);
      throw e;
    }
  }

  // Reset and force recalculate all photo pHashes for duplicate cleaning
  async forceRebuildPHash() {
    const db = AssetDBService.db;
    if (!db) return;
    try {
      console.log('[AIService] Resetting all pHash cache and ignored duplicate records in DB...');
      this.isPHashClearedInMemory = true;
      
      // Run the DB updates in the background without awaiting them, so the UI is released instantly
      // We also optimize the query with "WHERE phash IS NOT NULL" to skip updating already NULL rows
      Promise.all([
        db.runAsync('UPDATE MediaAsset SET phash = NULL WHERE phash IS NOT NULL'),
        db.runAsync('DELETE FROM IgnoredDuplicate')
      ]).then(() => {
        console.log('[AIService] All pHash cache and ignored duplicate records reset successfully.');
        this.isPHashClearedInMemory = false;
        // Trigger extraction and sync immediately in the background asynchronously
        this.processLocalEmbeddings(50, true).then(() => {
          this.syncEmbeddings(true).catch(e => console.warn('[AIService] Background syncEmbeddings for pHash failed:', e.message));
        }).catch(e => {
          console.error('[AIService] Background processLocalEmbeddings for pHash failed:', e);
        });
      }).catch(e => {
        this.isPHashClearedInMemory = false;
        console.error('[AIService] Failed to reset duplicate records in DB:', e);
      });
    } catch (e) {
      this.isPHashClearedInMemory = false;
      console.error('[AIService] Failed to rebuild pHash cache:', e);
      throw e;
    }
  }

  // Reset and force recalculate all CLIP vectors for semantic search
  async forceRebuildCLIP() {
    const db = AssetDBService.db;
    if (!db) return;
    try {
      console.log('[AIService] Resetting all CLIP embeddings cache in DB...');
      this.isCLIPClearedInMemory = true;
      this.vectorCount = 0;
      this.vectorIdToIndex.clear();
      // We don't need to reallocate the buffer, just resetting count is enough
      
      // Run the DB update in the background without awaiting it, so the UI is released instantly
      // We also optimize the query with "WHERE ... IS NOT NULL" to skip updating already NULL rows
      db.runAsync('UPDATE MediaAsset SET clipEmbedding = NULL, clipEmbeddingVersion = NULL WHERE clipEmbedding IS NOT NULL OR clipEmbeddingVersion IS NOT NULL').then(() => {
        console.log('[AIService] All CLIP embeddings cache reset in DB successfully.');
        this.isCLIPClearedInMemory = false;
        // Trigger extraction and sync immediately in the background asynchronously
        this.processLocalEmbeddings(50, true).then(() => {
          this.syncEmbeddings(true).catch(e => console.warn('[AIService] Background syncEmbeddings for CLIP failed:', e.message));
        }).catch(e => {
          console.error('[AIService] Background processLocalEmbeddings for CLIP failed:', e);
        });
      }).catch(e => {
        this.isCLIPClearedInMemory = false;
        console.error('[AIService] Failed to update clipEmbedding to NULL in DB:', e);
      });
    } catch (e) {
      this.isCLIPClearedInMemory = false;
      console.error('[AIService] Failed to rebuild CLIP cache:', e);
      throw e;
    }
  }

  // Reset and force recalculate all OCR text and blocks cache
  async forceRebuildOCR() {
    const db = AssetDBService.db;
    if (!db) return;
    try {
      console.log('[AIService] Resetting all OCR text and blocks cache in DB...');
      this.ocrCache.clear();
      
      // Run the DB updates in the background without awaiting them, so the UI is released instantly
      Promise.all([
        db.runAsync('UPDATE MediaAsset SET ocrText = NULL WHERE ocrText IS NOT NULL')
      ]).then(async () => {
        console.log('[AIService] ocrText cleared in DB. Cleaning metadata columns...');
        try {
          // Fetch all assets with non-empty metadata
          const rows = await db.getAllAsync('SELECT id, metadata FROM MediaAsset WHERE metadata IS NOT NULL AND metadata != ""');
          let updatedCount = 0;
          await db.withExclusiveTransactionAsync(async () => {
            const statement = await db.prepareAsync('UPDATE MediaAsset SET metadata = ? WHERE id = ?');
            try {
              for (const row of rows) {
                if (row.metadata) {
                  try {
                    const meta = JSON.parse(row.metadata);
                    let changed = false;
                    if ('mlkit.vision.text.blocks' in meta) {
                      delete meta['mlkit.vision.text.blocks'];
                      changed = true;
                    }
                    if ('ios.vision.text.bounding' in meta) {
                      delete meta['ios.vision.text.bounding'];
                      changed = true;
                    }
                    if ('ios.vision.text.content' in meta) {
                      delete meta['ios.vision.text.content'];
                      changed = true;
                    }
                    if (changed) {
                      statement.executeSync(JSON.stringify(meta), row.id);
                      updatedCount++;
                    }
                  } catch (e) {}
                }
              }
            } finally {
              await statement.finalizeAsync();
            }
          });
          console.log(`[AIService] Successfully cleaned metadata for ${updatedCount} assets.`);
        } catch (err) {
          console.error('[AIService] Failed to clean metadata OCR blocks:', err.message);
        }
        
        // Trigger extraction and sync immediately in the background asynchronously
        this.processLocalEmbeddings(50, true).then(() => {
          this.syncEmbeddings(true).catch(e => console.warn('[AIService] Background syncEmbeddings for OCR failed:', e.message));
        }).catch(e => {
          console.error('[AIService] Background processLocalEmbeddings for OCR failed:', e);
        });
      }).catch(e => {
        console.error('[AIService] Failed to reset ocrText in DB:', e);
      });
    } catch (e) {
      console.error('[AIService] Failed to rebuild OCR cache:', e);
      throw e;
    }
  }
}

export default new AIService();

// Define task globally so it fires in background mode
TaskManager.defineTask(BACKGROUND_AI_SYNC_TASK, async () => {
    console.log('[Background AI Sync Task] Starting background AI fetch...');
    
    // Do not run if already processing in foreground
    const AIServiceInstance = require('./AIService').default;
    if (AIServiceInstance.isSyncing || AIServiceInstance.isProcessing) {
        console.log('[Background AI Sync Task] AIService is currently syncing in foreground, skipping.');
        return BackgroundTask.BackgroundTaskResult.Success;
    }

    try {
        // Enforce idle check (WiFi + Charging) to protect user battery and data
        const isIdle = await AIServiceInstance.isIdleForAI();
        if (!isIdle) {
            console.log('[Background AI Sync Task] Device not on WiFi + Charging. Skipping background AI fetch.');
            return BackgroundTask.BackgroundTaskResult.Success;
        }

        // This background window previously only ever ran syncEmbeddings() (upload/download
        // metadata) — the user's own new local photos never got analyzed unless the app was
        // open in the foreground. Analyze local photos first, same order as the foreground flow.
        if (!(await isAiAllowed())) {
            console.log('[Background AI Sync Task] Local AI features disabled or Lite mode. Skipping local analysis.');
        } else {
            await AIServiceInstance.processLocalEmbeddings(30, true);
        }

        if (AIServiceInstance.isProcessing || AIServiceInstance.isSyncing) {
            console.log('[Background AI Sync Task] Face indexing is still running. Skipping remote sync.');
            return BackgroundTask.BackgroundTaskResult.Success;
        }

        const savedRemoteAI = await SecureStore.getItemAsync('lomorage_remote_ai_processing');
        if (savedRemoteAI === 'false') {
            console.log('[Background AI Sync Task] Remote AI processing disabled. Skipping remote sync.');
        } else {
            await AIServiceInstance.syncEmbeddings(true);
        }

        console.log('[Background AI Sync Task] Background AI fetch completed successfully.');
        return BackgroundTask.BackgroundTaskResult.NewData;
    } catch (error) {
        console.error('[Background AI Sync Task] Failed:', error);
        return BackgroundTask.BackgroundTaskResult.Failed;
    }
});
