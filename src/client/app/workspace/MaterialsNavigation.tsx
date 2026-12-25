import { Files, FileText, Paperclip, Smartphone } from 'lucide-react';
import { composeContributionHooks, discoverContributions } from '@keeco/shared/pluginUI/discovery';
import { useFilePanelAvailability } from '@keeco/shared/pluginUI/filePanels';
import type {
  ResourceNavigation,
  ResourceSection
} from '@keeco/shared/pluginUI/resourceNavigation';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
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
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { CatalogMobileNavigation } from './CatalogMobileNavigation';

import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import { fileAccessFailure, type FileEntry } from './FileEntries';
import type { WorkspaceSidebar } from './WorkspaceSidebarContext';
import {
  filePanel,
  fileSections,
  knowledgeSections,
  resourceSection,
  type MaterialArea
} from './materialSections';
export { personalFileHref } from '@keeco/shared/domain/personalFileHref';

type Recent = Pick<FileEntry, 'name' | 'mediaType' | 'updatedAt' | 'sizeBytes'> & { href: string };
export function recentFile(href: string, entry: FileEntry): Recent {
  const { name, mediaType, updatedAt, sizeBytes } = entry;
  return {
    href,
    name,
    mediaType,
    ...(updatedAt ? { updatedAt } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {})
  };
}
const RecentContext = createContext<{
  items: Recent[];
  remember: (row: Recent) => void;
  forget: (entry: Pick<FileEntry, 'kind' | 'id'>) => void;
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
  const forget = useCallback(
    ({ kind, id }: Pick<FileEntry, 'kind' | 'id'>) => {
      const keep = (href: string) => {
        const query = new URLSearchParams(href.split('?')[1]);
        return query.get('fileKind') !== kind || query.get('fileId') !== id;
      };
      save(refs.current.filter(keep));
      setItems((previous) => previous.filter((item) => keep(item.href)));
    },
    [save]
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
          if (entry.id === id && entry.kind === kind) return recentFile(href, entry);
        } catch (error) {
          if (!controller.signal.aborted && fileAccessFailure(error)) forget({ kind, id });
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
  }, [storageKey, forget]);
  const remember = useCallback(
    (row: Recent) => {
      save([row.href, ...refs.current.filter((href) => href !== row.href)].slice(0, 8));
      setItems((previous) =>
        [row, ...previous.filter((item) => item.href !== row.href)].slice(0, 8)
      );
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

const useNavigation = composeContributionHooks(
  discoverContributions<ResourceNavigation>(
    'route.resourceNavigation',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/route.resourceNavigation.ts',
      { eager: true, import: 'default' }
    )
  )
);

type NavigationItem = Pick<ResourceSection, 'key' | 'label' | 'icon' | 'href'> & {
  heading?: string;
  size?: number;
  state?: unknown;
};

function useSections(
  area: MaterialArea,
  current: string
): {
  sections: readonly NavigationItem[];
  selected: string;
  grouped?: boolean;
} {
  const [params] = useSearchParams();
  const { state } = useLocation();
  const native = hostCapability('mobileRuntime');
  const panelAvailable = useFilePanelAvailability();
  const navigation = useNavigation({ area, current, params, native }).find(
    (item) => item !== undefined
  );
  if (navigation) return navigation;
  if (native && area === 'files') {
    const sections = [
      { key: 'self', label: '最近产物', icon: Files },
      { key: 'document', label: '文档', icon: FileText },
      { key: 'attachment', label: '附件', icon: Paperclip }
    ].map((item) => {
      const next = new URLSearchParams({ section: 'self' });
      if (current === 'self') {
        for (const key of ['folderId', 'q', 'layout']) {
          const value = params.get(key);
          if (value) next.set(key, value);
        }
      }
      if (item.key !== 'self') next.set('type', item.key);
      return { ...item, href: '/files?' + next };
    });
    if (hostCapability('deviceActions'))
      sections.push({
        key: 'local',
        label: '本机文件',
        icon: Smartphone,
        href: '/files?section=local'
      });
    const type = params.get('type');
    const selected =
      current === 'self' && (type === 'document' || type === 'attachment') ? type : current;
    return { sections, selected };
  }
  const sections = visibleSections(area).filter(({ key }) => {
    const panel = filePanel(key);
    return !panel || panelAvailable(panel);
  });
  const panel = area === 'files' ? filePanel(current) : undefined;
  const param = panel?.navigationParam;
  const directory = sections.find((item) => item.key === current);
  if (!directory || !param || !panel?.navigationGroups?.length)
    return { sections, selected: current };

  const entries = panel.navigationGroups.flatMap(({ label: heading, items }) =>
    items.map(({ scene, label, icon }, index) => ({
      key: scene ? current + ':' + scene : current,
      label,
      icon,
      state,
      size: scene ? 20 : 24,
      href: scene ? directory.href + '&' + new URLSearchParams({ [param]: scene }) : directory.href,
      ...(index === 0 ? { heading } : {})
    }))
  );
  const active = current + ':' + params.get(param);
  const otherPlaces = sections
    .filter((item) => item !== directory)
    .map((item) => ({
      ...item,
      icon:
        item.key === 'self'
          ? spectrumIcons.folder
          : item.key === 'local'
            ? spectrumIcons.desktop
            : item.icon,
      size: 24
    }));
  return {
    grouped: true,
    sections: [...otherPlaces, ...entries],
    selected: entries.some((item) => item.key === active) ? active : current
  };
}

/** Flat section chips for the session window's materials main tab. */
const visibleSection = (item: { key: string }) =>
  item.key !== 'local' || Boolean(readHostBridge()?.localFiles);

export function MaterialCategories({
  current,
  onClick
}: {
  current: string;
  onClick?: (href: string) => void;
}) {
  return (
    <>
      {[...fileSections, ...knowledgeSections].filter(visibleSection).map(({ key, label, href, icon: Icon }) => (
        <Link
          key={key}
          to={href}
          aria-current={key === current ? 'page' : undefined}
          onClick={() => onClick?.(href)}
        >
          <Icon size={20} />
          {interfaceCopy(label)}
        </Link>
      ))}
    </>
  );
}

export function MaterialsMobileHead({
  area,
  current,
  owner = 'workspace'
}: {
  area: MaterialArea;
  current: string;
  owner?: 'page' | 'workspace';
}) {
  const { sections, selected } = useSections(area, current);
  const [params] = useSearchParams();
  if (area === 'knowledge' && resourceSection(current)?.hideMobileNavigation?.(params, owner))
    return null;
  return (
    <CatalogMobileNavigation
      label={interfaceCopy(area === 'files' ? '文件位置' : '知识分类')}
      current={selected}
      className={
        area === 'files'
          ? 'materials-mobile-head mobile-file-tabs'
          : 'materials-mobile-head mobile-knowledge-tabs'
      }
    >
      {sections.map(({ key, label, href, state }) => (
        <Link
          key={key}
          to={href}
          state={state}
          aria-current={key === selected ? 'page' : undefined}
        >
          {interfaceCopy(
            area === 'knowledge'
              ? (resourceSection(key)?.mobileLabel ?? label)
              : key === 'self'
                ? '最近产物'
                : label
          )}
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
  const { sections, selected, grouped } = useSections(area, current);
  return (
    <nav
      className="materials-navigation"
      data-grouped={grouped}
      id={sidebar?.id}
      hidden={sidebar?.open === false}
      aria-label={interfaceCopy(area === 'files' ? '文件位置' : '知识分类')}
    >
      <h2>{interfaceCopy(area === 'files' ? '文件' : '知识')}</h2>
      <div className="materials-places">
        {sections.map(({ key, label, icon: Icon, href, size, heading, state }) => (
          <Fragment key={key}>
            {heading && <h3>{interfaceCopy(heading)}</h3>}
            <Link to={href} state={state} aria-current={key === selected ? 'page' : undefined}>
              <Icon
                data-icon={key}
                data-active={key === selected || undefined}
                size={size ?? 17}
                strokeWidth={1.7}
                aria-hidden
              />
              {interfaceCopy(label)}
            </Link>
          </Fragment>
        ))}
      </div>
      {area === 'files' && !grouped && recent.length > 0 && (
        <div className="materials-recent">
          <h2>{interfaceCopy('最近')}</h2>
          {recent.map((item) => (
            <Link key={item.href} to={item.href} title={item.name}>
              <FileTypeIcon name={item.name} line size={16} />
              <span>{item.name}</span>
            </Link>
          ))}
        </div>
      )}
    </nav>
  );
}
