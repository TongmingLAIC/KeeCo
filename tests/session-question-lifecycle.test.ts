import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SessionDelegationPump, type SessionActorRef } from '@keeco/session';
import { fixture, owner, scope } from './helpers/session-question-fixture.js';

for (const pg of [false, true]) {
  const suite = pg && !existsSync('.local/test-database.yaml') ? describe.skip : describe;
  suite(`durable question lifecycle (${pg ? 'PostgreSQL' : 'memory'})`, () => {
    it('submits a question group atomically and admits exactly one combined continuation, including replay', async () => {
      const h = await fixture(pg);
      await h.questions().ask(scope, owner, h.sessionId, {
        questionId: 'q2',
        question: '听众是谁？',
        options: ['团队', '客户'],
        askedByRun: h.sourceRunId,
        blocking: 'run'
      });
      await h.setStatus(h.sourceRunId, 'succeeded');
      const answers = [
        { questionId: 'q', answer: '包含' },
        { questionId: 'q2', answer: '团队' }
      ];
      const results = await Promise.all([
        h.questions().answerBatch(scope, owner, h.sessionId, answers),
        h.questions().answerBatch(scope, owner, h.sessionId, answers)
      ]);
      expect(results.every((r) => r.outcome === 'answered' || r.outcome === 'replay')).toBe(true);
      const inputs = await h.admission.listInputs(scope, h.sessionId);
      expect(inputs).toHaveLength(1);
      expect(JSON.stringify(inputs[0]!.content)).toContain('听众是谁？');
      expect(JSON.stringify(inputs[0]!.content)).toContain('包含附录吗？');
      const questions = await h.store.listQuestions(scope, h.sessionId);
      expect(questions.every((q) => q.followUpInputId === inputs[0]!.id)).toBe(true);
      expect(h.submitted).toHaveLength(1);
      const events = await h.store.listEvents(scope, h.sessionId, { afterSeq: 0, limit: 100 });
      expect(events.events.find((event) => event.type === 'input.accepted')?.payload).toMatchObject(
        {
          origin: 'question-answer',
          questionId: expect.any(String)
        }
      );
      // Old projections have no origin marker. Derive it from the authoritative
      // question receipt, never by matching a human message's wording.
      await h.store.foldItemEvent(scope, h.sessionId, {
        itemId: `input:${inputs[0]!.id}`,
        kind: 'user_message',
        parentItemId: null,
        audience: 'members',
        throughSeq: 90,
        payload: { inputId: inputs[0]!.id, excerpt: '回答' },
        now: h.now()
      });
      await h.store.foldItemEvent(scope, h.sessionId, {
        itemId: 'input:human',
        kind: 'user_message',
        parentItemId: null,
        audience: 'members',
        throughSeq: 91,
        payload: { inputId: 'human', excerpt: '回答' },
        now: h.now()
      });
      const items = await h.store.listItems(scope, h.sessionId);
      expect(items.find((item) => item.itemId === `input:${inputs[0]!.id}`)?.payload).toMatchObject(
        { origin: 'question-answer' }
      );
      expect(items.find((item) => item.itemId === 'input:human')?.payload).not.toHaveProperty(
        'origin'
      );
    });

    it('recovers a batch committed before process loss into one continuation', async () => {
      const h = await fixture(pg);
      await h.questions().ask(scope, owner, h.sessionId, {
        questionId: 'q2',
        question: '听众是谁？',
        options: ['团队'],
        askedByRun: h.sourceRunId,
        blocking: 'run'
      });
      await h.setStatus(h.sourceRunId, 'succeeded');
      await h.store.answerQuestions(
        scope,
        h.sessionId,
        [
          { questionId: 'q', answer: '包含' },
          { questionId: 'q2', answer: '团队' }
        ],
        owner,
        h.now()
      );
      await h.questions().recoverQuestionAnswers(10);
      await h.questions().recoverQuestionAnswers(10);
      expect(await h.admission.listInputs(scope, h.sessionId)).toHaveLength(1);
      expect(
        (await h.store.listQuestions(scope, h.sessionId)).every(
          (q) => !q.answerEffectsPending && q.followUpInputId !== null
        )
      ).toBe(true);
      expect(h.submitted).toHaveLength(1);
    });

    it('does not partially write a batch when a later answer conflicts', async () => {
      const h = await fixture(pg);
      await h.questions().ask(scope, owner, h.sessionId, {
        questionId: 'q2',
        question: '听众是谁？',
        options: ['团队', '客户'],
        askedByRun: h.sourceRunId,
        blocking: 'run'
      });
      await h.store.answerQuestion(scope, h.sessionId, 'q2', '团队', owner, h.now(), false);
      expect(
        await h.store.answerQuestions(
          scope,
          h.sessionId,
          [
            { questionId: 'q', answer: '包含' },
            { questionId: 'q2', answer: '客户' }
          ],
          owner,
          h.now()
        )
      ).toBe('answer_conflict');
      expect((await h.store.getQuestion(scope, h.sessionId, 'q'))?.status).toBe('asked');
      expect(h.submitted).toHaveLength(0);
    });

    it('waits for the last legacy single answer even after five minutes, then combines the group', async () => {
      const h = await fixture(pg);
      await h.questions().ask(scope, owner, h.sessionId, {
        questionId: 'q2',
        question: '听众是谁？',
        options: ['团队'],
        askedByRun: h.sourceRunId,
        blocking: 'run'
      });
      await h.setStatus(h.sourceRunId, 'succeeded');
      await h.questions().answer(scope, owner, h.sessionId, 'q', { answer: '包含' });
      expect(await h.admission.listInputs(scope, h.sessionId)).toHaveLength(0);
      h.advanceClock(360000);
      await h.questions().answer(scope, owner, h.sessionId, 'q2', { answer: '团队' });
      expect(await h.admission.listInputs(scope, h.sessionId)).toHaveLength(1);
    });

    it('reserves answer recovery before its input exists and gives the recovered answer priority over ordinary queued messages', async () => {
      const h = await fixture(pg);
      await h.setStatus(h.sourceRunId, 'succeeded');
      expect(await h.send('ordinary before answer')).toMatchObject({
        ok: true,
        disposition: 'queued'
      });
      expect(
        await h.store.answerQuestion(scope, h.sessionId, 'q', '包含', owner, h.now(), true)
      ).toBe('answered');
      expect(
        await h.admission.claimNextQueued(scope, h.sessionId, 'next', 'recovery', h.now())
      ).toBeNull();
      expect(await h.send('ordinary during answer recovery')).toMatchObject({
        ok: true,
        disposition: 'queued'
      });
      const answer = await h.admission.accept({
        ...scope,
        sessionId: h.sessionId,
        actor: {
          type: 'service',
          id: 'delegation',
          authorityCeiling: {
            ...scope,
            continuationRunId: h.sourceRunId,
            onBehalfOf: { userId: 'owner' }
          }
        },
        submissionToken: `answer:${h.sessionId}:q`,
        payloadDigest: 'recovered-answer',
        kind: 'queue',
        content: { questionId: 'q', text: '包含' },
        now: h.now()
      });
      if (answer.outcome !== 'accepted') throw new Error('answer input missing');
      await h.store.setFollowUpInput(scope, h.sessionId, 'q', answer.inputId);
      await h.store.markQuestionEffects(scope, h.sessionId, 'q', true, null);
      expect(
        (await h.admission.claimNextQueued(scope, h.sessionId, 'next', 'recovery', h.now()))?.input
          .id
      ).toBe(answer.inputId);
    });

    it('yields the completed Run, queues ordinary input, then admits one bound answer after reconstruction', async () => {
      const h = await fixture(pg);
      await h.setStatus(h.sourceRunId, 'succeeded');
      const accepted = await h.send('再补充一份说明');
      expect(accepted).toMatchObject({ ok: true, disposition: 'queued' });
      expect(
        await h.admission.claimNextQueued(scope, h.sessionId, 'claim', 'request', h.now())
      ).toBeNull();
      expect(h.submitted).toHaveLength(0);
      const first = await h.questions().answer(scope, owner, h.sessionId, 'q', { answer: '包含' });
      expect(first).toMatchObject({
        outcome: 'answered',
        question: { answer: '包含', answerEffectsPending: false }
      });
      expect(h.submitted).toHaveLength(1);
      const replay = await h
        .questions()
        .answer(scope, owner, h.sessionId, 'q', { answer: '包含', followUp: false });
      expect(replay).toMatchObject({ outcome: 'replay', question: { followUpRequested: true } });
      expect(h.submitted).toHaveLength(1);
      expect(
        await h.questions().answer(scope, owner, h.sessionId, 'q', { answer: '不包含' })
      ).toMatchObject({ outcome: 'answer_conflict' });
      expect(
        (await h.store.listEvents(scope, h.sessionId, { afterSeq: -1 })).events.filter(
          (event) => event.type === 'question.answered'
        )
      ).toHaveLength(1);
    });

    it('a reviewer answer continues under the ORIGINAL task authorization, provenance preserved (P1-03)', async () => {
      const h = await fixture(pg);
      await h.setStatus(h.sourceRunId, 'succeeded');
      await h.store.addMembership({
        sessionId: h.sessionId,
        tenantId: scope.tenantId,
        principalType: 'human',
        principalId: 'reviewer',
        role: 'reviewer',
        historyGrant: true,
        now: h.now()
      });
      const reviewer: SessionActorRef = { type: 'human', id: 'reviewer', authorityCeiling: scope };
      const answered = await h
        .questions()
        .answer(scope, reviewer, h.sessionId, 'q', { answer: '包含' });
      expect(answered).toMatchObject({ outcome: 'answered' });
      // The follow-up actually continued — the old path left it retrying a
      // permission_denied forever because the reviewer holds no input.submit.
      expect(h.submitted).toHaveLength(1);
      // It runs as the ORIGINAL task's authority (the asking run's sealed
      // principal), never as the reviewer.
      const actor = h.submitted[0]!.actor;
      expect(actor.type).toBe('service');
      expect(
        (actor.authorityCeiling as { onBehalfOf?: { userId?: string } }).onBehalfOf?.userId
      ).toBe('owner');
      const question = await h.store.getQuestion(scope, h.sessionId, 'q');
      expect(question).toMatchObject({
        answerEffectsPending: false,
        followUpRequested: true,
        followUpInputId: expect.any(String),
        answeredById: 'reviewer'
      });
      // The answerer's provenance rides the follow-up content itself.
      const followUp = await h.admission.getInput(scope, h.sessionId, question!.followUpInputId!);
      expect((followUp?.content as { answeredBy?: { id?: string } }).answeredBy).toEqual({
        type: 'human',
        id: 'reviewer'
      });
      // And the answer event still names the reviewer as the answerer.
      const events = (await h.store.listEvents(scope, h.sessionId, { afterSeq: -1 })).events;
      expect(events.find((event) => event.type === 'question.answered')?.actor).toMatchObject({
        type: 'human',
        id: 'reviewer'
      });
    });

    it('stops the continuation honestly when the original task authority is gone (P1-03)', async () => {
      const h = await fixture(pg, 'editor');
      await h.setStatus(h.sourceRunId, 'succeeded');
      // The asking run's principal leaves the session: its sealed authority
      // can no longer be revalidated, so the continuation must TERMINATE
      // with evidence instead of retrying the same refusal forever.
      await h.store.removeMembership(scope, h.sessionId, 'human', 'editor', h.now());
      const answered = await h
        .questions()
        .answer(scope, owner, h.sessionId, 'q', { answer: '包含' });
      expect(answered).toMatchObject({ outcome: 'answered' });
      expect(h.submitted).toHaveLength(0);
      expect(await h.store.getQuestion(scope, h.sessionId, 'q')).toMatchObject({
        answerEffectsPending: false,
        followUpInputId: null
      });
      const events = (await h.store.listEvents(scope, h.sessionId, { afterSeq: -1 })).events;
      const refusal = events.find((event) => event.type === 'question.follow_up_refused');
      expect(refusal?.payload).toMatchObject({
        questionId: 'q',
        reason: 'continuation_authorization_unavailable'
      });
      // The deterministic eventId keeps recovery idempotent — no duplicate
      // refusals, no resurrection.
      await h.questions().recoverQuestionAnswers(10);
      expect(h.submitted).toHaveLength(0);
      const again = (await h.store.listEvents(scope, h.sessionId, { afterSeq: -1 })).events.filter(
        (event) => event.type === 'question.follow_up_refused'
      );
      expect(again).toHaveLength(1);
    });

    it('recovers a committed first answer without asking the human to repeat it, including a lost input binding write', async () => {
      const h = await fixture(pg);
      await h.setStatus(h.sourceRunId, 'succeeded');
      // Crash immediately after the answer transaction, before any event or follow-up.
      await h.store.answerQuestion(scope, h.sessionId, 'q', '包含', owner, h.now(), true);
      const writeBinding = h.store.setFollowUpInput.bind(h.store);
      let fail = true;
      h.store.setFollowUpInput = async (...args) => {
        if (fail) {
          fail = false;
          throw new Error('lost binding write');
        }
        await writeBinding(...args);
      };
      const errors: unknown[] = [];
      const pump = () =>
        new SessionDelegationPump({
          store: h.store,
          delegations: h.questions(),
          workspaceId: scope.workspaceId,
          onError: (_session, error) => errors.push(error)
        });
      await pump().pump();
      expect(errors).toHaveLength(1);
      expect(h.submitted).toHaveLength(1);
      h.advanceClock();
      await pump().pump();
      await pump().pump();
      expect(h.submitted).toHaveLength(1);
      expect(await h.store.getQuestion(scope, h.sessionId, 'q')).toMatchObject({
        answerEffectsPending: false,
        followUpRequested: true,
        followUpInputId: expect.any(String),
        answeredById: owner.id
      });
    });

    it('binds no-follow-up with the first answer; a later replay cannot schedule work', async () => {
      const h = await fixture(pg);
      await h.setStatus(h.sourceRunId, 'succeeded');
      await h.store.answerQuestion(scope, h.sessionId, 'q', '包含', owner, h.now(), false);
      await h.questions().recoverQuestionAnswers(10);
      await h
        .questions()
        .answer(scope, owner, h.sessionId, 'q', { answer: '包含', followUp: true });
      expect(h.submitted).toHaveLength(0);
      expect(await h.store.getQuestion(scope, h.sessionId, 'q')).toMatchObject({
        followUpRequested: false,
        answerEffectsPending: false
      });
    });

    it('stop, the next human input and continue do not resurrect an unanswered question from an old epoch', async () => {
      const h = await fixture(pg);
      await h.setStatus(h.sourceRunId, 'succeeded');
      expect(
        await h.sessions.control(scope, owner, h.sessionId, {
          action: 'stop',
          controlToken: 'stop'
        })
      ).toMatchObject({ ok: true });
      const stopped = await h.store.getSession(scope, h.sessionId);
      expect(stopped?.dispatchPaused).toBe(true);
      // The stop ends the question its run asked: the record stays unanswered but
      // no longer reports the session as waiting for that answer.
      expect(await h.store.getQuestion(scope, h.sessionId, 'q')).toMatchObject({
        status: 'asked',
        blocking: 'none'
      });
      expect(await h.send('继续新的任务')).toMatchObject({ ok: true, disposition: 'scheduled' });
      const resumed = await h.store.getSession(scope, h.sessionId);
      expect(resumed?.dispatchPaused).toBe(false);
      expect(resumed?.stopEpoch).toBe(stopped!.stopEpoch + 1);
      expect(h.submitted).toHaveLength(1);
      await h.sessions.control(scope, owner, h.sessionId, {
        action: 'continue',
        controlToken: 'continue'
      });
      expect(h.submitted).toHaveLength(1);
      await h.questions().recoverQuestionAnswers(10);
      expect(h.submitted).toHaveLength(1);
      expect(await h.store.getQuestion(scope, h.sessionId, 'q')).toMatchObject({
        status: 'asked',
        answer: null
      });
    });

    it.each(['failed', 'canceled'])('a %s source cannot block new work', async (status) => {
      const h = await fixture(pg);
      await h.setStatus(h.sourceRunId, status);
      expect(await h.send('新的任务')).toMatchObject({ ok: true, disposition: 'scheduled' });
      expect(h.submitted).toHaveLength(1);
    });

    it('a revoked question source cannot hold the owner session', async () => {
      const h = await fixture(pg, 'editor');
      await h.setStatus(h.sourceRunId, 'succeeded');
      await h.store.removeMembership(scope, h.sessionId, 'human', 'editor', h.now());
      expect(
        await h.store.answerQuestion(
          scope,
          h.sessionId,
          'q',
          '包含',
          { type: 'human', id: 'editor' },
          h.now(),
          true
        )
      ).toBe('permission_denied');
      expect(await h.store.getQuestion(scope, h.sessionId, 'q')).toMatchObject({
        status: 'asked',
        answer: null
      });
      expect(await h.send('继续我的任务')).toMatchObject({ ok: true, disposition: 'scheduled' });
      expect(h.submitted).toHaveLength(1);
    });

    it('a child question holds no mainline slot', async () => {
      const h = await fixture(pg, 'owner', 'child');
      expect(await h.send('主线可以继续')).toMatchObject({ ok: true, disposition: 'scheduled' });
      expect(h.submitted).toHaveLength(1);
      expect(await h.store.getQuestion({ tenantId: 'other' }, h.sessionId, 'q')).toBeNull();
    });
  });
}
