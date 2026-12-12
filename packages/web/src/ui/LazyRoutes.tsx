import type { ComponentProps } from "react";

import type { Place } from "../routes.ts";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";

// Lazy-loaded top-level routes (everything outside the primary Conversation and mobile Activity entry paths).
const LazyAgentDms = createLazyComponent(async () => (await import("./AgentDms.tsx")).AgentDms);
const LazyBoard = createLazyComponent(async () => (await import("./Board.tsx")).Board);
const LazyCollab = createLazyComponent(async () => (await import("./Collab.tsx")).Collab);
const LazyDebug = createLazyComponent(async () => (await import("./Debug.tsx")).Debug);
const LazyDocPage = createLazyComponent(async () => (await import("./DocPage.tsx")).DocPage);
const LazyDocs = createLazyComponent<NonNullable<ComponentProps<(typeof import("./Docs.tsx"))["Docs"]>>>(
  async () => (await import("./Docs.tsx")).Docs,
);
const LazyManage = createLazyComponent(async () => (await import("./Manage.tsx")).Manage);
const LazyManageUsage = createLazyComponent(async () => (await import("./ManageUsage.tsx")).ManageUsage);
const LazyNotificationTarget = createLazyComponent(
  async () => (await import("./NotificationTarget.tsx")).NotificationTarget,
);
const LazyRuns = createLazyComponent(async () => (await import("./Runs.tsx")).Runs);
const LazySearch = createLazyComponent(async () => (await import("./Search.tsx")).Search);

/** Renders any lazy-loaded top-level route inside a recoverable error and loading boundary. */
export function LazyPlaceView({
  place,
}: {
  readonly place: Exclude<Place, { readonly kind: "conversation" | "activity" }>;
}) {
  const resetKey =
    place.kind === "doc"
      ? `doc:${place.ref}`
      : place.kind === "push"
        ? `push:${place.actorId}/${place.ref}`
        : place.kind;
  return (
    <LazySlot resetKey={resetKey} label="this page">
      {place.kind === "push" ? (
        <LazyNotificationTarget key={`${place.actorId}/${place.ref}`} actorId={place.actorId} taskRef={place.ref} />
      ) : place.kind === "board" ? (
        <LazyBoard taskRef={place.taskRef} />
      ) : place.kind === "docs" ? (
        <LazyDocs folder={place.folder} status={place.status} />
      ) : place.kind === "runs" ? (
        <LazyRuns />
      ) : place.kind === "debug" ? (
        <LazyDebug filters={place.filters} />
      ) : place.kind === "agent_dms" ? (
        <LazyAgentDms />
      ) : place.kind === "collab" ? (
        <LazyCollab period={place.period} />
      ) : place.kind === "search" ? (
        <LazySearch q={place.q} sort={place.sort} />
      ) : place.kind === "manage" ? (
        <LazyManage pairCode={place.pairCode} />
      ) : place.kind === "manage_usage" ? (
        <LazyManageUsage filters={place.filters} />
      ) : (
        <LazyDocPage key={place.ref} docRef={place.ref} section={place.section} />
      )}
    </LazySlot>
  );
}
