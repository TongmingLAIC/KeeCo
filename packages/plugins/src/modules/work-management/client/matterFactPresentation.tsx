import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { ChevronRight } from 'lucide-react';
import type { MatterFactView } from '@keeco/shared/api';
import './matterFactPresentation.css';

const validityLabels: Record<MatterFactView['validity'], string> = {
  effective: '已确认',
  pending_verification: '待核验',
  candidate: '待确认',
  superseded: '已被替代',
  revoked: '已撤销',
  expired: '已过期'
};

export function MatterFactStatus({ validity }: { validity: string }) {
  return (
    <span className="matter-fact-validity" data-validity={validity}>
      {Object.hasOwn(validityLabels, validity)
        ? validityLabels[validity as MatterFactView['validity']]
        : '状态待核对'}
    </span>
  );
}

export function MatterFactDetails({
  sourceRef,
  recordedAt,
  occurredAt,
  recordedBy,
  recordKey
}: {
  sourceRef: string;
  recordedAt: string;
  occurredAt?: string;
  recordedBy?: string;
  recordKey?: string;
}) {
  return (
    <Disclosure className="matter-fact-details">
      <Disclosure.Summary>
        <ChevronRight size={12} aria-hidden />
        来源与时间
      </Disclosure.Summary>
      <dl>
        <div>
          <dt>来源</dt>
          <dd>{sourceRef || '未记录'}</dd>
        </div>
        <div>
          <dt>记录时间</dt>
          <dd>
            <time dateTime={recordedAt}>
              {new Date(recordedAt).toLocaleString(interfaceLocale(), {
                year: 'numeric',
                month: 'numeric',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
              })}
            </time>
          </dd>
        </div>
        {recordedBy ? (
          <div>
            <dt>记录人</dt>
            <dd>{recordedBy}</dd>
          </div>
        ) : null}
        {occurredAt ? (
          <div>
            <dt>发生时间</dt>
            <dd>
              <time dateTime={occurredAt}>
                {new Date(occurredAt).toLocaleString(interfaceLocale(), {
                  year: 'numeric',
                  month: 'numeric',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit'
                })}
              </time>
            </dd>
          </div>
        ) : null}
        {recordKey ? (
          <div>
            <dt>字段</dt>
            <dd>{recordKey}</dd>
          </div>
        ) : null}
      </dl>
    </Disclosure>
  );
}
