import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  IMPORT_LEDGER_SQL,
  InMemoryLegacyImportStore,
  LEGACY_IMPORT_CLI_USAGE,
  LEGACY_IMPORT_TRANSFORM_VERSION,
  LegacyImportError,
  asRequiredTimestamptz,
  asTextArray,
  deriveRouteProtocol,
  foldPricing,
  parseJsonLossless,
  parseLegacyImportCliArgs,
  runLegacyModelCatalogImport,
  stringifyJsonLossless
} from '@keeco/model-gateway';

const TS_A = '2026-09-19T00:00:00.123456Z';
const TS_B = '2026-09-19T00:00:00.123999Z';
const CIPHER = 'cipher-fixture-v1-not-a-real-key';
const LONG_DECIMAL = '1.234567890123456789';

function provider(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'prov-1',
    tenant_id: 't1',
    provider_key: 'fixture',
    name: 'Fixture',
    base_url: 'https://fixture.example.com/v1',
    credential_ref: CIPHER,
    rpm_limit: 60,
    tpm_limit: null,
    status: 'active',
    owner_user_id: null,
    deleted: false,
    created_at: TS_A,
    updated_at: TS_B,
    ...overrides
  };
}

function model(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'model-1',
    tenant_id: 't1',
    provider_id: 'prov-1',
    owner_user_id: null,
    model_id: 'fixture-pro',
    legacy_model_ids: ['fixture-legacy'],
    upstream_model_id: 'fixture-pro-up',
    upstream_model_name: 'up',
    base_model_name: 'base',
    display_name: 'Fixture Pro',
    model_vendor: 'fixture',
    model_types: ['chat'],
    model_features: ['tools'],
    protocol_capabilities: { 'openai.chat': {}, 'anthropic.messages': {} },
    parameter_policy: { temperature: { default: 0 } },
    model_spec_id: 'spec-1',
    web_search_enabled: false,
    context_length: 8192,
    max_output_tokens: 1024,
    model_source: 'closed',
    price_currency: 'CNY',
    input_price_currency: null,
    output_price_currency: null,
    cache_price_currency: null,
    inference_pricing: `{"unit":${LONG_DECIMAL}}`,
    input_price_per_1k: '0.001000',
    output_price_per_1k: '0.002000',
    cache_price_cents_per_1k: null,
    implicit_cache_hit_price_per_1k: null,
    explicit_cache_read_price_per_1k: null,
    cache_creation_price_per_1k: null,
    reasoning_output_price_per_1k: null,
    image_output_price_per_1k: null,
    status: 'enabled',
    deleted: false,
    created_at: TS_A,
    updated_at: TS_B,
    ...overrides
  };
}

function route(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'route-1',
    tenant_id: 't1',
    model_catalog_id: 'model-1',
    provider_id: 'prov-1',
    upstream_model_id: 'fixture-pro-up',
    priority: 100,
    weight: 100,
    compliance_tags: ['internal'],
    protocol_capabilities: { 'anthropic.messages': {}, 'openai.chat': {} },
    parameter_policy: { maxTokens: { default: 512 } },
    status: 'enabled',
    route_kind: 'catalog_default',
    created_at: TS_A,
    updated_at: TS_B,
    ...overrides
  };
}

function grant(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'grant-1',
    tenant_id: 't1',
    model_catalog_id: 'model-1',
    scope: 'tenant',
    subject_id: '*',
    status: 'enabled',
    created_at: TS_A,
    ...overrides
  };
}

function seededStore(source = 'm01b_src', target = 'm01b_tgt'): InMemoryLegacyImportStore {
  const store = new InMemoryLegacyImportStore();
  store.seedSource(source, {
    providers: new Map([['prov-1', provider()]]),
    models: new Map([['model-1', model()]]),
    routes: new Map([['route-1', route()]]),
    grants: new Map([['grant-1', grant()]])
  });
  store.seedTarget(target, {});
  return store;
}

describe('deriveRouteProtocol', () => {
  it('picks the first capability key in legacy registry order', () => {
    expect(deriveRouteProtocol({ 'anthropic.messages': {}, 'openai.chat': {} })).toBe(
      'openai.chat'
    );
    expect(deriveRouteProtocol({ 'gemini.generate_content': {}, 'anthropic.messages': {} })).toBe(
      'anthropic.messages'
    );
    expect(deriveRouteProtocol({ 'openai.responses': {}, 'ark.chat': {} })).toBe(
      'openai.responses'
    );
  });

  it('falls back to openai.chat for empty or non-object capabilities', () => {
    expect(deriveRouteProtocol(null)).toBe('openai.chat');
    expect(deriveRouteProtocol({})).toBe('openai.chat');
    expect(deriveRouteProtocol('nope')).toBe('openai.chat');
    expect(deriveRouteProtocol(['openai.chat'])).toBe('openai.chat');
    expect(deriveRouteProtocol({ 'mqtt.raw': {} })).toBe('openai.chat');
  });
});

describe('foldPricing', () => {
  it('folds per-column prices into one object and keeps currency splits', () => {
    const folded = foldPricing({
      priceCurrency: 'CNY',
      inputPriceCurrency: null,
      outputPriceCurrency: 'USD',
      cachePriceCurrency: null,
      inferencePricing: null,
      inputPricePer1k: '0.0002',
      outputPricePer1k: 0.0008,
      cachePriceCentsPer1k: null,
      implicitCacheHitPricePer1k: '0.00001',
      explicitCacheReadPricePer1k: null,
      cacheCreationPricePer1k: null,
      reasoningOutputPricePer1k: null,
      imageOutputPricePer1k: null
    });
    expect(folded).toEqual({
      currency: 'CNY',
      inputPer1k: '0.0002',
      outputPer1k: 0.0008,
      outputCurrency: 'USD',
      implicitCacheHitPer1k: '0.00001'
    });
  });

  it('returns null when nothing is set, merges keyed inference_pricing', () => {
    const empty = foldPricing({
      priceCurrency: null,
      inputPriceCurrency: null,
      outputPriceCurrency: null,
      cachePriceCurrency: null,
      inferencePricing: {},
      inputPricePer1k: null,
      outputPricePer1k: null,
      cachePriceCentsPer1k: null,
      implicitCacheHitPricePer1k: null,
      explicitCacheReadPricePer1k: null,
      cacheCreationPricePer1k: null,
      reasoningOutputPricePer1k: null,
      imageOutputPricePer1k: null
    });
    expect(empty).toBeNull();
    const merged = foldPricing({
      priceCurrency: 'CNY',
      inputPriceCurrency: null,
      outputPriceCurrency: null,
      cachePriceCurrency: null,
      inferencePricing: { tiers: [{ input: 1 }] },
      inputPricePer1k: null,
      outputPricePer1k: null,
      cachePriceCentsPer1k: null,
      implicitCacheHitPricePer1k: null,
      reasoningOutputPricePer1k: null,
      imageOutputPricePer1k: null,
      explicitCacheReadPricePer1k: null,
      cacheCreationPricePer1k: null
    });
    expect(merged).toEqual({
      currency: 'CNY',
      inferencePricing: { tiers: [{ input: 1 }] }
    });
  });
});

describe('legacy import precision and conversion rejection', () => {
  it('keeps timestamptz microseconds distinct and rejects Date/null', () => {
    expect(asRequiredTimestamptz(TS_A, 'created_at')).toBe(TS_A);
    expect(asRequiredTimestamptz(TS_B, 'updated_at')).toBe(TS_B);
    expect(asRequiredTimestamptz(TS_A, 'created_at')).not.toBe(
      asRequiredTimestamptz(TS_B, 'updated_at')
    );
    expect(() => asRequiredTimestamptz(null, 'created_at')).toThrow(LegacyImportError);
    expect(() => asRequiredTimestamptz(new Date(TS_A), 'created_at')).toThrow(/微秒/);
    expect(() => asRequiredTimestamptz(new Date(0), 'created_at')).toThrow(/微秒/);
  });

  it('distinguishes null text[] from illegal types', () => {
    expect(asTextArray(null, 'legacy_model_ids')).toEqual([]);
    expect(asTextArray(['a'], 'legacy_model_ids')).toEqual(['a']);
    expect(() => asTextArray('not-an-array', 'legacy_model_ids')).toThrow(/文本数组/);
  });

  it('preserves nested JSON numeric literals that JSON.parse would round', async () => {
    const text = `{"unit":${LONG_DECIMAL}}`;
    const parsed = JSON.parse(text) as { unit: number };
    expect(String(parsed.unit)).not.toBe(LONG_DECIMAL);
    const lossless = parseJsonLossless(text, 'inference_pricing');
    expect(stringifyJsonLossless(lossless, 'inference_pricing')).toContain(LONG_DECIMAL);
    const store = new InMemoryLegacyImportStore();
    store.seedSource('m01b_src', {
      providers: new Map([['prov-1', provider()]]),
      models: new Map([['model-1', model({ inference_pricing: { unit: 0.1 } })]]),
      routes: new Map([['route-1', route()]]),
      grants: new Map([['grant-1', grant()]])
    });
    await expect(
      runLegacyModelCatalogImport(store, { sourceSchema: 'm01b_src', targetSchema: 'm01b_tgt' })
    ).rejects.toMatchObject({ code: 'conversion_error' });
  });

  it('rejects missing required fields instead of substituting defaults', async () => {
    const store = new InMemoryLegacyImportStore();
    store.seedSource('m01b_src', {
      providers: new Map([['prov-1', provider({ tenant_id: null })]]),
      models: new Map([['model-1', model()]]),
      routes: new Map([['route-1', route()]]),
      grants: new Map([['grant-1', grant()]])
    });
    await expect(
      runLegacyModelCatalogImport(store, { sourceSchema: 'm01b_src', targetSchema: 'm01b_tgt' })
    ).rejects.toMatchObject({ code: 'conversion_error' });
  });
});

describe('legacy import CLI', () => {
  it('requires explicit config, source and target and defaults to dry-run', () => {
    expect(() => parseLegacyImportCliArgs([])).toThrow(LegacyImportError);
    expect(() => parseLegacyImportCliArgs(['--config', 'x.yaml'])).toThrow(/用法/);
    const parsed = parseLegacyImportCliArgs([
      '--config',
      'fixtures/rehearsal.yaml',
      '--source',
      'm01b_src',
      '--target',
      'm01b_tgt'
    ]);
    expect(parsed).toEqual({
      config: 'fixtures/rehearsal.yaml',
      source: 'm01b_src',
      target: 'm01b_tgt',
      apply: false
    });
  });

  it('refuses apply without a reviewed plan digest', () => {
    expect(() =>
      parseLegacyImportCliArgs([
        '--config',
        'fixtures/rehearsal.yaml',
        '--source',
        'm01b_src',
        '--target',
        'm01b_tgt',
        '--apply'
      ])
    ).toThrow(/plan-digest/);
  });

  it('never documents or defaults to config/local.yaml or process.env', () => {
    const script = readFileSync(resolve('scripts/import-legacy-models.mjs'), 'utf8');
    expect(script).not.toMatch(/loadConfig\(['"][^'"]*local\.yaml['"]\)/);
    expect(script).not.toMatch(/process\.env/);
    expect(LEGACY_IMPORT_CLI_USAGE).toMatch(/dry-run/);
    expect(LEGACY_IMPORT_CLI_USAGE).toMatch(/no implicit YAML path/);
  });
});

describe('legacy import schema and snapshot', () => {
  it('rejects invalid identifiers, identical schemas and public targets', async () => {
    const store = seededStore();
    await expect(
      runLegacyModelCatalogImport(store, { sourceSchema: 'Public', targetSchema: 'm01b_tgt' })
    ).rejects.toMatchObject({ code: 'invalid_schema' });
    await expect(
      runLegacyModelCatalogImport(store, { sourceSchema: 'm01b_src', targetSchema: 'm01b_src' })
    ).rejects.toMatchObject({ code: 'source_target_identical' });
    await expect(
      runLegacyModelCatalogImport(store, { sourceSchema: 'm01b_src', targetSchema: 'public' })
    ).rejects.toMatchObject({ code: 'invalid_schema' });
  });

  it('dry-run is the default and writes nothing', async () => {
    const store = seededStore();
    const report = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(report.mode).toBe('dry-run');
    expect(report.transformVersion).toBe(LEGACY_IMPORT_TRANSFORM_VERSION);
    expect(report.counts.selected).toEqual({ providers: 1, models: 1, routes: 1, grants: 1 });
    expect(report.counts.written).toEqual({ providers: 0, models: 0, routes: 0, grants: 0 });
    expect(report.counts.verified).toEqual({ providers: 0, models: 0, routes: 0, grants: 0 });
    expect(store.targetCounts('m01b_tgt')).toEqual({
      providers: 0,
      models: 0,
      routes: 0,
      grants: 0
    });
    expect(report.mappedReconcile).toBe(true);
    expect(report.fullReconcile).toBe(false);
    expect(report.targetFieldDigests).toBeNull();
    expect(JSON.stringify(report)).not.toContain(CIPHER);
  });

  it('keeps snapshot digests stable across recapture of the same rows', async () => {
    const store = seededStore();
    const first = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    const second = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(first.snapshotDigest).toBe(second.snapshotDigest);
    expect(first.planDigest).toBe(second.planDigest);
    expect(first.snapshotDigest).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('legacy import apply loopback', () => {
  it('refuses apply without the reviewed digest and on source drift', async () => {
    const store = seededStore();
    const dry = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    await expect(
      runLegacyModelCatalogImport(store, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply'
      })
    ).rejects.toMatchObject({ code: 'plan_digest_required' });
    store.seedSource('m01b_src', {
      providers: new Map([['prov-1', provider({ name: 'Drifted' })]]),
      models: new Map([['model-1', model()]]),
      routes: new Map([['route-1', route()]]),
      grants: new Map([['grant-1', grant()]])
    });
    await expect(
      runLegacyModelCatalogImport(store, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply',
        planDigest: dry.planDigest
      })
    ).rejects.toMatchObject({ code: 'source_drift' });
    expect(store.targetCounts('m01b_tgt').providers).toBe(0);
  });

  it('apply writes, re-reads, preserves ids/arrays/json/decimals/ciphertext, and is idempotent', async () => {
    const store = seededStore();
    const dry = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    const applied = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt',
      mode: 'apply',
      planDigest: dry.planDigest,
      ownerMarker: 'm01b-loopback'
    });
    expect(applied.mode).toBe('apply');
    expect(applied.counts.written).toEqual({ providers: 1, models: 1, routes: 1, grants: 1 });
    expect(applied.counts.verified).toEqual({ providers: 1, models: 1, routes: 1, grants: 1 });
    expect(applied.batch?.status).toBe('completed');
    expect(applied.batch?.ownerMarker).toBe('m01b-loopback');
    expect(applied.targetFieldDigests).not.toBeNull();
    expect(applied.targetRowDigests?.providers['prov-1']).toMatch(/^[a-f0-9]{64}$/);
    expect(applied.mappedReconcile).toBe(true);
    expect(applied.fullReconcile).toBe(false);
    expect(store.credentialRef('m01b_tgt', 'prov-1')).toBe(CIPHER);
    const inventory = await store.readTargetInventory('m01b_tgt');
    const copied = inventory.models.get('model-1');
    expect(copied?.['legacy_model_ids']).toEqual(['fixture-legacy']);
    expect(copied?.['created_at']).toBe(TS_A);
    expect(copied?.['updated_at']).toBe(TS_B);
    expect(copied?.['created_at']).not.toBe(copied?.['updated_at']);
    expect(copied?.['pricing']).toMatchObject({
      currency: 'CNY',
      inputPer1k: '0.001000',
      outputPer1k: '0.002000'
    });
    expect(stringifyJsonLossless(copied?.['pricing'], 'models.model-1.pricing')).toContain(
      LONG_DECIMAL
    );
    expect(inventory.routes.get('route-1')?.['protocol']).toBe('openai.chat');
    expect(inventory.grants.get('grant-1')?.['scope']).toBe('tenant');
    expect(JSON.stringify(applied)).not.toContain(CIPHER);

    const again = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt',
      mode: 'apply',
      planDigest: dry.planDigest
    });
    expect(again.counts.written).toEqual({ providers: 0, models: 0, routes: 0, grants: 0 });
    expect(again.counts.verified).toEqual({ providers: 1, models: 1, routes: 1, grants: 1 });
    expect(store.targetCounts('m01b_tgt').grants).toBe(1);
  });

  it('rolls back a mid-batch interrupt and resumes from the same plan digest', async () => {
    const store = seededStore();
    const dry = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    await expect(
      runLegacyModelCatalogImport(store, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply',
        planDigest: dry.planDigest,
        simulateFailureAfter: 'providers'
      })
    ).rejects.toThrow(/模拟中断/);
    expect(store.targetCounts('m01b_tgt')).toEqual({
      providers: 0,
      models: 0,
      routes: 0,
      grants: 0
    });
    const resumed = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt',
      mode: 'apply',
      planDigest: dry.planDigest
    });
    expect(resumed.counts.verified.grants).toBe(1);
    expect(store.credentialRef('m01b_tgt', 'prov-1')).toBe(CIPHER);
  });
});

describe('legacy import explicit rules', () => {
  it('reports soft-deleted source rows and does not copy them', async () => {
    const store = new InMemoryLegacyImportStore();
    store.seedSource('m01b_src', {
      providers: new Map([
        ['prov-1', provider()],
        ['prov-gone', provider({ id: 'prov-gone', deleted: true, provider_key: 'gone' })]
      ]),
      models: new Map([
        ['model-1', model()],
        ['model-gone', model({ id: 'model-gone', deleted: true, model_id: 'gone' })]
      ]),
      routes: new Map([['route-1', route()]]),
      grants: new Map([['grant-1', grant()]])
    });
    const report = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(report.counts.source.softDeleted).toEqual({
      providers: 1,
      models: 1,
      routes: 0,
      grants: 0
    });
    expect(report.counts.selected.providers).toBe(1);
    expect(report.mappedReconcile).toBe(true);
    expect(report.fullReconcile).toBe(false);
    expect(report.rules.some((rule) => rule.code === 'skip_source_soft_deleted')).toBe(true);
  });

  it('reports extra target rows without deleting them', async () => {
    const store = seededStore();
    store.seedTarget('m01b_tgt', {
      providers: new Map([['prov-extra', provider({ id: 'prov-extra', provider_key: 'extra' })]])
    });
    const report = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(
      report.rules.some((rule) => rule.code === 'target_extra' && rule.ids.includes('prov-extra'))
    ).toBe(true);
    expect(report.fullReconcile).toBe(false);
    expect(report.applyBlocked).toBe(false);
    expect(store.targetCounts('m01b_tgt').providers).toBe(1);
  });

  it('refuses dangling foreign keys instead of dropping child rows', async () => {
    const store = new InMemoryLegacyImportStore();
    store.seedSource('m01b_src', {
      providers: new Map([['prov-1', provider()]]),
      models: new Map([['model-1', model({ provider_id: 'missing-provider' })]]),
      routes: new Map([['route-1', route()]]),
      grants: new Map([['grant-1', grant()]])
    });
    const dry = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(dry.applyBlocked).toBe(true);
    expect(dry.rules.some((rule) => rule.code === 'dangling_fk')).toBe(true);
    await expect(
      runLegacyModelCatalogImport(store, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply',
        planDigest: dry.planDigest
      })
    ).rejects.toMatchObject({ code: 'dangling_fk' });
    expect(store.targetCounts('m01b_tgt').models).toBe(0);
  });

  it('refuses conflicting target payloads', async () => {
    const store = seededStore();
    store.seedTarget('m01b_tgt', {
      providers: new Map([['prov-1', provider({ name: 'Other' })]])
    });
    const dry = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(dry.rules.some((rule) => rule.code === 'conflict')).toBe(true);
    await expect(
      runLegacyModelCatalogImport(store, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply',
        planDigest: dry.planDigest
      })
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('lists unmapped legacy fields instead of claiming 1:1 column coverage', async () => {
    const store = seededStore();
    const report = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(report.unmappedSourceFields).toEqual([
      'models.parameter_policy',
      'models.model_spec_id',
      'model_routes.parameter_policy'
    ]);
    expect(report.mappedReconcile).toBe(true);
    expect(report.fullReconcile).toBe(false);
  });
});

describe('legacy import independent-review regressions', () => {
  it('refuses a concurrent same-id write between plan check and apply', async () => {
    const store = seededStore();
    store.beforeApply = () => {
      store.seedTarget('m01b_tgt', {
        providers: new Map([['prov-1', provider({ name: 'concurrent-owner-edit' })]])
      });
    };
    const dry = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(dry.applyBlocked).toBe(false);
    await expect(
      runLegacyModelCatalogImport(store, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply',
        planDigest: dry.planDigest
      })
    ).rejects.toMatchObject({ code: 'conflict' });
    const inventory = await store.readTargetInventory('m01b_tgt');
    expect(inventory.providers.get('prov-1')?.['name']).toBe('concurrent-owner-edit');
    expect(store.targetCounts('m01b_tgt').models).toBe(0);
  });

  it('treats a soft-deleted target row as a conflict, not already_present', async () => {
    const store = seededStore();
    store.seedTarget('m01b_tgt', {
      providers: new Map([['prov-1', provider({ deleted: true })]])
    });
    const dry = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(dry.rules.some((rule) => rule.code === 'already_present')).toBe(false);
    expect(dry.rules.some((rule) => rule.code === 'conflict')).toBe(true);
    expect(dry.applyBlocked).toBe(true);
    expect(dry.fullReconcile).toBe(false);
    await expect(
      runLegacyModelCatalogImport(store, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply',
        planDigest: dry.planDigest
      })
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('compares stored target protocol instead of re-deriving it', async () => {
    const store = seededStore();
    const dry = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt',
      mode: 'apply',
      planDigest: dry.planDigest
    });
    store.beforeApply = async () => {
      const inventory = await store.readTargetInventory('m01b_tgt');
      const routeRow = inventory.routes.get('route-1');
      if (!routeRow) throw new Error('expected copied route');
      store.seedTarget('m01b_tgt', {
        routes: new Map([['route-1', { ...routeRow, protocol: 'mqtt.raw' }]])
      });
    };
    await expect(
      runLegacyModelCatalogImport(store, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply',
        planDigest: dry.planDigest
      })
    ).rejects.toMatchObject({ code: 'verify_failed' });
    const after = await store.readTargetInventory('m01b_tgt');
    expect(after.routes.get('route-1')?.['protocol']).toBe('mqtt.raw');
  });

  it('rejects completed re-read when a selected row is missing or a non-secret field drifted', async () => {
    const store = seededStore();
    const dry = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt',
      mode: 'apply',
      planDigest: dry.planDigest
    });
    store.seedTarget('m01b_tgt', { providers: new Map() });
    await expect(
      runLegacyModelCatalogImport(store, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply',
        planDigest: dry.planDigest
      })
    ).rejects.toMatchObject({ code: 'verify_failed' });

    const restored = seededStore();
    const restoredDry = await runLegacyModelCatalogImport(restored, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    await runLegacyModelCatalogImport(restored, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt',
      mode: 'apply',
      planDigest: restoredDry.planDigest
    });
    const after = await restored.readTargetInventory('m01b_tgt');
    const providerRow = after.providers.get('prov-1');
    expect(providerRow).toBeDefined();
    restored.beforeApply = () => {
      restored.seedTarget('m01b_tgt', {
        providers: new Map([['prov-1', { ...providerRow, name: 'CORRUPTED' }]])
      });
    };
    await expect(
      runLegacyModelCatalogImport(restored, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply',
        planDigest: restoredDry.planDigest
      })
    ).rejects.toMatchObject({ code: 'verify_failed' });
    const corrupted = await restored.readTargetInventory('m01b_tgt');
    expect(corrupted.providers.get('prov-1')?.['name']).toBe('CORRUPTED');
  });

  it('blocks duplicate active keys in the source snapshot and extra target unique-index occupants', async () => {
    const duplicates = new InMemoryLegacyImportStore();
    duplicates.seedSource('m01b_src', {
      providers: new Map([
        ['prov-1', provider()],
        ['prov-2', provider({ id: 'prov-2', name: 'Other' })]
      ]),
      models: new Map([['model-1', model()]]),
      routes: new Map([['route-1', route()]]),
      grants: new Map([['grant-1', grant()]])
    });
    const duplicatePlan = await runLegacyModelCatalogImport(duplicates, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(duplicatePlan.applyBlocked).toBe(true);
    expect(duplicatePlan.rules.some((rule) => rule.code === 'unique_key')).toBe(true);
    await expect(
      runLegacyModelCatalogImport(duplicates, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply',
        planDigest: duplicatePlan.planDigest
      })
    ).rejects.toMatchObject({ code: 'unique_key' });
    expect(duplicates.targetCounts('m01b_tgt').providers).toBe(0);

    const extras = seededStore();
    extras.seedTarget('m01b_tgt', {
      providers: new Map([['prov-extra', provider({ id: 'prov-extra', name: 'Extra occupant' })]]),
      models: new Map([
        ['model-extra', model({ id: 'model-extra', display_name: 'Extra occupant' })]
      ]),
      routes: new Map([['route-extra', route({ id: 'route-extra', protocol: 'openai.chat' })]]),
      grants: new Map([['grant-extra', grant({ id: 'grant-extra' })]])
    });
    const extraPlan = await runLegacyModelCatalogImport(extras, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(extraPlan.applyBlocked).toBe(true);
    expect(
      extraPlan.rules.filter((rule) => rule.code === 'unique_key').length
    ).toBeGreaterThanOrEqual(4);
    await expect(
      runLegacyModelCatalogImport(extras, {
        sourceSchema: 'm01b_src',
        targetSchema: 'm01b_tgt',
        mode: 'apply',
        planDigest: extraPlan.planDigest
      })
    ).rejects.toMatchObject({ code: 'unique_key' });
    expect(extras.targetCounts('m01b_tgt')).toEqual({
      providers: 1,
      models: 1,
      routes: 1,
      grants: 1
    });
  });

  it('reports tenant-mismatched parents as dangling_fk', async () => {
    const store = new InMemoryLegacyImportStore();
    store.seedSource('m01b_src', {
      providers: new Map([['prov-1', provider()]]),
      models: new Map([['model-1', model({ tenant_id: 't2' })]]),
      routes: new Map([['route-1', route()]]),
      grants: new Map([['grant-1', grant()]])
    });
    const dry = await runLegacyModelCatalogImport(store, {
      sourceSchema: 'm01b_src',
      targetSchema: 'm01b_tgt'
    });
    expect(dry.applyBlocked).toBe(true);
    expect(
      dry.rules.some((rule) => rule.code === 'dangling_fk' && rule.ids.includes('model-1'))
    ).toBe(true);
  });
});

describe('M01b ledger SQL candidate', () => {
  it('matches the TypeScript ledger DDL used by the PostgreSQL adapter', () => {
    const sql = readFileSync(resolve('migrations/0039_model_catalog_import.sql'), 'utf8');
    expect(sql).toContain('model_catalog_import_batches');
    expect(sql).toContain('model_catalog_import_checkpoints');
    expect(sql).toContain('snapshot_digest');
    expect(sql).toContain('plan_digest');
    expect(sql).toContain('owner_marker');
    for (const token of [
      'model_catalog_import_batches',
      'model_catalog_import_checkpoints',
      'transform_version',
      'written_counts',
      'verified_counts'
    ]) {
      expect(sql).toContain(token);
      expect(IMPORT_LEDGER_SQL).toContain(token);
    }
  });
});
