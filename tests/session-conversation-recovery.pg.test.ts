import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { allowedSessionApplication } from './helpers/session-application.js';
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isEntityId } from '@keeco/ids';
import Fastify from 'fastify';
import {
  SessionContextService,
  SessionItemProjection,
  SessionRunProjection,
  recoveryDedupeKey,
  type RecoverConversationCommand
} from '@keeco/session';
import { fixture, owner, scope } from './helpers/session-question-fixture.js';
import { registerSessionRoutes } from '../apps/api/src/sessions.js';
import { logPgFailures } from './helpers/log-pg-failures.js';

// The host reports a database failure by code only; name the statement behind it.
logPgFailures();

for (const pg of [false, true]) {
  const suite = pg && !existsSync('.local/test-database.yaml') ? describe.skip : describe;
  suite(`conversation recovery (${pg ? 'PostgreSQL' : 'memory'})`, () => {
    async function setup() {
      const h = await fixture(pg);
      // The fixture's original question belongs to a separate session. Use
      // fresh ordinary-message sessions for recovery, without that workflow.
      const outputs = new Map<string, string>();
      const projection = new SessionItemProjection({ store: h.store });
      const runs = new SessionRunProjection({ store: h.store, admission: h.admission });
      const context = new SessionContextService({
        recordedResults: recordedResultFacts,
        store: h.store,
        admission: h.admission,
        runs: { getRun: async (_tenant, runId) => ({ runId, output: outputs.get(runId) ?? null }) }
      });
      let sessionId: string | undefined;
      async function send(text: string, settle = true) {
        const draft = await h.sessions.createDraft(scope.tenantId, owner);
        const result = await h.sessions.submit(scope, owner, {
          submissionToken: draft.submissionToken,
          ...(sessionId ? { sessionId } : {}),
          kind: 'advance',
          text
        });
        if (!result.ok) throw new Error(result.code);
        sessionId = result.sessionId;
        const runId = (await h.store.getSession(scope, sessionId))!.mainRunId!;
        if (settle) {
          outputs.set(runId, `回答：${text}`);
          await h.setStatus(runId, 'succeeded');
          await runs.projectRunSettlement(
            scope,
            sessionId,
            {
              runId,
              runRole: 'root',
              status: 'succeeded',
              output: `回答：${text}`,
              sourceInputSeq: 1,
              answeringInputSeq: result.inputSeq
            },
            h.now()
          );
        }
        await projection.advance(scope, sessionId);
        return { ...result, runId };
      }
      async function command(inputSeq: number): Promise<RecoverConversationCommand> {
        const s = (await h.store.getSession(scope, sessionId!))!;
        return {
          tenantId: scope.tenantId,
          sessionId: sessionId!,
          actorId: owner.id,
          inputSeq,
          expectedRevision: s.revision,
          expectedControlRevision: s.controlRevision,
          expectedPolicyRevision: s.policyRevision,
          expectedEventHead: await h.store.eventHead(scope, sessionId!)
        };
      }
      const texts = async () =>
        (await context.buildSnapshot(scope, sessionId!)).sections
          .filter((s) => s.role === 'input' || s.role === 'agent')
          .map((s) => s.text);
      return { ...h, projection, context, send, command, texts, id: () => sessionId! };
    }

    it('restores the same session, removes later context before paging, survives rebuild and accepts new work', async () => {
      const h = await setup();
      await h.send('第一问');
      const second = await h.send('第二问');
      await h.send('第三问');
      await h.context.compact(scope, h.id(), {
        throughSeq: await h.store.eventHead(scope, h.id()),
        summaryText: '包含未来第三问的摘要',
        actor: owner,
        now: h.now()
      });
      await h.projection.advance(scope, h.id());
      const cmd = await h.command(second.inputSeq);
      const before = await h.store.listEvents(scope, h.id(), { afterSeq: -1, limit: 1000 });
      const restored = await h.admission.recoverConversation(cmd);
      expect(isEntityId(restored.id)).toBe(true);
      const restoredEvent = (
        await h.store.listEvents(scope, h.id(), { afterSeq: -1, limit: 1000 })
      ).events.find((event) => event.type === 'session.conversation_restored');
      expect(restoredEvent).toMatchObject({
        eventId: restored.id,
        source: { kind: 'session-recovery', id: restored.id, eventId: recoveryDedupeKey(cmd) }
      });
      expect(restored.draft.text).toBe('第二问');
      expect(await h.admission.recoverConversation(cmd)).toEqual(restored);
      expect(await h.texts()).toEqual(['第一问', '回答：第一问']);
      expect(
        (await h.context.buildSnapshot(scope, h.id())).sections.some((s) =>
          s.text.includes('未来第三问')
        )
      ).toBe(false);
      expect(
        (await h.store.listEvents(scope, h.id(), { afterSeq: -1, limit: 1000 })).events.length
      ).toBeGreaterThan(before.events.length);
      await h.projection.rebuild(scope, h.id());
      expect(await h.texts()).toEqual(['第一问', '回答：第一问']);
      const page = await h.store.listItems(scope, h.id(), {
        beforeSeq: Number.MAX_SAFE_INTEGER,
        limit: 2
      });
      expect(page).toHaveLength(2);
      expect(
        page.some((item) => (item.payload as { inputSeq?: number }).inputSeq === second.inputSeq)
      ).toBe(false);
      const next = await h.send('修改后的第二问');
      expect(next.inputSeq).toBe(4);
      expect(next.sessionId).toBe(h.id());
      expect(await h.texts()).toEqual([
        '第一问',
        '回答：第一问',
        '修改后的第二问',
        '回答：修改后的第二问'
      ]);
      await expect(h.admission.recoverConversation(cmd)).rejects.toMatchObject({
        code: 'revision_conflict'
      });
      // A late projection from the excluded run cannot resurrect that turn.
      await h.store.appendEvents(scope, h.id(), [
        {
          eventId: 'late',
          type: 'agent.message.committed',
          source: { kind: 'test', id: 'late', eventId: 'late' },
          actor: { type: 'service', id: 'test' },
          itemId: 'late-message',
          payload: {
            sourceInputSeq: second.inputSeq,
            answeringInputSeq: second.inputSeq,
            text: '旧任务迟到'
          },
          occurredAt: h.now()
        }
      ]);
      await h.projection.advance(scope, h.id());
      expect(
        (await h.store.listItems(scope, h.id(), { limit: 100 })).some(
          (i) => i.itemId === 'late-message'
        )
      ).toBe(false);
      await h.admission.recoverConversation(await h.command(1));
      expect(await h.texts()).toEqual([]);
      const retry = await h.send('从头重写');
      expect(retry.inputSeq).toBe(5);
      expect(await h.texts()).toEqual(['从头重写', '回答：从头重写']);
    });

    it('refuses live work, stale plans, inaccessible or already excluded checkpoints', async () => {
      const h = await setup();
      await h.send('问题');
      const cmd = await h.command(1);
      await expect(
        h.admission.recoverConversation({ ...cmd, actorId: 'outsider' })
      ).rejects.toMatchObject({ code: 'permission_denied' });
      await expect(
        h.admission.recoverConversation({ ...cmd, expectedRevision: 999 })
      ).rejects.toMatchObject({ code: 'revision_conflict' });
      await h.send('正在运行', false);
      await expect(h.admission.recoverConversation(await h.command(1))).rejects.toMatchObject({
        code: 'recovery_busy'
      });
    });

    it('serializes competing restores and does not create a fork', async () => {
      const h = await setup();
      await h.send('第一問');
      await h.send('第二問');
      const cmd = await h.command(1);
      const results = await Promise.allSettled([
        h.admission.recoverConversation(cmd),
        h.admission.recoverConversation({ ...cmd, inputSeq: 2 })
      ]);
      expect(
        results.filter((r) => r.status === 'fulfilled'),
        results
          .filter((r) => r.status === 'rejected')
          .map((r) => String(r.reason))
          .join('\n')
      ).toHaveLength(1);
      expect(await h.store.listForks(scope, h.id())).toHaveLength(0);
    });

    it('routes restore and reload through the same session and exposes only the actor draft', async () => {
      const h = await setup();
      await h.send('重新写这个问题');
      const app = Fastify();
      registerSessionRoutes(app, {
        application: allowedSessionApplication,
        store: h.store,
        admission: h.admission,
        service: h.sessions,
        workspaceId: scope.workspaceId,
        resolveActor: () => ({ tenantId: scope.tenantId, userId: owner.id })
      });
      try {
        const { tenantId: _tenant, actorId: _actor, sessionId, ...payload } = await h.command(1);
        const response = await app.inject({
          method: 'POST',
          url: `/api/v1/sessions/${sessionId}/recovery`,
          payload
        });
        expect(response.statusCode, response.body).toBe(200);
        const detail = await app.inject({ method: 'GET', url: `/api/v1/sessions/${sessionId}` });
        expect(detail.json().session).toMatchObject({
          id: sessionId,
          recovery: { draft: { text: '重新写这个问题' } }
        });
        expect(detail.json().inputs).toEqual([]);
      } finally {
        await app.close();
      }
    });
  });
}
