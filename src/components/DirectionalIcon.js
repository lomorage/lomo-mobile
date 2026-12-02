import React from 'react';
import { useLanguage } from '../i18n/LanguageContext';
import { getLocaleDirection } from '../i18n/messages';

const mirror = { transform: [{ scaleX: -1 }] };

export default function DirectionalIcon({ icon: Icon, style, ...props }) {
    const { locale } = useLanguage();
    return <Icon {...props} style={getLocaleDirection(locale) === 'rtl' ? [style, mirror] : style} />;
}
