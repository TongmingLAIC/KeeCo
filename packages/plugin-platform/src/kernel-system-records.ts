import {
  isSystemRecordWrite,
  parseSystemRecordsReply,
  parseSystemRecordsRequest,
  systemRecordDomain,
  type SystemRecordAction,
  type SystemRecordDomain,
  type SystemRecordRefusal,
  type SystemRecordsPort,
  type SystemRecordsRequest
} from '@keeco/contracts';
import { KernelRefusal, type KernelPort } from '@keeco/harness/kernel';
import type { KernelErrorCode, SystemRecords } from '@keeco/kernel-api';

export interface KernelSystemRecordsTarget {
  readonly actions: readonly SystemRecordAction[];
  readonly run: SystemRecordsPort;
}

const domains: Record<SystemRecordDomain, string> = {
  calendar: '日历',
  reminders: '提醒事项',
  contacts: '通讯录'
};
const refusals: Record<
  SystemRecordRefusal,
  readonly [KernelErrorCode, (domain: string) => string]
> = {
  denied: ['denied', (domain) => `系统没有允许 KeeCo 访问${domain}，请在系统设置里允许后重试。`],
  restricted: ['denied', (domain) => `这台电脑的管理设置不允许访问${domain}。`],
  unavailable: ['unavailable', (domain) => `这台电脑无法完成这项${domain}操作。`],
  changed: ['conflict', () => '这条记录已经改动或删除，请重新读取后再操作。'],
  'read-only': ['denied', (domain) => `系统不允许修改这条${domain}记录，请在系统应用里处理。`],
  invalid: ['conflict', (domain) => `系统的${domain}不接受这些内容，请检查后重试。`],
  unverified: [
    'outcome_unknown',
    (domain) => `无法确认${domain}是否已经改动，请先重新读取，不要直接重试。`
  ]
};
const refuse = (reason: SystemRecordRefusal, domain: SystemRecordDomain) => {
  const [code, message] = refusals[reason];
  return new KernelRefusal(code, message(domains[domain]));
};

/** The `systemRecords` capability of a device. The operating system is the only store. */
export class KernelSystemRecords implements KernelPort<'systemRecords'> {
  private target: KernelSystemRecordsTarget = {
    actions: [],
    run: async () => ({ status: 'refused', reason: 'unavailable' })
  };
  connect(target: KernelSystemRecordsTarget): void {
    this.target = target;
  }
  offers(action: SystemRecordAction): boolean {
    return this.target.actions.includes(action);
  }

  open(): SystemRecords {
    const access: SystemRecords['access'] = async (call, domain, { ask = false } = {}) => {
      call.signal.throwIfAborted();
      const request = { kind: ask ? 'request' : 'access', domain } as const;
      const reply = parseSystemRecordsReply(request, await this.target.run(request));
      call.signal.throwIfAborted();
      return reply.status === 'access' ? reply.access : 'unavailable';
    };
    return {
      access,
      run: async (call, action, input) => {
        const domain = systemRecordDomain(action);
        if (!this.offers(action)) throw refuse('unavailable', domain);
        const request = parseSystemRecordsRequest({
          kind: 'run',
          action,
          input
        } satisfies SystemRecordsRequest);
        call.signal.throwIfAborted();
        const reply = await this.target
          .run(request)
          .then((value) => parseSystemRecordsReply(request, value))
          .catch(() => {
            throw refuse(isSystemRecordWrite(action) ? 'unverified' : 'unavailable', domain);
          });
        if (reply.status === 'refused') throw refuse(reply.reason, domain);
        return (
          reply.status === 'records'
            ? { records: reply.records, ...(reply.cursor ? { cursor: reply.cursor } : {}) }
            : reply.status === 'written'
              ? reply.record
              : undefined
        ) as never;
      }
    };
  }
}
