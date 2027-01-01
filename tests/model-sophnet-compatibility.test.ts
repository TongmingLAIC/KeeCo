import { describe, expect, it } from 'vitest';
import { applyProviderRequestCompatibility } from '../packages/model-adapters/src/providers/compatibility.js';
const binding = {
  baseUrl: 'https://www.sophnet.com/api/open-apis/v1',
  protocol: 'openai.chat',
  model: 'claude-opus-4-6'
};
const body = {
  model: 'alias',
  stream: true,
  max_tokens: 1234,
  temperature: 0.6,
  vendor: { preserve: true },
  messages: [
    { role: 'user', content: 'Look up both values' },
    {
      role: 'assistant',
      content: 'Reading',
      tool_calls: [
        { id: 'call_one', type: 'function', function: { name: 'lookup', arguments: '{"step":1}' } },
        { id: 'call_two', type: 'function', function: { name: 'lookup', arguments: '{"step":2}' } }
      ]
    },
    { role: 'tool', tool_call_id: 'call_two', content: 'result two' },
    { role: 'tool', tool_call_id: 'call_one', content: [{ type: 'text', text: 'result one' }] }
  ]
};
describe('Sophnet Claude tool history compatibility', () => {
  it('preserves parameters, mixed text, parallel identities and out-of-order results without mutating caller input', () => {
    const before = structuredClone(body);
    const result = applyProviderRequestCompatibility(binding, body);
    expect(body).toEqual(before);
    expect(result).toEqual({
      ...body,
      messages: [
        body.messages[0],
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Reading' },
            { type: 'tool_use', id: 'call_one', name: 'lookup', input: { step: 1 } },
            { type: 'tool_use', id: 'call_two', name: 'lookup', input: { step: 2 } }
          ]
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_two', content: 'result two' }]
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_one',
              content: [{ type: 'text', text: 'result one' }]
            }
          ]
        }
      ]
    });
  });
  it('is restricted to the verified supplier, endpoint, protocol and model', () => {
    for (const changed of [
      { baseUrl: 'https://evil.sophnet.com/v1' },
      { baseUrl: 'https://www.sophnet.com.evil.test/api/open-apis/v1' },
      { baseUrl: 'http://www.sophnet.com/api/open-apis/v1' },
      { baseUrl: 'https://api.sophnet.com/other' },
      { baseUrl: 'https://api.sophnet.com:444/v1' },
      { protocol: 'anthropic.messages' },
      { model: 'Kimi-K2.7-Code' },
      { model: 'claude-unverified' }
    ])
      expect(applyProviderRequestCompatibility({ ...binding, ...changed }, body)).toBe(body);
    expect(
      applyProviderRequestCompatibility(
        { ...binding, baseUrl: 'https://api.sophnet.com/v1/' },
        body
      )
    ).not.toBe(body);
  });
  it('keeps already encoded blocks and supports empty assistant content', () => {
    const b = {
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'one', type: 'function', function: { name: 'lookup', arguments: '{}' } }
          ]
        }
      ]
    };
    const once = applyProviderRequestCompatibility(binding, b);
    expect(applyProviderRequestCompatibility(binding, once)).toEqual(once);
    expect(once.messages).toEqual([
      { role: 'assistant', content: [{ type: 'tool_use', id: 'one', name: 'lookup', input: {} }] }
    ]);
  });
  it('rejects malformed history instead of dropping tools or inventing arguments', () => {
    for (const args of ['bad', 'null', '[]', '"text"'])
      expect(() =>
        applyProviderRequestCompatibility(binding, {
          messages: [
            {
              role: 'assistant',
              tool_calls: [
                { id: 'one', type: 'function', function: { name: 'lookup', arguments: args } }
              ]
            }
          ]
        })
      ).toThrow('无效的函数工具历史');
    expect(() =>
      applyProviderRequestCompatibility(binding, {
        messages: [{ role: 'tool', content: 'lost id' }]
      })
    ).toThrow('无效的函数工具结果');
  });
});
