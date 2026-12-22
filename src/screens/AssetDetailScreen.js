import DirectionalIcon from '../components/DirectionalIcon';
import { useLanguage } from '../i18n/LanguageContext';
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { StyleSheet, View, Dimensions, TouchableOpacity, Text, FlatList, Alert, DeviceEventEmitter, Pressable, ActivityIndicator, Animated, Vibration, ScrollView, PanResponder, Platform, TextInput, Share as RNShare } from 'react-native';
import { Image } from 'expo-image';
import { ChevronLeft, CloudUpload, Trash2, Share, Heart, FolderMinus, ScanText } from 'lucide-react-native';
import * as Sharing from 'expo-sharing';
import { Ionicons } from '@expo/vector-icons';
import { useVideoPlayer, VideoView } from 'expo-video';
import convertToProxyURL from 'react-native-video-cache';
import * as Device from 'expo-device';
import { TouchableOpacity as RNGHTouchableOpacity, GestureDetector, Gesture } from 'react-native-gesture-handler';
import AuthService from '../services/AuthService';
import MediaService from '../services/MediaService';
import RemoteDeleteQueue from '../services/RemoteDeleteQueue';
import SyncService from '../services/SyncService';
import { isLivePhoto } from '../utils/livePhoto';
import { getCacheKey, formatTakenDate, formatLocation, contentAspectOf, mergeServerMetadata, wantsOriginal, ORIGINAL_SWAP_DELAY_MS, detailPhotoCachePolicy } from './assetDetailScreenHelpers';
import { usePhotoLocation } from '../hooks/usePhotoLocation';
import { useSettings } from '../context/SettingsContext';
import useProGate from '../hooks/useProGate';
import RemoteAlbumService, { isUserAlbumTitle } from '../services/RemoteAlbumService';
import AIService from '../services/AIService';
import UploadService from '../services/UploadService';
import axios from 'axios';
import NetworkQueue from '../services/NetworkQueue';
import OfflineCacheService from '../services/OfflineCacheService';
import AssetDBService from '../services/AssetDBService';
import PhoneAlbumService from '../services/PhoneAlbumService';
import GalleryStore from '../store/GalleryStore';
import ZoomableMedia from '../components/ZoomableMedia';
import ChoiceSheet from '../components/ChoiceSheet';
import { needsChoiceSheet } from '../utils/choiceSheet';
import { useServerEpoch } from '../hooks/useServerEpoch';
import { withRetryBuster } from '../hooks/useImageRetry';
import { isNotFoundImageError } from '../utils/imageErrors';
import { displayFileName } from '../utils/fileName';
import { prepareRemoteShareFile } from '../services/shareFile';
import * as ImageManipulator from 'expo-image-manipulator';


const { width, height } = Dimensions.get('window');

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

const OcrBlock = ({ block, idx, isSelected, offsetX, offsetY, renderedWidth, renderedHeight, onSelect }) => {
    const tapGesture = React.useMemo(() => {
        return Gesture.Tap()
            .runOnJS(true)
            .onStart(() => {
                try {
                    Vibration.vibrate(10);
                } catch (e) {}
                onSelect(idx);
            });
    }, [idx, onSelect]);

    const blockWidth = block.frame.w * renderedWidth;
    const blockHeight = block.frame.h * renderedHeight;
    const blockLeft = offsetX + block.frame.x * renderedWidth;
    const blockTop = offsetY + block.frame.y * renderedHeight;

    if (idx < 3) {
      console.log(`[AssetDetailScreen] OcrBlock ${idx}: text="${block.text.replace(/\n/g, ' ')}", frame={x:${block.frame.x.toFixed(4)}, y:${block.frame.y.toFixed(4)}, w:${block.frame.w.toFixed(4)}, h:${block.frame.h.toFixed(4)}}, blockLeft=${blockLeft.toFixed(2)}, blockTop=${blockTop.toFixed(2)}, blockWidth=${blockWidth.toFixed(2)}, blockHeight=${blockHeight.toFixed(2)}`);
    }

    // Expand touch target to at least 36px for easier selection
    const minTouchDim = 36;
    const padX = Math.max(0, (minTouchDim - blockWidth) / 2);
    const padY = Math.max(0, (minTouchDim - blockHeight) / 2);

    return (
        <GestureDetector gesture={tapGesture}>
            <View
                style={{
                    position: 'absolute',
                    left: blockLeft - padX,
                    top: blockTop - padY,
                    width: blockWidth + padX * 2,
                    height: blockHeight + padY * 2,
                    backgroundColor: 'transparent',
                    justifyContent: 'center',
                    alignItems: 'center',
                }}
            >
                <View
                    style={{
                        width: blockWidth,
                        height: blockHeight,
                        backgroundColor: isSelected ? 'rgba(0, 122, 255, 0.35)' : 'rgba(255, 255, 255, 0.2)',
                        borderColor: isSelected ? 'rgba(0, 122, 255, 0.75)' : 'transparent',
                        borderWidth: isSelected ? 1 : 0,
                        borderRadius: 3,
                    }}
                />
            </View>
        </GestureDetector>
    );
};

// Debug-only face bounding box overlay
const FaceBox = ({ face, offsetX, offsetY, renderedWidth, renderedHeight, imageW, imageH }) => {
    const { t } = useLanguage();
    // Check if it's the old format (direct from MLKit) or the new rich format
    const isRich = face.bbox !== undefined;
    const box = isRich ? face.bbox : { x: face.frame.origin.x, y: face.frame.origin.y, width: face.frame.size.x, height: face.frame.size.y };
    
    const x = box.x;
    const y = box.y;
    const w = box.width;
    const h = box.height;
    const scaleX = renderedWidth / imageW;
    const scaleY = renderedHeight / imageH;
    
    const matchText = isRich && face.bestMatch 
        ? t('{{1}}\n(Sim: {{2}})', { 1: face.bestMatch.id, 2: face.bestMatch.similarity.toFixed(2) })
        : (isRich ? t('No match') : '');

    return (
        <View
            pointerEvents="none"
            style={{
                position: 'absolute',
                left: offsetX + x * scaleX,
                top: offsetY + y * scaleY,
                width: w * scaleX,
                height: h * scaleY,
                borderWidth: 2,
                borderColor: '#00ff88',
                borderRadius: 4,
                backgroundColor: 'rgba(0, 255, 136, 0.08)',
                justifyContent: 'flex-start',
                alignItems: 'flex-start',
            }}
        >
            {matchText ? (
                <View style={{ backgroundColor: 'rgba(0, 0, 0, 0.7)', padding: 2, borderRadius: 2, marginTop: -20 }}>
                    <Text style={{ color: '#00ff88', fontSize: 10, fontWeight: 'bold' }}>{matchText}</Text>
                </View>
            ) : null}
        </View>
    );
};

export function AssetVideoPlayer({ uri, style, shouldPlay, nativeControls = false }) {
    const [isLoading, setIsLoading] = React.useState(false);
    const loadingTimerRef = React.useRef(null);

    console.log(`[AssetVideoPlayer] Rendered with uri=${uri}, shouldPlay=${shouldPlay}`);

    const player = useVideoPlayer(uri, player => {
        player.loop = !nativeControls;
        console.log(`[AssetVideoPlayer] Player initialized, loop=${player.loop}`);
        if (shouldPlay) {
            console.log(`[AssetVideoPlayer] Starting playback synchronously in player initializer`);
            player.play();
        }
    });

    React.useEffect(() => {
        console.log(`[AssetVideoPlayer] useEffect mount, player.status=${player.status}, uri=${uri}`);
        
        const showLoaderDelayed = () => {
            console.log(`[AssetVideoPlayer] Scheduling loader show...`);
            if (loadingTimerRef.current) clearTimeout(loadingTimerRef.current);
            loadingTimerRef.current = setTimeout(() => {
                console.log(`[AssetVideoPlayer] Loader show timer fired, setting isLoading=true`);
                setIsLoading(true);
            }, 800); // Only show spinner if load takes >800ms (prevent flashing for cached/local videos)
        };

        const hideLoader = () => {
            console.log(`[AssetVideoPlayer] Hiding loader...`);
            if (loadingTimerRef.current) {
                clearTimeout(loadingTimerRef.current);
                loadingTimerRef.current = null;
            }
            setIsLoading(false);
        };

        if (player.status === 'loading') {
            showLoaderDelayed();
        } else {
            hideLoader();
        }
        
        const sub = player.addListener('statusChange', ({ status }) => {
            console.log(`[AssetVideoPlayer] statusChange event received: status=${status}`);
            if (status === 'loading') {
                showLoaderDelayed();
            } else if (status === 'readyToPlay') {
                hideLoader();
                if (shouldPlay) {
                    console.log(`[AssetVideoPlayer] statusChange readyToPlay -> calling player.play()`);
                    try { player.play(); } catch(e) { console.error('[AssetVideoPlayer] play error:', e); }
                }
            } else {
                hideLoader();
            }
        });

        const timeSub = player.addListener('timeUpdate', ({ currentTime }) => {
            // Once playback progress is updating, the video is definitely rendering frames
            hideLoader();
        });
        
        if (shouldPlay) {
            console.log(`[AssetVideoPlayer] shouldPlay is true -> calling player.play()`);
            try { player.play(); } catch(e) { console.error('[AssetVideoPlayer] play error in mount:', e); }
            // Backup timeout in case statusChange doesn't fire
            setTimeout(() => {
                if (shouldPlay) {
                    console.log(`[AssetVideoPlayer] backup timeout -> calling player.play()`);
                    try { player.play(); } catch(e) {}
                }
            }, 100);
        } else {
            console.log(`[AssetVideoPlayer] shouldPlay is false -> calling player.pause()`);
            player.pause();
        }
        
        return () => {
            console.log(`[AssetVideoPlayer] useEffect unmount for player, cleaning listeners`);
            sub.remove();
            timeSub.remove();
            if (loadingTimerRef.current) clearTimeout(loadingTimerRef.current);
        };
    }, [shouldPlay, player]);

    return (
        <View style={[style, { backgroundColor: 'transparent' }]}>
            <VideoView 
                style={StyleSheet.absoluteFillObject} 
                player={player}
                allowsPictureInPicture 
                nativeControls={nativeControls}
            />
            
            {isLoading && (
                <View style={[StyleSheet.absoluteFillObject, { justifyContent: 'center', alignItems: 'center', backgroundColor: 'transparent' }]}>
                    <ActivityIndicator size="large" color="#007AFF" />
                </View>
            )}
        </View>
    );
}

export default function AssetDetailScreen({ route, navigation }) {
    const { t, locale } = useLanguage();
    const flatListRef = useRef(null);
    // Alert.alert, or a ChoiceSheet where the native dialog cannot show every button.
    const [choiceSheet, setChoiceSheet] = useState(null);
    const showChoices = (title, message, buttons) => {
        if (needsChoiceSheet(Platform.OS, buttons)) setChoiceSheet({ title, message, buttons });
        else Alert.alert(title, message, buttons);
    };
    const { initialIndex, source = 'gallery' } = route.params;
    const [assets, setAssets] = useState(GalleryStore.getAssets(source));
    // Latest list for async callbacks (a response can arrive after the list changed).
    const assetsRef = useRef(assets);
    assetsRef.current = assets;
    
    const { debugMode, liteMode, cacheFullSizePhotos = true, isLoading: settingsLoading } = useSettings();
    const proGate = useProGate(navigation);
    const allowFullSizeDiskCache = cacheFullSizePhotos && !settingsLoading;
    const [useOriginalVideo, setUseOriginalVideo] = useState(false);
    const [isUploading, setIsUploading] = useState(false);
    const [isSavingAlbums, setIsSavingAlbums] = useState(false);
    const [uploadProgress, setUploadProgress] = useState(0);
    const [currentIndex, setCurrentIndex] = useState(initialIndex || 0);
    // Recovers remote preview/full-size images that fail to load -- either because the
    // server URL switched (serverEpoch, e.g. dual-connection failover finding a faster
    // path) or a single request just failed transiently (retryEpoch, backoff retry).
    // Shared across visible items rather than per-tile state, since this full-screen
    // swiper only ever has a couple of items mounted at once; resets on navigation
    // between photos so one photo's failures don't eat another's retry budget.
    const serverEpoch = useServerEpoch();
    const retryAttemptRef = useRef(0);
    const retryTimeoutRef = useRef(null);
    const [retryEpoch, setRetryEpoch] = useState(0);
    useEffect(() => {
        retryAttemptRef.current = 0;
        setRetryEpoch(0);
        if (retryTimeoutRef.current) clearTimeout(retryTimeoutRef.current);
    }, [currentIndex]);
    useEffect(() => () => {
        if (retryTimeoutRef.current) clearTimeout(retryTimeoutRef.current);
    }, []);
    const handleRemoteImageError = useCallback((e) => {
        if (retryAttemptRef.current < 3 && !isNotFoundImageError(e?.error || e?.nativeEvent?.error)) {
            const attempt = retryAttemptRef.current + 1;
            retryAttemptRef.current = attempt;
            const backoffMs = [1000, 3000, 6000][attempt - 1];
            retryTimeoutRef.current = setTimeout(() => setRetryEpoch(t => t + 1), backoffMs);
        }
    }, []);
    const [extractedVideoUris, setExtractedVideoUris] = useState({});
    const [liveVideoRetry, setLiveVideoRetry] = useState(0);
    const livePress = useRef(0);
    const [isPreparingLive, setIsPreparingLive] = useState(false);
    const [isLivePlaying, setIsLivePlaying] = useState(false);
    const [flatListScrollEnabled, setFlatListScrollEnabled] = useState(true);
    const [isSharing, setIsSharing] = useState(false);
    const [isExtractingText, setIsExtractingText] = useState(false);
    const [isFavorite, setIsFavorite] = useState(false);
    const [userAlbums, setUserAlbums] = useState([]);
    const [toastMessage, setToastMessage] = useState(null);
    const [undoAction, setUndoAction] = useState(null);
    const [ocrBlocks, setOcrBlocks] = useState([]);
    const [isOcrOverlayVisible, setIsOcrOverlayVisible] = useState(false);
    const [selectedOcrIndices, setSelectedOcrIndices] = useState(new Set());
    const [ocrDims, setOcrDims] = useState(null);
    const [loadedDimsMap, setLoadedDimsMap] = useState({});
    const [debugFaces, setDebugFaces] = useState({ data: [], width: 0, height: 0 });  // debug face bounding boxes
    const [isDetectingFaces, setIsDetectingFaces] = useState(false);
    const toggleOcrSelection = useCallback((idx) => {
        setSelectedOcrIndices(prev => {
            const newSet = new Set(prev);
            if (newSet.has(idx)) newSet.delete(idx);
            else newSet.add(idx);
            return newSet;
        });
    }, []);
    const sweepAnim = useRef(new Animated.Value(0)).current;
    const sweepOpacity = useRef(new Animated.Value(0)).current;
    const blocksOpacity = useRef(new Animated.Value(0)).current;
    const pillTranslateY = useRef(new Animated.Value(150)).current;

    useEffect(() => {
        if (isOcrOverlayVisible) {
            sweepAnim.setValue(0);
            sweepOpacity.setValue(0);
            blocksOpacity.setValue(0);

            Animated.sequence([
                Animated.timing(sweepOpacity, {
                    toValue: 1,
                    duration: 200,
                    useNativeDriver: true
                }),
                Animated.timing(sweepAnim, {
                    toValue: 1,
                    duration: 1200,
                    useNativeDriver: true
                }),
                Animated.timing(sweepOpacity, {
                    toValue: 0,
                    duration: 200,
                    useNativeDriver: true
                })
            ]).start();

            Animated.timing(blocksOpacity, {
                toValue: 1,
                delay: 600,
                duration: 600,
                useNativeDriver: true
            }).start();
        } else {
            sweepAnim.setValue(0);
            sweepOpacity.setValue(0);
            blocksOpacity.setValue(0);
        }
    }, [isOcrOverlayVisible]);

    const hasSelection = selectedOcrIndices.size > 0;
    useEffect(() => {
        if (isOcrOverlayVisible && hasSelection) {
            Animated.spring(pillTranslateY, {
                toValue: 0,
                friction: 8,
                tension: 40,
                useNativeDriver: true
            }).start();
        } else {
            Animated.timing(pillTranslateY, {
                toValue: 150,
                duration: 250,
                useNativeDriver: true
            }).start();
        }
    }, [hasSelection, isOcrOverlayVisible]);

    const scaleAnim = useRef(new Animated.Value(1)).current;
    const fadeAnim = useRef(new Animated.Value(0)).current;

    const flatListScrollEnabledRef = useRef(flatListScrollEnabled);
    useEffect(() => {
        flatListScrollEnabledRef.current = flatListScrollEnabled;
    }, [flatListScrollEnabled]);

    const swipeActionRef = useRef();
    
    const panResponder = useRef(
        PanResponder.create({
            onMoveShouldSetPanResponderCapture: (evt, gestureState) => {
                // Trigger if swipe is upward, mostly vertical, and image is not zoomed
                const isVertical = Math.abs(gestureState.dy) > Math.abs(gestureState.dx) * 1.5;
                const isUpward = gestureState.dy < -15 || gestureState.vy < -0.3;
                return isVertical && isUpward && flatListScrollEnabledRef.current;
            },
            onPanResponderRelease: (evt, gestureState) => {
                // Confirm if swiped up sufficiently far or with a fast flick
                if (gestureState.dy < -50 || gestureState.vy < -0.5) {
                    if (swipeActionRef.current) swipeActionRef.current();
                }
            }
        })
    ).current;

    useEffect(() => {
        const fetchAlbums = async () => {
            try {
                if (source === 'unfiled') {
                    const albums = await RemoteAlbumService.getAlbums({ groupId: 'AssetDetailAlbums', strict: true });
                    setUserAlbums(albums.filter(album => isUserAlbumTitle(album.name)).map(info => ({
                        data: { name: info.name, info },
                    })));
                    return;
                }
                // Fetch flat list of albums for Slidebox
                const rootCollection = await RemoteAlbumService.getAlbumsHierarchy({ priority: 1, groupId: 'Albums' });
                const items = rootCollection.getItems();
                // Filter out folders and system albums
                const albums = items.filter(i => i.type === 'album' && !i.data.name.startsWith('/'));
                setUserAlbums(albums);
            } catch (e) {
                console.error('[AssetDetailScreen] Error fetching slidebox albums:', e);
            }
        };
        fetchAlbums();
    }, [source]);

    useEffect(() => {
        if (toastMessage) {
            const timer = setTimeout(() => {
                setToastMessage(null);
                setUndoAction(null);
            }, 3000);
            return () => clearTimeout(timer);
        }
    }, [toastMessage]);

    useEffect(() => {
        const item = assets[currentIndex];
        if (!item) return;
        if (item.status === 'remote') {
            setIsFavorite(item.isFavorite === true);
        } else {
            setIsFavorite(false);
        }

        // On-demand metadata fetching for Album assets that haven't synced yet
        if (item.isMetadataPartial && item.status === 'remote' && item.hash) {
            const fetchMeta = async () => {
                try {
                    const url = AuthService.getServerUrl();
                    const res = await axios.get(`${url}/asset/metadata/${item.hash}`, {
                        headers: { Authorization: `token=${AuthService.getToken()}` },
                        timeout: 5000,
                        skipAutoProbe: true,
                        priority: 1,
                        groupId: 'AssetDetail'
                    });
                    if (res.status === 200 && res.data) {
                        const metadata = res.data;
                        // Merge into the list as it is now, not as it was when the request started:
                        // after a quick swipe an older response would otherwise undo a newer one.
                        const latest = assetsRef.current;
                        const at = latest.findIndex(a => a.id === item.id);
                        if (at < 0) return;
                        const newAssets = [...latest];
                        newAssets[at] = {
                            ...mergeServerMetadata(latest[at], metadata),
                            mediaSubtypes: latest[at].mediaSubtypes || []
                        };
                        GalleryStore.setAssets(newAssets, source);
                        setAssets(newAssets);
                    }
                } catch(e) {
                    console.warn('[AssetDetail] Failed to fetch on-demand metadata', e.message);
                }
            };
            fetchMeta();
        }

        return () => {
            NetworkQueue.cancelGroup('AssetDetail');
        };
    }, [currentIndex, assets.length]);

    const handleToggleFavorite = async () => {
        const item = assets[currentIndex];
        if (!item || (item.status !== 'remote' && item.status !== 'synced') || !item.hash) return;
        
        const newValue = !isFavorite;
        setIsFavorite(newValue); // Optimistic UI update
        item.isFavorite = newValue; // Update local array to keep it in sync
        GalleryStore.setAssets([...assets], source); // Force re-render of thumbnails in grids

        try {
            await OfflineCacheService.toggleFavorite(item.hash, newValue);
            // Optionally, emit an event if other screens need to update immediately
        } catch (error) {
            console.error('[AssetDetailScreen] Failed to toggle favorite:', error);
            // Revert on failure
            setIsFavorite(!newValue);
            item.isFavorite = !newValue;
            GalleryStore.setAssets([...assets], source);
            Alert.alert(t('Error'), t('Failed to update favorite status'));
        }
    };

    useEffect(() => {
        let active = true;
        const prepareVideo = async () => {
            const item = assets[currentIndex];
            if (!item || !isLivePhoto(item, SyncService.remoteTree)) return;
            
            const cacheKey = getCacheKey(item);
            if (extractedVideoUris[cacheKey]) return; // Already prepared in memory!
            
            setIsPreparingLive(true);
            try {
                let videoPath = null;
                const FileSystem = require('expo-file-system/legacy');
                const cacheVideoPath = `${FileSystem.cacheDirectory}${cacheKey}.mov`;
                
                // 1. First, check if we already have the extracted video file cached on the local disk!
                const fileInfo = await FileSystem.getInfoAsync(cacheVideoPath);
                if (fileInfo.exists) {
                    console.log(`[AssetDetail] Local disk cache hit for video: ${cacheVideoPath}`);
                    videoPath = cacheVideoPath;
                } else {
                    // Cache miss: extract it!
                    if (item.status === 'remote') {
                        const baseUrl = AuthService.getServerUrl();
                        const token = AuthService.getToken();
                        const remoteZipUrl = `${baseUrl}/asset/${cacheKey}?token=${token}`;
                        
                        const localZipPath = `${FileSystem.cacheDirectory}${cacheKey}.zip`;
                        console.log(`[AssetDetail] Downloading remote Live Photo Zip: ${remoteZipUrl} -> ${localZipPath}`);
                        
                        const downloadResult = await FileSystem.downloadAsync(remoteZipUrl, localZipPath);
                        
                        if (active && downloadResult.status === 200) {
                            console.log(`[AssetDetail] Native unzipping video from: ${downloadResult.uri}`);
                            // Native module extracts directly into cachesDir matching cacheVideoPath
                            videoPath = await MediaService.extractVideoFromZipAsync(downloadResult.uri);
                            
                            // Clean up downloaded zip to save disk space
                            try {
                                await FileSystem.deleteAsync(downloadResult.uri);
                            } catch(e) {}
                        }
                    } else {
                        // Local asset: fetch from Photos library
                        console.log(`[AssetDetail] Fetching local Live Photo video path: ${item.uri}`);
                        // Native module extracts directly into cachesDir matching cacheVideoPath
                        videoPath = await MediaService.getLocalLivePhotoVideoUriAsync(item.uri);
                    }
                }
                
                if (active && videoPath) {
                    console.log(`[AssetDetail] Prepared Live Photo video path: ${videoPath}`);
                    setExtractedVideoUris(prev => ({ ...prev, [cacheKey]: videoPath }));
                }
            } catch (e) {
                console.warn('[AssetDetail] Failed to prepare Live Photo video:', e.message);
            } finally {
                if (active) {
                    setIsPreparingLive(false);
                }
            }
        };
        
        prepareVideo();
        
        return () => {
            active = false;
            livePress.current++;
            setIsLivePlaying(false); // Stop playing when index changes
            scaleAnim.setValue(1.0);
            fadeAnim.setValue(0);
        };
    }, [currentIndex, assets, liveVideoRetry]);


    
    const currentAsset = assets[currentIndex] || {};
    const { location: photoLocation, canAskForPlaceNames, requestPlaceNames } = usePhotoLocation(currentAsset);
    const locationText = formatLocation(photoLocation);

    // Swap the 640 px preview for the original once a photo has been looked at for a while, so
    // zooming is sharp -- but only for the one on screen, and never in a swipe-through.
    const [originalHash, setOriginalHash] = useState(null);
    const failedOriginals = useRef(new Set());
    useEffect(() => {
        setOriginalHash(null);
        const hash = currentAsset?.hash;
        if (!wantsOriginal(currentAsset) || failedOriginals.current.has(hash)) return undefined;
        const timer = setTimeout(() => setOriginalHash(hash), ORIGINAL_SWAP_DELAY_MS);
        return () => clearTimeout(timer);
    }, [currentAsset?.id, currentAsset?.hash, currentAsset?.status, currentAsset?.mediaType, currentAsset?.localCachePath]);

    useEffect(() => {
        setIsOcrOverlayVisible(false);
        setOcrBlocks([]);
        setSelectedOcrIndices(new Set());
        setOcrDims(null);
    }, [currentAsset?.id]);

    const handleAddToAlbum = async (album) => {
        if (!currentAsset || !currentAsset.hash) return;
        const albumId = album.data.info.id;
        const { hash } = currentAsset;
        try {
            if (source === 'unfiled') {
                await RemoteAlbumService.addAssetsToAlbum(albumId, [hash]);
                DeviceEventEmitter.emit('unfiledMembershipChanged');
            } else if (!await RemoteAlbumService.addAssetToAlbum(albumId, hash)) {
                throw new Error('Could not add photo to album.');
            }
            setToastMessage(t('Added to {{1}}', { 1: album.data.name }));
            setUndoAction(() => async () => {
                const removed = await RemoteAlbumService.removeAssetFromAlbum(albumId, hash);
                if (removed && source === 'unfiled') DeviceEventEmitter.emit('unfiledMembershipChanged');
                setToastMessage(t(removed ? 'Undid Add' : 'Something went wrong. Please try again.'));
                setUndoAction(null);
            });
            // Auto advance
            if (currentIndex < assets.length - 1) {
                flatListRef.current?.scrollToIndex({ index: currentIndex + 1, animated: true });
            }
        } catch (e) {
            setToastMessage(t('Failed to add to {{1}}', { 1: album.data.name }));
            setUndoAction(null);
        }
    };

    const handleSwipeUpAction = async () => {
        if (!currentAsset) return;
        
        const albumIdMatch = source.match(/^album_(.+)$/);
        if (albumIdMatch) {
            // In an album view: Remove from album
            const albumId = albumIdMatch[1];
            setToastMessage(t('Removed from Album'));
            setUndoAction(() => async () => {
                await RemoteAlbumService.addAssetToAlbum(albumId, currentAsset.hash);
                setToastMessage(t('Restored to Album'));
                setUndoAction(null);
            });
            
            try {
                await RemoteAlbumService.removeAssetFromAlbum(albumId, currentAsset.hash);
                DeviceEventEmitter.emit('assetRemovedFromAlbum', { albumId, hash: currentAsset.hash });
                
                // Optimistically update local view
                const newAssets = assets.filter(a => a.hash !== currentAsset.hash);
                if (newAssets.length === 0) {
                    navigation.goBack();
                } else {
                    GalleryStore.setAssets(newAssets, source);
                    setAssets(newAssets);
                    if (currentIndex >= newAssets.length) showNewLast(newAssets.length);
                }
            } catch (e) {
                setToastMessage(t('Failed to remove'));
                setUndoAction(null);
            }
        } else {
            // In regular gallery: prompt to delete
            handleDelete();
        }
    };

    useEffect(() => {
        swipeActionRef.current = handleSwipeUpAction;
    });



    const handleShare = async () => {
        if (!currentAsset || isSharing) return;
        
        try {
            setIsSharing(true);
            const isAvailable = await Sharing.isAvailableAsync();
            if (!isAvailable) {
                Alert.alert(t('Sharing isn\'t available on your platform'));
                return;
            }

            let uriToShare = currentAsset.uri;

            if (currentAsset.status === 'remote' && currentAsset.hash) {
                uriToShare = await prepareRemoteShareFile(currentAsset);
                if (!uriToShare) return; // signed out or into another account meanwhile
            }

            await Sharing.shareAsync(uriToShare);

        } catch (error) {
            console.error('Error sharing:', error);
            Alert.alert(t('Share Error'), error.message);
        } finally {
            setIsSharing(false);
        }
    };

    const handleExtractText = async () => {
        if (!currentAsset || isExtractingText) return;
        if (currentAsset.mediaType === 'video') {
            setToastMessage(t('Only images are supported for OCR'));
            return;
        }

        // If overlay is already visible, just hide it
        if (isOcrOverlayVisible) {
            setIsOcrOverlayVisible(false);
            setSelectedOcrIndices(new Set());
            return;
        }
        
        setIsExtractingText(true);
        try {
            let blocksList = null;
            let loadedOcrDims = null;
            // 1. Try to get coordinates from SQLite metadata (either Android mlkit or iOS vision)
            const dbAsset = await AssetDBService.db.getFirstAsync('SELECT metadata FROM MediaAsset WHERE id = ? OR hash = ?', [currentAsset.id || currentAsset.hash, currentAsset.hash || currentAsset.id]);
            if (dbAsset && dbAsset.metadata) {
                try {
                    const metaObj = JSON.parse(dbAsset.metadata);
                    if (metaObj['mlkit.vision.text.blocks']) {
                        blocksList = JSON.parse(metaObj['mlkit.vision.text.blocks']);
                        // Load the oriented dims stored at OCR time for correct rendering
                        if (metaObj['mlkit.vision.text.dims']) {
                            loadedOcrDims = JSON.parse(metaObj['mlkit.vision.text.dims']);
                        }
                    } else if (metaObj['ios.vision.text.bounding'] && metaObj['ios.vision.text.content']) {
                        const iosBounding = JSON.parse(metaObj['ios.vision.text.bounding']);
                        const iosContent = JSON.parse(metaObj['ios.vision.text.content']);
                        if (Array.isArray(iosBounding) && Array.isArray(iosContent) && iosBounding.length === iosContent.length) {
                            blocksList = iosBounding.map((b, i) => {
                                return {
                                    text: iosContent[i],
                                    frame: {
                                        x: b.origin.x,
                                        y: 1.0 - (b.origin.y + b.size.h), // Convert iOS bottom-left to top-left
                                        w: b.size.w,
                                        h: b.size.h
                                    }
                                };
                            });
                        }
                    }
                } catch(e) {
                   console.log('[AssetDetailScreen] Error parsing metadata for OCR:', e);
                }
            }



            if (loadedOcrDims) {
                setOcrDims(loadedOcrDims);
            } else {
                setOcrDims(null);
            }

            // 2. If no coordinates found, trigger silent transient extraction to get them and upgrade DB
            if (!blocksList) {
                console.log('[AssetDetailScreen] Running transient OCR extraction to get blocks...');
                const result = await AIService.extractOCRForAsset(currentAsset, true);
                if (result && result.blocks) {
                    blocksList = result.blocks;
                    if (result.dims) {
                        setOcrDims(result.dims);
                    }
                }
            }

            if (blocksList && blocksList.length > 0) {
                setOcrBlocks(blocksList);
                setIsOcrOverlayVisible(true);
                setSelectedOcrIndices(new Set());
                setToastMessage(t('Tap text blocks to select them.'));
            } else {
                setToastMessage(t('No text found in this image.'));
            }
        } catch (e) {
            setToastMessage(t('Error extracting text:') + ' ' + e.message);
        } finally {
            setIsExtractingText(false);
        }
    };

    const handleForceExtractText = () => {
        if (!currentAsset || isExtractingText) return;
        if (currentAsset.mediaType === 'video') {
            setToastMessage(t('Only images are supported for OCR'));
            return;
        }
        
        Alert.alert(
            t('Force Re-scan'),
            t('Do you want to force a new OCR extraction for this photo? This will overwrite the existing text and bounding boxes.'),
            [
                { text: t('Cancel'), style: "cancel" },
                { 
                    text: t('Confirm'),
                    onPress: async () => {
                        setIsExtractingText(true);
                        try {
                            console.log('[AssetDetailScreen] Running forced OCR extraction...');
                            const result = await AIService.extractOCRForAsset(currentAsset, true);
                            let blocksList = null;
                            if (result && result.blocks) {
                                blocksList = result.blocks;
                                if (result.dims) {
                                    setOcrDims(result.dims);
                                }
                            }
                            if (blocksList && blocksList.length > 0) {
                                // Reset overlay visibility briefly to force re-run the animation
                                setIsOcrOverlayVisible(false);
                                setTimeout(() => {
                                    setOcrBlocks(blocksList);
                                    setIsOcrOverlayVisible(true);
                                    setSelectedOcrIndices(new Set());
                                    setToastMessage(t('OCR re-scanned successfully. Tap text to select.'));
                                }, 50);
                            } else {
                                setOcrBlocks([]);
                                setIsOcrOverlayVisible(false);
                                setSelectedOcrIndices(new Set());
                                setToastMessage(t('No text found in this image.'));
                            }
                        } catch (e) {
                            setToastMessage(t('Error extracting text:') + ' ' + e.message);
                        } finally {
                            setIsExtractingText(false);
                        }
                    }
                }
            ]
        );
    };

    const handleUpload = async () => {
        if (!currentAsset || currentAsset.status === 'remote' || currentAsset.status === 'synced') return;
        
        setIsUploading(true);
        setUploadProgress(0);
        try {
            const result = await UploadService.uploadAsset(currentAsset, (progressData) => {
                const fraction = typeof progressData === 'object' ? progressData.fraction : progressData;
                setUploadProgress(fraction);
            });
            if (result.success) {
                // Update local state and store
                const updatedAsset = { ...currentAsset, status: 'synced', hash: result.hash };
                const newAssets = [...assets];
                newAssets[currentIndex] = updatedAsset;
                GalleryStore.setAssets(newAssets, source);
                setAssets(newAssets);
                DeviceEventEmitter.emit('assetUpdated', updatedAsset);
                
                // If it wasn't a duplicate, we should theoretically update the Merkle tree
                // but for now, the UI update is enough. The next background sync will fix the tree.
                Alert.alert(t('Success'), t('Photo uploaded successfully!'));
            }
        } catch (e) {
            Alert.alert(t('Upload Failed'), e.message);
        } finally {
            setIsUploading(false);
        }
    };

    // The last photo was removed: show the one before it. The pager stays at the removed page's
    // offset on its own, so without the scroll the screen was blank while the footer already
    // named the previous photo (and a swipe then skipped that photo).
    const showNewLast = (newLength) => {
        const newIndex = newLength - 1;
        setCurrentIndex(newIndex);
        setTimeout(() => {
            flatListRef.current?.scrollToIndex({ index: newIndex, animated: false });
        }, 50);
    };

    const handleDelete = async () => {
        if (!currentAsset || !currentAsset.id) return;
        
        const executeDelete = async (scope) => {
            // The server refused after the phone's copy was already deleted ('both'): the photo
            // stays, backup only, and the user is told.
            let remoteError = null;
            try {
                let isFullyDeleted = false;
                let newStatus = currentAsset.status;
                let deletedLocally = false;

                if (scope === 'local' || scope === 'both') {
                    if (scope === 'local' && currentAsset.status === 'synced') {
                        // It stays in Lomorage: keep the phone albums it is in, as Free Up Space does.
                        // Finished before the delete (never left running alongside it, which could
                        // leave an empty album), shown on screen while it runs. One photo, so a
                        // failure is logged rather than stopping the delete.
                        setIsSavingAlbums(true);
                        try {
                            await PhoneAlbumService.copyAlbumsToServer([currentAsset.id]);
                        } catch (e) {
                            console.warn('[AssetDetail] Saving phone albums failed:', e?.message);
                        } finally {
                            setIsSavingAlbums(false);
                        }
                    }
                    await MediaService.deleteLocalAsset(currentAsset.id);
                    deletedLocally = true;
                    if (currentAsset.status === 'local' || scope === 'both') isFullyDeleted = true;
                    else if (currentAsset.status === 'synced') newStatus = 'remote';
                }

                if (scope === 'remote' || scope === 'both') {
                    // Sent to the server in the background (RemoteDeleteQueue): the server can take
                    // seconds, and the photo goes from the screen now. A remote-only photo's id is
                    // its hash.
                    const hash = currentAsset.hash || (currentAsset.status === 'remote' ? currentAsset.id : null);
                    let queued = false;
                    try {
                        queued = !!hash && await RemoteDeleteQueue.enqueue(hash);
                    } catch (e) {
                        console.warn('[AssetDetail] Queuing the backup delete failed:', e?.message);
                    }
                    if (!queued) {
                        // Not signed in to a known account, or no hash: ask the server directly.
                        try {
                            await MediaService.deleteRemoteAsset(currentAsset.hash || currentAsset.id, !!currentAsset.hash);
                            if (currentAsset.hash) {
                                await SyncService.removeRemoteAsset(currentAsset.hash);
                                await AssetDBService.db?.runAsync('DELETE FROM MediaAsset WHERE id = ? AND isLocal = 0', [currentAsset.hash.toLowerCase()]);
                            }
                        } catch (e) {
                            if (!deletedLocally) throw e;
                            remoteError = e;
                        }
                    }
                    if (remoteError) {
                        isFullyDeleted = false;
                        newStatus = 'remote';
                    } else if (currentAsset.status === 'remote' || scope === 'both') {
                        isFullyDeleted = true;
                    } else if (currentAsset.status === 'synced') {
                        newStatus = 'local';
                    }
                }

                if (isFullyDeleted) {
                    // Delete from local SQLite
                    await AssetDBService.deleteAsset(currentAsset.id);
                    if (currentAsset.hash) {
                        await AssetDBService.deleteAsset(currentAsset.hash);
                    }

                    const newAssets = assets.filter(a => a.id !== currentAsset.id);
                    GalleryStore.setAssets(newAssets, source);
                    setAssets(newAssets);
                    DeviceEventEmitter.emit('assetDeleted', currentAsset.id);
                    
                    if (newAssets.length === 0) {
                        if (navigation.canGoBack()) navigation.goBack();
                    } else if (currentIndex >= newAssets.length) {
                        showNewLast(newAssets.length);
                    }
                } else {
                    // Update isLocal status in SQLite
                    const db = AssetDBService.db;
                    if (db) {
                        if (newStatus === 'remote') {
                            await db.runAsync('UPDATE MediaAsset SET isLocal = 0 WHERE id = ? OR hash = ?', [currentAsset.id, currentAsset.hash || currentAsset.id]);
                        } else if (newStatus === 'local') {
                            // Only the phone's row: the server row (id = hash) was taken away when
                            // the delete was queued. Matching on hash here used to turn that row
                            // into a "local" one that no sync ever removed.
                            await AssetDBService.markRemovedFromBackup(currentAsset.id);
                            const cached = SyncService.localHashCache?.[currentAsset.id];
                            if (cached) {
                                cached.uploaded = false;
                                cached.removedFromBackup = true;
                            }
                        }
                    }

                    const updatedAsset = { ...currentAsset, status: newStatus };
                    if (newStatus === 'remote' && currentAsset.hash) {
                         // Switch URI to the backend because the local file is now physically destroyed
                         updatedAsset.uri = MediaService.getPreviewUrl(currentAsset.hash, currentAsset.mediaType);
                    }

                    const newAssets = [...assets];
                    newAssets[currentIndex] = updatedAsset;
                    GalleryStore.setAssets(newAssets, source);
                    setAssets(newAssets);
                    DeviceEventEmitter.emit('assetUpdated', updatedAsset);
                }
                if (remoteError) {
                    Alert.alert(t('Error'), t('Deleted from this device, but not from the Lomorage backup:') + ' ' + remoteError.message);
                }
            } catch (e) {
                Alert.alert(t('Error'), t('Deletion failed:') + ' ' + e.message);
            }
        };

        if (currentAsset.status === 'local') {
            Alert.alert(t('Delete Photo'), t('Delete this item from your device?'), [
                { text: t('Cancel'), style: "cancel" },
                { text: t('Delete'), style: "destructive", onPress: () => executeDelete('local') }
            ]);
        } else if (currentAsset.status === 'remote') {
            Alert.alert(t('Delete Photo'), t('Delete this item from Lomorage backup?'), [
                { text: t('Cancel'), style: "cancel" },
                { text: t('Delete'), style: "destructive", onPress: () => executeDelete('remote') }
            ]);
        } else if (currentAsset.status === 'synced') {
            showChoices(t('Delete Photo'), t('Delete this item from device and Lomorage backup?'), [
                { text: t('Cancel'), style: "cancel" },
                { text: t('Delete from Backup'), style: "destructive", onPress: () => executeDelete('remote') },
                { text: t('Delete from Device'), style: "destructive", onPress: () => executeDelete('local') },
                { text: t('Delete from Both'), style: "destructive", onPress: () => executeDelete('both') }
            ]);
        }
    };

    const handleTrashPress = () => {
        handleDelete();
    };

    const onViewableItemsChanged = useRef(({ viewableItems }) => {
        if (viewableItems.length > 0) {
            const newIndex = viewableItems[0].index;
            setCurrentIndex(prevIndex => {
                if (prevIndex !== newIndex) {
                    setUseOriginalVideo(false);
                    return newIndex;
                }
                return prevIndex;
            });
        }
    }).current;

    const handlePressIn = useCallback(async (isLive, liveVideoUri, cacheKey) => {
        if (isLive && liveVideoUri) {
            const press = ++livePress.current;
            const FileSystem = require('expo-file-system/legacy');
            const info = await FileSystem.getInfoAsync(liveVideoUri).catch(() => null);
            if (livePress.current !== press || !info) return;
            if (!info.exists) {
                setExtractedVideoUris(prev => {
                    const next = { ...prev };
                    delete next[cacheKey];
                    return next;
                });
                setLiveVideoRetry(value => value + 1);
                return;
            }
            try {
                Vibration.vibrate(10);
            } catch (e) {}

            scaleAnim.setValue(1);
            fadeAnim.setValue(0);
            setIsLivePlaying(true);

            Animated.parallel([
                Animated.spring(scaleAnim, {
                    toValue: 0.96,
                    useNativeDriver: true,
                    speed: 12,
                    bounciness: 4
                }),
                Animated.timing(fadeAnim, {
                    toValue: 1,
                    duration: 200,
                    useNativeDriver: true
                })
            ]).start();
        }
    }, [scaleAnim, fadeAnim]);

    const handlePressOut = useCallback(() => {
        livePress.current++;
        if (isLivePlaying) {
            Animated.parallel([
                Animated.spring(scaleAnim, {
                    toValue: 1.0,
                    useNativeDriver: true,
                    speed: 12,
                    bounciness: 4
                }),
                Animated.timing(fadeAnim, {
                    toValue: 0,
                    duration: 250,
                    useNativeDriver: true
                })
            ]).start((result) => {
                if (result.finished) {
                    setIsLivePlaying(false);
                }
            });
        }
    }, [isLivePlaying, scaleAnim, fadeAnim]);

    const renderItem = ({ item, index }) => {
        // Always derive the URI fresh from AuthService so a stale/rotated token
        // in item.uri never silently breaks image loading.
        const baseUrl = AuthService.getServerUrl();
        const token = AuthService.getToken();
        const assetId = item.hash || item.id;
        const loadedDimsKey = item.hash || item.id;
        const loadedDims = loadedDimsMap[loadedDimsKey];

        let uri;
        let isRemote = false;

        if (item.status === 'remote') {
            isRemote = true;
            // Use /asset/ for full resolution in the detail view.
            // For videos, append &ext=mp4 so the player gets a streamable container.
            uri = `${baseUrl}/asset/${assetId}?token=${token}`;
            if (item.mediaType === 'video') {
                uri += '&ext=mp4';
                // Only apply HD to the currently visible video to save bandwidth
                if (useOriginalVideo && index === currentIndex) {
                    uri += '&orig=1';
                }
                // (Proxy conversion is now handled asynchronously inside AssetVideoPlayer)
            }
        } else {
            uri = MediaService.normalizeUri(item.uri);
        }

        const isVisible = index === currentIndex;

        // Unmount video players when not visible to guarantee playback stops.
        const shouldMountVideo = item.mediaType === 'video' && isVisible;
        const isLive = isLivePhoto(item, SyncService.remoteTree);
        const cacheKey = getCacheKey(item);
        const liveVideoUri = extractedVideoUris[cacheKey];
        const shouldPlayLive = isLive && isLivePlaying && isVisible && liveVideoUri;

        // Remote videos are converted to proxy URLs synchronously to prevent mount/frame flash
        // Only use the video cache proxy on physical devices, as it fails on Simulators/Emulators
        let resolvedVideoUri = uri;
        if (item.status === 'remote' && item.mediaType === 'video' && !isLive && Device.isDevice) {
            try {
                resolvedVideoUri = convertToProxyURL(uri);
            } catch (e) {
                console.warn(`[AssetDetail] Failed to resolve proxy synchronously for index ${index}:`, e);
            }
        }

        if (item.mediaType === 'video') {
            console.log(`[AssetDetail] renderItem index=${index}: isVisible=${isVisible}, shouldMountVideo=${shouldMountVideo}, resolvedVideoUri=${resolvedVideoUri}`);
        }

        let thumbUri = (item.status === 'remote' && item.hash)
            ? MediaService.getPreviewUrl(item.hash, item.mediaType)
            : null;

        let staticImageUri = uri;
        let originalUri = null;
        if (isRemote && item.hash) {
            if (item.mediaType === 'video') {
                staticImageUri = thumbUri;
            } else {
                // Fetch high-quality preview for full screen viewing to avoid high memory/bandwidth usage and OOM crashes
                staticImageUri = MediaService.getPreviewUrl(item.hash, item.mediaType, true);
                if (originalHash && item.hash === originalHash && !isLive) {
                    originalUri = MediaService.getOriginalUrl(item.hash);
                }
            }
        }
        // Offline Cache overriding logic:
        const usingLocalCache = item.status === 'remote' && item.localCachePath && item.mediaType !== 'video';
        if (usingLocalCache) {
            // The offline copy is a 640 px preview: shown at once, and kept on screen (also
            // when offline) if the original that replaces it after a while can't be loaded.
            thumbUri = item.localCachePath;
            staticImageUri = originalUri || item.localCachePath;
        } else {
            // Recover from a stale/slow server URL or a transient load failure -- see
            // serverEpoch/retryEpoch above. Bare URLs alone won't re-trigger the loader.
            thumbUri = withRetryBuster(thumbUri, serverEpoch, retryEpoch);
            staticImageUri = withRetryBuster(staticImageUri, serverEpoch, retryEpoch);
            if (originalUri) {
                // The preview is already on screen: keep it as the placeholder until the original
                // has decoded, and fall back to it (not a retry loop) if the original fails.
                thumbUri = staticImageUri;
                staticImageUri = originalUri;
            }
        }

        return (
            <View style={{ width, height: height * 0.7, justifyContent: 'center', alignItems: 'center', position: 'relative', backgroundColor: '#fff', overflow: 'hidden' }}>
                <ZoomableMedia 
                    contentAspect={contentAspectOf(item, loadedDims)}
                    onZoomStateChange={(isZoomed) => setFlatListScrollEnabled(!isZoomed)}
                    style={{ width: '100%', height: '100%', justifyContent: 'center', alignItems: 'center' }}
                >
                    {item.mediaType === 'video' && !isLive ? (
                        <View style={{ width: '100%', height: '100%', justifyContent: 'center', alignItems: 'center', position: 'relative' }}>
                            {/* The instantly-loading thumbnail from disk cache ALWAYS mounted to prevent flash */}
                            <Image
                                source={{ uri: staticImageUri }}
                                placeholder={thumbUri ? { uri: thumbUri } : null}
                                placeholderContentFit="contain"
                                style={[styles.image, { position: 'absolute' }]}
                                contentFit="contain"
                                cachePolicy="memory-disk"
                                transition={0}
                                onError={usingLocalCache ? undefined : handleRemoteImageError}
                            />
                            {/* The streaming video player layered on top, only mounted when visible and proxy url resolved */}
                            {shouldMountVideo && resolvedVideoUri && (
                                <AssetVideoPlayer 
                                    key={resolvedVideoUri}
                                    uri={resolvedVideoUri} 
                                    style={[styles.image, { position: 'absolute' }]} 
                                    shouldPlay={isVisible}
                                    nativeControls={true}
                                />
                            )}
                        </View>
                    ) : (
                        (() => {
                            const imageAndOcr = (
                                <Animated.View style={{
                                    width: '100%',
                                    height: '100%',
                                    justifyContent: 'center',
                                    alignItems: 'center',
                                    transform: [{ scale: scaleAnim }]
                                }}>
                                    {/* Static Image with native placeholder scaled to fit */}
                                    <Image
                                        source={{ uri: staticImageUri }}
                                        placeholder={thumbUri ? { uri: thumbUri } : null}
                                        placeholderContentFit="contain"
                                        style={styles.image}
                                        contentFit="contain"
                                        cachePolicy={detailPhotoCachePolicy(item, originalUri, allowFullSizeDiskCache)}
                                        transition={0}
                                        onError={originalUri
                                            // The original failed (offline, server down): back to the preview or the offline copy, and don't try it again.
                                            ? () => { failedOriginals.current.add(item.hash); setOriginalHash(null); }
                                            : (usingLocalCache ? undefined : handleRemoteImageError)}
                                        onLoad={(event) => {
                                            if (event.source) {
                                                console.log('[AssetDetailScreen] Image loaded for item:', loadedDimsKey, 'source size:', event.source.width, event.source.height);
                                                setLoadedDimsMap(prev => ({
                                                    ...prev,
                                                    [loadedDimsKey]: { w: event.source.width, h: event.source.height }
                                                }));
                                            }
                                        }}
                                    />


                                    {/* Debug Face Bounding Boxes (only in debugMode) */}
                                    {debugMode && debugFaces.data.length > 0 && item.id === currentAsset.id && (() => {
                                        const assetW = loadedDimsMap[loadedDimsKey]?.w || currentAsset.width || 1;
                                        const assetH = loadedDimsMap[loadedDimsKey]?.h || currentAsset.height || 1;
                                        const scale = Math.min(width / assetW, (height * 0.7) / assetH);
                                        const renderedW = assetW * scale;
                                        const renderedH = assetH * scale;
                                        const offX = (width - renderedW) / 2;
                                        const offY = (height * 0.7 - renderedH) / 2;
                                        return (
                                            <View style={StyleSheet.absoluteFillObject} pointerEvents="none">
                                                {debugFaces.data.map((face, fi) => (
                                                    <FaceBox
                                                        key={fi}
                                                        face={face}
                                                        offsetX={offX}
                                                        offsetY={offY}
                                                        renderedWidth={renderedW}
                                                        renderedHeight={renderedH}
                                                        imageW={debugFaces.width || assetW}
                                                        imageH={debugFaces.height || assetH}
                                                    />
                                                ))}
                                            </View>
                                        );
                                    })()}

                                    {/* Dimming Focus Overlay */}

                                    {isOcrOverlayVisible && item.id === currentAsset.id && (
                                        <Animated.View 
                                            style={[
                                                StyleSheet.absoluteFillObject, 
                                                { 
                                                    backgroundColor: 'rgba(0, 0, 0, 0.35)', 
                                                    opacity: blocksOpacity 
                                                }
                                            ]} 
                                            pointerEvents="none" 
                                        />
                                    )}

                                    {/* OCR Text Overlays (Google Lens style) */}
                                    {isOcrOverlayVisible && ocrBlocks.length > 0 && (ocrDims?.w || loadedDims?.w || currentAsset.width) && (ocrDims?.h || loadedDims?.h || currentAsset.height) && item.id === currentAsset.id && (
                                        (() => {
                                            const assetWidth = ocrDims?.w || loadedDims?.w || currentAsset.width;
                                            const assetHeight = ocrDims?.h || loadedDims?.h || currentAsset.height;
                                            console.log('[AssetDetailScreen] Render OCR overlay: assetWidth=', assetWidth, 'assetHeight=', assetHeight, 'ocrDims=', ocrDims, 'loadedDims=', loadedDims, 'currentAsset.width=', currentAsset.width, 'currentAsset.height=', currentAsset.height);
                                            const scale = Math.min(width / assetWidth, (height * 0.7) / assetHeight);
                                            const renderedWidth = assetWidth * scale;
                                            const renderedHeight = assetHeight * scale;
                                            const offsetX = (width - renderedWidth) / 2;
                                            const offsetY = (height * 0.7 - renderedHeight) / 2;
                                            console.log('[AssetDetailScreen] Render OCR layout stats: scale=', scale, 'renderedWidth=', renderedWidth, 'renderedHeight=', renderedHeight, 'offsetX=', offsetX, 'offsetY=', offsetY, 'screenWidth=', width, 'containerHeight=', height * 0.7);
                                            return (
                                                <Animated.View 
                                                    style={[StyleSheet.absoluteFillObject, { opacity: blocksOpacity }]} 
                                                    pointerEvents="box-none"
                                                >
                                                    {ocrBlocks.map((block, idx) => {
                                                        const isSelected = selectedOcrIndices.has(idx);
                                                        return (
                                                            <OcrBlock
                                                                key={`ocr-${idx}`}
                                                                block={block}
                                                                idx={idx}
                                                                isSelected={isSelected}
                                                                offsetX={offsetX}
                                                                offsetY={offsetY}
                                                                renderedWidth={renderedWidth}
                                                                renderedHeight={renderedHeight}
                                                                onSelect={toggleOcrSelection}
                                                            />
                                                        );
                                                    })}
                                                </Animated.View>
                                            );
                                        })()
                                    )}

                                    {/* Laser Sweep Line */}
                                    {isOcrOverlayVisible && (ocrDims?.w || loadedDims?.w || currentAsset.width) && (ocrDims?.h || loadedDims?.h || currentAsset.height) && item.id === currentAsset.id && (
                                        (() => {
                                            const assetWidth = ocrDims?.w || loadedDims?.w || currentAsset.width;
                                            const assetHeight = ocrDims?.h || loadedDims?.h || currentAsset.height;
                                            const scale = Math.min(width / assetWidth, (height * 0.7) / assetHeight);
                                            const renderedWidth = assetWidth * scale;
                                            const renderedHeight = assetHeight * scale;
                                            const offsetX = (width - renderedWidth) / 2;
                                            const offsetY = (height * 0.7 - renderedHeight) / 2;
                                            
                                            return (
                                                <Animated.View
                                                    style={{
                                                        position: 'absolute',
                                                        left: offsetX,
                                                        width: renderedWidth,
                                                        height: 3,
                                                        backgroundColor: '#007AFF',
                                                        shadowColor: '#007AFF',
                                                        shadowOffset: { width: 0, height: 0 },
                                                        shadowOpacity: 0.8,
                                                        shadowRadius: 10,
                                                        elevation: 5,
                                                        opacity: sweepOpacity,
                                                        transform: [{
                                                            translateY: sweepAnim.interpolate({
                                                                inputRange: [0, 1],
                                                                outputRange: [offsetY, offsetY + renderedHeight]
                                                            })
                                                        }]
                                                    }}
                                                    pointerEvents="none"
                                                />
                                            );
                                        })()
                                    )}

                                    {/* Looping Video Player is absolute positioned on top of the Image when playing */}
                                    {shouldPlayLive ? (
                                        <Animated.View style={[StyleSheet.absoluteFill, { opacity: fadeAnim }]}>
                                            <AssetVideoPlayer 
                                                key={liveVideoUri}
                                                uri={liveVideoUri} 
                                                style={styles.image} 
                                                shouldPlay={true}
                                                nativeControls={false}
                                            />
                                        </Animated.View>
                                    ) : null}
                                </Animated.View>
                            );

                            return (
                                <Pressable
                                    style={{ width: '100%', height: '100%', justifyContent: 'center', alignItems: 'center', position: 'relative' }}
                                    onPressIn={() => !isOcrOverlayVisible && handlePressIn(isLive, liveVideoUri, cacheKey)}
                                    onPressOut={() => !isOcrOverlayVisible && handlePressOut()}
                                    disabled={isOcrOverlayVisible}
                                >
                                    {imageAndOcr}
                                </Pressable>
                            );
                        })()
                    )}
                </ZoomableMedia>
                {isLive ? (
                    <View style={styles.liveBadgeContainer}>
                        {isPreparingLive && isVisible ? (
                            <ActivityIndicator size="small" color="#fff" style={{ marginRight: 6 }} />
                        ) : (
                            <LivePhotoIcon size={14} color="#fff" />
                        )}
                        <Text style={styles.liveBadgeText}>
                            {isPreparingLive && isVisible ? t('LIVE • LOADING...') : t('LIVE')}
                        </Text>
                    </View>
                ) : null}
            </View>
        );
    };

    return (
        <View style={styles.container} {...panResponder.panHandlers}>
            <View style={styles.header}>
                <TouchableOpacity onPress={() => navigation.canGoBack() && navigation.goBack()} style={styles.iconButton}>
                    <DirectionalIcon icon={ChevronLeft} color="#000" size={28} />
                </TouchableOpacity>
                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                    {currentAsset.mediaType === 'video' && currentAsset.status === 'remote' ? (
                        <TouchableOpacity 
                            onPress={() => setUseOriginalVideo(!useOriginalVideo)}
                            style={[
                                styles.qualityToggle, 
                                useOriginalVideo ? styles.qualityToggleActive : styles.qualityToggleInactive
                            ]}
                            activeOpacity={0.7}
                        >
                            <Text style={useOriginalVideo ? styles.qualityTextActive : styles.qualityTextInactive}>
                                {useOriginalVideo ? 'HD' : 'SD'}
                            </Text>
                        </TouchableOpacity>
                    ) : null}
                    {currentAsset.status === 'local' ? (
                        <TouchableOpacity 
                            onPress={handleUpload} 
                            style={styles.iconButton}
                            disabled={isUploading}
                        >
                            <CloudUpload color={isUploading ? "#ccc" : "#007AFF"} size={24} />
                        </TouchableOpacity>
                    ) : null}
                    {currentAsset.status === 'remote' || currentAsset.status === 'synced' ? (
                        <TouchableOpacity onPress={handleToggleFavorite} style={styles.iconButton}>
                            <Heart color={isFavorite ? "#ef4444" : "#007AFF"} fill={isFavorite ? "#ef4444" : "transparent"} size={24} />
                        </TouchableOpacity>
                    ) : null}
                    <TouchableOpacity onPress={handleShare} style={styles.iconButton} disabled={isSharing}>
                        {isSharing ? (
                            <ActivityIndicator size="small" color="#007AFF" />
                        ) : (
                            <Share color="#007AFF" size={24} />
                        )}
                    </TouchableOpacity>
                    {currentAsset.mediaType !== 'video' && proGate.showEntry && (
                                                        <TouchableOpacity 
                                                            onPress={() => proGate.open('ocr', handleExtractText)} 
                                                            onLongPress={() => proGate.open('ocr', handleForceExtractText)}
                                                            style={styles.iconButton} 
                                                            disabled={isExtractingText}
                                                        >
                                                            {isExtractingText ? (
                                                                <ActivityIndicator size="small" color="#007AFF" />
                                                            ) : (
                                                                <ScanText color="#007AFF" size={24} />
                                                            )}
                                                        </TouchableOpacity>
                                                    )}
                    {source.startsWith('album_') && (
                        <TouchableOpacity onPress={handleSwipeUpAction} style={styles.iconButton}>
                            <FolderMinus color="#ff9500" size={24} />
                        </TouchableOpacity>
                    )}
                    <TouchableOpacity onPress={handleTrashPress} style={styles.iconButton}>
                        <Trash2 color="#ef4444" size={24} />
                    </TouchableOpacity>
                </View>
            </View>

            <View style={styles.imageContainer}>
                {assets.length > 0 ? (
                    <FlatList
                        ref={flatListRef}
                        data={assets}
                        keyExtractor={item => item.id}
                        horizontal
                        pagingEnabled
                        scrollEnabled={flatListScrollEnabled}
                        showsHorizontalScrollIndicator={false}
                        initialScrollIndex={Math.min(initialIndex, assets.length - 1)}
                        getItemLayout={(data, index) => ({ length: width, offset: width * index, index })}
                        onViewableItemsChanged={onViewableItemsChanged}
                        viewabilityConfig={{ itemVisiblePercentThreshold: 50 }}
                        renderItem={renderItem}
                        windowSize={5}
                        extraData={{ useOriginalVideo, currentIndex, isLivePlaying, isPreparingLive, extractedVideoUris, allowFullSizeDiskCache }}
                        style={{ backgroundColor: '#fff' }}
                    />
                ) : null}
            </View>

            <View style={styles.footer}>
                <Text style={styles.infoText}>{displayFileName(currentAsset)}</Text>
                <Text style={styles.subInfoText}>
                    {formatTakenDate(currentAsset, locale)}
                </Text>
                {locationText ? (
                    <View style={styles.locationRow}>
                        <Ionicons name="location-outline" size={14} color="#666" />
                        <Text selectable style={styles.locationText} numberOfLines={2}>{locationText}</Text>
                    </View>
                ) : null}
                {canAskForPlaceNames ? (
                    <TouchableOpacity onPress={requestPlaceNames} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                        <Text style={styles.locationAction}>{t('Show place names')}</Text>
                    </TouchableOpacity>
                ) : null}
            </View>

            {userAlbums.length > 0 && (
                <View style={styles.slideboxContainer}>
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.slideboxScroll}>
                        {userAlbums.map((album, idx) => (
                            <TouchableOpacity 
                                key={idx} 
                                style={styles.slideboxAlbum}
                                onPress={() => handleAddToAlbum(album)}
                            >
                                <Text style={styles.slideboxAlbumText} numberOfLines={1}>{album.data.name}</Text>
                            </TouchableOpacity>
                        ))}
                    </ScrollView>
                </View>
            )}

            {toastMessage && (
                <View style={styles.toastContainer}>
                    <Text style={styles.toastText}>{toastMessage}</Text>
                    {undoAction && (
                        <TouchableOpacity onPress={undoAction} style={styles.undoBtn}>
                            <Text style={styles.undoBtnText}>{t('UNDO')}</Text>
                        </TouchableOpacity>
                    )}
                </View>
            )}

            {isSavingAlbums && (
                <View style={styles.progressOverlay}>
                    <Text style={styles.progressText}>{t('Saving albums to Lomorage…')}</Text>
                </View>
            )}

            {isUploading && (
                <View style={styles.progressOverlay}>
                    <Text style={styles.progressText}>{t('Uploading...') + ' '}{Math.round(uploadProgress * 100)}%</Text>
                    <View style={styles.progressBarBg}>
                        <View style={[styles.progressBarFill, { width: `${uploadProgress * 100}%` }]} />
                    </View>
                </View>
            )}

            {debugMode && currentAsset.id ? (
                <View style={styles.debugPanel}>
                        <Text style={styles.debugTitle}>--- ASSET DEBUG ---</Text>
                    <Text selectable style={styles.debugText}>ID: {currentAsset.id}</Text>
                    <Text selectable style={styles.debugText}>Hash: {currentAsset.hash || 'MISSING'}</Text>
                    <Text selectable style={styles.debugText}>Status: {currentAsset.status}</Text>
                    <Text selectable style={styles.debugText}>Time Ms: {currentAsset.creationTime}</Text>
                    <Text selectable style={styles.debugText}>UTC: {new Date(currentAsset.creationTime).toISOString()}</Text>
                    <Text selectable style={styles.debugText}>Index: {currentIndex} / {assets.length}</Text>
                    <TouchableOpacity
                        style={{ marginTop: 6, paddingHorizontal: 10, paddingVertical: 5, backgroundColor: '#00ff88', borderRadius: 6, alignSelf: 'flex-start' }}
                        onPress={async () => {
                            setDebugFaces({ data: [], width: 0, height: 0 });
                            setIsDetectingFaces(true);
                            try {
                                if (currentAsset.status === 'remote') {
                                    alert('Only works on local photos for now');
                                    return;
                                }
                                // Get real file:// path via getAssetInfo (same as background processor)
                                let localPath = null;
                                try {
                                    const info = await MediaService.getAssetInfo(currentAsset.id, { shouldDownloadFromNetwork: true });
                                    localPath = info?.localUri || info?.uri;
                                } catch (e) {}
                                // Android fallback: content:// URI
                                if (!localPath && Platform.OS === 'android') {
                                    localPath = `content://media/external/images/media/${currentAsset.id}`;
                                }
                                if (!localPath) { alert('Could not resolve local path'); return; }
                                console.log('[FaceDebug] Normalizing EXIF rotation for:', localPath);
                                // Workaround for EXIF rotation: resave image so it's upright for MLKit
                                const manipResult = await ImageManipulator.manipulateAsync(
                                    localPath,
                                    [], // Empty array just auto-rotates based on EXIF
                                    { format: ImageManipulator.SaveFormat.JPEG }
                                );
                                localPath = manipResult.uri;

                                console.log('[FaceDebug] Detecting and matching faces in:', localPath);
                                const richFaces = await AIService.debugDetectAndMatch(localPath);
                                console.log('[FaceDebug] Detection result:', JSON.stringify(richFaces, null, 2));
                                setDebugFaces({ data: richFaces, width: manipResult.width, height: manipResult.height });
                                if (richFaces.length === 0) {
                                    alert('No faces detected');
                                } else {
                                    const face = richFaces[0];
                                    if (face.bestMatch) {
                                        alert(`Best Match: ${face.bestMatch.title}\nSimilarity: ${face.bestMatch.similarity.toFixed(3)}`);
                                    } else if (face.allMatches && face.allMatches.length > 0) {
                                        alert(`No Match.\nTop match was ${face.allMatches[0].title} (${face.allMatches[0].similarity.toFixed(3)})`);
                                    } else {
                                        alert('No matches found (Database might be empty).');
                                    }
                                }
                            } catch (e) {
                                console.error('[FaceDebug] Error:', e);
                                alert('Detection error: ' + e.message);
                            } finally {
                                setIsDetectingFaces(false);
                            }

                        }}
                        disabled={isDetectingFaces}
                    >
                        <Text style={{ color: '#000', fontWeight: '700', fontSize: 12 }}>
                            {isDetectingFaces ? t('Detecting...') : t('Detect Faces ({{1}})', { 1: debugFaces.data.length })}
                        </Text>
                    </TouchableOpacity>
                </View>
            ) : null}


            {/* Sleek Google Lens Style Floating Action Bar */}
            {isOcrOverlayVisible && (
                <Animated.View 
                    style={[
                        styles.ocrActionBar,
                        {
                            transform: [{
                                translateY: pillTranslateY
                            }]
                        }
                    ]}
                    pointerEvents={hasSelection ? "auto" : "none"}
                >
                    <TouchableOpacity 
                        style={styles.ocrActionButton}
                        onPress={async () => {
                            const text = Array.from(selectedOcrIndices)
                                .sort((a, b) => a - b)
                                .map(idx => ocrBlocks[idx]?.text)
                                .join(' ');
                            try {
                                await RNShare.share({ message: text });
                            } catch (e) {
                                console.error('Share error:', e);
                            }
                        }}
                    >
                        <ScanText color="#fff" size={20} />
                        <Text style={styles.ocrActionText}>{t('Copy / Share')}</Text>
                    </TouchableOpacity>

                    <View style={styles.ocrActionDivider} />

                    <TouchableOpacity 
                        style={styles.ocrActionButton}
                        onPress={() => setSelectedOcrIndices(new Set())}
                    >
                        <Text style={styles.ocrActionText}>{t('Clear')}</Text>
                    </TouchableOpacity>
                </Animated.View>
            )}

            <ChoiceSheet
                visible={!!choiceSheet}
                title={choiceSheet?.title}
                message={choiceSheet?.message}
                buttons={choiceSheet?.buttons}
                onClose={() => setChoiceSheet(null)}
            />
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: '#fff',
    },
    header: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        paddingTop: 10,
        paddingHorizontal: 15,
        paddingBottom: 10,
        backgroundColor: 'rgba(255,255,255,0.9)',
    },
    iconButton: {
        padding: 8,
    },
    imageContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: '#fff',
    },
    image: {
        width: width,
        height: height * 0.7,
        backgroundColor: '#fff',
    },
    footer: {
        padding: 20,
        alignItems: 'center',
        backgroundColor: '#f9f9f9',
    },
    infoText: {
        fontSize: 16,
        fontWeight: '600',
        color: '#333',
    },
    subInfoText: {
        fontSize: 14,
        color: '#666',
        marginTop: 4,
    },
    locationRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginTop: 4,
        paddingHorizontal: 12,
    },
    locationText: {
        fontSize: 14,
        color: '#666',
        marginLeft: 4,
        flexShrink: 1,
    },
    locationAction: {
        fontSize: 13,
        color: '#2563eb',
        marginTop: 4,
    },
    slideboxContainer: {
        height: 60,
        backgroundColor: '#fff',
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: '#e5e5ea',
        justifyContent: 'center',
    },
    slideboxScroll: {
        paddingHorizontal: 12,
        alignItems: 'center',
    },
    slideboxAlbum: {
        backgroundColor: '#f2f2f7',
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderRadius: 20,
        marginHorizontal: 4,
    },
    slideboxAlbumText: {
        fontSize: 14,
        fontWeight: '500',
        color: '#1c1c1e',
    },
    toastContainer: {
        position: 'absolute',
        bottom: 160,
        alignSelf: 'center',
        backgroundColor: 'rgba(0,0,0,0.85)',
        paddingHorizontal: 20,
        paddingVertical: 12,
        borderRadius: 24,
        zIndex: 1000,
        flexDirection: 'row',
        alignItems: 'center',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.3,
        shadowRadius: 5,
        elevation: 6,
    },
    toastText: {
        color: '#fff',
        fontSize: 15,
        fontWeight: '500',
    },
    undoBtn: {
        marginLeft: 16,
        paddingLeft: 16,
        borderLeftWidth: 1,
        borderLeftColor: 'rgba(255,255,255,0.3)',
    },
    undoBtnText: {
        color: '#ff9500',
        fontWeight: 'bold',
        fontSize: 15,
    },
    progressOverlay: {
        position: 'absolute',
        bottom: 100,
        left: 20,
        right: 20,
        backgroundColor: 'rgba(0,0,0,0.85)',
        padding: 15,
        borderRadius: 12,
        alignItems: 'center',
    },
    progressText: {
        color: '#fff',
        fontSize: 14,
        fontWeight: 'bold',
        marginBottom: 8,
    },
    progressBarBg: {
        height: 6,
        width: '100%',
        backgroundColor: '#444',
        borderRadius: 3,
        overflow: 'hidden',
    },
    progressBarFill: {
        height: '100%',
        backgroundColor: '#007AFF',
    },
    debugPanel: {
        position: 'absolute',
        top: 100,
        left: 20,
        right: 20,
        backgroundColor: 'rgba(0,0,0,0.85)',
        padding: 15,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: '#0f0',
    },
    debugTitle: {
        color: '#0f0',
        fontWeight: 'bold',
        fontSize: 14,
        marginBottom: 8,
        textAlign: 'center',
    },
    debugText: {
        color: '#fff',
        fontFamily: 'monospace',
        fontSize: 11,
        marginBottom: 4,
    },
    qualityToggle: {
        paddingHorizontal: 16,
        paddingVertical: 6,
        borderRadius: 16,
        marginRight: 15,
        borderWidth: 1,
        shadowColor: "#000",
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.1,
        shadowRadius: 1,
        elevation: 2,
    },
    qualityToggleActive: {
        backgroundColor: '#007AFF',
        borderColor: '#007AFF',
    },
    qualityToggleInactive: {
        backgroundColor: '#fff',
        borderColor: '#d1d5db',
    },
    qualityTextActive: {
        fontSize: 11,
        fontWeight: 'bold',
        color: '#fff',
    },
    qualityTextInactive: {
        fontSize: 11,
        fontWeight: 'bold',
        color: '#4b5563',
    },
    liveBadgeContainer: {
        position: 'absolute',
        top: 20,
        left: 20,
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(0, 0, 0, 0.4)',
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 14,
        borderWidth: 0.5,
        borderColor: 'rgba(255, 255, 255, 0.25)',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.3,
        shadowRadius: 3,
        elevation: 4,
    },
    liveBadgeText: {
        color: '#fff',
        fontSize: 10,
        fontWeight: 'bold',
        marginLeft: 6,
        letterSpacing: 1,
    },
    ocrActionBar: {
        position: 'absolute',
        bottom: 100,
        alignSelf: 'center',
        flexDirection: 'row',
        backgroundColor: 'rgba(30, 30, 30, 0.95)',
        borderRadius: 28,
        paddingHorizontal: 20,
        paddingVertical: 10,
        alignItems: 'center',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.4,
        shadowRadius: 5,
        elevation: 8,
        zIndex: 2000,
    },
    ocrActionButton: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 12,
        paddingVertical: 4,
    },
    ocrActionText: {
        color: '#fff',
        fontSize: 14,
        fontWeight: '600',
        marginLeft: 6,
    },
    ocrActionDivider: {
        width: 1,
        height: 20,
        backgroundColor: 'rgba(255, 255, 255, 0.25)',
        marginHorizontal: 8,
    }
});
