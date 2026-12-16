import { DatePicker, Select } from '@keeco/components/basic';
import dayjs from 'dayjs';
import { periodOptions, presetRange, type CostRange, type CostReport } from './costReport';

export function CostRangeFields({
  range,
  billing,
  onChange,
  disabled = false,
  inline = false
}: {
  range: CostRange;
  billing?: CostReport['billingPeriod'];
  onChange: (range: CostRange) => void;
  disabled?: boolean;
  /** One toolbar row without visible field labels, for a page header. */
  inline?: boolean;
}) {
  const period = (
    <Select
      aria-label="周期"
      className="keeco-cost-period"
      disabled={disabled}
      value={range.period}
      options={periodOptions.filter(
        (option) => option.value !== 'billing' || billing || range.period === 'billing'
      )}
      onChange={(period) =>
        onChange(
          period === 'custom' ? { ...range, period } : presetRange(period, range.end, billing)
        )
      }
    />
  );
  const dates = (
    <DatePicker.RangePicker
      aria-label="日期范围"
      className="keeco-cost-dates"
      disabled={disabled}
      value={[dayjs(range.start), dayjs(range.end)]}
      allowClear={false}
      format="YYYY-MM-DD"
      disabledDate={(date, info) =>
        Boolean(info.from && Math.abs(date.diff(info.from, 'days')) >= 366)
      }
      onChange={(dates) => {
        if (dates?.[0] && dates[1])
          onChange({
            period: 'custom',
            start: dates[0].format('YYYY-MM-DD'),
            end: dates[1].format('YYYY-MM-DD')
          });
      }}
    />
  );
  if (inline)
    return (
      <div className="keeco-cost-range" role="group" aria-label="统计范围">
        {period}
        {dates}
      </div>
    );
  return (
    <div className="keeco-cost-filters">
      <label>
        <span>周期</span>
        {period}
      </label>
      <label>
        <span>日期范围</span>
        {dates}
      </label>
    </div>
  );
}
