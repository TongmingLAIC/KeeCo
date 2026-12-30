import { deferred } from './helpers/resource-deferred.js';
import { describe, expect, it } from 'vitest';
import { type Fiber, type Message, type Plugin } from '@keeco/cordis';
import { HarnessHost, type GenerationSpec } from '@keeco/harness';
import { newEntityId } from '@keeco/ids';

// These tests exercise real Cordis lifecycle/admission only. No model adapter,
// model call, database, or business account is involved.
function spec(plugin: Plugin): GenerationSpec {
  return {
    publicationId: newEntityId(),
    entries: [{ id: 'owned', name: 'owned' }],
    moduleResolver: {
      import: async () => plugin,
      list: () => []
    }
  };
}

describe('generation release confirmation', () => {
  it('retains a failed preparation until package release is confirmed', async () => {
    const host = new HarnessHost({ export() {} });
    const active = await host.prepare(spec(() => {}));
    await host.activate(active, { publicationId: active.publicationId });
    let attempts = 0;
    const candidate = spec(() => {});
    try {
      await expect(
        host.prepare({
          ...candidate,
          requiredServices: ['missing-service'],
          moduleResolver: {
            ...candidate.moduleResolver,
            retain: async () => async () => {
              if (++attempts === 1) throw new Error('package still in use');
            }
          }
        })
      ).rejects.toMatchObject({ fact: { cleanupConfirmed: false } });
      const held = host.listGenerations().find((g) => g.publicationId === candidate.publicationId);
      expect(held?.state).toBe('release-failed');
      expect(host.activeGenerationId).toBe(active.id);
      const lease = await host.acquire({
        publicationId: active.publicationId,
        bindingId: newEntityId(),
        kind: 'background'
      });
      await lease.release();
      expect((await host.release(held!)).released).toBe(true);
      expect((await host.release(held!)).released).toBe(true);
      expect(held!.state).toBe('released');
      expect(attempts).toBe(2);
      expect(host.listGenerations()).toEqual([active]);
    } finally {
      await host.close();
    }
  });

  it('reports actual cleanup failure even with disabled log retention, and supports retry', async () => {
    const host = new HarnessHost({ export() {} });
    let failing = true;
    const generation = await host.prepare(
      spec((ctx) => {
        ctx.effect(() => () => {
          if (failing) throw new Error('resource still held');
        });
      })
    );
    generation.internalContext().logger.bufferSize = 0;
    try {
      const first = await host.release(generation);
      expect(first.released).toBe(false);
      expect(first.errors.length).toBeGreaterThan(0);
      expect(host.generation(generation.id)).toBe(generation);
      failing = false;
      expect((await host.release(generation)).released).toBe(true);
      expect(host.generation(generation.id)).toBeUndefined();
    } finally {
      failing = false;
      await host.close();
    }
  });

  it('does not treat an observer log as an unconfirmed resource release', async () => {
    const messages: Message[] = [];
    const host = new HarnessHost({
      export(message) {
        messages.push(message);
      }
    });
    const generation = await host.prepare(
      spec((ctx) => {
        ctx.effect(() => () => {
          ctx.logger.error('observer diagnostic, resource released');
        });
      })
    );
    try {
      const report = await host.release(generation);
      expect(report).toMatchObject({ released: true, errors: [] });
      expect(
        messages.some((message) => message.args[0] === 'observer diagnostic, resource released')
      ).toBe(true);
    } finally {
      await host.close();
    }
  });
});

describe('generation runtime admission', () => {
  it('refuses new leases after failure, preserves held leases, and keeps drain irreversible', async () => {
    const host = new HarnessHost({ export() {} });
    let failure = false;
    let owned: Fiber | undefined;
    const generation = await host.prepare(
      spec((ctx) => {
        owned = ctx.fiber;
        if (failure) throw new Error('activation failed');
      })
    );
    try {
      await host.activate(generation, { publicationId: generation.publicationId });
      const request = {
        publicationId: generation.publicationId,
        bindingId: newEntityId(),
        kind: 'background' as const
      };
      const lease = await host.acquire(request);
      failure = true;
      await expect(owned!.restart()).rejects.toThrow('activation failed');
      await expect(host.acquire(request)).rejects.toThrow('entry owned: failed');
      expect(generation.snapshot(true)).toMatchObject({ admissionClosed: true, inFlight: 1 });
      expect((await host.release(generation)).released).toBe(false);
      await lease.release();
      failure = false;
      await owned!.restart();
      // release() explicitly closed admission above; health recovery cannot reopen it.
      expect(generation.healthIssues()).toEqual([]);
      await expect(host.acquire(request)).rejects.toThrow('已关闭新调用');
    } finally {
      failure = false;
      await host.close();
    }
  });

  it('allows new leases after explicit repair when admission has not been drained', async () => {
    const host = new HarnessHost({ export() {} });
    let failure = false;
    let owned: Fiber | undefined;
    const generation = await host.prepare(
      spec((ctx) => {
        owned = ctx.fiber;
        if (failure) throw new Error('activation failed');
      })
    );
    try {
      await host.activate(generation, { publicationId: generation.publicationId });
      failure = true;
      await expect(owned!.restart()).rejects.toThrow();
      failure = false;
      await owned!.restart();
      const lease = await host.acquire({
        publicationId: generation.publicationId,
        bindingId: newEntityId(),
        kind: 'background'
      });
      await lease.release();
    } finally {
      failure = false;
      await host.close();
    }
  });

  it('does not replace a healthy default with a candidate that lost a required service', async () => {
    const host = new HarnessHost({ export() {} });
    let candidateFiber: Fiber | undefined;
    const active = await host.prepare(spec(() => {}));
    const candidate = await host.prepare(
      spec((ctx) => {
        candidateFiber = ctx.fiber;
      })
    );
    try {
      await host.activate(active, { publicationId: active.publicationId });
      await candidateFiber!.dispose();
      await expect(
        host.activate(candidate, { publicationId: candidate.publicationId })
      ).rejects.toThrow('disposed');
      expect(host.activeGenerationId).toBe(active.id);
      const lease = await host.acquire({
        publicationId: active.publicationId,
        bindingId: newEntityId(),
        kind: 'background'
      });
      await lease.release();
    } finally {
      await host.close();
    }
  });
});

it('waits for the pending package acquisition before confirming host shutdown', async () => {
  const host = new HarnessHost({ export() {} });
  const entered = deferred<void>();
  const resume = deferred<void>();
  const source = spec(() => {});
  let releases = 0;
  const preparing = host.prepare({
    ...source,
    moduleResolver: {
      ...source.moduleResolver,
      retain: async () => {
        entered.resolve();
        await resume.promise;
        return async () => {
          releases++;
        };
      }
    }
  });
  await entered.promise;
  const closing = host.close();
  try {
    await expect(host.prepare(source)).rejects.toThrow('宿主已关闭。');
  } finally {
    resume.resolve();
  }
  const generation = await preparing;
  expect(await closing).toMatchObject([{ generationId: generation.id, released: true }]);
  expect(releases).toBe(1);
  expect(host.listGenerations()).toEqual([]);
});
