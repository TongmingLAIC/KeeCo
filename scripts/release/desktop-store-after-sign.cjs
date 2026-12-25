// Store signatures are validated separately from Developer ID/notarized DMGs.
module.exports = async function afterSign(context) {
  const { spawnSync } = require('node:child_process');
  const { join } = require('node:path');
  const root = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const verify = (path, inherited) => {
    if (spawnSync('codesign', ['--verify', '--deep', '--strict', path]).status !== 0)
      throw new Error('Mac store code signature verification failed.');
    const result = spawnSync('codesign', ['-d', '--entitlements', ':-', path], {
      encoding: 'utf8'
    });
    for (const key of [
      'com.apple.security.app-sandbox',
      ...(inherited ? ['com.apple.security.inherit'] : [])
    ]) {
      const entitlement = spawnSync(
        'plutil',
        ['-extract', key.replaceAll('.', '\\.'), 'raw', '-o', '-', '-'],
        { input: result.stdout, encoding: 'utf8' }
      );
      if (result.status !== 0 || entitlement.status !== 0 || entitlement.stdout.trim() !== 'true')
        throw new Error(`Mac store executable is missing ${key}.`);
    }
  };
  verify(root, false);
  verify(join(root, 'Contents/Resources/node/bin/node'), true);
  verify(join(root, 'Contents/Resources/native/system-records'), true);
};
