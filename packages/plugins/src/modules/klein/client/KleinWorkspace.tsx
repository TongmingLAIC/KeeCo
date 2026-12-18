import { useState, type ComponentProps } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { FolderGit2, GitBranch, Globe, PackageCheck, ScrollText } from 'lucide-react';
import { Button, Select } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { CatalogWorkspace } from '@keeco/plugins/catalog/client';
import {
  WorkspaceHome,
  SessionTabs,
  WorkspaceDialog,
  WorkspaceForm,
  SessionDraft,
  ReceiptList,
  WorkspaceRow,
  WorkspaceTitle,
  type Plan,
  type PluginSession,
  type Fields,
  usePluginSession,
  label,
  fields,
  objects
} from '@keeco/components/advanced/market/PluginSessionWorkspace';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import WorkflowSteps from './WorkflowSteps';
import { cardModel, type CardNode } from './workflowCardModel';
import './workflowSteps.css';
import './KleinWorkspace.css';

const names: Record<string, string> = {
  'klein.inspect': '查看项目',
  'klein.draft': '任务图草稿',
  'klein.observe': '采集页面证据',
  'klein.validate': '校验任务图',
  'klein.compile': '编译插件',
  'klein.rehearse': '演练',
  'klein.install': '安装插件',
  run_workflow: '正式运行'
};
const stages: Record<string, string> = {
  graph: '任务图草稿',
  compile: '校验与编译',
  trial: '演练步骤',
  installed: '安装与运行范围',
  run: '运行与接管',
  records: '执行记录',
  result: '结果回读'
};
const gapLabels: Record<string, string> = {
  request: '接口契约',
  source: '源码证据',
  page: '页面证据',
  network: '响应结构证据',
  identity: '身份接口'
};

function ProjectScope({
  ws,
  selected,
  compact = false,
  choose
}: {
  ws: PluginSession;
  selected: string;
  compact?: boolean;
  choose: (id: string) => void;
}) {
  const { user } = useAuth();
  const query = useQuery({
    queryKey: ['klein-projects', authSubjectId(user), user?.tenantId],
    queryFn: ({ signal }) =>
      apiGet<{ projects: { id: string; name: string; lifecycle: string }[] }>('/api/v1/projects', {
        signal
      }),
    enabled: !!user,
    retry: false
  });
  return (
    <>
      <div className="plugin-workspace-panel">
        <h3>
          <FolderGit2 size={18} />
          {copy('项目目录')}
        </h3>
        <Select
          showSearch
          optionFilterProp="label"
          allowClear
          aria-label={copy('选择项目')}
          placeholder={copy('选择项目')}
          loading={query.isFetching}
          options={
            query.data?.projects
              .filter((p) => p.lifecycle === 'active')
              .map((p) => ({ value: p.id, label: p.name })) ?? []
          }
          value={selected || undefined}
          onChange={(id?: string) => choose(id ?? '')}
        />
        {query.isError && (
          <StatusNotice
            tone="warning"
            actions={<Button onClick={() => void query.refetch()}>{copy('重试')}</Button>}
          >
            {copy('项目读取失败')}
          </StatusNotice>
        )}
      </div>
      <SessionTabs workspace={ws} compact={compact} />
    </>
  );
}

function GeneratedPlugins() {
  const { user } = useAuth();
  const language = useInterfaceLanguage();
  const go = useNavigate();
  const query = useQuery({
    queryKey: ['klein-generated', authSubjectId(user), user?.tenantId],
    queryFn: ({ signal }) =>
      apiGet<{
        packages: { generatedBy?: string; name: unknown; packageKey: string; digest: string }[];
      }>('/api/v1/standard-plugins/packages', { signal }),
    enabled: !!user,
    retry: false
  });
  const generated = query.data?.packages.filter((p) => p.generatedBy === 'Klein') ?? [];
  return (
    <div className="plugin-workspace-card">
      <h3>{copy('生成的插件')}</h3>
      {query.isError ? (
        <Button onClick={() => void query.refetch()}>{copy('重试')}</Button>
      ) : (
        generated.map((pkg) => (
          <WorkspaceRow
            key={pkg.digest}
            title={
              label(fields(pkg.name)[language]) ||
              label(fields(pkg.name)['zh-CN']) ||
              label(pkg.name) ||
              pkg.packageKey
            }
            onClick={() => go('/market/plugins?plugin=' + encodeURIComponent(pkg.packageKey))}
          />
        ))
      )}
      {!query.isPending && !query.isError && !generated.length && <p>{copy('尚无生成的插件。')}</p>}
    </div>
  );
}

function Gaps({ gaps }: { gaps: Fields[] }) {
  return (
    <>
      {gaps.map((gap, i) => {
        const op = fields(gap.operation);
        const path = label(op.path ?? gap.path).split(/[?#]/)[0];
        return (
          <article className="plugin-workspace-panel" key={i}>
            <strong>
              {label(gap.node)} · {copy(gapLabels[label(gap.kind)] ?? '待补证')}
            </strong>
            {path && (
              <code>
                {label(op.method ?? gap.method)} {path}
              </code>
            )}
            {objects(gap.locations).map((l, j) => (
              <code key={j}>
                {label(l.path)} · {label(l.start)}
              </code>
            ))}
          </article>
        );
      })}
    </>
  );
}

function Graph({ draft, onMissing }: { draft: Fields; onMissing: () => void }) {
  const gaps = objects(draft.missing);
  const nodes: CardNode[] = objects(fields(draft.workflow).nodes).flatMap((row) => {
    if (!label(row.id)) return [];
    return [
      {
        id: label(row.id),
        depends_on: Array.isArray(row.depends_on) ? row.depends_on.map(label) : [],
        ...(row.type === 'read' || row.type === 'form' ? { type: row.type } : {}),
        ...(label(row.tool) ? { tool: label(row.tool) } : {}),
        ...(label(fields(row.verify).tool) ? { verify: label(fields(row.verify).tool) } : {}),
        state: gaps.some((g) => g.node === row.id) ? 'awaiting_evidence' : 'draft'
      }
    ];
  });
  if (!nodes.length) return <p>{copy('当前会话暂无任务图草稿。')}</p>;
  return (
    <WorkflowSteps
      nodes={nodes}
      renderDetails={(node) => <Gaps gaps={gaps.filter((g) => g.node === node.id)} />}
      renderAction={(node) =>
        node.state === 'awaiting_evidence' ? (
          <Button onClick={onMissing}>{copy('补充页面证据')}</Button>
        ) : null
      }
    />
  );
}

export default function KleinWorkspace({ Header }: ComponentProps<CatalogWorkspace['Page']>) {
  const ws = usePluginSession('@keeco/plugins/klein', Object.keys(names), { browser: true });
  const { view, show, params, receipts, change } = ws;
  const [project, choose] = useState('');
  const host = ws.target;
  const [plan, prepare] = useState<Plan>();
  const go = useNavigate();
  const generated = params.get('generated');
  const panel = params.get('panel');
  const open = (panel: string) => change({ panel });
  const next = (view: string) => change({ panel: '', view, call: '' });
  function request(op: string, prompt: string, ...extra: string[]) {
    const ops = [op, ...extra];
    prepare({
      title: copy(names[op]!),
      prompt:
        copy(prompt) +
        (host ? '\n' + copy('目标网站') + ' · ' + host : '') +
        (project && op !== 'run_workflow' ? '\n' + copy('项目') + ' · ' + project : ''),
      operations: ops
    });
  }
  const records = receipts.filter((r) => ['completed', 'succeeded'].includes(r.status));
  const selected = receipts.find((r) => r.id === params.get('call'));
  const read = (op: string) =>
    selected?.operation === op
      ? ['completed', 'succeeded'].includes(selected.status)
        ? selected.output
        : {}
      : (records.find((r) => r.operation === op)?.output ?? {});
  const draft = read('klein.draft');
  const compiled = read('klein.compile');
  const trial = read('klein.rehearse');
  const installed = read('klein.install');
  const inspection = read('klein.inspect');
  const gaps = objects(draft.missing);
  const run =
    selected?.operation === 'run_workflow'
      ? selected
      : receipts.find((r) => r.operation === 'run_workflow');
  const model = run
    ? cardModel({
        identity: run.operation,
        tool: run.tool,
        status: run.status === 'succeeded' || run.status === 'completed' ? 'succeeded' : 'unknown',
        result: run.output
      })
    : null;
  const trialSteps = objects(trial.steps);
  const review = () =>
    request(
      'run_workflow',
      '请只回读上次操作的结果，并核对目标网站和已有记录。如果不能确定结果，请停下，不要再次提交。'
    );
  const scope = <ProjectScope ws={ws} selected={project} choose={choose} />;
  const graph = <Graph draft={draft} onMissing={() => open('missing')} />;
  const recordList = (
    <ReceiptList
      table={view === 'records' || view === 'result'}
      workspace={ws}
      names={names}
      outcome={(r) => {
        if (r.operation === 'run_workflow') {
          if (r.output.status === 'waiting_user') return '等待原网页接管';
          if (r.output.status !== 'completed') return '结果待核对';
        }
        if (
          r.operation === 'klein.rehearse' &&
          objects(r.output.steps).some((step) => step.status === 'ready_to_write')
        )
          return '写入前停止';
        return undefined;
      }}
      onSelect={(r) =>
        change({
          call: r.id,
          view:
            r.operation === 'run_workflow'
              ? 'result'
              : r.operation === 'klein.rehearse'
                ? 'trial'
                : r.operation === 'klein.install'
                  ? 'installed'
                  : r.operation === 'klein.validate' || r.operation === 'klein.compile'
                    ? 'compile'
                    : 'graph'
        })
      }
    />
  );
  const outcome = model ? (
    <>
      <StatusNotice tone={model.headline === 'completed' ? 'success' : 'warning'}>
        {copy(
          model.headline === 'waiting_user'
            ? '等待原网页接管'
            : model.headline === 'completed'
              ? '执行完成'
              : '结果待核对，请勿重复提交。'
        )}
      </StatusNotice>
      {model.missing.length > 0 && <p>{model.missing.join(' · ')}</p>}
      <WorkflowSteps nodes={model.nodes} />
    </>
  ) : (
    <p>{copy('当前会话暂无执行记录。')}</p>
  );
  const handoff = (
    <>
      <p>{copy('安装不会自动运行。正式执行前需核对当前标签、输入和写入范围。')}</p>
      <SessionTabs workspace={ws} />
      <dl className="plugin-stage-facts">
        <div>
          <dt>{copy('目标网站')}</dt>
          <dd>{host || '—'}</dd>
        </div>
        <div>
          <dt>{copy('网站授权')}</dt>
          <dd>{label(installed.websiteOrigin) || copy('待核对')}</dd>
        </div>
      </dl>
      <StatusNotice tone="warning">
        {copy('请在原网站自行登录和核对表单。确认结果前不要再次提交。')}
      </StatusNotice>
      <>
        {model?.waitingForm && (
          <Button
            onClick={() =>
              go(
                '/session/' +
                  encodeURIComponent(ws.sessionId) +
                  '?browserResource=' +
                  encodeURIComponent(model.waitingForm!.resourceId)
              )
            }
          >
            {copy('接管原网页')}
          </Button>
        )}
        <Button onClick={review}>{copy('已处理，核对结果')}</Button>
      </>
    </>
  );
  const title = stages[view];
  return (
    <>
      <Header
        title={copy('灵玑拓镜')}
        back={{
          label: copy('返回插件详情'),
          onBack: generated
            ? () => go('/market/plugins?plugin=' + encodeURIComponent(generated))
            : ws.back
        }}
        actions={
          <Button onClick={() => next(view === 'records' ? 'graph' : 'records')}>
            {copy(view === 'records' ? '查看任务图' : '执行记录')}
          </Button>
        }
        primaryAction={
          <Button
            type="primary"
            onClick={() =>
              open(
                view === 'graph'
                  ? 'missing'
                  : view === 'trial'
                    ? 'install'
                    : view === 'installed'
                      ? 'target'
                      : 'scope'
              )
            }
          >
            {copy(
              view === 'graph'
                ? '补充证据'
                : view === 'trial'
                  ? '检查安装范围'
                  : view === 'installed'
                    ? '选择网站并使用'
                    : '授权范围'
            )}
          </Button>
        }
      />
      <section className="plugin-session-workspace klein-workspace">
        {title && ws.selector}
        {!title ? (
          <WorkspaceHome
            key={ws.sessionId}
            workspace={ws}
            title={copy('任务图草稿')}
            description={copy('核对项目和网站标签，分步检查读取、填写、提交和结果回读。')}
            aside={
              <>
                {scope}
                <GeneratedPlugins />
              </>
            }
          >
            <WorkspaceRow
              icon={<Globe size={18} />}
              title={copy('授权项目与网站')}
              onClick={() => open('scope')}
            />
            <WorkspaceRow
              icon={<GitBranch size={18} />}
              title={copy('任务图草稿')}
              onClick={() => show('graph')}
            />
            <WorkspaceRow
              icon={<PackageCheck size={18} />}
              title={copy('校验与编译')}
              onClick={() => show('compile')}
            />
            <WorkspaceRow
              icon={<ScrollText size={18} />}
              title={copy('运行与接管')}
              onClick={() => show('run')}
            />
            <div className="plugin-workspace-actions">
              <Button onClick={() => open('sources')}>{copy('查看来源')}</Button>
              <Button
                type="primary"
                onClick={() =>
                  request(
                    'klein.draft',
                    '根据已授权的项目和网页证据起草任务图，列出待补证的步骤。先不要写入或安装。'
                  )
                }
              >
                {copy('起草任务图')}
              </Button>
            </div>
          </WorkspaceHome>
        ) : (
          <>
            <WorkspaceTitle
              title={copy(
                view === 'trial' && trialSteps.some((step) => step.status === 'ready_to_write')
                  ? '演练已停在首次写入前'
                  : panel === 'handoff'
                    ? '接管原网页'
                    : view === 'result'
                      ? '执行记录'
                      : title
              )}
              subtitle={ws.session?.title || copy('会话与项目')}
              back={copy('返回会话与项目')}
              onBack={() => next('')}
            />
            {view === 'graph' && (
              <>
                {graph}
                <div className="plugin-workspace-actions">
                  <Button onClick={() => open('sources')}>{copy('查看来源')}</Button>
                  <Button onClick={() => open('missing')}>{copy('缺失证据')}</Button>
                  <Button type="primary" onClick={() => next('compile')}>
                    {copy('校验与编译')}
                  </Button>
                </div>
              </>
            )}
            {view === 'compile' && (
              <>
                <div className="plugin-workspace-panel">
                  <h3>{copy('流程校验')}</h3>
                  {label(compiled.compiledPluginId) ? (
                    <p>
                      {copy('已编译')} · {label(compiled.compiledPluginId)}
                    </p>
                  ) : (
                    <p>{copy('当前会话暂无编译产物。')}</p>
                  )}
                  <p>
                    {copy('编译只检查结构和依赖。演练会实际读取并填写网页，在首次写入前停止。')}
                  </p>
                </div>
                {graph}
                <div className="plugin-workspace-actions">
                  <Button onClick={() => open('sources')}>{copy('查看源码')}</Button>
                  <Button
                    onClick={() =>
                      request(
                        'klein.validate',
                        '校验任务图的节点、依赖和接口证据。通过后编译插件，不运行。',
                        'klein.compile'
                      )
                    }
                  >
                    {copy('在会话中校验')}
                  </Button>
                  <Button type="primary" onClick={() => next('trial')}>
                    {copy('查看演练')}
                  </Button>
                </div>
              </>
            )}
            {view === 'trial' && (
              <>
                <div className="plugin-workspace-columns klein-trial">
                  <div>
                    <SessionTabs workspace={ws} />
                    <StatusNotice
                      tone={
                        trialSteps.some((step) => step.status === 'ready_to_write')
                          ? 'warning'
                          : 'info'
                      }
                    >
                      {copy('演练涉及真实页面。首次写入前必须停止，提交前请核对原网页。')}
                    </StatusNotice>
                  </div>
                  <aside>
                    <h3>{copy('演练步骤')}</h3>
                    {trialSteps.length ? (
                      <table className="plugin-workspace-grid">
                        <thead>
                          <tr>
                            <th>{copy('步骤')}</th>
                            <th>{copy('状态')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {trialSteps.map((s, i) => (
                            <tr key={i} data-step={label(s.status)}>
                              <td>{label(s.id)}</td>
                              <td>
                                {copy(
                                  s.status === 'completed'
                                    ? '已完成'
                                    : s.status === 'ready_to_write'
                                      ? '写入前停止'
                                      : s.status === 'skipped'
                                        ? '已跳过'
                                        : '待核对'
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <p>{copy('当前会话暂无演练步骤。')}</p>
                    )}
                  </aside>
                </div>
                <div className="plugin-workspace-actions">
                  <Button onClick={() => next('installed')}>{copy('安装与运行范围')}</Button>
                  <Button
                    onClick={() =>
                      request(
                        'klein.rehearse',
                        '请核对当前编译产物和网站授权，确认后再演练。只读取和填表，在首次写入之前停止。'
                      )
                    }
                  >
                    {copy('到会话中演练')}
                  </Button>
                </div>
              </>
            )}
            {view === 'installed' && (
              <>
                <StatusNotice tone={installed.websiteOrigin ? 'success' : 'info'}>
                  {copy('安装不会自动运行。正式执行前需核对当前标签、输入和写入范围。')}
                </StatusNotice>
                <table className="plugin-workspace-grid">
                  <thead>
                    <tr>
                      {['网站授权', '目标网站', '操作'].map((k) => (
                        <th key={k}>{copy(k)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>{label(installed.websiteOrigin) || copy('请在原会话核对授权网站。')}</td>
                      <td>{host || copy('待核对')}</td>
                      <td>
                        <Button type="link" onClick={() => open('target')}>
                          {copy('核对网页与任务')}
                        </Button>
                      </td>
                    </tr>
                  </tbody>
                </table>
                <GeneratedPlugins />
                <div className="plugin-workspace-actions">
                  <Button onClick={() => next('run')}>{copy('运行与接管')}</Button>
                </div>
              </>
            )}
            {view === 'records' && (
              <>
                {recordList}
                <GeneratedPlugins />
              </>
            )}
            {(view === 'run' || view === 'result') && (
              <>
                {view === 'result' ? (
                  <WorkspaceDialog
                    drawer
                    title={copy('结果回读')}
                    onCancel={() => next('records')}
                    footer={
                      <>
                        <Button onClick={() => change({ view: 'run', panel: 'handoff' })}>
                          {copy('原网页核对')}
                        </Button>
                        <Button type="primary" onClick={review}>
                          {copy('核对结果')}
                        </Button>
                      </>
                    }
                  >
                    <div className="plugin-workspace-draft klein-workspace">{outcome}</div>
                  </WorkspaceDialog>
                ) : (
                  <div className="plugin-workspace-columns">
                    <div>
                      {outcome}
                      <div className="plugin-workspace-actions">
                        <Button onClick={() => open('handoff')}>{copy('原网页核对')}</Button>
                        <Button onClick={review}>{copy('核对结果')}</Button>
                      </div>
                    </div>
                    <aside>{panel === 'handoff' ? handoff : <SessionTabs workspace={ws} />}</aside>
                  </div>
                )}
                {recordList}
              </>
            )}
          </>
        )}
        {panel && panel !== 'handoff' && (
          <WorkspaceDialog
            drawer={panel === 'sources' || panel === 'missing'}
            title={copy(
              panel === 'scope'
                ? '授权项目与网站'
                : panel === 'sources'
                  ? '来源与接口'
                  : panel === 'install'
                    ? '安装确认'
                    : panel === 'target'
                      ? '核对网页与任务'
                      : '缺失证据'
            )}
            footer={
              panel === 'sources' || panel === 'missing' ? (
                <>
                  <Button onClick={() => next('graph')}>{copy('返回任务图')}</Button>
                  {panel === 'sources' ? (
                    <Button type="primary" onClick={() => open('scope')}>
                      {copy('核对授权')}
                    </Button>
                  ) : (
                    <Button
                      type="primary"
                      onClick={() =>
                        request(
                          'klein.observe',
                          '在当前授权标签页用已有记录核对缺失的页面字段和接口结果，不创建新记录。'
                        )
                      }
                    >
                      {copy('补充页面证据')}
                    </Button>
                  )}
                </>
              ) : null
            }
            onCancel={() => open('')}
          >
            <div className="plugin-workspace-draft">
              {panel === 'scope' && (
                <WorkspaceForm
                  description={copy('请确认本次分析的项目范围和执行任务的网站。')}
                  actions={
                    <>
                      <Button onClick={() => open('')}>{copy('取消')}</Button>
                      <Button
                        type="primary"
                        onClick={() =>
                          request(
                            'klein.inspect',
                            '只检查指定项目的前端结构与接口来源。先确认项目目录及访问授权。'
                          )
                        }
                      >
                        {copy('检查项目')}
                      </Button>
                    </>
                  }
                >
                  <ProjectScope ws={ws} selected={project} choose={choose} compact />
                  <StatusNotice tone="info">
                    {copy('项目分析不会自动提交网页操作。网页写入需要单独确认。')}
                  </StatusNotice>
                </WorkspaceForm>
              )}
              {(panel === 'sources' || panel === 'missing') && (
                <>
                  <p>{ws.session?.title || copy('任务图草稿')}</p>
                  <h3>{copy('缺失证据')}</h3>
                  {gaps.length ? <Gaps gaps={gaps} /> : <p>{copy('当前草稿暂无待补证记录。')}</p>}
                  {panel === 'sources' && objects(inspection.interfaces).length > 0 && (
                    <table className="plugin-workspace-grid">
                      <thead>
                        <tr>
                          <th>{copy('方法')}</th>
                          <th>{copy('接口')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {objects(inspection.interfaces).map((row, i) => (
                          <tr key={i}>
                            <td>{label(row.method)}</td>
                            <td>{label(row.path).split(/[?#]/)[0]}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  <StatusNotice tone="info">
                    {copy('项目分析不会自动提交网页操作。网页写入需要单独确认。')}
                  </StatusNotice>
                  {panel === 'sources' &&
                    objects(fields(draft.catalog).tools).map((tool, i) => (
                      <p key={i}>{label(tool.name)}</p>
                    ))}
                </>
              )}
              {panel === 'install' && (
                <WorkspaceForm
                  description={copy('核对编译产物、演练和写入范围。安装不会自动运行。')}
                  actions={
                    <>
                      <Button onClick={() => next('graph')}>{copy('查看任务图')}</Button>
                      <Button
                        type="primary"
                        onClick={() =>
                          request(
                            'klein.install',
                            '核对已编译的插件、演练结果和安装范围。仅在我确认后安装，不要运行。'
                          )
                        }
                      >
                        {copy('到会话中确认')}
                      </Button>
                    </>
                  }
                >
                  <dl className="plugin-stage-facts">
                    <div>
                      <dt>{copy('编译插件')}</dt>
                      <dd>{label(compiled.compiledPluginId) || '—'}</dd>
                    </div>
                    <div>
                      <dt>{copy('目标网站')}</dt>
                      <dd>{host || '—'}</dd>
                    </div>
                    <div>
                      <dt>{copy('演练步骤')}</dt>
                      <dd>{trialSteps.length || '—'}</dd>
                    </div>
                    <div>
                      <dt>{copy('来源')}</dt>
                      <dd>{ws.session?.title || copy('原会话')}</dd>
                    </div>
                  </dl>
                  {trialSteps.some((step) => step.status === 'ready_to_write') && (
                    <StatusNotice tone="info">{copy('写入前停止')}</StatusNotice>
                  )}
                  {trial.status !== 'rehearsed' && (
                    <StatusNotice tone="warning">{copy('当前会话尚未确认演练结果。')}</StatusNotice>
                  )}
                </WorkspaceForm>
              )}
              {panel === 'target' && (
                <WorkspaceForm
                  description={copy('正式执行会进入原网站，首次写入前需由你接管。')}
                  actions={
                    <>
                      <Button onClick={() => open('')}>{copy('取消')}</Button>{' '}
                      <Button
                        type="primary"
                        onClick={() =>
                          request(
                            'run_workflow',
                            '核对当前会话已授权的网站与任务，再填写网页。到达写入步骤前请暂停，等我接管并核对。'
                          )
                        }
                      >
                        {copy('到会话中确认')}
                      </Button>
                    </>
                  }
                >
                  <SessionTabs workspace={ws} compact />
                  <div className="plugin-stage-field">
                    <h3>{copy('网站授权')}</h3>
                    <span className="plugin-stage-readonly">
                      {label(installed.websiteOrigin) || copy('待核对')}
                    </span>
                  </div>
                  <div className="plugin-stage-field">
                    <h3>{copy('原会话')}</h3>
                    <span className="plugin-stage-readonly">
                      {ws.session?.title || copy('待核对')}
                    </span>
                  </div>
                  <StatusNotice tone="info">{copy('选择标签不会授予网站权限。')}</StatusNotice>
                </WorkspaceForm>
              )}
            </div>
          </WorkspaceDialog>
        )}
        {plan && (
          <SessionDraft
            workspace={
              plan.operations.includes('run_workflow') ? { ...ws, packageKey: generated ?? '' } : ws
            }
            plan={plan}
            onClose={() => prepare(undefined)}
          />
        )}
      </section>
    </>
  );
}
