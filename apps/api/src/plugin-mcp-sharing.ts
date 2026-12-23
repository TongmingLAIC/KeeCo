import type { SharedPluginTool } from '@keeco/plugins/composition/bindings/personal.shared';
export type { SharedPluginTool } from '@keeco/plugins/composition/bindings/personal.shared';
import type { AuthorizationRequest, PluginComponentBinding, Principal } from '@keeco/contracts';
import {
  mcpFrameworkForClient,
  memoryScopeRefSchema,
  type McpClientCall,
  type McpFramework
} from '@keeco/contracts';
import type { AuthorizationPortService, ResourceEvaluator } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { IntegrationFailure } from '@keeco/plugins/composition/libraries/skills/snapshots';
import { createMcpHttpHandler, createMcpToolServer } from '@keeco/protocol-mcp/sdk';
import type { SqliteDatabase } from '@keeco/storage';
import Fastify, { type FastifyInstance } from 'fastify';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { installFrameworkMcp } from './framework-mcp-install.js';
import type { LocalPluginAuthority } from './local-plugin-authority.js';
import {
  memoryGrantScope,
  type MemoryBinding,
  type MemoryGrantScope,
  type sharedMemoryMcp
} from './shared-memory-mcp.js';

type Owner = { ownerId: string; deviceId: string; tenantId: string; userId: string };
type OwnerPrincipal = Extract<Principal, { kind: 'local-owner' }>;
export interface SharedPlugin {
  key: string;
  authority: LocalPluginAuthority;
  tools: SharedPluginTool[];
}
const actor = (owner: Owner) => ({
  tenantId: owner.tenantId,
  subjectId: owner.userId,
  subjectKind: 'user' as const
});
const clientInfo = z.object({
  name: z.string().trim().min(1).max(160),
  version: z.string().max(64)
});
const hash = (secret: string) => createHash('sha256').update(secret).digest();
const deniedMessage = '此连接或插件授权已失效，请在插件设置中重新授权。';
const deny = () =>
  Object.assign(new Error(deniedMessage), {
    statusCode: 403,
    applicationPublicMessage: deniedMessage
  });
const root = '/api/v1/plugin-mcp';
const endpoint = '/mcp/plugins/';
const params = z.object({ id: z.uuid() });
type Binding = PluginComponentBinding | MemoryBinding;
interface Share {
  id: string;
  owner: string;
  device: string;
  installation: string;
  client: string;
  binding: string;
  tools: string;
  digest: string;
  install_digest: string | null;
  installed_at: string | null;
  revoked: number;
  scopes: string;
  last_handshake: string | null;
}

function matchesCredential(grant: Share, token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const digest = hash(token);
  return [grant.digest, grant.install_digest].some(
    (saved) => saved && timingSafeEqual(digest, Buffer.from(saved, 'hex'))
  );
}

export async function registerPluginMcpSharing(
  app: FastifyInstance,
  options: {
    db: SqliteDatabase;
    frameworkHome: string;
    codexProfile: string;
    current(): Promise<Owner | null>;
    principal(owner: Owner): Promise<OwnerPrincipal>;
    authorization: AuthorizationPortService;
    plugins: SharedPlugin[];
    memory?: ReturnType<typeof sharedMemoryMcp>;
  }
) {
  const { db } = options;
  const { memory } = options;
  const serviceParams = z.object({
    id: memory ? z.union([z.uuid(), z.literal(memory.key)]) : z.uuid()
  });
  await db.migrate('external-plugin-mcp', 1, [
    {
      sql: `CREATE TABLE plugin_mcp_clients(
    id TEXT PRIMARY KEY,owner TEXT NOT NULL,device TEXT NOT NULL, installation TEXT NOT NULL, client TEXT NOT NULL,
    binding TEXT NOT NULL, tools TEXT NOT NULL, digest TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)`
    },
    {
      sql: 'CREATE INDEX plugin_mcp_clients_owner ON plugin_mcp_clients(owner,installation,revoked)'
    }
  ]);
  await db.migrate('plugin-mcp-provenance', 1, [
    { sql: "ALTER TABLE plugin_mcp_clients ADD COLUMN scopes TEXT NOT NULL DEFAULT '[]'" },
    {
      sql: `CREATE TABLE plugin_mcp_activity(id TEXT PRIMARY KEY,client_id TEXT NOT NULL REFERENCES plugin_mcp_clients(id),
      reported_client TEXT,peer TEXT NOT NULL, server TEXT NOT NULL,tool TEXT NOT NULL,scope TEXT,outcome TEXT NOT NULL,at TEXT NOT NULL)`
    },
    { sql: 'CREATE INDEX plugin_mcp_activity_client ON plugin_mcp_activity(client_id,id)' }
  ]);
  await db.migrate('plugin-mcp-client-handshake', 1, [
    { sql: 'ALTER TABLE plugin_mcp_clients ADD COLUMN last_handshake TEXT' },
    { sql: 'ALTER TABLE plugin_mcp_activity ADD COLUMN last_handshake TEXT' }
  ]);
  await db.migrate('plugin-mcp-framework-install', 1, [
    { sql: 'ALTER TABLE plugin_mcp_clients ADD COLUMN install_digest TEXT' },
    { sql: 'ALTER TABLE plugin_mcp_clients ADD COLUMN installed_at TEXT' }
  ]);
  const row = async (id: string) =>
    (await db.query('SELECT * FROM plugin_mcp_clients WHERE id=? AND revoked=0', [id]))
      .rows[0] as unknown as Share | undefined;
  // Desktop UI ports may change on every boot. Keep a dedicated loopback port for client configs.
  await db.migrate('plugin-mcp-listener', 1, [
    {
      sql: 'CREATE TABLE plugin_mcp_listener (singleton INTEGER PRIMARY KEY CHECK(singleton=1), port INTEGER NOT NULL)'
    }
  ]);
  let listener: FastifyInstance | undefined;
  let origin = '';
  let closed = false;
  let startupError = '';
  const endpointFor = (id: string) => new URL(endpoint + id, origin).href;
  const ensureListener = () =>
    db.coordinate('plugin-mcp-listener', async () => {
      if (closed) throw new Error('host_closed');
      if (listener) return;
      const previous = (await db.query('SELECT port FROM plugin_mcp_listener WHERE singleton=1'))
        .rows[0];
      const server = Fastify({
        logger: false,
        bodyLimit: 512 * 1024,
        forceCloseConnections: true,
        requestTimeout: 15000
      });
      registerEndpoint(server);
      try {
        await server.listen({ host: '127.0.0.1', port: previous ? Number(previous.port) : 0 });
        const address = server.server.address();
        if (!address || typeof address === 'string') throw new Error('listener_unavailable');
        await db.query('INSERT OR IGNORE INTO plugin_mcp_listener(singleton,port) VALUES(1,?)', [
          address.port
        ]);
        origin = 'http://127.0.0.1:' + address.port;
        listener = server;
        startupError = '';
      } catch {
        await server.close();
        startupError = '本机 MCP 端口不可用，请释放端口后重试。';
        throw Object.assign(new Error(startupError), {
          statusCode: 503,
          applicationPublicMessage: startupError
        });
      }
    });
  const ownerFor = async (id: string | undefined) => {
    const owner = await options.current();
    if (!owner || owner.ownerId !== id) throw deny();
    return owner;
  };
  const resolve = async (owner: Owner, key: string, id: string) => {
    if (key === memory?.key) {
      const binding = await memory.resolve(id, owner.ownerId);
      if (!binding) return null;
      return {
        binding: binding as Binding,
        tools: memory.tools,
        commit: <T>(work: () => Promise<T>) => memory.withCommit(owner.ownerId, binding, work)
      };
    }
    const plugin = options.plugins.find((p) => p.key === key);
    const binding = await plugin?.authority.resolve(actor(owner), id);
    if (!binding || !plugin) return null;
    return {
      binding: binding as Binding,
      tools: plugin.tools,
      commit: <T>(work: () => Promise<T>) =>
        plugin.authority.withCommit(actor(owner), binding, work)
    };
  };
  const current = async (grant: Share) => {
    const owner = await ownerFor(grant.owner);
    if (owner.deviceId !== grant.device) throw deny();
    const saved = JSON.parse(grant.binding) as Binding;
    const active = await resolve(owner, saved.packageKey, grant.installation);
    if (!active || !isDeepStrictEqual(saved, active.binding)) throw deny();
    return { owner, ...active };
  };
  const evaluator: ResourceEvaluator = {
    authority: 'device',
    async evaluate(req: AuthorizationRequest) {
      const p = req.principal;
      if (
        p.kind === 'service' &&
        req.resource.id === p.serviceAccountId &&
        p.proof.credentialId === p.serviceAccountId
      ) {
        const grant = await row(p.serviceAccountId);
        if (
          grant &&
          req.action === 'plugin.mcp.invoke' &&
          JSON.parse(grant.tools).includes(req.context?.operation)
        ) {
          const { owner, binding } = await current(grant);
          if (
            ('scopeKey' in binding
              ? String(binding.revision) === req.context?.operationVersion
              : isDeepStrictEqual(binding, req.context?.pluginComponent)) &&
            owner.userId === p.scope.userId &&
            owner.tenantId === p.scope.tenantId &&
            isDeepStrictEqual(req.resource.scope, p.scope)
          )
            return {
              effect: 'allow',
              decisionId: newEntityId(),
              policyVersion: 'plugin-mcp-client-v1',
              expiresAt: null,
              obligations: [{ kind: 'audit' }]
            };
        }
      }
      return { effect: 'deny', decisionId: newEntityId(), reason: 'plugin_mcp_grant_invalid' };
    }
  };
  const unregister = options.authorization.evaluator('plugin-mcp-client', evaluator);
  app.addHook('onClose', async () => {
    closed = true;
    unregister();
    await db.coordinate('plugin-mcp-listener', async () => {
      await listener?.close();
    });
  });
  app.get(root + '/installations/:id', async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    const owner = await ownerFor(req.localActor?.ownerId);
    const id = serviceParams.parse(req.params).id;
    const { key } = z.strictObject({ key: z.string().max(214) }).parse(req.query);
    const active = await resolve(owner, key, id).catch(() => null);
    const grants = (
      await db.query(
        'SELECT id,client,tools,binding,scopes,installed_at,last_handshake FROM plugin_mcp_clients WHERE owner=? AND device=? AND installation=? AND revoked=0 ORDER BY id',
        [owner.ownerId, owner.deviceId, id]
      )
    ).rows;
    if (active && grants.length && !listener) await ensureListener().catch(() => {});
    return {
      listenerError: startupError,
      tools: active?.tools.map((t) => ({ name: t.name, title: t.title })) ?? [],
      ...(active && key === memory?.key
        ? { scopes: await memory.scopes(await options.principal(owner)) }
        : {}),
      clients: grants.map((g) => ({
        id: g.id,
        client: g.client,
        ...(g.installed_at ? { installedAt: g.installed_at, lastHandshake: g.last_handshake } : {}),
        ...(key === memory?.key ? { scopes: JSON.parse(String(g.scopes)) } : {}),
        active: isDeepStrictEqual(active?.binding, JSON.parse(String(g.binding))),
        tools: JSON.parse(String(g.tools)),
        url: listener ? endpointFor(String(g.id)) : null
      }))
    };
  });
  app.post(root + '/installations/:id', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const owner = await ownerFor(req.localActor?.ownerId);
    const input = z
      .strictObject({
        key: z.string().max(214),
        client: z.string().trim().min(1).max(80),
        tools: z.array(z.string().max(128)).min(1).max(64),
        scopes: z.array(memoryGrantScope).min(1).max(128).optional()
      })
      .safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: { message: '请选择客户端和工具。' } });
    const { key, client, tools } = input.data;
    const active = await resolve(owner, key, serviceParams.parse(req.params).id);
    if (!active || tools.some((t) => !active.tools.some((tool) => tool.name === t))) throw deny();
    const scopes = input.data.scopes ?? [];
    if (key === memory?.key) {
      const available = await memory.scopes(await options.principal(owner));
      if (
        !scopes.length ||
        scopes.some(
          (s) =>
            !available.some((a) => a.kind === s.kind && a.id === s.id && (!s.write || a.writable))
        ) ||
        tools.includes('memory.read') !== scopes.some((s) => s.read) ||
        tools.includes('memory.write') !== scopes.some((s) => s.write)
      )
        throw deny();
    } else if (scopes.length) throw deny();
    return db.coordinate('plugin-mcp-publication', async () => {
      const { binding } = active;
      await ensureListener();
      const id = newEntityId(),
        token = randomBytes(32).toString('base64url');
      await active.commit(() =>
        db.query(
          'INSERT INTO plugin_mcp_clients(id,owner,device,installation,client,binding,tools,digest,scopes) VALUES(?,?,?,?,?,?,?,?,?)',
          [
            id,
            owner.ownerId,
            owner.deviceId,
            binding.installationId,
            client,
            JSON.stringify(binding),
            JSON.stringify([...new Set(tools)]),
            hash(token).toString('hex'),
            JSON.stringify(scopes)
          ]
        )
      );
      return { id, url: endpointFor(id), token };
    });
  });
  app.post(root + '/clients/:id/install', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const owner = await ownerFor(req.localActor?.ownerId);
    const id = params.parse(req.params).id;
    const request = z.strictObject({ consent: z.literal(true) }).safeParse(req.body);
    if (!request.success)
      return reply.code(400).send({ error: { message: '请确认添加到所选客户端。' } });
    return db.coordinate('plugin-mcp-install', async () => {
      const grant = await row(id);
      if (!grant || grant.owner !== owner.ownerId || grant.device !== owner.deviceId) throw deny();
      await current(grant);
      const framework = mcpFrameworkForClient(grant.client);
      if (!framework) return reply.code(422).send({ error: { message: '此客户端需要手动配置。' } });
      await ensureListener();
      try {
        await installFrameworkMcp(options.frameworkHome, options.codexProfile, framework, {
          id,
          url: endpointFor(id),
          matches: (token) => matchesCredential(grant, token),
          reserve: async (token) => {
            await db.query(
              'UPDATE plugin_mcp_clients SET install_digest=? WHERE id=? AND revoked=0',
              [hash(token).toString('hex'), id]
            );
          }
        });
      } catch (e) {
        const message =
          e instanceof IntegrationFailure
            ? e.message
            : '无法写入客户端配置，请检查文件权限后重试。';
        return reply.code(409).send({ error: { message } });
      }
      await db.query(
        'UPDATE plugin_mcp_clients SET installed_at=COALESCE(installed_at,?) WHERE id=? AND revoked=0',
        [new Date().toISOString(), id]
      );
      return { installed: true, framework };
    });
  });
  app.post(root + '/clients/:id/revoke', async (req) => {
    const owner = await ownerFor(req.localActor?.ownerId);
    await db.coordinate('plugin-mcp-install', () =>
      db.query('UPDATE plugin_mcp_clients SET revoked=1 WHERE id=? AND owner=? AND device=?', [
        params.parse(req.params).id,
        owner.ownerId,
        owner.deviceId
      ])
    );
    return { revoked: true };
  });
  function registerEndpoint(serverApp: FastifyInstance) {
    serverApp.route({
      method: ['POST', 'GET', 'DELETE'],
      url: endpoint + ':id',
      bodyLimit: 512 * 1024,
      handler: async (req, reply) => {
        reply.header('cache-control', 'no-store');
        if (
          !origin ||
          req.headers.origin ||
          req.headers.cookie ||
          req.headers.host !== new URL(origin).host
        )
          return reply.code(403).send();
        const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '');
        const parsed = params.safeParse(req.params);
        const grant = match && parsed.success ? await row(parsed.data.id) : null;
        if (!grant || !match || !matchesCredential(grant, match[1]!)) return reply.code(401).send();
        let checked;
        try {
          checked = await current(grant);
        } catch {
          return reply.code(403).send();
        }
        const handshake = z
          .object({ method: z.literal('initialize'), params: z.object({ clientInfo }) })
          .safeParse(req.body);
        if (handshake.success) {
          const info = handshake.data.params.clientInfo;
          await db.query(
            'UPDATE plugin_mcp_clients SET last_handshake=? WHERE id=? AND revoked=0',
            [info.name + ' ' + info.version, grant.id]
          );
        }
        const { owner, binding } = checked;
        const allowedScopes: MemoryGrantScope[] = JSON.parse(grant.scopes);
        const wire = z
          .object({
            method: z.literal('tools/call'),
            params: z.object({
              name: z.string().max(128),
              _meta: z.record(z.string(), z.unknown()).optional(),
              arguments: z.unknown().optional()
            })
          })
          .safeParse(req.body);
        const requestedScope =
          wire.success && binding.packageKey === memory?.key
            ? z.object({ scope: memoryScopeRefSchema }).safeParse(wire.data.params.arguments)
            : null;
        const callId = newEntityId();
        let outcome: McpClientCall['outcome'] = 'denied';
        if (wire.success) {
          const reported = clientInfo.safeParse(
            wire.data.params._meta?.['io.modelcontextprotocol/clientInfo']
          );
          await db.query(
            'INSERT INTO plugin_mcp_activity(id,client_id,reported_client,peer,server,tool,scope,outcome,at,last_handshake) VALUES(?,?,?,?,?,?,?,?,?,?)',
            [
              callId,
              grant.id,
              reported.success ? reported.data.name + ' ' + reported.data.version : null,
              req.ip,
              binding.packageKey,
              checked.tools.some((t) => t.name === wire.data.params.name)
                ? wire.data.params.name
                : 'unknown',
              requestedScope?.success &&
              allowedScopes.some(
                (s) =>
                  s.kind === requestedScope.data.scope.kind && s.id === requestedScope.data.scope.id
              )
                ? requestedScope.data.scope.kind + '/' + requestedScope.data.scope.id
                : null,
              'started',
              new Date().toISOString(),
              grant.last_handshake
            ]
          );
        }
        const tools = checked.tools.filter((t) =>
          (JSON.parse(grant.tools) as string[]).includes(t.name)
        );
        const handler = createMcpHttpHandler(
          () => {
            const server = createMcpToolServer({
              name: binding.packageKey === memory?.key ? memory.serverName : 'keeco-plugin',
              version: 'scopeKey' in binding ? binding.version : '1.0.0'
            });
            for (const tool of tools)
              server.registerTool(
                tool.name,
                {
                  title: tool.title,
                  description:
                    tool.description +
                    (binding.packageKey === memory?.key
                      ? ' Authorized scopes: ' +
                        JSON.stringify(
                          allowedScopes
                            .filter((s) => (tool.readOnly ? s.read : s.write))
                            .map(({ kind, id }) => ({ kind, id }))
                        )
                      : ''),
                  inputSchema: tool.schema,
                  annotations: { readOnlyHint: tool.readOnly }
                },
                async (args, ctx) => {
                  if (binding.packageKey === memory?.key) {
                    const target = memoryScopeRefSchema.safeParse(args.scope);
                    if (
                      !target.success ||
                      !allowedScopes.some(
                        (s) =>
                          s.kind === target.data.kind &&
                          s.id === target.data.id &&
                          (tool.readOnly ? s.read : s.write)
                      )
                    )
                      throw deny();
                  }
                  const scope = { tenantId: owner.tenantId, userId: owner.userId };
                  const decision = await options.authorization.authorize({
                    principal: {
                      kind: 'service',
                      serviceAccountId: grant.id,
                      proof: { kind: 'service', credentialId: grant.id },
                      scope
                    },
                    resource: { type: 'plugin-mcp-client', id: grant.id, scope },
                    action: 'plugin.mcp.invoke',
                    context: {
                      operation: tool.name,
                      callId,
                      ...('scopeKey' in binding
                        ? { operationVersion: String(binding.revision) }
                        : { pluginComponent: binding })
                    }
                  });
                  if (decision.effect !== 'allow') throw deny();
                  const guard = {
                    sql: 'SELECT 1 FROM plugin_mcp_clients WHERE id=? AND owner=? AND revoked=0',
                    params: [grant.id, owner.ownerId],
                    expectRows: 1,
                    beforeCommit: true as const,
                    repeatableRead: true as const
                  };
                  try {
                    outcome = 'failed';
                    const result = await db.withCommitGuard([guard], () =>
                      checked.commit(async () => {
                        ctx.signal.throwIfAborted();
                        const value = await tool.call(
                          await options.principal(owner),
                          args,
                          grant.id
                        );
                        await db.query('SELECT 1');
                        return value;
                      })
                    );
                    outcome = 'succeeded';
                    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
                  } catch (cause) {
                    if (
                      cause instanceof Error &&
                      ['memory_not_shareable', 'memory_denied'].includes(cause.message)
                    )
                      outcome = 'denied';
                    return {
                      isError: true,
                      content: [
                        {
                          type: 'text' as const,
                          text: '插件拒绝了调用，请检查工具权限和授权状态。'
                        }
                      ]
                    };
                  }
                }
              );
            return server;
          },
          { maxSubscriptions: 0 }
        );
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers))
          if (
            typeof value === 'string' &&
            !['authorization', 'cookie', 'content-length'].includes(key)
          )
            headers.set(key, value);
        try {
          const response = await handler.fetch(
            new Request(endpointFor(grant.id), {
              method: req.method,
              headers,
              ...(req.method === 'POST' ? { body: JSON.stringify(req.body) } : {})
            })
          );
          reply.code(response.status);
          for (const [key, value] of response.headers) reply.header(key, value);
          return reply.send(response.body ? Buffer.from(await response.arrayBuffer()) : undefined);
        } finally {
          await handler.close();
          if (wire.success)
            await db.query('UPDATE plugin_mcp_activity SET outcome=? WHERE id=?', [
              outcome,
              callId
            ]);
        }
      }
    });
  }
  const otherGrants = async () => {
    const keys = options.plugins.map((plugin) => plugin.key);
    if (!keys.length) return false;
    return (
      (
        await db.query(
          "SELECT 1 FROM plugin_mcp_clients WHERE revoked=0 AND json_extract(binding,'$.packageKey') IN (" +
            keys.map(() => '?').join(',') +
            ') LIMIT 1',
          keys
        )
      ).rows.length > 0
    );
  };
  if (await otherGrants()) await ensureListener().catch(() => {});
  const recentCalls = async (ownerId: string): Promise<McpClientCall[]> => {
    const owner = await ownerFor(ownerId);
    const result = await db.query(
      `SELECT a.id,c.id AS clientId,c.client,a.reported_client AS reportedClient,a.last_handshake AS lastHandshake,a.peer,a.server,a.tool,a.scope,a.outcome,a.at
      FROM plugin_mcp_activity a JOIN plugin_mcp_clients c ON a.client_id=c.id
      WHERE c.owner=? AND c.device=? ORDER BY a.id DESC LIMIT 100`,
      [owner.ownerId, owner.deviceId]
    );
    return result.rows as unknown as McpClientCall[];
  };
  return {
    recentCalls,
    async clientConfigNames(ownerId: string) {
      const owner = await ownerFor(ownerId);
      const { rows } = await db.query(
        'SELECT id,client FROM plugin_mcp_clients WHERE owner=? AND device=? AND installed_at IS NOT NULL',
        [owner.ownerId, owner.deviceId]
      );
      const names: Partial<Record<McpFramework, string[]>> = {};
      for (const row of rows) {
        const framework = mcpFrameworkForClient(String(row.client));
        if (framework) (names[framework] ??= []).push('keeco-' + row.id);
      }
      return names;
    },
    start: ensureListener,
    async restoreMemoryGrants() {
      if (!memory) return;
      if (
        (
          await db.query(
            'SELECT 1 FROM plugin_mcp_clients WHERE installation=? AND revoked=0 LIMIT 1',
            [memory.key]
          )
        ).rows.length
      )
        await ensureListener();
    },
    releaseMemoryListener: () =>
      db.coordinate('plugin-mcp-publication', () =>
        db.coordinate('plugin-mcp-listener', async () => {
          if (!listener || (await otherGrants())) return;
          const old = listener;
          listener = undefined;
          origin = '';
          await old.close();
        })
      ),
    status: () => ({
      listening: !closed && !!listener?.server.listening,
      failed: !!startupError,
      ...(listener?.server.listening ? { origin } : {})
    })
  };
}
