import { useSyncExternalStore, type ComponentProps } from "react";

import { Portrait } from "@pier/design/bits";

import { runtimeName } from "../agents/agentDetails.ts";
import { avatarHandleOf, firstHandles, subscribeFirstHandles } from "../agents/firstHandles.ts";
import { RuntimeIcon } from "./RuntimeIcon.tsx";

/** The portrait of a person or an agent in this workspace, with the runtime's icon on an agent's where there is room. */
export function Avatar({ handle, runtime, ...rest }: Omit<ComponentProps<typeof Portrait>, "badge"> & {
  /** Pass the current runtime on an agent portrait that has room for its badge. */
  readonly runtime?: string | null | undefined;
}) {
  // A renamed agent looks as it did: its default is drawn from the handle it had first (agents/firstHandles.ts).
  const known = useSyncExternalStore(subscribeFirstHandles, firstHandles, firstHandles);
  const badge = rest.agent && runtime ? { title: runtimeName(runtime), mark: <RuntimeIcon runtime={runtime} className="size-full" /> } : undefined;
  return <Portrait {...rest} handle={avatarHandleOf(known, handle)} badge={badge} />;
}
