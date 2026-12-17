import { useEffect, useState } from 'react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useNativeOverlayBackClaim } from '@keeco/shared/hooks/useNativeBackIntent';
import { DialogSurface } from './DialogSurface';

const durationSeconds = 5;

export function StartupPoster({
  poster,
  onOpen,
  onDismiss
}: {
  poster: { name: string; url: string; image: string; portrait: boolean };
  onOpen?: ((url: string) => void) | undefined;
  onDismiss: () => void;
}) {
  useInterfaceLanguage();
  const [seconds, setSeconds] = useState(durationSeconds);
  useNativeOverlayBackClaim(true, onDismiss);
  useEffect(() => {
    const deadline = performance.now() + durationSeconds * 1000;
    let timer: number;
    const tick = () => {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return onDismiss();
      setSeconds(Math.ceil(remaining / 1000));
      timer = window.setTimeout(tick, Math.min(1000, remaining));
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onDismiss();
    };
    tick();
    window.addEventListener('keydown', escape);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', escape);
    };
  }, [onDismiss]);

  return (
    <DialogSurface
      aria-modal={true}
      aria-label={interfaceCopy('广告')}
      className="keeco-promo"
      data-portrait={poster.portrait || undefined}
    >
      <div className="keeco-promo-sheet">
        <img src={poster.image} alt={`灵玑 OS · 灵玑${poster.name}`} onError={onDismiss} />
        <span className="keeco-promo-tag">{interfaceCopy('广告')}</span>
        <a
          className="keeco-promo-more"
          href={poster.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => {
            if (!onOpen) return;
            event.preventDefault();
            onOpen(poster.url);
          }}
        >
          {interfaceCopy('了解更多')}
        </a>
      </div>
      <button
        type="button"
        className="keeco-promo-skip"
        aria-label={interfaceCopy('跳过广告')}
        onClick={onDismiss}
      >
        {interfaceCopy('跳过')}
        <span aria-hidden="true">{seconds} s</span>
      </button>
    </DialogSurface>
  );
}
