import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { IconButton } from '@keeco/components/basic/Controls';
import { Plus, Minus } from 'lucide-react';
import type { ProjectGitIndexReview } from '@keeco/contracts';
import { useCallback, useMemo, useRef } from 'react';
import { projectFilePathSchema } from '@keeco/contracts';
import type { ExplorerEntry } from '@keeco/components/advanced/fileExplorer/directoryEntries';
import { FileDirectoryNavigator } from '@keeco/components/advanced/fileExplorer/FileDirectoryNavigator';
import { useProjectOpen } from '@keeco/shared/pluginUI/fileNavigation';

type Group = 'conflicted' | 'unstaged' | 'staged' | 'untracked';
export interface ChangedFile {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted?: boolean;
}
interface ChangeEntry extends ExplorerEntry {
  group: Group;
  path: string;
  deleted?: boolean;
}
const groups: ChangeEntry[] = [
  {
    key: 'conflicted:',
    get name() {
      return interfaceCopy('待解决');
    },
    folder: true,
    group: 'conflicted',
    path: ''
  },
  {
    key: 'unstaged:',
    get name() {
      return interfaceCopy('未暂存');
    },
    folder: true,
    group: 'unstaged',
    path: ''
  },
  {
    key: 'staged:',
    get name() {
      return interfaceCopy('已暂存');
    },
    folder: true,
    group: 'staged',
    path: ''
  },
  {
    key: 'untracked:',
    get name() {
      return interfaceCopy('未跟踪');
    },
    folder: true,
    group: 'untracked',
    path: ''
  }
];

/** Git supplies change identity; the same directory navigator supplies interaction. */
export function ProjectChangesTree({
  projectId,
  changes,
  revision,
  selection,
  onSelect,
  onRefresh,
  truncated,
  indexReview,
  indexBusy,
  onIndexChange
}: {
  projectId: string;
  changes: ChangedFile[];
  revision: number;
  selection: { path?: string; staged: boolean };
  onSelect: (selection: { path?: string; staged: boolean }) => void;
  onRefresh: () => void;
  truncated: boolean;
  indexReview?: ProjectGitIndexReview;
  indexBusy?: boolean;
  onIndexChange?: (action: 'stage' | 'unstage', paths: string[]) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  const open = useProjectOpen();
  const directories = useMemo(() => {
    const result = new Map<string, ChangeEntry[]>();
    const root: ChangeEntry[] = [];
    for (const group of groups) {
      const files = changes.filter(
        (file) =>
          file[group.group] &&
          (group.group === 'conflicted' || !file.conflicted) &&
          projectFilePathSchema.safeParse(file.path).success
      );
      if (!files.length) continue;
      root.push({
        ...group,
        badge: String(files.length),
        badgeLabel: interfaceCopy('{{v0}} 个文件', { v0: files.length })
      });
      result.set(group.key, []);
      const known = new Set<string>();
      for (const file of files) {
        const parts = file.path.split('/');
        let parent = group.key;
        for (let index = 0; index < parts.length; index++) {
          const path = parts.slice(0, index + 1).join('/');
          const key = `${group.group}:${path}`;
          if (!known.has(key)) {
            const folder = index < parts.length - 1;
            const status =
              group.group === 'untracked'
                ? 'U'
                : file.status[group.group === 'staged' ? 0 : 1]?.trim() || '';
            result.get(parent)!.push({
              key,
              path,
              pathLabel: path,
              group: group.group,
              name: parts[index]!,
              folder,
              ariaLabel: `${group.name}: ${path}`,
              ...(!folder
                ? {
                    deleted: status === 'D',
                    badge: file.conflicted ? '!' : status,
                    badgeLabel: file.conflicted
                      ? interfaceCopy('存在合并冲突')
                      : interfaceCopy('Git 状态 {{v0}}', { v0: status })
                  }
                : {})
            });
            if (folder) result.set(key, []);
            known.add(key);
          }
          parent = key;
        }
      }
    }
    result.set('', root);
    return result;
  }, [changes, interfaceLanguage]);
  const latest = useRef({ directories, truncated });
  latest.current = { directories, truncated };
  const load = useCallback(
    async (parent: ChangeEntry | null) => ({
      entries: latest.current.directories.get(parent?.key ?? '') ?? [],
      ...(!parent && latest.current.truncated
        ? { notice: interfaceCopy('变更文件列表已截断') }
        : {})
    }),
    []
  );
  const group: Group = changes.some((file) => file.path === selection.path && file.conflicted)
    ? 'conflicted'
    : selection.staged
      ? 'staged'
      : changes.some((file) => file.path === selection.path && file.untracked)
        ? 'untracked'
        : 'unstaged';
  const selectedKey = `${group}:${selection.path ?? ''}`;
  const indexAction = (entry: ChangeEntry) => {
    const action = entry.group === 'staged' ? 'unstage' : 'stage';
    const paths = changes
      .filter(
        (file) =>
          !file.conflicted &&
          file[entry.group] &&
          (entry.folder
            ? !entry.path || file.path.startsWith(entry.path + '/')
            : file.path === entry.path)
      )
      .map((file) => file.path);
    const allowed = new Set(
      action === 'stage' ? indexReview?.stagePaths : indexReview?.unstagePaths
    );
    const label = `${action === 'stage' ? interfaceCopy('暂存') : interfaceCopy('取消暂存')}${entry.folder ? interfaceCopy('此组变更') : interfaceCopy('文件')}：${entry.path || entry.name}`;
    return {
      key: action,
      label,
      disabled:
        indexBusy ||
        !indexReview ||
        !paths.length ||
        paths.length > 100 ||
        paths.some((path) => !allowed.has(path)),
      onClick: () => onIndexChange?.(action, paths)
    };
  };
  return (
    <FileDirectoryNavigator<ChangeEntry>
      compact
      previewOnSelect
      label={interfaceCopy('Git 变更文件')}
      load={load}
      revision={revision}
      selectedKey={selectedKey}
      onRefresh={onRefresh}
      rowActions={
        onIndexChange
          ? (entry) => {
              if (entry.group === 'conflicted') return null;
              const action = indexAction(entry);
              return (
                <IconButton
                  label={action.label}
                  disabled={action.disabled}
                  onClick={action.onClick}
                  icon={entry.group === 'staged' ? <Minus size={14} /> : <Plus size={14} />}
                />
              );
            }
          : undefined
      }
      onFolder={(entry) => {
        if (!entry.path && entry.group !== 'untracked' && entry.group !== 'conflicted')
          onSelect({ staged: entry.group === 'staged' });
      }}
      onOpen={(entry) => onSelect({ path: entry.path, staged: entry.group === 'staged' })}
      menu={(entry) =>
        entry && !entry.folder
          ? [
              {
                key: 'diff',
                label:
                  entry.group === 'conflicted'
                    ? interfaceCopy('处理冲突')
                    : interfaceCopy('查看差异'),
                onClick: () => onSelect({ path: entry.path, staged: entry.group === 'staged' })
              },
              {
                key: 'open',
                label: interfaceCopy('打开文件'),
                disabled: entry.deleted || !open,
                onClick: () => open?.openProjectFile(projectId, entry.path, { preview: false })
              },
              ...(onIndexChange && entry.group !== 'conflicted' ? [indexAction(entry)] : [])
            ]
          : entry && onIndexChange && entry.group !== 'conflicted'
            ? [indexAction(entry)]
            : []
      }
    />
  );
}
