import { toDetailAssets, dedupeGeoAssets, keepStillListed } from '../photoMapHelpers';

const uri = (m) => `uri:${m.id}`;

test('reuses the timeline object for a photo the timeline has (by id or by hash)', () => {
  const local = { id: '42', hash: 'aa', status: 'synced', filename: 'IMG_1.jpg', creationTime: 5 };
  const remote = { id: 'remote-bb', hash: 'bb', status: 'remote', filename: '3272.jpg', creationTime: 7 };
  const out = toDetailAssets(
    [{ id: 42, hash: 'aa', isLocal: true }, { id: 'bb', hash: 'bb', isLocal: false }],
    [local, remote],
    uri,
  );
  expect(out[0]).toBe(local);
  expect(out[1]).toBe(remote);
});

test('builds a photo-screen item for one the timeline has not loaded, keeping name and date', () => {
  const [item] = toDetailAssets(
    [{ id: 'cc', hash: 'cc', isLocal: false, mediaType: 'photo', filename: '10.jpg', creationTime: 1700000000000 }],
    [],
    uri,
  );
  expect(item).toEqual({
    id: 'remote-cc', hash: 'cc', mediaType: 'photo', filename: '10.jpg', creationTime: 1700000000000,
    isFavorite: false, localCachePath: null,
    status: 'remote', uri: 'uri:cc', isMetadataPartial: false,
  });
});

test('asks the server for name and date when the database has none', () => {
  const [remote, local] = toDetailAssets(
    [{ id: 'dd', hash: 'dd', isLocal: false, mediaType: 'video' }, { id: '7', isLocal: true, mediaType: 'photo' }],
    [],
    uri,
  );
  expect(remote).toMatchObject({ status: 'remote', mediaType: 'video', isMetadataPartial: true, creationTime: 0 });
  expect(local).toMatchObject({ status: 'local', isMetadataPartial: false, uri: 'uri:7' });
});

test('keeps the order of the map list, so the tapped photo opens at its index', () => {
  const out = toDetailAssets([{ id: '3' }, { id: '1' }, { id: '2' }], [{ id: '1', status: 'synced' }], uri);
  expect(out.map(a => a.id)).toEqual(['3', '1', '2']);
});

test('one map point per photo: the phone copy wins over the server copy of the same file', () => {
  const rows = [
    { id: 'aa', hash: 'aa', isLocal: 0 },
    { id: '11', hash: 'aa', isLocal: 1 },
    { id: 'bb', hash: 'bb', isLocal: 0 },
    { id: '22', hash: null, isLocal: 1 },
    { id: '33', hash: 'cc', isLocal: 1 },
    { id: 'cc', hash: 'cc', isLocal: 0 },
  ];
  const out = dedupeGeoAssets(rows);
  expect(out.map(r => r.id)).toEqual(['11', 'bb', '22', '33']);
  expect(out.map(r => !!r.hasServerCopy)).toEqual([true, false, false, true]);
});

test('a phone photo is shown as backed up only when the server has the same file', () => {
  const [backedUp, phoneOnly] = toDetailAssets(
    dedupeGeoAssets([
      { id: 'aa', hash: 'aa', isLocal: 0 }, { id: '11', hash: 'aa', isLocal: 1 },
      { id: '12', hash: 'zz', isLocal: 1 },
    ]),
    [],
    uri,
  );
  expect(backedUp).toMatchObject({ id: '11', status: 'synced' });
  expect(phoneOnly).toMatchObject({ id: '12', status: 'local' });
});

test('a server photo keeps its favorite and offline copy, with the timeline id', () => {
  const [item] = toDetailAssets(
    [{ id: 'ff', hash: 'ff', isLocal: 0, isFavorite: 1, localCachePath: 'file:///fav/ff.jpg', filename: 'a.jpg', creationTime: 1 }],
    [],
    uri,
  );
  expect(item).toMatchObject({ id: 'remote-ff', isFavorite: true, localCachePath: 'file:///fav/ff.jpg' });
});

test('the reopened sheet leaves out photos deleted on the photo screen, keeps the rest', () => {
  const sheet = [{ id: '1', hash: 'a' }, { id: 'b', hash: 'b' }, { id: '3', hash: null }, { id: '4', hash: 'd' }];
  // Photo screen list afterwards: 'a' now only on the server (new id), 'b' deleted, '3' kept.
  const detail = [{ id: 'remote-a', hash: 'a', status: 'remote' }, { id: '3' }, { id: '4', hash: 'd' }];
  expect(keepStillListed(sheet, detail).map(a => a.id)).toEqual(['1', '3', '4']);
});
