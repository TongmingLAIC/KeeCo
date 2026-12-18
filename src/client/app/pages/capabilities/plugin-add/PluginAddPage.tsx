import { useEffect, useRef, type ReactNode } from 'react';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { IconButton } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import back from './back.svg';
import './PluginAdd.css';

export function PluginAddPage({
  title,
  busy,
  onBack,
  children
}: {
  title: string;
  busy: boolean;
  onBack(): void;
  children: ReactNode;
}) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    button.current?.focus();
  }, []);
  return (
    <section className="plugin-add-page" aria-label={title}>
      <PageHeader
        title={title}
        leading={
          <IconButton
            ref={button}
            label={copy('返回插件目录')}
            icon={<img src={back} alt="" />}
            disabled={busy}
            onClick={onBack}
          />
        }
      />
      <div className="plugin-add-content">{children}</div>
    </section>
  );
}
