import { useState, useEffect, type ComponentProps } from 'react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  WhiteboardDialog,
  WhiteboardSurface,
  useWhiteboardCommands
} from '@keeco/plugins/whiteboard/client';

export type DrawingTab = { key: string; kind: 'whiteboard'; title: string; boardId?: string };
export function useDrawingWorkspace({
  workspaceScope,
  sessionId,
  enabled,
  onError,
  onAsk,
  open,
  registerGuard
}: {
  workspaceScope: string;
  sessionId?: string;
  enabled: boolean;
  onError: (error: string) => void;
  onAsk: (text: string, files?: File[], attachmentIds?: string[], hide?: boolean) => void;
  open: (tab: DrawingTab) => void;
  registerGuard: ComponentProps<typeof WhiteboardSurface>['registerGuard'];
}) {
  const [drawing, setDrawing] = useState<{ scope: string; id?: string }>();
  useEffect(() => setDrawing(undefined), [workspaceScope]);
  const whiteboard = useWhiteboardCommands({
    enabled,
    scope: workspaceScope,
    onOpen: (board) => setDrawing({ scope: workspaceScope, id: board?.id }),
    onError
  });
  return {
    commands: whiteboard.commands,
    overlay: drawing?.scope === workspaceScope && enabled && (
      <WhiteboardDialog
        key={workspaceScope}
        boardId={drawing.id}
        sessionId={sessionId ?? undefined}
        onClose={() => setDrawing(undefined)}

        onAsk={(text, files) => onAsk(text, files)}
      />
    ),
    render(tab: DrawingTab) {
      return (
        <WhiteboardSurface
          boardId={tab.boardId}
          sessionId={sessionId}
          tabKey={tab.key}
          registerGuard={registerGuard}
          onOpen={(id, title) =>
            open({ key: `whiteboard:${id}`, kind: 'whiteboard', boardId: id, title })
          }

          onAsk={(text, files, ids) => onAsk(text, files, ids, true)}
        />
      );
    },
    guide(openFromGuide: (tab: DrawingTab) => void) {
      return whiteboard.available
        ? [
            {
              key: 'whiteboard-new',
              label: interfaceCopy('新建白板'),
              onClick: () => whiteboard.open()
            },
            {
              key: 'whiteboard-open',
              label: interfaceCopy('打开白板'),
              onClick: () =>
                openFromGuide({
                  key: 'whiteboard-library',
                  kind: 'whiteboard',
                  title: interfaceCopy('白板')
                })
            }
          ]
        : [];
    }
  };
}
