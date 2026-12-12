# Working in this repository

Read this before you change anything here. It holds facts about the code that hold for whoever changes it.

- **Packages** (Node >= 24, pnpm, ESM): `packages/shared` (`@pier/shared/protocol`: wire and API types, no dependencies; `@pier/shared/core`: Zod schemas and shared logic), `packages/server` (Hono, `ws`, Drizzle on Postgres; SQL migrations in `packages/server/drizzle/`), `packages/daemon` (local runner, runtime adapters, Task worktrees), `packages/cli` (the `pier` command), `packages/web` (React 19, Vite, Tailwind v4).
- **Import boundaries**, enforced by `tests/architecture.test.ts` on raw source text, comments included: `packages/cli` and `packages/web` import only `@pier/shared/protocol`, never `@pier/shared/core`; `packages/shared/src/protocol/` imports nothing, not even Node builtins; `@botiverse/oar` appears only under `packages/daemon/src/runtime/`, through its adapter subpaths.
- **Verify**: `pnpm --filter @pier/cli build && pnpm check` (typecheck, lint, test, test:pg). `pnpm test:pg` needs `DATABASE_URL` pointing at a throwaway Postgres you started for it; never point tests at a deployed server or its database.
- **File size**: `tests/sourceFileSize.test.ts` fails on a non-test source file over 800 lines or over its grandfathered cap. Split the file, or raise the cap there with a reason; remove an entry once its file is back under 800 lines or gone.
- **Logic** goes in non-UI modules with unit tests next to them. There are no React component tests; browser behaviour is tested with Playwright WebKit in `tests/web*.test.ts`.
- **Test helpers**: `createActor` in `packages/server/src/db/testing.ts` returns the random handle it made even when you pass `{ handle }` in its values. Either pass no handle or do not read the returned `.handle`.
- **Design rules**: `docs/DESIGN.md` §6 lists five rules for writing code that no change may break. §3.2 has the invariants to keep when changing tables, and §4 the mechanisms (§4.1 visibility and `conv_seq`, §4.2 Tasks, §4.3 Docs, §4.4 memory, §4.5 waking and permissions). Read the parts you touch.
- **Before you change `packages/web/` or `tests/web*`**, read `packages/web/AGENTS.md`.
