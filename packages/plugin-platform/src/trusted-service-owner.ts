import { createHash, verify, type KeyObject } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { compileFunction, createContext } from 'node:vm';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import {
  StandardPluginError,
  type StandardActor,
  type StandardResourceContext,
  type StandardResourceOwner
} from './standard-types.js';
import type { StandardPluginService } from './standard-service.js';

const descriptor = z.strictObject({
  abi: z.literal('keeco.trusted-service.v1'),
  entry: z.literal('service.js'),
  sourceDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  publisher: z.string().min(1),
  signature: z.string(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  name: z.string().min(1)
});
export function trustedServiceSignaturePayload(
  value: Omit<z.infer<typeof descriptor>, 'signature'>
): Buffer {
  return Buffer.from(
    JSON.stringify([
      value.abi,
      value.name,
      value.version,
      value.entry,
      value.sourceDigest,
      value.publisher
    ])
  );
}
export interface TrustedServiceInstance {
  invoke(input: unknown, signal: AbortSignal): Promise<unknown>;
  dispose(): Promise<void>;
}
export interface TrustedServicePin {
  id: string;
  runId: string;
  actor: StandardActor;
  context: StandardResourceContext;
  config: Record<string, unknown>;
  configDigest: string;
}
const digest = (bytes: Uint8Array | string) =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const denied = () =>
  new StandardPluginError('unauthorized', 'Trusted service binding is not currently authorized');

/** Only explicitly trusted first-party publishers. VM is a packaging boundary, NOT a sandbox for hostile code.
 * Installed admission and run instances have separate ownership: upgrading admission never swaps a run's code. */
export class TrustedServiceOwner implements StandardResourceOwner {
  private readonly instances = new Map<string, Promise<TrustedServiceInstance>>();
  private closed = false;
  private readonly active = new Set<Promise<unknown>>();
  constructor(
    private readonly db: SqliteDatabase,
    private readonly options: {
      publisher(key: string): KeyObject | null;
      read(context: StandardResourceContext, artifactId: string): Promise<Uint8Array>;
      ports(pin: TrustedServicePin): Record<string, unknown>;
      service(): StandardPluginService;
      /** Recheck the real run owner/liveness, independent of model input. */
      authorizeRun(actor: StandardActor, runId: string): Promise<boolean>;
      /** Trusted run ledger only: preserve admission-time code for queued/recovered runs. */
      sealedContext?(actor: StandardActor, runId: string): Promise<StandardResourceContext | null>;
    }
  ) {}
  static async open(
    db: SqliteDatabase,
    options: ConstructorParameters<typeof TrustedServiceOwner>[1]
  ) {
    await db.coordinate('trusted-service:initialize', async () => {
      await applyDomainMigrations(db, 'trusted-service', [
        {
          version: 1,
          statements: [
            {
              sql: 'CREATE TABLE trusted_service_acquisitions(acquisition_key TEXT PRIMARY KEY,id TEXT NOT NULL,context TEXT NOT NULL,released INTEGER NOT NULL)'
            },
            {
              sql: 'CREATE TABLE trusted_service_runs(run_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,subject_id TEXT NOT NULL,pin TEXT NOT NULL,closed INTEGER NOT NULL)'
            }
          ]
        },
        {
          version: 2,
          statements: [
            {
              sql: 'CREATE INDEX IF NOT EXISTS trusted_service_runs_open_idx ON trusted_service_runs(run_id) WHERE closed=0'
            }
          ]
        }
      ]);
    });
    return new TrustedServiceOwner(db, options);
  }
  private async code(context: StandardResourceContext) {
    const value = descriptor.parse(context.component.descriptor);
    if (value.name !== context.component.name)
      throw new StandardPluginError('invalid_package', 'Service name mismatch');
    const publisher = this.options.publisher(value.publisher);
    if (
      !publisher ||
      publisher.asymmetricKeyType !== 'ed25519' ||
      !verify(
        null,
        trustedServiceSignaturePayload(value),
        publisher,
        Buffer.from(value.signature, 'base64')
      )
    )
      throw new StandardPluginError(
        'invalid_package',
        'First-party publisher signature is not trusted'
      );
    const asset = context.assets.find((a) => a.path === value.entry);
    if (!asset || asset.digest !== value.sourceDigest)
      throw new StandardPluginError('invalid_package', 'Service code pin mismatch');
    const bytes = await this.options.read(context, asset.artifactId);
    if (bytes.byteLength > 2 * 1024 * 1024 || digest(bytes) !== value.sourceDigest)
      throw new StandardPluginError('asset_unavailable', 'Service bytes changed');
    // Closure has no require/process or external module resolver. Bundle dependencies at publication.
    return compileFunction(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      ['ports', 'config'],
      {
        filename: `${value.name}@${value.version}`,
        parsingContext: createContext(Object.create(null)),
        importModuleDynamically: async () => {
          throw new Error('trusted_service_external_import_denied');
        }
      }
    );
  }
  async acquire(context: StandardResourceContext) {
    if (this.closed || context.component.kind !== 'trusted-service')
      throw new Error('trusted_service_unavailable');
    await this.code(context); // Verify bytes and syntax before claiming admission.
    return this.db.coordinate(`trusted-acquisition:${context.acquisitionKey}`, async () => {
      const row = (
        await this.db.query('SELECT * FROM trusted_service_acquisitions WHERE acquisition_key=?', [
          context.acquisitionKey
        ])
      ).rows[0];
      if (row) {
        if (Number(row.released) || String(row.context) !== JSON.stringify(context))
          throw new Error('trusted_service_acquisition_fenced');
        return { resourceId: String(row.id), acquisitionKey: context.acquisitionKey };
      }
      const id = newEntityId();
      await this.db.transaction([
        {
          sql: 'INSERT INTO trusted_service_acquisitions VALUES(?,?,?,0)',
          params: [context.acquisitionKey, id, JSON.stringify(context)]
        }
      ]);
      return { resourceId: id, acquisitionKey: context.acquisitionKey };
    });
  }
  async release(context: StandardResourceContext) {
    await this.db.coordinate(`trusted-acquisition:${context.acquisitionKey}`, () =>
      this.db.transaction([
        {
          sql: 'INSERT INTO trusted_service_acquisitions VALUES(?,?,?,1) ON CONFLICT(acquisition_key) DO UPDATE SET released=1',
          params: [context.acquisitionKey, newEntityId(), JSON.stringify(context)]
        }
      ])
    );
  }
  async bind(
    actor: StandardActor,
    installationId: string,
    runId: string,
    config: Record<string, unknown> = {}
  ): Promise<TrustedServicePin> {
    if (this.closed || !(await this.options.authorizeRun(actor, runId))) throw denied();
    if (!isDeepStrictEqual(config, JSON.parse(JSON.stringify(config))))
      throw new Error('trusted_service_config_not_json');
    return this.db.coordinate(`trusted-run:${runId}`, async () => {
      const existing = await this.load(actor, runId);
      if (existing) {
        if (
          existing.context.installationId !== installationId ||
          existing.configDigest !== digest(JSON.stringify(config))
        )
          throw new Error('trusted_service_run_already_bound');
        await this.authorize(existing);
        return existing;
      }
      const sealed = await this.options.sealedContext?.(actor, runId);
      if (this.options.sealedContext && !sealed) throw denied();
      if (sealed) {
        if (sealed.installationId !== installationId || !isDeepStrictEqual(sealed.actor, actor))
          throw denied();
        const pin: TrustedServicePin = {
          id: newEntityId(),
          runId,
          actor: structuredClone(actor),
          context: sealed,
          config: structuredClone(config),
          configDigest: digest(JSON.stringify(config))
        };
        await this.authorize(pin);
        await this.db.transaction([
          {
            sql: 'INSERT INTO trusted_service_runs VALUES(?,?,?,?,0)',
            params: [runId, actor.tenantId, actor.subjectId, JSON.stringify(pin)]
          }
        ]);
        return pin;
      }
      const service = this.options.service(),
        snapshot = await service.inspect(actor, installationId);
      const component = snapshot.revision.components.find((c) => c.kind === 'trusted-service');
      if (!component) throw new Error('trusted_service_component_missing');
      const context = await service.authorizeComponent(
        actor,
        installationId,
        component.id,
        snapshot.installation.controlVersion,
        snapshot.revision.digest
      );
      const pin: TrustedServicePin = {
        id: newEntityId(),
        runId,
        actor: structuredClone(actor),
        context,
        config: structuredClone(config),
        configDigest: digest(JSON.stringify(config))
      };
      await this.code(context);
      await service.authorizeComponent(
        actor,
        installationId,
        component.id,
        context.controlVersion,
        context.revisionDigest
      );
      await this.db.transaction([
        {
          sql: 'INSERT INTO trusted_service_runs VALUES(?,?,?,?,0)',
          params: [runId, actor.tenantId, actor.subjectId, JSON.stringify(pin)]
        }
      ]);
      return pin;
    });
  }
  async binding(actor: StandardActor, runId: string): Promise<TrustedServicePin> {
    const pin = await this.load(actor, runId);
    if (!pin) throw denied();
    await this.authorize(pin);
    return pin;
  }
  private async load(actor: StandardActor, runId: string): Promise<TrustedServicePin | null> {
    const row = (
      await this.db.query(
        'SELECT pin,tenant_id,subject_id,closed FROM trusted_service_runs WHERE run_id=?',
        [runId]
      )
    ).rows[0];
    if (!row) return null;
    if (
      Number(row.closed) ||
      row.tenant_id !== actor.tenantId ||
      row.subject_id !== actor.subjectId
    )
      throw denied();
    const pin = JSON.parse(String(row.pin)) as TrustedServicePin;
    if (pin.actor.subjectKind !== actor.subjectKind) throw denied();
    return pin;
  }
  private async authorize(pin: TrustedServicePin) {
    if (this.closed || !(await this.options.authorizeRun(pin.actor, pin.runId))) throw denied();
    const service = this.options.service();
    await service.assertAction(pin.actor, 'invoke', {
      installationId: pin.context.installationId,
      componentId: pin.context.component.id
    });
    const { installation, control } = await service.inspect(pin.actor, pin.context.installationId);
    if (
      installation.desiredState !== 'enabled' ||
      !['active', 'partially_active'].includes(installation.observedState) ||
      !control.acquisitions.some(
        (value) =>
          value.componentId === pin.context.component.id && !value.released && value.resourceId
      )
    )
      throw denied();
    // Recheck publisher revocation and immutable bytes on every invocation, including cached instances.
    await this.code(pin.context);
  }
  invoke(actor: StandardActor, runId: string, input: unknown, signal: AbortSignal) {
    if (this.closed) return Promise.reject(denied());
    const work = this.db.coordinate(`trusted-invoke:${runId}`, () =>
      this.invokeWithin(actor, runId, input, signal)
    );
    this.active.add(work);
    void work.then(
      () => this.active.delete(work),
      () => this.active.delete(work)
    );
    return work;
  }
  private async invokeWithin(
    actor: StandardActor,
    runId: string,
    input: unknown,
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const pin = await this.load(actor, runId);
    if (!pin) throw denied();
    await this.authorize(pin);
    let instance = this.instances.get(runId);
    if (!instance) {
      instance = (async () => {
        const factory = await this.code(pin.context);
        const ports = Object.fromEntries(
          Object.entries(this.options.ports(pin)).map(([name, port]) => {
            if (typeof port !== 'function') throw new Error('trusted_service_port_invalid');
            return [
              name,
              async (...args: unknown[]) => {
                await this.authorize(pin);
                const result: unknown = await port(...args);
                await this.authorize(pin);
                return result;
              }
            ];
          })
        );
        const service = (await factory(
          Object.freeze(ports),
          structuredClone(pin.config)
        )) as TrustedServiceInstance;
        if (typeof service?.invoke !== 'function' || typeof service?.dispose !== 'function')
          throw new Error('trusted_service_abi_invalid');
        return service;
      })();
      this.instances.set(runId, instance);
      instance.catch(() => {
        if (this.instances.get(runId) === instance) this.instances.delete(runId);
      });
    }
    const service = await instance;
    await this.authorize(pin);
    signal.throwIfAborted();
    const result = await service.invoke(structuredClone(input), signal);
    await this.authorize(pin);
    signal.throwIfAborted();
    return result;
  }
  async finish(actor: StandardActor, runId: string) {
    return this.db.coordinate(`trusted-invoke:${runId}`, async () => {
      await this.load(actor, runId);
      const instance = this.instances.get(runId);
      if (instance) {
        await (await instance).dispose();
        this.instances.delete(runId);
      }
      await this.db.transaction([
        {
          sql: 'UPDATE trusted_service_runs SET closed=1 WHERE run_id=? AND tenant_id=? AND subject_id=?',
          params: [runId, actor.tenantId, actor.subjectId]
        }
      ]);
    });
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.active]);
    const failures: unknown[] = [];
    for (const [id, pending] of this.instances) {
      try {
        await (await pending).dispose();
        this.instances.delete(id);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'trusted_service_release_unconfirmed');
  }
}

/** Natural owner references: retention changes atomically with acquisition/run state.
 * Compose with the ArtifactService's other retainers; do not maintain a second reference ledger. */
export function trustedServiceArtifactRetainer(db: SqliteDatabase) {
  return {
    async retained(fact: { artifactId: string; digest: string | null; blobKey: string | null }) {
      const rows = await db.query(
        `SELECT 1 FROM (
      SELECT json_extract(a.value,'$.artifactId') AS artifact_id,json_extract(a.value,'$.digest') AS digest
      FROM trusted_service_acquisitions s,json_each(s.context,'$.assets') a WHERE s.released=0
      UNION ALL
      SELECT json_extract(a.value,'$.artifactId'),json_extract(a.value,'$.digest')
      FROM trusted_service_runs s,json_each(s.pin,'$.context.assets') a WHERE s.closed=0
    ) WHERE artifact_id=? OR (? IS NOT NULL AND digest=?) LIMIT 1`,
        [fact.artifactId, fact.digest, fact.digest]
      );
      return rows.rows.length > 0;
    }
  };
}
