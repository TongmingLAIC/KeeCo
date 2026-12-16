import { describe, expect, it, vi } from 'vitest';
import { requireDefaultAgentProtocolHash } from '@keeco/agent-protocol';
import {
  sessionToolEvidence,
  historyContentDigest,
  sessionContextTranscript,
  sessionHistoryProjection,
  type RunStore
} from '@keeco/agent-runtime';
import { NativeAgentTools, type NativeSessionCapabilities } from '@keeco/execution-plane';
import { evidenceFixture } from './fixtures/session-evidence.js';

describe('authorized Session evidence', () => {
  it('derives the transcript and evidence together without reusing a changed notice', async () => {
    const f = await evidenceFixture();
    const section = {
      ...f.section,
      text: JSON.stringify({ traceReference: f.evidence.reference, trace: JSON.stringify(f.trace) })
    };
    const expected = sessionContextTranscript([f.section]);
    const hash = vi.spyOn(requireDefaultAgentProtocolHash(), 'sha256Hex');
    try {
      const first = sessionHistoryProjection([section]);
      expect(hash.mock.calls).toEqual([
        [JSON.stringify([f.trace.runId, f.trace.callId, f.trace.invocation.id])],
        [f.evidence.content]
      ]);
      expect(first).toEqual({ transcript: expected, historicalEvidence: [f.evidence] });
      section.text = JSON.stringify({
        traceReference: f.evidence.reference,
        trace: { ...f.trace, outcome: 'failed', reason: 'unavailable', result: null }
      });
      const changed = sessionHistoryProjection([section]);
      expect(changed.historicalEvidence[0]?.digest).not.toBe(f.evidence.digest);
      expect(changed.historicalEvidence[0]?.content).toBe(changed.transcript[1]?.content);
      expect(changed.historicalEvidence[0]?.content).toContain('unavailable');
      expect(first.transcript).toEqual(expected);
    } finally {
      hash.mockRestore();
    }
  });

  it('exposes full and explicitly paged reads through the sealed native tool', async () => {
    const f = await evidenceFixture();
    f.run.status = 'running';
    f.run.binding = {
      ...f.run.binding!,
      tools: [
        { capability: 'office.use', capabilityVersion: '1.0.0', plugin: null, operations: [] },
        {
          capability: 'session.evidence.read',
          capabilityVersion: '1.0.0',
          plugin: null,
          operations: []
        }
      ]
    };
    const native = new NativeAgentTools({
      store: {
        getRun: async () => f.run,
        revalidateSessionRun: async () => ({ ok: true })
      } as unknown as RunStore,
      session: () => ({ evidence: f.reader }) as unknown as NativeSessionCapabilities
    });
    const input = { reference: f.evidence.reference, digest: f.evidence.digest };
    try {
      const preview = await native.invokeTool('session.evidence.read', input, f.run, undefined, {
        callId: 'preview'
      });
      expect(preview).toMatchObject({
        content: f.evidence.content.slice(0, 4096),
        nextOffset: 4096
      });
      const full = await native.invokeTool(
        'session.evidence.read',
        {
          ...input,
          maxCharacters: preview['totalCharacters'],
          contentDigest: preview['contentDigest']
        },
        f.run,
        undefined,
        { callId: 'read' }
      );
      expect(full).toMatchObject({
        content: f.evidence.content,
        nextOffset: null,
        totalCharacters: f.evidence.content.length
      });
      const page = await native.invokeTool(
        'session.evidence.read',
        { ...input, offset: 3, maxCharacters: 20 },
        f.run,
        undefined,
        { callId: 'page' }
      );
      expect(page).toMatchObject({
        content: f.evidence.content.slice(3, 23),
        nextOffset: 23,
        offsetUnit: 'utf16-code-units'
      });
      const argumentsDigest = historyContentDigest(f.evidence.arguments);
      const originalArguments = await native.invokeTool(
        'session.evidence.read',
        {
          ...input,
          part: 'arguments',
          contentDigest: argumentsDigest,
          maxCharacters: f.evidence.arguments.length
        },
        f.run,
        undefined,
        { callId: 'arguments' }
      );
      expect(originalArguments).toMatchObject({
        part: 'arguments',
        contentDigest: argumentsDigest,
        digest: f.evidence.digest,
        content: f.evidence.arguments,
        nextOffset: null
      });
      const argumentPage = await native.invokeTool(
        'session.evidence.read',
        { ...input, part: 'arguments', offset: 2, maxCharacters: 17 },
        f.run,
        undefined,
        { callId: 'argument-page' }
      );
      expect(argumentPage).toMatchObject({
        content: f.evidence.arguments.slice(2, 19),
        nextOffset: 19,
        totalCharacters: f.evidence.arguments.length
      });
      await expect(
        native.invokeTool(
          'session.evidence.read',
          { ...input, part: 'arguments', contentDigest: f.evidence.digest },
          f.run,
          undefined,
          { callId: 'wrong-part-digest' }
        )
      ).rejects.toThrow('part_digest_mismatch');
      await expect(
        native.invokeTool(
          'session.evidence.read',
          { ...input, part: 'unknown' },
          f.run,
          undefined,
          { callId: 'unknown-part' }
        )
      ).rejects.toThrow();
      await expect(
        native.invokeTool(
          'session.evidence.read',
          { ...input, tenantId: 'other' },
          f.run,
          undefined,
          { callId: 'forged' }
        )
      ).rejects.toThrow();
    } finally {
      await native.close();
    }
  });

  it('round-trips the exact historical result, preserving its paired call and source', async () => {
    const f = await evidenceFixture();
    const before = structuredClone(f.run);
    const value = await f.reader.read(f.run, f.evidence.reference, f.evidence.digest);
    expect(value.content).toBe(sessionContextTranscript([f.section])[1]!.content);
    expect(f.run).toEqual(before);
    expect(f.messages.createContextReader).toHaveBeenCalledWith('tenant', 'session', [
      { runId: 'previous', callId: 'receipt' }
    ]);
    expect(f.getCall).toHaveBeenCalledWith('previous', 'receipt');
    expect(f.authorizeSource).toHaveBeenCalledWith(f.run, f.evidence);
  });

  it.each(['reference', 'digest'] as const)(
    'refuses invented %s before reading the ledger',
    async (field) => {
      const f = await evidenceFixture();
      const ref = { ...f.evidence, [field]: 'invented' };
      await expect(f.reader.read(f.run, ref.reference, ref.digest)).rejects.toThrow(
        'not_in_snapshot'
      );
      expect(f.getCall).not.toHaveBeenCalled();
    }
  );

  it.each(['tenant', 'workspace', 'session', 'principal'] as const)(
    'refuses a foreign %s',
    async (field) => {
      const f = await evidenceFixture();
      if (field === 'tenant') f.run.tenantId = 'other';
      if (field === 'workspace') f.run.workspaceId = 'other';
      if (field === 'session') f.run.input.sessionContext!.sessionId = 'other';
      if (field === 'principal')
        f.run.input.principal = {
          ...f.run.input.principal!,
          subject: { kind: 'user', id: 'other' }
        };
      await expect(f.reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow();
      expect(f.getCall).not.toHaveBeenCalled();
    }
  );

  it.each(['owner', 'editors'] as const)(
    'does not publish %s-only evidence into a member context',
    async (audience) => {
      const f = await evidenceFixture();
      await f.store.foldItemEvent(f.scope, 'session', { ...f.fold, audience, throughSeq: 1 });
      await expect(f.reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow(
        'access_denied'
      );
      expect(f.getCall).not.toHaveBeenCalled();
    }
  );

  it.each(['live', 'sealed', 'missing-provenance'] as const)(
    'enforces the %s history boundary',
    async (boundary) => {
      const f = await evidenceFixture();
      if (boundary === 'live') {
        const member = f.core.memberships.get('session|human|owner')!;
        member.historyGrant = false;
        member.historyFromInputSeq = 2;
      } else f.run.input.sessionContext!.sourceInputSeq = boundary === 'sealed' ? 2 : 1;
      if (boundary === 'missing-provenance')
        await f.store.foldItemEvent(f.scope, 'session', {
          ...f.fold,
          throughSeq: 1,
          payload: { ...f.fold.payload, sourceInputSeq: null }
        });
      await expect(f.reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow(
        'access_denied'
      );
    }
  );

  it('observes withdrawal during a source read and on subsequent reads', async () => {
    const f = await evidenceFixture();
    f.authorizeSource.mockImplementation(async () => {
      f.core.memberships.get('session|human|owner')!.status = 'removed';
      return true;
    });
    await expect(f.reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow(
      'access_denied'
    );
    f.getCall.mockClear();
    await expect(f.reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow(
      'access_denied'
    );
    expect(f.getCall).not.toHaveBeenCalled();
  });

  it.each(['removed', 'changed', 'source-revoked', 'scoped'] as const)(
    'rejects %s evidence',
    async (mode) => {
      const f = await evidenceFixture();
      if (mode === 'removed') f.getCall.mockResolvedValue(null);
      if (mode === 'changed')
        f.getCall.mockResolvedValue({ ...f.trace, result: { different: true } });
      if (mode === 'source-revoked') f.authorizeSource.mockResolvedValue(false);
      if (mode === 'scoped') f.authorizeSource.mockResolvedValue('unsupported');
      await expect(f.reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow();
    }
  );

  it('refuses an audience change while the source authority is being read', async () => {
    const f = await evidenceFixture();
    f.authorizeSource.mockImplementation(async () => {
      await f.store.foldItemEvent(f.scope, 'session', {
        ...f.fold,
        throughSeq: 2,
        audience: 'owner'
      });
      return true;
    });
    await expect(f.reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow(
      'changed_or_unavailable'
    );
  });

  it('does not use child-run items or model messages as tool evidence', async () => {
    const f = await evidenceFixture();
    await f.store.foldItemEvent(f.scope, 'session', {
      ...f.fold,
      throughSeq: 1,
      parentItemId: 'parent'
    });
    await expect(f.reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow(
      'access_denied'
    );
    expect(f.getCall).not.toHaveBeenCalled();
  });

  it('keeps old and malformed notices complete without inventing readback references', async () => {
    const f = await evidenceFixture();
    const notices = [
      { ...f.section, text: '{invalid' },
      {
        ...f.section,
        text: JSON.stringify({
          traceReference: 'old',
          trace: { ...f.trace, invocation: undefined }
        })
      },
      {
        ...f.section,
        text: JSON.stringify({ traceReference: 'partial', trace: f.trace, truncated: true })
      }
    ];
    expect(sessionToolEvidence(notices)).toEqual([]);
    expect(sessionContextTranscript(notices)).toHaveLength(4);
    expect(sessionHistoryProjection(notices)).toEqual({
      transcript: sessionContextTranscript(notices),
      historicalEvidence: []
    });
  });
});
