import { describe, expect, it } from 'vitest';
import { canIssueRoutineLookup } from '@keeco/agent-runtime';
import type { SessionItemView } from '@keeco/contracts';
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

describe('bookkeeping lookups leave the conversation', () => {
  it('keeps a running or settled lookup out of the timeline, live and from a committed snapshot', () => {
    for (const tool of [
      'tools.load',
      'catalog.search',
      'agent.result',
      'agent.capabilities',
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
        projectSessionProcess(call({ tool: 'tools.load', status })).visibility
      ).toBeUndefined();
    const waiting = projectSessionProcess(
      call({ tool: 'tools.load', status: 'running', approval: { status: 'pending' } })
    );
    expect(waiting.status).toBe('waiting');
    expect(waiting.visibility).toBeUndefined();
  });
  it('leaves work the user follows in the conversation', () => {
    for (const tool of ['workspace.files.read', 'workspace.files.edit', 'session.delegations'])
      expect(projectSessionProcess(call({ tool, status: 'succeeded' })).visibility).toBeUndefined();
  });
  it('covers every lookup whose step publishes no reply', () => {
    for (const tool of [
      'tools.load',
      'catalog.search',
      'agent.result',
      'office.listthemes',
      'office.listtemplates'
    ]) {
      expect(canIssueRoutineLookup(tool)).toBe(true);
      expect(projectSessionProcess(call({ tool, status: 'succeeded' })).visibility).toBe(
        'trajectory'
      );
    }
  });
});
