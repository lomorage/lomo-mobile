import { countByMediaType, describeCounts, describeWhen, summarizeBackup, summarizeVerification } from '../backupSummary';

test('summarizes photos and videos, treating anything not video as a photo', () => {
  const summary = summarizeBackup([
    { mediaType: 'photo', total: 100, backedUp: 90, backedUpBytes: 9000, unknownSize: 0 },
    { mediaType: 'video', total: 10, backedUp: 4, backedUpBytes: 40000, unknownSize: 1 },
    { mediaType: null, total: 2, backedUp: 2, backedUpBytes: 20, unknownSize: 0 },
  ]);
  expect(summary.photos).toEqual({ total: 102, backedUp: 92, bytes: 9020, unknownSize: 0, excluded: 0, rejected: 0, removed: 0 });
  expect(summary.videos).toEqual({ total: 10, backedUp: 4, bytes: 40000, unknownSize: 1, excluded: 0, rejected: 0, removed: 0 });
  expect(summary.total).toBe(112);
  expect(summary.backedUp).toBe(96);
  expect(summary.notBackedUp).toBe(16);
  expect(summary.backedUpBytes).toBe(49020);
  expect(summary.sizeIsPartial).toBe(true);
});

test('photos in albums excluded from backup are skipped, not "not backed up yet"', () => {
  const summary = summarizeBackup([
    { mediaType: 'photo', total: 100, backedUp: 60, backedUpBytes: 600, unknownSize: 0, excluded: 30 },
    { mediaType: 'video', total: 5, backedUp: 5, backedUpBytes: 500, unknownSize: 0, excluded: 0 },
  ]);
  expect(summary.skipped).toBe(30);
  expect(summary.notBackedUp).toBe(10);
  expect(summary.photos.excluded).toBe(30);
});

test('photos the server refused are counted apart from "not backed up yet"', () => {
  // They are not waiting for anything: the server examined these files and will refuse them
  // again, so counting them as pending would be a number that never goes down.
  const summary = summarizeBackup([
    { mediaType: 'photo', total: 100, backedUp: 60, backedUpBytes: 600, unknownSize: 0, excluded: 30, rejected: 4 },
    { mediaType: 'video', total: 5, backedUp: 4, backedUpBytes: 500, unknownSize: 0, excluded: 0, rejected: 1 },
  ]);
  expect(summary.rejected).toBe(5);
  expect(summary.skipped).toBe(30);
  expect(summary.notBackedUp).toBe(6);
  expect(summary.photos.rejected).toBe(4);
});

test('empty library', () => {
  expect(summarizeBackup([])).toMatchObject({ total: 0, backedUp: 0, skipped: 0, notBackedUp: 0, backedUpBytes: 0, sizeIsPartial: false });
});

test('describes counts in plain words', () => {
  expect(describeCounts(1, 0)).toBe('1 photo');
  expect(describeCounts(12438, 2)).toBe('12,438 photos and 2 videos');
  expect(describeCounts(0, 1)).toBe('1 video');
  expect(describeCounts(0, 0)).toBe('nothing');
});

test('counts items by media type', () => {
  expect(countByMediaType([{ mediaType: 'video' }, { mediaType: 'photo' }, {}])).toEqual({ photos: 2, videos: 1 });
});

test('summarizes a library verification: only confirmed items count as safe', () => {
  const items = [
    { id: 'p1', mediaType: 'photo', sizeBytes: 100 },
    { id: 'p2', mediaType: 'photo', sizeBytes: 0 },
    { id: 'v1', mediaType: 'video', sizeBytes: 1000 },
    { id: 'v2', mediaType: 'video', sizeBytes: 5000 },
  ];
  const result = summarizeVerification(items, {
    safe: ['p1', 'p2', 'v1'], unsafe: [{ id: 'v2', reason: 'file_missing' }], weakEvidence: false,
  });
  expect(result).toEqual({
    safePhotos: 2, safeVideos: 1, safeCount: 3, safeBytes: 1100, sizeIsPartial: true,
    unconfirmedCount: 1, restoringCount: 0, missingCount: 1, weakEvidence: false,
  });
});

test('counts files the computer lost apart: being restored, or missing', () => {
  const items = ['a', 'b', 'c', 'd'].map(id => ({ id, mediaType: 'photo', sizeBytes: 1 }));
  const result = summarizeVerification(items, {
    safe: ['a'],
    unsafe: [{ id: 'b', reason: 'file_missing_restoring' }, { id: 'c', reason: 'file_missing_restoring' }, { id: 'd', reason: 'damaged' }],
  });
  expect(result).toMatchObject({ unconfirmedCount: 3, restoringCount: 2, missingCount: 0 });
});

test('describes when the last backup happened', () => {
  const now = new Date(2026, 9, 8, 15, 0).getTime();
  expect(describeWhen(new Date(2026, 9, 8, 12, 22).getTime(), now)).toBe('today at 12:22 PM');
  expect(describeWhen(new Date(2026, 9, 7, 9, 5).getTime(), now)).toBe('yesterday at 9:05 AM');
  expect(describeWhen(new Date(2026, 9, 3, 18, 40).getTime(), now)).toBe('Oct 3 at 6:40 PM');
  expect(describeWhen(new Date(2025, 0, 2, 8, 0).getTime(), now)).toBe('Jan 2, 2025 at 8:00 AM');
});

test('photos deleted from the backup by the user are not "still to back up"', () => {
  const summary = summarizeBackup([
    { mediaType: 'photo', total: 10, backedUp: 5, backedUpBytes: 50, unknownSize: 0, excluded: 1, rejected: 1, removed: 2 },
  ]);
  expect(summary.removed).toBe(2);
  expect(summary.notBackedUp).toBe(1);
});
