import type { SessionMeeting } from '@keeco/contracts';
import type { ComponentType } from 'react';
import { optionalContribution } from './discovery';
import type { SpeechAudioSource } from '@keeco/shared/pluginUI/speechCapture';

export interface AgendaRecordingRequest {
  eventId: string;
  audioSource: 'microphone' | 'system-and-microphone';
  audio?: SpeechAudioSource;
  externalOpened: boolean;
}
export interface AgendaHandoffProps {
  subjectId: string;
  sessionId: string;
  meeting: {
    start(options: {
      beforeCapture: () => Promise<void>;
      preparedAudio?: AgendaRecordingRequest['audio'];
      audioSource?: AgendaRecordingRequest['audioSource'];
    }): Promise<void>;
    recording: boolean;
    busy: boolean;
    startError: string;
    setOpen(open: boolean): void;
    audioSource: AgendaRecordingRequest['audioSource'];
    record?: SessionMeeting | null;
    open?: boolean;
  };
  assertActive: () => void;
}

export interface AgendaRecording {
  MeetingAgendaHandoff: ComponentType<Omit<AgendaHandoffProps, 'assertActive'>>;
  hasPendingAgendaRecording(subjectId: string, sessionId: string): boolean;
}
const recording = optionalContribution<AgendaRecording>(
  'agenda.recording',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/agenda.recording.ts',
    { eager: true, import: 'default' }
  )
);
export const MeetingAgendaHandoff = recording?.MeetingAgendaHandoff;
export const hasPendingAgendaRecording = recording?.hasPendingAgendaRecording;
