import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Globe } from 'lucide-react';
export function sessionResourceGuide(open: (kind: 'browser' | 'computer') => void) {
  return {
    resourceAction: { label: interfaceCopy('浏览器'), icon: Globe, onClick: () => open('browser') },
    resourceMenu: [
      { key: 'computer', label: interfaceCopy('电脑操作'), onClick: () => open('computer') }
    ]
  };
}
