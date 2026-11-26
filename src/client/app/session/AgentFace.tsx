import { Check } from 'lucide-react';
import type { CSSProperties } from 'react';
import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { NameAvatar } from '@keeco/components/basic';
import { activityState } from './sessionStatusModel';
import type { MemberActivityRow } from './CollaborationActivity';
import './AgentFace.css';

/** Theme roles that no state badge uses: green and red stay reserved for results. */
const FACE_TINTS = [
  '--keeco-color-primary',
  '--keeco-color-info',
  '--keeco-color-warning',
  '--keeco-color-model',
  '--keeco-color-runtime'
] as const;

function faceTint(name: string) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 360;
  const role = FACE_TINTS[hash % FACE_TINTS.length];
  return [`var(${role}-soft)`, `var(${role}-on-soft)`] as const;
}

/** The first character: agent names often share a role suffix (核算员, 库存员). */
function glyphOf(name: string): string {
  const chars = Array.from(name.trim());
  return (chars.find((char) => /[\u4e00-\u9fff]/.test(char)) ?? chars[0] ?? '员').toUpperCase();
}

/** A collaborating member as a face: its initial on its tint, its state in a corner badge. */
export function AgentFace({
  name,
  status,
  size = 20
}: {
  name: string;
  status: string;
  size?: number;
}) {
  useInterfaceLanguage();
  const [background, color] = faceTint(name);
  return (
    <span
      className="sess-agent-face"
      data-state={activityState(status)}
      style={{ '--sess-agent-face-size': `${size}px` } as CSSProperties}
    >
      <NameAvatar
        aria-hidden
        fullText={glyphOf(name)}
        color={color}
        backgroundColor={background}
        size={size}
      />
      <span className="sess-agent-face-badge" aria-hidden>
        {activityState(status) === 'completed' ? <Check size={9} strokeWidth={4} /> : null}
      </span>
    </span>
  );
}

/** Up to three faces, the working ones in front; the capsule's icon. */
export function AgentFaceStack({
  rows,
  size = 16
}: {
  rows: readonly MemberActivityRow[];
  size?: number;
}) {
  useInterfaceLanguage();
  return (
    <span className="sess-agent-faces" aria-hidden>
      {rows.map((row) => (
        <AgentFace key={row.key} name={row.name} status={row.status} size={size} />
      ))}
    </span>
  );
}
