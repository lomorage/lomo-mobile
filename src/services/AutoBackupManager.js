import { DeviceEventEmitter, AppState, Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import * as TaskManager from 'expo-task-manager';
import * as BackgroundTask from 'expo-background-task';
import * as Network from 'expo-network';
import * as Battery from 'expo-battery';
import * as Location from 'expo-location';
import UploadService from './UploadService';
import GalleryStore from '../store/GalleryStore';
import TaskSchedulerService from './TaskSchedulerService';
import { startKeepAlive, stopKeepAlive } from '../../modules/expo-background-keepalive';
import FirstBackupService, { FIRST_BACKUP_CHANGED_EVENT } from './FirstBackupService';
import { logMetric, logSincePairedOnce } from '../utils/scaleMetrics';
import { setLastBackupAt } from './backupHistory';
import { logFirstBackupComplete } from './liteAnalytics';
import { createTranslator } from '../i18n/messages';
import { getPreferredLocale } from '../i18n/localePreference';

export const BACKGROUND_BACKUP_TASK = 'LOMO_BACKUP_TASK';
export const BACKGROUND_LOCATION_TASK = 'LOMO_LOCATION_TASK';

// Android's Doze/App Standby throttling means the WorkManager background task can go
// long stretches without a real chance to run (see LOMO_BACKUP_TASK). As a backstop, if
// the app gets backgrounded with items still pending, arm a plain OS-scheduled
// notification (AlarmManager-backed, not JobScheduler) that nudges the user to open the
// app and finish the sync themselves. Cancelled early if the queue empties or the app
// comes back to the foreground before it fires.
const STALE_BACKUP_REMINDER_ID = 'LOMO_BACKUP_STALE_REMINDER';
const STALE_BACKUP_REMINDER_DELAY_SECONDS = 8 * 60 * 60; // 8 hours

// How long an asset whose bytes couldn't be read from the photo library (e.g. an iCloud-only
// original that won't download) sits out before the backup tries it again.
export const UNREADABLE_RETRY_MS = 30 * 60 * 1000;

class AutoBackupManager {
    constructor({ backgroundTask = false } = {}) {
        this.isBackingUp = false;
        this.queue = [];
        this.currentIndex = 0;
        this.isPaused = false;
        this.pauseReason = null;   // human-readable reason shown in UI
        this.autoBackupEnabled = true;
        this.wifiOnlyBackup = true;
        this.chargingOnlyBackup = false;
        this.nightBackupOnly = false;
        this.iosBackgroundKeepAlive = false;
        this.firstBackupPending = false;
        this.consecutiveErrors = 0;
        this.retryCount = 0;       // for exponential backoff
        this.retryMessage = null;  // user-friendly retry message
        this._retryTimer = null;   // pending backoff timer
        this.activeAssetIds = new Set();
        this.activeUploads = {}; // Map of assetId -> progress (0.0 to 1.0)
        this.uploadStats = {}; // Map of assetId -> { startTime, totalBytes, speed }
        this.completedSessionCount = 0;
        this.rejectedSessionCount = 0;
        // Assets the server refused this session. The hash cache has no entry for an asset whose
        // hash row is missing, so the refusal also has to be kept here or the queue would offer
        // the asset again (and the refusal would cost the session its concurrency).
        this.rejectedIds = new Set();
        // Assets whose bytes couldn't be read from the photo library (UploadService
        // localReadFailed) -> when that happened. Typically originals kept only in iCloud that
        // can't be downloaded right now. They used to be counted as network errors: five in a
        // row tripped the circuit breaker, resume() rebuilt the queue in library order with the
        // same items first, and the backup retried them every 5s forever while nothing behind
        // them was ever uploaded. Now they sit out for UNREADABLE_RETRY_MS and everything else
        // keeps going.
        this.unreadableIds = new Map();

        if (!backgroundTask) {
          DeviceEventEmitter.addListener('settingsChanged', (settings) => {
            let reRegisterNeeded = false;
            if (settings.autoBackupEnabled !== undefined) {
                this.autoBackupEnabled = settings.autoBackupEnabled;
                reRegisterNeeded = true;
            }
            if (settings.wifiOnlyBackup !== undefined) {
                this.wifiOnlyBackup = settings.wifiOnlyBackup;
                reRegisterNeeded = true;
            }
            if (settings.chargingOnlyBackup !== undefined) {
                this.chargingOnlyBackup = settings.chargingOnlyBackup;
                reRegisterNeeded = true;
            }
            if (settings.nightBackupOnly !== undefined) {
                this.nightBackupOnly = settings.nightBackupOnly;
            }
            if (settings.iosBackgroundKeepAlive !== undefined) {
                this.iosBackgroundKeepAlive = settings.iosBackgroundKeepAlive;
            }
            if (!this.autoBackupEnabled) {
                this.pause();
                this.queue = [];
                this.emitState();
                this.unregisterBackgroundTask().catch(()=>{});
            } else {
                if (reRegisterNeeded) {
                    this.registerBackgroundTask().catch(()=>{});
                }
                if (!this.isBackingUp && !this.isPaused) {
                    this.syncQueueWithGallery();
                }
            }
            this.updateNotification();
          });

          DeviceEventEmitter.addListener(FIRST_BACKUP_CHANGED_EVENT, ({ pending }) => {
              this.firstBackupPending = pending === true;
          });

          // Plug-in auto-wake listener: Resume backup when charger connects
          try {
            Battery.addBatteryStateListener(({ batteryState }) => {
                const isCharging = 
                    batteryState === Battery.BatteryState.CHARGING || 
                    batteryState === Battery.BatteryState.FULL;
                if (this.chargingOnlyBackup && isCharging && this.isPaused) {
                    console.log('[AutoBackupManager] Power connected. Auto-resuming backup.');
                    this.resume();
                }
            });
          } catch (e) {
            console.warn('[AutoBackupManager] Failed to add battery state listener:', e);
          }

          // HomeScreen handles foreground queue syncing after the deep sync.
        }

    }

    async updateNotification() {
        const total = this.queue.length;
        const current = this.currentIndex + 1;

        if (!this.autoBackupEnabled || this.isPaused || total === 0) {
            // Dismiss Android sticky notification
            if (Platform.OS === 'android') {
                await Notifications.dismissAllNotificationsAsync().catch(() => {});
            }
            // Hide iOS in-app banner
            DeviceEventEmitter.emit('syncNotification', null);
            return;
        }

        // Throttle updates: only emit every 10 items or on final item
        if (current % 10 !== 1 && current !== total && this.isBackingUp) {
            return;
        }

        const message = `Backing up ${current} of ${total} photos...`;

        if (Platform.OS === 'android') {
            // Android: persistent system notification
            try {
                const locale = await getPreferredLocale();
                const t = createTranslator(locale);
                const { status } = await Notifications.getPermissionsAsync();
                if (status !== 'granted') {
                    await Notifications.requestPermissionsAsync();
                }
                await Notifications.setNotificationHandler({
                    handleNotification: async () => ({
                        shouldShowAlert: false,
                        shouldPlaySound: false,
                        shouldSetBadge: false,
                    }),
                });
                await Notifications.scheduleNotificationAsync({
                    identifier: 'LOMO_BACKUP_STATUS',
                    content: {
                        title: t('Lomorage Background Sync'),
                        body: t('Backing up {{current}} of {{total}} photos...', {
                            current: current.toLocaleString(locale),
                            total: total.toLocaleString(locale),
                        }),
                        android: {
                            sticky: true,
                            ongoing: true,
                            priority: 'low',
                            category: 'service',
                            color: '#007AFF',
                        },
                    },
                    trigger: null,
                });
            } catch (e) {
                console.error('[AutoBackupManager] Notification error:', e);
            }
        } else {
            // iOS: emit an in-app banner event — HomeScreen listens and shows a banner
            DeviceEventEmitter.emit('syncNotification', {
                message,
                current,
                total,
                isPaused: this.isPaused,
            });
        }
    }

    async scheduleStaleBackupReminder() {
        // Android-only: this is a backstop for LOMO_BACKUP_TASK's Doze/App Standby
        // throttling. iOS's own background fetch + the existing sync-complete notification
        // already cover this case there.
        if (Platform.OS !== 'android' || !this.autoBackupEnabled) return;
        try {
            // Only what the backup will actually try: refused files and photos deleted from the
            // backup by the user wait for nothing, so they must not keep the reminder going.
            const pendingCount = this._queueable(GalleryStore.getAssets()).length;
            if (pendingCount === 0) return;

            const { status } = await Notifications.getPermissionsAsync();
            if (status !== 'granted') return;
            const locale = await getPreferredLocale();
            const t = createTranslator(locale);

            // Re-scheduling under the same identifier replaces any previously armed reminder.
            await Notifications.scheduleNotificationAsync({
                identifier: STALE_BACKUP_REMINDER_ID,
                content: {
                    title: 'Lomorage',
                    body: t(pendingCount === 1
                        ? '{{count}} photo still waiting to back up. Open Lomorage to finish syncing.'
                        : '{{count}} photos still waiting to back up. Open Lomorage to finish syncing.',
                    { count: pendingCount.toLocaleString(locale) }),
                },
                trigger: {
                    type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
                    seconds: STALE_BACKUP_REMINDER_DELAY_SECONDS,
                    repeats: false,
                },
            });
        } catch (e) {
            console.warn('[AutoBackupManager] Failed to schedule stale backup reminder:', e);
        }
    }

    async cancelStaleBackupReminder() {
        if (Platform.OS !== 'android') return;
        try {
            await Notifications.cancelScheduledNotificationAsync(STALE_BACKUP_REMINDER_ID);
        } catch (e) {}
    }

    async registerBackgroundTask() {
        if (!this.autoBackupEnabled) return;
        try {
            console.log(`[AutoBackupManager] Registering background task. wifiOnly=${this.wifiOnlyBackup}, chargingOnly=${this.chargingOnlyBackup}`);
            await BackgroundTask.unregisterTaskAsync(BACKGROUND_BACKUP_TASK).catch(() => {});
            
            await BackgroundTask.registerTaskAsync(BACKGROUND_BACKUP_TASK, {
                minimumInterval: 15, // minutes (expo-background-task takes minutes, not seconds)
                stopOnTerminate: false,
                startOnBoot: true,
                wifiOnly: this.wifiOnlyBackup,
                chargingOnly: this.chargingOnlyBackup,
                useForegroundService: true,
            });
            console.log('[AutoBackupManager] Background task registered.');
            if (Platform.OS === 'ios') {
                await this.startLocationTracking();
            }
        } catch (e) {
            console.error('[AutoBackupManager] Failed to register background task:', e);
        }
    }

    async unregisterBackgroundTask() {
        try {
            await BackgroundTask.unregisterTaskAsync(BACKGROUND_BACKUP_TASK);
            console.log('[AutoBackupManager] Background task unregistered.');
            if (Platform.OS === 'ios') {
                await this.stopLocationTracking();
            }
        } catch (e) {
            console.error('[AutoBackupManager] Failed to unregister background task:', e);
        }
    }

    async startLocationTracking() {
        if (Platform.OS !== 'ios') return;
        if (!this.autoBackupEnabled) return;
        
        try {
            const isRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_LOCATION_TASK);
            if (!isRegistered) {
                const { status } = await Location.getBackgroundPermissionsAsync();
                if (status === 'granted') {
                    await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, {
                        accuracy: Location.Accuracy.Balanced,
                        distanceInterval: 200,
                        deferredUpdatesInterval: 5 * 60 * 1000,
                    });
                    console.log('[AutoBackupManager] Background location tracking started.');
                } else {
                    console.log('[AutoBackupManager] Background location permission not granted, skipping geofencing.');
                }
            }
        } catch (e) {
            console.error('[AutoBackupManager] Failed to start background location tracking:', e);
        }
    }

    async stopLocationTracking() {
        if (Platform.OS !== 'ios') return;
        try {
            const isRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_LOCATION_TASK);
            if (isRegistered) {
                await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
                console.log('[AutoBackupManager] Background location tracking stopped.');
            }
        } catch (e) {
            console.error('[AutoBackupManager] Failed to stop background location tracking:', e);
        }
    }

    async initSettings({ registerTask = true } = {}) {
        try {
            const savedAutoBackup = await SecureStore.getItemAsync('lomorage_auto_backup');
            if (savedAutoBackup !== null) this.autoBackupEnabled = savedAutoBackup === 'true';
            
            const savedWifiOnly = await SecureStore.getItemAsync('lomorage_wifi_only');
            if (savedWifiOnly !== null) this.wifiOnlyBackup = savedWifiOnly === 'true';

            const savedChargingOnly = await SecureStore.getItemAsync('lomorage_charging_only');
            if (savedChargingOnly !== null) this.chargingOnlyBackup = savedChargingOnly === 'true';

            const savedNightBackup = await SecureStore.getItemAsync('lomorage_night_backup');
            if (savedNightBackup !== null) this.nightBackupOnly = savedNightBackup === 'true';

            const savedIosKeepAlive = await SecureStore.getItemAsync('lomorage_ios_background_keep_alive');
            if (savedIosKeepAlive !== null) this.iosBackgroundKeepAlive = savedIosKeepAlive === 'true';

            this.firstBackupPending = await FirstBackupService.isPending();

            if (registerTask) {
                if (this.autoBackupEnabled) {
                    await this.registerBackgroundTask();
                } else {
                    await this.unregisterBackgroundTask();
                }
            }
        } catch(e) {
            console.error('[AutoBackupManager] initSettings failed:', e);
        }
    }

    /**
     * Whether the server already refused this asset for good (UploadService isPermanentReject),
     * which keeps it out of the queue. Read from the hash cache, the same row the 'uploaded'
     * flag comes from, so no query is needed on this synchronous path.
     */
    _isRejected(assetId) {
        try {
            const SyncService = require('./SyncService').default;
            return this.rejectedIds.has(assetId) || SyncService.localHashCache?.[assetId]?.uploadRejected === true;
        } catch {
            return this.rejectedIds.has(assetId);
        }
    }

    /**
     * Whether the user deleted this photo from the backup ("Delete from Backup"): it stays on the
     * phone and is uploaded again only by hand (AssetDBService removedFromBackup).
     */
    _isRemovedFromBackup(assetId) {
        try {
            const SyncService = require('./SyncService').default;
            return SyncService.localHashCache?.[assetId]?.removedFromBackup === true;
        } catch {
            return false;
        }
    }

    /** Whether this asset failed to read from the library recently and is sitting out. */
    _isSetAside(assetId) {
        const at = this.unreadableIds.get(assetId);
        if (at === undefined) return false;
        if (Date.now() - at < UNREADABLE_RETRY_MS) return true;
        this.unreadableIds.delete(assetId);
        return false;
    }

    /** How many assets are currently sitting out because they couldn't be read. */
    _setAsideCount() {
        let count = 0;
        for (const id of Array.from(this.unreadableIds.keys())) {
            if (this._isSetAside(id)) count++;
        }
        return count;
    }

    /**
     * Local assets the backup should still attempt: not yet uploaded, not refused, and not
     * sitting out after a failed read.
     */
    _queueable(assets) {
        return assets.filter(a => a.status === 'local' && !this._isRejected(a.id)
            && !this._isRemovedFromBackup(a.id) && !this._isSetAside(a.id));
    }

    // Called whenever the gallery is updated
    syncQueueWithGallery() {
        if (!this.autoBackupEnabled) return;

        const assets = GalleryStore.getAssets();
        // Only queue assets that are strictly 'local' and that the server hasn't refused
        const pendingAssets = this._queueable(assets);
        
        // Update queue, trying to preserve order if possible or just reset
        if (!this.isBackingUp) {
            this.queue = pendingAssets;
            this.currentIndex = 0;
            if (this.queue.length > 0 && !this.isPaused) {
                this.startBackup();
            }
        } else {
            // If already backing up, we might just append missing ones, 
            // but for simplicity we let the current run finish and it will re-evaluate.
            // Or we can dynamically update the queue length.
            const currentlyUploadingId = this.queue[this.currentIndex]?.id;
            this.queue = pendingAssets;
            // Find the new index of the currently uploading item to maintain sanity
            const newIndex = this.queue.findIndex(a => a.id === currentlyUploadingId);
            this.currentIndex = newIndex !== -1 ? newIndex : 0;
        }

        this.emitState();
    }

    async isWifiConnected() {
        try {
            const state = await Network.getNetworkStateAsync();
            return (
                state.isConnected &&
                state.type === Network.NetworkStateType.WIFI
            );
        } catch (e) {
            console.warn('[AutoBackupManager] Network check failed, assuming Wi-Fi:', e);
            return true; // Fail open: allow upload if we can't determine state
        }
    }

    async isDeviceCharging() {
        try {
            const batteryState = await Battery.getBatteryStateAsync();
            return (
                batteryState === Battery.BatteryState.CHARGING ||
                batteryState === Battery.BatteryState.FULL
            );
        } catch (e) {
            console.warn('[AutoBackupManager] Battery check failed, assuming charging:', e);
            return true; // Fail open
        }
    }

    isNightTime() {
        const hour = new Date().getHours();
        return hour >= 2 && hour < 5; // Between 2 AM and 5 AM
    }

    async startBackup() {
        if (this.isBackingUp || this.queue.length === 0 || this.isPaused) return;
        this.isBackingUp = true;
        this.completedSessionCount = 0;
        this.rejectedSessionCount = 0;
        this.sessionStartedAt = Date.now();
        this.sessionFirstUploadLogged = false;
        this.emitState();
        if (Platform.OS === 'ios') {
            try {
                this.firstBackupPending = (await FirstBackupService.isPending()) || this.firstBackupPending;
            } catch (error) {
                console.warn('[AutoBackupManager] Failed to refresh first-backup state:', error);
            }
        }
        // Give the initial library upload the best chance to continue through a brief
        // app switch. iOS still controls the final background execution window.
        if (this.iosBackgroundKeepAlive || this.firstBackupPending) {
            startKeepAlive();
        }

        let uploadConcurrency = 3;
        let adaptiveConcurrencyEnabled = true;
        try {
            const savedConfig = await SecureStore.getItemAsync('lomorage_upload_concurrency');
            if (savedConfig) uploadConcurrency = parseInt(savedConfig, 10);
            const savedAdaptive = await SecureStore.getItemAsync('lomorage_adaptive_concurrency');
            if (savedAdaptive !== null) adaptiveConcurrencyEnabled = (savedAdaptive === 'true');
        } catch (e) {}

        this.currentMaxConcurrency = uploadConcurrency;
        this.activeWeight = 0;
        let consecutiveSuccessCount = 0;

        return new Promise((resolve) => {
            const processNext = async () => {
                if (this.isPaused || this.currentIndex >= this.queue.length) {
                    if (this.activeWeight === 0) resolve();
                    return;
                }

                // Yield to UI to prevent scroll stuttering
                await TaskSchedulerService.waitUntilIdle();

                // The queue can be replaced or emptied while we yield (syncQueueWithGallery, or
                // the end of the session clearing it), so the bounds check above can be stale by
                // the time we read the index.
                if (this.isPaused || this.currentIndex >= this.queue.length) {
                    if (this.activeWeight === 0) resolve();
                    return;
                }

                const asset = this.queue[this.currentIndex];
                const isVideo = asset.mediaType === 'video';

                let weight = 1;
                if (adaptiveConcurrencyEnabled && isVideo) {
                    // Video requires the entire pool capacity
                    weight = this.currentMaxConcurrency;
                }
                
                // Prevent deadlocks if weight is somehow larger than max
                weight = Math.min(weight, this.currentMaxConcurrency);

                // Token Bucket Check: Not enough capacity
                if (this.activeWeight > 0 && this.activeWeight + weight > this.currentMaxConcurrency) {
                    return; 
                }

                // Reserve token and advance
                this.activeWeight += weight;
                this.currentIndex++;

                // Fire off upload asynchronously
                this._uploadSingle(asset).then((success) => {
                    if (success) {
                        consecutiveSuccessCount++;
                        // AIMD Slow Start: Recover concurrency after stable period
                        if (consecutiveSuccessCount >= 5 && this.currentMaxConcurrency < uploadConcurrency) {
                            this.currentMaxConcurrency++;
                            consecutiveSuccessCount = 0;
                            console.log(`[AutoBackup] Network stable. Recovering concurrency to ${this.currentMaxConcurrency}`);
                        }
                    } else if (!this.isPaused && adaptiveConcurrencyEnabled && this.currentMaxConcurrency > 1
                               && !this._isRejected(asset.id) && !this._isSetAside(asset.id)) {
                        // AIMD Multiplicative Decrease: Slash concurrency on error to protect backend.
                        // A file the server refused outright says nothing about the network, so it
                        // must not cost the whole session its concurrency.
                        this.currentMaxConcurrency = 1;
                        consecutiveSuccessCount = 0;
                        console.warn(`[AutoBackup] Error/Timeout detected! Slashing concurrency to 1 to protect backend.`);
                    }
                }).finally(() => {
                    this.activeWeight -= weight;
                    // Attempt to process next item, or resolve if done
                    processNext();
                });

                // Immediately try to dispatch another task if capacity allows
                processNext();
            };

            // Kick off the dispatcher
            processNext();
        }).then(() => {
            // Read before syncQueueWithGallery() below: restarting a session resets the count.
            const uploaded = this.completedSessionCount;
            this.isBackingUp = false;

            // If we finished the sequence but the gallery still has local items (added during backup), restart.
            const remaining = this._queueable(GalleryStore.getAssets());
            logMetric('backup_session', Date.now() - this.sessionStartedAt, {
                uploaded: this.completedSessionCount,
                queued: this.queue.length,
                paused: this.isPaused ? 1 : 0,
                remaining: remaining.length,
                // Refused by the server and skipped. Not part of `remaining`: nothing is waiting
                // to happen to them.
                rejected: this.rejectedSessionCount,
            });
            if (!this.isPaused && remaining.length === 0) {
                logSincePairedOnce('time_to_full_backup', { uploaded: this.completedSessionCount });
            }
            if (this.completedSessionCount > 0) setLastBackupAt();
            logFirstBackupComplete(uploaded).catch(() => {});
            if (remaining.length > 0 && !this.isPaused) {
                this.syncQueueWithGallery();
            } else if (!this.isPaused) {
                this.queue = [];
                this.currentIndex = 0;
                this.emitState();
            } else {
                // If paused, keep the queue intact so the banner correctly displays "Backup Paused"
                this.emitState();
            }
            // Refresh/dismiss the sticky notification using the final queue state
            // (must run after the queue is cleared above, otherwise the Android
            // notification is left stuck showing "backing up" forever).
            this.updateNotification();
            stopKeepAlive();
            if (uploaded > 0) return this._refreshRemoteTree();
        });
    }

    /**
     * Pull the server's asset tree after uploads so the new assets get their remote mirror
     * rows (and server IDs). Until then AIService can't upload features for them. Awaited by
     * startBackup so the background tasks finish it before iOS suspends them.
     */
    async _refreshRemoteTree() {
        try {
            const SyncService = require('./SyncService').default;
            await SyncService.fetchRemoteOverview();
        } catch (e) {
            console.warn('[AutoBackupManager] Failed to refresh remote tree after backup:', e.message);
        }
    }

    /**
     * Why the user's backup settings (Wi-Fi only, charging only, night only) forbid uploading
     * right now, or null when they allow it. No side effects: _uploadSingle pauses on a reason,
     * canUploadNow just reports it.
     */
    async _settingsBlockReason() {
        if (this.wifiOnlyBackup && !(await this.isWifiConnected())) {
            return 'Not connected to Wi-Fi';
        }
        if (this.chargingOnlyBackup && !(await this.isDeviceCharging())) {
            // iOS Optimization: If we are in the background (e.g., triggered by geofence),
            // bypass the charging requirement. iOS background networking handles power efficiently,
            // and there is no reliable "plugged-in" trigger to wake the app later.
            if (Platform.OS === 'ios' && AppState.currentState !== 'active') {
                console.log('[AutoBackupManager] iOS Optimization: Bypassing charging constraint to guarantee background backup.');
            } else {
                return 'Device is not charging';
            }
        }
        if (this.nightBackupOnly && !this.isNightTime()) {
            return 'Outside night backup window (2–5 AM)';
        }
        return null;
    }

    /**
     * Whether an upload outside the backup queue (e.g. restoring a file the server lost) may run
     * now: backup is on, not paused, and the settings allow it.
     */
    async canUploadNow() {
        if (!this.autoBackupEnabled || this.isPaused) return false;
        return (await this._settingsBlockReason()) === null;
    }

    async _uploadSingle(asset) {
        // Wi-Fi-only / charging-only / night-only enforcement: pause the backup until allowed
        const blockReason = await this._settingsBlockReason();
        if (blockReason) {
            console.log(`[AutoBackupManager] ${blockReason}. Pausing backup.`);
            this.pause(blockReason);
            return false;
        }

        // Designate this asset as the UI's representative asset if there isn't one
        if (!this.currentAssetId) {
            this.currentAssetId = asset.id;
            this.emitState();
        }

        try {
            // If the asset somehow became synced, skip it
            if (asset.status !== 'local') {
                return true;
            }

            this.activeAssetIds.add(asset.id);
            this.activeUploads[asset.id] = 0;
            this.uploadStats[asset.id] = { startTime: Date.now(), totalBytes: 0, speed: 0 };
            this.emitState();

            // Call UploadService and pass a progress callback
            const result = await UploadService.uploadAsset(asset, (progressData) => {
                const fraction = typeof progressData === 'object' ? progressData.fraction : progressData;
                this.activeUploads[asset.id] = fraction;
                
                const stats = this.uploadStats[asset.id];
                if (stats && typeof progressData === 'object') {
                    stats.totalBytes = progressData.total;
                    const elapsedSec = (Date.now() - stats.startTime) / 1000;
                    if (elapsedSec > 0.5) { // Calculate speed after 0.5 seconds for a stable estimate
                        stats.speed = progressData.loaded / elapsedSec;
                    }
                }
                
                DeviceEventEmitter.emit('backupProgress', {
                    progress: fraction,
                    activeUploads: { ...this.activeUploads },
                    uploadStats: { ...this.uploadStats }
                });
            });

            if (result.success) {
                // Update global state
                const updatedAsset = { ...asset, status: 'synced', hash: result.hash };
                const currentAssets = GalleryStore.getAssets();
                const newAssets = currentAssets.map(a => a.id === asset.id ? updatedAsset : a);
                GalleryStore.setAssets(newAssets);
                
                // Tell the UI this specific asset finished
                DeviceEventEmitter.emit('assetUpdated', updatedAsset);
                this.consecutiveErrors = 0; // Reset on success
                this.retryCount = 0; // an upload got through: the next breaker trip starts at 5s again
                this.unreadableIds.delete(asset.id);
                this.completedSessionCount++;
                if (!this.sessionFirstUploadLogged) {
                    this.sessionFirstUploadLogged = true;
                    logMetric('backup_session_first_upload', Date.now() - this.sessionStartedAt, { mediaType: asset.mediaType });
                    logSincePairedOnce('time_to_first_backup', { mediaType: asset.mediaType });
                }

                if (this.currentAssetId === asset.id) {
                    this.currentAssetId = null; // Let another active worker grab the spotlight
                }
                return true;
            } else {
                if (this.currentAssetId === asset.id) this.currentAssetId = null;
                return false;
            }
        } catch (error) {
            console.error(`[AutoBackup] Failed to backup asset ${asset.id}:`, error);
            if (this.currentAssetId === asset.id) this.currentAssetId = null;

            if (error.isDifferentHash) {
                console.log(`[AutoBackup] Invalidating hash cache for ${asset.id} due to different hash error. Will retry at end of queue.`);
                const SyncService = require('./SyncService').default;
                delete SyncService.localHashCache[asset.id];
                delete asset.hash;
                const AssetDBService = require('./AssetDBService').default;
                await AssetDBService.updateAssetHash(asset.id, null, null);
                
                // Push back to end of queue to retry later without blocking
                this.queue.push(asset);
                return false;
            }

            if (error.permanentReject) {
                // The server examined these bytes and will refuse them again (an extension lomod
                // has no handler for, a zero-byte file, no usable date). Record it and move on:
                // pushing it back on the queue retries it forever, and counting it towards the
                // circuit breaker stops the whole backup over one unusable file.
                console.warn(`[AutoBackup] Server refused ${asset.id} for good: ${error.message}. Skipping it.`);
                this.rejectedSessionCount++;
                this.rejectedIds.add(asset.id);
                try {
                    const AssetDBService = require('./AssetDBService').default;
                    await AssetDBService.markUploadRejected(asset.id, error.message);
                    // Keep the in-memory cache in step so this session stops offering it too,
                    // without waiting for the next library load.
                    const SyncService = require('./SyncService').default;
                    const cached = SyncService.localHashCache?.[asset.id];
                    if (cached) {
                        cached.uploadRejected = true;
                        cached.uploadRejectedReason = error.message;
                    }
                } catch (e) {
                    console.warn('[AutoBackup] Failed to record the refusal:', e.message);
                }
                this.emitState();
                return false;
            }

            if (error.localReadFailed && !this.isPaused) {
                // The phone couldn't hand over this item's bytes (iCloud-only original that won't
                // download, a file that vanished). Nothing went wrong with the network or the
                // server, so it neither counts towards the circuit breaker nor goes back on the
                // queue: it sits out for UNREADABLE_RETRY_MS and the rest of the backup carries on.
                // Checked after isPaused because pause() cancels uploads mid-read too.
                console.warn(`[AutoBackup] Could not read ${asset.id} from the library: ${error.message}. Setting it aside for now.`);
                this.unreadableIds.set(asset.id, Date.now());
                this.emitState();
                return false;
            }

            this.consecutiveErrors++;

            // Circuit Breaker: Only pause the ENTIRE system if we have 5 consecutive failures
            if (this.consecutiveErrors < 5) {
                console.warn(`[AutoBackup] Minor error encountered for ${asset.id}. Pushing to end of queue. System stays alive.`);
                // We add a tiny artificial delay before resolving so the tight loop doesn't spin too fast on instant errors
                await new Promise(r => setTimeout(r, 2000));
                this.queue.push(asset);
                return false;
            }

            // Circuit Breaker TRIPPED! Global Exponential Backoff
            this.retryCount++;
            const backoffDelays = [5000, 30000, 120000]; // 5s, 30s, then every 2min
            // Never locks: now that the backoff step survives each automatic resume, a lock after
            // the last step would stop backup for good after a few minutes of NAS reboot or Wi-Fi
            // drop, with nothing to restart it. It keeps trying every 2 minutes instead.
            {
                const delay = backoffDelays[Math.min(this.retryCount, backoffDelays.length) - 1];
                this.retryMessage = `Network error. Resuming in ${delay / 1000}s...`;
                console.log(`[AutoBackup] Circuit Breaker tripped! Backing off for ${delay}ms`);
                this.pause(this.retryMessage);
                this._retryTimer = setTimeout(() => {
                    this._retryTimer = null;
                    this.retryMessage = null;
                    // Reset consecutive errors so we have 5 more chances after waking up,
                    // but keep retryCount: resume() used to zero it, so every trip waited
                    // 5s again and the 30s / 2min steps were never reached.
                    this.consecutiveErrors = 0;
                    this.resume({ keepBackoff: true });
                }, delay);
            }
            return false;
        } finally {
            if (this.activeAssetIds.has(asset.id)) {
                this.activeAssetIds.delete(asset.id);
                delete this.activeUploads[asset.id];
                delete this.uploadStats[asset.id];
                this.emitState();
                
                DeviceEventEmitter.emit('backupProgress', {
                    progress: 1,
                    activeUploads: { ...this.activeUploads },
                    uploadStats: { ...this.uploadStats }
                });
            }
            this.emitState();
            this.updateNotification();
        }
    }

    pause(reason = 'Paused') {
        this.isPaused = true;
        this.pauseReason = reason;
        // Cancel any pending backoff timer
        if (this._retryTimer) {
            clearTimeout(this._retryTimer);
            this._retryTimer = null;
        }
        
        stopKeepAlive();

        // ABORT ALL currently uploading files immediately!
        try {
            const UploadService = require('./UploadService').default;
            for (const assetId of this.activeAssetIds) {
                UploadService.cancelUpload(assetId);
            }
        } catch (e) {
            console.warn('[AutoBackup] Failed to cancel current uploads:', e);
        }

        this.updateNotification();
        this.emitState();
    }

    /**
     * keepBackoff: set when the circuit breaker's own timer resumes, so the next trip waits for
     * the next, longer step. A resume from the user (or settings) starts the backoff over.
     */
    resume({ keepBackoff = false } = {}) {
        this.isPaused = false;
        this.pauseReason = null;
        this.consecutiveErrors = 0;
        if (!keepBackoff) {
            this.retryCount = 0;
            // The user asked to try again: give the set-aside items another go now.
            this.unreadableIds.clear();
        }
        this.retryMessage = null;
        // Re-evaluate queue and start
        this.syncQueueWithGallery();
        this.updateNotification();
    }

    /**
     * Offer the refused assets to the queue again -- for after the server is updated or the
     * reason is otherwise addressed. Nothing clears a refusal on its own: the whole point is that
     * resending the same bytes to the same server fails the same way.
     */
    async retryRejectedUploads() {
        let cleared = 0;
        try {
            const AssetDBService = require('./AssetDBService').default;
            cleared = await AssetDBService.clearUploadRejected();
            this.rejectedIds.clear();
            const SyncService = require('./SyncService').default;
            for (const entry of Object.values(SyncService.localHashCache || {})) {
                if (entry?.uploadRejected) {
                    entry.uploadRejected = false;
                    entry.uploadRejectedReason = null;
                }
            }
        } catch (e) {
            console.warn('[AutoBackup] Failed to clear refusals:', e.message);
            return 0;
        }
        this.rejectedSessionCount = 0;
        if (!this.isBackingUp && !this.isPaused) this.syncQueueWithGallery();
        else this.emitState();
        return cleared;
    }

    emitState() {
        const pending = Math.max(0, (this.queue.length - this.currentIndex) + this.activeAssetIds.size);
        const completed = this.completedSessionCount;
        if (pending === 0) {
            // Nothing left to nag about -- disarm any reminder scheduled from a previous backgrounding.
            this.cancelStaleBackupReminder().catch(() => {});
        }
        DeviceEventEmitter.emit('backupState', {
            isBackingUp: this.isBackingUp,
            isPaused: this.isPaused,
            pauseReason: this.pauseReason,    // P1 Fix: expose reason for UI
            retryCount: this.retryCount,       // expose for UI ("Retrying in Xs...")
            retryMessage: this.retryMessage,
            activeAssetIds: Array.from(this.activeAssetIds),
            activeUploads: { ...this.activeUploads },
            uploadStats: { ...this.uploadStats },
            pendingCount: pending,
            completedCount: completed,
            totalCount: completed + pending,
            // Couldn't be read from the photo library just now (e.g. iCloud-only); retried later.
            unreadableCount: this._setAsideCount(),
            currentAssetId: this.currentAssetId
        });
    }
}

// Global Task Definition
TaskManager.defineTask(BACKGROUND_BACKUP_TASK, async () => {
    console.log('[BackgroundTask] Checking for new assets in background...');

    // Guard: don't run if the foreground singleton is already actively uploading.
    // Running both concurrently causes UNIQUE constraint races on the server.
    const foregroundManager = require('./AutoBackupManager').default;
    if (foregroundManager && foregroundManager.isBackingUp) {
        console.log('[BackgroundTask] Foreground backup is active, skipping background task.');
        return BackgroundTask.BackgroundTaskResult.Success;
    }

    try {
        const manager = new AutoBackupManager({ backgroundTask: true });
        await manager.initSettings({ registerTask: false });
        
        if (!manager.autoBackupEnabled || manager.isPaused) {
            console.log('[BackgroundTask] Auto-backup disabled or paused, skipping.');
            return BackgroundTask.BackgroundTaskResult.Success;
        }

        // The Merkle tree is no longer needed for background backup discovery!
        // We solely rely on the local DB 'uploaded' status cached in localHashCache.

        const MediaService = require('./MediaService').default;
        let pending = [];
        let hasNextPage = true;
        let after = null;
        let pagesScanned = 0;
        const MAX_PAGES = 5; // Scan up to 500 recent items
        
        console.log('[BackgroundTask] Starting deep scan using DB cache...');
        const SyncService = require('./SyncService').default;
        // Load localHashCache so we can look up DB uploaded status instantly
        await SyncService.loadLocalHashCache();

        // Read excluded albums
        let excludedAlbums = [];
        try {
            const SecureStore = require('expo-secure-store');
            const savedExcluded = await SecureStore.getItemAsync('lomorage_excluded_albums');
            if (savedExcluded) excludedAlbums = JSON.parse(savedExcluded);
        } catch (e) {}
        
        const excludedSet = await MediaService.getExcludedAssetIds(excludedAlbums);

        while (hasNextPage && pagesScanned < MAX_PAGES) {
            const result = await MediaService.getAssets(100, after);
            const assets = result.assets || [];
            
            for (const asset of assets) {
                if (excludedSet.has(asset.id)) {
                    continue; // Skip excluded albums
                }
                const cached = SyncService.localHashCache[asset.id];
                if (this._isRejected(asset.id)) {
                    continue; // the server refused these bytes already; sending them again cannot help
                }
                if (this._isRemovedFromBackup(asset.id)) {
                    continue; // deleted from the backup by the user; uploaded again only by hand
                }
                // Using the DB-derived 'uploaded' flag directly!
                const isSynced = cached?.uploaded === true;
                if (!isSynced) {
                    // MediaLibrary assets do not carry the GalleryStore status field.
                    // _uploadSingle only accepts assets explicitly marked local.
                    pending.push({ ...asset, status: 'local' });
                }
            }
            
            // Heuristic: If an entire page of assets are all in the cache and synced, stop scanning
            // A refused asset counts as settled here too: nothing more is going to happen to it,
            // so it must not hold the scan open looking for work that will never run.
            const allSynced = assets.length > 0 && assets.every(a => {
                const row = SyncService.localHashCache[a.id];
                return row?.uploaded === true || this._isRejected(a.id) || this._isRemovedFromBackup(a.id);
            });
            if (allSynced) {
                console.log('[BackgroundTask] Found fully-synced boundary, stopping scan.');
                break;
            }
            
            after = result.endCursor;
            hasNextPage = result.hasNextPage;
            pagesScanned++;
        }
        
        if (pending.length > 0) {
            console.log(`[BackgroundTask] Found ${pending.length} pending assets. Starting background upload...`);
            manager.queue = pending;
            await manager.startBackup();
            const remainingCount = manager.isPaused
                ? Math.max(0, manager.queue.length - manager.currentIndex) + manager.activeAssetIds.size
                : 0;
            console.log(`[BackgroundTask] Upload run ended. requested=${pending.length}, uploaded=${manager.completedSessionCount}, remaining=${remainingCount}, paused=${manager.isPaused}${manager.pauseReason ? `, reason=${manager.pauseReason}` : ''}`);
            
            // Send iOS local notification upon background sync completion
            if (Platform.OS === 'ios') {
                try {
                    const syncedCount = manager.currentIndex;
                    if (syncedCount > 0) {
                        const { status } = await Notifications.getPermissionsAsync();
                        if (status === 'granted') {
                            const locale = await getPreferredLocale();
                            const t = createTranslator(locale);
                            await Notifications.scheduleNotificationAsync({
                                content: {
                                    title: t('Lomorage Sync Complete'),
                                    body: t(syncedCount === 1
                                        ? 'Successfully backed up {{count}} new photo in the background.'
                                        : 'Successfully backed up {{count}} new photos in the background.',
                                    { count: syncedCount.toLocaleString(locale) }),
                                    sound: true,
                                },
                                trigger: null,
                            });
                        }
                    }
                } catch (e) {
                    console.error('[BackgroundTask] iOS notification error:', e);
                }
            }
            // startBackup has already refreshed the remote tree on disk if anything was uploaded.
        } else {
            console.log('[BackgroundTask] No new assets found to upload.');
        }
        
        return BackgroundTask.BackgroundTaskResult.Success;
    } catch (error) {
        console.error('[BackgroundTask] Failed:', error);
        return BackgroundTask.BackgroundTaskResult.Failed;
    }
});


TaskManager.defineTask(BACKGROUND_LOCATION_TASK, async ({ data, error }) => {
    if (error) {
        console.error('[LocationTask] Background location error:', error);
        return;
    }
    if (data) {
        console.log('[LocationTask] Background location wake-up triggered.');
        const foregroundManager = require('./AutoBackupManager').default;
        if (foregroundManager?.isBackingUp) {
            console.log('[LocationTask] Foreground backup is active, skipping location task.');
            return;
        }
        const manager = new AutoBackupManager({ backgroundTask: true });
        await manager.initSettings({ registerTask: false });
        if (!manager || !manager.autoBackupEnabled || manager.isPaused) {
            return;
        }

        if (manager.wifiOnlyBackup) {
            const onWifi = await manager.isWifiConnected();
            if (!onWifi) return;
        }
        if (manager.chargingOnlyBackup) {
            const charging = await manager.isDeviceCharging();
            if (!charging) {
                if (Platform.OS === 'ios') {
                    console.log('[LocationTask] iOS Optimization: Proceeding despite not charging to guarantee background backup.');
                } else {
                    return;
                }
            }
        }
        if (manager.nightBackupOnly && !manager.isNightTime()) {
            return;
        }

        console.log('[LocationTask] Constraints met, starting background backup...');
        
        try {
            const MediaService = require('./MediaService').default;
            const SyncService = require('./SyncService').default;
            await SyncService.loadLocalHashCache();

            let pending = [];
            let hasNextPage = true;
            let after = null;
            let pagesScanned = 0;
            const MAX_PAGES = 5;

            let excludedAlbums = [];
            try {
                const SecureStore = require('expo-secure-store');
                const savedExcluded = await SecureStore.getItemAsync('lomorage_excluded_albums');
                if (savedExcluded) excludedAlbums = JSON.parse(savedExcluded);
            } catch (e) {}

            const excludedSet = await MediaService.getExcludedAssetIds(excludedAlbums);

            while (hasNextPage && pagesScanned < MAX_PAGES) {
                const result = await MediaService.getAssets(100, after);
                const assets = result.assets || [];
                
                for (const asset of assets) {
                    if (excludedSet.has(asset.id)) continue;
                    const cached = SyncService.localHashCache[asset.id];
                    if (cached?.uploaded !== true) {
                        pending.push({ ...asset, status: 'local' });
                    }
                }
                
                const allSynced = assets.length > 0 && assets.every(a => {
                    return SyncService.localHashCache[a.id]?.uploaded === true;
                });
                if (allSynced) break;
                
                after = result.endCursor;
                hasNextPage = result.hasNextPage;
                pagesScanned++;
            }

            if (pending.length > 0) {
                console.log(`[LocationTask] Found ${pending.length} pending assets. Starting background uploads...`);
                manager.queue = pending;
                await manager.startBackup();
                const remainingCount = manager.isPaused
                    ? Math.max(0, manager.queue.length - manager.currentIndex) + manager.activeAssetIds.size
                    : 0;
                console.log(`[LocationTask] Upload run ended. requested=${pending.length}, uploaded=${manager.completedSessionCount}, remaining=${remainingCount}, paused=${manager.isPaused}${manager.pauseReason ? `, reason=${manager.pauseReason}` : ''}`);
            } else {
                console.log('[LocationTask] Woke up successfully via geofencing, but no new assets found to upload.');
            }
        } catch (err) {
            console.error('[LocationTask] Failed during background sync:', err);
        }
    }
});

const autoBackupManagerInstance = new AutoBackupManager();

// Registered once here (module-level, bound to the one true singleton) rather than in the
// constructor: the background task below does `new AutoBackupManager()` on every run
// (see BACKGROUND_BACKUP_TASK), and a constructor-registered listener would re-subscribe
// -- and never unsubscribe -- on every one of those throwaway instances too.
AppState.addEventListener('change', (nextState) => {
    if (nextState === 'background') {
        autoBackupManagerInstance.scheduleStaleBackupReminder().catch(() => {});
    } else if (nextState === 'active') {
        autoBackupManagerInstance.cancelStaleBackupReminder().catch(() => {});
    }
});

export default autoBackupManagerInstance;
