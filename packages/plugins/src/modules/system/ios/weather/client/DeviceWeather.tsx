import { DeviceReviewDialog } from '@keeco/components/mobile/DeviceReviewDialog';
import weatherIcon from '@keeco/plugins/system-weather/icon.svg';
import { useState } from 'react';
import { mobileWeather } from '@keeco/contracts/mobile-device';
import { Info } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { formatFullDateTime } from '@keeco/shared/format';

function forecastDay(date: string, now: Date) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const forecast = new Date(date + 'T00:00:00');
  const offset = Math.round((forecast.getTime() - start.getTime()) / 86400000);
  if (offset === 0) return copy('今天');
  if (offset === 1) return copy('明天');
  if (offset > 1 && offset < 7)
    return forecast.toLocaleDateString(interfaceLocale(), { weekday: 'short' });
  return date;
}

export function DeviceWeather({ result }: { result: unknown }) {
  const [open, setOpen] = useState(false);
  const output = result && typeof result === 'object' && 'value' in result ? result.value : result;
  if (
    !output ||
    typeof output !== 'object' ||
    !('data' in output) ||
    !('status' in output) ||
    output.status !== 'completed'
  )
    return null;
  const parsed = mobileWeather.safeParse(output.data);
  if (!parsed.success || !/^https?:\/\//i.test(parsed.data.attribution.url)) return null;
  const { place, capturedAt, current, days, attribution } = parsed.data;
  const now = new Date();
  const stamp = formatFullDateTime(capturedAt);
  const recent = stamp.slice(0, 10) === formatFullDateTime(now.toISOString()).slice(0, 10);
  const close = () => setOpen(false);
  return (
    <>
      <Button aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {copy('天气详情')}
      </Button>
      {open && (
        <DeviceReviewDialog
          title={copy('天气')}
          onCancel={close}
          footer={
            <Button type="primary" block onClick={close}>
              {copy('返回会话')}
            </Button>
          }
        >
          <div className="device-action-summary">
            <img src={weatherIcon} width={72} height={72} alt="" />
            <strong>
              {place} {current.temperatureC}°C
            </strong>
            <span>
              {current.condition}&emsp;·&emsp;
              {copy('更新于 {{v0}}', { v0: recent ? stamp.slice(11, 16) : stamp.slice(0, 16) })}
            </span>
          </div>
          <h3>{copy('详情')}</h3>
          <dl className="device-action-details">
            {days.map((day) => (
              <div key={day.date}>
                <dt>
                  <time dateTime={day.date}>{forecastDay(day.date, now)}</time>
                </dt>
                <dd>
                  {day.condition} {day.lowC}° – {day.highC}°
                </dd>
              </div>
            ))}
          </dl>
          <p className="device-action-note">
            <Info size={19} aria-hidden />
            <span>
              {copy('预报来源')}{' '}
              <a href={attribution.url} target="_blank" rel="noopener noreferrer">
                {attribution.name}
              </a>
              {copy('。再次读取当前位置时，需要在手机上确认。')}
            </span>
          </p>
        </DeviceReviewDialog>
      )}
    </>
  );
}
