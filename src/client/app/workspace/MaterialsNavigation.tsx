import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { apiQuery } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CatalogMobileNavigation } from './CatalogMobileNavigation';

import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { folderShortcutLabel, useLocalFolders } from './LocalFolders';
import { Folder, HardDrive } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import type { FileEntry } from './FileEntries';
import type { WorkspaceSidebar } from './WorkspaceSidebarContext';
export { personalFileHref } from '@keeco/shared/domain/personalFileHref';

export const materialSections = [
  { key: 'self', label: '会话产物', href: '/files?section=self', icon: 'session-output' },
  { key: 'local', label: '本机文件', href: '/files?section=local', icon: 'local-files' },
  {
    key: 'templates',
    label: '模板',
    href: '/files?section=templates',
    icon: 'templates'
  },
  { key: 'knowledge', label: '知识库', href: '/knowledge', icon: 'knowledge' },
  { key: 'memory', label: '记忆', href: '/memory/personal', icon: 'memory' },
  { key: 'highlights', label: '收藏夹', href: '/highlights', icon: 'favorites' },
  { key: 'tenant', label: '共享资料', href: '/files?section=tenant', icon: 'shared-materials' },
  { key: 'sources', label: '已接入资料', href: '/files/sources', icon: 'connected-materials' }
] as const;
export function materialSection(pathname: string, search: string) {
  // 会议记录 stays routed but left the Figma sidebar; no category highlights for it.
  if (pathname === '/files/meetings') return 'meetings';
  const params = new URLSearchParams(search);
  if (pathname === '/files') {
    const section = params.get('section');
    if (section === 'templates' || section === 'local' || section === 'tenant') return section;
    // Existing bookmarks to a specific library filter retain their view.
    if (
      !section &&
      !params.has('folderId') &&
      !params.has('fileId') &&
      !params.has('type') &&
      ['recent', 'favorites', 'mine', 'shared'].includes(params.get('view') ?? '')
    )
      return 'all';
    return 'self';
  }
  return materialSections.find((item) => item.href.split('?')[0] === pathname)?.key ?? 'all';
}
type Recent = { href: string; name: string };
const RecentContext = createContext<{
  items: Recent[];
  remember: (row: Recent) => void;
  forget: (href: string) => void;
} | null>(null);
export const useMaterialHistory = () => useContext(RecentContext);
export function MaterialHistory({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const storageKey = 'keeco.materials.recent:' + user?.tenantId + ':' + authSubjectId(user);
  const [items, setItems] = useState<Recent[]>([]);
  const refs = useRef<string[]>([]);
  const save = useCallback(
    (hrefs: string[]) => {
      refs.current = hrefs;
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(hrefs));
      } catch {
        /* Keep the current visit in memory. */
      }
    },
    [storageKey]
  );
  useEffect(() => {
    const controller = new AbortController();
    let saved: unknown;
    try {
      saved = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
    } catch {
      return;
    }
    if (!Array.isArray(saved)) return;
    const hrefs = saved
      .filter((href): href is string => typeof href === 'string' && href.startsWith('/files?'))
      .slice(0, 8);
    refs.current = hrefs;
    void Promise.all(
      hrefs.map(async (href) => {
        const params = new URLSearchParams(href.split('?')[1]);
        const kind = params.get('fileKind'),
          id = params.get('fileId');
        if (!id || (kind !== 'attachment' && kind !== 'document')) return;
        try {
          const entry = await apiQuery<FileEntry>('/api/v1/files/entry', {
            query: { kind, id },
            signal: controller.signal
          });
          if (entry.id === id && entry.kind === kind) return { href, name: entry.name };
        } catch {
          /* Show only entries their owner still permits reading. */
        }
      })
    ).then((rows) => {
      if (controller.signal.aborted) return;
      setItems((current) =>
        [
          ...current,
          ...rows.filter((row): row is Recent =>
            Boolean(
              row &&
              refs.current.includes(row.href) &&
              !current.some((item) => item.href === row.href)
            )
          )
        ].slice(0, 8)
      );
    });
    return () => controller.abort();
  }, [storageKey]);
  const remember = useCallback(
    (row: Recent) => {
      save([row.href, ...refs.current.filter((href) => href !== row.href)].slice(0, 8));
      setItems((previous) =>
        [row, ...previous.filter((item) => item.href !== row.href)].slice(0, 8)
      );
    },
    [save]
  );
  const forget = useCallback(
    (href: string) => {
      save(refs.current.filter((item) => item !== href));
      setItems((previous) => previous.filter((item) => item.href !== href));
    },
    [save]
  );
  return (
    <RecentContext.Provider value={{ items, remember, forget }}>{children}</RecentContext.Provider>
  );
}

const visibleSection = (item: { key: string }) =>
  item.key !== 'local' || Boolean(readHostBridge()?.localFiles);
const categorySections = materialSections.filter((item) => item.key !== 'sources');

const mobileCategorySections = (
  ['self', 'local', 'templates', 'tenant', 'knowledge', 'highlights', 'memory', 'sources'] as const
).map((key) => materialSections.find((item) => item.key === key)!);

export function MaterialCategories({
  current,
  onClick
}: {
  current: string;
  onClick?: (href: string) => void;
}) {
  return (
    <>
      {mobileCategorySections.filter(visibleSection).map(({ key, label, href, icon }) => (
        <Link
          key={key}
          to={href}
          aria-current={key === current ? 'page' : undefined}
          onClick={() => onClick?.(href)}
        >
          <NavigationIcon name={icon} active={key === current} size={20} />
          {interfaceCopy(label)}
        </Link>
      ))}
    </>
  );
}

export function MaterialsMobileHead({ current }: { current: string }) {
  return (
    <CatalogMobileNavigation
      title={<h1>{interfaceCopy('资料')}</h1>}
      label={interfaceCopy('资料分类')}
      current={current}
      className="materials-mobile-head"
    >
      <MaterialCategories current={current} />
    </CatalogMobileNavigation>
  );
}

export function MaterialsNavigation({
  current,
  sidebar
}: {
  current: string;
  sidebar?: WorkspaceSidebar | undefined;
}) {
  const navigate = useNavigate();
  const folders = useLocalFolders();
  const recent = useMaterialHistory()?.items ?? [];
  const sources = materialSections[materialSections.length - 1]!;
  return (
    <nav
      className="materials-navigation"
      id={sidebar?.id}
      hidden={sidebar?.open === false}
      aria-label={interfaceCopy('资料分类')}
    >
      <div className="materials-places">
        {categorySections.filter(visibleSection).map(({ key, label, icon, href }) => (
          <Fragment key={key}>
            <Link to={href} aria-current={key === current ? 'page' : undefined}>
              <NavigationIcon name={icon} active={key === current} />
              {interfaceCopy(label)}
            </Link>
            {key === 'local' &&
              folders &&
              (folders.shortcuts.length > 1 ||
                (folders.shortcuts.length === 1 && !folders.shortcuts[0]?.isVolumeRoot)) && (
                <ul
                  className="materials-local-folders"
                  aria-label={interfaceCopy('已打开的文件夹')}
                >
                  {folders.shortcuts.map((root) => {
                    const label = folderShortcutLabel(root, folders.shortcuts);
                    const RootIcon = root.isVolumeRoot ? HardDrive : Folder;
                    return (
                      <li key={root.token}>
                        <Button
                          title={label}
                          size="small"
                          variant={
                            current === 'local' && folders.selected?.token === root.token
                              ? 'filled'
                              : 'text'
                          }
                          aria-current={
                            current === 'local' && folders.selected?.token === root.token
                              ? 'location'
                              : undefined
                          }
                          onClick={() => {
                            folders.select(root.token);
                            if (current !== 'local') navigate(href);
                          }}
                        >
                          <RootIcon size={16} aria-hidden />
                          <span>{label}</span>
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
          </Fragment>
        ))}
      </div>
      {recent.length > 0 && (
        <div className="materials-recent">
          <h2>{interfaceCopy('最近')}</h2>
          {recent.map((item) => (
            <Link key={item.href} to={item.href} title={item.name}>
              <FileTypeIcon name={item.name} size={24} />
              <span>{item.name}</span>
            </Link>
          ))}
        </div>
      )}
      <div className="materials-navigation-space" aria-hidden />
      <Link
        className="materials-place-sources"
        to={sources.href}
        aria-current={current === 'sources' ? 'page' : undefined}
      >
        <NavigationIcon name={sources.icon} active={current === 'sources'} />
        <span>{interfaceCopy(sources.label)}</span>
      </Link>
    </nav>
  );
}
