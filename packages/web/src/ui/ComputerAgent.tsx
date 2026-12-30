import type { ComponentProps } from "react";

import { managePaneHash } from "../paneRoute.ts";
import { isPlainLeftClick } from "../routes.ts";
import { usePane } from "./PaneContext.ts";

/** Leads to an agent's details, in the pane beside the computers. */
export function ComputerAgent({ handle, ...props }: ComponentProps<"a"> & { readonly handle: string }) {
  const pane = usePane();
  return (
    <a
      {...props}
      href={managePaneHash(pane.base, "agent", handle)}
      onClick={(event) => {
        if (!isPlainLeftClick(event)) return;
        event.preventDefault();
        pane.show(event.currentTarget.hash, event.currentTarget);
      }}
    />
  );
}
