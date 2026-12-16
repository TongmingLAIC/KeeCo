import { expect, it } from 'vitest';
import { versionedRelayBase } from '../packages/agent-runtime/src/execution/model-relay-base.js';

it('adds /v1 before chat completions when the relay base has no version', () => {
  expect(versionedRelayBase('https://api.example.com')).toBe('https://api.example.com/v1');
  expect(versionedRelayBase('https://api.example.com/')).toBe('https://api.example.com/v1');
});

it('keeps an explicit version, including a numbered preview', () => {
  expect(versionedRelayBase('https://api.example.com/v1')).toBe('https://api.example.com/v1');
  expect(versionedRelayBase('https://api.example.com/v1beta')).toBe(
    'https://api.example.com/v1beta'
  );
});
