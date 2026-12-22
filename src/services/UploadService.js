import * as FileSystem from 'expo-file-system/legacy';
import { Platform } from 'react-native';
import MediaService from './MediaService';
import AuthService from './AuthService';
import axios from 'axios';
import * as SecureStore from 'expo-secure-store';
import { sliceFileAsync, sliceFileRangeAsync } from '../../modules/expo-lomo-hasher';
import { resolveTakenTime } from '../utils/takenTime';

// Proxies in front of lomod can cap the request body: Cloudflare (demo.lomorage.com style
// tunnels) answers 413 to anything over 100 MiB, before a byte reaches lomod. Uploads to a
// server that has answered 413 are sent in pieces of at most this size, using lomod's
// resume protocol (POST the first piece, then PATCH the rest with the If-Match from HEAD).
export const CHUNK_SIZE = 90 * 1024 * 1024;
const MIN_CHUNK_SIZE = 8 * 1024 * 1024;
const CHUNKED_SERVERS_KEY = 'lomo_chunked_upload_servers';
// Times a piece is resent after a network error (each after a HEAD to realign with the server).
const PIECE_RETRIES = 2;

// lomod error bodies are {"id": "...", "text": "..."}
function parseErrorText(body) {
    try {
        return JSON.parse(body).text || '';
    } catch {
        return '';
    }
}

// Server answers that mean this server can never accept this file, so the asset is skipped and
// reported instead of retried forever (see AutoBackupManager._uploadSingle).
//
// Matched on the message text, NOT on the 400 status: lomod maps most of its errors to 400
// (lomod common/errors.go), transient ones among them -- "Fail to update", "API can only be
// visited internally", "Unknown Error". Treating every 400 as permanent would skip photos over a
// passing server-side failure; treating none as permanent is what let one AVIF file retry 3070
// times in 2h50m without a single upload getting through.
//
// The bar for a new entry is high, because being wrong here is silent: the photo is dropped from
// the backup for good and the user is told their computer refused it. An entry must describe the
// file and this server's capabilities only -- never the client's request, and never what happened
// to reach the wire. These were considered and deliberately left out:
//
//   "Empty asset" / "empty size"  lomod raises these when zero bytes arrived in THAT request
//                                 (common/asset/importer.go, and the stat after saving). A local
//                                 file briefly unreadable -- an iCloud placeholder, a file being
//                                 written -- gives a clean 400 now and a good upload next time.
//   "No create time"/"No timestamp"  validateAsset (handler/asset.go) decides this from the
//                                 createtime/modifiedtime QUERY PARAMS, which buildUploadUrl
//                                 derives from MediaAsset.exifTakenTime -- NULL until the EXIF
//                                 read fills it in. Same bytes, different request next time.
//   ...Originhash tag not found   gated server-side on the filesha param, which this client
//                                 never sends. Unreachable, so untestable.
//
// Those stay retryable and keep the circuit breaker's bound: noisy, but never silent loss. Giving
// them a bounded attempt count instead of endless retries is the follow-up worth doing.
export const PERMANENT_REJECT_TEXTS = [
    // ErrNotImplementedFormat: lomod has no handler for this extension, decided from the ext
    // query param before a byte is read (handler/asset.go saveAsset). True of the file and this
    // lomod build, whatever else is going on -- and the refusal behind the 2h50m stall (AVIF).
    'Not implemented',
];

// Statuses whose 4xx says something about the session or the request size, not about the file:
// a stale token, rate limiting and the duplicate/too-large answers all have their own handling.
const RETRYABLE_4XX = new Set([401, 403, 408, 409, 413, 429]);

export function isPermanentReject(status, errorText) {
    if (!(status >= 400 && status < 500)) return false;
    if (RETRYABLE_4XX.has(status)) return false;
    const text = errorText || '';
    // Re-hashed and re-queued by the caller instead.
    if (text.includes('different hash')) return false;
    return PERMANENT_REJECT_TEXTS.some(t => text.includes(t));
}

// Upload URL for one asset. createtime is the same taken time the phone's timeline and hash
// tree use (resolveTakenTime: OS date, else EXIF, else file time), so lomod files the photo under
// the date the phone shows and the two hash trees bucket it alike. It used to fall back to "now",
// which filed photos with no DATE_TAKEN under the upload day. storedExifTime is the EXIF time the
// library load already read (MediaAsset.exifTakenTime), so both use the very same value.
export function buildUploadUrl(serverUrl, hash, ext, info, storedExifTime = null) {
    const params = [`ext=${ext}`];
    const taken = resolveTakenTime(info, storedExifTime > 0 ? storedExifTime : null);
    if (taken) params.push(`createtime=${encodeURIComponent(new Date(taken).toISOString())}`);
    if (info.modificationTime > 0) {
        params.push(`modifiedtime=${encodeURIComponent(new Date(info.modificationTime).toISOString())}`);
    }
    // The name on the phone (IMG_1234.HEIC): lomod files the photo under a date+id name and
    // keeps this one to show and to name downloads. Older lomod ignores the parameter.
    if (info.filename) params.push(`origname=${encodeURIComponent(info.filename)}`);
    return `${serverUrl}/asset/${hash.toLowerCase()}?${params.join('&')}`;
}

// An upload URL as logged: without the file's own name (origname), which can carry a person's
// name or a document title and would otherwise end up in exported diagnostics.
export function loggableUploadUrl(url) {
    return String(url || '').replace(/([?&])origname=[^&#]*&?/, '$1').replace(/[?&]$/, '');
}

class UploadService {
    constructor() {
        this.activeTasks = new Map(); // assetId -> task
        this.activePromises = new Map(); // assetId -> promise
        this.cancelledTasks = new Set(); // assetId
        // (promise of) server URL -> piece size, loaded lazily from SecureStore. Never forgotten on
        // purpose: if the server later drops its limit, the cost is one extra HEAD and request per
        // piece, while forgetting it would bring back a wasted full-size attempt and 413 per file.
        this.chunkedServers = null;
        // instance fields so integration tests can use small pieces
        this.chunkSize = CHUNK_SIZE;
        this.minChunkSize = MIN_CHUNK_SIZE;
        this.pieceRetries = PIECE_RETRIES;
        // Each upload in pieces keeps a piece of up to chunkSize bytes in the cache, so only a few
        // run at once; the rest wait for a slot.
        this.maxPieceUploads = 2;
        this.pieceUploads = 0;
        this.pieceWaiters = [];
    }

    async _acquirePieceSlot() {
        while (this.pieceUploads >= this.maxPieceUploads) {
            await new Promise((resolve) => this.pieceWaiters.push(resolve));
        }
        this.pieceUploads++;
    }

    _releasePieceSlot() {
        this.pieceUploads--;
        const next = this.pieceWaiters.shift();
        if (next) next();
    }

    /**
     * After a request for a large body failed without an HTTP status, tells whether the server
     * received none of it -- which is what a proxy's 413 looks like on a stack that reports the
     * early rejection and closed connection as a network error instead of a response. (lomod
     * keeps whatever part of an interrupted upload reached it, so an ordinary dropped connection
     * leaves HEAD reporting more than receivedBefore.) Resolves to 'exists' if the upload in fact
     * completed, true if nothing arrived, false otherwise (including when HEAD itself fails).
     */
    async _nothingReachedServer(assetId, hash, receivedBefore) {
        if (this.cancelledTasks.has(assetId)) return false;
        let status;
        try {
            status = await this.checkUploadStatus(hash);
        } catch {
            return false;
        }
        if (status.exists) return 'exists';
        return (status.receivedBytes || 0) === receivedBefore;
    }

    _loadChunkedServers() {
        // one shared load, so concurrent uploads don't each read and later overwrite the map
        if (!this.chunkedServers) {
            this.chunkedServers = SecureStore.getItemAsync(CHUNKED_SERVERS_KEY)
                .then((json) => JSON.parse(json) || {})
                .catch(() => ({}));
        }
        return this.chunkedServers;
    }

    /** Piece size to use for serverUrl, or 0 if it has never rejected a request as too large. */
    async getChunkSize(serverUrl) {
        const servers = await this._loadChunkedServers();
        return servers[serverUrl] || 0;
    }

    async _rememberChunkSize(serverUrl, size) {
        const servers = await this._loadChunkedServers();
        if (servers[serverUrl] === size) return;
        servers[serverUrl] = size;
        console.log(`[UploadService] ${serverUrl} limits request size; uploading large files in ${size} byte pieces from now on.`);
        try {
            await SecureStore.setItemAsync(CHUNKED_SERVERS_KEY, JSON.stringify(servers));
        } catch (e) {
            console.warn('[UploadService] Failed to persist chunked upload setting:', e.message);
        }
    }

    _sessionType(serverUrl) {
        // iOS background URL sessions strictly require HTTPS, even with NSAllowsLocalNetworking.
        // Plain HTTP (LAN server) silently fails with Network Error.
        // We must fallback to FOREGROUND session on iOS for plain HTTP.
        const isHttps = serverUrl.toLowerCase().startsWith('https://');
        return Platform.OS === 'ios' && !isHttps
            ? (FileSystem.FileSystemSessionType?.FOREGROUND ?? 1)
            // eslint-disable-next-line import/namespace -- FileSystemUploadSessionType is an older expo-file-system export name kept as a fallback for SDK version differences
            : (FileSystem.FileSystemSessionType?.BACKGROUND ?? FileSystem.FileSystemUploadSessionType?.BACKGROUND ?? 0);
    }

    /** Sends fileUri as the whole request body; resolves to the native upload response. */
    async _send({ assetId, url, fileUri, method, token, headers = {}, onSent }) {
        const task = FileSystem.createUploadTask(
            url,
            fileUri,
            {
                httpMethod: method,
                headers: {
                    'Authorization': `token=${token}`,
                    'Content-Type': 'application/octet-stream',
                    ...headers,
                },
                sessionType: this._sessionType(url),
                uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
                mimeType: 'application/octet-stream',
            },
            (progress) => onSent && onSent(progress.totalBytesSent, progress.totalBytesExpectedToSend)
        );
        this.activeTasks.set(assetId, task);
        if (this.cancelledTasks.has(assetId)) {
            task.cancelAsync().catch(()=>{});
            throw new Error('Upload cancelled by user');
        }
        try {
            return await task.uploadAsync();
        } finally {
            this.activeTasks.delete(assetId);
        }
    }

    /**
     * Uploads uri in pieces of at most chunkSize bytes, starting at startOffset (with ifMatch
     * from HEAD when the server already holds part of the file). lomod answers every piece but
     * the last with 400 "different hash" and keeps the partial file; HEAD then reports its new
     * size. A piece that still gets 413 is retried at half the size. A piece that fails with a
     * network error is resent up to pieceRetries times, from wherever HEAD says the server is.
     * rememberAs: piece size to remember for serverUrl, but only once the server has shown it
     * keeps partial uploads (an old lomod without resume support must not be remembered).
     */
    async _chunkedUpload({ assetId, uri, hash, serverUrl, uploadUrl, token, fileSize, chunkSize, startOffset = 0, ifMatch = null, onProgress, rememberAs = 0 }) {
        const tempChunkDir = FileSystem.cacheDirectory + 'lomorage_chunks/';
        await FileSystem.makeDirectoryAsync(tempChunkDir, { intermediates: true }).catch(()=>{});
        const pieceUri = tempChunkDir + `piece_${String(assetId).replace(/[^a-zA-Z0-9]/g, '')}_${hash}.tmp`;

        await this._acquirePieceSlot();
        let offset = startOffset;
        let resumeConfirmed = startOffset > 0;
        let pendingSize = rememberAs;
        const confirmResume = async () => {
            resumeConfirmed = true;
            if (pendingSize) await this._rememberChunkSize(serverUrl, pendingSize);
            pendingSize = 0;
        };
        let retriesLeft = this.pieceRetries;
        try {
            while (offset < fileSize) {
                if (this.cancelledTasks.has(assetId)) throw new Error('Upload cancelled by user');
                const length = Math.min(chunkSize, fileSize - offset);
                const isLast = offset + length >= fileSize;
                const sliced = await sliceFileRangeAsync(uri, pieceUri, offset, length);
                if (sliced !== length) {
                    // The file changed since its size was read; sending a short piece would only
                    // fail later with "different hash" after uploading the rest.
                    throw new Error(`Local file changed during upload: read ${sliced} of ${length} bytes at offset ${offset}.`);
                }
                console.log(`[UploadService] Uploading bytes ${offset}-${offset + length} of ${fileSize} for ${hash}`);

                const pieceStart = offset;
                let response;
                try {
                    response = await this._send({
                        assetId, url: uploadUrl, fileUri: pieceUri, token,
                        method: offset === 0 ? 'POST' : 'PATCH',
                        headers: offset === 0 ? {} : { 'If-Match': ifMatch },
                        onSent: (sent) => onProgress && onProgress({
                            fraction: Math.min(1, (pieceStart + sent) / fileSize),
                            loaded: pieceStart + sent,
                            total: fileSize,
                        }),
                    });
                } catch (sendErr) {
                    if (retriesLeft <= 0 || this.cancelledTasks.has(assetId)) throw sendErr;
                    retriesLeft--;
                    // Realign with what the server actually has before resending.
                    let st;
                    try {
                        st = await this.checkUploadStatus(hash);
                    } catch {
                        throw sendErr;
                    }
                    if (st.exists) {
                        if (pendingSize) await confirmResume();
                        if (onProgress) onProgress({ fraction: 1, loaded: fileSize, total: fileSize });
                        return { success: true, hash, chunked: true };
                    }
                    if (st.resumable && st.ifMatch && st.receivedBytes > 0 && st.receivedBytes <= fileSize) {
                        if (st.receivedBytes > offset) await confirmResume();
                        offset = st.receivedBytes;
                        ifMatch = st.ifMatch;
                    } else if (!resumeConfirmed) {
                        offset = 0;
                        ifMatch = null;
                    } else {
                        throw sendErr; // server lost the partial file it had
                    }
                    console.log(`[UploadService] Piece at ${pieceStart} failed (${sendErr.message}); retrying from ${offset} (${retriesLeft} retries left).`);
                    continue;
                }

                if (response.status === 200 || response.status === 201 || response.status === 409) {
                    if (pendingSize) await confirmResume();
                    if (onProgress) onProgress({ fraction: 1, loaded: fileSize, total: fileSize });
                    return { success: true, hash, chunked: true };
                }
                if (response.status === 413) {
                    if (chunkSize <= this.minChunkSize) {
                        throw new Error(`Server rejects uploads even in ${chunkSize} byte pieces (HTTP 413).`);
                    }
                    chunkSize = Math.max(this.minChunkSize, Math.floor(chunkSize / 2));
                    if (resumeConfirmed) await this._rememberChunkSize(serverUrl, chunkSize);
                    else pendingSize = chunkSize;
                    continue;
                }
                const errorText = parseErrorText(response.body) || `Server returned ${response.status}`;
                if (response.status !== 400 || !errorText.includes('different hash') || isLast) {
                    const err = new Error(errorText);
                    err.isDifferentHash = errorText.includes('different hash');
                    err.httpStatus = response.status;
                    err.permanentReject = isPermanentReject(response.status, errorText);
                    throw err;
                }

                // Piece stored; ask the server where it stands before sending the next one.
                const status = await this.checkUploadStatus(hash);
                if (status.exists) return { success: true, hash, chunked: true };
                if (!status.resumable || !status.ifMatch || status.receivedBytes <= offset || status.receivedBytes > fileSize) {
                    if (!resumeConfirmed) {
                        const err = new Error(`The server can't take this ${fileSize} byte file: a proxy limits request size and this lomod does not keep partial uploads. Update lomod or connect on the local network.`);
                        err.resumeUnsupported = true;
                        throw err;
                    }
                    throw new Error(`Server did not keep the uploaded piece (has ${status.receivedBytes || 0} of ${fileSize} bytes).`);
                }
                await confirmResume();
                offset = status.receivedBytes;
                ifMatch = status.ifMatch;
                retriesLeft = this.pieceRetries;
            }
            throw new Error(`Upload of ${hash} ended without the server confirming it.`);
        } finally {
            await FileSystem.deleteAsync(pieceUri, { idempotent: true }).catch(()=>{});
            this._releasePieceSlot();
        }
    }

    cancelUpload(assetId) {
        console.log(`[UploadService] Cancelling upload task for ${assetId}...`);
        this.cancelledTasks.add(assetId);
        const task = this.activeTasks.get(assetId);
        if (task) {
            task.cancelAsync().catch(() => {});
        }
    }

    cancelAllUploads() {
        console.log('[UploadService] Cancelling all active upload tasks...');
        for (const [assetId, task] of this.activeTasks.entries()) {
            this.cancelledTasks.add(assetId);
            task.cancelAsync().catch(() => {});
        }
    }

    /**
     * Checks if an asset already exists on the server to avoid redundant uploads.
     * Lomorage returns:
     *   200/409 → fully uploaded
     *   206     → partially uploaded, Content-Range header tells us how many bytes received
     *   404     → not uploaded yet
     */
    async checkUploadStatus(hash) {
        const serverUrl = AuthService.getServerUrl();
        const token = AuthService.getToken();
        if (!serverUrl || !token || !hash) return { exists: false };

        try {
            console.log(`[UploadService] checkUploadStatus: HEAD ${serverUrl}/asset/${hash.toLowerCase()}`);
            const response = await axios.head(`${serverUrl}/asset/${hash.toLowerCase()}`, {
                headers: { 'Authorization': `token=${token}` },
                timeout: 60000, // 60s: for a partially uploaded asset the backend SHA1-hashes the partial file to report resume state, which can take > 5s for large videos on ARM NAS (a complete asset is just a DB lookup)
                skipAutoProbe: true
            });
            
            console.log(`[UploadService] checkUploadStatus: returned ${response.status}`);

            if (response.status === 200 || response.status === 409) {
                return { exists: true };
            }
            if (response.status === 206) {
                // Lomorage backend returns the partial size in the "If-Match" response header
                // Format: If-Match: size=12345, sha1=...
                let receivedBytes = 0;
                const ifMatch = response.headers['if-match'] || response.headers['If-Match'];
                
                if (ifMatch) {
                    const match = ifMatch.match(/size=(\d+)/i);
                    if (match) {
                        receivedBytes = parseInt(match[1], 10);
                        console.log(`[UploadService] 206 Partial: parsed receivedBytes=${receivedBytes} from If-Match header`);
                    } else {
                        console.warn(`[UploadService] 206 Partial: If-Match header exists but missing size: ${ifMatch}`);
                    }
                } else {
                    console.warn(`[UploadService] 206 Partial: Missing If-Match header in server response!`, response.headers);
                }
                
                return { exists: false, resumable: true, receivedBytes, ifMatch };
            }
            return { exists: false };
        } catch (error) {
            // 404 is expected if not uploaded yet
            console.log(`[UploadService] checkUploadStatus: error ${error.response?.status || error.message}`);
            if (error.response && error.response.status === 404) {
                return { exists: false };
            }
            // If it's a timeout (Network Error) or 500, we MUST throw!
            // Otherwise, we incorrectly assume the file doesn't exist and force a full upload!
            throw error;
        }
    }

    /**
     * Attempt a resumable (partial) upload.
     * Slices the remaining part of the file natively and uploads it in a single PATCH request.
     */
    async _resumeUpload({ assetId, uri, hash, uploadUrl, token, receivedBytes, ifMatch, fileSize, onProgress }) {
        this.cancelledTasks.delete(assetId);

        const tempChunkDir = FileSystem.cacheDirectory + 'lomorage_chunks/';
        await FileSystem.makeDirectoryAsync(tempChunkDir, { intermediates: true }).catch(()=>{});
        const tempSliceUri = tempChunkDir + `slice_${assetId}_${hash}.tmp`;

        try {
            console.log(`[UploadService] Slicing remaining bytes natively starting from ${receivedBytes}...`);
            await sliceFileAsync(uri, tempSliceUri, receivedBytes);

            console.log(`[UploadService] Initiating native PATCH upload of the remaining slice...`);
            const response = await this._send({
                assetId, url: uploadUrl, fileUri: tempSliceUri, token, method: 'PATCH',
                headers: { 'If-Match': ifMatch },
                onSent: (sent) => {
                    if (onProgress && fileSize > 0) {
                        const totalSent = receivedBytes + sent;
                        onProgress({
                            fraction: Math.min(1, totalSent / fileSize),
                            loaded: totalSent,
                            total: fileSize
                        });
                    }
                },
            });

            if (response.status === 200 || response.status === 201 || response.status === 409) {
                if (onProgress) onProgress({ fraction: 1, loaded: fileSize, total: fileSize });
                console.log(`[UploadService] Resumed upload completed for ${hash}`);
                return { success: true, hash, resumed: true };
            }
            if (response.status === 413) {
                return { tooLarge: true };
            }
            const errorText = parseErrorText(response.body);
            const err = new Error(errorText || `Server returned ${response.status} on partial upload patch.`);
            err.httpStatus = response.status;
            err.permanentReject = isPermanentReject(response.status, errorText);
            throw err;

        } finally {
            await FileSystem.deleteAsync(tempSliceUri, { idempotent: true }).catch(()=>{});
        }
    }

    async uploadAsset(asset, onProgress) {
        if (this.activePromises.has(asset.id)) {
            console.log(`[UploadService] Asset ${asset.id} is already uploading, returning existing promise.`);
            return this.activePromises.get(asset.id);
        }

        const uploadPromise = this._executeUpload(asset, onProgress);
        this.activePromises.set(asset.id, uploadPromise);
        try {
            return await uploadPromise;
        } finally {
            this.activePromises.delete(asset.id);
            this.activeTasks.delete(asset.id);
            this.cancelledTasks.delete(asset.id);
        }
    }

    async _executeUpload(asset, onProgress) {
        const serverUrl = AuthService.getServerUrl();
        const token = AuthService.getToken();
        
        if (!serverUrl || !token) {
            throw new Error('Server connection not established. Please log in again.');
        }

        let tempFileToClean = null;
        // 'read' until the bytes and hash are in hand, then 'server'. A failure while reading
        // says nothing about the network or the server: typically an original that lives only in
        // iCloud and can't be downloaded right now. AutoBackupManager sets those aside instead of
        // counting them towards the circuit breaker (see localReadFailed below).
        let stage = 'read';

        try {
            // 1. Get full asset info
            const info = await MediaService.getAssetInfo(asset.id, { shouldDownloadFromNetwork: true });
            if (!info) throw new Error('Could not read this item from the photo library (it may be stored only in iCloud).');
            // ALWAYS prioritize info.uri (content:// on Android) over localUri.
            // localUri is often an ephemeral cached transcode with a different hash.
            // Using content:// guarantees consistent hashes across app restarts!
            let uploadUri = info.uri || info.localUri;
            let isLivePhoto = false;
            let livePhotoBackup = null;

            if (Platform.OS === 'ios' && asset.uri && asset.uri.startsWith('ph://')) {
                isLivePhoto = await MediaService.isLivePhotoAsync(asset.uri);
                if (isLivePhoto) {
                    try {
                        console.log(`[UploadService] Asset ${asset.id} is a Live Photo. Preparing zip backup...`);
                        livePhotoBackup = await MediaService.prepareLivePhotoBackupAsync(asset.uri);
                    } catch (err) {
                        console.error('[UploadService] Live Photo zipping failed:', err);
                        throw err;
                    }
                }
            }

            if (livePhotoBackup) {
                uploadUri = livePhotoBackup.uri;
                tempFileToClean = uploadUri;
            } else if (Platform.OS === 'ios' && asset.uri && asset.uri.startsWith('ph://')) {
                // EXACT BYTES EXTRACTION:
                // info.localUri from Expo often points to a dynamically transcoded JPG on iOS 
                // which has a completely different hash than the original HEIC. 
                // Copying the ph:// URI directly extracts the exact original file bytes.
                uploadUri = `${FileSystem.cacheDirectory}${asset.id.replace(/[^a-zA-Z0-9]/g, '')}.raw`;
                // Before the copy: a copy that fails partway must be deleted, not reused next time.
                tempFileToClean = uploadUri;
                const tempInfo = await FileSystem.getInfoAsync(uploadUri);
                if (!tempInfo.exists) {
                    await FileSystem.copyAsync({ from: asset.uri, to: uploadUri });
                } else {
                    console.log(`[UploadService] Reusing existing exact bytes temp file for ${asset.id}`);
                }
                tempFileToClean = uploadUri;
            }

            if (!uploadUri) throw new Error('Could not resolve local file path.');
            const uri = MediaService.normalizeUri(uploadUri);

            // 2. Calculate SHA1 hash (required for Lomorage protocol)
            let hash = asset.hash;
            if (livePhotoBackup) {
                hash = livePhotoBackup.hash;
            }
            if (!hash) {
                hash = await MediaService.calculateHash(uri);
            }
            if (!hash) throw new Error('Failed to calculate file integrity hash.');

            // Save the hash for retry and comparison, but keep it pending until the
            // server confirms the asset. Marking it uploaded here can hide a failed
            // upload from the next background scan.
            try {
                const SyncService = require('./SyncService').default;
                await SyncService.loadLocalHashCache();
                SyncService.localHashCache[asset.id] = {
                    hash,
                    modificationTime: asset.modificationTime,
                    filename: info.filename || 'unknown',
                    uploaded: false
                };
                const AssetDBService = require('./AssetDBService').default;
                await AssetDBService.updateAssetHash(asset.id, hash, asset.modificationTime);
            } catch (cacheErr) {
                console.warn('[UploadService] Failed to save hash to cache:', cacheErr.message);
            }

            const markUploaded = async () => {
                try {
                    const SyncService = require('./SyncService').default;
                    const AssetDBService = require('./AssetDBService').default;
                    const cached = SyncService.localHashCache[asset.id] || {};
                    SyncService.localHashCache[asset.id] = {
                        ...cached,
                        hash,
                        modificationTime: asset.modificationTime,
                        filename: info.filename || cached.filename || 'unknown',
                        uploaded: true,
                        // Uploaded again after "Delete from Backup": backed up as usual from now on.
                        removedFromBackup: false
                    };
                    await AssetDBService.markAssetUploaded(asset.id, fileSizeBytes);
                } catch (cacheErr) {
                    console.warn('[UploadService] Failed to mark confirmed upload in cache:', cacheErr.message);
                }
            };

            // 3. Get accurate file size from disk (needed for Content-Range header)
            let fileSizeBytes = 0;
            try {
                const fileInfo = await FileSystem.getInfoAsync(uri, { size: true });
                if (fileInfo.exists && fileInfo.size) {
                    fileSizeBytes = fileInfo.size;
                }
            } catch(e) {}
            
            // On Android, content:// URIs sometimes return 0 size from getInfoAsync.
            // We MUST have the correct file size to do a safe resumable upload.
            if (fileSizeBytes === 0) {
                try {
                    const response = await fetch(uri);
                    const fullBlob = await response.blob();
                    if (fullBlob.size) fileSizeBytes = fullBlob.size;
                } catch(e) {}
            }

            stage = 'server';

            // 4. Check if already uploaded or partially uploaded (Server-side de-duplication)
            const status = await this.checkUploadStatus(hash);
            if (status.exists) {
                console.log(`[UploadService] Asset ${hash} already on server, skipping.`);
                await markUploaded();
                if (tempFileToClean) await FileSystem.deleteAsync(tempFileToClean, { idempotent: true }).catch(()=>{});
                return { success: true, duplicate: true, hash };
            }

            // 5. Construct Upload URL with metadata
            const ext = livePhotoBackup ? 'zip' : (info.filename || 'file.jpg').split('.').pop().toLowerCase();
            const storedExifTime = info.creationTime > 0
                ? null
                : await require('./AssetDBService').default.getExifTakenTime(asset.id).catch(() => null);
            const uploadUrl = buildUploadUrl(serverUrl, hash, ext, info, storedExifTime);

            const finish = async (result) => {
                if (result.success) await markUploaded();
                if (tempFileToClean) await FileSystem.deleteAsync(tempFileToClean, { idempotent: true }).catch(()=>{});
                return result;
            };
            const uploadInPieces = (chunkSize, startOffset = 0, ifMatch = null, rememberAs = 0) => {
                if (livePhotoBackup) {
                    // lomod parses a Live Photo zip as it arrives, so it can't take one in pieces
                    throw new Error(`This Live Photo (${fileSizeBytes} bytes) is larger than the current connection to the server accepts. Connect to the server's local network to back it up.`);
                }
                if (fileSizeBytes === 0) {
                    throw new Error('Cannot upload in pieces because exact local file size could not be determined.');
                }
                return this._chunkedUpload({
                    assetId: asset.id, uri, hash, serverUrl, uploadUrl, token, fileSize: fileSizeBytes,
                    chunkSize, startOffset, ifMatch, onProgress, rememberAs,
                });
            };
            // A server that rejected a large request before gets large files in pieces right away.
            const knownChunkSize = await this.getChunkSize(serverUrl);
            // After a 413: pieces no bigger than any size already learned for this server.
            const chunkSizeAfter413 = knownChunkSize > 0 ? Math.min(knownChunkSize, this.chunkSize) : this.chunkSize;

            // 6. Attempt resumable upload if server has partial data (skip for Live Photo zips since recreated zip bytes can differ)
            if (status.resumable && status.receivedBytes > 0 && status.ifMatch && !livePhotoBackup) {
                if (fileSizeBytes === 0) {
                    throw new Error('Cannot safely resume upload because exact local file size could not be determined. Aborting to prevent server data corruption.');
                }
                if (knownChunkSize > 0 && fileSizeBytes - status.receivedBytes > knownChunkSize) {
                    return finish({ ...(await uploadInPieces(knownChunkSize, status.receivedBytes, status.ifMatch)), resumed: true });
                }
                let resumeResult;
                try {
                    resumeResult = await this._resumeUpload({
                        assetId: asset.id, uri, hash, uploadUrl, token,
                        receivedBytes: status.receivedBytes,
                        ifMatch: status.ifMatch,
                        fileSize: fileSizeBytes,
                        onProgress,
                    });
                } catch (sendErr) {
                    // As for the full POST below: only a network error on a remainder too big for one piece.
                    if (sendErr.httpStatus || fileSizeBytes - status.receivedBytes <= chunkSizeAfter413) throw sendErr;
                    const nothing = await this._nothingReachedServer(asset.id, hash, status.receivedBytes);
                    if (nothing === 'exists') return finish({ success: true, hash, resumed: true });
                    if (!nothing) throw sendErr;
                    console.log(`[UploadService] PATCH of ${hash} failed (${sendErr.message}) with nothing stored, retrying in pieces.`);
                    return finish({ ...(await uploadInPieces(chunkSizeAfter413, status.receivedBytes, status.ifMatch)), resumed: true });
                }
                if (resumeResult.tooLarge) {
                    // this server already kept a partial upload, so it supports resume
                    await this._rememberChunkSize(serverUrl, chunkSizeAfter413);
                    return finish({ ...(await uploadInPieces(chunkSizeAfter413, status.receivedBytes, status.ifMatch)), resumed: true });
                }
                return finish(resumeResult);
            }

            if (knownChunkSize > 0 && fileSizeBytes > knownChunkSize) {
                console.log(`[UploadService] Uploading ${fileSizeBytes} bytes in pieces of ${knownChunkSize} to ${loggableUploadUrl(uploadUrl)}`);
                return finish(await uploadInPieces(knownChunkSize));
            }

            console.log(`[UploadService] Full upload to: ${loggableUploadUrl(uploadUrl)} (${fileSizeBytes} bytes)`);

            // 7. Full binary Upload using native session
            this.cancelledTasks.delete(asset.id);
            let response;
            try {
                response = await this._send({
                    assetId: asset.id, url: uploadUrl, fileUri: uri, token, method: 'POST',
                    onSent: (sent, expected) => {
                        if (onProgress) {
                            onProgress({
                                fraction: fileSizeBytes > 0 ? sent / fileSizeBytes : 0,
                                loaded: sent,
                                total: fileSizeBytes > 0 ? fileSizeBytes : expected
                            });
                        }
                    },
                });
            } catch (sendErr) {
                // Only a body too big for one piece can be a proxy rejection worth splitting up.
                // Not remembered as a limit: the same symptom can be an ordinary dropped connection.
                if (livePhotoBackup || fileSizeBytes <= chunkSizeAfter413) throw sendErr;
                const nothing = await this._nothingReachedServer(asset.id, hash, 0);
                if (nothing === 'exists') return finish({ success: true, hash });
                if (!nothing) throw sendErr;
                console.log(`[UploadService] POST of ${fileSizeBytes} bytes failed (${sendErr.message}) with nothing stored, retrying in pieces.`);
                return finish(await uploadInPieces(chunkSizeAfter413));
            }

            if (response.status === 413) {
                // A proxy (e.g. Cloudflare's 100 MiB limit) refused the whole file; lomod never saw it.
                console.log(`[UploadService] ${loggableUploadUrl(uploadUrl)} answered 413 for ${fileSizeBytes} bytes, retrying in pieces.`);
                // Remembered only once the first piece shows this lomod keeps partial uploads.
                return finish(await uploadInPieces(chunkSizeAfter413, 0, null, chunkSizeAfter413));
            }

            if (response.status === 200 || response.status === 201 || response.status === 409) {
                await markUploaded();
                console.log(`[UploadService] Full upload completed for ${hash} (HTTP ${response.status}).`);
                if (tempFileToClean) await FileSystem.deleteAsync(tempFileToClean, { idempotent: true }).catch(()=>{});
                return { success: true, hash };
            } else {
                const errorMsg = parseErrorText(response.body) || `Server returned ${response.status}`;
                // Server returns UNIQUE constraint when a concurrent upload already saved it
                const isDuplicate = errorMsg.includes('UNIQUE constraint failed');
                // Server returns 'different hash' when iOS re-encodes the file between
                // hashing and uploading (HEIC auto-conversion, EXIF rewrite, iCloud sync, etc.)
                const isDifferentHash = errorMsg.includes('different hash');
                if (isDuplicate) {
                    console.warn(`[UploadService] Concurrent duplicate detected for ${hash}, treating as success.`);
                    await markUploaded();
                    if (tempFileToClean) await FileSystem.deleteAsync(tempFileToClean, { idempotent: true }).catch(()=>{});
                    return { success: true, hash, duplicate: true };
                }
                const err = new Error(errorMsg);
                err.isDifferentHash = isDifferentHash;
                err.httpStatus = response.status;
                err.permanentReject = isPermanentReject(response.status, errorMsg);
                throw err;
            }
        } catch (error) {
            console.error('[UploadService] Upload failed:', error);
            if (stage === 'read' && error && typeof error === 'object') error.localReadFailed = true;
            // A failed upload used to leave its full-size copy (the .raw exact-bytes file or the
            // Live Photo zip) in the cache until the item eventually succeeded. Items that keep
            // failing -- iCloud-only originals -- left one copy each, on phones that are short of
            // space to begin with. So the copy goes when reading failed (it may be partial, and
            // would be reused as is) or the server refused the file for good. After a network or
            // server error it stays, so the retry resumes from it instead of copying the whole
            // original again (an iCloud download for offloaded ones); StorageService removes
            // copies left over after a day.
            if (tempFileToClean && (stage === 'read' || error?.permanentReject)) {
                await FileSystem.deleteAsync(tempFileToClean, { idempotent: true }).catch(()=>{});
            }
            throw error;
        }
    }
}

export default new UploadService();

