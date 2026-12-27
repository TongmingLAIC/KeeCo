import '../../packages/office/src/node-platform.js';
import { afterAll, expect, test } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { RunRecord } from '@keeco/agent-runtime';
import { DeliveryReminder } from '@keeco/execution-plane';
import { InMemoryDocumentStore } from '../../packages/document/src/memory.js';
import { initialRunResultView } from '../../packages/execution-plane/src/tool-result-preview.js';
import { openOfficeDeliverables } from '../../packages/plugins/src/modules/office/host/deliverables.js';
import { withIssues } from '../../packages/office/src/model-view.js';
import { OfficeService } from '../../packages/office/src/service.js';
import { ComputeHost } from '../../packages/office/src/worker-host.js';
import { SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-protocol';

const actor = { tenantId: 'tenant', userId: 'alice' };
interface Receipt {
  documentId: string;
  version: number;
  digest: string;
  metadata: {
    generation: { id: string; pages: { slideId: string }[] };
    slides: { slideId: string; elements: { elementId: string; name: string; text: string }[] }[];
  };
}
const services: OfficeService[] = [];
afterAll(() => services.forEach((service) => service.close()));

/** Records what the native ledger keeps for `office.<operation>`, from the real service. */
function recorder() {
  const compute = new ComputeHost();
  const service = new OfficeService({
    store: new InMemoryDocumentStore(),
    attachments: {
      read: async () => {
        throw new Error('office: attachment not found');
      },
      publish: async (_actor, _key, name) => ({ id: newEntityId(), name })
    },
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: { authorize: async () => true }
  });
  services.push(service);
  const calls: Parameters<typeof openOfficeDeliverables>[0][number][] = [];
  let key = 0;
  const call = async (
    operation: string,
    args: Record<string, unknown>,
    source: 'human' | 'model' = 'model'
  ) => {
    const value = (await service.invokeWithContext(
      { actor, installationId: 'session', callId: `c${++key}`, turnId: 't', source },
      operation,
      JSON.stringify(args),
      `key-${key}`
    )) as Receipt;
    calls.push({ tool: `office.${operation}`, arguments: { arguments: args }, value });
    return value;
  };
  return { calls, call, open: () => openOfficeDeliverables(calls) };
}

test('tracks missing and unseen pages of a deck by saved version', async () => {
  const { call, open, calls } = recorder();
  const { documentId } = await call('create', { format: 'pptx', title: '经营分析' });
  expect(open()).toEqual([]);
  const started = await call('startgeneration', {
    documentId,
    outline: {
      title: '经营分析',
      designMode: 'newTheme',
      theme: 'business',
      replaceExisting: true,
      pages: ['封面', '收入', '成本'].map((title) => ({ title, purpose: title }))
    }
  });
  // An outline alone may be waiting for the user's approval.
  expect(open()).toEqual([]);
  const { id: generationId } = started.metadata.generation;
  const page = (pageIndex: number) =>
    call('generatepage', {
      documentId,
      generationId,
      pageIndex,
      plan: JSON.stringify({ slides: [{ bullets: ['内容'] }] })
    });
  await page(1);
  const second = await page(2);
  expect(open()).toEqual([
    {
      documentId,
      name: '经营分析.pptx',
      version: second.version,
      generation: { completed: 2, total: 3 },
      pages: [1, 2],
      uninspected: false
    }
  ]);
  await call('render', { documentId, slideId: second.metadata.generation.pages[1]!.slideId });
  expect(open()).toMatchObject([{ pages: [1] }]);
  // A bounded text window carries no layout, so it is not a look at the page.
  await call('inspect', { documentId, offset: 0 });
  expect(open()).toMatchObject([{ pages: [1] }]);
  await page(3);
  await call('inspect', { documentId });
  expect(open()).toEqual([]);
  expect(openOfficeDeliverables([...calls].reverse())).toEqual([]);
}, 60_000);

test('asks for an inspection only when the write receipt did', async () => {
  const { call, open } = recorder();
  const made = await call('create', { format: 'xlsx', title: '测算' });
  expect(open()).toEqual([]);
  const saved = await call('transact', {
    documentId: made.documentId,
    baseVersion: made.version,
    baseDigest: made.digest,
    commands: [{ type: 'setTableCell', sheetId: 's1', cell: 'A1', value: '收入' }]
  });
  expect(open()).toMatchObject([{ version: saved.version, uninspected: true, pages: [] }]);
  await call('inspect', { documentId: made.documentId });
  expect(open()).toEqual([]);
}, 60_000);

test('names the problems of a deck or workbook that is too long for one receipt', async () => {
  const visible = (value: unknown) => {
    const text = JSON.stringify(value);
    expect(Buffer.byteLength(text)).toBeGreaterThan(SESSION_TOOL_RESULT_BYTES);
    return JSON.parse(
      initialRunResultView('office.inspect', 'call', value, text, false, undefined, undefined, {
        args: { arguments: { documentId: (value as Receipt).documentId } }
      })!
    );
  };
  const { call } = recorder();
  const { documentId } = await call('create', { format: 'pptx', title: '经营分析' });
  const started = await call('startgeneration', {
    documentId,
    outline: {
      title: '经营分析',
      designMode: 'newTheme',
      theme: 'business',
      replaceExisting: true,
      pages: Array.from({ length: 22 }, (_, index) => {
        const title = ['收入', '成本', '利润', '现金'][index] ?? `附录 ${index + 1}`;
        return { title, purpose: title };
      })
    }
  });
  for (let pageIndex = 1; pageIndex <= 22; pageIndex++)
    await call('generatepage', {
      documentId,
      generationId: started.metadata.generation.id,
      pageIndex,
      plan: JSON.stringify({ slides: [{ bullets: ['内容'] }] })
    });
  const deck = await call('inspect', { documentId });
  expect(visible(deck).retained.metadata.issues).toEqual([]);
  const body = deck.metadata.slides[2]!.elements.find(({ text }) => text.includes('内容'))!;
  await call(
    'transact',
    {
      documentId,
      baseVersion: deck.version,
      baseDigest: deck.digest,
      commands: [
        {
          type: 'replaceText',
          elementId: body.elementId,
          expectedText: body.text,
          text: '放不下的内容'.repeat(300),
          allowOverflow: true
        }
      ]
    },
    'human'
  );
  expect(visible(await call('inspect', { documentId })).retained.metadata.issues).toEqual([
    {
      code: 'overflow',
      offset: 2,
      slideId: deck.metadata.slides[2]!.slideId,
      elementId: body.elementId,
      estimatedMaxLines: expect.any(Number)
    }
  ]);

  const cells = Array.from({ length: 1500 }, (_, row) => ({
    cell: `A${row + 1}`,
    value: String(row),
    ...(row === 120 ? { calculationMismatch: true } : {})
  }));
  const metadata = withIssues({ kind: 'xlsx', sheets: [{ sheetId: 's1', cells }] });
  expect(
    visible({ documentId, version: 1, digest: 'a'.repeat(64), format: 'xlsx', metadata }).issues
  ).toEqual([{ code: 'calculationMismatch', sheetId: 's1', cell: 'A121' }]);
}, 60_000);

test('raises a saved state once, a corrected one again, and then stops', async () => {
  const failures: unknown[] = [];
  let revision = 1;
  let broken = false;
  const reminder = new DeliveryReminder(
    { getRun: async () => ({ status: 'running' }) as RunRecord },
    [
      async () => {
        if (broken) throw new Error('storage unavailable');
        return [{ subject: 'doc', revision: String(revision), text: `第 ${revision} 版` }];
      }
    ],
    (error) => failures.push(error)
  );
  expect(await reminder.next('run')).toContain('第 1 版');
  expect(await reminder.next('run')).toBeUndefined();
  expect(await reminder.next('another')).toContain('第 1 版');
  revision = 2;
  expect(await reminder.next('run')).toContain('第 2 版');
  revision = 3;
  expect(await reminder.next('run')).toBeUndefined();
  broken = true;
  expect(await reminder.next('run')).toBeUndefined();
  expect(failures).toHaveLength(1);
});
