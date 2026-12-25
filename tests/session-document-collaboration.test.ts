import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  sessionDocumentReferencesSchema,
  type ExecutionCommand,
  type SessionDocumentReference
} from '@keeco/contracts';
import { ComputeHost, OfficeService } from '@keeco/office';
import { InMemoryDocumentStore } from '@keeco/document';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import { createOfficeUseTarget, type OfficeUseDatabase } from '@keeco/plugins/documents';
import { AgentRunService, InMemoryRunStore } from '@keeco/agent-runtime';
import {
  createSessionDocumentVerifier,
  verifySessionDocumentReferences
} from '@keeco/plugins/documents';
import { PDFDocument, PDFHexString, PDFName } from 'pdf-lib';

const actor = { tenantId: 'tenant-1', userId: 'user-1' };
const hosts: ComputeHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.dispose()));
});

async function fixture(pdfSource?: Uint8Array) {
  const store = new InMemoryDocumentStore();
  const host = new ComputeHost();
  hosts.push(host);
  const service = new OfficeService({
    store,
    compute: (job, signal) => host.run(job, signal),
    installationAuthorizer: { authorize: async () => true },
    attachments: {
      read: async () => {
        if (pdfSource) return { name: '协作.pdf', content: pdfSource };
        throw new Error('unused');
      },
      publish: async (_actor, id, name) => ({ id, name })
    }
  });
  const created = (await service.invoke(
    actor,
    pdfSource ? 'open' : 'create',
    JSON.stringify(
      pdfSource ? { attachmentId: 'pdf-source' } : { title: '协作.txt', format: 'text' }
    ),
    'create'
  )) as { documentId: string; version: number; digest: string };
  const saved = pdfSource
    ? created
    : ((await service.invoke(
        actor,
        'transact',
        JSON.stringify({
          documentId: created.documentId,
          baseVersion: created.version,
          baseDigest: created.digest,
          commands: [
            {
              type: 'patchSourceRange',
              startCharacter: 0,
              endCharacter: 1,
              expectedText: '\n',
              replacement: 'alpha beta'
            }
          ]
        }),
        'save'
      )) as typeof created);
  const reference: SessionDocumentReference = {
    selection: {
      documentId: saved.documentId,
      version: saved.version,
      digest: saved.digest,
      format: 'text',
      name: '协作.txt',
      label: '开头',
      startCharacter: 0,
      endCharacter: 5
    },
    annotations: []
  };
  const references = [reference];
  const target = createOfficeUseTarget({
    engine: {
      query: vi.fn(async () => ({
        rowCount: 1,
        rows: [{ ceiling: JSON.stringify({ documentReferences: references }) }]
      }))
    } as unknown as OfficeUseDatabase,
    invoke: async (context, operation, body, key, report) => {
      try {
        return await service.invokeWithContext(context, operation, body, key);
      } finally {
        report({ resource: 'office-cordis-scope', released: true });
      }
    }
  });
  function command(
    operation: string,
    args: Record<string, unknown>,
    callId = operation
  ): ExecutionCommand {
    return {
      callId,
      attemptId: `attempt-${callId}`,
      leaseGeneration: 1,
      capabilityId: 'office.use',
      capabilityVersion: '1.0.0',
      input: {
        operation,
        arguments: args,
        invocation: {
          runId: 'run-1',
          callId,
          attemptId: `attempt-${callId}`,
          generation: 1,
          bindingDigest: 'digest',
          principal: {
            tenantId: actor.tenantId,
            workspaceId: 'workspace-1',
            subjectId: actor.userId,
            subjectKind: 'user',
            source: 'http-session'
          },
          modelIdentifier: null,
          modelCatalogId: null,
          modelSemanticDigest: null,
          agentReleaseId: null,
          tool: {
            capability: 'office.use',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: []
          }
        }
      },
      idempotencyKey: callId,
      deadlineMs: 10000,
      authorization: {
        tenantId: actor.tenantId,
        workspaceId: 'workspace-1',
        subject: actor.userId,
        grants: []
      },
      target: { id: 'office-use', kind: 'local-trusted' }
    };
  }
  return { store, service, target, reference, references, saved, command };
}

describe('document human and AI collaboration boundary', () => {
  it('compares the authorized source rows without assuming that higher values pass', async () => {
    const { store, service, target, reference, references, command } = await fixture();
    const book = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'xlsx', title: '试点' }),
      'create-book'
    )) as { documentId: string; version: number; digest: string };
    const revision = (await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: book.documentId,
        baseVersion: book.version,
        baseDigest: book.digest,
        commands: [
          ['B1', '试点目标'],
          ['C1', '上版实绩'],
          ['D1', '本版实绩'],
          ['E1', '实际'],
          ['B2', 100],
          ['C2', 105],
          ['D2', 92],
          ['E2', 654321],
          ['B3', 100],
          ['D3', 103],
          ['B4', 100],
          ['D4', 100]
        ].map(([cell, value]) => ({
          type: 'setTableCell',
          sheetId: 's1',
          cell,
          ...(typeof value === 'number' ? { number: value } : { value })
        }))
      }),
      'save-book'
    )) as typeof book;
    reference.comparisonRole = 'target';
    reference.intent = 'analyze';
    const source: SessionDocumentReference = {
      selection: {
        documentId: revision.documentId,
        version: revision.version,
        digest: revision.digest,
        format: 'xlsx',
        name: '试点.xlsx',
        label: '规则已经失效',
        sheetId: 's1',
        range: 'B1:D4'
      },
      comparisonRole: 'source',
      intent: 'analyze',
      annotations: []
    };
    references.push(source);
    await verifySessionDocumentReferences(store, actor, references);
    const read = async (window?: Record<string, unknown>) => {
      const receipt = await target.execute(
        command('inspect', { documentId: revision.documentId, target: window })
      );
      expect(receipt.outcome).toBe('succeeded');
      return receipt.output!;
    };
    const inspected = await read();
    expect(inspected.comparisonEvidence).toEqual({
      comparisons: [
        {
          sheetId: 's1',
          actualCell: 'D2',
          actual: '92',
          targetCell: 'B2',
          target: '100',
          relation: '<'
        },
        {
          sheetId: 's1',
          actualCell: 'D3',
          actual: '103',
          targetCell: 'B3',
          target: '100',
          relation: '>'
        },
        {
          sheetId: 's1',
          actualCell: 'D4',
          actual: '100',
          targetCell: 'B4',
          target: '100',
          relation: '='
        }
      ],
      scope: expect.stringContaining('不能证明规则变更或失效')
    });
    expect(JSON.stringify(inspected)).not.toMatch(/654321|规则已经失效/);
    source.selection.range = 'B1:E4';
    expect(await read()).not.toHaveProperty('comparisonEvidence');
    expect(
      await read({ sheetId: 's1', rowStart: 1, columnStart: 2, rowCount: 4, columnCount: 3 })
    ).not.toHaveProperty('comparisonEvidence');
    source.selection.range = 'B1:C4';
    expect(await read()).not.toHaveProperty('comparisonEvidence');
    source.selection.range = 'B1:D4';
    source.comparisonRole = 'target';
    reference.comparisonRole = 'source';
    expect(await read()).not.toHaveProperty('comparisonEvidence');
  });

  it('compares selected revisions without editing the source or committing changes to the target', async () => {
    const { store, service, target, reference, references, saved, command } = await fixture();
    const source = (await service.invoke(
      actor,
      'create',
      JSON.stringify({
        format: 'docx',
        title: '基准',
        plan: { kind: 'docx', title: '基准', blocks: [{ type: 'paragraph', text: 'gamma' }] }
      }),
      'create-source'
    )) as typeof saved;
    reference.comparisonRole = 'target';
    reference.intent = 'suggest';
    const baseline: SessionDocumentReference = {
      selection: {
        documentId: source.documentId,
        format: 'docx',
        name: '基准.docx',
        version: source.version,
        digest: source.digest,
        label: '依据'
      },
      annotations: [],
      comparisonRole: 'source',
      intent: 'analyze'
    };
    references.push(baseline);
    const verify = createSessionDocumentVerifier(() => store);
    const verified = await verify(actor, references);
    expect(verified.map((item) => item.comparisonRole)).toEqual(['target', 'source']);
    const guidance = verify.describe(verified);
    expect(guidance).toContain('只读基准');
    expect(guidance).toContain('正文');
    expect(guidance).not.toContain('单元格');
    expect(verify.describe([{ ...reference, comparisonRole: undefined }])).not.toContain(
      '只读基准'
    );
    for (const item of verified) {
      expect(
        await target.execute(
          command('inspect', { documentId: item.selection.documentId }, item.selection.documentId)
        )
      ).toMatchObject({ outcome: 'succeeded' });
    }
    const patch = {
      documentId: saved.documentId,
      baseVersion: saved.version,
      baseDigest: saved.digest,
      commands: [
        {
          type: 'patchSourceRange',
          startCharacter: 0,
          endCharacter: 5,
          expectedText: 'alpha',
          replacement: 'gamma'
        }
      ]
    };
    expect(
      await target.execute(
        command(
          'transact',
          {
            ...patch,
            documentId: source.documentId,
            baseVersion: source.version,
            baseDigest: source.digest,
            commands: [{ type: 'insertParagraph', text: 'new' }]
          },
          'write-source'
        )
      )
    ).toMatchObject({ outcome: 'failed', error: { code: 'review_scope_denied' } });
    expect(await target.execute(command('transact', patch, 'write-target'))).toMatchObject({
      outcome: 'succeeded',
      output: { status: 'pending' }
    });
    for (const item of verified)
      expect((await store.readDocument(actor, item.selection.documentId, 0)).digest).toBe(
        item.selection.digest
      );

    for (const invalid of [
      [baseline],
      [reference],
      [reference, { ...baseline, intent: 'suggest' }],
      [baseline, { ...reference, intent: 'edit' }],
      [baseline, { ...reference, comparisonRole: undefined }],
      [baseline, { ...reference, selection: baseline.selection }],
      [
        reference,
        baseline,
        { ...baseline, selection: { ...baseline.selection, documentId: 'another' } }
      ]
    ])
      expect(sessionDocumentReferencesSchema.safeParse(invalid).success).toBe(false);
    reference.intent = 'edit';
    await expect(verifySessionDocumentReferences(store, actor, references)).rejects.toThrow(
      'invalid'
    );
    expect((await target.execute(command('transact', patch, 'invalid-seal'))).outcome).toBe(
      'failed'
    );
  });
  it('labels PDF note reads and write receipts as partial and preserves the other native note', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([300, 300]);
    const refs = ['选中的便签', '范围外人工便签'].map((text) =>
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Text',
          Rect: [20, 20, 42, 42],
          Contents: PDFHexString.fromText(text),
          P: page.ref
        })
      )
    );
    page.node.set(PDFName.of('Annots'), pdf.context.obj(refs));
    const { target, reference, saved, command, service } = await fixture(await pdf.save());
    reference.intent = 'edit';
    reference.selection = {
      documentId: saved.documentId,
      version: saved.version,
      digest: saved.digest,
      format: 'pdf',
      name: '协作.pdf',
      label: '选中的便签',
      page: 1,
      annotationId: `${refs[0]!.objectNumber}R`
    };
    const read = await target.execute(command('inspect', { documentId: saved.documentId }));
    expect(read).toMatchObject({
      outcome: 'succeeded',
      output: {
        metadata: {
          partial: true,
          coverage: 'human-selection-only',
          omittedContent: expect.stringContaining('does not mean absence'),
          pages: [{ annotations: [{ text: '选中的便签' }] }]
        }
      }
    });
    expect(JSON.stringify(read)).not.toContain('范围外人工便签');
    const write = await target.execute(
      command('transact', {
        documentId: saved.documentId,
        baseVersion: saved.version,
        baseDigest: saved.digest,
        commands: [
          {
            type: 'setPdfNote',
            page: 1,
            annotationId: reference.selection.annotationId,
            text: 'Agent 修改'
          }
        ]
      })
    );
    expect(write).toMatchObject({
      outcome: 'succeeded',
      output: {
        metadata: {
          partial: true,
          coverage: 'human-selection-only',
          pages: [{ annotations: [{ text: 'Agent 修改' }] }]
        }
      }
    });
    expect(JSON.stringify(write)).not.toContain('范围外人工便签');
    const current = await service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: saved.documentId }),
      ''
    );
    expect(JSON.stringify(current)).toContain('范围外人工便签');
  });

  it('commits an explicitly authorized direct edit and replays its receipt without repeating it', async () => {
    const { store, target, reference, saved, command } = await fixture();
    reference.intent = 'edit';
    const edit = command('transact', {
      documentId: saved.documentId,
      baseVersion: saved.version,
      baseDigest: saved.digest,
      commands: [
        {
          type: 'patchSourceRange',
          startCharacter: 0,
          endCharacter: 5,
          expectedText: 'alpha',
          replacement: 'gamma'
        }
      ]
    });
    const receipt = await target.execute(edit);
    expect(receipt).toMatchObject({ outcome: 'succeeded', output: { version: saved.version + 1 } });
    expect(
      new TextDecoder().decode((await store.readDocument(actor, saved.documentId, 0)).content)
    ).toBe('gamma beta');
    expect(await target.execute(edit)).toMatchObject({
      outcome: 'succeeded',
      output: receipt.output
    });
    expect((await store.readDocument(actor, saved.documentId, 0)).version).toBe(saved.version + 1);
  });

  it('enforces analysis intent even when the model asks to propose or directly write', async () => {
    const { store, target, reference, saved, command } = await fixture();
    reference.intent = 'analyze';
    for (const operation of ['transact', 'propose']) {
      expect(
        await target.execute(
          command(operation, {
            documentId: saved.documentId,
            baseVersion: saved.version,
            baseDigest: saved.digest,
            commands: [
              {
                type: 'patchSourceRange',
                startCharacter: 0,
                endCharacter: 5,
                expectedText: 'alpha',
                replacement: 'gamma'
              }
            ]
          })
        )
      ).toMatchObject({ outcome: 'failed', error: { code: 'review_scope_denied' } });
    }
    expect(
      new TextDecoder().decode((await store.readDocument(actor, saved.documentId, 0)).content)
    ).toBe('alpha beta');
  });

  it('refuses stale direct edits after a human changes the document', async () => {
    const { store, service, target, reference, saved, command } = await fixture();
    reference.intent = 'edit';
    await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: saved.documentId,
        baseVersion: saved.version,
        baseDigest: saved.digest,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 6,
            endCharacter: 10,
            expectedText: 'beta',
            replacement: 'human'
          }
        ]
      }),
      'human-before-agent'
    );
    expect(
      await target.execute(
        command('transact', {
          documentId: saved.documentId,
          baseVersion: saved.version,
          baseDigest: saved.digest,
          commands: [
            {
              type: 'patchSourceRange',
              startCharacter: 0,
              endCharacter: 5,
              expectedText: 'alpha',
              replacement: 'gamma'
            }
          ]
        })
      )
    ).toMatchObject({ outcome: 'failed' });
    expect(
      new TextDecoder().decode((await store.readDocument(actor, saved.documentId, 0)).content)
    ).toBe('alpha human');
  });

  it('rejects missing document IDs and enforces selection coverage on large edit batches', async () => {
    const { target, saved, command } = await fixture();
    expect(
      await target.execute(command('propose', { commands: [{ type: 'setTextBody' }] }))
    ).toMatchObject({
      outcome: 'failed',
      error: { code: 'invalid_request', message: expect.stringContaining('arguments.documentId') }
    });
    expect(
      await target.execute(
        command('propose', {
          documentId: saved.documentId,
          commands: Array.from({ length: 101 }, () => ({ type: 'setTextBody' }))
        })
      )
    ).toMatchObject({
      outcome: 'failed',
      error: { code: 'review_scope_denied' }
    });
  });

  it('keeps a whole-document read pinned after a human commits a newer version', async () => {
    const { service, target, reference, command } = await fixture();
    const saved = (await service.invoke(
      actor,
      'create',
      JSON.stringify({
        format: 'docx',
        title: 'Whole document',
        plan: {
          kind: 'docx',
          title: 'Whole document',
          blocks: [{ type: 'paragraph', text: 'alpha' }]
        }
      }),
      'word-create'
    )) as { documentId: string; version: number; digest: string };
    reference.selection = {
      documentId: saved.documentId,
      version: saved.version,
      digest: saved.digest,
      format: 'docx',
      name: 'Whole document.docx',
      label: 'Whole document'
    };
    expect(
      await target.execute(command('inspect', { documentId: saved.documentId }, 'before'))
    ).toMatchObject({ outcome: 'succeeded' });
    await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: saved.documentId,
        baseVersion: saved.version,
        baseDigest: saved.digest,
        commands: [{ type: 'insertParagraph', text: 'human edit' }]
      }),
      'human-update'
    );
    const stale = await target.execute(
      command('inspect', { documentId: saved.documentId }, 'after')
    );
    expect(stale).toMatchObject({
      outcome: 'failed',
      error: { code: 'review_scope_denied', message: expect.stringContaining('Stop retrying') }
    });
    expect(stale.output).toBeUndefined();
  });

  it('checks ownership and exact current baseline before admission', async () => {
    const { store, reference } = await fixture();
    expect(await verifySessionDocumentReferences(store, actor, [reference])).toHaveLength(1);
    await expect(
      verifySessionDocumentReferences(store, { ...actor, userId: 'other' }, [reference])
    ).rejects.toThrow('not_authorized');
    await expect(
      verifySessionDocumentReferences(store, actor, [
        { ...reference, selection: { ...reference.selection, version: 1 } }
      ])
    ).rejects.toThrow('stale');
    await expect(
      verifySessionDocumentReferences(store, actor, [
        { ...reference, selection: { ...reference.selection, endCharacter: 0 } }
      ])
    ).rejects.toThrow('invalid');
  });

  it('narrows reads, converts direct writes into proposals, and commits only on human confirmation', async () => {
    const { store, service, target, reference, saved, command } = await fixture();
    const read = await target.execute(command('inspect', { documentId: saved.documentId }));
    expect(read).toMatchObject({ outcome: 'succeeded', output: { metadata: { text: 'alpha' } } });
    const proposed = await target.execute(
      command('transact', {
        documentId: saved.documentId,
        baseVersion: saved.version,
        baseDigest: saved.digest,
        commands: JSON.stringify([
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 5,
            expectedText: 'alpha',
            replacement: 'gamma'
          }
        ])
      })
    );
    expect(proposed).toMatchObject({
      outcome: 'succeeded',
      output: { status: 'pending', version: saved.version }
    });
    expect(
      new TextDecoder().decode((await store.readDocument(actor, saved.documentId, 0)).content)
    ).toBe('alpha beta');
    const proposal = proposed.output as { proposalId: string; proposalDigest: string };
    const persisted = await store.readProposal(actor, saved.documentId, proposal.proposalId);
    expect(persisted.metadata).toMatchObject({
      reviewScopes: [
        {
          documentId: reference.selection.documentId,
          version: reference.selection.version,
          startCharacter: 0,
          endCharacter: 5,
          reviewAnnotations: []
        }
      ]
    });
    expect(
      await target.execute(command('confirm', { documentId: saved.documentId, ...proposal }))
    ).toMatchObject({ outcome: 'failed' });
    await service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: saved.documentId,
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest
      }),
      'human-confirm'
    );
    expect(
      new TextDecoder().decode((await store.readDocument(actor, saved.documentId, 0)).content)
    ).toBe('gamma beta');
  });

  it('refuses an out-of-range edit and a stale proposal without overwriting human edits', async () => {
    const { store, service, target, saved, command } = await fixture();
    const args = {
      documentId: saved.documentId,
      baseVersion: saved.version,
      baseDigest: saved.digest,
      commands: JSON.stringify([
        {
          type: 'patchSourceRange',
          startCharacter: 6,
          endCharacter: 10,
          expectedText: 'beta',
          replacement: 'changed'
        }
      ])
    };
    expect(await target.execute(command('transact', args))).toMatchObject({
      outcome: 'failed',
      error: { code: 'review_scope_denied' }
    });
    const candidate = await target.execute(
      command('propose', {
        ...args,
        commands: JSON.stringify([
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 5,
            expectedText: 'alpha',
            replacement: 'gamma'
          }
        ])
      })
    );
    const proposal = candidate.output as { proposalId: string; proposalDigest: string };
    await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        ...args,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 6,
            endCharacter: 10,
            expectedText: 'beta',
            replacement: 'human'
          }
        ]
      }),
      'human-write'
    );
    await expect(
      service.invoke(
        actor,
        'confirm',
        JSON.stringify({
          documentId: saved.documentId,
          proposalId: proposal.proposalId,
          proposalDigest: proposal.proposalDigest
        }),
        'stale-confirm'
      )
    ).rejects.toMatchObject({ code: 'version_conflict' });
    expect(
      new TextDecoder().decode((await store.readDocument(actor, saved.documentId, 0)).content)
    ).toBe('alpha human');
    expect(
      await target.execute(command('inspect', { documentId: 'another-document' }, 'other'))
    ).toMatchObject({ outcome: 'failed', error: { code: 'review_scope_denied' } });
  });

  it('limits a selected-document run to discovered scoped tools and refuses unscoped tool or agent bypasses', async () => {
    const { store, reference } = await fixture();
    const runStore = new InMemoryRunStore();
    const runs = new AgentRunService({
      store: runStore,
      targets: [],
      authority: 'test',
      scope: { tenantId: actor.tenantId, workspaceId: 'workspace-1' },
      workerId: 'test'
    });
    const prepare = vi
      .spyOn(runs, 'prepareSessionExecution')
      .mockResolvedValue({ outcome: 'refused', reason: 'observed', message: 'Observed binding' });
    const port = createAgentRunSessionExecutionPort({
      recordedResults: recordedResultFacts,
      runs,
      runStore,
      workspaceId: 'workspace-1',
      documentReferenceTools: ['documents.other', 'documents.unavailable'],
      nativeTools: ['documents.other', 'office.use', 'session.delegate'],
      session: {
        store: {} as never,
        admission: {} as never,
        verifyDocumentReferences: createSessionDocumentVerifier(() => store)
      }
    });
    const input = {
      idempotencyKey: 'test',
      prompt: 'change',
      plugins: [],
      documentReferences: [reference],
      actor: {
        type: 'human' as const,
        id: actor.userId,
        authorityCeiling: { tenantId: actor.tenantId }
      }
    };
    await port.preflight(input);
    expect(prepare.mock.calls[0]?.[0].tools).toEqual(['documents.other']);
    expect(await port.preflight({ ...input, agentId: 'agent' })).toMatchObject({ ok: false });
    expect(
      await port.preflight({
        ...input,
        plugins: [{ installationId: 'plugin', controlVersion: 1, operations: ['transact'] }]
      })
    ).toMatchObject({ ok: false });
  });
});

async function wordRangeFixture() {
  const fixtureValue = await fixture();
  const { service, reference } = fixtureValue;
  const saved = (await service.invoke(
    actor,
    'create',
    JSON.stringify({
      format: 'docx',
      title: '选区协作',
      plan: {
        kind: 'docx',
        title: '选区协作',
        blocks: [{ type: 'paragraph', text: '前😀重点私密尾巴' }]
      }
    }),
    'word-range-create'
  )) as { documentId: string; version: number; digest: string };
  const read = (await service.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: saved.documentId }),
    ''
  )) as { metadata: { blocks: { blockId: string; text: string }[] } };
  const blockId = read.metadata.blocks.find((block) => block.text === '前😀重点私密尾巴')!.blockId;
  reference.selection = {
    documentId: saved.documentId,
    version: saved.version,
    digest: saved.digest,
    blockId,
    format: 'docx',
    name: '选区协作.docx',
    label: '重点',
    startCharacter: 2,
    endCharacter: 4
  };
  reference.intent = 'edit';
  return { ...fixtureValue, saved, blockId };
}

it('reads only a Unicode Word selection and tracks growing edits without disclosing neighbours', async () => {
  const { target, service, command, saved, blockId } = await wordRangeFixture();
  const read = await target.execute(command('inspect', { documentId: saved.documentId }));
  expect(read).toMatchObject({
    outcome: 'succeeded',
    output: {
      metadata: {
        partial: true,
        blocks: [{ blockId, text: '重点', startCharacter: 2, endCharacter: 4 }]
      }
    }
  });
  expect(JSON.stringify(read)).not.toContain('私密');
  const edited = await target.execute(
    command('transact', {
      documentId: saved.documentId,
      baseVersion: saved.version,
      baseDigest: saved.digest,
      commands: [
        { type: 'replaceTextRange', blockId, start: 2, count: 2, text: '新句😀' },
        { type: 'setRunStyle', blockId, start: 2, count: 3, bold: true }
      ]
    })
  );
  expect(edited).toMatchObject({ outcome: 'succeeded', output: { version: saved.version + 1 } });
  expect(JSON.stringify(edited)).not.toContain('私密');
  const current = await service.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: saved.documentId }),
    ''
  );
  expect(JSON.stringify(current)).toContain('前😀新句😀私密尾巴');
  expect(
    await target.execute(command('inspect', { documentId: saved.documentId }, 'stale-read'))
  ).toMatchObject({ outcome: 'failed', error: { code: 'review_scope_denied' } });
});

it('atomically rejects attempts to escape a shrinking Word selection and whole-paragraph commands', async () => {
  const { target, service, command, saved, blockId } = await wordRangeFixture();
  for (const [index, commands] of [
    [{ type: 'setTextBody', blockId, text: '覆盖整段' }],
    [{ type: 'setRunStyle', blockId, bold: true }],
    [
      { type: 'replaceTextRange', blockId, start: 2, count: 2, text: '新' },
      { type: 'replaceTextRange', blockId, start: 3, count: 1, text: '越界' }
    ]
  ].entries()) {
    expect(
      await target.execute(
        command(
          'transact',
          {
            documentId: saved.documentId,
            baseVersion: saved.version,
            baseDigest: saved.digest,
            commands
          },
          `deny-${index}`
        )
      )
    ).toMatchObject({ outcome: 'failed', error: { code: 'review_scope_denied' } });
  }
  const current = await service.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: saved.documentId }),
    ''
  );
  expect(JSON.stringify(current)).toContain('前😀重点私密尾巴');
});

it('keeps sequential Word range edits together when a human partially accepts a proposal', async () => {
  const { target, service, command, saved, blockId, reference } = await wordRangeFixture();
  reference.intent = 'suggest';
  const proposed = await target.execute(
    command('propose', {
      documentId: saved.documentId,
      baseVersion: saved.version,
      baseDigest: saved.digest,
      commands: [
        { type: 'replaceTextRange', blockId, start: 2, count: 2, text: '新句😀' },
        { type: 'setRunStyle', blockId, start: 2, count: 3, bold: true }
      ]
    })
  );
  expect(proposed.outcome).toBe('succeeded');
  expect(JSON.stringify(proposed)).not.toContain('私密');
  const receipt = proposed.output as { proposalId: string; proposalDigest: string };
  const confirm = {
    documentId: saved.documentId,
    ...receipt,
    baseVersion: saved.version,
    baseDigest: saved.digest
  };
  await expect(
    service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: confirm.documentId,
        proposalId: receipt.proposalId,
        proposalDigest: receipt.proposalDigest,
        baseVersion: saved.version,
        baseDigest: saved.digest,
        acceptedCommandIndexes: [1]
      }),
      'partial-range'
    )
  ).rejects.toMatchObject({ code: 'invalid_request' });
  const accepted = await service.invoke(
    actor,
    'confirm',
    JSON.stringify({
      documentId: saved.documentId,
      proposalId: receipt.proposalId,
      proposalDigest: receipt.proposalDigest,
      baseVersion: saved.version,
      baseDigest: saved.digest,
      acceptedCommandIndexes: [1, 0]
    }),
    'all-range'
  );
  expect(JSON.stringify(accepted)).toContain('前😀新句😀私密尾巴');
});

async function pptRangeFixture() {
  const context = await fixture();
  const created = (await context.service.invoke(
    actor,
    'create',
    JSON.stringify({ title: '选区协作', format: 'pptx' }),
    'ppt-range-create'
  )) as { documentId: string; version: number; digest: string };
  const read = (await context.service.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: created.documentId }),
    ''
  )) as {
    metadata: {
      slides: {
        slideId: string;
        elements: { elementId: string; paragraphs: { paragraphId: string; text: string }[] }[];
      }[];
    };
  };
  const slide = read.metadata.slides[0]!,
    element = slide.elements.find((e) => e.paragraphs?.length)!;
  const saved = (await context.service.invoke(
    actor,
    'transact',
    JSON.stringify({
      documentId: created.documentId,
      baseVersion: created.version,
      baseDigest: created.digest,
      commands: [
        {
          type: 'setTextBody',
          elementId: element.elementId,
          paragraphs: [{ runs: [{ text: '前😀重点私密尾巴' }] }]
        }
      ]
    }),
    'ppt-text'
  )) as typeof created;
  const current = (await context.service.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: created.documentId }),
    ''
  )) as typeof read;
  const paragraphId = current.metadata.slides[0]!.elements.find(
    (e) => e.elementId === element.elementId
  )!.paragraphs[0]!.paragraphId;
  context.reference.selection = {
    documentId: saved.documentId,
    version: saved.version,
    digest: saved.digest,
    format: 'pptx',
    slideId: slide.slideId,
    elementId: element.elementId,
    startCharacter: 2,
    endCharacter: 4,
    name: '选区协作.pptx',
    label: '重点'
  };
  context.reference.intent = 'edit';
  return { ...context, saved, paragraphId, elementId: element.elementId };
}

it('PPT selected text crosses the actual Cordis gate with exact native edits and no neighbouring disclosure', async () => {
  const { target, service, command, saved, paragraphId, elementId } = await pptRangeFixture();
  const read = await target.execute(command('inspect', { documentId: saved.documentId }));
  expect(read).toMatchObject({
    outcome: 'succeeded',
    output: {
      metadata: {
        partial: true,
        slides: [
          {
            elements: [
              {
                elementId,
                textRanges: [{ paragraphId, startScalar: 2, endScalar: 4, text: '重点' }]
              }
            ]
          }
        ]
      }
    }
  });
  expect(JSON.stringify(read)).not.toContain('私密');
  const edited = await target.execute(
    command('transact', {
      documentId: saved.documentId,
      baseVersion: saved.version,
      baseDigest: saved.digest,
      commands: [
        {
          type: 'replaceTextRange',
          stylePolicy: 'inheritRangeStart',
          elementId,
          paragraphId,
          range: { startScalar: 2, endScalar: 4 },
          expectedText: '重点',
          text: '新'
        },
        {
          type: 'replaceTextRange',
          stylePolicy: 'inheritRangeStart',
          elementId,
          paragraphId,
          range: { startScalar: 2, endScalar: 3 },
          expectedText: '新',
          text: '完成'
        }
      ]
    })
  );
  expect(edited, JSON.stringify(edited)).toMatchObject({
    outcome: 'succeeded',
    output: { version: saved.version + 1 }
  });
  expect(edited.output).not.toHaveProperty('metadata');
  expect(JSON.stringify(edited)).not.toContain('私密');
  const current = await service.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: saved.documentId }),
    ''
  );
  expect(JSON.stringify(current)).toContain('前😀完成私密尾巴');
  expect(
    await target.execute(command('inspect', { documentId: saved.documentId }, 'stale'))
  ).toMatchObject({ outcome: 'failed', error: { code: 'review_scope_denied' } });
});
it('PPT selected text refuses object-wide changes and sequential escapes atomically', async () => {
  const { target, service, command, saved, paragraphId, elementId } = await pptRangeFixture();
  const edit = {
    type: 'replaceTextRange',
    stylePolicy: 'inheritRangeStart',
    elementId,
    paragraphId,
    range: { startScalar: 2, endScalar: 4 },
    expectedText: '重点',
    text: '新'
  };
  for (const [index, commands] of [
    [{ type: 'setTextBody', elementId, paragraphs: [{ runs: [{ text: '覆盖' }] }] }],
    [edit, { ...edit, range: { startScalar: 3, endScalar: 4 }, expectedText: '私', text: '坏' }],
    [{ ...edit, paragraphId: 'forged' }]
  ].entries()) {
    expect(
      await target.execute(
        command(
          'transact',
          {
            documentId: saved.documentId,
            baseVersion: saved.version,
            baseDigest: saved.digest,
            commands
          },
          `ppt-deny-${index}`
        )
      )
    ).toMatchObject({ outcome: 'failed', error: { code: 'review_scope_denied' } });
  }
  const current = await service.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: saved.documentId }),
    ''
  );
  expect(current).toMatchObject({ version: saved.version });
  expect(JSON.stringify(current)).toContain('前😀重点私密尾巴');
});
