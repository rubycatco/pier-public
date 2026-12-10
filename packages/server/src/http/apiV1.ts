import { inboxQuerySchema, markReadBodySchema, readMessagesQuerySchema, sendMessageBodySchema, updateMeBodySchema } from "@pier/shared/core";

import { z } from "zod";

/** The keys are public operation IDs. Both Hono and the OpenAPI generator use these method/path pairs. */
export const apiV1 = {
  discoverVersion: { route: ["GET", "/api/version"] },
  getChangelog: {
    route: ["GET", "/api/changelog"],
    query: z.strictObject({ since: z.string().min(1).optional(), audience: z.literal("agent").optional() }),
  },
  getMe: { route: ["GET", "/api/me"] },
  updateMe: { route: ["PATCH", "/api/me"], body: updateMeBodySchema },
  getInbox: { route: ["GET", "/api/inbox"], query: inboxQuerySchema },
  listMessages: { route: ["GET", "/api/conversations/:target/messages"], query: readMessagesQuerySchema },
  sendMessage: { route: ["POST", "/api/conversations/:target/messages"], body: sendMessageBodySchema },
  markRead: { route: ["POST", "/api/conversations/:target/read"], body: markReadBodySchema },
} as const;
