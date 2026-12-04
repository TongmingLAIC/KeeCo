import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { IncomingRequestFacts, Principal } from '@keeco/contracts';
import {
  createCatalogAdminChecker,
  createSkillAuthorizer,
  createTenantPermissionChecker,
  registerPrincipalResolution,
  type TenantAuthorizationPort
} from '../apps/api/src/composition/web/request-identity.js';

const user = { id: 'user-1', tenantId: 'tenant-1' };

describe('createTenantPermissionChecker', () => {
  it('fails closed while the authorization plane is absent', async () => {
    const check = createTenantPermissionChecker(() => null);
    expect(await check(user, 'workspace.access')).toBe(false);
  });

  it('resolves the port lazily so a late-assembled plane is honored', async () => {
    let port: TenantAuthorizationPort | null = null;
    const check = createTenantPermissionChecker(() => port);
    expect(await check(user, 'workspace.access')).toBe(false);
    const queries: unknown[] = [];
    port = {
      authorize: async (query) => {
        queries.push(query);
        return { allowed: true };
      }
    };
    expect(await check(user, 'workspace.access')).toBe(true);
    expect(queries).toEqual([
      {
        subjectId: 'user-1',
        scope: { kind: 'tenant', tenantId: 'tenant-1' },
        permission: 'workspace.access'
      }
    ]);
  });

  it('passes through a deny decision', async () => {
    const check = createTenantPermissionChecker(() => ({
      authorize: async () => ({ allowed: false })
    }));
    expect(await check(user, 'tenant.manage')).toBe(false);
  });
});

describe('createCatalogAdminChecker', () => {
  it('asks for model.manage exactly', async () => {
    const seen: string[] = [];
    const isCatalogAdmin = createCatalogAdminChecker(async (_user, permission) => {
      seen.push(permission);
      return true;
    });
    expect(await isCatalogAdmin(user)).toBe(true);
    expect(seen).toEqual(['model.manage']);
  });
});

describe('createSkillAuthorizer', () => {
  const actor = { tenantId: 'tenant-1', userId: 'user-1' };

  it('lets a person use their own catalog without a management role', async () => {
    let directoryCalls = 0;
    const authorize = createSkillAuthorizer({
      accountParticipation: { ownsResourceCatalog: async () => true },
      hasTenantPermission: async () => {
        directoryCalls += 1;
        return false;
      }
    });
    expect(await authorize(actor, 'workspace.access')).toBe(true);
    expect(await authorize(actor, 'workspace.content.manage')).toBe(true);
    expect(directoryCalls).toBe(0);
  });

  it('falls through to directory authorization for shared scopes and non-owners', async () => {
    const seen: string[] = [];
    const authorize = createSkillAuthorizer({
      accountParticipation: { ownsResourceCatalog: async () => false },
      hasTenantPermission: async (_user, permission) => {
        seen.push(permission);
        return true;
      }
    });
    expect(await authorize(actor, 'workspace.access')).toBe(true);
    expect(await authorize(actor, 'skill.manage')).toBe(true);
    expect(seen).toEqual(['workspace.access', 'skill.manage']);
  });

  it('falls through when participation is not assembled', async () => {
    const authorize = createSkillAuthorizer({
      accountParticipation: null,
      hasTenantPermission: async () => false
    });
    expect(await authorize(actor, 'workspace.access')).toBe(false);
  });
});

describe('registerPrincipalResolution', () => {
  const principal = { kind: 'account', accountId: 'acc-1' } as unknown as Principal;

  function probeApp() {
    const app = Fastify({ logger: false });
    app.get('/probe', async (request) => ({
      principal: (request as { keecoPrincipal?: Principal | null }).keecoPrincipal ?? null
    }));
    return app;
  }

  it('attaches the resolved principal and the request facts', async () => {
    const app = probeApp();
    const seen: IncomingRequestFacts[] = [];
    registerPrincipalResolution(app, {
      resolve: async (facts) => {
        seen.push(facts);
        return principal;
      }
    });
    try {
      const response = await app.inject({ url: '/probe?x=1' });
      expect(response.json()).toEqual({ principal });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        url: '/probe?x=1',
        method: 'GET',
        loopback: true,
        trustedHostChannel: null
      });
    } finally {
      await app.close();
    }
  });

  it('keeps the request anonymous when resolution fails', async () => {
    const app = probeApp();
    registerPrincipalResolution(app, {
      resolve: async () => {
        throw new Error('authority down');
      }
    });
    try {
      const response = await app.inject({ url: '/probe' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ principal: null });
    } finally {
      await app.close();
    }
  });
});
