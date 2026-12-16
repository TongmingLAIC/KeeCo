import mark from '@keeco/shared/assets/mobile/keeCo.png';
import './MobileWordmark.css';

export function MobileWordmark() {
  return (
    <span className="keeco-mobile-wordmark">
      <img src={mark} alt="" />
      <span>KeeCo</span>
    </span>
  );
}
