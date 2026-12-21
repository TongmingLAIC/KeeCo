import { House } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { IconButton } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';

export function MobileReturnHome() {
  const layout = useSharedSessionLayout();
  const navigate = useNavigate();
  return (
    <IconButton
      htmlType="button"
      label={interfaceCopy('返回首页')}
      icon={<House size={21} strokeWidth={1.8} aria-hidden />}
      onClick={() => {
        if (layout?.beforeNavigate?.() !== false)
          navigate(layout?.recentHistory?.home?.href ?? '/', { replace: true });
      }}
    />
  );
}
