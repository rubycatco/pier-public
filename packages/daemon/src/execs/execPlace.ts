/** A called model's own directory, `<pierHome>/execs/<panel run>/` (T-2544): made for one call, and gone once its answer is on its way. */

import { join } from "node:path";

export interface ExecPlace {
  readonly root: string;
  /** Where it works: `code/` and `materials/` are in here. */
  readonly work: string;
  readonly code: string;
  readonly materials: string;
  /** What it leaves here goes to whoever called, with its report (madePictures.ts). */
  readonly pictures: string;
  /** Its home, with a copy of its runtime's sign-in. */
  readonly home: string;
  readonly tmp: string;
  /** The daemon's and its process's own: what they tell each other, and the command that starts the sandbox. Closed to the model. */
  readonly host: string;
}

export const execsDirectory = (pierHome: string): string => join(pierHome, "execs");

export function execPlace(pierHome: string, id: string): ExecPlace {
  const root = join(execsDirectory(pierHome), id);
  const work = join(root, "work");
  return { root, work, code: join(work, "code"), materials: join(work, "materials"), pictures: join(work, "pictures"), home: join(root, "home"), tmp: join(root, "tmp"), host: join(root, "host") };
}

/** What the model may read and write of it. */
export const ownOf = ({ work, home, tmp }: ExecPlace): readonly string[] => [work, home, tmp];
