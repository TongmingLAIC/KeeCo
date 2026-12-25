import { describe, expect, it } from 'vitest';
import {
  AgentRunService,
  compileModelParameters,
  parameterProfileDigest,
  parameterProfileOf,
  resolveModelParameters,
  type ModelParameterProfile
} from '@keeco/agent-runtime';
import { sessionParameterDefaults } from '@keeco/contracts/omniroute/model-parameters';
import { lowestEffort } from '@keeco/model-adapters';
import { reasoningProfile } from './fixtures/model-parameters.js';

const compile = (profile: ModelParameterProfile = reasoningProfile, extra = {}) =>
  compileModelParameters({
    protocol: 'openai.chat',
    profile,
    headers: { Authorization: 'secret', 'x-model-tier': 'old' },
    url: 'https://model.example/v1/chat/completions?existing=yes',
    body: { model: 'sealed', messages: [{ role: 'user', content: 'preserved' }], tools: [] },
    ...extra
  });

describe('model parameter compiler', () => {
  it('applies defaults and explicit selections after serialization without mutating source objects', () => {
    const profile = structuredClone(reasoningProfile);
    const original = structuredClone(profile);
    const result = compile(profile);
    expect(result.body).toEqual({
      model: 'sealed',
      messages: [{ role: 'user', content: 'preserved' }],
      tools: [],
      reasoning_effort: 'medium'
    });
    expect(result.headers).toEqual({ Authorization: 'secret', 'X-Model-Tier': 'standard' });
    expect(new URL(result.url).searchParams.get('existing')).toBe('yes');
    expect(new URL(result.url).searchParams.get('service_tier')).toBe('default');
    expect(
      compile(profile, { selections: { 'reasoning.effort': 'high' } }).body.reasoning_effort
    ).toBe('high');
    expect(profile).toEqual(original);
  });

  it.each([
    'required',
    { type: 'function', function: { name: 'tool' } },
    { type: 'tool', name: 'tool' }
  ])('applies compatibility only after effective values for forced choice %j', (tool_choice) => {
    expect(compile(reasoningProfile, { body: { model: 'sealed', tool_choice } }).body).toEqual({
      model: 'sealed',
      tool_choice,
      enable_thinking: false
    });
  });

  it('does not treat auto choice as a forced tool call', () => {
    expect(
      compile(reasoningProfile, { body: { tool_choice: { type: 'auto' } } }).body.reasoning_effort
    ).toBe('medium');
  });

  it.each([
    ['openai.responses', 'reasoning.effort', { reasoning: { effort: 'high' } }],
    ['anthropic.messages', 'output_config.effort', { output_config: { effort: 'high' } }],
    [
      'gemini.generate_content',
      'generationConfig.thinkingConfig.thinkingLevel',
      { generationConfig: { thinkingConfig: { thinkingLevel: 'high' } } }
    ],
    ['ark.chat', 'thinking.type', { thinking: { type: 'high' } }]
  ])('compiles the %s native shape', (protocol, path, expected) => {
    const profile = structuredClone(reasoningProfile);
    profile.controls[0]!.bindings = [{ target: 'body', path: path as string }];
    delete profile.compatibilityRules;
    expect(
      compile(profile, { protocol, body: {}, selections: { 'reasoning.effort': 'high' } }).body
    ).toEqual(expected);
  });

  it('supports bounded integers and toggle mappings for Gemini', () => {
    const profile: ModelParameterProfile = {
      revision: 'gemini',
      controls: [
        {
          id: 'thinking.budget',
          label: 'Budget',
          widget: 'integer',
          minimum: 0,
          maximum: 8192,
          default: 4096,
          bindings: [{ target: 'body', path: 'generationConfig.thinkingConfig.thinkingBudget' }]
        },
        {
          id: 'thinking.enabled',
          label: 'Thoughts',
          widget: 'toggle',
          default: true,
          bindings: [{ target: 'body', path: 'generationConfig.thinkingConfig.includeThoughts' }]
        }
      ]
    };
    expect(
      compile(profile, {
        protocol: 'gemini.generate_content',
        body: {},
        selections: { 'thinking.budget': 8192, 'thinking.enabled': false }
      }).body
    ).toEqual({
      generationConfig: { thinkingConfig: { thinkingBudget: 8192, includeThoughts: false } }
    });
    for (const value of [-1, 8193, 0.5, '4096'])
      expect(() => resolveModelParameters(profile, { 'thinking.budget': value })).toThrow(
        'model_parameters_invalid'
      );
  });

  it.each([
    ['body', 'model'],
    ['body', 'messages'],
    ['body', 'tools'],
    ['body', '__proto__.polluted'],
    ['header', 'Authorization'],
    ['header', 'X-Api-Key'],
    ['header', 'Content-Length'],
    ['header', 'Host'],
    ['header', 'Transfer-Encoding'],
    ['header', 'Cookie'],
    ['header', 'X-Forwarded-Host'],
    ['query', 'api_token'],
    ['query', 'key'],
    ['query', 'credential'],
    ['query', 'x=1&key'],
    ['query', 'service_tier\r\nHost']
  ])('rejects unsafe destination %s/%s even if the control is unselected', (target, path) => {
    const profile = structuredClone(reasoningProfile);
    profile.controls[0]!.bindings = [{ target: target as 'body' | 'header' | 'query', path }];
    expect(() => parameterProfileOf('openai.chat', { parameterProfile: profile })).toThrow(
      'model_parameters_invalid'
    );
  });

  it('refuses missing profiles, unknown controls, revision drift, unmapped values and header injection', () => {
    expect(() => resolveModelParameters(null, { 'reasoning.effort': 'high' })).toThrow(
      'model_parameters_invalid'
    );
    expect(() => resolveModelParameters(reasoningProfile, { 'unknown.control': true })).toThrow(
      'model_parameters_invalid'
    );
    expect(() => resolveModelParameters(reasoningProfile, {}, 'older')).toThrow(
      'model_parameter_profile_drift'
    );
    expect(() => resolveModelParameters(null, {}, 'profile-1')).toThrow(
      'model_parameter_profile_drift'
    );
    const profile = structuredClone(reasoningProfile);
    profile.controls[0]!.bindings[1]!.values = { medium: 'standard' };
    expect(() => resolveModelParameters(profile, { 'reasoning.effort': 'high' })).toThrow(
      'model_parameters_invalid'
    );
    profile.controls[0]!.bindings[1]!.values = { medium: 'value\r\nHost: attacker' };
    expect(() => compile(profile)).toThrow('model_parameters_invalid');
  });

  it('validates shape, bounds, uniqueness and compatibility destinations', () => {
    for (const profile of [
      { ...reasoningProfile, script: 'anything' },
      { ...reasoningProfile, controls: Array(33).fill(reasoningProfile.controls[0]) },
      {
        ...reasoningProfile,
        controls: [reasoningProfile.controls[0], reasoningProfile.controls[0]]
      },
      {
        ...reasoningProfile,
        compatibilityRules: [
          {
            when: 'forced_tool_choice',
            actions: [{ target: 'header', path: 'Authorization', value: 'x' }]
          }
        ]
      }
    ])
      expect(() => parameterProfileOf('openai.chat', { parameterProfile: profile })).toThrow(
        'model_parameters_invalid'
      );
  });

  it('pins profile content independently of revision and JSONB key order; canonicalizes request selections', () => {
    const profile = structuredClone(reasoningProfile);
    const digest = parameterProfileDigest(profile);
    profile.controls[0]!.bindings[1]!.values = { high: 'premium', medium: 'standard' };
    expect(parameterProfileDigest(profile)).toBe(digest);
    profile.controls[0]!.default = 'high';
    expect(parameterProfileDigest(profile)).not.toBe(digest);
    const input = { idempotencyKey: 'parameter-idempotency', prompt: 'same' };
    expect(
      AgentRunService.digest({
        ...input,
        modelParameters: { 'reasoning.effort': 'high', 'thinking.enabled': true }
      })
    ).toBe(
      AgentRunService.digest({
        ...input,
        modelParameters: { 'thinking.enabled': true, 'reasoning.effort': 'high' }
      })
    );
    expect(AgentRunService.digest({ ...input, modelParameters: {} })).not.toBe(
      AgentRunService.digest(input)
    );
  });
});

it('chooses an effort only where the service offers one and states no default', () => {
  const profile = (values: string[], preset?: string) =>
    ({
      controls: [
        {
          id: 'reasoning.effort',
          widget: 'select',
          options: values.map((value) => ({ value, label: value })),
          ...(preset ? { default: preset } : {}),
          bindings: []
        }
      ]
    }) as unknown as ModelParameterProfile;
  const glm = profile(['low', 'high', 'max']);
  expect(sessionParameterDefaults(glm)).toEqual({ 'reasoning.effort': 'high' });
  expect(sessionParameterDefaults(profile(['low', 'medium', 'high']))).toEqual({
    'reasoning.effort': 'medium'
  });
  expect(sessionParameterDefaults(profile(['low', 'high'], 'low'))).toEqual({});
  expect(sessionParameterDefaults(null)).toEqual({});
  expect(lowestEffort(glm, { 'reasoning.effort': 'high' })).toEqual({ 'reasoning.effort': 'low' });
  expect(lowestEffort(null, {})).toEqual({});
});
