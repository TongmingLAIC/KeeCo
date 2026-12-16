import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { UNSAFE_DataRouterContext, useBlocker, type BlockerFunction } from 'react-router-dom';
import { Modal } from '@keeco/components/basic';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import {
  ManagementDraftContext,
  type ManagementDraft,
  type ManagementDraftRegistry
} from '@keeco/shared/auth/managementDrafts';

interface Decision {
  operation: 'close' | 'scope' | 'route' | 'switchTab';
  keys?: ReadonlySet<string>;
  finish: (allow: boolean) => void;
}

const confirmLabels = {
  close: '放弃修改并关闭',
  scope: '放弃修改并切换',
  route: '放弃修改并离开',
  switchTab: '保留草稿并切换'
};

export function ManagementDraftBoundary({
  children,
  enterprise = false,
  currentKey
}: {
  children: ReactNode;
  enterprise?: boolean;
  currentKey: string;
}) {
  const toolbar = useContext(ManagementToolbarContext);
  const router = useContext(UNSAFE_DataRouterContext);
  const [mounted] = useState(() => new Map<string, ManagementDraft>());
  const [retained] = useState(() => new Map<string, { label: string; value: unknown }>());
  const [decision, setDecision] = useState<Decision>();
  const pending = useRef<Decision | undefined>(undefined);
  const approved = useRef(false);
  const [, changed] = useReducer((tick: number) => tick + 1, 0);
  const request = useCallback((next: Decision) => {
    if (pending.current) {
      next.finish(false);
      return;
    }
    pending.current = next;
    setDecision(next);
  }, []);
  function finish(allow: boolean) {
    const current = pending.current;
    pending.current = undefined;
    setDecision(undefined);
    current?.finish(allow);
  }
  useLayoutEffect(
    () => () => {
      pending.current?.finish(false);
      pending.current = undefined;
    },
    []
  );
  const registry: ManagementDraftRegistry = useMemo(
    () => ({
      register(id, draft) {
        mounted.set(id, draft);
        changed();
        return () => {
          mounted.delete(id);
          changed();
        };
      },
      retained,
      changed,
      forget(keys) {
        for (const key of keys) retained.delete(key);
        changed();
      },
      approved: () => approved.current,
      navigate(action) {
        approved.current = true;
        try {
          action();
        } finally {
          approved.current = false;
        }
      },
      async confirm(operation, keys) {
        if (
          ![...mounted.values(), ...Array.from(retained.keys(), (key) => ({ key }))].some(
            (d) => !keys || keys.has(d.key)
          )
        )
          return true;
        return new Promise<boolean>((resolve) => request({ operation, keys, finish: resolve }));
      }
    }),
    [mounted, retained, request]
  );

  const guardRef = toolbar?.draftGuard;
  useLayoutEffect(() => {
    if (!guardRef) return;
    guardRef.current = registry;
    return () => {
      if (guardRef.current === registry) guardRef.current = null;
    };
  }, [guardRef, registry]);

  const hasDrafts = mounted.size + retained.size > 0;
  useEffect(() => {
    if (!hasDrafts) return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [hasDrafts]);
  const affected = [
    ...mounted.values(),
    ...Array.from(retained, ([key, draft]) => ({ key, label: draft.label, saving: false }))
  ].filter((d) => !decision?.keys || decision.keys.has(d.key));
  const saving = affected.some((d) => d.saving);
  const labels = [...new Set(affected.map((d) => d.label))];
  // Editors that already guard navigation keep their route-specific exceptions.
  const ownsRouteGuard = [...mounted.values()].some((d) => d.ownsRouteGuard);
  function routeDecision({
    currentLocation,
    nextLocation
  }: Parameters<BlockerFunction>[0]): RouteDecision | undefined {
    if (
      approved.current ||
      (currentLocation.pathname === nextLocation.pathname &&
        currentLocation.search === nextLocation.search &&
        currentLocation.hash === nextLocation.hash)
    )
      return;
    const nextTenant = new URLSearchParams(nextLocation.search).get('tid');
    const leavesScope =
      currentLocation.pathname.split('/')[1] !== nextLocation.pathname.split('/')[1] ||
      (nextTenant !== null && nextTenant !== toolbar?.tenantId);
    if (leavesScope) return { operation: 'route' };
    const keys = new Set([currentKey]);
    if (mounted.size) return { operation: 'route', keys };
    if (retained.has(currentKey)) return { operation: 'switchTab', keys };
  }
  return (
    <ManagementDraftContext.Provider value={registry}>
      {children}
      {router && hasDrafts && !ownsRouteGuard && (
        <DraftRouteGuard decide={routeDecision} request={request} />
      )}
      <Modal
        open={Boolean(decision)}
        overlaySize="compact"
        className={enterprise ? 'management-draft-confirm' : undefined}
        confirmationTone={
          !enterprise || saving || decision?.operation === 'switchTab' ? undefined : 'danger'
        }
        title={saving ? '正在保存修改' : '有未保存的修改'}
        cancelText={decision?.operation === 'close' ? '保留页面' : '继续编辑'}
        okText={confirmLabels[decision?.operation ?? 'route']}
        okButtonProps={{ danger: decision?.operation !== 'switchTab', disabled: saving }}
        onCancel={() => finish(false)}
        onOk={() => {
          if (!saving) finish(true);
        }}
      >
        {!saving && decision?.operation !== 'switchTab' && (
          <p>放弃后，以下页面的未保存修改将会丢失。</p>
        )}
        <ul>
          {labels.map((label) => (
            <li key={label}>{label}</li>
          ))}
        </ul>
      </Modal>
    </ManagementDraftContext.Provider>
  );
}

type RouteDecision = Pick<Decision, 'operation' | 'keys'>;

function DraftRouteGuard({
  decide,
  request
}: {
  decide: (locations: Parameters<BlockerFunction>[0]) => RouteDecision | undefined;
  request: (decision: Decision) => void;
}) {
  const target = useRef<RouteDecision | undefined>(undefined);
  const blocker = useBlocker((locations) => {
    target.current = decide(locations);
    return Boolean(target.current);
  });
  useEffect(() => {
    if (blocker.state === 'blocked' && target.current)
      request({
        ...target.current,
        finish: (allow) => (allow ? blocker.proceed() : blocker.reset())
      });
  }, [blocker, request]);
  return null;
}
