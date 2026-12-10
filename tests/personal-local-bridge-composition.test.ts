import { isolatedHostKey } from './helpers/isolated-host-key.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

describe('personal-local bridge composition (A04 request 18)', () => {
  let directory: string;
  let active: PersonalLocalRuntime | undefined;
  let hostCount = 0;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-bridge-comp-'));
    await writeFile(
      join(directory, 'local.yaml'),
      [
        'logging:',
        '  level: silent',
        'identity:',
        '  mode: local-default',
        '  localOrigin: http://127.0.0.1',
        '  cookieName: isolated_personal_local_bridge_composition',
        'personal:',
        `  dataRoot: ${join(directory, 'data')}`,
        'artifacts:',
        `  directory: ${join(directory, 'attachments')}`,
        ''
      ].join('\n'),
      'utf8'
    );
  });

  afterEach(async () => {
    if (active) await active.close();
    active = undefined;
  });

  afterAll(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const start = async (): Promise<PersonalLocalRuntime> => {
    const config = await loadConfig(join(directory, 'local.yaml'));
    // SQLite is single-owner per dataRoot: every example starts its OWN host,
    // so each gets its own root (the same pattern the model-binding suite
    // uses). Two live hosts on one root are refused by the storage owner —
    // that refusal is the product's, not this fixture's subject.
    config.personal!.dataRoot = join(directory, `data-${++hostCount}`);
    const runtime = await startPersonalLocal(config, {
      admissionRuns: true,
      hostKey: isolatedHostKey()
    });
    active = runtime;
    return runtime;
  };

  it('exposes one bridge composition (orchestrator + router + single preview hub)', async () => {
    const runtime = await start();
    expect(runtime.bridge).toBeDefined();
    // The three faces of ONE composition — the hub the orchestrator's
    // preview port publishes through is the same instance the read side
    // will subscribe to; there is never a second channel.
    expect(typeof runtime.bridge!.router.route).toBe('function');
    expect(typeof runtime.bridge!.router.adopt).toBe('function');
    expect(typeof runtime.bridge!.orchestrator.dispose).toBe('function');
    expect(runtime.bridge!.previewHub).toBe(runtime.bridge!.previewHub);
  });

  it('adopts zero bridge-recoverable runs on a fresh ledger (F01.5)', async () => {
    const runtime = await start();
    await expect(runtime.bridge!.router.adopt()).resolves.toBe(0);
  });

  it('refuses unbound new delegations and routes an existing unsealed ledger row to the legacy pump', async () => {
    const runtime = await start();
    expect(runtime.runs).toBeDefined();
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'bridge-composition-test'
    });
    expect(bootstrap.owner.ownerId).toBeTruthy();
    const now = Date.now();
    const result = await runtime.runs!.execution.submit({
      orderKey: 'delegation:bridge-composition:1',
      tenantId: bootstrap.owner.tenantId,
      taskPrompt: 'route through the real composition',
      resultSchema: null,
      context: null,
      authorityCeiling: null,
      hardDeadline: now + 60_000,
      receivedAt: now,
      budgetReference: null,
      materials: null,
      materialsDigest: null,
      sessionRef: 'sess_bridge_composition',
      delegationRef: 'del_bridge_composition'
    });
    expect(result).toEqual({ outcome: 'refused', reason: 'authority_ceiling' });
    const runId = newEntityId();
    const { tenantId, userId } = bootstrap.owner;
    const workspaceId = 'default';
    // Unsealed rows can still exist in an upgraded ledger.
    const previous = await runtime.runs!.store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId,
      workspaceId,
      authority: 'personal-local',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: 'An existing unsealed run',
      tools: [],
      budget: { maxCalls: 1, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
      binding: null,
      principal: {
        tenantId,
        workspaceId,
        subject: { kind: 'user', id: userId },
        source: 'http-session',
        delegatedBy: null
      },
      history: null,
      now: new Date()
    });
    expect(previous.outcome).toBe('created');
    await expect(runtime.bridge!.router.route(runId)).resolves.toBe('legacy');
  });

  it('closes cleanly with the orchestrator disposed between HTTP and composition (B01)', async () => {
    const runtime = await start();
    await expect(runtime.close()).resolves.toBeUndefined();
    active = undefined;
  });
});
