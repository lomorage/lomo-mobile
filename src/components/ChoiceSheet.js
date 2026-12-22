import React from 'react';
import { Modal, Text, TouchableOpacity, Pressable, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { splitChoices } from '../utils/choiceSheet';

/**
 * A bottom sheet of choices, for when Alert.alert cannot show them all: Android's
 * native dialog has only three button slots and silently drops the rest (the
 * photo viewer's "Delete from Both" never appeared on Android because of it).
 * Takes the same button list as Alert.alert.
 */
export default function ChoiceSheet({ visible, title, message, buttons, onClose }) {
    const { actions, cancel } = splitChoices(buttons);
    // Edge-to-edge: the modal draws behind the navigation bar, so keep the rows above it.
    const insets = useSafeAreaInsets();
    const choose = (button) => {
        onClose();
        if (button && button.onPress) button.onPress();
    };
    return (
        <Modal visible={visible} animationType="fade" transparent onRequestClose={() => choose(cancel)}>
            <Pressable style={styles.overlay} onPress={() => choose(cancel)}>
                <Pressable style={[styles.sheet, { paddingBottom: 16 + insets.bottom }]} onPress={() => {}}>
                    {title ? <Text style={styles.title}>{title}</Text> : null}
                    {message ? <Text style={styles.message}>{message}</Text> : null}
                    {actions.map((button) => (
                        <TouchableOpacity
                            key={button.text}
                            style={styles.row}
                            onPress={() => choose(button)}
                            accessibilityRole="button"
                        >
                            <Text style={[styles.rowText, button.style === 'destructive' && styles.destructive]}>
                                {button.text}
                            </Text>
                        </TouchableOpacity>
                    ))}
                    {cancel ? (
                        <TouchableOpacity style={[styles.row, styles.cancelRow]} onPress={() => choose(cancel)} accessibilityRole="button">
                            <Text style={[styles.rowText, styles.cancelText]}>{cancel.text}</Text>
                        </TouchableOpacity>
                    ) : null}
                </Pressable>
            </Pressable>
        </Modal>
    );
}

const styles = StyleSheet.create({
    overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', justifyContent: 'flex-end' },
    sheet: { backgroundColor: '#fff', borderTopLeftRadius: 16, borderTopRightRadius: 16, paddingTop: 20, paddingHorizontal: 16 },
    title: { fontSize: 17, fontWeight: '600', color: '#111', textAlign: 'center' },
    message: { fontSize: 14, color: '#666', textAlign: 'center', marginTop: 6, marginBottom: 8 },
    row: { paddingVertical: 15, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#ddd' },
    rowText: { fontSize: 17, color: '#007AFF', textAlign: 'center' },
    destructive: { color: '#EF4444' },
    cancelRow: { marginTop: 8 },
    cancelText: { fontWeight: '600' },
});
