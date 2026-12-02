import { useLanguage } from '../i18n/LanguageContext';
import React, { useEffect, useState, useLayoutEffect, useRef, memo } from 'react';
import { View, Text, StyleSheet, Dimensions, ActivityIndicator, TouchableOpacity, Alert, Modal, TextInput, KeyboardAvoidingView, Platform, DeviceEventEmitter } from 'react-native';
import { Image } from 'expo-image';
import * as FileSystem from 'expo-file-system/legacy';
import { useNavigation, useRoute, useFocusEffect } from '@react-navigation/native';
import { FlashList } from '@shopify/flash-list';
import { PlayCircle, Heart, CheckCircle2, Circle, MoreVertical, Trash2 } from 'lucide-react-native';
import RemoteAlbumService from '../services/RemoteAlbumService';
import NetworkQueue from '../services/NetworkQueue';
import AssetDBService from '../services/AssetDBService';
import AuthService from '../services/AuthService';
import GalleryStore from '../store/GalleryStore';
import MediaService from '../services/MediaService';
import AIService from '../services/AIService';
import { useServerEpoch } from '../hooks/useServerEpoch';
import { useImageRetry, withRetryBuster } from '../hooks/useImageRetry';

const { width } = Dimensions.get('window');
const SPACING = 2;
const NUM_COLUMNS = 4;
const ITEM_SIZE = (width - SPACING * (NUM_COLUMNS + 1)) / NUM_COLUMNS;

// A bare uri built once from getPreviewUrl() has no way to recover if the server
// switches from a slow/stale connection to a fast one mid-session, or if a single
// request just fails transiently -- see useServerEpoch/useImageRetry for why.
const AlbumGridTile = memo(function AlbumGridTile({ item, index, handleAssetPress, handleAssetLongPress, selectMode, selectedHashes, albumName, serverEpoch }) {
    const { retryTick, onError } = useImageRetry(item.id);
    const isVideo = item.mediaType === 'video';
    const useLocal = item.localCachePath && item.mediaType !== 'video';
    const uri = useLocal ? item.localCachePath : withRetryBuster(item.uri, serverEpoch, retryTick);

    return (
        <TouchableOpacity
            activeOpacity={0.8}
            onPress={() => handleAssetPress(item, index)}
            onLongPress={() => handleAssetLongPress(item)}
            style={styles.itemContainer}
        >
            <Image
                source={{ uri }}
                style={styles.image}
                contentFit="cover"
                cachePolicy="memory-disk"
                transition={0}
                recyclingKey={item.id ? String(item.id) : null}
                onError={useLocal ? undefined : onError}
            />
            {isVideo && (
                <View style={styles.videoIndicator}>
                    <PlayCircle color="#fff" size={20} />
                </View>
            )}
            {item.isFavorite && albumName !== 'Favorites' && albumName !== '/Favorites' && (
                <View style={styles.favoriteIndicator}>
                    <Heart color="#ef4444" fill="#ef4444" size={14} />
                </View>
            )}
            {selectMode && (
                <View style={styles.selectOverlay}>
                    {selectedHashes.has(item.hash) ? (
                        <CheckCircle2 color="#007AFF" fill="#fff" size={24} />
                    ) : (
                        <Circle color="#fff" size={24} />
                    )}
                </View>
            )}
        </TouchableOpacity>
    );
});

// The album's items: every hash the server lists for it, with what the SQLite rows know (dbAssets,
// from AssetDBService.getAssetsByHashes). A photo not in the DB still shows, with defaults.
export function albumItems(hashes, dbAssets) {
    const byHash = new Map();
    for (const row of dbAssets) byHash.set(row.hash, row);
    return hashes.map((hash) => {
        const localAsset = byHash.get(hash);
        return {
            id: localAsset ? localAsset.id : hash, // Use hash as ID to prevent FlatList key collisions
            hash: hash,
            uri: MediaService.getPreviewUrl(hash, localAsset ? localAsset.mediaType : 'image'),
            status: 'remote',
            filename: localAsset ? localAsset.filename : '',
            originalName: localAsset ? localAsset.originalName : null,
            // 0 = unknown: the detail screen then shows no date, not today's.
            creationTime: localAsset ? localAsset.creationTime : 0,
            mediaType: localAsset ? localAsset.mediaType : 'image', // Fallback to image if not in DB
            isFavorite: localAsset ? localAsset.isFavorite : false,
            localCachePath: localAsset ? localAsset.localCachePath : null,
            // Also partial when the row has no taken date (e.g. a video the phone gave none
            // for): the detail screen then asks the server for name and date.
            isMetadataPartial: !localAsset || !(localAsset.creationTime > 0)
        };
    });
}

export default function AlbumDetailScreen() {
    const { t } = useLanguage();
    const serverEpoch = useServerEpoch();
    const [assets, setAssets] = useState([]);
    // The latest items, for event listeners registered once per album.
    const assetsRef = useRef(assets);
    assetsRef.current = assets;
    // Counts the album's reads (full loads and row refreshes): only the latest one's result is
    // shown, so an earlier read that finishes last can't put older rows (e.g. without a
    // just-learned name) back. Leaving the screen counts too: its reads then write nothing.
    const readSeqRef = useRef(0);
    // The full load running, if any: a row refresh then waits for it rather than dropping its
    // result.
    const loadingRef = useRef(null);
    const refreshPendingRef = useRef(false);
    const [loading, setLoading] = useState(true);
    const [unfiledError, setUnfiledError] = useState(false);
    const unfiledRead = useRef(null);
    const [selectMode, setSelectMode] = useState(false);
    const [selectedHashes, setSelectedHashes] = useState(new Set());
    const [promptState, setPromptState] = useState({ visible: false, text: '' });
    const [settingCover, setSettingCover] = useState(false);
    const navigation = useNavigation();
    const route = useRoute();
    const { albumId, albumName: initialAlbumName, fullPath: initialFullPath, unfiled = false } = route.params;
    const [albumName, setAlbumName] = useState(initialAlbumName);
    const [fullPath, setFullPath] = useState(initialFullPath || initialAlbumName);

    const isSystemAlbum = !albumId || albumName.startsWith('/') || albumName === 'Favorites';
    const isFaceAlbum = fullPath && fullPath.startsWith('/Faces/');
    const gallerySource = unfiled ? 'unfiled' : `album_${albumId}`;

    // useLayoutEffect(() => {
    //     navigation.setOptions({
    //         title: albumName || 'Album',
    //         headerShown: true,
    //     });
    // }, [navigation, albumName]);

    useFocusEffect(
        React.useCallback(() => {
            if (unfiled) return;
            // Only load if we haven't loaded yet
            if (assets.length === 0) {
                loadAlbumAssets();
            }
            
            return () => {
                NetworkQueue.cancelGroup('AlbumDetail');
            };
        }, [albumId, assets.length, unfiled])
    );

    useFocusEffect(
        React.useCallback(() => {
            if (!unfiled) return;
            loadUnfiledAssets();
            const subscription = DeviceEventEmitter.addListener('unfiledMembershipChanged', loadUnfiledAssets);
            return () => {
                subscription.remove();
                unfiledRead.current?.abort();
            };
        }, [unfiled])
    );

    useEffect(() => {
        if (unfiled) return;
        const sub1 = DeviceEventEmitter.addListener('albumAssetsUpdated', (updatedAlbumId) => {
            if (String(updatedAlbumId) === String(albumId)) {
                loadAlbumAssets();
            }
        });
        const sub2 = DeviceEventEmitter.addListener('assetRemovedFromAlbum', ({ albumId: updatedAlbumId, hash }) => {
            if (String(updatedAlbumId) === String(albumId)) {
                setAssets(prev => {
                    const newAssets = prev.filter(a => a.hash !== hash);
                    GalleryStore.setAssets(newAssets, `album_${albumId}`);
                    return newAssets;
                });
            }
        });
        // The rows changed (e.g. original names learned or hidden): same photos, their details
        // read again from SQLite. No server call: the album's contents didn't change.
        const sub3 = DeviceEventEmitter.addListener('remoteAssetsUpdated', () => { refreshRows(); });
        return () => {
            sub1.remove();
            sub2.remove();
            sub3.remove();
            // Reads still running write nothing now (GalleryStore is shared by album id, so a
            // later screen for the same id must not get this one's rows).
            dropRunningReads();
        };
    }, [albumId, unfiled]);

    const dropRunningReads = () => {
        readSeqRef.current += 1;
        loadingRef.current = null;
        refreshPendingRef.current = false;
    };

    // Starts a read: returns whether its result may still be shown (no later read, the screen
    // still open, the same sign-in).
    const startRead = () => {
        const seq = ++readSeqRef.current;
        const session = AuthService.getSession();
        return () => seq === readSeqRef.current && AuthService.getSession() === session;
    };

    const refreshRows = async () => {
        if (loadingRef.current) {
            refreshPendingRef.current = true; // after the load, which might have read older rows
            return;
        }
        const hashes = assetsRef.current.map(a => a.hash);
        if (hashes.length === 0) return;
        const isLatest = startRead();
        try {
            const items = albumItems(hashes, await AssetDBService.getAssetsByHashes(hashes));
            if (!isLatest()) return;
            // Unless the album changed meanwhile (e.g. a photo removed from it).
            if (assetsRef.current.map(a => a.hash).join() !== hashes.join()) return;
            assetsRef.current = items;
            setAssets(items);
            GalleryStore.setAssets(items, `album_${albumId}`);
        } catch (error) {
            console.warn('[AlbumDetailScreen] Failed to refresh album rows:', error?.message);
        }
    };

    const loadAlbumAssets = async () => {
        // A refresh still reading drops its result: this load reads newer rows.
        const isLatest = startRead();
        const load = {};
        loadingRef.current = load;
        setLoading(true);
        try {
            // 1. Get asset hashes for this album from server
            const hashes = await RemoteAlbumService.getAlbumAssets(albumId, { priority: 1, groupId: 'AlbumDetail' });

            // 2. Fetch full metadata from local SQLite cache (for the ones we have), and
            // 3. format them for display. We MUST display all hashes, even if not in DB.
            const formattedAssets = hashes.length > 0
                ? albumItems(hashes, await AssetDBService.getAssetsByHashes(hashes))
                : [];
            if (!isLatest()) return;
            assetsRef.current = formattedAssets;
            setAssets(formattedAssets);
            // Also update GalleryStore so swiping works in full screen view
            GalleryStore.setAssets(formattedAssets, `album_${albumId}`);
        } catch (error) {
            console.error('[AlbumDetailScreen] Failed to load album assets:', error);
        } finally {
            if (loadingRef.current === load) {
                loadingRef.current = null;
                setLoading(false);
                const pending = refreshPendingRef.current;
                refreshPendingRef.current = false;
                if (pending && isLatest()) refreshRows();
            }
        }
    };

    const loadUnfiledAssets = async () => {
        unfiledRead.current?.abort();
        const controller = new AbortController();
        unfiledRead.current = controller;
        const session = AuthService.getSession();
        const isCurrent = () => !controller.signal.aborted && AuthService.getSession() === session;
        setLoading(true);
        setUnfiledError(false);
        try {
            const filed = await RemoteAlbumService.getFiledAssetHashes({ signal: controller.signal });
            if (!isCurrent()) return;
            const rows = await AssetDBService.getRemoteAssets({ strict: true });
            if (!isCurrent()) return;
            const matches = rows.filter(item => item.hash && !filed.has(item.hash.toLowerCase()));
            const next = albumItems(matches.map(item => item.hash), matches);
            setAssets(next);
            GalleryStore.setAssets(next, gallerySource);
        } catch (error) {
            if (!isCurrent()) return;
            console.warn('[AlbumDetailScreen] Failed to load unfiled items:', error?.message);
            setUnfiledError(true);
        } finally {
            if (isCurrent()) setLoading(false);
        }
    };

    const handleAssetPress = (item, index) => {
        if (selectMode) {
            const newSet = new Set(selectedHashes);
            if (newSet.has(item.hash)) {
                newSet.delete(item.hash);
            } else {
                newSet.add(item.hash);
            }
            setSelectedHashes(newSet);
        } else {
            navigation.navigate('AssetDetail', { initialIndex: index, source: gallerySource });
        }
    };

    const handleAssetLongPress = (item) => {
        if (!isFaceAlbum || selectMode || item.mediaType === 'video') return;
        Alert.alert(
            t('Set as Cover'),
            t('Use this photo\'s face as the album cover?'),
            [
                { text: t('Cancel'), style: 'cancel' },
                { text: t('Set as Cover'), onPress: () => handleSetAsCover(item) },
            ]
        );
    };

    const handleBatchRemove = () => {
        if (selectedHashes.size === 0) return;
        Alert.alert(
            t('Remove Photos'),
            t('Are you sure you want to remove {{1}} photos from this album?', { 1: selectedHashes.size }),
            [
                { text: t('Cancel'), style: 'cancel' },
                { text: t('Remove'), style: 'destructive', onPress: async () => {
                    setLoading(true);
                    for (const hash of selectedHashes) {
                        await RemoteAlbumService.removeAssetFromAlbum(albumId, hash);
                    }
                    setAssets(prev => {
                        const newAssets = prev.filter(a => !selectedHashes.has(a.hash));
                        GalleryStore.setAssets(newAssets, `album_${albumId}`);
                        return newAssets;
                    });
                    setSelectedHashes(new Set());
                    setSelectMode(false);
                    setLoading(false);
                }}
            ]
        );
    };

    const handleSetAsCover = async (selectedAsset) => {
        if (!selectedAsset) return;
        const hash = selectedAsset.hash;

        // Only needed to disambiguate when the photo has multiple faces --
        // a single-face photo is used as-is, even if there's no cover yet
        // (or the existing cover shows the wrong person).
        const currentCover = RemoteAlbumService._findAlbumInTree(albumId);
        const currentCoverImage = currentCover && currentCover.info.coverImage;

        setSettingCover(true);
        const tempUri = `${FileSystem.cacheDirectory}set_cover_${hash}.jpg`;
        try {
            // Use the large (640px) tier for accurate face detection -- the grid
            // thumbnail (320px) is too small/blurry to embed reliably, and 640
            // is still one of the server's pre-generated sizes so this doesn't
            // trigger an expensive on-demand resize.
            const previewUrl = MediaService.getPreviewUrl(hash, selectedAsset.mediaType, true);
            const downloadRes = await FileSystem.downloadAsync(previewUrl, tempUri);
            if (downloadRes.status !== 200) {
                throw new Error(t('Failed to download photo, HTTP status {{1}}', { 1: downloadRes.status }));
            }

            const result = await AIService.extractBestMatchingFaceCrop(downloadRes.uri, currentCoverImage);
            if (result.error) {
                const messages = {
                    no_faces_found: t('No face was detected in this photo.'),
                    low_confidence: t('The face in this photo doesn\'t look like a confident match for this person (similarity {{1}}). Try a different photo.', { 1: (result.similarity ?? 0).toFixed(2) }),
                    detection_failed: t('Face detection failed on this photo. Try a different one.'),
                    reference_embedding_failed: t('Couldn\'t read this album\'s current cover to compare against.'),
                    no_valid_faces: t('No usable face was found in this photo.'),
                    multiple_faces_no_reference: t('This photo has multiple faces, and there is no existing cover to tell which one to use. Pick a photo with just one face, or set a cover first.'),
                };
                Alert.alert(t('Cannot Set Cover'), messages[result.error] || t('Something went wrong picking a face from this photo.'));
                return;
            }

            const ok = await RemoteAlbumService.updateAlbumCover(albumId, result.croppedImageBase64);
            if (ok) {
                DeviceEventEmitter.emit('albumRenamed', { albumId }); // reuses the same "refresh album lists" listeners
            } else {
                Alert.alert(t('Cannot Set Cover'), t('Could not save the new cover. Please try again.'));
            }
        } catch (e) {
            console.error('[AlbumDetailScreen] Failed to set album cover:', e.message);
            Alert.alert(t('Cannot Set Cover'), t('Something went wrong. Please try again.'));
        } finally {
            await FileSystem.deleteAsync(tempUri, { idempotent: true });
            setSettingCover(false);
        }
    };

    const handleMenuPress = () => {
        Alert.alert(
            t('Album Options'),
            t('Manage "{{1}}"', { 1: albumName }),
            [
                { text: t('Rename'), onPress: () => setPromptState({ visible: true, text: albumName === 'Unnamed' ? '' : albumName }) },
                { text: t('Delete'), style: 'destructive', onPress: confirmDeleteAlbum },
                { text: t('Cancel'), style: 'cancel' }
            ]
        );
    };

    const confirmDeleteAlbum = () => {
        Alert.alert(
            t('Delete Album'),
            t('Are you sure you want to delete "{{1}}"? This will not delete the photos inside.', { 1: albumName }),
            [
                { text: t('Cancel'), style: 'cancel' },
                { text: t('Delete'), style: 'destructive', onPress: async () => {
                    RemoteAlbumService.deleteAlbumFromTree(albumId);
                    DeviceEventEmitter.emit('albumDeleted', albumId);
                    await RemoteAlbumService.deleteAlbum(albumId);
                    navigation.goBack();
                }}
            ]
        );
    };

    const handlePromptSubmit = async () => {
        const text = promptState.text.trim();
        if (!text) {
            setPromptState({ visible: false, text: '' });
            return;
        }
        
        let newFullPath = text;
        if (fullPath && fullPath.includes('/')) {
            const parts = fullPath.split('/');
            if (parts[parts.length - 1] === '') {
                parts.pop();
            }
            parts[parts.length - 1] = newFullPath;
            newFullPath = parts.join('/');
        }

        setPromptState({ visible: false, text: '' });
        setLoading(true);
        RemoteAlbumService.renameAlbumInTree(albumId, text, newFullPath);
        DeviceEventEmitter.emit('albumRenamed', { albumId, newName: text, newFullPath });
        const success = await RemoteAlbumService.updateAlbumInfo(albumId, newFullPath);
        if (success) {
            setAlbumName(text);
            setFullPath(newFullPath);
        }
        setLoading(false);
    };

    const renderItem = ({ item, index }) => (
        <AlbumGridTile
            item={item}
            index={index}
            handleAssetPress={handleAssetPress}
            handleAssetLongPress={handleAssetLongPress}
            selectMode={selectMode}
            selectedHashes={selectedHashes}
            albumName={albumName}
            serverEpoch={serverEpoch}
        />
    );

    return (
        <View style={styles.container}>
            <View style={styles.header}>
                {selectMode ? (
                    <>
                        <TouchableOpacity onPress={() => { setSelectMode(false); setSelectedHashes(new Set()); }} style={styles.headerBtn}>
                            <Text style={styles.headerBtnText}>{t('Cancel')}</Text>
                        </TouchableOpacity>
                        <Text style={styles.title}>
                            {selectedHashes.size > 0 ? t('{{1}} Selected', { 1: selectedHashes.size }) : t('Select Items')}
                        </Text>
                        <TouchableOpacity 
                            onPress={() => setSelectedHashes(selectedHashes.size === assets.length ? new Set() : new Set(assets.map(a => a.hash)))} 
                            style={styles.headerBtn}
                        >
                            <Text style={styles.headerBtnText}>{selectedHashes.size === assets.length ? t('Deselect All') : t('Select All')}</Text>
                        </TouchableOpacity>
                    </>
                ) : (
                    <>
                        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.headerBtn}>
                            <Text style={styles.headerBtnText}>{t('Back')}</Text>
                        </TouchableOpacity>
                        <Text style={styles.title} numberOfLines={1}>{unfiled ? t('Unfiled') : albumName}</Text>
                        <View style={{ flexDirection: 'row' }}>
                            {!unfiled && (
                                <TouchableOpacity onPress={() => setSelectMode(true)} style={styles.headerBtn}>
                                    <Text style={styles.headerBtnText}>{t('Select')}</Text>
                                </TouchableOpacity>
                            )}
                            {!isSystemAlbum && (
                                <TouchableOpacity onPress={handleMenuPress} style={styles.headerIconBtn}>
                                    <MoreVertical color="#007AFF" size={24} />
                                </TouchableOpacity>
                            )}
                        </View>
                    </>
                )}
            </View>

            {unfiledError ? (
                <View style={styles.centerContainer}>
                    <Text style={styles.emptyText}>{t('Could not load unfiled items.')}</Text>
                    <TouchableOpacity accessibilityRole="button" onPress={loadUnfiledAssets} style={styles.headerBtn}>
                        <Text style={styles.headerBtnText}>{t('Try Again')}</Text>
                    </TouchableOpacity>
                </View>
            ) : loading && (unfiled || assets.length === 0) ? (
                <View style={styles.centerContainer}>
                    <ActivityIndicator size="large" color="#007AFF" />
                </View>
            ) : assets.length === 0 ? (
                <View style={styles.centerContainer}>
                    <Text style={styles.emptyText}>{unfiled ? t('No unfiled items') : t('No photos in this album')}</Text>
                </View>
            ) : (
                <FlashList
                    data={assets}
                    renderItem={renderItem}
                    keyExtractor={(item, index) => `${item.id || item.hash}_${index}`}
                    estimatedItemSize={ITEM_SIZE}
                    numColumns={NUM_COLUMNS}
                    contentContainerStyle={{ padding: SPACING }}
                    refreshing={loading}
                    onRefresh={unfiled ? loadUnfiledAssets : loadAlbumAssets}
                />
            )}

            {selectMode && (
                <View style={styles.bottomToolbar}>
                    <TouchableOpacity
                        style={[styles.toolbarBtn, selectedHashes.size === 0 && { opacity: 0.5 }]}
                        disabled={selectedHashes.size === 0}
                        onPress={handleBatchRemove}
                    >
                        <Trash2 color="#ef4444" size={24} />
                        <Text style={styles.toolbarBtnText}>{t('Remove from Album')}</Text>
                    </TouchableOpacity>
                </View>
            )}

            {settingCover && (
                <View style={styles.busyOverlay}>
                    <ActivityIndicator size="large" color="#fff" />
                    <Text style={styles.busyOverlayText}>{t('Finding the best face...')}</Text>
                </View>
            )}

            <Modal
                visible={promptState.visible}
                transparent={true}
                animationType="fade"
                onRequestClose={() => setPromptState({ visible: false, text: '' })}
            >
                <KeyboardAvoidingView 
                    behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
                    style={styles.modalOverlay}
                >
                    <View style={styles.promptContainer}>
                        <Text style={styles.promptTitle}>{t('Rename Album')}</Text>
                        <TextInput
                            style={styles.promptInput}
                            value={promptState.text}
                            onChangeText={t => setPromptState(prev => ({ ...prev, text: t }))}
                            placeholder={t('Album Name')}
                            autoFocus
                            returnKeyType="done"
                            onSubmitEditing={handlePromptSubmit}
                        />
                        <View style={styles.promptActions}>
                            <TouchableOpacity style={styles.promptBtn} onPress={() => setPromptState({ visible: false, text: '' })}>
                                <Text style={styles.promptBtnCancel}>{t('Cancel')}</Text>
                            </TouchableOpacity>
                            <TouchableOpacity style={styles.promptBtn} onPress={handlePromptSubmit}>
                                <Text style={styles.promptBtnSubmit}>{t('Save')}</Text>
                            </TouchableOpacity>
                        </View>
                    </View>
                </KeyboardAvoidingView>
            </Modal>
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
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingTop: 15,
        paddingBottom: 15,
        backgroundColor: '#fff',
        borderBottomWidth: 1,
        borderBottomColor: '#eee',
    },
    headerBtn: {
        paddingVertical: 5,
        paddingHorizontal: 8,
    },
    headerIconBtn: {
        paddingVertical: 5,
        paddingHorizontal: 5,
        marginLeft: 10,
    },
    headerBtnText: {
        color: '#007AFF',
        fontSize: 16,
        fontWeight: '500',
    },
    title: {
        fontSize: 18,
        fontWeight: 'bold',
        color: '#1a1a1a',
        maxWidth: '50%',
        textAlign: 'center',
    },
    centerContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: '#fff',
    },
    itemContainer: {
        width: ITEM_SIZE,
        height: ITEM_SIZE,
        margin: SPACING / 2,
        backgroundColor: '#eee',
    },
    image: {
        width: '100%',
        height: '100%',
    },
    videoIndicator: {
        position: 'absolute',
        bottom: 5,
        left: 5,
    },
    favoriteIndicator: {
        position: 'absolute',
        bottom: 5,
        right: 5,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.3,
        shadowRadius: 1,
        elevation: 2,
    },
    selectOverlay: {
        position: 'absolute',
        top: 5,
        right: 5,
        backgroundColor: 'rgba(255,255,255,0.4)',
        borderRadius: 12,
    },
    bottomToolbar: {
        flexDirection: 'row',
        justifyContent: 'space-around',
        alignItems: 'center',
        paddingVertical: 15,
        paddingBottom: 30,
        backgroundColor: '#f8f8f8',
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: '#d1d1d6',
    },
    toolbarBtn: {
        alignItems: 'center',
        flexDirection: 'row',
    },
    toolbarBtnText: {
        color: '#ef4444',
        fontSize: 16,
        fontWeight: '500',
        marginLeft: 8,
    },
    busyOverlay: {
        ...StyleSheet.absoluteFillObject,
        backgroundColor: 'rgba(0,0,0,0.4)',
        justifyContent: 'center',
        alignItems: 'center',
    },
    busyOverlayText: {
        color: '#fff',
        fontSize: 15,
        marginTop: 12,
    },
    modalOverlay: {
        flex: 1,
        backgroundColor: 'rgba(0,0,0,0.4)',
        justifyContent: 'center',
        alignItems: 'center',
    },
    promptContainer: {
        width: '80%',
        backgroundColor: '#fff',
        borderRadius: 12,
        padding: 20,
        alignItems: 'center',
    },
    promptTitle: {
        fontSize: 18,
        fontWeight: '600',
        marginBottom: 16,
        color: '#333',
    },
    promptInput: {
        width: '100%',
        borderWidth: 1,
        borderColor: '#ddd',
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        fontSize: 16,
        marginBottom: 20,
        backgroundColor: '#f9f9f9',
    },
    promptActions: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        width: '100%',
    },
    promptBtn: {
        paddingVertical: 10,
        paddingHorizontal: 20,
        marginLeft: 10,
    },
    promptBtnCancel: {
        fontSize: 16,
        color: '#666',
    },
    promptBtnSubmit: {
        fontSize: 16,
        fontWeight: '600',
        color: '#007AFF',
    },
    emptyText: {
        fontSize: 16,
        color: '#666',
    }
});
