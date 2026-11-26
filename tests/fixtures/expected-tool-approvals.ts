import { expect } from 'vitest';
import { permissionDigest } from '@keeco/plugin-permissions';

type Call = (method: 'GET' | 'POST', url: string, payload?: object) => Promise<unknown>;

/** Only scripted fixture operations may receive a fresh, exact per-run answer. */
export function expectedToolApprovals(capabilities: readonly string[]) {
  const names = new Map(capabilities.map((id) => [id.replaceAll('.', '_'), id]));
  const expected: { capability: string; operation: string; digest: string }[] = [];
  const answered = new Set<string>();
  let currentRun: string | undefined;
  return {
    reset() {
      expected.length = 0;
      answered.clear();
      currentRun = undefined;
    },
    observe(call: { name: string; arguments: string } | undefined) {
      const capability = call && names.get(call.name);
      if (!call || !capability) return;
      const args = JSON.parse(call.arguments) as Record<string, unknown>;
      expected.push({
        capability,
        operation: permissionDigest(args.operation ?? null),
        digest: permissionDigest(args)
      });
    },
    async answer(call: Call, runId: string) {
      if (!runId) return;
      currentRun ??= runId;
      expect(runId, 'fixture approval must not cross runs').toBe(currentRun);
      const result = (await call('GET', `/api/v1/runs/${runId}/approvals`)) as {
        approvals: {
          callId: string;
          capabilityId: string;
          arguments: Record<string, unknown>;
          requestDigest: string;
          status: string;
          actionable: boolean;
        }[];
      };
      for (const item of result.approvals.filter(
        (item) => item.status === 'pending' && item.actionable
      )) {
        if (answered.has(item.callId)) continue;
        const index = expected.findIndex(
          (entry) =>
            entry.capability === item.capabilityId &&
            entry.operation === permissionDigest(item.arguments.operation ?? null) &&
            entry.digest === permissionDigest(item.arguments)
        );
        expect(index >= 0, `unexpected fixture approval: ${item.capabilityId}`).toBe(true);
        expect(item.requestDigest).toMatch(/^[a-f0-9]{64}$/);
        await call('POST', `/api/v1/genui/runs/${runId}/permissions/${item.callId}`, {
          requestDigest: item.requestDigest,
          decision: 'approved'
        });
        expected.splice(index, 1);
        answered.add(item.callId);
      }
    }
  };
}
