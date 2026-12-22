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
  const units: ReadonlyArray<readonly [number, string, number]> = [
    [1, 'B', 0],
    [1024, 'KB', 1],
    [1024 * 1024, 'MB', 1],
    [1024 ** 3, 'GB', 1]
  ];
  let index = 0;
  for (let cursor = 0; cursor < units.length; cursor += 1) {
    if (bytes >= units[cursor]![0]) index = cursor;
  }
  while (index < units.length - 1) {
    const [size, label, digits] = units[index]!;
    const text = digits === 0 ? String(bytes) : (bytes / size).toFixed(digits);
    if (Number(text) * size < units[index + 1]![0]) return `${text} ${label}`;
    index += 1;
  }
  const [size, label, digits] = units[index]!;
  return `${(bytes / size).toFixed(digits)} ${label}`;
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
