import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { expect, it } from 'vitest';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

const employeePath = '/api/self/v1/creator-reviews';
const adminPath = '/api/v1/agent-center/creator-reviews';
const origin = 'http://localhost';

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'links employee submissions to scoped enterprise decisions and live agent, skill and plugin versions',
  async () => {
    const fixturePath = process.env.KEECO_TEST_COMMUNITY_FIXTURE;
    const fixture = fixturePath
      ? (JSON.parse(await readFile(fixturePath, 'utf8')) as {
          admin: string;
          community: string;
          identityKeyFile: string;
          password: string;
          teamId: string;
          scannerProvider?: string;
        })
      : null;
    if (
      fixture &&
      ![fixture.admin, fixture.community].every((url) => /^http:\/\/127\.0\.0\.1:\d+$/.test(url))
    )
      throw new Error('Community acceptance requires isolated loopback endpoints');
    const { app, pool, cookieOf, close, installConsole } = await cloudCredentialWorld({
      maxConnections: 8,
      ...(fixture
        ? {
            pluginCommunity: {
              origin: fixture.community,
              publishOrigin: fixture.admin,
              identityKeyFile: fixture.identityKeyFile
            }
          }
        : {})
    });
    // A response the server destroys mid-request names no route of its own.
    const inject = app.inject.bind(app);
    app.inject = ((options: { method?: string; url: string }) =>
      inject(options as never).catch((error: unknown) => {
        throw new Error(`${options.method ?? 'GET'} ${options.url} :: ${String(error)}`);
      })) as typeof app.inject;
    try {
      const tenantId = newEntityId();
      const otherTenant = newEntityId();
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Enterprise','organization','active'),($2,'Other','organization','active')",
        [tenantId, otherTenant]
      );
      const login = async (
        email: string,
        role: 'member' | 'tenant_admin',
        organization: string
      ) => {
        const id = newEntityId();
        const payload = { email: email + '@example.test', password: 'creator-review-password' };
        const registered = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload
        });
        expect(registered.statusCode, registered.body).toBe(201);
        await pool.query(
          "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,$4,'active',$5,'!',now(),now())",
          [id, organization, payload.email, email, JSON.stringify([role])]
        );
        await pool.query(
          'INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code=$2 AND NOT deleted',
          [id, role]
        );
        await pool.query(
          'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
          [id, registered.json().accountId, organization]
        );
        const signed = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload });
        expect(signed.statusCode, signed.body).toBe(200);
        const headers: Record<string, string> = { origin, cookie: cookieOf(signed) };
        if (role === 'tenant_admin') {
          await installConsole(organization);
          const session = await app.inject({
            method: 'POST',
            url: '/api/v1/auth/management-session',
            headers,
            payload: { tenantId: organization }
          });
          expect(session.statusCode, session.body).toBe(200);
          headers.cookie += '; ' + cookieOf(session, true);
          headers['x-keeco-credential-audience'] = 'management';
        }
        return { id, headers };
      };
      const [employee, colleague, admin, outsider] = await Promise.all([
        login('employee', 'member', tenantId),
        login('colleague', 'member', tenantId),
        login('reviewer', 'tenant_admin', tenantId),
        login('outsider', 'tenant_admin', otherTenant)
      ]);
      async function read(url: string, headers = employee.headers, status = 200) {
        const response = await app.inject({ url, headers });
        expect(response.statusCode, response.body).toBe(status);
        return response.json();
      }
      async function post(url: string, payload: object, headers = employee.headers, status = 200) {
        const response = await app.inject({ method: 'POST', url, headers, payload });
        expect(response.statusCode, response.body).toBe(status);
        return response.json();
      }
      const inbox = (kind: string, id?: string, tenant = tenantId) =>
        adminPath + (id ? '/' + id : '') + '?' + new URLSearchParams({ kind, tenantId: tenant });
      const submit = (kind: string, sourceId: string, status = 201) =>
        post(employeePath, { tenantId, kind, sourceId }, employee.headers, status);
      const act = (kind: string, id: string, action: string, fields: object = {}, status = 200) =>
        post(inbox(kind, id), { action, ...fields }, admin.headers, status);
      const history = async (kind: string) => (await read(employeePath + '?kind=' + kind)).reviews;
      const communityQuery = '?kind=skill&tenantId=' + tenantId;
      const connectionPath = adminPath + '/community' + communityQuery;
      const communityPath = (id: string, kind = 'skill') =>
        adminPath + '/' + id + '/community?' + new URLSearchParams({ kind, tenantId });
      const communityApi = async (path: string, body?: object, token?: string) => {
        if (!fixture) throw new Error('Missing community fixture');
        const response = await fetch(fixture.admin + '/api' + path, {
          method: body ? 'POST' : 'GET',
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: 'Bearer ' + token } : {})
          },
          ...(body ? { body: JSON.stringify(body) } : {})
        });
        expect(response.ok, path + ' HTTP ' + response.status).toBe(true);
        return response.json();
      };
      const communityLogin = async (username: string) => {
        const verifier = randomBytes(32).toString('base64url');
        const redirect_uri = fixture!.admin + '/oauth/callback';
        const authorization = await communityApi('/oauth/authorize', {
          username,
          password: fixture!.password,
          redirect_uri,
          client_id: 'admin',
          response_type: 'code',
          state: randomBytes(18).toString('hex'),
          code_challenge_method: 'S256',
          code_challenge: createHash('sha256').update(verifier).digest('base64url')
        });
        return (
          await communityApi('/oauth/token', {
            client_id: 'admin',
            grant_type: 'authorization_code',
            redirect_uri,
            code: new URL(authorization.redirect_uri).searchParams.get('code'),
            code_verifier: verifier
          })
        ).access_token as string;
      };
      expect((await read(employeePath)).targets).toEqual([{ id: tenantId, name: 'Enterprise' }]);

      // Skill: immutable send, required reason, owner-only history, stable target, native revocation.
      const skill = await post(
        '/api/v1/skill/personal',
        {
          name: 'Employee skill',
          description: '',
          instruction: 'V1 original instruction.'
        },
        employee.headers,
        201
      );
      await post(
        employeePath,
        { tenantId, kind: 'skill', sourceId: skill.id },
        colleague.headers,
        404
      );
      await post(
        employeePath,
        { tenantId: otherTenant, kind: 'skill', sourceId: skill.id },
        employee.headers,
        403
      );
      const first = await submit('skill', skill.id);
      expect(await submit('skill', skill.id, 200)).toMatchObject({ id: first.id });
      const reviseSkill = (latest: string, instruction: string) =>
        post(
          '/api/v1/skill/personal/revisions',
          {
            skillId: skill.id,
            expectedLatestRevisionId: latest,
            name: 'Employee skill',
            description: '',
            instruction
          },
          employee.headers,
          201
        );
      const secondVersion = await reviseSkill(skill.latestRevisionId, 'V2 corrected instruction.');
      await submit('skill', skill.id, 409);
      await read(inbox('skill'), employee.headers, 403);
      await read(inbox('skill', first.id, otherTenant), outsider.headers, 404);
      await read(inbox('skill', first.id), outsider.headers, 403);
      expect((await read(employeePath, colleague.headers)).reviews).toEqual([]);
      expect((await read(inbox('skill', first.id), admin.headers)).inspection.entry).toContain(
        'V1 original'
      );
      await act('skill', first.id, 'return', { reason: '' }, 400);
      await act('skill', first.id, 'return', { reason: 'Update the instruction.' });
      expect((await history('skill'))[0]).toMatchObject({
        decision: 'returned',
        reason: 'Update the instruction.'
      });
      const second = await submit('skill', skill.id);
      expect(await act('skill', second.id, 'approve')).toMatchObject({
        delivery: 'awaiting_publish'
      });
      const published = await act('skill', second.id, 'publish');
      expect(published.delivery).toBe('published');
      let communityBody: Record<string, unknown> | undefined;
      let liveCommunityId: string | undefined;
      let ownerToken: string | undefined;
      let moderationToken: string | undefined;
      const moderate = async (id: string, status: 'approved' | 'rejected', reason: string) => {
        const detail = await communityApi('/capabilities/detail?id=' + id, undefined, ownerToken);
        await communityApi(
          '/admin/skills/review',
          { id, status, reason, revision: detail.reviewRevision },
          moderationToken
        );
      };
      const submitCommunityListing = async (
        kind: 'agent' | 'plugin',
        reviewId: string,
        key: string,
        version: string
      ) => {
        const path = communityPath(reviewId, kind);
        const remote = await post(
          path,
          {
            key,
            version,
            expectedPublisherId: communityBody?.expectedPublisherId,
            expectedTeamId: fixture?.teamId,
            authorization: { agreed: true, statementVersion: 'v1' }
          },
          admin.headers,
          201
        );
        const before = (await read(path, admin.headers)).review;
        expect(before).toMatchObject({ id: remote.id, kind, version, reviewStatus: 'pending' });
        await moderate(remote.id, 'approved', 'Enterprise end-to-end fixture');
        expect((await read(path, admin.headers)).review).toMatchObject({
          isListed: true,
          publishedVersion: version
        });
        return remote.id as string;
      };
      if (fixture) {
        [ownerToken, moderationToken] = await Promise.all([
          communityLogin('member'),
          communityLogin('admin')
        ]);
        await post(connectionPath, { action: 'authorize' }, employee.headers, 403);
        await post(connectionPath, { action: 'authorize' }, outsider.headers, 403);
        const attempt = await post(connectionPath, { action: 'authorize' }, admin.headers);
        const teams = await communityApi('/team/publishing', undefined, ownerToken);
        const team = teams.find((item: { id: string }) => item.id === fixture.teamId);
        expect(team?.name).toBeTruthy();
        const { chromium } = await import('playwright');
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage();
          page.setDefaultTimeout(12_000);
          await page.goto(attempt.url);
          await page.getByRole('tab', { name: '密码登录' }).click();
          await page.getByPlaceholder('请输入手机号、用户名或邮箱').fill('member');
          await page.getByPlaceholder('请输入密码').fill(fixture.password);
          await page.getByRole('checkbox', { name: '我已阅读隐私政策并同意用户协议' }).check();
          await page.locator('button[type=submit]').click();
          await page.getByRole('heading', { name: '允许 KeeCo 企业连接社区团队？' }).waitFor();
          const approveConnection = page.getByRole('button', { name: '允许授权' });
          expect(await approveConnection.isDisabled()).toBe(true);
          await page.getByRole('combobox', { name: '选择社区团队' }).click();
          await page.getByText(team.name, { exact: true }).click();
          await page.getByRole('checkbox', { name: '投稿技能', exact: true }).check();
          await page.getByRole('checkbox', { name: '投稿插件和智能体', exact: true }).check();
          await approveConnection.click();
          await page.getByText('已授权 KeeCo', { exact: true }).waitFor();
        } finally {
          await browser.close();
        }
        const linked = await read(connectionPath, admin.headers);
        expect(linked).toMatchObject({
          team: { id: fixture.teamId },
          authorization: { state: 'verified' }
        });
        communityBody = {
          key: 'enterprise-' + newEntityId().slice(-12),
          version: '1.0.0',
          expectedPublisherId: linked.account.id,
          expectedTeamId: fixture.teamId,
          tags: ['KeeCo'],
          compatibility: { operatingSystems: ['darwin'], clientTypes: ['desktop'] },
          authorization: { agreed: true, statementVersion: 'v1' }
        };
        await post(communityPath(first.id), communityBody, admin.headers, 409);
        const remote = await post(communityPath(second.id), communityBody, admin.headers, 201);
        liveCommunityId = remote.id;
        const assessmentPath =
          '/admin/ai-assessments?resourceType=capability&resourceId=' + remote.id;
        const { target } = await communityApi(assessmentPath, undefined, moderationToken);
        if (target.canQueue)
          await communityApi(
            '/admin/ai-assessments/queue',
            {
              resourceId: remote.id,
              version: target.version,
              packageDigest: target.packageDigest,
              ...(target.jobId ? { jobId: target.jobId } : {})
            },
            moderationToken
          );
        await expect
          .poll(
            async () => (await communityApi(assessmentPath, undefined, moderationToken)).reports[0],
            {
              timeout: 30_000
            }
          )
          .toMatchObject({
            status: 'completed',
            packageVersion: '1.0.0',
            stale: false,
            ...(fixture.scannerProvider ? { provider: fixture.scannerProvider } : {})
          });
        await moderate(remote.id, 'approved', 'Enterprise end-to-end fixture');
        expect((await read(communityPath(second.id), admin.headers)).review).toMatchObject({
          id: remote.id,
          isListed: true,
          publishedVersion: '1.0.0'
        });
      }
      const thirdVersion = await reviseSkill(secondVersion.id, 'V3 new instruction.');
      const third = await submit('skill', skill.id);
      expect(await history('skill')).toMatchObject([
        { id: third.id, decision: 'pending' },
        { id: second.id, delivery: 'published' },
        { id: first.id, decision: 'returned' }
      ]);
      await act('skill', third.id, 'approve');
      expect(await act('skill', third.id, 'publish')).toMatchObject({
        targetId: published.targetId,
        delivery: 'published'
      });
      expect((await history('skill'))[1].delivery).toBe('superseded');
      if (communityBody && liveCommunityId) {
        const update = { ...communityBody, version: '1.1.0' };
        expect(await post(communityPath(third.id), update, admin.headers, 201)).toMatchObject({
          id: liveCommunityId
        });
        const remote = await read(communityPath(third.id), admin.headers);
        expect(remote.review).toMatchObject({ reviewStatus: 'pending', publishedVersion: '1.0.0' });
        await moderate(liveCommunityId, 'rejected', '请补充版本说明');
        expect((await read(communityPath(third.id), admin.headers)).review).toMatchObject({
          reviewStatus: 'rejected',
          reviewNote: '请补充版本说明',
          publishedVersion: '1.0.0'
        });
        await reviseSkill(thirdVersion.id, 'V4 revised after community moderation.');
        const fourth = await submit('skill', skill.id);
        await act('skill', fourth.id, 'approve');
        await act('skill', fourth.id, 'publish');
        expect(await post(communityPath(fourth.id), update, admin.headers, 201)).toMatchObject({
          id: liveCommunityId
        });
        await moderate(liveCommunityId, 'approved', '已补充版本说明');
        await communityApi('/skills/delist', { id: liveCommunityId }, ownerToken);
        expect((await read(communityPath(fourth.id), admin.headers)).review).toMatchObject({
          isListed: false
        });
        await act('skill', fourth.id, 'withdraw', { reason: 'Content has expired.' });
      } else {
        await act('skill', third.id, 'withdraw', { reason: 'Content has expired.' });
      }
      expect((await history('skill'))[0]).toMatchObject({
        delivery: 'withdrawn',
        reason: 'Content has expired.'
      });
      const skillRows = await pool.query(
        'SELECT tenant_id, latest_revision_number, latest_revision_revoked FROM skills WHERE id=$1',
        [published.targetId]
      );
      expect(skillRows.rows).toEqual([
        {
          tenant_id: tenantId,
          latest_revision_number: fixture ? '3' : '2',
          latest_revision_revoked: true
        }
      ]);

      // Agent: reviewed draft, real construction and admission, stale release rejected on update.
      const agentSpec = {
        apiVersion: 'agent.tlaic.io/v1alpha1',
        kind: 'Agent',
        metadata: { key: 'employee-agent', name: 'Employee agent' },
        instructions: { system: 'V1 first system instruction.' },
        graph: { nodes: [], controlEdges: [] },
        executionRequirements: {
          deploymentTarget: 'platform',
          networkPolicy: 'isolated',
          sandboxProvider: ''
        },
        triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
      };
      const agent = await post(
        '/api/v1/agents',
        { name: 'Employee agent', spec: agentSpec },
        employee.headers,
        201
      );
      const agentReview = await submit('agent', agent.id);
      const approvedAgent = await act('agent', agentReview.id, 'approve');
      const agentQuery = '?agentId=' + approvedAgent.targetId + '&enterpriseId=' + tenantId;
      async function buildAgent(draftVersion: number) {
        const build = await post(
          '/api/v1/agents/candidates/build' + agentQuery,
          { expectedDraftVersion: draftVersion },
          admin.headers,
          201
        );
        const admission = await post(
          '/api/v1/agents/candidates/admission-decisions' +
            agentQuery +
            '&candidateId=' +
            build.candidate.id,
          {},
          admin.headers,
          201
        );
        expect(admission.decision.outcome).toBe('approved');
        return admission.revision.id;
      }
      const releaseAgent = (revisionId: string, status = 201) =>
        post(
          '/api/v1/agents/releases' + agentQuery,
          { revisionId, channel: 'stable', publicationTarget: 'enterprise' },
          admin.headers,
          status
        );
      const revision = await buildAgent(1);
      await post(
        '/api/v1/agents/releases' + agentQuery,
        { revisionId: revision, channel: 'stable' },
        admin.headers,
        403
      );
      await releaseAgent(revision);
      const agentCommunityKey = 'enterprise-agent-' + newEntityId().slice(-12);
      const communityAgentId = fixture
        ? await submitCommunityListing('agent', agentReview.id, agentCommunityKey, '1.0.0')
        : undefined;
      expect((await history('agent'))[0].delivery).toBe('published');
      await post(
        '/api/v1/agents/draft/update' + agentQuery,
        {
          expectedVersion: 1,
          spec: { ...agentSpec, instructions: { system: 'Unreviewed enterprise instruction.' } }
        },
        admin.headers
      );
      const unreviewedRevision = await buildAgent(2);
      await releaseAgent(unreviewedRevision, 403);
      await post('/api/v1/agents/draft/update?agentId=' + agent.id, {
        expectedVersion: 1,
        spec: { ...agentSpec, instructions: { system: 'V2 new system instruction.' } }
      });
      const agentUpdate = await submit('agent', agent.id);
      expect((await history('agent'))[1].delivery).toBe('published');
      expect(await act('agent', agentUpdate.id, 'approve')).toMatchObject({
        targetId: approvedAgent.targetId
      });
      await releaseAgent(revision, 403);
      await releaseAgent(unreviewedRevision, 403);
      await releaseAgent(await buildAgent(3));
      if (communityAgentId) {
        expect(
          await submitCommunityListing('agent', agentUpdate.id, agentCommunityKey, '1.1.0')
        ).toBe(communityAgentId);
        await communityApi('/skills/delist', { id: communityAgentId }, ownerToken);
        expect(
          (await read(communityPath(agentUpdate.id, 'agent'), admin.headers)).review.isListed
        ).toBe(false);
      }
      expect((await history('agent'))[0].delivery).toBe('published');
      await act('agent', agentUpdate.id, 'withdraw', { reason: 'Agent replaced.' });
      expect((await history('agent'))[0].delivery).toBe('withdrawn');
      expect((await history('agent'))[1].delivery).toBe('withdrawn');

      // Plugin: manifest parsing and immutable files, separate code decision, upgrade and disable.
      const importPlugin = (version: string, expectedHeadDigest?: string) =>
        post('/api/v1/standard-plugins/imports?scope=own', {
          authored: true,
          format: 'keeco-manifest',
          idempotencyKey: 'review-fixture-' + version,
          ...(expectedHeadDigest ? { expectedHeadDigest } : {}),
          files: Object.entries({
            'keeco.yaml':
              'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata: {name: employee-tools, version: ' +
              version +
              '}\nspec: {contains: {skills: [brief]}}\n---\napiVersion: keeco.dev/v1alpha1\nkind: Skill\nmetadata: {name: brief}\nspec: {path: skills/brief/SKILL.md}',
            'skills/brief/SKILL.md':
              '---\nname: brief\ndescription: Meeting brief\n---\nPrepare an agenda for version ' +
              version
          }).map(([path, text]) => ({ path, contentBase64: Buffer.from(text).toString('base64') }))
        }).then((result) => result.revision);
      const plugin = await importPlugin('1.0.0');
      const pluginReview = await submit('plugin', plugin.packageId);
      const fileQuery =
        '?' + new URLSearchParams({ tenantId, kind: 'plugin', path: 'skills/brief/SKILL.md' });
      expect(
        (await read(adminPath + '/' + pluginReview.id + '/file' + fileQuery, admin.headers)).content
      ).toContain('1.0.0');
      await act('plugin', pluginReview.id, 'approve');
      await act('plugin', pluginReview.id, 'publish', {}, 409);
      await act('plugin', pluginReview.id, 'approve-code', { digest: plugin.digest });
      const pluginPublished = await act('plugin', pluginReview.id, 'publish');
      expect(pluginPublished.delivery).toBe('published');
      const pluginCommunityKey = 'enterprise-plugin-' + newEntityId().slice(-12);
      const communityPluginId = fixture
        ? await submitCommunityListing('plugin', pluginReview.id, pluginCommunityKey, '1.0.0')
        : undefined;
      const pluginV2 = await importPlugin('1.0.1', plugin.digest);
      const pluginUpdate = await submit('plugin', pluginV2.packageId);
      expect((await history('plugin'))[1].delivery).toBe('published');
      await act('plugin', pluginUpdate.id, 'approve');
      await act('plugin', pluginUpdate.id, 'approve-code', { digest: pluginV2.digest });
      expect(await act('plugin', pluginUpdate.id, 'publish')).toMatchObject({
        targetId: pluginPublished.targetId,
        delivery: 'published'
      });
      if (communityPluginId) {
        expect(
          await submitCommunityListing('plugin', pluginUpdate.id, pluginCommunityKey, '1.1.0')
        ).toBe(communityPluginId);
        await communityApi('/skills/delist', { id: communityPluginId }, ownerToken);
        expect(
          (await read(communityPath(pluginUpdate.id, 'plugin'), admin.headers)).review.isListed
        ).toBe(false);
        await post(connectionPath, { action: 'disconnect' }, admin.headers);
        expect((await read(connectionPath, admin.headers)).account).toBeNull();
      }
      expect((await history('plugin'))[1].delivery).toBe('superseded');
      await act('plugin', pluginUpdate.id, 'withdraw', { reason: 'Plugin removed.' });
      expect((await history('plugin'))[0]).toMatchObject({
        delivery: 'withdrawn',
        reason: 'Plugin removed.'
      });

      const executable = (
        await post('/api/v1/standard-plugins/imports?scope=own', {
          authored: true,
          idempotencyKey: 'review-executable-plugin',
          format: 'keeco-manifest',
          files: Object.entries({
            'keeco.yaml': [
              'apiVersion: keeco.dev/v1alpha1',
              'kind: Plugin',
              'metadata: {name: creator-review-fixture, version: 1.0.0}',
              'spec: {patches: {insert: [{id: creator-review-fixture, name: creator-review-fixture}]}}'
            ].join('\n'),
            'package.json': JSON.stringify({
              name: 'creator-review-fixture',
              version: '1.0.0',
              type: 'module',
              main: 'index.js'
            }),
            'index.js': 'export default { name: "creator-review-fixture", apply() {} };'
          }).map(([path, text]) => ({ path, contentBase64: Buffer.from(text).toString('base64') }))
        })
      ).revision;
      const executableReview = await submit('plugin', executable.packageId);
      await act('plugin', executableReview.id, 'approve');
      await act('plugin', executableReview.id, 'approve-code', { digest: plugin.digest }, 409);
      await act('plugin', executableReview.id, 'approve-code', { digest: executable.digest });
      expect(await act('plugin', executableReview.id, 'publish')).toMatchObject({
        delivery: 'published'
      });
      expect(
        await act('plugin', executableReview.id, 'withdraw', { reason: 'Fixture complete.' })
      ).toMatchObject({ delivery: 'withdrawn' });

      const { rows } = await pool.query(
        "SELECT actor_user_id, action FROM identity_audit_log WHERE tenant_id=$1 AND resource_type='enterprise_creator_review'",
        [tenantId]
      );
      expect(rows).toEqual(
        expect.arrayContaining([
          { actor_user_id: employee.id, action: 'creator_review.submit' },
          { actor_user_id: admin.id, action: 'creator_review.return' },
          { actor_user_id: admin.id, action: 'creator_review.publish' },
          { actor_user_id: admin.id, action: 'creator_review.withdraw' }
        ])
      );
      await pool.query("UPDATE identity_users SET status='suspended' WHERE id=$1", [employee.id]);
      expect((await read(employeePath)).reviews).toEqual([]);
    } finally {
      await close();
    }
  },
  90_000
);
