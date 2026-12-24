import { StatusNotice } from './StatusNotice';
import { QRCode as AntQRCode, type QRCodeProps as AntQRCodeProps } from 'antd';
import { useState } from 'react';
import { logoMarkUrl } from '@keeco/shared/productBrand';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Button } from './Controls';
import { copyTextToClipboard } from './copyText';
import './QRCode.css';

export type QRCodeProps = Pick<
  AntQRCodeProps,
  'size' | 'className' | 'status' | 'onRefresh' | 'statusRender'
> & { value: string };

/** All product QR codes use the same mark, quiet zone and scan-safe palette. */
export function QRCode({ value, size = 256, className, ...props }: QRCodeProps) {
  const bytes = new TextEncoder().encode(value).length;
  const [copyNotice, setCopyNotice] = useState('');
  // Byte-mode capacity at level M. Never remove the mark or truncate the payload to fit.
  if (bytes > 2331) {
    return (
      <div className="keeco-qr-fallback">
        <StatusNotice as="p" tone="warning" role="status">
          {interfaceCopy('内容过长，无法生成二维码，请复制后粘贴。')}
        </StatusNotice>
        <Button
          type="text"
          onClick={async () =>
            setCopyNotice((await copyTextToClipboard(value)) ? '已复制' : '复制失败，请重试')
          }
        >
          {interfaceCopy('复制')}
        </Button>
        {copyNotice && (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy(copyNotice)}
          </StatusNotice>
        )}
      </div>
    );
  }
  return (
    <AntQRCode
      {...props}
      value={value}
      className={['keeco-qr', className].filter(Boolean).join(' ')}
      size={size}
      type="svg"
      errorLevel={bytes <= 64 ? 'H' : 'M'}
      icon={logoMarkUrl}
      iconSize={Math.round(size * 0.14)}
      marginSize={4}
      color="var(--keeco-color-qr-ink)"
      bgColor="var(--keeco-color-qr-paper)"
      bordered={false}
      style={{ maxWidth: '100%', height: 'auto', padding: 0, border: 0, borderRadius: 0 }}
    />
  );
}
