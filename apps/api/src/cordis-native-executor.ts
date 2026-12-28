import {
  executeAdmittedNativeTool,
  nativeInvocation,
  WebsiteAdmissionError
} from './cordis-native-services.js';
import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';
import { createHash } from 'node:crypto';
import { externalEffectUnknown, type PluginOperationExecutorResolver } from '@keeco/agent-runtime';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import { ToolCallId } from '@keeco/harness/runtime/types';
import type { NativeTextOptions } from './cordis-native-text.js';

export const nativePluginKey = (installationId: string) => `native-${installationId}`;
const validator = new Ajv({ strict: true, allowUnionTypes: true, allErrors: true });
addFormats(validator);
const digest = (value: unknown) =>
  `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

/** No cached registry: every lookup projects the actual live generation. */
export function nativeCapability(
  options: Pick<NativeTextOptions, 'bootstrap'>,
  installationId: string
) {
  const generation = options.bootstrap.installationGeneration(installationId);
  const snapshot = generation?.snapshot(false);
  if (!generation || snapshot?.state !== 'active' || snapshot.admissionClosed) return null;
  const tools = generation.internalContext().get('tools') as ToolRuntime;
  const schemas = tools.schemas().sort((a, b) => a.name.localeCompare(b.name));
  if (!schemas.length) return null;
  const operations = schemas.map((schema) => {
    const effect = tools.get(schema.name)?.sideEffect;
    return {
      ...schema,
      outputSchema: tools.get(schema.name)!.output.schema,
      sideEffect:
        effect === 'none' || effect === 'idempotent' ? effect : ('external-unknown' as const)
    };
  });
  const activities = Object.fromEntries(
    schemas.flatMap(({ name }) => {
      const activity = tools.activityOf(tools.get(name)!);
      return activity ? [[name, activity] as const] : [];
    })
  );
  return {
    generation,
    tools,
    operations,
    activities,
    schemaDigest: digest(operations),
    version: `cordis:${digest(operations).slice(7, 39)}`
  };
}

/** Durable ownership is checked at catalog/bind/admission and again at dispatch. */
export async function ownedNativePlugin(options: NativeTextOptions, tenantId: string, id: string) {
  const installation = await options.lifecycle.store.findInstallation(tenantId, id);
  if (
    !installation ||
    installation.revokedAt ||
    installation.scopeKind !== 'tenant' ||
    installation.desiredState !== 'enabled'
  )
    return null;
  const pkg = await options.lifecycle.store.findPackage(tenantId, installation.packageId);
  if (
    !pkg ||
    pkg.status !== 'available' ||
    pkg.trust !== 'trusted' ||
    !pkg.contentDigest ||
    !Array.isArray(pkg.manifest['entries'])
  )
    return null;
  const generation = options.bootstrap.installationGeneration(id);
  const snapshot = generation?.snapshot(false);
  if (!generation || snapshot?.state !== 'active' || snapshot.admissionClosed) return null;
  const association = await options.pool.query(
    `SELECT 1 FROM plugin_instance_associations a
     JOIN plugin_installations i ON i.id=a.installation_id
     WHERE i.id=$1 AND i.tenant_id=$2 AND i.effective_version=$3 AND a.effective_version=i.effective_version AND i.desired_state='enabled'
       AND a.owner_id=$4 AND a.generation_id=$5 AND a.publication_id=$6 AND a.state='active'
       AND EXISTS (SELECT 1 FROM plugin_management_operations op WHERE op.installation_id=i.id
         AND op.result_kind='applied' AND op.settled_at IS NOT NULL AND op.outcome->>'effectivePublicationId'=$6)`,
    [
      id,
      tenantId,
      installation.effectiveVersion ?? installation.controlVersion,
      options.bootstrap.ownerId,
      generation.id,
      generation.publicationId
    ]
  );
  return association.rowCount ? { installation, pkg, generation } : null;
}

export function nativeExecutorResolver(
  options: NativeTextOptions,
  accepts: (installationId: string) => boolean = () => true
): PluginOperationExecutorResolver {
  return governedNativeExecutorResolver({
    bootstrap: options.bootstrap,
    accepts,
    owned: (actor, id) => ownedNativePlugin(options, actor.tenantId, id)
  });
}

/** One dispatch implementation for Bundle installations and host compositions: lease, admission,
 * original Run identity, model gateway and tool pipeline remain owned by the existing Harness. */
export function governedNativeExecutorResolver(options: {
  bootstrap: NativeTextOptions['bootstrap'];
  withWebsite?<T>(dispatch: () => Promise<T>): Promise<T>;
  accepts?(installationId: string): boolean;
  owned(
    actor: { tenantId: string; subjectId: string; subjectKind: 'user' | 'service' },
    id: string
  ): ReturnType<typeof ownedNativePlugin>;
}): PluginOperationExecutorResolver {
  const withWebsite = options.withWebsite ?? ((dispatch) => dispatch());
  return {
    resolve(key) {
      if (!key.startsWith('native-')) return null;
      const installationId = key.slice('native-'.length);
      if (options.accepts && !options.accepts(installationId)) return null;
      const capability = nativeCapability(options, installationId);
      if (!capability) return null;
      return {
        pluginKey: key,
        version: capability.version,
        description: 'Cordis 原生插件工具；参数按 operation 对应的 arguments schema 提交。',
        inputSchema: {
          type: 'object',
          properties: { arguments: { type: 'object' } },
          required: ['arguments'],
          oneOf: capability.operations.map((op) => ({
            type: 'object',
            properties: { operation: { const: op.name }, arguments: op.parameters },
            required: ['operation', 'arguments'],
            additionalProperties: false
          }))
        },
        operations: capability.operations.map((op) => ({
          name: op.name,
          sideEffect: op.sideEffect,
          ...(Object.hasOwn(capability.activities, op.name)
            ? { activity: capability.activities[op.name]! }
            : {}),
          async handler(context) {
            const pin = context.installation;
            const owned = await options.owned(context.invocation.principal, installationId);
            const current = nativeCapability(options, installationId);
            if (
              !pin ||
              !owned ||
              !current ||
              pin.installationId !== installationId ||
              pin.installationControlVersion !==
                (owned.installation.effectiveVersion ?? owned.installation.controlVersion) ||
              pin.packageDigest !== owned.pkg.digest ||
              pin.packageVersion !== owned.pkg.version ||
              pin.packageKey !== owned.pkg.packageKey ||
              context.invocation.tool?.publicationId !== owned.generation.publicationId ||
              context.invocation.tool?.capabilityVersion !== capability.version ||
              current.schemaDigest !== capability.schemaDigest ||
              current.generation.id !== capability.generation.id
            )
              throw new Error('native_plugin_binding_changed');
            const args = context.input['arguments'];
            if (
              !args ||
              typeof args !== 'object' ||
              Array.isArray(args) ||
              Object.keys(context.input).some(
                (name) => name !== 'operation' && name !== 'arguments'
              )
            )
              throw new Error('native_plugin_input_invalid');
            const validate = validator.compile(op.parameters);
            if (!validate(args)) throw new Error('native_plugin_input_invalid');
            const lease = await options.bootstrap.acquire({
              generationId: owned.generation.id,
              publicationId: owned.generation.publicationId,
              bindingId: context.invocation.bindingDigest!,
              kind: 'tool'
            });
            const invocationLifetime = new AbortController();
            let dispatched = false;
            let permissionDenied = false;
            try {
              const signal = AbortSignal.any([
                lease.cancellation.signal,
                invocationLifetime.signal,
                ...(context.signal ? [context.signal] : [])
              ]);
              signal.throwIfAborted();
              const result = await nativeInvocation.run(
                {
                  invocation: context.invocation,
                  onPermissionDenied: () => {
                    permissionDenied = true;
                  },
                  operation: { name: op.name, argumentsJson: JSON.stringify(args) },
                  installationId,
                  publicationId: owned.generation.publicationId,
                  signal
                },
                () =>
                  withWebsite(() => {
                    dispatched = true;
                    return executeAdmittedNativeTool(
                      current.tools,
                      {
                        tenantId: context.invocation.principal.tenantId,
                        installationId,
                        publicationId: owned.generation.publicationId
                      },
                      {
                        callId: ToolCallId(context.invocation.callId),
                        name: op.name,
                        arguments: args,
                        signal,
                        authority: {
                          tenantId: context.invocation.principal.tenantId,
                          workspaceId: context.invocation.principal.workspaceId,
                          subjectId: context.invocation.principal.subjectId,
                          runId: context.invocation.runId,
                          callId: context.invocation.callId,
                          installationId,
                          publicationId: owned.generation.publicationId,
                          idempotencyKey: `${context.invocation.runId}:${context.invocation.callId}`,
                          modelProvider: 'keeco',
                          modelIdentifier: context.invocation.modelIdentifier ?? ''
                        }
                      }
                    );
                  })
              );
              if (result.isError) throw new Error('native_plugin_execution_failed');
              return result.value !== null &&
                typeof result.value === 'object' &&
                !Array.isArray(result.value)
                ? (result.value as Record<string, unknown>)
                : { value: result.value, content: result.content };
            } catch (error) {
              if (permissionDenied)
                throw new Error('此操作需要授权，请在插件详情核对账号、权限与所选资源。', {
                  cause: error
                });
              if (!dispatched && error instanceof WebsiteAdmissionError) throw error;
              if (dispatched && op.sideEffect !== 'none')
                return externalEffectUnknown('Native tool did not confirm its external outcome.');
              throw new Error('native_plugin_execution_failed', { cause: error });
            } finally {
              invocationLifetime.abort(new Error('原生调用已结束。'));
              await lease.release();
            }
          }
        }))
      };
    }
  };
}
