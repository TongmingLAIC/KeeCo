import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

/** Display only the host's transcript-bound code; never derive it in the UI. */
export function ConnectionVerification({
  code,
  comparison
}: {
  code?: string;
  comparison?: boolean;
}) {
  if (code && comparison) {
    return (
      <div className="peer-pairing-comparison">
        <p role="status">{interfaceCopy('请核对两台设备上的数字')}</p>
        <strong className="peer-pairing-digits" dir="ltr">
          {code}
        </strong>
        <p>{interfaceCopy('数字一致且认识此设备时再确认。')}</p>
      </div>
    );
  }
  return (
    <StatusNotice as="p" tone={code ? 'info' : 'warning'}>
      {code ? (
        <>
          {interfaceCopy('核对数字')}：<strong>{code}</strong>
        </>
      ) : (
        interfaceCopy('核对数字暂不可用，请更新两台设备上的 KeeCo 后重新配对。')
      )}
    </StatusNotice>
  );
}
