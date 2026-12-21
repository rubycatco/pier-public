import type { Choices } from "../agents/modelChoices.ts";
import { FIELD, FIELD_LABEL } from "./bits.tsx";
import { Select } from "./kit.tsx";

/** Agent settings use one computer's catalog. An advisor can run on any computer offering its model and effort. */
export function ModelPickers({
  of, models, efforts, model, effort, onModel, onEffort, disabled = false, caveat,
}: {
  readonly of: string;
  readonly models: Choices;
  readonly efforts: Choices;
  readonly model: string | null;
  readonly effort: string | null;
  onModel(model: string | null): void;
  onEffort(effort: string | null): void;
  readonly disabled?: boolean;
  readonly caveat?: string | undefined;
}) {
  return (
    <>
      <div className="flex min-w-0 flex-col gap-1">
        <span className={FIELD_LABEL}>Model</span>
        <Select label={`Model of ${of}`} value={model} options={models.options} disabled={disabled} onChange={onModel} className={`${FIELD} w-full`} />
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span className={FIELD_LABEL}>Effort</span>
        <Select label={`Effort of ${of}`} value={effort} options={efforts.options} disabled={disabled} onChange={onEffort} className={`${FIELD} w-full`} />
      </div>
      {[models.note ?? efforts.note, caveat].map((note) =>
        note !== undefined && <p key={note} className="col-span-full text-xs text-ink-500 dark:text-ink-400">{note}</p>,
      )}
    </>
  );
}
