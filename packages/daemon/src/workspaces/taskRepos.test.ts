import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { approvedRepo, TASK_REPOS_FILE, usableRepos } from "./taskRepos.ts";
import { git, makeRepository } from "./testing.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-repos-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("the repositories a Task's session may start in", () => {
  it("are only those the machine's owner listed, by name", async () => {
    await writeFile(join(home, TASK_REPOS_FILE), JSON.stringify({ webapp: "/Users/me/space/webapp" }));

    expect(await approvedRepo(home, "webapp")).toEqual({ path: "/Users/me/space/webapp" });
    expect(await approvedRepo(home, "pier")).toEqual({ refused: `this computer lists no repository named "pier" in ${join(home, TASK_REPOS_FILE)}` });
    // Not a name the file lists, whatever objects in JavaScript have.
    expect(await approvedRepo(home, "constructor")).toHaveProperty("refused");
  });

  it("are none without the file, or with one that cannot be read as a list of absolute paths", async () => {
    expect(await approvedRepo(home, "webapp")).toHaveProperty("refused");

    await writeFile(join(home, TASK_REPOS_FILE), "{ not json");
    expect(await approvedRepo(home, "webapp")).toEqual({ refused: `${join(home, TASK_REPOS_FILE)} is not valid JSON` });

    await writeFile(join(home, TASK_REPOS_FILE), JSON.stringify({ webapp: "space/webapp", pier: 1 }));
    expect(await approvedRepo(home, "webapp")).toEqual({ refused: `${join(home, TASK_REPOS_FILE)} gives "webapp" no absolute path` });
    expect(await approvedRepo(home, "pier")).toHaveProperty("refused");

    await writeFile(join(home, TASK_REPOS_FILE), JSON.stringify(["/Users/me/space/webapp"]));
    expect(await approvedRepo(home, "0")).toHaveProperty("refused");
  });

  it("are named to the server while a worktree can be made of them, and no longer than that", async () => {
    const list = (repos: object): Promise<void> => writeFile(join(home, TASK_REPOS_FILE), JSON.stringify(repos));
    expect(await usableRepos(home)).toEqual([]);

    const webapp = await makeRepository(join(home, "space", "webapp"));
    const pier = await makeRepository(join(home, "space", "pier"));
    const plain = join(home, "space", "plain");
    await mkdir(plain);
    const empty = join(home, "space", "empty");
    await mkdir(empty);
    await git(empty, "init", "--quiet");
    await list({ webapp, pier, plain, empty, gone: join(home, "space", "gone"), relative: "space/webapp", number: 1, ["n".repeat(101)]: webapp });
    expect(await usableRepos(home)).toEqual(["webapp", "pier"]);

    // Moved away, then taken off the list, then a list nobody can read.
    await rename(pier, `${pier}-old`);
    expect(await usableRepos(home)).toEqual(["webapp"]);
    await list({});
    expect(await usableRepos(home)).toEqual([]);
    await list({ webapp });
    expect(await usableRepos(home)).toEqual(["webapp"]);
    await writeFile(join(home, TASK_REPOS_FILE), "{ not json");
    expect(await usableRepos(home)).toEqual([]);
  });
});
