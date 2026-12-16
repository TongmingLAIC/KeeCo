import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { LockKeyhole, PenLine } from 'lucide-react';
import './FolderAccessBadge.css';

export function FolderAccessBadge({ access }: { access: 'read' | 'write' }) {
  const writable = access === 'write';
  const Icon = writable ? PenLine : LockKeyhole;
  return (
    <span className="sess-folder-access" data-access={access}>
      <Icon size={13} aria-hidden />
      {writable ? interfaceCopy('可读写') : interfaceCopy('只读')}
    </span>
  );
}
