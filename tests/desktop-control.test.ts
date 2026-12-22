import { HostKeyProvider, SocketHostControlTransport } from '../apps/api/src/host-key-provider.js';
import { newEntityId } from '@keeco/ids';
import type {
  AgendaReminderBatch,
  AgendaReminderReceipt,
  DesktopFileReceipt,
  SystemCalendarPort
} from '@keeco/contracts';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  HostControlSession,
  isMasterKey,
  type ControlFileSelectionPort,
  type ControlVaultPort,
  type ControlVaultStatus
} from '../apps/desktop/src/control-core.js';
import { HostControlServer } from '../apps/desktop/src/host-control.js';
import { managedFileDelivery } from '../apps/desktop/src/managed-file-delivery.js';
import type { ControlHostInfo } from '../apps/desktop/src/protocol.js';

/**
 * Desktop host-control channel core (A05, Electron-free).
 *
 * The channel is the only way the managed backend receives the master key the
 * OS keychain holds, and the only way it resolves a user-picked file. Its
 * security properties are asserted here rather than inferred from `main.ts`:
 *
 * 1. the handshake is mandatory, nonce-checked in constant time, and a wrong
 *    nonce destroys the connection before any op runs;
 * 2. the op allowlist refuses everything else (no shell, no fetch proxy);
 * 3. malformed traffic is bounded — three rejections close the channel, an
 *    over-size line is refused before JSON parsing;
 * 4. `vault.*` only accepts canonical base64 of exactly 32 bytes and only
 *    slot-shaped key ids; vault failures are passed through by known code and
 *    unknown throws are masked;
 * 5. diagnostics never carry key material or file paths.
 *
 * WRITTEN, NOT RUN: development freeze. A05 runs it during unified isolated
 * verification.
 */

const NONCE = 'a'.repeat(32);
const MASTER_KEY = Buffer.alloc(32, 7).toString('base64');

interface VaultCalls {
  status: number;
  list: number;
  get: string[];
  put: Array<{ keyId: string; masterKey: string }>;
  remove: string[];
}

function fakeVault(
  overrides: {
    status?: ControlVaultStatus;
    keys?: string[];
    get?: (keyId: string) => Promise<string>;
    put?: (keyId: string, masterKey: string) => Promise<void>;
    remove?: (keyId: string) => Promise<void>;
  } = {}
): { port: ControlVaultPort; calls: VaultCalls } {
  const calls: VaultCalls = { status: 0, list: 0, get: [], put: [], remove: [] };
  const port: ControlVaultPort = {
    async status() {
      calls.status += 1;
      return (
        overrides.status ?? {
          state: 'available',
          backend: 'fake',
          keyCount: 1,
          reason: null
        }
      );
    },
    async list() {
      calls.list += 1;
      return overrides.keys ?? ['main'];
    },
    async get(keyId) {
      calls.get.push(keyId);
      if (overrides.get !== undefined) return overrides.get(keyId);
      return MASTER_KEY;
    },
    async put(keyId, masterKey) {
      calls.put.push({ keyId, masterKey });
      if (overrides.put !== undefined) await overrides.put(keyId, masterKey);
    },
    async remove(keyId) {
      calls.remove.push(keyId);
      if (overrides.remove !== undefined) await overrides.remove(keyId);
    }
  };
  return { port, calls };
}

const HOST_INFO: ControlHostInfo = {
  appVersion: '0.1.0-test',
  platform: 'darwin',
  arch: 'arm64',
  packaged: false,
  protocol: 1
};

function session(
  options: {
    vault?: ControlVaultPort;
    files?: ControlFileSelectionPort;
    log?: (event: string, detail?: string) => void;
    nonce?: string;
    nativeBrowser?: import('@keeco/contracts').NativeBrowserPort;
    chooseProject?: () => Promise<string | null>;
    openMeeting?: (url: string) => Promise<void>;
    systemCalendar?: SystemCalendarPort;
    syncAgendaReminders?: (batch: AgendaReminderBatch) => Promise<AgendaReminderReceipt>;
  } = {}
): HostControlSession {
  return new HostControlSession({
    nonce: options.nonce ?? NONCE,
    vault: options.vault ?? fakeVault().port,
    files: options.files ?? { resolve: () => null },
    ...(options.systemCalendar ? { systemCalendar: options.systemCalendar } : {}),
    ...(options.syncAgendaReminders ? { syncAgendaReminders: options.syncAgendaReminders } : {}),
    ...(options.nativeBrowser ? { nativeBrowser: options.nativeBrowser } : {}),
    hostInfo: HOST_INFO,
    ...(options.openMeeting ? { openMeeting: options.openMeeting } : {}),
    ...(options.chooseProject ? { chooseProject: options.chooseProject } : {}),
    ...(options.log === undefined ? {} : { log: options.log })
  });
}

function request(id: string, op: string, body: Record<string, unknown> = {}): string {
  return JSON.stringify({ v: 1, id, op, ...body });
}

async function handshake(target: HostControlSession): Promise<void> {
  const outcome = await target.handleLine(request('h1', 'hello', { nonce: NONCE }));
  expect(parse(outcome.reply).ok).toBe(true);
}

function parse(reply: string | null): {
  v: number;
  id: string | null;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
} {
  if (reply === null) throw new Error('expected a reply line');
  return JSON.parse(reply) as {
    v: number;
    id: string | null;
    ok: boolean;
    result?: unknown;
    error?: { code: string; message: string };
  };
}

describe('host-control handshake', () => {
  it('refuses a nonce that is not 32-128 lowercase hex characters', () => {
    expect(() => session({ nonce: 'a'.repeat(31) })).toThrow('host_control_nonce_invalid');
    expect(() => session({ nonce: 'a'.repeat(129) })).toThrow('host_control_nonce_invalid');
    expect(() => session({ nonce: 'A'.repeat(32) })).toThrow('host_control_nonce_invalid');
    expect(() => session({ nonce: 'z'.repeat(32) })).toThrow('host_control_nonce_invalid');
  });

  it('requires hello before any other op and closes the connection', async () => {
    const target = session();
    const outcome = await target.handleLine(request('r1', 'host.info'));
    const body = parse(outcome.reply);
    expect(outcome.close).toBe(true);
    expect(body.ok).toBe(false);
    expect(body.error?.code).toBe('control_handshake_required');
  });

  it('destroys the connection on a nonce mismatch before running any op', async () => {
    const { port, calls } = fakeVault();
    const target = session({ vault: port });
    const outcome = await target.handleLine(request('h1', 'hello', { nonce: 'b'.repeat(32) }));
    expect(outcome.close).toBe(true);
    expect(parse(outcome.reply).error?.code).toBe('control_handshake_failed');
    // A later op is dead: the session reports nothing to send.
    const after = await target.handleLine(request('r1', 'vault.status'));
    expect(after).toEqual({ reply: null, close: true });
    expect(calls.status).toBe(0);
  });

  it('refuses a hello without a nonce', async () => {
    const target = session();
    const outcome = await target.handleLine(request('h1', 'hello'));
    expect(outcome.close).toBe(true);
    expect(parse(outcome.reply).error?.code).toBe('control_handshake_failed');
  });

  it('answers the handshake with protocol 1 and the host info', async () => {
    const target = session();
    const outcome = await target.handleLine(request('h1', 'hello', { nonce: NONCE }));
    const body = parse(outcome.reply);
    expect(outcome.close).toBe(false);
    expect(body.ok).toBe(true);
    expect(body.result).toEqual({ protocol: 1, host: HOST_INFO });
  });

  it('rejects a duplicate handshake without closing on the first offence', async () => {
    const target = session();
    await handshake(target);
    const outcome = await target.handleLine(request('h2', 'hello', { nonce: NONCE }));
    expect(outcome.close).toBe(false);
    expect(parse(outcome.reply).error?.code).toBe('control_handshake_duplicate');
  });
});

describe('host-control envelope rules', () => {
  it('refuses non-object requests, wrong versions, malformed ids and unknown ops', async () => {
    // The malformed budget is per connection, so each case gets its own
    // handshaked session rather than spending the budget of a shared one.
    const cases: Array<{ line: string; code: string }> = [
      { line: '"hello"', code: 'control_request_invalid' },
      { line: '[]', code: 'control_request_invalid' },
      {
        line: JSON.stringify({ v: 2, id: 'r2', op: 'host.info' }),
        code: 'control_version_unsupported'
      },
      {
        line: JSON.stringify({ v: 1, id: 'a b', op: 'host.info' }),
        code: 'control_request_invalid'
      },
      { line: request('r3', 'shell.exec'), code: 'control_op_unknown' },
      { line: request('r4', 'companion.notifications'), code: 'control_op_unknown' }
    ];
    for (const { line, code } of cases) {
      const target = session();
      await handshake(target);
      const outcome = await target.handleLine(line);
      expect(outcome.close).toBe(false);
      expect(parse(outcome.reply).error?.code).toBe(code);
    }
  });

  it('bounds malformed traffic: the third rejection closes the channel', async () => {
    const target = session();
    await handshake(target);
    const first = await target.handleLine('not json');
    const second = await target.handleLine('still not json');
    const third = await target.handleLine('again not json');
    expect(first.close).toBe(false);
    expect(second.close).toBe(false);
    expect(third.close).toBe(true);
    const after = await target.handleLine(request('r1', 'host.info'));
    expect(after).toEqual({ reply: null, close: true });
  });

  it('refuses an over-size line before parsing and closes', async () => {
    const target = session();
    await handshake(target);
    const huge = JSON.stringify({
      v: 1,
      id: 'r1',
      op: 'vault.get',
      keyId: 'main',
      pad: 'x'.repeat(64 * 1024)
    });
    const outcome = await target.handleLine(huge);
    expect(outcome.close).toBe(true);
    expect(parse(outcome.reply).error?.code).toBe('control_line_too_large');
    expect(await target.handleLine(request('r2', 'host.info'))).toEqual({
      reply: null,
      close: true
    });
  });

  it('treats a trailing newline as part of the framing, not the payload', async () => {
    const target = session();
    await handshake(target);
    const outcome = await target.handleLine(`${request('r1', 'host.info')}\n`);
    expect(parse(outcome.reply).ok).toBe(true);
  });
});

describe('host-control vault ops', () => {
  it('serializes status and the key-id list without key material', async () => {
    const { port } = fakeVault({
      status: { state: 'available', backend: 'fake', keyCount: 2, reason: null },
      keys: ['main', 'secondary']
    });
    const target = session({ vault: port });
    await handshake(target);

    const status = parse((await target.handleLine(request('r1', 'vault.status'))).reply);
    expect(status.result).toEqual({
      state: 'available',
      backend: 'fake',
      keyCount: 2,
      reason: null
    });

    const list = parse((await target.handleLine(request('r2', 'vault.list'))).reply);
    expect(list.result).toEqual({ keyIds: ['main', 'secondary'] });
  });

  it('gets a master key only through the channel and validates the key id', async () => {
    const { port, calls } = fakeVault();
    const target = session({ vault: port });
    await handshake(target);

    const ok = parse(
      (await target.handleLine(request('r1', 'vault.get', { keyId: 'main' }))).reply
    );
    expect(ok.result).toEqual({ keyId: 'main', masterKey: MASTER_KEY });
    expect(calls.get).toEqual(['main']);

    const bad = await target.handleLine(request('r2', 'vault.get', { keyId: 'Main Key' }));
    expect(parse(bad.reply).error?.code).toBe('host_key_id_invalid');
    expect(calls.get).toEqual(['main']);
  });

  it('puts only canonical base64 of exactly 32 bytes', async () => {
    const { port, calls } = fakeVault();
    const target = session({ vault: port });
    await handshake(target);

    const ok = await target.handleLine(
      request('r1', 'vault.put', { keyId: 'main', masterKey: MASTER_KEY })
    );
    expect(parse(ok.reply).ok).toBe(true);
    expect(calls.put).toEqual([{ keyId: 'main', masterKey: MASTER_KEY }]);

    const short = Buffer.alloc(31, 7).toString('base64');
    const refused = await target.handleLine(
      request('r2', 'vault.put', { keyId: 'main', masterKey: short })
    );
    expect(parse(refused.reply).error?.code).toBe('host_key_invalid_material');
    expect(calls.put).toHaveLength(1);
  });

  it('removes by key id and reports it', async () => {
    const { port, calls } = fakeVault();
    const target = session({ vault: port });
    await handshake(target);
    const outcome = await target.handleLine(request('r1', 'vault.remove', { keyId: 'main' }));
    expect(parse(outcome.reply).ok).toBe(true);
    expect(calls.remove).toEqual(['main']);
  });

  it('passes known vault codes through and masks unknown failures', async () => {
    const known = session({
      vault: fakeVault({
        get: async () => {
          throw Object.assign(new Error('missing'), { code: 'host_key_not_found' });
        }
      }).port
    });
    await handshake(known);
    const knownOutcome = await known.handleLine(request('r1', 'vault.get', { keyId: 'main' }));
    expect(parse(knownOutcome.reply).error?.code).toBe('host_key_not_found');
    expect(knownOutcome.close).toBe(false);

    for (const failure of [
      Object.assign(new Error('boom'), { code: 'internal_secret_detail' }),
      new Error('boom')
    ]) {
      const masked = session({
        vault: fakeVault({
          put: async () => {
            throw failure;
          }
        }).port
      });
      await handshake(masked);
      const outcome = await masked.handleLine(
        request('r1', 'vault.put', { keyId: 'main', masterKey: MASTER_KEY })
      );
      const body = parse(outcome.reply);
      expect(body.error?.code).toBe('host_key_storage_failed');
      expect(body.error?.message).not.toContain('internal_secret_detail');
      expect(body.error?.message).not.toContain('boom');
    }
  });
});

describe('host-control file tokens', () => {
  it('resolves a token at most once through the host port', async () => {
    const seen: string[] = [];
    const issued = new Set<string>();
    const files: ControlFileSelectionPort = {
      // The port owns the one-time rule: a resolved token is forgotten, so a
      // second ask is indistinguishable from an unknown token.
      resolve(token) {
        seen.push(token);
        if (token !== 'fsel_0123456789abcdef0123456789abcdef' || issued.has(token)) return null;
        issued.add(token);
        return { path: '/tmp/report.pdf', name: 'report.pdf' };
      }
    };
    const target = session({ files });
    await handshake(target);

    const first = parse(
      (
        await target.handleLine(
          request('r1', 'file.resolve', { token: 'fsel_0123456789abcdef0123456789abcdef' })
        )
      ).reply
    );
    expect(first.result).toEqual({ path: '/tmp/report.pdf', name: 'report.pdf' });

    // The port is the one-time authority: a second ask is simply unknown.
    const second = parse(
      (
        await target.handleLine(
          request('r2', 'file.resolve', { token: 'fsel_0123456789abcdef0123456789abcdef' })
        )
      ).reply
    );
    expect(second.ok).toBe(true);
    expect(second.result).toBeNull();
    expect(seen).toHaveLength(2);
  });

  it('refuses a malformed token without calling the port', async () => {
    let called = 0;
    const target = session({
      files: {
        resolve() {
          called += 1;
          return null;
        }
      }
    });
    await handshake(target);
    const outcome = await target.handleLine(request('r1', 'file.resolve', { token: 'abc' }));
    expect(parse(outcome.reply).error?.code).toBe('file_token_invalid');
    expect(called).toBe(0);
  });
});

describe('host-control diagnostics', () => {
  it('logs event codes and op names, never the key material or a resolved path', async () => {
    const lines: Array<{ event: string; detail: string | undefined }> = [];
    const target = session({
      log: (event, detail) => {
        lines.push({ event, detail });
      },
      files: {
        resolve: () => ({ path: '/tmp/secret-path.pdf', name: 'secret-path.pdf' })
      }
    });
    await handshake(target);
    await target.handleLine(request('r1', 'vault.put', { keyId: 'main', masterKey: MASTER_KEY }));
    await target.handleLine(
      request('r2', 'file.resolve', { token: 'fsel_0123456789abcdef0123456789abcdef' })
    );

    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain(MASTER_KEY);
    expect(serialized).not.toContain('/tmp/secret-path.pdf');
    expect(lines.map((line) => line.event)).toContain('handshake_ok');
    expect(lines.map((line) => line.event)).toContain('vault_put');
  });

  it('stops answering after close()', async () => {
    const target = session();
    await handshake(target);
    target.close();
    expect(await target.handleLine(request('r1', 'host.info'))).toEqual({
      reply: null,
      close: true
    });
  });
});

describe('isMasterKey', () => {
  it('accepts canonical base64 of exactly 32 bytes', () => {
    expect(isMasterKey(MASTER_KEY)).toBe(true);
    expect(isMasterKey(Buffer.alloc(32, 0).toString('base64'))).toBe(true);
  });

  it('refuses wrong lengths, non-canonical padding bits and non-strings', () => {
    expect(isMasterKey(Buffer.alloc(31, 7).toString('base64'))).toBe(false);
    expect(isMasterKey(Buffer.alloc(33, 7).toString('base64'))).toBe(false);
    // 43 base64 characters decode to 32 bytes only if the two padding bits are
    // zero; a non-zero tail re-encodes differently and is refused.
    expect(isMasterKey(`${'A'.repeat(42)}B=`)).toBe(false);
    expect(isMasterKey('not base64 at all')).toBe(false);
    expect(isMasterKey(null)).toBe(false);
    expect(isMasterKey(42)).toBe(false);
  });
});

describe('host-control server lifetime', () => {
  it.skipIf(process.platform === 'win32')(
    'logs post-listen server errors instead of throwing, and stops logging after close',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'kc-host-control-'));
      const logs: Array<{ event: string; detail: string | undefined }> = [];
      const server = await HostControlServer.start({
        socketPath: join(root, 'run', 'control.sock'),
        noncePath: join(root, 'run', 'nonce'),
        vault: fakeVault().port,
        files: { resolve: () => null },
        hostInfo: HOST_INFO,
        platform: process.platform,
        log: (event, detail) => logs.push({ event, detail })
      });
      try {
        // The private field is reachable at runtime; the narrow structural cast
        // exists only to drive a fault the OS cannot produce deterministically.
        const inner = (
          server as unknown as {
            server: { emit(event: string, error: unknown): boolean };
          }
        ).server;

        expect(() =>
          inner.emit('error', Object.assign(new Error('boom'), { code: 'EIO' }))
        ).not.toThrow();
        expect(logs).toContainEqual({ event: 'host_control_error', detail: 'EIO' });

        // The listener is permanent: a second failure is logged too.
        expect(() =>
          inner.emit('error', Object.assign(new Error('boom'), { code: 'EMFILE' }))
        ).not.toThrow();
        expect(logs).toContainEqual({ event: 'host_control_error', detail: 'EMFILE' });

        // Diagnostics carry the code, never the socket path.
        expect(logs.some((line) => (line.detail ?? '').includes(root))).toBe(false);
        expect(logs.filter((line) => line.event === 'host_control_error')).toHaveLength(2);

        await server.close();
        const before = logs.length;
        // close() removes the listener: the dead server cannot log again (it
        // would raise the default EventEmitter error, which is the proof that
        // the handler is gone).
        expect(() =>
          inner.emit('error', Object.assign(new Error('late'), { code: 'EIO' }))
        ).toThrow();
        expect(logs.length).toBe(before);
      } finally {
        await server.close().catch(() => undefined);
        await rm(root, { recursive: true, force: true });
      }
    }
  );
});

it('binds each short-lived confirmation to one request on the same connection', async () => {
  const commit = vi.fn(async () => ({ status: 'opened' as const }));
  const openManagedDocument = vi.fn(async () => 'opened' as const);
  const connect = async () => {
    const target = new HostControlSession({
      nonce: NONCE,
      hostInfo: HOST_INFO,
      vault: fakeVault().port,
      files: { resolve: () => null },
      openManagedDocument,
      managedFiles: { actions: () => ['open'], prepare: async () => commit }
    });
    await handshake(target);
    return target;
  };
  const parts = ['note.txt'];
  const prepare = request('prepare', 'file.deliverManaged', { parts, action: 'open' });
  const confirm = (token: string) => request('commit', 'file.commitManaged', { token });
  const first = await connect();
  const other = await connect();
  const tokenFor = async (target: HostControlSession) => {
    const { result } = parse((await target.handleLine(prepare)).reply);
    expect(result).toEqual({ status: 'prepared', token: expect.stringMatching(/^[a-f0-9]{64}$/) });
    return (result as { token: string }).token;
  };
  const ok = async (target: HostControlSession, line: string) =>
    parse((await target.handleLine(line)).reply).ok;
  const legacy = request('legacy', 'file.openManaged', { parts, reveal: false });
  expect(await ok(first, legacy)).toBe(false);
  expect(openManagedDocument).not.toHaveBeenCalled();
  const token = await tokenFor(first);
  expect(await ok(first, prepare)).toBe(false);
  expect(await ok(other, confirm(token))).toBe(false);
  expect(commit).not.toHaveBeenCalled();
  expect(await ok(first, confirm(token))).toBe(true);
  expect(await ok(first, confirm(token))).toBe(false);
  const second = await tokenFor(first);
  expect(second).not.toEqual(token);
  expect(await ok(first, request('commit', 'file.commitManaged', { token: second, parts }))).toBe(
    false
  );
  expect(await ok(first, confirm(second))).toBe(false);
  const expired = await tokenFor(first);
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValueOnce(now + 31_000);
  try {
    expect(await ok(first, confirm(expired))).toBe(false);
  } finally {
    vi.restoreAllMocks();
  }
  const abandoned = await tokenFor(first);
  first.close();
  expect(await first.handleLine(confirm(abandoned))).toEqual({ reply: null, close: true });
  expect(await ok(other, confirm(abandoned))).toBe(false);
  expect(commit).toHaveBeenCalledOnce();
});

it('supports a legacy managed-file port only when the new port is absent', async () => {
  const target = new HostControlSession({
    nonce: NONCE,
    hostInfo: HOST_INFO,
    vault: fakeVault().port,
    files: { resolve: () => null },
    openManagedDocument: async () => 'revealed'
  });
  await handshake(target);
  const legacy = request('legacy', 'file.openManaged', { parts: ['note.txt'], reveal: true });
  expect(parse((await target.handleLine(legacy)).reply).result).toEqual({ result: 'revealed' });
});

it('accepts only structured workspace proofs on the private channel and never echoes their paths', async () => {
  const prepare = vi.fn(async () => async () => ({ status: 'opened' as const }));
  const target = new HostControlSession({
    nonce: NONCE,
    hostInfo: HOST_INFO,
    vault: fakeVault().port,
    files: { resolve: () => null },
    managedFiles: { actions: () => ['open', 'export'], prepare }
  });
  await handshake(target);
  const parts = ['report.txt'];
  const workspace = {
    root: '/private-folder',
    dev: '4',
    ino: '6',
    fileDev: '4',
    fileIno: '9',
    size: '35',
    mtimeNs: '10',
    ctimeNs: '11'
  };
  const submit = async (proof: unknown, action = 'open') => {
    const { reply } = await target.handleLine(
      request('prepare', 'file.deliverManaged', { parts, action, workspace: proof })
    );
    expect(reply).not.toContain(workspace.root);
    return parse(reply);
  };
  for (const proof of [
    null,
    { root: workspace.root },
    { ...workspace, fileDev: 4 },
    { ...workspace, destination: 'ignored' }
  ])
    expect((await submit(proof)).ok).toBe(false);
  expect((await submit(workspace, 'export')).ok).toBe(false);
  expect(prepare).not.toHaveBeenCalled();
  expect((await submit(workspace)).result).toMatchObject({ status: 'prepared' });
  expect(prepare).toHaveBeenCalledExactlyOnceWith(
    { action: 'open', parts, workspace },
    expect.any(Function)
  );
  target.close();
});

it('delivers only advertised managed-file actions after reauthorization through the private socket', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kc-delivery-'));
  const socketPath =
    process.platform === 'win32' ? '\\\\.\\pipe\\keeco-' + newEntityId() : join(root, 'host.sock');
  const handshakePath = join(root, 'nonce');
  const connect = () => new SocketHostControlTransport({ socketPath, handshakePath });
  const transport = connect();
  const provider = new HostKeyProvider({ transport, projectTransport: connect });
  const calls: string[][] = [];
  const commit = vi.fn(async (): Promise<DesktopFileReceipt> => ({ status: 'exported' }));
  const server = await HostControlServer.start({
    socketPath,
    noncePath: handshakePath,
    platform: process.platform,
    hostInfo: HOST_INFO,
    vault: fakeVault().port,
    files: { resolve: () => null },
    log() {},
    managedFiles: {
      actions: () => ['export'],
      async prepare({ parts }) {
        calls.push(parts);
        if (parts[0] === 'bad') throw new Error('sensitive host information');
        return parts[0] === 'cancel' ? null : commit;
      }
    }
  });
  try {
    expect(await provider.managedFileActions()).toEqual(['export']);
    const parts = ['报告.txt'];
    const deny = vi.fn(async () => {
      throw new Error('revoked');
    });
    await expect(
      provider.deliverManagedFile({ action: 'export', parts: ['cancel'] }, deny)
    ).resolves.toEqual({ status: 'cancelled' });
    expect(deny).not.toHaveBeenCalled();
    await expect(provider.deliverManagedFile({ action: 'export', parts }, deny)).rejects.toThrow(
      'revoked'
    );
    expect(deny).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    await expect(
      provider.deliverManagedFile({ action: 'export', parts }, (run) => run())
    ).resolves.toEqual({
      status: 'exported'
    });
    await expect(
      provider.deliverManagedFile({ action: 'share', parts }, (run) => run())
    ).rejects.toThrow();
    await expect(
      transport.request(
        'file.deliverManaged',
        {
          action: 'export',
          parts,
          destination: 'untrusted'
        },
        2000
      )
    ).rejects.toThrow();
    await expect(
      provider.deliverManagedFile({ action: 'export', parts: ['bad'] }, (run) => run())
    ).rejects.not.toThrow('sensitive host information');
    expect(calls).toEqual([['cancel'], parts, parts, ['bad']]);
    expect(commit).toHaveBeenCalledOnce();
    for (const status of ['changed', 'conflict'] as const) {
      commit.mockResolvedValueOnce({ status });
      await expect(
        provider.deliverManagedFile({ action: 'export', parts }, (run) => run())
      ).resolves.toEqual({ status });
    }
  } finally {
    await provider.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('preserves external file identity and local confirmation through the private socket', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kc-ext-')));
  const data = join(root, 'data');
  const directory = join(root, 'project');
  const parts = ['笔记.txt'];
  const file = join(directory, ...parts);
  const socketPath =
    process.platform === 'win32' ? '\\\\.\\pipe\\keeco-' + newEntityId() : join(root, 'host.sock');
  const handshakePath = join(root, 'nonce');
  const connect = () => new SocketHostControlTransport({ socketPath, handshakePath });
  const provider = new HostKeyProvider({ transport: connect(), projectTransport: connect });
  const reveal = vi.fn();
  const confirm = vi.fn(async () => true).mockResolvedValueOnce(false);
  const server = await HostControlServer.start({
    socketPath,
    noncePath: handshakePath,
    platform: process.platform,
    hostInfo: HOST_INFO,
    vault: fakeVault().port,
    files: { resolve: () => null },
    log() {},
    managedFiles: managedFileDelivery({
      root: data,
      artifacts: join(data, 'artifacts'),
      reveal,
      confirm,
      openDocument: async () => '',
      chooseDestination: async () => null
    })
  });
  try {
    await mkdir(data);
    await mkdir(directory);
    await writeFile(file, 'original');
    const folder = await lstat(directory, { bigint: true });
    const info = await lstat(file, { bigint: true });
    const input = {
      action: 'reveal' as const,
      parts,
      workspace: {
        root: directory,
        dev: String(folder.dev),
        ino: String(folder.ino),
        fileDev: String(info.dev),
        fileIno: String(info.ino),
        size: String(info.size),
        mtimeNs: String(info.mtimeNs),
        ctimeNs: String(info.ctimeNs)
      }
    };
    expect(await provider.deliverManagedFile(input, (commit) => commit())).toEqual({
      status: 'cancelled'
    });
    expect(reveal).not.toHaveBeenCalled();
    expect(await provider.deliverManagedFile(input, (commit) => commit())).toEqual({
      status: 'revealed'
    });
    expect(
      await provider.deliverManagedFile(input, async (commit) => {
        await writeFile(file, 'different bytes');
        return commit();
      })
    ).toEqual({ status: 'changed' });
    expect(confirm).toHaveBeenCalledWith('reveal', file);
    expect(reveal).toHaveBeenCalledExactlyOnceWith(file);
  } finally {
    await provider.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps native project selection behind the authenticated host channel', async () => {
  let calls = 0;
  const chooseProject = async () => {
    calls++;
    return '/isolated/project';
  };
  const unauthenticated = session({ chooseProject });
  expect(
    parse((await unauthenticated.handleLine(request('pick', 'project.choose'))).reply).ok
  ).toBe(false);
  expect(calls).toBe(0);
  const authenticated = session({ chooseProject });
  await handshake(authenticated);
  expect(
    parse(
      (
        await authenticated.handleLine(
          request('pick', 'project.choose', { path: '/ignored-client-path' })
        )
      ).reply
    )
  ).toMatchObject({ ok: true, result: { path: '/isolated/project' } });
  expect(calls).toBe(1);
});

it('limits native meeting launch to authenticated requests and validated meeting URLs', async () => {
  const opened: string[] = [];
  const native = async (url: string) => {
    opened.push(url);
  };
  const unauthenticated = session({ openMeeting: native });
  expect(
    parse(
      (
        await unauthenticated.handleLine(
          request('open', 'meeting.open', { url: 'https://meeting.tencent.com/s/example' })
        )
      ).reply
    ).ok
  ).toBe(false);
  expect(opened).toEqual([]);
  const target = session({ openMeeting: native });
  await handshake(target);
  for (const url of [
    'file:///etc/passwd',
    'https://evil.test',
    'https://meeting.tencent.com@evil.test/s/example'
  ]) {
    expect(
      parse((await target.handleLine(request('open', 'meeting.open', { url }))).reply).error?.code
    ).toBe('meeting_open_denied');
  }
  expect(opened).toEqual([]);
  expect(
    parse(
      (
        await target.handleLine(
          request('open', 'meeting.open', { url: 'https://meeting.tencent.com/s/example' })
        )
      ).reply
    ).result
  ).toEqual({ requested: true, target: 'external' });
  expect(opened).toEqual(['https://meeting.tencent.com/s/example']);
  const broken = session({
    openMeeting: async () => {
      throw new Error('secret native path');
    }
  });
  await handshake(broken);
  const reply = (await broken.handleLine(request('open', 'meeting.open', { url: opened[0] })))
    .reply;
  expect(parse(reply).error?.code).toBe('meeting_open_failed');
  expect(reply).not.toContain('secret');
});

it('keeps native reminder synchronization behind the host handshake and bounded payload validator', async () => {
  const batches: AgendaReminderBatch[] = [];
  const syncAgendaReminders = async (batch: AgendaReminderBatch) => {
    batches.push(batch);
    return { supported: true, shown: [], failed: [] };
  };
  const batch = {
    accountId: newEntityId(),
    reminders: [
      {
        eventId: newEntityId(),
        title: '例会',
        startsAt: null,
        revision: 'a'.repeat(64),
        announce: true
      }
    ]
  };
  const unsigned = session({ syncAgendaReminders });
  expect(
    parse((await unsigned.handleLine(request('notify', 'agenda.reminders', { batch }))).reply).ok
  ).toBe(false);
  expect(batches).toEqual([]);
  const target = session({ syncAgendaReminders });
  await handshake(target);
  expect(parse((await target.handleLine(request('info', 'host.info'))).reply).result).toMatchObject(
    { agendaReminders: true }
  );
  expect(
    parse(
      (
        await target.handleLine(
          request('notify', 'agenda.reminders', { batch: { ...batch, url: 'https://evil.test' } })
        )
      ).reply
    ).ok
  ).toBe(false);
  expect(batches).toEqual([]);
  expect(
    parse((await target.handleLine(request('notify', 'agenda.reminders', { batch }))).reply).result
  ).toEqual({ supported: true, shown: [], failed: [] });
  expect(batches).toEqual([batch]);
});

it('accepts only typed native calendar operations after the authenticated handshake', async () => {
  const calls: unknown[] = [];
  const systemCalendar: SystemCalendarPort = async (value) => {
    calls.push(value);
    return { permission: 'not-determined' };
  };
  const unsigned = session({ systemCalendar });
  expect(
    parse(
      (
        await unsigned.handleLine(
          request('cal', 'agenda.calendar', { request: { action: 'authorize' } })
        )
      ).reply
    ).ok
  ).toBe(false);
  expect(calls).toEqual([]);
  const target = session({ systemCalendar });
  await handshake(target);
  expect(parse((await target.handleLine(request('info', 'host.info'))).reply).result).toMatchObject(
    { systemCalendar: true }
  );
  for (const bad of [
    { action: 'write' },
    { action: 'read', calendarId: 'id' },
    { action: 'authorize', path: '/private/data' }
  ])
    expect(
      parse((await target.handleLine(request('cal', 'agenda.calendar', { request: bad }))).reply).ok
    ).toBe(false);
  expect(calls).toEqual([]);
  expect(
    parse(
      (
        await target.handleLine(
          request('cal', 'agenda.calendar', { request: { action: 'authorize' } })
        )
      ).reply
    ).result
  ).toEqual({ permission: 'not-determined' });
  expect(calls).toEqual([{ action: 'authorize' }]);
});

it('carries native-browser requests through the authenticated host channel without exposing CDP to renderer IPC', async () => {
  const received: import('@keeco/contracts').NativeBrowserRequest[] = [];
  const target = session({
    nativeBrowser: {
      request: async (input) => {
        received.push(input);
        return { endpoint: 'ws://127.0.0.1:1234/private-token' };
      }
    }
  });
  await handshake(target);
  const provider = new HostKeyProvider({
    transport: {
      request: async (op, body) => {
        const reply = parse((await target.handleLine(request(newEntityId(), op, body))).reply);
        if (!reply.ok) throw Error('host_request_refused');
        return reply.result;
      },
      close: async () => {}
    }
  });
  expect(await provider.nativeBrowserAvailable()).toBe(true);
  const input = { action: 'open' as const, resourceId: newEntityId(), activationId: newEntityId() };
  expect(await provider.nativeBrowserRequest(input)).toEqual({
    endpoint: 'ws://127.0.0.1:1234/private-token'
  });
  expect(received).toEqual([input]);
  expect(
    parse(
      (
        await target.handleLine(
          request('invalid', 'browser.native', { request: { ...input, script: 'anything' } })
        )
      ).reply
    ).ok
  ).toBe(false);
  expect(received).toHaveLength(1);
  await provider.close();
});
