import { expect, it } from 'vitest';
import {
  geminiBase,
  versionedBase
} from '../packages/model-adapters/src/providers/endpoint-base.js';

const origin = 'https://provider.example.test';

it('retains an explicit numbered preview version without appending a second one', () => {
  expect(versionedBase(`${origin}/api/v1beta1/`)).toBe(`${origin}/api/v1beta1`);
  expect(geminiBase(`${origin}/v1alpha2`)).toBe(`${origin}/v1alpha2`);
  expect(geminiBase(`${origin}/v1`)).toBe(`${origin}/v1beta`);
  expect(versionedBase(`${origin}/api`)).toBe(`${origin}/api/v1`);
});
