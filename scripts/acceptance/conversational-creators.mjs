import { runOptimizerScenarios } from './optimizer-scenarios.mjs';
import { runResearchScenarios } from './research-scenarios.mjs';
// Current-workspace acceptance. Every mutation uses a temporary TEST database
// schema, attachment directory and cookie. The model below is an explicit
// deterministic protocol fixture by default. --real-model opts into bounded
// shared-provider inference via a read-only source catalog; all writes remain isolated.
import { createServer } from 'node:http';
import { Buffer } from 'node:buffer';
import { setTimeout } from 'node:timers';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SessionService } from '@keeco/session';
import { SecretsBox } from '@keeco/secrets';
import {
  ProviderCredentialResolver,
  TenantScopeModelAccessPolicy,
  createNativeModelCall,
  resolveAuthorizedModel,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { buildApp } from '../../apps/api/dist/app.js';
const autoOptimize = process.argv.includes('--creator-auto-optimize');
const questionContinuation = process.argv.includes('--question-continuation');
const sessionAutoCompaction = process.argv.includes('--session-auto-compaction');
let automaticSummaryCalls = 0;
let automaticSummaryConsumed = false;
if (sessionAutoCompaction) {
  const originalSubmit = SessionService.prototype.submit;
  SessionService.prototype.submit = async function (...args) {
    try {
      return await originalSubmit.apply(this, args);
    } catch (error) {
      console.error('Isolated session submission failure:', error.stack);
      throw error;
    }
  };
}
const questionMarker = 'QUESTION_CONTINUATION_FIXTURE';
const research = process.argv.includes('--research');
const researchBrowser = research && process.argv.includes('--research-browser');
const checkpointFile = '.local/research-isolated-checkpoint.json';
const checkpoint = process.argv.includes('--research-resume')
  ? JSON.parse(readFileSync(checkpointFile, 'utf8'))
  : null;
if (
  checkpoint &&
  (!research ||
    !/^creators_[a-f0-9]+$/.test(checkpoint.schema) ||
    !checkpoint.directory.startsWith(resolve(tmpdir(), 'keeco-creators-')))
)
  throw Error('Invalid isolated research checkpoint');
const researchRequests = checkpoint
  ? JSON.parse(readFileSync('.local/agent-research-requests.json', 'utf8'))
  : [];
if (
  autoOptimize &&
  process.argv.some((arg) =>
    [
      '--browser',
      '--real-model',
      '--optimizers',
      '--optimizer-browser',
      '--cancel-during-test',
      '--split-publication'
    ].includes(arg)
  )
)
  throw Error('--creator-auto-optimize requires its own deterministic cleanup run');
const keep = process.argv.includes('--browser');
const scheduleBrowser = process.argv.includes('--schedule-browser');
const schedules = process.argv.includes('--schedules') || scheduleBrowser;
if (schedules && (keep || autoOptimize || process.argv.includes('--optimizers')))
  throw Error('Schedule acceptance requires its own automatic cleanup lifecycle');
const collaboration = process.argv.includes('--collaboration');
const optimizerBrowser = process.argv.includes('--optimizer-browser');
const optimizers = process.argv.includes('--optimizers') || optimizerBrowser;
if (
  optimizers &&
  process.argv.some((arg) =>
    ['--browser', '--real-model', '--cancel-during-test', '--split-publication'].includes(arg)
  )
)
  throw Error('--optimizers requires the deterministic automatic-cleanup harness');
const splitPublication = process.argv.includes('--split-publication');
const pauseDuringTest = process.argv.includes('--pause-during-test');
const cancelDuringTest = process.argv.includes('--cancel-during-test') || pauseDuringTest;
const resumeAfterCancel = process.argv.includes('--resume-after-cancel');
if (resumeAfterCancel && !cancelDuringTest)
  throw Error('--resume-after-cancel requires --cancel-during-test');
let heldTest = false,
  abortedTest = false;
const realIndex = process.argv.indexOf('--real-model');
const realModel = realIndex < 0 ? undefined : process.argv[realIndex + 1];
if (realIndex >= 0 && (!realModel || realModel.startsWith('--')))
  throw Error('--real-model requires an exact shared model ID');
if (research && (!realModel || schedules || keep || optimizers || autoOptimize))
  throw Error('Research acceptance requires its own --real-model run');
if (realModel && keep) throw Error('Real model acceptance must clean up automatically');
if (cancelDuringTest && (realModel || keep || splitPublication))
  throw Error('Cancellation acceptance runs separately with deterministic upstream');
const sourcePrincipal = { tenantId: 'local', userId: newEntityId() };
let sourcePool, liveCall, sourceWebSearch, realFailure;
const schema = checkpoint?.schema ?? 'creators_' + randomBytes(8).toString('hex');
const directory = checkpoint?.directory ?? mkdtempSync(resolve(tmpdir(), 'keeco-creators-'));
const token = checkpoint?.token ?? randomBytes(32).toString('hex');
let app, pool, closing, catalogId;
let retainedRevision;
let resumedCreation;
const resumeText = '继续测试已恢复的创建草稿并准备发布确认。';
const reviseRetainedText =
  '保留已发布技能，将智能体改为用中文解释计算公式，然后重新测试并准备确认。';
let calls = 0;
let scheduleAgentId,
  scheduleStep = 0;
const model = createServer((request, response) => {
  void respond(request, response).catch((error) => {
    console.error('Model proxy error:', error.message || error.name);
    if (realModel) realFailure = error.message || error.name;
    if (response.headersSent) response.destroy(error);
    else {
      response.writeHead(502, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: error.message || error.name } }));
    }
  });
});
const skillInput = {
  name: '增长率技能',
  description: '计算本期相对上期增长率',
  instruction: '计算 (本期 - 上期) / 上期，输出百分比；上期为零时说明无法计算。',
  references: [
    { title: '验收口径', content: '增长率使用同一币种的销售额；示例本期为 10，上期为 5。' }
  ],
  examples: [{ input: '本期 10，上期 5', expectation: '100%' }]
};
function findCreation(value, depth = 0) {
  if (depth > 12 || value == null) return null;
  if (typeof value === 'string') {
    try {
      return findCreation(JSON.parse(value), depth + 1);
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object') return null;
  if (value.creation?.id && value.creation.state) return value.creation;
  for (const item of Object.values(value)) {
    const found = findCreation(item, depth + 1);
    if (found) return found;
  }
  return null;
}
async function respond(request, response) {
  if (
    request.headers.authorization !== 'Bearer ' + token ||
    request.url !== '/v1/chat/completions'
  ) {
    response.writeHead(403);
    response.end();
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (++calls > (research ? 180 : optimizers ? 160 : 60))
    throw Error('Fixture request limit exceeded');
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (liveCall) {
    if (
      calls > (research ? 180 : schedules ? 48 : 36) ||
      Buffer.concat(chunks).byteLength > 1_500_000
    )
      throw Error('Real model acceptance budget exceeded');
    console.log(
      JSON.stringify({
        realModel,
        request: calls,
        startedAt: new Date().toISOString(),
        tools: body.tools?.length ?? 0
      })
    );
    const cancellation = new globalThis.AbortController();
    response.once('close', () => {
      if (!response.writableFinished) cancellation.abort();
    });
    const result = await liveCall({
      ...sourcePrincipal,
      modelIdentifier: realModel,
      request: {
        protocol: 'openai.chat',
        operation: 'inference',
        body: { ...body, model: realModel, max_tokens: research ? 8192 : 4096 },
        signal: globalThis.AbortSignal.any([
          cancellation.signal,
          globalThis.AbortSignal.timeout(research ? 180_000 : 120_000)
        ])
      }
    });
    if (research)
      researchRequests.push({
        call: calls,
        messages: body.messages,
        tools: body.tools?.map((tool) => tool.function.name),
        status: result.status
      });
    response.writeHead(result.status, {
      'content-type': result.headers['content-type'] ?? 'application/json'
    });
    for await (const chunk of result.body) response.write(chunk);
    response.end();
    return;
  }
  const tools = body.tools?.map((entry) => entry.function) ?? [];
  const user =
    [...(body.messages ?? [])]
      .reverse()
      .find(
        (entry) =>
          entry.role === 'user' && !String(entry.content).startsWith('Plan progress checkpoint:')
      )?.content ?? '';
  const instructions = (body.messages ?? [])
    .filter((entry) => ['system', 'developer'].includes(entry.role))
    .map((entry) => entry.content)
    .join('\n');
  if (
    cancelDuringTest &&
    !heldTest &&
    /Evaluate the actual output|根据提供的输入和预期评价实际输出/.test(instructions)
  ) {
    heldTest = true;
    await new Promise((done) =>
      response.once('close', () => {
        abortedTest = true;
        done();
      })
    );
    return;
  }
  let content = /Evaluate the actual output|根据提供的输入和预期评价实际输出/.test(instructions)
    ? JSON.stringify({ passed: true, detail: '合成输入的计算结果符合预期：100%。' })
    : '100%';
  if (
    optimizers &&
    /Improve this (Agent|Skill) instruction|仅依据提供的开发样例与已观察到的失败改进/.test(
      instructions
    )
  )
    content = JSON.stringify({
      instruction: 'OPTIMIZED-FIXTURE: 对 OPTIMIZER-FIXTURE 输入输出 OK。其他输入仍计算增长率。',
      hypothesis: '确定性验收替身：证明候选经过执行、判分与采用，不证明真实优化收益。'
    });
  else if (optimizers && String(user).includes('OPTIMIZER-FIXTURE'))
    content = instructions.includes('OPTIMIZED-FIXTURE') ? 'OK' : 'BAD';
  if (autoOptimize && !tools.length) {
    if (
      /Improve this (Agent|Skill) instruction|仅依据提供的开发样例与已观察到的失败改进/.test(
        instructions
      )
    ) {
      content = JSON.stringify({
        instruction: 'CREATOR-REPAIRED: 计算增长率，保留用途、边界与引用材料。',
        hypothesis: '确定性验收修复，不代表真实质量提升。'
      });
    } else if (/Evaluate the actual output|根据提供的输入和预期评价实际输出/.test(instructions)) {
      content = JSON.stringify({
        passed: JSON.parse(String(user)).actualOutput === '100%',
        detail: 'fixture verdict'
      });
    } else {
      const ownInstructions = instructions.split('## 引用材料')[0];
      // Agent also includes a repaired Skill: require the Agent own instruction to be repaired.
      content = ownInstructions.startsWith('CREATOR-REPAIRED') ? '100%' : 'BROKEN';
    }
  }
  let toolCall;
  if (sessionAutoCompaction && instructions.includes('你是会话历史压缩器')) {
    automaticSummaryCalls++;
    content = '自动压缩验收摘要：原始目标是保留草稿 artifact-context-fixture，尚未发布。';
  } else if (
    sessionAutoCompaction &&
    tools.length &&
    JSON.stringify(body.messages).includes('自动压缩验收摘要')
  ) {
    automaticSummaryConsumed = true;
  }
  const revising = Boolean(retainedRevision && String(user).includes(reviseRetainedText));
  const resuming = Boolean(resumedCreation && String(user).includes(resumeText));
  const prefix =
    revising || resuming || String(user).includes('/agent-creator')
      ? 'agent-creator'
      : String(user).includes('/skill-creator')
        ? 'skill-creator'
        : null;
  if (
    questionContinuation &&
    user === questionMarker &&
    tools.length &&
    !(body.messages ?? []).some((entry) => entry.role === 'tool')
  ) {
    const tool = tools.find((entry) => entry.description?.startsWith('Ask a durable question'));
    if (!tool) throw Error('Question tool unavailable');
    toolCall = {
      index: 0,
      id: 'fixture-call-' + calls,
      type: 'function',
      function: {
        name: tool.name,
        arguments: JSON.stringify({ question: '是否继续隔离验收？', options: ['继续'] })
      }
    };
  } else if (
    scheduleAgentId &&
    String(user).includes('请创建定时验收任务') &&
    tools.some((entry) => entry.name === 'tools_load') &&
    !tools.some((entry) => entry.description?.startsWith('默认用简体中文沟通'))
  ) {
    toolCall = {
      index: 0,
      id: 'fixture-discover-' + calls,
      type: 'function',
      function: {
        name: 'tools_load',
        arguments: JSON.stringify({
          names: ['automation.catalog', 'automation.list', 'automation.create', 'agent.finish']
        })
      }
    };
  } else if (scheduleAgentId && String(user).includes('请创建定时验收任务') && tools.length) {
    const step = scheduleStep++;
    const descriptions = [
      '创建定时任务前，读取已授权安装的智能体',
      '读取当前用户已保存的定时任务',
      '默认用简体中文沟通',
      'Finalize this request'
    ];
    const tool = tools.find((entry) => entry.description?.startsWith(descriptions[step]));
    if (!tool || step > 3) throw Error('Unexpected Automation Creator sequence');
    const args =
      step < 2
        ? {}
        : step === 2
          ? {
              task: {
                name: '图式 Agent 定时验收',
                agentId: scheduleAgentId,
                prompt: '本期销售额 10，上期 5，请计算增长率。',
                schedule: {
                  kind: 'once',
                  runAt: new Date(Date.now() + 5000).toISOString(),
                  timezone: 'Asia/Shanghai'
                }
              }
            }
          : { status: 'completed', summary: '定时任务已经保存，可在运行记录查看真实执行结果。' };
    toolCall = {
      index: 0,
      id: 'fixture-call-' + calls,
      type: 'function',
      function: { name: tool.name, arguments: JSON.stringify(args) }
    };
  } else if (prefix && tools.length) {
    const discoveryIds = new Set(
      (body.messages ?? []).flatMap((entry) =>
        (entry.tool_calls ?? [])
          .filter((call) => call.function?.name === 'tools_load')
          .map((call) => call.id)
      )
    );
    const receipts = (body.messages ?? []).filter(
      (entry) => entry.role === 'tool' && !discoveryIds.has(entry.tool_call_id)
    );
    const job = [...receipts]
      .reverse()
      .map((entry) => findCreation(entry.content))
      .find(Boolean);
    let description, args;
    if (resuming && (!job || job.version <= resumedCreation.version)) {
      description = '通过已授权运行环境执行冻结的草稿样例';
      args = { jobId: resumedCreation.id, expectedVersion: resumedCreation.version };
    } else if (
      revising &&
      (!job || job.id !== retainedRevision.id || job.version <= retainedRevision.version)
    ) {
      description = '按命令输入结构修订已有私有草稿';
      args = {
        jobId: retainedRevision.id,
        expectedVersion: retainedRevision.version,
        input: retainedRevision.input
      };
    } else if (!receipts.length) {
      description = `读取 /${prefix} 已授权的创建资源与操作指令`;
      args = {};
    } else if (!job) {
      description = `通过 /${prefix} 创建私有草稿`;
      args = {
        requestKey: prefix + '-acceptance',
        input:
          prefix === 'skill-creator'
            ? skillInput
            : {
                name: '销售分析智能体',
                description: '计算销售增长率',
                instruction: '使用增长率技能回答用户的销售问题。',
                modelId: catalogId,
                newSkills: [{ ...skillInput, key: 'growth' }],
                examples: skillInput.examples
              }
      };
    } else if (collaboration && job.state === 'draft' && !job.requirements) {
      description = '保存本会话简短的任务需求';
      args = {
        jobId: job.id,
        expectedVersion: job.version,
        requirements: {
          summary: '根据用户给定的销售数据计算增长率',
          constraints: ['不联网，不补造数据'],
          openQuestions: [],
          declined: ['用户已说明无需追问报告格式'],
          assumptions: ['输出简短中文结论']
        }
      };
    } else if (job.state === 'draft') {
      description = '通过已授权运行环境执行冻结的草稿样例';
      args = { jobId: job.id, expectedVersion: job.version };
    } else if (job.state === 'tested') {
      description = '准备可供用户审阅的个人库发布';
      args = { jobId: job.id, expectedVersion: job.version };
    } else if (job.state === 'awaiting_confirmation') {
      description = 'Finalize this request';
      args = { status: 'completed', summary: '草稿和测试已经完成，请在当前对话确认发布到个人库。' };
    } else if (job.state === 'cancelled') {
      description = 'Finalize this request';
      args = { status: 'completed', summary: '创建已停止，草稿保留，未发布任何内容。' };
    } else throw Error('Unexpected creation state: ' + JSON.stringify(job));
    let tool = tools.find(
      (entry) =>
        entry.description?.startsWith(description) &&
        (description.startsWith('Finalize') ||
          description.startsWith('读取') ||
          description.startsWith('通过 /') ||
          entry.name.includes(prefix.replaceAll('-', '_')))
    );
    if (!tool && tools.some((entry) => entry.name === 'tools_load')) {
      tool = tools.find((entry) => entry.name === 'tools_load');
      args = description.startsWith('Finalize')
        ? { names: ['agent.finish'] }
        : { query: prefix.replaceAll('-', '_'), limit: 20 };
    }
    if (!tool)
      throw Error(
        'Tool missing: ' + description + '; names=' + tools.map((entry) => entry.name).join(',')
      );
    toolCall = {
      index: 0,
      id: 'fixture-call-' + calls,
      type: 'function',
      function: { name: tool.name, arguments: JSON.stringify(args) }
    };
  } else if (tools.length) {
    const finish = tools.find((entry) => entry.description?.startsWith('Finalize this request'));
    if (!finish && tools.some((entry) => entry.name === 'tools_load'))
      toolCall = {
        index: 0,
        id: 'fixture-discover-' + calls,
        type: 'function',
        function: {
          name: 'tools_load',
          arguments: JSON.stringify({ names: ['agent.finish'] })
        }
      };
    if (finish)
      toolCall = {
        index: 0,
        id: 'fixture-call-' + calls,
        type: 'function',
        function: {
          name: finish.name,
          arguments: JSON.stringify({ status: 'completed', summary: content })
        }
      };
  }
  const planTool = tools.find((entry) => entry.name === 'agent_plan');
  const progress =
    planTool && toolCall && !['tools_load', 'session_question'].includes(toolCall.function.name)
      ? [
          {
            index: 0,
            id: 'fixture-plan-' + calls,
            type: 'function',
            function: {
              name: planTool.name,
              arguments: JSON.stringify({
                steps: [
                  {
                    text: '完成并验证当前请求',
                    status: toolCall.function.name === 'agent_finish' ? 'completed' : 'in_progress'
                  }
                ]
              })
            }
          }
        ]
      : [];
  const message = toolCall
    ? { role: 'assistant', tool_calls: [...progress, { ...toolCall, index: progress.length }] }
    : { role: 'assistant', content };
  const reason = toolCall ? 'tool_calls' : 'stop';
  const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };
  if (body.stream) {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [delta, finish, metering] of [
      [message, null, undefined],
      [{}, reason, usage]
    ])
      response.write(
        'data: ' +
          JSON.stringify({
            id: 'fixture-completion',
            model: 'creator-fixture',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(metering ? { usage: metering } : {})
          }) +
          '\n\n'
      );
    response.end('data: [DONE]\n\n');
  } else {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'fixture-completion',
        model: 'creator-fixture',
        choices: [{ index: 0, message, finish_reason: reason }],
        usage
      })
    );
  }
}
async function close(preserve = false) {
  if (closing) return closing;
  closing = (async () => {
    try {
      await app?.close();
    } finally {
      try {
        if (pool && !preserve) await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
      } finally {
        await pool?.end();
        if (sourcePool) {
          await sourcePool.query('ROLLBACK');
          await sourcePool.end();
        }
        model.closeAllConnections();
        if (model.listening) await new Promise((done) => model.close(done));
        if (!preserve) {
          rmSync(directory, { recursive: true, force: true });
          if (research) rmSync(checkpointFile, { force: true });
        }
        console.log(
          JSON.stringify({
            cleaned: !preserve,
            checkpoint: preserve ? checkpointFile : undefined,
            schema,
            modelRequests: calls
          })
        );
      }
    }
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
try {
  if (realModel) {
    const source = await loadConfig('config/local.yaml');
    sourceWebSearch = source.websearch;
    if (!source.database || !source.secrets) throw Error('Configured model catalog required');
    sourcePool = createPool({ ...source.database, maxConnections: 1 }, () => {});
    await sourcePool.query('BEGIN READ ONLY');
    const store = new SqlModelCatalogStore(postgresEngine(sourcePool, { detached: true }), {
      preferences: { owner: 'account' }
    });
    const policy = new TenantScopeModelAccessPolicy(store);
    const binding = await resolveAuthorizedModel(
      store,
      policy,
      sourcePrincipal,
      realModel,
      'openai.chat'
    );
    if (
      binding.model.ownerUserId !== null ||
      binding.provider.ownerUserId !== null ||
      binding.provider.spendLimitMicros !== null
    )
      throw Error('Only authorized uncapped shared models are supported by this acceptance');
    liveCall = createNativeModelCall({
      store,
      policy,
      credentials: new ProviderCredentialResolver(new SecretsBox(source.secrets))
    });
  }
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw Error('Dedicated test database required');
  // Creator jobs and candidate evidence each retain an advisory-lock connection
  // while inference runs. Leave capacity for execution, governance and UI reads.
  const database = { ...loaded.database, ...(research ? { maxConnections: 10 } : {}), schema };
  pool = createPool(database, () => {});
  await migrate(pool, resolve('migrations'), schema);
  await new Promise((done) => model.listen(checkpoint?.proxyPort ?? 0, '127.0.0.1', done));
  const config = configSchema.parse({
    ...(checkpoint?.config ?? {
      database,
      server: { host: '127.0.0.1', port: 4323 },
      artifacts: { directory },
      identity: { cookieName: 'keeco_' + schema },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      secrets: { masterKey: randomBytes(32).toString('base64') },
      logging: { level: schedules || research ? 'error' : 'silent' }
    }),
    ...(research ? { websearch: sourceWebSearch, database } : {})
  });
  app = (
    await buildApp(
      config,
      optimizers || autoOptimize
        ? {
            contextBudget: {
              counter: {
                execution: 'local',
                async count() {
                  return {
                    precision: 'bounded',
                    method: 'deterministic-fixture',
                    version: '1',
                    scope: 'provider-input',
                    lowerBound: 20,
                    upperBound: 20
                  };
                }
              }
            }
          }
        : {}
    )
  ).app;
  const email = 'creator@example.test',
    password = 'Creator-isolated-123';
  const registered = await app.inject({
    method: 'POST',
    url: checkpoint ? '/api/v1/auth/login' : '/api/v1/auth/register',
    payload: checkpoint ? { email, password } : { email, password, displayName: '会话创建验收' }
  });
  if (registered.statusCode !== (checkpoint ? 200 : 201))
    throw Error('Registration failed: ' + registered.body);
  const raw = registered.headers['set-cookie'];
  const cookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0];
  let activeContextId;
  const request = async (method, url, payload) => {
    if (realFailure) throw Error(`Real provider acceptance failed: ${realFailure}`);
    const response = await app.inject({
      method,
      url,
      headers: { cookie, ...(activeContextId ? { 'x-keeco-context': activeContextId } : {}) },
      ...(payload === undefined ? {} : { payload })
    });
    if (response.statusCode >= 300) {
      if (url.endsWith('/human-decision')) {
        const sessionId = url.split('/')[4];
        const jobs = await pool.query(
          "SELECT id,body->>'state' AS state FROM session_creations WHERE session_id=$1",
          [sessionId]
        );
        const questions = await pool.query(
          'SELECT question_id,status FROM session_questions WHERE session_id=$1',
          [sessionId]
        );
        console.error(
          JSON.stringify({
            confirmationDiagnostics: { jobs: jobs.rows, questions: questions.rows }
          })
        );
      }
      throw Error(url + ': ' + response.body);
    }
    return response.json();
  };
  let peerCookie;
  const privateChecks = !keep && !realModel;
  if (privateChecks) {
    const owner = await request('GET', '/api/v1/me');
    // Personal catalogs are owner-authorized. Organization catalog reads retain
    // their directory roles; role-free command access has its own isolated test.
    if (!process.argv.includes('--organization')) {
      await pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [owner.id]);
      await pool.query("UPDATE identity_users SET roles='[]'::jsonb WHERE id=$1", [owner.id]);
    }
    const peer = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'creator-peer@example.test', password, displayName: '隔离权限验收' }
    });
    if (peer.statusCode !== 201) throw Error('Peer registration failed');
    const rawPeer = peer.headers['set-cookie'];
    peerCookie = (Array.isArray(rawPeer) ? rawPeer[0] : rawPeer).split(';')[0];
  }
  if (process.argv.includes('--organization')) {
    const owner = await request('GET', '/api/v1/me');
    activeContextId = owner.id;
    await pool.query("UPDATE identity_tenants SET kind='organization' WHERE id=$1", [
      owner.tenantId
    ]);
  }
  const peerDenied = async (url, payload) => {
    const response = await app.inject({
      method: payload === undefined ? 'GET' : 'POST',
      url,
      headers: { cookie: peerCookie },
      ...(payload === undefined ? {} : { payload })
    });
    if (![403, 404].includes(response.statusCode))
      throw Error('Private resource was not denied: ' + url + ': ' + response.statusCode);
  };
  const provider = checkpoint
    ? null
    : (
        await request('POST', '/api/v1/model-providers?scope=own', {
          providerKey: 'creator-fixture',
          name: '隔离创建测试',
          baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1',
          apiKey: token
        })
      ).data;
  const catalog = checkpoint
    ? { id: checkpoint.catalogId }
    : (
        await request('POST', '/api/v1/models?scope=own', {
          providerId: provider.id,
          modelId: 'creator-fixture',
          upstreamModelId: 'creator-fixture',
          name: { zh: '隔离创建模型' },
          protocol: 'openai.chat',
          ...(optimizers || autoOptimize ? { contextLength: 131072, maxOutputTokens: 4096 } : {})
        })
      ).data;
  catalogId = catalog.id;
  if (!checkpoint && (optimizers || autoOptimize)) {
    const update = (patch) =>
      request('POST', `/api/v1/models/update?scope=own&id=${catalogId}`, patch);
    const clearedOutput = (await update({ maxOutputTokens: null })).data;
    if (clearedOutput.maxOutputTokens !== null || clearedOutput.contextLength !== 131072)
      throw Error('Explicit output capacity clearing failed');
    const clearedContext = (await update({ contextLength: null })).data;
    if (clearedContext.contextLength !== null || clearedContext.maxOutputTokens !== null)
      throw Error('Explicit context capacity clearing failed');
    const restored = (await update({ contextLength: 131072, maxOutputTokens: 4096 })).data;
    if (restored.contextLength !== 131072 || restored.maxOutputTokens !== 4096)
      throw Error('Capacity restore failed');
    console.log('Nullable model capacity API regression passed');
  }
  if (research)
    writeFileSync(
      checkpointFile,
      JSON.stringify({
        schema,
        directory,
        token,
        catalogId,
        proxyPort: model.address().port,
        config
      }),
      { mode: 0o600 }
    );
  const commands = await request('GET', '/api/v1/session-commands');
  if (
    !Object.entries({
      'agent-creator': 'Agent Creator',
      'skill-creator': 'Skill Creator',
      'agent-optimize': 'Agent Optimizer',
      'skill-optimize': 'Skill Optimizer'
    }).every(([name, english]) =>
      commands.commands.some(
        (entry) =>
          entry.id === name &&
          entry.command === `/${name}` &&
          entry.nameEn === english &&
          entry.nameZh === entry.name
      )
    )
  )
    throw Error('Plugin commands unavailable');
  await app.listen({
    host: '127.0.0.1',
    port: keep || optimizerBrowser || scheduleBrowser || researchBrowser ? 4323 : 0
  });
  const submit = async (text, extra = {}) => {
    const draft = await request('POST', '/api/v1/session-drafts', {});
    return request('POST', '/api/v1/session-inputs', {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      text,
      ...(extra.agentId ? {} : { modelId: catalogId }),
      ...extra
    });
  };
  const wait = async (sessionId, requireCreation = false) => {
    for (let attempt = 0; attempt < (realModel ? 1200 : 120); attempt++) {
      await new Promise((done) => setTimeout(done, 500));
      const view = await request('GET', '/api/v1/sessions/' + sessionId);
      const rows = await pool.query('SELECT status, failure FROM agent_runs WHERE session_id=$1', [
        sessionId
      ]);
      if (rows.rows.some((run) => ['failed', 'cancelled'].includes(run.status)))
        throw Error('Run failed: ' + JSON.stringify(rows.rows));
      if (
        !view.liveRun &&
        view.inputs.length &&
        view.inputs.every((input) => input.status === 'processed')
      ) {
        const data = await request('GET', `/api/v1/sessions/${sessionId}/creations`);
        if (!requireCreation || data.creations.some((job) => job.state === 'awaiting_confirmation'))
          return data.creations.at(-1);
        throw Error(
          'Settled without publication proposal: ' +
            JSON.stringify({
              ...data,
              calls: (
                await pool.query(
                  'SELECT c.capability_id,c.result,c.error FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id WHERE r.session_id=$1 ORDER BY c.created_at',
                  [sessionId]
                )
              ).rows
            })
        );
      }
    }
    const calls = await pool.query(
      'SELECT c.capability_id,c.status,c.result,c.approval FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id WHERE r.session_id=$1',
      [sessionId]
    );
    throw Error('Session timed out: ' + JSON.stringify(calls.rows));
  };
  if (research) {
    await runResearchScenarios({
      request,
      submit,
      pool,
      app,
      cookie,
      catalogId,
      model: realModel,
      modelRequests: researchRequests,
      browser: researchBrowser,
      resume: Boolean(checkpoint)
    });
    if (researchBrowser)
      console.log(JSON.stringify({ url: 'http://127.0.0.1:4323', email, password, schema }));
    else await close();
  } else {
    const scenarios = [];
    let automaticContextResult;
    if (sessionAutoCompaction) {
      if (realModel || !autoOptimize)
        throw Error('Automatic context scenario requires the isolated automatic-repair fixture');
      const first = await submit(
        '保留草稿 artifact-context-fixture，尚未发布。\n' + '历史资料。'.repeat(3000)
      );
      await wait(first.sessionId);
      await submit('最近一轮：继续保留原始目标。' + '补充资料。'.repeat(3000), {
        sessionId: first.sessionId
      });
      await wait(first.sessionId);
      const original = await pool.query(
        'SELECT id, content FROM session_inputs WHERE session_id=$1 ORDER BY input_seq',
        [first.sessionId]
      );
      await submit('再次继续，检查自动摘要。', { sessionId: first.sessionId });
      await wait(first.sessionId);
      const events = await pool.query(
        "SELECT actor_type,payload FROM session_events WHERE session_id=$1 AND type='context.compacted'",
        [first.sessionId]
      );
      if (
        !automaticSummaryCalls ||
        !automaticSummaryConsumed ||
        !events.rows.some((row) => row.payload.automatic === true && row.actor_type === 'service')
      )
        throw Error('Automatic session compaction was not persisted and consumed');
      const retained = await pool.query(
        'SELECT id, content FROM session_inputs WHERE id::text=ANY($1::text[]) ORDER BY input_seq',
        [original.rows.map((row) => row.id)]
      );
      if (JSON.stringify(retained.rows) !== JSON.stringify(original.rows))
        throw Error('Automatic compaction modified original inputs');
      automaticContextResult = {
        verified: true,
        calls: automaticSummaryCalls,
        persisted: true,
        consumed: true,
        originalInputsRetained: true
      };
    }
    let questionResult;
    if (questionContinuation) {
      if (realModel) throw Error('Question continuation requires the deterministic fixture');
      const submitted = await submit(questionMarker);
      await wait(submitted.sessionId);
      const base = `/api/v1/sessions/${submitted.sessionId}`;
      const questions = (await request('GET', `${base}/questions`)).questions;
      if (questions.length !== 1) throw Error('Expected one durable question');
      const answer = await request(
        'POST',
        `${base}/questions/${encodeURIComponent(questions[0].questionId)}/answers`,
        {
          answer: '继续',
          followUp: true
        }
      );
      if (!answer.followUpInputId) {
        const events = (
          await pool.query(
            "SELECT type, payload FROM session_events WHERE session_id=$1 AND type='question.follow_up_refused' ORDER BY seq",
            [submitted.sessionId]
          )
        ).rows;
        throw Error('Answer did not submit continuation: ' + JSON.stringify({ answer, events }));
      }
      await wait(submitted.sessionId);
      const runs = (
        await pool.query(
          'SELECT status, input, binding FROM agent_runs WHERE session_id=$1 ORDER BY created_at',
          [submitted.sessionId]
        )
      ).rows;
      if (runs.length !== 2 || runs.some((run) => run.status !== 'succeeded'))
        throw Error('Question continuation did not finish both runs');
      const original = runs[0].binding;
      const continued = runs[1].binding;
      if (
        runs[1].input.principal.source !== 'automation' ||
        JSON.stringify(runs[1].input.principal) !== JSON.stringify(continued.principal) ||
        original.bindingId === continued.bindingId ||
        JSON.stringify(original.model) !== JSON.stringify(continued.model)
      )
        throw Error('Continuation principal or sealed model binding was not retained correctly');
      questionResult = {
        sessionId: submitted.sessionId,
        runStatuses: runs.map((run) => run.status),
        principalResealed: true,
        modelPinned: true
      };
    }
    for (const command of cancelDuringTest
      ? ['agent-creator']
      : realModel
        ? process.argv.includes('--skill-only')
          ? ['skill-creator']
          : schedules
            ? ['agent-creator']
            : ['agent-creator', 'skill-creator']
        : ['skill-creator', 'agent-creator']) {
      const submitted = await submit(
        '/' +
          command +
          ' 创建一个计算销售增长率的' +
          (command === 'agent-creator' ? '智能体，缺少技能请主动创建。' : '技能。') +
          (realModel
            ? '个人使用，直接选择可用模型；请自行确定名称、指令和一条“本期10、上期5，增长率100%”的测试，完成草稿、测试，并在本会话等待我确认发布。'
            : '')
      );
      if (!submitted.sessionId) throw Error('Input not accepted: ' + JSON.stringify(submitted));
      if (cancelDuringTest) {
        let current;
        const base = `/api/v1/sessions/${submitted.sessionId}/creations`;
        for (let attempt = 0; attempt < 300; attempt++) {
          current = (await request('GET', base)).creations.at(-1);
          if (heldTest && current?.state === 'testing') break;
          await new Promise((done) => setTimeout(done, 100));
        }
        if (!heldTest || current?.state !== 'testing')
          throw Error('Did not reach a live candidate test');
        if (pauseDuringTest) {
          const view = await request('GET', `/api/v1/sessions/${submitted.sessionId}`);
          await request('POST', `/api/v1/sessions/${submitted.sessionId}/controls`, {
            action: 'stop',
            controlToken: `creator-pause-${schema}`,
            expectedControlRevision: view.session.controlRevision
          });
          let stopped, session, runs;
          for (let attempt = 0; attempt < 200; attempt++) {
            stopped = (
              await pool.query('SELECT body FROM session_creations WHERE id=$1', [current.id])
            ).rows[0].body;
            session = (
              await pool.query('SELECT dispatch_paused FROM sessions WHERE id=$1', [
                submitted.sessionId
              ])
            ).rows[0];
            runs = (
              await pool.query('SELECT status FROM agent_runs WHERE session_id=$1', [
                submitted.sessionId
              ])
            ).rows;
            if (
              stopped.state === 'test_interrupted' &&
              runs.every((run) => run.status === 'canceled')
            )
              break;
            await new Promise((done) => setTimeout(done, 100));
          }
          if (
            !abortedTest ||
            !session.dispatch_paused ||
            stopped.state !== 'test_interrupted' ||
            !runs.length ||
            !runs.every((run) => run.status === 'canceled') ||
            stopped.activeStep ||
            stopped.artifacts.some((artifact) => artifact.publication) ||
            JSON.stringify(stopped.artifacts.map((artifact) => artifact.draft.entityId)) !==
              JSON.stringify(current.artifacts.map((artifact) => artifact.entityId))
          )
            throw Error('Session pause did not interrupt testing and preserve exact drafts');
          scenarios.push({
            command,
            sessionId: submitted.sessionId,
            jobId: current.id,
            state: stopped.state,
            paused: session.dispatch_paused,
            runStatuses: runs.map((run) => run.status),
            abortedUpstream: abortedTest,
            preservedDrafts: stopped.artifacts.map((artifact) => artifact.draft.entityId),
            publications: 0
          });
          continue;
        }
        const requested = (await request('POST', `${base}/${current.id}/cancel`, { text: '取消' }))
          .creation;
        if (!['cancelling', 'cancelled'].includes(requested.state))
          throw Error('Cancellation fence was not recorded');
        await wait(submitted.sessionId);
        const stopped = (
          await pool.query('SELECT body FROM session_creations WHERE id=$1', [current.id])
        ).rows[0].body;
        const ledger = (
          await pool.query('SELECT evidence FROM session_creation_tests WHERE session_id=$1', [
            submitted.sessionId
          ])
        ).rows;
        if (
          !abortedTest ||
          stopped.state !== 'cancelled' ||
          stopped.activeStep ||
          stopped.artifacts.length !== 2 ||
          stopped.artifacts.some((artifact) => artifact.publication) ||
          stopped.cancellation.source.text !== '取消' ||
          ledger.length !== 1 ||
          ledger[0].evidence
        )
          throw Error('Cancellation did not abort and fence the remaining work');
        scenarios.push({
          command,
          sessionId: submitted.sessionId,
          jobId: current.id,
          state: stopped.state,
          abortedUpstream: abortedTest,
          preservedDrafts: stopped.artifacts.map((artifact) => artifact.draft.entityId),
          startedTests: ledger.length,
          publications: 0
        });
        if (!resumeAfterCancel) continue;
        resumedCreation = (
          await request('POST', `${base}/${current.id}/resume`, {
            expectedVersion: stopped.version,
            text: '继续创建'
          })
        ).creation;
        if (
          resumedCreation.state !== 'draft' ||
          resumedCreation.confirmation ||
          JSON.stringify(resumedCreation.artifacts.map((entry) => entry.entityId)) !==
            JSON.stringify(stopped.artifacts.map((entry) => entry.draft.entityId))
        )
          throw Error('Resumption did not retain exact draft identities');
        const resumed = (
          await pool.query('SELECT body FROM session_creations WHERE id=$1', [current.id])
        ).rows[0].body;
        if (
          resumed.cancellation ||
          resumed.resumptions?.[0]?.source.text !== '继续创建' ||
          resumed.resumptions?.[0]?.cancellation?.source.text !== '取消'
        )
          throw Error('Resumption did not preserve human cancellation audit');
        await submit(resumeText, { sessionId: submitted.sessionId });
      }
      let job = await wait(submitted.sessionId, true);
      if (privateChecks) {
        const path = `/api/v1/sessions/${submitted.sessionId}/creations`;
        await peerDenied(path);
        await peerDenied(`${path}/${job.id}/decision`, {
          confirmationId: job.confirmation.id,
          digest: job.confirmation.digest,
          decision: 'publish'
        });
        for (const artifact of job.artifacts) {
          await peerDenied(
            artifact.kind === 'skill'
              ? `/api/v1/skill/detail?id=${artifact.entityId}`
              : `/api/v1/agents/detail?agentId=${artifact.entityId}`
          );
          await peerDenied(
            artifact.kind === 'skill'
              ? `/api/v1/skill/draft?skillId=${artifact.entityId}`
              : `/api/v1/agents/draft?agentId=${artifact.entityId}`
          );
        }
      }
      if (
        job.artifacts.length !== (command === 'agent-creator' ? 2 : 1) ||
        job.artifacts.some((artifact) => artifact.publication)
      )
        throw Error('Unexpected pre-confirmation artifacts');
      if (keep && command === 'agent-creator') {
        scenarios.push({
          command,
          sessionId: submitted.sessionId,
          jobId: job.id,
          state: job.state
        });
        break;
      }
      if (collaboration) {
        if (!job.requirements?.declined?.length) throw Error('Task requirements were not retained');
        const base = `/api/v1/sessions/${submitted.sessionId}/creations/${job.id}`;
        const originalIds = job.artifacts.map((a) => a.entityId).join(',');
        const decision = command === 'agent-creator' ? 'continue_refining' : 'keep_draft';
        const choice = {
          confirmationId: job.confirmation.id,
          digest: job.confirmation.digest,
          decision
        };
        const paused = (await request('POST', `${base}/decision`, choice)).creation;
        const repeated = (await request('POST', `${base}/decision`, choice)).creation;
        if (
          paused.reviewChoice?.decision !== decision ||
          paused.confirmation ||
          paused.version !== repeated.version ||
          paused.artifacts.some((a) => a.publication)
        )
          throw Error('Human choice must be durable, idempotent and unpublished');
        job = (await request('POST', `${base}/prepare`, { expectedVersion: paused.version }))
          .creation;
        if (
          job.artifacts.map((a) => a.entityId).join(',') !== originalIds ||
          job.confirmation.id === choice.confirmationId
        )
          throw Error('Fresh review must retain identities and replace stale confirmation');
      }
      let separateSkillRevision;
      let revisedAfterSkillPublication = false;
      if (splitPublication && command === 'agent-creator') {
        const base = `/api/v1/sessions/${submitted.sessionId}/creations/${job.id}`;
        const skill = job.artifacts.find((artifact) => artifact.kind === 'skill');
        const selected = (
          await request('POST', `${base}/prepare`, {
            expectedVersion: job.version,
            artifactKeys: [skill.key]
          })
        ).creation;
        if (JSON.stringify(selected.confirmation.artifactKeys) !== JSON.stringify([skill.key]))
          throw Error('Subset review did not select only the Skill');
        const selection = {
          confirmationId: selected.confirmation.id,
          digest: selected.confirmation.digest,
          decision: 'publish'
        };
        const publishedSkill = (await request('POST', `${base}/decision`, selection)).creation;
        if (
          publishedSkill.state !== 'tested' ||
          publishedSkill.artifacts.find((artifact) => artifact.kind === 'agent').publication
        )
          throw Error('Skill-only confirmation published its Agent');
        separateSkillRevision = publishedSkill.artifacts.find(
          (artifact) => artifact.key === skill.key
        ).publication.revisionId;
        const repeated = (await request('POST', `${base}/decision`, selection)).creation;
        if (JSON.stringify(repeated) !== JSON.stringify(publishedSkill))
          throw Error('Subset decision was not idempotent');
        await submit('本期销售额 10，上期 5，请计算增长率。', {
          sessionId: submitted.sessionId,
          skills: [{ skillId: skill.entityId, revisionId: separateSkillRevision }]
        });
        await wait(submitted.sessionId);
        const skillRun = (
          await pool.query(
            'SELECT r.status,r.binding,r.output FROM sessions s JOIN agent_runs r ON r.id=s.main_run_id WHERE s.id=$1',
            [submitted.sessionId]
          )
        ).rows[0];
        if (
          skillRun.status !== 'succeeded' ||
          !/100\s*[%％]/.test(skillRun.output ?? '') ||
          !skillRun.binding.skills?.some((entry) => entry.revisionId === separateSkillRevision)
        )
          throw Error('Separately published Skill was not usable in the same conversation');
        if (!realModel) {
          const original = (
            await pool.query('SELECT body FROM session_creations WHERE id=$1', [job.id])
          ).rows[0].body;
          retainedRevision = {
            id: job.id,
            version: original.version,
            input: {
              ...original.input,
              instruction: '使用增长率技能回答销售问题，并用中文解释计算公式。'
            }
          };
          await submit(reviseRetainedText, { sessionId: submitted.sessionId, skills: [] });
          job = await wait(submitted.sessionId, true);
          const revised = (
            await pool.query('SELECT body FROM session_creations WHERE id=$1', [job.id])
          ).rows[0].body;
          if (
            revised.generation !== original.generation + 1 ||
            revised.artifacts[0].publication.revisionId !== separateSkillRevision ||
            revised.artifacts[1].draft.entityId !== original.artifacts[1].draft.entityId ||
            revised.input.instruction !== retainedRevision.input.instruction
          )
            throw Error(
              'Retained Agent revision did not preserve its identity and published Skill'
            );
          revisedAfterSkillPublication = true;
          retainedRevision = undefined;
        } else
          job = (
            await request('POST', `${base}/prepare`, { expectedVersion: publishedSkill.version })
          ).creation;
        if (
          job.confirmation.artifactKeys.length !== 1 ||
          job.confirmation.artifactKeys[0] === skill.key
        )
          throw Error('Remaining plan repeated the published Skill');
      }
      const decided = await request(
        'POST',
        `/api/v1/sessions/${submitted.sessionId}/creations/${job.id}/human-decision`,
        { confirmationId: job.confirmation.id, digest: job.confirmation.digest, text: '发布吧' }
      );
      if (decided.creation.state !== 'published')
        throw Error('Publication incomplete: ' + JSON.stringify(decided));
      if (
        separateSkillRevision &&
        decided.creation.artifacts.find((artifact) => artifact.kind === 'skill').publication
          .revisionId !== separateSkillRevision
      )
        throw Error('Agent publication changed the separately published Skill');
      const entity = decided.creation.artifacts.at(-1);
      if (revisedAfterSkillPublication) {
        const revision = (
          await pool.query('SELECT canonical_spec FROM agent_revisions WHERE id=$1', [
            entity.publication.revisionId
          ])
        ).rows[0];
        if (
          revision?.canonical_spec?.instructions?.system !==
          '使用增长率技能回答销售问题，并用中文解释计算公式。'
        )
          throw Error('Published Agent did not contain the newly confirmed instruction');
      }
      const usage =
        command === 'agent-creator'
          ? { agentId: entity.entityId }
          : { skills: [{ skillId: entity.entityId, revisionId: entity.publication.revisionId }] };
      const followup = await submit('本期销售额 10，上期 5，请计算增长率。', {
        sessionId: submitted.sessionId,
        ...usage
      });
      if (followup.sessionId !== submitted.sessionId)
        throw Error('Usage left the original conversation');
      await wait(submitted.sessionId);
      const used = (
        await pool.query(
          'SELECT r.id,r.status,r.output,r.binding,r.input FROM sessions s JOIN agent_runs r ON r.id=s.main_run_id WHERE s.id=$1',
          [submitted.sessionId]
        )
      ).rows[0];
      if (!used || used.status !== 'succeeded' || !/100\s*[%％]/.test(used.output ?? ''))
        throw Error('Published artifact did not produce the expected successful answer');
      if (
        command === 'agent-creator'
          ? used.binding?.agent?.agentId !== entity.entityId ||
            used.binding?.agent?.revisionId !== entity.publication.revisionId
          : !used.binding?.skills?.some(
              (skill) =>
                skill.skillId === entity.entityId &&
                skill.revisionId === entity.publication.revisionId
            )
      )
        throw Error('Follow-up did not seal the published artifact revision');
      if (
        !used.input?.sessionContext?.sections?.some(
          (section) =>
            section.role === 'notice' &&
            section.text.includes('"published":true') &&
            section.text.includes(entity.publication.revisionId)
        )
      )
        throw Error('Follow-up did not receive the authoritative publication status');
      if (/尚未发布|状态为等待确认/.test(used.output ?? ''))
        throw Error('Follow-up repeated stale publication status');
      const persisted = await pool.query('SELECT body FROM session_creations WHERE id=$1', [
        job.id
      ]);
      if (autoOptimize) {
        const stored = persisted.rows[0].body;
        if (
          stored.repairs?.length !== stored.artifacts.length ||
          stored.repairs.some((entry) => entry.status !== 'passed')
        )
          throw Error(
            'Creator did not automatically repair each failed artifact: ' +
              JSON.stringify(stored.repairs)
          );
        for (const repair of stored.repairs) {
          if (
            !repair.pin.code?.artifacts?.length ||
            repair.baseline.passed ||
            !repair.evidence?.passed
          )
            throw Error('Repair lacks pinned strategy and before/after execution evidence');
        }
        if (
          !stored.artifacts.every((entry) => entry.content.instruction.includes('CREATOR-REPAIRED'))
        )
          throw Error('Repaired content was not persisted');
      }
      const decisions = persisted.rows[0].body.publicationDecisions ?? [];
      if (
        decisions.length !== (separateSkillRevision ? 2 : 1) ||
        decisions.some(
          (decision) => !decision.decision?.actorUserId || !decision.decision?.source?.id
        )
      )
        throw Error('Accepted publication decisions were not retained');
      if (privateChecks) {
        for (const artifact of persisted.rows[0].body.artifacts) {
          await peerDenied(
            artifact.draft.kind === 'skill'
              ? `/api/v1/skill/revisions/detail?id=${artifact.publication.revisionId}`
              : `/api/v1/agents/revisions/detail?revisionId=${artifact.publication.revisionId}`
          );
        }
        const peerSkills = await app.inject({
          url: '/api/v1/skill',
          headers: { cookie: peerCookie }
        });
        const peerAgents = await app.inject({
          url: '/api/v1/agents',
          headers: { cookie: peerCookie }
        });
        if (
          peerSkills.statusCode !== 200 ||
          peerSkills.json().data.length ||
          peerAgents.statusCode !== 200 ||
          peerAgents.json().length
        )
          throw Error('Another personal account could discover Creator resources');
      }
      const origin = persisted.rows[0].body.origin;
      if (!realModel) {
        const skill = persisted.rows[0].body.artifacts.find(
          (entry) => entry.draft.kind === 'skill'
        );
        if (
          !skill?.candidate?.snapshot?.instruction?.includes(JSON.stringify(skillInput.references))
        )
          throw Error('Skill reference snapshot was not frozen in the tested publication');
      }
      if (!origin?.inputId)
        throw Error('Creator task was not accepted from an authoritative Session input');
      const admitted = (
        await pool.query(
          'SELECT authority_ceiling FROM session_inputs WHERE id=$1 AND session_id=$2',
          [origin.inputId, submitted.sessionId]
        )
      ).rows[0];
      const binding = admitted?.authority_ceiling?.commandBinding;
      if (
        binding?.name !== command ||
        JSON.stringify(binding.pins) !== JSON.stringify(persisted.rows[0].body.pins)
      )
        throw Error('Creator version was not sealed at Session admission');
      for (const pin of Object.values(binding.pins)) {
        if (pin.code?.schema !== 'keeco.creator-code/v1' || !pin.code.artifacts?.length)
          throw Error('Creator execution code was not retained at admission');
        if (
          !pin.code.artifacts.some(
            (entry) => entry.name === pin.plugin && entry.version === pin.version
          )
        )
          throw Error('Creator code archive is missing its entry package');
      }
      const evidence = await pool.query(
        'SELECT id,evidence FROM session_creation_tests WHERE session_id=$1',
        [submitted.sessionId]
      );
      if (
        evidence.rows.length !==
          job.artifacts.length +
            (autoOptimize ? job.artifacts.length : 0) +
            (revisedAfterSkillPublication ? 1 : 0) +
            (resumeAfterCancel ? 1 : 0) ||
        evidence.rows.filter((row) => row.evidence?.passed).length !==
          job.artifacts.length + (revisedAfterSkillPublication ? 1 : 0)
      )
        throw Error('No persisted candidate execution evidence');
      scenarios.push({
        command,
        sessionId: submitted.sessionId,
        jobId: job.id,
        commandInputId: origin.inputId,
        ...(separateSkillRevision ? { separateSkillRevision } : {}),
        ...(revisedAfterSkillPublication ? { revisedAfterSkillPublication } : {}),
        ...(autoOptimize
          ? {
              automaticRepairs: persisted.rows[0].body.repairs.map((entry) => ({
                kind: entry.pin.plugin,
                status: entry.status,
                baselinePassed: entry.baseline.passed,
                finalPassed: entry.evidence?.passed
              }))
            }
          : {}),
        artifacts: persisted.rows[0].body.artifacts.map((artifact) => ({
          kind: artifact.draft.kind,
          id: artifact.draft.entityId,
          revisionId: artifact.publication.revisionId
        })),
        testExecutions: evidence.rows.map((row) => row.id),
        usageRunId: used.id,
        usageStatus: used.status,
        usageOutput: used.output,
        usedInSameConversation: true
      });
    }
    let teamBoundary;
    const completed = scenarios.findLast((entry) =>
      schedules
        ? entry.artifacts?.some((artifact) => artifact.kind === 'agent')
        : entry.artifacts?.length
    );
    if (privateChecks && completed && !schedules && !process.argv.includes('--personal-only')) {
      const asPeer = async (url, payload, contextId) => {
        const response = await app.inject({
          method: 'POST',
          url,
          headers: { cookie: peerCookie, ...(contextId ? { 'x-keeco-context': contextId } : {}) },
          payload
        });
        if (response.statusCode >= 300)
          throw Error('Isolated team setup failed: ' + url + ': ' + response.statusCode);
        return response.json();
      };
      const team = await asPeer('/api/v1/team-spaces', { name: 'Creator 权限验收团队' });
      const invitation = await asPeer(`/api/v1/team-spaces/${team.id}/invitations`, {});
      const membership = await request('POST', '/api/v1/team-spaces/invitations/accept', {
        token: invitation.token
      });
      const teamSkill = await asPeer(
        '/api/v1/skill',
        { name: '团队范围技能', instruction: '仅供本团队使用。' },
        team.contextId
      );
      const personalRead = await app.inject({
        url: `/api/v1/skill/detail?id=${teamSkill.id}`,
        headers: { cookie, ...(activeContextId ? { 'x-keeco-context': activeContextId } : {}) }
      });
      if (![403, 404].includes(personalRead.statusCode))
        throw Error('Personal context bypassed team resource scope');
      const teamCommands = await app.inject({
        url: '/api/v1/session-commands',
        headers: { cookie, 'x-keeco-context': membership.contextId }
      });
      if (teamCommands.statusCode !== 200 || teamCommands.json().commands.length !== 4)
        throw Error('Session authoring commands are unavailable in a team context');
      for (const entry of completed.artifacts) {
        await request(
          'GET',
          entry.kind === 'skill'
            ? `/api/v1/skill/detail?id=${entry.id}`
            : `/api/v1/agents/detail?agentId=${entry.id}`
        );
      }
      await request('POST', '/api/v1/account/contexts/leave', { contextId: membership.contextId });
      const departedRead = await app.inject({
        url: `/api/v1/skill/detail?id=${teamSkill.id}`,
        headers: { cookie, 'x-keeco-context': membership.contextId }
      });
      if (departedRead.statusCode !== 403) throw Error('Departed membership retained team access');
      const ownAgent = completed.artifacts.find((entry) => entry.kind === 'agent');
      const ownSkill = completed.artifacts.find((entry) => entry.kind === 'skill');
      await submit('本期销售额 10，上期 5，请计算增长率。', {
        sessionId: completed.sessionId,
        ...(ownAgent
          ? { agentId: ownAgent.id }
          : { skills: [{ skillId: ownSkill.id, revisionId: ownSkill.revisionId }] })
      });
      await wait(completed.sessionId);
      const afterLeave = (
        await pool.query(
          'SELECT r.status,r.output FROM sessions s JOIN agent_runs r ON r.id=s.main_run_id WHERE s.id=$1',
          [completed.sessionId]
        )
      ).rows[0];
      if (afterLeave.status !== 'succeeded' || !/100\s*[%％]/.test(afterLeave.output ?? ''))
        throw Error('Personal Creator publication was unusable after leaving a team');
      teamBoundary = {
        teamCommandsAvailable: true,
        personalCannotReadTeamSkill: true,
        departedMembershipRejected: true,
        personalUseAfterLeave: true
      };
    }
    const optimizationResults = optimizers
      ? await runOptimizerScenarios({
          request,
          submit,
          wait,
          scenarios,
          pool,
          peerDenied,
          pauseReview: optimizerBrowser
        })
      : undefined;
    let scheduleResult;
    if (schedules) {
      const agent = completed?.artifacts.find((entry) => entry.kind === 'agent');
      if (!agent) throw Error('Published graph Agent missing');
      const launched = await request(
        'POST',
        '/api/self/v1/agent-center/agents/launch?id=' + agent.id,
        {}
      );
      const opened = await request('POST', '/api/v1/agent-executions/conversation', {
        runtimeSessionId: launched.context.runtimeSessionId
      });
      const nativeInput = {
        runtimeSessionId: launched.context.runtimeSessionId,
        triggerId: launched.context.triggerId,
        kind: launched.context.triggerKind,
        requestKey: 'graph-session-entry',
        payload: { question: '本期销售额 10，上期 5，请计算增长率。' }
      };
      const firstNative = await request('POST', '/api/v1/agent-executions', nativeInput);
      const replayNative = await request('POST', '/api/v1/agent-executions', nativeInput);
      if (firstNative.id !== replayNative.id)
        throw Error('Installed graph entry duplicated execution');
      await wait(opened.sessionId);
      const graphInputs = await pool.query('SELECT id FROM session_inputs WHERE session_id=$1', [
        opened.sessionId
      ]);
      if (graphInputs.rowCount !== 1)
        throw Error('Installed graph entry did not use one Session input');
      const graphResult = await request(
        'GET',
        `/api/v1/agent-executions/result?executionID=${firstNative.id}`
      );
      if (!JSON.stringify(graphResult).includes('100%'))
        throw Error('Installed graph Session result missing');
      scheduleAgentId = agent.id;
      const submitted = await submit(
        realModel
          ? `请创建名为“图式 Agent 定时验收”的定时任务。使用我刚创建并发布的智能体（ID ${agent.id}，请从目录核对），在 ${new Date(Date.now() + 120_000).toISOString()} 运行一次；计算本期10、上期5的增长率，时区为 Asia/Shanghai，结果保存在产品内，不发送通知。请直接提出审批。`
          : '请创建定时验收任务：使用销售分析智能体，在五秒后运行一次；计算本期10、上期5的增长率，时区为 Asia/Shanghai，结果保存在产品内，不发送通知。'
      );
      let approved = false;
      for (let attempt = 0; attempt < (realModel ? 1200 : 60) && !approved; attempt++) {
        await new Promise((done) => setTimeout(done, 250));
        const pending = (
          await pool.query(
            "SELECT c.id,c.run_id,c.capability_id,c.approval FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id WHERE r.session_id=$1 AND c.approval->>'status'='pending'",
            [submitted.sessionId]
          )
        ).rows;
        for (const call of pending) {
          if (call.capability_id !== 'automation.create')
            throw Error('Unexpected schedule approval');
          if ((await request('GET', '/api/v1/automation-tasks')).data.length)
            throw Error('Task saved before approval');
          await request('POST', `/api/v1/runs/${call.run_id}/approvals/${call.id}`, {
            requestDigest: call.approval.requestDigest,
            decision: 'approved'
          });
          approved = true;
        }
      }
      if (!approved) throw Error('Automation Creator did not reach human approval');
      await wait(submitted.sessionId);
      const task = (await request('GET', '/api/v1/automation-tasks')).data.find(
        (entry) => entry.name === '图式 Agent 定时验收'
      );
      if (!task?.enabled || !task.nextDueAt) throw Error('No enabled schedule receipt');
      let occurrence;
      for (let attempt = 0; attempt < (realModel ? 600 : 120); attempt++) {
        await new Promise((done) => setTimeout(done, 500));
        occurrence = (await request('GET', `/api/v1/automation-runs?taskId=${task.id}`)).data[0];
        if (occurrence && ['succeeded', 'failed', 'skipped'].includes(occurrence.status)) break;
      }
      if (occurrence?.status !== 'succeeded') {
        const runs = await pool.query(
          'SELECT r.status,r.failure,r.output FROM agent_runs r WHERE r.idempotency_key=$1',
          [`automation:${occurrence?.id}`]
        );
        throw Error(
          'Scheduled graph execution failed: ' + JSON.stringify({ occurrence, runs: runs.rows })
        );
      }
      const result = await request(
        'GET',
        `/api/runtime/v1/agent-executions/result?executionID=${occurrence.agentExecutionId}`
      );
      if (!JSON.stringify(result).includes('100%')) throw Error('Scheduled graph output missing');
      scheduleResult = {
        installedGraphEntry: {
          sessionId: opened.sessionId,
          executionId: firstNative.id,
          replayVerified: true,
          result: graphResult
        },
        taskId: task.id,
        sessionId: submitted.sessionId,
        approvalVerified: approved,
        nextDueAt: task.nextDueAt,
        occurrence,
        result,
        verified: true,
        model: realModel ?? 'deterministic-protocol-fixture'
      };
    }
    const report = {
      ...(automaticContextResult ? { automaticContext: automaticContextResult } : {}),
      ...(questionResult ? { questionContinuation: questionResult } : {}),
      ...(scheduleResult ? { scheduleResult } : {}),
      ...(optimizationResults ? { optimizationResults } : {}),
      verified: !keep && !optimizerBrowser,
      collaboration,
      ...(keep || scheduleBrowser ? { preparedForBrowser: true } : {}),
      model: realModel ?? 'deterministic-protocol-fixture',
      splitPublication,
      cancelDuringTest,
      pauseDuringTest,
      resumeAfterCancel,
      privateChecks,
      teamBoundaryRequested: !process.argv.includes('--personal-only'),
      ...(teamBoundary ? { teamBoundary } : {}),
      scenarios,
      modelRequests: calls,
      ...(realModel
        ? {
            executionTimings: {
              runs: (
                await pool.query(
                  'SELECT id,session_id,status,created_at,updated_at FROM agent_runs ORDER BY created_at'
                )
              ).rows,
              calls: (
                await pool.query(
                  'SELECT id,run_id,kind,capability_id,status,error,created_at,updated_at FROM agent_calls ORDER BY created_at'
                )
              ).rows,
              events: (
                await pool.query(
                  "SELECT run_id,type,occurred_at,payload FROM agent_run_events WHERE type IN ('run.started','context.executor_entered','run.succeeded') ORDER BY occurred_at"
                )
              ).rows,
              attempts: (
                await pool.query(
                  'SELECT call_id,generation,status,dispatched_at,settled_at FROM agent_attempts ORDER BY dispatched_at'
                )
              ).rows
            }
          }
        : {})
    };
    writeFileSync(
      schedules
        ? realModel
          ? '.local/conversational-schedules-real-model.json'
          : '.local/conversational-schedules-acceptance.json'
        : collaboration
          ? '.local/conversational-authoring-collaboration.json'
          : autoOptimize
            ? '.local/conversational-creators-auto-optimization.json'
            : optimizerBrowser
              ? '.local/conversational-optimizers-browser.json'
              : optimizers
                ? '.local/conversational-optimizers-acceptance.json'
                : realModel
                  ? process.argv.includes('--skill-only')
                    ? '.local/conversational-skill-real-model.json'
                    : '.local/conversational-creators-real-model.json'
                  : keep
                    ? '.local/conversational-creators-browser.json'
                    : pauseDuringTest
                      ? '.local/conversational-creators-pause.json'
                      : cancelDuringTest
                        ? '.local/conversational-creators-cancellation.json'
                        : splitPublication
                          ? '.local/conversational-creators-split-publication.json'
                          : '.local/conversational-creators-acceptance.json',
      JSON.stringify(report, null, 2)
    );
    console.log(JSON.stringify(report));
    if (keep || optimizerBrowser || scheduleBrowser)
      console.log(
        JSON.stringify({
          url: 'http://127.0.0.1:4323/session/' + scenarios.at(-1).sessionId,
          email,
          password,
          schema
        })
      );
    else await close();
  }
} catch (error) {
  console.error(error);
  await close(research && researchBrowser);
  process.exitCode = 1;
}
