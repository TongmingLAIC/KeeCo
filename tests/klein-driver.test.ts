import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';

const upstream = process.env.KLEIN_WORKFLOW_ROOT;
const klein = new URL('../packages/plugins/src/modules/klein/', import.meta.url);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const scan = {
  row: 'tr.row',
  page: 'p',
  pages: { pattern: 'Pages: ([0-9]+)', type: 'integer' },
  criteria: [{ arg: 'name', cell: 'td:nth-child(2)', equals: true }],
  fields: { itemId: { attribute: 'rel', type: 'integer' }, name: { cell: 'td:nth-child(2)' } }
};
const catalog = {
  tools: [
    { name: 'me', request: { method: 'GET', path: '/me' } },
    {
      name: 'locate',
      request: { method: 'GET', path: '/items', response: { format: 'html', scan } }
    },
    { name: 'delete', request: { method: 'DELETE', path: '/api/items/{id}' } },
    {
      name: 'create',
      request: { method: 'POST', path: '/records', body: { title: { arg: 'title' } } }
    },
    { name: 'read', request: { method: 'GET', path: '/records/{id}' } }
  ]
};
const removal = {
  schema: 'mcp.workflow/2',
  id: 'items.delete',
  description: 'Locate one item in the paginated list, delete it and verify it is gone.',
  input_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  nodes: [
    {
      id: 'locate',
      type: 'read',
      tool: 'locate',
      arguments: { name: { from: 'input', path: '/name' } },
      output: ''
    },
    {
      id: 'delete',
      type: 'form',
      tool: 'delete',
      depends_on: ['locate'],
      fields: {},
      input: {},
      arguments: { id: { from: 'locate', path: '/itemId' } },
      verify: {
        tool: 'locate',
        arguments: { name: { from: 'locate', path: '/name' } },
        absent: true,
        pointer: '',
        equals: {}
      },
      output: ''
    }
  ]
};
const removalBindings = {
  schema: 'mcp.bindings/2',
  identity: { tool: 'me', arguments: {}, pointers: ['/id'] },
  nodes: {
    locate: { page: { path: '/items' } },
    delete: {
      page: { path: '/items/{id}', open: ['#delete'] },
      driver: 'ajax-button',
      form: '#confirm',
      fields: {},
      submitter: '#confirm-yes',
      navigation: 'none'
    }
  }
};
const creation = {
  schema: 'mcp.workflow/2',
  id: 'records.create',
  description: 'Create a record',
  input_schema: { type: 'object', properties: { title: { type: 'string' } } },
  nodes: [
    {
      id: 'record',
      type: 'form',
      tool: 'create',
      fields: { title: { schema: { type: 'string' }, intent: 'required' } },
      input: { title: { from: 'input', path: '/title' } },
      arguments: { title: { from: 'fields', path: '/title' } },
      verify: {
        tool: 'read',
        arguments: { id: { from: 'receipt', path: '/id' } },
        pointer: '',
        equals: { title: '/title' }
      }
    }
  ]
};
const creationBindings = {
  schema: 'mcp.bindings/2',
  identity: { tool: 'me', arguments: {}, pointers: ['/id'] },
  nodes: {
    record: {
      page: { path: '/' },
      driver: 'native-form',
      form: '#record',
      fields: { title: { selector: 'input[name="title"]', codec: 'string' } }
    }
  }
};
const detail = (id: string) => `<!doctype html><title>Item ${id}</title>
<button type="button" id="delete">Delete</button>
<div id="confirm" hidden><button type="button" id="confirm-yes">Confirm</button></div>
<script>
document.querySelector('#delete').onclick=()=>{document.querySelector('#confirm').hidden=false;};
document.querySelector('#confirm-yes').onclick=()=>fetch('/api/items/${id}',{method:'DELETE'});
</script>`;
const form = `<!doctype html><title>Records</title>
<form id="record"><label>Title<input name="title"></label><button>Save</button></form>
<script>document.querySelector('form').onsubmit=async e=>{e.preventDefault();await fetch('/records',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:e.target.elements.namedItem('title').value})});};</script>`;

let items = Array.from({ length: 14 }, (_, index) => ({
  id: index + 1,
  name: 'Item ' + (index + 1)
}));
const records: { title: string }[] = [];
const deleted: number[] = [];
const site = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://site');
  const json = (value: unknown) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(value));
  };
  const html = (value: string) => {
    res.setHeader('content-type', 'text/html');
    res.end(value);
  };
  if (url.pathname === '/') return html(form);
  if (url.pathname === '/me') return json({ id: 7 });
  if (url.pathname === '/items') {
    const total = Math.max(1, Math.ceil(items.length / 10));
    const number = Math.min(Math.max(1, Number(url.searchParams.get('p') ?? 1) || 1), total);
    return html(
      `<table>${items
        .slice((number - 1) * 10, number * 10)
        .map(
          (item) => `<tr class="row" rel="${item.id}"><td>${item.id}</td><td>${item.name}</td></tr>`
        )
        .join('')}</table><p>Pages: ${total}</p>`
    );
  }
  const item = url.pathname.match(/^\/(api\/)?items\/(\d+)$/);
  if (item && !item[1]) return html(detail(item[2]!));
  if (item && req.method === 'DELETE') {
    deleted.push(Number(item[2]));
    items = items.filter(({ id }) => id !== Number(item[2]));
    return json({ deleted: true });
  }
  if (url.pathname === '/records' && req.method === 'POST') {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    records.push(JSON.parse(Buffer.concat(chunks).toString()));
    return json({ id: records.length - 1 });
  }
  const record = records[Number(url.pathname.match(/^\/records\/(\d+)$/)?.[1])];
  res.statusCode = record ? 200 : 404;
  json(record ?? {});
});

let browser: Browser;
let page: Page;
let origin: string;
let root: string;
type Driver = {
  dispose(): Promise<void>;
  advance(
    args: { action: string; input?: object },
    check: () => Promise<void>
  ): Promise<{ status: string; outputs: Record<string, unknown> }>;
};
let openWorkflow: (
  page: Page,
  dir: string,
  bundle: object,
  check: () => Promise<void>
) => Promise<Driver>;
const current = async () => {};
const bundle = (plan: object, bindings: object) => {
  const content = { plan, catalog, bindings };
  return { schema: 'mcp.runtime/2', revision: sha(JSON.stringify(content)), content };
};

beforeAll(async () => {
  if (!upstream) return;
  await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
  origin = 'http://127.0.0.1:' + (site.address() as { port: number }).port;
  // The compiled plugin layout: the locked runtime beside the KeeCo driver.
  root = await mkdtemp(join(tmpdir(), 'klein-driver-'));
  await mkdir(join(root, 'runtime'));
  const lock = JSON.parse(await readFile(new URL('compiler/upstream.lock.json', klein), 'utf8'));
  for (const file of Object.keys(lock.runtimeFiles))
    await copyFile(join(upstream, 'runtime', file), join(root, 'runtime', file));
  await copyFile(new URL('compiler/engine/driver.mjs', klein), join(root, 'runtime/driver.mjs'));
  await symlink(join(upstream, 'node_modules'), join(root, 'node_modules'));
  ({ openWorkflow } = await import(pathToFileURL(join(root, 'runtime/driver.mjs')).href));
  browser = await chromium.launch();
  page = await browser.newPage();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  site.closeAllConnections();
  await new Promise<void>((done) => site.close(() => done()));
  if (root) await rm(root, { recursive: true, force: true });
});

it.skipIf(!upstream)(
  'observes, validates and runs an action without fields, verified by a list scan',
  async () => {
    const { observeWorkflow } = await import(new URL('engine/observe.mjs', klein).href);
    const { validateWorkflow } = await import(new URL('compiler/workflow.mjs', klein).href);
    await page.goto(origin + '/items');
    const list = await observeWorkflow(upstream, page, { nodeId: 'locate' }, current);
    await page.goto(origin + '/items/12');
    const observed = await observeWorkflow(
      upstream,
      page,
      {
        nodeId: 'delete',
        entrances: ['#delete'],
        triggers: ['#confirm-yes'],
        containers: ['#confirm'],
        reads: [
          { tool: 'me', request: catalog.tools[0]!.request },
          // Item 12 is on the second page of the list.
          { tool: 'locate', request: catalog.tools[1]!.request, arguments: { name: 'Item 12' } }
        ]
      },
      current
    );
    expect(observed.page).toMatchObject({ containers: ['#confirm'], triggers: ['#confirm-yes'] });
    expect(observed.network).toContainEqual(
      expect.objectContaining({
        tool: 'locate',
        response_shape: { itemId: 'number', name: 'string' }
      })
    );
    const source = {
      kind: 'source',
      id: 'source',
      text: detail('{id}'),
      sha256: sha(detail('{id}'))
    };
    const evidence = {
      schema: 'mcp.graph-evidence/2',
      items: [source, list, observed.page, ...observed.network]
    };
    const args = {
      workflow: removal,
      catalog,
      evidence,
      identityTool: 'me',
      proposal: {
        bindings: removalBindings,
        evidence_refs: {
          identity: ['network-me'],
          locate: ['source', 'page-locate', 'network-locate'],
          delete: ['source', 'page-delete', 'network-locate']
        }
      }
    };
    const { proposal, ...draft } = args;
    expect(
      await validateWorkflow({
        root: upstream,
        args: { ...draft, evidence: { ...evidence, source_refs: proposal.evidence_refs } }
      })
    ).toMatchObject({ status: 'awaiting_proposal', missing: [] });
    const unobserved = structuredClone(args);
    unobserved.evidence.items = evidence.items.map((item) =>
      item === observed.page ? { ...observed.page, containers: [] } : item
    );
    expect(await validateWorkflow({ root: upstream, args: unobserved })).toMatchObject({
      status: 'invalid',
      missing: [{ node: 'delete', kind: 'container', path: '/items/{id}', selector: '#confirm' }]
    });
    expect(await validateWorkflow({ root: upstream, args })).toMatchObject({
      status: 'valid',
      errors: [],
      missing: []
    });

    const driver = await openWorkflow(
      page,
      join(root, 'removal'),
      bundle(removal, removalBindings),
      current
    );
    try {
      expect(
        await driver.advance({ action: 'start', input: { name: 'Item 12' } }, current)
      ).toMatchObject({
        status: 'completed',
        outputs: { locate: { itemId: 12, name: 'Item 12' } }
      });
      expect(deleted).toEqual([12]);
    } finally {
      await driver.dispose();
    }
  },
  120_000
);

it.skipIf(!upstream)(
  'leaves no listener of a native form on the borrowed tab',
  async () => {
    await page.goto(origin + '/');
    const listener = () =>
      page.evaluate(
        () => typeof Reflect.get(document.querySelector('#record')!, '__graphClickListener')
      );
    const driver = await openWorkflow(
      page,
      join(root, 'creation'),
      bundle(creation, creationBindings),
      current
    );
    try {
      expect(await driver.advance({ action: 'start', input: {} }, current)).toMatchObject({
        status: 'waiting_user'
      });
      // The runtime listens on the whole document while the person may save.
      expect(await listener()).toBe('function');
    } finally {
      await driver.dispose();
    }
    expect(await listener()).toBe('undefined');
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.locator('input[name="title"]').click();
    expect(errors).toEqual([]);
    expect(records).toEqual([]);
  },
  120_000
);

it.skipIf(!upstream)(
  'rehearses a compiled candidate up to its write without sending it, and names a failing step',
  async () => {
    const { rehearseWorkflow } = await import(new URL('engine/rehearse.mjs', klein).href);
    const rehearse = async (bindings: object) => {
      await mkdir(join(root, 'contracts'), { recursive: true });
      await writeFile(
        join(root, 'contracts/bundle.json'),
        JSON.stringify(bundle(removal, bindings))
      );
      return rehearseWorkflow({
        root: upstream,
        compiled: root,
        directory: join(root, 'rehearsals'),
        page,
        input: { name: 'Item 3' },
        assertCurrent: current
      });
    };
    const before = [...deleted];
    await page.goto(origin + '/items');
    expect(await rehearse(removalBindings)).toMatchObject({
      status: 'rehearsed',
      steps: [
        { id: 'locate', status: 'completed' },
        { id: 'delete', status: 'ready_to_write' }
      ],
      outputs: { locate: { itemId: 3, name: 'Item 3' } },
      requests: []
    });
    expect(page.url()).toBe(origin + '/items/3');
    expect(await page.locator('#confirm').isVisible()).toBe(true);
    const broken = structuredClone(removalBindings);
    broken.nodes.delete.page.open = ['#absent'];
    expect(await rehearse(broken)).toMatchObject({
      status: 'failed',
      node: 'delete',
      requests: []
    });
    expect(deleted).toEqual(before);
    // The tab is handed back clean: the site's own button still deletes.
    await page.goto(origin + '/items/3');
    await page.locator('#delete').click();
    await page.locator('#confirm-yes').click();
    await expect.poll(() => deleted).toEqual([...before, 3]);
  },
  120_000
);
