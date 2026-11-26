import { spawnSync } from 'node:child_process';
import { chmod, constants, copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

await installGeneratedReceiptHook();

async function installGeneratedReceiptHook() {
  if (process.env.CI) return;
  const custom = spawnSync('git', ['config', '--get', 'core.hooksPath']);
  if (custom.status !== 1) return;
  const hook = spawnSync('git', ['rev-parse', '--git-path', 'hooks/pre-commit'], {
    encoding: 'utf8'
  });
  if (hook.status !== 0) return;
  const destination = resolve(hook.stdout.trim());
  try {
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(
      new URL('./git-hooks/pre-commit', import.meta.url),
      destination,
      constants.COPYFILE_EXCL
    );
    await chmod(destination, 0o755);
  } catch (error) {
    if (error.code !== 'EEXIST')
      console.warn('Could not install the KeeCo generated receipt hook:', error.message);
  }
}
