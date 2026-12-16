import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function buildSystemCalendar(output, arch = process.arch) {
  return buildDesktopHelper('system-calendar', output, arch);
}

export async function buildDesktopHelper(name, output, arch = process.arch) {
  if (!['system-calendar', 'computer-use'].includes(name))
    throw new Error('Unknown desktop helper');
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(arch))
    throw new Error('Desktop helper requires a macOS build host and arm64/x64 target');
  const root = fileURLToPath(new URL('../../apps/desktop/native/', import.meta.url));
  await mkdir(dirname(output), { recursive: true });
  const result = spawnSync(
    'xcrun',
    [
      'swiftc',
      '-O',
      '-target',
      `${arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macosx13.0`,
      `${root}${name}.swift`,
      '-o',
      output,
      '-Xlinker',
      '-sectcreate',
      '-Xlinker',
      '__TEXT',
      '-Xlinker',
      '__info_plist',
      '-Xlinker',
      `${root}${name}-info.plist`
    ],
    { stdio: 'inherit', shell: false }
  );
  if (result.error || result.status !== 0) throw new Error(`${name} build failed`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('Supply an isolated output executable path');
  await buildDesktopHelper(
    process.argv[4] ?? 'system-calendar',
    resolve(process.argv[2]),
    process.argv[3] ?? process.arch
  );
}
