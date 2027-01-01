import type { TaskModelDto } from "@pier/shared/protocol";

import { modelWords } from "../agents/modelWords.ts";
import { RuntimeIcon } from "./RuntimeIcon.tsx";

/** In a line of a channel the words are drawn where there is room (`messageRows.css`), and only read out elsewhere. */
export const MODEL_IN_LINE = "line-model truncate";

/** A model in a line of text: the icon of its runtime, its name and its effort. The pointer reads its full name. */
export function ModelName({ model, className = "", words: wordsClass = "truncate" }: {
  readonly model: TaskModelDto;
  readonly className?: string;
  /** How its words are drawn, when not always in full, such as `MODEL_IN_LINE`. */
  readonly words?: string;
}) {
  const words = modelWords(model);
  return (
    <span data-model={model.name} title={model.name} className={`relative inline-flex min-w-4 items-center gap-1 ${className}`}>
      <RuntimeIcon runtime={model.runtime} className="size-3.5" />
      <span data-model-words className={wordsClass}>
        {/* The version is a piece of its own, as the effort is: a narrow Board leaves both out (`boardViews.css`). */}
        {words.model.split(/(-\d[^-]*)/).map((piece, index) => index % 2 === 1 ? <span key={index}>{piece}</span> : piece)}
        {words.effort !== null && <span className="font-normal text-ink-500 dark:text-ink-400"> {words.effort}</span>}
      </span>
    </span>
  );
}
