import { pgAppStoreInstallations } from './helpers/app-store-pg.js';
import { expect, it } from 'vitest';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import type { AppStoreOwner } from '@keeco/contracts';
import {
  AppStoreManagementService,
  openSqliteAppStoreInstallations,
  type ExternalPublicationStatus
} from '@keeco/plugin-platform/resources';
import { registerPluginResourceRoutes } from '../apps/api/dist/plugin-resources.js';
import { externalWorld } from './helpers/external-publication-world.js';

it.each(['sqlite', 'pg'] as const)(
  'pages publication history past 100 rows with stable owner-scoped cursors (%s)',
  async (kind) => {
    const w = await externalWorld(kind, false);
    const app = Fastify();
    try {
      const first = await w.service.submit(w.actor, w.input());
      const definition = (await w.state.get(first.id))!.definition;
      const ids = [first.id];
      async function seed(owner: AppStoreOwner = w.owner) {
        const id = newEntityId();
        await w.state.create(
          {
            ...structuredClone(definition),
            id,
            sourceId: newEntityId(),
            artifactPartitionId: await w.state.partition(owner),
            owner,
            idempotencyKey: id
          },
          id,
          true
        );
        return id;
      }
      for (let i = 0; i < 101; i++) ids.push(await seed());
      const foreign = await seed({ kind: 'local-owner', id: newEntityId() });
      const expected = [...ids].sort().reverse();
      const list = (query: { after?: string; limit?: number }) => w.service.list(w.owner, query);
      expect((await list({})).map((row) => row.id)).toEqual(expected.slice(0, 100));
      const page = await list({ limit: 100 });
      const cursor = page.at(-1)!.id;
      await seed(); // a later publication cannot shift already-started history pagination
      expect((await list({ after: cursor, limit: 100 })).map((row) => row.id)).toEqual(
        expected.slice(100)
      );
      expect(await list({ after: expected.at(-1)!, limit: 1 })).toEqual([]);
      expect(
        (await list({ after: foreign, limit: 100 })).every((row) => row.owner.id === w.owner.id)
      ).toBe(true);
      const installations = w.db
        ? await openSqliteAppStoreInstallations(w.db)
        : pgAppStoreInstallations(w.pool!);
      let enterpriseAllowed = false;
      const enterprise = newEntityId();
      const management = new AppStoreManagementService(w.catalog, installations, {
        enterprise: { authorize: async () => enterpriseAllowed }
      });
      let principalOwner: AppStoreOwner = w.owner;
      registerPluginResourceRoutes(app, {
        service: management,
        external: () => w.service,
        principal: () => ({ owner: principalOwner })
      });
      const response = await app.inject(
        `/api/v1/plugin-resources/external-publications?after=${cursor}&limit=1`
      );
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().map((row: ExternalPublicationStatus) => row.id)).toEqual(
        expected.slice(100, 101)
      );
      for (const query of [
        'after=wrong',
        'limit=0',
        'limit=101',
        'limit=1.5',
        'ownerId=' + w.owner.id
      ])
        expect(
          (await app.inject('/api/v1/plugin-resources/external-publications?' + query)).statusCode
        ).toBe(400);
      expect(
        (
          await app.inject(
            `/api/v1/plugin-resources/external-publications?enterpriseId=${enterprise}&limit=1`
          )
        ).statusCode
      ).toBe(403);
      principalOwner = { kind: 'account', id: w.owner.id };
      expect(
        (await app.inject('/api/v1/plugin-resources/external-publications?limit=1')).json()
      ).toEqual([]);
      expect(
        (
          await app.inject(
            `/api/v1/plugin-resources/external-publications?enterpriseId=${enterprise}&limit=1`
          )
        ).statusCode
      ).toBe(403);
      enterpriseAllowed = true;
      const enterpriseJob = await seed({ kind: 'enterprise', id: enterprise });
      const enterpriseResponse = await app.inject(
        `/api/v1/plugin-resources/external-publications?enterpriseId=${enterprise}&limit=1`
      );
      expect(enterpriseResponse.statusCode, enterpriseResponse.body).toBe(200);
      expect(enterpriseResponse.json().map((row: ExternalPublicationStatus) => row.id)).toEqual([
        enterpriseJob
      ]);
    } finally {
      await app.close();
      await w.close();
    }
  },
  30000
);
