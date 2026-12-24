import { House } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { IconButton } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useContext } from 'react';
import { HomeNavigation } from '@keeco/shared/pluginUI/workspaceChrome';

export function MobileReturnHome() {
  useInterfaceLanguage();
  const { beforeNavigate, href } = useContext(HomeNavigation);
  const navigate = useNavigate();
  return (
    <IconButton
      htmlType="button"
      label={interfaceCopy('返回首页')}
      icon={<House size={21} strokeWidth={1.8} aria-hidden />}
      onClick={() => {
        if (beforeNavigate?.() !== false) navigate(href ?? '/', { replace: true });
      }}
    />
  );
}
