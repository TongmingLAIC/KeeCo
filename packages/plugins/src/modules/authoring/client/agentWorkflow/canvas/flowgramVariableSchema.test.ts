import { describe, expect, it } from 'vitest';
import type { ValueSchema } from '@keeco/contracts/graph-definition';
import {
  canonicalValueSchema,
  flowgramOutputSchemaForPorts,
  flowgramSchemaRegistry,
  flowgramSchemaForReference,
  flowgramValueSchema
} from './flowgramVariableSchema';

describe('FlowGram value schema alignment', () => {
  it('round-trips the canonical object and array structure used by workflow ports', () => {
    const canonical: ValueSchema = {
      type: 'object',
      description: '批量处理输入',
      enum: [],
      properties: [
        {
          name: 'items',
          schema: {
            type: 'array',
            description: '待处理内容',
            enum: [],
            properties: [],
            required: [],
            items: {
              type: 'object',
              enum: [],
              properties: [
                {
                  name: 'title',
                  schema: {
                    type: 'string',
                    description: '内容标题',
                    nullable: true,
                    enum: [],
                    properties: [],
                    required: []
                  }
                }
              ],
              required: ['title']
            }
          }
        }
      ],
      required: ['items']
    };

    expect(canonicalValueSchema(flowgramValueSchema(canonical))).toEqual(canonical);
  });

  it('normalizes FlowGram enum/date-time presets and rejects unsupported maps', () => {
    expect(
      canonicalValueSchema({
        type: 'object',
        properties: {
          status: { type: 'enum', enum: ['pending', 'done'] },
          created_at: { type: 'date-time' }
        },
        required: ['status']
      })
    ).toMatchObject({
      type: 'object',
      properties: [
        {
          name: 'status',
          schema: {
            type: 'string',
            enum: [
              { kind: 'string', string: 'pending' },
              { kind: 'string', string: 'done' }
            ]
          }
        },
        {
          name: 'created_at',
          schema: {
            type: 'string',
            format: 'date-time'
          }
        }
      ],
      required: ['status']
    });
    expect(() => canonicalValueSchema({ type: 'map' })).toThrow('Map');
  });

  it('resolves an input contract to the exact FlowGram schema used for variable filtering', () => {
    const schemas = [
      {
        name: 'Question',
        schema: {
          type: 'string' as const,
          format: 'uri' as const,
          enum: [],
          properties: [],
          required: []
        }
      }
    ];

    expect(flowgramSchemaForReference('#/schemas/Question', schemas)).toEqual({
      type: 'string',
      format: 'uri'
    });
    expect(flowgramSchemaForReference('#/schemas/Missing', schemas)).toBeUndefined();
    expect(flowgramSchemaForReference('Question', schemas)).toBeUndefined();
  });

  it('reuses the converted registry while the canonical schema collection is unchanged', () => {
    const schemas = [
      {
        name: 'Question',
        schema: {
          type: 'string' as const,
          enum: [],
          properties: [],
          required: []
        }
      }
    ];

    const first = flowgramSchemaRegistry(schemas);
    expect(flowgramSchemaRegistry(schemas)).toBe(first);
    expect(flowgramSchemaRegistry([...schemas])).not.toBe(first);
  });

  it('rebuilds live node outputs from current port names and schema references', () => {
    const registry = flowgramSchemaRegistry([
      {
        name: 'Text',
        schema: {
          type: 'string',
          enum: [],
          properties: [],
          required: []
        }
      },
      {
        name: 'Count',
        schema: {
          type: 'integer',
          enum: [],
          properties: [],
          required: []
        }
      }
    ]);

    expect(
      flowgramOutputSchemaForPorts(
        [{ name: 'renamedCount', schemaRef: '#/schemas/Count' }],
        registry
      )
    ).toEqual({
      type: 'object',
      required: ['renamedCount'],
      properties: {
        renamedCount: { type: 'integer' }
      }
    });
  });
});

it('round-trips bilingual field copy without changing execution keys or option values', () => {
  const value: ValueSchema = {
    type: 'string',
    enum: [{ kind: 'string', string: 'team' }],
    properties: [],
    required: [],
    presentation: {
      label: { zh: '范围', en: 'Audience' },
      help: { zh: '选择范围', en: 'Choose audience' },
      placeholder: { zh: '请选择', en: 'Select' },
      options: [{ value: 'team', label: { zh: '团队', en: 'Team' } }]
    }
  };
  expect(canonicalValueSchema(flowgramValueSchema(value))).toEqual(value);
});
