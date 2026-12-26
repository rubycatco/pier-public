/** Samples of a form on a page the harbor fills (T-1679). */
import { SHEET, SHEET_BUTTON, SHEET_FIELD, SHEET_LINK_BUTTON, SHEET_TITLE } from "../src/bits.tsx";

import type { KitSection } from "./sections.ts";

export const SHEET_SECTION: KitSection = {
  id: "sheet",
  title: "A sheet on the harbor",
  samples: [
    {
      name: "SHEET",
      from: "@pier/design/bits",
      use: "The one form or card of a page the harbor fills, such as sign-in. The page adds the width and padding.",
      code: `<form className={\`\${SHEET} w-full p-5\`}>…</form>`,
      sample: <div className={`${SHEET} w-full max-w-sm p-5`}>Sign in</div>,
    },
    {
      name: "SHEET_TITLE",
      from: "@pier/design/bits",
      use: "What the sheet is for, in a few words. It can wrap across lines.",
      code: `<h1 className={SHEET_TITLE}>Sign in to Pier</h1>`,
      sample: <h2 className={SHEET_TITLE}>Sign in to Pier</h2>,
    },
    {
      name: "SHEET_FIELD",
      from: "@pier/design/bits",
      use: "An input on a sheet. It keeps the page's focus outline outside its dark line. Add the width.",
      code: `<input id="handle" required className={\`\${SHEET_FIELD} mt-1.5 w-full\`} />`,
      sample: <input aria-label="Handle" placeholder="owner" className={`${SHEET_FIELD} w-full`} />,
    },
    {
      name: "SHEET_BUTTON",
      from: "@pier/design/bits",
      use: "The one action of a sheet. Leave it enabled and let required fields say what is missing.",
      code: `<button type="submit" className={\`\${SHEET_BUTTON} w-full\`} disabled={busy}>Sign in</button>`,
      sample: (
        <>
          <button type="button" className={SHEET_BUTTON}>Sign in</button>
          <button type="button" className={SHEET_BUTTON} disabled>Checking…</button>
        </>
      ),
    },
    {
      name: "SHEET_LINK_BUTTON",
      from: "@pier/design/bits",
      use: "What else can be done on a sheet, under its button.",
      code: `<button type="button" className={SHEET_LINK_BUTTON}>Forgot password?</button>`,
      sample: (
        <>
          <button type="button" className={SHEET_LINK_BUTTON}>Forgot password?</button>
          <button type="button" className={SHEET_LINK_BUTTON} disabled>Forgot password?</button>
        </>
      ),
    },
  ],
};
