import axios from 'axios';
import AuthService from './AuthService';
import { LomoCollection } from '../models/LomoCollection';

export function isUserAlbumTitle(title) {
  return !!title && !title.startsWith('/') && title !== 'Favorites';
}

class RemoteAlbumService {
  /**
   * Retrieves all albums from the server as a flat list.
   * @param {Object} options - Options like { priority, groupId }
   * @returns {Promise<Array>} Array of album objects.
   */
  async getAlbums(options = {}) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token) {
      if (options.strict) throw new Error('Not signed in to a Lomorage server.');
      console.warn('[RemoteAlbumService] No server URL or token available for getAlbums');
      return [];
    }

    try {
      const response = await axios.get(`${serverUrl}/album`, {
        headers: { Authorization: `token=${token}` },
        timeout: 10000,
        skipAutoProbe: true,
        priority: options.priority ?? 1,
        groupId: options.groupId ?? 'Albums',
        signal: options.signal,
      });
      let albumsData;
      if (Array.isArray(response.data)) {
        albumsData = response.data;
      } else if (response.data?.Albums) {
        albumsData = response.data.Albums;
      } else if (response.data?.albums) {
        albumsData = response.data.albums;
      }
      
      if (options.strict && (!Array.isArray(albumsData) || albumsData.some(a =>
        !(a?.ID || a?.id) || typeof (a.Title || a.title || a.name || a.Name) !== 'string'
      ))) {
        throw new Error('Invalid album list returned by the server.');
      }
      return (albumsData || []).map((a, index) => ({
        id: a.ID || a.id || `album_${index}`,
        name: a.Title || a.title || a.name || a.Name || 'Unnamed Album',
        coverImage: a.CoverImage || a.coverImage || '',
        count: a.AssetsCount || a.assetsCount || a.count || a.Count || 0
      }));
    } catch (error) {
      if (options.strict) throw error;
      if (axios.isCancel(error)) {
        console.log('[RemoteAlbumService] Fetching albums canceled');
      } else {
        console.error('[RemoteAlbumService] Error fetching albums:', error.message);
      }
      // nullOnError lets a caller keep the list already on screen. [] is also
      // what an empty library looks like, so a failed refresh must not use it.
      return options.nullOnError ? null : [];
    }
  }

  /**
   * Retrieves all albums from the server and builds a hierarchical tree.
   * @param {Object} options - Options like { priority, groupId }
   * @returns {Promise<LomoCollection|null>} Root LomoCollection node, or null when nullOnError and the fetch failed.
   */
  async getAlbumsHierarchy(options = {}) {
    const flatAlbums = await this.getAlbums(options);
    if (flatAlbums == null) return null;
    this.rootCollection = LomoCollection.buildCollections(flatAlbums);
    return this.rootCollection;
  }

  getRootCollection() {
    return this.rootCollection;
  }

  renameAlbumInTree(albumId, newName, newFullPath) {
    if (this.rootCollection) {
        return this.rootCollection.renameAlbum(albumId, newName, newFullPath);
    }
    return false;
  }

  deleteAlbumFromTree(albumId) {
    if (this.rootCollection) {
        return this.rootCollection.deleteAlbum(albumId);
    }
    return false;
  }

  /**
   * Retrieves the first page of assets inside a specific album.
   * @param {string} albumId - The ID of the album.
   * @param {Object} options - Options like { priority, groupId }
   * @returns {Promise<Array>} Array of asset hashes.
   */
  async getAlbumAssets(albumId, options = {}) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token || !albumId) {
      console.warn('[RemoteAlbumService] Missing requirements for getAlbumAssets');
      return [];
    }

    try {
      const response = await axios.get(`${serverUrl}/album/${albumId}/assets`, {
        params: { hash: 1, page: 0 },
        headers: { Authorization: `token=${token}` },
        skipAutoProbe: true,
        timeout: 10000,
        priority: options.priority ?? 1,
        groupId: options.groupId ?? 'AlbumDetail',
        signal: options.signal,
      });
      const data = response.data || [];
      // API returns array of objects { Name, Hash } or strings depending on version/params
      return data.map(item => typeof item === 'string' ? item : (item.Hash || item.Name || item.hash || item.name)).filter(Boolean);
    } catch (error) {
      if (axios.isCancel(error)) {
        console.log(`[RemoteAlbumService] Fetching assets for album ${albumId} canceled`);
      } else {
        console.error(`[RemoteAlbumService] Error fetching assets for album ${albumId}:`, error.message);
      }
      return [];
    }
  }

  /**
   * Every asset hash in an album, all pages. Unlike getAlbumAssets it throws when the server
   * can't be read, so a caller deciding what to add never mistakes a failure for an empty album.
   * @param {string|number} albumId
   * @returns {Promise<Set<string>>}
   */
  async getAllAlbumAssetHashes(albumId, options = {}) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token) throw new Error('Not signed in to a Lomorage server.');
    const hashes = new Set();
    // lomod pages by a fixed size and answers an empty page past the end. The cap only guards
    // against a server that never does.
    for (let page = 0; page < 1000; page++) {
      if (options.signal?.aborted) throw new Error('Album read canceled.');
      const response = await axios.get(`${serverUrl}/album/${albumId}/assets`, {
        params: { hash: 1, page },
        headers: { Authorization: `token=${token}` },
        skipAutoProbe: true,
        timeout: 15000,
        priority: 1,
        groupId: options.groupId ?? 'PhoneAlbums',
        signal: options.signal,
      });
      if (options.strict && !Array.isArray(response.data)) throw new Error('Invalid album members returned by the server.');
      const data = Array.isArray(response.data) ? response.data : [];
      if (data.length === 0) return hashes;
      const before = hashes.size;
      for (const item of data) {
        const hash = typeof item === 'string' ? item : (item?.Hash || item?.hash);
        if (options.strict && (typeof hash !== 'string' || !hash)) throw new Error('Missing asset hash in album.');
        if (hash) hashes.add(hash);
      }
      if (hashes.size === before) break;
    }
    if (options.strict) throw new Error('Could not finish reading album pages.');
    return hashes;
  }

  async getFiledAssetHashes({ signal } = {}) {
    const groupId = 'UnfiledAlbum';
    const albums = await this.getAlbums({ strict: true, groupId, signal });
    const hashes = new Set();
    for (const album of albums) {
      // Hidden items stay out of the smart album regardless of their other memberships.
      if (!isUserAlbumTitle(album.name) && album.name !== '/Hidden') continue;
      const members = await this.getAllAlbumAssetHashes(album.id, { strict: true, groupId, signal });
      for (const hash of members) hashes.add(hash.toLowerCase());
    }
    return hashes;
  }

  /**
   * Adds several assets to an album in one request. Throws when the server refuses: lomod
   * inserts them in one statement, so a hash already in the album fails the whole request and
   * callers must leave those out.
   * @param {string|number} albumId
   * @param {string[]} hashes
   */
  async addAssetsToAlbum(albumId, hashes) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token) throw new Error('Not signed in to a Lomorage server.');
    if (!albumId || !hashes || hashes.length === 0) return;
    await axios.post(
      `${serverUrl}/album/${albumId}/assets`,
      JSON.stringify(hashes),
      {
        headers: { Authorization: `token=${token}`, 'Content-Type': 'application/json' },
        timeout: 30000,
        skipAutoProbe: true
      }
    );
  }

  /**
   * Adds an asset to a specific album.
   * @param {string} albumId - The ID of the album.
   * @param {string} assetHash - The hash (ID) of the asset to add.
   * @returns {Promise<boolean>} True if successful.
   */
  async addAssetToAlbum(albumId, assetHash) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token || !albumId || !assetHash) {
      console.warn('[RemoteAlbumService] Missing requirements for addAssetToAlbum');
      return false;
    }

    try {
      const response = await axios.post(
        `${serverUrl}/album/${albumId}/assets`,
        JSON.stringify([assetHash]),
        { headers: { Authorization: `token=${token}`, 'Content-Type': 'application/json' } }
      );
      return response.status === 200 || response.status === 201;
    } catch (error) {
      if (error.response && error.response.status === 500) {
        console.warn(`[RemoteAlbumService] 500 error adding asset ${assetHash} to album ${albumId}. Likely already exists. Ignoring.`);
        return true;
      }
      console.error(`[RemoteAlbumService] Error adding asset ${assetHash} to album ${albumId}:`, error.message);
      return false;
    }
  }

  /**
   * Removes an asset from a specific album.
   * @param {string} albumId - The ID of the album.
   * @param {string} assetHash - The hash (ID) of the asset to remove.
   * @returns {Promise<boolean>} True if successful.
   */
  async removeAssetFromAlbum(albumId, assetHash) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token || !albumId || !assetHash) {
      console.warn('[RemoteAlbumService] Missing requirements for removeAssetFromAlbum');
      return false;
    }

    try {
      const response = await axios.delete(
        `${serverUrl}/album/${albumId}/assets`,
        {
          data: JSON.stringify([assetHash]),
          headers: { Authorization: `token=${token}`, 'Content-Type': 'application/json' }
        }
      );
      return response.status === 200;
    } catch (error) {
      if (error.response && error.response.status === 500) {
        console.warn(`[RemoteAlbumService] 500 error removing asset ${assetHash} from album ${albumId}. Likely doesn't exist. Ignoring.`);
        return true;
      }
      console.error(`[RemoteAlbumService] Error removing asset ${assetHash} from album ${albumId}:`, error.message);
      return false;
    }
  }

  /**
   * Creates a new album on the server
   * @param {string} title 
   */
  async createAlbum(title) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token) return null;

    try {
      const response = await axios.post(`${serverUrl}/album`, {
        Title: title,
        Description: "",
        Author: "Lomorage User" // We can just use a generic or empty string if username isn't easily accessible
      }, {
        headers: { 
          Authorization: `token=${token}`,
          'Content-Type': 'application/json'
        },
        timeout: 10000,
        skipAutoProbe: true
      });
      const a = response.data;
      if (a && a.ID) {
        return {
          id: a.ID,
          name: a.Title,
          count: 0
        };
      }
      return null;
    } catch (e) {
      console.error(`Failed to create album: ${title}`, e);
      throw e;
    }
  }

  /**
   * Finds an album anywhere in the currently cached tree by id.
   * @param {string|number} albumId
   * @returns {LomoAlbum|null}
   */
  _findAlbumInTree(albumId) {
    if (!this.rootCollection) return null;
    let found = null;
    const search = (collection) => {
        for (const album of collection.albums.values()) {
            if (String(album.info.id) === String(albumId)) {
                found = album;
                return;
            }
        }
        if (!found) {
            for (const folder of collection.folders.values()) {
                search(folder);
                if (found) return;
            }
        }
    };
    search(this.rootCollection);
    return found;
  }

  /**
   * Updates an album's information on the server
   * @param {string} albumId
   * @param {string} title
   * @returns {Promise<boolean>}
   */
  async updateAlbumInfo(albumId, title) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token || !albumId) return false;

    // Preserve the existing CoverImage -- this endpoint always overwrites it.
    const existing = this._findAlbumInTree(albumId);
    const existingCoverImage = (existing && existing.info.coverImage) || "";

    try {
      const response = await axios.put(`${serverUrl}/album`, {
        ID: parseInt(albumId, 10),
        Title: title,
        Description: "",
        Author: "Lomorage User",
        CoverImage: existingCoverImage
      }, {
        headers: {
          Authorization: `token=${token}`,
          'Content-Type': 'application/json'
        },
        timeout: 10000,
        skipAutoProbe: true
      });
      return response.status === 200;
    } catch (error) {
      console.error(`[RemoteAlbumService] Error updating album ${albumId}:`, error.message);
      return false;
    }
  }

  /**
   * Updates only an album's cover image, preserving its current title.
   * @param {string} albumId
   * @param {string} coverImageBase64 - Raw (unprefixed) base64 JPEG data.
   * @returns {Promise<boolean>}
   */
  async updateAlbumCover(albumId, coverImageBase64) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token || !albumId || !coverImageBase64) return false;

    // The server requires the full Title in this same PUT, or it'll wipe it.
    const existing = this._findAlbumInTree(albumId);
    const existingTitle = (existing && existing.info.name) || "";

    try {
      const response = await axios.put(`${serverUrl}/album`, {
        ID: parseInt(albumId, 10),
        Title: existingTitle,
        Description: "",
        Author: "Lomorage User",
        CoverImage: coverImageBase64
      }, {
        headers: {
          Authorization: `token=${token}`,
          'Content-Type': 'application/json'
        },
        timeout: 15000,
        skipAutoProbe: true
      });
      if (response.status === 200 && existing) {
        existing.info.coverImage = coverImageBase64;
      }
      return response.status === 200;
    } catch (error) {
      console.error(`[RemoteAlbumService] Error updating cover for album ${albumId}:`, error.message);
      return false;
    }
  }

  /**
   * Deletes an album from the server
   * @param {string} albumId 
   * @returns {Promise<boolean>}
   */
  async deleteAlbum(albumId) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token || !albumId) return false;

    try {
      const response = await axios.delete(`${serverUrl}/album/${albumId}`, {
        headers: { Authorization: `token=${token}` },
        timeout: 10000,
        skipAutoProbe: true
      });
      return response.status === 200;
    } catch (error) {
      console.error(`[RemoteAlbumService] Error deleting album ${albumId}:`, error.message);
      return false;
    }
  }

  /**
   * Deletes multiple albums from the server in a single request.
   * @param {Array<string|number>} albumIds
   * @returns {Promise<boolean>}
   */
  async deleteAlbums(albumIds) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token || !albumIds || albumIds.length === 0) return false;

    try {
      const response = await axios.delete(`${serverUrl}/album`, {
        data: JSON.stringify(albumIds.map(id => parseInt(id, 10))),
        headers: { Authorization: `token=${token}`, 'Content-Type': 'application/json' },
        timeout: 15000,
        skipAutoProbe: true
      });
      return response.status === 200;
    } catch (error) {
      console.error('[RemoteAlbumService] Error batch deleting albums:', error.message);
      return false;
    }
  }

  /**
   * Merges multiple albums into one. The server picks whichever of the given
   * albums has the most assets as the surviving target, moves the rest of the
   * assets into it (de-duping any already shared between them), deletes the
   * other albums, and renames the survivor to `title`.
   * @param {Array<string|number>} albumIds - Must contain at least 2 IDs.
   * @param {string} title - Name for the resulting merged album.
   * @returns {Promise<boolean>}
   */
  async mergeAlbums(albumIds, title) {
    const serverUrl = AuthService.getServerUrl();
    const token = AuthService.getToken();
    if (!serverUrl || !token || !albumIds || albumIds.length < 2) return false;

    try {
      const response = await axios.post(`${serverUrl}/album/merge`, {
        Title: title,
        AlbumIDs: albumIds.map(id => parseInt(id, 10))
      }, {
        headers: { Authorization: `token=${token}`, 'Content-Type': 'application/json' },
        timeout: 20000,
        skipAutoProbe: true
      });
      return response.status === 200;
    } catch (error) {
      console.error('[RemoteAlbumService] Error merging albums:', error.message);
      return false;
    }
  }
}

export default new RemoteAlbumService();
