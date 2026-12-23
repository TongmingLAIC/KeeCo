import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { ProjectView } from '@keeco/contracts';
import type { NativeAgentCatalogLinks } from '@keeco/plugins/composition/libraries/external-protocol';
import type { ProjectActor, ProjectRepository } from '@keeco/session';

type Catalog = Pick<ProjectRepository, 'list'>;
type Sources = Pick<NativeAgentCatalogLinks, 'sources'>;

export async function projectNavigationPage(
  actor: ProjectActor,
  catalog: Catalog,
  nativeSources: Sources | undefined,
  group?: (projects: ProjectView[]) => Promise<ProjectView[]>
) {
  const page = await catalog.list(actor);
  const sources = await nativeSources?.sources(
    actor,
    'project',
    page.projects.map((p) => p.id)
  );
  const entries = page.projects.map((project) => ({
    ...project,
    ...(sources?.[project.id] ? { externalAgent: sources[project.id] } : {})
  }));
  return { ...page, projects: group ? await group(entries) : entries };
}

/** Call separately for each resource actor, and only on the local host. */
export async function groupLocalProjectNavigation(
  projects: ProjectView[],
  paths = new Map<string, Promise<string>>()
): Promise<ProjectView[]> {
  const groups = new Map<string, ProjectView[]>();
  await Promise.all(
    projects.map(async (project) => {
      const path = project.localFolder?.path ?? project.externalAgent?.projectPath;
      if (!path || !isAbsolute(path)) return;
      // Resolve aliases on this host. If a directory is unavailable, only identical
      // recorded paths can group; do not guess case folding or resolve '..'.
      if (!paths.has(path))
        paths.set(
          path,
          realpath(path).catch(() => path)
        );
      const key = JSON.stringify([project.lifecycle, await paths.get(path)]);
      const group = groups.get(key) ?? [];
      group.push(project);
      groups.set(key, group);
    })
  );
  const ids = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Stable across activity sorting and refreshes, using an existing owner ID.
    group.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    for (const project of group) ids.set(project.id, group[0]!.id);
  }
  return projects.map((project) => {
    const navigationGroupId = ids.get(project.id);
    return navigationGroupId ? { ...project, navigationGroupId } : project;
  });
}

export function localPeerProjectNavigation(catalog: Catalog, nativeSources?: Sources) {
  // Directory polls may reuse path resolution, never titles, ownership or the project list.
  let paths = new Map<string, Promise<string>>();
  let owner: ProjectActor | undefined;
  let expires = 0;
  return async (actor: ProjectActor) => {
    if (
      owner?.tenantId !== actor.tenantId ||
      owner.userId !== actor.userId ||
      Date.now() >= expires
    ) {
      owner = actor;
      paths = new Map();
      expires = Date.now() + 30_000;
    }
    const resolved = paths;
    return projectNavigationPage(actor, catalog, nativeSources, (entries) =>
      groupLocalProjectNavigation(entries, resolved)
    );
  };
}
