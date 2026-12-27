import { Component, type ReactNode } from "react";

import type { Kept } from "../kept/kept.ts";
import { useSameValue } from "./sameValue.ts";
import { SessionContext, useSession } from "./session.ts";

/**
 * A part of the page that may be drawn from what this browser kept (`kept/kept.ts`). While `when` holds, what it shows
 * is only looked at: its controls that send are disabled, and nothing seen in it counts as read. Each part goes by its
 * own lists, so one that is slow or fails holds up nothing else. The tree stays the same when the server's answer
 * comes: focus, scrolling and what is being typed are kept.
 */
export function KeptPart({ when, children }: { readonly when: boolean; readonly children: ReactNode }) {
  const session = useSession();
  // The page may send before this part may: nothing here changes then, so none of it is drawn again.
  const value = useSameValue(when ? { ...session, canSend: false, fromKept: true } : session);
  return <SessionContext value={value}>{children}</SessionContext>;
}

interface KeptBoundaryProps {
  readonly kept: Kept | undefined;
  onBroken(): void;
  readonly children: ReactNode;
}

/**
 * What was kept can be something this page cannot draw. The page then starts once more without it (`onBroken`), and the
 * drafts stay. An error with nothing kept on the page is not this one's: it goes on as before.
 */
export class KeptBoundary extends Component<KeptBoundaryProps, { readonly error?: { readonly thrown: unknown } }> {
  override state: { readonly error?: { readonly thrown: unknown } } = {};

  static getDerivedStateFromError(thrown: unknown) {
    return { error: { thrown } };
  }

  override componentDidCatch(): void {
    if (this.props.kept?.drawing === true) this.props.onBroken();
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === undefined) return this.props.children;
    if (this.props.kept?.drawing !== true) throw error.thrown;
    return null;
  }
}
