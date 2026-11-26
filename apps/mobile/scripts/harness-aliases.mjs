import { resolve } from 'node:path';

/** Closed runtime services; Node package loaders and Node platform defaults stay outside. */
export function harnessAliases(repoRoot) {
  const aliases = {
    '@keeco/cordis-plugin-include/portable': resolve(
      repoRoot,
      'packages/cordis-plugin-include/src/portable/index.ts'
    ),
    '@keeco/automation/creator': resolve(repoRoot, 'packages/automation/src/creator.ts'),
    '@keeco/contracts/mobile-capability': resolve(
      repoRoot,
      'packages/contracts/src/mobile-capability.ts'
    ),
    '@keeco/plugins/directory/capabilities': resolve(
      repoRoot,
      'packages/plugins/src/modules/directory/capabilities.ts'
    ),
    '@keeco/plugins/knowledge/capabilities': resolve(
      repoRoot,
      'packages/plugins/src/modules/knowledge/capabilities.ts'
    ),
    '@keeco/plugins/work-management': resolve(
      repoRoot,
      'packages/plugins/src/modules/work-management/specs.ts'
    ),
    '@keeco/plugin-permissions': resolve(repoRoot, 'packages/plugin-permissions/src/index.ts'),
    '@keeco/harness': resolve(repoRoot, 'packages/harness/src/core.ts'),
    '@keeco/harness/bundle-patch': resolve(repoRoot, 'packages/harness/src/bundle-patch.ts'),
    '@keeco/harness/core': resolve(repoRoot, 'packages/harness/src/core.ts'),
    '@keeco/harness/platform-portable': resolve(
      repoRoot,
      'packages/harness/src/runtime/platform-portable.ts'
    ),
    '@keeco/execution-plane/harness-portable': resolve(
      repoRoot,
      'packages/execution-plane/src/harness-portable.ts'
    ),
    '@keeco/plugin-platform/harness-portable': resolve(
      repoRoot,
      'packages/plugin-platform/src/harness-portable.ts'
    ),
    '@keeco/agent-context': resolve(repoRoot, 'packages/agent-context/src/index.ts'),
    '@keeco/config/context-schema': resolve(repoRoot, 'packages/config/src/context-schema.ts'),
    '@keeco/harness/portable': resolve(repoRoot, 'packages/harness/src/portable.ts'),
    '@keeco/cordis-plugin-loader/config-data': resolve(
      repoRoot,
      'packages/cordis-plugin-loader/src/config-data.ts'
    ),
    '@keeco/cordis-plugin-loader/portable': resolve(
      repoRoot,
      'packages/cordis-plugin-loader/src/core.ts'
    ),
    '@keeco/agent-context/working-set': resolve(
      repoRoot,
      'packages/agent-context/src/working-set.ts'
    )
  };
  for (const name of [
    'agent',
    'agent-loop',
    'session',
    'models',
    'tools',
    'types',
    'context',
    'scope',
    'decision'
  ])
    aliases[`@keeco/harness/runtime/${name}`] = resolve(
      repoRoot,
      `packages/harness/src/runtime/${name}.ts`
    );
  return aliases;
}
