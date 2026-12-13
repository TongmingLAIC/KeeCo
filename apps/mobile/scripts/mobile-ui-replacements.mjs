import { resolve } from 'node:path';
import { normalizePath } from 'vite';

/**
 * Shared client modules the mobile UI builds with a lighter stand-in. A
 * stand-in keeps its original's exports, so the pages import it unchanged.
 * `capability` is the host capability the mobile host must declare absent.
 */
export const MOBILE_UI_REPLACED = [
  {
    original: 'src/client/components/advanced/CodeEditorRuntime.tsx',
    replacement: 'src/client/components/advanced/CodeEditorRuntime.plain.tsx',
    capability: 'codeEditor',
    reason: 'source files are edited as plain text on phones and tablets'
  },
  {
    original:
      'packages/plugins/src/modules/authoring/client/agentWorkflow/AgentWorkflowAuthoring.tsx',
    replacement:
      'packages/plugins/src/modules/authoring/client/agentWorkflow/AgentWorkflowAuthoring.unavailable.tsx',
    capability: 'workflowCanvas',
    reason: 'agents and workflows are authored on desktop and Web'
  }
];

/** Packages only the replaced modules load; one in the output means a stand-in was bypassed. */
export const MOBILE_UI_EXCLUDED_PACKAGES = [
  'monaco-editor',
  'monaco-yaml',
  '@monaco-editor/react',
  '@flowgram.ai'
];

/** The module ids of `moduleIds` that belong to an excluded package. */
export function excludedMobileUiModules(moduleIds) {
  return moduleIds.filter((id) =>
    MOBILE_UI_EXCLUDED_PACKAGES.some((name) => normalizePath(id).includes(`/node_modules/${name}/`))
  );
}

/** Vite plugin: applies MOBILE_UI_REPLACED and fails the build if an excluded package is bundled. */
export function mobileUiReplacements(repoRoot) {
  const replaced = new Map(
    MOBILE_UI_REPLACED.map(({ original, replacement }) => [
      normalizePath(resolve(repoRoot, original)),
      normalizePath(resolve(repoRoot, replacement))
    ])
  );
  return {
    name: 'keeco-mobile-ui-replacements',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      const replacement = resolved && replaced.get(normalizePath(resolved.id.split('?')[0]));
      return replacement ? { id: replacement } : null;
    },
    generateBundle(_options, bundle) {
      const bundled = Object.values(bundle).flatMap((output) =>
        output.type === 'chunk' ? Object.keys(output.modules) : []
      );
      const excluded = excludedMobileUiModules(bundled);
      if (excluded.length > 0)
        this.error(
          `the mobile UI must not bundle ${MOBILE_UI_EXCLUDED_PACKAGES.join(', ')}; found ${excluded.length} modules, first ${excluded[0]}`
        );
    }
  };
}
