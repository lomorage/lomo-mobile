import DirectionalIcon from '../components/DirectionalIcon';
import React, { useState, useEffect, useCallback, useRef, useMemo, memo } from 'react';
import { StyleSheet, View, Dimensions, TouchableOpacity, Text, ActivityIndicator, RefreshControl, DeviceEventEmitter, AppState, PanResponder, Animated, Modal, TextInput, ScrollView, Alert, Platform, Keyboard, Linking } from 'react-native';
import * as Haptics from 'expo-haptics';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { Image } from 'expo-image';
import { FlashList } from '@shopify/flash-list';
import { Cloud, CheckCircle, Smartphone, PlayCircle, PauseCircle, Settings as SettingsIcon, UploadCloud, X, MapPin, Heart, Search, ScanText, Clock, Calendar, WifiOff, Images as ImagesIcon, ChevronRight } from 'lucide-react-native';
import MediaService from '../services/MediaService';
import SyncService from '../services/SyncService';
import RemoteDeleteQueue from '../services/RemoteDeleteQueue';
import { keptMessage } from '../utils/remoteCleanup';
import OfflineCacheService from '../services/OfflineCacheService';
import StorageService from '../services/StorageService';
import AssetDBService from '../services/AssetDBService';
import AutoBackupManager from '../services/AutoBackupManager';
import AIService from '../services/AIService';
import FirstBackupService, { FIRST_BACKUP_CHANGED_EVENT } from '../services/FirstBackupService';
import { useSettings } from '../context/SettingsContext';
import useProGate from '../hooks/useProGate';
import { useLanguage } from '../i18n/LanguageContext';
import { SMART_TAGS } from '../i18n/searchTags';
import GalleryStore from '../store/GalleryStore';
import ThumbnailLoadTracker from '../services/ThumbnailLoadTracker';
import MetricsTracker from '../utils/MetricsTracker';
import { formatBytes, formatBytesLog, formatSpeed } from '../utils/formatters';
import { describeCounts, summarizeBackup } from '../utils/backupSummary';
import { logMetric, logSinceAppStartOnce } from '../utils/scaleMetrics';
import { isVideoExtension } from '../utils/mediaType';
import { isLivePhoto } from '../utils/livePhoto';
import { isNotFoundImageError } from '../utils/imageErrors';
import { useGatedImageUri } from '../hooks/useImageRetry';
import { describeAiStatus, describeBackupPause, freeSpaceBannerInfo, parseTimeTokenExtra, searchMatchLabel } from './homeScreenHelpers';
import * as SecureStore from 'expo-secure-store';
import * as LegacyFileSystem from 'expo-file-system/legacy';
import { pinyin } from 'pinyin-pro';

const { width } = Dimensions.get('window');
const COLUMN_COUNT = 3;
const ITEM_SIZE = width / COLUMN_COUNT;
const FIRST_BACKUP_KEEP_AWAKE_TAG = 'lomorage-first-backup';
// Longest a library load waits for EXIF taken dates before syncing anyway.
const EXIF_WAIT_MS = 3000;

// Grid thumbnails intentionally skip the memory cache. We tried gating this on
// Device.totalMemory (memory-disk above 4GB), but confirmed on a real 11.8GB-RAM
// device mid-sync that total installed RAM doesn't predict *available* RAM under
// real-world system pressure — the OS low-memory-killer still took the app down
// (logcat: "lowmemorykiller: Kill 'com.wtao.lomo' ... reason: low watermark is
// breached", other apps killed in the same window). Disk-only avoids that class
// of crash entirely; re-decoding on scroll-back is a cheaper trade than an OOM kill.
const GRID_IMAGE_CACHE_POLICY = 'disk';

const TIME_TAGS = [
    { label: 'Yesterday', query: 'yesterday', type: 'time' },
    { label: 'Last Week', query: 'last week', type: 'time' },
    { label: 'Last Month', query: 'last month', type: 'time' },
    { label: 'This Year', query: 'this year', type: 'time' },
    { label: 'Last Year', query: 'last year', type: 'time' }
];

const TAGS_BY_QUERY = new Map([...TIME_TAGS, ...SMART_TAGS].map(tag => [tag.query, tag.label]));

const LivePhotoIcon = ({ color = '#fff', size = 14 }) => {
    const innerSize = size * 0.45;
    const middleSize = size * 0.75;
    return (
        <View style={{ width: size, height: size, justifyContent: 'center', alignItems: 'center' }}>
            {/* Outer dashed concentric ring */}
            <View style={{
                position: 'absolute',
                width: size,
                height: size,
                borderRadius: size / 2,
                borderWidth: 1,
                borderColor: color,
                borderStyle: 'dashed',
                opacity: 0.8
            }} />
            {/* Middle solid ring */}
            <View style={{
                position: 'absolute',
                width: middleSize,
                height: middleSize,
                borderRadius: middleSize / 2,
                borderWidth: 1,
                borderColor: color,
                opacity: 0.9
            }} />
            {/* Center solid dot */}
            <View style={{
                width: innerSize,
                height: innerSize,
                borderRadius: innerSize / 2,
                backgroundColor: color
            }} />
        </View>
    );
};

const SwipeableBanner = ({ info, onPress, onDismiss, styles }) => {
    const { t, locale } = useLanguage();
    const items = describeCounts(info.photos, info.videos, t, locale);
    const size = info.bytes ? formatBytesLog(info.bytes, { decimals: 1 }) : null;
    const backedUp = info.count === 1
        ? t('{{items}} is backed up', { items })
        : t('{{items}} are backed up', { items });
    // One driver for every animation on `pan`: the drag below must run on JS (it reads gesture
    // state), and a value cannot be driven from JS and natively at once -- mixing them logged
    // "connectAnimatedNodes: Animated node ... does not exist" and could ANR.
    const pan = useRef(new Animated.ValueXY()).current;
    const panResponder = useRef(
        PanResponder.create({
            onMoveShouldSetPanResponder: (evt, gestureState) => {
                return Math.abs(gestureState.dx) > 20 && Math.abs(gestureState.dx) > Math.abs(gestureState.dy);
            },
            onPanResponderMove: Animated.event(
                [null, { dx: pan.x }],
                { useNativeDriver: false }
            ),
            onPanResponderRelease: (evt, gestureState) => {
                if (gestureState.dx > 100 || gestureState.dx < -100) {
                    Animated.timing(pan, {
                        toValue: { x: gestureState.dx > 0 ? width : -width, y: 0 },
                        duration: 200,
                        useNativeDriver: false
                    }).start(() => {
                        if (onDismiss) onDismiss();
                    });
                } else {
                    Animated.spring(pan, {
                        toValue: { x: 0, y: 0 },
                        useNativeDriver: false
                    }).start();
                }
            }
        })
    ).current;

    return (
        <View style={[styles.smartBannerContainer, { overflow: 'hidden' }]}>
            <Animated.View
                style={{ transform: [{ translateX: pan.x }] }}
                {...panResponder.panHandlers}
            >
                <TouchableOpacity 
                    style={styles.smartBanner}
                    onPress={onPress}
                    activeOpacity={0.9}
                >
                    <View style={styles.smartBannerContent}>
                        <Text style={styles.smartBannerTitle}>{t('Free Up Space')}</Text>
                        <Text style={styles.smartBannerText}>
                            {size
                                ? t('Phone storage is low. {{backedUp}} — free up {{size}}. Swipe to dismiss.', { backedUp, size })
                                : t('Phone storage is low. {{backedUp}}. Swipe to dismiss.', { backedUp })}
                        </Text>
                    </View>
                    <View style={styles.smartBannerButton}>
                        <Text style={styles.smartBannerButtonText}>{t('Clean')}</Text>
                    </View>
                </TouchableOpacity>
            </Animated.View>
        </View>
    );
};

// Shown once, ever, the first time local AI indexing is on — explains why it's
// fastest with the app open, then gets out of the way for good.
const AiIndexingTipBanner = ({ onDismiss, styles, t }) => (
    <View style={styles.smartBannerContainer}>
        <View style={styles.smartBanner}>
            <View style={styles.smartBannerContent}>
                <Text style={styles.smartBannerTitle}>{t('🧠 Making your photos searchable')}</Text>
                <Text style={styles.smartBannerText}>{t('This runs on your phone, so it\'s fastest while Lomorage is open. Feel free to keep browsing — just don\'t fully close the app.')}</Text>
            </View>
            <TouchableOpacity style={styles.smartBannerButton} onPress={onDismiss}>
                <Text style={styles.smartBannerButtonText}>{t('Got it')}</Text>
            </TouchableOpacity>
        </View>
    </View>
);

// Shown once, ever, on Android when auto-backup is on — Android's own battery/Doze
// throttling means background backup can go long stretches without running unless the
// user exempts the app from battery optimization. Points them straight at that toggle.
const BatteryOptimizationTipBanner = ({ onOpenSettings, onDismiss, styles, t }) => (
    <View style={styles.smartBannerContainer}>
        <View style={styles.smartBanner}>
            <View style={styles.smartBannerContent}>
                <Text style={styles.smartBannerTitle}>{t('🔋 Make background backup reliable')}</Text>
                <Text style={styles.smartBannerText}>{t('Android limits background apps by default. Set Lomorage\'s battery usage to "Unrestricted" so backup keeps running when the app isn\'t open.')}</Text>
            </View>
            <View style={{ flexDirection: 'row' }}>
                <TouchableOpacity style={[styles.smartBannerButton, { marginRight: 6 }]} onPress={onOpenSettings}>
                    <Text style={styles.smartBannerButtonText}>{t('Settings')}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.smartBannerButton} onPress={onDismiss}>
                    <Text style={styles.smartBannerButtonText}>{t('Not now')}</Text>
                </TouchableOpacity>
            </View>
        </View>
    </View>
);

const FirstBackupCard = ({ onOpen, styles, t }) => (
    <View style={styles.firstBackupCardContainer}>
        <View style={styles.firstBackupCard}>
            <Text style={styles.firstBackupEyebrow}>{t('YOUR FIRST BACKUP')}</Text>
            <Text style={styles.firstBackupCardTitle}>{t('Tonight: ① connect to Wi-Fi ② plug in your charger ③ keep Lomorage open.')}</Text>
            <Text style={styles.firstBackupCardText}>{t('Wake up fully backed up.')}</Text>
            <TouchableOpacity style={styles.firstBackupCardButton} onPress={onOpen}>
                <Text style={styles.firstBackupCardButtonText}>{t('View backup progress')}</Text>
            </TouchableOpacity>
        </View>
    </View>
);

const LimitedPhotoAccessBanner = ({ accessibleCount, onManage, styles }) => {
    const { t, locale } = useLanguage();
    const count = accessibleCount?.toLocaleString(locale);
    const visibleItems = count == null
        ? t('the photos and videos you selected')
        : accessibleCount === 1
            ? t('{{count}} selected item', { count })
            : t('{{count}} selected items', { count });

    return (
        <View style={styles.limitedAccessBannerContainer}>
            <View style={styles.limitedAccessBanner}>
                <View style={styles.smartBannerContent}>
                    <Text style={styles.limitedAccessBannerTitle}>{t('Some photos won\'t be backed up')}</Text>
                    <Text style={styles.limitedAccessBannerText}>
                        {t('Lomorage can only see {{selection}}. Only those will be backed up.', { selection: visibleItems })}
                    </Text>
                </View>
                <TouchableOpacity style={styles.limitedAccessBannerButton} onPress={onManage}>
                    <Text style={styles.limitedAccessBannerButtonText}>{t('Select More')}</Text>
                </TouchableOpacity>
            </View>
        </View>
    );
};

// On This Day cards build their preview URI once, from whatever server was active at
// loadAndSync() time. Unlike the main grid's RenderAsset, they had no way to recover if
// that turned out to be a slow/stale connection or a one-off failure -- mirrors
// RenderAsset's two retry paths: serverEpoch (server URL changed) and a backoff retry
// on any other load error (skipping 404s, which mean the server genuinely doesn't have
// this hash, so retrying would just repeat the same failure).
const OnThisDayTile = memo(function OnThisDayTile({ asset, index, navigation, serverEpoch, safeUri, styles }) {
    const { t, locale } = useLanguage();
    const retryCountRef = useRef(0);
    const retryTimeoutRef = useRef(null);
    const [retryTick, setRetryTick] = useState(0);
    useEffect(() => {
        retryCountRef.current = 0;
        setRetryTick(0);
        if (retryTimeoutRef.current) clearTimeout(retryTimeoutRef.current);
    }, [asset.id]);
    useEffect(() => () => {
        if (retryTimeoutRef.current) clearTimeout(retryTimeoutRef.current);
    }, []);

    const date = new Date(asset.creationTime);
    const yearsAgo = new Date().getFullYear() - date.getFullYear();

    let thumbnailUri = safeUri(asset.uri, asset.mediaType);
    if (thumbnailUri && (retryTick > 0 || serverEpoch > 0)) {
        thumbnailUri += `${thumbnailUri.includes('?') ? '&' : '?'}_r=${serverEpoch}.${retryTick}`;
    }
    const { gatedUri: gatedThumbnailUri, release: releaseImageGate } = useGatedImageUri(thumbnailUri);

    return (
        <TouchableOpacity
            style={styles.onThisDayCard}
            onPress={() => navigation.navigate('AssetDetail', { initialIndex: index, source: 'onThisDay' })}
        >
            <Image
                source={{ uri: gatedThumbnailUri }}
                style={styles.onThisDayImage}
                onLoad={releaseImageGate}
                onError={(e) => {
                    releaseImageGate();
                    if (retryCountRef.current < 3 && !isNotFoundImageError(e.error)) {
                        const attempt = retryCountRef.current + 1;
                        retryCountRef.current = attempt;
                        // See useImageRetry.js's onError for why this is 10s/20s/30s and not
                        // a short backoff -- must outlast this NAS's real response time or the
                        // retry duplicates load on a request that's still in flight server-side.
                        const backoffMs = [10000, 20000, 30000][attempt - 1];
                        retryTimeoutRef.current = setTimeout(() => {
                            setRetryTick(t => t + 1);
                        }, backoffMs);
                    }
                }}
            />
            <View style={styles.onThisDayOverlay}>
                <Text style={styles.onThisDayText}>
                    {t(yearsAgo === 1 ? '{{years}} year ago' : '{{years}} years ago', { years: yearsAgo.toLocaleString(locale) })}
                </Text>
            </View>
        </TouchableOpacity>
    );
});

// On This Day items from AssetDBService.getOnThisDayAssets rows. Only already-synced memories: a
// local (isLocal=1) row may not have its hash computed yet, which used to build a broken
// "/preview/null" URL and render as a blank tile.
function onThisDayItems(rows) {
    return rows
        .filter(asset => asset.isLocal === 0 && asset.hash)
        .map(asset => ({
            id: asset.id,
            hash: asset.hash,
            uri: MediaService.getPreviewUrl(asset.hash, asset.mediaType),
            status: 'remote',
            creationTime: asset.createTime || 0,
            mediaType: asset.mediaType || (isVideoExtension(asset.filename) ? 'video' : 'photo'),
            filename: asset.filename || '',
            originalName: asset.originalName || null
        }));
}

export default function HomeScreen({ navigation, route }) {
    const { t, locale } = useLanguage();
    const [assets, setAssets] = useState([]);
    const [onThisDayAssets, setOnThisDayAssets] = useState([]);
    const [syncing, setSyncing] = useState(false);
    // Shown only if checking the library takes long enough that a bare spinner would look stuck.
    const [showScanHint, setShowScanHint] = useState(false);
    const scanHintTimer = useRef(null);
    const [backupState, setBackupState] = useState({ isBackingUp: false, pendingCount: 0, totalCount: 0, currentAssetId: null });
    const [backupProgress, setBackupProgress] = useState(0);
    const [activeUploads, setActiveUploads] = useState({});
    const [uploadStats, setUploadStats] = useState({});
    const [isBottomSheetVisible, setBottomSheetVisible] = useState(false);
    const [firstBackupPending, setFirstBackupPending] = useState(false);
    const [firstBackupProgressVisible, setFirstBackupProgressVisible] = useState(false);
    const [firstBackupScanResult, setFirstBackupScanResult] = useState(null);
    const [freeUpSpaceInfo, setFreeUpSpaceInfo] = useState({ visible: false, count: 0, loading: false });
    const [error, setError] = useState(null);
    const [permissionStatus, setPermissionStatus] = useState('granted');
    const [hasLimitedPhotoAccess, setHasLimitedPhotoAccess] = useState(false);
    const [limitedAccessCount, setLimitedAccessCount] = useState(null);
    const [loading, setLoading] = useState(true);

    const [isSearching, setIsSearching] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState([]);
    const [isSearchLoading, setIsSearchLoading] = useState(false);
    const [searchTokens, setSearchTokens] = useState([]);
    const [suggestions, setSuggestions] = useState([]);
    const [suggestionTrigger, setSuggestionTrigger] = useState(0);
    const [headerHeight, setHeaderHeight] = useState(110);
    const [aiStatus, setAiStatus] = useState(null);
    const aiPillOpacity = useRef(new Animated.Value(0)).current;
    const aiPillTimer = useRef(null);
    // Bumped whenever AuthService switches local/remote server URLs, so already-rendered
    // remote thumbnails (which read getServerUrl() once at render time) know to retry.
    const [serverEpoch, setServerEpoch] = useState(0);
    
    const { debugMode, excludedAlbums, aiEnabled, autoBackupEnabled, liteMode } = useSettings();
    const proGate = useProGate(navigation);
    const [showAiTip, setShowAiTip] = useState(false);
    const [showBatteryTip, setShowBatteryTip] = useState(false);
    const [debugLogs, setDebugLogs] = useState([]);
    const firstBackupStarted = useRef(false);
    const firstBackupProgressOpened = useRef(false);
    const firstBackupCompleting = useRef(false);

    useEffect(() => {
        let active = true;
        FirstBackupService.isPending().then((pending) => {
            if (active) setFirstBackupPending(pending);
        }).catch((error) => {
            console.warn('[HomeScreen] Failed to load first-backup state:', error);
        });

        const subscription = DeviceEventEmitter.addListener(FIRST_BACKUP_CHANGED_EVENT, ({ pending }) => {
            if (active) setFirstBackupPending(pending === true);
        });
        return () => {
            active = false;
            subscription.remove();
        };
    }, []);

    useEffect(() => {
        if (!firstBackupPending) return;

        if (backupState.totalCount > 0 && (backupState.isBackingUp || backupState.pendingCount > 0)) {
            firstBackupStarted.current = true;
        }

        if (backupState.isBackingUp && !firstBackupProgressOpened.current) {
            firstBackupProgressOpened.current = true;
            setFirstBackupProgressVisible(true);
        }

        const firstBackupFinished = firstBackupScanResult !== null &&
            firstBackupStarted.current &&
            backupState.totalCount > 0 &&
            backupState.pendingCount === 0 &&
            !backupState.isBackingUp &&
            !backupState.isPaused;
        const noUploadsNeeded = firstBackupScanResult === true &&
            backupState.pendingCount === 0 &&
            !backupState.isBackingUp &&
            !backupState.isPaused;

        if ((firstBackupFinished || noUploadsNeeded) && !firstBackupCompleting.current) {
            firstBackupCompleting.current = true;
            FirstBackupService.complete().then(() => {
                setFirstBackupPending(false);
                setFirstBackupProgressVisible(false);
                // The first backup's real finish line: show what's now safe and what can be freed.
                navigation.navigate('BackupSummary');
            }).catch((error) => {
                firstBackupCompleting.current = false;
                console.warn('[HomeScreen] Failed to complete first-backup guidance:', error);
            });
        }
    }, [backupState.isBackingUp, backupState.isPaused, backupState.pendingCount, backupState.totalCount, firstBackupPending, firstBackupScanResult]);

    useEffect(() => {
        if (!firstBackupPending || !firstBackupProgressVisible) return undefined;

        activateKeepAwakeAsync(FIRST_BACKUP_KEEP_AWAKE_TAG).catch((error) => {
            console.warn('[HomeScreen] Failed to keep the first-backup screen awake:', error);
        });
        return () => {
            deactivateKeepAwake(FIRST_BACKUP_KEEP_AWAKE_TAG).catch(() => {});
        };
    }, [firstBackupPending, firstBackupProgressVisible]);

    useEffect(() => {
        if (!aiEnabled) return;
        SecureStore.getItemAsync('lomorage_ai_tip_dismissed').then(dismissed => {
            if (dismissed !== 'true') setShowAiTip(true);
        }).catch(() => {});
    }, [aiEnabled]);

    const dismissAiTip = useCallback(async () => {
        setShowAiTip(false);
        try {
            await SecureStore.setItemAsync('lomorage_ai_tip_dismissed', 'true');
        } catch (e) {}
    }, []);

    useEffect(() => {
        if (Platform.OS !== 'android' || !autoBackupEnabled) return;
        SecureStore.getItemAsync('lomorage_battery_tip_dismissed').then(dismissed => {
            if (dismissed !== 'true') setShowBatteryTip(true);
        }).catch(() => {});
    }, [autoBackupEnabled]);

    const dismissBatteryTip = useCallback(async () => {
        setShowBatteryTip(false);
        try {
            await SecureStore.setItemAsync('lomorage_battery_tip_dismissed', 'true');
        } catch (e) {}
    }, []);

    const openBatterySettings = useCallback(() => {
        dismissBatteryTip();
        Linking.openSettings().catch(() => {});
    }, [dismissBatteryTip]);

    useEffect(() => {
        if (!debugMode) return;
        const sub = DeviceEventEmitter.addListener('app_debug_log', (log) => {
            setDebugLogs(prev => {
                const newLogs = [...prev, log];
                if (newLogs.length > 20) newLogs.shift();
                return newLogs;
            });
        });
        return () => sub.remove();
    }, [debugMode]);


    const isMounted = useRef(true);
    const isProgrammaticSearchRef = useRef(false);
    const appState = useRef(AppState.currentState);

    const listRef = useRef(null);
    const containerRef = useRef(null);
    const scrubberPageYRef = useRef(0);
    const containerHeightRef = useRef(0);
    const [isScrubbing, setIsScrubbing] = useState(false);
    const [scrubText, setScrubText] = useState('');
    const lastScrubTextRef = useRef('');
    const isScrubbingRef = useRef(false);
    const lastScrubIndexRef = useRef(-1);
    const scrubThumbY = useRef(new Animated.Value(0)).current;
    const scrubTooltipY = useRef(new Animated.Value(0)).current;
    const timelineDataRef = useRef([]);
    const stickyHeaderIndicesRef = useRef([]);
    const lastJumpTimeRef = useRef(0);
    const globalActiveLoadCount = useRef(0);
    const pendingAssetUpdates = useRef(new Map());
    const flushTimerRef = useRef(null);
    const loadAndSyncInFlightRef = useRef(null);
    const loadAndSyncQueuedRef = useRef(false);
    const queuedSkipPrimingRef = useRef(false);

    const hideSuggestionsUntilFocusRef = useRef(false);

    const globalAssetMapRef = useRef(new Map());
    const searchAbortControllerRef = useRef(null);

    const backupStateRef = useRef(backupState);
    useEffect(() => {
        backupStateRef.current = backupState;
    }, [backupState]);

    // "Phone storage is low" banner. Re-evaluated after a library scan, whenever backup goes
    // idle, and when Photos comes back into view (e.g. after Free Up Space removed items).
    const refreshFreeSpaceBanner = useCallback(async () => {
        try {
            const { isBackingUp, pendingCount } = backupStateRef.current;
            const lastDismissed = await SecureStore.getItemAsync('lastBannerDismissed');
            const info = freeSpaceBannerInfo({
                freeBytes: await LegacyFileSystem.getFreeDiskStorageAsync(),
                backup: summarizeBackup(await AssetDBService.getBackupSummaryRows()),
                backupActive: isBackingUp || pendingCount > 0,
                dismissedAt: lastDismissed ? parseInt(lastDismissed, 10) : null,
                now: Date.now(),
            });
            if (!isMounted.current) return;
            setFreeUpSpaceInfo(info
                ? { ...info, visible: true, loading: false }
                : { visible: false, count: 0, loading: false });
        } catch (e) {
            console.error('[HomeScreen] Error checking free-space banner:', e);
        }
    }, []);

    useEffect(() => navigation.addListener('focus', refreshFreeSpaceBanner), [navigation, refreshFreeSpaceBanner]);

    useEffect(() => {
        if (backupState.isBackingUp || backupState.pendingCount > 0) {
            setFreeUpSpaceInfo(prev => (prev.visible ? { visible: false, count: 0, loading: false } : prev));
        } else {
            refreshFreeSpaceBanner();
        }
    }, [backupState.isBackingUp, backupState.pendingCount, refreshFreeSpaceBanner]);

    const assetsRef = useRef([]);
    useEffect(() => {
        assetsRef.current = assets;
    }, [assets]);


    // Handle clicking a Smart Category or Time Tag
    const handleTagPress = (tag) => {
        setIsSearching(true);
        hideSuggestionsUntilFocusRef.current = true;
        Keyboard.dismiss();
        
        // Check if token already exists
        const exists = searchTokens.some(t => t.type === tag.type && t.value === tag.query);
        if (exists) {
            setSuggestionTrigger(prev => prev + 1);
            return;
        }

        const newToken = {
            id: `${tag.type}-tag-${Date.now()}-${Math.random()}`,
            type: tag.type,
            value: tag.query,
            extra: tag.type === 'time' ? parseTimeTokenExtra(tag.query) : undefined
        };
        setSearchTokens(prev => [...prev, newToken]);
        setSearchQuery('');
        setSuggestionTrigger(prev => prev + 1);
    };

    // Autocomplete / Suggestions generator
    useEffect(() => {
        if (!isSearching) {
            setSuggestions([]);
            return;
        }

        const query = searchQuery.trim().toLowerCase();
        let cancel = false;

        const generateSuggestions = async () => {
            // If the user recently selected a token and hasn't tapped the input again, don't show any suggestions.
            if (hideSuggestionsUntilFocusRef.current) {
                if (!cancel) setSuggestions([]);
                return;
            }

            const tempSuggestions = [];

            if (query === '') {
            } else {
                // 1. Time Suggestion matches
                for (const tag of TIME_TAGS) {
                    const label = t(tag.label);
                    if (tag.query.includes(query) || label.toLowerCase().includes(query)) {
                        tempSuggestions.push({
                            id: `time-${tag.query}`,
                            type: 'time',
                            label,
                            value: tag.query,
                            extra: parseTimeTokenExtra(tag.query)
                        });
                    }
                }

                // Numeric year matches
                const currentYear = new Date().getFullYear();
                for (let y = currentYear; y >= currentYear - 5; y--) {
                    const yStr = y.toString();
                    if (yStr.includes(query) && !tempSuggestions.some(s => s.value === yStr)) {
                        tempSuggestions.push({
                            id: `time-${yStr}`,
                            type: 'time',
                            label: t('Year {{year}}', { year: yStr }),
                            value: yStr,
                            extra: parseTimeTokenExtra(yStr)
                        });
                    }
                }

                // 3. Semantic / Smart Tag matches
                for (const tag of SMART_TAGS) {
                    const label = t(tag.label);
                    if (label.toLowerCase().includes(query) || tag.label.toLowerCase().includes(query) || tag.query.includes(query)) {
                        tempSuggestions.push({
                            id: `semantic-${tag.query}`,
                            type: 'semantic',
                            label: `${tag.icon} ${label}`,
                            value: tag.query
                        });
                    }
                }
            }

            // 2. Location Suggestions from SQLite (runs even for empty queries to show top locations)
            try {
                const dbSuggestions = await AssetDBService.getLocationSuggestions(query);
                if (!cancel) {
                    for (const s of dbSuggestions) {
                        tempSuggestions.push({
                            id: `location-${s.type}-${s.name}`,
                            type: 'location',
                            label: t('{{place}} ({{type}})', { place: s.name, type: t(s.type) }),
                            value: s.name
                        });
                    }
                }
            } catch (e) {
                console.error('[HomeScreen] Failed to get location suggestions:', e);
            }

            if (!cancel) {
                // Filter out suggestions that are already selected in searchTokens
                const finalSuggestions = tempSuggestions.filter(suggestion => 
                    !searchTokens.some(t => t.type === suggestion.type && t.value === suggestion.value)
                );
                setSuggestions(finalSuggestions.slice(0, 10));
            }
        };

        generateSuggestions();

        return () => {
            cancel = true;
        };
    }, [searchQuery, searchTokens, isSearching, suggestionTrigger, t]);

    // Hybrid Search effect
    useEffect(() => {
        const hasActiveQuery = searchTokens.length > 0 || searchQuery.trim() !== '';
        if (!isSearching || !hasActiveQuery) {
            setSearchResults([]);
            GalleryStore.setAssets([], 'search');
            setIsSearchLoading(false);
            return;
        }

        if (isProgrammaticSearchRef.current) {
            console.log('[HomeScreen] Skipping general search effect (programmatic query:', searchQuery, ')');
            isProgrammaticSearchRef.current = false;
            return;
        }

        // Optimization: Do not clear previous results immediately to avoid UI lag.
        // Let the old results stay visible while searching.
        setIsSearchLoading(true);

        if (searchAbortControllerRef.current) {
            searchAbortControllerRef.current.abort();
        }
        searchAbortControllerRef.current = new AbortController();
        const signal = searchAbortControllerRef.current.signal;

        const timer = setTimeout(async () => {
            try {
                const results = await AIService.searchHybrid(searchTokens, searchQuery, null, 50000, signal, locale);
                if (signal.aborted) return;
                
                const mappedResults = results.map(res => {
                    const matched = globalAssetMapRef.current.get(res.id) || (res.hash ? globalAssetMapRef.current.get(res.hash) : undefined);
                    if (matched) {
                        return { ...matched, score: res.score, isOcrMatch: res.isOcrMatch, filterOnly: res.filterOnly };
                    }
                    return {
                        ...res,
                        status: res.isLocal ? 'synced' : 'remote',
                        uri: res.isLocal 
                            ? (Platform.OS === 'android' ? `content://media/external/images/media/${res.id}` : `ph://${res.id}`)
                            : MediaService.getPreviewUrl(res.hash, res.mediaType)
                    };
                });

                // Deduplicate by id — multiple DB results can map to the same local asset
                // (e.g. same hash matched via id lookup AND hash lookup), causing duplicate React keys.
                const seenIds = new Set();
                const topResults = mappedResults
                    .sort((a, b) => b.score - a.score)
                    .filter(r => {
                        const key = r.id ?? r.hash;
                        if (!key || seenIds.has(key)) return false;
                        seenIds.add(key);
                        return true;
                    });

                GalleryStore.setAssets(topResults, 'search');
                setSearchResults(topResults);
            } catch (err) {
                if (err.name === 'AbortError') {
                    console.log('[HomeScreen] Search aborted');
                } else {
                    console.error('[HomeScreen] Hybrid search error:', err);
                }
            } finally {
                if (signal && !signal.aborted) setIsSearchLoading(false);
            }
        }, 500);

        return () => clearTimeout(timer);
    }, [searchTokens, searchQuery, isSearching, locale]);

    const isActivelySearching = isSearching && (searchTokens.length > 0 || searchQuery.trim() !== '');

    const activeAssets = useMemo(() => {
        if (isActivelySearching) {
            return searchResults;
        }
        return assets;
    }, [isSearching, searchQuery, searchResults, assets]);

    const localAssetsRef = useRef([]);
    const remoteAssetsListRef = useRef([]);

    const safeUri = useCallback((uri, mediaType) => {
        if (!uri) return null;
        if (uri.startsWith('http')) return uri;
        if (uri.startsWith('content://')) {
            return uri;
        }
        // iOS Photos framework URIs — must be passed as-is to the Image component
        if (uri.startsWith('ph://')) return uri;
        if (uri.startsWith('asset-library://')) return uri;
        
        let path = uri;
        if (path.startsWith('file://')) {
            path = path.substring(7);
        }
        
        // Ensure path starts with / on Android
        if (!path.startsWith('/')) {
            path = '/' + path;
        }
        
        // Encode the path to handle spaces and special characters correctly.
        // We split/map to only encode individual segments, not the slashes.
        const segments = path.split('/').map(segment => encodeURIComponent(segment));
        return 'file://' + segments.join('/');
    }, []);

    const mergeAndSetAssets = useCallback((currentLocalAssets, finalize = false) => {
        const initialAssets = currentLocalAssets.map(a => {
            const cached = SyncService.localHashCache[a.id];
            const hash = a.hash || cached?.hash;
            // Use DB-synced uploaded flag instead of in-memory hash set lookup
            const isSynced = cached?.uploaded === true;
            return {
                ...a,
                hash: hash || a.hash,
                status: isSynced ? 'synced' : 'local'
            };
        });
        // MediaLibrary sorts pages by creationTime alone, but grouping/merging below fall back to
        // modificationTime when creationTime is 0 (common for screenshots/imports on Android). Re-sort
        // by that same effective time so those assets land in the right spot instead of wherever the
        // OS's creationTime-only sort put them (which showed up as an older date group above "Today").
        initialAssets.sort((a, b) => {
            const timeA = a.creationTime || a.modificationTime || 0;
            const timeB = b.creationTime || b.modificationTime || 0;
            return timeB - timeA;
        });
        const localHashes = new Set(initialAssets.filter(a => a.hash).map(a => a.hash.toLowerCase()));
        
        // Build a Set of local timestamps (using ±2s range to solve edge-of-bucket divide issues).
        // We add both direct UTC seconds and local wall-clock interpreted as UTC seconds.
        const localDateSecSet = new Set();
        
        // Build a Set of local filenames + hour representation to allow timezone-resilient filename matching
        const localFilenameHourSet = new Set();
        
        const getNameWithoutExt = (filename) => {
            if (!filename) return '';
            const idx = filename.lastIndexOf('.');
            return idx === -1 ? filename.toLowerCase() : filename.substring(0, idx).toLowerCase();
        };

        initialAssets.forEach(a => {
            if (!a.hash) {
                const t = a.creationTime || a.modificationTime || 0;
                if (t > 0) {
                    // 1. Direct UTC seconds (±2s range)
                    const sec = Math.floor(t / 1000);
                    for (let i = -2; i <= 2; i++) {
                        localDateSecSet.add(sec + i);
                    }
                    
                    // 2. Wall-clock UTC seconds (±2s range)
                    const d = new Date(t);
                    const wallClockUtc = Date.UTC(
                        d.getFullYear(),
                        d.getMonth(),
                        d.getDate(),
                        d.getHours(),
                        d.getMinutes(),
                        d.getSeconds()
                    );
                    const wallSec = Math.floor(wallClockUtc / 1000);
                    for (let i = -2; i <= 2; i++) {
                        localDateSecSet.add(wallSec + i);
                    }

                    // 3. Filename + Hour Match (tolerating exact time offset but keeping name matching)
                    const name = getNameWithoutExt(a.filename);
                    if (name) {
                        const directHour = Math.floor(t / 3600000);
                        localFilenameHourSet.add(`${name}_${directHour}`);
                        
                        const wallHour = Math.floor(wallClockUtc / 3600000);
                        localFilenameHourSet.add(`${name}_${wallHour}`);
                    }
                }
            }
        });

        // Filter and map remote assets from the flat remoteAssetsList loaded from SQLite
        const filteredRemoteAssets = remoteAssetsListRef.current
            .filter(asset => {
                const hashLower = asset.hash ? asset.hash.toLowerCase() : '';
                if (!hashLower) return false;

                // 1. If we already know the local asset has this hash, it's synced (skip remote representation)
                if (localHashes.has(hashLower)) return false;

                // 2. Timezone-resilient duplicate heuristics (used for unhashed assets)
                const time = asset.creationTime;
                if (time > 0) {
                    const remoteSec = Math.floor(time / 1000);
                    if (localDateSecSet.has(remoteSec)) return false;

                    const remoteName = getNameWithoutExt(asset.filename);
                    if (remoteName) {
                        const remoteHour = Math.floor(time / 3600000);
                        if (
                            localFilenameHourSet.has(`${remoteName}_${remoteHour}`) ||
                            localFilenameHourSet.has(`${remoteName}_${remoteHour - 1}`) ||
                            localFilenameHourSet.has(`${remoteName}_${remoteHour + 1}`)
                        ) {
                            return false;
                        }
                    }
                }
                return true;
            })
            .map(asset => {
                const filename = asset.filename || '';
                return {
                    id: asset.id,
                    hash: asset.hash,
                    uri: MediaService.getPreviewUrl(asset.hash, asset.mediaType),
                    status: 'remote',
                    creationTime: asset.creationTime || 0,
                    mediaType: asset.mediaType || (isVideoExtension(filename) ? 'video' : 'photo'),
                    filename: filename,
                    originalName: asset.originalName || null,
                    isFavorite: asset.isFavorite,
                    localCachePath: asset.localCachePath
                };
            });
        // Fast O(N) linear merge of two pre-sorted arrays (descending)
        const combined = [];
        let i = 0, j = 0;
        while (i < initialAssets.length && j < filteredRemoteAssets.length) {
            const timeA = initialAssets[i].creationTime || initialAssets[i].modificationTime || 0;
            const timeB = filteredRemoteAssets[j].creationTime || 0;
            if (timeA >= timeB) {
                combined.push(initialAssets[i++]);
            } else {
                combined.push(filteredRemoteAssets[j++]);
            }
        }
        while (i < initialAssets.length) combined.push(initialAssets[i++]);
        while (j < filteredRemoteAssets.length) combined.push(filteredRemoteAssets[j++]);
        
        let finalCombined = combined;
        
        if (isMounted.current) {
            const newMap = new Map();
            for (const a of finalCombined) {
                if (a.id) newMap.set(a.id, a);
                if (a.hash) newMap.set(a.hash, a);
            }
            globalAssetMapRef.current = newMap;
            
            GalleryStore.setAssets(finalCombined);
            setAssets(finalCombined);
            // Always sync queue immediately so new photos start backing up on app launch
            const AutoBackupManager = require('../services/AutoBackupManager').default;
            AutoBackupManager.syncQueueWithGallery();
            MetricsTracker.end('HomeScreen_mergeAndSetAssets', `(Assets: ${finalCombined.length}, finalize: ${finalize})`);
        }
        return finalCombined;
    }, []);

    const formatDateHeader = useCallback((timestamp) => {
        if (!timestamp || timestamp === 0) return t('Unknown Date');
        const date = new Date(timestamp);
        const now = new Date();
        const isToday = date.getDate() === now.getDate() && date.getMonth() === now.getMonth() && date.getFullYear() === now.getFullYear();
        const yesterday = new Date(now);
        yesterday.setDate(now.getDate() - 1);
        const isYesterday = date.getDate() === yesterday.getDate() && date.getMonth() === yesterday.getMonth() && date.getFullYear() === yesterday.getFullYear();

        if (isToday) return t('Today');
        if (isYesterday) return t('Yesterday');
        
        // Group everything else by Month to eliminate excessive white space from daily 1-photo rows
        if (date.getFullYear() === now.getFullYear()) {
            return date.toLocaleDateString(locale, { month: 'long' });
        }
        return date.toLocaleDateString(locale, { month: 'long', year: 'numeric' });
    }, [locale, t]);

    const { timelineData, stickyHeaderIndices } = useMemo(() => {
        const data = [];
        const indices = [];
        if (!activeAssets || activeAssets.length === 0) return { timelineData: data, stickyHeaderIndices: indices };

        const isActivelySearching = isSearching && (searchTokens.length > 0 || searchQuery.trim() !== '');

        if (isActivelySearching) {
            let currentOffset = 0;

            // Build a globalIndex map once: O(N) instead of calling findIndex per asset (O(N²)).
            // With 2000 assets, findIndex caused 4M comparisons = ~9 second JS thread block.
            const globalIndexMap = new Map();
            activeAssets.forEach((asset, idx) => globalIndexMap.set(asset.id, idx));

            const pushSection = (sectionTitle, sectionAssets) => {
                if (sectionAssets.length === 0) return;

                // Push Section Header
                indices.push(data.length);
                data.push({ 
                    type: 'header', 
                    id: 'header-search',
                    title: sectionTitle, 
                    length: 48, 
                    offset: currentOffset 
                });
                currentOffset += 48;

                let currentRowItems = [];
                const pushRow = () => {
                    if (currentRowItems.length > 0) {
                        const rowId = `row-${currentRowItems.map(item => item.id).join('_')}`;
                        data.push({ type: 'row', id: rowId, items: currentRowItems, length: ITEM_SIZE, offset: currentOffset });
                        currentOffset += ITEM_SIZE;
                        currentRowItems = [];
                    }
                };

                sectionAssets.forEach((asset) => {
                    // O(1) map lookup instead of O(N) findIndex
                    currentRowItems.push({ ...asset, globalIndex: globalIndexMap.get(asset.id) ?? 0 });
                    if (currentRowItems.length === COLUMN_COUNT) {
                        pushRow();
                    }
                });
                pushRow();
            };

            pushSection(t('Search Results'), activeAssets);

            timelineDataRef.current = data;
            stickyHeaderIndicesRef.current = indices;
            return { timelineData: data, stickyHeaderIndices: indices };
        }

        const dateCache = new Map();
        let currentHeaderKey = null;
        let currentRowItems = [];
        let currentOffset = 0;

        const pushRow = () => {
            if (currentRowItems.length > 0) {
                const rowId = `row-${currentRowItems.map(item => item.id).join('_')}`;
                data.push({ type: 'row', id: rowId, items: currentRowItems, length: ITEM_SIZE, offset: currentOffset });
                currentOffset += ITEM_SIZE;
                currentRowItems = [];
            }
        };

        const now = new Date();
        const nowD = now.getDate(), nowM = now.getMonth(), nowY = now.getFullYear();
        const yd = new Date(now); yd.setDate(nowD - 1);
        const ydD = yd.getDate(), ydM = yd.getMonth(), ydY = yd.getFullYear();
        const headerKeyCache = new Map();

        activeAssets.forEach((asset, globalIndex) => {
            const time = asset.creationTime || asset.modificationTime || 0;
            const dayInt = Math.floor(time / 86400000);

            let headerKey = headerKeyCache.get(dayInt);
            if (headerKey === undefined) {
                const d = new Date(time);
                const isToday = d.getDate() === nowD && d.getMonth() === nowM && d.getFullYear() === nowY;
                const isYesterday = !isToday && d.getDate() === ydD && d.getMonth() === ydM && d.getFullYear() === ydY;
                
                if (isToday) headerKey = 'today';
                else if (isYesterday) headerKey = 'yesterday';
                else {
                    headerKey = d.getFullYear() * 100 + (d.getMonth() + 1);
                }
                headerKeyCache.set(dayInt, headerKey);
            }

            if (headerKey !== currentHeaderKey) {
                pushRow();
                currentHeaderKey = headerKey;
                
                let headerTitle = dateCache.get(headerKey);
                if (!headerTitle) {
                    headerTitle = formatDateHeader(time);
                    dateCache.set(headerKey, headerTitle);
                }

                indices.push(data.length);
                data.push({ type: 'header', id: `header-${data.length}`, title: headerTitle, length: 48, offset: currentOffset });
                currentOffset += 48;
            }

            currentRowItems.push({ ...asset, globalIndex });
            if (currentRowItems.length === COLUMN_COUNT) {
                pushRow();
            }
        });
        pushRow();

        timelineDataRef.current = data;
        stickyHeaderIndicesRef.current = indices;

        return { timelineData: data, stickyHeaderIndices: indices };
    }, [activeAssets, isSearching, searchQuery, searchTokens, formatDateHeader, t]);

    const getItemLayout = useCallback((data, index) => {
        const item = data ? data[index] : null;
        if (!item) return { length: ITEM_SIZE, offset: 0, index };
        return { length: item.length, offset: item.offset, index };
    }, []);

    const handleScrub = useCallback((pageY) => {
        const currentData = timelineDataRef.current;
        if (!containerHeightRef.current || currentData.length === 0) return;
        
        let relativeY = pageY - scrubberPageYRef.current;
        if (relativeY < 0) relativeY = 0;
        if (relativeY > containerHeightRef.current) relativeY = containerHeightRef.current;
        
        const percentage = relativeY / containerHeightRef.current;
        
        let targetIndex = Math.floor(percentage * currentData.length);
        if (targetIndex >= currentData.length) targetIndex = currentData.length - 1;
        if (targetIndex < 0) targetIndex = 0;
        
        scrubThumbY.setValue(percentage * (containerHeightRef.current - 40));
        scrubTooltipY.setValue(Math.max(0, percentage * (containerHeightRef.current - 40) - 10));
        
        if (lastScrubIndexRef.current === targetIndex) return;
        lastScrubIndexRef.current = targetIndex;
        
        let text = '...';
        for (let i = targetIndex; i >= 0; i--) {
            if (currentData[i] && currentData[i].type === 'header') {
                text = currentData[i].title;
                break;
            }
        }
        if (text === '...' && currentData.length > 0) {
           for (let i = 0; i < currentData.length; i++) {
               if (currentData[i].type === 'header') { text = currentData[i].title; break; }
           }
        }
        
        if (lastScrubTextRef.current !== text) {
            lastScrubTextRef.current = text;
            try {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            } catch (e) {}
        }
        setScrubText(text);

        // Throttle gallery jumps to 50ms. 
        // This stops "Gesture Flooding" where every pixel of movement tries to jump the native list,
        // which is the cause of the multi-second UI freezes.
        const now = Date.now();
        if (now - lastJumpTimeRef.current > 50) {
            lastJumpTimeRef.current = now;
            if (listRef.current) {
                listRef.current.scrollToIndex({ index: targetIndex, animated: false });
            }
        }
    }, [scrubThumbY, scrubTooltipY]);

    const panResponder = useRef(
        PanResponder.create({
            onStartShouldSetPanResponder: () => true,
            onStartShouldSetPanResponderCapture: () => true,
            onMoveShouldSetPanResponder: () => true,
            onMoveShouldSetPanResponderCapture: () => true,
            onPanResponderGrant: (evt, gestureState) => {
                setIsScrubbing(true);
                isScrubbingRef.current = true;
                handleScrub(gestureState.y0);
            },
            onPanResponderMove: (evt, gestureState) => {
                handleScrub(gestureState.moveY);
            },
            onPanResponderRelease: () => {
                setIsScrubbing(false);
                isScrubbingRef.current = false;
                
                // Snap to nearest header
                const targetIndex = lastScrubIndexRef.current;
                const currentData = timelineDataRef.current;
                if (currentData && currentData.length > 0 && targetIndex >= 0) {
                    let closestHeaderIndex = 0;
                    for (let i = targetIndex; i >= 0; i--) {
                        if (currentData[i] && currentData[i].type === 'header') {
                            closestHeaderIndex = i;
                            break;
                        }
                    }
                    if (listRef.current) {
                        listRef.current.scrollToIndex({ index: closestHeaderIndex, animated: true });
                    }
                }
            },
            onPanResponderTerminate: () => {
                setIsScrubbing(false);
                isScrubbingRef.current = false;
            }
        })
    ).current;

    useEffect(() => {
        isMounted.current = true;
        loadAndSync();
        // Keep the rebuildable cache within the user's limit (throttled inside).
        StorageService.prune().catch(() => {});

        const subscription = AppState.addEventListener('change', nextAppState => {
            if (appState.current.match(/inactive|background/) && nextAppState === 'active') {
                if (isMounted.current) {
                    loadAndSync();
                    StorageService.prune().catch(() => {});
                }
            }
            appState.current = nextAppState;
        });

        const mediaLibrarySubscription = MediaService.addLibraryChangeListener((event) => {
            if (event?.hasIncrementalChanges === false && isMounted.current) {
                loadAndSync();
            }
        });

        // Initialize AI and GPS sync throttles to maximum performance
        global.currentAiThrottle = 100;
        global.currentGpsThrottle = 50;

        // Clear expo-image memory cache when system signals low memory
        const memoryWarning = AppState.addEventListener('memoryWarning', () => {
            console.warn('[HomeScreen] Low memory warning — clearing image memory cache');
            global.lastMemoryWarning = Date.now();
            // Back off immediately under system memory pressure
            global.currentAiThrottle = 2500;
            global.currentGpsThrottle = 2500;
            Image.clearMemoryCache?.();
        });
        
        // A backup delete the server refused after the photo had already left the screen: it is
        // back with the next listing, and the user is told why.
        const subDeleteRefused = DeviceEventEmitter.addListener('remoteDeleteRefused', ({ count, reason }) => {
            Alert.alert(t('Error'), keptMessage(count, t) + (reason ? `\n\n${reason}` : ''));
        });

        const subDelete = DeviceEventEmitter.addListener('assetDeleted', (deletedId) => {
            setAssets(prev => prev.filter(a => a.id !== deletedId));
            setSearchResults(prev => prev.filter(a => a.id !== deletedId));
        });
        
        flushTimerRef.current = setInterval(() => {
            if (pendingAssetUpdates.current.size > 0) {
                const updates = new Map(pendingAssetUpdates.current);
                pendingAssetUpdates.current.clear();
                
                setAssets(prev => prev.map(a => updates.has(a.id) ? updates.get(a.id) : a));
                setSearchResults(prev => prev.map(a => updates.has(a.id) ? updates.get(a.id) : a));
            }
        }, 1000); // Batch asset updates to 1 FPS to prevent massive UI flashing during concurrent uploads

        const subUpdate = DeviceEventEmitter.addListener('assetUpdated', (updatedAsset) => {
            pendingAssetUpdates.current.set(updatedAsset.id, updatedAsset);
        });
        
        const subBackupState = DeviceEventEmitter.addListener('backupState', (state) => {
            setBackupState(state);
            if (state.activeUploads) {
                setActiveUploads(prev => ({ ...prev, ...state.activeUploads }));
            }
            if (state.uploadStats) {
                setUploadStats(prev => ({ ...prev, ...state.uploadStats }));
            }
        });
        const subBackupProgress = DeviceEventEmitter.addListener('backupProgress', (data) => {
            setBackupProgress(data.progress || 0);
            if (data.activeUploads) {
                setActiveUploads(prev => ({ ...prev, ...data.activeUploads }));
            }
            if (data.uploadStats) {
                setUploadStats(prev => ({ ...prev, ...data.uploadStats }));
            }
        });

        const subRemoteAssets = DeviceEventEmitter.addListener('remoteAssetsUpdated', async () => {
            if (isMounted.current) {
                console.log('[HomeScreen] remoteAssetsUpdated event received. Reloading remote assets from SQLite...');
                try {
                    const [sqliteRemoteAssets, sqliteOnThisDay] = await Promise.all([
                        AssetDBService.getRemoteAssets(),
                        AssetDBService.getOnThisDayAssets(),
                    ]);
                    remoteAssetsListRef.current = sqliteRemoteAssets;
                    mergeAndSetAssets(localAssetsRef.current, false);
                    // On This Day keeps its own copy too (e.g. names learned since it loaded).
                    if (isMounted.current) {
                        const items = onThisDayItems(sqliteOnThisDay);
                        setOnThisDayAssets(items);
                        GalleryStore.setAssets(items, 'onThisDay');
                    }
                } catch (err) {
                    console.error('[HomeScreen] Failed to reload remote assets on event:', err);
                }
            }
        });

        // Server URL changed (e.g. dual-connection failover found a reachable path) —
        // force remote-asset thumbnails to recompute their URI and retry.
        const subServerUrl = DeviceEventEmitter.addListener('onServerUrlChanged', () => {
            setServerEpoch(prev => prev + 1);
        });

        // AI processing status pill
        const subAI = DeviceEventEmitter.addListener('ai_processing_status', (status) => {
            setAiStatus(status);
            if (status?.isProcessing) {
                if (aiPillTimer.current) clearTimeout(aiPillTimer.current);
                Animated.timing(aiPillOpacity, { toValue: 1, duration: 250, useNativeDriver: true }).start();
            } else {
                // Fade out after 2 seconds when done
                aiPillTimer.current = setTimeout(() => {
                    Animated.timing(aiPillOpacity, { toValue: 0, duration: 500, useNativeDriver: true }).start(() => {
                        setAiStatus(null);
                    });
                }, 2000);
            }
        });

        return () => { 
            if (flushTimerRef.current) clearInterval(flushTimerRef.current);
            if (aiPillTimer.current) clearTimeout(aiPillTimer.current);
            if (scanHintTimer.current) clearTimeout(scanHintTimer.current);
            isMounted.current = false;
            subscription.remove();
            mediaLibrarySubscription.remove();
            memoryWarning.remove();
            subDelete.remove();
            subDeleteRefused.remove();
            subUpdate.remove();
            subBackupState.remove();
            subBackupProgress.remove();
            subRemoteAssets.remove();
            subServerUrl.remove();
            subAI.remove();
        };
    }, [loadAndSync]);

    const assetsCountRef = useRef(0);
    useEffect(() => {
        assetsCountRef.current = assets.length;
    }, [assets]);

    useEffect(() => {
        GalleryStore.setAssets(assets);
    }, [assets]);



    const performLoadAndSync = useCallback(async (skipPriming = false) => {
        if (assetsCountRef.current === 0) {
            setLoading(true);
        }
        setError(null);
        let completedScanHasNoUploads = null;
        let syncSucceeded = false;
        try {
            if (!skipPriming) {
                // Check without triggering the OS dialog, so a first-time user sees an
                // explanation before the system prompt rather than a blind ask.
                const existing = await MediaService.getPermissionStatus();
                if (!existing.granted) {
                    setPermissionStatus(existing.canAskAgain === false ? 'denied' : 'priming');
                    setLoading(false);
                    return;
                }
            }

            const granted = await MediaService.requestPermissions();
            setPermissionStatus(granted ? 'granted' : 'denied');
            if (!granted) {
                setHasLimitedPhotoAccess(false);
                setLimitedAccessCount(null);
                setLoading(false);
                return;
            }

            const currentPermission = await MediaService.getPermissionStatus();
            if (Platform.OS === 'ios' && currentPermission.accessPrivileges === 'limited') {
                setHasLimitedPhotoAccess(true);
                try {
                    const accessibleCount = await MediaService.getAccessibleAssetCount();
                    setLimitedAccessCount(accessibleCount);
                } catch (err) {
                    console.warn('[HomeScreen] Could not count limited-library assets:', err);
                    setLimitedAccessCount(null);
                }
            } else {
                setHasLimitedPhotoAccess(false);
                setLimitedAccessCount(null);
            }

            // 1. Load the lightweight local hash cache first (extremely fast flat json)
            await SyncService.loadLocalHashCache();

            // Load local assets and remote assets concurrently.
            // Reading local metadata is very fast, and querying SQLite for remote assets is extremely fast (<50ms).
            // rawDeviceLocalIds collects EVERY id seen during pagination, before the
            // excludedAlbums filter narrows cumulativeLocalAssets -- needed below to tell
            // "deleted from the device" apart from "just excluded from Lomorage".
            const rawDeviceLocalIds = new Set();
            const [cumulativeLocalAssets, sqliteRemoteAssets, sqliteOnThisDayAssets] = await Promise.all([
                MediaService.getAllAssets(null, 500, excludedAlbums, rawDeviceLocalIds),
                AssetDBService.getRemoteAssets(),
                AssetDBService.getOnThisDayAssets()
            ]);
            // Photos the OS has no taken date for: use their EXIF date (read on an earlier run)
            // so the timeline, the hash tree and the upload agree. See utils/takenTime.js.
            const knownTakenTimes = await AssetDBService.getExifTakenTimes().catch(() => new Map());
            MediaService.applyKnownTakenTimes(cumulativeLocalAssets, knownTakenTimes);
            localAssetsRef.current = cumulativeLocalAssets;
            remoteAssetsListRef.current = sqliteRemoteAssets;

            const mappedOnThisDay = onThisDayItems(sqliteOnThisDayAssets);
            setOnThisDayAssets(mappedOnThisDay);
            GalleryStore.setAssets(mappedOnThisDay, 'onThisDay');

            // Insert local assets into DB so they have GPS coordinate caching for map markers
            const localRowsSaved = AssetDBService.insertLocalAssets(cumulativeLocalAssets);
            localRowsSaved.then(() => {
                SyncService.syncLocalGPS().catch(err => {
                    console.error('[HomeScreen] Failed to sync local GPS:', err);
                });
                // Photos still on the device but in albums excluded from backup: Backup Status
                // and Free Up Space count them apart from "not backed up yet".
                const includedIds = new Set(cumulativeLocalAssets.map(asset => asset.id));
                AssetDBService.setBackupExcludedIds([...rawDeviceLocalIds].filter(id => !includedIds.has(id))).catch(err => {
                    console.warn('[HomeScreen] Failed to record backup-excluded assets:', err);
                });
                // Clean up local rows for photos deleted from the device outside the app.
                // Uses the unfiltered device id set, so excluded (not deleted) photos are untouched.
                AssetDBService.pruneDeletedLocalAssets(rawDeviceLocalIds).then((prunedIds) => {
                    if (prunedIds && prunedIds.length > 0) {
                        prunedIds.forEach(id => DeviceEventEmitter.emit('assetDeleted', id));
                    }
                }).catch(err => {
                    console.error('[HomeScreen] Failed to prune deleted local assets:', err);
                });
            }).catch(err => {
                console.error('[HomeScreen] Failed to insert local assets into DB:', err);
            });

            // Read EXIF for photos with no taken date not seen before. Started now, applied after
            // the first render and before the hash tree is built, so the first sync and the
            // timeline already use the EXIF date. Usually only the first load has any to read.
            const missingTakenTimes = MediaService.readMissingTakenTimes(cumulativeLocalAssets, knownTakenTimes)
                .catch(err => {
                    console.warn('[HomeScreen] Reading EXIF taken times failed:', err);
                    return [];
                });

            if (!isMounted.current) return;

            // Render the gallery immediately with both local and cached remote assets.
            // The spinner is dismissed immediately! Opening screen time is under 1 second.
            mergeAndSetAssets(cumulativeLocalAssets, false);
            setLoading(false);
            logSinceAppStartOnce('time_to_view', { assets: cumulativeLocalAssets.length });
            setSyncing(true);
            setShowScanHint(false);
            if (scanHintTimer.current) clearTimeout(scanHintTimer.current);
            scanHintTimer.current = setTimeout(() => {
                if (isMounted.current) setShowScanHint(true);
            }, 10000);

            // Fire off incremental remote tree update in background.
            // This only fetches CHANGED months (comparing cached hashes vs server).
            // It will also trigger lazy-loading of the remote Merkle tree asynchronously.
            const remoteOverviewPromise = SyncService.fetchRemoteOverview().catch(err => {
                console.warn('[HomeScreen] Remote overview failed:', err.message);
            });

            // Wait for incremental remote tree update to finish
            console.log('[HomeScreen] Awaiting remoteOverviewPromise...');
            await remoteOverviewPromise;
            console.log('[HomeScreen] remoteOverviewPromise resolved.');

            if (!isMounted.current) return;

            // 4. Perform Deep Hash Crypto-Sync
            try {
                console.log('[HomeScreen] Starting SyncService.sync...');
                // No user-facing progress here on purpose — this is a local hash/diff pass,
                // not something a photo count would meaningfully describe to the user.
                const scanStartedAt = Date.now();
                const applyTakenTimes = (entries) => {
                    if (!entries || entries.length === 0) return;
                    localRowsSaved.then(() => AssetDBService.setExifTakenTimes(entries))
                        .catch(err => console.warn('[HomeScreen] Saving EXIF taken times failed:', err));
                    const applied = MediaService.applyKnownTakenTimes(cumulativeLocalAssets, new Map(entries.map(e => [e.id, e.time])));
                    if (applied > 0 && isMounted.current) mergeAndSetAssets(cumulativeLocalAssets, false);
                };
                // Don't hold up sync (and backup) for long on a first load with many such photos:
                // past EXIF_WAIT_MS, sync with what's known; the rest is still saved and shown, and
                // the hash tree picks it up on the next load.
                let exifWaitTimer;
                const takenTimes = await Promise.race([
                    missingTakenTimes,
                    new Promise(resolve => { exifWaitTimer = setTimeout(() => resolve(null), EXIF_WAIT_MS); }),
                ]);
                clearTimeout(exifWaitTimer);
                if (takenTimes) applyTakenTimes(takenTimes);
                else missingTakenTimes.then(applyTakenTimes);
                // Sync saves each hash with updateAssetHash, an UPDATE: a hash worked out
                // before its photo's row exists is lost, and the insert does not write one.
                // The face scan waits for a hash, so such a photo would sit until a later
                // sync. The insert started before the remote overview and the EXIF wait,
                // so this is normally already done. A failed insert is logged above.
                await localRowsSaved.catch(() => {});
                const diff = await SyncService.sync(cumulativeLocalAssets, () => {});
                syncSucceeded = true;
                // Backup deletes left from before (offline, app closed before the server answered).
                RemoteDeleteQueue.flush().catch(e => console.warn('[HomeScreen] Sending queued deletes failed:', e?.message));
                logMetric('scan', Date.now() - scanStartedAt, {
                    assets: cumulativeLocalAssets.length,
                    toUpload: diff?.uploadAssets?.length,
                });

                if (!isMounted.current) return;

                console.log('[HomeScreen] Deep sync finished. Diff:', {
                    upload: diff?.uploadAssets?.length,
                    download: diff?.downloadAssets?.length,
                });
                
            } catch (syncErr) {
                console.error('Error during deep sync:', syncErr);
                if (isMounted.current) setError(String(syncErr.message || syncErr));
            } finally {
                if (isMounted.current) {
                    // One final explicit UI refresh to ensure any out-of-sync states are caught and to start backup queue
                    const mergedAssets = mergeAndSetAssets(cumulativeLocalAssets, true);
                    if (syncSucceeded) {
                        completedScanHasNoUploads = mergedAssets.every(asset => asset.status !== 'local');
                    }
                    setSyncing(false);
                    setShowScanHint(false);
                    if (scanHintTimer.current) { clearTimeout(scanHintTimer.current); scanHintTimer.current = null; }

                    // Trigger offline cache sync in background
                    OfflineCacheService.syncFavoritesFromServer().catch(e => {
                        console.error('[HomeScreen] OfflineCacheService failed:', e);
                    });

                    // Check for large backed-up files and system space
                    refreshFreeSpaceBanner();
                }
            }

        } catch (err) {
            console.error('Initial load error:', err);
            if (isMounted.current) setError(String(err.message || err));
        } finally {
            if (isMounted.current) setLoading(false);
        }
        return completedScanHasNoUploads;
    }, [excludedAlbums, mergeAndSetAssets]);

    const performLoadAndSyncRef = useRef(performLoadAndSync);
    performLoadAndSyncRef.current = performLoadAndSync;

    const loadAndSync = useCallback(async (skipPriming = false) => {
        if (loadAndSyncInFlightRef.current) {
            loadAndSyncQueuedRef.current = true;
            queuedSkipPrimingRef.current = queuedSkipPrimingRef.current || skipPriming;
            return loadAndSyncInFlightRef.current;
        }

        let inFlight;
        const runQueuedLoads = async () => {
            let nextSkipPriming = skipPriming;
            try {
                while (true) {
                    loadAndSyncQueuedRef.current = false;
                    queuedSkipPrimingRef.current = false;
                    const noUploadsNeeded = await performLoadAndSyncRef.current(nextSkipPriming);
                    if (loadAndSyncQueuedRef.current) {
                        nextSkipPriming = queuedSkipPrimingRef.current;
                        continue;
                    }

                    if (loadAndSyncInFlightRef.current === inFlight) {
                        loadAndSyncInFlightRef.current = null;
                    }
                    if (noUploadsNeeded !== null && isMounted.current) {
                        setFirstBackupScanResult(noUploadsNeeded);
                    }
                    return;
                }
            } finally {
                if (loadAndSyncInFlightRef.current === inFlight) {
                    loadAndSyncInFlightRef.current = null;
                }
            }
        };

        inFlight = runQueuedLoads();
        loadAndSyncInFlightRef.current = inFlight;
        setFirstBackupScanResult(null);
        return inFlight;
    }, []);

    const manageLimitedPhotoAccess = useCallback(async () => {
        try {
            const presented = await MediaService.presentLimitedLibraryPicker();
            if (!presented) {
                await Linking.openSettings();
            }
        } catch (err) {
            console.warn('[HomeScreen] Could not open the limited photo picker:', err);
            Linking.openSettings().catch(() => {});
        }
    }, []);

    const StatusIcon = memo(function StatusIcon({ item, currentAssetId, activeAssetIds = [] }) {
        if (item.id === currentAssetId || activeAssetIds.includes(item.id)) {
            return <ActivityIndicator size="small" color="#007AFF" style={styles.statusIcon} />;
        }
        // 'remote'/'synced' both mean "safely backed up" and used to render the same
        // badge on nearly every tile — noise, not information. Only flag the ones
        // still waiting to go up, so the badge means something when it appears.
        if (item.status === 'local') {
            return <UploadCloud size={14} color="rgba(255,255,255,0.7)" style={styles.statusIcon} />;
        }
        return null;
    });

    const RenderAsset = memo(function RenderAsset({ asset, globalIndex, navigation, debugMode, currentAssetId, activeAssetIds, activeLoadRef, source, serverEpoch }) {
        const { t, locale } = useLanguage();
        const loadStartTime = useRef(0);
        // Only used as fallback if local video thumbnail decoding fails (e.g. WeChat codec)
        const [useRemoteFallback, setUseRemoteFallback] = useState(false);
        // Grid rows recycle this component across different assets (stable `col-N` keys),
        // so per-asset retry state must reset whenever the underlying asset changes.
        const retryCountRef = useRef(0);
        const retryTimeoutRef = useRef(null);
        const [retryTick, setRetryTick] = useState(0);
        useEffect(() => {
            retryCountRef.current = 0;
            setRetryTick(0);
            if (retryTimeoutRef.current) clearTimeout(retryTimeoutRef.current);
        }, [asset.id]);
        useEffect(() => () => {
            if (retryTimeoutRef.current) clearTimeout(retryTimeoutRef.current);
        }, []);

        const matchLabel = searchMatchLabel(asset, t, locale);
        let thumbnailUri = safeUri(asset.uri, asset.mediaType);
        // For synced videos: build remote preview URL to use only on onError
        const remoteFallbackUri = (asset.status === 'synced' && asset.mediaType === 'video' && asset.hash)
            ? MediaService.getPreviewUrl(asset.hash, asset.mediaType)
            : null;

        if (asset.status === 'remote') {
            if (asset.localCachePath && asset.mediaType !== 'video') {
                thumbnailUri = asset.localCachePath;
            } else if (asset.hash) {
                // ALWAYS use /preview/ for remote assets to prevent Glide OOM on large files/videos
                thumbnailUri = MediaService.getPreviewUrl(asset.hash, asset.mediaType);
            } else {
                // No hash or local cache yet — don't hand Glide an empty/invalid source,
                // just show the placeholder tile until this asset has enough data.
                thumbnailUri = null;
            }
        } else if (remoteFallbackUri && useRemoteFallback) {
            // Local decoding failed (WeChat video etc.) — use remote preview
            thumbnailUri = remoteFallbackUri;
        }

        // Force a refetch after a retry or a server URL switch (bare URL alone won't
        // re-trigger the image loader since the string would otherwise be identical).
        if (thumbnailUri && asset.status === 'remote' && (retryTick > 0 || serverEpoch > 0)) {
            thumbnailUri += `${thumbnailUri.includes('?') ? '&' : '?'}_r=${serverEpoch}.${retryTick}`;
        }
        const { gatedUri: gatedThumbnailUri, release: releaseImageGate } = useGatedImageUri(thumbnailUri);

        return (
            <TouchableOpacity
                style={styles.itemContainer}
                onPress={() => navigation.navigate('AssetDetail', { initialIndex: globalIndex, source })}
            >
                {gatedThumbnailUri ? (
                    <Image
                        source={{ uri: gatedThumbnailUri }}
                        style={styles.image}
                        contentFit="cover"
                        cachePolicy={GRID_IMAGE_CACHE_POLICY}
                        transition={0}
                        recyclingKey={asset.id ? String(asset.id) : null}
                        onLoadStart={() => {
                            if (asset.status === 'remote') {
                                loadStartTime.current = Date.now();
                                activeLoadRef.current++;
                                ThumbnailLoadTracker.increment();
                            }
                        }}
                        onLoad={() => {
                            releaseImageGate();
                            if (asset.status === 'remote' && loadStartTime.current > 0) {
                                activeLoadRef.current--;
                                ThumbnailLoadTracker.decrement();
                                const diff = Date.now() - loadStartTime.current;
                                if (debugMode) console.log(`[Metrics] Remote asset ${asset.hash.substring(0, 8)} loaded in ${diff}ms (Concurrent: ${activeLoadRef.current})`);
                                loadStartTime.current = 0;
                            }
                        }}
                        onError={(e) => {
                                releaseImageGate();
                                if (asset.status === 'remote') { activeLoadRef.current--; ThumbnailLoadTracker.decrement(); }
                                if (remoteFallbackUri && !useRemoteFallback) {
                                    // Local video thumbnail failed (e.g. WeChat codec) — fall back to remote preview
                                    setUseRemoteFallback(true);
                                    return;
                                }
                                // Remote preview fetch failed (e.g. transient server/connection
                                // blip) — retry a few times with backoff instead of leaving a
                                // permanently blank tile. A 404 means the server has genuinely
                                // never heard of this hash (stale/orphaned reference) rather than
                                // a transient blip, so retrying would just repeat the same 404
                                // three more times — give up immediately instead.
                                if (asset.status === 'remote' && retryCountRef.current < 3 && !isNotFoundImageError(e.error)) {
                                    const attempt = retryCountRef.current + 1;
                                    retryCountRef.current = attempt;
                                    // See useImageRetry.js's onError for why this is 10s/20s/30s
                                    // and not a short backoff -- must outlast this NAS's real
                                    // response time or the retry duplicates load on a request
                                    // that's still in flight server-side.
                                    const backoffMs = [10000, 20000, 30000][attempt - 1];
                                    retryTimeoutRef.current = setTimeout(() => {
                                        setRetryTick(t => t + 1);
                                    }, backoffMs);
                                }
                                if (debugMode) {
                                    const diff = loadStartTime.current > 0 ? Date.now() - loadStartTime.current : 'N/A';
                                    console.log(`[Metrics] Remote asset ${asset.id} error after ${diff}ms (Concurrent: ${activeLoadRef.current}):`, e.error || e);
                                }
                        }}
                    />
                ) : (
                    // No usable URI yet (e.g. remote asset whose hash hasn't synced down) —
                    // show the placeholder tile instead of handing Glide an empty source.
                    <View style={styles.image} />
                )}
                <StatusIcon item={asset} currentAssetId={currentAssetId} activeAssetIds={activeAssetIds} />
                {isLivePhoto(asset, SyncService.remoteTree) ? (
                    <View style={styles.livePhotoBadge}>
                        <LivePhotoIcon size={12} color="#fff" />
                    </View>
                ) : null}
                {asset.isFavorite ? (
                    <View style={{ position: 'absolute', bottom: 5, right: 5, backgroundColor: 'rgba(0,0,0,0.4)', borderRadius: 12, padding: 4 }}>
                        <Heart color="#ef4444" fill="#ef4444" size={14} />
                    </View>
                ) : null}
                {asset.isOcrMatch ? (
                    <View style={styles.ocrBadge}>
                        <ScanText color="#fff" size={10} style={{ marginRight: 2 }} />
                        <Text style={styles.ocrBadgeText}>{t('Text Match')}</Text>
                    </View>
                ) : null}
                {asset.mediaType === 'video' ? (
                    <View style={[styles.imageOverlay, styles.videoOverlay]}>
                        <PlayCircle color="#fff" size={32} />
                    </View>
                ) : null}
                {asset.status === 'remote' ? (
                    <View style={[styles.imageOverlay, { backgroundColor: 'rgba(0,0,0,0.1)' }]} />
                ) : null}
                {matchLabel ? (
                    <View style={styles.scoreBadge}>
                        <Text style={styles.scoreText}>{matchLabel}</Text>
                    </View>
                ) : null}
                {debugMode ? (
                    <View style={styles.debugOverlay}>
                        <Text style={styles.debugText}>{asset.status[0].toUpperCase()}</Text>
                        <Text style={styles.debugText}>
                          {asset.hash ? asset.hash.substring(0, 6) : 'hash?'} 
                        </Text>
                    </View>
                ) : null}
            </TouchableOpacity>
        );
    }, (prevProps, nextProps) => {
        if (
            prevProps.asset.id !== nextProps.asset.id || 
            prevProps.asset.status !== nextProps.asset.status ||
            prevProps.asset.hash !== nextProps.asset.hash ||
            prevProps.asset.uri !== nextProps.asset.uri ||
            prevProps.asset.score !== nextProps.asset.score ||
            prevProps.asset.isPHash !== nextProps.asset.isPHash ||
            prevProps.asset.filterOnly !== nextProps.asset.filterOnly ||
            prevProps.asset.isOcrMatch !== nextProps.asset.isOcrMatch ||
            prevProps.source !== nextProps.source ||
            prevProps.globalIndex !== nextProps.globalIndex
        ) return false;
        if (prevProps.debugMode !== nextProps.debugMode) return false;
        if (prevProps.serverEpoch !== nextProps.serverEpoch) return false;
        if (prevProps.currentAssetId !== nextProps.currentAssetId && (prevProps.asset.id === prevProps.currentAssetId || prevProps.asset.id === nextProps.currentAssetId)) return false;
        
        const prevActive = prevProps.activeAssetIds || [];
        const nextActive = nextProps.activeAssetIds || [];
        const wasActive = prevActive.includes(prevProps.asset.id);
        const isActive = nextActive.includes(nextProps.asset.id);
        if (wasActive !== isActive) return false;

        return true;
    });

    const TimelineRow = memo(function TimelineRow({ item, navigation, debugMode, currentAssetId, activeAssetIds, activeLoadCountRef, source, serverEpoch }) { return (
        <View style={styles.row}>
            {item.items.map((asset, index) => (
                <RenderAsset
                    key={`col-${index}`}
                    asset={asset}
                    globalIndex={asset.globalIndex}
                    navigation={navigation}
                    debugMode={debugMode}
                    currentAssetId={currentAssetId}
                    activeAssetIds={activeAssetIds}
                    activeLoadRef={activeLoadCountRef}
                    source={source}
                    serverEpoch={serverEpoch}
                />
            ))}
            {Array.from({ length: COLUMN_COUNT - item.items.length }).map((_, i) => (
                <View key={`empty-${i}`} style={styles.itemContainer} />
            ))}
        </View>
    ); }, (prevProps, nextProps) => {
        if (prevProps.debugMode !== nextProps.debugMode) return false;
        if (prevProps.source !== nextProps.source) return false;
        if (prevProps.serverEpoch !== nextProps.serverEpoch) return false;

        const prevItems = prevProps.item.items;
        const nextItems = nextProps.item.items;

        if (prevItems.length !== nextItems.length) return false;
        for (let i = 0; i < prevItems.length; i++) {
            if (prevItems[i].id !== nextItems[i].id ||
                prevItems[i].status !== nextItems[i].status ||
                prevItems[i].hash !== nextItems[i].hash ||
                prevItems[i].uri !== nextItems[i].uri ||
                prevItems[i].score !== nextItems[i].score ||
                prevItems[i].isPHash !== nextItems[i].isPHash ||
                prevItems[i].filterOnly !== nextItems[i].filterOnly ||
                prevItems[i].isOcrMatch !== nextItems[i].isOcrMatch ||
                prevItems[i].globalIndex !== nextItems[i].globalIndex) {
                return false;
            }
        }

        if (prevProps.currentAssetId !== nextProps.currentAssetId) {
            const hasOldCurrent = prevItems.some(asset => asset.id === prevProps.currentAssetId);
            const hasNewCurrent = nextItems.some(asset => asset.id === nextProps.currentAssetId);
            if (hasOldCurrent || hasNewCurrent) return false;
        }

        const prevActive = prevProps.activeAssetIds || [];
        const nextActive = nextProps.activeAssetIds || [];
        for (const asset of nextItems) {
            const wasActive = prevActive.includes(asset.id);
            const isActive = nextActive.includes(asset.id);
            if (wasActive !== isActive) return false;
        }

        return true;
    });

    const renderItem = useCallback(({ item, extraData }) => {
        if (item.type === 'header') {
            return (
                <View style={styles.dateHeaderContainer}>
                    <Text style={styles.dateHeaderText}>{item.title}</Text>
                </View>
            );
        }
        return (
            <TimelineRow 
                item={item}
                navigation={navigation}
                debugMode={extraData?.debugMode || false}
                currentAssetId={extraData?.currentAssetId || null}
                activeAssetIds={extraData?.activeAssetIds || []}
                isScrubbing={extraData?.isScrubbing || false}
                activeLoadCountRef={globalActiveLoadCount}
                source={extraData?.source || 'gallery'}
                serverEpoch={extraData?.serverEpoch || 0}
            />
        );
    }, [navigation]);

    const smoothOverallProgress = useMemo(() => {
        if (!backupState || backupState.totalCount === 0) return 1;
        
        const completed = backupState.completedCount || 0;
        let activeFractionSum = 0;
        
        if (activeUploads) {
            for (const key in activeUploads) {
                activeFractionSum += (activeUploads[key] || 0);
            }
        }
        
        const totalProgress = (completed + activeFractionSum) / backupState.totalCount;
        return Math.min(1, Math.max(0, totalProgress));
    }, [backupState.completedCount, backupState.totalCount, activeUploads]);

    // Distinguish "can't reach the home server" from real errors, so a Wi-Fi/NAS
    // hiccup reads as reassuring status rather than an alarming failure.
    const isOfflineError = useMemo(() => {
        if (!error) return false;
        return /network error|timeout|econnrefused|econnaborted|enotfound|failed to fetch|net::err|unable to resolve host/i.test(error);
    }, [error]);

    // Plain-language stand-in for the raw error string — the raw text is still
    // reachable via "Details" for anyone who needs to report it.
    const friendlyError = useMemo(() => {
        if (!error) return null;
        if (/401|unauthoriz/i.test(error)) return t('Your session expired — please log in again.');
        return t('Something went wrong while checking your library.');
    }, [error, t]);

    const flashListExtraData = useMemo(() => ({
        isScrubbing,
        currentAssetId: backupState.currentAssetId,
        activeAssetIds: backupState.activeAssetIds,
        debugMode,
        serverEpoch,
        source: isSearching && (searchTokens.length > 0 || searchQuery.trim() !== '') ? 'search' : 'gallery'
    }), [isScrubbing, backupState.currentAssetId, backupState.activeAssetIds, debugMode, serverEpoch, isSearching, searchQuery, searchTokens]);

    const renderOnThisDay = () => {
        if (!onThisDayAssets || onThisDayAssets.length === 0 || isSearching) return null;

        return (
            <View style={styles.onThisDayContainer}>
                <View style={styles.onThisDayHeaderRow}>
                    <Text style={styles.onThisDayTitle}>{t('On This Day')}</Text>
                </View>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.onThisDayScrollContent}>
                    {onThisDayAssets.map((asset, index) => (
                        <OnThisDayTile
                            key={asset.id}
                            asset={asset}
                            index={index}
                            navigation={navigation}
                            serverEpoch={serverEpoch}
                            safeUri={safeUri}
                            styles={styles}
                        />
                    ))}
                </ScrollView>
            </View>
        );
    };

    const removeToken = (tokenId) => {
        setSearchTokens(prev => prev.filter(t => t.id !== tokenId));
    };

    const renderSuggestions = () => {
        const locations = suggestions.filter(s => s.type === 'location');
        const times = suggestions.filter(s => s.type === 'time');
        const semantics = suggestions.filter(s => s.type === 'semantic');

        const selectSuggestion = (item) => {
            hideSuggestionsUntilFocusRef.current = true;
            Keyboard.dismiss();

            if (!searchTokens.some(t => t.type === item.type && t.value === item.value)) {
                setSearchTokens(prev => [...prev, {
                    id: item.id,
                    type: item.type,
                    value: item.value,
                    extra: item.extra
                }]);
            }
            
            const q = searchQuery.trim().toLowerCase();
            const pinyinMatch = pinyin(q, { toneType: 'none', type: 'array' }).join('');

            if (q === '' || 
                item.label.toLowerCase().includes(q) || 
                item.value.toLowerCase().includes(q) ||
                item.label.toLowerCase().includes(pinyinMatch) ||
                item.value.toLowerCase().includes(pinyinMatch)) {
                setSearchQuery('');
            }
            
            setSuggestionTrigger(prev => prev + 1);
        };

        return (
            <View style={styles.suggestionsContent}>
                {locations.length > 0 && (
                    <View style={styles.suggestionSection}>
                        <Text style={styles.suggestionSectionHeader}>{t('Locations')}</Text>
                        {locations.map((item) => (
                            <TouchableOpacity key={item.id} style={styles.suggestionItem} onPress={() => selectSuggestion(item)}>
                                <MapPin size={16} color="#007AFF" style={styles.suggestionIcon} />
                                <Text style={styles.suggestionItemText}>{item.label}</Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                )}

                {times.length > 0 && (
                    <View style={styles.suggestionSection}>
                        <Text style={styles.suggestionSectionHeader}>{t('Time')}</Text>
                        {times.map((item) => (
                            <TouchableOpacity key={item.id} style={styles.suggestionItem} onPress={() => selectSuggestion(item)}>
                                <Calendar size={16} color="#007AFF" style={styles.suggestionIcon} />
                                <Text style={styles.suggestionItemText}>{item.label}</Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                )}

                {semantics.length > 0 && (
                    <View style={styles.suggestionSection}>
                        <Text style={styles.suggestionSectionHeader}>{t('Scenes & Objects')}</Text>
                        {semantics.map((item) => (
                            <TouchableOpacity key={item.id} style={styles.suggestionItem} onPress={() => selectSuggestion(item)}>
                                <Search size={16} color="#007AFF" style={styles.suggestionIcon} />
                                <Text style={styles.suggestionItemText}>{item.label}</Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                )}
            </View>
        );
    };

    const handleKeyPress = ({ nativeEvent }) => {
        if (nativeEvent.key === 'Backspace' && searchQuery === '' && searchTokens.length > 0) {
            setSearchTokens(prev => prev.slice(0, -1));
        }
    };

    return (
        <View style={styles.container}>
            {debugMode && debugLogs.length > 0 && (
                <View style={styles.debugLogOverlay} pointerEvents="none">
                    <ScrollView showsVerticalScrollIndicator={false}>
                        {debugLogs.map((log, i) => (
                            <Text key={i} style={styles.debugLogText}>{log}</Text>
                        ))}
                    </ScrollView>
                </View>
            )}
            {isSearching ? (
                <View 
                    style={{ backgroundColor: '#fff', zIndex: 10 }}
                    onLayout={(e) => {
                        const { height } = e.nativeEvent.layout;
                        if (height > 0) setHeaderHeight(height);
                    }}
                >
                    <View style={styles.searchHeader}>
                        <View style={styles.searchBarContainer}>
                            <Search size={18} color="#999" style={styles.searchIcon} />
                            {searchTokens.length > 0 && (
                                <ScrollView
                                    horizontal
                                    showsHorizontalScrollIndicator={false}
                                    keyboardShouldPersistTaps="handled"
                                    style={styles.tokensScrollView}
                                    contentContainerStyle={styles.tokensScrollContent}
                                >
                                    {searchTokens.map(token => {
                                        let prefix = '';
                                        if (token.type === 'location') prefix = '📍 ';
                                        else if (token.type === 'time') prefix = '📅 ';
                                        else if (token.type === 'semantic') prefix = '🔍 ';
                                        const tagLabel = token.type !== 'location' && TAGS_BY_QUERY.get(token.value);
                                        const translated = tagLabel && t(tagLabel);
                                        const label = translated && translated !== tagLabel ? translated : token.value;
                                        
                                        return (
                                            <TouchableOpacity 
                                                key={token.id} 
                                                style={styles.tokenChip} 
                                                onPress={() => removeToken(token.id)}
                                                activeOpacity={0.7}
                                            >
                                                <Text style={styles.tokenChipText}>{prefix}{label}</Text>
                                                <View style={styles.tokenChipClose}>
                                                    <X size={10} color="#007AFF" />
                                                </View>
                                            </TouchableOpacity>
                                        );
                                    })}
                                </ScrollView>
                            )}
                            <TextInput
                                style={styles.searchInput}
                                placeholder={searchTokens.length > 0 ? '' : t('Search (e.g. cat 2023)...')}
                                placeholderTextColor="#8E8E93"
                                value={searchQuery}
                                onChangeText={setSearchQuery}
                                autoFocus
                                clearButtonMode="while-editing"
                                returnKeyType="search"
                                onKeyPress={handleKeyPress}
                                onSubmitEditing={() => setSuggestions([])}
                                onFocus={() => {
                                    hideSuggestionsUntilFocusRef.current = false;
                                    setSuggestionTrigger(prev => prev + 1);
                                }}
                                onTouchStart={() => {
                                    hideSuggestionsUntilFocusRef.current = false;
                                    setSuggestionTrigger(prev => prev + 1);
                                }}
                            />
                            {isSearchLoading && timelineData.length > 0 ? (
                                <ActivityIndicator size="small" color="#007AFF" style={styles.searchLoadingIndicator} />
                            ) : null}
                        </View>
                        <TouchableOpacity 
                            onPress={() => {
                                Keyboard.dismiss();
                                setIsSearching(false);
                                setSearchQuery('');
                                setSearchTokens([]);
                                setSearchResults([]);
                                setSuggestions([]);
                            }} 
                            style={styles.cancelButton}
                        >
                            <Text style={styles.cancelButtonText}>{t('Cancel')}</Text>
                        </TouchableOpacity>
                    </View>

                    {/* Tags Layout: Two Rows for Better UX */}
                    <View style={styles.tagsWrapper}>
                        {/* Time Tags Row */}
                        <ScrollView 
                            horizontal 
                            showsHorizontalScrollIndicator={false} 
                            keyboardShouldPersistTaps="handled"
                            style={styles.tagsContainer}
                            contentContainerStyle={styles.tagsContent}
                        >
                            {TIME_TAGS.map((tag, idx) => {
                                const isActive = searchTokens.some(t => t.type === tag.type && t.value === tag.query);
                                return (
                                    <TouchableOpacity 
                                        key={`time-${idx}`} 
                                        style={[styles.tagButton, isActive && styles.tagButtonActive]}
                                        onPress={() => handleTagPress(tag)}
                                    >
                                        <Text style={[styles.tagText, isActive && styles.tagTextActive]}>
                                            📅 {t(tag.label)}
                                        </Text>
                                    </TouchableOpacity>
                                );
                            })}
                        </ScrollView>

                        {/* Semantic Tags Row */}
                        <ScrollView 
                            horizontal 
                            showsHorizontalScrollIndicator={false} 
                            keyboardShouldPersistTaps="handled"
                            style={[styles.tagsContainer, { marginTop: 8 }]}
                            contentContainerStyle={styles.tagsContent}
                        >
                            {SMART_TAGS.map((tag, idx) => {
                                const semanticTag = {...tag, type: 'semantic'};
                                const isActive = searchTokens.some(t => t.type === semanticTag.type && t.value === semanticTag.query);
                                return (
                                    <TouchableOpacity 
                                        key={`semantic-${idx}`} 
                                        style={[styles.tagButton, isActive && styles.tagButtonActive]}
                                        onPress={() => handleTagPress(semanticTag)}
                                    >
                                        <Text style={[styles.tagText, isActive && styles.tagTextActive]}>
                                            {semanticTag.icon} {t(semanticTag.label)}
                                        </Text>
                                    </TouchableOpacity>
                                );
                            })}
                        </ScrollView>
                    </View>
                </View>
            ) : (
                <View style={styles.header}>
                    <View style={{ flex: 1 }}>
                        <Text style={styles.title} numberOfLines={1} adjustsFontSizeToFit>Lomorage</Text>
                        <Text style={styles.subtitle}>
                            {t('{{count}} items', { count: assets.length.toLocaleString(locale) })}
                            {syncing ? ` • ${t('Checking your library…')}` : isOfflineError ? ` • ${t('Server offline')}` : error ? ` • ${t('Error')}` : ''}
                        </Text>
                        {syncing && showScanHint ? (
                            <Text style={styles.progressText}>{t('First-time setup can take a few minutes')}</Text>
                        ) : null}
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                        {syncing ? <ActivityIndicator size="small" color="#007AFF" style={{ marginRight: 10 }} /> : null}
                        
                        {(backupState.totalCount > 0 || backupState.isBackingUp) && (
                            <TouchableOpacity
                                accessibilityRole="button"
                                accessibilityLabel={t('Backup Status')}
                                onPress={() => setBottomSheetVisible(true)} 
                                style={{ marginRight: 15, width: 36, height: 36, justifyContent: 'center', alignItems: 'center' }}
                            >
                                <Cloud size={24} color={backupState.isPaused ? '#999' : '#007AFF'} />
                                {backupState.pendingCount > 0 ? (
                                    <View style={{ width: 24, height: 4, backgroundColor: '#E5E5EA', borderRadius: 2, marginTop: 4, overflow: 'hidden' }}>
                                        <View style={{ height: '100%', backgroundColor: backupState.isPaused ? '#999' : '#007AFF', width: `${smoothOverallProgress * 100}%` }} />
                                    </View>
                                ) : (
                                    <View style={{ position: 'absolute', right: -2, bottom: -2, backgroundColor: '#fff', borderRadius: 8 }}>
                                        <CheckCircle size={14} color="#34C759" />
                                    </View>
                                )}
                            </TouchableOpacity>
                        )}

                        {proGate.showEntry && (
                            <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('Search')} onPress={() => proGate.open('search', () => setIsSearching(true))} style={{ marginRight: 15, padding: 4 }}>
                                <Search size={24} color="#333" />
                            </TouchableOpacity>
                        )}

                        {proGate.showEntry && (
                            <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('Photo Map')} onPress={() => proGate.open('map', () => navigation.navigate('PhotoMap'))} style={{ marginRight: 15, padding: 4 }}>
                                <MapPin size={24} color="#333" />
                            </TouchableOpacity>
                        )}

                        <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('Settings')} onPress={() => navigation.navigate('Settings')} style={styles.settingsButton}>
                            <SettingsIcon size={24} color="#333" />
                        </TouchableOpacity>
                    </View>
                </View>
            )}

            {/* REMOVED BIG BANNER FOR OPTION A */}

            {(permissionStatus === 'priming' || permissionStatus === 'denied') ? (
                <View style={styles.permissionScreen}>
                    <View style={[styles.permissionIconCircle, permissionStatus === 'denied' && styles.permissionIconCircleDenied]}>
                        <ImagesIcon size={36} color={permissionStatus === 'denied' ? '#B45309' : '#007AFF'} />
                    </View>
                    {permissionStatus === 'priming' ? (
                        <>
                            <Text style={styles.permissionTitle}>{t('Access your photos')}</Text>
                            <Text style={styles.permissionText}>
                                {t('Lomorage needs to see your photo library to back it up to your own server. Nothing uploads until you allow it, and it never leaves your server.')}
                            </Text>
                            <TouchableOpacity style={styles.button} onPress={() => loadAndSync(true)}>
                                <Text style={styles.buttonText}>{t('Continue')}</Text>
                            </TouchableOpacity>
                        </>
                    ) : (
                        <>
                            <Text style={styles.permissionTitle}>{t('Photo access is off')}</Text>
                            <Text style={styles.permissionText}>
                                {t('Lomorage can\'t back up your photos without access to your library. Turn it on in Settings, then come back here.')}
                            </Text>
                            <TouchableOpacity style={styles.button} onPress={() => Linking.openSettings()}>
                                <Text style={styles.buttonText}>{t('Open Settings')}</Text>
                            </TouchableOpacity>
                        </>
                    )}
                </View>
            ) : (
            <>
            {error ? (
                isOfflineError ? (
                    <View style={styles.offlineBanner}>
                        <WifiOff size={16} color="#5B7290" />
                        <View style={{ flex: 1, marginLeft: 10 }}>
                            <Text style={styles.offlineTitle}>{t('Can\'t reach your server')}</Text>
                            <Text style={styles.offlineSubtext}>{t('Your local photos are safe on this phone — we\'ll keep backing up automatically once it\'s back.')}</Text>
                        </View>
                        <TouchableOpacity onPress={() => loadAndSync()} style={styles.offlineRetryButton}>
                            <Text style={styles.offlineRetryText}>{t('Retry')}</Text>
                        </TouchableOpacity>
                    </View>
                ) : (
                    <View style={styles.errorBanner}>
                        <Text style={styles.errorText} numberOfLines={1}>{friendlyError}</Text>
                        <TouchableOpacity onPress={() => Alert.alert(t('Error details'), error)} style={{ marginLeft: 10, paddingVertical: 6 }}>
                            <Text style={[styles.retryText, { color: '#D32F2F' }]}>{t('Details')}</Text>
                        </TouchableOpacity>
                        <TouchableOpacity onPress={() => loadAndSync()} style={styles.retryButton}>
                            <Text style={styles.retryText}>{t('Retry')}</Text>
                        </TouchableOpacity>
                    </View>
                )
            ) : null}

            {(loading && assets.length === 0) ? (
                <View style={styles.centered}>
                    <ActivityIndicator size="large" color="#007AFF" />
                    <Text style={styles.loadingText}>{t('Loading your gallery...')}</Text>
                </View>
            ) : (
                <View 
                    style={{ flex: 1 }}
                    ref={containerRef}
                    onLayout={() => {
                        containerRef.current?.measureInWindow((x, y, width, height) => {
                            scrubberPageYRef.current = y;
                            containerHeightRef.current = height;
                        });
                    }}
                >
                    {hasLimitedPhotoAccess && !isSearching && (
                        <LimitedPhotoAccessBanner
                            accessibleCount={limitedAccessCount}
                            onManage={manageLimitedPhotoAccess}
                            styles={styles}
                        />
                    )}
                    {!freeUpSpaceInfo.visible && firstBackupPending && !isSearching && (
                        <FirstBackupCard
                            t={t}
                            styles={styles}
                            onOpen={() => setFirstBackupProgressVisible(true)}
                        />
                    )}
                    {!freeUpSpaceInfo.visible && !firstBackupPending && showAiTip && !isSearching && (
                        <AiIndexingTipBanner styles={styles} onDismiss={dismissAiTip} t={t} />
                    )}
                    {!freeUpSpaceInfo.visible && !firstBackupPending && !showAiTip && showBatteryTip && !isSearching && (
                        <BatteryOptimizationTipBanner styles={styles} onOpenSettings={openBatterySettings} onDismiss={dismissBatteryTip} t={t} />
                    )}
                    {freeUpSpaceInfo.visible && !isSearching && (
                        <SwipeableBanner
                            info={freeUpSpaceInfo} 
                            styles={styles} 
                            onPress={() => navigation.navigate('FreeUpSpace')} 
                            onDismiss={async () => {
                                setFreeUpSpaceInfo(prev => ({ ...prev, visible: false }));
                                try {
                                    await SecureStore.setItemAsync('lastBannerDismissed', Date.now().toString());
                                } catch (e) {
                                    console.error('[HomeScreen] Error saving dismiss state:', e);
                                }
                            }}
                        />
                    )}
                    <FlashList
                        ref={listRef}
                        data={timelineData}
                        extraData={flashListExtraData}
                        renderItem={renderItem}
                        ListHeaderComponent={renderOnThisDay()}
                        keyExtractor={item => item.id}
                        stickyHeaderIndices={stickyHeaderIndices}
                        getItemType={(item) => item.type}
                        estimatedItemSize={ITEM_SIZE}
                        drawDistance={ITEM_SIZE * 6}
                        showsVerticalScrollIndicator={false}
                        scrollEventThrottle={16}
                        onScroll={(e) => {
                            if (isScrubbingRef.current || !containerHeightRef.current) return;
                            const { y } = e.nativeEvent.contentOffset;
                            const max = e.nativeEvent.contentSize.height - e.nativeEvent.layoutMeasurement.height;
                            if (max > 0) {
                                const p = Math.max(0, Math.min(1, y / max));
                                scrubThumbY.setValue(p * (containerHeightRef.current - 40));
                            }
                        }}
                        refreshControl={
                            <RefreshControl refreshing={loading} onRefresh={loadAndSync} />
                        }
                        ListEmptyComponent={
                            <View style={styles.centered}>
                                {isSearchLoading ? (
                                    <View style={{ alignItems: 'center' }}>
                                        <ActivityIndicator size="small" color="#007AFF" style={{ marginBottom: 8 }} />
                                        <Text style={{ color: '#8e8e93', fontSize: 14 }}>{t('Searching...')}</Text>
                                    </View>
                                ) : (
                                    <Text style={{ color: '#8e8e93', fontSize: 15 }}>{t('No photos found.')}</Text>
                                )}
                            </View>
                        }
                    />

                    {timelineData.length > 30 && (
                        <View style={[styles.scrubberContainer, isScrubbing && styles.scrubberContainerActive]} {...panResponder.panHandlers}>
                            <View style={styles.scrubberTrack} />
                            <Animated.View style={[styles.scrubberThumb, { transform: [{ translateY: scrubThumbY }] }]} />
                        </View>
                    )}

                    {isScrubbing && (
                        <Animated.View style={[styles.scrubberTooltip, { transform: [{ translateY: scrubTooltipY }] }]}>
                            <Text style={styles.scrubberTooltipText}>{scrubText}</Text>
                        </Animated.View>
                    )}
                </View>
            )}
            </>
            )}

            {isSearching && suggestions.length > 0 && (
                <View style={[styles.suggestionsDropdown, { top: headerHeight }]}>
                    <ScrollView keyboardShouldPersistTaps="handled">
                        {renderSuggestions()}
                    </ScrollView>
                </View>
            )}

            <Modal
                visible={firstBackupPending && firstBackupProgressVisible}
                animationType="slide"
                presentationStyle="fullScreen"
                onRequestClose={() => setFirstBackupProgressVisible(false)}
            >
                <View style={styles.firstBackupProgressScreen}>
                    <View style={styles.firstBackupProgressHeader}>
                        <Text style={styles.firstBackupProgressHeaderTitle}>{t('First Backup')}</Text>
                        <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('Close')} onPress={() => setFirstBackupProgressVisible(false)} style={styles.firstBackupCloseButton}>
                            <X size={24} color="#1C1C1E" />
                        </TouchableOpacity>
                    </View>

                    <View style={styles.firstBackupProgressContent}>
                        <View style={styles.firstBackupCloudCircle}>
                            <UploadCloud size={42} color="#007AFF" />
                        </View>
                        <Text style={styles.firstBackupProgressTitle}>
                            {backupState.isPaused
                                ? t('Your backup is paused')
                                : backupState.totalCount > 0
                                    ? t('Keep Lomorage open')
                                    : t('Preparing your first backup')}
                        </Text>
                        <Text style={styles.firstBackupProgressGuidance}>
                            {t('Switching apps pauses backup on iPhone. Leave this screen open while you\'re on Wi-Fi, preferably with your charger connected.')}
                        </Text>

                        <Text style={styles.firstBackupProgressCount}>
                            {backupState.totalCount > 0
                                ? t('{{done}} of {{total}} uploaded', {
                                    done: (backupState.completedCount || 0).toLocaleString(locale),
                                    total: backupState.totalCount.toLocaleString(locale),
                                })
                                : t('Finding photos to back up…')}
                        </Text>
                        <View style={styles.firstBackupProgressTrack}>
                            <View style={[styles.firstBackupProgressFill, { width: `${backupState.totalCount > 0 ? smoothOverallProgress * 100 : 0}%` }]} />
                        </View>
                        <Text style={styles.firstBackupProgressPercent}>
                            {backupState.totalCount > 0 ? `${Math.round(smoothOverallProgress * 100)}%` : t('Preparing…')}
                        </Text>

                        <View style={styles.firstBackupChecklist}>
                            <Text style={styles.firstBackupChecklistItem}>{t('① Stay connected to Wi-Fi')}</Text>
                            <Text style={styles.firstBackupChecklistItem}>{t('② Plug in your charger')}</Text>
                            <Text style={styles.firstBackupChecklistItem}>{t('③ Keep Lomorage open overnight')}</Text>
                        </View>

                        {backupState.isPaused ? (
                            <TouchableOpacity style={styles.firstBackupPrimaryButton} onPress={() => AutoBackupManager.resume()}>
                                <Text style={styles.firstBackupPrimaryButtonText}>{t('Resume backup')}</Text>
                            </TouchableOpacity>
                        ) : (
                            <Text style={styles.firstBackupReassurance}>{t('Lomorage will keep this screen awake and request extra background time from iOS while your first backup runs.')}</Text>
                        )}
                    </View>
                </View>
            </Modal>

            <Modal visible={isBottomSheetVisible} transparent animationType="slide" onRequestClose={() => setBottomSheetVisible(false)}>
                <View style={styles.bottomSheetOverlay}>
                    <TouchableOpacity style={styles.bottomSheetDismissArea} onPress={() => setBottomSheetVisible(false)} />
                    <View style={styles.bottomSheetContainer}>
                        <View style={styles.bottomSheetHeaderModal}>
                            <Text style={styles.bottomSheetTitle}>{t('Backup Status')}</Text>
                            <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('Close')} onPress={() => setBottomSheetVisible(false)} style={{ padding: 4 }}>
                                <X size={24} color="#333" />
                            </TouchableOpacity>
                        </View>
                        
                        <View style={styles.bottomSheetSummary}>
                            <View style={{ flex: 1 }}>
                                <Text style={styles.bottomSheetSummaryText}>
                                    {backupState.isPaused
                                        ? (backupState.pauseReason
                                            ? t('⏸ Paused — {{reason}}', { reason: describeBackupPause(backupState.pauseReason, t) })
                                            : t('⏸ Paused'))
                                        : backupState.pendingCount > 0
                                            ? (backupState.totalCount > 0
                                                ? t('☁️ Backing up {{done}} of {{total}} photos', {
                                                    done: (backupState.totalCount - backupState.pendingCount).toLocaleString(locale),
                                                    total: backupState.totalCount.toLocaleString(locale),
                                                })
                                                : t('☁️ Backing up… {{percent}}%', { percent: Math.round(smoothOverallProgress * 100) }))
                                            : t('Backup complete')}
                                </Text>
                                {backupState.isPaused ? (
                                    <Text style={{ fontSize: 13, color: backupState.retryMessage ? '#FF3B30' : '#888', marginTop: 4 }}>
                                        {backupState.retryMessage
                                            ? describeBackupPause(backupState.retryMessage, t)
                                            : t(backupState.pendingCount === 1 ? '{{count}} photo waiting' : '{{count}} photos waiting', {
                                                count: backupState.pendingCount.toLocaleString(locale),
                                            })}
                                    </Text>
                                ) : backupState.pendingCount > 0 ? (
                                    <Text style={{ fontSize: 13, color: '#888', marginTop: 4 }}>
                                        {t('Keeping your originals safe on your Lomorage server')}
                                    </Text>
                                ) : (
                                    <TouchableOpacity
                                        onPress={() => { setBottomSheetVisible(false); navigation.navigate('BackupSummary'); }}
                                        accessibilityRole="button"
                                    >
                                        <Text style={{ fontSize: 14, color: '#007AFF', marginTop: 6 }}>{t('See what\'s safe on your computer ›')}</Text>
                                    </TouchableOpacity>
                                )}
                            </View>
                            {backupState.pendingCount > 0 && (
                                backupState.isPaused ? (
                                    <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('Resume backup')} onPress={() => AutoBackupManager.resume()} style={styles.playPauseBtn}>
                                        <PlayCircle size={28} color="#007AFF" />
                                    </TouchableOpacity>
                                ) : (
                                    <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('Pause backup')} onPress={() => AutoBackupManager.pause()} style={styles.playPauseBtn}>
                                        <PauseCircle size={28} color="#007AFF" />
                                    </TouchableOpacity>
                                )
                            )}
                        </View>

                        <Animated.ScrollView style={{ maxHeight: 350, paddingHorizontal: 20 }}>
                            {backupState.activeAssetIds && backupState.activeAssetIds.map(assetId => {
                                const asset = assets.find(a => a.id === assetId);
                                if (!asset) return null;
                                const prog = activeUploads[assetId] || 0;
                                const stats = uploadStats[assetId];
                                const sizeStr = stats && stats.totalBytes ? formatBytes(stats.totalBytes) : '';
                                const speedStr = stats && stats.speed ? formatSpeed(stats.speed) : '';
                                const statsText = [sizeStr, speedStr].filter(Boolean).join(' • ');
                                return (
                                    <View key={asset.id} style={styles.activeUploadRow}>
                                        <Image source={{ uri: safeUri(asset.uri, asset.mediaType) }} style={styles.activeUploadThumb} cachePolicy={GRID_IMAGE_CACHE_POLICY} />
                                        <View style={{ flex: 1, marginLeft: 12 }}>
                                            <Text style={styles.activeUploadName} numberOfLines={1}>{asset.filename || asset.id}</Text>
                                            {statsText ? (
                                                <Text style={styles.activeUploadStatsText} numberOfLines={1}>{statsText}</Text>
                                            ) : null}
                                            <View style={styles.progressBarBgSmall}>
                                                <View style={[styles.progressBarFillSmall, { width: `${prog * 100}%` }]} />
                                            </View>
                                        </View>
                                        <Text style={styles.activeUploadProgText}>{Math.round(prog * 100)}%</Text>
                                    </View>
                                );
                            })}
                            {(!backupState.activeAssetIds || backupState.activeAssetIds.length === 0) && !backupState.isPaused && backupState.pendingCount > 0 && (
                                <Text style={styles.emptyStateText}>{t('Preparing uploads...')}</Text>
                            )}
                            {backupState.totalCount > 0 && backupState.pendingCount === 0 && (
                                <Text style={styles.emptyStateText}>{t('All items are safely backed up to Lomorage.')}</Text>
                            )}
                        </Animated.ScrollView>
                    </View>
                </View>
            </Modal>

            {/* AI Processing Pill — Google Photos style, non-intrusive. Tap to see what's happening and why. */}
            {aiStatus && !liteMode && (
                <Animated.View style={[styles.aiPill, { opacity: aiPillOpacity }]} pointerEvents="auto">
                    <TouchableOpacity
                        onPress={() => navigation.navigate('Settings', { scrollToSection: 'ai' })}
                        activeOpacity={0.7}
                        style={{ flexDirection: 'row', alignItems: 'center' }}
                    >
                        {aiStatus.isProcessing ? (
                            <ActivityIndicator size="small" color="#fff" style={{ marginRight: 8 }} />
                        ) : (
                            <Text style={{ fontSize: 14, marginRight: 6 }}>✓</Text>
                        )}
                        <Text style={styles.aiPillText} numberOfLines={1}>
                            {aiStatus.isProcessing
                                ? describeAiStatus(aiStatus, t, locale)
                                : t('Search index up to date')}
                        </Text>
                        {aiStatus.isProcessing && <DirectionalIcon icon={ChevronRight} size={14} color="rgba(255,255,255,0.6)" style={{ marginLeft: 4 }} />}
                    </TouchableOpacity>
                </Animated.View>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: '#fff',
    },
    debugLogOverlay: {
        position: 'absolute',
        top: 100,
        left: 10,
        right: 10,
        height: 250,
        backgroundColor: 'rgba(0, 0, 0, 0.7)',
        borderRadius: 8,
        padding: 10,
        zIndex: 9999,
    },
    debugLogText: {
        color: '#00FF00',
        fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
        fontSize: 10,
        marginBottom: 2,
    },
    smartBannerContainer: {
        position: 'relative',
        marginHorizontal: 15,
        marginTop: 10,
        marginBottom: 5,
    },
    smartBanner: {
        backgroundColor: '#F2F2F7',
        padding: 12,
        paddingRight: 32,
        borderRadius: 12,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    smartBannerContent: {
        flex: 1,
    },
    smartBannerTitle: {
        fontSize: 15,
        fontWeight: 'bold',
        color: '#1a1a1a',
        marginBottom: 2,
    },
    smartBannerText: {
        fontSize: 13,
        color: '#666',
        paddingRight: 8,
    },
    smartBannerButton: {
        backgroundColor: '#007AFF',
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 16,
        marginLeft: 8,
    },
    smartBannerButtonText: {
        color: '#fff',
        fontSize: 13,
        fontWeight: 'bold',
    },
    firstBackupCardContainer: {
        marginHorizontal: 15,
        marginTop: 10,
        marginBottom: 5,
    },
    firstBackupCard: {
        backgroundColor: '#EAF3FF',
        borderColor: '#B7D7FF',
        borderWidth: 1,
        borderRadius: 16,
        padding: 16,
    },
    firstBackupEyebrow: {
        color: '#0066CC',
        fontSize: 11,
        fontWeight: '800',
        letterSpacing: 0.8,
        marginBottom: 6,
    },
    firstBackupCardTitle: {
        color: '#102A43',
        fontSize: 16,
        fontWeight: '700',
        lineHeight: 22,
    },
    firstBackupCardText: {
        color: '#486581',
        fontSize: 14,
        marginTop: 5,
    },
    firstBackupCardButton: {
        alignSelf: 'flex-start',
        backgroundColor: '#007AFF',
        borderRadius: 18,
        marginTop: 14,
        paddingHorizontal: 15,
        paddingVertical: 9,
    },
    firstBackupCardButtonText: {
        color: '#FFFFFF',
        fontSize: 13,
        fontWeight: '700',
    },
    firstBackupProgressScreen: {
        flex: 1,
        backgroundColor: '#FFFFFF',
        paddingTop: Platform.OS === 'ios' ? 50 : 20,
    },
    firstBackupProgressHeader: {
        alignItems: 'center',
        borderBottomColor: '#E5E5EA',
        borderBottomWidth: StyleSheet.hairlineWidth,
        flexDirection: 'row',
        justifyContent: 'center',
        minHeight: 52,
        paddingHorizontal: 20,
    },
    firstBackupProgressHeaderTitle: {
        color: '#1C1C1E',
        fontSize: 18,
        fontWeight: '700',
    },
    firstBackupCloseButton: {
        padding: 8,
        position: 'absolute',
        right: 12,
    },
    firstBackupProgressContent: {
        alignItems: 'center',
        flex: 1,
        paddingHorizontal: 30,
        paddingTop: 52,
    },
    firstBackupCloudCircle: {
        alignItems: 'center',
        backgroundColor: '#EAF3FF',
        borderRadius: 44,
        height: 88,
        justifyContent: 'center',
        marginBottom: 24,
        width: 88,
    },
    firstBackupProgressTitle: {
        color: '#102A43',
        fontSize: 27,
        fontWeight: '800',
        textAlign: 'center',
    },
    firstBackupProgressGuidance: {
        color: '#486581',
        fontSize: 16,
        lineHeight: 23,
        marginTop: 12,
        maxWidth: 420,
        textAlign: 'center',
    },
    firstBackupProgressCount: {
        color: '#1C1C1E',
        fontSize: 19,
        fontWeight: '700',
        marginTop: 36,
    },
    firstBackupProgressTrack: {
        backgroundColor: '#E5E5EA',
        borderRadius: 5,
        height: 10,
        marginTop: 14,
        maxWidth: 420,
        overflow: 'hidden',
        width: '100%',
    },
    firstBackupProgressFill: {
        backgroundColor: '#007AFF',
        borderRadius: 5,
        height: '100%',
    },
    firstBackupProgressPercent: {
        color: '#6B7280',
        fontSize: 13,
        marginTop: 8,
    },
    firstBackupChecklist: {
        alignSelf: 'stretch',
        backgroundColor: '#F7F9FC',
        borderRadius: 14,
        marginTop: 30,
        maxWidth: 420,
        padding: 18,
        width: '100%',
    },
    firstBackupChecklistItem: {
        color: '#334E68',
        fontSize: 15,
        lineHeight: 28,
    },
    firstBackupPrimaryButton: {
        backgroundColor: '#007AFF',
        borderRadius: 12,
        marginTop: 28,
        paddingHorizontal: 28,
        paddingVertical: 14,
    },
    firstBackupPrimaryButtonText: {
        color: '#FFFFFF',
        fontSize: 16,
        fontWeight: '700',
    },
    firstBackupReassurance: {
        color: '#6B7280',
        fontSize: 13,
        lineHeight: 18,
        marginTop: 24,
        maxWidth: 420,
        textAlign: 'center',
    },
    limitedAccessBannerContainer: {
        marginHorizontal: 15,
        marginTop: 10,
        marginBottom: 5,
    },
    limitedAccessBanner: {
        backgroundColor: '#FFF4E5',
        borderColor: '#F5C26B',
        borderWidth: 1,
        padding: 12,
        borderRadius: 12,
        flexDirection: 'row',
        alignItems: 'center',
    },
    limitedAccessBannerTitle: {
        fontSize: 15,
        fontWeight: '700',
        color: '#7A3E00',
        marginBottom: 2,
    },
    limitedAccessBannerText: {
        fontSize: 13,
        lineHeight: 18,
        color: '#7A4B16',
        paddingRight: 8,
    },
    limitedAccessBannerButton: {
        backgroundColor: '#B45309',
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 16,
        marginLeft: 8,
    },
    limitedAccessBannerButtonText: {
        color: '#fff',
        fontSize: 13,
        fontWeight: '700',
    },
    row: {
        flexDirection: 'row',
        width: '100%',
    },
    header: {
        paddingHorizontal: 20,
        paddingTop: 15,
        paddingBottom: 15,
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'flex-end',
        backgroundColor: '#fff',
    },
    title: {
        fontSize: 28,
        fontWeight: '800',
        color: '#1a1a1a',
        letterSpacing: -0.5,
    },
    subtitle: {
        fontSize: 14,
        color: '#666',
        marginTop: 2,
    },
    onThisDayContainer: {
        marginBottom: 20,
        marginTop: 10,
    },
    onThisDayHeaderRow: {
        paddingHorizontal: 16,
        marginBottom: 10,
    },
    onThisDayTitle: {
        fontSize: 18,
        fontWeight: '700',
        color: '#1a1a1a',
    },
    onThisDayScrollContent: {
        paddingHorizontal: 16,
    },
    onThisDayCard: {
        width: 120,
        height: 160,
        marginRight: 10,
        borderRadius: 12,
        overflow: 'hidden',
        backgroundColor: '#f0f0f0',
    },
    onThisDayImage: {
        width: '100%',
        height: '100%',
        resizeMode: 'cover',
    },
    onThisDayOverlay: {
        position: 'absolute',
        bottom: 0,
        left: 0,
        right: 0,
        padding: 8,
        paddingTop: 24, // Gradient effect space
        backgroundColor: 'rgba(0,0,0,0.3)', // Simple dark overlay instead of complex gradient
    },
    onThisDayText: {
        color: '#fff',
        fontSize: 13,
        fontWeight: '600',
    },
    aiPill: {
        position: 'absolute',
        bottom: 16,
        alignSelf: 'center',
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(30, 30, 30, 0.82)',
        paddingHorizontal: 16,
        paddingVertical: 9,
        borderRadius: 24,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.25,
        shadowRadius: 6,
        elevation: 6,
        maxWidth: '92%',
    },
    aiPillText: {
        color: '#fff',
        fontSize: 13,
        fontWeight: '500',
        letterSpacing: 0.1,
    },
    errorBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: '#FFEBEE',
        padding: 10,
        marginHorizontal: 15,
        borderRadius: 8,
        marginBottom: 10,
    },
    errorText: {
        flex: 1,
        color: '#D32F2F',
        fontSize: 14,
    },
    retryButton: {
        backgroundColor: '#D32F2F',
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 4,
        marginLeft: 10,
    },
    retryText: {
        color: 'white',
        fontSize: 12,
        fontWeight: 'bold',
    },
    permissionScreen: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
        paddingBottom: 80,
    },
    permissionIconCircle: {
        width: 88,
        height: 88,
        borderRadius: 44,
        backgroundColor: '#F0F7FF',
        justifyContent: 'center',
        alignItems: 'center',
        marginBottom: 20,
    },
    permissionIconCircleDenied: {
        backgroundColor: '#FEF3E2',
    },
    permissionTitle: {
        fontSize: 20,
        fontWeight: '700',
        color: '#1A202C',
        marginBottom: 10,
        textAlign: 'center',
    },
    permissionText: {
        fontSize: 15,
        lineHeight: 21,
        color: '#4A5568',
        textAlign: 'center',
        marginBottom: 24,
    },
    button: {
        backgroundColor: '#007AFF',
        height: 52,
        borderRadius: 12,
        justifyContent: 'center',
        alignItems: 'center',
        paddingHorizontal: 32,
    },
    buttonText: {
        color: '#FFFFFF',
        fontSize: 16,
        fontWeight: '700',
        letterSpacing: 0.5,
    },
    offlineBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: '#EAF1FB',
        borderWidth: 1,
        borderColor: '#D3E3F5',
        padding: 12,
        marginHorizontal: 15,
        borderRadius: 8,
        marginBottom: 10,
    },
    offlineTitle: {
        color: '#2A3B4D',
        fontSize: 13,
        fontWeight: '600',
    },
    offlineSubtext: {
        color: '#5B7290',
        fontSize: 12,
        marginTop: 2,
    },
    offlineRetryButton: {
        borderWidth: 1,
        borderColor: '#5B7290',
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 4,
        marginLeft: 10,
    },
    offlineRetryText: {
        color: '#5B7290',
        fontSize: 12,
        fontWeight: 'bold',
    },
    progressText: {
        fontSize: 12,
        color: '#999',
        marginTop: 2,
    },
    centered: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 20
    },
    loadingText: {
        marginTop: 12,
        color: '#666',
    },
    itemContainer: {
        flex: 1,
        aspectRatio: 1,
        padding: 1,
        position: 'relative',
    },
    image: {
        flex: 1,
        backgroundColor: '#f5f5f5',
    },
    imageOverlay: {
        ...StyleSheet.absoluteFillObject,
    },
    videoOverlay: {
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: 'rgba(0,0,0,0.2)',
    },
    statusIcon: {
        position: 'absolute',
        bottom: 6,
        right: 6,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.5,
        shadowRadius: 2,
        elevation: 3,
    },
    livePhotoBadge: {
        position: 'absolute',
        top: 6,
        left: 6,
        backgroundColor: 'rgba(0, 0, 0, 0.4)',
        padding: 5,
        borderRadius: 12,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.4,
        shadowRadius: 1.5,
        elevation: 3,
    },
    debugOverlay: {
        position: 'absolute',
        top: 2,
        left: 2,
        backgroundColor: 'rgba(0,0,0,0.6)',
        paddingHorizontal: 4,
        paddingVertical: 2,
        borderRadius: 4,
    },
    debugText: {
        color: '#fff',
        fontFamily: 'monospace',
        fontSize: 9,
    },
    dateHeaderContainer: {
        width: '100%',
        backgroundColor: '#fff',
        paddingHorizontal: 15,
        height: 48,
        justifyContent: 'center',
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: '#ebebeb',
    },
    dateHeaderText: {
        fontSize: 16,
        fontWeight: '700',
        color: '#1a1a1a',
    },
    scrubberContainer: {
        position: 'absolute',
        right: 0,
        top: 0,
        bottom: 0,
        width: 30,
        zIndex: 10,
    },
    scrubberTrack: {
        position: 'absolute',
        right: 6,
        top: 0,
        bottom: 0,
        width: 2,
        backgroundColor: '#E5E5EA',
    },
    scrubberThumb: {
        position: 'absolute',
        right: 4,
        top: 0,
        width: 6,
        height: 40,
        backgroundColor: '#007AFF',
        borderRadius: 4,
    },
    scrubberTooltip: {
        position: 'absolute',
        right: 40,
        top: 0,
        height: 40,
        backgroundColor: '#007AFF',
        borderRadius: 20,
        justifyContent: 'center',
        paddingHorizontal: 15,
        elevation: 5,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.3,
        shadowRadius: 4,
        zIndex: 11,
    },
    scrubberTooltipText: {
        color: '#fff',
        fontWeight: 'bold',
        fontSize: 14,
    },
    bottomSheetOverlay: {
        flex: 1,
        backgroundColor: 'rgba(0,0,0,0.5)',
        justifyContent: 'flex-end',
    },
    bottomSheetDismissArea: {
        flex: 1,
    },
    bottomSheetContainer: {
        backgroundColor: '#fff',
        borderTopLeftRadius: 20,
        borderTopRightRadius: 20,
        paddingBottom: 40,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: -3 },
        shadowOpacity: 0.1,
        shadowRadius: 5,
        elevation: 10,
    },
    bottomSheetHeaderModal: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        paddingHorizontal: 20,
        paddingTop: 20,
        paddingBottom: 15,
        borderBottomWidth: 1,
        borderBottomColor: '#f0f0f0',
    },
    bottomSheetTitle: {
        fontSize: 18,
        fontWeight: 'bold',
        color: '#1c1c1e',
    },
    bottomSheetSummary: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        paddingHorizontal: 20,
        paddingVertical: 15,
    },
    bottomSheetSummaryText: {
        fontSize: 16,
        fontWeight: '600',
        color: '#333',
    },
    activeUploadRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: 15,
    },
    activeUploadThumb: {
        width: 48,
        height: 48,
        borderRadius: 8,
        backgroundColor: '#e5e5ea',
    },
    activeUploadName: {
        fontSize: 14,
        color: '#1c1c1e',
        marginBottom: 2,
        fontWeight: '500',
    },
    activeUploadStatsText: {
        fontSize: 11,
        color: '#8e8e93',
        marginBottom: 6,
    },
    progressBarBgSmall: {
        height: 6,
        backgroundColor: '#e5e5ea',
        borderRadius: 3,
        overflow: 'hidden',
    },
    progressBarFillSmall: {
        height: '100%',
        backgroundColor: '#007AFF',
        borderRadius: 3,
    },
    activeUploadProgText: {
        fontSize: 13,
        color: '#8e8e93',
        fontWeight: '600',
        marginLeft: 15,
        width: 36,
        textAlign: 'right',
    },
    emptyStateText: {
        textAlign: 'center',
        color: '#8e8e93',
        marginTop: 20,
        fontSize: 15,
    },
    searchHeader: {
        paddingHorizontal: 15,
        paddingTop: 15,
        paddingBottom: 15,
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: '#fff',
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: '#ebebeb',
    },
    searchBarContainer: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: '#F2F2F7',
        borderRadius: 10,
        paddingHorizontal: 10,
        height: 38,
    },
    searchIcon: {
        marginRight: 8,
    },
    searchInput: {
        flex: 1,
        fontSize: 16,
        color: '#000',
        padding: 0,
    },
    searchLoadingIndicator: {
        marginLeft: 8,
    },
    cancelButton: {
        marginLeft: 12,
        paddingVertical: 8,
    },
    cancelButtonText: {
        color: '#007AFF',
        fontSize: 16,
        fontWeight: '500',
    },
    scoreBadge: {
        position: 'absolute',
        top: 5,
        left: 5,
        backgroundColor: 'rgba(0,0,0,0.5)',
        borderRadius: 4,
        paddingHorizontal: 4,
        paddingVertical: 2,
    },
    scoreText: {
        color: '#fff',
        fontSize: 9,
        fontWeight: 'bold',
    },
    tagsContainer: {
        backgroundColor: '#fff',
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: '#ebebeb',
        paddingVertical: 8,
    },
    tagsContent: {
        paddingHorizontal: 15,
        flexDirection: 'row',
    },
    tagButton: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 16,
        backgroundColor: '#f2f2f7',
        marginRight: 8,
    },
    tagButtonActive: {
        backgroundColor: '#007AFF',
    },
    tagText: {
        fontSize: 13,
        color: '#3a3a3c',
    },
    tagTextActive: {
        color: '#fff',
        fontWeight: '600',
    },
    ocrBadge: {
        position: 'absolute',
        top: 5,
        right: 5,
        backgroundColor: 'rgba(0, 122, 255, 0.85)',
        borderRadius: 4,
        paddingHorizontal: 4,
        paddingVertical: 2,
        flexDirection: 'row',
        alignItems: 'center',
    },
    ocrBadgeText: {
        color: '#fff',
        fontSize: 9,
        fontWeight: 'bold',
    },
    tokensScrollView: {
        maxHeight: 28,
        marginRight: 4,
        flexGrow: 0,
    },
    tokensScrollContent: {
        alignItems: 'center',
        paddingRight: 4,
    },
    tokenChip: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: '#E5F1FF',
        borderRadius: 14,
        paddingHorizontal: 8,
        paddingVertical: 3,
        marginRight: 6,
        borderWidth: 1,
        borderColor: '#B3D7FF',
    },
    tokenChipText: {
        color: '#007AFF',
        fontSize: 12,
        fontWeight: '500',
    },
    tokenChipClose: {
        marginLeft: 4,
        padding: 2,
        justifyContent: 'center',
        alignItems: 'center',
    },
    suggestionsDropdown: {
        position: 'absolute',
        top: '100%',
        left: 0,
        right: 0,
        height: 600,
        backgroundColor: '#ffffff',
        zIndex: 999,
        elevation: 5,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: '#ebebeb',
    },
    suggestionsContent: {
        paddingBottom: 20,
    },
    suggestionSection: {
        marginTop: 15,
        paddingHorizontal: 15,
    },
    suggestionSectionHeader: {
        fontSize: 12,
        fontWeight: 'bold',
        color: '#8e8e93',
        textTransform: 'uppercase',
        marginBottom: 8,
        letterSpacing: 0.5,
    },
    suggestionItem: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: '#f2f2f7',
    },
    suggestionIcon: {
        marginRight: 12,
    },
    suggestionItemText: {
        fontSize: 16,
        color: '#000000',
    },
});
