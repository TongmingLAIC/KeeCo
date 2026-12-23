import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { Button } from '@keeco/components/basic';
import { Buttons } from '../../../../../libraries/devices/client/DeviceControls';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';

export default deviceSettings({
  title: '默认数字助理',
  status: 'assistant.status',
  onReturn: '已打开系统设置，返回后请核实默认助理。',
  View({ state, locked, actions, execute }) {
    return (
      <>
        <div className="mobile-directory-facts mobile-plugin-facts" aria-busy={locked}>
          <div aria-live="polite">
            <span>{copy('当前助理')}</span>
            <strong>{copy(state.held ? '已设为 KeeCo' : '未设为 KeeCo')}</strong>
          </div>
          <Buttons>
            {!state.held && actions.includes('assistant.request') && (
              <Button
                htmlType="button"
                mobileAction="primary"
                disabled={locked}
                onClick={() => void execute('assistant.request')}
              >
                {copy('设为默认助理')}
              </Button>
            )}
            {state.held && actions.includes('assistant.settings') && (
              <Button
                htmlType="button"
                mobileAction="primary"
                disabled={locked}
                onClick={() => void execute('assistant.settings')}
              >
                {copy('打开系统设置')}
              </Button>
            )}
            <Button
              htmlType="button"
              mobileAction="secondary"
              disabled={locked}
              onClick={() => void execute('assistant.status')}
            >
              {copy('刷新状态')}
            </Button>
          </Buttons>
        </div>
        {!state.held && (
          <p className="mobile-device-access-note">
            {copy('在系统设置中选择 KeeCo，返回后自动核对。')}
          </p>
        )}
        <p className="mobile-device-access-note">
          {copy('Android 可能同时授予 KeeCo 读取短信和通话记录的权限。助手不会读取这些数据。')}
        </p>
        <p className="mobile-device-access-note">
          {copy('授权范围以系统提示为准。助手只将你选择的内容加入本机草稿，由你决定是否发送。')}
        </p>
        <p className="mobile-device-access-note">
          {copy('担任默认助理期间，后台接收新短信和未接来电将暂停。')}
        </p>
        {state.held && (
          <p className="mobile-device-access-note">
            {copy('停用插件不会更改默认助理。要更换或移除 KeeCo，请到系统设置中管理。')}
          </p>
        )}
      </>
    );
  }
});
