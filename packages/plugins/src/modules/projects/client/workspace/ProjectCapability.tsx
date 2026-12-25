import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, CircleAlert, RefreshCw } from 'lucide-react';
import {
  Button,
  Checkbox,
  Disclosure,
  IconButton,
  MultilineInput,
  Select,
  StatusNotice,
  TextInput
} from '@keeco/components/basic';
import { createClientIdempotencyKey } from '@keeco/shared/api';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { formatDateTime } from '@keeco/shared/dateTime';
import {
  capabilityApi,
  type CapabilityCheck,
  type CapabilityRun,
  type CaseResult,
  type Contract,
  type Fields
} from './capabilityApi';
import './ProjectCapability.css';

const pretty = (input: unknown) => JSON.stringify(input, null, 2);
const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : copy('操作失败，请重试。');
const object = (value: unknown): value is Fields =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function ArgumentFields({
  contract,
  disabled,
  draft,
  change
}: {
  contract: Contract;
  disabled: boolean;
  draft: string;
  change: (text: string) => void;
}) {
  const [raw, setRaw] = useState(false);
  const props = contract.input['properties'];
  const fields = object(props) ? Object.entries(props) : [];
  const flat =
    fields.length > 0 &&
    fields.every(
      ([, field]) =>
        object(field) && ['string', 'integer', 'number', 'boolean'].includes(String(field['type']))
    );
  let input: Fields | undefined;
  try {
    const parsed: unknown = JSON.parse(draft);
    if (object(parsed)) input = parsed;
  } catch {
    /* Keep the raw draft editable. */
  }
  const update = (name: string, value: unknown) => change(pretty({ ...input, [name]: value }));
  return (
    <div className="capability-fields">
      <div className="capability-line">
        <strong>{copy('输入参数')}</strong>
        {flat && (
          <Button
            size="small"
            type="text"
            disabled={!input || disabled}
            onClick={() => setRaw(!raw)}
          >
            {raw ? copy('表单') : 'JSON'}
          </Button>
        )}
      </div>
      {!flat || raw || !input ? (
        <MultilineInput
          disabled={disabled}
          monospace
          aria-label={copy('输入参数')}
          value={draft}
          rows={5}
          onChange={(event) => change(event.target.value)}
        />
      ) : (
        fields.map(([name, field]) => {
          if (!object(field)) return null;
          const type = field['type'];
          const value = input?.[name];
          const required =
            Array.isArray(contract.input['required']) && contract.input['required'].includes(name);
          return (
            <label className="capability-field" key={name}>
              {name}
              {required ? ' *' : ''}
              {type === 'boolean' ? (
                <Select
                  disabled={disabled}
                  aria-label={name}
                  allowClear={!required}
                  value={value === undefined ? undefined : String(value)}
                  options={[
                    { label: 'true', value: 'true' },
                    { label: 'false', value: 'false' }
                  ]}
                  onChange={(item) =>
                    update(name, item === undefined ? undefined : item === 'true')
                  }
                />
              ) : (
                <TextInput
                  disabled={disabled}
                  aria-label={name}
                  type={type === 'string' ? 'text' : 'number'}
                  placeholder={String(field['description'] ?? type)}
                  value={String(value ?? '')}
                  onChange={(e) =>
                    update(
                      name,
                      e.target.value === '' && (!required || type !== 'string')
                        ? undefined
                        : type === 'string'
                          ? e.target.value
                          : e.target.valueAsNumber
                    )
                  }
                />
              )}
            </label>
          );
        })
      )}
    </div>
  );
}

function RunDetails({ run, openFile }: { run: CapabilityRun; openFile: (path: string) => void }) {
  const error = run.error;
  return (
    <div className="capability-fields">
      <div className="capability-line" role="status">
        <strong>{run.ok ? copy('运行成功') : copy('运行失败')}</strong>
        <small>{run.durationMs} ms</small>
      </div>
      {error && (
        <StatusNotice tone="error" role="alert">
          {error.message}
          {error.path && (
            <Button type="link" onClick={() => openFile(error.path!)}>
              {error.path}
              {error.line && ' · ' + error.line}
            </Button>
          )}
          {error.excerpt && <pre>{error.excerpt}</pre>}
        </StatusNotice>
      )}
      {run.output !== undefined && <pre>{pretty(run.output)}</pre>}
      {run.logs.length > 0 && (
        <Disclosure>
          <Disclosure.Summary>
            {copy('运行日志')} · {run.logs.length}
          </Disclosure.Summary>
          <pre>{run.logs.map((entry) => '[' + entry.level + '] ' + entry.text).join('\n')}</pre>
        </Disclosure>
      )}
      {run.http.map((entry, index) => (
        <Disclosure key={index}>
          <Disclosure.Summary>
            {entry.method} {entry.url} · {entry.status}
          </Disclosure.Summary>
          <small>
            {entry.bytes} B · {entry.durationMs} ms
          </small>
          {entry.text && <pre>{entry.text}</pre>}
        </Disclosure>
      ))}
    </div>
  );
}

type Props = {
  projectId: string;
  sessionId?: string;
  liveRunId?: string;
  active: boolean;
  openFile: (path: string) => void;
  ask: (text: string) => void;
  createSession: (body: {
    commandKey: string;
    projectId: string;
    title: string;
  }) => Promise<{ sessionId: string }>;
  beforeNavigate?: () => boolean | void;
};
export function ProjectCapability({
  projectId,
  sessionId,
  liveRunId,
  active,
  openFile,
  ask,
  createSession,
  beforeNavigate
}: Props) {
  useInterfaceLanguage();
  const navigate = useNavigate();
  const api = useMemo(() => capabilityApi(projectId), [projectId]);
  const [check, setCheck] = useState<CapabilityCheck>();
  const [failure, setFailure] = useState('');
  const [readError, setReadError] = useState('');
  const [activity, setActivity] = useState<'run' | 'test' | 'save' | 'trial'>();
  const working = !!activity;
  const [revision, refresh] = useState(0);
  const [operation, setOperation] = useState('');
  const [draft, setDraft] = useState('{}');
  const [origins, setOrigins] = useState<string[]>([]);
  const [run, setRun] = useState<CapabilityRun>();
  const [name, setName] = useState('');
  const [results, setResults] = useState<CaseResult[]>([]);
  const [saved, setSaved] = useState<string[]>([]);
  const form = useRef<HTMLElement>(null);
  const action = useRef<AbortController | null>(null);
  const newSession = useRef<{ key: string; sessionId?: string } | undefined>(undefined);
  const project = check?.project;
  const current =
    project?.operations.find((entry) => entry.id === operation) ?? project?.operations[0];
  const trying = !!sessionId && !!check?.trials.includes(sessionId);
  const ready = check?.ok && check.isolated && !working && !readError;
  const allowed = project?.network.filter((origin) => origins.includes(origin)) ?? [];

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void api.check(controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        setCheck(value);
        if (operation && !value.project?.operations.some((op) => op.id === operation)) {
          setOperation('');
          setDraft('{}');
          setRun(undefined);
          setName('');
        }
        setReadError('');
        setOrigins((old) => old.filter((url) => value.project?.network.includes(url)));
      },
      (cause) => {
        if (!controller.signal.aborted) setReadError(message(cause));
      }
    );
    return () => controller.abort();
  }, [api, revision, active, liveRunId, operation]);
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== projectId) return;
      setResults([]);
      refresh((n) => n + 1);
    };
    window.addEventListener('keeco-project-files-changed', changed);
    return () => {
      window.removeEventListener('keeco-project-files-changed', changed);
      action.current?.abort();
    };
  }, [projectId]);
  async function perform(
    kind: NonNullable<typeof activity>,
    work: (signal: AbortSignal) => Promise<void>
  ) {
    if (action.current) return;
    const controller = new AbortController();
    action.current = controller;
    setActivity(kind);
    setFailure('');
    setSaved([]);
    try {
      await work(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setFailure(message(cause));
    } finally {
      action.current = null;
      setActivity(undefined);
      refresh((n) => n + 1);
    }
  }
  function select(id: string, input: Fields = {}, last?: CapabilityRun) {
    form.current?.scrollIntoView?.({ block: 'nearest' });
    setOperation(id);
    setDraft(pretty(input));
    setName('');
    setRun(last);
    setSaved([]);
  }
  async function trial(signal: AbortSignal) {
    if (trying && sessionId) {
      await api.trial(sessionId, false, []);
      return;
    }
    if (beforeNavigate?.() === false) return;
    const attempt = (newSession.current ??= {
      key: createClientIdempotencyKey('capability-trial')
    });
    attempt.sessionId ??= (
      await createSession({
        commandKey: attempt.key,
        projectId,
        title: copy('试用 {{name}}', { name: project?.title ?? '' })
      })
    ).sessionId;
    signal.throwIfAborted();
    await api.trial(attempt.sessionId, true, allowed);
    if (signal.aborted) {
      await api.trial(attempt.sessionId, false, []);
      return;
    }
    newSession.current = undefined;
    navigate('/session/' + encodeURIComponent(attempt.sessionId) + '?capability=1');
  }
  function test(caseName?: string) {
    void perform('test', async (signal) => {
      const { results: next } = await api.test(caseName, signal);
      setResults((old) =>
        caseName ? [...old.filter((row) => row.name !== caseName), ...next] : next
      );
      if (caseName && next[0]) select(next[0].run.operation, next[0].run.input, next[0].run);
    });
  }
  return (
    <section className="project-capability" aria-label={copy('能力调试')} aria-busy={working}>
      <header className="capability-line">
        <div>
          <h2>{project?.title || copy('能力项目')}</h2>
          {check && (
            <small>
              {project && project.version + ' · '}
              {check.ok ? copy('检查通过') : copy('检查未通过')}
              {trying ? ' · ' + copy('当前会话正在试用') : ''}
            </small>
          )}
        </div>
        <IconButton
          label={copy('重新检查')}
          icon={<RefreshCw size={16} />}
          disabled={working}
          onClick={() => refresh((n) => n + 1)}
        />
      </header>
      {(readError || failure) && (
        <StatusNotice role="alert" tone="error">
          {readError || failure}
        </StatusNotice>
      )}
      {!check && !readError && <p role="status">{copy('正在检查项目…')}</p>}
      {check && !check.isolated && (
        <StatusNotice tone="warning">{copy('本机不支持隔离运行，仍可检查项目文件。')}</StatusNotice>
      )}
      {check?.problems.map((p, index) => (
        <StatusNotice key={index} tone={p.severity === 'error' ? 'error' : 'warning'}>
          {p.path && (
            <Button type="link" size="small" onClick={() => openFile(p.path!)}>
              {p.path}
              {p.line && ' · ' + p.line}
            </Button>
          )}
          {p.message}
          <Button
            size="small"
            type="text"
            onClick={() =>
              ask(
                copy('请修复当前项目中的问题') +
                  '\n' +
                  [p.path, p.line, p.message].filter(Boolean).join(' ')
              )
            }
          >
            {copy('交给助手修复')}
          </Button>
        </StatusNotice>
      ))}
      {project && (
        <>
          <div className="capability-fields">
            {!!project.network.length && (
              <>
                <strong>{copy('允许访问的网站')}</strong>
                {project.network.map((url) => (
                  <Checkbox
                    key={url}
                    disabled={working}
                    checked={allowed.includes(url)}
                    onChange={(event) =>
                      setOrigins(
                        event.target.checked
                          ? [...allowed, url]
                          : allowed.filter((value) => value !== url)
                      )
                    }
                  >
                    {url}
                  </Checkbox>
                ))}
                <small>{copy('仅用于单次运行和新开的试用会话。用例始终离线回放。')}</small>
              </>
            )}
            <Button
              type="primary"
              disabled={trying ? working : !ready}
              onClick={() => void perform('trial', trial)}
            >
              {trying ? copy('停止试用') : copy('在新会话中试用')}
            </Button>
            <div className="capability-line">
              <Button type="link" size="small" onClick={() => openFile('keeco.yaml')}>
                keeco.yaml
              </Button>
              {project.skills.map((skill) => (
                <Button
                  key={skill.path}
                  type="link"
                  size="small"
                  title={skill.description}
                  onClick={() => openFile(skill.path)}
                >
                  {skill.name}
                </Button>
              ))}
            </div>
          </div>
          {current && (
            <section ref={form} className="capability-fields">
              <h3>{copy('单次运行')}</h3>
              <Select
                aria-label={copy('选择操作')}
                value={current.id}
                options={project.operations.map((op) => ({
                  label: op.title + ' · ' + op.id,
                  value: op.id
                }))}
                disabled={working}
                onChange={(id) => select(id)}
              />
              <small>{current.description}</small>
              <Disclosure>
                <Disclosure.Summary>
                  {copy('操作声明')} ·{' '}
                  {current.effect === 'none' ? copy('只读') : copy('可能修改外部数据')}
                </Disclosure.Summary>
                <pre>
                  {pretty({ input: current.input, output: current.output, effect: current.effect })}
                </pre>
              </Disclosure>
              <ArgumentFields
                key={current.id}
                disabled={working}
                contract={current}
                draft={draft}
                change={(text) => {
                  setDraft(text);
                  setRun(undefined);
                  setSaved([]);
                }}
              />
              <Button
                disabled={!ready}
                onClick={() =>
                  void perform('run', async (signal) => {
                    let input: unknown;
                    try {
                      input = JSON.parse(draft);
                    } catch {
                      throw Error(copy('请输入有效的 JSON 对象。'));
                    }
                    if (!object(input)) throw Error(copy('请输入有效的 JSON 对象。'));
                    setRun(undefined);
                    setRun((await api.run(current.id, input, allowed, signal)).run);
                  })
                }
              >
                {copy('运行一次')}
              </Button>
              {(activity === 'run' || activity === 'test') && (
                <Button type="text" onClick={() => action.current?.abort()}>
                  {copy('取消')}
                </Button>
              )}
              {run && (
                <>
                  <RunDetails run={run} openFile={openFile} />
                  <div className="capability-line">
                    <TextInput
                      disabled={working}
                      aria-label={copy('用例名称')}
                      placeholder={copy('用例名称')}
                      maxLength={200}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                    <Button
                      disabled={!name.trim() || working}
                      onClick={() =>
                        void perform('save', async () => {
                          setSaved((await api.save(run.id, name.trim())).saved);
                          setName('');
                          window.dispatchEvent(
                            new CustomEvent('keeco-project-files-changed', { detail: projectId })
                          );
                        })
                      }
                    >
                      {copy('存为用例')}
                    </Button>
                  </div>
                  {saved.map((path) => (
                    <Button key={path} type="link" onClick={() => openFile(path)}>
                      {path}
                    </Button>
                  ))}
                </>
              )}
            </section>
          )}
          {!!project.cases.length && (
            <section className="capability-fields">
              <div className="capability-line">
                <h3>
                  {copy('用例')} ·{' '}
                  {results.length > 0 ? results.filter((row) => row.ok).length + '/' : ''}
                  {project.cases.length}
                </h3>
                <Button disabled={!ready} size="small" onClick={() => test()}>
                  {copy('运行全部')}
                </Button>
              </div>
              {project.cases.map((item) => {
                const result = results.find((row) => row.name === item.name);
                return (
                  <div key={item.name}>
                    <div className="capability-line">
                      <Button
                        type="text"
                        disabled={working}
                        title={item.operation}
                        onClick={() => select(item.operation, item.input, result?.run)}
                      >
                        {result &&
                          (result.ok ? (
                            <Check aria-label={copy('通过')} size={15} />
                          ) : (
                            <CircleAlert aria-label={copy('未通过')} size={15} />
                          ))}
                        {item.name}
                      </Button>
                      <Button size="small" disabled={!ready} onClick={() => test(item.name)}>
                        {copy('运行')}
                      </Button>
                    </div>
                    {result?.reason && <StatusNotice tone="error">{result.reason}</StatusNotice>}
                  </div>
                );
              })}
            </section>
          )}
        </>
      )}
      {!!check?.recent.length && (
        <section className="capability-fields">
          <h3>{copy('最近调用')}</h3>
          {check.recent.map((entry) => (
            <div key={entry.id} className="capability-line">
              <div>
                <strong>{entry.operation}</strong>
                <small>
                  {formatDateTime(entry.createdAt)} ·{' '}
                  {entry.sessionId ? copy('会话') : copy('调试')} ·{' '}
                  {entry.ok ? copy('成功') : copy('失败')}
                </small>
              </div>
              <Button
                size="small"
                disabled={working || !project?.operations.some((op) => op.id === entry.operation)}
                onClick={() => select(entry.operation, entry.input, entry)}
              >
                {copy('载入调用')}
              </Button>
            </div>
          ))}
        </section>
      )}
    </section>
  );
}
