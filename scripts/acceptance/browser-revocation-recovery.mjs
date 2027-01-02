// `document` appears only inside page.evaluate() callbacks, which run in the browser.
/* global document */
import { newEntityId } from '@keeco/ids';
// 撤销后持续观看停止 + 重启/重连/恢复 真实全链路验收 (2026-10-16 第三次指令
// 优先级 A+B) — 企业 attach 资源的已建立观看在权威变更后必须停止交付，撤销
// 后旧票据/旧 token/旧资源在真实重启后不得恢复。
//
// 全链路 = 真实 PostgreSQL（一次性临时 schema + 全量迁移）+ 真实 buildApp
// （真实 HTTP 端口 + 真实 WebSocket upgrade/session 守卫）+ 真实 pinned
// Chromium（隔离资源真实启动；attach 资源连接真实宿主浏览器进程）+ 真实
// Screencast 帧附件 + 真实 FrameHub/lanes。模型层使用确定性 openai.chat
// stand-in（与 browser-computer-use.mjs 同一已证模式）——被验收的是撤销反应
// 链，不是模型能力；stand-in 只回放真实工具的结果，不伪造事实。
//
// 五点验收链（handoff 原文映射）：
//   ① 已打开 + 真实 watch + 能读帧 → 真实退出（membership 行 status='left'，
//      与 enterprise-attach.pg.test.ts 同一 SQL）→ 改页面 → 旧连接不再交付
//      新帧、WS 以 1008 关闭（fence moved 或 authorization revoked——两道门
//      任一生效）、新票据拒绝、旧帧 URL 403 resource_use_forbidden、
//      interaction_cancel_tombstones 出现 authorization-revoked:% 墓碑
//      （生产门 sweep 的直接证据）。
//   ② 撤销发生在断线期间（端点行 revoked_at，真实 store.revoke）→ 旧票据
//      重连拒绝、旧 controller token 拒绝；同一测试 schema 上重建 API 实例
//      后仍拒绝（墓碑/fence 为 PG 持久；票据为进程内存）；accountId 不变、
//      账号可再登录。
//   ③ 同 ref 重注册（新行 id）不能复活旧 binding；个人隔离资源与另一企业
//      （ORG_B）端点不受影响；重注册后的新打开正常。
//   ④ 撤销前已收执的操作回执不被改写（operation 行无回退到在途态）、
//      宿主浏览器进程在所有关闭/撤销路径后仍存活（detach 不杀原浏览器）。
//   ⑤ 清理证据：schema DROP、临时目录删除、孤儿 Chromium 计数（宿主除外，
//      宿主由脚本显式关闭）。
//
// 边界（如实记录，不装作已覆盖）：
//   - 端点注册/撤销走 SqlEnterpriseAttachEndpointStore（路由同款真实存储与
//     表），不走 HTTP 管理面——该面要求 org-tenant 会话主体，当前会话层不
//     铸造（enterprise-attach.pg.test.ts 已在路由层用直连主体覆盖该面）。
//   - 成员退出/重入是 identity 真表的 SQL 变更（无产品 HTTP 面存在）。
//   - 远程节点（worker）重建属 WP10/WP11 远程节点面，本脚本只重建 API
//     实例；独立 Computer Use 纵向链路是下一工作包。
//
// Manifest schema (browser-revocation-recovery/1):
//   { at, scenarios, boundaries, gateCloseReason, cleanup, modelRequests }
//
// Usage:
//   node scripts/acceptance/browser-revocation-recovery.mjs [--manifest-dir DIR]
// Requires .local/test-database.yaml + the pinned Playwright Chromium build.
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { chromium } from 'playwright';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlIdentityStore, hashPassword } from '@keeco/identity';
import { SqlEnterpriseAttachEndpointStore } from '@keeco/interaction-runtime';
import { buildApp } from '../../apps/api/dist/app.js';

// ---- args / names --------------------------------------------------------------
function argOf(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')
    ? process.argv[index + 1]
    : fallback;
}
const manifestDir = argOf('manifest-dir', '.local/acceptance');

const hex = randomBytes(5).toString('hex');
const schema = 'brv_' + hex;
const ORG_A = newEntityId();
const ORG_B = newEntityId();
const ORG_ADMIN = newEntityId();
const ORG_MEMBER = newEntityId();
const ORG_B_MEMBER = newEntityId();
const REF_A = 'ent-browser';
const REF_B = 'orgb-browser';
const PRESENTATION = {
  pointer: true,
  keyboard: true,
  touch: false,
  viewport: { width: 1280, height: 800 },
  rendersImages: true
};

// ---- synthetic mutable site ---------------------------------------------------
// The page mutates ONLY through the probe's evaluate (outside the product):
// a #block resize + text swap forces a screencast invalidation → a real capture.
const SITE_PAGE = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>撤销验收</title></head>
<body><main>
  <h1>撤销验收サイト</h1>
  <div id="block" style="width:320px;height:200px;background:#36c">state:initial</div>
  <label for="name">名前</label><input id="name" aria-label="名前" type="text">
  <button type="button" id="go">実行</button>
</main></body></html>`;
const site = createServer((request, response) => {
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store'
  });
  response.end(SITE_PAGE);
});
await new Promise((done) => site.listen(0, '127.0.0.1', done));
const siteUrl = 'http://127.0.0.1:' + site.address().port + '/';

// ---- deterministic openai.chat stand-in (browser-computer-use.mjs pattern) ----
const PLANS = {
  'ent-open': [
    ['browser.open', { attachRef: REF_A, url: siteUrl + '?r=ent-a' }],
    [
      'browser.act',
      (results) => ({
        invocationId: newEntityId(),
        action: {
          kind: 'set_text',
          target: nodeTarget(results, 'textbox', '名前'),
          text: 'durable-before-revocation',
          mode: 'replace'
        }
      })
    ],
    ['browser.tabs', {}]
  ],
  'ent-open-2': [
    ['browser.open', { attachRef: REF_A, url: siteUrl + '?r=ent-a2' }],
    ['browser.tabs', {}]
  ],
  'personal-open': [
    ['browser.open', { url: siteUrl + '?r=personal' }],
    ['browser.close', { reason: 'acceptance-personal-done' }]
  ],
  'orgb-open': [
    ['browser.open', { attachRef: REF_B, url: siteUrl + '?r=orgb' }],
    ['browser.tabs', {}]
  ],
  'ent-reopen': [
    ['browser.open', { attachRef: REF_A, url: siteUrl + '?r=ent-a3' }],
    ['browser.tabs', {}]
  ]
};
const evidence = {};
let modelRequests = 0;
let lastTurnKey = '';
let lastBody = null;
let lastObs = null;
const wireName = (id) => id.replace(/[^a-zA-Z0-9_-]/g, '_');

function messagesAfterLastUser(body) {
  const messages = body.messages ?? [];
  let last = 0;
  for (let i = 0; i < messages.length; i++) if (messages[i].role === 'user') last = i + 1;
  return messages.slice(last);
}
function planKey(text) {
  if (!text.includes('<conversation>')) return text.trim();
  let key = '';
  for (const line of text.split('\n')) {
    const match = /^User:\s?(.*)$/.exec(line.trim());
    if (match) key = match[1].trim();
  }
  return key;
}
function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .filter((part) => part?.type === 'text')
      .map((part) => part.text)
      .join('\n');
  return '';
}
function lastUserText(body) {
  const messages = body.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'user') continue;
    return planKey(contentText(messages[i].content));
  }
  return '';
}
function parsedResults(body) {
  const names = new Map(
    body.messages.flatMap((m) => (m.tool_calls ?? []).map((c) => [c.id, c.function?.name]))
  );
  return messagesAfterLastUser(body)
    .filter(
      (message) => message.role === 'tool' && names.get(message.tool_call_id) !== 'tools_load'
    )
    .map((message) => {
      const raw = contentText(message.content);
      try {
        return { raw, parsed: JSON.parse(raw) };
      } catch {
        return { raw, parsed: null };
      }
    });
}
function rememberObservations(results) {
  for (const result of results) {
    const candidate = result.parsed?.observation ?? result.parsed;
    if (candidate && Array.isArray(candidate.parts) && candidate.observationId) lastObs = candidate;
  }
}
function findObservation(results) {
  for (let i = results.length - 1; i >= 0; i--) {
    const candidate = results[i].parsed?.observation ?? results[i].parsed;
    if (candidate && Array.isArray(candidate.parts) && candidate.observationId) return candidate;
  }
  if (lastObs) return lastObs;
  throw Error(
    'no observation in prior tool results: ' +
      JSON.stringify(results.map((entry) => ({ rawHead: entry.raw.slice(0, 160) })))
  );
}
function nodeTarget(results, role, name) {
  const observation = findObservation(results);
  for (const part of observation.parts) {
    if (part.mode !== 'dom') continue;
    for (const node of part.nodes ?? [])
      if (node.role === role && node.name === name)
        return {
          observationId: observation.observationId,
          targetRef: node.ref,
          revision: observation.revision
        };
  }
  throw Error('target ' + role + '/' + name + ' not found in the live observation');
}

const model = createServer((request, response) => {
  void (async () => {
    if (request.url !== '/v1/chat/completions') {
      response.writeHead(403);
      response.end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (Buffer.concat(chunks).byteLength > 262144 || modelRequests >= 120) {
      response.writeHead(429);
      response.end();
      return;
    }
    modelRequests += 1;
    const body = JSON.parse(Buffer.concat(chunks).toString());
    lastBody = body;
    const user = lastUserText(body);
    if (!body.tools?.length) {
      // Auxiliary calls (title generation): plain text, evidence untouched.
      respond(
        { role: 'assistant', content: (user || '会话').slice(0, 48) },
        'stop',
        Boolean(body.stream)
      );
      return;
    }
    const checkpoint = user.startsWith('Execution checkpoint');
    const key = checkpoint ? lastTurnKey : user;
    const plan = PLANS[key];
    if (!plan) throw Error('no acceptance plan for message: ' + JSON.stringify(user));
    const results = checkpoint ? (evidence[key] ?? []) : parsedResults(body);
    if (!checkpoint) {
      lastTurnKey = user;
      evidence[user] = results;
    }
    rememberObservations(results);
    const step = checkpoint ? null : plan[results.length];
    let message;
    let finishReason = 'stop';
    const finishSpec = body.tools.find((tool) => tool.function?.name === 'agent_finish');
    if (step) {
      const spec = body.tools.find((tool) => tool.function?.name === wireName(step[0]));
      if (!spec) {
        const discovery = body.tools.find((tool) => tool.function?.name === 'tools_load');
        if (!discovery) throw Error('tool discovery unavailable: ' + step[0]);
        // Exercise the current production deferred-discovery contract. No
        // injected tool definitions or bypass of the real registry.
        respond(
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'discover-' + modelRequests,
                type: 'function',
                function: {
                  name: discovery.function.name,
                  arguments: JSON.stringify({
                    names: [...new Set([...plan.map((step) => step[0]), 'agent.finish'])]
                  })
                }
              }
            ]
          },
          'tool_calls',
          Boolean(body.stream)
        );
        return;
      }
      const args = typeof step[1] === 'function' ? step[1](results) : step[1];
      message = {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'brv-' + results.length,
            type: 'function',
            function: { name: spec.function.name, arguments: JSON.stringify(args) }
          }
        ]
      };
      finishReason = 'tool_calls';
    } else if (finishSpec) {
      const last = results[results.length - 1];
      message = {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'brv-finish',
            type: 'function',
            function: {
              name: 'agent_finish',
              arguments: JSON.stringify({
                status: 'completed',
                summary: key + ' 完成。' + (last ? ' 末次工具结果：' + last.raw.slice(0, 300) : '')
              })
            }
          }
        ]
      };
      finishReason = 'tool_calls';
    } else {
      message = { role: 'assistant', content: key + ' 完成。' };
    }
    respond(message, finishReason, Boolean(body.stream));
  })().catch((error) => {
    console.error('Stand-in model failed:', error.message);
    if (process.env.ACCEPTANCE_DEBUG && lastBody)
      console.error('DEBUG body:', JSON.stringify(lastBody).slice(0, 6000));
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 'stand_in_failed', message: error.message } }));
  });

  function respond(message, finishReason, stream) {
    if (stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'data: ' +
          JSON.stringify({
            id: 'brv-completion',
            object: 'chat.completion.chunk',
            model: 'browser-cu-fixture',
            choices: [{ index: 0, delta: message, finish_reason: null }]
          }) +
          '\n\n'
      );
      response.write(
        'data: ' +
          JSON.stringify({
            id: 'brv-completion',
            object: 'chat.completion.chunk',
            model: 'browser-cu-fixture',
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }
          }) +
          '\n\n'
      );
      response.end('data: [DONE]\n\n');
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'brv-completion',
          model: 'browser-cu-fixture',
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }
        })
      );
    }
  }
});
await new Promise((done) => model.listen(0, '127.0.0.1', done));
const modelUrl = 'http://127.0.0.1:' + model.address().port + '/v1';

// ---- process bookkeeping ------------------------------------------------------
const results = [];
const boundaries = [];
let gateCloseReason = null;
const orphans = [];
let pool;
let app;
let host; // the user's host browser — must survive every product path
let hostWs = '';
let probe; // CDP connection used to mutate the page from outside the product
let cleanup = {
  schemaDropped: false,
  dirsRemoved: false,
  orphanChromium: 0,
  hostKilledByScript: false
};
const root = mkdtempSync(resolve(tmpdir(), 'keeco-brv-'));
const launchRoot = resolve(root, 'launch');
const artifactsDir = resolve(root, 'artifacts');
const hostDataDir = resolve(root, 'host-profile');
mkdirSync(launchRoot);
mkdirSync(artifactsDir);

async function record(id, fn) {
  try {
    const detail = await fn();
    results.push({ id, status: 'pass', ...(detail ?? {}) });
  } catch (error) {
    results.push({ id, status: 'fail', error: error.message });
  }
}
function expect(condition, message) {
  if (!condition) throw Error(message);
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
function chromiumPids() {
  try {
    return execFileSync('pgrep', ['-f', launchRoot], { encoding: 'utf8' })
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return []; // pgrep exits 1 when nothing matches — the passing case
  }
}

let closing = null;
async function close() {
  if (closing) return closing;
  closing = (async () => {
    try {
      if (probe) await probe.close().catch(() => undefined);
      if (host && host.exitCode === null && host.signalCode === null) {
        // The script (acting as the user) closes its own browser at the very
        // end; every product path before this point must have left it alive.
        host.kill('SIGTERM');
        await new Promise((done) => host.once('exit', done));
        cleanup.hostKilledByScript = true;
      }
      await app?.close().catch(() => undefined);
    } finally {
      const leaked = chromiumPids();
      cleanup.orphanChromium = leaked.length;
      for (const pid of leaked) {
        orphans.push(pid);
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
      try {
        if (pool) await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
        cleanup.schemaDropped = true;
      } finally {
        await pool?.end().catch(() => undefined);
        model.closeAllConnections();
        if (model.listening) await new Promise((done) => model.close(done));
        if (site.listening) await new Promise((done) => site.close(done));
        try {
          rmSync(root, { recursive: true, force: true });
          cleanup.dirsRemoved = true;
        } catch {
          /* reported via dirsRemoved */
        }
      }
    }
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));

// ---- shared HTTP/WS drivers ---------------------------------------------------
function cookieOf(response) {
  const raw = response.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  expect(typeof first === 'string' && first, 'response carried no session cookie');
  return first.split(';')[0];
}
function clientFor(baseUrl) {
  const inject = async (method, url, { cookie, payload } = {}) => {
    const response = await fetch(baseUrl + url, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(payload === undefined ? {} : { 'content-type': 'application/json' })
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(30000)
    });
    const body = await response.text();
    return {
      statusCode: response.status,
      headers: { 'set-cookie': response.headers.getSetCookie() },
      body,
      json: () => JSON.parse(body)
    };
  };
  return {
    inject,
    register: async (email, password, displayName) => {
      const response = await inject('POST', '/api/v1/auth/register', {
        payload: { email, password, displayName }
      });
      expect(response.statusCode === 201, 'registration failed: ' + response.body);
      return cookieOf(response);
    },
    login: async (email, password) => {
      const response = await inject('POST', '/api/v1/auth/login', { payload: { email, password } });
      expect(response.statusCode === 200, 'login failed: ' + response.body);
      return cookieOf(response);
    },
    provider: async (cookie, key) => {
      const response = await inject('POST', '/api/v1/model-providers?scope=own', {
        cookie,
        payload: { providerKey: key, name: key, baseUrl: modelUrl, apiKey: 'brv-stand-in-key' }
      });
      expect(response.statusCode < 300, 'provider create failed: ' + response.body);
      return response.json().data;
    }
  };
}
/** Frame bytes are binary — fetch as arrayBuffer and return parsed error JSON. */
async function fetchFrame(baseUrl, url, cookie) {
  const response = await fetch(baseUrl + url, {
    headers: { cookie },
    signal: AbortSignal.timeout(30000)
  });
  if (response.status === 200)
    return { statusCode: 200, bytes: new Uint8Array(await response.arrayBuffer()), body: null };
  let body = null;
  try {
    body = await response.json();
  } catch {
    /* non-JSON refusal body */
  }
  return { statusCode: response.status, bytes: null, body };
}

/** One REAL WebSocket lane (cookie session + subprotocol through the real
 *  upgrade guard). Collects messages; waitClose/next are the probes. */
function openLane(baseUrl, cookie) {
  const ws = new WebSocket(
    baseUrl.replace('http://', 'ws://') + '/api/v1/interactions/view',
    ['keeco.interaction-view.v1'],
    { headers: { cookie, origin: baseUrl } }
  );
  const messages = [];
  let closed = null;
  let closedResolve;
  const closedPromise = new Promise((resolve) => (closedResolve = resolve));
  const waiters = [];
  ws.on('message', (data) => {
    const message = JSON.parse(data.toString('utf8'));
    messages.push(message);
    for (const waiter of [...waiters]) {
      if (waiter.pred(message)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  });
  ws.on('close', (code, reason) => {
    closed = { code, reason: reason.toString('utf8') };
    closedResolve(closed);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(Error('lane closed ' + code + ' ' + reason.toString('utf8')));
    }
  });
  ws.on('error', () => {
    /* surfaced via close/unexpected-response */
  });
  const opened = new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('unexpected-response', (_req, res) =>
      reject(Error('upgrade refused: ' + res.statusCode))
    );
    setTimeout(() => reject(Error('lane open timeout')), 8000);
  });
  return {
    messages,
    opened,
    send: (payload) => ws.send(JSON.stringify(payload)),
    next: (pred, timeoutMs = 10000) =>
      new Promise((resolve, reject) => {
        const existing = messages.find(pred);
        if (existing) return resolve(existing);
        const timer = setTimeout(() => reject(Error('lane message timeout')), timeoutMs);
        waiters.push({ pred, resolve, reject, timer });
      }),
    waitClose: async (timeoutMs = 10000) => {
      if (closed) return closed;
      return Promise.race([
        closedPromise,
        sleep(timeoutMs).then(() => {
          throw Error('lane close timeout');
        })
      ]);
    },
    close: () => ws.close(1000),
    closedRef: () => closed
  };
}

// ---- run submission (browser-computer-use.mjs proven recipe) -------------------
async function settle(http, cookie, sessionId, runPrefix) {
  const forensics = async (label) => {
    const stuck = await pool.query(
      'SELECT id, status, failure FROM agent_runs WHERE session_id=$1 ORDER BY created_at DESC',
      [sessionId]
    );
    const entries = [];
    for (const run of stuck.rows.slice(0, 2)) {
      const events = (
        await http.inject('GET', '/api/v1/runs/' + run.id + '/events?limit=200', { cookie })
      ).json();
      const tail = (events.events ?? []).slice(-12);
      entries.push({ runId: run.id, status: run.status, lastEvents: tail });
    }
    throw Error(
      runPrefix + ' ' + label + ' — forensics: ' + JSON.stringify(entries).slice(0, 2500)
    );
  };
  // A run seen as 'running' with no session liveRun may just be in its
  // terminal-commit window — track per-run first-seen before forensics.
  const stallFirstSeen = new Map();
  for (let attempt = 0; attempt < 150; attempt++) {
    await sleep(1000);
    const runs = await pool.query(
      'SELECT id, status, failure FROM agent_runs WHERE session_id=$1 ORDER BY created_at DESC',
      [sessionId]
    );
    for (const run of runs.rows) {
      const { approvals } = (
        await http.inject('GET', '/api/v1/runs/' + run.id + '/approvals', { cookie })
      ).json();
      for (const approval of approvals.filter((item) => item.actionable)) {
        if (!String(approval.capabilityId).startsWith('browser.'))
          throw Error('unexpected approval capability: ' + approval.capabilityId);
        await http.inject('POST', '/api/v1/runs/' + run.id + '/approvals/' + approval.callId, {
          cookie,
          payload: { decision: 'approved', requestDigest: approval.requestDigest }
        });
      }
    }
    const view = (await http.inject('GET', '/api/v1/sessions/' + sessionId, { cookie })).json();
    if (view.liveRun || view.inputs.some((input) => input.status === 'queued')) continue;
    const failed = runs.rows.find((run) => run.status === 'failed');
    if (failed) throw Error(runPrefix + ' run failed: ' + JSON.stringify(failed.failure));
    const settledRun = runs.rows[0];
    if (!settledRun || settledRun.status !== 'succeeded') {
      // The session stops seeing a live run slightly BEFORE the run row's
      // terminal commit lands — forensics on first sight fires on pure
      // commit lag (run 9's orgb-open: 'running' in the poll, 'succeeded'
      // milliseconds later in the forensics re-query). Only a run stalled
      // for a CONTINUOUS 5s — session quiet, row still 'running' — is
      // genuinely stuck and earns the event-tail dump.
      if (settledRun?.status === 'running') {
        const first = stallFirstSeen.get(settledRun.id) ?? Date.now();
        stallFirstSeen.set(settledRun.id, first);
        if (Date.now() - first < 5000) continue;
      }
      await forensics('run did not succeed: ' + JSON.stringify(settledRun));
    }
    return settledRun;
  }
  await forensics('run never settled');
}

async function submitTurn(http, cookie, providerId, text, sessionId) {
  const draft = await http.inject('POST', '/api/v1/session-drafts', { cookie, payload: {} });
  expect(draft.statusCode === 201, 'draft failed: ' + draft.body);
  const submitted = await http.inject('POST', '/api/v1/session-inputs', {
    cookie,
    payload: {
      submissionToken: draft.json().submissionToken,
      ...(sessionId ? { sessionId } : {}),
      kind: 'advance',
      text,
      modelId: 'personal/' + providerId + '/browser-cu-fixture'
    }
  });
  expect(submitted.statusCode === 202, 'submit failed: ' + submitted.body);
  const id = submitted.json().sessionId;
  const run = await settle(http, cookie, id, text);
  return { sessionId: id, runId: run.id, results: evidence[text] ?? [] };
}

/** Page mutation from OUTSIDE the product (probe CDP evaluate) — the real
 *  "页面变了" event that must produce a capture for an entitled watch, and must
 *  produce NOTHING deliverable for a revoked one. The tab is matched by the
 *  exact r= query marker the resource's browser.open navigated to. */
async function mutate(rMarker) {
  expect(probe, 'probe not connected');
  const pages = probe.contexts().flatMap((context) => context.pages());
  const page = pages.find((candidate) => {
    try {
      return new URL(candidate.url()).searchParams.get('r') === rMarker;
    } catch {
      return false;
    }
  });
  expect(page, 'no resource tab found for r=' + rMarker + ' among ' + pages.length + ' pages');
  await page.evaluate((text) => {
    const block = document.querySelector('#block');
    if (!block) throw Error('no #block on the page');
    block.textContent = 'state:' + text;
    block.style.width = 200 + Math.floor(Math.random() * 400) + 'px';
    block.style.height = 120 + Math.floor(Math.random() * 300) + 'px';
  }, rMarker);
}

// ---- host browser (attach.test.ts proven spawn) ------------------------------
async function startHost() {
  host = spawn(
    chromium.executablePath(),
    [
      '--headless',
      '--remote-debugging-port=0',
      `--user-data-dir=${hostDataDir}`,
      '--disable-extensions',
      '--enable-automation',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-breakpad',
      '--disable-client-side-phishing-detection',
      '--disable-component-extensions-with-background-pages',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-dev-shm-usage',
      '--disable-hang-monitor',
      '--disable-ipc-flooding-protection',
      '--disable-popup-blocking',
      '--disable-prompt-on-repost',
      '--disable-renderer-backgrounding',
      '--disable-sync',
      '--force-color-profile=srgb',
      '--metrics-recording-only',
      '--no-first-run',
      '--password-store=basic',
      '--use-mock-keychain',
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  hostWs = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Error('host never reported its DevTools endpoint')),
      30000
    );
    let buffer = '';
    host.stderr.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const line = buffer.split('\n').find((entry) => entry.includes('DevTools listening on'));
      if (line) {
        clearTimeout(timer);
        resolve(/(ws:\/\/\S+)/.exec(line)[1]);
      }
    });
    host.once('exit', () => reject(Error('host exited during startup')));
  });
  // Bootstrap probe: steer the startup tab to the site as the user's
  // pre-existing tab (?user-tab marker), then keep the probe for mutations.
  probe = await chromium.connectOverCDP(hostWs, { timeout: 30000 });
  const startupTab = probe.contexts()[0].pages()[0];
  await startupTab.goto(siteUrl + '?user-tab=1', { waitUntil: 'domcontentloaded' });
}

// ---- main ----------------------------------------------------------------------
try {
  if (!existsSync('.local/test-database.yaml'))
    throw Error('Dedicated test database required (.local/test-database.yaml)');
  if (!existsSync(chromium.executablePath()))
    throw Error(
      'Pinned Playwright Chromium is not installed; this acceptance never skips silently'
    );
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw Error('Dedicated test database required');
  const database = { ...loaded.database, schema };
  pool = createPool(database, () => {});
  await migrate(pool, resolve('migrations'), schema);
  await startHost();

  // ONE deployment masterKey shared by every app instance: a real restart
  // reuses the configured key. A per-instance key leaves provider credentials
  // (encrypted at registration) undecryptable on the rebuilt instance — the
  // exact missing_service reproduction the rebuild-model-resolve probe isolated.
  const masterKey = randomBytes(32).toString('base64');
  const makeApp = async () => {
    const config = configSchema.parse({
      database,
      artifacts: { directory: artifactsDir },
      identity: { cookieName: 'keeco_' + schema },
      secrets: { masterKey },
      // warn (not silent): the frame-source drop reasons and revocation-sweep
      // failures are warn-level logs — they are the discriminating evidence
      // for WHY a revocation path stayed silent (use-guard-error vs
      // use-unauthorized vs no captures at all).
      logging: { level: 'warn' },
      browserUse: {
        launchRoot,
        headless: true,
        devServices: [{ host: '127.0.0.1', port: site.address().port, label: 'acceptance-site' }],
        leaseTtlMs: 900_000,
        nodeId: newEntityId(),
        authorityDomain: 'keeco-acceptance'
      }
    });
    const built = await buildApp(config);
    await built.app.listen({ host: '127.0.0.1', port: 0 });
    // Composition/readiness wait (browser-computer-use.mjs recipe): a rebuilt
    // app refuses submissions with missing_service until its composition is
    // ready — submitting immediately after listen is a script race, not a
    // product defect.
    const readyUrl = 'http://127.0.0.1:' + built.app.server.address().port + '/health/ready';
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        if ((await fetch(readyUrl)).ok) break;
      } catch {
        /* intentionally empty: no-op catch/reset */
      }
      if (attempt === 119) throw Error('rebuilt API readiness timed out');
      await sleep(500);
    }
    return built.app;
  };
  app = await makeApp();
  let baseUrl = 'http://127.0.0.1:' + app.server.address().port;
  const http = clientFor(baseUrl);

  // The opener: a REAL registered account (personal tenant) whose account
  // additionally holds the ORG_A/ORG_B memberships (enterprise-attach.pg
  // pattern: createUser anchors the org tenants, then memberships re-point).
  const openerEmail = 'brv-owner@example.test';
  const openerCookie = await http.register(openerEmail, 'Brv-owner-123456', '撤销验收');
  const identities = new SqlIdentityStore(postgresEngine(pool, { detached: true }));
  const passwordHash = await hashPassword('brv-org-password-123');
  await identities.createUser({
    id: ORG_ADMIN,
    tenantId: ORG_A,
    email: ORG_ADMIN + '@example.test',
    displayName: 'Org Admin',
    roles: ['tenant_admin'],
    passwordHash
  });
  await identities.createUser({
    id: ORG_MEMBER,
    tenantId: ORG_A,
    email: ORG_MEMBER + '@example.test',
    displayName: 'Org Member',
    roles: [],
    passwordHash
  });
  await identities.createUser({
    id: ORG_B_MEMBER,
    tenantId: ORG_B,
    email: ORG_B_MEMBER + '@example.test',
    displayName: 'OrgB Member',
    roles: [],
    passwordHash
  });
  const openerAccount = (
    await pool.query(
      `SELECT m.account_id FROM identity_account_memberships m
       JOIN identity_users u ON u.id=m.user_id WHERE u.email=$1`,
      [openerEmail]
    )
  ).rows[0].account_id;
  await pool.query(
    'UPDATE identity_account_memberships SET account_id=$1 WHERE user_id IN ($2,$3)',
    [openerAccount, ORG_MEMBER, ORG_B_MEMBER]
  );
  await pool.query(
    `UPDATE identity_tenants SET kind='personal'
     WHERE id=(SELECT tenant_id FROM identity_users WHERE email=$1)`,
    [openerEmail]
  );
  const attachStore = new SqlEnterpriseAttachEndpointStore(
    postgresEngine(pool, { detached: true })
  );
  const endpointA = await attachStore.register({
    tenantId: ORG_A,
    ref: REF_A,
    url: hostWs,
    createdByAccountId: openerAccount
  });
  expect(endpointA.registered, 'ORG_A endpoint registration failed');
  const endpointB = await attachStore.register({
    tenantId: ORG_B,
    ref: REF_B,
    url: hostWs,
    createdByAccountId: openerAccount
  });
  expect(endpointB.registered, 'ORG_B endpoint registration failed');
  const provider = await http.provider(openerCookie, 'brv-model');

  const memberExit = () =>
    pool.query(
      "UPDATE identity_account_memberships SET status='left', left_at=now() WHERE user_id=$1",
      [ORG_MEMBER]
    );
  const memberRejoin = () =>
    pool.query(
      "UPDATE identity_account_memberships SET status='linked', left_at=NULL WHERE user_id=$1",
      [ORG_MEMBER]
    );
  const resourceRow = async (id) =>
    (await pool.query('SELECT id, status, fence FROM interaction_resources WHERE id=$1', [id]))
      .rows[0] ?? null;

  // =====================================================================
  // ① + ④ 持续观看撤销停止 — 真实成员退出入口
  // =====================================================================
  let r1 = '';
  let r1FenceBefore = 0n;
  let r1ViewTicket = '';
  let lane1 = null;
  let r1OldAttachment = '';
  let r1ControllerToken = '';
  await record('R1-open-watch-read', () =>
    (async () => {
      const turn = await submitTurn(http, openerCookie, provider.id, 'ent-open', undefined);
      const opened = turn.results[0].parsed;
      expect(
        opened?.opened === true,
        'browser.open attach failed: ' + turn.results[0].raw.slice(0, 300)
      );
      r1 = opened.resourceId;
      const row = await resourceRow(r1);
      expect(row, 'R1 missing from interaction_resources');
      r1FenceBefore = BigInt(row.fence);

      // ④ An executed in-flight action BEFORE revocation — its receipt must
      // survive the invalidation untouched. Takeover/handback move the fence,
      // and a fence move kills established watches by design (§13.4) — so this
      // runs BEFORE the watch is established, keeping the later exit scenario
      // clean (the only fence mover left after admission is the revocation).
      const taken = await http.inject('POST', '/api/v1/interactions/' + r1 + '/takeover', {
        cookie: openerCookie,
        payload: {}
      });
      expect(taken.statusCode === 200, 'takeover failed: ' + taken.body);
      r1ControllerToken = (
        await http.inject('POST', '/api/v1/interactions/' + r1 + '/controller-token', {
          cookie: openerCookie,
          payload: {}
        })
      ).json().controllerToken;
      const target = nodeTarget(turn.results, 'button', '実行');
      const action = await http.inject('POST', '/api/v1/interactions/' + r1 + '/action', {
        cookie: openerCookie,
        payload: { controllerToken: r1ControllerToken, action: { kind: 'activate', target } }
      });
      expect(
        action.statusCode === 200 && action.json().receipt?.execution === 'completed',
        'pre-revocation action failed: ' + action.body.slice(0, 250)
      );
      const resumed = await http.inject('POST', '/api/v1/interactions/' + r1 + '/resume', {
        cookie: openerCookie,
        payload: {}
      });
      expect(resumed.statusCode === 200, 'handback failed: ' + resumed.body);
      // Takeover/handback ARE fence movers — re-baseline HERE so the exit
      // scenario's fence check can only be satisfied by the revocation sweep
      // (the pre-takeover baseline made it vacuous; takeover alone passed it).
      r1FenceBefore = BigInt((await resourceRow(r1)).fence);

      // Real view negotiation over HTTP → real WS watch through the real
      // upgrade guard (cookie + origin + subprotocol) — on the POST-handback
      // fence, so nothing but a revocation can move it from here.
      const view = await http.inject('POST', '/api/v1/interactions/' + r1 + '/view', {
        cookie: openerCookie,
        payload: { clientKind: 'web', presentation: PRESENTATION }
      });
      expect(view.statusCode === 200, 'view negotiation failed: ' + view.body);
      r1ViewTicket = view.json().ticketRef;
      expect(typeof r1ViewTicket === 'string' && r1ViewTicket, 'view carried no ticketRef');
      lane1 = openLane(baseUrl, openerCookie);
      await lane1.opened;
      lane1.send({ wireVersion: 1, lane: 'watch', resourceId: r1, ticketRef: r1ViewTicket });
      const admitted = await lane1.next((m) => m.lane === 'watch_result');
      expect(admitted.admitted === true, 'watch not admitted: ' + JSON.stringify(admitted));
      // The resume frame first (the ring's newest at admission) — otherwise a
      // post-mutation predicate can be satisfied by the resume frame itself and
      // "a live capture happened" is never actually proven.
      const resume = await lane1.next((m) => m.lane === 'view');
      lane1.send({
        wireVersion: 1,
        lane: 'ack',
        resourceId: r1,
        upToFrameId: Number(resume.frameId)
      });
      const frameBefore = Number(resume.frameId) || 0;

      // A real page change → a real capture → a NEW frame over the live lane,
      // and the frame's bytes read back through the owner attachment face.
      // (Every received frame is ACKED: the lane's credit window stops pushing
      // to a silent consumer — the exact false "no live frame" run 5 exposed.)
      // The 600ms gap is contract, not slack: the frame source rate-gates
      // ingests to >=250ms apart, and here the LAST ingest (the activate
      // action's capture) is only a few loopback round-trips old — a mutate
      // inside that window is silently dropped and the idle page never
      // invalidates again (run 7's R1 'lane message timeout').
      await sleep(600);
      await mutate('ent-a');
      const frame = await lane1.next((m) => m.lane === 'view' && Number(m.frameId) > frameBefore);
      lane1.send({
        wireVersion: 1,
        lane: 'ack',
        resourceId: r1,
        upToFrameId: Number(frame.frameId)
      });
      expect(
        frame.dataRef !== resume.dataRef,
        'post-mutation frame reused the resume attachment — no live capture proven'
      );
      r1OldAttachment = frame.dataRef;
      const bytes = await fetchFrame(
        baseUrl,
        '/api/v1/interactions/' + r1 + '/frames/' + r1OldAttachment,
        openerCookie
      );
      expect(bytes.statusCode === 200, 'frame bytes refused while entitled: ' + bytes.statusCode);
      const magic =
        bytes.bytes[0] === 0xff && bytes.bytes[1] === 0xd8
          ? 'jpeg'
          : bytes.bytes[0] === 0x89 && bytes.bytes[1] === 0x50
            ? 'png'
            : null;
      expect(
        magic,
        'frame bytes are neither JPEG nor PNG (' + bytes.bytes[0] + ',' + bytes.bytes[1] + ')'
      );
      return { resourceId: r1, firstFrameAttachment: r1OldAttachment, frameFormat: magic };
    })()
  );

  await record('R1-member-exit-stops-delivery', () =>
    (async () => {
      expect(r1 && lane1, 'R1-open-watch-read must pass first');
      // Precondition: the lane is ALIVE entering this scenario. The action
      // sequence ran before the watch (fence moves kill lanes by design), so
      // nothing but the revocation below can close it from here.
      expect(
        !lane1.closedRef(),
        'lane already closed BEFORE member exit — exit scenario would observe a vacuum: ' +
          JSON.stringify(lane1.closedRef())
      );
      const framesAtExit = lane1.messages.filter((m) => m.lane === 'view').length;
      await memberExit(); // the real authority change (member leaves ORG_A)
      // TWO product windows must clear before the exit mutate (run 8's silent
      // non-close): the 250ms ingest rate gate AND the guard's own 1000ms
      // re-check throttle — a capture inside the throttle window is ingested
      // WITHOUT the use-boundary check, and the idle page never invalidates
      // again, so the revocation sweep never fires.
      await sleep(1200);
      await mutate('ent-a'); // the page REALLY changes under the watch
      let closed;
      try {
        closed = await lane1.waitClose(9000);
      } catch {
        // Forensics at the silence: authority state, invalidation rows, and
        // what the lane actually saw — the warn-level server log (stdout)
        // carries the frame-source drop reason that discriminates the rest.
        const membership = (
          await pool.query(
            `SELECT tenant_id, status FROM identity_account_memberships
           WHERE account_id=$1 ORDER BY tenant_id`,
            [openerAccount]
          )
        ).rows;
        const tombstones = (
          await pool.query(
            'SELECT reason, created_at FROM interaction_cancel_tombstones WHERE resource_id=$1 ORDER BY created_at',
            [r1]
          )
        ).rows;
        throw Error(
          'lane did NOT close within 9s of member exit — memberships: ' +
            JSON.stringify(membership) +
            ' tombstones: ' +
            JSON.stringify(tombstones) +
            ' resource: ' +
            JSON.stringify(await resourceRow(r1)) +
            ' lane frames post-exit: ' +
            (lane1.messages.filter((m) => m.lane === 'view').length - framesAtExit)
        );
      }
      gateCloseReason = closed.reason;
      expect(closed.code === 1008, 'lane closed with wrong code: ' + JSON.stringify(closed));
      expect(
        closed.reason.includes('authorization revoked') ||
          closed.reason.includes('fence') ||
          closed.reason.includes('授权已撤销') ||
          closed.reason.includes('控制权已改变'),
        'lane close reason is not an invalidation contract: ' + closed.reason
      );
      // Bounded staleness: at most ONE more frame may ride after the exit.
      const delivered = lane1.messages.filter((m) => m.lane === 'view').length - framesAtExit;
      expect(delivered <= 1, delivered + ' frames delivered after member exit');
      // Further mutations deliver nothing (socket dead by either gate).
      await mutate('ent-a');
      await sleep(1500);
      expect(
        lane1.messages.filter((m) => m.lane === 'view').length - framesAtExit <= 1,
        'frames kept arriving after the invalidation close'
      );

      // The production gate ran its sweep: authorization-revoked tombstone +
      // fence bump in PG (Gate 1's direct evidence, not client-side inference).
      const tomb = (
        await pool.query(
          `SELECT reason FROM interaction_cancel_tombstones
         WHERE resource_id=$1 AND reason LIKE 'authorization-revoked:%'`,
          [r1]
        )
      ).rows;
      expect(
        tomb.length >= 1,
        'no authorization-revoked tombstone for R1 — tombstones: ' +
          JSON.stringify(
            (
              await pool.query(
                'SELECT reason, created_at FROM interaction_cancel_tombstones WHERE resource_id=$1 ORDER BY created_at',
                [r1]
              )
            ).rows
          ) +
          ' resource: ' +
          JSON.stringify(await resourceRow(r1))
      );
      const after = await resourceRow(r1);
      expect(BigInt(after.fence) > r1FenceBefore, 'fence did not move on revocation');

      // New tickets refuse; old frame URLs refuse; the old controller token
      // dies at the boundary; a fresh takeover cannot ride the dead authority.
      const newView = await http.inject('POST', '/api/v1/interactions/' + r1 + '/view', {
        cookie: openerCookie,
        payload: { clientKind: 'web', presentation: PRESENTATION }
      });
      expect(
        newView.statusCode >= 400,
        'new view ticket issued after revocation: ' + newView.statusCode
      );
      // The close/tombstone/fence proofs above stand on their own; only the
      // old-bytes probe needs R1-open's captured attachment — refuse honestly
      // instead of probing a malformed /frames/ URL (run 7's confusing 400).
      expect(
        r1OldAttachment,
        'no captured frame attachment (R1-open live-frame step failed) — cannot probe old-bytes refusal'
      );
      const oldFrame = await fetchFrame(
        baseUrl,
        '/api/v1/interactions/' + r1 + '/frames/' + r1OldAttachment,
        openerCookie
      );
      expect(
        oldFrame.statusCode === 403,
        'old frame bytes not refused with 403, got ' + oldFrame.statusCode
      );
      expect(
        oldFrame.body?.error?.code === 'resource_use_forbidden',
        'refusal code is not resource_use_forbidden: ' + JSON.stringify(oldFrame.body).slice(0, 200)
      );
      const deadAction = await http.inject('POST', '/api/v1/interactions/' + r1 + '/action', {
        cookie: openerCookie,
        payload: {
          controllerToken: r1ControllerToken,
          action: {
            kind: 'activate',
            target: { observationId: 'x', targetRef: 'dom:any', revision: 1 }
          }
        }
      });
      expect(
        deadAction.statusCode >= 400 || deadAction.json().refused,
        'old controller token still acts: ' + deadAction.body.slice(0, 200)
      );
      const deadTakeover = await http.inject('POST', '/api/v1/interactions/' + r1 + '/takeover', {
        cookie: openerCookie,
        payload: {}
      });
      expect(
        deadTakeover.statusCode >= 400,
        'takeover granted on the revoked resource: ' + deadTakeover.statusCode
      );
      return {
        closeReason: closed.reason,
        tombstoneReason: tomb[0].reason,
        framesDeliveredPostExit: delivered,
        deadTokenVerdict: deadAction.json().refused?.code ?? deadAction.statusCode,
        newTicketStatus: newView.statusCode
      };
    })()
  );

  await record('R4-receipts-preserved-host-alive', () =>
    (async () => {
      expect(r1, 'R1-open-watch-read must pass first');
      // ④ Terminal operation rows must not be rewritten to in-flight states by
      // the invalidation (an empty row set is recorded honestly — the receipt
      // itself was asserted at execution time in R1).
      const ops = (
        await pool.query(
          'SELECT state, state_reason, settled_at FROM interaction_operation_bindings WHERE resource_id=$1',
          [r1]
        )
      ).rows;
      expect(
        ops.length > 0 && ops.every((op) => op.state === 'settled' && op.settled_at),
        'must preserve real, nonempty settled operation receipts'
      );
      const inFlight = ops.filter((op) =>
        ['pending', 'dispatched', 'executing'].includes(op.state)
      );
      expect(inFlight.length === 0, 'operations rewritten to in-flight: ' + JSON.stringify(ops));
      // ④ The host browser survived every close/revocation path so far.
      expect(
        host.exitCode === null && host.signalCode === null,
        'host browser died from a product path'
      );
      const probeAlive = await chromium
        .connectOverCDP(hostWs, { timeout: 5000 })
        .then((client) => client.close().then(() => true))
        .catch(() => false);
      expect(probeAlive, 'host browser no longer accepts CDP');
      return { operations: ops.length, hostAlive: true };
    })()
  );

  // =====================================================================
  // ② 断线期间撤销 + 真实重启 — 旧票据/旧 token/旧资源不得恢复
  // =====================================================================
  let r2 = '';
  let r2Ticket = '';
  let r2Attachment = '';
  let r2ControllerToken = '';
  let r2FenceBefore = 0n;
  await record('R2-open-disconnect-revoke', () =>
    (async () => {
      await memberRejoin();
      const turn = await submitTurn(http, openerCookie, provider.id, 'ent-open-2', undefined);
      const opened = turn.results[0].parsed;
      expect(
        opened?.opened === true,
        'R2 open after rejoin failed: ' + turn.results[0].raw.slice(0, 300)
      );
      r2 = opened.resourceId;
      expect(r2 !== r1, 'R2 reused the dead resource id');
      r2FenceBefore = BigInt((await resourceRow(r2)).fence);

      const view = await http.inject('POST', '/api/v1/interactions/' + r2 + '/view', {
        cookie: openerCookie,
        payload: { clientKind: 'web', presentation: PRESENTATION }
      });
      expect(view.statusCode === 200, 'R2 view failed: ' + view.body);
      r2Ticket = view.json().ticketRef;
      const lane = openLane(baseUrl, openerCookie);
      await lane.opened;
      lane.send({ wireVersion: 1, lane: 'watch', resourceId: r2, ticketRef: r2Ticket });
      const admitted = await lane.next((m) => m.lane === 'watch_result');
      expect(admitted.admitted === true, 'R2 watch not admitted');
      // Resume frame first — same race discipline as R1 (a live capture, not the
      // ring's resume frame, must satisfy the pre-revocation delivery proof).
      const resume = await lane.next((m) => m.lane === 'view');
      lane.send({
        wireVersion: 1,
        lane: 'ack',
        resourceId: r2,
        upToFrameId: Number(resume.frameId)
      });
      const frameBefore = Number(resume.frameId) || 0;
      // Same >=250ms rate-gate discipline as R1 (here the last ingest is the
      // page-load capture, usually seconds old — the gap removes the latent
      // race rather than fixing an observed failure).
      await sleep(600);
      await mutate('ent-a2');
      const frame = await lane.next((m) => m.lane === 'view' && Number(m.frameId) > frameBefore);
      lane.send({
        wireVersion: 1,
        lane: 'ack',
        resourceId: r2,
        upToFrameId: Number(frame.frameId)
      });
      expect(
        frame.dataRef !== resume.dataRef,
        'R2 post-mutation frame reused the resume attachment — no live capture proven'
      );
      r2Attachment = frame.dataRef;

      // A controller lease exists at revocation time (the "old token").
      const taken = await http.inject('POST', '/api/v1/interactions/' + r2 + '/takeover', {
        cookie: openerCookie,
        payload: {}
      });
      expect(taken.statusCode === 200, 'R2 takeover failed: ' + taken.body);
      r2ControllerToken = (
        await http.inject('POST', '/api/v1/interactions/' + r2 + '/controller-token', {
          cookie: openerCookie,
          payload: {}
        })
      ).json().controllerToken;
      // Takeover moved the fence — re-baseline so only the revocation sweep
      // can satisfy the fence assertion below (was vacuous on the pre-takeover
      // baseline: takeover alone passed it).
      r2FenceBefore = BigInt((await resourceRow(r2)).fence);

      // DISCONNECT while entitled, then revoke the endpoint row itself.
      lane.close();
      await sleep(500);
      const revoked = await attachStore.revoke({ tenantId: ORG_A, id: endpointA.record.id });
      expect(revoked && revoked.revokedAt, 'endpoint revoke failed');
      // A real page change drives the production gate's re-check → sweep. The
      // 1200ms gap clears the guard's 1000ms re-check throttle (and the 250ms
      // ingest gate) relative to the last guard-checked ingest — the live
      // frame above — exactly as R1-exit requires.
      await sleep(1200);
      await mutate('ent-a2');
      await sleep(2500);
      const after = await resourceRow(r2);
      expect(BigInt(after.fence) > r2FenceBefore, 'R2 fence did not move after endpoint revoke');

      // The OLD ticket no longer admits a reconnect.
      const relane = openLane(baseUrl, openerCookie);
      await relane.opened;
      relane.send({ wireVersion: 1, lane: 'watch', resourceId: r2, ticketRef: r2Ticket });
      const refused = await relane.next((m) => m.lane === 'watch_result');
      expect(
        refused.admitted === false,
        'old ticket admitted after revocation: ' + JSON.stringify(refused)
      );
      relane.close();
      return { resourceId: r2, ticketRefused: refused.refused };
    })()
  );

  await record('R2-rebuild-api-no-recovery', () =>
    (async () => {
      expect(r2, 'R2-open-disconnect-revoke must pass first');
      // Rebuild the API instance against the SAME schema (real restart).
      await app.close();
      app = await makeApp();
      baseUrl = 'http://127.0.0.1:' + app.server.address().port;
      const http2 = clientFor(baseUrl);

      // The same account still logs in (accountId unchanged; personal access
      // is untouched by the enterprise revocation).
      const relogin = await http2.login(openerEmail, 'Brv-owner-123456');
      const accountAfter = (
        await pool.query(
          `SELECT m.account_id FROM identity_account_memberships m
         JOIN identity_users u ON u.id=m.user_id WHERE u.email=$1`,
          [openerEmail]
        )
      ).rows[0].account_id;
      expect(accountAfter === openerAccount, 'accountId changed across the rebuild');

      // Old ticket on the new process: refused (tickets are process-local; the
      // resource's fence/tombstone are PG-durable and the seal recheck refuses).
      const lane = openLane(baseUrl, relogin);
      await lane.opened;
      lane.send({ wireVersion: 1, lane: 'watch', resourceId: r2, ticketRef: r2Ticket });
      const refused = await lane.next((m) => m.lane === 'watch_result');
      expect(
        refused.admitted === false,
        'old ticket admitted on the rebuilt API: ' + JSON.stringify(refused)
      );
      lane.close();

      const newView = await http2.inject('POST', '/api/v1/interactions/' + r2 + '/view', {
        cookie: relogin,
        payload: { clientKind: 'web', presentation: PRESENTATION }
      });
      expect(
        newView.statusCode >= 400,
        'revoked resource negotiable after rebuild: ' + newView.statusCode
      );
      const oldFrame = await fetchFrame(
        baseUrl,
        '/api/v1/interactions/' + r2 + '/frames/' + r2Attachment,
        relogin
      );
      expect(
        oldFrame.statusCode === 403 && oldFrame.body?.error?.code === 'resource_use_forbidden',
        'old frame bytes recovered after rebuild: ' +
          oldFrame.statusCode +
          ' ' +
          JSON.stringify(oldFrame.body).slice(0, 200)
      );
      const deadToken = await http2.inject('POST', '/api/v1/interactions/' + r2 + '/action', {
        cookie: relogin,
        payload: {
          controllerToken: r2ControllerToken,
          action: {
            kind: 'activate',
            target: { observationId: 'x', targetRef: 'dom:any', revision: 1 }
          }
        }
      });
      expect(
        deadToken.statusCode >= 400 || deadToken.json().refused,
        'old controller token acts on the rebuilt API: ' + deadToken.body.slice(0, 200)
      );
      return {
        rebuiltPort: app.server.address().port,
        ticketVerdict: refused.refused,
        frameVerdict: oldFrame.body?.error?.code,
        deadTokenVerdict: deadToken.json().refused?.code ?? deadToken.statusCode
      };
    })()
  );

  // =====================================================================
  // ③ 同 ref 重注册/个人/另一企业 — 隔离不被过度关闭
  // =====================================================================
  await record('R3-reregister-personal-orgb', () =>
    (async () => {
      expect(r2, 'R2 scenarios must pass first');
      const http3 = clientFor(baseUrl);
      const cookie3 = await http3.login(openerEmail, 'Brv-owner-123456');

      // Same-ref re-registration is a NEW row (partial unique index excludes
      // revoked rows); the old sealed resource still refuses — ref equality
      // never revives a dead binding.
      const registered = await attachStore.register({
        tenantId: ORG_A,
        ref: REF_A,
        url: hostWs,
        createdByAccountId: openerAccount
      });
      expect(registered.registered, 'same-ref re-registration failed');
      expect(
        registered.record.id !== endpointA.record.id,
        're-registration reused the revoked row id'
      );
      const oldView = await http3.inject('POST', '/api/v1/interactions/' + r2 + '/view', {
        cookie: cookie3,
        payload: { clientKind: 'web', presentation: PRESENTATION }
      });
      expect(
        oldView.statusCode >= 400,
        'revoked resource negotiable after same-ref re-registration'
      );

      // The opener's PERSONAL isolated browser is untouched by org churn.
      const personal = await submitTurn(http3, cookie3, provider.id, 'personal-open', undefined);
      expect(
        personal.results[0].parsed?.opened === true,
        'personal open failed: ' + personal.results[0].raw.slice(0, 300)
      );
      expect(
        personal.results[1].parsed &&
          (personal.results[1].parsed.closed === true ||
            personal.results[1].parsed.stopped === true),
        'personal close failed: ' + personal.results[1].raw.slice(0, 300)
      );

      // Another enterprise (ORG_B) opens normally — revocation of ORG_A's
      // endpoint never leaks into ORG_B's entitlement.
      const orgB = await submitTurn(http3, cookie3, provider.id, 'orgb-open', undefined);
      expect(
        orgB.results[0].parsed?.opened === true,
        'ORG_B open failed: ' + orgB.results[0].raw.slice(0, 300)
      );

      // A FRESH open on the re-registered ORG_A endpoint works — the gate
      // reads the live registry, it is not stuck on the old revocation.
      const reopen = await submitTurn(http3, cookie3, provider.id, 'ent-reopen', undefined);
      expect(
        reopen.results[0].parsed?.opened === true,
        're-registered endpoint open failed: ' + reopen.results[0].raw.slice(0, 300)
      );
      expect(reopen.results[0].parsed.resourceId !== r2, 're-open reused the revoked resource');

      // The host browser survived the rebuild and every isolation path too.
      expect(
        host.exitCode === null && host.signalCode === null,
        'host browser died during isolation scenarios'
      );
      return {
        newEndpointId: registered.record.id,
        orgBResource: orgB.results[0].parsed.resourceId,
        reopenedResource: reopen.results[0].parsed.resourceId,
        hostAlive: true
      };
    })()
  );

  boundaries.push(
    '端点注册/撤销经真实 SqlEnterpriseAttachEndpointStore 与表（与路由同款）；HTTP 管理面需 org-tenant 会话主体，当前会话层不铸造，路由面由 enterprise-attach.pg.test.ts 覆盖'
  );
  boundaries.push(
    '成员退出/重入为 identity 真表 SQL 变更（无产品 HTTP 面存在）；enterpriseContextsOfAccount 的真实读取即被测真值'
  );
  boundaries.push(
    '模型层为确定性 openai.chat stand-in（真实工具结果回放）；被验收对象是撤销反应链而非模型能力'
  );
  boundaries.push(
    '断线撤销→旧票据/旧token 拒绝 + 同库重建 API 后仍拒绝已验证；远程节点（worker）进程重建属 WP10/WP11 远程节点面，不在本脚本'
  );
  boundaries.push(
    '重建实例曾以 missing_service 拒绝提交：根因是脚本给两实例各发生成 masterKey（真实部署重启复用同一配置密钥）；rebuild-model-resolve-probe.mjs 隔离复现并证实共享密钥后 202。产品侧诚边界：凭据解密失败在会话层收敛为 fail-closed missing_service，内部码（modelhub_credential_unavailable 等）不透出——行为正确、可诊断性粗糙，部署轮换 masterKey 时只能从 monitor 诊断取真实原因'
  );
} catch (error) {
  results.push({ id: 'harness', status: 'fail', error: error.message });
} finally {
  await close();
}

const failed = results.filter((entry) => entry.status === 'fail');
const manifest = {
  schema: 'browser-revocation-recovery/1',
  at: new Date().toISOString(),
  scenarios: results,
  boundaries,
  gateCloseReason,
  cleanup,
  modelRequests
};
mkdirSync(manifestDir, { recursive: true });
const manifestPath = resolve(
  manifestDir,
  'browser-revocation-recovery-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json'
);
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log(
  JSON.stringify({
    manifest: manifestPath,
    failed: failed.length,
    passed: results.length - failed.length,
    gateCloseReason,
    cleanup,
    modelRequests
  })
);
if (failed.length || orphans.length) {
  for (const entry of failed) console.error('FAILED ' + entry.id + ': ' + (entry.error ?? ''));
  process.exitCode = 1;
}
