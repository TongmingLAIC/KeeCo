import type {
  PluginOperation,
  PluginOperationContext,
  PluginOperationExecutor
} from '@keeco/agent-runtime';
import {
  documentDigest,
  type DocumentActor,
  type DocumentAttachmentsPort,
  type DocumentStore
} from '@keeco/document/portable';
import type { Pool } from 'pg';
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
  type AttachmentsPort,
  type InstallationAuthorizationRequest,
  type InstallationAuthorizer,
  type OfficeInvocationContext,
  type OfficeServiceOptions,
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

/** Registration key on the plugin execution target (`plugin.<pluginKey>`). */
export const OFFICE_PLUGIN_KEY = 'keeco-office';

/**
 * The deployment installation identity of first-party Office — the value the
 * frontend `invokeOffice` path sends (`src/client/shared/api/office.ts`) and
 * the one identity a first-party authorizer pins.
 */
export const OFFICE_DEPLOYMENT_INSTALLATION = 'deployment:keeco.office.office';

export function isOfficeOperation(value: string): value is Operation {
  return (OPERATIONS as readonly string[]).includes(value);
}

export interface FirstPartyOfficeAuthorizerOptions {
  /**
   * Exact deployment installation identities this process serves (the
   * frontend HTTP path's `deployment:keeco.office.office`). First-party
   * Office is not a tenant installation — the pinned identity IS the grant,
   * so anything outside these rules is a refusal, never a length-only shape
   * check.
   */
  readonly installations?: readonly string[];
  /**
   * Server-minted identity FAMILIES trusted composition code derives per
   * call (e.g. `collaboration:` for `collaboration:<runId>`). Each prefix is
   * added explicitly by the composition that mints that family; model input
   * can never name one (trusted-context keys refuse `installationId` args).
   */
  readonly installationPrefixes?: readonly string[];
  /**
   * Durable grant verification for installation ids OUTSIDE the pinned set:
   * an agent plugin binding seals the tenant's live plugin-platform
   * installation row (`plugin.<key>` tool facts carry that id), so admission
   * re-reads the grant on EVERY dispatch — disabled, revoked or withdrawn
   * rows refuse at the next call, never only at composition start.
   */
  readonly liveGrant?: (request: InstallationAuthorizationRequest) => Promise<boolean>;
  /**
   * Liveness probe re-evaluated on EVERY dispatch: authorization refuses once
   * the Office host is closed or unmounted — revocation lands on the next
   * dispatch, not only at process start.
   */
  readonly isLive?: () => boolean;
  /** Fail-visible diagnostics — every refusal says why. */
  readonly onRefused?: (reason: string) => void;
}

/**
 * The durable half of {@link firstPartyOfficeAuthorizer}: verifies a sealed
 * plugin-platform installation id is a currently enabled, active, trusted
 * installation of the first-party Office package in the actor's tenant.
 * Mirrors the binding authority's own admission rule (enabled + active +
 * non-revoked row of the package) so the pin the authority seals is exactly
 * the pin this admits — and no free-form identity ever passes.
 */
export function officePluginGrantVerifier(
  pool: Pool,
  packageKey: string = OFFICE_PLUGIN_KEY
): (request: InstallationAuthorizationRequest) => Promise<boolean> {
  return async (request) => {
    const granted = await pool.query(
      `SELECT 1 FROM plugin_installations i
       JOIN plugin_packages p ON p.id = i.package_id AND p.tenant_id = i.tenant_id
       WHERE i.tenant_id=$1 AND i.id=$2
         AND i.revoked_at IS NULL AND i.desired_state='enabled' AND i.observed_state='active'
         AND p.package_key=$3 AND p.trust='trusted' AND p.status='available'`,
      [request.actor.tenantId, request.installationId, packageKey]
    );
    return granted.rowCount === 1;
  };
}

/**
 * First-party Office authorization: the deployment identities are
 * pinned at composition (exact ids plus explicitly declared server-minted
 * families), the operation must be a real Office capability, and a closed
 * host refuses further dispatches. Session identity gates at the HTTP edge
 * and per-document access at the Document store; this layer pins the
 * INSTALLATION, the capability, and liveness — none of it ever comes from
 * tool input.
 */
export function firstPartyOfficeAuthorizer(
  options: FirstPartyOfficeAuthorizerOptions
): InstallationAuthorizer {
  const pinned = new Set(options.installations ?? []);
  const prefixes = [...(options.installationPrefixes ?? [])];
  const mintedFamily = (installationId: string): boolean =>
    prefixes.some((prefix) => installationId.startsWith(prefix));
  return {
    async authorize(request) {
      if (!isOfficeOperation(request.operation)) {
        options.onRefused?.(`operation ${request.operation} is not an Office operation`);
        return false;
      }
      if (
        request.installationId.length === 0 ||
        (!pinned.has(request.installationId) && !mintedFamily(request.installationId))
      ) {
        // Not a composition identity: the only remaining admission path is a
        // durable grant row verified against the live database (B03/V86 —
        // revocation lands on the next dispatch).
        if (!options.liveGrant || !(await options.liveGrant(request))) {
          options.onRefused?.(
            `installation ${request.installationId} is not a pinned first-party Office identity and holds no live grant`
          );
          return false;
        }
      }
      if (options.isLive !== undefined && !options.isLive()) {
        options.onRefused?.('first-party Office host is no longer live; dispatch refused');
        return false;
      }
      return true;
    }
  };
}

export function officeAttachmentMediaTypeOfName(name: string): string {
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (extension === 'svg') return 'image/svg+xml';
  if (extension === 'png') return 'image/png';
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg';
  for (const format of Object.values(FORMATS)) {
    if (format.extension.replace(/^\./, '') === extension) return format.mediaType;
  }
  return 'application/octet-stream';
}

/** Bridge Document Host attachments onto the Office AttachmentsPort. */
export function officeAttachmentsFromDocumentHost(
  host: DocumentAttachmentsPort<Uint8Array>
): AttachmentsPort {
  return {
    ...(host.find
      ? {
          async find(actor: DocumentActor, id: string) {
            const file = await host.find!(actor, id);
            return file
              ? {
                  name: file.name,
                  content: new Uint8Array(file.content),
                  importKey: file.importKey ?? file.id,
                  ...(file.artifactId ? { artifactId: file.artifactId } : {})
                }
              : null;
          }
        }
      : {}),
    async read(actor, id) {
      const file = await host.read(actor, id);
      return {
        name: file.name,
        content: new Uint8Array(file.content),
        importKey: file.importKey ?? file.id,
        ...(file.artifactId ? { artifactId: file.artifactId } : {})
      };
    },
    async publish(actor, id, name, content) {
      const published = await host.publish(actor, {
        id,
        name,
        mediaType: officeAttachmentMediaTypeOfName(name),
        content: new Uint8Array(content)
      });
      // The caller's stable key deduplicates publication. The attachment's
      // persistent identity belongs to the artifact authority, not that key.
      return { id: published.artifactId ?? published.id, name: published.name };
    }
  };
}

export interface OfficeExecutorOptions {
  /** Real DocumentStore (PG or the single-node memory store); required. */
  store: DocumentStore;
  attachments: AttachmentsPort;
  compute: OfficeServiceOptions['compute'];
  installationAuthorizer: InstallationAuthorizer;
  templates?: OfficeServiceOptions['templates'];
  /** Defaults to OFFICE_PLUGIN_KEY. */
  pluginKey?: string;
  /** Capability version the target declares; defaults to '1.1.0'. */
  version?: string;
}

export interface OfficeExecutorRuntime {
  /** Register this in the composition root's trusted executor list. */
  executor: PluginOperationExecutor;
  /** The owned service instance (host-path/test entry; same authority). */
  service: OfficeService;
  /** Owned resource: dispose stops the compute host (store is borrowed). */
  close(): Promise<void>;
}

export type OfficeInvocationPort = Pick<OfficeService, 'invokeWithContext'>;

/** The Agent adapter borrows a Cordis-owned Office service. */
export interface OfficeExecutorBinding {
  executor: PluginOperationExecutor;
  service: OfficeInvocationPort;
}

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
      'Create, read and edit Office documents. Call capabilities for supported formats and commands. For Word, create with a complete plan when possible. If the file still needs content, write it using the format-specific tools. Inspect saved content before reporting completion. ' +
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
                'For compose. Word plan: {kind:"docx",title:"Document heading",replaceExisting:true,blocks:[{type:"paragraph",text:"Actual body",style:"Normal"}]}. Use type:"table",rows:[["A","B"]] for Word tables. Presentation plans use the PPTX composition contract.'
            }
          }
        }
      },
      required: ['arguments']
    },
    operations
  };
}
