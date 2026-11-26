import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Mic, Square } from 'lucide-react';
import type { ComposerActionsOwner } from '@keeco/client-ui';
import { Button, Dropdown, IconButton, Popover } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { useStreamingSpeechInput } from './useStreamingSpeechInput';
import { useMeetingCaptureActive } from '../../meeting/client/resident';
import { useMeetingUIBinding } from '../../meeting/client/runtime';
import { streamingSpeechCaptureUnsupportedMessage } from './streamingSpeechCapture';
import './SpeechComposerAction.css';

/** One microphone entry; the plugin owns its choices and capture state. */
export function SpeechComposerAction({
  value,
  onValueChange,
  disabled,
  disabledReason: hostDisabledReason,
  actions,
  menuLabel = interfaceCopy('语音与录制'),
  onConfigure
}: ComposerActionsOwner) {
  const meetingCapturing = useMeetingCaptureActive();
  const binding = useMeetingUIBinding();
  const disabledReason = !binding
    ? interfaceCopy('语音与录制插件暂不可用')
    : meetingCapturing
      ? interfaceCopy('会议正在使用麦克风，暂停录音后可使用语音输入')
      : hostDisabledReason;
  const draft = useRef(value);
  const expectedDraft = useRef(value);
  const accepting = useRef(false);
  useLayoutEffect(() => {
    draft.current = value;
  }, [value]);
  useEffect(
    () => () => {
      accepting.current = false;
    },
    []
  );
  const voiceBaseValueRef = useRef('');
  const trigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [voiceHelpOpen, setVoiceHelpOpen] = useState(false);
  useEffect(() => () => setMenuOpen(false), []);
  const handleVoiceTranscript = useCallback(
    (committed: string, interim: string) => {
      if (!accepting.current || draft.current !== expectedDraft.current) return;
      const suffix = `${committed}${interim}`.trim();
      const nextValue = suffix
        ? `${voiceBaseValueRef.current}${suffix}`
        : voiceBaseValueRef.current;
      expectedDraft.current = nextValue;
      draft.current = nextValue;
      onValueChange(nextValue);
    },
    [onValueChange]
  );
  const voice = useStreamingSpeechInput({ onTranscriptChange: handleVoiceTranscript });
  const asrAvailable = useHostFeature('asr');
  const desktopHost = Boolean(readHostBridge());
  const voiceUnsupportedReason =
    desktopHost && !asrAvailable
      ? 'local'
      : !voice.supported
        ? typeof window !== 'undefined' && !window.isSecureContext
          ? 'insecure'
          : 'browser'
        : undefined;
  const capturing = voice.status === 'listening' || voice.status === 'transcribing';

  useEffect(() => {
    if (disabled || disabledReason || draft.current !== expectedDraft.current) {
      accepting.current = false;
      if (capturing) voice.stopListening();
    }
  }, [disabled, disabledReason, value, capturing, voice.stopListening]);

  const toggleVoiceInput = useCallback(() => {
    if (voiceUnsupportedReason) {
      setVoiceHelpOpen(true);
      return;
    }
    if (voice.status === 'listening') {
      voice.stopListening();
      return;
    }
    accepting.current = true;
    expectedDraft.current = value;
    const base = value.trimEnd();
    voiceBaseValueRef.current = base ? `${base} ` : '';
    voice.clearError();
    voice.toggleListening();
  }, [
    voiceUnsupportedReason,
    value,
    voice.clearError,
    voice.status,
    voice.stopListening,
    voice.toggleListening
  ]);

  return (
    <>
      <div className="speech-composer-actions" role="group" aria-label={menuLabel}>
        <Dropdown
          trigger={['click']}
          placement="topRight"
          classNames={{ root: 'speech-composer-menu' }}
          autoFocus
          disabled={disabled || !binding || capturing}
          open={menuOpen && !disabled && !!binding && !capturing}
          onOpenChange={setMenuOpen}
          menu={{
            'aria-label': menuLabel,
            onKeyDown: (event) => {
              if (event.key === 'Escape') {
                setMenuOpen(false);
                trigger.current?.focus();
              }
            },
            items: [
              {
                key: 'dictation',
                label: (
                  <span className="speech-composer-menu-label">
                    <Mic size={18} aria-hidden />
                    <span>{interfaceCopy('语音输入')}</span>
                  </span>
                ),
                disabled: Boolean(disabledReason),
                title: disabledReason,
                onClick: () => {
                  setMenuOpen(false);
                  toggleVoiceInput();
                }
              },
              ...actions.map((action) => ({
                key: `action:${action.id}`,
                label: (
                  <span className="speech-composer-menu-label">
                    {action.icon ? <action.icon size={18} aria-hidden /> : null}
                    <span>{action.label}</span>
                  </span>
                ),
                disabled: Boolean(action.disabledReason),
                title: action.disabledReason,
                onClick: () => {
                  setMenuOpen(false);
                  action.onExecute();
                }
              }))
            ]
          }}
        >
          <IconButton
            ref={trigger}
            type="text"
            active={menuOpen && !capturing}
            shape="circle"
            htmlType="button"
            label={
              voice.status === 'listening'
                ? interfaceCopy('停止语音输入')
                : voice.status === 'transcribing'
                  ? interfaceCopy('正在完成语音转写')
                  : menuLabel
            }
            icon={
              voice.status === 'listening' ? (
                <Square size={18} aria-hidden />
              ) : (
                <Mic size={20} aria-hidden />
              )
            }
            danger={voice.status === 'listening'}
            loading={voice.status === 'transcribing'}
            aria-haspopup={capturing ? undefined : 'menu'}
            aria-expanded={capturing ? undefined : menuOpen}
            disabled={disabled || !binding || voice.status === 'transcribing'}
            onClick={voice.status === 'listening' ? voice.stopListening : undefined}
          />
        </Dropdown>
      </div>

      <Popover
        open={voiceHelpOpen || Boolean(voice.error)}
        placement="topRight"
        arrow={false}
        content={
          <StatusNotice as="div" tone="error" className="speech-input-notice" role="alert">
            <p>
              {voice.error ||
                (voiceUnsupportedReason === 'local'
                  ? interfaceCopy('当前设备的语音服务不可用，请检查设备连接。')
                  : streamingSpeechCaptureUnsupportedMessage())}
            </p>
            <div>
              <Button
                onClick={() => {
                  setVoiceHelpOpen(false);
                  voice.clearError();
                }}
              >
                {interfaceCopy('关闭')}
              </Button>
              {onConfigure ? (
                <Button onClick={onConfigure}>{interfaceCopy('打开语音插件')}</Button>
              ) : (
                <a href="/market/plugins?plugin=%40keeco%2Fplugins%2Fmeeting">
                  {interfaceCopy('打开语音插件')}
                </a>
              )}
            </div>
          </StatusNotice>
        }
      >
        <span className="speech-input-notice-anchor" />
      </Popover>
    </>
  );
}
