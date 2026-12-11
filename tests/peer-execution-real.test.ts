import { acceptancePath } from '../scripts/acceptance/acceptance-location.mjs';
import { randomInt } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { createIsolatedPeerHost } from './helpers/peer-host.js';
import { openConnectedCodingModel } from '../scripts/acceptance/connected-coding-model.js';

// Real model and real filesystem execution on this computer; the initiating peer
// is an isolated host, so this does not count as physical-phone acceptance.
it.skipIf(process.env.KEECO_REAL_PEER_EXECUTION !== '1')(
  'executes a remote project task and returns its tool events',
  async () => {
    const controls = process.env.KEECO_REAL_PEER_CONTROLS === '1';
    const root = await mkdtemp(join(tmpdir(), 'keeco-peer-execution-'));
    const hosts: Awaited<ReturnType<typeof createIsolatedPeerHost>>[] = [];
    let model: Awaited<ReturnType<typeof openConnectedCodingModel>> | undefined;
    const report: Record<string, unknown> = { passed: false, cleaned: false };
    try {
      const phone = await createIsolatedPeerHost(root, 'phone');
      hosts.push(phone);
      const desktop = await createIsolatedPeerHost(root, 'desktop');
      hosts.push(desktop);
      const values = [randomInt(100, 999), randomInt(100, 999), randomInt(100, 999)];
      await writeFile(join(desktop.directory, 'project', 'numbers.json'), JSON.stringify(values));
      model = await openConnectedCodingModel(
        acceptancePath(),
        process.env.KEECO_ACCEPTANCE_MODEL ?? 'sophnet/qwen3.7-max'
      );
      const provider = await desktop.post('/api/v1/model-providers?scope=own', {
        providerKey: 'real-peer-execution',
        name: '验收模型',
        baseUrl: model.baseUrl,
        apiKey: model.apiKey
      });
      expect(provider.statusCode, provider.body).toBe(201);
      const catalog = await desktop.post('/api/v1/models?scope=own', {
        providerId: provider.json().data.id,
        modelId: 'real-peer-execution',
        name: '验收模型',
        upstreamModelId: model.model.modelId,
        protocol: 'openai.chat'
      });
      expect(catalog.statusCode, catalog.body).toBe(201);
      expect(
        (
          await desktop.post('/api/self/v1/models/default', {
            defaultModelId: catalog.json().data.id
          })
        ).statusCode
      ).toBe(200);
      const capabilities = await desktop.runtime.app.inject({
        method: 'GET',
        url: '/api/v1/account/permission-activity',
        headers: desktop.headers
      });
      expect(capabilities.statusCode, capabilities.body).toBe(200);
      const ids = [
        // Session-internal operations use their authoritative defaults and
        // cannot be granted through user capability settings.
        'workspace.files.list',
        'workspace.files.read',
        'workspace.files.edit'
      ];
      const selected = capabilities
        .json()
        .capabilities.filter((item: { id: string }) => ids.includes(item.id));
      expect(selected).toHaveLength(ids.length);
      const localDraft = await desktop.post('/api/v1/session-drafts', {});
      const localSession = await desktop.post('/api/v1/session-inputs', {
        submissionToken: localDraft.json().submissionToken,
        projectId: desktop.projectId,
        kind: 'context',
        text: '隔离设备执行验收项目。'
      });
      expect(localSession.statusCode, localSession.body).toBeLessThan(300);
      const sessionId = localSession.json().sessionId as string;
      expect(sessionId).toBeTruthy();
      const invitation = await desktop.command<{ code: string }>('invite');
      const { pairingId } = await phone.command<{ pairingId: string }>('join', {
        code: invitation.code
      });
      await desktop.command('decide', { pairingId, approve: true });
      await phone.command('sync', { pairingId });
      const pair = await phone.service.trust.owned(phone.token, pairingId);
      const grant = await desktop.command<{ id: string }>('grant', {
        pairingId,
        resourceId: pair.peerDeviceId,
        action: 'session.access',
        session: {
          sessionIds: [sessionId],
          actions: [
            'read',
            'input.submit',
            'approval.respond',
            ...(controls ? ['control.stop'] : [])
          ]
        },
        purpose: '实际项目执行验收',
        ttlSeconds: 900
      });
      const request = async (path: string, query: Record<string, string> = {}, body?: unknown) => {
        const response = await phone.post('/api/v1/connectors/devices/lan/sessions-request', {
          version: 1,
          pairingId,
          grantId: grant.id,
          targetDeviceId: pair.peerDeviceId,
          sessionId,
          path,
          method: body === undefined ? 'GET' : 'POST',
          query,
          ...(body === undefined ? {} : { body })
        });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json().status, response.body).toBeLessThan(300);
        return response.json().body;
      };
      if (controls) {
        const detail = () => request(`/api/v1/sessions/${sessionId}`);
        const control = async (action: string, extra: Record<string, unknown> = {}) => {
          const before = await detail();
          return request(
            `/api/v1/sessions/${sessionId}/controls`,
            {},
            {
              controlToken: newEntityId(),
              action,
              expectedControlRevision: before.session.controlRevision,
              ...extra
            }
          );
        };
        const pause = async () => {
          const before = await detail();
          const paused = await desktop.post(`/api/v1/sessions/${sessionId}/controls`, {
            controlToken: newEntityId(),
            action: 'stop',
            scope: 'session',
            expectedControlRevision: before.session.controlRevision
          });
          expect(paused.statusCode, paused.body).toBeLessThan(300);
          expect((await detail()).session.dispatchPaused).toBe(true);
        };
        const send = async (text: string, kind = 'advance') => {
          const draft = await request('/api/v1/session-drafts', {}, {});
          return request(
            '/api/v1/session-inputs',
            {},
            {
              submissionToken: draft.submissionToken,
              sessionId,
              kind,
              text,
              attachmentVersionIds: []
            }
          );
        };
        await pause();
        await control('continue');
        expect((await detail()).session.dispatchPaused).toBe(false);
        await send('不调用工具。请写一篇尽可能详细的中文计算机史，至少100段。');
        await expect.poll(() => model!.calls.length, { timeout: 45000 }).toBeGreaterThan(0);
        const queued = await send('这条消息将撤回，不需要执行。', 'queue');
        expect(
          (await detail()).inputs.find((item: { id: string }) => item.id === queued.inputId)
        ).toMatchObject({ remoteWithdrawAllowed: true });
        await control('cancel_queued', { inputId: queued.inputId });
        // Even a caller requesting session scope may only stop this run remotely.
        await control('stop', { scope: 'session' });
        expect((await detail()).session.dispatchPaused).toBe(false);
        await expect
          .poll(async () => (await detail()).liveRun, { timeout: 45000, interval: 1500 })
          .toBeFalsy();
        await pause();
        const resumed = await send('请只回答：AUTO_RESUME_OK。不要调用工具。');
        expect((await detail()).session.dispatchPaused).toBe(false);
        await expect
          .poll(
            async () => {
              const current = await detail();
              return (
                !current.liveRun &&
                current.inputs.some(
                  (item: { id: string; status: string }) =>
                    item.id === resumed.inputId && ['applied', 'processed'].includes(item.status)
                )
              );
            },
            { timeout: 120000, interval: 1500 }
          )
          .toBe(true);
        const runs = await desktop.runtime.runtime.context.sqliteDatabase.query(
          'SELECT status FROM agent_runs WHERE session_id=?',
          [sessionId]
        );
        expect(runs.rows.some((row) => row.status === 'canceled')).toBe(true);
        expect(runs.rows.some((row) => row.status === 'succeeded')).toBe(true);
        const items = await request(`/api/v1/sessions/${sessionId}/items`);
        expect(JSON.stringify(items)).toContain('AUTO_RESUME_OK');
        report.controls = {
          continuedRemotely: true,
          withdrewOwnInput: true,
          stopKeptSessionActive: true,
          sendResumedAtomically: true,
          runs: runs.rows
        };
        report.passed = true;
        return;
      }
      let events = await request(`/api/v1/sessions/${sessionId}/events`, { from: 'head' });
      const draft = await request('/api/v1/session-drafts', {}, {});
      await request(
        '/api/v1/session-inputs',
        {},
        {
          submissionToken: draft.submissionToken,
          sessionId,
          kind: 'advance',
          text: '请实际调用项目文件工具读取 numbers.json，将数组中的三个整数相加，在项目根目录创建 result.json，内容为合法 JSON 对象，只有 sum 字段，其值为计算结果。不要修改 numbers.json，不要只在回答里给出文件内容；完成后报告结果。允许本次读取和创建该文件。',
          attachmentVersionIds: []
        }
      );
      const observed: unknown[] = [];
      const approvedCalls = new Set<string>();
      let result: string | undefined;
      const started = Date.now();
      while (Date.now() - started < 180000) {
        events = await request(`/api/v1/sessions/${sessionId}/events`, { cursor: events.cursor });
        observed.push(...(events.events ?? []));
        result = await readFile(join(desktop.directory, 'project', 'result.json'), 'utf8').catch(
          () => undefined
        );
        const items = await request(`/api/v1/sessions/${sessionId}/items`);
        report.items = items;
        for (const item of items.items ?? []) {
          const payload = item.payload;
          const approval = payload?.approval;
          if (approval?.status !== 'pending' || !payload?.runId || !payload?.callId) continue;
          const callId = approval.callId ?? payload.callId;
          if (approvedCalls.has(callId)) continue;
          // Only approve the exact temporary result requested by this test.
          expect(payload.tool).toBe('workspace.files.write');
          const detail =
            typeof payload.detail === 'string' ? JSON.parse(payload.detail) : payload.detail;
          const args =
            typeof detail?.parameters === 'string'
              ? JSON.parse(detail.parameters)
              : detail?.parameters;
          expect(args.path).toBe('result.json');
          expect(JSON.parse(args.content)).toEqual({ sum: values.reduce((a, b) => a + b, 0) });
          await request(
            `/api/v1/genui/runs/${payload.runId}/permissions/${encodeURIComponent(callId)}`,
            {},
            { requestDigest: approval.requestDigest, decision: 'approved' }
          );
          approvedCalls.add(callId);
        }
        report.approvedCalls = [...approvedCalls];
        const runs = await desktop.runtime.runtime.context.sqliteDatabase.query(
          'SELECT status,failure FROM agent_runs WHERE session_id=?',
          [sessionId]
        );
        report.runs = runs.rows;
        if (
          runs.rows.some((row) => ['failed', 'canceled', 'succeeded'].includes(String(row.status)))
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      expect((report.runs as { status: string }[]).some((run) => run.status === 'succeeded')).toBe(
        true
      );
      report.events = observed;
      report.result = result;
      expect(result, 'The computer must actually write the requested file').toBeDefined();
      expect(JSON.parse(result!)).toEqual({ sum: values.reduce((a, b) => a + b, 0) });
      expect(
        JSON.parse(await readFile(join(desktop.directory, 'project', 'numbers.json'), 'utf8'))
      ).toEqual(values);
      expect(JSON.stringify(observed)).toMatch(/tool/);
      expect(
        model.calls.some((call) => call.status === 'succeeded' && call.billingReceipts === 1)
      ).toBe(true);
      expect(
        (
          await phone.runtime.runtime.context.sqliteDatabase.query(
            'SELECT count(*) AS count FROM session_inputs'
          )
        ).rows[0]?.count
      ).toBe(0);
      report.passed = true;
    } finally {
      report.calls = model?.calls;
      for (const host of hosts.reverse()) await host.close();
      await model?.close();
      await rm(root, { recursive: true, force: true });
      report.cleaned = true;
      await mkdir('.local/eight-device-acceptance', { recursive: true });
      await writeFile(
        controls
          ? '.local/eight-device-acceptance/peer-controls-real.json'
          : '.local/eight-device-acceptance/peer-execution-real.json',
        JSON.stringify(report, null, 2)
      );
    }
  },
  240000
);
