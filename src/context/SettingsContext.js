import React, { createContext, useState, useContext, useEffect } from 'react';
import * as SecureStore from 'expo-secure-store';
import { LITE_MODE_KEY } from '../services/liteMode';
import { isLiteApp } from '../services/appFlavor';
import { getProEntitlement } from '../services/proEntitlement';

// Lomorage Lite (com.wtao.lomo.lite): Lite mode is on until Pro is bought; no user switch.
const LITE_APP = isLiteApp();

// Required lazily, like AIService below: this pulls in native modules.
async function startModelDownload(liteMode) {
    // Lite mode never runs AI, so there is nothing to fetch the models for.
    if (liteMode) return;
    const ModelAssetService = require('../services/ModelAssetService').default;
    if (await ModelAssetService.isReady()) return;
    if (!(await ModelAssetService.isDownloadAllowedNow())) return;
    await ModelAssetService.ensureModels();
}

export const KEEP_SCREEN_ON_KEY = 'lomorage_keep_screen_on_charging';
const CACHE_FULL_SIZE_PHOTOS_KEY = 'lomorage_cache_full_size_photos';

const SettingsContext = createContext({});

export function SettingsProvider({ children }) {
    const [debugMode, setDebugMode] = useState(false);
    const [autoBackupEnabled, setAutoBackupEnabled] = useState(true);
    const [wifiOnlyBackup, setWifiOnlyBackup] = useState(true);
    const [chargingOnlyBackup, setChargingOnlyBackup] = useState(false);
    const [nightBackupOnly, setNightBackupOnly] = useState(false);
    const [adaptiveConcurrencyEnabled, setAdaptiveConcurrencyEnabled] = useState(true);
    const [hashConcurrency, setHashConcurrency] = useState(2);
    const [uploadConcurrency, setUploadConcurrency] = useState(3);
    const [excludedAlbums, setExcludedAlbums] = useState([]);
    const [remoteAIProcessingEnabled, setRemoteAIProcessingEnabled] = useState(true);
    const [searchThreshold, setSearchThreshold] = useState(0.25);
    const [aiWifiOnly, setAIWifiOnly] = useState(true);
    const [aiChargingOnly, setAIChargingOnly] = useState(true);
    const [aiEnabled, setAiEnabled] = useState(true);
    const [liteMode, setLiteMode] = useState(false);
    // Lite app only: whether the one-time Pro unlock is owned (proEntitlement.js).
    const [isPro, setIsPro] = useState(false);
    const [proLoaded, setProLoaded] = useState(false);
    const effectiveLiteMode = LITE_APP ? !isPro : liteMode;
    const [faceDryRun, setFaceDryRun] = useState(true);
    // True while an existing (pre-fix) install still needs the one-time
    // "face clustering is now on — index your library?" prompt answered.
    const [faceDryRunMigrationNeeded, setFaceDryRunMigrationNeeded] = useState(false);
    const [iosBackgroundKeepAlive, setIosBackgroundKeepAlive] = useState(false);
    // Off by default: a screen left on for hours is the user's call.
    const [keepScreenOnWhileCharging, setKeepScreenOnWhileCharging] = useState(false);
    const [cacheFullSizePhotos, setCacheFullSizePhotos] = useState(true);
    const [isLoading, setIsLoading] = useState(true);

    useEffect(() => {
        loadSettings();
    }, []);

    useEffect(() => {
        if (!LITE_APP) return undefined;
        const entitlement = getProEntitlement();
        setIsPro(entitlement.isPro);
        setProLoaded(entitlement.state.loaded);
        const unsubscribe = entitlement.subscribe((state) => {
            setIsPro(state.isPro);
            setProLoaded(state.loaded);
        });
        entitlement.init().catch(e => console.warn('[SettingsContext] billing init failed:', e?.message));
        return unsubscribe;
    }, []);

    // Lite app: buying Pro lifts Lite mode, so start the AI work the paid app's
    // "Lite mode off" switch would start.
    const wasPro = React.useRef(null);
    useEffect(() => {
        if (!LITE_APP || isLoading || !proLoaded) return;
        const before = wasPro.current;
        wasPro.current = isPro;
        if (before !== false || !isPro || !aiEnabled) return;
        const AIService = require('../services/AIService').default;
        startModelDownload(false).catch(e => console.warn('[SettingsContext] AI model download failed:', e.message));
        (async () => {
            await AIService.processLocalEmbeddings(30);
            await AIService.syncEmbeddings();
        })().catch(e => console.warn('[SettingsContext] AI sync failed:', e.message));
        if (remoteAIProcessingEnabled) AIService.registerBackgroundSync();
    }, [isPro, isLoading, proLoaded]);

    const loadSettings = async () => {
        try {
            const savedDebugMode = await SecureStore.getItemAsync('lomorage_debug_mode');
            if (savedDebugMode !== null) {
                setDebugMode(savedDebugMode === 'true');
            }
            const savedAutoBackup = await SecureStore.getItemAsync('lomorage_auto_backup');
            if (savedAutoBackup !== null) {
                setAutoBackupEnabled(savedAutoBackup === 'true');
            }
            const savedWifiOnly = await SecureStore.getItemAsync('lomorage_wifi_only');
            if (savedWifiOnly !== null) {
                setWifiOnlyBackup(savedWifiOnly === 'true');
            }
            const savedChargingOnly = await SecureStore.getItemAsync('lomorage_charging_only');
            if (savedChargingOnly !== null) {
                setChargingOnlyBackup(savedChargingOnly === 'true');
            }
            const savedNightBackup = await SecureStore.getItemAsync('lomorage_night_backup');
            if (savedNightBackup !== null) {
                setNightBackupOnly(savedNightBackup === 'true');
            }
            const savedAdaptive = await SecureStore.getItemAsync('lomorage_adaptive_concurrency');
            if (savedAdaptive !== null) {
                setAdaptiveConcurrencyEnabled(savedAdaptive === 'true');
            }
            const savedHashConcurrency = await SecureStore.getItemAsync('lomorage_hash_concurrency');
            if (savedHashConcurrency !== null) {
                setHashConcurrency(parseInt(savedHashConcurrency, 10));
            }
            const savedUploadConcurrency = await SecureStore.getItemAsync('lomorage_upload_concurrency');
            if (savedUploadConcurrency !== null) {
                setUploadConcurrency(parseInt(savedUploadConcurrency, 10));
            }
            const savedExcludedAlbums = await SecureStore.getItemAsync('lomorage_excluded_albums');
            if (savedExcludedAlbums !== null) {
                try {
                    const parsed = JSON.parse(savedExcludedAlbums);
                    // Settings calls .includes() on this every render; a non-array would crash it.
                    if (Array.isArray(parsed)) setExcludedAlbums(parsed);
                } catch (e) {
                    console.error('Failed to parse excluded albums:', e);
                }
            }
            const savedRemoteAI = await SecureStore.getItemAsync('lomorage_remote_ai_processing');
            if (savedRemoteAI !== null) {
                setRemoteAIProcessingEnabled(savedRemoteAI === 'true');
            } else {
                setRemoteAIProcessingEnabled(true);
            }
            const savedThreshold = await SecureStore.getItemAsync('lomorage_search_threshold');
            if (savedThreshold !== null) {
                setSearchThreshold(parseFloat(savedThreshold));
            }
            const savedAIWifi = await SecureStore.getItemAsync('lomorage_ai_wifi_only');
            if (savedAIWifi !== null) {
                setAIWifiOnly(savedAIWifi === 'true');
            }
            const savedAICharging = await SecureStore.getItemAsync('lomorage_ai_charging_only');
            if (savedAICharging !== null) {
                setAIChargingOnly(savedAICharging === 'true');
            }
            const savedAiEnabled = await SecureStore.getItemAsync('lomorage_ai_enabled');
            if (savedAiEnabled !== null) {
                setAiEnabled(savedAiEnabled === 'true');
            }
            setLiteMode((await SecureStore.getItemAsync(LITE_MODE_KEY)) === 'true');
            const savedFaceDryRun = await SecureStore.getItemAsync('lomorage_face_dry_run');
            if (savedFaceDryRun !== null) {
                setFaceDryRun(savedFaceDryRun === 'true');
            } else {
                // Face clustering ships for real on fresh installs (dry-run off).
                // Existing installs that never set the flag ran under the old
                // dry-run-by-default behavior — keep them in dry-run until the
                // one-time migration prompt is answered, instead of silently
                // flipping them to real writes.
                const migrated = await SecureStore.getItemAsync('lomorage_face_dry_run_migrated_v1');
                const deviceId = await SecureStore.getItemAsync('lomo_device_id');
                if (migrated === 'true' || !deviceId) {
                    setFaceDryRun(false);
                    // Remember this was a fresh install: login creates the device id, so on the
                    // next launch it would otherwise look like an old install and show new
                    // users the dry-run migration prompt.
                    await SecureStore.setItemAsync('lomorage_face_dry_run_migrated_v1', 'true');
                } else {
                    setFaceDryRun(true);
                    setFaceDryRunMigrationNeeded(true);
                }
            }
            const savedIosKeepAlive = await SecureStore.getItemAsync('lomorage_ios_background_keep_alive');
            if (savedIosKeepAlive !== null) {
                setIosBackgroundKeepAlive(savedIosKeepAlive === 'true');
            }
            setKeepScreenOnWhileCharging((await SecureStore.getItemAsync(KEEP_SCREEN_ON_KEY)) === 'true');
            setCacheFullSizePhotos((await SecureStore.getItemAsync(CACHE_FULL_SIZE_PHOTOS_KEY)) !== 'false');
        } catch (error) {
            console.error('Failed to load settings', error);
        } finally {
            setIsLoading(false);
        }
    };

    const toggleDebugMode = async () => {
        try {
            const newValue = !debugMode;
            await SecureStore.setItemAsync('lomorage_debug_mode', newValue.toString());
            setDebugMode(newValue);
        } catch (error) {
            console.error('Failed to save settings', error);
        }
    };

    const toggleAutoBackup = async () => {
        try {
            const newValue = !autoBackupEnabled;
            await SecureStore.setItemAsync('lomorage_auto_backup', newValue.toString());
            setAutoBackupEnabled(newValue);
            // Notify background manager immediately
            import('react-native').then(({ DeviceEventEmitter }) => {
                DeviceEventEmitter.emit('settingsChanged', { 
                    autoBackupEnabled: newValue, 
                    wifiOnlyBackup, 
                    chargingOnlyBackup, 
                    nightBackupOnly 
                });
            });
        } catch (error) {}
    };

    const toggleWifiOnly = async () => {
        try {
            const newValue = !wifiOnlyBackup;
            await SecureStore.setItemAsync('lomorage_wifi_only', newValue.toString());
            setWifiOnlyBackup(newValue);
            import('react-native').then(({ DeviceEventEmitter }) => {
                DeviceEventEmitter.emit('settingsChanged', { 
                    autoBackupEnabled, 
                    wifiOnlyBackup: newValue, 
                    chargingOnlyBackup, 
                    nightBackupOnly 
                });
            });
        } catch (error) {}
    };

    const toggleChargingOnly = async () => {
        try {
            const newValue = !chargingOnlyBackup;
            await SecureStore.setItemAsync('lomorage_charging_only', newValue.toString());
            setChargingOnlyBackup(newValue);
            import('react-native').then(({ DeviceEventEmitter }) => {
                DeviceEventEmitter.emit('settingsChanged', { 
                    autoBackupEnabled, 
                    wifiOnlyBackup, 
                    chargingOnlyBackup: newValue, 
                    nightBackupOnly 
                });
            });
        } catch (error) {}
    };

    const toggleNightBackup = async () => {
        try {
            const newValue = !nightBackupOnly;
            await SecureStore.setItemAsync('lomorage_night_backup', newValue.toString());
            setNightBackupOnly(newValue);
            import('react-native').then(({ DeviceEventEmitter }) => {
                DeviceEventEmitter.emit('settingsChanged', { 
                    autoBackupEnabled, 
                    wifiOnlyBackup, 
                    chargingOnlyBackup, 
                    nightBackupOnly: newValue 
                });
            });
        } catch (error) {}
    };

    const toggleAdaptiveConcurrency = async () => {
        try {
            const newValue = !adaptiveConcurrencyEnabled;
            await SecureStore.setItemAsync('lomorage_adaptive_concurrency', newValue.toString());
            setAdaptiveConcurrencyEnabled(newValue);
        } catch (error) {
            console.error('Failed to update adaptive concurrency setting', error);
        }
    };

    const updateHashConcurrency = async (val) => {
        try {
            await SecureStore.setItemAsync('lomorage_hash_concurrency', val.toString());
            setHashConcurrency(val);
        } catch (error) {}
    };

    const updateUploadConcurrency = async (value) => {
        try {
            await SecureStore.setItemAsync('lomorage_upload_concurrency', value.toString());
            setUploadConcurrency(value);
        } catch (error) {
            console.error('Failed to update upload concurrency setting', error);
        }
    };

    const toggleRemoteAIProcessing = async () => {
        try {
            const newValue = !remoteAIProcessingEnabled;
            await SecureStore.setItemAsync('lomorage_remote_ai_processing', newValue.toString());
            setRemoteAIProcessingEnabled(newValue);
            const AIService = require('../services/AIService').default;
            if (newValue && aiEnabled) {
                // Immediately start syncing remote embeddings
                AIService.syncEmbeddings(true).catch(e => console.warn('[SettingsContext] Remote AI sync failed:', e.message));
                AIService.registerBackgroundSync();
            } else {
                AIService.unregisterBackgroundSync();
            }
        } catch (error) {
            console.error('Failed to update remote AI processing setting', error);
        }
    };

    const toggleAIWifiOnly = async () => {
        try {
            const newValue = !aiWifiOnly;
            await SecureStore.setItemAsync('lomorage_ai_wifi_only', newValue.toString());
            setAIWifiOnly(newValue);
            if (aiEnabled) {
                const AIService = require('../services/AIService').default;
                (async () => {
                    await AIService.processLocalEmbeddings(30);
                    await AIService.syncEmbeddings();
                })().catch(e => console.warn('[SettingsContext] AI sync failed:', e.message));
            }
        } catch (error) {
            console.error('Failed to update AI Wi-Fi only setting', error);
        }
    };

    const toggleKeepScreenOnWhileCharging = async () => {
        try {
            const newValue = !keepScreenOnWhileCharging;
            await SecureStore.setItemAsync(KEEP_SCREEN_ON_KEY, newValue.toString());
            setKeepScreenOnWhileCharging(newValue);
        } catch (error) {
            console.error('Failed to update keep screen on setting', error);
        }
    };

    const toggleAIChargingOnly = async () => {
        try {
            const newValue = !aiChargingOnly;
            await SecureStore.setItemAsync('lomorage_ai_charging_only', newValue.toString());
            setAIChargingOnly(newValue);
            if (aiEnabled) {
                const AIService = require('../services/AIService').default;
                (async () => {
                    await AIService.processLocalEmbeddings(30);
                    await AIService.syncEmbeddings();
                })().catch(e => console.warn('[SettingsContext] AI sync failed:', e.message));
            }
        } catch (error) {
            console.error('Failed to update AI charging only setting', error);
        }
    };

    const toggleAIEnabled = async () => {
        try {
            const newValue = !aiEnabled;
            await SecureStore.setItemAsync('lomorage_ai_enabled', newValue.toString());
            setAiEnabled(newValue);
            const AIService = require('../services/AIService').default;
            if (newValue) {
                // The AI models aren't bundled; start fetching them now (on Wi-Fi when the
                // user asked for Wi-Fi only; otherwise the Settings row offers a manual button).
                startModelDownload(effectiveLiteMode).catch(e => console.warn('[SettingsContext] AI model download failed:', e.message));
                (async () => {
                    await AIService.processLocalEmbeddings(30);
                    await AIService.syncEmbeddings();
                })().catch(e => console.warn('[SettingsContext] AI sync failed:', e.message));
                if (remoteAIProcessingEnabled) {
                    AIService.registerBackgroundSync();
                }
            } else {
                AIService.unregisterBackgroundSync();
            }
        } catch (error) {
            console.error('Error saving AI enabled setting:', error);
        }
    };

    // Lite mode keeps the AI choice untouched and just stops AI work while it's on.
    const toggleLiteMode = async () => {
        if (LITE_APP) return; // Lite app: Lite mode follows the Pro purchase, not a switch.
        try {
            const newValue = !liteMode;
            await SecureStore.setItemAsync(LITE_MODE_KEY, newValue.toString());
            setLiteMode(newValue);
            const AIService = require('../services/AIService').default;
            if (newValue) {
                AIService.unregisterBackgroundSync();
            } else if (aiEnabled) {
                (async () => {
                    await AIService.processLocalEmbeddings(30);
                    await AIService.syncEmbeddings();
                })().catch(e => console.warn('[SettingsContext] AI sync failed:', e.message));
                if (remoteAIProcessingEnabled) {
                    AIService.registerBackgroundSync();
                }
            }
        } catch (error) {
            console.error('Error saving Lite mode setting:', error);
        }
    };

    const updateFaceDryRun = async (value) => {
        try {
            await SecureStore.setItemAsync('lomorage_face_dry_run', value.toString());
            setFaceDryRun(value);
            require('../services/AIService').default.faceDryRun = value;
        } catch (error) {
            console.error('Error saving Face Dry Run setting:', error);
        }
    };

    // One-time answer to the face-clustering migration prompt. enableRealMode
    // = true → turn the real feature on (dry-run off); false → keep the old
    // dry-run behavior. Either way the prompt never shows again.
    const resolveFaceDryRunMigration = async (enableRealMode) => {
        try {
            await SecureStore.setItemAsync('lomorage_face_dry_run', enableRealMode ? 'false' : 'true');
            await SecureStore.setItemAsync('lomorage_face_dry_run_migrated_v1', 'true');
            setFaceDryRun(!enableRealMode);
            require('../services/AIService').default.faceDryRun = !enableRealMode;
            setFaceDryRunMigrationNeeded(false);
        } catch (error) {
            console.error('Error saving Face Dry Run migration:', error);
        }
    };

    const updateIosBackgroundKeepAlive = async (value) => {
        try {
            await SecureStore.setItemAsync('lomorage_ios_background_keep_alive', value.toString());
            setIosBackgroundKeepAlive(value);
            import('react-native').then(({ DeviceEventEmitter }) => {
                DeviceEventEmitter.emit('settingsChanged', { 
                    iosBackgroundKeepAlive: value 
                });
            });
        } catch (error) {
            console.error('Failed to update iOS background keep-alive setting', error);
        }
    };

    const updateSearchThreshold = async (val) => {
        try {
            await SecureStore.setItemAsync('lomorage_search_threshold', val.toString());
            setSearchThreshold(val);
        } catch (error) {
            console.error('Failed to save search threshold', error);
        }
    };

    const replaceExcludedAlbums = async (ids) => {
        const next = [...new Set((ids || []).filter(Boolean))];
        try {
            await SecureStore.setItemAsync('lomorage_excluded_albums', JSON.stringify(next));
            setExcludedAlbums(next);
        } catch (error) {
            console.error('Failed to save excluded albums', error);
        }
    };

    const toggleAlbumExclusion = (albumId) => {
        const next = excludedAlbums.includes(albumId)
            ? excludedAlbums.filter(id => id !== albumId)
            : [...excludedAlbums, albumId];
        return replaceExcludedAlbums(next);
    };

    const updateCacheFullSizePhotos = async (enabled) => {
        await SecureStore.setItemAsync(CACHE_FULL_SIZE_PHOTOS_KEY, String(enabled));
        setCacheFullSizePhotos(enabled);
    };

    return (
        <SettingsContext.Provider value={{
            debugMode,
            toggleDebugMode,
            autoBackupEnabled,
            toggleAutoBackup,
            wifiOnlyBackup,
            toggleWifiOnly,
            chargingOnlyBackup,
            toggleChargingOnly,
            nightBackupOnly,
            toggleNightBackup,
            adaptiveConcurrencyEnabled,
            toggleAdaptiveConcurrency,
            hashConcurrency,
            updateHashConcurrency,
            uploadConcurrency,
            updateUploadConcurrency,
            excludedAlbums,
            toggleAlbumExclusion,
            replaceExcludedAlbums,
            remoteAIProcessingEnabled,
            toggleRemoteAIProcessing,
            searchThreshold,
            updateSearchThreshold,
            aiWifiOnly,
            toggleAIWifiOnly,
            aiChargingOnly,
            toggleAIChargingOnly,
            // Effective value: AI features are off while Lite mode is on.
            aiEnabled: aiEnabled && !effectiveLiteMode,
            toggleAIEnabled,
            liteMode: effectiveLiteMode,
            toggleLiteMode,
            // Lomorage Lite app (com.wtao.lomo.lite) and whether its Pro unlock is owned.
            isLiteApp: LITE_APP,
            isPro,
            faceDryRun,
            updateFaceDryRun,
            faceDryRunMigrationNeeded,
            resolveFaceDryRunMigration,
            iosBackgroundKeepAlive,
            updateIosBackgroundKeepAlive,
            keepScreenOnWhileCharging,
            toggleKeepScreenOnWhileCharging,
            cacheFullSizePhotos,
            updateCacheFullSizePhotos,
            isLoading
        }}>
            {children}
        </SettingsContext.Provider>
    );
}

export const useSettings = () => useContext(SettingsContext);
