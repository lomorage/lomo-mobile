// The file to hand to the share sheet for a photo only on the server: a copy downloaded under the
// photo's own name (IMG_1234.HEIC) when known, since the receiving app shows and saves it under
// the file name. One folder per account and photo keeps the names apart (see shareCacheDir).
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import AuthService from './AuthService';
import { cachedShareFileName, downloadFileName, fileUriIn, shareCacheDir, shareTempRoot, safeFileName } from '../utils/fileName';
import { shortKey } from '../utils/shortKey';

// One-off copies (no known account) handed over longer ago than this are removed when a new one
// is made: by then the receiving app has long read them. A copy's age is the time stamp its
// folder is named with (<stamp>-<random>), set again when it is handed over, so a long download
// counts from its end, also after the app restarts.
const TEMP_COPY_MAX_AGE_MS = 60 * 60 * 1000;
// Folders of downloads still running, from any screen: never removed from under them.
const tempDirsInUse = new Set();
// Handover times of copies whose folder couldn't be renamed (this run only).
const tempDirsDone = new Map();

async function removeOldTempCopies() {
  const root = shareTempRoot(FileSystem.cacheDirectory);
  const names = await FileSystem.readDirectoryAsync(root).catch(() => []);
  const now = Date.now();
  for (const name of names) {
    const dir = `${root}${name}/`;
    if (tempDirsInUse.has(dir)) continue;
    const since = tempDirsDone.get(dir) ?? Number(String(name).split('-')[0]);
    if (Number.isFinite(since) && now - since < TEMP_COPY_MAX_AGE_MS) continue;
    await FileSystem.deleteAsync(`${root}${name}`, { idempotent: true }).catch(() => {});
    tempDirsDone.delete(dir);
  }
}

// Renames the copy's folder to the handover time; returns the file's URI in it.
async function restampTempCopy(tempDir, uri) {
  const root = shareTempRoot(FileSystem.cacheDirectory);
  const suffix = tempDir.slice(root.length, -1).split('-').slice(1).join('-');
  const restamped = `${root}${Date.now()}-${suffix}/`;
  if (restamped === tempDir) return uri;
  tempDirsInUse.add(restamped);
  try {
    await FileSystem.moveAsync({ from: tempDir.slice(0, -1), to: restamped.slice(0, -1) });
    return restamped + uri.slice(tempDir.length);
  } catch (e) {
    console.warn('[shareFile] Could not restamp a share copy:', e?.message);
    tempDirsDone.set(tempDir, Date.now());
    return uri;
  } finally {
    tempDirsInUse.delete(restamped);
  }
}

// Photos-library identifiers are not readable file URLs. Expo Sharing rejects a ph://
// URL even though expo-image can display it; Expo FileSystem's legacy copy supports it.
// Export the original bytes to a uniquely named sandbox cache file before presenting
// the share sheet, retaining the original extension and keeping the copy for the recipient.
async function prepareLocalPhotoShareFile(asset) {
  const session = AuthService.getSession();
  await removeOldTempCopies();
  const dir = shareCacheDir(FileSystem.cacheDirectory, null, 'local');
  const tempDir = dir.slice(0, -'local/'.length);
  const name = safeFileName(asset.filename || asset.originalName) || (asset.mediaType === 'video' ? 'video.mov' : 'photo.jpg');
  const uri = fileUriIn(dir, name);
  tempDirsInUse.add(tempDir);
  try {
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
    await FileSystem.copyAsync({ from: asset.uri, to: uri });
    if (AuthService.getSession() !== session) {
      await FileSystem.deleteAsync(tempDir, { idempotent: true }).catch(() => {});
      return null;
    }
    const handed = await restampTempCopy(tempDir, uri);
    return AuthService.getSession() === session ? handed : null;
  } catch (error) {
    // A failed or interrupted export must not leave a partial file to share later.
    await FileSystem.deleteAsync(tempDir, { idempotent: true }).catch(() => {});
    throw error;
  } finally {
    tempDirsInUse.delete(tempDir);
  }
}

// The detail screen uses this entry point for all media. Preserve the server's
// original-file download and existing file/content URIs on other platforms.
export async function shareAsset(asset) {
  if (!asset) return;
  let uri = asset.uri;
  if (asset.status === 'remote' && asset.hash) {
    uri = await prepareRemoteShareFile(asset);
  } else if (/^(ph|assets?-library):\/\//i.test(uri || '')) {
    uri = await prepareLocalPhotoShareFile(asset);
  }
  if (uri) await Sharing.shareAsync(uri);
}

// Returns the file's URI, or null when the user signed out or into another account while it
// downloaded: the old account's file (and name) must not reach the share sheet then.
export async function prepareRemoteShareFile(asset) {
  const session = AuthService.getSession();
  const remoteUrl = `${AuthService.getServerUrl()}/asset/${asset.hash}?token=${AuthService.getToken()}`;
  const accountId = AuthService.getAccountId();
  // Without a known account each share gets a one-off copy; old, unused ones are removed.
  if (!accountId) await removeOldTempCopies();
  const dir = shareCacheDir(FileSystem.cacheDirectory, accountId ? shortKey(accountId) : null, asset.hash);
  // The copy's own folder under the temp root (dir is <root>/<stamp>/<hash>/).
  const tempDir = accountId ? null : dir.slice(0, dir.length - `${asset.hash}/`.length);
  if (!tempDir) return downloadForShare(asset, dir, remoteUrl, session);
  tempDirsInUse.add(tempDir);
  try {
    const uri = await downloadForShare(asset, dir, remoteUrl, session);
    if (!uri) return uri;
    const handed = await restampTempCopy(tempDir, uri);
    // Checked again after the rename: the account may have changed while it ran.
    return AuthService.getSession() === session ? handed : null;
  } finally {
    tempDirsInUse.delete(tempDir);
  }
}

async function downloadForShare(asset, dir, remoteUrl, session) {
  const downloadPath = `${dir}.download`;

  let uri;
  const cached = (await FileSystem.readDirectoryAsync(dir).catch(() => []))
    .find(name => name !== '.download');
  if (cached) {
    // Saved before the app learned the photo's original name: same file, so rename it rather
    // than download it again.
    const wanted = cachedShareFileName(cached, asset);
    uri = fileUriIn(dir, cached);
    if (wanted !== cached) {
      const renamed = fileUriIn(dir, wanted);
      await FileSystem.moveAsync({ from: uri, to: renamed })
        .then(() => { uri = renamed; })
        .catch(() => {});
    }
  } else {
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
    const result = await FileSystem.downloadAsync(remoteUrl, downloadPath);
    if (result.status >= 400) {
      await FileSystem.deleteAsync(downloadPath, { idempotent: true }).catch(() => {});
      throw new Error(`The server could not send this photo (HTTP ${result.status}).`);
    }
    uri = fileUriIn(dir, downloadFileName(asset, result.headers));
    await FileSystem.moveAsync({ from: downloadPath, to: uri });
  }

  if (AuthService.getSession() !== session) return null;
  return uri;
}
