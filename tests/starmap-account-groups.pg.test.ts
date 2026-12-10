import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { currentEnterpriseGroupDirectory } from '../apps/api/src/web/starmap-access.js';
import { accountWorld, accountCookie, managementCookie } from './helpers/account-world.js';

it.skipIf(
  !existsSync(resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))
)(
  'keeps the account directory separate from its verified enterprise management scope',
  async () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    onTestFinished(async () => {
      for (const close of cleanup.reverse()) await close();
    });
    const { app } = await accountWorld(cleanup, 'starmap_groups');
    const password = 'Isolated-starmap-password-123';
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'starmap@example.test', password }
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const cookie = accountCookie(registered);
    const team = await app.inject({
      method: 'POST',
      url: '/api/v1/team-spaces',
      headers: { cookie },
      payload: { name: '共享空间' }
    });
    expect(team.statusCode, team.body).toBe(201);
    const path = '/api/v1/starmap/agent-groups';
    const create = (name: string, headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: path, headers, payload: { name, memberIds: [] } });
    const personal = await create('个人群', { cookie });
    expect(personal.statusCode, personal.body).toBe(200);
    const management = {
      cookie: await managementCookie(app, cookie, password, team.json().id),
      'x-keeco-credential-audience': 'management'
    };
    const enterprise = await create('团队群', management);
    expect(enterprise.statusCode, enterprise.body).toBe(200);
    expect((await app.inject({ url: path, headers: management })).json()).toMatchObject({
      canManage: true,
      groups: [enterprise.json().group]
    });
    expect((await app.inject({ url: path, headers: { cookie } })).json()).toMatchObject({
      canManage: true,
      groups: [personal.json().group],
      enterpriseGroups: []
    });
    const crossScope = await app.inject({
      method: 'PATCH',
      url: path + '/' + enterprise.json().group.id,
      headers: { cookie },
      payload: { name: '新名字', version: 1, memberIds: [] }
    });
    expect(crossScope.statusCode, crossScope.body).toBe(404);
    expect((await app.inject({ url: path })).statusCode).toBe(401);
  },
  300_000
);

it('hides group names and members withdrawn between the enterprise directory reads', () => {
  const observed = [
    {
      id: 'one',
      version: 1,
      name: 'Partly available',
      members: [
        { id: 'agent:a', name: 'old' },
        { id: 'agent:b', name: 'lost' }
      ]
    },
    { id: 'two', version: 2, name: 'Withdrawn', members: [{ id: 'agent:b', name: 'lost' }] },
    { id: 'three', version: 1, name: 'Empty', members: [] }
  ];
  const current = [{ id: 'a', name: 'current', source: { id: 't', name: 'Team', kind: 'team' } }];
  const visible = { ...observed[0]!, members: [{ id: 'agent:a', name: 'current' }] };
  expect(currentEnterpriseGroupDirectory(observed, current, false)).toEqual({
    candidates: visible.members,
    groups: [visible]
  });
  expect(currentEnterpriseGroupDirectory(observed, current, true).groups).toEqual([
    visible,
    { ...observed[1], members: [] },
    observed[2]
  ]);
});
