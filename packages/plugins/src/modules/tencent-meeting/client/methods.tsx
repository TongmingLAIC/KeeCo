import { Button } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { CalendarDays, Video } from 'lucide-react';
import './connection.css';

export function TencentConnectionMethods({
  webAvailable,
  calendarAvailable,
  hasWebAccount,
  onWeb,
  onCalendar
}: {
  webAvailable: boolean;
  calendarAvailable: boolean;
  hasWebAccount: boolean;
  onWeb: () => void;
  onCalendar: () => void;
}) {
  return (
    <ul className="tencent-connection-methods" aria-label={copy('连接方式')}>
      {!hasWebAccount && (
        <li>
          <span className="tencent-method-icon">
            <Video size={20} aria-hidden />
          </span>
          <div>
            <strong>{copy('网页授权')}</strong>
            <p>{copy('在腾讯会议官网授权，允许 KeeCo 读取会议日程。')}</p>
          </div>
          <Button type="primary" disabled={!webAvailable} onClick={onWeb}>
            {copy('连接账号')}
          </Button>
        </li>
      )}
      <li>
        <span className="tencent-method-icon">
          <CalendarDays size={20} aria-hidden />
        </span>
        <div>
          <strong>{copy('日历同步')}</strong>
          <p>{copy('使用腾讯会议生成的同步账号和专用密码，读取日历中的会议。')}</p>
        </div>
        <Button variant="outlined" disabled={!calendarAvailable} onClick={onCalendar}>
          {copy('使用日历同步')}
        </Button>
      </li>
    </ul>
  );
}
