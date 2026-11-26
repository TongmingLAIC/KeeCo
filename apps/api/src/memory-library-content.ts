import { createHash } from 'node:crypto';
import { ownedMemoryLibraryComponent } from '@keeco/plugins/memory/host/library-registration';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { authorizeLibraryTools, withLibraryOperation } from './memory-library-tools.js';
import type { ReserveExperienceId } from './memory-library-experience-ids.js';
import { profileDocumentSource } from './memory-library-document-sources.js';
import { registerLibraryExperiences } from './memory-library-experiences.js';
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
  libraryReadSchema,
  projectLibraryContent,
  projectLibraryPassages,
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
  passages: 'kb_search'
} as const;

export function libraryAccess(tools: ReadonlySet<string>): LibraryAccess {
  const scoped = (...commands: string[]) =>
    ['operation_begin', 'operation_close', ...commands].every((name) => tools.has(name));
  const sections: LibrarySection[] = [];
  if (scoped(commands.graph, commands.entities, commands.neighbors)) sections.push('graph');
  if (tools.has(commands.memories)) sections.push('memories');
  if (scoped(commands.documents, commands.passages)) sections.push('passages');
  if (scoped(...experienceOperations.list)) sections.push('experiences');
  if (scoped(...experienceOperations.skills, ...experienceOperations.skill))
    sections.push('skills');
  return {
    sections,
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
  const installations = await session.service.installationContext(actor, 'mcp-server');
  const owned = installations.filter(
    (row) =>
      ['active', 'partially_active'].includes(row.installation.observedState) &&
      ownedMemoryLibraryComponent(actor, row)
  );
  if (!owned.length) return [];
  const live = await browsableMemoryLibraries(session, actor, source);
  const libraries = owned.flatMap((row) => {
    const binding = live.get(row.installation.id);
    return binding &&
      binding.packageDigest === row.revision.digest &&
      binding.controlVersion === row.installation.controlVersion
      ? [[row.installation.id, binding] as const]
      : [];
  });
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

export async function readMemoryLibrary(
  session: StandardMcpSession,
  actor: StandardActor,
  id: string,
  read: LibraryRead,
  source: 'http-session' | 'trusted-local'
) {
  const command = commands[read.view];
  const scoped = read.view !== 'memories';
  const operations = scoped ? ['operation_begin', command, 'operation_close'] : [command];
  const documentSearch = read.view === 'passages' && !!read.source;
  if (documentSearch) operations.push(commands.documents);
  const { call, documentSourceConnection } = await authorizeLibraryTools(
    session,
    actor,
    id,
    source,
    operations,
    documentSearch ? ['raw_file_read'] : []
  );
  if (read.view === 'memories')
    return projectLibraryContent(read.view, await call(command, { query: read.query, top_k: 20 }));
  if (read.view === 'passages' && read.source) {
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
        documentSourceConnection
          ? { owner: session, connection: documentSourceConnection }
          : undefined
      );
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
    const args =
      read.view === 'graph' || read.view === 'documents'
        ? {}
        : read.view === 'neighbors'
          ? { entity: read.entity, limit: 30 }
          : { query: read.query, top_k: 12 };
    return projectLibraryContent(read.view, await invoke(command, args));
  });
}

export function registerMemoryLibraryContent(
  app: FastifyInstance,
  session: StandardMcpSession,
  resolveActor: (request: FastifyRequest) => StandardActor | null | Promise<StandardActor | null>,
  source: 'http-session' | 'trusted-local',
  reserveExperienceId: ReserveExperienceId
) {
  registerLibraryExperiences(app, session, resolveActor, source, reserveExperienceId);
  app.post<{ Params: { id: string } }>(
    '/api/v1/standard-plugins/mcp-registrations/:id/library-content',
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const actor = await resolveActor(request);
      if (!actor) return reply.code(401).send({ error: { code: 'unauthenticated' } });
      const read = libraryReadSchema.safeParse(request.body);
      if (!read.success) return reply.code(400).send({ error: { code: 'invalid_request' } });
      try {
        return await readMemoryLibrary(session, actor, request.params.id, read.data, source);
      } catch (error) {
        if (
          error instanceof StandardPluginError &&
          ['unauthorized', 'not_found'].includes(error.code)
        )
          return reply.code(404).send({ error: { code: 'library_not_found' } });
        if (
          error instanceof McpBoundaryError &&
          ['document_source_unavailable', 'library_index_rebuild_required'].includes(error.code)
        )
          return reply.code(409).send({ error: { code: error.code } });
        if (error instanceof McpBoundaryError && error.code !== 'library_read_failed')
          return reply.code(409).send({ error: { code: 'library_unavailable' } });
        return reply.code(502).send({ error: { code: 'library_read_failed' } });
      }
    }
  );
}
