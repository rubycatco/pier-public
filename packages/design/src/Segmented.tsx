import { SEGMENT_GROUP, segmentClass } from "./bits.tsx";

export function Segmented<Value extends string>({
  label,
  options,
  labels,
  shortLabels,
  value,
  onChange,
}: {
  readonly label: string;
  readonly options: readonly Value[];
  readonly labels: Readonly<Record<Value, string>>;
  readonly shortLabels?: Readonly<Record<Value, string>> | undefined;
  readonly value: Value;
  /** The options say what the values are. From the setter of a state, TypeScript would take them for any text. */
  onChange(next: NoInfer<Value>): void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={SEGMENT_GROUP}
    >
      {options.map((option) => {
        const active = option === value;
        const full = labels[option];
        const compact = shortLabels?.[option];
        return (
          <button
            key={option}
            type="button"
            aria-pressed={active}
            aria-label={compact !== undefined && compact !== full ? full : undefined}
            onClick={() => onChange(option)}
            className={segmentClass(active)}
          >
            {compact !== undefined && compact !== full ? (
              <>
                <span className="sm:hidden">{compact}</span>
                <span className="max-sm:hidden">{full}</span>
              </>
            ) : (
              full
            )}
          </button>
        );
      })}
    </div>
  );
}
