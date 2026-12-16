import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator, ScrollView } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ChevronLeft, CheckCircle } from 'lucide-react-native';
import { useLanguage } from '../i18n/LanguageContext';
import { getProEntitlement, PRO_PRODUCT_ID } from '../services/proEntitlement';
import { PRO_FEATURES } from '../services/proGate';
import { logLiteEvent, EV_PAYWALL_VIEW, EV_PURCHASE_CLICK } from '../services/liteAnalytics';

// Lomorage Lite's Pro paywall: one-time unlock (`pro_unlock`), price from Google Play.
// Backup, browsing and free-up-space stay free; this only unlocks the AI features.
export default function PaywallScreen({ navigation, route }) {
  const { t } = useLanguage();
  const entitlement = getProEntitlement();
  const [state, setState] = useState(entitlement ? entitlement.state : null);
  // The Pro entry that opened the paywall ('settings' for the Settings row).
  const feature = route?.params?.feature || 'settings';

  useEffect(() => {
    logLiteEvent(EV_PAYWALL_VIEW, { feature, product_id: PRO_PRODUCT_ID }).catch(() => {});
  }, [feature]);

  useEffect(() => {
    if (!entitlement) return undefined;
    setState(entitlement.state);
    const unsubscribe = entitlement.subscribe(setState);
    entitlement.init().then(() => {
      if (!entitlement.state.product) entitlement.refreshProduct();
    }).catch(() => {});
    return unsubscribe;
  }, [entitlement]);

  if (!entitlement || !state) return null;

  const price = state.product?.displayPrice;
  const buyLabel = price ? t('Unlock Pro · {{price}}', { price }) : t('Unlock Pro');

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
      <View style={styles.header}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('Back')} onPress={() => navigation.goBack()} style={styles.back}>
          <ChevronLeft size={28} color="#007AFF" />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>{t('Lomorage Pro')}</Text>
        <View style={{ width: 44 }} />
      </View>
      <ScrollView contentContainerStyle={styles.body} testID="paywall">
        <Text style={styles.title}>{state.isPro ? t('Pro is unlocked') : t('Unlock the AI features')}</Text>
        <Text style={styles.subtitle}>
          {t('Backup, browsing and freeing up space stay free. A one-time purchase adds:')}
        </Text>
        {PRO_FEATURES.map((f) => (
          <View key={f.key} style={[styles.feature, f.key === feature && styles.featureHighlight]}>
            <CheckCircle size={20} color="#34C759" />
            <View style={{ flex: 1, marginLeft: 12 }}>
              <Text style={styles.featureTitle}>{t(f.title)}</Text>
              <Text style={styles.featureDetail}>{t(f.detail)}</Text>
            </View>
          </View>
        ))}
        <Text style={styles.note}>{t('Pay once, no subscription. Your photos stay on your own server.')}</Text>
        {state.pending ? <Text style={styles.info}>{t('Your purchase is pending. Pro unlocks once Google Play confirms it.')}</Text> : null}
        {state.lastError ? <Text style={styles.error}>{t(state.lastError)}</Text> : null}
        {!state.isPro && (
          <TouchableOpacity
            testID="paywall_buy"
            accessibilityRole="button"
            style={[styles.buy, (state.busy || !state.storeAvailable) && styles.disabled]}
            disabled={state.busy}
            onPress={() => {
              logLiteEvent(EV_PURCHASE_CLICK, {
                feature,
                product_id: PRO_PRODUCT_ID,
                price: state.product?.displayPrice,
              }).catch(() => {});
              entitlement.buy();
            }}
          >
            {state.busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.buyText}>{buyLabel}</Text>}
          </TouchableOpacity>
        )}
        {!state.isPro && (
          <TouchableOpacity testID="paywall_restore" accessibilityRole="button" style={styles.restore} disabled={state.busy} onPress={() => entitlement.restore()}>
            <Text style={styles.restoreText}>{t('Restore purchase')}</Text>
          </TouchableOpacity>
        )}
        {!state.storeAvailable && state.loaded ? (
          <Text style={styles.info}>{t('Google Play billing is not available on this device.')}</Text>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 8, height: 52 },
  back: { width: 44, height: 44, justifyContent: 'center' },
  headerTitle: { fontSize: 17, fontWeight: '600', color: '#111' },
  body: { padding: 20, paddingBottom: 40 },
  title: { fontSize: 24, fontWeight: '700', color: '#111', marginBottom: 8 },
  subtitle: { fontSize: 15, color: '#555', marginBottom: 16 },
  feature: { flexDirection: 'row', alignItems: 'flex-start', paddingVertical: 10, paddingHorizontal: 8, borderRadius: 10 },
  featureHighlight: { backgroundColor: '#EAF3FF' },
  featureTitle: { fontSize: 16, fontWeight: '600', color: '#111' },
  featureDetail: { fontSize: 14, color: '#666', marginTop: 2 },
  note: { fontSize: 13, color: '#777', marginTop: 16 },
  info: { fontSize: 14, color: '#555', marginTop: 12 },
  error: { fontSize: 14, color: '#D32F2F', marginTop: 12 },
  buy: { backgroundColor: '#007AFF', borderRadius: 12, paddingVertical: 14, alignItems: 'center', marginTop: 20 },
  disabled: { opacity: 0.5 },
  buyText: { color: '#fff', fontSize: 17, fontWeight: '600' },
  restore: { alignItems: 'center', paddingVertical: 14 },
  restoreText: { color: '#007AFF', fontSize: 15 },
});
