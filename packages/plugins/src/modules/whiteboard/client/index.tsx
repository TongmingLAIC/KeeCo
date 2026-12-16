import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Context, Service } from '@keeco/cordis';
import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { Pencil } from 'lucide-react';
import { Modal } from '@keeco/components/basic';
import { apiGet, apiCommand } from '@keeco/shared/api/client';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import type { AgentInputComposerCommand } from '@keeco/components/advanced/AgentInputComposer';
import type { WhiteboardEditorProps } from './Editor';
import type { WhiteboardLibraryPosition } from './library';
export type { WhiteboardEditorProps } from './Editor';

declare module '@keeco/cordis' {
  interface Context {
    whiteboardUI: WhiteboardUIRegistry;
  }
}
const drawingCommands = [
  {
    id: 'whiteboard',
    command: '/whiteboard',
    name: '白板',
    description: '绘制草图'
  }
] as const;

export class WhiteboardUIRegistry extends Service {
  commands: readonly {
    id: string;
    command: string;
    name: string;
    description: string;
  }[] = [];
  load?: () => Promise<typeof import('./Editor')>;
  constructor(ctx: Context) {
    super(ctx, 'whiteboardUI');
  }
}
export async function createWhiteboardUI() {
  const root = new Context();
  const registry = new WhiteboardUIRegistry(root);
  const fiber = root.plugin({
    name: 'keeco-whiteboard-ui',
    inject: ['whiteboardUI'],
    apply(ctx: Context) {
      ctx.effect(() => {
        registry.load = () => import('./Editor');
        registry.commands = drawingCommands;
        return () => {
          registry.load = undefined;
          registry.commands = [];
        };
      });
    }
  });
  await fiber;
  return { version: '0.1.0', registry, dispose: () => fiber.dispose() };
}
let runtime: ReturnType<typeof createWhiteboardUI> | undefined;
const Editor = lazy(async () => {
  const current = await (runtime ??= createWhiteboardUI());
  if (!current.registry.load) throw new Error('白板插件暂不可用。');
  return current.registry.load();
});
class WhiteboardBoundary extends Component<{ children: ReactNode }, { error?: string }> {
  state: { error?: string } = {};
  static getDerivedStateFromError(error: Error) {
    return { error: error.message };
  }
  render() {
    return this.state.error ? (
      <StatusNotice as="p" tone="error" role="alert">
        白板加载失败：{this.state.error}。其他会话功能仍可使用。
      </StatusNotice>
    ) : (
      this.props.children
    );
  }
}
export function WhiteboardSurface(props: WhiteboardEditorProps) {
  const libraryPosition = useRef<WhiteboardLibraryPosition>({ pages: 1, scrollTop: 0 });
  return (
    <WhiteboardBoundary key={props.boardId ?? 'library'}>
      <Suspense fallback={<ContentState busy title={'正在加载白板…'} />}>
        <Editor
          key={props.boardId ?? 'library'}
          {...props}
          libraryPosition={props.libraryPosition ?? libraryPosition}
        />
      </Suspense>
    </WhiteboardBoundary>
  );
}

/** Composer hosts share the same editor and its unsaved-work guard. */
export function WhiteboardDialog({
  boardId,
  sessionId,
  onAsk,
  onClose
}: {
  boardId?: string;
  sessionId?: string;
  onAsk: WhiteboardEditorProps['onAsk'];
  onClose: () => void;
}) {
  const [currentId, setCurrentId] = useState(boardId);
  const guard = useRef<(() => boolean | Promise<boolean>) | undefined>(undefined);
  const registerGuard = useCallback<WhiteboardEditorProps['registerGuard']>((_key, next) => {
    guard.current = next;
  }, []);
  return (
    <Modal
      open
      title="白板"
      overlaySize="square"
      bodyLayout="canvas"
      headerHidden
      centered
      transitionName=""
      maskTransitionName=""
      footer={null}
      destroyOnHidden
      mask={{ closable: false }}
      onCancel={() => {
        void Promise.resolve(guard.current?.() ?? true).then((allow) => {
          if (allow) onClose();
        });
      }}
    >
      <WhiteboardSurface
        boardId={currentId}
        sessionId={sessionId}
        tabKey="whiteboard-dialog"
        presentation="dialog"
        registerGuard={registerGuard}
        onOpen={(id) => setCurrentId(id)}
        onAsk={(text, files, attachmentIds) => {
          onAsk(text, files, attachmentIds);
          onClose();
        }}
      />
    </Modal>
  );
}
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    void runtime?.then((r) => r.dispose());
  });

/** The UI plugin owns its input contributions; the host only supplies workspace navigation. */
export function useWhiteboardCommands({
  enabled: requestedEnabled,
  scope,
  onOpen,
  onError
}: {
  enabled: boolean;
  scope: string;
  onOpen: (board?: { id: string; title: string }) => void;
  onError: (message: string) => void;
}) {
  const enabled = useHostFeature('whiteboards') && requestedEnabled;
  const [pending, setPending] = useState(false);
  const creating = useRef<AbortController | undefined>(undefined);
  const currentScope = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    currentScope.current = enabled ? scope : undefined;
    setPending(false);
    return () => {
      currentScope.current = undefined;
      creating.current?.abort();
      creating.current = undefined;
    };
  }, [enabled, scope]);
  const open = async () => {
    if (!enabled || currentScope.current !== scope || creating.current) return;
    const controller = new AbortController();
    creating.current = controller;
    const { signal } = controller;
    setPending(true);
    try {
      const capability = await apiGet<{ available: boolean }>('/api/v1/whiteboards/capabilities', {
        signal
      });
      if (signal.aborted) return;
      if (capability.available !== true)
        throw new Error('白板插件暂不可用，请在插件设置中检查后重试。');
      const { registry } = await (runtime ??= createWhiteboardUI());
      if (signal.aborted) return;
      if (!registry.load) throw new Error('白板插件暂不可用，请重新打开白板。');
      const board = await apiCommand<{ id: string; title: string }>(
        '/api/v1/whiteboards',
        { title: '未命名白板' },
        { signal }
      );
      if (!signal.aborted) onOpen(board);
    } catch (error) {
      if (!signal.aborted)
        onError(error instanceof Error ? error.message : '白板创建失败，请重试。');
    } finally {
      if (creating.current === controller) {
        creating.current = undefined;
        setPending(false);
      }
    }
  };
  const commands: AgentInputComposerCommand[] = enabled
    ? drawingCommands.map((definition) => ({
        ...definition,
        icon: Pencil,
        pending,
        pendingName: '正在打开…',
        disabled: pending,
        onExecute: open
      }))
    : [];
  return { available: enabled, commands, open };
}
