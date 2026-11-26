import { expect, it } from 'vitest';
import { assertValidVersion } from '../packages/plugin-platform/src/types.js';

it('admits an explicit prerelease with build metadata', () => {
  expect(() => assertValidVersion('1.2.3-rc.1+build.42')).not.toThrow();
});

it.each(['01.2.3', '1.2.3-rc.01', 'latest', 'v1.2.3'])(
  'refuses ambiguous plugin versions (%s)',
  (version) => {
    expect(() => assertValidVersion(version)).toThrow('version must be an explicit semver');
  }
);
