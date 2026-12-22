import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { HardDrive, ChevronDown, ChevronUp } from 'lucide-react-native';
import { useLanguage } from '../i18n/LanguageContext';
import {
    fetchDiskHealth, statusMeta, formatMB, diskSummary,
} from '../services/DiskHealthService';

// "Disk health" section for Settings. Renders nothing until the server
// answers, and stays hidden on older servers without the endpoint, so
// it never shows an error to the user.
export default function DiskHealthCard() {
    const { t } = useLanguage();
    const [report, setReport] = React.useState(null);
    const [expanded, setExpanded] = React.useState(false);

    React.useEffect(() => {
        let alive = true;
        fetchDiskHealth().then((r) => {
            if (alive) setReport(r);
        });
        return () => { alive = false; };
    }, []);

    if (!report || !report.disks || report.disks.length === 0) return null;

    return (
        <View style={styles.section}>
            <Text style={styles.sectionTitle}>{t('Disk Health')}</Text>
            {report.disks.map((disk) => {
                const meta = statusMeta(disk.status);
                return (
                    <View key={disk.mountpoint} style={styles.row}>
                        <HardDrive color={meta.color} size={24} />
                        <View style={styles.textContainer}>
                            <View style={styles.titleLine}>
                                <Text style={styles.label}>{disk.name}</Text>
                                <View style={[styles.dot, { backgroundColor: meta.color }]} />
                                <Text style={[styles.statusText, { color: meta.color }]}>
                                    {t(meta.labelKey)}
                                </Text>
                            </View>
                            <Text style={styles.description}>{diskSummary(disk, t)}</Text>
                            <Text style={styles.description}>
                                {t('{{1}} free of {{2}}', {
                                    1: formatMB(disk.freeMB),
                                    2: formatMB(disk.totalMB),
                                })}
                            </Text>
                            {expanded && disk.details && disk.details.available && (
                                <Text style={styles.details}>
                                    {[
                                        disk.details.model,
                                        disk.temperatureC != null
                                            ? t('Temperature {{1}}°C', { 1: disk.temperatureC })
                                            : null,
                                        disk.details.reallocatedSectors != null
                                            ? t('Damaged areas: {{1}}', { 1: disk.details.reallocatedSectors })
                                            : null,
                                    ].filter(Boolean).join(' · ')}
                                </Text>
                            )}
                        </View>
                    </View>
                );
            })}
            <TouchableOpacity
                style={styles.expandRow}
                onPress={() => setExpanded(!expanded)}
            >
                <Text style={styles.expandText}>
                    {expanded ? t('Hide details') : t('Show details')}
                </Text>
                {expanded
                    ? <ChevronUp color="#007AFF" size={16} />
                    : <ChevronDown color="#007AFF" size={16} />}
            </TouchableOpacity>
        </View>
    );
}

const styles = StyleSheet.create({
    section: {
        marginTop: 20,
        backgroundColor: '#fff',
        borderTopWidth: 1,
        borderBottomWidth: 1,
        borderColor: '#eee',
        paddingVertical: 10,
        paddingHorizontal: 20,
    },
    sectionTitle: {
        fontSize: 13,
        fontWeight: '600',
        color: '#64748B',
        textTransform: 'uppercase',
        letterSpacing: 0.5,
        marginBottom: 8,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        paddingVertical: 8,
    },
    textContainer: {
        flex: 1,
        marginLeft: 12,
    },
    titleLine: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    label: {
        fontSize: 16,
        fontWeight: '500',
        color: '#111827',
    },
    dot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        marginLeft: 8,
        marginRight: 4,
    },
    statusText: {
        fontSize: 13,
        fontWeight: '600',
    },
    description: {
        fontSize: 13,
        color: '#6B7280',
        marginTop: 2,
    },
    details: {
        fontSize: 12,
        color: '#9CA3AF',
        marginTop: 4,
    },
    expandRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        paddingTop: 8,
    },
    expandText: {
        fontSize: 13,
        color: '#007AFF',
        marginRight: 4,
    },
});
