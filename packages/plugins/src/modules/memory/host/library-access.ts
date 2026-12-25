import type { LibraryAccess, LibrarySection } from '../public.js';
import { experienceOperations } from '../experience-workflow.js';
export const commands = {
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
