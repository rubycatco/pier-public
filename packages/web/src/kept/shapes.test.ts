import { describe, expect, it } from "vitest";

import { keptShapes, readKeptShapes } from "./shapes.ts";

const PROTOCOL = `
export const STATES = ["open", "done"] as const;
export type State = (typeof STATES)[number];
export interface Link { readonly url: string; }
export interface Entry { readonly state: State; readonly links: readonly Link[]; }
export interface InboxResponse { readonly entries: readonly Entry[]; }
export interface TasksResponse { readonly count: number; }
export interface ChannelsResponse { readonly names: readonly string[]; }
export interface ActorsResponse { readonly handles: readonly string[]; }
export interface ReadMessagesResponse { readonly links: readonly Link[]; }
`;
const changed = (from: string, to: string) => {
  expect(PROTOCOL).toContain(from);
  const [before, after] = [keptShapes([PROTOCOL]), keptShapes([PROTOCOL.replace(from, to)])];
  return Object.keys(before).filter((kind) => before[kind as keyof typeof before] !== after[kind as keyof typeof after]);
};

describe("the number of a kept list's fields", () => {
  it("changes with a field however deep in the list, and only for the lists that have it", () => {
    expect(changed("readonly url: string;", "readonly url: string; readonly title?: string;")).toEqual(["inbox", "timeline"]);
    expect(changed("readonly url: string;", "readonly url: string | null;")).toEqual(["inbox", "timeline"]);
    expect(changed("readonly count: number;", "")).toEqual(["tasks"]);
  });

  it("changes with a value a type takes from a list of constants", () => {
    expect(changed('["open", "done"]', '["open", "waiting", "done"]')).toEqual(["inbox"]);
  });

  it("stays with a comment, the order of the files and a type no list has", () => {
    expect(changed("export interface Link {", "/** Where it leads. */\nexport interface Link {")).toEqual([]);
    expect(changed("export interface TasksResponse", "export interface Other { readonly a: 1; }\nexport interface TasksResponse")).toEqual([]);
    const [first, second] = PROTOCOL.split("export interface InboxResponse");
    expect(keptShapes([`export interface InboxResponse${second}`, first!])).toEqual(keptShapes([PROTOCOL]));
  });

  it("fails the build when a list's type is gone, rather than keep one number for ever", () => {
    expect(() => keptShapes([PROTOCOL.replace("TasksResponse", "TaskListResponse")])).toThrow("TasksResponse");
  });

  it("reads this checkout's protocol", () => {
    const shapes = readKeptShapes(new URL("../..", import.meta.url).pathname);
    expect(new Set(Object.values(shapes)).size).toBe(5);
    for (const shape of Object.values(shapes)) expect(shape).toMatch(/^[0-9a-f]{10}$/);
  });
});
