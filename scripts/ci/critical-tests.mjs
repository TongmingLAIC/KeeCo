import assert from 'node:assert/strict';
import deferred from './deferred-backend-tests.json' with { type: 'json' };
import { clientBackendFiles } from './impact.mjs';
import { root } from './common.mjs';

// Splitting the host-heavy authority matrix must retain every existing case.
export const permissionMatrixMinimums = {
  'tests/application-permission-dependencies.sqlite.test.ts': 12,
  'tests/application-permission-history-identity.sqlite.test.ts': 14,
  'tests/application-permission-history-authorization.sqlite.test.ts': 9,
  'tests/application-permission-history-sources.sqlite.test.ts': 9,
  'tests/application-permission-history-data.sqlite.test.ts': 10,
  'tests/application-permission-maintenance-authority.sqlite.test.ts': 14,
  'tests/application-permission-maintenance-data.sqlite.test.ts': 8,
  'tests/application-permission-repreparation.sqlite.test.ts': 7
};

// Independent schemas let the process-crash matrix run across unit shards.
export const nativeRecoveryMinimums = {
  'tests/native-process-recovery.pg.test.ts': 19,
  'tests/native-process-model-recovery.pg.test.ts': 23,
  'tests/native-process-tool-recovery.pg.test.ts': 23,
  'tests/native-process-continuation-recovery.pg.test.ts': 27
};

// Host-owned Office authorization stays in system CI across all document formats.
export const officePermissionMinimums = {
  'tests/app-store-office-selected-native.local.test.ts': 9,
  'tests/app-store-office-selected-word-native.local.test.ts': 6,
  'tests/app-store-office-selected-spreadsheet-native.local.test.ts': 9,
  'tests/app-store-office-selected-presentation-pdf-native.local.test.ts': 10
};

export const projectWorkspaceMinimums = {
  'tests/project-workspace.pg.test.ts': 1,
  'tests/project-workspace-git.pg.test.ts': 1,
  'tests/project-workspace-recovery.pg.test.ts': 1
};

// These contracts must execute in the full Linux CI, even when local tests opt out.
export const criticalBackendFiles = [
  'tests/api-auth.test.ts',
  'tests/api-authz.test.ts',
  'tests/tenant-isolation-regression.test.ts',
  'tests/identity-migration.test.ts',
  'tests/uuid-v7-numeric-migration.pg.test.ts',
  'tests/migration/migration-ledger.test.ts',
  'tests/storage.integration.test.ts',
  'tests/resource-read-recovery-isolated.pg.test.ts',
  'tests/sandbox-execution.test.ts',
  'tests/local-model-media.test.ts',
  'tests/local-meeting-connected-model.test.ts',
  'tests/native-code-sandbox.test.ts',
  'tests/coding-real-model-acceptance.test.ts',
  'tests/session-title-local.test.ts',
  'tests/projects-execution-permissions.local.test.ts',
  'tests/api-skill-hub-local.pg.test.ts',
  'tests/api-skill-hub.test.ts',
  'tests/repository-worker.pg.test.ts',
  'tests/container-delivery.test.ts',
  'tests/coding-skills-harness.test.ts',
  'tests/boundaries-api-coverage.test.ts',
  'tests/whiteboard-material-boundaries.test.ts',
  'tests/native-git-workbench.test.ts',
  'tests/local-office-harness.test.ts',
  'tests/appweave-installation.test.ts',
  'tests/project-repositories.pg.test.ts',
  'tests/published-api.pg.test.ts',
  'tests/published-worker-cli.pg.test.ts',
  'tests/local-snapshot-sandbox.test.ts',
  'tests/project-npm-sandbox.test.ts',
  'tests/interaction/browser-provider.test.ts',
  ...Object.keys(permissionMatrixMinimums),
  ...Object.keys(nativeRecoveryMinimums),
  ...Object.keys(officePermissionMinimums),
  ...Object.keys(projectWorkspaceMinimums)
];

export const criticalClientFiles = [
  'src/client/shared/auth/rbac.test.ts',
  'src/client/shared/api/tenantScope.test.ts',
  'src/client/shared/api/credentialAudience.test.ts'
];

// Exact exceptions for scenarios outside the full Linux CI's supplied resources.
// All other assertions in these files must execute, including offline npm and Chromium.
const permittedSkips = {
  'tests/appweave-installation.test.ts': [
    'exposes one selectable desktop Bundle, fences stopped sessions and retains intent across restart'
  ],
  // Linux must execute the no-isolation refusal; these positive paths need macOS Seatbelt.
  'tests/sandbox-execution.test.ts': [
    'untrusted cancel kills the isolated tree and reports containment',
    'executes the sealed tool in the real sandbox lane with no host fallback',
    "seals the lane's registered tools when the submission carries none (session debug surface)",
    'holds the sealed lane tool for approval before any sandbox execution (T8)'
  ],
  'tests/interaction/browser-provider.test.ts': [
    'WP05 Playwright provider (real browser) uses the pinned full headless browser on macOS so background password fields do not claim system keyboard input'
  ],
  'tests/project-npm-sandbox.test.ts': [
    'compiles a real TypeScript project from a verified public archive in a networkless container'
  ]
};

const criticalCaseMinimums = {
  ...permissionMatrixMinimums,
  ...nativeRecoveryMinimums,
  ...officePermissionMinimums,
  ...projectWorkspaceMinimums,
  // Twelve original cases plus the Linux refusal: four require Seatbelt.
  'tests/sandbox-execution.test.ts': 9,
  'tests/native-code-sandbox.test.ts': 4,
  'tests/coding-real-model-acceptance.test.ts': 14,
  'tests/session-title-local.test.ts': 6,
  'tests/projects-execution-permissions.local.test.ts': 2,
  'tests/repository-worker.pg.test.ts': 4,
  'tests/container-delivery.test.ts': 13,
  'tests/boundaries-api-coverage.test.ts': 39
};

export function criticalFiles(suite) {
  if (suite.group === 'sqlite' || suite.group?.startsWith('scanner-')) return suite.files;
  const required = suite.group === 'client' ? criticalClientFiles : criticalBackendFiles;
  return suite.files.filter((file) => required.includes(file));
}

export function validateCriticalPlan(plan) {
  if (plan.scope === 'docs' || plan.scope === 'plugins') return;
  const reduced = plan.scope === 'client' || plan.scope === 'client-docs';
  const selected = reduced ? new Set(clientBackendFiles(root)) : null;
  for (const [files, matches] of [
    [
      criticalBackendFiles.filter((file) => !selected || selected.has(file)),
      (suite) => suite.group?.startsWith('backend-')
    ],
    [criticalClientFiles, (suite) => suite.group === 'client']
  ]) {
    const assigned = Object.values(plan.suites)
      .filter(matches)
      .flatMap((suite) => suite.files);
    for (const file of files)
      assert.equal(
        assigned.filter((path) => path === file).length,
        1,
        `Critical test missing or duplicated: ${file}`
      );
  }
}

export function validateCriticalResult(report, suite) {
  for (const path of criticalFiles(suite)) {
    const file = report.result.files.find((entry) => entry.path === path);
    const baseline = deferred[path] ?? [];
    const deferredCount = new Set(file?.skipped?.filter((name) => baseline.includes(name))).size;
    assert(
      file && (file.passed > 0 || (deferredCount > 0 && deferredCount === baseline.length)),
      `Critical test did not execute: ${path}`
    );
    const minimum = criticalCaseMinimums[path];
    if (minimum)
      assert(
        file.passed + deferredCount >= minimum,
        `Critical cases missing: ${path}: ${file.passed}/${minimum}`
      );
    assert(Array.isArray(file.skipped), `Missing skipped assertions: ${path}`);
    const allowed = permittedSkips[path] || [];
    const used = new Set();
    for (const name of file.skipped) {
      const exception = baseline.includes(name)
        ? name
        : allowed.find((suffix) => name === suffix || name.endsWith(` ${suffix}`));
      assert(exception && !used.has(exception), `Critical assertion skipped: ${path}: ${name}`);
      used.add(exception);
    }
  }
}
