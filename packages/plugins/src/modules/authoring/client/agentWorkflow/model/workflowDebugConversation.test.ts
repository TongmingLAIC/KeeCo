import { describe, expect, it } from 'vitest';
import type { ValueSchema } from '@keeco/contracts/graph-definition';
import {
  buildWorkflowDebugConversationPayload,
  resolveWorkflowDebugConversationContract,
  workflowDebugConversationAnswer
} from './workflowDebugConversation';

const STRING_SCHEMA: ValueSchema = {
  type: 'string',
  enum: [],
  properties: [],
  required: []
};

const HISTORY_SCHEMA: ValueSchema = {
  type: 'array',
  enum: [],
  properties: [],
  required: [],
  items: {
    type: 'object',
    enum: [],
    properties: [
      { name: 'role', schema: STRING_SCHEMA },
      { name: 'content', schema: STRING_SCHEMA }
    ],
    required: ['role', 'content']
  }
};

describe('workflowDebugConversation', () => {
  it('maps a prompt and declared history without discarding other form values', () => {
    const schema: ValueSchema = {
      type: 'object',
      enum: [],
      properties: [
        { name: 'question', schema: STRING_SCHEMA },
        { name: 'language', schema: STRING_SCHEMA },
        { name: 'history', schema: HISTORY_SCHEMA }
      ],
      required: ['question']
    };
    const contract = resolveWorkflowDebugConversationContract(schema);

    expect(contract).toBeTruthy();
    expect(
      buildWorkflowDebugConversationPayload(
        contract!,
        { question: '', language: 'zh-CN' },
        '  总结本周进展  ',
        [
          { role: 'user', content: '上一问' },
          { role: 'agent', content: '上一答' }
        ]
      )
    ).toEqual({
      question: '总结本周进展',
      language: 'zh-CN',
      history: [
        { role: 'user', content: '上一问' },
        { role: 'assistant', content: '上一答' }
      ]
    });
  });

  it('does not enable conversation mode for event-only schemas', () => {
    expect(
      resolveWorkflowDebugConversationContract({
        type: 'object',
        enum: [],
        properties: [{ name: 'orderId', schema: STRING_SCHEMA }],
        required: ['orderId']
      })
    ).toBeUndefined();
  });

  it('extracts the final conversational text without exposing the raw payload', () => {
    expect(
      workflowDebugConversationAnswer([
        {
          nodeId: 'end',
          nodeKind: 'End',
          payload: {
            response: {
              text: '这是最终回复',
              tool_calls: [{ id: 'call-1', name: 'search', arguments: '{}' }]
            }
          }
        }
      ])
    ).toBe('这是最终回复');
  });

  it('prefers an explicit Output answer over an earlier End payload', () => {
    expect(
      workflowDebugConversationAnswer([
        {
          nodeId: 'end',
          nodeKind: 'End',
          payload: '我想去哪旅游'
        },
        {
          nodeId: 'output',
          nodeKind: 'Output',
          payload: {
            result: {
              answer: '可以根据季节、预算和出行天数推荐目的地。'
            }
          }
        }
      ])
    ).toBe('可以根据季节、预算和出行天数推荐目的地。');
  });

  it('falls back to End text when the workflow has no conversational Output', () => {
    expect(
      workflowDebugConversationAnswer([
        {
          nodeId: 'output',
          nodeKind: 'Output',
          payload: { result: { count: 3 } }
        },
        {
          nodeId: 'end',
          nodeKind: 'End',
          payload: '兼容旧工作流的结束结果'
        }
      ])
    ).toBe('兼容旧工作流的结束结果');
  });
});
