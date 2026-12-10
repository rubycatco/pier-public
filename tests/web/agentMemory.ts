import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Workspace } from "../../packages/server/src/db/testing.ts";

/** Seed the git repository shown by Agent Details in the viewport test. */
export async function seedAgentMemory(tempRoot: string, memoryRoot: string, workspace: Workspace) {
  const bareMemoryRepo = join(memoryRoot, `${workspace.agentId}.git`);
  const workMemoryRepo = join(tempRoot, "agent-memory-work");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", bareMemoryRepo]);
  execFileSync("git", ["clone", bareMemoryRepo, workMemoryRepo], { stdio: "ignore" });
  execFileSync("git", ["-C", workMemoryRepo, "config", "user.name", workspace.agent.handle]);
  execFileSync("git", ["-C", workMemoryRepo, "config", "user.email", "agent@pier.local"]);
  await writeFile(
    join(workMemoryRepo, "MEMORY.md"),
    [
      "# MEMORY",
      "",
      "- Long URL: https://pier.example.com/very/long/path/without/spaces/in/agent/memory/1234567890",
      "- Long code: `super_long_identifier_without_spaces_or_hyphens_inside_agent_memory_1234567890`",
    ].join("\n"),
  );
  await mkdir(join(workMemoryRepo, "notes/tasks"), { recursive: true });
  await writeFile(
    join(workMemoryRepo, "notes/tasks/T-52-long-path-verification-notes.md"),
    "/Users/marlow/.pier/worktrees/T-52/pier/packages/web/src/ui/Composer.tsx\n",
  );
  execFileSync("git", ["-C", workMemoryRepo, "add", "."]);
  execFileSync("git", ["-C", workMemoryRepo, "commit", "-m", "Record mobile layout notes"], { stdio: "ignore" });
  execFileSync("git", ["-C", workMemoryRepo, "push", "origin", "main"], { stdio: "ignore" });
}
