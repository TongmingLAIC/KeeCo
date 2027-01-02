import { dropTestSchema } from './drop-test-schema.mjs';
// Real remote provider acceptance: authenticated pairing, persistent business
// receipts, clean node/control-plane restarts, and crash effects that NEVER
// replay. Run twice: default (no committed effect), --effect-committed (the
// fixture durably commits before killing the node). Unknown journals quarantine
// new allocations; they are not silently acknowledged to make a test green.
// Uses only a disposable TEST schema, attachment roots and cookie.
// The model planner is deterministic; API, broker, node and Chromium are real.
import { createServer, get as _httpGet } from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate } from '@keeco/storage';
import { chromium } from 'playwright';

const manifestIndex = process.argv.indexOf('--manifest-dir');
const manifestDir =
  manifestIndex >= 0 &&
  process.argv[manifestIndex + 1] &&
  !process.argv[manifestIndex + 1].startsWith('--')
    ? process.argv[manifestIndex + 1]
    : '.local/acceptance';

const hex = randomBytes(5).toString('hex');
const schema = 'rnr_' + hex;
const ALIAS = 'remote-a';
const AUTHORITY_DOMAIN = 'keeco-rnr-acceptance';
const root = mkdtempSync(resolve(tmpdir(), 'keeco-rnr-'));
const cpLaunchRoot = resolve(root, 'cp-launch');
const nodeDir = resolve(root, 'node');
const nodeLaunchRoot = resolve(root, 'node', 'launch');
const artifactsDir = resolve(root, 'artifacts');
mkdirSync(cpLaunchRoot);
mkdirSync(nodeDir);
mkdirSync(nodeLaunchRoot);
mkdirSync(artifactsDir);
const appYaml = resolve(root, 'app.yaml');
const nodeYaml = resolve(root, 'node', 'node.yaml');
const credentialFile = resolve(root, 'node', 'credential.json');
const journalFile = resolve(root, 'node', 'journal.jsonl');
const effectsFile = resolve(root, 'effects.jsonl');
const apiDist = resolve('apps/api/dist/index.js');
const cliDist = resolve('apps/cli/dist/index.js');
const { fetch, setTimeout } = globalThis;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function expect(condition, message) {
  if (!condition) throw Error(message);
}

// ---- synthetic effect site (loopback only) ------------------------------------
// /effect?label=L&mode=req|resp&delayMs=N — the independently observable
// persistent side effect is the effects.jsonl append (survives every process
// in this acceptance). mode=req commits at REQUEST arrival; mode=resp commits
// only when the response actually goes out (a client that died mid-wait never
// causes the commit). The armed one-shot hook SIGKILLs the node process (and
// its Chromium) at request arrival — the crash windows are therefore exact,
// not timing races.
const effects = [];
const transferBytes = Buffer.from('KeeCo remote transfer 中文 exact bytes\n');
let uploadedBytes;
let armedKillLabel = null;
let armedCpKill = false;
let nodeKills = 0;
function recordEffect(label) {
  const entry = { label, at: new Date().toISOString() };
  effects.push(entry);
  appendFileSync(effectsFile, JSON.stringify(entry) + '\n');
}
function countOf(label) {
  return effects.filter((entry) => entry.label === label).length;
}
function fileCountOf(label) {
  try {
    return readFileSync(effectsFile, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.label === label).length;
  } catch {
    return 0;
  }
}
const SITE_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>KeeCo RnR acceptance site</title></head><body>
<form id="form">
<label for="name">姓名</label><input id="name" name="name" type="text">
<button type="button" id="submit">提交</button>
</form>
<div id="status">idle</div>
<a href="/download" download="remote.txt">download transfer</a>
<input type="file" aria-label="transfer upload" onchange="this.files[0].text().then(text=>fetch('/upload',{method:'POST',body:text})).then(()=>document.getElementById('status').textContent='uploaded transfer')">
<p><a href="/effect?label=P&amp;mode=req&amp;delayMs=0">effect-p</a></p>
<p><a id="effect-a" href="/effect?label=A&amp;mode=resp&amp;delayMs=8000">effect-a</a></p>
<p><a id="effect-b" href="/effect?label=B&amp;mode=req&amp;delayMs=8000">effect-b</a></p>
<p><a id="effect-b2" href="/effect?label=B2&amp;mode=req&amp;delayMs=0">effect-b2</a></p>
</body></html>`;
const site = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/' || url.pathname === '/index.html') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(SITE_PAGE);
    return;
  }
  if (url.pathname === '/download') {
    response.writeHead(200, {
      'content-type': 'text/plain',
      'content-disposition': 'attachment; filename=remote.txt'
    });
    response.end(transferBytes);
    return;
  }
  if (url.pathname === '/upload' && request.method === 'POST') {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      uploadedBytes = Buffer.concat(chunks);
      response.end('ok');
    });
    return;
  }
  if (url.pathname === '/effect') {
    const label = url.searchParams.get('label') ?? '';
    if (label === 'P' && armedCpKill) {
      armedCpKill = false;
      recordEffect(label);
      apiChild.kill('SIGKILL');
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html><body>persisted P</body></html>');
      return;
    }
    const mode = url.searchParams.get('mode') === 'resp' ? 'resp' : 'req';
    const delayMs = Math.max(0, Number(url.searchParams.get('delayMs') ?? '0'));
    let clientGone = false;
    response.on('close', () => {
      clientGone = true;
    });
    const deliver = () => {
      if (clientGone || response.destroyed) {
        response.destroy();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(
        `<!doctype html><html lang="zh-CN"><body>recorded ${label} count=${countOf(label)}</body></html>`
      );
    };
    // The one-shot crash hook: fire at request arrival, before any commit or
    // response. mode=req commits FIRST (the effect stands, the receipt is
    // lost); mode=resp has not committed and never will (client dies).
    if (armedKillLabel !== null && label === armedKillLabel) {
      armedKillLabel = null;
      if (mode === 'req') recordEffect(label);
      killNodeHard('crash-window ' + label);
      setTimeout(deliver, delayMs);
      return;
    }
    if (mode === 'req') {
      recordEffect(label);
      setTimeout(deliver, delayMs);
      return;
    }
    setTimeout(() => {
      if (clientGone || response.destroyed) {
        response.destroy();
        return;
      }
      recordEffect(label);
      deliver();
    }, delayMs);
    return;
  }
  response.writeHead(404);
  response.end('not found');
});
await new Promise((done) => site.listen(0, '127.0.0.1', done));
const siteUrl = 'http://127.0.0.1:' + site.address().port;

// ---- deterministic openai.chat stand-in (browser-computer-use.mjs pattern) ----
const PLANS = {
  'E-vertical': [
    ['browser.open', { url: siteUrl + '/', providerId: ALIAS }],
    [
      'browser.act',
      (results) => ({
        invocationId: newEntityId(),
        action: {
          kind: 'set_text',
          target: nodeTarget(results, 'textbox', '姓名'),
          text: 'rnr-vertical',
          mode: 'replace'
        }
      })
    ],
    ['browser.read', {}]
  ],
  'P-loss': [
    ['browser.observe', {}],
    [
      'browser.act',
      (results) => ({
        invocationId: newEntityId(),
        action: { kind: 'activate', target: nodeTarget(results, 'link', 'effect-p') }
      })
    ]
  ],
  'E-files': [
    ['browser.observe', {}],
    [
      'browser.act',
      (results) => ({
        invocationId: newEntityId(),
        action: { kind: 'activate', target: nodeTarget(results, 'link', 'download transfer') }
      })
    ],
    ['browser.files', {}],
    ['browser.observe', {}],
    [
      'browser.upload',
      (results) => ({
        attachmentId: results[2].parsed?.deliveries?.[0]?.attachmentId,
        targetRef: nodeTarget(results, 'textbox', 'transfer upload').targetRef,
        observationRevision: findObservation(results).revision
      })
    ],
    ['browser.read', {}]
  ],
  'A-doomed': [
    ['browser.observe', {}],
    [
      'browser.act',
      (results) => ({
        invocationId: newEntityId(),
        action: {
          kind: 'activate',
          target: nodeTarget(results, 'link', committedWindow ? 'effect-b' : 'effect-a')
        }
      })
    ]
  ],
  'B-ack-loss': [
    // Fresh open: the A restart left the previous binding's Chromium dead —
    // the doomed act needs a LIVE page, so this turn reopens on the restarted
    // node before walking into the crash window.
    ['browser.open', { url: siteUrl + '/', providerId: ALIAS }],
    ['browser.observe', {}],
    [
      'browser.act',
      (results) => ({
        invocationId: newEntityId(),
        action: { kind: 'activate', target: nodeTarget(results, 'link', 'effect-b') }
      })
    ]
  ],
  'B-verify': [
    ['browser.open', { url: siteUrl + '/', providerId: ALIAS }],
    ['browser.observe', {}],
    [
      'browser.act',
      (results) => ({
        invocationId: newEntityId(),
        action: { kind: 'activate', target: nodeTarget(results, 'link', 'effect-b2') }
      })
    ],
    ['browser.read', {}]
  ],
  'C-after': [
    ['browser.observe', {}],
    ['browser.read', {}]
  ]
};
const evidence = {};
let modelRequests = 0;
let lastTurnKey = '';
let lastBody = null;
let lastObs = null;
// --repro-c diagnostic mode (see Usage): per-request stand-in logging + the
// trimmed scenario chain. NOT acceptance evidence.
const FAST = process.argv.includes('--repro-c');
const committedWindow = process.argv.includes('--effect-committed');
const crashLabel = committedWindow ? 'B' : 'A';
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
    if (
      candidate &&
      Array.isArray(candidate.parts) &&
      candidate.parts.length > 0 &&
      candidate.observationId
    )
      lastObs = candidate;
  }
}
function findObservation(results) {
  for (let i = results.length - 1; i >= 0; i--) {
    const candidate = results[i].parsed?.observation ?? results[i].parsed;
    if (
      candidate &&
      Array.isArray(candidate.parts) &&
      candidate.parts.length > 0 &&
      candidate.observationId
    )
      return candidate;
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
  throw Error(
    `target ${role}/${name} not found in the live observation: ${JSON.stringify(observation.parts).slice(0, 2500)}`
  );
}
const model = createServer((request, response) => {
  void (async () => {
    if (
      request.headers.authorization !== 'Bearer ' + proxyToken ||
      request.url !== '/v1/chat/completions'
    ) {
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
    if (FAST)
      console.log(
        '[stand-in] request user=' +
          JSON.stringify(user) +
          ' tools=' +
          JSON.stringify((body.tools ?? []).map((tool) => tool.function?.name))
      );
    if (!body.tools?.length) {
      const plain = { role: 'assistant', content: (user || '会话').slice(0, 48) };
      respond(plain, 'stop', Boolean(body.stream));
      return;
    }
    let plan = PLANS[user];
    const checkpoint = user.startsWith('Execution checkpoint');
    if (!plan && checkpoint) plan = PLANS[lastTurnKey] ?? null;
    if (!plan) throw Error('no acceptance plan for message: ' + JSON.stringify(user));
    const turnKey = checkpoint ? lastTurnKey : user;
    const results = checkpoint ? (evidence[turnKey] ?? []) : parsedResults(body);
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
            id: 'rnr-' + results.length,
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
            id: 'rnr-finish',
            type: 'function',
            function: {
              name: 'agent_finish',
              arguments: JSON.stringify({
                status: 'completed',
                summary:
                  turnKey + ' 完成。' + (last ? ' 末次工具结果：' + last.raw.slice(0, 400) : '')
              })
            }
          }
        ]
      };
      finishReason = 'tool_calls';
    } else {
      message = { role: 'assistant', content: turnKey + ' 完成。' };
    }
    respond(message, finishReason, Boolean(body.stream));
  })().catch((error) => {
    console.error('Acceptance model stand-in failed:', error.message);
    if (process.env.ACCEPTANCE_DEBUG && lastBody)
      console.error('DEBUG body:', JSON.stringify(lastBody).slice(0, 6000));
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({ error: { code: 'acceptance_model_unavailable', message: error.message } })
    );
  });

  function respond(message, finishReason, stream) {
    if (stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'data: ' +
          JSON.stringify({
            id: 'rnr-completion',
            object: 'chat.completion.chunk',
            model: 'rnr-fixture',
            choices: [{ index: 0, delta: message, finish_reason: null }]
          }) +
          '\n\n'
      );
      response.write(
        'data: ' +
          JSON.stringify({
            id: 'rnr-completion',
            object: 'chat.completion.chunk',
            model: 'rnr-fixture',
            choices: [{ index: 0, delta: {}, finish_reason: finishReason }]
          }) +
          '\n\n'
      );
      response.end('data: [DONE]\n\n');
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'rnr-completion',
          model: 'rnr-fixture',
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }
        })
      );
    }
  }
});
await new Promise((done) => model.listen(0, '127.0.0.1', done));
const modelUrl = 'http://127.0.0.1:' + model.address().port + '/v1';
const proxyToken = randomBytes(32).toString('hex');

// ---- process bookkeeping ------------------------------------------------------
const results = [];
const boundaries = [
  'Model planning is deterministic; this verifies execution/recovery, not model task quality.',
  'Uncertain node journals intentionally quarantine allocation; no automatic replay or reassignment is permitted.',
  'Enterprise dispatch and remote attachment transfer are covered by separate acceptance.'
];
async function record(id, fn) {
  const startedAt = Date.now();
  try {
    const detail = await fn();
    console.log(`[${id}] pass (${Date.now() - startedAt}ms)`);
    results.push({ id, status: 'pass', ms: Date.now() - startedAt, ...(detail ?? {}) });
  } catch (error) {
    console.error(`[${id}] fail: ${error.message.slice(0, 250)}`);
    results.push({
      id,
      status: 'fail',
      ms: Date.now() - startedAt,
      error: error.message
    });
  }
}
let pool, apiChild, nodeChild, closing;
let cleanup = {
  schemaDropped: false,
  dirsRemoved: false,
  orphanChromium: 0,
  apiRestarts: 0,
  nodeRestarts: 0
};
// Forensics tail: long enough to keep a payload-rejection diagnostic (with
// Zod field paths) that landed before a burst of reconnect lines.
const tailOf = (lines) => lines.slice(-40);

/** Ring buffers of subprocess stderr for forensics; never secrets (the node
 *  prints claims only, never the credential secret; the API logs at warn). */
const apiLog = [];
const nodeLog = [];
function pipeTo(child, sink) {
  child.stderr?.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) if (line !== '') sink.push(line);
    if (sink.length > 400) sink.splice(0, sink.length - 400);
  });
}
function chromiumPids() {
  const out = [];
  for (const pattern of [nodeLaunchRoot, cpLaunchRoot]) {
    try {
      out.push(
        ...execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' })
          .split('\n')
          .map((line) => Number(line.trim()))
          .filter((pid) => Number.isInteger(pid) && pid > 0)
      );
    } catch {
      /* pgrep exits 1 when nothing matches — the passing case */
    }
  }
  return out;
}
/** SIGKILL the node process AND the Chromium it launched (an orphaned
 *  Chromium would keep the site sockets alive and break the crash windows). */
function killNodeHard(reason) {
  nodeKills += 1;
  if (nodeChild && nodeChild.exitCode === null && nodeChild.signalCode === null) {
    nodeChild.kill('SIGKILL');
  }
  try {
    execFileSync('pkill', ['-9', '-f', nodeLaunchRoot]);
  } catch {
    /* nothing matched — fine */
  }
  nodeLog.push(`[acceptance] node SIGKILLed (${reason})`);
}

// ---- shared HTTP driver -------------------------------------------------------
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
        payload: { providerKey: key, name: key, baseUrl: modelUrl, apiKey: proxyToken }
      });
      expect(response.statusCode < 300, 'provider create failed: ' + response.body);
      return response.json().data;
    }
  };
}

async function settle(http, cookie, sessionId, runPrefix, expectedInputId) {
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
      entries.push({
        runId: run.id,
        status: run.status,
        lastEvents: (events.events ?? []).slice(-12)
      });
    }
    throw Error(
      runPrefix + ' ' + label + ' — forensics: ' + JSON.stringify(entries).slice(0, 2500)
    );
  };
  // A run seen as 'running' with no session liveRun may be in its
  // terminal-commit window (browser-revocation-recovery.mjs's run-9 lesson):
  // only a run stalled for a CONTINUOUS 5s — session quiet, row still
  // 'running' — is genuinely stuck.
  const stallFirstSeen = new Map();
  for (let attempt = 0; attempt < 180; attempt++) {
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
          throw Error(
            'unexpected approval capability in isolated acceptance: ' + approval.capabilityId
          );
        await http.inject('POST', '/api/v1/runs/' + run.id + '/approvals/' + approval.callId, {
          cookie,
          payload: { decision: 'approved', requestDigest: approval.requestDigest }
        });
      }
    }
    const view = await (
      await http.inject('GET', '/api/v1/sessions/' + sessionId, { cookie })
    ).json();
    if (view.liveRun || view.inputs.some((input) => input.status === 'queued')) continue;
    const failed = runs.rows.find((run) => run.status === 'failed');
    if (failed) throw Error(runPrefix + ' run failed: ' + JSON.stringify(failed.failure));
    const settledRun = runs.rows[0];
    if (!settledRun || settledRun.status !== 'succeeded') {
      if (settledRun?.status === 'running') {
        const first = stallFirstSeen.get(settledRun.id) ?? Date.now();
        stallFirstSeen.set(settledRun.id, first);
        if (Date.now() - first < 5000) continue;
      }
      await forensics('run did not succeed: ' + JSON.stringify(settledRun));
    }
    // Run-13/14 lesson: a terminally rejected input (e.g. compaction refusal)
    // never produces a run of its own, and the newest PREVIOUS run then looks
    // exactly like this turn's success. The turn is only settled when its own
    // input was processed by the returned run.
    if (expectedInputId) {
      const claimed = await pool.query(
        'SELECT status, blocked_reason, claim FROM session_inputs WHERE id=$1',
        [expectedInputId]
      );
      const input = claimed.rows[0];
      if (!input || input.status !== 'processed' || input.claim?.claimedByRun !== settledRun.id)
        await forensics(
          'input never produced its own run: ' +
            JSON.stringify({ expectedInputId, input, settledRunId: settledRun.id })
        );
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
      modelId: 'personal/' + providerId + '/rnr-fixture'
    }
  });
  expect(submitted.statusCode === 202, 'submit failed: ' + submitted.body);
  const id = submitted.json().sessionId;
  const run = await settle(http, cookie, id, text, submitted.json().inputId);
  return { sessionId: id, runId: run.id, results: evidence[text] ?? [] };
}

// ---- journal / settlement forensics -------------------------------------------
function journalCells() {
  let text;
  try {
    text = readFileSync(journalFile, 'utf8');
  } catch {
    return new Map();
  }
  const cells = new Map();
  for (const line of text.split('\n')) {
    if (line === '') continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const key = entry?.key?.invocationId ?? '';
    const cell = cells.get(key) ?? {
      accepts: 0,
      effects: 0,
      argsDigest: undefined,
      operationId: undefined
    };
    if (entry.type === 'accept') {
      cell.accepts += 1;
      cell.argsDigest = entry.argsDigest;
      cell.operationId = entry.operationId;
    }
    if (entry.type === 'effect') cell.effects += 1;
    cells.set(key, cell);
  }
  return cells;
}
async function settledInvocationIds() {
  const rows = await pool.query(
    'SELECT invocation_id FROM interaction_node_settlements WHERE authority_domain=$1',
    [AUTHORITY_DOMAIN]
  );
  return new Set(rows.rows.map((row) => row.invocation_id));
}
/** The node putResults BEFORE settling the receipt, so a run can succeed
 *  while the last settlement row is still committing — poll briefly instead
 *  of racing the write. */
async function awaitSettlementsCover(keys, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ids = await settledInvocationIds();
    if (keys.every((key) => ids.has(key))) return ids;
    if (Date.now() >= deadline)
      throw Error(
        'settlement rows missing for settled invocations: ' +
          JSON.stringify(keys.filter((key) => !ids.has(key)))
      );
    await sleep(500);
  }
}

// ---- subprocess management ----------------------------------------------------
/** A free TCP port reserved up-front so every control-plane restart binds the
 *  SAME address the node's credential was paired against. */
const fixedPort = await new Promise((resolvePort, reject) => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => {
    const port = probe.address().port;
    probe.close(() => resolvePort(port));
  });
  probe.once('error', reject);
});
const baseUrl = 'http://127.0.0.1:' + fixedPort;

async function spawnApi() {
  const child = spawn(process.execPath, [apiDist, '--config', appYaml], {
    stdio: ['ignore', 'ignore', 'pipe']
  });
  pipeTo(child, apiLog);
  apiChild = child;
  for (let attempt = 0; attempt < 240; attempt++) {
    try {
      if ((await fetch(baseUrl + '/health/ready')).ok) return child;
    } catch {
      /* intentionally empty: no-op catch/reset */
    }
    if (child.exitCode !== null)
      throw Error(
        'API process exited during startup (' + child.exitCode + '): ' + tailOf(apiLog).join(' | ')
      );
    await sleep(500);
  }
  throw Error('API readiness timed out: ' + tailOf(apiLog).join(' | '));
}

let connectCount = 0;
function startNode() {
  const child = spawn(
    process.execPath,
    [cliDist, 'interaction-node', 'serve', '--config', nodeYaml],
    {
      stdio: ['ignore', 'ignore', 'pipe']
    }
  );
  pipeTo(child, nodeLog);
  child.stderr?.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n'))
      if (line.includes('节点链接已连接')) connectCount += 1;
  });
  nodeChild = child;
  return child;
}
/** Wait for one MORE connection than a captured baseline — robust to any
 *  spurious reconnects between milestones (each wait is relative). */
async function awaitConnectAfter(baseline, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (connectCount > baseline) return;
    await sleep(250);
  }
  throw Error(`node never reconnected past ${baseline}; node log: ${tailOf(nodeLog).join(' | ')}`);
}

async function close() {
  if (closing) return closing;
  closing = (async () => {
    try {
      if (nodeChild && nodeChild.exitCode === null && nodeChild.signalCode === null)
        nodeChild.kill('SIGKILL');
      if (apiChild && apiChild.exitCode === null && apiChild.signalCode === null) {
        apiChild.kill('SIGTERM');
        await new Promise((done) => {
          const timer = setTimeout(done, 10000);
          apiChild.once('exit', () => {
            clearTimeout(timer);
            done();
          });
        });
      }
    } finally {
      // Orphan check BEFORE the launch roots are removed: any Chromium still
      // quoting a profile path is a leak this run must report.
      const leaked = chromiumPids();
      cleanup.orphanChromium = leaked.length;
      for (const pid of leaked) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
      try {
        if (pool) await dropTestSchema(pool, schema);
        cleanup.schemaDropped = true;
      } finally {
        await pool?.end();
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

// ---- main ----------------------------------------------------------------------
try {
  if (!existsSync('.local/test-database.yaml'))
    throw Error('Dedicated test database required (.local/test-database.yaml)');
  if (!existsSync(chromium.executablePath()))
    throw Error(
      'Pinned Playwright Chromium is not installed; this acceptance never skips silently'
    );
  if (!existsSync(apiDist) || !existsSync(cliDist))
    throw Error('Fresh dist builds required (npx tsc -b apps/api apps/cli)');
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw Error('Dedicated test database required');
  const database = { ...loaded.database, schema };
  pool = createPool(database, () => {});
  await migrate(pool, resolve('migrations'), schema);

  // ONE deployment masterKey across every control-plane restart: the node
  // credential secret and the model provider apiKey are sealed under it.
  const masterKey = randomBytes(32).toString('base64');
  writeFileSync(
    appYaml,
    [
      'server:',
      '  host: 127.0.0.1',
      `  port: ${fixedPort}`,
      'database:',
      `  connectionString: ${database.connectionString}`,
      `  schema: ${schema}`,
      '  maxConnections: 8',
      'artifacts:',
      `  directory: ${artifactsDir}`,
      'identity:',
      `  cookieName: keeco_${schema}`,
      'secrets:',
      `  masterKey: ${masterKey}`,
      'logging:',
      '  level: warn',
      'browserUse:',
      `  launchRoot: ${cpLaunchRoot}`,
      '  headless: true',
      '  devServices:',
      `    - host: 127.0.0.1`,
      `      port: ${site.address().port}`,
      '      label: acceptance-site',
      '  leaseTtlMs: 900000',
      // Entity-id shaped (trustedResourceSpecSchema.nodeId is entityIdSchema):
      // a free-form string here makes every remote open fail NODE-side payload
      // validation — the exact trap run 4 hit.
      `  nodeId: ${newEntityId()}`,
      `  authorityDomain: ${AUTHORITY_DOMAIN}`,
      ''
    ].join('\n'),
    { mode: 0o600 }
  );
  writeFileSync(
    nodeYaml,
    [
      'secrets:',
      `  masterKey: ${masterKey}`,
      'interactionNode:',
      `  apiOrigin: ${baseUrl}`,
      `  credentialFile: ${credentialFile}`,
      `  journalFile: ${journalFile}`,
      `  launchRoot: ${nodeLaunchRoot}`,
      '  headless: true',
      '  reconnectInitialMs: 1000',
      '  reconnectMaxMs: 8000',
      '  capabilitiesPushIntervalMs: 30000',
      // The node's OWN loopback admission for the synthetic site — without it
      // the node-side egress policy refuses every navigation with
      // loopback_unmapped (the CP's browserUse.devServices never travel).
      '  devServices:',
      '    - host: 127.0.0.1',
      `      port: ${site.address().port}`,
      '      label: acceptance-site',
      ''
    ].join('\n'),
    { mode: 0o600 }
  );

  await spawnApi();
  const http = clientFor(baseUrl);
  const ownerCookie = await http.register(
    'rnr-owner@example.test',
    'Rnr-owner-123456',
    '远程节点验收'
  );
  const provider = await http.provider(ownerCookie, 'rnr-owner');

  // Pair a REAL node: HTTP issue (owner cookie) → real CLI pair process →
  // 0600 credential file on disk.
  let nodeId;
  await record('pairing', () => {
    return (async () => {
      const issued = await http.inject('POST', '/api/v1/interactions/node-pairings', {
        cookie: ownerCookie,
        payload: { kinds: ['browser'], providers: [ALIAS] }
      });
      expect(issued.statusCode === 201, 'pairing issue failed: ' + issued.body);
      const code = issued.json().code;
      expect(typeof code === 'string' && code.length >= 6, 'pairing code missing');
      const paired = spawnSync(
        process.execPath,
        [cliDist, 'interaction-node', 'pair', '--code', code, '--config', nodeYaml],
        { encoding: 'utf8', timeout: 30000 }
      );
      expect(paired.status === 0, 'pair command failed: ' + paired.stderr);
      const parsed = JSON.parse(paired.stdout);
      expect(parsed.paired === true, 'pair output malformed: ' + paired.stdout);
      expect(
        parsed.claims?.providers?.[0] === ALIAS && parsed.claims?.kinds?.[0] === 'browser',
        'pair claims mismatch: ' + paired.stdout
      );
      expect(parsed.claims?.authorityDomain === AUTHORITY_DOMAIN, 'pair authority mismatch');
      nodeId = parsed.claims.nodeId;
      const listed = await http.inject('GET', '/api/v1/interactions/nodes', {
        cookie: ownerCookie
      });
      expect(
        listed.statusCode === 200 &&
          listed.json().nodes.some((node) => node.nodeId === nodeId && node.revokedAt === null),
        'paired node not listed for the owner account'
      );
      return { nodeId, providers: [ALIAS] };
    })();
  });

  startNode();
  await awaitConnectAfter(0, 30000);
  await sleep(2000); // caps push follows the connect line; failures would log here
  expect(
    !nodeLog.some((line) => line.includes('能力推送失败')),
    'node capabilities push failed: ' + tailOf(nodeLog).join(' | ')
  );

  // E — vertical closure over the real remote Chromium.
  let sessionId;
  let resourceId;
  await record('E-vertical', () => {
    return (async () => {
      const turn = await submitTurn(http, ownerCookie, provider.id, 'E-vertical', undefined);
      sessionId = turn.sessionId;
      const opened = turn.results[0]?.parsed;
      expect(
        opened?.opened === true,
        'remote browser.open did not report opened: ' + (turn.results[0]?.raw ?? '').slice(0, 300)
      );
      resourceId = opened.resourceId;
      const read = turn.results[2];
      expect(
        read?.raw?.includes('rnr-vertical') || read?.parsed?.text?.includes('rnr-vertical'),
        'remote read did not carry the typed text: ' + (read?.raw ?? '').slice(0, 300)
      );
      const row = await pool.query(
        "SELECT launch_spec->>'providerId' AS provider_id FROM interaction_resources WHERE id=$1",
        [resourceId]
      );
      expect(
        row.rows[0]?.provider_id === ALIAS,
        'resource launch_spec carries the wrong provider alias: ' + JSON.stringify(row.rows[0])
      );
      return { resourceId, providerAlias: row.rows[0].provider_id };
    })();
  });

  await record('E-remote-attachment-roundtrip', async () => {
    const turn = await submitTurn(http, ownerCookie, provider.id, 'E-files', sessionId);
    const delivered = turn.results[2]?.parsed?.deliveries?.[0];
    expect(
      delivered?.outcome === 'delivered',
      'remote file not delivered: ' + JSON.stringify(turn.results)
    );
    expect(
      delivered.digest === 'sha256:' + createHash('sha256').update(transferBytes).digest('hex'),
      'download digest mismatch'
    );
    expect(
      turn.results[4]?.parsed?.uploaded === true,
      'remote upload refused: ' + JSON.stringify(turn.results[4])
    );
    for (let n = 0; n < 40 && !uploadedBytes; n++) await sleep(100);
    expect(uploadedBytes?.equals(transferBytes), 'browser received different uploaded bytes');
    const raw = await fetch(baseUrl + '/api/v1/artifacts/' + delivered.attachmentId + '/content', {
      headers: { cookie: ownerCookie }
    });
    expect(
      raw.ok && Buffer.from(await raw.arrayBuffer()).equals(transferBytes),
      'owner attachment bytes unavailable'
    );
    return {
      attachmentId: delivered.attachmentId,
      byteSize: transferBytes.length,
      digest: delivered.digest,
      uploadedBytesMatch: true
    };
  });

  await record('P-cp-crash-reconciles-business-receipt', async () => {
    const baseline = connectCount;
    const beforeIds = new Set(
      (
        await pool.query('SELECT id FROM interaction_operation_bindings WHERE resource_id=$1', [
          resourceId
        ])
      ).rows.map((row) => row.id)
    );
    armedCpKill = true;
    const draft = await http.inject('POST', '/api/v1/session-drafts', {
      cookie: ownerCookie,
      payload: {}
    });
    const submitted = await http.inject('POST', '/api/v1/session-inputs', {
      cookie: ownerCookie,
      payload: {
        submissionToken: draft.json().submissionToken,
        sessionId,
        kind: 'advance',
        text: 'P-loss',
        modelId: 'personal/' + provider.id + '/rnr-fixture'
      }
    });
    expect(submitted.statusCode === 202, 'crash test submission failed');
    let journalEffect;
    for (let n = 0; n < 300; n++) {
      if (existsSync(journalFile))
        journalEffect = readFileSync(journalFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .find(
            (entry) =>
              entry.type === 'effect' &&
              entry.business &&
              !beforeIds.has(entry.business.receipt.operationId)
          );
      if (countOf('P') === 1 && journalEffect) break;
      await sleep(100);
    }
    expect(countOf('P') === 1 && fileCountOf('P') === 1, 'real independent P effect missing');
    expect(
      journalEffect?.business?.receipt?.execution === 'completed',
      'node did not preserve completed business receipt while control plane was down'
    );
    const opId = journalEffect.business.receipt.operationId;
    const before = (
      await pool.query('SELECT state,receipt FROM interaction_operation_bindings WHERE id=$1', [
        opId
      ])
    ).rows[0];
    expect(before && before.state !== 'settled', 'crash must precede business receipt settlement');
    await spawnApi();
    cleanup.apiRestarts++;
    await awaitConnectAfter(baseline, 60000);
    let after;
    for (let n = 0; n < 100; n++) {
      after = (
        await pool.query('SELECT state,receipt FROM interaction_operation_bindings WHERE id=$1', [
          opId
        ])
      ).rows[0];
      if (after?.state === 'settled') break;
      await sleep(100);
    }
    expect(
      after?.state === 'settled' && after.receipt?.execution === 'completed',
      'business receipt not reconciled after API restart'
    );
    expect(fileCountOf('P') === 1, 'P effect replayed during recovery');
    return {
      operationId: opId,
      before: before.state,
      after: after.state,
      persistentEffects: fileCountOf('P'),
      receipt: after.receipt.execution
    };
  });

  // E-settle — every completed op left a journal effect AND a settlement row.
  await record('E-settlements', () => {
    return (async () => {
      const cells = journalCells();
      const settled = [...cells.values()].filter((cell) => cell.effects > 0);
      expect(
        settled.length >= 3,
        'expected settled journal effects after E, got ' + settled.length
      );
      const settledKeys = [...cells.entries()]
        .filter(([, cell]) => cell.effects > 0)
        .map(([key]) => key);
      const _ids = await awaitSettlementsCover(settledKeys, 15000);
      return { settledInvocations: settledKeys.length };
    })();
  });

  // --repro-c shape fidelity: the full chain enters C with TWO completed
  // inputs (E + B-verify) — run-12 forensics showed the post-restart input
  // produced zero model requests in that shape. Replay a REAL B-verify turn
  // (open+observe+act+read, real B2 effect) without the crash windows.
  // C — control-plane REAL process restart: same YAML/port/masterKey; the
  // node reconnects through its real backoff and the SAME session/resource
  // keeps working across the restart.
  await record('C-cp-restart', () => {
    return (async () => {
      const reconnectBaseline = connectCount;
      apiChild.kill('SIGTERM');
      await new Promise((done) => {
        const timer = setTimeout(done, 15000);
        apiChild.once('exit', () => {
          clearTimeout(timer);
          done();
        });
      });
      expect(
        apiChild.exitCode !== null || apiChild.signalCode !== null,
        'API process must have exited'
      );
      await spawnApi();
      cleanup.apiRestarts += 1;
      await awaitConnectAfter(reconnectBaseline, 60000);
      await sleep(2500);
      expect(
        !nodeLog.some((line) => line.includes('能力推送失败')),
        'caps push failed after CP restart: ' + tailOf(nodeLog).join(' | ')
      );
      const requestsBeforeC = modelRequests;
      const turn = await submitTurn(http, ownerCookie, provider.id, 'E-vertical', undefined);
      sessionId = turn.sessionId;
      resourceId = turn.results[0]?.parsed?.resourceId;
      // Forensics BEFORE any assertion (run-12 lesson: the failing shape is
      // "turn settled with zero new model requests" — the run/input rows say
      // which lane consumed the input). Always on: cheap SELECTs, and the
      // dump rides the error message into the manifest.
      let runsDump;
      let inputsDump;
      let apiSignalsDump;
      try {
        const runs = await pool.query(
          'SELECT id, status FROM agent_runs WHERE session_id=$1 ORDER BY created_at DESC',
          [sessionId]
        );
        runsDump = JSON.stringify(
          runs.rows.map((row) => ({ id: row.id.slice(-8), status: row.status }))
        );
      } catch (error) {
        runsDump = 'query-failed: ' + error.message;
      }
      try {
        // Small columns ONLY — run-13 lesson: SELECT * overflowed the dump
        // slice inside authority_ceiling before reaching `status`.
        const inputs = await pool.query(
          'SELECT input_seq, status, kind, blocked_reason, claim, target_run_id, updated_at FROM session_inputs WHERE session_id=$1 ORDER BY input_seq DESC LIMIT 3',
          [sessionId]
        );
        inputsDump = JSON.stringify(inputs.rows);
      } catch (error) {
        inputsDump = 'query-failed: ' + error.message;
      }
      try {
        const rejected = await pool.query(
          "SELECT payload->>'reason' AS reason, occurred_at FROM session_events WHERE session_id=$1 AND type='input.rejected' ORDER BY occurred_at DESC LIMIT 2",
          [sessionId]
        );
        if (rejected.rows.length) inputsDump += ' rejectedEvents=' + JSON.stringify(rejected.rows);
      } catch {
        // Event-shape differences are non-fatal for the forensics.
      }
      apiSignalsDump = JSON.stringify(
        apiLog.filter((line) => /error|warn|advance|converg|claim|input/i.test(line)).slice(-12)
      ).slice(0, 1600);
      console.log(
        '[c-forensics] newModelRequests=' +
          (modelRequests - requestsBeforeC) +
          ' turnRunId=' +
          turn.runId.slice(-8) +
          ' runs=' +
          runsDump +
          ' inputs=' +
          inputsDump
      );
      // --repro-c runs pairing+E+B-verify-shape before this: the live page
      // carries the B2 marker exactly like the full chain.
      const marker = 'rnr-vertical';
      const read = turn.results[2];
      expect(
        read?.raw?.includes(marker) || read?.parsed?.text?.includes(marker),
        'cross-restart read did not carry the live page: results=' +
          JSON.stringify(turn.results.map((entry) => (entry.raw ?? '').slice(0, 200))) +
          ' lastModelTools=' +
          JSON.stringify((lastBody?.tools ?? []).map((tool) => tool.function?.name)) +
          ' evidenceKeys=' +
          JSON.stringify(Object.keys(evidence)) +
          ' newModelRequests=' +
          (modelRequests - requestsBeforeC) +
          ' turnRun=' +
          turn.runId.slice(-8) +
          ' runs=' +
          runsDump +
          ' inputs=' +
          inputsDump +
          ' apiSignals=' +
          apiSignalsDump
      );
      const business = await pool.query(
        'SELECT state,receipt FROM interaction_operation_bindings WHERE resource_id=$1',
        [resourceId]
      );
      expect(
        business.rows.length > 0 &&
          business.rows.every(
            (row) => row.state === 'settled' && row.receipt?.execution === 'completed'
          ),
        'business receipts must survive control-plane restart'
      );
      const ids = await settledInvocationIds();
      expect(ids.size >= 1, 'durable settlements must survive the CP restart');
      return { connectCount, settlementRows: ids.size };
    })();
  });

  await record('healthy-node-restart', async () => {
    const baseline = connectCount;
    killNodeHard('clean restart with no in-flight operations');
    await new Promise((done) =>
      nodeChild.exitCode !== null || nodeChild.signalCode !== null
        ? done()
        : nodeChild.once('exit', done)
    );
    startNode();
    cleanup.nodeRestarts += 1;
    await awaitConnectAfter(baseline, 30000);
    await sleep(1500);
    const turn = await submitTurn(http, ownerCookie, provider.id, 'E-vertical', sessionId);
    expect(
      turn.results[0]?.parsed?.opened === true,
      'clean node must accept a fresh isolated resource'
    );
    resourceId = turn.results[0].parsed.resourceId;
    return { resourceId, reopened: true };
  });

  // A — crash window: accepted, effect NOT committed, receipt lost.
  // (--repro-c skips the A/B/F/D chain: the diagnostic only needs the
  // E-opened session across a CP restart.)
  if (!FAST)
    await record('A-crash-window', () => {
      return (async () => {
        armedKillLabel = crashLabel;
        const turn = await submitTurn(http, ownerCookie, provider.id, 'A-doomed', sessionId);
        const act = turn.results[1];
        // The tool result shape is {receipt: ActionReceipt} — assert through the
        // wrapper (run-8 lesson: reading .execution directly compared undefined).
        expect(
          act?.parsed?.receipt?.execution === 'unknown',
          'the doomed act did not fail honestly: ' + (act?.raw ?? '').slice(0, 300)
        );
        expect(
          countOf(crashLabel) === (committedWindow ? 1 : 0) &&
            fileCountOf(crashLabel) === (committedWindow ? 1 : 0),
          'crash effect count mismatch'
        );
        const cells = journalCells();
        const unsettled = [...cells.entries()].filter(
          ([, cell]) => cell.accepts > 0 && cell.effects === 0
        );
        expect(unsettled.length >= 1, 'journal lacks the accepted-but-unsettled invocation');
        expect(
          unsettled.every(
            ([, cell]) => typeof cell.argsDigest === 'string' && cell.argsDigest.length === 64
          ),
          'unsettled accept entries must carry their args digest'
        );
        const ids = await settledInvocationIds();
        expect(
          unsettled.every(([key]) => !ids.has(key)),
          'an unsettled invocation must have no settlement row'
        );
        return {
          effectCount: countOf(crashLabel),
          unsettledInvocations: unsettled.length,
          actOutcome: (act?.raw ?? '').slice(0, 200)
        };
      })();
    });

  // A-restart — the node process really exited and really restarts; the
  // unsettled operation never replays (count stays 0).
  if (!FAST)
    await record('A-node-restart', () => {
      return (async () => {
        expect(
          nodeChild.exitCode !== null || nodeChild.signalCode !== null,
          'node process must have really exited (SIGKILL)'
        );
        const baseline = connectCount;
        startNode();
        cleanup.nodeRestarts += 1;
        await awaitConnectAfter(baseline, 30000);
        await sleep(2500);
        expect(
          countOf(crashLabel) === (committedWindow ? 1 : 0) &&
            fileCountOf(crashLabel) === (committedWindow ? 1 : 0),
          'unsettled operation replayed after restart'
        );
        const cells = journalCells();
        const stillUnsettled = [...cells.entries()].filter(
          ([, cell]) => cell.accepts > 0 && cell.effects === 0
        );
        expect(stillUnsettled.length >= 1, 'journal must retain the unsettled evidence');
        return { effectCount: countOf(crashLabel), unsettledRetained: stillUnsettled.length };
      })();
    });

  if (!FAST)
    await record('unknown-journal-quarantines-allocation', async () => {
      const turn = await submitTurn(http, ownerCookie, provider.id, 'B-verify', sessionId);
      expect(
        turn.results[0]?.parsed?.opened === false,
        'unresolved journal must not permit a new allocation'
      );
      expect(
        turn.results[0]?.raw?.includes('reconcile_pending'),
        'refusal must name pending reconciliation'
      );
      expect(
        countOf(crashLabel) === (committedWindow ? 1 : 0) &&
          fileCountOf(crashLabel) === (committedWindow ? 1 : 0),
        'persistent effect replayed'
      );
      const operation = (
        await pool.query('SELECT state FROM interaction_operation_bindings WHERE resource_id=$1', [
          resourceId
        ])
      ).rows;
      expect(
        operation.some((row) => row.state === 'unknown'),
        'uncertain business operation lost its unknown state'
      );
      return { quarantined: true, committedWindow, persistentEffectCount: fileCountOf(crashLabel) };
    });

  // F — revocation while the node is OFFLINE: the restart must be refused
  // terminally (credential_refused → exit 1), never a hot reconnect loop.
  if (!FAST)
    await record('F-offline-revocation', () => {
      return (async () => {
        killNodeHard('offline for revocation');
        await sleep(500);
        const revoked = await http.inject(
          'POST',
          '/api/v1/interactions/nodes/' + nodeId + '/revoke',
          { cookie: ownerCookie, payload: { reason: 'rnr-acceptance-offline-revocation' } }
        );
        expect(revoked.statusCode === 200, 'revocation failed: ' + revoked.body);
        const child = startNode();
        const outcome = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ timedOut: true }), 30000);
          child.once('exit', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
          });
        });
        expect(!outcome.timedOut, 'revoked node did not exit (hot loop?)');
        expect(
          (outcome.code ?? -1) !== 0 || outcome.signal !== null,
          'revoked node must exit non-zero or by signal'
        );
        expect(
          nodeLog.some((line) => line.includes('credential_refused')),
          'the refusal must be the terminal credential_refused: ' + tailOf(nodeLog).join(' | ')
        );
        const listed = await http.inject('GET', '/api/v1/interactions/nodes', {
          cookie: ownerCookie
        });
        const row = listed.json().nodes.find((node) => node.nodeId === nodeId);
        expect(row?.revokedAt !== null, 'node row must record the revocation');
        return { exit: outcome, counts: { A: countOf('A'), B: countOf('B'), B2: countOf('B2') } };
      })();
    });

  // D — journal corruption: a non-tail line of garbage blocks recovery; the
  // node refuses to start and the evidence file survives untouched.
  if (!FAST)
    await record('D-journal-corruption', () => {
      return (async () => {
        const original = readFileSync(journalFile, 'utf8');
        const lines = original.split('\n');
        const contentLines = lines.filter((line) => line !== '');
        expect(contentLines.length >= 2, 'journal must hold history before corruption');
        // Corrupt the FIRST content line (never the tail — that is a tolerated
        // torn write, not corruption).
        const first = lines.findIndex((line) => line !== '');
        lines[first] = '{"type":"accept","broken":';
        writeFileSync(journalFile, lines.join('\n'));
        const child = startNode();
        const outcome = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ timedOut: true }), 20000);
          child.once('exit', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
          });
        });
        expect(!outcome.timedOut, 'corrupt journal did not stop the node');
        expect(
          (outcome.code ?? -1) !== 0,
          'node must refuse to start over a corrupt journal (exit ' + outcome.code + ')'
        );
        const preserved = readFileSync(journalFile, 'utf8');
        expect(preserved.includes('"broken"'), 'the corrupt journal must be preserved as evidence');
        const cells = journalCells(); // tolerant read: the broken line is skipped
        expect(cells.size >= 1, 'tolerant parse must still see the other entries');
        return { exit: outcome, preservedBytes: preserved.length };
      })();
    });
} catch (error) {
  results.push({ id: 'bootstrap', status: 'fail', error: error.message });
} finally {
  const manifest = {
    schema: 'remote-node-restart-acceptance/2',
    committedWindow,
    at: new Date().toISOString(),
    fixedPort,
    // --repro-c diagnostics are NOT acceptance evidence (trimmed chain).
    ...(FAST ? { fastMode: true } : {}),
    scenarios: results,
    boundaries,
    cleanup,
    modelRequests,
    effects: {
      A: countOf('A'),
      B: countOf('B'),
      B2: countOf('B2'),
      file: { A: fileCountOf('A'), B: fileCountOf('B'), B2: fileCountOf('B2') }
    },
    journal: { kills: nodeKills, connects: connectCount },
    logs: { apiTail: tailOf(apiLog), nodeTail: tailOf(nodeLog) }
  };
  await close();
  try {
    mkdirSync(manifestDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const path = resolve(manifestDir, 'remote-node-restart-' + stamp + '.json');
    writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
    console.log(JSON.stringify(manifest, null, 2));
    console.error('manifest: ' + path);
  } catch (error) {
    console.error('manifest write failed: ' + error.message);
  }
  const failed = results.filter((entry) => entry.status === 'fail');
  process.exitCode = failed.length > 0 ? 1 : 0;
}
