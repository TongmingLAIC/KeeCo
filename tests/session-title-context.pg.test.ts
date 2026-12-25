import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { existsSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  SessionContextService,
  SessionItemProjection,
  SessionRunProjection,
  SessionTitles,
  firstInputTextOf
} from '@keeco/session';
import { fixture, owner, scope } from './helpers/session-question-fixture.js';

for (const pg of [false, true]) {
  const suite = pg && !existsSync('.local/test-database.yaml') ? describe.skip : describe;
  suite(`D3/D6 title provenance and turn forks (${pg ? 'PostgreSQL' : 'memory'})`, () => {
    it('keeps generated titles eligible for regeneration after reading persisted provenance', async () => {
      const h = await fixture(pg);
      const titles = new SessionTitles({ store: h.store });
      for (const [index, title] of ['季度复盘', '季度收入与成本复盘'].entries()) {
        await expect(
          titles.rename(scope, owner, h.sessionId, {
            title,
            source: 'auto',
            eventId: `generated:${index}`
          })
        ).resolves.toMatchObject({ outcome: 'renamed' });
        const restored = (await h.store.getSession(scope, h.sessionId))!;
        expect(restored.titleSource).toBe('auto');
        expect(await titles.isAutomatic(scope, restored)).toBe(true);
      }
    });

    it.each(['新会话', '原始问题'])(
      'protects an explicit human title equal to %s across an announcement failure',
      async (title) => {
        const h = await fixture(pg);
        const titles = new SessionTitles({
          store: h.store,
          firstInputText: async () => '原始问题'
        });
        const append = vi
          .spyOn(h.store, 'appendEvents')
          .mockRejectedValueOnce(new Error('lost announcement'));
        const intent = { title, source: 'manual' as const, eventId: 'human-title' };
        await expect(titles.rename(scope, owner, h.sessionId, intent)).rejects.toThrow(
          'lost announcement'
        );
        append.mockRestore();
        expect(
          await titles.isAutomatic(scope, (await h.store.getSession(scope, h.sessionId))!)
        ).toBe(false);
        await expect(
          titles.rename(scope, owner, h.sessionId, {
            title: 'model replacement',
            source: 'requested',
            eventId: 'model'
          })
        ).resolves.toMatchObject({ outcome: 'kept', reason: 'chosen_by_person' });
        await titles.rename(scope, owner, h.sessionId, intent);
        await titles.rename(scope, owner, h.sessionId, intent);
        const events = (
          await h.store.listEvents(scope, h.sessionId, { afterSeq: -1 })
        ).events.filter((e) => e.type === 'session.renamed');
        expect(events).toHaveLength(1);
        expect(events[0]?.payload).toMatchObject({ title, source: 'manual' });
      }
    );

    it('records a manual choice even when the title text does not change', async () => {
      const h = await fixture(pg);
      const titles = new SessionTitles({
        store: h.store,
        firstInputText: firstInputTextOf(h.admission)
      });
      await titles.rename(scope, owner, h.sessionId, {
        title: '新会话',
        source: 'auto',
        eventId: 'auto'
      });
      await titles.rename(scope, owner, h.sessionId, {
        title: '新会话',
        source: 'manual',
        eventId: 'human'
      });
      await expect(
        titles.rename(scope, owner, h.sessionId, {
          title: 'replacement',
          source: 'auto',
          eventId: 'next'
        })
      ).resolves.toMatchObject({ outcome: 'kept', reason: 'chosen_by_person' });
    });

    it('forks three complete answers when input four was queued before answer three settled', async () => {
      const h = await fixture(pg);
      const outputs = new Map<string, string>();
      const projection = new SessionRunProjection({ store: h.store, admission: h.admission });
      const items = new SessionItemProjection({ store: h.store });
      const context = new SessionContextService({
        recordedResults: recordedResultFacts,
        store: h.store,
        admission: h.admission,
        runs: { getRun: async (_tenant, runId) => ({ runId, output: outputs.get(runId) ?? null }) }
      });
      let sessionId: string | undefined;
      for (let seq = 1; seq <= 3; seq++) {
        const draft = await h.sessions.createDraft(scope.tenantId, owner);
        const accepted = await h.sessions.submit(scope, owner, {
          submissionToken: draft.submissionToken,
          ...(sessionId ? { sessionId } : {}),
          text: `问题${seq}`,
          kind: 'advance'
        });
        if (!accepted.ok) throw new Error(accepted.code);
        sessionId = accepted.sessionId;
        const runId = (await h.store.getSession(scope, sessionId))!.mainRunId!;
        if (seq === 3) {
          const next = await h.sessions.createDraft(scope.tenantId, owner);
          const queued = await h.sessions.submit(scope, owner, {
            submissionToken: next.submissionToken,
            sessionId,
            text: '排队问题4',
            kind: 'queue'
          });
          expect(queued).toMatchObject({ ok: true, disposition: 'queued' });
        }
        const output = `回答${seq}`;
        outputs.set(runId, output);
        await h.setStatus(runId, 'succeeded');
        await projection.projectRunSettlement(
          scope,
          sessionId,
          {
            runId,
            runRole: 'root',
            status: 'succeeded',
            output,
            sourceInputSeq: 1,
            answeringInputSeq: seq
          },
          h.now()
        );
      }
      await items.advance(scope, sessionId!);
      const fork = await context.forkContext(
        scope,
        sessionId!,
        { audience: 'members', historyFromInputSeq: 0 },
        { inputSeq: 3, placement: 'after' }
      );
      expect(
        fork?.context.filter((x) => x.role === 'input' || x.role === 'agent').map((x) => x.text)
      ).toEqual(['问题1', '回答1', '问题2', '回答2', '问题3', '回答3']);
    });
  });
}
