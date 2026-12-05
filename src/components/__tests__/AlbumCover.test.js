import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Image } from 'expo-image';
import AlbumCover from '../AlbumCover';
import RemoteAlbumService from '../../services/RemoteAlbumService';

let mockFocused = true;
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => mockFocused }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('lucide-react-native', () => ({ Image: () => null }));
jest.mock('../../services/AuthService', () => ({ __esModule: true, default: {} }));
jest.mock('../../services/MediaService', () => ({
    __esModule: true,
    default: { getPreviewUrl: hash => `http://server/preview/${hash}` },
}));

const album = { id: 1, name: 'Photos / Work', count: 2 };
let tree;
let getAlbumAssets;

async function render(info) {
    await act(async () => {
        const cover = <AlbumCover album={info} />;
        if (tree) tree.update(cover);
        else tree = renderer.create(cover);
    });
}

function image() {
    return tree.root.findAllByType(Image)[0];
}

beforeEach(() => {
    mockFocused = true;
    getAlbumAssets = jest.spyOn(RemoteAlbumService, 'getAlbumAssets');
});

afterEach(() => {
    act(() => tree?.unmount());
    tree = null;
    jest.restoreAllMocks();
});

it('uses a member preview and tries the next one if the first cannot load', async () => {
    getAlbumAssets.mockResolvedValue(['first', 'second']);
    await render(album);
    expect(image().props.source.uri).toBe('http://server/preview/first');
    act(() => image().props.onError());
    expect(image().props.source.uri).toBe('http://server/preview/second');
    act(() => image().props.onError());
    expect(image()).toBeUndefined();
});

it('preserves a saved cover and avoids fetching for empty or people albums', async () => {
    await render({ ...album, coverImage: 'savedCover' });
    expect(image().props.source.uri).toBe('data:image/jpeg;base64,savedCover');
    await render({ ...album, count: 0 });
    expect(image()).toBeUndefined();
    await render({ ...album, name: '/Faces/Alice' });
    expect(image()).toBeUndefined();
    expect(getAlbumAssets).not.toHaveBeenCalled();
});

it('refreshes after returning from album details when the earlier cover was removed', async () => {
    getAlbumAssets.mockResolvedValueOnce(['removed', 'remaining']).mockResolvedValueOnce(['remaining']);
    await render(album);
    expect(image().props.source.uri).toBe('http://server/preview/removed');
    mockFocused = false;
    await render({ ...album });
    mockFocused = true;
    await render({ ...album, count: 1 });
    expect(image().props.source.uri).toBe('http://server/preview/remaining');
});

it('cancels the previous lookup when the list reuses a cover row', async () => {
    let resolveOld;
    getAlbumAssets.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    getAlbumAssets.mockResolvedValueOnce(['new']);
    await render(album);
    const { signal } = getAlbumAssets.mock.calls[0][1];
    await render({ ...album, id: 2 });
    expect(signal.aborted).toBe(true);
    await act(async () => resolveOld(['old']));
    expect(image().props.source.uri).toBe('http://server/preview/new');
});
