import {
  speechModelPreferenceKey,
  subscribeSpeechModel,
  saveSpeechModel
} from '@keeco/shared/api/speechModelPreference';
import {
  acquireMeetingAudio,
  type SpeechAudioSource
} from '../../speech/client/meetingAudioSource';
import { readHostBridge, type HostStatusSnapshot } from '@keeco/shared/host/hostBridge';
import { useMeetingUIBinding } from './runtime';
import type { MeetingUIBinding } from './registry';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionMeeting, MeetingSource, MeetingCaptureIssue } from '@keeco/contracts';
import {
  DEFAULT_MEETING_LIVE,
  meetingLiveSchema,
  mergeMeetingSnapshot,
  type MeetingLive,
  type MeetingWhisper,
  type MeetingWhisperKind,
  type MeetingSnapshot
} from '@keeco/contracts';
import { apiCommand, apiQuery, uploadMeetingAudio } from '@keeco/shared/api';
import {
  fetchSpeechModels,
  speechModelSelections
} from '@keeco/plugins/speech/client/api/asrStream';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { audioRecordingMimeType } from '@keeco/components/advanced/audioRecordingFormat';
import {
  streamingSpeechCaptureSupported,
  streamingSpeechCaptureUnsupportedMessage,
  streamingSpeechCaptureErrorMessage
} from '../../speech/client/streamingSpeechCapture';
import { exportMeetingFile } from './meetingExport';
import { type SpeechModelChoice } from '@keeco/shared/api/types/asrStream';
import { MeetingTranscriptionController, type MeetingRecordingResult } from './transcription';
import { MeetingAudioJournal, openMeetingAudioStore, lockMeetingAudio } from './audioJournal';

export function unfinishedMeeting(value?: SessionMeeting | null) {
  return (
    !!value &&
    (value.status !== 'ended' ||
      value.analysis === 'running' ||
      value.research?.status === 'running' ||
      value.research?.status === 'queued')
  );
}

function meetingAudioName(blob: Blob): string {
  const extension = blob.type.startsWith('audio/mp4')
    ? 'm4a'
    : blob.type.startsWith('audio/ogg')
      ? 'ogg'
      : 'webm';
  return `会议录音.${extension}`;
}

export function useUnifiedMeeting(
  sessionId: string | undefined,
  subjectId: string | undefined,
  initiallyOpen: boolean,
  pane?: { open: boolean; setOpen: (open: boolean) => void }
) {
  const currentBinding = useMeetingUIBinding();
  const pluginBinding = useRef<MeetingUIBinding | undefined>(undefined);
  const releaseCapture = useRef<(beforeDeactivate?: boolean) => Promise<void>>(async () => {});
  useEffect(() => {
    pluginBinding.current = currentBinding;
    if (!currentBinding || !sessionId || !subjectId) return;
    try {
      const release = currentBinding.acquire((beforeDeactivate) =>
        current() ? releaseCapture.current(beforeDeactivate) : Promise.resolve()
      );
      return () => {
        if (pluginBinding.current === currentBinding) pluginBinding.current = undefined;
        release();
      };
    } catch {
      // The host may revoke this generation between render and effect installation.
      if (pluginBinding.current === currentBinding) pluginBinding.current = undefined;
    }
  }, [currentBinding, sessionId, subjectId]);
  const [record, setRecord] = useState<SessionMeeting | null>(null);
  const [localOpen, setOpenState] = useState(initiallyOpen);
  const open = pane?.open ?? localOpen;
  const needsSpeechModels = open;
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const savedPaneScope = useRef<string | undefined>(undefined);
  const [speechModels, setSpeechModels] = useState<SpeechModelChoice[]>([]);
  const [transcriptionModel, setTranscriptionModelState] = useState('');
  const speechKey = `keeco.meeting.speech.${subjectId}.${sessionId}`;
  const speechDefaultKey = subjectId ? speechModelPreferenceKey(subjectId) : '';
  const [settingsError, setSettingsError] = useState('');
  const unsavedSettings = useRef(new Map<string, string | null>());
  const [speechModelsError, setSpeechModelsError] = useState('');
  useEffect(() => {
    unsavedSettings.current.clear();
  }, [speechKey]);
  const [busy, setBusy] = useState(false);
  const [researchBusy, setResearchBusy] = useState(false);
  const [analysisBusy, setAnalysisBusy] = useState(false);
  const [analysisError, setAnalysisError] = useState('');
  const [unsavedTranscript, setUnsavedTranscript] = useState<MeetingSource[]>([]);
  const [unsavedAudio, setUnsavedAudio] = useState<import('./audioJournal').BlockedAudio[]>([]);
  const analysisRequest = useRef<{ owner: object; promise: Promise<void> } | null>(null);
  const [researchError, setResearchError] = useState('');
  const researchPending = useRef(false);
  const [starting, setStarting] = useState(false);
  const [awaitingAudioPermission, setAwaitingAudioPermission] = useState(false);
  const [recording, setRecording] = useState(false);
  useEffect(() => {
    if (recording || starting || !speechDefaultKey) return;
    const refresh = () => {
      if (unsavedSettings.current.has(speechDefaultKey)) return;
      try {
        setTranscriptionModelState(localStorage.getItem(speechDefaultKey) ?? '');
      } catch {
        setTranscriptionModelState('');
        setSettingsError('无法读取已保存的会议设置，请重新选择。');
      }
    };
    refresh();
    return subscribeSpeechModel(speechDefaultKey, refresh);
  }, [speechKey, speechDefaultKey, recording, starting]);
  const [systemAudioAvailable, setSystemAudioAvailable] = useState(false);
  const [audioSource, setAudioSourceState] = useState<'microphone' | 'system-and-microphone'>(
    'microphone'
  );
  const audioSourceKey = `keeco.meeting.audio-source.${subjectId}.${sessionId}`;
  const audioDefaultKey = `keeco.meeting.audio-default.${subjectId}`;
  const preparingAudio = useRef<{ owner: object; abort: AbortController } | null>(null);
  useEffect(() => {
    if (!sessionId || !subjectId) return;
    const host = readHostBridge();
    if (!host) return;
    let stopped = false;
    const update = (status: HostStatusSnapshot) => {
      if (stopped) return;
      const available =
        status.capabilities.systemAudioCapture === true &&
        typeof navigator.mediaDevices?.getDisplayMedia === 'function';
      setSystemAudioAvailable(available);
    };
    void host
      .getStatus()
      .then(update)
      .catch(() => undefined);
    const unsubscribe = host.onStatus(update);
    return () => {
      stopped = true;
      unsubscribe();
    };
  }, [sessionId, subjectId]);
  useEffect(() => {
    if (working.current || live.current) return;
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(audioSourceKey) ?? localStorage.getItem(audioDefaultKey);
    } catch {
      setSettingsError('无法读取已保存的会议设置，请重新选择。');
    }
    setAudioSourceState(
      saved === 'microphone' || !systemAudioAvailable ? 'microphone' : 'system-and-microphone'
    );
  }, [audioSourceKey, audioDefaultKey, systemAudioAvailable]);
  const liveKey = `keeco.meeting.live.${subjectId}`;
  const gateSilenceKey = `keeco.meeting.gate-silence.${subjectId}`;
  const [liveChoice, setLiveChoice] = useState<MeetingLive>(DEFAULT_MEETING_LIVE);
  const [gateSilence, setGateSilenceState] = useState(true);
  const [recognizedAudio, setRecognizedAudio] = useState<{
    sentMs: number;
    skippedMs: number;
  } | null>(null);
  useEffect(() => {
    try {
      const saved = meetingLiveSchema.safeParse(JSON.parse(localStorage.getItem(liveKey) ?? '{}'));
      setLiveChoice(saved.success ? saved.data : DEFAULT_MEETING_LIVE);
      setGateSilenceState(localStorage.getItem(gateSilenceKey) !== 'off');
    } catch {
      setLiveChoice(DEFAULT_MEETING_LIVE);
    }
  }, [liveKey, gateSilenceKey]);
  const persistChoices = (values: [string, string | null][]) => {
    if (!subjectId || !sessionId) return;
    for (const [key, value] of values) unsavedSettings.current.set(key, value);
    try {
      for (const [key, value] of unsavedSettings.current) {
        if (value === null) localStorage.removeItem(key);
        else if (key === speechDefaultKey) saveSpeechModel(key, value);
        else localStorage.setItem(key, value);
      }
      unsavedSettings.current.clear();
      setSettingsError('');
    } catch {
      setSettingsError('设置未能完整保存，请重试保存。');
    }
  };
  const saveAudioSource = (value: 'microphone' | 'system-and-microphone') => {
    setAudioSourceState(value);
    persistChoices([
      [audioSourceKey, value],
      [audioDefaultKey, value]
    ]);
  };
  const setAudioSource = (value: 'microphone' | 'system-and-microphone') => {
    if (
      working.current ||
      live.current ||
      (value === 'system-and-microphone' && !systemAudioAvailable)
    )
      return;
    saveAudioSource(value);
  };
  const speechRead = useRef(0);
  const refreshSpeechModels = async (signal?: AbortSignal) => {
    const revision = ++speechRead.current;
    try {
      const models = await fetchSpeechModels(signal);
      if (!current() || signal?.aborted || revision !== speechRead.current) return [];
      setSpeechModels(models);
      setSpeechModelsError('');
      return models;
    } catch {
      if (current() && !signal?.aborted && revision === speechRead.current) {
        setSpeechModels([]);
        setSpeechModelsError('无法读取语音模型，请刷新重试或前往模型服务检查。');
      }
      if (signal && !signal.aborted)
        throw new Error(interfaceCopy('无法读取语音模型，请稍后重试。'));
      return [];
    }
  };
  useEffect(() => {
    setSpeechModels([]);
    setSpeechModelsError('');
    if (subjectId && needsSpeechModels) void refreshSpeechModels();
    return () => {
      speechRead.current++;
    };
  }, [sessionId, subjectId, needsSpeechModels]);
  const setTranscriptionModel = (value: string) => {
    if (recording || busy || working.current || live.current) return;
    setTranscriptionModelState(value);
    setStartError('');
    persistChoices([
      [speechKey, null],
      [speechDefaultKey, value]
    ]);
  };
  const [interim, setInterim] = useState('');
  const [speechStatus, setSpeechStatus] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [startError, setStartError] = useState('');
  const [pendingAudio, setPendingAudio] = useState<Blob | null>(null);
  const pendingAudioId = useRef<string | null>(null);
  const pendingAudioCapture = useRef<string | undefined>(undefined);
  const journal = useRef<Promise<MeetingAudioJournal> | null>(null);
  const audioLease = useRef<{ scope: string; owner: object; release: () => void } | null>(null);
  const [audioPending, setAudioPending] = useState(0);
  const [audioError, setAudioError] = useState('');
  const [recoveryExportError, setRecoveryExportError] = useState('');
  const [recoveryExportBusy, setRecoveryExportBusy] = useState(false);
  const recoveryRequest = useRef<AbortController | undefined>(undefined);
  const ref = useRef(record);
  ref.current = record;
  const [loadedOperation, setLoadedOperation] = useState<object | null>(null);
  const readPassRef = useRef<(throwOnError: boolean) => Promise<boolean>>(async () => false);
  const model = useRef<string | undefined>(undefined);
  const [analysisModel, setAnalysisModelState] = useState<string | undefined>(undefined);
  const setAnalysisModel = useCallback((id: string | undefined) => {
    model.current = id;
    setAnalysisModelState(id);
  }, []);
  const capture = useRef<MeetingTranscriptionController | undefined>(undefined);
  const activeCaptureId = useRef<string | undefined>(undefined);
  const pending = useRef<MeetingSource[]>([]);
  const pendingFinish = useRef<{
    captureId?: string;
    status: 'paused' | 'ended' | 'interrupted';
    durationMs: number;
    interruption?: MeetingCaptureIssue;
  } | null>(null);
  const offset = useRef(0);
  const started = useRef(0);
  const working = useRef(false);
  const live = useRef(false);
  // Object identity distinguishes A -> B -> A and is a UI lifetime, not an entity ID.
  const operation = useMemo(() => ({ refresh: new AbortController() }), [subjectId, sessionId]);
  const settling = useMemo(
    () => ({
      finish: undefined as Promise<void> | undefined,
      shutdown: undefined as Promise<void> | undefined
    }),
    [operation]
  );
  const epoch = useRef<object | null>(operation);
  epoch.current = operation;
  const path = `/api/v1/sessions/${sessionId}/meeting`;
  const paneKey = `keeco.meeting.pane.${subjectId}.${sessionId}`;
  const setOpen = (value: boolean) => {
    setOpenState(value);
    paneRef.current?.setOpen(value);
    try {
      localStorage.setItem(paneKey, value ? 'open' : 'closed');
    } catch {
      /* UI preference only. */
    }
  };
  // Workspace selection owns visibility; capture remains owned by this session hook.
  useEffect(() => {
    if (savedPaneScope.current !== paneKey) {
      savedPaneScope.current = paneKey;
      return;
    }
    if (!pane || !sessionId || !subjectId) return;
    try {
      localStorage.setItem(paneKey, open ? 'open' : 'closed');
    } catch {
      /* UI preference only. */
    }
  }, [open, paneKey, sessionId, subjectId]);
  const cacheKey = `keeco.meeting.pending.${subjectId}.${sessionId}`;
  const current = () => epoch.current === operation;
  const audioScope = JSON.stringify([subjectId, sessionId]);
  const releaseAudio = () => {
    if (audioLease.current?.owner === operation) {
      audioLease.current.release();
      audioLease.current = null;
    }
  };
  async function audioStatus(owner: MeetingAudioJournal) {
    const { count, blocked } = await owner.status();
    if (current()) {
      try {
        if (count || blocked.length) localStorage.setItem(cacheKey + '.journal', '1');
        else localStorage.removeItem(cacheKey + '.journal');
      } catch {
        // Opening the meeting explicitly always rechecks the journal itself.
      }
      setAudioPending(count);
      setUnsavedAudio(blocked);
    }
  }
  async function drainAudio(recover = false) {
    const owner = await journal.current;
    if (!owner || !current()) return;
    let release: (() => void) | undefined;
    try {
      if (recover && !audioLease.current) release = await lockMeetingAudio(audioScope);
      await owner.drain(recover);
      if (current()) setAudioError('');
    } catch (cause) {
      if (current()) setAudioError(cause instanceof Error ? cause.message : '录音待保存');
      throw cause;
    } finally {
      release?.();
      await audioStatus(owner);
    }
  }
  const accept = (value: SessionMeeting | null): boolean => {
    if (
      current() &&
      (!value ||
        !ref.current ||
        (value.updatedAt >= ref.current.updatedAt &&
          (value.id !== ref.current.id || value.sources.length >= ref.current.sources.length)))
    ) {
      if (subjectId && sessionId && (!value || value.sessionId === sessionId)) {
        try {
          const key = `keeco.meeting.recorded.${subjectId}.${sessionId}`;
          if (unfinishedMeeting(value)) localStorage.setItem(key, 'unfinished');
          else localStorage.removeItem(key);
        } catch {
          /* The meeting remains accessible from its recording entry. */
        }
      }
      ref.current = value;
      setRecord(value);
      return true;
    }
    return false;
  };
  const incrementalQuery = () =>
    ref.current ? { afterSource: ref.current.sources.length, meetingId: ref.current.id } : {};
  const onRefusal = (cause: unknown): never => {
    if (current() && [401, 403].includes(Number((cause as { status?: number })?.status))) {
      operation.refresh.abort();
      setReadError(cause instanceof Error ? cause.message : '无权访问该会议。');
    }
    throw cause;
  };
  const command = async (body: unknown) => {
    if (!current()) throw new Error('会议上下文已变化，请返回原会议重试。');
    const result = await apiCommand<MeetingSnapshot>(path, body, {
      query: incrementalQuery()
    }).catch(onRefusal);
    if (!current()) throw new Error('会议上下文已变化，请返回原会议重试。');
    const meeting = mergeMeetingSnapshot(ref.current, result);
    if (!meeting) throw new Error('会议记录不存在。');
    accept(meeting);
    return meeting;
  };
  const liveSettings = record?.live ?? liveChoice;
  const setLive = (next: MeetingLive) => {
    setLiveChoice(next);
    persistChoices([[liveKey, JSON.stringify(next)]]);
    if (ref.current)
      void command({ action: 'live', live: next }).catch(() => {
        if (current()) setSettingsError('回应设置未保存到这场记录，请重试。');
      });
  };
  /** Hear less of one kind of remark for the rest of this meeting. */
  const muteKind = (kind: MeetingWhisperKind) =>
    setLive({ ...liveSettings, muted: [...new Set([...(liveSettings.muted ?? []), kind])] });
  // The level to return to is kept beside the choice, so quiet survives a reload.
  const quietKey = `keeco.meeting.quiet.${subjectId}`;
  const quiet = liveSettings.level === 'off';
  const setQuiet = (value: boolean) => {
    if (value === quiet) return;
    if (value) {
      persistChoices([[quietKey, liveSettings.level]]);
      setLive({ ...liveSettings, level: 'off' });
    } else {
      const saved = localStorage.getItem(quietKey);
      setLive({
        ...liveSettings,
        level: saved === 'quiet' || saved === 'active' ? saved : 'balanced'
      });
    }
  };
  const mark = () => command({ action: 'mark', elapsedMs: Math.round(elapsed) });
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState('');
  const ask = async (question: string) => {
    setAsking(true);
    setAskError('');
    try {
      await command({ action: 'ask', question });
    } catch (cause) {
      if (current()) setAskError(cause instanceof Error ? cause.message : '提问失败，请重试。');
      throw cause;
    } finally {
      if (current()) setAsking(false);
    }
  };
  const setGateSilence = (enabled: boolean) => {
    if (working.current || live.current) return;
    setGateSilenceState(enabled);
    persistChoices([[gateSilenceKey, enabled ? 'on' : 'off']]);
  };
  const [models, setModelsState] = useState<readonly { id: string; label: string }[]>([]);
  const setModels = useCallback(
    (next: readonly { id: string; label: string }[]) => setModelsState(next),
    []
  );
  const addToDraft = useRef<((text: string) => void) | undefined>(undefined);
  const setDraft = useCallback((add: (text: string) => void) => {
    addToDraft.current = add;
  }, []);
  /** Puts a follow-up on a remark into the composer; the ordinary chat path answers it. */
  const followUp = (whisper: MeetingWhisper) =>
    addToDraft.current?.(
      `关于刚才的发言（原文第 ${whisper.sources.join('、')} 句）：${whisper.text}\n请结合这场记录的原文进一步查证，并说明依据。`
    );
  const chain = useRef<Promise<void>>(Promise.resolve());
  async function flush() {
    const run = chain.current
      .catch(() => undefined)
      .then(async () => {
        while (pending.current.length && current()) {
          const source = pending.current[0]!;
          try {
            await command({ action: 'append', ...source });
          } catch (cause) {
            if (![400, 403, 404, 409].includes(Number((cause as { status?: number })?.status)))
              throw cause;
            const saved: MeetingSource[] = JSON.parse(
              localStorage.getItem(cacheKey + '.unsaved') ?? '[]'
            );
            saved.push(source);
            localStorage.setItem(cacheKey + '.unsaved', JSON.stringify(saved));
            setUnsavedTranscript(saved);
          }
          if (!current()) return;
          pending.current.shift();
          localStorage.setItem(cacheKey, JSON.stringify(pending.current));
        }
        if (current())
          setError((previous) => (previous.startsWith('转写待保存：') ? '' : previous));
      });
    chain.current = run;
    await run;
  }
  function analyze(refresh = false, selectedModelId?: string): Promise<void> {
    if (!current() || !sessionId) return Promise.resolve();
    if (analysisRequest.current?.owner === operation) return analysisRequest.current.promise;
    const modelId =
      selectedModelId === undefined
        ? model.current
        : models.find((item) => item.id === selectedModelId)?.id;
    const promise = Promise.resolve().then(async () => {
      if (!current()) return;
      setAnalysisBusy(true);
      try {
        if (!modelId) throw new Error('请先在输入框选择整理模型。');
        await flush();
        if (!current()) return;
        await command({ action: 'analyze', modelId, ...(refresh ? { refresh: true } : {}) });
        if (current()) setAnalysisError('');
      } catch (cause) {
        if (current())
          setAnalysisError(cause instanceof Error ? cause.message : '整理失败，请重试');
        throw cause;
      } finally {
        if (current()) {
          analysisRequest.current = null;
          setAnalysisBusy(false);
        }
      }
    });
    analysisRequest.current = { owner: operation, promise };
    return promise;
  }
  async function setResearch(enabled: boolean) {
    if (!current() || researchPending.current || !ref.current) return;
    researchPending.current = true;
    setResearchBusy(true);
    try {
      await command({
        action: 'research',
        enabled,
        ...(model.current ? { modelId: model.current } : {})
      });
      if (current()) setResearchError('');
    } catch (cause) {
      if (current())
        setResearchError(cause instanceof Error ? cause.message : '会后跟进设置未保存，请重试。');
    } finally {
      if (current()) {
        researchPending.current = false;
        setResearchBusy(false);
      }
    }
  }
  const heartbeat = async () => {
    const captureId = activeCaptureId.current;
    if (current() && captureId && ['recording', 'paused'].includes(ref.current?.status ?? ''))
      await command({ action: 'heartbeat', captureId });
  };
  const actions = useRef({ analyze, flush, heartbeat });
  actions.current = { analyze, flush, heartbeat };
  useEffect(() => {
    const { signal } = operation.refresh;
    if (
      signal.aborted ||
      !activeCaptureId.current ||
      !['recording', 'paused'].includes(record?.status ?? '')
    )
      return;
    const timer = setInterval(() => {
      void actions.current.heartbeat().catch(() => undefined);
    }, 20_000);
    const cancel = () => clearInterval(timer);
    signal.addEventListener('abort', cancel);
    return () => {
      signal.removeEventListener('abort', cancel);
      cancel();
    };
  }, [operation, record?.status, recording]);
  useEffect(() => {
    // The first durable transcript starts one ordinary task immediately. Later
    // transcript is consumed by that task; failures require an explicit retry.
    if (
      record &&
      record.sessionId === sessionId &&
      record.sources.length > 0 &&
      !record.finalized &&
      record.analysis === 'idle' &&
      !record.task &&
      analysisModel &&
      !analysisBusy &&
      !analysisError
    )
      void actions.current.analyze().catch(() => undefined);
  }, [record, sessionId, analysisModel, analysisBusy, analysisError]);
  useEffect(() => {
    epoch.current = operation;
    analysisRequest.current = null;
    setAnalysisBusy(false);
    setAnalysisError('');
    setRecord(null);
    setRecoveryExportError('');
    setRecoveryExportBusy(false);
    researchPending.current = false;
    setResearchBusy(false);
    setResearchError('');
    setStartError('');
    ref.current = null;
    try {
      const saved = localStorage.getItem(paneKey);
      const restore = saved ? saved === 'open' : initiallyOpen;
      setOpenState(restore);
      if (restore && sessionId && subjectId) paneRef.current?.setOpen(true);
    } catch {
      setOpenState(initiallyOpen);
      if (initiallyOpen && sessionId && subjectId) paneRef.current?.setOpen(true);
    }
    setError('');
    setReadError('');
    pending.current = [];
    setUnsavedTranscript([]);
    setUnsavedAudio([]);
    pendingFinish.current = null;
    working.current = false;
    live.current = false;
    capture.current = undefined;
    activeCaptureId.current = undefined;
    chain.current = Promise.resolve();
    setBusy(false);
    setStarting(false);
    setRecording(false);
    setPendingAudio(null);
    pendingAudioId.current = null;
    pendingAudioCapture.current = undefined;
    setAudioPending(0);
    setAudioError('');
    setInterim('');
    setSpeechStatus('');
    if (!sessionId || !subjectId)
      return () => {
        if (current()) epoch.current = null;
      };
    const ready = openMeetingAudioStore().then(
      (store) =>
        new MeetingAudioJournal(audioScope, store, {
          upload: async (blob, source) => {
            if (!current()) throw new Error('请回到原会议继续保存录音。');
            return (
              await uploadMeetingAudio(
                new File([blob], meetingAudioName(blob), { type: blob.type }),
                sessionId,
                source.captureId
              )
            ).id;
          },
          bind: async (row) => {
            if (!current()) throw new Error('请回到原会议继续保存录音。');
            await command({
              action: 'audio',
              id: row.attachmentId,
              segment: {
                captureId: row.captureId,
                sequence: row.sequence,
                startMs: row.startMs,
                endMs: row.endMs,
                complete: row.complete
              }
            });
          }
        })
    );
    journal.current = ready;
    void ready.then(audioStatus).catch(() => {
      /* Start/retry reports storage unavailability. */
    });
    let stopped = false;
    let inFlight: Promise<boolean> | null = null;
    let loaded = false;
    const { signal } = operation.refresh;
    async function read() {
      if (reading || stopped || signal.aborted) return;
      reading = true;
      try {
        const value = await apiQuery<MeetingSnapshot>(path, {
          query: loaded ? incrementalQuery() : {}
        });
        if (stopped || !current() || signal.aborted) return;
        const meeting = mergeMeetingSnapshot(ref.current, value);
        accept(meeting);
        loaded = true;
        setReadError('');
        if (!live.current) setElapsed(meeting?.durationMs ?? 0);
      } catch (cause) {
        if (stopped || !current()) return;
        loaded = false;
        if ([401, 403, 404, 410].includes(Number((cause as { status?: number })?.status)))
          operation.refresh.abort();
        setReadError(cause instanceof Error ? cause.message : '读取会议失败');
      } finally {
        reading = false;
      }
      const task = (async (): Promise<boolean> => {
        try {
          const value = await apiQuery<MeetingSnapshot>(path, {
            query: loaded ? incrementalQuery() : {}
          });
          if (stopped || !current()) return false;
          const meeting = mergeMeetingSnapshot(ref.current, value);
          const changed = accept(meeting);
          loaded = true;
          setLoadedOperation(operation);
          setReadError('');
          if (!live.current) setElapsed(meeting?.durationMs ?? 0);
          return changed;
        } catch (cause) {
          loaded = false;
          if (!stopped && current())
            setReadError(cause instanceof Error ? cause.message : '读取会议失败');
          throw cause;
        } finally {
          inFlight = null;
        }
      })();
      inFlight = task;
      return throwOnError ? task : task.catch(() => false);
    };
    readPassRef.current = readSnapshot;
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(cacheKey) ?? '[]');
      const unsaved: unknown = JSON.parse(localStorage.getItem(cacheKey + '.unsaved') ?? '[]');
      const finish = JSON.parse(localStorage.getItem(cacheKey + '.finish') ?? 'null');
      pendingAudioCapture.current = localStorage.getItem(cacheKey + '.audioCapture') ?? undefined;
      if (
        finish &&
        ['paused', 'ended', 'interrupted'].includes(finish.status) &&
        Number.isFinite(finish.durationMs) &&
        typeof finish.captureId === 'string'
      )
        pendingFinish.current = finish;
      if (Array.isArray(unsaved) && unsaved.every((item) => typeof item?.text === 'string'))
        setUnsavedTranscript(unsaved);
      if (
        Array.isArray(stored) &&
        stored.every(
          (x) =>
            Number.isInteger(x?.position) &&
            Number.isFinite(x?.elapsedMs) &&
            typeof x?.text === 'string'
        )
      )
        pending.current = stored;
    } catch {
      setError('待保存转写恢复失败，请检查本地存储。');
    }
    const poll = window.setInterval(() => {
      const meeting = ref.current;
      if (
        !loaded ||
        live.current ||
        meeting?.status === 'recording' ||
        meeting?.analysis === 'running' ||
        meeting?.research?.status === 'running' ||
        meeting?.research?.status === 'queued'
      )
        void read();
    }, 1500);
    const onFocus = () => {
      void read();
    };
    const cancel = () => {
      clearInterval(poll);
      window.removeEventListener('focus', onFocus);
    };
    window.addEventListener('focus', onFocus);
    signal.addEventListener('abort', cancel);
    void read();
    return () => {
      stopped = true;
      recoveryRequest.current?.abort();
      recoveryRequest.current = undefined;
      signal.removeEventListener('abort', cancel);
      cancel();
      if (preparingAudio.current?.owner === operation) preparingAudio.current.abort.abort();
      const owner = capture.current;
      const lease = audioLease.current?.owner === operation ? audioLease.current : null;
      if (current() && owner) {
        // A revoked slot can unmount while its capture lease is still draining.
        // Keep this scope valid until its final transcript, audio and state are saved.
        void releaseCapture
          .current()
          .catch(() => {
            // Forced revocation still releases devices; durable recovery remains in the plugin.
          })
          .finally(() => {
            if (current()) epoch.current = null;
            releaseAudio();
          });
      } else {
        if (current()) epoch.current = null;
        if (lease) audioLease.current = null;
        void Promise.resolve(owner?.dispose()).finally(() => lease?.release());
        live.current = false;
      }
    };
  }, [sessionId, subjectId]);
  const initialLoaded = loadedOperation === operation;
  const meetingWorkActive = Boolean(
    recording ||
    record?.status === 'recording' ||
    record?.analysis === 'running' ||
    record?.research?.status === 'running' ||
    record?.research?.status === 'queued'
  );
  useIdlePoll({
    enabled: Boolean(sessionId && subjectId && (!initialLoaded || meetingWorkActive)),
    immediate: !initialLoaded,
    resetKey: operation,
    intervalMs: 1500,
    idleIntervalsMs: [1500, 3000, 6000],
    maxErrorIntervalMs: 15000,
    wakeOnFocus: true,
    poll: async ({ signal }) => {
      const changed = await readPassRef.current(true);
      if (signal.aborted) return 'stop';
      const meeting = ref.current;
      const liveCapture = live.current || meeting?.status === 'recording';
      const backgroundWork =
        meeting?.analysis === 'running' ||
        meeting?.research?.status === 'running' ||
        meeting?.research?.status === 'queued';
      if (!liveCapture && !backgroundWork) return 'stop';
      if (liveCapture || changed) return 'active';
      return 'idle';
    }
  });
  useEffect(() => {
    if (!recording) return;
    const timer = window.setInterval(
      () => setElapsed(offset.current + Date.now() - started.current),
      500
    );
    return () => clearInterval(timer);
  }, [recording]);
  useEffect(() => {
    if (
      !recording &&
      !busy &&
      !pendingAudio &&
      !audioPending &&
      !audioError &&
      !pendingFinish.current &&
      !pending.current.length
    )
      return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [recording, busy, pendingAudio, audioPending, audioError, record]);
  async function saveAudio(blob: Blob) {
    if (!pendingAudioId.current) {
      const captureId = pendingAudioCapture.current;
      if (!sessionId || !captureId) throw new Error('录音来源无法恢复，请保留录音并重试。');
      const file = await uploadMeetingAudio(
        new File([blob], meetingAudioName(blob), { type: blob.type }),
        sessionId,
        captureId
      );
      if (!current()) return;
      pendingAudioId.current = file.id;
    }
    await command({ action: 'audio', id: pendingAudioId.current });
    if (!current()) return;
    pendingAudioId.current = null;
    setPendingAudio(null);
    pendingAudioCapture.current = undefined;
    localStorage.removeItem(cacheKey + '.audioCapture');
  }
  function finish(result: MeetingRecordingResult, status: 'paused' | 'ended' | 'interrupted') {
    settling.finish ??= persistFinish(result, status).finally(() => {
      settling.finish = undefined;
    });
    return settling.finish;
  }
  async function persistFinish(
    result: MeetingRecordingResult,
    status: 'paused' | 'ended' | 'interrupted'
  ) {
    if (!current()) return;
    live.current = false;
    setRecording(false);
    setBusy(true);
    setInterim('');
    setSpeechStatus('');
    const durationMs = Math.round(offset.current + result.elapsedMs);
    const state = {
      captureId: activeCaptureId.current,
      status,
      durationMs,
      ...(result.interruption && ref.current?.captureId
        ? {
            interruption: {
              captureId: ref.current.captureId,
              atMs:
                result.interruptionAtMs === undefined
                  ? durationMs
                  : Math.min(durationMs, Math.round(offset.current + result.interruptionAtMs)),
              reason: result.interruption
            }
          }
        : {})
    };
    pendingFinish.current = state;
    try {
      localStorage.setItem(cacheKey + '.finish', JSON.stringify(state));
    } catch {
      /* In-memory retry remains visible. */
    }
    if (result.audioBlob) {
      setPendingAudio(result.audioBlob);
      pendingAudioCapture.current = state.captureId;
      if (state.captureId) {
        try {
          localStorage.setItem(cacheKey + '.audioCapture', state.captureId);
        } catch {
          /* Retain the in-memory retry. */
        }
      }
    }
    try {
      // Audio upload and transcript/state persistence can fail independently.
      const saved = await Promise.allSettled([
        drainAudio(true),
        (async () => {
          let transcriptFailure: unknown;
          try {
            await flush();
          } catch (error) {
            transcriptFailure = error;
          }
          await command({ action: 'state', ...state });
          if (!current()) return;
          pendingFinish.current = null;
          localStorage.removeItem(cacheKey + '.finish');
          if (result.audioBlob) await saveAudio(result.audioBlob);
          if (transcriptFailure) throw transcriptFailure;
        })()
      ]);
      const failure = saved.find((result) => result.status === 'rejected');
      if (!current()) return;
      if (failure?.status === 'rejected') throw failure.reason;
      if (result.audioLimitExceeded)
        setError('本段音频超过容量限制，转写已保存。请继续录制新片段。');
      if (ref.current?.sources.length) void analyze().catch(() => undefined);
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : '保存失败，请重试保存');
    } finally {
      releaseAudio();
      if (current()) {
        working.current = false;
        setBusy(false);
      }
    }
  }
  async function start(options?: {
    beforeCapture?: () => Promise<void>;
    preparedAudio?: SpeechAudioSource;
    audioSource?: 'microphone' | 'system-and-microphone';
  }) {
    if (!current() || !subjectId || !sessionId || working.current || live.current || pendingAudio) {
      options?.preparedAudio?.dispose();
      return;
    }
    if (pendingFinish.current) {
      options?.preparedAudio?.dispose();
      setError('上一段录音尚未保存完成，请先重试保存。');
      return;
    }
    let selectedTranscriptionModel: string;
    try {
      if (unsavedSettings.current.has(speechDefaultKey))
        throw new Error('语音模型选择尚未保存，请先重试保存设置。');
      selectedTranscriptionModel = localStorage.getItem(speechDefaultKey) || '';
      if (!selectedTranscriptionModel) throw new Error('请先选择默认语音模型。');
    } catch (cause) {
      options?.preparedAudio?.dispose();
      setStartError(cause instanceof Error ? cause.message : '无法读取默认语音模型，请重新选择。');
      return;
    }
    setTranscriptionModelState(selectedTranscriptionModel);
    working.current = true;
    setBusy(true);
    setStarting(true);
    settling.shutdown = undefined;
    setError('');
    let ownedCapture: string | undefined;
    let owner: MeetingTranscriptionController | undefined;
    setStartError('');
    const abort = new AbortController();
    preparingAudio.current = { owner: operation, abort };
    let preparedAudio = options?.preparedAudio;
    if (preparedAudio) {
      const ownedAudio = preparedAudio;
      abort.signal.addEventListener('abort', () => ownedAudio.dispose(), { once: true });
    }
    const requestedSource = options?.audioSource ?? audioSource;
    if (options?.audioSource) {
      saveAudioSource(requestedSource);
    }
    try {
      if (hostCapability('mobileRuntime')) {
        if (!streamingSpeechCaptureSupported())
          throw new Error(streamingSpeechCaptureUnsupportedMessage());
        if (!audioRecordingMimeType() || !navigator.locks || typeof indexedDB === 'undefined')
          throw new Error(interfaceCopy('当前设备无法安全保存录音，请检查系统和应用更新后重试。'));
        const models = await refreshSpeechModels(abort.signal);
        if (!current() || abort.signal.aborted) return;
        if (
          !speechModelSelections(models, selectedTranscriptionModel).some(
            (item) => item.value === selectedTranscriptionModel
          )
        )
          throw new Error(interfaceCopy('所选语音模型暂不可用，请在语音与录制设置中重新选择。'));
        if (!(await journal.current)) throw new Error('录音恢复存储尚未就绪，请重试。');
        if (!current() || abort.signal.aborted) return;
      }
      // Preserve transient user activation: request display audio before any await.
      if (!preparedAudio) {
        if (!pluginBinding.current) throw new Error('会议插件尚未就绪，请稍后重试。');
        pluginBinding.current.assertActive();
        if (requestedSource === 'system-and-microphone' && !systemAudioAvailable)
          throw new Error('当前客户端不支持系统声音录制');
        setAwaitingAudioPermission(true);
        try {
          preparedAudio = await acquireMeetingAudio(abort.signal, requestedSource);
        } finally {
          if (current()) setAwaitingAudioPermission(false);
        }
      }
      if (preparedAudio?.tracks.some((track) => track.readyState !== 'live'))
        throw new Error('音频设备已断开，请检查后重试');
      if (!current() || abort.signal.aborted) return;
      const binding = pluginBinding.current;
      if (!binding) throw new Error('会议插件尚未就绪，请稍后重试。');
      binding.assertActive();
      if (!current()) return;
      // The shared ASR stream opens the selected service and verifies current access.
      const audioOwner = await journal.current;
      if (!audioOwner || !current()) throw new Error('录音恢复存储尚未就绪，请重试。');
      const release = await lockMeetingAudio(audioScope);
      if (!current()) {
        release();
        return;
      }
      audioLease.current = { scope: audioScope, owner: operation, release };
      await drainAudio(true);
      await flush();
      // The browser lock excludes a live owner in this origin. After a crash or
      // refresh, reconcile the old capture before requesting a new server ID.
      const latest = await apiQuery<{ meeting: SessionMeeting | null }>(path).catch(onRefusal);
      if (!current()) return;
      accept(latest.meeting);
      if (latest.meeting?.status === 'recording') {
        await command({
          action: 'state',
          captureId: latest.meeting.captureId,
          status: 'interrupted',
          durationMs: latest.meeting.durationMs
        });
      }
      const value = await command({ action: 'start', live: liveChoice });
      setAnalysisError('');
      if (!current()) return;
      ownedCapture = value.captureId;
      activeCaptureId.current = value.captureId;
      binding.assertActive();
      offset.current = value.durationMs;
      if (!value.captureId) throw new Error('会议服务未返回录音标识，请更新服务后重试。');
      await options?.beforeCapture?.();
      if (!current()) return;
      if (abort.signal.aborted) throw new Error('录音启动已取消');
      binding.assertActive();
      const captureId = value.captureId;
      const audioOffset = value.durationMs;
      let position = value.sources.length;
      const audioInput = preparedAudio;
      setRecognizedAudio(null);
      owner = new MeetingTranscriptionController(
        {
          onAudioCheckpoint: async (checkpoint) => {
            try {
              await audioOwner.checkpoint(captureId, audioOffset, checkpoint);
            } catch (cause) {
              if (current()) {
                setAudioError('录音本机保存失败，请重试保存，暂勿关闭页面。');
                setAudioPending((count) => Math.max(1, count));
              }
              throw cause;
            }
            if (current()) {
              await audioStatus(audioOwner);
              if (checkpoint.complete) void drainAudio().catch(() => undefined);
            }
          },
          onSpeechStatus: (message) => {
            if (current()) setSpeechStatus(message);
          },
          onSnapshot: (snapshot) => {
            if (current()) setInterim(snapshot.interimText);
          },
          onFlush: () => undefined,
          onStable: (text, duration) => {
            if (!current()) return;
            const speaker = audioInput?.takeSpeaker?.();
            pending.current.push({
              position: ++position,
              captureId,
              elapsedMs: Math.round(offset.current + duration),
              ...(speaker ? { speaker } : {}),
              text
            });
            setRecognizedAudio(owner?.recognizedAudio ?? null);
            try {
              localStorage.setItem(cacheKey, JSON.stringify(pending.current));
            } catch {
              setError('本机缓存不可用，正在尝试直接保存转写。');
            }
            void flush().catch((cause) => {
              if (current()) setError(`转写待保存：${cause.message}`);
            });
          },
          onError: (message) => {
            if (current()) setError(message);
          },
          onInterrupted: (result) => {
            void finish(result, 'interrupted');
          }
        },
        selectedTranscriptionModel,
        preparedAudio,
        gateSilence
      );
      preparedAudio = undefined;
      capture.current = owner;
      await owner.start();
      if (!current()) {
        await owner.dispose();
        return;
      }
      binding.assertActive();
      started.current = owner.snapshot.startedAt ?? Date.now();
      live.current = true;
      setRecording(true);
    } catch (cause) {
      await owner?.dispose();
      releaseAudio();
      if (!current()) return;
      live.current = false;
      setRecording(false);
      setStartError(
        abort.signal.aborted
          ? ''
          : hostCapability('mobileRuntime')
            ? streamingSpeechCaptureErrorMessage(cause)
            : cause instanceof Error
              ? cause.message
              : '录音启动失败'
      );
      if (
        ownedCapture &&
        ref.current?.captureId === ownedCapture &&
        ref.current.status === 'recording'
      )
        await command({
          action: 'state',
          captureId: ownedCapture,
          status: 'interrupted',
          durationMs: ref.current.durationMs
        }).catch(() => undefined);
    } finally {
      preparedAudio?.dispose();
      if (preparingAudio.current?.abort === abort) preparingAudio.current = null;
      if (current()) {
        setStarting(false);
        working.current = false;
        setBusy(false);
      }
    }
  }
  async function stop(status: 'paused' | 'ended') {
    if (!current() || working.current) return;
    working.current = true;
    setBusy(true);
    if (live.current && capture.current) await finish(await capture.current.stop(), status);
    else {
      let release: (() => void) | undefined;
      try {
        release = await lockMeetingAudio(audioScope);
        await flush();
        await command({
          action: 'state',
          captureId: ref.current?.captureId,
          status,
          durationMs: ref.current?.durationMs ?? 0
        });
        if (ref.current?.sources.length) await analyze();
      } catch (cause) {
        if (current()) setError(cause instanceof Error ? cause.message : '保存失败');
      } finally {
        release?.();
        if (current()) {
          working.current = false;
          setBusy(false);
        }
      }
    }
  }
  releaseCapture.current = (beforeDeactivate) => {
    if (settling.shutdown) return settling.shutdown;
    if (preparingAudio.current?.owner === operation) preparingAudio.current.abort.abort();
    const owner = capture.current;
    if (!owner) return Promise.resolve();
    settling.shutdown = (async () => {
      try {
        if (current() && live.current && owner) {
          await finish(await owner.stop(), 'interrupted');
          if (current()) setError('会议插件已停用，本次录音已结束，请检查保存状态。');
        } else await settling.finish;
        const audio = await (await journal.current)?.status();
        if (
          beforeDeactivate &&
          current() &&
          (pendingFinish.current ||
            pending.current.length ||
            pendingAudioCapture.current ||
            audio?.count)
        )
          throw new Error('录音尚未保存完成，请恢复保存后再停用插件。');
      } finally {
        await owner?.dispose();
        releaseAudio();
      }
    })().catch((error) => {
      settling.shutdown = undefined;
      throw error;
    });
    return settling.shutdown;
  };
  async function exportRecovery(getFile: () => Promise<File>) {
    if (!current() || recoveryRequest.current) return;
    const controller = new AbortController();
    recoveryRequest.current = controller;
    setRecoveryExportBusy(true);
    setRecoveryExportError('');
    try {
      const file = await getFile();
      if (!current()) return;
      await exportMeetingFile(file, controller.signal);
    } catch (cause) {
      if (current() && !controller.signal.aborted)
        setRecoveryExportError(
          cause instanceof Error ? cause.message : interfaceCopy('导出失败，请重试。')
        );
    } finally {
      if (current() && recoveryRequest.current === controller) {
        recoveryRequest.current = undefined;
        setRecoveryExportBusy(false);
      }
    }
  }
  return {
    unsavedTranscript,
    unsavedAudio,
    recoveryExportBusy,
    recoveryExportError,
    exportUnsavedAudio: (key: string) =>
      exportRecovery(async () => {
        const owner = await journal.current;
        const audio = await owner?.rejectedAudio(key);
        if (!audio) throw new Error('录音导出失败，请重试。');
        return new File([audio.blob], meetingAudioName(audio.blob), { type: audio.blob.type });
      }),
    discardUnsavedAudio: async (key: string) => {
      const owner = await journal.current;
      if (!owner || !current()) return;
      await owner.discard(key);
      await audioStatus(owner);
    },
    exportUnsavedTranscript: () =>
      exportRecovery(
        async () =>
          new File([JSON.stringify(unsavedTranscript, null, 2)], '未保存转写.json', {
            type: 'application/json'
          })
      ),
    discardUnsavedTranscript: () => {
      localStorage.removeItem(cacheKey + '.unsaved');
      setUnsavedTranscript([]);
    },
    background: false,
    sessionId,
    awaitingAudioPermission,
    cancelAudioRequest: () => preparingAudio.current?.abort.abort(),
    speechStatus,
    record,
    researchBusy,
    analysisBusy,
    analysisError,
    analysisModel,
    researchError,
    setResearch,
    open,
    setOpen,
    speechModels,
    startError,
    transcriptionModel,
    setTranscriptionModel,
    audioSource,
    setAudioSource,
    live: liveSettings,
    setLive,
    models,
    setModels,
    setDraft,
    followUp,
    muteKind,
    quiet,
    setQuiet,
    mark,
    ask,
    asking,
    askError,
    gateSilence,
    setGateSilence,
    recognizedAudio,
    systemAudioAvailable,
    speechModelsError,
    settingsError,
    settingsSavePending: unsavedSettings.current.size > 0,
    retrySettings: () => {
      if (unsavedSettings.current.size) persistChoices([]);
    },
    refreshSpeechModels,
    busy,
    starting,
    recording,
    interim,
    elapsed,
    error: error || readError,
    pendingAudio,
    pendingState: !!pendingFinish.current,
    pendingTranscript: pending.current.length > 0,
    audioPending,
    audioError,
    blocked:
      recording ||
      busy ||
      !!pendingAudio ||
      audioPending > 0 ||
      !!audioError ||
      !!pendingFinish.current ||
      pending.current.length > 0,
    model,
    setAnalysisModel,
    start,
    stop,
    analyze,
    flush,
    retry: async () => {
      if (!current() || working.current) return;
      working.current = true;
      setBusy(true);
      try {
        const results = await Promise.allSettled([
          drainAudio(!live.current),
          (async () => {
            let transcriptFailure: unknown;
            try {
              await flush();
            } catch (error) {
              transcriptFailure = error;
            }
            if (pendingFinish.current) {
              await command({ action: 'state', ...pendingFinish.current });
              if (current()) {
                pendingFinish.current = null;
                localStorage.removeItem(cacheKey + '.finish');
              }
            }
            if (transcriptFailure) throw transcriptFailure;
          })(),
          pendingAudio ? saveAudio(pendingAudio) : Promise.resolve()
        ]);
        const failed = results.find((result) => result.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
        if (ref.current?.sources.length) void analyze().catch(() => undefined);
        if (current()) setError('');
      } catch (cause) {
        if (current()) setError(String(cause));
      } finally {
        if (current()) {
          working.current = false;
          setBusy(false);
        }
      }
    }
  };
}
export type UnifiedMeeting = ReturnType<typeof useUnifiedMeeting>;
