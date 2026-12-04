import { expect, it } from 'vitest';
import { versionedRelayBase } from '../packages/agent-runtime/src/execution/model-relay-base.js';

it('adds /v1 only when the relay base has no version', () => {
  expect(versionedRelayBase('https://api.openai.com')).toBe('https://api.openai.com/v1');
  expect(versionedRelayBase('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1');
  expect(versionedRelayBase('https://generativelanguage.googleapis.com/v1beta1')).toBe(
    'https://generativelanguage.googleapis.com/v1beta1'
  );
});
