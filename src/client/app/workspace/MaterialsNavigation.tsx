import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { apiQuery } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { Link } from 'react-router-dom';
import { CatalogMobileNavigation } from './CatalogMobileNavigation';

import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import type { FileEntry } from './FileEntries';
import type { WorkspaceSidebar } from './WorkspaceSidebarContext';
import { fileSections, knowledgeSections, type MaterialArea } from './materialSections';
export { personalFileHref } from '@keeco/shared/domain/personalFileHref';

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

function visibleSections(area: MaterialArea) {
  if (area === 'knowledge') return knowledgeSections;
  return fileSections.filter((item) => item.key !== 'local' || readHostBridge()?.localFiles);
}

export function MaterialsMobileHead({ area, current }: { area: MaterialArea; current: string }) {
  return (
    <CatalogMobileNavigation
      title={<h1>{applicationCatalog[area].name}</h1>}
      label={interfaceCopy(area === 'files' ? '文件位置' : '知识分类')}
      current={current}
      className="materials-mobile-head"
    >
      {visibleSections(area).map(({ key, label, href, icon }) => (
        <Link key={key} to={href} aria-current={key === current ? 'page' : undefined}>
          <NavigationIcon name={icon} active={key === current} size={20} />
          {interfaceCopy(label)}
        </Link>
      ))}
    </CatalogMobileNavigation>
  );
}

export function MaterialsNavigation({
  area,
  current,
  sidebar
}: {
  area: MaterialArea;
  current: string;
  sidebar?: WorkspaceSidebar | undefined;
}) {
  const recent = useMaterialHistory()?.items ?? [];
  return (
    <nav
      className="materials-navigation"
      id={sidebar?.id}
      hidden={sidebar?.open === false}
      aria-label={interfaceCopy(area === 'files' ? '文件位置' : '知识分类')}
    >
      <div className="materials-places">
        {visibleSections(area).map(({ key, label, icon, href }) => (
          <Link key={key} to={href} aria-current={key === current ? 'page' : undefined}>
            <NavigationIcon name={icon} active={key === current} />
            {interfaceCopy(label)}
          </Link>
        ))}
      </div>
      {area === 'files' && recent.length > 0 && (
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
    </nav>
  );
}
