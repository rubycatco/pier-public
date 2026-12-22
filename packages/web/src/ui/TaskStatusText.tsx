import { Icon } from "./bits.tsx";

/** Preserve the plain check in copied and spoken Task and PR labels. Only used for Pier's own status text. */
export function TaskStatusText({ text }: { readonly text: string }) {
  const check = text.indexOf("✓");
  if (check < 0) return text;
  return (
    <>
      {text.slice(0, check)}
      <span className="sr-only">✓</span>
      <Icon name="check" className="inline size-3" />
      {text.slice(check + 1)}
    </>
  );
}
