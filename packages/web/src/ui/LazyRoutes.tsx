import type { ComponentProps } from "react";

import type { DeviceNotificationsState } from "./PushSettings.tsx";
import { pushTargetPath } from "../pushTarget.ts";
import type { Place } from "../routes.ts";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";

// Lazy-loaded top-level routes (everything outside the primary Conversation and mobile Activity entry paths).
const LazyBoard = createLazyComponent(async () => (await import("./Board.tsx")).Board);
const LazyCollab = createLazyComponent(async () => (await import("./Collab.tsx")).Collab);
const LazyDebug = createLazyComponent(async () => (await import("./Debug.tsx")).Debug);
const LazyDocPage = createLazyComponent(async () => (await import("./DocPage.tsx")).DocPage);
const LazyDocs = createLazyComponent<NonNullable<ComponentProps<(typeof import("./Docs.tsx"))["Docs"]>>>(
  async () => (await import("./Docs.tsx")).Docs,
);
const LazySettings = createLazyComponent(async () => (await import("./Settings.tsx")).Settings);
const LazyManage = createLazyComponent(async () => (await import("./Manage.tsx")).Manage);
const LazyManageUsage = createLazyComponent(async () => (await import("./ManageUsage.tsx")).ManageUsage);
const LazyNotificationTarget = createLazyComponent(
  async () => (await import("./NotificationTarget.tsx")).NotificationTarget,
);
const LazyRuns = createLazyComponent(async () => (await import("./Runs.tsx")).Runs);
const LazySaved = createLazyComponent(async () => (await import("./Saved.tsx")).Saved);
const LazyToday = createLazyComponent(async () => (await import("./Today.tsx")).Today);
const LazySearch = createLazyComponent(async () => (await import("./Search.tsx")).Search);

/** Renders any lazy-loaded top-level route inside a recoverable error and loading boundary. */
export function LazyPlaceView({
  place,
  notifications,
}: {
  readonly notifications: DeviceNotificationsState;
  readonly place: Exclude<Place, { readonly kind: "conversation" | "activity" }>;
}) {
  const resetKey =
    place.kind === "doc"
      ? `doc:${place.ref}`
      : place.kind === "push"
        ? `push:${place.actorId}/${pushTargetPath(place.target)}`
        : place.kind;
  return (
    <LazySlot resetKey={resetKey} label="this page">
      {place.kind === "push" ? (
        <LazyNotificationTarget key={`${place.actorId}/${pushTargetPath(place.target)}`} actorId={place.actorId} target={place.target} />
      ) : place.kind === "board" ? (
        <LazyBoard taskRef={place.taskRef} outcome={place.outcome} byWork={place.byWork} home={place.home} />
      ) : place.kind === "docs" ? (
        <LazyDocs folder={place.folder} status={place.status} home={place.home} />
      ) : place.kind === "runs" ? (
        <LazyRuns />
      ) : place.kind === "debug" ? (
        <LazyDebug filters={place.filters} />
      ) : place.kind === "today" ? (
        <LazyToday day={place.day} />
      ) : place.kind === "collab" ? (
        <LazyCollab period={place.period} />
      ) : place.kind === "saved" ? (
        <LazySaved />
      ) : place.kind === "search" ? (
        <LazySearch q={place.q} sort={place.sort} />
      ) : place.kind === "settings" ? (
        <LazySettings notifications={notifications} />
      ) : place.kind === "manage" ? (
        <LazyManage key={place.section} pairCode={place.pairCode} section={place.section} />
      ) : place.kind === "manage_usage" ? (
        <LazyManageUsage filters={place.filters} />
      ) : (
        <LazyDocPage key={place.ref} docRef={place.ref} section={place.section} heading={place.heading} view={place.view} />
      )}
    </LazySlot>
  );
}
