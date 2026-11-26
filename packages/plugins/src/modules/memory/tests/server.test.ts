import { expect, it, vi } from 'vitest';
import { createMemoryServerHost, type MemoryServerHost } from '../host/server.js';

const owner = { ownerId: 'owner', tenantId: 'tenant', userId: 'user' };
const actor = { tenantId: owner.tenantId, subjectKind: 'user' as const, subjectId: owner.userId };

it.each([false, true])(
  'preserves the prior memory state when the hosted process fails (already enabled: %s)',
  async (alreadyEnabled) => {
    let revision = 1;
    let enabled = alreadyEnabled;
    let listening = alreadyEnabled;
    const target = {
      installation: 'client',
      tenant: owner.tenantId,
      subject: owner.userId,
      url: 'http://127.0.0.1:8123/mcp',
      requires_auth: 1,
      client_installation: 'peer',
      serve_local: Number(alreadyEnabled)
    };
    const view = async (key: string) => ({
      key,
      revision,
      enabled,
      active: enabled,
      available: true,
      phase: 'idle' as const,
      commandKey: null,
      status: enabled ? ('enabled' as const) : ('disabled' as const)
    });
    const change: MemoryServerHost['controls']['change'] = vi.fn(
      async (key, expected, next, _command, _owner, authorize) => {
        expect(expected).toBe(revision);
        expect(await authorize?.()).toBe(true);
        enabled = next;
        revision += 1;
        return view(key);
      }
    );
    const restoreFailed = vi.fn();
    const host = createMemoryServerHost({
      currentOwner: async () => owner,
      coordinate: (_key, run) => run(),
      target: {
        restore: vi.fn(),
        select: vi.fn(),
        resolve: vi.fn(),
        clientStatus: vi.fn(),
        selected: () => target,
        clientOnly: () => !target.serve_local,
        setServing: async (_actor, serving) => {
          target.serve_local = Number(serving);
        }
      },
      controls: { view, change },
      listener: {
        status: () => ({ listening, failed: false }),
        start: async () => {
          listening = true;
        },
        releaseMemoryListener: async () => {
          listening = false;
        },
        restoreMemoryGrants: vi.fn()
      },
      hosted: {
        start: async () => {
          throw new Error('hosted_engine_start_failed');
        },
        origin: () => undefined,
        status: async () => undefined,
        stop: vi.fn()
      },
      scan: vi.fn(),
      existingClient: vi.fn(),
      availableComponents: vi.fn(),
      connect: vi.fn(),
      engineAvailable: () => enabled,
      restoreFailed
    });

    await expect(host.start(actor, 'client', undefined, 'server')).rejects.toThrow(
      'hosted_engine_start_failed'
    );
    expect(enabled).toBe(alreadyEnabled);
    expect(listening).toBe(alreadyEnabled);
    expect(target.serve_local).toBe(Number(alreadyEnabled));
    expect(change).toHaveBeenCalledTimes(alreadyEnabled ? 0 : 2);
    expect(restoreFailed).not.toHaveBeenCalled();
  }
);
