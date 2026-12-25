import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Toolchain } from '@keeco/plugins/composition/libraries/workspace/shell';

const present = async (path: string) => (existsSync(path) ? realpath(path) : undefined);

async function developer(): Promise<Toolchain | undefined> {
  if (!existsSync('/usr/bin/xcode-select')) return undefined;
  const selected = await promisify(execFile)('/usr/bin/xcode-select', ['-p'], { timeout: 2000 })
    .then(({ stdout }) => present(stdout.trim()))
    .catch(() => undefined);
  if (!selected) return undefined;
  const bundle = selected.match(/^(.*\.app\/Contents)\//)?.[1];
  return {
    kind: 'developer',
    directories: [bundle ?? selected],
    bin: [join(selected, 'usr/bin')],
    env: { DEVELOPER_DIR: selected }
  };
}

async function discover(home: string): Promise<Toolchain[]> {
  const found: (Toolchain | undefined)[] = [await developer()];
  const add = async (
    kind: string,
    marker: string,
    directories: string[],
    bin: string[],
    env: Record<string, string> = {}
  ) => {
    if (!existsSync(marker)) return;
    const resolved = (await Promise.all(directories.map(present))).filter((path): path is string =>
      Boolean(path)
    );
    if (resolved.length) found.push({ kind, directories: resolved, bin, env });
  };
  await add(
    'homebrew',
    '/opt/homebrew/bin/brew',
    ['/opt/homebrew'],
    ['/opt/homebrew/bin', '/opt/homebrew/sbin']
  );
  await add(
    'homebrew',
    '/home/linuxbrew/.linuxbrew/bin/brew',
    ['/home/linuxbrew/.linuxbrew'],
    ['/home/linuxbrew/.linuxbrew/bin', '/home/linuxbrew/.linuxbrew/sbin']
  );
  await add(
    existsSync('/usr/local/Homebrew') ? 'homebrew' : 'local',
    '/usr/local/bin',
    ['/usr/local'],
    ['/usr/local/bin', '/usr/local/sbin']
  );
  const rustup = join(home, '.rustup'),
    cargo = join(home, '.cargo/bin');
  await add('rustup', cargo, existsSync(rustup) ? [rustup, cargo] : [cargo], [cargo], {
    ...(existsSync(rustup) ? { RUSTUP_HOME: rustup } : {})
  });
  await add('go', join(home, 'go/bin'), [join(home, 'go/bin')], [join(home, 'go/bin')]);
  const python = '/Library/Frameworks/Python.framework';
  await add('python', python, [python], [join(python, 'Versions/Current/bin')]);
  const pyenv = join(home, '.pyenv');
  await add('pyenv', pyenv, [pyenv], [join(pyenv, 'shims'), join(pyenv, 'bin')], {
    PYENV_ROOT: pyenv
  });
  const local = join(home, '.local');
  await add(
    'uv',
    join(local, 'bin/uv'),
    [join(local, 'bin'), join(local, 'share/uv')],
    [join(local, 'bin')],
    { UV_PYTHON_INSTALL_DIR: join(local, 'share/uv/python') }
  );
  const java = '/Library/Java/JavaVirtualMachines';
  await add('java', java, [java], []);
  for (const kind of ['bun', 'deno'])
    await add(
      kind,
      join(home, '.' + kind, 'bin'),
      [join(home, '.' + kind, 'bin')],
      [join(home, '.' + kind, 'bin')]
    );
  return found.filter((toolchain): toolchain is Toolchain => Boolean(toolchain));
}

const cached = new Map<string, { at: number; toolchains: Promise<Toolchain[]> }>();

/** Installed toolchains, found again at most once a minute. */
export function installedToolchains(home = homedir()): Promise<Toolchain[]> {
  let entry = cached.get(home);
  if (!entry || Date.now() - entry.at > 60_000) {
    entry = { at: Date.now(), toolchains: discover(home).catch(() => []) };
    cached.set(home, entry);
  }
  return entry.toolchains;
}
