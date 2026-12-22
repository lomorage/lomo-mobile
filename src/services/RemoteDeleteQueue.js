import { DeviceEventEmitter } from 'react-native';
import AssetDBService from './AssetDBService';
import AuthService from './AuthService';
import MediaService from './MediaService';
import SyncService from './SyncService';

// Deletes from the Lomorage backup, sent in the background.
//
// The server (a small NAS) takes 1-2 s to delete a photo, 10-15 s while it is busy with uploads,
// and the detail screen used to wait for it with nothing on screen. Now the photo goes at once:
// enqueue() records the delete and drops its server row (AssetDBService.addPendingRemoteDelete),
// and the delete is sent from here. Until the server confirms, sync leaves the photo out
// (SyncService._remoteRowsToKeep), so it does not come back with the next listing.
//  - deleted, or already gone from the server: done;
//  - refused (e.g. a file the server has open): the photo is put back by the next listing and
//    'remoteDeleteRefused' tells the user;
//  - no answer (offline, server down, signed out): kept and retried, also after a restart.
// Each account has its own queue: only the signed-in account's deletes are sent.

export const RETRY_DELAYS_MS = [15000, 30000, 60000, 120000, 300000, 600000];
const BATCH = 50;

class RemoteDeleteQueue {
  constructor() {
    this._running = null;
    this._again = false;
    this._timer = null;
    this._failures = 0;
  }

  // Resolves once the delete is recorded (fast: one local write), not when the server answers.
  async enqueue(hash) {
    const account = AuthService.getAccountId();
    if (!hash || !account) return false;
    await AssetDBService.init();
    const queued = await AssetDBService.addPendingRemoteDelete(hash, account);
    if (queued) {
      // The phone's copy, if any, is no longer backed up and auto-backup must leave it alone
      // (it reads this cache, which is reloaded from the database only on the next scan).
      const h = String(hash).toLowerCase();
      for (const entry of Object.values(SyncService.localHashCache || {})) {
        if (entry?.hash === h) {
          entry.uploaded = false;
          entry.removedFromBackup = true;
        }
      }
      this.flush();
    }
    return queued;
  }

  // Sends everything queued for the signed-in account. Safe to call any time; calls made while a
  // pass is running make it go round once more.
  flush() {
    if (this._running) {
      this._again = true;
      return this._running;
    }
    this._running = (async () => {
      try {
        do {
          this._again = false;
          await this._sendOnce();
        } while (this._again);
      } finally {
        this._running = null;
      }
    })();
    return this._running;
  }

  async _sendOnce() {
    const account = AuthService.getAccountId();
    if (!account || !AuthService.getServerUrl() || !AuthService.getToken()) return;
    await AssetDBService.init();
    const session = AuthService.getSession();
    const pending = (await AssetDBService.getPendingRemoteDeletes(account)).map(r => r.hash);
    for (let i = 0; i < pending.length; i += BATCH) {
      const batch = pending.slice(i, i + BATCH);
      let result;
      try {
        result = await MediaService.deleteRemoteAssets(batch.map(hash => ({ idOrHash: hash, isHash: true })));
      } catch (e) {
        console.warn(`[RemoteDeleteQueue] ${pending.length - i} deletes not sent, will retry:`, e?.message);
        this._scheduleRetry();
        return;
      }
      // An answer for a sign-in that has since ended is still the server's answer for that
      // account, which is the account the rows belong to.
      this._failures = 0;
      const refused = new Set(result.failed.map(id => String(id).toLowerCase()));
      await AssetDBService.removePendingRemoteDeletes(batch, account);
      for (const hash of batch) {
        if (!refused.has(hash)) SyncService.removeRemoteAsset(hash).catch(() => {});
      }
      if (refused.size > 0) {
        DeviceEventEmitter.emit('remoteDeleteRefused', { count: refused.size, reason: result.reasons?.[0] || '' });
        // Back from the server's listing (the tree still has them).
        if (AuthService.getSession() === session) SyncService.fetchRemoteOverview().catch(() => {});
      }
    }
    this._clearRetry();
  }

  _scheduleRetry() {
    if (this._timer) return;
    const delay = RETRY_DELAYS_MS[Math.min(this._failures, RETRY_DELAYS_MS.length - 1)];
    this._failures += 1;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, delay);
  }

  _clearRetry() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._failures = 0;
  }
}

export default new RemoteDeleteQueue();
