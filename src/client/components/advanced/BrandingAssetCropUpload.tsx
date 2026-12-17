import { Upload } from '@keeco/components/basic';
import type { UploadProps } from '@keeco/components/basic';
import ImgCrop from 'antd-img-crop';
import { overlayButtonProps, overlayClass, overlayWidth } from '../basic/Overlays';
import { useRef, useState, type ComponentRef, type ReactElement } from 'react';
import type { BrandingAssetSlot } from '@keeco/shared/branding';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './BrandingAssetCropUpload.css';

export interface BrandingCropLabels {
  title: string;
  ok: string;
  cancel: string;
  reset: string;
}

export interface BrandingAssetCropUploadProps {
  slot: BrandingAssetSlot;
  accept: string;
  labels: BrandingCropLabels;
  children: ReactElement;
  disabled?: boolean;
  beforeUpload: NonNullable<UploadProps['beforeUpload']>;
}

/** Basic crop presets aligned with how each slot is rendered in the product. */
interface SlotCropConfig {
  /** Default crop box width / height. */
  aspect: number;
  /** Allow fine-tuning for horizontal logos. */
  aspectSlider: boolean;
  minAspect?: number;
  maxAspect?: number;
  cropShape: 'rect' | 'round';
}

function cropConfigForSlot(slot: BrandingAssetSlot): SlotCropConfig {
  switch (slot) {
    case 'favicon':
      // Browser tab icon — always square.
      return { aspect: 1, aspectSlider: false, cropShape: 'rect' };
    case 'logo_mark':
      // Collapsed nav / touch icon — always square.
      return { aspect: 1, aspectSlider: false, cropShape: 'rect' };
    case 'login_background':
      // Sign-in full-bleed backdrop — widescreen.
      return { aspect: 16 / 9, aspectSlider: false, cropShape: 'rect' };
    case 'logo':
    case 'logo_dark':
      // Expanded nav wordmark — wide by default, slight ratio tweak allowed.
      return {
        aspect: 4,
        aspectSlider: true,
        minAspect: 2,
        maxAspect: 6,
        cropShape: 'rect'
      };
  }
}

function shouldSkipCrop(file: File): boolean {
  const type = file.type.toLowerCase();
  const name = file.name.toLowerCase();
  // ICO cannot be edited reliably in canvas; upload as-is.
  return (
    type.includes('icon') ||
    type === 'image/x-icon' ||
    type === 'image/vnd.microsoft.icon' ||
    name.endsWith('.ico')
  );
}

export function BrandingAssetCropUpload({
  slot,
  accept,
  labels,
  children,
  disabled = false,
  beforeUpload
}: BrandingAssetCropUploadProps) {
  const crop = cropConfigForSlot(slot);
  const cropper = useRef<ComponentRef<typeof ImgCrop>>(null);
  const [sourceName, setSourceName] = useState('');
  const [zoom, setZoom] = useState(1);
  const [aspect, setAspect] = useState(crop.aspect);

  return (
    <ImgCrop
      ref={cropper}
      aspect={crop.aspect}
      aspectSlider={crop.aspectSlider}
      minAspect={crop.minAspect}
      maxAspect={crop.maxAspect}
      cropShape={crop.cropShape}
      cropperProps={{
        cropperProps: { 'aria-label': labels.title },
        mediaProps: { alt: sourceName },
        zoomSpeed: 1,
        restrictPosition: true,
        style: {
          containerStyle: {
            height: crop.aspectSlider ? 'min(28vh, 14rem)' : '40vh',
            background:
              slot === 'logo_dark'
                ? 'var(--keeco-color-media-backdrop)'
                : 'var(--keeco-color-bg-fill)',
            borderRadius: 'var(--keeco-radius-lg)'
          }
        },
        onCropAreaChange: () => {
          if (!cropper.current) return;
          setZoom(cropper.current.props.zoom);
          setAspect(cropper.current.props.aspect);
        }
      }}
      rotationSlider
      showReset
      showGrid
      quality={0.92}
      fillColor="transparent"
      modalTitle={labels.title}
      modalOk={labels.ok}
      modalCancel={labels.cancel}
      resetText={labels.reset}
      modalWidth={overlayWidth('prompt')}
      modalClassName={overlayClass('modal')}
      modalProps={{
        centered: true,
        footer: (actions) => (
          <>
            <div className="branding-crop-summary">
              <span>
                {interfaceCopy('源文件')} · {sourceName}
              </span>
              <span>
                {interfaceCopy('裁剪比例')} · {Number(aspect.toFixed(2))} ∶ 1
              </span>
              <span>
                {interfaceCopy('缩放')} · {Math.round(zoom * 100)}%
              </span>
            </div>
            {actions}
          </>
        ),
        okButtonProps: overlayButtonProps(undefined, true),
        cancelButtonProps: overlayButtonProps()
      }}
      beforeCrop={(file) => {
        if (shouldSkipCrop(file)) return false;
        setSourceName(file.name);
        setZoom(1);
        setAspect(crop.aspect);
        return true;
      }}
    >
      <Upload
        accept={accept}
        showUploadList={false}
        beforeUpload={beforeUpload}
        disabled={disabled}
      >
        {children}
      </Upload>
    </ImgCrop>
  );
}
