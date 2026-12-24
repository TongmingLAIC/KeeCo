import { Button } from './Controls';
import './FeatureAction.css';

export function FeatureAction({
  image,
  eyebrow,
  title,
  description,
  pressed,
  onClick
}: {
  image: string;
  eyebrow: string;
  title: string;
  description: string;
  pressed: boolean;
  onClick(): void;
}) {
  return (
    <Button type="text" className="keeco-feature-action" aria-pressed={pressed} onClick={onClick}>
      <img alt="" src={image} />
      <span>{eyebrow}</span>
      <strong>{title}</strong>
      <span>{description}</span>
    </Button>
  );
}
