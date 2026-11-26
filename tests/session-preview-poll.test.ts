import { expect, it } from 'vitest';
import { SessionPreviewHub } from '@keeco/session';
import { SessionPreviewPoll } from '../apps/api/src/session-preview-poll.js';

// Transport buffers only: these are event frames, never simulated model calls.
const frame = (chunkIndex: number, delta = '片段') => ({
  sessionId: 'session',
  runId: 'run',
  itemId: 'message',
  attemptId: 'attempt',
  streamEpoch: 'epoch',
  chunkIndex,
  delta
});
it('drains oldest frames within the budget and never acknowledges an undelivered frame', async () => {
  const hub = new SessionPreviewHub(),
    poll = new SessionPreviewPoll(hub);
  try {
    poll.capture('session');
    const first = frame(0, 'a'.repeat(1000)),
      second = frame(1, 'b'.repeat(1000));
    hub.publish(first);
    hub.publish(second);
    const one = await poll.read('session', 0, 1500, async () => true);
    expect(one.previews.map((p) => p.frame)).toEqual([first]);
    expect(one.nextPreviewSeq).toBe(1);
    expect(one.previewPending).toBe(true);
    const two = await poll.read('session', one.nextPreviewSeq, 1500, async () => true);
    expect(two.previews.map((p) => p.frame)).toEqual([second]);
    expect(two.nextPreviewSeq).toBe(2);
  } finally {
    poll.close();
  }
});
it('filters current visibility while advancing over denied frames', async () => {
  const hub = new SessionPreviewHub(),
    poll = new SessionPreviewPoll(hub);
  try {
    poll.capture('session');
    hub.publish(frame(0));
    const page = await poll.read('session', 0, 4096, async () => false);
    expect(page.previews).toEqual([]);
    expect(page.nextPreviewSeq).toBe(1);
    expect(page.previewPending).toBe(false);
  } finally {
    poll.close();
  }
});
it('reports overflow and a restarted transient cursor instead of silently omitting content', async () => {
  const hub = new SessionPreviewHub(),
    poll = new SessionPreviewPoll(hub);
  try {
    poll.capture('session');
    for (let i = 0; i < 300; i++) hub.publish(frame(i));
    const overflow = await poll.read('session', 1, 4096, async () => true);
    expect(overflow.previewsTruncated).toBe(true);
    expect(overflow.previews[0]?.seq).toBe(45);
    const restarted = await poll.read('other-session', 300, 4096, async () => true);
    expect(restarted.previewsTruncated).toBe(true);
    expect(restarted.nextPreviewSeq).toBe(0);
  } finally {
    poll.close();
  }
});

it('retains a recently polled session when the capture table is full', async () => {
  const hub = new SessionPreviewHub(),
    poll = new SessionPreviewPoll(hub);
  try {
    poll.capture('session');
    hub.publish(frame(0));
    for (let i = 0; i < 127; i++) poll.capture(`idle-${i}`);
    const first = await poll.read('session', 0, 4096, async () => true);
    expect(first.nextPreviewSeq).toBe(1);

    poll.capture('new-session');
    hub.publish(frame(1));
    const second = await poll.read('session', first.nextPreviewSeq, 4096, async () => true);
    expect(second.previews).toEqual([{ seq: 2, frame: frame(1) }]);
    expect(second.previewsTruncated).toBe(false);
  } finally {
    poll.close();
  }
});
