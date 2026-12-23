import { useCallback, useContext, useEffect, useId, useRef } from 'react';
import {
  UNSAFE_DataRouterContext,
  UNSAFE_DataRouterStateContext,
  type BlockerFunction
} from 'react-router-dom';
import { App } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

type Props = {
  active: boolean;
  canLeave: () => boolean | Promise<boolean>;
  flush?: () => Promise<void>;
};

/** Data-router navigation joins the editor's existing unsaved-change guard. */
export function DocumentNavigationGuard(props: Props) {
  const router = useContext(UNSAFE_DataRouterContext);
  return router && props.active ? <NavigationBlocker {...props} /> : null;
}

function NavigationBlocker({ active, canLeave, flush }: Props) {
  const { message } = App.useApp();
  const messageKey = useId();
  const blockerKey = useId();
  const routerContext = useContext(UNSAFE_DataRouterContext);
  const routerState = useContext(UNSAFE_DataRouterStateContext);
  const router = routerContext?.router;
  const actions = useRef({ canLeave, flush });
  actions.current = { canLeave, flush };
  const shouldBlock = useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) => {
      if (!active) return false;
      if (currentLocation.pathname !== nextLocation.pathname) return true;
      const current = new URLSearchParams(currentLocation.search);
      const next = new URLSearchParams(nextLocation.search);
      return [
        'project',
        'fileId',
        'fileKind',
        'folderId',
        'section',
        'documentId',
        'attachmentId'
      ].some((key) => current.get(key) !== next.get(key));
    },
    [active]
  );
  // Activity reconnects effects while preserving state. Register and remove the
  // same stable key together so a hidden/resumed page cannot orphan a blocker.
  useEffect(() => {
    if (!router) return;
    router.getBlocker(blockerKey, shouldBlock);
    return () => router.deleteBlocker(blockerKey);
  }, [router, blockerKey, shouldBlock]);
  const blocker = routerState?.blockers.get(blockerKey);
  useEffect(() => {
    if (blocker?.state !== 'blocked') return;
    let active = true;
    void Promise.resolve()
      .then(() => actions.current.canLeave())
      .then(async (allowed) => {
        if (!active) return;
        if (!allowed) {
          blocker.reset();
          return;
        }
        if (actions.current.flush) {
          void message.loading({
            key: messageKey,
            content: interfaceCopy('正在保存，完成后将切换页面…'),
            duration: 0
          });
          await actions.current.flush();
        }
        if (active) blocker.proceed();
      })
      .catch(() => {
        if (!active) return;
        blocker.reset();
        void message.error(interfaceCopy('未能完成页面切换，当前内容已保留，请重试。'));
      })
      .finally(() => message.destroy(messageKey));
    return () => {
      active = false;
      message.destroy(messageKey);
    };
  }, [blocker, message, messageKey]);
  return null;
}
