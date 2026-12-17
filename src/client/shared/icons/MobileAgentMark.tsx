import robot from '../assets/mobile/robot.png';
import { ResourceIconImage } from './ResourceIconImage';

export function MobileAgentMark({ src, size = 46 }: { src?: string | undefined; size?: number }) {
  return (
    <ResourceIconImage src={src} size={size}>
      <span
        aria-hidden
        className="mobile-agent-mark"
        style={{
          display: 'inline-block',
          width: size,
          height: size,
          background: 'url(' + robot + ') left center / 300% no-repeat'
        }}
      />
    </ResourceIconImage>
  );
}
