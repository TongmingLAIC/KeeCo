import './AppWeaveWorkspace.css';
import { useState, type ComponentProps } from 'react';
import type { CatalogWorkspace } from '@keeco/plugins/catalog/client';
import { Database, GitBranch, Globe, PackageCheck, ScrollText } from 'lucide-react';
import { Button, Select, TextArea } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  WorkspaceDialog,
  WorkspaceForm,
  SessionDraft,
  WorkspaceHome,
  SessionTabs,
  WorkspaceRow,
  WorkspaceTitle,
  ReceiptList,
  usePluginSession,
  fields,
  label,
  objects,
  type Fields,
  type Plan,
  type SessionReceipt
} from '@keeco/components/advanced/market/PluginSessionWorkspace';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { TaskMaterials, taskMaterials } from './TaskMaterials';

const names: Record<string, string> = {
  'appweave.capture': '网站录制',
  'appweave.database.probe': '只读结构探查',
  'appweave.database.import': '导入数据库结构',
  'appweave.context.prepare': '提取业务概念',
  'appweave.semantic.prepare': '实体映射',
  'appweave.skills.prepare': '技能开发',
  'appweave.tasks.list': '协作任务',
  'appweave.task.inspect': '查看任务',
  'appweave.task.read': '读取任务材料',
  'appweave.task.write': '提交任务材料',
  'appweave.task.collect': '收卷',
  'appweave.task.cancel': '取消任务',
  'appweave.evidence.read': '调用证据',
  'appweave.skills.export': '导出技能',
  'appweave.skills.install': '安装技能'
};
const stages: Record<string, [string, string, string]> = {
  record: ['网站录制', '只录制当前会话授权的网站标签。结束后回到会话停止采集并核对证据。', ''],
  evidence: ['采集覆盖与待补证', '先核对实际采集结果，缺少证据的操作不纳入交付。', 'record'],
  concepts: ['业务概念与依据', '从页面和接口证据中提取概念，不修改原数据。', 'evidence'],
  mapping: ['实体到表的映射', '核对候选字段的业务含义和证据。', 'concepts'],
  delivery: ['技能产出与验收', '按实际收卷结果核对技能及其运行限制。', 'mapping'],
  tasks: ['协作任务与记录', '仅展示所选会话的调用和任务。', ''],
  installed: ['安装后的授权状态', '新插件不会继承录制时的网站授权。', 'delivery'],
  verify: ['实际运行验证', '在原会话核对已授权网站的页面值与插件输出。', '']
};
const tasks: Record<string, string> = {
  capture: '网站录制',
  context: '业务概念',
  semantic: '实体映射',
  database: '数据库结构',
  skills: '技能产出'
};
const statuses: Record<string, string> = {
  preparing: '准备中',
  waiting_agent: '等待智能体',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消'
};
function taskTitle(value: unknown) {
  return copy(tasks[label(value)] ?? '协作任务');
}
function Metrics({ task }: { task: Fields }) {
  const detail = fields(task.detail);
  const keys: Record<string, string> = {
    tables: '可见表',
    entities: '实体',
    operations: '业务操作',
    version: '版本'
  };
  const metrics = Object.keys(keys).filter((k) => label(detail[k]));
  return (
    <div className="plugin-workspace-panel">
      <h3>{taskTitle(task.kind)}</h3>
      <p>
        {copy(statuses[label(task.state)] ?? '待核对')} · {label(task.id)}
      </p>
      {metrics.map((k) => (
        <p key={k}>
          {copy(keys[k]!)} · {label(detail[k])}
        </p>
      ))}
      {Array.isArray(detail.skills) &&
        detail.skills.map((s) => <strong key={label(s)}>{label(s)}</strong>)}
      {detail.samples === 'not_collected' && <p>{copy('未采集业务样例行。')}</p>}
      {detail.executable === false && (
        <StatusNotice tone="warning">{copy('产物尚未适配当前运行环境。')}</StatusNotice>
      )}
    </div>
  );
}

function CaptureStats({ task }: { task: Fields }) {
  const detail = fields(task.detail);
  const profiles = objects(detail.profiles);
  function sum(k: string) {
    return profiles.every((p) => typeof p[k] === 'number')
      ? profiles.reduce((acc, p) => acc + Number(p[k]), 0)
      : '—';
  }
  return (
    <dl className="plugin-capture-stats">
      {[
        ['记录', profiles.length],
        ['页面操作', sum('interactionCount')],
        ['网络事件', sum('networkEventCount')],
        ['状态', copy(statuses[label(task.state)] ?? '待核对')]
      ].map(([key, value]) => (
        <div key={key}>
          <dt>{copy(String(key))}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Coverage({ task }: { task: Fields }) {
  const detail = fields(task.detail);
  const profiles = objects(detail.profiles);
  return (
    <>
      {profiles.length > 0 && (
        <table className="plugin-workspace-grid">
          <thead>
            <tr>
              {['记录', '页面操作', '网络事件'].map((c) => (
                <th key={c}>{copy(c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {profiles.map((row, i) => (
              <tr key={i}>
                <td>{label(row.profileId) || i + 1}</td>
                <td>{label(row.interactionCount)}</td>
                <td>{label(row.networkEventCount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!!objects(detail.failures).length && (
        <StatusNotice tone="warning">{copy('存在未完成的采集，请检查调用证据。')}</StatusNotice>
      )}
    </>
  );
}

export default function AppWeaveWorkspace({ Header }: ComponentProps<CatalogWorkspace['Page']>) {
  const ws = usePluginSession('@keeco/plugins/appweave', Object.keys(names), { browser: true });
  const { view, receipts, params, change } = ws;
  const [plan, prepare] = useState<Plan>();
  const [reviewDraft, setReview] = useState({ session: '', value: '' });
  const review = reviewDraft.session === ws.sessionId ? reviewDraft.value : '';
  const host = ws.target;
  const panel = params.get('panel');
  const open = (panel: string) => change({ panel });
  const close = () => open('');
  const next = (view: string) => change({ view, panel: '', call: '' });
  const selected = receipts.find((r) => r.id === params.get('call'));
  const records = receipts.filter((r) => ['completed', 'succeeded'].includes(r.status));
  const model = taskMaterials(records);
  const mapping = model.links.find((item) => item.value === params.get('mapping'));
  const snapshots = records.flatMap((r) =>
    r.operation === 'appweave.tasks.list'
      ? objects(r.output.items)
      : r.output.kind
        ? [r.output]
        : []
  );
  const task = (kind: string) => snapshots.find((t) => t.kind === kind);
  const capture = task('capture');
  const skills = task('skills');
  const installed = records.find((r) => r.operation === 'appweave.skills.install');
  const stage = stages[view];
  const operations = Array.isArray(installed?.output.operations)
    ? installed.output.operations.map(label).filter(Boolean)
    : [];
  function request(title: string, prompt: string, ...operations: string[]) {
    prepare({
      title: copy(title),
      prompt: copy(prompt),
      operations: operations.map((s) => 'appweave.' + s)
    });
  }
  function inspect(receipt: SessionReceipt) {
    change({ panel: 'receipt', call: receipt.id });
  }
  const calls = (
    <ReceiptList
      table={view === 'tasks'}
      workspace={ws}
      names={names}
      onSelect={inspect}
      outcome={(r) => statuses[label(r.output.state)]}
    />
  );
  const authorize = () => open('website');
  const tabs = <SessionTabs workspace={ws} />;
  const action = (key: string) => {
    switch (key) {
      case 'record':
        return (
          <Button
            type="primary"
            onClick={() =>
              request(
                '网站录制',
                '请先核对当前会话中的授权网站标签。只录制我演示的操作，保留页面与接口证据，不要自动提交表单。',
                'capture'
              )
            }
          >
            {copy('在会话中录制')}
          </Button>
        );
      case 'evidence':
        return (
          <Button
            type="primary"
            onClick={() =>
              request(
                '提取业务概念',
                '只从已完成录制的页面和接口证据提取业务概念，列出依据和缺口。',
                'context.prepare',
                'task.read',
                'evidence.read',
                'task.inspect'
              )
            }
          >
            {copy('提取业务概念')}
          </Button>
        );
      case 'concepts':
        return (
          <Button type="primary" onClick={() => next('mapping')}>
            {copy('核对映射')}
          </Button>
        );
      case 'mapping':
        return (
          <Button type="primary" onClick={() => open('conflict')}>
            {copy('复核冲突')}
          </Button>
        );
      case 'delivery':
        return (
          <Button type="primary" onClick={() => open('install')}>
            {copy('检查安装范围')}
          </Button>
        );
      case 'installed':
        return (
          <Button type="primary" onClick={authorize}>
            {copy('核对网站授权')}
          </Button>
        );
      case 'tasks':
        return (
          <Button type="primary" onClick={ws.open}>
            {copy('回到会话')}
          </Button>
        );
      case 'verify':
        return (
          <Button type="primary" onClick={() => next('tasks')}>
            {copy('协作记录')}
          </Button>
        );
      default:
        return (
          <Button type="primary" onClick={() => open('sources')}>
            {copy('选择来源')}
          </Button>
        );
    }
  };
  return (
    <>
      <Header
        title={copy('灵玑织语')}
        back={{ label: copy('返回插件详情'), onBack: ws.back }}
        actions={
          <Button onClick={() => next(view === 'tasks' ? 'delivery' : 'tasks')}>
            {copy(view === 'tasks' ? '查看产物' : '协作任务')}
          </Button>
        }
        primaryAction={action(view)}
      />
      <section className="plugin-session-workspace appweave-workspace">
        {stage && ws.selector}
        {!stage ? (
          <WorkspaceHome
            key={ws.sessionId}
            workspace={ws}
            title={copy('业务模型')}
            description={copy('先核对来源与证据，再确认实体映射和交付范围。')}
            aside={
              <>
                {tabs}
                {capture && <Coverage task={capture} />}
              </>
            }
          >
            <WorkspaceRow
              title={copy('选择当前网站标签')}
              subtitle={copy('核对来源')}
              icon={<Globe size={17} />}
              onClick={() => open('sources')}
            />
            <WorkspaceRow
              title={copy('数据库结构')}
              subtitle={copy('只读探查')}
              icon={<Database size={17} />}
              onClick={() => open('database')}
            />
            <WorkspaceRow
              title={copy('业务模型')}
              subtitle={copy('证据与缺口')}
              icon={<GitBranch size={17} />}
              onClick={() => next('evidence')}
            />
            <WorkspaceRow
              title={copy('技能产出与验收')}
              icon={<PackageCheck size={17} />}
              onClick={() => next('delivery')}
            />
            <div className="plugin-workspace-actions">
              <Button onClick={() => open('sources')}>{copy('核对来源')}</Button>
              <Button type="primary" onClick={() => next('record')}>
                {copy('开始录制')}
              </Button>
            </div>
          </WorkspaceHome>
        ) : (
          <>
            <WorkspaceTitle
              title={copy(stage[0])}
              subtitle={
                view === 'evidence' && ws.session?.title ? ws.session.title : copy(stage[1])
              }
              back={copy(stage[2] ? stages[stage[2]]![0] : '返回会话与来源')}
              onBack={() => next(stage[2])}
            />
            {view === 'tasks' ? (
              <>
                {calls}
                <div className="plugin-workspace-actions">
                  <Button
                    onClick={() =>
                      request(
                        '读取协作任务',
                        '列出当前织语安装的协作任务和实际状态。',
                        'tasks.list'
                      )
                    }
                  >
                    {copy('在会话中读取任务')}
                  </Button>
                </div>
              </>
            ) : (
              <div
                className={
                  ['record', 'verify', 'delivery'].includes(view)
                    ? 'plugin-workspace-columns'
                    : 'plugin-stage-wide'
                }
              >
                <div>
                  {(view === 'record' || view === 'verify') && tabs}
                  {['record', 'evidence'].includes(view) && (
                    <>
                      {capture ? (
                        <>
                          {view === 'evidence' ? (
                            <CaptureStats task={capture} />
                          ) : (
                            <Metrics task={capture} />
                          )}
                          <Coverage task={capture} />
                          {view === 'evidence' && (
                            <StatusNotice tone="info">
                              {copy('先核对实际采集结果，缺少证据的操作不纳入交付。')}
                            </StatusNotice>
                          )}
                        </>
                      ) : (
                        <p>{copy('当前会话暂无采集结果。')}</p>
                      )}
                      <div className="plugin-workspace-actions">
                        <Button onClick={ws.open}>{copy('回到原会话')}</Button>
                        {view === 'record' ? (
                          <Button onClick={() => next('evidence')}>{copy('查看证据')}</Button>
                        ) : (
                          <Button onClick={() => next('record')}>{copy('继续录制')}</Button>
                        )}
                      </div>
                    </>
                  )}
                  {['concepts', 'mapping', 'delivery'].includes(view) && (
                    <>
                      {view === 'concepts' && (
                        <div className="appweave-concept-flow">
                          <WorkspaceRow
                            icon={<Globe size={18} />}
                            title={copy('网站录制')}
                            subtitle={
                              capture
                                ? String(objects(fields(capture.detail).profiles).length)
                                : '—'
                            }
                            onClick={() => next('evidence')}
                          />
                          <WorkspaceRow
                            icon={<GitBranch size={18} />}
                            title={copy('业务概念')}
                            subtitle={String(model.entities.length + model.operations.length)}
                            onClick={() => next('tasks')}
                          />
                          <WorkspaceRow
                            icon={<Database size={18} />}
                            title={copy('数据库结构')}
                            subtitle={label(fields(task('database')?.detail).tables) || '—'}
                            onClick={() => open('database')}
                          />
                          <WorkspaceRow
                            icon={<PackageCheck size={18} />}
                            title={copy('实体映射')}
                            subtitle={String(model.links.length)}
                            onClick={() => next('mapping')}
                          />
                        </div>
                      )}
                      <TaskMaterials
                        model={model}
                        view={view}
                        review={(mapping) => change({ panel: 'conflict', mapping })}
                      />
                      {snapshots
                        .filter((t) =>
                          view === 'delivery'
                            ? t.kind === 'skills'
                            : t.kind === 'context' || t.kind === 'semantic'
                        )
                        .map((t, i) => (
                          <Metrics key={i} task={t} />
                        ))}
                      <div className="plugin-workspace-actions">
                        <Button onClick={() => open('database')}>{copy('探查结构')}</Button>
                        {view === 'mapping' ? (
                          <Button
                            onClick={() =>
                              request(
                                '实体映射',
                                '依据已完成的概念模型和批准的数据库结构，列出候选字段及映射冲突，等待复核。',
                                'semantic.prepare',
                                'task.read',
                                'task.inspect'
                              )
                            }
                          >
                            {copy('准备映射')}
                          </Button>
                        ) : view === 'delivery' ? (
                          <Button
                            onClick={() =>
                              request(
                                '准备技能',
                                '仅为有证据的操作准备技能，核对缺口、收卷和可执行状态，不要安装。',
                                'skills.prepare',
                                'task.read',
                                'task.inspect'
                              )
                            }
                          >
                            {copy('准备技能')}
                          </Button>
                        ) : null}
                      </div>
                    </>
                  )}
                  {view === 'installed' && (
                    <>
                      <StatusNotice tone={installed ? 'success' : 'info'}>
                        {copy(
                          installed
                            ? '本次会话有安装记录，请在插件目录核对当前状态。'
                            : '当前会话暂无安装记录。'
                        )}
                      </StatusNotice>
                      {operations.length > 0 && (
                        <table className="plugin-workspace-grid">
                          <thead>
                            <tr>
                              <th>{copy('能力')}</th>
                              <th>{copy('目标网站')}</th>
                              <th>{copy('网站授权')}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {operations.map((operation, index) => (
                              <tr key={index}>
                                <td>{operation}</td>
                                <td>{host || copy('请在原会话核对授权网站。')}</td>
                                <td>
                                  <Button type="link" onClick={authorize}>
                                    {copy('确认网站授权')}
                                  </Button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </>
                  )}
                  {view === 'verify' && (
                    <Button onClick={ws.open}>{copy('在原会话核对实际运行结果')}</Button>
                  )}
                </div>
                {['record', 'verify', 'delivery'].includes(view) && (
                  <aside>
                    <h3>
                      <ScrollText size={18} />
                      {copy('调用证据')}
                    </h3>
                    {calls}
                  </aside>
                )}
              </div>
            )}
            <div className="plugin-workspace-actions">
              {view === 'evidence' && (
                <Button onClick={() => next('concepts')}>{copy('概念与实体')}</Button>
              )}
              {view === 'mapping' && (
                <Button onClick={() => next('delivery')}>{copy('技能产出与验收')}</Button>
              )}
              {view === 'delivery' && (
                <Button onClick={() => next('installed')}>{copy('安装后的授权状态')}</Button>
              )}
              {view === 'installed' && (
                <Button onClick={() => next('verify')}>{copy('实际运行验证')}</Button>
              )}
            </div>
          </>
        )}
        {panel && (
          <WorkspaceDialog
            drawer={panel === 'database' || panel === 'receipt'}
            title={copy(
              panel === 'sources'
                ? '选择采集来源'
                : panel === 'database'
                  ? '探查数据库结构'
                  : panel === 'conflict'
                    ? '映射冲突复核'
                    : panel === 'install'
                      ? '确认安装'
                      : panel === 'website'
                        ? '确认网站授权'
                        : '调用证据'
            )}
            footer={
              panel === 'database' ? (
                <>
                  <Button onClick={() => next('mapping')}>{copy('查看映射')}</Button>
                  <Button
                    type="primary"
                    onClick={() =>
                      request(
                        '探查数据库结构',
                        '请核对宿主已批准的数据源引用。只读探查表和字段结构，不读取业务样例行。',
                        'database.probe'
                      )
                    }
                  >
                    {copy('在会话中探查')}
                  </Button>
                </>
              ) : panel === 'receipt' && selected ? (
                <>
                  <Button onClick={ws.open}>{copy('查看原会话')}</Button>
                  <Button onClick={() => next('mapping')}>{copy('查看字段映射')}</Button>
                </>
              ) : null
            }
            onCancel={close}
          >
            <div className="plugin-workspace-draft">
              {panel === 'sources' && (
                <WorkspaceForm
                  description={copy('只使用已授权的来源，可从网站录制或数据库结构开始。')}
                  actions={
                    <>
                      <Button onClick={close}>{copy('取消')}</Button>
                      <Button type="primary" onClick={() => next('record')}>
                        {copy('录制网站')}
                      </Button>
                    </>
                  }
                >
                  <SessionTabs workspace={ws} compact />
                  <WorkspaceRow
                    title={copy('数据库结构')}
                    subtitle={copy('只读探查')}
                    icon={<Database size={20} />}
                    onClick={() => open('database')}
                  />
                  <StatusNotice tone="info">
                    {copy('只核对宿主批准的表和字段结构，不读取业务样例行。')}
                  </StatusNotice>
                </WorkspaceForm>
              )}
              {panel === 'database' && (
                <>
                  <StatusNotice tone="info">
                    {copy('只核对宿主批准的表和字段结构，不读取业务样例行。')}
                  </StatusNotice>
                  <dl className="plugin-stage-facts">
                    <div>
                      <dt>{copy('来源')}</dt>
                      <dd>{ws.session?.title || copy('原会话')}</dd>
                    </div>
                    <div>
                      <dt>{copy('探查范围')}</dt>
                      <dd>{copy('数据库结构')}</dd>
                    </div>
                  </dl>
                  {task('database') && <Metrics task={task('database')!} />}
                </>
              )}
              {panel === 'receipt' && selected && (
                <>
                  <dl className="plugin-stage-facts">
                    <div>
                      <dt>{copy('调用记录')}</dt>
                      <dd>{copy(names[selected.operation] ?? '协作任务')}</dd>
                    </div>
                    <div>
                      <dt>{copy('来源')}</dt>
                      <dd>{ws.session?.title || copy('原会话')}</dd>
                    </div>
                  </dl>
                  {selected.output.kind !== undefined && (
                    <>
                      <Metrics task={selected.output} />
                      <Coverage task={selected.output} />
                    </>
                  )}
                  {objects(selected.output.items).map((t, i) => (
                    <Metrics task={t} key={i} />
                  ))}
                </>
              )}
              {panel === 'conflict' && (
                <WorkspaceForm
                  description={copy('根据页面和接口证据，写明需要复核的字段和候选项。')}
                  actions={
                    <>
                      <Button onClick={ws.open}>{copy('查看原会话')}</Button>
                      <Button
                        type="primary"
                        disabled={!review.trim() || (!!model.links.length && !mapping)}
                        onClick={() =>
                          ws.draft(
                            copy('请结合现有证据复核以下字段映射，未验证的字段不要交付。') +
                              '\n' +
                              (mapping ? copy('候选') + ' · ' + mapping.value + '\n' : '') +
                              review.trim()
                          )
                        }
                      >
                        {copy('到会话中复核')}
                      </Button>
                    </>
                  }
                >
                  {model.links.length > 0 && (
                    <div className="plugin-stage-field">
                      <h3>
                        {copy('实体映射')}
                        {mapping && ' · ' + copy(mapping.verified ? '已验证' : '候选')}
                      </h3>
                      <Select
                        aria-label={copy('实体映射')}
                        placeholder={copy('实体映射')}
                        allowClear
                        value={mapping?.value}
                        options={[...new Set(model.links.map((item) => item.value))].map(
                          (value) => ({
                            value,
                            label: value
                          })
                        )}
                        onChange={(value?: string) => change({ mapping: value ?? '' })}
                      />
                    </div>
                  )}
                  <div className="plugin-stage-field">
                    <h3>{copy('复核意见')}</h3>
                    <TextArea
                      rows={2}
                      aria-label={copy('复核意见')}
                      value={review}
                      onChange={(e) => setReview({ session: ws.sessionId, value: e.target.value })}
                    />
                  </div>
                  <StatusNotice tone="info">
                    {copy('候选字段仍需结合页面与接口证据复核。')}
                  </StatusNotice>
                </WorkspaceForm>
              )}
              {panel === 'install' && (
                <>
                  {skills && <Metrics task={skills} />}
                  <StatusNotice tone="info">
                    {copy('只安装已通过验收且适配当前运行环境的技能。安装不会授予网页权限。')}
                  </StatusNotice>
                  <Button onClick={() => next('tasks')}>{copy('查看任务记录')}</Button>
                  <Button
                    type="primary"
                    onClick={() =>
                      request(
                        '确认安装',
                        '请先核对已完成收卷的技能、来源、验收和运行限制。等待我确认之后再安装，不要运行。',
                        'task.inspect',
                        'skills.install'
                      )
                    }
                  >
                    {copy('到会话中确认')}
                  </Button>
                </>
              )}
              {panel === 'website' && (
                <WorkspaceForm
                  description={copy('新插件不会继承录制时的网站授权。')}
                  actions={
                    <>
                      <Button onClick={close}>{copy('取消')}</Button>
                      <Button
                        type="primary"
                        onClick={() =>
                          ws.draft(
                            copy(
                              '核对我已授权的网站标签，只读验证已安装技能的实际结果。禁止提交和写入。'
                            ) + (host ? '\n' + copy('目标网站') + ' · ' + host : '')
                          )
                        }
                      >
                        {copy('到会话中验证')}
                      </Button>
                    </>
                  }
                >
                  <SessionTabs workspace={ws} compact />
                  <div className="plugin-stage-field">
                    <h3>{copy('网站授权')}</h3>
                    <span className="plugin-stage-readonly">
                      {copy('只在当前授权标签中核对结果，禁止网页写入。')}
                    </span>
                  </div>
                  <dl className="plugin-stage-facts">
                    <div>
                      <dt>{copy('目标网站')}</dt>
                      <dd>{host || '—'}</dd>
                    </div>
                    <div>
                      <dt>{copy('验证方式')}</dt>
                      <dd>{copy('只读验证')}</dd>
                    </div>
                  </dl>
                </WorkspaceForm>
              )}
            </div>
          </WorkspaceDialog>
        )}
        {plan && (
          <SessionDraft
            workspace={ws}
            plan={{
              ...plan,
              prompt: plan.prompt + (host ? '\n' + copy('目标网站') + ' · ' + host : '')
            }}
            onClose={() => prepare(undefined)}
          />
        )}
      </section>
    </>
  );
}
