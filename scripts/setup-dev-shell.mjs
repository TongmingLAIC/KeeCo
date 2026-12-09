import { execFileSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

export const APP_USER_MODEL_ID = 'com.keeco.desktop';
export const SHORTCUT_NAME = 'KeeCo (Dev).lnk';

// PropertyStoreDataBlock (signature 0xA0000009) copied byte-for-byte from the
// installed KeeCo.lnk that the app installer wrote: a serialized property store
// ("1SPS") carrying System.AppUserModel.ID = com.keeco.desktop plus the
// installer's StartPinOption record. The block is self-framed
// ([u32 size][u32 signature][payload]) and is the canonical on-disk form the
// shell reads. Writing it through IShellLinkW's IPropertyStore is not
// available on every Windows build (CLSID_ShellLink moved to
// windows.storage.dll and answers E_NOINTERFACE for IPropertyStore), so the
// block is spliced into the shortcut file instead. The taskbar button takes
// its name and icon from the shortcut whose AppUserModel.ID matches the
// window's — renaming or resource-editing electron.exe is not an option
// because it flips Electron's app.isPackaged detection.
const PROPERTY_BLOCK_BASE64 =
  'swAAAAkAAKBuAAAAMVNQU1UoTJ95nzlLqNDh1C3h1fMdAAAAGgAAAABIAAAAUJFD+M1L5UGGajn0xixSHTUAAAAFAAAAAB8AAAASAAAAYwBvAG0ALgBrAGUAZQBjAG8ALgBkAGUAcwBrAHQAbwBwAAAAAAAAADkAAAAxU1BTsRZtRK2NcEinSEAupD14jB0AAABoAAAAAEgAAAAwTzx77sSoTI1QNNyuVbVuAAAAAAAAAAA=';

export function propertyBlock() {
  return Buffer.from(PROPERTY_BLOCK_BASE64, 'base64');
}

/** Pure plan: which shortcut file is written and with what identity payload. */
export function planDevShell({ electronExe, icon, startMenu }) {
  return {
    linkPath: join(startMenu, SHORTCUT_NAME),
    target: electronExe,
    icon,
    aumi: APP_USER_MODEL_ID,
    description: 'KeeCo development host',
    propertyBlockBytes: propertyBlock().length
  };
}

/**
 * Splice the AppUserModel.ID block into a .lnk written by WScript.Shell (which
 * emits its own PropertyStoreDataBlock at the tail; it gets replaced in place,
 * and a file without one gets the block appended).
 */
export function splicePropertyBlock(bytes) {
  const block = propertyBlock();
  const signature = Buffer.from([0x09, 0x00, 0x00, 0xa0]);
  const found = bytes.lastIndexOf(signature);
  if (found >= 0) {
    const start = found - 4;
    const size = bytes.readUInt32LE(start);
    return {
      bytes: Buffer.concat([bytes.subarray(0, start), block, bytes.subarray(start + size)]),
      replaced: true
    };
  }
  return { bytes: Buffer.concat([bytes, block]), replaced: false };
}

export function shortcutScript() {
  return `param(
  [Parameter(Mandatory=$true)][string]$Link,
  [Parameter(Mandatory=$true)][string]$Target,
  [Parameter(Mandatory=$true)][string]$Icon,
  [Parameter(Mandatory=$true)][string]$Description
)
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($Link)
$shortcut.TargetPath = $Target
$shortcut.IconLocation = $Icon + ',0'
$shortcut.Description = $Description
$shortcut.Save()
Write-Output 'shortcut-written'
`;
}

export function shortcutVerificationScript() {
  return `param(
  [Parameter(Mandatory=$true)][string]$Link,
  [Parameter(Mandatory=$true)][string]$ExpectedAumi
)
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject Shell.Application
$folder = $shell.Namespace((Split-Path -Parent $Link))
$item = $folder.ParseName((Split-Path -Leaf $Link))
$aumi = $item.ExtendedProperty('System.AppUserModel.ID')
Write-Output ("AUMI=" + $aumi)
Write-Output ("EXPECTED=" + $ExpectedAumi)
`;
}

/** PowerShell command line that runs a writer/verifier script. */
export function powershellArguments(scriptPath, extraArguments) {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    ...extraArguments
  ];
}

function runPowerShell(staging, name, script, extraArguments) {
  const scriptPath = join(staging, name);
  writeFileSync(scriptPath, script);
  // PowerShell prints non-terminating error records yet can still exit 0, so
  // each call is confirmed by a marker line, not by the exit code alone.
  const output = execFileSync('powershell.exe', powershellArguments(scriptPath, extraArguments), {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit']
  });
  return output;
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const electronExe = resolve(createRequire(import.meta.url)('electron'));
  const icon = resolve(root, 'apps/desktop/resources/icons/keeco-tray.ico');
  if (!existsSync(electronExe))
    throw new Error(
      `The Electron runtime binary is missing at ${electronExe}. Run "npm install" (and "node node_modules/electron/install.js" if the postinstall was skipped) first.`
    );
  if (!existsSync(icon)) throw new Error(`The development icon is missing at ${icon}.`);
  const startMenu = join(
    process.env.APPDATA ?? '',
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs'
  );
  if (!process.env.APPDATA || !existsSync(startMenu))
    throw new Error('The per-user Start Menu Programs folder was not found (APPDATA unset?).');
  const plan = planDevShell({ electronExe, icon, startMenu });
  if (dryRun) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  const staging = mkdtempSync(join(tmpdir(), 'keeco-dev-shell-'));
  try {
    const writerOutput = runPowerShell(staging, 'write-shortcut.ps1', shortcutScript(), [
      '-Link',
      plan.linkPath,
      '-Target',
      plan.target,
      '-Icon',
      plan.icon,
      '-Description',
      plan.description
    ]);
    if (!writerOutput.includes('shortcut-written'))
      throw new Error(`The shortcut writer did not report success for ${plan.linkPath}.`);
    const spliced = splicePropertyBlock(readFileSync(plan.linkPath));
    writeFileSync(plan.linkPath, spliced.bytes);
    const verifyOutput = runPowerShell(
      staging,
      'verify-shortcut.ps1',
      shortcutVerificationScript(),
      ['-Link', plan.linkPath, '-ExpectedAumi', plan.aumi]
    );
    if (!verifyOutput.includes(`AUMI=${plan.aumi}`))
      throw new Error(
        `The shortcut ${plan.linkPath} does not carry AppUserModel.ID ${plan.aumi} after registration.`
      );
    console.log(
      `[setup-dev-shell] Registered ${plan.linkPath} (AppUserModel.ID ${plan.aumi}, block ${spliced.replaced ? 'replaced' : 'appended'}).`
    );
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
