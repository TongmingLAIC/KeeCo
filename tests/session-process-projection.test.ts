import { describe, expect, it } from 'vitest';
import { catalogDiscoveryTools, type SessionItemView } from '@keeco/contracts';
import { sessionTaskEvent, type SessionEventRow } from '@keeco/session';
import { projectSessionProcess } from '@keeco/session/process-projection';

const call = (payload: Record<string, unknown>): SessionItemView => ({
  itemId: 'c',
  sessionId: 's',
  kind: 'call',
  parentItemId: null,
  revision: 1,
  throughCursor: 'opaque',
  audience: 'members',
  payload
});
const settled = { version: 1, kind: 'tool', role: 'progress', status: 'succeeded' } as const;

describe('lookup visibility in the conversation', () => {
  it('uses the same visibility for an authorized replay and its item without returning the stored prose', () => {
    const access = { audience: 'owner', historyFromInputSeq: 0 } as const;
    const row: SessionEventRow = {
      seq: 5,
      schemaVersion: 1,
      sessionId: 's',
      eventId: 'e',
      itemId: 'c',
      type: 'call.updated',
      actor: { type: 'service', id: 'run-projection' },
      source: { kind: 'run', id: 'run', eventId: 'e' },
      occurredAt: new Date(),
      payload: {
        tool: 'tools.load',
        status: 'succeeded',
        sourceInputSeq: 1,
        conversation: { ...settled, runId: 'run', visibility: 'trajectory', title: 'old' }
      }
    };
    expect(sessionTaskEvent(row, access)?.process).toEqual({ ...settled, runId: 'run' });
    expect(sessionTaskEvent(row, { ...access, historyFromInputSeq: 2 })).toBeNull();
  });
  it.each(['tools.load', ...catalogDiscoveryTools])('keeps %s in the process', (tool) => {
    for (const status of ['running', 'succeeded']) {
      const checkpoint = { ...settled, title: tool, status, runId: 'committed-run', inputSeq: 2 };
      expect(projectSessionProcess(call({ tool, status })).visibility).toBeUndefined();
      expect(
        projectSessionProcess(
          call({ tool, status, conversation: { ...checkpoint, visibility: 'trajectory' } })
        )
      ).toEqual(checkpoint);
    }
  });
  it('leaves separately hidden discovery and explicit process checkpoints in the trajectory', () => {
    const tool = 'tools.load';
    const conversation = { ...settled, title: tool, visibility: 'trajectory' };
    for (const facts of [
      { origin: 'meeting-organizer' },
      { origin: 'question-answer' },
      { receipt: { adoption: 'execution_binding' } },
      { lastEventType: 'graph.sealed' },
      { lastEventType: 'process.updated', process: conversation }
    ]) {
      const payload = { tool, status: 'succeeded', ...facts };
      expect(projectSessionProcess(call(payload)).visibility).toBe('trajectory');
      expect(projectSessionProcess(call({ ...payload, conversation })).visibility).toBe(
        'trajectory'
      );
    }
    for (const flags of [{ background: true }, { role: 'control' }, { status: 'failed' }])
      expect(
        projectSessionProcess(call({ tool, conversation: { ...conversation, ...flags } }))
          .visibility
      ).toBe('trajectory');
  });
  it('keeps internal readbacks out of the timeline, live and from a committed snapshot', () => {
    for (const tool of [
      'agent.result',
      'agent.capabilities',
      'office.listthemes',
      'office.listtemplates',
      'catalog.result'
    ]) {
      for (const status of ['running', 'succeeded'])
        expect(projectSessionProcess(call({ tool, status })).visibility).toBe('trajectory');
      // History committed before the rule reads the same as a live row.
      expect(
        projectSessionProcess(
          call({ tool, status: 'succeeded', conversation: { ...settled, title: tool } })
        ).visibility
      ).toBe('trajectory');
    }
  });
  it('keeps a lookup that failed or waits for the user', () => {
    for (const status of ['failed', 'cancelled'])
      expect(
        projectSessionProcess(call({ tool: 'agent.result', status })).visibility
      ).toBeUndefined();
    const waiting = projectSessionProcess(
      call({ tool: 'agent.result', status: 'running', approval: { status: 'pending' } })
    );
    expect(waiting.status).toBe('waiting');
    expect(waiting.visibility).toBeUndefined();
  });
  it('leaves work the user follows in the conversation', () => {
    for (const tool of ['workspace.files.read', 'workspace.files.edit', 'session.delegations'])
      expect(projectSessionProcess(call({ tool, status: 'succeeded' })).visibility).toBeUndefined();
  });
});
