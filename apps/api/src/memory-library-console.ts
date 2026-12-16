import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RouteError } from '@keeco/contracts/host-route';
import { StandardPluginError, type StandardActor } from '@keeco/plugin-platform';
import { digest, McpBoundaryError } from '@keeco/protocol-mcp';
import {
  ownedMemoryLibraryComponent,
  authorizeLibraryTools,
  withLibraryOperation,
  type LibraryCall,
  type LibrarySource
} from './memory-library-tools.js';
import { fetchConsoleGraph, memoryConsoleGraphEndpoint } from './memory-library-console-graph.js';
import type { MemoryConsoleBinding } from './memory-library-console-store.js';
import type { StandardMcpSession } from './standard-mcp-session.js';

type McpGrant = Awaited<ReturnType<typeof authorizeLibraryTools>>['mcp'];
export type ResolveConsoleAccount = (
  request: FastifyRequest,
  actor: StandardActor
) => Promise<string | null>;
const graphOperations = [
  'operation_begin',
  'graph_schema',
  'graph_search_entities',
  'graph_neighbors',
  'operation_close'
];
const updateSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('authorize'),
    revision: z.string().length(64),
    expectedId: z.string().nullable(),
    profile: z.string().min(1).max(512),
    endpoint: z.string().max(8192),
    token: z
      .string()
      .min(1)
      .max(8192)
      .regex(/^[\x21-\x7e]+$/)
  }),
  z.strictObject({ action: z.literal('revoke'), expectedId: z.string().min(1).max(128) })
]);
const unavailable = () =>
  new RouteError(409, 'console_graph_unavailable', 'The upstream graph cannot be read.');
const changed = () =>
  new RouteError(409, 'console_grant_changed', 'The console graph authorization has changed.');

interface GraphScope {
  session: StandardMcpSession;
  actor: StandardActor;
  installationId: string;
  source: LibrarySource;
  accountId: string;
}

async function targetFor(scope: GraphScope, mcp: McpGrant, profile: unknown) {
  const { session, actor, installationId, source, accountId } = scope;
  if (typeof profile !== 'string' || !mcp.approvalDigest) return null;
  const pin = await session.store.transact(actor.tenantId, ({ approvals }) => {
    const row = approvals.find(
      (a) =>
        a.id === mcp.approvalId &&
        a.status === 'approved' &&
        a.tenantId === actor.tenantId &&
        a.installationId === installationId &&
        a.componentId === mcp.componentId &&
        a.principal.tenantId === actor.tenantId &&
        a.principal.workspaceId === session.workspaceId &&
        a.principal.subjectKind === 'user' &&
        a.principal.subjectId === actor.subjectId &&
        a.packageDigest === mcp.packageDigest &&
        'sha256:' + digest([a.id, a.revision]) === mcp.approvalDigest
    );
    if (!row || row.transport?.kind === 'stdio' || !row.addresses.length) return null;
    return {
      url: row.url,
      addresses: [...row.addresses],
      allowPrivateNetwork: row.allowPrivateNetwork,
      approvalId: row.id,
      approvalRevision: row.revision
    };
  });
  if (!pin) return null;
  let endpoint: string;
  try {
    endpoint = memoryConsoleGraphEndpoint(pin.url, profile);
  } catch {
    return null;
  }
  const binding: MemoryConsoleBinding = {
    tenantId: actor.tenantId,
    userId: actor.subjectId,
    accountId,
    workspaceId: session.workspaceId,
    installationId,
    source,
    controlVersion: mcp.controlVersion,
    componentId: mcp.componentId,
    packageDigest: mcp.packageDigest,
    approvalId: pin.approvalId,
    approvalRevision: pin.approvalRevision,
    approvalDigest: mcp.approvalDigest
  };
  return {
    binding,
    endpoint,
    profile,
    addresses: pin.addresses,
    allowPrivateNetwork: pin.allowPrivateNetwork
  };
}
type Target = NonNullable<Awaited<ReturnType<typeof targetFor>>>;

function matches(
  target: Target,
  grant: {
    workspace: string;
    url: string;
    addresses: string[];
    allowPrivateNetwork: boolean;
  } | null
) {
  return (
    grant &&
    grant.workspace === target.profile &&
    grant.url === target.endpoint &&
    grant.allowPrivateNetwork === target.allowPrivateNetwork &&
    digest(grant.addresses) === digest(target.addresses)
  );
}

function assertTarget(current: Target | null, expected: Target) {
  if (!current || digest(current) !== digest(expected)) throw changed();
}

async function liveTarget(scope: GraphScope) {
  const { session, actor, installationId, source } = scope;
  const { call, mcp, operations } = await authorizeLibraryTools(
    session,
    actor,
    installationId,
    source,
    graphOperations,
    ['graph_overview']
  );
  if (operations.includes('graph_overview')) return null;
  return withLibraryOperation(call, 'read', async (invoke, profile) => {
    await invoke('graph_schema', {});
    return targetFor(scope, mcp, profile);
  });
}

async function revalidate(
  scope: GraphScope,
  target: Target,
  revision: number,
  currentAccount: () => Promise<string | null>
) {
  assertTarget(await liveTarget(scope), target);
  if (
    (await currentAccount()) !== scope.accountId ||
    (await scope.session.memoryConsole?.status(target.binding))?.revision !== revision
  )
    throw changed();
}

export async function consoleGraphRead(
  scope: GraphScope,
  mcp: McpGrant,
  profile: unknown,
  invoke: LibraryCall,
  currentAccount: () => Promise<string | null>
) {
  const store = scope.session.memoryConsole;
  if (!store) return null;
  const target = await targetFor(scope, mcp, profile);
  if (!target) return null;
  const state = await store.status(target.binding);
  if (!matches(target, state.grant)) {
    return { available: true as const };
  }
  const check = () => revalidate(scope, target, state.revision, currentAccount);
  const result = await fetchConsoleGraph(target, async () => {
    // Check the graph capability inside the active MCP operation before releasing its separate console credential.
    await invoke('graph_schema', {});
    assertTarget(await targetFor(scope, mcp, profile), target);
    if ((await currentAccount()) !== scope.accountId) throw changed();
    const current = await store.read(target.binding, state.revision);
    if (current.revision !== state.revision || !current.grant) throw changed();
    return current.grant.bearer;
  });
  return { result, check };
}

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof RouteError)
    return reply.code(error.status).send({ error: { code: error.code } });
  if (error instanceof StandardPluginError && ['not_found', 'unauthorized'].includes(error.code))
    return reply.code(404).send({ error: { code: 'library_not_found' } });
  const code =
    error instanceof McpBoundaryError && error.code === 'console_grant_changed'
      ? error.code
      : 'console_graph_unavailable';
  return reply.code(409).send({ error: { code } });
}

export function registerMemoryConsole(
  app: FastifyInstance,
  session: StandardMcpSession,
  resolveActor: (request: FastifyRequest) => StandardActor | null | Promise<StandardActor | null>,
  source: LibrarySource,
  resolveAccount?: ResolveConsoleAccount
) {
  const path = '/api/v1/standard-plugins/mcp-registrations/:id/console-graph';
  app.route<{ Params: { id: string } }>({
    method: ['GET', 'POST'],
    url: path,
    bodyLimit: 16384,
    async handler(request, reply) {
      reply.header('Cache-Control', 'private, no-store');
      try {
        const actor = await resolveActor(request);
        if (!actor) return reply.code(401).send({ error: { code: 'unauthenticated' } });
        const id = request.params.id;
        const snapshot = await session.service.inspect(actor, id);
        if (!ownedMemoryLibraryComponent(actor, snapshot))
          throw new StandardPluginError('not_found', 'Unknown library');
        const currentAccount = () => resolveAccount?.(request, actor) ?? Promise.resolve(null);
        const accountId = await currentAccount();
        const store = session.memoryConsole;
        const statusRequest = request.method === 'GET';
        if (!accountId || !store) {
          if (statusRequest) return { target: null, grant: null };
          throw unavailable();
        }
        const input = statusRequest ? null : updateSchema.safeParse(request.body);
        if (input && !input.success)
          return reply.code(400).send({ error: { code: 'invalid_request' } });
        const scope = { session, actor, installationId: id, source, accountId };
        const owner = {
          userId: actor.subjectId,
          tenantId: actor.tenantId,
          accountId,
          workspaceId: session.workspaceId,
          installationId: id,
          source
        };
        const stored = await store.ownerStatus(owner);
        const grantId = stored.grant ? digest([owner, stored.revision]) : null;
        const update = input?.data;
        if (update && update.expectedId !== grantId) throw changed();
        if (update?.action === 'revoke') {
          await store.revoke(owner, stored.revision);
          return { ok: true };
        }
        const target = await liveTarget(scope).catch((error) => {
          if (!statusRequest) throw error;
          // The installer can still revoke the stored grant while its MCP service is offline.
          return null;
        });
        const state = target ? await store.status(target.binding) : null;
        if (state && stored.revision !== state.revision) throw changed();
        const revision = target && digest([target, stored.revision]);
        if (!update)
          return {
            target:
              target && revision
                ? { endpoint: target.endpoint, profile: target.profile, revision }
                : null,
            grant:
              stored.grant && grantId
                ? {
                    id: grantId,
                    profile: stored.grant.workspace,
                    endpoint: stored.grant.url,
                    active: !!(target && state && matches(target, state.grant))
                  }
                : null
          };
        if (!target || !state) throw unavailable();
        if (
          update.profile !== target.profile ||
          update.endpoint !== target.endpoint ||
          update.revision !== revision
        )
          throw changed();
        const check = () => revalidate(scope, target, state.revision, currentAccount);
        await fetchConsoleGraph(target, async () => {
          await check();
          return update.token;
        });
        await check();
        await store.save(target.binding, state.revision, {
          url: target.endpoint,
          workspace: target.profile,
          addresses: target.addresses,
          allowPrivateNetwork: target.allowPrivateNetwork,
          bearer: update.token
        });
        return { ok: true };
      } catch (error) {
        return fail(reply, error);
      }
    }
  });
}
