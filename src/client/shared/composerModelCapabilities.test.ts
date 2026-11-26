import { expect, it } from 'vitest';
import { composerModelCapabilities, composerModelMarks } from './composerModelCapabilities';

const model = {
  modelId: 'catalog-alias',
  upstreamModelId: 'glm-5.3-flash',
  baseUrl: 'https://open.bigmodel.cn/api/anthropic',
  modelTypes: ['text'],
  nativeProtocols: ['anthropic.messages'] as const
};
it('uses an explicit capability record and does not invent text or context from the model type', () => {
  expect(composerModelCapabilities(model)).toEqual([]);
  expect(composerModelMarks({ ...model, contextLength: 1000000 })).toEqual([]);
  const recorded = composerModelCapabilities({
    ...model,
    contextLength: 1000000,
    protocolCapabilities: {
      'anthropic.messages': {
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        tools: true,
        reasoning: true
      }
    }
  });
  expect(recorded).toEqual(expect.arrayContaining(['图片理解', '文本输出', '工具调用', '推理']));
  expect(recorded).not.toContain('图片生成');
  expect(recorded.join(' ')).not.toContain('上下文');
  const overridden = composerModelCapabilities({
    ...model,
    protocolCapabilities: {
      'anthropic.messages': { inputModalities: ['text'], tools: false, reasoning: false }
    }
  });
  for (const label of ['图片理解', '工具调用', '推理']) expect(overridden).not.toContain(label);
});
it('keeps custom hosts, unknown aliases, and other protocol routes independent', () => {
  for (const source of [
    { ...model, baseUrl: 'https://example.test/api/anthropic' },
    { ...model, upstreamModelId: 'glm-5.3-flashx' },
    { ...model, nativeProtocols: ['openai.responses'] as const },
    { ...model, upstreamModelId: 'constructor' }
  ])
    expect(composerModelCapabilities(source)).toEqual([]);
  expect(composerModelCapabilities({ modelId: 'custom', contextLength: 8000 })).toEqual([]);
});

it('shows a vision mark only when the capability record names image input', () => {
  expect(composerModelMarks(model)).toEqual([]);
  expect(
    composerModelMarks({
      ...model,
      contextLength: 262144,
      protocolCapabilities: { 'anthropic.messages': { inputModalities: ['text', 'image'] } }
    })
  ).toEqual(['视觉']);
  expect(composerModelMarks({ modelId: 'plain', contextLength: 8000 })).toEqual([]);
});

it('describes the chat protocol used by the composer when several routes are advertised', () => {
  const labels = composerModelCapabilities({
    modelId: 'multi',
    nativeProtocols: ['openai.embeddings', 'anthropic.messages', 'openai.chat'],
    protocolCapabilities: {
      'openai.chat': { inputModalities: ['text'], outputModalities: ['text'] },
      'anthropic.messages': { inputModalities: ['image'] }
    }
  });
  expect(labels).toEqual(['文本输入', '文本输出']);
});

it('shows the configured file and realtime transcription routes without granting audio generation', () => {
  for (const [protocol, label] of [
    ['openai.audio.transcriptions', '语音转写'],
    ['dashscope.asr.realtime', '实时语音识别（Paraformer）']
  ] as const) {
    const result = composerModelCapabilities({
      modelId: 'speech',
      modelTypes: ['audio'],
      nativeProtocols: [protocol]
    });
    expect(result).toEqual([label]);
  }
});
