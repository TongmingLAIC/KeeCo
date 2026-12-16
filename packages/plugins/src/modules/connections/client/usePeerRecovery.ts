import { useEffect } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { PeerConnectionsStatus, PeerConnectionView } from '@keeco/contracts';
import { needsPairSync, refreshPeerDirectories, syncPeerPair } from './peerConnectionFlow';

function recoveryKind(pair: PeerConnectionView, status: PeerConnectionsStatus) {
  if (pair.direction !== 'outgoing' || pair.revocationPending) return;
  if (needsPairSync(pair)) return 'pair';
  if (pair.state !== 'paired') return;
  if (pair.networkNegotiating) return 'route';
  if (
    status.clientOnly &&
    pair.networkServiceId &&
    (pair.networkMutualAutoRenew ||
      Date.parse(pair.networkExpiresAt ?? '') > Date.parse(status.observedAt ?? ''))
  )
    return 'receipt';
}

export function usePeerRecovery(
  client: QueryClient,
  status: PeerConnectionsStatus | undefined,
  refresh: () => Promise<unknown>
) {
  const candidates = status?.available
    ? status.pairs
        .flatMap((pair) => {
          const kind = recoveryKind(pair, status);
          return kind ? [kind + ':' + pair.id] : [];
        })
        .join(',')
    : '';
  useEffect(() => {
    if (!candidates) return;
    const jobs = candidates.split(',').map((item) => {
      const separator = item.indexOf(':');
      return { id: item.slice(separator + 1), kind: item.slice(0, separator), due: 0, failures: 0 };
    });
    let active = true;
    let busy = false;
    const tick = async () => {
      if (!active || busy || document.visibilityState === 'hidden' || !navigator.onLine) return;
      const now = Date.now();
      const job = jobs.filter((item) => item.due <= now).sort((a, b) => a.due - b.due)[0];
      if (!job) return;
      busy = true;
      try {
        const receipt = await syncPeerPair(client, job.id);
        if (!active) return;
        if (receipt.state !== 'pending' && (job.kind !== 'receipt' || receipt.state !== 'paired')) {
          await refresh();
          if (job.kind === 'pair' || receipt.state !== 'paired')
            await refreshPeerDirectories(client);
        }
        job.failures = 0;
      } catch {
        job.failures = Math.min(job.failures + 1, 4);
      } finally {
        job.due =
          Date.now() +
          (job.kind === 'receipt'
            ? 60_000
            : (job.kind === 'route' ? 5000 : 2000) * 2 ** job.failures);
        busy = false;
      }
    };
    const resume = () => {
      if (document.visibilityState === 'hidden') return;
      for (const job of jobs) job.due = 0;
      void tick();
    };
    const timer = window.setInterval(() => void tick(), 2000);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    if (jobs.some((job) => job.kind !== 'pair')) void tick();
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
    };
  }, [client, candidates, refresh]);
}
