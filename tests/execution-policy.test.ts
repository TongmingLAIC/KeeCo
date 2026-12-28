import { describe, expect, it } from 'vitest';
import { executionPolicy } from '../packages/plugins/src/composition/execution-policy.js';

const host = { home: '/Users/alice', memoryBytes: 8 * 2 ** 30 };

describe('executionPolicy home-directory guard', () => {
  it.each([
    '/Users/alice',
    '/Users/alice/',
    '/Users/alice/.',
    '/Users/alice/project/..',
    '/Users/alice/project/../..',
    '/Users/alice/../alice',
    '/Users/alicex/../alice',
    '//Users//alice//',
    '/Users',
    '/',
    'relative/path',
    '../etc'
  ])('refuses scope.root=%s that exposes the home directory or is relative', (root) => {
    const verdict = executionPolicy.decide({
      scope: { kind: 'project', root, directories: [] },
      toolchains: [],
      host
    });
    expect(verdict.kind).toBe('refuse');
  });

  it.each([
    '/Users/alice/',
    '/Users/alice/.',
    '/Users/alice/project/..',
    '/Users/alice/project/../..',
    '/Users/alice/../alice',
    '//Users//alice//',
    '/Users',
    '/',
    'relative/dir'
  ])(
    'refuses scope.directories entry %s that exposes the home directory or is relative',
    (path) => {
      const verdict = executionPolicy.decide({
        scope: {
          kind: 'project',
          root: '/Users/alice/project',
          directories: [{ path, access: 'read' }]
        },
        toolchains: [],
        host
      });
      expect(verdict.kind).toBe('refuse');
    }
  );

  it('normalizes trailing slashes on host.home and preserves sibling-prefix workspaces', () => {
    const sibling = executionPolicy.decide({
      scope: {
        kind: 'project',
        root: '/Users/alice2/app',
        directories: [{ path: '/Users/alice2/shared', access: 'read' }]
      },
      toolchains: [],
      host: { home: '/Users/alice/', memoryBytes: host.memoryBytes }
    });
    expect(sibling.kind).toBe('grant');

    const homeWithSlash = executionPolicy.decide({
      scope: { kind: 'project', root: '/Users/alice', directories: [] },
      toolchains: [],
      host: { home: '/Users/alice/', memoryBytes: host.memoryBytes }
    });
    expect(homeWithSlash.kind).toBe('refuse');
  });

  it('filters toolchains whose normalized directories expose the home directory', () => {
    const verdict = executionPolicy.decide({
      scope: { kind: 'project', root: '/Users/alice/project', directories: [] },
      toolchains: [
        { kind: 'local', directories: ['/Users/alice/'], bin: [], env: {} },
        { kind: 'go', directories: ['/Users/alice/go/..'], bin: [], env: {} },
        { kind: 'uv', directories: ['/Users/alice/.local/uv'], bin: [], env: {} }
      ],
      host
    });
    expect(verdict.kind).toBe('grant');
    if (verdict.kind === 'grant') {
      expect(verdict.grant.toolchains.map((toolchain) => toolchain.kind)).toEqual(['uv']);
    }
  });
});
