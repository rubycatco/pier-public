import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { sessionGuides } from "./sessionGuides.ts";

// What a session is shown of a guide is tested with the session: runs/runSession.test.ts.
it("keeps the guide a session has seen for this user alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "pier-guides-"));
  try {
    const directory = join(root, "guides");
    const guides = sessionGuides(directory);
    guides.markSeen("s1", "s1", { channel: "#dev", doc: "D-2", doc_id: "d0000000-0000-4000-8000-000000000002", version: 1, content: "# Rules" });
    await guides.settled();

    const [file] = await readdir(directory);
    expect([(await stat(directory)).mode & 0o777, (await stat(join(directory, file!))).mode & 0o777]).toEqual([0o700, 0o600]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
