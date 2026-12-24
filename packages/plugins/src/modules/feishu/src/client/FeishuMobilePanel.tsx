import { useState } from 'react';
import { Button } from '@keeco/components/basic';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { MobileToolPanelProps } from '@keeco/shared/pluginUI/mobileTools';
import { FeishuMobile } from './FeishuMobile';

export function FeishuMobilePanel({ identity, onClose, WebPluginSheet }: MobileToolPanelProps) {
  const [web, setWeb] = useState(false);
  if (web)
    return (
      <WebPluginSheet title={copy('飞书')} packageKey="@keeco/plugins/feishu" onClose={onClose} />
    );
  return (
    <BottomSheet
      open
      title={copy('飞书')}
      className="keeco-sheet-actions"
      onClose={onClose}
      footer={
        <Button type="link" block onClick={() => setWeb(true)}>
          {copy('飞书（网页版）')}
        </Button>
      }
    >
      <FeishuMobile key={identity} />
    </BottomSheet>
  );
}
