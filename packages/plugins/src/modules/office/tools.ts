import { z } from 'zod';
import { documentDigest } from '@keeco/document';
import {
  OFFICE_TOOLS,
  OFFICE_REPLY_GUIDANCE,
  officeOperationArgumentSchema,
  parseInvocation
} from '@keeco/office';
import { sessionToolContext } from '../tool-context.js';
import type { BuiltinToolContribution } from '../types.js';
import { officeOperationActivity } from './session-activity.js';
import { OFFICE_USE_WRITING_GUIDANCE } from './writing.js';
import {
  createOfficePluginExecutorForHost,
  OFFICE_DEPLOYMENT_INSTALLATION,
  type OfficeInvocationPort
} from './executor.js';

/** The same Office service, parser and receipts used by installed plugins and the UI. */
import type { OfficeNativeAuthorizer } from '../../libraries/documents/runtime.js';
export type { OfficeNativeAuthorizer } from '../../libraries/documents/runtime.js';
const officeDefinitions = new WeakMap<
  OfficeInvocationPort,
  ReturnType<typeof buildOfficeToolDefinitions>
>();
export function officeToolDefinitions(host: OfficeInvocationPort) {
  let definitions = officeDefinitions.get(host);
  if (!definitions) {
    definitions = buildOfficeToolDefinitions(host);
    officeDefinitions.set(host, definitions);
  }
  return definitions;
}
function buildOfficeToolDefinitions(host: OfficeInvocationPort) {
  const definition = createOfficePluginExecutorForHost(host).executor;
  if (!definition.inputSchema) throw new Error('office_input_schema_unavailable');
  const argumentSchema = (definition.inputSchema.properties as Record<string, unknown>)
    .arguments as Record<string, unknown>;
  return OFFICE_TOOLS.map((tool) => ({
    id: `office.${tool.name}`,
    operation: tool.name,
    activity: officeOperationActivity(tool.name) ?? 'tool',
    // Publication includes governed model review; the MCP envelope must outlive
    // the service's bounded five-minute window and its receipt settlement.
    ...(tool.name === 'export' ? { executionTimeoutMs: 330_000 } : {}),
    description: `${tool.description} ${OFFICE_REPLY_GUIDANCE}${['create', 'transact'].includes(tool.name) ? ` ${OFFICE_USE_WRITING_GUIDANCE}` : ''}`,
    schema: z
      .object({
        arguments: z
          .fromJSONSchema(
            officeOperationArgumentSchema(
              tool.name,
              argumentSchema.properties as Record<string, unknown>
            )
          )
          .superRefine((args, ctx) => {
            try {
              parseInvocation(tool.name, JSON.stringify(args));
            } catch (error) {
              ctx.addIssue({
                code: 'custom',
                message: error instanceof Error ? error.message : 'office_arguments_invalid'
              });
            }
          })
      })
      .strict(),
    sideEffect: tool.mutation ? ('idempotent' as const) : ('none' as const),
    parallelRead: false
  }));
}

export function officeBuiltinTools(
  host: OfficeInvocationPort,
  authorize?: OfficeNativeAuthorizer
): BuiltinToolContribution[] {
  return officeToolDefinitions(host).map((tool) => ({
    ...tool,
    async run(input, run, signal, dispatch) {
      const context = sessionToolContext(run, dispatch);
      signal?.throwIfAborted();
      const applicationArguments = { arguments: input.arguments };
      const application = await authorize?.(
        run,
        `office.${tool.operation}`,
        applicationArguments,
        dispatch?.native
      );
      const key =
        tool.sideEffect !== 'none'
          ? `office-${documentDigest(Buffer.from(`${run.id}\0${context.callId}`)).slice(0, 40)}`
          : '';
      const result = await host.invokeWithContext(
        {
          actor: { tenantId: context.scope.tenantId, userId: context.actor.id },
          installationId: OFFICE_DEPLOYMENT_INSTALLATION,
          source: 'model',
          ...(application ? { application, applicationArguments } : {}),
          callId: context.callId,
          turnId: run.id,
          ...(signal ? { signal } : {})
        },
        tool.operation,
        JSON.stringify(input.arguments),
        key
      );
      return result as Record<string, unknown>;
    }
  }));
}
