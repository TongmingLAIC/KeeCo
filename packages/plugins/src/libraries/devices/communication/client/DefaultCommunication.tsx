import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  Action,
  Buttons,
  Fact,
  Facts,
  Note,
  type Controls,
  type Value
} from '../../client/DeviceControls';
import { StatusNotice } from '@keeco/components/basic';
const additionalPermissionLabels = {
  'images.read': '读取照片',
  'video.read': '读取视频',
  'audio.read': '读取音频',
  'storage.read': '读取共享存储',
  'visual.selected': '读取选中的照片和视频',

  'contacts.read': '读取通讯录',
  'contacts.write': '修改通讯录',
  camera: '相机',
  microphone: '麦克风',
  'calls.read': '读取通话记录',
  'sms.read': '读取短信',
  'sms.send': '发送短信',
  'sms.receive': '接收短信',
  'mms.receive': '接收彩信',
  'wapPush.receive': '接收 WAP 推送',
  'phone.call': '拨打电话'
};

export function DefaultCommunication({
  state,
  locked,
  execute,
  actions
}: Controls & { state: Value<'phoneApp.status' | 'messageApp.status'> }) {
  const language = useInterfaceLanguage();
  const phone = 'canCall' in state;
  const role = phone ? 'phoneApp' : 'messageApp';
  const { held, notificationsEnabled } = state;
  const allowed = (on: boolean) => copy(on ? '已允许' : '未允许');
  const button = (
    operation: 'open' | 'settings' | 'request' | 'status',
    label: string,
    secondary = false
  ) => {
    const action = `${role}.${operation}` as const;
    return (
      actions.includes(action) && (
        <Action disabled={locked} secondary={secondary} onClick={() => void execute(action)}>
          {label}
        </Action>
      )
    );
  };
  return (
    <>
      <Facts>
        <Fact label="当前默认应用">{copy(held ? '已设为 KeeCo' : '未设为 KeeCo')}</Fact>
        <Buttons>
          {held
            ? button('open', phone ? '打开拨号盘' : '打开收件箱')
            : button('request', phone ? '设为默认电话' : '设为默认短信')}
          {held ? button('settings', '系统设置', true) : button('status', '刷新状态', true)}
        </Buttons>
      </Facts>
      {held ? (
        <>
          <Facts title={copy('系统权限')}>
            {'canCall' in state ? (
              <>
                <Fact label="拨打电话">{allowed(state.canCall)}</Fact>
                <Fact label="来电通知">{allowed(notificationsEnabled)}</Fact>
                <Fact label="全屏来电">{allowed(state.fullScreenAllowed)}</Fact>
              </>
            ) : (
              <>
                <Fact label="读取短信">{allowed(state.canRead)}</Fact>
                <Fact label="发送短信">{allowed(state.canSend)}</Fact>
                <Fact label="新消息通知">{allowed(notificationsEnabled)}</Fact>
              </>
            )}
            <Buttons>{button('status', '刷新状态')}</Buttons>
          </Facts>
          {state.additionalGrants.length > 0 && (
            <p className="mobile-device-access-note">
              {copy('KeeCo 还拥有{{grants}}等权限。', {
                grants: state.additionalGrants
                  .map((grant) => copy(additionalPermissionLabels[grant]))
                  .join(language.startsWith('zh') ? '、' : ', ')
              })}
            </p>
          )}
          {!notificationsEnabled && (
            <StatusNotice tone="warning">
              {copy(
                phone ? '未开启来电通知，可能错过来电。' : '未开启通知，新信息到达时可能不会提醒。'
              )}
            </StatusNotice>
          )}
          {'canCall' in state ? (
            <>
              {!state.fullScreenAllowed && <Note>全屏来电未开启，锁屏时可能只显示通知。</Note>}
              {!state.canCall && <Note>拨打电话时，请按系统提示允许拨号。</Note>}
            </>
          ) : (
            <Note>仅在手机上核对收件人、正文和发送结果。</Note>
          )}
        </>
      ) : (
        <Note>
          {phone
            ? '设为默认后，KeeCo 将接管系统来电和通话界面。Android 可能同时授予通话记录、通讯录、短信、相机、麦克风和通知等权限。'
            : '设为默认后，KeeCo 将接收短信和彩信，并管理系统短信库。Android 可能同时授予拨号、通话记录、通讯录、相机、麦克风、通知和媒体库等权限。'}
        </Note>
      )}
      <Note>担任默认应用期间，KeeCo 会暂停短信和未接来电订阅。系统收件和来电不受影响。</Note>
      <Note>停用插件或退出账号后，系统仍使用当前默认应用。更换请到系统设置。</Note>
    </>
  );
}
