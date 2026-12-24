import { OFFICE_USE_WRITING_GUIDANCE } from './writing-guidance.js';
import type {
  PluginOperation,
  PluginOperationContext,
  PluginOperationExecutor
} from '@keeco/agent-runtime';
import { documentDigest, type DocumentActor } from '@keeco/document/portable';

import { officeOperationActivities } from './session-activity.js';
import {
  FORMATS,
  OfficeService,
  OPERATIONS,
  OFFICE_REPLY_GUIDANCE,
  OFFICE_CREATE_GUIDANCE,
  PPTX_INSERT_SLIDE_GUIDANCE,
  SOURCE_EDIT_GUIDANCE,
  isMutation,
  type OfficeInvocationContext,
  type Operation
} from '@keeco/office/portable';
/**
 * P14-5b — the Office adapter for the E01 plugin execution seam
 * (`agent-runtime/execution/plugin-target.ts`). Everything the model can
 * influence is the JSON arguments; principal, installation identity,
 * cancellation and the idempotency key all come from the core-sealed
 * `PluginOperationContext` and are never read from tool input.
 *
 * The store is a REQUIRED real Document authority — there is no in-memory
 * fallback here. Composition roots that cannot supply one must refuse to
 * create the executor.
 */

import {
  OFFICE_PLUGIN_KEY,
  type OfficeExecutorOptions,
  type OfficeExecutorRuntime,
  type OfficeInvocationPort,
  type OfficeExecutorBinding
} from '../../libraries/documents/authorization.js';
export * from '../../libraries/documents/authorization.js';
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Maps the trusted plugin context onto the Office service context. The plugin
 * path is a MODEL invocation (legacy semantics: models cannot self-approve
 * proposals — confirm is a human operation on the host path). Sealed human
 * review scopes are host payload facts; E01's context does not carry them
 * yet, so this path runs as a plain actor invoke exactly like the legacy
 * empty-grants MCP dispatch, never widening authorization.
 */
function officeContextOf(
  operation: Operation,
  context: PluginOperationContext
): {
  office: OfficeInvocationContext;
  key: string;
} {
  const { invocation, installation, attempt } = context;
  if (!installation)
    throw new Error('office: plugin operation requires the sealed installation pin');
  if (invocation.principal.subjectKind !== 'user' && invocation.principal.subjectKind !== 'service')
    throw new Error('office: plugin invocation has no verifiable principal');
  const actor: DocumentActor = {
    tenantId: invocation.principal.tenantId,
    userId: invocation.principal.subjectId
  };
  // Recovery creates a new attempt for the SAME logical call. Keep its key
  // stable so a committed document mutation is replayed, never duplicated.
  const key = `office-${documentDigest(
    Buffer.from(`${invocation.runId}\u0000${invocation.callId}`, 'utf8')
  ).slice(0, 40)}`;
  return {
    office: {
      actor,
      installationId: installation.installationId,
      callId: invocation.callId,
      turnId: attempt.attemptId,
      source: 'model',
      ...(context.signal ? { signal: context.signal } : {})
    },
    key: isMutation(operation) ? key : ''
  };
}

async function runOfficeOperation(
  service: OfficeInvocationPort,
  operation: Operation,
  context: PluginOperationContext
): Promise<Record<string, unknown>> {
  const { office, key } = officeContextOf(operation, context);
  const args = context.input['arguments'];
  if (!isPlainObject(args)) throw new Error('office: operation arguments must be an object');
  const body = JSON.stringify(args);
  const result = await service.invokeWithContext(office, operation, body, key);
  if (!isPlainObject(result)) throw new Error('office: service returned a non-object result');
  return result;
}

export function createOfficePluginExecutor(options: OfficeExecutorOptions): OfficeExecutorRuntime {
  if (!options.store) throw new Error('office: executor requires the real DocumentStore');
  const service = new OfficeService({
    store: options.store,
    attachments: options.attachments,
    compute: options.compute,
    installationAuthorizer: options.installationAuthorizer,
    ...(options.templates ? { templates: options.templates } : {})
  });
  const executor = officeExecutor(service, options.pluginKey, options.version);
  return {
    executor,
    service,
    close: () => service.close()
  };
}

/** Binds Agent tool calls to an already mounted Cordis Office service. */
export function createOfficePluginExecutorForHost(
  service: OfficeInvocationPort,
  options: Pick<OfficeExecutorOptions, 'pluginKey' | 'version'> = {}
): OfficeExecutorBinding {
  return {
    executor: officeExecutor(service, options.pluginKey, options.version),
    service
  };
}

function officeExecutor(
  service: OfficeInvocationPort,
  pluginKey = OFFICE_PLUGIN_KEY,
  version = '1.1.0'
): PluginOperationExecutor {
  const operations: PluginOperation[] = OPERATIONS.map((name) => ({
    name,
    ...(Object.hasOwn(officeOperationActivities, name)
      ? { activity: officeOperationActivities[name]! }
      : {}),
    // Office effects are first-party: every mutation commits through the
    // Document receipt authority (replay-safe by construction), reads touch
    // nothing. No Office operation leaves an unobservable external effect —
    // export publishes through the attachments port and only reports success
    // after the publish returned — so none of them settles as
    // external-unknown; if a future attachments adapter cannot observe its
    // terminal state, that adapter (not this executor) must surface it via
    // agent-runtime's externalEffectUnknown instead of a plain record.
    sideEffect: isMutation(name) ? 'idempotent' : 'none',
    handler: (context) => runOfficeOperation(service, name, context)
  }));
  return {
    pluginKey,
    version,
    description:
      OFFICE_CREATE_GUIDANCE +
      ' ' +
      OFFICE_USE_WRITING_GUIDANCE +
      ' ' +
      OFFICE_REPLY_GUIDANCE +
      ' ' +
      PPTX_INSERT_SLIDE_GUIDANCE +
      ' ' +
      SOURCE_EDIT_GUIDANCE,
    inputSchema: {
      type: 'object',
      properties: {
        arguments: {
          type: 'object',
          description:
            'Use only fields accepted by the selected operation. capabilities: {}; create: {title,format,theme?,template?,variant?}; inspect: {documentId}; compose: {documentId,baseVersion,baseDigest,plan}; transact: {documentId,baseVersion,baseDigest,commands}; export: {documentId}. create.title determines the filename; the format extension is added automatically. template is {templateId, revisionId?}. variant recolors a shipped theme and is refused for a content template or an unknown id. Set the document heading separately in compose.plan. compose edits an existing file; it does not create one or change its format. Use documentId, version and digest from the latest actual receipt. Never supply principal, tenant or installation fields.',
          properties: {
            title: {
              type: 'string',
              description:
                'For create: filename stem (the format extension is added). For code only, supply the complete source filename including its supported extension, such as app.ts.'
            },
            format: {
              type: 'string',
              enum: Object.values(FORMATS)
                .filter((format) => format.available && format.creatable)
                .map((format) => format.name),
              description:
                'For create only: text for .txt/plain text, markdown for .md, code for source code (not .txt/.md), docx for Word, xlsx for spreadsheets, pptx for slides. Choose explicitly; omission uses the legacy pptx default.'
            },
            theme: {
              type: 'string',
              description:
                'Optional shipped theme id for create. Presentation, Word and Excel each use the matching file.'
            },
            template: {
              type: 'object',
              additionalProperties: false,
              required: ['templateId'],
              properties: {
                templateId: { type: 'string' },
                revisionId: { type: 'string' }
              },
              description:
                'Optional template for create. Replaces the saved default theme. Pass variant only when this template is a shipped theme.'
            },
            variant: {
              type: 'string',
              description:
                'Optional color id from the chosen shipped theme. It only changes colors. Refused for a content template or an unknown id. Omit it to keep the file colors.'
            },
            documentId: {
              type: 'string',
              description: 'Exact documentId returned by create, open or inspect.'
            },
            targetVersion: {
              type: 'integer',
              minimum: 1,
              description:
                'For inspect/render/export only: exact saved revision, copied from authorized documentVersion metadata. Omit for the current head. Do not use version/versionRef or open another copy.'
            },
            baseVersion: {
              type: 'integer',
              minimum: 1,
              description:
                'Latest observed version; required with baseDigest for mutations of an existing file.'
            },
            baseDigest: {
              type: 'string',
              description: 'Latest observed digest, copied unchanged from the actual receipt.'
            },
            commands: {
              type: 'array',
              items: { type: 'object' },
              description:
                'For transact: command batch matching this file format. Discover command schemas through capabilities.'
            },
            plan: {
              type: 'object',
              description:
                'For Word create or compose. Use replaceExisting:true inside the plan only for a whole rewrite with compose. Word plan: {kind:"docx",title:"Document heading",blocks:[{type:"paragraph",text:"Actual body",style:"Normal"}]}. Use type:"table",rows:[["A","B"]] for Word tables. Presentation plans use the PPTX composition contract.'
            }
          }
        }
      },
      required: ['arguments']
    },
    operations
  };
}
