import DirectionalIcon from '../components/DirectionalIcon';
import { useLanguage } from '../i18n/LanguageContext';
import { english } from '../i18n/messages';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { ShieldCheck, ChevronLeft } from 'lucide-react-native';
import { kindsOf } from './backupSummaryHelpers';
import AssetDBService from '../services/AssetDBService';
import BackupSafetyService, { UNSAFE_REASONS } from '../services/BackupSafetyService';
import SyncService from '../services/SyncService';
import AuthService from '../services/AuthService';
import { getLastBackupAt } from '../services/backupHistory';
import { describeCounts, describeWhen, summarizeBackup, summarizeVerification } from '../utils/backupSummary';
import { formatBytesLog } from '../utils/formatters';
import { logSincePairedOnce } from '../utils/scaleMetrics';

export { kindsOf };

const CANNOT_CHECK = new Set([UNSAFE_REASONS.SERVER_UNREACHABLE, UNSAFE_REASONS.STORAGE_UNAVAILABLE]);

// "2 your Lomorage computer couldn't accept (.avif) -- they stay on this phone. Updating the
// computer's Lomorage may let them in." The kinds go in parentheses: naming them is the only
// actionable part, and inlining them made the sentence unreadable.
export function describeRefused(count, kinds, t = english, locale = 'en-US') {
    const kindList = kinds?.length > 0 ? ` (${kinds.join(', ')})` : '';
    return t(count === 1
        ? "{{count}}{{kinds}} your Lomorage computer couldn't accept — it stays on this phone. Updating the computer's Lomorage may let it in."
        : "{{count}}{{kinds}} your Lomorage computer couldn't accept — they stay on this phone. Updating the computer's Lomorage may let them in.",
    { count: count.toLocaleString(locale), kinds: kindList });
}

/**
 * "Are my photos safe?" -- checks every backed-up item on this phone against the
 * Lomorage computer and says how much space can be freed. Shown after the first backup
 * and from Settings.
 */
export default function BackupSummaryScreen({ navigation }) {
    const { t, locale } = useLanguage();
    const [progress, setProgress] = useState(null); // { done, total } while checking
    const [result, setResult] = useState(null);
    const [unreachable, setUnreachable] = useState(false);
    const mounted = useRef(true);

    const check = useCallback(async () => {
        setResult(null);
        setUnreachable(false);
        setProgress({ done: 0, total: 0 });
        try {
            const [videos, photos, summaryRows, atHomeBefore, lastBackupAt] = await Promise.all([
                AssetDBService.getFreeUpSpaceCandidates('video'),
                AssetDBService.getFreeUpSpaceCandidates('photo'),
                AssetDBService.getBackupSummaryRows(),
                AssetDBService.getAtHomeCounts(),
                getLastBackupAt(),
            ]);
            const items = [...photos, ...videos].map(asset => ({ ...asset, sizeBytes: asset.fileSize || 0 }));
            if (mounted.current) setProgress({ done: 0, total: items.length });

            const verification = await BackupSafetyService.checkAll(items.map(item => item.id), (done, total) => {
                if (mounted.current) setProgress({ done, total });
            });
            if (!mounted.current) return;

            const nothingCheckable = items.length > 0 && verification.safe.length === 0
                && verification.unsafe.every(({ reason }) => CANNOT_CHECK.has(reason));
            if (nothingCheckable) {
                setUnreachable(true);
                return;
            }

            // Nothing left on the phone means the check above asked the computer nothing, so the
            // freed photos would rest on this phone's records alone, and those outlive the
            // computer going offline or dropping them. The backup's own Merkle sync is that
            // question already answered: it compares the computer's tree with the mirror and
            // drops the rows the computer no longer lists, normally in one request.
            let atHome = atHomeBefore;
            let atHomeLost = 0;
            if (items.length === 0) {
                try {
                    await SyncService.fetchRemoteOverview();
                } catch (e) {
                    console.warn('[BackupSummaryScreen] Could not ask the computer what it holds:', e.message);
                    if (mounted.current) setUnreachable(true);
                    return;
                }
                if (!mounted.current) return;
                atHome = await AssetDBService.getAtHomeCounts();
                if (!mounted.current) return;
                // The refresh pruned rows the computer no longer lists: those files are gone
                // from it, and gone from this phone too.
                const before = (atHomeBefore?.photos || 0) + (atHomeBefore?.videos || 0);
                atHomeLost = Math.max(0, before - ((atHome?.photos || 0) + (atHome?.videos || 0)));
            }
            const backup = summarizeBackup(summaryRows);
            // Which kinds of file the computer refused. The count alone leaves the user nothing to
            // act on; ".avif" tells them what to look for in a Lomorage update.
            const refusedKinds = backup.rejected > 0 ? kindsOf(await AssetDBService.getUploadRejected()) : [];
            if (!mounted.current) return;
            const summary = {
                ...summarizeVerification(items, verification),
                notBackedUp: backup.notBackedUp,
                skipped: backup.skipped,
                rejected: backup.rejected,
                removed: backup.removed,
                refusedKinds,
                // What the computer listed just now for the photos freed from this phone: the
                // check above only covers what is still on the phone.
                atHomePhotos: atHome?.photos || 0,
                atHomeVideos: atHome?.videos || 0,
                atHomeLost,
                computerName: AuthService.getServerName?.() || null,
                lastBackupAt,
            };
            setResult(summary);
            if (summary.safeCount > 0 && summary.unconfirmedCount === 0 && summary.notBackedUp === 0) {
                // Time to Safe: pairing -> everything on the phone confirmed safe at home.
                logSincePairedOnce('time_to_safe', {
                    photos: summary.safePhotos, videos: summary.safeVideos, bytes: summary.safeBytes,
                });
            }
        } catch (e) {
            console.error('[BackupSummaryScreen] Check failed:', e);
            if (mounted.current) setUnreachable(true);
        } finally {
            if (mounted.current) setProgress(null);
        }
    }, []);

    // Hand the files the computer refused back to the backup queue and re-run the check, so the
    // count the user is looking at reflects what happened.
    const [retrying, setRetrying] = useState(false);
    const retryRejected = useCallback(async () => {
        setRetrying(true);
        try {
            const AutoBackupManager = require('../services/AutoBackupManager').default;
            await AutoBackupManager.retryRejectedUploads();
        } catch (e) {
            console.warn('[BackupSummaryScreen] Could not retry the refused files:', e.message);
        } finally {
            if (mounted.current) setRetrying(false);
        }
        if (mounted.current) check();
    }, [check]);

    // Where the originals are on the computer; a hint, so a failed lookup just shows nothing.
    const [originalsPath, setOriginalsPath] = useState(null);
    useEffect(() => {
        let live = true;
        Promise.resolve(AuthService.getOriginalsLocation?.()).then((p) => { if (live) setOriginalsPath(p || null); }).catch(() => {});
        return () => { live = false; };
    }, []);

    useEffect(() => {
        mounted.current = true;
        check();
        // A file the computer had lost was just put back: check again so it shows as safe.
        const unsubscribe = BackupSafetyService.onRestored(() => {
            if (mounted.current) check();
        });
        return () => {
            mounted.current = false;
            unsubscribe();
        };
    }, [check]);

    const formatSize = (bytes) => formatBytesLog(bytes, { decimals: 1 });
    const number = value => value.toLocaleString(locale);

    let body;
    if (progress) {
        body = (
            <View style={styles.centered}>
                <ActivityIndicator size="large" color="#007AFF" />
                <Text style={styles.progressText}>
                    {progress.total > 0
                        ? t('Checking with your Lomorage computer… {{1}} of {{2}}', { 1: number(progress.done), 2: number(progress.total) })
                        : t('Checking with your Lomorage computer…')}
                </Text>
            </View>
        );
    } else if (unreachable) {
        body = (
            <View style={styles.centered}>
                <Text style={styles.title}>{t('Couldn\'t reach your Lomorage computer')}</Text>
                <Text style={styles.detail}>{t('Make sure it\'s on and this phone is on the same Wi-Fi, then try again. Nothing was changed.')}</Text>
                <TouchableOpacity style={styles.primaryButton} onPress={check}>
                    <Text style={styles.primaryButtonText}>{t('Try Again')}</Text>
                </TouchableOpacity>
            </View>
        );
    } else if (result) {
        // Nothing left on the phone to check is not "nothing backed up": after freeing space the
        // photos are on the computer only.
        const atHomeCount = result.atHomePhotos + result.atHomeVideos;
        const onlyAtHome = result.safeCount === 0 && atHomeCount > 0 && result.unconfirmedCount === 0;
        // The computer listed none of what this phone freed, so there is no count to show.
        const allAtHomeLost = atHomeCount === 0 && result.safeCount === 0 && result.atHomeLost > 0;
        const allSafe = (result.safeCount > 0 || onlyAtHome) && result.unconfirmedCount === 0
            && result.notBackedUp === 0 && result.atHomeLost === 0;
        const computer = result.computerName
            ? t('your computer “{{1}}”', { 1: result.computerName })
            : t('your Lomorage computer');
        body = (
            <View style={styles.centered}>
                <View style={styles.iconCircle}>
                    <ShieldCheck size={48} color="#34C759" />
                </View>
                <Text style={styles.title}>
                    {allAtHomeLost
                        ? t('Your photos are missing from your computer')
                        : result.safeCount === 0 && !onlyAtHome
                        ? t('Nothing is backed up yet')
                        : allSafe ? t('Your photos are safe at home') : t('Most of your photos are safe at home')}
                </Text>
                {result.safeCount > 0 && (
                    <>
                        <Text style={styles.bigNumber}>{describeCounts(result.safePhotos, result.safeVideos, t, locale)}</Text>
                        <Text style={styles.detail}>
                            {t(result.weakEvidence ? 'backed up to {{1}}' : 'checked and safe on {{1}}', { 1: computer })}
                        </Text>
                        {result.lastBackupAt && (
                            <Text style={styles.detail}>{t('Last backup: {{1}}', { 1: describeWhen(result.lastBackupAt, Date.now(), t, locale) })}</Text>
                        )}
                        {/* After freeing space only what is still here is checked above, which would read
                            as if that were everything: say what the computer holds in all. */}
                        {atHomeCount > result.safeCount && (
                            <Text style={styles.detail}>
                                {t('Your Lomorage computer holds {{1}} in all', { 1: describeCounts(result.atHomePhotos, result.atHomeVideos, t, locale) })}
                            </Text>
                        )}
                        {result.safeBytes > 0 && (
                            <Text style={styles.freeable}>
                                {t(result.sizeIsPartial ? 'At least {{size}} can be freed from this phone' : '{{size}} can be freed from this phone', { size: formatSize(result.safeBytes) })}
                            </Text>
                        )}
                    </>
                )}
                {onlyAtHome && (
                    <>
                        <Text style={styles.bigNumber}>{describeCounts(result.atHomePhotos, result.atHomeVideos, t, locale)}</Text>
                        <Text style={styles.detail}>
                            {t('checked and safe on {{1}}', { 1: computer })}
                        </Text>
                        {result.lastBackupAt && (
                            <Text style={styles.detail}>{t('Last backup: {{1}}', { 1: describeWhen(result.lastBackupAt, Date.now(), t, locale) })}</Text>
                        )}
                        <Text style={styles.freeable}>{t('Nothing left on this phone to free up')}</Text>
                    </>
                )}
                {originalsPath && (result.safeCount > 0 || onlyAtHome) && (
                    <Text style={styles.detail}>{t('Originals are kept on that computer in {{1}}', { 1: originalsPath })}</Text>
                )}
                {result.atHomeLost > 0 && (
                    <Text style={styles.note}>
                        {result.atHomeLost === 1
                            ? t('1 freed from this phone is no longer on your Lomorage computer.')
                            : t('{{1}} freed from this phone are no longer on your Lomorage computer.', { 1: number(result.atHomeLost) })}
                    </Text>
                )}
                {result.notBackedUp > 0 && (
                    <Text style={styles.note}>
                        {t('{{count}} still to back up — they stay on this phone until then.', { count: number(result.notBackedUp) })}
                    </Text>
                )}
                {result.skipped > 0 && (
                    <Text style={styles.note}>
                        {t("{{1}} in albums you don't back up — they stay on this phone.", { 1: number(result.skipped) })}
                    </Text>
                )}
                {result.removed > 0 && (
                    <Text style={styles.note}>
                        {t('{{1}} you deleted from the backup — they stay on this phone and are not backed up again unless you upload them.', { 1: number(result.removed) })}
                    </Text>
                )}
                {result.rejected > 0 && (
                    <>
                        <Text style={styles.note}>{describeRefused(result.rejected, result.refusedKinds, t, locale)}</Text>
                        {/* Nothing re-offers a refused file on its own: the same file and the same
                            server fail the same way. This is how the user asks again once the
                            computer has been updated. */}
                        <TouchableOpacity style={styles.secondaryButton} onPress={retryRejected} disabled={retrying}>
                            <Text style={styles.secondaryButtonText}>
                                {retrying ? t('Trying again…') : t('Try these again')}
                            </Text>
                        </TouchableOpacity>
                    </>
                )}
                {result.restoringCount > 0 && (
                    <Text style={styles.note}>
                        {result.restoringCount === 1
                            ? t('Restoring 1 to your computer — it had lost it. It stays on this phone until that\'s done.')
                            : t("Restoring {{1}} to your computer — it had lost them. They stay on this phone until that's done.", { 1: number(result.restoringCount) })}
                    </Text>
                )}
                {result.missingCount > 0 && (
                    <Text style={styles.note}>
                        {result.missingCount === 1
                            ? t('1 is missing from your Lomorage computer — it stays on this phone.')
                            : t('{{1}} are missing from your Lomorage computer — they stay on this phone.', { 1: number(result.missingCount) })}
                    </Text>
                )}
                {result.unconfirmedCount - result.restoringCount - result.missingCount > 0 && (
                    <Text style={styles.note}>
                        {t("{{1}} couldn't be confirmed — they stay on this phone.", { 1: number(result.unconfirmedCount - result.restoringCount - result.missingCount) })}
                    </Text>
                )}
                {result.weakEvidence && (
                    <Text style={styles.note}>{t('Your Lomorage computer is running an older version; updating it lets us confirm each file.')}</Text>
                )}
                {result.safeCount > 0 && (
                    <TouchableOpacity style={styles.primaryButton} onPress={() => navigation.replace('FreeUpSpace')}>
                        <Text style={styles.primaryButtonText}>{t('Free Up Space')}</Text>
                    </TouchableOpacity>
                )}
                <TouchableOpacity style={styles.secondaryButton} onPress={() => navigation.goBack()}>
                    <Text style={styles.secondaryButtonText}>{t('Done')}</Text>
                </TouchableOpacity>
            </View>
        );
    }

    return (
        <View style={styles.container}>
            <View style={styles.header}>
                <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
                    <DirectionalIcon icon={ChevronLeft} size={28} color="#007AFF" />
                    <Text style={styles.backText}>{t('Back')}</Text>
                </TouchableOpacity>
                <Text style={styles.headerTitle}>{t('Backup Status')}</Text>
            </View>
            {body}
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: '#fff',
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingTop: 15,
        paddingBottom: 10,
        borderBottomWidth: 1,
        borderBottomColor: '#eee',
    },
    backButton: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 10,
        position: 'absolute',
        bottom: 10,
        left: 0,
        zIndex: 10,
    },
    backText: {
        color: '#007AFF',
        fontSize: 17,
    },
    headerTitle: {
        flex: 1,
        textAlign: 'center',
        fontSize: 17,
        fontWeight: '600',
    },
    centered: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        paddingHorizontal: 32,
    },
    iconCircle: {
        width: 88,
        height: 88,
        borderRadius: 44,
        backgroundColor: '#eafaf0',
        justifyContent: 'center',
        alignItems: 'center',
        marginBottom: 20,
    },
    title: {
        fontSize: 22,
        fontWeight: '700',
        color: '#1a1a1a',
        textAlign: 'center',
        marginBottom: 12,
    },
    bigNumber: {
        fontSize: 20,
        fontWeight: '600',
        color: '#1a1a1a',
        textAlign: 'center',
    },
    detail: {
        fontSize: 15,
        color: '#666',
        textAlign: 'center',
        marginTop: 4,
    },
    freeable: {
        fontSize: 18,
        fontWeight: '600',
        color: '#007AFF',
        textAlign: 'center',
        marginTop: 16,
    },
    note: {
        fontSize: 14,
        color: '#888',
        textAlign: 'center',
        marginTop: 10,
    },
    progressText: {
        marginTop: 12,
        color: '#666',
        textAlign: 'center',
    },
    primaryButton: {
        marginTop: 28,
        backgroundColor: '#007AFF',
        borderRadius: 24,
        paddingVertical: 14,
        paddingHorizontal: 40,
    },
    primaryButtonText: {
        color: '#fff',
        fontSize: 17,
        fontWeight: '600',
    },
    secondaryButton: {
        marginTop: 12,
        paddingVertical: 10,
        paddingHorizontal: 40,
    },
    secondaryButtonText: {
        color: '#007AFF',
        fontSize: 16,
    },
});
