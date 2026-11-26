import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
export function CollaborationSignature({ className = '' }: { className?: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <span
      className={`collaboration-brand-signature ${className}`}
      role="img"
      aria-label={interfaceCopy('一起，共赴山海')}
    />
  );
}
