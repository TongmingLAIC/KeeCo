import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import type { AgentInputRequest } from '@keeco/agent-protocol';
import type { ExecutionPrincipal, RunStore } from '@keeco/agent-runtime';
import { scopedMemoryLineageGuard } from '@keeco/execution-plane';
import {
  memoryMaterialDigest,
  type MemoryMaterial,
  type ResourceMemoryProvider
} from '@keeco/memory';

/**
 * Review 2026-10-09 #3 (four-module separation M-2/M-4): the lineage guard
 * must key adopted memory by the neutral identity the materials contract
 * defines — the full provider/resourceType/id/part composite — never by a
 * hardcoded provider name. A replacement memory implementation keeps its
 * adopted history valid under its OWN provider name; impersonating
 * 'keeco.memory' must never be a correctness requirement.
 *
 * Stub-based (no database): storage, permission and PG lineage semantics
 * stay covered by core-memory.pg.test.ts — this file pins only the identity
 * matching of the injected-reader boundary.
 */

const PRINCIPAL: ExecutionPrincipal = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  subject: { kind: 'user', id: 'user' },
  source: 'http-session',
  delegatedBy: null
};

const TEXT = 'remembered fact';

/** The source identity a replacement implementation would call its own. */
const SOURCE = {
  provider: 'replacement.memory',
  resourceType: 'task',
  id: 'mem-1',
  part: 'body',
  revision: '3',
  digest: memoryMaterialDigest(TEXT)
};

const MATERIAL: MemoryMaterial = {
  source: SOURCE,
  label: 'Memory',
  visibility: 'resource',
  form: 'original',
  mediaType: 'text/plain',
  text: TEXT
};

/** One historical adoption record: the exact bytes a prior round sealed. */
const ADOPTED = JSON.stringify({
  format: 'keeco.resource-memory.v1',
  scope: { kind: 'resource', tenantId: 'tenant', userId: 'user', sessionId: null },
  trust: 'reference',
  materials: [MATERIAL]
});

function fixture(
  materials: readonly MemoryMaterial[],
  available = true
): {
  guard: ReturnType<typeof scopedMemoryLineageGuard>;
  request: AgentInputRequest;
} {
  const pool = {
    query: async () => ({ rows: [{ content: ADOPTED, digest: memoryMaterialDigest(ADOPTED) }] })
  } as unknown as Pool;
  const run = {
    id: 'run-lineage-1',
    status: 'running',
    tenantId: 'tenant',
    workspaceId: 'workspace',
    input: { principal: PRINCIPAL, sessionContext: null },
    binding: { principal: PRINCIPAL }
  };
  // WorkingRunIdentity subset the guard reads, cast to the port type the
  // composition layer would inject — the full RunRecord is irrelevant here.
  const runs = {
    getWorkingIdentity: async () => structuredClone(run)
  } as unknown as RunStore;
  const memory: ResourceMemoryProvider = {
    async readMaterials() {
      return {
        format: 'keeco.resource-memory.v1',
        scope: { kind: 'resource', tenantId: 'tenant', userId: 'user', sessionId: null },
        trust: 'reference',
        materials
      };
    }
  };
  return {
    guard: scopedMemoryLineageGuard(pool, runs, available ? memory : null),
    request: {
      runId: 'run-lineage-1',
      principal: PRINCIPAL,
      scope: { tenantId: 'tenant', workspaceId: 'workspace' },
      transcript: []
    }
  };
}

describe('scoped memory lineage neutral source identity', () => {
  it('refuses history derived from memory when its provider has been removed', async () => {
    const { guard, request } = fixture([], false);
    await expect(guard.validate(request)).rejects.toThrow('memory_lineage_source_denied');
  });
  it('accepts a replacement provider under its own name when id/revision/digest are unchanged', async () => {
    const { guard, request } = fixture([MATERIAL]);
    await expect(guard.validate(request)).resolves.toBeUndefined();
  });

  it('distinguishes same-id different-part sources instead of matching by id alone', async () => {
    const otherPart: MemoryMaterial = {
      ...MATERIAL,
      source: { ...SOURCE, part: 'notes', digest: memoryMaterialDigest(`${TEXT} (notes)`) },
      text: `${TEXT} (notes)`
    };
    const { guard, request } = fixture([otherPart]);
    await expect(guard.validate(request)).rejects.toThrow('memory_history_changed');
  });

  it('still refuses when the adopted source revision no longer matches', async () => {
    const revised: MemoryMaterial = {
      ...MATERIAL,
      source: { ...SOURCE, revision: '4' }
    };
    const { guard, request } = fixture([revised]);
    await expect(guard.validate(request)).rejects.toThrow('memory_history_changed');
  });
});
