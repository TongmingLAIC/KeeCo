import { useEffect, useMemo, useState } from 'react';
import { formatActivityDateTime } from '@keeco/shared/domain';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

export function useActivityTime() {
  const language = useInterfaceLanguage();
  const relative = useMemo(() => new Intl.RelativeTimeFormat(language), [language]);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  return (value: string) => {
    const seconds = (now.getTime() - Date.parse(value)) / 1000;
    if (seconds >= 0 && seconds < 60) return interfaceCopy('刚刚');
    if (seconds >= 60 && seconds < 3600)
      return relative.format(-Math.floor(seconds / 60), 'minute');
    if (seconds >= 3600 && seconds < 6 * 3600)
      return relative.format(-Math.floor(seconds / 3600), 'hour');
    return formatActivityDateTime(value, now);
  };
}
