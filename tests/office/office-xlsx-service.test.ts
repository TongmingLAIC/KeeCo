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
  test('lays out an unstyled model workbook without moving cells or substituting values for formulas', async () => {
    const office = setup();
    const context = {
      actor,
      installationId: 'session:report',
      callId: 'create',
      turnId: 'report',
      source: 'model' as const
    };
    const created = (await office.invokeWithContext(
      context,
      'create',
      JSON.stringify({ format: 'xlsx', title: '费用核对' }),
      'draft-create'
    )) as WorkbookReceipt;
    const { documentId } = created;
    await office.invokeWithContext(
      { ...context, callId: 'write' },
      'transact',
      JSON.stringify({
        documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        commands: [
          {
            type: 'setRangeValues',
            sheetId: 's1',
            range: 'A2:D5',
            parseFormulas: true,
            values: [
              ['项目', '预算（元）', '实际（元）', '差额（元）'],
              ['运输', 2000, 2150, '=C3-B3'],
              ['包装', 800, 680, '=C4-B4'],
              ['合计', '=SUM(B3:B4)', '=SUM(C3:C4)', '=C5-B5']
            ]
          }
        ]
      }),
      'draft-write'
    );
    const saved = (await office.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId }),
      ''
    )) as WorkbookReceipt;
    expect(saved.metadata.sheets[0]).toMatchObject({
      showGridLines: false,
      frozenRows: 2,
      pageFit: { width: 1, height: 1 },
      pageOrientation: 'portrait',
      cells: expect.arrayContaining([
        expect.objectContaining({
          cell: 'A1',
          value: '费用核对',
          format: expect.objectContaining({ bold: true })
        }),
        expect.objectContaining({
          cell: 'A2',
          format: expect.objectContaining({ fillColor: expect.any(String) })
        }),
        expect.objectContaining({ cell: 'B3', displayValue: '2,000' }),
        expect.objectContaining({
          cell: 'D5',
          formula: 'C5-B5',
          value: '30',
          calculation: 'calculated',
          format: expect.objectContaining({ bold: true, align: 'right' })
        })
      ])
    });
  });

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

test('reflows single-cell writes in a fresh workbook but respects a custom layout or imported copy', () => {
  const engine = new XlsxFormatEngine();
  const draft = 'a'.repeat(64);
  const { document } = engine.create('清单', '', '', draft);
  const commands = [
    { type: 'setTableCell', sheetId: 's1', cell: 'A1', value: '编号' },
    { type: 'setTableCell', sheetId: 's1', cell: 'B1', value: '说明' },
    { type: 'setTableCell', sheetId: 's1', cell: 'A2', number: 2026 },
    { type: 'setTableCell', sheetId: 's1', cell: 'B2', value: '需核对原凭证中的日期及单位' }
  ];
  const custom = engine.apply(
    document,
    [
      { type: 'setColumnWidth', sheetId: 's1', column: 'A', width: 31 },
      { type: 'setRowHeight', sheetId: 's1', row: 2, height: 41 },
      { type: 'setCellStyle', sheetId: 's1', cell: 'B2', fillColor: '#F3DBCD' }
    ],
    draft
  );
  expect(engine.apply(custom.document, commands, draft).metadata).toMatchObject({
    sheets: [
      {
        frozenRows: 1,
        rowHeights: { 2: 41 },
        columnWidths: { A: 31 },
        cells: [
          { cell: 'A1', format: { fillColor: expect.any(String) } },
          { cell: 'B1', format: { fillColor: expect.any(String) } },
          { cell: 'A2', displayValue: '2026' },
          { cell: 'B2', format: { fillColor: '#F3DBCD' } }
        ]
      }
    ]
  });
  expect(engine.apply(document, commands, 'b'.repeat(64)).document).toEqual(
    engine.apply(document, commands).document
  );
});

test('keeps short notes with a mixed comparison and allows more pages when rows are appended', () => {
  const engine = new XlsxFormatEngine();
  const draft = 'f'.repeat(64);
  const write = (range: string, values: (string | number)[][]) => ({
    type: 'setRangeValues',
    sheetId: 's1',
    parseFormulas: true,
    range,
    values
  });
  const note = '库存按入库单核对，退回货品在下月结算。';
  const short = engine.apply(
    engine.create('库存', '', '', draft).document,
    [
      write('A2:C7', [
        ['项目', '一仓', '二仓'],
        ['收到（件）', 80, 120],
        ['退回（件）', 16, 60],
        ['退回率（%）', '=B4/B3', '=C4/C3'],
        ['已查验', '是', '否'],
        ['运费（元）', 92.5, 100]
      ]),
      write('A8:A9', [['口径'], [note]])
    ],
    draft
  );
  expect(short.metadata).toMatchObject({
    sheets: [
      {
        pageOrientation: 'portrait',
        pageFit: { width: 1, height: 1 },
        rowHeights: { 9: 23 },
        cells: expect.arrayContaining([
          expect.objectContaining({ cell: 'B3', displayValue: '80' }),
          expect.objectContaining({ cell: 'B5', displayValue: '20.00%' }),
          expect.objectContaining({ cell: 'C7', displayValue: '100.00' }),
          expect.objectContaining({
            cell: 'B6',
            format: expect.objectContaining({ align: 'right' })
          }),
          expect.objectContaining({ cell: 'A9', value: note })
        ])
      }
    ]
  });
  const more = write(
    'A10:C59',
    Array.from({ length: 50 }, (_, i) => ['批次', i, i + 1])
  );
  expect(engine.apply(short.document, [more], draft).metadata).toMatchObject({
    sheets: [{ pageFit: { width: 1, height: 0 } }]
  });
  const manual = engine.apply(short.document, [
    { type: 'setPageFit', sheetId: 's1', width: 2, height: 1 },
    { type: 'setPageOrientation', sheetId: 's1', orientation: 'landscape' }
  ]);
  expect(engine.apply(manual.document, [more], draft).metadata).toMatchObject({
    sheets: [{ pageOrientation: 'landscape', pageFit: { width: 2, height: 1 } }]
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
