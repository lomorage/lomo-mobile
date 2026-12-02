import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';
import { createTranslator, DEFAULT_LOCALE, english, isLanguagePreference, SYSTEM_LANGUAGE } from './messages';
import { getSystemLocale, loadLanguagePreference, saveLanguagePreference } from './localePreference';

const LanguageContext = createContext({
    locale: DEFAULT_LOCALE,
    preference: SYSTEM_LANGUAGE,
    t: english,
});

export function LanguageProvider({ children }) {
    const [preference, setPreference] = useState(SYSTEM_LANGUAGE);
    const [systemLocale, setSystemLocale] = useState(getSystemLocale);
    const [ready, setReady] = useState(false);

    useEffect(() => {
        let active = true;
        loadLanguagePreference()
            .then(value => { if (active) setPreference(value); })
            .catch(error => console.warn('Could not load language preference:', error))
            .finally(() => { if (active) setReady(true); });
        const subscription = AppState.addEventListener('change', state => {
            if (state === 'active') setSystemLocale(getSystemLocale());
        });
        return () => {
            active = false;
            subscription.remove();
        };
    }, []);

    const changeLanguage = useCallback(async value => {
        if (!isLanguagePreference(value)) return;
        await saveLanguagePreference(value);
        setPreference(value);
    }, []);

    const locale = preference === SYSTEM_LANGUAGE ? systemLocale : preference;
    const t = useMemo(() => createTranslator(locale), [locale]);
    const value = useMemo(() => ({ locale, preference, changeLanguage, t }), [locale, preference, changeLanguage, t]);

    return ready ? <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider> : null;
}

export function useLanguage() {
    return useContext(LanguageContext);
}
