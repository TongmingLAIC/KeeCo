import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { credentialAudienceFor, setManagementCredentialActive } from './credentialAudience';
afterEach(() => {
  setManagementCredentialActive(false);
  vi.unstubAllGlobals();
});
beforeEach(() => {
  sessionStorage.clear();
});
it('never infers management from a URL without an activated Web boundary', () => {
  expect(credentialAudienceFor('/api/center/v1/users')).toBe('use');
  setManagementCredentialActive(true);
  expect(credentialAudienceFor('/api/center/v1/users')).toBe('management');
  expect(credentialAudienceFor('/api/v1/identity/roles-governance')).toBe('management');
});
it('selects management only for the explicitly scoped model service connection count', () => {
  const path = '/api/v1/model-services/connections';
  expect(credentialAudienceFor(path, 'org')).toBe('use');
  setManagementCredentialActive(true);
  expect(credentialAudienceFor(path)).toBe('use');
  expect(credentialAudienceFor(path, 'org')).toBe('management');
  expect(credentialAudienceFor(path + '/other', 'org')).toBe('use');
  expect(credentialAudienceFor('/api/self/v1/maas/model-services', 'org')).toBe('use');
});
it('keeps normal use and execution on use credentials while management is open', () => {
  setManagementCredentialActive(true);
  for (const path of [
    '/api/v1/me',
    '/api/center/v1/me',
    '/api/v1/auth/management-session',
    '/api/self/v1/models',
    '/api/v1/models/available',
    '/api/v1/skills/hub/installed',
    '/api/v1/skills/tool/call',
    '/api/v1/agents/a/runs',
    '/api/v1/sessions',
    '/api/v1/mcp/call',
    '/api/v1/mcp/execute',
    '/api/v1/account/devices',
    '/api/v1/connectors/devices/pairing/invitations'
  ])
    expect(credentialAudienceFor(path), path).toBe('use');
});
it('uses the same management credential selection in a desktop host', () => {
  setManagementCredentialActive(true);
  vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
  expect(credentialAudienceFor('/api/v1/users')).toBe('management');
});
it('does not let an older management window clear a newer selection', async () => {
  const { beginManagementCredentialSelection } = await import('./credentialAudience');
  const old = beginManagementCredentialSelection();
  const current = beginManagementCredentialSelection();
  old();
  expect(credentialAudienceFor('/api/v1/users')).toBe('management');
  current();
  expect(credentialAudienceFor('/api/v1/users')).toBe('use');
});

it('keeps the session-facing computer-use reads on use credentials while management is open', () => {
  setManagementCredentialActive(true);
  expect(credentialAudienceFor('/api/v1/interactions/computer-use/apps')).toBe('use');
  expect(credentialAudienceFor('/api/v1/interactions/computer-use/status')).toBe('use');
  expect(credentialAudienceFor('/api/v1/interactions/computer-use/enabled')).toBe('management');
  expect(credentialAudienceFor('/api/v1/interactions/computer-use')).toBe('management');
  expect(credentialAudienceFor('/api/v1/interactions/ops/status')).toBe('management');
});

it('selects management credentials for authoring settings and plugin administration', () => {
  const paths = [
    '/api/v1/enterprise-resource-grants',
    '/api/v1/enterprise-resource-grants/revoke',
    '/api/v1/workflows/authorization-mode',
    '/api/v1/mcp/approvals',
    '/api/v1/mcp/input-requests/decide',
    '/api/v1/mcp/endpoint-addresses',
    '/api/v1/imports/ecosystem',
    '/api/v1/plugin-harness/lifecycle-status',
    '/api/v1/plugin-packages',
    '/api/v1/connections/attempts',
    '/api/v1/connections/apps/example/auth-methods'
  ];
  for (const path of paths) expect(credentialAudienceFor(path)).toBe('use');
  setManagementCredentialActive(true);
  for (const path of paths) expect(credentialAudienceFor(path)).toBe('management');
  expect(credentialAudienceFor('/api/v1/agents')).toBe('use');
  expect(credentialAudienceFor('/api/v1/workflows/debug-runtime-revisions/executions')).toBe('use');
});

it('scopes enterprise workflow editing separately from the execution and decision credentials', () => {
  setManagementCredentialActive(true);
  for (const path of [
    '/api/v1/workflows',
    '/api/v1/workflows/approvers',
    '/api/v1/workflows/draft/save',
    '/api/v1/workflows/imports',
    '/api/v1/workflows/candidates',
    '/api/v1/workflows/candidates/validations',
    '/api/v1/workflows/candidates/admission-decisions',
    '/api/v1/workflows/releases',
    '/api/v1/workflows/releases/revocations',
    '/api/v1/agents/construction-runs',
    '/api/v1/agents/construction-runs/detail',
    '/api/v1/agents/candidates/plugin-resolutions',
    '/api/v1/agents/candidates/validations',
    '/api/v1/agents/releases/revocations'
  ]) {
    expect(credentialAudienceFor(path)).toBe('use');
    expect(credentialAudienceFor(path, 'enterprise')).toBe('management');
  }
  for (const path of [
    '/api/v1/workflows/debug-snapshots',
    '/api/v1/workflows/debug-runtime-revisions/executions',
    '/api/v1/agents/personal-use-activation',
    '/api/runtime/v1/human-tasks/decisions'
  ])
    expect(credentialAudienceFor(path, 'enterprise')).toBe('use');
});

it('keeps one management tab selector across a hard refresh of the same tab', async () => {
  const first = (await import('./credentialAudience')).managementRequestHeaders(
    '/api/v1/users',
    'management',
    undefined
  );
  const selector = first['X-KeeCo-Management-Tab']!;
  expect(selector).toMatch(/^[a-f0-9]{32}$/);
  expect(sessionStorage.getItem('keeco:management-tab')).toBe(selector);
  // A hard reload re-initializes the module; the stored selector must survive.
  vi.resetModules();
  const reloaded = (await import('./credentialAudience')).managementRequestHeaders(
    '/api/v1/users',
    'management',
    undefined
  );
  expect(reloaded['X-KeeCo-Management-Tab']).toBe(selector);
});
it('issues a fresh management tab selector for a tab without stored state', async () => {
  const first = (await import('./credentialAudience')).managementRequestHeaders(
    '/api/v1/auth/management-session',
    'use',
    undefined
  );
  const previous = first['X-KeeCo-Management-Tab']!;
  for (const plugin of ['tenant-console', 'platform-console']) {
    expect(
      (await import('./credentialAudience')).managementRequestHeaders(
        '/api/v1/auth/management-session/' + plugin,
        'use',
        undefined
      )
    ).toEqual(first);
  }
  sessionStorage.clear();
  vi.resetModules();
  const fresh = (await import('./credentialAudience')).managementRequestHeaders(
    '/api/v1/auth/management-session',
    'use',
    undefined
  );
  expect(fresh['X-KeeCo-Management-Tab']).toMatch(/^[a-f0-9]{32}$/);
  expect(fresh['X-KeeCo-Management-Tab']).not.toBe(previous);
});
it('regenerates an invalid stored management tab selector', async () => {
  sessionStorage.setItem('keeco:management-tab', 'not-a-selector');
  vi.resetModules();
  const headers = (await import('./credentialAudience')).managementRequestHeaders(
    '/api/v1/users',
    'management',
    undefined
  );
  expect(headers['X-KeeCo-Management-Tab']).toMatch(/^[a-f0-9]{32}$/);
  expect(sessionStorage.getItem('keeco:management-tab')).toBe(headers['X-KeeCo-Management-Tab']);
});
