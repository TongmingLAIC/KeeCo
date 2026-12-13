import { describe, expect, it, vi } from 'vitest';
import {
  createSessionAutoCompaction,
  type SessionAutoCompactionInput
} from '../packages/execution-plane/src/session-auto-compaction.js';

function request(role: 'notice' | 'summary' = 'notice'): SessionAutoCompactionInput {
  const section = (seq: number, role: 'input' | 'notice' | 'summary', text: string) => ({
    seq,
    role,
    text,
    sourceItemId: `item:${seq}`,
    inputId: null,
    runId: null,
    adoptedByRequest: null
  });
  return {
    trigger: 'manual',
    sessionId: 'session',
    prompt: '',
    principal: {
      tenantId: 'tenant',
      workspaceId: 'local',
      subject: { kind: 'user', id: 'owner' },
      source: 'trusted-local',
      delegatedBy: null
    },
    model: { identifier: 'configured' },
    snapshot: {
      digest: 'original',
      sections: [
        section(1, 'input', 'Request'),
        section(
          2,
          role,
          role === 'summary'
            ? 'Original summary'
            : JSON.stringify({
                trace: { tool: 'data.addText' },
                traceReference: 'native-call:original:call'
              })
        )
      ],
      accounting: {
        inputs: { included: 1, droppedByBudget: 0 },
        agent: { included: 0, droppedByBudget: 0 },
        notices: 1,
        summaries: 0,
        compactedThroughSeq: 0
      }
    },
    validate: async () => {},
    persist: vi.fn(async () => {})
  };
}

// These tests stop at the model dispatch boundary and produce no model response.
describe('Session compaction original source authorization', () => {
  it.each(['notice', 'summary'] as const)(
    'refuses protected %s without an original source gate before calling the gateway',
    async (role) => {
      const gateway = vi.fn(async () => {
        throw new Error('unexpected-model-dispatch');
      });
      const input = request(role);
      await expect(createSessionAutoCompaction(gateway, async () => null)(input)).rejects.toThrow(
        'session_compaction_source_authority_required'
      );
      expect(gateway).not.toHaveBeenCalled();
      expect(input.persist).not.toHaveBeenCalled();
    }
  );
  it('summarizes folder operations by reference without disclosing historical code or arguments', async () => {
    const input = request();
    const receipt = input.snapshot.sections[1]!;
    input.snapshot = {
      ...input.snapshot,
      sections: [
        input.snapshot.sections[0]!,
        {
          ...receipt,
          runId: 'run',
          text: JSON.stringify({
            traceReference: receipt.sourceItemId,
            trace: {
              runId: 'run',
              tool: 'workspace.files.read',
              result: { text: 'private source bytes' },
              invocation: { arguments: 'private path' }
            }
          })
        }
      ]
    };
    const call = vi.fn(async (args) => {
      const history = JSON.stringify(args.generate.transcript);
      expect(history).toContain('workspace.files.read');
      expect(history).toContain('receiptItemId');
      expect(history).not.toMatch(/private source bytes|private path/);
      return { content: '历史有一次读取，请重读当前文件。', modelFingerprint: 'live' };
    });
    await createSessionAutoCompaction(call, async () => null)(input);
    expect(call).toHaveBeenCalledOnce();
    expect(input.persist).toHaveBeenCalledOnce();
  });
  it('refuses a denied source before the gateway and never persists', async () => {
    const gateway = vi.fn(async () => {
      throw new Error('unexpected-model-dispatch');
    });
    const sources = vi.fn(async () => {
      throw new Error('original-resource-revoked');
    });
    const input = request();
    await expect(
      createSessionAutoCompaction(gateway, async () => null, undefined, sources)(input)
    ).rejects.toThrow('original-resource-revoked');
    expect(gateway).not.toHaveBeenCalled();
    expect(input.persist).not.toHaveBeenCalled();
  });
  it('fits an oversized Office receipt using a digest-linked preview while validating its full source', async () => {
    const input = request();
    const source = input.snapshot.sections[1]!;
    const receipt = JSON.stringify({
      traceReference: 'native-call:original:call',
      trace: JSON.stringify({
        runId: 'original',
        callId: 'call',
        tool: 'office.inspect',
        invocation: { id: 'call', name: 'office.inspect', arguments: '{"revision":7}' },
        outcome: 'succeeded',
        result: { revision: 7, blocks: ['x'.repeat(1_500_000)] }
      })
    });
    input.snapshot = {
      ...input.snapshot,
      sections: [input.snapshot.sections[0]!, { ...source, text: receipt }]
    };
    const sources = vi.fn(async (original) => {
      expect(original.sections[1].text).toBe(receipt);
    });
    const call = vi.fn(async ({ generate }) => {
      const history = generate.transcript[2].content;
      expect(history).toContain('tool-result-preview-v1');
      expect(history).toContain('native-call:original:call');
      expect(history).toContain('sha256:');
      expect(history).toContain('revision');
      expect(history).not.toContain('x'.repeat(1000));
      return { content: '已检查第七版。', modelFingerprint: 'live' };
    });
    await createSessionAutoCompaction(call, async () => null, undefined, sources)(input);
    expect(call).toHaveBeenCalledOnce();
    expect(sources).toHaveBeenCalled();
    expect(input.persist).toHaveBeenCalledOnce();
  });
  it('rechecks original sources at the actual gateway beforeDispatch after a successful initial check', async () => {
    let revoked = false;
    const sources = vi.fn(async () => {
      if (revoked) throw new Error('original-resource-revoked');
    });
    const gateway = vi.fn(async (input) => {
      revoked = true;
      await input.generate.beforeDispatch();
      throw new Error('unexpected-model-dispatch');
    });
    const input = request();
    await expect(
      createSessionAutoCompaction(gateway, async () => null, undefined, sources)(input)
    ).rejects.toThrow('original-resource-revoked');
    expect(sources).toHaveBeenCalledTimes(2);
    expect(input.persist).not.toHaveBeenCalled();
  });
  it('keeps original summary proof in authorization and out of the model presentation', async () => {
    const input = request('summary');
    input.snapshot = {
      ...input.snapshot,
      sections: [
        input.snapshot.sections[0]!,
        {
          ...input.snapshot.sections[1]!,
          summarySource: {
            sessionId: 'session',
            itemId: 'original-summary',
            fingerprint: 'private-proof-marker'
          }
        }
      ]
    };
    const sources = vi.fn(async (source: { sections: readonly { summarySource?: unknown }[] }) => {
      expect(source.sections[1]!.summarySource).toEqual(input.snapshot.sections[1]!.summarySource);
    });
    const gateway = vi.fn(async (call) => {
      expect(JSON.stringify(call.generate.transcript)).not.toContain('private-proof-marker');
      expect(JSON.stringify(call.generate.transcript)).toContain('Original summary');
      throw new Error('dispatch-boundary-inspected');
    });
    await expect(
      createSessionAutoCompaction(gateway, async () => null, undefined, sources)(input)
    ).rejects.toThrow('dispatch-boundary-inspected');
    expect(sources).toHaveBeenCalledOnce();
    expect(input.persist).not.toHaveBeenCalled();
  });

  it('rejects caller or callback mutation before dispatch', async () => {
    for (const mode of ['caller', 'callback']) {
      const input = request();
      const gateway = vi.fn(async () => {
        throw new Error('unexpected-model-dispatch');
      });
      const sources = async (source: { sessionId: string }) => {
        if (mode === 'caller')
          input.principal = { ...input.principal, subject: { kind: 'user', id: 'other' } };
        else source.sessionId = 'other';
      };
      await expect(
        createSessionAutoCompaction(gateway, async () => null, undefined, sources)(input)
      ).rejects.toThrow('session_compaction_context_changed');
      expect(gateway).not.toHaveBeenCalled();
      expect(input.persist).not.toHaveBeenCalled();
    }
  });
});
