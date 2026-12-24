import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Select } from '@keeco/components/basic';
import { localizedAssetField } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

import { useTranslation } from 'react-i18next';
import { ConversationDisclosure } from '@keeco/components/advanced/ConversationContent';
import { BenchmarkEvaluation } from './BenchmarkEvaluation';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { SaveButton } from '@keeco/components/basic/Controls';
import { AuthoringRequirements } from './AuthoringRequirements';
import type { SessionCreationView } from '@keeco/contracts';
import { Bot, Check, ChevronRight, CircleCheck, Clock3, Play } from 'lucide-react';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { ApplicationGlyph } from '@keeco/components/basic/ApplicationGlyph';
import './SessionCreationCards.css';

export const creationStateLabels: Record<string, string> = {
  collecting: '正在准备创建',
  drafting: '正在创建',
  draft: '草稿已保存',
  testing: '正在测试',
  test_failed: '需要修复测试',
  test_interrupted: '测试已中断',
  tested: '测试已通过',
  awaiting_confirmation: '等待你确认发布',
  publishing: '正在发布',
  partial: '部分已发布',
  published: '已加入个人库',
  failed: '创建未完成',
  cancelling: '正在停止',
  cancelled: '已停止'
};

export function SessionCreationCards({
  creations,
  busyId,
  cancelBusyId,
  error,
  readOnly,
  onDecision,
  onPrepare,
  onCancel,
  onResume,
  onUse,
  onExecution
}: {
  creations: SessionCreationView[];
  busyId?: string | undefined;
  cancelBusyId?: string | undefined;
  error?: string | undefined;
  readOnly?: boolean;
  onDecision(
    creation: SessionCreationView,
    decision: 'publish' | 'keep_draft' | 'continue_refining'
  ): void;
  onPrepare?: (creation: SessionCreationView, artifactKeys?: string[]) => void;
  onCancel?: (creation: SessionCreationView) => void;
  onResume?: (creation: SessionCreationView) => void;
  onExecution?: (creation: SessionCreationView, sandbox: boolean) => void;
  onUse?: (artifact: SessionCreationView['artifacts'][number]) => void;
}) {
  const { i18n } = useTranslation();
  if (!creations.length) return null;
  return (
    <section className="sess-creations" aria-label={interfaceCopy('本次对话的创建结果')}>
      {creations.map((creation) => (
        <article className="sess-creation" key={creation.id} aria-busy={busyId === creation.id}>
          <header className="sess-creation-header">
            <div className="sess-creation-heading">
              <ApplicationGlyph
                icon={creation.command === 'agent-creator' ? Bot : spectrumIcons.skill}
              />
              <div>
                <strong>
                  {localizedAssetField(creation.artifacts.at(-1), 'name', i18n.language) ||
                    interfaceCopy('正在准备草稿')}
                </strong>
                <p className="sess-creation-scope">
                  {interfaceCopy('个人库 · {{count}} 项产物', { count: creation.artifacts.length })}
                </p>
              </div>
            </div>
            <span className="sess-creation-status" data-state={creation.state} role="status">
              {creation.state === 'published' || creation.state === 'tested' ? (
                <CircleCheck size={14} aria-hidden />
              ) : (
                <Clock3 size={14} aria-hidden />
              )}
              {creation.state === 'tested' &&
              creation.artifacts.some((artifact) => artifact.publication)
                ? interfaceCopy('部分已发布，其余为草稿')
                : creation.state === 'testing' &&
                    creation.repairs?.some((repair) =>
                      ['proposing', 'testing'].includes(repair.status)
                    )
                  ? interfaceCopy('正在自动优化并复测')
                  : interfaceCopy(creationStateLabels[creation.state] ?? '') ||
                    interfaceCopy('处理中')}
            </span>
          </header>
          <AuthoringRequirements notes={creation.requirements} />
          <div className="sess-creation-resources">
            {creation.artifacts.map((artifact) => (
              <div className="sess-creation-resource" key={artifact.key}>
                <ConversationDisclosure presentation="creation" className="sess-creation-details">
                  <Disclosure.Summary>
                    <ApplicationGlyph
                      icon={artifact.kind === 'agent' ? Bot : spectrumIcons.skill}
                      size={17}
                    />
                    <span className="sess-creation-resource-name">
                      <strong>{localizedAssetField(artifact, 'name', i18n.language)}</strong>
                      <span>
                        {artifact.kind === 'agent'
                          ? interfaceCopy('智能体')
                          : interfaceCopy('技能')}
                      </span>
                    </span>
                    {artifact.publication ? (
                      <span className="sess-creation-resource-status">
                        <Check size={13} aria-hidden />
                        {artifact.publication.activated
                          ? interfaceCopy('已发布')
                          : interfaceCopy('版本已保留，当前不可用')}
                      </span>
                    ) : creation.state === 'awaiting_confirmation' &&
                      creation.confirmation?.artifactKeys &&
                      !creation.confirmation.artifactKeys.includes(artifact.key) ? (
                      <span className="sess-creation-resource-status">
                        {interfaceCopy('本次保留草稿')}
                      </span>
                    ) : artifact.tests.length && artifact.tests.every((test) => test.passed) ? (
                      <span className="sess-creation-resource-status">
                        <Check size={13} aria-hidden />
                        {artifact.benchmark && !artifact.benchmark.passed
                          ? interfaceCopy('需求样例通过')
                          : interfaceCopy('测试通过')}
                      </span>
                    ) : null}
                    <ChevronRight className="sess-creation-chevron" size={15} aria-hidden />
                  </Disclosure.Summary>
                  <div className="sess-creation-content">
                    {artifact.kind === 'agent' && (
                      <label>
                        {interfaceCopy('运行方式')}{' '}
                        <Select
                          aria-label={interfaceCopy('智能体运行方式')}
                          value={artifact.sandbox ? 'sandbox' : 'host'}
                          disabled={
                            readOnly ||
                            busyId === creation.id ||
                            !onExecution ||
                            Boolean(artifact.publication) ||
                            ['testing', 'publishing', 'cancelling', 'cancelled'].includes(
                              creation.state
                            )
                          }
                          onChange={(value) => onExecution?.(creation, value === 'sandbox')}
                          options={[
                            { value: 'host', label: interfaceCopy('受控本机运行') },
                            { value: 'sandbox', label: interfaceCopy('沙箱运行') }
                          ]}
                        />
                        <p>{interfaceCopy('更改后需重新测试。')}</p>
                      </label>
                    )}
                    <p className="sess-creation-description">
                      {localizedAssetField(artifact, 'summary', i18n.language)}
                    </p>
                    {artifact.updatesExisting ? (
                      <p>
                        {interfaceCopy('更新已有')}
                        {artifact.kind === 'agent'
                          ? interfaceCopy('智能体')
                          : interfaceCopy('技能')}
                        {interfaceCopy('，确认发布后新版本生效。')}
                      </p>
                    ) : null}
                    {artifact.authoringExecution ? (
                      <div>
                        <p className="sess-creation-caption">
                          {interfaceCopy('所需工具与测试范围')}
                        </p>
                        <p>{artifact.authoringExecution.tools.join('、')}</p>
                        <p>
                          {interfaceCopy('每个样例最多')}
                          {artifact.authoringExecution.maxToolCalls} {interfaceCopy('次工具调用。')}
                          {artifact.authoringExecution.browserFixture
                            ? interfaceCopy(' 浏览器使用临时测试页面。')
                            : ''}
                          {artifact.authoringExecution.computerFixture
                            ? interfaceCopy(' 电脑操作使用本机专用测试窗口。')
                            : ''}
                          {interfaceCopy('能力声明不授予权限，实际使用时仍检查授权。')}
                        </p>
                      </div>
                    ) : null}
                    {artifact.research ? (
                      <div>
                        <p className="sess-creation-caption">{interfaceCopy('研究来源范围')}</p>
                        <ul>
                          {artifact.research.sources.map((source) => (
                            <li key={source.url}>
                              <a href={source.url} target="_blank" rel="noopener noreferrer">
                                {source.url}
                              </a>{' '}
                              ·{' '}
                              {source.scope === 'page'
                                ? interfaceCopy('仅此页面')
                                : interfaceCopy('此目录及下属页面')}
                            </li>
                          ))}
                        </ul>
                        <p>
                          {interfaceCopy('HTML 报告：')}
                          {artifact.research.htmlReports
                            ? interfaceCopy('生成可预览、下载的站内文件')
                            : interfaceCopy('未启用')}
                          {interfaceCopy('。来源配置不代表订阅任务。')}
                        </p>
                      </div>
                    ) : null}
                    {artifact.skillBindings?.length ? (
                      <div>
                        <p className="sess-creation-caption">
                          {interfaceCopy('关联技能 · 固定发布修订')}
                        </p>
                        <ul>
                          {artifact.skillBindings.map((skill) => (
                            <li key={skill.id}>
                              <Disclosure key={skill.revisionId}>
                                <Disclosure.Summary>
                                  {localizedAssetField(
                                    creations
                                      .flatMap((job) => job.artifacts)
                                      .find((item) => item.entityId === skill.id),
                                    'name',
                                    i18n.language
                                  ) || interfaceCopy('技能')}
                                </Disclosure.Summary>
                                <p>
                                  {interfaceCopy('技能标识')} · {skill.id}
                                </p>
                                <p>
                                  {interfaceCopy('版本')} · {skill.revisionId}
                                </p>
                              </Disclosure>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    <p className="sess-creation-caption">{interfaceCopy('指令')}</p>
                    <pre>{artifact.instruction}</pre>
                    {creation.repairs
                      ?.filter((repair) => repair.artifactKey === artifact.key)
                      .map((repair) => (
                        <div className="sess-creation-test" key={repair.id}>
                          <p className="sess-creation-test-heading">
                            <strong>{interfaceCopy('自动优化')}</strong>
                            <span>
                              {repair.status === 'passed'
                                ? interfaceCopy('复测通过')
                                : repair.status === 'proposing'
                                  ? interfaceCopy('正在改进指令')
                                  : repair.status === 'testing'
                                    ? interfaceCopy('正在复测')
                                    : interfaceCopy('仍需改进')}
                            </span>
                          </p>
                          <p className="sess-creation-test-detail">
                            {interfaceCopy('根据本次创建样例修复，发布仍需你确认。')}
                          </p>
                          {repair.hypothesis ? <p>{repair.hypothesis}</p> : null}
                          <p className="sess-creation-caption">{interfaceCopy('优化前')}</p>
                          <pre>{repair.instructionBefore}</pre>
                          {repair.instructionAfter ? (
                            <>
                              <p className="sess-creation-caption">{interfaceCopy('优化后')}</p>
                              <pre>{repair.instructionAfter}</pre>
                            </>
                          ) : null}
                          {repair.detail ? (
                            <StatusNotice
                              as="p"
                              tone={
                                repair.detail.includes('budget_unverifiable')
                                  ? 'warning'
                                  : repair.detail === 'optimizer_disabled'
                                    ? 'warning'
                                    : 'info'
                              }
                              className="sess-creation-test-detail"
                            >
                              {repair.detail.includes('budget_unverifiable')
                                ? interfaceCopy(
                                    '当前模型无法可靠校验自动优化预算，已停止并保留草稿。'
                                  )
                                : repair.detail === 'optimizer_disabled'
                                  ? interfaceCopy('优化插件已停用，已保留草稿。')
                                  : repair.detail === 'creator_optimization_no_change'
                                    ? interfaceCopy('未生成新的改进方案，已保留原指令。')
                                    : interfaceCopy('本次自动优化已停止，可在会话中继续修改草稿。')}
                            </StatusNotice>
                          ) : null}
                        </div>
                      ))}
                    {artifact.references?.map((reference, index) => (
                      <div key={index}>
                        <p className="sess-creation-caption">
                          {interfaceCopy('引用材料 ·')}
                          {reference.title}
                        </p>
                        <pre>{reference.content}</pre>
                      </div>
                    ))}
                    {artifact.tests.map((test, index) => (
                      <div className="sess-creation-test" key={index}>
                        <p className="sess-creation-test-heading">
                          <strong>
                            {interfaceCopy('测试')}
                            {index + 1}
                          </strong>
                          <span data-passed={test.passed}>
                            {test.passed === undefined
                              ? interfaceCopy('待执行')
                              : test.passed
                                ? interfaceCopy('通过')
                                : interfaceCopy('未通过')}
                          </span>
                        </p>
                        <dl>
                          <div>
                            <dt>{interfaceCopy('输入')}</dt>
                            <dd>{test.input}</dd>
                          </div>
                          <div>
                            <dt>{interfaceCopy('预期')}</dt>
                            <dd>{test.expectation}</dd>
                          </div>
                          {test.output !== undefined ? (
                            <div>
                              <dt>{interfaceCopy('实际结果')}</dt>
                              <dd>{test.output}</dd>
                            </div>
                          ) : null}
                        </dl>
                        {test.detail ? (
                          <p className="sess-creation-test-detail">{test.detail}</p>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </ConversationDisclosure>
                {artifact.benchmark ? (
                  <div
                    className="sess-creation-test-detail"
                    aria-label={interfaceCopy('开放基准评价')}
                  >
                    <p>
                      {interfaceCopy('技能测试 ·')}
                      {artifact.benchmark.name}
                    </p>
                    <BenchmarkEvaluation
                      progress={artifact.benchmark.progress}
                      evidence={artifact.benchmark.evidence}
                      active={['testing', 'cancelling'].includes(creation.state)}
                      failure={creation.failure}
                      proposing={creation.repairs?.some(
                        (r) => r.artifactKey === artifact.key && r.status === 'proposing'
                      )}
                    />
                    {!artifact.benchmark.evidence?.length &&
                    artifact.benchmark.evidenceIds.length > 0 ? (
                      <Disclosure>
                        <Disclosure.Summary>{interfaceCopy('历史测试记录')}</Disclosure.Summary>
                        <p>
                          {interfaceCopy('此记录尚未提供可打开的结果。记录编号：')}
                          {artifact.benchmark.evidenceIds.join('、')}
                        </p>
                      </Disclosure>
                    ) : null}
                  </div>
                ) : null}
                {artifact.testProgress ? (
                  <p
                    className="sess-creation-test-detail"
                    aria-label={interfaceCopy('{{v0}} 测试进度', {
                      v0: localizedAssetField(artifact, 'name', i18n.language)
                    })}
                  >
                    {interfaceCopy('已完成 {{done}}/{{total}} 个测试样例', {
                      done: artifact.testProgress.completed,
                      total: artifact.testProgress.total
                    })}
                    {creation.state === 'testing' && artifact.testProgress.phase !== 'completed'
                      ? interfaceCopy(' · 正在{{v0}}第 {{v1}} 个', {
                          v0:
                            artifact.testProgress.phase === 'evaluating'
                              ? interfaceCopy('评估')
                              : interfaceCopy('执行'),
                          v1: artifact.testProgress.exampleIndex + 1
                        })
                      : null}
                    {artifact.testProgress.detail ? ` · ${artifact.testProgress.detail}` : null}
                  </p>
                ) : null}
                {artifact.publication?.activated && onUse ? (
                  <ControlButton
                    className="sess-creation-use"
                    htmlType="button"
                    aria-label={
                      artifact.kind === 'agent'
                        ? interfaceCopy('试用智能体')
                        : interfaceCopy('使用技能：{{v0}}', {
                            v0: localizedAssetField(artifact, 'name', i18n.language)
                          })
                    }
                    disabled={readOnly || Boolean(busyId)}
                    onClick={() => onUse(artifact)}
                  >
                    <Play size={13} aria-hidden />
                    {artifact.kind === 'agent'
                      ? interfaceCopy('试用智能体')
                      : interfaceCopy('使用技能')}
                  </ControlButton>
                ) : null}
                {onPrepare &&
                artifact.kind === 'skill' &&
                !artifact.publication &&
                ['tested', 'awaiting_confirmation'].includes(creation.state) &&
                creation.artifacts.filter((entry) => !entry.publication).length > 1 &&
                !(
                  creation.confirmation?.artifactKeys?.length === 1 &&
                  creation.confirmation.artifactKeys[0] === artifact.key
                ) ? (
                  <ControlButton
                    type="text"
                    className="sess-creation-use"
                    htmlType="button"
                    disabled={readOnly || Boolean(busyId)}
                    aria-label={interfaceCopy('仅准备发布技能：{{v0}}', {
                      v0: localizedAssetField(artifact, 'name', i18n.language)
                    })}
                    onClick={() => onPrepare(creation, [artifact.key])}
                  >
                    {interfaceCopy('仅发布此技能')}
                  </ControlButton>
                ) : null}
              </div>
            ))}
          </div>
          {creation.failure ? (
            <StatusNotice as="p" tone="error" className="sess-creation-error" role="alert">
              {creation.failure}
            </StatusNotice>
          ) : null}
          {creation.confirmation?.humanText ? (
            <p className="sess-creation-decision">
              {interfaceCopy('你的决定：')}
              {creation.confirmation.humanText}
            </p>
          ) : null}
          <footer className="sess-creation-footer">
            {creation.confirmation &&
            ['awaiting_confirmation', 'partial'].includes(creation.state) ? (
              <p>
                {creation.state === 'partial'
                  ? interfaceCopy('已发布的内容会保留，继续完成本次确认范围内的内容。')
                  : interfaceCopy('确认后，{{v0}} 项内容将加入你的个人库。{{v1}}', {
                      v0: creation.confirmation.artifactKeys?.length ?? creation.artifacts.length,
                      v1:
                        creation.confirmation.artifactKeys &&
                        creation.confirmation.artifactKeys.length <
                          creation.artifacts.filter((entry) => !entry.publication).length
                          ? interfaceCopy('其余内容保留为草稿。')
                          : ''
                    })}
              </p>
            ) : null}
            {creation.state === 'tested' && onPrepare ? (
              <StatusNotice as="p" tone="info" role="status">
                {creation.reviewChoice?.decision === 'continue_refining'
                  ? interfaceCopy(
                      '已保留当前版本。请在会话输入框说明想改进的目标或补充案例，将继续修改这份草稿。'
                    )
                  : creation.reviewChoice?.decision === 'keep_draft'
                    ? interfaceCopy('已保留草稿，等待你的下一步要求。')
                    : interfaceCopy('草稿和测试结果已保留，准备好后可继续确认发布。')}
              </StatusNotice>
            ) : null}
            <div className="sess-creation-actions">
              {creation.confirmation &&
              ['awaiting_confirmation', 'partial'].includes(creation.state) ? (
                <>
                  <ControlButton
                    htmlType="button"
                    className="sess-creation-primary"
                    disabled={readOnly || Boolean(busyId)}
                    onClick={() => onDecision(creation, 'publish')}
                  >
                    {busyId === creation.id
                      ? interfaceCopy('正在处理…')
                      : creation.state === 'partial'
                        ? interfaceCopy('继续发布')
                        : interfaceCopy('确认发布')}
                  </ControlButton>
                  {!creation.confirmation.accepted ? (
                    <>
                      <ControlButton
                        htmlType="button"
                        disabled={readOnly || Boolean(busyId)}
                        onClick={() => onDecision(creation, 'continue_refining')}
                      >
                        {interfaceCopy('继续优化')}
                      </ControlButton>
                      <SaveButton
                        variant="outlined"
                        disabled={readOnly || Boolean(busyId)}
                        onClick={() => onDecision(creation, 'keep_draft')}
                      >
                        {interfaceCopy('仅保存草稿')}
                      </SaveButton>
                    </>
                  ) : null}
                  {onPrepare &&
                  !creation.confirmation.accepted &&
                  creation.confirmation.artifactKeys &&
                  creation.confirmation.artifactKeys.length <
                    creation.artifacts.filter((entry) => !entry.publication).length ? (
                    <ControlButton
                      variant="outlined"
                      htmlType="button"
                      disabled={readOnly || Boolean(busyId)}
                      onClick={() => onPrepare(creation)}
                    >
                      {interfaceCopy('改为全部发布')}
                    </ControlButton>
                  ) : null}
                </>
              ) : null}
              {creation.state === 'tested' && onPrepare ? (
                <ControlButton
                  className="sess-creation-primary"
                  htmlType="button"
                  disabled={readOnly || Boolean(busyId)}
                  onClick={() => onPrepare(creation)}
                >
                  {busyId === creation.id
                    ? interfaceCopy('正在处理…')
                    : creation.artifacts.some((artifact) => artifact.publication)
                      ? interfaceCopy('准备发布剩余内容')
                      : interfaceCopy('准备发布')}
                </ControlButton>
              ) : null}
              {['cancelling', 'cancelled'].includes(creation.state) ? (
                <StatusNotice
                  as="p"
                  tone={creation.state === 'cancelling' ? 'loading' : 'info'}
                  className="sess-creation-decision"
                  role="status"
                >
                  {creation.state === 'cancelling'
                    ? interfaceCopy('后续步骤已停止，正在等待当前步骤的结果。已发布内容不会撤回。')
                    : interfaceCopy('草稿与已发布内容已保留。')}
                </StatusNotice>
              ) : onCancel && creation.state !== 'published' ? (
                <ControlButton
                  variant="outlined"
                  className="sess-creation-stop"
                  htmlType="button"
                  disabled={readOnly || cancelBusyId === creation.id}
                  onClick={() => onCancel(creation)}
                >
                  {cancelBusyId === creation.id
                    ? interfaceCopy('正在请求停止…')
                    : interfaceCopy('停止创建')}
                </ControlButton>
              ) : null}
              {creation.resumable && onResume ? (
                <>
                  <ControlButton
                    variant="outlined"
                    htmlType="button"
                    disabled={readOnly || Boolean(busyId)}
                    onClick={() => onResume(creation)}
                  >
                    {busyId === creation.id
                      ? interfaceCopy('正在恢复…')
                      : interfaceCopy('继续创建')}
                  </ControlButton>
                  <span className="sess-creation-decision">
                    {interfaceCopy('继续后仍需重新测试并确认发布。')}
                  </span>
                </>
              ) : null}
            </div>
          </footer>
        </article>
      ))}
      {error ? (
        <StatusNotice as="p" tone="error" role="alert" className="sess-creation-error">
          {error}
        </StatusNotice>
      ) : null}
    </section>
  );
}
