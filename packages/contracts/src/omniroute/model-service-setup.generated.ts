// Generated from Model manifests by build-model-services.mjs.
import type { ModelServiceRegistration } from './model-service-setup.js';

export const builtinModelServiceRegistrations: readonly ModelServiceRegistration[] = [
  {
    service: {
      id: 'Model/keeco/alibaba-cn',
      name: 'alibaba-cn',
      title: '阿里云百炼（中国）',
      titles: { 'en-US': 'Alibaba Cloud Model Studio (China)' },
      version: '0.3.0',
      source: 'builtin',
      presentation: { mark: 'bailian', featured: true },
      endpoints: [
        {
          id: 'alibaba-cn',
          title: '阿里云百炼（中国）',
          titles: { 'en-US': 'Alibaba Cloud Model Studio (China)' },
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'messages',
          title: '百炼 Messages（北京）',
          baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'realtime-asr',
          title: '百炼实时语音与多模态',
          titles: { 'en-US': 'Model Studio real-time audio and vision' },
          baseUrl: 'https://dashscope.aliyuncs.com/api-ws/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }],
          connection: { modelIdPlaceholder: 'paraformer-realtime-v2' }
        },
        {
          id: 'dashscope',
          title: '百炼 DashScope（北京）',
          baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:e0675015c24bbf5a15877a90718c3fa3854bae1b608b5f02b501c0821c81e096'
    },
    routes: [
      {
        id: 'alibaba-cn',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['qwen3.8-max', 'qwen3.8-flash', 'qwen3.8-27b', 'qwen3.6-flash'],
            profile: {
              revision: 'qwen-effort-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'none', label: '关闭' },
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'xhigh', label: '极高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          },
          {
            models: [
              'qwen3.7-plus',
              'qwen3.7-max',
              'qwen3.7-flash',
              'qwen3.6-plus',
              'qwen3.5-plus',
              'qwen3.5-flash',
              'deepseek-v4-flash'
            ],
            profile: {
              revision: 'dashscope-thinking-1',
              controls: [
                {
                  id: 'thinking.enabled',
                  label: '深度思考',
                  widget: 'toggle',
                  bindings: [{ target: 'body', path: 'enable_thinking' }]
                }
              ]
            }
          },
          {
            models: ['deepseek-v4-pro', 'glm-5.2'],
            profile: {
              revision: 'dashscope-effort-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'high', label: '高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'alibaba-cn',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'alibaba-cn',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1'
          }
        },
        setup: {
          label: '阿里云百炼（中国）',
          labels: { 'en-US': 'Alibaba Cloud Model Studio (China)' },
          order: 4,
          suggestedModel: 'qwen3.7-plus',
          models: [
            {
              id: 'qwen3.8-max',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            {
              id: 'qwen3.6-plus',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            {
              id: 'qwen3.5-plus',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            { id: 'glm-5.2', tools: true, reasoning: true, contextLength: 1000000 },
            { id: 'deepseek-v4-pro', tools: true, reasoning: true, contextLength: 1000000 },
            { id: 'deepseek-v4-flash', tools: true, reasoning: true, contextLength: 1000000 },
            {
              id: 'kimi-k2.7-code',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 262144
            }
          ]
        }
      },
      {
        id: 'responses',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'alibaba-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'messages',
        baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'messages',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'paraformer',
        baseUrl: 'https://dashscope.aliyuncs.com/api-ws/v1',
        protocol: 'dashscope.asr.realtime',
        operations: { 'model.audio.transcribe.realtime': '1.0.0' },
        adapter: {
          module: 'paraformer.js',
          protocol: 'dashscope.duplex',
          path: '/inference',
          digest: 'sha256:dbf534b00036b53a44652e9594a11b9f3332cc0e2b5d7b523a84da9348a4d22a'
        },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'realtime-asr',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        adapter: {
          protocol: 'dashscope.asr',
          module: 'adapter.js',
          path: '/chat/completions',
          digest: 'sha256:968a51072fbb8daa56c115cf0c877e168e8d9e26a3028e71cfef4d260fc92feb'
        },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'alibaba-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'embeddings',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'alibaba-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'vision-embedding',
        baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
        protocol: 'multimodal.embeddings',
        operations: { 'model.embed': '1.0.0' },
        adapter: {
          protocol: 'dashscope.embedding',
          module: 'adapter.js',
          path: '/services/embeddings/multimodal-embedding/multimodal-embedding',
          digest: 'sha256:968a51072fbb8daa56c115cf0c877e168e8d9e26a3028e71cfef4d260fc92feb'
        },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'dashscope',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'rerank',
        baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
        protocol: 'cohere.rerank',
        operations: { 'model.rerank': '1.0.0' },
        adapter: {
          protocol: 'dashscope.rerank',
          module: 'adapter.js',
          path: '/services/rerank/text-rerank/text-rerank',
          digest: 'sha256:968a51072fbb8daa56c115cf0c877e168e8d9e26a3028e71cfef4d260fc92feb'
        },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'dashscope',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate',
        baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          protocol: 'dashscope.image',
          module: 'adapter.js',
          path: '/services/aigc/multimodal-generation/generation',
          digest: 'sha256:968a51072fbb8daa56c115cf0c877e168e8d9e26a3028e71cfef4d260fc92feb'
        },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'dashscope',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit',
        baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          protocol: 'dashscope.image',
          module: 'adapter.js',
          path: '/services/aigc/multimodal-generation/generation',
          digest: 'sha256:968a51072fbb8daa56c115cf0c877e168e8d9e26a3028e71cfef4d260fc92feb'
        },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'dashscope',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tts',
        baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
        protocol: 'model.extension',
        operations: { 'model.qwen.tts': '1.0.0' },
        operationSchemas: {
          'model.qwen.tts': {
            description: '使用 Qwen TTS 合成语音并返回临时音频链接。',
            input: {
              type: 'object',
              properties: {
                text: { type: 'string', minLength: 1, maxLength: 600 },
                voice: { type: 'string', minLength: 1, maxLength: 128 },
                language_type: { type: 'string', minLength: 1, maxLength: 64 }
              },
              required: ['text', 'voice'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } },
              required: ['url'],
              additionalProperties: false
            }
          }
        },
        adapter: {
          protocol: 'dashscope.tts',
          module: 'adapter.js',
          path: '/services/aigc/multimodal-generation/generation',
          digest: 'sha256:968a51072fbb8daa56c115cf0c877e168e8d9e26a3028e71cfef4d260fc92feb'
        },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'dashscope',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'wan',
        baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          protocol: 'dashscope.video',
          module: 'video.js',
          path: '/services/aigc/video-generation/video-synthesis',
          headers: { 'X-DashScope-Async': 'enable' },
          video: { statusPath: '/tasks' },
          digest: 'sha256:f574c808aa3da661349110fe33e0a37b699d5a52f4f204543282980639cd439f'
        },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'dashscope',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'qwen-live',
        baseUrl: 'https://dashscope.aliyuncs.com/api-ws/v1',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          protocol: 'dashscope.realtime',
          module: 'realtime.js',
          path: '/realtime',
          modelQuery: 'model',
          digest: 'sha256:83a38937cff8c70233f8a36034a8625db27067728974195142f8838f7cbf1bbb'
        },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.3.0',
          endpoint: 'realtime-asr',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/anthropic',
      name: 'anthropic',
      title: 'Anthropic',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'anthropic',
          title: 'Anthropic',
          baseUrl: 'https://api.anthropic.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [
        {
          id: 'organization-language',
          version: '1.0.0',
          protocol: 'anthropic.organization.usage',
          endpoint: 'organization',
          baseUrl: 'https://api.anthropic.com/v1',
          credential: {
            id: 'admin-key',
            label: 'Anthropic Admin API Key',
            kind: 'api-key',
            purpose: 'administration'
          }
        }
      ],
      digest: 'sha256:1ab3ae3fc5b681e394d71e616e3bf02e343895f8f70aa7563496bc9a67e380df'
    },
    routes: [
      {
        id: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: [
              'claude-fable-5-1',
              'claude-fable-5',
              'claude-opus-5-5',
              'claude-opus-5',
              'claude-opus-4-8',
              'claude-opus-4.8',
              'claude-opus-4-7',
              'claude-opus-4.7',
              'claude-sonnet-5-5',
              'claude-sonnet-5',
              'claude-haiku-5-5'
            ],
            profile: {
              revision: 'claude-effort-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'output_config.effort' }]
                }
              ]
            }
          },
          {
            models: ['claude-opus-4-6', 'claude-opus-4.6', 'claude-sonnet-4-6'],
            profile: {
              revision: 'claude-4-6-effort-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'output_config.effort' }]
                }
              ]
            }
          },
          {
            models: ['claude-opus-4-5', 'claude-opus-4-5-20251101', 'claude-opus-4.5'],
            profile: {
              revision: 'claude-4-5-effort-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' }
                  ],
                  bindings: [{ target: 'body', path: 'output_config.effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/anthropic',
          name: 'anthropic',
          version: '0.2.0',
          endpoint: 'anthropic',
          discovery: {
            mode: 'list',
            protocol: 'anthropic.models',
            endpoint: 'anthropic',
            baseUrl: 'https://api.anthropic.com/v1'
          }
        },
        setup: {
          label: 'Anthropic',
          order: 7,
          suggestedModel: 'claude-haiku-5-5',
          models: [
            {
              id: 'claude-fable-5-1',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            {
              id: 'claude-fable-5',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'claude-opus-5-5',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            {
              id: 'claude-opus-5',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            { id: 'claude-opus-4.7', reasoning: true },
            { id: 'claude-opus-4.8', reasoning: true, contextLength: 1048576 },
            { id: 'claude-opus-4.6', reasoning: true },
            { id: 'claude-opus-4.5', reasoning: true },
            {
              id: 'claude-sonnet-5',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'claude-sonnet-5-5',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'claude-haiku-5-5',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            }
          ]
        }
      },
      {
        id: 'media',
        baseUrl: 'https://api.anthropic.com/v1',
        protocol: 'model.extension',
        operations: { 'model.document.analyze': '1.0.0', 'model.image.analyze': '1.0.0' },
        operationSchemas: {
          'model.document.analyze': {
            description: '向 Claude 提交 PDF 文档及问题，文档用 Base64 编码。',
            input: {
              type: 'object',
              properties: {
                prompt: { type: 'string', minLength: 1 },
                data: { type: 'string', minLength: 1 },
                max_tokens: { type: 'integer' }
              },
              required: ['prompt', 'data']
            },
            output: {
              type: 'object',
              properties: { content: { type: 'array', items: { type: 'object' } } },
              required: ['content']
            }
          },
          'model.image.analyze': {
            description: '向 Claude 提交 Base64 图片、媒体类型及问题。',
            input: {
              type: 'object',
              properties: {
                prompt: { type: 'string', minLength: 1 },
                data: { type: 'string', minLength: 1 },
                mediaType: { type: 'string', minLength: 1 },
                max_tokens: { type: 'integer' }
              },
              required: ['prompt', 'data', 'mediaType']
            },
            output: {
              type: 'object',
              properties: { content: { type: 'array', items: { type: 'object' } } },
              required: ['content']
            }
          }
        },
        adapter: {
          protocol: 'anthropic.media',
          module: 'media.js',
          path: '/messages',
          authentication: 'x-api-key',
          headers: { 'anthropic-version': '2023-06-01' },
          digest: 'sha256:fba0a5d53b97999145e158386655f071bc8323fac88e52af38cecd971cc33193'
        },
        modelService: {
          id: 'Model/keeco/anthropic',
          name: 'anthropic',
          version: '0.2.0',
          endpoint: 'anthropic',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/baichuan',
      name: 'baichuan',
      title: '百川智能',
      titles: { 'en-US': 'Baichuan AI' },
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'baichuan',
          title: '百川智能',
          titles: { 'en-US': 'Baichuan AI' },
          baseUrl: 'https://api.baichuan-ai.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:27dc1fb49184e9f08da7726c3cb1650dc1146fe9b4b17c161271ef1b40a28956'
    },
    routes: [
      {
        id: 'baichuan',
        baseUrl: 'https://api.baichuan-ai.com/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/baichuan',
          name: 'baichuan',
          version: '0.2.0',
          endpoint: 'baichuan',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'baichuan',
            baseUrl: 'https://api.baichuan-ai.com/v1'
          }
        },
        setup: {
          label: '百川智能',
          labels: { 'en-US': 'Baichuan AI' },
          order: 15,
          suggestedModel: 'Baichuan4-Turbo',
          models: [
            { id: 'Baichuan4-Turbo', contextLength: 32768 },
            { id: 'Baichuan4-Air', contextLength: 32768 },
            { id: 'Baichuan3-Turbo', contextLength: 32768 },
            { id: 'Baichuan3-Turbo-128k', contextLength: 131072 }
          ]
        }
      },
      {
        id: 'text',
        baseUrl: 'https://api.baichuan-ai.com/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/baichuan',
          name: 'baichuan',
          version: '0.2.0',
          endpoint: 'baichuan',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/cerebras',
      name: 'cerebras',
      title: 'Cerebras',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'cerebras',
          title: 'Cerebras',
          baseUrl: 'https://api.cerebras.ai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:af112bdea5e5d2acaf5bacda785f223c2d916f13a74013b2e921c7eb8822d303'
    },
    routes: [
      {
        id: 'cerebras',
        baseUrl: 'https://api.cerebras.ai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/cerebras',
          name: 'cerebras',
          version: '0.2.0',
          endpoint: 'cerebras',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'cerebras',
            baseUrl: 'https://api.cerebras.ai/v1'
          }
        },
        setup: {
          label: 'Cerebras',
          order: 22,
          suggestedModel: 'gpt-oss-120b',
          models: [
            { id: 'inkling-2-small', vision: true, reasoning: true },
            { id: 'qwen-3.8-27b', vision: true },
            { id: 'gemma-4-31b', vision: true },
            { id: 'kimi-k2.7-code', vision: true },
            { id: 'kimi-k3', vision: true },
            { id: 'kimi-k3.1-pro', vision: true }
          ]
        }
      },
      {
        id: 'complete',
        baseUrl: 'https://api.cerebras.ai/v1',
        protocol: 'model.extension',
        operations: { 'model.text.complete': '1.0.0' },
        operationSchemas: {
          'model.text.complete': {
            description: '续写一段纯文本。',
            input: {
              type: 'object',
              required: ['prompt'],
              additionalProperties: false,
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 524288 },
                max_tokens: { type: 'integer', minimum: 1, maximum: 65536 },
                temperature: { type: 'number', minimum: 0, maximum: 1.5 },
                stop: { type: 'string', minLength: 1, maxLength: 2048 }
              }
            },
            output: {
              type: 'object',
              required: ['text'],
              additionalProperties: false,
              properties: { text: { type: 'string', maxLength: 1048576 } }
            }
          }
        },
        adapter: {
          module: 'complete.js',
          protocol: 'cerebras.completions',
          path: '/completions',
          digest: 'sha256:c1b41ae745d66dd9bf12d049a71e261337b347fd37061d6707c0cf632bd8cdb5'
        },
        modelService: {
          id: 'Model/keeco/cerebras',
          name: 'cerebras',
          version: '0.2.0',
          endpoint: 'cerebras',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/cohere',
      name: 'cohere',
      title: 'Cohere',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'standard',
          title: 'Cohere',
          baseUrl: 'https://api.cohere.com/v2',
          aliases: [],
          credentials: [
            { id: 'api-key', label: 'Cohere API Key', kind: 'api-key', purpose: 'inference' }
          ]
        },
        {
          id: 'tokenizer',
          title: 'Cohere Tokenization',
          baseUrl: 'https://api.cohere.com/v1',
          aliases: [],
          credentials: [
            { id: 'api-key', label: 'Cohere API Key', kind: 'api-key', purpose: 'inference' }
          ]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:299e30f13332f4f818a52ef2846de92eea45203f60e0f9c98c30f6e4c6e23e67'
    },
    routes: [
      {
        id: 'rerank',
        baseUrl: 'https://api.cohere.com/v2',
        protocol: 'cohere.rerank',
        operations: { 'model.rerank': '1.0.0' },
        modelService: {
          id: 'Model/keeco/cohere',
          name: 'cohere',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'cohere',
        baseUrl: 'https://api.cohere.com/v2',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        adapter: {
          module: 'chat.js',
          protocol: 'cohere.chat',
          path: '/chat',
          stream: 'sse',
          digest: 'sha256:24d28e52d9807e9560d673e1e85c5218bbfad6458a1c6054c1ba9a9f2f325c54'
        },
        modelService: {
          id: 'Model/keeco/cohere',
          name: 'cohere',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        },
        setup: {
          label: 'Cohere',
          order: 31,
          suggestedModel: 'command-a-vision-07-2025',
          models: [
            { id: 'command-a-vision-07-2025', vision: true },
            { id: 'command-a-03-2025', tools: true }
          ]
        }
      },
      {
        id: 'text',
        baseUrl: 'https://api.cohere.com/v2',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        adapter: {
          module: 'embed.js',
          protocol: 'cohere.embed',
          path: '/embed',
          digest: 'sha256:72c5c3936869df652305d2c1e46a89341fee70baed78c3911fad1c1cd349180a'
        },
        modelService: {
          id: 'Model/keeco/cohere',
          name: 'cohere',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'multimodal',
        baseUrl: 'https://api.cohere.com/v2',
        protocol: 'multimodal.embeddings',
        operations: { 'model.embed': '1.0.0' },
        adapter: {
          module: 'embed.js',
          protocol: 'cohere.embed',
          path: '/embed',
          digest: 'sha256:72c5c3936869df652305d2c1e46a89341fee70baed78c3911fad1c1cd349180a'
        },
        modelService: {
          id: 'Model/keeco/cohere',
          name: 'cohere',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://api.cohere.com/v2',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        modelService: {
          id: 'Model/keeco/cohere',
          name: 'cohere',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tokens',
        baseUrl: 'https://api.cohere.com/v1',
        protocol: 'model.extension',
        operations: { 'model.text.tokenize': '1.0.0', 'model.text.detokenize': '1.0.0' },
        operationSchemas: {
          'model.text.tokenize': {
            description: '将文字转换为指定模型的词元编号。',
            input: {
              type: 'object',
              required: ['text'],
              additionalProperties: false,
              properties: { text: { type: 'string', minLength: 1, maxLength: 65536 } }
            },
            output: {
              type: 'object',
              required: ['tokens'],
              additionalProperties: false,
              properties: {
                tokens: { type: 'array', items: { type: 'integer', minimum: 0 }, maxItems: 262144 }
              }
            }
          },
          'model.text.detokenize': {
            description: '将指定模型的词元编号还原为文字。',
            path: '/detokenize',
            input: {
              type: 'object',
              required: ['tokens'],
              additionalProperties: false,
              properties: {
                tokens: {
                  type: 'array',
                  items: { type: 'integer', minimum: 0 },
                  minItems: 1,
                  maxItems: 65536
                }
              }
            },
            output: {
              type: 'object',
              required: ['text'],
              additionalProperties: false,
              properties: { text: { type: 'string', maxLength: 1048576 } }
            }
          }
        },
        adapter: {
          module: 'tokens.js',
          protocol: 'cohere.tokens',
          path: '/tokenize',
          digest: 'sha256:29b2b7283481c08dae798c9b9305ad9da290d1e845f97d39910f81c54f015d85'
        },
        modelService: {
          id: 'Model/keeco/cohere',
          name: 'cohere',
          version: '0.2.0',
          endpoint: 'tokenizer',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/deepseek',
      name: 'deepseek',
      title: 'DeepSeek',
      version: '0.2.0',
      source: 'builtin',
      presentation: { featured: true },
      endpoints: [
        {
          id: 'deepseek',
          title: 'DeepSeek',
          baseUrl: 'https://api.deepseek.com',
          aliases: ['https://api.deepseek.com/v1'],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'anthropic',
          title: 'DeepSeek · Anthropic',
          baseUrl: 'https://api.deepseek.com/anthropic/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'tools',
          title: 'DeepSeek · 语音、OCR 与网页工具',
          baseUrl: 'https://api.deepseek.com/v1/tools',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'beta',
          title: 'DeepSeek · Beta',
          baseUrl: 'https://api.deepseek.com/beta',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:f0034a61ade1a6795628e2db2d1bbefe6523aacd0cf59fb707902057540a6b57'
    },
    routes: [
      {
        id: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        wire: {
          chatReasoningModels: [
            'deepseek-reasoner',
            'deepseek-flash',
            'deepseek-flash-1017',
            'deepseek-v4-flash',
            'deepseek-v4-flash-0731',
            'deepseek-v4-pro',
            'deepseek-v4-pro-0813'
          ]
        },
        parameterProfiles: [
          {
            models: ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'],
            profile: {
              revision: 'deepseek-openai-chat-v1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'none', label: '关闭' },
                    { value: 'low', label: '低' },
                    { value: 'high', label: '高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ],
              compatibilityRules: [
                {
                  when: 'forced_tool_choice',
                  actions: [
                    { target: 'body', path: 'reasoning_effort', operation: 'remove' },
                    { target: 'body', path: 'thinking.type', value: 'disabled' }
                  ]
                }
              ]
            }
          }
        ],
        discoverEffort: true,
        modelService: {
          id: 'Model/keeco/deepseek',
          name: 'deepseek',
          version: '0.2.0',
          endpoint: 'deepseek',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'deepseek',
            baseUrl: 'https://api.deepseek.com'
          }
        },
        setup: {
          label: 'DeepSeek',
          order: 3,
          suggestedModel: 'deepseek-flash',
          models: [
            { id: 'deepseek-v4-pro', tools: true, reasoning: true, contextLength: 1000000 },
            {
              id: 'deepseek-v4-flash',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            {
              id: 'deepseek-flash',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            }
          ]
        }
      },
      {
        id: 'responses',
        baseUrl: 'https://api.deepseek.com',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'],
            profile: {
              revision: 'deepseek-openai-responses-v1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'none', label: '关闭' },
                    { value: 'low', label: '低' },
                    { value: 'high', label: '高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning.effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/deepseek',
          name: 'deepseek',
          version: '0.2.0',
          endpoint: 'deepseek',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'messages',
        baseUrl: 'https://api.deepseek.com/anthropic/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'],
            profile: {
              revision: 'deepseek-anthropic-messages-v1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'high', label: '高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'output_config.effort' }]
                }
              ],
              compatibilityRules: [
                {
                  when: 'forced_tool_choice',
                  actions: [
                    { target: 'body', path: 'output_config.effort', operation: 'remove' },
                    { target: 'body', path: 'thinking.type', value: 'disabled' }
                  ]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/deepseek',
          name: 'deepseek',
          version: '0.2.0',
          endpoint: 'anthropic',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tts',
        baseUrl: 'https://api.deepseek.com/v1/tools',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          module: 'deepseek.js',
          protocol: 'deepseek.tts',
          path: '/tts',
          binary: 'audio',
          digest: 'sha256:0215c7c6f6379005a4df28bff805b17038db37f2630c94ea12124da30f5bd781'
        },
        modelService: {
          id: 'Model/keeco/deepseek',
          name: 'deepseek',
          version: '0.2.0',
          endpoint: 'tools',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'asr',
        baseUrl: 'https://api.deepseek.com/v1/tools',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        adapter: {
          module: 'deepseek.js',
          protocol: 'deepseek.asr',
          path: '/asr',
          requestEncoding: 'multipart',
          digest: 'sha256:0215c7c6f6379005a4df28bff805b17038db37f2630c94ea12124da30f5bd781'
        },
        modelService: {
          id: 'Model/keeco/deepseek',
          name: 'deepseek',
          version: '0.2.0',
          endpoint: 'tools',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'stream',
        baseUrl: 'https://api.deepseek.com/v1/tools',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          module: 'deepseek.js',
          protocol: 'deepseek.stream',
          path: '/tts',
          digest: 'sha256:0215c7c6f6379005a4df28bff805b17038db37f2630c94ea12124da30f5bd781'
        },
        modelService: {
          id: 'Model/keeco/deepseek',
          name: 'deepseek',
          version: '0.2.0',
          endpoint: 'tools',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'web-document',
        baseUrl: 'https://api.deepseek.com/v1/tools',
        protocol: 'model.extension',
        operations: {
          'model.deepseek.search': '1.0.0',
          'model.deepseek.fetch': '1.0.0',
          'model.deepseek.ocr': '1.0.0'
        },
        operationSchemas: {
          'model.deepseek.search': {
            description: '按查询词搜索网页，可选返回正文。',
            path: '/search',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['query'],
              properties: {
                query: { type: 'string', minLength: 1, maxLength: 128 },
                count: { type: 'integer', minimum: 1, maximum: 50 },
                need_content: { type: 'boolean' }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['results'],
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['title', 'url'],
                    properties: {
                      title: { type: 'string', maxLength: 5000 },
                      url: { type: 'string', minLength: 1, maxLength: 8192 },
                      snippet: { type: 'string', maxLength: 25000 },
                      summary: { type: 'string', maxLength: 30000 },
                      content: { type: 'string', maxLength: 2000000 }
                    }
                  },
                  minItems: 0,
                  maxItems: 50
                }
              }
            }
          },
          'model.deepseek.fetch': {
            description: '由 DeepSeek 获取指定公开网页的 Markdown 正文。',
            path: '/fetch',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['title', 'content'],
              properties: {
                title: { type: 'string', maxLength: 4096 },
                content: { type: 'string', maxLength: 12000000 }
              }
            }
          },
          'model.deepseek.ocr': {
            description: '识别附件中的文档或图片文字，返回逐页文本。',
            path: '/ocr',
            requestEncoding: 'multipart',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['file'],
              properties: {
                file: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['pages'],
              properties: {
                pages: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['index', 'text'],
                    properties: {
                      index: { type: 'integer', minimum: 0, maximum: 2147483647 },
                      text: { type: 'string', maxLength: 1000000 },
                      finish_reason: { type: 'string', minLength: 1, maxLength: 100 }
                    }
                  },
                  minItems: 0,
                  maxItems: 1000
                }
              }
            }
          }
        },
        adapter: {
          module: 'deepseek.js',
          protocol: 'deepseek.tools',
          path: '/search',
          digest: 'sha256:0215c7c6f6379005a4df28bff805b17038db37f2630c94ea12124da30f5bd781'
        },
        modelService: {
          id: 'Model/keeco/deepseek',
          name: 'deepseek',
          version: '0.2.0',
          endpoint: 'tools',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'completion',
        baseUrl: 'https://api.deepseek.com/beta',
        protocol: 'model.extension',
        operations: { 'model.deepseek.fim': '1.0.0', 'model.deepseek.prefix': '1.0.0' },
        operationSchemas: {
          'model.deepseek.fim': {
            description: '按给定前缀补全文本。',
            path: '/completions',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['prompt'],
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 1000000 },
                suffix: { type: 'string', minLength: 1, maxLength: 1000000 },
                max_tokens: { type: 'integer', minimum: 1, maximum: 4096 },
                temperature: { type: 'number', minimum: 0, maximum: 2 },
                stop: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 256 },
                  minItems: 1,
                  maxItems: 4
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['text'],
              properties: { text: { type: 'string', maxLength: 300000 } }
            }
          },
          'model.deepseek.prefix': {
            description: '从给出的助手回复前缀继续生成。',
            path: '/chat/completions',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['messages', 'prefix'],
              properties: {
                messages: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['role', 'content'],
                    properties: {
                      role: { type: 'string', enum: ['user', 'assistant', 'system'] },
                      content: { type: 'string', minLength: 1, maxLength: 1000000 }
                    }
                  },
                  minItems: 1,
                  maxItems: 256
                },
                prefix: { type: 'string', minLength: 1, maxLength: 200000 },
                max_tokens: { type: 'integer', minimum: 1, maximum: 4096 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['text'],
              properties: { text: { type: 'string', maxLength: 300000 } }
            }
          }
        },
        adapter: {
          module: 'deepseek.js',
          protocol: 'deepseek.beta',
          path: '/completions',
          digest: 'sha256:0215c7c6f6379005a4df28bff805b17038db37f2630c94ea12124da30f5bd781'
        },
        modelService: {
          id: 'Model/keeco/deepseek',
          name: 'deepseek',
          version: '0.2.0',
          endpoint: 'beta',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/gemini',
      name: 'gemini',
      title: 'Google Gemini',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'gemini',
          title: 'Google Gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'live',
          title: 'Google Gemini Live',
          baseUrl: 'https://generativelanguage.googleapis.com/ws',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:a286c533f8075a3837cfb64e260b0e9c1a1b2f839aeebb18ed4e216905753801'
    },
    routes: [
      {
        id: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        protocol: 'gemini.generate_content',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: [
              'gemini-4-argon',
              'gemini-3.8-flash',
              'gemini-3.7-flash',
              'gemini-3.1-pro-preview',
              'gemini-3.1-flash-lite',
              'gemini-3-flash-preview'
            ],
            profile: {
              revision: 'gemini-level-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' }
                  ],
                  bindings: [
                    {
                      target: 'body',
                      path: 'generationConfig.thinkingConfig.thinkingLevel',
                      values: { low: 'LOW', medium: 'MEDIUM', high: 'HIGH' }
                    }
                  ]
                }
              ]
            }
          },
          {
            models: ['gemini-2.5-flash'],
            profile: {
              revision: 'gemini-flash-budget-1',
              controls: [
                {
                  id: 'thinking.budget',
                  label: '思考预算（Token）',
                  description: '设为 0 可关闭思考。',
                  widget: 'integer',
                  minimum: 0,
                  maximum: 24576,
                  bindings: [
                    { target: 'body', path: 'generationConfig.thinkingConfig.thinkingBudget' }
                  ]
                }
              ]
            }
          },
          {
            models: ['gemini-2.5-flash-lite'],
            profile: {
              revision: 'gemini-flash-lite-budget-1',
              controls: [
                {
                  id: 'thinking.budget',
                  label: '思考预算（Token）',
                  widget: 'integer',
                  minimum: 512,
                  maximum: 24576,
                  bindings: [
                    { target: 'body', path: 'generationConfig.thinkingConfig.thinkingBudget' }
                  ]
                }
              ]
            }
          },
          {
            models: ['gemini-2.5-pro'],
            profile: {
              revision: 'gemini-pro-budget-1',
              controls: [
                {
                  id: 'thinking.budget',
                  label: '思考预算（Token）',
                  widget: 'integer',
                  minimum: 128,
                  maximum: 32768,
                  bindings: [
                    { target: 'body', path: 'generationConfig.thinkingConfig.thinkingBudget' }
                  ]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/gemini',
          name: 'gemini',
          version: '0.2.0',
          endpoint: 'gemini',
          discovery: {
            mode: 'list',
            protocol: 'gemini.models',
            endpoint: 'gemini',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta'
          }
        },
        setup: {
          label: 'Google Gemini',
          order: 8,
          suggestedModel: 'gemini-2.5-flash',
          models: [
            {
              id: 'gemini-3.8-flash',
              vision: true,
              audio: true,
              video: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'gemini-4-argon',
              vision: true,
              audio: true,
              video: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'gemini-3.7-flash',
              vision: true,
              audio: true,
              video: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            { id: 'gemini-3.1-pro-preview', vision: true, audio: true, video: true, tools: true },
            { id: 'gemini-3.1-flash-lite', vision: true, audio: true, video: true, tools: true },
            { id: 'gemini-3-flash-preview', vision: true, audio: true, video: true, tools: true },
            { id: 'gemini-2.5-pro', vision: true, audio: true, video: true, tools: true },
            {
              id: 'gemini-2.5-flash',
              vision: true,
              audio: true,
              video: true,
              tools: true,
              reasoning: false,
              contextLength: 1048576
            },
            { id: 'gemini-2.5-flash-lite', vision: true, audio: true, video: true, tools: true }
          ]
        }
      },
      {
        id: 'embeddings',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        protocol: 'gemini.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/gemini',
          name: 'gemini',
          version: '0.2.0',
          endpoint: 'gemini',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'image-generate',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          protocol: 'gemini.image-generate',
          module: 'interaction.js',
          path: '/interactions',
          authentication: 'x-goog-api-key',
          digest: 'sha256:dd5f8e75faf6f8fcc9262a9b47ea8d159258a212be43938747ecbbaf0f95be0c'
        },
        modelService: {
          id: 'Model/keeco/gemini',
          name: 'gemini',
          version: '0.2.0',
          endpoint: 'gemini',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'image-edit',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          protocol: 'gemini.image-edit',
          module: 'interaction.js',
          path: '/interactions',
          authentication: 'x-goog-api-key',
          digest: 'sha256:dd5f8e75faf6f8fcc9262a9b47ea8d159258a212be43938747ecbbaf0f95be0c'
        },
        modelService: {
          id: 'Model/keeco/gemini',
          name: 'gemini',
          version: '0.2.0',
          endpoint: 'gemini',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'speech',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          protocol: 'gemini.speech',
          module: 'interaction.js',
          path: '/interactions',
          authentication: 'x-goog-api-key',
          digest: 'sha256:dd5f8e75faf6f8fcc9262a9b47ea8d159258a212be43938747ecbbaf0f95be0c'
        },
        modelService: {
          id: 'Model/keeco/gemini',
          name: 'gemini',
          version: '0.2.0',
          endpoint: 'gemini',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'live',
        baseUrl: 'https://generativelanguage.googleapis.com/ws',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          protocol: 'gemini.live',
          module: 'live.js',
          path: '/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
          authentication: 'x-goog-api-key',
          digest: 'sha256:9fc7b4dc9c56de006567d0f29408cb3f1f6a5b3038e65844f9895bb76c0db64d'
        },
        modelService: {
          id: 'Model/keeco/gemini',
          name: 'gemini',
          version: '0.2.0',
          endpoint: 'live',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'interactions',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        protocol: 'model.extension',
        operations: {
          'model.interact': '1.0.0',
          'model.audio.music': '1.0.0',
          'model.image.predict': '1.0.0',
          'model.content.tokens': '1.0.0'
        },
        operationSchemas: {
          'model.interact': {
            description:
              '向 Interactions API 提交 input 文本、图像、音频、视频或文档，返回完整步骤。',
            input: { type: 'object', properties: { generation_config: { type: 'object' } } },
            output: { type: 'object' }
          },
          'model.audio.music': {
            description: '用 Lyria 将文字提示或多模态 input 转为音乐及歌词。',
            input: { type: 'object', properties: { generation_config: { type: 'object' } } },
            output: { type: 'object' }
          },
          'model.image.predict': {
            description: '用 Imagen 基于 instances 生成图像。',
            path: '/models/{model}:predict',
            input: {
              type: 'object',
              properties: {
                instances: { type: 'array', items: { type: 'object' } },
                parameters: { type: 'object' }
              },
              required: ['instances']
            },
            output: {
              type: 'object',
              properties: { predictions: { type: 'array', items: { type: 'object' } } },
              required: ['predictions']
            }
          },
          'model.content.tokens': {
            description: '计算多模态内容的输入令牌数。',
            path: '/models/{model}:countTokens',
            input: {
              type: 'object',
              properties: { contents: { type: 'array', items: { type: 'object' } } },
              required: ['contents']
            },
            output: { type: 'object' }
          }
        },
        adapter: {
          protocol: 'gemini.interactions',
          module: 'interaction.js',
          path: '/interactions',
          authentication: 'x-goog-api-key',
          digest: 'sha256:dd5f8e75faf6f8fcc9262a9b47ea8d159258a212be43938747ecbbaf0f95be0c'
        },
        modelService: {
          id: 'Model/keeco/gemini',
          name: 'gemini',
          version: '0.2.0',
          endpoint: 'gemini',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/groq',
      name: 'groq',
      title: 'Groq',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'groq',
          title: 'Groq',
          baseUrl: 'https://api.groq.com/openai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:f6f88cbefe47ce7d8b1e1963e41ef8e17740afcbe32f49a238af8c38100c5590'
    },
    routes: [
      {
        id: 'groq',
        baseUrl: 'https://api.groq.com/openai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
            profile: {
              revision: 'groq-gpt-oss-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          },
          {
            models: ['qwen/qwen3.8-27b'],
            profile: {
              revision: 'groq-qwen-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'none', label: '关闭' },
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/groq',
          name: 'groq',
          version: '0.2.0',
          endpoint: 'groq',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'groq',
            baseUrl: 'https://api.groq.com/openai/v1'
          }
        },
        setup: {
          label: 'Groq',
          order: 18,
          suggestedModel: 'openai/gpt-oss-20b',
          models: [
            { id: 'qwen/qwen3.8-27b', vision: true, reasoning: true },
            { id: 'groq/compound', reasoning: false },
            { id: 'allam-2-7b', reasoning: false }
          ]
        }
      },
      {
        id: 'groq-responses',
        baseUrl: 'https://api.groq.com/openai/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/groq',
          name: 'groq',
          version: '0.2.0',
          endpoint: 'groq',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'groq',
            baseUrl: 'https://api.groq.com/openai/v1'
          }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://api.groq.com/openai/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        modelService: {
          id: 'Model/keeco/groq',
          name: 'groq',
          version: '0.2.0',
          endpoint: 'groq',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'translate',
        baseUrl: 'https://api.groq.com/openai/v1',
        protocol: 'openai.audio.translations',
        operations: { 'model.audio.translate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/groq',
          name: 'groq',
          version: '0.2.0',
          endpoint: 'groq',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'synthesize',
        baseUrl: 'https://api.groq.com/openai/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        modelService: {
          id: 'Model/keeco/groq',
          name: 'groq',
          version: '0.2.0',
          endpoint: 'groq',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/jina',
      name: 'jina',
      title: 'Jina AI',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'standard',
          title: 'Jina OCR',
          baseUrl: 'https://api.jina.ai/v1',
          aliases: [],
          credentials: [
            { id: 'api-key', label: 'Jina API Key', kind: 'api-key', purpose: 'inference' }
          ]
        },
        {
          id: 'deepsearch',
          title: 'Jina DeepSearch',
          baseUrl: 'https://deepsearch.jina.ai/v1',
          aliases: [],
          credentials: [
            { id: 'api-key', label: 'Jina API Key', kind: 'api-key', purpose: 'inference' }
          ]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:fce77355734a2531cd2b9fdc267c6f88dba9bda08c16758441459c000bba7d41'
    },
    routes: [
      {
        id: 'embeddings',
        baseUrl: 'https://api.jina.ai/v1',
        protocol: 'jina.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/jina',
          name: 'jina',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'text',
        baseUrl: 'https://api.jina.ai/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/jina',
          name: 'jina',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'jina-ocr',
        baseUrl: 'https://api.jina.ai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/jina',
          name: 'jina',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        },
        setup: {
          label: 'Jina OCR',
          order: 32,
          suggestedModel: 'jina-ocr-v1',
          models: [{ id: 'jina-ocr-v1', vision: true, tools: false }]
        }
      },
      {
        id: 'jina-deepsearch',
        baseUrl: 'https://deepsearch.jina.ai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/jina',
          name: 'jina',
          version: '0.2.0',
          endpoint: 'deepsearch',
          discovery: { mode: 'manual' }
        },
        setup: { label: 'Jina DeepSearch', order: 33, suggestedModel: 'jina-deepsearch-v1' }
      },
      {
        id: 'rerank',
        baseUrl: 'https://api.jina.ai/v1',
        protocol: 'cohere.rerank',
        operations: { 'model.rerank': '1.0.0' },
        modelService: {
          id: 'Model/keeco/jina',
          name: 'jina',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'processing',
        baseUrl: 'https://api.jina.ai/v1',
        protocol: 'model.extension',
        operations: { 'model.text.segment': '1.0.0', 'model.content.classify': '1.0.0' },
        operationSchemas: {
          'model.text.segment': {
            description: '按语义分段并返回词元总数。',
            input: {
              type: 'object',
              required: ['content'],
              additionalProperties: false,
              properties: {
                content: { type: 'string', minLength: 1, maxLength: 524288 },
                max_chunk_length: { type: 'integer', minimum: 1, maximum: 65536 }
              }
            },
            output: {
              type: 'object',
              required: ['chunks', 'num_tokens'],
              additionalProperties: false,
              properties: {
                num_tokens: { type: 'integer', minimum: 0 },
                chunks: { type: 'array', items: { type: 'string' }, maxItems: 524288 }
              }
            }
          },
          'model.content.classify': {
            description: '以候选标签分类文本或图片。每个输入须指定 text 或 image。',
            path: '/classify',
            input: {
              type: 'object',
              required: ['input', 'labels'],
              additionalProperties: false,
              properties: {
                input: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 32,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      text: { type: 'string', minLength: 1, maxLength: 32768 },
                      image: { type: 'string', minLength: 1, maxLength: 8388608 }
                    }
                  }
                },
                labels: {
                  type: 'array',
                  minItems: 2,
                  maxItems: 128,
                  items: { type: 'string', minLength: 1, maxLength: 1024 }
                }
              }
            },
            output: {
              type: 'object',
              required: ['predictions'],
              additionalProperties: false,
              properties: {
                predictions: {
                  type: 'array',
                  maxItems: 32,
                  minItems: 1,
                  items: {
                    type: 'object',
                    required: ['index', 'prediction', 'score'],
                    additionalProperties: false,
                    properties: {
                      index: { type: 'integer', minimum: 0 },
                      prediction: { type: 'string', maxLength: 1024 },
                      score: { type: 'number' }
                    }
                  }
                }
              }
            }
          }
        },
        adapter: {
          module: 'process.js',
          protocol: 'jina.processing',
          path: '/segment',
          digest: 'sha256:e0942dcb8845a9ee0a88742c7736b5284e187fe2528e88375f883903cb46a3a4'
        },
        modelService: {
          id: 'Model/keeco/jina',
          name: 'jina',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/keeco-gateway',
      name: 'keeco-gateway',
      title: 'KeeCo',
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'gateway',
          baseUrl: 'https://keeco.tlaic.ac.cn/api/llm/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:2da7d51bfe663f26c2d265b49efcc13b43f5ac188930802bebf25ac4c97e3db9'
    },
    routes: [
      {
        id: 'chat',
        baseUrl: 'https://keeco.tlaic.ac.cn/api/llm/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        wire: { chatReasoningModels: ['tlaic-infra/deepseek-v4.1-flash'] },
        modelService: {
          id: 'Model/keeco/keeco-gateway',
          name: 'keeco-gateway',
          version: '0.1.0',
          endpoint: 'gateway',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'gateway',
            baseUrl: 'https://keeco.tlaic.ac.cn/api/llm/v1'
          }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/minimax',
      name: 'minimax',
      title: 'MiniMax（国际）',
      titles: { 'en-US': 'MiniMax (International)' },
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'minimax-cn',
          title: 'MiniMax（中国）',
          titles: { 'en-US': 'MiniMax (China)' },
          baseUrl: 'https://api.minimaxi.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'minimax',
          title: 'MiniMax（国际）',
          titles: { 'en-US': 'MiniMax (International)' },
          baseUrl: 'https://api.minimax.io/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'standard-cn',
          title: 'MiniMax API（中国）',
          baseUrl: 'https://api.minimax.cn/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'messages-cn',
          title: 'MiniMax Messages（中国）',
          baseUrl: 'https://api.minimax.cn/anthropic/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'messages-intl',
          title: 'MiniMax Messages（国际）',
          baseUrl: 'https://api.minimax.io/anthropic/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'video-cn',
          title: 'MiniMax H3 视频（中国）',
          baseUrl: 'https://api.minimax.cn/v2',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'video-intl',
          title: 'MiniMax H3 视频（国际）',
          baseUrl: 'https://api.minimax.io/v2',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'speech-cn',
          title: 'MiniMax 实时语音（中国）',
          baseUrl: 'https://api.minimax.cn/ws/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'speech-intl',
          title: 'MiniMax 实时语音（国际）',
          baseUrl: 'https://api.minimax.io/ws/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:e493c5ecf04bd316316cfb407dfd6515f9718e7f4bc98da3703f6edcb1517e77'
    },
    routes: [
      {
        id: 'minimax-cn',
        baseUrl: 'https://api.minimaxi.com/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['MiniMax-M3.1-Flash'],
            profile: {
              revision: 'minimax-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          },
          {
            models: ['MiniMax-M3'],
            profile: {
              revision: 'minimax-thinking-1',
              controls: [
                {
                  id: 'thinking.enabled',
                  label: '深度思考',
                  widget: 'toggle',
                  bindings: [
                    {
                      target: 'body',
                      path: 'thinking.type',
                      values: { true: 'adaptive', false: 'disabled' }
                    }
                  ]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'minimax-cn',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'minimax-cn',
            baseUrl: 'https://api.minimaxi.com/v1'
          }
        },
        setup: {
          label: 'MiniMax（中国）',
          labels: { 'en-US': 'MiniMax (China)' },
          order: 10,
          suggestedModel: 'MiniMax-M3',
          models: [
            { id: 'MiniMax-M3', vision: true, contextLength: 1048576 },
            {
              id: 'MiniMax-M3.1-Flash',
              vision: true,
              video: true,
              reasoning: true,
              contextLength: 1000000
            }
          ]
        }
      },
      {
        id: 'minimax',
        baseUrl: 'https://api.minimax.io/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['MiniMax-M3.1-Flash'],
            profile: {
              revision: 'minimax-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          },
          {
            models: ['MiniMax-M3'],
            profile: {
              revision: 'minimax-thinking-1',
              controls: [
                {
                  id: 'thinking.enabled',
                  label: '深度思考',
                  widget: 'toggle',
                  bindings: [
                    {
                      target: 'body',
                      path: 'thinking.type',
                      values: { true: 'adaptive', false: 'disabled' }
                    }
                  ]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'minimax',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'minimax',
            baseUrl: 'https://api.minimax.io/v1'
          }
        },
        setup: {
          label: 'MiniMax（国际）',
          labels: { 'en-US': 'MiniMax (International)' },
          order: 11,
          suggestedModel: 'MiniMax-M3',
          models: [
            { id: 'MiniMax-M3', vision: true, contextLength: 1048576 },
            {
              id: 'MiniMax-M3.1-Flash',
              vision: true,
              video: true,
              reasoning: true,
              contextLength: 1000000
            }
          ]
        }
      },
      {
        id: 'chat-cn',
        baseUrl: 'https://api.minimax.cn/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['MiniMax-M3.1-Flash'],
            profile: {
              revision: 'minimax-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          },
          {
            models: ['MiniMax-M3'],
            profile: {
              revision: 'minimax-thinking-1',
              controls: [
                {
                  id: 'thinking.enabled',
                  label: '深度思考',
                  widget: 'toggle',
                  bindings: [
                    {
                      target: 'body',
                      path: 'thinking.type',
                      values: { true: 'adaptive', false: 'disabled' }
                    }
                  ]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'standard-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'responses-cn',
        baseUrl: 'https://api.minimax.cn/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['MiniMax-M3.1-Flash'],
            profile: {
              revision: 'minimax-responses-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning.effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'standard-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'responses-intl',
        baseUrl: 'https://api.minimax.io/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['MiniMax-M3.1-Flash'],
            profile: {
              revision: 'minimax-responses-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning.effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'minimax',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'messages-cn',
        baseUrl: 'https://api.minimax.cn/anthropic/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['MiniMax-M3.1-Flash'],
            profile: {
              revision: 'minimax-messages-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'output_config.effort' }]
                }
              ]
            }
          },
          {
            models: ['MiniMax-M3'],
            profile: {
              revision: 'minimax-thinking-1',
              controls: [
                {
                  id: 'thinking.enabled',
                  label: '深度思考',
                  widget: 'toggle',
                  bindings: [
                    {
                      target: 'body',
                      path: 'thinking.type',
                      values: { true: 'adaptive', false: 'disabled' }
                    }
                  ]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'messages-cn',
          discovery: {
            mode: 'list',
            protocol: 'anthropic.models',
            endpoint: 'messages-cn',
            baseUrl: 'https://api.minimax.cn/anthropic/v1'
          }
        }
      },
      {
        id: 'messages-intl',
        baseUrl: 'https://api.minimax.io/anthropic/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['MiniMax-M3.1-Flash'],
            profile: {
              revision: 'minimax-messages-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'output_config.effort' }]
                }
              ]
            }
          },
          {
            models: ['MiniMax-M3'],
            profile: {
              revision: 'minimax-thinking-1',
              controls: [
                {
                  id: 'thinking.enabled',
                  label: '深度思考',
                  widget: 'toggle',
                  bindings: [
                    {
                      target: 'body',
                      path: 'thinking.type',
                      values: { true: 'adaptive', false: 'disabled' }
                    }
                  ]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'messages-intl',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate-cn',
        baseUrl: 'https://api.minimax.cn/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'standard-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit-cn',
        baseUrl: 'https://api.minimax.cn/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          protocol: 'minimax.image',
          module: 'adapter.js',
          path: '/images/edits',
          digest: 'sha256:e17a4770f2be6459f66d8969dae8bb2f59e013fa5aadb36b228cf01ce6389785'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'standard-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate-intl',
        baseUrl: 'https://api.minimax.io/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'minimax',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit-intl',
        baseUrl: 'https://api.minimax.io/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          protocol: 'minimax.image',
          module: 'adapter.js',
          path: '/images/edits',
          digest: 'sha256:e17a4770f2be6459f66d8969dae8bb2f59e013fa5aadb36b228cf01ce6389785'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'minimax',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tts-cn',
        baseUrl: 'https://api.minimax.cn/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          protocol: 'minimax.speech',
          module: 'adapter.js',
          path: '/t2a_v2',
          digest: 'sha256:e17a4770f2be6459f66d8969dae8bb2f59e013fa5aadb36b228cf01ce6389785'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'standard-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe-cn',
        baseUrl: 'https://api.minimax.cn/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        adapter: {
          protocol: 'minimax.asr',
          module: 'adapter.js',
          path: '/speech_to_text',
          requestEncoding: 'multipart',
          digest: 'sha256:e17a4770f2be6459f66d8969dae8bb2f59e013fa5aadb36b228cf01ce6389785'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'standard-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tts-intl',
        baseUrl: 'https://api.minimax.io/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          protocol: 'minimax.speech',
          module: 'adapter.js',
          path: '/t2a_v2',
          digest: 'sha256:e17a4770f2be6459f66d8969dae8bb2f59e013fa5aadb36b228cf01ce6389785'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'minimax',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe-intl',
        baseUrl: 'https://api.minimax.io/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        adapter: {
          protocol: 'minimax.asr',
          module: 'adapter.js',
          path: '/speech_to_text',
          requestEncoding: 'multipart',
          digest: 'sha256:e17a4770f2be6459f66d8969dae8bb2f59e013fa5aadb36b228cf01ce6389785'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'minimax',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tools-cn',
        baseUrl: 'https://api.minimax.cn/v1',
        protocol: 'model.extension',
        operations: { 'model.minimax.tokens': '1.0.0' },
        operationSchemas: {
          'model.minimax.tokens': {
            description: '估算 Responses 请求中一段文本的输入 token 数。',
            input: {
              type: 'object',
              properties: { text: { type: 'string', minLength: 1, maxLength: 65536 } },
              required: ['text'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: { input_tokens: { type: 'integer', minimum: 0 } },
              required: ['input_tokens'],
              additionalProperties: false
            }
          }
        },
        adapter: {
          protocol: 'minimax.tools',
          module: 'adapter.js',
          path: '/responses/input_tokens',
          digest: 'sha256:e17a4770f2be6459f66d8969dae8bb2f59e013fa5aadb36b228cf01ce6389785'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'standard-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tools-intl',
        baseUrl: 'https://api.minimax.io/v1',
        protocol: 'model.extension',
        operations: {
          'model.minimax.tokens': '1.0.0',
          'model.minimax.music': '1.0.0',
          'model.minimax.lyrics': '1.0.0'
        },
        operationSchemas: {
          'model.minimax.tokens': {
            description: '估算 Responses 请求中一段文本的输入 token 数。',
            input: {
              type: 'object',
              properties: { text: { type: 'string', minLength: 1, maxLength: 65536 } },
              required: ['text'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: { input_tokens: { type: 'integer', minimum: 0 } },
              required: ['input_tokens'],
              additionalProperties: false
            }
          },
          'model.minimax.music': {
            description: '由提示词和歌词生成歌曲，限已开通音乐 API 的账户。',
            path: '/music_generation',
            input: {
              type: 'object',
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 2000 },
                lyrics: { type: 'string', minLength: 1, maxLength: 3500 }
              },
              required: ['prompt', 'lyrics'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } },
              required: ['url'],
              additionalProperties: false
            }
          },
          'model.minimax.lyrics': {
            description: '创作完整歌词，限已开通歌词 API 的账户。',
            path: '/lyrics_generation',
            input: {
              type: 'object',
              properties: { prompt: { type: 'string', minLength: 1, maxLength: 2000 } },
              required: ['prompt'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: {
                song_title: { type: 'string', minLength: 1, maxLength: 1024 },
                lyrics: { type: 'string', minLength: 1, maxLength: 65536 }
              },
              required: ['song_title', 'lyrics'],
              additionalProperties: false
            }
          }
        },
        adapter: {
          protocol: 'minimax.tools',
          module: 'adapter.js',
          path: '/responses/input_tokens',
          digest: 'sha256:e17a4770f2be6459f66d8969dae8bb2f59e013fa5aadb36b228cf01ce6389785'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'minimax',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'h3-cn',
        baseUrl: 'https://api.minimax.cn/v2',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          protocol: 'minimax.h3',
          module: 'video.js',
          path: '/video_generation',
          video: { statusPath: '/query/video_generation' },
          digest: 'sha256:16f70d1fe88734226637f1a020f3927922519b6f8fc9d28c604732627155c17e'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'video-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'h3-intl',
        baseUrl: 'https://api.minimax.io/v2',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          protocol: 'minimax.h3',
          module: 'video.js',
          path: '/video_generation',
          video: { statusPath: '/query/video_generation' },
          digest: 'sha256:16f70d1fe88734226637f1a020f3927922519b6f8fc9d28c604732627155c17e'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'video-intl',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'hailuo',
        baseUrl: 'https://api.minimax.io/v1',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          protocol: 'minimax.hailuo',
          module: 'hailuo.js',
          path: '/video_generation',
          video: {
            statusPath: '/query/video_generation',
            statusQuery: 'task_id',
            filePath: '/files/retrieve'
          },
          digest: 'sha256:db724a65009d9ab91475dd1c3f5bc340900084b1b6d6b7159d09f68c7d83295f'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'minimax',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'live-cn',
        baseUrl: 'https://api.minimax.cn/ws/v1',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          protocol: 'minimax.live',
          module: 'realtime.js',
          path: '/t2a_v2',
          digest: 'sha256:9e1dc57b901e3f743a84791b4f63517e043f329509ce58aa193404516ca06090'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'speech-cn',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'live-intl',
        baseUrl: 'https://api.minimax.io/ws/v1',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          protocol: 'minimax.live',
          module: 'realtime.js',
          path: '/t2a_v2',
          digest: 'sha256:9e1dc57b901e3f743a84791b4f63517e043f329509ce58aa193404516ca06090'
        },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.2.0',
          endpoint: 'speech-intl',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/mistral',
      name: 'mistral',
      title: 'Mistral AI',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'mistral',
          title: 'Mistral AI',
          baseUrl: 'https://api.mistral.ai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'codestral',
          title: 'Mistral Codestral',
          baseUrl: 'https://codestral.mistral.ai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:781960223268722e78dfeac6744a41666b9ed4843b2287f4289521ec64495fcf'
    },
    routes: [
      {
        id: 'mistral',
        baseUrl: 'https://api.mistral.ai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        adapter: {
          module: 'chat.js',
          protocol: 'mistral.chat',
          path: '/chat/completions',
          stream: 'sse',
          digest: 'sha256:83db639671c8f75ffef0e29518a7eb8e5fb1e4eb154e880eef20b1ef543c8a6b'
        },
        modelService: {
          id: 'Model/keeco/mistral',
          name: 'mistral',
          version: '0.2.0',
          endpoint: 'mistral',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'mistral',
            baseUrl: 'https://api.mistral.ai/v1'
          }
        },
        setup: {
          label: 'Mistral AI',
          order: 17,
          suggestedModel: 'mistral-small-latest',
          models: [
            { id: 'mistral-large-latest', vision: true, tools: true, contextLength: 262144 },
            {
              id: 'mistral-large-4',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'mistral-medium-3-5',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 262144
            },
            {
              id: 'mistral-small-latest',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 262144
            },
            { id: 'codestral-latest', tools: true, contextLength: 131072 },
            { id: 'ministral-14b-latest', tools: true, contextLength: 262144 },
            { id: 'ministral-8b-latest', tools: true, contextLength: 262144 },
            { id: 'ministral-3b-latest', tools: true, contextLength: 262144 },
            { id: 'voxtral-small-latest', audio: true, tools: true, contextLength: 32768 },
            { id: 'labs-leanstral-1-5-1', tools: true, reasoning: true, contextLength: 262144 }
          ]
        }
      },
      {
        id: 'codestral',
        baseUrl: 'https://codestral.mistral.ai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/mistral',
          name: 'mistral',
          version: '0.2.0',
          endpoint: 'codestral',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'codestral',
            baseUrl: 'https://codestral.mistral.ai/v1'
          }
        },
        setup: { label: 'Mistral Codestral', order: 19, suggestedModel: 'codestral-latest' }
      },
      {
        id: 'text',
        baseUrl: 'https://api.mistral.ai/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/mistral',
          name: 'mistral',
          version: '0.2.0',
          endpoint: 'mistral',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://api.mistral.ai/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        modelService: {
          id: 'Model/keeco/mistral',
          name: 'mistral',
          version: '0.2.0',
          endpoint: 'mistral',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'synthesize',
        baseUrl: 'https://api.mistral.ai/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          module: 'audio.js',
          protocol: 'mistral.speech',
          path: '/audio/speech',
          digest: 'sha256:c249dbbc7792387fef7f551fffe314d25f8642633c444f95b1dd968e1527926c'
        },
        modelService: {
          id: 'Model/keeco/mistral',
          name: 'mistral',
          version: '0.2.0',
          endpoint: 'mistral',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'asr',
        baseUrl: 'https://api.mistral.ai/v1',
        protocol: 'dashscope.asr.realtime',
        operations: { 'model.audio.transcribe.realtime': '1.0.0' },
        adapter: {
          module: 'audio.js',
          protocol: 'mistral.asr',
          path: '/audio/transcriptions/realtime',
          modelQuery: 'model',
          digest: 'sha256:c249dbbc7792387fef7f551fffe314d25f8642633c444f95b1dd968e1527926c'
        },
        modelService: {
          id: 'Model/keeco/mistral',
          name: 'mistral',
          version: '0.2.0',
          endpoint: 'mistral',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'live-speech',
        baseUrl: 'https://api.mistral.ai/v1',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          module: 'audio.js',
          protocol: 'mistral.tts',
          path: '/audio/speech/realtime',
          modelQuery: 'model',
          digest: 'sha256:c249dbbc7792387fef7f551fffe314d25f8642633c444f95b1dd968e1527926c'
        },
        modelService: {
          id: 'Model/keeco/mistral',
          name: 'mistral',
          version: '0.2.0',
          endpoint: 'mistral',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'mistral-operations',
        baseUrl: 'https://api.mistral.ai/v1',
        protocol: 'model.extension',
        operations: {
          'model.code.fim': '1.0.0',
          'model.document.ocr': '1.0.0',
          'model.text.moderate': '1.0.0',
          'model.chat.moderate': '1.0.0',
          'model.text.classify': '1.0.0',
          'model.chat.classify': '1.0.0'
        },
        operationSchemas: {
          'model.code.fim': {
            description: '填补前后文之间缺失的代码。',
            path: '/fim/completions',
            input: {
              type: 'object',
              required: ['prompt'],
              additionalProperties: false,
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 524288 },
                suffix: { type: 'string', minLength: 0, maxLength: 524288 },
                max_tokens: { type: 'integer', minimum: 1, maximum: 65536 },
                temperature: { type: 'number', minimum: 0, maximum: 1.5 }
              }
            },
            output: {
              type: 'object',
              required: ['text'],
              additionalProperties: false,
              properties: { text: { type: 'string', minLength: 0, maxLength: 1048576 } }
            }
          },
          'model.document.ocr': {
            description: '从 PDF 或图片提取各页 Markdown，接受 HTTPS 或 data URL。',
            path: '/ocr',
            input: {
              type: 'object',
              required: ['kind', 'url'],
              additionalProperties: false,
              properties: {
                kind: { type: 'string', enum: ['document', 'image'] },
                url: { type: 'string', minLength: 1, maxLength: 12582912 },
                pages: {
                  type: 'array',
                  items: { type: 'integer', minimum: 0, maximum: 99999 },
                  minItems: 1,
                  maxItems: 512
                }
              }
            },
            output: {
              type: 'object',
              required: ['pages'],
              additionalProperties: false,
              properties: {
                pages: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['index', 'markdown'],
                    additionalProperties: false,
                    properties: {
                      index: { type: 'integer', minimum: 0, maximum: 99999 },
                      markdown: { type: 'string', minLength: 0, maxLength: 8388608 }
                    }
                  },
                  minItems: 1,
                  maxItems: 10000
                }
              }
            }
          },
          'model.text.moderate': {
            description: '检测文本内容，按类别返回判定和得分。',
            path: '/moderations',
            input: {
              type: 'object',
              required: ['text'],
              additionalProperties: false,
              properties: { text: { type: 'string', minLength: 1, maxLength: 524288 } }
            },
            output: {
              type: 'object',
              required: ['categories'],
              additionalProperties: false,
              properties: {
                categories: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['name', 'flagged', 'score'],
                    additionalProperties: false,
                    properties: {
                      name: { type: 'string', minLength: 1, maxLength: 256 },
                      flagged: { type: 'boolean' },
                      score: { type: 'number' }
                    }
                  },
                  minItems: 1,
                  maxItems: 256
                }
              }
            }
          },
          'model.chat.moderate': {
            description: '按对话上下文进行内容检测。',
            path: '/chat/moderations',
            input: {
              type: 'object',
              required: ['messages'],
              additionalProperties: false,
              properties: {
                messages: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['role', 'content'],
                    additionalProperties: false,
                    properties: {
                      role: { type: 'string', enum: ['user', 'assistant', 'system'] },
                      content: { type: 'string', minLength: 1, maxLength: 524288 }
                    }
                  },
                  minItems: 1,
                  maxItems: 128
                }
              }
            },
            output: {
              type: 'object',
              required: ['categories'],
              additionalProperties: false,
              properties: {
                categories: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['name', 'flagged', 'score'],
                    additionalProperties: false,
                    properties: {
                      name: { type: 'string', minLength: 1, maxLength: 256 },
                      flagged: { type: 'boolean' },
                      score: { type: 'number' }
                    }
                  },
                  minItems: 1,
                  maxItems: 256
                }
              }
            }
          },
          'model.text.classify': {
            description: '使用已部署的分类器对文本评分。',
            path: '/classifications',
            input: {
              type: 'object',
              required: ['text'],
              additionalProperties: false,
              properties: { text: { type: 'string', minLength: 1, maxLength: 524288 } }
            },
            output: {
              type: 'object',
              required: ['scores'],
              additionalProperties: false,
              properties: {
                scores: {
                  type: 'array',
                  items: { type: 'array', items: { type: 'number' }, minItems: 1, maxItems: 4096 },
                  minItems: 1,
                  maxItems: 256
                }
              }
            }
          },
          'model.chat.classify': {
            description: '使用已部署的分类器对对话评分。',
            path: '/chat/classifications',
            input: {
              type: 'object',
              required: ['messages'],
              additionalProperties: false,
              properties: {
                messages: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['role', 'content'],
                    additionalProperties: false,
                    properties: {
                      role: { type: 'string', enum: ['user', 'assistant', 'system'] },
                      content: { type: 'string', minLength: 1, maxLength: 524288 }
                    }
                  },
                  minItems: 1,
                  maxItems: 128
                }
              }
            },
            output: {
              type: 'object',
              required: ['scores'],
              additionalProperties: false,
              properties: {
                scores: {
                  type: 'array',
                  items: { type: 'array', items: { type: 'number' }, minItems: 1, maxItems: 4096 },
                  minItems: 1,
                  maxItems: 256
                }
              }
            }
          }
        },
        adapter: {
          module: 'operations.js',
          protocol: 'mistral.operations',
          path: '/fim/completions',
          digest: 'sha256:c647f99f6a2fc0c10fafd854f0688946ef3b214bbd144293acd8db40b5a97655'
        },
        modelService: {
          id: 'Model/keeco/mistral',
          name: 'mistral',
          version: '0.2.0',
          endpoint: 'mistral',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'codestral-operations',
        baseUrl: 'https://codestral.mistral.ai/v1',
        protocol: 'model.extension',
        operations: { 'model.code.fim': '1.0.0' },
        operationSchemas: {
          'model.code.fim': {
            description: '填补前后文之间缺失的代码。',
            path: '/fim/completions',
            input: {
              type: 'object',
              required: ['prompt'],
              additionalProperties: false,
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 524288 },
                suffix: { type: 'string', minLength: 0, maxLength: 524288 },
                max_tokens: { type: 'integer', minimum: 1, maximum: 65536 },
                temperature: { type: 'number', minimum: 0, maximum: 1.5 }
              }
            },
            output: {
              type: 'object',
              required: ['text'],
              additionalProperties: false,
              properties: { text: { type: 'string', minLength: 0, maxLength: 1048576 } }
            }
          }
        },
        adapter: {
          module: 'operations.js',
          protocol: 'mistral.operations',
          path: '/fim/completions',
          digest: 'sha256:c647f99f6a2fc0c10fafd854f0688946ef3b214bbd144293acd8db40b5a97655'
        },
        modelService: {
          id: 'Model/keeco/mistral',
          name: 'mistral',
          version: '0.2.0',
          endpoint: 'codestral',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/moonshot',
      name: 'moonshot',
      title: 'Moonshot AI · Kimi',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'moonshot',
          title: 'Moonshot AI · Kimi',
          baseUrl: 'https://api.moonshot.ai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'mainland',
          title: 'Moonshot AI · Kimi（中国大陆）',
          titles: { 'en-US': 'Moonshot AI · Kimi (Mainland China)' },
          baseUrl: 'https://api.moonshot.cn/v1',
          aliases: [],
          credentials: [
            {
              id: 'cn-api-key',
              label: 'Kimi 开放平台 API Key',
              labels: { 'en-US': 'Kimi Open Platform API Key' },
              kind: 'api-key',
              purpose: 'inference'
            }
          ]
        },
        {
          id: 'anthropic',
          title: 'Kimi · Anthropic',
          baseUrl: 'https://api.moonshot.ai/anthropic/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'mainland-messages',
          title: 'Kimi · Anthropic（中国大陆）',
          baseUrl: 'https://api.moonshot.cn/anthropic/v1',
          aliases: [],
          credentials: [
            {
              id: 'cn-api-key',
              label: 'Kimi 开放平台 API Key',
              labels: { 'en-US': 'Kimi Open Platform API Key' },
              kind: 'api-key',
              purpose: 'inference'
            }
          ]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:e089e428ea6b200b3d68dae5061a3e08227f359ae65db56e03aaea7fa6f97a61'
    },
    routes: [
      {
        id: 'moonshot',
        baseUrl: 'https://api.moonshot.ai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
            profile: {
              revision: 'kimi-k3-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'high', label: '高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/moonshot',
          name: 'moonshot',
          version: '0.2.0',
          endpoint: 'moonshot',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'moonshot',
            baseUrl: 'https://api.moonshot.ai/v1'
          }
        },
        setup: {
          label: 'Moonshot AI · Kimi',
          order: 9,
          suggestedModel: 'kimi-k3.1-pro',
          models: [
            {
              id: 'kimi-k3.1-pro',
              vision: true,
              video: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'kimi-k3.1-pro-highspeed',
              vision: true,
              video: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'kimi-k3',
              vision: true,
              video: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'kimi-k2.7-code',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 262144
            },
            {
              id: 'kimi-k2.7-code-highspeed',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 262144
            },
            { id: 'kimi-k2.6', vision: true, tools: true, reasoning: true, contextLength: 262144 }
          ]
        }
      },
      {
        id: 'moonshot-cn',
        baseUrl: 'https://api.moonshot.cn/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
            profile: {
              revision: 'kimi-k3-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'high', label: '高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/moonshot',
          name: 'moonshot',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'mainland',
            baseUrl: 'https://api.moonshot.cn/v1'
          }
        },
        setup: {
          label: 'Moonshot AI · Kimi（中国大陆）',
          labels: { 'en-US': 'Moonshot AI · Kimi (Mainland China)' },
          order: 27,
          suggestedModel: 'kimi-k3.1-pro',
          models: [
            {
              id: 'kimi-k3.1-pro',
              vision: true,
              video: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'kimi-k3.1-pro-highspeed',
              vision: true,
              video: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'kimi-k3',
              vision: true,
              video: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            }
          ]
        }
      },
      {
        id: 'responses',
        baseUrl: 'https://api.moonshot.ai/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/moonshot',
          name: 'moonshot',
          version: '0.2.0',
          endpoint: 'moonshot',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'responses-cn',
        baseUrl: 'https://api.moonshot.cn/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/moonshot',
          name: 'moonshot',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'messages',
        baseUrl: 'https://api.moonshot.ai/anthropic/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        wire: { authentication: 'bearer' },
        modelService: {
          id: 'Model/keeco/moonshot',
          name: 'moonshot',
          version: '0.2.0',
          endpoint: 'anthropic',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'messages-cn',
        baseUrl: 'https://api.moonshot.cn/anthropic/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        wire: { authentication: 'bearer' },
        modelService: {
          id: 'Model/keeco/moonshot',
          name: 'moonshot',
          version: '0.2.0',
          endpoint: 'mainland-messages',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tools',
        baseUrl: 'https://api.moonshot.ai/v1',
        protocol: 'model.extension',
        operations: {
          'model.kimi.estimate': '1.0.0',
          'model.kimi.search': '1.0.0',
          'model.kimi.search-pro': '1.0.0',
          'model.kimi.fetch': '1.0.0',
          'model.kimi.upload': '1.0.0'
        },
        operationSchemas: {
          'model.kimi.estimate': {
            description: '估算消息输入的 Token 数量。',
            path: '/tokenizers/estimate-token-count',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['messages'],
              properties: {
                messages: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['role', 'content'],
                    properties: {
                      role: { type: 'string', enum: ['user', 'assistant', 'system'] },
                      content: { type: 'string', minLength: 1, maxLength: 1000000 }
                    }
                  },
                  minItems: 1,
                  maxItems: 256
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['tokens'],
              properties: { tokens: { type: 'integer', minimum: 0, maximum: 2147483647 } }
            }
          },
          'model.kimi.search': {
            description: '使用 Kimi Basic 搜索公开网页。',
            path: '/tools/search',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['text_query'],
              properties: {
                text_query: { type: 'string', minLength: 1, maxLength: 2000 },
                limit: { type: 'integer', minimum: 1, maximum: 10 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['results'],
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['url', 'title'],
                    properties: {
                      title: { type: 'string', maxLength: 4096 },
                      url: { type: 'string', minLength: 1, maxLength: 8192 },
                      snippet: { type: 'string', maxLength: 20000 },
                      text: { type: 'string', maxLength: 300000 },
                      date: { type: 'string', maxLength: 128 }
                    }
                  },
                  minItems: 0,
                  maxItems: 50
                }
              }
            }
          },
          'model.kimi.search-pro': {
            description: '使用 Kimi Pro 搜索公开网页。',
            path: '/tools/search_pro',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['text_query'],
              properties: {
                text_query: { type: 'string', minLength: 1, maxLength: 2000 },
                limit: { type: 'integer', minimum: 1, maximum: 10 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['results'],
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['url', 'title'],
                    properties: {
                      title: { type: 'string', maxLength: 4096 },
                      url: { type: 'string', minLength: 1, maxLength: 8192 },
                      snippet: { type: 'string', maxLength: 20000 },
                      text: { type: 'string', maxLength: 300000 },
                      date: { type: 'string', maxLength: 128 }
                    }
                  },
                  minItems: 0,
                  maxItems: 50
                }
              }
            }
          },
          'model.kimi.fetch': {
            description: '由 Kimi 获取公开网页的 Markdown 正文。',
            path: '/tools/fetch',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['url', 'title', 'markdown'],
              properties: {
                url: { type: 'string', minLength: 1, maxLength: 8192 },
                title: { type: 'string', maxLength: 4096 },
                markdown: { type: 'string', maxLength: 12000000 }
              }
            }
          },
          'model.kimi.upload': {
            description:
              '将图片或视频附件上传并保存到 Kimi，返回可在该账户对话中引用的 ms:// 地址。',
            path: '/files',
            requestEncoding: 'multipart',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['file'],
              properties: {
                file: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'url'],
              properties: {
                id: { type: 'string', minLength: 1, maxLength: 256 },
                url: { type: 'string', minLength: 1, maxLength: 268 }
              }
            }
          }
        },
        adapter: {
          module: 'kimi.js',
          protocol: 'kimi.tools',
          path: '/tools/search',
          digest: 'sha256:ae8a945374b6e80491fba7dc76aed82c31d47253bceb7546ae3fa795c75e4d94'
        },
        modelService: {
          id: 'Model/keeco/moonshot',
          name: 'moonshot',
          version: '0.2.0',
          endpoint: 'moonshot',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tools-cn',
        baseUrl: 'https://api.moonshot.cn/v1',
        protocol: 'model.extension',
        operations: {
          'model.kimi.estimate': '1.0.0',
          'model.kimi.search': '1.0.0',
          'model.kimi.search-pro': '1.0.0',
          'model.kimi.fetch': '1.0.0',
          'model.kimi.upload': '1.0.0'
        },
        operationSchemas: {
          'model.kimi.estimate': {
            description: '估算消息输入的 Token 数量。',
            path: '/tokenizers/estimate-token-count',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['messages'],
              properties: {
                messages: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['role', 'content'],
                    properties: {
                      role: { type: 'string', enum: ['user', 'assistant', 'system'] },
                      content: { type: 'string', minLength: 1, maxLength: 1000000 }
                    }
                  },
                  minItems: 1,
                  maxItems: 256
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['tokens'],
              properties: { tokens: { type: 'integer', minimum: 0, maximum: 2147483647 } }
            }
          },
          'model.kimi.search': {
            description: '使用 Kimi Basic 搜索公开网页。',
            path: '/tools/search',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['text_query'],
              properties: {
                text_query: { type: 'string', minLength: 1, maxLength: 2000 },
                limit: { type: 'integer', minimum: 1, maximum: 10 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['results'],
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['url', 'title'],
                    properties: {
                      title: { type: 'string', maxLength: 4096 },
                      url: { type: 'string', minLength: 1, maxLength: 8192 },
                      snippet: { type: 'string', maxLength: 20000 },
                      text: { type: 'string', maxLength: 300000 },
                      date: { type: 'string', maxLength: 128 }
                    }
                  },
                  minItems: 0,
                  maxItems: 50
                }
              }
            }
          },
          'model.kimi.search-pro': {
            description: '使用 Kimi Pro 搜索公开网页。',
            path: '/tools/search_pro',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['text_query'],
              properties: {
                text_query: { type: 'string', minLength: 1, maxLength: 2000 },
                limit: { type: 'integer', minimum: 1, maximum: 10 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['results'],
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['url', 'title'],
                    properties: {
                      title: { type: 'string', maxLength: 4096 },
                      url: { type: 'string', minLength: 1, maxLength: 8192 },
                      snippet: { type: 'string', maxLength: 20000 },
                      text: { type: 'string', maxLength: 300000 },
                      date: { type: 'string', maxLength: 128 }
                    }
                  },
                  minItems: 0,
                  maxItems: 50
                }
              }
            }
          },
          'model.kimi.fetch': {
            description: '由 Kimi 获取公开网页的 Markdown 正文。',
            path: '/tools/fetch',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['url', 'title', 'markdown'],
              properties: {
                url: { type: 'string', minLength: 1, maxLength: 8192 },
                title: { type: 'string', maxLength: 4096 },
                markdown: { type: 'string', maxLength: 12000000 }
              }
            }
          },
          'model.kimi.upload': {
            description:
              '将图片或视频附件上传并保存到 Kimi，返回可在该账户对话中引用的 ms:// 地址。',
            path: '/files',
            requestEncoding: 'multipart',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['file'],
              properties: {
                file: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'url'],
              properties: {
                id: { type: 'string', minLength: 1, maxLength: 256 },
                url: { type: 'string', minLength: 1, maxLength: 268 }
              }
            }
          }
        },
        adapter: {
          module: 'kimi.js',
          protocol: 'kimi.tools',
          path: '/tools/search',
          digest: 'sha256:ae8a945374b6e80491fba7dc76aed82c31d47253bceb7546ae3fa795c75e4d94'
        },
        modelService: {
          id: 'Model/keeco/moonshot',
          name: 'moonshot',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/novita',
      name: 'novita',
      title: 'Novita AI',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'novita',
          title: 'Novita AI',
          baseUrl: 'https://api.novita.ai/openai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'h3',
          title: 'Novita · MiniMax H3',
          baseUrl: 'https://api.novita.ai/v3/minimax-en/v2',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'minimax',
          title: 'Novita · MiniMax Speech',
          baseUrl: 'https://api.novita.ai/v3/minimax-en/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'fish',
          title: 'Novita · Fish Audio',
          baseUrl: 'https://api.novita.ai/v4beta',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'inworld',
          title: 'Novita · Inworld TTS 2',
          baseUrl: 'https://api.novita.ai/v3/inworld-tts-2/tts/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'bland',
          title: 'Novita · Bland BTTS',
          baseUrl: 'https://api.novita.ai/v3/bland-tts/v2',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'web',
          title: 'Novita · Exa / Tavily',
          baseUrl: 'https://api.novita.ai/v3',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'decision',
          title: 'Novita · AutoTrust JEV-27B-VL',
          baseUrl: 'https://api.novita.ai/v3/autotrust/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:f6c7966d67a044aedd4d08af1ba0d9dae41eded2f29ebe0b8f0bc280f294da78'
    },
    routes: [
      {
        id: 'novita',
        baseUrl: 'https://api.novita.ai/openai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'novita',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'novita',
            baseUrl: 'https://api.novita.ai/openai/v1'
          }
        },
        setup: {
          label: 'Novita AI',
          order: 24,
          suggestedModel: 'deepseek/deepseek-v4-flash',
          models: [
            { id: 'deepseek/deepseek-v4-pro', reasoning: true, contextLength: 1048576 },
            { id: 'deepseek/deepseek-v4-flash', reasoning: true, contextLength: 1048576 },
            { id: 'deepseek/deepseek-v3.2', reasoning: true, contextLength: 163840 },
            { id: 'moonshotai/kimi-k3', vision: true, reasoning: true, contextLength: 1048576 },
            {
              id: 'moonshotai/kimi-k2.7-code',
              vision: true,
              reasoning: true,
              contextLength: 262144
            },
            { id: 'moonshotai/kimi-k2.6', vision: true, reasoning: true, contextLength: 262144 },
            { id: 'zai-org/glm-5.2', reasoning: true, contextLength: 1048576 },
            { id: 'zai-org/glm-5.1', reasoning: true, contextLength: 204800 },
            { id: 'zai-org/glm-4.7', reasoning: true, contextLength: 204800 },
            { id: 'minimax/minimax-m3', vision: true, reasoning: true, contextLength: 1000000 },
            { id: 'minimax/minimax-m2.7', reasoning: true, contextLength: 204800 },
            { id: 'qwen/qwen3.7-max', reasoning: true, contextLength: 1000000 },
            { id: 'qwen/qwen3.6-plus', vision: true, reasoning: true, contextLength: 1000000 },
            { id: 'qwen/qwen3.5-397b-a17b', vision: true, reasoning: true, contextLength: 262144 },
            { id: 'qwen/qwen3-coder-480b-a35b-instruct', contextLength: 262144 },
            { id: 'xiaomimimo/mimo-v2.5-pro', reasoning: true, contextLength: 1048576 },
            { id: 'openai/gpt-oss-120b', reasoning: true, contextLength: 131072 },
            { id: 'google/gemma-4-31b-it', vision: true, reasoning: true, contextLength: 262144 },
            { id: 'meta-llama/llama-3.1-8b-instruct', contextLength: 16384 }
          ]
        }
      },
      {
        id: 'embed',
        baseUrl: 'https://api.novita.ai/openai/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'novita',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'rank',
        baseUrl: 'https://api.novita.ai/openai/v1',
        protocol: 'cohere.rerank',
        operations: { 'model.rerank': '1.0.0' },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'novita',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'design',
        baseUrl: 'https://api.novita.ai/openai/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'novita',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'layers',
        baseUrl: 'https://api.novita.ai/openai/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          module: 'novita.js',
          protocol: 'novita.layer',
          path: '/images/edits',
          requestEncoding: 'multipart',
          digest: 'sha256:13f2fc4a9180ab854a75677ce95c86d5700dd36145f8e58d496b7584582b9090'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'novita',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'h3',
        baseUrl: 'https://api.novita.ai/v3/minimax-en/v2',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          module: 'h3.js',
          protocol: 'h3.video',
          path: '/video_generation',
          video: { statusPath: '/query/video_generation' },
          digest: 'sha256:1b84d971fd307d71a5a66450fca6575445aa25d536f663ea81582ec004955e8b'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'h3',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'minimax-tts',
        baseUrl: 'https://api.novita.ai/v3/minimax-en/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          module: 'voices.js',
          protocol: 'voices.minimax',
          path: '/t2a_v2',
          digest: 'sha256:e9c645777751875eade93b76b0d2cef53d102968a0a11c47511e04e47069ce71'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'minimax',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'minimax-asr',
        baseUrl: 'https://api.novita.ai/v3/minimax-en/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        adapter: {
          module: 'voices.js',
          protocol: 'voices.asr',
          path: '/speech_to_text',
          requestEncoding: 'multipart',
          digest: 'sha256:e9c645777751875eade93b76b0d2cef53d102968a0a11c47511e04e47069ce71'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'minimax',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'fish-tts',
        baseUrl: 'https://api.novita.ai/v4beta',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          module: 'voices.js',
          protocol: 'voices.fish',
          path: '/txt2speech',
          binary: 'audio',
          digest: 'sha256:e9c645777751875eade93b76b0d2cef53d102968a0a11c47511e04e47069ce71'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'fish',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'inworld-tts',
        baseUrl: 'https://api.novita.ai/v3/inworld-tts-2/tts/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          module: 'voices.js',
          protocol: 'voices.inworld',
          path: '/voice',
          digest: 'sha256:e9c645777751875eade93b76b0d2cef53d102968a0a11c47511e04e47069ce71'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'inworld',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'bland-tts',
        baseUrl: 'https://api.novita.ai/v3/bland-tts/v2',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          module: 'voices.js',
          protocol: 'voices.bland',
          path: '/tts',
          binary: 'audio',
          digest: 'sha256:e9c645777751875eade93b76b0d2cef53d102968a0a11c47511e04e47069ce71'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'bland',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'completion',
        baseUrl: 'https://api.novita.ai/openai/v1',
        protocol: 'model.extension',
        operations: { 'model.novita.completion': '1.0.0' },
        operationSchemas: {
          'model.novita.completion': {
            description: '按给定前缀补全文本。',
            path: '/completions',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['prompt'],
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 1000000 },
                max_tokens: { type: 'integer', minimum: 1, maximum: 4096 },
                temperature: { type: 'number', minimum: 0, maximum: 2 },
                stop: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 256 },
                  minItems: 1,
                  maxItems: 4
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['text'],
              properties: { text: { type: 'string', maxLength: 300000 } }
            }
          }
        },
        adapter: {
          module: 'novita.js',
          protocol: 'novita.completion',
          path: '/completions',
          digest: 'sha256:13f2fc4a9180ab854a75677ce95c86d5700dd36145f8e58d496b7584582b9090'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'novita',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'video-tools',
        baseUrl: 'https://api.novita.ai/v3/minimax-en/v2',
        protocol: 'model.extension',
        operations: {
          'model.novita.rewrite': '1.0.0',
          'model.novita.regenerate': '1.0.0',
          'model.novita.reference': '1.0.0'
        },
        operationSchemas: {
          'model.novita.rewrite': {
            description: '由 H3-Context-IR 结合文本和可选参考图编写视频提示词。',
            path: '/h3_context_ir',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['prompt'],
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 7000 },
                image: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                },
                duration: { type: 'integer', minimum: 4, maximum: 15 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['prompt'],
              properties: { prompt: { type: 'string', minLength: 1, maxLength: 100000 } }
            }
          },
          'model.novita.regenerate': {
            description:
              '用 MiniMax-H3 将自有的 768P 视频补生成 2K 版本。需提供原始提示词和带音轨的 MP4。',
            path: '/video_regeneration',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['prompt', 'file'],
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 7000 },
                file: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } }
            }
          },
          'model.novita.reference': {
            description: '使用参考图、参考音频或参考视频生成视频，返回临时地址。',
            path: '/video_generation',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['prompt', 'duration'],
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 7000 },
                image: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                },
                reference_audio: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                },
                file: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                },
                duration: { type: 'integer', minimum: 4, maximum: 15 },
                resolution: { type: 'string', enum: ['768P', '480P', '2K'] },
                ratio: {
                  type: 'string',
                  enum: ['16:9', '9:16', '1:1', '3:4', '4:3', '21:9', 'adaptive']
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } }
            }
          }
        },
        adapter: {
          module: 'h3.js',
          protocol: 'h3.tools',
          path: '/h3_context_ir',
          poll: {
            path: '/query/video_generation',
            method: 'GET',
            maxAttempts: 60,
            intervalMs: 10000
          },
          digest: 'sha256:1b84d971fd307d71a5a66450fca6575445aa25d536f663ea81582ec004955e8b'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'h3',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'voice-tools',
        baseUrl: 'https://api.novita.ai/v3/minimax-en/v1',
        protocol: 'model.extension',
        operations: { 'model.novita.voice.design': '1.0.0', 'model.novita.speech.long': '1.0.0' },
        operationSchemas: {
          'model.novita.voice.design': {
            description: '由文本描述创建 MiniMax 音色，返回供应商音色 ID 与 Base64 试听音频。',
            path: '/voice_design',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['prompt', 'preview_text'],
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 1000 },
                preview_text: { type: 'string', minLength: 1, maxLength: 500 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['voice_id', 'data'],
              properties: {
                voice_id: { type: 'string', minLength: 1, maxLength: 256 },
                data: { type: 'string', minLength: 1, maxLength: 15000000 }
              }
            }
          },
          'model.novita.speech.long': {
            description: '异步合成长文本，返回任务 ID、文件 ID 及临时下载链接。',
            path: '/t2a_async_v2',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['text', 'voice_id'],
              properties: {
                text: { type: 'string', minLength: 1, maxLength: 100000 },
                voice_id: { type: 'string', minLength: 1, maxLength: 256 },
                speed: { type: 'number', minimum: 0.5, maximum: 2 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['task_id', 'file_id', 'url'],
              properties: {
                task_id: { type: 'string', minLength: 1, maxLength: 128 },
                file_id: { type: 'string', minLength: 1, maxLength: 128 },
                url: { type: 'string', minLength: 1, maxLength: 16384 }
              }
            }
          }
        },
        adapter: {
          module: 'voices.js',
          protocol: 'voices.tools',
          path: '/voice_design',
          poll: {
            path: '/query/t2a_async_query_v2',
            filePath: '/files/retrieve',
            method: 'GET',
            query: 'task_id',
            maxAttempts: 60,
            intervalMs: 2000
          },
          digest: 'sha256:e9c645777751875eade93b76b0d2cef53d102968a0a11c47511e04e47069ce71'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'minimax',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'web-tools',
        baseUrl: 'https://api.novita.ai/v3',
        protocol: 'model.extension',
        operations: {
          'model.novita.exa.search': '1.0.0',
          'model.novita.exa.contents': '1.0.0',
          'model.novita.exa.answer': '1.0.0',
          'model.novita.tavily.search': '1.0.0',
          'model.novita.tavily.extract': '1.0.0',
          'model.novita.tavily.map': '1.0.0',
          'model.novita.tavily.crawl': '1.0.0'
        },
        operationSchemas: {
          'model.novita.exa.search': {
            description: '用 Exa 搜索公开网页。',
            path: '/exa/search',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['query'],
              properties: {
                query: { type: 'string', minLength: 1, maxLength: 4096 },
                limit: { type: 'integer', minimum: 1, maximum: 20 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['results'],
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['url'],
                    properties: {
                      url: { type: 'string', minLength: 1, maxLength: 8192 },
                      title: { type: 'string', maxLength: 8000 },
                      content: { type: 'string', maxLength: 1300000 }
                    }
                  },
                  minItems: 0,
                  maxItems: 50
                }
              }
            }
          },
          'model.novita.exa.contents': {
            description: '用 Exa 获取公开网页内容。',
            path: '/exa/contents',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['urls'],
              properties: {
                urls: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 8192 },
                  minItems: 1,
                  maxItems: 10
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['results'],
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['url'],
                    properties: {
                      url: { type: 'string', minLength: 1, maxLength: 8192 },
                      title: { type: 'string', maxLength: 8000 },
                      content: { type: 'string', maxLength: 1300000 }
                    }
                  },
                  minItems: 0,
                  maxItems: 50
                }
              }
            }
          },
          'model.novita.exa.answer': {
            description: '用 Exa 回答问题并列出引用。',
            path: '/exa/answer',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['query'],
              properties: { query: { type: 'string', minLength: 1, maxLength: 4096 } }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['answer', 'citations'],
              properties: {
                answer: { type: 'string', maxLength: 250000 },
                citations: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['url'],
                    properties: {
                      url: { type: 'string', minLength: 1, maxLength: 8192 },
                      title: { type: 'string', maxLength: 8000 },
                      content: { type: 'string', maxLength: 1300000 }
                    }
                  },
                  minItems: 0,
                  maxItems: 50
                }
              }
            }
          },
          'model.novita.tavily.search': {
            description: '用 Tavily 搜索公开网页。',
            path: '/tavily/search',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['query'],
              properties: {
                query: { type: 'string', minLength: 1, maxLength: 4096 },
                limit: { type: 'integer', minimum: 1, maximum: 20 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['results'],
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['url'],
                    properties: {
                      url: { type: 'string', minLength: 1, maxLength: 8192 },
                      title: { type: 'string', maxLength: 8000 },
                      content: { type: 'string', maxLength: 1300000 }
                    }
                  },
                  minItems: 0,
                  maxItems: 50
                }
              }
            }
          },
          'model.novita.tavily.extract': {
            description: '由 Tavily 提取公开网页文本。',
            path: '/tavily/extract',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['urls'],
              properties: {
                urls: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 8192 },
                  minItems: 1,
                  maxItems: 10
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['results'],
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['url'],
                    properties: {
                      url: { type: 'string', minLength: 1, maxLength: 8192 },
                      title: { type: 'string', maxLength: 8000 },
                      content: { type: 'string', maxLength: 1300000 }
                    }
                  },
                  minItems: 0,
                  maxItems: 50
                }
              }
            }
          },
          'model.novita.tavily.map': {
            description: '由 Tavily 列出公开网站的页面链接。',
            path: '/tavily/map',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: {
                url: { type: 'string', minLength: 1, maxLength: 8192 },
                limit: { type: 'integer', minimum: 1, maximum: 20 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['urls'],
              properties: {
                urls: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 8192 },
                  minItems: 0,
                  maxItems: 20
                }
              }
            }
          },
          'model.novita.tavily.crawl': {
            description: '由 Tavily 读取公开网站页面的文本。',
            path: '/tavily/crawl',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: {
                url: { type: 'string', minLength: 1, maxLength: 8192 },
                limit: { type: 'integer', minimum: 1, maximum: 20 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['results'],
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['url'],
                    properties: {
                      url: { type: 'string', minLength: 1, maxLength: 8192 },
                      title: { type: 'string', maxLength: 8000 },
                      content: { type: 'string', maxLength: 1300000 }
                    }
                  },
                  minItems: 0,
                  maxItems: 50
                }
              }
            }
          }
        },
        adapter: {
          module: 'novita.js',
          protocol: 'novita.web',
          path: '/exa/search',
          digest: 'sha256:13f2fc4a9180ab854a75677ce95c86d5700dd36145f8e58d496b7584582b9090'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'web',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'decide',
        baseUrl: 'https://api.novita.ai/v3/autotrust/v1',
        protocol: 'model.extension',
        operations: { 'model.novita.decide': '1.0.0' },
        operationSchemas: {
          'model.novita.decide': {
            description: '让 JEV-27B-VL 根据文字和可选图片做是非题、评分或单项选择。',
            path: '/decide',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'question'],
              properties: {
                state: { type: 'string', minLength: 1, maxLength: 1000000 },
                image: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                },
                kind: { type: 'string', enum: ['noul', 'score', 'choice'] },
                question: { type: 'string', minLength: 1, maxLength: 16000 },
                options: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 1024 },
                  minItems: 2,
                  maxItems: 256
                },
                thinking: { type: 'string', enum: ['off', 'auto', 'on'] },
                threshold: { type: 'number', minimum: 0, maximum: 1 },
                reasoning_effort: { type: 'string', enum: ['xhigh', 'medium', 'low'] },
                think_budget: { type: 'integer', minimum: 1, maximum: 32000 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['choice', 'choice_index', 'options', 'probabilities'],
              properties: {
                choice: { type: 'string', minLength: 1, maxLength: 1024 },
                choice_index: { type: 'integer', minimum: 0, maximum: 255 },
                options: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 1024 },
                  minItems: 2,
                  maxItems: 256
                },
                probabilities: {
                  type: 'array',
                  items: { type: 'number', minimum: 0, maximum: 1 },
                  minItems: 2,
                  maxItems: 256
                }
              }
            }
          }
        },
        adapter: {
          module: 'novita.js',
          protocol: 'novita.decision',
          path: '/decide',
          digest: 'sha256:13f2fc4a9180ab854a75677ce95c86d5700dd36145f8e58d496b7584582b9090'
        },
        modelService: {
          id: 'Model/keeco/novita',
          name: 'novita',
          version: '0.2.0',
          endpoint: 'decision',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/nvidia',
      name: 'nvidia',
      title: 'NVIDIA NIM',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'nvidia',
          title: 'NVIDIA NIM',
          baseUrl: 'https://integrate.api.nvidia.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'retrieval',
          title: 'NVIDIA NeMo Retriever',
          baseUrl: 'https://ai.api.nvidia.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'flux',
          title: 'NVIDIA FLUX',
          baseUrl: 'https://ai.api.nvidia.com/v1/genai/black-forest-labs',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'diffusion',
          title: 'NVIDIA Stable Diffusion',
          baseUrl: 'https://ai.api.nvidia.com/v1/genai/stabilityai',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:24fb488f0b58822b1350aaff0faf63c27242e9b153c50c146616e4ea8296c82c'
    },
    routes: [
      {
        id: 'nvidia',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/nvidia',
          name: 'nvidia',
          version: '0.2.0',
          endpoint: 'nvidia',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'nvidia',
            baseUrl: 'https://integrate.api.nvidia.com/v1'
          }
        },
        setup: {
          label: 'NVIDIA NIM',
          order: 21,
          suggestedModel: 'google/gemma-4-31b-it',
          models: [
            { id: 'nvidia/nemotron-3.5-super-vl-120b-a12b', vision: true },
            {
              id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
              vision: true,
              audio: true,
              video: true,
              reasoning: true
            },
            { id: 'openai/gpt-oss-20b', tools: true, reasoning: true }
          ]
        }
      },
      {
        id: 'text',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        adapter: {
          module: 'retrieval.js',
          protocol: 'nvidia.embed',
          path: '/embeddings',
          digest: 'sha256:76b77ff7ae115c3d32b57e2155a328f60ef3a59e62ae19e8354ee7a4c730868d'
        },
        modelService: {
          id: 'Model/keeco/nvidia',
          name: 'nvidia',
          version: '0.2.0',
          endpoint: 'nvidia',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'multimodal',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        protocol: 'multimodal.embeddings',
        operations: { 'model.embed': '1.0.0' },
        adapter: {
          module: 'retrieval.js',
          protocol: 'nvidia.embed',
          path: '/embeddings',
          digest: 'sha256:76b77ff7ae115c3d32b57e2155a328f60ef3a59e62ae19e8354ee7a4c730868d'
        },
        modelService: {
          id: 'Model/keeco/nvidia',
          name: 'nvidia',
          version: '0.2.0',
          endpoint: 'nvidia',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'rerank',
        baseUrl: 'https://ai.api.nvidia.com/v1',
        protocol: 'cohere.rerank',
        operations: { 'model.rerank': '1.0.0' },
        adapter: {
          module: 'retrieval.js',
          protocol: 'nvidia.rerank',
          path: '/retrieval/nvidia/reranking',
          digest: 'sha256:76b77ff7ae115c3d32b57e2155a328f60ef3a59e62ae19e8354ee7a4c730868d'
        },
        modelService: {
          id: 'Model/keeco/nvidia',
          name: 'nvidia',
          version: '0.2.0',
          endpoint: 'retrieval',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'flux',
        baseUrl: 'https://ai.api.nvidia.com/v1/genai/black-forest-labs',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          module: 'flux.js',
          protocol: 'nvidia.flux',
          path: '/{model}',
          digest: 'sha256:dd68c5498bc0ec80ccca5a381b7ace89806a5bf19e8d583dce977531e5b1b54b'
        },
        modelService: {
          id: 'Model/keeco/nvidia',
          name: 'nvidia',
          version: '0.2.0',
          endpoint: 'flux',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'sdxl',
        baseUrl: 'https://ai.api.nvidia.com/v1/genai/stabilityai',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          module: 'sdxl.js',
          protocol: 'nvidia.sdxl',
          path: '/stable-diffusion-xl',
          digest: 'sha256:38cd618aae81673d718265d4d05bcd332a7e6e02136495bdac076bd873fdbf6f'
        },
        modelService: {
          id: 'Model/keeco/nvidia',
          name: 'nvidia',
          version: '0.2.0',
          endpoint: 'diffusion',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/openai',
      name: 'openai',
      title: 'OpenAI',
      version: '0.2.0',
      source: 'builtin',
      presentation: { featured: true },
      endpoints: [
        {
          id: 'openai',
          title: 'OpenAI',
          baseUrl: 'https://api.openai.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'live',
          title: 'OpenAI Live',
          baseUrl: 'https://api.openai.com/v1/live',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [
        {
          id: 'organization-language',
          version: '1.0.0',
          protocol: 'openai.organization.usage',
          endpoint: 'organization',
          baseUrl: 'https://api.openai.com/v1',
          credential: {
            id: 'admin-key',
            label: 'OpenAI Admin API Key',
            kind: 'api-key',
            purpose: 'administration'
          }
        }
      ],
      digest: 'sha256:bcb240ecbbe56c4bebedca3f57ab0dd502cba8f03f8e96570ff2d31644d3cac1'
    },
    routes: [
      {
        id: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        wire: { outputTokens: 'max_completion_tokens' },
        parameterProfiles: [
          {
            models: ['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'],
            profile: {
              revision: 'gpt-5.6-chat-2',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'none', label: '关闭' },
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                },
                {
                  id: 'response.verbosity',
                  label: '回答详略',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '简洁' },
                    { value: 'medium', label: '适中' },
                    { value: 'high', label: '详细' }
                  ],
                  bindings: [{ target: 'body', path: 'verbosity' }]
                }
              ]
            }
          },
          {
            models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano'],
            profile: {
              revision: 'gpt-5.4-chat-2',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'none', label: '关闭' },
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                },
                {
                  id: 'response.verbosity',
                  label: '回答详略',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '简洁' },
                    { value: 'medium', label: '适中' },
                    { value: 'high', label: '详细' }
                  ],
                  bindings: [{ target: 'body', path: 'verbosity' }]
                }
              ]
            }
          },
          {
            models: ['o3', 'o3-mini', 'o4-mini'],
            profile: {
              revision: 'o-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'openai',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'openai',
            baseUrl: 'https://api.openai.com/v1'
          }
        },
        setup: {
          label: 'OpenAI',
          order: 6,
          suggestedModel: 'gpt-4.1-mini',
          models: [
            {
              id: 'gpt-6.1-sol',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1050000
            },
            {
              id: 'gpt-6-astra',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1050000
            },
            { id: 'gpt-6-sol', vision: true, tools: true, reasoning: true, contextLength: 1050000 },
            {
              id: 'gpt-6-luna',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1050000
            },
            { id: 'gpt-5.6', vision: true, tools: true, reasoning: true, contextLength: 1050000 },
            {
              id: 'gpt-5.6-sol',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1050000
            },
            {
              id: 'gpt-5.6-terra',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1050000
            },
            {
              id: 'gpt-5.6-luna',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1050000
            },
            { id: 'gpt-5.5', vision: true, tools: true, reasoning: true, contextLength: 1050000 },
            { id: 'gpt-5.5-pro', contextLength: 1050000 },
            { id: 'gpt-5.4', vision: true, tools: true, reasoning: true, contextLength: 1050000 },
            { id: 'gpt-5.4-pro', contextLength: 1050000 },
            { id: 'gpt-5.4-mini', contextLength: 400000 },
            { id: 'gpt-5.4-nano', contextLength: 400000 },
            { id: 'gpt-4.1', contextLength: 1047576 },
            { id: 'gpt-4.1-mini', contextLength: 1047576 },
            { id: 'gpt-4.1-nano', contextLength: 1047576 },
            { id: 'gpt-4o', vision: true, tools: true, reasoning: false, contextLength: 128000 },
            { id: 'gpt-4o-2024-11-20', contextLength: 128000 },
            {
              id: 'gpt-4o-mini',
              vision: true,
              tools: true,
              reasoning: false,
              contextLength: 128000
            },
            { id: 'o3', contextLength: 200000 },
            { id: 'o3-mini', contextLength: 200000 },
            { id: 'o4-mini', contextLength: 200000 }
          ]
        }
      },
      {
        id: 'responses',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['gpt-6.1-sol', 'gpt-6-astra'],
            profile: {
              revision: 'gpt-6-responses-2',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning.effort' }]
                },
                {
                  id: 'response.verbosity',
                  label: '回答详略',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '简洁' },
                    { value: 'medium', label: '适中' },
                    { value: 'high', label: '详细' }
                  ],
                  bindings: [{ target: 'body', path: 'text.verbosity' }]
                }
              ]
            }
          },
          {
            models: [
              'gpt-6-sol',
              'gpt-6-luna',
              'gpt-5.6',
              'gpt-5.6-sol',
              'gpt-5.6-terra',
              'gpt-5.6-luna'
            ],
            profile: {
              revision: 'gpt-5.6-responses-2',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'none', label: '关闭' },
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning.effort' }]
                },
                {
                  id: 'response.verbosity',
                  label: '回答详略',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '简洁' },
                    { value: 'medium', label: '适中' },
                    { value: 'high', label: '详细' }
                  ],
                  bindings: [{ target: 'body', path: 'text.verbosity' }]
                }
              ]
            }
          },
          {
            models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano'],
            profile: {
              revision: 'gpt-5.4-responses-2',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'none', label: '关闭' },
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning.effort' }]
                },
                {
                  id: 'response.verbosity',
                  label: '回答详略',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '简洁' },
                    { value: 'medium', label: '适中' },
                    { value: 'high', label: '详细' }
                  ],
                  bindings: [{ target: 'body', path: 'text.verbosity' }]
                }
              ]
            }
          },
          {
            models: ['gpt-5.5-pro', 'gpt-5.4-pro'],
            profile: {
              revision: 'gpt-pro-responses-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning.effort' }]
                }
              ]
            }
          },
          {
            models: ['o3', 'o3-mini', 'o4-mini'],
            profile: {
              revision: 'o-responses-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning.effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'openai',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'openai',
            baseUrl: 'https://api.openai.com/v1'
          }
        }
      },
      {
        id: 'embeddings',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'openai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'openai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'openai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'synthesize',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'openai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'openai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'translate',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'openai.audio.translations',
        operations: { 'model.audio.translate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'openai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'asr',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'dashscope.asr.realtime',
        operations: { 'model.audio.transcribe.realtime': '1.0.0' },
        adapter: {
          protocol: 'openai.asr',
          module: 'realtime.js',
          path: '/realtime',
          query: { intent: 'transcription' },
          inputSampleRate: 24000,
          digest: 'sha256:46c33993cb19cc2cb54730d07e3ea6ed41eb695f305498abd0354874b1f2df03'
        },
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'openai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'conversation',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          protocol: 'openai.conversation',
          module: 'realtime.js',
          path: '/realtime',
          modelQuery: 'model',
          sockets: {
            translation: { path: '/realtime/translations', modelQuery: 'model' },
            responses: { path: '/responses' }
          },
          digest: 'sha256:46c33993cb19cc2cb54730d07e3ea6ed41eb695f305498abd0354874b1f2df03'
        },
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'openai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'live',
        baseUrl: 'https://api.openai.com/v1/live',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          protocol: 'openai.live',
          module: 'live.js',
          path: '/sessions',
          digest: 'sha256:e4df7540c56cffee11573410058c0465c310c1a5a18cfdb7a671b61ab6e80c5f'
        },
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'live',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'utilities',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'model.extension',
        operations: { 'model.moderate': '1.0.0', 'model.responses.compact': '1.0.0' },
        operationSchemas: {
          'model.moderate': {
            description: '以 input 提交文本、文本数组或图文内容块进行审核。',
            input: { type: 'object' },
            output: {
              type: 'object',
              properties: { results: { type: 'array', items: { type: 'object' } } },
              required: ['results']
            }
          },
          'model.responses.compact': {
            description: '压缩多模态对话上下文。',
            path: '/responses/compact',
            input: {
              type: 'object',
              properties: { input: { type: 'array', items: { type: 'object' } } },
              required: ['input']
            },
            output: {
              type: 'object',
              properties: { output: { type: 'array', items: { type: 'object' } } },
              required: ['output']
            }
          }
        },
        adapter: {
          protocol: 'openai.utilities',
          module: 'utilities.js',
          path: '/moderations',
          digest: 'sha256:affebca4d307b1032d60551808b7dedeb81deace1c54c1833edf35fa40731ed0'
        },
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.2.0',
          endpoint: 'openai',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/openrouter',
      name: 'openrouter',
      title: 'OpenRouter',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'default',
          title: 'OpenRouter',
          baseUrl: 'https://openrouter.ai/api/v1',
          aliases: [],
          credentials: [
            { id: 'api-key', label: 'OpenRouter API Key', kind: 'api-key', purpose: 'inference' }
          ]
        }
      ],
      modelQueries: [],
      usageQueries: [
        {
          id: 'current-key',
          version: '1.0.0',
          protocol: 'openrouter.key',
          endpoint: 'default',
          baseUrl: 'https://openrouter.ai/api/v1',
          credential: {
            id: 'api-key',
            label: 'OpenRouter API Key',
            kind: 'api-key',
            purpose: 'inference'
          }
        }
      ],
      digest: 'sha256:e668edc75955ea236f65f4659fce9785fe36c93ec666a8d61b7236e0cd124af4'
    },
    routes: [
      {
        id: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openrouter',
          name: 'openrouter',
          version: '0.2.0',
          endpoint: 'default',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'default',
            baseUrl: 'https://openrouter.ai/api/v1'
          }
        },
        setup: { label: 'OpenRouter', order: 26 }
      },
      {
        id: 'openrouter-responses',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openrouter',
          name: 'openrouter',
          version: '0.2.0',
          endpoint: 'default',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'default',
            baseUrl: 'https://openrouter.ai/api/v1'
          }
        }
      },
      {
        id: 'openrouter-messages',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        wire: { authentication: 'bearer' },
        modelService: {
          id: 'Model/keeco/openrouter',
          name: 'openrouter',
          version: '0.2.0',
          endpoint: 'default',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'text',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openrouter',
          name: 'openrouter',
          version: '0.2.0',
          endpoint: 'default',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'multimodal',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'multimodal.embeddings',
        operations: { 'model.embed': '1.0.0' },
        adapter: {
          module: 'media.js',
          protocol: 'openrouter.embeddings',
          path: '/embeddings',
          digest: 'sha256:03f23a09e622f7137b86fafc36d050997994a27f429972040dc54a0d6b6e3853'
        },
        modelService: {
          id: 'Model/keeco/openrouter',
          name: 'openrouter',
          version: '0.2.0',
          endpoint: 'default',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'rerank',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'cohere.rerank',
        operations: { 'model.rerank': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openrouter',
          name: 'openrouter',
          version: '0.2.0',
          endpoint: 'default',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openrouter',
          name: 'openrouter',
          version: '0.2.0',
          endpoint: 'default',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'synthesize',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        modelService: {
          id: 'Model/keeco/openrouter',
          name: 'openrouter',
          version: '0.2.0',
          endpoint: 'default',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          module: 'media.js',
          protocol: 'openrouter.images',
          path: '/images',
          digest: 'sha256:03f23a09e622f7137b86fafc36d050997994a27f429972040dc54a0d6b6e3853'
        },
        modelService: {
          id: 'Model/keeco/openrouter',
          name: 'openrouter',
          version: '0.2.0',
          endpoint: 'default',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          module: 'media.js',
          protocol: 'openrouter.images',
          path: '/images',
          digest: 'sha256:03f23a09e622f7137b86fafc36d050997994a27f429972040dc54a0d6b6e3853'
        },
        modelService: {
          id: 'Model/keeco/openrouter',
          name: 'openrouter',
          version: '0.2.0',
          endpoint: 'default',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'video',
        baseUrl: 'https://openrouter.ai/api/v1',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          module: 'media.js',
          protocol: 'openrouter.videos',
          path: '/videos',
          video: { statusPath: '/videos', contentPath: '/videos', contentSuffix: 'content' },
          digest: 'sha256:03f23a09e622f7137b86fafc36d050997994a27f429972040dc54a0d6b6e3853'
        },
        modelService: {
          id: 'Model/keeco/openrouter',
          name: 'openrouter',
          version: '0.2.0',
          endpoint: 'default',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/qianfan',
      name: 'qianfan',
      title: '百度千帆',
      titles: { 'en-US': 'Baidu Qianfan' },
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'qianfan',
          title: '百度千帆',
          titles: { 'en-US': 'Baidu Qianfan' },
          baseUrl: 'https://qianfan.baidubce.com/v2',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'video',
          title: '千帆视频',
          baseUrl: 'https://qianfan.baidubce.com/beta',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'speech',
          title: '千帆语音识别',
          baseUrl: 'https://aip.baidubce.com/rest/2.0/speech/publiccloudspeech/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'tts',
          title: '千帆短文本语音合成',
          baseUrl: 'https://tsn.baidu.com',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:f834c4620e7315464f09a24ba23b0bf263a425bcdc229883743bb5caead570ee'
    },
    routes: [
      {
        id: 'qianfan',
        baseUrl: 'https://qianfan.baidubce.com/v2',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/qianfan',
          name: 'qianfan',
          version: '0.2.0',
          endpoint: 'qianfan',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'qianfan',
            baseUrl: 'https://qianfan.baidubce.com/v2'
          }
        },
        setup: {
          label: '百度千帆',
          labels: { 'en-US': 'Baidu Qianfan' },
          order: 13,
          suggestedModel: 'ernie-5.1',
          models: [{ id: 'ernie-x1.1', contextLength: 64000 }]
        }
      },
      {
        id: 'responses',
        baseUrl: 'https://qianfan.baidubce.com/v2',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/qianfan',
          name: 'qianfan',
          version: '0.2.0',
          endpoint: 'qianfan',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'embeddings',
        baseUrl: 'https://qianfan.baidubce.com/v2',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/qianfan',
          name: 'qianfan',
          version: '0.2.0',
          endpoint: 'qianfan',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'rerank',
        baseUrl: 'https://qianfan.baidubce.com/v2',
        protocol: 'cohere.rerank',
        operations: { 'model.rerank': '1.0.0' },
        modelService: {
          id: 'Model/keeco/qianfan',
          name: 'qianfan',
          version: '0.2.0',
          endpoint: 'qianfan',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate',
        baseUrl: 'https://qianfan.baidubce.com/v2',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/qianfan',
          name: 'qianfan',
          version: '0.2.0',
          endpoint: 'qianfan',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit',
        baseUrl: 'https://qianfan.baidubce.com/v2',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          protocol: 'qianfan.edit',
          module: 'adapter.js',
          path: '/images/edits',
          digest: 'sha256:70f3e82af3c22ba77fdb62eb983a5c066cd055d69d6492be1160c6fd351d9df4'
        },
        modelService: {
          id: 'Model/keeco/qianfan',
          name: 'qianfan',
          version: '0.2.0',
          endpoint: 'qianfan',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'variation',
        baseUrl: 'https://qianfan.baidubce.com/v2',
        protocol: 'openai.images.variations',
        operations: { 'model.image.variation': '1.0.0' },
        adapter: {
          protocol: 'qianfan.variation',
          module: 'adapter.js',
          path: '/images/edits',
          digest: 'sha256:70f3e82af3c22ba77fdb62eb983a5c066cd055d69d6492be1160c6fd351d9df4'
        },
        modelService: {
          id: 'Model/keeco/qianfan',
          name: 'qianfan',
          version: '0.2.0',
          endpoint: 'qianfan',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'video',
        baseUrl: 'https://qianfan.baidubce.com/beta',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          protocol: 'qianfan.video',
          module: 'video.js',
          path: '/video/generations/qianfan-video',
          video: { statusPath: '/video/generations/qianfan-video', statusQuery: 'task_id' },
          digest: 'sha256:8b93b1151734b54c9f40d0f80cd7a6e222ed86f8f98623d0e9a53d8aa0599fd6'
        },
        modelService: {
          id: 'Model/keeco/qianfan',
          name: 'qianfan',
          version: '0.2.0',
          endpoint: 'video',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://aip.baidubce.com/rest/2.0/speech/publiccloudspeech/v1',
        protocol: 'model.extension',
        operations: { 'model.qianfan.asr': '1.0.0' },
        operationSchemas: {
          'model.qianfan.asr': {
            description:
              '使用 qianfan-asr-v1 转写 16 kHz 录音。speech 为纯 Base64，cuid 默认使用当前连接的匿名调用者标识。',
            input: {
              type: 'object',
              properties: {
                cuid: { type: 'string', minLength: 1, maxLength: 60 },
                speech: { type: 'string', minLength: 1, maxLength: 12000000 }
              },
              required: ['speech'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: { text: { type: 'string', maxLength: 2000000 } },
              required: ['text'],
              additionalProperties: false
            }
          }
        },
        adapter: {
          protocol: 'qianfan.asr',
          module: 'speech.js',
          path: '/asr/topspeed',
          clientId: 'anonymous',
          digest: 'sha256:82ded6d08a9f8ffbb665586ee6b631a955eeff94dc02a853735fc78e1c6835d4'
        },
        modelService: {
          id: 'Model/keeco/qianfan',
          name: 'qianfan',
          version: '0.2.0',
          endpoint: 'speech',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tts',
        baseUrl: 'https://tsn.baidu.com',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          protocol: 'qianfan.tts',
          module: 'speech.js',
          path: '/text2audio',
          clientId: 'anonymous',
          requestEncoding: 'form',
          binary: 'audio',
          digest: 'sha256:82ded6d08a9f8ffbb665586ee6b631a955eeff94dc02a853735fc78e1c6835d4'
        },
        modelService: {
          id: 'Model/keeco/qianfan',
          name: 'qianfan',
          version: '0.2.0',
          endpoint: 'tts',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/runway',
      name: 'runway',
      title: 'Runway',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'standard',
          baseUrl: 'https://api.dev.runwayml.com/v1',
          aliases: [],
          credentials: [
            { id: 'api-key', label: 'Runway API Key', kind: 'api-key', purpose: 'inference' }
          ]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:d6d3f451602716d3bf1caffa1d1d3d0a833cc5f200778fbe1d17810505434c17'
    },
    routes: [
      {
        id: 'generate',
        baseUrl: 'https://api.dev.runwayml.com/v1',
        protocol: 'runway.video',
        operations: { 'model.video.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/runway',
          name: 'runway',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'image-generate',
        baseUrl: 'https://api.dev.runwayml.com/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          protocol: 'runway.image',
          module: 'task.js',
          path: '/text_to_image',
          headers: { 'X-Runway-Version': '2024-11-06' },
          poll: { path: '/tasks', method: 'GET', intervalMs: 2000, maxAttempts: 60 },
          digest: 'sha256:260c8df21d6fac1dfde219e0c5670ebfd76a2864b2edf526b5c4ae142247f209'
        },
        modelService: {
          id: 'Model/keeco/runway',
          name: 'runway',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'image-edit',
        baseUrl: 'https://api.dev.runwayml.com/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          protocol: 'runway.image',
          module: 'task.js',
          path: '/text_to_image',
          headers: { 'X-Runway-Version': '2024-11-06' },
          poll: { path: '/tasks', method: 'GET', intervalMs: 2000, maxAttempts: 60 },
          digest: 'sha256:260c8df21d6fac1dfde219e0c5670ebfd76a2864b2edf526b5c4ae142247f209'
        },
        modelService: {
          id: 'Model/keeco/runway',
          name: 'runway',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'media',
        baseUrl: 'https://api.dev.runwayml.com/v1',
        protocol: 'model.extension',
        operations: {
          'model.image.upscale': '1.0.0',
          'model.image.vectorize': '1.0.0',
          'model.mesh.from.image': '1.0.0',
          'model.mesh.from.text': '1.0.0',
          'model.video.transform': '1.0.0',
          'model.video.upscale': '1.0.0',
          'model.video.hdr': '1.0.0',
          'model.video.perform': '1.0.0',
          'model.video.avatar': '1.0.0',
          'model.audio.from.video': '1.0.0',
          'model.audio.effect': '1.0.0',
          'model.audio.music': '1.0.0',
          'model.audio.speech': '1.0.0',
          'model.audio.convert': '1.0.0',
          'model.audio.dub': '1.0.0',
          'model.audio.isolate': '1.0.0'
        },
        operationSchemas: {
          'model.image.upscale': {
            description: '放大图片。',
            input: {
              type: 'object',
              properties: { imageUri: { type: 'string', minLength: 1 } },
              required: ['imageUri']
            },
            output: { type: 'object' }
          },
          'model.image.vectorize': {
            description: '将图片转换为矢量图。',
            path: '/image_to_vector',
            input: {
              type: 'object',
              properties: { imageUri: { type: 'string', minLength: 1 } },
              required: ['imageUri']
            },
            output: { type: 'object' }
          },
          'model.mesh.from.image': {
            description: '根据图片创建三维网格，按模型提供 imageUri 或 referenceImages。',
            path: '/image_to_mesh',
            input: {
              type: 'object',
              properties: {
                imageUri: { type: 'string', minLength: 1 },
                referenceImages: { type: 'array', items: { type: 'object' } }
              }
            },
            output: { type: 'object' }
          },
          'model.mesh.from.text': {
            description: '根据文本创建三维网格。',
            path: '/text_to_mesh',
            input: {
              type: 'object',
              properties: { promptText: { type: 'string', minLength: 1 } },
              required: ['promptText']
            },
            output: { type: 'object' }
          },
          'model.video.transform': {
            description: '根据视频和提示词生成新视频，按模型提供 videoUri 或 promptVideo。',
            path: '/video_to_video',
            input: {
              type: 'object',
              properties: {
                promptText: { type: 'string', minLength: 1 },
                videoUri: { type: 'string', minLength: 1 },
                promptVideo: { type: 'string', minLength: 1 }
              }
            },
            output: { type: 'object' }
          },
          'model.video.upscale': {
            description: '视频放大或补帧。',
            path: '/video_upscale',
            input: {
              type: 'object',
              properties: { videoUri: { type: 'string', minLength: 1 } },
              required: ['videoUri']
            },
            output: { type: 'object' }
          },
          'model.video.hdr': {
            description: '把视频转换为高动态范围。',
            path: '/video_to_hdr',
            input: {
              type: 'object',
              properties: { videoUri: { type: 'string', minLength: 1 } },
              required: ['videoUri']
            },
            output: { type: 'object' }
          },
          'model.video.perform': {
            description: '用参考视频驱动角色表演。',
            path: '/character_performance',
            input: {
              type: 'object',
              properties: { character: { type: 'object' }, reference: { type: 'object' } },
              required: ['character', 'reference']
            },
            output: { type: 'object' }
          },
          'model.video.avatar': {
            description: '用语音驱动虚拟人物。',
            path: '/avatar_videos',
            input: {
              type: 'object',
              properties: { avatar: { type: 'object' }, speech: { type: 'object' } },
              required: ['avatar', 'speech']
            },
            output: { type: 'object' }
          },
          'model.audio.from.video': {
            description: '为视频生成音效。',
            path: '/video_to_audio',
            input: {
              type: 'object',
              properties: {
                videoUri: { type: 'string', minLength: 1 },
                duration: { type: 'number' }
              },
              required: ['videoUri', 'duration']
            },
            output: { type: 'object' }
          },
          'model.audio.effect': {
            description: '根据文字生成音效。',
            path: '/sound_effect',
            input: {
              type: 'object',
              properties: { promptText: { type: 'string', minLength: 1 } },
              required: ['promptText']
            },
            output: { type: 'object' }
          },
          'model.audio.music': {
            description: '根据文字生成音乐。',
            path: '/text_to_music',
            input: {
              type: 'object',
              properties: { promptText: { type: 'string', minLength: 1 } },
              required: ['promptText']
            },
            output: { type: 'object' }
          },
          'model.audio.speech': {
            description: '按指定音色合成语音或多人对话，返回任务输出链接。',
            path: '/text_to_speech',
            input: {
              type: 'object',
              properties: {
                promptText: { type: 'string', minLength: 1 },
                voice: { type: 'object' },
                turns: { type: 'array', items: { type: 'object' } }
              }
            },
            output: { type: 'object' }
          },
          'model.audio.convert': {
            description: '转换音视频中的音色。',
            path: '/speech_to_speech',
            input: {
              type: 'object',
              properties: { media: { type: 'object' }, voice: { type: 'object' } },
              required: ['media', 'voice']
            },
            output: { type: 'object' }
          },
          'model.audio.dub': {
            description: '将音频配音为指定语言。',
            path: '/voice_dubbing',
            input: {
              type: 'object',
              properties: {
                audioUri: { type: 'string', minLength: 1 },
                targetLang: { type: 'string', minLength: 1 }
              },
              required: ['audioUri', 'targetLang']
            },
            output: { type: 'object' }
          },
          'model.audio.isolate': {
            description: '从录音中分离人声。',
            path: '/voice_isolation',
            input: {
              type: 'object',
              properties: { audioUri: { type: 'string', minLength: 1 } },
              required: ['audioUri']
            },
            output: { type: 'object' }
          }
        },
        adapter: {
          protocol: 'runway.media',
          module: 'task.js',
          path: '/image_upscale',
          headers: { 'X-Runway-Version': '2024-11-06' },
          poll: { path: '/tasks', method: 'GET', intervalMs: 3000, maxAttempts: 60 },
          digest: 'sha256:260c8df21d6fac1dfde219e0c5670ebfd76a2864b2edf526b5c4ae142247f209'
        },
        modelService: {
          id: 'Model/keeco/runway',
          name: 'runway',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/siliconflow',
      name: 'siliconflow',
      title: '硅基流动 SiliconFlow',
      titles: { 'en-US': 'SiliconFlow' },
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'siliconflow',
          title: '硅基流动 SiliconFlow',
          titles: { 'en-US': 'SiliconFlow' },
          baseUrl: 'https://api.siliconflow.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'mainland',
          title: '硅基流动 SiliconFlow（中国大陆）',
          titles: { 'en-US': 'SiliconFlow (Mainland China)' },
          baseUrl: 'https://api.siliconflow.cn/v1',
          aliases: [],
          credentials: [
            {
              id: 'cn-api-key',
              label: '硅基流动 API Key',
              labels: { 'en-US': 'SiliconFlow API Key' },
              kind: 'api-key',
              purpose: 'inference'
            }
          ]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:0d5fa06f60f357f5ae520abf471722f5e4a19454f5c250c8d3498baeadeeabdd'
    },
    routes: [
      {
        id: 'siliconflow',
        baseUrl: 'https://api.siliconflow.com/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'siliconflow',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'siliconflow',
            baseUrl: 'https://api.siliconflow.com/v1'
          }
        },
        setup: {
          label: '硅基流动 SiliconFlow',
          labels: { 'en-US': 'SiliconFlow' },
          order: 16,
          suggestedModel: 'deepseek-ai/DeepSeek-V3.2'
        }
      },
      {
        id: 'siliconflow-cn',
        baseUrl: 'https://api.siliconflow.cn/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'mainland',
            baseUrl: 'https://api.siliconflow.cn/v1'
          }
        },
        setup: {
          label: '硅基流动 SiliconFlow（中国大陆）',
          labels: { 'en-US': 'SiliconFlow (Mainland China)' },
          order: 28
        }
      },
      {
        id: 'messages',
        baseUrl: 'https://api.siliconflow.com/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'siliconflow',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'messages-cn',
        baseUrl: 'https://api.siliconflow.cn/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'embed',
        baseUrl: 'https://api.siliconflow.com/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'siliconflow',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'embed-cn',
        baseUrl: 'https://api.siliconflow.cn/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'rank',
        baseUrl: 'https://api.siliconflow.com/v1',
        protocol: 'cohere.rerank',
        operations: { 'model.rerank': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'siliconflow',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'rank-cn',
        baseUrl: 'https://api.siliconflow.cn/v1',
        protocol: 'cohere.rerank',
        operations: { 'model.rerank': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'synthesize',
        baseUrl: 'https://api.siliconflow.com/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'siliconflow',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://api.siliconflow.com/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'siliconflow',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'synthesize-cn',
        baseUrl: 'https://api.siliconflow.cn/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe-cn',
        baseUrl: 'https://api.siliconflow.cn/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate',
        baseUrl: 'https://api.siliconflow.com/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          module: 'siliconflow.js',
          protocol: 'siliconflow.images',
          path: '/images/generations',
          digest: 'sha256:e90a9d5c5c93eae7af927ee8111cd287a82df11720a93b386f23f49d3f169530'
        },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'siliconflow',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit',
        baseUrl: 'https://api.siliconflow.com/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          module: 'siliconflow.js',
          protocol: 'siliconflow.images',
          path: '/images/generations',
          digest: 'sha256:e90a9d5c5c93eae7af927ee8111cd287a82df11720a93b386f23f49d3f169530'
        },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'siliconflow',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate-cn',
        baseUrl: 'https://api.siliconflow.cn/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          module: 'siliconflow.js',
          protocol: 'siliconflow.images',
          path: '/images/generations',
          digest: 'sha256:e90a9d5c5c93eae7af927ee8111cd287a82df11720a93b386f23f49d3f169530'
        },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit-cn',
        baseUrl: 'https://api.siliconflow.cn/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          module: 'siliconflow.js',
          protocol: 'siliconflow.images',
          path: '/images/generations',
          digest: 'sha256:e90a9d5c5c93eae7af927ee8111cd287a82df11720a93b386f23f49d3f169530'
        },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'video',
        baseUrl: 'https://api.siliconflow.com/v1',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          module: 'siliconflow.js',
          protocol: 'siliconflow.video',
          path: '/video/submit',
          video: { statusPath: '/video/status', statusMethod: 'POST', statusField: 'requestId' },
          digest: 'sha256:e90a9d5c5c93eae7af927ee8111cd287a82df11720a93b386f23f49d3f169530'
        },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'siliconflow',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'video-cn',
        baseUrl: 'https://api.siliconflow.cn/v1',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          module: 'siliconflow.js',
          protocol: 'siliconflow.video',
          path: '/video/submit',
          video: { statusPath: '/video/status', statusMethod: 'POST', statusField: 'requestId' },
          digest: 'sha256:e90a9d5c5c93eae7af927ee8111cd287a82df11720a93b386f23f49d3f169530'
        },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'completion',
        baseUrl: 'https://api.siliconflow.com/v1',
        protocol: 'model.extension',
        operations: {
          'model.siliconflow.completion': '1.0.0',
          'model.siliconflow.judgment': '1.0.0',
          'model.siliconflow.choice': '1.0.0',
          'model.siliconflow.score': '1.0.0'
        },
        operationSchemas: {
          'model.siliconflow.completion': {
            description: '按给定前缀补全文本。',
            path: '/completions',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['prompt'],
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 1000000 },
                max_tokens: { type: 'integer', minimum: 1, maximum: 4096 },
                temperature: { type: 'number', minimum: 0, maximum: 2 },
                stop: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 256 },
                  minItems: 1,
                  maxItems: 4
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['text'],
              properties: { text: { type: 'string', maxLength: 300000 } }
            }
          },
          'model.siliconflow.judgment': {
            description: '用 System One 对给定内容进行是非判断，返回肯定概率。',
            path: '/systemone',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['state', 'question'],
              properties: {
                state: { type: 'string', minLength: 1, maxLength: 64000 },
                question: { type: 'string', minLength: 1, maxLength: 8192 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['score'],
              properties: { score: { type: 'number', minimum: 0, maximum: 1 } }
            }
          },
          'model.siliconflow.choice': {
            description: '用 System One 根据各选项的含义选择一项并返回其名称。',
            path: '/systemone',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['state', 'question', 'criteria'],
              properties: {
                state: { type: 'string', minLength: 1, maxLength: 64000 },
                question: { type: 'string', minLength: 1, maxLength: 8192 },
                criteria: {
                  type: 'array',
                  minItems: 2,
                  maxItems: 64,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['name', 'description'],
                    properties: {
                      name: { type: 'string', minLength: 1, maxLength: 128 },
                      description: { type: 'string', minLength: 1, maxLength: 4096 }
                    }
                  }
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['choice'],
              properties: { choice: { type: 'string', minLength: 1, maxLength: 128 } }
            }
          },
          'model.siliconflow.score': {
            description: '用 System One 按顺序排列的等级描述评分。',
            path: '/systemone',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['state', 'question', 'criteria'],
              properties: {
                state: { type: 'string', minLength: 1, maxLength: 64000 },
                question: { type: 'string', minLength: 1, maxLength: 8192 },
                criteria: {
                  type: 'array',
                  minItems: 2,
                  maxItems: 64,
                  items: { type: 'string', minLength: 1, maxLength: 4096 }
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['score'],
              properties: { score: { type: 'number' } }
            }
          }
        },
        adapter: {
          module: 'siliconflow.js',
          protocol: 'siliconflow.tools',
          path: '/completions',
          digest: 'sha256:e90a9d5c5c93eae7af927ee8111cd287a82df11720a93b386f23f49d3f169530'
        },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'siliconflow',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'completion-cn',
        baseUrl: 'https://api.siliconflow.cn/v1',
        protocol: 'model.extension',
        operations: {
          'model.siliconflow.completion': '1.0.0',
          'model.siliconflow.judgment': '1.0.0',
          'model.siliconflow.choice': '1.0.0',
          'model.siliconflow.score': '1.0.0'
        },
        operationSchemas: {
          'model.siliconflow.completion': {
            description: '按给定前缀补全文本。',
            path: '/completions',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['prompt'],
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 1000000 },
                max_tokens: { type: 'integer', minimum: 1, maximum: 4096 },
                temperature: { type: 'number', minimum: 0, maximum: 2 },
                stop: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 256 },
                  minItems: 1,
                  maxItems: 4
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['text'],
              properties: { text: { type: 'string', maxLength: 300000 } }
            }
          },
          'model.siliconflow.judgment': {
            description: '用 System One 对给定内容进行是非判断，返回肯定概率。',
            path: '/systemone',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['state', 'question'],
              properties: {
                state: { type: 'string', minLength: 1, maxLength: 64000 },
                question: { type: 'string', minLength: 1, maxLength: 8192 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['score'],
              properties: { score: { type: 'number', minimum: 0, maximum: 1 } }
            }
          },
          'model.siliconflow.choice': {
            description: '用 System One 根据各选项的含义选择一项并返回其名称。',
            path: '/systemone',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['state', 'question', 'criteria'],
              properties: {
                state: { type: 'string', minLength: 1, maxLength: 64000 },
                question: { type: 'string', minLength: 1, maxLength: 8192 },
                criteria: {
                  type: 'array',
                  minItems: 2,
                  maxItems: 64,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['name', 'description'],
                    properties: {
                      name: { type: 'string', minLength: 1, maxLength: 128 },
                      description: { type: 'string', minLength: 1, maxLength: 4096 }
                    }
                  }
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['choice'],
              properties: { choice: { type: 'string', minLength: 1, maxLength: 128 } }
            }
          },
          'model.siliconflow.score': {
            description: '用 System One 按顺序排列的等级描述评分。',
            path: '/systemone',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['state', 'question', 'criteria'],
              properties: {
                state: { type: 'string', minLength: 1, maxLength: 64000 },
                question: { type: 'string', minLength: 1, maxLength: 8192 },
                criteria: {
                  type: 'array',
                  minItems: 2,
                  maxItems: 64,
                  items: { type: 'string', minLength: 1, maxLength: 4096 }
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['score'],
              properties: { score: { type: 'number' } }
            }
          }
        },
        adapter: {
          module: 'siliconflow.js',
          protocol: 'siliconflow.tools',
          path: '/completions',
          digest: 'sha256:e90a9d5c5c93eae7af927ee8111cd287a82df11720a93b386f23f49d3f169530'
        },
        modelService: {
          id: 'Model/keeco/siliconflow',
          name: 'siliconflow',
          version: '0.2.0',
          endpoint: 'mainland',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/sophnet',
      name: 'sophnet',
      title: 'SophNet',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'api',
          baseUrl: 'https://api.sophnet.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'open-apis',
          baseUrl: 'https://www.sophnet.com/api/open-apis/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'media',
          title: 'SophNet · 图像、视频、音频与文档',
          baseUrl: 'https://www.sophnet.com/api/open-apis/projects/easyllms',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'projects',
          title: 'SophNet · 项目向量（登记项目 ID）',
          baseUrl: 'https://www.sophnet.com/api/open-apis/projects',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      requestUsage: {
        id: 'request-usage',
        version: '1.0.0',
        protocol: 'sophnet.request-usage',
        endpoint: 'usage',
        baseUrl: 'https://www.sophnet.com/api/open-apis',
        credential: { id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }
      },
      digest: 'sha256:f4f0d73f7aa978e63b97a64c0fb9989ac64242c3b6db0c03f0d2c798c715cac6'
    },
    routes: [
      {
        id: 'chat',
        baseUrl: 'https://api.sophnet.com/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        wire: {
          modelPrefix: 'sophnet/',
          chatReasoningModels: [
            'deepseek-reasoner',
            'deepseek-flash',
            'deepseek-flash-1017',
            'deepseek-v4-flash',
            'deepseek-v4-flash-0731',
            'deepseek-v4-pro',
            'deepseek-v4-pro-0813'
          ],
          contentBlockToolHistoryModels: [
            'claude-fable-5',
            'claude-opus-4-6',
            'claude-opus-4-7',
            'claude-opus-4-8',
            'claude-sonnet-4-6'
          ]
        },
        modelService: {
          id: 'Model/keeco/sophnet',
          name: 'sophnet',
          version: '0.2.0',
          endpoint: 'api',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'api',
            baseUrl: 'https://api.sophnet.com/v1'
          }
        }
      },
      {
        id: 'open-apis-chat',
        baseUrl: 'https://www.sophnet.com/api/open-apis/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        wire: {
          modelPrefix: 'sophnet/',
          chatReasoningModels: [
            'deepseek-reasoner',
            'deepseek-flash',
            'deepseek-flash-1017',
            'deepseek-v4-flash',
            'deepseek-v4-flash-0731',
            'deepseek-v4-pro',
            'deepseek-v4-pro-0813'
          ],
          contentBlockToolHistoryModels: [
            'claude-fable-5',
            'claude-opus-4-6',
            'claude-opus-4-7',
            'claude-opus-4-8',
            'claude-sonnet-4-6'
          ]
        },
        modelService: {
          id: 'Model/keeco/sophnet',
          name: 'sophnet',
          version: '0.2.0',
          endpoint: 'open-apis',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'open-apis',
            baseUrl: 'https://www.sophnet.com/api/open-apis/v1'
          }
        }
      },
      {
        id: 'messages',
        baseUrl: 'https://api.sophnet.com/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        wire: { authentication: 'bearer' },
        modelService: {
          id: 'Model/keeco/sophnet',
          name: 'sophnet',
          version: '0.2.0',
          endpoint: 'api',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate',
        baseUrl: 'https://www.sophnet.com/api/open-apis/projects/easyllms',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          module: 'sophnet.js',
          protocol: 'sophnet.tasks',
          path: '/imagegenerator/task',
          poll: { path: '/imagegenerator/task', method: 'GET', intervalMs: 1500, maxAttempts: 60 },
          digest: 'sha256:3be32ebb7ccb1ba8bc3d54ad93ee1db9a94ae575607be83c95eacd24b4e679f8'
        },
        modelService: {
          id: 'Model/keeco/sophnet',
          name: 'sophnet',
          version: '0.2.0',
          endpoint: 'media',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit',
        baseUrl: 'https://www.sophnet.com/api/open-apis/projects/easyllms',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          module: 'sophnet.js',
          protocol: 'sophnet.tasks',
          path: '/imagegenerator/task',
          poll: { path: '/imagegenerator/task', method: 'GET', intervalMs: 1500, maxAttempts: 60 },
          digest: 'sha256:3be32ebb7ccb1ba8bc3d54ad93ee1db9a94ae575607be83c95eacd24b4e679f8'
        },
        modelService: {
          id: 'Model/keeco/sophnet',
          name: 'sophnet',
          version: '0.2.0',
          endpoint: 'media',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate-video',
        baseUrl: 'https://www.sophnet.com/api/open-apis/projects/easyllms',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          module: 'sophnet.js',
          protocol: 'sophnet.video',
          path: '/videogenerator/generate',
          video: { statusPath: '/videogenerator/generate', cancelPath: '/videogenerator/generate' },
          digest: 'sha256:3be32ebb7ccb1ba8bc3d54ad93ee1db9a94ae575607be83c95eacd24b4e679f8'
        },
        modelService: {
          id: 'Model/keeco/sophnet',
          name: 'sophnet',
          version: '0.2.0',
          endpoint: 'media',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'live-speech',
        baseUrl: 'https://www.sophnet.com/api/open-apis/projects/easyllms',
        protocol: 'dashscope.asr.realtime',
        operations: { 'model.audio.transcribe.realtime': '1.0.0' },
        adapter: {
          module: 'speech-stream.js',
          protocol: 'sophnet.asr',
          path: '/stream-speech',
          queryCredential: 'apikey',
          query: { format: 'pcm', sample_rate: '16000', heartbeat: 'true' },
          digest: 'sha256:ee4b431b6e3b6dec4f61b57f22464259519bf78bc8d4110d506c519b81d27fec'
        },
        modelService: {
          id: 'Model/keeco/sophnet',
          name: 'sophnet',
          version: '0.2.0',
          endpoint: 'media',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'speech',
        baseUrl: 'https://www.sophnet.com/api/open-apis/projects/easyllms',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          module: 'sophnet.js',
          protocol: 'sophnet.voice',
          path: '/voice/synthesize-audio',
          binary: 'audio',
          digest: 'sha256:3be32ebb7ccb1ba8bc3d54ad93ee1db9a94ae575607be83c95eacd24b4e679f8'
        },
        modelService: {
          id: 'Model/keeco/sophnet',
          name: 'sophnet',
          version: '0.2.0',
          endpoint: 'media',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://www.sophnet.com/api/open-apis/projects/easyllms',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        adapter: {
          module: 'sophnet.js',
          protocol: 'sophnet.tasks',
          path: '/speechtotext/transcriptions',
          poll: {
            path: '/speechtotext/transcriptions',
            method: 'GET',
            intervalMs: 1500,
            maxAttempts: 60
          },
          requestEncoding: 'multipart',
          digest: 'sha256:3be32ebb7ccb1ba8bc3d54ad93ee1db9a94ae575607be83c95eacd24b4e679f8'
        },
        modelService: {
          id: 'Model/keeco/sophnet',
          name: 'sophnet',
          version: '0.2.0',
          endpoint: 'media',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'document',
        baseUrl: 'https://www.sophnet.com/api/open-apis/projects/easyllms',
        protocol: 'model.extension',
        operations: {
          'model.sophnet.ocr': '1.0.0',
          'model.sophnet.parse': '1.0.0',
          'model.sophnet.asr': '1.0.0',
          'model.sophnet.happywan': '1.0.0'
        },
        operationSchemas: {
          'model.sophnet.happywan': {
            description:
              '用 HappyWan 生成、编辑或延长视频。素材用供应商可读取的 HTTPS 地址，编辑与延长需要参考视频。',
            path: '/videogenerator/bailian/video-synthesis',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['prompt'],
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 10000 },
                negative_prompt: { type: 'string', minLength: 1, maxLength: 5000 },
                media: {
                  type: 'array',
                  minItems: 1,
                  maxItems: 70,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['type', 'url'],
                    properties: {
                      type: {
                        type: 'string',
                        enum: [
                          'first_frame',
                          'last_frame',
                          'reference_image',
                          'reference_video',
                          'reference_audio'
                        ]
                      },
                      url: { type: 'string', minLength: 1, maxLength: 8192 }
                    }
                  }
                },
                reference_task_type: {
                  type: 'string',
                  enum: ['auto', 'reference', 'edit', 'extend']
                },
                resolution: { type: 'string', enum: ['480P', '720P', '1080P'] },
                ratio: {
                  type: 'string',
                  enum: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16']
                },
                duration: { type: 'integer', minimum: -1, maximum: 45 },
                audio: { type: 'boolean' },
                output_format: { type: 'string', enum: ['mp4', 'mov'] },
                seed: { type: 'integer', minimum: 0, maximum: 2147483647 },
                watermark: { type: 'boolean' },
                prompt_extend: { type: 'boolean' }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['url'],
              properties: { url: { type: 'string', minLength: 1, maxLength: 16384 } }
            }
          },
          'model.sophnet.ocr': {
            description: '识别图片中的段落及位置。',
            path: '/image-ocr',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['image'],
              properties: {
                image: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                },
                prettify_markdown: { type: 'boolean' },
                show_formula_number: { type: 'boolean' }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['paragraphs'],
              properties: {
                paragraphs: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['text'],
                    properties: {
                      label: { type: 'string', minLength: 1, maxLength: 128 },
                      text: { type: 'string', maxLength: 500000 },
                      position: {
                        type: 'array',
                        items: { type: 'number' },
                        minItems: 4,
                        maxItems: 4
                      }
                    }
                  },
                  minItems: 0,
                  maxItems: 10000
                }
              }
            }
          },
          'model.sophnet.parse': {
            description: '将文档附件解析为 Markdown。',
            path: '/doc-parse',
            requestEncoding: 'multipart',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['file'],
              properties: {
                file: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['markdown'],
              properties: { markdown: { type: 'string', maxLength: 12000000 } }
            }
          },
          'model.sophnet.asr': {
            description: '由 SophNet 同步转写可访问的 WAV 音频链接。',
            path: '/speechtotext/non-stream',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['audio_url'],
              properties: { audio_url: { type: 'string', minLength: 1, maxLength: 8192 } }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['text'],
              properties: {
                text: { type: 'string', maxLength: 1000000 },
                seconds: { type: 'number', minimum: 0, maximum: 86400 }
              }
            }
          }
        },
        adapter: {
          module: 'sophnet.js',
          protocol: 'sophnet.media',
          path: '/image-ocr',
          poll: {
            path: '/videogenerator/bailian/tasks',
            method: 'GET',
            intervalMs: 5000,
            maxAttempts: 60
          },
          digest: 'sha256:3be32ebb7ccb1ba8bc3d54ad93ee1db9a94ae575607be83c95eacd24b4e679f8'
        },
        modelService: {
          id: 'Model/keeco/sophnet',
          name: 'sophnet',
          version: '0.2.0',
          endpoint: 'media',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'vectors',
        baseUrl: 'https://www.sophnet.com/api/open-apis/projects',
        protocol: 'model.extension',
        operations: { 'model.sophnet.embed': '1.0.0' },
        operationSchemas: {
          'model.sophnet.embed': {
            description:
              '用绑定的项目 ID 和 EasyLLM ID 计算文本或 CLIP 图文向量，向量按先文本后图像排序。',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['easyllm_id', 'model', 'input_texts', 'dimensions'],
              properties: {
                easyllm_id: { type: 'string', minLength: 1, maxLength: 256 },
                model: { type: 'string', enum: ['text-embeddings', 'clip-embeddings', 'bge-m3'] },
                input_texts: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 50000 },
                  minItems: 1,
                  maxItems: 10
                },
                image: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                },
                input_images: {
                  type: 'array',
                  items: { type: 'string', minLength: 1, maxLength: 2000000 },
                  minItems: 1,
                  maxItems: 10
                },
                normalized: { type: 'boolean' },
                dimensions: { type: 'integer', minimum: 64, maximum: 1024 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['vectors'],
              properties: {
                vectors: {
                  type: 'array',
                  items: { type: 'array', items: { type: 'number' }, minItems: 1, maxItems: 1024 },
                  minItems: 1,
                  maxItems: 21
                }
              }
            }
          }
        },
        adapter: {
          module: 'sophnet.js',
          protocol: 'sophnet.vectors',
          path: '/{model}/easyllms/embeddings',
          digest: 'sha256:3be32ebb7ccb1ba8bc3d54ad93ee1db9a94ae575607be83c95eacd24b4e679f8'
        },
        modelService: {
          id: 'Model/keeco/sophnet',
          name: 'sophnet',
          version: '0.2.0',
          endpoint: 'projects',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/stepfun',
      name: 'stepfun',
      title: '阶跃星辰 StepFun',
      titles: { 'en-US': 'StepFun' },
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'stepfun',
          title: '阶跃星辰 StepFun',
          titles: { 'en-US': 'StepFun' },
          baseUrl: 'https://api.stepfun.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'creative',
          title: 'StepAudio 3 · Gen / Music',
          baseUrl: 'https://api.stepfun.com/v1/audio',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'streaming',
          title: 'StepAudio · WebSocket TTS',
          baseUrl: 'https://api.stepfun.com/v1/realtime',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:e8948a1c730298386e3b1c44da490277d6d272f14db7a8b35e3f1236d2a27211'
    },
    routes: [
      {
        id: 'stepfun',
        baseUrl: 'https://api.stepfun.com/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/stepfun',
          name: 'stepfun',
          version: '0.2.0',
          endpoint: 'stepfun',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'stepfun',
            baseUrl: 'https://api.stepfun.com/v1'
          }
        },
        setup: {
          label: '阶跃星辰 StepFun',
          labels: { 'en-US': 'StepFun' },
          order: 12,
          suggestedModel: 'step-5',
          models: [
            { id: 'step-5', vision: true, video: true, tools: true, contextLength: 1000000 },
            {
              id: 'step-5-preview',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1024000
            },
            { id: 'step-3.7-flash', contextLength: 262144 },
            { id: 'step-3.5-flash', contextLength: 262144 },
            { id: 'step-3.5-flash-2603', contextLength: 262144 },
            { id: 'step-1o-turbo-vision', vision: true, contextLength: 32768 }
          ]
        }
      },
      {
        id: 'messages',
        baseUrl: 'https://api.stepfun.com/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        wire: { authentication: 'bearer' },
        modelService: {
          id: 'Model/keeco/stepfun',
          name: 'stepfun',
          version: '0.2.0',
          endpoint: 'stepfun',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'responses',
        baseUrl: 'https://api.stepfun.com/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/stepfun',
          name: 'stepfun',
          version: '0.2.0',
          endpoint: 'stepfun',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://api.stepfun.com/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        adapter: {
          module: 'stepfun.js',
          protocol: 'stepfun.transcribe',
          path: '/audio/transcriptions',
          requestEncoding: 'multipart',
          digest: 'sha256:22d31677e169dcebf9b0edcd2ac3c9570437a712be7eacdaf33271d89ad6dc36'
        },
        modelService: {
          id: 'Model/keeco/stepfun',
          name: 'stepfun',
          version: '0.2.0',
          endpoint: 'stepfun',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'speech',
        baseUrl: 'https://api.stepfun.com/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        modelService: {
          id: 'Model/keeco/stepfun',
          name: 'stepfun',
          version: '0.2.0',
          endpoint: 'stepfun',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate',
        baseUrl: 'https://api.stepfun.com/v1/audio',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          module: 'stepfun.js',
          protocol: 'stepfun.generate',
          path: '/generate',
          binary: 'audio',
          digest: 'sha256:22d31677e169dcebf9b0edcd2ac3c9570437a712be7eacdaf33271d89ad6dc36'
        },
        modelService: {
          id: 'Model/keeco/stepfun',
          name: 'stepfun',
          version: '0.2.0',
          endpoint: 'creative',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'recognize',
        baseUrl: 'https://api.stepfun.com/v1',
        protocol: 'dashscope.asr.realtime',
        operations: { 'model.audio.transcribe.realtime': '1.0.0' },
        adapter: {
          module: 'stepfun.js',
          protocol: 'stepfun.recognize',
          path: '/realtime/asr/stream',
          digest: 'sha256:22d31677e169dcebf9b0edcd2ac3c9570437a712be7eacdaf33271d89ad6dc36'
        },
        modelService: {
          id: 'Model/keeco/stepfun',
          name: 'stepfun',
          version: '0.2.0',
          endpoint: 'stepfun',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'conversation',
        baseUrl: 'https://api.stepfun.com/v1',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          module: 'stepfun.js',
          protocol: 'stepfun.live',
          path: '/realtime',
          modelQuery: 'model',
          digest: 'sha256:22d31677e169dcebf9b0edcd2ac3c9570437a712be7eacdaf33271d89ad6dc36'
        },
        modelService: {
          id: 'Model/keeco/stepfun',
          name: 'stepfun',
          version: '0.2.0',
          endpoint: 'stepfun',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tts-stream',
        baseUrl: 'https://api.stepfun.com/v1/realtime',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          module: 'stepfun.js',
          protocol: 'stepfun.stream',
          path: '/audio',
          modelQuery: 'model',
          digest: 'sha256:22d31677e169dcebf9b0edcd2ac3c9570437a712be7eacdaf33271d89ad6dc36'
        },
        modelService: {
          id: 'Model/keeco/stepfun',
          name: 'stepfun',
          version: '0.2.0',
          endpoint: 'streaming',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tools',
        baseUrl: 'https://api.stepfun.com/v1',
        protocol: 'model.extension',
        operations: { 'model.stepfun.estimate': '1.0.0', 'model.stepfun.asr': '1.0.0' },
        operationSchemas: {
          'model.stepfun.estimate': {
            description: '估算消息输入的 Token 数量。',
            path: '/token/count',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['messages'],
              properties: {
                messages: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['role', 'content'],
                    properties: {
                      role: { type: 'string', enum: ['user', 'assistant', 'system'] },
                      content: { type: 'string', minLength: 1, maxLength: 1000000 }
                    }
                  },
                  minItems: 1,
                  maxItems: 256
                }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['tokens'],
              properties: { tokens: { type: 'integer', minimum: 0, maximum: 2147483647 } }
            }
          },
          'model.stepfun.asr': {
            description: '异步识别公网音频，可选说话人和分句时间戳。',
            path: '/audio/asr/file/submit',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['url', 'format'],
              properties: {
                url: { type: 'string', minLength: 1, maxLength: 8192 },
                format: { type: 'string', enum: ['wav', 'mp3', 'ogg', 'm4a', 'raw'] },
                codec: { type: 'string', enum: ['raw', 'opus'] },
                rate: { type: 'integer', minimum: 8000, maximum: 48000 },
                channel: { type: 'integer', minimum: 1, maximum: 2 },
                enable_channel_split: { type: 'boolean' },
                enable_speaker_info: { type: 'boolean' }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['duration', 'channels'],
              properties: {
                duration: { type: 'number', minimum: 0, maximum: 86400 },
                channels: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['text'],
                    properties: {
                      text: { type: 'string', maxLength: 1000000 },
                      utterances: {
                        type: 'array',
                        items: {
                          type: 'object',
                          additionalProperties: false,
                          required: ['text', 'start_time', 'end_time'],
                          properties: {
                            text: { type: 'string', maxLength: 65536 },
                            start_time: { type: 'integer', minimum: 0, maximum: 2147483647 },
                            end_time: { type: 'integer', minimum: 0, maximum: 2147483647 },
                            speaker: { type: 'string', minLength: 1, maxLength: 128 }
                          }
                        },
                        minItems: 0,
                        maxItems: 20000
                      }
                    }
                  },
                  minItems: 1,
                  maxItems: 2
                }
              }
            }
          }
        },
        adapter: {
          module: 'stepfun.js',
          protocol: 'stepfun.tools',
          path: '/token/count',
          poll: { path: '/audio/asr/file/query', intervalMs: 2000, maxAttempts: 60 },
          digest: 'sha256:22d31677e169dcebf9b0edcd2ac3c9570437a712be7eacdaf33271d89ad6dc36'
        },
        modelService: {
          id: 'Model/keeco/stepfun',
          name: 'stepfun',
          version: '0.2.0',
          endpoint: 'stepfun',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'music',
        baseUrl: 'https://api.stepfun.com/v1/audio',
        protocol: 'model.extension',
        operations: { 'model.stepfun.music': '1.0.0' },
        operationSchemas: {
          'model.stepfun.music': {
            description:
              '生成歌曲或纯器乐。翻唱使用 reference_audio，干声配乐使用 separate_audio。返回 Base64 音频。',
            path: '/music/submit',
            input: {
              type: 'object',
              additionalProperties: false,
              required: ['task', 'caption'],
              properties: {
                task: { type: 'string', enum: ['text_to_music', 'music_cover', 'vocal_to_music'] },
                caption: { type: 'string', minLength: 1, maxLength: 1000 },
                lyrics: { type: 'string', minLength: 1, maxLength: 10000 },
                instrumental: { type: 'boolean' },
                reference_audio: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                },
                separate_audio: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['data', 'mediaType'],
                  properties: {
                    data: { type: 'string', minLength: 1, maxLength: 16000000 },
                    mediaType: { type: 'string', minLength: 1, maxLength: 128 },
                    name: { type: 'string', minLength: 1, maxLength: 200 }
                  }
                },
                response_format: { type: 'string', enum: ['mp3', 'wav', 'flac', 'opus', 'pcm'] },
                sample_rate: { type: 'integer', minimum: 8000, maximum: 48000 },
                bit_rate: { type: 'integer', minimum: 8, maximum: 512 },
                lyrics_rewrite: { type: 'boolean' },
                disable_caption_rewrite: { type: 'boolean' },
                max_tokens: { type: 'integer', minimum: 1, maximum: 16000 }
              }
            },
            output: {
              type: 'object',
              additionalProperties: false,
              required: ['data', 'format'],
              properties: {
                data: { type: 'string', minLength: 1, maxLength: 16000000 },
                format: { type: 'string', minLength: 1, maxLength: 16 },
                lyrics: { type: 'string', maxLength: 20000 },
                caption: { type: 'string', maxLength: 10000 }
              }
            }
          }
        },
        adapter: {
          module: 'stepfun.js',
          protocol: 'stepfun.music',
          path: '/music/submit',
          poll: { path: '/music/query', intervalMs: 3000, maxAttempts: 60 },
          digest: 'sha256:22d31677e169dcebf9b0edcd2ac3c9570437a712be7eacdaf33271d89ad6dc36'
        },
        modelService: {
          id: 'Model/keeco/stepfun',
          name: 'stepfun',
          version: '0.2.0',
          endpoint: 'creative',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/tencent',
      name: 'tencent',
      title: '腾讯混元',
      titles: { 'en-US': 'Tencent Hunyuan' },
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'tencent',
          title: '腾讯混元',
          titles: { 'en-US': 'Tencent Hunyuan' },
          baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'tokenhub',
          title: '腾讯云 TokenHub',
          baseUrl: 'https://tokenhub.tencentmaas.com/v1',
          aliases: [],
          credentials: [
            { id: 'tokenhub-key', label: 'TokenHub API Key', kind: 'api-key', purpose: 'inference' }
          ]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:db31b2eee50e7b059bb14861fbd6c0e3c5b93ac4083cd3e7ee89bcffc082b77a'
    },
    routes: [
      {
        id: 'tencent',
        baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tencent',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'tencent',
            baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1'
          }
        },
        setup: {
          label: '腾讯混元',
          labels: { 'en-US': 'Tencent Hunyuan' },
          order: 14,
          suggestedModel: 'hunyuan-turbos-latest',
          models: [
            { id: 'hunyuan-turbos-latest', contextLength: 200000 },
            { id: 'hunyuan-t1-latest', contextLength: 256000 }
          ]
        }
      },
      {
        id: 'chat',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tokenhub',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'tokenhub',
            baseUrl: 'https://tokenhub.tencentmaas.com/v1'
          }
        }
      },
      {
        id: 'responses',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tokenhub',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'messages',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tokenhub',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'embeddings',
        baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tencent',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tokenhub-embeddings',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tokenhub',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'kinfra',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        protocol: 'multimodal.embeddings',
        operations: { 'model.embed': '1.0.0' },
        adapter: {
          protocol: 'tokenhub.vision',
          module: 'adapter.js',
          path: '/embeddings/multimodal',
          digest: 'sha256:6a2e0c68333ef31825e6dedb679b8de23df635a6d28025dbfa4bf93d1ddfe22f'
        },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tokenhub',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          protocol: 'hunyuan.image',
          module: 'adapter.js',
          path: '/wand/hunyuan-image/v3-generation',
          digest: 'sha256:6a2e0c68333ef31825e6dedb679b8de23df635a6d28025dbfa4bf93d1ddfe22f'
        },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tokenhub',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          protocol: 'hunyuan.image',
          module: 'adapter.js',
          path: '/wand/hunyuan-image/v3-generation',
          digest: 'sha256:6a2e0c68333ef31825e6dedb679b8de23df635a6d28025dbfa4bf93d1ddfe22f'
        },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tokenhub',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'video',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          protocol: 'hunyuan.video',
          module: 'video.js',
          path: '/wand/hunyuan-video/generation',
          video: { statusPath: '/wand/hunyuan-video/tasks' },
          digest: 'sha256:bd964f1bf8a49d81a54a53e3218aa10d4d0fd7c59064f03dcb3ecb3b4937e4e6'
        },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tokenhub',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tools',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        protocol: 'model.extension',
        operations: {
          'model.tokenhub.tts': '1.0.0',
          'model.tokenhub.music': '1.0.0',
          'model.tokenhub.hi3d': '1.0.0'
        },
        operationSchemas: {
          'model.tokenhub.hi3d': {
            description: '使用 Hi3D 将单张图片转换为 3D 模型。输入不含前缀的 Base64 数据。',
            path: '/api/3d/submit',
            input: {
              type: 'object',
              required: ['image_base64'],
              additionalProperties: false,
              properties: {
                image_base64: { type: 'string', minLength: 1, maxLength: 12000000 },
                request_type: { type: 'integer', enum: [1, 3] }
              }
            },
            output: {
              type: 'object',
              required: ['url'],
              additionalProperties: false,
              properties: {
                url: { type: 'string', minLength: 1, maxLength: 8192 },
                cover_url: { type: 'string', minLength: 1, maxLength: 8192 }
              }
            }
          },
          'model.tokenhub.tts': {
            description: '使用 TokenHub MiniMax 合成语音并返回临时音频链接。',
            input: {
              type: 'object',
              properties: {
                text: { type: 'string', minLength: 1, maxLength: 10000 },
                voice: { type: 'string', minLength: 1, maxLength: 128 }
              },
              required: ['text', 'voice'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } },
              required: ['url'],
              additionalProperties: false
            }
          },
          'model.tokenhub.music': {
            description: '使用 TokenHub MiniMax 根据提示词和歌词生成音乐并返回临时链接。',
            path: '/wand/minimax-music/generation',
            input: {
              type: 'object',
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 2000 },
                lyrics: { type: 'string', minLength: 1, maxLength: 3500 }
              },
              required: ['prompt', 'lyrics'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: { url: { type: 'string', minLength: 1, maxLength: 8192 } },
              required: ['url'],
              additionalProperties: false
            }
          }
        },
        adapter: {
          protocol: 'tokenhub.tools',
          module: 'adapter.js',
          path: '/wand/minimax-tts/sync_tts',
          poll: { path: '/api/3d/query', intervalMs: 5000, maxAttempts: 60 },
          digest: 'sha256:6a2e0c68333ef31825e6dedb679b8de23df635a6d28025dbfa4bf93d1ddfe22f'
        },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tokenhub',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'live',
        baseUrl: 'https://tokenhub.tencentmaas.com/v1',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          protocol: 'tokenhub.speech',
          module: 'realtime.js',
          path: '/wand/ws/minimax-speech-2.8-hd',
          query: { isProxy: '1' },
          sockets: {
            'speech-1': { path: '/wand/ws/minimax-speech-2.8-turbo', query: { isProxy: '1' } },
            'speech-2': { path: '/wand/ws/minimax-speech-2.6-hd', query: { isProxy: '1' } },
            'speech-3': { path: '/wand/ws/minimax-speech-2.6-turbo', query: { isProxy: '1' } },
            'speech-4': { path: '/wand/ws/minimax-speech-02-hd', query: { isProxy: '1' } },
            'speech-5': { path: '/wand/ws/minimax-speech-02-turbo', query: { isProxy: '1' } }
          },
          digest: 'sha256:f444691c7a8ca1c35eb6f10aa872ea77215cf2146891f75b5ea3d7ff0c15a53d'
        },
        modelService: {
          id: 'Model/keeco/tencent',
          name: 'tencent',
          version: '0.2.0',
          endpoint: 'tokenhub',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/together',
      name: 'together',
      title: 'Together AI',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'inference',
          title: 'Together AI',
          baseUrl: 'https://api.together.ai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'together',
          title: 'Together AI (.xyz)',
          baseUrl: 'https://api.together.xyz/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:f32cfe6c9023f91710fa1694bba2555391b6b042edebc4b987f426f83d8e1f78'
    },
    routes: [
      {
        id: 'together',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'inference',
            baseUrl: 'https://api.together.ai/v1'
          }
        },
        setup: {
          label: 'Together AI',
          order: 23,
          suggestedModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo'
        }
      },
      {
        id: 'together-legacy',
        baseUrl: 'https://api.together.xyz/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'together',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'together',
            baseUrl: 'https://api.together.xyz/v1'
          }
        }
      },
      {
        id: 'together-responses',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'together-messages',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'embeddings',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'rerank',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'cohere.rerank',
        operations: { 'model.rerank': '1.0.0' },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          module: 'media.js',
          protocol: 'together.images',
          path: '/images/generations',
          digest: 'sha256:99e2384d7189f8bd7e4c9a17108542c4d523b72e63c811bbab18077111b612a1'
        },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          module: 'media.js',
          protocol: 'together.images',
          path: '/images/generations',
          digest: 'sha256:99e2384d7189f8bd7e4c9a17108542c4d523b72e63c811bbab18077111b612a1'
        },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'video',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          module: 'media.js',
          protocol: 'together.videos',
          path: '/videos',
          video: { statusPath: '/videos' },
          digest: 'sha256:99e2384d7189f8bd7e4c9a17108542c4d523b72e63c811bbab18077111b612a1'
        },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'translate',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'openai.audio.translations',
        operations: { 'model.audio.translate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'synthesize',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'asr',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'dashscope.asr.realtime',
        operations: { 'model.audio.transcribe.realtime': '1.0.0' },
        adapter: {
          protocol: 'together.asr',
          module: 'speech.js',
          path: '/realtime',
          modelQuery: 'model',
          query: { input_audio_format: 'pcm_s16le_16000' },
          headers: { 'OpenAI-Beta': 'realtime=v1' },
          digest: 'sha256:40c829bb8bb6acf7edcd42b513cc4c56176f1823e67389a405d58720665db081'
        },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'live-speech',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          protocol: 'together.tts',
          module: 'speech.js',
          path: '/audio/speech/websocket',
          modelQuery: 'model',
          query: { voice: 'af_alloy' },
          digest: 'sha256:40c829bb8bb6acf7edcd42b513cc4c56176f1823e67389a405d58720665db081'
        },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'complete',
        baseUrl: 'https://api.together.ai/v1',
        protocol: 'model.extension',
        operations: { 'model.text.complete': '1.0.0' },
        operationSchemas: {
          'model.text.complete': {
            description: '续写一段纯文本。',
            input: {
              type: 'object',
              required: ['prompt'],
              additionalProperties: false,
              properties: {
                prompt: { type: 'string', minLength: 1, maxLength: 524288 },
                max_tokens: { type: 'integer', minimum: 1, maximum: 65536 },
                temperature: { type: 'number', minimum: 0, maximum: 1.5 },
                stop: { type: 'string', minLength: 1, maxLength: 2048 }
              }
            },
            output: {
              type: 'object',
              required: ['text'],
              additionalProperties: false,
              properties: { text: { type: 'string', maxLength: 1048576 } }
            }
          }
        },
        adapter: {
          module: 'complete.js',
          protocol: 'together.completions',
          path: '/completions',
          digest: 'sha256:c1b41ae745d66dd9bf12d049a71e261337b347fd37061d6707c0cf632bd8cdb5'
        },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.2.0',
          endpoint: 'inference',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/volcengine-ark',
      name: 'volcengine-ark',
      title: '火山引擎方舟',
      titles: { 'en-US': 'Volcano Engine Ark' },
      version: '0.2.0',
      source: 'builtin',
      presentation: { mark: 'volcengine', featured: true },
      endpoints: [
        {
          id: 'coding',
          title: '火山方舟 Coding Plan',
          titles: { 'en-US': 'Volcano Ark Coding Plan' },
          baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
          aliases: [],
          credentials: [
            {
              id: 'coding-key',
              label: '方舟 Coding Plan API Key',
              labels: { 'en-US': 'Ark Coding Plan API Key' },
              kind: 'api-key',
              purpose: 'inference'
            }
          ]
        },
        {
          id: 'standard',
          title: '火山方舟通用 API（北京）',
          titles: { 'en-US': 'Volcano Ark API (Beijing)' },
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
          aliases: [],
          credentials: [
            {
              id: 'ark-key',
              label: '方舟 API Key',
              labels: { 'en-US': 'Ark API Key' },
              kind: 'api-key',
              purpose: 'inference'
            }
          ],
          connection: {
            modelIdHelp: '可直接输入模型 ID 或推理接入点 ID。加载列表时会保存连接。',
            i18n: {
              'en-US': {
                modelIdHelp:
                  'Enter a model ID or an inference endpoint ID. Loading the list saves your connection.'
              }
            }
          }
        }
      ],
      modelQueries: [
        {
          id: 'base-models',
          version: '1.0.0',
          protocol: 'ark.base-models',
          endpoint: 'standard',
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
          credential: {
            id: 'ark-key',
            label: '方舟 API Key',
            labels: { 'en-US': 'Ark API Key' },
            kind: 'api-key',
            purpose: 'inference'
          }
        },
        {
          id: 'inference-endpoints',
          version: '1.0.0',
          protocol: 'ark.inference-endpoints',
          endpoint: 'management',
          baseUrl: 'https://ark.cn-beijing.volcengineapi.com',
          credential: {
            id: 'ark-iam',
            label: '火山 IAM Access Key',
            labels: { 'en-US': 'Volcengine IAM Access Key' },
            kind: 'access-key-pair',
            purpose: 'administration'
          }
        }
      ],
      usageQueries: [],
      digest: 'sha256:94f3edba3c48f0ad3949b43c6cd58d0e11d268da480237bb9c3962f6e8b7241b'
    },
    routes: [
      {
        id: 'volcengine-coding-plan',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/volcengine-ark',
          name: 'volcengine-ark',
          version: '0.2.0',
          endpoint: 'coding',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'coding',
            baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3'
          }
        },
        setup: {
          label: '火山方舟 Coding Plan',
          labels: { 'en-US': 'Volcano Ark Coding Plan' },
          order: 5,
          suggestedModel: 'glm-5.2',
          models: [
            {
              id: 'doubao-seed-2-1-turbo',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 262144
            },
            {
              id: 'doubao-seed-2.0-lite',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 262144
            },
            { id: 'deepseek-v4-flash', tools: true, reasoning: true, contextLength: 1048576 },
            { id: 'glm-5.2', tools: true, reasoning: true, contextLength: 1048576 },
            {
              id: 'kimi-k2.7-code',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'minimax-m3',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            { id: 'deepseek-v4-pro', tools: true, reasoning: true, contextLength: 1048576 },
            { id: 'minimax-m2.7', tools: true, reasoning: true, contextLength: 1048576 },
            { id: 'kimi-k2.6', vision: true, tools: true, reasoning: true, contextLength: 1048576 }
          ]
        }
      },
      {
        id: 'volcengine-ark',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/volcengine-ark',
          name: 'volcengine-ark',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: {
            mode: 'list',
            protocol: 'ark.language-models',
            endpoint: 'standard',
            baseUrl: 'https://ark.cn-beijing.volces.com/api/v3'
          }
        },
        setup: {
          label: '火山方舟通用 API（北京）',
          labels: { 'en-US': 'Volcano Ark API (Beijing)' },
          order: 25
        }
      },
      {
        id: 'responses',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/volcengine-ark',
          name: 'volcengine-ark',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'vision-embedding',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        protocol: 'ark.multimodal.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/volcengine-ark',
          name: 'volcengine-ark',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'text',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/volcengine-ark',
          name: 'volcengine-ark',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/volcengine-ark',
          name: 'volcengine-ark',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'edit',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          protocol: 'ark.seedream',
          module: 'adapter.js',
          path: '/images/generations',
          digest: 'sha256:b896f7178535563a912c0f7330466cfae526880e236c0245c6ce394baa4dcfa8'
        },
        modelService: {
          id: 'Model/keeco/volcengine-ark',
          name: 'volcengine-ark',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'seed-audio',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        protocol: 'ark.audio.generations',
        operations: { 'model.audio.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/volcengine-ark',
          name: 'volcengine-ark',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'seedance',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        protocol: 'ark.video',
        operations: { 'model.video.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/volcengine-ark',
          name: 'volcengine-ark',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tools',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        protocol: 'model.extension',
        operations: { 'model.ark.tokenize': '1.0.0', 'model.ark.seed3d': '1.0.0' },
        operationSchemas: {
          'model.ark.tokenize': {
            description: '计算文本的 token 数并返回 token ID。',
            input: {
              type: 'object',
              properties: { text: { type: 'string', minLength: 1, maxLength: 65536 } },
              required: ['text'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: {
                total_tokens: { type: 'integer', minimum: 0 },
                token_ids: { type: 'array', items: { type: 'integer', minimum: 0 } }
              },
              required: ['total_tokens', 'token_ids'],
              additionalProperties: false
            }
          },
          'model.ark.seed3d': {
            description: '使用 Seed3D 将可公开访问的 HTTPS 图片转换为 3D 文件，返回临时下载链接。',
            path: '/contents/generations/tasks',
            input: {
              type: 'object',
              properties: { image_url: { type: 'string', minLength: 1, maxLength: 4096 } },
              required: ['image_url'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: { file_url: { type: 'string', minLength: 1, maxLength: 8192 } },
              required: ['file_url'],
              additionalProperties: false
            }
          }
        },
        adapter: {
          protocol: 'ark.tools',
          module: 'adapter.js',
          path: '/tokenization',
          poll: {
            path: '/contents/generations/tasks',
            method: 'GET',
            intervalMs: 5000,
            maxAttempts: 60
          },
          digest: 'sha256:b896f7178535563a912c0f7330466cfae526880e236c0245c6ce394baa4dcfa8'
        },
        modelService: {
          id: 'Model/keeco/volcengine-ark',
          name: 'volcengine-ark',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/xai',
      name: 'xai',
      title: 'xAI',
      version: '0.2.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'xai',
          title: 'xAI',
          baseUrl: 'https://api.x.ai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:6d4a319317c879c615c6d38292b8c30fadb50921092c01e57a699c35320747da'
    },
    routes: [
      {
        id: 'xai',
        baseUrl: 'https://api.x.ai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['grok-4.6'],
            profile: {
              revision: 'grok-4.6-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          },
          {
            models: ['grok-4.3'],
            profile: {
              revision: 'grok-4.3-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'none', label: '关闭' },
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/xai',
          name: 'xai',
          version: '0.2.0',
          endpoint: 'xai',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'xai',
            baseUrl: 'https://api.x.ai/v1'
          }
        },
        setup: {
          label: 'xAI',
          order: 20,
          suggestedModel: 'grok-4.3',
          models: [
            { id: 'grok-4.6', vision: true, tools: true, reasoning: true, contextLength: 500000 },
            { id: 'grok-build-0.1', contextLength: 256000 }
          ]
        }
      },
      {
        id: 'responses',
        baseUrl: 'https://api.x.ai/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['grok-4.6'],
            profile: {
              revision: 'grok-4.6-responses-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' },
                    { value: 'high', label: '高' },
                    { value: 'xhigh', label: '极高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning.effort' }]
                }
              ]
            }
          },
          {
            models: ['grok-4.3'],
            profile: {
              revision: 'grok-4.3-responses-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'none', label: '关闭' },
                    { value: 'low', label: '低' },
                    { value: 'medium', label: '中' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning.effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/xai',
          name: 'xai',
          version: '0.2.0',
          endpoint: 'xai',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'xai',
            baseUrl: 'https://api.x.ai/v1'
          }
        }
      },
      {
        id: 'image-generate',
        baseUrl: 'https://api.x.ai/v1',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        adapter: {
          protocol: 'xai.image-generate',
          module: 'image.js',
          path: '/images/generations',
          poll: { path: '/images', method: 'GET', intervalMs: 2000, maxAttempts: 60 },
          digest: 'sha256:a7134937a945486e42b7071799feb550b743b7fcf574572a7d9ed98b92447e32'
        },
        modelService: {
          id: 'Model/keeco/xai',
          name: 'xai',
          version: '0.2.0',
          endpoint: 'xai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'image-edit',
        baseUrl: 'https://api.x.ai/v1',
        protocol: 'openai.images.edits',
        operations: { 'model.image.edit': '1.0.0' },
        adapter: {
          protocol: 'xai.image-edit',
          module: 'image.js',
          path: '/images/edits',
          poll: { path: '/images', method: 'GET', intervalMs: 2000, maxAttempts: 60 },
          digest: 'sha256:a7134937a945486e42b7071799feb550b743b7fcf574572a7d9ed98b92447e32'
        },
        modelService: {
          id: 'Model/keeco/xai',
          name: 'xai',
          version: '0.2.0',
          endpoint: 'xai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tts',
        baseUrl: 'https://api.x.ai/v1',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        adapter: {
          protocol: 'xai.tts',
          module: 'speech.js',
          path: '/tts',
          binary: 'audio',
          digest: 'sha256:0b287d4b8ce543167200daba6934c2583793438b94a13524122b9f080906b40d'
        },
        modelService: {
          id: 'Model/keeco/xai',
          name: 'xai',
          version: '0.2.0',
          endpoint: 'xai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'stt',
        baseUrl: 'https://api.x.ai/v1',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        adapter: {
          protocol: 'xai.stt',
          module: 'speech.js',
          path: '/stt',
          requestEncoding: 'multipart',
          digest: 'sha256:0b287d4b8ce543167200daba6934c2583793438b94a13524122b9f080906b40d'
        },
        modelService: {
          id: 'Model/keeco/xai',
          name: 'xai',
          version: '0.2.0',
          endpoint: 'xai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'asr',
        baseUrl: 'https://api.x.ai/v1',
        protocol: 'dashscope.asr.realtime',
        operations: { 'model.audio.transcribe.realtime': '1.0.0' },
        adapter: {
          protocol: 'xai.asr',
          module: 'realtime.js',
          path: '/stt',
          digest: 'sha256:307a12de60e724dedc70f8215ef2f9b27f36d26f53acd92f3251bc81239f6ef8'
        },
        modelService: {
          id: 'Model/keeco/xai',
          name: 'xai',
          version: '0.2.0',
          endpoint: 'xai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'voice',
        baseUrl: 'https://api.x.ai/v1',
        protocol: 'model.realtime',
        operations: { 'model.realtime.stream': '1.0.0' },
        adapter: {
          protocol: 'xai.voice',
          module: 'realtime.js',
          path: '/realtime',
          modelQuery: 'model',
          sockets: { synthesis: { path: '/tts' } },
          digest: 'sha256:307a12de60e724dedc70f8215ef2f9b27f36d26f53acd92f3251bc81239f6ef8'
        },
        modelService: {
          id: 'Model/keeco/xai',
          name: 'xai',
          version: '0.2.0',
          endpoint: 'xai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'video',
        baseUrl: 'https://api.x.ai/v1',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          protocol: 'xai.video',
          module: 'video.js',
          path: '/videos/generations',
          video: { statusPath: '/videos' },
          digest: 'sha256:613341448472d1f503044a43a1b181f0323b695fa97bad843bbf14462bd7d266'
        },
        modelService: {
          id: 'Model/keeco/xai',
          name: 'xai',
          version: '0.2.0',
          endpoint: 'xai',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'video-tools',
        baseUrl: 'https://api.x.ai/v1',
        protocol: 'model.extension',
        operations: {
          'model.video.edit': '1.0.0',
          'model.video.extend': '1.0.0',
          'model.video.reference': '1.0.0'
        },
        operationSchemas: {
          'model.video.edit': {
            description: '用提示词编辑视频。',
            input: {
              type: 'object',
              properties: { prompt: { type: 'string', minLength: 1 }, video: { type: 'object' } },
              required: ['prompt', 'video']
            },
            output: { type: 'object' }
          },
          'model.video.extend': {
            description: '续写输入视频。',
            path: '/videos/extensions',
            input: {
              type: 'object',
              properties: {
                prompt: { type: 'string', minLength: 1 },
                video: { type: 'object' },
                duration: { type: 'integer' }
              },
              required: ['prompt', 'video']
            },
            output: { type: 'object' }
          },
          'model.video.reference': {
            description: '用参考图像、音频或关键帧控制视频生成。',
            path: '/videos/generations',
            input: {
              type: 'object',
              properties: {
                prompt: { type: 'string', minLength: 1 },
                reference_images: { type: 'array', items: { type: 'object' } },
                reference_audio: { type: 'array', items: { type: 'object' } },
                keyframes: { type: 'array', items: { type: 'object' } }
              },
              required: ['prompt']
            },
            output: { type: 'object' }
          }
        },
        adapter: {
          protocol: 'xai.video-tools',
          module: 'video.js',
          path: '/videos/edits',
          poll: { path: '/videos', method: 'GET', intervalMs: 3000, maxAttempts: 60 },
          digest: 'sha256:613341448472d1f503044a43a1b181f0323b695fa97bad843bbf14462bd7d266'
        },
        modelService: {
          id: 'Model/keeco/xai',
          name: 'xai',
          version: '0.2.0',
          endpoint: 'xai',
          discovery: { mode: 'manual' }
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/zhipu',
      name: 'zhipu',
      title: '智谱 GLM',
      titles: { 'en-US': 'Zhipu GLM' },
      version: '0.2.0',
      source: 'builtin',
      presentation: { featured: true },
      endpoints: [
        {
          id: 'standard',
          title: '智谱标准 API（中国）',
          titles: { 'en-US': 'Zhipu API (China)' },
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          aliases: [],
          credentials: [
            {
              id: 'standard-key',
              label: '标准 API Key',
              labels: { 'en-US': 'Standard API Key' },
              kind: 'api-key',
              purpose: 'inference'
            }
          ]
        },
        {
          id: 'coding-plan',
          title: '智谱 Coding Plan（中国）',
          titles: { 'en-US': 'Zhipu Coding Plan (China)' },
          baseUrl: 'https://open.bigmodel.cn/api/anthropic/v1',
          aliases: [],
          credentials: [
            {
              id: 'coding-personal-key',
              label: '个人 Coding Plan API Key',
              labels: { 'en-US': 'Personal Coding Plan API Key' },
              kind: 'api-key',
              purpose: 'inference'
            },
            {
              id: 'coding-team-key',
              label: '团队 Coding Plan API Key',
              labels: { 'en-US': 'Team Coding Plan API Key' },
              kind: 'api-key',
              purpose: 'inference'
            }
          ]
        },
        {
          id: 'responses',
          title: '智谱 Responses',
          baseUrl: 'https://open.bigmodel.cn/api/v1',
          aliases: [],
          credentials: [
            {
              id: 'standard-key',
              label: '标准 API Key',
              labels: { 'en-US': 'Standard API Key' },
              kind: 'api-key',
              purpose: 'inference'
            }
          ]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:4c9454f7abc07d6d891042aa2dd18e7e884141c9f62a0e8ac6a1f31a48e5e628'
    },
    routes: [
      {
        id: 'bigmodel',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        parameterProfiles: [
          {
            models: ['glm-5.3', 'glm-5.3-flash'],
            profile: {
              revision: 'glm-5.3-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'high', label: '高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          },
          {
            models: ['glm-5.2'],
            profile: {
              revision: 'glm-5.2-chat-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'none', label: '关闭' },
                    { value: 'high', label: '高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'reasoning_effort' }]
                }
              ]
            }
          },
          {
            models: ['glm-5.1', 'glm-5'],
            profile: {
              revision: 'glm-thinking-1',
              controls: [
                {
                  id: 'thinking.enabled',
                  label: '深度思考',
                  widget: 'toggle',
                  bindings: [
                    {
                      target: 'body',
                      path: 'thinking.type',
                      values: { true: 'enabled', false: 'disabled' }
                    }
                  ]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'standard',
            baseUrl: 'https://open.bigmodel.cn/api/paas/v4'
          }
        },
        setup: {
          label: '智谱标准 API（中国）',
          labels: { 'en-US': 'Zhipu API (China)' },
          order: 2,
          suggestedModel: 'glm-5.3-flash',
          models: [
            { id: 'glm-5.3', vision: false, tools: true, reasoning: true, contextLength: 1000000 },
            {
              id: 'glm-5.3-flash',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            { id: 'glm-5.2', tools: true, reasoning: true, contextLength: 1000000 },
            { id: 'glm-5.1', tools: true, reasoning: true, contextLength: 200000 },
            { id: 'glm-5', tools: true, reasoning: true, contextLength: 200000 }
          ]
        }
      },
      {
        id: 'glm-cn',
        baseUrl: 'https://open.bigmodel.cn/api/anthropic/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        wire: { retryParameterRefusalModels: ['glm-5.3'] },
        parameterProfiles: [
          {
            models: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash'],
            profile: {
              revision: 'glm-coding-effort-1',
              controls: [
                {
                  id: 'reasoning.effort',
                  label: '推理强度',
                  widget: 'select',
                  options: [
                    { value: 'low', label: '低' },
                    { value: 'high', label: '高' },
                    { value: 'max', label: '最高' }
                  ],
                  bindings: [{ target: 'body', path: 'output_config.effort' }]
                }
              ]
            }
          }
        ],
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.2.0',
          endpoint: 'coding-plan',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'coding-catalog',
            baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4'
          }
        },
        setup: {
          label: '智谱 Coding Plan（中国）',
          labels: { 'en-US': 'Zhipu Coding Plan (China)' },
          order: 1,
          suggestedModel: 'glm-5.3-flash',
          models: [
            {
              id: 'glm-5.3-flash',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            { id: 'glm-5.3', vision: false, tools: true, reasoning: true, contextLength: 1000000 },
            {
              id: 'glm-5.3-high',
              vision: false,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            {
              id: 'glm-5.3-low',
              vision: false,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            {
              id: 'glm-5.3-max',
              vision: false,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            {
              id: 'glm-5.3-flash-high',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            {
              id: 'glm-5.3-flash-low',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            {
              id: 'glm-5.3-flash-max',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1000000
            },
            { id: 'glm-5.2', tools: true, reasoning: true, contextLength: 1000000 },
            { id: 'glm-5.2-high', tools: true, reasoning: true, contextLength: 1000000 },
            { id: 'glm-5.2-max', tools: true, reasoning: true, contextLength: 1000000 },
            { id: 'glm-5.1', tools: true, reasoning: true, contextLength: 204800 },
            { id: 'glm-5', tools: true, reasoning: true, contextLength: 200000 },
            { id: 'glm-5-turbo', tools: true, reasoning: true, contextLength: 200000 },
            { id: 'glm-4.7-flash', tools: true, reasoning: true, contextLength: 200000 },
            { id: 'glm-4.7', tools: true, reasoning: true, contextLength: 200000 },
            { id: 'glm-4.6v', vision: true, tools: true, reasoning: true, contextLength: 128000 },
            { id: 'glm-4.6', tools: true, reasoning: true, contextLength: 200000 },
            { id: 'glm-4.5v', vision: true, tools: true, reasoning: true, contextLength: 16000 },
            { id: 'glm-4.5', tools: true, reasoning: true, contextLength: 128000 },
            { id: 'glm-4.5-air', tools: true, reasoning: true, contextLength: 128000 }
          ]
        }
      },
      {
        id: 'responses',
        baseUrl: 'https://open.bigmodel.cn/api/v1',
        protocol: 'openai.responses',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.2.0',
          endpoint: 'responses',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'text',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'rerank',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        protocol: 'cohere.rerank',
        operations: { 'model.rerank': '1.0.0' },
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'generate',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        protocol: 'openai.images.generations',
        operations: { 'model.image.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'speech',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        protocol: 'openai.audio.speech',
        operations: { 'model.audio.synthesize': '1.0.0' },
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'transcribe',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        protocol: 'openai.audio.transcriptions',
        operations: { 'model.audio.transcribe': '1.0.0' },
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'cogvideox',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        protocol: 'video.generations',
        operations: { 'model.video.generate': '1.0.0' },
        adapter: {
          protocol: 'glm.video',
          module: 'video.js',
          path: '/videos/generations',
          video: { statusPath: '/async-result' },
          digest: 'sha256:0424ea09fbf769744f747cf0c4c34528c59c3c7c7eed1060a8f4a7c6d76fa5ca'
        },
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      },
      {
        id: 'tools',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        protocol: 'model.extension',
        operations: {
          'model.glm.tokenize': '1.0.0',
          'model.glm.search': '1.0.0',
          'model.glm.ocr': '1.0.0'
        },
        operationSchemas: {
          'model.glm.tokenize': {
            description: '计算一条用户消息的 token 数。',
            input: {
              type: 'object',
              properties: { text: { type: 'string', minLength: 1, maxLength: 65536 } },
              required: ['text'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: { total_tokens: { type: 'integer', minimum: 0 } },
              required: ['total_tokens'],
              additionalProperties: false
            }
          },
          'model.glm.ocr': {
            description: '使用 GLM-OCR 将文档或图片转换为 Markdown。',
            path: '/layout_parsing',
            input: {
              type: 'object',
              properties: {
                file: {
                  type: 'object',
                  properties: {
                    mediaType: {
                      type: 'string',
                      enum: ['image/jpeg', 'image/png', 'application/pdf']
                    },
                    data: { type: 'string', minLength: 1, maxLength: 8000000 }
                  },
                  required: ['mediaType', 'data'],
                  additionalProperties: false
                }
              },
              required: ['file'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: { markdown: { type: 'string', minLength: 1, maxLength: 8000000 } },
              required: ['markdown'],
              additionalProperties: false
            }
          },
          'model.glm.search': {
            description: '联网搜索并返回网页标题、摘要与链接。',
            path: '/web_search',
            input: {
              type: 'object',
              properties: {
                query: { type: 'string', minLength: 1, maxLength: 1024 },
                count: { type: 'integer', minimum: 1, maximum: 10 }
              },
              required: ['query'],
              additionalProperties: false
            },
            output: {
              type: 'object',
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      title: { type: 'string', minLength: 1, maxLength: 4096 },
                      link: { type: 'string', minLength: 1, maxLength: 8192 },
                      content: { type: 'string', maxLength: 65536 }
                    },
                    required: ['title', 'link', 'content'],
                    additionalProperties: false
                  }
                }
              },
              required: ['results'],
              additionalProperties: false
            }
          }
        },
        adapter: {
          protocol: 'glm.tools',
          module: 'adapter.js',
          path: '/tokenizer',
          digest: 'sha256:c9a6ee888fd3a35da091babd00bb9bf431f9ae2f33ace3a709cef76d63ffd7bc'
        },
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.2.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      }
    ]
  }
];

export const builtinModelServiceIds = {
  'Model/keeco/alibaba-cn': {
    endpoints: ['alibaba-cn', 'messages', 'realtime-asr', 'dashscope'],
    setups: ['alibaba-cn']
  },
  'Model/keeco/anthropic': { endpoints: ['anthropic'], setups: ['anthropic'] },
  'Model/keeco/baichuan': { endpoints: ['baichuan'], setups: ['baichuan'] },
  'Model/keeco/cerebras': { endpoints: ['cerebras'], setups: ['cerebras'] },
  'Model/keeco/cohere': { endpoints: ['standard', 'tokenizer'], setups: ['cohere'] },
  'Model/keeco/deepseek': {
    endpoints: ['deepseek', 'anthropic', 'tools', 'beta'],
    setups: ['deepseek']
  },
  'Model/keeco/gemini': { endpoints: ['gemini', 'live'], setups: ['gemini'] },
  'Model/keeco/groq': { endpoints: ['groq'], setups: ['groq'] },
  'Model/keeco/jina': {
    endpoints: ['standard', 'deepsearch'],
    setups: ['jina-ocr', 'jina-deepsearch']
  },
  'Model/keeco/keeco-gateway': { endpoints: ['gateway'], setups: [] },
  'Model/keeco/minimax': {
    endpoints: [
      'minimax-cn',
      'minimax',
      'standard-cn',
      'messages-cn',
      'messages-intl',
      'video-cn',
      'video-intl',
      'speech-cn',
      'speech-intl'
    ],
    setups: ['minimax-cn', 'minimax']
  },
  'Model/keeco/mistral': { endpoints: ['mistral', 'codestral'], setups: ['mistral', 'codestral'] },
  'Model/keeco/moonshot': {
    endpoints: ['moonshot', 'mainland', 'anthropic', 'mainland-messages'],
    setups: ['moonshot', 'moonshot-cn']
  },
  'Model/keeco/novita': {
    endpoints: ['novita', 'h3', 'minimax', 'fish', 'inworld', 'bland', 'web', 'decision'],
    setups: ['novita']
  },
  'Model/keeco/nvidia': {
    endpoints: ['nvidia', 'retrieval', 'flux', 'diffusion'],
    setups: ['nvidia']
  },
  'Model/keeco/openai': { endpoints: ['openai', 'live'], setups: ['openai'] },
  'Model/keeco/openrouter': { endpoints: ['default'], setups: ['openrouter'] },
  'Model/keeco/qianfan': { endpoints: ['qianfan', 'video', 'speech', 'tts'], setups: ['qianfan'] },
  'Model/keeco/runway': { endpoints: ['standard'], setups: [] },
  'Model/keeco/siliconflow': {
    endpoints: ['siliconflow', 'mainland'],
    setups: ['siliconflow', 'siliconflow-cn']
  },
  'Model/keeco/sophnet': { endpoints: ['api', 'open-apis', 'media', 'projects'], setups: [] },
  'Model/keeco/stepfun': { endpoints: ['stepfun', 'creative', 'streaming'], setups: ['stepfun'] },
  'Model/keeco/tencent': { endpoints: ['tencent', 'tokenhub'], setups: ['tencent'] },
  'Model/keeco/together': { endpoints: ['inference', 'together'], setups: ['together'] },
  'Model/keeco/volcengine-ark': {
    endpoints: ['coding', 'standard'],
    setups: ['volcengine-coding-plan', 'volcengine-ark']
  },
  'Model/keeco/xai': { endpoints: ['xai'], setups: ['xai'] },
  'Model/keeco/zhipu': {
    endpoints: ['standard', 'coding-plan', 'responses'],
    setups: ['bigmodel', 'glm-cn']
  }
} as const;
