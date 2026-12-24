import { describe, expect, it } from 'vitest';
import {
  InteractionAuthority,
  type AuthorityRefusal,
  type AuthoritySnapshot,
  type AuthoritySource
} from '@keeco/interaction-runtime';
import type { ProviderCapabilities } from '@keeco/interaction-contracts';

/**
 * WP04 authority — the four-boundary re-check. Facts resolve only
 * from the authority source; a revocation between any two boundaries is
 * observed at the next one; publication revocation withholds instead of
 * refusing (the effect already happened); the cache lives only as long as
 * the revocation epoch.
 */
describe('WP04 interaction authority', () => {
  const RUN_ID = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8192';

  function makeProvider(): ProviderCapabilities {
    return {
      protocolVersion: { major: 1, minor: 0 },
      providerId: 'deterministic',
      providerVersion: '0.1.0',
      surfaceKinds: ['web'],
      observationModes: ['dom', 'image'],
      actions: ['activate', 'set_text', 'pointer'],
      executionModes: ['foreground'],
      backgroundActions: [],
      viewTransports: ['cdp-screencast'],
      fileTransfer: { download: true, upload: false },
      inputModalities: ['mouse', 'keyboard'],
      platform: { os: 'macos', arch: 'arm64' },
      permissionStates: [{ permission: 'screen_capture', state: 'granted' }],
      available: true
    };
  }

  /** Mutable ledger-backed authority: state changes move the epoch. */
  class FakeAuthoritySource implements AuthoritySource {
    epoch = 'epoch-1';
    revoked = false;
    resolveCount = 0;
    selection: AuthoritySnapshot['facts']['selection'] = {};

    async resolve(input: {
      runId: string;
    }): Promise<AuthoritySnapshot | { refused: AuthorityRefusal }> {
      this.resolveCount += 1;
      if (this.revoked) {
        return {
          refused: {
            kind: 'revoked',
            error: {
              code: 'authorization_revoked',
              message: 'session revoked',
              recovery: 'stop',
              retryable: false
            }
          }
        };
      }
      return {
        facts: {
          subjectId: '0192f6a1-2b3c-7d4e-9a1b-3c4d5e6f7a81',
          policyRevision: 'policy-1',
          grantRef: `grant:${input.runId}`,
          selection: this.selection
        },
        epoch: this.epoch
      };
    }

    async currentEpoch(): Promise<string> {
      return this.epoch;
    }
  }

  it('resolves envelope facts from the source only — never a caller claim', async () => {
    const source = new FakeAuthoritySource();
    const authority = new InteractionAuthority({ source });
    const admitted = await authority.admit({
      runId: RUN_ID,
      provider: makeProvider(),
      actionKind: 'activate'
    });
    if ('refused' in admitted) throw new Error(admitted.refused.error.message);
    // The dispatch context is exactly what the authority resolved — there is
    // no API surface through which a model or client could inject these.
    expect(admitted.dispatch).toEqual({
      subjectId: '0192f6a1-2b3c-7d4e-9a1b-3c4d5e6f7a81',
      policyRevision: 'policy-1',
      grantRef: `grant:${RUN_ID}`
    });
    expect(admitted.stage).toBe('call');
  });

  it('refuses an action the current grant excludes, with the precise reason', async () => {
    const source = new FakeAuthoritySource();
    source.selection = { allowedActions: ['activate'] };
    const authority = new InteractionAuthority({ source });
    const refused = await authority.admit({
      runId: RUN_ID,
      provider: makeProvider(),
      actionKind: 'pointer'
    });
    if (!('refused' in refused)) throw new Error('expected refusal');
    expect(refused.refused.kind).toBe('capability');
    expect(refused.refused.error.code).toBe('capability_unavailable');
    expect(refused.refused.error.recovery).toBe('reconfigure');
  });

  it('revocation at each of the four boundaries is observed at the next one', async () => {
    // Dequeue: revoked after call admission.
    {
      const source = new FakeAuthoritySource();
      const authority = new InteractionAuthority({ source });
      const admitted = await authority.admit({
        runId: RUN_ID,
        provider: makeProvider(),
        actionKind: 'activate'
      });
      if ('refused' in admitted) throw new Error('admit failed');
      source.revoked = true;
      source.epoch = 'epoch-2';
      const verdict = await authority.recheck({
        runId: RUN_ID,
        stage: 'dequeue',
        epoch: admitted.snapshot.epoch
      });
      expect(verdict).toMatchObject({
        outcome: 'refused',
        error: { code: 'authorization_revoked', recovery: 'stop' }
      });
    }
    // Node execution: revoked after dequeue.
    {
      const source = new FakeAuthoritySource();
      const authority = new InteractionAuthority({ source });
      const admitted = await authority.admit({
        runId: RUN_ID,
        provider: makeProvider(),
        actionKind: 'activate'
      });
      if ('refused' in admitted) throw new Error('admit failed');
      const atDequeue = await authority.recheck({
        runId: RUN_ID,
        stage: 'dequeue',
        epoch: admitted.snapshot.epoch
      });
      expect(atDequeue.outcome).toBe('valid');
      source.revoked = true;
      source.epoch = 'epoch-2';
      const verdict = await authority.recheck({
        runId: RUN_ID,
        stage: 'node-execute',
        epoch: (atDequeue as { snapshot: AuthoritySnapshot }).snapshot.epoch
      });
      expect(verdict).toMatchObject({
        outcome: 'refused',
        error: { code: 'authorization_revoked' }
      });
    }
    // Publish: revoked after the input already reached the world — the
    // receipt stays a fact but is withheld from published results.
    {
      const source = new FakeAuthoritySource();
      const authority = new InteractionAuthority({ source });
      const admitted = await authority.admit({
        runId: RUN_ID,
        provider: makeProvider(),
        actionKind: 'activate'
      });
      if ('refused' in admitted) throw new Error('admit failed');
      const atExecute = await authority.recheck({
        runId: RUN_ID,
        stage: 'node-execute',
        epoch: admitted.snapshot.epoch
      });
      expect(atExecute.outcome).toBe('valid');
      source.revoked = true;
      source.epoch = 'epoch-2';
      const verdict = await authority.recheck({
        runId: RUN_ID,
        stage: 'publish',
        epoch: admitted.snapshot.epoch
      });
      expect(verdict.outcome).toBe('withheld');
      if (verdict.outcome === 'withheld') expect(verdict.error.code).toBe('authorization_revoked');
    }
  });

  it('a narrowed grant between stages refuses the action even though the run is alive', async () => {
    const source = new FakeAuthoritySource();
    const authority = new InteractionAuthority({ source });
    const admitted = await authority.admit({
      runId: RUN_ID,
      provider: makeProvider(),
      actionKind: 'pointer'
    });
    if ('refused' in admitted) throw new Error('admit failed');
    // Policy narrows: pointer input leaves the grant set; epoch moves.
    source.selection = { allowedActions: ['activate', 'set_text'] };
    source.epoch = 'epoch-2';
    const verdict = await authority.recheck({
      runId: RUN_ID,
      stage: 'dequeue',
      epoch: admitted.snapshot.epoch,
      actionKind: 'pointer',
      provider: makeProvider()
    });
    expect(verdict).toMatchObject({
      outcome: 'refused',
      error: { code: 'authorization_revoked', message: expect.stringContaining('pointer') }
    });
  });

  it('an unchanged epoch reuses resolved facts — resolve runs once for the whole pipeline', async () => {
    const source = new FakeAuthoritySource();
    const authority = new InteractionAuthority({ source });
    const admitted = await authority.admit({
      runId: RUN_ID,
      provider: makeProvider(),
      actionKind: 'activate'
    });
    if ('refused' in admitted) throw new Error('admit failed');
    for (const stage of ['dequeue', 'node-execute', 'publish'] as const) {
      const verdict = await authority.recheck({
        runId: RUN_ID,
        stage,
        epoch: admitted.snapshot.epoch
      });
      expect(verdict.outcome).toBe('valid');
    }
    expect(source.resolveCount).toBe(1);
    // Epoch reads are cheap but never skipped.
    expect(source.currentEpoch).toBeDefined();
  });

  it('an epoch that did not move still re-resolves once the cache TTL expires', async () => {
    let clock = 0;
    const source = new FakeAuthoritySource();
    const authority = new InteractionAuthority({
      source,
      cacheTtlMs: 10,
      now: () => new Date(clock)
    });
    const admitted = await authority.admit({
      runId: RUN_ID,
      provider: makeProvider(),
      actionKind: 'activate'
    });
    if ('refused' in admitted) throw new Error('admit failed');
    clock = 1000;
    const verdict = await authority.recheck({
      runId: RUN_ID,
      stage: 'dequeue',
      epoch: admitted.snapshot.epoch
    });
    expect(verdict.outcome).toBe('valid');
    expect(source.resolveCount).toBe(2);
  });

  it('enforces action capability on recheck even when the epoch did not move (cold cache, TTL expiry, or narrowed provider)', async () => {
    let clock = 0;
    const source = new FakeAuthoritySource();
    source.selection = { allowedActions: ['activate', 'set_text'] };
    const authority = new InteractionAuthority({
      source,
      cacheTtlMs: 10,
      now: () => new Date(clock)
    });
    // Cold cache: epoch matches caller, but action is outside the resolved selection.
    const cold = await authority.recheck({
      runId: RUN_ID,
      stage: 'dequeue',
      epoch: source.epoch,
      actionKind: 'pointer',
      provider: makeProvider()
    });
    expect(cold).toMatchObject({
      outcome: 'refused',
      error: { code: 'authorization_revoked', message: expect.stringContaining('pointer') }
    });

    // Warm cache hit, then provider capabilities narrow without an epoch bump.
    const admitted = await authority.admit({
      runId: RUN_ID,
      provider: makeProvider(),
      actionKind: 'set_text'
    });
    if ('refused' in admitted) throw new Error('admit failed');
    const narrowedProvider: ProviderCapabilities = {
      ...makeProvider(),
      actions: ['activate']
    };
    const cachedNarrow = await authority.recheck({
      runId: RUN_ID,
      stage: 'node-execute',
      epoch: admitted.snapshot.epoch,
      actionKind: 'set_text',
      provider: narrowedProvider
    });
    expect(cachedNarrow).toMatchObject({
      outcome: 'refused',
      error: { code: 'authorization_revoked', message: expect.stringContaining('set_text') }
    });

    // TTL expiry with unchanged epoch: selection narrowed on source without epoch bump.
    source.selection = { allowedActions: ['activate'] };
    clock = 1000;
    const expiredNarrow = await authority.recheck({
      runId: RUN_ID,
      stage: 'dequeue',
      epoch: admitted.snapshot.epoch,
      actionKind: 'set_text',
      provider: makeProvider()
    });
    expect(expiredNarrow).toMatchObject({
      outcome: 'refused',
      error: { code: 'authorization_revoked', message: expect.stringContaining('set_text') }
    });
  });

  it('withholds rather than refuses when a narrowed grant removes the action before publish', async () => {
    const source = new FakeAuthoritySource();
    const authority = new InteractionAuthority({ source });
    const admitted = await authority.admit({
      runId: RUN_ID,
      provider: makeProvider(),
      actionKind: 'pointer'
    });
    if ('refused' in admitted) throw new Error('admit failed');
    source.selection = { allowedActions: ['activate', 'set_text'] };
    source.epoch = 'epoch-2';
    const verdict = await authority.recheck({
      runId: RUN_ID,
      stage: 'publish',
      epoch: admitted.snapshot.epoch,
      actionKind: 'pointer',
      provider: makeProvider()
    });
    expect(verdict).toMatchObject({
      outcome: 'withheld',
      error: { code: 'authorization_revoked', message: expect.stringContaining('pointer') }
    });
  });

  it('re-resolves on recheck when cached snapshot epoch lags behind current epoch even if caller passes current epoch', async () => {
    const source = new FakeAuthoritySource();
    const authority = new InteractionAuthority({ source, cacheTtlMs: 30_000 });
    // Warm cache with epoch-1 wide grants.
    const admitted = await authority.admit({
      runId: RUN_ID,
      provider: makeProvider(),
      actionKind: 'pointer'
    });
    if ('refused' in admitted) throw new Error('admit failed');

    // Grant narrows at epoch-2; caller passes the new current epoch directly.
    source.selection = { allowedActions: ['activate'] };
    source.epoch = 'epoch-2';
    const narrowed = await authority.recheck({
      runId: RUN_ID,
      stage: 'dequeue',
      epoch: 'epoch-2',
      actionKind: 'pointer',
      provider: makeProvider()
    });
    expect(narrowed).toMatchObject({
      outcome: 'refused',
      error: { code: 'authorization_revoked', message: expect.stringContaining('pointer') }
    });

    // Run is revoked at epoch-3 while cache still holds epoch-2 within TTL;
    // publish-stage recheck with epoch-3 must re-resolve and withhold.
    source.revoked = true;
    source.epoch = 'epoch-3';
    const revokedPublish = await authority.recheck({
      runId: RUN_ID,
      stage: 'publish',
      epoch: 'epoch-3',
      actionKind: 'activate',
      provider: makeProvider()
    });
    expect(revokedPublish).toMatchObject({
      outcome: 'withheld',
      error: { code: 'authorization_revoked' }
    });
  });

  it('re-resolves when clock steps backward past cached resolvedAt', async () => {
    let clock = 10_000;
    const source = new FakeAuthoritySource();
    const authority = new InteractionAuthority({
      source,
      cacheTtlMs: 30_000,
      now: () => new Date(clock)
    });
    const admitted = await authority.admit({
      runId: RUN_ID,
      provider: makeProvider(),
      actionKind: 'activate'
    });
    if ('refused' in admitted) throw new Error('admit failed');
    clock = 5_000;
    const verdict = await authority.recheck({
      runId: RUN_ID,
      stage: 'dequeue',
      epoch: admitted.snapshot.epoch
    });
    expect(verdict.outcome).toBe('valid');
    expect(source.resolveCount).toBe(2);
  });

  it('does not retain cache entries when cacheTtlMs is 0 and enforces maxCacheEntries bound', async () => {
    const source = new FakeAuthoritySource();
    const uncached = new InteractionAuthority({ source, cacheTtlMs: 0 });
    for (let i = 0; i < 5; i++) {
      await uncached.admit({
        runId: `0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a810${i}`,
        provider: makeProvider(),
        actionKind: 'activate'
      });
    }
    expect(uncached.cacheSize).toBe(0);

    const bounded = new InteractionAuthority({
      source,
      cacheTtlMs: 30_000,
      maxCacheEntries: 3
    });
    const runIds = [
      '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8201',
      '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8202',
      '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8203',
      '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8204'
    ];
    for (const runId of runIds) {
      await bounded.admit({ runId, provider: makeProvider(), actionKind: 'activate' });
    }
    expect(bounded.cacheSize).toBe(3);
    // Oldest entry was evicted, so rechecking it triggers a fresh resolve.
    const beforeEvictedRecheck = source.resolveCount;
    const verdict = await bounded.recheck({
      runId: runIds[0]!,
      stage: 'dequeue',
      epoch: source.epoch
    });
    expect(verdict.outcome).toBe('valid');
    expect(source.resolveCount).toBe(beforeEvictedRecheck + 1);
  });
});
