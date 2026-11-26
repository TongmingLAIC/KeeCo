import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mcpFrameworkNames, mcpFrameworks } from '@keeco/contracts';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  frameworkMcpConfigPath,
  parseFrameworkMcpConfig
} from '../apps/api/src/local-mcp-discovery.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { NotificationService, SqliteNotificationStore } from '@keeco/plugins/notifications';
import { configSchema } from '@keeco/config';
import { discoverCodexExecutable } from '@keeco/plugins/external-agents';
import { customMcpSupply } from '../apps/api/src/custom-mcp-connector.js';
import { loopbackPeer } from './fixtures/mcp-installed/helpers.js';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { startPersonalLocal } from '../apps/api/src/local-entry.js';
import { AgentRpc } from '../packages/plugins/src/modules/external-agents/rpc.js';

const codex = await discoverCodexExecutable(process.env.PATH);
async function fixture(localMcpListeners: () => Promise<string[]> = async () => []) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-framework-')),
    home = join(root, 'home'),
    project = join(root, 'project');
  await Promise.all([mkdir(project), mkdir(join(home, '.codex'), { recursive: true })]);
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_framework'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: home,
    localMcpListeners,
    hostKey: {
      id: 'test',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'test', key }),
      historical: async () => null,
      close: async () => {},
      chooseProjectDirectory: async () => project
    }
  };
  let host = await startPersonalLocal(config, options);
  const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'framework-test' });
  const headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: 'isolated_framework=' + boot.token
  };
  return {
    home,
    project,
    owner: boot.owner,
    database: host.runtime.context.sqliteDatabase,
    seedNotification: async (title: string) => {
      const service = new NotificationService(
        await SqliteNotificationStore.open(host.runtime.context.sqliteDatabase)
      );
      return service.create({
        tenantId: boot.owner.tenantId,
        userId: boot.owner.userId,
        title,
        sourceKey: 'test-mcp',
        body: 'Private content',
        level: 'info',
        actionLabel: '',
        actionRoute: ''
      });
    },
    get: (url: string) => host.app.inject({ url, headers }),
    post: (url: string, payload: object) =>
      host.app.inject({ method: 'POST', url, payload, headers }),
    restart: async () => {
      await host.close();
      host = await startPersonalLocal(config, options);
    },
    close: async () => {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}
it.skipIf(!codex)(
  'imports a real Codex skill with provenance, updates the same installation, and exports only a removable owned project symlink',
  async () => {
    const f = await fixture();
    try {
      const root = '/api/v1/standard-plugins/frameworks';
      const source = join(f.home, '.agents', 'skills', 'shared-example');
      const manifest =
        '---\nname: shared-example\ndescription: Isolated example skill for KeeCo integration tests.\n---\nRead references/sample.txt.\n';
      await mkdir(join(source, 'references'), { recursive: true });
      await writeFile(join(source, 'SKILL.md'), manifest);
      await writeFile(join(source, 'references', 'sample.txt'), 'first');
      const post = async (endpoint: string, body: object = {}) => {
        const response = await f.post(root + endpoint, body);
        expect(response.statusCode, response.body).toBe(200);
        return response.json();
      };
      const scan = () => post('/scan', { framework: 'codex' });
      const candidate = (await scan()).find((r: { name: string }) => r.name === 'shared-example');
      expect(candidate).toMatchObject({ state: 'available', scope: 'user', enabled: true });
      const add = () => post('/import', { framework: 'codex', key: candidate.key });
      const first = await add();
      expect(first.installation.observedState).toBe('active');
      const inventory = (
        await f.get('/api/v1/standard-plugins/installations?inventory=skills')
      ).json();
      expect(
        inventory.find(
          (row: { installation: { id: string } }) => row.installation.id === first.installation.id
        )?.skillOrigin
      ).toBe('Codex');
      expect((await add()).installation.id).toBe(first.installation.id);
      expect((await scan()).find((r: { key: string }) => r.key === candidate.key).state).toBe(
        'installed'
      );
      await writeFile(join(source, 'references', 'sample.txt'), 'second');
      expect((await scan()).find((r: { key: string }) => r.key === candidate.key).state).toBe(
        'updated'
      );
      const updated = await add();
      expect(updated.installation.id).toBe(first.installation.id);
      expect(updated.installation.observedState).toBe('active');
      expect(updated.packageId).not.toBe(first.packageId);
      await f.restart();
      const origin = await f.get(root + '/origin/' + updated.packageId);
      expect(origin.json().origin).toMatchObject({ framework: 'codex', scope: 'user' });
      await symlink(join(source, 'SKILL.md'), join(source, 'alias'));
      expect(
        (await f.post(root + '/import', { framework: 'codex', key: candidate.key })).statusCode
      ).toBe(409);
      await unlink(join(source, 'alias'));
      const link = {
        framework: 'codex',
        packageId: updated.packageId,
        component: 'skill:shared-example'
      };
      expect(await post('/link', { ...link, action: 'status' })).toEqual({ state: 'conflict' });
      expect((await f.post(root + '/link', { ...link, action: 'remove' })).statusCode).toBe(409);
      // Remove the original entry from the discovery path; the independent imported version still works.
      const picked = await post('/project');
      const projectLink = { ...link, projectId: picked.id };
      await rm(source, { recursive: true });
      // A repository scope needs a repository marker to be discovered by Codex.
      await mkdir(join(f.project, '.git'));
      expect(await post('/link', { ...projectLink, action: 'install' })).toEqual({
        state: 'installed'
      });
      const exported = join(f.project, '.agents', 'skills', 'shared-example');
      expect((await lstat(exported)).isSymbolicLink()).toBe(true);
      expect(await readFile(join(exported, 'references', 'sample.txt'), 'utf8')).toBe('second');
      expect(
        (await post('/scan', { framework: 'codex', projectId: picked.id })).find(
          (r: { name: string }) => r.name === 'shared-example'
        )
      ).toMatchObject({ state: 'exported' });
      const target = await realpath(exported);
      await f.restart();
      const listed = (await f.get(root + '/links')).json();
      expect(listed).toEqual([
        {
          key: expect.any(String),
          name: 'shared-example',
          packageKey: updated.packageKey,
          sourceVersion: updated.packageId,
          framework: 'Codex',
          destination: join(picked.path, '.agents', 'skills', 'shared-example')
        }
      ]);
      await unlink(exported);
      await symlink(f.home, exported, 'dir');
      expect((await f.post(root + '/links/remove', { key: listed[0].key })).statusCode).toBe(409);
      expect((await f.get(root + '/links')).json()).toEqual([]);
      await unlink(exported);
      await symlink(target, exported, 'dir');
      expect(await post('/links/remove', { key: listed[0].key })).toEqual({ removed: true });
      expect((await f.get(root + '/links')).json()).toEqual([]);
      await expect(lstat(exported)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(join(target, 'SKILL.md'), 'utf8')).toBe(manifest);
      const created = await f.post('/api/v1/skill', {
        name: 'Meeting notes',
        description: 'Summarize a meeting',
        instruction: 'Keep each decision and its owner.'
      });
      expect(created.statusCode, created.body).toBe(201);
      const { id: skillId, latestRevisionId: revisionId } = created.json();
      const authored = { framework: 'codex', skillId, revisionId };
      expect(
        (
          await f.post(root + '/authored/link', {
            ...authored,
            revisionId: newEntityId(),
            action: 'install'
          })
        ).statusCode
      ).toBe(404);
      expect(await post('/authored/link', { ...authored, action: 'install' })).toEqual({
        state: 'installed'
      });
      const named = (await f.get(root + '/links')).json()[0];
      expect(await readFile(join(named.destination, 'SKILL.md'), 'utf8')).toContain(
        'Keep each decision and its owner.'
      );
      expect(await post('/links/remove', { key: named.key })).toEqual({ removed: true });
      await expect(lstat(named.destination)).rejects.toMatchObject({ code: 'ENOENT' });
      const { packages } = (await f.get('/api/v1/standard-plugins/packages')).json();
      for (const [plugin, slug] of [
        ['documents', 'word-report'],
        ['meeting', 'meeting-review']
      ] as const) {
        const pkg = packages.find(
          (pkg: { packageKey: string }) => pkg.packageKey === '@keeco/plugins/' + plugin
        );
        const member = pkg.contents.skills.find(
          (member: { key: string; slug?: string }) => (member.slug ?? member.key) === slug
        );
        const bundled = {
          framework: 'codex',
          packageId: pkg.packageId,
          component: member.linkComponent
        };
        expect(await post('/link', { ...bundled, action: 'install' })).toEqual({
          state: 'installed'
        });
        const bytes = await readFile(join(f.home, '.agents', 'skills', slug, 'SKILL.md'), 'utf8');
        expect(bytes).toContain('name: ' + slug);
        if (slug === 'word-report')
          expect(
            await readFile(
              join(f.home, '.agents', 'skills', slug, 'references', 'sections.md'),
              'utf8'
            )
          ).toBeTruthy();
        expect(await post('/link', { ...bundled, action: 'remove' })).toEqual({
          state: 'available'
        });
      }
    } finally {
      await f.close();
    }
  },
  120000
);

it('imports a standalone skill through the plugin ledger and unlinks only an owned historical export', async () => {
  const f = await fixture();
  try {
    const path = '/api/v1/standard-plugins/imports';
    const files = (body: string) => [
      {
        path: 'SKILL.md',
        contentBase64: Buffer.from(
          '---\nname: plain-notes\ndescription: Read notes\n---\n' + body
        ).toString('base64')
      }
    ];
    const firstResponse = await f.post(path, {
      format: 'skill',
      idempotencyKey: newEntityId(),
      files: files('one')
    });
    expect(firstResponse.statusCode, firstResponse.body).toBe(200);
    const first = firstResponse.json().revision;
    expect(first.components).toEqual([
      expect.objectContaining({ kind: 'agent-skill', id: 'skill:plain-notes' })
    ]);
    const docPath = `/api/v1/standard-plugins/packages/${first.packageId}/skill-document`;
    const doc = await f.get(docPath + '?component=skill:plain-notes');
    expect(doc.statusCode, doc.body).toBe(200);
    expect(doc.json().content).toContain('Read notes');
    expect((await f.get(docPath + '?component=plugin.json')).statusCode).toBe(404);
    const request = { format: 'skill', idempotencyKey: newEntityId(), files: files('two') };
    const conflict = await f.post(path, request);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.expectedHeadDigest).toBe(first.digest);
    const update = await f.post(path, { ...request, expectedHeadDigest: first.digest });
    expect(update.statusCode, update.body).toBe(200);
    expect(update.json().revision.packageKey).toBe(first.packageKey);
    expect(update.json().revision.packageId).not.toBe(first.packageId);

    const prefix = '/api/v1/standard-plugins/frameworks/previous-links';
    const directory = join(f.home, '.agents', 'skills');
    await mkdir(directory, { recursive: true });
    const source = join(f.home, 'old-plain-notes');
    await mkdir(source);
    const link = join(directory, 'plain-notes');
    await symlink(source, link, 'dir');
    await f.database.query(
      'INSERT INTO framework_skill_links(owner,framework,destination,target,app,version) VALUES(?,?,?,?,?,?)',
      [f.owner.ownerId, 'codex', link, source, newEntityId(), newEntityId()]
    );
    const requestLinks = { framework: 'codex' };
    const old = (await f.post(prefix, requestLinks)).json();
    expect(old).toEqual([{ key: expect.any(String), name: 'plain-notes' }]);
    const pluginLink = (action: string) =>
      f.post('/api/v1/standard-plugins/frameworks/link', {
        framework: 'codex',
        component: 'skill:plain-notes',
        packageId: first.packageId,
        action
      });
    expect((await pluginLink('status')).json()).toEqual({ state: 'previous' });
    expect((await pluginLink('install')).statusCode).toBe(409);
    await unlink(link);
    await symlink(directory, link, 'dir');
    const remove = () => f.post(prefix + '/remove', { ...requestLinks, key: old[0].key });
    expect((await remove()).statusCode).toBe(409);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    await unlink(link);
    await symlink(source, link, 'dir');
    expect((await pluginLink('remove')).statusCode).toBe(200);
    expect((await f.post(prefix, requestLinks)).json()).toEqual([]);
    await expect(lstat(link)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await lstat(source)).isDirectory()).toBe(true);
  } finally {
    await f.close();
  }
}, 120000);
it('serves only approved plugin tools to MCP clients, preserves the endpoint across restart and enforces revocation', async () => {
  const f = await fixture();
  let client: Client | undefined;
  try {
    const rows = (await f.get('/api/v1/standard-plugins/installations')).json();
    const plugin = rows.find(
      (r: { revision: { packageKey: string } }) => r.revision.packageKey === '@keeco/plugins/todos'
    );
    const path = '/api/v1/plugin-mcp/installations/' + plugin.installation.id;
    const key = plugin.revision.packageKey;
    const title = 'Isolated shared todo';
    const todo = await f.post('/api/v1/personal-todos', { title, commandKey: 'mcp-example' });
    expect(todo.statusCode, todo.body).toBe(200);
    const create = await f.post(path, { key, client: 'Codex', tools: ['todos_read'] });
    expect(create.statusCode, create.body).toBe(200);
    const { id, url, token } = create.json();
    expect((await fetch(url)).status).toBe(401);
    expect(
      (
        await fetch(url, {
          headers: { authorization: 'Bearer ' + token, origin: 'http://untrusted.example' }
        })
      ).status
    ).toBe(403);
    const connect = async () => {
      client = new Client({ name: 'isolated-test', version: '1' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { authorization: 'Bearer ' + token } }
        })
      );
      return client;
    };
    let connected = await connect();
    expect((await connected.listTools()).tools.map((t) => t.name)).toEqual(['todos_read']);
    const unlisted = await connected
      .callTool({ name: 'todos_get', arguments: { id: todo.json().todo.id } })
      .catch(() => ({ isError: true }));
    expect(unlisted.isError).toBe(true);
    const answer = await connected.callTool({ name: 'todos_read', arguments: {} });
    expect(answer.isError, JSON.stringify(answer.content)).toBeFalsy();
    expect(JSON.stringify(answer.content)).toContain(title);
    await connected.close();
    await f.restart();
    const view = await f.get(path + '?key=' + encodeURIComponent(key));
    expect(view.json().clients).toContainEqual({
      id,
      url,
      client: 'Codex',
      active: true,
      tools: ['todos_read']
    });
    expect(view.body).not.toContain(token);
    connected = await connect();
    expect(
      JSON.stringify((await connected.callTool({ name: 'todos_read', arguments: {} })).content)
    ).toContain(title);
    if (codex) await verifyCodexClient(codex, f.home, url, token, title);
    const pluginPath = '/api/v1/standard-plugins/installations/' + plugin.installation.id;
    const snapshot = (await f.get(pluginPath)).json().installation;
    const disabled = await f.post(pluginPath + '/disable', {
      expectedControlVersion: snapshot.controlVersion
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect((await fetch(url, { headers: { authorization: 'Bearer ' + token } })).status).toBe(403);
    expect((await f.post('/api/v1/plugin-mcp/clients/' + id + '/revoke', {})).statusCode).toBe(200);
    expect((await fetch(url, { headers: { authorization: 'Bearer ' + token } })).status).toBe(401);
  } finally {
    await client?.close();
    await f.close();
  }
}, 120000);

it('restricts a notification write grant to the read receipt and immediately revokes it', async () => {
  const f = await fixture();
  const client = new Client({ name: 'notification-test', version: '1' });
  try {
    const key = '@keeco/plugins/notifications';
    const rows = (await f.get('/api/v1/standard-plugins/installations')).json();
    const plugin = rows.find(
      (row: { revision: { packageKey: string } }) => row.revision.packageKey === key
    );
    const note = await f.seedNotification('Private title');
    const create = await f.post('/api/v1/plugin-mcp/installations/' + plugin.installation.id, {
      key,
      client: 'Local agent',
      tools: ['notifications_mark_read']
    });
    expect(create.statusCode, create.body).toBe(200);
    const { url, id, token } = create.json();
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { authorization: 'Bearer ' + token } }
      })
    );
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
      'notifications_mark_read'
    ]);
    const answer = await client.callTool({
      name: 'notifications_mark_read',
      arguments: { id: note.id }
    });
    expect(answer.isError, JSON.stringify(answer.content)).toBeFalsy();
    expect(JSON.stringify(answer.content)).toContain(note.id);
    expect(JSON.stringify(answer.content)).not.toContain(note.title);
    expect(
      (await f.get('/api/v1/notifications'))
        .json()
        .data.find((r: { id: string }) => r.id === note.id).readAt
    ).toBeTruthy();
    expect((await f.post('/api/v1/plugin-mcp/clients/' + id + '/revoke', {})).statusCode).toBe(200);
    expect((await fetch(url, { headers: { authorization: 'Bearer ' + token } })).status).toBe(401);
  } finally {
    await client.close();
    await f.close();
  }
}, 60000);

async function verifyCodexClient(
  executable: string,
  home: string,
  url: string,
  token: string,
  title: string,
  tool = 'todos_read',
  args: Record<string, unknown> = {}
) {
  const profile = join(home, '.codex');
  const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: profile, KEECO_TEST_MCP: token };
  await promisify(execFile)(
    executable,
    ['mcp', 'add', 'keeco_test', '--url', url, '--bearer-token-env-var', 'KEECO_TEST_MCP'],
    { env, cwd: home }
  );
  const rpc = new AgentRpc({
    command: executable,
    args: ['app-server', '--listen', 'stdio://'],
    cwd: home,
    env
  });
  try {
    await rpc.request('initialize', {
      clientInfo: { name: 'keeco-test', version: '1' },
      capabilities: { experimentalApi: true }
    });
    rpc.notify('initialized');
    const result = await rpc.request('thread/start', {
      cwd: home,
      ephemeral: true,
      approvalPolicy: 'never',
      sandbox: 'read-only'
    });
    const threadId = (result.thread as { id: string }).id;
    await expect
      .poll(
        async () =>
          JSON.stringify(
            (
              await rpc.request('mcpServerStatus/list', {
                threadId,
                serverName: 'keeco_test',
                detail: 'toolsAndAuthOnly'
              })
            ).data
          ),
        { timeout: 20000 }
      )
      .toContain(tool);
    const call = await rpc.request('mcpServer/tool/call', {
      threadId,
      server: 'keeco_test',
      tool,
      arguments: args
    });
    expect(JSON.stringify(call)).toContain(title);
  } finally {
    await rpc.close();
  }
}

it('uses one installed client at a discovered LinkeeMem address and does not publish a second memory server', async () => {
  const peer = await loopbackPeer('LinkeeMem');
  const f = await fixture(async () => [peer.url]);
  let peerClosed = false;
  try {
    const installPath = '/api/v1/standard-plugins/builtins/memory/install';
    const statusPath = '/api/v1/standard-plugins/builtins/memory/server';
    expect((await f.get(statusPath + '?prepare=1')).json()).toMatchObject({
      state: 'client',
      endpoint: peer.url
    });
    const discovery = (await f.get('/api/v1/standard-plugins/mcp-registry')).json();
    expect(discovery.entries.filter((r: { name: string }) => r.name === 'LinkeeMem')).toEqual([
      expect.objectContaining({ kind: 'discovered', managedByMemory: true, url: peer.url })
    ]);
    const duplicate = await f.post('/api/v1/standard-plugins/mcp-registrations', {
      name: 'LinkeeMem',
      url: peer.url,
      transport: 'streamable-http',
      idempotencyKey: 'duplicate'
    });
    expect(duplicate.statusCode, duplicate.body).toBe(409);
    const install = await f.post(installPath, {
      idempotencyKey: 'one-memory-client',
      endpoint: peer.url
    });
    expect(install.statusCode, install.body).toBe(200);
    const id = install.json().id;
    expect(install.json().server).toEqual({
      state: 'connected',
      endpoint: peer.url,
      installationId: id
    });
    expect(peer.lists).toBeGreaterThan(0);
    const registry = async () => (await f.get('/api/v1/standard-plugins/mcp-registry')).json();
    const serviceRows = (await registry()).entries.filter(
      (entry: { name: string }) => entry.name === 'LinkeeMem'
    );
    expect(serviceRows).toEqual([
      expect.objectContaining({
        kind: 'connection',
        role: 'client',
        installationId: id,
        connected: true
      })
    ]);
    expect((await f.database.query('SELECT port FROM plugin_mcp_listener')).rows).toEqual([]);
    await f.restart();
    expect((await f.get(statusPath)).json()).toMatchObject({
      state: 'connected',
      endpoint: peer.url,
      installationId: id
    });
    const repeated = await f.post(installPath, { idempotencyKey: 'same-memory-client' });
    expect(repeated.json().id).toBe(id);
    expect((await f.get('/api/v1/mcp/approvals?installationId=' + id)).json().data).toHaveLength(1);
    expect(
      (await f.get('/api/v1/standard-plugins/builtins/memory/peers')).json().peers
    ).toContainEqual({ endpoint: peer.url });
    const local = await f.post(installPath, { mode: 'server', idempotencyKey: 'also-start-local' });
    expect(local.statusCode, local.body).toBe(200);
    expect(local.json().server.state).toBe('running');
    await f.restart();
    expect((await f.get(statusPath)).json()).toMatchObject({
      state: 'connected',
      endpoint: peer.url,
      localServer: { state: 'running' }
    });
    const stopped = await f.post(statusPath + '/stop', {});
    expect(stopped.statusCode, stopped.body).toBe(200);
    expect(stopped.json()).toMatchObject({ state: 'connected', endpoint: peer.url });
    expect(stopped.json().localServer).toBeUndefined();
    await peer.close();
    peerClosed = true;
    await f.restart();
    expect((await f.get(statusPath)).json()).toMatchObject({
      state: 'client',
      reason: 'connection',
      endpoint: peer.url,
      installationId: id
    });
    const offline = await f.post(installPath, { endpoint: peer.url });
    expect(offline.statusCode, offline.body).toBe(502);
    expect(offline.json().error.code).toBe('memory_client_failed');
  } finally {
    await f.close();
    if (!peerClosed) await peer.close();
  }
}, 120000);

it('reuses the previously authorized LinkeeMem connection without copying credentials or creating another approval', async () => {
  const peer = await loopbackPeer('LinkeeMem');
  const f = await fixture(async () => [peer.url]);
  try {
    const api = '/api/v1/standard-plugins';
    const { supply } = customMcpSupply(
      { tenantId: f.owner.tenantId, subjectId: f.owner.userId, subjectKind: 'user' },
      {
        name: 'My memory',
        integration: 'linkeemem',
        transport: 'streamable-http',
        url: peer.url,
        idempotencyKey: 'previous-library'
      }
    );
    const imported = await f.post(api + '/imports', {
      idempotencyKey: 'legacy-import',
      files: supply.files.map((file) => ({
        path: file.path,
        contentBase64: Buffer.from(file.content).toString('base64')
      }))
    });
    expect(imported.statusCode, imported.body).toBe(200);
    const registered = await f.post(api + '/installations', {
      idempotencyKey: 'legacy-install',
      scopeKind: 'user',
      packageId: imported.json().revision.packageId
    });
    expect(registered.statusCode, registered.body).toBe(200);
    const previous = registered.json().id;
    const grant = await f.post('/api/v1/mcp/approvals', {
      installationId: previous,
      componentId: 'mcp:linkeemem',
      packageDigest: supply.digest,
      expectedRevision: null,
      url: peer.url,
      profile: '2026-07-28',
      addresses: ['127.0.0.1'],
      allowPrivateNetwork: true,
      headers: { Authorization: 'Bearer isolated-legacy-test' }
    });
    expect(grant.statusCode, grant.body).toBe(201);
    const core = await f.post(api + '/builtins/memory/install', { endpoint: peer.url });
    expect(core.statusCode, core.body).toBe(200);
    expect(core.json().server).toMatchObject({ state: 'connected', installationId: previous });
    expect(peer.authorizations).toContain('Bearer isolated-legacy-test');
    await f.restart();
    const registry = (await f.get(api + '/mcp-registry')).json();
    expect(
      registry.entries.filter(
        (r: { componentId?: string; serviceKey?: string }) =>
          r.componentId === 'mcp:linkeemem' || r.serviceKey === 'keeco.memory'
      )
    ).toEqual([
      expect.objectContaining({
        name: 'LinkeeMem',
        role: 'client',
        installationId: previous,
        connected: true
      })
    ]);
    expect(
      (await f.get('/api/v1/mcp/approvals?installationId=' + core.json().id)).json().data
    ).toHaveLength(0);
    expect(
      (await f.get('/api/v1/mcp/approvals?installationId=' + previous)).json().data
    ).toHaveLength(1);
  } finally {
    await f.close();
    await peer.close();
  }
}, 120000);

it('reports a busy MCP listener independently of installation and retries the same server after restart', async () => {
  const peer = await loopbackPeer('LinkeeMem');
  let listeners: string[] = [];
  const f = await fixture(async () => listeners);
  const occupied = createServer();
  const installPath = '/api/v1/standard-plugins/builtins/memory/install';
  try {
    occupied.listen(0, '127.0.0.1');
    await once(occupied, 'listening');
    const address = occupied.address();
    if (!address || typeof address === 'string') throw new Error('test port unavailable');
    await f.database.query(
      'INSERT OR REPLACE INTO plugin_mcp_listener(singleton,port) VALUES(1,?)',
      [address.port]
    );
    const attempt = () => f.post(installPath, { idempotencyKey: 'memory-port-retry' });
    const failed = await attempt();
    expect(failed.statusCode, failed.body).toBe(503);
    expect(failed.json().error.code).toBe('memory_listener_failed');
    const status = async () =>
      (await f.get('/api/v1/standard-plugins/builtins/memory/server')).json();
    expect(await status()).toMatchObject({ state: 'failed', reason: 'listener' });
    const closed = once(occupied, 'close');
    occupied.close();
    await closed;
    const retry = await attempt();
    expect(retry.statusCode, retry.body).toBe(200);
    const target = 'http://127.0.0.1:' + address.port;
    expect(retry.json().server).toEqual({ state: 'running', origin: target });
    const controls = '/api/v1/runtime-plugins/controls';
    const engine = (await f.get(controls))
      .json()
      .entries.find((entry: { key: string }) => entry.key === 'keeco.memory');
    const stop = await f.post(controls, {
      key: engine.key,
      enabled: false,
      expectedRevision: engine.revision,
      idempotencyKey: 'stop-isolated-engine'
    });
    expect(stop.statusCode, stop.body).toBe(200);
    expect(await status()).toMatchObject({ state: 'stopped', reason: 'engine' });
    expect((await attempt()).json().id).toBe(retry.json().id);
    expect(await status()).toMatchObject({ state: 'running', origin: target });
    listeners = [peer.url];
    await f.restart();
    expect(await status()).toEqual({ state: 'running', origin: target });
  } finally {
    if (occupied.listening) occupied.close();
    await f.close();
    await peer.close();
  }
}, 120000);

it('grants LinkeeMem per client, operation and concrete scope, and attributes real MCP calls after restart', async () => {
  const f = await fixture();
  const clients: Client[] = [];
  const registry = '/api/v1/standard-plugins/mcp-registry';
  const sharing = '/api/v1/plugin-mcp/installations/keeco.memory';
  const grant = async (
    name: string,
    rights: { read: boolean; write: boolean },
    scope: { kind: string; id: string }
  ) => {
    const response = await f.post(sharing, {
      key: 'keeco.memory',
      client: name,
      tools: [...(rights.read ? ['memory.read'] : []), ...(rights.write ? ['memory.write'] : [])],
      scopes: [{ ...scope, ...rights }]
    });
    expect(response.statusCode, response.body).toBe(200);
    const { id, url, token } = response.json();
    const client = new Client({ name, version: '1' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { authorization: 'Bearer ' + token } }
      })
    );
    return { client, id, url, token };
  };
  try {
    const install = await f.post('/api/v1/standard-plugins/builtins/memory/install', {
      idempotencyKey: 'memory-server'
    });
    expect(install.statusCode, install.body).toBe(200);
    const status = (await f.get('/api/v1/standard-plugins/builtins/memory/server')).json();
    expect(status).toMatchObject({
      state: 'running',
      origin: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/)
    });
    // The listener must already accept connections before any client token is issued.
    expect((await fetch(status.origin + '/mcp/plugins/' + newEntityId())).ok).toBe(false);
    const available = await f.get(sharing + '?key=keeco.memory');
    expect(available.statusCode, available.body).toBe(200);
    const { id, kind } = available
      .json()
      .scopes.find((s: { kind: string }) => s.kind === 'personal');
    const project = await f.post('/api/v1/projects', {
      name: 'Scoped memory',
      commandKey: 'scoped-memory-registry'
    });
    expect(project.statusCode, project.body).toBeLessThan(300);
    const projectScope = { kind: 'project', id: project.json().project.id };
    const scope = { id, kind };
    const reader = await grant('Reader', { read: true, write: false }, scope);
    const writer = await grant('Writer', { read: false, write: true }, scope);
    expect((await writer.client.listTools()).tools.map((t) => t.name)).toEqual(['memory.write']);
    const write = async (args: Record<string, unknown>) =>
      writer.client.callTool({ name: 'memory.write', arguments: { scope, ...args } });
    const metadata = await write({});
    expect(metadata.isError, JSON.stringify(metadata)).toBeFalsy();
    expect(JSON.parse((metadata.content as { text: string }[])[0]!.text)).toEqual({ revision: 0 });
    const input = { commandId: 'retry', text: 'owned memory contents', expectedRevision: 0 };
    expect((await write(input)).isError).toBeFalsy();
    expect(JSON.parse(((await write(input)).content as { text: string }[])[0]!.text).replayed).toBe(
      true
    );
    expect(
      JSON.stringify(
        (await reader.client.callTool({ name: 'memory.read', arguments: { scope } })).content
      )
    ).toContain(input.text);
    expect(
      (
        await reader.client.callTool({
          name: 'memory.read',
          arguments: { scope: projectScope }
        })
      ).isError
    ).toBe(true);
    const projectWriter = await grant('Project writer', { read: false, write: true }, projectScope);
    expect(
      (
        await projectWriter.client.callTool({
          name: 'memory.write',
          arguments: { scope, ...input }
        })
      ).isError
    ).toBe(true);
    expect(
      (
        await projectWriter.client.callTool({
          name: 'memory.write',
          arguments: { scope: projectScope, ...input }
        })
      ).isError
    ).toBeFalsy();
    if (codex) {
      const real = await grant('Codex local', { read: true, write: false }, scope);
      await verifyCodexClient(codex, f.home, real.url, real.token, input.text, 'memory.read', {
        scope
      });
    }
    const rejected = await f.post(sharing, {
      key: 'keeco.memory',
      client: 'forged',
      tools: ['memory.read'],
      scopes: [{ kind: 'project', id: newEntityId(), read: true, write: false }]
    });
    expect(rejected.statusCode).toBe(403);
    expect(
      (
        await f.post('/api/v1/memory/document', {
          scope,
          memory: { text: 'private contents' },
          private: true,
          commandId: 'make-private',
          expectedRevision: 1
        })
      ).statusCode
    ).toBe(200);
    expect(
      (await reader.client.callTool({ name: 'memory.read', arguments: { scope } })).isError
    ).toBe(true);
    expect((await write({ ...input, commandId: 'overwrite', expectedRevision: 2 })).isError).toBe(
      true
    );
    for (const c of clients.splice(0)) await c.close();
    await f.restart();
    const response = await f.get(registry);
    const { calls } = response.json().local;
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          clientId: reader.id,
          client: 'Reader',
          tool: 'memory.read',
          outcome: 'denied'
        }),
        expect.objectContaining({
          clientId: writer.id,
          client: 'Writer',
          tool: 'memory.write',
          server: 'keeco.memory',
          scope: kind + '/' + id,
          outcome: 'succeeded',
          peer: '127.0.0.1'
        })
      ])
    );
    const attribution = calls.find(
      (c: { clientId: string; outcome: string }) =>
        c.clientId === reader.id && c.outcome === 'succeeded'
    );
    expect(attribution.reportedClient ?? attribution.lastHandshake).toBe('Reader 1');
    for (const secret of [reader.token, writer.token, input.text, 'private contents'])
      expect(response.body).not.toContain(secret);
    expect(
      (await f.post('/api/v1/plugin-mcp/clients/' + reader.id + '/revoke', {})).statusCode
    ).toBe(200);
    expect(
      (await fetch(reader.url, { headers: { authorization: 'Bearer ' + reader.token } })).status
    ).toBe(401);
    const controls = '/api/v1/runtime-plugins/controls';
    const control = (await f.get(controls))
      .json()
      .entries.find((e: { key: string }) => e.key === 'keeco.memory');
    const stopped = (
      await f.post(controls, {
        key: control.key,
        enabled: false,
        expectedRevision: control.revision,
        idempotencyKey: 'stop-sharing-test'
      })
    ).json();
    expect(
      (
        await f.post(controls, {
          key: control.key,
          enabled: true,
          expectedRevision: stopped.revision,
          idempotencyKey: 'start-sharing-test'
        })
      ).statusCode
    ).toBe(200);
    expect(
      (await fetch(writer.url, { headers: { authorization: 'Bearer ' + writer.token } })).status
    ).toBe(403);
    const scan = registry + '/framework';
    await writeFile(
      join(f.home, '.codex/config.toml'),
      '[mcp_servers."private-tool"]\nurl="https://user:secret@example.org/hidden/token?q=secret"\nhttp_headers={ Authorization="secret" }\n'
    );
    expect((await f.post(scan, { framework: 'codex' })).statusCode).toBe(400);
    const found = await f.post(scan, { framework: 'codex', consent: true });
    expect(found.json()).toEqual({
      found: true,
      peers: [
        {
          framework: 'codex',
          name: 'private-tool',
          transport: 'http',
          enabled: true,
          origin: 'https://example.org'
        }
      ]
    });
    expect((await f.get(registry)).body).not.toContain('private-tool');
  } finally {
    for (const c of clients) await c.close();
    await f.close();
  }
}, 120000);

it('installs each supported client format, retries the same grant, and authenticates both native HTTP and Desktop stdio', async () => {
  const f = await fixture();
  try {
    const configHome = join(f.home, '.codex');
    const service = '/api/v1/plugin-mcp/installations/keeco.memory';
    const summary = (await f.get(service + '?key=keeco.memory')).json();
    const { kind, id: scopeId } = summary.scopes.find(
      (scope: { kind: string }) => scope.kind === 'personal'
    );
    for (const framework of mcpFrameworks) {
      const name = mcpFrameworkNames[framework];
      const file = frameworkMcpConfigPath(f.home, configHome, framework);
      await mkdir(dirname(file), { recursive: true });
      const existing =
        framework === 'codex'
          ? '# existing user preference\n[features]\n'
          : framework === 'cursor'
            ? '{ // other tools\n "mcpServers": { "existing": {"command":"existing"}, },\n}\n'
            : '{"otherSetting":true}\n';
      await writeFile(file, existing);
      const creation = await f.post(service, {
        key: 'keeco.memory',
        client: name,
        tools: ['memory.read'],
        scopes: [{ kind, id: scopeId, read: true, write: false }]
      });
      expect(creation.statusCode).toBe(200);
      const { id, token, url } = creation.json();
      const path = '/api/v1/plugin-mcp/clients/' + id;
      expect((await f.post(path + '/install', {})).statusCode).toBe(400);
      expect(await readFile(file, 'utf8')).toBe(existing);
      for (const attempt of await Promise.all(
        [1, 2].map(() => f.post(path + '/install', { consent: true }))
      ))
        expect(attempt.json()).toEqual({ installed: true, framework });
      const written = await readFile(file, 'utf8');
      expect(
        written.includes(
          framework === 'codex'
            ? '# existing'
            : framework === 'cursor'
              ? '// other tools'
              : 'otherSetting'
        )
      ).toBe(true);
      expect(written.includes(token)).toBe(false);
      const parsed = parseFrameworkMcpConfig(framework, written);
      const alias = 'keeco-' + id;
      const section = parsed[
        framework === 'codex' ? 'mcp_servers' : framework === 'opencode' ? 'mcp' : 'mcpServers'
      ] as Record<
        string,
        {
          command: string;
          args: string[];
          env: Record<string, string>;
          url?: string;
          httpUrl?: string;
          http_headers: Record<string, string>;
          headers: Record<string, string>;
        }
      >;
      const entry = section[alias]!;
      const detected = await f.post('/api/v1/standard-plugins/mcp-registry/framework', {
        framework,
        consent: true
      });
      expect(detected.statusCode).toBe(200);
      expect(detected.json().peers).toContainEqual({
        name: alias,
        framework,
        enabled: true,
        ...(framework === 'claude-desktop'
          ? { transport: 'stdio' }
          : { transport: 'http', origin: new URL(url).origin })
      });
      if (framework === 'cursor') {
        const registryPath = '/api/v1/standard-plugins/mcp-registry';
        const inventory = (await f.get(registryPath)).json();
        expect(inventory.local.pluginClientNames.cursor).toContain(alias);
        const synced = await f.post(registryPath + '/framework', {
          framework,
          consent: true,
          sync: true
        });
        expect(synced.json()).toEqual({ count: 1 }); // The pre-existing independent connection.
        const refreshed = (await f.get(registryPath)).json();
        expect(refreshed.local.sources.map((source: { name: string }) => source.name)).toEqual([
          'existing'
        ]);
      }
      if (framework === 'copilot-cli') expect(entry).toMatchObject({ type: 'http', tools: ['*'] });
      if (framework === 'opencode') expect(entry).toMatchObject({ type: 'remote', oauth: false });
      if (codex && framework === 'codex') {
        const result = await promisify(execFile)(codex, ['mcp', 'get', alias, '--json'], {
          env: { PATH: process.env.PATH, HOME: f.home, CODEX_HOME: configHome },
          cwd: f.home
        });
        expect(JSON.parse(result.stdout).transport.url).toBe(url);
      }
      const client = new Client({ name, version: '1' });
      try {
        const transport =
          framework === 'claude-desktop'
            ? new StdioClientTransport({ command: entry.command, args: entry.args, env: entry.env })
            : new StreamableHTTPClientTransport(
                new URL(
                  (framework === 'gemini-cli' || framework === 'qwen-code'
                    ? entry.httpUrl
                    : entry.url)!
                ),
                {
                  requestInit: { headers: entry.http_headers ?? entry.headers }
                }
              );
        await client.connect(transport);
        expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['memory.read']);
      } finally {
        await client.close();
      }
      const refreshed = (await f.get(service + '?key=keeco.memory')).json();
      expect(refreshed.clients).toContainEqual(
        expect.objectContaining({ id, installedAt: expect.any(String), lastHandshake: name + ' 1' })
      );
      if (framework === 'cursor') {
        const edited = written.replace(url, 'http://127.0.0.1:1234/unrelated');
        await writeFile(file, edited);
        expect((await f.post(path + '/install', { consent: true })).statusCode).toBe(409);
        expect((await readFile(file, 'utf8')) === edited).toBe(true);
      }
      const installedToken =
        framework === 'claude-desktop'
          ? entry.env.KEECO_MCP_TOKEN
          : (entry.http_headers ?? entry.headers).Authorization?.slice(7);
      expect((await f.post(path + '/revoke', {})).statusCode).toBe(200);
      for (const bearer of [token, installedToken])
        expect((await fetch(url, { headers: { Authorization: 'Bearer ' + bearer } })).status).toBe(
          401
        );
      expect((await f.post(path + '/install', { consent: true })).statusCode).toBe(403);
    }
  } finally {
    await f.close();
  }
}, 90000);
