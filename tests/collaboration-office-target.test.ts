import type { OfficeUseDatabase } from '@keeco/plugins/documents';
import { describe, expect, it, vi } from 'vitest';
import type { ExecutionCommand } from '@keeco/contracts';
import {
  OfficeServiceError,
  OfficeResourceError,
  parseInvocation,
  type OfficeInvocationContext
} from '@keeco/office';
import { SLIDE_LAYOUTS } from '@keeco/office-kernel';
import { discoverNativeTargetTools } from '@keeco/execution-plane';
import {
  OFFICE_USE_CAPABILITY,
  createOfficeUseTarget,
  type OfficeReleaseReporter
} from '@keeco/plugins/documents';

it('discovers the Office tool and its document scope from the plugin target', () => {
  const target = createOfficeUseTarget({ authorize: async () => [], invoke: vi.fn() });
  const discovered = discoverNativeTargetTools([target], vi.fn());
  expect(discovered.ids).toEqual([OFFICE_USE_CAPABILITY]);
  expect(discovered.documentReferenceTools).toEqual([OFFICE_USE_CAPABILITY]);
  expect(discovered.definitions.map((definition) => definition.name)).toEqual([
    OFFICE_USE_CAPABILITY
  ]);
  expect(target.canExecute('session.office')).toBe(false);
});

function command(attemptId = 'attempt-1'): ExecutionCommand {
  return {
    callId: 'call-1',
    attemptId,
    leaseGeneration: 1,
    capabilityId: OFFICE_USE_CAPABILITY,
    capabilityVersion: '1.0.0',
    input: {
      operation: 'create',
      arguments: { title: 'Authorized document', format: 'pptx' },
      invocation: {
        runId: 'inner-1',
        callId: 'call-1',
        attemptId,
        generation: 1,
        bindingDigest: 'digest',
        principal: {
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          subjectId: 'user-1',
          subjectKind: 'user',
          source: 'http-session'
        },
        modelIdentifier: null,
        modelCatalogId: null,
        modelSemanticDigest: null,
        agentReleaseId: null,
        tool: {
          capability: OFFICE_USE_CAPABILITY,
          capabilityVersion: '1.0.0',
          plugin: null,
          operations: []
        }
      }
    },
    idempotencyKey: 'office-key',
    deadlineMs: 10_000,
    authorization: {
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      subject: 'user-1',
      grants: []
    },
    target: { id: 'office-use', kind: 'local-trusted' }
  };
}

describe('Session Cordis Office dispatch gate', () => {
  it('allows export only with a whole-document reference and passes its pinned revision to Office', async () => {
    const scope = {
      documentId: 'doc',
      version: 3,
      digest: 'c'.repeat(64),
      format: 'docx' as const
    };
    let scopes = [scope];
    const invoke = vi.fn(async (_context: OfficeInvocationContext) => ({
      documentId: 'doc',
      version: 3,
      digest: scope.digest,
      format: 'docx',
      attachmentId: 'attachment'
    }));
    const target = createOfficeUseTarget({ authorize: async () => scopes, invoke });
    const request = command();
    request.input['operation'] = 'export';
    request.input['arguments'] = { documentId: 'doc' };
    expect(await target.execute(request)).toMatchObject({
      outcome: 'succeeded',
      output: { attachmentId: 'attachment' }
    });
    expect(invoke.mock.calls[0]?.[0]).toMatchObject({ reviews: [scope] });
    scopes = [{ ...scope, ...{ blockId: 'p1' } }];
    expect(await target.execute(request)).toMatchObject({
      outcome: 'failed',
      error: { code: 'review_scope_denied' }
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('preserves resource capacity guidance without relabelling it as an argument error', async () => {
    const message =
      'Office 文件读取需要处理 22020096 字节；本次可处理 18000000 字节。请释放资源后重试；原文件未修改。';
    const result = await createOfficeUseTarget({
      engine: {
        query: vi.fn(async () => ({ rows: [{ ceiling: null }] }))
      } as unknown as OfficeUseDatabase,
      invoke: async () => {
        throw new OfficeResourceError(message);
      }
    }).execute(command());
    expect(result.error).toEqual({ code: 'compute_unavailable', message });
  });
  it('refuses an operation outside the sealed selection before invoking Office', async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    const target = createOfficeUseTarget({
      engine: {
        query: vi.fn(async () => ({ rows: [{ ceiling: null }] }))
      } as unknown as OfficeUseDatabase,
      invoke
    });
    const request = command();
    const invocation = request.input['invocation'] as { tool: { operations: string[] } };
    invocation.tool.operations = ['inspect'];
    expect(await target.execute(request)).toMatchObject({
      outcome: 'failed',
      error: { code: 'office_operation_not_selected' }
    });
    expect(invoke).not.toHaveBeenCalled();
    invocation.tool.operations = ['create'];
    expect(await target.execute(request)).toMatchObject({ outcome: 'succeeded' });
    expect(invoke).toHaveBeenCalledOnce();
  });
  it('preserves text overflow guidance so the model can correct the next request', async () => {
    const pool = {
      query: vi.fn(async () => ({ rows: [{ ceiling: null }] }))
    } as unknown as OfficeUseDatabase;
    const target = createOfficeUseTarget({
      engine: pool,
      invoke: async () => {
        throw new OfficeServiceError(
          'invalid_request',
          '文字内容超出当前文本框：新文字约 12 行，当前容纳 9 行。缩短文字、减少换行。本次修改未写入文档。'
        );
      }
    });
    const result = await target.execute(command());
    expect(result.error).toMatchObject({
      code: 'invalid_request',
      message: expect.stringContaining('当前容纳 9 行')
    });
    expect(result.error?.message).toContain('缩短文字');
  });

  it('returns actual argument guidance without echoing unknown field values', async () => {
    const target = createOfficeUseTarget({
      engine: {
        query: vi.fn(async () => ({ rows: [{ ceiling: null }] }))
      } as unknown as OfficeUseDatabase,
      invoke: async (_context, operation, body) => parseInvocation(operation, body)
    });
    const invalid = command();
    invalid.input['operation'] = 'transact';
    invalid.input['arguments'] = {
      operation: 'transact',
      documentId: 'doc',
      baseVersion: 1,
      baseDigest: 'a'.repeat(64),
      commands: '[]'
    };
    const receipt = await target.execute(invalid);
    expect(receipt).toMatchObject({
      outcome: 'failed',
      error: {
        code: 'invalid_request',
        message: expect.stringContaining('Remove arguments.operation')
      }
    });
    invalid.input['arguments'] = { privateCredential: 'do-not-echo' };
    const unknown = await target.execute(invalid);
    expect(unknown).toMatchObject({
      error: { message: expect.stringContaining('documentId baseVersion baseDigest commands') }
    });
    expect(JSON.stringify(unknown)).not.toContain('privateCredential');
    expect(JSON.stringify(unknown)).not.toContain('do-not-echo');
    invalid.input['arguments'] = { documentId: 'doc', commands: '[{"type":' };
    expect(await target.execute(invalid)).toMatchObject({
      outcome: 'failed',
      error: {
        code: 'invalid_request',
        message: expect.stringContaining('Pass the array directly')
      }
    });
  });
  it('returns command guidance for an invalid request and keeps other failures on their code', async () => {
    const pool = {
      query: vi.fn(async () => ({ rows: [{ ceiling: null }] }))
    } as unknown as OfficeUseDatabase;
    const guided = await createOfficeUseTarget({
      engine: pool,
      invoke: async () => {
        throw new OfficeServiceError(
          'invalid_request',
          'insertSlide layout must be one of cover, hero, agenda.'
        );
      }
    }).execute(command());
    expect(guided).toMatchObject({
      outcome: 'failed',
      error: {
        code: 'invalid_request',
        message: expect.stringContaining('insertSlide layout must be one of')
      }
    });
    const internal = await createOfficeUseTarget({
      engine: pool,
      invoke: async () => {
        throw new Error('postgres://secret');
      }
    }).execute(command('attempt-2'));
    expect(internal.error?.message).toBe('office_unavailable');
    expect(JSON.stringify(internal)).not.toContain('postgres://secret');
  });

  it('describes the exact create and write contract to the collaboration model', () => {
    const target = createOfficeUseTarget({
      engine: {} as OfficeUseDatabase,
      invoke: vi.fn()
    });
    const capability = target.describeCapability(OFFICE_USE_CAPABILITY);
    expect(capability?.sideEffect).toBe('idempotent');
    for (const operation of ['capabilities', 'inspect', 'render', 'listproposals']) {
      expect(capability?.sideEffectForInput?.({ operation, arguments: {} })).toBe('none');
    }
    for (const operation of ['create', 'transact', 'export', 'unknown']) {
      expect(capability?.sideEffectForInput?.({ operation, arguments: {} })).toBe('idempotent');
    }
    expect(capability?.sideEffectForInput?.({ operation: 'inspect' })).toBe('idempotent');
    expect(capability?.description).toContain('Do not pass filename, name or slides');
    expect(capability?.description).toContain('native JSON array');
    expect(capability?.description).toContain('code titles must be portable filenames');
    expect(capability?.description).toContain(
      'replaceSourceText accepts only type, find, replacement, expectedMatches'
    );
    expect(capability?.description).toContain(
      'patchSourceRange accepts only type, startCharacter, endCharacter, expectedText and replacement'
    );
    expect(capability?.description).toContain('Do not mix the two source command shapes');
    expect(capability?.description).toContain('insertParagraph accepts type, text');
    expect(capability?.description).toContain('do not pass clientRef');
    expect(capability?.description).toContain(
      'replaceText accepts elementId, expectedText and text'
    );
    expect(capability?.description).toContain('setTextBody accepts elementId and paragraphs');
    expect(capability?.description).toContain('omitting slideId never creates a page');
    expect(capability?.description).toContain('To create another PPTX page use insertSlide');
    expect(capability?.description).toContain('consecutive slides');
    expect(capability?.description).toContain('do not include expectedText');
    expect(capability?.description).toContain(JSON.stringify(SLIDE_LAYOUTS));
    expect(capability?.description).toContain('do not repeat them in prose or report tables');
    expect(capability?.description).toContain(
      'unless the user explicitly requests technical diagnostics'
    );
    expect(capability?.description).toContain(
      'Never report a document as created or edited without succeeded tool calls'
    );
    const properties = capability?.inputSchema?.['properties'] as
      Record<string, { description?: string }> | undefined;
    expect(properties?.['arguments']?.description).toContain('create accepts title, format');
    expect(properties?.['arguments']?.description).toContain('optional variant');
    const argumentProperties = (
      properties?.['arguments'] as { properties?: Record<string, unknown> } | undefined
    )?.properties;
    expect(argumentProperties).toHaveProperty('template');
    expect(argumentProperties).toHaveProperty('variant');
    const commandFields = (
      argumentProperties?.['commands'] as
        { items?: { properties?: Record<string, unknown> } } | undefined
    )?.items?.properties;
    expect(commandFields).toHaveProperty('slideId');
    expect(commandFields).toHaveProperty('layout');
    expect(commandFields).toHaveProperty('theme');
    expect(commandFields).toHaveProperty('variant');
    expect(commandFields).toHaveProperty('bullets');
    expect(commandFields).toHaveProperty('clientRef');
    expect(argumentProperties).toHaveProperty('name');
    expect(properties?.['arguments']?.description).toContain(
      'Never put source range fields on replaceSourceText'
    );
    expect(properties?.['arguments']?.description).toContain(
      'setTextBody uses paragraphs, not text'
    );
  });

  it('refuses a free Agent run with no active session membership before mounting Office', async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const invoke = vi.fn();
    const target = createOfficeUseTarget({
      engine: { query } as unknown as OfficeUseDatabase,
      invoke
    });
    const result = await target.execute(command());
    expect(result).toMatchObject({
      outcome: 'failed',
      // Renamed with the unified Session (pre-rename receipts keep the old
      // office_collaboration_access_denied vocabulary as historical data).
      error: { code: 'office_session_access_denied' }
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('uses sealed actor and a stable Document idempotency key across retries', async () => {
    // One roster probe (one row): an active human member is honestly
    // unscoped — the session surface mints no officeReviews.
    const query = vi.fn(async (_sql: string) => ({ rows: [{ ceiling: null }] }));
    // B05/V87: each per-call scope release is REPORTED with its actual
    // outcome — the receipt's cordisScope reflects the report, never a
    // hardcoded confirmation.
    const invoke = vi.fn(
      async (
        _context: OfficeInvocationContext,
        _operation: string,
        _body: string,
        _key: string,
        report: OfficeReleaseReporter
      ) => {
        report({ resource: 'office-cordis-scope', released: true });
        return { documentId: 'office-document', version: 1 };
      }
    );
    const target = createOfficeUseTarget({
      engine: { query } as unknown as OfficeUseDatabase,
      invoke
    });
    const first = await target.execute(command());
    const retry = await target.execute(command('attempt-2'));
    expect(first.outcome).toBe('succeeded');
    expect(first.output).toMatchObject({ cordisScope: { release: 'confirmed' } });
    expect(retry.outcome).toBe('succeeded');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[0]![0]).toMatchObject({
      actor: { tenantId: 'tenant-1', userId: 'user-1' },
      installationId: 'session:inner-1',
      callId: 'call-1',
      turnId: 'attempt-1',
      source: 'model'
    });
    expect(invoke.mock.calls[0]![3]).toBe(invoke.mock.calls[1]![3]);
    expect(invoke.mock.calls[0]![3]).toMatch(/^office-[0-9a-f]{40}$/);
  });

  it('rejects an Agent release or plugin-shaped tool fact at the local target', async () => {
    const query = vi.fn();
    const invoke = vi.fn();
    const target = createOfficeUseTarget({
      engine: { query } as unknown as OfficeUseDatabase,
      invoke
    });
    const forged = command();
    const invocation = forged.input['invocation'] as Record<string, unknown>;
    invocation['agentReleaseId'] = 'published-agent-release';
    expect((await target.execute(forged)).outcome).toBe('failed');
    invocation['agentReleaseId'] = null;
    (invocation['tool'] as Record<string, unknown>)['plugin'] = { installationId: 'other' };
    expect((await target.execute(forged)).outcome).toBe('failed');
    (invocation['tool'] as Record<string, unknown>)['plugin'] = null;
    invocation['callId'] = 'different-call';
    expect((await target.execute(forged)).outcome).toBe('failed');
    // agentReleaseId legitimately rides the sealed invocation top level
    // (binding.ts), so the release-shaped fact passes the shape check and is
    // judged by the session roster instead — exactly one membership probe.
    // The plugin-shaped tool fact and the mismatched callId are refused
    // before any query.
    expect(query).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('gives a session member the full source document and never mints review scopes', async () => {
    // US11 session-roster gate: admission is one membership probe. The
    // session surface mints no officeReviews, so the honest scope is
    // unscoped — the Office context carries no `reviews` and the receipt
    // reflects the service's real result in full (document ownership and
    // the Office service's per-operation checks bound the access).
    const query = vi.fn(async (_sql: string) => ({ rows: [{ ceiling: null }] }));
    const invoke = vi.fn(async (_context: OfficeInvocationContext, operation: string) => ({
      documentId: 'office-document',
      version: operation === 'inspect' ? 1 : 2,
      digest: operation === 'inspect' ? 'a'.repeat(64) : 'b'.repeat(64),
      format: 'code',
      metadata: { kind: 'code', text: 'hello PRIVATE', startCharacter: 0, characterCount: 13 }
    }));
    const target = createOfficeUseTarget({
      engine: { query } as unknown as OfficeUseDatabase,
      invoke
    });
    const write = command();
    write.input['operation'] = 'transact';
    write.input['arguments'] = {
      documentId: 'office-document',
      commands: [
        { type: 'replaceSourceText', find: 'hello', replacement: 'hello', expectedMatches: 1 }
      ]
    };
    const writeResult = await target.execute(write);
    expect(writeResult.outcome).toBe('succeeded');
    expect(writeResult.output).toMatchObject({
      metadata: { kind: 'code', text: 'hello PRIVATE', characterCount: 13 }
    });
    expect(writeResult.output!['metadata']).not.toHaveProperty('partial');
    expect(invoke.mock.calls[0]![0]).not.toHaveProperty('reviews');
    const read = command();
    read.input['operation'] = 'inspect';
    read.input['arguments'] = { documentId: 'office-document' };
    const readResult = await target.execute(read);
    expect(readResult.outcome).toBe('succeeded');
    expect(readResult.output).toMatchObject({
      metadata: { text: 'hello PRIVATE', startCharacter: 0 }
    });
    expect(readResult.output!['metadata']).not.toHaveProperty('partial');
    expect(invoke.mock.calls[1]![0]).not.toHaveProperty('reviews');
    // The roster probe is the only admission statement the gate issues.
    expect(query).toHaveBeenCalledTimes(2);
    for (const call of query.mock.calls) expect(String(call[0])).toContain('session_memberships');
  });

  it('returns every Word paragraph to a session member across read and write', async () => {
    // The retired review-narrowing lane (officeReviews captured on the outer
    // run's context) no longer feeds this gate. A session member's read and
    // write receipts carry the service's real result in full — including the
    // new revision after a write, with no stale-selection denial to replay.
    const query = vi.fn(async (_sql: string) => ({ rows: [{ ceiling: null }] }));
    const invoke = vi.fn(async (_context: OfficeInvocationContext, operation: string) => ({
      documentId: 'office-document',
      version: operation === 'inspect' ? 3 : 4,
      digest: operation === 'inspect' ? 'c'.repeat(64) : 'd'.repeat(64),
      format: 'docx',
      metadata: {
        kind: 'docx',
        blocks: [
          { blockId: 'p3', text: 'Selected heading' },
          { blockId: 'p2', text: 'Private paragraph' }
        ]
      }
    }));
    const target = createOfficeUseTarget({
      engine: { query } as unknown as OfficeUseDatabase,
      invoke
    });
    const read = command();
    read.input['operation'] = 'inspect';
    read.input['arguments'] = { documentId: 'office-document' };
    const before = await target.execute(read);
    expect(before).toMatchObject({
      outcome: 'succeeded',
      output: {
        metadata: {
          blocks: [
            { blockId: 'p3', text: 'Selected heading' },
            { blockId: 'p2', text: 'Private paragraph' }
          ]
        }
      }
    });
    expect(before.output!['metadata']).not.toHaveProperty('partial');
    const write = command();
    write.input['operation'] = 'transact';
    write.input['arguments'] = {
      documentId: 'office-document',
      commands: [{ type: 'setTextBody', blockId: 'p3', text: 'Selected heading' }]
    };
    const after = await target.execute(write);
    expect(after).toMatchObject({ outcome: 'succeeded', output: { version: 4 } });
    expect(after.output!['metadata']).not.toHaveProperty('partial');
    invoke.mockImplementationOnce(async () => ({
      documentId: 'office-document',
      version: 4,
      digest: 'd'.repeat(64),
      format: 'docx',
      metadata: { kind: 'docx', blocks: [{ blockId: 'p3', text: 'Selected heading' }] }
    }));
    // The post-write inspect returns the saved revision exactly as the
    // service reports it — no narrowing, no denial.
    expect(await target.execute(read)).toMatchObject({
      outcome: 'succeeded',
      output: { version: 4, metadata: { blocks: [{ blockId: 'p3', text: 'Selected heading' }] } }
    });
    for (const call of invoke.mock.calls) expect(call[0]).not.toHaveProperty('reviews');
    expect(query).toHaveBeenCalledTimes(3);
    for (const call of query.mock.calls) expect(String(call[0])).toContain('session_memberships');
  });

  it('reads each referenced worksheet independently and filters its returned cells', async () => {
    const book = { documentId: 'book', version: 2, digest: 'a'.repeat(64), format: 'xlsx' };
    const invoke = vi.fn(async (_context: OfficeInvocationContext, _op: string, _body: string) => ({
      ...book,
      metadata: {
        sheets: [
          { sheetId: 's1', cells: [{ cell: 'A1' }, { cell: 'C3' }] },
          { sheetId: 's2', cells: [{ cell: 'A1' }, { cell: 'C3' }, { cell: 'D4' }] }
        ]
      }
    }));
    const target = createOfficeUseTarget({
      authorize: async () => [
        { ...book, sheetId: 's1', cell: 'A1' },
        { ...book, sheetId: 's2', range: 'C3:C4' }
      ],
      invoke
    });
    const inspect = (window?: Record<string, unknown>) => {
      const read = command();
      read.input.operation = 'inspect';
      read.input.arguments = { documentId: book.documentId, ...(window && { target: window }) };
      return target.execute(read);
    };
    const window = { sheetId: 's2', rowStart: 3, columnStart: 3, rowCount: 2, columnCount: 1 };
    expect(await inspect(window)).toMatchObject({
      outcome: 'succeeded',
      output: { metadata: { partial: true, sheets: [{ sheetId: 's2', cells: [{ cell: 'C3' }] }] } }
    });
    expect(JSON.parse(invoke.mock.calls[0]![2]).target).toEqual(window);
    expect(await inspect({ sheetId: 's1', cell: 'A1' })).toMatchObject({
      outcome: 'succeeded',
      output: { metadata: { sheets: [{ sheetId: 's1', cells: [{ cell: 'A1' }] }] } }
    });
    for (const invalid of [
      undefined,
      { sheetId: 's3', cell: 'A1' },
      { sheetId: 's2', cell: 'A1' },
      { ...window, sheetId: 's1' }
    ])
      expect(await inspect(invalid)).toMatchObject({
        outcome: 'failed',
        error: { code: 'review_scope_denied' }
      });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('preserves decimal order beyond float precision and skips unverifiable worksheet values', async () => {
    const book = { documentId: 'book', version: 2, digest: 'a'.repeat(64), format: 'xlsx' };
    const actual = '0.9499999999999999999';
    const actualCell = { cell: 'A2', valueType: 'n', value: actual, displayValue: '0.95' };
    const cells: Record<string, unknown>[] = [
      { cell: 'A1', value: '本期实绩（万元）' },
      { cell: 'B1', value: '目标(万元)' },
      actualCell,
      { cell: 'B2', valueType: 'n', value: '0.95' }
    ];
    const target = createOfficeUseTarget({
      authorize: async () => [
        { ...book, sheetId: 's1', range: 'A1:B2', comparisonRole: 'source', intent: 'analyze' }
      ],
      invoke: async () => ({ ...book, metadata: { sheets: [{ sheetId: 's1', cells }] } })
    });
    const read = command();
    read.input.operation = 'inspect';
    read.input.arguments = { documentId: 'book' };
    expect(await target.execute(read)).toMatchObject({
      output: {
        comparisonEvidence: {
          comparisons: [{ actual, target: '0.95', relation: '<', headerUnit: '万元' }]
        }
      }
    });
    for (const patch of [
      { formula: 'A3', calculation: 'deferred' },
      { formula: 'A3', calculation: 'calculated', calculationMismatch: true },
      { format: { numberFormatId: 9 } },
      { valueType: 'str' }
    ]) {
      cells[2] = { ...actualCell, ...patch };
      const receipt = await target.execute(read);
      expect(receipt.outcome).toBe('succeeded');
      expect(receipt.output).not.toHaveProperty('comparisonEvidence');
    }
    cells[2] = actualCell;
    cells[1]!.value = '目标（元）';
    expect((await target.execute(read)).output).not.toHaveProperty('comparisonEvidence');
    cells[0]!.value = '实际（％）';
    cells[1]!.value = '目标(%)';
    cells[2] = { ...actualCell, format: { numberFormatId: 9 } };
    expect((await target.execute(read)).output).not.toHaveProperty('comparisonEvidence');
    cells[3]!.format = { numberFormat: '0.0%' };
    expect(await target.execute(read)).toMatchObject({
      output: {
        comparisonEvidence: {
          comparisons: [{ headerUnit: '%', percentageFormat: true, relation: '<' }]
        }
      }
    });
  });

  it('reads disjoint source fragments by Unicode offset and refuses gaps and end boundaries', async () => {
    const doc = { documentId: 'text', version: 2, digest: 'b'.repeat(64), format: 'markdown' };
    const invoke = vi.fn(async (_context: OfficeInvocationContext, _op: string, body: string) => {
      const startCharacter = JSON.parse(body).sourceOffset;
      return {
        ...doc,
        metadata: { startCharacter, text: [...'甲🌱间隔乙丙尾'].slice(startCharacter).join('') }
      };
    });
    const target = createOfficeUseTarget({
      authorize: async () => [
        { ...doc, startCharacter: 0, endCharacter: 2 },
        { ...doc, startCharacter: 4, endCharacter: 6 }
      ],
      invoke
    });
    const inspect = (sourceOffset?: number) => {
      const read = command();
      read.input.operation = 'inspect';
      read.input.arguments = { documentId: doc.documentId, sourceOffset };
      return target.execute(read);
    };
    expect(await inspect()).toMatchObject({
      outcome: 'succeeded',
      output: { metadata: { text: '甲🌱' } }
    });
    expect(await inspect(4)).toMatchObject({
      outcome: 'succeeded',
      output: { metadata: { text: '乙丙' } }
    });
    expect(await inspect(5)).toMatchObject({
      outcome: 'succeeded',
      output: { metadata: { text: '丙' } }
    });
    for (const offset of [2, 3, 6])
      expect(await inspect(offset)).toMatchObject({
        outcome: 'failed',
        error: { code: 'review_scope_denied' }
      });
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('returns every worksheet cell to a session member and passes the read target through', async () => {
    // No cell-level scoping exists on the session surface: the member sees
    // the service's real worksheet window, and an explicit read target
    // reaches the service verbatim instead of being fence-checked against a
    // selection the surface no longer mints.
    const query = vi.fn(async (_sql: string) => ({ rows: [{ ceiling: null }] }));
    const invoke = vi.fn(
      async (_context: OfficeInvocationContext, _operation: string, _body: string) => ({
        documentId: 'office-document',
        version: 2,
        digest: 'e'.repeat(64),
        format: 'xlsx',
        metadata: {
          kind: 'xlsx',
          sheets: [
            {
              sheetId: 's1',
              name: '数据',
              cells: [
                { cell: 'A1', value: 'PRIVATE' },
                { cell: 'B2', value: 'selected' }
              ]
            },
            { sheetId: 's2', name: 'PRIVATE SHEET', cells: [{ cell: 'A1', value: 'PRIVATE' }] }
          ]
        }
      })
    );
    const target = createOfficeUseTarget({
      engine: { query } as unknown as OfficeUseDatabase,
      invoke
    });
    const read = command();
    read.input['operation'] = 'inspect';
    read.input['arguments'] = { documentId: 'office-document' };
    const result = await target.execute(read);
    expect(result).toMatchObject({
      outcome: 'succeeded',
      output: {
        metadata: {
          kind: 'xlsx',
          sheets: [
            {
              sheetId: 's1',
              cells: [
                { cell: 'A1', value: 'PRIVATE' },
                { cell: 'B2', value: 'selected' }
              ]
            },
            { sheetId: 's2', cells: [{ cell: 'A1', value: 'PRIVATE' }] }
          ]
        }
      }
    });
    expect(result.output!['metadata']).not.toHaveProperty('partial');
    read.input['arguments'] = {
      documentId: 'office-document',
      target: { sheetId: 's1', cell: 'A1' }
    };
    expect((await target.execute(read)).outcome).toBe('succeeded');
    expect(JSON.parse(invoke.mock.calls[1]![2] as string)).toMatchObject({
      target: { sheetId: 's1', cell: 'A1' }
    });
    for (const call of invoke.mock.calls) expect(call[0]).not.toHaveProperty('reviews');
    expect(query).toHaveBeenCalledTimes(2);
    for (const call of query.mock.calls) expect(String(call[0])).toContain('session_memberships');
  });

  it('does not leak infrastructure error messages into Collaboration evidence', async () => {
    const target = createOfficeUseTarget({
      engine: {
        query: vi.fn(async () => ({ rows: [{ ceiling: null }] }))
      } as unknown as OfficeUseDatabase,
      invoke: async () => {
        throw new Error('private database endpoint and credential text');
      }
    });
    const result = await target.execute(command());
    expect(result).toMatchObject({
      outcome: 'failed',
      error: { code: 'office_unavailable', message: 'office_unavailable' }
    });
    expect(JSON.stringify(result)).not.toContain('private database');
  });
});

it('returns a bounded write receipt while preserving saved identity, allocated IDs and issues', async () => {
  const target = createOfficeUseTarget({
    authorize: async () => [],
    invoke: async () => ({
      documentId: 'doc',
      version: 4,
      digest: 'd'.repeat(64),
      format: 'docx',
      metadata: {
        kind: 'docx',
        blocks: [{ text: 'BODY'.repeat(50000) }],
        styles: [{ name: 'Normal' }],
        styleParts: { xml: 'large' },
        allocatedIds: { paragraph: 'p8' },
        issues: [{ code: 'layout_warning' }]
      }
    })
  });
  const request = command();
  request.input.operation = 'transact';
  request.input.arguments = {
    documentId: 'doc',
    baseVersion: 3,
    baseDigest: 'c'.repeat(64),
    commands: [{ type: 'setParagraphText', blockId: 'p1', text: 'New text' }]
  };
  const result = await target.execute(request);
  expect(result).toMatchObject({
    outcome: 'succeeded',
    output: {
      documentId: 'doc',
      version: 4,
      digest: 'd'.repeat(64),
      metadata: {
        allocatedIds: { paragraph: 'p8' },
        issues: [{ code: 'layout_warning' }],
        inspectionRequired: true
      }
    }
  });
  expect(JSON.stringify(result)).not.toContain('BODY');
  expect(result.output?.metadata).not.toHaveProperty('styles');
});
