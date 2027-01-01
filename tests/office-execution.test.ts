import { afterEach, describe, expect, it } from 'vitest';
import { createPluginTarget, type InvocationContext } from '@keeco/agent-runtime';
import type { ExecutionCommand } from '@keeco/contracts';
import { InMemoryDocumentStore } from '@keeco/document';
import { ComputeHost } from '@keeco/office';
import { createOfficePluginExecutor, firstPartyOfficeAuthorizer } from '@keeco/plugins/documents';

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
function world() {
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const runtime = createOfficePluginExecutor({
    store,
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: firstPartyOfficeAuthorizer({
      installations: ['installed-office']
    }),
    attachments: {
      read: async () => {
        throw new Error('No fixture attachments');
      },
      publish: async () => {
        throw new Error('No fixture attachment publication');
      }
    }
  });
  closes.push(
    () => compute.dispose(),
    () => runtime.close()
  );
  const target = createPluginTarget([runtime.executor]);
  const command = (
    operation: string,
    args: Record<string, unknown>,
    callId = 'call_office001',
    attempt = 'attempt_office001',
    actor = 'alice'
  ): ExecutionCommand => {
    const invocation: InvocationContext = {
      runId: 'run_office001',
      callId,
      attemptId: attempt,
      generation: 1,
      bindingDigest: `sha256:${'a'.repeat(64)}`,
      principal: {
        tenantId: 'personal',
        workspaceId: 'default',
        subjectId: actor,
        subjectKind: 'user',
        source: 'http-session'
      },
      modelIdentifier: null,
      modelCatalogId: null,
      modelSemanticDigest: null,
      agentReleaseId: null,
      tool: {
        capability: 'plugin.keeco-office',
        capabilityVersion: '1.1.0',
        operations: runtime.executor.operations.map((op) => op.name),
        plugin: {
          installationId: 'installed-office',
          installationControlVersion: 1,
          packageKey: 'keeco-office',
          packageVersion: '1.0.0',
          packageDigest: `sha256:${'b'.repeat(64)}`
        }
      }
    };
    return {
      callId,
      attemptId: attempt,
      leaseGeneration: 1,
      capabilityId: 'plugin.keeco-office',
      capabilityVersion: '1.1.0',
      idempotencyKey: callId,
      deadlineMs: 10000,
      authorization: { tenantId: 'personal', workspaceId: 'default', subject: actor, grants: [] },
      target: { id: 'plugin-platform', kind: 'local-trusted' },
      input: { operation, arguments: args, invocation }
    };
  };
  return { target, command, store };
}

describe('Office through the sealed plugin execution target', () => {
  it('executes the documented bullets slide command and retains exact saved text', async () => {
    const { target, command } = world();
    const description = target.describeCapability('plugin.keeco-office')!.description;
    expect(description).toContain('do not repeat them in prose or report tables');
    expect(description).toContain('Never drop content');
    const created = await target.execute(command('create', { title: '真实文字', format: 'pptx' }));
    expect(created.outcome).toBe('succeeded');
    const file = created.output!;
    const written = await target.execute(
      command(
        'transact',
        {
          documentId: file.documentId,
          baseVersion: file.version,
          baseDigest: file.digest,
          commands: [
            {
              type: 'insertSlide',
              clientRef: 'actual-second',
              layout: 'bullets',
              title: '核对范围',
              bullets: ['实际创建与保存', '两页内容核对', '固定版本下载']
            }
          ]
        },
        'write-bullets'
      )
    );
    expect(written.outcome).toBe('succeeded');
    const inspected = await target.execute(
      command('inspect', { documentId: file.documentId }, 'inspect-bullets')
    );
    expect(inspected.outcome).toBe('succeeded');
    const slides = (inspected.output!.metadata as { slides: unknown[] }).slides;
    expect(slides).toHaveLength(2);
    expect(JSON.stringify(slides[1])).toContain('核对范围');
    for (const text of ['实际创建与保存', '两页内容核对', '固定版本下载'])
      expect(JSON.stringify(slides[1])).toContain(text);
  });
  it('exposes Word creation controls and round-trips the documented compose body', async () => {
    const { target, command, store } = world();
    const schema = target.describeCapability('plugin.keeco-office')!.inputSchema!;
    const argumentsSchema = (schema.properties as Record<string, unknown>).arguments as {
      properties: Record<string, { enum?: string[]; description?: string }>;
    };
    expect(argumentsSchema.properties.format!.enum).toContain('docx');
    expect(argumentsSchema.properties.format!.enum).not.toContain('pdf');
    expect(argumentsSchema.properties.plan!.description).toContain('replaceExisting');
    const created = await target.execute(
      command('create', { title: 'Session 已发布助手验收', format: 'docx' })
    );
    expect(created.outcome).toBe('succeeded');
    expect(created.output).toMatchObject({
      format: 'docx',
      sourceName: 'Session 已发布助手验收.docx'
    });
    const documentId = created.output!.documentId as string;
    const written = await target.execute(
      command(
        'compose',
        {
          documentId,
          baseVersion: created.output!.version,
          baseDigest: created.output!.digest,
          plan: {
            kind: 'docx',
            title: '真实执行验收',
            replaceExisting: true,
            blocks: [
              { type: 'paragraph', text: '第一项：37 × 41 = 1517。', style: 'Normal' },
              { type: 'paragraph', text: '第二项：文件内容已实际保存。', style: 'Normal' }
            ]
          }
        },
        'call_word_compose'
      )
    );
    expect(written.outcome, JSON.stringify(written)).toBe('succeeded');
    const read = await target.execute(command('inspect', { documentId }, 'call_word_read'));
    expect(read.outcome).toBe('succeeded');
    const metadata = read.output!.metadata as { blocks: { text?: string }[] };
    expect(metadata.blocks.map((block) => block.text)).toEqual([
      '真实执行验收',
      '第一项：37 × 41 = 1517。',
      '第二项：文件内容已实际保存。'
    ]);
    expect(
      Buffer.from(
        (
          await store.readDocument({ tenantId: 'personal', userId: 'alice' }, documentId, 2)
        ).content.subarray(0, 2)
      ).toString()
    ).toBe('PK');
  });

  it('declares operation arguments and creates real Document bytes without passing transport fields to Office', async () => {
    const { target, command, store } = world();
    const capability = target.describeCapability('plugin.keeco-office')!;
    const schema = capability.inputSchema;
    if (!schema) throw new Error('Office capability must declare an input schema');
    expect(capability.sideEffect).toBe('idempotent');
    expect(capability.sideEffectForInput?.({ operation: 'inspect', arguments: {} })).toBe('none');
    expect(capability.sideEffectForInput?.({ operation: 'create', arguments: {} })).toBe(
      'idempotent'
    );
    expect(capability.sideEffectForInput?.({ operation: 'unknown', arguments: {} })).toBe(
      'idempotent'
    );
    expect(schema.required).toEqual(['arguments', 'operation']);
    expect(schema.additionalProperties).toBe(false);
    const created = await target.execute(
      command('create', { format: 'pptx', title: 'Real Office', theme: 'business' })
    );
    expect(created.outcome, JSON.stringify(created)).toBe('succeeded');
    expect(created.effectReport?.sideEffect).toBe('idempotent');
    const documentId = created.output!.documentId as string;
    const inspected = await target.execute(command('inspect', { documentId }, 'call_inspect001'));
    expect(inspected.outcome, JSON.stringify(inspected)).toBe('succeeded');
    expect(inspected.effectReport?.sideEffect).toBe('none');
    expect(inspected.output).toMatchObject({ version: 1, format: 'pptx' });
    const revision = await store.readDocument(
      { tenantId: 'personal', userId: 'alice' },
      documentId,
      1
    );
    expect(Buffer.from(revision.content.subarray(0, 2)).toString()).toBe('PK');
  });

  it('replays a committed mutation across different attempts of one logical call and rejects changed input', async () => {
    const { target, command } = world();
    const first = await target.execute(
      command('create', { format: 'pptx', title: 'One document' })
    );
    expect(first.outcome, JSON.stringify(first)).toBe('succeeded');
    const recovered = await target.execute(
      command(
        'create',
        { format: 'pptx', title: 'One document' },
        'call_office001',
        'attempt_recovered001'
      )
    );
    expect(recovered.outcome, JSON.stringify(recovered)).toBe('succeeded');
    expect(recovered.output).toEqual(first.output);
    const conflicting = await target.execute(
      command(
        'create',
        { format: 'pptx', title: 'Changed input' },
        'call_office001',
        'attempt_conflict001'
      )
    );
    expect(conflicting.outcome).toBe('failed');
    expect(conflicting.error?.message).toContain('幂等键');
  });

  it('keeps document access on the sealed actor and denies model self-approval', async () => {
    const { target, command } = world();
    const forged = await target.execute(
      command('create', { format: 'pptx', title: 'Forged', tenantId: 'company' })
    );
    expect(forged.outcome).toBe('failed');
    const created = await target.execute(
      command('create', { format: 'pptx', title: 'Owned' }, 'call_create002')
    );
    const documentId = created.output!.documentId as string;
    const denied = await target.execute(
      command('inspect', { documentId }, 'call_read002', 'attempt_read002', 'other')
    );
    expect(denied.outcome).toBe('failed');
    const inspected = await target.execute(command('inspect', { documentId }, 'call_inspect003'));
    const metadata = inspected.output!.metadata as { slides: { slideId: string }[] };
    const proposal = await target.execute(
      command(
        'propose',
        {
          documentId,
          baseVersion: inspected.output!.version,
          baseDigest: inspected.output!.digest,
          commands: [
            { type: 'setNotes', slideId: metadata.slides[0]!.slideId, text: 'Suggested note' }
          ]
        },
        'call_propose001'
      )
    );
    expect(proposal.outcome, JSON.stringify(proposal)).toBe('succeeded');
    const confirmed = await target.execute(
      command(
        'confirm',
        {
          documentId,
          proposalId: proposal.output!.proposalId,
          proposalDigest: proposal.output!.proposalDigest
        },
        'call_confirm001'
      )
    );
    expect(confirmed.outcome).toBe('failed');
    expect(confirmed.error?.message).toContain('model invocations cannot confirm proposals');
  });
});
