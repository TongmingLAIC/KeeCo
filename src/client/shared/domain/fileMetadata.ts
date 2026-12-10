import { interfaceCopy } from '../interfaceCopy';
import { interfaceLocale } from '../interfaceLocale';

export type FileOrder = 'modified' | 'name' | 'size';

type FileMetadata = {
  name: string;
  modifiedAt?: string | undefined;
  sizeBytes?: number | undefined;
};

function modificationTime(value: string | undefined) {
  const timestamp = Date.parse(value ?? '');
  return Number.isNaN(timestamp) ? Number.MIN_SAFE_INTEGER : timestamp;
}

export function compareFileOrder(
  order: FileOrder
): (left: FileMetadata, right: FileMetadata) => number {
  if (order === 'name') {
    const names = new Intl.Collator(interfaceLocale(), { numeric: true });
    return (left, right) => names.compare(left.name, right.name);
  }
  if (order === 'size') return (left, right) => (right.sizeBytes ?? -1) - (left.sizeBytes ?? -1);
  return (left, right) => modificationTime(right.modifiedAt) - modificationTime(left.modifiedAt);
}

export function formatFileSize(bytes: number) {
  return bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatMaterialTime(iso: string) {
  const date = new Date(iso);
  const now = new Date();
  const time = date.toLocaleTimeString(interfaceLocale(), {
    hour: '2-digit',
    minute: '2-digit'
  });
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86400000);
  if (days === 0) return `${interfaceCopy('今天')} ${time}`;
  if (days === 1) return `${interfaceCopy('昨天')} ${time}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  return sameYear
    ? date.toLocaleDateString(interfaceLocale(), { month: 'long', day: 'numeric' })
    : date.toLocaleDateString(interfaceLocale(), {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      });
}
