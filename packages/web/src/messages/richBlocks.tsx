import type { ReactNode } from "react";

import { HtmlBlock } from "./HtmlBlock.tsx";
import type { RichBlock } from "./richBlock.ts";
import { TaskViewFigure } from "./TaskViewBlock.tsx";

/**
 * What draws a `pier-view` block (T-705, a trial: to end it, drop `TaskViewFigure` here and the kind in `richBlock.ts`,
 * and delete what only it uses) and a Doc's `html` block (T-692). Loaded with the first such block a page shows,
 * not with every message: until it is, and if it cannot be, the block shows as code. A diagram is drawn by
 * `Diagram`, which loads what it needs in its own frame.
 */
export function RichBlockView({ block, code }: { readonly block: RichBlock; readonly code: ReactNode }) {
  switch (block.kind) {
    case "task-view":
      return <TaskViewFigure key={block.source} source={block.source} code={code} />;
    case "html":
      return <HtmlBlock key={block.source} source={block.source} code={code} />;
    case "diagram":
      return code;
  }
}
