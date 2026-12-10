/**
 * Desktop host contracts under plain Node (no Electron).
 *
 * These tests exercise the real host-control listener, the real key vault
 * logic with an injected `safeStorage` stand-in, the managed-backend
 * supervisor with a fixture child process, and the config bootstrap. They run
 * with an isolated temp data root and never touch `~/.keeco`, the shared
 * database, or the daily services.
 *
 * Development rule: prepared only; executed in the A05 isolated verification
 * batch after A01's written gate.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { chmod, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { resolvePersonalDataRoot } from '@keeco/storage/local';
import {
  HostControlSession,
  isMasterKey,
  type ControlFileSelectionPort,
  type ControlVaultPort,
  type ControlVaultStatus
} from '../apps/desktop/src/control-core.js';
import { OsKeyVault, type SafeStorageLike } from '../apps/desktop/src/vault.js';
import {
  DesktopBootstrapError,
  allocateLoopbackPort,
  desktopLayout,
  parseDesktopArgs,
  prepareDesktopConfig,
  readDesktopSettings,
  resolveDataRoot,
  summarizeDesktopConfig,
  writeDesktopSettings
} from '../apps/desktop/src/config-bootstrap.js';
import {
  BackendSupervisor,
  buildBackendEnvironment,
  installedBrowserEnvironment,
  probeReadiness
} from '../apps/desktop/src/backend-supervisor.js';
import {
  HostKeyProvider,
  SocketHostControlTransport,
  isCanonicalMasterKey,
  loadSecretsOptionsFromHostControl,
  parseHostControlOptions
} from '../apps/api/src/host-key-provider.js';
import {
  createFixtureBackend,
  createPersonalLocalRoot,
  startHostControlFixture,
  waitFor,
  type PersonalLocalRoot
} from './helpers/personal-local.js';

const NONCE = 'a'.repeat(64);
const MASTER = randomBytes(32).toString('base64');

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup?.();
  }
});

function classVault(overrides: Partial<ControlVaultPort> = {}): ControlVaultPort {
  return {
    status: async (): Promise<ControlVaultStatus> => ({
      state: 'available',
      backend: 'os-keychain',
      keyCount: 1,
      reason: null
    }),
    list: async () => ['master'],
    get: async () => MASTER,
    put: async () => undefined,
    remove: async () => undefined,
    ...overrides
  };
}

function fileSelections(resolve: ControlFileSelectionPort['resolve']): ControlFileSelectionPort {
  return { resolve };
}

function session(
  vault: ControlVaultPort = classVault(),
  files = fileSelections(() => null)
): HostControlSession {
  return new HostControlSession({
    nonce: NONCE,
    vault,
    files,
    hostInfo: {
      appVersion: 'test',
      platform: 'darwin',
      arch: 'arm64',
      packaged: false,
      protocol: 1
    }
  });
}

function hello(id = 'h1', nonce = NONCE): string {
  return `${JSON.stringify({ v: 1, id, op: 'hello', nonce })}\n`;
}

/* -------------------------------------------------------------------------- */
/* Control session                                                             */
/* -------------------------------------------------------------------------- */

describe('host control session', () => {
  it('requires the hello handshake before any operation', async () => {
    const outcome = await session().handleLine(
      `${JSON.stringify({ v: 1, id: 'r1', op: 'vault.status' })}\n`
    );
    assert.equal(outcome.close, true);
    const reply = JSON.parse(outcome.reply ?? '{}');
    assert.equal(reply.error.code, 'control_handshake_required');
  });

  it('rejects a wrong nonce and closes the connection', async () => {
    const outcome = await session().handleLine(hello('h1', 'b'.repeat(64)));
    assert.equal(outcome.close, true);
    const reply = JSON.parse(outcome.reply ?? '{}');
    assert.equal(reply.error.code, 'control_handshake_failed');
  });

  it('answers hello once and refuses a duplicate', async () => {
    const control = session();
    const first = await control.handleLine(hello('h1'));
    const reply = JSON.parse(first.reply ?? '{}');
    assert.equal(reply.ok, true);
    assert.equal(reply.result.protocol, 1);
    assert.equal(first.close, false);
    const duplicate = await control.handleLine(hello('h2'));
    assert.equal(JSON.parse(duplicate.reply ?? '{}').error.code, 'control_handshake_duplicate');
    assert.equal(duplicate.close, false);
  });

  it('closes after three malformed lines', async () => {
    const control = session();
    await control.handleLine(hello());
    const bad = `${JSON.stringify({ v: 1, id: 'x', op: 'nope' })}\n`;
    assert.equal((await control.handleLine(bad)).close, false);
    assert.equal((await control.handleLine(bad)).close, false);
    const last = await control.handleLine(bad);
    assert.equal(last.close, true);
    assert.equal(JSON.parse(last.reply ?? '{}').error.code, 'control_op_unknown');
  });

  it('enforces key ids and canonical key material', async () => {
    const control = session();
    await control.handleLine(hello());
    const badId = await control.handleLine(
      `${JSON.stringify({ v: 1, id: 'r1', op: 'vault.get', keyId: 'Master Key' })}\n`
    );
    assert.equal(JSON.parse(badId.reply ?? '{}').error.code, 'host_key_id_invalid');
    const badMaterial = await control.handleLine(
      `${JSON.stringify({ v: 1, id: 'r2', op: 'vault.put', keyId: 'master', masterKey: 'not-base64' })}\n`
    );
    assert.equal(JSON.parse(badMaterial.reply ?? '{}').error.code, 'host_key_invalid_material');
  });

  it('serves vault status/list/get/put/remove', async () => {
    const stored: string[] = [];
    const control = session(
      classVault({
        list: async () => stored.slice(),
        put: async (keyId) => {
          stored.push(keyId);
        },
        remove: async (keyId) => {
          const index = stored.indexOf(keyId);
          if (index >= 0) stored.splice(index, 1);
        }
      })
    );
    await control.handleLine(hello());
    const put = await control.handleLine(
      `${JSON.stringify({ v: 1, id: 'p', op: 'vault.put', keyId: 'ring.2', masterKey: MASTER })}\n`
    );
    assert.equal(JSON.parse(put.reply ?? '{}').ok, true);
    assert.deepEqual(stored, ['ring.2']);
    const get = await control.handleLine(
      `${JSON.stringify({ v: 1, id: 'g', op: 'vault.get', keyId: 'master' })}\n`
    );
    assert.equal(JSON.parse(get.reply ?? '{}').result.masterKey, MASTER);
    const remove = await control.handleLine(
      `${JSON.stringify({ v: 1, id: 'd', op: 'vault.remove', keyId: 'ring.2' })}\n`
    );
    assert.equal(JSON.parse(remove.reply ?? '{}').ok, true);
    assert.deepEqual(stored, []);
  });

  it('passes file tokens to the selection port', async () => {
    let calls = 0;
    const control = session(
      classVault(),
      fileSelections((token) => {
        calls += 1;
        return token === 'fsel_abc' ? { path: '/tmp/picked.pdf', name: 'picked.pdf' } : null;
      })
    );
    await control.handleLine(hello());
    const first = await control.handleLine(
      `${JSON.stringify({ v: 1, id: 'f1', op: 'file.resolve', token: 'fsel_abc' })}\n`
    );
    assert.equal(JSON.parse(first.reply ?? '{}').result.name, 'picked.pdf');
    const second = await control.handleLine(
      `${JSON.stringify({ v: 1, id: 'f2', op: 'file.resolve', token: 'fsel_abc' })}\n`
    );
    // The port is responsible for one-time semantics; the session itself must
    // not cache or widen a token it was told to resolve.
    assert.equal(calls, 2);
    assert.equal(JSON.parse(second.reply ?? '{}').result.name, 'picked.pdf');
  });

  it('rejects oversized lines without parsing them', async () => {
    const control = session();
    await control.handleLine(hello());
    const huge = `${JSON.stringify({ v: 1, id: 'big', op: 'vault.get', keyId: 'master', pad: 'x'.repeat(70 * 1024) })}\n`;
    const outcome = await control.handleLine(huge);
    assert.equal(outcome.close, true);
    assert.equal(JSON.parse(outcome.reply ?? '{}').error.code, 'control_line_too_large');
  });
});

/* -------------------------------------------------------------------------- */
/* Listener + backend transport                                                */
/* -------------------------------------------------------------------------- */

describe('host control listener over a unix socket', () => {
  it('writes a 0600 nonce, a 0600 socket, and serves the key provider', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const fixture = await startHostControlFixture(layout);
    cleanups.push(fixture.close);

    const nonceInfo = await stat(layout.noncePath);
    assert.equal(nonceInfo.mode & 0o077, 0, 'nonce must be owner-only');
    if (process.platform !== 'win32') {
      const socketInfo = await stat(layout.socketPath);
      assert.equal(socketInfo.mode & 0o077, 0, 'socket must be owner-only');
    }
    const nonce = await fixture.nonce();
    assert.match(nonce, /^[0-9a-f]{64}$/u);

    const first = new HostKeyProvider({
      transport: new SocketHostControlTransport({
        socketPath: layout.socketPath,
        handshakePath: layout.noncePath
      })
    });
    const key = await first.resolveMasterKey();
    assert.equal(isCanonicalMasterKey(key), true);
    assert.equal(await fixture.vault.get('master'), key);
    await first.close();

    const second = new HostKeyProvider({
      transport: new SocketHostControlTransport({
        socketPath: layout.socketPath,
        handshakePath: layout.noncePath
      })
    });
    try {
      assert.equal(await second.resolveMasterKey(), key);
      const ring = await second.resolveKeyRing();
      assert.deepEqual(ring.previousMasterKeys, []);
    } finally {
      await second.close();
    }
  });

  it('enumerates retired key ids newest-first for the rotation window', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const fixture = await startHostControlFixture(layout);
    cleanups.push(fixture.close);
    const provider = new HostKeyProvider({
      transport: new SocketHostControlTransport({
        socketPath: layout.socketPath,
        handshakePath: layout.noncePath
      })
    });
    try {
      const active = await provider.current();
      assert.equal(active.keyId, 'master');
      const newer = new Uint8Array(randomBytes(32));
      const older = new Uint8Array(randomBytes(32));
      await provider.rotate?.({ keyId: 'master.v1', key: older });
      await provider.rotate?.({ keyId: 'master.v2', key: newer });
      // The active id is excluded; the rest follow resolveKeyRing's order.
      assert.deepEqual(await provider.retiredKeyIds?.(), ['master.v2', 'master.v1']);
      const retired = await provider.historical('master.v2');
      assert.equal(retired?.keyId, 'master.v2');
      assert.deepEqual(retired?.key, newer);
    } finally {
      await provider.close();
    }
  });

  it('fails closed on a tampered nonce', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const fixture = await startHostControlFixture(layout);
    cleanups.push(fixture.close);
    const transport = new SocketHostControlTransport({
      socketPath: layout.socketPath,
      handshakePath: layout.noncePath,
      nonceReader: async () => '0'.repeat(64)
    });
    await assert.rejects(
      () => transport.request('vault.status', {}, 5_000),
      (error: { code?: string }) => error.code === 'host_control_handshake_failed'
    );
    await transport.close();
  });

  it('maps an unavailable keychain to host_key_unavailable', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const fixture = await startHostControlFixture(layout, { available: false });
    cleanups.push(fixture.close);
    const provider = new HostKeyProvider({
      transport: new SocketHostControlTransport({
        socketPath: layout.socketPath,
        handshakePath: layout.noncePath
      })
    });
    await assert.rejects(
      () => provider.resolveMasterKey(),
      (error: { code?: string }) => error.code === 'host_key_unavailable'
    );
    await provider.close();
  });

  it('reports a missing host as unavailable, never a dev key', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const provider = new HostKeyProvider({
      transport: new SocketHostControlTransport({
        socketPath: join(layout.root, 'run', 'missing.sock'),
        handshakePath: layout.noncePath
      })
    });
    await assert.rejects(
      () => provider.resolveMasterKey(),
      (error: { code?: string }) => error.code === 'host_control_handshake_unavailable'
    );
    await provider.close();
  });

  it('refuses a host that answers a different control protocol', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const nonce = randomBytes(16).toString('hex');
    await writeFile(layout.noncePath, `${nonce}\n`, { mode: 0o600 });
    const server = createServer((socket) => {
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += String(chunk);
        const newline = buffer.indexOf('\n');
        if (newline === -1) return;
        const request = JSON.parse(buffer.slice(0, newline)) as { id: string };
        socket.write(
          `${JSON.stringify({ v: 1, id: request.id, ok: true, result: { protocol: 2 } })}\n`
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(layout.socketPath, () => resolve());
    });
    cleanups.push(async () => new Promise<void>((resolve) => server.close(() => resolve())));
    const provider = new HostKeyProvider({
      transport: new SocketHostControlTransport({
        socketPath: layout.socketPath,
        handshakePath: layout.noncePath
      })
    });
    try {
      await assert.rejects(
        () => provider.resolveMasterKey(),
        (error: { code?: string }) => error.code === 'host_control_protocol_error'
      );
    } finally {
      await provider.close();
    }
  });

  it('parses argv flags and refuses partial host-control options', () => {
    assert.deepEqual(parseHostControlOptions(['--config', 'x.yaml']), null);
    assert.deepEqual(
      parseHostControlOptions([
        '--host-control',
        '/tmp/a.sock',
        '--host-control-handshake=/tmp/a.nonce'
      ]),
      { socketPath: '/tmp/a.sock', handshakePath: '/tmp/a.nonce' }
    );
    expect(() => parseHostControlOptions(['--host-control', '/tmp/a.sock'])).toThrowError(/both/i);
  });

  it('loads the key ring through the convenience entry point', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const fixture = await startHostControlFixture(layout);
    cleanups.push(fixture.close);
    const ring = await loadSecretsOptionsFromHostControl([
      '--host-control',
      layout.socketPath,
      '--host-control-handshake',
      layout.noncePath
    ]);
    assert.ok(ring !== null);
    assert.equal(isCanonicalMasterKey(ring.masterKey), true);
    assert.deepEqual(ring.previousMasterKeys, []);
  });

  it('derives previous keys from the vault ring', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const fixture = await startHostControlFixture(layout);
    cleanups.push(fixture.close);
    const previous = randomBytes(32).toString('base64');
    await fixture.vault.put('master_2', previous);
    const provider = new HostKeyProvider({
      transport: new SocketHostControlTransport({
        socketPath: layout.socketPath,
        handshakePath: layout.noncePath
      })
    });
    try {
      const ring = await provider.resolveKeyRing();
      assert.deepEqual(ring.previousMasterKeys, [previous]);
    } finally {
      await provider.close();
    }
  });

  it('implements the frozen HostMasterKeyProvider port without inventing state', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const fixture = await startHostControlFixture(layout);
    cleanups.push(fixture.close);
    const provider = new HostKeyProvider({
      transport: new SocketHostControlTransport({
        socketPath: layout.socketPath,
        handshakePath: layout.noncePath
      })
    });
    try {
      assert.equal(await provider.state(), 'missing');
      assert.equal(await provider.historical('absent'), null);
      const material = await provider.current();
      assert.deepEqual(Object.keys(material).sort(), ['key', 'keyId']);
      assert.equal(material.keyId, 'master');
      assert.equal(material.key.length, 32);
      assert.equal(Buffer.from(material.key).toString('base64'), await fixture.vault.get('master'));
      assert.equal(await provider.state(), 'available');
      const historical = await provider.historical('master');
      assert.equal(
        Buffer.from(historical?.key ?? new Uint8Array()).toString('base64'),
        Buffer.from(material.key).toString('base64')
      );

      const next = { keyId: 'master_2', key: new Uint8Array(randomBytes(32)) };
      await provider.rotate(next);
      assert.equal(await provider.state(), 'available');
      const stored = await provider.historical('master_2');
      assert.equal(stored?.keyId, 'master_2');
      assert.equal(
        Buffer.from(stored?.key ?? new Uint8Array()).toString('base64'),
        Buffer.from(next.key).toString('base64')
      );
      await assert.rejects(
        () => provider.rotate({ keyId: 'master_3', key: new Uint8Array(16) }),
        /32 bytes/u
      );
    } finally {
      await provider.close();
    }
  });

  it('reports an unusable keychain as unsupported on the neutral port', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const fixture = await startHostControlFixture(layout, { available: false });
    cleanups.push(fixture.close);
    const provider = new HostKeyProvider({
      transport: new SocketHostControlTransport({
        socketPath: layout.socketPath,
        handshakePath: layout.noncePath
      })
    });
    try {
      assert.equal(await provider.state(), 'unsupported');
      await assert.rejects(
        () => provider.current(),
        (error: { code?: string }) => error.code === 'host_key_unavailable'
      );
    } finally {
      await provider.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* OS key vault with an injected safeStorage                                   */
/* -------------------------------------------------------------------------- */

function xorStorage(options?: { available?: boolean; linuxBackend?: string }): SafeStorageLike {
  const linuxBackend = options?.linuxBackend;
  return {
    isEncryptionAvailable: () => options?.available ?? true,
    ...(linuxBackend === undefined ? {} : { getSelectedStorageBackend: () => linuxBackend }),
    encryptString: (plainText: string) => {
      const buffer = Buffer.from(plainText, 'utf8').map((byte) => byte ^ 0x5a);
      return Buffer.concat([Buffer.from('ENC1'), buffer]);
    },
    decryptString: (encrypted: Buffer) => {
      assert.equal(encrypted.subarray(0, 4).toString('utf8'), 'ENC1');
      return Buffer.from(encrypted.subarray(4).map((byte) => byte ^ 0x5a)).toString('utf8');
    }
  };
}

describe('OS key vault', () => {
  it('stores ciphertext only and roundtrips the key', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const vault = new OsKeyVault({
      directory: layout.vault,
      safeStorage: xorStorage(),
      platform: 'darwin'
    });
    await vault.put('master', MASTER);
    assert.equal(await vault.get('master'), MASTER);
    assert.deepEqual(await vault.list(), ['master']);
    const status = await vault.status();
    assert.equal(status.state, 'available');
    assert.equal(status.keyCount, 1);
    const raw = await readFile(join(layout.vault, 'master.key'), 'utf8');
    assert.equal(raw.includes(MASTER), false, 'the key must never be stored in plaintext');
    assert.equal((await stat(join(layout.vault, 'master.key'))).mode & 0o077, 0);
    await vault.remove('master');
    assert.deepEqual(await vault.list(), []);
  });

  it('fails closed when encryption is unavailable', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const vault = new OsKeyVault({
      directory: layout.vault,
      safeStorage: xorStorage({ available: false }),
      platform: 'linux'
    });
    const status = await vault.status();
    assert.equal(status.state, 'unavailable');
    assert.equal(status.reason, 'os_keychain_unavailable');
    await assert.rejects(() => vault.get('master'), /unavailable/i);
  });

  it('refuses Linux basic_text as an insecure backend', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const vault = new OsKeyVault({
      directory: layout.vault,
      safeStorage: xorStorage({ linuxBackend: 'basic_text' }),
      platform: 'linux'
    });
    const status = await vault.status();
    assert.equal(status.state, 'unavailable');
    assert.equal(status.reason, 'os_keychain_insecure_backend');
    await assert.rejects(() => vault.put('master', MASTER), /unavailable/i);
  });

  it('reports a missing entry with a stable code', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const vault = new OsKeyVault({
      directory: layout.vault,
      safeStorage: xorStorage(),
      platform: 'darwin'
    });
    await assert.rejects(
      () => vault.get('master'),
      (error: { code?: string }) => error.code === 'host_key_not_found'
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Config bootstrap                                                            */
/* -------------------------------------------------------------------------- */

const TEMPLATE = `server:
  host: 127.0.0.1
  port: {{port}}
identity:
  mode: local-default
  localOrigin: 'http://127.0.0.1:{{port}}'
`;

describe('desktop config bootstrap', () => {
  it('parses owned flags and ignores Electron argv', () => {
    const parsed = parseDesktopArgs([
      '--data-root',
      '/tmp/keeco',
      '--backend-entry=/tmp/index.js',
      '--startup-timeout-ms',
      '15000',
      '--drain-timeout-ms=4000',
      '--no-tray',
      '--acceptance',
      '--some-electron-flag'
    ]);
    assert.equal(parsed.dataRoot, '/tmp/keeco');
    assert.equal(parsed.backendEntry, '/tmp/index.js');
    assert.equal(parsed.startupTimeoutMs, 15000);
    assert.equal(parsed.drainTimeoutMs, 4000);
    assert.equal(parsed.noTray, true);
    assert.equal(parsed.acceptance, true);
  });

  it('requires an absolute data root', () => {
    expect(() =>
      resolveDataRoot({
        argvValue: 'relative/root',
        settingsValue: null,
        defaultRoot: '/home/u/.keeco'
      })
    ).toThrowError(DesktopBootstrapError);
    assert.deepEqual(
      resolveDataRoot({
        argvValue: null,
        settingsValue: '/chosen/root',
        defaultRoot: '/home/u/.keeco'
      }),
      { path: '/chosen/root', custom: true }
    );
  });

  it('builds the layout with a pipe on Windows and a short socket fallback', () => {
    const windows = desktopLayout('C:\\Users\\u\\.keeco', 'win32', 'C:\\Temp');
    assert.match(windows.socketPath, /^\\\\\.\\pipe\\keeco-desktop-[0-9a-f]{16}$/u);
    const deep = `/tmp/${'nested/'.repeat(30)}root`;
    const fallback = desktopLayout(deep, 'darwin', '/tmp');
    assert.notEqual(fallback.socketPath, join(deep, 'run', 'host-control.sock'));
    assert.equal(Buffer.byteLength(fallback.socketPath, 'utf8') <= 100, true);
  });

  it('keeps its layout aligned with the personal data-root contract', () => {
    const root = join(tmpdir(), 'keeco-layout-alignment');
    const personal = resolvePersonalDataRoot(root);
    const layout = desktopLayout(root, process.platform, tmpdir());
    assert.equal(layout.root, personal.root);
    assert.equal(layout.data, join(root, 'data'));
    assert.equal(layout.artifacts, personal.artifactsDir);
    assert.equal(layout.work, personal.workDir);
    assert.equal(layout.cache, personal.cacheDir);
    assert.equal(layout.backups, personal.backupsDir);
    assert.equal(layout.logs, personal.logsDir);
  });

  it('validates the generated config shape and origin match', () => {
    assert.deepEqual(summarizeDesktopConfig(TEMPLATE.replaceAll('{{port}}', '4399')), {
      host: '127.0.0.1',
      port: 4399,
      localOrigin: 'http://127.0.0.1:4399'
    });
    expect(() =>
      summarizeDesktopConfig(
        'server:\n  host: 127.0.0.1\n  port: 4399\nidentity:\n  localOrigin: http://127.0.0.1:4400\n'
      )
    ).toThrowError(/localOrigin/u);
    expect(() =>
      summarizeDesktopConfig(
        'server:\n  host: 0.0.0.0\n  port: 1\nidentity:\n  localOrigin: http://127.0.0.1:1\n'
      )
    ).toThrowError(/127\.0\.0\.1/u);
  });

  it('creates the config once and reuses it afterwards', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const directories = desktopLayout(layout.root, process.platform, tmpdir());
    const created = await prepareDesktopConfig({
      layout: directories,
      templateText: TEMPLATE,
      platform: process.platform
    });
    assert.equal(created.created, true);
    assert.equal(created.origin, `http://127.0.0.1:${created.port}`);
    const text = await readFile(created.configPath, 'utf8');
    assert.equal(text.includes('{{port}}'), false);
    assert.equal((await stat(created.configPath)).mode & 0o077, 0);
    const reused = await prepareDesktopConfig({
      layout: directories,
      templateText: TEMPLATE,
      platform: process.platform
    });
    assert.equal(reused.created, false);
    assert.equal(reused.port, created.port);
  });

  it('roundtrips the settings file and ignores malformed content', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const path = join(layout.root, 'settings.json');
    await writeDesktopSettings(path, { v: 1, dataRoot: '/tmp/other-root' }, process.platform);
    assert.deepEqual(await readDesktopSettings(path), { v: 1, dataRoot: '/tmp/other-root' });
    await chmod(path, 0o600);
    await writeFile(path, '{broken', { mode: 0o600 });
    assert.deepEqual(await readDesktopSettings(path), { v: 1, dataRoot: null });
  });
});

/* -------------------------------------------------------------------------- */
/* Managed backend supervisor                                                  */
/* -------------------------------------------------------------------------- */

async function supervisorFor(
  layout: PersonalLocalRoot,
  entry: string,
  port: number,
  overrides: { nodeBinary?: string; platform?: NodeJS.Platform; drainTimeoutMs?: number } = {}
): Promise<BackendSupervisor> {
  const systemRoot = process.platform === 'win32' ? process.env.SystemRoot : undefined;
  return new BackendSupervisor({
    nodeBinary: overrides.nodeBinary ?? process.execPath,
    ...(overrides.platform ? { platform: overrides.platform } : {}),
    entry,
    args: ['--fixture-port', String(port)],
    cwd: layout.root,
    env: buildBackendEnvironment({
      platform: process.platform,
      ...(systemRoot !== undefined ? { systemRoot } : {}),
      homeDir: layout.data,
      tmpDir: layout.tmp
    }),
    port,
    logFile: join(layout.logs, 'backend.log'),
    startupTimeoutMs: 10_000,
    drainTimeoutMs: overrides.drainTimeoutMs ?? 5_000,
    maxRestarts: 3
  });
}

async function freePort(): Promise<number> {
  return allocateLoopbackPort();
}

describe('managed backend supervisor', () => {
  it.each(['close', 'ignore'] as const)(
    'uses parent IPC for Windows drain and reports its actual outcome (%s)',
    async (parentDisconnect) => {
      const layout = await createPersonalLocalRoot();
      cleanups.push(layout.cleanup);
      const port = await freePort();
      const backend = await createFixtureBackend({
        root: layout.root,
        port,
        parentDisconnect,
        ignoreSigterm: true
      });
      const supervisor = await supervisorFor(layout, backend.entry, port, {
        platform: 'win32',
        drainTimeoutMs: parentDisconnect === 'close' ? 2000 : 150
      });
      cleanups.push(() => {
        supervisor.kill();
      });
      await supervisor.start();
      const report = await supervisor.drain();
      expect(
        report.clean,
        JSON.stringify({ report, log: await readFile(join(layout.logs, 'backend.log'), 'utf8') })
      ).toBe(parentDisconnect === 'close');
      if (parentDisconnect === 'close') {
        expect(report).toMatchObject({ code: 0, signal: null });
        expect(await readFile(join(layout.logs, 'backend.log'), 'utf8')).toContain(
          'fixture-parent-drained'
        );
      } else expect(report).toMatchObject({ code: null, signal: 'SIGKILL' });
      expect((await probeReadiness(port, 500)).ready).toBe(false);
    }
  );

  it('builds a scrubbed environment and rejects risky overrides', () => {
    const environment = buildBackendEnvironment({
      platform: 'darwin',
      homeDir: '/tmp/home',
      tmpDir: '/tmp/tmp',
      extra: { NODE_OPTIONS: '--inspect', NODE_PATH: '/evil', FOO: 'bar' }
    });
    assert.equal(environment['NODE_OPTIONS'], undefined);
    assert.equal(environment['NODE_PATH'], undefined);
    assert.equal(environment['FOO'], 'bar');
    assert.equal(environment['HOME'], '/tmp/home');
  });

  it.skipIf(!existsSync(chromium.executablePath()))(
    'locates the installed Chromium from a backend with its own HOME',
    async () => {
      const layout = await createPersonalLocalRoot();
      cleanups.push(layout.cleanup);
      const env = buildBackendEnvironment({
        platform: process.platform,
        homeDir: layout.root,
        tmpDir: layout.root,
        extra: installedBrowserEnvironment(resolve('apps/api/dist/local-entry.js'))
      });
      const path = execFileSync(
        process.execPath,
        ['-p', "require('playwright').chromium.executablePath()"],
        { env, encoding: 'utf8' }
      ).trim();
      expect(path).toBe(chromium.executablePath());
      expect(env.HOME).toBe(layout.root);
    }
  );

  it('starts the fixture backend, becomes ready, and drains cleanly', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const port = await freePort();
    const backend = await createFixtureBackend({
      root: layout.root,
      port,
      parentDisconnect: 'close'
    });
    const supervisor = await supervisorFor(layout, backend.entry, port);
    cleanups.push(() => supervisor.drain().then(() => undefined));
    await supervisor.start();
    assert.equal(supervisor.snapshot().phase, 'ready');
    assert.equal(typeof supervisor.snapshot().pid, 'number');
    assert.equal((await probeReadiness(port, 2_000)).ready, true);
    const exit = await supervisor.drain();
    assert.equal(exit.clean, true);
    assert.equal(supervisor.snapshot().phase, 'stopped');
    assert.equal((await probeReadiness(port, 500)).ready, false);
  });

  it('restarts a crashed backend and reports the restart count', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const port = await freePort();
    const backend = await createFixtureBackend({ root: layout.root, port, exitAfterMs: 400 });
    const supervisor = await supervisorFor(layout, backend.entry, port);
    cleanups.push(() => supervisor.drain().then(() => undefined));
    await supervisor.start();
    const restarted = await waitFor(
      async () => (supervisor.snapshot().restarts >= 1 ? supervisor.snapshot() : null),
      15_000
    );
    assert.ok(restarted.restarts >= 1);
    await supervisor.drain();
  });

  it('fails start on a missing runtime binary', async () => {
    const layout = await createPersonalLocalRoot();
    cleanups.push(layout.cleanup);
    const port = await freePort();
    const backend = await createFixtureBackend({ root: layout.root, port });
    const supervisor = await supervisorFor(layout, backend.entry, port, {
      nodeBinary: join(layout.root, 'missing-node')
    });
    cleanups.push(() => supervisor.drain().then(() => undefined));
    await assert.rejects(() => supervisor.start(), /backend_spawn_failed/u);
    assert.equal(supervisor.snapshot().phase, 'failed');
    assert.equal(supervisor.snapshot().lastError?.code, 'backend_spawn_failed');
  });
});

/* -------------------------------------------------------------------------- */
/* Misc contracts                                                              */
/* -------------------------------------------------------------------------- */

describe('key material contract', () => {
  it('accepts only canonical 32-byte base64', () => {
    assert.equal(isMasterKey(MASTER), true);
    assert.equal(isCanonicalMasterKey(MASTER), true);
    assert.equal(isCanonicalMasterKey(`${MASTER.slice(0, -1)}A`), false);
    assert.equal(isCanonicalMasterKey(Buffer.from('short').toString('base64')), false);
    assert.equal(isMasterKey(`${MASTER.slice(0, -1)}!`), false);
  });
});
