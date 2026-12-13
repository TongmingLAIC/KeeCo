#!/usr/bin/env node
/**
 * S1 acceptance: one REAL database-resolved model → tool → model loop.
 *
 * - Model resolution is 100% database-backed: the dev catalog (keeco schema)
 *   supplies model → route → provider, the sealed credential is decrypted by
 *   ProviderCredentialResolver with the local dev master key at the adapter
 *   boundary, and the OpenAI-compatible adapter performs a real network call
 *   to the vendor. Read-only against the shared dev database.
 * - The run ledger lives on the LOCAL integration database
 *   (.local/test-database.yaml), so acceptance writes never touch shared data.
 * - The tool is the real builtin test.echo capability executed by
 *   LocalTrustedTarget; the model must genuinely request the tool call.
 *
 * Usage: node scripts/verify-real-model-loop.mjs [modelIdentifier]
 * Never prints credential material.
 */
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SecretsBox } from '@keeco/secrets';
import {
  AgentRunService,
  LocalTrustedTarget,
  PgRunStore,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import {
  ProviderCredentialResolver,
  TenantScopeModelAccessPolicy,
  createDispatchModelClient,
  resolveAuthorizedModel,
  SqlModelCatalogStore
} from '@keeco/model-gateway';

const CANDIDATES = [
  process.argv[2],
  'deepseek/deepseek-flash',
  'sophnet/DeepSeek-V4-Flash',
  'sophnet/qwen3.6-plus'
].filter((value) => typeof value === 'string' && value.length > 0);

const PRINCIPAL = { tenantId: 'local', userId: 's1-acceptance' };
const MARKER = `s1-real-loop-${Date.now().toString(36)}`;

const devConfig = await loadConfig(resolve('config/local.yaml'));
if (!devConfig.database) throw new Error('config/local.yaml has no database block');
if (!devConfig.secrets) throw new Error('config/local.yaml has no secrets block');
const ledgerConfig = await loadConfig(resolve('.local/test-database.yaml'));
if (!ledgerConfig.database) throw new Error('.local/test-database.yaml has no database block');

const devPool = createPool(devConfig.database, () => {});
const ledgerPool = createPool(ledgerConfig.database, () => {});

try {
  await migrate(ledgerPool, resolve('migrations'), ledgerConfig.database.schema);
  await ledgerPool.query(
    'TRUNCATE agent_runs, agent_tasks, agent_calls, agent_attempts, agent_checkpoints, agent_run_events, agent_outbox, agent_import_records'
  );

  const store = new SqlModelCatalogStore(postgresEngine(devPool, { detached: true }), {
    preferences: { owner: 'account' }
  });
  const policy = new TenantScopeModelAccessPolicy(store);
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({
      ...(devConfig.secrets.masterKey !== undefined
        ? { masterKey: devConfig.secrets.masterKey }
        : {}),
      previousMasterKeys: devConfig.secrets.previousMasterKeys,
      allowDevFallback: devConfig.secrets.allowDevFallback
    })
  );

  // Pick the first catalog model that fully resolves (model → policy → route
  // → active credentialed provider). The identifier is the ONLY input; every
  // fact below comes from the database.
  let selected = null;
  for (const identifier of CANDIDATES) {
    try {
      const binding = await resolveAuthorizedModel(store, policy, PRINCIPAL, identifier);
      selected = { identifier, binding };
      break;
    } catch (error) {
      console.log(`skip ${identifier}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!selected) throw new Error('no candidate model resolved from the database catalog');
  console.log(
    `resolved ${selected.identifier}: model=${selected.binding.model.modelId} ` +
      `route=${selected.binding.route.id} protocol=${selected.binding.route.protocol} ` +
      `upstream=${selected.binding.route.upstreamModelId} ` +
      `provider=${selected.binding.provider.name} (${selected.binding.provider.baseUrl})`
  );

  const modelClient = createDispatchModelClient({
    store,
    policy,
    credentials,
    fallbackPrincipal: PRINCIPAL,
    resolveDefaultIdentifier: async () => selected.identifier
  });

  // Only the echo capability is registered AND allow-listed for this run: a
  // real tool execution with sideEffect 'none'.
  const echo = builtinTestCapabilities().find((capability) => capability.id === 'test.echo');
  if (!echo) throw new Error('test.echo capability missing');
  const runStore = new PgRunStore(ledgerPool);
  let idSeq = 0;
  const service = new AgentRunService({
    store: runStore,
    targets: [new LocalTrustedTarget(modelClient, [echo])],
    authority: 's1-real-model-loop',
    scope: { tenantId: 'local', workspaceId: 'default' },
    workerId: 's1-acceptance-worker',
    leaseTtlMs: 120_000,
    makeId: (prefix) => `${prefix}_s1${(idSeq++).toString(36).padStart(6, '0')}`
  });

  const submitted = await service.submit(
    {
      idempotencyKey: MARKER,
      prompt:
        `You have exactly one tool: test.echo. ` +
        `First call test.echo with the exact text "${MARKER}". ` +
        `After you receive the tool result, reply with one short sentence confirming the echoed text.`,
      tools: ['test.echo']
    },
    { principal: null }
  );
  if (submitted.outcome !== 'created') throw new Error(`submit: ${submitted.outcome}`);
  const runId = submitted.run.id;

  const deadline = Date.now() + 180_000;
  for (;;) {
    await service.dispatchAll();
    const run = await runStore.getRun(runId);
    if (!run) throw new Error('run vanished');
    if (['succeeded', 'failed', 'canceled'].includes(run.status)) break;
    if (Date.now() > deadline) throw new Error(`run did not settle in time (status ${run.status})`);
    await delay(250);
  }

  const run = await runStore.getRun(runId);
  const calls = await runStore.listCalls(runId);
  const modelCalls = calls.filter((call) => call.kind === 'model');
  const toolCalls = calls.filter((call) => call.kind === 'tool');
  const echoResult = toolCalls[0]?.result ?? null;
  const usage = modelCalls
    .map((call) => call.result?.['usage'])
    .find((value) => value !== undefined && value !== null);

  console.log('--- S1 real model→tool→model loop evidence ---');
  console.log(`run: ${runId} status=${run?.status}`);
  console.log(
    `calls: ${calls.map((call) => `${call.kind}/${call.capabilityId}=${call.status}`).join(', ')}`
  );
  console.log(`model client: ${modelClient.id} (vendor wire call, no mock)`);
  console.log(`tool result: ${JSON.stringify(echoResult)}`);
  if (usage) console.log(`vendor usage: ${JSON.stringify(usage)}`);
  console.log(`final output: ${JSON.stringify(run?.output)}`);

  const ok =
    run?.status === 'succeeded' &&
    toolCalls.length === 1 &&
    toolCalls[0]?.status === 'succeeded' &&
    JSON.stringify(echoResult).includes(MARKER) &&
    modelCalls.length === 2; // request → tool → conclusion
  console.log(ok ? 'ACCEPTANCE: PASS' : 'ACCEPTANCE: FAIL (see facts above)');
  process.exitCode = ok ? 0 : 1;
} finally {
  await devPool.end();
  await ledgerPool.end();
}
