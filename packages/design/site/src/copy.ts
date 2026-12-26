import { toasts } from "@pier/design/kit";

/** Copies and says so in the Kit's own toast. */
export async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toasts.add({ title: "Copied", description: text.split("\n")[0], timeout: 1800 });
  } catch {
    toasts.add({ title: "Could not copy", description: text.split("\n")[0], timeout: 4000 });
  }
}
