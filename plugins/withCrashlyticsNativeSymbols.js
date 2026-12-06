const { withAppBuildGradle, withGradleProperties } = require('@expo/config-plugins');

const MARKER = 'nativeSymbolUploadEnabled';
const CRASHLYTICS_APPLY = /apply\s+plugin:\s+['"]com\.google\.firebase\.crashlytics['"]/;
const APPLY_LINE = "apply plugin: 'com.google.firebase.crashlytics'";

// Face recognition dies in native code (SIGILL inside ONNX). Crashlytics
// records that only as an address unless the release build uploads symbols.
//
// The firebaseCrashlytics {} block must sit AFTER the Crashlytics plugin is
// applied. RNFB appends `apply plugin: 'com.google.firebase.crashlytics'` at
// the bottom of app/build.gradle, but Expo runs later-registered
// withAppBuildGradle mods first, so this plugin usually sees the file before
// that apply exists. We therefore add the apply ourselves when it is missing
// (RNFB's plugin is idempotent and will not add a second one).
//
// Do not key off `signingConfig signingConfigs.release`: Expo 54's template
// has no release signingConfig (release is signed with the debug keystore),
// and injecting the block next to it would still be evaluated before the
// plugin apply, which is what made Gradle report
// "Could not find method firebaseCrashlytics()".
const NATIVE_SYMBOL_BLOCK = `
// withCrashlyticsNativeSymbols: after the plugin apply so the extension exists
android {
    buildTypes {
        release {
            firebaseCrashlytics {
                nativeSymbolUploadEnabled true
            }
        }
    }
}
`;

function applyNativeSymbolUpload(contents) {
  if (contents.includes(MARKER)) {
    return contents;
  }

  if (!CRASHLYTICS_APPLY.test(contents)) {
    if (!contents.endsWith('\n')) contents += '\n';
    contents += APPLY_LINE;
  }

  const match = contents.match(CRASHLYTICS_APPLY);
  const insertAt = contents.indexOf(match[0]) + match[0].length;
  return contents.slice(0, insertAt) + NATIVE_SYMBOL_BLOCK + contents.slice(insertAt);
}

function withCrashlyticsNativeSymbols(config) {
  return withAppBuildGradle(config, (config) => {
    config.modResults.contents = applyNativeSymbolUpload(config.modResults.contents);
    return config;
  });
}

// The Firebase Kotlin compile plus lint needs more metaspace than Expo's 512m default.
function withCrashlyticsGradleMemory(config) {
  return withGradleProperties(config, (config) => {
    const key = 'org.gradle.jvmargs';
    const value = '-Xmx4096m -XX:MaxMetaspaceSize=1024m';
    const existing = config.modResults.find((item) => item.type === 'property' && item.key === key);
    if (existing) {
      existing.value = value;
    } else {
      config.modResults.push({ type: 'property', key, value });
    }
    return config;
  });
}

module.exports = function withCrashlyticsAndroid(config) {
  config = withCrashlyticsNativeSymbols(config);
  config = withCrashlyticsGradleMemory(config);
  return config;
};

module.exports.applyNativeSymbolUpload = applyNativeSymbolUpload;
module.exports.NATIVE_SYMBOL_BLOCK = NATIVE_SYMBOL_BLOCK;
