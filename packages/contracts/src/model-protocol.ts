/** The wire protocols the host implements and the role each serves; the adapter catalog matches it. */
export const modelProtocolRoles = {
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
