import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { Link } from 'react-router-dom';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useState } from 'react';
import type { PluginModelOwner } from '@keeco/client-ui';
import { useTranslation } from 'react-i18next';
import { localizedAssetField } from '@keeco/contracts';
import { RefreshCw, Settings2 } from 'lucide-react';
import { Button, IconButton, Select } from '@keeco/components/basic';
import {
  AppearanceRow,
  appearanceSelectProps
} from '@keeco/components/advanced/AppearanceSettings';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useSpeechModelPreferenceKey } from '@keeco/shared/hooks/useSpeechModelPreferenceKey';
import { saveSpeechModel, subscribeSpeechModel } from '@keeco/shared/api/speechModelPreference';
import { fetchSpeechModels, speechModelSelections } from './api/asrStream';
import './VoiceInputSettings.css';
import type { SpeechModelChoice } from '@keeco/shared/api/types/asrStream';

/** Selection is mounted in plugin settings; capture only reads the saved choice at start. */
export function SpeechModelSlot({
  value,
  onChange,
  options,
  disabledReason,
  error: suppliedError,
  onRefresh
}: PluginModelOwner) {
  const storageKey = useSpeechModelPreferenceKey();
  const native = hostCapability('mobileRuntime');
  const { i18n } = useTranslation();
  const [selected, setSelected] = useState('');
  const [models, setModels] = useState<SpeechModelChoice[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(!options);
  const [revision, setRevision] = useState(0);
  const controlled = value !== undefined;
  useEffect(() => {
    if (controlled) return;
    setSelected('');
    if (!storageKey) return;
    const read = () => {
      try {
        const next = localStorage.getItem(storageKey) || '';
        setSelected(next);
      } catch {
        setSelected('');
        setError(interfaceCopy('无法读取转写模型，请重试。'));
      }
    };
    read();
    return subscribeSpeechModel(storageKey, read);
  }, [controlled, storageKey]);
  useEffect(() => {
    if (options) return;
    let active = true;
    setLoading(true);
    setModels([]);
    setError('');
    void fetchSpeechModels()
      .then((models) => {
        if (active) setModels(models);
      })
      .catch(() => {
        if (active) setError(interfaceCopy('无法读取转写模型，请重试。'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [options, revision, storageKey]);
  const current = value ?? selected;
  const choices =
    options ??
    speechModelSelections(models, current).map((item) => ({
      value: item.value,
      label: localizedAssetField(item, 'name', i18n.language),
      description: item.designation
        ? `${item.designation} · ${interfaceCopy('企业指定')}`
        : localizedAssetField(item, 'source', i18n.language)
    }));
  return (
    <div className="speech-model-field">
      <AppearanceRow title={interfaceCopy('默认语音模型')} description={disabledReason}>
        <Select
          {...appearanceSelectProps}
          aria-label={interfaceCopy('默认语音模型')}
          placeholder={interfaceCopy('选择语音模型')}
          value={current || undefined}
          loading={loading}
          disabled={loading || Boolean(disabledReason) || (!controlled && !storageKey)}
          showSearch={{
            filterOption: (input, option) =>
              `${option?.label ?? ''}`.toLocaleLowerCase().includes(input.toLocaleLowerCase())
          }}
          options={[
            ...(current && !choices.some((item) => item.value === current)
              ? [{ value: current, label: interfaceCopy('所选模型暂不可用'), disabled: true }]
              : []),
            ...choices.map((item) => ({
              ...item,
              label: [item.label, item.description].filter(Boolean).join(' · ')
            }))
          ]}
          onChange={(next: string) => {
            if (disabledReason) return;
            try {
              if (!controlled) {
                if (!storageKey) throw new Error('Missing subject');
                saveSpeechModel(storageKey, next);
                setSelected(next);
              }
              onChange?.(next);
              setError('');
            } catch {
              setError(interfaceCopy('转写模型保存失败，请重试。'));
            }
          }}
        />
      </AppearanceRow>
      {error || suppliedError ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error || suppliedError}
        </StatusNotice>
      ) : null}
      {!loading && !error && !suppliedError && !choices.length ? (
        <p className="speech-model-help" role="status">
          {interfaceCopy(
            native
              ? '请连接提供实时转写模型的设备，然后刷新。'
              : '暂无可用的实时转写模型，请先在模型服务中添加或启用。'
          )}
        </p>
      ) : null}
      <div className="speech-model-actions">
        {native ? (
          <Link to="/profile/devices">{interfaceCopy('我的设备')}</Link>
        ) : (
          <Button
            href="/settings/models?tab=services"
            variant="outlined"
            icon={<Settings2 size={16} />}
          >
            {interfaceCopy('管理模型服务')}
          </Button>
        )}
        <IconButton
          label={interfaceCopy('刷新转写模型')}
          icon={<RefreshCw size={16} />}
          disabled={Boolean(disabledReason) || loading}
          onClick={() => (onRefresh ? onRefresh() : setRevision((n) => n + 1))}
        />
      </div>
    </div>
  );
}
