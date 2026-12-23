import { WhiteboardDialog, useWhiteboardCommands } from '@keeco/plugins/whiteboard/client';
import { useRef, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
export function useWhiteboardHome() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [drawingError, setDrawingError] = useState('');
  const [drawing, setDrawing] = useState<{ id: string; title: string }>();
  const [drawingPrefill, setDrawingPrefill] = useState<{
    text: string;
    files?: File[];
    attachmentIds?: string[];
    key: string;
  }>();
  const drawingSequence = useRef(0);
  useEffect(() => {
    const request = location.state?.whiteboardPrefill;
    if (!request || typeof request.text !== 'string') return;
    setDrawingPrefill({ ...request, key: `whiteboard-route-${++drawingSequence.current}` });
    const state = { ...location.state };
    delete state.whiteboardPrefill;
    void navigate(location.pathname + location.search, { replace: true, state });
  }, [location.pathname, location.search, location.state, navigate]);
  const whiteboard = useWhiteboardCommands({
    enabled: Boolean(user),
    scope: (authSubjectId(user) ?? user?.id ?? 'guest') + ':new',
    onOpen: (board) => {
      setDrawingError('');
      setDrawing(board);
    },
    onError: setDrawingError
  });

  return {
    commands: whiteboard.commands,
    error: drawingError,
    prefill: drawingPrefill,
    clear: () => setDrawingPrefill(undefined),
    overlay: drawing && (
      <WhiteboardDialog
        boardId={drawing.id}
        onClose={() => setDrawing(undefined)}
        onAsk={(text, files, attachmentIds) =>
          setDrawingPrefill({
            text,
            files,
            attachmentIds,
            key: `whiteboard-use-${++drawingSequence.current}`
          })
        }
      />
    )
  };
}
