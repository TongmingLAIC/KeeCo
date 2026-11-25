/**
 * Session approval policy: approval follows what the user can lose.
 *
 * What is asserted: session bookkeeping, new documents and reads are waived;
 * edits need explicit selection or separate task scope; proposal
 * confirmation, unknown tools and malformed Office input still ask.
 */

import { describe, expect, it, vi } from 'vitest';
import { OPERATIONS } from '../../packages/plugins/src/modules/office/service/src/arguments.js';

vi.mock('@keeco/plugins/documents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/plugins/documents')>()),
  isOfficeOperation: (value: string) => (OPERATIONS as readonly string[]).includes(value)
}));

import { createSessionApprovalPolicy } from '../../packages/execution-plane/src/session-approval-policy.js';

function policy(created: string[] = []) {
  const lookups: string[] = [];
  return {
    lookups,
    policy: createSessionApprovalPolicy({
      async createdInSession({ documentId }) {
        lookups.push(documentId);
        return created.includes(documentId);
      }
    })
  };
}

const ask = (capabilityId: string, args: Record<string, unknown> = {}) => ({
  runId: 'run-1',
  tenantId: 'tenant-1',
  mode: 'on_demand' as const,
  capabilityId,
  arguments: args
});

describe('session approval policy', () => {
  it('uses the sealed explicit edit authorization without a second on-demand prompt', async () => {
    const subject = createSessionApprovalPolicy({
      createdInSession: async () => false,
      selectedEditAuthorized: async ({ documentId, baseVersion, baseDigest }) =>
        documentId === 'selected' && baseVersion === 3 && baseDigest === 'trusted'
    });
    const input = ask('session.office', {
      operation: 'transact',
      arguments: {
        documentId: 'selected',
        baseVersion: 3,
        baseDigest: 'trusted',
        commands: []
      }
    });
    expect(await subject.waiver(input)).toBe('session-owned');
    expect(await subject.waiver({ ...input, mode: 'always_ask' })).toBeNull();
    expect(
      await subject.waiver(
        ask('session.office', {
          operation: 'transact',
          arguments: {
            documentId: 'selected',
            baseVersion: 4,
            baseDigest: 'trusted',
            commands: []
          }
        })
      )
    ).toBeNull();
  });

  it('waives session bookkeeping and conversation surfaces', async () => {
    const { policy: subject } = policy();
    for (const tool of [
      'agent.plan',
      'tools.load',
      'agent.result',
      'session.evidence.read',
      'session.meeting.read',
      'session.meeting.next',
      'session.meeting.update',
      'session.question',
      'session.prompt',
      'session.delegate',
      'session.surface.publish',
      'session.resource.link',
      'session.title'
    ])
      expect(await subject.waiver(ask(tool))).toBe('session-owned');
  });

  it('waives creating, opening and reading Office documents', async () => {
    const { policy: subject, lookups } = policy();
    for (const operation of [
      'create',
      'open',
      'inspect',
      'capabilities',
      'render',
      'listproposals'
    ])
      expect(
        await subject.waiver(
          ask('session.office', { operation, arguments: { documentId: 'doc-x' } })
        )
      ).toBe('session-owned');
    expect(lookups).toEqual([]);
  });

  it('does not treat same-session creation or latest-write provenance as task consent', async () => {
    const { policy: subject, lookups } = policy(['ai-doc']);
    const edit = (documentId: string) =>
      ask('session.office', { operation: 'transact', arguments: { documentId, commands: [] } });
    expect(await subject.waiver(edit('ai-doc'))).toBeNull();
    expect(await subject.waiver(edit('uploaded-doc'))).toBeNull();
    expect(
      await subject.waiver({ ...edit('ai-doc'), capabilityId: 'plugin.keeco-office' })
    ).toBeNull();
    expect(lookups).toEqual([]);
    expect(
      await subject.waiver({
        ...ask('session.office', { operation: 'create' }),
        mode: 'always_ask'
      })
    ).toBeNull();
  });

  it('keeps proposal confirmation, malformed input and other tools with the user', async () => {
    const { policy: subject, lookups } = policy(['ai-doc']);
    expect(
      await subject.waiver(
        ask('session.office', { operation: 'confirm', arguments: { documentId: 'ai-doc' } })
      )
    ).toBe('confirmation-required');
    expect(
      await subject.waiver(
        ask('session.office', {
          operation: 'confirmtemplate',
          arguments: { revisionId: 'rev-1', purposes: [{ order: 1, purpose: '封面' }] }
        })
      )
    ).toBe('confirmation-required');
    expect(
      await subject.waiver(
        ask('session.office', {
          operation: 'revoketemplate',
          arguments: { revisionId: 'rev-1' }
        })
      )
    ).toBe('confirmation-required');
    expect(
      await subject.waiver(
        ask('session.office', { operation: 'confirmbrand', arguments: { brandId: 'brand-1' } })
      )
    ).toBe('confirmation-required');
    expect(
      await subject.waiver(
        ask('session.office', { operation: 'revokebrand', arguments: { brandId: 'brand-1' } })
      )
    ).toBe('confirmation-required');
    expect(
      await subject.waiver(ask('session.office', { operation: 'transact', arguments: {} }))
    ).toBeNull();
    expect(await subject.waiver(ask('session.office', { operation: 'unknown-op' }))).toBeNull();
    for (const tool of ['web.fetch', 'files.write', 'exec_command', 'mcp.remote.call'])
      expect(await subject.waiver(ask(tool, { path: '/tmp/x' }))).toBeNull();
    expect(lookups).toEqual([]);
  });
});
