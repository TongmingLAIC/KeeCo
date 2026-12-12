import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const run = promisify(execFile);
export const lock = JSON.parse(
  await readFile(new URL('../compiler/upstream.lock.json', import.meta.url))
);
const preparing = new Map();

async function prepare(configuration, root, signal) {
  const env = {
    PATH: configuration.path ?? process.env.PATH,
    HOME: process.env.HOME,
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes'
  };
  const exec = (file, args, cwd) => run(file, args, { env, cwd, signal, timeout: 180000 });
  async function verify(directory) {
    const head = await exec('git', ['rev-parse', 'HEAD'], directory);
    if (head.stdout.trim() !== lock.commit)
      throw Error('Klein requires its upstream checkout at ' + lock.commit);
    const changed = await exec(
      'git',
      ['status', '--porcelain', '--untracked-files=normal'],
      directory
    );
    if (changed.stdout.trim()) throw Error('Klein requires an unmodified upstream checkout');
  }
  await mkdir(dirname(root), { recursive: true });
  try {
    await access(join(root, '.git'));
  } catch {
    const staging = await mkdtemp(join(dirname(root), '.mcpworkflow-'));
    try {
      const url = new URL(lock.repository);
      let checkout = join(staging, 'https');
      try {
        await exec('git', ['clone', '--no-checkout', url.href, checkout], staging);
      } catch {
        signal?.throwIfAborted();
        checkout = join(staging, 'ssh');
        await exec(
          'git',
          [
            'clone',
            '--no-checkout',
            'git@' + url.hostname + ':' + url.pathname.slice(1) + '.git',
            checkout
          ],
          staging
        );
      }
      await exec('git', ['checkout', '--detach', lock.commit], checkout);
      await verify(checkout);
      for (const dir of [checkout, join(checkout, 'compiler/analyzer')])
        await exec('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
      try {
        await rename(checkout, root);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  await verify(root);
  for (const dir of [root, join(root, 'compiler/analyzer')]) {
    try {
      await access(join(dir, 'node_modules/.package-lock.json'));
    } catch {
      await exec('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
    }
  }
  return root;
}

export async function ensureToolchain(configuration, signal) {
  const root = configuration.workflowRoot ?? join(configuration.cacheDirectory, lock.commit);
  let pending = preparing.get(root);
  if (!pending) {
    pending = prepare(configuration, root, signal);
    preparing.set(root, pending);
  }
  try {
    const result = await pending;
    signal?.throwIfAborted();
    return result;
  } finally {
    if (preparing.get(root) === pending) preparing.delete(root);
  }
}

export async function compilerPython(configuration, signal) {
  const env = { PATH: configuration.path ?? process.env.PATH, HOME: process.env.HOME };
  const check = (python) =>
    run(python, ['-c', 'import sys; assert sys.version_info >= (3,11)'], { signal, env });
  if (configuration.python) {
    await check(configuration.python);
    return configuration.python;
  }
  for (const python of ['python3.12', 'python3.11', 'python3.13', 'python3']) {
    try {
      await check(python);
      return python;
    } catch {
      signal?.throwIfAborted();
    }
  }
  const { stdout } = await run(
    'uv',
    ['python', 'find', '--no-project', '--no-python-downloads', '>=3.11'],
    { env, signal }
  );
  await check(stdout.trim());
  return stdout.trim();
}
