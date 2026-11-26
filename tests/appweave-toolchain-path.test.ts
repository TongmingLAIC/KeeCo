import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { appweaveToolchainPath } from '../packages/plugins/src/modules/appweave/host/toolchain-path.js';

it('preserves platform PATH entries and the selected Node directory', () => {
  const paths = appweaveToolchainPath().split(delimiter);
  expect(paths).toContain(dirname(process.execPath));
  for (const entry of (process.env.PATH ?? '').split(delimiter).filter(Boolean))
    expect(paths).toContain(entry);
});

it.skipIf(process.platform !== 'win32' || !existsSync('C:/Program Files/Git/cmd/git.exe'))(
  'runs installed Git when the desktop backend only supplies Windows system paths',
  () => {
    const root = process.env.SystemRoot ?? 'C:\\Windows';
    vi.stubEnv('PATH', [join(root, 'System32'), root].join(delimiter));
    try {
      expect(
        execFileSync('git', ['--version'], {
          env: { PATH: appweaveToolchainPath(), SystemRoot: root },
          encoding: 'utf8'
        })
      ).toMatch(/^git version /);
    } finally {
      vi.unstubAllEnvs();
    }
  }
);
