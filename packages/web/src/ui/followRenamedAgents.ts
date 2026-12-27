import { useEffect } from "react";

import { renamedDmHash, renamedDmTarget } from "../agents/renamedRoute.ts";
import { answered } from "../kept/kept.ts";
import type { DraftStore } from "../messages/drafts.ts";
import { navigateHash, streamOf } from "../routes.ts";
import { useActors } from "./session.ts";

/**
 * An agent was renamed (T-752): as for a renamed channel (Workspace.tsx), what is kept under its old handle moves to
 * the new one, and so does the page showing `shown`, unless both hold a draft (neither is written over; the old
 * address still works).
 */
export function useFollowRenamedAgents(drafts: DraftStore, shown: string | undefined): void {
  const actors = answered(useActors())?.actors;
  useEffect(() => {
    if (actors === undefined) return;
    for (const target of drafts.targets()) {
      const renamed = renamedDmTarget(target, actors);
      if (renamed !== undefined) drafts.adopt(target, renamed);
    }
    const hash = renamedDmHash(location.hash, actors);
    if (shown === undefined || hash === undefined) return;
    const renamed = renamedDmTarget(shown, actors);
    const stream = renamedDmTarget(streamOf(shown), actors);
    const clear = (renamed === undefined || drafts.adopt(shown, renamed)) && (stream === undefined || drafts.adopt(streamOf(shown), stream));
    if (clear) navigateHash(hash, "replace");
  }, [actors, drafts, shown]);
}
