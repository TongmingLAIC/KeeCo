import { expect, it } from 'vitest';
import { sessionReturnPath } from './sessionReturnPath';

it.each([
  '/',
  '/?homeDevice=phone',
  '/projects',
  '/projects?project=0192abba-0000-7000-8000-000000000010',
  '/automations/task-id',
  '/automations?tab=runs'
])('retains the originating task or session list %s', (path) =>
  expect(sessionReturnPath(path)).toBe(path)
);
it.each([
  undefined,
  '//example.com',
  'https://example.com',
  '/settings',
  '/projects/../settings',
  '/projects?project=invalid',
  '/projects?project=0192abba-0000-7000-8000-000000000010&compose=1',
  '/automations/../settings',
  '/automations\\evil'
])('rejects an unrelated or unsafe return destination %s', (path) =>
  expect(sessionReturnPath(path)).toBeUndefined()
);
