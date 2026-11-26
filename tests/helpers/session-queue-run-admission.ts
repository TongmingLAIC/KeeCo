import { describe, expect, it } from 'vitest';
import type { SubmitOutcome } from '@keeco/agent-runtime';
import type { SessionInputRecord } from '@keeco/session';

/**
 * The scheduler picks the next queued message by queue_position; the Run
 * store's persisted admission must agree with that choice. Each case claims
 * through the real admission store and then submits through the real Run
 * store, the way SessionService.resumeSession does. Run against SQLite and
 * PostgreSQL with the same assertions.
 */

export interface QueuedMessage {
  sessionId: string;
  inputId: string;
}

export interface QueueRunAdmissionBackend {
  /** Queue one more human message; the first one opens the session. */
  queue(sessionId?: string): Promise<QueuedMessage>;
  control(
    sessionId: string,
    body: {
      action: 'stop' | 'send_queued' | 'reorder_queued';
      inputId?: string;
      beforeInputId?: string;
    }
  ): Promise<void>;
  claimNext(sessionId: string, at: number): Promise<SessionInputRecord | null>;
  /** Submit a message with the session's current stop epoch. */
  submit(queued: QueuedMessage): Promise<SubmitOutcome>;
  /** The Run finishes, so the scheduler may release the next message. */
  settle(outcome: SubmitOutcome): Promise<void>;
  input(queued: QueuedMessage): Promise<SessionInputRecord | null>;
  isHeld(sessionId: string): Promise<boolean>;
  revalidate(runId: string): Promise<{ ok: boolean; reason?: string }>;
  /** Writes queue positions directly and queues every message, for reading
   * the scheduler's order. */
  place(positions: ReadonlyMap<string, number | null>, requeue?: boolean): Promise<void>;
  /** Takes a claimed message out of the queue once its place was read. */
  retire(inputId: string): Promise<void>;
  /** Queued messages the Run store's "earlier" check counts before this one. */
  queuedAheadOf(inputId: string): Promise<string[]>;
  /** Record a delegation and submit its child Run, the way a dispatch does. */
  submitChild(parent: { runId: string; sessionId: string }): Promise<SubmitOutcome>;
  /** Let a waiting input leave the held queue, as the continuation of a released task does. */
  release(sessionId: string, inputId: string, at: number): Promise<boolean>;
}

const ref = (input: SessionInputRecord): QueuedMessage => ({
  sessionId: input.sessionId,
  inputId: input.id
});
const createdRun = (outcome: SubmitOutcome): string => {
  if (outcome.outcome !== 'created') throw new Error(`run not created: ${outcome.outcome}`);
  return outcome.run.id;
};

export function queueRunAdmissionCases(
  suite: typeof describe,
  backend: () => QueueRunAdmissionBackend
): void {
  const b = () => backend();

  suite('queue order agreed by the scheduler and the Run store', () => {
    it('admits a message moved ahead of earlier queued messages', async () => {
      const first = await b().queue();
      const second = await b().queue(first.sessionId);
      const third = await b().queue(first.sessionId);
      await b().control(first.sessionId, {
        action: 'reorder_queued',
        inputId: third.inputId,
        beforeInputId: second.inputId
      });
      // Nothing may skip what the queue still has ahead of it.
      for (const skipped of [third, second])
        await expect(b().submit(skipped)).rejects.toThrow('session_busy');
      const lead = await b().claimNext(first.sessionId, 3000);
      expect(lead?.id).toBe(first.inputId);
      await b().settle(await b().submit(ref(lead!)));
      // The moved message leaves before the one submitted earlier, and is
      // admitted: an earlier sequence no longer refuses it.
      const moved = await b().claimNext(first.sessionId, 4000);
      expect(moved).toMatchObject({ id: third.inputId, queuePosition: 2 });
      await expect(b().submit(second)).rejects.toThrow('session_busy');
      await b().settle(await b().submit(ref(moved!)));
      const last = await b().claimNext(first.sessionId, 5000);
      expect(last?.id).toBe(second.inputId);
      expect((await b().submit(ref(last!))).outcome).toBe('created');
    });

    it('admits two messages sent now one after the other', async () => {
      const first = await b().queue();
      const second = await b().queue(first.sessionId);
      await b().control(first.sessionId, { action: 'send_queued', inputId: first.inputId });
      await b().control(first.sessionId, { action: 'send_queued', inputId: second.inputId });
      // Only the message sent now last leaves; the first one waits for it.
      await expect(b().submit(first)).rejects.toThrow('session_busy');
      const latest = await b().claimNext(first.sessionId, 3000);
      expect(latest).toMatchObject({ id: second.inputId, queuePosition: -2 });
      await b().settle(await b().submit(ref(latest!)));
      const earlier = await b().claimNext(first.sessionId, 4000);
      expect(earlier?.id).toBe(first.inputId);
      expect((await b().submit(ref(earlier!))).outcome).toBe('created');
    });

    it('counts as earlier exactly the messages the scheduler dispatches first', async () => {
      const first = await b().queue();
      const ids = [first.inputId];
      for (let index = 1; index < 5; index++) ids.push((await b().queue(first.sessionId)).inputId);
      // Deterministic draws over unplaced, assigned and sent-now positions,
      // including ties and duplicates.
      let seed = 20261124;
      const draw = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
      const positions = [null, 1, 2, 3, 4, -1, -2];
      for (let round = 0; round < 40; round++) {
        await b().place(
          new Map(ids.map((id) => [id, positions[draw() % positions.length]!])),
          true
        );
        // The Run store's view is read while every message is still queued.
        const ahead = new Map(
          await Promise.all(
            ids.map(async (id) => [id, (await b().queuedAheadOf(id)).sort()] as const)
          )
        );
        // The scheduler's whole order: claim each message in turn and take it
        // out of the queue.
        const order: string[] = [];
        for (;;) {
          const next = await b().claimNext(first.sessionId, 3000);
          if (!next) break;
          order.push(next.id);
          await b().retire(next.id);
        }
        expect(order).toHaveLength(ids.length);
        for (const [index, id] of order.entries())
          expect(ahead.get(id), `round ${round}, position ${index}`).toEqual(
            order.slice(0, index).sort()
          );
      }
    }, 60_000);

    it('runs a message sent now while the queue is held, and nothing else', async () => {
      const held = await b().queue();
      const sentNow = await b().queue(held.sessionId);
      await b().control(held.sessionId, { action: 'stop' });
      // A held message is still refused while the queue is paused.
      await expect(b().submit(held)).rejects.toThrow('session_stopped');
      await b().control(held.sessionId, { action: 'send_queued', inputId: sentNow.inputId });
      const claimed = await b().claimNext(held.sessionId, 3000);
      expect(claimed).toMatchObject({ id: sentNow.inputId, queuePosition: -1 });
      const runId = createdRun(await b().submit(sentNow));
      // The queue stays held: the rest keeps waiting, and only this Run is authorized.
      expect(await b().isHeld(held.sessionId)).toBe(true);
      expect(await b().revalidate(runId)).toEqual({ ok: true });
      expect(await b().input(held)).toMatchObject({ status: 'queued' });
      expect(await b().claimNext(held.sessionId, 4000)).toBeNull();
      await expect(b().submit(held)).rejects.toThrow('session_stopped');
      // A new stop still ends it.
      await b().control(held.sessionId, { action: 'stop' });
      expect(await b().revalidate(runId)).toMatchObject({
        ok: false,
        reason: 'session_authorization_revoked'
      });
    });

    it('carries the release of a message sent now to its child Runs', async () => {
      const held = await b().queue();
      const sentNow = await b().queue(held.sessionId);
      await b().control(held.sessionId, { action: 'stop' });
      await b().control(held.sessionId, { action: 'send_queued', inputId: sentNow.inputId });
      await b().claimNext(held.sessionId, 3000);
      const parent = { runId: createdRun(await b().submit(sentNow)), sessionId: held.sessionId };
      const child = createdRun(await b().submitChild(parent));
      const grandchild = createdRun(
        await b().submitChild({ runId: child, sessionId: held.sessionId })
      );
      expect(await b().revalidate(child)).toEqual({ ok: true });
      expect(await b().revalidate(grandchild)).toEqual({ ok: true });
      // Without the release of that message the same tree is held.
      await b().place(new Map([[sentNow.inputId, null]]));
      await expect(b().submitChild(parent)).rejects.toThrow('session_stopped');
      for (const runId of [child, grandchild])
        expect(await b().revalidate(runId)).toMatchObject({
          ok: false,
          reason: 'session_authorization_revoked'
        });
      await b().place(new Map([[sentNow.inputId, -1]]));
      expect(await b().revalidate(grandchild)).toEqual({ ok: true });
      // A new stop still ends the whole tree.
      await b().control(held.sessionId, { action: 'stop' });
      expect(await b().revalidate(grandchild)).toMatchObject({
        ok: false,
        reason: 'session_authorization_revoked'
      });
    });

    it('lets what continues the released task leave the held queue ahead of the rest', async () => {
      const held = await b().queue();
      const sentNow = await b().queue(held.sessionId);
      const continuation = await b().queue(held.sessionId);
      const next = await b().queue(held.sessionId);
      await b().control(held.sessionId, { action: 'stop' });
      await b().control(held.sessionId, { action: 'send_queued', inputId: sentNow.inputId });
      await b().claimNext(held.sessionId, 3000);
      await b().settle(await b().submit(sentNow));
      // The task ended; nothing leaves the queue until its continuation is released.
      expect(await b().claimNext(held.sessionId, 4000)).toBeNull();
      // A message already claimed cannot be released again.
      expect(await b().release(held.sessionId, sentNow.inputId, 5000)).toBe(false);
      expect(await b().release(held.sessionId, continuation.inputId, 5000)).toBe(true);
      expect(await b().input(continuation)).toMatchObject({ status: 'queued', queuePosition: -1 });
      // Releasing again keeps the position it already has.
      expect(await b().release(held.sessionId, continuation.inputId, 5000)).toBe(true);
      expect(await b().input(continuation)).toMatchObject({ queuePosition: -1 });
      const claimed = await b().claimNext(held.sessionId, 6000);
      expect(claimed?.id).toBe(continuation.inputId);
      const continued = await b().submit(continuation);
      const runId = createdRun(continued);
      expect(await b().revalidate(runId)).toEqual({ ok: true });
      expect(createdRun(await b().submitChild({ runId, sessionId: held.sessionId }))).toBeTruthy();
      // Everything else keeps waiting until it is released in turn.
      expect(await b().isHeld(held.sessionId)).toBe(true);
      expect(await b().claimNext(held.sessionId, 6500)).toBeNull();
      expect(await b().release(held.sessionId, next.inputId, 6500)).toBe(true);
      await b().settle(continued);
      expect((await b().claimNext(held.sessionId, 7000))?.id).toBe(next.inputId);
      await b().settle(await b().submit(next));
      expect(await b().claimNext(held.sessionId, 8000)).toBeNull();
      await expect(b().submit(held)).rejects.toThrow('session_stopped');
    });
  });
}
