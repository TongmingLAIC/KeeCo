export { recordingCatalogDetail } from './catalogDetail';
import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { AudioLines, NotebookPen } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { SessionComposerContribution } from '@keeco/shared/pluginUI/composer';
import type { SessionUIContribution } from '@keeco/shared/pluginUI/session';
import { useMeetingUIBinding } from './runtime';
import type { UnifiedMeeting } from './useUnifiedMeeting';
import type {
  PluginWorkspaceHost,
  PluginWorkspaceTab,
  SessionWorkspaceContribution
} from '@keeco/shared/pluginUI/workspace';
export { useUnifiedMeeting, type UnifiedMeeting } from './useUnifiedMeeting';
export { MeetingUIContext, bundledMeetingUIPlugin } from './runtime';
export { MeetingRuntimeProvider, useResidentMeeting } from './resident';
export { createMeetingUIPlugin, MeetingUIRegistry } from './registry';
export type { MeetingUIContribution, MeetingUIBinding } from './registry';
import './UnifiedMeeting.css';

export interface RecordingSurfaceOwner {
  scopeKey: string;
  sessionId?: string;
  meeting: UnifiedMeeting;
  embedded?: boolean;
  compact?: boolean;
  mediaContainer?: HTMLElement | null;
  controls?: ReactNode;
}
declare module '@keeco/client-ui' {
  interface SlotMap {
    'recording.controls': { kind: 'keyed'; scope: 'session-maybe'; owner: RecordingSurfaceOwner };
    'recording.transcript': { kind: 'keyed'; scope: 'session-maybe'; owner: RecordingSurfaceOwner };
    'recording.workspace': { kind: 'keyed'; scope: 'session-maybe'; owner: RecordingSurfaceOwner };
    'recording.companion': { kind: 'keyed'; scope: 'session-maybe'; owner: RecordingSurfaceOwner };
  }
}
function recordingSurface(
  name:
    'recording.controls' | 'recording.transcript' | 'recording.workspace' | 'recording.companion',
  fallback: ReactNode = <p role="status">{interfaceCopy('语音与录制插件暂不可用')}</p>
) {
  return function RecordingSurface(props: Omit<RecordingSurfaceOwner, 'scopeKey'>) {
    const sessionId = props.sessionId ?? props.meeting.sessionId ?? props.meeting.record?.sessionId;
    return (
      <SlotOutlet
        name={name}
        entryKey="meeting"
        bundledPluginKey="keeco.meeting"
        owner={{ ...props, sessionId, scopeKey: sessionId ?? 'meeting-draft' }}
        fallback={fallback}
      />
    );
  };
}
export const MeetingControls = recordingSurface('recording.controls');
export const MeetingTranscript = recordingSurface('recording.transcript');
export const MeetingRecordPane = recordingSurface('recording.workspace');
const MeetingCompanion = recordingSurface('recording.companion', null);

const meetingWorkspaceTab: PluginWorkspaceTab = {
  key: 'meeting',
  kind: 'plugin',
  pluginKey: 'keeco.meeting',
  view: 'record',
  version: 1,
  title: '会议记录'
};

/** Keep capture ownership in the resident runtime; only adapt the shared workspace. */
export function meetingWorkspacePane(host: PluginWorkspaceHost) {
  return {
    open: host.active === meetingWorkspaceTab.key,
    setOpen: (open: boolean) => {
      if (open) host.open({ ...meetingWorkspaceTab });
      else host.hideIfActive(meetingWorkspaceTab.key);
    }
  };
}

export function meetingWorkspaceContribution(
  meeting: UnifiedMeeting,
  controls?: ReactNode
): SessionWorkspaceContribution {
  return {
    pluginKey: meetingWorkspaceTab.pluginKey,
    view: meetingWorkspaceTab.view,
    render: () => <MeetingRecordPane meeting={meeting} embedded controls={controls} />
  };
}

export function useMeetingComposerContribution(
  meeting?: UnifiedMeeting,
  options?: { beforeControls?: ReactNode; onOpen?: () => void }
): SessionComposerContribution {
  useInterfaceLanguage();
  const binding = useMeetingUIBinding();
  return {
    key: 'keeco.meeting',
    action: {
      label: interfaceCopy('录音'),
      disabledReason: binding ? undefined : interfaceCopy('友声暂不可用'),
      menuLabel: interfaceCopy('语音与录制'),
      icon: AudioLines,
      newSession: { title: interfaceCopy('会议记录'), query: { meeting: '1' } },
      onOpen: meeting ? () => meeting.setOpen(true) : options?.onOpen
    },
    controls: meeting ? (
      <>
        {options?.beforeControls}
        {meeting.open || meeting.record ? <MeetingControls meeting={meeting} /> : null}
      </>
    ) : undefined,
    navigationDisabledReason:
      meeting?.blocked && !meeting.background
        ? interfaceCopy('请先停止会议录音并等待附件保存完成。')
        : undefined,
    onModelChange: meeting?.setAnalysisModel,
    onModelsChange: meeting?.setModels,
    onDraft: meeting?.setDraft,
    onSubmitBackground: meeting?.record || meeting?.blocked ? () => meeting.flush() : undefined
  };
}

/** One mounted plugin surface moves between outlets; capture remains in the resident host. */
function RecordingPresentation({
  meeting,
  target,
  beforeControls
}: {
  meeting: UnifiedMeeting;
  target: HTMLElement | null;
  beforeControls?: ReactNode;
}) {
  const container = useMemo(() => document.createElement('div'), []);
  const [mediaContainer, setMediaContainer] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    // Only the visual container moves. The audio element stays at the session root,
    // so removing a tab or changing the layout cannot reset or pause media playback.
    target?.appendChild(container);
    return () => container.remove();
  }, [target, container]);
  container.className = 'sess-recording-presentation';
  return (
    <>
      <div hidden ref={setMediaContainer} />
      {meeting.record ? <MeetingCompanion meeting={meeting} /> : null}
      {createPortal(
        <>
          {beforeControls}
          {meeting.open || meeting.record ? (
            <MeetingRecordPane
              meeting={meeting}
              embedded
              compact={!meeting.open}
              mediaContainer={mediaContainer}
              controls={<MeetingControls meeting={meeting} />}
            />
          ) : null}
        </>,
        container
      )}
    </>
  );
}

export function useMeetingSessionContribution(
  meeting: UnifiedMeeting,
  options: {
    scope: string;
    beforeControls?: ReactNode;
  }
): SessionUIContribution {
  const [composerTarget, setComposerTarget] = useState<HTMLDivElement | null>(null);
  const [workspaceTarget, setWorkspaceTarget] = useState<HTMLDivElement | null>(null);
  const composer = useMeetingComposerContribution(meeting);
  const target = meeting.open ? workspaceTarget : composerTarget;
  return {
    key: 'keeco.meeting',
    actions:
      meeting.record || meeting.open
        ? [
            {
              key: 'record',
              label: interfaceCopy('会议记录'),
              icon: NotebookPen,
              expanded: meeting.open,
              onExecute: () => meeting.setOpen(!meeting.open)
            }
          ]
        : [],
    timelineEntries: meeting.record
      ? [
          {
            key: 'transcript',
            at: meeting.record.createdAt ?? meeting.record.updatedAt,
            node: <MeetingTranscript meeting={meeting} />
          }
        ]
      : [],
    backgroundRunIds: meeting.record?.task?.runId ? [meeting.record.task.runId] : [],
    composer: {
      ...composer,
      controls: !meeting.open ? (
        <div key={options.scope} data-recording-scope={options.scope} ref={setComposerTarget} />
      ) : undefined
    },
    workspace: [
      {
        pluginKey: meetingWorkspaceTab.pluginKey,
        view: meetingWorkspaceTab.view,
        render: () => (
          <div
            key={options.scope}
            className="sess-recording-workspace-mount"
            data-recording-scope={options.scope}
            ref={setWorkspaceTarget}
          />
        )
      }
    ],
    overlay: (
      <RecordingPresentation
        key={options.scope}
        meeting={meeting}
        target={target?.dataset.recordingScope === options.scope ? target : null}
        beforeControls={options.beforeControls}
      />
    )
  };
}
