import { english } from '../i18n/messages';

// Parses the fixed set of quick-filter time chip values (e.g. "yesterday",
// "last week", or a bare 4-digit year) into a {startTime, endTime} range, or
// null if the value isn't one of the recognized chip tokens. For parsing a
// date embedded in free-text search queries, see services/ai/searchQueryParser.
export const parseTimeTokenExtra = (value) => {
    const val = value.trim().toLowerCase();
    const now = new Date();

    const startOfDay = (d) => {
        const nd = new Date(d);
        nd.setHours(0, 0, 0, 0);
        return nd.getTime();
    };
    const endOfDay = (d) => {
        const nd = new Date(d);
        nd.setHours(23, 59, 59, 999);
        return nd.getTime();
    };

    if (/^\d{4}$/.test(val)) {
        const year = parseInt(val, 10);
        const startTime = new Date(year, 0, 1, 0, 0, 0, 0).getTime();
        const endTime = new Date(year, 11, 31, 23, 59, 59, 999).getTime();
        return { startTime, endTime };
    }

    if (val === 'yesterday') {
        const yesterday = new Date(now);
        yesterday.setDate(now.getDate() - 1);
        return { startTime: startOfDay(yesterday), endTime: endOfDay(yesterday) };
    }

    if (val === 'last week') {
        const lastWeekStart = new Date(now);
        lastWeekStart.setDate(now.getDate() - 7 - now.getDay());
        const lastWeekEnd = new Date(lastWeekStart);
        lastWeekEnd.setDate(lastWeekStart.getDate() + 6);
        return { startTime: startOfDay(lastWeekStart), endTime: endOfDay(lastWeekEnd) };
    }

    if (val === 'last month') {
        const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0);
        return { startTime: startOfDay(lastMonthStart), endTime: endOfDay(lastMonthEnd) };
    }

    if (val === 'last year') {
        const startTime = new Date(now.getFullYear() - 1, 0, 1, 0, 0, 0, 0).getTime();
        const endTime = new Date(now.getFullYear() - 1, 11, 31, 23, 59, 59, 999).getTime();
        return { startTime, endTime };
    }

    if (val === 'this year') {
        const startTime = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0).getTime();
        return { startTime, endTime: endOfDay(now) };
    }

    return null;
};

const LOW_STORAGE_BYTES = 5 * 1024 * 1024 * 1024;
const BANNER_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What the "phone storage is low, free up space" banner on Photos shows, or null to hide it.
 * Never while a backup is still running or waiting: offering to delete "backed-up" items
 * before the backup visibly finished undermined trust in the usability test.
 * @param {{ freeBytes: number, backup: object, backupActive: boolean, dismissedAt: number|null, now: number }} input
 *        backup is summarizeBackup(...) output
 */
export function freeSpaceBannerInfo({ freeBytes, backup, backupActive, dismissedAt, now }) {
    if (backupActive) return null;
    if (dismissedAt && now - dismissedAt < BANNER_SNOOZE_MS) return null;
    if (!(freeBytes < LOW_STORAGE_BYTES)) return null;
    if (!backup || backup.backedUp === 0) return null;
    return { count: backup.backedUp, bytes: backup.backedUpBytes, photos: backup.photos.backedUp, videos: backup.videos.backedUp };
}

// The "NN% Match" label on a search result, or null when there is nothing to say: a date or
// place filter and an exact text hit have no relevance score (AIService gives them a fixed 1.0;
// text hits already carry a "Text Match" badge), so "99% Match" would be made up.
export function searchMatchLabel(asset, t = english, locale = 'en') {
    if (!asset || asset.score === undefined || asset.filterOnly || asset.isOcrMatch) return null;
    const percent = asset.isPHash
        ? Math.round(asset.score * 100)
        : Math.min(99, Math.max(50, Math.round(50 + (asset.score - 0.18) * 250)));
    return t('{{percent}}% Match', { percent: percent.toLocaleString(locale) });
}
export function describeBackupPause(reason, t) {
    const networkRetry = /^Network error\. Resuming in ([\d.]+)s\.\.\.$/.exec(reason);
    return networkRetry
        ? t('Network error. Resuming in {{seconds}}s...', { seconds: networkRetry[1] })
        : t(reason);
}

// The indexer emits progress counts alongside its diagnostic message. Match the
// fixed phases here so each locale can place the counts within a full sentence.
const AI_PROGRESS_MESSAGES = new Map([
    ['Analyzing photos', 'Analyzing photos ({{current}}/{{total}})...'],
    ['Uploading photo features', 'Uploading photo features ({{current}}/{{total}})...'],
    ['Syncing remote photo features', 'Syncing remote photo features ({{current}}/{{total}})...'],
    ['Extracting remote photo features', 'Extracting remote photo features ({{current}}/{{total}})...'],
    ['Pre-judging remote photo text', 'Pre-judging remote photo text ({{current}}/{{total}})...'],
]);

export function describeAiStatus(status, t, locale) {
    const { current, total, message } = status;
    const phase = message?.split(' (')[0];
    const template = AI_PROGRESS_MESSAGES.get(phase);
    if (!template) return t(message || 'Making your photos searchable…');
    return t(template, { current: current.toLocaleString(locale), total: total.toLocaleString(locale) });
}
