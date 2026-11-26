import { afterAll, describe, expect, test, vi } from 'vitest';
import { InMemoryDocumentStore, type DocumentActor } from '@keeco/document';
import { XlsxFormatEngine } from '../../packages/plugins/src/modules/office/service/src/xlsx-format.js';
import { ComputeHost, OfficeService, type OfficeServiceOptions } from '@keeco/office';

const actor: DocumentActor = { tenantId: 'tenant', userId: 'spreadsheet-writer' };
const hosts: ComputeHost[] = [];
afterAll(async () => Promise.all(hosts.splice(0).map((host) => host.dispose())));

function setup(
  onHumanVersionCommitted?: OfficeServiceOptions['onHumanVersionCommitted'],
  exported?: Uint8Array[]
): OfficeService {
  const host = new ComputeHost();
  hosts.push(host);
  return new OfficeService({
    ...(onHumanVersionCommitted ? { onHumanVersionCommitted } : {}),
    store: new InMemoryDocumentStore(),
    attachments: {
      async read() {
        throw new Error('No attachment was supplied');
      },
      async publish(_actor, id, name, content) {
        exported?.push(content);
        return { id, name };
      }
    },
    compute: (job, signal) => host.run(job, signal),
    installationAuthorizer: { authorize: async () => true }
  });
}

interface WorkbookReceipt {
  documentId: string;
  version: number;
  digest: string;
  format: string;
  metadata: {
    kind: string;
    editable?: boolean;
    sheets: Array<{
      sheetId: string;
      editable?: boolean;
      cells: Array<{ cell: string; value: string }>;
    }>;
  };
}

describe('XLSX through the Document-backed Office service', () => {
  test('saves accumulated range clears followed by cell edits from the reported request', async () => {
    const office = setup();
    let created = (await office.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'xlsx', title: '保存复现' }),
      'repro-create'
    )) as WorkbookReceipt;
    created = (await office.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        commands: [{ type: 'mergeCells', sheetId: 's1', range: 'H2:H3' }]
      }),
      'repro-merge'
    )) as WorkbookReceipt;
    const clear = (range: string, rows: number, columns: number) => ({
      type: 'setRangeValues',
      sheetId: 's1',
      range,
      values: Array.from({ length: rows }, () => Array(columns).fill(null))
    });
    const cell = (cell: string, number: number) => ({
      type: 'setTableCell',
      sheetId: 's1',
      cell,
      number
    });
    const commands = [
      clear('D2:I5', 4, 6),
      clear('J1:J4', 4, 1),
      clear('D10:D10', 1, 1),
      cell('E10', 9),
      cell('F10', 8),
      cell('F11', 8),
      clear('D9:G15', 7, 4),
      cell('D9', 6),
      cell('D10', 5)
    ];
    const saved = (await office.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        commands
      }),
      'repro-save'
    )) as WorkbookReceipt;
    expect(saved.version).toBe(3);
  });

  test('creates, saves, and reads a targeted cell from a durable revision', async () => {
    const onCommit = vi.fn(async () => {});
    const office = setup(onCommit);
    const created = (await office.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'xlsx', title: '真实表格' }),
      'xlsx-create'
    )) as WorkbookReceipt;
    expect(created).toMatchObject({ version: 1, format: 'xlsx' });
    expect(onCommit).not.toHaveBeenCalled();
    const before = (await office.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: created.documentId, target: { sheetId: 's1', cell: 'A1' } }),
      ''
    )) as WorkbookReceipt;
    expect(before.metadata).toMatchObject({
      kind: 'xlsx',
      editable: true,
      sheets: [{ sheetId: 's1', editable: true, cells: [{ cell: 'A1', value: '真实表格' }] }]
    });
    const saved = (await office.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: before.version,
        baseDigest: before.digest,
        commands: [{ type: 'setTableCell', sheetId: 's1', cell: 'B2', number: 42 }]
      }),
      'xlsx-cell-edit'
    )) as WorkbookReceipt;
    expect(saved.version).toBe(2);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        documentId: created.documentId,
        previousVersion: 1,
        version: 2,
        digest: saved.digest,
        actor,
        receiptRef: expect.stringContaining(`document-revision:${created.documentId}@v2:`)
      })
    );
    const reopened = (await office.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: created.documentId, target: { sheetId: 's1', cell: 'B2' } }),
      ''
    )) as WorkbookReceipt;
    expect(reopened).toMatchObject({ version: 2, digest: saved.digest });
    expect(reopened.metadata.sheets[0]?.cells).toEqual([
      expect.objectContaining({ cell: 'B2', value: '42' })
    ]);
    expect(onCommit).toHaveBeenCalledTimes(1);
    onCommit.mockRejectedValueOnce(new Error('delivery interrupted'));
    const undone = await office.invoke(
      actor,
      'undo',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: saved.version,
        baseDigest: saved.digest
      }),
      'xlsx-undo'
    );
    expect(undone).toMatchObject({ version: 3 });
    expect(onCommit).toHaveBeenCalledTimes(2);
  });

  test('rejects a write outside a sealed cell selection and leaves the version unchanged', async () => {
    const onCommit = vi.fn(async () => {});
    const office = setup(onCommit);
    const created = (await office.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'xlsx', title: '选区授权' }),
      'xlsx-scope-create'
    )) as WorkbookReceipt;
    const context = {
      actor,
      installationId: 'collaboration:test',
      callId: 'scope-write',
      turnId: 'attempt-1',
      source: 'model' as const,
      reviews: [
        {
          documentId: created.documentId,
          version: created.version,
          digest: created.digest,
          format: 'xlsx',
          sheetId: 's1',
          cell: 'B2'
        }
      ]
    };
    await expect(
      office.invokeWithContext(
        context,
        'transact',
        JSON.stringify({
          documentId: created.documentId,
          commands: [{ type: 'setTableCell', sheetId: 's1', cell: 'A1', value: 'outside' }]
        }),
        'xlsx-outside'
      )
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
    const unchanged = (await office.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: created.documentId }),
      ''
    )) as WorkbookReceipt;
    expect(unchanged.version).toBe(1);
    const saved = (await office.invokeWithContext(
      { ...context, callId: 'scope-write-allowed' },
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        commands: [{ type: 'setTableCell', sheetId: 's1', cell: 'B2', value: 'inside' }]
      }),
      'xlsx-inside'
    )) as WorkbookReceipt;
    expect(saved.version).toBe(2);
    expect(onCommit).not.toHaveBeenCalled();
  });
});

test('persists native cell and range styles, exports them and restores them through undo', async () => {
  const exports: Uint8Array[] = [];
  const office = setup(undefined, exports);
  const created = (await office.invoke(
    actor,
    'create',
    JSON.stringify({ format: 'xlsx', title: '样式验收' }),
    'style-create'
  )) as WorkbookReceipt;
  const saved = (await office.invoke(
    actor,
    'transact',
    JSON.stringify({
      documentId: created.documentId,
      baseVersion: created.version,
      baseDigest: created.digest,
      commands: [
        {
          type: 'setRangeStyle',
          sheetId: 's1',
          range: 'A1:B2',
          style: { fontName: 'Arial', fontSizePt: 16, fillColor: '#FFEEAA', numberFormat: '0.00' }
        },
        { type: 'setCellStyle', sheetId: 's1', cell: 'A1', bold: true, wrapText: true }
      ]
    }),
    'style-save'
  )) as WorkbookReceipt;
  expect(saved.version).toBe(2);
  const reopened = (await office.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: created.documentId }),
    ''
  )) as WorkbookReceipt;
  expect(reopened.metadata.sheets[0]?.cells).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        cell: 'A1',
        value: '样式验收',
        format: expect.objectContaining({
          fontName: 'Arial',
          fontSizePt: 16,
          bold: true,
          wrapText: true,
          fillColor: '#FFEEAA'
        })
      }),
      expect.objectContaining({
        cell: 'B2',
        format: expect.objectContaining({ fontName: 'Arial', fontSizePt: 16, fillColor: '#FFEEAA' })
      })
    ])
  );
  await office.invoke(
    actor,
    'export',
    JSON.stringify({ documentId: created.documentId, targetVersion: 2 }),
    'style-export'
  );
  expect(exports).toHaveLength(1);
  expect(new XlsxFormatEngine().inspect(exports[0]!).metadata).toMatchObject({
    sheets: [
      {
        cells: expect.arrayContaining([
          expect.objectContaining({
            cell: 'A1',
            format: expect.objectContaining({ bold: true, fontSizePt: 16 })
          })
        ])
      }
    ]
  });
  await office.invoke(
    actor,
    'undo',
    JSON.stringify({
      documentId: created.documentId,
      baseVersion: saved.version,
      baseDigest: saved.digest
    }),
    'style-undo'
  );
  const undone = (await office.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: created.documentId }),
    ''
  )) as WorkbookReceipt;
  expect(undone.version).toBe(3);
  expect(undone.metadata.sheets[0]?.cells).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        cell: 'A1',
        format: expect.not.objectContaining({ fontName: 'Arial' })
      })
    ])
  );
});

test.each([
  {
    cell: 'B2',
    outside: { type: 'setCellStyle', sheetId: 's1', cell: 'A1', bold: true },
    inside: { type: 'setCellStyle', sheetId: 's1', cell: 'B2', bold: true }
  },
  {
    range: 'B2:C3',
    outside: { type: 'setRangeStyle', sheetId: 's1', range: 'A1:C3', style: { bold: true } },
    inside: { type: 'setRangeStyle', sheetId: 's1', range: 'B2:C3', style: { bold: true } }
  }
])('limits formatting to the sealed selection: %j', async ({ cell, range, inside, outside }) => {
  const office = setup();
  const created = (await office.invoke(
    actor,
    'create',
    JSON.stringify({ format: 'xlsx', title: '样式授权' }),
    'style-scope-create'
  )) as WorkbookReceipt;
  const context = {
    actor,
    installationId: 'collaboration:test',
    callId: 'style-scope',
    turnId: 'attempt-1',
    source: 'model' as const,
    reviews: [
      {
        documentId: created.documentId,
        version: created.version,
        digest: created.digest,
        format: 'xlsx',
        sheetId: 's1',
        ...(cell ? { cell } : range ? { range } : {})
      }
    ]
  };
  await expect(
    office.invokeWithContext(
      context,
      'transact',
      JSON.stringify({ documentId: created.documentId, commands: [outside] }),
      'style-outside'
    )
  ).rejects.toMatchObject({ code: 'review_scope_denied' });
  const unchanged = (await office.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: created.documentId }),
    ''
  )) as WorkbookReceipt;
  expect(unchanged.version).toBe(1);
  expect(
    await office.invokeWithContext(
      context,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        commands: [inside]
      }),
      'style-inside'
    )
  ).toMatchObject({ version: 2 });
});
