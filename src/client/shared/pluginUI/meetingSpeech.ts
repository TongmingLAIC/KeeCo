import type { ComponentType } from 'react';
import type { ComposerActionsOwner, PluginModelOwner } from '@keeco/client-ui';
import type { SpeechServices } from './speech';
import type { SpeechModelChoice } from '../api/types/asrStream';
import type {
  SpeechAudioSource,
  StreamingSpeechCapture,
  StreamingSpeechCaptureHandlers,
  StreamingSpeechCaptureOptions
} from './speechCapture';
import { optionalContribution } from './discovery';

export interface MeetingSpeech {
  speechServices: SpeechServices;
  acquireMeetingAudio(
    signal: AbortSignal,
    source?: 'microphone' | 'system-and-microphone'
  ): Promise<SpeechAudioSource>;
  fetchSpeechModels(signal?: AbortSignal): Promise<SpeechModelChoice[]>;
  speechModelSelections(
    models: SpeechModelChoice[],
    selected: string
  ): (SpeechModelChoice & { value: string; designation: string })[];
  StreamingSpeechCapture: new (
    handlers: StreamingSpeechCaptureHandlers,
    options: StreamingSpeechCaptureOptions
  ) => StreamingSpeechCapture;
  streamingSpeechCaptureSupported(): boolean;
  streamingSpeechCaptureUnsupportedMessage(): string;
  streamingSpeechCaptureErrorMessage(cause: unknown): string;
  composer(): Promise<
    ComponentType<
      ComposerActionsOwner & {
        binding:
          { assertActive(): void; acquire(shutdown: () => Promise<void>): () => void } | undefined;
        microphoneBusy: boolean;
      }
    >
  >;
  settings(): Promise<ComponentType<{ purpose?: 'dictation' | 'meeting'; showIntro?: boolean }>>;
  selector(): Promise<ComponentType<PluginModelOwner>>;
}
export const meetingSpeech = optionalContribution<MeetingSpeech>(
  'meeting.speech',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/meeting.speech.ts',
    { eager: true, import: 'default' }
  )
);
