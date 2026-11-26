import { isPermissionSlot } from '@keeco/shared/pluginUI/permissionControl';
import { permissionSlotRegistry } from '@keeco/shared/pluginUI/permissionControlSlots';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  Component,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode
} from 'react';
import { Button, ContentState } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  type SurfaceProps,
  type Binding,
  type TypedBinding,
  RegistryContext,
  UIAvailabilityContext,
  SignalContext
} from '@keeco/shared/pluginUI/index';
import type { SlotName, SlotOwner } from '@keeco/client-ui';

const empty: readonly Binding[] = [];

const noSubscribe = () => () => {};

class Boundary extends Component<{ children: ReactNode; retry: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <StatusNotice as="p" tone="warning" role="alert">
        {interfaceCopy('视图暂不可用')}{' '}
        <Button type="text" onClick={this.props.retry}>
          {interfaceCopy('重试')}
        </Button>
      </StatusNotice>
    ) : (
      this.props.children
    );
  }
}

function Surface({ binding, props }: { binding: Binding | TypedBinding; props: object }) {
  const [attempt, setAttempt] = useState(0);
  const [RetryView, setRetryView] = useState(() => binding.View as ComponentType<object>);
  const [signal, setSignal] = useState<AbortSignal>();
  useEffect(() => {
    const occurrence = new AbortController();
    setSignal(AbortSignal.any([binding.signal, occurrence.signal]));
    return () => occurrence.abort();
  }, [binding]);
  return (
    <Boundary
      key={attempt}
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
      <SignalContext.Provider value={signal}>
        <Suspense
          fallback={
            <StatusNotice as="span" tone="loading" role="status">
              {interfaceCopy('加载中…')}
            </StatusNotice>
          }
        >
          {signal && !signal.aborted ? <RetryView {...props} /> : null}
        </Suspense>
      </SignalContext.Provider>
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
  let bindings: readonly (Binding | TypedBinding)[];
  try {
    bindings = registry.core
      .select(handle, {
        entryKey,
        installationId,
        bundledPluginKey,
        eligible: (entry) => {
          if (entryId !== undefined && (entry.declaration !== handle.token || entry.id !== entryId))
            return false;
          if (entry.value.signal.aborted) return false;
          // Installed call views may inspect only their own receipts, including during matching.
          if (name === 'session.call' && 'itemId' in owner && !entry.source?.bundledPluginKey) {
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
          return !matches || matches(owner);
        }
      })
      .map((entry) => entry.value);
  } catch {
    return (
      <StatusNotice as="div" tone="error" role="alert">
        {interfaceCopy('插件视图配置冲突，请在插件管理中检查提供方。')}
        {availability?.managementHref ? (
          <a href={availability.managementHref}>{interfaceCopy('插件管理')}</a>
        ) : null}
        {fallback}
      </StatusNotice>
    );
  }
  if (!bindings.length) return fallback;
  const occurrence = JSON.stringify(
    'scopeKey' in owner
      ? [owner.scopeKey]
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
        <Surface key={`${binding.generation}:${occurrence}`} binding={binding} props={owner} />
      ))}
    </>
  );
}

export function PluginSurface({
  slot,
  id,
  unavailableTitle,
  ...props
}: SurfaceProps & { slot: string; id?: string; unavailableTitle?: string }) {
  const registry = useContext(RegistryContext);
  const availability = useContext(UIAvailabilityContext);
  const entries = useSyncExternalStore(
    registry?.subscribe ?? noSubscribe,
    registry?.snapshot ?? (() => empty)
  );
  if (availability && !availability.ready)
    return id ? (
      <StatusNotice as="p" tone="error" role="status">
        {interfaceCopy(availability.error ? '插件状态读取失败' : '正在读取插件状态')}{' '}
        {availability.retry && (
          <Button type="text" onClick={availability.retry}>
            {interfaceCopy('重试')}
          </Button>
        )}
      </StatusNotice>
    ) : null;
  const bindings = entries.filter(
    (entry) =>
      entry.slot === slot && (!id || entry.id === id) && (!entry.matches || entry.matches(props))
  );
  if (!bindings.length) {
    if (!id) return null;
    const message = interfaceCopy('插件已停用或暂不可用');
    const manage = availability?.managementHref && (
      <a href={availability.managementHref}>{interfaceCopy('插件管理')}</a>
    );
    return unavailableTitle ? (
      <ContentState layout="fill" title={unavailableTitle} description={message} actions={manage} />
    ) : (
      <StatusNotice as="p" tone="info" role="status">
        {message} {manage}
      </StatusNotice>
    );
  }
  return (
    <>
      {availability?.error && id ? (
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy('插件状态暂未更新')}{' '}
          <Button type="text" onClick={availability.retry}>
            {interfaceCopy('重试')}
          </Button>
        </StatusNotice>
      ) : null}
      {bindings.map((binding) => (
        <Surface key={`${binding.id}:${binding.generation}`} binding={binding} props={props} />
      ))}
    </>
  );
}
