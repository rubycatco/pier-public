/** A browser's storage for the tests of what is kept in it. */

import { itemsIn } from "../draftStorage.ts";

export function memory(kept = new Map<string, string>()) {
  return {
    full: false,
    /** The longest entry it takes. */
    room: Infinity,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem(key: string, value: string) {
      if (this.full || value.length > this.room) throw new Error("Full");
      kept.set(key, value);
    },
    removeItem(key: string): void {
      kept.delete(key);
    },
    get length() {
      return kept.size;
    },
    key: (index: number) => [...kept.keys()][index] ?? null,
  };
}

/** What a busy page has of it: what was there before, and what it wrote itself since. */
export function behind(real: ReturnType<typeof memory>) {
  const own = memory(new Map(itemsIn(real).map((key) => [key, real.getItem(key)!])));
  return {
    ...own,
    get length() {
      return own.length;
    },
    setItem(key: string, value: string) {
      real.setItem(key, value);
      own.setItem(key, value);
    },
    removeItem(key: string) {
      real.removeItem(key);
      own.removeItem(key);
    },
  };
}
