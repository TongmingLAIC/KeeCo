import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { feishuDay, mobileFeishuReply } from '../../tests/helpers/mobile-feishu.ts';

/** Only the configured model gateway is live. No request ever goes to a Feishu tenant. */
export function mobileFeishuScenario(platform, report) {
  assert.ok(['ios', 'android'].includes(platform), 'Use --feishu=ios or --feishu=android');
  const baseUrl = process.env.KEECO_ACCEPTANCE_MODEL_URL?.replace(/\/$/u, '');
  const apiKey = process.env.KEECO_ACCEPTANCE_MODEL_KEY;
  const upstreamModelId = process.env.KEECO_ACCEPTANCE_MODEL_ID;
  assert.ok(
    baseUrl && apiKey && upstreamModelId,
    'Configure KEECO_ACCEPTANCE_MODEL_URL, KEECO_ACCEPTANCE_MODEL_KEY and KEECO_ACCEPTANCE_MODEL_ID'
  );
  const origin = new URL(baseUrl);
  assert.ok(
    origin.protocol === 'https:' &&
      !origin.username &&
      !origin.password &&
      !origin.search &&
      !origin.hash
  );
  const noon = new Date();
  noon.setHours(12, 30, 0, 0);
  const offset = noon.getTime() - Date.now();
  const start = new Date(noon);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  let access = 'calendar',
    updated = false,
    marker,
    visible = false;
  let deviceReads = 0;
  report.platform = platform;
  report.realModel = false;
  report.feishu = 'isolated fixtures';
  const paths = [];
  return {
    facilities: {
      platform,
      clock: { now: () => Date.now() + offset },
      device: {
        call(op) {
          if (op === 'describe')
            return JSON.stringify({ value: { actions: ['calendar.read', 'calendars.read'] } });
          if (op === 'start') deviceReads++;
          return JSON.stringify({ value: null });
        }
      }
    },
    async request(request, signal) {
      const url = new URL(request.url);
      if (url.hostname === 'open.feishu.cn' || url.hostname === 'accounts.feishu.cn') {
        const scope =
          access === 'calendar'
            ? 'calendar:calendar:read calendar:calendar.event:read offline_access'
            : 'offline_access task:task:read';
        if (url.pathname.startsWith('/open-apis/') && !url.pathname.includes('user_info')) {
          assert.equal(request.method, 'GET');
          assert.ok(
            ['Bearer private-access-token', 'Bearer rotated-private'].includes(
              request.headers.authorization
            )
          );
          paths.push(url.pathname);
        }
        const event = url.pathname === '/open-apis/calendar/v4/calendars/main/events/instance_view';
        if (event) {
          assert.equal(url.searchParams.get('start_time'), String(start.getTime() / 1000));
          assert.equal(url.searchParams.get('end_time'), String(end.getTime() / 1000));
        }
        if (url.pathname === '/open-apis/task/v2/tasks') {
          assert.equal(url.searchParams.get('type'), 'my_tasks');
          assert.equal(url.searchParams.get('completed'), 'false');
        }
        const result = event
          ? feishuDay(noon.getTime(), marker, updated)
          : mobileFeishuReply(request, { scope, taskTitle: '核对预算' + marker });
        return Response.json(result.json ?? {}, { status: result.status });
      }
      assert.ok(
        request.url === baseUrl + '/chat/completions' ||
          request.url.startsWith(baseUrl + '/models/')
      );
      assert.ok(request.headers.authorization === 'Bearer ' + apiKey);
      assert.ok(
        !/private-(access|refresh|device|client)|USER-42|rotated-private/.test(request.body ?? '')
      );
      if (request.body) {
        const { messages } = JSON.parse(request.body);
        visible ||= messages.some(
          (m) => m.role === 'tool' && JSON.stringify(m.content).includes(marker)
        );
      }
      const response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: 'error',
        signal
      });
      if (response.ok && request.url === baseUrl + '/chat/completions') report.realModel = true;
      report.calls.push({ status: response.status });
      return response;
    },
    async run(dispatch, signal) {
      const invoke = async (operation, payload) => {
        const reply = await dispatch(operation, payload);
        return reply?.ok === true && typeof reply.status === 'number' && 'body' in reply
          ? reply.body
          : reply;
      };
      const provider = await invoke('model.provider.save', {
        providerKey: 'mobile-acceptance',
        name: 'Acceptance',
        baseUrl,
        apiKey
      });
      await invoke('model.model.save', {
        providerId: provider.data.id,
        modelId: 'mobile-acceptance',
        upstreamModelId,
        protocol: 'openai.chat',
        displayName: upstreamModelId
      });
      await invoke('model.settings.save', { defaultModelId: 'mobile-acceptance' });
      const grant = (action, args = {}) => invoke('feishu.personal', { action, ...args });
      for (access of ['calendar', 'tasks']) {
        let state = await grant('connect', { access });
        for (const stage of ['application', 'consent']) {
          assert.equal(state.stage, stage);
          await delay(state.retryInMs + 50, undefined, { signal });
          state = await grant('poll', { id: state.id });
        }
        assert.equal(state.phase, 'connected');
        let sessionId;
        const previous = new Set();
        const tasks = access === 'tasks';
        for (const prompt of tasks
          ? ['我还有哪些飞书任务没完成？']
          : ['帮我看看今天的飞书日程', '再查一下']) {
          updated = !!sessionId;
          marker = randomBytes(4).toString('hex');
          visible = false;
          paths.length = 0;
          const { submissionToken } = await invoke('session.draft.create');
          const submitted = await invoke('session.input.submit', {
            submissionToken,
            kind: 'advance',
            text: prompt,
            ...(sessionId
              ? { sessionId }
              : { executionOptions: { taskMode: 'execute', approvalMode: 'on_risk' } })
          });
          sessionId = submitted.sessionId;
          const deadline = Date.now() + 120000;
          let terminal;
          let cursor;
          while (!terminal && Date.now() < deadline) {
            const page = await invoke('session.events.poll', {
              sessionId,
              ...(cursor ? { cursor } : {})
            });
            cursor = page.cursor;
            terminal = page.events.find(
              (e) => e.type === 'run.settled' && !previous.has(e.payload.runId)
            )?.payload;
            if (!terminal && !page.eventsPending) await delay(300, undefined, { signal });
          }
          assert.equal(terminal?.status, 'succeeded', 'Conversation did not complete');
          previous.add(terminal.runId);
          assert.equal(deviceReads, 0);
          assert.ok(visible, 'Fresh Feishu data did not reach the model');
          const history = await invoke('session.history', { sessionId });
          const answer = history.items
            .filter((item) => item.kind === 'agent_message')
            .map((item) => JSON.stringify(item))
            .find((text) => text.includes(marker));
          assert.ok(answer?.includes(marker), 'Missing fresh marker in saved reply');
          assert.ok(answer.includes(tasks ? '核对预算' : updated ? '复盘' : '评审'));
          if (!tasks) {
            assert.ok(answer.includes('晨会') && !/旧评审|明日交接|昨天结束/.test(answer));
            assert.ok(answer.includes(updated ? '15:30' : '15:00'));
            if (!updated) assert.ok(paths.includes('/open-apis/calendar/v4/calendars'));
          }
          assert.ok(paths.some((path) => path.endsWith(tasks ? '/tasks' : '/instance_view')));
          report.checks.push({
            case: tasks ? 'FS-M02' : 'FS-M01',
            prompt,
            paths: [...paths],
            markerVerified: true
          });
        }
        await grant('disconnect', { id: state.id });
      }
    }
  };
}
