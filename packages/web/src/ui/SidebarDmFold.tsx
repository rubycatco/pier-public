import { Icon, navRowClass } from "@pier/design/bits";

/** Desktop: the row under the listed direct messages that shows the rest (T-693), or folds them away again. */
export function DmFoldRow({ label, unfolded, onToggle }: {
  readonly label: string;
  readonly unfolded: boolean;
  onToggle(): void;
}) {
  return (
    <button
      type="button"
      data-dm-fold=""
      aria-expanded={unfolded}
      onClick={onToggle}
      className={`${navRowClass("more")} w-full`}
    >
      <Icon name={unfolded ? "chevronDown" : "more"} className={`mx-px size-3.5 ${unfolded ? "rotate-180" : ""}`} />
      <span className="truncate">{label}</span>
    </button>
  );
}
