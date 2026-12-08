import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { locateRcedit, planDevShell } from './setup-dev-shell.mjs';

test('the dev shell plan copies beside electron.exe and brands the copy through rcedit', () => {
  const electronDir = join('dist', 'dir');
  const plan = planDevShell({
    electronExe: join(electronDir, 'electron.exe'),
    outputExe: join(electronDir, 'KeeCo-dev.exe'),
    icon: join('resources', 'keeco-tray.ico'),
    rceditExe: join('vendor', 'rcedit.exe')
  });
  assert.deepEqual(plan, {
    copyFrom: join(electronDir, 'electron.exe'),
    copyTo: join(electronDir, 'KeeCo-dev.exe'),
    args: [
      join(electronDir, 'KeeCo-dev.exe'),
      '--set-icon',
      join('resources', 'keeco-tray.ico'),
      '--set-version-string',
      'FileDescription',
      'KeeCo',
      '--set-version-string',
      'ProductName',
      'KeeCo'
    ],
    rceditExe: join('vendor', 'rcedit.exe')
  });
});

test('locateRcedit prefers the vendored binary, then the electron-builder cache, then reports nothing', (t) => {
  const vendored = locateRcedit();
  assert.ok(vendored, 'this checkout ships electron-winstaller with a vendored rcedit.exe');
  assert.ok(existsSync(vendored));

  const root = mkdtempSync(join(tmpdir(), 'keeco-dev-shell-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(locateRcedit(root, join(root, 'missing-cache')), null);

  const cache = join(root, 'cache', 'winCodeSign-2.6.0');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'rcedit-x64.exe'), '');
  assert.equal(locateRcedit(root, join(root, 'cache')), join(cache, 'rcedit-x64.exe'));

  const vendor = join(root, 'node_modules', 'electron-winstaller', 'vendor');
  mkdirSync(vendor, { recursive: true });
  writeFileSync(join(vendor, 'rcedit.exe'), '');
  assert.equal(locateRcedit(root, join(root, 'cache')), join(vendor, 'rcedit.exe'));
});
