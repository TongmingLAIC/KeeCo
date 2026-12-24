import { useEffect, useMemo, useState } from 'react';
import dayjs from 'dayjs';
import {
  type AnalysisRangeValue,
  getRecentDays,
  getTimeDistance,
  isRecentDays,
  matchTimePreset
} from './analysisTimeRange';

type RangePreset = 'recent7' | 'month' | 'billing' | 'custom';

/** The home date range, kept per storage key for the browser session. */
export function useHomeRange(storageKey: string, initial: 'recent7' | 'month' = 'recent7') {
  const stored = useMemo(() => readStoredRange(storageKey, initial), [initial, storageKey]);
  const [range, setRange] = useState<AnalysisRangeValue>(stored.range);
  const [billingActive, setBillingActive] = useState(stored.billing);
  const [loadedKey, setLoadedKey] = useState(storageKey);
  if (loadedKey !== storageKey) {
    const next = readStoredRange(storageKey, initial);
    setLoadedKey(storageKey);
    setRange(next.range);
    setBillingActive(next.billing);
  }

  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(storedRange(range, billingActive)));
    } catch {
      /* Storage may be unavailable in private sessions. */
    }
  }, [billingActive, range, storageKey]);

  return {
    range,
    billingActive,
    selectRange(next: AnalysisRangeValue) {
      setRange(next);
      setBillingActive(false);
    },
    selectBilling(next: AnalysisRangeValue) {
      setRange(next);
      setBillingActive(true);
    }
  };
}

/** Presets are stored by name so a later visit shows the current week or month, not a past one. */
function storedRange(range: AnalysisRangeValue, billing: boolean) {
  const preset: RangePreset = billing
    ? 'billing'
    : isRecentDays(range, 7)
      ? 'recent7'
      : matchTimePreset(range) === 'month'
        ? 'month'
        : 'custom';
  return { preset, from: range[0].toISOString(), to: range[1].toISOString() };
}

function readStoredRange(
  key: string,
  initial: 'recent7' | 'month'
): { range: AnalysisRangeValue; billing: boolean } {
  const fallback = {
    range: initial === 'month' ? getTimeDistance('month') : getRecentDays(7),
    billing: false
  };
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { preset?: RangePreset; from?: string; to?: string };
    if (parsed.preset === 'recent7') return { range: getRecentDays(7), billing: false };
    if (parsed.preset === 'month') return { range: getTimeDistance('month'), billing: false };
    const from = parsed.from ? dayjs(parsed.from) : null;
    const to = parsed.to ? dayjs(parsed.to) : null;
    if (!from?.isValid() || !to?.isValid() || to.isBefore(from)) return fallback;
    return { range: [from, to], billing: parsed.preset === 'billing' };
  } catch {
    return fallback;
  }
}
