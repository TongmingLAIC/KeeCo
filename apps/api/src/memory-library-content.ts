import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { RouteError } from '@keeco/contracts/host-route';
import {
  consoleGraphRead,
  registerMemoryConsole,
  type ResolveConsoleAccount
} from './memory-library-console.js';
import { ownedMemoryLibraryComponent } from '@keeco/plugins/memory/host/library-registration';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authorizeLibraryTools, withLibraryOperation } from './memory-library-tools.js';
import type { ReserveExperienceId } from './memory-library-experience-ids.js';
import { profileDocumentSource } from './memory-library-document-sources.js';
import { registerLibraryExperiences } from './memory-library-experiences.js';
import { readLibraryGraph, readLibraryNeighbors } from './memory-library-graph.js';
import { StandardPluginError, type StandardActor } from '@keeco/plugin-platform';
import { experienceOperations } from '@keeco/plugins/memory/experience-workflow';
import {
  isLinkeeMemRegistration,
  linkeeMemConnection,
  memoryManagement,
  type LibraryAccess,
  type LibrarySection
} from '@keeco/plugins/memory/public';
import {
  libraryMemoryPageSize,
  libraryReadSchema,
  projectLibraryContent,
  projectLibraryPassages,
  type LibraryContent,
  type LibraryRead
} from '@keeco/plugins/memory/library-content';
import { McpBoundaryError } from '@keeco/protocol-mcp';
import type { StandardMcpSession } from './standard-mcp-session.js';

const commands = {
  graph: 'graph_schema',
  entities: 'graph_search_entities',
  neighbors: 'graph_neighbors',
  memories: 'memory_recall',
  documents: 'kb_list_documents',
  documentIndex: 'kb_count',
  evolutionStatus: 'dream_status',
  document: 'raw_file_read',
  passages: 'kb_search'
} as const;

export function libraryAccess(tools: ReadonlySet<string>): LibraryAccess {
  const scoped = (...commands: string[]) =>
    ['operation_begin', 'operation_close', ...commands].every((name) => tools.has(name));
  const sections: LibrarySection[] = [];
  if (scoped(commands.graph, commands.entities, commands.neighbors)) sections.push('graph');
  if (tools.has(commands.memories)) sections.push('memories');
  const searchDocuments = scoped(commands.documents, commands.passages);
  const readDocuments = scoped(commands.documents, commands.document);
  if (searchDocuments || readDocuments) sections.push('passages');
  if (scoped(...experienceOperations.list)) sections.push('experiences');
  if (scoped(...experienceOperations.skills, ...experienceOperations.skill))
    sections.push('skills');
  return {
    sections,
    ...(tools.has('memory_list') && tools.has(commands.memories)
      ? { listMemories: true as const }
      : {}),
    ...(readDocuments ? { readDocuments: true as const } : {}),
    ...((readDocuments || searchDocuments) && scoped(commands.documentIndex)
      ? { documentIndex: true as const }
      : {}),
    ...(readDocuments && !searchDocuments ? { searchDocuments: false as const } : {}),
    ...(sections.includes('experiences') && tools.has(commands.evolutionStatus)
      ? { evolutionStatus: true as const }
      : {}),
    createExperience: scoped(...experienceOperations.create),
    saveSkill: scoped(...experienceOperations.saveSkill)
  };
}

export interface MemoryLibraryBinding {
  packageDigest: string;
  controlVersion: number;
  toolCount: number;
  access: LibraryAccess;
}

/** Read owner admission metadata only. Opening the materials catalog never connects to a library. */
export async function browsableMemoryLibraries(
  session: StandardMcpSession | null | undefined,
  actor: StandardActor,
  source: 'http-session' | 'trusted-local'
) {
  const available = new Map<string, MemoryLibraryBinding>();
  if (!session || actor.subjectKind !== 'user') return available;
  const ready = await session.owner.availableComponents({
    ...actor,
    workspaceId: session.workspaceId,
    source
  });
  for (const component of ready) {
    if (!isLinkeeMemRegistration(component.packageKey, component.componentId)) continue;
    const tools = new Set(component.tools.map((tool) => tool.name));
    available.set(component.installationId, {
      packageDigest: component.packageDigest,
      controlVersion: component.controlVersion,
      toolCount: tools.size,
      access: libraryAccess(tools)
    });
  }
  return available;
}

export async function readyMemoryLibraries(
  session: StandardMcpSession,
  actor: StandardActor,
  source: 'http-session' | 'trusted-local'
) {
  const installations = await session.service.installationContext(actor, 'mcp-server');
  const owned = installations.filter(
    (row) =>
      ['active', 'partially_active'].includes(row.installation.observedState) &&
      ownedMemoryLibraryComponent(actor, row)
  );
  if (!owned.length) return [];
  const live = await browsableMemoryLibraries(session, actor, source);
  return owned.flatMap((row) => {
    const binding = live.get(row.installation.id);
    return binding?.toolCount &&
      binding.packageDigest === row.revision.digest &&
      binding.controlVersion === row.installation.controlVersion
      ? [[row.installation.id, binding] as const]
      : [];
  });
}

export async function memoryLibraryUIBindings(
  host: readonly { pluginKey: string; active: boolean }[],
  session: StandardMcpSession | null | undefined,
  resolveActor: () => StandardActor | null | Promise<StandardActor | null>,
  source: 'http-session' | 'trusted-local'
) {
  // The embedded plugin already supplies the workspace. Client-only mode has its own owner.
  if (!session || host.some((row) => row.pluginKey === memoryManagement.key && row.active))
    return [];
  const actor = await resolveActor();
  if (!actor) return [];
  const libraries = await readyMemoryLibraries(session, actor, source);
  if (!libraries.length) return [];
  libraries.sort(([left], [right]) => left.localeCompare(right));
  return [
    {
      pluginKey: linkeeMemConnection.serverName,
      version: memoryManagement.version,
      generation: createHash('sha256').update(JSON.stringify(libraries)).digest('hex')
    }
  ];
}

type GraphOverview = Extract<LibraryContent, { view: 'graph' }>;
type GraphPreview = (graph: GraphOverview) => Promise<void>;

async function readGraph(
  session: StandardMcpSession,
  actor: StandardActor,
  id: string,
  source: 'http-session' | 'trusted-local',
  complete: boolean,
  currentAccount?: () => Promise<string | null>,
  signal?: AbortSignal,
  onPreview?: GraphPreview
) {
  signal?.throwIfAborted();
  const transport = session.owner.createCallScope();
  try {
    const {
      call,
      operations: admitted,
      mcp
    } = await authorizeLibraryTools(
      session,
      actor,
      id,
      source,
      ['operation_begin', commands.graph, commands.entities, commands.neighbors, 'operation_close'],
      ['graph_overview'],
      transport,
      signal
    );
    const hasOverview = admitted.includes('graph_overview');
    const accountId = !hasOverview && session.memoryConsole ? await currentAccount?.() : null;
    const scope = await withLibraryOperation(call, 'read', async (invoke, profile) => {
      const consoleGraph =
        accountId && currentAccount
          ? await consoleGraphRead(
              { session, actor, installationId: id, source, accountId },
              mcp,
              profile,
              invoke,
              currentAccount
            )
          : null;
      if (consoleGraph?.result) return { graph: consoleGraph.result, check: consoleGraph.check };
      const graph = await readLibraryGraph(
        (command, args) => {
          signal?.throwIfAborted();
          return invoke(command, args);
        },
        hasOverview,
        complete,
        onPreview &&
          (async (preview) => {
            signal?.throwIfAborted();
            // A preview leaves the host before operation_close can fence the final result.
            const current = await authorizeLibraryTools(session, actor, id, source, admitted);
            if (!isDeepStrictEqual(current.mcp, mcp))
              throw new McpBoundaryError('library_unavailable');
            await onPreview(preview);
          })
      );
      if (consoleGraph?.available && (!graph.graph || graph.graph.truncated))
        graph.consoleAuthorization = 'available';
      return { graph };
    });
    // Fence the result after the upstream operation closes as well as before sending the credential.
    await scope.check?.();
    return scope.graph;
  } finally {
    await transport.close();
  }
}

export async function readMemoryLibrary(
  session: StandardMcpSession,
  actor: StandardActor,
  id: string,
  read: LibraryRead,
  source: 'http-session' | 'trusted-local',
  currentAccount?: () => Promise<string | null>,
  signal?: AbortSignal,
  onPreview?: GraphPreview
) {
  if (read.view === 'graph')
    return readGraph(
      session,
      actor,
      id,
      source,
      !!read.complete,
      currentAccount,
      signal,
      onPreview
    );
  const command = read.view === 'memories' && !read.query ? 'memory_list' : commands[read.view];
  const scoped = read.view !== 'memories' && read.view !== 'evolutionStatus';
  const operations = scoped ? ['operation_begin', command, 'operation_close'] : [command];
  const documentSearch = read.view === 'passages' && !!read.source;
  if (documentSearch || read.view === 'document') operations.push(commands.documents);
  const { call, documentSourceConnection } = await authorizeLibraryTools(
    session,
    actor,
    id,
    source,
    operations,
    documentSearch ? [commands.document] : []
  );
  if (read.view === 'evolutionStatus')
    return projectLibraryContent(read.view, await call(command, {}));
  if (read.view === 'memories')
    return projectLibraryContent(
      read.view,
      await call(
        command,
        read.query
          ? { query: read.query, top_k: 20 }
          : { limit: libraryMemoryPageSize, offset: read.offset ?? 0 }
      )
    );
  if (read.view === 'document' || (read.view === 'passages' && read.source)) {
    const selectedSource = read.source;
    return withLibraryOperation(call, 'read', async (invoke, profile) => {
      const docs = projectLibraryContent('documents', await invoke(commands.documents, {}));
      const items = docs.view === 'documents' ? docs.items : [];
      const selected = items.find((item) => item.source === selectedSource);
      if (!selected) throw new McpBoundaryError('document_source_unavailable');
      const absolute = await profileDocumentSource(
        profile,
        selected.source,
        items.filter((item) => item.path.startsWith('uploads/')).map((item) => item.source),
        invoke,
        read.view === 'passages' && documentSourceConnection
          ? { owner: session, connection: documentSourceConnection }
          : undefined
      );
      if (read.view === 'document') {
        if (!absolute) throw new McpBoundaryError('document_source_unavailable');
        const offset = read.cursor?.offset ?? 0;
        const page = await invoke(commands.document, { path: absolute, offset, max_chars: 20_000 });
        // A vanished document can resolve to a same-name upload on the server.
        if (page.path !== absolute) throw new McpBoundaryError('document_source_unavailable');
        const content = projectLibraryContent('document', page);
        if (
          content.view !== 'document' ||
          content.offset !== offset ||
          (content.next && content.next.offset <= offset)
        )
          throw new McpBoundaryError('library_read_failed');
        if (read.cursor && content.version !== read.cursor.version)
          throw new McpBoundaryError('document_changed');
        return content;
      }
      const sources = absolute ? [selected.source, absolute] : [selected.source];
      const hits = projectLibraryPassages(
        await invoke(command, {
          query: read.query,
          top_k: 12,
          filters: { source: { $in: sources } }
        }),
        { path: selected.path, sources }
      );
      if (!hits.results.length && !absolute)
        throw new McpBoundaryError('document_source_unavailable');
      return hits;
    });
  }
  return withLibraryOperation(call, 'read', async (invoke) => {
    if (read.view === 'neighbors') return readLibraryNeighbors(invoke, read.entity);
    const args =
      read.view === 'documents' || read.view === 'documentIndex'
        ? {}
        : { query: read.query, top_k: 12 };
    return projectLibraryContent(read.view, await invoke(command, args));
  });
}

function libraryReadProblem(error: unknown) {
  if (error instanceof RouteError) return { status: error.status, code: error.code };
  if (error instanceof StandardPluginError && ['unauthorized', 'not_found'].includes(error.code))
    return { status: 404, code: 'library_not_found' };
  if (error instanceof McpBoundaryError && error.code !== 'library_read_failed') {
    const specific = [
      'document_source_unavailable',
      'document_changed',
      'console_grant_changed',
      'library_index_rebuild_required'
    ];
    return {
      status: 409,
      code: specific.includes(error.code) ? error.code : 'library_unavailable'
    };
  }
  return { status: 502, code: 'library_read_failed' };
}

export function registerMemoryLibraryContent(
  app: FastifyInstance,
  session: StandardMcpSession,
  resolveActor: (request: FastifyRequest) => StandardActor | null | Promise<StandardActor | null>,
  source: 'http-session' | 'trusted-local',
  reserveExperienceId: ReserveExperienceId,
  resolveConsoleAccount?: ResolveConsoleAccount
) {
  registerMemoryConsole(app, session, resolveActor, source, resolveConsoleAccount);
  registerLibraryExperiences(app, session, resolveActor, source, reserveExperienceId);
  app.post<{ Params: { id: string } }>(
    '/api/v1/standard-plugins/mcp-registrations/:id/library-content',
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const actor = await resolveActor(request);
      if (!actor) return reply.code(401).send({ error: { code: 'unauthenticated' } });
      const read = libraryReadSchema.safeParse(request.body);
      if (!read.success) return reply.code(400).send({ error: { code: 'invalid_request' } });
      const controller = new AbortController();
      const disconnected = () => controller.abort();
      reply.raw.once('close', disconnected);
      const stream =
        read.data.view === 'graph' &&
        read.data.complete &&
        request.headers.accept?.split(',').some((type) => type.trim() === 'application/x-ndjson')
          ? new PassThrough()
          : undefined;
      let started = false;
      const writeFrame = async (frame: { preview: GraphOverview } | { result: LibraryContent }) => {
        controller.signal.throwIfAborted();
        if (!stream) return;
        if (!started) {
          started = true;
          reply.type('application/x-ndjson');
          void reply.send(stream);
        }
        if (!stream.write(JSON.stringify(frame) + '\n'))
          await once(stream, 'drain', { signal: controller.signal });
      };
      try {
        const result = await readMemoryLibrary(
          session,
          actor,
          request.params.id,
          read.data,
          source,
          resolveConsoleAccount && (() => resolveConsoleAccount(request, actor)),
          controller.signal,
          stream &&
            (async (graph) => {
              const current = await resolveActor(request);
              if (
                current?.tenantId !== actor.tenantId ||
                current.subjectId !== actor.subjectId ||
                current.subjectKind !== actor.subjectKind
              )
                throw new McpBoundaryError('library_unavailable');
              await writeFrame({ preview: graph });
            })
        );
        if (!stream) return result;
        await writeFrame({ result });
        stream.end();
        return reply;
      } catch (error) {
        if (controller.signal.aborted) {
          stream?.destroy();
          return reply;
        }
        const problem = libraryReadProblem(error);
        if (stream && started) {
          stream.end(JSON.stringify({ error: problem }) + '\n');
          return reply;
        }
        stream?.destroy();
        return reply.code(problem.status).send({ error: { code: problem.code } });
      } finally {
        reply.raw.off('close', disconnected);
      }
    }
  );
}
