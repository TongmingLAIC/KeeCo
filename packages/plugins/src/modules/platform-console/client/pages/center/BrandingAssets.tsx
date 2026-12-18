import { App, Button, Modal, StatusNotice } from '@keeco/components/basic';
import { BrandingAssetCropUpload } from '@keeco/components/advanced/BrandingAssetCropUpload';
import {
  useManagedBrandingAsset,
  type BrandingAssetSlot,
  type BrandingProfile
} from '@keeco/shared/branding';
import type { LoginHost } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Palette } from 'lucide-react';
import { useState } from 'react';
import { LoginHostConfirm } from './LoginHostConfirm';
import { useTranslation } from 'react-i18next';

type ImageScope = { host: LoginHost; profile: BrandingProfile };

interface AssetDefinition {
  slot: BrandingAssetSlot;
  title: string;
  accept: string;
  maxBytes: number;
  darkPreview?: boolean;
}

export function BrandingAssets({
  host,
  profile,
  busySlot,
  disabled,
  onUpload,
  onReset
}: ImageScope & {
  busySlot: BrandingAssetSlot | null;
  disabled: boolean;
  onUpload: (slot: BrandingAssetSlot, file: File) => void;
  onReset: (slot: BrandingAssetSlot) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const image = { accept: 'image/png,image/jpeg,image/webp', maxBytes: 2 << 20 };
  const definitions: AssetDefinition[] = [
    { ...image, slot: 'logo', title: t('brandingPage.assetLogoTitle') },
    { ...image, slot: 'logo_dark', title: t('brandingPage.assetLogoDarkTitle'), darkPreview: true },
    { ...image, slot: 'logo_mark', title: t('brandingPage.assetMarkTitle') },
    {
      slot: 'favicon',
      title: t('brandingPage.assetFaviconTitle'),
      accept: 'image/png,image/x-icon,image/vnd.microsoft.icon',
      maxBytes: 512 << 10
    }
  ];
  return (
    <>
      <dl className="platform-fields">
        {definitions.map((definition) => (
          <BrandAssetRow
            key={definition.slot}
            definition={definition}
            host={host}
            profile={profile}
            disabled={disabled}
            loading={busySlot === definition.slot}
            onUpload={(file) => {
              if (file.size > definition.maxBytes) message.error(t('brandingPage.uploadTooLarge'));
              else onUpload(definition.slot, file);
            }}
            onReset={() => onReset(definition.slot)}
          />
        ))}
        <div>
          <dt>{interfaceCopy('上传格式')}</dt>
          <dd>PNG · JPEG · WebP</dd>
        </div>
      </dl>
      <StatusNotice tone="info">
        {t('brandingPage.assetScope', { hostname: host.hostname })}
      </StatusNotice>
    </>
  );
}

function BrandAssetRow({
  host,
  profile,
  definition,
  loading,
  disabled,
  onUpload,
  onReset
}: ImageScope & {
  definition: AssetDefinition;
  loading: boolean;
  disabled: boolean;
  onUpload: (file: File) => void;
  onReset: () => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState(false);
  const [reset, setReset] = useState(false);
  const [dimensions, setDimensions] = useState('');
  const { slot, title } = definition;
  const metadata = profile.assets[slot];
  const { src, error, retry } = useManagedBrandingAsset(host.id, slot, metadata);
  return (
    <div>
      <dt>{title}</dt>
      <dd className="branding-asset-actions">
        {error ? (
          <Button type="link" onClick={retry}>
            {t('brandingPage.retryImage')}
          </Button>
        ) : (
          <Button
            type="link"
            inline
            disabled={!src || disabled}
            onClick={() => {
              setDimensions('');
              setPreview(true);
            }}
          >
            {interfaceCopy('预览图片')}
          </Button>
        )}
        <BrandingAssetCropUpload
          slot={slot}
          accept={definition.accept}
          labels={{
            title: t('brandingPage.cropTitle', { title }),
            ok: interfaceCopy('确认上传'),
            cancel: t('brandingPage.cancel'),
            reset: t('brandingPage.cropReset')
          }}
          disabled={disabled}
          beforeUpload={(file) => {
            onUpload(file as File);
            return false;
          }}
        >
          <Button type="link" inline loading={loading} disabled={disabled}>
            {t(metadata ? 'brandingPage.replace' : 'brandingPage.assetHoverUpload')}
          </Button>
        </BrandingAssetCropUpload>
        {metadata && (
          <Button type="link" inline disabled={disabled} onClick={() => setReset(true)}>
            {t('brandingPage.resetImage')}
          </Button>
        )}
        <Modal
          open={preview}
          destroyOnHidden
          overlaySize="prompt"
          title={
            <div className="platform-detail-heading">
              <Palette size={20} aria-hidden />
              <strong>{t('brandingPage.previewAlt', { title })}</strong>
            </div>
          }
          cancelButtonProps={{ color: 'primary', variant: 'filled' }}
          okText={interfaceCopy('关闭预览')}
          onOk={() => setPreview(false)}
          onCancel={() => setPreview(false)}
        >
          <p>
            {host.displayName} · {host.hostname}
          </p>
          <div className={`branding-asset-thumb${definition.darkPreview ? ' is-dark' : ''}`}>
            {src && (
              <img
                alt={title}
                src={src}
                onLoad={({ currentTarget }) =>
                  setDimensions(`${currentTarget.naturalWidth} × ${currentTarget.naturalHeight} px`)
                }
              />
            )}
          </div>
          <dl className="platform-fields branding-asset-meta">
            <div>
              <dt>{interfaceCopy('图片类型')}</dt>
              <dd>{metadata?.contentType ?? t('brandingPage.defaultAsset')}</dd>
            </div>
            <div>
              <dt>{interfaceCopy('图片尺寸')}</dt>
              <dd>{dimensions}</dd>
            </div>
            {metadata && (
              <div>
                <dt>{interfaceCopy('文件大小')}</dt>
                <dd>{Math.ceil(metadata.byteSize / 1024)} KB</dd>
              </div>
            )}
          </dl>
        </Modal>
        <LoginHostConfirm
          open={reset}
          title={interfaceCopy('恢复默认{{v0}}？', { v0: title })}
          okText={t('brandingPage.resetImage')}
          confirmLoading={loading}
          onOk={async () => {
            if (await onReset()) setReset(false);
          }}
          onCancel={() => setReset(false)}
        >
          <p>{interfaceCopy('替换后立即生效。若要恢复当前图片，需要重新上传。')}</p>
          <dl className="platform-fields branding-confirm-meta">
            <div>
              <dt>{t('loginHostsPage.listTitle')}</dt>
              <dd>{host.hostname}</dd>
            </div>
            <div>
              <dt>{interfaceCopy('替换内容')}</dt>
              <dd>{title}</dd>
            </div>
          </dl>
        </LoginHostConfirm>
      </dd>
    </div>
  );
}
