import { wantsOriginal, getCacheKey, detailPhotoCachePolicy } from '../assetDetailScreenHelpers';

test('the full-size cache preference applies only to original photos', () => {
    const remotePhoto = { status: 'remote', mediaType: 'photo' };
    const syncedPhoto = { status: 'synced', mediaType: 'photo' };
    const video = { status: 'remote', mediaType: 'video' };
    expect(detailPhotoCachePolicy(remotePhoto, 'original', true)).toBe('memory-disk');
    expect(detailPhotoCachePolicy(remotePhoto, 'original', false)).toBe('memory');
    expect(detailPhotoCachePolicy(syncedPhoto, null, false)).toBe('memory');
    expect(detailPhotoCachePolicy(remotePhoto, null, false)).toBe('memory-disk');
    expect(detailPhotoCachePolicy(video, null, false)).toBe('memory-disk');
});

describe('getCacheKey', () => {
  test('uses the hash directly for a remote asset', () => {
    expect(getCacheKey({ status: 'remote', hash: 'abc123', id: 'ignored' })).toBe('abc123');
  });

  test('sanitizes non-alphanumeric characters out of the id for local/synced assets', () => {
    expect(getCacheKey({ status: 'local', id: 'ABCD-1234/EFGH_5678' })).toBe('ABCD1234EFGH5678');
  });

  test('returns an empty string when a local/synced asset has no id', () => {
    expect(getCacheKey({ status: 'synced', id: null })).toBe('');
    expect(getCacheKey({ status: 'local' })).toBe('');
  });
});

describe('formatTakenDate', () => {
    const { formatTakenDate } = require('../assetDetailScreenHelpers');

    it('uses the taken time when known', () => {
        const ms = new Date(2024, 6, 4, 15, 30).getTime();
        expect(formatTakenDate({ creationTime: ms })).toBe(new Date(ms).toLocaleString());
    });

    it('falls back to the modification time, in seconds or ms', () => {
        const ms = new Date(2024, 6, 4, 15, 30).getTime();
        expect(formatTakenDate({ creationTime: 0, modificationTime: ms })).toBe(new Date(ms).toLocaleString());
        expect(formatTakenDate({ creationTime: 0, modificationTime: ms / 1000 })).toBe(new Date(ms).toLocaleString());
    });

    it('shows nothing rather than 1970 when no date is known', () => {
        expect(formatTakenDate({ creationTime: 0 })).toBe('');
        expect(formatTakenDate({})).toBe('');
        expect(formatTakenDate(undefined)).toBe('');
    });
});

describe('formatTakenDate units', () => {
    const { formatTakenDate } = require('../assetDetailScreenHelpers');

    it('reads a creationTime in seconds as well as milliseconds', () => {
        const ms = new Date(2024, 6, 4, 15, 30).getTime();
        expect(formatTakenDate({ creationTime: ms / 1000 })).toBe(new Date(ms).toLocaleString());
    });
});

describe('contentAspectOf', () => {
    const { contentAspectOf } = require('../assetDetailScreenHelpers');

    it('prefers the size the image view reported after loading', () => {
        expect(contentAspectOf({ mediaType: 'photo', width: 2000, height: 1500 }, { w: 1500, h: 2000 })).toBeCloseTo(0.75);
    });

    it('falls back to the library size, and to unknown', () => {
        expect(contentAspectOf({ mediaType: 'photo', width: 2000, height: 1000 }, undefined)).toBe(2);
        expect(contentAspectOf({ mediaType: 'photo' }, undefined)).toBeUndefined();
    });

    it('does not guess for videos (rotated sizes, the player letterboxes itself)', () => {
        expect(contentAspectOf({ mediaType: 'video', width: 1920, height: 1080 }, { w: 640, h: 360 })).toBeUndefined();
    });
});

describe('mergeServerMetadata', () => {
    const { mergeServerMetadata } = require('../assetDetailScreenHelpers');
    // What lomod really sends for GET /asset/metadata/<hash> (Go struct types.Asset: capitalised keys).
    const server = { Name: '20240704_153000.mp4', Hash: 'abc', Date: '2024-07-04 15:30:00', Status: 0 };

    it('fills name, date and the video type of an album item the phone has no details for', () => {
        const merged = mergeServerMetadata(
            { id: 'abc', hash: 'abc', mediaType: 'image', creationTime: 0, filename: '', isMetadataPartial: true },
            server,
        );
        expect(merged.filename).toBe('20240704_153000.mp4');
        expect(merged.creationTime).toBe(Date.UTC(2024, 6, 4, 15, 30, 0));
        expect(merged.mediaType).toBe('video');
        expect(merged.isMetadataPartial).toBe(false);
    });

    it('keeps what the item already knows', () => {
        const taken = new Date(2024, 6, 4, 9, 0).getTime();
        const merged = mergeServerMetadata(
            { id: 'x', mediaType: 'photo', creationTime: taken, filename: 'PXL_1.jpg', isMetadataPartial: true },
            { Name: '20240704_7.jpg', Date: '2020-01-01 00:00:00' },
        );
        expect(merged).toMatchObject({ filename: 'PXL_1.jpg', creationTime: taken, mediaType: 'photo', isMetadataPartial: false });
    });

    it('survives an empty or unexpected answer', () => {
        const merged = mergeServerMetadata({ id: 'x', mediaType: 'image', creationTime: 0, isMetadataPartial: true }, {});
        expect(merged).toMatchObject({ filename: '', creationTime: 0, mediaType: 'image', isMetadataPartial: false });
    });
});

describe('wantsOriginal', () => {
  const photo = { status: 'remote', hash: 'h', mediaType: 'photo' };
  it('is true for a remote photo', () => expect(wantsOriginal(photo)).toBe(true));
  it('is true for a favorite with an offline copy: that copy is only a 640 px preview', () => {
    expect(wantsOriginal({ ...photo, localCachePath: 'file:///x' })).toBe(true);
  });
  it('is false for videos, local items and no hash', () => {
    expect(wantsOriginal({ ...photo, mediaType: 'video' })).toBe(false);
    expect(wantsOriginal({ ...photo, status: 'local' })).toBe(false);
    expect(wantsOriginal({ ...photo, hash: '' })).toBe(false);
    expect(wantsOriginal(undefined)).toBe(false);
  });
});

describe('formatLocation', () => {
  const { formatLocation, validCoords, hasPlaceName } = require('../assetDetailScreenHelpers');

  test('shows the place name, without repeating a part', () => {
    expect(formatLocation({ city: 'Cluj-Napoca', region: 'Cluj', country: 'Romania', latitude: 46.77, longitude: 23.6 }))
      .toBe('Cluj-Napoca, Cluj, Romania');
    expect(formatLocation({ city: 'Singapore', region: 'Singapore', country: 'Singapore' })).toBe('Singapore');
  });

  test('falls back to the coordinates while there is no place name', () => {
    expect(formatLocation({ latitude: 46.7712345, longitude: 23.6236789 })).toBe('46.77123, 23.62368');
  });

  test('shows nothing for no location, including 0,0', () => {
    expect(formatLocation(null)).toBe('');
    expect(formatLocation({ latitude: 0, longitude: 0 })).toBe('');
    expect(validCoords(91, 10)).toBeNull();
    expect(hasPlaceName({ city: '  ' })).toBe(false);
  });
});
