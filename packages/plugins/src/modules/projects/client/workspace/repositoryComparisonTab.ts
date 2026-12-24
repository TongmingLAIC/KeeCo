import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  repositoryComparisonReferenceSchema,
  type RepositoryComparisonReference
} from '@keeco/contracts';
import type { ProjectTab } from '../sessionWorkspace';
export function repositoryComparisonTab(reference: RepositoryComparisonReference): ProjectTab {
  return {
    key: `repository-comparison:${reference.projectId}:${reference.connectionId}:${reference.expectedRepositoryId}:${reference.branch}:${reference.localCommit ?? 'empty'}:${reference.remoteCommit}`,
    kind: 'repository-comparison',
    title: interfaceCopy('远端变更 · {{v0}}', { v0: reference.branch }),
    reference
  };
}
export function repositoryComparisonFromSearch(
  search: string
): RepositoryComparisonReference | null {
  try {
    const raw = new URLSearchParams(search).get('comparison');
    if (!raw || raw.length > 4096) return null;
    const parsed = repositoryComparisonReferenceSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
