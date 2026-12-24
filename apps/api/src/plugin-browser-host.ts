import type { Plugin } from '@keeco/cordis';
import type {
  BundleHost,
  StandardActor,
  StandardPluginService,
  StandardResourceContext
} from '@keeco/plugin-platform';
import type { MountedWorkflow } from '@keeco/plugins/composition/bindings/browser.workflow';
import type { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Page } from 'playwright';
import { z } from 'zod';
import { nativeInvocation, WebsiteAdmissionError } from './cordis-native-services.js';
import type { PluginEngineCall } from './plugin-engine-host.js';

type BorrowBrowser = <T>(
  call: PluginEngineCall,
  task: (page: unknown, assertCurrent: () => Promise<void>) => Promise<T>
) => Promise<T>;

export const browserReadCatalog = z.object({
  tools: z
    .array(
      z.object({
        name: z.string().min(1),
        request: z.strictObject({
          method: z.literal('GET'),
          path: z
            .string()
            .max(2048)
            .regex(
              /^\/(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*|\{[A-Za-z_]\w*\})(?:\/(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*|\{[A-Za-z_]\w*\}))*\/?$/
            )
        })
      })
    )
    .min(1)
    .max(256)
});
const readArguments = z.strictObject({
  resourceId: z.string().min(1).optional(),
  input: z.record(z.string(), z.union([z.string().min(1).max(2048), z.number()])).default({})
});

function bindPath(template: string, values: z.infer<typeof readArguments>['input']) {
  const used = new Set<string>();
  const path = template.replace(/\{(\w+)\}/g, (_, key: string) => {
    if (!Object.hasOwn(values, key)) throw Error('plugin_browser_parameter_missing');
    used.add(key);
    const value = String(values[key]);
    if (value.split(/[\\/]/).some((part) => part === '.' || part === '..'))
      throw Error('plugin_browser_parameter_invalid');
    return encodeURIComponent(value);
  });
  if (Object.keys(values).some((key) => !used.has(key)))
    throw Error('plugin_browser_parameter_unknown');
  return path;
}

async function fetchPageRead(page: Page, origin: string, path: string) {
  return page.evaluate(
    async (request) => {
      if (location.origin !== request.origin) throw Error('plugin_browser_origin_changed');
      const response = await fetch(new URL(request.path, request.origin), {
        method: 'GET',
        credentials: 'same-origin',
        mode: 'same-origin',
        redirect: 'error',
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        signal: AbortSignal.timeout(30000)
      });
      if (!response.ok) throw Error('plugin_browser_http_' + response.status);
      const stream = response.body?.getReader();
      if (!stream)
        return { body: '', status: response.status, type: response.headers.get('content-type') };
      const decoder = new TextDecoder();
      let size = 0,
        json = '';
      for (;;) {
        const chunk = await stream.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 4 * 1024 * 1024) {
          await stream.cancel();
          throw Error('plugin_browser_response_limit');
        }
        json += decoder.decode(chunk.value, { stream: true });
      }
      json += decoder.decode();
      return { body: json, status: response.status, type: response.headers.get('content-type') };
    },
    { origin, path }
  );
}
type PageReadResponse = Awaited<ReturnType<typeof fetchPageRead>>;
type ReadTransport = (
  url: URL,
  options: RequestInit
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
type RuntimeRead = (origin: string, fetchRead: ReadTransport) => Promise<unknown>;

/** A desktop host port. The approved Bundle declares its routes, and the admitted Run chooses the operation and tab. */
export class PluginBrowserHost {
  private readonly websites = new Map<
    string,
    {
      installationId: string;
      operations: ReadonlySet<string>;
      run<T>(dispatch: () => Promise<T>): Promise<T>;
    }
  >();
  private readonly admittedPage = new AsyncLocalStorage<{
    scope: NonNullable<ReturnType<typeof nativeInvocation.getStore>>;
    page: Page;
    call: PluginEngineCall;
    check(): Promise<void>;
  }>();
  constructor(
    private readonly db: SqliteDatabase,
    private readonly service: () => StandardPluginService,
    private readonly borrow: BorrowBrowser,
    private readonly startUrls: Readonly<Record<string, string>> = {}
  ) {}

  /** The owner/session authority is rechecked for every host continuation. */
  authorizeWorkflowReturn?: (call: PluginEngineCall) => Promise<void>;

  private async continueWorkflow(
    context: StandardResourceContext,
    original: PluginEngineCall,
    workflow: NonNullable<Parameters<PluginBrowserHost['services']>[4]>
  ): Promise<unknown> {
    if (!this.authorizeWorkflowReturn) throw Error('workflow_return_authority_unavailable');
    const signal = AbortSignal.timeout(90000);
    const call: PluginEngineCall = {
      ...original,
      invocation: { ...original.invocation, callId: newEntityId() },
      arguments: { action: 'resume', resourceId: original.browserBinding!.resourceId },
      signal,

      assertCurrent: async () => {
        signal.throwIfAborted();
        await this.authorizeWorkflowReturn!(call);
        await this.service().authorizeCapabilityCall(
          context.actor,
          {
            installationId: context.installationId,
            controlVersion: original.invocation.tool!.plugin!.installationControlVersion,
            digest: context.revisionDigest
          },
          'run_workflow',
          call.arguments,
          original.invocation.principal.workspaceId
        );
        const current = await this.service().authorizeComponent(
          context.actor,
          context.installationId,
          context.component.id,
          original.invocation.tool!.plugin!.installationControlVersion,
          context.revisionDigest
        );
        if (
          current.acquisitionKey !== context.acquisitionKey ||
          !(await this.service().codeApproved(current))
        )
          throw Error('plugin_browser_authorization_changed');
      }
    };
    Reflect.deleteProperty(call, 'browserBinding');
    Reflect.deleteProperty(call, 'afterBrowserRelease');
    await call.assertCurrent();
    try {
      return await this.borrow(call, async (page, check) => {
        const current = page as Page;
        const checkPage = async () => {
          await check();
          if (!original.browserOrigin || new URL(current.url()).origin !== original.browserOrigin)
            throw Error('plugin_browser_origin_changed');
        };
        await checkPage();
        return workflow.run(call, current, checkPage, () =>
          this.continueWorkflow(context, call, workflow)
        );
      });
    } finally {
      call.afterBrowserRelease?.();
    }
  }

  async initialize() {
    await this.db.migrate('plugin-browser-origins', 1, [
      {
        sql: `CREATE TABLE plugin_browser_origins (
      tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, installation_id TEXT NOT NULL,
      digest TEXT NOT NULL, origin TEXT NOT NULL, PRIMARY KEY(tenant_id,user_id,installation_id,digest))`
      }
    ]);
  }

  private async boundOrigin(key: string[]) {
    const result = await this.db.query(
      'SELECT origin FROM plugin_browser_origins WHERE tenant_id=? AND user_id=? AND installation_id=? AND digest=?',
      key
    );
    return result.rows[0]?.origin;
  }

  async startUrl(actor: StandardActor, installationId: string, digest: string) {
    const origin = await this.boundOrigin([
      actor.tenantId,
      actor.subjectId,
      installationId,
      digest
    ]);
    const configured = this.startUrls[installationId];
    if (configured && (!origin || new URL(configured).origin === origin)) return configured;
    return typeof origin === 'string' ? origin : undefined;
  }

  /** A local installation may restrict all its reads to the website chosen at install time. */
  async bindOrigin(actor: StandardActor, installationId: string, digest: string, origin: string) {
    const url = new URL(origin);
    if (!['https:', 'http:'].includes(url.protocol) || url.origin !== origin)
      throw Error('plugin_browser_origin_invalid');
    const key = [actor.tenantId, actor.subjectId, installationId, digest];
    await this.db.query(
      'INSERT INTO plugin_browser_origins VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING',
      [...key, origin]
    );
    if ((await this.boundOrigin(key)) !== origin) throw Error('plugin_browser_origin_changed');
  }

  /** Host services consume only the operation and arguments sealed for this installation. */
  async withAdmittedPage<T>(
    context: StandardResourceContext,
    publicationId: string,
    readOnly: (operation: string) => boolean,
    work: (call: PluginEngineCall, page: Page, check: () => Promise<void>) => Promise<T>,
    useBoundWebsite = false
  ): Promise<T> {
    const scope = nativeInvocation.getStore();
    const pin = scope?.invocation.tool;
    const operation = scope?.operation;
    if (
      !scope ||
      !operation ||
      !pin?.plugin ||
      scope.installationId !== context.installationId ||
      scope.publicationId !== publicationId ||
      pin.plugin.packageDigest !== context.revisionDigest ||
      !pin.operations.includes(operation.name) ||
      scope.invocation.principal.subjectId !== context.actor.subjectId ||
      scope.invocation.principal.tenantId !== context.actor.tenantId
    )
      throw Error('plugin_browser_admission_required');
    const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(90000)]);
    const assertCurrent = async () => {
      signal.throwIfAborted();
      const service = this.service();
      const current = await service.authorizeComponent(
        context.actor,
        context.installationId,
        context.component.id,
        pin.plugin!.installationControlVersion,
        context.revisionDigest
      );
      if (
        current.acquisitionKey !== context.acquisitionKey ||
        !(await service.codeApproved(current))
      )
        throw Error('plugin_browser_authorization_changed');
    };
    await assertCurrent();
    const startUrl = await this.startUrl(
      context.actor,
      context.installationId,
      context.revisionDigest
    );
    const origin = startUrl ? new URL(startUrl).origin : undefined;
    const readOnlyBrowser = readOnly(operation.name);
    const call: PluginEngineCall = {
      executableId: context.component.name,
      installationId: context.installationId,
      invocation: scope.invocation,
      toolName: operation.name,
      arguments: z.record(z.string(), z.unknown()).parse(JSON.parse(operation.argumentsJson)),
      signal,
      assertCurrent,
      ...(origin ? { browserOrigin: origin } : {}),
      useUniqueBrowser: useBoundWebsite,
      requireAgentControl: useBoundWebsite && !readOnlyBrowser,
      readOnlyBrowser
    };
    // A portable package has no deployment identity until the owner supplies a
    // website. A single open tab could belong to an unrelated application.
    if (useBoundWebsite && !origin && call.arguments.resourceId === undefined) {
      throw new WebsiteAdmissionError('select');
    }
    return this.borrow(call, async (borrowed, check) => {
      const page = borrowed as Page;
      const target = new URL(page.url());
      if (!['https:', 'http:'].includes(target.protocol) || (origin && origin !== target.origin))
        throw new WebsiteAdmissionError('select');
      const checkPage = async () => {
        await check();
        if (new URL(page.url()).origin !== target.origin)
          throw Error('plugin_browser_origin_changed');
      };
      await checkPage();
      // A portable workflow borrows the explicitly selected tab on its first
      // call. Pin the admitted origin for continuations of this call as well.
      call.browserOrigin = target.origin;
      const value = await work(call, page, checkPage);
      await checkPage();
      return value;
    }).finally(() => call.afterBrowserRelease?.());
  }

  /** Desktop-owned admission before Bundle dispatch. The package receives only sessionBrowser. */
  withWebsite<T>(dispatch: () => Promise<T>): Promise<T> {
    const scope = nativeInvocation.getStore();
    const website = scope && this.websites.get(scope.publicationId);
    return website &&
      scope.operation &&
      website.installationId === scope.installationId &&
      website.operations.has(scope.operation.name)
      ? website.run(dispatch)
      : dispatch();
  }

  services(
    context: StandardResourceContext,
    request: Parameters<BundleHost['mount']>[0],
    bytes?: Uint8Array,
    browserKind: 'read' | 'page' = 'read',
    workflow?: MountedWorkflow
  ): Plugin[] {
    if (!bytes) return [];
    const document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const register = (operations: ReadonlySet<string>, readOnly: (name: string) => boolean) => {
      if (this.websites.has(request.publicationId)) throw Error('duplicate_native_website');
      this.websites.set(request.publicationId, {
        installationId: context.installationId,
        operations,
        run: (dispatch) =>
          this.withAdmittedPage(
            context,
            request.publicationId,
            readOnly,
            (call, page, check) =>
              this.admittedPage.run(
                { scope: nativeInvocation.getStore()!, call, page, check },
                dispatch
              ),
            true
          )
      });
      return () => {
        this.websites.delete(request.publicationId);
      };
    };
    const withPage = async <T>(
      work: (call: PluginEngineCall, page: Page, check: () => Promise<void>) => Promise<T>
    ) => {
      const admitted = this.admittedPage.getStore();
      if (
        !admitted ||
        admitted.scope !== nativeInvocation.getStore() ||
        admitted.scope.publicationId !== request.publicationId
      )
        throw Error('plugin_browser_admission_required');
      await admitted.check();
      return work(admitted.call, admitted.page, admitted.check);
    };
    const resumeWorkflow = (call: PluginEngineCall) => {
      if (!workflow) throw Error('klein_workflow_unavailable');
      return this.continueWorkflow(context, call, workflow);
    };
    if (workflow)
      return [
        {
          name: 'compiled-workflow-host',
          provide: ['sessionBrowser'],
          apply(ctx) {
            ctx.effect(() => {
              const unregister = register(new Set(['run_workflow']), () => false);
              return async () => {
                unregister();
                await workflow.dispose();
              };
            });
            ctx.provide('sessionBrowser', {
              runWorkflow: () =>
                withPage((call, page, check) =>
                  workflow.run(call, page, check, () => resumeWorkflow(call))
                )
            });
          }
        }
      ];
    if (browserKind === 'page') throw Error('klein_workflow_recompile_required');
    const { tools } = browserReadCatalog.parse(document);
    const routes = new Map(tools.map((tool) => [tool.name, tool.request.path]));
    if (routes.size !== tools.length) throw Error('plugin_browser_duplicate_operation');
    const withRead = <T>(
      work: (origin: string, path: string, fetchRead: () => Promise<PageReadResponse>) => Promise<T>
    ) =>
      withPage(async (call, page, check) => {
        const template = routes.get(call.toolName);
        if (!template) throw Error('plugin_browser_operation_undeclared');
        const path = bindPath(template, readArguments.parse(call.arguments).input);
        const origin = new URL(page.url()).origin;
        let active = true;
        let pending: Promise<PageReadResponse> | undefined;
        try {
          return await work(origin, path, async () => {
            if (!active) throw Error('plugin_browser_admission_required');
            active = false;
            pending = check().then(() => fetchPageRead(page, origin, path));
            return pending;
          });
        } finally {
          active = false;
          await pending;
        }
      });
    const read = () =>
      withRead(async (_origin, _path, fetchRead) => {
        const { body, type } = await fetchRead();
        try {
          return { data: body ? JSON.parse(body) : null };
        } catch {
          if (!type || type.startsWith('text/') || type.includes('xml')) return { data: body };
          throw Error('plugin_browser_invalid_response');
        }
      });
    const withReadTransport = (execute: RuntimeRead) =>
      withRead((origin, path, fetchRead) =>
        execute(origin, async (url, options) => {
          // The package assembles its request. Only the route and arguments of
          // this admitted operation may reach the borrowed browser.
          if (
            url.href !== new URL(path, origin).href ||
            options.method !== 'GET' ||
            options.body != null ||
            Array.from(new Headers(options.headers)).length ||
            options.redirect !== 'error'
          )
            throw Error('plugin_browser_request_mismatch');
          const { body, status } = await fetchRead();
          return { ok: true, status, text: async () => body };
        })
      );
    return [
      {
        name: 'session-browser-reads',
        provide: ['sessionBrowser'],
        apply(ctx) {
          ctx.effect(() => register(new Set(routes.keys()), () => true));
          ctx.provide('sessionBrowser', { read, withReadTransport });
        }
      }
    ];
  }
}
