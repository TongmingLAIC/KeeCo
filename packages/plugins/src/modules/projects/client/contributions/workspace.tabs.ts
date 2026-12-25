import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import {
  savedText as text,
  type WorkspaceTabContribution
} from '@keeco/shared/pluginUI/workspaceTabs';
import { savedObject as object } from '@keeco/shared/pluginUI/workspaceTabs';
import {
  repositoryComparisonReferenceSchema,
  repositoryReviewReferenceSchema
} from '@keeco/contracts';
import { repositoryComparisonTab } from '../workspace/repositoryComparisonTab';
import { repositoryReviewTab } from '../workspace/repositoryReviewTab';
import { projectFileTabKey, type ProjectFileRevision } from '@keeco/shared/pluginUI/fileNavigation';
import { FolderTree, Package, Puzzle, GitPullRequest } from 'lucide-react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { ProjectTab } from '../sessionWorkspace';
import type { TabIdentity } from '@keeco/shared/pluginUI/sessionWorkspace';
import { projectTabKinds, isProjectTab } from '../workspace/tabTypes';
function fileLabel(
  tab: Extract<ProjectTab, { kind: 'project-file' }>,
  tabs: readonly TabIdentity[]
) {
  const peers = tabs.filter(
    (other): other is Extract<ProjectTab, { kind: 'project-file' }> =>
      other.kind === 'project-file' && other.key !== tab.key && other.title === tab.title
  );
  let label = tab.title;
  if (peers.length) {
    const parts = tab.path.split('/');
    for (let length = 2; length <= parts.length; length++) {
      label = parts.slice(-length).join('/');
      if (peers.every((other) => other.path.split('/').slice(-length).join('/') !== label)) break;
    }
    if (peers.some((other) => other.path === tab.path)) label += ` · ${tab.projectId}`;
  }
  return {
    label,
    description: interfaceCopy('{{v0}} · 项目 {{v1}}', { v0: tab.path, v1: tab.projectId })
  };
}

export default {
  value: {
    kinds: projectTabKinds,
    descriptor(value) {
      const { key, title, kind } = value;
      if (kind === 'repository-comparison') {
        const reference = repositoryComparisonReferenceSchema.safeParse(value.reference);
        return reference.success ? repositoryComparisonTab(reference.data) : undefined;
      }
      if (kind === 'repository-review') {
        const reference = repositoryReviewReferenceSchema.safeParse(value.reference);
        return reference.success ? repositoryReviewTab(reference.data) : undefined;
      }
      if (kind === 'project-file' && text(value.projectId) && text(value.path, 4096)) {
        let revision: ProjectFileRevision | undefined;
        if (value.revision !== undefined) {
          const saved = value.revision;
          if (
            !object(saved) ||
            typeof saved.version !== 'number' ||
            !Number.isSafeInteger(saved.version) ||
            saved.version < 1 ||
            typeof saved.digest !== 'string' ||
            !/^[a-f0-9]{64}$/.test(saved.digest)
          )
            return;
          revision = { version: saved.version, digest: saved.digest };
          if (key !== projectFileTabKey(value.projectId, value.path, revision)) return;
        } else if (key.startsWith('project-file-revision:')) {
          return;
        }
        return {
          key,
          title,
          kind,
          projectId: value.projectId,
          path: value.path,
          ...(revision ? { revision } : {}),
          ...(value.preview === true ? { preview: true } : {})
        };
      }
      if (
        (kind === 'git' || kind === 'project-files' || kind === 'project-environment') &&
        text(value.projectId)
      )
        return { key, title, kind, projectId: value.projectId };
      if (
        kind === 'project-capability' &&
        text(value.projectId) &&
        key === 'project-capability:' + value.projectId
      )
        return { key, kind, title, projectId: value.projectId };
      if (kind === 'project-reference' && text(value.projectId) && text(value.materialId))
        return { key, title, kind, projectId: value.projectId, materialId: value.materialId };
    },
    present(tab, tabs) {
      if (!isProjectTab(tab)) return {};
      if (tab.kind === 'project-file')
        return { fileName: tab.path, preview: tab.preview, ...fileLabel(tab, tabs) };
      if (tab.kind === 'repository-review' || tab.kind === 'repository-comparison')
        return { icon: GitPullRequest };
      if (tab.kind === 'project-reference') return {};
      if (tab.kind === 'project-capability')
        return { icon: Puzzle, label: interfaceCopy('能力调试') };
      const source =
        tab.kind === 'git' ? '源代码管理' : tab.kind === 'project-files' ? '文件' : '项目依赖';
      return {
        icon:
          tab.kind === 'project-files'
            ? FolderTree
            : tab.kind === 'project-environment'
              ? Package
              : undefined,
        actionBar: tab.kind === 'git',
        label: [
          source,
          interfaceCopy(source, {}, 'zh-CN'),
          interfaceCopy(source, {}, 'en-US')
        ].includes(tab.title)
          ? interfaceCopy(source)
          : tab.title
      };
    },
    relocate(tab, id, source, destination) {
      if (
        !isProjectTab(tab) ||
        tab.kind !== 'project-file' ||
        tab.revision ||
        tab.projectId !== id ||
        (tab.path !== source && !tab.path.startsWith(source + '/'))
      )
        return;
      const path = destination + tab.path.slice(source.length);
      return {
        ...tab,
        key: projectFileTabKey(id, path),
        path,
        title: path.split('/').at(-1) || path
      };
    }
  }
} satisfies Contribution<WorkspaceTabContribution>;
