import { isPermissionSlot } from '@keeco/shared/pluginUI/permissionControl';
import { permissionSlotRegistry } from '@keeco/shared/pluginUI/permissionControlSlots';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  Component,
  lazy,
  Suspense,
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode
} from 'react';
import { Button, ContentState } from '@keeco/components/basic';
import {
  ContentLoadingBoundary,
  useContentLoading
} from '@keeco/components/basic/ContentLoadingBoundary';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  type SurfaceProps,
  type Binding,
  type TypedBinding,
  RegistryContext,
  UIAvailabilityContext,
  SurfaceFailureContext,
  SignalContext
} from '@keeco/shared/pluginUI/index';
import type { SlotName, SlotOwner } from '@keeco/client-ui';
import {
  SessionInstallationsContext,
  type SessionExtensionOwner
} from '@keeco/shared/pluginUI/sessionExtensions';

type SurfaceLayout = 'inline' | 'section' | 'fill';
const empty: readonly Binding[] = [];

const noSubscribe = () => () => {};

function InlineSurfaceLoading() {
  useContentLoading(true);
  return (
    <StatusNotice as="span" tone="loading" role="status">
      {interfaceCopy('加载中…')}
    </StatusNotice>
  );
}

class Boundary extends Component<
  {
    children: ReactNode;
    retry: () => void;
    background: boolean;
    layout: SurfaceLayout;
    silent: boolean;
    onFailure?: () => void;
  },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onFailure?.();
  }
  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.silent) return null;
    const title = interfaceCopy('视图暂不可用');
    return this.props.background ? (
      <LoadFailure title={title} onRetry={this.props.retry} />
    ) : this.props.layout !== 'inline' ? (
      <ContentState
        layout={this.props.layout}
        tone="error"
        title={title}
        actions={
          <Button variant="outlined" onClick={this.props.retry}>
            {interfaceCopy('重试')}
          </Button>
        }
      />
    ) : (
      <StatusNotice as="span" tone="warning" role="alert">
        {title}{' '}
        <Button type="text" onClick={this.props.retry}>
          {interfaceCopy('重试')}
        </Button>
      </StatusNotice>
    );
  }
}

function Surface({
  binding,
  props,
  background = false,
  silent = false,
  layout = 'inline',
  loadingScope
}: {
  binding: Binding | TypedBinding;
  props: object;
  background?: boolean;
  silent?: boolean;
  layout?: SurfaceLayout;
  loadingScope?: 'initial' | 'module';
}) {
  const [attempt, setAttempt] = useState(0);
  const [RetryView, setRetryView] = useState(() => binding.View as ComponentType<object>);
  const [signal, setSignal] = useState<AbortSignal>();
  const lifetime = useRef<AbortController | undefined>(undefined);
  const [retired, setRetired] = useState(false);
  const retire = useCallback(() => {
    lifetime.current?.abort();
    setRetired(true);
  }, []);
  useEffect(() => {
    const occurrence = new AbortController();
    lifetime.current = occurrence;
    const revoke = () => occurrence.abort(binding.signal.reason);
    if (binding.signal.aborted) revoke();
    else
      binding.signal.addEventListener('abort', revoke, { once: true, signal: occurrence.signal });
    setSignal(occurrence.signal);
    return () => occurrence.abort();
  }, [binding]);
  const scopedProps = useMemo(() => {
    if (!silent) return props;
    const owner = props as SessionExtensionOwner;
    const workspace = owner.workspace;
    return workspace
      ? {
          ...owner,
          workspace: {
            ...workspace,
            open: (tab: Parameters<typeof workspace.open>[0]) => {
              if (signal && !signal.aborted) workspace.open(tab);
            },
            ...(workspace.attach && {
              attach: (...args: Parameters<NonNullable<typeof workspace.attach>>) => {
                if (signal && !signal.aborted) workspace.attach?.(...args);
              }
            }),
            hideIfActive: (key: string) => {
              if (signal && !signal.aborted) workspace.hideIfActive(key);
            }
          }
        }
      : owner;
  }, [props, signal, silent]);
  const content = !retired && signal && !signal.aborted ? <RetryView {...scopedProps} /> : null;
  return (
    <Boundary
      key={attempt}
      background={background}
      silent={silent}
      onFailure={silent ? retire : undefined}
      layout={layout}
      retry={() => {
        setRetryView(() =>
          lazy(async () => {
            binding.signal.throwIfAborted();
            const View = await binding.load();
            binding.signal.throwIfAborted();
            return { default: View as ComponentType<object> };
          })
        );
        setAttempt((v) => v + 1);
      }}
    >
      <SurfaceFailureContext.Provider value={silent ? retire : undefined}>
        <SignalContext.Provider value={signal}>
          {silent ? (
            <Suspense fallback={null}>{content}</Suspense>
          ) : !background && layout === 'inline' ? (
            <Suspense fallback={<InlineSurfaceLoading />}>{content}</Suspense>
          ) : (
            <ContentLoadingBoundary layout={layout} mode={loadingScope} enabled={!background}>
              {content}
            </ContentLoadingBoundary>
          )}
        </SignalContext.Provider>
      </SurfaceFailureContext.Provider>
    </Boundary>
  );
}

/** Host outlets consume the declaration handle held by this registry. */
export function SlotOutlet<N extends SlotName>({
  name,
  owner,
  entryKey,
  entryId,
  installationId,
  bundledPluginKey,
  fallback = null
}: {
  name: N;
  owner: SlotOwner<N>;
  entryKey?: string;
  /** Render only the list contribution with this candidate ID, as when someone has chosen it. */
  entryId?: string;
  installationId?: string;
  bundledPluginKey?: string;
  fallback?: ReactNode;
}) {
  const applicationRegistry = useContext(RegistryContext);
  const installations = useContext(SessionInstallationsContext);
  // These contributions either run without a surface or add optional controls to existing chrome.
  const background = name === 'application.runtime' || name === 'composer.actions';
  // Discovery contributes no host UI of its own. Loading or a broken extension
  // must not replace conversation chrome; any owned output has its own boundary.
  const silent = name === 'session.extensions';
  const layout: SurfaceLayout =
    name === 'resource.viewer' || name === 'project.panel' || name === 'files.section'
      ? 'fill'
      : name === 'plugin.settings' || name === 'plugin.model'
        ? 'section'
        : 'inline';
  const reserved = isPermissionSlot(name);
  const registry = reserved ? permissionSlotRegistry() : applicationRegistry;
  const availability = useContext(UIAvailabilityContext);
  useSyncExternalStore(
    registry?.core.subscribe ?? noSubscribe,
    registry?.core.version ?? (() => 0)
  );
  if (!registry || (!reserved && availability && !availability.ready)) return fallback;
  const handle = registry.hostSlots[name];
  if (!handle || (handle.scope === 'session' && !('sessionId' in owner && owner.sessionId)))
    return fallback;
  // Installed clients receive their own call receipts through session.call only.
  const propsFor = (bundledPluginKey?: string) => {
    if (!silent || bundledPluginKey) return owner;
    const { scopeKey, sessionId, workspace } = owner as SessionExtensionOwner;
    return { scopeKey, sessionId, workspace };
  };
  let bindings: readonly (Binding | TypedBinding)[];
  try {
    bindings = registry.core
      .select(handle, {
        entryKey,
        installationId,
        bundledPluginKey,
        ...(silent
          ? { onConflict: (cell: string) => console.error('Ambiguous session extension', cell) }
          : {}),
        eligible: (entry) => {
          if (entryId !== undefined && (entry.declaration !== handle.token || entry.id !== entryId))
            return false;
          if (entry.value.signal.aborted) return false;
          if (
            (name === 'composer.actions' || name === 'resource.viewer') &&
            entry.source?.installationId &&
            !installations.includes(entry.source.installationId)
          )
            return false;
          if (
            silent &&
            !entry.source?.bundledPluginKey &&
            (!entry.source?.installationId ||
              !(owner as SessionExtensionOwner).installationIds?.includes(
                entry.source.installationId
              ))
          )
            return false;
          // Installed call views may inspect only their own receipts, including during matching.
          if (
            (name === 'session.call' || name === 'session.call.status') &&
            'itemId' in owner &&
            !entry.source?.bundledPluginKey
          ) {
            const source = entry.source?.installationId;
            if (
              !source ||
              (owner.installationId
                ? owner.installationId !== source
                : owner.tool !== `plugin.native-${source}`)
            )
              return false;
          }
          const matches = entry.value.matches as ((props: object) => boolean) | undefined;
          try {
            return !matches || matches(propsFor(entry.source?.bundledPluginKey));
          } catch (error) {
            if (!silent) throw error;
            console.error('Session extension matching failed', error);
            return false;
          }
        }
      })
      .map((entry) => entry.value);
  } catch {
    if (silent) return fallback;
    const title = interfaceCopy('插件视图配置冲突，请在插件管理中检查提供方。');
    const manage = availability?.managementHref && (
      <a href={availability.managementHref}>{interfaceCopy('插件管理')}</a>
    );
    if (background) return <LoadFailure title={title} action={manage} />;
    return (
      <StatusNotice as="div" tone="error" role="alert">
        {title}
        {manage}
        {fallback}
      </StatusNotice>
    );
  }
  if (!bindings.length) return fallback;
  const occurrence = JSON.stringify(
    'scopeKey' in owner
      ? [owner.scopeKey, 'sessionId' in owner ? owner.sessionId : undefined]
      : 'project' in owner
        ? [owner.project.id]
        : 'itemId' in owner
          ? // Each conversation item is its own place, such as every tool call row.
            [owner.sessionId, owner.itemId]
          : [owner.sessionId, owner.resourceId, owner.versionRef, owner.description.digest]
  );
  return (
    <>
      {bindings.map((binding) => (
        <Surface
          key={`${binding.generation}:${occurrence}`}
          binding={binding}
          props={propsFor('source' in binding ? binding.source.bundledPluginKey : undefined)}
          background={background}
          silent={silent}
          layout={layout}
          loadingScope={name === 'files.section' ? 'module' : undefined}
        />
      ))}
    </>
  );
}

export function PluginUnavailable({
  unavailableTitle,
  unavailableManagementHref,
  layout = 'fill'
}: {
  unavailableTitle?: string;
  unavailableManagementHref?: string;
  layout?: SurfaceLayout;
}) {
  const availability = useContext(UIAvailabilityContext);
  if (availability && !availability.ready)
    return (
      <ContentState
        layout={layout === 'inline' ? 'section' : layout}
        busy={!availability.error}
        tone={availability.error ? 'error' : 'neutral'}
        title={interfaceCopy(availability.error ? '插件状态读取失败' : '正在读取插件状态')}
        actions={
          availability.error &&
          availability.retry && (
            <Button variant="outlined" onClick={availability.retry}>
              {interfaceCopy('重试')}
            </Button>
          )
        }
      />
    );
  const message = interfaceCopy('插件已停用或暂不可用');
  const manageHref = unavailableManagementHref ?? availability?.managementHref;
  const manage = manageHref && <a href={manageHref}>{interfaceCopy('插件管理')}</a>;
  return unavailableTitle ? (
    <ContentState layout="fill" title={unavailableTitle} description={message} actions={manage} />
  ) : (
    <StatusNotice as="p" tone="info" role="status">
      {message} {manage}
    </StatusNotice>
  );
}

export function PluginSurface({
  slot,
  id,
  unavailableTitle,
  unavailableManagementHref,
  loadingScope,
  ...props
}: SurfaceProps & {
  slot: string;
  id?: string;
  unavailableTitle?: string;
  unavailableManagementHref?: string;
  loadingScope?: 'initial' | 'module';
}) {
  const layout: SurfaceLayout =
    unavailableTitle || slot.startsWith('resource.') || slot === 'market.section'
      ? 'fill'
      : 'inline';
  const registry = useContext(RegistryContext);
  const installations = useContext(SessionInstallationsContext);
  const availability = useContext(UIAvailabilityContext);
  const entries = useSyncExternalStore(
    registry?.subscribe ?? noSubscribe,
    registry?.snapshot ?? (() => empty)
  );
  const fallback = id ? (
    <PluginUnavailable
      layout={layout}
      unavailableTitle={unavailableTitle}
      unavailableManagementHref={unavailableManagementHref}
    />
  ) : null;
  if (availability && !availability.ready) return fallback;
  const bindings = entries.filter(
    (entry) =>
      entry.slot === slot &&
      (!id || entry.id === id) &&
      (!entry.installationId || installations.includes(entry.installationId)) &&
      (!entry.matches || entry.matches(props))
  );
  if (!bindings.length) return fallback;
  return (
    <>
      {availability?.error && id ? (
        <LoadFailure title={interfaceCopy('插件状态暂未更新')} onRetry={availability.retry} />
      ) : null}
      {bindings.map((binding) => (
        <Surface
          key={`${binding.id}:${binding.generation}`}
          binding={binding}
          props={props}
          layout={layout}
          loadingScope={loadingScope}
        />
      ))}
    </>
  );
}
