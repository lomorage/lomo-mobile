import simplified from './zh-Hans.json';
import traditional from './zh-Hant.json';
import ar from './ar.json';
import de from './de.json';
import es from './es.json';
import fr from './fr.json';
import hi from './hi.json';
import id from './id.json';
import it from './it.json';
import ja from './ja.json';
import ko from './ko.json';
import languages from './languages.json';
import nl from './nl.json';
import pl from './pl.json';
import ptBR from './pt-BR.json';
import ru from './ru.json';
import th from './th.json';
import tr from './tr.json';
import vi from './vi.json';

export const DEFAULT_LOCALE = 'en';
export const SYSTEM_LANGUAGE = 'system';
export const LANGUAGES = languages;
const languagesByBase = new Map(LANGUAGES.map(({ value }) => [value.split('-')[0], value]));

export function getLocaleDirection(locale) {
    return LANGUAGES.find(language => language.value === locale)?.direction ?? 'ltr';
}

const catalogs = {
    'zh-Hans': simplified,
    'zh-Hant': traditional,
    ar, de, es, fr, hi, id, it, ja, ko, nl, pl, 'pt-BR': ptBR, ru, th, tr, vi,
};

export function isLanguagePreference(value) {
    return value === SYSTEM_LANGUAGE || LANGUAGES.some(language => language.value === value);
}

export function resolveLocale(languageTags) {
    for (const rawTag of languageTags) {
        const [language, ...subtags] = rawTag.toLowerCase().split(/[-_]/);
        if (language === 'zh' || language === 'yue') {
            if (subtags.includes('hans')) return 'zh-Hans';
            if (subtags.includes('hant')) return 'zh-Hant';
            return language === 'yue' || subtags.some(tag => ['tw', 'hk', 'mo'].includes(tag))
                ? 'zh-Hant'
                : 'zh-Hans';
        }
        const supported = languagesByBase.get(language === 'in' ? 'id' : language);
        if (supported) return supported;
    }
    return DEFAULT_LOCALE;
}

export function createTranslator(locale = DEFAULT_LOCALE) {
    const catalog = catalogs[locale];
    return (message, values) => {
        const translated = catalog && Object.hasOwn(catalog, message) ? catalog[message] : message;
        return values
            ? translated.replace(/\{\{(\w+)\}\}/g, (match, key) => Object.hasOwn(values, key) ? String(values[key]) : match)
            : translated;
    };
}

export const english = createTranslator();
