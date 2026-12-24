import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { BenchmarkEvaluation } from './BenchmarkEvaluation';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { TextInput, MultilineInput } from '@keeco/components/basic/TextFields';
import { SaveButton } from '@keeco/components/basic/Controls';
import { AuthoringRequirements } from './AuthoringRequirements';
import { useState } from 'react';
import { Select } from '@keeco/components/basic';
import { Bot, Check, Loader2 } from 'lucide-react';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import type { SessionOptimizationView, OptimizationEvidenceView } from '@keeco/contracts';
import type { useSessionOptimizations } from './useSessionOptimizations';
import './SessionOptimizationCards.css';
type Props = Omit<ReturnType<typeof useSessionOptimizations>, 'loaded'>;
export const optimizationStateLabels: Record<SessionOptimizationView['state'], string> = {
  collecting: '待设置',
  ready: '待开始',
  running: '优化中',
  reviewing: '待确认采用',
  adopting: '正在采用',
  adopted: '已采用',
  no_improvement: '未达到采用标准',
  budget_exhausted: '预算已用完',
  failed: '未完成',
  cancelled: '已停止'
};
export function optimizationStateLabel(state: string): string {
  return optimizationStateLabels[state as SessionOptimizationView['state']] ?? '状态待确认';
}
export function optimizationReasonLabel(reason: string): string {
  return reasons[reason] ?? '优化结果说明待补充，请查看候选与验证记录。';
}
const reasons: Record<string, string> = {
  gain_uncertain: '独立验证集提升尚未达到统计可信标准，保留候选供参考。',
  model_call_budget_unverifiable:
    '当前模型无法验证 Token 预算，请检查模型容量或输入计数能力后重试。',
  optimization_model_capacity_required: '当前模型缺少可信的上下文容量，暂时无法预留调用额度。',
  optimization_holdout_already_used: '这组独立验证用例已使用，请提供新的验证用例。',
  insufficient_development_gain: '开发集提升不足',
  holdout_regression: '独立验证集效果下降',
  critical_failure: '关键用例未通过',
  model_drift: '模型执行环境发生变化',
  insufficient_independent_cases: '独立用例不足（开发和验证各至少 8 个）',
  optimization_budget_exhausted: '预算已用完',
  optimization_interrupted_no_replay: '执行已中断，保留已有记录，不会自动重复调用',
  optimization_isolated_executor_required: '当前资源需要尚未接入的隔离执行器',
  optimization_baseline_changed: '原资源已有更新，请基于新版本重新优化',
  optimization_unpublished_changes: '智能体有未发布修改，请先处理后再优化',
  optimization_adoption_outcome_unknown: '采用结果待核对，点击核对回执重试读取'
};
const percent = (value?: number) => (value === undefined ? '—' : `${Math.round(value * 100)}%`);
const tokens = (e?: OptimizationEvidenceView) =>
  e?.trials.reduce((s, t) => s + t.totalTokens, 0).toLocaleString(interfaceLocale()) ?? '—';
const latency = (e: OptimizationEvidenceView | undefined, p: number) => {
  if (!e?.trials.length) return '—';
  const sorted = e.trials.map((t) => t.latencyMs).sort((a, b) => a - b);
  return `${sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]} ms`;
};
function Setup({ job, host }: { job: SessionOptimizationView; host: Props }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [target, setTarget] = useState(job.baseline?.entityId ?? ''),
    [suite, setSuite] = useState(job.suite?.id ?? ''),
    [budget, setBudget] = useState(job.budget),
    [cases, setCases] = useState(''),
    [name, setName] = useState('我的优化评测'),
    [error, setError] = useState('');
  const targets = job.kind === 'agent' ? host.catalog?.agents : host.catalog?.skills;
  const suites = host.catalog?.suites.filter(
    (s) =>
      (!s.benchmark || job.kind === 'skill') &&
      (!s.skillId || (job.kind === 'skill' && s.skillId === target))
  );
  const busy = host.busyId === job.id;
  const canSave = Boolean(
    targets?.some((t) => t.id === target) && suites?.some((s) => s.id === suite)
  );
  return (
    <form
      className="sess-optimization-setup"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSave || busy || job.cancelRequested) return;
        host.action(job, 'configure', {
          expectedVersion: job.version,
          targetId: target,
          suiteId: suite,
          budget
        });
      }}
    >
      <div className="sess-optimization-field">
        <label htmlFor={`${job.id}-target`}>{interfaceCopy('优化对象')}</label>
        <Select
          id={`${job.id}-target`}
          className="sess-optimization-select"
          value={target || undefined}
          onChange={(value) => {
            setTarget(value);
            const selected = host.catalog?.suites.find((s) => s.id === suite);
            if (selected?.skillId && selected.skillId !== value) setSuite('');
          }}
          options={targets?.map((t) => ({ value: t.id, label: t.name }))}
          placeholder={interfaceCopy('选择个人库资源')}
          showSearch={{ optionFilterProp: 'label' }}
          loading={!host.catalog}
          disabled={busy || job.cancelRequested}
          notFoundContent={host.catalog ? '暂无匹配的个人库资源' : '正在加载资源…'}
          aria-required="true"
        />
      </div>
      <div className="sess-optimization-field">
        <label htmlFor={`${job.id}-suite`}>{interfaceCopy('评测用例')}</label>
        <Select
          id={`${job.id}-suite`}
          className="sess-optimization-select"
          value={suite || undefined}
          onChange={setSuite}
          options={suites?.map((s) => ({ value: s.id, label: s.name }))}
          placeholder={interfaceCopy('选择评测套件')}
          showSearch={{ optionFilterProp: 'label' }}
          loading={!host.catalog}
          disabled={busy || job.cancelRequested}
          notFoundContent={host.catalog ? '暂无匹配套件，可在下方添加评测用例' : '正在加载套件…'}
          aria-required="true"
        />
      </div>
      <Disclosure className="sess-optimization-suite">
        <Disclosure.Summary>{interfaceCopy('在此会话添加评测用例')}</Disclosure.Summary>
        <p>
          {interfaceCopy(
            '开发集用于改进；独立验证集只在最后验证一次，不会传给优化器。请使用不同的真实任务，两组各至少 8 个用例。支持精确匹配、包含文本、JSON 字段和数字范围检查。'
          )}
        </p>
        <label>
          {interfaceCopy('套件名称')}
          <TextInput value={name} onChange={(e) => setName(e.target.value)} maxLength={160} />
        </label>
        <label>
          {interfaceCopy('用例 JSON')}
          <MultilineInput
            value={cases}
            onChange={(e) => setCases(e.target.value)}
            rows={6}
            placeholder={interfaceCopy(
              '[{"id":"dev-1","partition":"train","prompt":"问题","checks":[{"kind":"exact","value":"期望答案"}]},{"id":"test-1","partition":"holdout","prompt":"独立问题","checks":[{"kind":"includes","value":"应有内容"}]}]'
            )}
          />
        </label>
        <SaveButton
          variant="solid"
          onClick={() => {
            setError('');
            void (async () => {
              try {
                const saved = await host.createSuite({
                  name,
                  cases: JSON.parse(cases),
                  ...(job.kind === 'skill' && target ? { skillId: target } : {})
                });
                setSuite(saved.id);
                setCases('');
              } catch {
                setError('用例格式不正确或保存失败，请检查后重试。');
              }
            })();
          }}
        >
          {interfaceCopy('保存用例')}
        </SaveButton>
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </Disclosure>
      <div className="sess-optimization-budget">
        {(
          [
            { key: 'maxIterations', label: interfaceCopy('候选数'), min: 1, max: 5 },
            { key: 'maxModelCalls', label: interfaceCopy('调用上限'), min: 1, max: 200 },
            { key: 'maxTokens', label: interfaceCopy('Token 上限'), min: 1000, max: 2000000 },
            { key: 'maxWallTimeMs', label: interfaceCopy('时长上限（分钟）'), min: 1, max: 30 }
          ] as const
        ).map((f) => (
          <label key={f.key}>
            {f.label}
            <TextInput
              type="number"
              min={f.min}
              max={f.max}
              value={f.key === 'maxWallTimeMs' ? budget[f.key] / 60000 : (budget[f.key] ?? '')}
              placeholder={f.key === 'maxTokens' ? interfaceCopy('不限') : undefined}
              onChange={(e) =>
                setBudget({
                  ...budget,
                  [f.key]:
                    f.key === 'maxTokens' && e.target.value === ''
                      ? null
                      : Number(e.target.value) * (f.key === 'maxWallTimeMs' ? 60000 : 1)
                })
              }
              required={f.key !== 'maxTokens'}
            />
          </label>
        ))}
      </div>
      <div className="sess-optimization-actions">
        <SaveButton
          variant="solid"
          htmlType="submit"
          disabled={busy || job.cancelRequested || !canSave}
        >
          {busy ? interfaceCopy('正在保存…') : interfaceCopy('保存设置')}
        </SaveButton>
        <ControlButton
          className="sess-optimization-action sess-optimization-stop"
          htmlType="button"
          disabled={job.cancelRequested}
          onClick={() => host.action(job, 'cancel')}
        >
          {job.cancelRequested ? interfaceCopy('正在停止…') : interfaceCopy('停止优化')}
        </ControlButton>
      </div>
    </form>
  );
}
export function SessionOptimizationCards(host: Props) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [editing, setEditing] = useState<Record<string, boolean>>({});
  if (!host.jobs.length) return null;
  return (
    <section className="sess-optimizations" aria-label={interfaceCopy('会话优化任务')}>
      {host.error && (
        <StatusNotice as="p" tone="error" role="alert">
          {host.error}
        </StatusNotice>
      )}
      {host.jobs.map((job) => {
        const best = job.candidates.find((c) => c.id === job.bestId),
          busy = host.busyId === job.id,
          working = ['running', 'adopting'].includes(job.state),
          Icon = job.kind === 'agent' ? Bot : spectrumIcons.skill;
        return (
          <article className="sess-optimization" key={job.id}>
            <header>
              <div className="sess-optimization-heading">
                <Icon size={20} aria-hidden="true" />
                <div>
                  <strong>
                    {job.baseline?.name ??
                      (job.kind === 'agent'
                        ? interfaceCopy('智能体优化')
                        : interfaceCopy('技能优化'))}
                  </strong>
                  <p>{interfaceCopy('个人库 · 指令优化 · 固定模型与依赖')}</p>
                </div>
              </div>
              <span className="sess-optimization-state" data-state={job.state}>
                {working && <Loader2 size={13} className="sess-optimization-spin" />}
                {job.state === 'adopted' && <Check size={13} />} {optimizationStateLabel(job.state)}
              </span>
            </header>
            <AuthoringRequirements notes={job.requirements} />
            {job.suite?.benchmark ? (
              <p className="sess-optimization-meta">
                {job.suite.benchmark.name}
                {interfaceCopy(' · 使用这组任务检查技能的实际表现。')}
              </p>
            ) : null}
            {job.suite?.benchmark && (
              <BenchmarkEvaluation
                progress={job.benchmarkProgress}
                evidence={job.benchmarkEvidence}
                active={job.state === 'running'}
                failure={job.failure}
              />
            )}
            {job.state === 'collecting' && <Setup job={job} host={host} />}
            {job.state === 'ready' && (
              <>
                <p>
                  {interfaceCopy('评测会生成最多 ')}
                  {job.budget.maxIterations}
                  {interfaceCopy(' 个候选，使用')} {job.suite?.developmentCount}
                  {interfaceCopy(' 个开发用例和 ')}
                  {job.suite?.holdoutCount} {interfaceCopy('个独立验证用例。模型调用可能计费。')}
                </p>
                <p className="sess-optimization-meta">
                  {interfaceCopy('最多 ')}
                  {job.budget.maxModelCalls}
                  {interfaceCopy(' 次调用 ·')}{' '}
                  {job.budget.maxTokens === null
                    ? interfaceCopy('Token 不限')
                    : `${job.budget.maxTokens.toLocaleString(interfaceLocale())} tokens`}{' '}
                  · {job.budget.maxWallTimeMs / 60000}
                  {interfaceCopy(' 分钟')}
                </p>
                <Disclosure
                  onToggle={(event) => {
                    const open = event.currentTarget.open;
                    setEditing((current) => ({ ...current, [job.id]: open }));
                  }}
                >
                  <Disclosure.Summary>{interfaceCopy('调整设置')}</Disclosure.Summary>
                  <div hidden={!editing[job.id]}>
                    <Setup job={job} host={host} />
                  </div>
                </Disclosure>
              </>
            )}
            {job.baselineEvidence && (
              <Disclosure className="sess-optimization-comparison" open={!job.suite?.benchmark}>
                <Disclosure.Summary>{interfaceCopy('详细测试指标')}</Disclosure.Summary>
                <table>
                  <caption>{interfaceCopy('基线与最佳候选对比')}</caption>
                  <thead>
                    <tr>
                      <th>{interfaceCopy('指标')}</th>
                      <th>{interfaceCopy('原版本')}</th>
                      <th>{interfaceCopy('候选版本')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <th>
                        {job.suite?.benchmark
                          ? interfaceCopy('改进测试得分')
                          : interfaceCopy('开发集通过率')}
                      </th>
                      <td>{percent(job.baselineEvidence.score)}</td>
                      <td>{percent(best?.development?.score)}</td>
                    </tr>
                    <tr>
                      <th>
                        {job.suite?.benchmark
                          ? interfaceCopy('最后一轮得分')
                          : interfaceCopy('独立验证通过率')}
                      </th>
                      <td>{percent(job.final?.baseline.score)}</td>
                      <td>{percent(job.final?.candidate.score)}</td>
                    </tr>
                    <tr>
                      <th>{interfaceCopy('验证关键失败')}</th>
                      <td>{job.final?.baseline.criticalFailures ?? '—'}</td>
                      <td>{job.final?.candidate.criticalFailures ?? '—'}</td>
                    </tr>
                    <tr>
                      <th>{interfaceCopy('验证 tokens')}</th>
                      <td>{tokens(job.final?.baseline)}</td>
                      <td>{tokens(job.final?.candidate)}</td>
                    </tr>
                    <tr>
                      <th>{interfaceCopy('验证延迟 P50 / P95')}</th>
                      <td>
                        {latency(job.final?.baseline, 0.5)} / {latency(job.final?.baseline, 0.95)}
                      </td>
                      <td>
                        {latency(job.final?.candidate, 0.5)} / {latency(job.final?.candidate, 0.95)}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </Disclosure>
            )}
            {job.noSkillEvidence ? (
              <p className="sess-optimization-meta">
                {interfaceCopy('不使用技能时的测试得分：')}
                {percent(job.noSkillEvidence.score)}
              </p>
            ) : null}
            {best && (
              <Disclosure className="sess-optimization-diff">
                <Disclosure.Summary>{interfaceCopy('查看指令变更')}</Disclosure.Summary>
                <p>{best.hypothesis}</p>
                <div>
                  <section>
                    <h4>{interfaceCopy('原版本')}</h4>
                    <pre>{job.baseline?.instruction}</pre>
                  </section>
                  <section>
                    <h4>{interfaceCopy('候选版本')}</h4>
                    <pre>{best.instruction}</pre>
                  </section>
                </div>
              </Disclosure>
            )}
            {job.candidates.length > 0 && (
              <Disclosure>
                <Disclosure.Summary>
                  {interfaceCopy('候选记录（')}
                  {job.candidates.length}）
                </Disclosure.Summary>
                <ol>
                  {job.candidates.map((c) => (
                    <li key={c.id}>
                      {c.hypothesis} · {percent(c.development?.score)}
                      {c.failure ? interfaceCopy(' · 未完成') : ''}
                    </li>
                  ))}
                </ol>
              </Disclosure>
            )}
            {job.final && (
              <p className="sess-optimization-meta">
                {interfaceCopy('结果仅针对本次固定用例与模型，不代表普遍收益。独立验证 ')}
                {job.suite?.holdoutCount} {interfaceCopy('个用例，每项 ')}
                {job.suite?.repeats}
                {interfaceCopy(' 次。')}
              </p>
            )}
            {job.final?.reasons.map((r) => (
              <StatusNotice as="p" tone="info" key={r} className="sess-optimization-notice">
                {optimizationReasonLabel(r)}
              </StatusNotice>
            ))}
            {job.failure && (
              <StatusNotice as="p" tone="error" role="status" className="sess-optimization-notice">
                {reasons[job.failure] ??
                  interfaceCopy('优化未完成，已有记录已保留，请检查资源与模型状态。')}
              </StatusNotice>
            )}
            {job.state !== 'collecting' && (
              <p className="sess-optimization-meta">
                {interfaceCopy('已执行 ')}
                {job.usage.calls}/{job.budget.maxModelCalls}
                {interfaceCopy(' 次调用 ·')} {job.usage.tokens.toLocaleString(interfaceLocale())}{' '}
                tokens
                {job.usage.unknownCalls > 0
                  ? interfaceCopy(' · {{v0}} 次用量待核对', { v0: job.usage.unknownCalls })
                  : ''}
              </p>
            )}
            <footer
              className="sess-optimization-actions"
              hidden={job.state === 'collecting' || (job.state === 'ready' && editing[job.id])}
            >
              {job.state === 'ready' && (
                <ControlButton
                  className="sess-optimization-action"
                  disabled={busy}
                  onClick={() => host.action(job, 'run', { expectedVersion: job.version })}
                >
                  {interfaceCopy('开始优化')}
                </ControlButton>
              )}
              {job.state === 'reviewing' && (
                <>
                  <ControlButton
                    type="primary"
                    className="sess-optimization-action"
                    disabled={busy}
                    onClick={() => host.decide(job, 'adopt')}
                  >
                    {interfaceCopy('确认采用到个人库')}
                  </ControlButton>
                  <ControlButton
                    className="sess-optimization-action"
                    disabled={busy}
                    onClick={() => host.decide(job, 'keep')}
                  >
                    {interfaceCopy('保留原版本')}
                  </ControlButton>
                </>
              )}
              {job.state === 'adopting' && (
                <ControlButton
                  className="sess-optimization-action"
                  disabled={busy}
                  onClick={() => host.decide(job, 'adopt')}
                >
                  {interfaceCopy('核对采用回执')}
                </ControlButton>
              )}
              {['ready', 'running'].includes(job.state) && (
                <ControlButton
                  className="sess-optimization-action sess-optimization-stop"
                  disabled={job.cancelRequested}
                  onClick={() => host.action(job, 'cancel')}
                >
                  {job.cancelRequested ? interfaceCopy('正在停止…') : interfaceCopy('停止优化')}
                </ControlButton>
              )}
              {job.receipt && (
                <span>{interfaceCopy('已生成新版本，后续任务使用新版本策略。')}</span>
              )}
            </footer>
          </article>
        );
      })}
    </section>
  );
}
