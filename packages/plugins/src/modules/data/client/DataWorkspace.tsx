import './DataWorkspace.css';
import { useState, type ComponentProps } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { BookOpen, Calculator, ChartNetwork, History, Settings, Table } from 'lucide-react';
import { Button, Modal, Select, TextArea } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { CatalogWorkspace } from '@keeco/shared/pluginUI/catalogWorkspaces';
import {
  fields,
  label,
  objects,
  ReceiptList,
  workspaceModal,
  WorkspaceDialog,
  WorkspaceForm,
  SessionDraft,
  WorkspaceRow,
  WorkspaceTitle,
  usePluginSession,
  type PluginSession,
  type Plan,
  type Fields
} from '@keeco/components/advanced/market/PluginSessionWorkspace';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { DataSettings } from './DataSettings';
import ConnectedDataPage from './ConnectedDataPage';

const names: Record<string, string> = {
  'data.ingest': '接入资料',
  'data.addText': '接入文本',
  'data.sources': '已接入资料',
  'data.query': '分析资料',
  'data.sql': '只读查询',
  'data.graph.traverse': '实体关系',
  'data.workspace.history': '版本历史',
  'data.workspace.prepare': '准备版本',
  'data.build.verify': '验证版本',
  'data.build.status': '资料版本',
  'data.build.freeze': '冻结版本',
  'data.workspace.publish': '发布版本',
  'data.workspace.rollback': '回滚版本'
};

function queryView(operation: string) {
  if (operation === 'data.graph.traverse') return 'relations';
  if (operation === 'data.query' || operation === 'data.sql') return 'calculation';
  if (operation.startsWith('data.workspace.') || operation.startsWith('data.build.'))
    return 'history';
  return 'sources';
}

function QueryOutput({ output, view }: { output: Fields; view: string }) {
  const tables = Array.isArray(output.rows) ? [output] : objects(output.outputs);
  return (
    <>
      {(output.truncated || output.extractionTruncated || output.status === 'partial') && (
        <StatusNotice tone="warning">{copy('仅展示部分结果，请核对覆盖范围。')}</StatusNotice>
      )}
      {view === 'citations' ? (
        <div className="plugin-workspace-columns">
          <div>
            <h3>{copy('来源文件')}</h3>
            <table className="plugin-workspace-grid">
              <thead>
                <tr>
                  <th>{copy('来源')}</th>
                  <th>{copy('位置')}</th>
                </tr>
              </thead>
              <tbody>
                {objects(output.sources).map((e, index) => (
                  <tr key={index}>
                    <td>{label(e.name) || label(e.reference) || '—'}</td>
                    <td>{label(e.locator) || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {tables.length > 0 && (
              <>
                <h3>{copy('查询与精确计算')}</h3>
                <QueryOutput output={{ outputs: tables }} view="calculation" />
              </>
            )}
          </div>
          <aside>
            <h3>{copy('原文引用')}</h3>
            {objects(output.sources).map((e, index) => (
              <article className="plugin-workspace-panel" key={index}>
                <strong>
                  {label(e.reference) ||
                    [label(e.name), label(e.locator)].filter(Boolean).join(' · ')}
                </strong>
                {label(e.quote) && <p>{label(e.quote)}</p>}
              </article>
            ))}
          </aside>
        </div>
      ) : view === 'relations' ? (
        <>
          {objects(output.paths).map((path, index) => (
            <div className="data-relation" key={index}>
              <div className="plugin-workspace-panel">
                {objects(path.edges).map((edge, i) => (
                  <strong key={i}>
                    {[edge.subject, edge.relation, edge.object].map(label).join(' → ')}
                  </strong>
                ))}
              </div>
              <table className="plugin-workspace-grid">
                <thead>
                  <tr>
                    {['关系', '起点', '终点', '来源', '原文引用'].map((k) => (
                      <th key={k}>{copy(k)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {objects(path.edges).map((edge, i) => (
                    <tr key={i}>
                      <td>{label(edge.relation)}</td>
                      <td>{label(edge.subject)}</td>
                      <td>{label(edge.object)}</td>
                      <td>
                        {[label(fields(edge.evidence).name), label(fields(edge.evidence).locator)]
                          .filter(Boolean)
                          .join(' · ')}
                      </td>
                      <td>{label(fields(edge.evidence).quote)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </>
      ) : (
        <>
          {label(output.sql) && <pre>{label(output.sql)}</pre>}
          {objects(output.findings).map((f, index) => (
            <p key={index}>{label(f.statement)}</p>
          ))}
          {tables.map((table, index) => {
            const keys = Array.isArray(table.columns) ? table.columns.map(label) : [];
            return (
              <div className="plugin-workspace-panel" key={index}>
                {table.truncated === true && (
                  <StatusNotice tone="warning">
                    {copy('仅展示部分结果，请核对覆盖范围。')}
                  </StatusNotice>
                )}
                <table className="plugin-workspace-grid">
                  <thead>
                    <tr>
                      {keys.map((key) => (
                        <th key={key}>{key}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {objects(table.rows).map((row, i) => (
                      <tr key={i}>
                        {keys.map((key) => (
                          <td key={key}>{label((row.values ? fields(row.values) : row)[key])}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          })}
        </>
      )}
    </>
  );
}

function Versions({ ws, prepare }: { ws: PluginSession; prepare: (plan: Plan) => void }) {
  const records = ws.receipts.filter(
    (r) => queryView(r.operation) === 'history' && ['succeeded', 'completed'].includes(r.status)
  );
  const callId = ws.params.get('call');
  const latest = callId ? records.find((r) => r.id === callId) : records[0];
  const current = latest === records[0];
  const history = latest?.operation === 'data.workspace.history' ? latest.output : undefined;
  const build = latest?.output.buildId ? latest.output : undefined;
  const created = (value: unknown) => {
    const date = new Date(typeof value === 'number' ? value : label(value));
    return Number.isFinite(date.getTime()) ? formatDateTime(date.toISOString()) : '—';
  };
  const check = () =>
    prepare({
      title: copy('发布前验证'),
      drawer: true,
      summary: (
        <>
          <p>{copy('以下为所选会话中的版本记录。操作前需重新核对当前版本。')}</p>
          <dl className="plugin-stage-facts">
            <div>
              <dt>{copy('当前版本')}</dt>
              <dd>{label(history?.revisionId) || '—'}</dd>
            </div>
            <div>
              <dt>{copy('待发布版本')}</dt>
              <dd>{label(build?.buildId) || '—'}</dd>
            </div>
            <div>
              <dt>{copy('来源文件')}</dt>
              <dd>{label(build?.sourceCount) || '—'}</dd>
            </div>
            <div>
              <dt>{copy('状态')}</dt>
              <dd>{copy(build?.verified === true ? '验证通过' : '待核对')}</dd>
            </div>
          </dl>
        </>
      ),
      prompt: copy(
        '核对当前资料集合中待发布版本的来源、覆盖范围和访问权限。只验证，不冻结或发布。'
      ),
      operations: ['data.workspace.history', 'data.build.status', 'data.build.verify']
    });
  const load = () =>
    prepare({
      title: copy('版本历史'),
      prompt: copy('列出当前资料集合的版本历史、当前版本和保留状态，不修改任何版本。'),
      operations: ['data.workspace.history']
    });
  return (
    <>
      <WorkspaceTitle
        title={copy('资料版本')}
        subtitle={copy('以下为所选会话中的版本记录。操作前需重新核对当前版本。')}
        back={copy('返回已接入资料')}
        onBack={() => ws.show('sources')}
      />
      <div className="plugin-workspace-actions">
        <Button onClick={load}>{copy('读取版本历史')}</Button>
        <Button type="primary" onClick={check}>
          {copy('检查待发布版本')}
        </Button>
      </div>
      {latest?.operation === 'data.workspace.publish' && label(latest.output.id) && (
        <StatusNotice tone="success">
          {copy('新版本已发布')} · {label(latest.output.id)}
          {label(latest.output.createdAt) && ' · ' + created(latest.output.createdAt)}
        </StatusNotice>
      )}
      {latest?.operation === 'data.workspace.rollback' && label(latest.output.revisionId) && (
        <StatusNotice tone="success">
          {copy('已回滚到历史版本')} · {label(latest.output.revisionId)}
        </StatusNotice>
      )}
      {build && (
        <article className="plugin-workspace-panel">
          <h3>
            {copy(
              build.state === 'published'
                ? '已发布'
                : build.state === 'aborted'
                  ? '已取消'
                  : build.state === 'frozen'
                    ? '已冻结'
                    : build.verified
                      ? '验证通过'
                      : '准备版本'
            )}
          </h3>
          <p>
            {label(build.buildId)} · {copy('来源文件')}{' '}
            {label(build.sourceCount) ||
              (Array.isArray(build.generationIds) ? build.generationIds.length : '—')}
          </p>
          {build.verified === true && current && (
            <Button
              onClick={() =>
                prepare(
                  build.state === 'frozen'
                    ? {
                        title: copy('发布确认'),
                        description: copy('版本已冻结，发布前请在会话中再次核对资料来源。'),
                        summary: (
                          <dl className="plugin-stage-facts data-publish-facts">
                            <div>
                              <dt>{copy('待发布版本')}</dt>
                              <dd>{label(build.buildId)}</dd>
                            </div>
                            <div>
                              <dt>{copy('来源文件')}</dt>
                              <dd>
                                {label(build.sourceCount) ||
                                  (Array.isArray(build.generationIds)
                                    ? build.generationIds.length
                                    : '—')}
                              </dd>
                            </div>
                            <div>
                              <dt>{copy('状态')}</dt>
                              <dd>{copy('验证通过')}</dd>
                            </div>
                            <div>
                              <dt>{copy('冻结版本')}</dt>
                              <dd>{copy('已冻结')}</dd>
                            </div>
                          </dl>
                        ),
                        prompt: copy(
                          '再次核对已冻结的版本 {{id}} 与当前资料来源，并在我确认后发布。',
                          { id: label(build.buildId) }
                        ),
                        operations: ['data.build.status', 'data.workspace.publish']
                      }
                    : {
                        title: copy('冻结版本'),
                        prompt: copy('核对通过验证的版本 {{id}}，只冻结，不发布。', {
                          id: label(build.buildId)
                        }),
                        operations: ['data.build.verify', 'data.build.freeze']
                      }
                )
              }
            >
              {copy(build.state === 'frozen' ? '发布确认' : '冻结版本')}
            </Button>
          )}
        </article>
      )}
      {history && !current && (
        <Button onClick={() => ws.show('history')}>{copy('查看当前版本')}</Button>
      )}
      {latest &&
        (latest.operation === 'data.workspace.publish' ||
          latest.operation === 'data.workspace.rollback') && (
          <table className="plugin-workspace-grid">
            <thead>
              <tr>
                <th>{copy('版本')}</th>
                <th>{copy('操作')}</th>
                <th>{copy('更新时间')}</th>
                <th>{copy('状态')}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>{label(latest.output.revisionId) || label(latest.output.id) || '—'}</td>
                <td>{copy(names[latest.operation]!)}</td>
                <td>{created(latest.output.createdAt)}</td>
                <td>
                  <span className="plugin-status" data-tone="completed">
                    {copy('已完成')}
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        )}
      {history ? (
        <table className="plugin-workspace-grid">
          <thead>
            <tr>
              {['版本', '更新时间', '状态', '操作'].map((c) => (
                <th key={c}>{copy(c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {objects(history.revisions).map((revision) => (
              <tr key={label(revision.id)}>
                <td>{label(revision.id)}</td>
                <td>{created(revision.createdAt)}</td>
                <td>
                  <span
                    className="plugin-status"
                    data-tone={revision.id === history.revisionId ? 'completed' : 'history'}
                  >
                    {copy(
                      revision.id === history.revisionId
                        ? '当前版本'
                        : revision.state === 'published'
                          ? '已保留'
                          : '已清理'
                    )}
                  </span>
                </td>
                <td>
                  {current &&
                    revision.state === 'published' &&
                    revision.id !== history.revisionId && (
                      <Button
                        type="link"
                        onClick={() =>
                          prepare({
                            title: copy('回滚确认'),
                            description: copy(
                              '回滚会改变后续查询使用的版本。请在会话中核对草稿并确认。'
                            ),
                            summary: (
                              <dl className="plugin-stage-facts">
                                <div>
                                  <dt>{copy('当前版本')}</dt>
                                  <dd>{label(history.revisionId)}</dd>
                                </div>
                                <div>
                                  <dt>{copy('目标版本')}</dt>
                                  <dd>{label(revision.id)}</dd>
                                </div>
                                <div>
                                  <dt>{copy('更新时间')}</dt>
                                  <dd>{created(revision.createdAt)}</dd>
                                </div>
                              </dl>
                            ),
                            prompt: copy(
                              '先核对当前资料版本是否仍为 {{current}}，并检查目标版本 {{target}} 的保留和授权状态。待我确认之后再回滚。',
                              { current: label(history.revisionId), target: label(revision.id) }
                            ),
                            operations: ['data.workspace.history', 'data.workspace.rollback']
                          })
                        }
                      >
                        {copy('回滚')}
                      </Button>
                    )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : records.length ? (
        <>
          <h3>{copy('操作历史')}</h3>
          <ReceiptList
            table
            workspace={{ ...ws, receipts: records }}
            names={names}
            onSelect={(r) => ws.change({ call: r.id })}
          />
        </>
      ) : (
        <p>{copy('当前会话暂无版本历史。')}</p>
      )}
    </>
  );
}

function Ingest({ ws, close }: { ws: PluginSession; close: () => void }) {
  const [source, setSource] = useState('attachment');
  const [reference, setReference] = useState('');
  const attachment = source === 'attachment';
  return (
    <Modal
      {...workspaceModal}
      open
      title={copy('接入资料')}
      onCancel={close}
      cancelText={copy('取消')}
      okText={copy('到会话中确认')}
      okButtonProps={{
        disabled: !attachment && !reference.trim(),
        className: 'data-ingest-submit'
      }}
      onOk={() =>
        ws.draft(
          copy(
            attachment
              ? '只接入我在本次消息中选择的附件，先确认文件和表头。请勿自动发布版本。'
              : '只接入项目中的指定文件，核对路径和表头，不扫描其他文件，不自动发布版本。'
          ) + (reference.trim() ? '\n' + reference.trim() : ''),
          {
            cordis: { sourceNamespace: 'keeco-data', packageKey: 'keeco-data' },
            operations: ['data.ingest']
          }
        )
      }
    >
      <WorkspaceForm description={copy('选择会话附件或项目中的文件，不会自动扫描其他文件。')}>
        <div className="plugin-stage-field">
          <h3>{copy('来源')}</h3>{' '}
          <Select
            aria-label={copy('来源')}
            value={source}
            onChange={setSource}
            options={[
              { value: 'attachment', label: copy('会话附件') },
              { value: 'project', label: copy('项目文件') }
            ]}
          />
        </div>
        <div className="data-ingest-context">
          <Table size={20} aria-hidden />
          <div>
            <strong>{ws.session?.title || copy('新会话')}</strong>
            <p>{copy(attachment ? '在会话中选择附件并核对表头。' : '只读取你指定的项目文件。')}</p>
          </div>
        </div>
        <div className="plugin-stage-field">
          <h3>{copy(attachment ? '会话附件' : '项目文件')}</h3>{' '}
          <TextArea
            aria-label={copy(attachment ? '会话附件' : '项目文件')}
            rows={2}
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            placeholder={copy(attachment ? '附件名称和表头说明（可选）' : '项目内文件路径')}
          />
        </div>
        <StatusNotice tone="info">{copy('原文件会保留，接入后不会自动发布新版本。')}</StatusNotice>
      </WorkspaceForm>
    </Modal>
  );
}

export default function DataWorkspace({ Header }: ComponentProps<CatalogWorkspace['Page']>) {
  const ws = usePluginSession('@keeco/plugins/data', Object.keys(names));
  const { show, view } = ws;
  const navigate = useNavigate();
  const location = useLocation();
  const panel = ws.params.get('panel');
  const setPanel = (value: 'ingest' | 'settings' | '') =>
    navigate(capabilityHref(ws.params, { panel: value }, location.pathname), {
      replace: true,
      state: location.state
    });
  const [plan, prepare] = useState<Plan>();
  const sourcePage = view === 'sources';
  const evidence = view === 'citations' || view === 'relations';
  const output = ws.receipts.find(
    (r) =>
      (view === 'relations'
        ? r.operation === 'data.graph.traverse'
        : ['data.query', 'data.sql'].includes(r.operation)) &&
      (!ws.params.get('call') || r.id === ws.params.get('call')) &&
      ['succeeded', 'completed'].includes(r.status)
  )?.output;
  const query = () =>
    prepare({
      title: copy('会话查询'),
      prompt: copy('查看我有权使用的数据源，列出可查询的范围和原文依据。'),
      operations: ['data.sources', 'data.query', 'data.sql', 'data.graph.traverse']
    });
  const settings = (
    <Button icon={<Settings size={16} />} onClick={() => setPanel('settings')}>
      {copy('设置')}
    </Button>
  );
  return (
    <>
      <Header
        title={copy('灵玑织数')}
        back={{ onBack: ws.back, label: copy('返回插件详情') }}
        actions={
          <Button onClick={() => show(sourcePage ? 'history' : 'sources')}>
            {copy(sourcePage ? '版本历史' : '已接入资料')}
          </Button>
        }
        primaryAction={
          sourcePage ? (
            <Button type="primary" onClick={() => setPanel('ingest')}>
              {copy('接入资料')}
            </Button>
          ) : (
            settings
          )
        }
      />
      <section className="plugin-session-workspace data-workspace">
        {ws.selector}
        {sourcePage ? (
          <>
            <WorkspaceTitle
              title={copy('已接入资料')}
              subtitle={copy('只显示你明确接入的内容。')}
              back={copy('返回会话查询')}
              onBack={() => show('')}
            />
            <ConnectedDataPage workspace />
            <div className="plugin-workspace-panel">
              <h3>{copy('检索方式')}</h3>
              <p>{copy('关键词检索可用。使用语义检索需要配置向量模型并建立索引。')}</p>
              <Button type="link" onClick={() => setPanel('settings')}>
                {copy('设置语义检索')}
              </Button>
            </div>
          </>
        ) : view === 'history' ? (
          <Versions ws={ws} prepare={prepare} />
        ) : (
          <>
            <WorkspaceTitle
              title={copy(
                view === 'citations'
                  ? '核对引用'
                  : view === 'calculation'
                    ? '只读查询与金额核算'
                    : view === 'relations'
                      ? '实体关系'
                      : '会话查询'
              )}
              subtitle={ws.session?.title || copy('选择会话后查看相关记录。')}
              {...(view ? { back: copy('返回会话查询'), onBack: () => show('') } : {})}
            />
            <div className={evidence ? 'data-evidence' : 'plugin-workspace-columns'}>
              <div>
                {view ? (
                  output ? (
                    <QueryOutput output={output} view={view} />
                  ) : (
                    <p>{copy('当前会话暂无相关查询结果。')}</p>
                  )
                ) : (
                  <ReceiptList
                    workspace={ws}
                    names={names}
                    onSelect={(r) => ws.change({ call: r.id, view: queryView(r.operation) })}
                  />
                )}
                <div className="plugin-workspace-actions">
                  <Button onClick={ws.open}>{copy('查看原会话')}</Button>
                  <Button type="primary" onClick={query}>
                    {copy('在会话中查询')}
                  </Button>
                </div>
              </div>
              {!evidence ? (
                <aside>
                  <div className="plugin-workspace-card">
                    <WorkspaceRow
                      icon={<Table size={18} />}
                      title={copy('已接入资料')}
                      onClick={() => show('sources')}
                    />
                    <WorkspaceRow
                      icon={<BookOpen size={18} />}
                      title={copy('核对引用')}
                      onClick={() =>
                        ws.change({
                          view: 'citations',
                          call: view === 'calculation' ? (ws.params.get('call') ?? '') : ''
                        })
                      }
                    />
                    <WorkspaceRow
                      icon={<Calculator size={18} />}
                      title={copy('查询与精确计算')}
                      onClick={() =>
                        ws.change({
                          view: 'calculation',
                          call: view === 'citations' ? (ws.params.get('call') ?? '') : ''
                        })
                      }
                    />
                    <WorkspaceRow
                      icon={<ChartNetwork size={18} />}
                      title={copy('实体关系')}
                      onClick={() => show('relations')}
                    />
                    <WorkspaceRow
                      icon={<History size={18} />}
                      title={copy('版本历史')}
                      onClick={() => show('history')}
                    />
                  </div>
                </aside>
              ) : (
                <div className="plugin-workspace-actions">
                  <Button
                    type="link"
                    onClick={() =>
                      ws.change({
                        view: 'calculation',
                        call: view === 'citations' ? (ws.params.get('call') ?? '') : ''
                      })
                    }
                  >
                    {copy('查询与精确计算')}
                  </Button>
                  <Button
                    type="link"
                    onClick={() => show(view === 'citations' ? 'relations' : 'citations')}
                  >
                    {copy(view === 'citations' ? '实体关系' : '核对引用')}
                  </Button>
                </div>
              )}
            </div>
          </>
        )}
        {panel === 'settings' && (
          <WorkspaceDialog drawer title={copy('语义检索设置')} onCancel={() => setPanel('')}>
            <div className="plugin-workspace-draft data-settings-draft">
              <p>{copy('关键词检索可用。使用语义检索需要配置向量模型并建立索引。')}</p>
              <DataSettings close={() => setPanel('')} />
            </div>
          </WorkspaceDialog>
        )}
        {sourcePage && panel === 'ingest' && <Ingest ws={ws} close={() => setPanel('')} />}
        {plan && (
          <SessionDraft
            workspace={ws}
            plan={plan}
            selection={{
              cordis: { sourceNamespace: 'keeco-data', packageKey: 'keeco-data' },
              operations: plan.operations
            }}
            onClose={() => prepare(undefined)}
          />
        )}
      </section>
    </>
  );
}
