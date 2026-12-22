import { describe, it, expect, vi } from 'vitest';
import { createServer } from 'node:http';
import { readHostBundle } from '@keeco/plugins/composition';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import type { Page } from 'playwright';
import { configSchema } from '@keeco/config';
import { releasePluginDeclaration } from '@keeco/contracts';
import { probePlatformIsolation } from '@keeco/agent-runtime';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { applicationDomains } from '@keeco/execution-plane';
import { invokeNativePeerTool } from './helpers/native-peer-tool.js';
import { hostPluginBinding } from './helpers/host-plugin.js';
import { stageCollectedSkill } from './helpers/appweave-skill-fixture.js';

/** The engine is admitted through an already sealed tree; nothing is cloned or built here. */
async function sealedToolchain(root: string) {
  const upstreamRoot = join(root, 'upstream');
  await mkdir(upstreamRoot);
  await writeFile(join(upstreamRoot, 'LICENSE'), 'Isolated test source.');
  const producer = await readHostBundle('appweave');
  const lock = producer.supply.files.find((file) => file.path === 'upstream.lock.json')!;
  const { sealUpstream } = await import(
    new URL('../packages/plugins/src/modules/appweave/toolchain.mjs', import.meta.url).href
  );
  const upstreamSeal = await sealUpstream(
    upstreamRoot,
    JSON.parse(new TextDecoder().decode(lock.content)).commit
  );
  return { upstreamRoot, upstreamSeal };
}

/** `sealed` admits the engine through a tiny sealed fixture; otherwise the shipped stack is used. */
async function openWorld(sealed = true) {
  const root = await mkdtemp(join(tmpdir(), 'weave-install-'));
  const key = randomBytes(32);
  let generatedReads = 0;
  const site = createServer((req, res) => {
    if (req.url === '/capture' || req.url === '/detail') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<title>Recording fixture</title><a id="detail" href="/detail" target="_blank" rel="opener">Details</a><script>setInterval(()=>fetch("/capture-info"),200)</script>'
      );
    } else if (req.url === '/capture-info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"items":[{"id":1}]}');
    } else if (req.url === '/info') {
      generatedReads++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ site: 'isolated' }));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>Sample</title>');
    }
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + (site.address() as { port: number }).port;
  const config = configSchema.parse({
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    browserUse: {
      launchRoot: join(root, 'browser'),
      headless: true,
      devServices: [
        { host: '127.0.0.1', port: Number(new URL(origin).port), label: 'Isolated site' }
      ]
    },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_weave'
    },
    logging: { level: 'error' }
  });
  // Without the pinned test tree the producer admits the engine stack KeeCo ships.
  const options = {
    ...(sealed ? { appweaveToolchain: await sealedToolchain(root) } : {}),
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'test-weave',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'test-weave', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  return {
    origin,
    config,
    options,
    generatedReads: () => generatedReads,
    async close() {
      await new Promise<void>((resolve) => site.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  };
}

type World = Awaited<ReturnType<typeof openWorld>>;
type Host = Awaited<ReturnType<typeof startPersonalLocal>>;

/** One shipped Bundle is selected, installs its generated plugin, and keeps the user's intent. */
async function lifecycle(world: World) {
  // Generated code runs only where the host verified an OS isolation adapter.
  const isolated = probePlatformIsolation().osIsolation;
  let host: Host | undefined;
  try {
    host = await startPersonalLocal(world.config, world.options);
    const owner = (await host.owners.current())!;
    const actor = {
      tenantId: owner.tenantId,
      subjectId: owner.userId,
      subjectKind: 'user' as const
    };
    const api = async () => {
      const boot = await host!.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'test-weave' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `isolated_weave=${boot.token}`
      };
      return {
        headers,
        request: async (url: string, payload?: object) =>
          host!.app.inject({
            url,
            headers,
            ...(payload ? { method: 'POST', payload } : { method: 'GET' })
          })
      };
    };
    const { headers, request } = await api();
    const { builtins } = (await request('/api/v1/standard-plugins/packages')).json();
    expect(
      builtins.filter((row: { hostKey?: string }) => row.hostKey === 'appweave')
    ).toMatchObject([
      {
        name: { 'zh-CN': '灵玑织语', en: 'Linkee AppWeave' },
        i18n: { defaultLocale: 'zh-CN', translations: { en: { name: 'Linkee AppWeave' } } }
      }
    ]);
    // The retired MCP edition is not offered beside the shipped producer.
    expect(
      builtins.filter(
        (row: { packageKey?: string; builtin?: string }) =>
          (row.packageKey ?? row.builtin) === 'appweave-mcp'
      )
    ).toEqual([]);
    const binding = await hostPluginBinding(host, 'appweave');
    const find = async () =>
      (await request('/api/v1/session-plugins'))
        .json()
        .items.find((row: { packageKey: string }) => row.packageKey === 'appweave');
    const selection = (await find()).selection;
    expect(selection.operations.slice().sort()).toEqual([...applicationDomains.appweave].sort());
    const compose = () =>
      request('/api/v1/session-plugins/compose', {
        plugins: [{ ...selection, operations: ['appweave.database.import'] }]
      });
    expect((await compose()).statusCode).toBe(200);
    let sessionId = '';
    expect(
      await invokeNativePeerTool(
        {
          runtime: host,
          headers,
          installationId: binding.installationId,
          plugins: [{ ...selection, operations: ['appweave.tasks.list'] }]
        },
        'appweave.tasks.list',
        {},
        (_, id) => {
          sessionId = id;
        }
      )
    ).toMatchObject({ result: [] });
    const resource = await request('/api/v1/interactions/resources', {
      kind: 'browser',
      sessionId,
      url: world.origin + '/'
    });
    expect(resource.statusCode, resource.body).toBe(201);
    let resourceId = resource.json().resourceId;
    // No upstream generator or model is mocked: the skill is already collected on disk.
    const collected = await stageCollectedSkill(
      join(host.layout.root, 'application-engine-evidence', binding.installationId),
      world.origin
    );
    const installed = (await invokeNativePeerTool(
      {
        runtime: host,
        headers,
        installationId: binding.installationId,
        sessionId,
        plugins: [{ ...selection, operations: ['appweave.skills.install'] }]
      },
      'appweave.skills.install',
      collected
    )) as { result: { installationId: string; packageKey: string; state: string } };
    expect(installed).toMatchObject({
      result: {
        packageKey: 'appweave.sample-site',
        state: 'active',
        operations: ['appweave.run.query']
      }
    });
    const generated = installed.result;
    async function invokeSample(client: Awaited<ReturnType<typeof api>>) {
      const items = (await client.request('/api/v1/session-plugins')).json().items;
      const selected = items.find(
        (entry: { packageKey: string }) => entry.packageKey === generated.packageKey
      )?.selection;
      expect(selected).toMatchObject({
        installationId: generated.installationId,
        operations: ['appweave.run.query']
      });
      return invokeNativePeerTool(
        { runtime: host!, headers: client.headers, sessionId, plugins: [selected] },
        'plugin.native-' + generated.installationId,
        { operation: 'appweave.run.query', arguments: { resourceId, input: {} } }
      );
    }
    async function assertInvocation(client: Awaited<ReturnType<typeof api>>) {
      if (isolated)
        expect(await invokeSample(client)).toMatchObject({
          complete: true,
          data: { site: 'isolated' }
        });
      else {
        // Without a verified OS sandbox the host refuses to run generated code at all.
        await expect(invokeSample(client)).rejects.toThrow('native_plugin_execution_failed');
        expect(world.generatedReads()).toBe(0);
      }
    }
    // Generated code starts without access: its owner grants the operation explicitly.
    await expect(invokeSample({ headers, request })).rejects.toThrow(/需要授权/);
    const installationPath = '/api/v1/standard-plugins/installations/' + generated.installationId;
    const revision = (await request(installationPath)).json().revision;
    const grant = await request(installationPath + '/access', {
      digest: revision.digest,
      capability: 'appweave.run.query',
      choices: [{}],
      allowed: true
    });
    expect(grant.statusCode, grant.body).toBe(200);
    await assertInvocation({ headers, request });
    const lifetime = host.runtime.context.appweave.signal;
    const permissions = (
      await request(`/api/v1/plugins/installations/${binding.installationId}/permissions`)
    ).json();
    expect(permissions.capabilities.map((row: { id: string }) => row.id).sort()).toEqual(
      [...applicationDomains.appweave].sort()
    );
    await host.pluginPlatform!.service.disable(
      actor,
      binding.installationId,
      binding.controlVersion
    );
    expect(lifetime.aborted).toBe(true);
    expect((await compose()).statusCode).toBe(422);
    await host.close();
    host = await startPersonalLocal(world.config, world.options);
    // A browser tab is a new resource after restart. Open it again in the original session.
    const restarted = await api();
    const liveResource = await restarted.request('/api/v1/interactions/resources', {
      kind: 'browser',
      sessionId,
      url: world.origin + '/'
    });
    expect(liveResource.statusCode, liveResource.body).toBe(201);
    resourceId = liveResource.json().resourceId;
    await assertInvocation(restarted);
    const stopped = await host.pluginPlatform!.service.inspect(actor, binding.installationId);
    expect(stopped.installation.desiredState).toBe('disabled');
    await host.pluginPlatform!.service.enable(
      actor,
      binding.installationId,
      stopped.installation.controlVersion
    );
    const next = await hostPluginBinding(host, 'appweave');
    expect(next.installationId).toBe(binding.installationId);
    expect(next.resourceId).not.toBe(binding.resourceId);
    expect(host.runtime.context.appweave.signal.aborted).toBe(false);
  } finally {
    await host?.close();
  }
}

describe('shipped AppWeave lifecycle', () => {
  it('publishes the engine’s skill calling convention and revision checks', async () => {
    const { supply } = await readHostBundle('appweave');
    const declaration = releasePluginDeclaration(supply);
    if (declaration?.specVersion !== '1.1') throw Error('Expected AppWeave capabilities');
    const { tools } = (await import(
      new URL('../packages/plugins/src/modules/appweave/engine/tools.mjs', import.meta.url).href
    )) as { tools: { name: string; description: string; inputSchema: object }[] };
    for (const id of ['appweave.skills.prepare', 'appweave.task.write']) {
      const capability = declaration.capabilities.find((item) => item.id === id);
      const tool = tools.find((item) => item.name === id)!;
      expect(capability).toMatchObject({ description: tool.description, input: tool.inputSchema });
    }
    const prepare = tools.find((item) => item.name === 'appweave.skills.prepare')!;
    for (const term of ['operations', '(input, ctx)', 'ctx.site.baseUrl', 'fetch', 'ctx.runId'])
      expect(prepare.description).toContain(term);
  });

  it.skipIf(!probePlatformIsolation().osIsolation)(
    'exposes one selectable desktop Bundle, fences stopped sessions and retains intent across restart',
    async () => {
      const world = await openWorld();
      try {
        await lifecycle(world);
      } finally {
        await world.close();
      }
    },
    90000
  );

  it('retains installed lifecycle state and refuses generated code without supported OS isolation', async () => {
    const world = await openWorld();
    try {
      await lifecycle(world);
    } finally {
      await world.close();
    }
  }, 90000);

  it('admits the shipped stack offline and records same-origin popups through the session tool', async () => {
    const world = await openWorld(false);
    let host: Host | undefined;
    try {
      host = await startPersonalLocal(world.config, world.options);
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'test-weave' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `isolated_weave=${boot.token}`
      };
      const binding = await hostPluginBinding(host, 'appweave');
      const selection = (await host.app.inject({ url: '/api/v1/session-plugins', headers }))
        .json()
        .items.find((row: { packageKey: string }) => row.packageKey === 'appweave')?.selection;
      expect(selection).toBeDefined();
      const producer = await readHostBundle('appweave');
      const lock = JSON.parse(
        new TextDecoder().decode(
          producer.supply.files.find((file) => file.path === 'upstream.lock.json')!.content
        )
      );
      let sessionId = '';
      expect(
        await invokeNativePeerTool(
          {
            runtime: host,
            headers,
            installationId: binding.installationId,
            plugins: [{ ...selection!, operations: ['appweave.setup'] }]
          },
          'appweave.setup',
          {},
          (_, id) => {
            sessionId = id;
          }
        )
      ).toMatchObject({ result: { ready: true, upstreamCommit: lock.commit } });
      const admitted = join(
        host.layout.root,
        'appweave',
        'toolchain',
        'upstream',
        'keeco-installation.json'
      );
      expect(JSON.parse(await readFile(admitted, 'utf8')).upstreamSeal).toMatch(/^[a-f0-9]{64}$/);
      const resource = await host.app.inject({
        method: 'POST',
        url: '/api/v1/interactions/resources',
        headers,
        payload: { kind: 'browser', sessionId, url: world.origin + '/capture' }
      });
      expect(resource.statusCode, resource.body).toBe(201);
      const resourceId = resource.json().resourceId;
      const browser = host.runtime.context.browserUse.plugin;
      const owner = (await host.owners.current())!;
      const admission = await browser.service.applicationResourceAdmission({
        subjectId: owner.ownerId,
        resourceId,
        readOnly: true
      });
      const page = await browser.provider.borrowApplicationPage(
        admission.binding,
        admission.assertCurrent,
        async (page) => page as Page
      );
      const pageEvents = vi.spyOn(page, 'on');
      const recording = invokeNativePeerTool(
        {
          runtime: host,
          headers,
          sessionId,
          installationId: binding.installationId,
          plugins: [{ ...selection!, operations: ['appweave.capture'] }]
        },
        'appweave.capture',
        { resourceId, mode: 'record', durationMs: 2000 }
      );
      // The recorder installs its popup listener after the initial snapshot is ready.
      // Attach a rejection handler immediately while the real session dispatch starts.
      void recording.catch(() => {});
      await expect
        .poll(() => pageEvents.mock.calls.some(([event]) => String(event) === 'popup'), {
          timeout: 15000
        })
        .toBe(true);
      pageEvents.mockRestore();
      await page.click('#detail');
      const captured = (await recording) as {
        result: { id: string; state: string; detail: { profiles: unknown[] } };
      };
      expect(captured.result.state).toBe('done');
      expect(captured.result.detail.profiles).toHaveLength(2);
      expect(await browser.provider.tabs(admission.binding)).toHaveLength(2);
      const prepared = await invokeNativePeerTool(
        {
          runtime: host,
          headers,
          sessionId,
          installationId: binding.installationId,
          plugins: [{ ...selection!, operations: ['appweave.context.prepare'] }]
        },
        'appweave.context.prepare',
        { evidenceIds: [captured.result.id] }
      );
      expect(prepared).toMatchObject({ result: { state: 'waiting_agent', detail: { pages: 2 } } });
      const taskId = (prepared as { result: { id: string } }).result.id;
      const runtime = host;
      const taskTool = (operation: string, args: Record<string, unknown>) =>
        invokeNativePeerTool(
          {
            runtime,
            headers,
            sessionId,
            installationId: binding.installationId,
            plugins: [{ ...selection, operations: [operation] }]
          },
          operation,
          { taskId, ...args }
        );
      const inspected = (await taskTool('appweave.task.inspect', {})) as {
        result: { files: { path: string }[] };
      };
      const pageInput = inspected.result.files.find((file) =>
        file.path.endsWith('/inputs/page.json')
      );
      expect(pageInput).toBeDefined();
      const path = pageInput!.path.replace('/inputs/page.json', '/output/concepts.json');
      const write = (expectedDigest: string | null, content: string) =>
        taskTool('appweave.task.write', { path, content, expectedDigest });
      const created = (await write('null', '{}')) as { result: { digest: string } };
      expect(created.result.digest).toMatch(/^[a-f0-9]{64}$/);
      await expect(write('null', '[]')).rejects.toThrow('appweave_result_revision_conflict');
      await expect(write(null, '[]')).rejects.toThrow('appweave_result_revision_conflict');
      await expect(write(created.result.digest, '[]')).resolves.toMatchObject({
        result: { path, digest: createHash('sha256').update('[]').digest('hex') }
      });
    } finally {
      await host?.close();
      await world.close();
    }
  }, 120000);
});
