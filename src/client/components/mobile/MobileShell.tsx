import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject
} from 'react';
import { createPortal } from 'react-dom';
import { MobileTopBar, type MobileBack, type MobileNavigationControl } from './MobileTopBar';

type SlotKind = 'title' | 'actions' | 'actionBar';
type ClaimKind = SlotKind | 'back';
type Claim = {
  id: string;
  kind: ClaimKind;
  depth: number;
  label?: string | undefined;
  back?: RefObject<(() => void) | undefined>;
};

type MobileShellValue = {
  navigation: MobileNavigationControl | undefined;
  slots: Record<SlotKind, HTMLElement | null>;
  setSlot: Record<SlotKind, (element: HTMLElement | null) => void>;
  owners: Partial<Record<ClaimKind, Claim>>;
  claim: (claim: Claim) => () => void;
};

const MobileShellContext = createContext<MobileShellValue | undefined>(undefined);
const ChromeDepth = createContext(0);

/** The deepest mounted level owns a slot; among siblings the latest one does. */
function ownersOf(claims: Claim[]) {
  const owners: Partial<Record<ClaimKind, Claim>> = {};
  for (const claim of claims) {
    const current = owners[claim.kind];
    if (!current || claim.depth >= current.depth) owners[claim.kind] = claim;
  }
  return owners;
}

/**
 * Owns the one top bar and bottom action area of a mobile application shell.
 * Pages declare their title, back target and actions; the shell places them.
 */
export function MobileShellProvider({
  navigation,
  children
}: {
  navigation?: MobileNavigationControl | undefined;
  children: ReactNode;
}) {
  const [claims, setClaims] = useState<Claim[]>([]);
  const [title, setTitle] = useState<HTMLElement | null>(null);
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const [actionBar, setActionBar] = useState<HTMLElement | null>(null);
  const claim = useCallback((entry: Claim) => {
    setClaims((current) => [...current, entry]);
    return () => setClaims((current) => current.filter((item) => item !== entry));
  }, []);
  const open = navigation?.open;
  const onToggle = navigation?.onToggle;
  const controls = navigation?.controls;
  const value = useMemo<MobileShellValue>(
    () => ({
      navigation: onToggle ? { open: Boolean(open), onToggle, controls } : undefined,
      slots: { title, actions, actionBar },
      setSlot: { title: setTitle, actions: setActions, actionBar: setActionBar },
      owners: ownersOf(claims),
      claim
    }),
    [open, onToggle, controls, title, actions, actionBar, claims, claim]
  );
  return <MobileShellContext.Provider value={value}>{children}</MobileShellContext.Provider>;
}

/** A nested page level; its declarations take precedence over the enclosing level. */
export function MobileChromeScope({ children }: { children: ReactNode }) {
  const depth = useContext(ChromeDepth);
  return <ChromeDepth.Provider value={depth + 1}>{children}</ChromeDepth.Provider>;
}

function useClaim(kind: ClaimKind, present: boolean, extra?: Pick<Claim, 'label' | 'back'>) {
  const shell = useContext(MobileShellContext);
  const depth = useContext(ChromeDepth);
  const id = useId();
  const claim = shell?.claim;
  const label = extra?.label;
  const back = extra?.back;
  useLayoutEffect(() => {
    if (!claim || !present) return;
    return claim({ id, kind, depth, label, ...(back ? { back } : {}) });
  }, [claim, present, id, kind, depth, label, back]);
  return { shell, owned: present && shell?.owners[kind]?.id === id };
}

/**
 * `undefined` without a mounted mobile shell (render in place), the shell's
 * slot element while this declaration owns it, `null` while another level does.
 */
export function useMobileShellSlot(kind: SlotKind, present: boolean) {
  const { shell, owned } = useClaim(kind, present);
  const slot = shell?.slots[kind];
  if (!slot) return undefined;
  return owned ? slot : null;
}

/** Whether a mobile shell with a bottom action area is mounted around this component. */
export function useMobileShellActionArea() {
  return Boolean(useContext(MobileShellContext)?.slots.actionBar);
}

export type MobilePageChrome = {
  title?: ReactNode;
  back?: MobileBack | undefined;
  actions?: ReactNode;
};

/**
 * Declares a page level to the mobile shell. When `hoisted`, the shell's top bar
 * shows the declared parts and the caller renders `chrome` instead of them.
 */
export function useMobilePageChrome({ title, back, actions }: MobilePageChrome, enabled = true) {
  const shell = useContext(MobileShellContext);
  const hoisted = enabled && Boolean(shell?.slots.title);
  const hasTitle = hoisted && title != null && title !== false && title !== '';
  const titleSlot = useMobileShellSlot('title', hasTitle);
  const actionsSlot = useMobileShellSlot('actions', hoisted && Boolean(actions));
  const onBack = useRef(back?.onBack);
  useLayoutEffect(() => {
    onBack.current = back?.onBack;
  });
  useClaim('back', hoisted && Boolean(back), { label: back?.label, back: onBack });
  return {
    hoisted,
    chrome: hoisted ? (
      <>
        {titleSlot && createPortal(title, titleSlot)}
        {actionsSlot && createPortal(actions, actionsSlot)}
      </>
    ) : null
  };
}

/** The shell's top bar. `title`, `back` and `actions` apply while no page declares its own. */
export function MobileShellTopBar({
  title,
  back,
  actions,
  className
}: {
  title: ReactNode;
  back?: MobileBack | undefined;
  actions?: ReactNode;
  className?: string | undefined;
}) {
  const shell = useContext(MobileShellContext);
  if (!shell) throw new Error('MobileShellTopBar requires MobileShellProvider');
  const declared = shell.owners.back;
  return (
    <MobileTopBar
      className={className}
      navigation={shell.navigation}
      back={declared ? { onBack: () => declared.back?.current?.(), label: declared.label } : back}
      title={
        <>
          <span className="keeco-mobile-slot" ref={shell.setSlot.title} />
          {!shell.owners.title && title}
        </>
      }
      actions={
        <>
          <span className="keeco-mobile-slot" ref={shell.setSlot.actions} />
          {!shell.owners.actions && actions}
        </>
      }
    />
  );
}

/** The shell's bottom action area; empty until a page renders a MobileActionBar. */
export function MobileShellActionBar() {
  const shell = useContext(MobileShellContext);
  if (!shell) throw new Error('MobileShellActionBar requires MobileShellProvider');
  return <div className="keeco-mobile-shell-action-bar" ref={shell.setSlot.actionBar} />;
}
