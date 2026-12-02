import React, { useRef, useState } from 'react';
import { Alert, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Check, Globe } from 'lucide-react-native';
import { getLocaleDirection, LANGUAGES, SYSTEM_LANGUAGE } from '../i18n/messages';
import { useLanguage } from '../i18n/LanguageContext';

export default function LanguagePicker({ showLabel = false }) {
    const { preference, changeLanguage, locale, t } = useLanguage();
    const [visible, setVisible] = useState(false);
    const [saving, setSaving] = useState(false);
    const savingRef = useRef(false);
    const choices = [{ value: SYSTEM_LANGUAGE, label: t('Follow system') }, ...LANGUAGES];
    const selected = choices.find(choice => choice.value === preference);

    async function selectLanguage(value) {
        if (savingRef.current) return;
        if (value === preference) {
            setVisible(false);
            return;
        }
        savingRef.current = true;
        setSaving(true);
        try {
            await changeLanguage(value);
            setVisible(false);
        } catch {
            Alert.alert(t('Could not change language'), t('Please try again.'));
        } finally {
            savingRef.current = false;
            setSaving(false);
        }
    }

    return (
        <>
            <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('Language: {{language}}', { language: selected.label })}
                onPress={() => setVisible(true)}
                style={styles.trigger}
            >
                <Globe size={18} color="#007AFF" />
                <Text style={styles.triggerText}>
                    {showLabel ? t('Language: {{language}}', { language: selected.label }) : selected.label}
                </Text>
            </Pressable>
            <Modal visible={visible} transparent animationType="fade" onRequestClose={() => !saving && setVisible(false)}>
                <View style={styles.overlay}>
                    <View style={[styles.sheet, { direction: getLocaleDirection(locale) }]} accessibilityViewIsModal>
                        <Text accessibilityRole="header" style={styles.title}>{t('Language')}</Text>
                        <ScrollView style={styles.options} keyboardShouldPersistTaps="handled">
                            {choices.map(({ value, label }) => (
                                <Pressable
                                    key={value}
                                    accessibilityRole="radio"
                                    accessibilityState={{ checked: value === preference, disabled: saving }}
                                    disabled={saving}
                                    onPress={() => selectLanguage(value)}
                                    style={styles.option}
                                >
                                    <Text style={styles.optionText}>{label}</Text>
                                    {value === preference && <Check size={18} color="#007AFF" />}
                                </Pressable>
                            ))}
                        </ScrollView>
                        <Pressable accessibilityRole="button" disabled={saving} onPress={() => setVisible(false)} style={styles.option}>
                            <Text style={styles.triggerText}>{t('Cancel')}</Text>
                        </Pressable>
                    </View>
                </View>
            </Modal>
        </>
    );
}

const styles = StyleSheet.create({
    trigger: { alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12 },
    triggerText: { color: '#007AFF', fontSize: 16, fontWeight: '600' },
    overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)', justifyContent: 'center', padding: 24 },
    sheet: { width: '100%', maxWidth: 380, maxHeight: '100%', alignSelf: 'center', borderRadius: 16, backgroundColor: '#fff', padding: 16 },
    options: { flexGrow: 0, flexShrink: 1 },
    title: { color: '#1A202C', fontSize: 20, fontWeight: '700', padding: 12 },
    option: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: 12, minHeight: 48 },
    optionText: { color: '#1A202C', fontSize: 16, flexShrink: 1 },
});
