import type { DecisionSupervisor } from '@keeco/contracts';

type Incident = { first: number; failures: number; until: number; probing: boolean };
type Report = (event: {
  component: string;
  layer: 'L3';
  level: 'info' | 'warn';
  name: string;
  message: string;
}) => void;

/** A host shares one bounded failure window across its generations. No request bodies enter diagnostics. */
export function createDecisionSupervisor(report?: Report, now = Date.now): DecisionSupervisor {
  const incidents = new Map<string, Incident>();
  return ({ point, model, provider, optional }) => {
    const key = optional && model ? JSON.stringify([point, provider, model]) : undefined;
    const current = key ? incidents.get(key) : undefined;
    const started = now();
    const blocked = !!current && (current.until > started || current.probing);
    if (!blocked && current?.until) current.probing = true;
    return {
      blocked,
      finish(status, reason) {
        const failure =
          status === 'failed' &&
          (reason === 'decision_timed_out' ||
            reason === 'decision_provider_failed' ||
            reason?.startsWith('decision_invalid_') ||
            reason === 'decision_answer_mismatch');
        let opened = false;
        if (key && !blocked) {
          const last = incidents.get(key);
          if (last?.probing && current === last) last.probing = false;
          if (failure && (!last?.until || last.until <= started)) {
            const entry: Incident = {
              first: !last || started - last.first > 60_000 ? started : last.first,
              failures: !last || started - last.first > 60_000 ? 1 : last.failures + 1,
              until: 0,
              probing: false
            };
            if (entry.failures >= 3 || current?.until) {
              entry.until = now() + 30_000;
              opened = true;
            }
            incidents.delete(key);
            if (incidents.size >= 512) incidents.delete(incidents.keys().next().value!);
            incidents.set(key, entry);
          } else if ((status === 'answered' || status === 'resolved') && last === current)
            incidents.delete(key);
        }
        const name = blocked ? 'skipped' : opened ? 'cooldown' : status;
        const label = /^[a-z][a-z0-9_.-]{0,79}$/i.test(point) ? point : 'plugin';
        report?.({
          component: 'system-one',
          layer: 'L3',
          level: blocked || status === 'failed' ? 'warn' : 'info',
          name: 'decision.' + name,
          message: [label, name, Math.max(0, now() - started) + 'ms'].join(' ')
        });
      }
    };
  };
}
