import type { ReactNode } from 'react';
import type { WorkspaceSearchResult } from '@keeco/contracts/workspace-search';
import { composeContributionHooks, discoverContributions } from '@keeco/shared/pluginUI/discovery';
import type { CapabilitySearchProvider } from '@keeco/shared/pluginUI/workspaceSearch';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useSelfMaasModels, useSelfMaasProviders } from '@keeco/shared/hooks';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { pluginInventory } from '../pages/capabilityInventory';
import { memberEntry, pluginEntries } from '../pages/capabilities/mobileCatalogEntries';
import { usePluginCatalog } from '../pages/usePluginCatalog';

export type CapabilityResult = WorkspaceSearchResult & { icon?: ReactNode };

const useSearchProviders = composeContributionHooks(
  discoverContributions<CapabilitySearchProvider>(
    'workspace.search',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/workspace.search.ts',
      { eager: true, import: 'default' }
    )
  )
);

export function useNativeCapabilityResults(active: boolean, query: string) {
  const { user } = useAuth();
  const language = useInterfaceLanguage();
  const enabled = active && !!authSubjectId(user);
  const catalog = usePluginCatalog(null, false, enabled);
  const options = { enabled, retry: false, staleTime: 0 } as const;
  const term = query.trim().toLocaleLowerCase();
  const extensions = useSearchProviders({
    enabled,
    term,
    unavailable: user?.unavailableFeatures ?? []
  });
  const models = useSelfMaasModels(options);
  const providers = useSelfMaasProviders(options);
  const sources = enabled
    ? [catalog, models, providers, ...extensions.flatMap(({ source }) => (source ? [source] : []))]
    : [];
  const failed = sources.filter((source) => source.isError);
  const items: CapabilityResult[] = [];
  function add(
    kind: string,
    id: string,
    title: string,
    location: string,
    excerpt: string,
    href: string,
    otherMatch = false,
    icon?: ReactNode
  ) {
    const titleMatch = title.toLocaleLowerCase().includes(term);
    if (
      !titleMatch &&
      !otherMatch &&
      ![location, excerpt].join(' ').toLocaleLowerCase().includes(term)
    )
      return;
    items.push({
      id,
      kind,
      category: 'capabilities',
      title,
      location,
      excerpt,
      href,
      icon,
      matchedField: titleMatch ? 'title' : 'content',
      updatedAt: ''
    });
  }
  if (enabled)
    for (const { items: results } of extensions)
      for (const item of results) {
        add(
          item.kind,
          item.id,
          item.title,
          item.location,
          item.excerpt,
          item.href,
          item.otherMatch,
          item.icon
        );
      }
  if (enabled && catalog.isSuccess) {
    const { packages, installations } = catalog.data;
    for (const category of ['skills', 'mcp'] as const) {
      const kind = category === 'skills' ? 'skill' : 'mcp';
      for (const row of pluginInventory(category, packages, installations, language)) {
        const item = memberEntry(category, row);
        add(
          kind,
          item.id,
          item.name,
          kind === 'skill' ? copy('技能') : 'MCP',
          [!item.active && item.status, item.description].filter(Boolean).join(' · '),
          item.href,
          item.matches(term),
          row.member?.icon
        );
      }
    }
    for (const item of pluginEntries(catalog.data, language, false)) {
      add(
        'standard-plugin',
        item.id,
        item.name,
        copy('插件'),
        [!item.active && item.status, item.description].filter(Boolean).join(' · '),
        item.href,
        item.matches(term),
        item.icon
      );
    }
  }
  if (enabled && models.isSuccess && models.isFetchedAfterMount) {
    for (const model of models.data) {
      const name = model.displayName || model.upstreamModelName || model.upstreamModelId;
      add(
        'model',
        model.id,
        name,
        copy('模型'),
        [model.status === 'disabled' && copy('已停用'), model.providerName]
          .filter(Boolean)
          .join(' · '),
        '/settings/models?' + new URLSearchParams({ tab: 'services', q: name, model: model.id }),
        [model.modelId, model.upstreamModelName, model.upstreamModelId]
          .join(' ')
          .toLocaleLowerCase()
          .includes(term)
      );
    }
  }
  if (enabled && providers.isSuccess && providers.isFetchedAfterMount) {
    for (const provider of providers.data)
      add(
        'provider',
        provider.id,
        provider.name,
        copy('模型服务'),
        [provider.status === 'disabled' && copy('已停用'), provider.alias]
          .filter(Boolean)
          .join(' · '),
        '/settings/models?' +
          new URLSearchParams({ tab: 'services', q: provider.name, provider: provider.id })
      );
  }
  items.sort((a, b) => Number(b.matchedField === 'title') - Number(a.matchedField === 'title'));
  return {
    items,
    loading: sources.some((source) => source.isFetching || source.isPending),
    error: failed.length > 0,
    retry() {
      for (const source of failed) void source.refetch();
    }
  };
}

// Legacy search links open authoring pages or discard the selection on redirect.
export function mobileCapabilityHref(item: Pick<WorkspaceSearchResult, 'title' | 'kind' | 'href'>) {
  const path = {
    agent: 'agents',
    workflow: 'workflows',
    skill: 'skills',
    plugin: 'plugins',
    model: 'models'
  };
  if (!Object.hasOwn(path, item.kind)) return item.href;
  return (
    '/market/' + path[item.kind as keyof typeof path] + '?' + new URLSearchParams({ q: item.title })
  );
}
