# Pier Design

The look of [Pier](https://rubycat.dev/pier) for React 19: colors, typefaces, controls, icons and portraits. Pier’s own pages are made of the same code, so the package changes when Pier does, under Pier’s version number. Before 1.0 a name can change or go from one version to the next.

```sh
npm install @rubycatco/pier-design react react-dom
```

## Use it

There are three ways. Take the one that fits your project.

**A new project, or a page without styles of its own.** One stylesheet has everything:

```tsx
import { createRoot } from "react-dom/client";
import { KitProvider, Portrait, PRIMARY_BUTTON } from "@rubycatco/pier-design";
import "@rubycatco/pier-design/styles.css";

createRoot(document.getElementById("root")!).render(
  <KitProvider>
    <Portrait handle="scout" agent />
    <button type="button" className={PRIMARY_BUTTON}>Save</button>
  </KitProvider>,
);
```

`styles.css` resets the browser’s own styles, and its class names are as common as `flex` and `hidden`. On a page that already has styles, the two can change each other. It is not all of Tailwind CSS: it has the classes of the controls and their samples, and those that place a control, such as `flex`, `gap-4`, `mt-2` and `w-full`, in steps up to 8.

**A project with Tailwind CSS 4.** Import the theme after Tailwind, and Tailwind makes the classes of the controls along with yours:

```css
@import "tailwindcss";
@import "@rubycatco/pier-design/tailwind.css";
```

It adds no reset. It does set Tailwind’s fonts, font weights and corner sizes to Pier’s, and in the `base` layer the page’s color, focus outline, selection and scrollbars. A rule of yours after it wins.

**Only the colors and typefaces.** Plain variables, with no React, no reset and no class:

```css
@import "@rubycatco/pier-design/tokens.css";
@import "@rubycatco/pier-design/fonts.css";

.note {
  border: 1px solid var(--color-line);
  background: var(--color-paper);
  color: var(--color-ink-900);
  font-family: var(--font-sans);
}
```

## Light and dark

`data-scheme="dark"` on `html` gives the dark colors. To follow the reader’s device, put this in the page’s `head`:

```html
<script>
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const follow = () => { document.documentElement.dataset.scheme = dark.matches ? "dark" : "light"; };
  dark.addEventListener("change", follow);
  follow();
</script>
```

## Good to know

- Put `KitProvider` once around the page. `Tip`, `PlaceLinks` and the toasts of `reportFailure` need it.
- A name in capitals, such as `PRIMARY_BUTTON`, is a string of classes. Put it on the native element and add only width, margins and place.
- `Portrait` gives a handle the same cat every time. A `seed` such as `pier:fox` picks a portrait, and `AGENT_PORTRAITS`, `HUMAN_PORTRAITS` and `PORTRAIT_NAMES` list them all. Without React, load `portraits.css` and put `data-portrait="pier:fox"` on an element with a size and `background-size: cover`.
- The typefaces cover Latin letters. Other scripts use the fonts of the reader’s device.
- `llms.txt` is for a coding agent: the rules of the look, and the code of every control.

Pier’s name and mark, and the sky and harbor of its pages, are not in the package.

## Pack it

Each version is packed from the release of [Pier’s source](https://github.com/rubycatco/pier-public) with the same number. To pack it yourself, in a checkout of that release, with Node 24 and pnpm:

```sh
pnpm install
pnpm --filter @pier/design build:package
```

This writes `build/design-package/pier-design.tgz`. Then, in your project:

```sh
npm install react react-dom /path/to/pier-design.tgz
```

## License

Apache-2.0. The typefaces are under the SIL Open Font License 1.1, with the text of each in `fonts/`.
