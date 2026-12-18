#!/usr/bin/env node
/**
 * Packages "VUEngine Studio Next": the same application under another identity, so that it installs
 * next to a stable VUEngine Studio instead of replacing it. Used to try out changes, like the Virtual C
 * transpiler, while keeping a known-good Studio at hand.
 *
 * - Linux: package "vuengine-studio-next", installed in /opt/VUEngineNext, command "vuengine-studio-next".
 * - Windows/macOS: its own app id, product name and shortcut.
 * - Electron's data folder follows the product name, so both can run at the same time. Studio's settings
 *   (~/.vuengine) are shared, so Next uses the same engine and plugin paths.
 * - No file associations: the stable Studio keeps opening .vb, .workspace and the editors' files.
 * - Artifacts (a .deb and an AppImage on Linux) go to dist-next/, leaving dist/ alone.
 *
 * usage (after "yarn build"): node scripts/package-next.js   or   yarn package:next
 */

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const builder = require('electron-builder');

const projectDir = path.resolve(__dirname, '..');
const config = yaml.load(fs.readFileSync(path.join(projectDir, 'electron-builder.yml'), 'utf8'));

const NAME = 'VUEngine Studio Next';
const FILE_NAME = 'VUEngineNext';
const ARTIFACT = 'VUEngine-Studio-Next-${versionDashes}';

Object.assign(config, {
    appId: 'dev.vuengine.studio.next',
    // Install folder (/opt/VUEngineNext) and artifact names
    productName: FILE_NAME,
    // The packaged package.json's productName is Electron's app name, which names its data folder
    // (~/.config/VUEngine Studio Next) and the Linux window class
    extraMetadata: { ...config.extraMetadata, productName: NAME },
    fileAssociations: [],
    directories: { ...config.directories, output: 'dist-next' },
});

config.linux = {
    ...config.linux,
    executableName: 'vuengine-studio-next',
    artifactName: `${ARTIFACT}.\${ext}`,
    target: ['deb', 'AppImage'],
    desktop: { Name: NAME, StartupWMClass: NAME },
};
config.deb = { ...config.deb, packageName: 'vuengine-studio-next', artifactName: `${ARTIFACT}-Setup.\${ext}` };
config.appImage = { ...config.appImage, artifactName: `${ARTIFACT}.\${ext}` };
config.win = { ...config.win, artifactName: `${ARTIFACT}.\${ext}` };
config.nsis = { ...config.nsis, artifactName: `${ARTIFACT}-Setup.\${ext}`, uninstallDisplayName: NAME, shortcutName: NAME };
config.mac = { ...config.mac, artifactName: `${ARTIFACT}-\${arch}.\${ext}` };
config.pkg = { ...config.pkg, artifactName: `${ARTIFACT}-\${arch}-Setup.\${ext}` };

builder.build({
    projectDir,
    config,
    publish: 'never',
}).then(artifacts => {
    console.log(`\n${NAME} packaged:\n${artifacts.map(a => `  ${a}`).join('\n')}`);
}).catch(error => {
    console.error(error);
    process.exit(1);
});
