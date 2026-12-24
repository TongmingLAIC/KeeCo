import type { PersonalTranscription } from '../../../composition/slots/personal.transcription.js';
import { createSpeechPlugin } from '../index.js';

export default {
  order: 10,
  value: {
    registration: (secrets) => ({
      name: '@keeco/plugins/speech',
      plugin: createSpeechPlugin({ secrets })
    }),
    service: (context) => context.get('speech')
  } satisfies PersonalTranscription
};
