import { CalendarDays } from 'lucide-react';
import { ManagementRangePreset } from '@keeco/components/advanced/ManagementShellButton';
import { Button, DatePicker, Popover, Typography } from '@keeco/components/basic';
import dayjs from 'dayjs';

export interface TimeRangeOption {
  label: string;
  seconds: number;
}

export const MONITOR_RANGES: TimeRangeOption[] = [
  { label: '15 秒', seconds: 15 },
  { label: '1 分钟', seconds: 60 },
  { label: '5 分钟', seconds: 300 },
  { label: '30 分钟', seconds: 1800 },
  { label: '1 小时', seconds: 3600 },
  { label: '6 小时', seconds: 21600 },
  { label: '24 小时', seconds: 86400 }
];

export const DEFAULT_MONITOR_RANGE_INDEX = 4;

export interface MonitorTimeRange {
  /** 快捷窗口索引（在 MONITOR_RANGES 内） */
  key: number;
  /** 自定义起始（Unix 秒）；null=快捷窗口 */
  from: number | null;
  /** 自定义结束（Unix 秒）；null=快捷窗口 */
  to: number | null;
}

export const DEFAULT_MONITOR_RANGE: MonitorTimeRange = {
  key: DEFAULT_MONITOR_RANGE_INDEX,
  from: null,
  to: null
};

/** 浏览器本地时区的 UTC 标注（如 UTC+08:00）。 */
function utcLabel(): string {
  const offset = -new Date().getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
  const minutes = String(Math.abs(offset) % 60).padStart(2, '0');
  return `UTC${sign}${hours}:${minutes}`;
}

export function TimeRangeBar({
  value,
  onChange
}: {
  value: MonitorTimeRange;
  onChange: (next: MonitorTimeRange) => void;
}) {
  const dates: [dayjs.Dayjs, dayjs.Dayjs] | null =
    value.from !== null && value.to !== null
      ? [dayjs.unix(value.from), dayjs.unix(value.to)]
      : null;
  return (
    <div className="services-timerange">
      {MONITOR_RANGES.slice(0, 5).map((item, key) => (
        <ManagementRangePreset
          key={item.seconds}
          active={!dates && value.key === key}
          onClick={() => onChange({ key, from: null, to: null })}
        >
          {item.label}
        </ManagementRangePreset>
      ))}
      <Popover
        trigger="click"
        placement="bottomRight"
        content={
          <div className="services-range-custom">
            {MONITOR_RANGES.slice(5).map((item, index) => (
              <ManagementRangePreset
                key={item.seconds}
                active={!dates && value.key === index + 5}
                onClick={() => onChange({ key: index + 5, from: null, to: null })}
              >
                {item.label}
              </ManagementRangePreset>
            ))}
            <DatePicker.RangePicker
              size="small"
              showTime={{ format: 'HH:mm:ss' }}
              value={dates}
              format="MM-DD HH:mm:ss"
              allowClear
              placeholder={['自定义开始', '自定义结束']}
              onChange={(dates) => {
                if (!dates) {
                  onChange({ key: value.key, from: null, to: null });
                  return;
                }
                const [start, end] = dates;
                if (start && end && end.unix() > start.unix()) {
                  onChange({ key: value.key, from: start.unix(), to: end.unix() });
                }
              }}
            />
            <Typography.Text type="secondary" className="services-timerange-tz">
              {utcLabel()}
            </Typography.Text>
          </div>
        }
      >
        <Button
          type="text"
          icon={<CalendarDays size={16} aria-hidden />}
          aria-label="更多时间范围"
          title="更多时间范围"
        >
          {dates ? '自定义' : value.key > 4 ? MONITOR_RANGES[value.key]?.label : null}
        </Button>
      </Popover>
    </div>
  );
}
