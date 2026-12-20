import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  APP_USER_MODEL_ID,
  planDevShell,
  propertyBlock,
  powershellArguments,
  SHORTCUT_NAME,
  splicePropertyBlock,
  shortcutScript,
  shortcutVerificationScript
} from './setup-dev-shell.mjs';

test('the dev shell plan anchors taskbar identity through a Start Menu shortcut', () => {
  const plan = planDevShell({
    electronExe: join('dist', 'electron.exe'),
    icon: join('resources', 'keeco-tray.ico'),
    startMenu: join('menu', 'Programs')
  });
  assert.deepEqual(plan, {
    linkPath: join('menu', 'Programs', SHORTCUT_NAME),
    // The shortcut target stays the stock Electron binary: renaming or
    // resource-editing the exe flips Electron's app.isPackaged detection.
    target: join('dist', 'electron.exe'),
    icon: join('resources', 'keeco-tray.ico'),
    aumi: 'com.keeco.desktop',
    description: 'KeeCo development host',
    propertyBlockBytes: 179
  });
  assert.equal(APP_USER_MODEL_ID, 'com.keeco.desktop');
});

test('the embedded property block carries the AppUserModel.ID property', () => {
  const block = propertyBlock();
  assert.equal(block.readUInt32LE(0), 179);
  assert.equal(block.readUInt32LE(4), 0xa0000009);
  const aumiUtf16 = Buffer.from('com.keeco.desktop', 'utf16le');
  assert.ok(block.includes(aumiUtf16), 'block must contain the AUMI string');
});

test('splicePropertyBlock replaces the WScript property block in place', () => {
  const block = propertyBlock();
  const oldBlock = Buffer.concat([
    Buffer.from([0x0b, 0x00, 0x00, 0x00]),
    Buffer.from([0x09, 0x00, 0x00, 0xa0]),
    Buffer.from('old')
  ]);
  const bytes = Buffer.concat([Buffer.from('link-header'), oldBlock, Buffer.from('link-tail')]);
  const result = splicePropertyBlock(bytes);
  assert.equal(result.replaced, true);
  assert.deepEqual(
    result.bytes,
    Buffer.concat([Buffer.from('link-header'), block, Buffer.from('link-tail')])
  );
});

test('splicePropertyBlock appends the block when the shortcut has none', () => {
  const bytes = Buffer.from('link-without-block');
  const result = splicePropertyBlock(bytes);
  assert.equal(result.replaced, false);
  assert.deepEqual(result.bytes, Buffer.concat([bytes, propertyBlock()]));
});

test('the writer script drives WScript.Shell and the verifier reads the shell property', () => {
  assert.match(shortcutScript(), /WScript\.Shell/);
  assert.match(shortcutScript(), /\$shortcut\.TargetPath = \$Target/);
  assert.match(shortcutScript(), /IconLocation = \$Icon \+ ',0'/);
  assert.match(shortcutScript(), /Write-Output 'shortcut-written'/);
  const verifier = shortcutVerificationScript();
  assert.match(verifier, /System\.AppUserModel\.ID/);
  assert.match(verifier, /Write-Output \("AUMI=" \+ \$aumi\)/);
});

test('powershellArguments run the given script with the identity payload', () => {
  const scriptPath = join('tmp', 'write-shortcut.ps1');
  const plan = planDevShell({
    electronExe: join('dist', 'electron.exe'),
    icon: join('resources', 'keeco-tray.ico'),
    startMenu: join('menu', 'Programs')
  });
  assert.deepEqual(powershellArguments(scriptPath, ['-Link', plan.linkPath]), [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-Link',
    plan.linkPath
  ]);
});
