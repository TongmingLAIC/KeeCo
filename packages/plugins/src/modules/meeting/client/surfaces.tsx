import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ContentState } from '@keeco/components/basic/ContentState';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { FileAudioPlayer } from '@keeco/components/advanced/resourceDocument/FilePlayback';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { meetingSpeech } from '@keeco/shared/pluginUI/meetingSpeech';

import { Disclosure } from '@keeco/components/basic/Disclosure';
import { ProductStatus } from '@keeco/components/basic/ProductStatus';
import { localizedAssetField, meetingStatusLabel } from '@keeco/contracts';

import { useTranslation } from 'react-i18next';
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  Mic,
  Pause,
  Play,
  Square,
  CircleDot,
  Check,
  AudioLines,
  NotebookPen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  CheckCheck,
  ListTodo,
  UserRound,
  CalendarDays,
  ListChecks,
  CircleHelp,
  TriangleAlert,
  CircleAlert,
  Settings2,
  MessageCircle
} from 'lucide-react';
import { Button, CloseButton, IconButton } from '@keeco/components/basic/Controls';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { Modal, Select, Switch } from '@keeco/components/basic';
import {
  MEETING_SCENES,
  MEETING_WHISPER_LEVELS,
  MEETING_WHISPER_LIMITS,
  MEETING_WHISPER_POLICY,
  meetingCaptureIssueLabel,
  meetingResearchStatusLabel,
  meetingSceneLabel,
  meetingWhisperKindLabel,
  meetingWhisperLevelLabel,
  type MeetingPoint,
  type MeetingWhisper
} from '@keeco/contracts';
import { formatMeetingClock } from './transcription';
import { meetingMarkdown } from './markdown';
import { meetingDetailSections, meetingTopicGroups } from './digest';
import { nearbyMeetingAudio } from './audioEvidence';
import { MeetingActionTodo, useMeetingTodos } from './MeetingActionTodo';
import { MeetingEvidence } from './MeetingEvidence';
import type { MeetingSource, MeetingDigest, SessionMeeting } from '@keeco/contracts';
import { exportMeetingFile } from './meetingExport';
import { apiQuery, readAgentAttachmentBlob } from '@keeco/shared/api';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import type { UnifiedMeeting } from './useUnifiedMeeting';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { MobileMeetingCompanion } from './MeetingCompanion';
import recordingBackground from '@keeco/shared/assets/mobile/settings/light.png';
import './UnifiedMeeting.css';

const recordingArtwork = [
  4, 35, 43, 10, 22, 15, 6, 10, 27, 21, 25, 42, 19, 8, 9, 11, 9, 38, 39, 6, 27, 15, 5, 11, 25, 13,
  33, 43, 15, 11, 10, 9, 12, 39, 33, 14, 30, 15, 5, 11, 22, 6, 38, 42, 10, 14, 10, 7, 15, 38, 26
];

export function MeetingControls({ meeting: m }: { meeting: UnifiedMeeting }) {
  const { i18n } = useTranslation();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  const settingsId = useId();
  const mobile = useMobileForm() && m.open;
  if (!m.open && !m.record) return null;
  const consumption = [
    m.record?.whisperUsage
      ? `回应已用 ${m.record.whisperUsage.rounds} 次模型调用，约 ${Math.ceil(m.record.whisperUsage.tokens / 1000)} 千 Token（本场上限 ${
          m.live.level === 'off' ? 0 : MEETING_WHISPER_POLICY[m.live.level].tokens / 1000
        } 千）`
      : '',
    m.recognizedAudio
      ? `本段送识别 ${formatMeetingClock(m.recognizedAudio.sentMs)}，跳过静音 ${formatMeetingClock(m.recognizedAudio.skippedMs)}`
      : ''
  ].filter(Boolean);
  const choices = meetingSpeech?.speechModelSelections(m.speechModels, m.transcriptionModel) ?? [];
  const audioUnsettled = Boolean(
    m.audioError || m.audioPending || m.pendingAudio || m.unsavedAudio.length
  );
  const savedRecording =
    m.record?.status === 'ended' &&
    !m.blocked &&
    !audioUnsettled &&
    !m.error &&
    m.record.audioSegments?.length &&
    m.record.audioSegments.every((segment) => segment.complete);
  const phase = m.busy
    ? 'busy'
    : m.startError || (!m.recording && audioUnsettled)
      ? 'error'
      : m.recording
        ? 'recording'
        : m.record?.status === 'ended'
          ? 'ended'
          : m.record?.status === 'paused'
            ? 'paused'
            : m.record
              ? 'interrupted'
              : 'ready';
  const StateIcon =
    phase === 'paused'
      ? Pause
      : phase === 'ended'
        ? Check
        : phase === 'error'
          ? CircleAlert
          : CircleDot;
  const native = hostCapability('mobileRuntime');
  const missingSpeechModel =
    !meetingSpeech ||
    !m.transcriptionModel ||
    (native && !choices.some((item) => item.value === m.transcriptionModel));
  const needsModelChoice =
    mobile &&
    !!m.record?.sources.length &&
    m.record.analysis !== 'running' &&
    !m.record.finalized &&
    (!m.analysisModel || !!m.analysisError || m.record.analysis === 'failed');
  const hero = mobile && (phase === 'recording' || phase === 'paused');
  return (
    <section className="sess-meeting-strip" aria-label="会议录音" data-state={phase}>
      <div className="sess-meeting-strip-main">
        <div className="sess-meeting-strip-status" data-hero={hero}>
          {hero && <img className="meeting-hero-background" src={recordingBackground} alt="" />}
          <strong role={m.startError ? 'alert' : 'status'}>
            <span className="sess-meeting-indicator" aria-hidden="true">
              <StateIcon size={18} />
            </span>
            <span>
              {m.startError ||
                (m.busy
                  ? m.awaitingAudioPermission
                    ? '等待音频授权…'
                    : m.starting
                      ? '正在启动录音…'
                      : '正在保存录音…'
                  : m.recording
                    ? hero && !m.speechStatus
                      ? interfaceCopy('正在转写')
                      : '录音中'
                    : audioUnsettled
                      ? interfaceCopy('录音尚未保存')
                      : m.record?.status === 'ended'
                        ? '会议已结束'
                        : m.record?.status === 'recording'
                          ? '录音待恢复'
                          : m.record?.status === 'interrupted'
                            ? '录音已中断'
                            : m.record
                              ? '录音已暂停'
                              : '友声')}
            </span>
            {phase === 'ended' && savedRecording ? (
              <small>{interfaceCopy('录音已保存')}</small>
            ) : null}
          </strong>
          {mobile && (
            <Button
              type="text"
              onClick={() => setSettingsOpen(true)}
              aria-label={interfaceCopy('友声设置')}
            >
              {interfaceCopy('友声')} <Settings2 size={16} aria-hidden />
            </Button>
          )}
          <time role="timer" aria-label="录音时长">
            {formatMeetingClock(m.elapsed)}
          </time>
          {hero && (
            <div className="meeting-hero-wave" aria-hidden>
              {recordingArtwork.map((height, index) => (
                <i key={index} style={{ height: m.recording ? height : 4 }} />
              ))}
            </div>
          )}
        </div>
        <div className="sess-meeting-strip-actions" role="group" aria-label="录音工具">
          {!mobile && (
            <IconButton
              label="友声设置"
              icon={<Settings2 size={16} aria-hidden />}
              onClick={() => setSettingsOpen(true)}
            />
          )}
          {m.awaitingAudioPermission || (native && m.starting) ? (
            <Button
              size="small"
              mobileAction={mobile ? 'secondary' : undefined}
              onClick={m.cancelAudioRequest}
            >
              取消启动
            </Button>
          ) : m.recording ? (
            <Button
              mobileAction={mobile ? 'primary' : undefined}
              aria-label={interfaceCopy(mobile ? '暂停录音' : '暂停')}
              title="暂停录音"
              variant="filled"
              icon={<Pause size={16} aria-hidden />}
              disabled={m.busy}
              onClick={() => void m.stop('paused')}
            >
              {interfaceCopy(mobile ? '暂停录音' : '暂停')}
            </Button>
          ) : (
            <Button
              mobileAction={mobile ? 'primary' : undefined}
              variant="filled"
              icon={<Play size={16} aria-hidden />}
              loading={m.busy}
              disabled={m.busy || !!m.pendingAudio || m.pendingState}
              onClick={() =>
                native && missingSpeechModel ? setSettingsOpen(true) : void m.start()
              }
            >
              {native && missingSpeechModel
                ? interfaceCopy('选择语音模型')
                : m.startError
                  ? '重试录音'
                  : m.record
                    ? '继续录音'
                    : '开始录音并整理'}
            </Button>
          )}
          {m.startError &&
            m.audioSource === 'system-and-microphone' &&
            /系统声音|系统音频|系统音轨/.test(m.startError) && (
              <Button
                mobileAction={mobile ? 'secondary' : undefined}
                size="small"
                disabled={m.busy}
                onClick={() => void m.start({ audioSource: 'microphone' })}
              >
                仅录麦克风
              </Button>
            )}
          {m.record && m.record.status !== 'ended' ? (
            <Button
              mobileAction={mobile ? 'secondary' : undefined}
              className="sess-meeting-end"
              aria-label="结束会议"
              title="结束会议"
              icon={<Square size={16} aria-hidden />}
              disabled={m.busy}
              onClick={() => setEnding(true)}
            >
              {interfaceCopy(mobile ? '结束会议' : '结束')}
            </Button>
          ) : null}
        </div>
      </div>
      {m.speechStatus && (
        <StatusNotice as="div" tone="info" className="sess-meeting-strip-notice" role="status">
          {m.speechStatus}
        </StatusNotice>
      )}
      {m.recording ? (
        <p className="sess-meeting-live-caption" aria-label="当前转写">
          <AudioLines size={15} aria-hidden="true" />
          <span>{m.interim || '正在听，请说话…'}</span>
        </p>
      ) : null}
      {m.record?.research?.error && (
        <StatusNotice as="div" tone="error" className="sess-meeting-strip-notice" role="alert">
          <span>{m.record.research.error}</span>
          <Button size="small" disabled={m.researchBusy} onClick={() => void m.setResearch(true)}>
            重试跟进
          </Button>
        </StatusNotice>
      )}
      {!m.recording && missingSpeechModel && !(mobile && m.record?.status === 'ended') ? (
        <StatusNotice as="div" tone="warning" className="sess-meeting-strip-notice" role="status">
          <span>
            {m.transcriptionModel
              ? interfaceCopy('所选语音模型暂不可用，请在语音与录制设置中重新选择。')
              : interfaceCopy('请先选择默认语音模型')}
          </span>
          <Button size="small" disabled={m.busy} onClick={() => setSettingsOpen(true)}>
            选择模型
          </Button>
        </StatusNotice>
      ) : null}
      {m.record?.analysis === 'failed' || m.analysisError ? (
        <StatusNotice as="div" tone="error" className="sess-meeting-strip-notice" role="alert">
          <span>
            <ProductStatus
              domain="meeting"
              value="整理失败"
              description={m.analysisError || m.record?.error}
            />
            {m.recording ? ' 录音仍在继续。' : ''}
          </span>
          {(!needsModelChoice || m.analysisModel) && (
            <Button
              size="small"
              disabled={m.analysisBusy}
              onClick={() => void m.analyze(true).catch(() => undefined)}
            >
              {m.analysisBusy ? '正在重试…' : '重试整理'}
            </Button>
          )}
        </StatusNotice>
      ) : m.record && !m.record.finalized ? (
        <small role="status">
          {m.analysisBusy ? (
            '正在启动整理…'
          ) : m.record.analysis === 'running' ? (
            <ProductStatus domain="meeting" value="整理中" />
          ) : m.record.status === 'ended' && !m.record.sources.length ? (
            <ProductStatus domain="meeting" value={meetingStatusLabel(m.record)} />
          ) : !m.analysisModel ? (
            mobile ? null : (
              '请在输入框选择整理模型'
            )
          ) : (
            <ProductStatus domain="meeting" value={meetingStatusLabel(m.record)} />
          )}
        </small>
      ) : null}
      {needsModelChoice && (
        <div className="meeting-analysis-choice">
          {m.models.length ? (
            <Select
              aria-label={interfaceCopy('选择整理模型')}
              placeholder={interfaceCopy('选择整理模型')}
              value={undefined}
              options={m.models.map((item) => ({ value: item.id, label: item.label }))}
              disabled={m.analysisBusy}
              onChange={(value: string) =>
                void m
                  .analyze(m.record?.analysis === 'failed' || !!m.analysisError, value)
                  .catch(() => undefined)
              }
            />
          ) : (
            <Button onClick={() => m.setOpen(false)}>{interfaceCopy('返回会话选择模型')}</Button>
          )}
        </div>
      )}
      {m.record?.status === 'ended' && !m.record.sources.length && (
        <StatusNotice as="p" tone="info" role="status">
          没有可整理的转写。可以继续录音，或在友声设置中检查语音服务。
        </StatusNotice>
      )}
      {m.audioError || (!m.recording && !m.busy && m.audioPending > 0) ? (
        <StatusNotice as="div" tone="error" className="sess-meeting-strip-notice" role="alert">
          <span>{m.audioError || `${m.audioPending} 段录音待恢复保存`}</span>
          <Button size="small" disabled={m.busy} onClick={() => void m.retry()}>
            恢复保存
          </Button>
        </StatusNotice>
      ) : null}
      {m.record?.status === 'recording' && !m.recording && !m.busy ? (
        <small>录音未在此窗口运行，已保存内容仍保留。</small>
      ) : null}
      {m.error && m.error !== m.startError && m.error !== m.audioError ? (
        <StatusNotice as="div" tone="error" className="sess-meeting-strip-notice" role="alert">
          <span>{m.error}</span>{' '}
          {m.pendingState || m.pendingTranscript || m.pendingAudio ? (
            <Button size="small" disabled={m.busy} onClick={() => void m.retry()}>
              重试保存
            </Button>
          ) : null}
        </StatusNotice>
      ) : null}
      {m.recoveryExportError && (m.unsavedTranscript.length > 0 || m.unsavedAudio.length > 0) && (
        <StatusNotice as="p" tone="error" role="alert">
          {m.recoveryExportError}
        </StatusNotice>
      )}
      {m.unsavedTranscript.length > 0 && (
        <StatusNotice as="div" tone="error" role="alert" className="sess-meeting-strip-notice">
          <span>部分转写未保存</span>
          <Button disabled={m.recoveryExportBusy} onClick={() => void m.exportUnsavedTranscript()}>
            导出
          </Button>
          <ConfirmActionButton
            confirmTitle="丢弃未保存的转写？"
            confirmContent="丢弃后将无法恢复这部分文字。"
            confirmLabel="丢弃"
            onConfirm={m.discardUnsavedTranscript}
          >
            丢弃
          </ConfirmActionButton>
        </StatusNotice>
      )}
      {m.unsavedAudio.map((audio) => (
        <StatusNotice
          as="div"
          tone="error"
          key={audio.key}
          role="alert"
          className="sess-meeting-strip-notice"
        >
          <span>录音片段未保存：{audio.blockedReason}</span>
          <Button
            disabled={m.recoveryExportBusy}
            onClick={() => void m.exportUnsavedAudio(audio.key)}
          >
            导出
          </Button>
          <ConfirmActionButton onConfirm={() => m.discardUnsavedAudio(audio.key)}>
            丢弃
          </ConfirmActionButton>
        </StatusNotice>
      ))}
      <Modal
        title="结束会议？"
        open={ending}
        overlaySize="compact"
        onCancel={() => setEnding(false)}
        footer={
          <>
            <Button onClick={() => setEnding(false)}>取消</Button>
            <Button
              type="primary"
              onClick={() => {
                setEnding(false);
                void m.stop('ended');
              }}
            >
              结束会议
            </Button>
          </>
        }
      >
        <p>将停止录音并保存已记录的内容。</p>
      </Modal>
      <Modal
        title="友声设置"
        open={settingsOpen}
        onCancel={() => setSettingsOpen(false)}
        footer={null}
        overlaySize="compact"
        destroyOnHidden
      >
        <div className="sess-meeting-settings">
          <SlotOutlet
            name="plugin.model"
            entryKey="speech-transcription"
            owner={{
              scopeKey: m.record?.sessionId ?? 'meeting-settings',
              capability: 'speech-transcription',
              value: m.transcriptionModel,
              onChange: m.setTranscriptionModel,
              disabledReason:
                m.recording || m.busy ? '暂停录音并等待保存完成后可切换转写模型' : undefined,
              options: choices.map((item) => ({
                value: item.value,
                label: localizedAssetField(item, 'name', i18n.language),
                description: item.designation
                  ? `${item.designation} · 企业指定`
                  : localizedAssetField(item, 'source', i18n.language)
              })),
              error: m.speechModelsError,
              onRefresh: () => void m.refreshSpeechModels()
            }}
            fallback={<p role="status">转写模型选择暂不可用，请检查插件状态。</p>}
          />
          {m.systemAudioAvailable && (
            <Select
              aria-label="录音来源"
              variant="borderless"
              value={m.audioSource}
              disabled={m.recording || m.busy}
              onChange={m.setAudioSource}
              options={[
                { value: 'system-and-microphone', label: '系统声音＋麦克风' },
                { value: 'microphone', label: '仅麦克风' }
              ]}
            />
          )}
          <small>语音模型与插件默认选择同步；录音来源单独保存。</small>
          <Select
            aria-label="场景"
            variant="borderless"
            value={m.live.scene}
            onChange={(scene) => m.setLive({ ...m.live, scene })}
            options={MEETING_SCENES.map((scene) => ({
              value: scene,
              label: `场景：${meetingSceneLabel(scene)}`
            }))}
          />
          <Select
            aria-label="回应频度"
            variant="borderless"
            value={m.live.level}
            onChange={(level) => m.setLive({ ...m.live, level })}
            options={MEETING_WHISPER_LEVELS.map((level) => ({
              value: level,
              label: `回应：${meetingWhisperLevelLabel(level)}`
            }))}
          />
          <Select
            aria-label="回应模型"
            variant="borderless"
            value={m.live.modelId ?? ''}
            onChange={(modelId) => {
              const { modelId: _previous, ...live } = m.live;
              m.setLive(modelId ? { ...live, modelId } : live);
            }}
            options={[
              { value: '', label: '回应模型：跟随整理模型' },
              ...m.models.map((model) => ({
                value: model.id,
                label: `回应模型：${model.label}`
              })),
              ...(m.live.modelId && !m.models.some((model) => model.id === m.live.modelId)
                ? [{ value: m.live.modelId, label: `回应模型：${m.live.modelId}` }]
                : [])
            ]}
          />
          <small>回应调用频繁，选一个响应快、价格低的模型能明显降低消耗。</small>
          <div className="sess-meeting-settings-followup">
            <label className="sess-meeting-research-label" htmlFor={`${settingsId}-gate`}>
              静音时不送识别
            </label>
            <Switch
              id={`${settingsId}-gate`}
              aria-label="静音时不送识别"
              checked={m.gateSilence}
              disabled={m.recording || m.busy}
              onChange={m.setGateSilence}
            />
            <span>语音识别按送出的音频时长计费；原始录音不受影响。</span>
          </div>
          {consumption.length ? <small role="status">{consumption.join('；')}</small> : null}
          {m.settingsError ? (
            <StatusNotice as="div" tone="error" role="alert">
              <small>{m.settingsError}</small>
              {m.settingsSavePending && (
                <Button size="small" onClick={m.retrySettings}>
                  重试保存设置
                </Button>
              )}
            </StatusNotice>
          ) : null}
          {m.record && (
            <div className="sess-meeting-settings-followup">
              <label
                className="sess-meeting-research-label"
                htmlFor={`meeting-research-${m.record.id}`}
              >
                会后跟进
              </label>
              <Switch
                id={`meeting-research-${m.record.id}`}
                aria-label="会后跟进"
                checked={m.record.research?.enabled ?? false}
                disabled={m.researchBusy}
                onChange={(enabled) => void m.setResearch(enabled)}
              />
              <span>仅使用本会话内容和附件，可能产生模型费用。</span>
              {/* The backend projects follow-up status on every read; show its
                  progress rather than reducing follow-up to an on/off switch. */}
              {m.record.research?.enabled && m.record.research.status ? (
                <span role="status">
                  {interfaceCopy('跟进状态')} ·{' '}
                  {meetingResearchStatusLabel(m.record.research.status)}
                </span>
              ) : null}
              {m.researchError ? (
                <StatusNotice as="span" tone="error" role="alert">
                  {m.researchError}
                </StatusNotice>
              ) : null}
            </div>
          )}
        </div>
      </Modal>
    </section>
  );
}

export function MeetingTranscript({ meeting: m }: { meeting: UnifiedMeeting }) {
  const [expanded, setExpanded] = useState(false);
  if (!m.record || (!m.record.sources.length && !m.recording)) return null;
  const sources = expanded ? m.record.sources : m.recording ? m.record.sources.slice(-3) : [];
  const anchor = (whisper: MeetingWhisper) => Math.max(...whisper.sources);
  // Collapsed, a remark outlives the three visible sentences it answered.
  const whispers = expanded
    ? (m.record.whispers ?? [])
    : m.recording
      ? (m.record.whispers ?? [])
          .filter(
            (whisper) => anchor(whisper) > m.record!.sources.length - MEETING_WHISPER_LIMITS.fresh
          )
          .slice(-2)
      : [];
  const first = sources[0]?.position ?? Infinity;
  const remarks = (items: MeetingWhisper[]) =>
    items.map((whisper) => (
      <p key={whisper.id} className="sess-meeting-whisper">
        <MessageCircle size={16} aria-hidden="true" />
        <span>
          <strong>{meetingWhisperKindLabel(whisper.kind)}</strong>
          {whisper.text}
        </span>
        {whisper.kind === 'translation' ? null : (
          <Button size="small" onClick={() => m.followUp(whisper)}>
            追问
          </Button>
        )}
      </p>
    ));
  return (
    <div className="sess-meeting-transcript-group">
      <div className="sess-meeting-start">
        <time>
          {new Date(m.record.createdAt).toLocaleTimeString('zh-CN', {
            hour: '2-digit',
            minute: '2-digit'
          })}
        </time>
        开始录音
      </div>
      <section className="sess-meeting-timeline" aria-label="实时转写与友声">
        <header>
          <Mic size={22} />
          <strong>实时转写</strong>
          <span className="sess-meeting-strip-spacer" />
          <Button
            disabled={!m.record.sources.length && !m.recording}
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
          >
            {expanded ? '收起原文' : '展开原文'}
            <ChevronDown size={15} />
          </Button>
        </header>
        {remarks(whispers.filter((whisper) => anchor(whisper) < first))}
        {sources.map((source) => (
          <Fragment key={source.position}>
            <p>
              <time>{formatMeetingClock(source.elapsedMs)}</time>
              <span>
                {source.speaker ? (
                  <em className="sess-meeting-speaker">
                    {source.speaker === 'me' ? '我' : '对方'}
                  </em>
                ) : null}
                {source.text}
              </span>
            </p>
            {remarks(whispers.filter((whisper) => anchor(whisper) === source.position))}
          </Fragment>
        ))}
        {m.recording ? (
          <p className="sess-meeting-interim">
            <AudioLines size={24} />
            <span>{m.interim || '正在识别…'}</span>
          </p>
        ) : null}
      </section>
    </div>
  );
}

/** Actual processing receipts only; meeting conclusions stay in the workspace. */
export function MeetingRecordPane({
  meeting: m,
  embedded = false,
  controls,
  compact = false,
  mediaContainer
}: {
  meeting: UnifiedMeeting;
  embedded?: boolean;
  controls?: ReactNode;
  compact?: boolean;
  mediaContainer?: HTMLElement | null;
}) {
  return (
    <MeetingRecordContent
      key={m.record ? `${m.record.sessionId}:${m.record.id}` : 'pending'}
      meeting={m}
      embedded={embedded}
      controls={controls}
      compact={compact}
      mediaContainer={mediaContainer}
    />
  );
}

function MeetingRecordContent({
  meeting: m,
  embedded,
  controls,
  compact,
  mediaContainer
}: {
  meeting: UnifiedMeeting;
  embedded: boolean;
  controls?: ReactNode;
  compact: boolean;
  mediaContainer?: HTMLElement | null;
}) {
  const tabId = useId();
  const mobile = useMobileForm() && !compact;
  const ended = m.record?.status === 'ended';
  const live = mobile && !!m.record && !ended;
  const captureActive = m.recording || m.starting;
  const [tab, setTab] = useState<'notes' | 'transcript' | 'history'>(
    controls && !m.record?.digest && m.record?.status !== 'ended' ? 'transcript' : 'notes'
  );
  useEffect(() => {
    if (mobile) setTab(ended ? 'notes' : 'transcript');
  }, [mobile, ended]);
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({});
  const [actionOwner, setActionOwner] = useState<string>();
  const [selected, setSelected] = useState<number>();
  const locatePending = useRef(false);
  const [historyRevision, setHistoryRevision] = useState<number>();
  const [history, setHistory] = useState<SessionMeeting>();
  const [historyError, setHistoryError] = useState('');
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [exportName, setExportName] = useState('');
  const [exportError, setExportError] = useState('');
  const exportAbort = useRef<AbortController | null>(null);
  const [returnTab, setReturnTab] = useState<'notes' | 'history'>();
  const returnPoint = useRef<string | undefined>(undefined);
  const [playbackError, setPlaybackError] = useState('');
  const playbackRequest = useRef<{ id: string; seconds: number; play: boolean } | null>(null);
  const [selectedAudio, setSelectedAudio] = useState<string>();
  const [locatedAudio, setLocatedAudio] = useState<string>();
  const audioPlayer = useRef<HTMLAudioElement>(null);
  const value = m.record;
  const followups = useMeetingTodos(
    tab === 'notes' && value?.digest?.actions.length ? value.sessionId : undefined
  );
  const revisions = history?.revisions ?? value?.revisions;
  useEffect(() => () => exportAbort.current?.abort(), []);
  useEffect(() => {
    if (tab !== 'history' || !value || value.revisions) return;
    const abort = new AbortController();
    setHistoryLoading(true);
    setHistoryError('');
    void apiQuery<{ meeting: SessionMeeting | null }>(
      `/api/v1/sessions/${encodeURIComponent(value.sessionId)}/meeting`,
      { signal: abort.signal, query: { history: 1 } }
    )
      .then(({ meeting }) => {
        if (abort.signal.aborted) return;
        if (!meeting || meeting.id !== value.id) throw new Error('会议记录已变化，请重新打开。');
        setHistory(meeting);
        setHistoryRevision((previous) => previous ?? meeting.revisions?.at(-1)?.revision);
      })
      .catch(() => {
        if (!abort.signal.aborted) setHistoryError('整理记录读取失败，请重试。');
      })
      .finally(() => {
        if (!abort.signal.aborted) setHistoryLoading(false);
      });
    return () => abort.abort();
  }, [tab, value?.id, value?.sessionId, value?.revision, historyAttempt]);
  const audioIds = value?.audioIds ?? [];
  const audioIndex = Math.max(0, audioIds.indexOf(selectedAudio ?? ''));
  const audioId = audioIds[audioIndex];
  const nativePlayback = hostCapability('mobileRuntime');
  const [audioReadAttempt, setAudioReadAttempt] = useState(0);
  const [loadedAudio, setLoadedAudio] = useState<{ id: string; url: string }>();
  useEffect(() => {
    if (!nativePlayback || !audioId) return;
    const controller = new AbortController();
    let url: string | undefined;
    setLoadedAudio(undefined);
    setPlaybackError('');
    void readAgentAttachmentBlob(audioId, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setLoadedAudio({ id: audioId, url });
      })
      .catch(() => {
        if (!controller.signal.aborted) setPlaybackError('录音读取失败，请重试。');
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [nativePlayback, audioId, audioReadAttempt]);
  const audioSegment = value?.audioSegments?.find((item) => item.attachmentId === audioId);
  function selectTab(next: typeof tab) {
    if (next === 'history' && historyRevision === undefined)
      setHistoryRevision(revisions?.at(-1)?.revision);
    setTab(next);
  }
  useEffect(() => {
    const player = audioPlayer.current;
    return () => player?.pause();
  }, [audioId]);
  useEffect(() => {
    if (m.recording || m.starting) {
      playbackRequest.current = null;
      audioPlayer.current?.pause();
    }
  }, [m.recording, m.starting]);
  function chooseAudio(id: string) {
    playbackRequest.current = null;
    setPlaybackError('');
    setSelectedAudio(id);
    setLocatedAudio(undefined);
  }
  function audioLabel(id: string, index: number) {
    const segment = value?.audioSegments?.find((item) => item.attachmentId === id);
    return `片段 ${index + 1} / ${audioIds.length}${segment ? ` · ${formatMeetingClock(segment.startMs)}–${formatMeetingClock(segment.endMs)}` : ''}`;
  }
  function locate(source: MeetingSource) {
    if (tab !== 'transcript') {
      setReturnTab(tab);
    }
    locatePending.current = true;
    setTab('transcript');
    setSelected(source.position);
  }
  useEffect(() => {
    if (tab !== 'transcript' || selected === undefined || !locatePending.current) return;
    locatePending.current = false;
    const node = document.getElementById(`${tabId}-source-${selected}`);
    node?.scrollIntoView?.({ block: 'nearest' });
    node?.focus({ preventScroll: true });
  }, [tab, selected, tabId]);
  function startPlayback() {
    const request = playbackRequest.current;
    const player = audioPlayer.current;
    if (!request || !player || request.id !== audioId || player.readyState < 1) return;
    playbackRequest.current = null;
    player.currentTime = Math.max(
      0,
      Math.min(
        request.seconds,
        Number.isFinite(player.duration) ? Math.max(0, player.duration - 0.1) : request.seconds
      )
    );
    if (!request.play) {
      player.pause();
      return;
    }
    void player.play().catch(() => setPlaybackError('无法自动播放，请使用播放器重试。'));
  }
  function listen(source: MeetingSource, play = true) {
    if (captureActive) return;
    const segment = value && nearbyMeetingAudio(value, source);
    if (!segment) return;
    setPlaybackError('');
    playbackRequest.current = {
      id: segment.attachmentId,
      play,
      seconds:
        Math.max(0, Math.min(source.elapsedMs, segment.endMs) - segment.startMs - 8000) / 1000
    };
    setSelectedAudio(segment.attachmentId);
    setLocatedAudio(segment.attachmentId);
    if (audioId === segment.attachmentId && audioPlayer.current) {
      if (audioPlayer.current.readyState >= 1) startPlayback();
      else audioPlayer.current.load();
    }
  }
  useEffect(() => {
    if (!playbackRequest.current || playbackRequest.current.id !== audioId) return;
    audioPlayer.current?.load();
  }, [audioId]);
  function reference(point: MeetingPoint) {
    return value ? (
      <MeetingEvidence
        meeting={value}
        point={point}
        onLocate={(source) => {
          returnPoint.current = JSON.stringify(point);
          locate(source);
        }}
        onListen={listen}
      />
    ) : null;
  }
  const archived =
    historyRevision === undefined
      ? revisions?.at(-1)
      : revisions?.find((entry) => entry.revision === historyRevision);
  const shownDigest: MeetingDigest | undefined =
    tab === 'history' ? archived?.digest : value?.digest;
  const actionOwners = [...new Set((shownDigest?.actions ?? []).map((point) => point.owner))];
  const selectedOwner = actionOwner && actionOwners.includes(actionOwner) ? actionOwner : undefined;
  function pointBody(point: MeetingPoint) {
    return (
      <>
        <span>{point.text}</span>
        {'owner' in point ? (
          <div className="sess-meeting-action-meta">
            <span>
              <UserRound size={12} aria-hidden="true" />
              负责人：{String(point.owner)}
            </span>
            <span>
              <CalendarDays size={12} aria-hidden="true" />
              期限：{'due' in point ? String(point.due) : '待确认'}
            </span>
          </div>
        ) : null}
        {reference(point)}
      </>
    );
  }
  function ungrouped(points: MeetingPoint[] = []) {
    return points.filter((point) => !point.topic);
  }
  function followupFor(point: MeetingPoint) {
    if (tab !== 'notes' || !value?.digest) return null;
    const index = value.digest.actions.findIndex((action) => action === point);
    return index < 0 ? null : (
      <MeetingActionTodo
        key={`${value.id}:${value.revision}:${index}`}
        meeting={value}
        index={index}
        linked={followups.todos}
        confirmed={followups.confirmed}
        refresh={followups.refresh}
      />
    );
  }
  function section(
    kind: 'notes' | 'decisions' | 'actions' | 'requirements' | 'issues' | 'risks' | 'questions',
    title: string,
    points: MeetingPoint[],
    options: { core?: boolean; topic?: boolean; controls?: React.ReactNode } = {}
  ) {
    if (!points.length) return null;
    const Icon = {
      notes: NotebookPen,
      decisions: CheckCheck,
      actions: ListTodo,
      requirements: ListChecks,
      issues: CircleAlert,
      risks: TriangleAlert,
      questions: CircleHelp
    }[kind];
    return (
      <section className="sess-meeting-note-section" data-kind={kind} data-core={options.core}>
        <h3>
          <Icon size={17} aria-hidden="true" />
          {title}
        </h3>
        {options.controls}
        {points.length ? (
          <ul>
            {(options.core && !expandedSections[title] ? points.slice(0, 3) : points).map(
              (point, index) => (
                <li key={index}>
                  {options.topic && point.topic ? (
                    <span className="sess-meeting-point-label">{point.topic}</span>
                  ) : null}
                  {pointBody(point)}
                  {kind === 'actions' && followupFor(point)}
                </li>
              )
            )}
          </ul>
        ) : null}
        {options.core && points.length > 3 ? (
          <Button
            className="sess-meeting-expand"
            aria-expanded={!!expandedSections[title]}
            aria-label={`${expandedSections[title] ? '收起' : '展开全部'}${title}`}
            onClick={() =>
              setExpandedSections((previous) => ({ ...previous, [title]: !previous[title] }))
            }
          >
            {expandedSections[title] ? '收起' : `展开其余 ${points.length - 3} 项`}
          </Button>
        ) : null}
      </section>
    );
  }
  async function download() {
    if (!value || exporting) return;
    const abort = new AbortController();
    exportAbort.current = abort;
    setExporting(true);
    setExportError('');
    setExportName('');
    try {
      const { meeting } = await apiQuery<{ meeting: SessionMeeting | null }>(
        `/api/v1/sessions/${encodeURIComponent(value.sessionId)}/meeting`,
        { signal: abort.signal, query: { history: 1 } }
      );
      if (abort.signal.aborted) return;
      if (!meeting || meeting.id !== value.id || meeting.sessionId !== value.sessionId)
        throw new Error('会议记录已变化');
      const file = new File([meetingMarkdown(meeting)], '会议笔记与纪要.md', {
        type: 'text/markdown;charset=utf-8'
      });
      if ((await exportMeetingFile(file, abort.signal)) && !abort.signal.aborted)
        setExportName(file.name);
    } catch (cause) {
      if (!abort.signal.aborted)
        setExportError(
          nativePlayback && cause instanceof Error ? cause.message : '导出失败，请重试。'
        );
    } finally {
      if (!abort.signal.aborted) setExporting(false);
    }
  }
  return (
    <aside
      className="sess-meeting-pane"
      aria-label="会议记录"
      data-embedded={embedded}
      data-mobile={mobile}
      data-live={live}
      data-compact={compact}
      data-recording={captureActive}
    >
      {!embedded ? (
        <header>
          <span className="sess-meeting-pane-symbol" aria-hidden="true">
            <NotebookPen size={20} />
          </span>
          <div className="sess-meeting-pane-title">
            <strong>会议记录</strong>
          </div>
          <span className="sess-meeting-strip-spacer" />
          <CloseButton label="关闭会议记录" onClick={() => m.setOpen(false)} />
        </header>
      ) : null}
      {controls}
      {live && tab === 'transcript' ? (
        <div className="meeting-live-heading">
          <strong>{interfaceCopy('实时转写')}</strong>
          <Button
            type={mobile ? 'link' : 'text'}
            inline={mobile}
            onClick={() => selectTab('notes')}
          >
            {interfaceCopy('回顾决定')} <ChevronRight size={16} aria-hidden />
          </Button>
        </div>
      ) : (
        <div className="sess-meeting-tabs" hidden={compact}>
          <ViewTabs
            id={tabId}
            panelId={`${tabId}-panel`}
            value={tab}
            label="会议记录内容"
            onChange={selectTab}
            items={
              mobile
                ? [
                    { key: 'transcript', label: interfaceCopy('原始转写') },
                    { key: 'notes', label: interfaceCopy('会议纪要') },
                    { key: 'history', label: interfaceCopy('整理记录') }
                  ]
                : [
                    { key: 'notes', label: 'AI 整理' },
                    { key: 'transcript', label: '原始转写' },
                    { key: 'history', label: '整理记录' }
                  ]
            }
          />
        </div>
      )}
      <div
        className="sess-meeting-pane-body"
        role={live && tab === 'transcript' ? 'region' : 'tabpanel'}
        id={`${tabId}-panel`}
        aria-label={live && tab === 'transcript' ? interfaceCopy('实时转写') : undefined}
        aria-labelledby={live && tab === 'transcript' ? undefined : `${tabId}-${tab}-tab`}
        hidden={compact}
      >
        {m.analysisError || value?.error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {m.analysisError || value?.error}
          </StatusNotice>
        ) : null}
        {value?.captureIssues?.length ? (
          <Disclosure className="sess-meeting-capture-issues">
            <Disclosure.Summary>
              {value.captureIssues.length} 次采集中断 · 请核对中断处
            </Disclosure.Summary>
            <ul>
              {value.captureIssues.map((issue) => (
                <li key={issue.captureId}>
                  {formatMeetingClock(issue.atMs)} · {meetingCaptureIssueLabel(issue.reason)}
                </li>
              ))}
            </ul>
          </Disclosure>
        ) : null}
        {tab === 'history' ? (
          <div className="sess-meeting-history">
            <Select
              aria-label="整理版本"
              value={archived?.revision}
              placeholder="选择整理版本"
              onChange={setHistoryRevision}
              options={[...(revisions ?? [])].reverse().map((entry) => ({
                value: entry.revision,
                label: `${new Date(entry.at).toLocaleString()}${entry.final ? ' · 会后整理' : ''}`
              }))}
            />
            {archived ? (
              // The export names each revision's model, call and transcript
              // coverage; the history pane must not drop them either.
              <p className="sess-meeting-muted">
                {interfaceCopy('模型 {{v0}}', { v0: archived.modelId })}
                {' · '}
                {interfaceCopy('调用 {{v0}}', { v0: archived.callId })}
                {' · '}
                {interfaceCopy('转写 1–{{v0}}', { v0: String(archived.through) })}
                {archived.captureIssues.length
                  ? ' · ' +
                    interfaceCopy('采集中断 {{v0}} 次', {
                      v0: String(archived.captureIssues.length)
                    }) +
                    ' · ' +
                    meetingCaptureIssueLabel(archived.captureIssues[0]!.reason)
                  : ''}
              </p>
            ) : null}
            {historyLoading ? <ContentState busy title={'正在读取整理记录…'} /> : null}
            {historyError ? (
              <StatusNotice as="p" tone="error" role="alert">
                {historyError}
                <Button onClick={() => setHistoryAttempt((attempt) => attempt + 1)}>重试</Button>
              </StatusNotice>
            ) : null}
            {!historyLoading && !historyError && !revisions?.length ? (
              <StatusNotice as="p" tone="neutral" className="sess-meeting-muted">
                暂无整理记录
              </StatusNotice>
            ) : null}
          </div>
        ) : null}
        {tab !== 'transcript' ? (
          <>
            {tab === 'notes' &&
            !m.analysisError &&
            value?.analysis !== 'failed' &&
            !Object.values(shownDigest ?? {}).some((points) => points?.length) ? (
              <StatusNotice
                as="p"
                tone={value?.sources.length ? 'info' : 'neutral'}
                className="sess-meeting-muted"
              >
                {value?.sources.length ? '等待整理结果' : '暂无会议内容'}
              </StatusNotice>
            ) : null}
            {tab === 'notes' &&
            value &&
            value.sources.length > 0 &&
            value.processedThrough < value.sources.length ? (
              // The export names 已整理 X/Y 段; the live notes must not imply the
              // whole transcript is summarized while segments remain unprocessed.
              <p className="sess-meeting-muted">
                已整理 {value.processedThrough}/{value.sources.length} 段
              </p>
            ) : null}
            {section('notes', '核心内容', shownDigest?.overview ?? [], { core: true })}
            {section('decisions', '已定事项', shownDigest?.decisions ?? [], {
              core: true,
              topic: true
            })}
            {followups.failed && tab === 'notes' && (
              <StatusNotice as="p" tone="info" role="status">
                关联待办暂不可读。<Button onClick={followups.refresh}>重试</Button>
              </StatusNotice>
            )}
            {section(
              'actions',
              '下一步',
              (shownDigest?.actions ?? []).filter(
                (point) => !selectedOwner || point.owner === selectedOwner
              ),
              {
                core: true,
                topic: true,
                controls:
                  actionOwners.length > 1 ? (
                    <Select
                      className="sess-meeting-owner-filter"
                      aria-label="按负责人筛选待办"
                      variant="borderless"
                      value={selectedOwner ?? ''}
                      onChange={(owner) => setActionOwner(owner || undefined)}
                      options={[
                        { value: '', label: '全部负责人' },
                        ...actionOwners
                          .filter(Boolean)
                          .map((owner) => ({ value: owner, label: owner }))
                      ]}
                    />
                  ) : null
              }
            )}
            {section('questions', '待确认', shownDigest?.questions ?? [], {
              core: true,
              topic: true
            })}
            {meetingTopicGroups(shownDigest, meetingDetailSections).map(({ title, items }) => (
              <section className="sess-meeting-note-section sess-meeting-topic" key={title}>
                <h3>{title}</h3>
                <ul>
                  {items.map(({ point, label }, index) => (
                    <li key={index}>
                      {label ? <span className="sess-meeting-point-label">{label}</span> : null}
                      {pointBody(point)}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {section(
              'notes',
              '讨论重点',
              (shownDigest?.notes ?? []).filter(
                (point) =>
                  !point.topic && !shownDigest?.overview.some((item) => item.text === point.text)
              )
            )}
            {section('requirements', '需求', ungrouped(shownDigest?.requirements))}
            {section('issues', '问题', ungrouped(shownDigest?.issues))}
            {section('risks', '风险', ungrouped(shownDigest?.risks))}
            {tab === 'notes' &&
            value?.status === 'recording' &&
            shownDigest?.currentDiscussion?.length ? (
              <div className="sess-meeting-current-discussion">
                {section('notes', '当前正在聊', shownDigest.currentDiscussion)}
              </div>
            ) : null}
          </>
        ) : (
          <>
            {returnTab ? (
              <Button
                onClick={() => {
                  setTab(returnTab);
                  requestAnimationFrame(() => {
                    const panel = document.getElementById(`${tabId}-panel`);
                    const origin = Array.from(
                      panel?.querySelectorAll<HTMLElement>('[data-meeting-point]') ?? []
                    ).find((node) => node.dataset.meetingPoint === returnPoint.current);
                    const button = (origin ?? panel)?.querySelector<HTMLButtonElement>(
                      `[data-meeting-reference="${selected}"]`
                    );
                    const details = button?.closest('details');
                    if (details) details.open = true;
                    button?.focus();
                  });
                }}
              >
                返回{returnTab === 'history' ? '整理记录' : '要点'}
              </Button>
            ) : null}
            {!value?.sources.length && !m.interim ? (
              <StatusNotice as="p" tone="neutral" className="sess-meeting-muted">
                暂无转写
              </StatusNotice>
            ) : null}
            <ol className="sess-meeting-original">
              {value?.sources.map((source) => (
                <li
                  key={source.position}
                  id={`${tabId}-source-${source.position}`}
                  tabIndex={-1}
                  data-selected={selected === source.position}
                >
                  <div className="sess-meeting-source-tools">
                    {mobile && (
                      <strong className="meeting-transcript-speaker">
                        {interfaceCopy(
                          source.speaker ? (source.speaker === 'me' ? '我' : '对方') : '转写'
                        )}
                      </strong>
                    )}
                    <time title="转写接收时间，并非精确发言时间">
                      {formatMeetingClock(source.elapsedMs)}
                    </time>
                    <Button
                      aria-label={`回听转写 ${source.position} 附近录音`}
                      title={
                        captureActive
                          ? '暂停录音后可回听'
                          : value && nearbyMeetingAudio(value, source)
                            ? '播放此转写附近的录音，并非逐句音频对齐'
                            : '此时间附近暂无已保存的录音片段'
                      }
                      disabled={captureActive || !value || !nearbyMeetingAudio(value, source)}
                      onClick={() => {
                        setSelected(source.position);
                        listen(source);
                      }}
                    >
                      <Play size={14} aria-hidden />
                      回听
                    </Button>
                  </div>
                  <p>
                    {value.marks?.some((mark) => mark.position === source.position) ? (
                      <em className="sess-meeting-speaker" data-marked>
                        已记下
                      </em>
                    ) : null}
                    {!mobile && source.speaker ? (
                      <em className="sess-meeting-speaker">
                        {source.speaker === 'me' ? '我' : '对方'}
                      </em>
                    ) : null}
                    {source.text}
                  </p>
                </li>
              ))}
              {m.interim ? <li className="sess-meeting-interim">{m.interim}</li> : null}
            </ol>
          </>
        )}
      </div>
      {live && <MobileMeetingCompanion meeting={m} />}
      {audioId ? (
        <section
          className="sess-meeting-audio"
          aria-label="录音回放"
          data-selected={locatedAudio === audioId}
        >
          <div className="sess-meeting-audio-tools" role="group" aria-label="录音片段导航">
            <strong>录音回放</strong>
            <Select
              className="sess-meeting-audio-select"
              aria-label="录音片段"
              variant="borderless"
              value={audioId}
              disabled={captureActive}
              onChange={chooseAudio}
              showSearch={{ optionFilterProp: 'label' }}
              options={audioIds.map((id, index) => ({ value: id, label: audioLabel(id, index) }))}
            />
            <IconButton
              label="上一段录音"
              icon={<ChevronLeft size={16} aria-hidden />}
              disabled={captureActive || audioIndex === 0}
              onClick={() => chooseAudio(audioIds[audioIndex - 1]!)}
            />
            <IconButton
              label="下一段录音"
              icon={<ChevronRight size={16} aria-hidden />}
              disabled={captureActive || audioIndex === audioIds.length - 1}
              onClick={() => chooseAudio(audioIds[audioIndex + 1]!)}
            />
          </div>
          {locatedAudio === audioId ? (
            <small role="status">已定位附近录音 · 转写时间与发言时间可能有偏差</small>
          ) : null}
          {audioSegment?.complete === false ? <small>中断恢复，末尾可能缺失</small> : null}
          {playbackError ? (
            <StatusNotice as="p" tone="error" role="alert">
              {playbackError}
              <Button
                onClick={() => {
                  setPlaybackError('');
                  if (nativePlayback) setAudioReadAttempt((attempt) => attempt + 1);
                  else audioPlayer.current?.load();
                }}
              >
                重试播放
              </Button>
            </StatusNotice>
          ) : null}
          {captureActive ? (
            <small role="status">暂停录音后可回听，避免回放声音被再次录入。</small>
          ) : null}
          <div inert={captureActive || undefined} aria-disabled={captureActive || undefined}>
            <FileAudioPlayer
              key={audioId}
              density="compact"
              disabled={captureActive}
              mediaRef={audioPlayer}
              mediaContainer={mediaContainer}
              durationHint={
                audioSegment ? (audioSegment.endMs - audioSegment.startMs) / 1000 : undefined
              }
              onLoadedMetadata={startPlayback}
              onFailure={() => {
                playbackRequest.current = null;
                setPlaybackError('录音读取失败，请重试。');
              }}
              name={`会议录音回放 ${audioIndex + 1}`}
              url={
                nativePlayback
                  ? loadedAudio?.id === audioId
                    ? loadedAudio.url
                    : undefined
                  : `/api/self/v1/agent-attachments/download?attachmentId=${encodeURIComponent(audioId)}`
              }
            />
          </div>
        </section>
      ) : null}
      <footer hidden={compact}>
        {mobile && ended && (
          <Button
            variant="filled"
            mobileAction="primary"
            className="meeting-return"
            onClick={() => m.setOpen(false)}
          >
            {interfaceCopy('返回会话')}
          </Button>
        )}
        <span>
          {value?.audioIds.length ?? 0} 段录音 · {formatMeetingClock(m.elapsed)}
          {m.audioPending > 0 ? ` · 本机 ${m.audioPending} 段待保存` : ''}
        </span>

        <Button
          mobileAction={mobile ? 'secondary' : undefined}
          className="meeting-export"
          aria-label="导出"
          title="导出纪要与完整原文"
          disabled={!value?.sources.length || exporting}
          loading={exporting}
          onClick={() => void download()}
        >
          {mobile ? (
            interfaceCopy('导出')
          ) : (
            <>
              <Download size={14} /> 导出纪要
            </>
          )}
        </Button>
        {exportName && (
          <StatusNotice as="span" tone="success" role="status">
            {interfaceCopy('纪要已导出')} · {exportName}
          </StatusNotice>
        )}
        {exportError ? (
          <StatusNotice as="span" tone="error" role="alert">
            {exportError}
            <Button type="text" disabled={exporting} onClick={() => void download()}>
              {interfaceCopy('重试')}
            </Button>
          </StatusNotice>
        ) : null}
      </footer>
    </aside>
  );
}
