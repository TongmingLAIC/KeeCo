import { describe, expect, it, vi } from 'vitest';
import type { SessionStore } from '@keeco/session';
import type { CallCorrelationRecord } from '@keeco/harness';
import { SessionModelMessages, SqlSessionMessageEvidenceSource } from '@keeco/execution-plane';
import type { EngineResult, EngineValue } from '@keeco/storage';

function fixture() {
  let text = 'version one';
  const call = (id: string, kind: string, capability: string, result: unknown, input: unknown) => ({
    id,
    run_id: 'run',
    kind,
    status: 'succeeded',
    capability_id: capability,
    result: JSON.stringify(result),
    error: null,
    input: JSON.stringify(input),
    created_at: new Date(0).toISOString(),
    updated_at: new Date(0).toISOString()
  });
  const query = vi.fn(
    async (sql: string, args: readonly EngineValue[] = []): Promise<EngineResult> => {
      if (sql.startsWith('SELECT id FROM agent_runs'))
        return {
          rows:
            args[0] === 'tenant' && args[1] === 'session' && args.slice(2).includes('run')
              ? [{ id: 'run' }]
              : [],
          changes: 0
        };
      return {
        rows: [
          ...Array.from({ length: 40 }, (_, i) =>
            call(`m${i}`, 'model', 'model', { content: text }, {})
          ),
          call(
            'tool',
            'tool',
            'web.fetch',
            { content: 'tool evidence' },
            { toolCallId: 'actual-id', rawArguments: '{"url":"https://example.com"}' }
          )
        ],
        changes: 0
      };
    }
  );
  const loadCorrelations = vi.fn(async (): Promise<readonly CallCorrelationRecord[]> => []);
  const messages = new SessionModelMessages(
    new SqlSessionMessageEvidenceSource({ query }),
    { loadCorrelations },
    {} as SessionStore
  );
  return {
    messages,
    query,
    loadCorrelations,
    update: () => {
      text = 'version two';
    }
  };
}

describe('context reads scoped to one snapshot', () => {
  it('loads a Run once for many messages and tools, including concurrent callers', async () => {
    const h = fixture(),
      reader = h.messages.createContextReader('tenant', 'session');
    const values = await Promise.all(
      Array.from({ length: 40 }, (_, i) => reader.getMessage('run', `m${i}`))
    );
    expect(values).toEqual(Array(40).fill('version one'));
    expect(await reader.getCall('run', 'tool')).toMatchObject({
      invocation: { id: 'actual-id', name: 'web.fetch', arguments: '{"url":"https://example.com"}' }
    });
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(h.loadCorrelations).toHaveBeenCalledTimes(1);
  });

  it('bounds receipt reads to requested Run/call pairs, including an explicitly empty selection', async () => {
    const h = fixture();
    const reader = h.messages.createContextReader('tenant', 'session', [
      { runId: 'run', callId: 'tool' }
    ]);
    expect(await reader.getCall('run', 'tool')).toMatchObject({ tool: 'web.fetch' });
    expect(await reader.getMessage('run', 'm0')).toBeNull();
    expect(await reader.getCall('other', 'tool')).toBeNull();
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(h.query.mock.calls[1]![0]).toContain('AND id IN (?)');
    expect(h.query.mock.calls[1]![1]).toEqual(['run', 'tool']);
    expect(h.loadCorrelations).toHaveBeenCalledWith('run', ['tool']);
    expect(
      await h.messages.createContextReader('tenant', 'session', []).getCall('run', 'tool')
    ).toBeNull();
    expect(h.query).toHaveBeenCalledTimes(2);
  });

  it('does not retain a cached receipt or authorization between snapshots', async () => {
    const h = fixture();
    expect(await h.messages.createContextReader('tenant', 'session').getMessage('run', 'm0')).toBe(
      'version one'
    );
    h.update();
    expect(await h.messages.createContextReader('tenant', 'session').getMessage('run', 'm0')).toBe(
      'version two'
    );
    expect(h.loadCorrelations).toHaveBeenCalledTimes(2);
    expect(
      await h.messages.createContextReader('other', 'session').getMessage('run', 'm0')
    ).toBeNull();
    expect(
      await h.messages.createContextReader('tenant', 'other-session').getCall('run', 'tool')
    ).toBeNull();
    expect(
      await h.messages.createContextReader('tenant', 'session').getCall('child', 'tool')
    ).toBeNull();
    expect(h.loadCorrelations).toHaveBeenCalledTimes(2);
  });

  it('never falls back to old success when a fenced correlation is unfinished', async () => {
    const h = fixture();
    h.loadCorrelations.mockResolvedValue([
      {
        runId: 'run',
        callId: 'tool',
        attemptId: 'new',
        kind: 'tool',
        providerOrTool: 'web.fetch',
        dispatchState: 'in-flight'
      }
    ]);
    expect(
      await h.messages.createContextReader('tenant', 'session').getCall('run', 'tool')
    ).toBeNull();
  });
});
