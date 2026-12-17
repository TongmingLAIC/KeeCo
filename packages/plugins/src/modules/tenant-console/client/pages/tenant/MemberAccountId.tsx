import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useRef, useState } from 'react';
import { App, Button, copyTextToClipboard } from '@keeco/components/basic';
import { apiGet } from '@keeco/shared/api/client';

/** Authoritative account references: lowercase UUID v7, or the legacy acct: form. */
const ACCOUNT_REFERENCE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|acct:[A-Za-z0-9_-]{1,200})$/;

function readAccountId(value: unknown, blocked: ReadonlySet<string>): string | undefined {
  if (typeof value !== 'string') return undefined;
  const accountId = value.trim();
  if (!ACCOUNT_REFERENCE.test(accountId) || blocked.has(accountId)) return undefined;
  return accountId;
}

export function MemberAccountId({
  userId,
  blockedIds,
  refreshKey = 0
}: {
  userId: string;
  blockedIds: readonly string[];
  refreshKey?: number;
}) {
  const { message } = App.useApp();
  const copying = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ accountId?: string; failed?: boolean }>({});
  const blockedKey = blockedIds.filter(Boolean).join('\n');
  useEffect(() => {
    const controller = new AbortController();
    const blocked = new Set(blockedKey.split('\n').filter(Boolean));
    setState({});
    void apiGet<{ accountId?: unknown }>('/api/v1/users/account-id', {
      query: { id: userId },
      signal: controller.signal
    })
      .then((body) => {
        if (controller.signal.aborted) return;
        const accountId = readAccountId(body?.accountId, blocked);
        setState(accountId ? { accountId } : { failed: true });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ failed: true });
      });
    return () => controller.abort();
  }, [blockedKey, refreshKey, attempt, userId]);

  const copy = async (accountId: string) => {
    if (copying.current) return;
    copying.current = true;
    try {
      const copied = await copyTextToClipboard(accountId);
      if (copied) message.success('已复制');
      else message.error('复制失败，请选择账号 ID 复制');
    } finally {
      copying.current = false;
    }
  };

  const accountId = state.accountId;
  return (
    <div className="keeco-member-account-line">
      {accountId ? (
        <>
          <span className="keeco-member-account-value">{accountId}</span>
          <Button type="link" inline onClick={() => void copy(accountId)}>
            复制
          </Button>
        </>
      ) : state.failed ? (
        <>
          <StatusNotice as="span" tone="error" className="keeco-member-account-value">
            读取失败
          </StatusNotice>
          <Button type="link" inline onClick={() => setAttempt((value) => value + 1)}>
            重试
          </Button>
        </>
      ) : (
        <StatusNotice as="span" tone="loading" role="status">
          正在读取…
        </StatusNotice>
      )}
    </div>
  );
}
