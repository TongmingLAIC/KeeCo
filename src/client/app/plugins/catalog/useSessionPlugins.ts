import {
  createElement,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction
} from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  sessionPluginSelectionKey,
  storedBuiltinPackageName,
  type SessionPluginSelection
} from '@keeco/contracts';
import type { AgentInputComposerPluginOption } from '@keeco/components/advanced/AgentInputComposer';
import { queryKeys } from '../../../shared/hooks/queryKeys';
import { apiGet } from '../../../shared/api/client';
import type { ExecutionPluginCatalogItemView } from '../../../shared/api/types';
import { useAuth } from '../../../shared/auth';
import { authSubjectId } from '../../../shared/auth/subject';
import { useAssetDisplay } from '../../../shared/assetLocalization';
import {
  homeRecentScope,
  recordHomeUsage,
  type HomeRecentEntry
} from '../../../shared/systemAppearance/homeRecentUsage';
import { interfaceCopy as copy } from '../../../shared/interfaceCopy';
import { useKnowledgeSessionOptions } from '@keeco/plugins/knowledge-subscription/client';
import { PluginIdentityIcon } from './PluginIdentityIcon';
import { isLegacyAuthoringSelection } from './authoringIdentity';
import { executionItemToDisplay } from './display';
import { SessionPluginComposer } from './SessionPluginComposer';

export interface SessionPluginMention extends AgentInputComposerPluginOption {
  packageKey?: string | undefined;
  installationId?: string | undefined;
  source?: string | undefined;
  /** Current catalog artwork, ahead of a shortcut remembered from an older release. */
  icon?: string | undefined;
}

function availableSelection(
  entries: readonly ExecutionPluginCatalogItemView[],
  selection: SessionPluginSelection
) {
  const live = entries.find(
    (entry) =>
      entry.selectable &&
      entry.selection &&
      sessionPluginSelectionKey(entry.selection) === sessionPluginSelectionKey(selection)
  )?.selection;
  if (!live || selection.operations.some((operation) => !live.operations.includes(operation)))
    return;
  if ('installationId' in selection && 'installationId' in live) {
    if (selection.versionPolicy === 'pinned' && selection.controlVersion !== live.controlVersion)
      return;
    return { ...selection, controlVersion: live.controlVersion };
  }
  return selection;
}

export function sessionPluginIdentity(item: ExecutionPluginCatalogItemView) {
  const selection = item.selection;
  if (!selection) return;
  const packageKey =
    item.packageKey ?? ('cordis' in selection ? selection.cordis.packageKey : undefined);
  if (!packageKey) return;
  return {
    packageKey: storedBuiltinPackageName(packageKey),
    installationId:
      'installationId' in selection ? selection.installationId : item.installationHandle
  };
}

function pluginUsage(item: ExecutionPluginCatalogItemView): HomeRecentEntry | undefined {
  if (isLegacyAuthoringSelection(item.selection)) return;
  const identity = sessionPluginIdentity(item);
  return identity && { kind: 'plugin', ...identity };
}

export function useSessionPluginCatalog(enabled: boolean) {
  const { user, status } = useAuth();
  const subject = authSubjectId(user);
  return useQuery({
    queryKey: [...queryKeys.sessionPluginCatalog.current, subject, user?.tenantId],
    enabled: status === 'authenticated' && Boolean(subject) && enabled,
    queryFn: ({ signal }) =>
      apiGet<{ items: ExecutionPluginCatalogItemView[] }>('/api/v1/session-plugins', { signal }),
    retry: false
  });
}

export function useSessionPlugins(
  selected: SessionPluginSelection[],
  setSelected: Dispatch<SetStateAction<SessionPluginSelection[]>>,
  disabledReason?: string,
  website?: { open(url: string, reveal: boolean): Promise<string>; onError(message: string): void },
  loadMentions = false
) {
  const { user, status } = useAuth();
  const display = useAssetDisplay();
  const [editing, setEditing] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const subject = authSubjectId(user);
  const owner = JSON.stringify([subject, user?.tenantId]);
  const activeOwner = useRef(owner);
  activeOwner.current = owner;
  const latest = useRef(selected);
  latest.current = selected;
  const authenticated = status === 'authenticated' && Boolean(subject);
  const catalog = useSessionPluginCatalog(loadMentions || editing || browsing || !!selected.length);
  const items = useMemo(
    () => (catalog.data?.items ?? []).map((item) => display(item)),
    [catalog.data?.items, display]
  );
  const current = useMemo(
    () => selected.map((pin) => availableSelection(items, pin) ?? pin),
    [selected, items]
  );
  const choices = useMemo(
    () => items.filter((item) => item.selection && item.selectable && !item.defaultForSession),
    [items]
  );
  const { isPending, isError, refetch } = catalog;
  const panel = useMemo(
    () =>
      createElement(SessionPluginComposer, {
        open: editing,
        onClose: () => setEditing(false),
        items,
        selected: current,
        onChange: setSelected,
        loading: isPending,
        error: isError ? copy('插件目录读取失败，请重试。') : undefined,
        onReload: () => void refetch()
      }),
    [editing, items, current, setSelected, isPending, isError, refetch]
  );
  const reportWebsiteError = (error: unknown) => {
    if (activeOwner.current === owner)
      website?.onError(error instanceof Error ? error.message : copy('网页打开失败'));
  };
  const openMention = (item: ExecutionPluginCatalogItemView, operations: string[]) => {
    if (!authenticated || disabledReason || !item.selection) return;
    const alreadySelected = selected.some(
      (pin) => sessionPluginSelectionKey(pin) === sessionPluginSelectionKey(item.selection!)
    );
    if (!alreadySelected && selected.length >= 32) return;
    add(item.selection, operations);
    if (website && item.browserStartUrl)
      void website
        .open(item.browserStartUrl, true)
        .then(() => {
          const usage = pluginUsage(item);
          if (usage) recordHomeUsage(homeRecentScope(user), [usage]);
        })
        .catch(reportWebsiteError);
  };
  const add = (
    value: SessionPluginSelection,
    operations: string[],
    config?: Extract<SessionPluginSelection, { cordis: unknown }>['config']
  ) => {
    if (!authenticated || disabledReason) return;
    const key = sessionPluginSelectionKey(value);
    setSelected((pins) => {
      const index = pins.findIndex((pin) => sessionPluginSelectionKey(pin) === key);
      const overrides = config && 'cordis' in value ? { config } : {};
      if (index < 0)
        return pins.length < 32 ? [...pins, { ...value, ...overrides, operations }] : pins;
      const old = pins[index]!;
      const next = availableSelection(items, old);
      if (!next) return pins;
      return pins.map((pin, i) =>
        i === index
          ? {
              ...next,
              ...overrides,
              operations: [...new Set([...next.operations, ...operations])]
            }
          : pin
      );
    });
  };
  const planOptions = useKnowledgeSessionOptions(choices, current, browsing, !!disabledReason, add);
  const mentionChoices = choices.filter((item) => !isLegacyAuthoringSelection(item.selection));
  const mentions: SessionPluginMention[] = mentionChoices.map((item) => {
    const value = item.selection!;
    const id = sessionPluginSelectionKey(value);
    const identity = sessionPluginIdentity(item);
    return {
      id,
      name: item.name,
      description: item.summary,
      packageKey: identity?.packageKey,
      installationId: 'installationId' in value ? value.installationId : item.installationHandle,
      source: item.providerName,
      icon: item.cordisDocument?.product.icon ?? item.icon,
      disabled: !!disabledReason,
      selected: selected.some((pin) => sessionPluginSelectionKey(pin) === id),
      onSelect: () => openMention(item, value.operations)
    };
  });
  const references = selected.map((pin) => {
    const id = sessionPluginSelectionKey(pin);
    const item = items.find(
      (row) => row.selection && sessionPluginSelectionKey(row.selection) === id
    );
    const operations = [
      ...new Set([
        ...(item?.selection?.operations ?? []),
        ...(item?.abilities ?? []).map((ability) => ability.id),
        ...pin.operations
      ])
    ];
    return {
      id,
      name: item?.name ?? ('cordis' in pin ? pin.cordis.packageKey : copy('不可用插件')),
      mark: item
        ? createElement(PluginIdentityIcon, { product: executionItemToDisplay(item).product })
        : undefined,
      summary: item?.summary ?? (catalog.isError ? copy('插件目录读取失败，请重试。') : undefined),
      version: item?.cordisDocument?.release?.version,
      publisher: item?.providerName,
      capabilities: operations.map((operation) => ({
        id: operation,
        name:
          item?.abilities?.find((ability) => ability.id === operation)?.pendingTitle ??
          operation.slice(operation.lastIndexOf('#') + 1),
        selected: pin.operations.includes(operation)
      })),
      onRemove: () => setSelected((pins) => pins.filter((p) => sessionPluginSelectionKey(p) !== id))
    };
  });
  // Preserve mention-only sends without putting generated text back in the editor.
  const selectionPrompt = references.map((ref) => '@' + ref.name).join(' ');
  return {
    current,
    catalogReady: catalog.isSuccess,
    mentions,
    mentionsLoading: catalog.isPending,
    async validate(
      onWebsite?: (resourceId: string) => void,
      onUsage?: (entry: HomeRecentEntry) => void
    ) {
      if (!selected.length) return [];
      if (!authenticated || disabledReason)
        throw new Error(disabledReason ?? copy('请登录后检查插件。'));
      const result = await catalog.refetch();
      if (activeOwner.current !== owner || latest.current !== selected)
        throw new Error(copy('插件选择已更改，请再次发送。'));
      if (result.error || !result.data) throw new Error(copy('插件目录读取失败，请重试。'));
      const verified = selected.map((pin) => {
        const live = availableSelection(result.data.items, pin);
        if (!live) throw new Error(copy('所选插件或操作已不可用，请重新选择。'));
        return live;
      });
      const keys = new Set(verified.map(sessionPluginSelectionKey));
      const used = result.data.items.filter(
        (item) => item.selection && keys.has(sessionPluginSelectionKey(item.selection))
      );
      if (website) {
        const urls = used.map((item) => item.browserStartUrl);
        for (const url of new Set(urls)) {
          if (url) {
            const resourceId = await website.open(url, false);
            onWebsite?.(resourceId);
          }
        }
        if (activeOwner.current !== owner || latest.current !== selected)
          throw new Error(copy('插件选择已更改，请再次发送。'));
      }
      if (onUsage)
        for (const item of used) {
          const usage = pluginUsage(display(item));
          if (usage) onUsage(usage);
        }
      return verified;
    },
    control: {
      count: selected.length,
      label: copy('插件'),
      detail: copy('编辑会话插件组合'),
      disabled: !authenticated,
      onOpen: () => setEditing(true),
      references,
      selectionPrompt,
      palette: {
        loading: authenticated && catalog.isPending,
        error: catalog.isError ? copy('插件目录读取失败，请重试。') : undefined,
        onBrowse: setBrowsing,
        onRetry: () => void catalog.refetch(),
        plugins: [...planOptions, ...mentions],
        operations: [
          ...planOptions,
          ...choices.flatMap((item) => {
            const value = item.selection!;
            const key = sessionPluginSelectionKey(value);
            return value.operations.map((op) => ({
              id: JSON.stringify([key, op]),
              name:
                item.name +
                ' · ' +
                (item.abilities?.find((ability) => ability.id === op)?.pendingTitle ??
                  op.slice(op.lastIndexOf('#') + 1)),
              description: item.summary,
              disabled: !!disabledReason,
              selected: selected.some(
                (pin) => sessionPluginSelectionKey(pin) === key && pin.operations.includes(op)
              ),
              onSelect: () => openMention(item, [op])
            }));
          })
        ]
      },
      panel
    }
  };
}
