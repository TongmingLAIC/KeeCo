import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// File names are data, never part of the command. Refuse unknown or ambiguous
// localizations instead of invoking the default verb, which could run the file.
const windowsShare = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:KEECO_SHARE_DOCUMENT
$shell = New-Object -ComObject Shell.Application
$folder = $shell.NameSpace([IO.Path]::GetDirectoryName($path))
$file = $folder.ParseName([IO.Path]::GetFileName($path))
if (!$file.IsFileSystem -or $file.IsLink -or $file.Path -ne $path) { exit 1 }
$share = @($file.Verbs() | Where-Object {
  ($_.Name -replace '\(&[a-z]\)|&', '').Trim() -match '^(Share|共享|分享)(\.\.\.|…)?$'
})
if ($share.Count -ne 1) { exit 1 }
if ($env:KEECO_SHARE_ACTION -eq 'show') { $share[0].DoIt() }
`;

export async function systemShare(input: {
  platform: string;
  systemEnvironment(): Record<string, string>;
  sampleFile(): string | undefined;
  hasMailHandler(): boolean;
  showMenu(path: string): Promise<void>;
}): Promise<((path: string) => Promise<void>) | undefined> {
  if (input.platform === 'darwin') return input.showMenu;
  if (input.platform === 'win32') {
    const sample = input.sampleFile();
    if (!sample) return undefined;
    const { SystemRoot, WINDIR, USERPROFILE, TEMP, TMP, PATH } = input.systemEnvironment();
    if (!SystemRoot || !win32.isAbsolute(SystemRoot)) return undefined;
    const program = win32.join(
      SystemRoot,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    const invoke = async (path: string, action: 'probe' | 'show') => {
      await run(program, ['-NoProfile', '-NonInteractive', '-STA', '-Command', windowsShare], {
        env: {
          SystemRoot,
          WINDIR,
          USERPROFILE,
          TEMP,
          TMP,
          PATH,
          KEECO_SHARE_DOCUMENT: path,
          KEECO_SHARE_ACTION: action
        },
        windowsHide: true,
        timeout: action === 'probe' ? 4000 : 30_000,
        maxBuffer: 8192
      });
    };
    await invoke(sample, 'probe');
    return (path) => invoke(path, 'show');
  }
  if (input.platform === 'linux' && input.hasMailHandler()) {
    const mail = '/usr/bin/xdg-email';
    await access(mail, constants.X_OK);
    const { HOME, TMPDIR } = input.systemEnvironment();
    // Only xdg-email needs the current graphical session. Never pass those
    // connections to the managed backend, or its own environment to the mailer.
    const env = {
      HOME,
      TMPDIR,
      PATH: '/usr/bin:/bin',
      LANG: process.env.LANG,
      LC_CTYPE: process.env.LC_CTYPE,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      DISPLAY: process.env.DISPLAY,
      XAUTHORITY: process.env.XAUTHORITY,
      WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      XDG_CURRENT_DESKTOP: process.env.XDG_CURRENT_DESKTOP,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS
    };
    return async (path) => {
      if (!input.hasMailHandler()) throw new Error('mail_unavailable');
      await run(mail, ['--attach', path], {
        env,
        timeout: 30_000,
        maxBuffer: 8192
      });
    };
  }
  return undefined;
}
