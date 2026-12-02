import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { LanguageProvider } from '../../i18n/LanguageContext';
import { LANGUAGE_KEY } from '../../i18n/localePreference';

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn(),
}));
jest.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-US' }] }));
jest.mock('lucide-react-native', () => {
  const React = require('react');
  const { View } = require('react-native');
  const Icon = () => React.createElement(View);
  return { Eye: Icon, EyeOff: Icon, QrCode: Icon, ArrowLeft: Icon, Globe: Icon, Check: Icon };
});
jest.mock('../../services/AuthService', () => ({ __esModule: true, default: {} }));
jest.mock('../../services/DiscoveryService', () => ({
  __esModule: true,
  default: { onDiscovered: jest.fn(() => jest.fn()), scan: jest.fn(() => new Promise(() => {})) },
}));
jest.mock('../../context/AuthContext', () => ({ useAuth: () => ({ login: jest.fn() }) }));
jest.mock('../../utils/registerDraft', () => ({ getRegisterDraft: () => ({ server: '10.0.0.219:8000', username: '' }) }));

import LoginScreen from '../LoginScreen';

const navigation = { navigate: jest.fn() };
const press = (tree, label) => {
  const b = tree.root.findAllByType(TouchableOpacity).find(t => t.findAllByType(Text).some(x => x.props.children === label));
  if (!b) throw new Error(`No button "${label}"`);
  return act(async () => { b.props.onPress(); });
};
const render = async () => {
  let tree;
  await act(async () => { tree = renderer.create(<LoginScreen navigation={navigation} />); });
  return tree;
};

beforeEach(() => jest.clearAllMocks());

test('the first screen leads with setting up, which goes straight to Create Account', async () => {
  const tree = await render();
  await press(tree, 'Set up Lomorage');
  expect(navigation.navigate).toHaveBeenCalledWith('Register');
});

test('joining with a code and signing in are offered as "already set up"', async () => {
  const tree = await render();
  await press(tree, 'Scan a code (from your computer or a family member)');
  expect(navigation.navigate).toHaveBeenCalledWith('ScanLogin');
});

test('manual sign-in reuses the address already entered on Create Account', async () => {
  const tree = await render();
  await press(tree, 'Sign in with username and password');
  const server = tree.root.findAll(n => n.props && n.props.placeholder === 'e.g., 192.168.1.100:8000')[0];
  expect(server.props.value).toBe('10.0.0.219:8000');
});

test('the login language picker updates the screen and saves the selected language', async () => {
  let tree;
  await act(async () => {
    tree = renderer.create(<LanguageProvider><LoginScreen navigation={navigation} /></LanguageProvider>);
  });

  try {
    const picker = tree.root.findAll(node =>
      node.props.accessibilityLabel === 'Language: Follow system' && typeof node.props.onPress === 'function'
    )[0];
    expect(picker).toBeDefined();
    act(() => picker.props.onPress());
    const traditional = tree.root.findAll(node =>
      node.props.accessibilityRole === 'radio'
        && typeof node.props.onPress === 'function'
        && node.findAllByType(Text).some(text => text.props.children === '繁體中文')
    )[0];
    expect(traditional).toBeDefined();
    await act(async () => { await traditional.props.onPress(); });

    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(LANGUAGE_KEY, 'zh-Hant');
    await press(tree, '設定 Lomorage');
    expect(navigation.navigate).toHaveBeenCalledWith('Register');
  } finally {
    act(() => tree.unmount());
  }
});
