// Generated from Model manifests by build-model-services.mjs.
import type { ModelServiceRegistration } from './model-service-setup.js';

export const builtinModelServiceRegistrations: readonly ModelServiceRegistration[] = [
  {
    service: {
      id: 'Model/keeco/alibaba-cn',
      name: 'alibaba-cn',
      title: '阿里云百炼（中国）',
      titles: { 'en-US': 'Alibaba Cloud Model Studio (China)' },
      version: '0.1.0',
      source: 'builtin',
      presentation: { mark: 'bailian', featured: true },
      endpoints: [
        {
          id: 'alibaba-cn',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:3d0a67230ddecbfbd5833e540e01ccb3ae7bf8b911f4018e408982423f66973e'
    },
    routes: [
      {
        id: 'alibaba-cn',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/alibaba-cn',
          name: 'alibaba-cn',
          version: '0.1.0',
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
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/anthropic',
      name: 'anthropic',
      title: 'Anthropic',
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'anthropic',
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
      digest: 'sha256:0d335587e84359c239278988c27553d63904800b9be6ce8c26c1ff7f357b2d8c'
    },
    routes: [
      {
        id: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        protocol: 'anthropic.messages',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/anthropic',
          name: 'anthropic',
          version: '0.1.0',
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
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/baichuan',
      name: 'baichuan',
      title: '百川智能',
      titles: { 'en-US': 'Baichuan AI' },
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'baichuan',
          baseUrl: 'https://api.baichuan-ai.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:525c2b140dc34b252f92266a7dbc8b0c75fa1ee91c8e6b59181407c1147fa307'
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
          version: '0.1.0',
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
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/cerebras',
      name: 'cerebras',
      title: 'Cerebras',
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'cerebras',
          baseUrl: 'https://api.cerebras.ai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:13cb2156db1c1fbae1ec544e19bdbe8ad5c82f13e09309ded6d3bd271eed8086'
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
          version: '0.1.0',
          endpoint: 'cerebras',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'cerebras',
            baseUrl: 'https://api.cerebras.ai/v1'
          }
        },
        setup: { label: 'Cerebras', order: 22, suggestedModel: 'gpt-oss-120b' }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/cohere',
      name: 'cohere',
      title: 'Cohere',
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'standard',
          baseUrl: 'https://api.cohere.com/v2',
          aliases: [],
          credentials: [
            { id: 'api-key', label: 'Cohere API Key', kind: 'api-key', purpose: 'inference' }
          ]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:b6e2dda09735fb806bdc8da9418a9cda2003a9f41e0cc3cbe412b0328fb10b45'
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
          version: '0.1.0',
          endpoint: 'standard',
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
      version: '0.1.0',
      source: 'builtin',
      presentation: { featured: true },
      endpoints: [
        {
          id: 'deepseek',
          baseUrl: 'https://api.deepseek.com',
          aliases: ['https://api.deepseek.com/v1'],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:0afb1ada70db2f23d945636d7b469db6749ea485c4f6e5e4d36ac547d9e5377f'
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
        modelService: {
          id: 'Model/keeco/deepseek',
          name: 'deepseek',
          version: '0.1.0',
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
          suggestedModel: 'deepseek-v4-flash',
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
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/gemini',
      name: 'gemini',
      title: 'Google Gemini',
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:5e745d6ed7a1a482102d0be354e76034fb844d588ab3d38231f2dc63f7c0745d'
    },
    routes: [
      {
        id: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        protocol: 'gemini.generate_content',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/gemini',
          name: 'gemini',
          version: '0.1.0',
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
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'gemini-4-argon',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            {
              id: 'gemini-3.7-flash',
              vision: true,
              tools: true,
              reasoning: true,
              contextLength: 1048576
            },
            { id: 'gemini-3.1-pro-preview', vision: true, tools: true },
            { id: 'gemini-3.1-flash-lite', vision: true, tools: true },
            { id: 'gemini-3-flash-preview', vision: true, tools: true },
            { id: 'gemini-2.5-pro', vision: true, tools: true },
            {
              id: 'gemini-2.5-flash',
              vision: true,
              tools: true,
              reasoning: false,
              contextLength: 1048576
            },
            { id: 'gemini-2.5-flash-lite', vision: true, tools: true }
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
          version: '0.1.0',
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
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'groq',
          baseUrl: 'https://api.groq.com/openai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:6a16f03f51bc57d6775a612b1df04c36afe90de9e72aa7d10b8dd9caf67e49b0'
    },
    routes: [
      {
        id: 'groq',
        baseUrl: 'https://api.groq.com/openai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/groq',
          name: 'groq',
          version: '0.1.0',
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
            { id: 'groq/compound', reasoning: false },
            { id: 'allam-2-7b', reasoning: false }
          ]
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/jina',
      name: 'jina',
      title: 'Jina AI',
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'standard',
          baseUrl: 'https://api.jina.ai/v1',
          aliases: [],
          credentials: [
            { id: 'api-key', label: 'Jina API Key', kind: 'api-key', purpose: 'inference' }
          ]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:d2bb9b64d7394f2486aa631481216844882310f969a1dcc950ad000834285ce5'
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
          version: '0.1.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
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
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'minimax-cn',
          baseUrl: 'https://api.minimaxi.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'minimax',
          baseUrl: 'https://api.minimax.io/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:6a950c03b391101c8553fa249f282d1f19b15bbad0c842e07482adf51b046299'
    },
    routes: [
      {
        id: 'minimax-cn',
        baseUrl: 'https://api.minimaxi.com/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.1.0',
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
        modelService: {
          id: 'Model/keeco/minimax',
          name: 'minimax',
          version: '0.1.0',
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
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/mistral',
      name: 'mistral',
      title: 'Mistral AI',
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'mistral',
          baseUrl: 'https://api.mistral.ai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'codestral',
          baseUrl: 'https://codestral.mistral.ai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:54c9385d50e542d42450ea9320b8ccbe23981658f42ec9d634445b3ec9c8e22f'
    },
    routes: [
      {
        id: 'mistral',
        baseUrl: 'https://api.mistral.ai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/mistral',
          name: 'mistral',
          version: '0.1.0',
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
          version: '0.1.0',
          endpoint: 'codestral',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'codestral',
            baseUrl: 'https://codestral.mistral.ai/v1'
          }
        },
        setup: { label: 'Mistral Codestral', order: 19, suggestedModel: 'codestral-latest' }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/moonshot',
      name: 'moonshot',
      title: 'Moonshot AI · Kimi',
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'moonshot',
          baseUrl: 'https://api.moonshot.ai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'mainland',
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
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:2ce66aac51ebf2be71ffb15fa49540444094fbe56f7bdac494ccb0a9544521fe'
    },
    routes: [
      {
        id: 'moonshot',
        baseUrl: 'https://api.moonshot.ai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/moonshot',
          name: 'moonshot',
          version: '0.1.0',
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
          suggestedModel: 'kimi-k2.6',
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
            { id: 'kimi-k3', vision: true, tools: true, reasoning: true, contextLength: 1048576 },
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
        modelService: {
          id: 'Model/keeco/moonshot',
          name: 'moonshot',
          version: '0.1.0',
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
          order: 27
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/novita',
      name: 'novita',
      title: 'Novita AI',
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'novita',
          baseUrl: 'https://api.novita.ai/openai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:e9a05f0f6fda30f4609f904df1009078d9d060317699869c70e055d3f7630173'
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
          version: '0.1.0',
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
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/nvidia',
      name: 'nvidia',
      title: 'NVIDIA NIM',
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'nvidia',
          baseUrl: 'https://integrate.api.nvidia.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:a71e2a7f2515ccd96a00862807f517115744d04e239b11176f7648b86338bea3'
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
          version: '0.1.0',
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
            { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', vision: true, reasoning: true },
            { id: 'openai/gpt-oss-20b', tools: true, reasoning: true }
          ]
        }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/openai',
      name: 'openai',
      title: 'OpenAI',
      version: '0.1.0',
      source: 'builtin',
      presentation: { featured: true },
      endpoints: [
        {
          id: 'openai',
          baseUrl: 'https://api.openai.com/v1',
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
      digest: 'sha256:49d34f0e65aff03f95d1b8af3c06d6cc8a118bb859f32d5a397064bea6c2f517'
    },
    routes: [
      {
        id: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        wire: { outputTokens: 'max_completion_tokens' },
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.1.0',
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
        modelService: {
          id: 'Model/keeco/openai',
          name: 'openai',
          version: '0.1.0',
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
          version: '0.1.0',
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
          version: '0.1.0',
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
          version: '0.1.0',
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
          version: '0.1.0',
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
          version: '0.1.0',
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
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'default',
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
      digest: 'sha256:3c5c0ad14016f36ae9f994e994aec6e2182cabb660f0d9d98022cb98ab0a07aa'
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
          version: '0.1.0',
          endpoint: 'default',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'default',
            baseUrl: 'https://openrouter.ai/api/v1'
          }
        },
        setup: { label: 'OpenRouter', order: 26 }
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/qianfan',
      name: 'qianfan',
      title: '百度千帆',
      titles: { 'en-US': 'Baidu Qianfan' },
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'qianfan',
          baseUrl: 'https://qianfan.baidubce.com/v2',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:5f3153a9aa6a8776da90687201a38945d75137c06d873e5a597ad82b0d1b37cd'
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
          version: '0.1.0',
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
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/runway',
      name: 'runway',
      title: 'Runway',
      version: '0.1.0',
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
      digest: 'sha256:c0eef60a66921d9f1fbcf169b7b1ff2bd51b742eb7016457f6cf2d87119fd2c1'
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
          version: '0.1.0',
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
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'siliconflow',
          baseUrl: 'https://api.siliconflow.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        },
        {
          id: 'mainland',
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
      digest: 'sha256:22e34079079a15b15c012b98a91bb32e29ab944d33ef400f7318b7297524cbb4'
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
          version: '0.1.0',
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
          version: '0.1.0',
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
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/sophnet',
      name: 'sophnet',
      title: 'SophNet',
      version: '0.1.0',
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
      digest: 'sha256:7f46cf843463f95926d34674c72191a6359b2bb7ec742b77ecc5c1aa7a670c62'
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
          version: '0.1.0',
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
          version: '0.1.0',
          endpoint: 'open-apis',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'open-apis',
            baseUrl: 'https://www.sophnet.com/api/open-apis/v1'
          }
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
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'stepfun',
          baseUrl: 'https://api.stepfun.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:056349746274d5c13e71f2b13c8ccdc5374786185082527c8be3571a1ca393a3'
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
          version: '0.1.0',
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
          suggestedModel: 'step-5-preview',
          models: [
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
            { id: 'step-1o-turbo-vision', contextLength: 32768 }
          ]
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
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'tencent',
          baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:830d2db2a5f360af30785b11066d5b88744ea3030a47c183092d90f42c6ede4f'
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
          version: '0.1.0',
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
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/together',
      name: 'together',
      title: 'Together AI',
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'together',
          baseUrl: 'https://api.together.xyz/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:9c5c47b0899be82d8e7c48450e4e6a5aa40c763e0307256af3af12ebaeca4e0c'
    },
    routes: [
      {
        id: 'together',
        baseUrl: 'https://api.together.xyz/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/together',
          name: 'together',
          version: '0.1.0',
          endpoint: 'together',
          discovery: {
            mode: 'list',
            protocol: 'openai.models',
            endpoint: 'together',
            baseUrl: 'https://api.together.xyz/v1'
          }
        },
        setup: {
          label: 'Together AI',
          order: 23,
          suggestedModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo'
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
      version: '0.1.0',
      source: 'builtin',
      presentation: { mark: 'volcengine', featured: true },
      endpoints: [
        {
          id: 'coding',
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
      digest: 'sha256:dba90aac0f380769cd5fa9517800b4c45cd8216ef34e7a0d6a63ad721e36f58a'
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
          version: '0.1.0',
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
          version: '0.1.0',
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
          version: '0.1.0',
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
          version: '0.1.0',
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
          version: '0.1.0',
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
          version: '0.1.0',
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
          version: '0.1.0',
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
      version: '0.1.0',
      source: 'builtin',
      endpoints: [
        {
          id: 'xai',
          baseUrl: 'https://api.x.ai/v1',
          aliases: [],
          credentials: [{ id: 'api-key', label: 'API Key', kind: 'api-key', purpose: 'inference' }]
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:24ac26c7064be7b9ea388c39235124c51de34c795b175e19277321c451de99b3'
    },
    routes: [
      {
        id: 'xai',
        baseUrl: 'https://api.x.ai/v1',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/xai',
          name: 'xai',
          version: '0.1.0',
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
      }
    ]
  },
  {
    service: {
      id: 'Model/keeco/zhipu',
      name: 'zhipu',
      title: '智谱 GLM',
      titles: { 'en-US': 'Zhipu GLM' },
      version: '0.1.0',
      source: 'builtin',
      presentation: { featured: true },
      endpoints: [
        {
          id: 'standard',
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
        }
      ],
      modelQueries: [],
      usageQueries: [],
      digest: 'sha256:cdf19197750f9343852b3cf39168c2c1ea70725503dae89b40a3bd4160b71b6e'
    },
    routes: [
      {
        id: 'bigmodel',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        protocol: 'openai.chat',
        operations: { 'model.language.generate': '1.0.0' },
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.1.0',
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
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.1.0',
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
        id: 'text',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        protocol: 'openai.embeddings',
        operations: { 'model.embed': '1.0.0' },
        modelService: {
          id: 'Model/keeco/zhipu',
          name: 'zhipu',
          version: '0.1.0',
          endpoint: 'standard',
          discovery: { mode: 'manual' }
        }
      }
    ]
  }
];

export const builtinModelServiceIds = {
  'Model/keeco/alibaba-cn': { endpoints: ['alibaba-cn'], setups: ['alibaba-cn'] },
  'Model/keeco/anthropic': { endpoints: ['anthropic'], setups: ['anthropic'] },
  'Model/keeco/baichuan': { endpoints: ['baichuan'], setups: ['baichuan'] },
  'Model/keeco/cerebras': { endpoints: ['cerebras'], setups: ['cerebras'] },
  'Model/keeco/cohere': { endpoints: ['standard'], setups: [] },
  'Model/keeco/deepseek': { endpoints: ['deepseek'], setups: ['deepseek'] },
  'Model/keeco/gemini': { endpoints: ['gemini'], setups: ['gemini'] },
  'Model/keeco/groq': { endpoints: ['groq'], setups: ['groq'] },
  'Model/keeco/jina': { endpoints: ['standard'], setups: [] },
  'Model/keeco/minimax': {
    endpoints: ['minimax-cn', 'minimax'],
    setups: ['minimax-cn', 'minimax']
  },
  'Model/keeco/mistral': { endpoints: ['mistral', 'codestral'], setups: ['mistral', 'codestral'] },
  'Model/keeco/moonshot': {
    endpoints: ['moonshot', 'mainland'],
    setups: ['moonshot', 'moonshot-cn']
  },
  'Model/keeco/novita': { endpoints: ['novita'], setups: ['novita'] },
  'Model/keeco/nvidia': { endpoints: ['nvidia'], setups: ['nvidia'] },
  'Model/keeco/openai': { endpoints: ['openai'], setups: ['openai'] },
  'Model/keeco/openrouter': { endpoints: ['default'], setups: ['openrouter'] },
  'Model/keeco/qianfan': { endpoints: ['qianfan'], setups: ['qianfan'] },
  'Model/keeco/runway': { endpoints: ['standard'], setups: [] },
  'Model/keeco/siliconflow': {
    endpoints: ['siliconflow', 'mainland'],
    setups: ['siliconflow', 'siliconflow-cn']
  },
  'Model/keeco/sophnet': { endpoints: ['api', 'open-apis'], setups: [] },
  'Model/keeco/stepfun': { endpoints: ['stepfun'], setups: ['stepfun'] },
  'Model/keeco/tencent': { endpoints: ['tencent'], setups: ['tencent'] },
  'Model/keeco/together': { endpoints: ['together'], setups: ['together'] },
  'Model/keeco/volcengine-ark': {
    endpoints: ['coding', 'standard'],
    setups: ['volcengine-coding-plan', 'volcengine-ark']
  },
  'Model/keeco/xai': { endpoints: ['xai'], setups: ['xai'] },
  'Model/keeco/zhipu': { endpoints: ['standard', 'coding-plan'], setups: ['bigmodel', 'glm-cn'] }
} as const;
