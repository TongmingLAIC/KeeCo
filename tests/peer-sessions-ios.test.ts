import { acceptancePath } from '../scripts/acceptance/acceptance-location.mjs';
import { it, expect } from 'vitest';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { openConnectedCodingModel } from '../scripts/acceptance/connected-coding-model.js';
import { mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createIsolatedPeerHost } from './helpers/peer-host.js';

it.skipIf(!process.env.KEECO_IOS_PEER_SIMULATOR && !process.env.KEECO_IOS_PEER_DEVICE)(
  'iOS trusted runtime continues the independent desktop session over pinned TLS',
  async () => {
    const physicalDevice = process.env.KEECO_IOS_PEER_DEVICE;
    const controlToken = randomBytes(32).toString('hex');
    const root = await mkdtemp(join(tmpdir(), 'keeco-peer-ios-'));
    const native = Object.entries(networkInterfaces())
      .flatMap(([interfaceName, addresses]) =>
        (addresses ?? [])
          .filter((address) => address.family === 'IPv4' && !address.internal && address.cidr)
          .map((address) => ({
            interfaceName,
            address: address.address,
            family: 'IPv4' as const,
            cidr: address.cidr!,
            internal: false,
            discoveryAvailable: false
          }))
      )
      .find(
        (address) =>
          address.address === process.env.KEECO_PEER_ADDRESS ||
          (!process.env.KEECO_PEER_ADDRESS && address.interfaceName === 'en0')
      );
    if (!native)
      throw new Error('A real IPv4 interface is required for the isolated simulator LAN test');
    const b = await createIsolatedPeerHost(root, 'desktop', native);
    let realModel: Awaited<ReturnType<typeof openConnectedCodingModel>> | undefined;
    let grantId: string | undefined;
    let sessionId = newEntityId();
    const execution = process.env.KEECO_IOS_PEER_EXECUTION === '1';
    const attachmentMode = process.env.KEECO_IOS_PEER_ATTACHMENTS === '1';
    if (execution && attachmentMode) throw new Error('Select one native acceptance mode');
    const values = [randomInt(100, 999), randomInt(100, 999), randomInt(100, 999)];
    const expectedSum = values.reduce((a, b) => a + b, 0);
    const taskText =
      '请实际调用项目文件工具读取 numbers.json，将数组中的三个整数相加，在项目根目录创建 result.json，内容为合法 JSON 对象，只有 sum 字段，其值为计算结果。不要修改 numbers.json，不要只在回答里给出文件内容。允许本次读取和创建该文件。';
    const target = (await b.status()).device!.deviceId;
    const fixture = createServer(async (req, res) => {
      try {
        const supplied = Buffer.from(req.headers.authorization ?? '');
        const expected = Buffer.from(`Bearer ${controlToken}`);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          res.writeHead(401);
          res.end('{}');
          return;
        }
        const url = new URL(req.url!, 'http://127.0.0.1');
        res.setHeader('content-type', 'application/json');
        if (url.pathname === '/network') {
          res.end(JSON.stringify({ address: native.address }));
        } else if (url.pathname === '/invitation') {
          const invitation = await b.command<{ code: string }>('invite');
          const wire = JSON.parse(Buffer.from(invitation.code, 'base64url').toString());
          res.end(
            JSON.stringify({
              code: Buffer.from(JSON.stringify(wire)).toString('base64url'),
              accountId: b.accountId
            })
          );
        } else if (url.pathname === '/grant') {
          const pairingId = url.searchParams.get('pairingId')!;
          // The phone persists its outgoing request before the desktop receives
          // it. Confirm only the matching request once it arrives over TLS.
          await expect
            .poll(
              async () =>
                (await b.status()).pairs.some(
                  (pair) => pair.id === pairingId && pair.direction === 'incoming'
                ),
              { timeout: 15000, interval: 100 }
            )
            .toBe(true);
          await b.command('decide', { pairingId, approve: true });
          const grant = await b.command<{ id: string }>('grant', {
            pairingId,
            resourceId: target,
            action: 'session.access',
            session: {
              sessionIds: [sessionId],
              actions: execution
                ? ['read', 'input.submit', 'approval.respond']
                : attachmentMode
                  ? ['read', 'input.submit', 'attachment.submit']
                  : ['read', 'input.submit']
            },
            purpose: 'native session access',
            ttlSeconds: 3600
          });
          grantId = grant.id;
          res.end(JSON.stringify({ sessionId, grantId, deviceId: target }));
        } else if (url.pathname === '/attachment-fixture' && attachmentMode) {
          res.end(
            JSON.stringify({
              imageBase64: (
                await readFile(join(process.cwd(), 'src/client/shared/assets/login-dawn-photo.png'))
              ).toString('base64'),
              text: values.join(' + '),
              expectedSum,
              prompt:
                '请直接根据上下文中的 numbers.txt 附件内容，回答其中三个整数的和，并简短说明计算过程。只需回答，不要调用工具，也不要导入数据。'
            })
          );
        } else if (url.pathname === '/execution-state' && (execution || attachmentMode)) {
          const runs = await b.runtime.runtime.context.sqliteDatabase.query(
            'SELECT status FROM agent_runs WHERE session_id=?',
            [sessionId]
          );
          res.end(
            JSON.stringify({
              expectedSum,
              taskText,
              finished: runs.rows.some((row) => row.status === 'succeeded')
            })
          );
        } else if (url.pathname === '/revoke') {
          if (url.searchParams.get('grantId') !== grantId)
            throw new Error('fixture grant mismatch');
          await b.command('revoke-grant', {
            pairingId: url.searchParams.get('pairingId'),
            grantId
          });
          res.end('{}');
        } else {
          res.writeHead(404);
          res.end('{}');
        }
      } catch {
        res.writeHead(500);
        res.end('{}');
      }
    });
    try {
      realModel = await openConnectedCodingModel(
        acceptancePath(),
        process.env.KEECO_ACCEPTANCE_MODEL ?? 'sophnet/qwen3.7-max'
      );
      const provider = await b.post('/api/v1/model-providers?scope=own', {
        providerKey: 'native-peer-model',
        name: 'Native isolated model',
        baseUrl: realModel.baseUrl,
        apiKey: realModel.apiKey
      });
      expect(provider.statusCode).toBe(201);
      const catalog = await b.post('/api/v1/models?scope=own', {
        providerId: provider.json().data.id,
        modelId: 'native-peer-model',
        name: 'Native isolated model',
        upstreamModelId: realModel.model.modelId,
        protocol: 'openai.chat'
      });
      expect(catalog.statusCode).toBe(201);
      await b.post('/api/self/v1/models/default', { defaultModelId: catalog.json().data.id });
      const owner = b.owner;
      if (execution) {
        await writeFile(join(b.directory, 'project', 'numbers.json'), JSON.stringify(values));
        const capabilities = (
          await b.runtime.app.inject({
            method: 'GET',
            url: '/api/v1/account/permission-activity',
            headers: b.headers
          })
        ).json().capabilities;
        const ids = [
          'tools.load',
          'agent.result',
          'agent.plan',
          'agent.finish',
          'workspace.files.list',
          'workspace.files.read',
          'workspace.files.edit'
        ];
        const selected = capabilities.filter((item: { id: string }) => ids.includes(item.id));
        expect(selected).toHaveLength(ids.length);
        const draft = await b.post('/api/v1/session-drafts', {});
        const source = await b.post('/api/v1/session-inputs', {
          submissionToken: draft.json().submissionToken,
          projectId: b.projectId,
          kind: 'context',
          text: '隔离设备执行验收项目。'
        });
        expect(source.statusCode, source.body).toBeLessThan(300);
        sessionId = source.json().sessionId;
      } else
        await b.runtime.runtime.context.personalLocalSessions.store.createSession({
          sessionId,
          tenantId: owner.tenantId,
          workspaceId: configSchema.parse({}).runtime.workspaceId,
          ownerType: 'human',
          ownerId: owner.userId,
          title: 'Native remote session',
          now: new Date()
        });
      await new Promise<void>((resolve) =>
        fixture.listen(0, physicalDevice ? native.address : '127.0.0.1', resolve)
      );
      const products = join(
        process.cwd(),
        process.env.KEECO_IOS_PEER_DERIVED ?? '.local/peer-ios-derived',
        'Build/Products'
      );
      const original = (await readdir(products)).find(
        (name) => name.startsWith('App_') && name.endsWith('.xctestrun')
      );
      if (!original)
        throw new Error('build-for-testing must prepare the current isolated iOS carrier first');
      const converted = await promisify(execFile)('plutil', [
        '-convert',
        'json',
        '-o',
        '-',
        join(products, original)
      ]);
      const plan = JSON.parse(converted.stdout);
      const testPlan = join(products, `peer-session-${newEntityId()}.xctestrun`);
      for (const target of plan.TestConfigurations.flatMap(
        (configuration: { TestTargets: Record<string, unknown>[] }) => configuration.TestTargets
      ) as Record<string, unknown>[]) {
        if (target && typeof target === 'object' && target.TestBundlePath) {
          target.EnvironmentVariables = {
            ...(target.EnvironmentVariables as object),
            KEECO_PEER_FIXTURE_ORIGIN: `http://${physicalDevice ? native.address : '127.0.0.1'}:${(fixture.address() as { port: number }).port}`,
            KEECO_PEER_CONTROL_TOKEN: controlToken
          };
        }
      }
      await writeFile(testPlan, JSON.stringify(plan), { mode: 0o600 });
      try {
        await promisify(execFile)('plutil', ['-convert', 'xml1', testPlan]);
        const result = await promisify(execFile)(
          'xcodebuild',
          [
            'test-without-building',
            '-xctestrun',
            testPlan,
            '-destination',
            physicalDevice
              ? `platform=iOS,id=${physicalDevice}`
              : `platform=iOS Simulator,id=${process.env.KEECO_IOS_PEER_SIMULATOR}`,
            execution
              ? '-only-testing:AppTests/KeeNativeBridgeIntegrationTests/testRemoteSessionExecutesComputerFileTask'
              : attachmentMode
                ? '-only-testing:AppTests/KeeNativeBridgeIntegrationTests/testRemoteSessionUploadsAttachmentThroughPage'
                : process.env.KEECO_IOS_PEER_UI === '1'
                  ? '-only-testing:AppTests/KeeNativeBridgeIntegrationTests/testRemoteSessionPaintsBeforeRealModelCompletes'
                  : '-only-testing:AppTests/KeePeerSessionTests'
          ],
          {
            timeout: 300000,
            maxBuffer: 4 * 1024 * 1024,
            env: { ...process.env, DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer' }
          }
        );
        await writeFile(
          join(process.cwd(), '.local/peer-ios-session-native.log'),
          result.stdout + result.stderr
        );
        expect(result.stdout, result.stdout + result.stderr).toContain(
          'Executed 1 test, with 0 failures'
        );
        expect(result.stdout).not.toContain('skipped');
      } catch (error) {
        const output = error as { stdout?: string; stderr?: string };
        await writeFile(
          join(process.cwd(), '.local/peer-ios-session-native.log'),
          (output.stdout ?? '') + (output.stderr ?? '')
        );
        throw error;
      } finally {
        await rm(testPlan, { force: true });
      }
      if (execution) {
        expect(
          JSON.parse(await readFile(join(b.directory, 'project', 'result.json'), 'utf8'))
        ).toEqual({ sum: expectedSum });
        expect(
          JSON.parse(await readFile(join(b.directory, 'project', 'numbers.json'), 'utf8'))
        ).toEqual(values);
        expect(realModel.calls.length).toBeGreaterThan(1);
        expect(
          realModel.calls.every((call) => call.status === 'succeeded' && call.billingReceipts === 1)
        ).toBe(true);
      } else if (attachmentMode) {
        expect(realModel.calls.length).toBeGreaterThan(0);
        expect(
          realModel.calls.every((call) => call.status === 'succeeded' && call.billingReceipts === 1)
        ).toBe(true);
      } else {
        expect(realModel.calls).toHaveLength(1);
        expect(realModel.calls[0]?.status).toBe('succeeded');
        expect(realModel.calls[0]?.billingReceipts).toBe(1);
      }
      console.info('Actual upstream stream diagnostics:', JSON.stringify(realModel.calls));
      if (!execution && !attachmentMode)
        expect(realModel.calls[0]?.streamedTextCharacters).toBeGreaterThan(0);
      const inputs = (
        await b.runtime.runtime.context.sqliteDatabase.query(
          'SELECT session_id,authority_ceiling,attachment_version_ids FROM session_inputs'
        )
      ).rows;
      expect(inputs).toHaveLength(execution ? 2 : 1);
      const remoteInputs = inputs.filter(
        (input) => (JSON.parse(String(input.authority_ceiling)) ?? {}).peerAccess
      );
      expect(remoteInputs).toHaveLength(1);
      expect(remoteInputs[0]?.session_id).toBe(sessionId);
      expect(JSON.parse(String(remoteInputs[0]?.authority_ceiling)).peerAccess.grantId).toBe(
        grantId
      );
      if (attachmentMode) {
        const ids = JSON.parse(String(remoteInputs[0]?.attachment_version_ids));
        expect(ids).toHaveLength(1);
        const download = await b.runtime.app.inject({
          method: 'GET',
          url: `/api/self/v1/agent-attachments/download?attachmentId=${ids[0]}`,
          headers: b.headers
        });
        expect(download.statusCode).toBe(200);
        expect(download.body).toBe(values.join(' + '));
        const runs = await b.runtime.runtime.context.sqliteDatabase.query(
          'SELECT status FROM agent_runs WHERE session_id=?',
          [sessionId]
        );
        expect(runs.rows.some((row) => row.status === 'succeeded')).toBe(true);
      }
    } finally {
      fixture.closeAllConnections();

      await Promise.all([new Promise<void>((resolve) => fixture.close(() => resolve()))]);
      await b.close();
      await realModel?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  360000
);
