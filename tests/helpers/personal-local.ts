/**
 * Isolated fixtures for personal-local (desktop host) tests.
 *
 * Everything lives under a fresh OS-temp directory: data root, test vault,
 * host-control socket and nonce, backend logs. Nothing reads or writes
 * `~/.keeco`, the shared `keeco` PostgreSQL schema, the daily services on
 * 8080/4310/5173, or real credentials.
 *
 * The test vault is a **simulated OS keychain namespace** (0600 files under
 * `<root>/vault-test`, prefixed `test-vault:`), not a fallback used by the
 * product: production only accepts Electron `safeStorage`.
 */

import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ControlVaultPort, ControlVaultStatus } from '../../apps/desktop/src/control-core.js';
import { HostControlServer } from '../../apps/desktop/src/host-control.js';
import type { ControlHostInfo } from '../../apps/desktop/src/protocol.js';

export interface PersonalLocalRoot {
  root: string;
  data: string;
  artifacts: string;
  work: string;
  cache: string;
  backups: string;
  logs: string;
  run: string;
  vault: string;
  tmp: string;
  socketPath: string;
  noncePath: string;
  cleanup: () => Promise<void>;
}

const TEST_VAULT_PREFIX = 'test-vault:';

export async function createPersonalLocalRoot(
  prefix = 'keeco-local-test-'
): Promise<PersonalLocalRoot> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const layout: PersonalLocalRoot = {
    root,
    data: join(root, 'data'),
    artifacts: join(root, 'artifacts'),
    work: join(root, 'work'),
    cache: join(root, 'cache'),
    backups: join(root, 'backups'),
    logs: join(root, 'logs'),
    run: join(root, 'run'),
    vault: join(root, 'vault-test'),
    tmp: join(root, 'tmp'),
    socketPath: join(root, 'run', 'host-control.sock'),
    noncePath: join(root, 'run', 'host-control.nonce'),
    cleanup: async () => {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  };
  for (const directory of [
    layout.root,
    layout.data,
    layout.artifacts,
    layout.work,
    layout.cache,
    layout.backups,
    layout.logs,
    layout.run,
    layout.vault,
    layout.tmp
  ]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700).catch(() => undefined);
  }
  return layout;
}

/** Simulated keychain namespace; never used by product code paths. */
export class TestKeyVault implements ControlVaultPort {
  private readonly directory: string;
  private readonly available: boolean;

  constructor(directory: string, available = true) {
    this.directory = directory;
    this.available = available;
  }

  async status(): Promise<ControlVaultStatus> {
    if (!this.available) {
      return {
        state: 'unavailable',
        backend: 'os-keychain',
        keyCount: 0,
        reason: 'os_keychain_unavailable'
      };
    }
    const keyIds = await this.list();
    return { state: 'available', backend: 'os-keychain', keyCount: keyIds.length, reason: null };
  }

  async list(): Promise<string[]> {
    const entries = await readdir(this.directory).catch(() => []);
    return entries
      .filter((name) => /^[a-z0-9][a-z0-9._-]{0,63}\.bin$/u.test(name))
      .map((name) => name.slice(0, -'.bin'.length))
      .sort();
  }

  async get(keyId: string, createIfMissing = false): Promise<string> {
    this.assertAvailable();
    const text = await readFile(this.pathFor(keyId), 'utf8').catch(() => null);
    if (text === null && createIfMissing) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(
          this.pathFor(keyId),
          TEST_VAULT_PREFIX + randomBytes(32).toString('base64'),
          { flag: 'wx', mode: 0o600 }
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      return this.get(keyId);
    }
    if (text === null || !text.startsWith(TEST_VAULT_PREFIX)) {
      const error = new Error('host_key_not_found');
      (error as Error & { code: string }).code = 'host_key_not_found';
      throw error;
    }
    return text.slice(TEST_VAULT_PREFIX.length);
  }

  async put(keyId: string, masterKey: string): Promise<void> {
    this.assertAvailable();
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFile(this.pathFor(keyId), `${TEST_VAULT_PREFIX}${masterKey}`, { mode: 0o600 });
    await chmod(this.pathFor(keyId), 0o600).catch(() => undefined);
  }

  async remove(keyId: string): Promise<void> {
    await rm(this.pathFor(keyId), { force: true });
  }

  private pathFor(keyId: string): string {
    return join(this.directory, `${keyId}.bin`);
  }

  private assertAvailable(): void {
    if (!this.available) {
      const error = new Error('host_key_unavailable');
      (error as Error & { code: string }).code = 'host_key_unavailable';
      throw error;
    }
  }
}

export interface HostControlFixture {
  server: HostControlServer;
  vault: TestKeyVault;
  nonce: () => Promise<string>;
  close: () => Promise<void>;
}

/** Real host-control server, in-process, with an injected test vault. */
export async function startHostControlFixture(
  layout: PersonalLocalRoot,
  options?: { available?: boolean; log?: (event: string, detail?: string) => void }
): Promise<HostControlFixture> {
  const vault = new TestKeyVault(layout.vault, options?.available ?? true);
  const hostInfo: ControlHostInfo = {
    appVersion: '0.0.0-test',
    platform: process.platform,
    arch: process.arch,
    packaged: false,
    protocol: 1
  };
  const server = await HostControlServer.start({
    socketPath: layout.socketPath,
    noncePath: layout.noncePath,
    vault,
    files: { resolve: () => null },
    hostInfo,
    platform: process.platform,
    log: options?.log ?? (() => undefined)
  });
  return {
    server,
    vault,
    nonce: async () => (await readFile(layout.noncePath, 'utf8')).trim(),
    close: async () => server.close()
  };
}

export interface FixtureBackendOptions {
  root: string;
  port: number;
  /** Exit after N ms (crash-loop tests); 0 = never. */
  exitAfterMs?: number;
  /** Ignore SIGTERM (drain-timeout tests). */
  ignoreSigterm?: boolean;
  /** Standard parent IPC lifecycle, exercised without a Windows kernel. */
  parentDisconnect?: 'close' | 'ignore';
  /** Exit code used by exitAfterMs. */
  exitCode?: number;
}

/**
 * Writes a tiny managed-backend stand-in that serves `/health/ready`.
 * It is a process fixture only — it never claims to be API business code.
 */
export async function createFixtureBackend(
  options: FixtureBackendOptions
): Promise<{ entry: string; directory: string }> {
  const directory = join(options.root, 'fixture');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const entry = join(directory, 'backend.mjs');
  const source = `import { createServer } from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--fixture-port') + 1]);
const exitAfterMs = ${options.exitAfterMs ?? 0};
const ignoreSigterm = ${options.ignoreSigterm === true};
const parentDisconnect = ${JSON.stringify(options.parentDisconnect ?? null)};
const exitCode = ${options.exitCode ?? 0};
const server = createServer((request, response) => {
  if (request.url === '/health/ready') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ready: true, database: 'fixture' }));
    return;
  }
  response.writeHead(404, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
});
server.listen(port, '127.0.0.1', () => {
  process.stdout.write('fixture-ready\\n');
});
if (exitAfterMs > 0) {
  setTimeout(() => process.exit(exitCode), exitAfterMs).unref();
}
if (!ignoreSigterm) {
  process.on('SIGTERM', () => {
    server.close(() => process.exit(0));
  });
} else {
  process.on('SIGTERM', () => {});
}
if (parentDisconnect) process.on('disconnect', () => {
  if (parentDisconnect === 'close') {
    setTimeout(() => server.close(() => {
      process.stdout.write('fixture-parent-drained\\n');
      process.exit(0);
    }), 25);
  }
});
`;
  await writeFile(entry, source, { mode: 0o600 });
  return { entry, directory };
}

export function randomMasterKey(): string {
  return randomBytes(32).toString('base64');
}

export async function waitFor<T>(
  probe: () => Promise<T | null>,
  timeoutMs = 10_000,
  intervalMs = 50
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitFor timed out${last === null ? '' : `: ${String(last)}`}`);
}
