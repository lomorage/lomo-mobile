// The Map opens photos in the regular photo screen (AssetDetailScreen), like the timeline,
// albums and search do, so a photo found on the map shows its date, place and album buttons.
// That screen reads its list from GalleryStore, in the shape the timeline uses.

// mapAssets: [{ id, hash, isLocal, hasServerCopy, mediaType, filename, creationTime, isFavorite,
//   localCachePath }] from the map's points.
// galleryAssets: the timeline's list (GalleryStore 'gallery'); its objects are reused when the
//   photo is in it, so the photo screen sees exactly what it would from the timeline.
// buildUri(item): the image URI for a photo the timeline doesn't have loaded.
export function toDetailAssets(mapAssets, galleryAssets, buildUri) {
  const byKey = new Map();
  for (const a of galleryAssets || []) {
    if (a?.id != null) byKey.set(String(a.id), a);
    if (a?.hash) byKey.set(`h:${a.hash}`, a);
  }
  return (mapAssets || []).map((m) => {
    const found = byKey.get(String(m.id)) || (m.hash ? byKey.get(`h:${m.hash}`) : undefined);
    if (found) return found;
    const isLocal = !!m.isLocal;
    if (isLocal) {
      return {
        id: m.id,
        hash: m.hash || null,
        mediaType: m.mediaType || 'photo',
        filename: m.filename || null,
        creationTime: m.creationTime || 0,
        // Backed up only when the server has the same file; otherwise the phone holds the only
        // copy, and the photo screen must not offer it as safe to delete from the phone.
        status: m.hasServerCopy ? 'synced' : 'local',
        uri: buildUri(m),
        isMetadataPartial: false,
      };
    }
    return {
      // The timeline's id for a server photo, so the photo screen's updates and deletes
      // (assetUpdated / assetDeleted, matched by id) reach the timeline's copy of it.
      id: m.hash ? `remote-${m.hash}` : m.id,
      hash: m.hash || null,
      mediaType: m.mediaType || 'photo',
      filename: m.filename || null,
      creationTime: m.creationTime || 0,
      isFavorite: m.isFavorite === 1 || m.isFavorite === true,
      localCachePath: m.localCachePath || null,
      status: 'remote',
      uri: buildUri(m),
      // No name or date in the database yet: the photo screen asks the server for them.
      isMetadataPartial: !(m.filename && m.creationTime),
    };
  });
}

// A backed-up photo still on the phone has two rows (the phone's and the server's, same hash):
// one map point per photo, the phone's, so clusters count photos and each opens once. The phone
// row that had a server twin is marked hasServerCopy: that is what says it is backed up.
export function dedupeGeoAssets(rows) {
  const byHash = new Map();
  const out = [];
  for (const row of rows || []) {
    if (!row?.hash) { out.push(row); continue; }
    const seen = byHash.get(row.hash);
    if (seen === undefined) {
      byHash.set(row.hash, out.length);
      out.push(row);
      continue;
    }
    const kept = out[seen];
    const phone = row.isLocal === 1 ? row : (kept.isLocal === 1 ? kept : null);
    const server = row.isLocal !== 1 ? row : (kept.isLocal !== 1 ? kept : null);
    if (phone && server) out[seen] = { ...phone, hasServerCopy: true };
  }
  return out;
}

// The cluster sheet's photos that are still in the photo screen's list (matched by hash, else
// id): the photo screen drops a photo from that list when it is deleted for good.
export function keepStillListed(sheetAssets, detailAssets) {
  const keys = new Set();
  for (const a of detailAssets || []) {
    if (a?.hash) keys.add(`h:${a.hash}`);
    if (a?.id != null) keys.add(`i:${a.id}`);
  }
  return (sheetAssets || []).filter(a => (a.hash ? keys.has(`h:${a.hash}`) : keys.has(`i:${a.id}`)));
}
