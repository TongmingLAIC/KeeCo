// Check the actual packaged resources BEFORE code signing can modify binaries.
const console = require('node:console');
// This catches electron-builder filtering out the independent Node backend's
// node_modules, a failure that a valid staging tree alone cannot detect.
module.exports = async function afterPack(context) {
  const { join } = require('node:path');
  const { buildPackageManifest } = await import('./manifest.mjs');
  const platform = ['mas', 'mas-dev'].includes(context.electronPlatformName)
    ? 'darwin'
    : context.electronPlatformName;
  const resources =
    platform === 'darwin'
      ? join(
          context.appOutDir,
          `${context.packager.appInfo.productFilename}.app/Contents/Resources`
        )
      : join(context.appOutDir, 'resources');
  const { readFile } = require('node:fs/promises');
  const channel = context.packager.config.extraResources.find((entry) =>
    [
      'desktop-manual-publisher.json',
      'desktop-store-publisher.json',
      'desktop-update.json'
    ].includes(entry.to)
  );
  if (
    channel &&
    !(await readFile(channel.from)).equals(await readFile(join(resources, channel.to)))
  )
    throw new Error('Packaged update configuration does not match the build input');
  const helpers = [];
  if (platform === 'darwin') {
    helpers.push('native/system-calendar');
    if (!['mas', 'mas-dev'].includes(context.electronPlatformName) && !context.packager.config.mas)
      helpers.push('native/computer-use');
  } else if (platform === 'win32') {
    helpers.push('native/computer-use.exe');
  }
  for (const path of helpers) {
    const entry = context.packager.config.extraResources.find((item) => item.to === path);
    if (!entry || !(await readFile(entry.from)).equals(await readFile(join(resources, path))))
      throw new Error(`Packaged ${path} differs from the compiled helper`);
  }
  for (const part of ['backend', 'node']) {
    const source = context.packager.config.extraResources.find((entry) => entry.to === part).from;
    const metadata = {
      platform,
      arch: String(context.arch),
      version: context.packager.appInfo.version
    };
    const expected = await buildPackageManifest(source, metadata);
    const actual = await buildPackageManifest(join(resources, part), metadata);
    if (expected.packageDigest !== actual.packageDigest) {
      throw new Error(
        `Packaged ${part} differs from verified staging (expected ${expected.files.length}, actual ${actual.files.length} files)`
      );
    }
    console.log(`Verified packaged ${part}: ${actual.files.length} files, ${actual.packageDigest}`);
  }
  // electron-builder skips the signing transformer for individual extraResources files.
  if (platform === 'win32' && context.packager.config.forceCodeSigning) {
    if (!(await context.packager.signIf(join(resources, 'native/computer-use.exe'))))
      throw new Error('Packaged native/computer-use.exe was not signed');
  }
};
