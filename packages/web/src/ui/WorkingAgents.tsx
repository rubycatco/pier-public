import type { HarbourWatchLog } from "../harbourWatch.ts";
import { Avatar } from "./Avatar.tsx";

/** How many agents at work a page header shows before `+N`. */
export const MAX_AVATARS = 4;

/** The agents at work now, as a page header shows them (Activity, Threads). Beside a wide pane they give way, so the header keeps to one line. */
export function WorkingAgents({ log }: { readonly log: HarbourWatchLog }) {
  const overflow = log.atWorkCount - MAX_AVATARS;
  return (
    <ul aria-label="Agents at work" data-harbour-watch-log="banner" className="ml-auto flex shrink-0 items-center gap-1 sm:gap-1.5 sm:@max-[27rem]/page:hidden">
      {log.critters.filter((agent) => agent.state === "at_work").map((agent) => (
        <li
          key={agent.handle}
          title={agent.label}
          data-watch-critter={agent.handle}
          data-watch-state={agent.state}
          className="relative inline-flex rounded-md ring-1 ring-ink-100 dark:ring-ink-800"
        >
          <Avatar handle={agent.handle} agent size="tiny" seed={agent.avatarSeed} />
          <span aria-hidden className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-working ring-2 ring-white dark:ring-ink-950" />
          <span className="sr-only">{agent.label}</span>
        </li>
      ))}
      {overflow > 0 && <li className="pl-2 text-xs text-ink-500 tabular-nums">+{overflow}</li>}
    </ul>
  );
}
