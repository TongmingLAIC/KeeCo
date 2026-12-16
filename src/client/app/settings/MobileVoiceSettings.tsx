import { useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Button, ListItemButton } from '@keeco/components/basic';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import audioLines from '@keeco/shared/assets/mobile/settings/audio-lines.svg';
import { useSpeechModelPreferenceKey } from '@keeco/shared/hooks/useSpeechModelPreferenceKey';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { MobileSettingsRow } from './MobileSettingsRow';

export function MobileVoiceSettings({
  historyAvailable,
  children
}: {
  historyAvailable: boolean;
  children: ReactNode;
}) {
  const location = useLocation();
  const state = { ...location.state, modelPage: true };
  const defaults = useUserDefaultModel();
  const modelKey = useSpeechModelPreferenceKey();
  const [sheet, setSheet] = useState<'model' | 'voice'>();
  const close = () => setSheet(undefined);
  return (
    <div className="mobile-voice-settings">
      <section>
        <h2>{interfaceCopy('听写与会议转写')}</h2>
        <div className="mobile-setting-rows">
          <ListItemButton variant="row" onClick={() => setSheet('model')} aria-haspopup="dialog">
            <MobileSettingsRow
              icon="file-audio"
              title={interfaceCopy('默认语音模型')}
              detail={interfaceCopy('听写和会议转写共用此模型')}
              action={interfaceCopy('选择模型')}
            />
          </ListItemButton>
          <ListItemButton variant="row" onClick={() => setSheet('voice')} aria-haspopup="dialog">
            <MobileSettingsRow
              icon={<img src={audioLines} alt="" />}
              title={interfaceCopy('录音与转写')}
              detail={interfaceCopy('查看语音输入设置，刷新可用模型')}
            />
          </ListItemButton>
        </div>
      </section>
      <section>
        <h2>{interfaceCopy('会话与整理')}</h2>
        <div className="mobile-setting-rows">
          <Link to="?tab=defaults" state={state}>
            <MobileSettingsRow
              icon="model"
              title={interfaceCopy('默认会话模型')}
              detail={(defaults.data?.available && defaults.data.displayName) || defaults.label}
            />
          </Link>
          {historyAvailable && (
            <Link to="?tab=history" state={state}>
              <MobileSettingsRow
                icon="chart"
                title={interfaceCopy('使用记录')}
                detail={interfaceCopy('用量与调用明细')}
              />
            </Link>
          )}
        </div>
      </section>
      <div className="mobile-setting-rows">
        <Link to="/files/meetings" state={location.state}>
          <MobileSettingsRow
            icon="meeting"
            title={interfaceCopy('友声')}
            detail={interfaceCopy('会议记录与录音设置')}
          />
        </Link>
      </div>
      <Link to="?tab=services" state={state}>
        {interfaceCopy('管理模型服务')}
      </Link>
      <BottomSheet
        title={interfaceCopy(sheet === 'model' ? '选择语音模型' : '语音输入')}
        open={!!sheet}
        onClose={close}
        className="keeco-sheet-actions mobile-voice-sheet"
        footer={
          <Button block mobileAction="primary" onClick={close}>
            {interfaceCopy('完成')}
          </Button>
        }
      >
        {sheet === 'model' ? (
          <div className="keeco-appearance">
            <SlotOutlet
              name="plugin.model"
              entryKey="speech-transcription"
              owner={{ scopeKey: modelKey ?? 'speech-default', capability: 'speech-transcription' }}
              fallback={children}
            />
          </div>
        ) : sheet === 'voice' ? (
          children
        ) : null}
      </BottomSheet>
    </div>
  );
}
