import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { AppState } from 'react-native';
import { getLocales } from 'expo-localization';
import * as SecureStore from 'expo-secure-store';
import { LanguageProvider, useLanguage } from '../LanguageContext';
import { LANGUAGE_KEY, getPreferredLocale } from '../localePreference';
import { createTranslator, getLocaleDirection, LANGUAGES, resolveLocale, SYSTEM_LANGUAGE } from '../messages';
import simplified from '../zh-Hans.json';
import traditional from '../zh-Hant.json';

jest.mock('expo-localization', () => ({ getLocales: jest.fn() }));
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(), setItemAsync: jest.fn() }));

test.each([
    [['zh-CN'], 'zh-Hans'],
    [['zh-TW'], 'zh-Hant'],
    [['zh-HK'], 'zh-Hant'],
    [['zh-Hans-HK'], 'zh-Hans'],
    [['zh-Hant-CN'], 'zh-Hant'],
    [['fr-FR', 'zh-MO', 'en-US'], 'fr'],
    [['de-DE', 'en-GB', 'zh-CN'], 'de'],
    [['el-GR', 'zh-MO', 'en-US'], 'zh-Hant'],
    [['ja-JP'], 'ja'],
    [['es-MX'], 'es'],
    [['fr-CA'], 'fr'],
    [['pt-PT'], 'pt-BR'],
    [['in-ID'], 'id'],
    [['ar-EG'], 'ar'],
    [['el-GR'], 'en'],
])('selects the preferred supported language from %j', (tags, expected) => {
    expect(resolveLocale(tags)).toBe(expected);
});

test('both catalogs preserve every placeholder and fall back to the English source', () => {
    const placeholders = message => [...new Set([...message.matchAll(/\{\{(\w+)\}\}/g)].map(match => match[1]))].sort();
    expect(Object.keys(traditional)).toEqual(Object.keys(simplified));
    for (const [key, value] of Object.entries(simplified)) {
        expect(placeholders(value)).toEqual(placeholders(key));
        expect(placeholders(traditional[key])).toEqual(placeholders(key));
    }

    const t = createTranslator('zh-Hant');
    expect(t('Language: {{language}}', { language: '$& {{name}}' })).toBe('語言：$& {{name}}');
    expect(t('New message')).toBe('New message');
});

test.each(LANGUAGES.filter(({ value }) => value !== 'en'))('$value covers the interface and native permission prompts', ({ value }) => {
    const catalog = require(`../${value}.json`);
    const native = require(`../native/${value}.json`).ios;
    const requiredNativeKeys = Object.keys(require('../native/zh-Hans.json').ios).sort();
    const placeholders = message => [...message.matchAll(/\{\{(\w+)\}\}/g)].map(match => match[1]).sort();
    expect(Object.keys(catalog).sort()).toEqual(Object.keys(simplified).sort());
    for (const [source, message] of Object.entries(catalog)) {
        expect(message.trim()).not.toBe('');
        expect(placeholders(message)).toEqual(placeholders(source));
    }
    expect(Object.keys(native).sort()).toEqual(requiredNativeKeys);
    expect(Object.values(native).every(message => message.trim())).toBe(true);
    expect(createTranslator(value)('Language')).toBe(catalog.Language);
});

test('Arabic follows right-to-left layout and switches back to left-to-right', () => {
    expect(getLocaleDirection(resolveLocale(['ar-AE']))).toBe('rtl');
    expect(getLocaleDirection(resolveLocale(['de-AT']))).toBe('ltr');
});

test('saved language applies live and on relaunch, and system mode follows the foreground locale', async () => {
    let saved = null;
    let current;
    let tree;
    let onAppState;
    const subscription = { remove: jest.fn() };
    const listener = jest.spyOn(AppState, 'addEventListener').mockImplementation((event, handler) => {
        onAppState = handler;
        return subscription;
    });
    SecureStore.getItemAsync.mockImplementation(async () => saved);
    SecureStore.setItemAsync.mockImplementation(async (key, value) => {
        expect(key).toBe(LANGUAGE_KEY);
        saved = value;
    });
    getLocales.mockReturnValue([{ languageTag: 'zh-CN' }]);
    function Probe() {
        current = useLanguage();
        return null;
    }
    const mount = async () => {
        await act(async () => { tree = renderer.create(<LanguageProvider><Probe /></LanguageProvider>); });
    };

    try {
        await mount();
        expect(current.t('Settings')).toBe('设置');
        await act(async () => { await current.changeLanguage('zh-Hant'); });
        expect(current.t('Settings')).toBe('設定');
        expect(await getPreferredLocale()).toBe('zh-Hant');

        getLocales.mockReturnValue([{ languageTag: 'en-US' }]);
        await act(async () => { onAppState('active'); });
        expect(current.locale).toBe('zh-Hant');
        await act(async () => { tree.unmount(); });
        await mount();
        expect(current.locale).toBe('zh-Hant');

        await act(async () => { await current.changeLanguage(SYSTEM_LANGUAGE); });
        expect(current.t('Settings')).toBe('Settings');
        getLocales.mockReturnValue([{ languageTag: 'zh-HK' }]);
        await act(async () => { onAppState('active'); });
        expect(current.locale).toBe('zh-Hant');
    } finally {
        if (tree) await act(async () => { tree.unmount(); });
        listener.mockRestore();
    }
});
