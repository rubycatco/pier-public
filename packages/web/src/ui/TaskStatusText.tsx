import { Icon } from "@pier/design/bits";

/** Preserve the plain check in copied and spoken Task and PR labels. Only used for Pier's own status text. */
export function TaskStatusText({ text, showCheck = true }: { readonly text: string; readonly showCheck?: boolean }) {
  const check = text.indexOf("✓");
  if (check < 0) return text;
  return (
    <>
      {text.slice(0, check)}
      <span className="sr-only">✓</span>
      {showCheck && <Icon name="check" className="inline size-3" />}
      {text.slice(check + 1)}
    </>
  );
}
