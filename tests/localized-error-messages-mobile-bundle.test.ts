import { mobileTestSecrets } from './helpers/mobile-secrets.js';
import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  TRUSTED_HOST_ABI,
  adoptTrustedBundle,
  type TrustedBundleGlobal,
  type TrustedEngineHost,
  type TrustedHostTimer
} from '../apps/mobile/host/trusted-engine-host.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

/** Runs the actual portable bundle in a bare VM over an isolated SQLite file. */
const BUNDLE_FILE = join(process.cwd(), 'apps/mobile/dist-trusted/trusted-identity.js');
const SETTINGS = { sessionTtlMs: 60_000, rememberMeTtlMs: 600_000 };

const cryptoFacility = {
  getRandomValues(bytes: Uint8Array): Uint8Array {
    return webcrypto.getRandomValues(bytes);
  },
  sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
  },
  randomUrlSafeToken(): string {
    return randomBytes(32).toString('base64url');
  }
};

const nodeTimer: TrustedHostTimer = {
  setTimeout: (handler, ms) => setTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

async function freshHost(
  path: string
): Promise<{ host: TrustedEngineHost; close: () => Promise<void> }> {
  const source = await readFile(BUNDLE_FILE, 'utf8');
  const context = createContext(Object.create(null));
  runInContext('try { delete globalThis.TextEncoder } catch {};', context);
  runInContext(source, context);
  const bundle = runInContext('keecoTrusted', context) as TrustedBundleGlobal;
  const binding = new NodeSqliteBinding(path, new DatabaseSync(path));
  const { host } = adoptTrustedBundle(bundle, TRUSTED_HOST_ABI, nodeTimer);
  let closed = false;
  await host.engine.initialize({
    facilities: {
      crypto: cryptoFacility,
      sqlite: binding,
      clock: { now: () => Date.now() },
      secrets: mobileTestSecrets(path)
    },
    settings: SETTINGS
  });
  return {
    host,
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await host.engine.close();
      } finally {
        binding.close();
      }
    }
  };
}

async function withFile(work: (path: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-trusted-localized-'));
  const path = join(directory, 'keeco.sqlite3');
  try {
    await work(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe('localized trusted mobile entries', () => {
  it('localizes runtime snapshot authentication and payload refusals', async () => {
    await withFile(async (path) => {
      const engine = await freshHost(path);
      try {
        const anonymous = await engine.host.invoke('runtime.ui.snapshot', null);
        expect(anonymous.ok).toBe(true);
        if (anonymous.ok)
          expect(anonymous.result).toEqual({
            ok: false,
            status: 401,
            code: 'authentication_required',
            message: '请先登录。'
          });
        const invalid = await engine.host.invoke('runtime.ui.snapshot', { bad: 1 });
        expect(invalid.ok).toBe(true);
        if (invalid.ok)
          expect(invalid.result).toEqual({
            ok: false,
            status: 400,
            code: 'invalid_request',
            message: '请求内容无效，请检查后重试。'
          });
      } finally {
        await engine.close();
      }
    });
  });

  it('localizes owner bootstrap and current payload refusals', async () => {
    await withFile(async (path) => {
      const engine = await freshHost(path);
      try {
        for (const [entry, payload] of [
          ['owner.bootstrap', 42],
          ['owner.bootstrap', { extra: 1 }],
          ['owner.bootstrap', { userAgent: 123 }],
          ['owner.current', {}]
        ] as const) {
          const settlement = await engine.host.invoke(entry, payload);
          expect(settlement.ok).toBe(false);
          if (!settlement.ok)
            expect(settlement.failure).toEqual({
              code: 'trusted_payload_invalid',
              detail: '入口请求内容不符合允许的格式。'
            });
        }
      } finally {
        await engine.close();
      }
    });
  });

  it('localizes a bootstrap whose local host session was revoked', async () => {
    await withFile(async (path) => {
      const engine = await freshHost(path);
      try {
        const bootstrapped = await engine.host.invoke('owner.bootstrap', null);
        expect(bootstrapped.ok).toBe(true);
        const probe = new DatabaseSync(path);
        probe.exec(
          "UPDATE host_access_sessions SET revoked_at='2000-01-01T00:00:00.000Z' WHERE revoked_at IS NULL"
        );
        probe.close();
        const revoked = await engine.host.invoke('owner.bootstrap', null);
        expect(revoked.ok).toBe(false);
        if (!revoked.ok)
          expect(revoked.failure).toEqual({
            code: 'trusted_entry_failed',
            detail: '本地宿主会话在此实例上已失效，请重新登录。'
          });
        const current = await engine.host.invoke('owner.current', null);
        expect(current.ok).toBe(true);
        if (current.ok) expect(current.result).toBeNull();
      } finally {
        await engine.close();
      }
    });
  });
});
