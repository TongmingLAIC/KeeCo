import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './MobileProjectProgress.css';

export function MobileProjectProgress({ sessionCount }: { sessionCount: number }) {
  return (
    <small className="mobile-project-progress">
      {interfaceCopy('{{count}} 个会话', { count: sessionCount })}
    </small>
  );
}
