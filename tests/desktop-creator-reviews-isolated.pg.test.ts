import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { sha256Digest } from '@keeco/plugins/skills';
import { expect, it } from 'vitest';
import { startPersonalLocal } from '../apps/api/src/local-entry.js';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { createPersonalLocalRoot } from './helpers/personal-local.js';

const employeePath = '/api/self/v1/creator-reviews';
const adminPath = '/api/v1/agent-center/creator-reviews';
const devicePath = '/api/v1/device-resources/creator-reviews';

async function freePort() {
  const socket = createServer();
  await new Promise<void>((done) => socket.listen(0, '127.0.0.1', done));
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((done, reject) =>
    socket.close((error) => (error ? reject(error) : done()))
  );
  return port;
}

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'takes owner-authored SQLite versions through enterprise review and native publication over a real paired device connection',
  async () => {
    const world = await cloudCredentialWorld();
    const root = await createPersonalLocalRoot('keeco-desktop-creator-review-');
    let desktop: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    try {
      const { app, pool, cookieOf } = world;
      const cloud = await app.listen({ host: '127.0.0.1', port: 0 });
      const cloudHost = new URL(cloud).host;
      const tenantId = newEntityId();
      const otherTenantId = newEntityId();
      await pool.query(
        `INSERT INTO identity_tenants(id,name,kind,status)
        VALUES($1,'Desktop review enterprise','organization','active'), ($2,'Other','organization','active')`,
        [tenantId, otherTenantId]
      );
      async function cloudAccount(name: string, role: string, organization: string) {
        const email = name + '@example.test';
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'isolated-desktop-review-password' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const accountId = response.json().accountId as string;
        const userId = newEntityId();
        await pool.query(
          `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
           VALUES($1,$2,$3,$4,'active',$5,'!',now(),now())`,
          [userId, organization, email, name, JSON.stringify([role])]
        );
        await pool.query(
          'INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code=$2 AND NOT deleted',
          [userId, role]
        );
        await pool.query(
          'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
          [userId, accountId, organization]
        );
        return {
          accountId,
          userId,
          headers: { cookie: cookieOf(response), host: cloudHost, origin: cloud }
        };
      }
      const employee = await cloudAccount('desktop-employee', 'member', tenantId);
      const admin = await cloudAccount('desktop-reviewer', 'tenant_admin', tenantId);
      const outsider = await cloudAccount('other-employee', 'member', otherTenantId);
      await world.installConsole(tenantId);
      const activated = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/management-session',
        headers: admin.headers,
        payload: { tenantId }
      });
      expect(activated.statusCode, activated.body).toBe(200);
      const management = {
        ...admin.headers,
        cookie: [admin.headers.cookie, cookieOf(activated, true)].join('; '),
        'x-keeco-credential-audience': 'management'
      };

      const port = await freePort();
      const origin = 'http://127.0.0.1:' + port;
      const cookieName = 'isolated_desktop_reviews';
      const config = configSchema.parse({
        server: { port },
        personal: { dataRoot: root.data },
        artifacts: { directory: root.artifacts },
        identity: { mode: 'local-default', localOrigin: origin, cookieName },
        logging: { level: 'silent' }
      });
      const key = randomBytes(32);
      let desktopKey: string | undefined;
      let latestTransfer: string | undefined;
      const boot = () =>
        startPersonalLocal(config, {
          admissionRuns: true,
          hostKey: {
            id: 'isolated-desktop-review',
            state: async () => 'available',
            current: async () => ({ keyId: 'isolated-desktop-review', key }),
            historical: async () => null,
            close: async () => {}
          },
          outboundEnrollment: {
            fetchImpl: async (input, init) => {
              const url = new URL(String(input));
              expect(url.origin).toBe(cloud);
              if (url.pathname.endsWith('/pairing/consume'))
                desktopKey = (JSON.parse(String(init?.body)) as { deviceKey: string }).deviceKey;
              if (url.pathname === devicePath + '/submit') latestTransfer = String(init?.body);
              return fetch(input, init);
            }
          }
        });
      desktop = await boot();
      let owner = await desktop.owners.bootstrap({
        ip: '127.0.0.1',
        userAgent: 'isolated desktop review'
      });
      const ownerId = owner.owner.ownerId;
      const localHeaders = () => ({
        cookie: cookieName + '=' + owner.token,
        host: new URL(origin).host,
        origin
      });
      async function local(url: string, payload?: object, status = 200) {
        const response = await desktop!.app.inject({
          method: payload ? 'POST' : 'GET',
          url,
          headers: localHeaders(),
          ...(payload ? { payload } : {})
        });
        expect(response.statusCode, response.body).toBe(status);
        return response.json();
      }
      const authenticatedDevice = (action: string, payload: object, credential = desktopKey) =>
        app.inject({
          method: 'POST',
          url: devicePath + '/' + action,
          headers: {
            ...(credential ? { authorization: 'Bearer ' + credential } : {}),
            'content-type': 'application/json'
          },
          payload
        });
      const initial = await local(employeePath);
      expect(initial).toMatchObject({ desktop: true, targets: [], reviews: [] });
      expect((await authenticatedDevice('list', { hostId: ownerId }, '')).statusCode).toBe(401);
      const unsignedUpload = await app.inject({
        method: 'POST',
        url: devicePath + '/submit',
        headers: { 'content-type': 'application/json' },
        payload: 'not-json'
      });
      expect(unsignedUpload.statusCode).toBe(401);
      const issued = await app.inject({
        method: 'POST',
        url: '/api/v1/account/device-access',
        headers: employee.headers
      });
      expect(issued.statusCode, issued.body).toBe(200);
      await local('/api/v1/account/connection/connect', {
        authorizationCode: issued.json().authorizationCode,
        confirmAccountId: employee.accountId
      });
      const binding = (await local('/api/v1/account/connection')).connections[0];
      const destination = binding.id + '/' + tenantId;
      expect((await local(employeePath)).targets).toEqual([
        { id: destination, name: 'Desktop review enterprise' }
      ]);
      const postFromAnotherOrigin = await desktop.app.inject({
        method: 'POST',
        url: employeePath,
        headers: { ...localHeaders(), origin: 'https://other.example.test' },
        payload: { tenantId: destination, kind: 'agent', sourceId: newEntityId() }
      });
      expect(postFromAnotherOrigin.statusCode).toBe(403);
      const send = (kind: string, sourceId: string, status = 201) =>
        local(employeePath, { tenantId: destination, kind, sourceId }, status);
      const history = async (kind: string, workId: string) =>
        (await local(employeePath + '?' + new URLSearchParams({ kind, workId }))).reviews;
      const adminUrl = (kind: string, id: string, action = '') =>
        adminPath + '/' + id + action + '?' + new URLSearchParams({ tenantId, kind });
      const command = async (
        kind: string,
        id: string,
        action: string,
        fields: object = {},
        status = 200
      ) => {
        const response = await app.inject({
          method: 'POST',
          url: adminUrl(kind, id),
          headers: management,
          payload: { action, ...fields }
        });
        expect(response.statusCode, response.body).toBe(status);
        return response.json();
      };
      const details = async (kind: string, id: string) => {
        const response = await app.inject({ url: adminUrl(kind, id), headers: management });
        expect(response.statusCode, response.body).toBe(200);
        return response.json();
      };
      const cloudPost = async (url: string, payload: object, status = 201) => {
        const response = await app.inject({ method: 'POST', url, headers: management, payload });
        expect(response.statusCode, response.body).toBe(status);
        return response.json();
      };
      const expectReturn = async (kind: string, workId: string, id: string) => {
        const reason = '需要修改桌面版本：' + kind;
        await command(kind, id, 'return', { reason });
        expect((await history(kind, workId))[0]).toMatchObject({
          id,
          decision: 'returned',
          reason
        });
      };
      const expectDown = async (kind: string, workId: string, id: string) => {
        await command(kind, id, 'withdraw', { reason: '桌面验收完成' });
        expect((await history(kind, workId))[0]).toMatchObject({
          id,
          delivery: 'withdrawn',
          reason: '桌面验收完成'
        });
      };

      const skillInfo = { name: '桌面验收技能', description: '' };
      const skill = await local(
        '/api/v1/skill/personal',
        { ...skillInfo, instruction: '桌面技能初稿' },
        201
      );
      const skillFirst = await send('skill', skill.id);
      expect(await send('skill', skill.id, 200)).toMatchObject({ id: skillFirst.id });
      const kind = 'skill';
      expect((await details(kind, skillFirst.id)).inspection.entry).toBe('桌面技能初稿');
      expect(
        (
          await authenticatedDevice('submit', {
            ...JSON.parse(latestTransfer!),
            tenantId: otherTenantId
          })
        ).statusCode
      ).toBe(403);
      expect(
        (await app.inject({ url: adminUrl(kind, skillFirst.id), headers: employee.headers }))
          .statusCode
      ).toBe(403);
      await expectReturn(kind, skill.id, skillFirst.id);
      await send(kind, skill.id, 409);
      const skillSecond = await local(
        '/api/v1/skill/personal/revisions',
        {
          ...skillInfo,
          instruction: '桌面技能补充清单并重提',
          skillId: skill.id,
          expectedLatestRevisionId: skill.latestRevisionId
        },
        201
      );
      const skillRetry = await send(kind, skill.id);
      await command(kind, skillRetry.id, 'approve');
      const skillPublished = await command(kind, skillRetry.id, 'publish');
      expect(skillPublished.delivery).toBe('published');

      const entry =
        '---\nname: desktop-review-skill\ndescription: Desktop review attachment\n---\n核对带文件的桌面技能。';
      const attached = async (mediaType: string, bytes: string) => {
        const response = await desktop!.app.inject({
          method: 'POST',
          url: '/api/v1/skill/assets',
          headers: { ...localHeaders(), 'content-type': mediaType },
          payload: bytes
        });
        expect(response.statusCode, response.body).toBe(201);
        return response.json();
      };
      const entryReceipt = await attached('text/markdown', entry);
      const referenceContent = '桌面随附材料';
      const reference = await attached('text/plain', referenceContent);
      await local(
        '/api/v1/skill/revisions?id=' + skill.id,
        {
          expectedLatestRevisionId: skillSecond.id,
          manifest: {
            ...skillInfo,
            entry: 'SKILL.md',
            operations: ['execute'],
            inputSchemaDigest: sha256Digest('{}'),
            outputSchemaDigest: sha256Digest('{}'),
            assets: [
              {
                path: 'SKILL.md',
                kind: 'instruction',
                mediaType: 'text/markdown',
                contentDigest: entryReceipt.contentDigest,
                sizeBytes: Buffer.byteLength(entry)
              },
              {
                path: 'refs/notes.txt',
                kind: 'reference',
                mediaType: 'text/plain',
                contentDigest: reference.contentDigest,
                sizeBytes: Buffer.byteLength(referenceContent)
              }
            ]
          }
        },
        201
      );
      const skillUpdate = await send(kind, skill.id);
      const corrupt = JSON.parse(latestTransfer!);
      corrupt.transfer.version++;
      corrupt.transfer.files[0].contentBase64 = Buffer.from('different bytes').toString('base64');
      expect((await authenticatedDevice('submit', corrupt)).statusCode).toBe(409);
      expect((await history(kind, skill.id))[1].delivery).toBe('published');
      expect((await details(kind, skillUpdate.id)).inspection.entry).toContain(
        '核对带文件的桌面技能'
      );
      await command(kind, skillUpdate.id, 'approve');
      expect(await command(kind, skillUpdate.id, 'publish')).toMatchObject({
        targetId: skillPublished.targetId,
        delivery: 'published'
      });
      expect(
        (
          await pool.query(
            "SELECT 1 FROM artifacts WHERE tenant_id=$1 AND digest=$2 AND status='available'",
            [tenantId, reference.contentDigest]
          )
        ).rowCount
      ).toBeGreaterThan(0);
      await expectDown(kind, skill.id, skillUpdate.id);
      expect((await authenticatedDevice('submit', corrupt)).statusCode).toBe(422);
      expect(await history(kind, skill.id)).toHaveLength(3);
      expect((await authenticatedDevice('list', { hostId: newEntityId() })).json().reviews).toEqual(
        []
      );

      const agentSpec = {
        apiVersion: 'agent.tlaic.io/v1alpha1',
        kind: 'Agent',
        metadata: { key: 'desktop-employee-agent', name: '桌面验收智能体' },
        instructions: { system: '桌面智能体初稿' },
        graph: { nodes: [], controlEdges: [] },
        executionRequirements: {
          deploymentTarget: 'platform',
          networkPolicy: 'isolated',
          sandboxProvider: ''
        },
        triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
      };
      const agent = await local('/api/v1/agents', { name: '桌面验收智能体', spec: agentSpec }, 201);
      const reviseAgent = (expectedVersion: number, system: string) =>
        local('/api/v1/agents/draft/update?agentId=' + agent.id, {
          expectedVersion,
          spec: { ...agentSpec, instructions: { system } }
        });
      const agentFirst = await send('agent', agent.id);
      await expectReturn('agent', agent.id, agentFirst.id);
      await reviseAgent(1, '桌面智能体补充要求并重提');
      const agentSecond = await send('agent', agent.id);
      const approveAgent = await command('agent', agentSecond.id, 'approve');
      const targetAgent = approveAgent.targetId;
      const agentQuery = '?agentId=' + targetAgent + '&enterpriseId=' + tenantId;
      const release = async (version: number) => {
        const candidate = await cloudPost('/api/v1/agents/candidates/build' + agentQuery, {
          expectedDraftVersion: version
        });
        const admitted = await cloudPost(
          '/api/v1/agents/candidates/admission-decisions' +
            agentQuery +
            '&candidateId=' +
            candidate.candidate.id,
          {}
        );
        expect(admitted.decision.outcome).toBe('approved');
        await cloudPost('/api/v1/agents/releases' + agentQuery, {
          revisionId: admitted.revision.id,
          channel: 'stable',
          publicationTarget: 'enterprise'
        });
      };
      await release(1);
      expect((await history('agent', agent.id))[0].delivery).toBe('published');
      await reviseAgent(2, '桌面智能体更新版本');
      const agentUpdate = await send('agent', agent.id);
      expect((await history('agent', agent.id))[1].delivery).toBe('published');
      expect(await command('agent', agentUpdate.id, 'approve')).toMatchObject({
        targetId: targetAgent
      });
      await release(2);
      expect((await history('agent', agent.id))[1].delivery).toBe('superseded');
      await expectDown('agent', agent.id, agentUpdate.id);
      expect((await history('agent', agent.id))[1].delivery).toBe('withdrawn');

      const packageKey = 'desktop-review-tools';
      const pluginVersion = async (version: string, expectedHeadDigest?: string) => {
        const release = await local('/api/v1/standard-plugins/imports?scope=own', {
          authored: version !== '1.0.2',
          format: 'keeco-manifest',
          idempotencyKey: 'desktop-review-' + version,
          ...(expectedHeadDigest ? { expectedHeadDigest } : {}),
          files: Object.entries({
            'keeco.yaml': `apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata: {name: ${packageKey}, version: ${version}}\nspec: {patches: {insert: [{id: ${packageKey}, name: ${packageKey}}]}}`,
            'package.json': JSON.stringify({
              name: packageKey,
              version,
              type: 'module',
              main: 'index.js'
            }),
            'index.js': `// Desktop review version ${version}\nexport default {name: '${packageKey}', apply() {}};`
          }).map(([path, content]) => ({
            path,
            contentBase64: Buffer.from(content).toString('base64')
          }))
        });
        return release.revision;
      };
      const pluginFirst = await pluginVersion('1.0.0');
      const pluginInitial = await send('plugin', pluginFirst.packageId);
      await expectReturn('plugin', packageKey, pluginInitial.id);
      const pluginSecond = await pluginVersion('1.0.1', pluginFirst.digest);
      const pluginRetry = await send('plugin', pluginSecond.packageId);
      const preview = await app.inject({
        url: adminUrl('plugin', pluginRetry.id, '/file') + '&path=index.js',
        headers: management
      });
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.json().content).toContain('Desktop review version 1.0.1');
      await command('plugin', pluginRetry.id, 'approve');
      await command('plugin', pluginRetry.id, 'publish', {}, 409);
      await command('plugin', pluginRetry.id, 'approve-code', { digest: pluginSecond.digest });
      const pluginPublished = await command('plugin', pluginRetry.id, 'publish');
      expect(pluginPublished.delivery).toBe('published');
      const pluginThird = await pluginVersion('1.0.2', pluginSecond.digest);
      const pluginUpdate = await send('plugin', pluginThird.packageId);
      expect((await history('plugin', packageKey))[1].delivery).toBe('published');
      await command('plugin', pluginUpdate.id, 'approve');
      await command('plugin', pluginUpdate.id, 'approve-code', { digest: pluginThird.digest });
      expect(await command('plugin', pluginUpdate.id, 'publish')).toMatchObject({
        targetId: pluginPublished.targetId,
        delivery: 'published'
      });
      await expectDown('plugin', packageKey, pluginUpdate.id);

      // The local SQLite originals remain, and review history survives host restart.
      await desktop.close();
      desktop = await boot();
      owner = await desktop.owners.bootstrap({
        ip: '127.0.0.1',
        userAgent: 'isolated desktop review'
      });
      expect(owner.owner.ownerId).toBe(ownerId);
      expect((await history('plugin', packageKey)).map((row: { id: string }) => row.id)).toEqual([
        pluginUpdate.id,
        pluginRetry.id,
        pluginInitial.id
      ]);
      expect((await local('/api/v1/agents/draft?agentId=' + agent.id)).version).toBe(3);
      expect(
        (await app.inject({ url: employeePath, headers: outsider.headers })).json().reviews
      ).toEqual([]);

      // Expired or revoked grants never fall back to another account or browser session.
      await pool.query("UPDATE identity_users SET status='suspended' WHERE id=$1", [
        employee.userId
      ]);
      expect((await local(employeePath)).targets).toEqual([]);
      const revoked = await app.inject({
        method: 'POST',
        url: '/api/v1/account/device-access/' + binding.deviceId + '/revoke',
        headers: employee.headers
      });
      expect(revoked.statusCode, revoked.body).toBe(200);
      expect((await authenticatedDevice('list', { hostId: ownerId })).statusCode).toBe(401);
      expect((await local(employeePath)).unavailable).toHaveLength(1);
      await local('/api/v1/account/connection/' + binding.id + '/revoke', {});
      await pool.query("UPDATE identity_users SET status='active' WHERE id=$1", [employee.userId]);
      const reconnect = await app.inject({
        method: 'POST',
        url: '/api/v1/account/device-access',
        headers: employee.headers
      });
      expect(reconnect.statusCode, reconnect.body).toBe(200);
      await local('/api/v1/account/connection/connect', {
        authorizationCode: reconnect.json().authorizationCode,
        confirmAccountId: employee.accountId
      });
      expect((await local(employeePath)).targets[0].id).not.toBe(destination);
      expect((await history('plugin', packageKey))[0]).toMatchObject({
        id: pluginUpdate.id,
        delivery: 'withdrawn'
      });
    } finally {
      await desktop?.close();
      await root.cleanup();
      await world.close();
    }
  },
  150_000
);
