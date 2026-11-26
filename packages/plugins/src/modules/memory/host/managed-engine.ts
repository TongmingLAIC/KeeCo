import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { x as untar } from 'tar';

const run = promisify(execFile);
const hostFiles = new URL('host/', import.meta.resolve('@keeco/plugins/memory/keeco.yaml'));
const archive = fileURLToPath(new URL('linkeemem-37c1197.tar.gz', hostFiles));
const archiveDigest = 'c9f1c63a8631a724393109562afe0b98e1eed054d170b40ef4d7f2e99e670fc1';

// Never execute an endpoint obtained by scanning the machine. The port is reported by our child.
export function createManagedMemoryEngine(root: string, operatorHome: string) {
  let child: ChildProcessWithoutNullStreams | undefined;
  let exited: Promise<void> | undefined;
  let endpoint: { url: string; token: string; owner: string } | undefined;
  let extraction: string | undefined;
  const lifetime = new AbortController();
  async function stop() {
    endpoint = undefined;
    const process = child;
    if (process && exited) {
      process.stdin.end();
      const kill = setTimeout(() => process.kill('SIGKILL'), 4000);
      try {
        await exited;
      } finally {
        clearTimeout(kill);
      }
    }
    if (extraction) {
      await rm(extraction, { recursive: true, force: true });
      extraction = undefined;
    }
  }
  return {
    current: () =>
      child && child.exitCode === null && child.signalCode === null ? endpoint : undefined,
    async start(owner: string) {
      if (
        endpoint?.owner === owner &&
        child &&
        child.exitCode === null &&
        child.signalCode === null
      )
        return endpoint;
      await stop();
      const runtime = join(root, 'runtime', archiveDigest);
      await mkdir(runtime, { recursive: true, mode: 0o700 });
      const data = join(root, 'owners', createHash('sha256').update(owner).digest('hex'));
      await mkdir(data, { recursive: true, mode: 0o700 });
      if (
        createHash('sha256')
          .update(await readFile(archive))
          .digest('hex') !== archiveDigest
      )
        throw new Error('linkeemem_archive_changed');
      extraction = await mkdtemp(join(runtime, 'source-'));
      try {
        await untar({ file: archive, cwd: extraction, strict: true });
        const envDir = join(runtime, 'python');
        const uvName = process.platform === 'win32' ? 'uv.exe' : 'uv';
        const userUv = join(operatorHome, '.local', 'bin', uvName);
        const uv = await access(userUv).then(
          () => userUv,
          () => uvName
        );
        // The desktop backend has a contained HOME. Reuse an installed interpreter
        // read-only, and let uv install into the contained profile if none exists.
        const managedPythons = join(operatorHome, '.local', 'share', 'uv', 'python');
        const pythonVersion = await run(uv, ['python', 'find', '--no-python-downloads', '3.12'], {
          cwd: extraction,
          env: { ...process.env, UV_PYTHON_INSTALL_DIR: managedPythons },
          signal: lifetime.signal,
          timeout: 15000,
          windowsHide: true
        }).then(
          (result) => result.stdout.trim(),
          () => '3.12'
        );
        await run(
          uv,
          ['sync', '--frozen', '--no-dev', '--no-install-project', '--python', pythonVersion],
          {
            cwd: extraction,
            env: { ...process.env, UV_PROJECT_ENVIRONMENT: envDir },
            timeout: 600000,
            signal: lifetime.signal,
            windowsHide: true
          }
        );
        lifetime.signal.throwIfAborted();
        const python = join(
          envDir,
          process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'
        );
        const token = randomBytes(32).toString('base64url');
        const launched = spawn(python, ['-u', fileURLToPath(new URL('serve.py', hostFiles))], {
          cwd: data,
          windowsHide: true,
          stdio: 'pipe',
          env: {
            PATH: process.env.PATH,
            SYSTEMROOT: process.env.SYSTEMROOT,
            HOME: data,
            PYTHONPATH: join(extraction, 'src'),
            PYTHONNOUSERSITE: '1',
            PYTHONDONTWRITEBYTECODE: '1'
          }
        });
        child = launched;
        // Drain upstream logs. Tool arguments, paths or credentials must not reach host logs.
        launched.stderr.resume();
        launched.stdin.on('error', () => {});
        exited = new Promise<void>((resolve) =>
          launched.once('close', () => {
            if (child === launched) {
              child = undefined;
              endpoint = undefined;
            }
            resolve();
          })
        );
        const lines = createInterface({ input: launched.stdout });
        try {
          const port = await new Promise<number>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('linkeemem_start_timeout')), 90000);
            const fail = () => {
              clearTimeout(timer);
              reject(new Error('linkeemem_process_failed'));
            };
            launched.once('error', fail);
            launched.once('close', fail);
            lines.on('line', (line) => {
              const match = /^\{"port":\s*(\d{1,5})\}$/.exec(line);
              if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) return;
              clearTimeout(timer);
              resolve(Number(match[1]));
            });
            launched.stdin.write(JSON.stringify({ token }) + '\n');
          });
          endpoint = { owner, token, url: 'http://127.0.0.1:' + port + '/mcp' };
          return endpoint;
        } finally {
          lines.close();
          launched.stdout.resume();
        }
      } catch (error) {
        await stop();
        throw error;
      }
    },
    stop,
    async close() {
      lifetime.abort();
      await stop();
    }
  };
}
