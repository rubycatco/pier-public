import type { PassagePart } from "../docs/passageDiff.ts";

const REMOVED = "rounded-sm bg-rose-100 text-rose-900 dark:bg-rose-900/60 dark:text-rose-100";
const ADDED = "rounded-sm bg-emerald-100 text-emerald-900 underline-offset-2 dark:bg-emerald-900/60 dark:text-emerald-100";

/**
 * A passage compared word by word (`passageDiff`), as Markdown source: the earlier text (`before`), the later one
 * (`after`), or both in one run with what was removed struck through (`both`).
 */
export function PassageDiffText({ parts, side }: { readonly parts: readonly PassagePart[]; readonly side: "before" | "after" | "both" }) {
  return parts.map((part, index) => {
    if (part.added) return side === "before" ? null : <ins key={index} className={ADDED}>{part.value}</ins>;
    if (part.removed) {
      if (side === "after") return null;
      const mark = side === "both" ? "line-through decoration-rose-700/70 dark:decoration-rose-200/70" : "underline decoration-dashed underline-offset-2";
      return <del key={index} className={`${REMOVED} ${mark}`}>{part.value}</del>;
    }
    return part.value;
  });
}
