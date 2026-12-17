import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, InjectOptions } from 'fastify';
import Fastify from 'fastify';
import { configSchema } from '@keeco/config';
import { IdentityService, InMemoryIdentityStore } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { ClientPortService, ControlChannel, ViewGateway } from '@keeco/interaction-view';
import {
  InMemoryInteractionStore,
  LeaseManager,
  ResourceManager
} from '@keeco/interaction-runtime';
import type { SemanticAction } from '@keeco/interaction-contracts';
// Type-only: pulls the Fastify sessionPrincipal augmentation into scope
// without executing the auth module.
import type { SessionPrincipal } from '../../apps/api/src/session-auth.js';
import { buildApp } from '../../apps/api/src/app.js';
import { registerInteractionRoutes } from '../../apps/api/src/interaction-routes.js';
import { DeterministicProvider } from './helpers/deterministic.js';
import { makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP06 slice 2 — HTTP reachability of the interaction routes.
 *
 * Layer 1 drives the real composition root (buildApp, no database): the
 * session guard fires before any handler (401), bodies and queries are
 * validated (400), unknown resources answer the typed 404, and the hello
 * gate is real — version-incompatible 400, compatible 501 until the
 * authority composition negotiates capabilities.
 *
 * Layer 2 mounts registerInteractionRoutes on a bare Fastify with the exact
 * composition app.ts builds (in-memory stack + provider-missing executor) and
 * a provisioned resource, so the deep paths surface through HTTP: view 409,
 * takeover/token/action receipts and executor refusals (both 200 — the client
 * vocabulary distinguishes them, not the status code), resume 503.
 */

const ACCOUNT = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8391';
// Distinct id spaces (AGENTS.md accountId 边界): the principal carries BOTH —
// the legacy user id (user.id) and the authoritative account the session
// resolved (accountId). The routes must key on the latter only.
const ACCOUNT_USER = '0192f6a1-71bd-7e4f-9c3a-1f2e3d4c5b6a';
const EMAIL = 'interaction-routes@example.com';
const PASSWORD = 'interaction-routes-1';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** In-memory directory alone must never become a login authority. */
async function appWithIdentity(): Promise<FastifyInstance> {
  const identity = new IdentityService({
    store: new InMemoryIdentityStore(),
    tenantId: 'local'
  });
  await identity.createUser({ email: EMAIL, displayName: 'Routes', password: PASSWORD });
  const built = await buildApp(configSchema.parse({ logging: { level: 'silent' } }), {
    identity
  });
  cleanup.push(() => built.app.close());
  return built.app;
}

const helloBody = (major: number) => ({
  protocolVersion: { major, minor: 0 },
  kind: 'request',
  role: 'client',
  clientKind: 'web',
  presentation: {
    pointer: true,
    keyboard: true,
    touch: false,
    viewport: { width: 1280, height: 800 },
    rendersImages: true
  },
  issuedAt: new Date().toISOString()
});

/** The app.ts composition verbatim: shared stack, provider-missing executor. */
async function routesWithProvisionedResource(extra?: {
  context?: Record<string, unknown>;
  noAccount?: boolean;
  localDesktop?: boolean;
}) {
  const store = new InMemoryInteractionStore();
  const resources = new ResourceManager({ store, provider: new DeterministicProvider() });
  const provisioned = await resources.provision({
    scope: testScope(),
    // The session principal is ACCOUNT: the resource must be theirs or
    // every port face correctly refuses with resource_not_found.
    ownerSubjectId: ACCOUNT,
    spec: makeSpec(extra?.localDesktop ? { kind: 'computer', launchMode: 'attach' } : {}),
    exclusivityKey: null
  });
  if (provisioned.status !== 'ready') throw new Error('provision failed');
  const leases = new LeaseManager({ store });
  const gateway = new ViewGateway();
  const executor = {
    async execute() {
      return {
        refused: {
          code: 'provider_missing',
          message: 'no interaction provider composed in this profile'
        }
      };
    }
  };
  const control = new ControlChannel(store, executor, { currentTransformRevision: () => null });
  const server = Fastify({ logger: false });
  server.decorateRequest('sessionPrincipal', null);
  server.addHook('onRequest', async (request) => {
    if (extra?.localDesktop) {
      request.localActor = {
        ownerId: ACCOUNT,
        userId: ACCOUNT_USER,
        tenantId: provisioned.resource.scope.tenantId
      } as NonNullable<typeof request.localActor>;
      return;
    }
    request.sessionPrincipal = {
      user: { id: ACCOUNT_USER },
      ...(extra?.noAccount ? {} : { accountId: ACCOUNT })
    } as SessionPrincipal;
  });
  registerInteractionRoutes(server, {
    portFor: (accountId) =>
      new ClientPortService({
        store,
        leases,
        gateway,
        control,
        subjectId: accountId,
        context: {
          viewFacts: async () => ({
            viewTransports: [],
            available: false,
            availabilityReason: 'no interaction provider composed in this profile',
            grantedPresentation: new Set<string>(),
            fence: 0
          }),
          ...(extra?.context ?? {})
        }
      }),
    protocolVersion: { major: 1, minor: 0 }
  });
  await server.ready();
  cleanup.push(() => server.close());
  return { server, store, resource: provisioned.resource };
}

describe('interaction routes — composition-root reachability (buildApp)', () => {
  it('authenticates the boundary before any handler runs', async () => {
    const server = await appWithIdentity();
    const probes: InjectOptions[] = [
      { method: 'GET', url: '/api/v1/interactions/r-1/state' },
      { method: 'GET', url: '/api/v1/interactions/r-1/events' },
      { method: 'GET', url: '/api/v1/interactions/resources' },
      { method: 'GET', url: '/api/v1/interactions/r-1/observe' },
      { method: 'GET', url: '/api/v1/interactions/r-1/frames/att-1' },
      { method: 'POST', url: '/api/v1/interactions/r-1/hello', payload: helloBody(1) },
      { method: 'POST', url: '/api/v1/interactions/r-1/view', payload: {} },
      { method: 'POST', url: '/api/v1/interactions/r-1/takeover' },
      { method: 'POST', url: '/api/v1/interactions/r-1/action', payload: {} },
      { method: 'POST', url: '/api/v1/interactions/r-1/resume' },
      { method: 'POST', url: '/api/v1/interactions/r-1/stop', payload: { reason: 'x' } }
    ];
    for (const probe of probes) {
      const response = await server.inject(probe);
      expect(response.statusCode, String(probe.url)).toBe(401);
      // The platform session guard owns the unauthenticated answer (E100002);
      // the routes' own onRequest check is the defense-in-depth second fence.
      expect(response.json()).toMatchObject({ error: { code: 'E100002' } });
    }
  });

  it('refuses with 403 when the session resolves no authoritative account (accountId 边界)', async () => {
    const { server } = await routesWithProvisionedResource({ noAccount: true });
    const response = await server.inject({
      url: `/api/v1/interactions/${newEntityId()}/state`
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'account_resolution_required' } });
  });

  it('validates bodies and queries with 400 before touching the stack', async () => {
    const { server } = await routesWithProvisionedResource();
    const resource = newEntityId();
    const requests: InjectOptions[] = [
      // Action without a controller token is a contract failure, not refusal.
      {
        method: 'POST',
        url: `/api/v1/interactions/${resource}/action`,
        payload: {
          action: {
            kind: 'activate',
            target: { observationId: newEntityId(), targetRef: 'dom:a', revision: 1 }
          }
        } satisfies { action: SemanticAction }
      },
      // Unknown client kind.
      {
        method: 'POST',
        url: `/api/v1/interactions/${resource}/view`,
        payload: {
          clientKind: 'tablet',
          presentation: {
            pointer: true,
            keyboard: true,
            touch: false,
            viewport: { width: 1280, height: 800 },
            rendersImages: true
          }
        }
      },
      // Query outside the documented window.
      { url: `/api/v1/interactions/${resource}/events?limit=0` },
      // Stop without a reason.
      { method: 'POST', url: `/api/v1/interactions/${resource}/stop`, payload: {} }
    ];
    for (const probe of requests) {
      const response = await server.inject(probe);
      expect(response.statusCode, String(probe.url)).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'invalid_request' } });
    }
  });

  it('gates hello on the protocol version, then refuses negotiation precisely', async () => {
    const { server } = await routesWithProvisionedResource();
    const incompatible = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${newEntityId()}/hello`,
      payload: helloBody(2)
    });
    expect(incompatible.statusCode).toBe(400);
    expect(incompatible.json()).toMatchObject({ error: { code: 'unsupported_major' } });

    const compatible = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${newEntityId()}/hello`,
      payload: helloBody(1)
    });
    // Version gate passed; capability negotiation awaits the authority wiring.
    expect(compatible.statusCode).toBe(501);
    expect(compatible.json()).toMatchObject({ error: { code: 'negotiation_pending' } });
  });
});

describe('interaction routes — deep paths over the app.ts composition', () => {
  it('refuses view negotiation 409 when no provider is composed', async () => {
    const { server, resource } = await routesWithProvisionedResource();
    const response = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resource.id}/view`,
      payload: {
        clientKind: 'web',
        presentation: {
          pointer: true,
          keyboard: true,
          touch: false,
          viewport: { width: 1280, height: 800 },
          rendersImages: true
        }
      }
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: { code: 'view_not_negotiable' }
    });
  });

  it('carries takeover → token → action through HTTP; executor refusal is a 200 domain answer', async () => {
    const { server, resource } = await routesWithProvisionedResource();
    const taken = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resource.id}/takeover`
    });
    expect(taken.statusCode).toBe(200);
    expect(taken.json()).toEqual({
      controlMode: 'human',
      nodeConfirmed: true,
      inFlightUnknown: []
    });

    const tokenResponse = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resource.id}/controller-token`
    });
    expect(tokenResponse.statusCode).toBe(200);
    const { controllerToken } = tokenResponse.json() as { controllerToken: string };

    const action = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resource.id}/action`,
      payload: {
        action: {
          kind: 'activate',
          target: { observationId: newEntityId(), targetRef: 'dom:btn', revision: 1 }
        },
        controllerToken
      }
    });
    // CAS admitted the input; the provider-missing executor refuses at its
    // own boundary — a domain answer, same 200 as a receipt.
    expect(action.statusCode).toBe(200);
    expect(action.json()).toMatchObject({
      refused: { at: 'executor', code: 'provider_missing' }
    });

    // A second mint succeeds while the takeover lease is held; the lease-less
    // refusal (409 not_controller) is covered by the resume test below.
    const remint = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resource.id}/controller-token`
    });
    expect(remint.statusCode).toBe(200);
  });

  it('requires an explicit same-origin realtime handoff at the current desktop fence', async () => {
    let mode = 'background';
    const { server, resource } = await routesWithProvisionedResource({
      localDesktop: true,
      context: {
        prepareRealtime: () => async () => {
          mode = 'ready';
        },
        desktopMode: async () => mode,
        observeFresh: async () => ({ observationId: newEntityId() })
      }
    });
    const root = '/api/v1/interactions/' + resource.id;
    await server.inject({ method: 'POST', url: root + '/takeover' });
    const { fence } = (await server.inject(root + '/state')).json();
    const resume = (origin: string, expectedFence?: number) =>
      server.inject({
        method: 'POST',
        url: root + '/resume',
        headers: { host: 'localhost', origin },
        payload: { desktopMode: 'realtime', expectedFence }
      });
    expect((await resume('http://different.invalid', fence)).statusCode).toBe(403);
    expect((await resume('http://localhost')).statusCode).toBe(403);
    expect((await resume('http://localhost', fence + 1)).statusCode).toBe(409);
    expect(mode).toBe('background');
    expect((await resume('http://localhost', fence)).statusCode).toBe(200);
    expect((await server.inject(root + '/state')).json()).toMatchObject({
      desktop: true,
      desktopMode: 'ready',
      controlMode: 'agent'
    });
    expect((await resume('http://localhost', fence)).statusCode).toBe(409);
  });

  it('refuses resume with 503 observer_missing when no fresh observer is wired', async () => {
    const { server, resource } = await routesWithProvisionedResource();
    // Not the controller yet: 409 before anything else.
    const idle = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resource.id}/resume`
    });
    expect(idle.statusCode).toBe(409);
    expect(idle.json()).toMatchObject({ error: { code: 'not_controller' } });

    await server.inject({ method: 'POST', url: `/api/v1/interactions/${resource.id}/takeover` });
    const current = await server.inject({
      method: 'GET',
      url: `/api/v1/interactions/${resource.id}/state`
    });
    const stale = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resource.id}/resume`,
      payload: { expectedFence: current.json().fence + 1 }
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: 'not_controller' } });
    const resumed = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resource.id}/resume`
    });
    expect(resumed.statusCode).toBe(503);
    expect(resumed.json()).toMatchObject({ error: { code: 'observer_missing' } });
  });

  it('stops with a tombstone and reports leftovers honestly', async () => {
    const { server, resource } = await routesWithProvisionedResource();
    const stopped = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resource.id}/stop`,
      payload: { reason: 'user_stop' }
    });
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json()).toMatchObject({
      stopped: true,
      stopConfirmed: false,
      leftovers: [resource.id]
    });
    // After the tombstone, a fresh takeover starts a new epoch.
    const retake = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resource.id}/takeover`
    });
    expect(retake.statusCode).toBe(200);
    expect(retake.json()).toMatchObject({ controlMode: 'human' });
  });

  it('lists the principal-owned live resources; kind narrows, unknown kind is 400', async () => {
    const { server, resource } = await routesWithProvisionedResource();
    const listed = await server.inject({ url: '/api/v1/interactions/resources' });
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as { resources: Array<{ resourceId: string; kind: string }> };
    expect(body.resources.some((row) => row.resourceId === resource.id)).toBe(true);

    const narrowed = await server.inject({ url: '/api/v1/interactions/resources?kind=browser' });
    expect(narrowed.statusCode).toBe(200);
    expect(
      (narrowed.json() as { resources: Array<{ resourceId: string; kind: string }> }).resources.map(
        (row) => row.kind
      )
    ).toEqual(['browser']);

    const bad = await server.inject({ url: '/api/v1/interactions/resources?kind=vm' });
    expect(bad.statusCode).toBe(400);
  });

  it('narrows to a session’s explicitly associated resources (④-2); empty session ids are 400', async () => {
    const { server, store, resource } = await routesWithProvisionedResource();
    // The composition's invoker hook equivalent: a run with session context
    // opened this resource for sess-44.
    await store.associateSessionResource({
      sessionId: 'sess-44',
      resourceId: resource.id,
      ownerSubjectId: ACCOUNT,
      now: new Date()
    });

    const face = await server.inject({ url: '/api/v1/interactions/resources?sessionId=sess-44' });
    expect(face.statusCode).toBe(200);
    expect(face.json()).toMatchObject({
      resources: [{ resourceId: resource.id, kind: 'browser' }]
    });

    // Another session of the same owner lists nothing — the pane's explicit
    // face is per session, not the owner-wide discovery face.
    const other = await server.inject({ url: '/api/v1/interactions/resources?sessionId=sess-45' });
    expect(other.statusCode).toBe(200);
    expect((other.json() as { resources: unknown[] }).resources).toEqual([]);

    // kind composes with sessionId.
    const narrowed = await server.inject({
      url: '/api/v1/interactions/resources?sessionId=sess-44&kind=browser'
    });
    expect(narrowed.statusCode).toBe(200);
    expect(
      (narrowed.json() as { resources: Array<{ resourceId: string }> }).resources.map(
        (row) => row.resourceId
      )
    ).toEqual([resource.id]);

    // Shape violations stay 400 — the query schema guards the empty string.
    const empty = await server.inject({ url: '/api/v1/interactions/resources?sessionId=' });
    expect(empty.statusCode).toBe(400);
  });

  it('observes through the wired live observer; a bare composition refuses 503', async () => {
    const observation = {
      observationId: newEntityId(),
      resourceId: 'r',
      activationId: newEntityId(),
      generation: 1,
      capturedAt: new Date().toISOString(),
      revision: 2,
      parts: []
    };
    const wired = await routesWithProvisionedResource({
      context: { observeLive: async () => observation }
    });
    const seen = await wired.server.inject({
      url: `/api/v1/interactions/${wired.resource.id}/observe?modes=dom,image`
    });
    expect(seen.statusCode).toBe(200);
    expect(seen.json()).toMatchObject({ observationId: observation.observationId });

    const badMode = await wired.server.inject({
      url: `/api/v1/interactions/${wired.resource.id}/observe?modes=dom,audio`
    });
    expect(badMode.statusCode).toBe(400);

    const bare = await routesWithProvisionedResource();
    const refused = await bare.server.inject({
      url: `/api/v1/interactions/${bare.resource.id}/observe`
    });
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ error: { code: 'observer_missing' } });
  });

  it('serves frame bytes owner-scoped: binary 200 no-store, foreign 404, unwired 501', async () => {
    const wired = await routesWithProvisionedResource({
      context: {
        frameAvailable: () => true,
        openAttachment: async (input: { attachmentId: string }) =>
          input.attachmentId === 'att-live'
            ? { bytes: new Uint8Array([99, 1, 2, 3, 99]).subarray(1, 4), mimeType: 'image/jpeg' }
            : { refused: 'not-found' as const }
      }
    });
    const frame = await wired.server.inject({
      url: `/api/v1/interactions/${wired.resource.id}/frames/att-live`
    });
    expect(frame.statusCode).toBe(200);
    expect(frame.headers['content-type']).toBe('image/jpeg');
    expect(frame.headers['cache-control']).toBe('no-store');
    expect(Array.from(frame.rawPayload)).toEqual([1, 2, 3]);

    // Unknown/cross-account attachments both answer the same 404 — no leak.
    const foreign = await wired.server.inject({
      url: `/api/v1/interactions/${wired.resource.id}/frames/att-other`
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({ error: { code: 'resource_not_found' } });

    const bare = await routesWithProvisionedResource();
    const unwired = await bare.server.inject({
      url: `/api/v1/interactions/${bare.resource.id}/frames/att-live`
    });
    expect(unwired.statusCode).toBe(501);
    expect(unwired.json()).toMatchObject({ error: { code: 'not_implemented' } });
  });
});

describe('interaction routes — target annotations over HTTP (WP09 §10.3 step 4)', () => {
  const freshMark = (
    observationId: string,
    targetRef: string,
    extra: Record<string, unknown> = {}
  ) => ({
    targetRef,
    observationId,
    revision: 7,
    note: '确认按钮',
    ...extra
  });

  it('records fresh marks (freshness proven server-side) and lists them back', async () => {
    const wired = await routesWithProvisionedResource({
      context: { currentSurfaceRevision: () => 7 }
    });
    const observationId = newEntityId();
    const posted = await wired.server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${wired.resource.id}/annotations`,
      payload: {
        annotations: [
          freshMark(observationId, 'dom:search', { transformRevision: 5 }),
          freshMark(newEntityId(), 'dom:submit', { note: '' })
        ]
      }
    });
    expect(posted.statusCode).toBe(200);
    expect(posted.json()).toEqual({ recorded: 2 });

    const listed = await wired.server.inject({
      url: `/api/v1/interactions/${wired.resource.id}/annotations`
    });
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as { annotations: Array<Record<string, unknown>> };
    const byTarget = new Map(body.annotations.map((row) => [row.targetRef, row]));
    expect(body.annotations).toHaveLength(2);
    expect(byTarget.get('dom:search')).toMatchObject({
      resourceId: wired.resource.id,
      observationId,
      revision: 7,
      transformRevision: 5,
      note: '确认按钮'
    });
    expect(byTarget.get('dom:submit')).toMatchObject({ transformRevision: null, note: '' });
  });

  it('maps the refusals precisely: stale 409 with the current revision, unwired 503, duplicates 422, unknown 404', async () => {
    const stale = await routesWithProvisionedResource({
      context: { currentSurfaceRevision: () => 9 }
    });
    const refused = await stale.server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${stale.resource.id}/annotations`,
      payload: { annotations: [freshMark(newEntityId(), 'dom:btn', { revision: 6 })] }
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      error: {
        code: 'observation_stale',
        detail: { currentRevision: 9, annotationRevision: 6 }
      }
    });

    // No live surface wired: honest 503, not a recorded mark.
    const bare = await routesWithProvisionedResource();
    const unwired = await bare.server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${bare.resource.id}/annotations`,
      payload: { annotations: [freshMark(newEntityId(), 'dom:btn')] }
    });
    expect(unwired.statusCode).toBe(503);
    expect(unwired.json()).toMatchObject({ error: { code: 'observer_missing' } });

    // Port-level violation (duplicates pass zod, die at the port) → 422.
    const observationId = newEntityId();
    const duplicate = await stale.server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${stale.resource.id}/annotations`,
      payload: {
        annotations: [freshMark(observationId, 'dom:btn'), freshMark(observationId, 'dom:btn')]
      }
    });
    expect(duplicate.statusCode).toBe(422);
    expect(duplicate.json()).toMatchObject({ error: { code: 'annotation_invalid' } });

    // Unknown resource: the owner-scoped 404, same as every other face.
    const unknown = await stale.server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${newEntityId()}/annotations`,
      payload: { annotations: [freshMark(newEntityId(), 'dom:btn')] }
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ error: { code: 'resource_not_found' } });
  });
});

describe('interaction routes — file deliveries over HTTP (WP09 §10.3)', () => {
  it('serves the resource index newest-first and per-call files; unknown calls are 404', async () => {
    const wired = await routesWithProvisionedResource();
    const now = new Date();
    await wired.store.recordDelivery({
      deliveryId: newEntityId(),
      callId: 'call-1',
      resourceId: wired.resource.id,
      ownerSubjectId: ACCOUNT,
      attachmentId: 'att-1',
      filename: 'first.txt',
      byteSize: 10,
      now: new Date(now.getTime() - 1000)
    });
    await wired.store.recordDelivery({
      deliveryId: newEntityId(),
      callId: 'call-2',
      resourceId: wired.resource.id,
      ownerSubjectId: ACCOUNT,
      attachmentId: 'att-2',
      filename: 'report.pdf',
      byteSize: 2048,
      now
    });

    const listed = await wired.server.inject({
      url: `/api/v1/interactions/${wired.resource.id}/deliveries`
    });
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as { deliveries: Array<Record<string, unknown>> };
    expect(body.deliveries.map((row) => row.displayName)).toEqual(['report.pdf', 'first.txt']);
    expect(body.deliveries[0]).toMatchObject({
      deliveryId: 'call-2',
      resourceId: wired.resource.id,
      attachmentRef: 'att-2',
      byteSize: 2048
    });

    // The static 'deliveries' segment outranks :resourceId routing — this URL
    // reaches receiveFiles, never a per-resource handler.
    const files = await wired.server.inject({
      url: '/api/v1/interactions/deliveries/call-2'
    });
    expect(files.statusCode).toBe(200);
    expect(files.json()).toEqual({
      files: [{ attachmentRef: 'att-2', displayName: 'report.pdf', byteSize: 2048 }]
    });

    const unknown = await wired.server.inject({
      url: '/api/v1/interactions/deliveries/call-none'
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ error: { code: 'delivery_not_found' } });

    // Deliveries for a resource that is not the principal's: the same 404.
    const foreign = await wired.server.inject({
      url: `/api/v1/interactions/${newEntityId()}/deliveries`
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({ error: { code: 'resource_not_found' } });
  });
});
