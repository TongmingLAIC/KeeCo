import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { postgresEngine } from '@keeco/storage';
import { ClientPortService, ControlChannel, ViewGateway } from '@keeco/interaction-view';
import { LeaseManager, SqlInteractionStore, ResourceManager } from '@keeco/interaction-runtime';
import type { SessionPrincipal } from '../../apps/api/src/session-auth.js';
import { registerInteractionRoutes } from '../../apps/api/src/interaction-routes.js';
import {
  describeInteractionPg,
  openInteractionPgDatabase,
  type InteractionPgDatabase
} from '../helpers/interaction-pg.js';
import { DeterministicProvider } from './helpers/deterministic.js';
import { makeSpec, testScope } from './helpers/fixtures.js';

/**
 * WP06 slice 2 — the PG leg of the route composition. app.ts selects
 * SqlInteractionStore whenever a database is configured; this suite proves the
 * same selection against the real migration DDL in a throwaway schema: the
 * HTTP surface (takeover → controller token → action → resume) drives the
 * durable ledger, and a second independent pool sees the same rows — the
 * state facts are read from disk, not per-process memory.
 */

const ACCOUNT = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8492';
// Distinct id spaces (AGENTS.md accountId 边界): the principal carries the
// legacy user id AND the authoritative account id; routes key on the latter.
const ACCOUNT_USER = '0192f6a1-52af-7c2d-8e4a-0c9b8a7f6e5d';

describeInteractionPg('WP06 api routes over the PG store', () => {
  let db: InteractionPgDatabase;
  let server: FastifyInstance;
  let resourceId: string;
  let leasesForTest: LeaseManager;

  beforeAll(async () => {
    db = await openInteractionPgDatabase();
    const store = new SqlInteractionStore(postgresEngine(db.pool, { detached: true }));
    const resources = new ResourceManager({ store, provider: new DeterministicProvider() });
    const provisioned = await resources.provision({
      scope: testScope(),
      // The session principal is ACCOUNT: the resource must be theirs.
      ownerSubjectId: ACCOUNT,
      spec: makeSpec(),
      exclusivityKey: null
    });
    if (provisioned.status !== 'ready') throw new Error('provision failed');
    resourceId = provisioned.resource.id;

    const leases = new LeaseManager({ store });
    leasesForTest = leases;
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
    server = Fastify({ logger: false });
    server.decorateRequest('sessionPrincipal', null);
    server.addHook('onRequest', async (request) => {
      request.sessionPrincipal = {
        user: { id: ACCOUNT_USER },
        accountId: ACCOUNT
      } as SessionPrincipal;
    });
    registerInteractionRoutes(server, {
      portFor: (accountId) =>
        new ClientPortService({
          store,
          leases,
          gateway: new ViewGateway(),
          control,
          subjectId: accountId,
          context: {
            viewFacts: async () => ({
              viewTransports: [],
              available: false,
              availabilityReason: 'no interaction provider composed in this profile',
              grantedPresentation: new Set<string>(),
              fence: 0
            })
          }
        }),
      protocolVersion: { major: 1, minor: 0 }
    });
    await server.ready();
  });

  afterAll(async () => {
    await server.close();
    await db.close();
  });

  it('serves state facts and the event tail from the durable ledger', async () => {
    const state = await server.inject({ url: `/api/v1/interactions/${resourceId}/state` });
    expect(state.statusCode).toBe(200);
    const facts = state.json() as { fence: number; eventCursor: string; controlMode: string };
    expect(facts.controlMode).toBe('agent');

    const events = await server.inject({
      url: `/api/v1/interactions/${resourceId}/events`,
      query: { limit: '10' }
    });
    expect(events.statusCode).toBe(200);
    const tail = events.json() as { events: unknown[]; nextCursor: string | null };
    // Provisioning wrote ledger events; the tail pages them from disk.
    expect(tail.events.length).toBeGreaterThan(0);
    expect(Number(facts.eventCursor)).toBeGreaterThan(0);
  });

  it('persists takeover across an independent pool (durable ledger, not memory)', async () => {
    // Hold an agent lease first: takeover must revoke it, and only a revoke
    // raises the resource fence (a grant onto an idle resource does not).
    const agentLease = await leasesForTest.acquire({
      resourceId,
      holder: { kind: 'run', runId: newEntityId() },
      ttlMs: 60_000
    });
    if ('refused' in agentLease) throw new Error(agentLease.refused);

    // A second pool — the "second control process" — must observe the fence
    // the HTTP takeover raised: proof the route drove the durable ledger.
    const observer = new SqlInteractionStore(
      postgresEngine(await db.secondPool(), { detached: true })
    );
    const before = await observer.getResource(resourceId);

    const taken = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resourceId}/takeover`
    });
    expect(taken.statusCode).toBe(200);
    expect(taken.json()).toEqual({
      controlMode: 'human',
      nodeConfirmed: true,
      inFlightUnknown: []
    });

    const after = await observer.getResource(resourceId);
    expect(Number(after!.fence)).toBeGreaterThan(Number(before!.fence));
    expect((await observer.getLease(agentLease.id))?.status).toBe('revoked');
    // The human lease is visible through the store after the takeover.
    const human = await server.inject({ url: `/api/v1/interactions/${resourceId}/state` });
    expect((human.json() as { controlMode: string }).controlMode).toBe('human');

    const resumed = await server.inject({
      method: 'POST',
      url: `/api/v1/interactions/${resourceId}/resume`
    });
    expect(resumed.statusCode).toBe(503);
    expect(resumed.json()).toMatchObject({ error: { code: 'observer_missing' } });
  });

  it('answers the typed 404 for an unknown resource against PG', async () => {
    const response = await server.inject({ url: `/api/v1/interactions/${newEntityId()}/state` });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'resource_not_found' } });
  });
});
