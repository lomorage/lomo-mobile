import DirectionalIcon from '../components/DirectionalIcon';
import { useLanguage } from '../i18n/LanguageContext';
import LanguagePicker from '../components/LanguagePicker';
import React from 'react';
import { StyleSheet, View, ScrollView, Text, Switch, TouchableOpacity, Alert, ActivityIndicator, Platform, Modal, TextInput, DeviceEventEmitter, FlatList, Dimensions, Pressable, Animated } from 'react-native';
import { ChevronLeft, Trash2, RefreshCcw, Server, ChevronRight, Globe, ShieldCheck } from 'lucide-react-native';
import Constants from 'expo-constants';
import { useSettings } from '../context/SettingsContext';
import { useAuth } from '../context/AuthContext';
import SyncService from '../services/SyncService';
import AuthService from '../services/AuthService';
import Logger from '../utils/logger';
import AIService from '../services/AIService';
import AiModelsRow from '../components/AiModelsRow';
import StorageSettings from '../components/StorageSettings';
import DiskHealthCard from '../components/DiskHealthCard';
import { formatBytesLog } from '../utils/formatters';
import { Send, Folder, X, PlayCircle } from 'lucide-react-native';
import * as MediaLibrary from 'expo-media-library';
import { MEDIA_PERMISSIONS } from '../services/MediaService';
import { applyAlbumInclusion, filterAlbums, sortAlbums } from '../utils/backupAlbumSelection';
import * as SecureStore from 'expo-secure-store';
import { Image } from 'expo-image';
import { useVideoPlayer, VideoView } from 'expo-video';

const DEVELOPER_OPTIONS_KEY = 'lomorage_developer_options';

const aiPct = (num, den) => (den > 0 ? Math.min(100, Math.round((num / den) * 100)) : 0);

const aiHasPendingWork = (detailed) => {
    if (!detailed) return false;
    const { onDevice, sync } = detailed;
    return onDevice.analyzed < onDevice.total || sync.uploaded < sync.uploadCandidates || sync.remoteDone < sync.remoteTotal;
};

const aiEtaText = (etaSeconds, t) => {
    if (etaSeconds == null || etaSeconds <= 0) return null;
    return etaSeconds < 60
        ? t('~{{1}}s left', { 1: etaSeconds })
        : t('~{{1}} min left', { 1: Math.round(etaSeconds / 60) });
};

// Local/content/ph:// asset thumbnails can occasionally fail to resolve (permission
// edge cases, a file MediaLibrary reports but the OS can't hand back in time). Rather
// than show the native "broken image" glyph, fall back to a plain tinted tile.
const LiveThumb = ({ uri, style, placeholderStyle }) => {
    const [failed, setFailed] = React.useState(false);
    React.useEffect(() => { setFailed(false); }, [uri]);
    if (!uri || failed) {
        return <View style={[style, placeholderStyle]} />;
    }
    return <Image source={{ uri }} style={style} contentFit="cover" onError={() => setFailed(true)} />;
};

// Photo-forward "currently processing" card for the Settings > AI & Search screen.
// Shown only while a specific asset is actively being analyzed; falls back to the
// plain progress row the rest of the time (idle, or between-asset gaps).
const AiLiveCard = ({ status, styles }) => {
    const { t, locale } = useLanguage();
    const { currentAssetUri, currentStepLabel, current, total, rate, etaSeconds, recentFinds } = status;
    const etaText = aiEtaText(etaSeconds, t);
    const topFind = recentFinds && recentFinds.length > 0 ? recentFinds[0] : null;

    return (
        <View style={styles.liveCard}>
            <View style={styles.liveSpot}>
                <LiveThumb uri={currentAssetUri} style={styles.liveSpotImage} placeholderStyle={styles.liveSpotImagePlaceholder} />
                <View style={[styles.scanCorner, styles.scanCornerTL]} />
                <View style={[styles.scanCorner, styles.scanCornerTR]} />
                <View style={[styles.scanCorner, styles.scanCornerBL]} />
                <View style={[styles.scanCorner, styles.scanCornerBR]} />
                <View style={styles.liveSpotCaption}>
                    <Text style={styles.liveAction} numberOfLines={1}>{t(currentStepLabel || '🖼 Analyzing photo…')}</Text>
                </View>
            </View>
            <View style={styles.statBarBg}>
                <View style={[styles.statBarFill, { width: `${aiPct(current, total)}%` }]} />
            </View>
            <View style={styles.liveMetaRow}>
                <Text style={styles.liveMetaText}>{(current || 0).toLocaleString(locale)} / {(total || 0).toLocaleString(locale)}</Text>
                <Text style={styles.liveMetaText}>{rate > 0 ? t('{{1}} photos/sec{{2}}', { 1: rate, 2: etaText ? ` · ${etaText}` : '' }) : t('Starting…')}</Text>
            </View>
            {recentFinds && recentFinds.length > 0 && (
                <>
                    <View style={styles.liveFilmstrip}>
                        {recentFinds.map((find, i) => (
                            <View key={`${find.id}-${i}`} style={styles.filmTile}>
                                <LiveThumb uri={find.uri} style={styles.filmTileImage} placeholderStyle={styles.liveSpotImagePlaceholder} />
                                <View style={styles.filmBadge}>
                                    <Text style={styles.filmBadgeText}>{find.badge}</Text>
                                </View>
                            </View>
                        ))}
                    </View>
                    {topFind && (
                        <Text style={styles.liveHighlight} numberOfLines={1}>{topFind.badge} {topFind.detail}</Text>
                    )}
                </>
            )}
        </View>
    );
};

const SimpleVideoPlayer = ({ uri, isActive }) => {
    const [showControls, setShowControls] = React.useState(false);
    const player = useVideoPlayer(uri, player => {
        player.loop = true;
    });

    React.useEffect(() => {
        const sub = player.addListener('statusChange', ({ status }) => {
            if (status === 'readyToPlay' && isActive) {
                try { player.play(); } catch(e) {}
            }
        });

        if (isActive) {
            try { player.play(); } catch(e) {}
            setTimeout(() => {
                if (isActive) {
                    try { player.play(); } catch(e) {}
                }
            }, 100);
        } else {
            player.pause();
            setShowControls(false);
        }
        
        return () => sub.remove();
    }, [isActive, player]);

    return (
        <View style={{ flex: 1 }}>
            <VideoView style={StyleSheet.absoluteFillObject} player={player} allowsFullscreen allowsPictureInPicture nativeControls={showControls} />
            {!showControls && (
                <Pressable
                    style={StyleSheet.absoluteFillObject}
                    onPress={() => setShowControls(true)}
                />
            )}
        </View>
    );
};

export default function SettingsScreen({ navigation, route }) {
    const { t } = useLanguage();
    const { 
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
        aiEnabled,
        toggleAIEnabled,
        liteMode,
        toggleLiteMode,
        isLiteApp,
        isPro,
        faceDryRun,
        updateFaceDryRun,
        faceDryRunMigrationNeeded,
        resolveFaceDryRunMigration,
        iosBackgroundKeepAlive,
        updateIosBackgroundKeepAlive,
        keepScreenOnWhileCharging,
        toggleKeepScreenOnWhileCharging
    } = useSettings();
    const { logout } = useAuth();
    const [stats, setStats] = React.useState({ local: 0, remote: 0 });
    const [isScanning, setIsScanning] = React.useState(false);
    const [isPHashIndexing, setIsPHashIndexing] = React.useState(false);
    const [isCLIPIndexing, setIsCLIPIndexing] = React.useState(false);
    const [aiStatus, setAiStatus] = React.useState({ isProcessing: false, current: 0, total: 0, message: 'Idle' });
    const [aiDetailedStatus, setAiDetailedStatus] = React.useState(null);
    const [aiBlockReason, setAiBlockReason] = React.useState(null);
    const [showAiBreakdown, setShowAiBreakdown] = React.useState(false);
    const [isExportingLogs, setIsExportingLogs] = React.useState(false);
    const [serverUrl, setServerUrl] = React.useState(AuthService.getServerUrl());
    const [localUrl, setLocalUrl] = React.useState(AuthService.getLocalUrl());
    const [remoteUrl, setRemoteUrl] = React.useState(AuthService.getRemoteUrl());
    const [serverName, setServerName] = React.useState(AuthService.getServerName());
    const [serverVersion, setServerVersion] = React.useState('Loading...');
    const clientVersion = Constants.expoConfig?.version || '1.0.10';

    // The Developer section is hidden from families until unlocked, like Android's build number.
    const [developerOptions, setDeveloperOptions] = React.useState(false);
    const versionTaps = React.useRef(0);
    React.useEffect(() => {
        SecureStore.getItemAsync(DEVELOPER_OPTIONS_KEY).then(v => setDeveloperOptions(v === 'true')).catch(() => {});
    }, []);
    const showDeveloperOptions = developerOptions || debugMode;
    const onVersionTap = () => {
        if (showDeveloperOptions) return;
        versionTaps.current += 1;
        if (versionTaps.current >= 7) {
            setDeveloperOptions(true);
            SecureStore.setItemAsync(DEVELOPER_OPTIONS_KEY, 'true').catch(() => {});
            Alert.alert(t('Developer options'), t('Developer options are now shown in Settings.'));
        }
    };

    const [isRemoteModalVisible, setRemoteModalVisible] = React.useState(false);
    const [tempRemoteUrl, setTempRemoteUrl] = React.useState('');

    const [isReachable, setIsReachable] = React.useState(null);
    const [isAlbumModalVisible, setAlbumModalVisible] = React.useState(false);
    const [albumsList, setAlbumsList] = React.useState([]);
    const [albumQuery, setAlbumQuery] = React.useState('');
    const [albumSort, setAlbumSort] = React.useState('countDesc');
    const visibleAlbums = sortAlbums(filterAlbums(albumsList, albumQuery), albumSort);
    const includedAlbumCount = albumsList.filter((album) => !excludedAlbums.includes(album.id)).length;
    const includeVisibleAlbums = () => {
        replaceExcludedAlbums(applyAlbumInclusion(excludedAlbums, visibleAlbums.map((album) => album.id), true));
    };
    const skipVisibleAlbums = () => {
        replaceExcludedAlbums(applyAlbumInclusion(excludedAlbums, visibleAlbums.map((album) => album.id), false));
    };

    const [isAlbumPreviewModalVisible, setAlbumPreviewModalVisible] = React.useState(false);
    const [previewAlbum, setPreviewAlbum] = React.useState(null);
    const [previewAssets, setPreviewAssets] = React.useState([]);
    const [previewLoading, setPreviewLoading] = React.useState(false);
    const [previewHasNextPage, setPreviewHasNextPage] = React.useState(false);
    const [previewEndCursor, setPreviewEndCursor] = React.useState(null);
    const [previewLoadingMore, setPreviewLoadingMore] = React.useState(false);
    const [selectedAssetIndexToView, setSelectedAssetIndexToView] = React.useState(null);

    const onViewableItemsChanged = React.useRef(({ viewableItems }) => {
        if (viewableItems.length > 0) {
            setSelectedAssetIndexToView(viewableItems[0].index);
        }
    }).current;
    const viewabilityConfig = React.useRef({ itemVisiblePercentThreshold: 50 }).current;

    // Deep-link target: HomeScreen's AI status pill navigates here with
    // { scrollToSection: 'ai' } so tapping it actually lands on the relevant section
    // instead of the top of a long settings page the user then has to hunt through.
    const scrollViewRef = React.useRef(null);
    const aiSectionYRef = React.useRef(0);
    const aiSectionHighlight = React.useRef(new Animated.Value(0)).current;
    const handledScrollToSectionRef = React.useRef(null);
    React.useEffect(() => {
        const target = route?.params?.scrollToSection;
        if (!target || handledScrollToSectionRef.current === target) return;
        handledScrollToSectionRef.current = target;
        if (target === 'ai') {
            // Short delay so the section's onLayout has had a chance to report its real
            // position before we scroll to it (first render can still be measuring).
            const timer = setTimeout(() => {
                scrollViewRef.current?.scrollTo({ y: Math.max(0, aiSectionYRef.current - 12), animated: true });
                aiSectionHighlight.setValue(1);
                Animated.timing(aiSectionHighlight, {
                    toValue: 0,
                    duration: 1500,
                    delay: 400,
                    useNativeDriver: false,
                }).start();
            }, 80);
            return () => clearTimeout(timer);
        }
    }, [route?.params?.scrollToSection]);

    // One-time migration prompt for installs that ran under the old
    // dry-run-by-default behavior: face clustering now ships for real.
    const migrationPromptShown = React.useRef(false);
    React.useEffect(() => {
        if (!faceDryRunMigrationNeeded || migrationPromptShown.current) return;
        migrationPromptShown.current = true;
        Alert.alert(
            t('Face clustering is now on'),
            t('Face albums used to be simulated only (nothing was saved). Face clustering now runs for real — want to index your photo library into face albums on the server?'),
            [
                { text: t('Keep dry run'), style: 'cancel', onPress: () => resolveFaceDryRunMigration(false) },
                { text: t('Index my library'), onPress: () => resolveFaceDryRunMigration(true) },
            ],
            { cancelable: false }
        );
    }, [faceDryRunMigrationNeeded, resolveFaceDryRunMigration, t]);

    React.useEffect(() => {
        loadStats();
        checkServerReachability();
        fetchServerVersion();
        
        // Load initial status
        setAiStatus(AIService.getProcessingStatus());

        // The breakdown's counts only change as batches complete deep inside AIService,
        // which doesn't event out per-count-change — so poll it instead of trying to
        // catch every transition. Cheap COUNT queries, and only while this screen is open.
        const refreshAiDetail = () => {
            AIService.getDetailedIndexStatus().then(setAiDetailedStatus).catch(() => {});
            AIService.getIdleBlockReason().then(setAiBlockReason).catch(() => {});
        };
        refreshAiDetail();
        const aiDetailInterval = setInterval(refreshAiDetail, 6000);

        const sub = DeviceEventEmitter.addListener('onServerUrlChanged', (newUrl) => {
            setServerUrl(newUrl);
            setLocalUrl(AuthService.getLocalUrl());
            setRemoteUrl(AuthService.getRemoteUrl());
            checkServerReachability(newUrl);
        });

        const aiSub = DeviceEventEmitter.addListener('ai_processing_status', (status) => {
            setAiStatus(status);
        });

        return () => {
            sub.remove();
            aiSub.remove();
            clearInterval(aiDetailInterval);
        };
    }, []);

    const fetchServerVersion = async () => {
        const ver = await AuthService.getServerVersion();
        setServerVersion(ver);
    };

    const loadAlbums = async () => {
        try {
            const { status } = await MediaLibrary.requestPermissionsAsync(false, MEDIA_PERMISSIONS);
            if (status === 'granted') {
                const albums = await MediaLibrary.getAlbumsAsync({ includeSmartAlbums: true });
                // Filter out albums with 0 assets if possible (getAlbumsAsync doesn't always populate assetCount exactly, but we can sort)
                const sortedAlbums = albums.sort((a, b) => b.assetCount - a.assetCount);
                setAlbumsList(sortedAlbums);
            } else {
                Alert.alert(t('Permission Required'), t('Please grant photo library access to use selective backup.'));
            }
        } catch (error) {
            console.error("Failed to load albums", error);
        }
    };

    const handlePreviewAlbum = async (album) => {
        setPreviewAlbum(album);
        setAlbumPreviewModalVisible(true);
        setPreviewLoading(true);
        setPreviewAssets([]);
        setPreviewHasNextPage(false);
        setPreviewEndCursor(null);
        try {
            const result = await MediaLibrary.getAssetsAsync({ 
                album: album.id, 
                first: 100,
                mediaType: [MediaLibrary.MediaType.photo, MediaLibrary.MediaType.video],
                sortBy: [[MediaLibrary.SortBy.creationTime, false]]
            });
            setPreviewAssets(result.assets || []);
            setPreviewHasNextPage(result.hasNextPage);
            setPreviewEndCursor(result.endCursor);
        } catch (e) {
            console.error("Preview fail", e);
        } finally {
            setPreviewLoading(false);
        }
    };

    const loadMorePreviewAssets = async () => {
        if (!previewHasNextPage || previewLoadingMore || !previewAlbum) return;
        setPreviewLoadingMore(true);
        try {
            const result = await MediaLibrary.getAssetsAsync({ 
                album: previewAlbum.id, 
                first: 100, 
                after: previewEndCursor,
                mediaType: [MediaLibrary.MediaType.photo, MediaLibrary.MediaType.video],
                sortBy: [[MediaLibrary.SortBy.creationTime, false]]
            });
            setPreviewAssets(prev => [...prev, ...(result.assets || [])]);
            setPreviewHasNextPage(result.hasNextPage);
            setPreviewEndCursor(result.endCursor);
        } catch (e) {
            console.error("Load more preview fail", e);
        } finally {
            setPreviewLoadingMore(false);
        }
    };

    const checkServerReachability = async (urlToCheck = serverUrl) => {
        if (!urlToCheck) {
            setIsReachable(false);
            return;
        }
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 3000);
            const response = await fetch(`${urlToCheck}/`, {
                method: 'GET',
                signal: controller.signal,
            });
            clearTimeout(timeoutId);
            setIsReachable(response.status === 200 || response.status < 500);
        } catch (e) {
            console.log('[SettingsScreen] Server unreachable. Attempting smart dual-connection failover...');
            const success = await AuthService.determineBestConnection();
            if (success) {
                setServerUrl(AuthService.getServerUrl());
                setIsReachable(true);
            } else {
                setIsReachable(false);
            }
        }
    };

    const loadStats = async () => {
        const s = await SyncService.getCacheStats();
        setStats(s);
    };

    const formatSize = (bytes) => formatBytesLog(bytes);

    const handleReProbe = async () => {
        if (isScanning) return;
        setIsScanning(true);
        setIsReachable(null);
        try {
            const success = await AuthService.autoProbe();
            if (success) {
                const newUrl = AuthService.getServerUrl();
                setServerUrl(newUrl);
                setLocalUrl(AuthService.getLocalUrl());
                setRemoteUrl(AuthService.getRemoteUrl());
                setServerName(AuthService.getServerName());
                setIsReachable(true);
                Alert.alert(t('Server Found ✓'), t('Connected to:\n{{1}}', { 1: newUrl }));
            } else {
                setIsReachable(false);
                Alert.alert(
                    t('Server Not Found'),
                    t('No Lomorage server was found on your local network.\n\nMake sure:\n• Your server is running\n• Your phone is on the same Wi-Fi')
                );
            }
        } catch (e) {
            setIsReachable(false);
            Alert.alert(t('Error'), t('Failed to probe network.'));
        }
        setIsScanning(false);
    };

    const handleSaveRemoteUrl = async () => {
        let url = tempRemoteUrl.trim();
        if (url) {
            url = AuthService.formatUrl(url);
            
            const atsCheck = AuthService.checkIOSATS(url);
            if (!atsCheck.valid) {
                Alert.alert(t('iOS Security Restriction'), t(atsCheck.message));
                return;
            }
        }
        await AuthService.setRemoteUrl(url);
        setRemoteUrl(AuthService.getRemoteUrl());
        setRemoteModalVisible(false);
        AuthService.determineBestConnection().then(() => {
            setServerUrl(AuthService.getServerUrl());
            checkServerReachability();
        });
    };

    const handleExportLogs = async () => {
        if (isExportingLogs) return;
        setIsExportingLogs(true);
        try {
            const token = await AuthService.getToken();
            const result = await Logger.exportLogs(serverUrl, token);
            if (result.success && !result.serverLogIncluded) {
                Alert.alert(t('Partial Success'), t('Client logs exported, but server logs could not be downloaded.'));
            }
        } catch (error) {
            Alert.alert(t('Export Failed'), t('Could not package and export logs:') + ' ' + error.message);
        } finally {
            setIsExportingLogs(false);
        }
    };

    return (
        <View style={styles.container}>
            <View style={styles.header}>
                <TouchableOpacity onPress={() => navigation.canGoBack() && navigation.goBack()} style={styles.iconButton}>
                    <DirectionalIcon icon={ChevronLeft} color="#000" size={28} />
                </TouchableOpacity>
                <Text style={styles.title}>{t('Settings')}</Text>
                <View style={{ width: 44 }} />
            </View>

            <ScrollView ref={scrollViewRef} style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 40 }}>
            <LanguagePicker showLabel />
            {isLiteApp ? (
            // Lomorage Lite: no Lite Mode switch; the AI features come with the Pro unlock.
            <View style={styles.section}>
                <TouchableOpacity
                    testID="settings_pro_row"
                    accessibilityRole="button"
                    style={styles.settingRow}
                    disabled={isPro}
                    onPress={() => navigation.navigate('Paywall', { feature: null })}
                >
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{isPro ? t('Lomorage Pro: unlocked') : t('Lomorage Pro')}</Text>
                        <Text style={styles.settingDescription}>{isPro
                            ? t('Search, people, map, text in photos and duplicate cleanup are on.')
                            : t('Backup stays free. Unlock search, people, map, text in photos and duplicate cleanup with a one-time purchase.')}</Text>
                    </View>
                    {!isPro && <Text style={{ color: '#007AFF', fontWeight: '600' }}>{t('Upgrade')}</Text>}
                </TouchableOpacity>
            </View>
            ) : (
            <View style={styles.section}>
                <View style={styles.settingRow}>
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Lite Mode')}</Text>
                        <Text style={styles.settingDescription}>{t('Just back up, free up space and view your photos. Turns off search, people, map and duplicate cleanup.')}</Text>
                    </View>
                    <Switch
                        value={liteMode}
                        onValueChange={toggleLiteMode}
                        trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                        thumbColor={'#fff'}
                    />
                </View>
            </View>
            )}

            <View style={styles.section}>
                <Text style={styles.sectionTitle}>{t('Backup Strategy')}</Text>
                
                <View style={styles.settingRow}>
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Auto-Backup')}</Text>
                        <Text style={styles.settingDescription}>{t('Automatically back up new photos and videos to your Lomorage computer.')}</Text>
                    </View>
                    <Switch
                        value={autoBackupEnabled}
                        onValueChange={toggleAutoBackup}
                        trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                        thumbColor={'#fff'}
                    />
                </View>

                <View style={[styles.settingRow, { opacity: autoBackupEnabled ? 1 : 0.5 }]}>
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Wi-Fi Only')}</Text>
                        <Text style={styles.settingDescription}>{t('Pause auto-backup when on cellular data to save mobile bandwidth.')}</Text>
                    </View>
                    <Switch
                        value={wifiOnlyBackup}
                        onValueChange={toggleWifiOnly}
                        disabled={!autoBackupEnabled}
                        trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                        thumbColor={'#fff'}
                    />
                </View>

                <View style={[styles.settingRow, { opacity: autoBackupEnabled ? 1 : 0.5 }]}>
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Charging Only')}</Text>
                        <Text style={styles.settingDescription}>{t('Upload only when the device is connected to a power source.')}</Text>
                    </View>
                    <Switch
                        value={chargingOnlyBackup}
                        onValueChange={toggleChargingOnly}
                        disabled={!autoBackupEnabled}
                        trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                        thumbColor={'#fff'}
                    />
                </View>

                <View style={[styles.settingRow, { opacity: autoBackupEnabled ? 1 : 0.5 }]}>
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Late-Night Backup (2 AM - 5 AM)')}</Text>
                        <Text style={styles.settingDescription}>{t('Defer auto-uploads to late hours to save daytime network bandwidth and CPU.')}</Text>
                    </View>
                    <Switch
                        value={nightBackupOnly}
                        onValueChange={toggleNightBackup}
                        disabled={!autoBackupEnabled}
                        trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                        thumbColor={'#fff'}
                    />
                </View>

                <TouchableOpacity 
                    style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8 }]}
                    onPress={() => {
                        setAlbumQuery('');
                        loadAlbums();
                        setAlbumModalVisible(true);
                    }}
                >
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Selective Backup (Folders)')}</Text>
                        <Text style={styles.settingDescription}>{t('Choose which albums to back up. Search, then turn a whole group on or off.')}</Text>
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                        {excludedAlbums?.length > 0 && (
                            <Text style={{ color: '#888', marginRight: 8 }}>{excludedAlbums.length}{' ' + t('Excluded')}</Text>
                        )}
                        <DirectionalIcon icon={ChevronRight} color="#888" size={20} />
                    </View>
                </TouchableOpacity>

                <TouchableOpacity
                    style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8 }]}
                    onPress={() => navigation.navigate('BackupSummary')}
                >
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Backup Status')}</Text>
                        <Text style={styles.settingDescription}>{t('Check that your photos are safe on your Lomorage computer.')}</Text>
                    </View>
                    <DirectionalIcon icon={ChevronRight} color="#888" size={20} />
                </TouchableOpacity>

                <TouchableOpacity 
                    style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8 }]}
                    onPress={() => navigation.navigate('FreeUpSpace')}
                >
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Free Up Space')}</Text>
                        <Text style={styles.settingDescription}>{t('Remove photos and videos from this phone that are safely backed up.')}</Text>
                    </View>
                    <DirectionalIcon icon={ChevronRight} color="#888" size={20} />
                </TouchableOpacity>

                {Platform.OS === 'android' && (
                    <TouchableOpacity 
                        style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8 }]}
                        onPress={() => {
                            Alert.alert(
                                t('Battery Optimization'),
                                t('To ensure background backup runs reliably when your phone is asleep, please set Lomorage\'s battery usage to \'Unrestricted\' in the system settings.'),
                                [
                                    { text: t('Cancel'), style: "cancel" },
                                    { 
                                        text: t('Open Settings'),
                                        onPress: () => {
                                            const { Linking } = require('react-native');
                                            Linking.openSettings().catch(() => {
                                                Alert.alert(t('Error'), t('Could not open system settings automatically.'));
                                            });
                                        }
                                    }
                                ]
                            );
                        }}
                    >
                        <View style={styles.settingTextContainer}>
                            <Text style={styles.settingLabel}>{t('Ignore Battery Optimizations')}</Text>
                            <Text style={styles.settingDescription}>{t('Recommended. Lets backups keep running when your phone is locked or asleep.')}</Text>
                        </View>
                        <DirectionalIcon icon={ChevronRight} color="#007AFF" size={20} />
                    </TouchableOpacity>
                )}

                {Platform.OS === 'ios' && (
                    <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8 }]}>
                        <View style={styles.settingTextContainer}>
                            <Text style={styles.settingLabel}>{t('Keep-Alive in Background')}</Text>
                            <Text style={styles.settingDescription}>{t('Prevent iOS from suspending the app by playing a silent audio track during background sync.')}</Text>
                        </View>
                        <Switch
                            value={iosBackgroundKeepAlive}
                            onValueChange={updateIosBackgroundKeepAlive}
                            trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                            thumbColor={'#fff'}
                        />
                    </View>
                )}

                <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8 }]}>
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Keep Screen On While Charging')}</Text>
                        <Text style={styles.settingDescription}>{t('While Lomorage is open and your phone is charging, the screen stays on so backup and photo analysis keep going at full speed.')}</Text>
                    </View>
                    <Switch
                        value={!!keepScreenOnWhileCharging}
                        onValueChange={toggleKeepScreenOnWhileCharging}
                        trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                        thumbColor={'#fff'}
                    />
                </View>

            </View>

            <StorageSettings styles={styles} />

            {!liteMode && (
            <Animated.View
                onLayout={(e) => { aiSectionYRef.current = e.nativeEvent.layout.y; }}
                style={[
                    styles.section,
                    {
                        backgroundColor: aiSectionHighlight.interpolate({
                            inputRange: [0, 1],
                            outputRange: ['#fff', '#EAF3FF'],
                        }),
                    },
                ]}
            >
                <Text style={styles.sectionTitle}>{t('AI & Search Settings')}</Text>

                <View style={styles.privacyNote}>
                    <ShieldCheck size={16} color="#2E7D5B" />
                    <Text style={styles.privacyNoteText}>{t('Photo recognition runs on this phone, and any syncing only ever talks to your own server — never a third-party cloud.')}</Text>
                </View>

                <View style={styles.settingRow}>
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Local AI Features')}</Text>
                        <Text style={styles.settingDescription}>{t('Finds text and faces in your photos, and spots duplicates — entirely on this phone.')}</Text>
                    </View>
                    <Switch
                        value={aiEnabled}
                        onValueChange={toggleAIEnabled}
                        trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                        thumbColor={'#fff'}
                    />
                </View>

                {aiEnabled && (
                    <>
                        <AiModelsRow style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]} />
                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]}>
                            <View style={styles.settingTextContainer}>
                                <Text style={styles.settingLabel}>{t('Wi-Fi Only')}</Text>
                                <Text style={styles.settingDescription}>{t('Only runs in the background on Wi-Fi, to save your mobile data.')}</Text>
                            </View>
                            <Switch
                                value={aiWifiOnly}
                                onValueChange={toggleAIWifiOnly}
                                trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                                thumbColor={'#fff'}
                            />
                        </View>

                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]}>
                            <View style={styles.settingTextContainer}>
                                <Text style={styles.settingLabel}>{t('Charging Only')}</Text>
                                <Text style={styles.settingDescription}>{t('Only runs in the background while charging, to save battery.')}</Text>
                            </View>
                            <Switch
                                value={aiChargingOnly}
                                onValueChange={toggleAIChargingOnly}
                                trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                                thumbColor={'#fff'}
                            />
                        </View>

                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]}>
                            <View style={styles.settingTextContainer}>
                                <Text style={styles.settingLabel}>{t('Sync Remote AI Features')}</Text>
                                <Text style={styles.settingDescription}>{t('Extends search and face grouping to photos stored only on your server.')}</Text>
                            </View>
                            <Switch
                                value={remoteAIProcessingEnabled}
                                onValueChange={toggleRemoteAIProcessing}
                                trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                                thumbColor={'#fff'}
                            />
                        </View>

                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8, flexDirection: 'column', alignItems: 'stretch' }]}>
                            <Text style={styles.statGroupHeader}>{t('On this device')}</Text>
                            {aiStatus.isProcessing && aiStatus.currentAssetUri ? (
                                <AiLiveCard status={aiStatus} styles={styles} />
                            ) : (
                                <View style={styles.statRow}>
                                    <View style={styles.statRowHeader}>
                                        <Text style={styles.statRowLabel}>{t('🧠 Analyzing photos')}</Text>
                                        <Text style={styles.statRowValue}>
                                            {aiDetailedStatus ? `${aiDetailedStatus.onDevice.analyzed.toLocaleString()} / ${aiDetailedStatus.onDevice.total.toLocaleString()}` : '—'}
                                        </Text>
                                    </View>
                                    <View style={styles.statBarBg}>
                                        <View style={[styles.statBarFill, { width: `${aiPct(aiDetailedStatus?.onDevice.analyzed, aiDetailedStatus?.onDevice.total)}%` }]} />
                                    </View>
                                </View>
                            )}

                            {aiDetailedStatus && (
                                <TouchableOpacity onPress={() => setShowAiBreakdown(v => !v)} style={styles.discloseRow}>
                                    <Text style={styles.discloseText}>{showAiBreakdown ? t('Hide breakdown  ⌃') : t('Show breakdown  ⌄')}</Text>
                                </TouchableOpacity>
                            )}

                            {showAiBreakdown && aiDetailedStatus && (
                                <View>
                                    {[
                                        [t('🖼 Semantic search'), aiDetailedStatus.onDevice.semantic],
                                        [t('🔤 Text in photos'), aiDetailedStatus.onDevice.text],
                                        [t('🙂 Face recognition'), aiDetailedStatus.onDevice.faces],
                                        [t('🧬 Duplicate detection'), aiDetailedStatus.onDevice.duplicates],
                                    ].map(([label, done]) => (
                                        <View key={label} style={styles.subStatRow}>
                                            <View style={styles.statRowHeader}>
                                                <Text style={styles.subStatRowLabel}>{label}</Text>
                                                <Text style={styles.subStatRowValue}>{done.toLocaleString()}</Text>
                                            </View>
                                            <View style={styles.subStatBarBg}>
                                                <View style={[styles.subStatBarFill, { width: `${aiPct(done, aiDetailedStatus.onDevice.total)}%` }]} />
                                            </View>
                                        </View>
                                    ))}
                                </View>
                            )}

                            {aiBlockReason && aiHasPendingWork(aiDetailedStatus) && (
                                <View style={styles.calloutBox}>
                                    <Text style={styles.calloutText}>{t('⏸ On-device analysis is paused.') + ' '}{aiBlockReason}</Text>
                                </View>
                            )}

                            <Text style={[styles.statGroupHeader, { marginTop: 14 }]}>{t('Syncing with your server')}</Text>
                            <View style={styles.statRow}>
                                <View style={styles.statRowHeader}>
                                    <Text style={styles.statRowLabel}>{t('↑ Sending analysis to server')}</Text>
                                    <Text style={styles.statRowValue}>
                                        {aiDetailedStatus ? `${aiDetailedStatus.sync.uploaded.toLocaleString()} / ${aiDetailedStatus.sync.uploadCandidates.toLocaleString()}` : '—'}
                                    </Text>
                                </View>
                                <View style={styles.statBarBg}>
                                    <View style={[styles.statBarFill, { width: `${aiPct(aiDetailedStatus?.sync.uploaded, aiDetailedStatus?.sync.uploadCandidates)}%` }]} />
                                </View>
                            </View>
                            <View style={styles.statRow}>
                                <View style={styles.statRowHeader}>
                                    <Text style={styles.statRowLabel}>{t('☁️ Analyzing photos not on this device')}</Text>
                                    <Text style={styles.statRowValue}>
                                        {aiDetailedStatus ? `${aiDetailedStatus.sync.remoteDone.toLocaleString()} / ${aiDetailedStatus.sync.remoteTotal.toLocaleString()}` : '—'}
                                    </Text>
                                </View>
                                <View style={styles.statBarBg}>
                                    <View style={[styles.statBarFill, { width: `${aiPct(aiDetailedStatus?.sync.remoteDone, aiDetailedStatus?.sync.remoteTotal)}%` }]} />
                                </View>
                            </View>

                            {aiHasPendingWork(aiDetailedStatus) && !aiBlockReason && (
                                <View style={styles.calloutBox}>
                                    <Text style={styles.calloutText}>{t('⚡ Keep Lomorage open, charging, and on Wi-Fi to index faster. Your phone\'s operating system limits how much can run in the background.')}</Text>
                                </View>
                            )}

                            {aiStatus.isProcessing && (
                                <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 10 }}>
                                    <ActivityIndicator size="small" color="#007AFF" />
                                    <Text style={{ marginLeft: 8, fontSize: 12, color: '#888' }}>{t('Working…')}</Text>
                                </View>
                            )}
                        </View>
                    </>
                )}
            </Animated.View>
            )}

            {showDeveloperOptions && (
            <View style={styles.section}>
                <Text style={styles.sectionTitle}>{t('Developer')}</Text>
                <View style={styles.settingRow}>
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Asset Debug Mode')}</Text>
                        <Text style={styles.settingDescription}>{t('Show cryptographic hashes and synchronization status directly on photos in the gallery and detail views.')}</Text>
                    </View>
                    <Switch
                        value={debugMode}
                        onValueChange={toggleDebugMode}
                        trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                        thumbColor={'#fff'}
                    />
                </View>

                {debugMode && (
                    <>
                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]}>
                            <View style={styles.settingTextContainer}>
                                <Text style={styles.settingLabel}>{t('AI Current Phase')}</Text>
                                <Text style={styles.settingDescription}>{t('Live, raw status from the background indexer.')}</Text>
                                <Text style={styles.devRawText}>{aiStatus.message}</Text>
                            </View>
                            {aiStatus.isProcessing && (
                                <ActivityIndicator size="small" color="#007AFF" style={{ marginLeft: 8 }} />
                            )}
                        </View>

                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]}>
                            <View style={styles.settingTextContainer}>
                                <Text style={styles.settingLabel}>{t('Search Match Strictness')}</Text>
                                <Text style={styles.settingDescription}>{t('Adjust the similarity threshold. Higher values return fewer, more precise results.')}</Text>
                            </View>
                            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                <TouchableOpacity 
                                    onPress={() => updateSearchThreshold(Math.max(0.1, Math.round((searchThreshold - 0.02) * 100) / 100))}
                                    style={styles.stepperButton}
                                >
                                    <Text style={styles.stepperText}>-</Text>
                                </TouchableOpacity>
                                <Text style={styles.stepperValue}>{searchThreshold.toFixed(2)}</Text>
                                <TouchableOpacity 
                                    onPress={() => updateSearchThreshold(Math.min(0.5, Math.round((searchThreshold + 0.02) * 100) / 100))}
                                    style={styles.stepperButton}
                                >
                                    <Text style={styles.stepperText}>+</Text>
                                </TouchableOpacity>
                            </View>
                        </View>

                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]}>
                            <View style={styles.settingTextContainer}>
                                <Text style={styles.settingLabel}>{t('Face Clustering Dry Run')}</Text>
                                <Text style={styles.settingDescription}>{t('Run local face clustering but skip saving to server.')}</Text>
                            </View>
                            <Switch
                                value={faceDryRun}
                                onValueChange={updateFaceDryRun}
                                trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                                thumbColor={'#fff'}
                            />
                        </View>

                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8, flexDirection: 'column', alignItems: 'stretch' }]}>
                            <View style={{ marginBottom: 10 }}>
                                <Text style={styles.settingLabel}>{t('Clear Local Face Data')}</Text>
                                <Text style={styles.settingDescription}>{t('Reset all local face detection records and force a fresh scan of all photos using the new model.')}</Text>
                            </View>
                            <TouchableOpacity 
                                onPress={() => {
                                    Alert.alert(
                                        t('Clear Local Face Data'),
                                        t('Are you sure? The background indexer will rescan all photos.'),
                                        [
                                            { text: t('Cancel'), style: "cancel" },
                                            { 
                                                text: t('Clear'),
                                                style: "destructive", 
                                                onPress: async () => {
                                                    try {
                                                        await AIService.forceRebuildFaces();
                                                        alert(t('Local face cache cleared successfully! The indexer is now rescanning all photos.'));
                                                    } catch (e) {
                                                        alert(t('Failed to clear face cache:') + ' ' + e.message);
                                                    }
                                                }
                                            }
                                        ]
                                    );
                                }}
                                style={{ backgroundColor: '#007AFF', paddingVertical: 10, borderRadius: 8, alignItems: 'center' }}
                            >
                                <Text style={{ color: '#fff', fontWeight: 'bold' }}>{t('Clear Local Face Data')}</Text>
                            </TouchableOpacity>
                        </View>

                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]}>
                            <View style={styles.settingTextContainer}>
                                <Text style={styles.settingLabel}>{t('Hash Concurrency')}</Text>
                                <Text style={styles.settingDescription}>{t('Parallel photo hashing. Higher is faster but uses more memory.')}</Text>
                            </View>
                            <View style={{flexDirection: 'row', alignItems: 'center'}}>
                                <TouchableOpacity onPress={() => updateHashConcurrency(Math.max(1, hashConcurrency - 1))} style={styles.stepperButton}>
                                    <Text style={styles.stepperText}>-</Text>
                                </TouchableOpacity>
                                <Text style={styles.stepperValue}>{hashConcurrency}</Text>
                                <TouchableOpacity onPress={() => updateHashConcurrency(Math.min(20, hashConcurrency + 1))} style={styles.stepperButton}>
                                    <Text style={styles.stepperText}>+</Text>
                                </TouchableOpacity>
                            </View>
                        </View>

                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]}>
                            <View style={styles.settingTextContainer}>
                                <Text style={styles.settingLabel}>{t('Adaptive Concurrency')}</Text>
                                <Text style={styles.settingDescription}>{t('Automatically use single-thread for large videos to prevent SD card thrashing, while keeping multi-thread for photos. Also auto-throttles on network errors.')}</Text>
                            </View>
                            <Switch
                                value={adaptiveConcurrencyEnabled}
                                onValueChange={toggleAdaptiveConcurrency}
                                trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                                thumbColor={'#fff'}
                            />
                        </View>

                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8, opacity: adaptiveConcurrencyEnabled ? 0.7 : 1 }]}>
                            <View style={styles.settingTextContainer}>
                                <Text style={styles.settingLabel}>{t('Upload Concurrency')}</Text>
                                <Text style={styles.settingDescription}>
                                    {adaptiveConcurrencyEnabled 
                                        ? t('Parallel uploads for photos (videos are auto-forced to 1).')
                                        : t('Strict parallel uploads (warning: may crash RPi on videos).')}
                                </Text>
                            </View>
                            <View style={{flexDirection: 'row', alignItems: 'center'}}>
                                <TouchableOpacity onPress={() => updateUploadConcurrency(Math.max(1, uploadConcurrency - 1))} style={styles.stepperButton}>
                                    <Text style={styles.stepperText}>-</Text>
                                </TouchableOpacity>
                                <Text style={styles.stepperValue}>{uploadConcurrency}</Text>
                                <TouchableOpacity onPress={() => updateUploadConcurrency(Math.min(10, uploadConcurrency + 1))} style={styles.stepperButton}>
                                    <Text style={styles.stepperText}>+</Text>
                                </TouchableOpacity>
                            </View>
                        </View>

                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8, flexDirection: 'column', alignItems: 'stretch' }]}>
                            <View style={{ marginBottom: 10 }}>
                                <Text style={styles.settingLabel}>{t('Clear Duplicates Cache (pHash)')}</Text>
                                <Text style={styles.settingDescription}>{t('Instantly clear the duplicate photo cache. Re-indexing will run automatically in the background.')}</Text>
                            </View>
                            <TouchableOpacity
                                disabled={isPHashIndexing}
                                onPress={() => {
                                    Alert.alert(
                                        t('Clear Duplicates Cache'),
                                        t('Are you sure you want to clear the duplicate detection cache? This will instantly empty the duplicates album. Re-indexing will run automatically in the background.'),
                                        [
                                            { text: t('Cancel'), style: 'cancel' },
                                            {
                                                text: t('Confirm'),
                                                onPress: async () => {
                                                    setIsPHashIndexing(true);
                                                    try {
                                                        console.log('[SettingsScreen] Clearing duplicate pHashes cache...');
                                                        await AIService.forceRebuildPHash();
                                                        setIsPHashIndexing(false);
                                                        Alert.alert(t('Success'), t('Duplicates cache cleared successfully! Recalculation is running in the background.'));
                                                    } catch (err) {
                                                        setIsPHashIndexing(false);
                                                        Alert.alert(t('Error'), t('Failed to clear cache:') + ' ' + err.message);
                                                    }
                                                }
                                            }
                                        ]
                                    );
                                }}
                                style={{ backgroundColor: isPHashIndexing ? '#999' : '#007AFF', paddingVertical: 10, borderRadius: 8, alignItems: 'center' }}
                            >
                                {isPHashIndexing ? (
                                    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                        <ActivityIndicator size="small" color="#fff" style={{ marginRight: 8 }} />
                                        <Text style={{ color: '#fff', fontWeight: 'bold' }}>{t('Clearing cache...')}</Text>
                                    </View>
                                ) : (
                                    <Text style={{ color: '#fff', fontWeight: 'bold' }}>{t('Clear Duplicates Cache')}</Text>
                                )}
                            </TouchableOpacity>
                        </View>

                        <View style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 12, paddingTop: 8, flexDirection: 'column', alignItems: 'stretch' }]}>
                            <View style={{ marginBottom: 10 }}>
                                <Text style={styles.settingLabel}>{t('Clear Semantic Search Cache (CLIP)')}</Text>
                                <Text style={styles.settingDescription}>{t('Instantly clear the semantic search cache. Re-indexing will run automatically in the background when the device is idle.')}</Text>
                            </View>
                            <TouchableOpacity
                                disabled={isCLIPIndexing}
                                onPress={() => {
                                    Alert.alert(
                                        t('Clear Semantic Cache'),
                                        t('Are you sure you want to clear the semantic search cache? Re-indexing will run automatically in the background.'),
                                        [
                                            { text: t('Cancel'), style: 'cancel' },
                                            {
                                                text: t('Confirm'),
                                                onPress: async () => {
                                                    setIsCLIPIndexing(true);
                                                    try {
                                                        console.log('[SettingsScreen] Clearing semantic search CLIP embeddings cache...');
                                                        await AIService.forceRebuildCLIP();
                                                        setIsCLIPIndexing(false);
                                                        Alert.alert(t('Success'), t('Semantic search cache cleared successfully! Recalculation is running in the background.'));
                                                    } catch (err) {
                                                        setIsCLIPIndexing(false);
                                                        Alert.alert(t('Error'), t('Failed to clear cache:') + ' ' + err.message);
                                                    }
                                                }
                                            }
                                        ]
                                    );
                                }}
                                style={{ backgroundColor: isCLIPIndexing ? '#999' : '#007AFF', paddingVertical: 10, borderRadius: 8, alignItems: 'center' }}
                            >
                                {isCLIPIndexing ? (
                                    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                        <ActivityIndicator size="small" color="#fff" style={{ marginRight: 8 }} />
                                        <Text style={{ color: '#fff', fontWeight: 'bold' }}>{t('Clearing cache...')}</Text>
                                    </View>
                                ) : (
                                    <Text style={{ color: '#fff', fontWeight: 'bold' }}>{t('Clear Semantic Cache')}</Text>
                                )}
                            </TouchableOpacity>
                        </View>

                        <TouchableOpacity 
                            style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]}
                            onPress={() => {
                                Alert.alert(
                                    t('Clear Hash Cache'),
                                    t('Wipes your local hashing history. Next scan will take much longer. Proceed?'),
                                    [
                                        { text: t('Cancel'), style: "cancel" },
                                        { 
                                            text: t('Clear'),
                                            style: "destructive",
                                            onPress: async () => {
                                                await SyncService.clearLocalHashCache();
                                                await loadStats();
                                                Alert.alert(t('Success'), t('Local hash cache cleared.'));
                                            }
                                        }
                                    ]
                                );
                            }}
                        >
                            <View style={styles.settingTextContainer}>
                                <Text style={styles.settingLabelDanger}>{t('Local Hash Cache ({{count}})', { count: formatSize(stats.local) })}</Text>
                                <Text style={styles.settingDescription}>{t('Wipes the local file hashing history. Forces a full re-scan of all media.')}</Text>
                            </View>
                            <Trash2 color="#ef4444" size={20} />
                        </TouchableOpacity>

                        <TouchableOpacity 
                            style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]}
                            onPress={() => {
                                Alert.alert(
                                    t('Clear Remote Cache'),
                                    t('Wipes the remote asset list cache. Will be refetched from server on next sync.'),
                                    [
                                        { text: t('Cancel'), style: "cancel" },
                                        { 
                                            text: t('Clear'),
                                            style: "destructive",
                                            onPress: async () => {
                                                await SyncService.clearRemoteTreeCache();
                                                await loadStats();
                                                Alert.alert(t('Success'), t('Remote tree cache cleared.'));
                                            }
                                        }
                                    ]
                                );
                            }}
                        >
                            <View style={styles.settingTextContainer}>
                                <Text style={styles.settingLabelDanger}>{t('Remote Asset Cache ({{count}})', { count: formatSize(stats.remote) })}</Text>
                                <Text style={styles.settingDescription}>{t('Wipes the cached remote Merkle tree. Forces a full fetch from server.')}</Text>
                            </View>
                            <Trash2 color="#ef4444" size={20} />
                        </TouchableOpacity>
                    </>
                )}

                <TouchableOpacity 
                    style={[styles.settingRow, { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8, paddingTop: 8 }]}
                    onPress={handleExportLogs}
                    disabled={isExportingLogs}
                >
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Send Logs')}</Text>
                        <Text style={styles.settingDescription}>
                            {isExportingLogs ? t('Packaging logs...') : t('Export local and server logs as a zip file.')}
                        </Text>
                    </View>
                    {isExportingLogs 
                        ? <ActivityIndicator size="small" color="#007AFF" /> 
                        : <Send color="#007AFF" size={20} />
                    }
                </TouchableOpacity>
            </View>
            )}

            <View style={styles.section}>
                <Text style={styles.sectionTitle}>{t('Server Connection')}</Text>
                
                <View style={styles.settingRow}>
                    <View style={styles.settingTextContainer}>
                        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                            <Text style={styles.settingLabel}>{t('Current Server')}</Text>
                            {isReachable === null ? (
                                <ActivityIndicator size="small" color="#007AFF" style={{ marginLeft: 8 }} />
                            ) : (
                                <>
                                    <View style={[
                                        styles.statusDot, 
                                        { backgroundColor: isReachable ? '#10B981' : '#EF4444' }
                                    ]} />
                                    <Text style={[
                                        styles.statusText, 
                                        { color: isReachable ? '#10B981' : '#EF4444' }
                                    ]}>
                                        {isReachable ? t('Online') : t('Offline')}
                                    </Text>
                                </>
                            )}
                        </View>
                        <Text style={styles.settingDescription}>{serverUrl || t('Not configured')}</Text>
                        {!!serverName && <Text style={styles.serverBadge}>{t('Identity:') + ' '}{serverName}</Text>}
                        {!!localUrl && <Text style={{fontSize: 12, color: '#666', marginTop: 8}}>{t('• Local:') + ' '}{localUrl}</Text>}
                        {!!remoteUrl && <Text style={{fontSize: 12, color: '#666', marginTop: 2}}>{t('• Remote:') + ' '}{remoteUrl}</Text>}
                    </View>
                    <Server color="#4A5568" size={24} />
                </View>

                <TouchableOpacity 
                    style={styles.settingRow}
                    onPress={handleReProbe}
                    disabled={isScanning}
                >
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Re-scan Network')}</Text>
                        <Text style={styles.settingDescription}>
                            {isScanning ? t('Scanning for servers...') : t('Look for your Lomorage computer on this Wi-Fi again.')}
                        </Text>
                    </View>
                    {isScanning
                        ? <ActivityIndicator size="small" color="#007AFF" />
                        : <RefreshCcw color="#007AFF" size={20} />
                    }
                </TouchableOpacity>

                <TouchableOpacity 
                    style={[styles.settingRow, { marginTop: 10 }]}
                    onPress={() => {
                        setTempRemoteUrl(remoteUrl || '');
                        setRemoteModalVisible(true);
                    }}
                >
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Set Remote Address')}</Text>
                        <Text style={styles.settingDescription}>{t('Reach your Lomorage computer when you are away from home.')}</Text>
                    </View>
                    <Globe color="#007AFF" size={20} />
                </TouchableOpacity>

                <TouchableOpacity
                    style={[styles.settingRow, { marginTop: 10 }]}
                    onPress={() => navigation.navigate('AddFamilyMember', { fromSettings: true })}
                >
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Create New Account')}</Text>
                        <Text style={styles.settingDescription}>{t('Register a new user on this Lomorage server.')}</Text>
                    </View>
                </TouchableOpacity>

                <TouchableOpacity
                    style={[styles.settingRow, { marginTop: 10 }]}
                    onPress={() => navigation.navigate('ShowSignInCode')}
                >
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Show Sign-In Code')}</Text>
                        <Text style={styles.settingDescription}>{t('Re-generate a family member\'s QR code any time, so they can scan it to sign in again.')}</Text>
                    </View>
                </TouchableOpacity>

                <TouchableOpacity 
                    style={[styles.settingRow, { marginTop: 10 }]}
                    onPress={() => {
                        Alert.alert(
                            t('Log Out'),
                            t('Are you sure you want to log out of your account?'),
                            [
                                { text: t('Cancel'), style: "cancel" },
                                { 
                                    text: t('Log Out'),
                                    style: "destructive",
                                    onPress: async () => {
                                        await logout();
                                    }
                                }
                            ]
                        );
                    }}
                >
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabelDanger}>{t('Log Out')}</Text>
                        <Text style={styles.settingDescription}>{t('Disconnect from this server and return to the login screen.')}</Text>
                    </View>
                </TouchableOpacity>
                <TouchableOpacity 
                    style={[styles.settingRow, { marginTop: 10 }]}
                    onPress={() => {
                        Alert.alert(
                            t('Delete Account'),
                            t('Are you sure you want to completely delete your account and all associated data on this server? This action cannot be undone.'),
                            [
                                { text: t('Cancel'), style: "cancel" },
                                { 
                                    text: t('Delete Account'),
                                    style: "destructive",
                                    onPress: async () => {
                                        try {
                                            await AuthService.deleteAccount();
                                            await logout();
                                            Alert.alert(t('Account Deleted'), t('Your account has been successfully deleted.'));
                                        } catch (error) {
                                            Alert.alert(t('Deletion Failed'), t('Failed to delete account. Please try again or contact the server administrator.'));
                                        }
                                    }
                                }
                            ]
                        );
                    }}
                >
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabelDanger}>{t('Delete Account')}</Text>
                        <Text style={styles.settingDescription}>{t('Permanently delete your account and all data from this server.')}</Text>
                    </View>
                </TouchableOpacity>
            </View>

            <DiskHealthCard />

            <View style={styles.section}>
                <Text style={styles.sectionTitle}>{t('About')}</Text>
                
                {/* Tap 7 times to show the Developer section (debug mode, send logs). */}
                <TouchableOpacity style={styles.settingRow} activeOpacity={1} onPress={onVersionTap}>
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Client Version')}</Text>
                        <Text style={styles.settingDescription}>{clientVersion}</Text>
                    </View>
                </TouchableOpacity>
                
                <View style={styles.settingRow}>
                    <View style={styles.settingTextContainer}>
                        <Text style={styles.settingLabel}>{t('Server Version')}</Text>
                        <Text style={styles.settingDescription}>{serverVersion}</Text>
                    </View>
                </View>
            </View>
            </ScrollView>

            <Modal
                visible={isRemoteModalVisible}
                transparent={true}
                animationType="fade"
                onRequestClose={() => setRemoteModalVisible(false)}
            >
                <View style={styles.modalOverlay}>
                    <View style={styles.modalContent}>
                        <Text style={styles.modalTitle}>{t('Remote Address')}</Text>
                        <Text style={styles.modalDescription}>{t('Enter your public domain or remote IP address.')}</Text>
                        <TextInput
                            style={styles.modalInput}
                            value={tempRemoteUrl}
                            onChangeText={setTempRemoteUrl}
                            placeholder="https://lomo.your-domain.com"
                            autoCapitalize="none"
                            autoCorrect={false}
                        />
                        <View style={styles.modalButtons}>
                            <TouchableOpacity 
                                style={[styles.modalButton, styles.modalButtonCancel]} 
                                onPress={() => setRemoteModalVisible(false)}
                            >
                                <Text style={styles.modalButtonTextCancel}>{t('Cancel')}</Text>
                            </TouchableOpacity>
                            <TouchableOpacity 
                                style={[styles.modalButton, styles.modalButtonSave]} 
                                onPress={handleSaveRemoteUrl}
                            >
                                <Text style={styles.modalButtonTextSave}>{t('Save')}</Text>
                            </TouchableOpacity>
                        </View>
                    </View>
                </View>
            </Modal>

            {/* Album Selection Modal */}
            <Modal
                visible={isAlbumModalVisible}
                animationType="slide"
                presentationStyle="pageSheet"
                onRequestClose={() => setAlbumModalVisible(false)}
            >
                <View style={styles.albumModalContainer}>
                    <View style={styles.albumModalHeader}>
                        <Text style={styles.albumModalTitle}>{t('Selective Backup')}</Text>
                        <TouchableOpacity onPress={() => setAlbumModalVisible(false)} style={styles.albumCloseButton}>
                            <X color="#333" size={24} />
                        </TouchableOpacity>
                    </View>
                    
                    <View style={styles.albumToolbar}>
                        <Text style={styles.settingDescription}>{t('An album that is on gets backed up, including photos added to it later. Search, then back up or skip everything that matches.')}</Text>
                        <TextInput
                            style={styles.albumSearch}
                            value={albumQuery}
                            onChangeText={setAlbumQuery}
                            placeholder={t('Search albums')}
                            placeholderTextColor="#999"
                            autoCapitalize="none"
                            autoCorrect={false}
                        />
                        <View style={styles.albumSortRow}>
                            {[
                                ['countDesc', t('Most photos')],
                                ['name', t('Name')],
                                ['countAsc', 'Fewest'],
                            ].map(([key, label]) => (
                                <TouchableOpacity
                                    key={key}
                                    onPress={() => setAlbumSort(key)}
                                    style={[styles.albumSortChip, albumSort === key && styles.albumSortChipOn]}
                                >
                                    <Text style={[styles.albumSortChipText, albumSort === key && styles.albumSortChipTextOn]}>{label}</Text>
                                </TouchableOpacity>
                            ))}
                        </View>
                        <View style={styles.albumBulkRow}>
                            <Text style={styles.albumBulkCount}>
                                {albumsList.length === 0
                                    ? t('No albums yet')
                                    : t('Backing up {{1}} of {{2}}', { 1: includedAlbumCount, 2: albumsList.length })}
                            </Text>
                            <View style={styles.albumBulkButtons}>
                                <TouchableOpacity onPress={includeVisibleAlbums} disabled={visibleAlbums.length === 0}>
                                    <Text style={[styles.albumBulkAction, visibleAlbums.length === 0 && styles.albumBulkActionDisabled]}>
                                        {albumQuery.trim() ? t('Back up these') : t('Back up all')}
                                    </Text>
                                </TouchableOpacity>
                                <TouchableOpacity onPress={skipVisibleAlbums} disabled={visibleAlbums.length === 0}>
                                    <Text style={[styles.albumBulkAction, visibleAlbums.length === 0 && styles.albumBulkActionDisabled]}>
                                        {albumQuery.trim() ? t('Skip these') : t('Skip all')}
                                    </Text>
                                </TouchableOpacity>
                            </View>
                        </View>
                    </View>

                    <FlatList
                        data={visibleAlbums}
                        keyExtractor={(item) => item.id}
                        style={{ flex: 1 }}
                        keyboardShouldPersistTaps="handled"
                        contentContainerStyle={{ paddingBottom: 40 }}
                        renderItem={({ item }) => {
                            const isExcluded = excludedAlbums.includes(item.id);
                            const isIncluded = !isExcluded;
                            return (
                                <TouchableOpacity 
                                    style={styles.albumRow}
                                    onPress={() => handlePreviewAlbum(item)}
                                >
                                    <View style={styles.albumInfo}>
                                        <Folder color="#007AFF" size={24} style={{ marginRight: 12 }} />
                                        <View>
                                            <Text style={styles.albumTitle}>{item.title}</Text>
                                            <Text style={styles.albumCount}>{t('{{count}} items', { count: item.assetCount })}</Text>
                                        </View>
                                    </View>
                                    <Switch
                                        value={isIncluded}
                                        onValueChange={() => toggleAlbumExclusion(item.id)}
                                        trackColor={{ false: '#d1d1d1', true: '#4CAF50' }}
                                        thumbColor={'#fff'}
                                    />
                                </TouchableOpacity>
                            );
                        }}
                        ListEmptyComponent={
                            <View style={{ padding: 20, alignItems: 'center' }}>
                                <Text style={{ color: '#888' }}>
                                    {albumQuery.trim() ? t('No albums match that search.') : t('No albums found.')}
                                </Text>
                            </View>
                        }
                    />
                </View>
            </Modal>

            {/* Album Preview Modal */}
            <Modal
                visible={isAlbumPreviewModalVisible}
                animationType="slide"
                presentationStyle="pageSheet"
                onRequestClose={() => setAlbumPreviewModalVisible(false)}
            >
                <View style={styles.albumModalContainer}>
                    <View style={styles.albumModalHeader}>
                        <Text style={styles.albumModalTitle}>{previewAlbum?.title}</Text>
                        <TouchableOpacity onPress={() => setAlbumPreviewModalVisible(false)} style={styles.albumCloseButton}>
                            <X color="#333" size={24} />
                        </TouchableOpacity>
                    </View>
                    
                    {previewLoading ? (
                        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                            <ActivityIndicator size="large" color="#007AFF" />
                        </View>
                    ) : (
                        <FlatList
                            data={previewAssets}
                            keyExtractor={(item) => item.id}
                            numColumns={3}
                            onEndReached={loadMorePreviewAssets}
                            onEndReachedThreshold={0.5}
                            renderItem={({ item, index }) => {
                                const size = Dimensions.get('window').width / 3;
                                return (
                                    <TouchableOpacity 
                                        style={{ width: size, height: size, borderWidth: 1, borderColor: '#fff', position: 'relative' }}
                                        onPress={() => setSelectedAssetIndexToView(index)}
                                    >
                                        <Image 
                                            source={{ uri: item.uri }} 
                                            style={{ flex: 1 }} 
                                            cachePolicy="memory-disk"
                                            contentFit="cover"
                                        />
                                        {item.mediaType === 'video' && (
                                            <View style={{ ...StyleSheet.absoluteFillObject, justifyContent: 'center', alignItems: 'center', backgroundColor: 'rgba(0,0,0,0.2)' }}>
                                                <PlayCircle color="#fff" size={32} />
                                            </View>
                                        )}
                                    </TouchableOpacity>
                                );
                            }}
                            ListFooterComponent={
                                previewLoadingMore ? (
                                    <View style={{ padding: 20, alignItems: 'center' }}>
                                        <ActivityIndicator size="small" color="#007AFF" />
                                    </View>
                                ) : null
                            }
                            ListEmptyComponent={
                                <View style={{ padding: 20, alignItems: 'center' }}>
                                    <Text style={{ color: '#888' }}>{t('No photos found in this folder.')}</Text>
                                </View>
                            }
                        />
                    )}

                    {/* Full Screen Asset Viewer Modal: nested in the preview so iOS presents it over the sheet instead of failing to present it from the root. */}
                    <Modal
                        visible={selectedAssetIndexToView !== null}
                        transparent={true}
                        animationType="fade"
                        onRequestClose={() => setSelectedAssetIndexToView(null)}
                    >
                        {selectedAssetIndexToView !== null && (
                            <View style={{ flex: 1, backgroundColor: '#000' }}>
                                <TouchableOpacity 
                                    style={{ position: 'absolute', top: Platform.OS === 'ios' ? 65 : 45, right: 20, zIndex: 10, padding: 15, backgroundColor: 'rgba(255,255,255,0.2)', borderRadius: 30 }}
                                    onPress={() => setSelectedAssetIndexToView(null)}
                                    hitSlop={{ top: 20, bottom: 20, left: 20, right: 20 }}
                                >
                                    <X color="#fff" size={28} />
                                </TouchableOpacity>
                                
                                <FlatList
                                    data={previewAssets}
                                    horizontal
                                    pagingEnabled
                                    keyExtractor={(item) => item.id}
                                    initialScrollIndex={selectedAssetIndexToView}
                                    getItemLayout={(data, index) => ({
                                        length: Dimensions.get('window').width,
                                        offset: Dimensions.get('window').width * index,
                                        index,
                                    })}
                                    onViewableItemsChanged={onViewableItemsChanged}
                                    viewabilityConfig={viewabilityConfig}
                                    renderItem={({ item, index }) => (
                                        <View style={{ width: Dimensions.get('window').width, flex: 1 }}>
                                            {/* Always mount the image so there is no flash when switching to/from video player */}
                                            <Image 
                                                source={{ uri: item.uri }} 
                                                style={{ flex: 1 }} 
                                                contentFit="contain"
                                            />
                                            {/* Conditionally overlay the video player when active */}
                                            {item.mediaType === 'video' && selectedAssetIndexToView === index && (
                                                <View style={StyleSheet.absoluteFillObject}>
                                                    <SimpleVideoPlayer uri={item.uri} isActive={true} />
                                                </View>
                                            )}
                                        </View>
                                    )}
                                    onEndReached={loadMorePreviewAssets}
                                    onEndReachedThreshold={0.5}
                                />
                            </View>
                        )}
                    </Modal>
                </View>
            </Modal>
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: '#f5f5f5',
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 10,
        paddingTop: 15,
        paddingBottom: 15,
        backgroundColor: '#fff',
        borderBottomWidth: 1,
        borderBottomColor: '#eee',
    },
    iconButton: {
        padding: 5,
    },
    title: {
        fontSize: 18,
        fontWeight: 'bold',
        color: '#1a1a1a',
    },
    section: {
        marginTop: 20,
        backgroundColor: '#fff',
        borderTopWidth: 1,
        borderBottomWidth: 1,
        borderColor: '#eee',
        paddingVertical: 10,
    },
    sectionTitle: {
        fontSize: 13,
        fontWeight: '600',
        color: '#64748B',
        textTransform: 'uppercase',
        letterSpacing: 0.5,
        marginBottom: 8,
        marginLeft: 16,
    },
    settingRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 20,
        paddingVertical: 12,
    },
    settingTextContainer: {
        flex: 1,
        marginRight: 20,
    },
    settingLabel: {
        fontSize: 16,
        color: '#333',
        fontWeight: '500',
    },
    settingLabelDanger: {
        fontSize: 16,
        color: '#ef4444',
        fontWeight: '500',
    },
    settingDescription: {
        fontSize: 13,
        color: '#888',
        marginTop: 4,
        lineHeight: 18,
    },
    privacyNote: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        backgroundColor: '#EDF7F1',
        borderRadius: 8,
        padding: 12,
        marginHorizontal: 16,
        marginBottom: 12,
    },
    privacyNoteText: {
        flex: 1,
        marginLeft: 8,
        fontSize: 12.5,
        lineHeight: 17,
        color: '#2E5941',
    },
    statGroupHeader: {
        fontSize: 11,
        fontWeight: '700',
        color: '#8E8E93',
        textTransform: 'uppercase',
        letterSpacing: 0.5,
        marginBottom: 6,
    },
    statRow: {
        marginBottom: 10,
    },
    statRowHeader: {
        flexDirection: 'row',
        justifyContent: 'space-between',
    },
    statRowLabel: {
        fontSize: 14,
        color: '#333',
    },
    statRowValue: {
        fontSize: 13,
        color: '#888',
        fontVariant: ['tabular-nums'],
    },
    statBarBg: {
        height: 4,
        backgroundColor: '#E5E5EA',
        borderRadius: 2,
        marginTop: 5,
        overflow: 'hidden',
    },
    statBarFill: {
        height: '100%',
        backgroundColor: '#007AFF',
        borderRadius: 2,
    },
    discloseRow: {
        paddingVertical: 6,
    },
    discloseText: {
        fontSize: 13,
        color: '#007AFF',
        fontWeight: '600',
    },
    subStatRow: {
        marginBottom: 7,
        paddingLeft: 14,
    },
    subStatRowLabel: {
        fontSize: 12.5,
        color: '#5A6672',
    },
    subStatRowValue: {
        fontSize: 12,
        color: '#999',
        fontVariant: ['tabular-nums'],
    },
    subStatBarBg: {
        height: 3,
        backgroundColor: '#EDEDF0',
        borderRadius: 2,
        marginTop: 4,
        overflow: 'hidden',
    },
    subStatBarFill: {
        height: '100%',
        backgroundColor: '#8FB8E8',
        borderRadius: 2,
    },
    liveCard: {
        backgroundColor: '#F2F2F7',
        borderRadius: 12,
        padding: 10,
    },
    liveSpot: {
        position: 'relative',
        width: '100%',
        height: 110,
        borderRadius: 10,
        overflow: 'hidden',
        backgroundColor: '#D7D7DC',
    },
    liveSpotImage: {
        width: '100%',
        height: '100%',
    },
    liveSpotImagePlaceholder: {
        backgroundColor: '#D7D7DC',
    },
    scanCorner: {
        position: 'absolute',
        width: 16,
        height: 16,
        borderColor: 'rgba(255,255,255,0.95)',
    },
    scanCornerTL: { top: 8, left: 8, borderTopWidth: 2, borderLeftWidth: 2, borderTopLeftRadius: 5 },
    scanCornerTR: { top: 8, right: 8, borderTopWidth: 2, borderRightWidth: 2, borderTopRightRadius: 5 },
    scanCornerBL: { bottom: 8, left: 8, borderBottomWidth: 2, borderLeftWidth: 2, borderBottomLeftRadius: 5 },
    scanCornerBR: { bottom: 8, right: 8, borderBottomWidth: 2, borderRightWidth: 2, borderBottomRightRadius: 5 },
    liveSpotCaption: {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        paddingHorizontal: 10,
        paddingVertical: 7,
    },
    liveAction: {
        fontSize: 13,
        fontWeight: '600',
        color: '#fff',
        textShadowColor: 'rgba(0,0,0,0.6)',
        textShadowOffset: { width: 0, height: 1 },
        textShadowRadius: 3,
    },
    liveMetaRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        marginTop: 8,
    },
    liveMetaText: {
        fontSize: 11,
        color: '#8E8E93',
        fontVariant: ['tabular-nums'],
    },
    liveFilmstrip: {
        flexDirection: 'row',
        gap: 6,
        marginTop: 9,
    },
    filmTile: {
        position: 'relative',
        width: 36,
        height: 36,
        borderRadius: 8,
        overflow: 'hidden',
        backgroundColor: '#D7D7DC',
    },
    filmTileImage: {
        width: '100%',
        height: '100%',
    },
    filmBadge: {
        position: 'absolute',
        bottom: -3,
        right: -3,
        width: 15,
        height: 15,
        borderRadius: 8,
        backgroundColor: '#fff',
        alignItems: 'center',
        justifyContent: 'center',
    },
    filmBadgeText: {
        fontSize: 9,
    },
    liveHighlight: {
        fontSize: 12,
        color: '#48505A',
        marginTop: 9,
        lineHeight: 17,
    },
    calloutBox: {
        backgroundColor: '#FFF6E2',
        borderRadius: 8,
        padding: 10,
        marginTop: 12,
    },
    calloutText: {
        fontSize: 12,
        color: '#7A5B12',
        lineHeight: 17,
    },
    devRawText: {
        fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
        fontSize: 11,
        color: '#B5690A',
        marginTop: 6,
        backgroundColor: '#FBF3E8',
        borderRadius: 6,
        paddingHorizontal: 7,
        paddingVertical: 5,
        overflow: 'hidden',
    },
    serverBadge: {
        fontSize: 12,
        color: '#007AFF',
        backgroundColor: '#EBF4FF',
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 4,
        marginTop: 4,
        alignSelf: 'flex-start',
        fontWeight: '600',
    },
    rotating: {
        // Animation is better handled via Animated API, but for simplicity
        // in a web-like dev experience we can just dim it or let the system handle it
        opacity: 0.5,
    },
    statusDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        marginLeft: 8,
        marginRight: 4,
    },
    statusText: {
        fontSize: 12,
        fontWeight: '600',
    },
    modalOverlay: {
        flex: 1,
        backgroundColor: 'rgba(0,0,0,0.5)',
        justifyContent: 'center',
        alignItems: 'center',
        padding: 24,
    },
    modalContent: {
        backgroundColor: '#FFF',
        borderRadius: 16,
        padding: 24,
        width: '100%',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.1,
        shadowRadius: 12,
        elevation: 4,
    },
    modalTitle: {
        fontSize: 18,
        fontWeight: '700',
        color: '#1A202C',
        marginBottom: 8,
    },
    modalDescription: {
        fontSize: 14,
        color: '#718096',
        marginBottom: 20,
    },
    modalInput: {
        borderWidth: 1,
        borderColor: '#E2E8F0',
        borderRadius: 8,
        padding: 12,
        fontSize: 16,
        color: '#2D3748',
        backgroundColor: '#F8FAFC',
        marginBottom: 24,
    },
    modalButtons: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        gap: 12,
    },
    modalButton: {
        paddingVertical: 10,
        paddingHorizontal: 20,
        borderRadius: 8,
        justifyContent: 'center',
        alignItems: 'center',
    },
    modalButtonCancel: {
        backgroundColor: '#EDF2F7',
    },
    modalButtonSave: {
        backgroundColor: '#007AFF',
    },
    modalButtonTextCancel: {
        color: '#4A5568',
        fontSize: 15,
        fontWeight: '600',
    },
    urlButtonText: {
        color: '#fff',
        fontSize: 16,
        fontWeight: '600'
    },
    albumRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 16,
        paddingHorizontal: 20,
        borderBottomWidth: 1,
        borderBottomColor: '#f0f0f0'
    },
    albumInfo: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
    },
    albumTitle: {
        fontSize: 16,
        color: '#333',
        fontWeight: '500'
    },
    albumCount: {
        fontSize: 13,
        color: '#888',
        marginTop: 2
    },
    modalButtonTextSave: {
        color: '#FFF',
        fontSize: 15,
        fontWeight: 'bold',
    },
    albumToolbar: {
        paddingHorizontal: 20,
        paddingBottom: 8,
    },
    albumSearch: {
        marginTop: 10,
        backgroundColor: '#fff',
        borderWidth: 1,
        borderColor: '#e5e5ea',
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 8,
        fontSize: 15,
        color: '#1c1c1e',
    },
    albumSortRow: {
        flexDirection: 'row',
        marginTop: 10,
    },
    albumSortChip: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 14,
        backgroundColor: '#ececef',
        marginRight: 8,
    },
    albumSortChipOn: {
        backgroundColor: '#007AFF',
    },
    albumSortChipText: {
        fontSize: 13,
        color: '#333',
    },
    albumSortChipTextOn: {
        color: '#fff',
        fontWeight: '600',
    },
    albumBulkRow: {
        marginTop: 12,
    },
    albumBulkButtons: {
        flexDirection: 'row',
        marginTop: 6,
    },
    albumBulkCount: {
        fontSize: 13,
        color: '#555',
    },
    albumBulkAction: {
        fontSize: 15,
        color: '#007AFF',
        fontWeight: '600',
        marginRight: 18,
    },
    albumBulkActionDisabled: {
        color: '#bbb',
    },
    albumModalContainer: {
        flex: 1,
        backgroundColor: '#f8f9fa',
        paddingTop: Platform.OS === 'ios' ? 10 : 40, // iOS pageSheet already handles safe area mostly, but Android needs it
    },
    albumModalHeader: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        paddingHorizontal: 20,
        paddingVertical: 15,
        backgroundColor: '#f8f9fa',
        borderBottomWidth: 1,
        borderBottomColor: '#ebebeb',
    },
    albumModalTitle: {
        fontSize: 20,
        fontWeight: 'bold',
        color: '#1c1c1e',
    },
    albumCloseButton: {
        padding: 5,
    },
    stepperButton: {
        borderWidth: 1,
        borderColor: '#E2E8F0',
        borderRadius: 6,
        width: 32,
        height: 32,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: '#FFF'
    },
    stepperText: {
        fontSize: 18,
        color: '#4A5568',
        fontWeight: 'bold',
        marginTop: -2,
    },
    stepperValue: {
        fontSize: 16,
        fontWeight: '600',
        color: '#1A202C',
        marginHorizontal: 12,
        minWidth: 20,
        textAlign: 'center'
    }
});
