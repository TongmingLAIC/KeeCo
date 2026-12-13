import { describe, expect, it } from 'vitest';
import { taskDraftCoversOperation, type TaskDraftProof } from '@keeco/contracts';
import { permissionControl } from '@keeco/plugins/permission-control';
import { CapabilityPermissions, type CapabilityPermissionStorage } from '@keeco/execution-plane';
import type { RunRecord } from '@keeco/agent-runtime';

const first = { version: 1, digest: 'a'.repeat(64) };
const second = { version: 2, digest: 'b'.repeat(64) };
const proof = (): TaskDraftProof => ({
  resourceId: 'private-draft',
  created: first,
  changes: [],
  current: first,
  requested: first
});

describe('global task permission policy', () => {
  it.each(['office.use', 'project.file.write', 'plugin.design.edit'])(
    'applies the same task evidence and decision to %s',
    async (capability) => {
      let draft = proof();
      const storage = {
        identity: async () => ({}),
        taskGrant: async () => null,
        taskDraftProof: async () => draft
      } as unknown as CapabilityPermissionStorage;
      const permissions = new CapabilityPermissions(storage);
      const run = {
        id: 'task',
        status: 'running',
        barrier: { active: false },
        approvalPolicy: { mode: 'on_risk' },
        input: {}
      } as unknown as RunRecord;
      const offer = {
        capability,
        executorKey: 'builtin:assistant',
        scope: { kind: 'resources' }
      } as Parameters<typeof permissions.taskCoversOperation>[1];
      let reviews = 0;
      const decide = async () =>
        permissionControl.decide({
          mode: 'on_risk',
          revision: 1,
          sideEffect: 'idempotent',
          risk: 'modify',
          authorization: { kind: 'granted' },
          taskCoversOperation: await permissions.taskCoversOperation(run, offer, {}),
          review: async () => {
            reviews++;
            return { choice: 'ask', reason: '目标版本已变化，需要核对修改范围。' };
          }
        });
      expect((await decide()).decision.kind).toBe('allow');
      draft = {
        ...draft,
        current: second,
        requested: second,
        changes: [{ base: first, result: second }]
      };
      expect((await decide()).decision.kind).toBe('allow');
      expect(reviews).toBe(0);
      draft = { ...draft, current: { version: 3, digest: 'c'.repeat(64) } };
      expect((await decide()).decision.kind).toBe('ask');
      expect(reviews).toBe(1);
      expect(
        await permissions.taskCoversOperation(
          {
            ...run,
            approvalPolicy: {
              mode: 'always_ask',
              revision: 1,
              updatedAt: new Date().toISOString(),
              updatedBy: 'owner'
            }
          },
          offer,
          {}
        )
      ).toBe(false);
      expect(
        await permissions.taskCoversOperation(run, { ...offer, requiresConfirmation: true }, {})
      ).toBe(false);
      expect(
        (
          await permissionControl.decide({
            mode: 'on_risk',
            revision: 1,
            sideEffect: 'idempotent',
            risk: 'modify',
            authorization: { kind: 'denied', reason: '授权已撤销。' },
            taskCoversOperation: true
          })
        ).decision.kind
      ).toBe('deny');
    }
  );

  it('never lets task draft evidence cover a connector operation', async () => {
    const storage = {
      identity: async () => ({}),
      taskGrant: async () => null,
      taskDraftProof: async () => proof()
    } as unknown as CapabilityPermissionStorage;
    const permissions = new CapabilityPermissions(storage);
    const run = {
      id: 'task',
      status: 'running',
      barrier: { active: false },
      approvalPolicy: { mode: 'on_risk' },
      input: {}
    } as unknown as RunRecord;
    expect(
      await permissions.taskCoversOperation(
        run,
        {
          capability: 'connector.draft.update',
          executorKey: 'builtin:assistant',
          scope: { kind: 'resources' }
        } as Parameters<typeof permissions.taskCoversOperation>[1],
        {}
      )
    ).toBe(false);
  });

  it('rejects missing revisions, stale bases and a forged digest, including at completion', () => {
    const opaque = { version: 'etag-from-resource-owner', digest: 'owner-content-fingerprint' };
    expect(
      taskDraftCoversOperation({ ...proof(), created: opaque, requested: opaque, current: opaque })
    ).toBe(true);
    expect(taskDraftCoversOperation(proof())).toBe(true);
    expect(
      taskDraftCoversOperation({
        ...proof(),
        current: second,
        requested: second,
        changes: [
          { base: first, result: second },
          { base: first, result: second }
        ]
      })
    ).toBe(true);

    expect(taskDraftCoversOperation({ ...proof(), created: second })).toBe(false);
    expect(taskDraftCoversOperation({ ...proof(), requested: second })).toBe(false);
    expect(taskDraftCoversOperation({ ...proof(), current: second })).toBe(false);
    expect(taskDraftCoversOperation({ ...proof(), created: { ...first, digest: '' } })).toBe(false);
    expect(
      taskDraftCoversOperation({
        ...proof(),
        changes: [{ base: second, result: { version: 3, digest: 'c'.repeat(64) } }]
      })
    ).toBe(false);
    expect(
      taskDraftCoversOperation({
        ...proof(),
        current: second,
        completion: { base: first, result: second }
      })
    ).toBe(true);
    expect(
      taskDraftCoversOperation({
        ...proof(),
        current: second,
        completion: { base: { ...first, digest: 'd'.repeat(64) }, result: second }
      })
    ).toBe(false);
  });
});
