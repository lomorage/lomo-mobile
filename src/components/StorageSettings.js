import { useLanguage } from '../i18n/LanguageContext';
// Settings > Storage: what Lomorage keeps on this phone, a limit for the rebuildable cache, and a
// button to give that cache back. Shown for everyone, Lite mode included: people use Lomorage
// because their phone is full, so the app's own footprint has to be visible and controllable.
import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, Alert, StyleSheet, Switch } from 'react-native';
import { useSettings } from '../context/SettingsContext';
import StorageService, { CACHE_LIMIT_CHOICES_MB } from '../services/StorageService';
import { formatBytesLog } from '../utils/formatters';

const limitLabel = (mb, t) => (mb === 0 ? t('No limit') : mb >= 1000 ? `${mb / 1000} GB` : `${mb} MB`);
const size = (bytes) => formatBytesLog(bytes, { decimals: 1 });

export default function StorageSettings({ styles }) {
  const { t } = useLanguage();
  const { cacheFullSizePhotos, updateCacheFullSizePhotos, isLoading } = useSettings();
  const [usage, setUsage] = useState(null);
  const [usageFailed, setUsageFailed] = useState(false);
  const [limitMb, setLimitMb] = useState(null);
  const [clearing, setClearing] = useState(false);
  const [savingPhotoCacheSetting, setSavingPhotoCacheSetting] = useState(false);

  const refresh = useCallback(async () => {
    const [u, l] = await Promise.all([
      StorageService.getUsage().catch(() => null),
      StorageService.getCacheLimitMb().catch(() => null),
    ]);
    setUsage(u);
    setUsageFailed(u === null);
    setLimitMb(l);
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const chooseLimit = async (mb) => {
    setLimitMb(mb);
    try {
      await StorageService.setCacheLimitMb(mb);
    } catch {
      Alert.alert(t('Error'), t('Please try again.'));
    } finally {
      await refresh();
    }
  };

  const clear = () => {
    Alert.alert(
      t('Clear cache?'),
      t('Removes thumbnails and other copies Lomorage keeps to load faster. Your photos, backups and favorites are not affected; thumbnails load again from your computer as you browse.'),
      [
        { text: t('Cancel'), style: 'cancel' },
        {
          text: t('Clear'),
          style: 'destructive',
          onPress: async () => {
            setClearing(true);
            try {
              await StorageService.clearCache();
            } catch {
              Alert.alert(t('Error'), t('Please try again.'));
            } finally {
              setClearing(false);
              refresh();
            }
          },
        },
      ],
    );
  };

  const changeFullSizeCache = async (enabled) => {
    setSavingPhotoCacheSetting(true);
    try {
      await updateCacheFullSizePhotos(enabled);
    } catch {
      Alert.alert(t('Error'), t('Please try again.'));
    } finally {
      setSavingPhotoCacheSetting(false);
    }
  };

  const rows = usage ? [
    [t('Offline favorites'), usage.favorites, t('Small previews of your favorites, for viewing without a connection.')],
    [t('AI models'), usage.models, t('Used for search and recognizing people.')],
    [t('Library database'), usage.database, t('Backup status and search data. Needed by the app.')],
  ] : [];
  const cacheRows = usage ? [
    [t('Cached images and thumbnails'), usage.cacheBreakdown.images],
    [t('Downloaded originals'), usage.cacheBreakdown.originals],
    [t('Cached videos'), usage.cacheBreakdown.videos],
    [t('Temporary files'), usage.cacheBreakdown.temporary],
    [t('Other cache files'), usage.cacheBreakdown.other],
  ] : [];

  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{t('Storage on This Phone')}</Text>

      {usageFailed ? (
        <TouchableOpacity onPress={refresh} accessibilityRole="button">
          <Text style={styles.settingDescription}>{t('Something went wrong. Please try again.')}</Text>
        </TouchableOpacity>
      ) : usage === null ? (
        <ActivityIndicator style={{ marginVertical: 12 }} color="#007AFF" />
      ) : (
        <>
          <View style={styles.settingRow}>
            <View style={styles.settingTextContainer}>
              <Text style={styles.settingLabel}>{t('Cache')}</Text>
              <Text style={styles.settingDescription}>{t('Files in the app cache folder.')}</Text>
            </View>
            <Text style={local.value}>{size(usage.cache)}</Text>
          </View>
          <View style={local.breakdown}>
            {cacheRows.map(([label, bytes]) => (
              <View key={label} style={local.breakdownRow}>
                <Text style={[styles.settingDescription, local.breakdownLabel]}>{label}</Text>
                <Text style={local.value}>{size(bytes)}</Text>
              </View>
            ))}
          </View>
          {rows.map(([label, bytes, hint]) => (
            <View key={label} style={styles.settingRow}>
              <View style={styles.settingTextContainer}>
                <Text style={styles.settingLabel}>{label}</Text>
                <Text style={styles.settingDescription}>{hint}</Text>
              </View>
              <Text style={local.value}>{size(bytes)}</Text>
            </View>
          ))}
        </>
      )}

      <View style={[styles.settingRow, local.divider, { flexDirection: 'column', alignItems: 'flex-start' }]}>
        <Text style={styles.settingLabel}>{t('Cache limit')}</Text>
        <Text style={styles.settingDescription}>{t('This limit applies to downloaded originals used in Duplicates and extracted Live Photo videos.')}</Text>
        <View style={styles.albumSortRow}>
          {CACHE_LIMIT_CHOICES_MB.map((mb) => (
            <TouchableOpacity
              key={mb}
              onPress={() => chooseLimit(mb)}
              style={[styles.albumSortChip, limitMb === mb && styles.albumSortChipOn]}
              accessibilityRole="button"
              accessibilityState={{ selected: limitMb === mb }}
            >
              <Text style={[styles.albumSortChipText, limitMb === mb && styles.albumSortChipTextOn]}>
                {limitLabel(mb, t)}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      <View style={[styles.settingRow, local.divider]}>
        <View style={styles.settingTextContainer}>
          <Text style={styles.settingLabel}>{t('Cache full-size photos')}</Text>
          <Text style={styles.settingDescription}>
            {t('Turn off to save space when viewing photos. Thumbnails and previews are still cached. Use Clear cache to remove existing copies.')}
          </Text>
        </View>
        <Switch
          accessibilityLabel={t('Cache full-size photos')}
          value={cacheFullSizePhotos !== false}
          disabled={isLoading || savingPhotoCacheSetting}
          onValueChange={changeFullSizeCache}
        />
      </View>

      <TouchableOpacity
        style={[styles.settingRow, local.divider]}
        onPress={clear}
        disabled={clearing}
        accessibilityRole="button"
      >
        <View style={styles.settingTextContainer}>
          <Text style={[styles.settingLabel, local.action]}>{clearing ? t('Clearing…') : t('Clear cache')}</Text>
        </View>
        {clearing && <ActivityIndicator color="#007AFF" />}
      </TouchableOpacity>
    </View>
  );
}

const local = StyleSheet.create({
  breakdown: { paddingHorizontal: 20, paddingBottom: 12 },
  breakdownRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 4 },
  breakdownLabel: { flexShrink: 1 },
  value: { color: '#64748B', fontSize: 15, marginLeft: 12 },
  divider: { borderTopWidth: 1, borderTopColor: '#f0f0f0', marginTop: 8 },
  action: { color: '#007AFF' },
});
