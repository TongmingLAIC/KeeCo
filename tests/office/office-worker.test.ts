import { describe, expect, test, afterAll } from 'vitest';
import { ComputeHost } from '../../packages/office/src/worker-host.js';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import { zipFromParts } from '@keeco/office-kernel';

const hosts: ComputeHost[] = [];
function makeHost(options?: ConstructorParameters<typeof ComputeHost>[0]): ComputeHost {
  const host = new ComputeHost(options);
  hosts.push(host);
  return host;
}
afterAll(async () => {
  for (const host of hosts.splice(0)) await host.dispose();
});

describe('bounded compute worker host', () => {
  test('runs first-party kernel compute on a worker thread', async () => {
    const host = makeHost();
    const content = createPresentation('worker');
    const result = await host.run<{ metadata: { slides: unknown[] } }>({
      operation: 'inspect',
      content
    });
    expect(result.metadata.slides.length).toBeGreaterThan(0);
  });

  test('routes source computation by stored format in the bounded worker', async () => {
    const host = makeHost();
    const content = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('alpha alpha')]);
    const found = await host.run<{ metadata: { matchCount: number } }>({
      operation: 'inspect',
      format: 'markdown',
      content,
      sourceSearch: 'alpha'
    });
    expect(found.metadata.matchCount).toBe(2);
    const edited = await host.run<{ document: Uint8Array; metadata: { encoding: string } }>({
      operation: 'apply',
      format: 'markdown',
      content,
      commands: JSON.stringify([
        { type: 'replaceSourceText', find: 'alpha', replacement: 'A', expectedMatches: 2 }
      ])
    });
    expect(Buffer.from(edited.document)).toEqual(
      Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('A A')])
    );
    expect(edited.metadata.encoding).toBe('utf-8-bom');
  });

  test('runs Word create, edit, search, compose and export in the bounded worker', async () => {
    const host = makeHost();
    const created = await host.run<{
      document: Uint8Array;
      metadata: { kind: string };
    }>({ operation: 'create', format: 'docx', title: 'Worker Word', theme: 'blank' });
    expect(created.metadata.kind).toBe('docx');
    const inspected = await host.run<{
      metadata: { blocks: Array<{ blockId: string; text: string }> };
    }>({ operation: 'inspect', format: 'docx', content: created.document });
    const first = inspected.metadata.blocks[0]!;
    const edited = await host.run<{
      document: Uint8Array;
      metadata: { blocks: Array<{ text: string }> };
    }>({
      operation: 'apply',
      format: 'docx',
      content: created.document,
      commands: JSON.stringify([{ type: 'setTextBody', blockId: first.blockId, text: 'Edited' }])
    });
    expect(edited.metadata.blocks[0]?.text).toBe('Edited');
    const found = await host.run<{ metadata: { textSearch: { matchCount: number } } }>({
      operation: 'inspect',
      format: 'docx',
      content: edited.document,
      wordSearch: 'Edited',
      wordTarget: first.blockId
    });
    expect(found.metadata.textSearch.matchCount).toBe(1);
    const composed = await host.run<{
      document: Uint8Array;
      metadata: { blocks: Array<{ text: string }> };
    }>({
      operation: 'compose',
      format: 'docx',
      content: edited.document,
      plan: JSON.stringify({
        kind: 'docx',
        title: 'Composed',
        replaceExisting: true,
        blocks: [{ type: 'paragraph', text: 'Final copy' }]
      })
    });
    expect(composed.metadata.blocks.some((block) => block.text === 'Final copy')).toBe(true);
    const exported = await host.run<{ document: Uint8Array }>({
      operation: 'export',
      format: 'docx',
      content: composed.document
    });
    expect(exported.document).toEqual(composed.document);
  });

  test('creates and edits a workbook inside the bounded worker', async () => {
    const host = makeHost();
    const created = await host.run<{
      document: Uint8Array;
      metadata: { kind: string; title: string; state: string };
    }>({ operation: 'create', format: 'xlsx', title: 'Worker Sheet' });
    expect(created.metadata).toEqual({ kind: 'xlsx', title: 'Worker Sheet', state: 'created' });
    const edited = await host.run<{
      document: Uint8Array;
      metadata: { sheets: Array<{ cells: Array<{ cell: string; value: string }> }> };
    }>({
      operation: 'apply',
      format: 'xlsx',
      content: created.document,
      commands: JSON.stringify([{ type: 'setTableCell', sheetId: 's1', cell: 'B2', number: 7 }])
    });
    expect(edited.metadata.sheets[0]?.cells).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ cell: 'B2', value: '7', rawValue: '7', formula: '' })
      ])
    );
    const structured = await host.run<{
      document: Uint8Array;
      metadata: { sheets: Array<{ sheetId: string; name: string }> };
    }>({
      operation: 'apply',
      format: 'xlsx',
      content: edited.document,
      commands: JSON.stringify([
        { type: 'addSheet', name: 'Second' },
        { type: 'deleteSheet', sheetId: 's1' }
      ])
    });
    expect(structured.metadata.sheets).toEqual([
      expect.objectContaining({ sheetId: 's2', name: 'Second' })
    ]);
    const exported = await host.run<{ document: Uint8Array }>({
      operation: 'export',
      format: 'xlsx',
      content: structured.document
    });
    expect(exported.document).toEqual(structured.document);
  });

  test('runs bounded workbook window and search computation with supported cell editing', async () => {
    const host = makeHost();
    const sheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const relNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const pkgNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
    const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
    const content = zipFromParts({
      'xl/workbook.xml': encode(
        `<workbook xmlns="${sheetNs}" xmlns:r="${relNs}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`
      ),
      'xl/_rels/workbook.xml.rels': encode(
        `<Relationships xmlns="${pkgNs}"><Relationship Id="rId1" Type="${relNs}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
      ),
      'xl/worksheets/sheet1.xml': encode(
        `<worksheet xmlns="${sheetNs}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Worker value</t></is></c></row></sheetData></worksheet>`
      )
    });
    const inspected = await host.run<{
      metadata: { sheets: Array<{ cells: Array<{ value: string }> }> };
    }>({
      operation: 'inspect',
      format: 'xlsx',
      content,
      sheetTarget: JSON.stringify({ sheetId: 's1', cell: 'A1' })
    });
    expect(inspected.metadata.sheets[0]?.cells[0]?.value).toBe('Worker value');
    const searched = await host.run<{ metadata: { textSearch: { matchCount: number } } }>({
      operation: 'inspect',
      format: 'xlsx',
      content,
      sheetSearch: 'Worker'
    });
    expect(searched.metadata.textSearch.matchCount).toBe(1);
    const edited = await host.run<{
      document: Uint8Array;
      metadata: {
        sheets: Array<{
          cells: Array<{ cell: string; value: string; formula: string }>;
          columnWidths: Record<string, number>;
          rowHeights: Record<string, number>;
        }>;
      };
    }>({
      operation: 'apply',
      format: 'xlsx',
      content,
      commands: JSON.stringify([
        { type: 'setTableCell', sheetId: 's1', cell: 'A1', value: 'Worker edited' },
        { type: 'setColumnWidth', sheetId: 's1', column: 'A', width: 24 },
        { type: 'setRowHeight', sheetId: 's1', row: 1, height: 28 },
        {
          type: 'setRangeValues',
          sheetId: 's1',
          range: 'B1:C2',
          parseFormulas: true,
          values: [
            [1, true],
            [null, '=B1*2']
          ]
        }
      ])
    });
    expect(edited.metadata.sheets[0]?.cells[0]?.value).toBe('Worker edited');
    expect(edited.metadata.sheets[0]?.cells.find((cell) => cell.cell === 'C2')?.formula).toBe(
      'B1*2'
    );
    expect(edited.metadata.sheets[0]?.columnWidths['A']).toBe(24);
    expect(edited.metadata.sheets[0]?.rowHeights['1']).toBe(28);
    const exported = await host.run<{ document: Uint8Array }>({
      operation: 'export',
      format: 'xlsx',
      content: edited.document
    });
    expect(exported.document).toEqual(edited.document);
    const capabilities = await host.run<{ metadata: { available: boolean } }>({
      operation: 'capabilities',
      format: 'xlsx'
    });
    expect(capabilities.metadata.available).toBe(true);
  });

  test('a hanging compute is terminated at its deadline and cannot report late', async () => {
    // Include worker startup and loading the three Office engines in this budget.
    // The spin still exceeds it by 40x; ordinary recovery must not race a 120ms cold start.
    const host = makeHost({ computeTimeoutMs: 1500 });
    await expect(host.run({ operation: '__spin', spinMs: 60_000 })).rejects.toThrow(/time budget/);
    expect(host.liveWorkerCount).toBe(0);
    // The worker actually exited: the next compute still works.
    const again = await host.run<{ metadata: { slides: unknown[] } }>({
      operation: 'inspect',
      content: createPresentation('after spin')
    });
    expect(again.metadata.slides.length).toBeGreaterThan(0);
    expect(host.liveWorkerCount).toBe(0);
  });

  test('an aborted compute is terminated, not left running', async () => {
    const host = makeHost({ computeTimeoutMs: 30_000 });
    const controller = new AbortController();
    const job = host.run({ operation: '__spin', spinMs: 30_000 }, controller.signal);
    setTimeout(() => controller.abort(), 50);
    await expect(job).rejects.toThrow(/aborted/);
    expect(host.liveWorkerCount).toBe(0);
  });

  test('dispose drains the queue and rejects later runs', async () => {
    const host = makeHost();
    await host.dispose();
    await expect(
      host.run({ operation: 'inspect', content: createPresentation('x') })
    ).rejects.toThrow(/disposed/);
    await expect(host.dispose()).resolves.toBeUndefined(); // double dispose is safe
  });

  test('the queue is bounded: overflow rejects instead of growing forever', async () => {
    const host = makeHost({ maxWorkers: 1, queueLimit: 1, computeTimeoutMs: 5_000 });
    const content = createPresentation('queue');
    const first = host.run({ operation: 'inspect', content });
    const second = host.run({ operation: 'inspect', content });
    const third = host.run({ operation: 'inspect', content }).catch((error: Error) => error);
    const thirdResult = (await third) as Error;
    expect(String(thirdResult.message ?? thirdResult)).toMatch(/queue is full/);
    await Promise.all([first, second]).catch(() => undefined);
  });

  test('retires worker threads after each completed or failed compute job without leaking', async () => {
    const host = makeHost({ maxWorkers: 2, computeTimeoutMs: 5_000 });
    const content = createPresentation('retire');
    for (let i = 0; i < 5; i++) {
      const result = await host.run<{ metadata: { slides: unknown[] } }>({
        operation: 'inspect',
        content
      });
      expect(result.metadata.slides.length).toBeGreaterThan(0);
      expect(host.liveWorkerCount).toBe(0);
    }

    await expect(
      host.run({
        operation: 'inspect',
        format: 'docx',
        content: Buffer.from('not-a-valid-zip')
      })
    ).rejects.toThrow();
    expect(host.liveWorkerCount).toBe(0);

    const recovered = await host.run<{ metadata: { slides: unknown[] } }>({
      operation: 'inspect',
      content
    });
    expect(recovered.metadata.slides.length).toBeGreaterThan(0);
    expect(host.liveWorkerCount).toBe(0);
  });

  test('bounded concurrency waits for retiring workers and dispose drains cleanly on settlement', async () => {
    const host = makeHost({ maxWorkers: 1, queueLimit: 4, computeTimeoutMs: 5_000 });
    const content = createPresentation('drain');
    const results = await Promise.all([
      host.run<{ metadata: { slides: unknown[] } }>({ operation: 'inspect', content }),
      host.run<{ metadata: { slides: unknown[] } }>({ operation: 'inspect', content }),
      host.run<{ metadata: { slides: unknown[] } }>({ operation: 'inspect', content })
    ]);
    expect(results).toHaveLength(3);
    expect(host.liveWorkerCount).toBe(0);

    const inFlight = host.run({ operation: 'inspect', content });
    await Promise.allSettled([inFlight, host.dispose()]);
    expect(host.liveWorkerCount).toBe(0);
  });
});
