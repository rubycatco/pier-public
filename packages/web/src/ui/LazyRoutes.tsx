import type { ComponentProps } from "react";

import type { DeviceNotificationsState } from "./PushSettings.tsx";
import { pushTargetPath } from "../pushTarget.ts";
import type { Place } from "../routes.ts";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";

// Lazy-loaded top-level routes (everything outside the primary Conversation and mobile Activity entry paths).
const LazyBoard = createLazyComponent(async () => (await import("./Board.tsx")).Board);
const LazyDocPage = createLazyComponent(async () => (await import("./DocPage.tsx")).DocPage);
const LazyDocs = createLazyComponent<NonNullable<ComponentProps<(typeof import("./Docs.tsx"))["Docs"]>>>(
  async () => (await import("./Docs.tsx")).Docs,
);
const LazySettings = createLazyComponent(async () => (await import("./Settings.tsx")).Settings);
const LazyManagement = createLazyComponent(async () => (await import("./Manage.tsx")).ManagementPages);
const LazyManageUsage = createLazyComponent(async () => (await import("./ManageUsage.tsx")).ManageUsage);
const LazyNotificationTarget = createLazyComponent(
  async () => (await import("./NotificationTarget.tsx")).NotificationTarget,
);
const LazyRuns = createLazyComponent(async () => (await import("./Runs.tsx")).Runs);
const LazySaved = createLazyComponent(async () => (await import("./Saved.tsx")).Saved);
const LazySearch = createLazyComponent(async () => (await import("./Search.tsx")).Search);
const LazyThreads = createLazyComponent(async () => (await import("./Threads.tsx")).Threads);

/** The Threads page (T-1213), loaded when first opened; `all` for its All (T-1241). */
export function LazyThreadsPage({ all }: { readonly all: boolean }) {
  return (
    <LazySlot resetKey="threads" label="Threads">
      <LazyThreads all={all} />
    </LazySlot>
  );
}

/** Renders any lazy-loaded top-level route inside a recoverable error and loading boundary. */
export function LazyPlaceView({
  place,
  notifications,
}: {
  readonly notifications: DeviceNotificationsState;
  readonly place: Exclude<Place, { readonly kind: "conversation" | "activity" }>;
}) {
  // Keep the agent filter when a computer opens its list of agents.
  const resetKey =
    place.kind === "doc"
      ? `doc:${place.ref}`
      : place.kind === "push"
        ? `push:${place.actorId}/${pushTargetPath(place.target)}`
        : place.kind === "computers" ? "manage" : place.kind;
  return (
    <LazySlot resetKey={resetKey} label="this page">
      {place.kind === "push" ? (
        <LazyNotificationTarget key={`${place.actorId}/${pushTargetPath(place.target)}`} actorId={place.actorId} target={place.target} />
      ) : place.kind === "board" ? (
        <LazyBoard taskRef={place.taskRef} outcome={place.outcome} byWork={place.byWork} decisions={place.decisions} home={place.home} />
      ) : place.kind === "docs" ? (
        <LazyDocs folder={place.folder} status={place.status} home={place.home} />
      ) : place.kind === "runs" ? (
        <LazyRuns />
      ) : place.kind === "saved" ? (
        <LazySaved />
      ) : place.kind === "search" ? (
        <LazySearch q={place.q} sort={place.sort} />
      ) : place.kind === "settings" ? (
        <LazySettings notifications={notifications} />
      ) : place.kind === "manage" || place.kind === "computers" ? (
        <LazyManagement place={place} />
      ) : place.kind === "usage" ? (
        <LazyManageUsage filters={place.filters} />
      ) : (
        <LazyDocPage key={place.ref} docRef={place.ref} comment={place.comment} section={place.section} heading={place.heading} />
      )}
    </LazySlot>
  );
}
