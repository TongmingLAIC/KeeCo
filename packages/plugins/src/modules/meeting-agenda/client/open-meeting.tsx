import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { AgendaTodoBacklinks } from './todo-backlinks';
import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { meetingJoinUrl, type AgendaEvent, type MeetingLaunchReceipt } from '@keeco/contracts';
import { meetingSpeech } from '@keeco/shared/pluginUI/meetingSpeech';
import type { SpeechAudioSource } from '@keeco/shared/pluginUI/speechCapture';
import { useSystemAudioAvailable } from '@keeco/shared/host/useHostStatus';
import type { AgendaRecordingRequest } from './recording-request';
import { Button, Modal } from '@keeco/components/basic';
import { apiCommand } from '@keeco/shared/api/client';

/** The trusted host launches clients; web-only deployments use the official invitation. */
export function OpenMeetingButton({
  eventId,
  disabled,
  nativeLaunch = false,
  title = '打开会议',
  onRecord,
  dialogOnly = false,
  onClose,
  assertActive
}: {
  eventId: string;
  disabled: boolean;
  nativeLaunch?: boolean;
  title?: string;
  dialogOnly?: boolean;
  onClose?: () => void;
  onRecord?: (sessionId: string, request: AgendaRecordingRequest) => void;
  assertActive: () => void;
}) {
  const [dialogOpen, setDialogOpen] = useState(dialogOnly);
  const closeDialog = () => {
    setDialogOpen(false);
    onClose?.();
  };
  const systemAudio = useSystemAudioAvailable(dialogOpen);
  const capture = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [recordingRequested, setRecordingRequested] = useState(false);
  const [error, setError] = useState('');
  const [fallback, setFallback] = useState<string>();
  const active = useRef(true);
  const pending = useRef(false);
  const popup = useRef<Window | null>(null);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      capture.current?.abort();
      popup.current?.close();
      popup.current = null;
    };
  }, []);
  async function open(record = false) {
    if (disabled || pending.current || (record && (!meetingSpeech || !onRecord))) return;
    pending.current = true;
    setBusy(true);
    setRecordingRequested(record);
    setError('');
    setFallback(undefined);
    let audio: SpeechAudioSource | undefined;
    try {
      assertActive();
      if (record && systemAudio && meetingSpeech) {
        capture.current = new AbortController();
        audio = await meetingSpeech.acquireMeetingAudio(capture.current.signal);
      }
      if (!active.current) return;
      if (record && nativeLaunch) {
        await prepare(audio, false);
        audio = undefined;
        capture.current = null;
        return;
      }
      // Reserve during the user gesture so validation does not trigger popup blocking.
      try {
        popup.current = nativeLaunch ? null : window.open('about:blank', '_blank');
        if (popup.current) popup.current.opener = null;
      } catch {
        /* Desktop hosts may deny blank windows and open HTTPS externally instead. */
      }
      const { event, launch } = await apiCommand<{
        event: AgendaEvent;
        launch: MeetingLaunchReceipt | null;
      }>('/api/v1/meeting-agenda', {
        action: 'open-meeting',
        eventId
      });
      if (!active.current) return;
      assertActive();
      const url = event.joinUrl && meetingJoinUrl(event.joinUrl);
      if (!url) throw new Error('会议链接暂不可用，请刷新日程。');
      if (launch?.requested) {
        popup.current?.close();
        popup.current = null;
        if (record) {
          await prepare(audio, true);
          audio = undefined;
          capture.current = null;
        } else closeDialog();
        return;
      }
      if (popup.current && !popup.current.closed) {
        popup.current.location.replace(url);
        popup.current = null;
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
        // Browsers cannot reliably report whether an external client opened.
        setFallback(url);
        setError('浏览器未确认打开会议，请允许弹出窗口后重试。');
        return;
      }
      if (record) {
        await prepare(audio, true);
        audio = undefined;
        capture.current = null;
      } else closeDialog();
    } catch (cause) {
      popup.current?.close();
      popup.current = null;
      if (active.current)
        setError(
          cause instanceof Error &&
            ![
              'Invalid request',
              '请求内容无效，请检查后重试。',
              'Request could not be completed'
            ].includes(cause.message)
            ? cause.message
            : '无法打开会议，请刷新日程后重试。'
        );
    } finally {
      audio?.dispose();
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }
  async function prepare(audio: SpeechAudioSource | undefined, externalOpened: boolean) {
    const result = await apiCommand<{ sessionId: string; event: AgendaEvent }>(
      '/api/v1/meeting-agenda',
      { action: 'prepare-meeting', eventId }
    );
    if (!active.current) throw new Error('会议窗口已关闭');
    if (audio?.revoked?.aborted) throw new Error('系统声音已停用，请重新开始录制。');
    assertActive();
    // Navigation can unmount this dialog synchronously. The request now owns the audio;
    // a failed handoff still disposes it in open()'s finally block.
    capture.current = null;
    onRecord!(result.sessionId, {
      eventId: result.event.id,
      audioSource: systemAudio ? 'system-and-microphone' : 'microphone',
      audio,
      externalOpened
    });
    window.dispatchEvent(new Event('keeco-projects-changed'));
    closeDialog();
  }
  return (
    <>
      {!dialogOnly && (
        <Button
          type="text"
          className="meeting-agenda-open"
          icon={<ArrowUpRight size={16} aria-hidden="true" />}
          disabled={disabled}
          onClick={() => {
            setError('');
            setFallback(undefined);
            setDialogOpen(true);
          }}
        >
          打开会议
        </Button>
      )}
      <Modal
        title={title}
        open={dialogOpen}
        overlaySize="compact"
        footer={null}
        closable={!busy}
        keyboard={!busy}
        mask={{ closable: !busy }}
        onCancel={closeDialog}
      >
        <div className="meeting-agenda-open-actions">
          <Button
            type="primary"
            disabled={disabled || busy}
            loading={busy && !recordingRequested}
            onClick={() => void open()}
          >
            仅打开会议
          </Button>
          <Button
            variant="outlined"
            className="meeting-agenda-open"
            disabled={disabled || busy || !meetingSpeech || !onRecord || systemAudio === undefined}
            loading={busy && recordingRequested}
            onClick={() => void open(true)}
          >
            打开会议并开启会议记录
          </Button>
        </div>
        {meetingSpeech && onRecord && systemAudio !== undefined && (
          <p className="meeting-agenda-audio-scope">
            {systemAudio ? '记录系统声音和麦克风' : '仅记录麦克风，不含系统音频'}
          </p>
        )}
        {(!meetingSpeech || !onRecord) && (
          <StatusNotice as="p" tone="warning" role="status">
            会议记录暂不可用
          </StatusNotice>
        )}
        {disabled && (
          <StatusNotice as="p" tone="warning" role="status">
            会议暂不可用，请刷新日程。
          </StatusNotice>
        )}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
        {fallback && !disabled && (
          <a
            href={fallback}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              try {
                assertActive();
              } catch {
                event.preventDefault();
                setError('日程插件已停用，请重新打开日程。');
              }
            }}
          >
            打开会议网页
          </a>
        )}
        <AgendaTodoBacklinks eventId={eventId} />
      </Modal>
    </>
  );
}
