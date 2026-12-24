/** Telling values that were made again from values that changed: lists from the server are new objects on every read. */

import { useRef } from "react";

/** Whether two values made of plain objects, lists, sets and maps say the same. */
export function sameValue(one: unknown, other: unknown): boolean {
  if (Object.is(one, other)) return true;
  if (typeof one !== "object" || typeof other !== "object" || one === null || other === null) return false;
  if (Object.getPrototypeOf(one) !== Object.getPrototypeOf(other)) return false;
  if (one instanceof Map || one instanceof Set) return sameValue([...one], [...(other as typeof one)]);
  const keys = Object.keys(one);
  return keys.length === Object.keys(other).length &&
    keys.every((key) => Object.hasOwn(other, key) && sameValue((one as Record<string, unknown>)[key], (other as Record<string, unknown>)[key]));
}

/** `value`, or the one given before it while they say the same: for what much work hangs on, such as parsing a Doc. */
export function useSameValue<T>(value: T): T {
  const kept = useRef(value);
  if (!sameValue(kept.current, value)) kept.current = value;
  return kept.current;
}
