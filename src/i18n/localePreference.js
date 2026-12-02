import { getLocales } from 'expo-localization';
import * as SecureStore from 'expo-secure-store';
import { DEFAULT_LOCALE, isLanguagePreference, resolveLocale, SYSTEM_LANGUAGE } from './messages';

export const LANGUAGE_KEY = 'lomorage_app_language';

export function getSystemLocale() {
    return resolveLocale(getLocales().map(({ languageTag }) => languageTag));
}

export async function loadLanguagePreference() {
    const saved = await SecureStore.getItemAsync(LANGUAGE_KEY);
    return isLanguagePreference(saved) ? saved : SYSTEM_LANGUAGE;
}

export function saveLanguagePreference(value) {
    return SecureStore.setItemAsync(LANGUAGE_KEY, value);
}

export async function getPreferredLocale() {
    // Background tasks can run before the app UI mounts or while secure storage is locked.
    const preference = await loadLanguagePreference().catch(() => SYSTEM_LANGUAGE);
    if (preference !== SYSTEM_LANGUAGE) return preference;
    try {
        return getSystemLocale();
    } catch {
        return DEFAULT_LOCALE;
    }
}
