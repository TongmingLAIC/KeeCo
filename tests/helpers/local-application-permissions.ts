import type { AppStoreInstallations } from '@keeco/plugin-platform/resources';
import type { ApplicationInstallationPredicates } from '@keeco/execution-plane';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { expect } from 'vitest';
import type { PersonalLocalRuntime } from '../../apps/api/src/local-entry.js';
import { sqliteEngine } from '@keeco/storage';

/** Verify the owner’s current resource authority; only installed plugins can be toggled. */
export async function setLocalPluginAvailability(
  host: PersonalLocalRuntime,
  headers: Record<string, string>,
  ownerId: string,
  domain:
    'calendar' | 'desktop-reminders' | 'meeting' | 'projects' | 'sessions' | 'documents' | 'files',
  operations: readonly string[],
  enabled = true
) {
  const owner = (await host.owners.current())!;
  expect(owner.ownerId).toBe(ownerId);
  if (domain !== 'files')
    await host.pluginPlatform!.prepareLocalBundle?.(
      { tenantId: owner.tenantId, subjectKind: 'user', subjectId: owner.userId },
      `@keeco/plugins/${domain}`
    );
  const path = '/api/v1/standard-plugins/installations';
  const directory = await host.app.inject({ headers, url: path });
  expect(directory.statusCode, directory.body).toBe(200);
  const item = directory
    .json()
    .find(
      (entry: { revision: { packageKey: string } }) =>
        entry.revision.packageKey === `@keeco/plugins/${domain}`
    );
  if (domain === 'files') {
    // Files belong to the host; no installation or plugin switch grants access.
    expect(enabled, 'Core file access cannot be disabled through a plugin fixture').toBe(true);
    expect(item).toBeUndefined();
    expect(operations.every((operation) => ['files.list', 'files.read'].includes(operation))).toBe(
      true
    );
    const files = await host.app.inject({ headers, url: '/api/v1/files' });
    expect(files.statusCode, files.body).toBe(200);
    return;
  }
  expect(item?.installation.owner).toEqual({ kind: 'local-owner', id: ownerId });
  const installation = item.installation;
  const response = await host.app.inject({
    headers,
    url: `/api/v1/plugins/installations/${installation.id}/permissions`
  });
  expect(response.statusCode, response.body).toBe(200);
  const capabilities = response
    .json()
    .capabilities.map((capability: { id: string }) => capability.id);
  expect(capabilities).toEqual(expect.arrayContaining([...operations]));
  if ((installation.desiredState === 'enabled') !== enabled) {
    const changed = await host.app.inject({
      headers,
      method: 'POST',
      url: `${path}/${installation.id}/${enabled ? 'enable' : 'disable'}`,
      payload: { expectedControlVersion: installation.controlVersion }
    });
    expect(changed.statusCode, changed.body).toBe(200);
  }
}

/** Approve only a pending call on this isolated run, using its frozen request digest. */
export async function approveLocalToolCall(
  host: PersonalLocalRuntime,
  headers: Record<string, string>,
  runId: string,
  ...toolNames: string[]
) {
  const port = new SqlRunToolApprovalPort(sqliteEngine(host.runtime.context.sqliteDatabase));
  for (const pending of await port.listApprovals(runId)) {
    if (pending.status !== 'pending') continue;
    expect(toolNames).toContain(pending.toolName);
    const response = await host.app.inject({
      headers,
      method: 'POST',
      url: `/api/v1/runs/${runId}/approvals/${pending.callId}`,
      payload: { requestDigest: pending.argumentsDigest, decision: 'approved' }
    });
    expect(response.statusCode, response.body).toBe(200);
  }
}

/** Bind declarations to the fixture's actual installation owner, without table knowledge. */
export function installationPredicates(
  storage: AppStoreInstallations
): ApplicationInstallationPredicates {
  return async (_capability, scope) => {
    const owner = { kind: 'local-owner' as const, id: scope.ownerId };
    const record = await storage.get(owner, scope.installationId);
    if (
      !record?.target ||
      record.controlRevision !== scope.controlRevision ||
      !storage.useCommitGuards
    )
      throw new Error('application_installation_stale');
    const guards = await storage.useCommitGuards(
      record,
      {
        owner,
        target: record.target,
        supported: [{ itemId: record.itemId, versionId: scope.versionId }]
      },
      scope.revisionId
    );
    return guards.map((guard) => ({
      ...guard,
      params: [...(guard.params ?? [])],
      repeatableRead: true as const,
      beforeCommit: true as const
    }));
  };
}
