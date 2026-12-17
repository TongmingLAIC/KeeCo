import { withHostFeature } from '@keeco/components/advanced/HostFeatureBoundary';
import { useCallback, useContext, useEffect, useRef, type RefObject } from 'react';
import {
  UNSAFE_DataRouterContext,
  useBlocker,
  useLocation,
  useNavigate,
  useSearchParams
} from 'react-router-dom';
import { Button } from '@keeco/components/basic';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { WhiteboardSurface, type WhiteboardEditorProps } from '@keeco/plugins/whiteboard/client';
import './WhiteboardsPage.css';

function NavigationGuard({
  canReplace,
  guard,
  handoff
}: {
  handoff: RefObject<boolean>;
  canReplace: RefObject<(() => boolean) | undefined>;
  guard: RefObject<(() => boolean | Promise<boolean>) | undefined>;
}) {
  const desktop = useDesktopWindow();
  const blocker = useBlocker(
    ({ nextLocation }) =>
      !handoff.current &&
      desktop?.foreground !== false &&
      !(canReplace.current?.() ?? true) &&
      !desktop?.preservesDestination(nextLocation.pathname, nextLocation.search)
  );
  useEffect(() => {
    if (blocker.state === 'blocked') {
      void guard.current?.();
      blocker.reset();
    }
  }, [blocker, guard]);
  return null;
}

/** Direct entry to the original library/editor; opening never creates content. */
function WhiteboardsPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const desktop = useDesktopWindow();
  const handoff = useRef(false);
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  const canReplace = useRef<(() => boolean) | undefined>(undefined);
  const guard = useRef<(() => boolean | Promise<boolean>) | undefined>(undefined);
  const register = useCallback<WhiteboardEditorProps['registerGuard']>((_key, next, can) => {
    guard.current = next;
    canReplace.current = can;
  }, []);
  const boardId = params.get('board') || undefined;
  const entry = location.state as { returnTo?: unknown; create?: boolean } | null;
  const candidate = entry?.returnTo;
  const returnTo =
    typeof candidate === 'string' && /^\/market(?:[/?]|$)/.test(candidate)
      ? candidate
      : '/market/plugins';
  const openCreate = !boardId && entry?.create === true;
  const libraryState = openCreate ? { returnTo } : location.state;
  const leave = async (path: string) => {
    if (await (guard.current?.() ?? true)) void navigate(path);
  };
  return (
    <section className="whiteboards-page">
      {dataRouter && <NavigationGuard canReplace={canReplace} guard={guard} handoff={handoff} />}
      <nav aria-label="白板导航">
        <Button type="text" onClick={() => void leave(returnTo)}>
          返回插件目录
        </Button>
        {boardId && (
          <Button
            type="text"
            onClick={() =>
              void Promise.resolve(guard.current?.() ?? true).then((allow) => {
                if (allow) setParams({}, { state: location.state });
              })
            }
          >
            白板目录
          </Button>
        )}
      </nav>
      <div className="whiteboards-page-content">
        <WhiteboardSurface
          boardId={boardId}
          openCreate={openCreate}
          tabKey="whiteboards-library"
          registerGuard={register}
          onDirtyChange={(dirty) =>
            desktop?.setCloseWarning(dirty ? '白板尚有未保存内容。' : undefined)
          }
          onOpen={(id) => {
            if (id !== boardId) setParams({ board: id }, { state: libraryState });
          }}
          onAsk={(text, files, attachmentIds) => {
            handoff.current = true;
            void Promise.resolve(
              navigate('/', { state: { whiteboardPrefill: { text, files, attachmentIds } } })
            ).finally(() => {
              handoff.current = false;
            });
          }}
        />
      </div>
    </section>
  );
}

export default withHostFeature(WhiteboardsPage, 'whiteboards');
