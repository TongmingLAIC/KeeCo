/** The wire protocols the host implements and the role each serves; the adapter catalog matches it. */
export const modelProtocolRoles = {
  'model.realtime': 'realtime',
  'model.extension': 'extension',
  'openai.chat': 'language',
  'ark.chat': 'language',
  'openai.responses': 'language',
  'anthropic.messages': 'language',
  'gemini.generate_content': 'language',
  'openai.embeddings': 'embeddings',
  'multimodal.embeddings': 'embeddings',
  'jina.embeddings': 'embeddings',
  'gemini.embeddings': 'embeddings',
  'llamacpp.embeddings': 'embeddings',
  'ark.multimodal.embeddings': 'embeddings',
  'cohere.rerank': 'rerank',
  'video.generations': 'video',
  'omniroute.video-job': 'video',
  'runway.video': 'video',
  'ark.video': 'video',
  'openai.images.generations': 'image',
  'openai.images.edits': 'image',
  'openai.images.variations': 'image',
  'dashscope.asr.realtime': 'audio',
  'ark.audio.generations': 'audio',
  'openai.audio.speech': 'audio',
  'volcengine.tts.http': 'audio',
  'volcengine.tts-3.http': 'audio',
  'dashscope.audio-tts.http': 'audio',
  'dashscope.tts.http': 'audio',
  'openai.audio.transcriptions': 'audio',
  'openai.audio.translations': 'audio'
} as const;

export type ModelProtocol = keyof typeof modelProtocolRoles;
export type ModelProtocolRole = (typeof modelProtocolRoles)[ModelProtocol];

export function modelProtocolRole(protocol: string): ModelProtocolRole | undefined {
  return Object.hasOwn(modelProtocolRoles, protocol)
    ? modelProtocolRoles[protocol as ModelProtocol]
    : undefined;
}

export const modelRealtimeGateway = {
  subprotocol: 'keeco.model.realtime.v1',
  sessionPath: '/api/self/v1/gateway/realtime',
  keyPath: '/api/gateway/v1/realtime',
  maxMessageBytes: 1 << 20,
  encodings: ['json', 'binary']
} as const;

export const videoFrameTypes = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const videoFrameBase64Limit = 8 * 1024 * 1024;
const videoRatios720p = new Map([
  ['1280x720', '16:9'],
  ['1112x834', '4:3'],
  ['960x960', '1:1'],
  ['834x1112', '3:4'],
  ['720x1280', '9:16'],
  ['1470x630', '21:9']
]);

export function videoInputOptions(protocol: string) {
  const fixed = protocol === 'ark.video';
  return {
    firstFrame: protocol !== 'omniroute.video-job',
    lastFrame: fixed || protocol === 'video.generations',
    minSeconds: fixed ? 4 : 1,
    maxSeconds: fixed ? 15 : 30,
    sizes: fixed ? videoRatios720p : undefined
  };
}
