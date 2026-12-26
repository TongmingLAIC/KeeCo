import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { apiGet } from '@keeco/shared/api/client';
import { useInstalledSkillCatalog } from '@keeco/shared/api/installedSkillCatalog';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { capabilitySections } from '../../workspace/capabilitySections';
import { savedService } from '../../model-services/serviceDirectory';
import { useMcpRegistry } from '../McpRegistry';
import { usePluginCatalog } from '../usePluginCatalog';

/** The one management view every category title row links to; tabs switch inside it. */
export const installedManagementTabs = ['plugins', 'skills', 'mcp', 'models'] as const;
export type InstalledManagementTab = (typeof installedManagementTabs)[number];

export function installedManagementHref(tab: InstalledManagementTab, search = '') {
  return `/market/${tab}?view=installed${search ? '&' + search.replace(/^\?/, '') : ''}`;
}

/**
 * Installed counts for the management tabs. Every query already backs a page of
 * the catalog, so React Query dedupes the requests when a page also mounts it.
 */
export function useInstalledCapabilityCounts(enabled: boolean) {
  const plugins = usePluginCatalog(null, false, enabled);
  const skills = useInstalledSkillCatalog(enabled);
  const mcp = useMcpRegistry(enabled);
  const providers = useQuery({
    enabled,
    queryKey: ['self-maas-providers'],
    queryFn: ({ signal }) =>
      apiGet<unknown>('/api/self/v1/maas/providers', { signal }).then(
        (rows) => {
          const list = Array.isArray(rows)
            ? rows
            : rows && typeof rows === 'object'
              ? ((rows as { data?: unknown[] }).data ?? [])
              : [];
          return list;
        },
        () => []
      ),
    retry: false
  });
  return {
    counts: {
      plugins: new Set((plugins.data?.installations ?? []).map((row) => row.revision.packageKey))
        .size,
      skills: skills.data ? skills.data.data.length : 0,
      mcp: (mcp.data?.entries ?? []).filter((entry) => entry.kind !== 'discovered').length,
      models: (providers.data ?? []).filter((provider) => savedService(provider as never)).length
    },
    loading: plugins.isPending || skills.isPending || mcp.isPending || providers.isPending
  };
}

/** The management tab row: four categories, each labelled with its installed count. */
export function InstalledCapabilityTabs({
  category,
  counts,
  onChange
}: {
  category: InstalledManagementTab;
  counts: Record<InstalledManagementTab, number>;
  onChange: (tab: InstalledManagementTab) => void;
}) {
  return (
    <ViewTabs
      id="installed-capability-tabs"
      label={copy('已安装能力')}
      value={category}
      onChange={onChange}
      items={installedManagementTabs.map((key) => ({
        key,
        label: (
          <>
            {copy(capabilitySections.find((section) => section.key === key)!.label)}
            <span className="installed-tab-count">{counts[key]}</span>
          </>
        )
      }))}
    />
  );
}

/**
 * A bar that rests in its natural row until the page scrolls past it, then pins
 * to the top of the capabilities scroller and tightens. The sentinel before the
 * bar drives the pinned state; only CSS transitions animate between the two.
 */
export function CatalogAnchorBar({ bar }: { bar: ReactNode }) {
  const sentinel = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(false);
  useLayoutEffect(() => {
    const node = sentinel.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1]!;
        setPinned(!entry.isIntersecting && entry.boundingClientRect.top < 1);
      },
      {
        root:
          node.closest('.capabilities-content') ??
          node.closest('.pro-page-body') ??
          node.closest('.application-store'),
        threshold: 0
      }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const tabs = barRef.current?.querySelector<HTMLElement>('.keeco-view-tabs');
    if (!tabs) return;
    const reveal = () => {
      const active = tabs.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!active) return;
      const view = tabs.getBoundingClientRect();
      const tab = active.getBoundingClientRect();
      if (tab.left < view.left) tabs.scrollLeft -= view.left - tab.left;
      else if (tab.right > view.right) tabs.scrollLeft += tab.right - view.right;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(tabs);
    return () => observer.disconnect();
  });
  return (
    <>
      <div className="catalog-anchor-sentinel" ref={sentinel} aria-hidden />
      <div className="catalog-anchor-bar" ref={barRef} data-pinned={pinned || undefined}>
        {bar}
      </div>
    </>
  );
}
