import { repositoryReviewKey } from '@keeco/plugins/projects/client/workspace/repositoryReviewKey';
import { repositoryReviewReferenceSchema, type RepositoryReviewReference } from '@keeco/contracts';
import type { ProjectTab } from '../sessionWorkspace';

export function repositoryReviewTab(reference: RepositoryReviewReference): ProjectTab {
  return {
    key: repositoryReviewKey(reference),
    kind: 'repository-review',
    title: `${reference.repo} #${reference.number}`,
    reference
  };
}
export function repositoryReviewFromSearch(search: string): RepositoryReviewReference | null {
  try {
    const raw = new URLSearchParams(search).get('review');
    if (!raw || raw.length > 2048) return null;
    const parsed = repositoryReviewReferenceSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
