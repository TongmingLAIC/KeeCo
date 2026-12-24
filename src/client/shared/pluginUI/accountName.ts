import { interfaceCopy } from '../interfaceCopy';
export function serviceAccountName(label: string, _connector: string) {
  const value = label.trim();
  return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(value) ? value : interfaceCopy('我的账号');
}
