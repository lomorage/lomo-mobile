const { withFinalizedMod } = require('@expo/config-plugins');
const { generateImageAsync } = require('@expo/image-utils');
const fs = require('fs/promises');
const path = require('path');

// Lite only. Expo builds the legacy (Android 7.x) ic_launcher / ic_launcher_round mipmaps
// from android.adaptiveIcon.foregroundImage, not from `icon`. Lite's foreground is the
// padded 108dp adaptive layer, so those legacy icons would show a small tile in a large
// white margin. Regenerate them from the Lite legacy icon (assets/lite/icon.png), the same
// way Expo does for an app without an adaptive foreground: 48dp square, and a round
// version masked to a circle. Runs after withAdaptiveIconInset (finalized mods run in
// reverse registration order, so this plugin is listed before it in app.json).
const LEGACY_BASELINE_PIXEL_SIZE = 48;
const DPI_SCALES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };

module.exports = function withLiteLegacyIcon(config) {
  if (config.extra?.appFlavor !== 'lite') return config;
  const src = config.icon;
  if (!src) throw new Error('withLiteLegacyIcon: Lite legacy icon (config.icon) is missing');

  return withFinalizedMod(config, ['android', async (config) => {
    const projectRoot = config.modRequest.projectRoot;
    const resDir = path.join(config.modRequest.platformProjectRoot, 'app/src/main/res');
    for (const [dpi, scale] of Object.entries(DPI_SCALES)) {
      const size = LEGACY_BASELINE_PIXEL_SIZE * scale;
      for (const [name, round] of [['ic_launcher.webp', false], ['ic_launcher_round.webp', true]]) {
        const { source } = await generateImageAsync(
          { projectRoot, cacheType: round ? 'lite-legacy-round' : 'lite-legacy-square' },
          {
            src,
            width: size,
            height: size,
            resizeMode: 'cover',
            backgroundColor: round ? 'transparent' : '#ffffff',
            borderRadius: round ? size * 0.5 : undefined,
          },
        );
        await fs.writeFile(path.join(resDir, `mipmap-${dpi}`, name), source);
      }
    }
    return config;
  }]);
};
