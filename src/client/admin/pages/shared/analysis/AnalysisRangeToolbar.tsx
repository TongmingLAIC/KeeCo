import { CalendarDays } from 'lucide-react';
import { ManagementRangePreset } from '@keeco/components/advanced/ManagementShellButton';
import { DatePicker } from '@keeco/components/basic';
import { useTranslation } from 'react-i18next';
import type { UsageBillingPeriod } from '@keeco/shared/api';
import {
  billingPeriodRange,
  type AnalysisRangeValue,
  getRecentDays,
  getTimeDistance,
  isRecentDays,
  matchTimePreset
} from './analysisTimeRange';
import './analysis.css';

const { RangePicker } = DatePicker;

/** Page-level range control — owns metrics for the whole analysis dashboard. */
export function AnalysisRangeToolbar({
  range,
  onRangeChange,
  billingPeriod,
  billingActive = false,
  onBillingSelect,
  billing = true
}: {
  range: AnalysisRangeValue;
  onRangeChange: (range: AnalysisRangeValue) => void;
  billingPeriod?: UsageBillingPeriod;
  billingActive?: boolean;
  onBillingSelect?: (range: AnalysisRangeValue) => void;
  /** `false` where the scope has no billing period, such as the whole platform. */
  billing?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const billingRange = billingPeriodRange(billingPeriod);
  const recentActive = !billingActive && isRecentDays(range, 7);
  const monthActive = !billingActive && !recentActive && matchTimePreset(range) === 'month';
  const thisYear = range[0].isSame(range[1], 'year') && range[0].isSame(new Date(), 'year');
  return (
    <div className="analysis-range-toolbar" key={i18n.language}>
      <div className="analysis-range-presets" role="group" aria-label="日期范围">
        <ManagementRangePreset
          active={recentActive}
          onClick={() => onRangeChange(getRecentDays(7))}
        >
          {t('common.dateRangeRecent7')}
        </ManagementRangePreset>
        <ManagementRangePreset
          active={monthActive}
          onClick={() => onRangeChange(getTimeDistance('month'))}
        >
          {t('common.dateRangeMonth')}
        </ManagementRangePreset>
        {billing && (
          <ManagementRangePreset
            active={billingActive}
            disabled={!billingRange || !onBillingSelect}
            title={
              billingRange
                ? `${billingRange[0].format('YYYY-MM-DD')} ～ ${billingRange[1].format('YYYY-MM-DD')}`
                : '读取用量后可选择本账期'
            }
            onClick={() => {
              if (billingRange && onBillingSelect) onBillingSelect(billingRange);
            }}
          >
            {t('common.dateRangeBillingPeriod')}
          </ManagementRangePreset>
        )}
      </div>
      <RangePicker
        aria-label="自定义日期范围"
        className="analysis-range-picker keeco-compact-range-picker"
        data-full-dates={thisYear ? undefined : true}
        prefix={<CalendarDays size={16} aria-hidden />}
        suffixIcon={null}
        value={range}
        allowClear={false}
        variant="borderless"
        format={thisYear ? 'MM/DD' : 'YYYY/MM/DD'}
        separator=" — "
        onChange={(values) => {
          if (values?.[0] && values?.[1]) {
            onRangeChange([values[0].startOf('day'), values[1].endOf('day')]);
          }
        }}
      />
    </div>
  );
}
