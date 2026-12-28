import type { ComponentProps } from "react";

import type { DeviceNotificationsState } from "./PushSettings.tsx";
import { pushTargetPath } from "../pushTarget.ts";
import { isImplicitRootHash, placeFromHash, type Place } from "../routes.ts";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { docMount, newDocMount } from "./docMounts.ts";
import { PageSkyAhead } from "./PageSky.tsx";

// Lazy-loaded top-level routes (everything but a conversation).
const LazyActivity = createLazyComponent(async () => (await import("./Activity.tsx")).Activity);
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
const LazyRecap = createLazyComponent(async () => (await import("./Recap.tsx")).Recap);
const LazyRuns = createLazyComponent(async () => (await import("./Runs.tsx")).Runs);
const LazySaved = createLazyComponent(async () => (await import("./Saved.tsx")).Saved);
const LazyScheduled = createLazyComponent(async () => (await import("./Scheduled.tsx")).Scheduled);
const LazySearch = createLazyComponent(async () => (await import("./Search.tsx")).Search);
const LazyThreads = createLazyComponent(async () => (await import("./Threads.tsx")).Threads);

/** Fetches Activity ahead: it is a tap away from everywhere, and should open without a loading line. */
export const preloadActivity = (): void => LazyActivity.preload();

/** Fetches ahead what the page opens at, while the server is asked who is signed in. No address may lead to two of them. */
export function preloadPlace(hash: string): void {
  const anywhere = isImplicitRootHash(hash);
  const place = placeFromHash(hash);
  if (anywhere || place?.kind === "board") LazyBoard.preload();
  if (anywhere || (place?.kind === "activity" && place.threads === true)) LazyThreads.preload();
  if (place?.kind === "activity" && place.threads !== true) LazyActivity.preload();
}

export function LazyActivityPage({ taskRef }: { readonly taskRef: string | undefined }) {
  return (
    <LazySlot resetKey="activity" label="Activity" top={<PageSkyAhead />}>
      <LazyActivity taskRef={taskRef} />
    </LazySlot>
  );
}

/** The Threads page (T-1213), loaded when first opened; `all` for its All (T-1241). */
export function LazyThreadsPage({ all }: { readonly all: boolean }) {
  return (
    <LazySlot resetKey="threads" label="Threads" top={<PageSkyAhead />}>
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
  const docKey = place.kind === "new-doc" ? newDocMount() : place.kind === "doc" ? docMount(place.ref) : "";
  const resetKey =
    docKey !== ""
      ? `doc:${docKey}`
      : place.kind === "push"
        ? `push:${place.actorId}/${pushTargetPath(place.target)}`
        : place.kind === "computers" ? "manage" : place.kind;
  // The sky over the window stays while a page is on its way.
  const top = <PageSkyAhead views={place.kind === "board" || (place.kind === "docs" && place.home !== undefined)} />;
  return (
    <LazySlot resetKey={resetKey} label="this page" top={top}>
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
      ) : place.kind === "recap" ? (
        <LazyRecap day={place.day} />
      ) : place.kind === "scheduled" ? (
        <LazyScheduled filters={place.filters} />
      ) : (
        <LazyDocPage key={docKey} {...(place.kind === "doc" ? { docRef: place.ref, comment: place.comment, section: place.section, heading: place.heading, only: place.only } : {})} />
      )}
    </LazySlot>
  );
}
