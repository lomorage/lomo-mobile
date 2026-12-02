jest.mock('axios');
jest.mock('../AuthService', () => ({
  getServerUrl: jest.fn(() => 'http://localhost:8000'),
  getToken: jest.fn(() => 'test-token'),
}));

const axios = require('axios');
const AuthService = require('../AuthService');
import RemoteAlbumService from '../RemoteAlbumService';

beforeEach(() => {
  jest.clearAllMocks();
  AuthService.getServerUrl.mockReturnValue('http://localhost:8000');
  AuthService.getToken.mockReturnValue('test-token');
  RemoteAlbumService.rootCollection = undefined;
  axios.isCancel = jest.fn(() => false);
});

describe('getAlbums', () => {
  test('returns [] without making a request when server url/token are missing', async () => {
    AuthService.getServerUrl.mockReturnValue(null);
    const result = await RemoteAlbumService.getAlbums();
    expect(result).toEqual([]);
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('handles a bare array response', async () => {
    axios.get.mockResolvedValue({ data: [{ ID: '1', Title: 'Trip' }] });
    const result = await RemoteAlbumService.getAlbums();
    expect(result).toEqual([{ id: '1', name: 'Trip', coverImage: '', count: 0 }]);
  });

  test('handles a { Albums: [...] } wrapper', async () => {
    axios.get.mockResolvedValue({ data: { Albums: [{ ID: '1', Title: 'Trip' }] } });
    const result = await RemoteAlbumService.getAlbums();
    expect(result).toHaveLength(1);
  });

  test('handles a lowercase { albums: [...] } wrapper', async () => {
    axios.get.mockResolvedValue({ data: { albums: [{ id: '1', name: 'Trip' }] } });
    const result = await RemoteAlbumService.getAlbums();
    expect(result).toHaveLength(1);
  });

  test('normalizes whichever field-name casing the server used', async () => {
    axios.get.mockResolvedValue({
      data: [
        { ID: '1', Title: 'A', CoverImage: 'cover.jpg', AssetsCount: 5 },
        { id: '2', name: 'B', coverImage: 'cover2.jpg', count: 3 },
      ],
    });
    const result = await RemoteAlbumService.getAlbums();
    expect(result).toEqual([
      { id: '1', name: 'A', coverImage: 'cover.jpg', count: 5 },
      { id: '2', name: 'B', coverImage: 'cover2.jpg', count: 3 },
    ]);
  });

  test('falls back to a generated id and placeholder name for a malformed entry', async () => {
    axios.get.mockResolvedValue({ data: [{}] });
    const result = await RemoteAlbumService.getAlbums();
    expect(result).toEqual([{ id: 'album_0', name: 'Unnamed Album', coverImage: '', count: 0 }]);
  });

  test('returns [] (not a rejection) on a network error', async () => {
    axios.get.mockRejectedValue(new Error('network down'));
    await expect(RemoteAlbumService.getAlbums()).resolves.toEqual([]);
  });

  test('returns null on a network error when nullOnError is set and keeps the current tree', async () => {
    RemoteAlbumService.rootCollection = { keep: true };
    axios.get.mockRejectedValue(new Error('network down'));
    await expect(RemoteAlbumService.getAlbums({ nullOnError: true })).resolves.toBeNull();
    await expect(RemoteAlbumService.getAlbumsHierarchy({ nullOnError: true })).resolves.toBeNull();
    expect(RemoteAlbumService.rootCollection).toEqual({ keep: true });
  });

  test('returns [] on a canceled request too', async () => {
    axios.isCancel = jest.fn(() => true);
    axios.get.mockRejectedValue(new Error('canceled'));
    await expect(RemoteAlbumService.getAlbums()).resolves.toEqual([]);
  });
});

describe('getFiledAssetHashes', () => {
  test('reads all pages of nested user albums and excludes hidden photos without counting Favorites or People', async () => {
    axios.get
      .mockResolvedValueOnce({ data: { Albums: [
        { ID: 1, Title: 'Work/Site A' },
        { ID: 2, Title: 'Favorites' },
        { ID: 3, Title: '/Favorites' },
        { ID: 4, Title: '/Faces/Alice' },
        { ID: 5, Title: '/Hidden' },
      ] } })
      .mockResolvedValueOnce({ data: [{ Hash: 'ABC' }] })
      .mockResolvedValueOnce({ data: ['def'] })
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [{ Hash: 'hidden' }] })
      .mockResolvedValueOnce({ data: [] });

    expect(await RemoteAlbumService.getFiledAssetHashes()).toEqual(new Set(['abc', 'def', 'hidden']));
    expect(axios.get.mock.calls.slice(1).map(([url, config]) => [url.split('/').at(-2), config.params.page]))
      .toEqual([['1', 0], ['1', 1], ['1', 2], ['5', 0], ['5', 1]]);
  });

  test('rejects a partial result when a later page fails or repeats', async () => {
    const albums = { data: [{ ID: 1, Title: 'Work' }] };
    const firstPage = { data: [{ Hash: 'abc' }] };
    axios.get.mockResolvedValueOnce(albums).mockResolvedValueOnce(firstPage).mockRejectedValueOnce(new Error('network down'));
    await expect(RemoteAlbumService.getFiledAssetHashes()).rejects.toThrow('network down');

    axios.get.mockResolvedValueOnce(albums).mockResolvedValueOnce(firstPage).mockResolvedValueOnce(firstPage);
    await expect(RemoteAlbumService.getFiledAssetHashes()).rejects.toThrow('Could not finish reading album pages.');
  });
});

describe('getAlbumAssets', () => {
  test('returns [] when albumId is missing', async () => {
    const result = await RemoteAlbumService.getAlbumAssets(null);
    expect(result).toEqual([]);
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('handles a plain array of hash strings', async () => {
    axios.get.mockResolvedValue({ data: ['hash1', 'hash2'] });
    const result = await RemoteAlbumService.getAlbumAssets('album1');
    expect(result).toEqual(['hash1', 'hash2']);
  });

  test('handles an array of objects, preferring Hash/Name field variants', async () => {
    axios.get.mockResolvedValue({ data: [{ Hash: 'h1' }, { Name: 'n1' }, { hash: 'h2' }] });
    const result = await RemoteAlbumService.getAlbumAssets('album1');
    expect(result).toEqual(['h1', 'n1', 'h2']);
  });

  test('filters out entries with no usable identifier', async () => {
    axios.get.mockResolvedValue({ data: [{ Hash: 'h1' }, {}, { Hash: '' }] });
    const result = await RemoteAlbumService.getAlbumAssets('album1');
    expect(result).toEqual(['h1']);
  });

  test('returns [] on error', async () => {
    axios.get.mockRejectedValue(new Error('boom'));
    await expect(RemoteAlbumService.getAlbumAssets('album1')).resolves.toEqual([]);
  });
});

describe('addAssetToAlbum', () => {
  test('returns false when required params are missing', async () => {
    await expect(RemoteAlbumService.addAssetToAlbum(null, 'hash1')).resolves.toBe(false);
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('returns true on 200/201', async () => {
    axios.post.mockResolvedValue({ status: 200 });
    await expect(RemoteAlbumService.addAssetToAlbum('album1', 'hash1')).resolves.toBe(true);
  });

  test('treats a 500 response as success (asset likely already in the album)', async () => {
    axios.post.mockRejectedValue({ response: { status: 500 } });
    await expect(RemoteAlbumService.addAssetToAlbum('album1', 'hash1')).resolves.toBe(true);
  });

  test('returns false on other errors', async () => {
    axios.post.mockRejectedValue({ response: { status: 404 }, message: 'not found' });
    await expect(RemoteAlbumService.addAssetToAlbum('album1', 'hash1')).resolves.toBe(false);
  });
});

describe('removeAssetFromAlbum', () => {
  test('returns false when required params are missing', async () => {
    await expect(RemoteAlbumService.removeAssetFromAlbum('album1', null)).resolves.toBe(false);
    expect(axios.delete).not.toHaveBeenCalled();
  });

  test('returns true on 200', async () => {
    axios.delete.mockResolvedValue({ status: 200 });
    await expect(RemoteAlbumService.removeAssetFromAlbum('album1', 'hash1')).resolves.toBe(true);
  });

  test('treats a 500 response as success (asset likely already removed)', async () => {
    axios.delete.mockRejectedValue({ response: { status: 500 } });
    await expect(RemoteAlbumService.removeAssetFromAlbum('album1', 'hash1')).resolves.toBe(true);
  });

  test('returns false on other errors', async () => {
    axios.delete.mockRejectedValue({ response: { status: 404 }, message: 'not found' });
    await expect(RemoteAlbumService.removeAssetFromAlbum('album1', 'hash1')).resolves.toBe(false);
  });
});

describe('createAlbum', () => {
  test('returns null without making a request when server url/token are missing', async () => {
    AuthService.getServerUrl.mockReturnValue(null);
    await expect(RemoteAlbumService.createAlbum('/Faces/alice')).resolves.toBeNull();
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('returns the normalized new album on success', async () => {
    axios.post.mockResolvedValue({ data: { ID: 'new1', Title: '/Faces/alice' } });
    await expect(RemoteAlbumService.createAlbum('/Faces/alice')).resolves.toEqual({
      id: 'new1', name: '/Faces/alice', count: 0,
    });
  });

  test('returns null if the server response has no ID', async () => {
    axios.post.mockResolvedValue({ data: {} });
    await expect(RemoteAlbumService.createAlbum('/Faces/alice')).resolves.toBeNull();
  });

  test('propagates (does not swallow) errors, unlike the other write methods', async () => {
    axios.post.mockRejectedValue(new Error('server exploded'));
    await expect(RemoteAlbumService.createAlbum('/Faces/alice')).rejects.toThrow('server exploded');
  });
});

describe('updateAlbumInfo / deleteAlbum guard clauses', () => {
  test('updateAlbumInfo returns false when albumId is missing', async () => {
    await expect(RemoteAlbumService.updateAlbumInfo(null, 'New Title')).resolves.toBe(false);
    expect(axios.put).not.toHaveBeenCalled();
  });

  test('updateAlbumInfo returns true on success', async () => {
    axios.put.mockResolvedValue({ status: 200 });
    await expect(RemoteAlbumService.updateAlbumInfo('album1', 'New Title')).resolves.toBe(true);
  });

  test('updateAlbumInfo returns false on error', async () => {
    axios.put.mockRejectedValue(new Error('boom'));
    await expect(RemoteAlbumService.updateAlbumInfo('album1', 'New Title')).resolves.toBe(false);
  });

  test('updateAlbumInfo preserves the existing CoverImage from the cached tree', async () => {
    const { LomoCollection, LomoAlbum } = require('../../models/LomoCollection');
    const root = new LomoCollection('');
    root.addAlbum(new LomoAlbum('alice', { id: 'album1', name: 'alice', coverImage: 'existing-cover-b64' }));
    RemoteAlbumService.rootCollection = root;

    axios.put.mockResolvedValue({ status: 200 });
    await RemoteAlbumService.updateAlbumInfo('album1', 'New Title');

    expect(axios.put).toHaveBeenCalledWith('http://localhost:8000/album', expect.objectContaining({
      CoverImage: 'existing-cover-b64',
    }), expect.any(Object));
  });

  test('deleteAlbum returns false when albumId is missing', async () => {
    await expect(RemoteAlbumService.deleteAlbum(null)).resolves.toBe(false);
    expect(axios.delete).not.toHaveBeenCalled();
  });

  test('deleteAlbum returns true on success', async () => {
    axios.delete.mockResolvedValue({ status: 200 });
    await expect(RemoteAlbumService.deleteAlbum('album1')).resolves.toBe(true);
  });

  test('deleteAlbum returns false on error', async () => {
    axios.delete.mockRejectedValue(new Error('boom'));
    await expect(RemoteAlbumService.deleteAlbum('album1')).resolves.toBe(false);
  });
});

describe('updateAlbumCover', () => {
  test('returns false without making a request when albumId or coverImageBase64 is missing', async () => {
    await expect(RemoteAlbumService.updateAlbumCover(null, 'b64data')).resolves.toBe(false);
    await expect(RemoteAlbumService.updateAlbumCover('album1', '')).resolves.toBe(false);
    expect(axios.put).not.toHaveBeenCalled();
  });

  test('sends the new cover with the existing Title preserved from the cached tree', async () => {
    const { LomoCollection, LomoAlbum } = require('../../models/LomoCollection');
    const root = new LomoCollection('');
    root.addAlbum(new LomoAlbum('alice', { id: '1', name: '/Faces/alice', coverImage: 'old-cover-b64' }));
    RemoteAlbumService.rootCollection = root;

    axios.put.mockResolvedValue({ status: 200 });
    await expect(RemoteAlbumService.updateAlbumCover('1', 'new-cover-b64')).resolves.toBe(true);

    expect(axios.put).toHaveBeenCalledWith('http://localhost:8000/album', expect.objectContaining({
      ID: 1,
      Title: '/Faces/alice',
      CoverImage: 'new-cover-b64',
    }), expect.any(Object));
  });

  test('updates the cached tree entry\'s coverImage on success', async () => {
    const { LomoCollection, LomoAlbum } = require('../../models/LomoCollection');
    const root = new LomoCollection('');
    const album = new LomoAlbum('alice', { id: 'album1', name: '/Faces/alice', coverImage: 'old-cover-b64' });
    root.addAlbum(album);
    RemoteAlbumService.rootCollection = root;

    axios.put.mockResolvedValue({ status: 200 });
    await RemoteAlbumService.updateAlbumCover('album1', 'new-cover-b64');

    expect(album.info.coverImage).toBe('new-cover-b64');
  });

  test('returns false on error and leaves the cached tree untouched', async () => {
    const { LomoCollection, LomoAlbum } = require('../../models/LomoCollection');
    const root = new LomoCollection('');
    const album = new LomoAlbum('alice', { id: 'album1', name: '/Faces/alice', coverImage: 'old-cover-b64' });
    root.addAlbum(album);
    RemoteAlbumService.rootCollection = root;

    axios.put.mockRejectedValue(new Error('boom'));
    await expect(RemoteAlbumService.updateAlbumCover('album1', 'new-cover-b64')).resolves.toBe(false);
    expect(album.info.coverImage).toBe('old-cover-b64');
  });
});

describe('deleteAlbums', () => {
  test('returns false without making a request when albumIds is missing/empty', async () => {
    await expect(RemoteAlbumService.deleteAlbums(null)).resolves.toBe(false);
    await expect(RemoteAlbumService.deleteAlbums([])).resolves.toBe(false);
    expect(axios.delete).not.toHaveBeenCalled();
  });

  test('sends a DELETE /album with a JSON array of numeric ids and returns true on 200', async () => {
    axios.delete.mockResolvedValue({ status: 200 });
    await expect(RemoteAlbumService.deleteAlbums(['1', '2', 3])).resolves.toBe(true);
    expect(axios.delete).toHaveBeenCalledWith('http://localhost:8000/album', expect.objectContaining({
      data: JSON.stringify([1, 2, 3]),
    }));
  });

  test('returns false on error', async () => {
    axios.delete.mockRejectedValue(new Error('boom'));
    await expect(RemoteAlbumService.deleteAlbums(['1', '2'])).resolves.toBe(false);
  });
});

describe('mergeAlbums', () => {
  test('returns false without making a request when fewer than 2 albumIds are given', async () => {
    await expect(RemoteAlbumService.mergeAlbums(null, 'Alice')).resolves.toBe(false);
    await expect(RemoteAlbumService.mergeAlbums(['1'], 'Alice')).resolves.toBe(false);
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('posts Title and numeric AlbumIDs to /album/merge and returns true on 200', async () => {
    axios.post.mockResolvedValue({ status: 200 });
    await expect(RemoteAlbumService.mergeAlbums(['1', '2'], 'Alice')).resolves.toBe(true);
    expect(axios.post).toHaveBeenCalledWith(
      'http://localhost:8000/album/merge',
      { Title: 'Alice', AlbumIDs: [1, 2] },
      expect.any(Object)
    );
  });

  test('returns false on error', async () => {
    axios.post.mockRejectedValue(new Error('boom'));
    await expect(RemoteAlbumService.mergeAlbums(['1', '2'], 'Alice')).resolves.toBe(false);
  });
});

describe('tree helpers before any hierarchy has been fetched', () => {
  test('renameAlbumInTree / deleteAlbumFromTree return false without a rootCollection', () => {
    expect(RemoteAlbumService.renameAlbumInTree('a1', 'New', '/New')).toBe(false);
    expect(RemoteAlbumService.deleteAlbumFromTree('a1')).toBe(false);
  });

  test('getRootCollection returns undefined before getAlbumsHierarchy has run', () => {
    expect(RemoteAlbumService.getRootCollection()).toBeUndefined();
  });
});
