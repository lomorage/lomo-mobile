import DirectionalIcon from '../components/DirectionalIcon';
import { useLanguage } from '../i18n/LanguageContext';
import React, { useState, useEffect, useRef } from 'react';
import { StyleSheet, View, Text, TextInput, TouchableOpacity, ActivityIndicator, KeyboardAvoidingView, Platform, Alert, ScrollView } from 'react-native';
import AuthService from '../services/AuthService';
import DiscoveryService from '../services/DiscoveryService';
import { Eye, EyeOff, ArrowLeft, HardDrive, CheckCircle, QrCode } from 'lucide-react-native';
import { useAuth } from '../context/AuthContext';
import { PAIRING_QR_TYPE } from '../constants/pairing';
import PairingQRModal from '../components/PairingQRModal';
import { isCompleteServerAddress } from '../utils/serverAddress';
import { getRegisterDraft, setRegisterDraft, clearRegisterDraft } from '../utils/registerDraft';

// How long the address field must sit still before we look for disks on that server.
export const SERVER_LOOKUP_DEBOUNCE_MS = 600;

export default function RegisterScreen({ navigation, route }) {
    const { t } = useLanguage();
    const { register: contextRegister } = useAuth();
    const fromSettings = route?.params?.fromSettings || false;
    const scannedServer = route?.params?.server || null;
    const serverName = route?.params?.serverName || null;
    const restored = fromSettings ? { server: '', username: '' } : getRegisterDraft();
    const [server, setServer] = useState(scannedServer || restored.server);
    const [disks, setDisks] = useState([]);
    const [selectedDisk, setSelectedDisk] = useState(null);
    const [username, setUsername] = useState(restored.username);
    const registered = useRef(false);
    const [password, setPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');
    
    const [loading, setLoading] = useState(false);
    const [isScanning, setIsScanning] = useState(false);
    const [fetchingDisks, setFetchingDisks] = useState(false);
    const [showPassword, setShowPassword] = useState(false);
    const [pairingPayload, setPairingPayload] = useState(null);

    useEffect(() => {
        if (!registered.current && !fromSettings) setRegisterDraft({ server, username });
    }, [server, username]);

    useEffect(() => {
        if (scannedServer) {
            // Came from ScanLoginScreen (setup QR) with a specific server already
            // picked; no need to also run mDNS discovery. Depending on
            // `scannedServer` (not []) also covers re-entering an already-mounted
            // Register instance with a newly merged `server` param -- see
            // ScanLoginScreen's setup-QR handling, which navigates (not replaces)
            // so a Register screen already on the stack is reused rather than
            // orphaned along with anything the user had already typed into it.
            setServer(scannedServer);
            fetchDisks(scannedServer);
            return;
        }

        // Back to a form whose address was typed or scanned earlier: look up its disks again.
        if (server && isCompleteServerAddress(server)) fetchDisks(server);

        setIsScanning(true);
        const unsubscribe = DiscoveryService.onDiscovered((service) => {
            setServer(service.address);
            fetchDisks(service.address);
            setIsScanning(false);
        });

        DiscoveryService.scan(15000).then(() => {
            setIsScanning(false);
        });

        return () => {
            unsubscribe();
        };
    }, [scannedServer]);

    // Only the newest lookup may touch state: an older, slower one is cancelled and, if it
    // still resolves, ignored.
    const lookupTimer = useRef(null);
    const lookupAbort = useRef(null);
    const lookupSeq = useRef(0);

    const cancelPendingLookup = () => {
        clearTimeout(lookupTimer.current);
        lookupAbort.current?.abort();
        lookupSeq.current += 1;
    };

    useEffect(() => cancelPendingLookup, []);

    const fetchDisks = async (serverUrl) => {
        cancelPendingLookup();
        const controller = new AbortController();
        lookupAbort.current = controller;
        const seq = lookupSeq.current;
        setFetchingDisks(true);
        try {
            const availableDisks = await AuthService.getAvailableDisks(serverUrl, { signal: controller.signal });
            if (seq !== lookupSeq.current) return;
            setDisks(availableDisks);
            if (availableDisks.length > 0) {
                // Auto-select disk with most free space (mirroring iOS logic)
                const recommended = [...availableDisks].sort((a, b) => b.freeSize - a.freeSize)[0];
                setSelectedDisk(recommended.name);
            }
        } catch (error) {
            if (seq === lookupSeq.current) console.error('Disk fetch error:', error);
        } finally {
            if (seq === lookupSeq.current) setFetchingDisks(false);
        }
    };

    // Typing: wait until the address is complete and the user has paused, then look once.
    const handleServerChange = (val) => {
        setServer(val);
        cancelPendingLookup();
        // Disks listed for the previous text belong to a different server.
        setDisks([]);
        setSelectedDisk(null);
        setFetchingDisks(false);
        if (isCompleteServerAddress(val)) {
            lookupTimer.current = setTimeout(() => fetchDisks(val), SERVER_LOOKUP_DEBOUNCE_MS);
        }
    };

    const handleRegister = async () => {
        if (!server || !username || !password || !selectedDisk) {
            Alert.alert(t('Error'), t('Please fill in all fields and select a storage disk'));
            return;
        }

        const usernameRegex = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
        if (!usernameRegex.test(username)) {
            Alert.alert(t('Error'), t('Username must start with a letter and contain only letters, numbers, hyphens, or underscores.'));
            return;
        }

        if (password !== confirmPassword) {
            Alert.alert(t('Error'), t('Passwords do not match'));
            return;
        }

        if (password.length < 6) {
            Alert.alert(t('Error'), t('Password must be at least 6 characters'));
            return;
        }

        setLoading(true);
        try {
            await contextRegister(server, username, password, selectedDisk, !fromSettings, serverName);
            registered.current = true;
            clearRegisterDraft();
            if (!fromSettings) {
                // contextRegister has signed in, so RootNavigator swaps to the app and this screen
                // goes away; without this the new user lands there with nothing saying it worked.
                // Worded as "signed in" because registering a name that already exists with the
                // same password also ends here, and then nothing was created.
                Alert.alert(t('Signed in'), t('You\'re signed in as {{1}}. Next, allow access to your photos so Lomorage can back them up.', { 1: username.trim() }));
            }
            if (fromSettings) {
                // Offer a QR code so the account holder can hand their device to the
                // family member and have them scan-to-sign-in, instead of relaying
                // the username/password by voice or text.
                setPairingPayload({
                    type: PAIRING_QR_TYPE,
                    server,
                    username,
                    password,
                });
            }
            // If !fromSettings, contextRegister sets isAuthenticated=true and RootNavigator will swap stacks.
        } catch (error) {
            const prefix = "Couldn't create the account: ";
            const message = error.message?.startsWith(prefix)
                ? t("Couldn't create the account: {{detail}}", { detail: error.message.slice(prefix.length) })
                : t(error.message);
            Alert.alert(t('Registration Failed'), message);
        } finally {
            setLoading(false);
        }
    };

    const formatBytes = (mb) => {
        if (mb === 0) return '0 MB';
        const gb = mb / 1024;
        if (gb > 1) return `${gb.toFixed(1)} GB`;
        return `${mb} MB`;
    };

    return (
        <>
        <KeyboardAvoidingView
            style={styles.container}
            // Android already resizes the window for the keyboard (adjustResize); padding on top
            // of that hid the lower fields and the submit button behind blank space.
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            keyboardVerticalOffset={0}
        >
            <ScrollView 
                contentContainerStyle={styles.scrollContent}
                showsVerticalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
            >
                <View style={styles.header}>
                    <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
                        <DirectionalIcon icon={ArrowLeft} size={24} color="#1A202C" />
                    </TouchableOpacity>
                    <Text style={styles.title}>{t('Create Account')}</Text>
                    <Text style={styles.subtitle}>{t('Set up your private photo vault')}</Text>
                </View>

                <View style={styles.formContainer}>
                    {/* Server Selection */}
                    <View style={styles.inputGroup}>
                        <View style={styles.labelRow}>
                            <Text style={styles.label}>{t('Server Address')}</Text>
                            {isScanning && (
                                <ActivityIndicator size="small" color="#007AFF" />
                            )}
                        </View>
                        <TextInput
                            style={styles.input}
                            placeholder={t('e.g., 192.168.1.100:8000')}
                            value={server}
                            onChangeText={handleServerChange}
                            autoCapitalize="none"
                        />
                        <TouchableOpacity
                            style={styles.scanSetupLink}
                            onPress={() => navigation.navigate('ScanLogin')}
                        >
                            <QrCode size={16} color="#007AFF" />
                            <Text style={styles.scanSetupText}>{t('Scan the setup code from your server\'s web page')}</Text>
                        </TouchableOpacity>
                    </View>

                    {/* Disk Selection */}
                    <View style={styles.inputGroup}>
                        <Text style={styles.label}>{t('Storage Location')}</Text>
                        <Text style={styles.hint}>{t('The drive on your computer where your photos will be saved, in a folder named after your username (Photos › master, sorted by year). The one with the most free space is picked for you.')}</Text>
                        {fetchingDisks ? (
                            <ActivityIndicator style={{marginVertical: 10}} color="#007AFF" />
                        ) : disks.length > 0 ? (
                            <View style={styles.diskList}>
                                {disks.map((disk) => (
                                    <TouchableOpacity 
                                        key={disk.name}
                                        style={[
                                            styles.diskCard, 
                                            selectedDisk === disk.name && styles.diskCardSelected
                                        ]}
                                        onPress={() => setSelectedDisk(disk.name)}
                                    >
                                        <HardDrive 
                                            size={20} 
                                            color={selectedDisk === disk.name ? '#007AFF' : '#718096'} 
                                        />
                                        <View style={styles.diskInfo}>
                                            <Text style={[styles.diskName, selectedDisk === disk.name && styles.diskNameSelected]}>
                                                {disk.name}
                                            </Text>
                                            <Text style={styles.diskSpace}>
                                                {t('{{free}} free of {{total}}', { free: formatBytes(disk.freeSize), total: formatBytes(disk.totalSize) })}
                                            </Text>
                                        </View>
                                        {selectedDisk === disk.name && (
                                            <CheckCircle size={20} color="#007AFF" />
                                        )}
                                    </TouchableOpacity>
                                ))}
                            </View>
                        ) : (
                            <Text style={styles.emptyText}>{t('No disks found. Scan or enter server address.')}</Text>
                        )}
                    </View>

                    {/* Credentials */}
                    <View style={styles.inputGroup}>
                        <Text style={styles.label}>{t('Username')}</Text>
                        <TextInput
                            style={styles.input}
                            placeholder={t('Choose a username')}
                            value={username}
                            onChangeText={setUsername}
                            autoCapitalize="none"
                        />
                    </View>

                    <View style={styles.inputGroup}>
                        <Text style={styles.label}>{t('Password')}</Text>
                        <View style={styles.passwordContainer}>
                            <TextInput
                                style={styles.passwordInput}
                                placeholder={t('Min 6 characters')}
                                value={password}
                                onChangeText={setPassword}
                                secureTextEntry={!showPassword}
                            />
                            <TouchableOpacity onPress={() => setShowPassword(!showPassword)}>
                                {showPassword 
                                    ? <EyeOff size={22} color="#999" />
                                    : <Eye size={22} color="#999" />
                                }
                            </TouchableOpacity>
                        </View>
                    </View>

                    <View style={styles.inputGroup}>
                        <Text style={styles.label}>{t('Confirm Password')}</Text>
                        <TextInput
                            style={styles.input}
                            placeholder={t('Repeat password')}
                            value={confirmPassword}
                            onChangeText={setConfirmPassword}
                            secureTextEntry={!showPassword}
                        />
                        <Text style={[styles.hint, { marginTop: 6 }]}>{t('Lomorage doesn\'t ask for an email address, so choose a password you will remember.')}</Text>
                    </View>

                    <TouchableOpacity 
                        style={[styles.button, loading && styles.buttonDisabled]} 
                        onPress={handleRegister}
                        disabled={loading}
                    >
                        {loading ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>{t('Register & Log In')}</Text>}
                    </TouchableOpacity>
                </View>
            </ScrollView>
        </KeyboardAvoidingView>

        <PairingQRModal
            visible={!!pairingPayload}
            payload={pairingPayload}
            title={t('Account created')}
            subtitle={t('Hand your phone to {{1}} and have them open Lomorage → Scan to Sign In.', { 1: username || t('them') })}
            onDone={() => {
                setPairingPayload(null);
                navigation.goBack();
            }}
        />
        </>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: '#F7F9FC' },
    scrollContent: { paddingHorizontal: 24, paddingBottom: 160 },
    header: { marginTop: 60, marginBottom: 30 },
    backButton: { marginBottom: 20 },
    title: { fontSize: 32, fontWeight: '800', color: '#1A202C' },
    subtitle: { fontSize: 16, color: '#718096', marginTop: 4 },
    formContainer: { backgroundColor: '#fff', borderRadius: 16, padding: 20, elevation: 2 },
    inputGroup: { marginBottom: 20 },
    labelRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
    scanSetupLink: { flexDirection: 'row', alignItems: 'center', marginTop: 8 },
    scanSetupText: { color: '#007AFF', fontSize: 13, fontWeight: '600', marginLeft: 6 },
    label: { fontSize: 14, fontWeight: '600', color: '#4A5568', marginBottom: 8 },
    input: { height: 52, borderWidth: 1.5, borderColor: '#E2E8F0', borderRadius: 12, paddingHorizontal: 16, fontSize: 16, backgroundColor: '#F8FAFC', color: '#1A202C' },
    passwordContainer: { flexDirection: 'row', alignItems: 'center', height: 52, borderWidth: 1.5, borderColor: '#E2E8F0', borderRadius: 12, paddingHorizontal: 16, backgroundColor: '#F8FAFC' },
    passwordInput: { flex: 1, fontSize: 16, color: '#1A202C' },
    hint: { fontSize: 12, lineHeight: 17, color: '#718096', marginTop: -4, marginBottom: 8 },
    diskList: { marginTop: 4 },
    diskCard: { flexDirection: 'row', alignItems: 'center', padding: 12, borderWidth: 1.5, borderColor: '#E2E8F0', borderRadius: 12, marginBottom: 8, backgroundColor: '#fff' },
    diskCardSelected: { borderColor: '#007AFF', backgroundColor: '#F0F7FF' },
    diskInfo: { flex: 1, marginLeft: 12 },
    diskName: { fontSize: 14, fontWeight: '600', color: '#2D3748' },
    diskNameSelected: { color: '#007AFF' },
    diskSpace: { fontSize: 12, color: '#718096' },
    button: { backgroundColor: '#007AFF', height: 52, borderRadius: 12, justifyContent: 'center', alignItems: 'center', marginTop: 10 },
    buttonDisabled: { backgroundColor: '#A0AEC0' },
    buttonText: { color: '#fff', fontSize: 16, fontWeight: '700' },
    emptyText: { fontSize: 12, color: '#A0AEC0', textAlign: 'center', fontStyle: 'italic' },
});
