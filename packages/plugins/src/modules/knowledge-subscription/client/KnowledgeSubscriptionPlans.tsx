import { PluginDetailSectionHeading } from '@keeco/components/advanced/market/PluginDetailLayout';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import './knowledgeSubscriptionPlans.css';
import { KnowledgeBriefHistory } from './KnowledgeBriefHistory';
import { KnowledgeSourceDialog } from './KnowledgeSourceDialog';
import { KnowledgeSources } from './KnowledgeSources';
import { BriefGlyph as Glyph } from './BriefGlyph';
import { PersonalPlanFields, type SchedulePreference } from './PersonalPlanFields';
import {
  Check,
  ChevronDown,
  Clock3,
  MessageSquare,
  Pencil,
  Plus,
  Rss,
  Trash2,
  X
} from 'lucide-react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { KnowledgeWorkspace } from './KnowledgeWorkspace';
import { LinkeeBrief } from './LinkeeBrief';
import { useAutomationResourceChoices } from '@keeco/plugins/automation/client/hooks';
import { knowledgePlanSelection, hostNetworkHostLimit, isPublicHost } from '@keeco/contracts';
import { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { LinkeeBriefing, SubscriptionPlan, SubscriptionPlanDirectory } from '@keeco/contracts';
import {
  Alert,
  AutoComplete,
  Button,
  BrandLoading,
  Form,
  Input,
  InputNumber,
  IconButton,
  Modal,
  SaveButton,
  Select,
  TextArea
} from '@keeco/components/basic';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

const path = '/api/v1/knowledge-subscription/plans';
const speechPath = '/api/v1/knowledge-subscription/speech-prefs';
const verifyPath = '/api/v1/knowledge-subscription/speech-verify';
const removeVoicePath = '/api/v1/knowledge-subscription/speech-voices/remove';
const voicesPath = '/api/v1/knowledge-subscription/speech-voices';
const hostSettingsPath = '/api/v1/knowledge-subscription/host-settings';

/**
 * Opens a session that carries only what one settings box can change. The
 * narration box needs every narration tool: choosing a voice leads to proving
 * it, and a voice the person no longer wants has to be removable in that talk.
 */
const SPEECH_SESSION_OPERATIONS = [
  'knowledge.speech.get',
  'knowledge.speech.save',
  'knowledge.speech.verify',
  'knowledge.speech.voice.remove'
] as const;
const CDN_SESSION_OPERATIONS = ['knowledge.config.get', 'knowledge.config.save'] as const;
/** Subscription plans only: narration has its own box and its own session. */
const PLAN_SESSION_OPERATIONS = [
  'knowledge.plans.list',
  'knowledge.plans.save',
  'knowledge.plans.remove',
  'knowledge.sources.preview',
  'knowledge.sources.add',
  'knowledge.sources.update',
  'knowledge.sources.remove',
  'knowledge.config.get',
  'knowledge.config.save'
] as const;
const SPEECH_SESSION_PROMPT =
  '帮我配置视频配音，先看看现在有哪些语音模型和音色，现在用的模型和音色是什么。';
const CDN_SESSION_PROMPT = '帮我配置放行的配图 CDN，先看看现在已经放行了哪些域名。';
const PLAN_SESSION_PROMPT = '帮我配置知识订阅方案，先看看有哪些新闻来源和已有方案。';

/** A session opened from one settings box, carrying only that box's operations. */
function configureInSession(
  go: (to: string, options: { state: object }) => void,
  operations: readonly string[],
  launchPrompt: string
): void {
  go('/session', {
    state: {
      launchPrompt,
      sessionPlugins: [
        {
          cordis: { sourceNamespace: 'bundled', packageKey: 'knowledge-subscription' },
          operations: [...operations]
        }
      ]
    }
  });
}

export interface SpeechPrefs {
  provider: 'gateway-tts' | 'macos-speech';
  modelId: string;
  voice: string;
  /** Whether this exact model and voice has been proven by a real synthesis. */
  verified?: boolean;
  /** Every voice saved for the current gateway model, each with whether it is proven. */
  voices?: { voice: string; verified: boolean; lastUsedAt?: number }[];
}
interface TtsModelView {
  modelId: string;
  name: string;
  source: string;
  upstreamModelId: string;
}
/** Operator-editable host facts. `modelTimeoutMs` is fixed in code and not returned. */
export interface KnowledgeHostSettings {
  ffmpeg: string;
  ffprobe: string;
  videoOrientation: VideoOrientation;
  networkHosts: string[];
  cdnHosts?: { host: string; sourceName: string | null }[];
}

type VideoOrientation = 'landscape' | 'portrait';
type PlanOrientation = SubscriptionPlan['orientation'];

const planOrientationOptions: Array<{ value: PlanOrientation; label: string }> = [
  { value: 'follow', label: '跟随全局设置' },
  { value: 'landscape', label: '横版 16:9' },
  { value: 'portrait', label: '竖版 9:16' }
];
const hostOrientationOptions: Array<{ value: VideoOrientation; label: string }> = [
  { value: 'landscape', label: '横版 16:9' },
  { value: 'portrait', label: '竖版 9:16' }
];
const orientationLabel = (value: PlanOrientation) =>
  copy(planOrientationOptions.find((option) => option.value === value)!.label);

export function useKnowledgePlans(enabled = true) {
  const { user } = useAuth();
  return useQuery({
    queryKey: [path, authSubjectId(user), user?.tenantId],
    queryFn: ({ signal }) => apiGet<SubscriptionPlanDirectory>(path, { signal }),
    enabled: enabled && isLocalOwner(user),
    retry: false
  });
}

export function KnowledgePlanPicker({
  value,
  onChange
}: {
  value?: string | undefined;
  onChange(id: string | undefined): void;
}) {
  const plans = useKnowledgePlans();
  const label = useId();
  return (
    <div className="knowledge-plan-picker">
      <label id={label}>{copy('订阅方案')}</label>
      <Select
        aria-labelledby={label}
        value={value ?? ''}
        onChange={(id) => onChange(id || undefined)}
        loading={plans.isLoading}
        disabled={plans.isLoading}
        options={[
          { value: '', label: copy('使用默认来源') },
          ...(value && !plans.data?.plans.some((p) => p.id === value)
            ? [{ value, label: copy('已选方案暂不可用'), disabled: true }]
            : []),
          ...(plans.data?.plans ?? []).map((p) => ({ value: p.id, label: p.name }))
        ]}
      />
      {plans.isError ? <PlanLoadError retry={() => void plans.refetch()} /> : null}
      {plans.data?.plans.length === 0 ? (
        <StatusNotice as="small" tone="neutral">
          {copy('尚未保存订阅方案')}
        </StatusNotice>
      ) : null}
    </div>
  );
}

export function PlanLoadError({ retry }: { retry(): void }) {
  return (
    <Alert
      type="error"
      title={copy('订阅方案读取失败')}
      action={
        <Button type="text" onClick={retry}>
          {copy('重试')}
        </Button>
      }
    />
  );
}

type Draft = Pick<SubscriptionPlan, 'name' | 'sources' | 'focus' | 'days' | 'orientation'>;
const validDays = (days: number) => Number.isInteger(days) && days >= 1 && days <= 90;

/** Video narration picker: operator default, per-user override. */
function SpeechSettings({ videoAvailable }: { videoAvailable: boolean }) {
  const { user } = useAuth();
  const client = useQueryClient();
  const go = useNavigate();
  const fieldId = useId();
  const prefsKey = [speechPath, authSubjectId(user)] as const;
  const prefs = useQuery({
    queryKey: prefsKey,
    queryFn: ({ signal }) => apiGet<SpeechPrefs | null>(speechPath, { signal }),
    enabled: videoAvailable && isLocalOwner(user),
    retry: false
  });
  const defaults = useQuery({
    queryKey: ['knowledge-speech-defaults'],
    queryFn: ({ signal }) =>
      apiGet<{ provider: string; modelId: string; voice: string; macSupported?: boolean }>(
        '/api/v1/knowledge-subscription/speech-defaults',
        { signal }
      ),
    enabled: videoAvailable,
    retry: false
  });
  const models = useQuery({
    queryKey: ['knowledge-tts-models'],
    queryFn: ({ signal }) =>
      apiGet<{ models: TtsModelView[] }>('/api/v1/knowledge-subscription/tts-models', { signal }),
    enabled: videoAvailable,
    retry: false
  });
  const macSupported = Boolean(defaults.data?.macSupported);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [providerPreview, setProviderPreview] = useState<SpeechPrefs['provider'] | null>(null);
  const provider = providerPreview ?? prefs.data?.provider ?? defaults.data?.provider ?? '';
  const modelId = prefs.data?.modelId ?? defaults.data?.modelId ?? '';
  const savedVoice = prefs.data?.voice ?? defaults.data?.voice ?? '';
  const voices = prefs.data?.voices ?? [];
  // The edit buffer: null while the box shows the saved voice as it is, so a
  // saved voice arriving at any time shows without any syncing state. Clicking
  // into the box, or typing in it, makes it a string, which is what the box
  // shows until the person switches, saves, or leaves it unchanged. A save
  // made from this box changes the saved voice but not the buffer, so what the
  // person is still typing is never overwritten.
  const [voiceEdit, setVoiceEdit] = useState<string | null>(null);
  const voiceDraft = voiceEdit ?? savedVoice;
  const voiceEditing = voiceEdit !== null;
  // What is in the box, and whether it names a voice other than the saved one.
  const voiceTyped = voiceDraft.trim();
  const voiceChanged = voiceTyped !== savedVoice.trim();
  const voiceIsSaved = voices.some((row) => row.voice === voiceTyped);
  // The person clicked into the box: the saved voice is cleared so a new name
  // is easy to type and every saved voice is listed. Leaving the box with
  // nothing typed puts it back, so a click alone never loses the voice.
  const enterVoiceBox = () => {
    if (!voiceEditing && savedVoice) setVoiceEdit('');
  };
  // Ends an edit that saved nothing: the box goes back to showing the saved voice.
  const cancelVoiceEdit = () => setVoiceEdit(null);
  // Whether the box has focus, and whether its list may show. Kept by the
  // box's own focus and blur events; the two together keep the list closed
  // whenever a value arrives from somewhere other than the person typing.
  const voiceFocused = useRef(false);
  const [voiceListOpen, setVoiceListOpen] = useState(false);
  // Leaving the box with nothing typed, or with the saved voice as it was,
  // ends the edit so the box shows the saved voice again. A typed name stays
  // for the button. Called on blur and again when the list closes: the two
  // arrive in either order, and only one of them finds an edit still open.
  const leaveVoiceBox = () => {
    if (voiceEditing && (!voiceTyped || !voiceChanged)) cancelVoiceEdit();
  };
  const [verifying, setVerifying] = useState(false);
  const [verifyNotice, setVerifyNotice] = useState<{ tone: 'success' | 'error'; text: string }>();
  // The result belongs to the model and voice it was asked about. Any later change
  // makes it stale, so it is cleared instead of being shown next to another choice.
  const [verifyNoticeFor, setVerifyNoticeFor] = useState('');
  const currentPair = provider + '\n' + modelId + '\n' + savedVoice;
  const shownNotice = verifyNoticeFor === currentPair ? verifyNotice : undefined;
  const gateway = provider === 'gateway-tts';
  const save = async (next: {
    provider: SpeechPrefs['provider'];
    modelId: string;
    voice: string;
  }) => {
    setSaving(true);
    setError('');
    try {
      await apiCommand(speechPath, {
        provider: next.provider,
        modelId: next.provider === 'gateway-tts' ? next.modelId : '',
        voice: next.voice.trim()
      });
      setProviderPreview(null);
      await client.invalidateQueries({ queryKey: prefsKey });
      return true;
    } catch (cause) {
      setProviderPreview(null);
      setError(cause instanceof Error ? cause.message : copy('保存失败，请重试。'));
      return false;
    } finally {
      setSaving(false);
    }
  };
  const choose = async (nextProvider: SpeechPrefs['provider'], nextModel: string) => {
    if (nextProvider === provider && nextModel === modelId && !providerPreview) return;
    // A model keeps its own voices: whatever was being typed for the previous
    // one does not carry over.
    setVoiceEdit(null);
    setVerifyNotice(undefined);
    if (nextProvider === 'macos-speech') {
      void save({ provider: nextProvider, modelId: '', voice: savedVoice || 'Tingting' });
      return;
    }
    // A model keeps its own voices. On the page the person meant to switch, so the
    // model's own voice comes along: the one used last on it, else its first proven
    // one, else the first saved one. Nothing is lost when that cannot be read.
    let voice: string;
    try {
      const report = await apiGet<{
        voices: { voice: string; verified: boolean; lastUsedAt: number }[];
      }>(voicesPath, { query: { modelId: nextModel } });
      const saved = report.voices;
      // The most recently chosen voice wins, then a proven one, then any saved one.
      const lastUsed = saved.reduce<{ voice: string; at: number } | undefined>(
        (best, row) =>
          row.lastUsedAt > (best?.at ?? 0) ? { voice: row.voice, at: row.lastUsedAt } : best,
        undefined
      );
      voice = (lastUsed ?? saved.find((row) => row.verified) ?? saved[0])?.voice ?? '';
    } catch {
      voice = '';
    }
    void save({ provider: nextProvider, modelId: nextModel, voice });
  };
  // A committed voice stays in the buffer until the saved voice has caught up
  // with it, so the box shows the same name before, during and after the
  // save: clearing it any earlier would flash the previous voice for a moment.
  useEffect(() => {
    if (voiceEdit !== null && voiceEdit === savedVoice) setVoiceEdit(null);
  }, [voiceEdit, savedVoice]);
  const commitVoice = (value: string) => {
    const next = value.trim();
    // Nothing to save when the box holds what is already saved, or nothing.
    if (next === savedVoice.trim() || !next || saving) return;
    setVerifyNotice(undefined);
    void save({ provider: provider as SpeechPrefs['provider'], modelId, voice: next });
  };
  const removeVoice = async (voice: string) => {
    if (saving) return;
    setError('');
    setVerifyNotice(undefined);
    try {
      await apiCommand(removeVoicePath, { modelId, voice });
      await client.invalidateQueries({ queryKey: prefsKey });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : copy('删除失败，请重试。'));
    }
  };
  // Proves the chosen model and voice with one short real synthesis. Switching away
  // and back keeps a proven voice proven, so the status comes from what is saved.
  const verify = async () => {
    if (verifying || saving || providerPreview || !gateway || !savedVoice) return;
    setVerifying(true);
    setError('');
    const askedFor = currentPair;
    setVerifyNotice(undefined);
    try {
      await apiCommand(verifyPath, { modelId, voice: savedVoice });
      if (askedFor === provider + '\n' + modelId + '\n' + savedVoice)
        setVerifyNotice({ tone: 'success', text: copy('配音可用，可以生成视频了。') });
    } catch (cause) {
      if (askedFor === provider + '\n' + modelId + '\n' + savedVoice)
        setVerifyNotice({
          tone: 'error',
          text: cause instanceof Error ? cause.message : copy('验证失败，请重试。')
        });
    } finally {
      setVerifyNoticeFor(askedFor);
      setVerifying(false);
      await client.invalidateQueries({ queryKey: prefsKey });
    }
  };
  if (!videoAvailable) return null;
  return (
    <section className="knowledge-settings" aria-label={copy('视频配音')}>
      <PluginDetailSectionHeading
        title={copy('视频配音')}
        actions={
          <Button
            variant="outlined"
            icon={<MessageSquare size={16} />}
            disabled={!videoAvailable}
            aria-label={copy('在会话中配置视频配音')}
            onClick={() =>
              configureInSession(go, SPEECH_SESSION_OPERATIONS, copy(SPEECH_SESSION_PROMPT))
            }
          >
            {copy('在会话中配置')}
          </Button>
        }
      />
      <div className="knowledge-settings-fields">
        <div className="knowledge-settings-field">
          <label id={fieldId + '-provider'}>{copy('配音方式')}</label>
          <Select
            aria-labelledby={fieldId + '-provider'}
            value={provider || undefined}
            disabled={saving || verifying || prefs.isPending || defaults.isPending}
            onChange={(value) => {
              const nextProvider = value as SpeechPrefs['provider'];
              if (nextProvider === provider && !providerPreview) return;
              if (nextProvider === 'macos-speech') {
                void choose('macos-speech', '');
                return;
              }
              setProviderPreview('gateway-tts');
            }}
            options={[
              { value: 'gateway-tts', label: copy('语音合成模型') },
              ...(macSupported || provider === 'macos-speech'
                ? [{ value: 'macos-speech', label: copy('Mac 原生语音') }]
                : [])
            ]}
          />
        </div>
        {gateway && (
          <div className="knowledge-settings-field">
            <label id={fieldId + '-model'}>{copy('语音模型')}</label>
            <Select
              aria-labelledby={fieldId + '-model'}
              value={providerPreview ? undefined : modelId || undefined}
              disabled={saving || verifying || !models.data}
              loading={models.isLoading}
              onChange={(value) => void choose('gateway-tts', value)}
              options={[
                ...(modelId && !models.data?.models.some((m) => m.modelId === modelId)
                  ? [{ value: modelId, label: copy('已选模型暂不可用'), disabled: true }]
                  : []),
                ...(models.data?.models ?? []).map((m) => ({
                  value: m.modelId,
                  label: `${m.name} · ${m.source}`
                }))
              ]}
            />
          </div>
        )}
        <div className="knowledge-settings-field knowledge-voice-field">
          <label htmlFor={fieldId + '-voice'}>{copy('音色')}</label>
          {gateway ? (
            <div className="knowledge-voice-entry">
              <AutoComplete
                className="knowledge-voice-picker"
                value={voiceDraft}
                onChange={(value) => setVoiceEdit(String(value))}
                // The list is controlled: antd would open it on its own whenever
                // the value changes, including when switching the model brings
                // in that model's voice. It opens only while the box has focus,
                // so a value that arrives from elsewhere never opens it.
                open={voiceListOpen}
                onOpenChange={(open) => {
                  setVoiceListOpen(open && voiceFocused.current);
                  // The list closing may be the last event of leaving the box
                  // (it closes a tick after the blur), so it ends an empty edit too.
                  if (!open) leaveVoiceBox();
                }}
                onSelect={(value) => commitVoice(String(value))}
                options={voices.map((row) => ({
                  value: row.voice,
                  label: (
                    <span className="knowledge-voice-option" data-verified={row.verified}>
                      <span className="knowledge-voice-option-name">{row.voice}</span>
                      <small>{row.verified ? copy('已验证') : copy('未验证')}</small>
                      <Button
                        type="text"
                        size="small"
                        disabled={saving}
                        aria-label={copy('删除音色 {{v0}}', { v0: row.voice })}
                        icon={<X size={14} />}
                        onClick={(event) => {
                          event.stopPropagation();
                          void removeVoice(row.voice);
                        }}
                      />
                    </span>
                  )
                }))}
                filterOption={(input, option) =>
                  String(option?.value ?? '')
                    .toLowerCase()
                    .includes(input.toLowerCase())
                }
              >
                <Input
                  id={fieldId + '-voice'}
                  maxLength={64}
                  autoComplete="off"
                  disabled={saving || verifying || !!providerPreview}
                  placeholder={copy('输入新音色，或从已保存的音色中选择')}
                  suffix={<ChevronDown size={16} aria-hidden />}
                  onMouseDown={enterVoiceBox}
                  onFocus={() => {
                    voiceFocused.current = true;
                    enterVoiceBox();
                  }}
                  onBlur={() => {
                    // Without focus the list has no reason to show; a value that
                    // arrives afterwards (a model switch) must not reopen it.
                    voiceFocused.current = false;
                    setVoiceListOpen(false);
                    leaveVoiceBox();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      commitVoice(voiceDraft);
                    }
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      setVoiceListOpen(false);
                      cancelVoiceEdit();
                    }
                  }}
                />
              </AutoComplete>
              {voiceChanged && voiceTyped && (
                <Button
                  className="knowledge-voice-save"
                  type="primary"
                  disabled={saving || verifying || !!providerPreview}
                  onClick={() => commitVoice(voiceDraft)}
                >
                  {voiceIsSaved ? copy('切换') : copy('保存并切换')}
                </Button>
              )}
            </div>
          ) : (
            <Input
              id={fieldId + '-voice'}
              value={voiceDraft}
              maxLength={64}
              disabled={saving}
              onChange={(e) => setVoiceEdit(e.target.value)}
              onBlur={() => commitVoice(voiceDraft)}
            />
          )}
        </div>
        {gateway && (
          <div className="knowledge-verify">
            <div className="knowledge-settings-actions">
              <Button
                variant="outlined"
                loading={verifying}
                disabled={saving || !!providerPreview || !savedVoice}
                onClick={() => void verify()}
              >
                {copy('验证配音')}
              </Button>
            </div>
            {/* A block of its own, outside the button's flex row: whatever the
                button's width or the sentence's length, this is always one full
                line under it. */}
            <span className="knowledge-verify-status" data-verified={prefs.data?.verified}>
              {verifying
                ? copy('正在验证…')
                : prefs.data?.verified
                  ? copy('已验证，可以生成视频')
                  : copy('未验证，验证通过后才能生成视频')}
            </span>
          </div>
        )}
        {gateway && <small>{copy('验证会产生少量用量。每个模型分别保存音色。')}</small>}
        {shownNotice && (
          <Alert
            type={shownNotice.tone}
            title={shownNotice.text}
            closable
            onClose={() => setVerifyNotice(undefined)}
          />
        )}
        {error && <Alert type="error" title={error} />}
      </div>
    </section>
  );
}

/** Operator-editable FFmpeg paths. The CDN allowlist is its own card below. */
function HostSettings() {
  const { user } = useAuth();
  const client = useQueryClient();
  const settings = useQuery({
    queryKey: [hostSettingsPath, authSubjectId(user)],
    queryFn: ({ signal }) => apiGet<KnowledgeHostSettings>(hostSettingsPath, { signal }),
    enabled: isLocalOwner(user),
    retry: false
  });
  const fieldId = useId();
  const [ffmpegDraft, setFfmpeg] = useState<string>();
  const [ffprobeDraft, setFfprobe] = useState<string>();
  const [orientationDraft, setOrientationDraft] = useState<VideoOrientation>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const data = settings.data;
  const ffmpeg = ffmpegDraft ?? data?.ffmpeg ?? '';
  const ffprobe = ffprobeDraft ?? data?.ffprobe ?? '';
  const videoOrientation = orientationDraft ?? data?.videoOrientation ?? 'landscape';
  const dirty =
    !!data &&
    (ffmpeg.trim() !== data.ffmpeg ||
      ffprobe.trim() !== data.ffprobe ||
      videoOrientation !== data.videoOrientation);
  const controlsDisabled = saving || !data;
  const save = async () => {
    if (controlsDisabled || !dirty) return;
    setSaving(true);
    setError('');
    setSaved(false);
    try {
      const result = await apiCommand<KnowledgeHostSettings>(hostSettingsPath, {
        ffmpeg: ffmpeg.trim(),
        ffprobe: ffprobe.trim(),
        videoOrientation
      });
      client.setQueryData([hostSettingsPath, authSubjectId(user)], result);
      setFfmpeg(undefined);
      setFfprobe(undefined);
      setOrientationDraft(undefined);
      await client.invalidateQueries({
        queryKey: [path, authSubjectId(user), user?.tenantId]
      });
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : copy('保存失败，请重试。'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="knowledge-settings" aria-label={copy('本机运行配置')}>
      <h2>{copy('本机运行配置')}</h2>
      {settings.isLoading && (
        <BrandLoading variant="inline" showLogo={false} tip={copy('加载中')} />
      )}
      {settings.isError && (
        <Alert
          type="error"
          title={copy('本机运行配置读取失败')}
          action={
            <Button type="text" onClick={() => void settings.refetch()}>
              {copy('重试')}
            </Button>
          }
        />
      )}
      {data && (
        <>
          <div className="knowledge-settings-fields">
            <div className="knowledge-settings-field">
              <label htmlFor={fieldId + '-ffmpeg'}>{copy('ffmpeg 路径')}</label>
              <Input
                id={fieldId + '-ffmpeg'}
                value={ffmpeg}
                maxLength={4096}
                disabled={controlsDisabled}
                placeholder={copy('FFmpeg 可执行文件的绝对路径，留空不启用视频')}
                onChange={(e) => setFfmpeg(e.target.value)}
              />
            </div>
            <div className="knowledge-settings-field">
              <label htmlFor={fieldId + '-ffprobe'}>{copy('ffprobe 路径')}</label>
              <Input
                id={fieldId + '-ffprobe'}
                value={ffprobe}
                maxLength={4096}
                disabled={controlsDisabled}
                placeholder={copy('FFprobe 可执行文件的绝对路径，与 ffmpeg 成对')}
                onChange={(e) => setFfprobe(e.target.value)}
              />
            </div>
            <div className="knowledge-settings-field">
              <label id={fieldId + '-orientation'}>{copy('全局视频画幅')}</label>
              <Select
                aria-labelledby={fieldId + '-orientation'}
                value={videoOrientation}
                disabled={controlsDisabled}
                options={hostOrientationOptions.map((option) => ({
                  value: option.value,
                  label: copy(option.label)
                }))}
                onChange={(value) => setOrientationDraft(value as VideoOrientation)}
              />
              <small>{copy('方案里选「跟随全局设置」时使用这里的画幅。')}</small>
            </div>
          </div>
          {error && <Alert type="error" title={error} />}
          <div className="knowledge-settings-actions">
            <SaveButton
              variant="solid"
              loading={saving}
              disabled={!dirty || controlsDisabled}
              onClick={() => void save()}
            >
              {copy('保存配置')}
            </SaveButton>
            {saved && !dirty && !error && (
              <StatusNotice as="small" tone="success">
                {copy('配置已保存。')}
              </StatusNotice>
            )}
            {dirty && !saving && (
              <StatusNotice as="small" tone="neutral">
                {copy('有未保存的配置。')}
              </StatusNotice>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/** The CDN allowlist: its own card beside the FFmpeg paths, not inside them. */
function KnowledgeNetworkSettings() {
  const { user } = useAuth();
  const client = useQueryClient();
  const go = useNavigate();
  const settings = useQuery({
    queryKey: [hostSettingsPath, authSubjectId(user)],
    queryFn: ({ signal }) => apiGet<KnowledgeHostSettings>(hostSettingsPath, { signal }),
    enabled: isLocalOwner(user),
    retry: false
  });
  const [hostInput, setHostInput] = useState('');
  const [hostError, setHostError] = useState('');
  const [hostBusy, setHostBusy] = useState(false);
  const data = settings.data;
  const hosts = data?.cdnHosts ?? [];
  const disabled = hostBusy || !data;
  const changeHost = async (action: 'add' | 'remove', host: string) => {
    if (disabled) return;
    setHostBusy(true);
    setHostError('');
    try {
      const result = await apiCommand<KnowledgeHostSettings>(hostSettingsPath + '/cdn', {
        action,
        host
      });
      client.setQueryData([hostSettingsPath, authSubjectId(user)], result);
      if (action === 'add') setHostInput('');
    } catch (cause) {
      setHostError(cause instanceof Error ? cause.message : copy('操作失败，请重试。'));
    } finally {
      setHostBusy(false);
    }
  };
  const addHost = () => {
    const value = hostInput.trim().toLowerCase();
    if (disabled || !value) return;
    if (!isPublicHost(value)) {
      setHostError(copy('请输入公网主机名，不带 https:// 和路径。'));
      return;
    }
    if (hosts.some(({ host }) => host === value)) {
      setHostError(copy('该域名已在列表中。'));
      return;
    }
    void changeHost('add', value);
  };
  const fieldId = useId();
  return (
    <section className="knowledge-settings" aria-label={copy('放行的配图CDN')}>
      <PluginDetailSectionHeading
        title={copy('放行的配图CDN')}
        actions={
          <Button
            variant="outlined"
            icon={<MessageSquare size={16} />}
            aria-label={copy('在会话中配置放行的配图 CDN')}
            onClick={() => configureInSession(go, CDN_SESSION_OPERATIONS, copy(CDN_SESSION_PROMPT))}
          >
            {copy('在会话中配置')}
          </Button>
        }
      />
      <small className="knowledge-network-intro" id={fieldId + '-hosts-help'}>
        {copy('放行的域名供所有订阅方案使用。手动添加时只填主机名。')}
      </small>
      {settings.isLoading && (
        <BrandLoading variant="inline" showLogo={false} tip={copy('加载中')} />
      )}
      {settings.isError && (
        <Alert
          type="error"
          title={copy('放行的配图CDN读取失败')}
          action={
            <Button type="text" onClick={() => void settings.refetch()}>
              {copy('重试')}
            </Button>
          }
        />
      )}
      {data && (
        <>
          {hosts.length ? (
            <ul className="knowledge-network-hosts">
              {hosts.map(({ host, sourceName }) => (
                <li key={host}>
                  <div className="knowledge-network-host-entry">
                    <span>{host}</span>
                    <small>
                      {sourceName ? copy('来自来源：{{v0}}', { v0: sourceName }) : copy('手动添加')}
                    </small>
                  </div>
                  <Button
                    type="text"
                    danger
                    icon={<Trash2 size={15} />}
                    aria-label={copy('移除域名 {{v0}}', { v0: host })}
                    disabled={disabled}
                    onClick={() => void changeHost('remove', host)}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <small>{copy('尚未添加额外域名。')}</small>
          )}
          <div className="knowledge-network-add">
            <Input
              aria-label={copy('新增域名')}
              aria-describedby={fieldId + '-hosts-help'}
              value={hostInput}
              maxLength={253}
              disabled={disabled || hosts.length >= hostNetworkHostLimit}
              placeholder="images.example.com"
              onChange={(e) => {
                setHostInput(e.target.value);
                setHostError('');
              }}
              onPressEnter={addHost}
            />
            <Button
              variant="outlined"
              icon={<Plus size={16} />}
              disabled={disabled || !hostInput.trim() || hosts.length >= hostNetworkHostLimit}
              onClick={addHost}
            >
              {copy('添加域名')}
            </Button>
          </div>
          {hostError && <Alert type="error" title={hostError} />}
          {hosts.length >= hostNetworkHostLimit && (
            <small>{copy('额外放行的域名最多可添加 64 个。')}</small>
          )}
        </>
      )}
    </section>
  );
}

export function KnowledgeSettings() {
  const plans = useKnowledgePlans();
  return (
    <>
      <HostSettings />
      <KnowledgeNetworkSettings />
      {plans.data && <SpeechSettings videoAvailable={Boolean(plans.data.videoAvailable)} />}
    </>
  );
}

export function KnowledgePlanManager({ workspace = false }: { workspace?: boolean } = {}) {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const selectPlan = (id: string) => {
    const next = new URLSearchParams(params);
    next.set('knowledgeView', 'plans');
    next.set('knowledgePlan', id);
    setParams(next, { replace: true, state: location.state });
  };
  const plans = useKnowledgePlans();
  const { user } = useAuth();
  const client = useQueryClient();
  const go = useNavigate();
  const feedPath = '/api/v1/knowledge-subscription/briefings';
  const feedKey = [feedPath, authSubjectId(user), user?.tenantId];
  const feed = useQuery({
    queryKey: feedKey,
    queryFn: ({ signal }) => apiGet<LinkeeBriefing>(feedPath, { signal }),
    enabled: workspace && Boolean(plans.data) && isLocalOwner(user),
    retry: false,
    refetchInterval: 15 * 60_000
  });
  const updateDelivery = async (receiving: boolean) => {
    const next = await apiCommand<LinkeeBriefing>(feedPath, { receiving });
    await client.cancelQueries({ queryKey: feedKey });
    client.setQueryData<LinkeeBriefing>(feedKey, (old) =>
      receiving ? next : { ...next, linkeeBrief: old?.linkeeBrief ?? null }
    );
  };
  const directory = plans.data && {
    ...plans.data,
    ...(feed.isError ? { unavailable: true } : feed.data)
  };
  const choices = useAutomationResourceChoices(Boolean(plans.data?.plans.length));
  const hostSettings = useQuery({
    queryKey: [hostSettingsPath, authSubjectId(user)],
    queryFn: ({ signal }) => apiGet<KnowledgeHostSettings>(hostSettingsPath, { signal }),
    enabled: isLocalOwner(user),
    retry: false
  });
  const [addingSource, setAddingSource] = useState(false);
  const [sourceDialogOpen, showSourceDialog] = useState(false);
  const sourceRoute = !workspace && params.get('knowledgeView') === 'sources';
  const managingSources = sourceDialogOpen || (sourceRoute && !!plans.data);
  const setManagingSources = (open: boolean) => {
    showSourceDialog(open);
    if (!open && sourceRoute) {
      const next = new URLSearchParams(params);
      next.delete('knowledgeView');
      setParams(next, { replace: true, state: location.state });
    }
  };
  const [renaming, setRenaming] = useState<{ id: string; name: string }>();
  const [removingSource, setRemovingSource] = useState<{ id: string; name: string }>();
  const [removingPlan, setRemovingPlan] = useState<SubscriptionPlan>();
  // Hosts the "本机运行配置" panel attributes to the source being removed.
  const sourceCdnCount =
    hostSettings.data?.cdnHosts?.filter((host) => host.sourceName === removingSource?.name)
      .length ?? 0;
  const [sourceError, setSourceError] = useState('');
  const [sourceBusy, setSourceBusy] = useState(false);
  const [editing, setEditing] = useState<SubscriptionPlan>();
  const [draft, setDraft] = useState<Draft>();
  const [scheduleAfterSave, setScheduleAfterSave] = useState<SchedulePreference>();
  const [choosing, setChoosing] = useState(false);
  const [schedulePlanId, setSchedulePlanId] = useState<string>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const formId = useId();
  const planKey = [path, authSubjectId(user), user?.tenantId];
  const refreshDirectory = () => {
    void client.invalidateQueries({ queryKey: planKey });
    void client.invalidateQueries({ queryKey: ['automation-resource-choices'] });
    // Renaming or removing a source also renames or removes the CDN hosts
    // attributed to it, which the "本机运行配置" panel lists.
    void client.invalidateQueries({ queryKey: [hostSettingsPath, authSubjectId(user)] });
  };
  const renameSource = async () => {
    if (!renaming || !renaming.name.trim() || sourceBusy) return;
    setSourceBusy(true);
    setSourceError('');
    try {
      await apiCommand('/api/v1/knowledge-subscription/sources/update', {
        sourceId: renaming.id,
        name: renaming.name.trim()
      });
      refreshDirectory();
      setRenaming(undefined);
    } catch (cause) {
      setSourceError(cause instanceof Error ? cause.message : copy('保存失败，请重试。'));
    } finally {
      setSourceBusy(false);
    }
  };
  const removeSource = async () => {
    if (!removingSource || sourceBusy) return;
    setSourceBusy(true);
    setSourceError('');
    try {
      await apiCommand('/api/v1/knowledge-subscription/sources/remove', {
        sourceId: removingSource.id
      });
      refreshDirectory();
      setRemovingSource(undefined);
    } catch (cause) {
      setSourceError(cause instanceof Error ? cause.message : copy('保存失败，请重试。'));
    } finally {
      setSourceBusy(false);
    }
  };
  const removePlan = async () => {
    if (!removingPlan || sourceBusy) return;
    setSourceBusy(true);
    setSourceError('');
    try {
      await apiCommand('/api/v1/knowledge-subscription/plans/remove', { planId: removingPlan.id });
      refreshDirectory();
      setRemovingPlan(undefined);
    } catch (cause) {
      setSourceError(cause instanceof Error ? cause.message : copy('保存失败，请重试。'));
    } finally {
      setSourceBusy(false);
    }
  };
  const start = (plan?: SubscriptionPlan, preset?: Pick<Draft, 'name' | 'focus' | 'sources'>) => {
    setEditing(plan);
    setScheduleAfterSave(undefined);
    setDraft(
      plan
        ? {
            name: plan.name,
            sources: [...plan.sources],
            focus: plan.focus,
            days: plan.days,
            orientation: plan.orientation
          }
        : { name: '', sources: [], focus: '', days: 5, orientation: 'follow', ...preset }
    );
    setError('');
  };
  const save = async (values = draft, target = editing) => {
    if (!values || !values.name.trim() || !values.sources.length || saving) return false;
    setSaving(true);
    setError('');
    try {
      const plan = await apiCommand<SubscriptionPlan>(
        target ? path + '/' + target.id + '/update' : path,
        target ? { ...values, version: target.version } : values
      );
      const key = [path, authSubjectId(user), user?.tenantId];
      client.setQueryData<SubscriptionPlanDirectory>(
        key,
        (old) =>
          old && {
            ...old,
            plans: [...old.plans.filter((p) => p.id !== plan.id), plan].sort((a, b) =>
              a.name.localeCompare(b.name)
            )
          }
      );
      void client.invalidateQueries({ queryKey: key });
      void client.invalidateQueries({ queryKey: ['automation-resource-choices'] });
      setDraft(undefined);
      if (workspace) {
        if (draft && scheduleAfterSave) setSchedulePlanId(plan.id);
        selectPlan(plan.id);
      }
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : copy('保存失败，请重试。'));
      return false;
    } finally {
      setSaving(false);
    }
  };
  const available = plans.data?.sources ?? [];
  const selected =
    plans.data?.plans.find((plan) => plan.id === params.get('knowledgePlan')) ??
    plans.data?.plans[0];
  const sourceOptions = !workspace && draft && (
    <>
      <div className="knowledge-source-options">
        {[...new Set([...available, ...draft.sources])].map((source) => {
          const selected = draft.sources.includes(source);
          return (
            <Button
              key={source}
              htmlType="button"
              color={selected ? 'primary' : 'default'}
              variant={selected ? 'filled' : 'outlined'}
              disabled={!selected && draft.sources.length >= 12}
              aria-pressed={selected}
              icon={selected ? <Check size={14} /> : undefined}
              onClick={() =>
                setDraft({
                  ...draft,
                  sources: selected
                    ? draft.sources.filter((s) => s !== source)
                    : [...draft.sources, source]
                })
              }
            >
              {source}
              {!available.includes(source) && ' · ' + copy('不可用')}
            </Button>
          );
        })}
        <Button type="text" icon={<Plus size={14} />} onClick={() => setAddingSource(true)}>
          {copy('添加来源')}
        </Button>
      </div>
      {draft.sources.length >= 12 && <small>{copy('每个方案最多选择 12 个来源')}</small>}
    </>
  );
  return (
    <>
      <section
        className={workspace ? 'knowledge-page' : 'knowledge-plans'}
        aria-label={copy('订阅方案')}
      >
        {workspace &&
          directory &&
          !plans.isError &&
          (params.get('knowledgeView') === 'linkee' ? (
            <LinkeeBrief
              directory={directory}
              create={(preset) => start(undefined, preset)}
              refresh={() => void feed.refetch()}
              busy={feed.isFetching}
              {...(isLocalOwner(user) ? { updateDelivery } : {})}
            />
          ) : (
            <KnowledgeWorkspace
              key={JSON.stringify([selected?.id, selected?.version])}
              directory={directory}
              plan={selected}
              schedulePlanId={schedulePlanId}
              schedulePreference={scheduleAfterSave}
              onScheduleOpened={() => setSchedulePlanId(undefined)}
              select={selectPlan}
              start={start}
              sources={() => setManagingSources(true)}
              canSchedule={
                !!selected &&
                !!choices.data?.some(
                  (choice) =>
                    choice.ref.provider === 'knowledge-subscription' &&
                    choice.ref.id === selected.id
                )
              }
              saving={saving}
              error={draft ? '' : error}
              saveSources={async (sources) => {
                if (!selected) return false;
                const { name, focus, days, orientation } = selected;
                return save({ name, focus, days, orientation, sources }, selected);
              }}
            />
          ))}
        {!workspace && (
          <PluginDetailSectionHeading
            title={copy('订阅方案')}
            actions={
              <>
                <Button
                  variant="outlined"
                  icon={<MessageSquare size={16} />}
                  disabled={!plans.data}
                  onClick={() =>
                    configureInSession(go, PLAN_SESSION_OPERATIONS, copy(PLAN_SESSION_PROMPT))
                  }
                >
                  {copy('在会话中配置')}
                </Button>
                <Button
                  variant="outlined"
                  icon={<Rss size={16} />}
                  disabled={!plans.data}
                  onClick={() => setManagingSources(true)}
                >
                  {copy('配置来源')}
                </Button>
                <Button
                  type="primary"
                  icon={<Plus size={16} />}
                  disabled={!plans.data}
                  onClick={() => start()}
                >
                  {copy('新建方案')}
                </Button>
              </>
            }
          />
        )}
        {plans.isLoading && <BrandLoading variant="inline" showLogo={false} tip={copy('加载中')} />}
        {plans.isError && <PlanLoadError retry={() => void plans.refetch()} />}
        {!workspace && plans.data && !plans.isError && (
          <>
            {!available.length && <Alert type="warning" title={copy('暂无已授权的数据源')} />}
            {!plans.data.plans.length && (
              <StatusNotice as="p" tone="neutral" className="knowledge-plans-empty">
                {copy('尚未保存订阅方案')}
              </StatusNotice>
            )}
            {plans.data.plans.map((plan) => (
              <article className="knowledge-plan-card" key={plan.id} aria-label={plan.name}>
                <div className="knowledge-plan-content">
                  <div className="knowledge-plan-heading">
                    <strong>{plan.name}</strong>
                    <div className="knowledge-plan-heading-actions">
                      <IconButton
                        label={copy('编辑 {{v0}}', { v0: plan.name })}
                        icon={<Pencil size={16} />}
                        onClick={() => start(plan)}
                      />
                      <IconButton
                        label={copy('删除 {{v0}}', { v0: plan.name })}
                        icon={<Trash2 size={16} />}
                        onClick={() => {
                          setSourceError('');
                          setRemovingPlan(plan);
                        }}
                      />
                    </div>
                  </div>
                  <dl className="knowledge-plan-fields">
                    <dt>{copy('数据源')}</dt>
                    <dd className="knowledge-plan-tags">
                      {plan.sources.map((source) => (
                        <span key={source}>{source}</span>
                      ))}
                    </dd>
                    <dt>{copy('最近天数')}</dt>
                    <dd>{copy('{{v0}} 天', { v0: plan.days })}</dd>
                    <dt>{copy('视频画幅')}</dt>
                    <dd>{orientationLabel(plan.orientation)}</dd>
                    {plan.focus && (
                      <>
                        <dt>{copy('关注点')}</dt>
                        <dd>{plan.focus}</dd>
                      </>
                    )}
                  </dl>
                </div>
                <div className="knowledge-plan-actions">
                  <Button
                    variant="outlined"
                    icon={<MessageSquare size={16} />}
                    onClick={() =>
                      go('/session', {
                        state: {
                          launchPrompt: copy('用「{{v0}}」生成本期简报。', { v0: plan.name }),
                          sessionPlugins: [knowledgePlanSelection(plan.id)]
                        }
                      })
                    }
                  >
                    {copy('在会话中使用')}
                  </Button>
                  {choices.data?.some(
                    (choice) =>
                      choice.ref.provider === 'knowledge-subscription' && choice.ref.id === plan.id
                  ) && (
                    <Button
                      variant="outlined"
                      icon={<Clock3 size={16} />}
                      onClick={() =>
                        go('/?purpose=automation', {
                          state: {
                            purpose: 'automation',
                            launchPrompt: copy('我想定时运行订阅方案「{{v0}}」。', {
                              v0: plan.name
                            })
                          }
                        })
                      }
                    >
                      {copy('设置定时任务')}
                    </Button>
                  )}
                </div>
              </article>
            ))}
          </>
        )}
        {addingSource && (
          <KnowledgeSourceDialog
            onCancel={() => setAddingSource(false)}
            onAdded={(name) => {
              const key = [path, authSubjectId(user), user?.tenantId];
              client.setQueryData<SubscriptionPlanDirectory>(
                key,
                (old) =>
                  old && {
                    ...old,
                    sources: [...new Set([...old.sources, name])]
                  }
              );
              void client.invalidateQueries({ queryKey: key });
              void client.invalidateQueries({ queryKey: [hostSettingsPath, authSubjectId(user)] });
              setDraft(
                (current) =>
                  current && {
                    ...current,
                    sources:
                      current.sources.length < 12
                        ? [...new Set([...current.sources, name])]
                        : current.sources
                  }
              );
              setAddingSource(false);
            }}
          />
        )}
        {managingSources && !addingSource && !renaming && !removingSource && (
          <Modal
            open
            onCancel={() => {
              if (!sourceBusy) {
                setManagingSources(false);
                setSourceError('');
              }
            }}
            title={copy('配置来源')}
            overlaySize="compact"
            footer={
              <>
                <Button type="text" disabled={sourceBusy} onClick={() => setAddingSource(true)}>
                  {copy('添加来源')}
                </Button>
                <Button
                  variant="solid"
                  disabled={sourceBusy}
                  onClick={() => {
                    setManagingSources(false);
                    setSourceError('');
                  }}
                >
                  {copy('完成')}
                </Button>
              </>
            }
          >
            {plans.data?.customSources?.length ? (
              <ul className="knowledge-source-list">
                {plans.data.customSources.map((source) => (
                  <li key={source.id}>
                    <a href={source.listing} target="_blank" rel="noreferrer">
                      {source.name}
                    </a>
                    <span>{new URL(source.listing).host}</span>
                    <Button
                      type="text"
                      size="small"
                      icon={<Pencil size={14} />}
                      aria-label={copy('重命名 {{v0}}', { v0: source.name })}
                      disabled={sourceBusy}
                      onClick={() => {
                        setSourceError('');
                        setRenaming({ id: source.id, name: source.name });
                      }}
                    >
                      {copy('重命名')}
                    </Button>
                    <Button
                      type="text"
                      size="small"
                      icon={<Trash2 size={14} />}
                      aria-label={copy('删除 {{v0}}', { v0: source.name })}
                      disabled={sourceBusy}
                      onClick={() => {
                        setSourceError('');
                        setRemovingSource({ id: source.id, name: source.name });
                      }}
                    >
                      {copy('删除')}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <StatusNotice as="p" tone="neutral">
                {copy('还没有自定义来源。点击「添加来源」输入栏目、RSS 或 Atom 网址。')}
              </StatusNotice>
            )}
            <small>{copy('改名会同步所有引用它的方案；删除来源也会从方案中移除。')}</small>
            {sourceError && <Alert type="error" title={sourceError} />}
          </Modal>
        )}
        {renaming && !addingSource && (
          <Modal
            open
            onCancel={() => {
              if (!sourceBusy) setRenaming(undefined);
            }}
            title={copy('重命名来源')}
            overlaySize="compact"
            footer={
              <>
                <Button type="text" disabled={sourceBusy} onClick={() => setRenaming(undefined)}>
                  {copy('取消')}
                </Button>
                <SaveButton
                  variant="solid"
                  icon={null}
                  loading={sourceBusy}
                  disabled={!renaming.name.trim()}
                  onClick={() => void renameSource()}
                >
                  {copy('保存')}
                </SaveButton>
              </>
            }
          >
            <p>{copy('改名后，所有引用它的订阅方案会同步使用新名称。')}</p>
            <Input
              autoFocus
              maxLength={100}
              value={renaming.name}
              disabled={sourceBusy}
              onChange={(e) => setRenaming({ ...renaming, name: e.target.value })}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || !renaming.name.trim() || sourceBusy) return;
                e.preventDefault();
                void renameSource();
              }}
            />
            {sourceError && <Alert type="error" title={sourceError} />}
          </Modal>
        )}
        {removingSource && !addingSource && (
          <Modal
            open
            onCancel={() => {
              if (!sourceBusy) setRemovingSource(undefined);
            }}
            title={copy('删除来源')}
            overlaySize="compact"
            footer={
              <>
                <Button
                  type="text"
                  disabled={sourceBusy}
                  onClick={() => setRemovingSource(undefined)}
                >
                  {copy('取消')}
                </Button>
                <Button variant="solid" loading={sourceBusy} onClick={() => void removeSource()}>
                  {copy('删除')}
                </Button>
              </>
            }
          >
            <p>
              {copy(
                '删除「{{v0}}」后，引用它的订阅方案会同步移除该来源；方案失去全部来源时会连同方案一起删除。',
                { v0: removingSource.name }
              )}
            </p>
            {sourceCdnCount > 0 && (
              <p>
                {copy(
                  '来自该来源的 {{v0}} 个配图域名也会一并删除，之后这个来源的文章不再有配图。',
                  { v0: sourceCdnCount }
                )}
              </p>
            )}
            {sourceError && <Alert type="error" title={sourceError} />}
          </Modal>
        )}
        {removingPlan && !addingSource && (
          <Modal
            open
            onCancel={() => {
              if (!sourceBusy) setRemovingPlan(undefined);
            }}
            title={copy('删除订阅方案')}
            overlaySize="compact"
            footer={
              <>
                <Button
                  type="text"
                  disabled={sourceBusy}
                  onClick={() => setRemovingPlan(undefined)}
                >
                  {copy('取消')}
                </Button>
                <Button variant="solid" loading={sourceBusy} onClick={() => void removePlan()}>
                  {copy('删除')}
                </Button>
              </>
            }
          >
            <p>
              {copy('删除「{{v0}}」后不可恢复。已保存的来源仍保留在目录中。', {
                v0: removingPlan.name
              })}
            </p>
            {sourceError && <Alert type="error" title={sourceError} />}
          </Modal>
        )}
        {draft && choosing && directory && (
          <KnowledgeSources
            plan={{ name: draft.name.trim() || copy('新建个人订阅'), sources: draft.sources }}
            directory={directory}
            saving={false}
            error=""
            close={() => setChoosing(false)}
            saveSources={async (sources) => {
              setDraft({ ...draft, sources });
              return true;
            }}
          />
        )}
        {draft && !choosing && !addingSource && (
          <Modal
            open
            onCancel={() => {
              if (!saving) setDraft(undefined);
            }}
            title={copy(editing ? '编辑订阅方案' : workspace ? '新建个人订阅' : '新建订阅方案')}
            rootClassName={workspace ? 'knowledge-overlay personal-plan-dialog' : undefined}
            closeIcon={workspace ? <Glyph name="close" /> : undefined}
            classNames={
              workspace
                ? {
                    container: 'personal-plan-container',
                    mask: 'personal-plan-mask',
                    close: 'personal-plan-close',
                    title: 'personal-plan-title',
                    header: 'personal-plan-header',
                    footer: 'personal-plan-footer'
                  }
                : {}
            }
            overlaySize={workspace ? 'prompt' : 'compact'}
            footer={
              <>
                <Button
                  variant={workspace ? 'outlined' : 'text'}
                  presentation={workspace ? 'catalog-footer-secondary' : undefined}
                  disabled={saving}
                  onClick={() => setDraft(undefined)}
                >
                  {copy('取消')}
                </Button>
                <SaveButton
                  variant="solid"
                  presentation={workspace ? 'catalog-footer-primary' : undefined}
                  icon={null}
                  htmlType="submit"
                  form={formId}
                  loading={saving}
                  disabled={
                    !draft.name.trim() ||
                    !draft.sources.length ||
                    !validDays(draft.days) ||
                    (scheduleAfterSave && !scheduleAfterSave.time) ||
                    draft.sources.some((s) => !available.includes(s))
                  }
                >
                  {workspace ? copy('保存方案') : copy('保存')}
                </SaveButton>
              </>
            }
          >
            <Form id={formId} layout="vertical" onFinish={() => void save()} disabled={saving}>
              {workspace ? (
                <PersonalPlanFields
                  draft={draft}
                  change={setDraft}
                  id={formId}
                  available={available}
                  chooseSources={() => setChoosing(true)}
                  editing={!!editing}
                  orientationOptions={planOrientationOptions.map(({ value, label }) => ({
                    value,
                    label: copy(label)
                  }))}
                  schedule={scheduleAfterSave}
                  setSchedule={setScheduleAfterSave}
                  choosing={choosing}
                  setChoosing={setChoosing}
                />
              ) : (
                <>
                  <Form.Item label={copy('方案名称')} htmlFor={formId + '-name'} required>
                    <Input
                      id={formId + '-name'}
                      autoFocus
                      maxLength={80}
                      value={draft.name}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    />
                  </Form.Item>
                  <fieldset className="knowledge-plan-sources">
                    <legend>{copy('数据源')}</legend>
                    {sourceOptions}
                  </fieldset>
                  <div className="knowledge-plan-window">
                    <Form.Item label={copy('最近天数')} htmlFor={formId + '-days'}>
                      <InputNumber
                        id={formId + '-days'}
                        min={1}
                        max={90}
                        precision={0}
                        value={draft.days}
                        status={validDays(draft.days) ? undefined : 'error'}
                        onChange={(days) => setDraft({ ...draft, days: days ?? 0 })}
                      />
                      <small>{copy('简报回看最近几天的新闻。')}</small>
                      {!validDays(draft.days) && (
                        <small>{copy('请输入 1 到 90 之间的天数。')}</small>
                      )}
                    </Form.Item>
                    <Form.Item label={copy('视频画幅')} htmlFor={formId + '-orientation'}>
                      <Select
                        id={formId + '-orientation'}
                        value={draft.orientation}
                        options={planOrientationOptions.map((option) => ({
                          value: option.value,
                          label: copy(option.label)
                        }))}
                        onChange={(orientation) =>
                          setDraft({ ...draft, orientation: orientation as PlanOrientation })
                        }
                      />
                      <small>{copy('做视频时使用的画面比例。')}</small>
                    </Form.Item>
                  </div>
                  <Form.Item label={copy('关注点')} htmlFor={formId + '-focus'}>
                    <TextArea
                      id={formId + '-focus'}
                      maxLength={1200}
                      rows={3}
                      value={draft.focus}
                      onChange={(e) => setDraft({ ...draft, focus: e.target.value })}
                    />
                  </Form.Item>
                </>
              )}
              {error && <Alert type="error" title={error} />}
            </Form>
          </Modal>
        )}
      </section>
      <KnowledgeBriefHistory />
      {!workspace && (
        <>
          <HostSettings />
          <KnowledgeNetworkSettings />
          {plans.data && <SpeechSettings videoAvailable={Boolean(plans.data.videoAvailable)} />}
        </>
      )}
    </>
  );
}
