import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  AgentRunService,
  InMemoryRunStore,
  PgRunStore,
  LocalTrustedTarget,
  ReferenceMaterialChangedError,
  type RunStore,
  type ModelGenerateRequest
} from '@keeco/agent-runtime';

for (const backend of ['memory', 'pg'])
  describe.skipIf(backend === 'pg' && !existsSync('.local/test-database.yaml'))(
    `saved context recovery: ${backend}`,
    () => {
      const schema = `saved_context_${randomBytes(8).toString('hex')}`;
      let pool: ReturnType<typeof createPool> | undefined;
      beforeAll(async () => {
        if (backend !== 'pg') return;
        const config = await loadConfig('.local/test-database.yaml');
        pool = createPool({ ...config.database!, schema }, () => {});
        await migrateTestSchema(pool, schema);
      }, 60000);
      afterAll(async () => {
        if (pool) {
          await dropTestSchema(pool, schema);
          await pool.end();
        }
      });

      function fixture() {
        const store: RunStore = pool ? new PgRunStore(pool) : new InMemoryRunStore();
        const composer = new AgentContextService(
          new Context(),
          agentContextConfigSchema.parse({ contributorTimeoutMs: 1000 })
        );
        let revision = 1;
        let denied = false;
        composer.addContributor({
          id: 'memory',
          version: '1',
          contribute: async () => (revision === 0 ? '' : `revision-${revision}`),
          async validate(_request, content) {
            if (denied) throw new Error('memory_authority_revoked');
            if (content !== (revision === 0 ? '' : `revision-${revision}`))
              throw new ReferenceMaterialChangedError('memory');
          }
        });
        const effect = vi.fn(async () => ({ text: 'original tool result' }));
        const generate = vi.fn(async (_request: ModelGenerateRequest) =>
          generate.mock.calls.length === 1
            ? { content: null, toolCalls: [{ id: 'tool-once', name: 'effect', arguments: '{}' }] }
            : { content: 'complete', toolCalls: [] }
        );
        const target = new LocalTrustedTarget({ id: 'fixture', generate }, [
          { id: 'effect', version: '1.0.0', sideEffect: 'none', run: effect }
        ]);
        let clock = Date.now();
        const makeService = (activeStore: RunStore) =>
          new AgentRunService({
            store: activeStore,
            context: composer,
            targets: [target],
            authority: 'test',
            scope: { tenantId: 'tenant', workspaceId: 'workspace' },
            now: () => new Date(clock)
          });
        const service = makeService(store);
        async function submit(budget?: { maxAttemptsPerCall: number }) {
          const result = await service.submit({
            idempotencyKey: randomBytes(8).toString('hex'),
            prompt: 'Preserve the original goal',
            tools: ['effect'],
            ...(budget ? { budget } : {})
          });
          if (result.outcome === 'refused') throw new Error(result.reason);
          return result.run.id;
        }
        return {
          store,
          composer,
          service,
          generate,
          effect,
          target,
          submit,
          now: () => new Date(clock),
          advance: (ms: number) => {
            clock += ms;
          },
          restart: () => {
            const resumedStore = pool ? new PgRunStore(pool) : store;
            return { service: makeService(resumedStore), store: resumedStore };
          },
          change: () => {
            revision++;
          },
          clear: () => {
            revision = 0;
          },
          revoke: () => {
            denied = true;
          }
        };
      }

      it('coalesces concurrent assembly without duplicating the persisted model intent', async () => {
        const f = fixture();
        const original = f.composer.assemble.bind(f.composer);
        let release!: () => void;
        let entered!: (runId: string) => void;
        const blocked = new Promise<void>((resolve) => {
          release = resolve;
        });
        const started = new Promise<string>((resolve) => {
          entered = resolve;
        });
        const assemble = vi
          .spyOn(f.composer, 'assemble')
          .mockImplementationOnce(async (request) => {
            entered(request.runId);
            await blocked;
            return original(request);
          });
        try {
          const submitting = f.submit();
          const id = await started;
          const competitors = [f.service.step(id), f.service.step(id)];
          // Allow both readers to reach the blocked assembly before releasing it.
          await new Promise((resolve) => setTimeout(resolve, 30));
          release();
          await Promise.all([submitting, ...competitors]);
          expect(assemble).toHaveBeenCalledOnce();
          expect(await f.store.listCalls(id)).toHaveLength(1);
          await f.service.dispatchAll();
          expect((await f.store.getRun(id))?.status).toBe('succeeded');
          expect(f.generate).toHaveBeenCalledTimes(2);
          expect(f.effect).toHaveBeenCalledOnce();
        } finally {
          release();
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it('recovery reuses a queued intent but dispatch still rereads changed context', async () => {
        const f = fixture();
        const assemble = vi.spyOn(f.composer, 'assemble');
        try {
          const id = await f.submit();
          expect(assemble).toHaveBeenCalledOnce();
          const firstCall = (await f.store.listCalls(id))[0]!;
          const restarted = f.restart();
          for (let poll = 0; poll < 3; poll++) await restarted.service.recover();
          expect(assemble).toHaveBeenCalledOnce();
          expect((await f.store.listCalls(id)).map((call) => call.id)).toEqual([firstCall.id]);
          f.change();
          await restarted.service.dispatchAll();
          expect((await f.store.getRun(id))?.status).toBe('succeeded');
          expect(f.generate.mock.calls[0]![0].transcript[0]!.content).toContain('revision-2');
          expect((await f.store.listCalls(id))[0]!.attemptCount).toBe(1);
          expect(f.effect).toHaveBeenCalledOnce();
        } finally {
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it('reassembles persisted inputs without another attempt or replaying completed tools', async () => {
        const f = fixture();
        const commit = f.store.commitDriver.bind(f.store);
        vi.spyOn(f.store, 'commitDriver').mockImplementation(async (input) => {
          const result = await commit(input);
          if (result.outcome === 'committed' && result.calls.some((c) => c.kind === 'model'))
            f.change();
          return result;
        });
        try {
          const id = await f.submit();
          await f.service.dispatchAll();
          expect((await f.store.getRun(id))?.status).toBe('succeeded');
          expect((await f.store.getRun(id))?.usage).toMatchObject({
            callsCreated: 3,
            attemptsCreated: 3
          });
          expect(f.effect).toHaveBeenCalledOnce();
          expect(f.generate).toHaveBeenCalledTimes(2);
          expect(f.generate.mock.calls.map(([r]) => r.transcript[0]!.content)).toEqual([
            expect.stringContaining('revision-2'),
            expect.stringContaining('revision-3')
          ]);
          expect(f.generate.mock.calls[1]![0].transcript).toContainEqual(
            expect.objectContaining({ role: 'tool', content: 'original tool result' })
          );
          const calls = await f.store.listCalls(id);
          expect(calls).toHaveLength(3);
          expect(calls.every((c) => c.attemptCount === 1)).toBe(true);
          expect(
            calls
              .filter((c) => c.kind === 'model')
              .every((c) => (c.input.modelDispatch as { started: boolean }).started)
          ).toBe(true);
          const events = (await f.store.listEvents(id, 0, 100)).events.filter(
            (e) => e.type === 'context.input_reassembled'
          );
          expect(events).toHaveLength(2);
          expect(events[0]!.payload.previousInputDigest).toMatch(/^sha256:/);
          expect(JSON.stringify(events)).not.toContain('revision-1');
          expect(
            JSON.stringify(calls.find((c) => c.kind === 'model')!.input.modelDispatch)
          ).toContain('revision-1');
          if (pool) expect(await new PgRunStore(pool).listCalls(id)).toEqual(calls);
        } finally {
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it.each(['revoked', 'executor-entered'] as const)(
        'refuses %s without an automatic replay',
        async (mode) => {
          const f = fixture();
          try {
            const id = await f.submit();
            if (mode === 'revoked') f.revoke();
            else {
              const execute = f.target.execute.bind(f.target);
              vi.spyOn(f.target, 'execute').mockImplementation(async (...args) => {
                f.change();
                return execute(...args);
              });
            }
            await f.service.dispatchAll();
            expect(f.generate).not.toHaveBeenCalled();
            expect(f.effect).not.toHaveBeenCalled();
            expect((await f.store.getRun(id))?.status).toBe('failed');
            expect(
              (await f.store.listEvents(id, 0, 100)).events.filter(
                (e) => e.type === 'context.input_reassembled'
              )
            ).toHaveLength(0);
          } finally {
            await f.service.quiesce();
            f.composer.release();
          }
        }
      );

      it.each(['claimed', 'revised', 'entered'] as const)(
        'recovers a %s call using only durable dispatch proof',
        async (phase) => {
          const f = fixture();
          let resumed: ReturnType<typeof f.restart> | undefined;
          try {
            const id = await f.submit();
            const first = (await f.store.claimDispatch({
              workerId: 'before-crash',
              leaseTtlMs: 1000,
              now: f.now()
            }))!;
            expect(first.run.id).toBe(id);
            let saved = first.call;
            const base = {
              attemptId: first.attempt.id,
              generation: first.attempt.generation,
              driverVersion: first.run.driverVersion,
              now: f.now()
            };
            if (phase === 'revised') {
              const { modelDispatch: _dispatch, ...payload } = first.call.input;
              saved = (await f.store.transitionModelInput!({
                ...base,
                expectedInput: saved.input,
                action: { kind: 'replace', sourceId: 'memory', input: payload }
              }))!;
            }
            if (phase === 'entered')
              saved = (await f.store.transitionModelInput!({
                ...base,
                expectedInput: saved.input,
                action: { kind: 'begin' }
              }))!;
            await f.service.quiesce();
            f.change();
            f.advance(1200);
            resumed = f.restart();
            const recovered = await resumed.store.recoverExpired({ now: f.now(), limit: 10 });
            expect(recovered).toContainEqual({
              action: 're-dispatched',
              runId: id,
              callId: saved.id
            });
            // A late worker cannot change the old input even though its lease generation matches.
            expect(
              await resumed.store.transitionModelInput!({
                ...base,
                now: f.now(),
                expectedInput: saved.input,
                action: { kind: 'begin' }
              })
            ).toBeNull();
            await resumed.service.dispatchAll();
            const current = (await resumed.store.listCalls(id)).find((c) => c.id === saved.id)!;
            expect(current.attemptCount).toBe(2);
            if (phase === 'entered') {
              expect(f.generate).not.toHaveBeenCalled();
              expect((await resumed.store.getRun(id))?.status).toBe('failed');
            } else {
              expect((await resumed.store.getRun(id))?.status).toBe('succeeded');
              expect(f.generate).toHaveBeenCalledTimes(2);
              expect(f.effect).toHaveBeenCalledOnce();
              expect(f.generate.mock.calls[0]![0].transcript[0]!.content).toContain('revision-2');
              expect(current.input.modelDispatch).toMatchObject({
                version: 'model-dispatch-v1',
                started: true,
                revisions: phase === 'revised' ? 2 : 1
              });
            }
          } finally {
            await resumed?.service.quiesce();
            await f.service.quiesce();
            f.composer.release();
          }
        }
      );

      it('does not mistake an unversioned recovered input for evidence of non-execution', async () => {
        const f = fixture();
        let resumed: ReturnType<typeof f.restart> | undefined;
        try {
          const commit = f.store.commitDriver.bind(f.store);
          vi.spyOn(f.store, 'commitDriver').mockImplementation((input) =>
            commit({
              ...input,
              calls: input.calls.map((call) => {
                const { modelDispatch: _dispatch, ...original } = call.input;
                return { ...call, input: original };
              })
            })
          );
          const id = await f.submit();
          await f.store.claimDispatch({ workerId: 'legacy-crash', leaseTtlMs: 1000, now: f.now() });
          await f.service.quiesce();
          f.change();
          f.advance(1200);
          resumed = f.restart();
          await resumed.store.recoverExpired({ now: f.now(), limit: 10 });
          await resumed.service.dispatchAll();
          expect(f.generate).not.toHaveBeenCalled();
          expect((await resumed.store.getRun(id))?.status).toBe('failed');
        } finally {
          await resumed?.service.quiesce();
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it('still seals executor entry when the refreshed material becomes empty', async () => {
        const f = fixture();
        try {
          const id = await f.submit();
          f.clear();
          await f.service.dispatchAll();
          expect((await f.store.getRun(id))?.status).toBe('succeeded');
          const first = (await f.store.listCalls(id)).find((call) => call.kind === 'model')!;
          expect(first.input.modelDispatch).toMatchObject({ started: true, revisions: 1 });
          expect(
            f.generate.mock.calls[0]![0].transcript.some((entry) =>
              entry.content.includes('revision-1')
            )
          ).toBe(false);
        } finally {
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it('refreshes memory added after an empty context was saved', async () => {
        const f = fixture();
        try {
          f.clear();
          const id = await f.submit();
          f.change();
          await f.service.dispatchAll();
          expect((await f.store.getRun(id))?.status).toBe('succeeded');
          expect(
            f.generate.mock.calls[0]![0].transcript.some((entry) =>
              entry.content.includes('revision-1')
            )
          ).toBe(true);
          expect(f.effect).toHaveBeenCalledOnce();
        } finally {
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it('refuses a versioned input when a replacement store lacks the dispatch protocol', async () => {
        const f = fixture();
        try {
          const id = await f.submit();
          Object.defineProperty(f.store, 'transitionModelInput', { value: undefined });
          await f.service.dispatchAll();
          expect(f.generate).not.toHaveBeenCalled();
          expect((await f.store.getRun(id))?.status).toBe('failed');
        } finally {
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it('retains the attempt budget when recovering a provably unsent call', async () => {
        const f = fixture();
        let resumed: ReturnType<typeof f.restart> | undefined;
        try {
          const id = await f.submit({ maxAttemptsPerCall: 1 });
          await f.store.claimDispatch({ workerId: 'crashed', leaseTtlMs: 1000, now: f.now() });
          await f.service.quiesce();
          f.advance(1200);
          f.change();
          resumed = f.restart();
          await resumed.service.recover();
          await resumed.service.dispatchAll();
          expect(f.generate).not.toHaveBeenCalled();
          expect((await resumed.store.getRun(id))?.status).toBe('failed');
          expect((await resumed.store.listCalls(id))[0]?.attemptCount).toBe(1);
        } finally {
          await resumed?.service.quiesce();
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it('does not recover a candidate whose lease was renewed before the locked read', async () => {
        const f = fixture();
        try {
          const id = await f.submit();
          const claim = (await f.store.claimDispatch({
            workerId: 'live',
            leaseTtlMs: 1000,
            now: f.now()
          }))!;
          const future = new Date(f.now().getTime() + 20000);
          if (pool) {
            const blocker = await pool.connect();
            try {
              await blocker.query('BEGIN');
              const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
                .rows[0]!.pid;
              await blocker.query('SELECT 1 FROM agent_attempts WHERE id=$1 FOR UPDATE', [
                claim.attempt.id
              ]);
              const recovering = f.store.recoverExpired({
                now: new Date(f.now().getTime() + 1200),
                limit: 10
              });
              try {
                await expect
                  .poll(
                    async () =>
                      (
                        await pool!.query<{ blocked: boolean }>(
                          'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked',
                          [pid]
                        )
                      ).rows[0]!.blocked
                  )
                  .toBe(true);
                await blocker.query('UPDATE agent_attempts SET lease_expires_at=$2 WHERE id=$1', [
                  claim.attempt.id,
                  future
                ]);
                await blocker.query('COMMIT');
                expect(await recovering).toContainEqual({ action: 'skipped', runId: id });
              } finally {
                await blocker.query('ROLLBACK');
                await recovering;
              }
            } finally {
              blocker.release();
            }
          } else {
            let renewal: Promise<boolean> | undefined;
            const recovered = await f.store.recoverExpired({
              now: new Date(f.now().getTime() + 1200),
              limit: 10,
              canServeRun: () => {
                renewal ??= f.store.renewDispatchLease({
                  attemptId: claim.attempt.id,
                  generation: claim.attempt.generation,
                  now: new Date(f.now().getTime() + 999),
                  leaseTtlMs: 20000
                });
                return true;
              }
            });
            expect(await renewal).toBe(true);
            expect(recovered).toContainEqual({ action: 'skipped', runId: id });
          }
          expect((await f.store.listCalls(id))[0]?.status).toBe('dispatched');
          expect(
            await f.store.transitionModelInput!({
              attemptId: claim.attempt.id,
              generation: claim.attempt.generation,
              driverVersion: claim.run.driverVersion,
              expectedInput: claim.call.input,
              action: { kind: 'begin' },
              now: new Date(f.now().getTime() + 1200)
            })
          ).not.toBeNull();
        } finally {
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it('bounds repeated persisted revisions without consuming model or tool attempts', async () => {
        const f = fixture();
        try {
          const id = await f.submit();
          f.change();
          const transition = f.store.transitionModelInput!.bind(f.store);
          vi.spyOn(f.store, 'transitionModelInput').mockImplementation(async (input) => {
            const result = await transition(input);
            if (input.action.kind === 'replace' && result) f.change();
            return result;
          });
          await f.service.dispatchAll();
          expect(f.generate).not.toHaveBeenCalled();
          expect(f.effect).not.toHaveBeenCalled();
          expect((await f.store.getRun(id))?.status).toBe('failed');
          const calls = await f.store.listCalls(id);
          expect(calls).toHaveLength(1);
          expect(calls[0]!.attemptCount).toBe(1);
          expect(calls[0]!.input.modelDispatch).toMatchObject({ started: false, revisions: 2 });
          expect(
            (await f.store.listEvents(id, 0, 100)).events.filter(
              (e) => e.type === 'context.input_reassembled'
            )
          ).toHaveLength(2);
        } finally {
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it('does not commit a revised input after concurrent cancellation', async () => {
        const f = fixture();
        try {
          const id = await f.submit();
          f.change();
          const transition = f.store.transitionModelInput!.bind(f.store);
          vi.spyOn(f.store, 'transitionModelInput').mockImplementation(async (input) => {
            if (input.action.kind === 'replace') await f.store.cancelRun(id, new Date());
            return transition(input);
          });
          await f.service.dispatchAll();
          expect(f.generate).not.toHaveBeenCalled();
          expect((await f.store.getRun(id))?.status).toBe('canceled');
          expect(
            (await f.store.listEvents(id, 0, 100)).events.filter(
              (e) => e.type === 'context.input_reassembled'
            )
          ).toHaveLength(0);
        } finally {
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it('uses the original dispatch deadline while a preflight validator stalls', async () => {
        const f = fixture();
        try {
          const id = await f.submit();
          const claim = f.store.claimDispatch.bind(f.store);
          vi.spyOn(f.store, 'claimDispatch').mockImplementation(async (input) => {
            const result = await claim(input);
            if (result) result.command.deadlineMs = 20;
            return result;
          });
          vi.spyOn(f.composer, 'validateReferences').mockImplementation(
            async () => new Promise<void>(() => {})
          );
          await f.service.dispatchAll();
          expect(f.generate).not.toHaveBeenCalled();
          expect((await f.store.getRun(id))?.status).toBe('failed');
          expect(
            (await f.store.listEvents(id, 0, 100)).events.filter(
              (e) => e.type === 'context.executor_entered'
            )
          ).toHaveLength(0);
        } finally {
          await f.service.quiesce();
          f.composer.release();
        }
      });

      it('rejects stale input CAS, expired leases and replacement after executor entry', async () => {
        const f = fixture();
        try {
          const id = await f.submit();
          const claim = await f.store.claimDispatch({
            workerId: 'test',
            leaseTtlMs: 60000,
            now: new Date()
          });
          expect(claim?.run.id).toBe(id);
          const c = claim!;
          const base = {
            attemptId: c.attempt.id,
            generation: c.attempt.generation,
            driverVersion: c.run.driverVersion,
            expectedInput: c.call.input,
            now: new Date()
          };
          expect(
            await f.store.transitionModelInput!({
              ...base,
              driverVersion: base.driverVersion + 1,
              action: { kind: 'begin' }
            })
          ).toBeNull();
          expect(
            await f.store.transitionModelInput!({
              ...base,
              expectedInput: {},
              action: { kind: 'begin' }
            })
          ).toBeNull();
          expect(
            await f.store.transitionModelInput!({
              ...base,
              now: new Date(Date.now() + 120000),
              action: { kind: 'begin' }
            })
          ).toBeNull();
          const outcomes = await Promise.all(
            [0, 1].map(() => f.store.transitionModelInput!({ ...base, action: { kind: 'begin' } }))
          );
          expect(outcomes.filter(Boolean)).toHaveLength(1);
          const entered = outcomes.find(Boolean)!;
          expect(
            await f.store.transitionModelInput!({
              ...base,
              expectedInput: entered.input,
              action: { kind: 'replace', sourceId: 'memory', input: c.call.input }
            })
          ).toBeNull();
          expect(
            (await f.store.listEvents(id, 0, 100)).events.filter(
              (e) => e.type === 'context.executor_entered'
            )
          ).toHaveLength(1);
        } finally {
          await f.service.quiesce();
          f.composer.release();
        }
      });
    }
  );
