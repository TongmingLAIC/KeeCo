import { newEntityId } from '@keeco/ids';
import { accountWorld, managementCookie } from './account-world.js';

/** A real, explicitly installed enterprise application in accountWorld's disposable schema. */
export async function messagingWorld(
  cleanup: (() => Promise<unknown>)[],
  prefix: string,
  provider: string
) {
  const testTenantId = newEntityId();
  const world = await accountWorld(cleanup, prefix, { runtime: { tenantId: testTenantId } });
  await world.pool.query(
    "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Messaging test','organization','active') ON CONFLICT(id) DO NOTHING",
    [testTenantId]
  );
  await world.identity.createUser({
    email: 'fixture-admin@example.com',
    displayName: 'Admin',
    roles: ['tenant_admin'],
    password: 'fixture-password-1'
  });
  const login = await world.accounts.login({
    email: 'fixture-admin@example.com',
    password: 'fixture-password-1',
    ip: null,
    userAgent: null,
    rememberMe: false
  });
  if (!login) throw new Error('Isolated administrator login failed');
  const headers = {
    cookie: await managementCookie(
      world.app,
      `${world.config.identity.cookieName}=${login.token}`,
      'fixture-password-1',
      testTenantId
    ),
    origin: 'http://localhost',
    'x-keeco-credential-audience': 'management'
  };
  const installed = await world.app.inject({
    method: 'POST',
    url: `/api/v1/standard-plugins/builtins/${provider}/install`,
    headers,
    payload: {}
  });
  if (installed.statusCode !== 200)
    throw new Error('Application install failed: ' + installed.body);
  const enabled = await world.app.inject({
    method: 'POST',
    url: `/api/v1/standard-plugins/installations/${installed.json().id}/enable`,
    headers,
    payload: { expectedControlVersion: installed.json().controlVersion }
  });
  if (enabled.statusCode !== 200) throw new Error('Application enable failed: ' + enabled.body);
  return { ...world, testTenantId };
}
