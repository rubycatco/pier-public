/**
 * Channels: creating and renaming one, who is in it, archiving it (conversations/channelArchive.ts), listing them,
 * setting a channel's guide (conversations/guides.ts), the repositories it follows (conversations/channelRepos.ts) and its
 * advisors (conversations/channelAdvisors.ts).
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import {
  addChannelMembersBodySchema,
  channelAdvisorsBodySchema,
  channelReposBodySchema,
  channelsQuerySchema,
  createChannelBodySchema,
  parseWith,
  renameChannelBodySchema,
  setChannelGuideBodySchema,
  unarchiveChannelBodySchema,
} from "@pier/shared/core";
import type {
  ArchiveChannelResponse,
  ChannelAdvisorsResponse,
  ChannelGuideResponse,
  ChannelMembershipResponse,
  ChannelReposResponse,
  CreateChannelResponse,
  RenameChannelResponse,
  UnarchiveChannelResponse,
} from "@pier/shared/protocol";

import { addToChannel, channelMembers, createChannel, removeFromChannel } from "../admin.ts";
import { requireOwner, requireOwnerOrAdminAgent } from "../auth/permissions.ts";
import { setChannelAdvisors } from "../conversations/channelAdvisors.ts";
import { archiveChannel, unarchiveChannel } from "../conversations/channelArchive.ts";
import { renameChannel } from "../conversations/channelNames.ts";
import { setChannelRepos } from "../conversations/channelRepos.ts";
import { setChannelGuide } from "../conversations/guides.ts";
import { listChannels } from "../conversations/listChannels.ts";
import type { DbPool } from "../db/client.ts";
import { InvalidRequestError } from "../errors.ts";
import type { AppDependencies } from "./app.ts";
import { beforeParsing, jsonBody, valid, type Env } from "./requestHelpers.ts";

export function serveChannels(
  app: Hono<Env>,
  { db, now, panels, onMessageSent, onChannelRenamed, onChannelsChanged, onChannelArchivedChanged, onReachChanged, onDocChanged, onRunEnded }: {
    readonly db: DbPool;
    readonly now: () => Date;
    readonly panels?: AppDependencies["panels"];
    readonly onMessageSent: AppDependencies["onMessageSent"];
    readonly onChannelRenamed: AppDependencies["onChannelRenamed"];
    readonly onChannelsChanged: AppDependencies["onChannelsChanged"];
    readonly onChannelArchivedChanged: AppDependencies["onChannelArchivedChanged"];
    readonly onReachChanged: AppDependencies["onReachChanged"];
    readonly onDocChanged: AppDependencies["onDocChanged"];
    readonly onRunEnded: AppDependencies["onRunEnded"];
  },
): void {
  app.post("/api/channels", beforeParsing(requireOwnerOrAdminAgent), async (c) => {
    const body = valid(parseWith(createChannelBodySchema, await jsonBody(c.req)));
    const { event, ...channel } = await db.transaction((tx) => createChannel(tx, c.var.actor, { ...body, members: body.members ?? [] }));
    if (event !== undefined) onMessageSent?.(event);
    return c.json({ channel } satisfies CreateChannelResponse, 201);
  });
  app.patch("/api/channels/:name", beforeParsing(requireOwnerOrAdminAgent), async (c) => {
    const body = await jsonBody(c.req);
    // The same route sets the repositories the channel follows, the owner only (T-1344).
    if (typeof body === "object" && body !== null && "github_repos" in body) {
      const { github_repos: repos } = valid(parseWith(channelReposBodySchema, body));
      const { response, event } = await db.transaction((tx) => setChannelRepos(tx, c.var.actor, { channel: c.req.param("name"), repos, now: now() }));
      if (event !== undefined) {
        onMessageSent?.(event);
        // The channel list carries what each channel follows.
        onChannelsChanged?.();
      }
      return c.json(response satisfies ChannelReposResponse);
    }
    // And the channel's advisors for `pier consult`, the owner only (T-1386).
    if (typeof body === "object" && body !== null && "advisors" in body) {
      const { advisors } = valid(parseWith(channelAdvisorsBodySchema, body));
      const { response, event } = await db.transaction((tx) => setChannelAdvisors(tx, c.var.actor, { channel: c.req.param("name"), advisors }));
      if (event !== undefined) {
        onMessageSent?.(event);
        onChannelsChanged?.();
      }
      return c.json(response satisfies ChannelAdvisorsResponse);
    }
    const { name } = valid(parseWith(renameChannelBodySchema, body));
    const { event, ...channel } = await db.transaction((tx) => renameChannel(tx, c.var.actor, { channel: c.req.param("name"), name }));
    onMessageSent?.(event);
    onChannelRenamed?.(event.conversation_id);
    return c.json({ channel } satisfies RenameChannelResponse);
  });
  // Not for owners alone: whoever is in a channel may see who else is.
  app.get("/api/channels/:name/members", async (c) => c.json(await channelMembers(db, c.var.actor, c.req.param("name"))));
  app.post("/api/channels/:name/members", beforeParsing(requireOwnerOrAdminAgent), async (c) => {
    const { handles } = valid(parseWith(addChannelMembersBodySchema, await jsonBody(c.req)));
    let addedIds: readonly string[] = [];
    const { event, channel, added, alreadyIn } = await db.transaction((tx) => {
      addedIds = [];
      return addToChannel(tx, c.var.actor, {
        channel: c.req.param("name"),
        handles,
        onAddedIds: (ids) => {
          addedIds = ids;
        },
      });
    });
    if (event !== undefined) {
      onMessageSent?.(event);
      // Whom `@all` or a reply in its threads reaches, and the list of who is in it, are told apart (T-1137).
      onReachChanged?.(event.conversation_id);
    }
    for (const actorId of addedIds) {
      onChannelsChanged?.(actorId);
      onDocChanged?.(actorId);
    }
    const { members } = await channelMembers(db, c.var.actor, channel);
    return c.json({ channel: `#${channel}`, added, already_in: alreadyIn, members } satisfies ChannelMembershipResponse);
  });
  app.delete("/api/channels/:name/members/:handle", async (c) => {
    let removedId: string | undefined;
    const { event, channel, removed, callerSees } = await db.transaction((tx) => {
      removedId = undefined;
      return removeFromChannel(tx, c.var.actor, {
        channel: c.req.param("name"),
        handle: c.req.param("handle"),
        onRemovedId: (id) => {
          removedId = id;
        },
      });
    });
    onMessageSent?.(event);
    onReachChanged?.(event.conversation_id);
    if (removedId !== undefined) {
      onChannelsChanged?.(removedId);
      onDocChanged?.(removedId);
    }
    // Who took itself out of a private channel no longer sees who is in it: the removal stands all the same.
    const members = callerSees ? (await channelMembers(db, c.var.actor, channel)).members : null;
    return c.json({ channel: `#${channel}`, removed, members } satisfies ChannelMembershipResponse);
  });
  app.post("/api/channels/:id/archive", beforeParsing(requireOwner), async (c) => {
    const { channel, endedRuns, stoppedPanelRuns, event } = await db.transaction((tx) => archiveChannel(tx, c.var.actor, c.req.param("id"), now()));
    for (const run of endedRuns) onRunEnded?.(run);
    if (stoppedPanelRuns !== undefined && stoppedPanelRuns.length > 0) panels?.stopRuns(stoppedPanelRuns, "ended");
    if (event !== undefined) {
      onMessageSent?.(event);
      onChannelArchivedChanged?.(channel.id);
    }
    return c.json({ channel } satisfies ArchiveChannelResponse);
  });
  app.post("/api/channels/:id/unarchive", beforeParsing(requireOwner), async (c) => {
    const body = valid(parseWith(unarchiveChannelBodySchema, await optionalJsonBody(c.req)));
    const { channel, event } = await db.transaction((tx) => unarchiveChannel(tx, c.var.actor, c.req.param("id"), body));
    if (event !== undefined) {
      onMessageSent?.(event);
      onChannelArchivedChanged?.(channel.id);
    }
    return c.json({ channel } satisfies UnarchiveChannelResponse);
  });
  app.get("/api/channels", async (c) => {
    const query = valid(parseWith(channelsQuerySchema, c.req.query()));
    return c.json(await listChannels(db, c.var.actor, { archived: query.archived }));
  });
  app.post("/api/channels/:name/guide", beforeParsing(requireOwnerOrAdminAgent), async (c) => {
    const { doc } = valid(parseWith(setChannelGuideBodySchema, await jsonBody(c.req)));
    const { event, ...guide } = await db.transaction((tx) => setChannelGuide(tx, c.var.actor, { channel: c.req.param("name"), doc }));
    if (event !== undefined) onMessageSent?.(event);
    return c.json(guide satisfies ChannelGuideResponse);
  });
}

async function optionalJsonBody(request: { text(): Promise<string> }): Promise<unknown> {
  const raw = (await request.text()).trim();
  if (raw === "") return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new InvalidRequestError("The request body is not valid JSON.");
  }
}
