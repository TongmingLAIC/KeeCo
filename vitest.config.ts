import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// CI passes exclusions relative to the Vitest project root. Ordinary runs discover all tests.
const systemExclusions: string[] = JSON.parse(process.env.KEECO_CI_PLUGIN_TEST_EXCLUDES ?? '[]');
// Dedicated SQLite/scanner jobs own these files in CI; local runs keep every test.
const dedicatedExclusions: string[] = JSON.parse(
  process.env.KEECO_CI_DEDICATED_TEST_EXCLUDES ?? '[]'
);
const setupFiles = ['tests/helpers/office-node-platform.ts'];
if (process.env.KEECO_CI_DEFER_BASELINE === '1') setupFiles.push('scripts/ci/skip-baseline.mjs');
const ciHookTimeout = Number(process.env.KEECO_CI_HOOK_TIMEOUT);
// Vitest 5 does not propagate top-level/CLI hookTimeout overrides into projects
// that declare their own hookTimeout, so CI passes the override explicitly.
const resolvedHookTimeout = (fallback: number) =>
  Number.isFinite(ciHookTimeout) && ciHookTimeout > 0 ? ciHookTimeout : fallback;

const resolve = {
  // Cross-layer contract tests reuse pure browser helpers without starting a browser.
  alias: [
    {
      find: /^@keeco\/components\/(.+)$/,
      replacement: `${fileURLToPath(new URL('./src/client/components/', import.meta.url))}$1`
    },
    {
      find: /^@keeco\/shared\/(.+)$/,
      replacement: `${fileURLToPath(new URL('./src/client/shared/', import.meta.url))}$1`
    }
  ]
};

// Files that boot a full personal-local host (startPersonalLocal), a real
// Playwright/Electron browser, or a Vite client build. They serialize on
// machine resources rather than shared state: everything else in tests/ is
// self-isolated (private PG schema via boundedTestDatabase/accountWorld,
// mkdtemp roots, listen(0) ports) and safe to run in parallel.
// Append by name when a new full-stack suite lands; do NOT widen to globs.
const SERIAL_FILES = [
  'tests/interaction/optional-integrations.test.ts',
  'tests/feishu-permissions-browser.test.ts',
  'tests/session-plan-execution.test.ts',
  'tests/conditional-finish-execution.test.ts',
  'tests/resident-agent-host.test.ts',
  'tests/resident-attention.test.ts',
  'tests/automation-execution.pg.test.ts',
  // Full application fixtures share a bounded host-boot lane.
  'tests/core-memory.pg.test.ts',
  'tests/tenant-isolation-regression.test.ts',
  'tests/api-workflows.test.ts',
  'tests/account-identity.pg.test.ts',
  'tests/account-resource-authority.pg.test.ts',
  'tests/cordis-business-acceptance.pg.test.ts',
  'tests/api-metering-wiring.test.ts',
  'tests/api-runs-scope.test.ts',
  'tests/production-execution-wiring.test.ts',
  'tests/api-auth.test.ts',
  'tests/api-authz.test.ts',
  'tests/meeting-research-worker.pg.test.ts',
  'tests/model-tools-web-worker.pg.test.ts',
  'tests/knowledge-subscription-plugin.test.ts',
  'tests/api-batch30-residual-contracts.test.ts',
  'tests/identity-account-purge.test.ts',
  'tests/video-gateway-api.pg.test.ts',
  'tests/storage.integration.test.ts',
  'tests/api-agent-candidate-evidence.test.ts',
  'tests/api-notifications.test.ts',
  'tests/api-tags-app.test.ts',
  'tests/api-knowledge.test.ts',
  'tests/api-asr.test.ts',
  'tests/api-workflow-production.test.ts',
  'tests/api-agent-candidate-configuration.test.ts',
  'tests/api-agent-lifecycle.test.ts',
  'tests/api-agent-platform.test.ts',
  'tests/api-agent-construction.test.ts',
  'tests/api-tenants-ops.test.ts',
  'tests/o04-published-agent-execution.test.ts',
  'tests/api-skill-app.test.ts',
  'tests/repository-clone-process-recovery.test.ts',
  'tests/api-batch31.test.ts',
  'tests/api-identity-governance-app.test.ts',

  // Real Docker workspaces and CLI hosts contend on the shared build and container runtime.
  'tests/project-repositories.pg.test.ts',
  'tests/project-workspace.pg.test.ts',
  'tests/project-workspace-git.pg.test.ts',
  'tests/project-workspace-recovery.pg.test.ts',
  'tests/repository-clone-server.pg.test.ts',
  'tests/repository-worker.pg.test.ts',
  'tests/published-worker-cli.pg.test.ts',
  'tests/published-api.pg.test.ts',
  // Full API composition imports each account's shipped plugin assets before use.
  'tests/api-artifacts.test.ts',
  'tests/api-channel-binding.test.ts',
  'tests/api-mcp-admin.test.ts',
  'tests/web-plugin-first-use.pg.test.ts',
  'tests/document-host-membership.pg.test.ts',
  'tests/connections-legacy-migration-api.pg.test.ts',
  'tests/interaction/node-device-block-linkage.pg.test.ts',
  'tests/model-selection-execution.pg.test.ts',
  // startPersonalLocal hosts
  'tests/appweave-installation.test.ts',
  'tests/automation-project-writes.test.ts',
  'tests/account-device-connection.pg.test.ts',
  'tests/agenda-application-declarations.test.ts',
  'tests/app-store-memory-maintenance-root.sqlite.test.ts',
  'tests/app-store-office-maintenance-root.sqlite.test.ts',
  'tests/app-store-usage-navigation.sqlite.test.ts',
  'tests/application-permission-dependencies.sqlite.test.ts',
  'tests/application-permission-history-identity.sqlite.test.ts',
  'tests/application-permission-history-authorization.sqlite.test.ts',
  'tests/application-permission-history-sources.sqlite.test.ts',
  'tests/application-permission-history-data.sqlite.test.ts',
  'tests/application-permission-maintenance-authority.sqlite.test.ts',
  'tests/application-permission-maintenance-data.sqlite.test.ts',
  'tests/application-permission-repreparation.sqlite.test.ts',
  'tests/coding-skills-harness.test.ts',
  'tests/creator-connected-model.test.ts',
  'tests/local-authoring-plugin-lifecycle.test.ts',
  'tests/data-plugin-chat.test.ts',
  'tests/documents-native-declarations.test.ts',
  'tests/documents-native-model-consumption.test.ts',
  'tests/document-collaboration.sqlite.test.ts',
  'tests/files-application-declarations.test.ts',
  'tests/files-native-input-fence.test.ts',
  'tests/files-native-model-dispatch.test.ts',
  'tests/files-native-media-policy.test.ts',
  'tests/meeting-audio-boundaries.test.ts',
  'tests/meeting-skills-harness.test.ts',
  'tests/meeting-native-declarations.test.ts',
  'tests/meeting-model-context.test.ts',
  'tests/meeting-quality-acceptance.test.ts',
  'tests/meeting-research-native.test.ts',
  'tests/native-git-workbench.test.ts',
  'tests/notifications-application-declarations.test.ts',
  'tests/personal-disk-policy-wiring.test.ts',
  'tests/peer-connectivity-cloud.pg.test.ts',
  'tests/peer-delegation-complete-native.test.ts',
  'tests/peer-delegation-native.test.ts',
  'tests/peer-files-native.test.ts',
  'tests/peer-files.test.ts',
  'tests/peer-relay-cloud.pg.test.ts',
  'tests/peer-run-continuation-native.test.ts',
  'tests/peer-session-upload.test.ts',
  'tests/peer-sessions-native.test.ts',
  'tests/peer-sync-native.test.ts',
  'tests/project-appearance.test.ts',
  'tests/project-environment-owner.test.ts',
  'tests/project-file-tools-tree.test.ts',
  'tests/project-git-conflict-api.test.ts',
  'tests/project-git-index-api.test.ts',
  'tests/project-session-pages.test.ts',
  'tests/project-tree-api.test.ts',
  'tests/repository-clones.test.ts',
  'tests/repository-push-host.test.ts',
  'tests/speech-model-enterprise.pg.test.ts',
  'tests/todos-application-declarations.test.ts',
  'tests/whiteboard-material-boundaries.test.ts',
  'tests/whiteboard-native-declarations.test.ts',
  'tests/whiteboard-native-model-consumption.test.ts',
  'tests/whiteboard-publication-lifecycle.test.ts',
  // local/isolated suite names that overlap the host-boot set
  'tests/**/*local*.test.ts',
  'tests/**/*isolated*.test.ts',
  'tests/**/*sandbox*.test.ts',
  'tests/**/*desktop*.test.ts',
  'tests/**/*electron*.test.ts',
  // real browser automation
  'tests/interaction/browser-application-scope.test.ts',
  'tests/office-ppt-text-browser.test.ts',
  'tests/office-sheet-table-style-browser.test.ts',
  'tests/office-toolbar-colors-browser.test.ts',
  'tests/session-task-graph-browser.test.ts',
  'tests/session-history-browser.test.ts',
  'tests/klein-workflow-graph-browser.test.ts',
  'tests/klein-driver.test.ts',
  'tests/**/*real*.test.ts',
  'tests/peer-sessions-cloud-ui.pg.test.ts',
  'tests/session-meetings.pg.test.ts',
  'tests/local-agent-plugin-mixed.test.ts',
  'tests/management-session-monitor.test.ts'
];

export default defineConfig({
  resolve,
  test: {
    // Calendar fixtures use Chinese local dates; make the timezone independent of the runner.
    env: { TZ: 'Asia/Shanghai' },
    // Private-schema integration files each migrate the full database. Bound
    // concurrent workers so the full check does not exhaust PostgreSQL locks
    // or starve the repository-wide discovery checks on high-core hosts.
    maxWorkers: process.env.KEECO_TEST_SERIAL === '1' ? 1 : 4,
    // Two lanes keep `npm test` honest about parallelism:
    // - `unit`: self-isolated files, run in parallel (the default lane).
    // - `serial`: full-host boots and browser automation, single-file.
    // KEECO_TEST_SERIAL=1 collapses everything into one serial lane for
    // bisecting flakes the old all-serial behavior would catch.
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: [
            'tests/**/*.test.ts',
            ...(process.env.KEECO_CI_PLUGIN_TEST_EXCLUDES === undefined
              ? [
                  'packages/plugins/src/modules/*/tests/**/*.test.ts',
                  'packages/plugins/src/modules/*/tests/**/*.test.tsx'
                ]
              : [])
          ],
          exclude: ['tests/e2e/**', ...SERIAL_FILES, ...systemExclusions, ...dedicatedExclusions],
          setupFiles: ['tests/helpers/office-node-platform.ts'],
          // Private PostgreSQL schema setup can outlast an assertion while migrations share disk.
          hookTimeout: resolvedHookTimeout(30_000),
          testTimeout: 15000
        }
      },
      {
        extends: true,
        test: {
          name: 'serial',
          include: SERIAL_FILES,
          exclude: ['tests/e2e/**', ...systemExclusions, ...dedicatedExclusions],
          setupFiles: [
            'tests/helpers/office-node-platform.ts',
            'tests/helpers/warm-template-setup.ts'
          ],
          // A full host can spend over 15s migrating and mounting plugins before its first request.
          testTimeout: 60_000,
          // Teardown waits for every real host and its storage handles before removing its root.
          hookTimeout: resolvedHookTimeout(60_000),
          fileParallelism: false
        }
      }
    ]
  }
});
