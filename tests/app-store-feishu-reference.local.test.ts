import { AsyncResource } from 'node:async_hooks';
import { sqliteEngine } from '@keeco/storage';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { resolvePersonalDataRoot } from '@keeco/storage/dataroot';
import { SqliteDatabase } from '@keeco/storage/local';
import { operationScopes } from '@keeco/contracts';
import { SqlConnectionCoreStore } from '@keeco/connections';
import { credentialKey } from '@keeco/credentials';
import { openSqliteAppStoreCredentialReferences } from '@keeco/plugin-platform/resources';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

// Real local composition/HTTP/SQLite/sealing; seeded authorization metadata is
// a protocol fixture, not evidence of a successful Feishu platform authorization.
it('installs Feishu through the real local ledger, isolates containers and restores or revokes original bindings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-store-root-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_feishu_reference'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(config, options);
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_feishu_reference=${boot.token}`
    };
    const get = (url: string) => host!.app.inject({ url, headers });
    const post = (url: string, payload: Record<string, unknown>) =>
      host!.app.inject({ method: 'POST', url, headers, payload });
    const catalog = await get('/api/v1/plugin-resources/items?category=external-app');
    expect(catalog.statusCode, catalog.body).toBe(200);
    expect(catalog.json().some((entry: { brandKey?: string }) => entry.brandKey === 'feishu')).toBe(
      false
    );
    expect(host.runtime.context.get('feishuConnection')).toBeUndefined();
    const connection = await get('/api/v1/connectors/feishu');
    expect(connection.statusCode, connection.body).toBe(200);
    for (const [id, operationId, minimal, existing] of [
      ['feishu-documents-personal', 'read-document', 'docx:document:readonly', 'docx:document'],
      ['feishu-files-personal', 'list-files', 'space:document:retrieve', 'drive:drive:readonly'],
      [
        'feishu-data-personal',
        'read-sheet-range',
        'sheets:spreadsheet:readonly',
        'sheets:spreadsheet'
      ],
      ['feishu-todos-personal', 'read-task', 'task:task:read', 'task:task:write'],
      [
        'feishu-approvals-enterprise',
        'read-instance',
        'approval:approval:readonly',
        'approval:instance'
      ]
    ] as const) {
      const connector = host.runtime.context.connections.registry.connectorOf(id)!;
      const operation = connector.operations.find((entry) => entry.id === operationId)!;
      expect(connector.applicationOnly).toBe(true);
      expect(operation.effect).toBe('none');
      expect(operationScopes(operation)).toEqual([minimal]);
      expect(operationScopes(operation, [existing])).toEqual([existing]);
    }
    const { item } = await host.runtime.context.pluginResources.feishuSource!.ensure({
      kind: 'local-owner',
      id: boot.owner.ownerId
    });
    const feishuId = (await hostPluginBinding(host, 'feishu')).installationId;
    let base = `/api/v1/plugins/installations/${feishuId}/feishu-calendar`;
    expect((await get(`/api/v1/plugin-resources/items/${item.id}`)).statusCode).toBe(404);
    expect(
      (await get(`/api/v1/plugins/installations/${newEntityId()}/feishu-calendar/items/${item.id}`))
        .statusCode
    ).toBe(404);
    const detail = await get(`${base}/items/${item.id}`);
    const initialized = await post('/api/v1/plugin-resources/initialize', {});
    expect(initialized.statusCode).toBe(404);
    expect(detail.json().installationHosts).toEqual(['desktop']);
    expect(detail.json().installAvailable).toBe(true);
    expect(detail.json().version.manifest.configuration).toEqual([
      { key: 'credential', kind: 'secret-reference', required: true },
      { key: 'calendarIds', kind: 'string-list', required: false, configureAt: 'usage' },
      {
        key: 'applicationCredential',
        kind: 'secret-reference',
        required: false,
        configureAt: 'usage'
      }
    ]);
    const credentialPath = () =>
      `${base}/items/${item.id}/credential-options?configurationKey=credential`;
    expect((await get(credentialPath())).json()).toMatchObject({
      options: [],
      authorizationProvider: 'feishu'
    });
    const current = (await host.owners.current())!;
    const owner = { kind: 'local-owner' as const, id: current.ownerId };
    const db = host.runtime.context.sqliteDatabase;
    const core = new SqlConnectionCoreStore(sqliteEngine(db));
    const app = await core.saveApp({
      providerId: 'feishu',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'cli_isolated',
      tenantId: current.tenantId,
      owner,
      redirectUris: []
    });
    const account = await core.upsertExternalAccount({
      providerId: 'feishu',
      providerAppId: app.appId,
      subject: 'ou_isolated',
      tenantKey: 'isolated-tenant',
      label: 'Isolated user'
    });
    const row = await core.insertConnection({
      connectionId: newEntityId(),
      tenantId: current.tenantId,
      userId: current.userId,
      providerId: 'feishu',
      providerAppId: app.appId,
      externalAccountId: account.id,
      authMethod: 'oauth-pkce',
      grantedScopes: ['calendar:calendar:read', 'calendar:calendar.event:read', 'offline_access'],
      enabledOperations: [],
      status: 'active',
      credentialRevision: 1,
      expiresAt: new Date(Date.now() + 300_000).toISOString()
    });
    const credentials = await openSqliteCredentialStore(db, () => host!.secrets!.box());
    await credentials.modifyRecord(
      current.tenantId,
      credentialKey('connection', row.connectionId),
      () => ({ token: 'isolated-feishu-secret' })
    );
    const listed = await get(credentialPath());
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().options).toMatchObject([
      { externalAuthorizationId: row.connectionId, available: true }
    ]);
    const issued = await post(`${base}/items/${item.id}/credential-references`, {
      configurationKey: 'credential',
      externalAuthorizationId: row.connectionId
    });
    expect(issued.statusCode, issued.body).toBe(200);
    const ref = issued.json().secretRef;
    const references = await openSqliteAppStoreCredentialReferences(db);
    expect(await references.get(owner, ref)).toMatchObject({
      externalIdentity: {
        providerId: 'feishu',
        providerAppId: app.appId,
        externalAccountId: account.id,
        identityKind: 'user'
      }
    });
    const applicationReference = async (providerApp: typeof app, tenantKey: string) => {
      const external = await core.upsertExternalAccount({
        providerId: 'feishu',
        providerAppId: providerApp.appId,
        subject: `app:${providerApp.clientId}`,
        tenantKey,
        label: 'Isolated application'
      });
      const application = await core.insertConnection({
        connectionId: newEntityId(),
        tenantId: current.tenantId,
        userId: current.userId,
        providerId: 'feishu',
        providerAppId: providerApp.appId,
        externalAccountId: external.id,
        authMethod: 'client-credentials',
        grantedScopes: ['tenant:tenant:readonly'],
        enabledOperations: [],
        status: 'active',
        credentialRevision: 1,
        expiresAt: new Date(Date.now() + 300_000).toISOString()
      });
      await credentials.modifyRecord(
        current.tenantId,
        credentialKey('connection', application.connectionId),
        () => ({
          token: 'isolated-application-secret',
          subject: external.subject,
          tenant: tenantKey,
          identity: { kind: 'app', clientId: providerApp.clientId, tenantKey }
        })
      );
      const issued = await post(`${base}/items/${item.id}/credential-references`, {
        configurationKey: 'applicationCredential',
        externalAuthorizationId: application.connectionId
      });
      expect(issued.statusCode, issued.body).toBe(200);
      return issued.json().secretRef as string;
    };
    const applicationRef = await applicationReference(app, 'isolated-tenant');
    const otherApp = await core.saveApp({
      providerId: 'feishu',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'cli_other_isolated',
      tenantId: current.tenantId,
      owner,
      redirectUris: []
    });
    const otherTenantUser = await core.upsertExternalAccount({
      providerId: 'feishu',
      providerAppId: app.appId,
      subject: 'ou_other_tenant',
      tenantKey: 'other-tenant',
      label: 'Other tenant user'
    });
    const otherTenantConnection = await core.insertConnection({
      ...row,
      connectionId: newEntityId(),
      externalAccountId: otherTenantUser.id
    });
    await credentials.modifyRecord(
      current.tenantId,
      credentialKey('connection', otherTenantConnection.connectionId),
      () => ({ token: 'isolated-other-tenant' })
    );
    const otherTenantReference = await post(`${base}/items/${item.id}/credential-references`, {
      configurationKey: 'credential',
      externalAuthorizationId: otherTenantConnection.connectionId
    });
    expect(otherTenantReference.statusCode, otherTenantReference.body).toBe(200);
    for (const [primaryRef, wrongRef] of [
      [otherTenantReference.json().secretRef, applicationRef],
      [ref, await applicationReference(otherApp, 'isolated-tenant')]
    ]) {
      const rejected = await post(`${base}/plans`, {
        itemId: item.id,
        versionId: detail.json().version.id,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: [
          {
            itemId: item.id,
            values: {
              credential: { secretRef: primaryRef },
              applicationCredential: { secretRef: wrongRef }
            }
          }
        ]
      });
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.json()).toMatchObject({
        error: { code: 'app_store_external_identity_mismatch' }
      });
      expect(await host.runtime.context.pluginResources.installations.list(owner)).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ itemId: item.id })])
      );
    }
    const plan = await post(`${base}/plans`, {
      itemId: item.id,
      versionId: detail.json().version.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: [
        {
          itemId: item.id,
          values: {
            credential: { secretRef: ref },
            applicationCredential: { secretRef: applicationRef },
            calendarIds: ['calendar-one']
          }
        }
      ]
    });
    expect(plan.statusCode, plan.body).toBe(200);
    expect(
      (
        await post(`/api/v1/plugin-resources/plans/${plan.json().id}/commit`, {
          idempotencyKey: 'bypass'
        })
      ).statusCode
    ).toBe(404);
    const prepareFailure = vi
      .spyOn(host.runtime.context.pluginResourceExternalContainers, 'prepareCalendars')
      .mockRejectedValueOnce(new Error('isolated_prepare_failure'));
    const committed = await post(`${base}/plans/${plan.json().id}/commit`, {
      idempotencyKey: 'feishu-install'
    });
    expect(committed.statusCode, committed.body).toBe(200);
    const pending = committed.json();
    const installationId = pending.installation.id;
    const ready = async (id = installationId) => {
      await expect
        .poll(
          async () => {
            await host!.runtime.context.pluginResources.feishuHost!.tick();
            const value = (await get(`${base}/installations/${id}`)).json();
            return {
              state: value.installation?.realizationState,
              error: value.operation?.errorCode
            };
          },
          { timeout: 15_000 }
        )
        .toMatchObject({ state: 'ready' });
      return host!.runtime.context.pluginResources.feishuHost!.resolve(owner, id);
    };
    await expect
      .poll(async () => {
        await host!.runtime.context.pluginResources.feishuHost!.tick();
        return (await get(`${base}/installations/${installationId}`)).json().installation
          .realizationState;
      })
      .toBe('failed');
    await expect(
      host.runtime.context.pluginResources.feishuHost!.resolve(owner, installationId)
    ).rejects.toBeTruthy();
    prepareFailure.mockRestore();
    const failed = (await get(`${base}/installations/${installationId}`)).json();
    expect(
      (await post(`/api/v1/plugin-resources/operations/${failed.operation.id}/retry`, {}))
        .statusCode
    ).toBe(404);
    const retried = await post(`${base}/operations/${failed.operation.id}/retry`, {});
    expect(retried.statusCode, retried.body).toBe(200);
    const installed = await ready();
    expect(
      (await get(`${base}/installations/${installationId}/uninstall-impact`)).json()
    ).toMatchObject({
      available: true,
      effects: {
        installationData: 'deleted',
        sourceContent: 'retained',
        otherInstallations: 'retained'
      }
    });
    expect(installed.plan.graph[0]!.settings.calendarIds).toEqual(['calendar-one']);
    const agenda = await hostPluginBinding(host, 'agenda');
    const mode = AsyncResource.bind(async (value: 'allow' | 'deny') =>
      setHostPluginEnabled(host!, agenda.installationId, value === 'allow')
    );
    // Governed provider transport fixture, not a live Feishu account acceptance.
    const providerFetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).origin).toBe('https://open.feishu.cn');
      expect(request.headers.get('authorization')).toBe('Bearer isolated-feishu-secret');
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            calendar_list: [
              {
                calendar_id: 'calendar-one',
                summary: 'Selected calendar',
                type: 'primary',
                role: 'owner'
              }
            ],
            has_more: false
          }
        }),
        { status: 200 }
      );
    });
    const transport = host.runtime.context.connections.registry.providerOf('feishu')!.transport!;
    const prepare = vi.spyOn(transport, 'prepare').mockResolvedValue({ send: providerFetch });
    try {
      const endpoint = `${base}/installations/${installationId}/feishu-calendars`;
      const consent = await get(`${base}/installations/${installationId}/feishu-authorization`);
      expect(consent.statusCode, consent.body).toBe(200);
      expect(consent.json()).toMatchObject({
        connectionId: row.connectionId,
        providerAppId: app.appId,
        identityKind: 'user',
        requestedScopes: [
          'calendar:calendar:read',
          'calendar:calendar.event:read',
          'offline_access'
        ],
        missingScopes: []
      });
      for (const operation of ['update', 'delete']) {
        const writeConsent = await get(
          `${base}/installations/${installationId}/feishu-authorization?operation=${operation}`
        );
        expect(writeConsent.statusCode, writeConsent.body).toBe(200);
        expect(writeConsent.json()).toMatchObject({
          connectionId: row.connectionId,
          providerAppId: app.appId,
          identityKind: 'user',
          requestedScopes: [`calendar:calendar.event:${operation}`, 'offline_access'],
          missingScopes: [`calendar:calendar.event:${operation}`]
        });
      }
      expect(
        (
          await get(
            `${base}/installations/${installationId}/feishu-authorization?operation=send-message`
          )
        ).statusCode
      ).toBe(400);
      expect(providerFetch).not.toHaveBeenCalled();
      await mode('deny');
      expect((await post(endpoint, { operation: 'list-calendars' })).statusCode).toBe(403);
      expect(providerFetch).not.toHaveBeenCalled();
      await mode('allow');
      const listedCalendars = await post(endpoint, { operation: 'list-calendars' });
      expect(listedCalendars.statusCode, listedCalendars.body).toBe(200);
      expect(listedCalendars.json()).toEqual({
        calendars: [{ id: 'calendar-one', title: 'Selected calendar' }]
      });
      expect(providerFetch).toHaveBeenCalledOnce();
      expect(
        (
          await post(endpoint, {
            operation: 'read-events',
            calendarId: 'unselected',
            from: '2026-11-03T00:00:00.000Z',
            to: '2026-11-04T00:00:00.000Z'
          })
        ).statusCode
      ).toBe(403);
      expect(providerFetch).toHaveBeenCalledOnce();
      const readRequest = {
        operation: 'read-events',
        calendarId: 'calendar-one',
        from: '2026-11-03T00:00:00.000Z',
        to: '2026-11-04T00:00:00.000Z'
      };
      const eventResponse = () =>
        new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  event_id: 'external-event-one',
                  summary: 'Calendar event',
                  status: 'confirmed',
                  start_time: { timestamp: String(Date.parse(readRequest.from) / 1000) },
                  end_time: { timestamp: String(Date.parse(readRequest.to) / 1000) }
                }
              ]
            }
          })
        );
      providerFetch.mockImplementationOnce(async (request) => {
        expect(new URL(request.url).pathname).toBe(
          '/open-apis/calendar/v4/calendars/calendar-one/events/instance_view'
        );
        return eventResponse();
      });
      const events = await post(endpoint, readRequest);
      expect(events.statusCode, events.body).toBe(200);
      expect(events.json()).toMatchObject({
        events: [{ externalId: 'external-event-one', title: 'Calendar event' }]
      });
      // The installed source is consumed by the real native domain, not only
      // by the installation-management read route. No model is involved here.
      const agenda = await get('/api/v1/meeting-agenda');
      expect(agenda.statusCode, agenda.body).toBe(200);
      const installedSource = agenda
        .json()
        .sources.find((source: { provider: string }) => source.provider === 'feishu');
      expect(installedSource).toBeTruthy();
      providerFetch.mockImplementationOnce(async () => eventResponse());
      const sync = await post('/api/v1/meeting-agenda', {
        action: 'sync-calendar',
        sourceId: installedSource.id
      });
      expect(sync.statusCode, sync.body).toBe(200);
      const merged = await get('/api/v1/meeting-agenda');
      expect(merged.statusCode, merged.body).toBe(200);
      expect(merged.json().events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ title: 'Calendar event', sourceId: installedSource.id })
        ])
      );
      await mode('deny');
      const beforeDenied = providerFetch.mock.calls.length;
      expect(
        (
          await post('/api/v1/meeting-agenda', {
            action: 'sync-calendar',
            sourceId: installedSource.id
          })
        ).statusCode
      ).toBe(503);
      expect(providerFetch).toHaveBeenCalledTimes(beforeDenied);
      await mode('allow');
      providerFetch.mockImplementationOnce(async () => {
        await mode('deny');
        return eventResponse();
      });
      const revoked = await post(endpoint, readRequest);
      // The disabled agenda plugin vetoes the mandatory response audit. The
      // gateway fails closed as unavailable and must not return provider data.
      expect(revoked.statusCode, revoked.body).toBe(503);
      expect(revoked.body).not.toContain('external-event-one');
      await mode('allow');
      providerFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 0, data: { items: 'invalid' } }))
      );
      expect((await post(endpoint, readRequest)).statusCode).toBe(503);
      const sent = providerFetch.mock.calls.length;
      expect((await post(endpoint, { ...readRequest, to: readRequest.from })).statusCode).toBe(400);
      expect(providerFetch).toHaveBeenCalledTimes(sent);
      // Exercise the original rotating refresh coordinator before the strict
      // install/credential consumer snapshot, with no weakened active fence.
      await credentials.modifyRecord(
        current.tenantId,
        credentialKey('provider-app', app.appId),
        () => ({ clientSecret: 'isolated-app-secret' })
      );
      await credentials.modifyRecord(
        current.tenantId,
        credentialKey('connection', row.connectionId),
        () => ({
          token: 'isolated-feishu-secret',
          refreshToken: 'isolated-refresh-token',
          refreshExpiresAt: Date.now() + 300_000,
          subject: account.subject,
          tenant: account.tenantKey,
          label: account.label
        })
      );
      await core.updateConnection(row.connectionId, {
        expiresAt: new Date(Date.now() - 1000).toISOString()
      });
      providerFetch
        .mockImplementationOnce(async (request) => {
          expect(request.url).toBe('https://accounts.feishu.cn/oauth/v3/token');
          expect(request.headers.has('authorization')).toBe(false);
          return Response.json({
            code: 0,
            token_type: 'Bearer',
            access_token: 'isolated-renewed-token',
            expires_in: 3600,
            refresh_token: 'isolated-renewed-refresh',
            refresh_token_expires_in: 7200,
            scope: row.grantedScopes.join(' ')
          });
        })
        .mockImplementationOnce(async (request) => {
          expect(request.headers.get('authorization')).toBe('Bearer isolated-renewed-token');
          return eventResponse();
        });
      const renewed = await post(endpoint, readRequest);
      expect(renewed.statusCode, renewed.body).toBe(200);
      expect((await core.connectionOf(row.connectionId))?.credentialRevision).toBe(2);
      const platformPath = `${base}/installations/${installationId}/feishu-platform`;
      const primaryScopes = [...(await core.connectionOf(row.connectionId))!.grantedScopes];
      await core.updateConnection(row.connectionId, { status: 'revoked' });
      providerFetch.mockImplementationOnce(async (request) => {
        expect(request.url).toBe('https://open.feishu.cn/open-apis/application/v6/scopes');
        expect(request.headers.get('authorization')).toBe('Bearer isolated-application-secret');
        return Response.json({
          code: 0,
          data: {
            scopes: [
              { scope_name: 'docx:document:readonly', scope_type: 'tenant', grant_status: 1 },
              { scope_name: 'task:task:write', grant_status: 2 }
            ]
          }
        });
      });
      const platform = await get(platformPath);
      expect(platform.statusCode, platform.body).toBe(200);
      expect(platform.json()).toMatchObject({
        status: 'verified',
        clientId: app.clientId,
        scopes: [
          { scopeName: 'docx:document:readonly', scopeType: 'tenant', grantStatus: 1 },
          { scopeName: 'task:task:write', grantStatus: 2 }
        ],
        publication: { status: 'not-queried' }
      });
      expect(platform.body).not.toContain('isolated-application-secret');
      expect((await core.connectionOf(row.connectionId))?.grantedScopes).toEqual(primaryScopes);
      expect((await core.connectionOf(row.connectionId))?.status).toBe('revoked');
      await core.updateConnection(row.connectionId, { status: 'active' });
      expect((await get(`${platformPath}?clientId=another-app`)).statusCode).toBe(400);
      // An independently revoked application identity must not disable the
      // already admitted user's read grant or silently restore the app grant.
      const applicationIdentity = await references.get(owner, applicationRef);
      await core.updateConnection(applicationIdentity!.recordId, { status: 'revoked' });
      const platformCalls = providerFetch.mock.calls.length;
      expect((await get(platformPath)).statusCode).toBe(403);
      expect(providerFetch).toHaveBeenCalledTimes(platformCalls);
      const appOptionsPath = `${base}/items/${item.id}/credential-options?configurationKey=applicationCredential&secretRef=${applicationRef}`;
      expect((await get(appOptionsPath)).json().selected.available).toBe(false);
      providerFetch.mockImplementationOnce(async () => eventResponse());
      const independentRead = await post(endpoint, readRequest);
      expect(independentRead.statusCode, independentRead.body).toBe(200);
      const audit = await db.query(
        'SELECT payload FROM connection_egress_audit WHERE connection_id=?',
        [row.connectionId]
      );
      expect(audit.rows.length).toBeGreaterThan(0);
      for (const event of audit.rows) {
        const payload = JSON.parse(String(event.payload));
        if (payload.activity === 'refresh') continue;
        expect(payload).toMatchObject({
          activity: 'application-read',
          runId: null,
          callId: null
        });
      }
    } finally {
      prepare.mockRestore();
    }
    const use = {
      owner,
      installationId,
      revisionId: installed.revision.id,
      scope: installed.scope
    };
    const sources =
      await host.runtime.context.pluginResourceExternalContainers.calendarSources(use);
    expect(sources).toMatchObject([{ calendarId: 'calendar-one', provider: 'feishu' }]);
    const containerBinding = sources[0]!.data;
    const containerKey = credentialKey('external-app-data-key', installationId);
    const originalKey = await credentials.readRecord(current.tenantId, containerKey);
    expect(originalKey).toMatchObject({ state: 'active', binding: containerBinding });
    // A second explicit install retains distinct installation/source IDs and keys.
    const secondPlan = await post(`${base}/plans`, {
      itemId: item.id,
      installationId: null,
      versionId: detail.json().version.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: [
        {
          itemId: item.id,
          values: { credential: { secretRef: ref }, calendarIds: ['calendar-one'] }
        }
      ]
    });
    expect(secondPlan.statusCode, secondPlan.body).toBe(200);
    const second = await post(`${base}/plans/${secondPlan.json().id}/commit`, {
      idempotencyKey: 'feishu-second-install'
    });
    expect(second.statusCode, second.body).toBe(200);
    const secondId = second.json().installation.id;
    expect(secondId).not.toBe(installationId);
    const secondReady = await ready(secondId);
    expect((await get(`${base}/installations/${secondId}/feishu-platform`)).json()).toEqual({
      status: 'application-authorization-required'
    });
    const secondSources =
      await host.runtime.context.pluginResourceExternalContainers.calendarSources({
        owner,
        installationId: secondId,
        revisionId: secondReady.revision.id,
        scope: secondReady.scope
      });
    expect(secondSources[0]!.sourceId).not.toBe(sources[0]!.sourceId);
    expect(
      await credentials.readRecord(
        current.tenantId,
        credentialKey('external-app-data-key', secondId)
      )
    ).not.toEqual(originalKey);
    await expect(
      host.runtime.context.pluginResources.feishuHost!.resolve(
        { kind: 'local-owner', id: newEntityId() },
        installationId
      )
    ).rejects.toMatchObject({ code: 'app_store_forbidden' });
    await host.close();
    // Model a pre-plugin owner with two installed sources, sealed keys and an existing grant.
    // Only the standard plugin ledger is absent on their first upgraded boot.
    const offline = await SqliteDatabase.open(
      resolvePersonalDataRoot(config.personal!.dataRoot!).databaseFile
    );
    try {
      for (const table of [
        'plugin_component_admissions',
        'plugin_standard_audits',
        'plugin_standard_controls',
        'plugin_standard_imports',
        'plugin_standard_revisions',
        'plugin_installations',
        'plugin_packages',
        'plugin_standard_tenants'
      ])
        await offline.query(`DELETE FROM ${table} WHERE tenant_id=?`, [current.tenantId]);
    } finally {
      await offline.close();
    }
    host = await startPersonalLocal(config, options);
    const migratedPlugin = await hostPluginBinding(host, 'feishu');
    expect(migratedPlugin.installationId).not.toBe(feishuId);
    base = `/api/v1/plugins/installations/${migratedPlugin.installationId}/feishu-calendar`;
    const selected = await get(`${credentialPath()}&secretRef=${ref}`);
    expect(selected.statusCode, selected.body).toBe(200);
    expect(selected.json().selected).toMatchObject({
      secretRef: ref,
      externalAuthorizationId: row.connectionId,
      available: true
    });
    const restored = await ready();
    expect(
      (
        await get(
          `${base}/items/${item.id}/credential-options?configurationKey=applicationCredential&secretRef=${applicationRef}`
        )
      ).json().selected.available
    ).toBe(false);
    const restoredSources =
      await host.runtime.context.pluginResourceExternalContainers.calendarSources({
        ...use,
        revisionId: restored.revision.id,
        scope: restored.scope
      });
    expect(restoredSources[0]!.sourceId).toBe(sources[0]!.sourceId);
    const restartedCredentials = await openSqliteCredentialStore(
      host.runtime.context.sqliteDatabase,
      () => host!.secrets!.box()
    );
    expect(await restartedCredentials.readRecord(current.tenantId, containerKey)).toEqual(
      originalKey
    );
    const control = async (id: string, action: string) => {
      const current = (await get(`${base}/installations/${id}`)).json();
      const response = await post(`${base}/installations/${id}/control`, {
        action,
        expectedRevision: current.installation.controlRevision,
        idempotencyKey: `${action}:${id}:${current.installation.controlRevision}`
      });
      expect(response.statusCode, response.body).toBe(200);
    };
    await control(installationId, 'disable');
    await expect(
      host.runtime.context.pluginResources.feishuHost!.resolve(owner, installationId)
    ).rejects.toBeTruthy();
    await expect
      .poll(async () => {
        await host!.runtime.context.pluginResources.feishuHost!.tick();
        return (await get(`${base}/installations/${installationId}`)).json().installation
          .realizationState;
      })
      .toBe('disabled');
    expect(await restartedCredentials.readRecord(current.tenantId, containerKey)).toEqual(
      originalKey
    );
    await control(installationId, 'enable');
    await ready();
    const restartedCore = new SqlConnectionCoreStore(
      sqliteEngine(host.runtime.context.sqliteDatabase)
    );
    const plugin = await hostPluginBinding(host, 'feishu');
    const actor = {
      tenantId: current.tenantId,
      subjectId: current.userId,
      subjectKind: 'user' as const
    };
    const originalGrant = await restartedCore.connectionOf(row.connectionId);
    const paused = await host.pluginPlatform!.service.disable(
      actor,
      plugin.installationId,
      plugin.controlVersion
    );
    expect((await get(credentialPath())).statusCode).toBeGreaterThanOrEqual(400);
    expect(
      (await post(`${base}/installations/${installationId}/control`, {})).statusCode
    ).toBeGreaterThanOrEqual(400);
    await expect(
      host.runtime.context.pluginResourceExternalContainers.calendarSources(use)
    ).rejects.toThrow();
    expect(host.runtime.context.connections.registry.providerOf('feishu')).toBeNull();
    expect(
      host.runtime.context.connections.registry.connectorOf('feishu-documents-personal')
    ).toBeNull();
    expect(host.runtime.context.connections.registry.authMethodOf('client-credentials')).toBeNull();
    expect((await get('/api/v1/connectors/feishu')).statusCode).toBe(503);
    await expect(
      host.runtime.context.pluginResources.feishuHost!.resolve(owner, installationId)
    ).rejects.toBeTruthy();
    await host.pluginPlatform!.service.enable(actor, plugin.installationId, paused.controlVersion);
    expect((await hostPluginBinding(host, 'feishu')).resourceId).not.toBe(plugin.resourceId);
    expect(await restartedCore.connectionOf(row.connectionId)).toEqual(originalGrant);
    expect((await get('/api/v1/connectors/feishu')).statusCode).toBe(200);
    await ready();
    const otherAccount = await restartedCore.upsertExternalAccount({
      providerId: 'feishu',
      providerAppId: app.appId,
      subject: 'ou_other',
      tenantKey: 'isolated-tenant',
      label: 'Other user'
    });
    await restartedCore.updateConnection(row.connectionId, { externalAccountId: otherAccount.id });
    expect((await get(`${credentialPath()}&secretRef=${ref}`)).json().selected.available).toBe(
      false
    );
    await restartedCore.updateConnection(row.connectionId, { externalAccountId: account.id });
    expect((await get(`${credentialPath()}&secretRef=${ref}`)).json().selected.available).toBe(
      true
    );
    await restartedCore.updateConnection(row.connectionId, { status: 'revoked' });
    expect((await get(`${credentialPath()}&secretRef=${ref}`)).json().selected.available).toBe(
      false
    );
    await expect(
      host.runtime.context.pluginResources.feishuHost!.resolve(owner, installationId)
    ).rejects.toBeTruthy();
    // Cleanup remains possible after external authorization is revoked.
    await control(installationId, 'uninstall');
    await expect
      .poll(async () => {
        await host!.runtime.context.pluginResources.feishuHost!.tick();
        return (await get(`${base}/installations/${installationId}`)).json().installation
          .realizationState;
      })
      .toBe('uninstalled');
    expect(await restartedCredentials.readRecord(current.tenantId, containerKey)).toEqual({
      version: 1,
      state: 'destroyed',
      binding: containerBinding
    });
    expect(
      await restartedCredentials.readRecord(
        current.tenantId,
        credentialKey('external-app-data-key', secondId)
      )
    ).toMatchObject({ state: 'active' });
    await control(secondId, 'uninstall');
    await expect
      .poll(async () => {
        await host!.runtime.context.pluginResources.feishuHost!.tick();
        return (await get(`${base}/installations/${secondId}`)).json().installation
          .realizationState;
      })
      .toBe('uninstalled');
    expect(listed.body + issued.body + selected.body).not.toContain('isolated-feishu-secret');
    const revokedReference = await post(`${base}/credential-references/${ref}/revoke`, {});
    expect(revokedReference.statusCode, revokedReference.body).toBe(200);
    expect(revokedReference.json()).toEqual({ revoked: true });
  } finally {
    await host?.close();
    key.fill(0);
    await rm(root, { recursive: true, force: true });
  }
}, 90000);
