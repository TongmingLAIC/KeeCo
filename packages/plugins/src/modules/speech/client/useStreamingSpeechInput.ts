import { fetchSpeechModels, speechModelSelections } from './api/asrStream';
import { useSpeechServices } from '@keeco/shared/pluginUI/speech';
import { useSlotSignal } from '@keeco/client-ui';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useSpeechModelPreferenceKey } from '@keeco/shared/hooks/useSpeechModelPreferenceKey';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  StreamingSpeechCapture,
  streamingSpeechCaptureSupported,
  streamingSpeechCaptureUnsupportedMessage
} from './streamingSpeechCapture';

export interface SpeechCaptureBinding {
  assertActive(): void;
  acquire(shutdown: () => Promise<void>): () => void;
}

type SpeechInputStatus = 'unsupported' | 'idle' | 'listening' | 'transcribing' | 'error';

/** Short-form voice input backed by the same PCM WebSocket capture as meetings. */
export function useStreamingSpeechInput({
  binding,
  onTranscriptChange
}: {
  binding: SpeechCaptureBinding | undefined;
  onTranscriptChange: (committed: string, interim: string) => void;
}) {
  useInterfaceLanguage();
  const speech = useSpeechServices();
  const signal = useSlotSignal();
  const modelKey = useSpeechModelPreferenceKey();
  const supported = useMemo(streamingSpeechCaptureSupported, []);
  const [status, setStatus] = useState<SpeechInputStatus>(supported ? 'idle' : 'unsupported');
  const [error, setError] = useState<string>();
  const captureRef = useRef<StreamingSpeechCapture | null>(null);
  const committedRef = useRef('');
  const interimRef = useRef('');
  const desiredListeningRef = useRef(false);
  const startRequestRef = useRef<object | null>(null);
  const closingRef = useRef<Promise<void> | undefined>(undefined);
  const onTranscriptChangeRef = useRef(onTranscriptChange);
  onTranscriptChangeRef.current = onTranscriptChange;

  const emitTranscript = useCallback(() => {
    onTranscriptChangeRef.current(committedRef.current, interimRef.current);
  }, []);

  const shutdown = useCallback(() => {
    desiredListeningRef.current = false;
    startRequestRef.current = null;
    const capture = captureRef.current;
    captureRef.current = null;
    if (capture)
      closingRef.current = capture.stop().then(
        () => {},
        () => capture.cancel()
      );
    return closingRef.current ?? Promise.resolve();
  }, []);
  useEffect(() => {
    if (signal?.aborted) {
      void shutdown();
      return;
    }
    const abort = () => {
      void shutdown();
    };
    signal?.addEventListener('abort', abort, { once: true });
    const release = binding?.acquire(shutdown);
    return () => {
      signal?.removeEventListener('abort', abort);
      release?.();
    };
  }, [binding, signal, shutdown]);

  const fail = useCallback((message: string) => {
    desiredListeningRef.current = false;
    startRequestRef.current = null;
    captureRef.current = null;
    setError(message);
    setStatus('error');
  }, []);

  const stopListening = useCallback(() => {
    const wasListening = desiredListeningRef.current;
    desiredListeningRef.current = false;
    startRequestRef.current = null;
    const capture = captureRef.current;
    if (capture) {
      setStatus('transcribing');
      void capture.stop().finally(() => {
        if (captureRef.current === capture) {
          captureRef.current = null;
          setStatus((current) => (current === 'transcribing' ? 'idle' : current));
        }
      });
    }
    if (wasListening) {
      interimRef.current = '';
      emitTranscript();
    }
    setStatus((current) => (current === 'listening' ? 'idle' : current));
  }, [emitTranscript]);

  const startListening = useCallback(async () => {
    if (!binding || signal?.aborted) return;
    binding.assertActive();
    if (!supported || !speech) {
      setError(streamingSpeechCaptureUnsupportedMessage());
      setStatus('error');
      return;
    }
    if (desiredListeningRef.current || captureRef.current) return;
    desiredListeningRef.current = true;
    const request = {};
    startRequestRef.current = request;
    committedRef.current = '';
    interimRef.current = '';
    setError(undefined);
    setStatus('listening');
    let asrModelId: string | undefined;
    try {
      asrModelId = (modelKey && localStorage.getItem(modelKey)) || undefined;
    } catch {
      fail(interfaceCopy('无法读取转写模型，请打开语音设置重试。'));
      return;
    }
    if (!asrModelId) {
      fail(interfaceCopy('请先在语音与录制设置中选择默认语音模型。'));
      return;
    }
    try {
      const models = await fetchSpeechModels();
      if (startRequestRef.current !== request) return;
      if (!speechModelSelections(models, asrModelId).some((model) => model.value === asrModelId)) {
        fail(interfaceCopy('所选语音模型暂不可用，请在语音与录制设置中重新选择。'));
        return;
      }
    } catch {
      if (startRequestRef.current === request)
        fail(interfaceCopy('无法读取语音模型，请稍后重试。'));
      return;
    }
    const capture = new StreamingSpeechCapture(
      {
        onFinal: (text) => {
          if (captureRef.current !== capture) return;
          committedRef.current += text;
          interimRef.current = '';
          emitTranscript();
        },
        onPartial: (text) => {
          if (captureRef.current !== capture) return;
          interimRef.current = text;
          emitTranscript();
        },
        onError: (message) => {
          if (captureRef.current === capture) fail(message);
        },
        onEnded: () => {
          if (captureRef.current !== capture) return;
          interimRef.current = '';
          emitTranscript();
        }
      },
      { asrModelId, createSpeechClient: speech.createStream }
    );
    captureRef.current = capture;
    try {
      await capture.start();
      if (captureRef.current !== capture || !desiredListeningRef.current) await capture.stop();
    } catch (cause) {
      if (captureRef.current !== capture || !desiredListeningRef.current) return;
      fail(cause instanceof Error ? cause.message : interfaceCopy('无法启动流式语音识别'));
    }
  }, [emitTranscript, fail, supported, modelKey, speech, signal, binding]);

  const toggleListening = useCallback(() => {
    if (desiredListeningRef.current) stopListening();
    else void startListening();
  }, [startListening, stopListening]);

  const clearError = useCallback(() => {
    setError(undefined);
    if (status === 'error') setStatus(supported ? 'idle' : 'unsupported');
  }, [status, supported]);

  useEffect(() => {
    setStatus(supported ? 'idle' : 'unsupported');
    return () => {
      desiredListeningRef.current = false;
      startRequestRef.current = null;
      const capture = captureRef.current;
      captureRef.current = null;
      void capture?.cancel();
    };
  }, [supported, modelKey]);

  return {
    status,
    supported,
    error,
    startListening,
    toggleListening,
    stopListening,
    clearError
  };
}
