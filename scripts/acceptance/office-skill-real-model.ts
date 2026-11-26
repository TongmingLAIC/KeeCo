/** Isolated real-model evaluation for the Office authoring skills.
 * Deterministic checks prove file structure only.
 */
import { acceptancePath } from './acceptance-location.mjs';
import '../../packages/plugins/src/modules/office/service/src/node-platform.js';
import { officeCatalogCases, checkCatalogFile, type CatalogCase } from './office-catalog-cases.js';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { unzipSync, strFromU8 } from 'fflate';
import { configSchema } from '@keeco/config';
import type { SqliteDatabase } from '@keeco/storage';
import { SqliteRunLedgerPort } from '@keeco/plugin-platform';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';
import { openConnectedCodingModel } from './connected-coding-model.js';
import { createNodeHost } from '../../packages/plugins/src/modules/office/kernel/src/node-host.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { textOccupancy } from '../../packages/plugins/src/modules/office/kernel/src/model.js';
import { chartData } from '../../packages/plugins/src/modules/office/kernel/src/package-ops.js';
import { calculateSheetCells } from '../../packages/plugins/src/modules/office/service/src/xlsx-calculation.js';
import {
  docxStructureFailures,
  officeSkillEvaluationTasks,
  pptStructureFailures,
  templatePartFailures,
  xlsxStructureFailures
} from '../../packages/plugins/src/modules/office/evaluation.js';

interface SkillRow {
  id: string;
  key?: string;
  latestRevisionId?: string;
}
interface ApprovalRow {
  callId: string;
  capabilityId: string;
  requestDigest?: string;
  actionable?: boolean;
}
interface QuestionRow {
  questionId: string;
  status: string;
  options?: (string | { id?: string; label?: string; imageAttachmentId?: string })[] | null;
}
interface DecisionRow {
  id: string;
  status: string;
  digest: string;
  candidates: string[];
  choice: string | null;
}
interface RunBody {
  run?: { status?: string; failure?: unknown };
}
interface SessionBody {
  session?: { mainRunId?: string | null };
}

const TASKS: Record<string, CatalogCase> = {
  ...officeCatalogCases,
  'source-led-pptx': {
    skill: 'builtin.office.report-pptx',
    format: 'pptx',
    minutes: 45,
    prompt:
      '用商务汇报主题做两页 AgentOS 售后介绍，直接给 PPTX。手头有这样一张教学工单 A-17，客户说“外壳已经破损，我想退货。”订单号已知，缺一张破损照片。助手起草补件请求，客服确认后发给客户。另一条材料是试点目标：客户服务的效率提升目标为 40%，尚未实测。请把这两件事讲清楚。'
  },
  'quarterly-pptx': {
    skill: 'builtin.office.report-pptx',
    format: 'pptx' as const,
    minutes: 25,
    prompt:
      '不要提问。请做一份恰好 10 页的季度汇报 PPT，每页一个结论，标题必须逐字为：季度经营回顾、收入与利润、成本结构、重点客户、产品进展、交付风险、团队与产能、下季目标、需要的决定、谢谢。每页正文用短句。时间线每条不超过 12 个字。指标卡只写标签和数字。用 startgeneration 保存大纲，再按页 generatepage，不要用 compose 或 transact 插页。计划外的起始页只用 deleteSlide 删除。生成后 inspect 核对实际内容和 10 页页数，再 render 检查预览；超出 estimatedMaxLines 的文本框先改再检查。最后必须 export，交付可下载的 PPTX 附件后才算完成。'
  },
  'proposal-docx': {
    skill: 'builtin.office.word-report',
    format: 'docx' as const,
    minutes: 15,
    prompt:
      '不要提问。请写一份 Word 方案，标题结构必须逐字为：标题“产品方案”，一级标题依次为“背景”“方案”“结论”。背景写清当前问题，方案写清做法，结论写清下一步。用 create 保存标题和第一节，之后每节单独 transact 追加。结束前 inspect 核对，再 render 检查预览，最后 export。'
  },
  'theme-guide-path': {
    skill: 'builtin.office.theme-guide',
    format: 'pptx' as const,
    minutes: 25,
    prompt:
      '请帮我做一份恰好三页的季度经营汇报，标题依次为“季度回顾”“经营结果”“下季计划”，收入120、成本45。先给我两到三个带实际封面预览的主题选项，让我选择后再生成。完成后再让我选择一种不同主题，先预览换主题的结果，确认后按新主题重排，保留三页标题和数字。最后存为名为“季度经营复用模板”的个人内容模板，检查并导出 PPT。每个需要我决定的步骤都用共享选择题，不要替我选择。'
  },
  'finance-xlsx': {
    skill: 'builtin.office.excel-table',
    format: 'xlsx' as const,
    minutes: 15,
    prompt:
      '不要提问。请做一张财务汇总表并 export。表头 A1=项目、B1=金额。A2=收入、B2=120；A3=成本、B3=45；A4=利润、B4 公式为 =B2-B3；A5=税率、B5=0.1；A6=税后、B6 公式为 =B4*(1-B5)。利润和税后只能是公式，不能写成计算结果。写入后 inspect 计算状态，再 export。'
  },
  'finance-template-xlsx': {
    skill: 'builtin.office.excel-table',
    format: 'xlsx' as const,
    minutes: 15,
    prompt:
      '使用内置模板「月度经营对比表」做一份月报，先 listtemplates 再 create。两个月的营业收入分别为 132000 元和 120000 元，商品成本分别为 72000 元和 66000 元，填在 B4:C5，其余费用本次不填。保留公式和样式，核对毛利分别为 60000 元和 54000 元，毛利差额为 6000 元。inspect 核对，render 检查，再 export。'
  },
  'weekly-template-pptx': {
    skill: 'builtin.office.template-pptx',
    format: 'pptx' as const,
    minutes: 20,
    prompt:
      '不要提问。用「周例会汇报」内容模板给录音棚预约更新做九页周例会汇报。测试预约在改期失败时丢失原时段，修复方案为确认新时段后再释放旧预约。预约创建、改期、取消、提醒各有 5、4、3、2 项验收，周一通过 4、2、2、1 项，周二通过 5、3、3、2 项。仍有一条改期失败用例未通过。研发周三上午修复，测试组下午重跑全部 14 项，全部通过才在周四上午给一个录音棚开放；未通过时运营继续人工改期。先 listtemplates（kind=template，format=pptx）选择实际修订，再 create。使用 preserveTemplate、startgeneration 与 generatepage 逐页写入：封面标题保留模板名称，副题写“录音棚预约更新”；按顺序写目录、本周结论、已完成事项（周一）、已完成事项（周二）、进展对比、下周分工、待定事项、谢谢。两张“已完成事项”须在大纲中引用同一模板页，分别写周一和周二的数据。替换全部方括号提示；“进展对比”页的图表按上述四个分组依次列出「周一」与「周二」两个系列；“下周分工”页的原生表格填写修复与复测安排。核对实际页数和结果，再 export。'
  },
  'notice-docx': {
    skill: 'builtin.office.official-doc',
    format: 'docx' as const,
    minutes: 15,
    prompt:
      '使用内置「材料报送通知」拟一份通知，发文机关和署名均为办公室，文号办字〔2026〕1号，标题为《关于报送设备巡检台账的通知》，主送各部门，成文日期为2026年10月30日，抄送运维组，由办公室同日印发。请各部门核对10月份设备巡检台账，逐项注明设备编号、巡检结果和责任人，于11月6日17:00前上传至运维资料库。运维组负责汇总，需补正时联系陈宁（内线6201）。先 listtemplates 再从该模板 create，沿用原有层级和版记，把所有方括号字段换成本次材料。inspect 核对通知内容，render 检查分页，最后 export。'
  }
} as const;

if (officeSkillEvaluationTasks.some((entry) => !(entry.id in TASKS)))
  throw new Error('office_evaluation_runner_missing_task');
if (process.argv.includes('--list')) {
  console.log(
    JSON.stringify(
      Object.entries(TASKS).map(([id, task]) => ({
        id,
        skill: task.skill,
        format: task.format,
        template: task.sourceFile,
        theme: task.theme
      })),
      null,
      2
    )
  );
  process.exit(0);
}

const requested = process.argv.slice(2).filter((value) => !value.startsWith('--'));
if (requested.length > 2 || (requested.length === 2 && !(requested[1]! in TASKS)))
  throw new Error(`unknown_office_evaluation_task:${requested[1] ?? ''}`);
const taskId = requested.find((value) => value in TASKS) ?? 'finance-xlsx';
const task = TASKS[taskId]!;
const evidence = resolve(
  requested.find((value) => !(value in TASKS)) ?? `.local/office-skill-real/${taskId}`
);

const report: Record<string, unknown> = {
  taskId,
  skill: task.skill,
  format: task.format,
  realModel: false,
  isolated: true,
  passed: false,
  cleaned: false,
  templateBlocked: [] as string[],
  structureFailures: [] as string[],
  approvals: [] as { callId: string; capabilityId: string }[],
  questionsAnswered: [] as string[],
  decisionsAnswered: [] as string[]
};

await mkdir(evidence, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'keeco-office-skill-real-'));
const repository = join(root, 'project');
await mkdir(repository);
let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
let provider: Awaited<ReturnType<typeof openConnectedCodingModel>> | undefined;
let injectedRefusals = 0;

try {
  provider = await openConnectedCodingModel(
    acceptancePath(),
    process.env.ACCEPTANCE_MODEL_ID ??
      (process.env.ACCEPTANCE_CONTROL_ROOT ? undefined : 'sophnet/DeepSeek-V4-Flash'),
    {
      maxOutputTokens: 8192,
      ...(process.env.ACCEPTANCE_CONTROL_ROOT
        ? { controlRoot: process.env.ACCEPTANCE_CONTROL_ROOT, requireContextLength: false }
        : {}),
      ...(process.env.OFFICE_ACCEPTANCE_INJECT_RECOVERY === '1'
        ? {
            refuseRequest: async (hasTools: boolean) => {
              if (!host || !hasTools || injectedRefusals >= 3) return false;
              const drafts = (
                await host.runtime.context.sqliteDatabase.query(
                  'SELECT document_id,version,content_digest FROM document_sync_heads WHERE version>=2'
                )
              ).rows;
              if (!drafts.length) return false;
              injectedRefusals++;
              report.injectedRecovery = { refusals: injectedRefusals, drafts };
              return true;
            }
          }
        : {})
    }
  );
  report.model = provider.model.name;
  const allocate = createServer();
  await new Promise<void>((done) => allocate.listen(0, '127.0.0.1', done));
  const port = (allocate.address() as { port: number }).port;
  await new Promise<void>((done) => allocate.close(() => done()));
  const origin = `http://127.0.0.1:${port}`;
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `isolated_office_skill_real_${process.pid}`
      },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'isolated-office-skill',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-office-skill', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => repository
      }
    }
  );
  // Isolated acceptance diagnostics retain transport sizes and call sites only.
  // Never record SQL parameters, document contents or credential material here.
  const database = host.runtime.context.sqliteDatabase;
  const query = database.query.bind(database);
  database.query = async (...args) => {
    const caller = new Error().stack;
    try {
      return await query(...args);
    } catch (error) {
      if (error instanceof Error && /^sqlite_(request|result)_limit$/.test(error.message)) {
        const failures = (report.storageFailures ??= []) as unknown[];
        failures.push({
          facts: error.cause,
          stack: error.stack,
          caller,
          statement: args[0].slice(0, 300)
        });
      }
      throw error;
    }
  };
  const transaction = database.transaction.bind(database);
  database.transaction = async (...args) => {
    const caller = new Error().stack;
    try {
      return await transaction(...args);
    } catch (error) {
      if (error instanceof Error && /^sqlite_(request|result)_limit$/.test(error.message)) {
        ((report.storageFailures ??= []) as unknown[]).push({
          facts: error.cause,
          stack: error.stack,
          caller,
          transaction: true
        });
      }
      throw error;
    }
  };
  const cookies = new Map<string, string>();
  const remember = (result: Response) => {
    for (const line of result.headers.getSetCookie()) {
      const pair = line.split(';', 1)[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq > 0) cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  };
  const headers = (): Record<string, string> => ({
    origin,
    ...(cookies.size > 0
      ? { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') }
      : {})
  });
  const request = async (path: string, init: RequestInit): Promise<Response> => {
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fetch(origin + path, init);
      } catch (error) {
        last = error;
        await new Promise((done) => setTimeout(done, 400));
      }
    }
    const cause =
      last instanceof Error && last.cause instanceof Error
        ? last.cause.message
        : last instanceof Error && last.cause
          ? String(last.cause)
          : '';
    throw new Error(
      `fetch_failed:${path}:${last instanceof Error ? last.message : String(last)}${cause ? `:${cause}` : ''}`
    );
  };
  const api = async (
    path: string,
    data?: object,
    status = 200
  ): Promise<Record<string, unknown>> => {
    const result = await request(path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: {
        ...headers(),
        ...(data === undefined
          ? {}
          : {
              'content-type': 'application/json',
              'idempotency-key': `acceptance-${randomBytes(16).toString('hex')}`
            })
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) })
    });
    remember(result);
    if (result.status !== status)
      throw new Error(`api_${result.status}:${path}:${await result.text()}`);
    const text = await result.text();
    return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
  };
  const login = await request('/api/v1/auth/local-host', {
    method: 'POST',
    headers: {
      ...headers(),
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof(),
      'content-type': 'application/json'
    },
    body: '{}'
  });
  remember(login);
  if (login.status !== 200 && login.status !== 204)
    throw new Error(`login_${login.status}:${await login.text()}`);
  else await login.arrayBuffer();
  const supplied = await api(
    '/api/v1/model-providers?scope=own',
    {
      providerKey: 'isolated-office-skill',
      name: 'Office 技能评测',
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey
    },
    201
  );
  const providerId = (supplied.data as { id: string }).id;
  const model = (
    await api(
      '/api/v1/models?scope=own',
      {
        providerId,
        modelId: 'isolated-office-skill',
        upstreamModelId: 'isolated-office-skill',
        name: provider.model.name,
        protocol: 'openai.chat'
      },
      201
    )
  ).data as { id: string };
  await api(`/api/v1/models/update?scope=own&id=${model.id}`, {
    contextLength: provider.model.contextLength,
    maxOutputTokens: 8192,
    protocolCapabilities: {
      'openai.chat': {
        parameterProfile: {
          revision: 'isolated-office-skill-v1',
          assistantReasoning:
            provider.model.reasoningReplayProtocol === 'assistant-reasoning-v1' ? 'replay' : 'omit',
          controls: []
        }
      }
    }
  });
  await api('/api/self/v1/models/default', { defaultModelId: model.id });
  const directory = await api('/api/v1/projects/local-folder/choose', {});
  const project = (
    await api('/api/v1/projects/local-folder/create', {
      name: 'Office 技能评测',
      selectionToken: (directory.selection as { token: string }).token,
      commandKey: `isolated-office-skill-${taskId}`
    })
  ).project as { id: string };
  const preferences = await api('/api/v1/account/decision-preferences');
  await api('/api/v1/account/decision-preferences', {
    completion: 'automatic',
    recovery: 'automatic',
    revision: preferences.revision
  });
  const scenarioPins = task.scenario
    ? ((await api('/api/v1/session-scenarios/prepare', { id: task.scenario, revision: 1 }))
        .skills as { skillId: string; revisionId: string }[])
    : [];
  const catalog = (await api('/api/v1/skill')).data as SkillRow[];
  const skill = catalog.find((row) => row.key === task.skill && row.latestRevisionId);
  if (!skill?.latestRevisionId) throw new Error(`skill_missing:${task.skill}`);
  report.skillRevisionId = skill.latestRevisionId;
  // The source-led case exercises normal chat discovery without an explicitly attached skill.
  const skillPins =
    taskId === 'source-led-pptx'
      ? []
      : [{ skillId: skill.id, revisionId: skill.latestRevisionId }, ...scenarioPins];
  report.selectedSkills = skillPins.map((pin) => ({
    ...pin,
    key: catalog.find((row) => row.id === pin.skillId)?.key
  }));
  let seedDocument: Record<string, unknown> | undefined;
  if (task.seed === 'formula-errors') {
    const officePath = '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/';
    const initial = await api(officePath + 'create', {
      input: { format: 'xlsx', title: '待校核财务汇总' }
    });
    seedDocument = await api(officePath + 'transact', {
      input: {
        documentId: initial.documentId,
        baseVersion: initial.version,
        baseDigest: initial.digest,
        commands: [
          { type: 'setTableCell', sheetId: 's1', cell: 'A1', value: '项目' },
          { type: 'setTableCell', sheetId: 's1', cell: 'B1', value: '金额' },
          { type: 'setTableCell', sheetId: 's1', cell: 'A2', value: '收入' },
          { type: 'setTableCell', sheetId: 's1', cell: 'B2', number: 120 },
          { type: 'setTableCell', sheetId: 's1', cell: 'A3', value: '成本' },
          { type: 'setTableCell', sheetId: 's1', cell: 'B3', number: 45 },
          { type: 'setTableCell', sheetId: 's1', cell: 'A4', value: '利润' },
          { type: 'setCellFormula', sheetId: 's1', cell: 'B4', formula: '=B2+B3' },
          { type: 'setTableCell', sheetId: 's1', cell: 'A5', value: '税率' },
          { type: 'setTableCell', sheetId: 's1', cell: 'B5', number: 0.1 },
          { type: 'setTableCell', sheetId: 's1', cell: 'A6', value: '税后' },
          { type: 'setCellFormula', sheetId: 's1', cell: 'B6', formula: '=B4*(1+B5)' }
        ]
      }
    });
    report.seedDocument = {
      documentId: seedDocument.documentId,
      version: seedDocument.version,
      digest: seedDocument.digest,
      incorrectFormulas: { B4: '=B2+B3', B6: '=B4*(1+B5)' }
    };
  }
  const draft = await api('/api/v1/session-drafts', {}, 201);
  const turn = await api(
    '/api/v1/session-inputs',
    {
      submissionToken: draft.submissionToken,
      projectId: project.id,
      kind: 'advance',
      modelId: model.id,
      text: `${task.prompt}\n较多段落或单元格分批填写，每批最多 12 条 commands，保存后继续下一批。交付前必须 inspect 核对实际内容、render 检查预览，修复发现的问题，然后 export 实际可下载文件。`,
      skills: skillPins,
      ...(seedDocument
        ? {
            documentReferences: [
              {
                selection: {
                  documentId: seedDocument.documentId,
                  version: seedDocument.version,
                  digest: seedDocument.digest,
                  format: task.format,
                  name: '待校核财务汇总.xlsx',
                  label: '整份文档'
                },
                intent: 'edit',
                annotations: []
              }
            ]
          }
        : {}),
      executionOptions: { taskMode: 'execute', approvalMode: 'on_demand' }
    },
    202
  );
  const sessionId = String(turn.sessionId);
  report.sessionId = sessionId;
  const seenRuns = new Set<string>();
  const answeredQuestions = new Set<string>();
  let previewChoices = 0;
  const answeredDecisions = new Set<string>();
  const approvedCalls = new Set<string>();
  const deadline = Date.now() + task.minutes * 60_000;
  let checkpointAt = 0;
  let settled = '';
  let awaitingFollowupRun: string | undefined;
  let providerRecoveries = 0;
  const pollErrors: string[] = [];
  while (Date.now() < deadline) {
    let session: SessionBody;
    try {
      session = (await api(`/api/v1/sessions/${sessionId}`)) as SessionBody;
    } catch (error) {
      pollErrors.push(error instanceof Error ? error.message : String(error));
      report.pollErrors = pollErrors.slice(-5);
      await new Promise((done) => setTimeout(done, 1000));
      continue;
    }
    const runId = session.session?.mainRunId ?? '';
    if (runId) seenRuns.add(runId);
    if (awaitingFollowupRun && runId !== awaitingFollowupRun) awaitingFollowupRun = undefined;
    if (Date.now() - checkpointAt > 10_000) {
      checkpointAt = Date.now();
      await writeFile(
        join(evidence, 'progress.json'),
        JSON.stringify(
          {
            taskId,
            modelCalls: provider.calls,
            approvals: report.approvals,
            at: new Date().toISOString()
          },
          null,
          2
        )
      );
    }
    try {
      const questions =
        ((await api(`/api/v1/sessions/${sessionId}/questions?status=asked`)).questions as
          QuestionRow[] | undefined) ?? [];
      for (const question of questions) {
        if (answeredQuestions.has(question.questionId)) continue;
        previewChoices +=
          question.options?.filter(
            (option) => typeof option !== 'string' && option.imageAttachmentId
          ).length ?? 0;
        const option = question.options?.find((item) =>
          typeof item === 'string' ? item.trim() !== '' : item.id || item.label
        );
        await api(`/api/v1/sessions/${sessionId}/questions/${question.questionId}/answers`, {
          answer:
            typeof option === 'string'
              ? option
              : (option?.id ?? option?.label ?? '按消息给定结构继续')
        });
        answeredQuestions.add(question.questionId);
        awaitingFollowupRun = runId;
        (report.questionsAnswered as string[]).push(question.questionId);
      }
      const decisions = (
        ((await api(`/api/v1/sessions/${sessionId}/human-decisions`)).items as
          DecisionRow[] | undefined) ?? []
      ).filter((item) => item.status === 'pending' && item.choice === null && item.candidates[0]);
      for (const decision of decisions) {
        if (answeredDecisions.has(decision.id)) continue;
        await api(`/api/v1/sessions/${sessionId}/human-decisions/${decision.id}/answer`, {
          digest: decision.digest,
          choice: decision.candidates[0]
        });
        answeredDecisions.add(decision.id);
        (report.decisionsAnswered as string[]).push(decision.id);
      }
      if (runId) {
        const approvals = (
          ((await api(`/api/v1/runs/${runId}/approvals`)).approvals as ApprovalRow[] | undefined) ??
          []
        ).filter((row) => row.actionable && row.requestDigest);
        for (const approval of approvals) {
          if (approvedCalls.has(approval.callId)) continue;
          const approvalPath = `/api/v1/runs/${runId}/approvals/${encodeURIComponent(approval.callId)}`;
          const offered = await api(`${approvalPath}/persistent-offer`);
          const offer = offered.offer as { taskScope?: unknown; canAllowTask?: boolean } | null;
          if (offer?.taskScope && offer.canAllowTask) {
            await api(`${approvalPath}/remember`, {
              requestDigest: approval.requestDigest,
              decision: 'approved',
              offerDigest: offered.offerDigest,
              taskOnly: true
            });
          } else {
            await api(approvalPath, {
              requestDigest: approval.requestDigest,
              decision: 'approved'
            });
          }
          approvedCalls.add(approval.callId);
          (report.approvals as { callId: string; capabilityId: string; taskOnly: boolean }[]).push({
            callId: approval.callId,
            capabilityId: approval.capabilityId,
            taskOnly: !!(offer?.taskScope && offer.canAllowTask)
          });
        }
        const run = (await api(`/api/v1/runs/${runId}`)) as RunBody;
        const status = run.run?.status ?? '';
        if (
          !awaitingFollowupRun &&
          (status === 'succeeded' || status === 'failed' || status === 'canceled')
        ) {
          if (
            status === 'failed' &&
            providerRecoveries < 2 &&
            /provider timed out|upstream.*50[234]|HTTP 50[234]/i.test(
              JSON.stringify(run.run?.failure)
            )
          ) {
            providerRecoveries++;
            const failures = (report.recoveredRuns ??= []) as unknown[];
            failures.push({ runId, failure: run.run?.failure });
            const continuation = await api('/api/v1/session-drafts', {}, 201);
            await api(
              '/api/v1/session-inputs',
              {
                submissionToken: continuation.submissionToken,
                retryRunId: runId,
                sessionId,
                projectId: project.id,
                kind: 'advance',
                modelId: model.id,
                text: '继续刚才同一个写作任务。模型连接中断了；先核对现有文档和已保存进度，只完成剩余内容，不重新创建文档或重复已经完成的段落。仍按原要求检查并导出，每次最多12条修改命令。',
                skills: skillPins,
                executionOptions: { taskMode: 'execute', approvalMode: 'on_demand' }
              },
              202
            );
            awaitingFollowupRun = runId;
            continue;
          }
          settled = status;
          report.runStatus = status;
          report.failureDetail = run.run?.failure ?? null;
          break;
        }
      }
      await new Promise((done) => setTimeout(done, 1000));
    } catch (error) {
      pollErrors.push(error instanceof Error ? error.message : String(error));
      report.pollErrors = pollErrors.slice(-5);
      await new Promise((done) => setTimeout(done, 1000));
    }
  }
  report.realModel = provider.calls.length > 0;
  report.modelCalls = provider.calls.length;
  if (!report.realModel) throw new Error('model_not_called');
  const ledger = new SqliteRunLedgerPort(host.runtime.context.sqliteDatabase);
  const calls = (
    await Promise.all([...seenRuns].map((runId) => ledger.loadCorrelations(runId)))
  ).flat();
  const succeeded = (operation: string) =>
    calls.filter(
      (call) =>
        call.receipt?.outcome === 'succeeded' &&
        (call.providerOrTool === `office.${operation}` ||
          (call.providerOrTool === 'session.office' && operationOf(call.intent) === operation))
    );
  report.operations = {
    create: succeeded('create').length,
    startgeneration: succeeded('startgeneration').length,
    generatepage: succeeded('generatepage').length,
    compose: succeeded('compose').length,
    transact: succeeded('transact').length,
    inspect: succeeded('inspect').length,
    render: succeeded('render').length,
    listthemes: succeeded('listthemes').length,
    savetemplate: succeeded('savetemplate').length,
    export: succeeded('export').length
  };
  await writeFile(join(evidence, 'tool-calls.json'), JSON.stringify(calls, null, 2) + '\n');
  await writeFile(
    join(evidence, 'publication-reviews.json'),
    JSON.stringify(
      (
        await database.query(
          'SELECT document_id,review_key,state,result,attempts FROM office_publication_reviews'
        )
      ).rows,
      null,
      2
    ) + '\n'
  );
  if (!settled) throw new Error('run_timeout');
  if (settled !== 'succeeded')
    throw new Error(`run_${settled}:${JSON.stringify(report.failureDetail)}`);
  const exported = succeeded('export').at(-1);
  if (!exported) throw new Error('export_missing');
  if (task.seed === 'formula-errors') {
    const input = exported.intent?.arguments as Record<string, unknown> | undefined;
    const args =
      exported.providerOrTool === 'session.office'
        ? (input?.arguments as Record<string, unknown> | undefined)
        : input;
    if (succeeded('create').length || args?.documentId !== seedDocument?.documentId)
      throw new Error('finished_check_replaced_original_document');
    const lastWrite = calls.indexOf(succeeded('transact').at(-1)!);
    if (
      ![...succeeded('inspect'), ...succeeded('render')].some(
        (call) => calls.indexOf(call) > lastWrite
      )
    )
      throw new Error('finished_check_post_write_inspection_missing');
  }
  const attachmentIds = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      try {
        visit(JSON.parse(value));
      } catch {
        /* tool text */
      }
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (key === 'attachmentId' && typeof child === 'string') attachmentIds.add(child);
        else visit(child);
      }
    }
  };
  visit(exported.receipt?.result);
  if (attachmentIds.size !== 1) throw new Error(`attachment_count:${attachmentIds.size}`);
  const attachmentId = [...attachmentIds][0]!;
  const download = await request(
    '/api/self/v1/agent-attachments/download?attachmentId=' + encodeURIComponent(attachmentId),
    { headers: headers() }
  );
  if (download.status !== 200) throw new Error(`download_${download.status}`);
  const anonymous = await fetch(
    origin +
      '/api/self/v1/agent-attachments/download?attachmentId=' +
      encodeURIComponent(attachmentId)
  );
  report.anonymousStatus = anonymous.status;
  if (anonymous.status !== 401) throw new Error(`anonymous_${anonymous.status}`);
  const bytes = Buffer.from(await download.arrayBuffer());
  await writeFile(join(evidence, `result.${task.format}`), bytes);
  report.structureFailures = checkFile(taskId, bytes);
  const sourceFile =
    task.sourceFile ??
    (taskId === 'weekly-template-pptx'
      ? 'weekly.pptx'
      : taskId === 'notice-docx'
        ? 'notice.docx'
        : taskId === 'finance-template-xlsx'
          ? 'summary.xlsx'
          : null);
  if (sourceFile) {
    const source = await readFile(
      new URL(
        `../../packages/plugins/src/modules/office/kernel/templates/${sourceFile}`,
        import.meta.url
      )
    );
    const digests = (file: Uint8Array) =>
      Object.fromEntries(
        Object.entries(unzipSync(file)).map(([name, content]) => [
          name,
          createHash('sha256').update(content).digest('hex')
        ])
      );
    (report.structureFailures as string[]).push(
      ...templatePartFailures(digests(source), digests(bytes))
    );
  }
  if (settled !== 'succeeded') throw new Error(`run_${settled}`);
  if ((report.structureFailures as string[]).length > 0) throw new Error('structure_failed');
  const operations = report.operations as {
    create: number;
    startgeneration: number;
    generatepage: number;
    compose: number;
    transact: number;
    inspect: number;
    render: number;
  };
  if (operations.inspect < 1 || operations.render < 1) throw new Error('output_check_missing');
  {
    const breakdown = {
      documentTaskGrants: 0,
      themePreviewApprovals: 0,
      catalogReadApprovals: 0,
      savePersonalTemplateApprovals: 0,
      total: (report.approvals as unknown[]).length
    };
    const documentApprovals = (
      report.approvals as {
        callId: string;
        capabilityId: string;
        taskOnly: boolean;
      }[]
    ).filter((entry) => {
      const call = calls.find((call) => call.runtimeCallId === entry.callId);
      const operation = entry.capabilityId.startsWith('office.')
        ? entry.capabilityId.slice(7)
        : operationOf(call?.intent);
      const input = call?.intent?.arguments as Record<string, unknown> | undefined;
      const args = (input?.arguments ?? input) as Record<string, unknown> | undefined;
      if (operation === 'render' && args?.theme && !args.documentId) {
        breakdown.themePreviewApprovals++;
        return false;
      }
      if (operation === 'savetemplate') {
        breakdown.savePersonalTemplateApprovals++;
        return false;
      }
      if (
        [
          'listthemes',
          'listtemplates',
          'listbrands',
          'getdefaults',
          'previewtemplate',
          'capabilities'
        ].includes(operation ?? '')
      ) {
        breakdown.catalogReadApprovals++;
        return false;
      }
      breakdown.documentTaskGrants++;
      return true;
    });
    report.documentTaskApprovals = documentApprovals.length;
    report.authorizationBreakdown = breakdown;
    if (
      (taskId === 'quarterly-pptx' ||
        taskId === 'proposal-docx' ||
        task.sourceFile ||
        task.theme) &&
      (documentApprovals.length !== 1 || !documentApprovals[0]?.taskOnly)
    )
      throw new Error('requires_one_document_task_approval');
  }
  if (taskId === 'quarterly-pptx') {
    if (
      operations.create !== 1 ||
      operations.startgeneration !== 1 ||
      operations.generatepage !== 10 ||
      operations.compose !== 0 ||
      operations.inspect < 1 ||
      succeeded('export').length !== 1
    )
      throw new Error('quarterly_pptx_workflow_incomplete');
  }
  if (taskId === 'weekly-template-pptx') {
    if (
      operations.create < 1 ||
      operations.startgeneration < 1 ||
      operations.generatepage !== 9 ||
      operations.compose !== 0 ||
      operations.inspect < 1
    )
      throw new Error('template_pptx_path');
  }
  if (taskId === 'notice-docx') {
    if (
      operations.create < 1 ||
      operations.transact < 1 ||
      operations.inspect < 1 ||
      operations.generatepage !== 0 ||
      operations.compose !== 0
    )
      throw new Error('notice_docx_path');
  }
  if (taskId === 'theme-guide-path') {
    if (
      succeeded('listthemes').length < 1 ||
      succeeded('savetemplate').length < 1 ||
      operations.render < 2 ||
      answeredQuestions.size < 2 ||
      previewChoices < 2
    )
      throw new Error('theme_guide_path_incomplete');
    const rearranged = succeeded('transact').some((call) =>
      JSON.stringify(call.intent).includes('rearrangeTheme')
    );
    if (!rearranged) throw new Error('theme_guide_rearrangement_missing');
    const controls = (call: (typeof calls)[number]) => {
      const args = call.intent?.arguments as Record<string, unknown> | undefined;
      return (args?.arguments ?? args) as Record<string, unknown> | undefined;
    };
    const applied = succeeded('transact').filter((call) =>
      String(JSON.stringify(controls(call)?.commands)).includes('rearrangeTheme')
    );
    const previews = succeeded('render').filter((call) => controls(call)?.commands);
    if (
      applied.length === 0 ||
      !applied.every((call) =>
        previews.some(
          (preview) =>
            calls.indexOf(preview) < calls.indexOf(call) &&
            controls(preview)?.documentId === controls(call)?.documentId &&
            controls(preview)?.baseVersion === controls(call)?.baseVersion &&
            controls(preview)?.baseDigest === controls(call)?.baseDigest &&
            isDeepStrictEqual(controls(preview)?.commands, controls(call)?.commands)
        )
      )
    )
      throw new Error('theme_applied_commands_differ_from_preview');
    report.themeChanges = applied.map((call) => ({
      documentId: controls(call)?.documentId,
      commands: controls(call)?.commands
    }));
    const saved = await api('/api/v1/office/templates?kind=template');
    const rows = saved.templates as Array<{ name: string; origin: string }> | undefined;
    if (!rows?.some((row) => row.name === '季度经营复用模板' && row.origin === 'personal'))
      throw new Error('theme_guide_saved_template_missing');
  }
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  if (provider && provider.calls.length > 0) {
    report.realModel = true;
    report.modelCalls = provider.calls.length;
  }
  process.exitCode = 1;
} finally {
  if (host && report.passed !== true) {
    try {
      const db = host.runtime.context.sqliteDatabase;
      report.pendingInputs = (
        await db.query(
          `SELECT run_id, input_id, input_seq, role, delivery_boundary, session_event_seq, accepted_at, processed_at, processed_event_seq, legacy_processed_at, delivered_at FROM agent_run_inputs ORDER BY run_id, input_seq`
        )
      ).rows;
      const events = await readDiagnosticRuntimeEvents(db);
      await writeFile(
        join(evidence, 'runtime-events.json'),
        JSON.stringify(
          events.map((row) => JSON.parse(String(row.event))),
          null,
          2
        )
      );
    } catch (error) {
      report.diagnosticFailure = String(error);
    }
  }
  await host?.close();
  await provider?.close();
  await writeFile(
    join(evidence, 'progress.json'),
    JSON.stringify(
      {
        taskId,
        modelCalls: provider?.calls ?? [],
        approvals: report.approvals,
        at: new Date().toISOString(),
        final: true
      },
      null,
      2
    )
  );
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify({
      evidence,
      taskId,
      passed: report.passed,
      cleaned: report.cleaned,
      realModel: report.realModel,
      failure: report.failure ?? null,
      structureFailures: report.structureFailures
    })
  );
}

function operationOf(intent: unknown): string | undefined {
  if (!intent || typeof intent !== 'object' || !('arguments' in intent)) return undefined;
  const args = intent.arguments;
  if (!args || typeof args !== 'object' || !('operation' in args)) return undefined;
  return typeof args.operation === 'string' ? args.operation : undefined;
}

function checkFile(id: string, bytes: Buffer): string[] {
  const catalog = officeCatalogCases[id];
  if (catalog)
    return [
      ...checkCatalogFile(catalog, bytes),
      ...(catalog.format === 'xlsx' ? checkXlsx(bytes) : [])
    ];
  if (id === 'finance-template-xlsx') return checkXlsx(bytes, true);
  if (id === 'theme-guide-path') {
    const pages = slidePages(bytes);
    const failures = pptStructureFailures({ pages, plannedPages: 3 });
    ['季度回顾', '经营结果', '下季计划'].forEach((title, index) => {
      if (!`${pages[index]?.title}\n${pages[index]?.body}`.includes(title))
        failures.push(`第 ${index + 1} 页缺少标题 ${title}`);
    });
    const text = pages.map((page) => `${page.title}\n${page.body}`).join('\n');
    if (!text.includes('120') || !text.includes('45')) failures.push('换主题后经营数字丢失');
    return failures;
  }
  if (id === 'source-led-pptx') {
    const pages = slidePages(bytes);
    const failures = pptStructureFailures({ pages, plannedPages: 2 });
    const contents = pages.map((p) => (p.title + p.body).replace(/\s+/g, ''));
    const example = contents.find((text) => text.includes('外壳已经破损，我想退货'));
    const target = contents.find((text) => /40[%％]/.test(text));
    if (!example || !['照片', '客服', '确认'].every((word) => example.includes(word)))
      failures.push('缺少客户原话、凭证或客服确认环节');
    if (!target || !target.includes('目标') || !/未.{0,6}(测|验证)/.test(target))
      failures.push('目标值缺少衡量状态');
    if (target && target === example) failures.push('两份材料挤在同一页');
    return failures;
  }
  if (id === 'quarterly-pptx') return checkPptx(bytes);
  if (id === 'weekly-template-pptx') return checkWeeklyMeetingPptx(bytes);
  if (id === 'proposal-docx') return checkDocx(bytes);
  if (id === 'notice-docx') return checkNoticeDocx(bytes);
  return checkXlsx(bytes);
}

function slidePages(bytes: Buffer): { title: string; body: string; overflow: boolean }[] {
  const opened = openDocument(bytes, createNodeHost());
  return opened.model.slides.map((slide) => {
    const texts = slide.elements
      .map((element) => element.text.trim())
      .filter((text) => text !== '');
    const overflow = slide.elements.some((element) => {
      if (element.text.trim() === '') return false;
      const fit = textOccupancy(element, element.paragraphs);
      return fit.estimatedMaxLines > 0 && fit.estimatedLines > fit.estimatedMaxLines;
    });
    return {
      title: texts[0] ?? '',
      body: texts.slice(1).join('\n'),
      overflow
    };
  });
}

function checkPptx(bytes: Buffer): string[] {
  const pages = slidePages(bytes);
  const failures = pptStructureFailures({ pages, plannedPages: 10 });
  const titles = [
    '季度经营回顾',
    '收入与利润',
    '成本结构',
    '重点客户',
    '产品进展',
    '交付风险',
    '团队与产能',
    '下季目标',
    '需要的决定',
    '谢谢'
  ];
  let cursor = -1;
  titles.forEach((title, index) => {
    const found = pages.findIndex(
      (page, pageIndex) => pageIndex > cursor && `${page.title}\n${page.body}`.includes(title)
    );
    if (found < 0) failures.push(`第 ${index + 1} 页缺少标题 ${title}`);
    else cursor = found;
  });
  return failures;
}

function checkWeeklyMeetingPptx(bytes: Buffer): string[] {
  const pages = slidePages(bytes);
  const failures = pptStructureFailures({ pages, plannedPages: 9 });
  // The cover keeps the deck's name and carries the subject as its subtitle; the other
  // pages keep the template's page titles.
  const titles = [
    '周例会汇报',
    '目录',
    '本周结论',
    '已完成事项（周一）',
    '已完成事项（周二）',
    '进展对比',
    '下周分工',
    '待定事项',
    '谢谢'
  ];
  titles.forEach((title, index) => {
    if (pages[index]?.title !== title) failures.push(`第 ${index + 1} 页标题应为 ${title}`);
  });
  const allText = pages.map((page) => `${page.title}\n${page.body}`).join('\n');
  if (/\[[^\]\n]+\]/.test(allText)) failures.push('仍有未替换的模板提示');
  if (allText.includes('占位数据')) failures.push('图表说明仍写着占位数据');
  const doc = openDocument(bytes, createNodeHost());
  const chart = doc.model.slides[5]?.elements.map((e) => chartData(doc.parts, e)).find(Boolean);
  if (
    !isDeepStrictEqual(chart?.categories, ['预约创建', '改期', '取消', '提醒']) ||
    !isDeepStrictEqual(chart?.series.find((s) => s.name === '周一')?.values, [4, 2, 2, 1]) ||
    !isDeepStrictEqual(chart?.series.find((s) => s.name === '周二')?.values, [5, 3, 3, 2])
  )
    failures.push('周例会图表的验收分组或通过数未更新');
  return failures;
}

function checkNoticeDocx(bytes: Buffer): string[] {
  const blocks = wordParagraphs(bytes);
  const at = (style: string) =>
    blocks
      .filter((block) => block.style === style)
      .map((block) => block.text.replace(/\s/g, ''))
      .join('\n');
  const failures: string[] = [];
  const required = {
    Letterhead: ['办公室'],
    DocumentNumber: ['办字〔2026〕1号'],
    Title: ['关于报送设备巡检台账的通知'],
    Recipient: ['各部门'],
    Signature: ['办公室'],
    Date: ['2026年10月30日'],
    Imprint: ['运维组', '办公室', '2026年10月30日']
  };
  for (const [style, values] of Object.entries(required))
    for (const value of values)
      if (!at(style).includes(value)) failures.push(`${style} 缺少 ${value}`);
  const body = at('Normal');
  for (const value of ['设备编号', '巡检结果', '责任人', '11月6日', '运维资料库', '陈宁', '6201'])
    if (!body.includes(value)) failures.push(`正文缺少 ${value}`);
  if (!/(17[:：]00|17时|17点|下午[五5][点时])/.test(body)) failures.push('正文缺少报送截止时刻');
  if (blocks.some((block) => /\[[^\]]+\]/.test(block.text))) failures.push('通知仍有模板填空');
  return failures;
}

function wordParagraphs(bytes: Buffer) {
  const xml = strFromU8(unzipSync(bytes)['word/document.xml'] ?? new Uint8Array());
  return [...xml.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)].map((match) => {
    const paragraph = match[0];
    const style = paragraph.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/)?.[1] ?? 'Normal';
    const text = [...paragraph.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)]
      .map((item) => item[1])
      .join('');
    return { style, text };
  });
}

function checkDocx(bytes: Buffer): string[] {
  return docxStructureFailures({
    blocks: wordParagraphs(bytes),
    plannedHeadings: ['产品方案', '背景', '方案', '结论']
  });
}

function checkXlsx(bytes: Buffer, template = false): string[] {
  const entries = unzipSync(bytes);
  const sheet = strFromU8(
    entries['xl/worksheets/sheet1.xml'] ??
      Object.entries(entries).find(([name]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))?.[1] ??
      new Uint8Array()
  );
  const shared = [
    ...strFromU8(entries['xl/sharedStrings.xml'] ?? new Uint8Array()).matchAll(
      /<si\b[\s\S]*?<\/si>/g
    )
  ].map((item) =>
    [...item[0].matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((text) => text[1]).join('')
  );
  const cells = [...sheet.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)].map((match) => {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    const address = attrs.match(/\br="([A-Z]+)(\d+)"/);
    const column = columnIndex(address?.[1] ?? 'A');
    const row = Number(address?.[2] ?? 0);
    const type = attrs.match(/\bt="([^"]+)"/)?.[1] ?? 'n';
    const formula = body.match(/<f[^>]*>([^<]*)<\/f>/)?.[1] ?? '';
    const raw = body.match(/<v>([^<]*)<\/v>/)?.[1] ?? '';
    const inline = [...body.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)]
      .map((item) => item[1])
      .join('');
    const value = type === 's' ? (shared[Number(raw)] ?? '') : inline || raw;
    return {
      cell: `${address?.[1] ?? 'A'}${row}`,
      row,
      column,
      value,
      rawValue: type === 's' ? value : raw,
      type,
      formula
    };
  });
  const expected = template
    ? [
        { cell: 'E4', value: 12000 },
        { cell: 'E5', value: 6000 },
        { cell: 'B10', value: 60000 },
        { cell: 'C10', value: 54000 },
        { cell: 'E10', value: 6000 }
      ]
    : [
        { cell: 'B4', value: 75 },
        { cell: 'B6', value: 67.5 }
      ];
  const calculated = calculateSheetCells(
    cells,
    expected.map((entry) => entry.cell)
  );
  const numberOf = (address: string): number | null => {
    const value = calculated.get(address)?.rawValue;
    if (value === undefined) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };
  const failures: string[] = [];
  const inputs = template
    ? { B4: 132000, C4: 120000, B5: 72000, C5: 66000 }
    : { B2: 120, B3: 45, B5: 0.1 };
  for (const [address, expectedValue] of Object.entries(inputs)) {
    const saved = cells.find((entry) => entry.cell === address);
    if (!saved || saved.formula || Number(saved.rawValue) !== expectedValue)
      failures.push(`输入值被修改或不是数值：${address}`);
  }
  for (const entry of expected) {
    const saved = cells.find((cell) => cell.cell === entry.cell);
    if (
      !saved ||
      saved.type === 'e' ||
      saved.rawValue === '' ||
      Math.abs(Number(saved.rawValue) - entry.value) > 1e-9
    )
      failures.push(`导出文件公式缓存未更新：${entry.cell}`);
  }
  if (template) {
    // Shipped results stay empty until the cells they read are filled in.
    const formulas = {
      E4: 'IF(COUNT(B4:C4)=2,B4-C4,"")',
      E5: 'IF(COUNT(B5:C5)=2,B5-C5,"")',
      B10: 'IF(COUNT(B4:B5)=2,B4-B5,"")',
      C10: 'IF(COUNT(C4:C5)=2,C4-C5,"")',
      E10: 'IF(COUNT(B10:C10)=2,B10-C10,"")'
    };
    for (const [address, formula] of Object.entries(formulas))
      if (cells.find((entry) => entry.cell === address)?.formula.replace(/^=/, '') !== formula)
        failures.push(`原模板公式被改写：${address}`);
    const labels = {
      A1: '月度经营对比表',
      A3: '经营项目',
      E3: '本期减上期',
      A4: '营业收入',
      A5: '商品成本',
      A10: '毛利'
    };
    for (const [address, value] of Object.entries(labels))
      if (cells.find((entry) => entry.cell === address)?.value !== value)
        failures.push(`原模板标签被改写：${address}`);
  }
  return [
    ...failures,
    ...xlsxStructureFailures({
      formulas: expected.map(({ cell }) => ({
        cell,
        formula: cells.find((entry) => entry.cell === cell)?.formula ?? '',
        recalculated: numberOf(cell)
      })),
      expected,
      overwrittenFormulaCells: []
    })
  ];
}

function columnIndex(letters: string): number {
  return [...letters].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0);
}

async function readDiagnosticRuntimeEvents(db: SqliteDatabase): Promise<{ event: unknown }[]> {
  const events: { event: unknown }[] = [];
  const mappings = (
    await db.query('SELECT DISTINCT runtime_session_id FROM agent_session_mappings')
  ).rows;
  for (const mapping of mappings) {
    const runtimeSessionId = mapping.runtime_session_id;
    if (typeof runtimeSessionId !== 'string' || !runtimeSessionId)
      throw new Error('diagnostic_runtime_session_id_invalid');
    let cursor = -1,
      pageSize = 16;
    for (;;) {
      let page;
      try {
        page = (
          await db.query(
            'SELECT seq,event FROM runtime_session_events WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?',
            [runtimeSessionId, cursor, pageSize]
          )
        ).rows;
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.includes('sqlite_result_limit') &&
          pageSize > 1
        ) {
          pageSize = Math.max(1, Math.floor(pageSize / 2));
          continue;
        }
        throw error;
      }
      if (!page.length) break;
      events.push(...page.map((row) => ({ event: row.event })));
      cursor = Number(page.at(-1)!.seq);
    }
  }

  return events;
}
