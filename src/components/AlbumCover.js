import React, { memo, useEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import { Image } from 'expo-image';
import { useIsFocused } from '@react-navigation/native';
import { Image as ImageIcon } from 'lucide-react-native';
import { useServerEpoch } from '../hooks/useServerEpoch';
import MediaService from '../services/MediaService';
import RemoteAlbumService, { isUserAlbumTitle } from '../services/RemoteAlbumService';
import { buildImageDataUri } from '../utils/base64Image';

const MAX_PREVIEW_ATTEMPTS = 3;

export default memo(function AlbumCover({ album, imageStyle, placeholderStyle }) {
    const { id, name, count, coverImage } = album;
    const isFocused = useIsFocused();
    const serverEpoch = useServerEpoch();
    const customUri = useMemo(() => buildImageDataUri(coverImage), [coverImage]);
    const [fallback, setFallback] = useState(null);
    const canLoadFallback = !customUri && count > 0 && isUserAlbumTitle(name);

    useEffect(() => {
        if (!isFocused || !canLoadFallback) return;
        const controller = new AbortController();
        setFallback(null);
        // Fetch one page for mounted album rows. The shared network queue caps
        // concurrent requests and gives navigation requests higher priority.
        RemoteAlbumService.getAlbumAssets(id, {
            priority: 3,
            groupId: 'AlbumCovers',
            signal: controller.signal,
        }).then(hashes => {
            if (!controller.signal.aborted) {
                setFallback({ id, serverEpoch, hashes: hashes.slice(0, MAX_PREVIEW_ATTEMPTS), index: 0 });
            }
        });
        return () => controller.abort();
    }, [canLoadFallback, count, id, isFocused, serverEpoch]);

    // FlashList can reuse a row for a different album before its effect runs.
    const hash = canLoadFallback && fallback?.id === id && fallback.serverEpoch === serverEpoch
        ? fallback.hashes[fallback.index] : null;
    const source = useMemo(() => {
        const uri = customUri || (hash && MediaService.getPreviewUrl(hash, 'image'));
        return uri ? { uri } : null;
    }, [customUri, hash]);

    if (!source) {
        return <View style={placeholderStyle}><ImageIcon color="#8E8E93" size={28} strokeWidth={1.5} /></View>;
    }

    return (
        <Image
            source={source}
            style={imageStyle}
            contentFit="cover"
            cachePolicy={customUri ? 'memory' : 'memory-disk'}
            recyclingKey={`${id}:${hash || 'custom'}`}
            onError={hash ? () => setFallback(current => {
                if (current?.id !== id || current.serverEpoch !== serverEpoch || current.hashes[current.index] !== hash) {
                    return current;
                }
                return { ...current, index: current.index + 1 };
            }) : undefined}
        />
    );
});
