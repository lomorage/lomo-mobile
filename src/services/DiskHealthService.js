import axios from 'axios';
import AuthService from './AuthService';

// Plain-language disk health from lomod's GET /system/diskhealth.
// Older servers don't have the endpoint: callers get null and simply
// hide the card instead of showing an error.
export async function fetchDiskHealth() {
    const serverUrl = AuthService.getServerUrl();
    if (!serverUrl) return null;
    try {
        const token = AuthService.getToken();
        const response = await axios.get(`${serverUrl}/system/diskhealth`, {
            headers: token ? { Authorization: `token=${token}` } : {},
            timeout: 20000,
        });
        if (response.status === 200 && response.data && Array.isArray(response.data.disks)) {
            return response.data;
        }
    } catch (e) {
        // 404 = old server, anything else = unreachable; both hide the card.
        console.log('Disk health unavailable:', e.message);
    }
    return null;
}

export const STATUS_META = {
    good: { color: '#10B981', labelKey: 'Healthy' },
    warning: { color: '#F59E0B', labelKey: 'Needs attention' },
    critical: { color: '#EF4444', labelKey: 'Replace soon' },
    unknown: { color: '#9CA3AF', labelKey: 'Unknown' },
};

export function statusMeta(status) {
    return STATUS_META[status] || STATUS_META.unknown;
}

// Worst status across disks, for a one-line overview.
export function worstStatus(disks) {
    const order = ['critical', 'warning', 'unknown', 'good'];
    for (const s of order) {
        if ((disks || []).some((d) => d.status === s)) return s;
    }
    return 'unknown';
}

export function formatMB(mb) {
    if (mb == null) return '';
    if (mb >= 1024 * 1024) return `${(mb / 1024 / 1024).toFixed(1)} TB`;
    if (mb >= 1024) return `${Math.round(mb / 1024)} GB`;
    return `${Math.round(mb)} MB`;
}

// One human sentence per disk, localized via reason codes. Falls back
// to the server-provided summary for reasons we don't know yet.
export function diskSummary(disk, t) {
    const parts = [];
    // The age is a phrase without a full stop in every language, so it gets its own line
    // ("In use for about 2.1 years No problems found." read as one run-on sentence).
    const age = disk.powerOnYears != null ? t('In use for about {{1}} years', { 1: disk.powerOnYears }) : null;
    const reasonText = {
        bad_sectors: t('Damaged areas were found. Back up your photos and replace this disk soon.'),
        smart_failed: t('This disk reports it is failing. Replace it soon.'),
        old_disk: t('It is getting old. Keep an eye on it.'),
        hot: t('It is running hot. Check ventilation.'),
        space_very_low: t('Almost full. Free up space soon.'),
        space_low: t('Space is getting low.'),
        no_smart: t('Detailed health check is not available for this disk.'),
        healthy: t('No problems found.'),
    };
    let usedReason = false;
    for (const r of disk.reasons || []) {
        if (reasonText[r]) {
            parts.push(reasonText[r]);
            usedReason = true;
        }
    }
    if (!usedReason && disk.summary) return disk.summary;
    return [age, parts.join(' ')].filter(Boolean).join('\n');
}
