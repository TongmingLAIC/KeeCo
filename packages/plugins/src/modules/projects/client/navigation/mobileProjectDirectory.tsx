import { ArrowUpRight, Pin } from 'lucide-react';
import type { MouseEvent } from 'react';
import { Link } from 'react-router-dom';
import type { AuthUser } from '@keeco/shared/auth';
import type { ProjectView } from '@keeco/contracts';
import type { SessionSummary } from '@keeco/shared/pluginUI/sessionHistory';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { projectHref, projectManagementHref } from '../projectApi';
import { MobileProjectProgress, useProjectTodos } from '../pages/MobileProjectProgress';
import {
  projectNavigationKey,
  readProjectNavigation
} from '../session/projectNavigationPreferences';
import {
  projectNavigationGroups,
  type NavigationProject
} from '../session/projectNavigationGroups';

function FeaturedProgress({ project }: { project: NavigationProject }) {
  const { todos } = useProjectTodos(project.members, 'summary');
  return <MobileProjectProgress segmented todos={todos} sessionCount={project.sessionCount} />;
}

export function mobileProjectDirectory({
  catalog,
  user,
  grouped,
  sessions,
  active,
  selecting,
  guard
}: {
  catalog: { projects: ProjectView[]; loading: boolean; error: string };
  user: AuthUser | null | undefined;
  sessions: readonly SessionSummary[];
  grouped: boolean;
  active: boolean;
  selecting: boolean;
  guard: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const groups = projectNavigationGroups(catalog.projects);
  const pinned = grouped ? readProjectNavigation(projectNavigationKey(user)).pinned : [];
  const waitingForProject = !groups.length && catalog.loading && !catalog.error;
  const ordered = grouped
    ? groups.filter(
        (group) =>
          group.lifecycle === 'active' ||
          sessions.some((row) => group.members.some((item) => item.id === row.projectId))
      )
    : [];
  const rank = (group: NavigationProject) => {
    const index = pinned.findIndex((id) => group.members.some((member) => member.id === id));
    return index < 0 ? pinned.length : index;
  };
  ordered.sort((a, b) => rank(a) - rank(b));
  function projectItem(group: NavigationProject, index: number) {
    const isPinned = rank(group) < pinned.length;
    const href = projectManagementHref(group.id);
    return {
      id: group.id,
      name: group.name,
      appearance: group.appearance,
      createHref:
        !selecting && group.lifecycle === 'active'
          ? projectHref(group.id) + '&compose=1'
          : undefined,
      action: (
        <Link
          className="mobile-directory-open"
          inert={selecting}
          to={href}
          onClick={guard}
          aria-label={interfaceCopy('打开项目') + ' · ' + group.name}
        >
          {isPinned ? <Pin size={15} aria-hidden /> : <ArrowUpRight size={16} aria-hidden />}
        </Link>
      ),
      summary:
        index === 0 && active && group.lifecycle === 'active' ? (
          <Link className="mobile-directory-progress" inert={selecting} to={href} onClick={guard}>
            <span className="sess-sr-only">
              {interfaceCopy(isPinned ? '置顶项目' : '最近项目')} {group.name}
            </span>
            <FeaturedProgress project={group} />
          </Link>
        ) : undefined
    };
  }
  const byId = new Map<string, ReturnType<typeof projectItem>>();
  const projects = ordered.map((group, index) => {
    const item = projectItem(group, index);
    for (const member of group.members) byId.set(member.id, item);
    return item;
  });
  const names = new Map<string, string>();
  if (!grouped) {
    for (const group of groups)
      for (const member of group.members) names.set(member.id, group.name);
  }
  return { projects, byId, names, waitingForProject };
}
