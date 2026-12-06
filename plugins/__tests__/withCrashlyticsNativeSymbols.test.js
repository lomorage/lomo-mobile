const { applyNativeSymbolUpload } = require('../withCrashlyticsNativeSymbols');

// Shape of Expo 54's generated app/build.gradle (no signingConfigs.release;
// RNFB appends the Crashlytics plugin apply at the end, but this plugin
// usually runs first and must not depend on seeing that apply yet).
const EXPO54 = `
android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            signingConfig signingConfigs.debug
            minifyEnabled enableMinifyInReleaseBuilds
        }
    }
}

apply plugin: 'com.google.gms.google-services'
`;

test('adds the Crashlytics apply if missing, then nativeSymbolUploadEnabled after it', () => {
  const out = applyNativeSymbolUpload(EXPO54);
  expect(out).toContain("apply plugin: 'com.google.firebase.crashlytics'");
  expect(out).toContain('nativeSymbolUploadEnabled true');
  const applyAt = out.indexOf("apply plugin: 'com.google.firebase.crashlytics'");
  const blockAt = out.indexOf('nativeSymbolUploadEnabled true');
  expect(applyAt).toBeGreaterThan(-1);
  expect(blockAt).toBeGreaterThan(applyAt);
  // Still not injected into the early android { buildTypes } block.
  const firstAndroid = out.indexOf('android {');
  const firstAndroidEnd = out.indexOf('}', out.indexOf('minifyEnabled'));
  expect(out.slice(firstAndroid, firstAndroidEnd)).not.toContain('firebaseCrashlytics');
});

test('is idempotent', () => {
  const once = applyNativeSymbolUpload(EXPO54);
  expect(applyNativeSymbolUpload(once)).toBe(once);
});

test('does not add a second apply when one is already present', () => {
  const src = EXPO54 + "\napply plugin: 'com.google.firebase.crashlytics'\n";
  const out = applyNativeSymbolUpload(src);
  expect(out.split("com.google.firebase.crashlytics").length - 1).toBe(1);
});

test('accepts double-quoted apply plugin and a release signingConfig if present', () => {
  const src = `
        release {
            signingConfig signingConfigs.release
        }
    }
}
apply plugin: "com.google.firebase.crashlytics"
`;
  const out = applyNativeSymbolUpload(src);
  expect(out.indexOf('nativeSymbolUploadEnabled')).toBeGreaterThan(
    out.indexOf('com.google.firebase.crashlytics'),
  );
  // Must not splice the block in next to signingConfigs.release (the old bug).
  expect(out).not.toMatch(/firebaseCrashlytics \{[\s\S]*signingConfig signingConfigs\.release/);
});
