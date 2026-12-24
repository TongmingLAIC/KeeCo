import type { MeetingSpeech } from '@keeco/shared/pluginUI/meetingSpeech';
import { speechServices } from '../services';
import { acquireMeetingAudio } from '../meetingAudioSource';
import { fetchSpeechModels, speechModelSelections } from '../api/asrStream';
import {
  StreamingSpeechCapture,
  streamingSpeechCaptureSupported,
  streamingSpeechCaptureUnsupportedMessage,
  streamingSpeechCaptureErrorMessage
} from '../streamingSpeechCapture';
const value = {
  speechServices,
  acquireMeetingAudio,
  fetchSpeechModels,
  speechModelSelections,
  StreamingSpeechCapture,
  streamingSpeechCaptureSupported,
  streamingSpeechCaptureUnsupportedMessage,
  streamingSpeechCaptureErrorMessage,
  composer: async () => (await import('../SpeechComposerAction')).SpeechComposerAction,
  settings: async () => (await import('../VoiceInputSettings')).VoiceInputSettings,
  selector: async () => (await import('../SpeechModelSlot')).SpeechModelSlot
};
export default { value: value satisfies MeetingSpeech };
