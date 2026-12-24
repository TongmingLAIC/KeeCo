import type { ProjectView } from '@keeco/contracts';

export interface NavigationProject extends ProjectView {
  members: ProjectView[];
}

/** Group only by host evidence; matching names or client paths are not authority. */
export function projectNavigationGroups(projects: ProjectView[]): NavigationProject[] {
  const groups = new Map<string, ProjectView[]>();
  for (const project of projects) {
    const key = project.navigationGroupId ?? project.id;
    const members = groups.get(key) ?? [];
    members.push(project);
    groups.set(key, members);
  }
  return [...groups.entries()].map(([id, members]) => {
    const representative = members.find((project) => project.id === id) ?? members[0]!;
    return {
      ...representative,
      members,
      updatedAt: members.reduce(
        (latest, project) => (project.updatedAt > latest ? project.updatedAt : latest),
        representative.updatedAt
      ),
      sessionCount: members.reduce((count, project) => count + project.sessionCount, 0)
    };
  });
}
