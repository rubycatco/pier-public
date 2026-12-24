import { describe, expect, it } from "vitest";

import type { Client } from "./api.ts";
import { docCommand } from "./doc.ts";

const fail = (): never => {
  throw new Error("not used");
};

function renaming() {
  const sent: { path: string; body: unknown }[] = [];
  const shown: string[] = [];
  const client: Client = {
    get: fail,
    put: fail,
    post: fail,
    delete: fail,
    upload: fail,
    download: fail,
    patch: <T>(path: string, body: unknown): Promise<T> => {
      sent.push({ path, body });
      return Promise.resolve({ doc: { ref: "D-42", ...(body as object) } } as T);
    },
  };
  const show = <T>(response: T, asText: (response: T) => string) => void shown.push(asText(response));
  return { sent, shown, context: { client, env: {}, show } };
}

describe("pier doc rename", () => {
  it("sends the title alone, its words joined, and says the text did not change", async () => {
    const { sent, shown, context } = renaming();
    expect(await docCommand(context, ["rename", "D-42", "All", "MCP servers"])).toBe(0);
    expect(sent).toEqual([{ path: "/api/docs/D-42", body: { title: "All MCP servers" } }]);
    expect(shown).toEqual(["D-42 is called All MCP servers. Its text is as it was."]);
  });

  it("asks for the Doc and the title before it sends anything", async () => {
    const { sent, context } = renaming();
    await expect(docCommand(context, ["rename", "D-42", " "])).rejects.toThrow("Give the Doc its new title");
    await expect(docCommand(context, ["rename", "New", "title"])).rejects.toThrow("Name a Doc as D-<number>.");
    expect(sent).toEqual([]);
  });
});
