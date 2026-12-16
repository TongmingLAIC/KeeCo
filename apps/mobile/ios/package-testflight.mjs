#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    version: { type: 'string' },
    build: { type: 'string' },
    output: { type: 'string' },
    'update-origin': { type: 'string' },
    'update-channel': { type: 'string' }
  }
});
if (
  !/^\d+\.\d+\.\d+$/.test(values.version ?? '') ||
  !/^[1-9]\d{0,3}(?:\.\d{1,2}){0,2}$/.test(values.build ?? '')
) {
  throw new Error(
    'Usage: node apps/mobile/ios/package-testflight.mjs --version 0.0.17 --build 17 [--output /absolute/new-directory] [--update-origin https://host] [--update-channel stable|beta]'
  );
}
const ios = dirname(fileURLToPath(import.meta.url));
const root = resolve(ios, '../../..');
const updateOrigin = values['update-origin'];
const updateChannel = values['update-channel'];
if (
  updateOrigin &&
  (!updateOrigin.startsWith('https://') || new URL(updateOrigin).origin !== updateOrigin)
)
  throw new Error('--update-origin must be a canonical HTTPS origin');
if (updateChannel && !['stable', 'beta'].includes(updateChannel))
  throw new Error('--update-channel must be stable or beta');
const output = resolve(
  values.output ?? resolve(root, `.local/ios-testflight-${values.version}-${values.build}`)
);
// Never overwrite an earlier signed delivery or silently reuse stale assets.
mkdirSync(output);
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} failed (${result.status}); evidence retained in ${output}`);
}
run(process.execPath, [resolve(ios, 'App/prepare.mjs')]);
const archive = resolve(output, 'KeeCo.xcarchive');
run('xcodebuild', [
  '-project',
  resolve(ios, 'App/App.xcodeproj'),
  '-scheme',
  'App',
  '-configuration',
  'Release',
  '-destination',
  'generic/platform=iOS',
  '-archivePath',
  archive,
  '-derivedDataPath',
  resolve(output, 'DerivedData'),
  '-allowProvisioningUpdates',
  `MARKETING_VERSION=${values.version}`,
  `CURRENT_PROJECT_VERSION=${values.build}`,
  ...(updateOrigin ? [`KEECO_UPDATE_ORIGIN=${updateOrigin}`] : []),
  ...(updateChannel ? [`KEECO_UPDATE_CHANNEL=${updateChannel}`] : []),
  'archive'
]);
const options = resolve(output, 'ExportOptions.plist');
const info = JSON.parse(
  execFileSync(
    '/usr/bin/plutil',
    ['-convert', 'json', '-o', '-', resolve(archive, 'Products/Applications/App.app/Info.plist')],
    { encoding: 'utf8' }
  )
);
if (
  info.CFBundleIdentifier !== 'ac.cn.tlaic.keeco' ||
  info.CFBundleShortVersionString !== values.version ||
  info.CFBundleVersion !== values.build ||
  (info.KeeCoUpdateOrigin || '') !== (updateOrigin || '') ||
  (info.KeeCoUpdateChannel || '') !== (updateChannel || '')
)
  throw new Error('Archived app does not match the iOS release settings');
writeFileSync(
  options,
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>export</string>
  <key>signingStyle</key><string>automatic</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict></plist>
`
);
run('xcodebuild', [
  '-exportArchive',
  '-archivePath',
  archive,
  '-exportOptionsPlist',
  options,
  '-exportPath',
  resolve(output, 'Export'),
  '-allowProvisioningUpdates'
]);
writeFileSync(
  resolve(output, 'build-info.json'),
  JSON.stringify({
    platform: 'ios',
    version: info.CFBundleShortVersionString,
    build: info.CFBundleVersion,
    origin: info.KeeCoUpdateOrigin || 'https://platform.tlaic.ac.cn',
    ...(info.KeeCoUpdateChannel && { channel: info.KeeCoUpdateChannel })
  }) + '\n'
);
console.log(
  `App Store Connect package exported to ${output}/Export. Upload and Apple processing are separate steps.`
);
